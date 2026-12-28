import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { listenOnLoopback } from './support/listen';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const TEST_FERNET_KEY = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';

/** Sample plumbing: GET /api/runs/samples, plus the catch inbox — mint (auth) → intake (public) → poll (auth). */
describe('run samples + catch inbox (e2e, isolated DB, mock auth)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const e2eUrl = await createE2eDatabase(ADMIN_URL);
    process.env.DATABASE_URL = e2eUrl;
    process.env.PGBOSS_ENABLED = 'false';
    process.env.THROTTLE_LIMIT = '10000';
    process.env.MOCK_AUTH = 'true';
    process.env.FERNET_KEY = TEST_FERNET_KEY;

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    await app.init();
    await listenOnLoopback(app);
  }, 30_000);

  afterAll(async () => {
    await app.close();
    process.env.DATABASE_URL = ADMIN_URL;
    process.env.MOCK_AUTH = 'false';
  });

  it('samples: latest completed run outputs, keyed trigger + step id', async () => {
    const irDoc = {
      version: '1',
      name: 'samples probe',
      description: '',
      nodes: [
        {
          id: 'trigger',
          name: 'Trigger',
          node_type: 'orchestr:trigger',
          type_version: 1,
          parameters: {},
          position: { x: 0, y: 0 },
          metadata: {},
        },
        {
          id: 'announce',
          name: 'Announce',
          node_type: 'text.concat',
          type_version: 1,
          parameters: { texts: ['New signup: ', '{{trigger.email}}'], separator: '' },
          position: { x: 300, y: 0 },
          metadata: {},
        },
      ],
      edges: [{ id: 'e1', source: 'trigger', target: 'announce' }],
      settings: {},
      metadata: { engine: 'orchestr' },
    };
    const dep = await request(app.getHttpServer())
      .post('/api/deploy')
      .send({ workflow_json: irDoc })
      .expect(201);
    const wfId = dep.body.workflow_id as string;

    // No run yet — the picker gets an honest null, not an empty invention.
    const empty = await request(app.getHttpServer()).get(`/api/runs/samples?workflow_id=${wfId}`).expect(200);
    expect(empty.body.sample).toBeNull();

    await request(app.getHttpServer())
      .post('/api/runs/from-ir')
      .send({ workflow_ir: irDoc, workflow_id: wfId, trigger_payload: { email: 'sara@acme.com' } })
      .expect(201);

    const res = await request(app.getHttpServer()).get(`/api/runs/samples?workflow_id=${wfId}`).expect(200);
    const outputs = res.body.sample.outputs as Record<string, unknown>;
    expect(outputs.trigger).toEqual({ email: 'sara@acme.com' });
    expect(outputs.announce).toBe('New signup: sara@acme.com');
    expect(res.body.sample.run_id).toBeDefined();

    await request(app.getHttpServer()).get('/api/runs/samples').expect(400); // workflow_id required
    await request(app.getHttpServer()).delete(`/api/workflows/${wfId}`).expect(200);
  });

  it('an answer stored shortened is no sample, and a run that brings one as a pin is refused by the name of its step', async () => {
    const step = (id: string, name: string, texts: string[]) => ({
      id,
      name,
      node_type: 'text.concat',
      type_version: 1,
      parameters: { texts, separator: '' },
      position: { x: 0, y: 0 },
      metadata: {},
    });
    const workflow_ir = {
      version: '1',
      name: 'large answers',
      description: '',
      nodes: [
        { ...step('trigger', 'Trigger', []), node_type: 'orchestr:trigger', parameters: {} },
        step('letter', 'Write letter', ['Dear ', '{{trigger.body}}']),
        step('short', 'Say done', ['done']),
      ],
      edges: [
        { id: 'e1', source: 'trigger', target: 'letter' },
        { id: 'e2', source: 'letter', target: 'short' },
      ],
      settings: {},
      metadata: { engine: 'orchestr' },
    };
    const http = () => request(app.getHttpServer());
    const deployed = await http().post('/api/deploy').send({ workflow_json: workflow_ir }).expect(201);
    const workflow_id = deployed.body.workflow_id as string;
    const body = 'x'.repeat(20_000);
    const ran = await http()
      .post('/api/runs/from-ir')
      .send({ workflow_ir, workflow_id, run_id: 'large-answers', trigger_payload: { body } })
      .expect(201);
    expect(ran.body.outputs.letter).toBe(`Dear ${body}`);

    const { sample } = (await http().get(`/api/runs/samples?workflow_id=${workflow_id}`).expect(200)).body;
    expect(sample.outputs).toEqual({ short: 'done' });
    expect(sample.shortened.sort()).toEqual(['letter', 'trigger']);

    const stored = (await http().get('/api/runs/large-answers').expect(200)).body.outputs.letter;
    expect(stored).toMatchObject({ truncated: true, max_chars: 16_000 });
    const runs = async () =>
      (await http().get(`/api/runs?workflow_id=${workflow_id}`).expect(200)).body.runs.length as number;
    const before = await runs();
    const refused = await http()
      .post('/api/runs/from-ir')
      .send({ workflow_ir, workflow_id, pins: { letter: stored } })
      .expect(400);
    expect(JSON.stringify(refused.body)).toContain(
      'The pinned answer of \\"Write letter\\" was shortened when it was stored. Test the step again, then pin it.',
    );
    expect(await runs()).toBe(before);

    const whole = await http()
      .post('/api/runs/from-ir')
      .send({
        workflow_ir,
        workflow_id,
        pins: { letter: { truncated: true, preview: 'Dear' }, gone: stored },
      })
      .expect(201);
    expect(whole.body.outputs.letter).toEqual({ truncated: true, preview: 'Dear' });
  });

  it('catch inbox: mint → public intake → poll; unknown and expired ids 404', async () => {
    const minted = await request(app.getHttpServer()).post('/api/catch').expect(201);
    const catchId = minted.body.catch_id as string;
    expect(minted.body.path).toBe(`/api/hooks/catch/${catchId}`);

    // Nothing yet.
    const pending = await request(app.getHttpServer()).get(`/api/catch/${catchId}`).expect(200);
    expect(pending.body).toEqual({ received: false, payload: null, deliveries: 0 });

    // Public intake — no auth header at all.
    await request(app.getHttpServer())
      .post(`/api/hooks/catch/${catchId}`)
      .send({ email: 'sara@acme.com', name: 'Sara' })
      .expect(201);

    const got = await request(app.getHttpServer()).get(`/api/catch/${catchId}`).expect(200);
    const event = { email: 'sara@acme.com', name: 'Sara' };
    expect(got.body).toEqual({ received: true, payload: { ...event, body: event }, deliveries: 1 });

    // Unknown ids: capability-token model — 404, never enumeration.
    await request(app.getHttpServer())
      .post('/api/hooks/catch/00000000-0000-4000-8000-000000000000')
      .send({ x: 1 })
      .expect(404);
    await request(app.getHttpServer()).get('/api/catch/00000000-0000-4000-8000-000000000000').expect(404);
    // Garbage id shape refused before the store is touched.
    await request(app.getHttpServer()).post('/api/hooks/catch/not-a-uuid').send({}).expect(404);
  });

  it('the page of a form on any website can read that its test event was caught, not that an address is none', async () => {
    const minted = await request(app.getHttpServer()).post('/api/catch').expect(201);
    const readableBy = async (catchId: string, status: number): Promise<unknown> => {
      const sent = request(app.getHttpServer()).post(`/api/hooks/catch/${catchId}`).type('form');
      const answer = await sent.set('Origin', 'https://bakery.example').send({ name: 'Sara' }).expect(status);
      return answer.headers['access-control-allow-origin'];
    };
    expect(await readableBy(minted.body.catch_id as string, 201)).toBe('*');
    expect(await readableBy('00000000-0000-4000-8000-000000000000', 404)).toBeUndefined();
  });

  it('a poll counts the deliveries, so a poller can tell a new event from the one it already applied', async () => {
    const minted = await request(app.getHttpServer()).post('/api/catch').expect(201);
    const catchId = minted.body.catch_id as string;
    const poll = async (): Promise<Record<string, unknown>> =>
      (await request(app.getHttpServer()).get(`/api/catch/${catchId}`).expect(200)).body as Record<
        string,
        unknown
      >;
    const deliver = (event: unknown) =>
      request(app.getHttpServer())
        .post(`/api/hooks/catch/${catchId}`)
        .set('Content-Type', 'application/json')
        .send(JSON.stringify(event))
        .expect(201);

    await deliver({ email: 'sara@acme.com' });
    expect(await poll()).toMatchObject({ deliveries: 1, payload: { email: 'sara@acme.com' } });
    expect(await poll()).toMatchObject({ deliveries: 1 });

    await deliver({ email: 'sara@acme.com' });
    expect(await poll()).toMatchObject({ deliveries: 2, payload: { email: 'sara@acme.com' } });

    await deliver('ping');
    expect(await poll()).toEqual({ received: true, payload: { body: 'ping' }, deliveries: 3 });
  });
});
