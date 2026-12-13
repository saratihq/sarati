import { createHmac, hkdfSync } from 'node:crypto';

import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource, EntityManager } from 'typeorm';

import type { EnvConfig } from '../../config/env.config';
import { rawMutate, rawQuery } from '../../database/raw-query';
import { type Sql, sqlOver } from '../../database/sql-port';
import { MailDispatcher } from '../../mail/mail-dispatcher';
import { heldMailboxOf } from '../../mail/recipient';
import { signInPausedMail } from '../../mail/templates/password';
import { FAILURE_WINDOW_MS, FAILURES_BEFORE_PAUSE, FAILURES_KEPT_MS, SIGN_IN_PAUSE_MS } from '../limits';
import { verifyPassword } from './password';

/** A password never verified against a real hash still costs time, so a password check cannot be an account oracle. */
const DUMMY_HASH =
  'scrypt$32768$8$1$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

/** The account a password is checked for: its id, the address it holds, and its password's hash, null when it has none. */
export interface PasswordHolder {
  id: string;
  email: string;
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

/** Wrong passwords per mailbox (constitution row 30): each password is counted against the mailbox its address names before it is judged, so within an hour only 10 are ever judged there under any spelling; the 10th pauses its password sign-in for an hour, alike for an address with no account, and a 10th that was wrong is emailed to an account that has a password, at the address it holds. */
@Injectable()
export class SignInFailures {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly config: ConfigService<{ env: EnvConfig }, true>,
    private readonly dispatcher: MailDispatcher,
  ) {}

  /** Whether `password` is the password of `holder`, the account at `email` or null for none: counted against the address before it is judged, never judged while that address's password sign-in is paused, and judged as long when there is no account or no password. */
  async check(email: string, password: string, holder: PasswordHolder | null): Promise<boolean> {
    const env = this.config.get('env', { infer: true });
    const key = failureKeyOf(env.secretKey, email);
    const turn = await this.take(key);
    if (!turn) return false;
    const hash = holder?.hashedPassword ?? null;
    if ((await verifyPassword(password, hash ?? DUMMY_HASH)) && hash !== null) {
      await clearSignInFailures(sqlOver(this.dataSource.manager), key);
      return true;
    }
    if (turn.pausedUntil && holder?.hashedPassword) {
      this.dispatcher.dispatch(
        {
          purpose: 'sign_in_paused',
          ref: holder.id,
          to: holder.email,
          idempotencyKey: `sign_in_paused:${holder.id}:${turn.pausedUntil.getTime()}`,
        },
        () =>
          Promise.resolve(
            signInPausedMail({ pausedForS: seconds(SIGN_IN_PAUSE_MS), frontendUrl: env.frontendUrl }),
          ),
      );
    }
    return false;
  }

  // One statement under the address's row lock, so of guesses at once each counts every one before it; none while it is paused.
  private async take(key: Buffer): Promise<{ pausedUntil: Date | null } | null> {
    const [row] = await rawQuery<{ paused_until: Date | null }>(
      this.dataSource.manager,
      `INSERT INTO sign_in_failures AS f (key_hash, failures, window_started_at, paused_until)
       VALUES ($1, 1, now(), CASE WHEN $3 <= 1 THEN now() + make_interval(secs => $4) END)
       ON CONFLICT (key_hash) DO UPDATE SET
         failures = ${COUNTED},
         window_started_at = CASE WHEN ${FRESH} THEN now() ELSE f.window_started_at END,
         paused_until = CASE WHEN ${COUNTED} >= $3 THEN now() + make_interval(secs => $4) END,
         updated_at = now()
       WHERE f.paused_until IS NULL OR f.paused_until <= now()
       RETURNING f.paused_until`,
      [key, seconds(FAILURE_WINDOW_MS), FAILURES_BEFORE_PAUSE, seconds(SIGN_IN_PAUSE_MS)],
    );
    return row ? { pausedUntil: row.paused_until } : null;
  }
}
