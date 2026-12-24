import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { promisify } from 'node:util';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Client } from 'pg';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { PATHS_SINCE } from '../src/compiler/failure-words';
import { insertApiKey } from './support/api-keys';
import { listenOnLoopback } from './support/listen';
import { insertPersonalOrgs } from './support/personal-org';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

type Doc = Record<string, unknown>;

const NAMES: Record<string, string> = { A: 'Get price', C: 'Update sheet', H: 'Alert' };

/** A workflow of `wires`, each `from>to`, or `from!to` from an error output. */
function workflow(name: string, wires: string[], texts: Record<string, string> = {}): Doc {
  const drawn = wires.map((wire) => ({ from: wire[0]!, to: wire[2]!, onError: wire[1] === '!' }));
  const ids = [...new Set(drawn.flatMap(({ from, to }) => [from, to]))].filter((id) => id !== 'T');
  const node = (id: string, nodeType: string, parameters: Doc, x: number): Doc => ({
    id,
    name: NAMES[id] ?? id,
    node_type: nodeType,
    type_version: 1,
    parameters,
    position: { x, y: 0 },
    metadata: {},
  });
  return {
    version: '1.0',
    name,
    description: '',
    nodes: [
      node('T', 'orchestr:trigger', {}, 0),
      ...ids.map((id, i) =>
        node(id, 'text.concat', { texts: [texts[id] ?? id], separator: '' }, 300 * (i + 1)),
      ),
    ],
    edges: drawn.map(({ from, to, onError }, i) => ({
      id: `w${i}`,
      source_node_id: from,
      source_port: 0,
      target_node_id: to,
      target_port: 0,
      port_type: onError ? 'error' : 'main',
    })),
    settings: { execution_order: 'v1', extra: {} },
    metadata: {},
  };
}

const beside = (name: string): Doc => workflow(name, ['T>A', 'T>C', 'A!H']);

/** What this version does otherwise after an error output is told by a command, for who comes from one before it. */
describe('what changed for error outputs (e2e, isolated DB)', () => {
  let app: INestApplication;
  let db: Client;
  let databaseUrl: string;
  let key: string;

  const userId = randomUUID();
  const orgId = randomUUID();

  beforeAll(async () => {
    databaseUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: databaseUrl });
    await db.connect();
    await db.query(
      `INSERT INTO users (id, email, name, created_at, updated_at) VALUES ($1, 'report@e2e.local', 'Owner', now(), now())`,
      [userId],
    );
    await insertPersonalOrgs(db, { id: orgId, userId, name: 'Report Workspace' });
    key = await insertApiKey(db, userId, orgId);

    process.env.DATABASE_URL = databaseUrl;
    process.env.PGBOSS_ENABLED = 'false';
    process.env.THROTTLE_LIMIT = '10000';
    process.env.MOCK_AUTH = 'false';
    process.env.DRIFT_POLL_INTERVAL_SECONDS = '0';
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    await app.init();
    await listenOnLoopback(app);
  }, 40_000);

  afterAll(async () => {
    await app.close();
    await db.end();
    process.env.DATABASE_URL = ADMIN_URL;
  });

  const post = async (path: string, body: Doc = {}): Promise<Doc> => {
    const res = await request(app.getHttpServer())
      .post(path)
      .set('Authorization', `Bearer ${key}`)
      .send(body);
    expect([path, res.status, res.status < 300 ? '' : res.text]).toEqual([path, expect.any(Number), '']);
    return res.body as Doc;
  };

  const create = async (document: Doc): Promise<string> =>
    (await post('/api/deploy', { workflow_json: document })).workflow_id as string;

  /** What the command prints, in a session of the database that refuses every write. */
  const report = async (): Promise<string[]> => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['-r', 'ts-node/register/transpile-only', 'src/scripts/failure-report.cli.ts'],
      {
        cwd: join(__dirname, '..'),
        env: {
          PATH: process.env.PATH,
          DATABASE_URL: databaseUrl,
          PGOPTIONS: '-c default_transaction_read_only=on',
        },
      },
    );
    return stdout.trimEnd().split('\n');
  };

  it('says that nothing changes where no live workflow has an error output that does otherwise', async () => {
    expect(await report()).toEqual(['Nothing changes for your workflows.']);
    const quiet = await create(workflow('Quiet', ['T>A', 'A>C', 'A!H']));
    const { warnings } = await post(`/api/workflows/${quiet}/publish`);
    expect(warnings).toEqual([]);
    expect(await report()).toEqual(['Nothing changes for your workflows.']);
  }, 60_000);

  it('lists what every environment runs, a version once, and changes nothing', async () => {
    const id = await create(beside('Orders\u001b[2J'));
    const pointers = async (): Promise<unknown[]> =>
      (await db.query('SELECT * FROM workflow_env_pointers ORDER BY workflow_id, environment')).rows;
    const { rows } = await db.query<{ version_id: string }>(
      'SELECT version_id FROM workflow_env_pointers WHERE workflow_id = $1',
      [id],
    );
    await post(`/api/workflows/${id}/promote`, { environment: 'staging', version_id: rows[0]!.version_id });
    const other = await create(beside('Orders'));
    await create(workflow('Orders', ['T>A', 'A>C']));
    await create(workflow('Prices', ['T>A', 'A>C', 'A!H', 'H>C'], { C: 'got {{A.result}}' }));
    await create(workflow('Stock', ['T>A', 'A>C', 'A!C']));
    const before = await pointers();
    expect(before).toHaveLength(7);
    expect(await report()).toEqual([
      `Since ${PATHS_SINCE}, a run goes on after the error output of a step has handled its failure. Before, the run stopped there.`,
      'So a run that ended as completed before can now end as failed. Nothing changes for a workflow that is not listed here.',
      '',
      'Change these first. A step reads what the failed step never gave, so it fails too:',
      '  Prices (production): "Update sheet" reads "result" from "Get price", which failed. Write {{A.result ?? ...}} to say what to use then.',
      '',
      'Every run of these failed at its start before, and now they run. To keep one from running, remove its version from the environment:',
      '  Stock (production): an error output led to a step it could not lead to',
      '',
      'These steps now run as well, where before the failure could cut them off. To keep them from running, lead a wire from the failed step to each one in brackets:',
      `  Orders ${other} (production): after "Get price" fails, "Update sheet" ("Update sheet")`,
      '  Orders [2J (production, staging): after "Get price" fails, "Update sheet" ("Update sheet")',
      '',
      'These wires were ignored before and are followed now, on to the steps after them. Remove one you do not want:',
      '  Prices (production): "Alert" to "Update sheet"',
    ]);
    expect(await pointers()).toEqual(before);
  }, 60_000);
});
