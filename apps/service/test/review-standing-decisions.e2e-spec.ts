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
import { listenOnLoopback } from './support/listen';
import { insertPersonalOrgs } from './support/personal-org';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const ir = (step: string, breaks = false): Record<string, unknown> => ({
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
    ...(breaks
      ? [
          {
            id: 'check',
            name: 'Check',
            node_type: 'orchestr:code',
            type_version: 1,
            parameters: { language: 'js', code: "throw new Error('boom');" },
            position: { x: 300, y: 0 },
            metadata: {},
          },
        ]
      : []),
  ],
  edges: breaks
    ? [
        {
          id: 'e1',
          source_node_id: 'trigger',
          source_port: 0,
          target_node_id: 'check',
          target_port: 0,
          port_type: 'main',
        },
      ]
    : [],
  settings: { execution_order: 'v1', extra: {} },
  metadata: { engine: 'orchestr' },
});

interface Person {
  id: string;
  name: string;
  session: string;
}

type Decision = 'approved' | 'rejected' | 'commented';

const DOORS = ['the review', 'Merge into main'] as const;
type Door = (typeof DOORS)[number];

const SECRET_KEY = 'an-e2e-secret-key-for-standing-decisions-sessions';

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
    return { id, name, session: await sessionFor(db, id, SECRET_KEY) };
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
      r.set('Authorization', `Bearer ${who.session}`).set('X-Org-Id', orgId);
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

    const headOf = async (branch: string): Promise<string> =>
      (await as(author, http().get(`${wf}/branches/${branch}/head`)).expect(200)).body.head.version_id;
    const commit = async (step: string, breaks = false): Promise<void> => {
      await as(author, http().post(`${wf}/commit`))
        .send({ workflow_ir: ir(step, breaks), branch: 'lane', base_version_id: await headOf('lane') })
        .expect(201);
    };
    await commit('first try');
    const opened = await as(author, http().post(`${wf}/reviews`))
      .send({ source_branch: 'lane', target_branch: 'main', title: 'Lane' })
      .expect(201);
    let review = `${wf}/reviews/${opened.body.id as string}`;
    const openAnother = (): request.Test =>
      as(author, http().post(`${wf}/reviews`)).send({
        source_branch: 'lane',
        target_branch: 'main',
        title: 'Again',
      });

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
      openAnother,
      headOf,
      /** Opens a review into main of a new branch made from lane's own head, and answers its id. */
      openFromTwin: async (): Promise<string> => {
        await as(author, http().post(`${wf}/branches`))
          .send({ name: 'twin', from_version_id: await headOf('lane') })
          .expect(201);
        const twin = await as(author, http().post(`${wf}/reviews`))
          .send({ source_branch: 'twin', target_branch: 'main', title: 'Twin' })
          .expect(201);
        return twin.body.id;
      },
      testVerdict: async (reviewId: string): Promise<string> =>
        (
          await as(author, http().post(`${wf}/reviews/${reviewId}/test`))
            .send({})
            .expect(201)
        ).body.verdict,
      /** Closes the review and opens another of the same branches, which every later step is on. */
      startOver: async (): Promise<void> => {
        await as(author, http().post(`${review}/close`))
          .send({})
          .expect(201);
        review = `${wf}/reviews/${(await openAnother().expect(201)).body.id as string}`;
      },
      /** A second live review of the same branches, which only an earlier release could have opened. */
      fromEarlierRelease: async (): Promise<string> => {
        const id = randomUUID();
        await db.query(
          `INSERT INTO workflow_reviews
             (id, workflow_id, source_branch_id, target_branch_id, title, status, author_id, created_at, updated_at)
           SELECT $1, workflow_id, source_branch_id, target_branch_id, 'Earlier', 'open', author_id, now(), now()
             FROM workflow_reviews WHERE id = $2`,
          [id, opened.body.id],
        );
        return id;
      },
      close: async (reviewId: string): Promise<void> => {
        await as(author, http().post(`${wf}/reviews/${reviewId}/close`))
          .send({})
          .expect(201);
      },
      protectMain: async (isProtected: boolean): Promise<void> => {
        await as(owner, http().patch(`${wf}/branches/main/protection`))
          .send({ is_protected: isProtected })
          .expect(200);
      },
      /** Records a decision and answers what it leaves the review as. */
      decide: async (who: Person, decision: Decision, reviewId?: string): Promise<string> =>
        (
          await as(who, http().post(`${reviewId ? `${wf}/reviews/${reviewId}` : review}/approve`))
            .send({ decision })
            .expect(201)
        ).body.review_status,
      detail: async (who: Person = owner): Promise<Record<string, unknown>> =>
        (await as(who, http().get(review)).expect(200)).body,
      /** Each decision with who made it and why it no longer counts, oldest first. */
      lapses: async (): Promise<string[]> => {
        const { approvals } = (await as(owner, http().get(review)).expect(200)).body as {
          approvals: Array<{ reviewer_name: string; decision: string; lapsed: string | null }>;
        };
        return approvals.map((a) => `${a.reviewer_name} ${a.decision}: ${a.lapsed ?? 'counts'}`);
      },
      listed: async (status?: string): Promise<Array<Record<string, unknown>>> =>
        (await as(owner, http().get(`${wf}/reviews${status ? `?status=${status}` : ''}`)).expect(200)).body
          .reviews,
      /** Gives a member the read-only seat, which no route here hands out. */
      becomesViewer: async (who: Person): Promise<void> => {
        await db.query(`UPDATE org_members SET role = 'viewer' WHERE org_id = $1 AND user_id = $2`, [
          orgId,
          who.id,
        ]);
      },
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

  const HELD_BY_MAYA =
    "The review of 'lane' into 'main' is still under way: Maya asked for changes. Fix 'lane' and have them approve it";

  it.each<[string, Array<['maya' | 'ben' | 'author', Decision]>, string]>([
    ['open', [], "The review of 'lane' into 'main' is already open. Use that one"],
    [
      'approved',
      [['ben', 'approved']],
      "The review of 'lane' into 'main' is already approved. Merge that one",
    ],
    ['held by a reviewer', [['maya', 'rejected']], HELD_BY_MAYA],
    [
      'held by a reviewer another approved over',
      [
        ['maya', 'rejected'],
        ['ben', 'approved'],
      ],
      HELD_BY_MAYA,
    ],
    [
      'held by a reviewer and its author',
      [
        ['author', 'rejected'],
        ['maya', 'rejected'],
      ],
      HELD_BY_MAYA,
    ],
    [
      'held by two reviewers',
      [
        ['maya', 'rejected'],
        ['ben', 'rejected'],
      ],
      "The review of 'lane' into 'main' is still under way: Maya and Ben asked for changes. Fix 'lane' and have each of them approve it",
    ],
    [
      'held by its author',
      [['author', 'rejected']],
      "The review of 'lane' into 'main' is still under way: Ana asked for changes on their own review. Fix 'lane' and get it approved",
    ],
  ])(
    'a second review of the same branches is refused while the first is %s, saying the way on',
    async (_, decisions, wayOn) => {
      const r = await underReview();
      for (const [who, decision] of decisions) await r.decide(r[who], decision);
      expect((await r.openAnother().expect(409)).body).toMatchObject({
        code: 'review_already_open',
        review_id: r.reviewId,
        detail: `${wayOn}, or close it to start over.`,
      });
      expect(await r.listed()).toHaveLength(1);
    },
  );

  it('a review open again because its reviewer left still refuses a second one', async () => {
    const r = await underReview();
    await r.decide(r.maya, 'rejected');
    await r.leaves(r.maya);
    expect((await r.openAnother().expect(409)).body).toMatchObject({
      code: 'review_already_open',
      review_id: r.reviewId,
    });
  });

  it('a held review can be closed to start over, and the new one needs its own approval at both doors', async () => {
    const r = await underReview();
    await r.decide(r.maya, 'rejected');
    await r.startOver();
    expect((await r.listed()).map((review) => review.status).sort()).toEqual(['closed', 'open']);
    await r.refusedAtBothDoors();
    await r.decide(r.ben, 'approved');
    await r.lands('the review');
  });

  it('a merged review does not refuse the next one of the same branches', async () => {
    const r = await underReview();
    await r.decide(r.maya, 'approved');
    await r.lands('the review');
    await r.commit('the next change');
    await r.openAnother().expect(201);
    expect((await r.listed()).map((review) => review.status).sort()).toEqual(['merged', 'open']);
  });

  it.each(DOORS)(
    'of two reviews an earlier release left under way, one asking for changes refuses the approved other at %s, and clearing it lands both',
    async (door) => {
      const r = await underReview();
      const earlier = await r.fromEarlierRelease();
      await r.decide(r.ben, 'approved');
      expect(await r.decide(r.maya, 'rejected', earlier)).toBe('rejected');
      const main = await r.headOf('main');

      for (const refusing of DOORS) {
        expect((await r.merge(refusing).expect(409)).body).toMatchObject({
          code: 'changes_requested',
          review_id: earlier,
          detail:
            "Branch 'main' is protected — another review of these branches, \"Earlier\", is still under way: Maya asked for changes. Fix 'lane' and have them approve it, or close that review.",
        });
      }
      expect(await r.headOf('main')).toBe(main);
      expect((await r.listed()).map((review) => review.status).sort()).toEqual(['approved', 'rejected']);

      expect(await r.decide(r.maya, 'approved', earlier)).toBe('approved');
      await r.lands(door);
      expect((await r.listed()).map((review) => review.status)).toEqual(['merged', 'merged']);
      const { rows } = await db.query<{ subject_id: string; via: string | null }>(
        `SELECT subject_id, payload->>'via' AS via FROM domain_events
          WHERE type = 'review.merged' AND subject_id = ANY($1::text[])`,
        [[r.reviewId, earlier]],
      );
      const via = new Map(rows.map((e) => [e.subject_id, e.via]));
      expect(rows).toHaveLength(2);
      expect([via.get(r.reviewId), via.get(earlier)]).toEqual(
        door === 'the review' ? [null, 'other_review'] : ['branch_merge', 'branch_merge'],
      );
    },
  );

  it('closing the review that asks for changes lets the approved other merge', async () => {
    const r = await underReview();
    const earlier = await r.fromEarlierRelease();
    await r.decide(r.ben, 'approved');
    await r.decide(r.maya, 'rejected', earlier);
    await r.close(earlier);
    await r.lands('the review');
    expect((await r.listed()).map((review) => review.status).sort()).toEqual(['closed', 'merged']);
  });

  it('of two reviews under way, the one asking for changes is the one a third is refused for', async () => {
    const r = await underReview();
    const earlier = await r.fromEarlierRelease();
    await r.decide(r.ben, 'approved');
    await r.decide(r.maya, 'rejected', earlier);
    expect((await r.openAnother().expect(409)).body).toMatchObject({
      review_id: earlier,
      detail: expect.stringContaining(HELD_BY_MAYA),
    });
    await r.decide(r.maya, 'approved', earlier);
    await r.decide(r.ben, 'rejected');
    expect((await r.openAnother().expect(409)).body).toMatchObject({ review_id: r.reviewId });
  });

  it('a second review is refused for one whose approval no longer covers the branch, saying it needs a new one', async () => {
    const r = await underReview();
    await r.decide(r.ben, 'approved');
    await r.commit('one more change');
    const refusal = async (): Promise<string> => (await r.openAnother().expect(409)).body.detail;
    expect(await refusal()).toContain(
      "The review of 'lane' into 'main' was approved for an earlier version of 'lane'. Get it approved again and merge that one, or close it to start over.",
    );
    await r.protectMain(false);
    expect(await refusal()).toContain('is already approved. Merge that one, or close it');

    await r.protectMain(true);
    await db.query('UPDATE review_approvals SET source_version_id = NULL WHERE review_id = $1', [r.reviewId]);
    expect(await refusal()).toContain(
      'was approved before an approval covered one exact version. Get it approved again and merge that one, or close it',
    );
    await r.decide(r.ben, 'approved');
    expect(await refusal()).toContain('is already approved. Merge that one, or close it');
  });

  it.each(DOORS)(
    "a request for changes stops standing once its reviewer may no longer decide a review, as they couldn't clear it, at %s",
    async (door) => {
      const r = await underReview();
      await r.decide(r.maya, 'rejected');
      await r.becomesViewer(r.maya);
      expect(await r.detail()).toMatchObject({ status: 'open', changes_requested_by: [] });
      await r.refusedAtBothDoors();
      expect(await r.decide(r.ben, 'approved')).toBe('approved');
      await r.lands(door);
    },
  );

  it('an approval stops standing once its reviewer may no longer decide a review, at both doors', async () => {
    const r = await underReview();
    await r.decide(r.maya, 'approved');
    await r.becomesViewer(r.maya);
    expect(await r.detail()).toMatchObject({ status: 'open', approval_current: false, approval_count: 0 });
    await r.refusedAtBothDoors();
  });

  it('tells the person who asked for changes that it was them, and nobody else', async () => {
    const r = await underReview();
    await r.decide(r.maya, 'rejected');
    for (const [who, isYou] of [
      [r.maya, true],
      [r.author, false],
      [r.owner, false],
    ] as const) {
      expect(await r.detail(who)).toMatchObject({
        changes_requested_by: [{ reviewer_name: 'Maya', is_you: isYou }],
      });
    }
  });

  it('says of each decision why it no longer counts: the branch moved, a later one, or its person left', async () => {
    const r = await underReview();
    await r.decide(r.maya, 'approved');
    await r.decide(r.ben, 'commented');
    expect(await r.lapses()).toEqual(['Maya approved: counts', 'Ben commented: counts']);

    await r.commit('second try');
    expect(await r.lapses()).toEqual(['Maya approved: moved', 'Ben commented: counts']);

    await r.decide(r.ben, 'rejected');
    await r.decide(r.ben, 'approved');
    expect(await r.lapses()).toEqual([
      'Maya approved: moved',
      'Ben commented: counts',
      'Ben rejected: replaced',
      'Ben approved: counts',
    ]);

    await r.leaves(r.maya);
    await r.becomesViewer(r.ben);
    expect(await r.lapses()).toEqual([
      'Maya approved: left',
      'Ben commented: counts',
      'Ben rejected: left',
      'Ben approved: left',
    ]);
  });

  it("an author's own request for changes reads as replaced once someone else approves", async () => {
    const r = await underReview();
    await r.decide(r.author, 'rejected');
    await r.decide(r.maya, 'approved');
    expect(await r.lapses()).toEqual(['Ana rejected: replaced', 'Maya approved: counts']);
  });

  it('an approval of an earlier version still counts where main is not protected, and on a review already merged', async () => {
    const r = await underReview();
    await r.decide(r.maya, 'approved');
    await r.commit('second try');
    await r.protectMain(false);
    expect(await r.lapses()).toEqual(['Maya approved: counts']);
    expect(await r.listed()).toMatchObject([{ target_protected: false, approval_current: false }]);

    await r.lands('the review');
    await r.protectMain(true);
    expect(await r.lapses()).toEqual(['Maya approved: counts']);
  });

  it('a list says, like the review itself, whether the approval covers what the branch holds now', async () => {
    const r = await underReview();
    await r.decide(r.maya, 'approved');
    expect(await r.listed()).toMatchObject([{ target_protected: true, approval_current: true }]);
    await r.commit('second try');
    expect(await r.listed()).toMatchObject([
      { status: 'approved', target_protected: true, approval_current: false, approval_stale_reason: 'moved' },
    ]);
  });

  it('the author may approve their own review once nobody else in the workspace could', async () => {
    const r = await underReview();
    for (const teammate of [r.maya, r.ben]) await r.becomesViewer(teammate);
    const own = (): Promise<string> => r.decide(r.author, 'approved');
    await expect(own()).rejects.toThrow('409');
    await r.becomesViewer(r.owner);
    expect(await own()).toBe('approved');
    await r.lands('the review');
  });

  it("a failing test run from the review of a second branch at lane's head refuses lane at both doors", async () => {
    const r = await underReview();
    await r.commit('breaks when run', true);
    await r.decide(r.maya, 'approved');
    const twinId = await r.openFromTwin();
    expect(await r.headOf('twin')).toBe(await r.headOf('lane'));
    expect(await r.testVerdict(twinId)).toBe('red');
    for (const door of DOORS) {
      expect((await r.merge(door).expect(400)).body).toMatchObject({
        code: 'merge_test_failing',
        review_id: twinId,
      });
    }
    expect(await r.detail()).toMatchObject({
      status: 'approved',
      merge_blocked_by_test: { review_id: twinId, title: 'Twin', source_branch: 'twin' },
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
