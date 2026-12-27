import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { listenOnLoopback } from './support/listen';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const TEST_FERNET_KEY = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';

/** Compiled IR and raw plans both lower onto the ONE DagInterpreter; DBOS off (direct path). */
describe('runs endpoint on the general-DAG engine (e2e, isolated DB)', () => {
  let app: INestApplication;
  let echoServer: Server;
  let echoUrl: string;

  beforeAll(async () => {
    const e2eUrl = await createE2eDatabase(ADMIN_URL);
    echoServer = createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://x');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ path: req.url, token: u.searchParams.get('token') }));
    });
    await new Promise<void>((resolve) => echoServer.listen(0, '127.0.0.1', resolve));
    echoUrl = `http://127.0.0.1:${(echoServer.address() as AddressInfo).port}`;

    process.env.DATABASE_URL = e2eUrl;
    process.env.PGBOSS_ENABLED = 'false';
    process.env.THROTTLE_LIMIT = '10000';
    process.env.MOCK_AUTH = 'true';
    process.env.FERNET_KEY = TEST_FERNET_KEY;

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    await app.init();
    await listenOnLoopback(app);
  }, 30_000);

  afterAll(async () => {
    await app.close();
    await new Promise<void>((resolve, reject) => echoServer.close((e) => (e ? reject(e) : resolve())));
    process.env.DATABASE_URL = ADMIN_URL;
    process.env.MOCK_AUTH = 'false';
  }, 30_000);

  it('DAG path: compiles + runs a linear WorkflowIR (topo order + cross-node ref)', async () => {
    const node = (id: string, url: string) => ({
      id,
      name: id,
      node_type: 'http.send_request',
      type_version: 1,
      parameters: { method: 'GET', url },
      position: { x: 0, y: 0 },
      metadata: {},
    });
    const workflow_ir = {
      version: '1',
      name: 'dag-from-ir',
      description: '',
      nodes: [
        node('use', `${echoUrl}/echo?token={{ $node["fetch"].json.path }}`),
        node('fetch', `${echoUrl}/data`),
      ],
      edges: [
        {
          id: 'e',
          source_node_id: 'fetch',
          source_port: 0,
          target_node_id: 'use',
          target_port: 0,
          port_type: 'main',
        },
      ],
      settings: { execution_order: 'v1', extra: {} },
      metadata: {},
    };
    const res = await request(app.getHttpServer())
      .post('/api/runs/from-ir')
      .send({ workflow_ir })
      .expect(201);
    expect(res.body.outputs.fetch.body.path).toBe('/data');
    expect(res.body.outputs.use.body.token).toBe('/data');
  });

  it('DAG path: webhook trigger + IF + $json routes to exactly one branch (generated shape)', async () => {
    const node = (id: string, node_type: string, parameters: Record<string, unknown>) => ({
      id,
      name: id,
      node_type,
      type_version: 2,
      parameters,
      position: { x: 0, y: 0 },
      metadata: {},
    });
    const edge = (source: string, target: string, port = 0) => ({
      id: `${source}->${target}`,
      source_node_id: source,
      source_port: port,
      target_node_id: target,
      target_port: 0,
      port_type: 'main',
    });
    const workflow_ir = {
      version: '1',
      name: 'dag-branching',
      description: '',
      nodes: [
        node('hook', 'orchestr:webhook', { httpMethod: 'POST', path: 'wf-x' }),
        node('check', 'orchestr:if', { left: '{{ $json.status }}', op: 'eq', right: 'active' }),
        node('active_path', 'http.send_request', {
          method: 'GET',
          url: `=${echoUrl}/echo?token={{ $json.user }}`,
        }),
        node('inactive_path', 'http.send_request', {
          method: 'GET',
          url: `${echoUrl}/echo?token=skipped`,
        }),
      ],
      edges: [edge('hook', 'check'), edge('check', 'active_path'), edge('check', 'inactive_path', 1)],
      settings: { execution_order: 'v1', extra: {} },
      metadata: {},
    };

    const res = await request(app.getHttpServer())
      .post('/api/runs/from-ir')
      .send({ workflow_ir, trigger_payload: { status: 'active', user: 'ada' } })
      .expect(201);
    expect(res.body.outputs.active_path.body.token).toBe('ada');
    expect(res.body.outputs.inactive_path).toBeUndefined();

    const other = await request(app.getHttpServer())
      .post('/api/runs/from-ir')
      .send({ workflow_ir, trigger_payload: { status: 'archived', user: 'ada' } })
      .expect(201);
    expect(other.body.outputs.inactive_path.body.token).toBe('skipped');
    expect(other.body.outputs.active_path).toBeUndefined();
  });

  it('DAG path: error output routes the error lane, skips the main successor, run completes', async () => {
    const concat = (id: string, texts: string[]) => ({
      id,
      name: id,
      node_type: 'text.concat',
      type_version: 1,
      parameters: { texts, separator: '' },
      position: { x: 0, y: 0 },
      metadata: {},
    });
    const workflow_ir = {
      version: '1',
      name: 'dag-error-output',
      description: '',
      nodes: [
        {
          id: 'boom',
          name: 'boom',
          node_type: 'orchestr:code',
          type_version: 1,
          parameters: { language: 'js', code: 'throw new Error("boom failed")' },
          position: { x: 0, y: 0 },
          metadata: {},
        },
        concat('main_after', ['MAIN-RAN']),
        concat('handler', ['handled: ', '{{boom.error.message}}']),
      ],
      edges: [
        {
          id: 'e-main',
          source_node_id: 'boom',
          source_port: 0,
          target_node_id: 'main_after',
          target_port: 0,
          port_type: 'main',
        },
        {
          id: 'e-err',
          source_node_id: 'boom',
          source_port: 0,
          target_node_id: 'handler',
          target_port: 0,
          port_type: 'error',
        },
      ],
      settings: { execution_order: 'v1', extra: {} },
      metadata: {},
    };
    const res = await request(app.getHttpServer())
      .post('/api/runs/from-ir')
      .send({ workflow_ir, run_id: 'dag-error-output-1' })
      .expect(201);
    expect(String(res.body.outputs.handler)).toContain('handled: ');
    expect(res.body.outputs.main_after).toBeUndefined();
    const detail = await request(app.getHttpServer()).get('/api/runs/dag-error-output-1').expect(200);
    expect(detail.body.status).toBe('completed');
  });

  it('DAG path: continue-on-fail tolerates a throw and composes against the captured error', async () => {
    const workflow_ir = {
      version: '1',
      name: 'dag-continue',
      description: '',
      nodes: [
        {
          id: 'boom',
          name: 'boom',
          node_type: 'orchestr:code',
          type_version: 1,
          parameters: { language: 'js', code: 'throw new Error("boom failed")', onError: 'continue' },
          position: { x: 0, y: 0 },
          metadata: {},
        },
        {
          id: 'after',
          name: 'after',
          node_type: 'text.concat',
          type_version: 1,
          parameters: { texts: ['errored: ', '{{boom.error.message}}'], separator: '' },
          position: { x: 0, y: 0 },
          metadata: {},
        },
      ],
      edges: [
        {
          id: 'e',
          source_node_id: 'boom',
          source_port: 0,
          target_node_id: 'after',
          target_port: 0,
          port_type: 'main',
        },
      ],
      settings: { execution_order: 'v1', extra: {} },
      metadata: {},
    };
    const res = await request(app.getHttpServer())
      .post('/api/runs/from-ir')
      .send({ workflow_ir, run_id: 'dag-continue-1' })
      .expect(201);
    expect(res.body.outputs.boom).toEqual({ error: { message: expect.any(String) }, __errored: true });
    expect(String(res.body.outputs.after)).toContain('errored: ');
  });

  it('the wire a save tells you to draw gives a step its value, and runs it no more often than before', async () => {
    const node = (id: string, name: string, node_type: string, parameters: object) => ({
      ...{ id, name, node_type, type_version: 1, parameters },
      ...{ position: { x: 0, y: 0 }, metadata: {} },
    });
    const edge = (source_node_id: string, target_node_id: string) => ({
      ...{ id: `${source_node_id}-${target_node_id}`, source_node_id, target_node_id },
      ...{ source_port: 0, target_port: 0, port_type: 'main' },
    });
    const drawn = (...more: ReturnType<typeof edge>[]) => ({
      ...{ version: '1', name: 'paid orders', description: '' },
      nodes: [
        node('hook', 'New order', 'orchestr:webhook', { httpMethod: 'POST', path: 'paid' }),
        node('paid', 'Paid?', 'orchestr:if', { left: '{{ $json.paid }}', op: 'eq', right: 'yes' }),
        node('price', 'Get price', 'http.send_request', { method: 'GET', url: `${echoUrl}/price` }),
        node('send', 'Send', 'text.concat', { texts: ['Paid at ', '{{price.body.path}}'], separator: '' }),
      ],
      edges: [edge('hook', 'paid'), edge('hook', 'price'), edge('paid', 'send'), ...more],
      ...{ settings: { execution_order: 'v1', extra: {} }, metadata: {} },
    });
    const post = (path: string, body: object) => request(app.getHttpServer()).post(path).send(body);
    const warningsOf = async (workflow_json: object): Promise<string[]> => {
      const { body } = await post('/api/deploy', { workflow_json }).expect(201);
      return (body.warnings as Array<{ message: string }>).map(({ message }) => message);
    };
    const sentBy = async (workflow_ir: object, paid: string): Promise<unknown> => {
      const run = await post('/api/runs/from-ir', { workflow_ir, trigger_payload: { paid } }).expect(201);
      return run.body.outputs.send;
    };

    expect(await warningsOf(drawn())).toEqual([
      '"Send" uses "Get price" but doesn\'t wait for it, so it can fail. Draw a wire from "Get price" to "Paid?", which comes before "Send".',
    ]);
    const wired = drawn(edge('price', 'paid'));
    expect(await warningsOf(wired)).toEqual([]);
    expect([await sentBy(wired, 'yes'), await sentBy(wired, 'no')]).toEqual(['Paid at /price', undefined]);
    // The wire it doesn't name: one straight to the step makes it run whatever the If says.
    expect(await sentBy(drawn(edge('price', 'send')), 'no')).toBe('Paid at /price');
  });

  it('a loop goes through a list typed into its Items, and a save warns of one that can never have a list', async () => {
    const looping = (items: string) => ({
      version: '1',
      name: 'typed list',
      description: '',
      nodes: [
        { id: 'each', name: 'Each order', node_type: 'orchestr:loop', parameters: { items } },
        {
          id: 'say',
          name: 'Say',
          node_type: 'text.concat',
          parameters: { texts: ['hi ', '{{item}}'], separator: '' },
        },
      ].map((step) => ({ ...step, type_version: 1, position: { x: 0, y: 0 }, metadata: {} })),
      edges: [
        {
          id: 'e',
          source_node_id: 'each',
          source_port: 0,
          target_node_id: 'say',
          target_port: 0,
          port_type: 'main',
        },
      ],
      settings: { execution_order: 'v1', extra: {} },
      metadata: {},
    });
    const post = (path: string, body: object) => request(app.getHttpServer()).post(path).send(body);

    const typed = looping('["ana", "ben"]');
    const run = await post('/api/runs/from-ir', { workflow_ir: typed, run_id: 'dag-typed-list' }).expect(201);
    expect(run.body.outputs.each).toEqual([{ say: 'hi ana' }, { say: 'hi ben' }]);
    const saved = await post('/api/deploy', { workflow_json: typed }).expect(201);
    expect(saved.body.warnings).toEqual([]);

    const never = await post('/api/deploy', { workflow_json: looping('ana, ben') }).expect(201);
    expect(never.body.warnings).toEqual([
      expect.objectContaining({ code: 'loop_without_list', node_id: 'each', node_name: 'Each order' }),
    ]);
  });

  it('a step after a loop waits for its own source when its edge has the id of the edge into the loop body', async () => {
    const say = (id: string, texts: string[]) => ({
      op: 'add_node',
      node: { id, node_type: 'text.concat', parameters: { texts, separator: '' } },
    });
    const connect = (source: string, target: string, source_port = 0) => ({
      op: 'connect',
      source_node_id: source,
      target_node_id: target,
      source_port,
    });
    const built = await request(app.getHttpServer())
      .post('/api/compose/apply-ops')
      .send({
        ir: null,
        ops: [
          {
            op: 'add_node',
            node: {
              id: 'list',
              node_type: 'orchestr:code',
              parameters: { language: 'js', code: 'return [1, 2];' },
            },
          },
          {
            op: 'add_node',
            node: { id: 'loop', node_type: 'orchestr:loop', parameters: { items: '{{list}}' } },
          },
          say('send-mail', ['one']),
          say('loop-send', ['all sent']),
          say('mail', ['after: ', '{{loop-send}}']),
          connect('list', 'loop'),
          connect('loop', 'send-mail'),
          connect('loop', 'loop-send', 1),
          connect('loop-send', 'mail'),
        ],
      })
      .expect(201);
    const ids = (built.body.ir.edges as Array<{ id: string }>).map((e) => e.id);
    expect(ids).toEqual(['e-list-loop', 'e-loop-send-mail', 'e-loop-p1-loop-send', 'e-loop-send-mail']);

    const res = await request(app.getHttpServer())
      .post('/api/runs/from-ir')
      .send({ workflow_ir: built.body.ir, run_id: 'dag-repeated-edge-id' })
      .expect(201);
    expect(res.body.outputs.mail).toBe('after: all sent');
    expect((res.body.trace as Array<{ node: string }>).map((t) => t.node)).toEqual([
      'list',
      'send-mail',
      'send-mail',
      'loop-send',
      'mail',
    ]);
  });

  it('DAG path: a raw POST /runs plan (nested-tree) lowers through runPlanToDag onto the one engine', async () => {
    // A client-supplied nested-tree RunPlan is lowered to a DagPlan and runs on the same engine.
    const plan = {
      id: 'raw',
      nodes: [
        {
          kind: 'action',
          id: 'hello',
          actionId: 'text.concat',
          props: { texts: ['Hello ', 'DAG'], separator: '' },
        },
      ],
    };
    const res = await request(app.getHttpServer()).post('/api/runs').send({ plan }).expect(201);
    expect(res.body.outputs.hello).toBe('Hello DAG');
  });
});
