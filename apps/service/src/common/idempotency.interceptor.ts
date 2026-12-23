import {
  CallHandler,
  ExecutionContext,
  HttpException,
  Injectable,
  Logger,
  NestInterceptor,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { InjectDataSource } from '@nestjs/typeorm';
import type { Request, Response } from 'express';
import { Observable, from, of, switchMap, throwError } from 'rxjs';
import { catchError, concatMap } from 'rxjs/operators';
import type { DataSource } from 'typeorm';

import { newId, now } from '../database/ids';
import { IdempotencyKeyEntity } from '../database/entities/idempotency-key.entity';
import { principalOf, type Principal } from '../auth/principal';
import { retryAfterSeconds, shapeKnownError } from './all-exceptions.filter';
import { errorMessage } from './error-message';

const PG_UNIQUE_VIOLATION = '23505';

/** Replay window (Stripe-style): after this a key may be GC'd and reused. */
const KEY_TTL_HOURS = 24;

/** Sweeping expired keys is maintenance, not request work — one request in a window pays for it. */
const GC_INTERVAL_MS = 10 * 60 * 1000;
let lastGcAt = 0;

/** The metadata key {@link AnswerShownOnce} sets on a route handler. */
export const ANSWER_SHOWN_ONCE = 'sarati:answer-shown-once';

// Kept as a failure, which every release, an earlier one too, replays as that failure; 060_two_step.sql writes the same refusal.
const SHOWN_ONCE_REPLAY = {
  status: 409,
  body: {
    detail:
      'This request already ran, and its answer is shown only once — ' +
      'use a fresh Idempotency-Key to run it again.',
    code: 'answer_shown_once',
  },
};

/** The `Idempotency-Key` a request carries, trimmed; null when it carries none. */
export function idempotencyKeyOf(req: Request): string | null {
  const raw = req.headers['idempotency-key'];
  return (Array.isArray(raw) ? raw[0] : raw)?.trim() || null;
}

/** The refusal a repeat of a route marked {@link AnswerShownOnce} gets. */
export const shownOnceRefusal = (): HttpException =>
  new HttpException(SHOWN_ONCE_REPLAY.body, SHOWN_ONCE_REPLAY.status);

/** Marks a route whose answer shows a secret once — a key, a token, an authenticator secret, backup codes: an `Idempotency-Key` sent with it keeps, in place of that answer, the 409 `answer_shown_once` its replay gets. */
export const AnswerShownOnce = (): MethodDecorator => SetMetadata(ANSWER_SHOWN_ONCE, true);

const makerOf = (principal: Principal): string =>
  principal.kind === 'api_key' ? principal.id : principal.user.id;

/** Whether a kept answer may go to this caller: a key gets back only its own, a person whatever was done in their name. */
function mayReplay(principal: Principal, { madeBy }: IdempotencyKeyEntity): boolean {
  if (principal.kind === 'user' || madeBy === principal.id) return true;
  // An earlier release didn't say who sent it, and accepted no key of a team workspace.
  return madeBy === null && principal.personal;
}

/**
 * The outcome to store, shaped by the SAME function the exception filter uses — a replay must be
 * byte-identical to the original response. An unknown error only the 500 path can shape is stored
 * generically, because its `error_id` belongs to that one attempt.
 */
function outcomeOf(err: unknown): { status: number; body: unknown } {
  const known = shapeKnownError(err);
  return known ?? { status: 500, body: { detail: 'Internal server error' } };
}

/**
 * Honors `Idempotency-Key` on mutating requests: the first completed response is stored
 * per (user, key) and replayed on retry, to a key only if it sent it itself. Requires the principal AuthGuard sets, so it must run after.
 */
@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  private readonly logger = new Logger(IdempotencyInterceptor.name);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly reflector: Reflector,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = context.switchToHttp().getRequest<Request>();
    const res = context.switchToHttp().getResponse<Response>();

    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next.handle();
    const key = idempotencyKeyOf(req);
    if (!key) return next.handle();

    const principal = principalOf(req);
    if (!principal) return next.handle();
    const userId = principal.user.id;
    const shownOnce =
      this.reflector.get<boolean | undefined>(ANSWER_SHOWN_ONCE, context.getHandler()) === true;

    return from(this.reserve(principal, key, req.method, req.path)).pipe(
      switchMap((existing) => {
        // First: the refusal below names what the other request asked for.
        if (existing && !mayReplay(principal, existing)) {
          throw new HttpException(
            {
              detail:
                'This Idempotency-Key was already used by another key, agent or session of this account. ' +
                'If this is a retry, check whether the first request went through before you send it again; ' +
                'use a fresh key for each distinct request.',
              code: 'idempotency_key_taken',
            },
            422,
          );
        }
        // Same key, different request → refuse rather than replay the wrong endpoint's response.
        if (existing && (existing.method !== req.method || existing.path !== req.path)) {
          throw new HttpException(
            {
              detail:
                `This Idempotency-Key was already used for ${existing.method} ${existing.path} — ` +
                'use a fresh key for each distinct request.',
            },
            422,
          );
        }
        if (existing?.completed) {
          // A stored FAILURE replays as that failure: re-running could fire a side effect the first
          // attempt already fired before it threw.
          if (existing.statusCode && existing.statusCode >= 400) {
            throw new HttpException(
              existing.responseBody ?? {
                detail: 'The original request with this Idempotency-Key failed.',
              },
              existing.statusCode,
            );
          }
          // An earlier release kept the answer itself.
          if (shownOnce) throw shownOnceRefusal();
          if (existing.statusCode) res.status(existing.statusCode);
          return of(existing.responseBody);
        }
        if (existing && !existing.completed) {
          // A concurrent request with the same key is still in flight.
          throw new HttpException(
            {
              detail: 'A request with this Idempotency-Key is already in progress',
              code: 'idempotency_in_progress',
            },
            409,
          );
        }
        // Fresh reservation. BOTH outcomes are persisted: releasing the key on error would let a
        // retry re-run a request that already fired a side effect before it threw.
        return next.handle().pipe(
          concatMap(async (body: unknown) => {
            const kept = shownOnce ? SHOWN_ONCE_REPLAY : { status: res.statusCode, body };
            await this.settle(userId, key, kept.status, kept.body);
            return body;
          }),
          catchError((err: unknown) =>
            from(this.settleFailure(userId, key, err)).pipe(concatMap(() => throwError(() => err))),
          ),
        );
      }),
    );
  }

  /** Record the outcome so a retry replays it instead of executing again. */
  private async settle(userId: string, key: string, statusCode: number, body: unknown): Promise<void> {
    await this.dataSource
      .createQueryBuilder()
      .update(IdempotencyKeyEntity)
      .set({
        statusCode,
        completed: true,
        // Bound parameter + cast: `body` may be any JSON value, hence the explicit CAST.
        responseBody: () => 'CAST(:respBody AS json)',
      })
      .where({ userId, idempotencyKey: key })
      .setParameter('respBody', JSON.stringify(body ?? null))
      .execute()
      .catch((err: unknown) => {
        // Fail-open: the response already stands; the key stays pending, so a retry is answered as in progress until it expires.
        this.logger.error(
          `Could not record the outcome for Idempotency-Key "${key}" (user ${userId}) — ` +
            `a retry with this key is answered as in progress until the key expires: ${errorMessage(err)}`,
        );
      });
  }

  // A refusal that ran nothing and says when to try again frees its key, so that retry runs.
  private settleFailure(userId: string, key: string, err: unknown): Promise<void> {
    if (retryAfterSeconds(err) !== null) return this.release(userId, key);
    const outcome = outcomeOf(err);
    return this.settle(userId, key, outcome.status, outcome.body);
  }

  // Drop a pending key whose request ran nothing, so a retry with it runs.
  private async release(userId: string, key: string): Promise<void> {
    await this.dataSource
      .createQueryBuilder()
      .delete()
      .from(IdempotencyKeyEntity)
      .where({ userId, idempotencyKey: key, completed: false })
      .execute()
      .catch((err: unknown) => {
        // Fail-open: the refusal stands; the key just stays pending, and a retry with it is answered as in progress.
        this.logger.error(`Could not free Idempotency-Key "${key}" (user ${userId}): ${errorMessage(err)}`);
      });
  }

  /** Drop keys past the replay window so they can be reused; throttled off the hot path. */
  private async collectExpired(em: DataSource['manager']): Promise<void> {
    const elapsed = Date.now() - lastGcAt;
    if (elapsed < GC_INTERVAL_MS) return;
    lastGcAt = Date.now();
    await em
      .query(`DELETE FROM idempotency_keys WHERE created_at < now() - interval '${KEY_TTL_HOURS} hours'`)
      .catch((err: unknown) => {
        // Fail-open: maintenance, not request work — expired keys just linger until the next window.
        this.logger.warn(`Idempotency-key GC failed; expired keys were not reclaimed: ${errorMessage(err)}`);
      });
  }

  /** Insert a pending row; on unique clash return the existing one (replay/in-flight). */
  private async reserve(
    principal: Principal,
    key: string,
    method: string,
    path: string,
  ): Promise<IdempotencyKeyEntity | null> {
    const em = this.dataSource.manager;
    const userId = principal.user.id;
    await this.collectExpired(em);
    try {
      await em.insert(IdempotencyKeyEntity, {
        id: newId(),
        userId,
        madeBy: makerOf(principal),
        idempotencyKey: key,
        method,
        path,
        completed: false,
        createdAt: now(),
      });
      return null;
    } catch (err) {
      const code =
        (err as { driverError?: { code?: string }; code?: string }).driverError?.code ??
        (err as { code?: string }).code;
      if (code === PG_UNIQUE_VIOLATION) {
        return em.findOne(IdempotencyKeyEntity, { where: { userId, idempotencyKey: key } });
      }
      throw err;
    }
  }
}
