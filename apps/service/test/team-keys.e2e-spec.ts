import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';

import type { INestApplication } from '@nestjs/common';
import { Client } from 'pg';
import request from 'supertest';

import { GRANTABLE_SCOPES, TEAM_ONLY_SCOPE, TEAM_SCOPES } from '../src/auth/scopes';
import { OrgManagementService } from '../src/orgs/org-management.service';
import { addMember, insertAccount, type Account } from './support/accounts';
import { insertAgent, insertApiKey, keyHash } from './support/api-keys';
import { bootDeletionApp, deployAs, webhookDoc } from './support/deletion-harness';
import { callWithKey, withKey, type ToolAnswer } from './support/mcp-key';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const SECRET_KEY = 'team-keys-e2e-secret-key-long-enough';
const EVERYTHING = [...GRANTABLE_SCOPES, ...Object.keys(TEAM_SCOPES)];

/** Every route of the running service a team key may use; anything not here is refused, whatever it holds. */
const OPEN = [
  'ALL /mcp',
  'GET /api/compose/catalog',
  'GET /api/node-types',
  'GET /api/node-types/:nodeType',
  'GET /api/runs',
  'GET /api/runs/:runId',
  'GET /api/runs/:runId/step-output',
  'GET /api/triggers/catalog',
  'GET /api/workflows',
  'GET /api/workflows/:workflowId',
  'GET /api/workflows/:workflowId/branches',
  'GET /api/workflows/:workflowId/branches/:branchName/head',
  'GET /api/workflows/:workflowId/config',
  'GET /api/workflows/:workflowId/diff',
  'GET /api/workflows/:workflowId/reviews',
  'GET /api/workflows/:workflowId/reviews/:reviewId',
  'GET /api/workflows/:workflowId/versions',
  'GET /api/workflows/:workflowId/versions/:versionNumber',
  'GET /api/workflows/callable',
  'PATCH /api/workflows/:workflowId/layout',
  'POST /api/runs/:runId/loop-rounds',
  'POST /api/workflows/:workflowId/branches',
  'POST /api/workflows/:workflowId/commit',
  'POST /api/workflows/:workflowId/invoke',
  'POST /api/workflows/:workflowId/reviews',
  'POST /api/workflows/:workflowId/reviews/:reviewId/comments',
];

interface Route {
  path: string;
  methods: Record<string, boolean>;
}

