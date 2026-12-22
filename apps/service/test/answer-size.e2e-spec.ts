import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';

import { directOverride } from '../src/connections/composio-direct-overrides';
import { composioToolFor } from '../src/providers/sdk-actions.registry';
import { bootService, THIS_SERVICE, type ServiceProcess } from './support/service-process';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const TRELLO = `/api/v3/tools/execute/${composioToolFor('trello.add_boards')!.slug}`;
const WHO = `/api/v3/tools/execute/${composioToolFor('gmail.get_profile')!.slug}`;
const SEARCH = `/api/v3/tools/execute/${directOverride('gmail.list_messages')!.toolSlug}`;
const PROXY = '/api/v3/tools/execute/proxy';
const TOO_LARGE =
  'Composio answered with more than 17 MB, the most a step can read. Ask for less, for example with a filter or smaller pages.';
const MAY_BE_DONE = ' If this step creates, changes or deletes something, that may already be done.';

/** `{…fields, data: [{}, {}, …]}` with `megabytes` of data, as gzip. */
function large(fields: Record<string, unknown>, megabytes: number): Buffer {
  const data = `${'{},'.repeat((megabytes * 1024 * 1024) / 3)}{}`;
  return gzipSync(`${JSON.stringify(fields).slice(0, -1)},"data":[${data}]}`);
}

