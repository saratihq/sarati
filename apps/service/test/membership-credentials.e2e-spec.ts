import { randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import { Client } from 'pg';
import request from 'supertest';

import { AccountDeletionService } from '../src/accounts/account-deletion.service';
import { OrgManagementService } from '../src/orgs/org-management.service';
import { OrgsService } from '../src/orgs/orgs.service';
import { addMember, insertAccount, type Account } from './support/accounts';
import { insertAgent, insertApiKey } from './support/api-keys';
import { bootDeletionApp } from './support/deletion-harness';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const SECRET_KEY = 'membership-credentials-e2e-secret-key-long-enough';

/** Every way a membership ends takes the keys and agents its holder had there, and records each live one (constitution row 24). */
describe('a membership’s keys and agents (e2e, isolated DB)', () => {
  let app: INestApplication;
  let db: Client;
  let owner: Account;

  const http = (): ReturnType<typeof request> => request(app.getHttpServer());
  const as = (who: Account, r: request.Test): request.Test => r.set('Authorization', `Bearer ${who.session}`);
  const person = (label: string): Promise<Account> => insertAccount(db, label, SECRET_KEY);
  const team = async (by: Account): Promise<string> =>
    (await app.get(OrgManagementService).createOrg(by.id, 'Team')).id;

  /** One of each: a live, a revoked and an expired key, a connected agent and one whose code nobody redeemed. */
  const hold = async (who: Account, orgId: string): Promise<void> => {
    await insertApiKey(db, who.id, orgId, { name: 'live key' });
    await insertApiKey(db, who.id, orgId, { name: 'revoked key' });
    await db.query(`UPDATE api_keys SET revoked_at = now() WHERE name = 'revoked key' AND org_id = $1`, [
      orgId,
    ]);
    await insertApiKey(db, who.id, orgId, { name: 'expired key' });
    await db.query(
      `UPDATE api_keys SET expires_at = now() - interval '1 day' WHERE name = 'expired key' AND org_id = $1`,
      [orgId],
    );
    await insertAgent(db, who.id, orgId, { name: 'connected' });
    await insertAgent(db, who.id, orgId, { name: 'never connected', redeemed: false });
  };
  const held = async (who: Account): Promise<Array<[string, string]>> =>
    (
      await db.query<{ org_id: string; name: string }>(
        `SELECT org_id, name FROM api_keys WHERE user_id = $1
         UNION ALL SELECT org_id, client_name FROM agent_grants WHERE user_id = $1 ORDER BY 1, 2`,
        [who.id],
      )
    ).rows.map((row) => [row.org_id, row.name]);
  const ended = async (who: Account): Promise<unknown[]> =>
    (
      await db.query(
        `SELECT type, org_id, actor_type, actor_user_id, payload FROM domain_events
          WHERE type IN ('api_key.revoked', 'agent.disconnected') AND payload ->> 'user_id' = $1 ORDER BY type`,
        [who.id],
      )
    ).rows;
  const both = (who: Account, orgId: string | null): unknown[] => {
    const about = { user_id: who.id, reason: 'membership_ended' };
    const by = { org_id: orgId, actor_type: 'system', actor_user_id: null };
    return [
      {
        type: 'agent.disconnected',
        ...by,
        payload: { ...about, name: 'connected', client_id: 'e2e-client' },
      },
      { type: 'api_key.revoked', ...by, payload: { ...about, name: 'live key' } },
    ];
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = await createE2eDatabase(ADMIN_URL);
    process.env.PGBOSS_ENABLED = 'false';
    process.env.MOCK_AUTH = 'false';
    process.env.LOCAL_AUTH_ENABLED = 'true';
    process.env.SECRET_KEY = SECRET_KEY;
    db = new Client({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    owner = await person('owner');
    app = await bootDeletionApp([]);
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db.end();
    process.env.DATABASE_URL = ADMIN_URL;
  }, 60_000);

  it.each(['leaves', 'is removed'] as const)(
    'ends them when their holder %s, leaving theirs elsewhere and everyone else’s, and rejoining revives none',
    async (how) => {
      const org = await team(owner);
      const member = await person('member');
      await addMember(db, org, member.id, 'member');
      await hold(member, org);
      await insertApiKey(db, member.id, member.personalOrg, { name: 'at home' });
      await insertApiKey(db, owner.id, org, { name: `owner in ${org}` });

      const by = how === 'leaves' ? member : owner;
      await as(by, http().delete(`/api/orgs/${org}/members/${member.id}`)).expect(200);

      expect(await held(member)).toEqual([[member.personalOrg, 'at home']]);
      expect(await ended(member)).toEqual(both(member, org));
      expect(await held(owner)).toContainEqual([org, `owner in ${org}`]);
      await addMember(db, org, member.id, 'member');
      expect(await held(member)).toEqual([[member.personalOrg, 'at home']]);
    },
  );

  it('ends every member’s when the workspace is deleted', async () => {
    const boss = await person('boss');
    const member = await person('member');
    const org = await team(boss);
    await addMember(db, org, member.id, 'member');
    await hold(boss, org);
    await hold(member, org);

    await as(boss, http().delete(`/api/orgs/${org}`)).expect(200);

    expect([await held(boss), await held(member)]).toEqual([[], []]);
    expect(await ended(boss)).toEqual(both(boss, null));
    expect(await ended(member)).toEqual(both(member, null));
  });

  it('ends them as an account’s deletion leaves the workspace, one it joined past the mark too', async () => {
    const member = await person('member');
    const [org, later] = [await team(owner), await team(owner)];
    await addMember(db, org, member.id, 'member');
    await hold(member, org);

    const deletion = app.get(AccountDeletionService);
    const finish = jest.spyOn(deletion, 'finish').mockResolvedValue(undefined as never);
    await as(member, http().post('/api/account/deletion')).send({ confirm_email: member.email }).expect(202);
    finish.mockRestore();
    expect(await held(member)).toEqual([]);
    expect(await ended(member)).toEqual(both(member, org));

    await addMember(db, later, member.id, 'member');
    await hold(member, later);
    await deletion.finish(member.id);
    expect(await held(member)).toEqual([]);
    const unnamed = (both(member, later) as { payload: object }[]).map((record) => ({
      ...record,
      payload: { ...record.payload, name: null, ...('client_id' in record.payload && { client_id: null }) },
    }));
    expect(await ended(member)).toEqual(expect.arrayContaining(unnamed));
  });

  it('keeps no record in a workspace erased with its only member’s account', async () => {
    const alone = await person('alone');
    const org = await team(alone);
    await hold(alone, org);

    await as(alone, http().post('/api/account/deletion')).send({ confirm_email: alone.email }).expect(202);
    await app.get(AccountDeletionService).finish(alone.id);

    expect(await held(alone)).toEqual([]);
    expect(await ended(alone)).toEqual([]);
    expect((await db.query(`SELECT 1 FROM organizations WHERE id = $1`, [org])).rows).toEqual([]);
  });

  it('refuses a key made as its holder’s membership ends, making and recording none', async () => {
    const org = await team(owner);
    const leaver = await person('leaver');
    const read = jest.spyOn(app.get(OrgsService), 'personalOrgOf').mockResolvedValue({ id: org } as never);
    await as(leaver, http().post('/api/api-keys'))
      .send({ name: 'late', scopes: ['workflow:read'] })
      .expect(403);
    read.mockRestore();
    expect(await held(leaver)).toEqual([]);
    const made = await db.query(
      `SELECT 1 FROM domain_events WHERE type = 'api_key.created' AND org_id = $1`,
      [org],
    );
    expect(made.rows).toEqual([]);
  });

  it('are held to the membership by the database, so one can’t outlive it or be made without it', async () => {
    const org = await team(owner);
    await expect(insertApiKey(db, randomUUID(), org)).rejects.toThrow('api_keys_membership_fkey');
    const member = await person('member');
    await addMember(db, org, member.id, 'member');
    await hold(member, org);
    await db.query(`DELETE FROM org_members WHERE org_id = $1 AND user_id = $2`, [org, member.id]);
    expect(await held(member)).toEqual([]);
  });
});
