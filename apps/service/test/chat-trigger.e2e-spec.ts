import { randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage } from '@nestjs/throttler';
import { Client } from 'pg';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { TriggerReconcilerService } from '../src/triggers/canvas/trigger-reconciler.service';
import { sessionFor } from './support/accounts';
import { insertApiKey } from './support/api-keys';
import { listenOnLoopback } from './support/listen';
import { insertPersonalOrgs } from './support/personal-org';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

/** An `orchestr:chat` node → step → sink; the sink is the unique terminal leaf, so its output is the reply. */
function chatDoc(): Record<string, unknown> {
  return {
    version: '1.0',
    name: 'canvas chat target',
    description: '',
    nodes: [
      {
        id: 'chat',
        name: 'On chat message',
        node_type: 'orchestr:chat',
        type_version: 1,
        parameters: { greeting: 'Hi there' },
        position: { x: 0, y: 0 },
        metadata: {},
      },
      {
        id: 'step',
        name: 'Wrap',
        node_type: 'text.concat',
        type_version: 1,
        parameters: { texts: ['[', '{{trigger.chatInput}}', ']'], separator: '' },
        position: { x: 300, y: 0 },
        metadata: {},
      },
      {
        id: 'sink',
        name: 'Reply',
        node_type: 'text.concat',
        type_version: 1,
        parameters: { texts: ['reply=', '{{step}}'], separator: '' },
        position: { x: 600, y: 0 },
        metadata: {},
      },
    ],
    edges: [
      {
        id: 'e-chat-step',
        source_node_id: 'chat',
        source_port: 0,
        target_node_id: 'step',
        target_port: 0,
        port_type: 'main',
      },
      {
        id: 'e-step-sink',
        source_node_id: 'step',
        source_port: 0,
        target_node_id: 'sink',
        target_port: 0,
        port_type: 'main',
      },
    ],
    settings: { execution_order: 'v1', extra: {} },
    metadata: {},
  };
}

/** A webhook-only workflow — has NO orchestr:chat node, so the chat intake must 404. */
function webhookDoc(): Record<string, unknown> {
  return {
    version: '1.0',
    name: 'canvas webhook only',
    description: '',
    nodes: [
      {
        id: 'trigger',
        name: 'When a request arrives',
        node_type: 'orchestr:webhook',
        type_version: 1,
        parameters: {},
        position: { x: 0, y: 0 },
        metadata: {},
      },
      {
        id: 'announce',
        name: 'Announce',
        node_type: 'text.concat',
        type_version: 1,
        parameters: { texts: ['ok'], separator: '' },
        position: { x: 300, y: 0 },
        metadata: {},
      },
    ],
    edges: [
      {
        id: 'e-trigger-announce',
        source_node_id: 'trigger',
        source_port: 0,
        target_node_id: 'announce',
        target_port: 0,
        port_type: 'main',
      },
    ],
    settings: { execution_order: 'v1', extra: {} },
    metadata: {},
  };
}

const SECRET_KEY = 'an-e2e-secret-key-for-chat-owners';

const COULD_NOT_ANSWER = "This workflow couldn't answer. Its owner can see why in its runs.";

