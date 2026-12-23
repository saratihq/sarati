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
import { confirmPausedMail, signInPausedMail } from '../../mail/templates/password';
import { twoStepPausedMail } from '../../mail/templates/two-step';
import { type Paused, recordPaused } from '../account-events';
import {
  CONFIRM_NOTICE_EVERY_MS,
  FAILURE_WINDOW_MS,
  FAILURES_BEFORE_PAUSE,
  FAILURES_KEPT_MS,
  SIGN_IN_PAUSE_MS,
} from '../limits';
import { confirmPaused } from '../reverification';
import { sessionEnded, type SessionPrincipal } from '../sessions/session-principal';
import { deviceNameOf } from '../sessions/device';
import { openedSessionOf, type OpenedSession } from '../sessions/session-rows';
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

/** The key password sign-in at the address of the account `userId` is counted under, as {@link failureKeyOf} reads it, while that address is its own (`ownAddressSql`, constitution row 20); else null, so an account that password sign-in at its address doesn't reach can't clear the count there. */
export async function ownMailboxKeyOf(
  sql: Sql,
  secretKey: string,
  openSignup: boolean,
  userId: string,
): Promise<Buffer | null> {
  const [account] = await sql<{ email: string; own: boolean }>(
    `SELECT u.email, ${ownAddressSql('u', '$2')} AS own FROM users u WHERE u.id = $1`,
    [userId, openSignup],
  );
  return account?.own ? failureKeyOf(secretKey, account.email) : null;
}

/** What a signed-in session gives to prove it's still its holder; its wrong ones are counted apart, so a right password never clears its wrong codes. */
type Given = 'password' | 'code';

function sessionFailuresKeyOf(secretKey: string, named: string): Buffer {
  const key = Buffer.from(hkdfSync('sha256', secretKey, '', 'sarati:session-failures', 32));
  return createHmac('sha256', key).update(named).digest();
}

const PROVEN_PASSWORD: unique symbol = Symbol('sarati.proven-password');

/** A password {@link SignInFailures} judged right before taking any lock; only {@link SignInFailures.settle} acts on it, and only while it still stands. */
export interface ProvenPassword {
  readonly userId: string;
  readonly hashedPassword: string;
  /** The address it was typed at to sign in. */
  readonly typedAt: string;
  readonly [PROVEN_PASSWORD]: true;
}

// Asked under the admission lock: whether the password is still the account's, and sign-in at the address it was typed at still reaches the account.
async function stillStands(sql: Sql, env: EnvConfig, proven: ProvenPassword): Promise<boolean> {
  const [account] = await sql<{ reached: boolean }>(
    `SELECT ${ownAddressSql('u', '$3')} AND lower(u.email) = $4 AS reached
       FROM users u WHERE u.id = $1 AND u.hashed_password = $2`,
    [proven.userId, proven.hashedPassword, env.openSignup, heldAddress(proven.typedAt)],
  );
  return account?.reached === true;
}

const SECOND_FACTOR_TURN: unique symbol = Symbol('sarati.second-factor-turn');

/** A turn at judging one second-factor code, counted before it is judged against the account at a sign-in's step ({@link SignInFailures.takeSecondFactorTurn}), or against the signed-in session that gave it ({@link SignInFailures.takeSessionCodeTurn}); only those mint one. */
export interface SecondFactorTurn {
  readonly userId: string;
  /** The signed-in session that gave the code, whose own count pauses and never the account's; null at a sign-in's step. */
  readonly session: OpenedSession | null;
  /** The key its wrong codes are counted under, which a code that proves the account clears. */
  readonly key: Buffer;
  /** The codes that may still be tried before that count pauses, should this one be wrong. */
  readonly codesLeft: number;
  /** How long that count pauses should this code — the one that pauses it — be wrong; null for every other code. */
  readonly pausesForS: number | null;
  /** When that pause would end; null for every other code. */
  readonly pausedUntil: Date | null;
  /** Where to tell the account its second factor paused at sign-in, should this code — the one that paused it — be wrong; null for every other code, for a session's, and for an address that is not the account's own. */
  readonly pauseNotice: { to: string; pausedUntil: Date } | null;
  readonly [SECOND_FACTOR_TURN]: true;
}

/** The key the wrong second-factor codes of `userId` at a sign-in's step are counted under: an HMAC keyed from `SECRET_KEY` of the account's id, so the count is the account's alone, apart from its address's wrong passwords and from what its signed-in sessions give. */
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

