import { createHmac, hkdfSync } from 'node:crypto';

import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource, EntityManager } from 'typeorm';

import { noticeAddressOf, ownAddressSql } from '../../accounts/own-address';
import { ShutdownDeadline, settlesWithin } from '../../common/shutdown-deadline';
import type { EnvConfig } from '../../config/env.config';
import { ADMISSION_LOCK_SPACE } from '../../database/advisory-lock-spaces';
import { rawMutate, rawQuery } from '../../database/raw-query';
import { type Sql, sqlOver } from '../../database/sql-port';
import { MailDispatcher } from '../../mail/mail-dispatcher';
import { heldAddress, heldMailboxOf } from '../../mail/recipient';
import { signInPausedMail } from '../../mail/templates/password';
import { twoStepPausedMail } from '../../mail/templates/two-step';
import { recordSignInPaused } from '../account-events';
import { FAILURE_WINDOW_MS, FAILURES_BEFORE_PAUSE, FAILURES_KEPT_MS, SIGN_IN_PAUSE_MS } from '../limits';
import { verifyPassword } from './password';

/** A password never verified against a real hash still costs time, so a password check cannot be an account oracle. */
const DUMMY_HASH =
  'scrypt$32768$8$1$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

/** The account a password is checked for: its id and its password's hash, null when it has none. */
export interface PasswordHolder {
  id: string;
  hashedPassword: string | null;
}

const seconds = (ms: number): number => ms / 1000;

const FRESH = 'f.paused_until IS NOT NULL OR f.window_started_at <= now() - make_interval(secs => $2)';
const COUNTED = `CASE WHEN ${FRESH} THEN 1 ELSE f.failures + 1 END`;

/** The key the wrong passwords typed for `email` are counted under: an HMAC keyed from `SECRET_KEY` of the mailbox of the account a sign-in finds under it, so every spelling of one inbox shares one count and the table holds no address. */
export function failureKeyOf(secretKey: string, email: string): Buffer {
  const key = Buffer.from(hkdfSync('sha256', secretKey, '', 'sarati:sign-in-failures', 32));
  return createHmac('sha256', key).update(heldMailboxOf(email)).digest();
}

interface Standing {
  email: string;
  own: boolean;
}

function accountKeyOf(secretKey: string, userId: string, account: Standing | undefined): Buffer {
  if (account?.own) return failureKeyOf(secretKey, account.email);
  const key = Buffer.from(hkdfSync('sha256', secretKey, '', 'sarati:account-password-failures', 32));
  return createHmac('sha256', key).update(userId).digest();
}

/** The key the passwords of the account `userId` are counted under where it gives them itself, to confirm it's you or change its password: its address's, as {@link failureKeyOf} reads it, while that address is its own (`ownAddressSql`, constitution row 20), else an HMAC keyed from `SECRET_KEY` of its id, so an account that password sign-in at its address doesn't reach can neither clear nor pause the count there. */
export async function accountFailureKeyOf(
  sql: Sql,
  secretKey: string,
  openSignup: boolean,
  userId: string,
): Promise<Buffer> {
  const [account] = await sql<Standing>(
    `SELECT u.email, ${ownAddressSql('u', '$2')} AS own FROM users u WHERE u.id = $1`,
    [userId, openSignup],
  );
  return accountKeyOf(secretKey, userId, account);
}

const PROVEN_PASSWORD: unique symbol = Symbol('sarati.proven-password');

/** A password {@link SignInFailures} judged right before taking any lock; only {@link SignInFailures.settle} acts on it, and only while it still stands. */
export interface ProvenPassword {
  readonly userId: string;
  readonly hashedPassword: string;
  /** The address it was typed at to sign in, or null for one the signed-in account gave itself. */
  readonly typedAt: string | null;
  readonly [PROVEN_PASSWORD]: true;
}

// Asked under the admission lock: null once the password is no longer the account's, or sign-in at the address it was typed at no longer reaches the account.
async function standingKeyOf(sql: Sql, env: EnvConfig, proven: ProvenPassword): Promise<Buffer | null> {
  const [account] = await sql<Standing & { reached: boolean | null }>(
    `SELECT u.email, ${ownAddressSql('u', '$3')} AS own, lower(u.email) = $4 AS reached
       FROM users u WHERE u.id = $1 AND u.hashed_password = $2`,
    [proven.userId, proven.hashedPassword, env.openSignup, proven.typedAt && heldAddress(proven.typedAt)],
  );
  if (!account) return null;
  if (proven.typedAt === null) return accountKeyOf(env.secretKey, proven.userId, account);
  return account.own && account.reached ? failureKeyOf(env.secretKey, proven.typedAt) : null;
}

const SECOND_FACTOR_TURN: unique symbol = Symbol('sarati.second-factor-turn');

