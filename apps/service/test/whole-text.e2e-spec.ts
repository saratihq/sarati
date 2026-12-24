import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { Client } from 'pg';

import { insertApiKey } from './support/api-keys';
import { ir, irNode } from './support/golden-docs';
import { chain, edgeOn, MOCK_USER_ID, until } from './support/limits-fixture';
import { bootService, THIS_SERVICE, type ServiceProcess } from './support/service-process';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

/** Text Postgres can't read back out of a `json` column, and refuses in any other, as JSON carries it, and as it is kept. */
const BROKEN = String.raw`a\u0000b \ud83d`;
const SENT = JSON.parse(`"${BROKEN}"`) as string;
const KEPT = 'a�b �';

/** An app on loopback: it answers `/file` with broken text, refuses `/refuse` quoting it, and keeps the bytes of what `/taken` is sent. */
class App {
  readonly taken: string[] = [];
  private holding = false;
  private readonly held: ServerResponse[] = [];
  private readonly server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      if (req.url === '/taken') this.taken.push(Buffer.concat(chunks).toString('latin1'));
      if (req.url === '/taken' && this.holding) return void this.held.push(res);
      res.writeHead(req.url === '/refuse' ? 422 : 200, { 'content-type': 'application/json' });
      res.end(`{"text":"${BROKEN}"}`);
    });
  });

  get base(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  listen = () => new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));

  hold(): void {
    this.holding = true;
  }

  letGo(): void {
    this.holding = false;
    for (const res of this.held.splice(0)) res.destroy();
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }
}

