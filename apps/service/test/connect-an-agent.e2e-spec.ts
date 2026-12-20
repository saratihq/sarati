import { randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';

import { Client as McpClient, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Client } from 'pg';
import request from 'supertest';

import { ApiKeysService } from '../src/api-keys/api-keys.service';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { OrgManagementService } from '../src/orgs/org-management.service';
import { insertAccount, sessionFor, type Account } from './support/accounts';
import { lockProbes } from './support/lock-probes';
import { listenOnLoopback } from './support/listen';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const SECRET_KEY = 'connect-an-agent-e2e-secret-key-for-hs256-sessions';

const toolDoc = (toolName: string): Record<string, unknown> => ({
  version: '1.0',
  name: toolName,
  description: '',
  nodes: [
    {
      id: 'trigger',
      name: 'Callable',
      node_type: 'orchestr:tool_trigger',
      type_version: 1,
      parameters: {
        tool_name: toolName,
        description: 'Answers with what it was sent.',
        inputs: [{ name: 'who', type: 'string', description: 'Who it is for', required: true }],
      },
      position: { x: 0, y: 0 },
      metadata: {},
    },
  ],
  edges: [],
  settings: { execution_order: 'v1', extra: {} },
  metadata: {},
});

describe('connect an agent (e2e, isolated DB, real sessions)', () => {
  let app: INestApplication;
  let db: Client;
  let baseUrl: string;
  let databaseUrl: string;
  const probes = lockProbes(
    () => app,
    () => db,
  );
  const http = (): ReturnType<typeof request> => request(app.getHttpServer());
  const as = (token: string, r: request.Test, org?: string): request.Test => {
    const authed = r.set('Authorization', `Bearer ${token}`);
    return org ? authed.set('X-Org-Id', org) : authed;
  };
  const createKey = (who: Account, idempotencyKey: string): request.Test =>
    as(who.session, http().post('/api/api-keys'))
      .set('Idempotency-Key', idempotencyKey)
      .send({ name: 'Build agent', scopes: ['workflow:read'] });
  const keysOf = async (userId: string): Promise<number> =>
    (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM api_keys WHERE user_id = $1`, [userId]))
      .rows[0]!.n;
  const revokeMadeBy = (session: string, idempotencyKey: string): request.Test =>
    as(session, http().post('/api/api-keys/revoke-by-idempotency-key')).send({
      idempotency_key: idempotencyKey,
    });
  const forgetIdempotencyKeys = (userId: string): Promise<unknown> =>
    db.query(`DELETE FROM idempotency_keys WHERE user_id = $1`, [userId]);
  const HOUR_MS = 60 * 60_000;

  beforeAll(async () => {
    databaseUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: databaseUrl });
    await db.connect();
    process.env.DATABASE_URL = databaseUrl;
    process.env.PGBOSS_ENABLED = 'false';
    process.env.THROTTLE_LIMIT = '10000';
    process.env.MOCK_AUTH = 'false';
    process.env.DBOS_ENABLED = 'false';
    process.env.LOCAL_AUTH_ENABLED = 'true';
    process.env.SECRET_KEY = SECRET_KEY;
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    await app.init();
    await listenOnLoopback(app);
    baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.end();
    process.env.DATABASE_URL = ADMIN_URL;
  });

  it('lists the personal workspace’s callable workflows to a session sent in no workspace, marking a shared name, and its unshared names are exactly an invoke key’s tools', async () => {
    const ada = await insertAccount(db, 'callable', SECRET_KEY);
    const team = (await app.get(OrgManagementService).createOrg(ada.id, 'Team')).id;
    const publish = (doc: Record<string, unknown>, org?: string): Promise<request.Response> =>
      as(ada.session, http().post('/api/deploy'), org).send({ workflow_json: doc }).expect(201);
    await publish(toolDoc('greet_person'));
    await publish(toolDoc('Daily digest'));
    await publish(toolDoc('daily-digest'));
    await publish(toolDoc('team_only'), team);

    const listed = await as(ada.session, http().get('/api/workflows/callable')).expect(200);
    const rows = (listed.body.workflows as Array<{ name: string; name_shared: boolean }>).map((w) => [
      w.name,
      w.name_shared,
    ]);
    expect(rows).toEqual([
      ['daily_digest', true],
      ['daily_digest', true],
      ['greet_person', false],
    ]);

    const minted = await as(ada.session, http().post('/api/api-keys'))
      .send({ name: 'Workflow tools', scopes: ['workflow:invoke'] })
      .expect(201);
    const client = new McpClient({ name: 'connect-e2e', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${minted.body.key as string}` } },
      }),
    );
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual(rows.filter(([, shared]) => !shared).map(([name]) => name));
    } finally {
      await client.close();
    }
  });

  it('refuses a key to an account with no personal workspace, saying so by its code', async () => {
    const id = randomUUID();
    await db.query(
      `INSERT INTO users (id, email, name, email_verified, created_at, updated_at) VALUES ($1, $2, 'Nomad', true, now(), now())`,
      [id, `nomad-${randomBytes(4).toString('hex')}@e2e.local`],
    );
    const session = await sessionFor(db, id, SECRET_KEY);
    const refused = await as(session, http().post('/api/api-keys'))
      .send({ name: 'Build agent', scopes: ['workflow:read'] })
      .expect(409);
    expect(refused.body.code).toBe('no_personal_workspace');
  });

  it('answers a retry sent while the first create still runs as in progress by its code, then as shown once, and makes one key', async () => {
    const bo = await insertAccount(db, 'retry', SECRET_KEY);
    const idempotencyKey = `connect-${randomBytes(8).toString('hex')}`;
    const blocker = new Client({ connectionString: databaseUrl });
    await blocker.connect();
    let held = false;
    try {
      await blocker.query('BEGIN');
      held = true;
      await blocker.query('LOCK TABLE api_keys IN EXCLUSIVE MODE');
      const first = createKey(bo, idempotencyKey).then((res) => res);
      await probes.lockWaiters(1);

      const during = await createKey(bo, idempotencyKey).expect(409);
      expect(during.body.code).toBe('idempotency_in_progress');

      await blocker.query('COMMIT');
      held = false;
      const made = await first;
      expect(made.status).toBe(201);
      expect(made.body.key).toMatch(/^ork_/);
    } finally {
      if (held) await blocker.query('ROLLBACK');
      await blocker.end();
    }

    const after = await createKey(bo, idempotencyKey).expect(409);
    expect(after.body.code).toBe('answer_shown_once');
    expect(await keysOf(bo.id)).toBe(1);
  });

  it('refuses a create sent again with its Idempotency-Key after the service forgot that key, as shown once and ahead of confirming it’s you, and the database never holds a second key for it', async () => {
    const cy = await insertAccount(db, 'late', SECRET_KEY);
    const idempotencyKey = `late-${randomBytes(8).toString('hex')}`;
    await createKey(cy, idempotencyKey).expect(201);
    await forgetIdempotencyKeys(cy.id);
    const unconfirmed = await sessionFor(db, cy.id, SECRET_KEY, { verifiedAgoMs: HOUR_MS });

    const late = await as(unconfirmed, http().post('/api/api-keys'))
      .set('Idempotency-Key', idempotencyKey)
      .send({ name: 'Build agent', scopes: ['workflow:read'] })
      .expect(409);
    expect(late.body.code).toBe('answer_shown_once');
    expect((await createKey(cy, idempotencyKey).expect(409)).body.code).toBe('answer_shown_once');

    await forgetIdempotencyKeys(cy.id);
    expect((await createKey(cy, idempotencyKey).expect(409)).body.code).toBe('answer_shown_once');
    const issuedAgain = app
      .get(ApiKeysService)
      .issue(cy.id, 'Build agent', ['workflow:read'], idempotencyKey);
    await expect(issuedAgain).rejects.toMatchObject({ response: { code: 'answer_shown_once' }, status: 409 });
    expect(await keysOf(cy.id)).toBe(1);
  });

  it('revokes by its Idempotency-Key exactly the key that create made, at any age and from a session not lately confirmed: never one of the same name made since, nor another account’s made with the same Idempotency-Key, and none when it made no live key', async () => {
    const di = await insertAccount(db, 'revoker', SECRET_KEY);
    const ed = await insertAccount(db, 'bystander', SECRET_KEY);
    const lost = `lost-${randomBytes(8).toString('hex')}`;
    const works = async (key: string): Promise<number> =>
      (await as(key, http().get('/api/workflows'))).status;
    const made = await createKey(di, lost).expect(201);
    expect((await revokeMadeBy(ed.session, lost).expect(200)).body).toEqual({ status: 'none' });
    expect(await works(made.body.key as string)).toBe(200);

    const sameName = await as(di.session, http().post('/api/api-keys'))
      .send({ name: 'Build agent', scopes: ['workflow:read'] })
      .expect(201);
    const edsOwn = await createKey(ed, lost).expect(201);
    await forgetIdempotencyKeys(di.id);
    const unconfirmed = await sessionFor(db, di.id, SECRET_KEY, { verifiedAgoMs: 25 * HOUR_MS });

    expect((await revokeMadeBy(unconfirmed, `never-${lost}`).expect(200)).body).toEqual({ status: 'none' });
    expect((await revokeMadeBy(unconfirmed, lost).expect(200)).body).toEqual({ status: 'revoked' });
    expect((await revokeMadeBy(unconfirmed, lost).expect(200)).body).toEqual({ status: 'none' });

    expect(await works(made.body.key as string)).toBe(401);
    expect(await works(sameName.body.key as string)).toBe(200);
    expect(await works(edsOwn.body.key as string)).toBe(200);
    expect((await revokeMadeBy(sameName.body.key as string, lost).expect(403)).body.detail).toMatch(
      /API keys cannot manage API keys/,
    );
  });
});
