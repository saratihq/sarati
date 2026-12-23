import { createHash, randomBytes } from 'node:crypto';

import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource, EntityManager } from 'typeorm';

import { liveAccountSql } from '../../accounts/deleted-user';
import type { EnvConfig } from '../../config/env.config';
import { UserEntity } from '../../database/entities/user.entity';
import { isIdShape, newId } from '../../database/ids';
import { rawMutate, rawMutateReturning, rawQuery } from '../../database/raw-query';
import { sqlOver } from '../../database/sql-port';
import { recordSignedIn, type SecondFactorKind } from '../account-events';
import {
  REFRESH_RETRIED_FOR_SECONDS,
  REFRESH_REUSE_GRACE_MS,
  SECOND_FACTOR_ATTEMPTS,
  SECOND_FACTOR_TTL_MS,
  SESSION_LIFETIME_MS,
} from '../limits';
import { enrolledSql } from '../two-step/second-factors';
import { deviceNameOf } from './device';
import {
  type AccessGrant,
  accessTo,
  type IssuedSession,
  issueSession,
  type SessionToIssue,
} from './issued-session';
import {
  issuedFor,
  newRefreshSecret,
  nextRefreshSecret,
  refreshMatches,
  type SessionMeta,
} from './refresh-cookie';
import {
  acceptedSessionSql,
  type EndedRow,
  endOtherSessions,
  liveSessionSql,
  type OthersEnded,
  recordEndings,
  type RevokeReason,
  type SessionState,
} from './session-rows';
import { methodOf, sessionDoorsOf, sessionRefusal, type SessionMethod } from './session-method';

/** A sign-in of an account with two-step verification on, waiting for its second factor: the token that factor is given with, and when it lapses; no session yet, and nothing about the account. */
export interface SecondFactorStep {
  second_factor_required: true;
  second_factor_token: string;
  expires_in: number;
  expires_at: string;
}

/** What a sign-in opened: a session, or the second-factor step its account waits at (constitution row 33). */
export type Minted = IssuedSession | SecondFactorStep;

/** Whether a sign-in opened a second-factor step rather than a session. */
export function isSecondFactorStep(minted: Minted): minted is SecondFactorStep {
  return 'second_factor_required' in minted;
}

/** What a provider sign-in carries to its second factor, done only once the step passes: the invite it was given, and the address it follows. */
export interface StepCarry {
  invite: string | null;
  address: string | null;
}

/** What a second-factor step carried, and the session it becomes. */
export interface Carried extends StepCarry {
  sessionId: string;
  userId: string;
  via: SessionMethod;
}

/** One code counted against a second-factor step: the account it waits for, the codes it has left after this one, whether it moves the account's address, and whether it carries an invite to accept. */
export interface StepAttempt {
  userId: string;
  attemptsLeft: number;
  movesAddress: boolean;
  carriesInvite: boolean;
}

/** Why {@link SessionStore.promote} made no session: the account has since been deleted, or the step ended meanwhile. */
export type NotPromoted = 'account_deleted' | 'step_ended';

/** How a session's holder last proved who they are: a password, a provider, or a second factor, the only one an account with two-step on may re-verify with. */
export type ReverifyProof = 'password' | 'provider' | 'second_factor';

const NO_CARRY: StepCarry = { invite: null, address: null };
const STEP_SECRET_BYTES = 32;
const STEP_SECRET_SHAPE = /^[A-Za-z0-9_-]{43}$/;

const stepHashOf = (secret: string): string => createHash('sha256').update(secret).digest('hex');

function stepOf(token: string): { sessionId: string; secret: string } | null {
  const [sessionId, secret, ...rest] = token.split('.');
  if (rest.length > 0 || !sessionId || !isIdShape(sessionId) || !secret || !STEP_SECRET_SHAPE.test(secret)) {
    return null;
  }
  return { sessionId, secret };
}

/** A sign-in as it was judged before it took the account's row: against the password hash it checked, or as the identity it signed in through. */
export type JudgedSignIn =
  { method: 'password'; checkedHash: string | null } | { method: 'oidc'; idp: string; subject: string };

/** Why {@link SessionStore.open} opened no session: the account has since been deleted, or what the sign-in was judged on no longer holds. */
export type NotOpened = 'account_deleted' | 'judged_lapsed';

