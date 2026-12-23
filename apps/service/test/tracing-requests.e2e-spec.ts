import { Client } from 'pg';

import { Collector, type SentEntry } from './support/collector';
import { bootService, THIS_SERVICE, type ServiceProcess } from './support/service-process';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';
import { toolDoc } from './support/tool-workflow';

/** In every place a person or a program can put a text of theirs; no byte that leaves may hold it. */
const MARK = 'key-7';
/** A name like the words our own routes are made of, so that only where a route comes from can keep it back. */
const NAME = 'annabellina';
const EMAIL = `${MARK}-owner@example.test`;
const PASSWORD = `${MARK}-long-enough-passphrase`;

describe('what tracing sends of the requests a service answers (e2e, spawned service, a collector on this machine)', () => {
  let databaseUrl: string;
  let service: ServiceProcess | undefined;
  let collector: Collector;

  beforeEach(async () => {
    databaseUrl = await createE2eDatabase(ADMIN_URL);
    collector = new Collector(200);
  }, 60_000);
  afterEach(async () => {
    await service?.crash();
    collector.close();
  });

  const boot = async (env: Record<string, string> = {}): Promise<void> => {
    service = await bootService({
      service: THIS_SERVICE,
      databaseUrl,
      preload: 'slow-clock',
      env: {
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: '',
        OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${await collector.listen()}`,
        MOCK_AUTH: 'false',
        LOCAL_AUTH_ENABLED: 'true',
        SECRET_KEY: `${MARK}-secret-key-that-signs-the-sessions`,
        FERNET_KEY: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
        ...env,
      },
    });
  };

  async function ask(
    status: number,
    method: string,
    path: string,
    bearer?: string,
    body?: unknown,
  ): Promise<Record<string, unknown>> {
    const res = await fetch(`${service!.base}${path}`, {
      method,
      headers: {
        'user-agent': `${MARK}-program`,
        cookie: `any=${MARK}-cookie`,
        referer: `https://example.test/${MARK}-referer`,
        'x-forwarded-for': `203.0.113.7, ${MARK}-address`,
        'x-request-id': `${MARK}-request`,
        traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
        tracestate: `vendor=${MARK}`,
        baggage: `any=${MARK}`,
        ...(bearer && { authorization: `Bearer ${bearer}` }),
        ...(body !== undefined && { 'content-type': 'application/json' }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    if (res.status !== status) throw new Error(`${method} ${path} answered ${res.status}: ${text}`);
    return text.startsWith('{') ? (JSON.parse(text) as Record<string, unknown>) : {};
  }
  const isRequest = ({ kind }: SentEntry): boolean => kind === 2;

  it('each by its route and its queries, and nothing anybody wrote, asked for or signed in with', async () => {
    await boot();
    const account = { email: EMAIL, password: PASSWORD, name: `${MARK}-name` };
    const token = String((await ask(201, 'POST', '/api/auth/local/register', undefined, account)).token);
    const wrong = { email: EMAIL, password: `${MARK}-wrong` };
    await ask(401, 'POST', '/api/auth/local/login', undefined, wrong);
    const scopes = ['workflow:read', 'workflow:write', 'workflow:deploy', 'run:execute'];
    const named = { name: `${MARK}-key`, scopes };
    const key = String((await ask(201, 'POST', '/api/api-keys', token, named)).key);
    await ask(200, 'PUT', '/api/platform-keys/anthropic_api_key', token, { value: `sk-ant-${MARK}` });
    const org = String((await ask(201, 'POST', '/api/orgs', token, { name: `${MARK}-org` })).id);
    const invited = { email: `${MARK}-invited@example.test`, role: 'owner' };
    const invite = String((await ask(201, 'POST', `/api/orgs/${org}/invites`, token, invited)).token);
    const deployed = await ask(201, 'POST', '/api/deploy', key, { workflow_json: toolDoc(MARK) });
    const workflow = String(deployed.workflow_id);
    const caught = String((await ask(201, 'POST', '/api/catch', key)).catch_id);

    await ask(201, 'POST', `/api/hooks/catch/${caught}?token=${MARK}`, undefined, { body: MARK });
    await ask(404, 'POST', `/api/hooks/${workflow}/${MARK}`, undefined, { body: MARK });
    const said = { chatInput: MARK };
    await ask(404, 'POST', `/api/chat/${workflow}/production?session_id=${MARK}`, undefined, said);
    await ask(404, 'GET', `/api/${MARK}/nowhere?token=${MARK}`, key);
    await ask(404, 'GET', `/api/invites/${NAME}`, key);
    const db = new Client({ connectionString: databaseUrl });
    await db.connect();
    await db.query('ALTER TABLE org_invites RENAME TO parked');
    await ask(500, 'GET', `/api/orgs/invites/${invite}`);
    await db.end();
    await ask(200, 'GET', '/api/health');
    await ask(200, 'GET', '/api/ready?probe=1');
    await ask(401, 'GET', '/api/internal/platform-keys/anthropic', token);

    await service!.terminate();
    const entries = collector.entries();
    const requests = entries.filter(isRequest);
    expect(requests.map(({ name, attributes }) => [name, attributes['http.response.status_code']])).toEqual([
      ['POST /api/auth/local/register', 201],
      ['POST /api/auth/local/login', 401],
      ['POST /api/api-keys', 201],
      ['PUT /api/platform-keys/:name', 200],
      ['POST /api/orgs', 201],
      ['POST /api/orgs/:id/invites', 201],
      ['POST /api/deploy', 201],
      ['POST /api/catch', 201],
      ['POST /api/hooks/catch/:catchId', 201],
      ['POST /api/hooks/:workflowId/:env', 404],
      ['POST /api/chat/:workflowId/:env', 404],
      ['GET', 404],
      ['GET', 404],
      ['GET /api/orgs/invites/:token', 500],
    ]);
    // Nobody but us says what an entry belongs to.
    expect(requests.map(({ parent }) => parent)).toEqual(requests.map(() => ''));

    const deploy = requests.find(({ name }) => name === 'POST /api/deploy')!;
    expect(deploy.attributes['sarati.queries.count']).toBeGreaterThan(5);
    expect(deploy.attributes['sarati.queries.ms']).toBeGreaterThan(25);
    expect(entries.filter(({ parent }) => parent === deploy.id)).toHaveLength(2);
    const [failed, ...others] = entries.filter((entry) => !isRequest(entry) && entry.failed);
    expect(others).toEqual([]);
    expect(failed).toMatchObject({
      name: 'SELECT',
      parent: requests.at(-1)!.id,
      attributes: { 'db.system.name': 'postgresql', 'error.type': '42P01' },
    });
    expect(failed!.attributes['db.query.text']).toContain('org_invites');

    const sent = Buffer.concat(collector.deliveries.map(({ body }) => body)).toString('latin1');
    for (const [name, secret] of Object.entries({
      ...{ MARK, NAME, token, key, org, invite, workflow, caught },
      address: '203.0.113.7',
    })) {
      expect([name, sent.includes(secret)]).toEqual([name, false]);
    }
  }, 120_000);

  it('only the share of them asked for', async () => {
    await boot({ OTEL_TRACES_SAMPLER: 'traceidratio', OTEL_TRACES_SAMPLER_ARG: '0.5' });
    for (let i = 0; i < 200; i += 1) await ask(200, 'GET', '/api/auth/local/status');
    await service!.terminate();
    // Each is picked by chance; outside of these bounds it is next to impossible.
    const traced = collector.entries().filter(isRequest).length;
    expect(traced).toBeGreaterThanOrEqual(60);
    expect(traced).toBeLessThanOrEqual(140);
  }, 120_000);
});
