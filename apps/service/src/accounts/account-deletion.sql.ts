import { CREDENTIAL_EVENTS } from '../auth/credential-events';
import { endCredentialsIn } from '../auth/membership-credentials';
import { ADMISSION_LOCK_SPACE } from '../database/advisory-lock-spaces';
import type { OrgRole } from '../database/entities/organization.entity';
import { now } from '../database/ids';
import type { Sql } from '../database/sql-port';
import { mailboxOf } from '../mail/recipient';
import { isLastOwner, leaveRows, strandedConnections, type LeaveRow } from '../orgs/leave-rules';
import { personalOrgIdSql } from '../orgs/orgs.service';
import { DELETED_USER_NAME, placeholderEmailSql } from './deleted-user';
import { ownAddressSql } from './own-address';

/** A row that is the account's own: the finish deletes or clears each, and a tombstone holding one is swept again by the next pass. */
export interface OwnRow {
  table: string;
  column: string;
  /** SQL that is true while the account `alias` still holds such a row. */
  held: (alias: string) => string;
}

const byUser =
  (table: string, column = 'user_id') =>
  (alias: string): string =>
    `EXISTS (SELECT 1 FROM ${table} x WHERE x.${column} = ${alias}.id)`;

/** SQL true for a version, a review or a comment `alias` that says which key or agent made it. */
export const namesMaker = (alias: string): string =>
  `COALESCE(${alias}.made_by_name, ${alias}.made_by_client_id) IS NOT NULL`;

/** SQL true for a run `alias` that says which key or agent started it; one that no longer does holds its person's id instead. */
export const namesStarter = (alias: string): string =>
  `(${alias}.started_by_kind <> 'person' AND ${alias}.started_by_id <> ${alias}.user_id)`;

/** SQL true for an event `alias` that says which key or agent did it; it reads no other's payload, where an earlier release may have left text Postgres can't read. */
export const namesActor = (alias: string): string =>
  `CASE WHEN ${alias}.actor_type IN ('api_key', 'agent') THEN ${alias}.payload ->> 'credential_id' END IS NOT NULL`;

/** SQL true for a record `alias` of {@link CREDENTIAL_EVENTS} that says which key or agent of the account `user` it is about; its types are written out, as its index has them. */
export const namesCredential = (alias: string, user: string): string =>
  `(${alias}.type IN (${CREDENTIAL_EVENTS.map((type) => `'${type}'`).join(', ')})
    AND ${alias}.payload ->> 'user_id' = ${user}::text AND ${alias}.subject_id IS NOT NULL)`;

/** SQL true while a row still shows the name of the account `user`, or which key or agent acted for it, by where. */
export const NAMES_LEFT = {
  versions: (user: string): string =>
    `EXISTS (SELECT 1 FROM workflow_versions x WHERE x.author_id = ${user}
              AND (x.author IS DISTINCT FROM '${DELETED_USER_NAME}' OR ${namesMaker('x')}))`,
  reviews: (user: string): string =>
    `EXISTS (SELECT 1 FROM workflow_reviews x WHERE x.author_id = ${user} AND ${namesMaker('x')})`,
  comments: (user: string): string =>
    `EXISTS (SELECT 1 FROM review_comments x WHERE x.author_id = ${user} AND ${namesMaker('x')})`,
  runs: (user: string): string =>
    `EXISTS (SELECT 1 FROM runtime_runs x WHERE x.user_id = ${user} AND ${namesStarter('x')})`,
  // Counted: for an EXISTS the planner expects a match at once and reads the whole table instead of the index.
  events: (user: string): string =>
    `((SELECT count(*) FROM domain_events x WHERE x.actor_user_id = ${user} AND ${namesActor('x')}) > 0
      OR (SELECT count(*) FROM domain_events x WHERE ${namesCredential('x', user)}) > 0)`,
};

