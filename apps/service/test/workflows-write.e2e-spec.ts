import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage } from '@nestjs/throttler';
import { Client } from 'pg';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { listenOnLoopback } from './support/listen';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

/** A trigger feeding one REAL catalog action (so the node-type gate passes) whose `subject` diverges per commit. */
const wfJson = (name: string, subject: string): Record<string, unknown> => ({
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
      id: 'send',
      name: 'Send Email',
      node_type: 'text.concat',
      type_version: 1,
      parameters: { subject },
      position: { x: 300, y: 0 },
      metadata: {},
    },
  ],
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

describe('workflow write surface (e2e, isolated DB, mock auth)', () => {
  let app: INestApplication;
  let db: Client;
  let wfId = '';
  let v1Id = '';

  beforeAll(async () => {
    const e2eUrl = await createE2eDatabase(ADMIN_URL);

    process.env.DATABASE_URL = e2eUrl;
    process.env.PGBOSS_ENABLED = 'false';
    process.env.THROTTLE_LIMIT = '10000';
    process.env.MOCK_AUTH = 'true';

    db = new Client({ connectionString: e2eUrl });
    await db.connect();

    // /api/deploy's own 10-a-minute limit is not what this suite tests.
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ThrottlerStorage)
      .useValue({
        increment: () =>
          Promise.resolve({ totalHits: 1, timeToExpire: 60, isBlocked: false, timeToBlockExpire: 0 }),
      })
      .compile();
    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    await app.init();
    await listenOnLoopback(app);

    // Mock-auth user provisions itself on first call.
    await request(app.getHttpServer()).get('/api/auth/me').expect(200);
  }, 30_000);

  afterAll(async () => {
    await app.close();
    await db.end();
    process.env.DATABASE_URL = ADMIN_URL;
    process.env.MOCK_AUTH = 'false';
  });

  it('deploy creates a native workflow (v1 on main, latest tag, prod pointer)', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/deploy')
      .send({ workflow_json: wfJson('Imported Flow', 'v1') })
      .expect(201);
    wfId = res.body.workflow_id;
    expect(res.body.version_number).toBe(1);
    expect(res.body.activated).toBe(true);

    const versions = await request(app.getHttpServer())
      .get(`/api/workflows/${wfId}/versions?branch=main`)
      .expect(200);
    const v1 = versions.body.versions[0];
    expect(v1.version_number).toBe(1);
    expect(v1.tags).toContain('latest');
    // prod is a live pointer, not a version tag — it surfaces via env_pointers.
    expect(
      versions.body.env_pointers.some((p: { environment: string }) => p.environment === 'production'),
    ).toBe(true);
  });

  it('commit creates v2 on main; latest floats; response shape parity (nulled extras)', async () => {
    const res = await request(app.getHttpServer())
      .post(`/api/workflows/${wfId}/commit`)
      .send({ workflow_json: wfJson('Imported Flow', 'v2-edit'), commit_message: 'edit subject' })
      .expect(201);
    expect(res.body.version_number).toBe(2);
    expect(res.body.workflow_ir).toBeNull();
    v1Id = res.body.id;

    const versions = await request(app.getHttpServer())
      .get(`/api/workflows/${wfId}/versions?branch=main`)
      .expect(200);
    const v2 = versions.body.versions[0];
    expect(v2.version_number).toBe(2);
    expect(v2.tags).toContain('latest'); // floated
  });

  it('B5: a stale base_version_id 409s "branch moved" (no silent clobber); the fresh head commits', async () => {
    const dep = await request(app.getHttpServer())
      .post('/api/deploy')
      .send({ workflow_json: wfJson('Concurrency Probe', 'base') })
      .expect(201);
    const cwf = dep.body.workflow_id as string;
    const head = async (): Promise<{ id: string; n: number }> => {
      const v = await request(app.getHttpServer())
        .get(`/api/workflows/${cwf}/versions?branch=main`)
        .expect(200);
      const h = v.body.versions[0];
      return { id: h.id as string, n: h.version_number as number };
    };
    const v1 = await head(); // the deployed v1

    // A commit based on v1 lands v2.
    const v2 = await request(app.getHttpServer())
      .post(`/api/workflows/${cwf}/commit`)
      .send({ workflow_json: wfJson('Concurrency Probe', 'edit-A'), base_version_id: v1.id })
      .expect(201);
    expect(v2.body.version_number).toBe(2);
    const v2Id = v2.body.id as string;

    // A SECOND client still based on the (now stale) v1 → 409 branch_moved, carrying the current head.
    const stale = await request(app.getHttpServer())
      .post(`/api/workflows/${cwf}/commit`)
      .send({ workflow_json: wfJson('Concurrency Probe', 'edit-B'), base_version_id: v1.id })
      .expect(409);
    expect(String(stale.body.detail)).toMatch(/moved on/i);
    expect(stale.body.code).toBe('branch_moved');
    expect(stale.body.current_head_version_id).toBe(v2Id);
    expect(stale.body.current_head_version_number).toBe(2);
    // Nothing was written — the head is still v2 (no silent clobber).
    expect((await head()).n).toBe(2);

    // Rebasing onto the fresh head commits cleanly → v3.
    await request(app.getHttpServer())
      .post(`/api/workflows/${cwf}/commit`)
      .send({ workflow_json: wfJson('Concurrency Probe', 'edit-B-rebased'), base_version_id: v2Id })
      .expect(201);

    // Backward compatible: omitting base_version_id keeps the pre-B5 behaviour (no guard).
    const noGuard = await request(app.getHttpServer())
      .post(`/api/workflows/${cwf}/commit`)
      .send({ workflow_json: wfJson('Concurrency Probe', 'edit-C') })
      .expect(201);
    expect(noGuard.body.version_number).toBe(4);
    await request(app.getHttpServer()).delete(`/api/workflows/${cwf}`).expect(200);
  });

  it('branch → conflicting commits → merge reports node-level conflicts', async () => {
    await request(app.getHttpServer())
      .post(`/api/workflows/${wfId}/branches`)
      .send({ name: 'feature-a' })
      .expect(201);

    // Diverge the same field on both branches.
    await request(app.getHttpServer())
      .post(`/api/workflows/${wfId}/commit`)
      .send({ workflow_json: wfJson('Imported Flow', 'feature-change'), branch: 'feature-a' })
      .expect(201);
    await request(app.getHttpServer())
      .post(`/api/workflows/${wfId}/commit`)
      .send({ workflow_json: wfJson('Imported Flow', 'main-change'), branch: 'main' })
      .expect(201);

    const res = await request(app.getHttpServer())
      .post(`/api/workflows/${wfId}/branches/feature-a/merge`)
      .send({ target_branch: 'main' })
      .expect(201);
    expect(res.body.status).toBe('conflicts');
    const conflict = res.body.conflicts[0];
    expect(conflict.field_path).toBe('parameters.subject');
    expect(conflict.source_value).toBe('feature-change');
    expect(conflict.target_value).toBe('main-change');
  });

  it('a branch that took its target’s changes merges back without the conflict it already resolved', async () => {
    const http = () => request(app.getHttpServer());
    const created = await http()
      .post('/api/deploy')
      .send({ workflow_json: wfJson('Merge base', 'base') })
      .expect(201);
    const wf = created.body.workflow_id as string;
    await http().post(`/api/workflows/${wf}/branches`).send({ name: 'lane' }).expect(201);
    await http()
      .post(`/api/workflows/${wf}/commit`)
      .send({ workflow_json: wfJson('Merge base', 'lane-change'), branch: 'lane' })
      .expect(201);
    await http()
      .post(`/api/workflows/${wf}/commit`)
      .send({ workflow_json: wfJson('Merge base', 'main-change'), branch: 'main' })
      .expect(201);

    // Take main's changes into lane, resolving the one conflict there.
    const take = (picks: object) =>
      http()
        .post(`/api/workflows/${wf}/branches/lane/update`)
        .send({ from_branch: 'main', ...picks })
        .expect(201);
    const { source_version_id, target_version_id } = (await take({})).body;
    const update = await take({
      source_version_id,
      target_version_id,
      resolutions: [{ node_id: 'send', field_path: 'parameters.subject', choice: 'custom', value: 'both' }],
    });
    expect(update.body.status).toBe('merged');

    // Merging back finds main's head as the common ancestor through lane's merge parent: nothing left to resolve.
    const back = await http()
      .post(`/api/workflows/${wf}/branches/lane/merge`)
      .send({ target_branch: 'main' })
      .expect(201);
    expect(back.body.status).toBe('merged');
  });

  it('a branch kept after one merge merges again from where it last merged, not from where it forked', async () => {
    const http = () => request(app.getHttpServer());
    const wf = (
      await http()
        .post('/api/deploy')
        .send({ workflow_json: wfJson('Merged twice', 'base') })
        .expect(201)
    ).body.workflow_id as string;
    await http().post(`/api/workflows/${wf}/branches`).send({ name: 'lane' }).expect(201);
    await http()
      .post(`/api/workflows/${wf}/commit`)
      .send({ workflow_json: wfJson('Merged twice', 'lane-1'), branch: 'lane' })
      .expect(201);
    // An open review keeps the branch through its first merge.
    await http()
      .post(`/api/workflows/${wf}/reviews`)
      .send({ source_branch: 'lane', target_branch: 'main', title: 'lane → main' })
      .expect(201);
    const first = await http()
      .post(`/api/workflows/${wf}/branches/lane/merge`)
      .send({ target_branch: 'main' })
      .expect(201);
    expect(first.body).toMatchObject({ status: 'merged', cleaned_up: null });

    await http()
      .post(`/api/workflows/${wf}/commit`)
      .send({ workflow_json: wfJson('Merged twice', 'lane-2'), branch: 'lane' })
      .expect(201);
    const second = await http()
      .post(`/api/workflows/${wf}/branches/lane/merge`)
      .send({ target_branch: 'main' })
      .expect(201);
    expect(second.body.status).toBe('merged');
    const head = await http().get(`/api/workflows/${wf}/branches/main/head`).expect(200);
    const send = (head.body.head.nodes as Array<{ id: string; parameters: { subject: string } }>).find(
      (n) => n.id === 'send',
    );
    expect(send?.parameters.subject).toBe('lane-2');
  });

  it('a deleted branch’s version is never rolled back onto main', async () => {
    const http = () => request(app.getHttpServer());
    const wf = (
      await http()
        .post('/api/deploy')
        .send({ workflow_json: wfJson('Orphan', 'main') })
        .expect(201)
    ).body.workflow_id as string;
    await http().post(`/api/workflows/${wf}/branches`).send({ name: 'gone' }).expect(201);
    // Its v2 has no namesake on main, so the bare number names only the deleted branch's version.
    for (const subject of ['draft', 'never-reviewed']) {
      await http()
        .post(`/api/workflows/${wf}/commit`)
        .send({ workflow_json: wfJson('Orphan', subject), branch: 'gone' })
        .expect(201);
    }
    await http().delete(`/api/workflows/${wf}/branches/gone`).expect(200);
    const before = await http().get(`/api/workflows/${wf}/branches/main/head`).expect(200);

    const refused = await http().post(`/api/workflows/${wf}/versions/2/rollback`).expect(409);
    expect(refused.body.code).toBe('version_orphaned');
    const after = await http().get(`/api/workflows/${wf}/branches/main/head`).expect(200);
    expect(after.body.head.version_id).toBe(before.body.head.version_id);
  });

  it('a protected branch takes no update from another branch — only a review', async () => {
    const http = () => request(app.getHttpServer());
    const wf = (
      await http()
        .post('/api/deploy')
        .send({ workflow_json: wfJson('Protected update', 'base') })
        .expect(201)
    ).body.workflow_id as string;
    await http().post(`/api/workflows/${wf}/branches`).send({ name: 'lane' }).expect(201);
    await http()
      .post(`/api/workflows/${wf}/commit`)
      .send({ workflow_json: wfJson('Protected update', 'lane-change'), branch: 'lane' })
      .expect(201);
    await http()
      .patch(`/api/workflows/${wf}/branches/main/protection`)
      .send({ is_protected: true })
      .expect(200);

    const refused = await http()
      .post(`/api/workflows/${wf}/branches/main/update`)
      .send({ from_branch: 'lane' })
      .expect(409);
    expect(refused.body.code).toBe('branch_protected');
  });

  it('a workflow in no workspace has no members to ask, so its owner’s approval stands on a protected merge', async () => {
    const http = () => request(app.getHttpServer());
    const wf = (
      await http()
        .post('/api/deploy')
        .send({ workflow_json: wfJson('No workspace', 'base') })
        .expect(201)
    ).body.workflow_id as string;
    await http().post(`/api/workflows/${wf}/branches`).send({ name: 'lane' }).expect(201);
    await http()
      .post(`/api/workflows/${wf}/commit`)
      .send({ workflow_json: wfJson('No workspace', 'lane-change'), branch: 'lane' })
      .expect(201);
    await http()
      .patch(`/api/workflows/${wf}/branches/main/protection`)
      .send({ is_protected: true })
      .expect(200);
    await db.query('UPDATE workflows SET org_id = NULL WHERE id = $1', [wf]);

    const review = (
      await http()
        .post(`/api/workflows/${wf}/reviews`)
        .send({ source_branch: 'lane', title: 'Lane' })
        .expect(201)
    ).body.id as string;
    const approved = await http()
      .post(`/api/workflows/${wf}/reviews/${review}/approve`)
      .send({ decision: 'approved' })
      .expect(201);
    expect(approved.body.review_status).toBe('approved');
    const merged = await http().post(`/api/workflows/${wf}/reviews/${review}/merge`).send({}).expect(201);
    expect(merged.body.status).toBe('merged');
  });

  it('merging the default branch into another lands, and keeps the default branch', async () => {
    const http = () => request(app.getHttpServer());
    const wf = (
      await http()
        .post('/api/deploy')
        .send({ workflow_json: wfJson('Default source', 'base') })
        .expect(201)
    ).body.workflow_id as string;
    await http().post(`/api/workflows/${wf}/branches`).send({ name: 'lane' }).expect(201);
    await http()
      .post(`/api/workflows/${wf}/commit`)
      .send({ workflow_json: wfJson('Default source', 'main-change'), branch: 'main' })
      .expect(201);

    const merged = await http()
      .post(`/api/workflows/${wf}/branches/main/merge`)
      .send({ target_branch: 'lane' })
      .expect(201);
    expect(merged.body).toMatchObject({ status: 'merged', cleaned_up: null });
    const lane = await http().get(`/api/workflows/${wf}/branches/lane/head`).expect(200);
    expect(lane.body.head.version_id).toBe(merged.body.merged_version_id);
    const branches = await http().get(`/api/workflows/${wf}/branches`).expect(200);
    expect(branches.body.branches.map((b: { name: string }) => b.name)).toContain('main');
  });

  it('a version saved without a message says every step it changed, two of one name each by its id', async () => {
    const http = () => request(app.getHttpServer());
    const holding = (steps: Record<string, [name: string, subject: string]>): Record<string, unknown> => {
      const doc = wfJson('Told apart', '');
      const [trigger, send] = doc.nodes as Array<Record<string, unknown>>;
      const nodes = Object.entries(steps).map(([id, [name, subject]]) => ({
        ...send,
        id,
        name,
        parameters: { subject },
        position: { x: 0, y: 200 * (1 + ids.indexOf(id)) },
      }));
      return { ...doc, nodes: [trigger, ...nodes], edges: [] };
    };
    const ids = ['mail_1', 'mail_2', 'mail_3', 'log'];
    const [mail, log] = ['Send Email', 'Log'];
    const wf = (
      await http()
        .post('/api/deploy')
        .send({
          workflow_json: holding({
            mail_1: [mail, 'a'],
            mail_2: [mail, 'a'],
            mail_3: [mail, 'a'],
            log: [log, 'a'],
          }),
        })
        .expect(201)
    ).body.workflow_id as string;
    const saysOnSaving = async (steps: Record<string, [string, string]>): Promise<string> => {
      const saved = await http()
        .post(`/api/workflows/${wf}/commit`)
        .send({ workflow_json: holding(steps), branch: 'main' })
        .expect(201);
      const { versions } = (await http().get(`/api/workflows/${wf}/versions?branch=main`).expect(200))
        .body as {
        versions: Array<{ id: string; commit_message: string }>;
      };
      return versions.find((v) => v.id === saved.body.id)!.commit_message;
    };
    expect(await saysOnSaving({ mail_1: [mail, 'b'], mail_2: [mail, 'b'], log: [log, 'b'] })).toBe(
      'Removed Send Email (mail_3) · changed Log, Send Email (mail_1) +1 more',
    );
    expect(await saysOnSaving({ mail_1: [mail, 'c'], log: [log, 'b'] })).toBe(
      'Removed Send Email (mail_2) · changed Send Email (mail_1)',
    );
    expect(await saysOnSaving({ mail_1: [mail, 'd'], log: [log, 'c'] })).toBe('Changed Log, Send Email');
  });

  it('a step both branches added, resolved by hand, keeps the connections either branch gave it', async () => {
    const http = () => request(app.getHttpServer());
    const withExtra = (text: string, from: string): Record<string, unknown> => {
      const doc = wfJson('Added twice', 'base');
      const extra = { ...(doc.nodes as Array<Record<string, unknown>>)[1], id: 'extra', name: 'Extra' };
      return {
        ...doc,
        nodes: [
          ...(doc.nodes as unknown[]),
          { ...extra, parameters: { subject: text }, position: { x: 600, y: 0 } },
        ],
        edges: [
          ...(doc.edges as unknown[]),
          {
            id: `e-${from}`,
            source_node_id: from,
            source_port: 0,
            target_node_id: 'extra',
            target_port: 0,
            port_type: 'main',
          },
        ],
      };
    };
    const wf = (
      await http()
        .post('/api/deploy')
        .send({ workflow_json: wfJson('Added twice', 'base') })
        .expect(201)
    ).body.workflow_id as string;
    await http().post(`/api/workflows/${wf}/branches`).send({ name: 'lane' }).expect(201);
    await http()
      .post(`/api/workflows/${wf}/commit`)
      .send({ workflow_json: withExtra('from lane', 'send'), branch: 'lane' })
      .expect(201);
    await http()
      .post(`/api/workflows/${wf}/commit`)
      .send({ workflow_json: withExtra('from main', 'trigger'), branch: 'main' })
      .expect(201);
    const mergeWith = (picks: object) =>
      http()
        .post(`/api/workflows/${wf}/branches/lane/merge`)
        .send({ target_branch: 'main', ...picks });
    const { source_version_id, target_version_id } = (await mergeWith({}).expect(201)).body;
    const merge = (value: unknown) =>
      mergeWith({
        source_version_id,
        target_version_id,
        resolutions: [{ node_id: 'extra', field_path: null, choice: 'custom', value }],
      });

    const refused = await merge({}).expect(400);
    expect(refused.body.detail).toBe(
      "A custom resolution of node 'extra' must be the whole node, with its name and node_type",
    );
    const custom = { id: 'extra', name: 'Extra', node_type: 'text.concat', parameters: { subject: 'both' } };
    expect((await merge(custom).expect(201)).body.status).toBe('merged');

    const head = (await http().get(`/api/workflows/${wf}/branches/main/head`).expect(200)).body.head as {
      nodes: Array<{ id: string; parameters: Record<string, unknown> }>;
      edges: Array<{ source_node_id: string; target_node_id: string }>;
    };
    expect(head.nodes.find((n) => n.id === 'extra')?.parameters).toEqual({ subject: 'both' });
    expect(
      head.edges
        .filter((e) => e.target_node_id === 'extra')
        .map((e) => e.source_node_id)
        .sort(),
    ).toEqual(['send', 'trigger']);
  });

  it('non-conflicting merge succeeds, floats latest to the merge commit, deletes the source branch', async () => {
    await request(app.getHttpServer())
      .post(`/api/workflows/${wfId}/branches`)
      .send({ name: 'feature-b' })
      .expect(201);
    // Source adds a disjoint change: rename-free param add via new field.
    const json = wfJson('Imported Flow', 'main-change');
    (json.nodes as Array<Record<string, unknown>>)[1]!.parameters = {
      subject: 'main-change',
      cc: 'team@x.com',
    };
    await request(app.getHttpServer())
      .post(`/api/workflows/${wfId}/commit`)
      .send({ workflow_json: json, branch: 'feature-b' })
      .expect(201);

    const res = await request(app.getHttpServer())
      .post(`/api/workflows/${wfId}/branches/feature-b/merge`)
      .send({ target_branch: 'main' })
      .expect(201);
    expect(res.body.status).toBe('merged');
    expect(res.body.cleaned_up.branch_deleted).toBe('feature-b');

    const branches = await request(app.getHttpServer()).get(`/api/workflows/${wfId}/branches`).expect(200);
    expect(branches.body.branches.map((b: { name: string }) => b.name)).not.toContain('feature-b');

    const versions = await request(app.getHttpServer())
      .get(`/api/workflows/${wfId}/versions?branch=main`)
      .expect(200);
    const head = versions.body.versions[0];
    expect(head.commit_message).toContain("Merge 'feature-b' into 'main'");
    expect(head.author).toBe('Test User'); // display name, not the actor's raw UUID
    expect(head.tags).toContain('latest');
  });

  it('review lifecycle: create → protection blocks unapproved merge → approve → merge', async () => {
    await request(app.getHttpServer())
      .post(`/api/workflows/${wfId}/branches`)
      .send({ name: 'feature-c' })
      .expect(201);
    const json = wfJson('Imported Flow', 'main-change');
    (json.nodes as Array<Record<string, unknown>>)[1]!.parameters = {
      subject: 'main-change',
      bcc: 'boss@x.com',
    };
    await request(app.getHttpServer())
      .post(`/api/workflows/${wfId}/commit`)
      .send({ workflow_json: json, branch: 'feature-c' })
      .expect(201);

    const created = await request(app.getHttpServer())
      .post(`/api/workflows/${wfId}/reviews`)
      .send({ source_branch: 'feature-c', title: 'Add bcc' })
      .expect(201);
    const reviewId = created.body.id;

    // E7: protect main → unapproved merge must 400.
    await request(app.getHttpServer())
      .patch(`/api/workflows/${wfId}/branches/main/protection`)
      .send({ is_protected: true })
      .expect(200);
    const blocked = await request(app.getHttpServer())
      .post(`/api/workflows/${wfId}/reviews/${reviewId}/merge`)
      .expect(400);
    expect(blocked.body.detail).toContain('protected');

    await request(app.getHttpServer())
      .post(`/api/workflows/${wfId}/reviews/${reviewId}/approve`)
      .send({ decision: 'approved' })
      .expect(201);
    const merged = await request(app.getHttpServer())
      .post(`/api/workflows/${wfId}/reviews/${reviewId}/merge`)
      .expect(201);
    expect(merged.body.status).toBe('merged');

    // Review-path merge keeps the source branch (asymmetry parity).
    const branches = await request(app.getHttpServer()).get(`/api/workflows/${wfId}/branches`).expect(200);
    expect(branches.body.branches.map((b: { name: string }) => b.name)).toContain('feature-c');

    // Review id from ANOTHER workflow's path → 404 (E2 scoping).
    await request(app.getHttpServer()).post(`/api/workflows/${v1Id}/reviews/${reviewId}/merge`).expect(404);
  });

  it('layout patch: node moves update the head IN PLACE — no new version, params untouched (owner, 2026-07-14)', async () => {
    const irDoc = {
      version: '1',
      name: 'layout probe',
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
          parameters: { texts: ['hi'], separator: '' },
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
    const layoutWf = dep.body.workflow_id as string;

    await request(app.getHttpServer())
      .patch(`/api/workflows/${layoutWf}/layout`)
      .send({ positions: { announce: { x: 640, y: 128 }, ghost: { x: 1, y: 1 } } })
      .expect(200)
      .expect(({ body }) => expect(body).toEqual({ updated: 1 })); // ghost ignored

    const versions = await request(app.getHttpServer())
      .get(`/api/workflows/${layoutWf}/versions?branch=main`)
      .expect(200);
    expect(versions.body.versions).toHaveLength(1); // STILL v1 — layout is not history
    const doc = versions.body.versions[0].workflow_json as {
      nodes: Array<{ id: string; position: { x: number; y: number }; parameters: Record<string, unknown> }>;
    };
    const announce = doc.nodes.find((n) => n.id === 'announce')!;
    expect(announce.position).toEqual({ x: 640, y: 128 });
    expect(announce.parameters).toEqual({ texts: ['hi'], separator: '' }); // content untouched

    await request(app.getHttpServer())
      .patch(`/api/workflows/${layoutWf}/layout`)
      .send({ positions: { announce: { x: Number.NaN, y: 0 } } })
      .expect(400); // finite coordinates only

    await request(app.getHttpServer()).delete(`/api/workflows/${layoutWf}`).expect(200);
  });

  it('W2: broken {{refs}} surface as ref_warnings at save — the commit itself still succeeds', async () => {
    const irDoc = {
      version: '1',
      name: 'ref lint probe',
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
          parameters: { texts: ['{{trigger.msg}}'], separator: '' },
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
    expect(dep.body.ref_warnings).toEqual([]); // clean doc — quiet create
    const lintWf = dep.body.workflow_id as string;

    // A ref to a nonexistent step still SAVES — history is never blocked, the response just warns.
    const broken = structuredClone(irDoc);
    broken.nodes[1]!.parameters = { texts: ['{{ghost.field}}'], separator: '' };
    const commit = await request(app.getHttpServer())
      .post(`/api/workflows/${lintWf}/commit`)
      .send({ workflow_ir: broken, branch: 'main' })
      .expect(201);
    expect(commit.body.version_number).toBe(2);
    expect(commit.body.ref_warnings).toHaveLength(1);
    expect(commit.body.ref_warnings[0]).toContain('no step "ghost" exists');

    // Fixing the ref goes quiet again.
    const clean = await request(app.getHttpServer())
      .post(`/api/workflows/${lintWf}/commit`)
      .send({ workflow_ir: irDoc, branch: 'main' })
      .expect(201);
    expect(clean.body.ref_warnings).toEqual([]);
    expect(clean.body.no_changes).toBe(false);

    // A byte-identical re-save mints NOTHING — the head comes back with no_changes.
    const noop = await request(app.getHttpServer())
      .post(`/api/workflows/${lintWf}/commit`)
      .send({ workflow_ir: irDoc, branch: 'main' })
      .expect(201);
    expect(noop.body.no_changes).toBe(true);
    expect(noop.body.version_number).toBe(clean.body.version_number);
    const after = await request(app.getHttpServer())
      .get(`/api/workflows/${lintWf}/versions?branch=main`)
      .expect(200);
    expect(after.body.versions).toHaveLength(3); // v1 create + broken v2 + clean v3 — no v4

    await request(app.getHttpServer()).delete(`/api/workflows/${lintWf}`).expect(200);
  });

  // P0.3 — the commit path validates every node type is RESOLVABLE (trigger, control, or catalog action).
  const node = (id: string, node_type: string, parameters: Record<string, unknown> = {}) => ({
    id,
    name: id,
    node_type,
    type_version: 1,
    parameters,
    position: { x: 0, y: 0 },
    metadata: {},
  });
  const edge = (id: string, from: string, to: string) => ({
    id,
    source_node_id: from,
    source_port: 0,
    target_node_id: to,
    target_port: 0,
    port_type: 'main',
  });

  it('P0.3: a known-good doc — native trigger + control node + real catalog action — commits (2xx)', async () => {
    const good = {
      version: '1',
      name: 'P0.3 good',
      description: '',
      nodes: [
        node('trigger', 'orchestr:webhook'), // native trigger — compiled away
        node('gate', 'orchestr:if', { left: '1', op: 'eq', right: '1' }), // control construct
        node('send', 'text.concat', { texts: ['hi'], separator: '' }), // real SDK catalog action
      ],
      edges: [edge('e1', 'trigger', 'gate'), edge('e2', 'gate', 'send')],
      settings: { execution_order: 'v1', extra: {} },
      metadata: { engine: 'orchestr' },
    };
    const dep = await request(app.getHttpServer())
      .post('/api/deploy')
      .send({ workflow_json: good })
      .expect(201);
    const gwf = dep.body.workflow_id as string;

    const edited = structuredClone(good);
    edited.nodes[2]!.parameters = { subject: 'edited' };
    const res = await request(app.getHttpServer())
      .post(`/api/workflows/${gwf}/commit`)
      .send({ workflow_ir: edited })
      .expect(201);
    expect(res.body.version_number).toBe(2);

    await request(app.getHttpServer()).delete(`/api/workflows/${gwf}`).expect(200);
  });

  it('P0.3: a stored phantom still reads (read never validates); its next commit 422s naming the node, then a real replacement commits', async () => {
    // Every write path is gated now, so a phantom can only arise the way it does in the wild: a
    // stored document whose node type LEFT the catalog afterwards. Seed a valid workflow, then age
    // it into a phantom directly — `slack.update_profile` is in neither the SDK nor Composio catalog.
    const seed = {
      version: '1',
      name: 'P0.3 phantom',
      description: '',
      nodes: [node('trigger', 'orchestr:trigger'), node('profile', 'text.concat')],
      edges: [edge('e1', 'trigger', 'profile')],
      settings: { execution_order: 'v1', extra: {} },
      metadata: { engine: 'orchestr' },
    };
    const dep = await request(app.getHttpServer())
      .post('/api/deploy')
      .send({ workflow_json: seed })
      .expect(201);
    const pwf = dep.body.workflow_id as string;

    const phantom = structuredClone(seed);
    phantom.nodes[1]!.node_type = 'slack.update_profile';
    await db.query(
      `UPDATE workflow_versions SET workflow_json = $1, workflow_ir = $1 WHERE workflow_id = $2`,
      [JSON.stringify(phantom), pwf],
    );

    // (c) No read path validates, so the user can still open the workflow to fix the node.
    const versions = await request(app.getHttpServer())
      .get(`/api/workflows/${pwf}/versions?branch=main`)
      .expect(200);
    const doc = versions.body.versions[0].workflow_json as { nodes: Array<{ node_type: string }> };
    expect(doc.nodes.some((n) => n.node_type === 'slack.update_profile')).toBe(true);
    await request(app.getHttpServer()).get(`/api/workflows/${pwf}`).expect(200);

    // (b) A NEW version still carrying the phantom is 422'd, naming the node — flag, don't hide.
    const edited = structuredClone(phantom);
    edited.nodes[1]!.parameters = { real_name: 'Ada' }; // any change → a non-empty diff
    const blocked = await request(app.getHttpServer())
      .post(`/api/workflows/${pwf}/commit`)
      .send({ workflow_ir: edited })
      .expect(422);
    expect(blocked.body.code).toBe('unresolvable_node_type');
    expect(blocked.body.node_id).toBe('profile');
    expect(blocked.body.node_type).toBe('slack.update_profile');
    expect(String(blocked.body.detail)).toContain('profile');
    expect(String(blocked.body.detail)).toContain('slack.update_profile');
    expect(String(blocked.body.detail)).toMatch(/isn't in the catalog/i);

    // Replacing the phantom with a real catalog action unblocks the commit.
    const fixed = structuredClone(phantom);
    fixed.nodes[1] = node('profile', 'text.concat', { texts: ['done'], separator: '' });
    const ok = await request(app.getHttpServer())
      .post(`/api/workflows/${pwf}/commit`)
      .send({ workflow_ir: fixed })
      .expect(201);
    expect(ok.body.version_number).toBe(2);

    await request(app.getHttpServer()).delete(`/api/workflows/${pwf}`).expect(200);
  });

  // P1.3 — the commit gate runs the REAL DAG compiler at save and keys routability on the
  // RUNNABLE set (SDK ∪ unfiltered Composio catalog), not the narrower offer set.

  it('P1.3: a doc with a CYCLE is rejected at commit — the real compiler runs at save (422)', async () => {
    const base = {
      version: '1',
      name: 'P1.3 cycle',
      description: '',
      nodes: [node('trigger', 'orchestr:webhook'), node('a', 'text.concat'), node('b', 'text.concat')],
      edges: [edge('e1', 'trigger', 'a'), edge('e2', 'a', 'b')],
      settings: { execution_order: 'v1', extra: {} },
      metadata: { engine: 'orchestr' },
    };
    const dep = await request(app.getHttpServer())
      .post('/api/deploy')
      .send({ workflow_json: base })
      .expect(201);
    const cwf = dep.body.workflow_id as string;

    // The nodes are real routable actions, so the STRUCTURAL pass is what rejects the back-edge.
    const cyclic = structuredClone(base);
    cyclic.edges.push(edge('e3', 'b', 'a'));
    const blocked = await request(app.getHttpServer())
      .post(`/api/workflows/${cwf}/commit`)
      .send({ workflow_ir: cyclic })
      .expect(422);
    expect(blocked.body.code).toBe('invalid_workflow_structure');
    expect(String(blocked.body.detail)).toMatch(/cycle/i);

    await request(app.getHttpServer()).delete(`/api/workflows/${cwf}`).expect(200);
  });

  it('a step that uses {{$vars…}} saves, with a warning naming the step for a variable the workspace lacks; other text in double braces saves as it is', async () => {
    const doc = (text: string) => ({
      version: '1',
      name: 'vars',
      description: '',
      nodes: [node('trigger', 'orchestr:webhook'), node('post', 'text.concat', { texts: [text] })],
      edges: [edge('e1', 'trigger', 'post')],
      settings: { execution_order: 'v1', extra: {} },
      metadata: { engine: 'orchestr' },
    });
    const deploy = (text: string) =>
      request(app.getHttpServer())
        .post('/api/deploy')
        .send({ workflow_json: doc(text) });
    const warned = await deploy('To {{ $vars.channel }}').expect(201);
    expect(warned.body.ref_warnings).toEqual([
      expect.stringMatching(
        /^"post" uses \{\{\$vars\.channel\}\}, but this workspace has no variable "channel"/,
      ),
    ]);
    const made = { name: 'channel', type: 'text' };
    await request(app.getHttpServer()).post('/api/variables').send(made).expect(201);
    const known = await deploy('To {{ $vars.channel }}').expect(201);
    expect(known.body.ref_warnings).toEqual([]);
    for (const { body } of [warned, known]) {
      await request(app.getHttpServer()).delete(`/api/workflows/${body.workflow_id}`).expect(200);
    }
    await request(app.getHttpServer()).delete('/api/variables/channel').expect(200);

    const nameless = await deploy('{{$vars.channel.id}}').expect(422);
    expect(nameless.body).toMatchObject({ code: 'names_no_variable', node_id: 'post' });
    expect(String(nameless.body.detail)).toMatch(
      /has \{\{\$vars\.channel\.id\}\}, which names no variable\./,
    );

    const saved = await deploy('{{$name}} and {{$varsity.team}}').expect(201);
    await request(app.getHttpServer()).delete(`/api/workflows/${saved.body.workflow_id}`).expect(200);
  });

  it('P1.3: an agent node with a malformed model (non-object) is rejected at commit (422)', async () => {
    // A lone connection-less agent is VALID (env-slot fallback) — it deploys.
    const base = {
      version: '1',
      name: 'P1.3 agent',
      description: '',
      nodes: [node('trigger', 'orchestr:webhook'), node('agent', 'orchestr:agent')],
      edges: [edge('e1', 'trigger', 'agent')],
      settings: { execution_order: 'v1', extra: {} },
      metadata: { engine: 'orchestr' },
    };
    const dep = await request(app.getHttpServer())
      .post('/api/deploy')
      .send({ workflow_json: base })
      .expect(201);
    const awf = dep.body.workflow_id as string;

    // A bare-string `model` (not { provider, model }) can't compile — the agent lowering throws.
    const bad = structuredClone(base);
    bad.nodes[1]!.parameters = { model: 'claude-opus-4-8' };
    const blocked = await request(app.getHttpServer())
      .post(`/api/workflows/${awf}/commit`)
      .send({ workflow_ir: bad })
      .expect(422);
    expect(blocked.body.code).toBe('invalid_workflow_structure');
    expect(String(blocked.body.detail)).toMatch(/model/i);

    await request(app.getHttpServer()).delete(`/api/workflows/${awf}`).expect(200);
  });

  it('P1.3: a de-offered-but-still-runnable Composio action commits (runnable set, not offer set) (2xx)', async () => {
    // `box.create_box_sign_request` is routable via data/composio_catalog.json but isOfferable
    // drops it from the palette — the runnable-set gate must still commit it.
    const base = {
      version: '1',
      name: 'P1.3 de-offered',
      description: '',
      nodes: [
        node('trigger', 'orchestr:webhook'),
        node('step', 'text.concat', { texts: ['hi'], separator: '' }),
      ],
      edges: [edge('e1', 'trigger', 'step')],
      settings: { execution_order: 'v1', extra: {} },
      metadata: { engine: 'orchestr' },
    };
    const dep = await request(app.getHttpServer())
      .post('/api/deploy')
      .send({ workflow_json: base })
      .expect(201);
    const dwf = dep.body.workflow_id as string;

    const edited = structuredClone(base);
    edited.nodes[1] = node('step', 'box.create_box_sign_request');
    const ok = await request(app.getHttpServer())
      .post(`/api/workflows/${dwf}/commit`)
      .send({ workflow_ir: edited })
      .expect(201);
    expect(ok.body.version_number).toBe(2);

    await request(app.getHttpServer()).delete(`/api/workflows/${dwf}`).expect(200);
  });
});
