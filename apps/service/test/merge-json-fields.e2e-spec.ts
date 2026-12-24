import { randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage } from '@nestjs/throttler';
import { Client } from 'pg';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { seedDefaultEnvironments } from '../src/environments/default-environments';
import { sessionFor } from './support/accounts';
import { insertApiKey } from './support/api-keys';
import { listenOnLoopback } from './support/listen';
import { insertPersonalOrgs } from './support/personal-org';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

type Json = null | string | number | boolean | Json[] | { [key: string]: Json };
type Doc = Record<string, unknown>;

/** One step whose field `data` holds `data`, or has none. */
const withData = (data?: Json): Doc => ({
  version: '1',
  name: 'JSON fields',
  description: '',
  nodes: [
    { id: 'trigger', name: 'Trigger', node_type: 'orchestr:trigger', parameters: {} },
    {
      id: 'send',
      name: 'Send',
      node_type: 'text.concat',
      parameters: { subject: 'hi', ...(data === undefined ? {} : { data }) },
    },
  ].map((n, i) => ({ type_version: 1, position: { x: i * 300, y: 0 }, metadata: {}, ...n })),
  edges: [
    {
      id: 'e1',
      source_node_id: 'trigger',
      source_port: 0,
      target_node_id: 'send',
      target_port: 0,
      port_type: 'main',
    },
  ],
  settings: { execution_order: 'v1', extra: {} },
  metadata: { engine: 'orchestr' },
});

const dataOf = (doc: Doc): unknown =>
  (doc.nodes as Array<{ id: string; parameters: Doc }>).find((n) => n.id === 'send')!.parameters.data;

const DOORS = ['the review', 'Merge into main'] as const;
type Door = (typeof DOORS)[number];

const SECRET_KEY = 'an-e2e-secret-key-for-json-field-merges-sessions';

