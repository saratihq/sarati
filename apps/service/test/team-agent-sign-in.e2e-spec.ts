import { randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import { Client } from 'pg';
import request from 'supertest';

import { TEAM_AGENT_SCOPED_TO_OTHER_ORG } from '../src/auth/principal';
import { TEAM_SCOPES } from '../src/auth/scopes';
import { secretHash, teamSecretHash } from '../src/auth/stored-secret';
import { OrgManagementService } from '../src/orgs/org-management.service';
import { addMember, insertAccount, type Account } from './support/accounts';
import { insertAgent } from './support/api-keys';
import { bootDeletionApp, webhookDoc } from './support/deletion-harness';
import { waitingIn } from './support/lock-probes';
import { callAs, startSignIn, TestAgent, toolsOf } from './support/mcp-agent';
import { holdPort } from './support/service-process';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const SECRET_KEY = 'team-agent-sign-in-e2e-secret-key-long-enough';
const PROPOSE = ['workflow:view', 'workflow:propose', 'run:preview'];
const CALLBACK = 'http://127.0.0.1:33418/callback';
const NOT_A_MEMBER = 'Not a member of this organization';
const CLOSED = {
  detail: 'An assistant can work only in your personal workspace.',
  code: 'team_agents_closed',
};

describe('an agent signing in to a shared workspace (e2e, isolated DB, real MCP SDK OAuth client)', () => {
  let app: INestApplication;
  let db: Client;
  let base = '';
  let team = '';
  let owner: Account;
  let member: Account;
  let outsider: Account;

  const http = (): ReturnType<typeof request> => request(app.getHttpServer());
  const as = (bearer: string, r: request.Test): request.Test => r.set('Authorization', `Bearer ${bearer}`);
  const read = (who: Account, handle: string): request.Test =>
    as(who.session, http().get(`/api/oauth/requests/${handle}`));
  const approve = (who: Account, handle: string, body: Record<string, unknown>): request.Test =>
    as(who.session, http().post(`/api/oauth/requests/${handle}/approve`)).send(body);
  const turn = (paused: boolean): request.Test =>
    as(owner.session, http().put(`/api/orgs/${team}/agents`))
      .send({ paused })
      .expect(200);
  const connected = async (who: Account): Promise<Record<string, unknown>[]> =>
    (await as(who.session, http().get('/api/connected-agents')).expect(200)).body.connected_agents;
  const mcp = (bearer: string, org?: string): request.Test => {
    const call = as(bearer, http().post('/mcp'))
      .set('Accept', 'application/json, text/event-stream')
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    return org ? call.set('X-Org-Id', org) : call;
  };
  const token = (agent: TestAgent, fields: Record<string, string>): request.Test =>
    http()
      .post('/api/oauth/token')
      .type('form')
      .send({ client_id: agent.clientInformation()!.client_id, resource: `${base}/mcp`, ...fields });
  const renew = (agent: TestAgent, refresh: string): request.Test =>
    token(agent, { grant_type: 'refresh_token', refresh_token: refresh });

  /** A new agent up to its approve page: how it ends the sign-in, and the request a person answers. */
  const arrive = async (
    name = 'Cursor',
  ): Promise<{ agent: TestAgent; handle: string; finish: (answer: URL) => Promise<void> }> => {
    const agent = new TestAgent(CALLBACK, name);
    const transport = await startSignIn(`${base}/mcp`, agent);
    const res = await fetch(agent.authorizationUrl!, { redirect: 'manual' });
    const handle = new URL(res.headers.get('location')!).searchParams.get('request')!;
    return { agent, handle, finish: (answer) => transport.finishAuth(answer.searchParams) };
  };
  const signIn = async (
    who: Account,
    scopes = PROPOSE,
    workspace: string | null = team,
  ): Promise<TestAgent> => {
    const { agent, handle, finish } = await arrive();
    const { body } = await approve(who, handle, {
      scopes,
      ...(workspace && { workspace_id: workspace }),
    }).expect(200);
    await finish(new URL(body.redirect_to as string));
    return agent;
  };
  const stored = async (): Promise<{ agents: number; tokens: number }> =>
    (
      await db.query<{ agents: number; tokens: number }>(
        `SELECT (SELECT count(*) FROM agent_grants)::int AS agents, (SELECT count(*) FROM agent_tokens)::int AS tokens`,
      )
    ).rows[0]!;

  beforeAll(async () => {
    const databaseUrl = await createE2eDatabase(ADMIN_URL);
    Object.assign(process.env, {
      DATABASE_URL: databaseUrl,
      PGBOSS_ENABLED: 'false',
      MOCK_AUTH: 'false',
      LOCAL_AUTH_ENABLED: 'true',
      SECRET_KEY,
    });
    db = new Client({ connectionString: databaseUrl });
    await db.connect();
    [owner, member, outsider] = [
      await insertAccount(db, 'owner', SECRET_KEY),
      await insertAccount(db, 'member', SECRET_KEY),
      await insertAccount(db, 'outsider', SECRET_KEY),
    ];
  }, 60_000);

  afterAll(async () => {
    await db?.end();
    process.env.DATABASE_URL = ADMIN_URL;
    delete process.env.PUBLIC_BASE_URL;
  });

  const booted = (teamAgents: boolean): void => {
    beforeAll(async () => {
      const held = await holdPort();
      base = `http://127.0.0.1:${held.port}`;
      process.env.PUBLIC_BASE_URL = base;
      app = await bootDeletionApp([], { teamAgents, held });
    }, 60_000);

    beforeEach(async () => {
      team = (await app.get(OrgManagementService).createOrg(owner.id, 'Acme Studio')).id;
      await addMember(db, team, member.id, 'member');
    });

    afterEach(async () => {
      await db.query('DELETE FROM agent_grants');
      await db.query('DELETE FROM workflows');
      await db.query('DELETE FROM organizations WHERE NOT is_personal');
    });

    afterAll(async () => {
      await app?.close();
    }, 60_000);
  };

  describe('while shared workspaces are open to agents', () => {
    booted(true);

    it('is offered each shared workspace of the person approving it, by name, saying which have agents turned off', async () => {
      const second = (await app.get(OrgManagementService).createOrg(owner.id, 'a second')).id;
      await addMember(db, second, member.id, 'viewer');
      await app.get(OrgManagementService).createOrg(owner.id, 'Not theirs');
      await turn(true);
      const { handle } = await arrive();

      expect((await read(member, handle).expect(200)).body.workspaces).toEqual([
        { id: second, name: 'a second', agents_paused: false },
        { id: team, name: 'Acme Studio', agents_paused: true },
      ]);
      expect((await read(outsider, handle).expect(200)).body.workspaces).toEqual([]);
    });

    it('works only there, with what its person ticked, and renews its sign-in there', async () => {
      const deploy = async (org?: string): Promise<string> => {
        const r = as(member.session, http().post('/api/deploy'));
        const { body } = await (org ? r.set('X-Org-Id', org) : r)
          .send({ workflow_json: webhookDoc('flow') })
          .expect(201);
        return body.workflow_id as string;
      };
      const [there, atHome] = [await deploy(team), await deploy()];
      const agent = await signIn(member);
      const tokens = agent.tokens()!;
      expect(tokens.scope).toBe(PROPOSE.join(' '));

      const opened = async (): Promise<unknown> =>
        (await callAs(`${base}/mcp`, agent, 'orchestr_list_workflows')).structuredContent;
      expect(JSON.stringify(await opened())).toContain(there);
      expect(JSON.stringify(await opened())).not.toContain(atHome);
      const tools = await toolsOf(`${base}/mcp`, agent);
      expect(tools).toContain('orchestr_commit');
      expect(tools).not.toContain('orchestr_list_connections');

      await mcp(tokens.access_token, team).expect(200);
      const refused = await mcp(tokens.access_token, member.personalOrg).expect(403);
      expect(refused.body.detail).toBe(TEAM_AGENT_SCOPED_TO_OTHER_ORG);

      const renewed = (await renew(agent, tokens.refresh_token!).expect(200)).body;
      expect(renewed.scope).toBe(PROPOSE.join(' '));
      await mcp(renewed.access_token as string).expect(200);
      const {
        rows: [grant],
      } = await db.query('SELECT org_id, user_id FROM agent_grants WHERE user_id = $1', [member.id]);
      expect(grant).toEqual({ org_id: team, user_id: member.id });
    });

    it('has its code and tokens stored in the form only a shared workspace’s are, and one stored in the other form opens nothing, in either kind of workspace', async () => {
      const { agent, handle, finish } = await arrive();
      const { body } = await approve(member, handle, { scopes: PROPOSE, workspace_id: team }).expect(200);
      const answer = new URL(body.redirect_to as string);
      const code = answer.searchParams.get('code')!;
      const { rows: codes } = await db.query('SELECT code_hash FROM agent_grants WHERE org_id = $1', [team]);
      expect(codes).toEqual([{ code_hash: teamSecretHash(code) }]);
      const swapCode = (from: string, to: string): Promise<unknown> =>
        db.query('UPDATE agent_grants SET code_hash = $2 WHERE code_hash = $1', [from, to]);
      await swapCode(teamSecretHash(code), secretHash(code));
      await expect(finish(answer)).rejects.toThrow(/not one Sarati issued/);
      await swapCode(secretHash(code), teamSecretHash(code));
      await finish(answer);

      const home = await signIn(member, ['workflow:read'], null);
      for (const [held, own, other] of [
        [agent, teamSecretHash, secretHash],
        [home, secretHash, teamSecretHash],
      ] as const) {
        const { access_token: access, refresh_token: refresh } = held.tokens()!;
        const swap = async (secret: string, to: (s: string) => string, from: (s: string) => string) =>
          (
            await db.query('UPDATE agent_tokens SET token_hash = $2 WHERE token_hash = $1', [
              from(secret),
              to(secret),
            ])
          ).rowCount;
        expect(await swap(access, other, own)).toBe(1);
        await mcp(access).expect(401);
        expect(await swap(access, own, other)).toBe(1);
        await mcp(access).expect(200);

        expect(await swap(refresh!, other, own)).toBe(1);
        expect((await renew(held, refresh!).expect(400)).body.error).toBe('invalid_grant');
        await http()
          .post('/api/oauth/revoke')
          .type('form')
          .send({ client_id: held.clientInformation()!.client_id, token: refresh! })
          .expect(200);
        expect(await swap(refresh!, own, other)).toBe(1);
        await renew(held, refresh!).expect(200);
      }
    });

    it('is ended by a refresh token used twice, and by the agent itself', async () => {
      const agent = await signIn(member);
      const { refresh_token: refresh } = agent.tokens()!;
      await renew(agent, refresh!).expect(200);
      await db.query(
        `UPDATE agent_tokens SET used_at = used_at - interval '61 seconds' WHERE token_hash = $1`,
        [teamSecretHash(refresh!)],
      );
      expect((await renew(agent, refresh!).expect(400)).body.error).toBe('invalid_grant');
      expect(await connected(member)).toEqual([]);

      const other = await signIn(member);
      await http()
        .post('/api/oauth/revoke')
        .type('form')
        .send({ client_id: other.clientInformation()!.client_id, token: other.tokens()!.access_token })
        .expect(200);
      await mcp(other.tokens()!.access_token).expect(401);
      expect(await connected(member)).toEqual([]);
    });

    it('may hold only what a shared workspace’s agent may, and something of it; the request waits on', async () => {
      const { agent, handle, finish } = await arrive();
      const before = await stored();
      for (const [scopes, says] of [
        [[], 'Choose what this assistant may do there.'],
        [['workflow:read'], 'Not in a team workspace: workflow:read.'],
        [[...PROPOSE, 'workflow:deploy', 'nonsense'], 'Not in a team workspace: workflow:deploy, nonsense.'],
        [['toString'], 'Not in a team workspace: toString.'],
      ] as const) {
        const { body } = await approve(member, handle, { scopes, workspace_id: team }).expect(400);
        expect(body.detail).toBe(
          `${says} In a team workspace it may hold: ${Object.keys(TEAM_SCOPES).join(', ')}.`,
        );
      }
      const { body: home } = await approve(member, handle, { scopes: PROPOSE }).expect(400);
      expect(home.detail).toMatch(/workflow:view/);
      expect(await stored()).toEqual(before);

      const everything = [...Object.keys(TEAM_SCOPES), 'workflow:view'];
      const { body } = await approve(member, handle, { scopes: everything, workspace_id: team }).expect(200);
      await finish(new URL(body.redirect_to as string));
      expect(agent.tokens()!.scope).toBe(Object.keys(TEAM_SCOPES).join(' '));
    });

    it('is let in only by a member of the workspace: not somebody else’s, not one that isn’t there', async () => {
      const { handle } = await arrive();
      const before = await stored();
      for (const [who, workspace] of [
        [outsider, team],
        [member, outsider.personalOrg],
        [member, randomUUID()],
        [member, 'not-an-id'],
        [member, ''],
      ] as const) {
        const { body } = await approve(who, handle, { scopes: PROPOSE, workspace_id: workspace }).expect(403);
        expect(body.detail).toBe(NOT_A_MEMBER);
      }
      await approve(member, handle, { scopes: PROPOSE, workspace_id: [team] }).expect(400);
      expect(await stored()).toEqual(before);
      await approve(member, handle, { scopes: PROPOSE, workspace_id: team }).expect(200);
    });

    it('is not let in by a person removed from the workspace at that moment', async () => {
      const { handle } = await arrive();
      const before = await stored();
      const removing = new Client({ connectionString: process.env.DATABASE_URL });
      await removing.connect();
      await removing.query('BEGIN');
      await removing.query('DELETE FROM org_members WHERE org_id = $1 AND user_id = $2', [team, member.id]);
      const approving = approve(member, handle, { scopes: PROPOSE, workspace_id: team }).then((r) => r);
      await waitingIn(db, /INSERT INTO agent_grants/);
      await removing.query('COMMIT');
      await removing.end();
      const answer = await approving;
      expect([answer.status, answer.body.detail]).toEqual([403, NOT_A_MEMBER]);
      expect(await stored()).toEqual(before);
    });

    it('is not let in while agents are turned off there, and is once they are on again, the request still waiting', async () => {
      const { handle } = await arrive();
      const before = await stored();
      await turn(true);
      const refused = await approve(member, handle, { scopes: PROPOSE, workspace_id: team }).expect(403);
      expect(refused.body).toEqual({
        detail: 'An owner or admin of Acme Studio has turned assistants off there, so none can be let in.',
        code: 'agents_paused',
      });
      expect(await stored()).toEqual(before);
      await turn(false);
      await approve(member, handle, { scopes: PROPOSE, workspace_id: team }).expect(200);
    });

    it('is let into the personal workspace when the approval names that one or none, with the names it goes by there', async () => {
      for (const workspace of [null, member.personalOrg]) {
        const agent = await signIn(member, ['workflow:read'], workspace);
        await mcp(agent.tokens()!.access_token, member.personalOrg).expect(200);
      }
      const { rows } = await db.query('SELECT DISTINCT org_id FROM agent_grants WHERE user_id = $1', [
        member.id,
      ]);
      expect(rows).toEqual([{ org_id: member.personalOrg }]);
      await db.query('DELETE FROM agent_grants WHERE user_id = $1', [member.id]);
    });

    it('is listed to its person with the workspace it works in, and to that workspace as open to agents', async () => {
      await signIn(member, ['workflow:read'], null);
      await signIn(member);
      await turn(true);
      expect((await connected(member)).map((a) => a.workspace)).toEqual([
        { id: team, name: 'Acme Studio', agents_paused: true },
        null,
      ]);
      const { body } = await as(owner.session, http().get(`/api/orgs/${team}/agents`)).expect(200);
      expect(body).toMatchObject({
        open: true,
        paused: true,
        agents: [{ user_id: member.id, scopes: PROPOSE }],
      });
      await db.query('DELETE FROM agent_grants WHERE user_id = $1', [member.id]);
    });
  });

  describe('while the door is shut', () => {
    booted(false);

    it('is offered no shared workspace, and naming one is refused, the request still waiting for the personal one', async () => {
      const { agent, handle, finish } = await arrive();
      const before = await stored();
      expect((await read(member, handle).expect(200)).body.workspaces).toEqual([]);
      const refused = await approve(member, handle, { scopes: PROPOSE, workspace_id: team }).expect(403);
      expect(refused.body).toEqual(CLOSED);
      const stranger = await approve(outsider, handle, { scopes: PROPOSE, workspace_id: team }).expect(403);
      expect(stranger.body.detail).toBe(NOT_A_MEMBER);
      expect(await stored()).toEqual(before);

      const { body } = await approve(member, handle, { scopes: ['workflow:read'] }).expect(200);
      await finish(new URL(body.redirect_to as string));
      await mcp(agent.tokens()!.access_token, member.personalOrg).expect(200);
    });

    it('works on, is listed and can be revoked when a later release let it in', async () => {
      const { id, token: access } = await insertAgent(db, member.id, team, {
        scopes: PROPOSE,
        resource: `${base}/mcp`,
      });
      await mcp(access).expect(200);
      const agents = (): request.Test =>
        as(owner.session, http().get(`/api/orgs/${team}/agents`)).expect(200);
      expect((await agents()).body).toMatchObject({ open: false, paused: false, agents: [{ id }] });
      await as(owner.session, http().delete(`/api/orgs/${team}/agents/${id}`)).expect(200);
      await mcp(access).expect(401);
      expect((await agents()).body).toEqual({ open: false, paused: false, agents: [] });
    });
  });
});
