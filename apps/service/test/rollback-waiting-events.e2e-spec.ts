import { createHmac, randomUUID } from 'node:crypto';

import type { ActivationHealth } from '../src/triggers/activation-health';
import { type ComposioFixture, startComposioFixture } from './support/composio-fixture';
import { lastReleaseWithout } from './support/earlier-build';
import { ir, irEdge, irNode } from './support/golden-docs';
import { MOCK_USER_ID, rollbackSuite } from './support/rollback';
import type { ServiceProcess } from './support/service-process';

const BEFORE_084 = lastReleaseWithout('apps/service/db/migrations/084_trigger_waiting_events.sql');
const WEBHOOK_SECRET = 'whsec-e2e-rollback-waiting-events';
/** A check a minute, and as long again for it to run in. */
const A_CHECK = 1_200;

/** Events this build took for a full workspace, on the last release that knows of none and back (child processes, the job queue on, Composio on loopback). */
describe(`app events waiting for room, on ${BEFORE_084.tag} and back (e2e)`, () => {
  const rollback = rollbackSuite(BEFORE_084.sha, () => undefined);
  const { eventually, post } = rollback;
  let composio: ComposioFixture;
  let service: ServiceProcess;

  beforeAll(async () => {
    composio = await startComposioFixture();
  });
  afterAll(() => composio.close());

  const boot = async (build: 'this' | 'earlier'): Promise<void> => {
    service = await rollback.boot(build, {
      COMPOSIO_BASE_URL: composio.origin,
      PGBOSS_ENABLED: 'true',
      WORKSPACE_MAX_RUNNING_RUNS: '1',
    });
  };
  const rows = async <T extends object>(sql: string, args: unknown[] = []): Promise<T[]> =>
    (await rollback.db().query<T>(sql, args)).rows;
  const send = async (event: string): Promise<{ status: number; body: unknown }> => {
    const [live] = await rows<{ ti: string }>(
      `SELECT composio_trigger_instance_id AS ti FROM runtime_trigger_activations`,
    );
    const raw = JSON.stringify({ metadata: { trigger_id: live!.ti }, data: { says: event } });
    const ts = String(Math.floor(Date.now() / 1000));
    const signed = createHmac('sha256', WEBHOOK_SECRET).update(`${event}.${ts}.${raw}`).digest('base64');
    const res = await fetch(`${service.base}/api/hooks/composio`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'webhook-id': event,
        'webhook-timestamp': ts,
        'webhook-signature': `v1,${signed}`,
      },
      body: raw,
    });
    return { status: res.status, body: await res.json() };
  };
  const waiting = async (): Promise<string[]> =>
    (await rows<{ run_id: string }>(`SELECT run_id FROM trigger_waiting_events ORDER BY seq`)).map(
      (row) => row.run_id,
    );
  /** What each run of the workflow said, by its id. */
  const said = async (): Promise<Record<string, string>> =>
    Object.fromEntries(
      (
        await rows<{ run_id: string; said: string }>(
          `SELECT r.run_id, s.output #>> '{}' AS said FROM runtime_runs r
             JOIN runtime_run_steps s ON s.run_id = r.id AND s.node_id = 'say' WHERE r.status = 'completed'`,
        )
      ).map((row) => [row.run_id, row.said]),
    );
  const health = async (workflow: string): Promise<ActivationHealth> => {
    const res = await fetch(`${service.base}/api/triggers/activations?workflow_id=${workflow}`);
    return ((await res.json()) as { activations: ActivationHealth[] }).activations[0]!;
  };
  /** A run nothing runs holds the workspace's one place, until the next start ends it. */
  const fill = (org: string): Promise<unknown> =>
    rows(
      `INSERT INTO runtime_runs (id, run_id, user_id, plan_id, status, started_at, org_id) VALUES ($1, $1, $2, 'p', 'running', now(), $3)`,
      [`slot-${randomUUID()}`, MOCK_USER_ID, org],
    );

  it('the earlier release neither starts nor deletes them and takes new ones; once this one is back those that waited less than a day start, and an older one is a failed run', async () => {
    await boot('this');
    for (const [name, value] of [
      ['composio_api_key', 'ck_e2e_fake_key'],
      ['composio_webhook_secret', WEBHOOK_SECRET],
    ]) {
      const res = await fetch(`${service.base}/api/platform-keys/${name}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ value }),
      });
      expect(res.status).toBe(200);
    }
    const link = (await (await post('/api/connections/managed/link', { app: 'github' })).json()) as {
      connection_id: string;
    };
    expect(
      await (await fetch(`${service.base}/api/connections/${link.connection_id}/status`)).json(),
    ).toEqual({
      status: 'active',
    });
    const [{ org }] = (await rows<{ org: string }>(
      `INSERT INTO environment_connections (environment_id, app, connection_id)
       SELECT e.id, 'github', $1 FROM environments e JOIN organizations o ON o.id = e.org_id
        WHERE o.is_personal AND e.name = 'production'
       RETURNING (SELECT org_id FROM environments WHERE id = environment_id) AS org`,
      [link.connection_id],
    )) as [{ org: string }];
    const doc = {
      ...ir(
        [
          {
            ...irNode('on', 'github.github_commit_event', { owner: 'o', repo: 'r' }),
            metadata: { trigger: true },
          },
          irNode('say', 'text.concat', { texts: ['got', '{{trigger.says}}'], separator: ' ' }),
        ],
        [irEdge('on', 'say')],
      ),
      name: 'On a commit',
    };
    const deployed = await post('/api/deploy', { workflow_json: doc });
    const { workflow_id: workflow } = (await deployed.json()) as { workflow_id: string };
    await eventually(
      () => health(workflow),
      (now) => now?.listening && now.last_error === null,
      'the trigger listen',
    );

    await fill(org);
    for (const event of ['old', 'one', 'two'])
      expect(await send(event)).toEqual({ status: 202, body: { status: 'accepted', fired: 0, waiting: 1 } });
    const [old, one, two] = await waiting();
    expect(await health(workflow)).toMatchObject({
      status: 'at_run_limit',
      waiting_events: { count: 3 },
      trouble: { kind: 'waiting' },
    });
    await service.crash();

    await boot('earlier');
    // It still says why they don't start, and with its place free takes what comes there.
    expect((await health(workflow)).last_error).toMatch(/already has 1 run/);
    expect(await send('there')).toMatchObject({ status: 202, body: { fired: 1 } });
    await eventually(said, (now) => Object.values(now).includes('got there'), 'the new event run there');
    const [checked] = await rows<{ at: Date }>(`SELECT now() AS at`);
    await eventually(
      () =>
        rows<{ ran: boolean }>(
          `SELECT EXISTS (SELECT 1 FROM pgboss.job WHERE name ILIKE '%poll%' AND state = 'completed' AND completed_on > $1) AS ran`,
          [checked!.at],
        ),
      ([now]) => now!.ran,
      `a check on ${BEFORE_084.tag}`,
      A_CHECK,
    );
    expect(await waiting()).toEqual([old, one, two]);
    expect(Object.values(await said())).toEqual(['got there']);
    await service.crash();
    await rows(
      `UPDATE trigger_waiting_events SET received_at = received_at - interval '25 hours' WHERE run_id = $1`,
      [old],
    );

    await boot('this');
    const now = await eventually(said, (runs) => Object.keys(runs).length === 3, 'both start', A_CHECK);
    expect(now).toMatchObject({ [one!]: 'got one', [two!]: 'got two' });
    expect(await waiting()).toEqual([]);
    expect(await rows(`SELECT status, error FROM runtime_runs WHERE run_id = $1`, [old])).toEqual([
      { status: 'error', error: expect.stringContaining("couldn't start for 24 hours") as string },
    ]);
    expect(await health(workflow)).toMatchObject({ last_error: null, trouble: null, waiting_events: null });
  }, 600_000);
});
