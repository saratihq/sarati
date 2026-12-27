import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage } from '@nestjs/throttler';
import { getDataSourceToken } from '@nestjs/typeorm';
import { Client } from 'pg';
import request from 'supertest';
import type { DataSource } from 'typeorm';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { WorkflowEntity } from '../src/database/entities/workflow.entity';
import { RunRecorderService } from '../src/runtime/run-recorder.service';
import { SubWorkflowRunnerService } from '../src/sub-workflow/sub-workflow-runner.service';
import { TriggerReconcilerService } from '../src/triggers/canvas/trigger-reconciler.service';
import { SCHEDULE_CURSOR_KEY } from '../src/triggers/schedule';
import { TriggersService } from '../src/triggers/triggers.service';
import { VersionsWriteService } from '../src/workflows/versions-write.service';
import { type Account, addMember, insertAccount } from './support/accounts';
import { insertAgent, insertApiKey } from './support/api-keys';
import { ir, irEdge, irNode } from './support/golden-docs';
import { until } from './support/limits-fixture';
import { listenOnLoopback } from './support/listen';
import { withKey } from './support/mcp-key';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const SECRET_KEY = 'an-e2e-secret-key-for-the-workflow-switch';
const HOUR = 3_600_000;

const step = (text: string) => irNode('say', 'text.concat', { texts: [text], separator: '' });
const startedBy = (name: string, type: string, parameters: Record<string, unknown> = {}) => ({
  ...ir([irNode('on', type, parameters), step('said')], [irEdge('on', 'say')]),
  name,
});
const webhook = (name: string) => startedBy(name, 'orchestr:webhook');
const callable = (name: string, tool: string) =>
  startedBy(name, 'orchestr:tool_trigger', { tool_name: tool, description: 'Says something', inputs: [] });
/** A workflow somebody runs by hand, whose one step calls `workflowId`. */
const callerOf = (workflowId: string) => ({
  ...ir(
    [
      irNode('on', 'orchestr:trigger', {}),
      irNode('call', 'orchestr:call_workflow', { workflow_id: workflowId, input: {} }),
    ],
    [irEdge('on', 'call')],
  ),
  name: 'Calls another',
});

