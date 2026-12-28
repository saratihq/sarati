import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DataSource } from 'typeorm';

import { type FromNow, RESTORED_RUN_ERROR, startFromNow } from '../src/backup/from-now';
import { fromNow } from '../src/backup/restore';
import { RuntimeRunStepEntity } from '../src/database/entities/runtime-run.entity';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

/** What a restored database holds once the step "from now" is through, with one row of everything it ends and of everything it leaves. */
describe('the step "from now" of a restore (e2e)', () => {
  let db: DataSource;
  let done: FromNow;
  let refused: unknown;
  const [user, org, workflow, environment, activation] = Array.from({ length: 5 }, () => randomUUID());

  const rows = <T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> =>
    db.query(sql, params);
  const count = async (from: string): Promise<number> =>
    (await rows<{ n: number }>(`SELECT count(*)::int AS n FROM ${from}`))[0]!.n;

  /** What the step would change. */
  const ledger = (): Promise<unknown[]> =>
    rows(`SELECT (SELECT json_agg(r ORDER BY id) FROM runtime_runs r) AS runs,
                 (SELECT json_agg(s ORDER BY id) FROM auth_sessions s) AS sessions,
                 (SELECT json_agg(k ORDER BY id) FROM api_keys k) AS keys,
                 (SELECT json_agg(t ORDER BY id) FROM runtime_trigger_activations t) AS triggers,
                 (SELECT count(*) FROM agent_grants) AS agents, (SELECT count(*) FROM domain_events) AS events`);

  async function run(id: string, status: string, over: Record<string, unknown> = {}): Promise<void> {
    const row = { id, run_id: id, user_id: user, plan_id: 'p', status, workflow_id: workflow, ...over };
    const names = Object.keys(row);
    await rows(
      `INSERT INTO runtime_runs (${names.join(', ')}) VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')})`,
      Object.values(row),
    );
  }
  async function step(runId: string, key: string, topic: string | null, claimedBy?: string): Promise<void> {
    await rows(
      `INSERT INTO runtime_run_steps (id, run_id, step_key, node_id, kind, status, waiting_topic, waiting_since, claimed_by, claimed_at)
       VALUES (gen_random_uuid(), $1, $2, $2, 'action', 'running', $3::varchar, CASE WHEN $3::varchar IS NULL THEN NULL ELSE now() END,
               $4::uuid, CASE WHEN $4::uuid IS NULL THEN NULL ELSE now() END)`,
      [runId, key, topic, claimedBy ?? null],
    );
  }

  beforeAll(async () => {
    const url = await createE2eDatabase(ADMIN_URL);
    db = await new DataSource({ type: 'postgres', url, entities: [RuntimeRunStepEntity] }).initialize();
    await rows(`INSERT INTO users (id, email, name) VALUES ($1, 'a@example.com', 'A')`, [user]);
    await rows(`INSERT INTO organizations (id, name) VALUES ($1, 'O')`, [org]);
    await rows(
      `INSERT INTO org_members (id, org_id, user_id, role) VALUES (gen_random_uuid(), $1, $2, 'owner')`,
      [org, user],
    );
    await rows(`INSERT INTO workflows (id, name, user_id, org_id) VALUES ($1, 'W', $2, $3)`, [
      workflow,
      user,
      org,
    ]);
    await rows(`INSERT INTO environments (id, org_id, name) VALUES ($1, $2, 'E')`, [environment, org]);

    await run('approval', 'waiting');
    await step('approval', 'ask', 'approve');
    await run('decided', 'waiting');
    await step('decided', 'ask', 'approve', user);
    await run('timer', 'waiting');
    await step('timer', 'wait', 'orchestr:timer:wait');
    await run('going', 'running', { source: 'trigger' });
    await step('going', 'act', null);
    await run('called', 'running', { parent_run_id: 'going', source: 'sub_workflow' });
    await run('test', 'running', { dry_run: true });
    await run('failed', 'error', { source: 'trigger', error: 'its own reason', finished_at: new Date() });
    await run('finished', 'completed', { finished_at: new Date() });

    await rows(
      `INSERT INTO auth_sessions (id, user_id, method, refresh_hash, authenticated_at, expires_at, state, second_factor_hash, revoked_at, revoked_reason)
       VALUES (gen_random_uuid(), $1, 'password', 'a', now(), now() + interval '1 day', 'active', NULL, NULL, NULL),
              (gen_random_uuid(), $1, 'password', 'b', now(), now() + interval '1 day', 'pending_second_factor', 'h', NULL, NULL),
              (gen_random_uuid(), $1, 'password', 'c', now(), now() + interval '1 day', 'active', NULL, now(), 'signed_out')`,
      [user],
    );
    await rows(
      `INSERT INTO api_keys (id, user_id, org_id, name, key_hash, prefix, revoked_at)
       VALUES (gen_random_uuid(), $1, $2, 'live', 'a', 'p', NULL), (gen_random_uuid(), $1, $2, 'gone', 'b', 'p', '2026-01-01')`,
      [user, org],
    );
    await rows(
      `INSERT INTO agent_grants (id, user_id, org_id, client_id, scopes, resource, redirect_uri, code_challenge, code_hash, code_expires_at, code_redeemed_at)
       VALUES (gen_random_uuid(), $1, $2, 'c', '[]', 'r', 'u', 'x', 'h', now(), now())`,
      [user, org],
    );
    await rows(
      `INSERT INTO org_invites (id, org_id, email, token, expires_at, accepted_at)
       VALUES (gen_random_uuid(), $1, 'open@example.com', 'a', now() + interval '1 day', NULL),
              (gen_random_uuid(), $1, 'in@example.com', 'b', now() + interval '1 day', now())`,
      [org],
    );
    await rows(`INSERT INTO oidc_login_states (state_hash, nonce, code_verifier, binding_hash, purpose, expires_at)
                VALUES ('s', 'n', 'v', 'b', 'sign_in', now() + interval '1 day')`);
    await rows(
      `INSERT INTO oauth_states (id, state, user_id, expires_at) VALUES (gen_random_uuid(), 's', $1, now() + interval '1 day')`,
      [user],
    );
    await rows(`INSERT INTO agent_oauth_requests (handle_hash, client_id, redirect_uri, code_challenge, resource, expires_at)
                VALUES ('h', 'c', 'u', 'x', 'r', now() + interval '1 day')`);

    await rows(
      `INSERT INTO runtime_trigger_activations (id, workflow_id, environment_id, trigger_node_id, kind, trigger_type, materialized)
       VALUES ($1, $2, $3, 't', 'schedule', 'schedule', '{"cron":"* * * * *"}')`,
      [activation, workflow, environment],
    );
    await rows(
      `INSERT INTO trigger_waiting_events (run_id, activation_id, event, bytes) VALUES (gen_random_uuid(), $1, '{}', 2)`,
      [activation],
    );
    const [alert] = await rows<{ id: string }>(
      `INSERT INTO failure_alerts (workflow_id, environment_id, failures) VALUES ($1, $2, 1) RETURNING id`,
      [workflow, environment],
    );
    await rows(`INSERT INTO failure_emails (alert_id, user_id, number) VALUES ($1, $2, 1)`, [
      alert!.id,
      user,
    ]);
    await rows(`INSERT INTO instance_state (unsettled_starts) VALUES (2)
                ON CONFLICT (id) DO UPDATE SET unsettled_starts = 2`);

    const alive = await ledger();
    const own = join(tmpdir(), 'the-folder-of-a-restore');
    refused = await db.transaction((em) => startFromNow(em, own)).catch((err: unknown) => err);
    expect(await ledger()).toEqual(alive);
    process.env.DATABASE_URL = url;
    await expect(fromNow(own, join(own, 'db'))).rejects.toThrow('ENOENT');
    expect(await ledger()).toEqual(alive);

    const [server] = await rows<{ data_directory: string }>('SHOW data_directory');
    done = await db.transaction((em) => startFromNow(em, server!.data_directory));
  });
  afterAll(async () => {
    process.env.DATABASE_URL = ADMIN_URL;
    await db.destroy();
  });

  it('refuses a database it did not make, DATABASE_URL among them, before it writes anything', () => {
    expect(refused).toEqual(new Error('this is not the database the restore made'));
  });

  it('ends every run that was going, called and test runs too, and says why', async () => {
    expect(await rows('SELECT id, status, error FROM runtime_runs ORDER BY id')).toEqual([
      ...['approval', 'called', 'decided'].map((id) => ({ id, status: 'error', error: RESTORED_RUN_ERROR })),
      { id: 'failed', status: 'error', error: 'its own reason' },
      { id: 'finished', status: 'completed', error: null },
      ...['going', 'test', 'timer'].map((id) => ({ id, status: 'error', error: RESTORED_RUN_ERROR })),
    ]);
    expect(done.runs).toBe(6);
    expect(await count("runtime_runs WHERE status = 'error' AND finished_at IS NULL")).toBe(0);
  });

  it('leaves no step open, no wait and no decision on its way, and names the approvals nobody can give any more', async () => {
    expect(
      await count(
        'runtime_run_steps WHERE finished_at IS NULL OR waiting_topic IS NOT NULL OR claimed_at IS NOT NULL',
      ),
    ).toBe(0);
    expect(await rows(`SELECT decided_by FROM runtime_run_steps WHERE run_id = 'decided'`)).toEqual([
      { decided_by: user },
    ]);
    expect(done.approvals).toEqual([
      { runId: 'approval', workflowId: workflow, since: expect.any(Date) as Date },
    ]);
  });

  it('signs everybody out, ends every key, agent and open invite, and records it', async () => {
    expect(await count('auth_sessions WHERE revoked_at IS NULL')).toBe(0);
    expect(await count(`auth_sessions WHERE revoked_reason = 'signed_out'`)).toBe(1);
    expect(await count('api_keys WHERE revoked_at IS NULL')).toBe(0);
    expect(await count(`api_keys WHERE revoked_at = '2026-01-01'`)).toBe(1);
    expect(await count('agent_grants')).toBe(0);
    expect(await rows('SELECT email FROM org_invites')).toEqual([{ email: 'in@example.com' }]);
    for (const table of ['oidc_login_states', 'oauth_states', 'agent_oauth_requests']) {
      expect([table, await count(table)]).toEqual([table, 0]);
    }
    expect(done).toMatchObject({ sessions: 1, keys: 1, agents: 1, invites: 1 });
    const recorded = await rows<{ type: string }>(
      `SELECT type FROM domain_events WHERE payload->>'reason' = 'operator' ORDER BY type`,
    );
    expect(recorded.map((event) => event.type)).toEqual([
      'agent.disconnected',
      'api_key.revoked',
      'user.session_revoked',
    ]);
  });

  it('sets every trigger up again from now, and starts none of the events that were waiting', async () => {
    expect(await rows('SELECT materialized FROM runtime_trigger_activations')).toEqual([
      { materialized: null },
    ]);
    expect(await count('trigger_waiting_events')).toBe(0);
    expect(done).toMatchObject({ triggers: 1, waitingEvents: 1 });
  });

  it('sends no email about a failure the old server may have told of already', async () => {
    expect(await count(`runtime_runs WHERE status = 'error' AND NOT failure_counted`)).toBe(0);
    expect(await count('failure_emails WHERE settled_at IS NULL')).toBe(0);
    expect(await count(`failure_alerts WHERE next_email_at < now() + interval '23 hours'`)).toBe(0);
    expect(await rows('SELECT unsettled_starts FROM instance_state')).toEqual([{ unsettled_starts: 0 }]);
  });
});
