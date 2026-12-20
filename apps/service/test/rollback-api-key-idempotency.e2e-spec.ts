import { randomBytes, randomUUID } from 'node:crypto';

import { hashPassword } from '../src/auth/local/password';
import { lastReleaseWithout } from './support/earlier-build';
import { insertPersonalOrgs } from './support/personal-org';
import { rollbackSuite } from './support/rollback';

const BEFORE_064 = lastReleaseWithout('apps/service/db/migrations/064_api_key_idempotency.sql');
const PASSWORD = 'a-password-long-enough';
const PASSWORD_SIGN_IN = {
  MOCK_AUTH: 'false',
  LOCAL_AUTH_ENABLED: 'true',
  SECRET_KEY: 'an-e2e-secret-key-for-key-idempotency-across-a-rollback',
};

/** The last release before 064 on a database this version upgraded, making keys there with an Idempotency-Key, and this version booted back over them (child processes, password sign-in). */
describe(`an API key made with an Idempotency-Key across a rollback to ${BEFORE_064.tag} and back (e2e)`, () => {
  const rollback = rollbackSuite(BEFORE_064.sha, () => undefined);
  const ada = randomUUID();
  let base = '';

  const call = async (
    method: string,
    path: string,
    opts: { body?: unknown; bearer?: string; idempotencyKey?: string } = {},
  ): Promise<{ status: number; body: Record<string, unknown> }> => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(opts.bearer ? { authorization: `Bearer ${opts.bearer}` } : {}),
        ...(opts.idempotencyKey ? { 'idempotency-key': opts.idempotencyKey } : {}),
      },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  };
  const signIn = async (): Promise<string> =>
    (await call('POST', '/api/auth/local/login', { body: { email: 'ada-064@x.test', password: PASSWORD } }))
      .body.token as string;
  const create = (bearer: string, name: string, idempotencyKey: string) =>
    call('POST', '/api/api-keys', { bearer, idempotencyKey, body: { name, scopes: ['workflow:read'] } });
  const works = async (key: string): Promise<number> =>
    (await call('GET', '/api/workflows', { bearer: key })).status;
  const kept = async (): Promise<Array<{ name: string; kept: boolean; live: boolean }>> =>
    (
      await rollback
        .db()
        .query<{ name: string; kept: boolean; live: boolean }>(
          `SELECT name, idempotency_key_hash IS NOT NULL AS kept, revoked_at IS NULL AS live FROM api_keys ORDER BY name`,
        )
    ).rows;

  it('keeps the Idempotency-Key of a key made here through a release that knows nothing of it, which makes and revokes keys as before, and coming back refuses a late repeat and revokes by it only the key made here', async () => {
    const db = rollback.db();
    await db.query(
      `INSERT INTO users (id, email, name, hashed_password, created_at, updated_at) VALUES ($1, 'ada-064@x.test', 'ada', $2, now(), now())`,
      [ada, await hashPassword(PASSWORD)],
    );
    await insertPersonalOrgs(db, { id: randomUUID(), userId: ada, name: 'ada' });
    const [here, there] = [
      `here-${randomBytes(6).toString('hex')}`,
      `there-${randomBytes(6).toString('hex')}`,
    ];

    await rollback.migrate('this');
    let service = await rollback.boot('this', PASSWORD_SIGN_IN);
    base = service.base;
    const madeHere = await create(await signIn(), 'made here', here);
    expect(madeHere.status).toBe(201);
    await service.crash();

    expect(await rollback.migrate('earlier')).toContain('schema is up to date');
    service = await rollback.boot('earlier', PASSWORD_SIGN_IN);
    base = service.base;
    const session = await signIn();
    expect(await works(madeHere.body.key as string)).toBe(200);
    const madeThere = await create(session, 'made there', there);
    expect(madeThere.status).toBe(201);
    expect((await create(session, 'made there', there)).body.code).toBe('answer_shown_once');
    const revokedThere = await create(session, 'revoked there', `gone-${there}`);
    expect(
      (await call('DELETE', `/api/api-keys/${revokedThere.body.id as string}`, { bearer: session })).status,
    ).toBe(200);
    expect(await works(madeThere.body.key as string)).toBe(200);
    expect(await kept()).toEqual([
      { name: 'made here', kept: true, live: true },
      { name: 'made there', kept: false, live: true },
      { name: 'revoked there', kept: false, live: false },
    ]);
    await service.crash();

    expect(await rollback.migrate('this')).toContain('schema is up to date');
    service = await rollback.boot('this', PASSWORD_SIGN_IN);
    base = service.base;
    await db.query(`DELETE FROM idempotency_keys`);
    const back = await signIn();
    expect((await create(back, 'made here', here)).body.code).toBe('answer_shown_once');
    const revokeMadeBy = (idempotencyKey: string) =>
      call('POST', '/api/api-keys/revoke-by-idempotency-key', {
        bearer: back,
        body: { idempotency_key: idempotencyKey },
      });
    expect((await revokeMadeBy(there)).body).toEqual({ status: 'none' });
    expect((await revokeMadeBy(here)).body).toEqual({ status: 'revoked' });
    expect([await works(madeHere.body.key as string), await works(madeThere.body.key as string)]).toEqual([
      401, 200,
    ]);
  }, 300_000);
});
