import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import type { INestApplication } from '@nestjs/common';
import { Client } from 'pg';
import request from 'supertest';

import { AccountDeletionService } from '../src/accounts/account-deletion.service';
import { deletionFinished, markDeletion, OWN_ROWS } from '../src/accounts/account-deletion.sql';
import { recordLeaving } from '../src/accounts/held-addresses';
import { EncryptionService } from '../src/common/crypto/encryption.service';
import { sqlOverClient } from '../src/database/sql-port';
import { DbosRuntime } from '../src/dbos/dbos-runtime';
import { OrgManagementService } from '../src/orgs/org-management.service';
import { RunRetentionService } from '../src/runs/run-retention.service';
import { addMember, insertAccount, sessionFor, type Account } from './support/accounts';
import { insertApiKey } from './support/api-keys';
import { columnsHolding as columnsHoldingIn } from './support/columns-holding';
import { bootDeletionApp, deployAs } from './support/deletion-harness';
import { THIS_SERVICE } from './support/service-process';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const SECRET_KEY = 'account-deletion-e2e-secret-key-long-enough-for-hs256';

/** The foreign keys to users(id) that keep naming a tombstone: shared workspaces' history, and its own emptied personal workspace. */
const KEPT_REFERENCES = [
  'domain_events.actor_user_id',
  'organizations.personal_owner_id',
  'review_approvals.reviewer_id',
  'review_comments.author_id',
  'workflow_branches.created_by',
  'workflow_reviews.author_id',
];

/** Where a finished tombstone's id may still be read: those references, its own row and placeholder address, its emptied workspace's membership, and its versions, runs and events in shared workspaces. */
const ID_MAY_STAY = new Set([
  ...KEPT_REFERENCES,
  'users.id',
  'users.email',
  'org_members.user_id',
  'workflow_versions.author_id',
  'runtime_runs.id',
  'runtime_runs.user_id',
  'runtime_runs.started_by_id',
  'runtime_run_steps.run_id',
  'runtime_blobs.run_id',
  'domain_events.subject_id',
  'domain_events.payload',
]);

const approvalPlan = (id: string) => ({
  id,
  nodes: [{ kind: 'waitForEvent', id: 'approve', topic: 'approval', timeoutMs: 600_000 }],
});