/** A session or step {@link SessionStore.openWith} opened, and what the sign-in wrote beside it. */
export interface Opened<T> {
  session: Minted;
  alongside: T;
}

/** The row a sign-in opened, and whether it waits for a second factor. */
export interface OpenedRow {
  sessionId: string;
  pending: boolean;
}

/** Whether `userId` still signs in as `subject` at `idp`; a statement of its own, so it sees a disconnect that committed while the caller waited for its lock. */
export async function stillConnected(
  em: EntityManager,
  userId: string,
  idp: string,
  subject: string,
): Promise<boolean> {
  const identity = await rawQuery(
    em,
    `SELECT 1 FROM user_identities WHERE user_id = $1 AND issuer = $2 AND subject = $3`,
    [userId, idp, subject],
  );
  return identity.length > 0;
}

/** A refresh's answer: an access token, with the session's current cookie unless the secret presented was rotated away by a re-verification, or the session has ended — `unknown` when its cookie was issued here for a session no longer known by that id. */
export type RefreshOutcome =
  { ended: false; grant: AccessGrant | IssuedSession } | { ended: true; unknown: boolean };

/** A live session as the device list shows it. */
export interface SessionListing {
  id: string;
  current: boolean;
  method: SessionMethod['method'];
  idp: string | null;
  created_at: Date;
  last_seen_at: Date;
  expires_at: Date;
  user_agent: string | null;
  /** Its browser and system by name ({@link deviceNameOf}), or null. */
  device: string | null;
  ip: string | null;
}

interface SessionRow {
  id: string;
  user_id: string;
  method: string;
  idp: string | null;
  refresh_hash: string;
  previous_refresh_hash: string | null;
  previous_authenticated_at: Date | null;
  rotated_at: Date | null;
  authenticated_at: Date;
  expires_at: Date;
}

/** What the one INSERT of a session row made: a session and when it signed in, or a step, which is no sign-in yet. */
interface Inserted {
  minted: Minted;
  signedInAt: Date | null;
}

