import { randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { FetchLike } from '@sarati/actions-sdk';
import { Client } from 'pg';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { SDK_POLLING_FETCH } from '../src/providers/sdk-polling.provider';
import type { ActivationHealth, ActivationHealthTold } from '../src/triggers/activation-health';
import { TriggersService } from '../src/triggers/triggers.service';
import { insertApiKey } from './support/api-keys';
import { listenOnLoopback } from './support/listen';
import { insertPersonalOrgs } from './support/personal-org';
import { rateMinute } from './support/rate-minute';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const FEED = '<rss version="2.0"><channel><title>Posts</title></channel></rss>';
const PAGE = '<!DOCTYPE html><html><head><title>Not found</title></head><body>Nothing here</body></html>';
const NOT_A_FEED = 'HTTP 404: the address answered with a web page, not with data';

/** Whether every feed's address answers with a web page in place of the feed, as `/missing` always does. */
let gone = false;
const feed: FetchLike = (input) => {
  const page = gone || String(input).endsWith('/missing');
  return Promise.resolve({
    status: page ? 404 : 200,
    headers: {
      forEach: (cb: (value: string, key: string) => void) =>
        cb(page ? 'text/html' : 'application/rss+xml', 'content-type'),
    },
    text: () => Promise.resolve(page ? PAGE : FEED),
    arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
  });
};

const docOf = (name: string, triggerType: string, parameters: Record<string, string> = {}) => ({
  version: '1.0',
  name,
  description: '',
  nodes: [
    {
      id: 'trigger',
      name: 'When something is new',
      node_type: triggerType,
      type_version: 1,
      parameters,
      position: { x: 0, y: 0 },
      metadata: { trigger: true },
    },
    {
      id: 'greet',
      name: 'Greet',
      node_type: 'text.concat',
      type_version: 1,
      parameters: { texts: ['hello'], separator: '' },
      position: { x: 300, y: 0 },
      metadata: {},
    },
  ],
  edges: [
    {
      id: 'e-trigger-greet',
      source_node_id: 'trigger',
      source_port: 0,
      target_node_id: 'greet',
      target_port: 0,
      port_type: 'main',
    },
  ],
  settings: { execution_order: 'v1', extra: {} },
  metadata: {},
});

const rss = (url: string) => docOf('posts', 'rss.new_item', { url });

describe('how a live trigger stands (e2e, stubbed feed)', () => {
  let app: INestApplication;
  let db: Client;
  let nextMinute: () => void;

  const user = randomUUID();
  const org = randomUUID();
  const key = 'ork_e2e_standing_aaaaaaaaaaaaaaaaaaaaaaa';

  const call = (r: request.Test): request.Test => r.set('Authorization', `Bearer ${key}`);
  const http = (): ReturnType<typeof request> => request(app.getHttpServer());

  beforeAll(async () => {
    const url = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: url });
    await db.connect();
    await db.query(
      `INSERT INTO users (id, email, name, created_at, updated_at) VALUES ($1, 'standing@e2e.local', 'Standing', now(), now())`,
      [user],
    );
    await insertPersonalOrgs(db, { id: org, userId: user, name: 'Standing' });
    await insertApiKey(db, user, org, { key });

    process.env.DATABASE_URL = url;
    process.env.PGBOSS_ENABLED = 'false';
    process.env.THROTTLE_LIMIT = '10000';
    process.env.MOCK_AUTH = 'false';
    process.env.DRIFT_POLL_INTERVAL_SECONDS = '0';

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(SDK_POLLING_FETCH)
      .useValue(feed)
      .compile();
    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    await app.init();
    await listenOnLoopback(app);
    nextMinute = rateMinute(app);
  }, 60_000);

  afterAll(async () => {
    await app.close();
    await db.end();
    process.env.DATABASE_URL = ADMIN_URL;
  });

  beforeEach(() => {
    gone = false;
    nextMinute();
  });

  async function deploy(doc: object): Promise<string> {
    const res = await call(http().post('/api/deploy').send({ workflow_json: doc })).expect(201);
    return res.body.workflow_id as string;
  }

  async function headOf(id: string): Promise<string> {
    const { rows } = await db.query<{ id: string }>(
      `SELECT id FROM workflow_versions WHERE workflow_id = $1 ORDER BY version_number DESC LIMIT 1`,
      [id],
    );
    return rows[0]!.id;
  }

  async function commit(id: string, doc: object): Promise<void> {
    await call(
      http()
        .post(`/api/workflows/${id}/commit`)
        .send({ workflow_ir: doc, commit_message: 'change it', base_version_id: await headOf(id) }),
    ).expect(201);
  }

  async function publish(id: string): Promise<ActivationHealth[] | null> {
    const res = await call(http().post(`/api/workflows/${id}/publish`).send({})).expect(201);
    return res.body.triggers as ActivationHealth[] | null;
  }

  async function card(id: string): Promise<ActivationHealth[]> {
    const res = await call(http().get(`/api/triggers/activations?workflow_id=${id}`)).expect(200);
    // The card alone tells a refused key, to its owner.
    return (res.body.activations as ActivationHealthTold[]).map(({ refused_key, ...known }) => {
      expect(refused_key).toBeNull();
      return known;
    });
  }

  async function listed(id: string): Promise<ActivationHealth[]> {
    const res = await call(http().get('/api/workflows?limit=100')).expect(200);
    const rows = res.body.workflows as Array<{ id: string; triggers: ActivationHealth[] }>;
    return rows.find((row) => row.id === id)!.triggers;
  }

  it('publishing answers whether the trigger listens, and the card and the list say the same', async () => {
    const id = await deploy(rss('https://feed.example/one'));
    await commit(id, rss('https://feed.example/two'));
    const good = await publish(id);
    expect(good).toEqual([
      expect.objectContaining({ environment: 'production', listening: true, last_error: null }),
    ]);

    await commit(id, rss('https://feed.example/three'));
    gone = true;
    const deaf = await publish(id);
    expect(deaf).toEqual([expect.objectContaining({ listening: false, last_error: NOT_A_FEED })]);
    expect(await card(id)).toEqual(deaf);
    expect(await listed(id)).toEqual(deaf);

    // Publishing what is live already tries again, and answers what came of it.
    gone = false;
    expect(await publish(id)).toEqual([expect.objectContaining({ listening: true, last_error: null })]);
    expect(await listed(id)).toEqual(await card(id));
  });

  it('promoting answers for the environment it moved, not for another one whose trigger is in trouble', async () => {
    const id = await deploy(rss('https://feed.example/one'));
    const first = await headOf(id);
    await commit(id, rss('https://feed.example/missing'));
    expect(await publish(id)).toEqual([
      expect.objectContaining({ environment: 'production', listening: false }),
    ]);

    const listing = await call(http().get('/api/environments')).expect(200);
    const staging = (listing.body.environments as { id: string; name: string }[]).find(
      ({ name }) => name === 'staging',
    )!;
    const promoted = await call(
      http().post(`/api/workflows/${id}/promote`).send({ environment_id: staging.id, version_id: first }),
    ).expect(201);
    expect(promoted.body.triggers).toEqual([
      expect.objectContaining({ environment: 'staging', listening: true, last_error: null }),
    ]);
    expect((await card(id)).map((entry) => [entry.environment, entry.listening]).sort()).toEqual([
      ['production', false],
      ['staging', true],
    ]);
  });

  it('publishing a version without a trigger to set up answers with none', async () => {
    const id = await deploy(rss('https://feed.example/one'));
    await commit(id, docOf('by hand', 'orchestr:trigger'));
    expect(await publish(id)).toEqual([]);
    expect(await listed(id)).toEqual([]);
  });

  describe("a webhook whose live version can't run", () => {
    let id = '';

    const fire = (): request.Test => http().post(`/api/hooks/${id}/production`).send({ hello: 'there' });
    const loop = (edge: string) => ({
      id: edge,
      source_node_id: 'greet',
      source_port: 0,
      target_node_id: 'greet',
      target_port: 0,
      port_type: 'main',
    });

    async function setEdges(edges: object[]): Promise<void> {
      await db.query(
        `UPDATE workflow_versions SET workflow_ir = jsonb_set(workflow_ir::jsonb, '{edges}', $2::jsonb)::json WHERE workflow_id = $1`,
        [id, JSON.stringify(edges)],
      );
    }

    async function age(seconds: number): Promise<string> {
      const at = new Date(Date.now() - seconds * 1000).toISOString();
      await db.query(
        `UPDATE runtime_activation_store s SET value = jsonb_set(s.value::jsonb, '{at}', to_jsonb($2::text))::json
           FROM runtime_trigger_activations a WHERE a.id = s.activation_id AND a.workflow_id = $1 AND s.key = 'call.refused'`,
        [id, at],
      );
      return at;
    }

    beforeEach(async () => {
      id = await deploy(docOf('called', 'orchestr:webhook'));
      expect(await publish(id)).toEqual([
        expect.objectContaining({ listening: true, last_refused_at: null }),
      ]);
    });

    it('keeps the reason and the time of the last refused call, written at most once a minute, until a call is accepted', async () => {
      const { edges } = docOf('called', 'orchestr:webhook');
      await setEdges([...edges, loop('again')]);
      const before = Date.now();
      const refusal = await fire().expect(422);
      const [refused] = await card(id);
      expect(refused).toMatchObject({
        status: 'error',
        listening: true,
        last_error: refusal.body.detail as string,
        trouble: { kind: 'refusing', fix: 'version', lasting: false },
      });
      expect(Date.parse(refused!.last_refused_at!)).toBeGreaterThanOrEqual(before);
      expect(await listed(id)).toEqual([refused]);

      const recent = await age(50);
      await fire().expect(422);
      expect((await card(id))[0]!.last_refused_at).toBe(recent);

      const old = await age(70);
      await fire().expect(422);
      expect(Date.parse((await card(id))[0]!.last_refused_at!)).toBeGreaterThan(Date.parse(old));
      const runs = await db.query(`SELECT 1 FROM runtime_runs WHERE workflow_id = $1`, [id]);
      expect(runs.rowCount).toBe(0);

      await setEdges(edges);
      await fire().expect(202);
      expect(await card(id)).toEqual([
        expect.objectContaining({ status: 'idle', last_error: null, last_refused_at: null }),
      ]);
    });

    it('a new version clears it, and an accepted call clears no other reason', async () => {
      const { edges } = docOf('called', 'orchestr:webhook');
      await setEdges([...edges, loop('again')]);
      await fire().expect(422);
      await commit(id, { ...docOf('called', 'orchestr:webhook'), description: 'fixed' });
      await db.query(
        `UPDATE workflow_versions SET workflow_ir = $2 WHERE workflow_id = $1 AND version_number = (SELECT max(version_number) FROM workflow_versions WHERE workflow_id = $1)`,
        [id, JSON.stringify(docOf('called', 'orchestr:webhook'))],
      );
      expect(await publish(id)).toEqual([
        expect.objectContaining({ last_error: null, last_refused_at: null }),
      ]);

      await db.query(
        `UPDATE runtime_trigger_activations SET last_error = 'another reason' WHERE workflow_id = $1`,
        [id],
      );
      await fire().expect(202);
      expect(await card(id)).toEqual([
        expect.objectContaining({ last_error: 'another reason', last_refused_at: null }),
      ]);
    });

    it('is answered 422 all the same when the reason cannot be written', async () => {
      const { edges } = docOf('called', 'orchestr:webhook');
      await setEdges([...edges, loop('again')]);
      await db.query(
        `CREATE FUNCTION e2e_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'e2e: not written'; END $$`,
      );
      await db.query(
        `CREATE TRIGGER e2e_refuse BEFORE UPDATE ON runtime_trigger_activations FOR EACH ROW EXECUTE FUNCTION e2e_refuse()`,
      );
      try {
        await fire().expect(422);
      } finally {
        await db.query(`DROP TRIGGER e2e_refuse ON runtime_trigger_activations`);
        await db.query(`DROP FUNCTION e2e_refuse()`);
      }
      expect((await card(id))[0]!.last_error).toBeNull();
    });
  });

  it('a check that works says nothing of one that failed before', async () => {
    const id = await deploy(rss('https://feed.example/one'));
    await publish(id);
    gone = true;
    await app.get(TriggersService).checkAppTriggers();
    expect(await listed(id)).toEqual([
      expect.objectContaining({ listening: true, status: 'error', last_error: NOT_A_FEED }),
    ]);
    gone = false;
    await app.get(TriggersService).checkAppTriggers();
    expect(await listed(id)).toEqual([expect.objectContaining({ status: 'ok', last_error: null })]);
  });

  describe('what is wrong with it, and since when', () => {
    const FAILING = { kind: 'failing', fix: 'trigger', since_at_least: false, lasting: false };
    const checkAll = () => app.get(TriggersService).checkAppTriggers();

    it('stays through a version that leaves the trigger as it is, which publishing says, until a check works', async () => {
      const id = await deploy(rss('https://feed.example/one'));
      expect(await card(id)).toEqual([expect.objectContaining({ trouble: null })]);
      gone = true;
      await checkAll();
      const [before] = await card(id);
      expect(before!.trouble).toMatchObject(FAILING);

      await commit(id, { ...rss('https://feed.example/one'), description: 'another version' });
      expect(await publish(id)).toEqual([
        expect.objectContaining({ listening: true, last_error: NOT_A_FEED, trouble: before!.trouble }),
      ]);
      await checkAll();
      expect((await card(id))[0]!.trouble).toEqual(before!.trouble);

      gone = false;
      await checkAll();
      expect(await card(id)).toEqual([expect.objectContaining({ last_error: null, trouble: null })]);
    });

    it('is over as soon as a set-up answers, and goes on where the new one is refused too', async () => {
      const id = await deploy(rss('https://feed.example/one'));
      gone = true;
      await checkAll();
      const { since } = (await card(id))[0]!.trouble!;
      await commit(id, rss('https://feed.example/two'));
      expect(await publish(id)).toEqual([
        expect.objectContaining({ trouble: { ...FAILING, kind: 'not_listening', since } }),
      ]);
      gone = false;
      await commit(id, rss('https://feed.example/three'));
      expect(await publish(id)).toEqual([
        expect.objectContaining({ listening: true, last_error: null, trouble: null }),
      ]);
    });

    it('names a version that can’t run, for a check as for a call, and a new version ends it at once', async () => {
      const id = await deploy(rss('https://feed.example/one'));
      const { rows } = await db.query<{ workflow_ir: { edges: object[] } }>(
        `SELECT workflow_ir FROM workflow_versions WHERE workflow_id = $1`,
        [id],
      );
      const doc = rows[0]!.workflow_ir;
      const loop = { ...doc.edges[0]!, id: 'again', source_node_id: 'greet' };
      await db.query(`UPDATE workflow_versions SET workflow_ir = $2 WHERE workflow_id = $1`, [
        id,
        JSON.stringify({ ...doc, edges: [...doc.edges, loop] }),
      ]);
      await checkAll();
      expect((await card(id))[0]!.trouble).toMatchObject({ ...FAILING, fix: 'version' });

      await commit(id, { ...rss('https://feed.example/one'), description: 'repaired' });
      await db.query(
        `UPDATE workflow_versions SET workflow_ir = $2 WHERE workflow_id = $1 AND version_number = (SELECT max(version_number) FROM workflow_versions WHERE workflow_id = $1)`,
        [id, JSON.stringify(doc)],
      );
      expect(await publish(id)).toEqual([expect.objectContaining({ last_error: null, trouble: null })]);
    });

    it('is only read by whoever looks: the card and the list write nothing', async () => {
      const id = await deploy(rss('https://feed.example/one'));
      gone = true;
      await checkAll();
      const written = async () =>
        (
          await db.query<{ xmin: string; fault: unknown }>(
            `SELECT xmin::text, fault FROM runtime_trigger_activations WHERE workflow_id = $1`,
            [id],
          )
        ).rows;
      const before = await written();
      await card(id);
      await listed(id);
      expect(await written()).toEqual(before);
      expect((await db.query(`SELECT 1 FROM failure_alerts`)).rowCount).toBe(0);
    });
  });
});
