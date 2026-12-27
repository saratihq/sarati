import { randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage } from '@nestjs/throttler';
import { Client } from 'pg';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { ConnectionsService } from '../src/connections/connections.service';
import { OrgManagementService } from '../src/orgs/org-management.service';
import { TriggerSignalsService } from '../src/triggers/trigger-signals.service';
import { sessionFor } from './support/accounts';
import { insertApiKey } from './support/api-keys';
import { listenOnLoopback } from './support/listen';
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
    expect(refused.body).toMatchObject({ code: 'environment_account_changed', app: 'slack' });
    expect(await slotsOf()).toEqual({ slack: adminSlack });
    expect(await liveOf(wf)).toBeNull();
  });

  it('never replaces an account that can run the version', async () => {
    const wf = await draft(workflow(post()));
    await publish(owner, wf, [set('slack', slack)]).expect(201);
    const refused = await publish(owner, wf, [set('slack', slackToo, slack)]).expect(409);
    expect(refused.body.code).toBe('environment_account_changed');
    expect(await slotsOf()).toEqual({ slack });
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
