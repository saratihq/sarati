import type { AddressInfo } from 'node:net';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Client } from 'pg';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { OrgManagementService } from '../src/orgs/org-management.service';
import { insertAccount, type Account } from './support/accounts';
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

describe('what a save warns of (e2e, isolated DB)', () => {
  let app: INestApplication;
  let db: Client;
  let owner: Account;
  let org: string;
  let workflowId: string;

  const as = (token: string, workspace: string, path: string, body: object): request.Test =>
    request(app.getHttpServer())
      .post(path)
      .set('Authorization', `Bearer ${token}`)
      .set('X-Org-Id', workspace)
      .send(body);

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

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    await app.init();
    await listenOnLoopback(app);

    org = (await app.get(OrgManagementService).createOrg(owner.id, 'Acme')).id;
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
    const key = await insertApiKey(db, owner.id, org, { scopes: ['workflow:read'] });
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
          auth: 'oauth2',
        },
      ],
    };
    expect(JSON.stringify(structuredContent)).toBe(JSON.stringify(report));
    expect(content[0]?.text.replace(/\s/g, '')).toContain(JSON.stringify(SENTENCES).replace(/\s/g, ''));
  });
});