/** The synchronous chat-intake model: activate, then reply with the terminal output. */
describe('canvas-node chat trigger — activation + synchronous intake (e2e, isolated DB)', () => {
  let app: INestApplication;
  let db: Client;

  const userA = randomUUID();
  const keyA = 'ork_e2e_chattrig_aaaaaaaaaaaaaaaaaaaaa';

  const orgId = randomUUID();
  let wfId = '';
  let v1Id = '';
  let webhookWfId = '';

  const asA = (r: request.Test): request.Test => r.set('Authorization', `Bearer ${keyA}`);
  const http = (): ReturnType<typeof request> => request(app.getHttpServer());

  beforeAll(async () => {
    const e2eUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: e2eUrl });
    await db.connect();

    await db.query(
      `INSERT INTO users (id, email, name, created_at, updated_at)
       VALUES ($1, 'owner-chat@e2e.local', 'Owner Chat', now(), now())`,
      [userA],
    );
    await insertPersonalOrgs(db, { id: orgId, userId: userA, name: 'Owner Chat' });

    process.env.DATABASE_URL = e2eUrl;
    process.env.PGBOSS_ENABLED = 'false';
    // The chat intake awaits the run, so it needs the direct interpreter path (DBOS OFF).
    process.env.DBOS_ENABLED = 'false';
    process.env.THROTTLE_LIMIT = '10000';
    process.env.MOCK_AUTH = 'false';
    process.env.LOCAL_AUTH_ENABLED = 'true';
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

    await insertApiKey(db, userA, orgId, { key: keyA });
  }, 30_000);

  afterAll(async () => {
    await app.close();
    await db.end();
    process.env.DATABASE_URL = ADMIN_URL;
  });

  it('deploy publishes the chat-trigger version to production', async () => {
    const deployed = await asA(
      http().post('/api/deploy').set('X-Org-Id', orgId).send({ workflow_json: chatDoc() }),
    ).expect(201);
    wfId = deployed.body.workflow_id as string;

    const versions = await asA(http().get(`/api/workflows/${wfId}/versions`).set('X-Org-Id', orgId)).expect(
      200,
    );
    v1Id = (versions.body.versions as Array<{ id: string; version_number: number }>).find(
      (v) => v.version_number === 1,
    )!.id;

    const rows = await db.query(
      `SELECT environment, version_id FROM workflow_env_pointers WHERE workflow_id = $1`,
      [wfId],
    );
    expect(rows.rows).toEqual([{ environment: 'production', version_id: v1Id }]);
  });

  it('the reconciler activates the chat trigger for production (a distinct `chat` activation)', async () => {
    await app.get(TriggerReconcilerService).reconcile(wfId);

    const rows = await db.query(
      `SELECT a.kind, a.trigger_type, a.trigger_node_id, a.version_id, a.paused, e.name AS env
         FROM runtime_trigger_activations a
         JOIN environments e ON e.id = a.environment_id
        WHERE a.workflow_id = $1`,
      [wfId],
    );
    expect(rows.rows).toEqual([
      {
        kind: 'chat',
        trigger_type: 'orchestr:chat',
        trigger_node_id: 'chat',
        version_id: v1Id,
        paused: false,
        env: 'production',
      },
    ]);
  });

  it('POST /api/chat/<wf>/production runs synchronously and returns the terminal-node output as the reply', async () => {
    const res = await http().post(`/api/chat/${wfId}/production`).send({ chatInput: 'hello' }).expect(200);
    // reply == the unique terminal leaf (`sink`) output.
    expect(res.body.reply).toBe('reply=[hello]');
    // Only these three: no step's own output reaches a visitor.
    expect(Object.keys(res.body as object).sort()).toEqual(['reply', 'run_id', 'session_id']);
    expect(typeof res.body.run_id).toBe('string');
    // session_id is minted (a uuid) when the client supplies none.
    expect(res.body.session_id).toMatch(/^[0-9a-f-]{36}$/i);
  });

  it('echoes the client-supplied session_id verbatim', async () => {
    const res = await http()
      .post(`/api/chat/${wfId}/production`)
      .send({ chatInput: 'again', sessionId: 'sess-abc-123' })
      .expect(200);
    expect(res.body.session_id).toBe('sess-abc-123');
    expect(res.body.reply).toBe('reply=[again]');
  });

  /** What a visitor is told of a run that failed, and the reason its owner reads on that run. */
  const failedChat = async (
    workflowId: string,
  ): Promise<{ status: string; error?: string | null; steps: Array<{ error: string | null }> }> => {
    const res = await http()
      .post(`/api/chat/${workflowId}/production`)
      .send({ chatInput: 'hello' })
      .expect(422);
    const { run_id: runId } = res.body as { run_id: string };
    expect(res.body).toEqual({ run_id: runId, detail: COULD_NOT_ANSWER });

    await http().get(`/api/runs/${runId}`).expect(401);
    const session = await sessionFor(db, userA, SECRET_KEY);
    const run = await http()
      .get(`/api/runs/${runId}`)
      .set('Authorization', `Bearer ${session}`)
      .set('X-Org-Id', orgId)
      .expect(200);
    return run.body as Awaited<ReturnType<typeof failedChat>>;
  };

  it('a run that fails tells its visitor one fixed sentence and the run id, and its owner the reason', async () => {
    const doc = chatDoc();
    const nodes = doc.nodes as Array<Record<string, unknown>>;
    nodes[2] = {
      ...nodes[2],
      node_type: 'orchestr:code',
      parameters: { code: 'throw new Error("no card for " + steps.step)' },
    };
    const deployed = await asA(
      http().post('/api/deploy').set('X-Org-Id', orgId).send({ workflow_json: doc }),
    ).expect(201);

    const run = await failedChat(deployed.body.workflow_id as string);
    expect(run.status).toBe('error');
    expect(run.error).toContain('no card for [hello]');
  });

  it('a last step that fails and is set to Continue tells its visitor no more, and its run stays completed', async () => {
    const doc = chatDoc();
    const nodes = doc.nodes as Array<Record<string, unknown>>;
    nodes[2] = {
      ...nodes[2],
      node_type: 'orchestr:code',
      parameters: { code: 'throw new Error("no card for " + steps.step)', onError: 'continue' },
    };
    const deployed = await asA(
      http().post('/api/deploy').set('X-Org-Id', orgId).send({ workflow_json: doc }),
    ).expect(201);

    const run = await failedChat(deployed.body.workflow_id as string);
    expect(run.status).toBe('completed');
    expect(run.error ?? null).toBeNull();
    expect(run.steps.at(-1)?.error).toContain('no card for [hello]');
  });

  const risky = {
    node_type: 'orchestr:code',
    parameters: { code: 'throw new Error("no card for Ann")', onError: 'continue' },
  };
  /** `doc` with its second node failing past Continue, and its third handing that on. */
  const handingOn = (doc: Record<string, unknown>): Record<string, unknown> => {
    const nodes = doc.nodes as Array<Record<string, unknown>>;
    nodes[1] = { ...nodes[1], ...risky };
    nodes[2] = {
      ...nodes[2],
      node_type: 'orchestr:code',
      parameters: { code: 'return { result: steps.step, kept: "yes" }' },
    };
    return doc;
  };
  const deploy = async (doc: Record<string, unknown>): Promise<string> =>
    (await asA(http().post('/api/deploy').set('X-Org-Id', orgId).send({ workflow_json: doc })).expect(201))
      .body.workflow_id as string;
  const answerOf = async (workflowId: string): Promise<Record<string, unknown>> =>
    (await http().post(`/api/chat/${workflowId}/production`).send({ chatInput: 'hello' }).expect(200))
      .body as Record<string, unknown>;

  it('a failure set to Continue that a reply hands on says only that it failed, a called workflow’s too', async () => {
    const told = { result: { __errored: true }, kept: 'yes' };
    expect((await answerOf(await deploy(handingOn(chatDoc())))).reply).toEqual(told);

    const tool = handingOn(chatDoc());
    (tool.nodes as Array<Record<string, unknown>>)[0] = {
      ...(tool.nodes as Array<Record<string, unknown>>)[0],
      node_type: 'orchestr:tool_trigger',
      parameters: { tool_name: 'hands_on', description: 'Hands on what failed', inputs: [] },
    };
    const calling = chatDoc();
    (calling.nodes as Array<Record<string, unknown>>)[2] = {
      ...(calling.nodes as Array<Record<string, unknown>>)[2],
      node_type: 'orchestr:call_workflow',
      parameters: { workflow_id: await deploy(tool), input: {} },
    };
    expect((await answerOf(await deploy(calling))).reply).toEqual(told);
  });

  it('a chat whose last step did not run answers with a reply of null, not without one', async () => {
    const doc = chatDoc();
    const nodes = doc.nodes as Array<Record<string, unknown>>;
    nodes[1] = {
      ...nodes[1],
      node_type: 'orchestr:if',
      parameters: { left: '{{trigger.chatInput}}', op: 'eq', right: 'something else' },
    };
    const body = await answerOf(await deploy(doc));
    expect(body).toEqual({ run_id: body.run_id, session_id: body.session_id, reply: null });
  });

  it('a live version that can’t run says no more to its visitor, and is a failed run its owner reads', async () => {
    const deployed = await asA(
      http().post('/api/deploy').set('X-Org-Id', orgId).send({ workflow_json: chatDoc() }),
    ).expect(201);
    const id = deployed.body.workflow_id as string;
    // As an upgrade leaves a version that was valid when it went live: here it calls itself.
    const { rows } = await db.query<{ id: string; workflow_ir: { nodes: Array<Record<string, unknown>> } }>(
      `SELECT id, workflow_ir FROM workflow_versions WHERE workflow_id = $1`,
      [id],
    );
    const ir = rows[0]!.workflow_ir;
    ir.nodes[2] = {
      ...ir.nodes[2],
      node_type: 'orchestr:call_workflow',
      parameters: { workflow_id: id, input: {} },
    };
    await db.query(`UPDATE workflow_versions SET workflow_ir = $2 WHERE id = $1`, [
      rows[0]!.id,
      JSON.stringify(ir),
    ]);

    const run = await failedChat(id);
    expect(run.status).toBe('error');
    expect(run.error).toMatch(/^Workflow can't run: /);
  });

  it('a chat POST to an env with no live version is refused (Save ≠ Live gating)', async () => {
    await http().post(`/api/chat/${wfId}/staging`).send({ chatInput: 'nope' }).expect(404);
  });

  it('a malformed body (missing chatInput) is a 400', async () => {
    await http().post(`/api/chat/${wfId}/production`).send({ notChat: 'x' }).expect(400);
  });

  it('a workflow with no orchestr:chat node 404s on the chat intake', async () => {
    const deployed = await asA(
      http().post('/api/deploy').set('X-Org-Id', orgId).send({ workflow_json: webhookDoc() }),
    ).expect(201);
    webhookWfId = deployed.body.workflow_id as string;
    await http().post(`/api/chat/${webhookWfId}/production`).send({ chatInput: 'hi' }).expect(404);
  });

  it('moving the env pointer off deletes the chat activation (derived state, invariant #11)', async () => {
    await db.query(`DELETE FROM workflow_env_pointers WHERE workflow_id = $1`, [wfId]);
    await app.get(TriggerReconcilerService).reconcile(wfId);
    const rows = await db.query(
      `SELECT count(*)::int AS n FROM runtime_trigger_activations WHERE workflow_id = $1`,
      [wfId],
    );
    expect(rows.rows[0].n).toBe(0);
  });

  /** {@link chatDoc} with a loop of two rounds after its trigger, whose rounds run `body` one after another. */
  const loopingChat = (name: string, body: Array<Record<string, unknown>>): Record<string, unknown> => {
    const { nodes, edges, ...doc } = chatDoc() as Record<string, unknown> & {
      nodes: Array<Record<string, unknown>>;
      edges: Array<Record<string, unknown>>;
    };
    const [chat, step] = nodes;
    const loop = {
      ...step,
      id: 'loop',
      name: 'Twice',
      node_type: 'orchestr:loop',
      parameters: {
        mode: 'while',
        condition: { left: '{{loopRound}}', op: 'lt', right: 1 },
        max_iterations: 5,
      },
    };
    const chain = [chat!, loop, ...body.map((own) => ({ ...step, ...own }))];
    return {
      ...doc,
      name,
      nodes: chain,
      edges: chain.slice(1).map((target, i) => ({
        ...edges[0],
        id: `e-${i}`,
        source_node_id: chain[i]!.id,
        target_node_id: target.id,
      })),
    };
  };
  const replyOf = async (doc: Record<string, unknown>): Promise<unknown> =>
    (await answerOf(await deploy(doc))).reply;

  it('a chat workflow that ends in a loop is saved with a warning, on its first save and a later one', async () => {
    const save = (path: string, body: object) =>
      asA(http().post(path).set('X-Org-Id', orgId).send(body)).expect(201);
    const doc = loopingChat('chat saved with a loop', [{ id: 'step' }]);
    const warning = expect.objectContaining({
      code: 'chat_ends_in_loop',
      node_id: 'loop',
      node_name: 'Twice',
    });
    const deployed = await save('/api/deploy', { workflow_json: doc });
    expect(deployed.body.warnings).toEqual([warning]);

    const { workflow_id } = deployed.body as { workflow_id: string };
    const { rows } = await db.query<{ id: string }>(
      `SELECT id FROM workflow_versions WHERE workflow_id = $1`,
      [workflow_id],
    );
    const saved = await save(`/api/workflows/${workflow_id}/commit`, {
      workflow_json: loopingChat('chat saved with a loop', [{ id: 'step', name: 'Renamed' }]),
      base_version_id: rows[0]!.id,
    });
    expect(saved.body.warnings).toEqual([warning]);
  });

  it('a chat with two last steps side by side is saved with a warning that names both', async () => {
    const { nodes, edges, ...doc } = chatDoc() as Record<string, unknown> & {
      nodes: Array<Record<string, unknown>>;
      edges: Array<Record<string, unknown>>;
    };
    const [chat, step] = nodes;
    const last = ['Save order', 'Write reply'].map((name, i) => ({ ...step, id: `last-${i}`, name }));
    const twoLast = {
      ...doc,
      name: 'chat with two last steps',
      nodes: [chat, ...last],
      edges: last.map(({ id }) => ({ ...edges[0], id, source_node_id: chat!.id, target_node_id: id })),
    };
    const deployed = await asA(
      http().post('/api/deploy').set('X-Org-Id', orgId).send({ workflow_json: twoLast }),
    ).expect(201);
    expect(deployed.body.warnings).toEqual([
      expect.objectContaining({
        code: 'two_last_steps',
        message: expect.stringContaining('"Save order" and "Write reply"'),
      }),
    ]);
  });

  it('a chat workflow that ends in a loop replies with the list of its rounds', async () => {
    expect(await replyOf(loopingChat('chat that loops', [{ id: 'step' }]))).toEqual([
      { step: '[hello]' },
      { step: '[hello]' },
    ]);
  });

  it('a round tells a visitor neither what its steps in between returned nor why its last step failed', async () => {
    const failsOnce = {
      id: 'say',
      name: 'Say',
      node_type: 'orchestr:code',
      parameters: {
        code: 'if (steps.loopRound === 0) throw new Error("no card for " + steps.look); return "sent";',
        onError: 'continue',
      },
    };
    expect(
      await replyOf(loopingChat('chat that looks up', [{ id: 'look', name: 'Look' }, failsOnce])),
    ).toEqual([{ say: { __errored: true } }, { say: 'sent' }]);
  });
});
