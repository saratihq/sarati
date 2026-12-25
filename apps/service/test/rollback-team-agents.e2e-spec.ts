import { randomUUID } from 'node:crypto';

import { TEAM_SCOPES } from '../src/auth/scopes';
import { pkceChallenge } from '../src/common/pkce';
import { mintSecret, SECRET_PREFIX } from '../src/mcp-auth/secrets';
import { addMember, insertAccount, type Account } from './support/accounts';
import { insertAgent, insertAgentToken, insertApiKey } from './support/api-keys';
import { lastReleaseWithout, releaseTagged } from './support/earlier-build';
import { rollbackSuite } from './support/rollback';

const SECRET_KEY = 'an-e2e-secret-key-for-team-agents-across-a-rollback';
const REDIRECT = 'http://127.0.0.1/cb';
const RESOURCE = 'http://127.0.0.1/mcp';
const ENV = {
  MOCK_AUTH: 'false',
  LOCAL_AUTH_ENABLED: 'true',
  SECRET_KEY,
  PUBLIC_BASE_URL: 'http://127.0.0.1',
};

// The first release agents sign in to, the last before a shared workspace could turn them off, and the newest of those.
const RELEASES = [
  ...new Map(
    [
      releaseTagged('v0.2.35'),
      releaseTagged('v0.2.40'),
      lastReleaseWithout('apps/service/db/migrations/085_agents_paused.sql'),
    ].map((release) => [release.tag, release]),
  ).values(),
];

interface Answer {
  status: number;
  body: Record<string, unknown>;
}

/** A workspace's four kinds of secret, each a live one. */
interface Secrets {
  key: string;
  access: string;
  code: string;
  refresh: string;
}

/** Releases that can't turn a shared workspace's agents off, booted over rows that hold some: each must take none of their secrets, so that no agent works where nobody can stop it (child processes, password sign-in). */
describe.each(RELEASES)('a shared workspace’s secrets on going back to $tag (e2e)', ({ sha }) => {
  const rollback = rollbackSuite(sha, () => undefined);
  let base = '';
  let client = '';
  const verifier = randomUUID().repeat(2);

  const send = async (path: string, init: RequestInit): Promise<Answer> => {
    const res = await fetch(`${base}${path}`, init);
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  };
  const workflows = async (bearer: string): Promise<number> =>
    (await send('/api/workflows', { headers: { authorization: `Bearer ${bearer}` } })).status;
  const mcp = async (bearer: string): Promise<number> =>
    (
      await send('/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${bearer}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'e2e', version: '1' },
          },
        }),
      })
    ).status;
  const token = (fields: Record<string, string>): Promise<Answer> =>
    send('/api/oauth/token', {
      method: 'POST',
      body: new URLSearchParams({ client_id: client, resource: RESOURCE, ...fields }),
    });
  const redeem = (code: string): Promise<Answer> =>
    token({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, code_verifier: verifier });
  const renew = (refresh: string): Promise<Answer> =>
    token({ grant_type: 'refresh_token', refresh_token: refresh });

  const secretsOf = async (who: Account, org: string, scopes: string[]): Promise<Secrets> => {
    const db = rollback.db();
    const agent = await insertAgent(db, who.id, org, { scopes, clientId: client });
    const code = mintSecret(SECRET_PREFIX.code);
    await insertAgent(db, who.id, org, {
      scopes,
      clientId: client,
      redeemed: false,
      code,
      challenge: pkceChallenge(verifier),
    });
    return {
      key: await insertApiKey(db, who.id, org, { scopes }),
      access: agent.token,
      code,
      refresh: await insertAgentToken(db, agent.id, 'refresh'),
    };
  };

  it('are all refused there, as issued and with “team.” in front, while a personal workspace’s work on either and the shared one’s again once this version is back', async () => {
    const db = rollback.db();
    await rollback.migrate('this');
    let service = await rollback.boot('this', ENV);
    base = service.base;
    const registered = await send('/api/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Agent',
        redirect_uris: [REDIRECT],
        token_endpoint_auth_method: 'none',
      }),
    });
    expect(registered.status).toBe(201);
    client = registered.body.client_id as string;
    const member = await insertAccount(db, 'member', SECRET_KEY);
    const team = (
      await send('/api/orgs', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${member.session}` },
        body: JSON.stringify({ name: 'Team' }),
      })
    ).body.id as string;
    await addMember(db, team, (await insertAccount(db, 'other', SECRET_KEY)).id, 'admin');
    const shared = await secretsOf(member, team, Object.keys(TEAM_SCOPES));
    const personal = await secretsOf(member, member.personalOrg, ['workflow:read', 'workflow:invoke']);
    expect([await workflows(shared.key), await mcp(shared.key), await mcp(shared.access)]).toEqual([
      200, 200, 200,
    ]);
    await service.crash();

    await rollback.migrate('earlier');
    service = await rollback.boot('earlier', ENV);
    base = service.base;
    const answers: Record<string, unknown> = {};
    for (const [as, prefix] of [
      ['as issued', ''],
      ['with team.', 'team.'],
    ] as const) {
      answers[as] = {
        key: [await workflows(`${prefix}${shared.key}`), await mcp(`${prefix}${shared.key}`)],
        access: await mcp(`${prefix}${shared.access}`),
        code: await redeem(`${prefix}${shared.code}`),
        refresh: await renew(`${prefix}${shared.refresh}`),
      };
    }
    const invalidGrant = {
      status: 400,
      body: expect.objectContaining({ error: 'invalid_grant' }) as unknown,
    };
    const refused = { key: [401, 401], access: 401, code: invalidGrant, refresh: invalidGrant };
    expect(answers).toEqual({ 'as issued': refused, 'with team.': refused });

    expect([
      await workflows(personal.key),
      await mcp(personal.key),
      await mcp(personal.access),
      (await renew(personal.refresh)).status,
    ]).toEqual([200, 200, 200, 200]);
    const there = await redeem(personal.code);
    expect(there.status).toBe(200);
    await service.crash();

    await rollback.migrate('this');
    base = (await rollback.boot('this', ENV)).base;
    expect(await mcp(there.body.access_token as string)).toBe(200);
    expect((await renew(there.body.refresh_token as string)).status).toBe(200);
    expect([await workflows(personal.key), await mcp(personal.access)]).toEqual([200, 200]);

    expect([await workflows(shared.key), await mcp(shared.access)]).toEqual([200, 200]);
    const renewed = await renew(shared.refresh);
    expect(renewed.status).toBe(200);
    expect(await mcp(renewed.body.access_token as string)).toBe(200);
    expect((await redeem(shared.code)).status).toBe(200);
  }, 300_000);
});
