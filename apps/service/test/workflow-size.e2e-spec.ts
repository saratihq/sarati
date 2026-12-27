import { createHash, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage } from '@nestjs/throttler';
import { Client as PgClient } from 'pg';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { ir, irEdge, irNode } from './support/golden-docs';
import { listenOnLoopback } from './support/listen';
import { insertPersonalOrgs } from './support/personal-org';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

type Doc = ReturnType<typeof ir>;
type Step = ReturnType<typeof irNode>;

const TOO_MANY_STEPS =
  'This workflow has 1,001 steps, and the most is 1,000. Move part of it into a workflow of its own and call that.';
const TOO_MANY_CONNECTIONS =
  'This workflow has 5,001 connections, and the most is 5,000. Move part of it into a workflow of its own and call that.';
const TOO_MANY_CASES =
  'The Switch "route" has 201 cases, and the most is 200. Put the rest into a second Switch on its default output.';

const NAME_TOO_LONG = `The step "${'N'.repeat(79)}…" has a name of 201 characters, and the most is 200. Shorten it.`;
const KEYS_TOO_LONG = `In the step "say", the keys that lead to a value come to 1,001 characters, and the most is 1,000: "parameters.${'k'.repeat(68)}…". Use shorter ones.`;
const NO_PARAMETERS = 'The step "say" has no "parameters". Add its settings there, or {} if it has none.';

const PLAN_TOO_LARGE =
  'This workflow is too large to run: its steps and the error paths they share come to more than 10,000 steps. Let fewer steps share a long error path, or split the workflow.';

const TRIGGER = irNode('trigger', 'orchestr:trigger', {});
const step = (id: string, text = id): Step => irNode(id, 'text.concat', { texts: [text], separator: '' });

/** A trigger and a row of steps, `count` in all, each in a place of its own. */
const row = (count: number, prefix = 's'): Doc => {
  const nodes = [TRIGGER, ...Array.from({ length: count - 1 }, (_, i) => step(`${prefix}${i}`))];
  return ir(
    nodes.map((node, i) => ({ ...node, position: { x: 300 * i, y: 0 } })),
    nodes.slice(1).map((node, i) => irEdge(nodes[i]!.id, node.id)),
  );
};
const wide = (connections: number): Doc => {
  const doc = row(200);
  const ids = (doc.nodes as Step[]).map((node) => node.id);
  const edges = ids.flatMap((from, i) => ids.slice(i + 1).map((to) => irEdge(from, to)));
  return { ...doc, edges: edges.slice(0, connections) };
};
const switchOf = (cases: number, after = 'done'): Doc => {
  const list = Array.from({ length: cases }, (_, i) => ({ left: `${i}`, op: 'eq', right: 'x' }));
  return ir(
    [TRIGGER, irNode('route', 'orchestr:switch', { cases: list }), step(after)],
    [irEdge('trigger', 'route'), { ...irEdge('route', after), source_port: cases }],
  );
};

/** A trigger and one step, `changes` made to the step. */
const say = (changes: object): Doc =>
  ir([TRIGGER, { ...step('say'), position: { x: 300, y: 0 }, ...changes }], [irEdge('trigger', 'say')]);
const named = (length: number): Doc => say({ name: 'N'.repeat(length) });
/** The keys to a value come to `length` characters, `parameters.` included. */
const keyed = (length: number): Doc =>
  say({ parameters: { texts: ['x'], separator: '', ['k'.repeat(length - 11)]: 1 } });
const unset = (): Doc => say({ parameters: undefined });

/** `sharing` steps after the trigger, each with its error output into one path of `path` steps, which leads back to the second and so is copied for each. */
const sharedPath = (sharing: number, path: number): Doc => {
  const from = Array.from({ length: sharing }, (_, i) => `a${i}`);
  const to = Array.from({ length: path }, (_, i) => `b${i}`);
  return ir(
    [TRIGGER, ...[...from, ...to].map((id) => step(id))].map((node, i) => ({
      ...node,
      position: { x: 300 * i, y: 0 },
    })),
    [
      ...from.map((id) => irEdge('trigger', id)),
      ...from.map((id) => ({ ...irEdge(id, 'b0'), id: `${id}-error`, port_type: 'error' })),
      ...to.slice(1).map((id, i) => irEdge(to[i]!, id)),
      irEdge('a0', 'a1'),
      irEdge(to.at(-1)!, 'a1'),
    ],
  );
};

