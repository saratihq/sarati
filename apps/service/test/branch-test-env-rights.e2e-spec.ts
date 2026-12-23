import { createHash, randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Client } from 'pg';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { sessionFor } from './support/accounts';
import { configureApp } from '../src/bootstrap';
import { seedDefaultEnvironments } from '../src/environments/default-environments';
import { listenOnLoopback } from './support/listen';
import { insertPersonalOrgs } from './support/personal-org';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const SECRET = 'branch-test-env-rights-secret';

const SCOPE_REFUSAL =
  'This API key is missing the "workflow:deploy" scope it takes to test a branch under \'production\', the same as promoting to it — test it on Default (your connections)';

const docWith = (step: {
  id: string;
  name: string;
  node_type: string;
  parameters: Record<string, unknown>;
}): Record<string, unknown> => ({
  version: '1',
  name: 'Env rights',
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
    { ...step, type_version: 1, position: { x: 300, y: 0 }, metadata: {} },
  ],
  edges: [
    {
      id: 'e1',
      source_node_id: 'trigger',
      source_port: 0,
      target_node_id: step.id,
      target_port: 0,
      port_type: 'main',
    },
  ],
  settings: { execution_order: 'v1', extra: {} },
  metadata: { engine: 'orchestr' },
});

const codeDoc = (msg: string): Record<string, unknown> =>
  docWith({
    id: 'code',
    name: 'Compute',
    node_type: 'orchestr:code',
    parameters: { language: 'js', code: `return { msg: '${msg}' };` },
  });

/** A Gmail step with no account chosen, so under an environment it needs a Gmail slot, which no environment here has. */
const gmailDoc = (name: string): Record<string, unknown> =>
  docWith({ id: 'profile', name, node_type: 'gmail.get_profile', parameters: {} });

const ROLE_REFUSAL = (env: string): string =>
  `Only owners and admins can test a branch under '${env}' in an organization, the same as promoting to it — test it on Default (your connections)`;

const MOVE_REFUSAL = (env: string): string =>
  `Only owners and admins can move the '${env}' pointer in an organization`;

