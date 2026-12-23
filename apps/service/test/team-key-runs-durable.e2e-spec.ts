import type { AddressInfo } from 'node:net';

import type { INestApplication } from '@nestjs/common';
import { Client } from 'pg';
import request from 'supertest';

import { insertAccount, type Account } from './support/accounts';
import { insertApiKey } from './support/api-keys';
import { bootDeletionApp } from './support/deletion-harness';
import { callWithKey } from './support/mcp-key';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const SECRET_KEY = 'team-runs-durable-e2e-secret-key-long-enough';
const ANSWER = 'customer-4731';

const node = (id: string, node_type: string, parameters: Record<string, unknown>) => ({
  id,
  name: id,
  node_type,
  type_version: 1,
  parameters,
  position: { x: 0, y: 0 },
  metadata: {},
});

/** The durable engine keeps what a run returned beside our own record of it. */
describe('a run whose record is gone, asked for by a team workspace’s key (e2e, durable runs, isolated DB)', () => {
  let app: INestApplication;
  let db: Client;
  let owner: Account;
  let team = '';

  const http = (): ReturnType<typeof request> => request(app.getHttpServer());
  const as = (bearer: string, r: request.Test): request.Test =>
    r.set('X-Org-Id', team).set('Authorization', `Bearer ${bearer}`);

  beforeAll(async () => {
    process.env.DATABASE_URL = await createE2eDatabase(ADMIN_URL);
    process.env.PGBOSS_ENABLED = 'false';
    process.env.DBOS_ENABLED = 'true';
    delete process.env.DBOS_SYSTEM_DATABASE_URL;
    process.env.MOCK_AUTH = 'false';
    process.env.LOCAL_AUTH_ENABLED = 'true';
    process.env.SECRET_KEY = SECRET_KEY;
    db = new Client({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    owner = await insertAccount(db, 'owner', SECRET_KEY);
    app = await bootDeletionApp([]);
    team = (
      await http()
        .post('/api/orgs')
        .set('Authorization', `Bearer ${owner.session}`)
        .send({ name: 'Team' })
        .expect(201)
    ).body.id as string;
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db.end();
    process.env.DATABASE_URL = ADMIN_URL;
    process.env.DBOS_ENABLED = 'false';
  }, 60_000);

  it('is not found, though the engine still holds what it returned and its person is told that', async () => {
    const key = await insertApiKey(db, owner.id, team, { scopes: ['workflow:view', 'workflow:call'] });
    const id = (
      await as(owner.session, http().post('/api/deploy'))
        .send({
          workflow_json: {
            version: '1.0',
            name: 'kept',
            description: '',
            nodes: [
              node('trigger', 'orchestr:tool_trigger', {
                tool_name: 'kept',
                description: 'Answers',
                inputs: [],
              }),
              node('say', 'text.concat', { texts: [ANSWER], separator: '' }),
            ],
            edges: [
              {
                id: 'e0',
                source_node_id: 'trigger',
                source_port: 0,
                target_node_id: 'say',
                target_port: 0,
                port_type: 'main',
              },
            ],
            settings: { execution_order: 'v1', extra: {} },
            metadata: { engine: 'orchestr' },
          },
        })
        .expect(201)
    ).body.workflow_id as string;
    const runId = (
      await as(key, http().post(`/api/workflows/${id}/invoke`))
        .send({})
        .expect(200)
    ).body.run_id as string;
    const readBy = async (bearer: string): Promise<request.Response> =>
      as(bearer, http().get(`/api/runs/${runId}`)).expect(200);
    expect((await readBy(key)).body).toMatchObject({ status: 'completed', output: ANSWER });

    expect((await db.query(`DELETE FROM runtime_runs WHERE run_id = $1`, [runId])).rowCount).toBe(1);

    const whole = await readBy(owner.session);
    expect(whole.body).toMatchObject({ status: 'completed' });
    expect(whole.text).toContain(ANSWER);

    const gone = await readBy(key);
    expect(gone.body).toMatchObject({ status: 'not_found' });
    expect(gone.text).not.toContain(ANSWER);
    const baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    const asked = await callWithKey(baseUrl, key, 'orchestr_get_run', {
      run_id: runId,
      include_step_outputs: true,
    });
    expect(asked.isError).toBe(true);
    expect(JSON.stringify(asked)).not.toContain(ANSWER);
  });
});
