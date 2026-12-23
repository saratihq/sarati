import { createHash } from 'node:crypto';

import { type ExecutionContext, Injectable, SetMetadata, type Type } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import {
  InjectThrottlerOptions,
  InjectThrottlerStorage,
  ThrottlerGuard,
  type ThrottlerLimitDetail,
  type ThrottlerModuleOptions,
  type ThrottlerRequest,
  type ThrottlerStorage,
} from '@nestjs/throttler';
import type { Request } from 'express';

import { Allowance } from '../common/allowance';
import { rateLimitKey } from '../common/rate-limit-key';
import { RecentMap } from '../common/recent-map';
import { tooManyRequests } from '../common/too-many-requests';
import type { EnvConfig } from '../config/env.config';
import { InvalidTokenError, TokenExpiredError } from './auth.errors';
import { SCOPE_METADATA } from './scope.decorator';
import { type ApiScope, NON_GRANTABLE_SCOPE } from './scopes';

/** Tokens a minute one address may have refused, across every route, before they are refused unread. */
export const REFUSED_TOKENS_PER_MINUTE = 240;

/** How many tokens, and callers over a limit, are remembered; forgetting one only costs its next request a place or a query. */
const REMEMBERED = 10_000;

const THROTTLER = 'default';
const LIMIT_SETTING = 'auth:limit-setting';
const PER_ADDRESS_TOO = 'auth:limit-per-address-too';
const PER_SESSION = 'auth:limit-per-session';

/** The operator's `setting` replaces the route's own number for signed-in callers; 0 there is no limit. */
export const LimitSetting = (setting: 'mcpCallsPerMinute') => SetMetadata(LIMIT_SETTING, setting);

/** The route counts by address as well as by caller: what it does costs the same whoever asks. */
export const LimitPerAddressToo = () => SetMetadata(PER_ADDRESS_TOO, true);

/** The route counts each session alone though a key may use it too: ending a stolen session begins with it. */
export const LimitPerSession = () => SetMetadata(PER_SESSION, true);

/** Who an accepted token turned out to be. */
export interface Caller {
  userId: string;
  /** When the session's holder last signed in or re-verified; null for a key, an agent and mock sign-in. */
  provedAt: Date | null;
  /** The key's or agent connection's id; null for a session. */
  credentialId: string | null;
}

/** One token on its way through its check, whose outcome decides what it counts against. */
export interface TokenCheck {
  /** The token was accepted: counts the request for `caller`, refusing it when that is one too many. */
  accepted(caller: Caller): Promise<void>;
  /** The request failed with `err`: a refused token costs its address a place. */
  failed(err: unknown): void;
}

interface Count {
  tracker: string;
  limit: number;
  together?: boolean;
}

/** The rate limits: by address, and on a route whose guard sets `countsRequests`, by the person, session, key or agent its token was accepted for. */
@Injectable()
export class RequestLimits extends ThrottlerGuard {
  private readonly acceptedTokens = new RecentMap<Caller>(REMEMBERED);
  private readonly refusedSessions = new RecentMap<true>(REMEMBERED);
  private readonly refusals = new Allowance(REFUSED_TOKENS_PER_MINUTE);
  private readonly blocks = new RecentMap<{ until: number; together?: boolean }>(REMEMBERED);
  private readonly callers = new WeakMap<object, Caller>();

  constructor(
    @InjectThrottlerOptions() options: ThrottlerModuleOptions,
    @InjectThrottlerStorage() private readonly counts: ThrottlerStorage,
    reflector: Reflector,
    private readonly config: ConfigService<{ env: EnvConfig }, true>,
  ) {
    super(options, counts, reflector);
  }

  override async canActivate(context: ExecutionContext): Promise<boolean> {
    return this.countedByItsGuard(context) || super.canActivate(context);
  }

  /** Counts a request that names no caller against its address. */
  async countAddress(context: ExecutionContext): Promise<void> {
    if (this.countedByItsGuard(context)) await super.canActivate(context);
  }

  /** Counts a request `caller` made, refusing it when that is one too many. */
  async countCaller(context: ExecutionContext, caller: Caller): Promise<void> {
    if (!this.countedByItsGuard(context)) return;
    this.callers.set(context.switchToHttp().getRequest<Request>(), caller);
    await super.canActivate(context);
  }