/** A turn at judging one second-factor code of an account, counted against it before it is judged; only {@link SignInFailures.takeSecondFactorTurn} mints one. */
export interface SecondFactorTurn {
  readonly userId: string;
  /** The key the account's wrong codes are counted under, which a code that proves it clears. */
  readonly key: Buffer;
  /** The codes the account may still try before its second factor pauses, should this one be wrong. */
  readonly codesLeft: number;
  /** How long the account's second factor pauses should this code — the one that pauses it — be wrong; null for every other code. */
  readonly pausesForS: number | null;
  /** When that pause would end; null for every other code. */
  readonly pausedUntil: Date | null;
  /** Where to tell the account its second factor paused, should this code — the one that paused it — be wrong; null for every other code, and for an address that is not the account's own. */
  readonly pauseNotice: { to: string; pausedUntil: Date } | null;
  readonly [SECOND_FACTOR_TURN]: true;
}

/** The key the wrong second-factor codes of `userId` are counted under: an HMAC keyed from `SECRET_KEY` of the account's id, so the count is the account's alone, apart from its address's wrong passwords. */
export function secondFactorKeyOf(secretKey: string, userId: string): Buffer {
  const key = Buffer.from(hkdfSync('sha256', secretKey, '', 'sarati:second-factor-failures', 32));
  return createHmac('sha256', key).update(userId).digest();
}

/** Forget the failures counted under `key`, in the caller's transaction, so that address's password sign-in is no longer paused. */
export async function clearSignInFailures(sql: Sql, key: Buffer): Promise<void> {
  await sql(
    `WITH cleared AS (DELETE FROM sign_in_failures WHERE key_hash = $1 RETURNING 1) SELECT count(*) FROM cleared`,
    [key],
  );
}

/** Delete every failure count a day past its last wrong password; how many it deleted. */
export function sweepSignInFailures(em: EntityManager): Promise<number> {
  return rawMutate(em, `DELETE FROM sign_in_failures WHERE updated_at < now() - make_interval(secs => $1)`, [
    seconds(FAILURES_KEPT_MS),
  ]);
}

