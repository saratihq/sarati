import { wholeJson } from '../common/whole-json';
import type { Sql } from '../database/sql-port';
import { orLost } from './or-lost';

const EVENTS = {
  agent: { made: 'agent.connected', ended: 'agent.disconnected' },
  api_key: { made: 'api_key.created', ended: 'api_key.revoked' },
} as const;

/** Every event a key or an agent is made or ended by; each names it. */
export const CREDENTIAL_EVENTS: readonly string[] = Object.values(EVENTS).flatMap((of) => Object.values(of));

/** What acts as a person without a session: an agent they connected, or an API key they made. */
export type CredentialKind = keyof typeof EVENTS;

/** A credential as its events name it: `org_id` the workspace it acts in, `name` what its holder or the agent itself called it, `client_id` an agent's. */
export interface Credential {
  id: string;
  user_id: string;
  org_id: string;
  name: string | null;
  client_id?: string;
}

type EndReason =
  'holder' | 'agent' | 'code_reused' | 'token_reused' | 'expired' | 'operator' | 'membership_ended';

/** Why a credential ended (persisted): its holder ended it, the agent signed itself out, a code or token of its came back spent, its last token expired, whoever runs the instance ended it, its holder's membership of the workspace did, or an owner or admin of the workspace, whose account `admin` is. */
export type CredentialEnd = EndReason | { admin: string };

/** Whom a record names as having done it: an account other than the credential's holder by its id. */
interface Actor {
  type: 'user' | 'agent' | 'system';
  id?: string;
}

const ACTOR_OF: Partial<Record<EndReason, Actor>> = { holder: { type: 'user' }, agent: { type: 'agent' } };

/** Record that its holder made `made`, with `scopes`, in the transaction making it: it exists if and only if this record does. */
export async function recordCredentialMade(
  sql: Sql,
  kind: CredentialKind,
  made: Credential,
  scopes: readonly string[],
): Promise<void> {
  await write(sql, kind, EVENTS[kind].made, [made], { type: 'user' }, { scopes });
}

/** Record that each of `ended` ended, and why, in the transaction ending them; a record that fails is lost, never the ending (constitution row 24). */
export async function recordCredentialsEnded(
  sql: Sql,
  kind: CredentialKind,
  ended: readonly Credential[],
  end: CredentialEnd,
): Promise<void> {
  if (ended.length === 0) return;
  const [reason, by]: [string, Actor] =
    typeof end === 'string'
      ? [end, ACTOR_OF[end] ?? { type: 'system' }]
      : ['admin', { type: 'user', id: end.admin }];
  const type = EVENTS[kind].ended;
  const holders = [...new Set(ended.map((credential) => credential.user_id))];
  await orLost(sql, type, holders, (timed) => {
    return write(timed, kind, type, ended, by, { reason });
  });
}

/** Whose agent `agentId` was, when the workspace `orgId` holds the record of its ending. */
export async function endedAgentsHolder(sql: Sql, orgId: string, agentId: string): Promise<string | null> {
  const [record] = await sql<{ user_id: string }>(
    `SELECT payload ->> 'user_id' AS user_id FROM domain_events WHERE org_id = $1 AND type = $2 AND subject_id = $3 LIMIT 1`,
    [orgId, EVENTS.agent.ended, agentId.toLowerCase()],
  );
  return record?.user_id ?? null;
}

// Names no secret, nor any part of one.
async function write(
  sql: Sql,
  kind: CredentialKind,
  type: string,
  credentials: readonly Credential[],
  by: Actor,
  about: Record<string, unknown>,
): Promise<void> {
  const rows = credentials.map(({ id, user_id, org_id, name, client_id }) => ({
    id,
    org_id,
    actor: by.type === 'system' ? null : (by.id ?? user_id),
    payload: { name, user_id, ...(kind === 'agent' ? { client_id } : {}), ...about },
  }));
  await sql(
    `WITH emitted AS (
       INSERT INTO domain_events (id, org_id, actor_user_id, actor_type, type, subject_type, subject_id, payload, created_at)
       SELECT gen_random_uuid(), (c ->> 'org_id')::uuid, (c ->> 'actor')::uuid, $1, $2, $3, c ->> 'id', c -> 'payload', now()
         FROM json_array_elements($4::json) c
       RETURNING id)
     SELECT id FROM emitted`,
    [by.type, type, kind, wholeJson(rows)],
  );
}
