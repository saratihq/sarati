import type { DataSource, EntityManager } from 'typeorm';

import { liveAccountSql } from '../accounts/deleted-user';
import { wholeJson } from '../common/whole-json';
import { ACCOUNT_EVENT_LOCK_SPACE } from '../database/advisory-lock-spaces';
import { rawMutate } from '../database/raw-query';
import { type Sql, sqlOver } from '../database/sql-port';
import { personalOrgIdSql } from '../orgs/orgs.service';
import { SIGN_IN_EVENT_KEPT_DAYS, SIGN_IN_EVENT_ROWS_PER_DAY } from './limits';
import { lost, orLost } from './or-lost';
import type { SessionMethod } from './sessions/session-method';

const SIGNED_IN = 'user.signed_in';
const SESSION_REVOKED = 'user.session_revoked';
const SIGN_IN_PAUSED = 'user.sign_in_paused';
const CONFIRM_PAUSED = 'user.confirm_paused';
const SIGN_IN_EVENTS = [SIGNED_IN, SESSION_REVOKED, SIGN_IN_PAUSED, CONFIRM_PAUSED];
const TRIM_BATCH = 1_000;

/** What proved the second factor of a sign-in (persisted in `user.signed_in`). */
export type SecondFactorKind = 'totp' | 'backup_code';

/** Record `type` about `userId` in its personal workspace, in the caller's transaction; the payload names no address. */
export async function emitAccountEvent(
  sql: Sql,
  userId: string,
  type: string,
  payload: Record<string, unknown>,
): Promise<void> {
  await sql(
    `WITH emitted AS (
       INSERT INTO domain_events (id, org_id, actor_user_id, actor_type, type, subject_type, subject_id, payload, created_at)
       VALUES (gen_random_uuid(), ${personalOrgIdSql('$1::uuid')}, $1, 'system', $2, 'user', $1, $3::json, now())
       RETURNING id)
     SELECT id FROM emitted`,
    [userId, type, wholeJson(payload)],
  );
}

/** Record that whoever runs the instance connected `userId` to the provider `issuer`, or took it off, in the caller's transaction. */
export function recordOperatorIdentity(
  sql: Sql,
  userId: string,
  issuer: string,
  change: 'linked' | 'unlinked',
): Promise<void> {
  return emitAccountEvent(sql, userId, `user.identity_${change}`, { issuer, via: 'operator' });
}

/** A session that opened: how, when its sign-in began, and what proved its second factor. `signedInAt` names it in its records, since an act that keeps a session gives it a new id. */
export interface SignedIn {
  via: SessionMethod;
  signedInAt: Date;
  secondFactor: SecondFactorKind | null;
}

/** Record that a session opened, in the transaction opening it and after its other writes; a record that fails is lost, never the sign-in (constitution row 30). */
export function recordSignedIn(sql: Sql, userId: string, signIn: SignedIn): Promise<void> {
  const { via, signedInAt, secondFactor } = signIn;
  const issuer = via.method === 'oidc' ? via.idp : null;
  const payload = {
    signed_in_at: signedInAt.toISOString(),
    method: via.method,
    issuer,
    second_factor: secondFactor,
  };
  return orLost(sql, SIGNED_IN, [userId], (timed) => {
    return writeInDay(timed, userId, SIGNED_IN, payload, SIGN_IN_EVENT_ROWS_PER_DAY);
  });
}

/** Record that one act ended the active sessions that signed in at `signedInAt`, in the transaction ending them; a record that fails is lost, never the ending (constitution row 30). */
export function recordSessionsRevoked(
  sql: Sql,
  userId: string,
  signedInAt: readonly Date[],
  reason: string,
): Promise<void> {
  const only = signedInAt.length === 1 ? signedInAt[0]!.toISOString() : null;
  const payload = { reason, sessions: signedInAt.length, signed_in_at: only };
  return orLost(sql, SESSION_REVOKED, [userId], (timed) => {
    return writeInDay(timed, userId, SESSION_REVOKED, payload, SIGN_IN_EVENT_ROWS_PER_DAY);
  });
}