/** Constitution row 36, against a service in a process of its own (DBOS on, mock auth). */
describe('text Postgres cannot read back (e2e)', () => {
  const fixture = new App();
  let databaseUrl: string;
  let db: Client;
  let service: ServiceProcess;

  beforeAll(async () => {
    await fixture.listen();
    databaseUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: databaseUrl });
    await db.connect();
    service = await bootService({ service: THIS_SERVICE, databaseUrl });
  }, 120_000);

  afterAll(async () => {
    await service?.crash();
    await db?.end();
    await fixture.close();
  }, 30_000);

  beforeEach(() => void fixture.taken.splice(0));

  const send = (method: string, path: string, body?: string, type = 'application/json') =>
    fetch(`${service.base}${path}`, { method, headers: { 'content-type': type }, ...(body ? { body } : {}) });
  const read = async <T>(path: string): Promise<T> => {
    const res = await send('GET', path);
    expect(res.status).toBe(200);
    return (await res.json()) as T;
  };
  const step = (id: string, parameters: Record<string, unknown>) =>
    irNode(id, 'http.send_request', parameters);

  /** Deploys `steps` in a row behind a webhook; its id. */
  const deploy = async (
    steps: Array<ReturnType<typeof irNode>>,
    edges = chain(['hook', ...steps.map(({ id }) => id)]),
  ): Promise<string> => {
    const doc = { ...ir([irNode('hook', 'orchestr:webhook', {}), ...steps], edges), name: 'whole text' };
    const deployed = await send('POST', '/api/deploy', JSON.stringify({ workflow_json: doc }));
    expect(deployed.status).toBe(201);
    return ((await deployed.json()) as { workflow_id: string }).workflow_id;
  };
  const deliver = async (workflowId: string, hooks = '/api/hooks', query = ''): Promise<string> => {
    const fired = await send('POST', `${hooks}/${workflowId}/production${query}`, `{"text":"${BROKEN}"}`);
    expect(fired.status).toBe(202);
    return ((await fired.json()) as { run_id: string }).run_id;
  };
  const ended = async (runId: string): Promise<string> => {
    let status = '';
    await until(
      async () => {
        const { rows } = await db.query<{ status: string }>(`SELECT status FROM runtime_runs WHERE id = $1`, [
          `${MOCK_USER_ID}:${runId}`,
        ]);
        status = rows[0]?.status ?? '';
        return !['', 'running', 'waiting'].includes(status);
      },
      `${runId} ended`,
      2_400,
    );
    return status;
  };
  /** Ends the service while `/taken` has its first call and no answer, and starts it again. */
  const crashOnceTaken = async (): Promise<void> => {
    await until(() => Promise.resolve(fixture.taken.length === 1), 'the step before the crash', 600);
    await service.crash();
    fixture.letGo();
    service = await bootService({ service: THIS_SERVICE, databaseUrl });
  };
  const FILE = () => step('file', { url: `${fixture.base}/file` });
  const TAKEN = () =>
    step('taken', {
      method: 'POST',
      url: `${fixture.base}/taken`,
      body: { delivered: '{{trigger.body.text}}', answered: '{{file.body.text}}' },
    });
  /** What `/taken` gets, byte for byte, when a run hands on what came. */
  const HANDED_ON = JSON.stringify({ delivered: SENT, answered: SENT });
  /** Fails for a row that holds what Postgres can't read. */
  const readInto = (table: string, columns: string[]) =>
    Promise.all(
      columns.map((column) =>
        db.query(`SELECT ${column} -> 'none' FROM ${table} WHERE ${column} IS NOT NULL`),
      ),
    );

  it('what an app sends reaches the next step byte for byte, and the run history keeps it whole', async () => {
    const runId = await deliver(await deploy([FILE(), TAKEN()]));

    expect(await ended(runId)).toBe('completed');
    expect(fixture.taken).toEqual([HANDED_ON]);
    await readInto('runtime_runs', ['plan', 'outputs']);
    await readInto('runtime_run_steps', ['output', 'warnings']);
    const run = await read<{ outputs: { file: { body: unknown } } }>(`/api/runs/${runId}`);
    expect(run.outputs.file.body).toEqual({ text: KEPT });
  });

  it('so does what an app sends to its address in capitals, or with a NUL in the query, which no run is given', async () => {
    const workflowId = await deploy([FILE(), TAKEN()]);
    for (const [hooks, query] of [
      ['/API/Hooks', ''],
      ['/api/hooks', '?from=a%00b'],
    ] as const)
      expect(await ended(await deliver(workflowId, hooks, query))).toBe('completed');
    expect(fixture.taken).toEqual([HANDED_ON, HANDED_ON]);
  });

  it.each([
    ['GET', '/api/orgs/invites/a%00b'],
    ['GET', '/api/connections?app=%00'],
    ['GET', '/api/workflows/a%00b'],
    ['POST', '/api/hooks/a%00b/production'],
    ['POST', '/api/hooks/WORKFLOW/a%00b'],
  ])(
    'a NUL in the address of %s %s is refused with the reason, never an error of ours',
    async (method, path) => {
      const workflowId = path.includes('WORKFLOW') ? await deploy([FILE()]) : '';
      const answer = await send(
        method,
        path.replace('WORKFLOW', workflowId),
        method === 'POST' ? '{}' : undefined,
      );
      expect([answer.status, await answer.json()]).toEqual([
        400,
        { detail: "The address can't hold a NUL character (%00)" },
      ]);
    },
  );

  it('a run taken up again after a crash hands the next step the same bytes as the first time', async () => {
    const workflowId = await deploy([FILE(), TAKEN()]);
    fixture.hold();
    const runId = await deliver(workflowId);
    await crashOnceTaken();

    expect(await ended(runId)).toBe('completed');
    expect(fixture.taken).toEqual([HANDED_ON, HANDED_ON]);
  }, 120_000);

  it('a step whose failure quotes such text says so whole, in the history and to the step that handles it, after a crash too', async () => {
    const code = `throw new Error('refused: ' + ${JSON.stringify(SENT)})`;
    const told = step('taken', {
      method: 'POST',
      url: `${fixture.base}/taken`,
      body: { why: '{{code.error.message}}' },
    });
    const workflowId = await deploy(
      [irNode('code', 'orchestr:code', { language: 'js', code }), told],
      [edgeOn('hook', 'code'), edgeOn('code', 'taken', 0, 'error')],
    );
    fixture.hold();
    const runId = await deliver(workflowId);
    await crashOnceTaken();

    expect(await ended(runId)).toBe('completed');
    const { rows } = await db.query<{ error: string }>(
      `SELECT error FROM runtime_run_steps WHERE run_id = $1 AND step_key = 'code'`,
      [`${MOCK_USER_ID}:${runId}`],
    );
    expect(rows[0]!.error).toContain(`refused: ${KEPT}`);
    const handed = Buffer.from(JSON.stringify({ why: rows[0]!.error })).toString('latin1');
    expect(fixture.taken).toEqual([handed, handed]);
  }, 120_000);

  it('what a person or an agent sends is whole from the start: names, settings and their keys, over the API and over MCP', async () => {
    const doc = { ...ir([irNode('hook', 'orchestr:webhook', { note: SENT, [SENT]: 1 })], []), name: SENT };
    const deployed = await send('POST', '/api/deploy', JSON.stringify({ workflow_json: doc }));
    expect(deployed.status).toBe(201);
    const { workflow_id } = (await deployed.json()) as { workflow_id: string };

    const made = async () =>
      (
        await db.query<{ org_id: string; name: string; parameters: unknown }>(
          `SELECT w.org_id, w.name, v.workflow_ir -> 'nodes' -> 0 -> 'parameters' AS parameters
             FROM workflows w JOIN workflow_versions v ON v.workflow_id = w.id
            WHERE w.id = $1 OR w.name LIKE 'agent %' ORDER BY w.created_at`,
          [workflow_id],
        )
      ).rows;
    const parameters = { note: KEPT, [KEPT]: 1 };
    const [byPerson] = await made();
    expect(byPerson).toMatchObject({ name: KEPT, parameters });

    const key = await insertApiKey(db, MOCK_USER_ID, byPerson!.org_id);
    const called = await fetch(`${service.base}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${key}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'orchestr_create_workflow', arguments: { name: `agent ${SENT}`, workflow_ir: doc } },
      }),
    });
    expect(called.status).toBe(200);
    expect(await called.text()).not.toContain('"isError":true');
    expect(await made()).toEqual([byPerson, { ...byPerson, name: `agent ${KEPT}`, parameters }]);
  });
});
