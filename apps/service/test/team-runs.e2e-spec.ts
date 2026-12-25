import { createHash, randomBytes } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Client } from 'pg';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { OrgManagementService } from '../src/orgs/org-management.service';
import { RunsService } from '../src/runs/runs.service';
import { addMember, insertAccount, type Account } from './support/accounts';
import { listenOnLoopback } from './support/listen';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const SECRET_KEY = 'team-runs-e2e-secret-key-for-hs256-sessions';

interface Listed {
  id: string;
  run_id: string;
  status: string;
  source: string;
  triggered_by: { id: string; name: string | null; email: string | null };
}
interface Caller {
  label: string;
  token: string;
  org?: string;
}

describe('a team workspace’s runs, listed and opened (e2e, isolated DB, real sessions)', () => {
  let app: INestApplication;
  let db: Client;
  let ada: Account;
  let bo: Account;
  let cy: Account;
  let gone: Account;
  let team: string;
  let other: string;
  let workflowId: string;
  let personalWorkflowId: string;

  const http = (): ReturnType<typeof request> => request(app.getHttpServer());
  const as = ({ token, org }: Omit<Caller, 'label'>, r: request.Test): request.Test => {
    const authed = r.set('Authorization', `Bearer ${token}`);
    return org ? authed.set('X-Org-Id', org) : authed;
  };
  const inTeam = (who: Account): Omit<Caller, 'label'> => ({ token: who.session, org: team });
  const node = (id: string, node_type: string, parameters: Record<string, unknown>) => ({
    id,
    name: id,
    node_type,
    type_version: 1,
    parameters,
    position: { x: 0, y: 0 },
    metadata: {},
  });
  const doc = (name: string, first: Record<string, unknown>, step: Record<string, unknown>) => ({
    version: '1',
    name,
    description: '',
    nodes: [first, step],
    edges: [
      {
        id: 'e',
        source_node_id: first.id,
        source_port: 0,
        target_node_id: step.id,
        target_port: 0,
        port_type: 'main',
      },
    ],
    settings: { execution_order: 'v1', extra: {} },
    metadata: { engine: 'orchestr' },
  });
  const hook = node('hook', 'orchestr:webhook', {
    httpMethod: 'POST',
    path: 'nightly',
    authentication: 'none',
  });
  const nightly = doc('Nightly sync', hook, node('say', 'text.concat', { texts: ['synced'], separator: '' }));
  const asking = doc('Nightly sync', hook, node('ask', 'orchestr:wait_for_event', { topic: 'ok' }));

  const deploy = async (who: Omit<Caller, 'label'>): Promise<string> =>
    (await as(who, http().post('/api/deploy')).send({ workflow_json: nightly }).expect(201)).body
      .workflow_id as string;
  const start = (
    who: Omit<Caller, 'label'>,
    run_id: string,
    workflow_id: string,
    extra: Record<string, unknown> = {},
  ): request.Test =>
    as(who, http().post('/api/runs/from-ir')).send({ workflow_ir: nightly, workflow_id, run_id, ...extra });
  const list = async (who: Omit<Caller, 'label'>, workflow?: string): Promise<Listed[]> =>
    (
      await as(who, http().get(`/api/runs?limit=200${workflow ? `&workflow_id=${workflow}` : ''}`)).expect(
        200,
      )
    ).body.runs as Listed[];
  const opens = async (who: Omit<Caller, 'label'>, id: string): Promise<boolean> => {
    const { status, body } = await as(who, http().get(`/api/runs/${encodeURIComponent(id)}`));
    if (status === 403) expect(body.code).toBe('not_your_agents_run');
    else expect(status).toBe(200);
    return status === 200 && body.status !== 'not_found';
  };
  // Seeded, since no release issues a key for a shared workspace, whose keys hold permissions of their own.
  const keyOf = async (who: Account, org: string): Promise<string> => {
    const key = `ork_${randomBytes(20).toString('hex')}`;
    await db.query(
      `INSERT INTO api_keys (id, user_id, org_id, name, key_hash, prefix, scopes, created_at)
       VALUES (gen_random_uuid(), $1, $2, 'CI', $3, $4, '["workflow:read", "workflow:view"]'::json, now())`,
      [who.id, org, createHash('sha256').update(key).digest('hex'), key.slice(0, 12)],
    );
    return key;
  };

  beforeAll(async () => {
    const url = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: url });
    await db.connect();
    process.env.DATABASE_URL = url;
    process.env.PGBOSS_ENABLED = 'false';
    process.env.THROTTLE_LIMIT = '10000';
    process.env.MOCK_AUTH = 'false';
    process.env.LOCAL_AUTH_ENABLED = 'true';
    process.env.SECRET_KEY = SECRET_KEY;
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    await app.init();
    await listenOnLoopback(app);

    ada = await insertAccount(db, 'ada', SECRET_KEY);
    bo = await insertAccount(db, 'bo', SECRET_KEY);
    cy = await insertAccount(db, 'cy', SECRET_KEY);
    gone = await insertAccount(db, 'gone', SECRET_KEY);
    const orgs = app.get(OrgManagementService);
    team = (await orgs.createOrg(ada.id, 'Team')).id;
    other = (await orgs.createOrg(cy.id, 'Other')).id;
    for (const who of [bo, gone]) await addMember(db, team, who.id, 'member');
    await addMember(db, other, bo.id, 'member');

    workflowId = await deploy(inTeam(ada));
    personalWorkflowId = await deploy({ token: ada.session });
    await start(inTeam(ada), 'ada-run', workflowId).expect(201);
    await start(inTeam(bo), 'bo-run', workflowId).expect(201);
    await start(inTeam(gone), 'gone-run', workflowId).expect(201);
    await start({ token: ada.session }, 'ada-personal', personalWorkflowId).expect(201);
    await as(inTeam(ada), http().post('/api/runs/from-ir'))
      .send({ workflow_ir: nightly, run_id: 'ada-unsaved' })
      .expect(201);
    await start(inTeam(bo), 'bo-early', workflowId).expect(201);
    // As a run started before runs kept their workspace.
    await db.query(`UPDATE runtime_runs SET org_id = NULL WHERE run_id = 'bo-early'`);
    await http().post(`/api/hooks/${workflowId}/production`).send({ n: 1 }).expect(202);
    await as(inTeam(ada), http().delete(`/api/orgs/${team}/members/${gone.id}`)).expect(200);
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.end();
    process.env.DATABASE_URL = ADMIN_URL;
  });

  it('a member’s list holds every run of the workflow, newest first, a trigger’s included, and says whose each is', async () => {
    const runs = await list(inTeam(bo), workflowId);
    expect(
      runs.map((r) => [r.run_id.replace(/^[0-9a-f-]{36}$/, 'the hook'), r.source, r.triggered_by.id]),
    ).toEqual([
      ['the hook', 'webhook', ada.id],
      ['bo-early', 'manual', bo.id],
      ['gone-run', 'manual', gone.id],
      ['bo-run', 'manual', bo.id],
      ['ada-run', 'manual', ada.id],
    ]);
    expect(runs.find((r) => r.run_id === 'ada-run')).toMatchObject({
      id: `${ada.id}:ada-run`,
      triggered_by: { id: ada.id, name: ada.name, email: ada.email },
    });
    expect((await list(inTeam(ada), workflowId)).map((r) => r.id)).toEqual(runs.map((r) => r.id));
  });

  it('for every caller, the runs the list holds are exactly the runs they can open', async () => {
    const every = (await db.query<{ id: string }>(`SELECT id FROM runtime_runs ORDER BY id`)).rows.map(
      (r) => r.id,
    );
    expect(every).toHaveLength(7);
    const [adaTeamKey, boTeamKey, adaKey] = [
      await keyOf(ada, team),
      await keyOf(bo, team),
      await keyOf(ada, ada.personalOrg),
    ];
    const suffixes = (ids: string[]): string[] =>
      ids
        .map((id) => id.slice(37))
        .map((id) => (/^[0-9a-f-]{36}$/.test(id) ? 'the hook' : id))
        .sort();
    const callers: Array<Caller & { sees: string[] }> = [
      {
        label: 'Ada in the team',
        ...inTeam(ada),
        sees: ['ada-personal', 'ada-run', 'ada-unsaved', 'bo-early', 'bo-run', 'gone-run', 'the hook'],
      },
      {
        label: 'Bo in the team',
        ...inTeam(bo),
        sees: ['ada-run', 'bo-early', 'bo-run', 'gone-run', 'the hook'],
      },
      { label: 'Bo in another workspace', token: bo.session, org: other, sees: ['bo-early', 'bo-run'] },
      { label: 'Bo in their own workspace', token: bo.session, sees: ['bo-early', 'bo-run'] },
      { label: 'someone in another workspace', token: cy.session, org: other, sees: [] },
      { label: 'someone who left', token: gone.session, sees: [] },
      // People and a trigger started all of these, and a team's key sees only what its person's keys and agents did.
      { label: 'Ada’s team key', token: adaTeamKey, sees: [] },
      { label: 'Bo’s team key', token: boTeamKey, sees: [] },
      { label: 'Ada’s personal key', token: adaKey, sees: ['ada-personal'] },
    ];
    for (const { label, sees, ...who } of callers) {
      const listed = (await list(who)).map((r) => r.id);
      const opened: string[] = [];
      for (const id of every) if (await opens(who, id)) opened.push(id);
      expect({ label, sees: suffixes(listed) }).toEqual({ label, sees });
      expect({ label, opened: opened.sort() }).toEqual({ label, opened: [...listed].sort() });
    }
  });

  describe('behind 60 newer deliveries', () => {
    const page = async (who: Omit<Caller, 'label'>, query: string): Promise<string[]> =>
      (
        await as(who, http().get(`/api/runs?workflow_id=${workflowId}&limit=50${query}`)).expect(200)
      ).body.runs.map((r: Listed) => r.run_id);

    beforeAll(() =>
      db.query(
        `INSERT INTO runtime_runs (id, run_id, user_id, plan_id, workflow_id, org_id, status, source, started_at, finished_at)
         SELECT $1::uuid || ':delivery-' || n, 'delivery-' || n, $1::uuid, 'p', $2, $3, 'completed', 'webhook', now() + n * interval '1 second', now()
           FROM generate_series(1, 60) n`,
        [ada.id, workflowId, team],
      ),
    );
    afterAll(() => db.query(`DELETE FROM runtime_runs WHERE run_id LIKE 'delivery-%'`));

    it('the runs a member started are listed on their own, without what a trigger of theirs started', async () => {
      expect(await page(inTeam(bo), '')).not.toContain('bo-run');
      expect(await page(inTeam(bo), '&started_by=me')).toEqual(['bo-early', 'bo-run']);
      expect(await page(inTeam(ada), '&started_by=me')).toEqual(['ada-run']);
      const refused = await as(inTeam(bo), http().get('/api/runs?started_by=ada')).expect(400);
      expect(refused.body.detail).toBe("started_by must be 'me'");
    });

    it('a link’s run is found by either id, a teammate’s too, and only by who can open it', async () => {
      const byId = `&run=${encodeURIComponent(`${ada.id}:ada-run`)}`;
      for (const link of ['&run=ada-run', byId]) {
        expect(await page(inTeam(bo), link)).toEqual(['ada-run']);
        expect(await page({ token: cy.session }, link)).toEqual([]);
      }
      expect(await page(inTeam(bo), '&run=long-gone')).toEqual([]);
    });
  });

  it('someone outside the workspace is refused naming it, and gets nothing naming its workflow', async () => {
    for (const who of [cy, gone]) {
      await as(inTeam(who), http().get(`/api/runs?workflow_id=${workflowId}`)).expect(403);
      expect(await list({ token: who.session }, workflowId)).toEqual([]);
    }
  });

  it('the handle a member’s list gives cancels a teammate’s run and answers its wait; the bare run id finds neither', async () => {
    const parked = ['to-answer', 'to-cancel'].map((run_id) =>
      start(inTeam(ada), run_id, workflowId, { workflow_ir: asking }).then((r) => r),
    );
    const waiting = async (): Promise<Map<string, string>> =>
      new Map(
        (await list(inTeam(bo), workflowId))
          .filter((r) => r.status === 'waiting')
          .map((r) => [r.run_id, encodeURIComponent(r.id)]),
      );
    try {
      let handles = await waiting();
      for (let i = 0; i < 100 && handles.size < 2; i++) {
        await new Promise((r) => setTimeout(r, 50));
        handles = await waiting();
      }
      expect([...handles.keys()].sort()).toEqual(['to-answer', 'to-cancel']);
      const answer = { topic: 'ok', payload: { decision: 'approved' } };
      await as(inTeam(bo), http().post('/api/runs/to-answer/events')).send(answer).expect(404);
      await as(inTeam(bo), http().post('/api/runs/to-cancel/cancel')).expect(404);

      await as(inTeam(bo), http().post(`/api/runs/${handles.get('to-answer')}/events`))
        .send(answer)
        .expect(200);
      await as(inTeam(bo), http().post(`/api/runs/${handles.get('to-cancel')}/cancel`)).expect(200);
      expect((await Promise.all(parked)).map((r) => r.status)).toEqual([201, 409]);
    } finally {
      // A run left parked holds its caller's request open, and the app's close waits for it.
      for (const id of ['to-answer', 'to-cancel'])
        await as(inTeam(ada), http().post(`/api/runs/${id}/cancel`));
    }
  }, 30_000);

  it('cancelling takes the right to edit: a viewer reads a waiting run but cancels none there, their own included, until that right is theirs', async () => {
    const roleOfBo = (role: string) =>
      db.query(`UPDATE org_members SET role = $1 WHERE org_id = $2 AND user_id = $3`, [role, team, bo.id]);
    const parked = [
      start(inTeam(ada), 'ada-waits', workflowId, { workflow_ir: asking }).then((r) => r),
      start(inTeam(bo), 'bo-waits', workflowId, { workflow_ir: asking }).then((r) => r),
    ];
    const ids = [`${ada.id}:ada-waits`, `${bo.id}:bo-waits`];
    const cancel = (id: string) => as(inTeam(bo), http().post(`/api/runs/${encodeURIComponent(id)}/cancel`));
    const statuses = async (): Promise<string[]> =>
      (
        await db.query<{ status: string }>(
          `SELECT status FROM runtime_runs WHERE id = ANY($1) ORDER BY run_id`,
          [ids],
        )
      ).rows.map(({ status }) => status);
    try {
      for (let i = 0; i < 100 && (await statuses()).join() !== 'waiting,waiting'; i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      await roleOfBo('viewer');
      for (const id of ids) {
        expect(await opens(inTeam(bo), id)).toBe(true);
        const refused = await cancel(id).expect(403);
        expect(refused.body).toMatchObject({
          code: 'may_not_cancel',
          detail: expect.stringMatching(/^You can see this run but not cancel it/),
        });
      }
      expect(await statuses()).toEqual(['waiting', 'waiting']);
      await cancel(`${cy.id}:never`).expect(404);

      await roleOfBo('member');
      for (const id of ids) expect((await cancel(id).expect(200)).body).toEqual({ status: 'cancelled' });
      expect(await statuses()).toEqual(['cancelled', 'cancelled']);
      expect((await Promise.all(parked)).map((r) => r.status)).toEqual([409, 409]);
    } finally {
      await roleOfBo('member');
      for (const id of ids) await as(inTeam(ada), http().post(`/api/runs/${encodeURIComponent(id)}/cancel`));
    }
  }, 30_000);

  it('a member’s sample data stays their own run’s, never a teammate’s newer one', async () => {
    const sample = await as(inTeam(bo), http().get(`/api/runs/samples?workflow_id=${workflowId}`)).expect(
      200,
    );
    expect(sample.body.sample.run_id).toBe('bo-early');
    expect(await app.get(RunsService).latestRunOutputs(cy.id, workflowId)).toBeNull();
  });
});