/** An answer that is too large is refused with a reason (a child process, a loopback server). */
describe('answers that are too large (e2e)', () => {
  const answers = new Map<string, Buffer>();
  const calls: string[] = [];
  /** The last request each address got. */
  const requests = new Map<string, string>();
  let outside: Server;
  let origin = '';
  let service: ServiceProcess;

  const small = (method: string, path: string): Record<string, unknown> => {
    if (path === '/api/v3/toolkits') {
      const items = ['trello', 'zendesk', 'gmail'].map((slug) => ({
        slug,
        composio_managed_auth_schemes: ['OAUTH2'],
      }));
      return { items };
    }
    if (path === '/api/v3/auth_configs') {
      return method === 'POST' ? { auth_config: { id: 'ac_1' } } : { items: [] };
    }
    if (path === '/api/v3/connected_accounts/link') {
      return { redirect_url: 'https://connect.composio.test/1', connected_account_id: 'ca_1' };
    }
    return { id: 'ca_1', status: 'ACTIVE', state: { val: {} } };
  };

  const call = async (path: string, body?: unknown): Promise<{ status: number; body: unknown }> => {
    const res = await fetch(`${service.base}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: await res.json() };
  };
  const link = async (app: string): Promise<string> =>
    ((await call('/api/connections/managed/link', { app })).body as { connection_id: string }).connection_id;
  const connect = async (app: string): Promise<string> => {
    const id = await link(app);
    expect(await call(`/api/connections/${id}/status`)).toEqual({ status: 200, body: { status: 'active' } });
    return id;
  };
  /** One step that is tried twice when it fails, after a step `text` whose result reads `{{$account.email}}`. */
  const runStepOn = (connectionId: string, actionId: string, props: Record<string, unknown>) => {
    const texts = ['{{$account', '.email}}'];
    const text = { kind: 'action', id: 'text', actionId: 'text.concat', props: { texts, separator: '' } };
    const step = { kind: 'action', id: 'step', actionId, props, auth: { connectionId } };
    return call('/api/runs', {
      plan: { id: 'plan', nodes: [text, { ...step, retry: { maxAttempts: 2, backoffMs: 1 } }] },
    });
  };
  const runStep = async (actionId: string, props: Record<string, unknown>) =>
    runStepOn(await connect(actionId.split('.')[0]!), actionId, props);

  beforeAll(async () => {
    outside = createServer((req, res) => {
      const path = (req.url ?? '').split('?')[0] ?? '';
      calls.push(path);
      requests.set(path, '');
      req.on('data', (part: Buffer) => requests.set(path, requests.get(path)! + part.toString()));
      req.on('end', () => {
        const answer = answers.get(path);
        res.writeHead(200, {
          'content-type': 'application/json',
          ...(answer ? { 'content-encoding': 'gzip' } : {}),
        });
        res.end(answer ?? JSON.stringify(small(req.method ?? '', path)));
      });
    });
    await new Promise<void>((resolve) => outside.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(outside.address() as AddressInfo).port}`;
    service = await bootService({
      service: THIS_SERVICE,
      databaseUrl: await createE2eDatabase(ADMIN_URL),
      env: {
        INSTANCE_COMPOSIO_API_KEY: 'ik_answers',
        INSTANCE_COMPOSIO_WEBHOOK_SECRET: 'whsec_answers',
        COMPOSIO_BASE_URL: origin,
      },
    });
  }, 120_000);
  beforeEach(() => {
    answers.clear();
    calls.length = 0;
  });
  afterAll(async () => {
    await service?.crash();
    outside.closeAllConnections();
    await new Promise((resolve) => outside.close(resolve));
  });

  it('an app action through Composio', async () => {
    answers.set(TRELLO, large({ successful: true, error: null }, 18));
    const ran = await runStep('trello.add_boards', { name: 'Board' });
    const sent = calls.filter((path) => path === TRELLO).length;
    expect({ ...ran, sent }).toMatchObject({
      status: 422,
      body: { detail: TOO_LARGE + MAY_BE_DONE },
      sent: 1,
    });
  }, 120_000);

  it.each([
    ['one that reads', 'zendesk.list_tickets', { subdomain: 'acme' }, TOO_LARGE],
    [
      'one that writes',
      'zendesk.create_ticket',
      { subdomain: 'acme', subject: 'Hi', comment: 'Hi' },
      TOO_LARGE + MAY_BE_DONE,
    ],
  ])(
    "an app's own request through Composio, %s",
    async (_, actionId, props, detail) => {
      answers.set(PROXY, large({ status: 200, headers: {} }, 18));
      const ran = await runStep(actionId, props);
      const sent = calls.filter((path) => path === PROXY).length;
      expect({ ...ran, sent }).toMatchObject({
        status: 422,
        body: { detail: `${actionId} failed: ${detail}` },
        sent: 1,
      });
    },
    120_000,
  );

  it('the question which account a step runs as', async () => {
    const connectionId = await connect('gmail');
    answers.set(WHO, large({ successful: true, error: null }, 18));
    calls.length = 0;
    const query = 'to:{{$account.email}} {{text}}';
    const ran = await runStepOn(connectionId, 'gmail.list_messages', { query });
    const sent = calls.filter((path) => path.startsWith('/api/v3/tools/execute/'));
    expect({ ...ran, sent }).toMatchObject({
      status: 400,
      body: {
        detail: "Sarati couldn't ask gmail which account this step runs as: its answer is too large to read",
      },
      sent: [WHO],
    });
  }, 120_000);

  it('a step that only gets such a reference as data never asks, and sends it as it is', async () => {
    const connectionId = await connect('gmail');
    answers.set(WHO, large({ successful: true, error: null }, 18));
    answers.set(SEARCH, large({ successful: true, error: null }, 0));
    calls.length = 0;
    const ran = await runStepOn(connectionId, 'gmail.list_messages', { query: 'to:{{text}}' });
    expect(ran.status).toBe(201);
    expect(calls.filter((path) => path.startsWith('/api/v3/tools/execute/'))).toEqual([SEARCH]);
    expect(JSON.parse(requests.get(SEARCH)!)).toMatchObject({
      arguments: { query: 'to:{{$account.email}}' },
    });
  }, 120_000);

  it("Composio's own lists and states", async () => {
    const id = await link('trello');
    answers.set('/api/v3/connected_accounts/ca_1', large({ id: 'ca_1', status: 'ACTIVE' }, 18));
    expect(await call(`/api/connections/${id}/status`)).toMatchObject({
      status: 502,
      body: { detail: 'Composio answered with more than 17 MB' },
    });
  }, 120_000);

  it('a token address', async () => {
    answers.set('/token', large({ access_token: 'token-of-e2e' }, 2));
    const oauth_client = {
      client_id: 'client',
      client_secret: 'secret',
      auth_url: `${origin}/authorize`,
      token_url: `${origin}/token`,
    };
    const { body } = await call('/api/connections/oauth/authorize', { provider: 'own', oauth_client });
    const { state } = body as { state: string };
    expect(await call('/api/connections/oauth/callback', { code: 'code', state })).toMatchObject({
      status: 502,
      body: {
        detail: `The token exchange failed: the token endpoint ${origin} answered with more than 1 MB, which no token answer needs; check the token URL`,
      },
    });
  }, 120_000);

  it('an answer just under the most a step can read is read', async () => {
    answers.set(PROXY, large({ status: 200, headers: {} }, 16));
    const ran = await runStep('zendesk.list_tickets', { subdomain: 'acme' });
    expect(ran.body).not.toMatchObject({ detail: expect.stringContaining('Composio answered') as string });
    expect(calls.filter((path) => path === PROXY)).not.toHaveLength(0);
  }, 120_000);
});
