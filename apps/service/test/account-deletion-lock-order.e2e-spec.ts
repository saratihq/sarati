import type { INestApplication } from '@nestjs/common';
import { Client } from 'pg';
import request from 'supertest';

import { AccountDeletionService } from '../src/accounts/account-deletion.service';
import { deletionFinished, markDeletion } from '../src/accounts/account-deletion.sql';
import { TEAM_SCOPES } from '../src/auth/scopes';
import { sqlOverClient } from '../src/database/sql-port';
import { OrgManagementService } from '../src/orgs/org-management.service';
import { addMember, insertAccount, type Account } from './support/accounts';
import { insertApiKey } from './support/api-keys';
import { columnsHolding } from './support/columns-holding';
import { bootDeletionApp, deployAs, webhookDoc } from './support/deletion-harness';
import { bounded, lockProbes } from './support/lock-probes';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const SECRET_KEY = 'account-deletion-lock-order-e2e-secret-key-hs256';

const laneDoc = (): Record<string, unknown> => {
  const doc = webhookDoc('lane');
  const [trigger, shape] = doc.nodes as Array<Record<string, unknown>>;
  return { ...doc, nodes: [trigger, { ...shape, parameters: { texts: ['on the lane'] } }] };
};

describe('account deletion takes its locks in the order row 20 sets (e2e, isolated DB, table locks)', () => {
  let app: INestApplication;
  let db: Client;
  const revoked: string[] = [];
  const probes = lockProbes(
    () => app,
    () => db,
  );
  const http = (): ReturnType<typeof request> => request(app.getHttpServer());
  const as = (who: Account, r: request.Test, org?: string): request.Test => {
    const authed = r.set('Authorization', `Bearer ${who.session}`);
    return org ? authed.set('X-Org-Id', org) : authed;
  };
  const deletion = (): AccountDeletionService => app.get(AccountDeletionService);
  let sweep: () => Promise<void>;

  const person = (label: string): Promise<Account> => insertAccount(db, label, SECRET_KEY);
  const teamOrg = async (owner: Account, name: string): Promise<string> =>
    (await app.get(OrgManagementService).createOrg(owner.id, name)).id;
  const membersOf = async (orgId: string): Promise<Array<{ user_id: string; role: string }>> =>
    (
      await db.query<{ user_id: string; role: string }>(
        `SELECT user_id, role FROM org_members WHERE org_id = $1 ORDER BY user_id`,
        [orgId],
      )
    ).rows;
  const deletedAt = async (id: string): Promise<Date | null> =>
    (await db.query<{ deleted_at: Date | null }>(`SELECT deleted_at FROM users WHERE id = $1`, [id])).rows[0]!
      .deleted_at;
  const finishedNow = async (id: string): Promise<boolean> => deletionFinished(sqlOverClient(db), id);
  const orgExists = async (id: string): Promise<boolean> =>
    (await db.query(`SELECT 1 FROM organizations WHERE id = $1`, [id])).rows.length > 0;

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
    process.env.DRIFT_POLL_INTERVAL_SECONDS = '0';
    await person('witness');
    app = await bootDeletionApp(revoked);
    const service = deletion();
    sweep = service.sweep.bind(service);
    jest.spyOn(service, 'sweep').mockResolvedValue();
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db.end();
    process.env.DATABASE_URL = ADMIN_URL;
  }, 60_000);

  it('8: refuses deleting the last account, and of two people deleting at once refuses the second, which would empty the instance', async () => {
    const url = await createE2eDatabase(ADMIN_URL);
    const [own, first, second] = [url, url, url].map((u) => new Client({ connectionString: u })) as [
      Client,
      Client,
      Client,
    ];
    await Promise.all([own.connect(), first.connect(), second.connect()]);
    const ownProbes = lockProbes(
      () => app,
      () => own,
    );
    try {
      const a = await insertAccount(own, 'alone', SECRET_KEY);
      await first.query('BEGIN');
      expect((await markDeletion(sqlOverClient(first), a.id, false)).blockers.map((b) => b.code)).toEqual([
        'last_account',
      ]);
      await first.query('ROLLBACK');

      const b = await insertAccount(own, 'pair', SECRET_KEY);
      await first.query('BEGIN');
      await second.query('BEGIN');
      expect((await markDeletion(sqlOverClient(first), a.id, false)).blockers).toEqual([]);
      const racing = markDeletion(sqlOverClient(second), b.id, false);
      await ownProbes.lockWaiters(1);
      await first.query('COMMIT');
      expect((await racing).blockers.map((x) => x.code)).toEqual(['last_account']);
      await second.query('ROLLBACK');
      const { rows } = await own.query(`SELECT id FROM users WHERE deleted_at IS NULL`);
      expect(rows).toEqual([{ id: b.id }]);
    } finally {
      await Promise.all([first.end(), second.end()]);
      const name = new URL(url).pathname.slice(1);
      await own.end();
      const admin = new Client({ connectionString: ADMIN_URL });
      await admin.connect();
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.end();
    }
  });

  it("13: a workflow create in the person's workspace still in flight when the final step commits lands after it, and the next pass deletes it", async () => {
    const p = await person('late-create');
    const gate = probes.gateEmits('workflow.created');
    try {
      const create = as(p, http().post('/api/deploy')).send({ workflow_json: webhookDoc('late') });
      const created = create.then((res) => res);
      await bounded(
        { arrived: gate.arrived(0), release: () => gate.release(0), restore: gate.restore },
        'the create',
      ).arrived;
      await deletion().mark(p.id);
      expect(await deletion().finish(p.id)).toBe(true);
      gate.release(0);
      const res = await created;
      expect(res.status).toBe(201);
      expect(await finishedNow(p.id)).toBe(false);
    } finally {
      gate.restore();
    }

    await sweep();

    expect((await db.query(`SELECT 1 FROM workflows WHERE user_id = $1`, [p.id])).rows).toEqual([]);
    expect(await finishedNow(p.id)).toBe(true);
  });

  it("13b: a variable saved in the person's workspace while the final step commits is deleted by the next pass", async () => {
    const p = await person('late-variable');
    const gate = probes.gateEmits('environment.value_changed');
    try {
      const saved = as(p, http().post('/api/variables'))
        .send({ name: 'contact', type: 'text', default_value: p.email })
        .then((res) => res);
      await gate.arrived(0);
      await deletion().mark(p.id);
      expect(await deletion().finish(p.id)).toBe(true);
      gate.release(0);
      expect((await saved).status).toBe(201);
      expect(await finishedNow(p.id)).toBe(false);
    } finally {
      gate.restore();
    }

    await sweep();

    expect(await columnsHolding(db, p.email)).toEqual([]);
    expect(await finishedNow(p.id)).toBe(true);
  });

  it("13c: a variable being deleted while the final step empties the person's workspace is waited for, never deadlocked with", async () => {
    const p = await person('variable-deleter');
    await as(p, http().post('/api/variables'))
      .send({ name: 'contact', type: 'text', default_value: p.email })
      .expect(201);
    const before = await probes.deadlocks();
    const hold = bounded(
      probes.holdQuery(/UPDATE domain_events SET payload = \(payload::jsonb - /),
      'the delete',
    );
    try {
      const deleted = as(p, http().delete('/api/variables/contact')).then((res) => res);
      await hold.arrived;
      await deletion().mark(p.id);
      const finish = deletion().finish(p.id);
      await probes.lockWaiters(1, { until: finish });
      hold.release();
      expect((await deleted).status).toBe(200);
      expect(await finish).toBe(true);
    } finally {
      hold.restore();
    }
    expect(await probes.deadlocksSince(before)).toBe(0);
    expect(await columnsHolding(db, p.email)).toEqual([]);
    expect(await finishedNow(p.id)).toBe(true);
  });

  it('14: an owner invite accepted into an org the person alone belongs to, holding the invite when the mark starts, lands first, and the mark then leaves that org instead of erasing it', async () => {
    const p = await person('sole-owner');
    const joiner = await person('crowned');
    const org = await teamOrg(p, 'Joined while deleting');
    const invite = await as(p, http().post(`/api/orgs/${org}/invites`))
      .send({ email: joiner.email, role: 'owner' })
      .expect(201);
    const gate = probes.gateEmits('org.member_joined');
    try {
      const accepted = as(
        joiner,
        http().post(`/api/orgs/invites/${invite.body.token as string}/accept`),
      ).then((res) => res);
      await gate.arrived(0);
      const marked = deletion().mark(p.id);
      await probes.lockWaiters(1);
      gate.release(0);
      expect((await accepted).status).toBe(200);
      await marked;
    } finally {
      gate.restore();
    }

    expect(await membersOf(org)).toEqual([{ user_id: joiner.id, role: 'owner' }]);
    expect(await deletedAt(p.id)).not.toBeNull();
    expect(await deletion().finish(p.id)).toBe(true);
    expect(await orgExists(org)).toBe(true);
  });

  it('15: an org deleted by its owner while the mark waits on its row counts as left, and the mark commits', async () => {
    const p = await person('member-of-doomed');
    const owner = await person('doomed-owner');
    const org = await teamOrg(owner, 'Doomed');
    await addMember(db, org, p.id, 'member');
    const hold = bounded(
      probes.holdQuery(/FROM organizations WHERE id = \$1 FOR UPDATE/, 'after'),
      'the org delete',
    );
    try {
      const deleting = as(owner, http().delete(`/api/orgs/${org}`)).then((res) => res);
      await hold.arrived;
      const marked = deletion().mark(p.id);
      await probes.lockWaiters(1);
      hold.release();
      expect((await deleting).status).toBe(200);
      await expect(marked).resolves.toBeUndefined();
    } finally {
      hold.restore();
    }
    expect(await orgExists(org)).toBe(false);
    expect(await deletedAt(p.id)).not.toBeNull();
    expect(await deletion().finish(p.id)).toBe(true);
  });

  it('16: two owners of one org, one leaving and one deleting their account at once: the second is refused as the last owner', async () => {
    const p = await person('owner-deleting');
    const q = await person('owner-leaving');
    const m = await person('stays');
    const org = await teamOrg(p, 'Two owners');
    await addMember(db, org, q.id, 'owner');
    await addMember(db, org, m.id, 'member');
    const hold = bounded(probes.holdQuery(/SELECT user_id, role FROM org_members/, 'after'), 'the leave');
    try {
      const leaving = as(q, http().delete(`/api/orgs/${org}/members/${q.id}`)).then((res) => res);
      await hold.arrived;
      const marked = deletion()
        .mark(p.id)
        .then(
          () => null,
          (err: { status?: number; details?: { blockers?: Array<{ code: string }> } }) => err,
        );
      await probes.lockWaiters(1);
      hold.release();
      expect((await leaving).status).toBe(200);
      const refused = await marked;
      expect(refused?.status).toBe(409);
      expect(refused?.details?.blockers?.map((b) => b.code)).toEqual(['last_owner']);
    } finally {
      hold.restore();
    }
    expect(await deletedAt(p.id)).toBeNull();
    expect((await membersOf(org)).filter((row) => row.role === 'owner')).toEqual([
      { user_id: p.id, role: 'owner' },
    ]);
  });

  it('16b: two owners and nobody else, one leaving and one deleting their account at once: the deletion counts the org after the leave and erases it as its only member', async () => {
    const p = await person('owner-alone-after');
    const q = await person('owner-leaving-alone');
    const org = await teamOrg(p, 'Two owners, nobody else');
    await addMember(db, org, q.id, 'owner');
    const hold = bounded(probes.holdQuery(/SELECT user_id, role FROM org_members/, 'after'), 'the leave');
    try {
      const leaving = as(q, http().delete(`/api/orgs/${org}/members/${q.id}`)).then((res) => res);
      await hold.arrived;
      const marked = deletion()
        .mark(p.id)
        .then(
          () => null,
          (err: { status?: number; details?: { blockers?: unknown[] } }) => err,
        );
      await probes.lockWaiters(1);
      hold.release();
      expect((await leaving).status).toBe(200);
      expect(await marked).toBeNull();
    } finally {
      hold.restore();
    }
    expect(await deletedAt(p.id)).not.toBeNull();
    await deletion().finish(p.id);
    expect(await orgExists(org)).toBe(false);
    expect(await finishedNow(p.id)).toBe(true);
  });

  it('16c: an owner handing ownership to a third member while a co-owner deletes their account: the deletion waits for the hand-off, counts the new owner and marks', async () => {
    const p = await person('owner-deleting-handoff');
    const q = await person('owner-handing-off');
    const r = await person('promoted');
    const org = await teamOrg(q, 'Handed over during delete');
    await addMember(db, org, p.id, 'owner');
    await addMember(db, org, r.id, 'member');
    const gate = probes.gateEmits('org.ownership_transferred', 'after');
    try {
      const transferring = as(q, http().post(`/api/orgs/${org}/transfer-ownership`))
        .send({ user_id: r.id })
        .then((res) => res);
      await gate.arrived(0);
      const marked = deletion()
        .mark(p.id)
        .then(
          () => null,
          (err: { status?: number; details?: unknown }) => err,
        );
      await probes.lockWaiters(1);
      gate.release(0);
      expect((await transferring).status).toBe(201);
      expect(await marked).toBeNull();
    } finally {
      gate.restore();
    }
    expect(await deletedAt(p.id)).not.toBeNull();
    expect(await membersOf(org)).toEqual(
      [
        { user_id: q.id, role: 'admin' },
        { user_id: r.id, role: 'owner' },
      ].sort((a, b) => (a.user_id < b.user_id ? -1 : 1)),
    );
  });

  describe('17: an org delete and the scrub of its events, each held at its first lock, both complete', () => {
    async function scrubbable(label: string): Promise<{ p: Account; owner: Account; org: string }> {
      const p = await person(label);
      const owner = await person(`${label}-owner`);
      const org = await teamOrg(owner, `Scrubbed ${label}`);
      const invite = await as(owner, http().post(`/api/orgs/${org}/invites`))
        .send({ email: p.email, role: 'member' })
        .expect(201);
      await as(p, http().post(`/api/orgs/invites/${invite.body.token as string}/accept`)).expect(200);
      await deletion().mark(p.id);
      return { p, owner, org };
    }

    async function noEventHolds(email: string): Promise<void> {
      const { rows } = await db.query(
        `SELECT type FROM domain_events WHERE position(lower($1) in lower(payload::text)) > 0`,
        [email],
      );
      expect(rows).toEqual([]);
    }

    it('the scrub first', async () => {
      const { p, owner, org } = await scrubbable('scrub-first');
      const before = await probes.deadlocks();
      const hold = bounded(
        probes.holdQuery(
          /^\s*(SELECT id FROM organizations WHERE id IN|UPDATE domain_events e SET payload)/,
          'after',
        ),
        'the scrub',
      );
      try {
        const finishing = deletion().finish(p.id);
        await hold.arrived;
        const deleting = as(owner, http().delete(`/api/orgs/${org}`)).then((res) => res);
        await probes.lockWaiters(1);
        hold.release();
        expect((await deleting).status).toBe(200);
        expect(await finishing).toBe(true);
      } finally {
        hold.restore();
      }
      expect(await probes.deadlocksSince(before)).toBe(0);
      await noEventHolds(p.email);
    });

    it('the org delete first', async () => {
      const { p, owner, org } = await scrubbable('delete-first');
      const before = await probes.deadlocks();
      const hold = bounded(
        probes.holdQuery(/FROM organizations WHERE id = \$1 FOR UPDATE/, 'after'),
        'the org delete',
      );
      try {
        const deleting = as(owner, http().delete(`/api/orgs/${org}`)).then((res) => res);
        await hold.arrived;
        const finishing = deletion().finish(p.id);
        await probes.lockWaiters(1);
        hold.release();
        expect((await deleting).status).toBe(200);
        expect(await finishing).toBe(true);
      } finally {
        hold.restore();
      }
      expect(await probes.deadlocksSince(before)).toBe(0);
      await noEventHolds(p.email);
    });
  });

  it("17b: the scrub deleting expired invites addressed to the person in two orgs, and a co-member's mark holding the first org's pending invites, both complete", async () => {
    const owner = await person('invites-owner');
    const p = await person('invites-scrubbed');
    const q = await person('invites-marking');
    const [low, high] = [
      await teamOrg(owner, 'Expired invites one'),
      await teamOrg(owner, 'Expired invites two'),
    ].sort();
    for (const org of [low!, high!]) await addMember(db, org, q.id, 'member');
    await deletion().mark(p.id);
    for (const org of [high!, low!]) {
      await db.query(
        `INSERT INTO org_invites (id, org_id, email, role, token, created_by, created_at, expires_at)
         VALUES (gen_random_uuid(), $1, $2, 'member', md5(random()::text), $3, now() - interval '2 days', now() - interval '1 day')`,
        [org, p.email, owner.id],
      );
    }
    const before = await probes.deadlocks();
    const hold = bounded(
      probes.holdQuery(
        /FROM org_invites WHERE org_id = \$1 AND accepted_at IS NULL ORDER BY id FOR UPDATE/,
        'after',
      ),
      'the mark',
    );
    try {
      const marked = deletion()
        .mark(q.id)
        .then(
          () => null,
          (err: unknown) => err,
        );
      await hold.arrived;
      const finishing = deletion().finish(p.id);
      await probes.lockWaiters(1);
      hold.release();
      expect(await marked).toBeNull();
      expect(await finishing).toBe(true);
    } finally {
      hold.restore();
    }
    expect(await probes.deadlocksSince(before)).toBe(0);
    const { rows } = await db.query(`SELECT 1 FROM org_invites WHERE lower(email) = lower($1)`, [p.email]);
    expect(rows).toEqual([]);
  });

  async function sharedWorkflow(
    label: string,
  ): Promise<{ p: Account; owner: Account; org: string; wf: string }> {
    const owner = await person(`${label}-owner`);
    const p = await person(label);
    const org = await teamOrg(owner, `Shared ${label}`);
    await addMember(db, org, p.id, 'admin');
    const wf = await deployAs(app, p.session, org, `${label} flow`);
    return { p, owner, org, wf };
  }

  it('19: a pointer move holding the workflow row when the detach starts lands first, and the detach then reassigns the workflow', async () => {
    const { p, owner, org, wf } = await sharedWorkflow('pointer-moved');
    const [staging] = (
      await db.query<{ id: string }>(`SELECT id FROM environments WHERE org_id = $1 AND name = 'staging'`, [
        org,
      ])
    ).rows as [{ id: string }];
    const [{ id: version }] = (
      await db.query<{ id: string }>(`SELECT id FROM workflow_versions WHERE workflow_id = $1`, [wf])
    ).rows as [{ id: string }];
    await deletion().mark(p.id);
    const before = await probes.deadlocks();
    const hold = bounded(
      probes.holdQuery(/FROM workflows WHERE id = \$1 FOR NO KEY UPDATE/, 'after'),
      'the promote',
    );
    try {
      const promoting = as(owner, http().post(`/api/workflows/${wf}/promote`), org)
        .send({ environment_id: staging.id, version_id: version })
        .then((res) => res);
      await hold.arrived;
      const finishing = deletion().finish(p.id);
      await probes.lockWaiters(1);
      hold.release();
      expect((await promoting).status).toBe(201);
      expect(await finishing).toBe(true);
    } finally {
      hold.restore();
    }
    expect(await probes.deadlocksSince(before)).toBe(0);
    expect((await db.query(`SELECT user_id FROM workflows WHERE id = $1`, [wf])).rows).toEqual([
      { user_id: owner.id },
    ]);
    expect(
      (
        await db.query(`SELECT 1 FROM workflow_env_pointers WHERE workflow_id = $1 AND environment_id = $2`, [
          wf,
          staging.id,
        ])
      ).rows,
    ).toHaveLength(1);
  });

  it('20: a workflow delete holding the workflow row when the detach starts lands first, and the detach moves on', async () => {
    const { p, owner, org, wf } = await sharedWorkflow('deleted-under');
    await deletion().mark(p.id);
    const hold = bounded(
      probes.holdQuery(/FROM workflows WHERE id = \$1 FOR UPDATE/, 'after'),
      'the workflow delete',
    );
    try {
      const deleting = as(owner, http().delete(`/api/workflows/${wf}`), org).then((res) => res);
      await hold.arrived;
      const finishing = deletion().finish(p.id);
      await probes.lockWaiters(1);
      hold.release();
      expect((await deleting).status).toBe(200);
      expect(await finishing).toBe(true);
    } finally {
      hold.restore();
    }
    expect((await db.query(`SELECT 1 FROM workflows WHERE id = $1`, [wf])).rows).toEqual([]);
    expect(await finishedNow(p.id)).toBe(true);
  });

  it('21: a branch delete holding the branch when the detach starts lands first, and the detach then rewrites only what is left', async () => {
    const { p, owner, org, wf } = await sharedWorkflow('branch-deleted');
    await as(p, http().post(`/api/workflows/${wf}/branches`), org)
      .send({ name: 'lane' })
      .expect(201);
    await as(p, http().post(`/api/workflows/${wf}/commit`), org)
      .send({ workflow_json: laneDoc(), branch: 'lane' })
      .expect(201);
    await deletion().mark(p.id);
    const before = await probes.deadlocks();
    const hold = bounded(
      probes.holdQuery(/FROM workflow_reviews\s+WHERE workflow_id = \$1 AND \(source_branch_id/, 'after'),
      'the branch delete',
    );
    try {
      const deleting = as(owner, http().delete(`/api/workflows/${wf}/branches/lane`), org).then((res) => res);
      await hold.arrived;
      const finishing = deletion().finish(p.id);
      await probes.lockWaiters(1);
      hold.release();
      expect((await deleting).status).toBe(200);
      expect(await finishing).toBe(true);
    } finally {
      hold.restore();
    }
    expect(await probes.deadlocksSince(before)).toBe(0);
    const { rows } = await db.query<{ author: string }>(
      `SELECT DISTINCT author FROM workflow_versions WHERE workflow_id = $1 AND author_id = $2`,
      [wf, p.id],
    );
    expect(rows).toEqual([{ author: 'Deleted user' }]);
    expect(
      (await db.query(`SELECT 1 FROM workflow_branches WHERE workflow_id = $1 AND name = 'lane'`, [wf])).rows,
    ).toEqual([]);
  });

  it('a branch deleted while the finish takes the name of a key off its reviews and comments ends without a deadlock', async () => {
    const [owner, p] = [await person('unnaming-owner'), await person('unnaming')];
    const org = await teamOrg(owner, 'Unnaming');
    await addMember(db, org, p.id, 'member');
    const wf = await deployAs(app, owner.session, org, 'unnamed');
    const at = `/api/workflows/${wf}`;
    const key = {
      session: await insertApiKey(db, p.id, org, { scopes: Object.keys(TEAM_SCOPES) }),
    } as Account;
    await as(owner, http().post(`${at}/branches`), org)
      .send({ name: 'lane' })
      .expect(201);
    // Its version there makes the finish take the branch too: before the reviews, as the delete does.
    await as(p, http().post(`${at}/commit`), org)
      .send({ workflow_json: laneDoc(), branch: 'lane' })
      .expect(201);
    const review = await as(key, http().post(`${at}/reviews`), org)
      .send({ source_branch: 'lane', title: 'Lane' })
      .expect(201);
    await as(key, http().post(`${at}/reviews/${review.body.id as string}/comments`), org)
      .send({ body: 'Seen' })
      .expect(201);
    await deletion().mark(p.id);
    const before = await probes.deadlocks();
    const hold = bounded(
      probes.holdQuery(/FROM workflow_reviews\s+WHERE workflow_id = \$1 AND \(source_branch_id/),
      'the branch delete, before it takes the reviews',
    );
    try {
      const deleting = as(owner, http().delete(`${at}/branches/lane`), org).then((res) => res);
      await hold.arrived;
      const finishing = deletion().finish(p.id);
      await probes.lockWaiters(1);
      hold.release();
      expect((await deleting).status).toBe(200);
      expect(await finishing).toBe(true);
    } finally {
      hold.restore();
    }
    expect(await probes.deadlocksSince(before)).toBe(0);
    expect((await db.query(`SELECT 1 FROM workflow_reviews WHERE workflow_id = $1`, [wf])).rows).toEqual([]);
  });
});