/** Every row an account owns; the foreign keys to `users(id)` it leaves out keep naming a tombstone, as the deletion e2e lists them. */
export const OWN_ROWS: readonly OwnRow[] = [
  { table: 'user_identities', column: 'user_id', held: byUser('user_identities') },
  { table: 'auth_sessions', column: 'user_id', held: byUser('auth_sessions') },
  { table: 'user_totp', column: 'user_id', held: byUser('user_totp') },
  { table: 'user_backup_codes', column: 'user_id', held: byUser('user_backup_codes') },
  { table: 'email_challenges', column: 'user_id', held: byUser('email_challenges') },
  { table: 'held_addresses', column: 'user_id', held: byUser('held_addresses') },
  { table: 'oidc_login_states', column: 'user_id', held: byUser('oidc_login_states') },
  { table: 'oauth_states', column: 'user_id', held: byUser('oauth_states') },
  { table: 'api_keys', column: 'user_id', held: byUser('api_keys') },
  { table: 'agent_grants', column: 'user_id', held: byUser('agent_grants') },
  { table: 'idempotency_keys', column: 'user_id', held: byUser('idempotency_keys') },
  { table: 'user_settings', column: 'user_id', held: byUser('user_settings') },
  { table: 'failure_emails', column: 'user_id', held: byUser('failure_emails') },
  { table: 'failure_email_opt_outs', column: 'user_id', held: byUser('failure_email_opt_outs') },
  { table: 'refused_addresses', column: 'user_id', held: byUser('refused_addresses') },
  { table: 'platform_secrets', column: 'user_id', held: byUser('platform_secrets') },
  { table: 'composio_usage', column: 'user_id', held: byUser('composio_usage') },
  { table: 'connections', column: 'user_id', held: byUser('connections') },
  { table: 'workflows', column: 'user_id', held: byUser('workflows') },
  { table: 'org_invites', column: 'accepted_by', held: byUser('org_invites', 'accepted_by') },
  { table: 'org_invites', column: 'created_by', held: byUser('org_invites', 'created_by') },
  {
    table: 'org_members',
    column: 'user_id',
    held: (alias) =>
      `EXISTS (SELECT 1 FROM org_members x
                WHERE x.user_id = ${alias}.id AND x.org_id IS DISTINCT FROM ${personalOrgIdSql(`${alias}.id`)})`,
  },
  {
    table: 'workspace_vars',
    column: 'org_id',
    held: (alias) =>
      `EXISTS (SELECT 1 FROM workspace_vars x WHERE x.org_id = ${personalOrgIdSql(`${alias}.id`)})`,
  },
  { table: 'workflow_versions', column: 'author_id', held: (alias) => NAMES_LEFT.versions(`${alias}.id`) },
  { table: 'workflow_reviews', column: 'author_id', held: (alias) => NAMES_LEFT.reviews(`${alias}.id`) },
  { table: 'review_comments', column: 'author_id', held: (alias) => NAMES_LEFT.comments(`${alias}.id`) },
  { table: 'runtime_runs', column: 'user_id', held: (alias) => NAMES_LEFT.runs(`${alias}.id`) },
  { table: 'domain_events', column: 'actor_user_id', held: (alias) => NAMES_LEFT.events(`${alias}.id`) },
  {
    table: 'composer_threads',
    column: 'user_key',
    held: (alias) =>
      `EXISTS (SELECT 1 FROM composer_threads x WHERE x.user_key IN (${alias}.id::text, ${alias}.clerk_user_id))`,
  },
];

/** SQL true while the account `alias` holds any {@link OWN_ROWS} row. */
export function holdsOwnRow(alias: string): string {
  return `(${OWN_ROWS.map((row) => row.held(alias)).join('\n OR ')})`;
}

/** SQL true for a tombstone the finish still has work for: its address not yet the placeholder, or an own row left, a straggler's included. */
export function unfinishedTombstone(alias: string): string {
  return `${alias}.deleted_at IS NOT NULL AND (${alias}.email <> ${placeholderEmailSql(alias)} OR ${holdsOwnRow(alias)})`;
}

/** Why an account cannot be deleted yet; every one is listed, never only the first. */
export interface Blocker {
  code: 'last_owner' | 'stranded_connections' | 'last_account';
  org_id: string | null;
  org_name: string | null;
  message: string;
}

/** A workspace deleted with the account: its personal one, emptied, and each shared one it alone belongs to. */
export interface OwnWorkspace {
  org_id: string;
  name: string;
  personal: boolean;
  workflows: number;
  connections: number;
}

/** A shared workspace the account leaves; its workflows there pass to `passes_to`. */
export interface LeftWorkspace {
  org_id: string;
  name: string;
  role: OrgRole;
  workflows: number;
  passes_to: string | null;
}

/** What deleting the account does, judged on the rows as read, or as held when marking. */
export interface DeletionPlan {
  user_id: string;
  email: string;
  own_workspaces: OwnWorkspace[];
  leaves: LeftWorkspace[];
  blockers: Blocker[];
}

/** The account named is gone, or already a tombstone. */
export class AccountGone extends Error {
  constructor(readonly deleting: boolean) {
    super(deleting ? 'This account is already being deleted.' : 'Account not found.');
    this.name = 'AccountGone';
  }
}

interface AccountRow {
  id: string;
  email: string;
  clerk_user_id: string | null;
  deleted_at: Date | null;
}

interface OrgRow {
  id: string;
  name: string;
  personal: boolean;
}

const count = async (sql: Sql, text: string, params: unknown[]): Promise<number> =>
  (await sql<{ n: number }>(text, params))[0]?.n ?? 0;