/** "Test this branch" runs unreviewed content on an environment's accounts, so under one it takes the right to promote there. */
describe('a branch test under an environment takes the right to promote there (e2e, sessions + API keys)', () => {
  let app: INestApplication;
  let db: Client;
  const owner = randomUUID();
  const member = randomUUID();
  const admin = randomUUID();
  const orgId = randomUUID();
  const personalOrgId = randomUUID();
  const keys = {
    member: 'ork_e2e_envrights_member_deploy_aaaa',
    ownerNoDeploy: 'ork_e2e_envrights_owner_nodeploy_bbb',
    owner: 'ork_e2e_envrights_owner_deploy_cccccc',
    admin: 'ork_e2e_envrights_admin_deploy_ddddd',
    personalNoDeploy: 'ork_e2e_envrights_mine_nodeploy_eeee',
    personal: 'ork_e2e_envrights_mine_deploy_ffffff',
  };
  const hash = (k: string): string => createHash('sha256').update(k, 'utf8').digest('hex');
  let asOwner = '';
  let asMember = '';
  let asAdmin = '';
  let wf = '';
  let review = '';
  let production = '';
  let staging = '';

  const http = (): ReturnType<typeof request> => request(app.getHttpServer());
  const inOrg = (r: request.Test, bearer: string): request.Test =>
    r.set('Authorization', `Bearer ${bearer}`).set('X-Org-Id', orgId);
  const testBranch = (bearer: string, environmentId?: string): request.Test =>
    inOrg(http().post(`/api/workflows/${wf}/reviews/${review}/test`), bearer).send(
      environmentId ? { environment_id: environmentId } : {},
    );
  const reviewRuns = async (id = review): Promise<Array<{ environment_id: string | null }>> =>
    (
      await db.query<{ environment_id: string | null }>(
        `SELECT environment_id FROM runtime_runs WHERE review_id = $1 AND source = 'review_test' ORDER BY started_at`,
        [id],
      )
    ).rows;

  const secretBefore = process.env.SECRET_KEY;

  beforeAll(async () => {
    const e2eUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: e2eUrl });
    await db.connect();
    await db.query(
      `INSERT INTO users (id, email, name, created_at, updated_at)
       VALUES ($1, 'envrights-owner@e2e.local', 'Owner', now(), now()),
              ($2, 'envrights-member@e2e.local', 'Member', now(), now()),
              ($3, 'envrights-admin@e2e.local', 'Admin', now(), now())`,
      [owner, member, admin],
    );
    await db.query(
      `INSERT INTO organizations (id, name, is_personal, created_at, updated_at) VALUES ($1, 'Acme', false, now(), now())`,
      [orgId],
    );
    await db.query(
      `INSERT INTO org_members (id, org_id, user_id, role, created_at)
       VALUES (gen_random_uuid(), $1, $2, 'owner', now()), (gen_random_uuid(), $1, $3, 'member', now()),
              (gen_random_uuid(), $1, $4, 'admin', now())`,
      [orgId, owner, member, admin],
    );
    await insertPersonalOrgs(db, { id: personalOrgId, userId: owner, name: 'Owner' });
    await seedDefaultEnvironments(db, orgId);
    for (const [user, org, key, scopes] of [
      [member, orgId, keys.member, ['run:execute', 'workflow:read', 'workflow:deploy']],
      [owner, orgId, keys.ownerNoDeploy, ['run:execute', 'workflow:read']],
      [owner, orgId, keys.owner, ['run:execute', 'workflow:read', 'workflow:deploy']],
      [admin, orgId, keys.admin, ['run:execute', 'workflow:read', 'workflow:deploy']],
      [owner, personalOrgId, keys.personalNoDeploy, ['run:execute', 'workflow:read']],
      [owner, personalOrgId, keys.personal, ['run:execute', 'workflow:read', 'workflow:deploy']],
    ] as const) {
      await db.query(
        `INSERT INTO api_keys (id, user_id, org_id, name, key_hash, prefix, scopes, created_at)
         VALUES (gen_random_uuid(), $1, $2, 'k', $3, $4, $5::json, now())`,
        [user, org, hash(key), key.slice(0, 12), JSON.stringify(scopes)],
      );
    }

    process.env.DATABASE_URL = e2eUrl;
    process.env.PGBOSS_ENABLED = 'false';
    process.env.THROTTLE_LIMIT = '10000';
    process.env.MOCK_AUTH = 'false';
    process.env.SECRET_KEY = SECRET;
    asOwner = await sessionFor(db, owner, SECRET);
    asMember = await sessionFor(db, member, SECRET);
    asAdmin = await sessionFor(db, admin, SECRET);

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    await app.init();
    await listenOnLoopback(app);

    wf = (
      await inOrg(http().post('/api/deploy'), asOwner)
        .send({ workflow_json: codeDoc('base') })
        .expect(201)
    ).body.workflow_id as string;
    await inOrg(http().post(`/api/workflows/${wf}/branches`), asMember)
      .send({ name: 'change' })
      .expect(201);
    await inOrg(http().post(`/api/workflows/${wf}/commit`), asMember)
      .send({ workflow_json: codeDoc('changed'), branch: 'change' })
      .expect(201);
    review = (
      await inOrg(http().post(`/api/workflows/${wf}/reviews`), asMember)
        .send({ source_branch: 'change', title: 'Change the output' })
        .expect(201)
    ).body.id as string;
    const envs = (await inOrg(http().get('/api/environments'), asMember).expect(200)).body
      .environments as Array<{ id: string; name: string }>;
    production = envs.find((e) => e.name === 'production')!.id;
    staging = envs.find((e) => e.name === 'staging')!.id;
  }, 30_000);

  afterAll(async () => {
    await app?.close();
    await db?.end();
    process.env.DATABASE_URL = ADMIN_URL;
    if (secretBefore === undefined) delete process.env.SECRET_KEY;
    else process.env.SECRET_KEY = secretBefore;
  });

  it('a writer without promote rights is refused under production and staging alike, naming each — nothing runs', async () => {
    const ran = (await reviewRuns()).length;

    for (const [id, name] of [
      [production, 'production'],
      [staging, 'staging'],
    ] as const) {
      const refused = await testBranch(asMember, id).expect(403);
      expect(refused.body).toMatchObject({ detail: ROLE_REFUSAL(name), code: 'promote_not_permitted' });
    }
    const mainHead = await inOrg(http().get(`/api/workflows/${wf}/branches/main/head`), asMember).expect(200);
    const promote = await inOrg(http().post(`/api/workflows/${wf}/promote`), asMember)
      .send({ environment: 'production', version_id: mainHead.body.head.version_id })
      .expect(403);
    expect(promote.body.code).toBe('promote_not_permitted');

    expect(await reviewRuns()).toHaveLength(ran);
  }, 30_000);

  it('the same writer tests on Default, as their own connections', async () => {
    const ran = (await reviewRuns()).length;

    const res = await testBranch(asMember).expect(201);

    expect(res.body).toMatchObject({ verdict: 'green', environment_id: null });
    expect(res.body.regression.changed).toContainEqual(
      expect.objectContaining({ node_id: 'code', path: 'msg', before: 'base', after: 'changed' }),
    );
    expect((await reviewRuns()).slice(ran)).toEqual([{ environment_id: null }, { environment_id: null }]);
  }, 30_000);

  it('an owner, who may promote there, tests under production', async () => {
    const ran = (await reviewRuns()).length;

    const res = await testBranch(asOwner, production).expect(201);

    expect(res.body).toMatchObject({ verdict: 'green', environment_id: production });
    expect((await reviewRuns()).slice(ran)).toEqual([
      { environment_id: production },
      { environment_id: production },
    ]);
  }, 30_000);

  it.each([
    ['member', (): string => keys.member],
    ["owner's without workflow:deploy", (): string => keys.ownerNoDeploy],
    ["owner's with it", (): string => keys.owner],
    ["admin's with it", (): string => keys.admin],
  ])(
    'a key of the workspace, the %s, is refused a branch test, a promote, a publish and a restore as closed to it, under an environment or on Default — nothing runs or moves',
    async (_, key) => {
      const ran = (await reviewRuns()).length;
      const pointers = (): Promise<unknown[]> =>
        db
          .query(
            `SELECT environment, version_id FROM workflow_env_pointers WHERE workflow_id = $1 ORDER BY 1`,
            [wf],
          )
          .then(({ rows }) => rows as unknown[]);
      const live = await pointers();
      const mainHead = await inOrg(http().get(`/api/workflows/${wf}/branches/main/head`), asOwner).expect(
        200,
      );

      for (const asked of [
        testBranch(key(), production),
        testBranch(key()),
        inOrg(http().post(`/api/workflows/${wf}/promote`), key()).send({
          environment: 'staging',
          version_id: mainHead.body.head.version_id as string,
        }),
        inOrg(http().post(`/api/workflows/${wf}/publish`), key()).send({}),
        inOrg(http().post(`/api/workflows/${wf}/restore`), key()).send({ version_number: 1 }),
      ]) {
        expect((await asked.expect(403)).body.code).toBe('closed_to_team_keys');
      }
      expect(await reviewRuns()).toHaveLength(ran);
      expect(await pointers()).toEqual(live);
    },
    30_000,
  );

  it('an admin, who may promote there, tests under production', async () => {
    const ran = (await reviewRuns()).length;

    const res = await testBranch(asAdmin, production).expect(201);

    expect(res.body).toMatchObject({ verdict: 'green', environment_id: production });
    expect((await reviewRuns()).slice(ran)).toEqual([
      { environment_id: production },
      { environment_id: production },
    ]);
  }, 30_000);

  describe("where the environment's slots would refuse the content too", () => {
    let slotWf = '';
    let slotReview = '';
    let v1 = '';
    const door = {
      promote: (bearer: string, environment: string): request.Test =>
        inOrg(http().post(`/api/workflows/${slotWf}/promote`), bearer).send({ environment, version_id: v1 }),
      publish: (bearer: string): request.Test =>
        inOrg(http().post(`/api/workflows/${slotWf}/publish`), bearer).send({}),
      restore: (bearer: string): request.Test =>
        inOrg(http().post(`/api/workflows/${slotWf}/restore`), bearer).send({ version_number: 1 }),
      test: (bearer: string, environmentId: string, shown?: string): request.Test =>
        inOrg(http().post(`/api/workflows/${slotWf}/reviews/${slotReview}/test`), bearer).send({
          environment_id: environmentId,
          source_version_id: shown,
        }),
    };
    const pointers = async (): Promise<Array<{ environment: string; version_id: string }>> =>
      (
        await db.query<{ environment: string; version_id: string }>(
          `SELECT environment, version_id FROM workflow_env_pointers WHERE workflow_id = $1 ORDER BY environment`,
          [slotWf],
        )
      ).rows;

    beforeAll(async () => {
      slotWf = (
        await inOrg(http().post('/api/deploy'), asOwner)
          .send({ workflow_json: gmailDoc('Profile') })
          .expect(201)
      ).body.workflow_id as string;
      v1 = (await inOrg(http().get(`/api/workflows/${slotWf}/branches/main/head`), asOwner).expect(200)).body
        .head.version_id as string;
      await inOrg(http().post(`/api/workflows/${slotWf}/branches`), asMember)
        .send({ name: 'change' })
        .expect(201);
      await inOrg(http().post(`/api/workflows/${slotWf}/commit`), asMember)
        .send({ workflow_json: gmailDoc('Profile, renamed'), branch: 'change' })
        .expect(201);
      slotReview = (
        await inOrg(http().post(`/api/workflows/${slotWf}/reviews`), asMember)
          .send({ source_branch: 'change', title: 'Rename the step' })
          .expect(201)
      ).body.id as string;
    }, 30_000);

    it('an owner, who holds the right, is refused by the slots on every door, so the slot check is in play', async () => {
      const slotRefusal = (environment: string): Record<string, unknown> => ({
        code: 'environment_slots_empty',
        environment,
        apps: ['gmail'],
      });

      expect((await door.promote(asOwner, 'staging').expect(428)).body).toMatchObject(slotRefusal('staging'));
      expect((await door.publish(asOwner).expect(428)).body).toMatchObject(slotRefusal('production'));
      expect((await door.restore(asOwner).expect(428)).body).toMatchObject(slotRefusal('production'));
      expect((await door.test(asOwner, staging).expect(428)).body).toMatchObject(slotRefusal('staging'));
    }, 30_000);

    it('a member is refused 403 before any slot refusal on every door — nothing moves or runs', async () => {
      const live = await pointers();

      for (const env of ['production', 'staging']) {
        expect((await door.promote(asMember, env).expect(403)).body).toMatchObject({
          detail: MOVE_REFUSAL(env),
          code: 'promote_not_permitted',
        });
      }
      for (const move of [door.publish, door.restore]) {
        expect((await move(asMember).expect(403)).body).toMatchObject({
          detail: MOVE_REFUSAL('production'),
          code: 'promote_not_permitted',
        });
      }
      for (const [id, name] of [
        [production, 'production'],
        [staging, 'staging'],
      ] as const) {
        expect((await door.test(asMember, id).expect(403)).body).toMatchObject({
          detail: ROLE_REFUSAL(name),
          code: 'promote_not_permitted',
        });
      }

      expect(await pointers()).toEqual(live);
      expect(await reviewRuns(slotReview)).toEqual([]);
    }, 30_000);

    it('a branch that moved is refused after the right to promote is asked and before the slots speak of steps nobody was shown', async () => {
      const shown = randomUUID();
      const code = async (bearer: string, status: number): Promise<unknown> =>
        (await door.test(bearer, production, shown).expect(status)).body.code;
      expect(await code(asOwner, 409)).toBe('review_moved');
      expect(await code(asMember, 403)).toBe('promote_not_permitted');
      for (const key of [keys.owner, keys.member]) expect(await code(key, 403)).toBe('closed_to_team_keys');
      expect(await reviewRuns(slotReview)).toEqual([]);
    }, 30_000);
  });

  describe('in a personal workspace', () => {
    let mineWf = '';
    let mineReview = '';
    let mineProduction = '';
    const mine = (r: request.Test, bearer = asOwner): request.Test =>
      r.set('Authorization', `Bearer ${bearer}`).set('X-Org-Id', personalOrgId);
    const testMine = (key: string, environmentId?: string): request.Test =>
      mine(http().post(`/api/workflows/${mineWf}/reviews/${mineReview}/test`), key).send(
        environmentId ? { environment_id: environmentId } : {},
      );

    beforeAll(async () => {
      mineWf = (
        await mine(http().post('/api/deploy'))
          .send({ workflow_json: codeDoc('base') })
          .expect(201)
      ).body.workflow_id as string;
      await mine(http().post(`/api/workflows/${mineWf}/branches`))
        .send({ name: 'change' })
        .expect(201);
      await mine(http().post(`/api/workflows/${mineWf}/commit`))
        .send({ workflow_json: codeDoc('changed'), branch: 'change' })
        .expect(201);
      mineReview = (
        await mine(http().post(`/api/workflows/${mineWf}/reviews`))
          .send({ source_branch: 'change', title: 'Change the output' })
          .expect(201)
      ).body.id as string;
      const envs = (await mine(http().get('/api/environments')).expect(200)).body.environments as Array<{
        id: string;
        name: string;
      }>;
      mineProduction = envs.find((e) => e.name === 'production')!.id;
    }, 30_000);

    it('its owner\'s key without "workflow:deploy" is refused under its production naming the scope, and runs on Default', async () => {
      const refused = await testMine(keys.personalNoDeploy, mineProduction).expect(403);
      expect(refused.body).toMatchObject({ detail: SCOPE_REFUSAL, code: 'promote_not_permitted' });
      expect(await reviewRuns(mineReview)).toEqual([]);

      const res = await testMine(keys.personalNoDeploy).expect(201);
      expect(res.body).toMatchObject({ verdict: 'green', environment_id: null });
    }, 30_000);

    it('its owner\'s key without "workflow:deploy" is refused naming the scope before any slot refusal, which the owner meets', async () => {
      const slotWf = (
        await mine(http().post('/api/deploy'))
          .send({ workflow_json: codeDoc('base') })
          .expect(201)
      ).body.workflow_id as string;
      await mine(http().post(`/api/workflows/${slotWf}/branches`))
        .send({ name: 'change' })
        .expect(201);
      await mine(http().post(`/api/workflows/${slotWf}/commit`))
        .send({ workflow_json: gmailDoc('Profile'), branch: 'change' })
        .expect(201);
      const slotReview = (
        await mine(http().post(`/api/workflows/${slotWf}/reviews`))
          .send({ source_branch: 'change', title: 'Read the profile' })
          .expect(201)
      ).body.id as string;
      const test = (bearer: string, shown?: string): request.Test =>
        mine(http().post(`/api/workflows/${slotWf}/reviews/${slotReview}/test`), bearer).send({
          environment_id: mineProduction,
          source_version_id: shown,
        });

      expect((await test(asOwner).expect(428)).body.code).toBe('environment_slots_empty');
      expect((await test(keys.personalNoDeploy).expect(403)).body).toMatchObject({
        detail: SCOPE_REFUSAL,
        code: 'promote_not_permitted',
      });
      const moved = randomUUID();
      expect((await test(keys.personal, moved).expect(409)).body.code).toBe('review_moved');
      expect((await test(keys.personalNoDeploy, moved).expect(403)).body.code).toBe('promote_not_permitted');
      expect(await reviewRuns(slotReview)).toEqual([]);
    }, 30_000);

    it('its owner\'s key holding "workflow:deploy" tests under its production', async () => {
      const ran = (await reviewRuns(mineReview)).length;

      const res = await testMine(keys.personal, mineProduction).expect(201);

      expect(res.body).toMatchObject({ verdict: 'green', environment_id: mineProduction });
      expect((await reviewRuns(mineReview)).slice(ran)).toEqual([
        { environment_id: mineProduction },
        { environment_id: mineProduction },
      ]);
    }, 30_000);

    it('its owner\'s key without "workflow:deploy" is refused a promote, a publish and a restore naming the scope, and nothing moves; one holding it does each', async () => {
      const pointers = (): Promise<unknown[]> =>
        db
          .query(
            `SELECT environment, version_id FROM workflow_env_pointers WHERE workflow_id = $1 ORDER BY 1`,
            [mineWf],
          )
          .then(({ rows }) => rows as unknown[]);
      const live = await pointers();
      const { head } = (await mine(http().get(`/api/workflows/${mineWf}/branches/main/head`)).expect(200))
        .body;
      const doors = [
        ['promote', { environment: 'staging', version_id: head.version_id }],
        ['publish', {}],
        ['restore', { version_number: 1 }],
      ] as const;
      for (const [door, body] of doors) {
        const refused = await mine(http().post(`/api/workflows/${mineWf}/${door}`), keys.personalNoDeploy)
          .send(body)
          .expect(403);
        expect(refused.body.detail).toBe('This API key is missing the "workflow:deploy" scope.');
      }
      expect(await pointers()).toEqual(live);

      for (const [door, body] of doors) {
        await mine(http().post(`/api/workflows/${mineWf}/${door}`), keys.personal)
          .send(body)
          .expect(201);
      }
      expect(await pointers()).toEqual([...live, { environment: 'staging', version_id: head.version_id }]);
    }, 30_000);

    it('anyone else in it — slipped in past the database — is asked the role there: refused under its production on a branch test and a promote, and runs on Default', async () => {
      await db.query('BEGIN');
      await db.query('SET LOCAL session_replication_role = replica');
      await db.query(
        `INSERT INTO org_members (id, org_id, user_id, role, created_at) VALUES (gen_random_uuid(), $1, $2, 'member', now())`,
        [personalOrgId, member],
      );
      await db.query('COMMIT');
      try {
        const ran = (await reviewRuns(mineReview)).length;
        const refused = await testMine(asMember, mineProduction).expect(403);
        expect(refused.body).toMatchObject({
          detail: ROLE_REFUSAL('production'),
          code: 'promote_not_permitted',
        });
        const head = await mine(http().get(`/api/workflows/${mineWf}/branches/main/head`), asMember).expect(
          200,
        );
        const promote = await mine(http().post(`/api/workflows/${mineWf}/promote`), asMember)
          .send({ environment: 'production', version_id: head.body.head.version_id })
          .expect(403);
        expect(promote.body).toMatchObject({
          detail: expect.stringContaining(MOVE_REFUSAL('production')),
          code: 'promote_not_permitted',
        });
        expect(await reviewRuns(mineReview)).toHaveLength(ran);

        const res = await testMine(asMember).expect(201);
        expect(res.body).toMatchObject({ verdict: 'green', environment_id: null });
      } finally {
        await db.query(`DELETE FROM org_members WHERE org_id = $1 AND user_id = $2`, [personalOrgId, member]);
      }
    }, 30_000);
  });

  describe("from outside the workflow's organization", () => {
    let personalProduction = '';
    const notFound = (): string => `Workflow ${wf} not found`;
    const contexts = [
      ['with no organization chosen', (r: request.Test): request.Test => r],
      [
        'with their personal workspace chosen',
        (r: request.Test): request.Test => r.set('X-Org-Id', personalOrgId),
      ],
    ] as const;
    const kept = async (): Promise<{ results: number; lastTest: unknown; runs: number }> => ({
      results: (
        await db.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM review_test_results WHERE review_id = $1`,
          [review],
        )
      ).rows[0]!.n,
      lastTest: (
        await db.query<{ last_test: unknown }>(`SELECT last_test FROM workflow_reviews WHERE id = $1`, [
          review,
        ])
      ).rows[0]!.last_test,
      runs: (await reviewRuns()).length,
    });

    beforeAll(async () => {
      const envs = (
        await http()
          .get('/api/environments')
          .set('Authorization', `Bearer ${asOwner}`)
          .set('X-Org-Id', personalOrgId)
          .expect(200)
      ).body.environments as Array<{ id: string; name: string }>;
      personalProduction = envs.find((e) => e.name === 'production')!.id;
    }, 30_000);

    it.each(contexts)(
      'an owner %s is refused a branch test as every run of the workflow is, on Default and under either production — nothing is tested or kept',
      async (_, context) => {
        const before = await kept();

        for (const environmentId of [undefined, personalProduction, production]) {
          const refused = await context(
            http()
              .post(`/api/workflows/${wf}/reviews/${review}/test`)
              .set('Authorization', `Bearer ${asOwner}`),
          )
            .send(environmentId ? { environment_id: environmentId } : {})
            .expect(404);
          expect(refused.body.detail).toBe(notFound());
        }

        expect(await kept()).toEqual(before);
      },
      30_000,
    );

    it.each(contexts)(
      "an owner %s is told the same before running, whichever environment they'd pick",
      async (_, context) => {
        for (const query of ['', `?environment_id=${personalProduction}`, `?environment_id=${production}`]) {
          const refused = await context(
            http()
              .get(`/api/workflows/${wf}/reviews/${review}/test/readiness${query}`)
              .set('Authorization', `Bearer ${asOwner}`),
          ).expect(404);
          expect(refused.body.detail).toBe(notFound());
        }
      },
      30_000,
    );

    it("in the workflow's organization the same owner's personal production is not found, to test under or before running — nothing is tested or kept", async () => {
      const before = await kept();

      const refused = await testBranch(asOwner, personalProduction).expect(404);
      expect(refused.body.detail).toBe('Environment not found');
      const unready = await inOrg(
        http().get(
          `/api/workflows/${wf}/reviews/${review}/test/readiness?environment_id=${personalProduction}`,
        ),
        asOwner,
      ).expect(404);
      expect(unready.body.detail).toBe('Environment not found');

      expect(await kept()).toEqual(before);
    }, 30_000);

    it("in the workflow's organization the same owner tests under its production, both runs kept in it", async () => {
      const ran = (await reviewRuns()).length;

      const res = await testBranch(asOwner, production).expect(201);

      expect(res.body).toMatchObject({ verdict: 'green', environment_id: production });
      const runs = await db.query<{ org_id: string; environment_id: string }>(
        `SELECT org_id, environment_id FROM runtime_runs WHERE review_id = $1 AND source = 'review_test' ORDER BY started_at OFFSET $2`,
        [review, ran],
      );
      expect(runs.rows).toEqual([
        { org_id: orgId, environment_id: production },
        { org_id: orgId, environment_id: production },
      ]);
    }, 30_000);
  });
});
