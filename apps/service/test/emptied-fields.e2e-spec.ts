import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { ir, irEdge, irNode } from './support/golden-docs';
import { listenOnLoopback } from './support/listen';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

/** The editor sends an emptied number, date, file or JSON field as no field at all. */
describe('a field emptied in the editor (e2e, isolated DB, mock auth)', () => {
  let app: INestApplication;
  let received: IncomingHttpHeaders[] = [];
  const shop = createServer((req, res) => {
    received.push(req.headers);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });

  const workflow = () => ({
    ...ir(
      [
        irNode('trigger', 'orchestr:tool_trigger', { tool_name: 'order', description: 'Orders', inputs: [] }),
        irNode('call', 'http.send_request', {
          method: 'GET',
          url: `http://127.0.0.1:${(shop.address() as AddressInfo).port}/orders`,
          headers: { 'X-Old': '1' },
        }),
        irNode('password', 'crypto.generate_password', { length: 5 }),
      ],
      [irEdge('trigger', 'call'), irEdge('call', 'password')],
    ),
    name: 'Emptied fields',
  });

  beforeAll(async () => {
    process.env.DATABASE_URL = await createE2eDatabase(ADMIN_URL);
    process.env.PGBOSS_ENABLED = 'false';
    process.env.DBOS_ENABLED = 'false';
    process.env.THROTTLE_LIMIT = '10000';
    process.env.MOCK_AUTH = 'true';
    await new Promise<void>((resolve) => shop.listen(0, '127.0.0.1', resolve));

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    await app.init();
    await listenOnLoopback(app);
  }, 30_000);

  afterAll(async () => {
    await app.close();
    await new Promise((resolve) => shop.close(resolve));
    process.env.DATABASE_URL = ADMIN_URL;
    process.env.MOCK_AUTH = 'false';
  });

  it('is gone from the saved version, and the published run sends no old value and takes the default', async () => {
    const http = () => request(app.getHttpServer());
    const deployed = await http().post('/api/deploy').send({ workflow_json: workflow() }).expect(201);
    const path = `/api/workflows/${deployed.body.workflow_id}`;
    const newest = async (): Promise<{ nodes: Array<{ parameters: Record<string, unknown> }> }> => {
      const { body } = await http().get(`${path}/versions?branch=main`).expect(200);
      return body.versions[0].workflow_json;
    };
    const answer = async () => {
      received = [];
      const { body } = await http().post(`${path}/invoke`).send({ arguments: {} }).expect(200);
      return { password: body.output.password.length, xOld: received.map((headers) => headers['x-old']) };
    };
    expect(await answer()).toEqual({ password: 5, xOld: ['1'] });

    const edited = await newest();
    for (const { parameters } of edited.nodes) {
      delete parameters.headers;
      delete parameters.length;
    }
    const saved = await http().post(`${path}/commit`).send({ workflow_json: edited }).expect(201);
    expect(saved.body).toMatchObject({ version_number: 2, no_changes: false });
    const { nodes } = await newest();
    expect(nodes.map((node) => Object.keys(node.parameters))).toEqual([
      ['tool_name', 'description', 'inputs'],
      ['method', 'url'],
      [],
    ]);

    await http().post(`${path}/publish`).send({}).expect(201);
    expect(await answer()).toEqual({ password: 16, xOld: [undefined] });
  });
});