const NESTED_TOO_DEEPLY = 'This data is nested too deeply: more than 200 levels.';
/** A trigger and `count` loops inside one another, each with one item, a step in the innermost. */
const nested = (count: number): Doc => {
  const loops = Array.from({ length: count }, (_, i) =>
    irNode(`l${i}`, 'orchestr:loop', { items: '["one"]' }),
  );
  const nodes = [TRIGGER, ...loops, step('in')].map((node, i) => ({
    ...node,
    position: { x: 300 * i, y: 0 },
  }));
  return ir(
    nodes,
    nodes.slice(1).map((node, i) => irEdge(nodes[i]!.id, node.id)),
  );
};

/** How large a workflow may be: every way of saving refuses more, and one already larger keeps working (isolated DB, real HTTP and MCP). */
describe('the maximum size of a workflow (e2e, isolated DB)', () => {
  let app: INestApplication;
  let db: PgClient;
  let baseUrl: string;

  const userId = randomUUID();
  const orgId = randomUUID();
  const key = `ork_size_${randomUUID()}`;

  const http = () => request(app.getHttpServer());
  const as = (req: request.Test): request.Test => req.set('Authorization', `Bearer ${key}`);
  const post = (path: string, body: object): request.Test => as(http().post(path)).send(body);
  const rows = async (table: 'workflows' | 'workflow_versions'): Promise<number> =>
    (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]!.n;

  async function tool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ isError?: boolean; text: string; structured: Record<string, unknown> }> {
    const client = new Client({ name: 'size-e2e', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${key}` } },
      }),
    );
    try {
      const result = await client.callTool({ name, arguments: args });
      return {
        isError: result.isError,
        text: (result.content as Array<{ text?: string }>)[0]?.text ?? '',
        structured: (result.structuredContent ?? {}) as Record<string, unknown>,
      };
    } finally {
      await client.close();
    }
  }

  /** Stored directly, as a release before the maximum left it: main holds `doc` as its one version. */
  async function stored(doc: Doc): Promise<{ id: string; v1: string }> {
    const [id, branch, v1] = [randomUUID(), randomUUID(), randomUUID()];
    await db.query(
      `INSERT INTO workflows (id, name, source, user_id, org_id, created_at, updated_at)
       VALUES ($1, 'stored', 'generated', $2, $3, now(), now())`,
      [id, userId, orgId],
    );
    await db.query(
      `INSERT INTO workflow_branches (id, workflow_id, name, is_default, is_protected, created_at)
       VALUES ($1, $2, 'main', true, false, now())`,
      [branch, id],
    );
    await db.query(
      `INSERT INTO workflow_versions
         (id, workflow_id, version_number, workflow_json, workflow_ir, commit_message, branch_id, parent_id, created_at)
       VALUES ($1, $2, 1, $3, $3, 'v1', $4, NULL, now())`,
      [v1, id, JSON.stringify(doc), branch],
    );
    await db.query(`UPDATE workflow_branches SET head_version_id = $1 WHERE id = $2`, [v1, branch]);
    await db.query(`UPDATE workflows SET default_branch_id = $1 WHERE id = $2`, [branch, id]);
    return { id, v1 };
  }

  const commit = (id: string, doc: Doc, base: string, branch = 'main'): request.Test =>
    post(`/api/workflows/${id}/commit`, { workflow_ir: doc, branch, base_version_id: base });

  beforeAll(async () => {
    const e2eUrl = await createE2eDatabase(ADMIN_URL);
    db = new PgClient({ connectionString: e2eUrl });
    await db.connect();
    await db.query(
      `INSERT INTO users (id, email, name, created_at, updated_at) VALUES ($1, 'size@e2e.local', 'Size', now(), now())`,
      [userId],
    );
    await insertPersonalOrgs(db, { id: orgId, userId, name: 'Size' });
    await db.query(
      `INSERT INTO api_keys (id, user_id, org_id, name, key_hash, prefix, scopes, created_at)
       VALUES (gen_random_uuid(), $1, $2, 'size', $3, 'ork_size', $4, now())`,
      [
        userId,
        orgId,
        createHash('sha256').update(key, 'utf8').digest('hex'),
        JSON.stringify(['workflow:read', 'workflow:write', 'workflow:deploy', 'run:execute', 'run:read']),
      ],
    );
    process.env.DATABASE_URL = e2eUrl;
    process.env.PGBOSS_ENABLED = 'false';
    process.env.MOCK_AUTH = 'false';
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
    baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  }, 40_000);

  afterAll(async () => {
    await app.close();
    await db.end();
    process.env.DATABASE_URL = ADMIN_URL;
  });

  describe('a workflow over the maximum is not saved', () => {
    it.each([
      ['steps', () => row(1001), TOO_MANY_STEPS, 'too_many_steps'],
      ['connections', () => wide(5001), TOO_MANY_CONNECTIONS, 'too_many_connections'],
      ['cases of a Switch', () => switchOf(201), TOO_MANY_CASES, 'too_many_cases'],
      ["characters of a step's name", () => named(201), NAME_TOO_LONG, 'name_too_long'],
      ['characters of the keys to a value', () => keyed(1001), KEYS_TOO_LONG, 'keys_too_long'],
    ])('by creating it, live or as a draft: %s', async (_what, doc, sentence, code) => {
      const before = await rows('workflows');
      for (const live of [true, false]) {
        const res = await post('/api/deploy', { workflow_json: doc(), live }).expect(422);
        expect(res.body).toMatchObject({ detail: sentence, code });
      }
      expect(await rows('workflows')).toBe(before);
    });

    it('by committing it', async () => {
      const { id, v1 } = await stored(row(2));
      const before = await rows('workflow_versions');
      const res = await commit(id, row(1001), v1).expect(422);
      expect(res.body).toMatchObject({ detail: TOO_MANY_STEPS, code: 'too_many_steps' });
      expect((await commit(id, switchOf(201), v1).expect(422)).body).toMatchObject({
        detail: TOO_MANY_CASES,
        node_id: 'route',
      });
      expect(await rows('workflow_versions')).toBe(before);
    });

    it("by an agent's create, commit or edit, and its check says so first", async () => {
      const { id, v1 } = await stored(row(2));
      const before = [await rows('workflows'), await rows('workflow_versions')];
      const refused = [
        await tool('orchestr_create_workflow', { name: 'large', workflow_ir: row(1001) }),
        await tool('orchestr_commit', {
          workflow_id: id,
          workflow_ir: row(1001),
          branch: 'main',
          base_version_id: v1,
          message: 'large',
        }),
        await tool('orchestr_edit_workflow', {
          workflow_ir: row(1000),
          ops: [{ op: 'add_node', node: { id: 'one_more', name: 'One more', node_type: 'text.concat' } }],
        }),
      ];
      for (const result of refused) {
        expect(result.isError).toBe(true);
        expect(result.text).toContain(TOO_MANY_STEPS);
      }
      const checked = await tool('orchestr_validate', { workflow_ir: row(1001) });
      expect(checked.structured).toMatchObject({
        valid: false,
        errors: [{ code: 'too_many_steps', message: TOO_MANY_STEPS }],
      });
      expect([await rows('workflows'), await rows('workflow_versions')]).toEqual(before);
    });

    it("by the composer's edit", async () => {
      const add = {
        op: 'add_node',
        node: { id: 'one_more', name: 'One more', node_type: 'text.concat', parameters: {} },
      };
      const res = await post('/api/compose/apply-ops', { ir: row(1000), ops: [add] }).expect(422);
      expect(res.body.detail).toBe(TOO_MANY_STEPS);

      const set = { op: 'update_node', node_id: 'say', parameters: { ['k'.repeat(990)]: 1 } };
      const longer = await post('/api/compose/apply-ops', { ir: say({}), ops: [set] }).expect(422);
      expect(longer.body.detail).toBe(KEYS_TOO_LONG);
    });

    it('by a merge whose two sides are each within it, which its review says before', async () => {
      const { id, v1 } = await stored(row(2));
      await post(`/api/workflows/${id}/branches`, { name: 'side' }).expect(201);
      const theirs = row(600, 'theirs');
      const ours = row(402, 'ours');
      await commit(id, theirs, v1, 'side').expect(201);
      await commit(id, ours, v1).expect(201);
      const review = await tool('orchestr_open_review', {
        workflow_id: id,
        source_branch: 'side',
        target_branch: 'main',
        title: 'Both',
      });
      expect(review.structured).toMatchObject({ mergeable: false });

      const before = await rows('workflow_versions');
      const merge = await post(`/api/workflows/${id}/branches/side/merge`, { target_branch: 'main' });
      expect(merge.status).toBe(422);
      expect(merge.body).toMatchObject({ code: 'too_many_steps' });
      expect(await rows('workflow_versions')).toBe(before);
    });
  });

  describe('a workflow whose steps share a long error path too often to run', () => {
    const large = sharedPath(200, 60);

    it('is not saved, by any way of saving, and one that shares it less is', async () => {
      const refusal = { detail: PLAN_TOO_LARGE, code: 'plan_too_large' };
      for (const live of [true, false]) {
        const res = await post('/api/deploy', { workflow_json: large, live }).expect(422);
        expect(res.body).toMatchObject(refusal);
      }
      const { id, v1 } = await stored(row(2));
      expect((await commit(id, large, v1).expect(422)).body).toMatchObject(refusal);
      const checked = await tool('orchestr_validate', { workflow_ir: large });
      expect(checked.structured).toMatchObject({
        valid: false,
        errors: [{ code: 'plan_too_large', message: PLAN_TOO_LARGE }],
      });
      await commit(id, sharedPath(300, 10), v1).expect(201);
    }, 30_000);

    it('is not the result of a merge', async () => {
      const base = sharedPath(60, 60);
      const { id, v1 } = await stored(base);
      await post(`/api/workflows/${id}/branches`, { name: 'side' }).expect(201);
      const more = (prefix: string): Doc => {
        const ids = Array.from({ length: 70 }, (_, i) => `${prefix}${i}`);
        return {
          ...base,
          nodes: [
            ...(base.nodes as Step[]),
            ...ids.map((s, i) => ({ ...step(s), position: { x: 300 * i, y: prefix === 'x' ? 400 : 800 } })),
          ],
          edges: [
            ...(base.edges as object[]),
            ...ids.map((s) => irEdge('trigger', s)),
            ...ids.map((s) => ({ ...irEdge(s, 'b0'), id: `${s}-error`, port_type: 'error' })),
          ],
        };
      };
      await commit(id, more('x'), v1, 'side').expect(201);
      await commit(id, more('y'), v1).expect(201);
      const merge = await post(`/api/workflows/${id}/branches/side/merge`, { target_branch: 'main' });
      expect(merge.status).toBe(422);
      expect(merge.body).toMatchObject({ code: 'plan_too_large' });
    }, 30_000);

    it('saved before, opens and can be made smaller, but no longer goes live; a run of it fails at once with the reason', async () => {
      const { id, v1 } = await stored(large);
      const opened = await as(http().get(`/api/workflows/${id}/versions/1`)).expect(200);
      expect(opened.body.workflow_ir.nodes).toHaveLength(261);
      const doors = [
        ['publish', { version_number: 1 }],
        ['restore', { version_number: 1 }],
        ['promote', { environment: 'production', version_id: v1 }],
      ] as const;
      for (const [door, body] of doors) {
        const refused = await post(`/api/workflows/${id}/${door}`, body);
        expect([door, refused.status, refused.body]).toMatchObject([
          door,
          422,
          { detail: `Version 1 can't run: ${PLAN_TOO_LARGE}`, code: 'plan_too_large' },
        ]);
      }
      const live = await db.query(`SELECT 1 FROM workflow_env_pointers WHERE workflow_id = $1`, [id]);
      expect(live.rowCount).toBe(0);

      const run = await post('/api/runs/from-ir', { workflow_ir: large, workflow_id: id });
      expect(run.status).toBe(400);
      expect(run.body).toMatchObject({ detail: PLAN_TOO_LARGE, code: 'plan_too_large' });
      const { rows: kept } = await db.query(
        `SELECT status, error, plan FROM runtime_runs WHERE workflow_id = $1`,
        [id],
      );
      expect(kept).toEqual([
        {
          status: 'error',
          error: `Workflow can't run: it could not be started: ${PLAN_TOO_LARGE}`,
          plan: null,
        },
      ]);
      await commit(id, sharedPath(100, 60), v1).expect(201);
      await post(`/api/workflows/${id}/publish`, { version_number: 2 }).expect(201);
    }, 30_000);

    const called = irNode('trigger', 'orchestr:tool_trigger', {
      tool_name: 'large',
      description: 'Shares a long error path',
      inputs: [],
    });
    const callable = (doc: Doc): Doc => ({ ...doc, nodes: [called, ...(doc.nodes as Step[]).slice(1)] });
    const callerOf = (id: string): Doc =>
      ir(
        [TRIGGER, irNode('call', 'orchestr:call_workflow', { workflow_id: id })],
        [irEdge('trigger', 'call')],
      );

    it('saved before, one that others call still goes live and runs in them', async () => {
      const { id } = await stored(callable(large));
      await post(`/api/workflows/${id}/publish`, { version_number: 1 }).expect(201);
      const run = await post('/api/runs/from-ir', { workflow_ir: callerOf(id) }).expect(201);
      expect(run.body).toMatchObject({ outputs: { call: expect.stringMatching(/^a\d+$/) } });
    }, 30_000);

    it('saved before, so does one whose loops are nested too deeply for a run of its own', async () => {
      const { id } = await stored(callable(nested(70)));
      await post(`/api/workflows/${id}/publish`, { version_number: 1 }).expect(201);
      const run = await post('/api/runs/from-ir', { workflow_ir: callerOf(id) }).expect(201);
      expect(JSON.stringify(run.body.outputs.call)).toContain('"in"');
    }, 30_000);

    it('saved before, one others call may come to 20 MB, and its runs still name their steps', async () => {
      const text = 'x'.repeat(400);
      const nodes = (large.nodes as Step[]).map((node) => {
        if (!String(node.id).startsWith('b')) return node;
        return { ...node, name: `Say ${node.id}`, parameters: { texts: [text], separator: '' } };
      });
      const { id } = await stored(callable({ ...large, nodes }));
      await post(`/api/workflows/${id}/publish`, { version_number: 1 }).expect(201);
      await post('/api/runs/from-ir', { workflow_ir: callerOf(id) }).expect(201);
      const { rows } = await db.query(
        `SELECT plan ->> 'truncated' AS cut, (plan ->> 'size_chars')::int AS size, plan -> 'step_names' ->> 'b59' AS named
           FROM runtime_runs WHERE workflow_id = $1`,
        [id],
      );
      expect(rows).toEqual([{ cut: 'true', size: expect.any(Number), named: 'Say b59' }]);
      expect(rows[0]!.size).toBeGreaterThan(4 * 1024 * 1024);
    }, 30_000);

    it('saved before, one others call that comes to more than 50,000 steps no longer goes live, and a call of a live one says why', async () => {
      const { id, v1 } = await stored(callable(sharedPath(700, 80)));
      const reason = PLAN_TOO_LARGE.replace('10,000', '50,000');
      const refused = await post(`/api/workflows/${id}/publish`, { version_number: 1 }).expect(422);
      expect(refused.body).toMatchObject({
        detail: `Version 1 can't run: ${reason}`,
        code: 'plan_too_large',
      });

      await db.query(`UPDATE workflows SET active_version_id = $2 WHERE id = $1`, [id, v1]);
      const run = await post('/api/runs/from-ir', { workflow_ir: callerOf(id) });
      expect(run.body.detail).toBe(`Workflow "stored" can't run: ${reason}`);
      const listed = await as(http().get('/api/workflows/callable-by-steps')).expect(200);
      const row = (listed.body.workflows as Array<{ workflow_id: string }>).find((w) => w.workflow_id === id);
      expect(row).toMatchObject({ environments: [{ environment: 'production', unavailable: 'cannot_run' }] });
    }, 30_000);

    it.each([
      ['', () => large],
      [', also past what a called one may come to', () => sharedPath(400, 400)],
    ])('is still tested by its AI step alone%s', async (_, doc) => {
      const test = post('/api/runs/test-agent', { workflow_ir: doc(), node_id: 'a0' });
      expect((await test.expect(400)).body.detail).toBe('"a0" isn\'t an AI Agent node in this workflow');
    });

    it('is refused with the reason when its copies come to more than 4 MB', async () => {
      const doc = sharedPath(900, 1);
      const text = 'x'.repeat(1_000_000);
      const nodes = (doc.nodes as Step[]).map((node) =>
        node.id === 'b0' ? { ...node, parameters: { texts: [text], separator: '' } } : node,
      );
      const run = await post('/api/runs/from-ir', { workflow_ir: { ...doc, nodes } });
      expect([run.status, run.body.code]).toEqual([400, 'plan_too_large']);
      expect(run.body.detail).toContain('come to more than 4 MB');
      await http().get('/api/health').expect(200);
    }, 30_000);
  });

  describe('a workflow whose loops are nested too deeply for a run', () => {
    const refusal = { detail: NESTED_TOO_DEEPLY, code: 'data_too_deep' };

    it('is not saved, by any way of saving, and one with a loop less is, and runs', async () => {
      const large = nested(66);
      const { id, v1 } = await stored(row(2));
      const before = [await rows('workflows'), await rows('workflow_versions')];
      for (const live of [true, false]) {
        const res = await post('/api/deploy', { workflow_json: large, live }).expect(422);
        expect(res.body).toMatchObject(refusal);
      }
      expect((await commit(id, large, v1).expect(422)).body).toMatchObject(refusal);
      const byAgent = await tool('orchestr_create_workflow', { name: 'deep', workflow_ir: large });
      expect([byAgent.isError, byAgent.text]).toEqual([true, expect.stringContaining(NESTED_TOO_DEEPLY)]);
      const said = { errors: [{ code: 'data_too_deep', message: NESTED_TOO_DEEPLY }] };
      const checked = await tool('orchestr_validate', { workflow_ir: large });
      expect(checked.structured).toMatchObject({ valid: false, ...said });
      const rename = { op: 'update_node', node_id: 'in', name: 'Innermost' };
      const edited = await tool('orchestr_edit_workflow', { workflow_ir: large, ops: [rename] });
      expect(edited.structured).toMatchObject(said);
      const run = await post('/api/runs/from-ir', { workflow_ir: large }).expect(400);
      expect(run.body).toMatchObject(refusal);
      expect([await rows('workflows'), await rows('workflow_versions')]).toEqual(before);

      await commit(id, nested(65), v1).expect(201);
      const ran = await post('/api/runs/from-ir', { workflow_ir: nested(65), workflow_id: id }).expect(201);
      expect(JSON.stringify(ran.body.outputs)).toContain('"in"');
    }, 30_000);

    it('is still tested by its AI step alone', async () => {
      const test = post('/api/runs/test-agent', { workflow_ir: nested(66), node_id: 'in' });
      expect((await test.expect(400)).body.detail).toBe('"in" isn\'t an AI Agent node in this workflow');
    });

    it('saved before, opens but no longer goes live; a run of it fails at once with the reason', async () => {
      const { id } = await stored(nested(66));
      const opened = await as(http().get(`/api/workflows/${id}/versions/1`)).expect(200);
      expect(opened.body.workflow_ir.nodes).toHaveLength(68);
      const refused = await post(`/api/workflows/${id}/publish`, { version_number: 1 }).expect(422);
      expect(refused.body).toMatchObject({ ...refusal, detail: `Version 1 can't run: ${NESTED_TOO_DEEPLY}` });
      const run = await post('/api/runs/from-ir', { workflow_ir: nested(66), workflow_id: id }).expect(400);
      expect(run.body).toMatchObject(refusal);
      const kept = await db.query(`SELECT status, error FROM runtime_runs WHERE workflow_id = $1`, [id]);
      expect(kept.rows).toEqual([
        { status: 'error', error: `Workflow can't run: it could not be started: ${NESTED_TOO_DEEPLY}` },
      ]);
    }, 30_000);
  });

  it('a workflow of exactly the maximum saves', async () => {
    for (const doc of [row(1000), wide(5000), switchOf(200), named(200), keyed(1000)]) {
      await post('/api/deploy', { workflow_json: doc, live: false }).expect(201);
    }
  }, 30_000);

  describe('a workflow already over the maximum', () => {
    it('opens, takes a new layout, goes live, rolls back and can be made smaller', async () => {
      const { id, v1 } = await stored(row(1003));
      const opened = await as(http().get(`/api/workflows/${id}/versions/1`)).expect(200);
      expect(opened.body.workflow_ir.nodes).toHaveLength(1003);
      await as(http().patch(`/api/workflows/${id}/layout`))
        .send({ branch: 'main', positions: { s0: { x: 5, y: 900 } } })
        .expect(200);
      await post(`/api/workflows/${id}/publish`, { version_number: 1 }).expect(201);
      await post(`/api/workflows/${id}/restore`, { version_number: 1 }).expect(201);
      await post(`/api/workflows/${id}/promote`, { environment: 'production', version_id: v1 }).expect(201);

      const still = await commit(id, row(1001), v1).expect(422);
      expect(still.body.detail).toBe(TOO_MANY_STEPS);
      const smaller = await post('/api/compose/apply-ops', {
        ir: row(1003),
        ops: [{ op: 'remove_node', node_id: 's1001' }],
      }).expect(201);
      expect(smaller.body.ir.nodes).toHaveLength(1002);
      await commit(id, row(1000), v1).expect(201);
      await post(`/api/workflows/${id}/versions/1/rollback`, {}).expect(201);
      const back = await as(http().get(`/api/workflows/${id}/versions/3`)).expect(200);
      expect(back.body.workflow_ir.nodes).toHaveLength(1003);
    }, 30_000);

    it.each([
      ["a step's name", named(5_000), 'has a name of 5,000 characters', named(200)],
      ['the keys to a value', keyed(5_000), 'come to 5,000 characters', keyed(1_000)],
    ])('by %s goes on as it is, and is shortened when it is next saved', async (_what, long, why, short) => {
      const { id, v1 } = await stored(long);
      await as(http().get(`/api/workflows/${id}/versions/1`)).expect(200);
      await post(`/api/workflows/${id}/publish`, { version_number: 1 }).expect(201);
      await post(`/api/workflows/${id}/restore`, { version_number: 1 }).expect(201);
      await post(`/api/workflows/${id}/promote`, { environment: 'production', version_id: v1 }).expect(201);
      const run = await post('/api/runs/from-ir', { workflow_ir: long, workflow_id: id }).expect(201);
      expect(run.body.outputs).toHaveProperty('say');

      const step = (long.nodes as Step[])[1]!;
      const moved = { ...long, nodes: [TRIGGER, { ...step, position: { x: 7, y: 7 } }] } as Doc;
      expect((await commit(id, moved, v1).expect(422)).body.detail).toContain(why);
      await commit(id, short, v1).expect(201);
      await post(`/api/workflows/${id}/versions/1/rollback`, {}).expect(201);
      const back = await as(http().get(`/api/workflows/${id}/versions/3`)).expect(200);
      expect(back.body.workflow_ir).toMatchObject({ nodes: long.nodes });
    });

    it('runs as it is saved, from the editor too, and not with a change that keeps it over', async () => {
      const { id } = await stored(switchOf(201));
      const run = (doc: Doc, workflowId?: string): request.Test =>
        post('/api/runs/from-ir', { workflow_ir: doc, workflow_id: workflowId });
      expect((await run(switchOf(201), id).expect(201)).body.outputs).toHaveProperty('done');
      const moved = switchOf(201);
      (moved.nodes as Step[])[2]!.position = { x: 900, y: 40 };
      await run(moved, id).expect(201);

      const other = await stored(row(2));
      for (const refused of [
        run(switchOf(201, 'other'), id),
        run(switchOf(201)),
        run(switchOf(201), other.id),
      ]) {
        expect((await refused.expect(400)).body.detail).toContain(TOO_MANY_CASES);
      }
    });

    it('is tested by its AI step only as it is saved', async () => {
      const { id } = await stored(switchOf(201));
      const test = (body: object): request.Test =>
        post('/api/runs/test-agent', { workflow_ir: switchOf(201), node_id: 'done', ...body });
      expect((await test({}).expect(400)).body.detail).toContain(TOO_MANY_CASES);
      expect((await test({ workflow_id: id }).expect(400)).body.detail).toContain("isn't an AI Agent node");
    });
  });

  it('a step sent without its parameters is refused in words, whatever it is sent for', async () => {
    const { id, v1 } = await stored(row(2));
    const before = [await rows('workflows'), await rows('workflow_versions')];
    for (const refused of [
      post('/api/deploy', { workflow_json: unset(), live: false }),
      post('/api/deploy', { workflow_json: unset(), live: true }),
      commit(id, unset(), v1),
      post('/api/runs/from-ir', { workflow_ir: unset() }),
      post('/api/runs/test-agent', { workflow_ir: unset(), node_id: 'say' }),
    ]) {
      const { status, body } = await refused;
      expect(status).toBeLessThan(500);
      expect(body.detail).toContain(NO_PARAMETERS);
    }
    for (const result of [
      await tool('orchestr_create_workflow', { name: 'unset', workflow_ir: unset() }),
      await tool('orchestr_validate', { workflow_ir: unset() }),
      await tool('orchestr_edit_workflow', {
        workflow_ir: unset(),
        ops: [{ op: 'set_meta', description: 'x' }],
      }),
    ]) {
      expect(JSON.stringify(result.structured)).toContain(JSON.stringify(NO_PARAMETERS).slice(1, -1));
    }
    expect([await rows('workflows'), await rows('workflow_versions')]).toEqual(before);
  });

  it('a step tested on its own holds the same number of cases', async () => {
    const test = (cases: number): request.Test => {
      const [, route] = switchOf(cases).nodes as Step[];
      return post('/api/runs/test-step', { node: route, sample_scope: { rows: ['a'] } });
    };
    expect((await test(201).expect(400)).body.detail).toContain(TOO_MANY_CASES);
    await test(200).expect(201);
  });

  it.each(['not one', 'a'.repeat(61)])(
    'a step whose id is "%s" is tested neither alone nor as an agent',
    async (id) => {
      const wrong = 'is invalid — use a short identifier';
      const [start, step] = row(2).nodes as Step[];
      const alone = await post('/api/runs/test-step', { node: { ...step, id }, sample_scope: {} }).expect(
        400,
      );
      expect(alone.body.detail).toContain(wrong);
      const agent = { ...step, id: 'agent', node_type: 'orchestr:agent', parameters: {} };
      const document = { ...row(2), nodes: [start, agent, { ...step, id }], edges: [] };
      const asAgent = await post('/api/runs/test-agent', { workflow_ir: document, node_id: 'agent' }).expect(
        400,
      );
      expect(asAgent.body.detail).toContain(wrong);
    },
  );

  it('a plan sent to run holds the same number of steps', async () => {
    const plan = (count: number) => ({
      id: 'plan',
      nodes: [
        {
          kind: 'parallel',
          id: 'both',
          branches: [
            Array.from({ length: count - 1 }, (_, i) => ({
              kind: 'action',
              id: `a${i}`,
              actionId: 'text.concat',
              props: { texts: ['a'], separator: '' },
            })),
          ],
        },
      ],
    });
    const res = await post('/api/runs', { plan: plan(1001) }).expect(400);
    expect(res.body.detail).toContain(TOO_MANY_STEPS);
    await post('/api/runs', { plan: plan(20) }).expect(201);
  });

  describe('steps on top of each other, at a place no canvas can show', () => {
    const at = (y: string): string => {
      const nodes = [TRIGGER, step('a'), step('b')];
      const doc = ir(nodes, [irEdge('trigger', 'a'), irEdge('trigger', 'b')]);
      return JSON.stringify(doc).replaceAll('"y":0', `"y":${y}`);
    };

    it.each(['1e300', '-1e300', '1e999', '1e17'])('are brought back when saved: y = %s', async (y) => {
      const res = await as(http().post('/api/deploy'))
        .set('Content-Type', 'application/json')
        .send(`{"live":false,"workflow_json":${at(y)}}`)
        .expect(201);
      const saved = await as(http().get(`/api/workflows/${res.body.workflow_id}/versions/1`)).expect(200);
      expect((saved.body.workflow_ir.nodes as Step[]).map((node) => node.position)).toEqual([
        { x: 60, y: 300 },
        { x: 360, y: 300 },
        { x: 360, y: 430 },
      ]);
    });

    it.each(['1e300', '1e999', 'null', '"far"'])('are placed by an edit: y = %s', async (y) => {
      const res = await as(http().post('/api/compose/apply-ops'))
        .set('Content-Type', 'application/json')
        .send(`{"ops":[{"op":"set_meta","name":"Named"}],"ir":${at(y)}}`)
        .expect(201);
      expect((res.body.ir.nodes as Step[]).map((node) => node.position.x)).toEqual([60, 360, 360]);
    });
  });
});
