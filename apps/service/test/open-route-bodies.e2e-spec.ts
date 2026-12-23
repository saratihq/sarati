import { gzipSync } from 'node:zlib';

import { bootService, THIS_SERVICE, type ServiceProcess } from './support/service-process';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const SMALL = 64 * 1024;
const TOO_LARGE = { detail: 'Request body too large' };
const JSON_TYPE = { 'content-type': 'application/json' };
const PASSWORD = 'a-long-enough-passphrase';

/** What anyone can send without an account, against a service whose operator raised `MAX_REQUEST_BODY_BYTES` to 4 MB. */
describe('the bodies of the routes open without an account (e2e)', () => {
  let service: ServiceProcess;
  let session: string;
  let calls = 0;

  /** Posts `body` from an address of its own, so no rate limit answers instead. */
  const post = async (
    path: string,
    body: string | Buffer<ArrayBuffer>,
    headers: Record<string, string> = JSON_TYPE,
  ) => {
    calls += 1;
    const res = await fetch(`${service.base}${path}`, {
      method: 'POST',
      headers: { 'x-forwarded-for': `10.0.0.${calls}`, ...headers },
      body,
    });
    const text = await res.text();
    return { status: res.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : null };
  };
  /** A JSON object of exactly `bytes`. */
  const sized = (bytes: number): string => `{"email":"${'x'.repeat(bytes - 12)}"}`;

  beforeAll(async () => {
    service = await bootService({
      service: THIS_SERVICE,
      databaseUrl: await createE2eDatabase(ADMIN_URL),
      env: {
        MOCK_AUTH: 'false',
        SECRET_KEY: 'open-route-bodies-e2e-secret-key',
        TRUST_PROXY_HOPS: '1',
        PUBLIC_BASE_URL: 'https://sarati.example.test',
        MAX_REQUEST_BODY_BYTES: '4194304',
      },
    });
  }, 120_000);

  afterAll(() => service?.crash(), 30_000);

  it('the longest honest sign-up and agent registration are taken', async () => {
    const name = '🚀'.repeat(80);
    const account = { email: 'owner@example.com', password: PASSWORD, name, bot_token: 'x'.repeat(2048) };
    const made = await post('/api/auth/local/register', JSON.stringify(account));
    expect(made).toMatchObject({ status: 201, body: { user: { name } } });
    session = made.body!.token as string;

    const redirect_uris = Array.from(
      { length: 10 },
      (_, i) => `https://agent.example/${i}/${'c'.repeat(440)}`,
    );
    const agent = { client_name: 'Agent', redirect_uris, token_endpoint_auth_method: 'none' };
    expect(await post('/api/oauth/register', JSON.stringify(agent))).toMatchObject({
      status: 201,
      body: { redirect_uris },
    });
  });

  it.each([
    ['/api/auth/local/login', false],
    ['/api/auth/local/password-reset', false],
    ['/api/auth/google/start', false],
    ['/api/auth/session/second-factor', false],
    ['/api/auth/session/reverify', true],
    ['/api/oauth/register', false],
    ['/api/oauth/token', false],
    ['/api/oauth/revoke', false],
    ['/api/oauth/requests/some-request/approve', true],
    ['/API/Auth/Local/Login', false],
    ['/API/OAUTH/REGISTER', false],
  ])('%s reads 64 KB and refuses a byte more', async (path, signedIn) => {
    const headers = signedIn ? { ...JSON_TYPE, authorization: `Bearer ${session}` } : JSON_TYPE;
    const read = await post(path, sized(SMALL), headers);
    expect(read.status).toBeGreaterThanOrEqual(400);
    expect([413, 500]).not.toContain(read.status);
    expect(await post(path, sized(SMALL + 1), headers)).toEqual({ status: 413, body: TOO_LARGE });
  });

  it('a compressed body counts by what it unpacks to', async () => {
    const packed = gzipSync(sized(SMALL + 1));
    expect(packed.length).toBeLessThan(1_000);
    const headers = { ...JSON_TYPE, 'content-encoding': 'gzip' };
    expect(await post('/api/auth/local/login', packed, headers)).toEqual({ status: 413, body: TOO_LARGE });
  });

  it.each([
    ['of another type', { 'content-type': 'text/plain' }],
    ['that names no type', {}],
  ])('a large body %s is left unread, so the route answers as to an empty one', async (_what, headers) => {
    const large = Buffer.from(sized(1_000_000));
    for (const path of ['/api/auth/local/login', '/api/oauth/register']) {
      const empty = await post(path, Buffer.alloc(0), headers);
      expect(empty.status).toBe(400);
      expect(await post(path, large, headers)).toEqual(empty);
    }
  });

  it.each([
    ['/api/hooks/00000000-0000-4000-8000-000000000000/production', 404],
    ['/api/chat/00000000-0000-4000-8000-000000000000/production', 400],
    ['/mcp', 401],
    ['/api/deploy', 401],
  ])('%s still reads what the operator allows', async (path, status) => {
    expect((await post(path, sized(3_000_000))).status).toBe(status);
    expect(await post(path, sized(4_194_305))).toEqual({ status: 413, body: TOO_LARGE });
  });
});
