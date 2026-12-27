import { randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Client } from 'pg';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import {
  MANAGED_INTEGRATION_PROVIDER,
  type ManagedIntegrationProvider,
} from '../src/providers/managed-integration-provider';
import { TriggerReconcilerService } from '../src/triggers/canvas/trigger-reconciler.service';
import { TriggersService } from '../src/triggers/triggers.service';
import { insertApiKey } from './support/api-keys';
import { until } from './support/limits-fixture';
import { listenOnLoopback } from './support/listen';
import { insertPersonalOrgs } from './support/personal-org';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

/** A canvas-node polling workflow — the kind whose activation records poll health. */
function pollingDoc(): Record<string, unknown> {
  return {
    version: '1.0',
    name: 'health target',
    description: '',
    nodes: [
      {
        id: 'trigger',
        name: 'When new mail arrives',
        node_type: 'gmail.gmail_new_email_received',
        type_version: 1,
        parameters: {},
        position: { x: 0, y: 0 },
        metadata: { trigger: true },
      },
      {
        id: 'announce',
        name: 'Announce',
        node_type: 'text.concat',
        type_version: 1,
        parameters: { texts: ['polled: ', '{{trigger.title}}'], separator: '' },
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

/** A failing poll must land `last_error` + `last_polled_at` on the activation row and surface on the API. */
describe('trigger activation health (e2e, mocked provider)', () => {
  let app: INestApplication;
  let db: Client;
  let provider: ManagedIntegrationProvider;
  let pollSpy: jest.SpyInstance;

  const userA = randomUUID();
  const orgId = randomUUID();
  const keyA = 'ork_e2e_trighealth_aaaaaaaaaaaaaaaaaa';

  const userB = randomUUID();
  const personalB = randomUUID();
  const keyB = 'ork_e2e_trighealth_bbbbbbbbbbbbbbbbbb';

  let wfId = '';

  const asA = (r: request.Test): request.Test => r.set('Authorization', `Bearer ${keyA}`);
  const asB = (r: request.Test): request.Test => r.set('Authorization', `Bearer ${keyB}`);
  const http = (): ReturnType<typeof request> => request(app.getHttpServer());

  const POLL_ERROR = 'Gmail poll failed (503)';

  beforeAll(async () => {
    const e2eUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: e2eUrl });
    await db.connect();

    for (const [userId, personalOrgId, email] of [
      [userA, orgId, 'health-owner@e2e.local'],
      [userB, personalB, 'health-other@e2e.local'],
    ] as const) {
      await db.query(
        `INSERT INTO users (id, email, name, created_at, updated_at) VALUES ($1, $2, 'Health', now(), now())`,
        [userId, email],
      );
      await insertPersonalOrgs(db, { id: personalOrgId, userId: userId, name: 'Health Org' });
    }
    await insertApiKey(db, userB, personalB, { key: keyB });

    process.env.DATABASE_URL = e2eUrl;
    process.env.PGBOSS_ENABLED = 'false';
    process.env.THROTTLE_LIMIT = '10000';
    process.env.MOCK_AUTH = 'false';
    process.env.DRIFT_POLL_INTERVAL_SECONDS = '0';

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    await app.init();
    await listenOnLoopback(app);

    // Mock ONLY the trigger lifecycle — the reconciler still materializes the activation for real.
    provider = app.get<ManagedIntegrationProvider>(MANAGED_INTEGRATION_PROVIDER);
    jest.spyOn(provider, 'enableTrigger').mockResolvedValue(undefined);
    jest.spyOn(provider, 'disableTrigger').mockResolvedValue(undefined);
    pollSpy = jest.spyOn(provider, 'pollTrigger').mockResolvedValue({ events: [], more: false });
    await insertApiKey(db, userA, orgId, { key: keyA });

    // The env slot must be present, or a missing-slot error would mask the poll failure.
    const deployed = await asA(
      http().post('/api/deploy').set('X-Org-Id', orgId).send({ workflow_json: pollingDoc() }),
    ).expect(201);
    wfId = deployed.body.workflow_id as string;

    const envRow = await db.query(
      `SELECT id FROM environments WHERE org_id = $1 AND lower(name) = 'production'`,
      [orgId],
    );
    const prodEnvId = envRow.rows[0].id as string;
    const connId = randomUUID();
    await db.query(
      `INSERT INTO connections (id, user_id, provider, auth_type, credential, created_at, status, org_id)
       VALUES ($1, $2, 'gmail', 'managed', 'enc', now(), 'active', $3)`,
      [connId, userA, orgId],
    );
    await db.query(
      `INSERT INTO environment_connections (environment_id, app, connection_id) VALUES ($1, 'gmail', $2)`,
      [prodEnvId, connId],
    );

    await app.get(TriggerReconcilerService).reconcile(wfId);
  }, 30_000);

  afterAll(async () => {
    await app.close();
    await db.end();
    process.env.DATABASE_URL = ADMIN_URL;
  });

  it('a FAILING poll lands last_error + last_polled_at, and the endpoint surfaces them', async () => {
    // One poll turn that throws — the activation catch records it on the row.
    pollSpy.mockRejectedValueOnce(new Error(POLL_ERROR));
    await app.get(TriggersService).checkAppTriggers();

    const res = await asA(http().get(`/api/triggers/activations?workflow_id=${wfId}`)).expect(200);
    const activations = res.body.activations as Array<Record<string, unknown>>;
    expect(activations).toHaveLength(1);

    const a = activations[0]!;
    expect(a.trigger_type).toBe('gmail.gmail_new_email_received');
    expect(a.kind).toBe('polling');
    expect(a.environment).toBe('production');
    expect(a.active).toBe(true);
    expect(a.status).toBe('error');
    expect(a.last_error).toContain('Gmail poll failed');
    expect(typeof a.last_polled_at).toBe('string');
    expect(Number.isNaN(Date.parse(a.last_polled_at as string))).toBe(false);
  });

  it('a schedule tells when it next starts a run: the time its check goes by, and none while paused', async () => {
    const doc = pollingDoc();
    const [on, say] = doc.nodes as [Record<string, unknown>, Record<string, unknown>];
    on.node_type = 'orchestr:schedule';
    on.parameters = { cron: '0 9 * * *', timezone: 'Asia/Dubai' };
    say.parameters = { texts: ['{{trigger.scheduled_at}}'], separator: '' };
    const deployed = await asA(
      http().post('/api/deploy').set('X-Org-Id', orgId).send({ workflow_json: doc }),
    ).expect(201);
    const daily = deployed.body.workflow_id as string;
    const health = async (): Promise<Record<string, unknown>> => {
      const res = await asA(http().get(`/api/triggers/activations?workflow_id=${daily}`)).expect(200);
      return (res.body.activations as Array<Record<string, unknown>>)[0]!;
    };
    const told = { cron: '0 9 * * *', interval_minutes: null, timezone: 'Asia/Dubai' };
    const DAY = 24 * 60 * 60_000;
    // Nine in Dubai is five o'clock UTC all year.
    const nineAfter = (time: number): string => {
      const nine = new Date(time).setUTCHours(5, 0, 0, 0);
      return new Date(nine > time ? nine : nine + DAY).toISOString();
    };

    const setUp = Date.now();
    expect((await health()).schedule).toEqual({ ...told, next_run_at: nineAfter(setUp) });

    const lastFire = setUp - 1.5 * DAY;
    await db.query(
      `UPDATE runtime_activation_store s SET value = to_json($2::text) FROM runtime_trigger_activations a
        WHERE a.id = s.activation_id AND a.workflow_id = $1 AND s.key = 'schedule.lastFire'`,
      [daily, new Date(lastFire).toISOString()],
    );
    const due = nineAfter(lastFire);
    expect((await health()).schedule).toEqual({ ...told, next_run_at: due });
    await app.get(TriggersService).checkSchedules();
    await until(async () => {
      const { rows } = await db.query(
        `SELECT 1 FROM runtime_runs WHERE workflow_id = $1 AND outputs::text LIKE '%' || $2 || '%'`,
        [daily, due],
      );
      return rows.length === 1;
    }, 'the run of the time the schedule told');
    expect((await health()).schedule).toEqual({ ...told, next_run_at: nineAfter(Date.now()) });

    await db.query(`UPDATE runtime_trigger_activations SET paused = true WHERE workflow_id = $1`, [daily]);
    expect((await health()).schedule).toEqual({ ...told, next_run_at: null });
    // A webhook or feed has no schedule to tell of.
    const res = await asA(http().get(`/api/triggers/activations?workflow_id=${wfId}`)).expect(200);
    expect((res.body.activations as Array<Record<string, unknown>>)[0]!.schedule).toBeNull();
  });

  it('a non-owner is refused — authz mirrors every workflow-scoped read', async () => {
    await asB(http().get(`/api/triggers/activations?workflow_id=${wfId}`)).expect(404);
  });

  it('an unknown workflow is 404 and a missing workflow_id is 400', async () => {
    await asA(http().get(`/api/triggers/activations?workflow_id=${randomUUID()}`)).expect(404);
    await asA(http().get('/api/triggers/activations')).expect(400);
  });
});
