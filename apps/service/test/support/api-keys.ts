import { randomBytes } from 'node:crypto';

import type { Client } from 'pg';

import { secretForms, secretHash, storedSecret } from '../../src/auth/stored-secret';
import { mintSecret, SECRET_PREFIX } from '../../src/mcp-auth/secrets';

/** The stored hash of a plaintext key of a personal workspace, as the service hashes the one it is sent. */
export const keyHash = secretHash;

/** The id of the key `key`, whichever workspace stores it. */
export async function keyIdOf(db: Pick<Client, 'query'>, key: string): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    'SELECT id FROM api_keys WHERE key_hash = ANY($1::text[])',
    [secretForms(key)],
  );
  return rows[0]!.id;
}

/** `secret` as the workspace `orgId` stores a key, code or token of its. */
async function storedIn(db: Pick<Client, 'query'>, orgId: string, secret: string): Promise<string> {
  const { rows } = await db.query<{ is_personal: boolean }>(
    'SELECT is_personal FROM organizations WHERE id = $1',
    [orgId],
  );
  return storedSecret(secret, rows[0]?.is_personal ?? true);
}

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
      await storedIn(db, orgId, key),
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
  opts: {
    scopes?: string[];
    name?: string;
    clientId?: string;
    resource?: string;
    redeemed?: boolean;
    code?: string;
    challenge?: string;
  } = {},
): Promise<{ id: string; token: string }> {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO agent_grants (id, user_id, org_id, client_id, client_name, scopes, resource, redirect_uri,
                               code_challenge, code_hash, code_expires_at, code_redeemed_at)
     VALUES (gen_random_uuid(), $1, $2, $8, $3, $4::json, $5, 'http://127.0.0.1/cb', $9, $6,
             now() + interval '1 hour', CASE WHEN $7::boolean THEN now() END)
     RETURNING id`,
    [
      userId,
      orgId,
      opts.name ?? 'E2E agent',
      JSON.stringify(opts.scopes ?? ['workflow:read']),
      opts.resource ?? 'http://127.0.0.1/mcp',
      await storedIn(db, orgId, opts.code ?? mintSecret(SECRET_PREFIX.code)),
      opts.redeemed ?? true,
      opts.clientId ?? 'e2e-client',
      opts.challenge ?? 'c',
    ],
  );
  return { id: rows[0]!.id, token: await insertAgentToken(db, rows[0]!.id) };
}

/** Another access token of a connected agent, or a refresh token, as a renewal issues it. */
export async function insertAgentToken(
  db: Pick<Client, 'query'>,
  grantId: string,
  kind: 'access' | 'refresh' = 'access',
): Promise<string> {
  const token = mintSecret(SECRET_PREFIX[kind]);
  const { rows } = await db.query<{ org_id: string }>('SELECT org_id FROM agent_grants WHERE id = $1', [
    grantId,
  ]);
  await db.query(
    `INSERT INTO agent_tokens (token_hash, grant_id, kind, expires_at)
     VALUES ($1, $2, $3, now() + interval '1 hour')`,
    [await storedIn(db, rows[0]!.org_id, token), grantId, kind],
  );
  return token;
}
