import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { Client } from 'pg';
import request from 'supertest';

import { bootService, STOP_BOUND_MS, THIS_SERVICE, type ServiceProcess } from './support/service-process';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

/** How many publishes set their triggers up at once; one more is queued. */
const AT_ONCE = 5;

function onPush(name: string) {
  const node = { type_version: 1, position: { x: 0, y: 0 }, metadata: {} };
  return {
    version: '1.0',
    name,
    description: '',
    nodes: [
      {
        ...node,
        id: 'trigger',
        name: 'When code is pushed',
        node_type: 'github.new_push',
        parameters: { owner: 'octocat', repo: 'hello-world' },
        metadata: { trigger: true },
      },
      {
        ...node,
        id: 'step',
        name: 'Say so',
        node_type: 'text.concat',
        parameters: { texts: ['pushed'], separator: '' },
      },
    ],
    edges: [
      {
        id: 'e',
        source_node_id: 'trigger',
        source_port: 0,
        target_node_id: 'step',
        target_port: 0,
        port_type: 'main',
      },
    ],
    settings: { execution_order: 'v1', extra: {} },
    metadata: {},
  };
}

/** A webhook its app has made is recorded before the service ends: unrecorded, the app refuses to make it again at every later try. */
describe('a stop during a publish (e2e, isolated DB, a service in its own process)', () => {
  let github: Server;
  let hooks: Array<{ id: number; url: string }>;
  let refused: number;
  let held: Array<() => void>;
  let holding: boolean;
  let service: ServiceProcess | undefined;
  let databaseUrl: string;
  let db: Client;

  beforeEach(async () => {
    hooks = [];
    refused = 0;
    held = [];
    holding = true;
    github = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk: Buffer) => (body += chunk.toString()));
      req.on('end', () => {
        const answer = (status: number, data: unknown): void => {
          res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
        };
        if (req.method !== 'POST') return answer(404, { message: 'Not Found' });
        const { url } = (JSON.parse(body) as { config: { url: string } }).config;
        if (hooks.some((hook) => hook.url === url)) {
          refused += 1;
          return answer(422, { message: 'Hook already exists on this repository' });
        }
        const hook = { id: hooks.length + 1, url };
        hooks.push(hook);
        if (holding) held.push(() => answer(201, hook));
        else answer(201, hook);
      });
    });
    await new Promise<void>((r) => github.listen(0, '127.0.0.1', r));
    databaseUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: databaseUrl });
    await db.connect();
  });

  afterEach(async () => {
    for (const answer of held.splice(0)) answer();
    await service?.crash();
    service = undefined;
    await db.end();
    github.closeAllConnections();
    await new Promise((r) => github.close(r));
  });

  const boot = (pgBoss: boolean): Promise<ServiceProcess> =>
    bootService({
      service: THIS_SERVICE,
      databaseUrl,
      preload: 'made-up-github',
      env: {
        PGBOSS_ENABLED: String(pgBoss),
        PUBLIC_BASE_URL: 'https://sarati.test',
        FERNET_KEY: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
        MADE_UP_GITHUB: `http://127.0.0.1:${(github.address() as AddressInfo).port}`,
      },
    });

  it.each([
    { how: 'with pg-boss', pgBoss: true, publishes: 1 },
    { how: 'without pg-boss, one more set-up waiting in its queue', pgBoss: false, publishes: AT_ONCE + 1 },
  ])(
    'answers at once, waits for the webhook its app is making, starts no other, and listens after the next start ($how)',
    async ({ pgBoss, publishes }) => {
      service = await boot(pgBoss);
      const http = () => request(service!.base);
      const org = (await http().post('/api/orgs').send({ name: 'Acme' }).expect(201)).body.id as string;
      const inOrg = (r: request.Test): request.Test => r.set('X-Org-Id', org);
      const account = await http()
        .post('/api/connections')
        .send({ provider: 'github', credential: { value: 'made-up' } })
        .expect(201);
      const environments = await inOrg(http().get('/api/environments')).expect(200);
      const { id: production } = (
        environments.body as { environments: Array<{ id: string; name: string }> }
      ).environments.find(({ name }) => name === 'production')!;
      await inOrg(http().put(`/api/environments/${production}/slots/github`))
        .send({ connection_id: account.body.id as string })
        .expect(200);
      const workflows: string[] = [];
      for (let i = 0; i <= publishes; i++) {
        const deployed = await inOrg(http().post('/api/deploy'))
          .send({ workflow_json: onPush(`On push ${i}`), live: false })
          .expect(201);
        workflows.push(deployed.body.workflow_id as string);
      }
      const late = workflows.pop()!;
      const publish = (id: string) => inOrg(http().post(`/api/workflows/${id}/publish`)).send({});

      const publishing = Promise.all(workflows.map((id) => publish(id).expect(201)));
      const made = async (count: number): Promise<void> => {
        for (let i = 0; hooks.length < count && i < 400; i++) await new Promise((r) => setTimeout(r, 25));
        expect(hooks).toHaveLength(count);
      };
      await made(publishes);

      const stoppedAt = Date.now();
      const stopped = service.terminate();
      const answers = await publishing;
      expect(answers.map(({ body }) => (body as { triggers: unknown }).triggers)).toEqual(
        Array(publishes).fill(null),
      );
      const { body: duringTheStop } = await publish(late).expect(201);
      expect((duringTheStop as { triggers: unknown }).triggers).toBeNull();
      await new Promise((r) => setTimeout(r, 1_000));
      expect(hooks).toHaveLength(publishes);
      for (const answer of held.splice(0)) answer();
      await stopped;
      expect(Date.now() - stoppedAt).toBeLessThan(STOP_BOUND_MS);

      holding = false;
      service = await boot(pgBoss);
      await made(publishes + 1);
      for (const id of [...workflows, late]) {
        const { body } = await publish(id).expect(201);
        expect((body as { triggers: unknown[] }).triggers).toEqual([
          expect.objectContaining({ listening: true, last_error: null }),
        ]);
      }
      expect({ made: hooks.length, refused }).toEqual({ made: publishes + 1, refused: 0 });
    },
    120_000,
  );
});