describe('account deletion (e2e, isolated DB, DBOS on, local sessions)', () => {
  let app: INestApplication;
  let db: Client;
  let databaseUrl = '';
  let witness: Account;
  const revoked: string[] = [];
  const http = (): ReturnType<typeof request> => request(app.getHttpServer());
  const as = (who: Account | string, r: request.Test): request.Test =>
    r.set('Authorization', `Bearer ${typeof who === 'string' ? who : who.session}`);
  const deletion = (): AccountDeletionService => app.get(AccountDeletionService);
  const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

  async function boot(): Promise<void> {
    app = await bootDeletionApp(revoked);
  }

  const person = (label: string): Promise<Account> => insertAccount(db, label, SECRET_KEY);

  async function teamOrg(owner: Account, name: string): Promise<string> {
    return (await app.get(OrgManagementService).createOrg(owner.id, name)).id;
  }

  async function managedConnection(
    owner: string,
    orgId: string | null,
    status = 'active',
  ): Promise<{ id: string; account: string }> {
    const id = randomUUID();
    const account = `ca_${id.slice(0, 8)}`;
    const credential = app
      .get(EncryptionService)
      .encryptToken(JSON.stringify({ connected_account_id: account }));
    await db.query(
      `INSERT INTO connections (id, user_id, provider, auth_type, credential, status, org_id, created_at)
       VALUES ($1, $2, 'slack', 'managed', $3, $4, $5, now())`,
      [id, owner, credential, status, orgId],
    );
    return { id, account };
  }

  const deploy = (who: Account, orgId: string, name: string): Promise<string> =>
    deployAs(app, who.session, orgId, name);

  /** Deletes through the route, then waits for the finish the route started. */
  async function deleteAccount(who: Account): Promise<void> {
    await as(who, http().post('/api/account/deletion')).send({ confirm_email: who.email }).expect(202);
    await expect(deletion().finish(who.id)).resolves.toBeDefined();
  }

  async function finished(id: string): Promise<boolean> {
    const { rows } = await db.query<{ email: string; deleted_at: Date | null }>(
      `SELECT email, deleted_at FROM users WHERE id = $1`,
      [id],
    );
    return rows[0]?.deleted_at != null && rows[0].email === `deleted-${id}@deleted.invalid`;
  }

  async function untilRun(who: Account, runId: string, status: string): Promise<void> {
    for (let i = 0; i < 200; i++) {
      const res = await as(who, http().get(`/api/runs/${runId}`));
      if (res.status === 200 && res.body.status === status) return;
      await pause(50);
    }
    throw new Error(`run ${runId} never reached ${status}`);
  }

  const columnsHolding = (needle: string): Promise<string[]> => columnsHoldingIn(db, needle);

  const cli = (
    args: string[],
    input: string,
    onOut: (out: string) => void = () => undefined,
  ): Promise<{ code: number; out: string; err: string }> =>
    new Promise((resolve) => {
      const child = spawn(
        process.execPath,
        ['-r', 'ts-node/register/transpile-only', 'src/scripts/delete-account.cli.ts', ...args],
        { cwd: THIS_SERVICE, env: { PATH: process.env.PATH, DATABASE_URL: databaseUrl } },
      );
      let out = '';
      let err = '';
      child.stdout.on('data', (b: Buffer) => onOut((out += b.toString())));
      child.stderr.on('data', (b: Buffer) => (err += b.toString()));
      child.stdin.end(input);
      child.on('close', (code) => resolve({ code: code ?? -1, out, err }));
    });

  const otherCli = (
    script: string,
    args: string[],
    input = '',
    env: Record<string, string> = {},
  ): Promise<{ code: number; out: string }> =>
    new Promise((resolve) => {
      const child = execFile(
        process.execPath,
        ['-r', 'ts-node/register/transpile-only', `src/scripts/${script}`, ...args],
        { cwd: THIS_SERVICE, env: { PATH: process.env.PATH, DATABASE_URL: databaseUrl, ...env } },
        (error, stdout, stderr) =>
          resolve({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, out: stdout + stderr }),
      );
      child.stdin?.end(input);
    });

  beforeAll(async () => {
    databaseUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: databaseUrl });
    await db.connect();
    process.env.DATABASE_URL = databaseUrl;
    process.env.PGBOSS_ENABLED = 'false';
    process.env.THROTTLE_LIMIT = '10000';
    process.env.MOCK_AUTH = 'false';
    process.env.LOCAL_AUTH_ENABLED = 'true';
    process.env.SECRET_KEY = SECRET_KEY;
    process.env.DRIFT_POLL_INTERVAL_SECONDS = '0';
    process.env.DBOS_ENABLED = 'true';
    delete process.env.DBOS_SYSTEM_DATABASE_URL;
    witness = await person('witness');
    await boot();
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db.end();
    process.env.DATABASE_URL = ADMIN_URL;
    process.env.DBOS_ENABLED = 'false';
  }, 60_000);

  beforeEach(() => {
    revoked.length = 0;
  });

  it('1: deletes a person with a promoted workflow, a run, a composer thread, a managed connection, a variable, an API key, platform keys, an identity and two-step verification, and leaves their id only in shared history and their email and name nowhere', async () => {
    const p = await person('whole');
    const shared = await teamOrg(witness, 'Shared for whole');
    const invite = await as(witness, http().post(`/api/orgs/${shared}/invites`))
      .send({ email: p.email, role: 'admin' })
      .expect(201);
    await as(p, http().post(`/api/orgs/invites/${invite.body.token as string}/accept`)).expect(200);
    await deploy(p, p.personalOrg, 'personal flow');
    const sharedFlow = await deploy(p, shared, 'shared flow');
    const fired = await http()
      .post(`/api/hooks/${sharedFlow}/production`)
      .send({ hello: 'world' })
      .expect(202);
    await untilRun(p, fired.body.run_id as string, 'completed');
    const conn = await managedConnection(p.id, null);
    await insertApiKey(db, p.id, p.personalOrg);
    await insertApiKey(db, p.id, shared);
    await db.query(
      `INSERT INTO platform_secrets (name, user_id, secret) VALUES ('anthropic_api_key', $1, 'enc')`,
      [p.id],
    );
    await db.query(
      `INSERT INTO platform_secrets (name, org_id, secret) VALUES ('anthropic_api_key', $1, 'enc')`,
      [p.personalOrg],
    );
    await db.query(
      `INSERT INTO user_identities (id, user_id, issuer, subject, email_at_link) VALUES (gen_random_uuid(), $1, 'https://accounts.google.com', $2, $3)`,
      [p.id, `g-${p.id}`, p.email],
    );
    await db.query(
      `INSERT INTO user_settings (id, user_id, github_repo) VALUES (gen_random_uuid(), $1, $2)`,
      [p.id, p.email],
    );
    await db.query(`INSERT INTO user_totp (user_id, secret_enc, confirmed_at) VALUES ($1, 'sealed', now())`, [
      p.id,
    ]);
    await db.query(
      `INSERT INTO user_backup_codes (id, user_id, code_hash) VALUES (gen_random_uuid(), $1, repeat('a', 64))`,
      [p.id],
    );
    await db.query(
      `INSERT INTO idempotency_keys (id, user_id, idempotency_key, method, path, response_body)
       VALUES (gen_random_uuid(), $1, 'k', 'POST', '/x', json_build_object('email', $2::text))`,
      [p.id, p.email],
    );
    const thread = await db.query<{ id: string }>(
      `INSERT INTO composer_threads (user_key, workflow_id) VALUES ($1, $2) RETURNING id`,
      [p.id, sharedFlow],
    );
    await db.query(
      `INSERT INTO composer_thread_events (thread_id, seq, event) VALUES ($1, 1, jsonb_build_object('said', $2::text))`,
      [thread.rows[0]!.id, p.email],
    );

    const { rows: envRows } = await db.query<{ id: string }>(
      `SELECT id FROM environments WHERE org_id = $1`,
      [p.personalOrg],
    );
    const envs = envRows.length;
    await as(p, http().post('/api/variables'))
      .send({ name: 'contact', type: 'text', default_value: p.email, values: { [envRows[0]!.id]: p.email } })
      .expect(201);

    await deleteAccount(p);

    expect(await finished(p.id)).toBe(true);
    expect(revoked).toEqual([conn.account]);
    expect(await columnsHolding(p.email)).toEqual([]);
    expect(await columnsHolding(p.name)).toEqual([]);
    expect((await columnsHolding(p.id)).filter((c) => !ID_MAY_STAY.has(c))).toEqual([]);
    const { rows: personal } = await db.query(
      `SELECT o.name, (SELECT count(*)::int FROM environments e WHERE e.org_id = o.id) AS envs
         FROM organizations o WHERE o.id = $1`,
      [p.personalOrg],
    );
    expect(personal).toEqual([{ name: 'Deleted user', envs }]);
    const runsOf = `SELECT count(*)::int AS n FROM runtime_runs WHERE workflow_id = $1`;
    expect((await db.query(runsOf, [sharedFlow])).rows[0].n).toBe(1);
    await db.query(
      `UPDATE runtime_runs SET finished_at = now() - interval '400 days' WHERE workflow_id = $1`,
      [sharedFlow],
    );
    await app.get(RunRetentionService).prune(new AbortController().signal);
    expect((await db.query(runsOf, [sharedFlow])).rows[0].n).toBe(0);
  });

  it('2: cancels a run in flight through the one cancel and deletes its DBOS workflow before its rows', async () => {
    const p = await person('inflight');
    const runId = `ad-${randomUUID()}`;
    const parked = as(p, http().post('/api/runs'))
      .send({ plan: approvalPlan(`plan-${runId}`), run_id: runId })
      .then((res) => res);
    await untilRun(p, runId, 'waiting');
    const scoped = (
      await db.query<{ id: string }>(`SELECT id FROM runtime_runs WHERE id LIKE '%' || $1`, [runId])
    ).rows[0]!.id;
    expect((await app.get(DbosRuntime).workflowStates([scoped])).size).toBe(1);

    await as(p, http().post('/api/account/deletion')).send({ confirm_email: p.email }).expect(202);
    expect((await parked).status).toBe(409);
    await deletion().finish(p.id);

    expect(await finished(p.id)).toBe(true);
    expect((await db.query(`SELECT 1 FROM runtime_runs WHERE id = $1`, [scoped])).rows).toEqual([]);
    expect((await app.get(DbosRuntime).workflowStates([scoped])).size).toBe(0);
  });

  it('3: refuses while the person is the last owner of an org with other members or owns connections its environments use, naming every blocker and changing nothing, and never because Clerk made the account', async () => {
    const p = await person('blocked');
    const org = await teamOrg(p, 'Owned by blocked');
    await addMember(db, org, witness.id, 'member');
    const conn = await managedConnection(p.id, org);
    const [env] = (
      await db.query<{ id: string }>(`SELECT id FROM environments WHERE org_id = $1 LIMIT 1`, [org])
    ).rows;
    await db.query(
      `INSERT INTO environment_connections (environment_id, app, connection_id) VALUES ($1, 'slack', $2)`,
      [env!.id, conn.id],
    );
    await db.query(`UPDATE users SET clerk_user_id = $2 WHERE id = $1`, [
      p.id,
      'user_2abcdefghijklmnopqrstu',
    ]);

    const preview = await as(p, http().get('/api/account/deletion')).expect(200);
    const refused = await as(p, http().post('/api/account/deletion'))
      .send({ confirm_email: p.email })
      .expect(409);

    const codes = (refused.body.blockers as Array<{ code: string }>).map((b) => b.code).sort();
    expect(codes).toEqual(['last_owner', 'stranded_connections']);
    expect(refused.body.blockers).toContainEqual(
      expect.objectContaining({
        message:
          'The environments of "Owned by blocked" use an account of yours. Before your Sarati account can be deleted, an owner or admin replaces or removes it under Integrations → Environments, or you disconnect it under Integrations.',
      }),
    );
    expect((preview.body.blockers as Array<{ code: string }>).map((b) => b.code).sort()).toEqual(codes);
    const { rows } = await db.query(
      `SELECT u.deleted_at, (SELECT count(*)::int FROM org_members WHERE user_id = u.id) AS memberships
         FROM users u WHERE u.id = $1`,
      [p.id],
    );
    expect(rows).toEqual([{ deleted_at: null, memberships: 2 }]);
    await as(p, http().get('/api/auth/me')).expect(200);
  });

  it('4: deletes an org the person alone belongs to with its workflows, and leaves another with its reviews, comments, approvals and versions, each shown as Deleted user', async () => {
    const p = await person('author');
    const alone = await teamOrg(p, 'Alone');
    await deploy(p, alone, 'alone flow');
    const shared = await teamOrg(witness, 'Reviewed');
    await addMember(db, shared, p.id, 'admin');
    const wf = await deploy(p, shared, 'reviewed flow');
    const [main] = (
      await db.query<{ id: string }>(`SELECT id FROM workflow_branches WHERE workflow_id = $1`, [wf])
    ).rows;
    const review = await db.query<{ id: string }>(
      `INSERT INTO workflow_reviews (workflow_id, source_branch_id, target_branch_id, title, author_id)
       VALUES ($1, $2, $2, 'p asks', $3) RETURNING id`,
      [wf, main!.id, p.id],
    );
    await db.query(`INSERT INTO review_comments (review_id, author_id, body) VALUES ($1, $2, 'p said')`, [
      review.rows[0]!.id,
      p.id,
    ]);
    await db.query(
      `INSERT INTO review_approvals (review_id, reviewer_id, decision) VALUES ($1, $2, 'approved')`,
      [review.rows[0]!.id, p.id],
    );

    await deleteAccount(p);

    expect((await db.query(`SELECT 1 FROM organizations WHERE id = $1`, [alone])).rows).toEqual([]);
    const listed = await as(
      witness,
      http().get(`/api/workflows/${wf}/reviews`).set('X-Org-Id', shared),
    ).expect(200);
    expect(JSON.stringify(listed.body)).toContain('Deleted user');
    expect(JSON.stringify(listed.body)).not.toContain(p.name);
    const detail = await as(
      witness,
      http().get(`/api/workflows/${wf}/reviews/${review.rows[0]!.id}`).set('X-Org-Id', shared),
    ).expect(200);
    expect(JSON.stringify(detail.body)).not.toContain(p.name);
    const versions = await as(
      witness,
      http().get(`/api/workflows/${wf}/versions`).set('X-Org-Id', shared),
    ).expect(200);
    expect(JSON.stringify(versions.body)).toContain('Deleted user');
    expect(JSON.stringify(versions.body)).not.toContain(p.name);
  });

  it("5: an org workflow the person created keeps firing after they are deleted, and each run is listed in the org's earliest-joined owner's history", async () => {
    const owner = await person('heir');
    const later = await person('later-owner');
    const p = await person('creator');
    const org = await teamOrg(owner, 'Keeps firing');
    await addMember(db, org, later.id, 'owner', new Date(Date.now() + 1_000));
    await addMember(db, org, p.id, 'admin');
    const wf = await deploy(p, org, 'fires on');

    await deleteAccount(p);

    const fired = await http().post(`/api/hooks/${wf}/production`).send({ x: 1 }).expect(202);
    const runId = fired.body.run_id as string;
    await untilRun(owner, runId, 'completed');
    const { rows } = await db.query(`SELECT user_id FROM workflows WHERE id = $1`, [wf]);
    expect(rows).toEqual([{ user_id: owner.id }]);
    const listed = await as(owner, http().get('/api/runs').set('X-Org-Id', org)).expect(200);
    expect((listed.body.runs as Array<{ run_id: string }>).map((r) => r.run_id)).toContain(runId);
  });

  it('6: refuses a session, an API key, an MCP call, a password sign-in, set-password and link-sso from the moment the mark commits', async () => {
    const p = await person('doors');
    await db.query(`UPDATE users SET password_checked_at = now() WHERE id = $1`, [p.id]);
    const key = await insertApiKey(db, p.id, p.personalOrg);
    await as(p, http().get('/api/auth/me')).expect(200);
    await as(key, http().get('/api/auth/me')).expect(200);

    const sweep = jest.spyOn(deletion(), 'sweep').mockResolvedValue();
    try {
      await deletion().mark(p.id);

      await as(p, http().get('/api/auth/me')).expect(401);
      await as(key, http().get('/api/auth/me')).expect(401);
      await as(key, http().post('/mcp'))
        .set('Accept', 'application/json, text/event-stream')
        .send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
        .expect(401);
      const login = await http().post('/api/auth/local/login').send({ email: p.email, password: p.password });
      expect(login.status).toBe(401);
      const setPassword = await otherCli('set-password.cli.ts', [p.email], 'a-new-password-long-enough\n');
      expect(setPassword.code).not.toBe(0);
      expect(setPassword.out).toMatch(/No account with the email/);
      const linkSso = await otherCli('link-sso.cli.ts', [p.id, 'sub-1'], '', {
        OIDC_ISSUER: 'https://idp.example.com/',
      });
      expect(linkSso.code).not.toBe(0);
      expect(linkSso.out).toMatch(/deleted/i);
      const { rows } = await db.query(
        `SELECT hashed_password, password_checked_at FROM users WHERE id = $1`,
        [p.id],
      );
      expect(rows).toEqual([{ hashed_password: null, password_checked_at: null }]);
      await deletion().finish(p.id);
    } finally {
      sweep.mockRestore();
    }
  });

  it('7: the same email registers again through a pending invite while the finish has not run, as a fresh, empty account', async () => {
    const p = await person('returns');
    const org = await teamOrg(witness, 'Invites back');
    const invite = await as(witness, http().post(`/api/orgs/${org}/invites`))
      .send({ email: p.email })
      .expect(201);

    const sweep = jest.spyOn(deletion(), 'sweep').mockResolvedValue();
    try {
      await deletion().mark(p.id);

      const registered = await http()
        .post('/api/auth/local/register')
        .send({ email: p.email, password: 'a-fresh-password-long-enough', invite_token: invite.body.token })
        .expect(201);
      const { rows } = await db.query<{ id: string }>(
        `SELECT id FROM users WHERE lower(email) = lower($1) AND deleted_at IS NULL`,
        [p.email],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]!.id).not.toBe(p.id);
      expect(registered.body.token).toBeTruthy();
      await deletion().finish(p.id);
      expect(await finished(p.id)).toBe(true);
      const fresh = await db.query(
        `SELECT (SELECT count(*)::int FROM org_members WHERE user_id = $1) AS memberships,
              (SELECT count(*)::int FROM workflows WHERE user_id = $1) AS workflows`,
        [rows[0]!.id],
      );
      expect(fresh.rows).toEqual([{ memberships: 2, workflows: 0 }]);
    } finally {
      sweep.mockRestore();
    }
  });

  it("10: requires a session signed in or re-verified within 10 minutes, re-verified in place by its password, refuses an API key, and refuses a confirmation that is not the account's email", async () => {
    const p = await person('reauth');
    const stale = await sessionFor(db, p.id, SECRET_KEY, { verifiedAgoMs: 11 * 60_000 });
    const key = await insertApiKey(db, p.id, p.personalOrg);

    const preview = await as(stale, http().get('/api/account/deletion')).expect(200);
    expect(preview.body.reauth_required).toBe(true);
    const old = await as(stale, http().post('/api/account/deletion'))
      .send({ confirm_email: p.email })
      .expect(403);
    expect(old.body.code).toBe('reauth_required');
    const wrongPassword = await as(stale, http().post('/api/auth/session/reverify'))
      .send({ password: `${p.password}-not` })
      .expect(401);
    expect(wrongPassword.body.code).toBe('invalid_credentials');
    const confirmed = await as(stale, http().post('/api/auth/session/reverify'))
      .send({ password: p.password })
      .expect(200);
    expect(
      (await as(confirmed.body.token, http().get('/api/account/deletion')).expect(200)).body.reauth_required,
    ).toBe(false);
    await as(key, http().post('/api/account/deletion')).send({ confirm_email: p.email }).expect(403);
    const wrong = await as(p, http().post('/api/account/deletion'))
      .send({ confirm_email: witness.email })
      .expect(400);
    expect(wrong.body.code).toBe('confirm_email_mismatch');
    expect((await as(p, http().get('/api/account/deletion')).expect(200)).body.reauth_required).toBe(false);
    const { rows } = await db.query(`SELECT deleted_at FROM users WHERE id = $1`, [p.id]);
    expect(rows).toEqual([{ deleted_at: null }]);
    await as(p, http().post('/api/account/deletion'))
      .send({ confirm_email: ` ${p.email.toUpperCase()} ` })
      .expect(202);
    await deletion().finish(p.id);
  });

  it('12: deletes an inactive cluster connection the person left behind in an org they left before, and revokes it at Composio', async () => {
    const p = await person('left-behind');
    const org = await teamOrg(witness, 'Left before');
    await addMember(db, org, p.id, 'member');
    const conn = await managedConnection(p.id, org, 'expired');
    await as(p, http().delete(`/api/orgs/${org}/members/${p.id}`)).expect(200);

    await deleteAccount(p);

    expect((await db.query(`SELECT 1 FROM connections WHERE id = $1`, [conn.id])).rows).toEqual([]);
    expect(revoked).toEqual([conn.account]);
    expect(await finished(p.id)).toBe(true);
  });

  it('G1: a personal connection and a shared-org workflow a straggling request commits after the finish are swept by the next pass, the connection revoked and the workflow reassigned', async () => {
    const p = await person('straggler');
    const org = await teamOrg(witness, 'Straggled into');
    await deleteAccount(p);
    expect(await finished(p.id)).toBe(true);

    const pass = deletion().sweep.bind(deletion());
    const sweep = jest.spyOn(deletion(), 'sweep').mockResolvedValue();
    try {
      const conn = await managedConnection(p.id, null);
      const wf = await deploy(witness, org, 'straggled');
      await db.query(`UPDATE workflows SET user_id = $2 WHERE id = $1`, [wf, p.id]);
      revoked.length = 0;

      await pass();

      expect((await db.query(`SELECT 1 FROM connections WHERE id = $1`, [conn.id])).rows).toEqual([]);
      expect(revoked).toEqual([conn.account]);
      expect((await db.query(`SELECT user_id FROM workflows WHERE id = $1`, [wf])).rows).toEqual([
        { user_id: witness.id },
      ]);
    } finally {
      sweep.mockRestore();
    }
  });

  it('G3: an invite accept straggling past the finish is swept by the next pass: the membership goes, the accepted invite holding the address goes, and only then is the deletion finished again', async () => {
    const p = await person('straggling-accept');
    const org = await teamOrg(witness, 'Accepted late');
    await deleteAccount(p);
    expect(await finished(p.id)).toBe(true);

    const pass = deletion().sweep.bind(deletion());
    const sweep = jest.spyOn(deletion(), 'sweep').mockResolvedValue();
    try {
      const invite = await db.query<{ id: string }>(
        `INSERT INTO org_invites (id, org_id, email, role, token, created_by, created_at, expires_at, accepted_by, accepted_at)
       VALUES (gen_random_uuid(), $1, $2, 'member', $3, $4, now(), now() + interval '7 days', $5, now()) RETURNING id`,
        [org, p.email, randomUUID().replaceAll('-', ''), witness.id, p.id],
      );
      await addMember(db, org, p.id, 'member');
      expect(await deletionFinished(sqlOverClient(db), p.id)).toBe(false);

      await pass();

      expect((await db.query(`SELECT 1 FROM org_invites WHERE id = $1`, [invite.rows[0]!.id])).rows).toEqual(
        [],
      );
      expect(
        (await db.query(`SELECT 1 FROM org_members WHERE user_id = $1 AND org_id = $2`, [p.id, org])).rows,
      ).toEqual([]);
      expect(await columnsHolding(p.email)).toEqual([]);
      expect(await deletionFinished(sqlOverClient(db), p.id)).toBe(true);
    } finally {
      sweep.mockRestore();
    }
  });

  it('G4: an invite a straggling request made after the finish forgets its maker on the next pass, which alone keeps the deletion unfinished', async () => {
    const p = await person('straggling-invite');
    const org = await teamOrg(witness, 'Invited late');
    await deleteAccount(p);

    const pass = deletion().sweep.bind(deletion());
    const sweep = jest.spyOn(deletion(), 'sweep').mockResolvedValue();
    try {
      const invite = await db.query<{ id: string }>(
        `INSERT INTO org_invites (id, org_id, email, role, token, created_by, created_at, expires_at)
       VALUES (gen_random_uuid(), $1, 'someone.else@e2e.local', 'member', $2, $3, now(), now() + interval '7 days') RETURNING id`,
        [org, randomUUID().replaceAll('-', ''), p.id],
      );
      expect(await deletionFinished(sqlOverClient(db), p.id)).toBe(false);

      await pass();

      expect(
        (await db.query(`SELECT created_by FROM org_invites WHERE id = $1`, [invite.rows[0]!.id])).rows,
      ).toEqual([{ created_by: null }]);
      expect(await deletionFinished(sqlOverClient(db), p.id)).toBe(true);
    } finally {
      sweep.mockRestore();
    }
  });

  it('G5: an authenticator and backup codes a straggling request wrote after the finish keep the deletion unfinished until the next pass deletes them', async () => {
    const p = await person('straggling-two-step');
    await deleteAccount(p);
    expect(await finished(p.id)).toBe(true);

    const pass = deletion().sweep.bind(deletion());
    const sweep = jest.spyOn(deletion(), 'sweep').mockResolvedValue();
    try {
      await db.query(
        `INSERT INTO user_totp (user_id, secret_enc, confirmed_at) VALUES ($1, 'sealed', now())`,
        [p.id],
      );
      await db.query(
        `INSERT INTO user_backup_codes (id, user_id, code_hash) VALUES (gen_random_uuid(), $1, repeat('b', 64))`,
        [p.id],
      );
      expect(await deletionFinished(sqlOverClient(db), p.id)).toBe(false);

      await pass();

      expect(
        (
          await db.query(
            `SELECT (SELECT count(*)::int FROM user_totp WHERE user_id = $1) AS totp,
                  (SELECT count(*)::int FROM user_backup_codes WHERE user_id = $1) AS codes`,
            [p.id],
          )
        ).rows,
      ).toEqual([{ totp: 0, codes: 0 }]);
      expect(await deletionFinished(sqlOverClient(db), p.id)).toBe(true);
    } finally {
      sweep.mockRestore();
    }
  });

  it("1b: an address the person held before their provider moved them to another leaves the shared workspaces' records too", async () => {
    const p = await person('mover');
    const shared = await teamOrg(witness, 'Knew the old address');
    const invite = await as(witness, http().post(`/api/orgs/${shared}/invites`))
      .send({ email: p.email, role: 'member' })
      .expect(201);
    await as(p, http().post(`/api/orgs/invites/${invite.body.token as string}/accept`)).expect(200);
    const moved = `moved-${p.email}`;
    await db.query(`UPDATE users SET email = $2 WHERE id = $1`, [p.id, moved]);

    await as(p, http().post('/api/account/deletion')).send({ confirm_email: moved }).expect(202);
    await deletion().finish(p.id);

    expect(await finished(p.id)).toBe(true);
    expect(await columnsHolding(moved)).toEqual([]);
    expect(await columnsHolding(p.email)).toEqual([]);
  });

  it('1d: an address an invite the person accepted was sent to leaves the records of a workspace deleted since, after their provider moved them to another', async () => {
    const p = await person('joined-deleted');
    const team = await teamOrg(witness, 'Deleted after the join');
    const invite = await as(witness, http().post(`/api/orgs/${team}/invites`))
      .send({ email: p.email, role: 'member' })
      .expect(201);
    await as(p, http().post(`/api/orgs/invites/${invite.body.token as string}/accept`)).expect(200);
    await as(witness, http().delete(`/api/orgs/${team}`)).expect(200);
    const moved = `moved-${p.email}`;
    await db.query(`UPDATE users SET email = $2 WHERE id = $1`, [p.id, moved]);

    await as(p, http().post('/api/account/deletion')).send({ confirm_email: moved }).expect(202);
    await deletion().finish(p.id);

    expect(await finished(p.id)).toBe(true);
    expect(await columnsHolding(p.email)).toEqual([]);
    expect(await columnsHolding(moved)).toEqual([]);
  });

  it('1f: the address leaves the records under every spelling of its domain an earlier release recorded it in, and another mailbox spelled alike stays', async () => {
    const p = await person('spelled');
    const local = p.email.slice(0, p.email.indexOf('@'));
    await db.query(`UPDATE users SET email = $2 WHERE id = $1`, [p.id, `${local}@bücher.example`]);
    const team = await teamOrg(witness, 'Spelled apart');
    const recorded = [
      `${local}@bü\u00adcher.example`,
      `${local.toUpperCase()}@XN--BCHER-KVA.example`,
      `${local}@\uff42ücher.example`,
    ];
    const other = `${local}-other@bü\u00adcher.example`;
    for (const [org, email] of [
      ...recorded.map((email) => [team, email]),
      [null, recorded[0]],
      [team, other],
    ]) {
      await db.query(
        `INSERT INTO domain_events (id, org_id, actor_user_id, type, subject_type, subject_id, payload, created_at)
         VALUES (gen_random_uuid(), $1, $2, 'org.invite_revoked', 'org_invite', gen_random_uuid()::text,
                 json_build_object('email', $3::text, 'role', 'member'), now() - interval '1 day')`,
        [org, witness.id, email],
      );
    }

    await as(p, http().post('/api/account/deletion'))
      .send({ confirm_email: `${local}@bücher.example` })
      .expect(202);
    await deletion().finish(p.id);

    expect(await finished(p.id)).toBe(true);
    for (const email of recorded) expect([email, await columnsHolding(email)]).toEqual([email, []]);
    expect(await columnsHolding(other)).toEqual(['domain_events.payload']);
  });

  it('1g: an address the person never confirmed leaves the records when an earlier version made the mark, as that version took it out', async () => {
    const p = await person('legacy-unconfirmed');
    await db.query(`UPDATE users SET email_verified = false WHERE id = $1`, [p.id]);
    const team = await teamOrg(witness, 'Invited an unconfirmed address');
    const invite = await as(witness, http().post(`/api/orgs/${team}/invites`))
      .send({ email: p.email, role: 'member' })
      .expect(201);
    await as(witness, http().delete(`/api/orgs/${team}/invites/${invite.body.id as string}`)).expect(200);
    expect(await columnsHolding(p.email)).toEqual(['domain_events.payload', 'users.email']);

    const marker = new Client({ connectionString: databaseUrl });
    await marker.connect();
    try {
      await marker.query('BEGIN');
      expect((await markDeletion(sqlOverClient(marker), p.id, false)).blockers).toEqual([]);
      await marker.query(`UPDATE users SET email_held_at_mark = NULL WHERE id = $1`, [p.id]);
      await marker.query('COMMIT');
    } finally {
      await marker.end();
    }
    await deletion().finish(p.id);

    expect(await finished(p.id)).toBe(true);
    expect(await columnsHolding(p.email)).toEqual([]);
  });

  /** An invite `owner` sent `email` from a new workspace, revoked: the workspace. */
  async function revokedIn(owner: Account, email: string): Promise<string> {
    const org = await teamOrg(owner, `Revoked ${randomUUID().slice(0, 8)}`);
    const sent = await as(owner, http().post(`/api/orgs/${org}/invites`))
      .send({ email, role: 'member' })
      .expect(201);
    await as(owner, http().delete(`/api/orgs/${org}/invites/${sent.body.id as string}`)).expect(200);
    return org;
  }

  /** The address each event of `org` names, in its order. */
  async function eventEmails(org: string): Promise<Array<string | null>> {
    const { rows } = await db.query<{ email: string | null }>(
      `SELECT payload ->> 'email' AS email FROM domain_events
        WHERE org_id = $1 AND type IN ('org.member_invited', 'org.invite_revoked') ORDER BY type`,
      [org],
    );
    return rows.map((row) => row.email);
  }

  it('1h: a mark an earlier version made of an account using an address another account holds confirmed takes that address out only of the records made before the holder was made, none of the holder’s', async () => {
    const holder = await person('legacy-holder');
    const holders = await revokedIn(witness, holder.email);
    const edge = await teamOrg(witness, 'Recorded as the holder was made');
    await db.query(
      `WITH made AS (UPDATE users SET created_at = date_trunc('milliseconds', created_at) WHERE id = $3 RETURNING created_at)
       INSERT INTO domain_events (id, org_id, actor_user_id, type, subject_type, subject_id, payload, created_at)
       SELECT gen_random_uuid(), $1, $2, t.type, 'org_invite', gen_random_uuid()::text,
              json_build_object('email', $4::text, 'role', 'member'), made.created_at - t.ago
         FROM made, (VALUES ('org.member_invited', interval '1 millisecond'), ('org.invite_revoked', interval '0')) AS t(type, ago)`,
      [edge, witness.id, holder.id, holder.email],
    );
    const p = await person('legacy-planted');
    await db.query(`UPDATE users SET email = $2, email_verified = false WHERE id = $1`, [p.id, holder.email]);

    const marker = new Client({ connectionString: databaseUrl });
    await marker.connect();
    try {
      await marker.query('BEGIN');
      expect((await markDeletion(sqlOverClient(marker), p.id, false)).blockers).toEqual([]);
      await marker.query(`UPDATE users SET email_held_at_mark = NULL WHERE id = $1`, [p.id]);
      await marker.query('COMMIT');
    } finally {
      await marker.end();
    }
    await deletion().finish(p.id);

    expect(await finished(p.id)).toBe(true);
    expect(await eventEmails(holders)).toEqual([holder.email, holder.email]);
    expect(await eventEmails(edge)).toEqual([holder.email, null]);
  });

  it('1l: a mark an earlier version made of an account using an address another account was marked holding, which cleared when that account was made, takes it out of that account’s records too, as that account’s own finish does', async () => {
    const holder = await person('marked-holder');
    const holders = await revokedIn(witness, holder.email);
    const p = await person('legacy-planted-marked');
    await db.query(`UPDATE users SET email = $2, email_verified = false WHERE id = $1`, [p.id, holder.email]);
    const sweep = jest.spyOn(deletion(), 'sweep').mockResolvedValue();
    const marker = new Client({ connectionString: databaseUrl });
    await marker.connect();
    try {
      await deletion().mark(holder.id);
      await marker.query('BEGIN');
      expect((await markDeletion(sqlOverClient(marker), p.id, false)).blockers).toEqual([]);
      await marker.query(`UPDATE users SET email_held_at_mark = NULL WHERE id = $1`, [p.id]);
      await marker.query('COMMIT');

      expect(await deletion().finish(p.id)).toBe(true);
      expect(await eventEmails(holders)).toEqual([null, null]);
      expect(await deletion().finish(holder.id)).toBe(true);
      expect(await finished(holder.id)).toBe(true);
    } finally {
      sweep.mockRestore();
      await marker.end();
    }
  });

  it('1m: a mark an earlier version made of an account using an address a live account holds confirmed, made at a time unknown, takes that address out of none of the records, as any of them may be that account’s', async () => {
    const holder = await person('undated-holder');
    const holders = await revokedIn(witness, holder.email);
    await db.query(`UPDATE users SET created_at = NULL WHERE id = $1`, [holder.id]);
    const p = await person('legacy-planted-undated');
    await db.query(`UPDATE users SET email = $2, email_verified = false WHERE id = $1`, [p.id, holder.email]);

    const marker = new Client({ connectionString: databaseUrl });
    await marker.connect();
    try {
      await marker.query('BEGIN');
      expect((await markDeletion(sqlOverClient(marker), p.id, false)).blockers).toEqual([]);
      await marker.query(`UPDATE users SET email_held_at_mark = NULL WHERE id = $1`, [p.id]);
      await marker.query('COMMIT');
    } finally {
      await marker.end();
    }
    await deletion().finish(p.id);

    expect(await finished(p.id)).toBe(true);
    expect(
      (await db.query(`SELECT deleted_at, email_verified, created_at FROM users WHERE id = $1`, [holder.id]))
        .rows,
    ).toEqual([{ deleted_at: null, email_verified: true, created_at: null }]);
    expect(await eventEmails(holders)).toEqual([holder.email, holder.email]);
  });

  it('1n: a mark an earlier version made of an account using an address a live account left since, made at a time unknown, takes that address out of none of the records, as any of them may be that account’s', async () => {
    const holder = await person('undated-leaver');
    const holders = await revokedIn(witness, holder.email);
    await db.query(`UPDATE users SET created_at = NULL WHERE id = $1`, [holder.id]);
    await recordLeaving(sqlOverClient(db), holder.id, { email: holder.email, confirmed: true });
    await db.query(`UPDATE users SET email = $2 WHERE id = $1`, [holder.id, `moved-${holder.email}`]);
    const p = await person('legacy-planted-undated-leaver');
    await db.query(`UPDATE users SET email = $2, email_verified = false WHERE id = $1`, [p.id, holder.email]);

    const marker = new Client({ connectionString: databaseUrl });
    await marker.connect();
    try {
      await marker.query('BEGIN');
      expect((await markDeletion(sqlOverClient(marker), p.id, false)).blockers).toEqual([]);
      await marker.query(`UPDATE users SET email_held_at_mark = NULL WHERE id = $1`, [p.id]);
      await marker.query('COMMIT');
    } finally {
      await marker.end();
    }
    await deletion().finish(p.id);

    expect(await finished(p.id)).toBe(true);
    expect(
      (await db.query(`SELECT deleted_at, created_at FROM users WHERE id = $1`, [holder.id])).rows,
    ).toEqual([{ deleted_at: null, created_at: null }]);
    expect(await eventEmails(holders)).toEqual([holder.email, holder.email]);
  });

  /** The address each `org.invite_revoked` event of `org` names, oldest first. */
  async function revokedByAge(org: string): Promise<Array<string | null>> {
    const { rows } = await db.query<{ email: string | null }>(
      `SELECT payload ->> 'email' AS email FROM domain_events
        WHERE org_id = $1 AND type = 'org.invite_revoked' ORDER BY created_at`,
      [org],
    );
    return rows.map((row) => row.email);
  }

  /** Gives the account `id` the address `email`, as if it was made `ago` (an interval) with it. */
  async function madeAgo(id: string, email: string, ago: string): Promise<void> {
    await db.query(
      `UPDATE users SET email = $2, created_at = date_trunc('milliseconds', now() - $3::interval) WHERE id = $1`,
      [id, email, ago],
    );
  }

  /** An invite to `email` the witness revoked in `team`, recorded `ago` (an interval). */
  async function revokedAgo(team: string, email: string, ago: string): Promise<void> {
    await db.query(
      `INSERT INTO domain_events (id, org_id, actor_user_id, type, subject_type, subject_id, payload, created_at)
       VALUES (gen_random_uuid(), $1, $2, 'org.invite_revoked', 'org_invite', gen_random_uuid()::text,
               json_build_object('email', $3::text, 'role', 'member'), now() - $4::interval)`,
      [team, witness.id, email, ago],
    );
  }

  /** Moves the account `who` off its address `ago` (an interval) as v0.2.30's single sign-on did: an issuer `user.email_changed` event naming no address, and no leaving kept. */
  async function movedBySsoAgo(who: Account, ago: string): Promise<void> {
    await db.query(
      `WITH moved AS (UPDATE users SET email = $2 WHERE id = $1)
       INSERT INTO domain_events (id, org_id, actor_user_id, type, subject_type, subject_id, payload, created_at)
       VALUES (gen_random_uuid(), $3, $1, 'user.email_changed', 'user', $1::text,
               json_build_object('issuer', 'https://idp.e2e.local'),
               date_trunc('milliseconds', now() - $4::interval))`,
      [who.id, `moved-${who.email}`, who.personalOrg, ago],
    );
  }

  /** The 1 ms before the account `id` was made. */
  async function beforeMade(id: string): Promise<Date> {
    const { rows } = await db.query<{ at: Date }>(
      `SELECT created_at - interval '1 millisecond' AS at FROM users WHERE id = $1`,
      [id],
    );
    return rows[0]!.at;
  }

  /** Each `held_addresses` row of the accounts `named`, as [its account's name, held_from, held_until], by name and then held_until. */
  async function spansOf(named: Record<string, string>): Promise<Array<[string, Date | null, Date]>> {
    const { rows } = await db.query<{ user_id: string; held_from: Date | null; held_until: Date }>(
      `SELECT user_id, held_from, held_until FROM held_addresses WHERE user_id = ANY($1::uuid[])`,
      [Object.values(named)],
    );
    const name = new Map(Object.entries(named).map(([label, id]) => [id, label]));
    return rows
      .map((row): [string, Date | null, Date] => [name.get(row.user_id)!, row.held_from, row.held_until])
      .sort(([a, , x], [b, , y]) => a.localeCompare(b) || x.getTime() - y.getTime());
  }

  /** One account confirmed at a mailbox's ASCII spelling an hour ago, another made half an hour ago at its Unicode spelling, records naming it the millisecond before and the millisecond the second was made and since, then a boot, where the first gives the mailbox up to the second. */
  async function mailboxGivenUp(label: string) {
    const yields = await person(`${label}-yields`);
    const holds = await person(`${label}-holds`);
    const local = `${label}-${randomUUID().slice(0, 8)}`;
    const ascii = `${local}@xn--bcher-kva.example`;
    const unicode = `${local}@bücher.example`;
    const team = await teamOrg(witness, `Knew ${label} in both spellings`);
    const recorded = (email: string, at: string) =>
      db.query(
        `INSERT INTO domain_events (id, org_id, actor_user_id, type, subject_type, subject_id, payload, created_at)
         SELECT gen_random_uuid(), $1, $2, 'org.invite_revoked', 'org_invite', gen_random_uuid()::text,
                json_build_object('email', $3::text, 'role', 'member'), ${at}
           FROM users h WHERE h.id = $4`,
        [team, witness.id, email, holds.id],
      );
    await madeAgo(yields.id, ascii, '60 minutes');
    await madeAgo(holds.id, unicode, '30 minutes');
    await recorded(ascii, `h.created_at - interval '1 millisecond'`);
    await recorded(ascii, 'h.created_at');
    await recorded(unicode, `h.created_at + interval '10 minutes'`);
    await app.close();
    await boot();
    expect(
      (await db.query(`SELECT email, email_verified FROM users WHERE id = $1`, [yields.id])).rows,
    ).toEqual([{ email: unicode, email_verified: false }]);
    return { yields, holds, ascii, unicode, team };
  }

  it('1i: an account that gave up its mailbox at boot to one made after it, holding it in another spelling, takes none of the records naming it when deleted, and the holder deleted after it takes them all', async () => {
    const { yields, holds, ascii, unicode, team } = await mailboxGivenUp('yields-first');

    await deletion().mark(yields.id);
    await deletion().finish(yields.id);
    expect(await finished(yields.id)).toBe(true);
    expect(await revokedByAge(team)).toEqual([ascii, ascii, unicode]);

    await deletion().mark(holds.id);
    await deletion().finish(holds.id);
    expect(await revokedByAge(team)).toEqual([null, null, null]);
  });

  it('1o: deleting the account a mailbox was given up to at boot takes none of the records made before it was made, which the account that gave it up may have held, and deleting that account after it takes none either', async () => {
    const { yields, holds, ascii, team } = await mailboxGivenUp('holds-first');

    await deletion().mark(holds.id);
    await deletion().finish(holds.id);
    expect(await finished(holds.id)).toBe(true);
    expect(await revokedByAge(team)).toEqual([ascii, null, null]);

    await deletion().mark(yields.id);
    await deletion().finish(yields.id);
    expect(await finished(yields.id)).toBe(true);
    expect(await revokedByAge(team)).toEqual([ascii, null, null]);
  });

  it('1p: an account made at a time unknown that gave up its mailbox at boot keeps an end that holds nothing the moment before the holder was made, and one that gave it up to a holder made at a time unknown keeps none', async () => {
    const pairs: Array<{ yields: Account; holds: Account; unicode: string }> = [];
    for (const undated of ['holds', 'yields'] as const) {
      const local = `undated-${undated}-${randomUUID().slice(0, 8)}`;
      const pair = {
        yields: await person(`undated-${undated}-yields`),
        holds: await person(`undated-${undated}-holds`),
        unicode: `${local}@bücher.example`,
      };
      await db.query(`UPDATE users SET email = $2 WHERE id = $1`, [
        pair.yields.id,
        `${local}@xn--bcher-kva.example`,
      ]);
      await db.query(
        `UPDATE users SET email = $2, created_at = date_trunc('milliseconds', created_at) WHERE id = $1`,
        [pair.holds.id, pair.unicode],
      );
      await db.query(`UPDATE users SET created_at = NULL WHERE id = $1`, [pair[undated].id]);
      pairs.push(pair);
    }
    const yielders = pairs.map((pair) => pair.yields.id);
    await app.close();
    await boot();

    expect(
      (await db.query(`SELECT email_verified FROM users WHERE id = ANY($1::uuid[])`, [yielders])).rows,
    ).toEqual([{ email_verified: false }, { email_verified: false }]);
    const { rows } = await db.query<{ email: string; before_holder: boolean; empty: boolean }>(
      `SELECT h.email, h.held_until = k.created_at - interval '1 millisecond' AS before_holder,
              h.held_from IS NOT DISTINCT FROM h.held_until AS empty
         FROM held_addresses h, users k WHERE h.user_id = ANY($1::uuid[]) AND k.id = $2`,
      [yielders, pairs[1]!.holds.id],
    );
    expect(rows).toEqual([{ email: pairs[1]!.unicode, before_holder: true, empty: true }]);
  });

  /** Accounts confirmed at a mailbox's ASCII, soft-hyphened and Unicode spellings, made 90, 60 and 30 minutes ago, and a record naming each one's spelling 10 minutes after it was made; the Unicode one keeps the mailbox at the next boot. */
  async function mailboxHeldThrice(label: string) {
    const first = await person(`${label}-first`);
    const second = await person(`${label}-second`);
    const keeper = await person(`${label}-keeper`);
    const local = `${label}-${randomUUID().slice(0, 8)}`;
    const spelled = [`${local}@xn--bcher-kva.example`, `${local}@bü­cher.example`, `${local}@bücher.example`];
    const team = await teamOrg(witness, `Knew ${label} in three spellings`);
    for (const [i, who] of [first, second, keeper].entries()) {
      await madeAgo(who.id, spelled[i]!, `${90 - 30 * i} minutes`);
      await revokedAgo(team, spelled[i]!, `${80 - 30 * i} minutes`);
    }
    return { first, second, keeper, spelled, team };
  }

  it('1q: of three accounts holding one mailbox under three spellings at boot, each that gave it up takes none of the records naming it when deleted and keeps an end that holds nothing the moment before the one keeping it was made, which takes those made since while either remains and every one once both are gone', async () => {
    const secondGoes = await mailboxHeldThrice('second-goes');
    const firstGoes = await mailboxHeldThrice('first-goes');
    await app.close();
    await boot();
    const spans = [];
    for (const { first, second, keeper } of [secondGoes, firstGoes]) {
      const kept = await beforeMade(keeper.id);
      spans.push({
        found: await spansOf({ first: first.id, second: second.id, keeper: keeper.id }),
        expected: [
          ['first', kept, kept],
          ['second', kept, kept],
        ],
      });
    }

    const [ascii, hidden, unicode] = secondGoes.spelled;
    await deletion().mark(secondGoes.second.id);
    await deletion().finish(secondGoes.second.id);
    expect(await revokedByAge(secondGoes.team)).toEqual([ascii, hidden, unicode]);
    await deletion().mark(secondGoes.first.id);
    await deletion().finish(secondGoes.first.id);
    expect(await revokedByAge(secondGoes.team)).toEqual([ascii, hidden, unicode]);
    await deletion().mark(secondGoes.keeper.id);
    await deletion().finish(secondGoes.keeper.id);
    expect(await revokedByAge(secondGoes.team)).toEqual([null, null, null]);

    await deletion().mark(firstGoes.first.id);
    await deletion().finish(firstGoes.first.id);
    expect(await revokedByAge(firstGoes.team)).toEqual(firstGoes.spelled);
    await deletion().mark(firstGoes.keeper.id);
    await deletion().finish(firstGoes.keeper.id);
    expect(await revokedByAge(firstGoes.team)).toEqual([...firstGoes.spelled.slice(0, 2), null]);
    expect(spans.map((s) => s.found)).toEqual(spans.map((s) => s.expected));
  });

  it('1r: an account that gave up its mailbox at boot, to one holding it in a spelling no earlier version kept apart, takes when deleted none of the records naming it, those an earlier account that left its spelling without a record held among them', async () => {
    const earlier = await person('held-it-earlier');
    const yields = await person('yields-later');
    const holds = await person('holds-it-now');
    const local = `held-earlier-${randomUUID().slice(0, 8)}`;
    const hidden = `${local}@ex\u00adample.example`;
    const plain = `${local}@example.example`;
    const team = await teamOrg(witness, 'Knew it before the account that gave it up');
    await madeAgo(earlier.id, hidden, '120 minutes');
    await revokedAgo(team, hidden, '110 minutes');
    await db.query(`UPDATE users SET email = $2 WHERE id = $1`, [earlier.id, `moved-${earlier.email}`]);
    await madeAgo(yields.id, hidden, '90 minutes');
    await revokedAgo(team, hidden, '80 minutes');
    await madeAgo(holds.id, plain, '30 minutes');
    await revokedAgo(team, plain, '20 minutes');
    await app.close();
    await boot();

    await deletion().mark(yields.id);
    await deletion().finish(yields.id);

    expect(await finished(yields.id)).toBe(true);
    expect(await revokedByAge(team)).toEqual([hidden, hidden, plain]);
    expect(
      (await db.query(`SELECT deleted_at, email_verified FROM users WHERE id = $1`, [earlier.id])).rows,
    ).toEqual([{ deleted_at: null, email_verified: true }]);
  });

  it('1s: of two accounts on a mailbox at boot, the one keeping it moved to it by single sign-on on an earlier version after it was made, deleting that one takes none of the records made before the move, and deleting the other none naming it, whichever of the two was made first', async () => {
    const cases = [];
    for (const [label, yieldsFirst, deleted] of [
      ['yields-first', true, 'holds'],
      ['holds-first', false, 'holds'],
      ['yields-deleted', true, 'yields'],
    ] as const) {
      const yields = await person(`moved-to-${label}-yields`);
      const holds = await person(`moved-to-${label}-holds`);
      const local = `moved-to-${label}-${randomUUID().slice(0, 8)}`;
      const ascii = `${local}@xn--bcher-kva.example`;
      const unicode = `${local}@bücher.example`;
      const team = await teamOrg(witness, `Knew ${label} before the move`);
      await madeAgo(yields.id, ascii, yieldsFirst ? '60 minutes' : '50 minutes');
      await madeAgo(holds.id, holds.email, yieldsFirst ? '50 minutes' : '60 minutes');
      await revokedAgo(team, ascii, '55 minutes');
      await revokedAgo(team, ascii, '40 minutes');
      const { rows } = await db.query<{ at: Date }>(
        `WITH moved AS (UPDATE users SET email = $2 WHERE id = $1)
         INSERT INTO domain_events (id, org_id, actor_user_id, type, subject_type, subject_id, payload, created_at)
         VALUES (gen_random_uuid(), $3, $1, 'user.email_changed', 'user', $1::text,
                 json_build_object('issuer', 'https://idp.e2e.local'),
                 date_trunc('milliseconds', now() - interval '30 minutes'))
         RETURNING created_at - interval '1 millisecond' AS at`,
        [holds.id, unicode, holds.personalOrg],
      );
      await revokedAgo(team, unicode, '20 minutes');
      const left = deleted === 'holds' ? [ascii, ascii, null] : [ascii, ascii, unicode];
      cases.push({ yields, holds, deleted, team, left, spans: [['yields', rows[0]!.at, rows[0]!.at]] });
    }
    await app.close();
    await boot();

    for (const { yields, holds, deleted, team, left, spans } of cases) {
      const found = await spansOf({ yields: yields.id });
      const [goes, stays] = deleted === 'holds' ? [holds, yields] : [yields, holds];
      await deletion().mark(goes.id);
      await deletion().finish(goes.id);
      expect(await revokedByAge(team)).toEqual(left);
      expect((await db.query(`SELECT deleted_at FROM users WHERE id = $1`, [stays.id])).rows).toEqual([
        { deleted_at: null },
      ]);
      expect(found).toEqual(spans);
    }
  });

  it('1t: an account that gave up its mailbox at boot takes, when deleted, none of the records of the one that kept it once that one left it without a record', async () => {
    const trio = await mailboxHeldThrice('kept-then-left');
    const pair = await mailboxGivenUp('kept-then-left');
    for (const keeper of [pair.holds, trio.keeper]) {
      await db.query(`UPDATE users SET email = $2 WHERE id = $1`, [keeper.id, `moved-${keeper.email}`]);
    }

    await deletion().mark(pair.yields.id);
    await deletion().finish(pair.yields.id);
    await deletion().mark(trio.second.id);
    await deletion().finish(trio.second.id);

    expect([await finished(pair.yields.id), await finished(trio.second.id)]).toEqual([true, true]);
    expect([await revokedByAge(pair.team), await revokedByAge(trio.team)]).toEqual([
      [pair.ascii, pair.ascii, pair.unicode],
      trio.spelled,
    ]);
    expect(
      (
        await db.query(
          `SELECT count(*)::int AS live FROM users WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL AND email_verified`,
          [[pair.holds.id, trio.keeper.id]],
        )
      ).rows,
    ).toEqual([{ live: 2 }]);
  });

  it('1u: an account that gave up its mailbox at boot takes, when deleted, none of the records of one that held the mailbox beside it in another spelling, or before it in its own, and left without a record, nor of the holder before that was made, whether or not its own making is known', async () => {
    const cases: Array<{ yields: Account; others: Account[]; team: string; left: string[] }> = [];
    for (const how of ['sso', 'move'] as const) {
      const local = `beside-${how}-${randomUUID().slice(0, 8)}`;
      const [ascii, hidden, unicode] = [
        `${local}@xn--bcher-kva.example`,
        `${local}@bü\u00adcher.example`,
        `${local}@bücher.example`,
      ];
      const team = await teamOrg(witness, `Knew ${local}`);
      const [yields, beside, holds] = [
        await person(`beside-${how}-yields`),
        await person(`beside-${how}-beside`),
        await person(`beside-${how}-holds`),
      ];
      await madeAgo(yields.id, ascii, '120 minutes');
      await revokedAgo(team, ascii, '110 minutes');
      await madeAgo(beside.id, hidden, '90 minutes');
      await revokedAgo(team, hidden, '80 minutes');
      if (how === 'sso') await movedBySsoAgo(beside, '70 minutes');
      else await db.query(`UPDATE users SET email_verified = false WHERE id = $1`, [beside.id]);
      await madeAgo(holds.id, unicode, '30 minutes');
      await revokedAgo(team, unicode, '20 minutes');
      cases.push({ yields, others: [beside, holds], team, left: [ascii, hidden, unicode] });
    }
    const undated: string[] = [];
    {
      const local = `before-undated-${randomUUID().slice(0, 8)}`;
      const [ascii, unicode] = [`${local}@xn--bcher-kva.example`, `${local}@bücher.example`];
      const team = await teamOrg(witness, `Knew ${local}`);
      const [earlier, yields, holds] = [
        await person('before-undated-earlier'),
        await person('before-undated-yields'),
        await person('before-undated-holds'),
      ];
      await madeAgo(earlier.id, ascii, '120 minutes');
      await revokedAgo(team, ascii, '110 minutes');
      await movedBySsoAgo(earlier, '100 minutes');
      await madeAgo(yields.id, ascii, '90 minutes');
      await revokedAgo(team, ascii, '80 minutes');
      await madeAgo(holds.id, unicode, '30 minutes');
      await revokedAgo(team, unicode, '20 minutes');
      undated.push(yields.id);
      cases.push({ yields, others: [earlier, holds], team, left: [ascii, ascii, unicode] });
    }
    {
      const local = `after-undated-${randomUUID().slice(0, 8)}`;
      const [ascii, unicode] = [`${local}@xn--bcher-kva.example`, `${local}@bücher.example`];
      const team = await teamOrg(witness, `Knew ${local}`);
      const [holds, yields] = [await person('after-undated-holds'), await person('after-undated-yields')];
      await revokedAgo(team, unicode, '40 minutes');
      await madeAgo(holds.id, unicode, '30 minutes');
      await revokedAgo(team, unicode, '20 minutes');
      await madeAgo(yields.id, ascii, '10 minutes');
      await revokedAgo(team, ascii, '5 minutes');
      undated.push(yields.id);
      cases.push({ yields, others: [holds], team, left: [unicode, unicode, ascii] });
    }
    await db.query(`UPDATE users SET created_at = NULL WHERE id = ANY($1::uuid[])`, [undated]);
    await app.close();
    await boot();

    const found = [];
    for (const { yields, others, team } of cases) {
      await deletion().mark(yields.id);
      await deletion().finish(yields.id);
      const { rows } = await db.query<{ live: number }>(
        `SELECT count(*)::int AS live FROM users WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL`,
        [others.map((other) => other.id)],
      );
      found.push([await finished(yields.id), await revokedByAge(team), rows[0]!.live]);
    }
    expect(found).toEqual(cases.map(({ others, left }) => [true, left, others.length]));
  });

  it('1j: an address the person left before leavings were kept, known only by an invite they accepted, leaves the records made before the account holding it confirmed now was made, and none of that account’s', async () => {
    const p = await person('left-unkept');
    const team = await teamOrg(witness, 'Accepted before the move');
    const sent = await as(witness, http().post(`/api/orgs/${team}/invites`))
      .send({ email: p.email, role: 'member' })
      .expect(201);
    await as(p, http().post(`/api/orgs/invites/${sent.body.token as string}/accept`)).expect(200);
    const theirs = await revokedIn(witness, p.email);
    const moved = `moved-${p.email}`;
    await db.query(`UPDATE users SET email = $2 WHERE id = $1`, [p.id, moved]);
    const holder = await person('holds-it-now');
    await db.query(`UPDATE users SET email = $2 WHERE id = $1`, [holder.id, p.email]);
    const holders = await revokedIn(witness, p.email);

    await as(p, http().post('/api/account/deletion')).send({ confirm_email: moved }).expect(202);
    await deletion().finish(p.id);

    expect(await finished(p.id)).toBe(true);
    expect(await eventEmails(team)).toEqual([null]);
    expect((await db.query(`SELECT 1 FROM org_invites WHERE id = $1`, [sent.body.id])).rows).toEqual([]);
    expect(await eventEmails(theirs)).toEqual([null, null]);
    expect(await eventEmails(holders)).toEqual([p.email, p.email]);
  });

  it('1k: an address the person left takes none of the records made since another account holds it, whichever spelling of its domain that account holds it under', async () => {
    const p = await person('left-spelled');
    const holder = await person('holds-spelled');
    const local = `spelled-${randomUUID().slice(0, 8)}`;
    const unicode = `${local}@bücher.example`;
    const ascii = `${local}@xn--bcher-kva.example`;
    const team = await teamOrg(witness, 'Recorded both spellings');
    await db.query(
      `INSERT INTO domain_events (id, org_id, actor_user_id, type, subject_type, subject_id, payload, created_at)
       VALUES (gen_random_uuid(), $1, $2, 'org.member_invited', 'org_invite', gen_random_uuid()::text,
               json_build_object('email', $3::text, 'role', 'member'), now() - interval '1 second')`,
      [team, witness.id, unicode],
    );
    await recordLeaving(sqlOverClient(db), p.id, { email: unicode, confirmed: true });
    await db.query(`UPDATE users SET email = $2 WHERE id = $1`, [holder.id, ascii]);
    await db.query(
      `INSERT INTO domain_events (id, org_id, actor_user_id, type, subject_type, subject_id, payload, created_at)
       SELECT gen_random_uuid(), $1, $2, 'org.invite_revoked', 'org_invite', gen_random_uuid()::text,
              json_build_object('email', $3::text, 'role', 'member'), h.held_until + interval '1 microsecond'
         FROM held_addresses h WHERE h.user_id = $4`,
      [team, witness.id, ascii, p.id],
    );

    await deletion().mark(p.id);
    await deletion().finish(p.id);

    expect(await finished(p.id)).toBe(true);
    expect(await eventEmails(team)).toEqual([ascii, null]);
  });

  const vouchedAt = (label: string, email?: string): Promise<Account> =>
    insertAccount(db, label, SECRET_KEY, { vouched: true, ...(email ? { email } : {}) });
  /** A code waiting at `email`'s mailbox: a stranger's sign-up, or `userId`'s reset. */
  async function codeAt(email: string, userId: string | null = null): Promise<string> {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO email_challenges (id, purpose, email, mailbox, user_id, expires_at)
       VALUES (gen_random_uuid(), $2, $1::text, canonical_email($1::text), $3, now() + interval '10 minutes')
       RETURNING id`,
      [email, userId === null ? 'sign_up' : 'password_reset', userId],
    );
    return rows[0]!.id;
  }
  const waitingCodes = async (ids: string[]): Promise<number> =>
    (await db.query(`SELECT 1 FROM email_challenges WHERE id = ANY($1::uuid[])`, [ids])).rowCount ?? 0;
  const standing = async (id: string): Promise<unknown> =>
    (await db.query(`SELECT email_verified, email_vouched FROM users WHERE id = $1`, [id])).rows[0];

  it('14: takes a vouched address no account overrides out of its records and its codes at its mailbox, as a confirmed one, and leaves its tombstone neither confirmed nor vouched', async () => {
    const earlier = await person('vouch-earlier');
    const address = earlier.email;
    const earliers = await revokedIn(witness, address);
    await recordLeaving(sqlOverClient(db), earlier.id, { email: address, confirmed: true });
    await db.query(`UPDATE users SET email = $2 WHERE id = $1`, [earlier.id, `moved-${address}`]);
    const v = await vouchedAt('vouch-alone', address);
    const theirs = await revokedIn(witness, address);
    const stranger = await codeAt(address);

    const sweep = jest.spyOn(deletion(), 'sweep').mockResolvedValue();
    try {
      await deletion().mark(v.id);
      expect(await standing(v.id)).toEqual({ email_verified: false, email_vouched: false });
      expect(await waitingCodes([stranger])).toBe(0);
      await deletion().finish(v.id);
    } finally {
      sweep.mockRestore();
    }

    expect(await finished(v.id)).toBe(true);
    expect(await standing(v.id)).toEqual({ email_verified: false, email_vouched: false });
    expect(await eventEmails(theirs)).toEqual([null, null]);
    expect(await eventEmails(earliers)).toEqual([address, address]);
    expect(
      (await db.query(`SELECT succeeded FROM held_addresses WHERE user_id = $1`, [earlier.id])).rows,
    ).toEqual([{ succeeded: true }]);
  });

  it('15: takes an overridden vouched address out of none of the prover’s records and none of its codes, and the prover’s deletion takes the records made while it was only vouched', async () => {
    const v = await vouchedAt('vouch-overridden');
    const whileVouched = await revokedIn(witness, v.email);
    const prover = await insertAccount(db, 'vouch-prover', SECRET_KEY, { email: v.email });
    const provers = await revokedIn(witness, v.email);
    const codes = [await codeAt(v.email), await codeAt(v.email, prover.id)];

    await deletion().mark(v.id);
    await deletion().finish(v.id);

    expect(await finished(v.id)).toBe(true);
    expect(await standing(v.id)).toEqual({ email_verified: false, email_vouched: false });
    expect(await waitingCodes(codes)).toBe(2);
    expect([await eventEmails(whileVouched), await eventEmails(provers)]).toEqual([
      [v.email, v.email],
      [v.email, v.email],
    ]);

    await deletion().mark(prover.id);
    await deletion().finish(prover.id);
    expect([await eventEmails(whileVouched), await eventEmails(provers)]).toEqual([
      [null, null],
      [null, null],
    ]);
  });

  it('15c: an account that left an address, with a record or without one, deleted while an invite vouches for that address, takes it out only of the records made before it left or before the vouched account was made, whether or not a prover has since overridden the vouch', async () => {
    const recorded = await person('vouch-left-recorded');
    const kept = recorded.email;
    const beforeKept = await revokedIn(witness, kept);
    await recordLeaving(sqlOverClient(db), recorded.id, { email: kept, confirmed: true });
    await db.query(`UPDATE users SET email = $2 WHERE id = $1`, [recorded.id, `moved-${kept}`]);
    await vouchedAt('vouch-after-recorded', kept);
    const sinceKept = await revokedIn(witness, kept);

    const leftUnkept = async (label: string, proven: boolean) => {
      const p = await person(label);
      const team = await teamOrg(witness, `Accepted by ${label}`);
      const sent = await as(witness, http().post(`/api/orgs/${team}/invites`))
        .send({ email: p.email, role: 'member' })
        .expect(201);
      await as(p, http().post(`/api/orgs/invites/${sent.body.token as string}/accept`)).expect(200);
      const before = await revokedIn(witness, p.email);
      await db.query(`UPDATE users SET email = $2 WHERE id = $1`, [p.id, `moved-${p.email}`]);
      await vouchedAt(`${label}-vouched`, p.email);
      const vouched = await revokedIn(witness, p.email);
      if (proven) await insertAccount(db, `${label}-prover`, SECRET_KEY, { email: p.email });
      const since = await revokedIn(witness, p.email);
      return { p, team, before, vouched, since };
    };
    const alone = await leftUnkept('vouch-left-unkept', false);
    const overridden = await leftUnkept('vouch-left-unkept-proven', true);

    for (const p of [recorded, alone.p, overridden.p]) {
      await deletion().mark(p.id);
      await deletion().finish(p.id);
    }

    expect([await eventEmails(beforeKept), await eventEmails(sinceKept)]).toEqual([
      [null, null],
      [kept, kept],
    ]);
    for (const left of [alone, overridden]) {
      const at = left.p.email;
      expect({
        team: await eventEmails(left.team),
        before: await eventEmails(left.before),
        vouched: await eventEmails(left.vouched),
        since: await eventEmails(left.since),
      }).toEqual({ team: [null], before: [null, null], vouched: [at, at], since: [at, at] });
    }
  });

  it('15d: an account that signed up through a no-mail invite, its vouch since overridden, takes the address out only of the invite it accepted, whether it still uses the address or has moved off it', async () => {
    const squat = async (label: string, movesOff: boolean) => {
      const address = `${label}-${randomUUID().slice(0, 8)}@e2e.local`;
      const before = await revokedIn(witness, address);
      const team = await teamOrg(witness, `Joined by ${label}`);
      const sent = await as(witness, http().post(`/api/orgs/${team}/invites`))
        .send({ email: address, role: 'member' })
        .expect(201);
      const signedUp = await http()
        .post('/api/auth/local/register')
        .send({
          email: address,
          password: 'a-long-enough-password-9137',
          invite_token: sent.body.token as string,
        })
        .expect(201);
      const id = signedUp.body.user.id as string;
      expect({ standing: await standing(id), joined: signedUp.body.joined_org_id }).toEqual({
        standing: { email_verified: false, email_vouched: true },
        joined: team,
      });
      const vouched = await revokedIn(witness, address);
      await pause(5);
      await insertAccount(db, `${label}-prover`, SECRET_KEY, { email: address });
      const provers = await revokedIn(witness, address);
      if (movesOff) {
        await db.query(
          `UPDATE users SET email = $2, email_verified = true, email_vouched = false WHERE id = $1`,
          [id, `moved-${address}`],
        );
      }
      return { id, address, before, team, vouched, provers };
    };
    const stays = await squat('vouch-joined-stays', false);
    const moved = await squat('vouch-joined-moved', true);

    for (const s of [stays, moved]) {
      await deletion().mark(s.id);
      await deletion().finish(s.id);
      expect(await finished(s.id)).toBe(true);
      expect({
        team: await eventEmails(s.team),
        before: await eventEmails(s.before),
        vouched: await eventEmails(s.vouched),
        provers: await eventEmails(s.provers),
      }).toEqual({
        team: [null],
        before: [s.address, s.address],
        vouched: [s.address, s.address],
        provers: [s.address, s.address],
      });
    }
  });

  it('15b: sarati-delete-account given an address two accounts use deletes neither and names both, confirmed and vouched; given the vouched one’s id it deletes that one', async () => {
    const holder = await person('cli-shared-holder');
    const v = await vouchedAt('cli-shared-vouched', holder.email);
    const refused = await cli([holder.email.toUpperCase()], `${holder.email}\n`);
    expect({ code: refused.code, out: refused.out, err: refused.err }).toEqual({
      code: 1,
      out: '',
      err: [
        `2 accounts use ${holder.email}, so nothing was changed. Check who asked, then pass the id of the account you mean:`,
        `  ${holder.id}  confirmed; signs in with password`,
        `  ${v.id}  vouched for by an invite, never proven, and another account has confirmed it; signs in with nothing`,
        '',
      ].join('\n'),
    });
    expect(
      (await db.query(`SELECT deleted_at FROM users WHERE id = ANY($1::uuid[])`, [[holder.id, v.id]])).rows,
    ).toEqual([{ deleted_at: null }, { deleted_at: null }]);

    let marked: () => void = () => undefined;
    const read = new Promise<void>((resolve) => (marked = resolve));
    const deleting = cli([v.id], `${v.email}\n`, (out) => {
      if (out.includes('Waiting for the service')) marked();
    });
    await Promise.race([read, deleting]);
    await deletion().finish(v.id);
    const done = await deleting;
    expect(done.out).toMatch(/is deleted\./);
    expect(done.code).toBe(0);
    expect(await finished(v.id)).toBe(true);
    expect((await db.query(`SELECT deleted_at FROM users WHERE id = $1`, [holder.id])).rows).toEqual([
      { deleted_at: null },
    ]);
  }, 120_000);

  it("1c: of the records of workspaces deleted before, only those naming the person's address exactly go, never one naming an address that contains it", async () => {
    const p = await person('contained');
    const other = `big${p.email}`;
    const event = (email: string) =>
      db.query<{ id: string }>(
        `INSERT INTO domain_events (id, org_id, actor_user_id, actor_type, type, subject_type, subject_id, payload, created_at)
         VALUES (gen_random_uuid(), NULL, NULL, 'system', 'org.member_invited', 'org_invite', gen_random_uuid(),
                 json_build_object('email', $1::text, 'role', 'member'), now() - interval '1 minute') RETURNING id`,
        [email],
      );
    const theirs = (await event(p.email)).rows[0]!.id;
    const someoneElses = (await event(other)).rows[0]!.id;

    await deleteAccount(p);

    const left = await db.query(`SELECT id FROM domain_events WHERE id = ANY($1::uuid[])`, [
      [theirs, someoneElses],
    ]);
    expect(left.rows).toEqual([{ id: someoneElses }]);
  });

  it('3b: deletes an account the retired token sign-in made, with the subject it stored and the composer threads under that subject, and keeps it off the single sign-on link list once marked', async () => {
    const p = await person('token-era');
    const subject = `00u${randomUUID().replaceAll('-', '').slice(0, 17)}`;
    await db.query(`UPDATE users SET clerk_user_id = $2 WHERE id = $1`, [p.id, subject]);
    await db.query(`INSERT INTO composer_threads (user_key, workflow_id) VALUES ($1, NULL)`, [subject]);

    const preview = await as(p, http().get('/api/account/deletion')).expect(200);
    expect(preview.body.blockers).toEqual([]);
    const sweep = jest.spyOn(deletion(), 'sweep').mockResolvedValue();
    try {
      await deletion().mark(p.id);
      const listed = await otherCli('link-sso.cli.ts', ['--list'], '', {
        OIDC_ISSUER: 'https://idp.example.com/',
      });
      expect(listed.code).toBe(0);
      expect(listed.out).not.toContain(p.id);
      await deletion().finish(p.id);
    } finally {
      sweep.mockRestore();
    }

    expect(await finished(p.id)).toBe(true);
    expect((await db.query(`SELECT clerk_user_id FROM users WHERE id = $1`, [p.id])).rows).toEqual([
      { clerk_user_id: null },
    ]);
    expect(await columnsHolding(subject)).toEqual([]);
  });

  it('G2: every foreign key to users(id) is an own row the finish deletes or a reference shared history keeps, nothing deletes a users row, and only the tombstone updates write its address, name or deletion mark', async () => {
    const { rows } = await db.query<{ ref: string }>(
      `SELECT c.conrelid::regclass::text || '.' || a.attname AS ref
         FROM pg_constraint c
         JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
        WHERE c.contype = 'f' AND c.confrelid = 'public.users'::regclass
        ORDER BY 1`,
    );
    const own = OWN_ROWS.map((row) => `${row.table}.${row.column}`);
    const covered = new Set([...own, ...KEPT_REFERENCES]);
    expect(rows.map((r) => r.ref).filter((ref) => !covered.has(ref))).toEqual([]);

    const sources = (dir: string): string[] =>
      readdirSync(dir).flatMap((entry) => {
        const path = join(dir, entry);
        if (statSync(path).isDirectory()) return sources(path);
        return path.endsWith('.ts') && !path.endsWith('.spec.ts') ? [path] : [];
      });
    const files = sources(join(THIS_SERVICE, 'src')).map((path) => ({
      path,
      text: readFileSync(path, 'utf8'),
    }));
    expect(files.filter((f) => /DELETE\s+FROM\s+users\b/i.test(f.text)).map((f) => f.path)).toEqual([]);
    const writesName = files
      .filter((f) => /UPDATE\s+users\b[^`]*\bSET\b[^`]*\b(email|name|deleted_at)\s*=/i.test(f.text))
      .map((f) => f.path.slice(THIS_SERVICE.length + 1))
      .sort();
    expect(writesName).toEqual([
      'src/accounts/account-deletion.service.ts',
      'src/accounts/account-deletion.sql.ts',
    ]);
  });

  it('11: sarati-delete-account lists what it would delete and its blockers, refuses a wrong email, deletes on the typed one, and waits for the service to finish with PGBOSS_ENABLED=false', async () => {
    const blocked = await person('cli-blocked');
    const org = await teamOrg(blocked, 'CLI owned');
    await addMember(db, org, witness.id, 'member');
    await deploy(blocked, org, 'owned flow');
    const refused = await cli([blocked.email], `${blocked.email}\n`);
    expect(refused.code).toBe(1);
    expect(refused.err).toMatch(/last owner of "CLI owned"/);
    expect(refused.out).toMatch(/leaves "CLI owned" \(owner\)/);
    expect(refused.out).not.toMatch(/pass to/);

    const p = await person('cli');
    await deploy(p, p.personalOrg, 'cli flow');
    const wrong = await cli([p.email], 'someone@else.example\n');
    expect(wrong.code).toBe(1);
    expect((await db.query(`SELECT deleted_at FROM users WHERE id = $1`, [p.id])).rows).toEqual([
      { deleted_at: null },
    ]);

    const done = await cli([p.id], `${p.email}\n`);
    expect(done.out).toMatch(/1 workflow/);
    expect(done.out).toMatch(/is deleted\./);
    expect(done.code).toBe(0);
    expect(await finished(p.id)).toBe(true);
  }, 120_000);

  it('11b: sarati-delete-account refuses input that closes with nothing typed instead of hanging, takes a typed email with no newline, and run again by email for an account already being deleted waits for it', async () => {
    const markedAt = async (id: string): Promise<boolean> => {
      for (let i = 0; i < 400; i++) {
        const { rows } = await db.query(`SELECT deleted_at FROM users WHERE id = $1`, [id]);
        if (rows[0]?.deleted_at) return true;
        await pause(25);
      }
      return false;
    };
    const closed = await person('cli-closed');
    const refused = await cli([closed.email], '');
    expect(refused.code).toBe(1);
    expect(refused.err).toMatch(/Nothing was typed; nothing was deleted\./);
    expect((await db.query(`SELECT deleted_at FROM users WHERE id = $1`, [closed.id])).rows).toEqual([
      { deleted_at: null },
    ]);

    const bare = await person('cli-bare');
    const deleting = cli([bare.email], bare.email);
    expect(await markedAt(bare.id)).toBe(true);
    await deletion().finish(bare.id);
    const done = await deleting;
    expect(done.out).toMatch(/is deleted\./);
    expect(done.code).toBe(0);

    const again = await person('cli-again');
    const sweep = jest.spyOn(deletion(), 'sweep').mockResolvedValue();
    let waited: Awaited<ReturnType<typeof cli>>;
    try {
      await deletion().mark(again.id);
      let resolved: () => void = () => undefined;
      const read = new Promise<void>((resolve) => (resolved = resolve));
      const waiting = cli([again.email], '', (out) => {
        if (out.includes('Waiting for the service')) resolved();
      });
      await Promise.race([read, waiting]);
      await deletion().finish(again.id);
      waited = await waiting;
    } finally {
      sweep.mockRestore();
    }
    expect(waited.out).toMatch(/is already being deleted\./);
    expect(waited.out).toMatch(/is deleted\./);
    expect(waited.code).toBe(0);
  }, 120_000);

  it('11c: sarati-delete-account finds an account marked before an upgrade under the spelling of its domain it kept, typed in another, and waits for it', async () => {
    const sweep = jest.spyOn(deletion(), 'sweep').mockResolvedValue();
    try {
      for (const [label, kept, typed] of [
        ['cli-kept-idn', 'xn--bcher-kva.example', 'BÜCHER.example'],
        ['cli-kept-cherokee', 'ꮳꮃꭹ.test', 'XN--F9DT7L.test'],
      ] as const) {
        const p = await person(label);
        const local = p.email.slice(0, p.email.indexOf('@'));
        await deletion().mark(p.id);
        await db.query(`UPDATE users SET email = $2 WHERE id = $1`, [p.id, `${local}@${kept}`]);
        let resolved: () => void = () => undefined;
        const read = new Promise<void>((resolve) => (resolved = resolve));
        const waiting = cli([`${local}@${typed}`], '', (out) => {
          if (out.includes('Waiting for the service')) resolved();
        });
        await Promise.race([read, waiting]);
        await deletion().finish(p.id);
        const waited = await waiting;
        expect([typed, waited.code, waited.err]).toEqual([typed, 0, '']);
        expect(waited.out).toMatch(/is already being deleted\.[\s\S]*is deleted\./);
      }
    } finally {
      sweep.mockRestore();
    }
  }, 120_000);

  it('9: a crash after the mark, and one partway through the finish, resume on the next boot and finish', async () => {
    const marked = await person('crash-mark');
    const partway = await person('crash-partway');
    await deploy(partway, partway.personalOrg, 'partway flow');
    jest.spyOn(deletion(), 'sweep').mockResolvedValue();
    await deletion().mark(marked.id);
    await deletion().mark(partway.id);
    const detach = jest
      .spyOn(deletion() as unknown as { detach: () => Promise<void> }, 'detach')
      .mockRejectedValueOnce(new Error('the process died here'));
    await deletion().finish(partway.id);
    detach.mockRestore();
    expect(await finished(marked.id)).toBe(false);
    expect(await finished(partway.id)).toBe(false);
    expect((await db.query(`SELECT 1 FROM workflows WHERE user_id = $1`, [partway.id])).rows).toEqual([]);

    await app.close();
    await boot();

    for (let i = 0; i < 200 && !((await finished(marked.id)) && (await finished(partway.id))); i++)
      await pause(50);
    expect(await finished(marked.id)).toBe(true);
    expect(await finished(partway.id)).toBe(true);
  }, 60_000);
});
