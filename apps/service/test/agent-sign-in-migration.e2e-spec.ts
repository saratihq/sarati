import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Client } from 'pg';

import { AppModule } from '../src/app.module';
import { pkceChallenge } from '../src/common/pkce';
import { CANARIES } from '../src/database/schema-guard';
import { AgentGrantsService } from '../src/mcp-auth/agent-grants.service';
import { insertAccount } from './support/accounts';
import { THIS_SERVICE } from './support/service-process';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const SECRET_KEY = 'agent-sign-in-migration-e2e-secret-key-hs256';
const CLIENT_ID = 'old-065-client';
const REDIRECT_URI = 'http://127.0.0.1:9/callback';
const CANARY_065 = CANARIES.find((c) => c.migration === '065_agent_sign_in.sql')!;
const SET = [
  'DATABASE_URL',
  'PGBOSS_ENABLED',
  'DBOS_ENABLED',
  'LOCAL_AUTH_ENABLED',
  'SECRET_KEY',
  'PUBLIC_BASE_URL',
];

/** What the image runs before the service: every migration, in order; the lines it printed about 065. */
async function migrate(databaseUrl: string): Promise<string[]> {
  const { stdout } = await promisify(execFile)(process.execPath, ['scripts/migrate-db.mjs'], {
    cwd: THIS_SERVICE,
    env: { ...process.env, DATABASE_URL: databaseUrl },
  });
  return stdout.split('\n').filter((line) => line.includes('065'));
}

/** 065 as it first shipped had no `granted_at` and no `successor_sealed`; `db:migrate` re-runs it on every boot. Scratch DB. */
describe('migration 065 on a database an earlier 065 made (scratch DB)', () => {
  const before = Object.fromEntries(SET.map((name) => [name, process.env[name]]));
  let databaseUrl = '';
  let db: Client;
  let app: INestApplication | undefined;

  beforeAll(async () => {
    databaseUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: databaseUrl });
    await db.connect();
    await db.query('ALTER TABLE agent_oauth_clients DROP COLUMN granted_at');
    await db.query('ALTER TABLE agent_tokens DROP COLUMN successor_sealed');
    await db.query(
      `INSERT INTO agent_oauth_clients (client_id, client_name, redirect_uris) VALUES ($1, 'Old agent', $2::json)`,
      [CLIENT_ID, JSON.stringify([REDIRECT_URI])],
    );
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.end();
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it('gains the columns added since on the first run and changes nothing on the second; the service then boots past the schema guard, approves an agent and gives a reused refresh token its same pair', async () => {
    expect((await db.query(CANARY_065.probe)).rowCount).toBe(0);
    expect(await migrate(databaseUrl)).toEqual(['applied 065_agent_sign_in.sql']);
    expect(await migrate(databaseUrl)).toEqual(['applied 065_agent_sign_in.sql']);
    expect(
      (
        await db.query(
          `SELECT table_name, column_name, data_type FROM information_schema.columns
            WHERE table_schema = 'public' AND column_name IN ('granted_at', 'successor_sealed')
              AND table_name IN ('agent_oauth_clients', 'agent_tokens')
            ORDER BY table_name`,
        )
      ).rows,
    ).toEqual([
      { table_name: 'agent_oauth_clients', column_name: 'granted_at', data_type: 'timestamp with time zone' },
      { table_name: 'agent_tokens', column_name: 'successor_sealed', data_type: 'text' },
    ]);
    expect((await db.query(CANARY_065.probe)).rowCount).toBe(1);

    Object.assign(process.env, {
      DATABASE_URL: databaseUrl,
      PGBOSS_ENABLED: 'false',
      DBOS_ENABLED: 'false',
      LOCAL_AUTH_ENABLED: 'true',
      SECRET_KEY,
      PUBLIC_BASE_URL: 'http://127.0.0.1:1',
    });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ bufferLogs: true });
    await app.init();

    const grants = app.get(AgentGrantsService);
    const { resource } = grants.urls();
    const person = await insertAccount(db, 'old-065', SECRET_KEY);
    const verifier = randomUUID().repeat(2);
    const handle = await grants.openRequest({
      clientId: CLIENT_ID,
      clientName: 'Old agent',
      redirectUri: REDIRECT_URI,
      state: null,
      codeChallenge: pkceChallenge(verifier),
      resource,
    });
    const code = new URL(await grants.approve(person.id, handle, ['workflow:read'])).searchParams.get(
      'code',
    )!;
    expect(
      (
        await db.query(
          'SELECT granted_at IS NOT NULL AS approved FROM agent_oauth_clients WHERE client_id = $1',
          [CLIENT_ID],
        )
      ).rows,
    ).toEqual([{ approved: true }]);
    const issued = await grants.redeemCode(CLIENT_ID, {
      code,
      redirectUri: REDIRECT_URI,
      codeVerifier: verifier,
      resource,
    });
    const rotated = await grants.refresh(CLIENT_ID, issued.refresh_token, resource);
    expect(await grants.refresh(CLIENT_ID, issued.refresh_token, resource)).toMatchObject({
      access_token: rotated.access_token,
      refresh_token: rotated.refresh_token,
    });
  }, 120_000);
});
