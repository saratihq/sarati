import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage } from '@nestjs/throttler';
import { Client } from 'pg';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { MERGE_VERSIONS_REQUIRED, REVIEW_MOVED } from '../src/workflows/branch.service';
import { listenOnLoopback } from './support/listen';
import { lockProbes } from './support/lock-probes';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

type Doc = Record<string, unknown>;

/** Two text steps: `a` for lane to change, `b` for main. */
const doc = (a: string, b = 'base'): Doc => ({
  version: '1',
  name: 'Shown',
  description: '',
  nodes: [
    { id: 'trigger', name: 'Trigger', node_type: 'orchestr:trigger', parameters: {} },
    { id: 'a', name: 'A', node_type: 'text.concat', parameters: { texts: [a] } },
    { id: 'b', name: 'B', node_type: 'text.concat', parameters: { texts: [b] } },
  ].map((n, i) => ({ type_version: 1, position: { x: i * 300, y: 0 }, metadata: {}, ...n })),
  edges: ['trigger>a', 'a>b'].map((wire) => {
    const [source_node_id, target_node_id] = wire.split('>');
    return { id: wire, source_node_id, source_port: 0, target_node_id, target_port: 0, port_type: 'main' };
  }),
  settings: { execution_order: 'v1', extra: {} },
  metadata: { engine: 'orchestr' },
});

const DOORS = ['the review', 'Merge into main', 'an update of main from lane'] as const;

