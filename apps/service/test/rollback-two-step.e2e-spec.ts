import { deletionFinished } from '../src/accounts/account-deletion.sql';
import { sqlOverClient } from '../src/database/sql-port';
import { insertAccount, sessionFor } from './support/accounts';
import { lastReleaseWithout } from './support/earlier-build';
import { rollbackSuite } from './support/rollback';
import { totpNow } from './support/totp';

const BEFORE_060 = lastReleaseWithout('apps/service/db/migrations/060_two_step.sql');
const SECRET = 'an-e2e-secret-key-for-two-step-across-a-rollback';
const PASSWORD_SIGN_IN = { MOCK_AUTH: 'false', LOCAL_AUTH_ENABLED: 'true', SECRET_KEY: SECRET };

interface Answer {
  status: number;
  body: Record<string, unknown>;
}

/** Two-step verification this build turned on, and an answer shown once, on the last release before 060 on the same database and back (child processes, password sign-in). */
describe(`two-step verification on ${BEFORE_060.tag}, gone back to from this version and come back from (e2e)`, () => {
  const rollback = rollbackSuite(BEFORE_060.sha, () => undefined);
  let base = '';

  const call = async (
    method: string,
    path: string,
    opts: { body?: unknown; token?: string; idempotencyKey?: string } = {},
  ): Promise<Answer> => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        'sec-fetch-site': 'same-origin',
        ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
        ...(opts.idempotencyKey ? { 'idempotency-key': opts.idempotencyKey } : {}),
      },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  };

  it("keeps the authenticator and backup codes there, where a password alone signs in, and back here asks for the code again, refuses that release's tokens and a session it would open, finishes a deletion it began, and never shows there an answer shown once here", async () => {
    const db = rollback.db();
    const [ann, bob] = [
      await insertAccount(db, 'rollback-ann', SECRET),
      await insertAccount(db, 'rollback-bob', SECRET),
    ];
    const signIn = (who: { email: string; password: string }) =>
      call('POST', '/api/auth/local/login', { body: { email: who.email, password: who.password } });
    const enrol = async (who: { session: string }): Promise<string> => {
      const started = await call('POST', '/api/account/two-step/totp', { token: who.session, body: {} });
      expect(started.status).toBe(200);
      const secret = started.body.secret as string;
      const confirmed = await call('POST', '/api/account/two-step/totp/confirm', {
        token: who.session,
        body: { code: totpNow(secret) },
      });
      expect(confirmed.status).toBe(200);
      return secret;
    };
    const mintKey = (token: string) =>
      call('POST', '/api/api-keys', {
        token,
        body: { name: 'rollback', scopes: ['workflow:read'] },
        idempotencyKey: 'rollback-key',
      });
    const factorRows = async (userId: string): Promise<{ totp: number; codes: number }> =>
      (
        await db.query<{ totp: number; codes: number }>(
          `SELECT (SELECT count(*)::int FROM user_totp WHERE user_id = $1) AS totp,
                  (SELECT count(*)::int FROM user_backup_codes WHERE user_id = $1) AS codes`,
          [userId],
        )
      ).rows[0]!;

    let service = await rollback.boot('this', PASSWORD_SIGN_IN);
    base = service.base;
    const minted = await mintKey(ann.session);
    expect([minted.status, typeof minted.body.key]).toEqual([201, 'string']);
    await enrol(ann);
    await enrol(bob);
    expect(Object.keys((await signIn(ann)).body)).toContain('second_factor_token');
    await service.crash();

    expect(await rollback.migrate('earlier')).toContain('schema is up to date');
    service = await rollback.boot('earlier', PASSWORD_SIGN_IN);
    base = service.base;
    const there = await signIn(ann);
    expect([there.status, typeof there.body.token]).toEqual([200, 'string']);
    const replayedThere = await mintKey(there.body.token as string);
    expect([replayedThere.status, replayedThere.body.code, replayedThere.body.key]).toEqual([
      409,
      'answer_shown_once',
      undefined,
    ]);
    expect(
      (await db.query(`SELECT count(*)::int AS n FROM api_keys WHERE user_id = $1`, [ann.id])).rows,
    ).toEqual([{ n: 1 }]);
    const bobThere = await signIn(bob);
    expect(bobThere.status).toBe(200);
    expect(
      (
        await call('POST', '/api/account/deletion', {
          token: bobThere.body.token as string,
          body: { confirm_email: bob.email },
        })
      ).status,
    ).toBe(202);
    await rollback.eventually(
      async () =>
        (await db.query(`SELECT email FROM users WHERE id = $1`, [bob.id])).rows[0]?.email as string,
      (email) => email === `deleted-${bob.id}@deleted.invalid`,
      'the deletion finishing there',
    );
    expect(await factorRows(ann.id)).toEqual({ totp: 1, codes: 10 });
    expect(await factorRows(bob.id)).toEqual({ totp: 1, codes: 10 });
    await service.crash();

    expect(await rollback.migrate('this')).toContain('schema is up to date');
    service = await rollback.boot('this', PASSWORD_SIGN_IN);
    base = service.base;
    const stale = await call('GET', '/api/auth/me', { token: there.body.token as string });
    expect([stale.status, stale.body.code]).toEqual([401, 'token_rejected']);
    const again = await signIn(ann);
    expect([again.status, again.body.token, typeof again.body.second_factor_token]).toEqual([
      200,
      undefined,
      'string',
    ]);

    const opened = await sessionFor(db, ann.id, SECRET);
    await db.query(`UPDATE auth_sessions SET state = DEFAULT WHERE user_id = $1 AND state = 'active'`, [
      ann.id,
    ]);
    const refused = await call('GET', '/api/auth/me', { token: opened });
    expect([refused.status, refused.body.code]).toEqual([401, 'token_rejected']);

    await rollback.eventually(
      () => deletionFinished(sqlOverClient(db), bob.id),
      (finished) => finished,
      'this build finishing the deletion that release began',
    );
    expect(await factorRows(bob.id)).toEqual({ totp: 0, codes: 0 });
    await service.crash();
  }, 300_000);

  it('never shows here an answer shown once that release kept for an Idempotency-Key, before or after this version migrates, and its migrate keeps none of them', async () => {
    const db = rollback.db();
    const cy = await insertAccount(db, 'rollback-cy', SECRET);
    const signedIn = async (): Promise<string> => {
      const answer = await call('POST', '/api/auth/local/login', {
        body: { email: cy.email, password: cy.password },
      });
      expect([answer.status, typeof answer.body.token]).toEqual([200, 'string']);
      return answer.body.token as string;
    };
    const spellings = ['/api/api-keys', '/api/api-keys/', '/API/Api-Keys', '/Api/Api-keys/'];
    const mintKeys = async (): Promise<Map<string, Answer>> => {
      const token = await signedIn();
      const answers = new Map<string, Answer>();
      for (const path of spellings) {
        answers.set(
          path,
          await call('POST', path, {
            token,
            body: { name: 'there', scopes: ['workflow:read'] },
            idempotencyKey: `minted-there${path}`,
          }),
        );
      }
      return answers;
    };
    const refusedHere = async (): Promise<Record<string, unknown>> => {
      const replayed = [...(await mintKeys()).values()];
      const refusal = replayed[0]!.body;
      expect([refusal.code, refusal.key]).toEqual(['answer_shown_once', undefined]);
      expect(replayed).toEqual(spellings.map(() => ({ status: 409, body: refusal })));
      return refusal;
    };
    const kept = async () =>
      (
        await db.query<{ path: string; status_code: number; body: string }>(
          `SELECT path, status_code, response_body::text AS body FROM idempotency_keys WHERE user_id = $1
            ORDER BY path COLLATE "C"`,
          [cy.id],
        )
      ).rows;

    expect(await rollback.migrate('earlier')).toContain('schema is up to date');
    let service = await rollback.boot('earlier', PASSWORD_SIGN_IN);
    base = service.base;
    const minted = await mintKeys();
    expect([...minted.values()].map((answer) => [answer.status, typeof answer.body.key])).toEqual(
      spellings.map(() => [201, 'string']),
    );
    expect(
      (await kept()).map((row) => [
        row.path,
        row.status_code,
        row.body.includes(minted.get(row.path)!.body.key as string),
      ]),
    ).toEqual([...spellings].sort().map((path) => [path, 201, true]));
    await service.crash();

    service = await rollback.boot('this', PASSWORD_SIGN_IN);
    base = service.base;
    const refusal = await refusedHere();
    await service.crash();

    expect(await rollback.migrate('this')).toContain('schema is up to date');
    expect((await kept()).map((row) => [row.path, row.status_code, JSON.parse(row.body)])).toEqual(
      [...spellings].sort().map((path) => [path, 409, refusal]),
    );
    service = await rollback.boot('this', PASSWORD_SIGN_IN);
    base = service.base;
    expect(await refusedHere()).toEqual(refusal);
    expect(
      (await db.query(`SELECT count(*)::int AS n FROM api_keys WHERE user_id = $1`, [cy.id])).rows,
    ).toEqual([{ n: spellings.length }]);
    await service.crash();
  }, 300_000);
});
