import { createHash, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';

import { Client as McpClient, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Client as PgClient } from 'pg';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { listenOnLoopback } from './support/listen';
import { insertPersonalOrgs } from './support/personal-org';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

type ToolResult = { structuredContent?: Record<string, unknown>; isError?: boolean };
type Edge = {
  id: string;
  source_node_id: string;
  source_port: number;
  target_node_id: string;
  target_port: number;
  port_type: string;
};
type Node = { id: string; name: string; parameters: Record<string, unknown>; position: { x: number } };
type EditResult = { workflow_ir: { name: string; nodes: Node[]; edges: Edge[] }; applied: string[] };

const WF_NAME = 'Expense Triage';
const SLACK = 'slack.send_channel_message';

/**
 * The mutation half of the authoring loop: `orchestr_edit_workflow` over the real MCP
 * client. Every assertion here is about a document in flight — the tool writes nothing.
 */
describe('Platform MCP workflow editing (e2e, real client, isolated DB)', () => {
  let app: INestApplication;
  let db: PgClient;
  let baseUrl: string;
  let client: McpClient;

  const userId = randomUUID();
  const orgId = randomUUID();
  const workflowId = randomUUID();
  const branchId = randomUUID();
  const versionId = randomUUID();

  const editKey = 'ork_mcpedit_key_aaaaaaaaaaaaaaaaaa';

  const node = (id: string, nodeType: string, parameters: Record<string, unknown>, x: number) => ({
    id,
    name: id,
    node_type: nodeType,
    type_version: 1,
    parameters,
    position: { x, y: 300 },
    metadata: {},
  });

  const edge = (over: Partial<Edge>): Edge => ({
    id: 'e-notify-fallback',
    source_node_id: 'notify',
    source_port: 0,
    target_node_id: 'fallback',
    target_port: 0,
    port_type: 'main',
    ...over,
  });

  /**
   * The invariant #13 hazard, built by hand because that is how the canvas writes it: `notify` and
   * `fallback` are joined by BOTH a main and an error edge, and the two SHARE an id — so anything
   * that removed an edge by its id label would take out both lanes.
   */
  const irJson = (): Record<string, unknown> => ({
    version: '1',
    name: 'Expense triage document',
    description: 'The stored document',
    nodes: [
      node('trigger', 'orchestr:trigger', {}, 60),
      node('notify', SLACK, { channel: '#finance', text: 'Large expense', threadTs: '123' }, 360),
      node('fallback', SLACK, { channel: '#ops' }, 660),
    ],
    edges: [
      edge({ id: 'e-trigger-notify', source_node_id: 'trigger', target_node_id: 'notify' }),
      edge({}),
      edge({ port_type: 'error' }),
    ],
    settings: { execution_order: 'v1', extra: {} },
    metadata: { engine: 'orchestr' },
  });

  function call(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    return client.callTool({ name, arguments: args }) as Promise<ToolResult>;
  }

  async function edit(ops: Record<string, unknown>[]): Promise<EditResult> {
    const result = await call('orchestr_edit_workflow', { workflow_ir: irJson(), ops });
    expect(result.isError).toBeFalsy();
    return result.structuredContent as unknown as EditResult;
  }

  async function storedIr(): Promise<Record<string, unknown>[]> {
    const { rows } = await db.query<{ workflow_ir: Record<string, unknown> }>(
      `SELECT workflow_ir FROM workflow_versions WHERE workflow_id = $1 ORDER BY version_number`,
      [workflowId],
    );
    return rows.map((row) => row.workflow_ir);
  }

  beforeAll(async () => {
    const e2eUrl = await createE2eDatabase(ADMIN_URL);
    db = new PgClient({ connectionString: e2eUrl });
    await db.connect();

    await db.query(
      `INSERT INTO users (id, email, name, created_at, updated_at)
       VALUES ($1, 'mcpedit@e2e.local', 'MCP Editor', now(), now())`,
      [userId],
    );
    await insertPersonalOrgs(db, { id: orgId, userId, name: 'MCP Edit Workspace' });
    await db.query(
      `INSERT INTO api_keys (id, user_id, org_id, name, key_hash, prefix, scopes, created_at)
       VALUES (gen_random_uuid(), $1, $2, 'edit', $3, 'ork_mcpedit', '["workflow:read","workflow:write","run:dry"]', now())`,
      [userId, orgId, createHash('sha256').update(editKey, 'utf8').digest('hex')],
    );
    await db.query(
      `INSERT INTO workflows (id, name, source, user_id, org_id, created_at, updated_at)
       VALUES ($1, $2, 'generated', $3, $4, now(), now())`,
      [workflowId, WF_NAME, userId, orgId],
    );
    await db.query(
      `INSERT INTO workflow_branches (id, workflow_id, name, is_default, is_protected, created_at)
       VALUES ($1, $2, 'main', true, true, now())`,
      [branchId, workflowId],
    );
    await db.query(
      `INSERT INTO workflow_versions
         (id, workflow_id, version_number, workflow_json, workflow_ir, commit_message, branch_id, created_at)
       VALUES ($1, $2, 1, $3, $3, 'Initial', $4, now())`,
      [versionId, workflowId, JSON.stringify(irJson()), branchId],
    );
    await db.query(`UPDATE workflows SET default_branch_id = $1 WHERE id = $2`, [branchId, workflowId]);
    await db.query(`UPDATE workflow_branches SET head_version_id = $1 WHERE id = $2`, [versionId, branchId]);

    process.env.DATABASE_URL = e2eUrl;
    process.env.PGBOSS_ENABLED = 'false';
    process.env.THROTTLE_LIMIT = '10000';
    process.env.MOCK_AUTH = 'false';
    process.env.DRIFT_POLL_INTERVAL_SECONDS = '0';
    // Composio projection OFF: the trigger half of the vocabulary makes no live call.

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    await app.init();
    await listenOnLoopback(app);
    const address = app.getHttpServer().address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;

    client = new McpClient({ name: 'orchestr-edit-e2e', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${editKey}` } },
      }),
    );
  }, 40_000);

  afterAll(async () => {
    await client.close();
    await app.close();
    await db.end();
    process.env.DATABASE_URL = ADMIN_URL;
  });

  it('advertises itself as a tool that reads rather than writes', async () => {
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === 'orchestr_edit_workflow');
    expect(tool?.annotations?.readOnlyHint).toBe(true);
    expect(tool?.description?.startsWith('Persists NOTHING')).toBe(true);
  });

  it('disconnect removes ONLY the named lane — the error edge sharing its id survives (invariant #13)', async () => {
    const before = irJson().edges as Edge[];
    expect(before.filter((e) => e.id === 'e-notify-fallback')).toHaveLength(2); // the hazard is real

    const out = await edit([{ op: 'disconnect', source_node_id: 'notify', target_node_id: 'fallback' }]);

    const survivors = out.workflow_ir.edges.filter((e) => e.id === 'e-notify-fallback');
    expect(survivors).toHaveLength(1);
    expect(survivors[0]).toEqual({
      id: 'e-notify-fallback',
      source_node_id: 'notify',
      source_port: 0,
      target_node_id: 'fallback',
      target_port: 0,
      port_type: 'error',
    });
    // The unrelated edge is untouched, and the summary names the lane that went.
    expect(out.workflow_ir.edges.map((e) => e.id)).toEqual(['e-trigger-notify', 'e-notify-fallback']);
    expect(out.applied).toEqual(['disconnected main "notify"[0] → "fallback"[0]']);
  });

  it('disconnect takes the ERROR lane when asked, leaving the main edge that shares its id', async () => {
    const out = await edit([
      { op: 'disconnect', source_node_id: 'notify', target_node_id: 'fallback', port_type: 'error' },
    ]);
    const survivors = out.workflow_ir.edges.filter((e) => e.id === 'e-notify-fallback');
    expect(survivors).toHaveLength(1);
    expect(survivors[0]?.port_type).toBe('main');
  });

  it('disconnect + connect rewires without churning node identity', async () => {
    const out = await edit([
      { op: 'disconnect', source_node_id: 'trigger', target_node_id: 'notify' },
      { op: 'add_node', node: { id: 'triage', node_type: SLACK, parameters: { channel: '#triage' } } },
      { op: 'connect', source_node_id: 'trigger', target_node_id: 'triage' },
      { op: 'connect', source_node_id: 'triage', target_node_id: 'notify' },
    ]);

    expect(out.workflow_ir.nodes.map((n) => n.id)).toEqual(['trigger', 'notify', 'fallback', 'triage']);
    // `notify` kept its id AND its parameters — it was rewired, not re-created.
    expect(out.workflow_ir.nodes.find((n) => n.id === 'notify')?.parameters).toEqual({
      channel: '#finance',
      text: 'Large expense',
      threadTs: '123',
    });
    expect(out.workflow_ir.edges.map((e) => `${e.source_node_id}->${e.target_node_id}`)).toEqual([
      'notify->fallback',
      'notify->fallback',
      'trigger->triage',
      'triage->notify',
    ]);
    // Positions are computed server-side: the new node lands on the grid, never at 0,0.
    expect(out.workflow_ir.nodes.find((n) => n.id === 'triage')?.position.x).toBeGreaterThan(0);
  });

  it('disconnect refuses a miss and lists the edges that DO exist', async () => {
    const result = await call('orchestr_edit_workflow', {
      workflow_ir: irJson(),
      ops: [{ op: 'disconnect', source_node_id: 'notify', target_node_id: 'fallback', port_type: 'tool' }],
    });
    expect(result.isError).toBe(true);
    const message = String(result.structuredContent?.error);
    expect(message).toContain('ops[0] disconnect: no edge matching tool "notify"[0] → "fallback"[0]');
    expect(message).toContain('main "notify"[0] → "fallback"[0]');
    expect(message).toContain('error "notify"[0] → "fallback"[0]');
  });

  it('unset_parameters clears the named keys and leaves the rest of the step alone', async () => {
    const out = await edit([{ op: 'unset_parameters', node_id: 'notify', keys: ['text', 'threadTs'] }]);

    const notify = out.workflow_ir.nodes.find((n) => n.id === 'notify');
    expect(notify?.parameters).toEqual({ channel: '#finance' });
    expect(out.applied).toEqual(['cleared parameters on "notify": text, threadTs']);
  });

  it('unset_parameters reports an already-absent key rather than failing the batch', async () => {
    const out = await edit([{ op: 'unset_parameters', node_id: 'notify', keys: ['channel', 'nope'] }]);
    expect(out.applied[0]).toBe('cleared parameters on "notify": channel; already unset: nope');
  });

  it('set_meta renames the DOCUMENT and says so — the workflow row is not renamed', async () => {
    const out = await edit([
      { op: 'set_meta', name: 'Expense triage v2', description: 'Now with a fallback' },
    ]);

    expect(out.workflow_ir.name).toBe('Expense triage v2');
    expect(out.applied[0]).toContain('NOT the workflow itself');

    // The claim, verified against the database rather than taken on the tool's word.
    const { rows } = await db.query<{ name: string }>(`SELECT name FROM workflows WHERE id = $1`, [
      workflowId,
    ]);
    expect(rows[0]?.name).toBe(WF_NAME);
  });

  it('a bad op names its own index, and the whole batch is rejected', async () => {
    const result = await call('orchestr_edit_workflow', {
      workflow_ir: irJson(),
      ops: [
        { op: 'unset_parameters', node_id: 'notify', keys: ['text'] },
        { op: 'set_meta', name: 'Half applied?' },
        { op: 'add_node', node: { id: 'dragon', node_type: 'slack.summon_dragon' } },
      ],
    });

    expect(result.isError).toBe(true);
    expect(String(result.structuredContent?.error)).toMatch(
      /ops\[2\] add_node "dragon": unknown type "slack\.summon_dragon"/,
    );
    // Atomic: nothing from the earlier ops comes back.
    expect(result.structuredContent?.workflow_ir).toBeUndefined();
  });

  it('a workflow started by a webhook is built and saved in one go, with the type the search gave', async () => {
    const found = await call('orchestr_search_actions', { query: 'webhook', kind: 'trigger' });
    const types = (found.structuredContent?.results as { type: string }[]).map((entry) => entry.type);
    expect(types).toContain('orchestr:webhook');

    const built = await call('orchestr_edit_workflow', {
      workflow_ir: { nodes: [], edges: [] },
      ops: [
        { op: 'add_node', node: { id: 'form', name: 'Website form', node_type: 'orchestr:webhook' } },
        {
          op: 'add_node',
          node: { id: 'tell', node_type: SLACK, parameters: { channel: '#leads', text: '{{trigger.name}}' } },
        },
        { op: 'connect', source_node_id: 'form', target_node_id: 'tell' },
      ],
    });
    expect(built.isError).toBeFalsy();
    expect(built.structuredContent).toMatchObject({ errors: [], warnings: [] });

    const saved = await call('orchestr_create_workflow', {
      name: 'Leads',
      workflow_ir: built.structuredContent?.workflow_ir,
    });
    expect(saved.isError).toBeFalsy();
    const { rows } = await db.query<{ type: string }>(
      `SELECT workflow_ir->'nodes'->0->>'node_type' AS type FROM workflow_versions WHERE workflow_id = $1`,
      [saved.structuredContent?.workflow_id],
    );
    expect(rows).toEqual([{ type: 'orchestr:webhook' }]);
  });

  it('an unknown node id names the ids that do exist', async () => {
    const result = await call('orchestr_edit_workflow', {
      workflow_ir: irJson(),
      ops: [{ op: 'unset_parameters', node_id: 'ghost', keys: ['text'] }],
    });
    expect(result.isError).toBe(true);
    expect(String(result.structuredContent?.error)).toContain(
      'ops[0] unset_parameters: no node with id "ghost" — existing node ids: trigger, notify, fallback',
    );
  });

  it('edits a document lifted from orchestr_get_workflow (no positions, no settings)', async () => {
    const read = await call('orchestr_get_workflow', { workflow_id: workflowId });
    const view = read.structuredContent as unknown as { nodes: unknown[]; edges: unknown[] };

    const result = await call('orchestr_edit_workflow', {
      workflow_ir: { nodes: view.nodes, edges: view.edges },
      ops: [
        { op: 'disconnect', source_node_id: 'notify', target_node_id: 'fallback', port_type: 'error' },
        { op: 'update_node', node_id: 'fallback', parameters: { text: 'Escalated' } },
      ],
    });

    expect(result.isError).toBeFalsy();
    const out = result.structuredContent as unknown as EditResult;
    expect(out.workflow_ir.edges.filter((e) => e.port_type === 'error')).toHaveLength(0);
    expect(out.workflow_ir.nodes.find((n) => n.id === 'fallback')?.parameters).toMatchObject({
      channel: '#ops',
      text: 'Escalated',
    });
    // The projection carries no coordinates; the tool returns a document the canvas can draw.
    expect(out.workflow_ir.nodes.every((n) => Number.isFinite(n.position.x))).toBe(true);
  });

  it('every edit above persisted NOTHING: the workflow still has exactly its one original version', async () => {
    const versions = await storedIr();
    expect(versions).toHaveLength(1);
    expect(versions[0]).toEqual(irJson());

    // And the read tool still sees the untouched graph, both lanes included.
    const read = await call('orchestr_get_workflow', { workflow_id: workflowId });
    const view = read.structuredContent as unknown as { nodes: Node[]; edges: Edge[] };
    expect(view.nodes.map((n) => n.id)).toEqual(['trigger', 'notify', 'fallback']);
    expect(view.edges.filter((e) => e.id === 'e-notify-fallback').map((e) => e.port_type)).toEqual([
      'main',
      'error',
    ]);
    expect(view.nodes.find((n) => n.id === 'notify')?.parameters).toEqual({
      channel: '#finance',
      text: 'Large expense',
      threadTs: '123',
    });
  });

  describe("a Switch's outputs", () => {
    const when = (right: string) => ({ left: '{{trigger.kind}}', op: 'eq', right });
    const say = (id: string) => ({
      op: 'add_node',
      node: { id, name: `Tell ${id}`, node_type: 'text.concat', parameters: { texts: [id], separator: '' } },
    });
    const wire = (target: string, port: number) => ({
      op: 'connect',
      source_node_id: 'route',
      target_node_id: target,
      source_port: port,
    });
    const cases = (...kinds: string[]) => ({
      op: 'update_node',
      node_id: 'route',
      parameters: { cases: kinds.map(when) },
    });

    async function ok(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
      const result = await call(name, args);
      expect(result.structuredContent?.error).toBeUndefined();
      return result.structuredContent!;
    }
    const editing = async (workflow_ir: unknown, ops: unknown[]): Promise<EditResult> =>
      (await ok('orchestr_edit_workflow', { workflow_ir, ops })) as unknown as EditResult;

    /** The steps beside the Switch that a run of the saved workflow took, by what started it. */
    async function taken(workflow_id: unknown, kinds: string[]): Promise<Record<string, string[]>> {
      const ways: Record<string, string[]> = {};
      for (const kind of kinds) {
        const run = await ok('orchestr_test_workflow', { workflow_id, trigger_payload: { kind } });
        expect(run.status).toBe('completed');
        const steps = run.steps as { node_id: string }[];
        ways[kind] = steps.map((step) => step.node_id).filter((id) => id !== 'route');
      }
      return ways;
    }

    it('are all wired by an agent, all four ways run, and a new case is put right by what the answer says', async () => {
      const built = await editing({ nodes: [], edges: [] }, [
        { op: 'add_node', node: { id: 'trigger', node_type: 'orchestr:trigger' } },
        {
          op: 'add_node',
          node: {
            id: 'route',
            name: 'Route',
            node_type: 'orchestr:switch',
            parameters: { cases: ['order', 'refund', 'question'].map(when) },
          },
        },
        { op: 'connect', source_node_id: 'trigger', target_node_id: 'route' },
        ...['sales', 'finance', 'support', 'rest'].flatMap((id, port) => [say(id), wire(id, port)]),
      ]);
      const saved = await ok('orchestr_create_workflow', { name: 'Route', workflow_ir: built.workflow_ir });
      expect(saved.warnings).toEqual([]);
      expect(await taken(saved.workflow_id, ['order', 'refund', 'question', 'spam'])).toEqual({
        order: ['sales'],
        refund: ['finance'],
        question: ['support'],
        spam: ['rest'],
      });

      const grown = await editing(built.workflow_ir, [cases('order', 'refund', 'question', 'praise')]);
      expect(grown.applied).toEqual([
        'updated node "route": set parameters cases. The default is now output 4; the wire from output 3 to "Tell rest" now belongs to case 3.',
      ]);
      const mended = await editing(grown.workflow_ir, [
        { op: 'disconnect', source_node_id: 'route', target_node_id: 'rest', source_port: 3 },
        wire('rest', 4),
        say('praise'),
        wire('praise', 3),
      ]);
      const next = await ok('orchestr_create_workflow', { name: 'Route', workflow_ir: mended.workflow_ir });
      expect(await taken(next.workflow_id, ['order', 'question', 'praise', 'spam'])).toEqual({
        order: ['sales'],
        question: ['support'],
        praise: ['praise'],
        spam: ['rest'],
      });
    });

    it('are named when one is asked for that is not there, and a wire left on one is warned about at saving', async () => {
      const two = await editing({ nodes: [], edges: [] }, [
        {
          op: 'add_node',
          node: {
            id: 'route',
            name: 'Route',
            node_type: 'orchestr:switch',
            parameters: { cases: [when('order'), when('refund')] },
          },
        },
        ...['sales', 'finance', 'rest'].flatMap((id, port) => [say(id), wire(id, port)]),
      ]);
      const refused = await call('orchestr_edit_workflow', {
        workflow_ir: two.workflow_ir,
        ops: [say('more'), wire('more', 3)],
      });
      expect(refused.isError).toBe(true);
      expect(refused.structuredContent?.error).toBe(
        'ops[1] connect: no output 3 on "route" — "Route" has outputs 0 to 2: case 0, case 1, default',
      );

      const composer = await fetch(`${baseUrl}/api/compose/apply-ops`, {
        method: 'POST',
        headers: { authorization: `Bearer ${editKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ ir: two.workflow_ir, ops: [cases('order')] }),
      });
      const answer = (await composer.json()) as { ir: unknown; applied: string[]; warnings: unknown[] };
      expect(answer.applied).toEqual([
        'updated node "route": set parameters cases. The default is now output 1; the wire from output 1 to "Tell finance" now belongs to the default; the wire from output 2 leads nowhere now.',
      ]);

      const saved = await ok('orchestr_create_workflow', { name: 'Shrunk', workflow_ir: answer.ir });
      expect(answer).toMatchObject({ warnings: saved.warnings, ref_warnings: [], may_be_older: false });
      expect((saved.warnings as { code: string; message: string }[]).map((w) => [w.code, w.message])).toEqual(
        [
          [
            'wire_not_followed',
            'The wire from output 2 of "Route" to "Tell rest" isn\'t followed: "Route" has outputs 0 to 1.',
          ],
        ],
      );
      expect(await taken(saved.workflow_id, ['order', 'refund', 'spam'])).toEqual({
        order: ['sales'],
        refund: ['finance'],
        spam: ['finance'],
      });
    });

    it('include no tool: one asked for from a step that is no agent is refused, and one saved long ago is warned about and not run', async () => {
      const tool = { source_node_id: 'one', target_node_id: 'two', port_type: 'tool' };
      const { workflow_ir } = await editing({ nodes: [], edges: [] }, [say('one'), say('two')]);
      const refused = await call('orchestr_edit_workflow', {
        workflow_ir,
        ops: [{ op: 'connect', ...tool }],
      });
      expect(refused.isError).toBe(true);
      expect(refused.structuredContent?.error).toBe(
        'ops[0] connect: only an agent has tools — "one" (text.concat) is not an orchestr:agent; start the tool edge from one, or leave port_type out to run "two" after it',
      );

      const old = { ...workflow_ir, edges: [{ id: 'e', source_port: 0, target_port: 0, ...tool }] };
      const saved = await ok('orchestr_create_workflow', { name: 'Old', workflow_ir: old });
      expect((saved.warnings as { message: string }[]).map((w) => w.message)).toEqual([
        'The tool wire from "Tell one" to "Tell two" isn\'t followed: only an AI Agent has tools, so a run goes on as if it weren\'t there.',
      ]);
      const ways = await taken(saved.workflow_id, ['any']);
      expect(ways.any!.sort()).toEqual(['one', 'two']);
      const mended = await editing(old, [{ op: 'disconnect', ...tool }]);
      expect(mended.workflow_ir.edges).toEqual([]);
    });
  });

  it('takes a fallback as its own description shows it, and says what is wrong with one without spaces', async () => {
    const { tools } = await client.listTools();
    const described = JSON.stringify(
      tools.find(({ name }) => name === 'orchestr_edit_workflow')!.inputSchema,
    );
    const [escaped = ''] = described.match(/\{\{[^}]*\?\?[^}]*\}\}/) ?? [];
    const shown = (JSON.parse(`"${escaped}"`) as string).replace('get_price', 'notify');
    const write = async (text: string) => {
      const ops = [{ op: 'update_node', node_id: 'fallback', parameters: { text } }];
      const { structuredContent } = await call('orchestr_edit_workflow', { workflow_ir: irJson(), ops });
      const { workflow_ir, warnings, ref_warnings } = structuredContent as unknown as EditResult & {
        warnings: unknown[];
        ref_warnings: string[];
      };
      expect(workflow_ir.nodes.find(({ id }) => id === 'fallback')!.parameters.text).toBe(text);
      return [...warnings, ...ref_warnings];
    };
    for (const last of ['"none"', '0', 'notify.old ?? 0']) {
      expect(await write(shown.replace('"none"', last))).toEqual([]);
    }
    const failsToo = (reads: string, instead: string) =>
      expect.objectContaining({
        code: 'reads_failed_step',
        node_id: 'fallback',
        message: `If "notify" fails, "fallback" fails too. "fallback" reads ${reads} from "notify", which failed. ${instead}`,
      });
    expect(await write(shown.replace('"none"', 'notify.old'))).toEqual([
      failsToo(
        '"price" from "notify" and "old"',
        'End with a fixed value, such as ?? "none", to say what to use then.',
      ),
    ]);
    const tight = shown.replace(' ?? ', '??');
    expect(await write(tight)).toEqual([
      `"fallback" uses ${tight}. Put a space on each side of ??: ${shown}`,
    ]);
  });

  it('answers with what a save would newly warn of, how much it warned of before, and why it is refused for as long as it is', async () => {
    const start = node('trigger', 'orchestr:trigger', {}, 0);
    const wait = node('wait', 'orchestr:wait_for_duration', { amount: 2, unit: 'hours' }, 300);
    const waits = {
      ...irJson(),
      nodes: [start, wait],
      edges: [edge({ source_node_id: 'trigger', target_node_id: 'wait' })],
    };
    const told = async (workflow_ir: unknown, ops: unknown[]) => {
      const { structuredContent } = await call('orchestr_edit_workflow', { workflow_ir, ops });
      const { warnings, ref_warnings, may_be_older, older_warnings, errors } = structuredContent!;
      const codes = (warnings as { code: string; node_id: string }[]).map((w) => [w.code, w.node_id]);
      const refused = (errors as { message: string }[]).map((e) => e.message);
      return {
        ir: structuredContent!.workflow_ir,
        codes,
        ref_warnings,
        may_be_older,
        older_warnings,
        refused,
      };
    };
    const say = (id: string, text: string) => ({
      op: 'add_node',
      node: { id, name: id, node_type: 'text.concat', parameters: { texts: [text], separator: '' } },
    });

    const chat = await told(waits, [{ op: 'update_node', node_id: 'trigger', node_type: 'orchestr:chat' }]);
    expect(chat).toMatchObject({
      codes: [['chat_waits_too_long', 'wait']],
      ref_warnings: [],
      may_be_older: false,
      older_warnings: undefined,
      refused: [],
    });
    const next = await told(chat.ir, [
      { op: 'update_node', node_id: 'wait', name: 'Finance decides' },
      say('reply', '{{gone.text}}'),
      { op: 'connect', source_node_id: 'wait', target_node_id: 'reply' },
    ]);
    expect(next).toMatchObject({
      codes: [],
      ref_warnings: [
        '"reply" references {{gone.text}}, but no step "gone" exists — the run would fail there',
      ],
      may_be_older: false,
      older_warnings: '1 older warning remains; orchestr_validate lists it.',
      refused: [],
    });

    const { structuredContent: all } = await call('orchestr_validate', { workflow_ir: next.ir });
    expect(all).toMatchObject({
      warnings: [{ code: 'chat_waits_too_long' }],
      ref_warnings: [expect.any(String)],
    });

    const half = { op: 'add_node', node: { id: 'route', node_type: 'orchestr:switch' } };
    const broken = await told(next.ir, [half]);
    expect(broken).toMatchObject({ codes: [], ref_warnings: [], may_be_older: false });
    const { structuredContent: judged } = await call('orchestr_validate', { workflow_ir: broken.ir });
    expect(broken.refused).toEqual((judged!.errors as { message: string }[]).map((e) => e.message));
    expect(broken.refused).toHaveLength(1);
    const later = await told(broken.ir, [{ op: 'set_meta', name: 'Half done' }]);
    expect(later).toMatchObject({ codes: [], ref_warnings: [], refused: broken.refused });
    const saved = await call('orchestr_create_workflow', { name: 'Half done', workflow_ir: later.ir });
    expect(saved).toMatchObject({ isError: true, structuredContent: { error: broken.refused[0] } });
    expect(await told(broken.ir, [{ op: 'remove_node', node_id: 'route' }])).toMatchObject({
      codes: [['chat_waits_too_long', 'wait']],
      ref_warnings: [],
      may_be_older: true,
      refused: [],
    });
  });

  it('is judged on the composer’s route against what the turn began with, so a repair that didn’t work is still named', async () => {
    const post = async (body: object) => {
      const res = await fetch(`${baseUrl}/api/compose/apply-ops`, {
        method: 'POST',
        headers: { authorization: `Bearer ${editKey}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
    const texts = (text: string) => ({ parameters: { texts: [text], separator: '' } });
    const add = (id: string, text: string) => ({
      op: 'add_node',
      node: { id, name: id, node_type: 'text.concat', ...texts(text) },
    });
    const after = (id: string) => ({ op: 'connect', source_node_id: 'trigger', target_node_id: id });
    const chat = {
      ...irJson(),
      nodes: [
        node('trigger', 'orchestr:chat', {}, 0),
        node('reply', 'text.concat', texts('hi').parameters, 300),
      ],
      edges: [edge({ source_node_id: 'trigger', target_node_id: 'reply' })],
    };
    const codes = ({ body }: { body: Record<string, unknown> }) =>
      (body.warnings as { code: string }[]).map((w) => w.code);

    const broken = await post({ ir: chat, ops: [add('log', '{{gone.x}}'), after('log')] });
    expect([codes(broken), broken.body.ref_warnings]).toEqual([['two_last_steps'], [expect.any(String)]]);
    const { ir, known } = broken.body;
    const swap = [{ op: 'remove_node', node_id: 'log' }, add('note', '{{gone.x}}'), after('note')];
    const mended = await post({ ir, known, ops: swap });
    expect([codes(mended), mended.body.ref_warnings]).toEqual([['two_last_steps'], [expect.any(String)]]);
    expect(mended.body.known).toEqual(known);
    const gone = await post({ ir: mended.body.ir, known, ops: [{ op: 'remove_node', node_id: 'note' }] });
    expect([codes(gone), gone.body.ref_warnings, gone.body.errors]).toEqual([[], [], []]);

    const itself = {
      op: 'add_node',
      node: { id: 'again', node_type: 'orchestr:call_workflow', parameters: { workflow_id: 'w1' } },
    };
    const errorsFor = async (workflow_id: string) =>
      ((await post({ ir: chat, ops: [itself], workflow_id })).body.errors as unknown[]).length;
    expect([await errorsFor('w2'), await errorsFor('w1')]).toEqual([0, 1]);
    const bad = await post({ ir: chat, known: { about: 'all', complete: true }, ops: [after('reply')] });
    expect(bad.status).toBe(400);
  });
});