/** A merge lands the versions its caller was shown, or nothing. */
describe('a merge of versions that have moved since (e2e, isolated DB, mock auth)', () => {
  let app: INestApplication;
  let db: Client;

  const http = (): ReturnType<typeof request> => request(app.getHttpServer());
  const probes = lockProbes(
    () => app,
    () => db,
  );

  beforeAll(async () => {
    process.env.DATABASE_URL = await createE2eDatabase(ADMIN_URL);
    process.env.PGBOSS_ENABLED = 'false';
    process.env.MOCK_AUTH = 'true';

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
    await http().get('/api/auth/me').expect(200);
    db = new Client({ connectionString: process.env.DATABASE_URL });
    await db.connect();
  }, 30_000);

  afterAll(async () => {
    await db.end();
    await app.close();
    process.env.DATABASE_URL = ADMIN_URL;
    process.env.MOCK_AUTH = 'false';
  });

  /** Lane ahead of main by `lane`, a review of it open, and both heads as someone was shown them. */
  async function shown(lane = doc('lane')) {
    const deployed = await http()
      .post('/api/deploy')
      .send({ workflow_json: doc('base') })
      .expect(201);
    const wf = deployed.body.workflow_id as string;
    const url = `/api/workflows/${wf}`;
    const commit = (branch: string, workflow_json: Doc): request.Test =>
      http().post(`${url}/commit`).send({ workflow_json, branch });
    const headOf = async (branch: string): Promise<{ version_id: string; texts: string[] }> => {
      const { head } = (await http().get(`${url}/branches/${branch}/head`).expect(200)).body;
      const nodes = head.nodes as Array<{ parameters: { texts?: string[] } }>;
      return { version_id: head.version_id, texts: nodes.flatMap((n) => n.parameters.texts ?? []) };
    };
    await http().post(`${url}/branches`).send({ name: 'lane' }).expect(201);
    await commit('lane', lane).expect(201);
    const review = await http()
      .post(`${url}/reviews`)
      .send({ source_branch: 'lane', target_branch: 'main', title: 'Lane' })
      .expect(201);
    const merge = (door: (typeof DOORS)[number], body: Doc): request.Test => {
      if (door === 'the review') return http().post(`${url}/reviews/${review.body.id}/merge`).send(body);
      return door === 'Merge into main'
        ? http()
            .post(`${url}/branches/lane/merge`)
            .send({ target_branch: 'main', ...body })
        : http()
            .post(`${url}/branches/main/update`)
            .send({ from_branch: 'lane', ...body });
    };
    const versions = {
      source_version_id: (await headOf('lane')).version_id,
      target_version_id: (await headOf('main')).version_id,
    };
    return { wf, commit, headOf, merge, versions };
  }

  describe.each(DOORS)('by %s', (door) => {
    it('lands the versions shown', async () => {
      const m = await shown();
      const merged = await m.merge(door, m.versions).expect(201);
      expect(merged.body.status).toBe('merged');
      expect((await m.headOf('main')).texts).toEqual(['lane', 'base']);
    });

    it('lands whatever the branches hold for a caller that names no version', async () => {
      const m = await shown();
      await m.commit('lane', doc('later')).expect(201);
      expect((await m.merge(door, {}).expect(201)).body.status).toBe('merged');
      expect((await m.headOf('main')).texts).toEqual(['later', 'base']);
    });

    it.each([
      ['lane', doc('unseen')],
      ['main', doc('base', 'unseen')],
    ])('refuses one whose %s takes a commit while the merge is on its way', async (branch, unseen) => {
      const m = await shown();
      await db.query('BEGIN');
      let committed: Promise<request.Response>;
      let merging: Promise<request.Response>;
      try {
        await db.query(`SELECT 1 FROM workflow_branches WHERE workflow_id = $1 AND name = $2 FOR UPDATE`, [
          m.wf,
          branch,
        ]);
        committed = m.commit(branch, unseen).then((res) => res);
        await probes.lockWaiters(1);
        merging = m.merge(door, m.versions).then((res) => res);
        await probes.lockWaiters(2);
      } finally {
        await db.query('COMMIT');
      }

      const landed = (await committed).body as { id: string };
      const refused = await merging;
      expect(refused.status).toBe(409);
      expect(refused.body.code).toBe(REVIEW_MOVED);
      const again = DOORS.indexOf(door) < 2 ? 'merge' : 'update';
      expect(refused.body.detail).toBe(
        `'${branch}' has changed since you loaded it — look over the new changes, then ${again} again`,
      );
      expect(await m.headOf(branch)).toMatchObject({ version_id: landed.id });
      expect((await m.headOf('main')).texts).toEqual(
        branch === 'main' ? ['base', 'unseen'] : ['base', 'base'],
      );
    });

    it('holds the picks on its conflicts to the versions the conflicts were read from', async () => {
      const m = await shown();
      const main = (await m.commit('main', doc('main')).expect(201)).body.id as string;
      const asked = await m.merge(door, {}).expect(201);
      const compared = { source_version_id: m.versions.source_version_id, target_version_id: main };
      expect(asked.body).toMatchObject({ status: 'conflicts', conflicts: [{ node_id: 'a' }], ...compared });

      const pick = {
        ...compared,
        resolutions: [{ node_id: 'a', field_path: 'parameters.texts', choice: 'source' }],
      };
      await m.commit('lane', doc('unseen')).expect(201);
      expect((await m.merge(door, pick).expect(409)).body.code).toBe(REVIEW_MOVED);
      expect((await m.headOf('main')).texts).toEqual(['main', 'base']);

      const source_version_id = (await m.headOf('lane')).version_id;
      expect((await m.merge(door, { ...pick, source_version_id }).expect(201)).body.status).toBe('merged');
      expect((await m.headOf('main')).texts).toEqual(['unseen', 'base']);
    });

    it('tells someone whose page sends picks without their versions to reload it', async () => {
      const m = await shown();
      await m.commit('main', doc('main')).expect(201);
      const resolutions = [{ node_id: 'a', field_path: 'parameters.texts', choice: 'source' }];
      const refused = await m.merge(door, { resolutions }).expect(400);
      expect(refused.body).toMatchObject({
        code: MERGE_VERSIONS_REQUIRED,
        detail:
          'Nothing was merged: this page is from before Sarati was updated. Reload it, then make your choices again.',
      });
      expect((await m.headOf('main')).texts).toEqual(['main', 'base']);
    });

    it('takes an empty list of picks as none', async () => {
      const m = await shown();
      expect((await m.merge(door, { resolutions: [] }).expect(201)).body.status).toBe('merged');
    });

    it('refuses a version that is no version id, rather than leaving it unchecked', async () => {
      const m = await shown();
      const refused = await m.merge(door, { source_version_id: '' });
      expect([400, 422]).toContain(refused.status);
      expect((await m.headOf('main')).texts).toEqual(['base', 'base']);
    });
  });
});
