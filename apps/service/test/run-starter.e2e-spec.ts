import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

import type { INestApplication } from '@nestjs/common';
import { Client } from 'pg';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { GRANTABLE_SCOPES, TEAM_SCOPES } from '../src/auth/scopes';
import type { Maker } from '../src/database/entities/made-by';
import { rearmUnstarted } from '../src/runtime/run-recorder.service';
import { RunsService } from '../src/runs/runs.service';
import { insertAccount, type Account } from './support/accounts';
import { insertAgent, insertApiKey, keyHash } from './support/api-keys';
import { bootDeletionApp, deployAs, webhookDoc } from './support/deletion-harness';
import { callWithKey } from './support/mcp-key';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const SECRET_KEY = 'run-starter-e2e-secret-key-long-enough';
const EVERYTHING = [...GRANTABLE_SCOPES, ...Object.keys(TEAM_SCOPES)];

const node = (id: string, node_type: string, parameters: Record<string, unknown> = {}) => ({
  id,
  name: id,
  node_type,
  type_version: 1,
  parameters,
  position: { x: 0, y: 0 },
  metadata: {},
});

/** A workflow agents and other workflows may call, whose one step is `step`. */
const callable = (name: string, step: ReturnType<typeof node>): Record<string, unknown> => ({
  version: '1.0',
  name,
  description: '',
  nodes: [
    node('trigger', 'orchestr:tool_trigger', { tool_name: name, description: `Runs ${name}`, inputs: [] }),
    step,
  ],
  edges: [
    {
      id: 'e',
      source_node_id: 'trigger',
      source_port: 0,
      target_node_id: step.id,
      target_port: 0,
      port_type: 'main',
    },
  ],
  settings: { execution_order: 'v1', extra: {} },
  metadata: { engine: 'orchestr' },
});

const say = (text: string) => node('say', 'text.concat', { texts: [text], separator: '' });
const PLAN = {
  id: 'raw',
  nodes: [{ kind: 'action', id: 'a', actionId: 'text.concat', props: { texts: ['x'], separator: '' } }],
};

