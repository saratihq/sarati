import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage } from '@nestjs/throttler';
import { type FetchLike, guardedFetch } from '@sarati/actions-sdk';
import { Client } from 'pg';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { ShuttingDown } from '../src/common/shutdown-deadline';
import { DbosRuntime } from '../src/dbos/dbos-runtime';
import { ConnectionsService, KEY_CHECK_FETCH } from '../src/connections/connections.service';
import { OrgManagementService } from '../src/orgs/org-management.service';
import { SDK_ACTIONS_FETCH } from '../src/providers/sdk-actions.provider';
import type { AgainOffer } from '../src/run-again/offer';
import { uncountedFailure } from '../src/runs/failed-run-counter';
import { RunReaperService } from '../src/runs/run-reaper.service';
import { RunsService } from '../src/runs/runs.service';
import {
  AGENT_MODEL_CALL,
  type AgentModelPort,
  type ModelCallRequest,
  type ModelTurn,
} from '../src/runtime/agent';
import { type Account, addMember, insertAccount } from './support/accounts';
import { insertApiKey } from './support/api-keys';
import { ir, irNode } from './support/golden-docs';
import { chain, edgeOn, until } from './support/limits-fixture';
import { listenOnLoopback } from './support/listen';
import { waitingIn } from './support/lock-probes';
import { REFUSING_PORT } from './support/service-process';
import { ADMIN_URL, createE2eDatabase, withDatabase } from './support/test-db';

const SECRET_KEY = 'an-e2e-secret-key-for-running-again';
const HANGS_UP = -1;

/** An app that answers 200, or what `says` holds for a path, once what `holds` has for it is over, and counts what it was sent. */
class App {
  readonly says = new Map<string, number>();
  readonly holds = new Map<string, Promise<void>>();
  readonly bodies = new Map<string, unknown[]>();
  readonly keys = new Map<string, unknown[]>();
  /** The bytes a path answers with, beside where it is. */
  readonly returns = new Map<string, number>();
  private readonly server = createServer((req, res) => {
    let text = '';
    req.on('data', (part: Buffer) => (text += part.toString()));
    req.on('end', () => {
      const path = req.url!;
      this.bodies.set(path, [...(this.bodies.get(path) ?? []), text ? JSON.parse(text) : null]);
      this.keys.set(path, [...(this.keys.get(path) ?? []), req.headers['idempotency-key']]);
      const status = this.says.get(path) ?? 200;
      if (status === HANGS_UP) return void req.socket.destroy();
      const rows = 'x'.repeat(this.returns.get(path) ?? 0);
      const answer = () =>
        res
          .writeHead(status, { 'content-type': 'application/json' })
          .end(JSON.stringify({ at: path, ...(rows ? { rows } : {}) }));
      void (this.holds.get(path) ?? Promise.resolve()).then(answer);
    });
  });

  get base(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  count(path: string): number {
    return this.bodies.get(path)?.length ?? 0;
  }
  listen(): Promise<void> {
    return new Promise((ready) => this.server.listen(0, '127.0.0.1', ready));
  }
  close(): Promise<unknown> {
    this.server.closeAllConnections();
    return new Promise((closed) => this.server.close(closed));
  }
}

/** A model that asks for its tools one after the other, and is out of order while `down`. */
class Model implements AgentModelPort {
  down = true;
  readonly asked: ModelCallRequest[] = [];

  call(asked: ModelCallRequest): Promise<ModelTurn> {
    this.asked.push({ ...asked, messages: [...asked.messages] });
    const answered = asked.messages.filter(({ role }) => role === 'tool').length;
    const tool = asked.tools[answered];
    if (tool) return Promise.resolve({ toolCalls: [{ id: `c${answered}`, name: tool.name, input: {} }] });
    if (this.down) return Promise.reject(new Error('the model is out of order'));
    return Promise.resolve({ text: 'all done', toolCalls: [] });
  }
  askAgainIn(): null {
    return null;
  }
}

/** Airtable at its own address, which knows only the keys in `good`; every other address is asked itself. */
class Airtable {
  readonly good = new Set<string>();
  /** The account of each key that isn't of the usual one. */
  readonly others = new Map<string, string>();
  /** The key each record was sent with, and what it was answered. */
  readonly records: Array<[key: string, status: number]> = [];