async function ownWorkspace(sql: Sql, org: OrgRow, userId: string): Promise<OwnWorkspace> {
  return {
    org_id: org.id,
    name: org.name,
    personal: org.personal,
    workflows: await count(sql, 'SELECT count(*)::int AS n FROM workflows WHERE org_id = $1', [org.id]),
    connections: await count(
      sql,
      org.personal
        ? 'SELECT count(*)::int AS n FROM connections WHERE user_id = $2 AND (org_id IS NULL OR org_id = $1)'
        : 'SELECT count(*)::int AS n FROM connections WHERE org_id = $1',
      org.personal ? [org.id, userId] : [org.id],
    ),
  };
}

async function heirName(sql: Sql, orgId: string, userId: string): Promise<string | null> {
  const [heir] = await sql<{ name: string }>(
    `SELECT u.name FROM org_members m JOIN users u ON u.id = m.user_id
      WHERE m.org_id = $1 AND m.user_id <> $2 AND m.role = 'owner'
      ORDER BY m.created_at, m.user_id LIMIT 1`,
    [orgId, userId],
  );
  return heir?.name ?? null;
}

const blocker = (code: Blocker['code'], org: OrgRow | null, message: string): Blocker => ({
  code,
  org_id: org?.id ?? null,
  org_name: org?.name ?? null,
  message,
});

async function leaveBlockers(sql: Sql, org: OrgRow, rows: LeaveRow[], userId: string): Promise<Blocker[]> {
  const blockers: Blocker[] = [];
  if (isLastOwner(rows, userId)) {
    blockers.push(
      blocker(
        'last_owner',
        org,
        `You are the last owner of "${org.name}" — transfer ownership to another member first.`,
      ),
    );
  }
  const stranded = await strandedConnections(sql, org.id, userId);
  if (stranded > 0) {
    blockers.push(
      blocker(
        'stranded_connections',
        org,
        `You own ${stranded} connection(s) that "${org.name}"'s environments rely on — remove them, or have an owner or admin reconnect or reassign them, first.`,
      ),
    );
  }
  return blockers;
}

async function accountBlockers(sql: Sql, account: AccountRow): Promise<Blocker[]> {
  const live = await count(
    sql,
    'SELECT count(*)::int AS n FROM users WHERE deleted_at IS NULL AND id <> $1',
    [account.id],
  );
  return live > 0
    ? []
    : [
        blocker(
          'last_account',
          null,
          'This is the only account on this instance, so deleting it would leave no one able to sign in.',
        ),
      ];
}

/** Judges one shared org into `plan`: erased with the account when it is that org's only member, else left, with what stops the leave. */
async function judgeSharedOrg(
  sql: Sql,
  plan: DeletionPlan,
  org: OrgRow,
  userId: string,
  lock: boolean,
): Promise<void> {
  if (lock) {
    await sql('SELECT id FROM org_invites WHERE org_id = $1 AND accepted_at IS NULL ORDER BY id FOR UPDATE', [
      org.id,
    ]);
  }
  const rows = await leaveRows(sql, org.id, [userId], lock);
  const mine = rows.find((row) => row.user_id === userId);
  if (!mine) return;
  const others = await count(
    sql,
    'SELECT count(*)::int AS n FROM org_members WHERE org_id = $1 AND user_id <> $2',
    [org.id, userId],
  );
  if (others === 0) {
    if (lock) {
      await sql(
        `WITH gone AS (DELETE FROM org_invites WHERE org_id = $1 AND accepted_at IS NULL RETURNING id)
         SELECT count(*)::int AS n FROM gone`,
        [org.id],
      );
    }
    plan.own_workspaces.push(await ownWorkspace(sql, org, userId));
    return;
  }
  plan.blockers.push(...(await leaveBlockers(sql, org, rows, userId)));
  plan.leaves.push({
    org_id: org.id,
    name: org.name,
    role: mine.role,
    workflows: await count(
      sql,
      'SELECT count(*)::int AS n FROM workflows WHERE org_id = $1 AND user_id = $2',
      [org.id, userId],
    ),
    passes_to: await heirName(sql, org.id, userId),
  });
}