/** Who or what started a run is on its row, whichever way it came in. */
describe('a run names who started it (e2e, real MCP client, isolated DB)', () => {
  let app: INestApplication;
  let db: Client;
  let baseUrl = '';
  let owner: Account;
  let person: Maker;
  let key: { token: string; starter: Maker };
  let agent: { token: string; starter: Maker };
  let team = '';

  const http = (): ReturnType<typeof request> => request(app.getHttpServer());
  const as = (bearer: string, r: request.Test, org?: string): request.Test =>
    (org ? r.set('X-Org-Id', org) : r).set('Authorization', `Bearer ${bearer}`);
  const tool = async (bearer: string, name: string, args: Record<string, unknown>): Promise<string> => {
    const answer = await callWithKey(baseUrl, bearer, name, args);
    expect([answer.isError, answer.content[0]?.text]).toEqual([undefined, expect.any(String)]);
    return answer.structuredContent!.run_id as string;
  };
  const deploy = async (doc: Record<string, unknown>, org = owner.personalOrg): Promise<string> =>
    (await as(owner.session, http().post('/api/deploy'), org).send({ workflow_json: doc }).expect(201)).body
      .workflow_id as string;
  const starters = async (where: string, value: string): Promise<(Maker | null)[]> =>
    (
      await db.query<{ [K in keyof Maker]: Maker[K] | null }>(
        `SELECT started_by_kind AS kind, started_by_id AS id, started_by_name AS name
           FROM runtime_runs WHERE ${where} = $1 ORDER BY started_at`,
        [value],
      )
    ).rows.map((by) => (Object.values(by).every((v) => v === null) ? null : (by as Maker)));
  const starterOfRun = async (runId: string): Promise<Maker | null | undefined> =>
    (await starters('run_id', runId))[0];
  const completed = async (workflowId: string): Promise<void> => {
    for (const until = Date.now() + 10_000; Date.now() < until; await sleep(25)) {
      const { rows } = await db.query(`SELECT status FROM runtime_runs WHERE workflow_id = $1`, [workflowId]);
      if (rows[0]?.status === 'completed') return;
    }
    throw new Error(`the run of ${workflowId} did not complete`);
  };
  const keyFor = async (org: string): Promise<{ token: string; starter: Maker }> => {
    const token = await insertApiKey(db, owner.id, org, { scopes: EVERYTHING, name: ' Nightly \u202eCI' });
    const { rows } = await db.query<{ id: string }>(`SELECT id FROM api_keys WHERE key_hash = $1`, [
      keyHash(token),
    ]);
    return { token, starter: { kind: 'api_key', id: rows[0]!.id, name: 'Nightly CI' } };
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = await createE2eDatabase(ADMIN_URL);
    process.env.PGBOSS_ENABLED = 'false';
    process.env.DBOS_ENABLED = 'false';
    process.env.MOCK_AUTH = 'false';
    process.env.LOCAL_AUTH_ENABLED = 'true';
    process.env.SECRET_KEY = SECRET_KEY;
    // Agent sign-in is on, and its tokens are for `/mcp` there: what `insertAgent` writes.
    process.env.PUBLIC_BASE_URL = 'http://127.0.0.1';
    db = new Client({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    owner = await insertAccount(db, 'owner', SECRET_KEY);
    person = { kind: 'person', id: owner.id, name: null };
    app = await bootDeletionApp([]);
    baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    const made = await as(owner.session, http().post('/api/orgs')).send({ name: 'Team' }).expect(201);
    team = made.body.id as string;
    key = await keyFor(owner.personalOrg);
    const connected = await insertAgent(db, owner.id, owner.personalOrg, {
      scopes: EVERYTHING,
      name: 'Cursor',
    });
    agent = { token: connected.token, starter: { kind: 'agent', id: connected.id, name: 'Cursor' } };
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db.end();
    process.env.DATABASE_URL = ADMIN_URL;
    delete process.env.PUBLIC_BASE_URL;
  }, 60_000);

  it('a person signed in, and a key of theirs, by a document and by a plan', async () => {
    for (const [bearer, starter] of [
      [owner.session, person],
      [key.token, key.starter],
    ] as const) {
      const fromIr = await as(bearer, http().post('/api/runs/from-ir'))
        .send({ workflow_ir: callable('from_ir', say('x')) })
        .expect(201);
      const plan = await as(bearer, http().post('/api/runs')).send({ plan: PLAN }).expect(201);
      expect(await starterOfRun(fromIr.body.run_id)).toEqual(starter);
      expect(await starterOfRun(plan.body.run_id)).toEqual(starter);
    }
  });

  it('a workflow called by a person, a key, an agent, and a key of a shared workspace', async () => {
    const mine = await deploy(callable('called_by', say('x')));
    const shared = await deploy(callable('called_by_team', say('x')), team);
    const ofTeam = await keyFor(team);
    for (const [bearer, id, starter] of [
      [owner.session, mine, person],
      [key.token, mine, key.starter],
      [ofTeam.token, shared, ofTeam.starter],
    ] as const) {
      const run = await as(bearer, http().post(`/api/workflows/${id}/invoke`))
        .send({})
        .expect(200);
      expect(await starterOfRun(run.body.run_id)).toEqual(starter);
    }
    expect(await starterOfRun(await tool(agent.token, 'called_by', {}))).toEqual(agent.starter);
  });

  it('a dry run by a key and by an agent', async () => {
    for (const { token, starter } of [key, agent]) {
      const runId = await tool(token, 'orchestr_test_workflow', { workflow_ir: callable('dry', say('x')) });
      expect(await starterOfRun(runId)).toEqual(starter);
    }
  });

  it('nobody, when a trigger did', async () => {
    const id = await deployAs(app, owner.session, owner.personalOrg, 'by webhook');
    await http().post(`/api/hooks/${id}/production`).send({ hello: 'there' }).expect(202);
    expect(await starters('workflow_id', id)).toEqual([null]);
  });

  /** A workflow of the owner's with a branch in review, and what a test of it with the latest run's payload ran with. */
  const inReview = async (
    name: string,
  ): Promise<{ id: string; review: string; tested: () => Promise<unknown[]> }> => {
    const id = await deployAs(app, owner.session, owner.personalOrg, name);
    const at = `/api/workflows/${id}`;
    await as(owner.session, http().post(`${at}/branches`))
      .send({ name: 'change' })
      .expect(201);
    const doc = webhookDoc(name) as { nodes: { parameters: Record<string, unknown> }[] };
    doc.nodes[1]!.parameters = { texts: ['changed'] };
    await as(owner.session, http().post(`${at}/commit`))
      .send({ workflow_json: doc, branch: 'change' })
      .expect(201);
    const review = (
      await as(key.token, http().post(`${at}/reviews`))
        .send({ source_branch: 'change', title: 'Change it' })
        .expect(201)
    ).body.id as string;
    const tested = async (): Promise<unknown[]> => {
      const { body } = await as(owner.session, http().post(`${at}/reviews/${review}/test`))
        .send({})
        .expect(201);
      const { rows } = await db.query<{ payload: unknown }>(
        `SELECT outputs -> 'trigger' AS payload FROM runtime_runs WHERE run_id = ANY($1)`,
        [[body.base.run_id, body.head.run_id]],
      );
      return rows.map((row) => row.payload);
    };
    return { id, review, tested };
  };

  it('whoever asked for a review’s test, on both of its sides', async () => {
    const { review, tested } = await inReview('reviewed');
    await tested();
    expect(await starters('review_id', review)).toEqual([person, person]);
  });

  it('so a review’s test takes the payload of a run a person or a trigger started, never of a key’s or an agent’s', async () => {
    const { id, tested } = await inReview('payloads');
    const ran = (bearer: string, who: string): request.Test =>
      as(bearer, http().post('/api/runs/from-ir'))
        .send({ workflow_ir: webhookDoc('payloads'), workflow_id: id, trigger_payload: { who } })
        .expect(201);
    const byAgent = (): Promise<string> =>
      tool(agent.token, 'orchestr_test_workflow', { workflow_id: id, trigger_payload: { who: 'agent' } });

    await ran(key.token, 'key');
    await byAgent();
    expect(await tested()).toEqual([{}, {}]);

    await ran(owner.session, 'person');
    await ran(key.token, 'key');
    await byAgent();
    expect(await tested()).toEqual([{ who: 'person' }, { who: 'person' }]);

    await db.query(
      `UPDATE runtime_runs SET started_by_kind = NULL, started_by_id = NULL, started_by_name = NULL,
              finished_at = now() + interval '1 minute'
        WHERE workflow_id = $1 AND outputs -> 'trigger' ->> 'who' = 'key'`,
      [id],
    );
    expect(await tested()).toEqual([{ who: 'key' }, { who: 'key' }]);
  });

  it('the caller’s, for a workflow called inside a called one', async () => {
    const inner = await deploy(callable('inner', say('deep')));
    const middle = await deploy(
      callable('middle', node('call', 'orchestr:call_workflow', { workflow_id: inner })),
    );
    const outer = callable('outer', node('call', 'orchestr:call_workflow', { workflow_id: middle }));
    const runId = await tool(agent.token, 'orchestr_test_workflow', { workflow_ir: outer });
    expect(await starterOfRun(runId)).toEqual(agent.starter);
    expect(await starters('workflow_id', middle)).toEqual([agent.starter]);
    expect(await starters('workflow_id', inner)).toEqual([agent.starter]);

    const hooked = webhookDoc('hooked') as { nodes: unknown[] };
    hooked.nodes[1] = node('shape', 'orchestr:call_workflow', { workflow_id: middle });
    const byWebhook = await deploy(hooked);
    await http().post(`/api/hooks/${byWebhook}/production`).send({}).expect(202);
    await completed(byWebhook);
    expect(await starters('workflow_id', inner)).toEqual([agent.starter, null]);
  });

  it('a refused run too, and whoever starts a run anew on its id takes its place', async () => {
    const refused = callable('refused', node('mystery', 'mystery'));
    const runId = randomUUID();
    await as(owner.session, http().post('/api/runs/from-ir'))
      .send({ workflow_ir: refused, run_id: runId })
      .expect(400);
    expect(await starterOfRun(runId)).toEqual(person);

    await app.get(RunsService).runFromIr(callable('good', say('x')) as never, {
      externalUserId: owner.id,
      activeOrgId: owner.personalOrg,
      runId,
      startedBy: agent.starter,
    });
    expect(await starters('run_id', runId)).toEqual([agent.starter]);
  });

  it('whoever starts anew, too, a run that was taken up and never began', async () => {
    const runId = randomUUID();
    const doc = callable('never_began', say('x'));
    await as(owner.session, http().post('/api/runs/from-ir'))
      .send({ workflow_ir: doc, run_id: runId })
      .expect(201);
    const scoped = `${owner.id}:${runId}`;
    await db.query(`DELETE FROM runtime_run_steps WHERE run_id = $1`, [scoped]);
    const rearmed = await rearmUnstarted(app.get(DataSource).manager, scoped, PLAN, {
      startedBy: agent.starter,
    });
    expect(rearmed).toBe(false);
    for (const { starter } of [agent, key]) {
      await db.query(`UPDATE runtime_runs SET status = 'error' WHERE id = $1`, [scoped]);
      const again = await rearmUnstarted(app.get(DataSource).manager, scoped, PLAN, { startedBy: starter });
      expect([again, await starterOfRun(runId)]).toEqual([true, starter]);
    }
  });
});
