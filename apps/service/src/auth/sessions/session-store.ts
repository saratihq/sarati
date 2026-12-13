import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource, EntityManager } from 'typeorm';

import { liveAccountSql } from '../../accounts/deleted-user';
import type { EnvConfig } from '../../config/env.config';
import { UserEntity } from '../../database/entities/user.entity';
import { newId } from '../../database/ids';
import { rawMutate, rawMutateReturning, rawQuery } from '../../database/raw-query';
import { sqlOver } from '../../database/sql-port';
import { REFRESH_REUSE_GRACE_MS, SESSION_LIFETIME_MS } from '../limits';
import { mintAccess } from './access-token';
import {
  type CarriesRefresh,
  issuedFor,
  newRefreshSecret,
  nextRefreshSecret,
  REFRESH_COOKIE,
  refreshMatches,
  type SessionMeta,
} from './refresh-cookie';
import { liveSessionSql, revokeSessions, type RevokeReason } from './session-rows';
import { methodOf, sessionDoorsOf, sessionRefusal, type SessionMethod } from './session-method';

/** An access token, when it expires, and when its session does. */
export interface AccessGrant {
  token: string;
  expires_at: string;
  session_expires_at: string;
}

/** A session just opened or confirmed: an access token, plus the rotated refresh cookie the response sets. */
export type IssuedSession = AccessGrant & CarriesRefresh;

/** A sign-in as it was judged before it took the account's row: against the password hash it checked, or as the identity it signed in through. */
export type JudgedSignIn =
  { method: 'password'; checkedHash: string | null } | { method: 'oidc'; idp: string; subject: string };

/** Why {@link SessionStore.open} opened no session: the account has since been deleted, or what the sign-in was judged on no longer holds. */
export type NotOpened = 'account_deleted' | 'judged_lapsed';

/** A session {@link SessionStore.openWith} opened, and what the sign-in wrote beside it. */
export interface Opened<T> {
  session: IssuedSession;
  alongside: T;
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

/** A refresh's answer: an access token, with the session's current cookie unless the secret presented was rotated away by a re-verification, or the session has ended. */
export type RefreshOutcome = { ended: false; grant: AccessGrant | IssuedSession } | { ended: true };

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

/** The one store of sessions: every signed-in request maps to a live row here (constitution row 30). */
@Injectable()
export class SessionStore {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly config: ConfigService<{ env: EnvConfig }, true>,
  ) {}

  private get secret(): string {
    return this.config.get('env', { infer: true }).secretKey;
  }

  /** Open a session for `userId`, signed in just now through `via`, in the caller's transaction. */
  create(em: EntityManager, userId: string, via: SessionMethod, meta: SessionMeta): Promise<IssuedSession> {
    return this.insert(em, newId(), userId, via, meta);
  }

  private async insert(
    em: EntityManager,
    id: string,
    userId: string,
    via: SessionMethod,
    meta: SessionMeta,
  ): Promise<IssuedSession> {
    const { secret, hash } = newRefreshSecret(id, this.secret);
    const [row] = await rawQuery<{ authenticated_at: Date; expires_at: Date }>(
      em,
      `INSERT INTO auth_sessions (id, user_id, method, idp, refresh_hash, authenticated_at, created_at, last_seen_at, expires_at, user_agent, ip)
       VALUES ($1, $2, $3, $4, $5, now(), now(), now(), now() + make_interval(secs => $6), $7, $8)
       RETURNING authenticated_at, expires_at`,
      [
        id,
        userId,
        via.method,
        via.method === 'oidc' ? via.idp : null,
        hash,
        SESSION_LIFETIME_MS / 1000,
        meta.userAgent,
        meta.ip,
      ],
    );
    return this.issue(
      { id, userId, via, authenticatedAt: row!.authenticated_at, expiresAt: row!.expires_at },
      secret,
    );
  }

  /** Open a session for a sign-in judged before it took the account's row, unless the account has since been deleted, its password is no longer the one checked, or the identity it signed in through was disconnected. */
  async open(userId: string, judged: JudgedSignIn, meta: SessionMeta): Promise<IssuedSession | NotOpened> {
    const opened = await this.openWith(userId, judged, meta, () => Promise.resolve(null));
    return typeof opened === 'string' ? opened : opened.session;
  }

  /** {@link open}, with what `alongside` writes in the same transaction once the session is in it, so the sign-in's writes commit with its session or not at all; in `within`, the caller's transaction, when it passes one. */
  openWith<T>(
    userId: string,
    judged: JudgedSignIn,
    meta: SessionMeta,
    alongside: (em: EntityManager, sessionId: string) => Promise<T>,
    within?: EntityManager,
  ): Promise<Opened<T> | NotOpened> {
    if (within) return this.openIn(within, userId, judged, meta, alongside);
    return this.dataSource.transaction((em) => {
      return this.openIn(em, userId, judged, meta, alongside);
    });
  }

  private async openIn<T>(
    em: EntityManager,
    userId: string,
    judged: JudgedSignIn,
    meta: SessionMeta,
    alongside: (em: EntityManager, sessionId: string) => Promise<T>,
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
    const session = await this.insert(em, id, userId, via, meta);
    return { session, alongside: await alongside(em, id) };
  }