/** Judge deleting `userId`; with `lock`, under the caller's transaction's locks in the order constitution row 20 sets for the mark. */
export async function judgeDeletion(sql: Sql, userId: string, lock: boolean): Promise<DeletionPlan> {
  if (lock) await sql('SELECT pg_advisory_xact_lock($1, 0)', [ADMISSION_LOCK_SPACE]);
  const [account] = await sql<AccountRow>(
    `SELECT id, email, clerk_user_id, deleted_at FROM users WHERE id = $1${lock ? ' FOR NO KEY UPDATE' : ''}`,
    [userId],
  );
  if (!account || account.deleted_at) throw new AccountGone(Boolean(account));

  const orgs = await sql<OrgRow>(
    `SELECT o.id, o.name, o.id IS NOT DISTINCT FROM ${personalOrgIdSql('$1')} AS personal FROM organizations o
      WHERE o.id IN (SELECT m.org_id FROM org_members m WHERE m.user_id = $1)
      ORDER BY o.id${lock ? ' FOR KEY SHARE OF o' : ''}`,
    [userId],
  );
  const plan: DeletionPlan = {
    user_id: userId,
    email: account.email,
    own_workspaces: [],
    leaves: [],
    blockers: [],
  };
  for (const org of orgs) {
    if (org.personal) plan.own_workspaces.push(await ownWorkspace(sql, org, userId));
    else await judgeSharedOrg(sql, plan, org, userId, lock);
  }
  plan.blockers.push(...(await accountBlockers(sql, account)));
  return plan;
}

/** Mark `userId` deleted in the caller's transaction, unless {@link judgeDeletion} names a blocker, keeping whether its address was its own as the instance's OPEN_SIGNUP (`openSignup`) reads it; the plan, one with blockers having written nothing. */
export async function markDeletion(sql: Sql, userId: string, openSignup: boolean): Promise<DeletionPlan> {
  const plan = await judgeDeletion(sql, userId, true);
  if (plan.blockers.length > 0) return plan;
  const markedAt = now();
  for (const left of plan.leaves) {
    await endCredentialsIn(sql, left.org_id, userId);
    await sql(
      `WITH gone AS (DELETE FROM org_members WHERE org_id = $1 AND user_id = $2 RETURNING role)
       INSERT INTO domain_events (id, org_id, actor_user_id, actor_type, type, subject_type, subject_id, payload, created_at)
       SELECT gen_random_uuid(), $1, $2, 'user', 'org.member_left', 'org_member', $2,
              json_build_object('role', gone.role, 'reason', 'account_deleted'), $3::timestamptz
         FROM gone
       RETURNING id`,
      [left.org_id, userId, markedAt],
    );
  }
  // Only at the mailbox it holds does it delete codes; elsewhere its own are spent, not deleted, and no one else's is touched, so those budgets still count them (row 31).
  await sql(
    `WITH identities AS (DELETE FROM user_identities WHERE user_id = $1),
          sessions AS (DELETE FROM auth_sessions WHERE user_id = $1),
          backup AS (DELETE FROM user_backup_codes WHERE user_id = $1),
          totp AS (DELETE FROM user_totp WHERE user_id = $1),
          codes AS (DELETE FROM email_challenges c
                     WHERE c.mailbox = canonical_email($3) AND (c.user_id IS NULL OR c.user_id = $1)),
          asked AS (UPDATE email_challenges c
                       SET user_id = NULL, consumed_at = coalesce(c.consumed_at, now()), code_hash = NULL,
                           name = NULL, hashed_password = NULL, invite_token = NULL
                     WHERE c.user_id = $1 AND c.mailbox IS DISTINCT FROM canonical_email($3)),
          oidc AS (DELETE FROM oidc_login_states WHERE user_id = $1),
          oauth AS (DELETE FROM oauth_states WHERE user_id = $1),
          agents AS (DELETE FROM agent_grants WHERE user_id = $1)
     UPDATE users SET deleted_at = $4, name = $2, email_held_at_mark = ${ownAddressSql('users', '$5')},
            email_verified = false, email_vouched = false,
            hashed_password = NULL, password_checked_at = NULL, created_at = NULL, updated_at = now()
      WHERE id = $1 RETURNING id`,
    [userId, DELETED_USER_NAME, await heldMailbox(sql, userId, openSignup), markedAt, openSignup],
  );
  return plan;
}

// Its address while it is its own (`ownAddressSql`): any other address it has or had may be anyone's.
async function heldMailbox(sql: Sql, userId: string, openSignup: boolean): Promise<string | null> {
  const [held] = await sql<{ email: string }>(
    `SELECT email FROM users WHERE id = $1 AND ${ownAddressSql('users', '$2')}`,
    [userId, openSignup],
  );
  return held ? mailboxOf(held.email) : null;
}

/** Whether the tombstone `userId` is finished: it holds the placeholder address and no own row. */
export async function deletionFinished(sql: Sql, userId: string): Promise<boolean> {
  const [row] = await sql<{ finished: boolean }>(
    `SELECT NOT (${unfinishedTombstone('u')}) AS finished FROM users u WHERE u.id = $1`,
    [userId],
  );
  return row?.finished ?? false;
}
