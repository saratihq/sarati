import type { AddressInfo } from 'node:net';

import type { INestApplication } from '@nestjs/common';
import { Client } from 'pg';
import request from 'supertest';

import { TEAM_SCOPES } from '../src/auth/scopes';
import { addMember, insertAccount, type Account } from './support/accounts';
import { insertAgent, insertApiKey } from './support/api-keys';
import { bootDeletionApp, deployAs, webhookDoc } from './support/deletion-harness';
import { lockProbes } from './support/lock-probes';
import { callWithKey } from './support/mcp-key';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const SECRET_KEY = 'own-agents-work-e2e-secret-key-long-enough';
const OWN_AGENT = [409, 'own_agents_work'];
const OWN_REVIEW = [409, 'self_approval_blocked'];
const APPROVED = [201, false];
const APPROVED_AS_NOBODY_ELSE_COULD = [201, true];

const docSaying = (text: string): Record<string, unknown> => {
  const doc = webhookDoc('shared') as { nodes: { parameters: Record<string, unknown> }[] };
  doc.nodes[1]!.parameters = { texts: [text] };
  return doc;
};

/** One team: its workflow, whose main is protected, and who is in it. */
interface Team {
  org: string;
  workflow: string;
  people: Account[];
}

/** Nobody approves what their own agent or key made while somebody else can, and nobody is ever locked out (constitution #15). */
describe('who may approve an agent’s work (e2e, real MCP client, isolated DB)', () => {
  let app: INestApplication;
  let db: Client;
  let baseUrl = '';
  const probes = lockProbes(
    () => app,
    () => db,
  );

  const http = (): ReturnType<typeof request> => request(app.getHttpServer());
  const as = (bearer: string, r: request.Test, org: string): request.Test =>
    r.set('X-Org-Id', org).set('Authorization', `Bearer ${bearer}`);

  /** A team of these roles, the first its owner. */
  const teamOf = async (...roles: ('owner' | 'member' | 'viewer')[]): Promise<Team> => {
    const people: Account[] = [];
    for (const role of roles) people.push(await insertAccount(db, role, SECRET_KEY));
    const owner = people[0]!;
    const { body } = await as(owner.session, http().post('/api/orgs'), owner.personalOrg)
      .send({ name: 'Team' })
      .expect(201);
    const org = body.id as string;
    for (const [i, person] of people.entries()) if (i > 0) await addMember(db, org, person.id, roles[i]!);
    return { org, people, workflow: await protectedWorkflow(owner, org) };
  };
  const protectedWorkflow = async (owner: Account, org: string): Promise<string> => {
    const id = await deployAs(app, owner.session, org, 'shared');
    await as(owner.session, http().patch(`/api/workflows/${id}/branches/main/protection`), org)
      .send({ is_protected: true })
      .expect(200);
    return id;
  };
  const keyOf = (who: Account, org: string): Promise<string> =>
    insertApiKey(db, who.id, org, { scopes: Object.keys(TEAM_SCOPES), name: 'Nightly' });

  const branch = async ({ org, workflow }: Team, bearer: string, name: string): Promise<void> => {
    await as(bearer, http().post(`/api/workflows/${workflow}/branches`), org)
      .send({ name })
      .expect(201);
  };
  const headOf = async ({ org, workflow, people }: Team, name: string): Promise<string> =>
    (
      await as(
        people[0]!.session,
        http().get(`/api/workflows/${workflow}/branches/${name}/head`),
        org,
      ).expect(200)
    ).body.head.version_id as string;
  /** Saves `text` to the branch; answers the version. */
  const save = async (team: Team, bearer: string, name: string, text: string): Promise<string> => {
    await as(bearer, http().post(`/api/workflows/${team.workflow}/commit`), team.org)
      .send({ workflow_ir: docSaying(text), branch: name, base_version_id: await headOf(team, name) })
      .expect(201);
    return headOf(team, name);
  };
  const open = async ({ org, workflow }: Team, bearer: string, source: string): Promise<string> =>
    (
      await as(bearer, http().post(`/api/workflows/${workflow}/reviews`), org)
        .send({ source_branch: source, title: source })
        .expect(201)
    ).body.id as string;
  const post = ({ org, workflow }: Team, who: Account, review: string, what: string): request.Test =>
    as(who.session, http().post(`/api/workflows/${workflow}/reviews/${review}/${what}`), org);

  /** What approving answers: the refusal's code, or whether the approval stands only because nobody else could. */
  const approve = async (team: Team, who: Account, review: string): Promise<unknown[]> => {
    const { status, body } = await post(team, who, review, 'approve').send({ decision: 'approved' });
    return [status, status === 201 ? body.nobody_else_could : body.code];
  };
  const merge = async (team: Team, who: Account, review: string): Promise<unknown[]> => {
    const { status, body } = await post(team, who, review, 'merge').send({});
    return [status, body.status ?? body.code];
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = await createE2eDatabase(ADMIN_URL);
    process.env.PGBOSS_ENABLED = 'false';
    process.env.MOCK_AUTH = 'false';
    process.env.LOCAL_AUTH_ENABLED = 'true';
    process.env.SECRET_KEY = SECRET_KEY;
    process.env.PUBLIC_BASE_URL = 'http://127.0.0.1';
    db = new Client({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    app = await bootDeletionApp([]);
    baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db.end();
    process.env.DATABASE_URL = ADMIN_URL;
    delete process.env.PUBLIC_BASE_URL;
  }, 60_000);

  it('a key’s person can’t approve what it made, whoever opened the review, but whoever opened it can', async () => {
    const team = await teamOf('owner', 'member');
    const [sam, priya] = team.people as [Account, Account];
    const key = await keyOf(priya, team.org);
    await branch(team, key, 'lane');
    await save(team, key, 'lane', 'by a key');
    const review = await open(team, sam.session, 'lane');
    const refused = await post(team, priya, review, 'approve').send({ decision: 'approved' }).expect(409);
    expect(refused.body).toMatchObject({
      code: 'own_agents_work',
      detail: expect.stringContaining('Your agent or API key made part of this change'),
    });
    expect(await merge(team, priya, review)).toEqual([400, undefined]);
    expect(await approve(team, sam, review)).toEqual(APPROVED);
    expect(await merge(team, priya, review)).toEqual([201, 'merged']);
  });

  it('they may ask their agent for changes, and since they can’t approve themselves, somebody else’s next approval clears it', async () => {
    const team = await teamOf('owner', 'member', 'member');
    const [sam, priya, ana] = team.people as [Account, Account, Account];
    const key = await keyOf(priya, team.org);
    await branch(team, key, 'lane');
    await save(team, key, 'lane', 'by a key');
    const review = await open(team, sam.session, 'lane');
    const detail = async (): Promise<Record<string, unknown>> =>
      (
        await as(
          ana.session,
          http().get(`/api/workflows/${team.workflow}/reviews/${review}`),
          team.org,
        ).expect(200)
      ).body;
    const askForChanges = (who: Account): Promise<unknown> =>
      post(team, who, review, 'approve').send({ decision: 'rejected' }).expect(201);

    await askForChanges(priya);
    expect(await detail()).toMatchObject({
      status: 'rejected',
      changes_requested_by: [{ reviewer_name: priya.name, is_author: false, is_own_agents_work: true }],
    });
    const second = await as(key, http().post(`/api/workflows/${team.workflow}/reviews`), team.org)
      .send({ source_branch: 'lane', title: 'again' })
      .expect(409);
    expect(second.body.detail).toContain(
      `${priya.name} asked for changes on their own work. Fix 'lane' and get it approved`,
    );

    await save(team, key, 'lane', 'fixed by the key');
    expect(await approve(team, ana, review)).toEqual(APPROVED);
    const answered = {
      status: 'approved',
      changes_requested_by: [],
      approvals: [
        { reviewer_name: priya.name, decision: 'rejected', lapsed: 'replaced' },
        { reviewer_name: ana.name, decision: 'approved', lapsed: null },
      ],
    };
    expect(await detail()).toMatchObject(answered);

    // Anybody else's request still waits for their own approval.
    await askForChanges(ana);
    expect(await approve(team, sam, review)).toEqual(APPROVED);
    expect(await detail()).toMatchObject({
      status: 'rejected',
      changes_requested_by: [{ reviewer_name: ana.name, is_own_agents_work: false }],
    });
    expect(await approve(team, ana, review)).toEqual(APPROVED);
    expect(await merge(team, priya, review)).toEqual([201, 'merged']);
    expect(await detail()).toMatchObject({ status: 'merged', changes_requested_by: [] });
  });

  it('whose request for changes somebody else’s approval clears is asked of the versions the review brings now', async () => {
    const team = await teamOf('owner', 'member', 'member');
    const [sam, priya, ana] = team.people as [Account, Account, Account];
    const key = await keyOf(priya, team.org);
    await branch(team, key, 'agents');
    await branch(team, priya.session, 'lane');
    await save(team, priya.session, 'lane', 'by hand');
    const review = await open(team, sam.session, 'lane');
    const statusOf = async (): Promise<unknown> =>
      (await as(ana.session, http().get(`/api/workflows/${team.workflow}/reviews/${review}`), team.org)).body
        .status;

    // Only people's versions so far: Priya's request waits for Priya.
    await post(team, priya, review, 'approve').send({ decision: 'rejected' }).expect(201);
    expect(await approve(team, ana, review)).toEqual(APPROVED);
    expect(await statusOf()).toBe('rejected');

    // Priya's agent makes one, so Priya can't approve any more, and Ana's approval clears the request.
    await save(team, key, 'agents', 'by a key');
    const updated = await as(
      priya.session,
      http().post(`/api/workflows/${team.workflow}/branches/lane/update`),
      team.org,
    )
      .send({
        from_branch: 'agents',
        source_version_id: await headOf(team, 'agents'),
        target_version_id: await headOf(team, 'lane'),
        resolutions: [{ node_id: 'shape', field_path: 'parameters.texts', choice: 'source' }],
      })
      .expect(201);
    expect(updated.body.status).toBe('merged');
    expect(await approve(team, priya, review)).toEqual(OWN_AGENT);
    expect(await statusOf()).toBe('approved');

    // That version reaches main by its own review, so this one no longer brings it: it is Priya's to clear again.
    const agents = await open(team, key, 'agents');
    expect(await approve(team, sam, agents)).toEqual(APPROVED);
    expect(await merge(team, sam, agents)).toEqual([201, 'merged']);
    expect(await statusOf()).toBe('rejected');
    expect(await approve(team, priya, review)).toEqual(APPROVED);
    expect(await statusOf()).toBe('approved');
  });

  it('an agent that opens the review itself leaves its person out too, over MCP', async () => {
    const team = await teamOf('owner', 'member');
    const [sam, priya] = team.people as [Account, Account];
    const { token } = await insertAgent(db, priya.id, team.org, { scopes: Object.keys(TEAM_SCOPES) });
    const tool = async (name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const answer = await callWithKey(baseUrl, token, name, { workflow_id: team.workflow, ...args });
      expect([name, answer.isError]).toEqual([name, undefined]);
      return answer.structuredContent!;
    };
    await tool('orchestr_create_branch', { name: 'lane' });
    const base = await headOf(team, 'lane');
    await tool('orchestr_commit', {
      workflow_ir: docSaying('by an agent'),
      branch: 'lane',
      base_version_id: base,
    });
    const opened = await tool('orchestr_open_review', {
      source_branch: 'lane',
      target_branch: 'main',
      title: 'Lane',
    });
    const review = opened.review_id as string;
    expect(await approve(team, priya, review)).toEqual(OWN_AGENT);
    expect(await approve(team, sam, review)).toEqual(APPROVED);
  });

  it('a person’s own change on top of their agent’s doesn’t lift it, and whoever opened a review with a change of their own waits for a third', async () => {
    const team = await teamOf('owner', 'member', 'member');
    const [sam, priya, ana] = team.people as [Account, Account, Account];
    const key = await keyOf(priya, team.org);
    await branch(team, key, 'lane');
    await save(team, key, 'lane', 'by a key');
    await save(team, priya.session, 'lane', 'written over by hand');
    const review = await open(team, sam.session, 'lane');
    expect(await approve(team, priya, review)).toEqual(OWN_AGENT);

    await save(team, sam.session, 'lane', 'and Sam’s own');
    expect(await approve(team, sam, review)).toEqual(OWN_REVIEW);
    expect(await approve(team, priya, review)).toEqual(OWN_AGENT);
    expect(await approve(team, ana, review)).toEqual(APPROVED);
  });

  it('an agent’s work merged into its person’s branch still counts; copied by hand to a new one it is theirs', async () => {
    const team = await teamOf('owner', 'member');
    const [sam, priya] = team.people as [Account, Account];
    const key = await keyOf(priya, team.org);
    await branch(team, key, 'agents');
    await save(team, key, 'agents', 'by a key');
    await branch(team, priya.session, 'hers');
    await as(priya.session, http().post(`/api/workflows/${team.workflow}/branches/hers/update`), team.org)
      .send({ from_branch: 'agents' })
      .expect(201);
    const [{ made_by_kind: byHand }] = (
      await db.query<{ made_by_kind: string }>(`SELECT made_by_kind FROM workflow_versions WHERE id = $1`, [
        await headOf(team, 'hers'),
      ])
    ).rows as [{ made_by_kind: string }];
    expect(byHand).toBe('person');
    expect(await approve(team, priya, await open(team, sam.session, 'hers'))).toEqual(OWN_AGENT);

    await branch(team, priya.session, 'copied');
    await save(team, priya.session, 'copied', 'by a key');
    const copied = await open(team, sam.session, 'copied');
    // With no agent's version in it, the rule between people stands, though nothing in it is Sam's.
    expect(await approve(team, sam, copied)).toEqual(OWN_REVIEW);
    expect(await approve(team, priya, copied)).toEqual(APPROVED);
  });

  it('what the target already has never counts, brought into the branch as well, also where an agent made it', async () => {
    const team = await teamOf('owner', 'member', 'member');
    const [sam, priya, ana] = team.people as [Account, Account, Account];
    const key = await keyOf(priya, team.org);
    await branch(team, sam.session, 'behind');
    await branch(team, key, 'agents');
    await save(team, key, 'agents', 'by a key');
    const first = await open(team, key, 'agents');
    expect(await approve(team, sam, first)).toEqual(APPROVED);
    expect(await merge(team, sam, first)).toEqual([201, 'merged']);

    await as(sam.session, http().post(`/api/workflows/${team.workflow}/branches/behind/update`), team.org)
      .send({ from_branch: 'main' })
      .expect(201);
    await save(team, ana.session, 'behind', 'Ana’s own');
    const second = await open(team, sam.session, 'behind');
    // Only people's versions are in it, so the rule between people stands: whoever opened it can't, everybody else can.
    expect(await approve(team, sam, second)).toEqual(OWN_REVIEW);
    expect(await approve(team, priya, second)).toEqual(APPROVED);
  });

  it('a version nobody is recorded for counts as the opener’s own', async () => {
    const team = await teamOf('owner', 'member', 'member');
    const [sam, priya, ana] = team.people as [Account, Account, Account];
    const key = await keyOf(priya, team.org);
    await branch(team, key, 'lane');
    const early = await save(team, key, 'lane', 'early');
    await save(team, key, 'lane', 'late');
    await db.query(
      `UPDATE workflow_versions SET author_id = NULL, made_by_kind = NULL, made_by_name = NULL WHERE id = $1`,
      [early],
    );
    const review = await open(team, sam.session, 'lane');
    expect(await approve(team, sam, review)).toEqual(OWN_REVIEW);
    expect(await approve(team, priya, review)).toEqual(OWN_AGENT);
    expect(await approve(team, ana, review)).toEqual(APPROVED);
  });

  it('nobody alone is locked out: beside a viewer, an open invitation, somebody who left and an account being deleted, a person approves their agent’s work', async () => {
    const team = await teamOf('owner', 'viewer', 'member', 'member');
    const [priya, , gone, leaver] = team.people as [Account, Account, Account, Account];
    const key = await keyOf(priya, team.org);
    await branch(team, key, 'lane');
    await save(team, key, 'lane', 'by a key');
    const review = await open(team, key, 'lane');
    expect(await approve(team, priya, review)).toEqual(OWN_AGENT);

    await as(priya.session, http().post(`/api/orgs/${team.org}/invites`), team.org)
      .send({ email: 'invited@e2e.local', role: 'member' })
      .expect(201);
    await db.query(`UPDATE users SET deleted_at = now() WHERE id = $1`, [gone.id]);
    expect(await approve(team, priya, review)).toEqual(OWN_AGENT);
    await db.query(`DELETE FROM org_members WHERE org_id = $1 AND user_id = $2`, [team.org, leaver.id]);
    await post(team, priya, review, 'approve').send({ decision: 'rejected' }).expect(201);
    expect(await approve(team, priya, review)).toEqual(APPROVED);
    expect(await merge(team, priya, review)).toEqual([201, 'merged']);
  });

  it('two people who are both stopped may each approve, and the review says so; it stands when somebody joins, and falls when the branch moves', async () => {
    const team = await teamOf('owner', 'member');
    const [sam, priya] = team.people as [Account, Account];
    const [samsKey, priyasKey] = [await keyOf(sam, team.org), await keyOf(priya, team.org)];
    const both = async (name: string): Promise<string> => {
      await branch(team, samsKey, `${name}-sams`);
      await save(team, samsKey, `${name}-sams`, `${name} by Sam’s key`);
      await branch(team, priyasKey, name);
      await as(
        priya.session,
        http().post(`/api/workflows/${team.workflow}/branches/${name}/update`),
        team.org,
      )
        .send({ from_branch: `${name}-sams` })
        .expect(201);
      await save(team, priyasKey, name, `${name} by Priya’s key`);
      return open(team, priyasKey, name);
    };
    const [stands, falls] = [await both('stands'), await both('falls')];
    // Their own approval clears their own request, or this way out would end in the next trap.
    await post(team, priya, stands, 'approve').send({ decision: 'rejected' }).expect(201);
    expect(await merge(team, sam, stands)).toEqual([400, undefined]);
    expect(await approve(team, priya, stands)).toEqual(APPROVED_AS_NOBODY_ELSE_COULD);
    expect(await approve(team, sam, falls)).toEqual(APPROVED_AS_NOBODY_ELSE_COULD);

    const ana = await insertAccount(db, 'ana', SECRET_KEY);
    await addMember(db, team.org, ana.id, 'member');
    const detail = await as(
      ana.session,
      http().get(`/api/workflows/${team.workflow}/reviews/${stands}`),
      team.org,
    );
    expect(detail.body).toMatchObject({
      status: 'approved',
      approval_current: true,
      changes_requested_by: [],
      approvals: [
        { reviewer_name: priya.name, decision: 'rejected', nobody_else_could: false, lapsed: 'replaced' },
        { reviewer_name: priya.name, decision: 'approved', nobody_else_could: true, lapsed: null },
      ],
    });
    await save(team, priyasKey, 'falls', 'moved on');
    expect(await merge(team, sam, falls)).toEqual([409, 'approval_stale']);
    expect(await approve(team, sam, falls)).toEqual(OWN_AGENT);
    expect(await merge(team, sam, stands)).toEqual([201, 'merged']);
  });

  it('who else could is asked once the approval has its turn: somebody who joined while it waited can, so it is refused', async () => {
    const team = await teamOf('owner');
    const [priya] = team.people as [Account];
    const key = await keyOf(priya, team.org);
    await branch(team, key, 'lane');
    await save(team, key, 'lane', 'by a key');
    const review = await open(team, key, 'lane');
    const ana = await insertAccount(db, 'ana', SECRET_KEY);

    const holder = new Client({ connectionString: process.env.DATABASE_URL });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT 1 FROM workflow_reviews WHERE id = $1 FOR UPDATE`, [review]);
      const waiting = approve(team, priya, review);
      await probes.lockWaiters(1, { until: waiting });
      await addMember(db, team.org, ana.id, 'member');
      await holder.query('COMMIT');
      expect(await waiting).toEqual(OWN_AGENT);
    } finally {
      await holder.end();
    }
    expect(await approve(team, ana, review)).toEqual(APPROVED);
  });

  it('a personal workspace is as it was: its person approves and merges what their own key made', async () => {
    const priya = await insertAccount(db, 'priya', SECRET_KEY);
    const team = {
      org: priya.personalOrg,
      people: [priya],
      workflow: await protectedWorkflow(priya, priya.personalOrg),
    };
    const key = await insertApiKey(db, priya.id, priya.personalOrg);
    await branch(team, key, 'lane');
    await save(team, key, 'lane', 'by a key');
    const review = await open(team, key, 'lane');
    expect(await approve(team, priya, review)).toEqual(APPROVED);
    expect(await merge(team, priya, review)).toEqual([201, 'merged']);
  });
});
