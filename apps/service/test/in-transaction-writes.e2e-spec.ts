import { randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage } from '@nestjs/throttler';
import { Client } from 'pg';
import request from 'supertest';
import { DataSource, type EntityManager } from 'typeorm';

import { AppModule } from '../src/app.module';
import type { Principal } from '../src/auth/principal';
import { configureApp } from '../src/bootstrap';
import type { AuthoringFacts } from '../src/compose/author-validation';
import { DomainError } from '../src/common/domain-error';
import { ComposeCatalogService } from '../src/compose/compose-catalog.service';
import { UserEntity } from '../src/database/entities/user.entity';
import { OrgManagementService } from '../src/orgs/org-management.service';
import { ReviewsService } from '../src/reviews/reviews.service';
import { TriggerSignalsService } from '../src/triggers/trigger-signals.service';
import { BranchService } from '../src/workflows/branch.service';
import { EXAMPLE_SOURCE, type WorkflowSource } from '../src/workflows/example-workflow';
import { VersionsWriteService } from '../src/workflows/versions-write.service';
import { WorkflowLifecycleService } from '../src/workflows/workflow-lifecycle.service';
import { lockWorkflowForWrite } from '../src/workflows/workflow-row-lock';
import { sessionFor } from './support/accounts';
import { listenOnLoopback } from './support/listen';
import { deferred, lockProbes } from './support/lock-probes';
import { insertPersonalOrgs } from './support/personal-org';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const doc = (name: string, separator = ''): Record<string, unknown> => ({
  version: '1',
  name,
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
      parameters: { texts: ['a', 'b'], separator },
      position: { x: 300, y: 0 },
      metadata: {},
    },
  ],
  edges: [
    {
      id: 'e1',
      source_node_id: 'trigger',
      source_port: 0,
      target_node_id: 'announce',
      target_port: 0,
      port_type: 'main',
    },
  ],
  settings: { execution_order: 'v1', extra: {} },
  metadata: { engine: 'orchestr' },
});

const SECRET_KEY = 'an-e2e-secret-key-for-in-transaction-writes-sessions';