/** The one store of sessions: every signed-in request maps to a live, active row here (constitution rows 30 and 33). */
@Injectable()
export class SessionStore {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly config: ConfigService<{ env: EnvConfig }, true>,
  ) {}

  private get secret(): string {
    return this.config.get('env', { infer: true }).secretKey;
  }

  /** Open a session for `userId`, signed in just now through `via`, in the caller's transaction; a second-factor step instead while its account has two-step verification on. */
  async create(em: EntityManager, userId: string, via: SessionMethod, meta: SessionMeta): Promise<Minted> {
    const { minted, signedInAt } = await this.insert(em, newId(), userId, via, meta, NO_CARRY);
    if (signedInAt) await recordSignedIn(sqlOver(em), userId, { via, signedInAt, secondFactor: null });
    return minted;
  }

  // The one INSERT of a session row: whether the account has two-step on is read in the statement itself, under the account row the door holds (constitution row 33).
  private async insert(
    em: EntityManager,
    id: string,
    userId: string,
    via: SessionMethod,
    meta: SessionMeta,
    carry: StepCarry,
  ): Promise<Inserted> {
    const refresh = newRefreshSecret(id, this.secret);
    const step = randomBytes(STEP_SECRET_BYTES).toString('base64url');
    const [row] = await rawQuery<{
      state: SessionState;
      created_at: Date;
      authenticated_at: Date;
      expires_at: Date;
    }>(
      em,
      `INSERT INTO auth_sessions (id, user_id, method, idp, refresh_hash, authenticated_at, created_at, last_seen_at, expires_at,
                                  user_agent, ip, state, second_factor_hash, pending_invite, pending_address)
       SELECT $1::uuid, $2::uuid, $3, $4, $5, now(), now(), now(),
              now() + make_interval(secs => CASE WHEN f.enrolled THEN $9::float8 ELSE $6::float8 END), $7, $8::inet,
              CASE WHEN f.enrolled THEN 'pending_second_factor' ELSE 'active' END,
              CASE WHEN f.enrolled THEN $10 END, CASE WHEN f.enrolled THEN $11 END, CASE WHEN f.enrolled THEN $12 END
         FROM (SELECT ${enrolledSql('$2::uuid')} AS enrolled) f
       RETURNING state, created_at, authenticated_at, expires_at`,
      [
        id,
        userId,
        via.method,
        via.method === 'oidc' ? via.idp : null,
        refresh.hash,
        SESSION_LIFETIME_MS / 1000,
        meta.userAgent,
        meta.ip,
        SECOND_FACTOR_TTL_MS / 1000,
        stepHashOf(step),
        carry.invite,
        carry.address,
      ],
    );
    if (row!.state === 'active') {
      const session = {
        id,
        userId,
        via,
        authenticatedAt: row!.authenticated_at,
        expiresAt: row!.expires_at,
      };
      return {
        minted: await issueSession(session, refresh.secret, this.secret),
        signedInAt: row!.created_at,
      };
    }
    const waiting: SecondFactorStep = {
      second_factor_required: true,
      second_factor_token: `${id}.${step}`,
      expires_in: SECOND_FACTOR_TTL_MS / 1000,
      expires_at: new Date(row!.expires_at).toISOString(),
    };
    return { minted: waiting, signedInAt: null };
  }

  /** Open a session for a sign-in judged before it took the account's row, or its second-factor step, unless the account has since been deleted, its password is no longer the one checked, or the identity it signed in through was disconnected; in `within`, the caller's transaction, when it passes one. */
  async open(
    userId: string,
    judged: JudgedSignIn,
    meta: SessionMeta,
    within?: EntityManager,
  ): Promise<Minted | NotOpened> {
    const opened = await this.openWith(userId, judged, meta, () => Promise.resolve(null), within);
    return typeof opened === 'string' ? opened : opened.session;
  }

  /** {@link open}, with what `alongside` writes in the same transaction once the row is in it, so the sign-in's writes commit with it or not at all, and what a step carries to its second factor; in `within`, the caller's transaction, when it passes one. */
  openWith<T>(
    userId: string,
    judged: JudgedSignIn,
    meta: SessionMeta,
    alongside: (em: EntityManager, opened: OpenedRow) => Promise<T>,
    within?: EntityManager,
    carry: StepCarry = NO_CARRY,
  ): Promise<Opened<T> | NotOpened> {
    if (within) return this.openIn(within, userId, judged, meta, alongside, carry);
    return this.dataSource.transaction((em) => {
      return this.openIn(em, userId, judged, meta, alongside, carry);
    });
  }

  private async openIn<T>(
    em: EntityManager,
    userId: string,
    judged: JudgedSignIn,
    meta: SessionMeta,
    alongside: (em: EntityManager, opened: OpenedRow) => Promise<T>,
    carry: StepCarry,
  ): Promise<Opened<T> | NotOpened> {
    const [held] = await rawQuery<{ hashed_password: string | null }>(
      em,
      `SELECT u.hashed_password FROM users u WHERE u.id = $1 AND ${liveAccountSql('u')} FOR SHARE`,
      [userId],
    );
    if (!held) return 'account_deleted';
    const lapsed =
      judged.method === 'password'
        ? held.hashed_password !== judged.checkedHash
        : !(await stillConnected(em, userId, judged.idp, judged.subject));
    if (lapsed) return 'judged_lapsed';
    const id = newId();
    const via: SessionMethod =
      judged.method === 'password' ? { method: 'password' } : { method: 'oidc', idp: judged.idp };
    const { minted, signedInAt } = await this.insert(em, id, userId, via, meta, carry);
    const done = await alongside(em, { sessionId: id, pending: signedInAt === null });
    if (signedInAt) await recordSignedIn(sqlOver(em), userId, { via, signedInAt, secondFactor: null });
    return { session: minted, alongside: done };
  }

  /** Count one code against the second-factor step `token` names, in a statement of its own before the code is judged; null once that step is unknown, ended, lapsed or out of codes. */
  async takeStepAttempt(token: string): Promise<StepAttempt | null> {
    const step = stepOf(token);
    if (!step) return null;
    const [row] = await rawMutateReturning<{
      user_id: string;
      attempts: number;
      moves_address: boolean;
      carries_invite: boolean;
    }>(
      this.dataSource.manager,
      `UPDATE auth_sessions s SET second_factor_attempts = s.second_factor_attempts + 1
        WHERE s.id = $1 AND s.state = 'pending_second_factor' AND ${liveSessionSql('s')}
          AND s.second_factor_hash = $2 AND s.second_factor_attempts < $3
       RETURNING s.user_id, s.second_factor_attempts AS attempts, s.pending_address IS NOT NULL AS moves_address,
                 s.pending_invite IS NOT NULL AS carries_invite`,
      [step.sessionId, stepHashOf(step.secret), SECOND_FACTOR_ATTEMPTS],
    );
    if (!row) return null;
    return {
      userId: row.user_id,
      attemptsLeft: SECOND_FACTOR_ATTEMPTS - row.attempts,
      movesAddress: row.moves_address,
      carriesInvite: row.carries_invite,
    };
  }

  /** Make the second-factor step `token` names the session it waits to be, in the caller's transaction, once `judge` proves its account there: under the account's row, held to update when the step moves its address, then the step's row; it begins now, proven by `factor`, and `alongside` does what the step carried. */
  async promote<T>(
    em: EntityManager,
    token: string,
    attempt: StepAttempt,
    factor: SecondFactorKind,
    judge: (em: EntityManager) => Promise<void>,
    alongside: (em: EntityManager, carried: Carried) => Promise<T>,
  ): Promise<{ session: IssuedSession; alongside: T } | NotPromoted> {
    const step = stepOf(token);
    if (!step) return 'step_ended';
    const [account] = await rawQuery(
      em,
      `SELECT u.id FROM users u WHERE u.id = $1 AND ${liveAccountSql('u')}
          ${attempt.movesAddress ? 'FOR NO KEY UPDATE' : 'FOR SHARE'}`,
      [attempt.userId],
    );
    if (!account) return 'account_deleted';
    const [held] = await rawQuery<{
      method: string;
      idp: string | null;
      pending_invite: string | null;
      pending_address: string | null;
    }>(
      em,
      `SELECT s.method, s.idp, s.pending_invite, s.pending_address FROM auth_sessions s
        WHERE s.id = $1 AND s.user_id = $2 AND s.state = 'pending_second_factor' AND ${liveSessionSql('s')}
          AND s.second_factor_hash = $3
        FOR UPDATE`,
      [step.sessionId, attempt.userId, stepHashOf(step.secret)],
    );
    const via = held && methodOf(held.method, held.idp);
    if (!held || !via) return 'step_ended';
    await judge(em);
    const refresh = newRefreshSecret(step.sessionId, this.secret);
    const [row] = await rawMutateReturning<{ created_at: Date; authenticated_at: Date; expires_at: Date }>(
      em,
      `UPDATE auth_sessions
          SET state = 'active', authenticated_at = now(), last_seen_at = now(),
              expires_at = now() + make_interval(secs => $2), refresh_hash = $3, second_factor_hash = NULL,
              pending_invite = NULL, pending_address = NULL
        WHERE id = $1
       RETURNING created_at, authenticated_at, expires_at`,
      [step.sessionId, SESSION_LIFETIME_MS / 1000, refresh.hash],
    );
    const session = {
      id: step.sessionId,
      userId: attempt.userId,
      via,
      authenticatedAt: row!.authenticated_at,
      expiresAt: row!.expires_at,
    };
    const carried = await alongside(em, {
      sessionId: step.sessionId,
      userId: attempt.userId,
      via,
      invite: held.pending_invite,
      address: held.pending_address,
    });
    const signedIn = { via, signedInAt: row!.created_at, secondFactor: factor };
    await recordSignedIn(sqlOver(em), attempt.userId, signedIn);
    return { session: await issueSession(session, refresh.secret, this.secret), alongside: carried };
  }

  /** The live account an accepted session names; null for any session or account that has ended, and for a sign-in still waiting for its second factor. */
  liveUser(sessionId: string, userId: string): Promise<UserEntity | null> {
    return this.dataSource.manager
      .createQueryBuilder(UserEntity, 'u')
      .innerJoin('auth_sessions', 's', 's.user_id = u.id')
      .where(
        `s.id = :sessionId AND u.id = :userId AND ${acceptedSessionSql('s')} AND ${liveAccountSql('u')}`,
        {
          sessionId,
          userId,
        },
      )
      .getOne();
  }

  /** Trade a refresh cookie for an access token, rotating its secret; a secret this session issued, neither current nor just rotated away, ends it. */
  async refresh(cookie: { sessionId: string; secret: string }, meta: SessionMeta): Promise<RefreshOutcome> {
    const doors = sessionDoorsOf(this.config.get('env', { infer: true }));
    return this.dataSource.transaction(async (em): Promise<RefreshOutcome> => {
      const [row] = await rawQuery<SessionRow>(
        em,
        `SELECT s.id, s.user_id, s.method, s.idp, s.refresh_hash, s.previous_refresh_hash, s.previous_authenticated_at,
                s.rotated_at, s.authenticated_at, s.expires_at
           FROM auth_sessions s JOIN users u ON u.id = s.user_id
          WHERE s.id = $1 AND ${acceptedSessionSql('s')} AND ${liveAccountSql('u')}
          FOR UPDATE OF s`,
        [cookie.sessionId],
      );
      const via = row && methodOf(row.method, row.idp);
      if (!row) return { ended: true, unknown: await this.unknown(em, cookie) };
      if (!via || sessionRefusal(via, doors) !== null) return { ended: true, unknown: false };
      const session = {
        id: row.id,
        userId: row.user_id,
        via,
        authenticatedAt: row.authenticated_at,
        expiresAt: row.expires_at,
      };
      if (refreshMatches(cookie.secret, row.refresh_hash)) {
        return { ended: false, grant: await this.rotate(em, session, cookie.secret, meta) };
      }
      const gracedProof = this.gracedProof(cookie.secret, row);
      if (gracedProof) {
        const rotatedTo = nextRefreshSecret(row.id, cookie.secret, this.secret);
        if (!refreshMatches(rotatedTo.secret, row.refresh_hash)) {
          return {
            ended: false,
            grant: await accessTo({ ...session, authenticatedAt: gracedProof }, this.secret),
          };
        }
        // This answer may be lost as the last one was, so the grace runs again from it.
        await rawMutate(
          em,
          `UPDATE auth_sessions SET rotated_at = now()
            WHERE id = $1 AND last_seen_at > now() - make_interval(secs => $2)`,
          [row.id, REFRESH_RETRIED_FOR_SECONDS],
        );
        return { ended: false, grant: await issueSession(session, rotatedTo.secret, this.secret) };
      }
      if (issuedFor(row.id, cookie.secret, this.secret)) {
        await this.revoke(row.user_id, row.id, 'refresh_reuse', em);
      }
      return { ended: true, unknown: false };
    });
  }

  // A cookie this server issued for an id no row has: given up for a new one, or swept.
  private async unknown(em: EntityManager, cookie: { sessionId: string; secret: string }): Promise<boolean> {
    if (!issuedFor(cookie.sessionId, cookie.secret, this.secret)) return false;
    const rows = await rawQuery(em, `SELECT 1 FROM auth_sessions WHERE id = $1`, [cookie.sessionId]);
    return rows.length === 0;
  }

  /** Record that the holder of `sessionId` proved who they are just now by `proof`, rotating its refresh secret; null once it has ended, or when its account has two-step on and the proof was not its second factor. */
  async stamp(
    userId: string,
    sessionId: string,
    proof: ReverifyProof,
    em: EntityManager = this.dataSource.manager,
  ): Promise<IssuedSession | null> {
    const { secret, hash } = newRefreshSecret(sessionId, this.secret);
    const [row] = await rawMutateReturning<SessionRow>(
      em,
      `UPDATE auth_sessions s
          SET authenticated_at = now(), previous_refresh_hash = s.refresh_hash,
              previous_authenticated_at = s.authenticated_at, refresh_hash = $3, rotated_at = now()
        WHERE s.id = $1 AND s.user_id = $2 AND ${acceptedSessionSql('s')}
          AND ($4::boolean OR NOT ${enrolledSql('s.user_id')})
       RETURNING s.id, s.user_id, s.method, s.idp, s.authenticated_at, s.expires_at`,
      [sessionId, userId, hash, proof === 'second_factor'],
    );
    const via = row && methodOf(row.method, row.idp);
    if (!row || !via) return null;
    return issueSession(
      {
        id: row.id,
        userId: row.user_id,
        via,
        authenticatedAt: row.authenticated_at,
        expiresAt: row.expires_at,
      },
      secret,
      this.secret,
    );
  }

  /** End one live session of `userId`, in the caller's transaction when it passes one; false when it is not theirs or has already ended. */
  async revoke(
    userId: string,
    sessionId: string,
    reason: RevokeReason,
    within?: EntityManager,
  ): Promise<boolean> {
    if (!within) {
      return this.dataSource.transaction((em) => {
        return this.revoke(userId, sessionId, reason, em);
      });
    }
    const ended = await rawMutateReturning<EndedRow>(
      within,
      `UPDATE auth_sessions s SET revoked_at = now(), revoked_reason = $3
        WHERE s.id = $1 AND s.user_id = $2 AND ${liveSessionSql('s')} RETURNING s.state, s.created_at`,
      [sessionId, userId, reason],
    );
    await recordEndings(sqlOver(within), userId, ended, reason);
    return ended.length > 0;
  }

  /** End the session a sign-in recorded opening, whoever holds it, in the caller's transaction; never for an id a request names. */
  async endOpened(sessionId: string, reason: RevokeReason, em: EntityManager): Promise<void> {
    const ended = await rawMutateReturning<EndedRow & { user_id: string }>(
      em,
      `UPDATE auth_sessions s SET revoked_at = now(), revoked_reason = $2
        WHERE s.id = $1 AND ${liveSessionSql('s')} RETURNING s.state, s.created_at, s.user_id`,
      [sessionId, reason],
    );
    for (const row of ended) await recordEndings(sqlOver(em), row.user_id, [row], reason);
  }

  /** Sign out the session a refresh cookie names, by any secret this server issued it; a forged one ends nothing. */
  async signOut(cookie: { sessionId: string; secret: string }): Promise<void> {
    if (!issuedFor(cookie.sessionId, cookie.secret, this.secret)) return;
    const [row] = await rawQuery<{ user_id: string }>(
      this.dataSource.manager,
      `SELECT user_id FROM auth_sessions WHERE id = $1`,
      [cookie.sessionId],
    );
    if (row) await this.revoke(row.user_id, cookie.sessionId, 'signed_out');
  }

  /** End every live session of `userId` but `keep`, which goes on under a new id ({@link endOtherSessions}); null, ending none, once `keep` has ended. */
  revokeOthers(userId: string, keep: string): Promise<OthersEnded | null> {
    return this.dataSource.transaction(async (em) => {
      const sql = sqlOver(em);
      // Row 20: the account's row before its sessions, held to update so two sessions ending each other take turns.
      await sql(`SELECT 1 FROM users u WHERE u.id = $1 FOR NO KEY UPDATE`, [userId]);
      return endOtherSessions(sql, { userId, keep, reason: 'others_revoked', secretKey: this.secret });
    });
  }

  /** The accepted sessions of `userId`, newest first, `current` marking `currentSessionId`. */
  async list(userId: string, currentSessionId: string): Promise<SessionListing[]> {
    const sessions = await rawQuery<Omit<SessionListing, 'device'>>(
      this.dataSource.manager,
      `SELECT s.id, s.id = $2::uuid AS current, s.method, s.idp, s.created_at, s.last_seen_at, s.expires_at,
              s.user_agent, host(s.ip) AS ip
         FROM auth_sessions s
        WHERE s.user_id = $1 AND ${acceptedSessionSql('s')}
        ORDER BY s.created_at DESC, s.id`,
      [userId, currentSessionId],
    );
    return sessions.map((session) => ({ ...session, device: deviceNameOf(session.user_agent) }));
  }

  private gracedProof(secret: string, row: SessionRow): Date | null {
    const rotatedAt = row.rotated_at ? new Date(row.rotated_at).getTime() : 0;
    if (
      Date.now() - rotatedAt > REFRESH_REUSE_GRACE_MS ||
      !refreshMatches(secret, row.previous_refresh_hash)
    ) {
      return null;
    }
    return row.previous_authenticated_at;
  }

  private async rotate(
    em: EntityManager,
    session: SessionToIssue,
    presented: string,
    meta: SessionMeta,
  ): Promise<IssuedSession> {
    const { secret, hash } = nextRefreshSecret(session.id, presented, this.secret);
    await rawMutate(
      em,
      `UPDATE auth_sessions SET previous_refresh_hash = refresh_hash, previous_authenticated_at = authenticated_at,
              refresh_hash = $2, rotated_at = now(), last_seen_at = now(), user_agent = $3, ip = $4
        WHERE id = $1`,
      [session.id, hash, meta.userAgent, meta.ip],
    );
    return issueSession(session, secret, this.secret);
  }
}