  /** Judges `token` before its check; `looksUp` says the check costs a query. Nothing remembered here ever lets a token in. */
  check(context: ExecutionContext, token: string, looksUp: boolean): TokenCheck {
    const hash = createHash('sha256').update(token).digest('hex');
    const known = this.acceptedTokens.get(hash);
    if (known) this.refuseBlocked(context, known);
    const unproven = !known && (looksUp || this.refusedSessions.get(hash) === true);
    const place = unproven ? this.refusals.take(addressOf(context)) : null;
    return {
      accepted: async (caller) => {
        place?.giveBack();
        this.acceptedTokens.set(hash, caller);
        await this.countCaller(context, caller);
      },
      failed: (err) => {
        // An expired session proved itself by its signature alone, so it costs nothing.
        const refused = err instanceof InvalidTokenError || (looksUp && err instanceof TokenExpiredError);
        if (!refused) return place?.giveBack();
        this.acceptedTokens.delete(hash);
        // Before the place, which throws when the address has none left: its next try must not reach the database.
        if (!looksUp) this.refusedSessions.set(hash, true);
        if (!place) this.refusals.take(addressOf(context));
      },
    };
  }

  protected override async handleRequest(request: ThrottlerRequest): Promise<boolean> {
    const { context, ttl, blockDuration } = request;
    const { req, res } = this.getRequestResponse(context);
    const caller = this.callers.get(req);
    if (!caller) return super.handleRequest(request);
    const setting = this.settingOf(context);
    if (setting === 0) return true;
    let left = Infinity;
    for (const { tracker, limit, together } of this.countsOf(context, caller, setting ?? request.limit)) {
      const key = this.generateKey(context, tracker, THROTTLER);
      const hit = await this.counts.increment(key, ttl, limit, blockDuration, THROTTLER);
      if (hit.isBlocked) {
        this.blocks.set(key, { until: Date.now() + hit.timeToBlockExpire * 1000, together });
        throw tooManyRequests(hit.timeToBlockExpire, together);
      }
      if (limit - hit.totalHits >= left) continue;
      left = limit - hit.totalHits;
      this.setResponseHeader(res, `${this.headerPrefix}-Limit`, limit);
      this.setResponseHeader(res, `${this.headerPrefix}-Remaining`, left);
      this.setResponseHeader(res, `${this.headerPrefix}-Reset`, hit.timeToExpire);
    }
    return true;
  }

  protected override throwThrottlingException(
    _context: ExecutionContext,
    detail: ThrottlerLimitDetail,
  ): Promise<void> {
    return Promise.reject(tooManyRequests(detail.timeToBlockExpire));
  }

  private countedByItsGuard(context: ExecutionContext): boolean {
    const guards = this.reflector.getAllAndMerge<Array<Type & { countsRequests?: boolean }>>(
      GUARDS_METADATA,
      [context.getHandler(), context.getClass()],
    );
    return guards.some((guard) => guard.countsRequests === true);
  }

  private of<T>(context: ExecutionContext, metadata: string): T | undefined {
    return this.reflector.getAllAndOverride<T | undefined>(metadata, [
      context.getHandler(),
      context.getClass(),
    ]);
  }

  private settingOf(context: ExecutionContext): number | undefined {
    const setting = this.of<'mcpCallsPerMinute'>(context, LIMIT_SETTING);
    return setting && this.config.get('env', { infer: true })[setting];
  }

  /** What a request of `caller`'s counts against, its own count first, so one refused there uses up nothing shared. */
  private countsOf(context: ExecutionContext, caller: Caller, limit: number): Count[] {
    const counts: Count[] = [];
    if (caller.credentialId !== null) {
      // The person's sessions stay out of the total: a script must not lock its owner out of the page that stops it.
      counts.push({ tracker: `credential:${caller.credentialId}`, limit });
      counts.push({ tracker: `credentials-of:${caller.userId}`, limit: 2 * limit, together: true });
    } else if (caller.provedAt !== null && this.countsEachSession(context)) {
      // Not by person: a stolen session must not use up the tries its owner needs to end it.
      // Nor by its id, which ending the others renews: only another proof of who they are starts a new count.
      counts.push({ tracker: `session:${caller.userId}:${caller.provedAt.getTime()}`, limit });
    } else {
      counts.push({ tracker: `person:${caller.userId}`, limit });
    }
    if (this.of<boolean>(context, PER_ADDRESS_TOO)) {
      counts.push({ tracker: `address:${addressOf(context)}`, limit });
    }
    return counts;
  }

  /** Whether no key or agent may ever use this route, or it is marked {@link LimitPerSession}. */
  private countsEachSession(context: ExecutionContext): boolean {
    if (this.of<boolean>(context, PER_SESSION)) return true;
    const scopes = this.of<ApiScope[]>(context, SCOPE_METADATA) ?? [];
    return scopes.length === 0 || scopes.includes(NON_GRANTABLE_SCOPE);
  }

  private refuseBlocked(context: ExecutionContext, caller: Caller): void {
    const now = Date.now();
    for (const { tracker } of this.countsOf(context, caller, 0)) {
      const block = this.blocks.get(this.generateKey(context, tracker, THROTTLER));
      if (block && block.until > now)
        throw tooManyRequests(Math.ceil((block.until - now) / 1000), block.together);
    }
  }
}

function addressOf(context: ExecutionContext): string {
  return rateLimitKey(context.switchToHttp().getRequest<Request>().ip);
}
