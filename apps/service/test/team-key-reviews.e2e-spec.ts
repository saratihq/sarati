import type { INestApplication } from '@nestjs/common';
import { Client } from 'pg';
import request from 'supertest';

import { TEAM_SCOPES } from '../src/auth/scopes';
import { insertAccount, type Account } from './support/accounts';
import { insertApiKey } from './support/api-keys';
import { bootDeletionApp } from './support/deletion-harness';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const SECRET_KEY = 'team-reviews-e2e-secret-key-long-enough';
/** A field name and a value a step made of a customer's data, and what an app said as a step failed. */
const FIELD = 'customer-4721';
const VALUE = 'balance-4722';
const APP_TEXT = 'vendor-said-4723';
const NOTE =
  "In a team workspace an assistant is told a test's verdict and which steps' output changed, not what the steps returned or why one failed.";

/** Trigger, then code steps by id, one after the other. */
const codeWf = (steps: Record<string, string>): Record<string, unknown> => {
  const ids = ['trigger', ...Object.keys(steps)];
  return {
    version: '1',
    name: 'Tested',
    description: '',
    nodes: ids.map((id) => ({
      id,
      name: `Step ${id}`,
      node_type: id === 'trigger' ? 'orchestr:trigger' : 'orchestr:code',
      type_version: 1,
      parameters: id === 'trigger' ? {} : { language: 'js', code: steps[id] },
      position: { x: 0, y: 0 },
      metadata: {},
    })),
    edges: ids.slice(1).map((id, i) => ({
      id: `e${i}`,
      source_node_id: ids[i],
      source_port: 0,
      target_node_id: id,
      target_port: 0,
      port_type: 'main',
    })),
    settings: { execution_order: 'v1', extra: {} },
    metadata: { engine: 'orchestr' },
  };
};

/** 250 fields, each named after a customer, holding `value`. */
const manyFields = (value: string): string =>
  `return Object.fromEntries(Array.from({ length: 250 }, (_, i) => ['${FIELD}-' + i, '${value}']));`;