  /** The live account a live session names; null for any session or account that has ended. */
  liveUser(sessionId: string, userId: string): Promise<UserEntity | null> {
    return this.dataSource.manager
      .createQueryBuilder(UserEntity, 'u')
      .innerJoin('auth_sessions', 's', 's.user_id = u.id')
      .where(`s.id = :sessionId AND u.id = :userId AND ${liveSessionSql('s')} AND ${liveAccountSql('u')}`, {
        sessionId,
        userId,
      })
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
          WHERE s.id = $1 AND ${liveSessionSql('s')} AND ${liveAccountSql('u')}
          FOR UPDATE OF s`,
        [cookie.sessionId],
      );
      const via = row && methodOf(row.method, row.idp);
      if (!row || !via || sessionRefusal(via, doors) !== null) return { ended: true };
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
        const grant = refreshMatches(rotatedTo.secret, row.refresh_hash)
          ? await this.issue(session, rotatedTo.secret)
          : await this.access({ ...session, authenticatedAt: gracedProof });
        return { ended: false, grant };
      }
      if (issuedFor(row.id, cookie.secret, this.secret)) {
        await this.revoke(row.user_id, row.id, 'refresh_reuse', em);
      }
      return { ended: true };
    });
  }

  /** Record that the holder of `sessionId` proved who they are just now, rotating its refresh secret; null once it has ended. */
  async stamp(userId: string, sessionId: string): Promise<IssuedSession | null> {
    const { secret, hash } = newRefreshSecret(sessionId, this.secret);
    const [row] = await rawMutateReturning<SessionRow>(
      this.dataSource.manager,
      `UPDATE auth_sessions s
          SET authenticated_at = now(), previous_refresh_hash = s.refresh_hash,
              previous_authenticated_at = s.authenticated_at, refresh_hash = $3, rotated_at = now()
        WHERE s.id = $1 AND s.user_id = $2 AND ${liveSessionSql('s')}
       RETURNING s.id, s.user_id, s.method, s.idp, s.authenticated_at, s.expires_at`,
      [sessionId, userId, hash],
    );
    const via = row && methodOf(row.method, row.idp);
    if (!row || !via) return null;
    return this.issue(
      {
        id: row.id,
        userId: row.user_id,
        via,
        authenticatedAt: row.authenticated_at,
        expiresAt: row.expires_at,
      },
      secret,
    );
  }

  /** End one live session of `userId`; false when it is not theirs or has already ended. */
  async revoke(
    userId: string,
    sessionId: string,
    reason: RevokeReason,
    em: EntityManager = this.dataSource.manager,
  ): Promise<boolean> {
    const ended = await rawMutateReturning<{ id: string }>(
      em,
      `UPDATE auth_sessions s SET revoked_at = now(), revoked_reason = $3
        WHERE s.id = $1 AND s.user_id = $2 AND ${liveSessionSql('s')} RETURNING s.id`,
      [sessionId, userId, reason],
    );
    return ended.length > 0;
  }

  /** End the session a sign-in recorded opening, whoever holds it, in the caller's transaction; never for an id a request names. */
  async endOpened(sessionId: string, reason: RevokeReason, em: EntityManager): Promise<void> {
    await rawMutate(
      em,
      `UPDATE auth_sessions s SET revoked_at = now(), revoked_reason = $2 WHERE s.id = $1 AND ${liveSessionSql('s')}`,
      [sessionId, reason],
    );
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

  /** End every live session of `userId` but `keep`; how many it ended. */
  revokeOthers(userId: string, keep: string): Promise<number> {
    return revokeSessions(sqlOver(this.dataSource.manager), userId, 'others_revoked', keep);
  }

  /** The live sessions of `userId`, newest first, `current` marking `currentSessionId`. */
  list(userId: string, currentSessionId: string): Promise<SessionListing[]> {
    return rawQuery<SessionListing>(
      this.dataSource.manager,
      `SELECT s.id, s.id = $2::uuid AS current, s.method, s.idp, s.created_at, s.last_seen_at, s.expires_at,
              s.user_agent, host(s.ip) AS ip
         FROM auth_sessions s
        WHERE s.user_id = $1 AND ${liveSessionSql('s')}
        ORDER BY s.created_at DESC, s.id`,
      [userId, currentSessionId],
    );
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
    session: Session,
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
    return this.issue(session, secret);
  }

  private async issue(session: Session, secret: string): Promise<IssuedSession> {
    return {
      ...(await this.access(session)),
      [REFRESH_COOKIE]: { value: `${session.id}.${secret}`, expiresAt: new Date(session.expiresAt) },
    };
  }

  private async access(session: Session): Promise<AccessGrant> {
    const { token, expiresAt } = await mintAccess(
      {
        sessionId: session.id,
        userId: session.userId,
        via: session.via,
        authenticatedAt: new Date(session.authenticatedAt),
      },
      this.secret,
    );
    return { token, expires_at: expiresAt, session_expires_at: new Date(session.expiresAt).toISOString() };
  }
}

interface Session {
  id: string;
  userId: string;
  via: SessionMethod;
  authenticatedAt: Date;
  expiresAt: Date;
}