  readonly fetch: FetchLike = async (input, init) => {
    const { hostname, pathname } = new URL(String(input));
    if (hostname !== 'api.airtable.com') return guardedFetch(input, init);
    const key = new Headers(init?.headers).get('authorization')?.split(' ').at(-1) ?? '';
    const status = this.good.has(key) ? 200 : 401;
    if (pathname.endsWith('/Orders')) this.records.push([key, status]);
    if (status === 401) return Response.json({ error: { type: 'AUTHENTICATION_REQUIRED' } }, { status });
    const id = this.others.get(key) ?? 'usr1';
    return Response.json({ id, email: `${id}@e2e.local`, createdTime: '', fields: {} });
  };
}

describe('running a failed run again (e2e, isolated DB, DBOS on)', () => {
  const told = new App();
  const model = new Model();
  const airtable = new Airtable();
  let app: INestApplication;
  let db: Client;
  let dbos: Client;
  let owner: Account;
  let editor: Account;
  let viewer: Account;
  let org: string;
  let n = 0;

  const http = (): ReturnType<typeof request> => request(app.getHttpServer());
  const as = (who: string, sent: request.Test): request.Test =>
    sent.set('Authorization', `Bearer ${who}`).set('X-Org-Id', org);
  const post = (path: string, body: object, who = owner.session): request.Test =>
    as(who, http().post(path)).send(body);
  const get = (path: string, who = owner.session): request.Test => as(who, http().get(path));

  const hook = irNode('trigger', 'orchestr:webhook', {});
  const send = (at: string, id: string, body: object = {}) =>
    irNode(id, 'http.send_request', { method: 'POST', url: `${told.base}/${at}/${id}`, body });
  const doc = (nodes: unknown[], edges: unknown[], name = `flow ${++n}`) => ({ ...ir(nodes, edges), name });

  const deploy = async (drawn: object): Promise<string> =>
    (await post('/api/deploy', { workflow_json: drawn }).expect(201)).body.workflow_id as string;
  const publish = async (workflow: string, drawn: object): Promise<void> => {
    await post(`/api/workflows/${workflow}/commit`, { workflow_ir: drawn }).expect(201);
    await post(`/api/workflows/${workflow}/publish`, {}).expect(201);
  };

  interface Run {
    id: string;
    run_id: string;
    status: string;
    source: string;
    started_by_kind: string | null;
    started_by_id: string | null;
    answered_by: string | null;
  }
  const runsOf = async (workflow: string): Promise<Run[]> =>
    (
      await db.query<Run>(
        `SELECT id, run_id, status, source, started_by_kind, started_by_id, answered_by FROM runtime_runs WHERE workflow_id = $1 ORDER BY started_at, id`,
        [workflow],
      )
    ).rows;
  const reaches = async (workflow: string, status: string, nth = 0): Promise<Run> => {
    await until(async () => (await runsOf(workflow))[nth]?.status === status, `run ${nth} ${status}`);
    return (await runsOf(workflow))[nth]!;
  };
  /** Sends the workflow an event and gives the run it failed in. */
  const failed = async (workflow: string, event: object = {}, answer = 202): Promise<Run> => {
    const nth = (await runsOf(workflow)).length;
    await http().post(`/api/hooks/${workflow}/production`).send(event).expect(answer);
    return reaches(workflow, 'error', nth);
  };

  const offered = async (run: Run, who = owner.session): Promise<AgainOffer> =>
    (await get(`/api/runs/${encodeURIComponent(run.id)}/again`, who).expect(200)).body as AgainOffer;
  const press = (
    run: Run,
    version_id: string | null,
    from = 'failure',
    who = owner.session,
    variables: string[] = [],
  ): request.Test =>
    post(`/api/runs/${encodeURIComponent(run.id)}/again`, { version_id, from, variables }, who);
  /** Goes on with the version offered first, and gives the new run once it has `status`. */
  const goesOn = async (workflow: string, run: Run, status = 'completed', nth = 1): Promise<Run> => {
    const [{ version_id, variables }] = (await offered(run)).versions as [AgainOffer['versions'][number]];
    await press(run, version_id, 'failure', owner.session, variables).expect(201);
    return reaches(workflow, status, nth);
  };
  const stepsOf = async (run: Run): Promise<Record<string, { status: string; taken_over: boolean }>> => {
    const { body } = await get(`/api/runs/${run.run_id}`).expect(200);
    const steps = body.steps as Array<{ step_key: string; status: string; taken_over: boolean }>;
    return Object.fromEntries(
      steps.map(({ step_key, status, taken_over }) => [step_key, { status, taken_over }]),
    );
  };
  const roundsOf = async ({ run_id }: Run, loop: string, rounds: number[]): Promise<unknown> =>
    (await post(`/api/runs/${run_id}/loop-rounds`, { loop, rounds }).expect(200)).body as unknown;
  const productionOf = async (): Promise<string> =>
    (
      await db.query<{ id: string }>(
        `SELECT id FROM environments WHERE org_id = $1 AND name = 'production'`,
        [org],
      )
    ).rows[0]!.id;
  const turn = (workflow: string, on: boolean) =>
    as(owner.session, http().put(`/api/workflows/${workflow}/switch`))
      .send({ on })
      .expect(200);
  /** A run that did its first step, and then failed as Airtable refused `key`, which production uses. */
  const refusedKey = async (at: string, key: string) => {
    airtable.good.add(key);
    const { body: connection } = await post('/api/connections', {
      provider: 'airtable',
      credential: { value: key },
      display_name: 'Work',
    }).expect(201);
    await post(`/api/connections/${connection.id}/test`, {}).expect(200);
    const slot = `/api/environments/${await productionOf()}/slots/airtable`;
    await as(owner.session, http().put(slot)).send({ connection_id: connection.id }).expect(200);
    const record = { baseId: 'app1', tableId: 'Orders', fields: { Order: '{{trigger.body.order}}' } };
    const nodes = [
      hook,
      send(at, 'first'),
      irNode('file', 'airtable.create_record', record),
      send(at, 'last'),
    ];
    const workflow = await deploy(doc(nodes, chain(['trigger', 'first', 'file', 'last'])));
    airtable.good.delete(key);
    return { connection: connection.id as string, workflow, run: await failed(workflow, { order: 3 }) };
  };
  const PLAIN = { changed: [], added: [], gone: [], asked_again: [] };

  beforeAll(async () => {
    await told.listen();
    const url = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: url });
    await db.connect();
    Object.assign(process.env, {
      DATABASE_URL: url,
      SECRET_KEY,
      PGBOSS_ENABLED: 'false',
      THROTTLE_LIMIT: '10000',
      MOCK_AUTH: 'false',
      DBOS_ENABLED: 'true',
      DRIFT_POLL_INTERVAL_SECONDS: '0',
      ORCHESTR_HTTP_ALLOWED_HOSTS: '127.0.0.1',
      RUN_MAX_STEPS: '40',
    });
    owner = await insertAccount(db, 'owner', SECRET_KEY);
    editor = await insertAccount(db, 'editor', SECRET_KEY);
    viewer = await insertAccount(db, 'viewer', SECRET_KEY);
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AGENT_MODEL_CALL)
      .useValue(model)
      .overrideProvider(SDK_ACTIONS_FETCH)
      .useValue(airtable.fetch)
      .overrideProvider(KEY_CHECK_FETCH)
      .useValue(airtable.fetch)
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
    dbos = new Client({ connectionString: withDatabase(url, `${new URL(url).pathname.slice(1)}_dbos`) });
    await dbos.connect();
    org = (await app.get(OrgManagementService).createOrg(owner.id, 'Again')).id;
    await addMember(db, org, editor.id, 'member');
    await addMember(db, org, viewer.id, 'viewer');
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await db?.end();
    await dbos?.end();
    await told.close();
    delete process.env.ORCHESTR_HTTP_ALLOWED_HOSTS;
    delete process.env.RUN_MAX_STEPS;
    process.env.DATABASE_URL = ADMIN_URL;
    process.env.DBOS_ENABLED = 'false';
  }, 30_000);

  it('goes on from the step that failed, and does nothing twice that was done', async () => {
    const workflow = await deploy(
      doc(
        [
          hook,
          send('plain', 'read'),
          send('plain', 'charge'),
          send('plain', 'mail', { to: '{{charge.body.at}}' }),
        ],
        chain(['trigger', 'read', 'charge', 'mail']),
      ),
    );
    told.says.set('/plain/mail', 422);
    const run = await failed(workflow, { order: 1 });
    expect(await offered(run)).toEqual({
      refusal: null,
      at_work: [],
      versions: [
        {
          ...{ version_id: expect.any(String) as string, version_number: 1, live: true, goes_on: PLAIN },
          ...{ in_the_way: null, variables: [], cannot_start: null },
        },
      ],
      done: [
        { name: 'read', rounds: null },
        { name: 'charge', rounds: null },
      ],
      from: { name: 'mail', round: null },
      ...{ failed: [], unsure: [], called: [], agents: [], other_account: [] },
    });

    told.says.delete('/plain/mail');
    const next = await goesOn(workflow, run);
    expect(['read', 'charge', 'mail'].map((id) => told.count(`/plain/${id}`))).toEqual([1, 1, 2]);
    expect(told.bodies.get('/plain/mail')).toEqual([{ to: '/plain/charge' }, { to: '/plain/charge' }]);
    expect(next).toMatchObject({ source: 'webhook', started_by_kind: 'person', started_by_id: owner.id });
    expect(await stepsOf(next)).toEqual({
      read: { status: 'completed', taken_over: true },
      charge: { status: 'completed', taken_over: true },
      mail: { status: 'completed', taken_over: false },
    });

    const link = ({ run_id, status }: Run) => ({ run_id, status, started_at: expect.any(String) as string });
    const [older, newer] = await Promise.all([run, next].map(({ run_id }) => get(`/api/runs/${run_id}`)));
    expect(older!.body).toMatchObject({ again_of: null, run_again: link(next) });
    expect(newer!.body).toMatchObject({ again_of: link(run), run_again: null });
  }, 60_000);

  it('goes on past a step that is done and read one beside it, which it now comes before', async () => {
    const workflow = await deploy(
      doc(
        [
          hook,
          send('abreast', 'late'),
          send('abreast', 'reads', { to: '{{quick.body.at}}' }),
          send('abreast', 'first'),
          send('abreast', 'quick'),
          send('abreast', 'mail'),
        ],
        [...chain(['trigger', 'late', 'reads', 'mail']), ...chain(['trigger', 'first', 'quick'])],
      ),
    );
    told.holds.set(
      '/abreast/late',
      until(() => Promise.resolve(told.count('/abreast/quick') > 0), 'the step beside').then(
        () => new Promise((passed) => setTimeout(passed, 500)),
      ),
    );
    told.says.set('/abreast/mail', 422);
    const run = await failed(workflow);
    told.says.delete('/abreast/mail');
    await goesOn(workflow, run);
    const sent = ['late', 'reads', 'first', 'quick', 'mail'].map((id) => told.count(`/abreast/${id}`));
    expect(sent).toEqual([1, 1, 1, 1, 2]);
    expect(told.bodies.get('/abreast/reads')).toEqual([{ to: '/abreast/quick' }]);
  }, 60_000);

  it('runs a run again once: a second press is told of the run there is', async () => {
    const workflow = await deploy(doc([hook, send('once', 'mail')], chain(['trigger', 'mail'])));
    told.says.set('/once/mail', 422);
    const run = await failed(workflow);
    const [version] = (await offered(run)).versions;
    const answers = await Promise.all([1, 2, 3].map(() => press(run, version!.version_id, 'beginning')));
    expect(answers.map(({ status }) => status).sort()).toEqual([201, 409, 409]);
    const next = await reaches(workflow, 'error', 1);
    const late = await press(run, version!.version_id).expect(409);
    expect(late.body).toMatchObject({ code: 'run_again_already', run_id: next.run_id });
    expect(await runsOf(workflow)).toHaveLength(2);
    expect((await offered(run)).refusal).toBe('again');
    // The one that failed since has the button now.
    expect(await offered(next)).toMatchObject({ refusal: null, from: { name: 'mail' } });
  }, 60_000);

  it('takes over what the run before the last one did too', async () => {
    const workflow = await deploy(
      doc(
        [hook, send('thrice', 'a'), send('thrice', 'b'), send('thrice', 'c')],
        chain(['trigger', 'a', 'b', 'c']),
      ),
    );
    told.says.set('/thrice/b', 422).set('/thrice/c', 422);
    const first = await failed(workflow);
    told.says.delete('/thrice/b');
    const second = await goesOn(workflow, first, 'error');
    told.says.delete('/thrice/c');
    expect((await offered(second)).done.map(({ name }) => name)).toEqual(['a', 'b']);
    await goesOn(workflow, second, 'completed', 2);
    expect(['a', 'b', 'c'].map((id) => told.count(`/thrice/${id}`))).toEqual([1, 2, 2]);
  }, 60_000);

  it('names what the run before the last one began, though the last never came to it, and asks for no more', async () => {
    const old = ['a', 'charge', 'mail'];
    const drawn = (...ids: string[]) =>
      doc(
        [hook, ...ids.map((id) => send('third', id))],
        chain(['trigger', ...ids.filter((id) => id !== 'charge')]).concat(edgeOn('a', 'charge')),
      );
    const workflow = await deploy(drawn(...old));
    told.says.set('/third/charge', HANGS_UP).set('/third/mail', 422).set('/third/new', 422);
    const first = await failed(workflow);
    const unsure = [{ name: 'charge', app: 'HTTP', no_answer: true, too_large: false }];
    expect(await offered(first)).toMatchObject({ done: [{ name: 'a' }], unsure });
    await publish(workflow, drawn('new', ...old));
    const second = await goesOn(workflow, first, 'error');
    const sent = told.count('/third/charge');
    expect(await offered(second)).toMatchObject({ done: [{ name: 'a' }], from: { name: 'new' }, unsure });
    for (const id of ['new', ...old]) told.says.delete(`/third/${id}`);
    await goesOn(workflow, second, 'completed', 2);
    expect(['a', 'new', 'mail'].map((id) => told.count(`/third/${id}`))).toEqual([1, 2, 2]);
    // Asked again, and as the same request: the app can tell that it has it.
    expect(told.count('/third/charge')).toBe(sent + 1);
    expect(new Set(told.keys.get('/third/charge')).size).toBe(1);
  }, 60_000);

  it('goes on with the version that is live now, and says what was changed since', async () => {
    const before = [hook, send('live', 'charge'), send('live', 'wrong')];
    const workflow = await deploy(doc(before, chain(['trigger', 'charge', 'wrong'])));
    told.says.set('/live/wrong', 404);
    const run = await failed(workflow);
    const now = [hook, send('live', 'charge', { euro: 2 }), send('live', 'note'), send('live', 'right')];
    await publish(workflow, doc(now, chain(['trigger', 'charge', 'note', 'right'])));
    const { versions, from } = await offered(run);
    expect(from).toEqual({ name: 'wrong', round: null });
    expect(versions).toMatchObject([
      {
        ...{ version_number: 2, live: true, in_the_way: null },
        goes_on: { changed: ['charge'], added: ['note', 'right'], gone: ['wrong'], asked_again: [] },
      },
      { version_number: 1, live: false, goes_on: PLAIN },
    ]);
    const next = await goesOn(workflow, run);
    expect(Object.keys(await stepsOf(next)).sort()).toEqual(['charge', 'note', 'right']);
    expect(['charge', 'note', 'right', 'wrong'].map((id) => told.count(`/live/${id}`))).toEqual([1, 1, 1, 1]);
  }, 60_000);

  it('starts from the beginning when it is asked to, with the event it had', async () => {
    const said = send('anew', 'say', { order: '{{trigger.body.order}}' });
    const workflow = await deploy(doc([hook, said, send('anew', 'mail')], chain(['trigger', 'say', 'mail'])));
    told.says.set('/anew/mail', 422);
    const run = await failed(workflow, { order: 7 });
    told.says.delete('/anew/mail');
    const [version] = (await offered(run)).versions;
    await press(run, version!.version_id, 'beginning').expect(201);
    expect(await stepsOf(await reaches(workflow, 'completed', 1))).toMatchObject({
      say: { taken_over: false },
    });
    expect(told.bodies.get('/anew/say')).toEqual([{ order: 7 }, { order: 7 }]);
  }, 60_000);

  it('names each step that may have worked, and none the app refused', async () => {
    const both = [hook, send('unsure', 'gone'), send('unsure', 'broken'), send('unsure', 'refused')];
    const ways = ['gone', 'broken', 'refused'].map((id) => edgeOn('trigger', id));
    const workflow = await deploy(doc(both, ways));
    told.says.set('/unsure/gone', HANGS_UP).set('/unsure/broken', 502).set('/unsure/refused', 422);
    const { unsure, done } = await offered(await failed(workflow));
    expect(done).toEqual([]);
    expect(unsure).toEqual([
      { name: 'gone', app: 'HTTP', no_answer: true, too_large: false },
      { name: 'broken', app: 'HTTP', no_answer: false, too_large: false },
    ]);
  }, 60_000);

  it('says of a step that returned too much that it worked, and runs it again once it returns less', async () => {
    const drawn = [hook, send('much', 'first'), send('much', 'export')];
    const workflow = await deploy(doc(drawn, chain(['trigger', 'first', 'export'])));
    told.returns.set('/much/export', 5 * 1024 * 1024);
    const run = await failed(workflow);
    expect(await offered(run)).toMatchObject({
      ...{ done: [{ name: 'first' }], from: { name: 'export' } },
      unsure: [{ name: 'export', app: 'HTTP', no_answer: false, too_large: true }],
    });
    told.returns.delete('/much/export');
    await goesOn(workflow, run);
    expect(['first', 'export'].map((id) => told.count(`/much/${id}`))).toEqual([1, 2]);
  }, 60_000);

  it('sends a request that got no answer with the same key again, and a refused or a changed one with its own', async () => {
    const drawn = (euro: number) =>
      doc(
        [hook, send('key', 'same'), send('key', 'other', { euro }), send('key', 'refused')],
        ['same', 'other', 'refused'].map((id) => edgeOn('trigger', id)),
      );
    const workflow = await deploy(drawn(1));
    told.says.set('/key/same', HANGS_UP).set('/key/other', HANGS_UP).set('/key/refused', 422);
    const run = await failed(workflow);
    await publish(workflow, drawn(2));
    for (const id of ['same', 'other', 'refused']) told.says.delete(`/key/${id}`);
    await goesOn(workflow, run);
    const keysOf = (id: string) => new Set(told.keys.get(`/key/${id}`));
    expect(told.count('/key/same')).toBeGreaterThan(1);
    expect(['same', 'other', 'refused'].map((id) => keysOf(id).size)).toEqual([1, 2, 2]);
  }, 60_000);

  it('only starts over where a step did its work and failed all the same', async () => {
    const workflow = await deploy(
      doc([hook, send('kept', 'first'), send('kept', 'large')], chain(['trigger', 'first', 'large'])),
    );
    told.says.set('/kept/large', 422);
    const run = await failed(workflow);
    // As one whose answer took its run's data over the 64 MB a run may hold.
    const { rowCount } = await dbos.query(
      `UPDATE dbos.operation_outputs SET error = NULL, output = (
         SELECT replace(output, '/kept/first', repeat('x', 65 * 1024 * 1024)) FROM dbos.operation_outputs
          WHERE workflow_uuid = $1 AND function_name LIKE 'step|%:first')
        WHERE workflow_uuid = $1 AND function_name LIKE 'step|%:large'`,
      [run.id],
    );
    expect(rowCount).toBe(1);
    const { versions, ...rest } = await offered(run);
    // It did its work, so it happens twice.
    expect(rest).toMatchObject({ refusal: null, done: [{ name: 'first' }, { name: 'large' }], from: null });
    expect(versions).toMatchObject([
      { goes_on: null, in_the_way: { why: 'too_large', step: 'large', rounds: null } },
    ]);
    const answer = await press(run, versions[0]!.version_id).expect(409);
    expect(answer.body).toMatchObject({ code: 'run_again_cannot_go_on' });
  }, 60_000);

  it("goes on at the loop's round that failed, over the list it began with", async () => {
    const loop = irNode('each', 'orchestr:loop', { items: '{{trigger.body.rows}}' });
    const sent = irNode('send', 'http.send_request', {
      method: 'POST',
      url: `${told.base}/loop/{{item}}`,
      body: {},
    });
    const nodes = [hook, loop, sent, send('loop', 'after')];
    const wires = [edgeOn('trigger', 'each'), edgeOn('each', 'send', 0), edgeOn('each', 'after', 1)];
    const workflow = await deploy(doc(nodes, wires));
    told.says.set('/loop/c', 422);
    const run = await failed(workflow, { rows: ['a', 'b', 'c', 'd'] });
    expect(await offered(run)).toMatchObject({
      done: [{ name: 'each', rounds: 2 }],
      from: { name: 'send', round: 3 },
    });
    told.says.delete('/loop/c');
    await publish(
      workflow,
      doc([hook, { ...loop, parameters: { items: '{{trigger.body.others}}' } }, ...nodes.slice(2)], wires),
    );
    const { versions } = await offered(run);
    expect(versions).toMatchObject([
      { live: true, goes_on: null, in_the_way: { why: 'changed', step: 'each', rounds: 3 } },
      { live: false, goes_on: PLAIN, in_the_way: null },
    ]);
    const refused = await press(run, versions[0]!.version_id).expect(409);
    expect(refused.body).toMatchObject({ code: 'run_again_cannot_go_on' });
    await press(run, versions[1]!.version_id).expect(201);
    await reaches(workflow, 'completed', 1);
    expect(['a', 'b', 'c', 'd', 'after'].map((id) => told.count(`/loop/${id}`))).toEqual([1, 1, 2, 1, 1]);
  }, 60_000);

  it('goes on with the new key where the app refused the one it had, and leaves alone what was done', async () => {
    const { connection, workflow, run } = await refusedKey('key', 'old-key');
    const refusedIn = async ({ run_id }: Run) => {
      const { steps } = (await get(`/api/runs/${run_id}`).expect(200)).body as {
        steps: Array<{ step_key: string; refused_key: { replaced: boolean } | null }>;
      };
      return steps.map(({ step_key, refused_key }) => [step_key, refused_key?.replaced ?? null]);
    };
    expect(await refusedIn(run)).toEqual([
      ['first', null],
      ['file', false],
    ]);
    expect(await offered(run)).toMatchObject({
      done: [{ name: 'first' }],
      from: { name: 'file' },
      unsure: [],
    });

    airtable.good.add('new-key');
    await post(`/api/connections/${connection}/key`, { credential: { value: 'new-key' } }).expect(200);
    expect((await refusedIn(run)).at(-1)).toEqual(['file', true]);
    expect((await offered(run)).other_account).toEqual([]);
    const again = await goesOn(workflow, run);
    expect(airtable.records).toEqual([
      ['old-key', 401],
      ['new-key', 200],
    ]);
    expect(['first', 'last'].map((id) => told.count(`/key/${id}`))).toEqual([1, 1]);
    expect(await stepsOf(again)).toEqual({
      first: { status: 'completed', taken_over: true },
      file: { status: 'completed', taken_over: false },
      last: { status: 'completed', taken_over: false },
    });
    expect((await refusedIn(again)).map(([, refused]) => refused)).toEqual([null, null, null]);
  }, 60_000);

  it("says that the key may be another account's now, to whoever asks, and goes on all the same", async () => {
    const { connection, workflow, run } = await refusedKey('other', 'test-key');
    expect((await offered(run)).other_account).toEqual([]);
    airtable.good.add('live-key');
    airtable.others.set('live-key', 'usr2');
    const key = { credential: { value: 'live-key' }, confirmed: 'CONFIRM_ACCOUNT:usr2' };
    await post(`/api/connections/${connection}/key`, key).expect(200);
    expect((await offered(run, editor.session)).other_account).toEqual(['Airtable']);
    await goesOn(workflow, run);
    expect(airtable.records.slice(-2)).toEqual([
      ['test-key', 401],
      ['live-key', 200],
    ]);
    expect(told.count('/other/first')).toBe(1);
  }, 60_000);

  it('tells of the rounds of a loop whose list the run before it had made, however long that is', async () => {
    // Far more than the 16,000 characters a step's row keeps of what it returned.
    const js = `return [0, 1, 2, 3, 4].map((i) => ({ i, email: 'c' + i + '@e2e.local', note: 'x'.repeat(5000) }));`;
    const url = `${told.base}/rounds/{{item.i}}`;
    const nodes = [
      hook,
      irNode('get', 'orchestr:code', { language: 'js', code: js }),
      irNode('each', 'orchestr:loop', { items: '{{get}}' }),
      irNode('send', 'http.send_request', { method: 'POST', url, body: {} }),
    ];
    const workflow = await deploy(doc(nodes, chain(['trigger', 'get', 'each', 'send'])));
    told.says.set('/rounds/2', 422);
    const run = await failed(workflow);
    told.says.delete('/rounds/2');
    const all = { rounds: 5, words: { 0: 'c0@e2e.local', 4: 'c4@e2e.local' } };
    expect(await roundsOf(run, 'each', [0, 4])).toEqual(all);
    expect(await roundsOf(await goesOn(workflow, run), 'each', [0, 4])).toEqual(all);
  }, 60_000);

  it('goes on after the limit of steps ended it, which sent nothing, with as many steps again', async () => {
    const rows = Array.from({ length: 50 }, (_, i) => `row${i}`);
    const loop = irNode('each', 'orchestr:loop', { items: '{{trigger.body.rows}}' });
    const body = irNode('send', 'http.send_request', {
      method: 'POST',
      url: `${told.base}/limit/{{item}}`,
      body: {},
    });
    const wires = [edgeOn('trigger', 'each'), edgeOn('each', 'send', 0)];
    const workflow = await deploy(doc([hook, loop, body], wires));
    const run = await failed(workflow, { rows });
    expect(await offered(run)).toMatchObject({
      done: [{ name: 'each', rounds: 40 }],
      from: { name: 'send', round: 41 },
      unsure: [],
    });
    await goesOn(workflow, run);
    expect(rows.map((row) => told.count(`/limit/${row}`))).toEqual(rows.map(() => 1));
  }, 60_000);

  it('goes on in the middle of an AI Agent, whose finished calls are not made again', async () => {
    const agent = irNode('agent', 'orchestr:agent', {
      model: { provider: 'openai', model: 'any' },
      input: 'go',
      max_steps: 5,
    });
    const tools = ['ticket', 'lost', 'refused', 'invite'];
    const nodes = [hook, agent, ...tools.map((id) => send('agent', id))];
    told.says.set('/agent/lost', HANGS_UP).set('/agent/refused', 422);
    const workflow = await deploy(
      doc(nodes, [edgeOn('trigger', 'agent'), ...tools.map((id) => edgeOn('agent', id, 0, 'tool'))]),
    );
    model.down = true;
    const run = await failed(workflow);
    const { agents, unsure, from } = await offered(run);
    expect(from).toEqual({ name: 'agent', round: null });
    expect(unsure).toEqual([{ name: 'lost', app: 'HTTP', no_answer: true, too_large: false }]);
    expect(agents).toEqual([{ name: 'agent', parts: ['ticket', 'invite'] }]);
    model.down = false;
    const askedBefore = model.asked.length;
    await goesOn(workflow, run);
    expect(tools.map((id) => told.count(`/agent/${id}`))).toEqual([1, 1, 1, 1]);
    expect(model.asked.length - askedBefore).toBe(1);
    expect(model.asked.at(-1)!.messages.filter(({ role }) => role === 'tool')).toHaveLength(4);
  }, 60_000);

  it('leaves an AI Agent that is over alone, though it may do more now and its tool has another name', async () => {
    const drawing = (max_steps: number, tool: string) => {
      const agent = irNode('agent', 'orchestr:agent', {
        ...{ model: { provider: 'openai', model: 'any' }, input: 'go', max_steps },
      });
      const nodes = [hook, agent, { ...send('over', 'ticket'), name: tool }, send('over', 'answer')];
      const wires = [edgeOn('trigger', 'agent'), edgeOn('agent', 'ticket', 0, 'tool')];
      const caught = [edgeOn('agent', 'told', 0, 'error'), edgeOn('told', 'mail')];
      const text = { said: '{{agent.steps.1.output.body.at}}' };
      return doc(
        [...nodes, send('over', 'told'), send('over', 'mail', text)],
        [...wires, edgeOn('agent', 'answer'), ...caught],
      );
    };
    model.down = false;
    const workflow = await deploy(drawing(1, 'ticket'));
    told.says.set('/over/mail', 422);
    const run = await failed(workflow);
    const askedBefore = model.asked.length;
    const credential = { api_key: 'sk-test' };
    const { id } = await app
      .get(ConnectionsService)
      .createToken(owner.id, { provider: 'openai', credential });
    await db.query(
      `INSERT INTO environment_connections (environment_id, app, connection_id)
       SELECT id, 'openai', $2 FROM environments WHERE org_id = $1 AND name = 'production'`,
      [org, id],
    );
    await publish(workflow, drawing(5, 'open a ticket'));
    const [version] = (await offered(run)).versions;
    expect(version).toMatchObject({ in_the_way: null, goes_on: { changed: ['agent'] } });
    told.says.delete('/over/mail');
    const next = await goesOn(workflow, run);
    const sent = ['ticket', 'answer', 'told', 'mail'].map((id) => told.count(`/over/${id}`));
    expect(sent).toEqual([1, 0, 1, 2]);
    expect(model.asked.length).toBe(askedBefore);
    expect(told.bodies.get('/over/mail')).toEqual([{ said: '/over/ticket' }, { said: '/over/ticket' }]);
    expect((await stepsOf(next)).agent).toMatchObject({ taken_over: true });
  }, 60_000);

  it('goes on with no version in which a failure leads past steps that are done', async () => {
    const pay = send('past', 'pay');
    const nodes = [
      hook,
      { ...pay, parameters: { ...pay.parameters, onError: 'continue' } },
      send('past', 'sent'),
      send('past', 'mail'),
    ];
    const wires = chain(['trigger', 'pay', 'sent', 'mail']);
    const workflow = await deploy(doc(nodes, wires));
    told.says.set('/past/pay', 422).set('/past/mail', 422);
    const run = await failed(workflow);
    await publish(
      workflow,
      doc([...nodes, send('past', 'told')], [...wires, edgeOn('pay', 'told', 0, 'error')]),
    );
    const [live, before] = (await offered(run)).versions;
    expect(live).toMatchObject({ goes_on: null, in_the_way: { why: 'changed', step: 'pay' } });
    await press(run, live!.version_id).expect(409);
    told.says.delete('/past/mail');
    await press(run, before!.version_id).expect(201);
    await reaches(workflow, 'completed', 1);
    expect(['pay', 'sent', 'told', 'mail'].map((id) => told.count(`/past/${id}`))).toEqual([1, 1, 0, 2]);
  }, 60_000);

  it('says which steps of a called workflow happen twice, for that one starts over', async () => {
    const tool = irNode('trigger', 'orchestr:tool_trigger', {
      tool_name: 'receipt',
      description: 'Sends it',
      inputs: [],
    });
    const called = await deploy(
      doc(
        [tool, send('called', 'pdf'), send('called', 'mail')],
        chain(['trigger', 'pdf', 'mail']),
        'Send receipt',
      ),
    );
    const call = irNode('receipt', 'orchestr:call_workflow', { workflow_id: called, arguments: {} });
    const workflow = await deploy(doc([hook, call], chain(['trigger', 'receipt'])));
    told.says.set('/called/mail', 422);
    const run = await failed(workflow);
    expect(await offered(run)).toMatchObject({ done: [], called: [{ name: 'receipt', parts: ['pdf'] }] });
    told.says.delete('/called/mail');
    await goesOn(workflow, run);
    expect(['pdf', 'mail'].map((id) => told.count(`/called/${id}`))).toEqual([2, 2]);
    const inner = (await runsOf(called))[0]!;
    expect((await offered(inner)).refusal).toBe('called');
    expect((await offered(inner, viewer.session)).refusal).toBe('no_right');
  }, 60_000);

  it('says nothing was sent where the workflow it calls could not begin, and that it may have where it did', async () => {
    const inputs = { tool_name: 'off', description: 'Off', inputs: [] };
    const tool = irNode('trigger', 'orchestr:tool_trigger', inputs);
    // Its last step fails before it sends anything, and the one before it did.
    const stops = irNode('stops', 'http.send_request', { url: `http://127.0.0.1:${REFUSING_PORT}/x` });
    const steps = [tool, send('begun', 'pay'), stops];
    const called = await deploy(doc(steps, chain(['trigger', 'pay', 'stops']), 'Off'));
    const call = irNode('call', 'orchestr:call_workflow', { workflow_id: called, arguments: {} });
    const workflow = await deploy(doc([hook, call], chain(['trigger', 'call'])));
    await turn(called, false);
    const run = await failed(workflow);
    await turn(called, true);
    expect(await offered(run)).toMatchObject({ from: { name: 'call' }, unsure: [], called: [] });
    expect(await offered(await failed(workflow))).toMatchObject({
      ...{ unsure: [{ name: 'call', app: null }], called: [{ name: 'call', parts: ['pay'] }] },
    });
  }, 60_000);

  it('asks again for an approval whose step was changed since, and keeps it where none was', async () => {
    const wait = irNode('ok', 'orchestr:wait_for_event', { topic: 'refund', timeout_ms: 600_000 });
    const drawn = (euro: number) =>
      doc([hook, wait, send('approved', 'refund', { euro })], chain(['trigger', 'ok', 'refund']));
    const workflow = await deploy(drawn(5));
    told.says.set('/approved/refund', 422);
    await http().post(`/api/hooks/${workflow}/production`).send({}).expect(202);
    const approve = async (run: Run) =>
      post(`/api/runs/${run.run_id}/events`, { topic: 'refund', payload: { approved: true } }).expect(200);
    await approve(await reaches(workflow, 'waiting'));
    const run = await reaches(workflow, 'error');
    await publish(workflow, drawn(500));
    expect((await offered(run)).versions).toMatchObject([
      { live: true, goes_on: { changed: [], asked_again: ['ok'] } },
      { live: false, goes_on: PLAIN },
    ]);
    told.says.delete('/approved/refund');
    const next = await goesOn(workflow, run, 'waiting');
    expect(told.count('/approved/refund')).toBe(1);
    await approve(next);
    await reaches(workflow, 'completed', 1);
    expect(told.bodies.get('/approved/refund')).toEqual([{ euro: 5 }, { euro: 500 }]);
  }, 60_000);

  it('stops where an approval asked again is answered otherwise, with steps done behind the first answer', async () => {
    const wait = irNode('ok', 'orchestr:wait_for_event', { topic: 'pay', timeout_ms: 600_000 });
    const check = irNode('check', 'orchestr:if', { left: '{{ok.approved}}', op: 'eq', right: 'yes' });
    const drawn = (euro: number) =>
      doc(
        [hook, wait, check, send('held', 'charge'), send('held', 'mail', { euro }), send('held', 'no')],
        [
          ...[edgeOn('trigger', 'ok'), edgeOn('ok', 'check'), edgeOn('check', 'charge', 0)],
          ...[edgeOn('charge', 'mail'), edgeOn('check', 'no', 1)],
        ],
      );
    const workflow = await deploy(drawn(1));
    told.says.set('/held/mail', 422);
    await http().post(`/api/hooks/${workflow}/production`).send({}).expect(202);
    const answer = async (run: Run, approved: string) =>
      post(`/api/runs/${run.run_id}/events`, { topic: 'pay', payload: { approved } }).expect(200);
    await answer(await reaches(workflow, 'waiting'), 'yes');
    const run = await reaches(workflow, 'error');
    await publish(workflow, drawn(2));
    told.says.delete('/held/mail');
    const next = await goesOn(workflow, run, 'waiting');
    await answer(next, 'no');
    await reaches(workflow, 'error', 1);
    const { body } = await get(`/api/runs/${next.run_id}`).expect(200);
    expect(body.error).toContain('"check" now takes another way than in the earlier run');
    expect(['charge', 'mail', 'no'].map((id) => told.count(`/held/${id}`))).toEqual([1, 1, 0]);
  }, 60_000);

  it('goes on from what an error output led to, and refuses the way an If would leave by now', async () => {
    const check = (right: string) =>
      irNode('check', 'orchestr:if', { left: '{{trigger.body.kind}}', op: 'eq', right });
    const drawn = (right: string) =>
      doc(
        [
          hook,
          send('ways', 'try'),
          send('ways', 'caught'),
          check(right),
          send('ways', 'yes'),
          send('ways', 'last'),
        ],
        [
          ...[edgeOn('trigger', 'try'), edgeOn('try', 'caught', 0, 'error'), edgeOn('caught', 'check')],
          ...[edgeOn('check', 'yes'), edgeOn('yes', 'last')],
        ],
      );
    const workflow = await deploy(drawn('new'));
    told.says.set('/ways/try', 422).set('/ways/last', 422);
    const run = await failed(workflow, { kind: 'new' });
    const { done, failed: over } = await offered(run);
    expect(done.map(({ name }) => name)).toEqual(['caught', 'yes']);
    expect(over).toEqual([
      { ...{ name: 'try', app: 'HTTP', may_have_worked: false, no_answer: false }, parts: [] },
    ]);
    await publish(workflow, drawn('old'));
    const { versions } = await offered(run);
    expect(versions).toMatchObject([
      { live: true, goes_on: null, in_the_way: { why: 'changed', step: 'check', rounds: null } },
      { live: false, goes_on: PLAIN },
    ]);
    told.says.clear();
    await press(run, versions[1]!.version_id).expect(201);
    await reaches(workflow, 'completed', 1);
    expect(['try', 'caught', 'yes', 'last'].map((id) => told.count(`/ways/${id}`))).toEqual([1, 1, 1, 2]);
  }, 60_000);

  describe('one that never began', () => {
    /** Runs a failed run again while no run can start, for `why`; gives both. */
    const pressedInVain = async (at: string, why: Error) => {
      const nodes = [hook, send(at, 'first'), send(at, 'mail')];
      const workflow = await deploy(doc(nodes, chain(['trigger', 'first', 'mail'])));
      told.says.set(`/${at}/mail`, 422);
      const run = await failed(workflow);
      const { versions } = await offered(run);
      const start = jest.spyOn(app.get(DbosRuntime), 'startDurably').mockRejectedValueOnce(why);
      const { body } = await press(run, versions[0]!.version_id).expect(500);
      start.mockRestore();
      told.says.delete(`/${at}/mail`);
      return { workflow, run, copy: (await runsOf(workflow))[1]!, body: body as { code?: string } };
    };
    const linksOf = async ({ run_id }: Run) => {
      const { body } = await get(`/api/runs/${run_id}`).expect(200);
      return body as { again_of: { run_id: string } | null; run_again: object | null };
    };

    it('leaves the button with the first run, so nothing done is done twice', async () => {
      const lost = new Error('Connection terminated unexpectedly');
      const { workflow, run, copy, body } = await pressedInVain('refused', lost);
      expect(body).toEqual({
        detail: "Couldn't run it again. Nothing was started.",
        code: 'run_again_not_started',
      });
      expect(copy.status).toBe('error');
      expect(await offered(copy)).toMatchObject({ refusal: 'never_began', versions: [] });
      const answer = await press(copy, null, 'beginning').expect(409);
      expect(answer.body).toMatchObject({ code: 'run_again_never_began' });
      expect((await linksOf(copy)).again_of).toMatchObject({ run_id: run.run_id });
      expect((await linksOf(run)).run_again).toBeNull();

      const next = await goesOn(workflow, run, 'completed', 2);
      expect(['first', 'mail'].map((id) => told.count(`/refused/${id}`))).toEqual([1, 2]);
      expect((await linksOf(run)).run_again).toMatchObject({ run_id: next.run_id });
      expect((await linksOf(copy)).again_of).toMatchObject({ run_id: run.run_id });
    }, 60_000);

    describe('for a reason nobody foresaw, before one could be started', () => {
      const lost = new Error('Connection terminated unexpectedly');
      const oneToPress = async (at: string) => {
        const workflow = await deploy(doc([hook, send(at, 'mail')], chain(['trigger', 'mail'])));
        told.says.set(`/${at}/mail`, 422);
        const run = await failed(workflow);
        const [{ version_id }] = (await offered(run)).versions as [AgainOffer['versions'][number]];
        return { workflow, run, version_id };
      };
      /** Presses once while the run can't be read, `always` or only until a look for a newer one. */
      const pressUnread = async (run: Run, version_id: string | null, always = false) => {
        const read = jest.spyOn(app.get(RunsService), 'actionable');
        if (always) read.mockRejectedValue(lost);
        else read.mockRejectedValueOnce(lost);
        try {
          return (await press(run, version_id).expect(500)).body as { code?: string };
        } finally {
          read.mockRestore();
        }
      };

      it('says that nothing was started once a look found no newer run', async () => {
        const { workflow, run, version_id } = await oneToPress('unread');
        expect(await pressUnread(run, version_id)).toMatchObject({ code: 'run_again_not_started' });
        expect(await runsOf(workflow)).toHaveLength(1);
      }, 60_000);

      it('does not say so where the run can not be read for that look either', async () => {
        const { run, version_id } = await oneToPress('unreadable');
        expect((await pressUnread(run, version_id, true)).code).toBeUndefined();
      }, 60_000);

      it('does not say so where an earlier press started one, whose answer may have been lost', async () => {
        const { workflow, run, version_id } = await oneToPress('answered');
        await press(run, version_id).expect(201);
        expect((await pressUnread(run, version_id)).code).toBeUndefined();
        expect(await runsOf(workflow)).toHaveLength(2);
      }, 60_000);

      it('does not say so while an earlier press is still starting one', async () => {
        const { workflow, run, version_id } = await oneToPress('starting');
        await db.query('BEGIN; LOCK TABLE runtime_runs IN SHARE MODE');
        const pressed = press(run, version_id).then((answer) => answer);
        try {
          await waitingIn(db, /INSERT INTO runtime_runs/);
          expect((await pressUnread(run, version_id)).code).toBeUndefined();
        } finally {
          await db.query('COMMIT');
        }
        expect((await pressed).status).toBe(201);
        expect(await runsOf(workflow)).toHaveLength(2);
      }, 60_000);
    });

    it('gives the first run its button back where the service went down with it', async () => {
      const { workflow, run, copy, body } = await pressedInVain('down', new ShuttingDown());
      // The next start of the service may take it on, so nothing says that it didn't start.
      expect(body.code).toBeUndefined();
      expect(copy.status).toBe('running');
      expect((await offered(run)).refusal).toBe('again');
      await db.query(`UPDATE runtime_runs SET started_at = now() - interval '1 day' WHERE id = $1`, [
        copy.id,
      ]);
      await app.get(RunReaperService).reapStale();
      expect((await runsOf(workflow)).map(({ status }) => status)).toEqual(['error', 'error']);
      expect((await linksOf(run)).run_again).toBeNull();
      expect((await offered(run)).refusal).toBeNull();
      expect((await offered(copy)).refusal).toBe('never_began');
      expect((await linksOf(copy)).again_of).toMatchObject({ run_id: run.run_id });

      const { versions } = await offered(run);
      await press(run, versions[0]!.version_id).expect(201);
      await until(
        async () => (await runsOf(workflow)).some(({ status }) => status === 'completed'),
        'the run',
      );
      expect(['first', 'mail'].map((id) => told.count(`/down/${id}`))).toEqual([1, 2]);
      expect((await linksOf(copy)).again_of).toMatchObject({ run_id: run.run_id });
    }, 60_000);
  });

  describe('a variable', () => {
    const says = (at: string) => {
      const uses = send(at, 'say', { to: '{{$vars.channel}}', order: '{{trigger.body.order}}' });
      return doc([hook, send(at, 'first'), uses], chain(['trigger', 'first', 'say']));
    };
    let production: string;
    const set = (value: string | null) =>
      as(owner.session, http().patch('/api/variables/channel')).send({ values: { [production]: value } });

    beforeAll(async () => {
      production = await productionOf();
      const values = { [production]: '#old' };
      await post('/api/variables', { name: 'channel', type: 'text', values }).expect(201);
    });

    it('has the value of today in the steps still to run, and the offer names it', async () => {
      const workflow = await deploy(says('vars'));
      told.says.set('/vars/say', 422);
      const run = await failed(workflow, { order: 3 });
      expect((await offered(run)).versions[0]).toMatchObject({ variables: [] });
      await set('#new').expect(200);
      expect((await offered(run)).versions[0]).toMatchObject({ variables: ['channel'], goes_on: PLAIN });
      told.says.delete('/vars/say');
      await goesOn(workflow, run);
      expect(told.bodies.get('/vars/say')).toEqual([
        { to: '#old', order: 3 },
        { to: '#new', order: 3 },
      ]);
    }, 60_000);

    it('leaves a loop that had begun the list it made, which the page tells of too', async () => {
      await set('#then').expect(200);
      const nodes = [
        hook,
        irNode('each', 'orchestr:loop', { items: '["a", "b"]', item_var: 'one' }),
        irNode('to', 'orchestr:loop', { items: '["{{$vars.channel}}", "z"]' }),
        irNode('send', 'http.send_request', {
          method: 'POST',
          url: `${told.base}/lists/{{one}}{{itemIndex}}`,
          body: { to: '{{item}}' },
        }),
      ];
      const workflow = await deploy(doc(nodes, chain(['trigger', 'each', 'to', 'send'])));
      told.says.set('/lists/a1', 422);
      const run = await failed(workflow);
      told.says.delete('/lists/a1');
      await set('#now').expect(200);
      const again = await goesOn(workflow, run);
      expect(told.bodies.get('/lists/a0')).toEqual([{ to: '#then' }]);
      expect(told.bodies.get('/lists/b0')).toEqual([{ to: '#now' }]);
      expect(await roundsOf(again, 'each#0/to', [0, 1])).toEqual({
        rounds: 2,
        words: { 0: '#then', 1: 'z' },
      });
      expect(await roundsOf(again, 'each#1/to', [0, 1])).toEqual({ rounds: 2, words: { 0: '#now', 1: 'z' } });

      // As for a run cancelled before it did a step itself, once the first one is run again by another.
      await db.query(`UPDATE runtime_runs SET again_of = NULL WHERE id = $1`, [again.id]);
      expect(await roundsOf(again, 'each#0/to', [0])).toEqual({ rounds: 2, words: { 0: '#then' } });
      await dbos.query(`DELETE FROM dbos.workflow_status WHERE workflow_uuid = $1`, [again.id]);
      // As many as its list has written out, and no word of today's.
      expect(await roundsOf(again, 'each#0/to', [0])).toEqual({ rounds: 2, words: {} });
    }, 60_000);

    it('is told of in the rounds of a called workflow, which has no record of its own', async () => {
      await set('#called').expect(200);
      const loop = irNode('to', 'orchestr:loop', { items: '["{{$vars.channel}}", "z"]' });
      const inputs = { tool_name: 'tell', description: 'Tells', inputs: [] };
      const nodes = [irNode('trigger', 'orchestr:tool_trigger', inputs), loop, send('rounds', 'each')];
      const called = await deploy(doc(nodes, chain(['trigger', 'to', 'each']), 'Tell'));
      const call = irNode('call', 'orchestr:call_workflow', { workflow_id: called, arguments: {} });
      const workflow = await deploy(doc([hook, call], chain(['trigger', 'call'])));
      await http().post(`/api/hooks/${workflow}/production`).send({}).expect(202);
      const run = await reaches(called, 'completed');
      expect(await roundsOf(run, 'to', [0, 1])).toEqual({ rounds: 2, words: { 0: '#called', 1: 'z' } });
    }, 60_000);

    it('without a value refuses the run, which can be run again with its event once it has one', async () => {
      const workflow = await deploy(says('unset'));
      await db.query(`DELETE FROM workspace_var_values WHERE org_id = $1 AND name = 'channel'`, [org]);
      const run = await failed(workflow, { order: 9 }, 422);
      expect(told.count('/unset/first')).toBe(0);
      const before = await offered(run);
      expect(before).toMatchObject({ refusal: null, done: [], from: null });
      expect(before.versions[0]).toMatchObject({
        goes_on: null,
        cannot_start: expect.stringContaining('has no value for the variable "channel"') as string,
      });
      const early = await press(run, before.versions[0]!.version_id, 'beginning').expect(409);
      expect(JSON.stringify(early.body)).toContain('has no value for the variable');
      expect(await runsOf(workflow)).toHaveLength(1);

      // One that was refused before it began, as a race can leave it, holds nothing.
      const refused = await failed(workflow, {}, 422);
      await db.query(`UPDATE runtime_runs SET again_of = $1 WHERE id = $2`, [run.id, refused.id]);
      await set('#set').expect(200);
      expect((await offered(run)).versions[0]).toMatchObject({ cannot_start: null });
      await press(run, before.versions[0]!.version_id, 'beginning').expect(201);
      await reaches(workflow, 'completed', 2);
      expect(told.bodies.get('/unset/say')).toEqual([{ to: '#set', order: 9 }]);
    }, 60_000);
  });

  describe('a variable behind an approval', () => {
    const wait = irNode('ok', 'orchestr:wait_for_event', { topic: 'go', timeout_ms: 600_000 });
    const approve = (run: Run) =>
      post(`/api/runs/${run.run_id}/events`, { topic: 'go', payload: {} }).expect(200);
    let production: string;
    const make = (name: string) =>
      post('/api/variables', { name, type: 'text', values: { [production]: 'old' } }).expect(201);
    const set = (name: string, value: string) =>
      as(owner.session, http().patch(`/api/variables/${name}`))
        .send({ values: { [production]: value } })
        .expect(200);
    /** Runs the workflow over its approval to the step that fails. */
    const approved = async (workflow: string): Promise<Run> => {
      await http().post(`/api/hooks/${workflow}/production`).send({}).expect(202);
      await approve(await reaches(workflow, 'waiting'));
      return reaches(workflow, 'error');
    };

    beforeAll(async () => {
      const { rows } = await db.query<{ id: string }>(
        `SELECT id FROM environments WHERE org_id = $1 AND name = 'production'`,
        [org],
      );
      production = rows[0]!.id;
    });

    it('starts nothing where it was changed since the offer was read, and asks again once it is seen', async () => {
      await make('sum');
      const pay = send('between', 'pay', { sum: '{{$vars.sum}}' });
      const workflow = await deploy(doc([hook, wait, pay], chain(['trigger', 'ok', 'pay'])));
      told.says.set('/between/pay', 422);
      const run = await approved(workflow);
      told.says.delete('/between/pay');
      const { versions } = await offered(run);
      expect(versions[0]).toMatchObject({ variables: [], goes_on: PLAIN });

      const runs = app.get(RunsService);
      const admit = runs.admit.bind(runs);
      const late = jest.spyOn(runs, 'admit').mockImplementationOnce(async (...args) => {
        await set('sum', 'new');
        return admit(...args);
      });
      const answer = await press(run, versions[0]!.version_id).expect(409);
      late.mockRestore();
      expect(answer.body).toMatchObject({ code: 'run_again_variables_changed' });
      expect(await runsOf(workflow)).toHaveLength(1);
      expect(told.count('/between/pay')).toBe(1);

      expect((await offered(run)).versions[0]).toMatchObject({
        ...{ variables: ['sum'], goes_on: { asked_again: ['ok'] } },
      });
      await approve(await goesOn(workflow, run, 'waiting'));
      await reaches(workflow, 'completed', 1);
      expect(told.bodies.get('/between/pay')).toEqual([{ sum: 'old' }, { sum: 'new' }]);
    }, 60_000);

    it('starts nothing, from the beginning neither, where it was changed while the dialog was open', async () => {
      await make('fee');
      const pay = send('open', 'pay', { fee: '{{$vars.fee}}' });
      const workflow = await deploy(doc([hook, pay], chain(['trigger', 'pay'])));
      told.says.set('/open/pay', 422);
      const run = await failed(workflow);
      told.says.delete('/open/pay');
      const { version_id, variables } = (await offered(run)).versions[0]!;
      expect(variables).toEqual([]);
      await set('fee', 'new');
      for (const from of ['failure', 'beginning']) {
        const answer = await press(run, version_id, from, owner.session, variables).expect(409);
        expect(answer.body).toMatchObject({ code: 'run_again_variables_changed' });
      }
      expect(await runsOf(workflow)).toHaveLength(1);
      await goesOn(workflow, run);
      expect(told.bodies.get('/open/pay')).toEqual([{ fee: 'old' }, { fee: 'new' }]);
    }, 60_000);

    it('asks again where the workflow it called reads what it handed on and uses no more itself', async () => {
      await make('rate');
      const inputs = { tool_name: 'charge', description: 'Charges', inputs: [] };
      const tool = irNode('trigger', 'orchestr:tool_trigger', inputs);
      const pay = send('handed', 'pay', { rate: '{{$vars.rate}}' });
      const called = await deploy(doc([tool, pay], chain(['trigger', 'pay']), 'Charge'));
      const call = irNode('call', 'orchestr:call_workflow', { workflow_id: called, arguments: {} });
      const note = (rate: string) => send('handed', 'note', { rate });
      const drawn = (rate: string, last = call) =>
        doc([hook, note(rate), wait, last], chain(['trigger', 'note', 'ok', last.id]));
      const workflow = await deploy(drawn('{{$vars.rate}}'));
      told.says.set('/handed/pay', 422);
      const run = await approved(workflow);
      told.says.delete('/handed/pay');
      await set('rate', 'new');

      await publish(workflow, drawn('none', send('handed', 'mail')));
      expect((await offered(run)).versions[0]).toMatchObject({ live: true, variables: [] });

      await publish(workflow, drawn('none'));
      expect((await offered(run)).versions[0]).toMatchObject({
        ...{ live: true, variables: ['rate'], goes_on: { asked_again: ['ok'] } },
      });
      const next = await goesOn(workflow, run, 'waiting');
      expect(told.count('/handed/pay')).toBe(1);
      await approve(next);
      await reaches(workflow, 'completed', 1);
      expect(told.bodies.get('/handed/pay')).toEqual([{ rate: 'old' }, { rate: 'new' }]);
    }, 60_000);

    it('asks again where only the workflow it called had read it', async () => {
      await make('amount');
      const inputs = { tool_name: 'pay', description: 'Pays', inputs: [] };
      const tool = irNode('trigger', 'orchestr:tool_trigger', inputs);
      const pay = send('inner', 'pay', { amount: '{{$vars.amount}}' });
      const called = await deploy(doc([tool, pay], chain(['trigger', 'pay']), 'Pay'));
      const call = irNode('call', 'orchestr:call_workflow', { workflow_id: called, arguments: {} });
      const workflow = await deploy(doc([hook, wait, call], chain(['trigger', 'ok', 'call'])));
      told.says.set('/inner/pay', 422);
      const run = await approved(workflow);
      told.says.delete('/inner/pay');
      expect((await offered(run)).versions[0]).toMatchObject({ variables: [], goes_on: PLAIN });
      await set('amount', 'new');
      expect((await offered(run)).versions[0]).toMatchObject({
        ...{ variables: ['amount'], goes_on: { asked_again: ['ok'] } },
      });
      const next = await goesOn(workflow, run, 'waiting');
      expect(told.count('/inner/pay')).toBe(1);
      await approve(next);
      await reaches(workflow, 'completed', 1);
      expect(told.bodies.get('/inner/pay')).toEqual([{ amount: 'old' }, { amount: 'new' }]);
    }, 60_000);
  });

  it('never answers a second time, whichever step would now', async () => {
    const chat = irNode('trigger', 'orchestr:chat', {});
    const reply = (id: string) => irNode(id, 'orchestr:respond', { answer: id });
    const mail = send('answered', 'mail');
    const workflow = await deploy(doc([chat, reply('soon'), mail], chain(['trigger', 'soon', 'mail'])));
    told.says.set('/answered/mail', 422);
    const asked = await http().post(`/api/chat/${workflow}/production`).send({ chatInput: 'Hi' }).expect(200);
    expect(asked.body).toMatchObject({ reply: 'soon' });
    const run = await reaches(workflow, 'error');
    expect(run.answered_by).toBe('soon');
    told.says.delete('/answered/mail');
    await publish(workflow, doc([chat, mail, reply('late')], chain(['trigger', 'mail', 'late'])));
    const next = await goesOn(workflow, run);
    expect(next.answered_by).toBe('soon');
    const { body } = await get(`/api/runs/${next.run_id}`).expect(200);
    expect((body.steps as object[]).at(-1)).toMatchObject({
      step_key: 'late',
      warnings: ['This run had already answered, so nobody gets this reply.'],
    });
  }, 60_000);

  describe('and cancelling', () => {
    const wait = irNode('ok', 'orchestr:wait_for_event', { topic: 'go', timeout_ms: 600_000 });
    const cancel = (run: Run) => post(`/api/runs/${run.run_id}/cancel`, {}).expect(200);
    const stepRow = async (run: Run, step: string) =>
      (
        await db.query<{ status: string; error: string | null }>(
          `SELECT status, error FROM runtime_run_steps WHERE run_id = $1 AND step_key = $2`,
          [run.id, step],
        )
      ).rows[0]!;
    // A wait notices only as it next looks, some seconds later, and reads as the engine words it until its run is unwound.
    const ended = (run: Run, step: string) =>
      until(
        async () => {
          const { status, error } = await stepRow(run, step);
          return status !== 'running' && !error?.endsWith('has been cancelled');
        },
        `${step} to end`,
        30_000,
      );
    const linkOf = async ({ run_id }: Run) => (await get(`/api/runs/${run_id}`)).body.run_again as object;

    it('the run that ran it again leaves the button with that one, once it did something', async () => {
      const nodes = [hook, send('back', 'mail'), wait];
      const workflow = await deploy(doc(nodes, chain(['trigger', 'mail', 'ok'])));
      told.says.set('/back/mail', 422);
      const run = await failed(workflow);
      told.says.delete('/back/mail');
      const next = await goesOn(workflow, run, 'waiting');
      await cancel(next);
      expect((await offered(run)).refusal).toBe('again');
      await ended(next, 'ok');
      expect((await offered(run)).refusal).toBe('again');
      expect(await linkOf(run)).toMatchObject({ run_id: next.run_id, status: 'cancelled' });
      const twice = await press(run, (await offered(next)).versions[0]!.version_id).expect(409);
      expect(twice.body).toMatchObject({ code: 'run_again_already', run_id: next.run_id });

      expect(await offered(next)).toMatchObject({
        ...{ refusal: null, done: [{ name: 'mail' }], failed: [], from: { name: 'ok' }, unsure: [] },
      });
      const last = await goesOn(workflow, next, 'waiting', 2);
      await post(`/api/runs/${last.run_id}/events`, { topic: 'go', payload: {} }).expect(200);
      await reaches(workflow, 'completed', 2);
      expect(told.count('/back/mail')).toBe(2);
      expect((await offered(next)).refusal).toBe('again');
    }, 90_000);

    it('one that did nothing itself gives the button back', async () => {
      const nodes = [hook, send('idle', 'a'), send('idle', 'mail')];
      const workflow = await deploy(doc(nodes, chain(['trigger', 'a', 'mail'])));
      told.says.set('/idle/mail', 422);
      const run = await failed(workflow);
      const next = await goesOn(workflow, run, 'error');
      expect((await offered(run)).refusal).toBe('again');
      // As a cancel leaves one that had just taken over what was done.
      await db.query(`UPDATE runtime_runs SET status = 'cancelled', error = NULL WHERE id = $1`, [next.id]);
      expect((await offered(run)).refusal).toBe('again');
      await db.query(`DELETE FROM runtime_run_steps WHERE run_id = $1 AND NOT taken_over`, [next.id]);
      expect((await offered(next)).refusal).toBe('not_failed');
      expect(await linkOf(run)).toBeNull();
      told.says.delete('/idle/mail');
      await goesOn(workflow, run, 'completed', 2);
      expect(told.count('/idle/a')).toBe(1);
      expect((await offered(next)).refusal).toBe('not_failed');
      const { rows } = await db.query(`SELECT again_of FROM runtime_runs WHERE workflow_id = $1`, [workflow]);
      expect(rows.filter(({ again_of }) => again_of === run.id)).toHaveLength(1);
    }, 60_000);

    it('a run without a step that failed ends it, also once its wait has stopped', async () => {
      const nodes = [hook, send('only', 'mail'), wait];
      const workflow = await deploy(doc(nodes, chain(['trigger', 'mail', 'ok'])));
      await http().post(`/api/hooks/${workflow}/production`).send({}).expect(202);
      const run = await reaches(workflow, 'waiting');
      await cancel(run);
      expect((await offered(run)).refusal).toBe('not_failed');
      await ended(run, 'ok');
      expect(await stepRow(run, 'ok')).toEqual({ status: 'error', error: 'Cancelled before it finished' });
      expect((await offered(run)).refusal).toBe('not_failed');
      await press(run, null, 'beginning').expect(409);
    }, 60_000);

    it('a run whose step is out for hours stays at work, and that step is no failed one', async () => {
      const workflow = await deploy(doc([hook, send('hours', 'slow')], chain(['trigger', 'slow'])));
      let answer = (): void => undefined;
      told.holds.set('/hours/slow', new Promise((go) => (answer = go)));
      const begins = async (nth: number): Promise<Run> => {
        await http().post(`/api/hooks/${workflow}/production`).send({}).expect(202);
        const run = await reaches(workflow, 'running', nth);
        await until(() => Promise.resolve(told.count('/hours/slow') === nth + 1), 'the slow step');
        await cancel(run);
        await db.query(
          `UPDATE runtime_run_steps SET started_at = now() - interval '3 hours' WHERE run_id = $1`,
          [run.id],
        );
        return run;
      };
      const run = await begins(0);
      const reaper = app.get(RunReaperService);
      await reaper.reapStale();
      expect(await stepRow(run, 'slow')).toEqual({ status: 'running', error: null });
      expect((await offered(run)).refusal).toBe('not_failed');

      // Had the service gone down with it, nothing here would be at work on it.
      const gone = await begins(1);
      const here = jest.spyOn(app.get(RunsService), 'atWorkHere').mockReturnValueOnce([run.id]);
      await reaper.reapStale();
      here.mockRestore();
      expect(await stepRow(gone, 'slow')).toEqual({ status: 'error', error: 'Cancelled before it finished' });
      expect((await offered(gone)).refusal).toBe('not_failed');

      answer();
      await ended(run, 'slow');
      expect((await offered(run)).refusal).toBe('not_failed');
    }, 60_000);

    it('a run with a step that failed lets it run again, and not while another is at work', async () => {
      const nodes = [hook, send('beside', 'mail'), send('beside', 'slow')];
      const workflow = await deploy(doc(nodes, [edgeOn('trigger', 'mail'), edgeOn('trigger', 'slow')]));
      told.says.set('/beside/mail', 422);
      let answer = (): void => undefined;
      told.holds.set('/beside/slow', new Promise((go) => (answer = go)));
      await http().post(`/api/hooks/${workflow}/production`).send({}).expect(202);
      const run = await reaches(workflow, 'running');
      await until(async () => (await stepsOf(run)).mail?.status === 'error', 'the failed step');
      await until(() => Promise.resolve(told.count('/beside/slow') === 1), 'the slow step');
      await cancel(run);
      expect(await offered(run)).toMatchObject({ refusal: 'at_work', at_work: ['slow'] });
      const early = await press(run, null).expect(409);
      expect(early.body).toMatchObject({ code: 'run_again_at_work' });

      // Had the service gone down with it, nobody would end that row.
      const begunIn = (by: number) =>
        db.query(`UPDATE runtime_run_steps SET begun_in = begun_in + $2 WHERE run_id = $1`, [run.id, by]);
      await begunIn(-1);
      expect(await offered(run)).toMatchObject({ refusal: null, unsure: [{ name: 'slow', app: 'HTTP' }] });
      await begunIn(1);

      answer();
      await ended(run, 'slow');
      expect(await offered(run)).toMatchObject({
        ...{ refusal: null, done: [{ name: 'slow' }], from: { name: 'mail' }, unsure: [] },
      });
      told.says.delete('/beside/mail');
      await goesOn(workflow, run);
      expect(['mail', 'slow'].map((id) => told.count(`/beside/${id}`))).toEqual([2, 1]);
    }, 60_000);
  });

  describe('who may', () => {
    let workflow: string;
    let run: Run;

    beforeAll(async () => {
      const drawn = (euro: number) => doc([hook, send('who', 'mail', { euro })], chain(['trigger', 'mail']));
      workflow = await deploy(drawn(1));
      told.says.set('/who/mail', 422);
      run = await failed(workflow);
      await publish(workflow, drawn(2));
    }, 60_000);

    it('not one who may only look', async () => {
      const { versions } = await offered(run);
      expect((await offered(run, viewer.session)).refusal).toBe('no_right');
      await press(run, versions[0]!.version_id, 'beginning', viewer.session).expect(403);
      expect(await runsOf(workflow)).toHaveLength(1);
    });

    it('not a key of a team workspace', async () => {
      const key = await insertApiKey(db, owner.id, org, { scopes: ['run:execute', 'workflow:read'] });
      await get(`/api/runs/${run.run_id}/again`, key).expect(403);
      await press(run, null, 'beginning', key).expect(403);
    });

    it('one who may promote alone, once the live version starts by something else', async () => {
      const chat = irNode('trigger', 'orchestr:chat', {});
      const started = await deploy(doc([hook, send('kind', 'mail')], chain(['trigger', 'mail'])));
      told.says.set('/kind/mail', 422);
      const hooked = await failed(started);
      await publish(started, doc([chat, send('kind', 'mail')], chain(['trigger', 'mail'])));
      expect((await offered(hooked)).versions.map(({ live }) => live)).toEqual([false]);
      expect((await offered(hooked, editor.session)).refusal).toBe('no_promote');
      const answer = await press(hooked, null, 'beginning', editor.session).expect(403);
      expect(answer.body).toMatchObject({ code: 'run_again_no_promote' });
      expect((await offered(hooked, viewer.session)).refusal).toBe('no_right');
    }, 60_000);

    it('one who edits, with the live version; the earlier one takes the right to promote', async () => {
      const mine = await offered(run);
      expect(mine.versions.map(({ live }) => live)).toEqual([true, false]);
      expect((await offered(run, editor.session)).versions.map(({ live }) => live)).toEqual([true]);
      await press(run, mine.versions[1]!.version_id, 'failure', editor.session).expect(409);
      expect(await runsOf(workflow)).toHaveLength(1);
      await press(run, mine.versions[0]!.version_id, 'failure', editor.session).expect(201);
    });

    it('is named in the list, where it is a run they started, and its failure is nobody else to be told of', async () => {
      const again = await reaches(workflow, 'error', 1);
      const listed = async (who: string, query = '') =>
        (await get(`/api/runs?workflow_id=${workflow}${query}`, who).expect(200)).body.runs as object[];
      expect(await listed(owner.session)).toMatchObject([
        { run_id: again.run_id, started_by: { kind: 'person', id: editor.id, email: editor.email } },
        { run_id: run.run_id, started_by: null },
      ]);
      expect(await listed(editor.session, '&started_by=me')).toMatchObject([{ run_id: again.run_id }]);
      expect(await listed(owner.session, '&started_by=me')).toEqual([]);
      const { rows } = await db.query<{ id: string }>(
        `SELECT r.id FROM runtime_runs r WHERE r.workflow_id = $1 AND ${uncountedFailure('r')}`,
        [workflow],
      );
      expect(rows).toEqual([{ id: run.id }]);
    });
  });

  it('is refused while its workflow is switched off, and goes on once it is on', async () => {
    const workflow = await deploy(doc([hook, send('off', 'charge')], chain(['trigger', 'charge'])));
    told.says.set('/off/charge', 422);
    const run = await failed(workflow, { order: 4 });
    told.says.clear();
    await turn(workflow, false);
    expect(await offered(run)).toMatchObject({ refusal: 'switched_off', versions: [] });
    const refused = await press(run, null, 'beginning').expect(409);
    expect(refused.body).toMatchObject({ code: 'run_again_switched_off' });
    expect(told.count('/off/charge')).toBe(1);
    await turn(workflow, true);
    await goesOn(workflow, run);
    expect(told.count('/off/charge')).toBe(2);
  }, 60_000);

  it('is refused where its workflow is switched off just as it starts, a run by hand too', async () => {
    const workflow = await deploy(doc([hook, send('just', 'charge')], chain(['trigger', 'charge'])));
    told.says.set('/just/charge', 422);
    const run = await failed(workflow);
    told.says.clear();
    await db.query(`UPDATE runtime_runs SET source = 'manual' WHERE id = $1`, [run.id]);
    const { versions } = await offered(run);
    await db.query('BEGIN');
    // Lets it be read, and parks the new run at its insert.
    await db.query('LOCK TABLE runtime_runs IN SHARE MODE');
    const pressed = press(run, versions[0]!.version_id).then((answer) => answer);
    try {
      await waitingIn(db, /INSERT INTO runtime_runs/);
      await turn(workflow, false);
    } finally {
      await db.query('COMMIT');
    }
    expect(await pressed).toMatchObject({ status: 409, body: { code: 'run_again_switched_off' } });
    expect(await runsOf(workflow)).toHaveLength(1);
    expect(told.count('/just/charge')).toBe(1);
  }, 60_000);

  it('is offered from the moment the run says that it failed, though its record is still being closed', async () => {
    const at = '/ending/mail';
    const workflow = await deploy(doc([hook, send('ending', 'mail')], chain(['trigger', 'mail'])));
    let answers!: () => void;
    told.says.set(at, 422);
    told.holds.set(at, new Promise((resolve) => (answers = resolve)));
    await http().post(`/api/hooks/${workflow}/production`).send({}).expect(202);
    await until(() => Promise.resolve(told.count(at) > 0), 'the step at work');
    let asked: Promise<AgainOffer>;
    await dbos.query('BEGIN; LOCK TABLE dbos.workflow_status IN SHARE MODE');
    try {
      answers();
      const run = await reaches(workflow, 'error');
      await waitingIn(dbos, /UPDATE "dbos"\.workflow_status/);
      asked = offered(run);
      await Promise.race([asked, new Promise((resolve) => setTimeout(resolve, 300))]);
    } finally {
      answers();
      await dbos.query('COMMIT');
    }
    expect(await asked).toMatchObject({ refusal: null, versions: [{ live: true }] });
  }, 60_000);

  it('says why a run can not be run again', async () => {
    const workflow = await deploy(doc([hook, send('why', 'mail')], chain(['trigger', 'mail'])));
    told.says.set('/why/mail', 422);
    const run = await failed(workflow);
    await dbos.query(`DELETE FROM dbos.operation_outputs WHERE workflow_uuid = $1`, [run.id]);
    await db.query(`UPDATE runtime_run_steps SET status = 'completed' WHERE run_id = $1`, [run.id]);
    expect((await offered(run)).refusal).toBe('cannot_tell');
    await dbos.query(`DELETE FROM dbos.workflow_status WHERE workflow_uuid = $1`, [run.id]);
    expect((await offered(run)).refusal).toBe('no_data');
    const answer = await press(run, null, 'beginning').expect(409);
    expect(answer.body).toMatchObject({ code: 'run_again_no_data' });
    await db.query(`UPDATE runtime_runs SET environment_id = NULL WHERE id = $1`, [run.id]);
    expect((await offered(run)).refusal).toBe('environment_deleted');
    // Without any environment it ran with the accounts of the person whose run it is.
    await db.query(`UPDATE runtime_runs SET environment = NULL WHERE id = $1`, [run.id]);
    expect((await offered(run, editor.session)).refusal).toBe('personal');
    expect((await offered(run)).refusal).toBe('no_data');
    told.says.delete('/why/mail');
    await http().post(`/api/hooks/${workflow}/production`).send({}).expect(202);
    expect((await offered(await reaches(workflow, 'completed', 1))).refusal).toBe('not_failed');
  }, 60_000);
});
