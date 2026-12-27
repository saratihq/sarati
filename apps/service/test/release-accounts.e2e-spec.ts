import { randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage } from '@nestjs/throttler';
import { Client } from 'pg';
import request from 'supertest';
import { EntityManager } from 'typeorm';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { ConnectionsService } from '../src/connections/connections.service';
import { OrgManagementService } from '../src/orgs/org-management.service';
import { SDK_POLLING_FETCH } from '../src/providers/sdk-polling.provider';
import { TriggerSignalsService } from '../src/triggers/trigger-signals.service';
import { sessionFor } from './support/accounts';
import { insertApiKey } from './support/api-keys';
import { listenOnLoopback } from './support/listen';
import { lockProbes, orAfter, reached } from './support/lock-probes';
import { insertPersonalOrgs } from './support/personal-org';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const SECRET_KEY = 'an-e2e-secret-key-for-release-accounts';

interface Step {
  id: string;
  type: string;
  parameters: Record<string, unknown>;
}

const post = (id = 'post', connectionId?: string): Step => ({
  id,
  type: 'slack.send_channel_message',
  parameters: { channel: 'C1', text: 'x', ...(connectionId ? { connectionId } : {}) },
});
// Runs only on a one-click account, as the trigger of `listening` runs only on one with its own credentials.
const remind: Step = {
  id: 'remind',
  type: 'slack.create_a_reminder',
  parameters: { text: 'Standup', time: 'in 5 minutes' },
};
const ask: Step = { id: 'ask', type: 'claude.generate_text', parameters: { prompt: 'Say hi' } };

function workflow(...steps: Step[]): Record<string, unknown> {
  const nodes = [{ id: 'trigger', type: 'orchestr:webhook', parameters: {} }, ...steps];
  return {
    version: '1.0',
    name: 'releases accounts',
    description: '',
    nodes: nodes.map(({ id, type, parameters }, i) => ({
      id,
      name: id,
      node_type: type,
      type_version: 1,
      parameters,
      position: { x: i * 200, y: 0 },
      metadata: {},
    })),
    edges: steps.map(({ id }, i) => ({
      id: `e${i}`,
      source_node_id: nodes[i]!.id,
      source_port: 0,
      target_node_id: id,
      target_port: 0,
      port_type: 'main',
    })),
    settings: { execution_order: 'v1', extra: {} },
    metadata: {},
  };
}

function listening(name: string): Record<string, unknown> {
  const doc = workflow({ id: 'say', type: 'text.concat', parameters: { texts: ['hi'], separator: '' } });
  const [trigger, ...steps] = doc.nodes as Array<Record<string, unknown>>;
  const watch = { ...trigger, node_type: 'slack.new_channel', metadata: { trigger: true } };
  return { ...doc, name, nodes: [watch, ...steps] };
}