/** What a key of a team workspace is told of the tests of a review: the verdict and the steps, never the data. */
describe('a review’s test as a team workspace’s key reads it (e2e, isolated DB)', () => {
  let app: INestApplication;
  let db: Client;
  let owner: Account;
  let team = '';
  /** One key that may only look, and one that holds everything a key can hold there. */
  let onlooker = '';
  let everything = '';

  const http = (): ReturnType<typeof request> => request(app.getHttpServer());
  const as = (bearer: string, r: request.Test, org = team): request.Test =>
    r.set('X-Org-Id', org).set('Authorization', `Bearer ${bearer}`);

  /** A workflow with `main` on its main branch, and a tested review of a branch that holds `change`. */
  const tested = async (
    main: Record<string, string>,
    change: Record<string, string>,
    bearer = owner.session,
    org = team,
  ): Promise<{ at: string; review: string; answer: Record<string, unknown> }> => {
    const id = (
      await as(bearer, http().post('/api/deploy'), org)
        .send({ workflow_json: codeWf(main) })
        .expect(201)
    ).body.workflow_id as string;
    const at = `/api/workflows/${id}`;
    await as(bearer, http().post(`${at}/branches`), org)
      .send({ name: 'change' })
      .expect(201);
    await as(bearer, http().post(`${at}/commit`), org)
      .send({ workflow_json: codeWf(change), branch: 'change' })
      .expect(201);
    const review = (
      await as(bearer, http().post(`${at}/reviews`), org)
        .send({ source_branch: 'change', title: 'Change it' })
        .expect(201)
    ).body.id as string;
    const answer = await as(bearer, http().post(`${at}/reviews/${review}/test`), org)
      .send({})
      .expect(201);
    return { at, review, answer: answer.body };
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = await createE2eDatabase(ADMIN_URL);
    process.env.PGBOSS_ENABLED = 'false';
    process.env.DBOS_ENABLED = 'false';
    process.env.MOCK_AUTH = 'false';
    process.env.LOCAL_AUTH_ENABLED = 'true';
    process.env.SECRET_KEY = SECRET_KEY;
    db = new Client({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    owner = await insertAccount(db, 'owner', SECRET_KEY);
    app = await bootDeletionApp([]);
    team = (
      await http()
        .post('/api/orgs')
        .set('Authorization', `Bearer ${owner.session}`)
        .send({ name: 'Team' })
        .expect(201)
    ).body.id as string;
    onlooker = await insertApiKey(db, owner.id, team, { scopes: ['workflow:view'] });
    everything = await insertApiKey(db, owner.id, team, { scopes: Object.keys(TEAM_SCOPES) });
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db.end();
    process.env.DATABASE_URL = ADMIN_URL;
  }, 60_000);

  it('names every step whose output changed, one after a step with more changes than a test records too, and no field or value, whatever the key holds', async () => {
    const same = "return 'same';";
    const { at, review, answer } = await tested(
      { a_many: manyFields('before'), b_same: same, c_last: "return 'before';", d_gone: same },
      { a_many: manyFields(VALUE), b_same: same, c_last: `return '${VALUE}';`, e_new: same },
    );
    const recorded = (answer.regression as { changed: { node_id: string }[] }).changed;
    expect(recorded).toHaveLength(200);
    expect(new Set(recorded.map((change) => change.node_id))).toEqual(new Set(['a_many']));
    const steps = Object.fromEntries(
      ['a_many', 'c_last', 'd_gone', 'e_new'].map((id) => [id, { name: `Step ${id}`, name_shared: false }]),
    );
    expect(answer.steps).toEqual(steps);

    for (const bearer of [onlooker, everything]) {
      const read = await as(bearer, http().get(`${at}/reviews/${review}`)).expect(200);
      expect(read.body.last_test).toEqual({
        verdict: 'green',
        tested_at: answer.tested_at,
        environment_id: null,
        source_version_id: answer.source_version_id,
        target_version_id: answer.target_version_id,
        source_version: answer.source_version,
        target_version: answer.target_version,
        base: { status: 'completed' },
        head: { status: 'completed' },
        regression: { changed: ['a_many', 'c_last'], added: ['e_new'], removed: ['d_gone'] },
        steps,
        note: NOTE,
      });
      expect(read.body.last_test_current).toBe(true);
      for (const hidden of [FIELD, VALUE]) expect(read.text).not.toContain(hidden);
    }

    const whole = await as(owner.session, http().get(`${at}/reviews/${review}`)).expect(200);
    expect(whole.body.last_test).toEqual(answer);
    expect(whole.text).toContain(VALUE);
  });

  it('is told that a failing test blocks the merge, not what the failing step said', async () => {
    const { at, review, answer } = await tested(
      { work: "return 'fine';" },
      { work: `throw new Error('${APP_TEXT}');` },
    );
    expect(answer).toMatchObject({ verdict: 'red' });
    await as(owner.session, http().patch(`${at}/branches/main/protection`))
      .send({ is_protected: true })
      .expect(200);

    const whole = await as(owner.session, http().get(`${at}/reviews/${review}`)).expect(200);
    expect(whole.body.merge_blocked_by_test.error).toContain(APP_TEXT);
    expect(whole.body.last_test.head.error).toContain(APP_TEXT);

    for (const bearer of [onlooker, everything]) {
      const read = await as(bearer, http().get(`${at}/reviews/${review}`)).expect(200);
      expect(read.body.merge_blocked_by_test).toEqual({
        review_id: review,
        title: 'Change it',
        source_branch: 'change',
        target_branch: 'main',
        tested_at: answer.tested_at,
      });
      expect(read.body.last_test).toMatchObject({
        verdict: 'red',
        base: { status: 'completed' },
        head: { status: 'error' },
        regression: { changed: [], added: [], removed: [] },
      });
      expect(read.text).not.toContain(APP_TEXT);
    }
  });

  it('is told that a test an earlier release kept doesn’t say which steps changed', async () => {
    const { at, review } = await tested({ work: "return 'before';" }, { work: "return 'after';" });
    await db.query(
      `UPDATE workflow_reviews SET last_test = (last_test::jsonb - 'changed_steps')::json WHERE id = $1`,
      [review],
    );
    const read = await as(onlooker, http().get(`${at}/reviews/${review}`)).expect(200);
    expect(read.body.last_test.regression).toEqual({ changed: null, added: [], removed: [] });
  });

  it('leaves a personal workspace’s key what its person sees', async () => {
    const home = (await db.query(`SELECT id FROM organizations WHERE personal_owner_id = $1`, [owner.id]))
      .rows[0].id as string;
    const key = await insertApiKey(db, owner.id, home, { scopes: ['workflow:read'] });
    const { at, review, answer } = await tested(
      { work: "return 'before';" },
      { work: `return '${VALUE}';` },
      owner.session,
      home,
    );
    const read = await as(key, http().get(`${at}/reviews/${review}`), home).expect(200);
    expect(read.body.last_test).toEqual(answer);
    expect(read.text).toContain(VALUE);
  });
});