/** Create live, branch, commit and open a review inside one transaction of the caller's: whole or not at all, and never in a deadlock (constitution rows 11 and 20). */
describe('workflow writes inside a caller’s transaction (e2e, isolated DB)', () => {
  let app: INestApplication;
  let db: Client;
  const owner = randomUUID();
  const member = randomUUID();
  const sessions = new Map<string, string>();

  const http = (): ReturnType<typeof request> => request(app.getHttpServer());
  const as = (org: string, r: request.Test, who = owner): request.Test =>
    r.set('Authorization', `Bearer ${sessions.get(who)!}`).set('X-Org-Id', org);
  const statusOf = (r: request.Test): Promise<number> => r.then((res) => res.status);
  const { gateEmits, lockWaiters, deadlocks, deadlocksSince } = lockProbes(
    () => app,
    () => db,
  );

  const team = async (name: string): Promise<string> => {
    const org = (await app.get(OrgManagementService).createOrg(owner, name)).id;
    await db.query(
      `INSERT INTO org_members (id, org_id, user_id, role, created_at) VALUES (gen_random_uuid(), $1, $2, 'member', now())`,
      [org, member],
    );
    return org;
  };
  const principalIn = async (org: string, who = owner): Promise<Principal> => ({
    kind: 'user',
    user: await app.get(DataSource).manager.findOneByOrFail(UserEntity, { id: who }),
    activeOrgId: org,
    activeOrgRole: who === owner ? 'owner' : 'member',
    signedInAt: null,
    sessionId: null,
  });
  const deploy = async (org: string, name: string): Promise<string> =>
    (
      await as(org, http().post('/api/deploy'))
        .send({ workflow_json: doc(name) })
        .expect(201)
    ).body.workflow_id;
  const inTransaction = <T>(work: (em: EntityManager) => Promise<T>): Promise<T> =>
    app.get(DataSource).transaction(work);

  /** The author gate's facts for these documents, read before any transaction opens, as every caller owes. */
  const factsIn = (org: string, who = owner): Promise<AuthoringFacts> =>
    app.get(ComposeCatalogService).authoringFacts(doc('any'), { orgId: org, userId: who });

  /** Branches `change` off main's head or `from`, commits to it and opens its review, on a workflow row the caller holds. */
  const proposeIn = async (
    em: EntityManager,
    {
      wfId,
      facts,
      principal,
      from,
    }: { wfId: string; facts: AuthoringFacts; principal: Principal; from: string | null },
  ) => {
    await app.get(BranchService).createBranchIn(em, wfId, 'change', from, principal);
    await app.get(VersionsWriteService).commitIn(
      em,
      {
        workflowId: wfId,
        workflowIr: doc('changed', ' '),
        branchName: 'change',
        commitMessage: 'The change',
        principal,
      },
      facts,
    );
    return app.get(ReviewsService).createReviewIn(em, wfId, 'change', 'main', 'The change', principal, null);
  };

  /** All four in one transaction: a live workflow, a branch, a commit on it and its review; `last` runs before it commits. */
  const createAll = async (
    org: string,
    opts: { source?: WorkflowSource; last?: () => Promise<void> } = {},
  ) => {
    const [facts, principal] = [await factsIn(org), await principalIn(org)];
    return inTransaction(async (em) => {
      const input = { principal, irDoc: doc('all four'), source: opts.source };
      const created = (await app.get(WorkflowLifecycleService).deployLiveIn(em, input, facts))!;
      const from = created.version.id;
      const review = await proposeIn(em, { wfId: created.workflow.id, facts, principal, from });
      await opts.last?.();
      return { wfId: created.workflow.id, reviewId: review.id };
    });
  };

  const left = async (org: string): Promise<{ workflows: number; events: number }> =>
    (
      await db.query<{ workflows: number; events: number }>(
        `SELECT (SELECT count(*)::int FROM workflows WHERE org_id = $1) AS workflows,
                (SELECT count(*)::int FROM domain_events WHERE org_id = $1 AND type NOT LIKE 'org.%') AS events`,
        [org],
      )
    ).rows[0]!;

  /** Each event of the workspace's workflows, in order, with whether it is marked as the example's. */
  const eventsOf = async (org: string): Promise<Array<[string, boolean]>> =>
    (
      await db.query<{ type: string; example: boolean }>(
        `SELECT type, COALESCE(payload->>'example', 'false') = 'true' AS example
           FROM domain_events WHERE org_id = $1 AND type NOT LIKE 'org.%' ORDER BY created_at, id`,
        [org],
      )
    ).rows.map((row) => [row.type, row.example]);

  beforeAll(async () => {
    const e2eUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: e2eUrl });
    await db.connect();
    for (const [id, name] of [
      [owner, 'Olu'],
      [member, 'Maya'],
    ]) {
      await db.query(
        `INSERT INTO users (id, email, name, created_at, updated_at) VALUES ($1, $2, $3, now(), now())`,
        [id, `${id}@e2e.local`, name],
      );
      await insertPersonalOrgs(db, { id: randomUUID(), userId: id!, name: name! });
    }

    for (const who of [owner, member]) sessions.set(who, await sessionFor(db, who, SECRET_KEY));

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

  it('all four land together: v1 live on main, the change on its branch, the review open', async () => {
    const org = await team('All four');
    const { wfId, reviewId } = await createAll(org);

    const review = await as(org, http().get(`/api/workflows/${wfId}/reviews/${reviewId}`)).expect(200);
    expect(review.body).toMatchObject({ status: 'open', source_branch: 'change', target_branch: 'main' });
    const { rows } = await db.query(
      `SELECT b.name, v.version_number AS head, b.is_default AS "isDefault", v.id = w.active_version_id AS live,
              EXISTS (SELECT 1 FROM workflow_env_pointers p WHERE p.workflow_id = w.id AND p.version_id = v.id) AS pointed
         FROM workflow_branches b JOIN workflows w ON w.id = b.workflow_id
         JOIN workflow_versions v ON v.id = b.head_version_id
        WHERE b.workflow_id = $1 ORDER BY b.name`,
      [wfId],
    );
    expect(rows).toEqual([
      { name: 'change', head: 1, isDefault: false, live: false, pointed: false },
      { name: 'main', head: 1, isDefault: true, live: true, pointed: true },
    ]);
  });

  it('nothing is left, no event and no trigger started, when the transaction fails after all four', async () => {
    const org = await team('All or nothing');
    const started = jest.spyOn(app.get(TriggerSignalsService), 'reconcileNow');
    try {
      await expect(
        createAll(org, { last: () => Promise.reject(new Error('the caller failed')) }),
      ).rejects.toThrow('the caller failed');
      expect(started).not.toHaveBeenCalled();
    } finally {
      started.mockRestore();
    }
    expect(await left(org)).toEqual({ workflows: 0, events: 0 });
  });

  it('a live create over the API starts its triggers only once the workflow has committed', async () => {
    const org = await team('Triggers after');
    const signals = app.get(TriggerSignalsService);
    const reconcile = signals.reconcileNow.bind(signals);
    const seen: number[] = [];
    const started = jest.spyOn(signals, 'reconcileNow').mockImplementation(async (wfId) => {
      seen.push((await db.query(`SELECT 1 FROM workflows WHERE id = $1`, [wfId])).rows.length);
      return reconcile(wfId);
    });
    try {
      const res = await as(org, http().post('/api/deploy'))
        .send({ workflow_json: doc('live') })
        .expect(201);
      expect(res.body).toMatchObject({ is_live: true, activated: true, version_number: 1, name: 'live' });
    } finally {
      started.mockRestore();
    }
    expect(seen).toEqual([1]);
  });

  it('someone who may not change what runs gets no live workflow, and over the API a draft', async () => {
    const org = await team('No right to go live');
    const irDoc = doc('not live');
    const [facts, principal] = [await factsIn(org, member), await principalIn(org, member)];
    const created = await inTransaction((em) =>
      app.get(WorkflowLifecycleService).deployLiveIn(em, { principal, irDoc }, facts),
    );
    expect(created).toBeNull();
    expect(await left(org)).toEqual({ workflows: 0, events: 0 });

    const res = await as(org, http().post('/api/deploy'), member).send({ workflow_json: irDoc }).expect(201);
    expect(res.body).toMatchObject({ is_live: false, activated: false, version_number: 1 });
  });

  it.each<[string, WorkflowSource | undefined, boolean]>([
    [
      'the example’s created, branch, commit, review and merge events are marked, and a later publish isn’t',
      EXAMPLE_SOURCE,
      true,
    ],
    ['no event of any other workflow is marked', undefined, false],
  ])('%s', async (_, source, marked) => {
    const org = await team('Marked events');
    const { wfId, reviewId } = await createAll(org, { source });
    const review = `/api/workflows/${wfId}/reviews/${reviewId}`;
    await as(org, http().post(`${review}/approve`), member)
      .send({ decision: 'rejected' })
      .expect(201);
    await as(org, http().post(`${review}/approve`), member)
      .send({ decision: 'approved' })
      .expect(201);
    await as(org, http().post(`${review}/merge`))
      .send({})
      .expect(201);
    await as(org, http().post(`/api/workflows/${wfId}/commit`))
      .send({
        workflow_ir: doc('again', '-'),
        branch: 'change',
        base_version_id: (
          await as(org, http().get(`/api/workflows/${wfId}/branches/change/head`)).expect(200)
        ).body.head.version_id,
      })
      .expect(201);
    const reopen = (): request.Test =>
      as(org, http().post(`/api/workflows/${wfId}/reviews`)).send({
        source_branch: 'change',
        target_branch: 'main',
        title: 'Again',
      });
    const second = await reopen().expect(201);
    await as(org, http().post(`/api/workflows/${wfId}/reviews/${second.body.id}/close`))
      .send({})
      .expect(201);
    await reopen().expect(201);
    await as(org, http().post(`/api/workflows/${wfId}/branches/change/merge`))
      .send({ target_branch: 'main' })
      .expect(201);
    await as(org, http().post(`/api/workflows/${wfId}/publish`))
      .send({})
      .expect(201);

    const events = await eventsOf(org);
    const markable = /^(workflow\.(created|committed|merged)|branch\.created|review\..*)$/;
    expect(events.map(([type]) => type)).toEqual(
      expect.arrayContaining([
        'workflow.created',
        'branch.created',
        'workflow.committed',
        'review.created',
        'review.rejected',
        'review.approved',
        'review.closed',
        'review.merged',
        'workflow.merged',
        'workflow.published',
      ]),
    );
    expect(events.filter(([type]) => type === 'review.merged')).toHaveLength(2);
    expect(events).toEqual(events.map(([type]) => [type, marked && markable.test(type)]));
  });

  it('while all four are held, a commit, a merge and a delete beside them in the workspace go ahead, and a delete of the workspace waits, then is refused', async () => {
    const org = await team('Beside others');
    const [committed, merged, deleted] = [
      await deploy(org, 'c'),
      await deploy(org, 'm'),
      await deploy(org, 'd'),
    ];
    const heads = async (wfId: string): Promise<string> =>
      (await as(org, http().get(`/api/workflows/${wfId}/branches/main/head`)).expect(200)).body.head
        .version_id;
    await as(org, http().post(`/api/workflows/${merged}/branches`))
      .send({ name: 'side' })
      .expect(201);
    const commit = (wfId: string, branch: string, base: string): request.Test =>
      as(org, http().post(`/api/workflows/${wfId}/commit`)).send({
        workflow_ir: doc('beside', '+'),
        branch,
        base_version_id: base,
      });
    await commit(merged, 'side', await heads(merged)).expect(201);

    const base = await heads(committed);
    const before = await deadlocks();
    const done = deferred();
    const release = deferred();
    const creating = createAll(org, {
      last: () => {
        done.resolve();
        return release.promise;
      },
    });
    try {
      await done.promise;
      await commit(committed, 'main', base).expect(201);
      await as(org, http().post(`/api/workflows/${merged}/branches/side/merge`))
        .send({})
        .expect(201);
      await as(org, http().delete(`/api/workflows/${deleted}`)).expect(200);
      const deleting = statusOf(as(org, http().delete(`/api/orgs/${org}`)));
      await lockWaiters(1);
      release.resolve();
      const { wfId } = await creating;
      expect(await deleting).toBe(409);
      await as(org, http().get(`/api/workflows/${wfId}`)).expect(200);
    } finally {
      release.resolve();
    }
    expect(await deadlocksSince(before)).toBe(0);
  });

  it('all four started while the workspace is being deleted wait for it, then answer 404 and leave nothing', async () => {
    const org = await team('Workspace going');
    const deleted = gateEmits('org.deleted', 'after');
    const before = await deadlocks();
    try {
      const deleting = statusOf(as(org, http().delete(`/api/orgs/${org}`)));
      await deleted.arrived(0);
      const creating = createAll(org).then(
        () => 'created',
        (err: DomainError) => [err.status, err.message],
      );
      await lockWaiters(1);
      deleted.release(0);
      expect(await deleting).toBe(200);
      expect(await creating).toEqual([404, 'Organization not found']);
    } finally {
      deleted.restore();
    }
    expect((await left(org)).workflows).toBe(0);
    expect(await deadlocksSince(before)).toBe(0);
  });

  describe('branch, commit and review in one transaction on a workflow others are writing', () => {
    const shared = async (name: string) => {
      const org = await team(name);
      const wfId = await deploy(org, name);
      const wf = `/api/workflows/${wfId}`;
      const { head } = (await as(org, http().get(`${wf}/branches/main/head`)).expect(200)).body;
      await as(org, http().post(`${wf}/branches`))
        .send({ name: 'side' })
        .expect(201);
      const commit = (branch: string): request.Test =>
        as(org, http().post(`${wf}/commit`)).send({
          workflow_ir: doc('theirs', '+'),
          branch,
          base_version_id: head.version_id,
        });
      await commit('side').expect(201);
      const [facts, principal] = [await factsIn(org), await principalIn(org)];
      const propose = (hold?: { done: () => void; until: Promise<void> }) =>
        inTransaction(async (em) => {
          await lockWorkflowForWrite(em, wfId);
          const review = await proposeIn(em, { wfId, facts, principal, from: null });
          hold?.done();
          await hold?.until;
          return review.id;
        }).then(
          () => 'proposed',
          (err: { message: string }) => err.message,
        );
      return {
        wfId,
        propose,
        writes: {
          'a commit to main': { event: 'workflow.committed', send: () => commit('main'), ours: 1 },
          'a merge into main': {
            event: 'workflow.merged',
            send: () => as(org, http().post(`${wf}/branches/side/merge`)).send({}),
            ours: null,
          },
          'a delete of the workflow': {
            event: 'workflow.deleted',
            send: () => as(org, http().delete(wf)),
            ours: null,
          },
        },
      };
    };
    const WRITES = [
      ['a commit to main', 201, 'proposed'],
      ['a merge into main', 201, 'proposed'],
      ['a delete of the workflow', 200, 'gone'],
    ] as const;

    it.each(WRITES)(
      '%s started while the three are held waits for them, then lands',
      async (write, status) => {
        const s = await shared('Three first');
        const done = deferred();
        const release = deferred();
        const before = await deadlocks();
        const proposing = s.propose({ done: done.resolve, until: release.promise });
        try {
          await done.promise;
          const writing = statusOf(s.writes[write].send());
          await lockWaiters(1);
          release.resolve();
          expect(await proposing).toBe('proposed');
          expect(await writing).toBe(status);
        } finally {
          release.resolve();
        }
        expect(await deadlocksSince(before)).toBe(0);
      },
    );

    it.each(WRITES)('the three started while %s is held wait for it', async (write, status, outcome) => {
      const s = await shared('Three second');
      const { event, send, ours } = s.writes[write];
      const held = gateEmits(event);
      if (ours !== null) held.release(ours);
      const before = await deadlocks();
      try {
        const writing = statusOf(send());
        await held.arrived(0);
        const proposing = s.propose();
        await lockWaiters(1);
        held.release(0);
        expect(await writing).toBe(status);
        expect(await proposing).toBe(outcome === 'gone' ? `Workflow ${s.wfId} not found` : outcome);
      } finally {
        held.restore();
      }
      expect(await deadlocksSince(before)).toBe(0);
    });
  });
});
