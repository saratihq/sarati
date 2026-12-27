import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { Client } from 'pg';

import { ir, irNode } from './support/golden-docs';
import { MOCK_USER_ID, until } from './support/limits-fixture';
import { bootService, REFUSING_PORT, THIS_SERVICE, type ServiceProcess } from './support/service-process';
import { ADMIN_URL, createE2eDatabase, withDatabase } from './support/test-db';

const HANGS_UP = -1;

/** What the durable record of a run keeps of a failed step: whether what it sent may have worked. */
describe('what a failed step sent, as its run keeps it (e2e, DBOS on)', () => {
  let app: Server;
  let base = '';
  let databaseUrl = '';
  let db: Client;
  let dbos: Client;
  let service: ServiceProcess;
  const held: ServerResponse[] = [];
  const seen: string[] = [];
  /** What each path answers, one request after the other; one with nothing left is kept waiting. */
  const answers: Record<string, number[]> = {
    '/no': [400],
    '/read': [404],
    '/read-broken-then-no': [500, 404, 404],
    '/broken': [500],
    '/broken-then-no': [500, 400],
    '/cut-off': [],
    '/gone': [HANGS_UP, HANGS_UP],
    '/gone-then-no': [HANGS_UP, 400],
  };

  const start = async (runId: string, node: ReturnType<typeof irNode>) => {
    const res = await fetch(`${service.base}/api/runs/async`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ run_id: runId, workflow_ir: ir([node], []) }),
    });
    if (!res.ok) throw new Error(await res.text());
  };

  const sends = (url: string, retry = {}) =>
    irNode('send', 'http.send_request', { method: 'POST', url, body: { text: 'hi' }, ...retry });

  /** The failure the run's durable record holds of its one step, once the run has failed. */
  const kept = async (runId: string): Promise<Record<string, unknown>> => {
    const id = `${MOCK_USER_ID}:${runId}`;
    const failed = async () =>
      (await db.query(`SELECT 1 FROM runtime_runs WHERE id = $1 AND status = 'error'`, [id])).rows.length > 0;
    await until(failed, `${runId} failed`);
    const { rows } = await dbos.query<{ error: string }>(
      `SELECT error FROM dbos.operation_outputs WHERE workflow_uuid = $1 AND function_name LIKE 'step|%:send'`,
      [id],
    );
    expect(rows).toHaveLength(1);
    const { json = {}, ...bare } = JSON.parse(rows[0]!.error) as { json?: Record<string, unknown> };
    return { ...bare, ...json };
  };

  beforeAll(async () => {
    app = createServer((req, res) => {
      seen.push(req.url!);
      const status = answers[req.url!]!.shift();
      if (status === HANGS_UP) req.socket.destroy();
      else if (status) res.writeHead(status, { 'content-type': 'application/json' }).end('{}');
      else held.push(res);
    });
    await new Promise<void>((ready) => app.listen(0, '127.0.0.1', ready));
    base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
    databaseUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: databaseUrl });
    await db.connect();
    service = await bootService({ service: THIS_SERVICE, databaseUrl });
    dbos = new Client({
      connectionString: withDatabase(databaseUrl, `${new URL(databaseUrl).pathname.slice(1)}_dbos`),
    });
    await dbos.connect();
  }, 120_000);

  afterAll(async () => {
    await service.crash();
    await db.end();
    await dbos.end();
    app.closeAllConnections();
    await new Promise((closed) => app.close(closed));
  }, 30_000);

  it('says of a GET to an address the person picked what it says of a write, as some act on one', async () => {
    const reads = (path: string, retry = {}) =>
      irNode('send', 'http.send_request', { method: 'GET', url: `${base}${path}`, ...retry });
    await start('read', reads('/read'));
    await start('read-broken-then-no', reads('/read-broken-then-no', { retry: { maxAttempts: 2 } }));
    await start(
      'read-nowhere',
      irNode('send', 'http.send_request', { url: `http://127.0.0.1:${REFUSING_PORT}/x` }),
    );
    expect(await kept('read')).toMatchObject({ sent: 'refused' });
    expect(await kept('read-broken-then-no')).not.toHaveProperty('sent');
    expect(await kept('read-nowhere')).toMatchObject({ sent: 'nothing' });
  }, 60_000);

  it('says the app refused it, or that it was never sent', async () => {
    await start('refused', sends(`${base}/no`));
    await start('unreachable', sends(`http://127.0.0.1:${REFUSING_PORT}/x`));
    expect(await kept('refused')).toMatchObject({ name: 'StepBodyError', sent: 'refused' });
    expect(await kept('unreachable')).toMatchObject({ name: 'StepBodyError', sent: 'nothing' });
  }, 60_000);

  it('says that no answer came, as long as none did to any try', async () => {
    await start('gone', sends(`${base}/gone`, { retry: { maxAttempts: 2 } }));
    await start('gone-then-no', sends(`${base}/gone-then-no`, { retry: { maxAttempts: 2 } }));
    expect(await kept('gone')).toMatchObject({ name: 'StepBodyError', sent: 'unanswered' });
    expect(await kept('gone-then-no')).not.toHaveProperty('sent');
    expect(seen.filter((path) => path.startsWith('/gone'))).toHaveLength(4);
  }, 60_000);

  it('says nothing where a try of it may have worked', async () => {
    await start('broken', sends(`${base}/broken`));
    await start('broken-then-no', sends(`${base}/broken-then-no`, { retry: { maxAttempts: 2 } }));
    expect(await kept('broken')).not.toHaveProperty('sent');
    expect(await kept('broken-then-no')).not.toHaveProperty('sent');
    expect(seen.filter((path) => path === '/broken-then-no')).toHaveLength(2);
  }, 60_000);

  it('says nothing where the service went down while the app had the request, whatever the app says after', async () => {
    await start('cut-off', sends(`${base}/cut-off`));
    await until(() => Promise.resolve(held.length === 1), 'the request at the app');
    await service.crash();
    answers['/cut-off'] = [400];
    service = await bootService({ service: THIS_SERVICE, databaseUrl });
    expect(await kept('cut-off')).not.toHaveProperty('sent');
    expect(seen.filter((path) => path === '/cut-off')).toHaveLength(2);
  }, 120_000);
});
