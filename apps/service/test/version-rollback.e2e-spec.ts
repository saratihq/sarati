import { createHash, randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Client } from 'pg';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { listenOnLoopback } from './support/listen';
import { insertPersonalOrgs } from './support/personal-org';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const doc = (subject: string): Record<string, unknown> => ({
  version: '1.0',
  name: 'rollback target',
  nodes: [
    {
      id: 'send',
      name: 'Send',
      node_type: 'text.concat',
      type_version: 1,
      parameters: { texts: [subject], separator: '' },
      position: { x: 0, y: 0 },
      metadata: {},
    },
  ],
  edges: [],
  settings: { execution_order: 'v1', extra: {} },
  metadata: {},
});

/**
 * Rollback resolves a version the same way every other read does (invariant #1): a bare number that
 * exists on two branches is refused, never rolled back to whichever row the database returned first.
 */
describe('version rollback (e2e, isolated DB)', () => {
  let app: INestApplication;
  let db: Client;

  const userId = randomUUID();
  const orgId = randomUUID();
  const wfId = randomUUID();
  const mainId = randomUUID();
  const featureId = randomUUID();
  // A single-branch workflow, so "unambiguous number" stays true no matter what the other tests mint.
  const soloWfId = randomUUID();
  const soloMainId = randomUUID();
  const key = 'ork_rollback_e2e_key_aaaaaaaaaaaaaa';
  const hash = (k: string): string => createHash('sha256').update(k, 'utf8').digest('hex');

  const http = (): ReturnType<typeof request> => request(app.getHttpServer());
  const asOwner = (r: request.Test): request.Test =>
    r.set('Authorization', `Bearer ${key}`).set('X-Org-Id', orgId);

  beforeAll(async () => {
    const e2eUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: e2eUrl });
    await db.connect();

    await db.query(
      `INSERT INTO users (id, email, name, created_at, updated_at)
       VALUES ($1, 'rollback@e2e.local', 'Rollback Owner', now(), now())`,
      [userId],
    );
    await insertPersonalOrgs(db, { id: orgId, userId, name: 'Rollback Org' });
    await db.query(
      `INSERT INTO api_keys (id, user_id, org_id, name, key_hash, prefix, created_at)
       VALUES (gen_random_uuid(), $1, $2, 'rollback', $3, 'ork_rollback', now())`,
      [userId, orgId, hash(key)],
    );
    await db.query(
      `INSERT INTO workflows (id, user_id, org_id, name, source, created_at, updated_at)
       VALUES ($1, $2, $3, 'Rollback Flow', 'orchestr', now(), now())`,
      [wfId, userId, orgId],
    );
    await db.query(
      `INSERT INTO workflow_branches (id, workflow_id, name, is_default, is_protected, created_at)
       VALUES ($1, $3, 'main', true, false, now()),
              ($2, $3, 'feature', false, false, now())`,
      [mainId, featureId, wfId],
    );
    // version_number 1 exists on BOTH branches with different content — the ambiguity to refuse.
    await db.query(
      `INSERT INTO workflow_versions (id, workflow_id, version_number, workflow_json, commit_message, branch_id, parent_id, created_at)
       VALUES (gen_random_uuid(), $1, 1, $2, 'main v1',    $4, NULL, now() - interval '3 hour'),
              (gen_random_uuid(), $1, 2, $3, 'main v2',    $4, NULL, now() - interval '2 hour'),
              (gen_random_uuid(), $1, 1, $5, 'feature v1', $6, NULL, now() - interval '1 hour')`,
      [wfId, doc('main-one'), doc('main-two'), mainId, doc('feature-one'), featureId],
    );
    await db.query(
      `INSERT INTO workflows (id, user_id, org_id, name, source, created_at, updated_at)
       VALUES ($1, $2, $3, 'Solo Flow', 'orchestr', now(), now())`,
      [soloWfId, userId, orgId],
    );
    await db.query(
      `INSERT INTO workflow_branches (id, workflow_id, name, is_default, is_protected, created_at)
       VALUES ($1, $2, 'main', true, false, now())`,
      [soloMainId, soloWfId],
    );
    await db.query(
      `INSERT INTO workflow_versions (id, workflow_id, version_number, workflow_json, commit_message, branch_id, parent_id, created_at)
       VALUES (gen_random_uuid(), $1, 1, $2, 'solo v1', $4, NULL, now() - interval '2 hour'),
              (gen_random_uuid(), $1, 2, $3, 'solo v2', $4, NULL, now() - interval '1 hour')`,
      [soloWfId, doc('solo-one'), doc('solo-two'), soloMainId],
    );
    await db.query(`UPDATE workflows SET default_branch_id = $1 WHERE id = $2`, [mainId, wfId]);
    await db.query(`UPDATE workflows SET default_branch_id = $1 WHERE id = $2`, [soloMainId, soloWfId]);

    process.env.DATABASE_URL = e2eUrl;
    process.env.PGBOSS_ENABLED = 'false';
    process.env.THROTTLE_LIMIT = '10000';
    process.env.MOCK_AUTH = 'false';
    process.env.DRIFT_POLL_INTERVAL_SECONDS = '0';

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    await app.init();
    await listenOnLoopback(app);
  }, 40_000);

  afterAll(async () => {
    await app.close();
    await db.end();
    process.env.DATABASE_URL = ADMIN_URL;
  });

  it('refuses a bare version number that exists on more than one branch', async () => {
    const res = await asOwner(http().post(`/api/workflows/${wfId}/versions/1/rollback`)).expect(400);
    expect(String(res.body.detail)).toMatch(/ambiguous/i);
    expect(String(res.body.detail)).toMatch(/feature/);
    expect(String(res.body.detail)).toMatch(/main/);
  });

  it('rolls back to the named branch when the number is qualified', async () => {
    const res = await asOwner(
      http().post(`/api/workflows/${wfId}/versions/1/rollback?branch=feature`),
    ).expect(201);

    expect(res.body).toMatchObject({ status: 'rolled_back', rolled_back_to: 1 });

    // Branch-scoped on purpose: the new version's number collides with main's, which is the whole
    // point of the fix — a number alone identifies nothing.
    const restored = await db.query<{ workflow_json: Record<string, unknown>; branch_id: string }>(
      `SELECT workflow_json, branch_id FROM workflow_versions
        WHERE workflow_id = $1 AND version_number = $2 AND branch_id = $3`,
      [wfId, res.body.new_version_number as number, featureId],
    );
    const nodes = restored.rows[0]?.workflow_json.nodes as { parameters: { texts: string[] } }[];
    expect(nodes[0]?.parameters.texts).toEqual(['feature-one']);
    expect(restored.rows[0]?.branch_id).toBe(featureId);
  });

  it('rolls back an unambiguous number without a branch', async () => {
    const res = await asOwner(http().post(`/api/workflows/${soloWfId}/versions/1/rollback`)).expect(201);

    const restored = await db.query<{ workflow_json: Record<string, unknown>; branch_id: string }>(
      `SELECT workflow_json, branch_id FROM workflow_versions
        WHERE workflow_id = $1 AND version_number = $2 AND branch_id = $3`,
      [soloWfId, res.body.new_version_number as number, soloMainId],
    );
    const nodes = restored.rows[0]?.workflow_json.nodes as { parameters: { texts: string[] } }[];
    expect(nodes[0]?.parameters.texts).toEqual(['solo-one']);
    expect(restored.rows[0]?.branch_id).toBe(soloMainId);
  });

  describe('with the head its caller last saw', () => {
    const at = `/api/workflows/${soloWfId}`;
    let wanted = 0;
    const back = (body: object): request.Test =>
      asOwner(http().post(`${at}/versions/${wanted}/rollback?branch=main`)).send(body);
    const versions = async (): Promise<{ id: string; commit_message: string | null }[]> =>
      (
        await db.query<{ id: string; commit_message: string | null }>(
          `SELECT id, commit_message FROM workflow_versions WHERE workflow_id = $1 ORDER BY version_number`,
          [soloWfId],
        )
      ).rows;
    const headId = async (): Promise<string> => (await versions()).at(-1)!.id;
    const save = async (subject: string, message: string): Promise<string> =>
      (
        await asOwner(http().post(`${at}/commit`))
          .send({
            workflow_json: doc(subject),
            branch: 'main',
            commit_message: message,
            base_version_id: await headId(),
          })
          .expect(201)
      ).body.id as string;

    beforeAll(async () => {
      await save('wanted-back', 'The good one');
      wanted = (await versions()).length;
    });

    it('writes nothing over a version saved since, and says who saved it and with what message', async () => {
      const seen = await headId();
      const theirs = await save('saved-since', 'Faster totals');
      const before = await versions();

      const refused = await back({ base_version_id: seen }).expect(409);
      expect(refused.body).toMatchObject({
        code: 'branch_moved',
        branch: 'main',
        base_version_id: seen,
        current_head_version_id: theirs,
        current_head_version_number: before.length,
        current_head_author: 'Rollback Owner',
        current_head_message: 'Faster totals',
      });
      expect(await versions()).toEqual(before);
    });

    it('lands on a protected branch, with the message sent, and answers with the version it made', async () => {
      const protect = (is_protected: boolean): request.Test =>
        asOwner(http().patch(`${at}/branches/main/protection`))
          .send({ is_protected })
          .expect(200);
      const seen = await headId();
      await protect(true);
      const before = await versions();
      const landed = await back({ base_version_id: seen, commit_message: 'The totals were wrong' }).expect(
        201,
      );
      const after = await versions();

      expect(after.slice(0, -1)).toEqual(before);
      expect(after.at(-1)).toEqual({ id: landed.body.version.id, commit_message: 'The totals were wrong' });
      expect(landed.body).toMatchObject({
        status: 'rolled_back',
        new_version_number: after.length,
        version: { version_number: after.length, workflow_json: doc('wanted-back') },
      });

      const again = await back({ base_version_id: landed.body.version.id, commit_message: 'Again' }).expect(
        201,
      );
      expect(again.body).toMatchObject({ status: 'no_changes', version: { id: landed.body.version.id } });
      expect(await versions()).toEqual(after);
      await protect(false);
    });

    it('asks nothing when none is sent, and says which version came back', async () => {
      await save('saved-later', 'Another change');
      await back({}).expect(201);
      expect((await versions()).at(-1)!.commit_message).toBe(`Rollback to v${wanted}`);
    });
  });

  it('refuses an unknown branch instead of silently rolling back another one', async () => {
    await asOwner(http().post(`/api/workflows/${wfId}/versions/1/rollback?branch=nope`)).expect(404);
  });
});
