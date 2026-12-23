import type { INestApplication } from '@nestjs/common';
import { Client } from 'pg';
import request from 'supertest';

import { AccountDeletionService } from '../src/accounts/account-deletion.service';
import { insertAccount, type Account } from './support/accounts';
import { bootDeletionApp } from './support/deletion-harness';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const SECRET_KEY = 'an-e2e-secret-key-for-text-cut-inside-an-emoji';
const CUT = 'cut \ud83d';

describe('a name cut inside an emoji (e2e)', () => {
  let app: INestApplication;
  let db: Client;
  const as = (who: Account, path: string, body: object) =>
    request(app.getHttpServer()).post(path).set('Authorization', `Bearer ${who.session}`).send(body);
  // Reads into every event, as an account's deletion does.
  const recorded = async (type: string, actor: Account): Promise<unknown[]> =>
    (
      await db.query<{ payload: unknown }>(
        `SELECT payload::jsonb AS payload FROM domain_events WHERE type = $1 AND actor_user_id = $2`,
        [type, actor.id],
      )
    ).rows.map((row) => row.payload);

  beforeAll(async () => {
    const url = await createE2eDatabase(ADMIN_URL);
    Object.assign(process.env, {
      DATABASE_URL: url,
      PGBOSS_ENABLED: 'false',
      MOCK_AUTH: 'false',
      LOCAL_AUTH_ENABLED: 'true',
      SECRET_KEY,
    });
    db = new Client({ connectionString: url });
    await db.connect();
    await insertAccount(db, 'witness', SECRET_KEY);
    app = await bootDeletionApp([]);
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db.end();
    process.env.DATABASE_URL = ADMIN_URL;
  });

  it('is accepted and recorded whole, in a workspace’s events and an API key’s, and somebody else’s account can still be deleted', async () => {
    const [maker, leaver] = [
      await insertAccount(db, 'maker', SECRET_KEY),
      await insertAccount(db, 'leaver', SECRET_KEY),
    ];
    await as(maker, '/api/orgs', { name: CUT }).expect(201);
    await as(maker, '/api/orgs', { name: String.raw`plain \ud83d 😀` }).expect(201);
    await as(maker, '/api/api-keys', { name: CUT, scopes: ['workflow:read'] }).expect(201);

    expect(await recorded('org.created', maker)).toEqual([
      expect.objectContaining({ name: 'cut �' }),
      expect.objectContaining({ name: String.raw`plain \ud83d 😀` }),
    ]);
    expect(await recorded('api_key.created', maker)).toEqual([expect.objectContaining({ name: 'cut �' })]);

    await as(leaver, '/api/account/deletion', { confirm_email: leaver.email }).expect(202);
    await app.get(AccountDeletionService).finish(leaver.id);
    const { rows } = await db.query(`SELECT email FROM users WHERE id = $1`, [leaver.id]);
    expect(rows).toEqual([{ email: `deleted-${leaver.id}@deleted.invalid` }]);
  });
});
