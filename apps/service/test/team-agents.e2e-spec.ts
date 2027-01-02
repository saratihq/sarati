import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';

import type { INestApplication } from '@nestjs/common';
import { Client } from 'pg';
import request from 'supertest';

import { TEAM_SCOPES } from '../src/auth/scopes';
import { TEAM_AGENTS_OPEN } from '../src/auth/team-agents';
import { OrgManagementService } from '../src/orgs/org-management.service';
import { addMember, insertAccount, type Account } from './support/accounts';
import { insertAgent, insertApiKey } from './support/api-keys';
import { bootDeletionApp } from './support/deletion-harness';
import { waitingIn } from './support/lock-probes';
import { callWithKey } from './support/mcp-key';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const SECRET_KEY = 'team-agents-e2e-secret-key-long-enough';
const EVERYTHING = Object.keys(TEAM_SCOPES);

/** A shared workspace's agents: who sees them, who ends one, and the switch that turns them all off. Its rows are written here, since nothing lets one in while the door is shut. */
describe('the agents of a shared workspace (e2e, isolated DB)', () => {
  let app: INestApplication;
  let db: Client;
  let baseUrl = '';
  let owner: Account;
  let admin: Account;
  let member: Account;
  let viewer: Account;
  let outsider: Account;
  let team = '';

  const http = (): ReturnType<typeof request> => request(app.getHttpServer());
  const as = (bearer: string, r: request.Test): request.Test => r.set('Authorization', `Bearer ${bearer}`);
  const list = (who: Account, org = team): request.Test =>
    as(who.session, http().get(`/api/orgs/${org}/agents`));
  const turn = (who: Account, paused: unknown, org = team): request.Test =>
    as(who.session, http().put(`/api/orgs/${org}/agents`)).send({ paused });
  const revoke = (who: Account, agentId: string, org = team): request.Test =>
    as(who.session, http().delete(`/api/orgs/${org}/agents/${agentId}`));
  const agentOf = (who: Account, name = 'Cursor', org = team): Promise<{ id: string; token: string }> =>
    insertAgent(db, who.id, org, { name, scopes: EVERYTHING });
  const mcp = (bearer: string): request.Test =>
    as(bearer, http().post('/mcp'))
      .set('Accept', 'application/json, text/event-stream')
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  const records = async (...types: string[]): Promise<unknown[]> =>
    (
      await db.query(
        `SELECT type, actor_type, actor_user_id, subject_type, subject_id, payload FROM domain_events
          WHERE org_id = $1 AND type = ANY($2) ORDER BY created_at`,
        [team, types],
      )
    ).rows;
  const switched = (): Promise<unknown[]> => records('org.agents_paused', 'org.agents_resumed');
  const ended = (): Promise<unknown[]> => records('agent.disconnected');
  const refusal = {
    detail:
      'An owner or admin of Acme Studio has turned assistants off there. This one works again once they are turned back on.',
    code: 'agents_paused',
  };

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
    [owner, admin, member, viewer, outsider] = [
      await insertAccount(db, 'owner', SECRET_KEY),
      await insertAccount(db, 'admin', SECRET_KEY),
      await insertAccount(db, 'member', SECRET_KEY),
      await insertAccount(db, 'viewer', SECRET_KEY),
      await insertAccount(db, 'outsider', SECRET_KEY),
    ];
    app = await bootDeletionApp([]);
    baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  }, 60_000);

  beforeEach(async () => {
    team = (await app.get(OrgManagementService).createOrg(owner.id, 'Acme Studio')).id;
    await addMember(db, team, admin.id, 'admin');
    await addMember(db, team, member.id, 'member');
    await addMember(db, team, viewer.id, 'viewer');
  });

  afterAll(async () => {
    await app?.close();
    await db.end();
    process.env.DATABASE_URL = ADMIN_URL;
    delete process.env.PUBLIC_BASE_URL;
  }, 60_000);

  describe('the list', () => {
    it('shows every member each connected agent there: what it is called, whose it is, what it may do, since when and last used, and nothing else', async () => {
      const cursor = await insertAgent(db, member.id, team, {
        name: 'Cursor',
        scopes: ['workflow:propose', 'workflow:view', 'workflow:write', 'connection:use'],
      });
      const claude = await agentOf(owner, 'Claude Code');
      await db.query(
        `UPDATE agent_grants SET client_name = NULL, last_used_at = '2026-12-20T10:00:00Z', created_at = now() + interval '1 second' WHERE id = $1`,
        [claude.id],
      );
      await insertAgent(db, member.id, team, { name: 'never connected', redeemed: false });
      await insertAgent(db, member.id, member.personalOrg, { name: 'at home' });

      for (const [who, all] of [
        [owner, true],
        [admin, true],
        [member, false],
        [viewer, false],
      ] as const) {
        const { body } = await list(who).expect(200);
        expect(body).toEqual({
          open: TEAM_AGENTS_OPEN,
          paused: false,
          agents: [
            {
              id: claude.id,
              name: null,
              user_id: owner.id,
              user_name: owner.name,
              scopes: EVERYTHING,
              connected_at: expect.any(String),
              last_used_at: '2026-12-20T10:00:00.000Z',
              can_revoke: all,
            },
            {
              id: cursor.id,
              name: 'Cursor',
              user_id: member.id,
              user_name: member.name,
              scopes: ['workflow:view', 'workflow:propose', 'connection:use'],
              connected_at: expect.any(String),
              last_used_at: null,
              can_revoke: all || who === member,
            },
          ],
        });
      }
    });

    it('is a signed-in member’s alone, as the switch and Revoke are', async () => {
      const agent = await agentOf(member);
      for (const send of [
        (who: Account) => list(who),
        (who: Account) => turn(who, true),
        (who: Account) => revoke(who, agent.id),
      ]) {
        const { body } = await send(outsider).expect(403);
        expect(body.detail).toBe('Not a member of this organization');
      }
      const personal = await insertApiKey(db, owner.id, owner.personalOrg, { scopes: ['org:manage'] });
      const shared = await insertApiKey(db, owner.id, team, { scopes: EVERYTHING });
      for (const [key, code] of [
        [personal, 'session_required'],
        [shared, 'closed_to_team_keys'],
      ] as const) {
        const at = `/api/orgs/${team}/agents`;
        for (const r of [
          http().get(at),
          http().put(at).send({ paused: false }),
          http().delete(`${at}/${agent.id}`),
        ]) {
          expect((await as(key, r).expect(403)).body.code).toBe(code);
        }
      }
      expect((await list(owner).expect(200)).body).toMatchObject({
        paused: false,
        agents: [{ id: agent.id }],
      });
    });

    it('is not there in a personal workspace, nor are the switch and Revoke', async () => {
      const home = await insertAgent(db, member.id, member.personalOrg, { name: 'at home' });
      for (const r of [
        list(member, member.personalOrg),
        turn(member, true, member.personalOrg),
        revoke(member, home.id, member.personalOrg),
      ]) {
        expect((await r.expect(400)).body.detail).toContain('A personal workspace has no list of assistants');
      }
      expect((await mcp(home.token)).status).toBe(200);
      await expect(
        db.query(`UPDATE organizations SET agents_paused = true WHERE id = $1`, [member.personalOrg]),
      ).rejects.toThrow('organizations_agents_paused_check');
    });
  });

  describe('the switch', () => {
    it('refuses every agent and key of the workspace from its next request, saying who can change that, and lets each work again once it is on', async () => {
      const agents = [await agentOf(owner), await agentOf(member), await agentOf(viewer)];
      const key = await insertApiKey(db, member.id, team, { scopes: EVERYTHING });
      const works = async (): Promise<void> => {
        for (const { token } of agents) expect((await mcp(token)).status).toBe(200);
        await as(key, http().get('/api/workflows')).expect(200);
      };
      await works();

      expect((await turn(admin, true).expect(200)).body).toEqual({ paused: true });
      for (const refused of [
        ...agents.map(({ token }) => mcp(token)),
        as(key, http().get('/api/workflows')),
        as(key, http().post('/api/deploy')).send({}),
      ]) {
        const answer = await refused.expect(403);
        expect(answer.body).toEqual(refusal);
        // No challenge: an agent told to sign in again would ask its person for an approval that changes nothing.
        expect(answer.headers['www-authenticate']).toBeUndefined();
      }
      await expect(callWithKey(baseUrl, agents[1]!.token, 'orchestr_list_workflows')).rejects.toThrow(
        'agents_paused',
      );
      const seen = await list(viewer).expect(200);
      expect(seen.body.paused).toBe(true);
      expect(seen.body.agents).toHaveLength(3);

      expect((await turn(owner, false).expect(200)).body).toEqual({ paused: false });
      await works();
    });

    it('stops nobody’s agent elsewhere, and no person', async () => {
      const other = (await app.get(OrgManagementService).createOrg(owner.id, 'Other')).id;
      const elsewhere = await agentOf(owner, 'elsewhere', other);
      const home = await insertAgent(db, owner.id, owner.personalOrg, { name: 'at home' });
      await agentOf(owner);
      await turn(owner, true).expect(200);
      expect((await mcp(elsewhere.token)).status).toBe(200);
      expect((await mcp(home.token)).status).toBe(200);
      await as(member.session, http().get('/api/workflows').set('X-Org-Id', team)).expect(200);
    });

    it('is an owner’s or admin’s, and takes only yes or no', async () => {
      for (const who of [member, viewer]) {
        expect((await turn(who, true).expect(403)).body.detail).toContain('Only owners and admins');
      }
      for (const word of ['false', 0, null, undefined]) await turn(owner, word).expect(400);
      expect((await list(owner).expect(200)).body.paused).toBe(false);
      expect(await switched()).toEqual([]);
    });

    it('is recorded with who turned it, once: a second press is answered alike and records nothing', async () => {
      const record = (type: string, who: Account): unknown => ({
        type,
        actor_type: 'user',
        actor_user_id: who.id,
        subject_type: 'organization',
        subject_id: team,
        payload: null,
      });
      expect((await turn(owner, false).expect(200)).body).toEqual({ paused: false });
      for (const who of [admin, owner]) {
        expect((await turn(who, true).expect(200)).body).toEqual({ paused: true });
      }
      await turn(owner, false).expect(200);
      expect(await switched()).toEqual([
        record('org.agents_paused', admin),
        record('org.agents_resumed', owner),
      ]);
    });

    it('is recorded once when two press it at the same moment', async () => {
      const holder = new Client({ connectionString: process.env.DATABASE_URL });
      await holder.connect();
      await holder.query('BEGIN');
      await holder.query(`SELECT 1 FROM organizations WHERE id = $1 FOR NO KEY UPDATE`, [team]);
      const both = [turn(owner, true), turn(admin, true)].map((r) => r.then((answer) => answer));
      await bothWaiting(/UPDATE organizations SET agents_paused/);
      await holder.query('COMMIT');
      await holder.end();
      for (const answer of await Promise.all(both)) {
        expect([answer.status, answer.body]).toEqual([200, { paused: true }]);
      }
      expect(await switched()).toHaveLength(1);
    });

    it('leaves “last used” where it was for a request it refused', async () => {
      const agent = await agentOf(member);
      await db.query(`UPDATE agent_grants SET last_used_at = '2026-12-01T00:00:00Z' WHERE id = $1`, [
        agent.id,
      ]);
      const lastUsed = async (): Promise<string> =>
        (await list(owner).expect(200)).body.agents[0].last_used_at as string;
      await turn(owner, true).expect(200);
      await mcp(agent.token).expect(403);
      expect(await lastUsed()).toBe('2026-12-01T00:00:00.000Z');
      await turn(owner, false).expect(200);
      expect((await mcp(agent.token)).status).toBe(200);
      expect(Date.parse(await lastUsed())).toBeGreaterThan(Date.now() - 60_000);
    });

    it('keeps an agent from outliving its person’s membership: one that leaves or is removed meanwhile ends it, recorded as ever', async () => {
      const [left, removed] = [await agentOf(viewer), await agentOf(member)];
      await turn(owner, true).expect(200);
      await as(viewer.session, http().delete(`/api/orgs/${team}/members/${viewer.id}`)).expect(200);
      await as(owner.session, http().delete(`/api/orgs/${team}/members/${member.id}`)).expect(200);

      const byEnd = (agent: { id: string }, who: Account): unknown => ({
        type: 'agent.disconnected',
        actor_type: 'system',
        actor_user_id: null,
        subject_type: 'agent',
        subject_id: agent.id,
        payload: { name: 'Cursor', user_id: who.id, client_id: 'e2e-client', reason: 'membership_ended' },
      });
      expect(await ended()).toEqual([byEnd(left, viewer), byEnd(removed, member)]);
      expect((await list(owner).expect(200)).body).toMatchObject({ paused: true, agents: [] });
      await turn(owner, false).expect(200);
      for (const { token } of [left, removed]) await mcp(token).expect(401);
    });
  });

  describe('Revoke', () => {
    const record = (agent: { id: string }, holder: Account, by: Account): unknown => ({
      type: 'agent.disconnected',
      actor_type: 'user',
      actor_user_id: by.id,
      subject_type: 'agent',
      subject_id: agent.id,
      payload: {
        name: 'Cursor',
        user_id: holder.id,
        client_id: 'e2e-client',
        reason: by === holder ? 'holder' : 'admin',
      },
    });

    it('is an owner’s or admin’s for any agent there, and everybody’s for their own: it stops at once, recorded with who did it', async () => {
      const expected: unknown[] = [];
      for (const [by, holder] of [
        [owner, member],
        [owner, admin],
        [admin, owner],
        [admin, viewer],
        [owner, owner],
        [member, member],
        [viewer, viewer],
      ] as const) {
        const agent = await agentOf(holder);
        expect((await mcp(agent.token)).status).toBe(200);
        expect((await revoke(by, agent.id).expect(200)).body).toEqual({ status: 'revoked' });
        await mcp(agent.token).expect(401);
        expected.push(record(agent, holder, by));
      }
      expect(await ended()).toEqual(expected);
      expect((await list(owner).expect(200)).body.agents).toEqual([]);
    });

    it('is refused a member for somebody else’s, before and after it ended', async () => {
      const agent = await agentOf(admin);
      for (const who of [member, viewer]) {
        expect((await revoke(who, agent.id).expect(403)).body.detail).toContain('Only an owner, an admin or');
      }
      expect((await mcp(agent.token)).status).toBe(200);
      await revoke(admin, agent.id).expect(200);
      await revoke(member, agent.id).expect(403);
    });

    it('works while agents are off, and turns none back on', async () => {
      const [gone, kept] = [await agentOf(member), await agentOf(owner)];
      await turn(owner, true).expect(200);
      await revoke(member, gone.id).expect(200);
      const { body } = await list(owner).expect(200);
      expect([body.paused, body.agents.map((agent: { id: string }) => agent.id)]).toEqual([true, [kept.id]]);
      await mcp(kept.token).expect(403);
    });

    it('answers a second press alike, and records no second ending', async () => {
      const agent = await agentOf(member);
      for (const [who, id] of [
        [admin, agent.id],
        [owner, agent.id],
        [member, agent.id.toUpperCase()],
      ] as const) {
        expect((await revoke(who, id).expect(200)).body).toEqual({ status: 'revoked' });
      }
      expect(await ended()).toEqual([record(agent, member, admin)]);
    });

    it('records one ending when two press it at the same moment', async () => {
      const agent = await agentOf(member);
      const holder = new Client({ connectionString: process.env.DATABASE_URL });
      await holder.connect();
      await holder.query('BEGIN');
      await holder.query(`SELECT 1 FROM agent_grants WHERE id = $1 FOR UPDATE`, [agent.id]);
      const both = [revoke(owner, agent.id), revoke(admin, agent.id)].map((r) => r.then((answer) => answer));
      await bothWaiting(/DELETE FROM agent_grants/);
      await holder.query('COMMIT');
      await holder.end();
      for (const answer of await Promise.all(both)) {
        expect([answer.status, answer.body]).toEqual([200, { status: 'revoked' }]);
      }
      expect(await ended()).toHaveLength(1);
    });

    it('finds only an agent that is or was connected in that workspace', async () => {
      const other = (await app.get(OrgManagementService).createOrg(owner.id, 'Other')).id;
      const elsewhere = await agentOf(owner, 'elsewhere', other);
      const waiting = await insertAgent(db, member.id, team, { name: 'never connected', redeemed: false });
      for (const id of [elsewhere.id, waiting.id, randomUUID(), 'no-id']) {
        expect((await revoke(owner, id).expect(404)).body.detail).toBe(
          'Assistant not found in this organization',
        );
      }
      expect((await mcp(elsewhere.token)).status).toBe(200);
      await revoke(owner, elsewhere.id, other).expect(200);
      await revoke(owner, elsewhere.id).expect(404);
      const { rows } = await db.query(`SELECT 1 FROM agent_grants WHERE id = $1`, [waiting.id]);
      expect(rows).toHaveLength(1);
    });
  });

  /** Resolves once two backends wait on a lock in a statement matching `sql`. */
  const bothWaiting = async (sql: RegExp): Promise<void> => {
    const deadline = Date.now() + 5_000;
    while ((await waitingIn(db, sql)).length < 2) {
      if (Date.now() > deadline) throw new Error(`two never waited in ${String(sql)}`);
    }
  };
});