/** Constitution row 5: whatever one side changed inside a JSON field is on main afterwards or in the conflicts. */
describe('merging JSON fields (e2e, isolated DB, a workspace of real accounts)', () => {
  let app: INestApplication;
  let db: Client;
  let orgId: string;
  let author: string;
  let reviewer: string;
  let soloKey: string;
  const soloOrg = randomUUID();

  const http = (): ReturnType<typeof request> => request(app.getHttpServer());
  const as = (bearer: string, r: request.Test): request.Test =>
    r.set('Authorization', `Bearer ${bearer}`).set('X-Org-Id', bearer === soloKey ? soloOrg : orgId);

  const people = (): { author: string; reviewer: string } => ({ author, reviewer });

  async function person(name: string, role: 'owner' | 'member'): Promise<string> {
    const id = randomUUID();
    await db.query(
      `INSERT INTO users (id, email, name, created_at, updated_at) VALUES ($1, $2, $3, now(), now())`,
      [id, `${id}@e2e.local`, name],
    );
    await insertPersonalOrgs(db, { id: randomUUID(), userId: id, name });
    await db.query(
      `INSERT INTO org_members (id, org_id, user_id, role, created_at) VALUES (gen_random_uuid(), $1, $2, $3, now())`,
      [orgId, id, role],
    );
    return sessionFor(db, id, SECRET_KEY);
  }

  beforeAll(async () => {
    const e2eUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: e2eUrl });
    await db.connect();
    process.env.DATABASE_URL = e2eUrl;
    process.env.PGBOSS_ENABLED = 'false';
    process.env.MOCK_AUTH = 'false';
    process.env.SECRET_KEY = SECRET_KEY;
    process.env.DRIFT_POLL_INTERVAL_SECONDS = '0';

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ThrottlerStorage)
      .useValue({
        increment: () =>
          Promise.resolve({ totalHits: 1, timeToExpire: 0, isBlocked: false, timeToBlockExpire: 0 }),
      })
      .compile();
    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    await app.init();
    await listenOnLoopback(app);

    orgId = randomUUID();
    await db.query(
      `INSERT INTO organizations (id, name, is_personal, created_at, updated_at) VALUES ($1, 'Acme', false, now(), now())`,
      [orgId],
    );
    await seedDefaultEnvironments(db, orgId);
    author = await person('Ana', 'owner');
    reviewer = await person('Maya', 'member');
    const solo = randomUUID();
    await db.query(
      `INSERT INTO users (id, email, name, created_at, updated_at) VALUES ($1, 'solo@e2e.local', 'Solo', now(), now())`,
      [solo],
    );
    await insertPersonalOrgs(db, { id: soloOrg, userId: solo, name: 'Solo' });
    soloKey = await insertApiKey(db, solo, soloOrg);
  }, 30_000);

  afterAll(async () => {
    await app.close();
    await db.end();
    process.env.DATABASE_URL = ADMIN_URL;
  });

  /** `base` on main, `lane` on a branch whose review is approved, and `main` saved to main meanwhile when it is given. */
  async function underReview(
    base: Doc,
    lane: Doc,
    main?: Doc,
    isProtected = !main,
    { author, reviewer }: { author: string; reviewer: string } = people(),
  ) {
    const deployed = await as(author, http().post('/api/deploy')).send({ workflow_json: base }).expect(201);
    const wf = `/api/workflows/${deployed.body.workflow_id as string}`;
    const head = async (branch: string): Promise<Doc> =>
      (await as(author, http().get(`${wf}/branches/${branch}/head`)).expect(200)).body.head;
    const save = async (branch: string, doc: Doc): Promise<Doc> =>
      (
        await as(author, http().post(`${wf}/commit`))
          .send({ workflow_ir: doc, branch, base_version_id: (await head(branch)).version_id })
          .expect(201)
      ).body;
    await as(author, http().post(`${wf}/branches`))
      .send({ name: 'lane' })
      .expect(201);
    await save('lane', lane);
    if (main) await save('main', main);
    await as(author, http().patch(`${wf}/branches/main/protection`))
      .send({ is_protected: isProtected })
      .expect(200);
    const opened = await as(author, http().post(`${wf}/reviews`))
      .send({ source_branch: 'lane', target_branch: 'main', title: 'Lane' })
      .expect(201);
    const review = `${wf}/reviews/${opened.body.id as string}`;
    await as(reviewer, http().post(`${review}/approve`))
      .send({ decision: 'approved', source_version_id: (await head('lane')).version_id })
      .expect(201);

    const attempt = (door: Door, picks: Doc = {}): request.Test =>
      door === 'the review'
        ? as(author, http().post(`${review}/merge`)).send(picks)
        : as(author, http().post(`${wf}/branches/lane/merge`)).send({ target_branch: 'main', ...picks });
    const pick = async (resolutions: Doc[]): Promise<Doc> => ({
      source_version_id: (await head('lane')).version_id,
      target_version_id: (await head('main')).version_id,
      resolutions,
    });

    return {
      head,
      save,
      attempt,
      pick,
      merge: async (door: Door, resolutions?: Doc[]): Promise<Doc> =>
        (await attempt(door, resolutions && (await pick(resolutions))).expect(201)).body,
      changes: async (from: string, to: string): Promise<Doc[]> =>
        (
          await as(author, http().get(`${wf}/diff`))
            .query({ from_version_id: from, to_version_id: to })
            .expect(200)
        ).body.entries,
    };
  }

  describe.each(DOORS)('through %s', (door) => {
    it.each<[string, Json, Json]>([
      ['a changed key with a dot', { 'user.name': 'ana' }, { 'user.name': 'maya' }],
      ['an added key with a dot', { a: 1 }, { a: 1, 'ana@acme.com': true }],
      [
        'a key named like the way to another',
        { user: { name: 'x' }, 'user.name': 'ana' },
        { user: { name: 'x' }, 'user.name': 'maya' },
      ],
      [
        'a key named like a way through a text',
        { user: 'x', 'user.name': 'ana' },
        { user: 'x', 'user.name': 'maya' },
      ],
      ['a removed key', { status: 'open', owner: 'ana' }, { status: 'open' }],
      ['a removed null', { status: 'open', owner: null }, { status: 'open' }],
      ['a null set on purpose', { status: 'open' }, { status: 'open', owner: null }],
    ])('%s arrives as the approved branch has it, and as the card showed it', async (_name, base, lane) => {
      const review = await underReview(withData(base), withData(lane));
      const [laneHead, mainHead] = [await review.head('lane'), await review.head('main')];
      const shown = await review.changes(mainHead.version_id as string, laneHead.version_id as string);
      expect(shown).toHaveLength(1);

      const { merged_version_id: merged } = await review.merge(door);
      expect(dataOf(await review.head('main'))).toStrictEqual(lane);
      expect(await review.changes(mainHead.version_id as string, merged as string)).toEqual(shown);
      expect(await review.changes(merged as string, laneHead.version_id as string)).toEqual([]);
    });

    it('a removed whole field is gone from main, not null', async () => {
      const review = await underReview(withData({ a: 1 }), withData());
      expect((await review.merge(door)).status).toBe('merged');
      expect(dataOf(await review.head('main'))).toBeUndefined();
    });

    it.each<[string, Json | undefined]>([
      ['replaced', 'text'],
      ['emptied', undefined],
    ])(
      'a field %s on the approved branch and changed inside on main asks, and lands the picked side whole',
      async (_name, lane) => {
        const main = { x: 2, y: 1 };
        for (const choice of ['source', 'target'] as const) {
          const review = await underReview(withData({ x: 1, y: 1 }), withData(lane), withData(main));
          const before = await review.head('main');
          const asked = await review.merge(door);
          expect(asked.status).toBe('conflicts');
          expect(asked.conflicts).toStrictEqual([
            {
              node_id: 'send',
              node_name: 'Send',
              name_shared: false,
              kind: 'field',
              field_path: 'parameters.data',
              deleted_on: null,
              ...(lane === undefined ? {} : { source_value: lane }),
              target_value: main,
              ancestor_value: { x: 1, y: 1 },
            },
          ]);
          expect((await review.head('main')).version_id).toBe(before.version_id);

          const resolutions = [{ node_id: 'send', field_path: 'parameters.data', choice }];
          expect((await review.merge(door, resolutions)).status).toBe('merged');
          expect(dataOf(await review.head('main'))).toStrictEqual(choice === 'source' ? lane : main);
        }
      },
    );

    it('picks an API key sends without their versions are refused, and it is told what to send', async () => {
      const main = { x: 2, y: 1 };
      const review = await underReview(withData({ x: 1, y: 1 }), withData('text'), withData(main), false, {
        author: soloKey,
        reviewer: soloKey,
      });
      const resolutions = [{ node_id: 'send', field_path: 'parameters.data', choice: 'source' }];
      const refused = await review.attempt(door, { resolutions }).expect(400);
      expect(refused.body).toMatchObject({
        code: 'merge_versions_required',
        detail:
          'Picks on conflicts need source_version_id and target_version_id, the versions they were made on: ' +
          'send both, as the answer that listed the conflicts gives them.',
      });
      expect(dataOf(await review.head('main'))).toStrictEqual(main);
    });

    it('an approval given before main changed the same field does not land on a protected main', async () => {
      const main = { x: 2, y: 1 };
      const review = await underReview(withData({ x: 1, y: 1 }), withData('text'), withData(main), true);
      const refused = await review.attempt(door).expect(409);
      expect(refused.body.code).toBe('protected_merge_conflicts');
      expect(dataOf(await review.head('main'))).toStrictEqual(main);
    });

    it('a custom answer without a value is refused and removes nothing; with one it lands', async () => {
      const review = await underReview(withData({ x: 1 }), withData({ x: 2 }), withData({ x: 3 }));
      const custom = { node_id: 'send', field_path: 'parameters.data.x', choice: 'custom' };
      expect((await review.attempt(door, await review.pick([custom])).expect(400)).body.detail).toContain(
        'has no value',
      );
      expect(dataOf(await review.head('main'))).toStrictEqual({ x: 3 });
      expect((await review.merge(door, [{ ...custom, value: null }])).status).toBe('merged');
      expect(dataOf(await review.head('main'))).toStrictEqual({ x: null });
    });

    it('a conflict on a key with a dot is named exactly, and only that name answers it', async () => {
      const review = await underReview(
        withData({ user: { name: 'x' }, 'user.name': 'ana' }),
        withData({ user: { name: 'x' }, 'user.name': 'maya' }),
        withData({ user: { name: 'x' }, 'user.name': 'ben' }),
      );
      const answer = (field_path: string): Doc[] => [{ node_id: 'send', field_path, choice: 'source' }];
      const [conflict] = (await review.merge(door)).conflicts as Doc[];
      expect(conflict!.field_path).toBe("parameters.data['user.name']");

      expect((await review.merge(door, answer('parameters.data.user.name'))).status).toBe('conflicts');
      expect(dataOf(await review.head('main'))).toMatchObject({ 'user.name': 'ben' });
      expect((await review.merge(door, answer("parameters.data['user.name']"))).status).toBe('merged');
      expect(dataOf(await review.head('main'))).toStrictEqual({ user: { name: 'x' }, 'user.name': 'maya' });
    });
  });

  it('a save that only removes a null is a change, and one that empties an empty field is none', async () => {
    const review = await underReview(withData({ a: null }), withData({ a: 1 }));
    const before = (await review.head('lane')).version_id;
    await review.save('lane', withData({ a: null }));
    const withNull = (await review.head('lane')).version_id;
    expect(withNull).not.toBe(before);
    expect((await review.save('lane', withData({}))).no_changes).toBeFalsy();
    expect(dataOf(await review.head('lane'))).toEqual({});

    await review.save('lane', withData(null));
    const emptied = (await review.head('lane')).version_id;
    await review.save('lane', withData());
    expect((await review.head('lane')).version_id).toBe(emptied);
  });
});
