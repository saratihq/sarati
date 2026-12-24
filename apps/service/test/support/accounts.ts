import { randomBytes, randomUUID } from 'node:crypto';

import type { Client } from 'pg';

import { hashPassword } from '../../src/auth/local/password';
import { SESSION_LIFETIME_MS } from '../../src/auth/limits';
import { mintAccess } from '../../src/auth/sessions/access-token';
import { newRefreshSecret } from '../../src/auth/sessions/refresh-cookie';
import type { SessionMethod } from '../../src/auth/sessions/session-method';
import { insertPersonalOrgs } from './personal-org';

/** Opens an active session row for `userId`, its holder verified `verifiedAgoMs` ago, and returns an access token for it, as a sign-in would. */
export async function sessionFor(
  db: Pick<Client, 'query'>,
  userId: string,
  secret: string,
  { via = { method: 'password' }, verifiedAgoMs = 0 }: { via?: SessionMethod; verifiedAgoMs?: number } = {},
): Promise<string> {
  const sessionId = randomUUID();
  const authenticatedAt = new Date(Date.now() - verifiedAgoMs);
  await db.query(
    `INSERT INTO auth_sessions (id, user_id, method, idp, refresh_hash, authenticated_at, expires_at, state)
     VALUES ($1, $2, $3, $4, $5, $6, $6::timestamptz + make_interval(secs => $7), 'active')`,
    [
      sessionId,
      userId,
      via.method,
      via.method === 'oidc' ? via.idp : null,
      newRefreshSecret(sessionId, secret).hash,
      authenticatedAt,
      SESSION_LIFETIME_MS / 1000,
    ],
  );
  return (await mintAccess({ sessionId, userId, via, authenticatedAt }, secret)).token;
}

/** A seeded account: its id, address, personal org, password and a fresh session. */
export interface Account {
  id: string;
  email: string;
  name: string;
  personalOrg: string;
  password: string;
  session: string;
}

/** Inserts a confirmed local account with a password and its personal org, and opens it a session signed in now; ids carry random bytes so a re-run never repeats one. With `vouched`, its address is one an invite only vouched for while the instance sent no mail, unconfirmed, as such a sign-up makes it; at `email` when given. */
export async function insertAccount(
  db: Pick<Client, 'query'>,
  label: string,
  secret: string,
  opts: { vouched?: boolean; email?: string } = {},
): Promise<Account> {
  const id = randomUUID();
  const tag = `${label}-${randomBytes(4).toString('hex')}`;
  const email = opts.email ?? `${tag}@e2e.local`;
  const name = `Person ${tag}`;
  const password = `pw-${randomBytes(12).toString('hex')}`;
  await db.query(
    opts.vouched
      ? `INSERT INTO users (id, email, name, hashed_password, email_verified, email_vouched, created_at, updated_at)
         VALUES ($1, $2, $3, $4, false, true, now(), now())`
      : `INSERT INTO users (id, email, name, hashed_password, email_verified, created_at, updated_at)
         VALUES ($1, $2, $3, $4, true, now(), now())`,
    [id, email, name, await hashPassword(password)],
  );
  const personalOrg = randomUUID();
  await insertPersonalOrgs(db, { id: personalOrg, userId: id, name });
  return { id, email, name, personalOrg, password, session: await sessionFor(db, id, secret) };
}

/** Adds `userId` to `orgId` with `role`, joined at `joinedAt` when given. */
export async function addMember(
  db: Pick<Client, 'query'>,
  orgId: string,
  userId: string,
  role: 'owner' | 'admin' | 'member' | 'viewer',
  joinedAt?: Date,
): Promise<void> {
  await db.query(
    `INSERT INTO org_members (id, org_id, user_id, role, created_at) VALUES (gen_random_uuid(), $1, $2, $3, $4)`,
    [orgId, userId, role, joinedAt ?? new Date()],
  );
}