/** What wrong guesses paused: `factor` at sign-in, or, given `lastTry`, the signed-in device that gave the last of them, only there or, given its `issuer`, on every device signed in through that provider. */
export interface Paused {
  factor: 'password' | 'second_factor';
  until: Date;
  lastTry: { signedInAt: Date; issuer: string | null } | null;
}

/** Record that wrong guesses on `userId` paused what `paused` says, in a transaction of its own, unless the account is deleted: at sign-in, one row a day for each factor. Never rejects. */
export async function recordPaused(dataSource: DataSource, userId: string, paused: Paused): Promise<void> {
  const { factor, until, lastTry } = paused;
  const type = lastTry ? CONFIRM_PAUSED : SIGN_IN_PAUSED;
  const device = lastTry && { signed_in_at: lastTry.signedInAt.toISOString(), issuer: lastTry.issuer };
  try {
    await dataSource.transaction((em) => {
      return orLost(sqlOver(em), type, [userId], async (sql) => {
        const live = await sql(`SELECT 1 FROM users u WHERE u.id = $1 AND ${liveAccountSql('u')} FOR SHARE`, [
          userId,
        ]);
        if (live.length === 0) return;
        const payload = { factor, paused_until: until.toISOString(), ...device };
        await writeInDay(sql, userId, type, payload, device ? SIGN_IN_EVENT_ROWS_PER_DAY : 0);
      });
    });
  } catch (err) {
    lost(type, [userId], err);
  }
}

/** Delete the sign-in events past {@link SIGN_IN_EVENT_KEPT_DAYS}, and no other type: admission, invite emails and account deletion read those; how many it deleted. */
export async function trimSignInEvents(em: EntityManager): Promise<number> {
  let trimmed = 0;
  for (;;) {
    const batch = await rawMutate(
      em,
      `DELETE FROM domain_events WHERE id IN (
         SELECT id FROM domain_events
          WHERE type = ANY($1::text[]) AND created_at < now() - make_interval(days => $2)
          ORDER BY created_at LIMIT $3)`,
      [SIGN_IN_EVENTS, SIGN_IN_EVENT_KEPT_DAYS, TRIM_BATCH],
    );
    trimmed += batch;
    if (batch < TRIM_BATCH) return trimmed;
  }
}

// Counted and written under the account's lock, so `ownRows` holds for writes at the same moment; the rest of the UTC day share one row, its `count` and `last_at` theirs and the rest of its payload the last one's.
async function writeInDay(
  sql: Sql,
  userId: string,
  type: string,
  payload: Record<string, unknown>,
  ownRows: number,
): Promise<void> {
  await sql('SELECT pg_advisory_xact_lock($1, hashtext($2))', [ACCOUNT_EVENT_LOCK_SPACE, userId]);
  const [today] = await sql<{ own: number; shared: string | null }>(
    `SELECT count(*) FILTER (WHERE e.payload ->> 'count' IS NULL)::int AS own,
            max(e.id::text) FILTER (WHERE e.payload ->> 'count' IS NOT NULL) AS shared
       FROM domain_events e
      WHERE e.org_id = ${personalOrgIdSql('$1::uuid')} AND e.type = $2 AND e.subject_id = $1::text
        AND e.created_at >= date_trunc('day', now(), 'UTC')
        AND e.created_at < date_trunc('day', now(), 'UTC') + interval '1 day'
        AND e.payload ->> 'factor' IS NOT DISTINCT FROM $3::text`,
    [userId, type, payload.factor ?? null],
  );
  const at = new Date().toISOString();
  if (today!.shared) {
    await sql(
      `WITH added AS (
         UPDATE domain_events e
            SET payload = (e.payload::jsonb || $2::jsonb
                           || jsonb_build_object('count', (e.payload ->> 'count')::int + 1))::json
          WHERE e.id = $1::uuid RETURNING e.id)
       SELECT id FROM added`,
      [today!.shared, wholeJson({ ...payload, last_at: at })],
    );
    return;
  }
  const own = today!.own < ownRows;
  await emitAccountEvent(sql, userId, type, own ? payload : { ...payload, count: 1, last_at: at });
}
