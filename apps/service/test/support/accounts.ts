import { randomBytes, randomUUID } from 'node:crypto';

import type { Client } from 'pg';

import { mintSession } from '../../src/auth/local/local-session';
import { hashPassword } from '../../src/auth/local/password';
import { insertPersonalOrgs } from './personal-org';

/** A seeded account: its id, address, personal org, password and a fresh session. */
export interface Account {
  id: string;
  email: string;
  name: string;
  personalOrg: string;
  password: string;
  session: string;
}

/** Inserts a confirmed local account with a password and its personal org, and mints it a session signed now; ids carry random bytes so a re-run never repeats one. */
export async function insertAccount(
  db: Pick<Client, 'query'>,
  label: string,
  secret: string,
): Promise<Account> {
  const id = randomUUID();
  const tag = `${label}-${randomBytes(4).toString('hex')}`;
  const email = `${tag}@e2e.local`;
  const name = `Person ${tag}`;
  const password = `pw-${randomBytes(12).toString('hex')}`;
  await db.query(
    `INSERT INTO users (id, email, name, hashed_password, email_verified, created_at, updated_at)
     VALUES ($1, $2, $3, $4, true, now(), now())`,
    [id, email, name, await hashPassword(password)],
  );
  const personalOrg = randomUUID();
  await insertPersonalOrgs(db, { id: personalOrg, userId: id, name });
  return { id, email, name, personalOrg, password, session: (await mintSession(id, secret)).token };
}

/** Adds `userId` to `orgId` with `role`, joined at `joinedAt` when given. */
export async function addMember(
  db: Pick<Client, 'query'>,
  orgId: string,
  userId: string,
  role: 'owner' | 'admin' | 'member',
  joinedAt?: Date,
): Promise<void> {
  await db.query(
    `INSERT INTO org_members (id, org_id, user_id, role, created_at) VALUES (gen_random_uuid(), $1, $2, $3, $4)`,
    [orgId, userId, role, joinedAt ?? new Date()],
  );
}
