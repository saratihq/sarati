import { randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';

import { Client as McpClient, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage } from '@nestjs/throttler';
import { Client } from 'pg';
import request from 'supertest';

import { ApiKeysService } from '../src/api-keys/api-keys.service';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import type { WorkflowIR } from '../src/ir/models';
import { OrgManagementService } from '../src/orgs/org-management.service';
import { RunsService } from '../src/runs/runs.service';
import { insertAccount, sessionFor, type Account } from './support/accounts';
import { lockProbes } from './support/lock-probes';
import { listenOnLoopback } from './support/listen';
import { toolDoc } from './support/tool-workflow';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const SECRET_KEY = 'connect-an-agent-e2e-secret-key-for-hs256-sessions';

describe('connect an agent (e2e, isolated DB, real sessions)', () => {
  let app: INestApplication;
  let db: Client;
  let baseUrl: string;
  let databaseUrl: string;
  const probes = lockProbes(
    () => app,
    () => db,
  );
  const http = (): ReturnType<typeof request> => request(app.getHttpServer());
  const as = (token: string, r: request.Test, org?: string): request.Test => {
    const authed = r.set('Authorization', `Bearer ${token}`);
    return org ? authed.set('X-Org-Id', org) : authed;
  };
  const createKey = (who: Account, idempotencyKey: string): request.Test =>
    as(who.session, http().post('/api/api-keys'))
      .set('Idempotency-Key', idempotencyKey)
      .send({ name: 'Build agent', scopes: ['workflow:read'] });
  const keysOf = async (userId: string): Promise<number> =>
    (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM api_keys WHERE user_id = $1`, [userId]))
      .rows[0]!.n;
  const revokeMadeBy = (session: string, idempotencyKey: string): request.Test =>
    as(session, http().post('/api/api-keys/revoke-by-idempotency-key')).send({
      idempotency_key: idempotencyKey,
    });
  const forgetIdempotencyKeys = (userId: string): Promise<unknown> =>
    db.query(`DELETE FROM idempotency_keys WHERE user_id = $1`, [userId]);
  const HOUR_MS = 60 * 60_000;

  beforeAll(async () => {
    databaseUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: databaseUrl });
    await db.connect();
    process.env.DATABASE_URL = databaseUrl;
    process.env.PGBOSS_ENABLED = 'false';
    process.env.THROTTLE_LIMIT = '10000';
    process.env.MOCK_AUTH = 'false';
    process.env.DBOS_ENABLED = 'false';
    process.env.LOCAL_AUTH_ENABLED = 'true';
    process.env.SECRET_KEY = SECRET_KEY;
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
    baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.end();
    process.env.DATABASE_URL = ADMIN_URL;
  });

  it('lists the personal workspace’s callable workflows to a session sent in no workspace, marking a shared name, and its unshared names are exactly an invoke key’s tools', async () => {
    const ada = await insertAccount(db, 'callable', SECRET_KEY);
    const team = (await app.get(OrgManagementService).createOrg(ada.id, 'Team')).id;
    const publish = (doc: Record<string, unknown>, org?: string): Promise<request.Response> =>
      as(ada.session, http().post('/api/deploy'), org).send({ workflow_json: doc }).expect(201);
    await publish(toolDoc('greet_person'));
    await publish(toolDoc('Daily digest'));
    await publish(toolDoc('daily-digest'));
    await publish(toolDoc('team_only'), team);

    const listed = await as(ada.session, http().get('/api/workflows/callable')).expect(200);
    const rows = (listed.body.workflows as Array<{ name: string; name_shared: boolean }>).map((w) => [
      w.name,
      w.name_shared,
    ]);
    expect(rows).toEqual([
      ['daily_digest', true],
      ['daily_digest', true],
      ['greet_person', false],
    ]);

    const minted = await as(ada.session, http().post('/api/api-keys'))
      .send({ name: 'Workflow tools', scopes: ['workflow:invoke'] })
      .expect(201);
    const client = new McpClient({ name: 'connect-e2e', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${minted.body.key as string}` } },
      }),
    );
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual(rows.filter(([, shared]) => !shared).map(([name]) => name));
    } finally {
      await client.close();
    }
  });

  it('says in which environments a step can’t call a workflow and why, exactly those where its call fails, and still offers an agent every one production declares', async () => {
    const eve = await insertAccount(db, 'uncallable', SECRET_KEY);
    const node = (id: string, node_type: string, parameters: Record<string, unknown>) => ({
      id,
      name: id,
      node_type,
      type_version: 1,
      parameters,
      position: { x: 0, y: 0 },
      metadata: {},
    });
    const edge = (from: string, to: string, port_type = 'main') => ({
      id: `${from}-${port_type}-${to}`,
      source_node_id: from,
      source_port: 0,
      target_node_id: to,
      target_port: 0,
      port_type,
    });
    const say = (id: string) => node(id, 'text.concat', { texts: ['hi'], separator: '' });
    const approve = node('approve', 'orchestr:wait_for_event', { topic: 'ok' });
    const publish = async (
      name: string,
      nodes: Array<Record<string, unknown>>,
      edges: Array<Record<string, unknown>>,
    ): Promise<string> => {
      const base = toolDoc(name);
      const doc = { ...base, nodes: [...(base.nodes as unknown[]), ...nodes], edges };
      const res = await as(eve.session, http().post('/api/deploy')).send({ workflow_json: doc }).expect(201);
      return res.body.workflow_id as string;
    };
    const plain = await publish('a_plain', [say('hi')], [edge('trigger', 'hi')]);
    await publish(
      'b_timed_wait',
      [node('nap', 'orchestr:wait_for_duration', { amount: 0.001, unit: 'minutes' })],
      [edge('trigger', 'nap')],
    );
    await publish('c_asks', [approve], [edge('trigger', 'approve')]);
    await publish(
      'd_asks_when_it_fails',
      [say('hi'), approve],
      [edge('trigger', 'hi'), edge('hi', 'approve', 'error')],
    );
    const broken = await publish(
      'e_broken',
      [say('one'), say('two')],
      [edge('trigger', 'one'), edge('one', 'two')],
    );
    await db.query(
      `UPDATE workflow_versions
          SET workflow_ir = jsonb_set(workflow_ir::jsonb, '{edges}', (workflow_ir::jsonb -> 'edges') || $2::jsonb)::json
        WHERE workflow_id = $1`,
      [broken, JSON.stringify([edge('two', 'one')])],
    );

    const { rows: prod } = await db.query<{ id: string }>(
      `SELECT id FROM environments WHERE org_id = $1 AND is_prod`,
      [eve.personalOrg],
    );
    await as(eve.session, http().post('/api/variables'))
      .send({
        name: 'channel',
        type: 'text',
        default_value: '#test',
        values: { [prod[0]!.id]: '#sales' },
      })
      .expect(201);
    const toChannel = node('hi', 'text.concat', { texts: ['{{$vars.channel}}'], separator: '' });
    await publish('i_uses_a_variable', [toChannel], [edge('trigger', 'hi')]);

    const versionOf = async (workflow: string): Promise<string> =>
      (
        await db.query<{ id: string }>(
          `SELECT id FROM workflow_versions WHERE workflow_id = $1 ORDER BY version_number DESC LIMIT 1`,
          [workflow],
        )
      ).rows[0]!.id;
    const commit = async (workflow: string, doc: Record<string, unknown>): Promise<string> => {
      await as(eve.session, http().post(`/api/workflows/${workflow}/commit`))
        .send({ workflow_ir: doc, branch: 'main' })
        .expect(201);
      return versionOf(workflow);
    };
    const promote = (workflow: string, environment: string, version_id: string) =>
      as(eve.session, http().post(`/api/workflows/${workflow}/promote`))
        .send({ environment, version_id })
        .expect(201);
    const withSteps = (name: string, ...steps: Array<Record<string, unknown>>) => {
      const base = toolDoc(name);
      const wires = steps.map((step) => edge('trigger', step.id as string));
      return { ...base, nodes: [...(base.nodes as unknown[]), ...steps], edges: wires };
    };

    // Production runs one version, staging a later one, by an id pointer and by one that carries only its name.
    const asksInStaging = await publish('f_asks_in_staging', [say('hi')], [edge('trigger', 'hi')]);
    await promote(
      asksInStaging,
      'staging',
      await commit(asksInStaging, withSteps('f_asks_in_staging', approve)),
    );
    const stagingOnly = await publish('g_callable_in_staging', [say('hi')], [edge('trigger', 'hi')]);
    await promote(stagingOnly, 'staging', await versionOf(stagingOnly));
    await commit(stagingOnly, { ...withSteps('g'), nodes: [say('hi')], edges: [] });
    await as(eve.session, http().post(`/api/workflows/${stagingOnly}/publish`))
      .send({})
      .expect(201);
    await db.query(
      `UPDATE workflow_env_pointers SET environment_id = NULL WHERE workflow_id = $1 AND environment = 'staging'`,
      [stagingOnly],
    );
    const waitsInProduction = await publish('h_waits_in_production', [approve], [edge('trigger', 'approve')]);
    const later = withSteps('h_waits_in_production', say('hi'));
    const [trigger, ...steps] = later.nodes as Array<{ parameters: { inputs: unknown[] } }>;
    const note = { name: 'note', type: 'string', description: 'What to add', required: false };
    const { parameters } = trigger!;
    const asksNote = { ...trigger, parameters: { ...parameters, inputs: [...parameters.inputs, note] } };
    await promote(
      waitsInProduction,
      'staging',
      await commit(waitsInProduction, { ...later, nodes: [asksNote, ...steps] }),
    );

    const listed = await as(eve.session, http().get('/api/workflows/callable-by-steps')).expect(200);
    const rows = listed.body.workflows as Array<{
      workflow_id: string;
      name: string;
      inputs: Array<{ name: string }>;
      environments: Array<{ environment: string; unavailable: string | null }>;
    }>;
    expect(
      rows.map((w) => [w.name, ...w.environments.map((e) => `${e.environment}: ${e.unavailable}`)]),
    ).toEqual(
      (
        [
          ['a_plain', null, 'not_live'],
          ['b_timed_wait', null, 'not_live'],
          ['c_asks', 'waits_for_event', 'not_live'],
          ['d_asks_when_it_fails', 'waits_for_event', 'not_live'],
          ['e_broken', 'cannot_run', 'not_live'],
          ['f_asks_in_staging', null, 'waits_for_event'],
          ['g_callable_in_staging', 'not_callable', null],
          ['h_waits_in_production', 'waits_for_event', null],
          ['i_uses_a_variable', null, 'not_live'],
        ] as const
      ).map(([name, production, staging]) => [name, `production: ${production}`, `staging: ${staging}`]),
    );
    // The inputs are those of a version a step can call, where there is one.
    expect(rows.map((w) => w.inputs.map((i) => i.name))).toEqual(
      rows.map((w) => (w.name === 'h_waits_in_production' ? ['who', 'note'] : ['who'])),
    );

    const REFUSED: Record<string, RegExp> = {
      not_live: /has no live version in the "(staging|uat)" environment/,
      not_callable: /can't be called from another workflow yet/,
      cannot_run: /can't run: These steps form a cycle/,
      waits_for_event: /waits for a person at/,
    };
    const envs = await db.query<{ id: string; name: string }>(
      `SELECT id, name FROM environments WHERE org_id = $1`,
      [eve.personalOrg],
    );
    const idOf = new Map(envs.rows.map((e) => [e.name, e.id]));
    const outcomeOf = async (workflow_id: string, environment: string | null): Promise<string | null> => {
      const call = node('call', 'orchestr:call_workflow', { workflow_id, input: { who: 'Eve' } });
      const caller = { ...toolDoc('caller'), nodes: [call] } as unknown as WorkflowIR;
      const environmentId = environment && idOf.get(environment)!;
      const under = { orgId: eve.personalOrg, environment, environmentId };
      return app
        .get(RunsService)
        .runFromIr(caller, { externalUserId: eve.id, startedBy: null, ...under })
        .then(
          () => null,
          (err: Error) => err.message,
        );
    };
    for (const { workflow_id, name, environments } of rows) {
      const onDefault = { environment: null, unavailable: environments[0]!.unavailable };
      for (const { environment, unavailable } of [...environments, onDefault]) {
        expect([name, environment, await outcomeOf(workflow_id, environment)]).toEqual([
          name,
          environment,
          unavailable && expect.stringMatching(REFUSED[unavailable]!),
        ]);
      }
    }

    const forAgents = await as(eve.session, http().get('/api/workflows/callable')).expect(200);
    expect((forAgents.body.workflows as Array<{ name: string }>).map((w) => w.name)).toEqual(
      rows.map((w) => w.name).filter((name) => name !== 'g_callable_in_staging'),
    );

    // Without a pointer row, production runs the workflow's active version.
    const unpointed = await db.query(
      `DELETE FROM workflow_env_pointers WHERE workflow_id = $1 AND environment = 'production'`,
      [plain],
    );
    expect(unpointed.rowCount).toBe(1);
    const again = await as(eve.session, http().get('/api/workflows/callable-by-steps')).expect(200);
    expect(again.body.workflows).toEqual(rows);
    expect(await outcomeOf(plain, 'production')).toBeNull();

    // An environment is named once anything is live in it.
    expect(await outcomeOf(plain, 'uat')).toMatch(REFUSED.not_live!);
    await promote(plain, 'uat', await versionOf(plain));
    const withUat = await as(eve.session, http().get('/api/workflows/callable-by-steps')).expect(200);
    expect(withUat.body.workflows).toEqual(
      rows.map((w) => ({
        ...w,
        environments: [
          ...w.environments,
          { environment: 'uat', unavailable: w.name === 'a_plain' ? null : 'not_live' },
        ],
      })),
    );
  }, 60_000);

  it('names production to a step even while nothing runs there, as another environment is only once something does', async () => {
    const zoe = await insertAccount(db, 'staging-only', SECRET_KEY);
    const saved = await as(zoe.session, http().post('/api/deploy'))
      .send({ workflow_json: toolDoc('new_tool'), live: false })
      .expect(201);
    const id = saved.body.workflow_id as string;
    const callable = async (): Promise<unknown> =>
      (await as(zoe.session, http().get('/api/workflows/callable-by-steps')).expect(200)).body.workflows;
    expect(await callable()).toEqual([]);

    const { rows } = await db.query<{ id: string }>(
      `SELECT id FROM workflow_versions WHERE workflow_id = $1`,
      [id],
    );
    await as(zoe.session, http().post(`/api/workflows/${id}/promote`))
      .send({ environment: 'staging', version_id: rows[0]!.id })
      .expect(201);
    expect(await callable()).toMatchObject([
      {
        name: 'new_tool',
        environments: [
          { environment: 'production', unavailable: 'not_live' },
          { environment: 'staging', unavailable: null },
        ],
      },
    ]);
  });

  it('refuses a key to an account with no personal workspace, saying so by its code', async () => {
    const id = randomUUID();
    await db.query(
      `INSERT INTO users (id, email, name, email_verified, created_at, updated_at) VALUES ($1, $2, 'Nomad', true, now(), now())`,
      [id, `nomad-${randomBytes(4).toString('hex')}@e2e.local`],
    );
    const session = await sessionFor(db, id, SECRET_KEY);
    const refused = await as(session, http().post('/api/api-keys'))
      .send({ name: 'Build agent', scopes: ['workflow:read'] })
      .expect(409);
    expect(refused.body.code).toBe('no_personal_workspace');
  });

  it('answers a retry sent while the first create still runs as in progress by its code, then as shown once, and makes one key', async () => {
    const bo = await insertAccount(db, 'retry', SECRET_KEY);
    const idempotencyKey = `connect-${randomBytes(8).toString('hex')}`;
    const blocker = new Client({ connectionString: databaseUrl });
    await blocker.connect();
    let held = false;
    try {
      await blocker.query('BEGIN');
      held = true;
      await blocker.query('LOCK TABLE api_keys IN EXCLUSIVE MODE');
      const first = createKey(bo, idempotencyKey).then((res) => res);
      await probes.lockWaiters(1);

      const during = await createKey(bo, idempotencyKey).expect(409);
      expect(during.body.code).toBe('idempotency_in_progress');

      await blocker.query('COMMIT');
      held = false;
      const made = await first;
      expect(made.status).toBe(201);
      expect(made.body.key).toMatch(/^ork_/);
    } finally {
      if (held) await blocker.query('ROLLBACK');
      await blocker.end();
    }

    const after = await createKey(bo, idempotencyKey).expect(409);
    expect(after.body.code).toBe('answer_shown_once');
    expect(await keysOf(bo.id)).toBe(1);
  });

  it('refuses a create sent again with its Idempotency-Key after the service forgot that key, as shown once and ahead of confirming it’s you, and the database never holds a second key for it', async () => {
    const cy = await insertAccount(db, 'late', SECRET_KEY);
    const idempotencyKey = `late-${randomBytes(8).toString('hex')}`;
    await createKey(cy, idempotencyKey).expect(201);
    await forgetIdempotencyKeys(cy.id);
    const unconfirmed = await sessionFor(db, cy.id, SECRET_KEY, { verifiedAgoMs: HOUR_MS });

    const late = await as(unconfirmed, http().post('/api/api-keys'))
      .set('Idempotency-Key', idempotencyKey)
      .send({ name: 'Build agent', scopes: ['workflow:read'] })
      .expect(409);
    expect(late.body.code).toBe('answer_shown_once');
    expect((await createKey(cy, idempotencyKey).expect(409)).body.code).toBe('answer_shown_once');

    await forgetIdempotencyKeys(cy.id);
    expect((await createKey(cy, idempotencyKey).expect(409)).body.code).toBe('answer_shown_once');
    const issuedAgain = app
      .get(ApiKeysService)
      .issue(cy.id, 'Build agent', ['workflow:read'], idempotencyKey);
    await expect(issuedAgain).rejects.toMatchObject({ response: { code: 'answer_shown_once' }, status: 409 });
    expect(await keysOf(cy.id)).toBe(1);
  });

  it('revokes by its Idempotency-Key exactly the key that create made, at any age and from a session not lately confirmed: never one of the same name made since, nor another account’s made with the same Idempotency-Key, and none when it made no live key', async () => {
    const di = await insertAccount(db, 'revoker', SECRET_KEY);
    const ed = await insertAccount(db, 'bystander', SECRET_KEY);
    const lost = `lost-${randomBytes(8).toString('hex')}`;
    const works = async (key: string): Promise<number> =>
      (await as(key, http().get('/api/workflows'))).status;
    const made = await createKey(di, lost).expect(201);
    expect((await revokeMadeBy(ed.session, lost).expect(200)).body).toEqual({ status: 'none' });
    expect(await works(made.body.key as string)).toBe(200);

    const sameName = await as(di.session, http().post('/api/api-keys'))
      .send({ name: 'Build agent', scopes: ['workflow:read'] })
      .expect(201);
    const edsOwn = await createKey(ed, lost).expect(201);
    await forgetIdempotencyKeys(di.id);
    const unconfirmed = await sessionFor(db, di.id, SECRET_KEY, { verifiedAgoMs: 25 * HOUR_MS });

    expect((await revokeMadeBy(unconfirmed, `never-${lost}`).expect(200)).body).toEqual({ status: 'none' });
    expect((await revokeMadeBy(unconfirmed, lost).expect(200)).body).toEqual({ status: 'revoked' });
    expect((await revokeMadeBy(unconfirmed, lost).expect(200)).body).toEqual({ status: 'none' });

    expect(await works(made.body.key as string)).toBe(401);
    expect(await works(sameName.body.key as string)).toBe(200);
    expect(await works(edsOwn.body.key as string)).toBe(200);
    expect((await revokeMadeBy(sameName.body.key as string, lost).expect(403)).body.detail).toMatch(
      /API keys cannot manage API keys/,
    );
  });
});
