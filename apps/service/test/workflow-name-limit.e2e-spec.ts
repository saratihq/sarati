import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Client } from 'pg';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { listenOnLoopback } from './support/listen';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const documentNamed = (name: string): Record<string, unknown> => ({
  version: '1',
  name,
  description: '',
  nodes: [
    {
      id: 'join',
      name: 'Join',
      node_type: 'text.concat',
      type_version: 1,
      parameters: { texts: ['a'] },
      position: { x: 0, y: 0 },
      metadata: {},
    },
  ],
  edges: [],
  settings: { execution_order: 'v1', extra: {} },
  metadata: { engine: 'orchestr' },
});

/** Every way to name a workflow answers a name too long for its column alike, and never with a 500. */
describe("a workflow name's length (e2e, isolated DB, mock auth)", () => {
  let app: INestApplication;
  let db: Client;
  let workflowId: string;

  const http = (): ReturnType<typeof request> => request(app.getHttpServer());
  const deploy = (name: string, live: boolean): request.Test =>
    http()
      .post('/api/deploy')
      .send({ workflow_json: documentNamed(name), live });
  const rename = (name: string): request.Test => http().put(`/api/workflows/${workflowId}`).send({ name });

  const DOORS: [string, (name: string) => request.Test][] = [
    ['a new live workflow', (name) => deploy(name, true)],
    ['a new draft', (name) => deploy(name, false)],
    ['a rename', rename],
  ];

  const names = async (): Promise<string[]> =>
    (await db.query<{ name: string }>('SELECT name FROM workflows ORDER BY created_at')).rows.map(
      (r) => r.name,
    );

  beforeAll(async () => {
    process.env.DATABASE_URL = await createE2eDatabase(ADMIN_URL);
    process.env.PGBOSS_ENABLED = 'false';
    process.env.MOCK_AUTH = 'true';

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    await app.init();
    await listenOnLoopback(app);
    await http().get('/api/auth/me').expect(200);
    db = new Client({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    workflowId = (await deploy('Orders', true).expect(201)).body.workflow_id as string;
  }, 30_000);

  afterAll(async () => {
    await db.end();
    await app.close();
    process.env.DATABASE_URL = ADMIN_URL;
    process.env.MOCK_AUTH = 'false';
  });

  it.each(DOORS)('refuses %s of 256 characters, says the limit and writes nothing', async (_door, name) => {
    const before = await names();
    const refused = await name('n'.repeat(256)).expect(400);
    expect(refused.body.detail).toBe(
      "A workflow's name can have at most 255 characters, and this one has 256. Choose a shorter one.",
    );
    expect(await names()).toEqual(before);
  });

  it.each(DOORS)('takes %s of 255, an emoji counted as one', async (_door, name) => {
    const longest = '🚀'.repeat(255);
    const { status } = await name(longest);
    expect(status).toBeLessThan(300);
    expect(await names()).toContain(longest);
  });
});
