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

/** Why a credential ended (persisted): its holder ended it, the agent signed itself out, a code or token of its came back spent, its last token expired, whoever runs the instance ended it, or its holder's membership of the workspace did. */
export type CredentialEnd =
  'holder' | 'agent' | 'code_reused' | 'token_reused' | 'expired' | 'operator' | 'membership_ended';

const ACTOR_OF: Partial<Record<CredentialEnd, 'user' | 'agent'>> = { holder: 'user', agent: 'agent' };

/** Record that its holder made `made`, with `scopes`, in the transaction making it: it exists if and only if this record does. */
export async function recordCredentialMade(
  sql: Sql,
  kind: CredentialKind,
  made: Credential,
  scopes: readonly string[],
): Promise<void> {
  await write(sql, kind, EVENTS[kind].made, [made], 'user', { scopes });
}

/** Record that each of `ended` ended for `reason`, in the transaction ending them; a record that fails is lost, never the ending (constitution row 24). */
export async function recordCredentialsEnded(
  sql: Sql,
  kind: CredentialKind,
  ended: readonly Credential[],
  reason: CredentialEnd,
): Promise<void> {
  if (ended.length === 0) return;
  const type = EVENTS[kind].ended;
  const holders = [...new Set(ended.map((credential) => credential.user_id))];
  await orLost(sql, type, holders, (timed) => {
    return write(timed, kind, type, ended, ACTOR_OF[reason] ?? 'system', { reason });
  });
}

// Names no secret, nor any part of one.
async function write(
  sql: Sql,
  kind: CredentialKind,
  type: string,
  credentials: readonly Credential[],
  actorType: 'user' | 'agent' | 'system',
  about: Record<string, unknown>,
): Promise<void> {
  const rows = credentials.map(({ id, user_id, org_id, name, client_id }) => ({
    id,
    org_id,
    actor: actorType === 'system' ? null : user_id,
    payload: { name, user_id, ...(kind === 'agent' ? { client_id } : {}), ...about },
  }));
  await sql(
    `WITH emitted AS (
       INSERT INTO domain_events (id, org_id, actor_user_id, actor_type, type, subject_type, subject_id, payload, created_at)
       SELECT gen_random_uuid(), (c ->> 'org_id')::uuid, (c ->> 'actor')::uuid, $1, $2, $3, c ->> 'id', c -> 'payload', now()
         FROM json_array_elements($4::json) c
       RETURNING id)
     SELECT id FROM emitted`,
    [actorType, type, kind, wholeJson(rows)],
  );
}
