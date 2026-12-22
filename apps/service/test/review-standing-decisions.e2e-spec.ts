import { randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage } from '@nestjs/throttler';
import { Client } from 'pg';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { seedDefaultEnvironments } from '../src/environments/default-environments';
import { insertApiKey } from './support/api-keys';
import { listenOnLoopback } from './support/listen';
import { insertPersonalOrgs } from './support/personal-org';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const ir = (step: string): Record<string, unknown> => ({
  version: '1',
  name: 'Standing decisions',
  description: '',
  nodes: [
    {
      id: 'trigger',
      name: step,
      node_type: 'orchestr:trigger',
      type_version: 1,
      parameters: {},
      position: { x: 0, y: 0 },
      metadata: {},
    },
  ],
  edges: [],
  settings: { execution_order: 'v1', extra: {} },
  metadata: { engine: 'orchestr' },
});

interface Person {
  id: string;
  name: string;
  key: string;
}

type Decision = 'approved' | 'rejected' | 'commented';

const DOORS = ['the review', 'Merge into main'] as const;
type Door = (typeof DOORS)[number];

/** Constitution row 15: only each current member's latest decision stands, and the merge gate asks that same answer. */
describe('the decisions that stand on a review (e2e, isolated DB, a workspace of real accounts)', () => {
  let app: INestApplication;
  let db: Client;

  const http = (): ReturnType<typeof request> => request(app.getHttpServer());

  beforeAll(async () => {
    const e2eUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: e2eUrl });
    await db.connect();

    process.env.DATABASE_URL = e2eUrl;
    process.env.PGBOSS_ENABLED = 'false';
    process.env.MOCK_AUTH = 'false';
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
  }, 30_000);

  afterAll(async () => {
    await app.close();
    await db.end();
    process.env.DATABASE_URL = ADMIN_URL;
  });

  async function person(name: string, orgId: string, role: 'owner' | 'member'): Promise<Person> {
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
    return { id, name, key: await insertApiKey(db, id, orgId) };
  }

  /** A workspace of an owner, an author and two reviewers, with the author's branch `lane` under review into a protected main. */
  async function underReview() {
    const orgId = randomUUID();
    await db.query(
      `INSERT INTO organizations (id, name, is_personal, created_at, updated_at) VALUES ($1, 'Acme', false, now(), now())`,
      [orgId],
    );
    await seedDefaultEnvironments(db, orgId);
    const owner = await person('Olu', orgId, 'owner');
    const author = await person('Ana', orgId, 'member');
    const maya = await person('Maya', orgId, 'member');
    const ben = await person('Ben', orgId, 'member');

    const as = (who: Person, r: request.Test): request.Test =>
      r.set('Authorization', `Bearer ${who.key}`).set('X-Org-Id', orgId);
    const deployed = await as(owner, http().post('/api/deploy'))
      .send({ workflow_json: ir('base') })
      .expect(201);
    const wf = `/api/workflows/${deployed.body.workflow_id as string}`;
    await as(owner, http().patch(`${wf}/branches/main/protection`))
      .send({ is_protected: true })
      .expect(200);
    await as(author, http().post(`${wf}/branches`))
      .send({ name: 'lane' })
      .expect(201);

    const commit = async (step: string): Promise<void> => {
      const { body } = await as(author, http().get(`${wf}/branches/lane/head`)).expect(200);
      await as(author, http().post(`${wf}/commit`))
        .send({ workflow_ir: ir(step), branch: 'lane', base_version_id: body.head.version_id })
        .expect(201);
    };
    await commit('first try');
    const opened = await as(author, http().post(`${wf}/reviews`))
      .send({ source_branch: 'lane', target_branch: 'main', title: 'Lane' })
      .expect(201);
    const review = `${wf}/reviews/${opened.body.id as string}`;

    const merge = (door: Door): request.Test =>
      door === 'the review'
        ? as(author, http().post(`${review}/merge`)).send({})
        : as(author, http().post(`${wf}/branches/lane/merge`)).send({ target_branch: 'main' });
    return {
      reviewId: opened.body.id as string,
      owner,
      author,
      maya,
      ben,
      commit,
      merge,
      openAnother: (): request.Test =>
        as(author, http().post(`${wf}/reviews`)).send({
          source_branch: 'lane',
          target_branch: 'main',
          title: 'Again',
        }),
      /** Records a decision and answers what it leaves the review as. */
      decide: async (who: Person, decision: Decision): Promise<string> =>
        (
          await as(who, http().post(`${review}/approve`))
            .send({ decision })
            .expect(201)
        ).body.review_status,
      detail: async (): Promise<Record<string, unknown>> =>
        (await as(owner, http().get(review)).expect(200)).body,
      listed: async (status?: string): Promise<Array<Record<string, unknown>>> =>
        (await as(owner, http().get(`${wf}/reviews${status ? `?status=${status}` : ''}`)).expect(200)).body
          .reviews,
      leaves: async (who: Person): Promise<void> => {
        await as(owner, http().delete(`/api/orgs/${orgId}/members/${who.id}`)).expect(200);
      },
      refusedAtBothDoors: async (): Promise<void> => {
        for (const door of DOORS) expect((await merge(door).expect(400)).body.detail).toContain('protected');
      },
      staleAtBothDoors: async (reason: string): Promise<void> => {
        for (const door of DOORS) {
          expect((await merge(door).expect(409)).body).toMatchObject({ code: 'approval_stale', reason });
        }
      },
      lands: async (door: Door): Promise<void> => {
        expect((await merge(door).expect(201)).body.status).toBe('merged');
      },
    };
  }

  it.each(DOORS)(
    'a reviewer who asked for changes clears it by approving the fix, and it merges from %s',
    async (door) => {
      const r = await underReview();
      expect(await r.decide(r.maya, 'rejected')).toBe('rejected');
      expect(await r.detail()).toMatchObject({
        status: 'rejected',
        changes_requested_by: [{ reviewer_name: 'Maya', is_author: false }],
      });
      await r.commit('the fix');
      await r.refusedAtBothDoors();

      expect(await r.decide(r.maya, 'approved')).toBe('approved');
      expect(await r.detail()).toMatchObject({
        status: 'approved',
        changes_requested_by: [],
        approval_current: true,
        approval_count: 1,
      });
      await r.lands(door);
    },
  );

  it.each(DOORS)(
    "someone else's approval never clears a reviewer's request for changes, whichever came first, from %s",
    async (door) => {
      const r = await underReview();
      expect(await r.decide(r.ben, 'approved')).toBe('approved');
      expect(await r.decide(r.maya, 'rejected')).toBe('rejected');
      expect(await r.decide(r.ben, 'approved')).toBe('rejected');
      expect(await r.detail()).toMatchObject({
        status: 'rejected',
        changes_requested_by: [{ reviewer_name: 'Maya', is_author: false }],
        approval_current: false,
      });
      await r.refusedAtBothDoors();

      expect(await r.decide(r.maya, 'approved')).toBe('approved');
      await r.lands(door);
    },
  );

  it('an approval its reviewer has since withdrawn counts nowhere', async () => {
    const r = await underReview();
    expect(await r.decide(r.maya, 'approved')).toBe('approved');
    expect(await r.decide(r.maya, 'rejected')).toBe('rejected');
    expect(await r.detail()).toMatchObject({ status: 'rejected', approval_count: 0 });
    await r.refusedAtBothDoors();
  });

  it('a comment is no decision: it neither clears a request for changes nor withdraws an approval', async () => {
    const r = await underReview();
    expect(await r.decide(r.maya, 'rejected')).toBe('rejected');
    expect(await r.decide(r.maya, 'commented')).toBe('rejected');
    await r.refusedAtBothDoors();
    expect(await r.decide(r.maya, 'approved')).toBe('approved');
    expect(await r.decide(r.maya, 'commented')).toBe('approved');
    await r.lands('the review');
  });

  it.each(DOORS)(
    'a request for changes stops standing once its reviewer leaves the workspace, and the next approval carries it through %s',
    async (door) => {
      const r = await underReview();
      expect(await r.decide(r.maya, 'rejected')).toBe('rejected');
      await r.leaves(r.maya);
      expect(await r.detail()).toMatchObject({ status: 'open', changes_requested_by: [] });
      await r.refusedAtBothDoors();

      expect(await r.decide(r.ben, 'approved')).toBe('approved');
      await r.lands(door);
    },
  );

  it('a request for changes stops standing from the moment its reviewer deletes their account', async () => {
    const r = await underReview();
    expect(await r.decide(r.maya, 'rejected')).toBe('rejected');
    await db.query('UPDATE users SET deleted_at = now() WHERE id = $1', [r.maya.id]);
    expect(await r.detail()).toMatchObject({ status: 'open', changes_requested_by: [] });
    expect(await r.decide(r.ben, 'approved')).toBe('approved');
    await r.lands('Merge into main');
  });

  it('an approval stops standing once its reviewer leaves the workspace, at both doors', async () => {
    const r = await underReview();
    expect(await r.decide(r.ben, 'approved')).toBe('approved');
    await r.commit('second try');
    expect(await r.decide(r.maya, 'approved')).toBe('approved');
    expect(await r.detail()).toMatchObject({ approval_current: true, approval_count: 2 });

    await r.leaves(r.maya);
    expect(await r.detail()).toMatchObject({
      status: 'approved',
      approval_current: false,
      approval_stale_reason: 'moved',
      approval_count: 1,
    });
    await r.staleAtBothDoors('moved');

    await r.leaves(r.ben);
    expect(await r.detail()).toMatchObject({ status: 'open', approval_current: false, approval_count: 0 });
    await r.refusedAtBothDoors();

    expect(await r.decide(r.owner, 'approved')).toBe('approved');
    await r.lands('the review');
  });

  it.each(DOORS)(
    "someone else approving after it clears the author's own request for changes, and it merges from %s",
    async (door) => {
      const r = await underReview();
      expect(await r.decide(r.ben, 'approved')).toBe('approved');
      expect(await r.decide(r.author, 'rejected')).toBe('rejected');
      expect(await r.detail()).toMatchObject({
        status: 'rejected',
        changes_requested_by: [{ reviewer_name: 'Ana', is_author: true }],
      });
      await r.refusedAtBothDoors();

      expect(await r.decide(r.maya, 'approved')).toBe('approved');
      expect(await r.detail()).toMatchObject({ status: 'approved', changes_requested_by: [] });
      await r.lands(door);
    },
  );

  it("clearing the author's own request for changes clears nobody else's", async () => {
    const r = await underReview();
    expect(await r.decide(r.author, 'rejected')).toBe('rejected');
    expect(await r.decide(r.maya, 'rejected')).toBe('rejected');
    expect(await r.decide(r.ben, 'approved')).toBe('rejected');
    expect(await r.detail()).toMatchObject({
      changes_requested_by: [{ reviewer_name: 'Maya', is_author: false }],
    });
    await r.refusedAtBothDoors();
  });

  it('an author alone in the workspace clears their own request for changes by approving', async () => {
    const r = await underReview();
    for (const teammate of [r.maya, r.ben]) await r.leaves(teammate);
    expect(await r.decide(r.author, 'rejected')).toBe('rejected');
    await db.query('DELETE FROM org_members WHERE user_id = $1 AND NOT is_personal', [r.owner.id]);
    expect(await r.decide(r.author, 'approved')).toBe('approved');
    await r.lands('the review');
  });

  it.each([
    ['approved', 'rejected'],
    ['rejected', 'approved'],
  ] as const)(
    'two decisions of one reviewer at the same instant, %s then %s, ask for changes',
    async (...decisions) => {
      const r = await underReview();
      for (const decision of decisions) await r.decide(r.maya, decision);
      await db.query(`UPDATE review_approvals SET created_at = '2026-01-01T00:00:00Z' WHERE review_id = $1`, [
        r.reviewId,
      ]);
      expect(await r.detail()).toMatchObject({ status: 'rejected' });
      await r.refusedAtBothDoors();
    },
  );

  it.each(DOORS)(
    'a review an earlier release left rejected for good reads by its standing decisions, and merges from %s',
    async (door) => {
      const r = await underReview();
      await r.decide(r.maya, 'rejected');
      await r.decide(r.maya, 'approved');
      await db.query(`UPDATE workflow_reviews SET status = 'rejected' WHERE id = $1`, [r.reviewId]);
      expect(await r.detail()).toMatchObject({ status: 'approved', approval_current: true });
      await r.lands(door);
    },
  );

  it('a review open again because its reviewer left is still the one open review of its branches', async () => {
    const r = await underReview();
    await r.decide(r.maya, 'rejected');
    await r.leaves(r.maya);
    expect((await r.openAnother().expect(409)).body).toMatchObject({
      code: 'review_already_open',
      review_id: r.reviewId,
    });
  });

  it('a list filtered by status asks the same answer, and a merged review keeps the approvals it merged on', async () => {
    const r = await underReview();
    await r.decide(r.maya, 'rejected');
    expect(await r.listed('rejected')).toHaveLength(1);
    await r.leaves(r.maya);
    expect(await r.listed('rejected')).toHaveLength(0);
    expect(await r.listed('open')).toHaveLength(1);

    await r.decide(r.ben, 'approved');
    await r.lands('the review');
    await r.leaves(r.ben);
    expect(await r.listed('merged')).toMatchObject([{ status: 'merged', approval_count: 1 }]);
  });
});
