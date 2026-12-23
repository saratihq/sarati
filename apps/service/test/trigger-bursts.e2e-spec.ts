import { randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { FetchLike } from '@sarati/actions-sdk';
import { Client } from 'pg';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { SDK_POLLING_FETCH } from '../src/providers/sdk-polling.provider';
import { HeldWritesStore } from '../src/triggers/activation-store';
import { TriggerReconcilerService } from '../src/triggers/canvas/trigger-reconciler.service';
import { TriggersService } from '../src/triggers/triggers.service';
import { insertApiKey } from './support/api-keys';
import { listenOnLoopback } from './support/listen';
import { insertPersonalOrgs } from './support/personal-org';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

interface Contact {
  id: string;
  createdAt: number;
}

/** HubSpot's contact search over `contacts`: oldest first, 100 a page. */
let contacts: Contact[] = [];
const hubspot: FetchLike = (_input, init) => {
  const { filterGroups, limit, after } = JSON.parse(String(init?.body)) as {
    filterGroups: Array<{ filters: Array<{ value: string }> }>;
    limit: number;
    after?: string;
  };
  const since = Number(filterGroups[0]!.filters[0]!.value);
  const hits = contacts.filter((c) => c.createdAt >= since).sort((a, b) => a.createdAt - b.createdAt);
  const from = Number(after ?? 0);
  const next = from + limit;
  const body = JSON.stringify({
    results: hits.slice(from, next).map((c) => {
      const createdate = new Date(c.createdAt).toISOString();
      return { id: c.id, createdAt: createdate, properties: { createdate } };
    }),
    paging: next < hits.length ? { next: { after: String(next) } } : {},
  });
  return Promise.resolve({
    status: 200,
    headers: {
      forEach: (cb: (value: string, key: string) => void) => cb('application/json', 'content-type'),
    },
    text: () => Promise.resolve(body),
    arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
  });
};

const DOC = {
  version: '1.0',
  name: 'greet new contacts',
  description: '',
  nodes: [
    {
      id: 'trigger',
      name: 'When a contact is created',
      node_type: 'hubspot.new_contact',
      type_version: 1,
      parameters: {},
      position: { x: 0, y: 0 },
      metadata: { trigger: true },
    },
    {
      id: 'greet',
      name: 'Greet',
      node_type: 'text.concat',
      type_version: 1,
      parameters: { texts: ['hello ', '{{trigger.id}}'], separator: '' },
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
};

describe('a trigger after an import (e2e, stubbed HubSpot)', () => {
  let app: INestApplication;
  let db: Client;
  let workflowId = '';

  const user = randomUUID();
  const org = randomUUID();
  const key = 'ork_e2e_bursts_aaaaaaaaaaaaaaaaaaaaaaaaa';

  const call = (r: request.Test): request.Test => r.set('Authorization', `Bearer ${key}`);
  const http = (): ReturnType<typeof request> => request(app.getHttpServer());
  const poll = (): Promise<void> => app.get(TriggersService).runActivationPollCycle();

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

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(SDK_POLLING_FETCH)
      .useValue(hubspot)
      .compile();
    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    await app.init();
    await listenOnLoopback(app);

    const connection = await call(
      http()
        .post('/api/connections')
        .send({ provider: 'hubspot', credential: { value: 'token-e2e' } }),
    ).expect(201);
    const env = await db.query<{ id: string }>(
      `SELECT id FROM environments WHERE org_id = $1 AND lower(name) = 'production'`,
      [org],
    );
    await call(
      http()
        .put(`/api/environments/${env.rows[0]!.id}/slots/hubspot`)
        .send({ connection_id: connection.body.id }),
    ).expect(200);
    contacts = [{ id: 'before', createdAt: Date.now() - 5_000 }];
    const deployed = await call(http().post('/api/deploy').send({ workflow_json: DOC })).expect(201);
    workflowId = deployed.body.workflow_id as string;
    await app.get(TriggerReconcilerService).reconcile(workflowId);
  }, 60_000);

  afterAll(async () => {
    await app.close();
    await db.end();
    process.env.DATABASE_URL = ADMIN_URL;
  });

  afterEach(() => jest.restoreAllMocks());

  /** The contacts whose run finished, in the order their runs started. */
  async function greeted(): Promise<string[]> {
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

  async function lastError(): Promise<string | null> {
    const rows = await db.query<{ last_error: string | null }>(
      `SELECT last_error FROM runtime_trigger_activations WHERE workflow_id = $1`,
      [workflowId],
    );
    return rows.rows[0]!.last_error;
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
    for (let i = 0; i < 4; i += 1) {
      await poll();
      counts.push((await greeted()).length);
    }
    expect(await lastError()).toBeNull();
    expect(counts).toEqual([100, 200, 250, 250]);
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
});
