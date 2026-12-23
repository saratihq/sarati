import { randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { FetchLike } from '@sarati/actions-sdk';
import { Client } from 'pg';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { SDK_POLLING_FETCH } from '../src/providers/sdk-polling.provider';
import type { ActivationHealth } from '../src/triggers/activation-health';
import { HeldWritesStore } from '../src/triggers/activation-store';
import { TriggerReconcilerService } from '../src/triggers/canvas/trigger-reconciler.service';
import { TriggersService } from '../src/triggers/triggers.service';
import { insertApiKey } from './support/api-keys';
import { type ComposioFixture, startComposioFixture } from './support/composio-fixture';
import { listenOnLoopback } from './support/listen';
import { insertPersonalOrgs } from './support/personal-org';
import { seedPlatformKeyEverywhere } from './support/platform-keys';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

interface Contact {
  id: string;
  createdAt: number;
}

/** HubSpot's contact search over `contacts`: oldest first, 100 a page. */
let contacts: Contact[] = [];
const hubspot = (body: unknown): unknown => {
  const { filterGroups, limit, after } = JSON.parse(String(body)) as {
    filterGroups: Array<{ filters: Array<{ value: string }> }>;
    limit: number;
    after?: string;
  };
  const since = Number(filterGroups[0]!.filters[0]!.value);
  const hits = contacts.filter((c) => c.createdAt >= since).sort((a, b) => a.createdAt - b.createdAt);
  const from = Number(after ?? 0);
  const next = from + limit;
  return {
    results: hits.slice(from, next).map((c) => {
      const createdate = new Date(c.createdAt).toISOString();
      return { id: c.id, createdAt: createdate, properties: { createdate } };
    }),
    paging: next < hits.length ? { next: { after: String(next) } } : {},
  };
};

interface Task {
  gid: string;
  createdAt: number;
  changedAt: number;
}

/** An Asana project over `tasks`, in the order they stand in it; it tells which ones changed, not which are new. */
let tasks: Task[] = [];
/** The tasks of the project `bulk`. */
let bulk: Task[] = [];
const asana = (query: URLSearchParams): unknown => {
  const since = Date.parse(query.get('modified_since') ?? '') || 0;
  const project = query.get('project') === 'bulk' ? bulk : tasks;
  const hits = project.filter((task) => task.changedAt >= since);
  const from = Number(query.get('offset'));
  const next = from + Number(query.get('limit'));
  return {
    data: hits
      .slice(from, next)
      .map(({ gid, createdAt }) => ({ gid, created_at: new Date(createdAt).toISOString() })),
    next_page: next < hits.length ? { offset: String(next) } : null,
  };
};

const apps: FetchLike = (input, init) => {
  const url = new URL(String(input));
  const body = JSON.stringify(url.host === 'app.asana.com' ? asana(url.searchParams) : hubspot(init?.body));
  return Promise.resolve({
    status: 200,
    headers: {
      forEach: (cb: (value: string, key: string) => void) => cb('application/json', 'content-type'),
    },
    text: () => Promise.resolve(body),
    arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
  });
};

const docOf = (name: string, triggerType: string, item: string, parameters: Record<string, string>) => ({
  version: '1.0',
  name,
  description: '',
  nodes: [
    {
      id: 'trigger',
      name: 'When something is new',
      node_type: triggerType,
      type_version: 1,
      parameters,
      position: { x: 0, y: 0 },
      metadata: { trigger: true },
    },
    {
      id: 'greet',
      name: 'Greet',
      node_type: 'text.concat',
      type_version: 1,
      parameters: { texts: ['hello ', `{{trigger.${item}}}`], separator: '' },
      position: { x: 300, y: 0 },
      metadata: {},
    },
  ],
  edges: [
    {
      id: 'e-trigger-greet',
      source_node_id: 'trigger',
      source_port: 0,
      target_node_id: 'greet',
      target_port: 0,
      port_type: 'main',
    },
  ],
  settings: { execution_order: 'v1', extra: {} },
  metadata: {},
});

describe('a trigger after an import (e2e, stubbed HubSpot, Asana and Composio)', () => {
  let app: INestApplication;
  let db: Client;
  let composio: ComposioFixture;
  let contactsFlow = '';

  const user = randomUUID();
  const org = randomUUID();
  const key = 'ork_e2e_bursts_aaaaaaaaaaaaaaaaaaaaaaaaa';

  const call = (r: request.Test): request.Test => r.set('Authorization', `Bearer ${key}`);
  const http = (): ReturnType<typeof request> => request(app.getHttpServer());
  const poll = (): Promise<void> => app.get(TriggersService).checkAppTriggers();

  beforeAll(async () => {
    const url = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: url });
    await db.connect();
    await db.query(
      `INSERT INTO users (id, email, name, created_at, updated_at) VALUES ($1, 'bursts@e2e.local', 'Bursts', now(), now())`,
      [user],
    );
    await insertPersonalOrgs(db, { id: org, userId: user, name: 'Bursts' });
    await insertApiKey(db, user, org, { key });

    process.env.DATABASE_URL = url;
    process.env.PGBOSS_ENABLED = 'false';
    process.env.THROTTLE_LIMIT = '10000';
    process.env.MOCK_AUTH = 'false';
    process.env.DRIFT_POLL_INTERVAL_SECONDS = '0';
    process.env.STEP_OUTPUT_MAX_BYTES = '65536'; // so that an answer may hold about 1.3 MB
    composio = await startComposioFixture();
    process.env.COMPOSIO_BASE_URL = composio.origin;

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(SDK_POLLING_FETCH)
      .useValue(apps)
      .compile();
    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    await app.init();
    await listenOnLoopback(app);
    await seedPlatformKeyEverywhere(app, 'composio_api_key', 'burst-key');

    const connection = await call(
      http()
        .post('/api/connections')
        .send({ provider: 'hubspot', credential: { value: 'token-e2e' } }),
    ).expect(201);
    contacts = [{ id: 'before', createdAt: Date.now() - 5_000 }];
    contactsFlow = await goLive('hubspot', connection.body.id as string, 'hubspot.new_contact', 'id');
  }, 60_000);

  async function goLive(
    appSlug: string,
    connectionId: string,
    triggerType: string,
    item: string,
    parameters: Record<string, string> = {},
  ): Promise<string> {
    const env = await db.query<{ id: string }>(
      `SELECT id FROM environments WHERE org_id = $1 AND lower(name) = 'production'`,
      [org],
    );
    await call(
      http()
        .put(`/api/environments/${env.rows[0]!.id}/slots/${appSlug}`)
        .send({ connection_id: connectionId }),
    ).expect(200);
    const deployed = await call(
      http()
        .post('/api/deploy')
        .send({ workflow_json: docOf(`greet from ${appSlug}`, triggerType, item, parameters) }),
    ).expect(201);
    const id = deployed.body.workflow_id as string;
    await app.get(TriggerReconcilerService).reconcile(id);
    return id;
  }

  afterAll(async () => {
    await app.close();
    await composio.close();
    await db.end();
    process.env.DATABASE_URL = ADMIN_URL;
    delete process.env.STEP_OUTPUT_MAX_BYTES;
    delete process.env.COMPOSIO_BASE_URL;
  });

  afterEach(() => jest.restoreAllMocks());

  /** The items whose run finished, in the order their runs started. */
  async function greeted(workflowId = contactsFlow): Promise<string[]> {
    const runs = async (where: string): Promise<{ greeting: string }[]> =>
      (
        await db.query<{ greeting: string }>(
          `SELECT outputs->>'greet' AS greeting FROM runtime_runs WHERE workflow_id = $1 AND source = 'trigger' ${where} ORDER BY started_at, run_id`,
          [workflowId],
        )
      ).rows;
    const deadline = Date.now() + 30_000;
    while ((await runs(`AND status <> 'completed'`)).length > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return (await runs('')).map(({ greeting }) => greeting.replace('hello ', ''));
  }

  async function lastError(workflowId = contactsFlow): Promise<string | null> {
    const rows = await db.query<{ last_error: string | null }>(
      `SELECT last_error FROM runtime_trigger_activations WHERE workflow_id = $1`,
      [workflowId],
    );
    return rows.rows[0]!.last_error;
  }

  async function health(workflowId = contactsFlow): Promise<ActivationHealth> {
    const res = await call(http().get(`/api/triggers/activations?workflow_id=${workflowId}`)).expect(200);
    return (res.body.activations as ActivationHealth[])[0]!;
  }

  const imported = (name: string, count: number): Contact[] => {
    const from = Date.now() - 1_000;
    return Array.from({ length: count }, (_, i) => ({
      id: `${name}${String(i).padStart(3, '0')}`,
      createdAt: from + i,
    }));
  };

  it('starts one run for each contact, 100 a check and oldest first, and none for one from before', async () => {
    const list = imported('import', 250);
    contacts.push(...list);
    const counts = [];
    const waiting = [];
    for (let i = 0; i < 4; i += 1) {
      await poll();
      counts.push((await greeted()).length);
      waiting.push((await health()).more_waiting);
    }
    expect(await lastError()).toBeNull();
    expect(counts).toEqual([100, 200, 250, 250]);
    expect(waiting).toEqual([true, true, false, false]);
    expect((await greeted()).sort()).toEqual(list.map((c) => c.id));
  }, 120_000);

  it('starts no contact twice when a check stops before it is saved and an older one turns up meanwhile', async () => {
    const already = new Set(await greeted());
    const list = imported('second', 100);
    contacts.push(...list);
    jest.spyOn(HeldWritesStore.prototype, 'commit').mockRejectedValueOnce(new Error('stopped here'));
    await poll();
    expect(await lastError()).toMatch('stopped here');

    contacts.push({ id: 'late', createdAt: list[0]!.createdAt - 1 });
    for (let i = 0; i < 3; i += 1) await poll();
    const now = (await greeted()).filter((id) => !already.has(id));
    expect(now.sort()).toEqual(['late', ...list.map((c) => c.id)]);
  }, 120_000);

  it('starts a run for a task new to an Asana project, created or moved in, and none for an old one that is edited', async () => {
    const connection = await call(
      http()
        .post('/api/connections')
        .send({ provider: 'asana', credential: { value: 'token-e2e' } }),
    ).expect(201);
    const day = 24 * 60 * 60 * 1000;
    tasks = Array.from({ length: 250 }, (_, i) => ({
      gid: `old${i}`,
      createdAt: Date.now() - (300 - i) * day,
      changedAt: Date.now() - (300 - i) * day,
    }));
    const taskFlow = await goLive('asana', connection.body.id as string, 'asana.new_task', 'gid', {
      project: 'p1',
    });
    tasks[0]!.changedAt = Date.now();
    tasks[249]!.changedAt = Date.now();
    await poll();
    expect(await greeted(taskFlow)).toEqual([]);

    tasks.unshift({ gid: 'moved', createdAt: Date.now() - 400 * day, changedAt: Date.now() });
    tasks.push({ gid: 'new', createdAt: Date.now(), changedAt: Date.now() });
    await poll();
    for (const task of tasks) task.changedAt = Date.now();
    await poll();
    expect(await lastError(taskFlow)).toBeNull();
    expect((await greeted(taskFlow)).sort()).toEqual(['moved', 'new']);
    expect((await health(taskFlow)).left_out).toBeNull();
  }, 120_000);

  it('goes on when more tasks of an Asana project changed at once than a check reads, and says that some were left out', async () => {
    const connection = await call(
      http()
        .post('/api/connections')
        .send({ provider: 'asana', credential: { value: 'token-e2e' } }),
    ).expect(201);
    const longAgo = Date.now() - 500 * 24 * 60 * 60 * 1000;
    bulk = Array.from({ length: 25_100 }, (_, i) => ({
      gid: `bulk${i}`,
      createdAt: longAgo,
      changedAt: longAgo,
    }));
    const flow = await goLive('asana', connection.body.id as string, 'asana.new_task', 'gid', {
      project: 'bulk',
    });
    for (const task of bulk) task.changedAt = Date.now();
    await poll();
    const { left_out: leftOut, last_error, last_polled_at } = await health(flow);
    expect(last_error).toBeNull();
    expect(leftOut).toEqual({ at: last_polled_at, after: 25_000 });

    for (const task of bulk) task.changedAt -= 10 * 60_000;
    bulk.push({ gid: 'later', createdAt: Date.now(), changedAt: Date.now() });
    await poll();
    expect(await greeted(flow)).toEqual(['later']);
    expect((await health(flow)).left_out).toEqual(leftOut);
  }, 120_000);

  it('starts one run for each mail of a managed Gmail connection too, also where an answer is too large', async () => {
    const link = await call(http().post('/api/connections/managed/link').send({ app: 'gmail' })).expect(201);
    const connectionId = link.body.connection_id as string;
    await call(http().get(`/api/connections/${connectionId}/status`)).expect(200, { status: 'active' });
    composio.mails.push({ id: 'before', at: Date.now() - 1_000 });
    const mailFlow = await goLive('gmail', connectionId, 'gmail.gmail_new_email_received', 'messageId');

    const from = Date.now() + 1;
    const list = Array.from({ length: 130 }, (_, i) => ({
      id: `mail${String(i).padStart(3, '0')}`,
      at: from + i,
      // 20 of these are over the limit, 10 are not.
      text: 'x'.repeat(100_000),
    }));
    composio.mails.push(...list);
    const counts = [];
    for (let i = 0; i < 3; i += 1) {
      await poll();
      counts.push((await greeted(mailFlow)).length);
    }
    expect(await lastError(mailFlow)).toBeNull();
    expect(counts).toEqual([100, 130, 130]);
    expect((await greeted(mailFlow)).sort()).toEqual(list.map((mail) => mail.id));
    const sizes = composio
      .executions()
      .filter(({ call: path }) => path.endsWith('GMAIL_FETCH_EMAILS'))
      .map(({ body }) => (body.arguments as { max_results: number }).max_results);
    expect(new Set(sizes)).toEqual(new Set([20, 10]));
  }, 120_000);
});
