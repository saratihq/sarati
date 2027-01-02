import type { INestApplication } from '@nestjs/common';
import { Client } from 'pg';
import type request from 'supertest';

import { API_SCOPES } from '../src/auth/scopes';
import { ReviewsService } from '../src/reviews/reviews.service';
import { insertAccount, type Account } from './support/accounts';
import { insertApiKey } from './support/api-keys';
import { webhookDoc } from './support/golden-docs';
import { lockProbes, orAfter } from './support/lock-probes';
import { SSO_SECRET_KEY, bootSsoApp, from, snapshotEnv } from './support/sso-app';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

/** What the tests read of a workflow, its reviews or one review. */
interface Read extends Record<string, unknown> {
  reviews: Array<{ id: string }>;
}

/** A signed-in person's own example: whole or not at all, one per person, always in their personal workspace. */
describe('opening the example (e2e, isolated DB, sessions)', () => {
  let app: INestApplication;
  let db: Client;
  let restoreEnv: () => void;
  const { gateEmits, lockWaiters, deadlocks, deadlocksSince } = lockProbes(
    () => app,
    () => db,
  );

  const as = (who: Account, r: request.Test, org = who.personalOrg): request.Test =>
    r.set('Authorization', `Bearer ${who.session}`).set('X-Org-Id', org);
  const person = (label: string): Promise<Account> => insertAccount(db, label, SSO_SECRET_KEY);
  const ask = (who: Account, org?: string): request.Test =>
    as(who, from(app).post('/api/templates/example'), org);
  const open = async (who: Account, org?: string): Promise<string> =>
    (await ask(who, org).expect(200)).body.workflow_id as string;
  const read = async (who: Account, path: string): Promise<Read> =>
    (await as(who, from(app).get(`/api/workflows/${path}`)).expect(200)).body as Read;
  const workflowsIn = async (org: string): Promise<string[]> =>
    (
      await db.query<{ id: string }>(`SELECT id FROM workflows WHERE org_id = $1 ORDER BY created_at`, [org])
    ).rows.map((row) => row.id);

  beforeAll(async () => {
    restoreEnv = snapshotEnv();
    const databaseUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: databaseUrl });
    await db.connect();
    app = await bootSsoApp(databaseUrl, {});
  }, 30_000);

  afterAll(async () => {
    await app?.close();
    await db?.end();
    restoreEnv();
  });

  it('shows its document to look at, and makes nothing', async () => {
    const who = await person('looking');
    const { body } = await as(who, from(app).get('/api/templates/example')).expect(200);
    expect(body.workflow.name).toBe('Example: invoice in other currencies');
    expect(body.workflow_id).toBeNull();
    expect(await workflowsIn(who.personalOrg)).toEqual([]);
    await from(app).get('/api/templates/example').expect(401);
  });

  it('looked at again once it is saved, says which one is theirs', async () => {
    const who = await person('looking again');
    const id = await open(who);
    const { body } = await as(who, from(app).get('/api/templates/example')).expect(200);
    expect(body.workflow_id).toBe(id);
    expect(await workflowsIn(who.personalOrg)).toEqual([id]);
  });

  it('makes version 1 live on main and one change waiting on its branch in an open review', async () => {
    const who = await person('first');
    const id = await open(who);

    const wf = await read(who, id);
    expect(wf).toMatchObject({
      name: 'Example: invoice in other currencies',
      source: 'example',
      org_id: who.personalOrg,
      active: true,
      live_version: 1,
      latest_version: 1,
    });
    const { reviews } = await read(who, `${id}/reviews`);
    expect(reviews).toHaveLength(1);
    expect(reviews[0]).toMatchObject({
      title: 'Add Swiss francs',
      status: 'open',
      source_branch: 'add-swiss-francs',
      target_branch: 'main',
    });
    const review = await read(who, `${id}/reviews/${reviews[0]!.id}`);
    expect(review.description).toBe('Sarati made this change for the example.');
    const { workflows } = (await as(who, from(app).get('/api/workflows')).expect(200)).body;
    expect(workflows).toEqual([expect.objectContaining({ id, source: 'example' })]);
  });

  it('runs with no account, no key and no network, and shows the invoice in each currency', async () => {
    const who = await person('runs');
    const { nodes, edges } = await read(who, await open(who));
    const run = await as(who, from(app).post('/api/runs/from-ir')).send({
      workflow_ir: { name: 'Example', nodes, edges },
    });
    expect(run.body.outputs?.convert).toEqual({
      result: ['1000 EUR', '1070.70 USD', '837.43 GBP'],
      rates: 'Saved rates, 2026-12-21',
    });
    expect(run.status).toBe(201);
  });

  it('is approved and merged by the one person it is for, and opened again it is as they left it', async () => {
    const who = await person('merges');
    const id = await open(who);
    const { reviews } = await read(who, `${id}/reviews`);
    const review = `/api/workflows/${id}/reviews/${reviews[0]!.id}`;
    await as(who, from(app).post(`${review}/approve`))
      .send({ decision: 'approved' })
      .expect(201);
    await as(who, from(app).post(`${review}/merge`))
      .send({})
      .expect(201);

    expect(await open(who)).toBe(id);
    expect(await workflowsIn(who.personalOrg)).toEqual([id]);
    expect(await read(who, id)).toMatchObject({ live_version: 1, latest_version: 2 });
    expect((await read(who, `${id}/reviews`)).reviews).toMatchObject([{ status: 'merged' }]);
    const { rows } = await db.query<{ type: string; marked: boolean }>(
      `SELECT type, payload->>'example' = 'true' AS marked FROM domain_events
        WHERE org_id = $1 AND type IN ('workflow.created', 'review.created', 'review.approved', 'review.merged')`,
      [who.personalOrg],
    );
    expect(rows.map((row) => row.type).sort()).toEqual([
      'review.approved',
      'review.created',
      'review.merged',
      'workflow.created',
    ]);
    expect(rows.every((row) => row.marked)).toBe(true);
  });

  it('asked for twice at once, one is made and both get it', async () => {
    const who = await person('twice');
    const made = gateEmits('review.created', 'after');
    const before = await deadlocks();
    try {
      const first = open(who);
      await made.arrived(0);
      const second = open(who);
      await lockWaiters(1);
      made.release(0);
      made.release(1);
      const [one, other] = await Promise.all([first, second]);
      expect(other).toBe(one);
      expect(await workflowsIn(who.personalOrg)).toEqual([one]);
    } finally {
      made.restore();
    }
    expect(await deadlocksSince(before)).toBe(0);
  });

  it('one person’s is not held up by another’s being made, and is their own', async () => {
    const [slow, other] = [await person('slow'), await person('other')];
    const made = gateEmits('review.created', 'after');
    try {
      const first = open(slow);
      await made.arrived(0);
      made.release(1);
      const theirs = await orAfter(open(other), 5_000, 'held up');
      made.release(0);
      expect(theirs).not.toBe(await first);
      expect(await workflowsIn(other.personalOrg)).toEqual([theirs]);
    } finally {
      made.restore();
    }
  });

  it('nothing is left when making it fails partway, and the next ask makes it whole', async () => {
    const who = await person('halfway');
    const failing = jest
      .spyOn(app.get(ReviewsService), 'createReviewIn')
      .mockRejectedValueOnce(new Error('the last part failed'));
    try {
      await ask(who).expect(500);
    } finally {
      failing.mockRestore();
    }
    expect(await workflowsIn(who.personalOrg)).toEqual([]);

    const id = await open(who);
    expect((await read(who, `${id}/reviews`)).reviews).toHaveLength(1);
  });

  it('once deleted, the next ask makes a fresh one', async () => {
    const who = await person('deletes');
    const id = await open(who);
    await as(who, from(app).delete(`/api/workflows/${id}`)).expect(200);

    const fresh = await open(who);
    expect(fresh).not.toBe(id);
    expect(await workflowsIn(who.personalOrg)).toEqual([fresh]);
    expect((await read(who, `${fresh}/reviews`)).reviews).toMatchObject([{ status: 'open' }]);
  });

  it('asked for from a team, it is in the personal workspace and the team gets nothing', async () => {
    const who = await person('team');
    const team = (await as(who, from(app).post('/api/orgs')).send({ name: 'Team' }).expect(201)).body
      .id as string;
    const id = await open(who, team);
    expect(await workflowsIn(who.personalOrg)).toEqual([id]);
    expect(await workflowsIn(team)).toEqual([]);
    expect(await open(who)).toBe(id);
  });

  it('leaves a person’s own workflows alone, and none of theirs can call itself the example', async () => {
    const who = await person('works');
    const own = await as(who, from(app).post('/api/deploy')).send({
      workflow_json: { ...webhookDoc('mine'), source: 'example' },
    });
    expect(own.status).toBe(201);
    const mine = own.body.workflow_id as string;
    expect((await read(who, mine)).source).toBe('generated');

    const id = await open(who);
    expect(await workflowsIn(who.personalOrg)).toEqual([mine, id]);
    expect((await read(who, mine)).source).toBe('generated');
  });

  it('refuses an API key, whatever its scopes, writing nothing, and a caller with no session', async () => {
    const who = await person('key');
    const key = await insertApiKey(db, who.id, who.personalOrg, { scopes: [...API_SCOPES] });
    const refused = await from(app)
      .post('/api/templates/example')
      .set('Authorization', `Bearer ${key}`)
      .expect(403);
    expect(refused.body.detail).toBe('Only a signed-in person can open the example');
    await from(app).post('/api/templates/example').expect(401);
    expect(await workflowsIn(who.personalOrg)).toEqual([]);
  });
});
