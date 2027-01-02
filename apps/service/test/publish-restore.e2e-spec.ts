import { randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage } from '@nestjs/throttler';
import { Client } from 'pg';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { listenOnLoopback } from './support/listen';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

/** Minimal built-in-engine IR document (a lone action) — versionable + runnable. */
function irDoc(marker: string): Record<string, unknown> {
  return {
    version: '1.0',
    name: 'publish target',
    description: marker,
    nodes: [
      {
        id: 'step',
        name: 'Step',
        node_type: 'text.concat',
        type_version: 1,
        parameters: { texts: [marker], separator: '' },
        position: { x: 0, y: 0 },
        metadata: {},
      },
    ],
    edges: [],
    settings: { execution_order: 'v1', extra: {} },
    metadata: {},
  };
}

/** Save ≠ Live: publish/restore decouple the live pointer from commits. */
describe('publish / restore (e2e, isolated DB, mock auth)', () => {
  let app: INestApplication;
  let db: Client;

  beforeAll(async () => {
    const e2eUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: e2eUrl });
    await db.connect();

    process.env.DATABASE_URL = e2eUrl;
    process.env.PGBOSS_ENABLED = 'false';
    process.env.THROTTLE_LIMIT = '10000';
    process.env.MOCK_AUTH = 'true';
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
  }, 30_000);

  afterAll(async () => {
    await app.close();
    await db.end();
    process.env.DATABASE_URL = ADMIN_URL;
    process.env.MOCK_AUTH = 'false';
  });

  const http = (): ReturnType<typeof request> => request(app.getHttpServer());

  /** Deploy a fresh orchestr workflow (create publishes v1) and return its id. */
  async function newWorkflow(): Promise<string> {
    const res = await http()
      .post('/api/deploy')
      .send({ workflow_json: irDoc('v1') })
      .expect(201);
    return res.body.workflow_id as string;
  }

  async function commit(wfId: string, marker: string): Promise<void> {
    await http()
      .post(`/api/workflows/${wfId}/commit`)
      .send({ workflow_ir: irDoc(marker), commit_message: marker })
      .expect(201);
  }

  async function state(wfId: string): Promise<{ live: number | null; latest: number; versions: number }> {
    const res = await http().get(`/api/workflows/${wfId}`).expect(200);
    return {
      live: res.body.live_version,
      latest: res.body.latest_version,
      versions: res.body.version_count,
    };
  }

  it('create publishes v1 — live and latest agree on a newborn workflow', async () => {
    const wfId = await newWorkflow();
    expect(await state(wfId)).toEqual({ live: 1, latest: 1, versions: 1 });
  });

  it('Save ≠ Live: commits advance latest (head) but never the live pointer', async () => {
    const wfId = await newWorkflow();
    await commit(wfId, 'v2');
    await commit(wfId, 'v3');
    // Head moved to v3; live is still the published v1.
    expect(await state(wfId)).toEqual({ live: 1, latest: 3, versions: 3 });
  });

  it('publish defaults to head, returns the now-live version, and is idempotent (no duplicate events)', async () => {
    const wfId = await newWorkflow();
    await commit(wfId, 'v2');
    await commit(wfId, 'v3');

    // Default publish → the head (v3).
    const pub = await http().post(`/api/workflows/${wfId}/publish`).send({}).expect(201);
    expect(pub.body).toEqual({
      status: 'published',
      workflow_id: wfId,
      live_version: 3,
      switched_off: false,
      warnings: [],
      triggers: [],
    });
    expect(await state(wfId)).toMatchObject({ live: 3, latest: 3 });

    // One published event so far.
    const countPublished = async (): Promise<number> => {
      const r = await db.query(
        `SELECT count(*)::int AS n FROM domain_events WHERE subject_id = $1 AND type = 'workflow.published'`,
        [wfId],
      );
      return r.rows[0].n as number;
    };
    expect(await countPublished()).toBe(1);

    // Idempotent: re-publishing the already-live version emits no new event — the pointer didn't move.
    const again = await http().post(`/api/workflows/${wfId}/publish`).send({}).expect(201);
    expect(again.body.live_version).toBe(3);
    expect(await countPublished()).toBe(1);
  });

  it('publish accepts an explicit version_number (roll live back to an older version)', async () => {
    const wfId = await newWorkflow();
    await commit(wfId, 'v2');
    await http().post(`/api/workflows/${wfId}/publish`).send({}).expect(201); // live = 2

    const pub = await http().post(`/api/workflows/${wfId}/publish`).send({ version_number: 1 }).expect(201);
    expect(pub.body.live_version).toBe(1);
    expect(await state(wfId)).toMatchObject({ live: 1, latest: 2 });
  });

  it('publish 404s on a version that does not exist', async () => {
    const wfId = await newWorkflow();
    await http().post(`/api/workflows/${wfId}/publish`).send({ version_number: 99 }).expect(404);
  });

  it('restore is an INSTANT pointer move — it makes an older version live WITHOUT creating a version', async () => {
    const wfId = await newWorkflow();
    await commit(wfId, 'v2');
    await commit(wfId, 'v3');
    await http().post(`/api/workflows/${wfId}/publish`).send({}).expect(201); // live = 3
    const before = await state(wfId);
    expect(before).toMatchObject({ live: 3, latest: 3, versions: 3 });

    const res = await http().post(`/api/workflows/${wfId}/restore`).send({ version_number: 1 }).expect(201);
    expect(res.body).toEqual({
      status: 'restored',
      workflow_id: wfId,
      live_version: 1,
      switched_off: false,
      warnings: [],
      triggers: [],
    });

    // Live rolled back to v1; head + version count untouched (no new version).
    expect(await state(wfId)).toEqual({ live: 1, latest: 3, versions: 3 });

    const evt = await db.query(
      `SELECT count(*)::int AS n FROM domain_events WHERE subject_id = $1 AND type = 'workflow.restored'`,
      [wfId],
    );
    expect(evt.rows[0].n).toBe(1);
  });

  it('restore requires a version_number (400)', async () => {
    const wfId = await newWorkflow();
    await http().post(`/api/workflows/${wfId}/restore`).send({}).expect(400);
    await http().post(`/api/workflows/${wfId}/restore`).send({ version_number: 0 }).expect(400);
  });

  it("a version that doesn't compile is refused by publish, restore and promote alike, naming its steps and moving no pointer, while a rollback to it still lands", async () => {
    // Saved before the author gate asked this: only its stored document can hold it now.
    const wfId = await newWorkflow();
    await commit(wfId, 'v2');
    const back = { source_node_id: 'step', source_port: 0, target_node_id: 'step', target_port: 0 };
    await db.query(
      `UPDATE workflow_versions
          SET workflow_ir = jsonb_set(workflow_ir::jsonb, '{edges}', $2::jsonb)::json
        WHERE workflow_id = $1 AND version_number = 2`,
      [wfId, JSON.stringify([{ id: 'back', ...back, port_type: 'main' }])],
    );
    const v2 = await db.query<{ id: string }>(
      `SELECT id FROM workflow_versions WHERE workflow_id = $1 AND version_number = 2`,
      [wfId],
    );
    const pointers = async (): Promise<unknown[]> =>
      (
        await db.query(
          `SELECT environment, version_id, updated_at FROM workflow_env_pointers WHERE workflow_id = $1 ORDER BY environment`,
          [wfId],
        )
      ).rows;
    const before = await pointers();
    const doors = [
      ['publish', {}],
      ['publish', { version_number: 2 }],
      ['restore', { version_number: 2 }],
      ['promote', { environment: 'production', version_id: v2.rows[0]!.id }],
      ['promote', { environment: 'staging', version_id: v2.rows[0]!.id }],
    ] as const;
    for (const [door, body] of doors) {
      const refused = await http().post(`/api/workflows/${wfId}/${door}`).send(body).expect(422);
      expect(refused.body).toMatchObject({
        detail: expect.stringMatching(/^Version 2 can't run: These steps form a cycle: "Step" → "Step"\./),
        code: 'invalid_workflow_structure',
        node_id: 'step',
      });
    }
    expect(await pointers()).toEqual(before);
    expect(await state(wfId)).toMatchObject({ live: 1, latest: 2 });

    await commit(wfId, 'v3');
    await http().post(`/api/workflows/${wfId}/versions/2/rollback`).send({}).expect(201);
    expect(await state(wfId)).toMatchObject({ live: 1, latest: 4 });
  });

  describe('a step called trigger, a name the run fills in itself', () => {
    const TAKEN = `"Step" can't run, because its id, "trigger", is the name every run keeps the trigger's data under.`;
    const warned = [
      { code: 'reserved_node_id', node_id: 'trigger', message: expect.stringContaining(TAKEN) },
    ];

    /** The step called trigger after the workflow's start, or on the error output of a step between them. */
    function withStepCalledTrigger(seldom: boolean): Record<string, unknown> {
      const ir = irDoc('taken');
      const [step] = ir.nodes as Record<string, unknown>[];
      const edge = (source: string, target: string, port_type = 'main') => ({
        id: `${source}-${target}`,
        source_node_id: source,
        source_port: 0,
        target_node_id: target,
        target_port: 0,
        port_type,
      });
      return {
        ...ir,
        nodes: [
          { ...step, id: 'start', name: 'Start', node_type: 'orchestr:trigger', parameters: {} },
          { ...step, id: 'trigger' },
          ...(seldom ? [{ ...step, id: 'before', name: 'Before' }] : []),
        ],
        edges: seldom
          ? [edge('start', 'before'), edge('before', 'trigger', 'error')]
          : [edge('start', 'trigger')],
      };
    }

    async function saved(seldom: boolean): Promise<{ wfId: string; versionId: string }> {
      const wfId = await newWorkflow();
      const res = await http()
        .post(`/api/workflows/${wfId}/commit`)
        .send({ workflow_ir: withStepCalledTrigger(seldom), commit_message: 'taken' })
        .expect(201);
      expect(res.body.warnings).toMatchObject(warned);
      return { wfId, versionId: res.body.id as string };
    }

    const doorsOf = (versionId: string) =>
      [
        ['publish', {}],
        ['restore', { version_number: 2 }],
        ['promote', { environment: 'production', version_id: versionId }],
        ['promote', { environment: 'staging', version_id: versionId }],
      ] as const;

    it('a version every live run of which fails at its step called trigger is refused by publish, restore and promote alike, and a run of it fails there', async () => {
      const { wfId, versionId } = await saved(false);
      for (const [door, body] of doorsOf(versionId)) {
        const refused = await http().post(`/api/workflows/${wfId}/${door}`).send(body).expect(422);
        expect(refused.body).toMatchObject({
          detail: expect.stringContaining(`Version 2 can't run: ${TAKEN}`),
          code: 'reserved_node_id',
          node_id: 'trigger',
        });
      }
      expect(await state(wfId)).toMatchObject({ live: 1, latest: 2 });

      const run = await http()
        .post('/api/runs/from-ir')
        .send({ workflow_ir: withStepCalledTrigger(false), trigger_payload: {} })
        .expect(422);
      expect(run.body.detail).toContain(TAKEN.replace('"Step"', '"trigger"'));
    });

    it('one that reaches the step only sometimes goes live by publish, restore and promote alike, each with the warning', async () => {
      const { wfId, versionId } = await saved(true);
      for (const [door, body] of doorsOf(versionId)) {
        const done = await http().post(`/api/workflows/${wfId}/${door}`).send(body).expect(201);
        expect(done.body.warnings).toMatchObject(warned);
      }
      expect(await state(wfId)).toMatchObject({ live: 2 });
    });
  });

  describe('an error output that does otherwise than drawn', () => {
    const step = (
      id: string,
      text = id,
      node_type = 'text.concat',
      parameters: object = { texts: [text] },
    ) => ({
      ...(irDoc('x').nodes as object[])[0],
      id,
      name: id,
      node_type,
      parameters,
    });
    const wire = (path: string) => {
      const [source, target] = path.split(/[>!]/);
      return {
        id: path,
        source_node_id: source,
        source_port: 0,
        target_node_id: target,
        target_port: 0,
        port_type: path.includes('!') ? 'error' : 'main',
      };
    };
    const start = step('start', '', 'orchestr:trigger', {});
    const loop = step('loop', '', 'orchestr:loop', { items: '["a"]' });
    const approve = step('approve', '', 'orchestr:wait_for_event', { topic: 'approval' });

    it.each([
      [
        'ends the run',
        [step('pay'), step('send'), step('fix'), loop],
        'start>pay pay>send pay!fix fix>loop loop>send',
        'error_outputs_end_the_run',
        'When "pay" fails and its error output has handled it, the run ends there',
      ],
      [
        'is not followed',
        [step('pay'), step('send'), step('alert'), loop],
        'start>pay start>loop loop>send pay!alert send!alert',
        'error_wire_not_followed',
        '"alert" doesn\'t run when "pay" fails',
      ],
      [
        'leads to a step that fails too',
        [step('pay'), step('fix'), step('ship', '{{pay.result}}')],
        'start>pay pay>ship pay!fix fix>ship',
        'reads_failed_step',
        'If "pay" fails, "ship" fails too.',
      ],
      [
        'makes a step wait',
        [step('get'), step('log'), approve, step('pay'), step('alert')],
        'start>get get>log start>approve approve>pay pay!alert alert>log',
        'waits_when_nothing_fails',
        '"log" waits for "alert", which comes after "approve", also when nothing fails.',
      ],
    ])(
      'is told of by publish, restore and promote alike, and the version goes live, where it %s',
      async (_, nodes, edges, code, message) => {
        const wfId = await newWorkflow();
        const workflow_ir = {
          ...irDoc('drawn'),
          nodes: [start, ...nodes],
          edges: edges.split(' ').map(wire),
        };
        const saved = await http()
          .post(`/api/workflows/${wfId}/commit`)
          .send({ workflow_ir, commit_message: 'drawn' })
          .expect(201);
        const told = expect.arrayContaining([
          expect.objectContaining({ code, message: expect.stringContaining(message) }),
        ]);
        expect(saved.body.warnings).toEqual(told);
        const versionId = saved.body.id as string;
        for (const [door, body] of [
          ['publish', {}],
          ['restore', { version_number: 2 }],
          ['promote', { environment: 'production', version_id: versionId }],
          ['promote', { environment: 'staging', version_id: versionId }],
        ] as const) {
          await http().post(`/api/workflows/${wfId}/publish`).send({ version_number: 1 }).expect(201);
          const done = await http().post(`/api/workflows/${wfId}/${door}`).send(body).expect(201);
          expect([door, done.body.warnings]).toEqual([door, saved.body.warnings]);
        }
        expect(await state(wfId)).toMatchObject({ live: 1, latest: 2 });
        await http().post(`/api/workflows/${wfId}/publish`).send({}).expect(201);
        expect(await state(wfId)).toMatchObject({ live: 2 });
      },
    );
  });

  it('authz: a nonexistent id and one you cannot reach answer the same 404', async () => {
    await http().post(`/api/workflows/${randomUUID()}/publish`).send({}).expect(404);
    await http().post(`/api/workflows/not-a-uuid/publish`).send({}).expect(404);

    // Foreign workflow (another user, org-less) — the policy denies it.
    const foreignUser = randomUUID();
    const foreignWf = randomUUID();
    await db.query(
      `INSERT INTO users (id, email, name, created_at, updated_at)
       VALUES ($1, 'foreigner@e2e.local', 'Foreigner', now(), now())`,
      [foreignUser],
    );
    await db.query(
      `INSERT INTO workflows (id, name, source, user_id, created_at, updated_at)
       VALUES ($1, 'theirs', 'generated', $2, now(), now())`,
      [foreignWf, foreignUser],
    );
    await http().post(`/api/workflows/${foreignWf}/publish`).send({}).expect(404);
    await http().post(`/api/workflows/${foreignWf}/restore`).send({ version_number: 1 }).expect(404);
  });
});
