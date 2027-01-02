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
const CHANGED_IT_LAST = [409, 'changed_it_last'];
const APPROVED = [201, false];
const APPROVED_WITH_EVERYBODY_STOPPED = [201, true];

interface Doc {
  nodes: { name: string; parameters: Record<string, unknown> }[];
  edges: unknown[];
}

const docSaying = (text: string, more: Record<string, unknown> = {}): Doc => {
  const doc = webhookDoc('shared') as unknown as Doc;
  doc.nodes[1]!.parameters = { texts: [text], ...more };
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
  const save = async (team: Team, bearer: string, name: string, what: string | Doc): Promise<string> => {
    await as(bearer, http().post(`/api/workflows/${team.workflow}/commit`), team.org)
      .send({
        workflow_ir: typeof what === 'string' ? docSaying(what) : what,
        branch: name,
        base_version_id: await headOf(team, name),
      })
      .expect(201);
    return headOf(team, name);
  };
  /** Moves the second step to `x` on the canvas, which rewrites the branch's newest version where it stands. */
  const drag = async (team: Team, who: Account, name: string, x: number): Promise<void> => {
    await as(who.session, http().patch(`/api/workflows/${team.workflow}/layout`), team.org)
      .send({ branch: name, positions: { shape: { x, y: 0 } } })
      .expect(200);
  };
  /** Brings `from` into the branch; where the texts conflict, `keeping` one side's, or the step one side deleted. */
  const update = async (
    team: Team,
    who: Account,
    name: string,
    from: string,
    keeping?: 'source' | 'target' | 'keep',
  ): Promise<void> => {
    const decided = keeping && {
      source_version_id: await headOf(team, from),
      target_version_id: await headOf(team, name),
      resolutions: [
        { node_id: 'shape', field_path: keeping === 'keep' ? null : 'parameters.texts', choice: keeping },
      ],
    };
    const { body } = await as(
      who.session,
      http().post(`/api/workflows/${team.workflow}/branches/${name}/update`),
      team.org,
    )
      .send({ from_branch: from, ...decided })
      .expect(201);
    expect(body.status).toBe('merged');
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
  const decide = async (
    team: Team,
    who: Account,
    review: string,
  ): Promise<{ answer: unknown[]; refused: string | null }> => {
    const { status, body } = await post(team, who, review, 'approve').send({ decision: 'approved' });
    return status === 201
      ? { answer: [status, body.nobody_else_could], refused: null }
      : { answer: [status, body.code], refused: body.detail };
  };
  /** {@link decide}, once the review has told them beforehand exactly what it answers. */
  const approve = async (team: Team, who: Account, review: string): Promise<unknown[]> => {
    const { approval_refused: said } = await detailOf(team, review, who);
    const { answer, refused } = await decide(team, who, review);
    expect(said).toBe(refused);
    return answer;
  };
  const merge = async (team: Team, who: Account, review: string): Promise<unknown[]> => {
    const { status, body } = await post(team, who, review, 'merge').send({});
    return [status, body.status ?? body.code];
  };

  const detailOf = async (
    { org, workflow, people }: Team,
    review: string,
    viewer = people[0]!,
  ): Promise<Record<string, unknown>> =>
    (await as(viewer.session, http().get(`/api/workflows/${workflow}/reviews/${review}`), org).expect(200))
      .body;
  /** A branch `name` holding a change by a key of each of `makers`, the last one's on top; their keys, in that order. */
  const changedInTurn = async (team: Team, name: string, makers: Account[]): Promise<string[]> => {
    const keys: string[] = [];
    for (const [at, who] of makers.entries()) {
      const key = await keyOf(who, team.org);
      const own = at === makers.length - 1 ? name : `${name}-${at}`;
      await branch(team, key, own);
      if (at > 0) await update(team, who, own, `${name}-${at - 1}`);
      await save(team, key, own, `${name}, change ${at}`);
      keys.push(key);
    }
    return keys;
  };
  /** Lands a change of Sam's own on the protected main, through a review Priya approves. */
  const landOnMain = async (team: Team, what: string | Doc): Promise<void> => {
    const [sam, priya] = team.people as [Account, Account];
    await branch(team, sam.session, 'other');
    await save(team, sam.session, 'other', what);
    const review = await open(team, sam.session, 'other');
    expect(await approve(team, priya, review)).toEqual(APPROVED);
    expect(await merge(team, sam, review)).toEqual([201, 'merged']);
  };
  /** Sam's review of a branch that Priya's key changed and Sam's then took the second step out of, with main moved on elsewhere. */
  const stepDeletedOnLane = async (team: Team): Promise<string> => {
    const [sam, priya] = team.people as [Account, Account];
    const [, samsKey] = await changedInTurn(team, 'lane', [priya, sam]);
    const [trigger, step] = docSaying('ok').nodes as [Doc['nodes'][0], Doc['nodes'][0]];
    await save(team, samsKey!, 'lane', { ...docSaying('ok'), nodes: [trigger], edges: [] });
    const review = await open(team, sam.session, 'lane');
    await landOnMain(team, { ...docSaying('ok'), nodes: [{ ...trigger, name: 'Start' }, step] });
    return review;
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
      detail: expect.stringContaining('Your assistant or API key made part of this change'),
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
      changes_requested_by: [{ reviewer_name: priya.name, is_author: false, cleared_by_others: true }],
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
      changes_requested_by: [{ reviewer_name: ana.name, cleared_by_others: false }],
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
    await update(team, priya, 'lane', 'agents', 'source');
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
    await update(team, priya, 'hers', 'agents');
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

    await update(team, sam, 'behind', 'main');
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

  it('of two people who are both stopped, whoever changed it last waits for the other, and the review says so; the approval stands when somebody joins, and falls when the branch moves', async () => {
    const team = await teamOf('owner', 'member');
    const [sam, priya] = team.people as [Account, Account];
    const [, priyasKey] = await changedInTurn(team, 'stands', [sam, priya]);
    const stands = await open(team, priyasKey!, 'stands');
    const [, againPriyas] = await changedInTurn(team, 'falls', [sam, priya]);
    const falls = await open(team, againPriyas!, 'falls');
    await post(team, priya, stands, 'approve').send({ decision: 'rejected' }).expect(201);
    expect(await merge(team, sam, stands)).toEqual([400, undefined]);
    const refused = await post(team, priya, stands, 'approve').send({ decision: 'approved' }).expect(409);
    expect(refused.body).toMatchObject({
      code: 'changed_it_last',
      detail: expect.stringContaining('Everybody’s work is in this change and you changed it last'),
    });
    expect(await approve(team, sam, stands)).toEqual(APPROVED_WITH_EVERYBODY_STOPPED);
    // Their own approval clears their own request, or this way out would end in the next trap.
    await post(team, sam, falls, 'approve').send({ decision: 'rejected' }).expect(201);
    expect(await approve(team, sam, falls)).toEqual(APPROVED_WITH_EVERYBODY_STOPPED);
    expect(await detailOf(team, falls)).toMatchObject({ status: 'approved', changes_requested_by: [] });

    const ana = await insertAccount(db, 'ana', SECRET_KEY);
    await addMember(db, team.org, ana.id, 'member');
    expect(await detailOf(team, stands)).toMatchObject({
      status: 'approved',
      approval_current: true,
      changes_requested_by: [],
      approvals: [
        { reviewer_name: priya.name, decision: 'rejected', nobody_else_could: false, lapsed: 'replaced' },
        { reviewer_name: sam.name, decision: 'approved', nobody_else_could: true, lapsed: null },
      ],
    });
    await save(team, againPriyas!, 'falls', 'moved on');
    expect(await merge(team, sam, falls)).toEqual([409, 'approval_stale']);
    expect(await approve(team, sam, falls)).toEqual(OWN_AGENT);
    expect(await merge(team, sam, stands)).toEqual([201, 'merged']);
  });

  it('of three who are all stopped, only whoever changed it last waits', async () => {
    const team = await teamOf('owner', 'member', 'member');
    const [sam, priya, ana] = team.people as [Account, Account, Account];
    await changedInTurn(team, 'lane', [sam, ana, priya]);
    const review = await open(team, sam.session, 'lane');
    expect(await approve(team, priya, review)).toEqual(CHANGED_IT_LAST);
    expect(await approve(team, ana, review)).toEqual(APPROVED_WITH_EVERYBODY_STOPPED);
    expect(await approve(team, sam, review)).toEqual(APPROVED_WITH_EVERYBODY_STOPPED);
  });

  it('bringing in an old branch of the reviewer’s agent stops the reviewer too, but not from deciding: what they refused stays refused', async () => {
    const team = await teamOf('owner', 'member');
    const [sam, priya] = team.people as [Account, Account];
    const [samsKey, priyasKey] = [await keyOf(sam, team.org), await keyOf(priya, team.org)];
    await branch(team, samsKey, 'old');
    await save(team, samsKey, 'old', 'long ago, by Sam’s key');
    await branch(team, priyasKey, 'lane');
    await save(team, priyasKey, 'lane', 'by Priya’s key');
    const review = await open(team, priyasKey, 'lane');
    await post(team, sam, review, 'approve').send({ decision: 'rejected' }).expect(201);

    await update(team, priya, 'lane', 'old', 'target');
    expect(await approve(team, priya, review)).toEqual(CHANGED_IT_LAST);
    expect(await detailOf(team, review)).toMatchObject({
      status: 'rejected',
      changes_requested_by: [{ reviewer_name: sam.name }],
    });
    expect(await merge(team, priya, review)).toEqual([400, undefined]);
    expect(await approve(team, sam, review)).toEqual(APPROVED_WITH_EVERYBODY_STOPPED);
    expect(await merge(team, priya, review)).toEqual([201, 'merged']);
  });

  it('whoever opened a review and brings main’s changes in changes nothing by it: the agent’s person still waits', async () => {
    const team = await teamOf('owner', 'member');
    const [sam, priya] = team.people as [Account, Account];
    const key = await keyOf(priya, team.org);
    await branch(team, key, 'lane');
    await save(team, key, 'lane', 'by a key');
    const review = await open(team, sam.session, 'lane');
    await landOnMain(team, docSaying('ok', { separator: '-' }));
    await update(team, sam, 'lane', 'main');
    expect(await approve(team, priya, review)).toEqual(CHANGED_IT_LAST);
    expect(await approve(team, sam, review)).toEqual(APPROVED_WITH_EVERYBODY_STOPPED);
  });

  it.each([
    ['is no change of theirs while nothing conflicts', docSaying('ok', { separator: '-' }), undefined, 'sam'],
    ['is their change where they decided a conflict', 'said on main', 'target', 'priya'],
  ] as const)('bringing main’s changes in %s', async (_what, onMain, keeping, waits) => {
    const team = await teamOf('owner', 'member');
    const [sam, priya] = team.people as [Account, Account];
    await changedInTurn(team, 'lane', [priya, sam]);
    const review = await open(team, sam.session, 'lane');
    await landOnMain(team, onMain);
    await update(team, priya, 'lane', 'main', keeping);
    const [last, other] = waits === 'sam' ? [sam, priya] : [priya, sam];
    expect(await approve(team, last, review)).toEqual(CHANGED_IT_LAST);
    expect(await approve(team, other, review)).toEqual(APPROVED_WITH_EVERYBODY_STOPPED);
  });

  it('a step dragged on main afterwards makes no decision of an update in which nothing conflicted', async () => {
    const team = await teamOf('owner', 'member');
    const [sam, priya] = team.people as [Account, Account];
    await changedInTurn(team, 'lane', [priya, sam]);
    await drag(team, sam, 'lane', 500);
    const review = await open(team, sam.session, 'lane');
    await landOnMain(team, docSaying('ok', { separator: '-' }));
    await update(team, priya, 'lane', 'main');
    expect(await approve(team, sam, review)).toEqual(CHANGED_IT_LAST);
    await drag(team, sam, 'main', 700);
    expect(await approve(team, sam, review)).toEqual(CHANGED_IT_LAST);
    expect(await approve(team, priya, review)).toEqual(APPROVED_WITH_EVERYBODY_STOPPED);
  });

  it('a step the branch deleted makes no decision of an update in which nothing conflicted', async () => {
    const team = await teamOf('owner', 'member');
    const [sam, priya] = team.people as [Account, Account];
    const review = await stepDeletedOnLane(team);
    await update(team, priya, 'lane', 'main');
    expect(await approve(team, sam, review)).toEqual(CHANGED_IT_LAST);
    expect(await approve(team, priya, review)).toEqual(APPROVED_WITH_EVERYBODY_STOPPED);
  });

  it('a decision in an update stays one when the step it was about is dragged back afterwards', async () => {
    const team = await teamOf('owner', 'member');
    const [sam, priya] = team.people as [Account, Account];
    const review = await stepDeletedOnLane(team);
    await drag(team, sam, 'main', 700);
    await update(team, priya, 'lane', 'main', 'keep');
    expect(await approve(team, priya, review)).toEqual(CHANGED_IT_LAST);
    await drag(team, priya, 'main', 300);
    expect(await approve(team, priya, review)).toEqual(CHANGED_IT_LAST);
    expect(await approve(team, sam, review)).toEqual(APPROVED_WITH_EVERYBODY_STOPPED);
  });

  it('bringing in any other branch is a change of whoever did, also where nothing conflicts', async () => {
    const team = await teamOf('owner', 'member');
    const [sam, priya] = team.people as [Account, Account];
    const [samsKey, priyasKey] = [await keyOf(sam, team.org), await keyOf(priya, team.org)];
    await branch(team, priyasKey, 'lane');
    await save(team, priyasKey, 'lane', 'by Priya’s key');
    await branch(team, samsKey, 'beside');
    await save(team, samsKey, 'beside', docSaying('ok', { separator: '-' }));
    await update(team, priya, 'lane', 'beside');
    const review = await open(team, priyasKey, 'lane');
    expect(await approve(team, priya, review)).toEqual(CHANGED_IT_LAST);
    expect(await approve(team, sam, review)).toEqual(APPROVED_WITH_EVERYBODY_STOPPED);
  });

  it('whoever opened a review and may approve it clears their own request for changes; once they may not, somebody else’s approval does', async () => {
    const team = await teamOf('owner', 'member', 'member');
    const [sam, priya, ana] = team.people as [Account, Account, Account];
    const key = await keyOf(priya, team.org);
    await branch(team, key, 'lane');
    await save(team, key, 'lane', 'by a key');
    const review = await open(team, sam.session, 'lane');
    await post(team, sam, review, 'approve').send({ decision: 'rejected' }).expect(201);
    expect(await approve(team, ana, review)).toEqual(APPROVED);
    expect(await detailOf(team, review)).toMatchObject({
      status: 'rejected',
      changes_requested_by: [{ reviewer_name: sam.name, is_author: true, cleared_by_others: false }],
      approvals: [{ lapsed: null }, { lapsed: null }],
    });
    const second = await as(key, http().post(`/api/workflows/${team.workflow}/reviews`), team.org)
      .send({ source_branch: 'lane', title: 'again' })
      .expect(409);
    expect(second.body.detail).toContain(
      `${sam.name} asked for changes. Fix 'lane' and have them approve it`,
    );
    expect(await merge(team, ana, review)).toEqual([400, undefined]);

    await save(team, sam.session, 'lane', 'Sam’s own now');
    expect(await approve(team, sam, review)).toEqual(OWN_REVIEW);
    expect(await approve(team, ana, review)).toEqual(APPROVED);
    expect(await detailOf(team, review)).toMatchObject({ status: 'approved', changes_requested_by: [] });
  });

  it('where everybody is stopped and nobody is recorded for the last change, whoever opened the review waits', async () => {
    const team = await teamOf('owner', 'member');
    const [sam, priya] = team.people as [Account, Account];
    const key = await keyOf(priya, team.org);
    await branch(team, key, 'lane');
    await save(team, key, 'lane', 'early');
    const late = await save(team, key, 'lane', 'late');
    await db.query(
      `UPDATE workflow_versions SET author_id = NULL, made_by_kind = NULL, made_by_name = NULL WHERE id = $1`,
      [late],
    );
    const review = await open(team, sam.session, 'lane');
    expect(await approve(team, sam, review)).toEqual(CHANGED_IT_LAST);
    expect(await approve(team, priya, review)).toEqual(APPROVED_WITH_EVERYBODY_STOPPED);
  });

  it('a version that can’t be read takes only the hint off the review, which still loads', async () => {
    const team = await teamOf('owner', 'member');
    const [sam, priya] = team.people as [Account, Account];
    await changedInTurn(team, 'lane', [priya, sam]);
    const review = await open(team, sam.session, 'lane');
    await landOnMain(team, docSaying('ok', { separator: '-' }));
    await update(team, priya, 'lane', 'main');
    const damaged = await headOf(team, 'lane');
    expect((await detailOf(team, review, sam)).approval_refused).toContain('you changed it last');
    await db.query(`UPDATE workflow_versions SET workflow_ir = '{}' WHERE id = $1`, [damaged]);
    expect(await detailOf(team, review, sam)).toMatchObject({
      approval_refused: null,
      source_head_version_id: damaged,
    });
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
      const waiting = decide(team, priya, review);
      await probes.lockWaiters(1, { until: waiting });
      await addMember(db, team.org, ana.id, 'member');
      await holder.query('COMMIT');
      expect((await waiting).answer).toEqual(OWN_AGENT);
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
