import type { AddressInfo } from 'node:net';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Client } from 'pg';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { OrgManagementService } from '../src/orgs/org-management.service';
import { addMember, insertAccount, type Account } from './support/accounts';
import { insertApiKey } from './support/api-keys';
import { BROKEN_REFERENCES, SAID_OF_THEM } from './support/broken-references';
import { listenOnLoopback } from './support/listen';
import { callWithKey } from './support/mcp-key';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const SECRET_KEY = 'an-e2e-secret-key-for-checks-of-a-workflow';
const SENTENCES = SAID_OF_THEM.map(([, message]) => message);

/** A start and a step whose one text is `text`. */
const says = (text: string): Record<string, unknown> => {
  const step = (id: string, node_type: string, parameters: object): object => ({
    id,
    name: id,
    node_type,
    type_version: 1,
    parameters,
    position: { x: 0, y: 0 },
    metadata: {},
  });
  return {
    version: '1',
    name: 'Says',
    nodes: [
      step('start', 'orchestr:trigger', {}),
      step('say', 'text.concat', { texts: [text], separator: '' }),
    ],
    edges: [
      {
        id: 'e1',
        source_node_id: 'start',
        source_port: 0,
        target_node_id: 'say',
        target_port: 0,
        port_type: 'main',
      },
    ],
    settings: { execution_order: 'v1', extra: {} },
    metadata: {},
  };
};

describe('what a save would warn of, asked while a workflow is edited (e2e, isolated DB)', () => {
  let app: INestApplication;
  let db: Client;
  let owner: Account;
  let viewer: Account;
  let stranger: Account;
  let org: string;
  let elsewhere: string;
  let workflowId: string;

  const as = (token: string, workspace: string, path: string, body: object): request.Test =>
    request(app.getHttpServer())
      .post(path)
      .set('Authorization', `Bearer ${token}`)
      .set('X-Org-Id', workspace)
      .send(body);
  const check = (token: string, workspace: string, workflow_json: object, id?: string): request.Test =>
    as(token, workspace, `/api/workflows/${id ? `${id}/` : ''}check`, { workflow_json });
  const versions = async (): Promise<unknown[]> =>
    (await db.query(`SELECT id, workflow_id FROM workflow_versions ORDER BY id`)).rows;

  beforeAll(async () => {
    const url = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: url });
    await db.connect();
    process.env.DATABASE_URL = url;
    process.env.SECRET_KEY = SECRET_KEY;
    process.env.PGBOSS_ENABLED = 'false';
    process.env.THROTTLE_LIMIT = '10000';
    process.env.MOCK_AUTH = 'false';
    owner = await insertAccount(db, 'owner', SECRET_KEY);
    viewer = await insertAccount(db, 'viewer', SECRET_KEY);
    stranger = await insertAccount(db, 'stranger', SECRET_KEY);

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    await app.init();
    await listenOnLoopback(app);

    org = (await app.get(OrgManagementService).createOrg(owner.id, 'Acme')).id;
    await addMember(db, org, viewer.id, 'viewer');
    elsewhere = (await app.get(OrgManagementService).createOrg(stranger.id, 'Elsewhere')).id;
    await as(owner.session, org, '/api/variables', {
      name: 'channel',
      type: 'text',
      default_value: '#test',
    }).expect(201);
    const made = await as(owner.session, org, '/api/deploy', { workflow_json: says('hi'), live: false });
    workflowId = made.body.workflow_id as string;
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.end();
    process.env.DATABASE_URL = ADMIN_URL;
  });

  it('says each at its step and saves nothing, for a stored workflow and for one that was never saved', async () => {
    const before = await versions();
    const expected = {
      warnings: SAID_OF_THEM.map(([node_id, message]) => ({ code: 'broken_reference', node_id, message })),
    };
    expect((await check(owner.session, org, BROKEN_REFERENCES, workflowId).expect(200)).body).toEqual(
      expected,
    );
    expect((await check(owner.session, org, BROKEN_REFERENCES).expect(200)).body).toEqual(expected);
    expect(await versions()).toEqual(before);
  });

  it('judges a workflow in its own workspace, whichever one is open, and a new one in the open one', async () => {
    const other = (await app.get(OrgManagementService).createOrg(owner.id, 'Other')).id;
    const uses = says('{{$vars.channel}}');
    expect((await check(owner.session, other, uses, workflowId).expect(200)).body).toEqual({ warnings: [] });
    expect((await check(owner.session, org, uses).expect(200)).body).toEqual({ warnings: [] });
    expect((await check(owner.session, other, uses).expect(200)).body.warnings).toEqual([
      expect.objectContaining({ code: 'broken_reference', node_id: 'say' }),
    ]);
  });

  it('answers whoever may read the workflow, and of a new one whoever may make one there', async () => {
    const doc = says('{{gone.x}}');
    expect((await check(viewer.session, org, doc, workflowId).expect(200)).body.warnings).toHaveLength(1);
    await check(viewer.session, org, doc).expect(403);
    await check(stranger.session, org, doc, workflowId).expect(403);
    await check(stranger.session, elsewhere, doc, workflowId).expect(404);
    await request(app.getHttpServer())
      .post(`/api/workflows/${workflowId}/check`)
      .send({ workflow_json: doc })
      .expect(401);
    await request(app.getHttpServer()).post('/api/workflows/check').send({ workflow_json: doc }).expect(401);
    await check(owner.session, org, [], workflowId).expect(400);
  });

  it('leaves what a save and orchestr_validate answer as it was, to the letter', async () => {
    const saved = await as(owner.session, org, `/api/workflows/${workflowId}/commit`, {
      workflow_json: BROKEN_REFERENCES,
    }).expect(201);
    expect(saved.text).toContain(
      `"ref_warnings":${JSON.stringify(SENTENCES)},"warnings":[],"no_changes":false}`,
    );

    const made = await as(owner.session, org, '/api/deploy', {
      workflow_json: BROKEN_REFERENCES,
      live: false,
    });
    expect(made.text).toContain(`"ref_warnings":${JSON.stringify(SENTENCES)}`);

    const { port } = app.getHttpServer().address() as AddressInfo;
    const key = await insertApiKey(db, owner.id, org, { scopes: ['workflow:view'] });
    const { structuredContent, content } = await callWithKey(
      `http://127.0.0.1:${port}`,
      key,
      'orchestr_validate',
      {
        workflow_ir: BROKEN_REFERENCES,
      },
    );
    const report = {
      valid: true,
      errors: [],
      warnings: [],
      ref_warnings: SENTENCES,
      unconfigured_connections: [
        {
          node_id: 'mail',
          node_name: 'Send mail',
          node_type: 'slack.send_channel_message',
          auth: 'connection',
        },
      ],
    };
    expect(JSON.stringify(structuredContent)).toBe(JSON.stringify(report));
    expect(content[0]?.text.replace(/\s/g, '')).toContain(JSON.stringify(SENTENCES).replace(/\s/g, ''));
  });
});