/** Publish and promote set the accounts they bring with the version, or neither (constitution #11, #20, #21). */
describe('a release that brings its accounts (e2e, isolated DB)', () => {
  let app: INestApplication;
  let db: Client;
  let e2eUrl = '';

  const [ownerId, adminId, memberId] = [randomUUID(), randomUUID(), randomUUID()];
  const ownerPersonal = randomUUID();
  let owner = '';
  let admin = '';
  let member = '';
  let orgId = '';
  let productionId = '';
  let stagingId = '';
  let personalProductionId = '';
  let slack = '';
  let slackToo = '';
  let claude = '';
  let adminSlack = '';

  const http = (): ReturnType<typeof request> => request(app.getHttpServer());
  const as = (session: string, r: request.Test, org = orgId): request.Test =>
    r.set('Authorization', `Bearer ${session}`).set('X-Org-Id', org);
  const set = (app_: string, connection_id: string, replaces: string | null = null) => ({
    app: app_,
    connection_id,
    replaces,
  });
  const publish = (session: string, wf: string, accounts?: unknown): request.Test =>
    as(session, http().post(`/api/workflows/${wf}/publish`).send({ accounts }));
  const readinessOf = async (session: string, wf: string, env = productionId) =>
    (await as(session, http().get(`/api/workflows/${wf}/environments/${env}/readiness`)).expect(200)).body;
  const draft = async (doc: Record<string, unknown>, session = owner, org = orgId): Promise<string> =>
    (await as(session, http().post('/api/deploy').send({ workflow_json: doc, live: false }), org).expect(201))
      .body.workflow_id as string;
  const slotsOf = async (env = productionId): Promise<Record<string, string>> => {
    const { rows } = await db.query<{ app: string; connection_id: string }>(
      `SELECT app, connection_id FROM environment_connections WHERE environment_id = $1`,
      [env],
    );
    return Object.fromEntries(rows.map((r) => [r.app, r.connection_id]));
  };
  const liveOf = async (wf: string): Promise<string | null> =>
    (await db.query<{ v: string | null }>(`SELECT active_version_id AS v FROM workflows WHERE id = $1`, [wf]))
      .rows[0]!.v;
  const statusOf = (connectionId: string, status: string) =>
    db.query(`UPDATE connections SET status = $2 WHERE id = $1`, [connectionId, status]);
  const signals = () => jest.spyOn(app.get(TriggerSignalsService), 'enqueue');
  const locks = lockProbes(
    () => app,
    () => db,
  );

  beforeAll(async () => {
    e2eUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: e2eUrl });
    await db.connect();
    for (const [id, name] of [
      [ownerId, 'owner'],
      [adminId, 'admin'],
      [memberId, 'member'],
    ]) {
      await db.query(
        `INSERT INTO users (id, email, name, created_at, updated_at) VALUES ($1, $2, $3, now(), now())`,
        [id, `${name}@release.e2e`, name],
      );
    }
    await insertPersonalOrgs(db, { id: ownerPersonal, userId: ownerId, name: 'Owner' });

    process.env.DATABASE_URL = e2eUrl;
    process.env.PGBOSS_ENABLED = 'false';
    process.env.THROTTLE_LIMIT = '10000';
    process.env.MOCK_AUTH = 'false';
    process.env.SECRET_KEY = SECRET_KEY;
    process.env.DRIFT_POLL_INTERVAL_SECONDS = '0';

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(SDK_POLLING_FETCH)
      .useValue(() => Promise.resolve(Response.json({ ok: true, channels: [] })))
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

    const connections = app.get(ConnectionsService);
    const connect = async (userId: string, provider: string, displayName: string): Promise<string> =>
      (await connections.createToken(userId, { provider, credential: { api_key: 'e2e' }, displayName })).id;
    slack = await connect(ownerId, 'slack', 'Sales');
    slackToo = await connect(ownerId, 'slack', 'Support');
    claude = await connect(ownerId, 'claude', 'Claude');
    adminSlack = await connect(adminId, 'slack', "The admin's");

    orgId = (await app.get(OrgManagementService).createOrg(ownerId, 'Acme')).id;
    for (const [id, role] of [
      [adminId, 'admin'],
      [memberId, 'member'],
    ]) {
      await db.query(
        `INSERT INTO org_members (id, org_id, user_id, role, created_at) VALUES (gen_random_uuid(), $1, $2, $3, now())`,
        [orgId, id, role],
      );
    }
    owner = await sessionFor(db, ownerId, SECRET_KEY);
    admin = await sessionFor(db, adminId, SECRET_KEY);
    member = await sessionFor(db, memberId, SECRET_KEY);

    const { rows } = await db.query<{ id: string; org_id: string; name: string }>(
      `SELECT id, org_id, name FROM environments`,
    );
    const envOf = (org: string, name: string): string =>
      rows.find((e) => e.org_id === org && e.name === name)!.id;
    productionId = envOf(orgId, 'production');
    stagingId = envOf(orgId, 'staging');
    personalProductionId = envOf(ownerPersonal, 'production');
  }, 60_000);

  afterEach(async () => {
    jest.restoreAllMocks();
    await db.query(`DELETE FROM environment_connections`);
    await db.query(`DELETE FROM workflow_env_pointers`);
    await db.query(`UPDATE workflows SET active_version_id = NULL`);
    await db.query(`UPDATE connections SET status = 'active'`);
  });

  afterAll(async () => {
    await app?.close();
    await db?.end();
    process.env.DATABASE_URL = ADMIN_URL;
  });

  it('publishes a version and sets the accounts it needs in one go', async () => {
    const wf = await draft(workflow(ask, post()));
    const done = await publish(owner, wf, [set('slack', slack), set('claude', claude)]).expect(201);
    expect(done.body).toMatchObject({ status: 'published', live_version: 1 });
    expect(await slotsOf()).toEqual({ slack, claude });
    expect(await liveOf(wf)).not.toBeNull();
    expect((await readinessOf(owner, wf)).refusal).toBeNull();
  });

  it('promotes to an environment with its accounts, and touches no other', async () => {
    const wf = await draft(workflow(post()));
    const { version_id } = await readinessOf(owner, wf, stagingId);
    await as(owner, http().post(`/api/workflows/${wf}/promote`))
      .send({ environment_id: stagingId, version_id, accounts: [set('slack', slack)] })
      .expect(201);
    expect(await slotsOf(stagingId)).toEqual({ slack });
    expect(await slotsOf()).toEqual({});
    expect(await liveOf(wf)).toBeNull();
  });

  it.each<[string, number, () => unknown[]]>([
    ['an app the version needs is still without one', 428, () => [set('slack', slack)]],
    ['one is for another app', 422, () => [set('claude', claude), set('slack', claude)]],
    ['one is somebody else’s', 404, () => [set('claude', claude), set('slack', adminSlack)]],
    ['one is no connection at all', 404, () => [set('claude', claude), set('slack', randomUUID())]],
    ['an app comes twice', 400, () => [set('slack', slack), set('slack', slackToo)]],
  ])('sets nothing and moves nothing when %s', async (_, status, accounts) => {
    const wf = await draft(workflow(ask, post()));
    await publish(owner, wf, accounts()).expect(status);
    expect(await slotsOf()).toEqual({});
    expect(await liveOf(wf)).toBeNull();
  });

  it('refuses an account for an app the version doesn’t use, and sets none of the others', async () => {
    const wf = await draft(workflow(post()));
    const refused = await publish(owner, wf, [set('claude', claude), set('slack', slack)]).expect(422);
    expect(refused.body.detail).toBe('Version 1 runs nothing as a Claude account');
    expect(await slotsOf()).toEqual({});
    expect(await liveOf(wf)).toBeNull();
  });

  it('goes on when the same press comes twice, and sets up no trigger anew for it', async () => {
    const wf = await draft(workflow(post()));
    await publish(owner, wf, [set('slack', slack)]).expect(201);
    const enqueued = signals();
    await publish(owner, wf, [set('slack', slack)]).expect(201);
    expect(await slotsOf()).toEqual({ slack });
    expect(enqueued).not.toHaveBeenCalled();
  });

  it('refuses an account chosen for a slot that changed meanwhile, and moves nothing', async () => {
    const wf = await draft(workflow(post()));
    await db.query(
      `INSERT INTO environment_connections (environment_id, app, connection_id) VALUES ($1, 'slack', $2)`,
      [productionId, adminSlack],
    );
    const refused = await publish(owner, wf, [set('slack', slack)]).expect(409);
    expect(refused.body).toMatchObject({
      code: 'environment_account_changed',
      app: 'slack',
      detail: 'Somebody just changed the Slack account. Look again, then publish.',
    });
    expect(await slotsOf()).toEqual({ slack: adminSlack });
    expect(await liveOf(wf)).toBeNull();
  });

  it('never replaces an account that can run the version', async () => {
    const wf = await draft(workflow(post()));
    await publish(owner, wf, [set('slack', slack)]).expect(201);
    const refused = await publish(owner, wf, [set('slack', slackToo, slack)]).expect(409);
    expect(refused.body).toMatchObject({
      code: 'environment_account_works',
      app: 'slack',
      detail:
        'production already has a Slack account that works, so nothing was changed. Look again, then publish.',
    });
    expect(await slotsOf()).toEqual({ slack });
  });

  it('leaves the one that works again by the time of the press, and says so', async () => {
    await publish(owner, await draft(workflow(post())), [set('slack', slack)]).expect(201);
    await statusOf(slack, 'error');
    const wf = await draft(workflow(post()));
    expect((await readinessOf(owner, wf)).accounts).toMatchObject([{ chosen: slackToo }]);
    await statusOf(slack, 'active');
    const refused = await publish(owner, wf, [set('slack', slackToo, slack)]).expect(409);
    expect(refused.body.code).toBe('environment_account_works');
    expect(await slotsOf()).toEqual({ slack });
    expect(await liveOf(wf)).toBeNull();
  });

  it('replaces one that no longer works, and sets up anew the triggers of the other workflows there', async () => {
    const other = await draft(workflow(post()));
    await publish(owner, other, [set('slack', slack)]).expect(201);
    await statusOf(slack, 'error');
    const wf = await draft(workflow(post()));
    const { accounts } = await readinessOf(owner, wf);
    expect(accounts).toMatchObject([
      { app: 'slack', slot: { connection_id: slack }, other_workflows: 1, chosen: slackToo },
    ]);

    await publish(owner, wf, [set('slack', slackToo, adminSlack)]).expect(409);
    const enqueued = signals();
    await publish(owner, wf, [set('slack', slackToo, slack)]).expect(201);
    expect(await slotsOf()).toEqual({ slack: slackToo });
    expect(enqueued.mock.calls.map(([id]) => id)).toContain(other);
  });

  describe('in the place of one that works, but can’t run the version', () => {
    let oneClick = '';
    const setNow = () =>
      db.query(
        `INSERT INTO environment_connections (environment_id, app, connection_id) VALUES ($1, 'slack', $2)`,
        [productionId, slack],
      );
    const answered = (r: request.Test): Promise<request.Response> => r.then((res) => res);

    beforeEach(async () => {
      const connections = app.get(ConnectionsService);
      oneClick = (await connections.createManaged(ownerId, 'slack', `ca_release_${randomUUID()}`)).id;
      await connections.setStatus(oneClick, 'active');
      await setNow();
    });

    afterEach(() => db.query(`DELETE FROM connections WHERE id = $1`, [oneClick]));

    it('sets the one that can where no other workflow there runs on it', async () => {
      const elsewhere = await draft(workflow(post()));
      const { version_id } = await readinessOf(owner, elsewhere, stagingId);
      await as(owner, http().post(`/api/workflows/${elsewhere}/promote`))
        .send({ environment_id: stagingId, version_id, accounts: [set('slack', slack)] })
        .expect(201);

      const wf = await draft(workflow(remind));
      expect((await readinessOf(owner, wf)).accounts).toMatchObject([
        {
          slot: { connection_id: slack, status: 'active' },
          choices: [{ id: oneClick }],
          chosen: oneClick,
          other_workflows: 0,
        },
      ]);
      await publish(owner, wf, [set('slack', oneClick, slack)]).expect(201);
      expect(await slotsOf()).toEqual({ slack: oneClick });
      expect(await slotsOf(stagingId)).toEqual({ slack });
    });

    it('doesn’t count the version of its own that is live there now', async () => {
      const wf = await draft(workflow(post()));
      await publish(owner, wf).expect(201);
      await as(owner, http().post(`/api/workflows/${wf}/commit`))
        .send({ workflow_json: workflow(remind) })
        .expect(201);
      expect((await readinessOf(owner, wf)).accounts).toMatchObject([
        { chosen: oneClick, other_workflows: 0 },
      ]);
      await publish(owner, wf, [set('slack', oneClick, slack)]).expect(201);
      expect(await slotsOf()).toEqual({ slack: oneClick });
    });

    it.each([
      ['runs on it', false],
      ['is switched off, and runs on it once it is on again', true],
    ])('offers and takes none where another workflow there %s', async (_, off) => {
      const other = await draft(workflow(post()));
      await publish(owner, other).expect(201);
      if (off) await db.query(`UPDATE workflows SET switched_off_at = now() WHERE id = $1`, [other]);
      const wf = await draft(workflow(remind));
      expect((await readinessOf(owner, wf)).accounts).toMatchObject([
        { slot: { connection_id: slack }, choices: [], chosen: null, other_workflows: 1 },
      ]);
      const refused = await publish(owner, wf, [set('slack', oneClick, slack)]).expect(409);
      expect(refused.body).toMatchObject({
        code: 'environment_account_in_use',
        app: 'slack',
        other_workflows: 1,
        detail:
          '1 other workflow runs on the Slack account production has now, so nothing was changed. Change it under Integrations → Environments',
      });
      expect(await slotsOf()).toEqual({ slack });
      expect(await liveOf(wf)).toBeNull();
    });

    it('counts the very workflows that replacing its key names, those an older release put live too', async () => {
      const goLive = async (name: string, doc = workflow(post())): Promise<string> => {
        const id = await draft({ ...doc, name });
        await publish(owner, id).expect(201);
        return id;
      };
      const listens = await goLive('A listens', listening('A listens'));
      const byName = await goLive('B by name');
      await db.query(`UPDATE workflow_env_pointers SET environment_id = NULL WHERE workflow_id = $1`, [
        byName,
      ]);
      const unpointed = await goLive('C unpointed');
      await db.query(`DELETE FROM workflow_env_pointers WHERE workflow_id = $1`, [unpointed]);
      const off = await goLive('D switched off');
      await db.query(`UPDATE workflows SET switched_off_at = now() WHERE id = $1`, [off]);
      await goLive(
        'E without Slack',
        workflow({ id: 'say', type: 'text.concat', parameters: { texts: ['x'] } }),
      );

      const { body } = await as(owner, http().get(`/api/connections/${slack}/references`)).expect(200);
      expect(body.references).toMatchObject([
        {
          environment_id: productionId,
          workflows: [
            { id: listens, name: 'A listens' },
            { id: byName, name: 'B by name' },
            { id: unpointed, name: 'C unpointed' },
            { id: off, name: 'D switched off' },
          ],
        },
      ]);
      const [row] = (await readinessOf(owner, await draft(workflow(remind)))).accounts;
      expect(row.other_workflows).toBe(body.references[0].workflows.length);
    });

    it('sets it where the one before no longer works, whoever else ran on it', async () => {
      await publish(owner, await draft(listening('New channels'))).expect(201);
      await statusOf(slack, 'error');
      const wf = await draft(workflow(remind));
      expect((await readinessOf(owner, wf)).accounts).toMatchObject([
        { chosen: oneClick, other_workflows: 1 },
      ]);
      await publish(owner, wf, [set('slack', oneClick, slack)]).expect(201);
      expect(await slotsOf()).toEqual({ slack: oneClick });
    });

    it('waits for a workflow going live on the one before, and counts it', async () => {
      const [theirs, mine] = [await draft(listening('New channels')), await draft(workflow(remind))];
      const gate = locks.gateEmits('workflow.published');
      try {
        const first = answered(publish(admin, theirs));
        await gate.arrived(0);
        const second = answered(publish(owner, mine, [set('slack', oneClick, slack)]));
        await locks.lockWaiters(1, { until: second });
        gate.restore();
        expect((await first).status).toBe(201);
        expect((await second).body).toMatchObject({ code: 'environment_account_in_use', other_workflows: 1 });
      } finally {
        gate.restore();
      }
      expect(await slotsOf()).toEqual({ slack });
      expect(await liveOf(mine)).toBeNull();
    });

    it('makes a workflow going live there meanwhile wait, which is then judged on the new one', async () => {
      const [theirs, mine] = [await draft(listening('New channels')), await draft(workflow(remind))];
      const gate = locks.gateEmits('workflow.published');
      try {
        const first = answered(publish(owner, mine, [set('slack', oneClick, slack)]));
        await gate.arrived(0);
        const second = answered(publish(admin, theirs));
        await locks.lockWaiters(1, { until: second });
        gate.restore();
        expect((await first).status).toBe(201);
        expect((await second).status).toBe(428);
      } finally {
        gate.restore();
      }
      expect(await slotsOf()).toEqual({ slack: oneClick });
      expect(await liveOf(theirs)).toBeNull();
    });

    it('lets a release that only fills an empty slot go ahead beside another', async () => {
      const [theirs, mine] = [await draft(workflow(post())), await draft(workflow(ask))];
      const gate = locks.gateEmits('workflow.published');
      try {
        const first = answered(publish(admin, theirs));
        await gate.arrived(0);
        gate.release(1);
        const second = answered(publish(owner, mine, [set('claude', claude)]));
        expect(await orAfter(second, 5_000, null)).toMatchObject({ status: 201 });
        gate.restore();
        expect((await first).status).toBe(201);
      } finally {
        gate.restore();
      }
    });
  });

  describe.each<[string, (wf: string) => request.Test]>([
    ['publish', (wf) => publish(admin, wf, [set('slack', adminSlack)])],
    [
      'assign',
      () =>
        as(admin, http().put(`/api/environments/${productionId}/slots/slack`)).send({
          connection_id: adminSlack,
        }),
    ],
  ])('somebody whose %s brings their account as they leave its workspace', (_, press) => {
    const theirs = (): string => `/api/orgs/${orgId}/members/${adminId}`;

    afterEach(async () => {
      await db.query(`DELETE FROM org_members WHERE org_id = $1 AND user_id = $2`, [orgId, adminId]);
      await db.query(
        `INSERT INTO org_members (id, org_id, user_id, role, created_at) VALUES (gen_random_uuid(), $1, $2, 'admin', now())`,
        [orgId, adminId],
      );
    });

    it.each<[string, () => request.Test]>([
      ['removed', () => http().delete(theirs())],
      ['made a member', () => http().patch(theirs()).send({ role: 'member' })],
    ])('is not %s while it is on its way, since production then runs on it', async (__, leave) => {
      const wf = await draft(workflow(post()));
      const hold = locks.holdQuery(/INSERT INTO environment_connections/);
      try {
        const pressed = press(wf).then((res) => res);
        await reached(hold.arrived, 'the account');
        const left = as(owner, leave()).then((res) => res);
        await locks.lockWaiters(1, { until: left });
        hold.release();
        expect((await pressed).status).toBeLessThan(300);
        expect((await left).status).toBe(409);
      } finally {
        hold.restore();
      }
      expect(await slotsOf()).toEqual({ slack: adminSlack });
    });

    it('is refused once they are out of it', async () => {
      const wf = await draft(workflow(post()));
      const gate = locks.gateEmits('org.member_removed');
      try {
        const left = as(owner, http().delete(theirs())).then((res) => res);
        await gate.arrived(0);
        const pressed = press(wf).then((res) => res);
        await locks.lockWaiters(1, { until: pressed });
        gate.restore();
        expect((await left).status).toBeLessThan(300);
        expect((await pressed).status).toBe(403);
      } finally {
        gate.restore();
      }
      expect(await slotsOf()).toEqual({});
      expect(await liveOf(wf)).toBeNull();
    });
  });

  it('answers for a release that happened though the triggers of the others can’t be looked up, its own set up first', async () => {
    const wf = await draft(workflow(post()));
    const settled = jest.spyOn(app.get(TriggerSignalsService), 'settle');
    const query = EntityManager.prototype.query;
    let settledBefore: unknown[] | null = null;
    jest.spyOn(EntityManager.prototype, 'query').mockImplementation(function (
      this: EntityManager,
      text: string,
      params?: Parameters<EntityManager['query']>[1],
    ) {
      if (!text.includes('SELECT DISTINCT workflow_id FROM workflow_env_pointers'))
        return query.call(this, text, params);
      settledBefore = settled.mock.calls.map(([id]) => id);
      return Promise.reject(new Error('Connection terminated unexpectedly'));
    });
    const done = await publish(owner, wf, [set('slack', slack)]).expect(201);
    expect(done.body).toMatchObject({ status: 'published', live_version: 1 });
    expect(settledBefore).toEqual([wf]);
    expect(await slotsOf()).toEqual({ slack });
  });

  it('refuses a list longer than any version needs, and compares no entry with every other to find one that comes twice', async () => {
    const wf = await draft(workflow(post()));
    const full = Array.from({ length: 201 }, (_, i) => set(`a${i}`, slack));
    await publish(owner, wf, full.slice(1)).expect(422);
    await publish(owner, wf, full).expect(400);
    // The one pass over a list of admitted length says so, not a validator that runs whatever the length.
    const twice = await publish(owner, wf, [set('slack', slack), set('slack', slackToo)]).expect(400);
    expect(twice.body.detail).toBe('accounts names slack twice');
  });

  it('sets up anew the triggers of the workflows there whose account was taken away, once a release fills it', async () => {
    const other = await draft(workflow(post()));
    await publish(owner, other, [set('slack', slack)]).expect(201);
    await as(owner, http().delete(`/api/environments/${productionId}/slots/slack`)).expect((res) =>
      expect(res.status).toBeLessThan(300),
    );
    const wf = await draft(workflow(post()));
    const enqueued = signals();
    await publish(owner, wf, [set('slack', slackToo)]).expect(201);
    expect(enqueued.mock.calls.map(([id]) => id)).toContain(other);
  });

  it('asks the right to promote before it looks at any account', async () => {
    const wf = await draft(workflow(post()));
    const refused = await publish(member, wf, [set('gmail', randomUUID())]).expect(403);
    expect(refused.body.code).toBe('promote_not_permitted');
    expect(await slotsOf()).toEqual({});
  });

  it('asks a key for the scope that sets an account too, only when it brings one', async () => {
    const wf = await draft(workflow(post()), owner, ownerPersonal);
    const deploys = await insertApiKey(db, ownerId, ownerPersonal, {
      scopes: ['workflow:read', 'workflow:deploy', 'connection:read'],
    });
    const both = await insertApiKey(db, ownerId, ownerPersonal, {
      scopes: ['workflow:deploy', 'connection:write'],
    });
    const byKey = (key: string, accounts?: unknown): request.Test =>
      http().post(`/api/workflows/${wf}/publish`).set('Authorization', `Bearer ${key}`).send({ accounts });

    const refused = await byKey(deploys, [set('slack', slack)]).expect(403);
    expect(refused.body.detail).toContain('"connection:write"');
    expect(await slotsOf(personalProductionId)).toEqual({});
    const seen = await http()
      .get(`/api/workflows/${wf}/environments/${personalProductionId}/readiness`)
      .set('Authorization', `Bearer ${deploys}`)
      .expect(200);
    expect(seen.body).toMatchObject({ may_assign: false, shared: false, accounts: [{ choices: [] }] });

    await byKey(both, [set('slack', slack)]).expect(201);
    expect(await slotsOf(personalProductionId)).toEqual({ slack });
    await byKey(deploys).expect(201);
  });

  it('refuses accounts for a workflow in no workspace, which has none to set', async () => {
    const wf = await draft(workflow(post()));
    await db.query(`UPDATE workflows SET org_id = NULL WHERE id = $1`, [wf]);
    await publish(owner, wf, [set('slack', slack)]).expect(422);
    expect(await liveOf(wf)).toBeNull();
  });

  it('gives the empty slot to one of two people who release at once, and moves nothing of the other', async () => {
    const [mine, theirs] = [await draft(workflow(post())), await draft(workflow(post()))];
    const holder = new Client({ connectionString: e2eUrl });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      // Lets both read the empty slot, and holds both back where they write it.
      await holder.query('LOCK TABLE environment_connections IN SHARE ROW EXCLUSIVE MODE');
      const presses = [
        publish(owner, mine, [set('slack', slack)]).then((res) => res),
        publish(admin, theirs, [set('slack', adminSlack)]).then((res) => res),
      ];
      const waiting = async (): Promise<number> =>
        (
          await db.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'
                AND query LIKE 'INSERT INTO environment_connections%'`,
          )
        ).rows[0]!.n;
      for (let i = 0; i < 100 && (await waiting()) < 2; i++) await new Promise((r) => setTimeout(r, 50));
      expect(await waiting()).toBe(2);
      await holder.query('COMMIT');

      const answers = await Promise.all(presses);
      expect(answers.map(({ status }) => status).sort()).toEqual([201, 409]);
      const iWon = answers[0]!.status === 201;
      expect(await slotsOf()).toEqual({ slack: iWon ? slack : adminSlack });
      expect(await liveOf(iWon ? theirs : mine)).toBeNull();
      expect(await liveOf(iWon ? mine : theirs)).not.toBeNull();
    } finally {
      await holder.end();
    }
  });

  describe('what readiness says of the accounts beforehand', () => {
    const rowOf = async (session: string, ...steps: Step[]) => {
      const { accounts, ...rest } = await readinessOf(session, await draft(workflow(...steps)));
      return { ...rest, row: accounts[0], accounts };
    };

    it('starts with the only account that fits, and leaves several to the person', async () => {
      const { accounts, may_assign, shared } = await rowOf(owner, ask, post());
      expect({ may_assign, shared }).toEqual({ may_assign: true, shared: true });
      expect(accounts.map((a: { app: string; chosen: string | null }) => [a.app, a.chosen])).toEqual([
        ['claude', claude],
        ['slack', null],
      ]);
      expect(accounts[1].choices.map((c: { id: string }) => c.id).sort()).toEqual([slack, slackToo].sort());
      expect(accounts[1]).toMatchObject({ slot: null, steps_differ: false, own_credentials: false });
      expect(JSON.stringify(accounts)).not.toContain('api_key');
    });

    it('starts with the one the steps name, and with none where they name several', async () => {
      expect((await rowOf(owner, post('post', slackToo))).row).toMatchObject({
        chosen: slackToo,
        steps_differ: false,
      });
      expect((await rowOf(owner, post('a', slack), post('b', slackToo))).row).toMatchObject({
        chosen: null,
        steps_differ: true,
      });
    });

    it('offers no account that doesn’t work', async () => {
      await statusOf(slack, 'error');
      expect((await rowOf(owner, post())).row).toMatchObject({
        chosen: slackToo,
        choices: [{ id: slackToo }],
      });
    });

    it('offers a member nothing, and shows what is set where it works without another to pick', async () => {
      const wf = await draft(workflow(post()));
      expect(await readinessOf(member, wf)).toMatchObject({
        may_assign: false,
        accounts: [{ slot: null, choices: [], chosen: null }],
      });
      await publish(owner, wf, [set('slack', slack)]).expect(201);
      expect((await readinessOf(owner, wf)).accounts).toMatchObject([
        {
          slot: { connection_id: slack, account_label: 'Sales' },
          why: null,
          choices: [],
          other_workflows: 0,
        },
      ]);
    });
  });
});