/** Constitution row 37: a switched-off workflow starts no run, whichever way it is called, and switching it on sets its triggers up anew. */
describe('the on/off switch of a workflow (e2e, isolated DB)', () => {
  let app: INestApplication;
  let db: Client;
  let slow: Server;
  let slowUrl = '';
  const held: Array<() => void> = [];
  let owner: Account;
  let admin: Account;
  let member: Account;
  const team: string = randomUUID();

  const http = (): ReturnType<typeof request> => request(app.getHttpServer());
  const as = (who: Account, r: request.Test, org = team): request.Test =>
    r.set('Authorization', `Bearer ${who.session}`).set('X-Org-Id', org);
  const deploy = async (doc: Record<string, unknown>, org = team): Promise<string> =>
    (await as(owner, http().post('/api/deploy').send({ workflow_json: doc }), org).expect(201)).body
      .workflow_id as string;
  const turn = (wf: string, on: boolean, who = owner, org = team): request.Test =>
    as(who, http().put(`/api/workflows/${wf}/switch`).send({ on }), org);
  const detail = async (wf: string, org = team): Promise<Record<string, unknown>> =>
    (await as(owner, http().get(`/api/workflows/${wf}`), org).expect(200)).body as Record<string, unknown>;
  const call = (wf: string): request.Test => http().post(`/api/hooks/${wf}/production`).send({ a: 1 });
  const runsOf = async (wf: string): Promise<Array<{ status: string; source: string }>> =>
    (
      await db.query<{ status: string; source: string }>(
        `SELECT status, source FROM runtime_runs WHERE workflow_id = $1 ORDER BY started_at`,
        [wf],
      )
    ).rows;
  const activationsOf = async (wf: string): Promise<Array<{ id: string; version: number }>> =>
    (
      await db.query<{ id: string; version: number }>(
        `SELECT a.id, v.version_number AS version FROM runtime_trigger_activations a
           JOIN workflow_versions v ON v.id = a.version_id WHERE a.workflow_id = $1`,
        [wf],
      )
    ).rows;
  const eventsOf = async (wf: string) =>
    (
      await db.query<{ type: string; actor_type: string; actor_user_id: string }>(
        `SELECT type, actor_type, actor_user_id FROM domain_events
          WHERE subject_id = $1 AND type LIKE 'workflow.switched_%' ORDER BY created_at`,
        [wf],
      )
    ).rows;
  const saveNext = async (wf: string, doc: Record<string, unknown>): Promise<void> => {
    const head = await as(owner, http().get(`/api/workflows/${wf}/branches/main/head`)).expect(200);
    await as(
      owner,
      http()
        .post(`/api/workflows/${wf}/commit`)
        .send({ workflow_ir: doc, commit_message: 'next', base_version_id: head.body.head.version_id }),
    ).expect(201);
  };

  beforeAll(async () => {
    slow = createServer((_req, res) => {
      held.push(() => res.writeHead(200, { 'content-type': 'application/json' }).end('{}'));
    });
    await new Promise<void>((resolve) => slow.listen(0, '127.0.0.1', resolve));
    slowUrl = `http://127.0.0.1:${(slow.address() as AddressInfo).port}`;
    const url = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: url });
    await db.connect();
    Object.assign(process.env, {
      DATABASE_URL: url,
      PGBOSS_ENABLED: 'false',
      // The chat intake and a call answer once their run ends, so both go the direct way.
      DBOS_ENABLED: 'false',
      THROTTLE_LIMIT: '10000',
      MOCK_AUTH: 'false',
      LOCAL_AUTH_ENABLED: 'true',
      SECRET_KEY,
      DRIFT_POLL_INTERVAL_SECONDS: '0',
    });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ThrottlerStorage)
      .useValue({
        increment: () =>
          Promise.resolve({ totalHits: 1, timeToExpire: 60, isBlocked: false, timeToBlockExpire: 0 }),
      })
      .compile();
    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    await app.init();
    await listenOnLoopback(app);
    owner = await insertAccount(db, 'switch-owner', SECRET_KEY);
    admin = await insertAccount(db, 'switch-admin', SECRET_KEY);
    member = await insertAccount(db, 'switch-member', SECRET_KEY);
    await db.query(
      `INSERT INTO organizations (id, name, is_personal, created_at, updated_at) VALUES ($1, 'Acme', false, now(), now())`,
      [team],
    );
    await db.query(
      `INSERT INTO environments (org_id, name, is_prod) VALUES ($1, 'production', true), ($1, 'staging', false)`,
      [team],
    );
    await addMember(db, team, owner.id, 'owner');
    await addMember(db, team, admin.id, 'admin');
    await addMember(db, team, member.id, 'member');
  }, 60_000);

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    held.splice(0).forEach((answer) => answer());
    await app.close();
    await db.end();
    await new Promise<void>((resolve) => slow.close(() => resolve()));
    process.env.DATABASE_URL = ADMIN_URL;
  }, 30_000);

  it('a webhook answers 404 that the workflow is switched off, in every environment, and starts runs again once it is on', async () => {
    const wf = await deploy(webhook('Daily bread order'));
    const { body } = await as(owner, http().get(`/api/workflows/${wf}/versions`)).expect(200);
    await as(
      owner,
      http()
        .post(`/api/workflows/${wf}/promote`)
        .send({ environment: 'staging', version_id: body.versions[0].id }),
    ).expect(201);
    await call(wf).expect(202);

    const off = await turn(wf, false).expect(200);
    expect(off.body).toMatchObject({ off_since: expect.any(String), can_switch: true, triggers: [] });
    for (const environment of ['production', 'staging']) {
      const refused = await http().post(`/api/hooks/${wf}/${environment}`).send({}).expect(404);
      expect(refused.body).toEqual({ detail: 'This workflow is switched off.', code: 'workflow_off' });
    }
    expect(await runsOf(wf)).toHaveLength(1);

    const on = await turn(wf, true).expect(200);
    expect(on.body).toMatchObject({ off_since: null, off_by: null, off_made_by: null, can_switch: true });
    expect((on.body.triggers as Array<{ environment: string }>).map((t) => t.environment).sort()).toEqual([
      'production',
      'staging',
    ]);
    expect((on.body.triggers as Array<{ listening: boolean }>).every((t) => t.listening)).toBe(true);
    await call(wf).expect(202);
    expect(await runsOf(wf)).toHaveLength(2);
  });

  it('a chat answers the same, and says nothing of it as a failed run', async () => {
    const wf = await deploy(startedBy('Chat', 'orchestr:chat'));
    const say = () => http().post(`/api/chat/${wf}/production`).send({ chatInput: 'hi' });
    await say().expect(200);
    await turn(wf, false).expect(200);
    expect((await say().expect(404)).body).toEqual({
      detail: 'This workflow is switched off.',
      code: 'workflow_off',
    });
    expect(await runsOf(wf)).toHaveLength(1);
    await turn(wf, true).expect(200);
    await say().expect(200);
  });

  it.each([
    ['a webhook', () => webhook('Raced'), (wf: string) => call(wf)],
    [
      'a chat',
      () => startedBy('Raced chat', 'orchestr:chat'),
      (wf: string) => http().post(`/api/chat/${wf}/production`).send({ chatInput: 'hi' }),
    ],
  ])('%s that read the workflow as on is refused where its run is recorded', async (_, doc, send) => {
    const wf = await deploy(doc());
    const recorder = app.get(RunRecorderService);
    const admit = recorder.runsAdmitted.bind(recorder);
    const spy = jest.spyOn(recorder, 'runsAdmitted').mockImplementation(async (...args) => {
      await turn(wf, false).expect(200);
      return admit(...args);
    });
    const refused = await send(wf).expect(404);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(refused.body).toEqual({ detail: 'This workflow is switched off.', code: 'workflow_off' });
    expect(await runsOf(wf)).toEqual([]);
  });

  it('a run recorded before the switch is acknowledged when it is sent again, and starts no second one', async () => {
    const wf = await deploy(webhook('Sent twice'));
    const recorder = app.get(RunRecorderService);
    const spy = jest.spyOn(recorder, 'runsAdmitted');
    await call(wf).expect(202);
    const [sent] = spy.mock.calls;
    await turn(wf, false).expect(200);
    await expect(recorder.runsAdmitted(...sent!)).resolves.toEqual([false]);
    expect(await runsOf(wf)).toHaveLength(1);
  });

  it('a call from outside is refused 409 with its own code, and the workflow is in no list of what can be called', async () => {
    const wf = await deploy(callable('Says it', 'say_it'));
    const key = await insertApiKey(db, owner.id, owner.personalOrg);
    const mine = await deploy(callable('Says mine', 'say_mine'), owner.personalOrg);
    const invoke = (id: string, org = team) =>
      as(owner, http().post(`/api/workflows/${id}/invoke`).send({}), org);
    const listed = async (): Promise<string[]> => {
      const { body } = await as(owner, http().get('/api/workflows/callable')).expect(200);
      return (body.workflows as Array<{ workflow_id: string }>).map((w) => w.workflow_id);
    };
    const tools = () =>
      withKey(
        `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`,
        key,
        async (client) => (await client.listTools()).tools.map((tool) => tool.name),
      );
    expect((await invoke(wf)).status).toBeLessThan(300);
    expect(await listed()).toContain(wf);
    expect(await tools()).toContain('say_mine');

    await turn(wf, false).expect(200);
    await turn(mine, false, owner, owner.personalOrg).expect(200);
    const refused = await invoke(wf).expect(409);
    expect(refused.body).toEqual({
      detail: 'Workflow "Says it" is switched off, so nothing starts it until somebody switches it on again.',
      code: 'workflow_off',
    });
    expect(await listed()).not.toContain(wf);
    expect(await tools()).not.toContain('say_mine');
    expect(await runsOf(wf)).toHaveLength(1);

    const bySteps = await as(owner, http().get('/api/workflows/callable-by-steps')).expect(200);
    const said = (
      bySteps.body.workflows as Array<{
        workflow_id: string;
        environments: Array<{ environment: string; unavailable: string | null }>;
      }>
    ).find((w) => w.workflow_id === wf)!;
    expect(said.environments.map((e) => e.unavailable)).toEqual(['switched_off', 'switched_off']);
  });

  it.each([
    ['run', false],
    ['dry run', true],
  ])(
    'a %s of a workflow that calls one that is off fails at that step with the same words',
    async (_, dryRun) => {
      const called = await deploy(callable('Called', `called_${dryRun}`));
      await turn(called, false).expect(200);
      const { body } = await as(
        owner,
        http()
          .post('/api/runs/from-ir')
          .send({ workflow_ir: callerOf(called), dry_run: dryRun, run_id: randomUUID() }),
      );
      expect(JSON.stringify(body)).toContain('Workflow \\"Called\\" is switched off');
      expect(await runsOf(called)).toEqual([]);
    },
  );

  const testLane = async (wf: string, doc: Record<string, unknown>): Promise<string> => {
    await as(owner, http().post(`/api/workflows/${wf}/branches`).send({ name: 'lane' })).expect(201);
    const head = await as(owner, http().get(`/api/workflows/${wf}/branches/lane/head`)).expect(200);
    await as(
      owner,
      http().post(`/api/workflows/${wf}/commit`).send({
        workflow_ir: doc,
        branch: 'lane',
        commit_message: 'lane',
        base_version_id: head.body.head.version_id,
      }),
    ).expect(201);
    const review = await as(
      owner,
      http()
        .post(`/api/workflows/${wf}/reviews`)
        .send({ source_branch: 'lane', target_branch: 'main', title: 'lane' }),
    ).expect(201);
    const { body } = await as(
      owner,
      http().post(`/api/workflows/${wf}/reviews/${review.body.id}/test`).send({ trigger_payload: {} }),
    ).expect(201);
    return JSON.stringify(body);
  };

  it('a branch of a workflow that is off can be tested, and one that calls it is refused in its test with the same words', async () => {
    const called = await deploy(callable('Called in a test', 'called_in_a_test'));
    const caller = await deploy(callerOf(called));
    await turn(called, false).expect(200);

    const own = callable('Called in a test', 'called_in_a_test');
    const tested = await testLane(called, {
      ...own,
      nodes: [own.nodes[0], { ...step('said on the lane') }],
    });
    expect(tested).not.toContain('switched off');
    expect(tested).toContain('said on the lane');

    const calls = callerOf(called);
    const refused = await testLane(caller, { ...calls, description: 'on the lane' });
    expect(refused).toContain('Workflow \\"Called in a test\\" is switched off');
  });

  it('a call that had begun before the switch goes on when its caller repeats it, and a new one is refused', async () => {
    const called = await deploy(callable('Called twice', 'called_twice'));
    const runner = app.get(SubWorkflowRunnerService);
    const run = runner.run.bind(runner);
    let again: unknown;
    let another: unknown;
    // Its caller is still under way, as when a service that went down takes the step up again.
    jest.spyOn(runner, 'run').mockImplementationOnce(async (asked, ctx) => {
      const answer = await run(asked, ctx);
      await turn(called, false).expect(200);
      again = await run(asked, ctx);
      another = await run(asked, { ...ctx, callKey: 'another' }).catch((err: unknown) => err);
      return answer;
    });
    await as(
      owner,
      http()
        .post('/api/runs/from-ir')
        .send({ workflow_ir: callerOf(called) }),
    ).expect(201);
    expect(again).toBe('said');
    expect(another).toMatchObject({
      message: expect.stringContaining('Workflow "Called twice" is switched off') as string,
    });
    expect(await runsOf(called)).toHaveLength(1);
  });

  it('a schedule starts nothing while it is off, and on again goes by its next time, not those it missed', async () => {
    const wf = await deploy(startedBy('Hourly', 'orchestr:schedule', { interval_minutes: 60 }));
    const triggers = app.get(TriggersService);
    const [before] = await activationsOf(wf);
    await db.query(
      `UPDATE runtime_activation_store SET value = to_json($2::text) WHERE activation_id = $1 AND key = $3`,
      [before!.id, new Date(Date.now() - 3 * HOUR).toISOString(), SCHEDULE_CURSOR_KEY],
    );
    // What its app still has to be told takes a while, or fails: the row stays, and is passed over.
    jest.spyOn(app.get(TriggerReconcilerService), 'reconcile').mockResolvedValue();
    const nextRun = async () => {
      const res = await as(owner, http().get(`/api/triggers/activations?workflow_id=${wf}`)).expect(200);
      const [health] = res.body.activations as Array<{ schedule: { next_run_at: string | null } }>;
      return health!.schedule.next_run_at;
    };
    expect(await nextRun()).not.toBeNull();
    await turn(wf, false).expect(200);
    expect(await activationsOf(wf)).toEqual([before]);
    expect(await nextRun()).toBeNull();
    await triggers.checkSchedules();
    expect(await runsOf(wf)).toEqual([]);
    jest.restoreAllMocks();

    await turn(wf, true).expect(200);
    await triggers.checkSchedules();
    expect(await runsOf(wf)).toEqual([]);
    const { rows } = await db.query<{ value: string }>(
      `SELECT s.value #>> '{}' AS value FROM runtime_activation_store s
         JOIN runtime_trigger_activations a ON a.id = s.activation_id WHERE a.workflow_id = $1 AND s.key = $2`,
      [wf, SCHEDULE_CURSOR_KEY],
    );
    expect(Date.now() - Date.parse(rows[0]!.value)).toBeLessThan(2 * 60_000);
  });

  it('its triggers are taken down, no reconcile or start of the service sets them up again, and publishing leaves it off', async () => {
    const wf = await deploy(webhook('Published while off'));
    const reconciler = app.get(TriggerReconcilerService);
    await turn(wf, false).expect(200);
    await until(async () => (await activationsOf(wf)).length === 0, 'the triggers taken down');

    await saveNext(wf, webhook('Published while off, again'));
    const published = await as(owner, http().post(`/api/workflows/${wf}/publish`).send({})).expect(201);
    expect(published.body).toMatchObject({ live_version: 2, switched_off: true, triggers: [] });
    await reconciler.sweepAll();
    await reconciler.reconcileStale();
    await reconciler.reconcile(wf);
    expect(await activationsOf(wf)).toEqual([]);
    await call(wf).expect(404);
    expect(await detail(wf)).toMatchObject({ active: true, live_version: 2, off_since: expect.any(String) });

    await turn(wf, true).expect(200);
    expect(await activationsOf(wf)).toEqual([{ id: expect.any(String), version: 2 }]);
    await call(wf).expect(202);
  });

  it('a run under way finishes, is counted before the switch, and one by hand still starts', async () => {
    const wf = await deploy({
      ...ir(
        [
          irNode('on', 'orchestr:webhook', {}),
          irNode('wait', 'http.send_request', { method: 'GET', url: slowUrl }),
        ],
        [irEdge('on', 'wait')],
      ),
      name: 'Slow',
    });
    await call(wf).expect(202);
    await until(() => Promise.resolve(held.length === 1), 'the slow step');
    const effects = await as(owner, http().get(`/api/workflows/${wf}/switch`)).expect(200);
    expect(effects.body).toEqual({ runs_under_way: 1, waiting_events: 0, callers: [] });
    await turn(wf, false).expect(200);
    held.pop()!();
    await until(async () => (await runsOf(wf))[0]?.status === 'completed', 'the run to finish');

    const byHand = await as(
      owner,
      http()
        .post('/api/runs/from-ir')
        .send({ workflow_ir: webhook('Slow'), workflow_id: wf, input: {} }),
    );
    expect(byHand.status).toBe(201);
    expect((await runsOf(wf)).map((run) => run.source)).toEqual(['webhook', 'manual']);
  });

  it('a run that waits when its workflow is switched off can still be cancelled, by a member too, and the workflow stays off', async () => {
    const wf = await deploy({
      ...ir(
        [
          irNode('on', 'orchestr:webhook', {}),
          irNode('ask', 'orchestr:wait_for_event', { topic: 'approval' }),
        ],
        [irEdge('on', 'ask')],
      ),
      name: 'Asks first',
    });
    await call(wf).expect(202);
    await until(async () => (await runsOf(wf))[0]?.status === 'waiting', 'the run to wait');
    await turn(wf, false).expect(200);
    expect(await runsOf(wf)).toMatchObject([{ status: 'waiting' }]);

    const { rows } = await db.query<{ id: string }>(`SELECT id FROM runtime_runs WHERE workflow_id = $1`, [
      wf,
    ]);
    const cancelled = await as(
      member,
      http().post(`/api/runs/${encodeURIComponent(rows[0]!.id)}/cancel`),
    ).expect(200);
    expect(cancelled.body).toMatchObject({ status: 'cancelled' });
    expect(await runsOf(wf)).toMatchObject([{ status: 'cancelled' }]);
    expect(await detail(wf)).toMatchObject({ off_since: expect.any(String) });
    await call(wf).expect(404);
  });

  it('an owner or admin turns it, a member and a key without the right may not, and nothing changes', async () => {
    const wf = await deploy(webhook('Rights'));
    const denied = await turn(wf, false, member).expect(403);
    expect(denied.body).toEqual({
      detail: 'Only owners and admins can switch a workflow on or off in an organization',
      code: 'promote_not_permitted',
    });
    const mine = await deploy(webhook('Mine'), owner.personalOrg);
    const reader = await insertApiKey(db, owner.id, owner.personalOrg, { scopes: ['workflow:write'] });
    await http()
      .put(`/api/workflows/${mine}/switch`)
      .set('Authorization', `Bearer ${reader}`)
      .send({ on: false })
      .expect(403);
    expect(await detail(wf)).toMatchObject({ off_since: null });
    expect(await detail(mine, owner.personalOrg)).toMatchObject({ off_since: null });
    await turn(wf, false, admin).expect(200);
    expect(await detail(wf)).toMatchObject({ off_by: admin.name });
    await turn(wf, true, member).expect(403);
    expect(await detail(wf)).toMatchObject({ off_since: expect.any(String) });
  });

  it('records who turned it, a key and an agent by name, and turning it the way it stands changes nothing', async () => {
    const wf = await deploy(webhook('By whom'), owner.personalOrg);
    const send = (bearer: string, on: boolean) =>
      http().put(`/api/workflows/${wf}/switch`).set('Authorization', `Bearer ${bearer}`).send({ on });
    const key = await insertApiKey(db, owner.id, owner.personalOrg, { name: 'Night job' });
    const first = await send(key, false).expect(200);
    expect(first.body).toMatchObject({
      off_by: owner.name,
      off_made_by: { kind: 'api_key', name: 'Night job', client_id: null },
    });
    const again = await turn(wf, false, owner, owner.personalOrg).expect(200);
    expect(again.body).toMatchObject({
      off_since: first.body.off_since as string,
      off_made_by: { kind: 'api_key', name: 'Night job' },
    });
    await turn(wf, true, owner, owner.personalOrg).expect(200);
    await turn(wf, true, owner, owner.personalOrg).expect(200);
    expect((await eventsOf(wf)).map((e) => [e.type, e.actor_type, e.actor_user_id])).toEqual([
      ['workflow.switched_off', 'api_key', owner.id],
      ['workflow.switched_on', 'user', owner.id],
    ]);

    const agent = await insertAgent(db, owner.id, owner.personalOrg, {
      name: 'Helper',
      scopes: ['workflow:deploy'],
    });
    await db.query(
      `UPDATE domain_events SET actor_type = 'agent', payload = json_build_object('credential_id', $2::text)
        WHERE subject_id = $1 AND type = 'workflow.switched_off'`,
      [wf, agent.id],
    );
    await db.query(`UPDATE workflows SET switched_off_at = now() WHERE id = $1`, [wf]);
    expect(await detail(wf, owner.personalOrg)).toMatchObject({
      off_made_by: { kind: 'agent', name: 'Helper', client_id: 'e2e-client' },
    });
    await db.query(`DELETE FROM agent_grants WHERE id = $1`, [agent.id]);
    expect(await detail(wf, owner.personalOrg)).toMatchObject({
      off_by: owner.name,
      off_made_by: { kind: 'agent', name: null, client_id: null },
    });
  });

  it('before it is switched off, says which other workflows are on and call it from a live version, and no others', async () => {
    const called = await deploy(callable('Send invoice', 'send_invoice'));
    const callers = async (who = owner) =>
      (await as(who, http().get(`/api/workflows/${called}/switch`)).expect(200)).body.callers as unknown;
    expect(await callers()).toEqual([]);

    const calls = (name: string) => ({ ...callerOf(called), name });
    const paid = await deploy(calls('Order paid'));
    const asTool = await deploy({
      ...ir(
        [
          irNode('on', 'orchestr:webhook', {}),
          irNode('agent', 'orchestr:agent', {
            model: { provider: 'claude', model: 'claude-opus-4-8' },
            system_prompt: 'Send it.',
            input: 'go',
          }),
          irNode('call', 'orchestr:call_workflow', { workflow_id: called, tool_name: 'send' }),
        ],
        [irEdge('on', 'agent'), irEdge('agent', 'call', 'tool')],
      ),
      name: 'Monthly clients',
    });
    const off = await deploy({
      ...calls('Off already'),
      nodes: [irNode('on', 'orchestr:webhook', {}), ...calls('').nodes.slice(1)],
    });
    await turn(off, false).expect(200);
    const wasCalling = await deploy(calls('Called it once'));
    await saveNext(wasCalling, startedBy('Called it once', 'orchestr:trigger'));
    await as(owner, http().post(`/api/workflows/${wasCalling}/publish`).send({})).expect(201);
    await as(
      owner,
      http()
        .post('/api/deploy')
        .send({ workflow_json: calls('Draft'), live: false }),
    ).expect(201);
    await deploy(startedBy(`Names ${called} only`, 'orchestr:webhook'));

    const both = [
      { workflow_id: asTool, workflow_name: 'Monthly clients' },
      { workflow_id: paid, workflow_name: 'Order paid' },
    ];
    expect(await callers()).toEqual(both);
    expect(await callers(member)).toEqual(both);
  });

  it('has nothing to switch where a person running it is the only start, or nothing is live', async () => {
    const wf = await deploy(startedBy('By hand', 'orchestr:trigger'));
    expect(await detail(wf)).toMatchObject({ can_switch: false });
    const refused = await turn(wf, false).expect(409);
    expect(refused.body).toMatchObject({ code: 'nothing_to_switch_off' });
    const draft = (
      await as(
        owner,
        http()
          .post('/api/deploy')
          .send({ workflow_json: webhook('Draft'), live: false }),
      ).expect(201)
    ).body.workflow_id as string;
    expect(await detail(draft)).toMatchObject({ active: false, can_switch: false });
  });

  it('the list and what an agent reads say it is off, beside that it is live', async () => {
    const wf = await deploy(webhook('Listed'));
    await turn(wf, false).expect(200);
    const { body } = await as(owner, http().get('/api/workflows')).expect(200);
    const listed = (body.workflows as Array<Record<string, unknown>>).find((w) => w.id === wf)!;
    expect(listed).toMatchObject({ active: true, off_since: expect.any(String) });
    const head = await as(owner, http().get(`/api/workflows/${wf}/branches/main/head`)).expect(200);
    expect(head.body).toMatchObject({ off_since: listed.off_since as string });
  });

  it('a first branch made by who read the workflow while it was on writes nothing over the switch', async () => {
    const wf = await deploy(webhook('No branch yet'));
    await db.query(`UPDATE workflows SET default_branch_id = NULL WHERE id = $1`, [wf]);
    await db.query(
      `UPDATE workflow_branches SET name = 'earlier', is_default = false WHERE workflow_id = $1`,
      [wf],
    );
    const { manager } = app.get<DataSource>(getDataSourceToken());
    const readWhileOn = await manager.findOneByOrFail(WorkflowEntity, { id: wf });
    await turn(wf, false).expect(200);
    const branch = await app.get(VersionsWriteService).ensureDefaultBranch(manager, readWhileOn);
    const [row] = (await db.query(`SELECT default_branch_id FROM workflows WHERE id = $1`, [wf])).rows;
    expect(row).toEqual({ default_branch_id: branch.id });
    expect(await detail(wf)).toMatchObject({ off_since: expect.any(String) });
  });
});
