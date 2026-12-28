import { spawn } from 'node:child_process';

import type { INestApplication } from '@nestjs/common';
import { Client } from 'pg';
import request from 'supertest';

import { insertAccount } from './support/accounts';
import { bootDeletionApp } from './support/deletion-harness';
import { THIS_SERVICE } from './support/service-process';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const SECRET_KEY = 'set-password-terminal-e2e-secret-key-long-enough';
/** The command on a stdin that says it is a terminal. */
const ON_A_TERMINAL = `
  Object.assign(process.stdin, { isTTY: true, setRawMode: () => process.stdin });
  require('./src/scripts/set-password.cli.ts');
`;

describe('a password typed into sarati-set-password (e2e, isolated DB)', () => {
  let app: INestApplication;
  let db: Client;
  let databaseUrl = '';

  const setPassword = (email: string, password: string): Promise<{ code: number | null; out: string }> =>
    new Promise((resolve) => {
      const child = spawn(
        process.execPath,
        ['-r', 'ts-node/register/transpile-only', '-e', ON_A_TERMINAL, 'set-password', email],
        { cwd: THIS_SERVICE, env: { PATH: process.env.PATH, DATABASE_URL: databaseUrl, SECRET_KEY } },
      );
      let out = '';
      const asks = ['New password for', 'Repeat it: '];
      const read = (b: Buffer): void => {
        out += b.toString();
        if (asks.length > 0 && out.includes(asks[0]!)) {
          asks.shift();
          child.stdin.write(`${password}\r`);
          if (asks.length === 0) child.stdin.end();
        }
      };
      child.stdout.on('data', read);
      child.stderr.on('data', read);
      child.on('close', (code) => resolve({ code, out }));
    });

  beforeAll(async () => {
    databaseUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: databaseUrl });
    await db.connect();
    Object.assign(process.env, {
      DATABASE_URL: databaseUrl,
      PGBOSS_ENABLED: 'false',
      LOCAL_AUTH_ENABLED: 'true',
      MOCK_AUTH: 'false',
      SECRET_KEY,
      DRIFT_POLL_INTERVAL_SECONDS: '0',
    });
    app = await bootDeletionApp([]);
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db.end();
    process.env.DATABASE_URL = ADMIN_URL;
  }, 60_000);

  it('signs in, accents and all', async () => {
    const { email } = await insertAccount(db, 'accents', SECRET_KEY);
    const password = 'grün-Käse und Brötchen';
    const set = await setPassword(email, password);
    expect(set.out).toContain(`Password updated for ${email}.`);
    expect(set.code).toBe(0);
    await request(app.getHttpServer()).post('/api/auth/local/login').send({ email, password }).expect(200);
  }, 60_000);
});
