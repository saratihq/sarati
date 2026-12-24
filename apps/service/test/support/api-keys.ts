import { createHash, randomBytes } from 'node:crypto';

import type { Client } from 'pg';

import { mintSecret, SECRET_PREFIX, secretHash } from '../../src/mcp-auth/secrets';

/** The stored hash of a plaintext key, as the service hashes the one it is sent. */
export const keyHash = (key: string): string => createHash('sha256').update(key, 'utf8').digest('hex');

/** Inserts a key of `userId` for `orgId`, the one org it acts in (constitution row 24), and returns its plaintext; no `scopes` is full authority. */
export async function insertApiKey(
  db: Pick<Client, 'query'>,
  userId: string,
  orgId: string,
  opts: { key?: string; scopes?: string[]; name?: string } = {},
): Promise<string> {
  const key = opts.key ?? `ork_e2e_${randomBytes(18).toString('hex')}`;
  await db.query(
    `INSERT INTO api_keys (id, user_id, org_id, name, key_hash, prefix, scopes, created_at)
     VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6::json, now())`,
    [
      userId,
      orgId,
      opts.name ?? 'e2e',
      keyHash(key),
      key.slice(0, 12),
      opts.scopes ? JSON.stringify(opts.scopes) : null,
    ],
  );
  return key;
}

/** An agent `userId` approved for `orgId`, connected unless `redeemed` is false: its connection's id, and an access token for `resource`. */
export async function insertAgent(
  db: Pick<Client, 'query'>,
  userId: string,
  orgId: string,
  opts: { scopes?: string[]; name?: string; clientId?: string; resource?: string; redeemed?: boolean } = {},
): Promise<{ id: string; token: string }> {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO agent_grants (id, user_id, org_id, client_id, client_name, scopes, resource, redirect_uri,
                               code_challenge, code_hash, code_expires_at, code_redeemed_at)
     VALUES (gen_random_uuid(), $1, $2, $8, $3, $4::json, $5, 'http://127.0.0.1/cb', 'c', $6, now(),
             CASE WHEN $7::boolean THEN now() END)
     RETURNING id`,
    [
      userId,
      orgId,
      opts.name ?? 'E2E agent',
      JSON.stringify(opts.scopes ?? ['workflow:read']),
      opts.resource ?? 'http://127.0.0.1/mcp',
      secretHash(mintSecret(SECRET_PREFIX.code)),
      opts.redeemed ?? true,
      opts.clientId ?? 'e2e-client',
    ],
  );
  return { id: rows[0]!.id, token: await insertAgentToken(db, rows[0]!.id) };
}

/** Another access token of a connected agent, as a renewal issues it. */
export async function insertAgentToken(db: Pick<Client, 'query'>, grantId: string): Promise<string> {
  const token = mintSecret(SECRET_PREFIX.access);
  await db.query(
    `INSERT INTO agent_tokens (token_hash, grant_id, kind, expires_at)
     VALUES ($1, $2, 'access', now() + interval '1 hour')`,
    [secretHash(token), grantId],
  );
  return token;
}