/** What a key or agent of a shared workspace may do: read, and propose. Its rows are written here, since no release issues one yet. */
describe('a team workspace’s keys and agents can only propose (e2e, real MCP client, isolated DB)', () => {
  let app: INestApplication;
  let db: Client;
  let baseUrl = '';
  let owner: Account;
  let member: Account;
  let viewer: Account;
  let team = '';
  let workflowId = '';

  const http = (): ReturnType<typeof request> => request(app.getHttpServer());
  const as = (bearer: string, r: request.Test): request.Test => r.set('Authorization', `Bearer ${bearer}`);
  const keyOf = (who: Account, scopes?: string[], orgId = team): Promise<string> =>
    insertApiKey(db, who.id, orgId, { scopes });
  const tool = (key: string, name: string, args: Record<string, unknown>): Promise<ToolAnswer> =>
    callWithKey(baseUrl, key, name, args);
  const said = (answer: ToolAnswer): string => answer.content[0]?.text ?? '';
  const changed = (text: string): Record<string, unknown> => {
    const doc = webhookDoc('team flow') as { nodes: { id: string; parameters: Record<string, unknown> }[] };
    doc.nodes[1]!.parameters = { texts: [text] };
    return doc;
  };
  const mainHead = async (): Promise<string> =>
    (
      await db.query<{ id: string }>(
        `SELECT head_version_id AS id FROM workflow_branches WHERE workflow_id = $1 AND is_default`,
        [workflowId],
      )
    ).rows[0]!.id;

  beforeAll(async () => {
    process.env.DATABASE_URL = await createE2eDatabase(ADMIN_URL);
    process.env.PGBOSS_ENABLED = 'false';
    process.env.MOCK_AUTH = 'false';
    process.env.LOCAL_AUTH_ENABLED = 'true';
    process.env.SECRET_KEY = SECRET_KEY;
    // Agent sign-in is on, and its tokens are for `/mcp` there: what `insertAgent` writes.
    process.env.PUBLIC_BASE_URL = 'http://127.0.0.1';
    db = new Client({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    [owner, member, viewer] = [
      await insertAccount(db, 'owner', SECRET_KEY),
      await insertAccount(db, 'member', SECRET_KEY),
      await insertAccount(db, 'viewer', SECRET_KEY),
    ];
    app = await bootDeletionApp([]);
    baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    team = (await app.get(OrgManagementService).createOrg(owner.id, 'Team')).id;
    await addMember(db, team, member.id, 'member');
    await addMember(db, team, viewer.id, 'viewer');
    workflowId = await deployAs(app, owner.session, team, 'team flow');
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db.end();
    process.env.DATABASE_URL = ADMIN_URL;
    delete process.env.PUBLIC_BASE_URL;
  }, 60_000);

  it('is refused every route but these, before its scopes are asked about, though it holds every scope and its person owns the workspace', async () => {
    const key = await keyOf(owner, EVERYTHING);
    const { stack } = (app.getHttpAdapter().getInstance() as { router: { stack: { route?: Route }[] } })
      .router;
    const open: string[] = [];
    let closed = 0;
    for (const { route } of stack) {
      if (!route) continue;
      const methods = Object.keys(route.methods).filter((method) => method !== '_all');
      const method = methods.length > 1 ? 'post' : methods[0]!;
      const url = route.path.replace(/:\w+/g, randomUUID());
      const send = (): request.Test => http()[method as 'get'](url).send({});
      const anonymous = await send();
      if (anonymous.status !== 401 || anonymous.body.code !== 'no_credentials') continue;
      const answer = await as(key, send());
      if (answer.body.code !== 'closed_to_team_keys') {
        open.push(`${methods.length > 1 ? 'ALL' : method.toUpperCase()} ${route.path}`);
        continue;
      }
      closed += 1;
      expect([route.path, answer.status, answer.headers['www-authenticate']]).toEqual([
        route.path,
        403,
        undefined,
      ]);
    }
    expect(open.sort()).toEqual(OPEN);
    expect(closed).toBeGreaterThan(100);
  }, 60_000);

  it('holds nothing when its row names no scope, and no more than a team key may, by names no earlier release knows', async () => {
    await as(await keyOf(owner), http().get('/api/workflows')).expect(403);
    const { rows } = await db.query<{ id: string }>(
      `SELECT id FROM organizations WHERE personal_owner_id = $1`,
      [owner.id],
    );
    await as(await keyOf(owner, undefined, rows[0]!.id), http().get('/api/workflows')).expect(200);

    const beyond = await keyOf(owner, [...GRANTABLE_SCOPES]);
    const { body } = await as(beyond, http().get('/api/workflows')).expect(403);
    expect(body.detail).toBe('This API key is missing the "workflow:view" scope.');
    await as(beyond, http().post('/mcp').send({})).expect(403);
  });

  it('runs a workflow dry and never for real, though its row names the scope that takes', async () => {
    const key = await keyOf(member, EVERYTHING);
    const dry = await tool(key, 'orchestr_test_workflow', { workflow_id: workflowId });
    expect(dry.structuredContent).toMatchObject({ dry_run: true });
    expect(dry.structuredContent).not.toHaveProperty('confirmation_token');

    const real = await tool(key, 'orchestr_test_workflow', {
      workflow_id: workflowId,
      dry_run: false,
      confirmation_token: dry.structuredContent?.confirmation_token ?? 'none',
    });
    expect([real.isError, said(real)]).toEqual([
      true,
      expect.stringContaining('firing for real needs the "run:execute" scope'),
    ]);
    const { rows } = await db.query(
      `SELECT DISTINCT dry_run FROM runtime_runs WHERE user_id = $1 AND workflow_id = $2`,
      [member.id, workflowId],
    );
    expect(rows).toEqual([{ dry_run: true }]);
  });

  it('has a permission of its own, to use its person’s accounts in a dry run, that nobody is offered or given in their personal workspace', async () => {
    const published = await http().get('/.well-known/oauth-protected-resource').expect(200);
    expect(published.body.scopes_supported).toEqual(expect.arrayContaining(['run:dry']));
    expect(published.body.scopes_supported).not.toContain(TEAM_ONLY_SCOPE);

    for (const scope of Object.keys(TEAM_SCOPES)) {
      const refused = await as(owner.session, http().post('/api/api-keys'))
        .send({ name: 'mine', scopes: ['run:dry', scope] })
        .expect(400);
      expect(refused.body.detail).toMatch(new RegExp(`^Only for a team workspace: ${scope}\\.`));
    }
  });

  it('is offered every MCP tool its scopes reach', async () => {
    const names = async (scopes: string[]): Promise<string[]> =>
      withKey(baseUrl, await keyOf(member, scopes), async (client) =>
        (await client.listTools()).tools.map((one) => one.name),
      );
    expect(await names(EVERYTHING)).toHaveLength(15);
    expect(await names(['workflow:view'])).not.toContain('orchestr_commit');
  });

  it('commits to a branch and opens a review of it, and is refused the default branch there, as a key and as a connected agent', async () => {
    for (const bearer of [
      await keyOf(member, EVERYTHING),
      (await insertAgent(db, member.id, team, { scopes: EVERYTHING })).token,
    ]) {
      const branch = `proposal-${randomUUID().slice(0, 8)}`;
      const base = { workflow_id: workflowId, base_version_id: await mainHead() };
      const made = await tool(bearer, 'orchestr_create_branch', { workflow_id: workflowId, name: branch });
      expect([made.isError, said(made)]).toEqual([undefined, expect.any(String)]);
      const commit = (to: string): Promise<ToolAnswer> =>
        tool(bearer, 'orchestr_commit', { ...base, branch: to, workflow_ir: changed(branch) });

      const refused = await commit('main');
      expect(refused.isError).toBe(true);
      expect(said(refused)).toContain(
        "can't change 'main' themselves — create a branch, commit there, and open a review",
      );
      expect((await commit(branch)).structuredContent).toMatchObject({ branch, no_changes: false });
      const review = await tool(bearer, 'orchestr_open_review', {
        workflow_id: workflowId,
        source_branch: branch,
        target_branch: 'main',
        title: branch,
      });
      expect(review.structuredContent).toMatchObject({ source_branch: branch, target_branch: 'main' });
      expect(await mainHead()).toBe(base.base_version_id);
    }
  }, 30_000);

  it('is told the same over REST, protected or not, while the branch it made takes its commit and its layout', async () => {
    const key = await keyOf(member, EVERYTHING);
    const at = `/api/workflows/${workflowId}`;
    const positions = { shape: { x: 900, y: 900 } };
    const main = await mainHead();
    const commit = (branch: string): request.Test =>
      as(key, http().post(`${at}/commit`)).send({
        workflow_ir: changed('over REST'),
        branch,
        base_version_id: main,
      });
    const layout = (branch?: string): request.Test =>
      as(key, http().patch(`${at}/layout`)).send({ branch, positions });
    await as(key, http().post(`${at}/branches`))
      .send({ name: 'rest' })
      .expect(201);

    for (const isProtected of [false, true]) {
      await db.query(`UPDATE workflow_branches SET is_protected = $2 WHERE workflow_id = $1 AND is_default`, [
        workflowId,
        isProtected,
      ]);
      for (const refused of [commit('main'), layout('main'), layout()]) {
        expect((await refused.expect(403)).body.code).toBe('propose_only');
      }
    }
    await db.query(`UPDATE workflow_branches SET is_protected = false WHERE workflow_id = $1`, [workflowId]);
    const { rows } = await db.query<{ ir: string }>(
      `SELECT workflow_ir::text AS ir FROM workflow_versions WHERE id = $1`,
      [main],
    );
    expect(rows[0]!.ir).not.toContain('900');

    await commit('rest').expect(201);
    expect((await layout('rest').expect(200)).body).toEqual({ updated: 1 });
  });

  it('saves to a branch its person made, signed in or by another key, and to no one else’s, nor to one that doesn’t say', async () => {
    const key = await keyOf(member, EVERYTHING);
    const at = `/api/workflows/${workflowId}`;
    const main = await mainHead();
    const make = (bearer: string, name: string): request.Test =>
      as(bearer, http().post(`${at}/branches`).set('X-Org-Id', team))
        .send({ name })
        .expect(201);
    const commit = (branch: string): request.Test =>
      as(key, http().post(`${at}/commit`)).send({
        workflow_ir: changed(`on ${branch}`),
        branch,
        base_version_id: main,
      });
    const layout = (branch: string): request.Test =>
      as(key, http().patch(`${at}/layout`)).send({ branch, positions: { shape: { x: 1, y: 1 } } });
    await make(owner.session, 'theirs');
    await make(owner.session, 'nobody-says');
    await db.query(`UPDATE workflow_branches SET created_by = NULL WHERE name = 'nobody-says'`);

    for (const branch of ['theirs', 'nobody-says']) {
      for (const refused of [commit(branch), layout(branch)]) {
        const { body } = await refused.expect(403);
        expect(body).toMatchObject({ code: 'not_your_branch' });
        expect(body.detail).toContain('Create a branch of your own');
      }
      const refused = await tool(key, 'orchestr_commit', {
        workflow_id: workflowId,
        branch,
        base_version_id: main,
        workflow_ir: changed(branch),
      });
      expect([refused.isError, said(refused)]).toEqual([
        true,
        expect.stringContaining('Create a branch of your own'),
      ]);
    }
    const untouched = await db.query(
      `SELECT 1 FROM workflow_branches WHERE name IN ('theirs', 'nobody-says') AND head_version_id <> $1`,
      [main],
    );
    expect(untouched.rows).toEqual([]);

    await make(member.session, 'signed-in');
    await make(await keyOf(member, EVERYTHING), 'other-key');
    for (const branch of ['signed-in', 'other-key']) {
      await commit(branch).expect(201);
      await layout(branch).expect(200);
    }
  });

  it('is named by the event of its commit, as an agent is, while a person’s names them alone', async () => {
    const agent = await insertAgent(db, member.id, team, { scopes: EVERYTHING });
    const key = await keyOf(member, EVERYTHING);
    const { rows: keys } = await db.query<{ id: string }>(`SELECT id FROM api_keys WHERE key_hash = $1`, [
      keyHash(key),
    ]);
    const main = await mainHead();
    const committed = async (bearer: string, branch: string): Promise<unknown> => {
      await as(member.session, http().post(`/api/workflows/${workflowId}/branches`).set('X-Org-Id', team))
        .send({ name: branch })
        .expect(201);
      const send = { workflow_ir: changed(branch), branch, base_version_id: main };
      if (bearer === member.session)
        await as(bearer, http().post(`/api/workflows/${workflowId}/commit`).set('X-Org-Id', team))
          .send(send)
          .expect(201);
      else
        expect((await tool(bearer, 'orchestr_commit', { workflow_id: workflowId, ...send })).isError).toBe(
          undefined,
        );
      const { rows } = await db.query(
        `SELECT actor_type, actor_user_id, payload ->> 'credential_id' AS credential FROM domain_events
          WHERE type = 'workflow.committed' AND payload ->> 'branch' = $1`,
        [branch],
      );
      return rows;
    };
    const by = (actor_type: string, credential: string | null) => [
      { actor_type, actor_user_id: member.id, credential },
    ];
    expect(await committed(member.session, 'by-hand')).toEqual(by('user', null));
    expect(await committed(key, 'by-key')).toEqual(by('api_key', keys[0]!.id));
    expect(await committed(agent.token, 'by-agent')).toEqual(by('agent', agent.id));
  });

  it('is told in the list that a trigger failed, not what its app answered, which its person and a personal key are', async () => {
    const answered = 'vendor-said-8815: no mailbox jo@example.com';
    const listed = async (bearer: string, id: string): Promise<Record<string, unknown>[]> => {
      const { body } = await as(bearer, http().get('/api/workflows')).expect(200);
      return body.workflows.find((wf: { id: string }) => wf.id === id).triggers;
    };
    const failing = async (id: string): Promise<void> => {
      const { rowCount } = await db.query(
        `UPDATE runtime_trigger_activations SET last_error = $2 WHERE workflow_id = $1`,
        [id, answered],
      );
      expect(rowCount).toBe(1);
    };
    const own = await deployAs(app, member.session, member.personalOrg, 'own flow');
    await failing(own);
    await failing(workflowId);
    try {
      const shown = expect.objectContaining({ status: 'error', last_error: answered });
      expect(await listed(await keyOf(member, ['workflow:read'], member.personalOrg), own)).toEqual([shown]);
      const { body } = await as(owner.session, http().get('/api/workflows'))
        .set('X-Org-Id', team)
        .expect(200);
      expect(body.workflows[0].triggers).toEqual([shown]);

      const [told] = await listed(await keyOf(owner, EVERYTHING), workflowId);
      expect(told).toMatchObject({ status: 'error', active: true, environment: 'production' });
      expect(told).not.toHaveProperty('last_error');
      expect(JSON.stringify(told)).not.toContain('vendor-said');
      const { token } = await insertAgent(db, owner.id, team, { scopes: EVERYTHING });
      const byTool = await tool(token, 'orchestr_list_workflows', {});
      expect(byTool.structuredContent).toMatchObject({ workflows: [{ id: workflowId }] });
      expect(JSON.stringify(byTool)).not.toContain('vendor-said');
    } finally {
      await db.query(`UPDATE runtime_trigger_activations SET last_error = NULL`);
    }
  });

  it('only reads when its person may only read', async () => {
    const key = await keyOf(viewer, EVERYTHING);
    const at = `/api/workflows/${workflowId}`;
    await as(key, http().get(at)).expect(200);
    for (const refused of [
      as(key, http().post(`${at}/branches`)).send({ name: 'viewer' }),
      as(key, http().post(`${at}/commit`)).send({ workflow_ir: changed('viewer'), branch: 'rest' }),
      as(key, http().patch(`${at}/layout`)).send({ branch: 'rest', positions: { shape: { x: 1, y: 1 } } }),
    ]) {
      expect((await refused.expect(403)).body.detail).toBe('Not authorised to write this workflow');
    }
    const created = await tool(key, 'orchestr_create_workflow', {
      name: 'viewer',
      workflow_ir: changed('v'),
    });
    expect([created.isError, said(created)]).toEqual([
      true,
      expect.stringContaining('Not authorised to create workflows'),
    ]);
  });

  it('creates a workflow whose first version nobody has to review and nothing can start, and changes it only on a branch from then on', async () => {
    const key = await keyOf(member, EVERYTHING);
    const created = await tool(key, 'orchestr_create_workflow', {
      name: 'made by an agent',
      workflow_ir: changed('first'),
    });
    expect(created.structuredContent).toMatchObject({ branch: 'main', version_number: 1, is_live: false });
    const { workflow_id: made, version_id: first } = created.structuredContent as Record<string, string>;

    const again = await tool(key, 'orchestr_commit', {
      workflow_id: made,
      branch: 'main',
      base_version_id: first,
      workflow_ir: changed('second'),
    });
    expect([again.isError, said(again)]).toEqual([true, expect.stringContaining("can't change 'main'")]);

    expect(
      (await db.query(`SELECT 1 FROM workflow_env_pointers WHERE workflow_id = $1`, [made])).rowCount,
    ).toBe(0);
    const invoked = await as(key, http().post(`/api/workflows/${made}/invoke`)).send({ input: {} });
    expect(invoked.status).toBeGreaterThanOrEqual(400);
    expect((await db.query(`SELECT 1 FROM runtime_runs WHERE workflow_id = $1`, [made])).rowCount).toBe(0);
  });

  it('gets back only its own answer to an Idempotency-Key, and learns nothing of another’s', async () => {
    const [mine, other] = [await keyOf(member, EVERYTHING), await keyOf(member, EVERYTHING)];
    const branch = (bearer: string, attempt: string, name: string): request.Test =>
      as(bearer, http().post(`/api/workflows/${workflowId}/branches`))
        .set('X-Org-Id', team)
        .set('Idempotency-Key', attempt)
        .send({ name });
    const taken = async (r: request.Test): Promise<void> => {
      const { body } = await r.expect(422);
      expect(body).toEqual({ detail: expect.any(String), code: 'idempotency_key_taken' });
      expect(body.detail).not.toContain(workflowId);
    };

    const made = await branch(mine, 'attempt-1', 'once').expect(201);
    expect((await branch(mine, 'attempt-1', 'once').expect(201)).body).toEqual(made.body);
    await taken(branch(other, 'attempt-1', 'once'));
    await taken(
      as(other, http().post(`/api/workflows/${workflowId}/commit`)).set('Idempotency-Key', 'attempt-1'),
    );

    await branch(member.session, 'attempt-2', 'by hand').expect(201);
    await taken(branch(mine, 'attempt-2', 'by hand'));

    // As a release from before `made_by` keeps it: a personal key is answered as that release would, a team key isn't.
    await db.query(`UPDATE idempotency_keys SET made_by = NULL WHERE user_id = $1`, [member.id]);
    await taken(branch(mine, 'attempt-1', 'once'));
    const personal = await keyOf(member, ['workflow:write'], member.personalOrg);
    await as(personal, http().post(`/api/workflows/${workflowId}/branches`))
      .set('Idempotency-Key', 'attempt-1')
      .send({ name: 'once' })
      .expect(201);
  });
});