/** Wrong passwords and codes, each counted before it is judged and ten within an hour pausing that count for an hour (constitution rows 30 and 33): at sign-in, passwords against the mailbox the address names, under any spelling and alike for one with no account, and codes against the account; from a signed-in session, against that session alone, or a password against its account and provider where it was opened without one ({@link checkInSession}, {@link takeSessionCodeTurn}), so neither a thief's session nor a stranger at sign-in pauses the owner's. */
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

  private get env(): EnvConfig {
    return this.config.get('env', { infer: true });
  }

  /** `password` proven the password of `holder`, the account password sign-in at `email` reaches or null for none, for {@link settle} to sign in with; null when it is not: counted against the address before it is judged, never judged while that address's password sign-in is paused, and judged as long when there is no account or no password. */
  async check(
    email: string,
    password: string,
    holder: PasswordHolder | null,
  ): Promise<ProvenPassword | null> {
    const turn = await this.take(failureKeyOf(this.env.secretKey, email));
    if (!turn) return null;
    const hash = holder?.hashedPassword ?? null;
    const right = await verifyPassword(password, hash ?? DUMMY_HASH);
    if (!holder || hash === null) return null;
    if (right) return { userId: holder.id, hashedPassword: hash, typedAt: email, [PROVEN_PASSWORD]: true };
    if (turn.pausedUntil) {
      this.record(holder.id, { factor: 'password', until: turn.pausedUntil, lastTry: null });
      await this.mailPaused(holder.id, turn.pausedUntil);
    }
    return null;
  }

  /** Whether `password`, given by the signed-in `session`, is its account's: counted against that session alone, or, for one opened through a provider and so without the password, against every session of its account opened through it, since each would else bring fresh tries; a right one clears that count. Throws `confirm_paused` for the tenth wrong one within an hour, and for every one in the hour after it. */
  async checkInSession(session: SessionPrincipal, password: string): Promise<boolean> {
    const { key, opened, issuer } = await this.countOfSession(session, 'password');
    const turn = await this.take(key);
    if (!turn) throw confirmPaused(await this.pausedForS(key), issuer);
    const hash = session.user.hashedPassword;
    if (hash !== null && (await verifyPassword(password, hash))) {
      await clearSignInFailures(sqlOver(this.dataSource.manager), key);
      return true;
    }
    if (!turn.pausedUntil) return false;
    const lastTry = { signedInAt: opened.signed_in_at, issuer };
    this.record(session.user.id, { factor: 'password', until: turn.pausedUntil, lastTry });
    await this.mailConfirmPaused(session.user.id, opened, 'password', issuer);
    throw confirmPaused(seconds(SIGN_IN_PAUSE_MS), issuer);
  }

  /** Run `open` for the password `proven` judged right, in one transaction under the admission lock in shared mode, which every confirmation and password write takes exclusive, while the password still stands: it is still the account's, and password sign-in at the address it was typed at still reaches the account (`ownAddressSql`); then forget that address's count. Null once it no longer stands, opening and forgetting nothing. */
  settle<T>(proven: ProvenPassword, open: (em: EntityManager) => Promise<T>): Promise<T | null> {
    const env = this.env;
    return this.dataSource.transaction(async (em) => {
      const sql = sqlOver(em);
      await sql('SELECT pg_advisory_xact_lock_shared($1, 0)', [ADMISSION_LOCK_SPACE]);
      if (!(await stillStands(sql, env, proven))) return null;
      const opened = await open(em);
      await clearSignInFailures(sql, failureKeyOf(env.secretKey, proven.typedAt));
      return opened;
    });
  }

  /** Count a second-factor code of `userId` at a sign-in's step before it is judged (constitution row 33): a turn to judge it, or how long the account's second factor stays paused, 10 wrong codes within an hour having paused it for an hour; never its address's password count, nor a signed-in session's. */
  async takeSecondFactorTurn(userId: string): Promise<SecondFactorTurn | { pausedForS: number }> {
    const key = secondFactorKeyOf(this.env.secretKey, userId);
    const turn = await this.take(key);
    if (!turn) return { pausedForS: await this.pausedForS(key) };
    const pauseNotice = turn.pausedUntil && (await this.noticeOf(userId, turn.pausedUntil));
    return this.codeTurn({ userId, session: null, key, pauseNotice }, turn);
  }

  /** Count a second-factor code the signed-in `session` gives before it is judged, against that session alone: a turn to judge it; throws `confirm_paused` in the hour after its tenth wrong one. */
  async takeSessionCodeTurn(session: SessionPrincipal): Promise<SecondFactorTurn> {
    const { key, opened } = await this.countOfSession(session, 'code');
    const turn = await this.take(key);
    if (!turn) throw confirmPaused(await this.pausedForS(key), null);
    return this.codeTurn({ userId: session.user.id, session: opened, key, pauseNotice: null }, turn);
  }

  /** Record that confirming is paused in the signed-in session that gave the wrong code `turn` counted, and email its account, when that code is the one that paused it. */
  async sessionCodeWrong(turn: SecondFactorTurn): Promise<void> {
    if (!turn.session || !turn.pausedUntil) return;
    const lastTry = { signedInAt: turn.session.signed_in_at, issuer: null };
    this.record(turn.userId, { factor: 'second_factor', until: turn.pausedUntil, lastTry });
    await this.mailConfirmPaused(turn.userId, turn.session, 'code', null);
  }

  /** Record that the second factor of `turn`'s account is paused, and email it, when the wrong code `turn` counted is the one that paused it; once a pause. */
  secondFactorWrong(turn: SecondFactorTurn): void {
    if (turn.pausedUntil)
      this.record(turn.userId, { factor: 'second_factor', until: turn.pausedUntil, lastTry: null });
    const notice = turn.pauseNotice;
    if (!notice) return;
    const { frontendUrl } = this.env;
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
  private record(userId: string, paused: Paused): void {
    const recorded: Promise<void> = recordPaused(this.dataSource, userId, paused).finally(() => {
      this.recording.delete(recorded);
    });
    this.recording.add(recorded);
  }

  private async mailPaused(userId: string, pausedUntil: Date): Promise<void> {
    const notice = await this.noticeOf(userId, pausedUntil);
    if (!notice) return;
    const { frontendUrl } = this.env;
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
    const to = await noticeAddressOf(sqlOver(this.dataSource.manager), userId, this.env.openSignup);
    return to ? { to, pausedUntil } : null;
  }

  // At most once a day an account, however many of its sessions pause, so a stolen one can't spend the instance's mail: the day is claimed before the email is sent, and given back only once it certainly wasn't.
  private async mailConfirmPaused(
    userId: string,
    session: OpenedSession,
    given: Given,
    issuer: string | null,
  ): Promise<void> {
    const { openSignup, secretKey, frontendUrl, signInProviders } = this.env;
    const provider =
      issuer === null ? null : (signInProviders.find((p) => p.issuerKey === issuer)?.id ?? 'oidc');
    const to = await noticeAddressOf(sqlOver(this.dataSource.manager), userId, openSignup);
    if (!to) return;
    const key = sessionFailuresKeyOf(secretKey, `notice.${userId}`);
    const [owed] = await rawQuery<{ at: Date; claim: string }>(
      this.dataSource.manager,
      `INSERT INTO sign_in_failures AS f (key_hash, failures, window_started_at) VALUES ($1, 1, now())
       ON CONFLICT (key_hash) DO UPDATE SET window_started_at = now(), updated_at = now()
        WHERE f.window_started_at <= now() - make_interval(secs => $2)
       RETURNING f.window_started_at AS at, f.window_started_at::text AS claim`,
      [key, seconds(CONFIRM_NOTICE_EVERY_MS)],
    );
    if (!owed) return;
    this.dispatcher.dispatch(
      {
        purpose: 'confirm_paused',
        ref: userId,
        to,
        idempotencyKey: `confirm_paused:${userId}:${owed.at.getTime()}`,
      },
      () =>
        Promise.resolve(
          confirmPausedMail({
            given,
            provider,
            device: deviceNameOf(session.user_agent),
            signedInAt: session.signed_in_at,
            pausedAt: owed.at,
            pausedForS: seconds(SIGN_IN_PAUSE_MS),
            quietForS: seconds(CONFIRM_NOTICE_EVERY_MS),
            frontendUrl,
          }),
        ),
      () =>
        this.dataSource.query(
          `DELETE FROM sign_in_failures WHERE key_hash = $1 AND window_started_at = $2::timestamptz`,
          [key, owed.claim],
        ),
    );
  }

  // Named by when the session was opened, which its new id keeps (constitution row 30), so its count goes with it; a password's in a session opened without one, by the provider, since signing in again there would start it afresh.
  private async countOfSession(
    session: SessionPrincipal,
    given: Given,
  ): Promise<{ key: Buffer; opened: OpenedSession; issuer: string | null }> {
    const opened = await openedSessionOf(sqlOver(this.dataSource.manager), session.sessionId);
    if (!opened) throw sessionEnded();
    const issuer = given === 'password' ? opened.idp : null;
    const named = `${given}.${session.user.id}.${issuer ?? opened.opened_at}`;
    return { key: sessionFailuresKeyOf(this.env.secretKey, named), opened, issuer };
  }

  private codeTurn(
    named: Pick<SecondFactorTurn, 'userId' | 'session' | 'key' | 'pauseNotice'>,
    turn: { pausedUntil: Date | null; failures: number },
  ): SecondFactorTurn {
    return {
      ...named,
      codesLeft: Math.max(0, FAILURES_BEFORE_PAUSE - turn.failures),
      pausesForS: turn.pausedUntil && seconds(SIGN_IN_PAUSE_MS),
      pausedUntil: turn.pausedUntil,
      [SECOND_FACTOR_TURN]: true,
    };
  }

  private async pausedForS(key: Buffer): Promise<number> {
    const [paused] = await rawQuery<{ for_s: number }>(
      this.dataSource.manager,
      `SELECT ceil(extract(epoch FROM paused_until - now()))::int AS for_s FROM sign_in_failures WHERE key_hash = $1`,
      [key],
    );
    return Math.max(1, paused?.for_s ?? 1);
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