/** Wrong passwords per mailbox (constitution row 30): each password is counted against the mailbox its address names before it is judged, so within an hour only 10 are ever judged there under any spelling; the 10th pauses its password sign-in for an hour, alike for an address with no account, and a 10th that was wrong is emailed to an account that has a password, at its address while that is its own; an account whose address is not its own has the passwords it gives itself counted under its id instead ({@link accountFailureKeyOf}). */
@Injectable()
export class SignInFailures implements OnModuleDestroy {
  private readonly recording = new Set<Promise<void>>();

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly config: ConfigService<{ env: EnvConfig }, true>,
    private readonly dispatcher: MailDispatcher,
    private readonly deadline: ShutdownDeadline,
  ) {}

  /** Waits, within the stop's deadline, for every pause still being recorded. */
  async onModuleDestroy(): Promise<void> {
    await settlesWithin(Promise.all(this.recording), this.deadline.remainingMs());
  }

  /** `password` proven the password of `holder`, the account password sign-in at `email` reaches or null for none, for {@link settle} to sign in with; null when it is not: counted against the address before it is judged, never judged while that address's password sign-in is paused, and judged as long when there is no account or no password. */
  check(email: string, password: string, holder: PasswordHolder | null): Promise<ProvenPassword | null> {
    return this.judge(
      failureKeyOf(this.config.get('env', { infer: true }).secretKey, email),
      password,
      holder,
      email,
    );
  }

  /** Whether `password`, given by the signed-in account `holder` itself, was its password when judged: counted and paused as {@link check} does, under {@link accountFailureKeyOf}, a right one forgotten by {@link settle} only while it stands. */
  async checkAccount(holder: PasswordHolder, password: string): Promise<boolean> {
    const env = this.config.get('env', { infer: true });
    const sql = sqlOver(this.dataSource.manager);
    const proven = await this.judge(
      await accountFailureKeyOf(sql, env.secretKey, env.openSignup, holder.id),
      password,
      holder,
      null,
    );
    if (!proven) return false;
    await this.settle(proven, () => Promise.resolve());
    return true;
  }

  /** Run `open` for the password `proven` judged right, in one transaction under the admission lock in shared mode, which every confirmation and password write takes exclusive, while the password still stands: it is still the account's, and password sign-in at the address it was typed at still reaches the account (`ownAddressSql`); then forget the count it stands under as the account's address decides it now ({@link accountFailureKeyOf}, constitution row 30). Null once it no longer stands, opening and forgetting nothing. */
  settle<T>(proven: ProvenPassword, open: (em: EntityManager) => Promise<T>): Promise<T | null> {
    const env = this.config.get('env', { infer: true });
    return this.dataSource.transaction(async (em) => {
      const sql = sqlOver(em);
      await sql('SELECT pg_advisory_xact_lock_shared($1, 0)', [ADMISSION_LOCK_SPACE]);
      const key = await standingKeyOf(sql, env, proven);
      if (!key) return null;
      const opened = await open(em);
      await clearSignInFailures(sql, key);
      return opened;
    });
  }

  private async judge(
    key: Buffer,
    password: string,
    holder: PasswordHolder | null,
    typedAt: string | null,
  ): Promise<ProvenPassword | null> {
    const turn = await this.take(key);
    if (!turn) return null;
    const hash = holder?.hashedPassword ?? null;
    const right = await verifyPassword(password, hash ?? DUMMY_HASH);
    if (!holder || hash === null) return null;
    if (right) return { userId: holder.id, hashedPassword: hash, typedAt, [PROVEN_PASSWORD]: true };
    if (turn.pausedUntil) {
      this.recordPaused(holder.id, 'password', turn.pausedUntil);
      await this.mailPaused(holder.id, turn.pausedUntil);
    }
    return null;
  }

  /** Count a second-factor code of `userId` before it is judged (constitution row 33): a turn to judge it, or how long the account's second factor stays paused, 10 wrong codes within an hour having paused it for an hour; never its address's password count. */
  async takeSecondFactorTurn(userId: string): Promise<SecondFactorTurn | { pausedForS: number }> {
    const key = secondFactorKeyOf(this.config.get('env', { infer: true }).secretKey, userId);
    const turn = await this.take(key);
    if (turn) {
      return {
        userId,
        key,
        codesLeft: Math.max(0, FAILURES_BEFORE_PAUSE - turn.failures),
        pausesForS: turn.pausedUntil && seconds(SIGN_IN_PAUSE_MS),
        pausedUntil: turn.pausedUntil,
        pauseNotice: turn.pausedUntil && (await this.noticeOf(userId, turn.pausedUntil)),
        [SECOND_FACTOR_TURN]: true,
      };
    }
    const [paused] = await rawQuery<{ for_s: number }>(
      this.dataSource.manager,
      `SELECT ceil(extract(epoch FROM paused_until - now()))::int AS for_s FROM sign_in_failures WHERE key_hash = $1`,
      [key],
    );
    return { pausedForS: Math.max(1, paused?.for_s ?? 1) };
  }

  /** Record that the second factor of `turn`'s account is paused, and email it, when the wrong code `turn` counted is the one that paused it; once a pause. */
  secondFactorWrong(turn: SecondFactorTurn): void {
    if (turn.pausedUntil) this.recordPaused(turn.userId, 'second_factor', turn.pausedUntil);
    const notice = turn.pauseNotice;
    if (!notice) return;
    const { frontendUrl } = this.config.get('env', { infer: true });
    this.dispatcher.dispatch(
      {
        purpose: 'two_step_paused',
        ref: turn.userId,
        to: notice.to,
        idempotencyKey: `two_step_paused:${turn.userId}:${notice.pausedUntil.getTime()}`,
      },
      () => Promise.resolve(twoStepPausedMail({ pausedForS: seconds(SIGN_IN_PAUSE_MS), frontendUrl })),
    );
  }

  // Off the request: a wrong code's own transaction may hold the account's row, and an answer takes no longer for an address with an account.
  private recordPaused(userId: string, factor: 'password' | 'second_factor', until: Date): void {
    const recorded: Promise<void> = recordSignInPaused(this.dataSource, userId, factor, until).finally(() => {
      this.recording.delete(recorded);
    });
    this.recording.add(recorded);
  }

  private async mailPaused(userId: string, pausedUntil: Date): Promise<void> {
    const notice = await this.noticeOf(userId, pausedUntil);
    if (!notice) return;
    const { frontendUrl } = this.config.get('env', { infer: true });
    this.dispatcher.dispatch(
      {
        purpose: 'sign_in_paused',
        ref: userId,
        to: notice.to,
        idempotencyKey: `sign_in_paused:${userId}:${pausedUntil.getTime()}`,
      },
      () => Promise.resolve(signInPausedMail({ pausedForS: seconds(SIGN_IN_PAUSE_MS), frontendUrl })),
    );
  }

  private async noticeOf(
    userId: string,
    pausedUntil: Date,
  ): Promise<{ to: string; pausedUntil: Date } | null> {
    const to = await noticeAddressOf(
      sqlOver(this.dataSource.manager),
      userId,
      this.config.get('env', { infer: true }).openSignup,
    );
    return to ? { to, pausedUntil } : null;
  }

  // One statement under its key's row lock, so of guesses at once each counts every one before it; none while it is paused.
  private async take(key: Buffer): Promise<{ pausedUntil: Date | null; failures: number } | null> {
    const [row] = await rawQuery<{ paused_until: Date | null; failures: number }>(
      this.dataSource.manager,
      `INSERT INTO sign_in_failures AS f (key_hash, failures, window_started_at, paused_until)
       VALUES ($1, 1, now(), CASE WHEN $3 <= 1 THEN now() + make_interval(secs => $4) END)
       ON CONFLICT (key_hash) DO UPDATE SET
         failures = ${COUNTED},
         window_started_at = CASE WHEN ${FRESH} THEN now() ELSE f.window_started_at END,
         paused_until = CASE WHEN ${COUNTED} >= $3 THEN now() + make_interval(secs => $4) END,
         updated_at = now()
       WHERE f.paused_until IS NULL OR f.paused_until <= now()
       RETURNING f.paused_until, f.failures`,
      [key, seconds(FAILURE_WINDOW_MS), FAILURES_BEFORE_PAUSE, seconds(SIGN_IN_PAUSE_MS)],
    );
    return row ? { pausedUntil: row.paused_until, failures: row.failures } : null;
  }
}
