import { insertAccount } from './support/accounts';
import { insertApiKey } from './support/api-keys';
import { webhookDoc } from './support/deletion-harness';
import { lastReleaseWithout } from './support/earlier-build';
import { OidcBrowser } from './support/oidc-browser';
import { type RealIdp, startRealIdp } from './support/oidc-idp';
import { rollbackSuite } from './support/rollback';
import { FRONTEND_URL, REDIRECT_URI, newBinding } from './support/sso-app';

const BEFORE_052 = lastReleaseWithout('apps/service/db/migrations/052_account_tombstone.sql');
const PASSWORD_SIGN_IN = {
  MOCK_AUTH: 'false',
  LOCAL_AUTH_ENABLED: 'true',
  SECRET_KEY: 'an-e2e-secret-key-for-a-tombstone-across-a-rollback',
};
const SUBJECT = 'sub-gone';
const PRECONDITION = `SELECT count(*)::int AS n FROM users
  WHERE deleted_at IS NOT NULL
    AND (deleted_at > now() - interval '12 hours' OR email <> 'deleted-' || id || '@deleted.invalid')`;

/** A finished tombstone this build made, read by the last release before 052 on the same database (child processes, password sign-in). */
describe(`a deleted account on ${BEFORE_052.tag}, gone back to from this version (e2e)`, () => {
  const rollback = rollbackSuite(BEFORE_052.sha, () => undefined);
  let base = '';
  let idp: RealIdp;
  const signInEnv = (): Record<string, string> => ({
    ...PASSWORD_SIGN_IN,
    FRONTEND_URL,
    OIDC_ISSUER: idp.issuer,
    OIDC_CLIENT_ID: idp.clientId,
    OIDC_CLIENT_SECRET: idp.clientSecret,
  });

  afterAll(async () => {
    await idp?.stop();
  });

  const call = async (
    method: string,
    path: string,
    { body, token, org }: { body?: unknown; token?: string; org?: string } = {},
  ): Promise<{ status: number; body: Record<string, unknown> }> => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(org ? { 'x-org-id': org } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  };
  const signIn = (email: string, password: string) =>
    call('POST', '/api/auth/local/login', { body: { email, password } });

  /** A single sign-on as `SUBJECT`, the browser's part driven against the provider; the account it signs in to, or none. */
  const singleSignOn = async (): Promise<string | undefined> => {
    const { binding, bindingHash } = newBinding();
    const started = await call('POST', '/api/auth/oidc/start', { body: { binding_hash: bindingHash } });
    expect(started.status).toBe(200);
    const callback = await new OidcBrowser().authorize(
      started.body.authorize_url as string,
      REDIRECT_URI,
      SUBJECT,
    );
    const done = await call('POST', '/api/auth/oidc/complete', {
      body: { code: callback.code, state: started.body.state, binding, iss: callback.iss },
    });
    expect(done.status).toBe(200);
    return (done.body.user as { id?: string } | undefined)?.id;
  };

  it('lists and opens a review the deleted account wrote as Deleted user, refuses its password, single sign-on and API key, and signs in every other account', async () => {
    const db = rollback.db();
    const owner = await insertAccount(db, 'owner', PASSWORD_SIGN_IN.SECRET_KEY);
    const gone = await insertAccount(db, 'gone', PASSWORD_SIGN_IN.SECRET_KEY);
    const other = await insertAccount(db, 'other', PASSWORD_SIGN_IN.SECRET_KEY);
    idp = await startRealIdp({
      redirectUri: REDIRECT_URI,
      accounts: { [SUBJECT]: { email: gone.email, email_verified: true, name: gone.name } },
    });
    let service = await rollback.boot('this', signInEnv());
    base = service.base;
    await db.query(
      `INSERT INTO user_identities (id, user_id, issuer, subject, email_at_link, created_at)
       VALUES (gen_random_uuid(), $1, $2, $3, $4, now())`,
      [gone.id, idp.issuer, SUBJECT, gone.email],
    );
    expect(await singleSignOn()).toBe(gone.id);

    const team = (await call('POST', '/api/orgs', { body: { name: 'Team' }, token: owner.session })).body
      .id as string;
    await db.query(
      `INSERT INTO org_members (id, org_id, user_id, role, created_at) VALUES (gen_random_uuid(), $1, $2, 'admin', now())`,
      [team, gone.id],
    );
    const as = { token: gone.session, org: team };
    const deployed = await call('POST', '/api/deploy', {
      ...as,
      body: { workflow_json: webhookDoc('kept') },
    });
    expect(deployed.status).toBe(201);
    const wf = deployed.body.workflow_id as string;
    expect(
      (await call('POST', `/api/workflows/${wf}/branches`, { ...as, body: { name: 'lane' } })).status,
    ).toBe(201);
    const lane = webhookDoc('kept');
    const [trigger, shape] = lane.nodes as Array<Record<string, unknown>>;
    lane.nodes = [trigger, { ...shape, parameters: { texts: ['on the lane'] } }];
    expect(
      (
        await call('POST', `/api/workflows/${wf}/commit`, {
          ...as,
          body: { workflow_json: lane, branch: 'lane' },
        })
      ).status,
    ).toBe(201);
    const review = await call('POST', `/api/workflows/${wf}/reviews`, {
      ...as,
      body: { source_branch: 'lane', title: 'Their review' },
    });
    expect(review.status).toBe(201);
    const key = await insertApiKey(db, gone.id, team);

    expect(
      (
        await call('POST', '/api/account/deletion', {
          token: gone.session,
          body: { confirm_email: gone.email },
        })
      ).status,
    ).toBe(202);
    await rollback.eventually(
      async () =>
        (await db.query(`SELECT email FROM users WHERE id = $1`, [gone.id])).rows[0]?.email as string,
      (email) => email === `deleted-${gone.id}@deleted.invalid`,
      'the deletion finishing',
    );
    await db.query(`UPDATE users SET deleted_at = now() - interval '13 hours' WHERE id = $1`, [gone.id]);
    expect((await db.query(PRECONDITION)).rows).toEqual([{ n: 0 }]);
    await service.crash();

    expect(await rollback.migrate('earlier')).toContain('schema is up to date');
    service = await rollback.boot('earlier', signInEnv());
    base = service.base;

    const ownerIn = await signIn(owner.email, owner.password);
    expect(ownerIn.status).toBe(200);
    const reader = { token: ownerIn.body.token as string, org: team };
    const listed = await call('GET', `/api/workflows/${wf}/reviews`, reader);
    expect(listed.status).toBe(200);
    expect(listed.body.reviews).toEqual([
      expect.objectContaining({ id: review.body.id, author_name: 'Deleted user' }),
    ]);
    const opened = await call('GET', `/api/workflows/${wf}/reviews/${review.body.id as string}`, reader);
    expect(opened.status).toBe(200);
    expect(opened.body).toEqual(expect.objectContaining({ author_name: 'Deleted user' }));

    expect((await signIn(gone.email, gone.password)).status).toBe(401);
    expect((await signIn(`deleted-${gone.id}@deleted.invalid`, gone.password)).status).toBe(401);
    expect((await call('GET', '/api/auth/me', { token: key })).status).toBe(401);
    const signedIn = await singleSignOn();
    expect(signedIn).toEqual(expect.any(String));
    expect(signedIn).not.toBe(gone.id);
    expect((await signIn(other.email, other.password)).status).toBe(200);
  }, 300_000);
});
