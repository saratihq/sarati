import { createHash, randomUUID } from 'node:crypto';

import { type INestApplication, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage } from '@nestjs/throttler';
import type { FetchLike } from '@sarati/actions-sdk';
import { Client } from 'pg';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { insertAccount, sessionFor } from './support/accounts';
import { configureApp } from '../src/bootstrap';
import { ComposioProvider } from '../src/connections/composio.provider';
import { ConnectionsService } from '../src/connections/connections.service';
import { ADMISSION_LOCK_SPACE } from '../src/database/advisory-lock-spaces';
import { SDK_ACTIONS_FETCH } from '../src/providers/sdk-actions.provider';
import { insertApiKey } from './support/api-keys';
import { listenOnLoopback } from './support/listen';
import { startMailCatcher, type MailCatcher } from './support/mail-catcher';
import { bounded, lockProbes } from './support/lock-probes';
import { insertPersonalOrgs } from './support/personal-org';
import { SSO_SECRET_KEY, bootSsoApp, snapshotEnv } from './support/sso-app';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

// Gmail answering the identity probe a new connection runs; any other SDK request is a test bug.
const gmailFetch: FetchLike = (input) => {
  const url = String(input);
  if (!url.endsWith('/gmail/v1/users/me/profile')) {
    return Promise.reject(new Error(`unexpected SDK request: ${url}`));
  }
  const body = JSON.stringify({
    emailAddress: 'b-personal@e2e.local',
    messagesTotal: 0,
    threadsTotal: 0,
    historyId: '1',
  });
  return Promise.resolve({
    status: 200,
    headers: { forEach: (cb) => cb('application/json', 'content-type') },
    text: () => Promise.resolve(body),
    arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
  });
};

/** A workflow whose step references a connection — with no env cluster it hard-fails at fire. */
function connIr(): Record<string, unknown> {
  return {
    version: '1.0',
    name: 'env conn flow',
    description: '',
    nodes: [
      {
        id: 'trigger',
        name: 'On incoming webhook',
        node_type: 'orchestr:webhook',
        type_version: 1,
        parameters: {},
        position: { x: 0, y: 0 },
        metadata: {},
      },
      {
        id: 'send',
        name: 'Send',
        node_type: 'slack.send_message',
        type_version: 1,
        parameters: { connectionId: randomUUID(), text: 'hi' },
        position: { x: 300, y: 0 },
        metadata: {},
      },
    ],
    edges: [
      {
        id: 'e-trigger-send',
        source_node_id: 'trigger',
        source_port: 0,
        target_node_id: 'send',
        target_port: 0,
        port_type: 'main',
      },
    ],
    settings: { execution_order: 'v1', extra: {} },
    metadata: {},
  };
}

/** A connection-less echo workflow fed by a canvas webhook trigger node. */
function concatIr(): Record<string, unknown> {
  return {
    version: '1.0',
    name: 'env echo flow',
    description: '',
    nodes: [
      {
        id: 'trigger',
        name: 'On incoming webhook',
        node_type: 'orchestr:webhook',
        type_version: 1,
        parameters: {},
        position: { x: 0, y: 0 },
        metadata: {},
      },
      {
        id: 'announce',
        name: 'Announce',
        node_type: 'text.concat',
        type_version: 1,
        parameters: { texts: ['got: ', '{{trigger.title}}'], separator: '' },
        position: { x: 300, y: 0 },
        metadata: {},
      },
    ],
    edges: [
      {
        id: 'e-trigger-announce',
        source_node_id: 'trigger',
        source_port: 0,
        target_node_id: 'announce',
        target_port: 0,
        port_type: 'main',
      },
    ],
    settings: { execution_order: 'v1', extra: {} },
    metadata: {},
  };
}

/** An approval-shaped built-in IR: parks on `orchestr:wait_for_event`, then echoes the decision. */
function approvalIr(topic: string): Record<string, unknown> {
  return {
    version: '1.0',
    name: 'org approval flow',
    description: '',
    nodes: [
      {
        id: 'approval',
        name: 'Approval',
        node_type: 'orchestr:wait_for_event',
        type_version: 1,
        parameters: { topic, timeout_ms: 15_000 },
        position: { x: 0, y: 0 },
        metadata: {},
      },
    ],
    edges: [],
    settings: { execution_order: 'v1', extra: {} },
    metadata: {},
  };
}

const SECRET_KEY = 'an-e2e-secret-key-for-organization-sessions';

/** Two real users signed in, and keys of theirs — MOCK_AUTH can't mint a second identity. */
describe('organizations (e2e, isolated DB, two users signed in and their keys)', () => {
  let app: INestApplication;
  let db: Client;

  const userA = randomUUID();
  const userB = randomUUID();
  const personalA = randomUUID();
  const personalB = randomUUID();
  let sessionA = '';
  let sessionB = '';
  const hash = (k: string): string => createHash('sha256').update(k, 'utf8').digest('hex');

  let orgId = ''; // "Acme" — created by A
  let betaId = ''; // second org of A, for cross-org invisibility
  let inviteToken = '';

  let catcher: MailCatcher;

  const asA = (r: request.Test): request.Test => r.set('Authorization', `Bearer ${sessionA}`);
  const asB = (r: request.Test): request.Test => r.set('Authorization', `Bearer ${sessionB}`);
  const http = (): ReturnType<typeof request> => request(app.getHttpServer());

  beforeAll(async () => {
    const e2eUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: e2eUrl });
    await db.connect();

    await db.query(
      `INSERT INTO users (id, email, name, created_at, updated_at)
       VALUES ($1, 'owner-a@e2e.local', 'Owner A', now(), now()),
              ($2, 'member-b@e2e.local', 'Member B', now(), now())`,
      [userA, userB],
    );
    await insertPersonalOrgs(
      db,
      { id: personalA, userId: userA, name: 'Owner A' },
      { id: personalB, userId: userB, name: 'Member B' },
    );
    sessionA = await sessionFor(db, userA, SECRET_KEY);
    sessionB = await sessionFor(db, userB, SECRET_KEY);

    process.env.DATABASE_URL = e2eUrl;
    process.env.PGBOSS_ENABLED = 'false';
    process.env.THROTTLE_LIMIT = '10000';
    process.env.MOCK_AUTH = 'false';
    process.env.LOCAL_AUTH_ENABLED = 'true';
    process.env.SECRET_KEY = SECRET_KEY;
    process.env.DRIFT_POLL_INTERVAL_SECONDS = '0';
    catcher = await startMailCatcher({
      refuseRecipient: (address) =>
        address === 'unmailed@e2e.local'
          ? { code: 550, message: `5.1.1 <${address}>: Recipient address rejected: User unknown` }
          : null,
    });
    process.env.SMTP_HOST = '127.0.0.1';
    process.env.SMTP_PORT = String(catcher.port);
    process.env.EMAIL_FROM = 'Sarati <no-reply@e2e.local>';

    // Per-route throttles (/api/deploy: 10 a minute) are not what this suite tests.
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(SDK_ACTIONS_FETCH)
      .useValue(gmailFetch)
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
  }, 30_000);

  afterAll(async () => {
    await app.close();
    await catcher.close();
    await db.end();
    process.env.DATABASE_URL = ADMIN_URL;
    for (const name of ['SMTP_HOST', 'SMTP_PORT', 'EMAIL_FROM']) delete process.env[name];
  });

  it('GET /api/orgs — the personal org, role owner', async () => {
    const res = await asA(http().get('/api/orgs')).expect(200);
    expect(res.body.orgs).toEqual([{ id: personalA, name: 'Owner A', is_personal: true, role: 'owner' }]);
  });

  it('POST /api/orgs — creator becomes owner; list puts personal first', async () => {
    const res = await asA(http().post('/api/orgs').send({ name: 'Acme' })).expect(201);
    expect(res.body.name).toBe('Acme');
    expect(res.body.is_personal).toBe(false);
    expect(res.body.role).toBe('owner');
    orgId = res.body.id as string;

    const list = await asA(http().get('/api/orgs')).expect(200);
    expect(list.body.orgs.map((o: { id: string }) => o.id)).toEqual([personalA, orgId]);

    const empty = await asA(http().post('/api/orgs').send({ name: '' })).expect(400);
    expect(empty.body.detail).toBeDefined();
  });

  it('PATCH /api/orgs/:id — rename; personal org refuses; non-member 403; unknown 404', async () => {
    const res = await asA(http().patch(`/api/orgs/${orgId}`).send({ name: 'Acme Corp' })).expect(200);
    expect(res.body.name).toBe('Acme Corp');

    const personal = await asA(http().patch(`/api/orgs/${personalA}`).send({ name: 'X' })).expect(400);
    expect(personal.body.detail).toBe('The personal organization cannot be renamed');

    const foreign = await asB(http().patch(`/api/orgs/${orgId}`).send({ name: 'Hijack' })).expect(403);
    expect(foreign.body.detail).toBe('Not a member of this organization');

    await asA(http().patch(`/api/orgs/${randomUUID()}`).send({ name: 'X' })).expect(404);
  });

  it('invite: owner invites; token returned; duplicate pending 409; bad email 400', async () => {
    const res = await asA(
      http().post(`/api/orgs/${orgId}/invites`).send({ email: 'member-b@e2e.local', role: 'member' }),
    ).expect(201);
    expect(res.body.email).toBe('member-b@e2e.local');
    expect(res.body.role).toBe('member');
    expect(String(res.body.token)).toMatch(/^[0-9a-f]{40,}$/);
    inviteToken = res.body.token as string;
    expect(res.body.emailed).toBe(true);
    const mail = await catcher.next();
    expect(mail.to).toEqual(['member-b@e2e.local']);
    expect(mail.text).toContain(`/join/${inviteToken}`);

    const dup = await asA(
      http().post(`/api/orgs/${orgId}/invites`).send({ email: 'Member-B@e2e.local', role: 'admin' }),
    ).expect(409);
    expect(dup.body.detail).toBe('An invite for this email is already pending');

    await asA(http().post(`/api/orgs/${orgId}/invites`).send({ email: 'not-an-email' })).expect(400);

    const pending = await asA(http().get(`/api/orgs/${orgId}/invites`)).expect(200);
    expect(pending.body.invites).toHaveLength(1);
    expect(pending.body.invites[0].email).toBe('member-b@e2e.local');
    // Emailed or not, owners and admins can copy the link again.
    expect(pending.body.invites[0].token).toBe(inviteToken);
    const msUntilExpiry = new Date(pending.body.invites[0].expires_at).getTime() - Date.now();
    expect(msUntilExpiry).toBeGreaterThan(13 * 24 * 60 * 60 * 1000);
  });

  it('an invite whose email fails is still created, and the failure is logged by its id, never its address', async () => {
    const logged = [jest.spyOn(Logger.prototype, 'warn'), jest.spyOn(Logger.prototype, 'log')];
    const res = await asA(
      http().post(`/api/orgs/${orgId}/invites`).send({ email: 'Unmailed@e2e.local', role: 'member' }),
    ).expect(201);
    const lines = logged.flatMap((spy) => spy.mock.calls.map((call) => String(call[0])));
    for (const spy of logged) spy.mockRestore();
    await asA(http().delete(`/api/orgs/${orgId}/invites/${res.body.id as string}`)).expect(200);

    expect(res.body.emailed).toBe(false);
    expect(lines).toContain(
      `Could not email invite ${res.body.id as string}: MailRecipientRefused: Email could not be sent: the mail server refused the recipient (550 5.1.1)`,
    );
    expect(lines.join('\n')).not.toMatch(/unmailed@e2e\.local/i);
    expect(catcher.messages.flatMap((mail) => mail.to)).not.toContain('unmailed@e2e.local');
  });

  it('accept: only the account at the invited address joins, and only while it can vouch for that address', async () => {
    const elsewhere = await asA(
      http().post(`/api/orgs/${orgId}/invites`).send({ email: 'someone-else@e2e.local' }),
    ).expect(201);
    try {
      const forwarded = await asB(http().post(`/api/orgs/invites/${elsewhere.body.token}/accept`)).expect(
        403,
      );
      expect(forwarded.body.code).toBe('invite_email_mismatch');
      expect(forwarded.body.detail).toContain('member-b@e2e.local');
      expect(forwarded.body.detail).not.toContain('someone-else@e2e.local');

      await db.query(`UPDATE users SET email_verified = false WHERE id = $1`, [userB]);
      const unconfirmed = await asB(http().post(`/api/orgs/invites/${inviteToken}/accept`)).expect(403);
      expect(unconfirmed.body.code).toBe('invite_email_unverified');
    } finally {
      await db.query(`UPDATE users SET email_verified = true WHERE id = $1`, [userB]);
      await asA(http().delete(`/api/orgs/${orgId}/invites/${elsewhere.body.id as string}`)).expect(200);
    }
    const left = await db.query(
      `SELECT (SELECT count(*)::int FROM org_members WHERE org_id = $1 AND user_id = $2) AS joined,
              (SELECT accepted_by FROM org_invites WHERE token = $3) AS accepted_by`,
      [orgId, userB, inviteToken],
    );
    expect(left.rows).toEqual([{ joined: 0, accepted_by: null }]);
  });

  it('accept: second user joins by token; idempotent re-accept; unknown token 404', async () => {
    await asB(http().post(`/api/orgs/invites/${'0'.repeat(48)}/accept`)).expect(404);

    // Preview (idempotent GET) shows org + role WITHOUT consuming the token.
    const peek = await asB(http().get(`/api/orgs/invites/${inviteToken}`)).expect(200);
    expect(peek.body).toMatchObject({ org_id: orgId, org_name: 'Acme Corp', role: 'member' });
    await asB(http().get(`/api/orgs/invites/${'0'.repeat(48)}`)).expect(404);

    const res = await asB(http().post(`/api/orgs/invites/${inviteToken}/accept`)).expect(200);
    expect(res.body).toEqual({ org_id: orgId, name: 'Acme Corp' });

    // Already-a-member → 200 idempotent (even though the invite is consumed).
    const again = await asB(http().post(`/api/orgs/invites/${inviteToken}/accept`)).expect(200);
    expect(again.body.org_id).toBe(orgId);

    // Consumed: recorded accepted_by/accepted_at; no longer pending.
    const row = await db.query(`SELECT accepted_by, accepted_at FROM org_invites WHERE token = $1`, [
      inviteToken,
    ]);
    expect(row.rows[0].accepted_by).toBe(userB);
    expect(row.rows[0].accepted_at).not.toBeNull();
    const pending = await asA(http().get(`/api/orgs/${orgId}/invites`)).expect(200);
    expect(pending.body.invites).toHaveLength(0);

    const list = await asB(http().get('/api/orgs')).expect(200);
    expect(list.body.orgs.map((o: { id: string; role: string }) => [o.id, o.role])).toEqual([
      [personalB, 'owner'],
      [orgId, 'member'],
    ]);
  });

  it('an invite link names its org to a signed-in member, spent or not, and answers everyone else exactly as an unknown link does', async () => {
    const membershipOf = (token: string, session?: string): request.Test => {
      const asked = http().get(`/api/orgs/invites/${token}/membership`);
      return session === undefined ? asked : asked.set('Authorization', `Bearer ${session}`);
    };
    const [stranger, left] = [randomUUID(), randomUUID()];
    await db.query(
      `INSERT INTO users (id, email, name, created_at, updated_at)
       VALUES ($1, 'stranger@e2e.local', 'Stranger', now(), now()), ($2, 'left@e2e.local', 'Left', now(), now())`,
      [stranger, left],
    );
    const [strangerSession, leftSession] = [
      await sessionFor(db, stranger, SECRET_KEY),
      await sessionFor(db, left, SECRET_KEY),
    ];
    const open = await asA(
      http().post(`/api/orgs/${orgId}/invites`).send({ email: 'left@e2e.local', role: 'member' }),
    ).expect(201);
    const openToken = open.body.token as string;
    const unknown = await membershipOf('0'.repeat(48), sessionB).expect(404);
    const invites = async (): Promise<unknown[]> =>
      (await db.query(`SELECT * FROM org_invites WHERE org_id = $1 ORDER BY id`, [orgId])).rows;
    const before = await invites();

    for (const session of [sessionA, sessionB]) {
      for (const token of [inviteToken, openToken]) {
        expect((await membershipOf(token, session).expect(200)).body).toEqual({
          org_id: orgId,
          name: 'Acme Corp',
        });
      }
    }
    expect(await invites()).toEqual(before);
    for (const token of [inviteToken, openToken]) {
      expect((await membershipOf(token, strangerSession).expect(404)).body).toEqual(unknown.body);
    }
    expect((await membershipOf(inviteToken).expect(401)).body).toEqual(
      (await membershipOf('0'.repeat(48)).expect(401)).body,
    );

    await http()
      .post(`/api/orgs/invites/${openToken}/accept`)
      .set('Authorization', `Bearer ${leftSession}`)
      .expect(200);
    await membershipOf(openToken, leftSession).expect(200);
    await asA(http().delete(`/api/orgs/${orgId}/members/${left}`)).expect(200);
    expect((await membershipOf(openToken, leftSession).expect(404)).body).toEqual(unknown.body);

    const personalToken = randomUUID();
    await db.query(
      `INSERT INTO org_invites (id, org_id, email, role, token, expires_at, created_at)
       SELECT gen_random_uuid(), m.org_id, 'x@e2e.local', 'member', $2, now() + interval '1 day', now()
         FROM org_members m JOIN organizations o ON o.id = m.org_id AND o.is_personal
         JOIN auth_sessions s ON s.user_id = m.user_id WHERE s.id = $1`,
      [JSON.parse(Buffer.from(sessionB.split('.')[1]!, 'base64url').toString()).sid, personalToken],
    );
    expect((await db.query(`SELECT 1 FROM org_invites WHERE token = $1`, [personalToken])).rowCount).toBe(1);
    expect((await membershipOf(personalToken, sessionB).expect(404)).body).toEqual(unknown.body);

    const key = await asB(
      http()
        .post('/api/api-keys')
        .send({ name: 'member key', scopes: ['org:manage'] }),
    );
    await membershipOf(inviteToken, key.body.key as string).expect(403);
  });

  it('members: every member sees the roster with email/name/joined_at', async () => {
    const res = await asB(http().get(`/api/orgs/${orgId}/members`)).expect(200);
    expect(res.body.members).toHaveLength(2);
    const [a, b] = res.body.members;
    expect(a).toMatchObject({ user_id: userA, email: 'owner-a@e2e.local', name: 'Owner A', role: 'owner' });
    expect(b).toMatchObject({ user_id: userB, role: 'member' });
    expect(typeof b.joined_at).toBe('string');
  });

  it('role policy: a member can neither invite, rename, list invites, change roles, nor remove others', async () => {
    const invite = await asB(http().post(`/api/orgs/${orgId}/invites`).send({ email: 'x@e2e.local' })).expect(
      403,
    );
    expect(invite.body.detail).toBe('Only owners and admins can manage this organization');

    await asB(http().patch(`/api/orgs/${orgId}`).send({ name: 'Nope' })).expect(403);
    await asB(http().get(`/api/orgs/${orgId}/invites`)).expect(403);

    const role = await asB(
      http().patch(`/api/orgs/${orgId}/members/${userA}`).send({ role: 'member' }),
    ).expect(403);
    expect(role.body.detail).toBe('Only owners can change member roles');

    await asB(http().delete(`/api/orgs/${orgId}/members/${userA}`)).expect(403);
  });

  it('last-owner protection: the only owner can neither demote itself nor leave', async () => {
    const demote = await asA(
      http().patch(`/api/orgs/${orgId}/members/${userA}`).send({ role: 'member' }),
    ).expect(400);
    expect(demote.body.detail).toBe('Cannot demote the last owner');

    const leave = await asA(http().delete(`/api/orgs/${orgId}/members/${userA}`)).expect(400);
    expect(leave.body.detail).toBe('The last owner cannot leave the organization');

    // With a second owner the demotion goes through — then restore.
    await asA(http().patch(`/api/orgs/${orgId}/members/${userB}`).send({ role: 'owner' })).expect(200);
    await asA(http().patch(`/api/orgs/${orgId}/members/${userA}`).send({ role: 'admin' })).expect(200);
    await asA(http().patch(`/api/orgs/${orgId}/members/${userA}`).send({ role: 'owner' })).expect(403); // admin ≠ owner
    await asB(http().patch(`/api/orgs/${orgId}/members/${userA}`).send({ role: 'owner' })).expect(200);
    await asA(http().patch(`/api/orgs/${orgId}/members/${userB}`).send({ role: 'member' })).expect(200);

    const unknown = await asA(
      http().patch(`/api/orgs/${orgId}/members/${randomUUID()}`).send({ role: 'member' }),
    ).expect(404);
    expect(unknown.body.detail).toBe('Member not found');

    await asA(http().patch(`/api/orgs/${orgId}/members/${userB}`).send({ role: 'viewer' })).expect(400); // not an assignable role
  });

  it('transfer ownership: only an owner may; atomic hand-off drops caller to admin; self/unknown rejected; restores', async () => {
    const byMember = await asB(
      http().post(`/api/orgs/${orgId}/transfer-ownership`).send({ user_id: userA }),
    ).expect(403);
    expect(byMember.body.detail).toBe('Only an owner can transfer ownership');

    const toSelf = await asA(
      http().post(`/api/orgs/${orgId}/transfer-ownership`).send({ user_id: userA }),
    ).expect(400);
    expect(toSelf.body.detail).toBe('You are already the owner');
    await asA(http().post(`/api/orgs/${orgId}/transfer-ownership`).send({ user_id: randomUUID() })).expect(
      404,
    );

    // Owner hands off to B: caller drops to admin, B becomes owner — atomically.
    const done = await asA(
      http().post(`/api/orgs/${orgId}/transfer-ownership`).send({ user_id: userB }),
    ).expect(201);
    expect(done.body).toMatchObject({ id: orgId, role: 'admin' });

    const roster = await asA(http().get(`/api/orgs/${orgId}/members`)).expect(200);
    const roleById = Object.fromEntries(
      roster.body.members.map((m: { user_id: string; role: string }) => [m.user_id, m.role]),
    );
    expect(roleById[userA]).toBe('admin');
    expect(roleById[userB]).toBe('owner');

    // The ex-owner (now admin) can no longer transfer.
    await asA(http().post(`/api/orgs/${orgId}/transfer-ownership`).send({ user_id: userB })).expect(403);

    // Restore: B hands ownership back to A, then A demotes B to member.
    await asB(http().post(`/api/orgs/${orgId}/transfer-ownership`).send({ user_id: userA })).expect(201);
    await asA(http().patch(`/api/orgs/${orgId}/members/${userB}`).send({ role: 'member' })).expect(200);
    const restored = await asA(http().get(`/api/orgs/${orgId}/members`)).expect(200);
    const roles = Object.fromEntries(
      restored.body.members.map((m: { user_id: string; role: string }) => [m.user_id, m.role]),
    );
    expect(roles[userA]).toBe('owner');
    expect(roles[userB]).toBe('member');
  });

  it('X-Org-Id scoping: workflows land in and list from the ACTIVE org', async () => {
    const beta = await asA(http().post('/api/orgs').send({ name: 'Beta' })).expect(201);
    betaId = beta.body.id as string;

    // Create on the built-in engine (no external push) with org "Acme" active.
    const dep = await asA(
      http()
        .post('/api/deploy')
        .set('X-Org-Id', orgId)
        .send({
          workflow_json: {
            name: 'Acme Flow',
            nodes: [{ id: 'n1', node_type: 'text.concat', name: 'Step', parameters: {} }],
            edges: [],
          },
        }),
    ).expect(201);
    const wfId = dep.body.workflow_id as string;
    const orgRow = await db.query(`SELECT org_id FROM workflows WHERE id = $1`, [wfId]);
    expect(orgRow.rows[0].org_id).toBe(orgId);

    // Visible in the org it was created in — for BOTH members.
    const inAcme = await asA(http().get('/api/workflows').set('X-Org-Id', orgId)).expect(200);
    expect(inAcme.body.workflows.map((w: { id: string }) => w.id)).toEqual([wfId]);
    const forB = await asB(http().get('/api/workflows').set('X-Org-Id', orgId)).expect(200);
    expect(forB.body.total).toBe(1);

    // Invisible from org Beta and from the personal-org default (no header).
    const inBeta = await asA(http().get('/api/workflows').set('X-Org-Id', betaId)).expect(200);
    expect(inBeta.body.total).toBe(0);
    const personal = await asA(http().get('/api/workflows')).expect(200);
    expect(personal.body.total).toBe(0);

    // Non-members can't activate the org at all.
    const foreign = await asB(http().get('/api/workflows').set('X-Org-Id', betaId)).expect(403);
    expect(foreign.body.detail).toBe('Not a member of this organization');
    await asA(http().get('/api/workflows').set('X-Org-Id', 'not-a-uuid')).expect(403);

    // Org members reach the workflow itself (policy by the workflow's org).
    await asB(http().get(`/api/workflows/${wfId}`)).expect(200);
  });

  it('creating a live workflow asks the policy: a role without deploy is refused and nothing is made', async () => {
    const { role } = (
      await db.query<{ role: string }>(`SELECT role FROM org_members WHERE org_id = $1 AND user_id = $2`, [
        orgId,
        userB,
      ])
    ).rows[0]!;
    const deployAsB = (): request.Test =>
      asB(
        http()
          .post('/api/deploy')
          .set('X-Org-Id', orgId)
          .send({
            workflow_json: {
              name: 'Read-only Flow',
              nodes: [{ id: 'n1', node_type: 'text.concat', name: 'Step', parameters: {} }],
              edges: [],
            },
          }),
      );
    // The org API never hands out `viewer`; it is the role matrix's read-only seat for ee roles.
    await db.query(`UPDATE org_members SET role = 'viewer' WHERE org_id = $1 AND user_id = $2`, [
      orgId,
      userB,
    ]);
    try {
      const refused = await deployAsB().expect(403);
      expect(refused.body.detail).toBe('Not authorised to create workflows in this organisation');
      const asDraft = await asB(
        http()
          .post('/api/deploy')
          .set('X-Org-Id', orgId)
          .send({
            workflow_json: {
              name: 'Read-only Flow',
              nodes: [{ id: 'n1', node_type: 'text.concat', name: 'Step', parameters: {} }],
              edges: [],
            },
            live: false,
          }),
      ).expect(403);
      expect(asDraft.body.detail).toBe('Not authorised to create workflows in this organisation');
      const made = await db.query(`SELECT 1 FROM workflows WHERE org_id = $1 AND name = 'Read-only Flow'`, [
        orgId,
      ]);
      expect(made.rowCount).toBe(0);
    } finally {
      await db.query(`UPDATE org_members SET role = $3 WHERE org_id = $1 AND user_id = $2`, [
        orgId,
        userB,
        role,
      ]);
    }
    await deployAsB().expect(201);
  });

  it("a member's new workflow is saved but not live until an owner or admin publishes it", async () => {
    const live = async (workflowId: string): Promise<{ pointer: boolean; alias: boolean }> => {
      const pointers = await db.query(`SELECT 1 FROM workflow_env_pointers WHERE workflow_id = $1`, [
        workflowId,
      ]);
      const wf = await db.query<{ active_version_id: string | null }>(
        `SELECT active_version_id FROM workflows WHERE id = $1`,
        [workflowId],
      );
      return { pointer: (pointers.rowCount ?? 0) > 0, alias: wf.rows[0]!.active_version_id !== null };
    };
    const create = (as: (r: request.Test) => request.Test, org?: string) => {
      const req = http().post('/api/deploy');
      return as(org ? req.set('X-Org-Id', org) : req).send({ workflow_json: concatIr() });
    };

    const byMember = await create(asB, orgId).expect(201);
    expect(byMember.body).toMatchObject({ is_live: false, version_number: 1 });
    expect(await live(byMember.body.workflow_id as string)).toEqual({ pointer: false, alias: false });

    const byOwner = await create(asA, orgId).expect(201);
    expect(byOwner.body.is_live).toBe(true);
    expect(await live(byOwner.body.workflow_id as string)).toEqual({ pointer: true, alias: true });

    // In their own workspace the member is the owner, so it goes live as before.
    const personal = await create(asB).expect(201);
    expect(personal.body.is_live).toBe(true);
  });

  it('a creator who may publish still gets a draft when they ask for one: nothing goes live until Publish', async () => {
    const pointed = async (workflowId: string): Promise<{ pointer: boolean; alias: boolean }> => {
      const pointers = await db.query(`SELECT 1 FROM workflow_env_pointers WHERE workflow_id = $1`, [
        workflowId,
      ]);
      const wf = await db.query<{ active_version_id: string | null }>(
        `SELECT active_version_id FROM workflows WHERE id = $1`,
        [workflowId],
      );
      return { pointer: (pointers.rowCount ?? 0) > 0, alias: wf.rows[0]!.active_version_id !== null };
    };
    const draft = (as: (r: request.Test) => request.Test, org?: string) => {
      const req = http().post('/api/deploy');
      return as(org ? req.set('X-Org-Id', org) : req).send({ workflow_json: concatIr(), live: false });
    };

    const byOwner = await draft(asA, orgId).expect(201);
    expect(byOwner.body).toMatchObject({ is_live: false, activated: false, version_number: 1 });
    expect(await pointed(byOwner.body.workflow_id as string)).toEqual({ pointer: false, alias: false });

    const inPersonal = await draft(asB).expect(201);
    expect(inPersonal.body.is_live).toBe(false);
    expect(await pointed(inPersonal.body.workflow_id as string)).toEqual({ pointer: false, alias: false });

    const byMember = await draft(asB, orgId).expect(201);
    expect(byMember.body.is_live).toBe(false);

    const published = await asA(
      http()
        .post(`/api/workflows/${byOwner.body.workflow_id as string}/publish`)
        .set('X-Org-Id', orgId)
        .send({}),
    ).expect(201);
    expect(published.body).toMatchObject({ status: 'published', live_version: 1 });
    expect(await pointed(byOwner.body.workflow_id as string)).toEqual({ pointer: true, alias: true });

    await asA(
      http().post('/api/deploy').set('X-Org-Id', orgId).send({ workflow_json: concatIr(), live: 'no' }),
    ).expect(400);
  });

  it('a key that may create but not publish saves a draft, asked for or not; one that may publish creates live', async () => {
    const writer = await insertApiKey(db, userA, personalA, { scopes: ['workflow:read', 'workflow:write'] });
    const publisher = await insertApiKey(db, userA, personalA, {
      scopes: ['workflow:read', 'workflow:write', 'workflow:deploy'],
    });
    const create = (key: string, body: Record<string, unknown>) =>
      http()
        .post('/api/deploy')
        .set('Authorization', `Bearer ${key}`)
        .send({ workflow_json: concatIr(), ...body });

    const asked = await create(writer, { live: false }).expect(201);
    expect(asked.body.is_live).toBe(false);
    const unasked = await create(writer, {}).expect(201);
    expect(unasked.body.is_live).toBe(false);
    const live = await create(publisher, {}).expect(201);
    expect(live.body.is_live).toBe(true);
    const drafted = await create(publisher, { live: false }).expect(201);
    expect(drafted.body.is_live).toBe(false);

    const reader = await insertApiKey(db, userA, personalA, { scopes: ['workflow:read'] });
    const refused = await create(reader, { live: false }).expect(403);
    expect(refused.body.detail).toMatch(/workflow:write/);
  });

  it('a key issued for one org reaches nothing in another — not by workflow id, not by org route, not by cluster route', async () => {
    const pinned = 'ork_e2e_pinned_pppppppppppppppppppppp';
    await db.query(
      `INSERT INTO api_keys (id, user_id, org_id, name, key_hash, prefix, scopes, created_at)
       VALUES (gen_random_uuid(), $1, $2, 'pinned', $3, $4, $5, now())`,
      [
        userA,
        personalA,
        hash(pinned),
        pinned.slice(0, 12),
        JSON.stringify([
          'workflow:read',
          'workflow:write',
          'workflow:deploy',
          'org:manage',
          'connection:read',
          'connection:write',
        ]),
      ],
    );
    const asPinned = (r: request.Test): request.Test => r.set('Authorization', `Bearer ${pinned}`);
    const acme = await db.query<{ id: string }>(
      `SELECT id FROM workflows WHERE org_id = $1 AND name = 'Acme Flow'`,
      [orgId],
    );
    const acmeFlow = acme.rows[0]!.id;

    await asPinned(http().get(`/api/workflows/${acmeFlow}`)).expect(404);
    await asPinned(
      http().post(`/api/workflows/${acmeFlow}/commit`).send({ workflow_ir: concatIr(), branch: 'main' }),
    ).expect(404);
    const rename = await asPinned(http().patch(`/api/orgs/${orgId}`).send({ name: 'Renamed' })).expect(403);
    expect(rename.body.detail).toBe('This API key is scoped to a different organization');

    const cluster = randomUUID();
    await db.query(
      `INSERT INTO connections (id, user_id, provider, auth_type, credential, created_at, status, org_id, environment)
       VALUES ($1,$2,'slack','managed','enc',now(),'active',$3,'pinned-key-probe')`,
      [cluster, userA, orgId],
    );
    try {
      const seen = await asA(http().get(`/api/orgs/${orgId}/clusters`)).expect(200);
      expect((seen.body.clusters as Array<{ id: string }>).map((c) => c.id)).toContain(cluster);
      for (const route of [
        asPinned(http().get(`/api/orgs/${orgId}/clusters`)),
        asPinned(http().delete(`/api/orgs/${orgId}/clusters/connections/${cluster}`)),
      ]) {
        const refused = await route.expect(403);
        expect(refused.body.detail).toBe('This API key is scoped to a different organization');
      }
      const kept = await db.query(`SELECT id FROM connections WHERE id = $1`, [cluster]);
      expect(kept.rows).toEqual([{ id: cluster }]);
    } finally {
      await db.query(`DELETE FROM connections WHERE id = $1`, [cluster]);
    }

    // Its own org is untouched.
    const own = await asPinned(http().post('/api/deploy').send({ workflow_json: concatIr() })).expect(201);
    await asPinned(http().get(`/api/workflows/${own.body.workflow_id as string}`)).expect(200);
  });

  it('a key issued for one org neither creates an organization nor joins one', async () => {
    const pinned = 'ork_e2e_pinned_join_jjjjjjjjjjjjjjjjj';
    await db.query(
      `INSERT INTO api_keys (id, user_id, org_id, name, key_hash, prefix, scopes, created_at)
       VALUES (gen_random_uuid(), $1, $2, 'pinned', $3, $4, $5, now())`,
      [userA, personalA, hash(pinned), pinned.slice(0, 12), JSON.stringify(['org:manage'])],
    );
    const asPinned = (r: request.Test): request.Test => r.set('Authorization', `Bearer ${pinned}`);
    const membershipsOfA = async (): Promise<string[]> =>
      (
        await db.query<{ org_id: string }>(
          `SELECT org_id FROM org_members WHERE user_id = $1 ORDER BY org_id`,
          [userA],
        )
      ).rows.map((r) => r.org_id);
    const before = await membershipsOfA();

    const made = await asPinned(http().post('/api/orgs').send({ name: 'Pinned escape' })).expect(403);
    expect(made.body.detail).toBe('This API key is scoped to a different organization');
    expect((await db.query(`SELECT 1 FROM organizations WHERE name = 'Pinned escape'`)).rows).toEqual([]);

    const gamma = (await asB(http().post('/api/orgs').send({ name: 'Gamma' })).expect(201)).body.id as string;
    const invite = await asB(
      http().post(`/api/orgs/${gamma}/invites`).send({ email: 'owner-a@e2e.local', role: 'owner' }),
    ).expect(201);
    const token = invite.body.token as string;
    try {
      const joined = await asPinned(http().post(`/api/orgs/invites/${token}/accept`)).expect(403);
      expect(joined.body.detail).toBe('This API key is scoped to a different organization');
      expect(await membershipsOfA()).toEqual(before);
      const pending = await db.query<{ accepted_at: Date | null }>(
        `SELECT accepted_at FROM org_invites WHERE id = $1`,
        [invite.body.id],
      );
      expect(pending.rows).toEqual([{ accepted_at: null }]);

      await asA(http().post(`/api/orgs/invites/${token}/accept`)).expect(200);
      expect(await membershipsOfA()).toContain(gamma);
    } finally {
      await db.query(`DELETE FROM org_members WHERE org_id = $1 AND user_id = $2`, [gamma, userA]);
      await asB(http().delete(`/api/orgs/${gamma}`)).expect(200);
    }
  });

  it('a key lists only the org it is issued for, where its holder signed in lists every one', async () => {
    const listed = async (bearer: string): Promise<Array<{ id: string; is_personal: boolean }>> =>
      (await http().get('/api/orgs').set('Authorization', `Bearer ${bearer}`).expect(200)).body.orgs;
    const memberships = (
      await db.query<{ org_id: string }>(`SELECT org_id FROM org_members WHERE user_id = $1`, [userA])
    ).rows.map((r) => r.org_id);
    expect(memberships.length).toBeGreaterThan(2);

    const home = await insertApiKey(db, userA, personalA, { scopes: ['workflow:read'] });
    const team = await insertApiKey(db, userA, orgId, { scopes: ['workflow:view'] });
    expect(await listed(home)).toEqual([
      { id: personalA, name: 'Owner A', is_personal: true, role: 'owner' },
    ]);
    const closed = await http().get('/api/orgs').set('Authorization', `Bearer ${team}`).expect(403);
    expect(closed.body.code).toBe('closed_to_team_keys');
    expect((await listed(sessionA)).map((o) => o.id).sort()).toEqual([...memberships].sort());
  });

  it('only an owner can invite an owner', async () => {
    const setB = (role: string) =>
      db.query(`UPDATE org_members SET role = $3 WHERE org_id = $1 AND user_id = $2`, [orgId, userB, role]);
    const { role } = (
      await db.query<{ role: string }>(`SELECT role FROM org_members WHERE org_id = $1 AND user_id = $2`, [
        orgId,
        userB,
      ])
    ).rows[0]!;
    await setB('admin');
    try {
      const refused = await asB(
        http().post(`/api/orgs/${orgId}/invites`).send({ email: 'crowned@e2e.local', role: 'owner' }),
      ).expect(403);
      expect(refused.body.detail).toBe('Only owners can invite an owner');
      const member = await asB(
        http().post(`/api/orgs/${orgId}/invites`).send({ email: 'joined@e2e.local', role: 'member' }),
      ).expect(201);
      await asA(http().delete(`/api/orgs/${orgId}/invites/${member.body.id as string}`)).expect(200);
    } finally {
      await setB(role);
    }
    const byOwner = await asA(
      http().post(`/api/orgs/${orgId}/invites`).send({ email: 'crowned@e2e.local', role: 'owner' }),
    ).expect(201);
    await asA(http().delete(`/api/orgs/${orgId}/invites/${byOwner.body.id as string}`)).expect(200);
  });

  it('leaving an org ends access to the workflows you created in it', async () => {
    const made = await asB(
      http().post('/api/deploy').set('X-Org-Id', orgId).send({ workflow_json: concatIr() }),
    ).expect(201);
    const theirs = made.body.workflow_id as string;
    await asB(http().get(`/api/workflows/${theirs}`)).expect(200);
    const { role } = (
      await db.query<{ role: string }>(
        `DELETE FROM org_members WHERE org_id = $1 AND user_id = $2 RETURNING role`,
        [orgId, userB],
      )
    ).rows[0]!;
    try {
      await asB(http().get(`/api/workflows/${theirs}`)).expect(404);
    } finally {
      await db.query(
        `INSERT INTO org_members (id, org_id, user_id, role, created_at) VALUES (gen_random_uuid(), $1, $2, $3, now())`,
        [orgId, userB, role],
      );
    }
  });

  it('setting or clearing a webhook signing secret asks the policy, like every other change', async () => {
    const acme = await db.query<{ id: string }>(
      `SELECT id FROM workflows WHERE org_id = $1 AND name = 'Acme Flow'`,
      [orgId],
    );
    const acmeFlow = acme.rows[0]!.id;
    const setB = (role: string) =>
      db.query(`UPDATE org_members SET role = $3 WHERE org_id = $1 AND user_id = $2`, [orgId, userB, role]);
    const { role } = (
      await db.query<{ role: string }>(`SELECT role FROM org_members WHERE org_id = $1 AND user_id = $2`, [
        orgId,
        userB,
      ])
    ).rows[0]!;
    await setB('viewer');
    try {
      await asB(
        http()
          .put(`/api/workflows/${acmeFlow}/webhook-secret`)
          .send({ node_id: 'n1', secret: 'whsec_viewer' }),
      ).expect(403);
      await asB(http().delete(`/api/workflows/${acmeFlow}/webhook-secret?node_id=n1`)).expect(403);
      await asB(http().get(`/api/workflows/${acmeFlow}/webhook-secret?node_id=n1`)).expect(200);
    } finally {
      await setB(role);
    }
    await asB(
      http().put(`/api/workflows/${acmeFlow}/webhook-secret`).send({ node_id: 'n1', secret: 'whsec_member' }),
    ).expect(200);
    await asB(http().delete(`/api/workflows/${acmeFlow}/webhook-secret?node_id=n1`)).expect(200);
  });

  it('a run is reachable exactly when its workflow is: not after leaving the org, not with a key pinned elsewhere', async () => {
    const made = await asB(
      http().post('/api/deploy').set('X-Org-Id', orgId).send({ workflow_json: concatIr() }),
    ).expect(201);
    const theirs = made.body.workflow_id as string;
    const acme = await db.query<{ id: string }>(
      `SELECT id FROM workflows WHERE org_id = $1 AND name = 'Acme Flow'`,
      [orgId],
    );
    const acmeFlow = acme.rows[0]!.id;
    const seedRun = async (owner: string, workflowId: string | null, status: string): Promise<string> => {
      const runId = `reach-${randomUUID()}`;
      await db.query(
        `INSERT INTO runtime_runs (id, run_id, user_id, plan_id, status, outputs, workflow_id, finished_at, org_id)
         VALUES ($1, $2, $3, 'p', $4, '{"trigger":{"secret":"acme"}}'::json, $5, now(), $6)`,
        [`${owner}:${runId}`, runId, owner, status, workflowId, orgId],
      );
      if (status === 'waiting') {
        await db.query(
          `INSERT INTO runtime_run_steps (id, run_id, step_key, node_id, kind, status, started_at, waiting_topic, waiting_since)
           VALUES (gen_random_uuid(), $1, 'approve', 'approve', 'waitForEvent', 'running', now(), 'approve', now())`,
          [`${owner}:${runId}`],
        );
      }
      return `${owner}:${runId}`;
    };
    const done = await seedRun(userB, theirs, 'completed');
    const parked = await seedRun(userB, theirs, 'waiting');
    const aliceRun = await seedRun(userA, acmeFlow, 'completed');
    // A run whose workflow was deleted since: the workflow link is gone, the org it ran in is not.
    const orphaned = await seedRun(userB, null, 'completed');
    const aliceOrphaned = await seedRun(userA, null, 'completed');

    expect((await asB(http().get(`/api/runs/${done}`)).expect(200)).body.status).toBe('completed');
    const listed = await asB(http().get(`/api/runs?workflow_id=${theirs}`)).expect(200);
    expect(listed.body.runs.length).toBeGreaterThan(0);

    await asB(http().get(`/api/runs/${parked}/step-output?step_key=approve`)).expect(200);

    const { role } = (
      await db.query<{ role: string }>(
        `DELETE FROM org_members WHERE org_id = $1 AND user_id = $2 RETURNING role`,
        [orgId, userB],
      )
    ).rows[0]!;
    try {
      expect((await asB(http().get(`/api/runs/${orphaned}`)).expect(200)).body.status).toBe('not_found');
      const gone = await asB(http().get(`/api/runs/${done}`)).expect(200);
      expect(gone.body).toMatchObject({ status: 'not_found', workflow_id: null });
      expect(gone.body.outputs ?? null).toBeNull();
      expect((await asB(http().get(`/api/runs?workflow_id=${theirs}`)).expect(200)).body.runs).toEqual([]);
      expect(
        (await asB(http().get(`/api/runs/samples?workflow_id=${theirs}`)).expect(200)).body.sample,
      ).toBeNull();
      const waiting = await asB(http().get('/api/runs/waiting')).expect(200);
      expect(waiting.body.runs.map((r: { id: string }) => r.id)).not.toContain(parked);
      await asB(http().get(`/api/runs/${parked}/step-output?step_key=approve`)).expect(404);
      await asB(http().post(`/api/runs/${parked}/events`).send({ topic: 'approve' })).expect(404);
      await asB(http().post(`/api/runs/${parked}/cancel`).send({})).expect(404);
    } finally {
      await db.query(
        `INSERT INTO org_members (id, org_id, user_id, role, created_at) VALUES (gen_random_uuid(), $1, $2, $3, now())`,
        [orgId, userB, role],
      );
    }

    const pinned = 'ork_e2e_pinned_pppppppppppppppppppppp';
    const asPinned = (r: request.Test): request.Test => r.set('Authorization', `Bearer ${pinned}`);
    expect((await asA(http().get(`/api/runs/${aliceRun}`)).expect(200)).body.status).toBe('completed');
    expect((await asPinned(http().get(`/api/runs/${aliceRun}`)).expect(200)).body.status).toBe('not_found');
    expect((await asA(http().get(`/api/runs/${aliceOrphaned}`)).expect(200)).body.status).toBe('completed');
    expect((await asPinned(http().get(`/api/runs/${aliceOrphaned}`)).expect(200)).body.status).toBe(
      'not_found',
    );
    expect((await asPinned(http().get(`/api/runs?workflow_id=${acmeFlow}`)).expect(200)).body.runs).toEqual(
      [],
    );
  });

  it('an owner invite an admin minted before this rule cannot be redeemed, by preview, accept or sign-up', async () => {
    const userD = randomUUID();
    await db.query(
      `INSERT INTO users (id, email, name, created_at, updated_at) VALUES ($1, 'joiner-d@e2e.local', 'Joiner D', now(), now())`,
      [userD],
    );
    const sessionD = await sessionFor(db, userD, SECRET_KEY);
    const asD = (r: request.Test): request.Test => r.set('Authorization', `Bearer ${sessionD}`);
    const seedOwnerInvite = async (createdBy: string, email = 'joiner-d@e2e.local'): Promise<string> => {
      const token = `tok_${randomUUID().replace(/-/g, '')}`;
      await db.query(
        `INSERT INTO org_invites (id, org_id, email, role, token, created_by, created_at, expires_at)
         VALUES (gen_random_uuid(), $1, $4, 'owner', $2, $3, now(), now() + interval '1 day')`,
        [orgId, token, createdBy, email],
      );
      return token;
    };
    const setB = (role: string) =>
      db.query(`UPDATE org_members SET role = $3 WHERE org_id = $1 AND user_id = $2`, [orgId, userB, role]);
    const { role } = (
      await db.query<{ role: string }>(`SELECT role FROM org_members WHERE org_id = $1 AND user_id = $2`, [
        orgId,
        userB,
      ])
    ).rows[0]!;
    await setB('admin');
    try {
      const byAdmin = await seedOwnerInvite(userB);
      await asD(http().get(`/api/orgs/invites/${byAdmin}`)).expect(404);
      await asD(http().post(`/api/orgs/invites/${byAdmin}/accept`)).expect(404);
      const member = await db.query(`SELECT 1 FROM org_members WHERE org_id = $1 AND user_id = $2`, [
        orgId,
        userD,
      ]);
      expect(member.rowCount).toBe(0);
      const forNewcomer = await seedOwnerInvite(userB, 'newcomer@e2e.local');
      const signup = await http()
        .post('/api/auth/local/register')
        .send({
          email: 'newcomer@e2e.local',
          password: 'a-long-enough-passphrase',
          invite_token: forNewcomer,
        })
        .expect(403);
      expect(signup.body.code).toBe('signup_closed');

      const byOwner = await seedOwnerInvite(userA);
      await asD(http().get(`/api/orgs/invites/${byOwner}`)).expect(200);
    } finally {
      await setB(role);
      await db.query(
        `DELETE FROM org_invites WHERE org_id = $1 AND email IN ('joiner-d@e2e.local', 'newcomer@e2e.local')`,
        [orgId],
      );
    }
  });

  it("an owner invite's link is an owner's to hand out, and only an owner removes an owner", async () => {
    const userC = randomUUID();
    await db.query(
      `INSERT INTO users (id, email, name, created_at, updated_at) VALUES ($1, 'owner-c@e2e.local', 'Owner C', now(), now())`,
      [userC],
    );
    await db.query(
      `INSERT INTO org_members (id, org_id, user_id, role, created_at) VALUES (gen_random_uuid(), $1, $2, 'owner', now())`,
      [orgId, userC],
    );
    const setB = (role: string) =>
      db.query(`UPDATE org_members SET role = $3 WHERE org_id = $1 AND user_id = $2`, [orgId, userB, role]);
    const { role } = (
      await db.query<{ role: string }>(`SELECT role FROM org_members WHERE org_id = $1 AND user_id = $2`, [
        orgId,
        userB,
      ])
    ).rows[0]!;
    const invite = await asA(
      http().post(`/api/orgs/${orgId}/invites`).send({ email: 'next-owner@e2e.local', role: 'owner' }),
    ).expect(201);
    await setB('admin');
    try {
      const tokenFor = async (as: (r: request.Test) => request.Test) =>
        (
          (await as(http().get(`/api/orgs/${orgId}/invites`)).expect(200)).body.invites as Array<{
            id: string;
            token: string | null;
          }>
        ).find((i) => i.id === invite.body.id)!.token;
      expect(await tokenFor(asB)).toBeNull();
      expect(await tokenFor(asA)).toBe(invite.body.token);

      const refused = await asB(http().delete(`/api/orgs/${orgId}/members/${userC}`)).expect(403);
      expect(refused.body.detail).toBe('Only an owner can remove an owner');
    } finally {
      await setB(role);
      await asA(http().delete(`/api/orgs/${orgId}/invites/${invite.body.id as string}`)).expect(200);
      await db.query(`DELETE FROM org_members WHERE org_id = $1 AND user_id = $2`, [orgId, userC]);
    }
  });

  /** Org-wide approvals are a SESSION capability (proven in mcp-runs.e2e-spec); a key of the workspace has none. */
  it('a KEY gets no org-wide reach: another member cannot see or resume a parked run through one', async () => {
    const keyB = await insertApiKey(db, userB, orgId, { scopes: ['workflow:view'] });
    const asKeyB = (r: request.Test): request.Test => r.set('Authorization', `Bearer ${keyB}`);
    // The run is NOT awaited — it parks on the wait node. Its owner is A.
    const dep = await asA(
      http()
        .post('/api/deploy')
        .set('X-Org-Id', orgId)
        .send({ workflow_json: approvalIr('approve') }),
    ).expect(201);
    const apprWf = dep.body.workflow_id as string;

    const pending = asA(
      http()
        .post('/api/runs/from-ir')
        .set('X-Org-Id', orgId)
        .send({ workflow_ir: approvalIr('approve'), workflow_id: apprWf }),
    ).then((r) => r);

    // Its owner sees it; the inbox hands back the UNIQUE handle (`<owner>:<run>`).
    let waiting: Record<string, unknown> | undefined;
    for (let i = 0; i < 100 && !waiting; i++) {
      const res = await asA(http().get('/api/runs/waiting').set('X-Org-Id', orgId)).expect(200);
      waiting = (res.body.runs as Array<Record<string, unknown>>).find((r) => r.workflow_id === apprWf);
      if (!waiting) await new Promise((r) => setTimeout(r, 50));
    }
    expect(waiting).toBeDefined();
    expect(waiting).toMatchObject({ workflow_id: apprWf, topic: 'approve' });
    expect((waiting!.triggered_by as { id: string }).id).toBe(userA);
    const runRef = waiting!.id as string;
    expect(runRef).toContain(userA);
    const ref = encodeURIComponent(runRef);

    // B's KEY is in the same org and still sees nothing of A's run — with or without the org header,
    // and not even holding the exact handle (an agent loop must not harvest other members' runs).
    for (const inbox of [
      asKeyB(http().get('/api/runs/waiting').set('X-Org-Id', orgId)),
      asKeyB(http().get('/api/runs/waiting')),
    ]) {
      expect((await inbox.expect(403)).body.code).toBe('closed_to_team_keys');
    }
    for (const answer of [
      asKeyB(http().post(`/api/runs/${ref}/events`).send({ topic: 'approve', payload: {} })),
      asKeyB(
        http().post(`/api/runs/${ref}/events`).set('X-Org-Id', orgId).send({ topic: 'approve', payload: {} }),
      ),
    ]) {
      expect((await answer.expect(403)).body.code).toBe('closed_to_team_keys');
    }
    const denied = await asKeyB(http().get(`/api/runs/${ref}`).set('X-Org-Id', orgId)).expect(200);
    expect(denied.body.status).toBe('not_found');
    await asKeyB(http().get(`/api/runs/${ref}/step-output?step_key=approve`).set('X-Org-Id', orgId)).expect(
      404,
    );

    // The owner resumes their own run.
    await asA(
      http()
        .post(`/api/runs/${ref}/events`)
        .set('X-Org-Id', orgId)
        .send({ topic: 'approve', payload: { decision: 'approved' } }),
    ).expect(200);

    const result = await pending;
    expect(result.status).toBe(201);
    expect(result.body.outputs.approval).toEqual({ decision: 'approved' });

    const detail = await asA(http().get(`/api/runs/${ref}`).set('X-Org-Id', orgId)).expect(200);
    expect(detail.body.decided_by?.id).toBe(userA);
    expect(detail.body.decided_at).toBeTruthy();

    // Resolved → off the inbox.
    const after = await asA(http().get('/api/runs/waiting').set('X-Org-Id', orgId)).expect(200);
    expect((after.body.runs as Array<{ run_id: string }>).map((r) => r.run_id)).not.toContain('org-appr-1');
  }, 20_000);

  it('connection clusters: owner/admin list and delete; member 403', async () => {
    await asB(http().get(`/api/orgs/${orgId}/clusters`)).expect(403);

    // Owner: empty to start.
    const empty = await asA(http().get(`/api/orgs/${orgId}/clusters`)).expect(200);
    expect(empty.body.clusters).toEqual([]);

    // Seed a managed cluster connection (org+env tagged, owned by A) and see it listed.
    const connId = randomUUID();
    await db.query(
      `INSERT INTO connections (id, user_id, provider, auth_type, credential, created_at, status, org_id, environment)
       VALUES ($1,$2,'slack','managed','enc',now(),'active',$3,'prod')`,
      [connId, userA, orgId],
    );
    const list = await asA(http().get(`/api/orgs/${orgId}/clusters`)).expect(200);
    expect(list.body.clusters).toHaveLength(1);
    expect(list.body.clusters[0]).toMatchObject({ id: connId, provider: 'slack', environment: 'prod' });
    await asB(http().delete(`/api/orgs/${orgId}/clusters/connections/${connId}`)).expect(403);

    // The cluster row must not leak into personal connections, nor be removable by the personal delete.
    const personal = await asA(http().get('/api/connections')).expect(200);
    expect((personal.body as Array<{ id: string }>).some((c) => c.id === connId)).toBe(false);
    await asA(http().delete(`/api/connections/${connId}`)).expect(404);

    // Owner removes it; a second delete is a 404.
    const del = await asA(http().delete(`/api/orgs/${orgId}/clusters/connections/${connId}`)).expect(200);
    expect(del.body.status).toBe('deleted');
    const after = await asA(http().get(`/api/orgs/${orgId}/clusters`)).expect(200);
    expect(after.body.clusters).toEqual([]);
    await asA(http().delete(`/api/orgs/${orgId}/clusters/connections/${randomUUID()}`)).expect(404);
  });

  it('the cluster connect route is gone: a connect as the org owner answers 404, makes no connection and never asks Composio for a link', async () => {
    const composio = app.get(ComposioProvider);
    const spies = [
      jest.spyOn(composio, 'listManagedToolkits').mockResolvedValue([{ slug: 'slack', name: 'Slack' }]),
      jest.spyOn(composio, 'ensureAuthConfig').mockResolvedValue('ac_cluster_gone'),
    ];
    const link = jest.spyOn(composio, 'createLink').mockResolvedValue({
      redirectUrl: 'https://connect.invalid/link',
      connectedAccountId: 'ca_cluster_gone',
    });
    const connections = (): Promise<unknown[]> =>
      db.query(`SELECT id FROM connections ORDER BY id`).then((res) => res.rows);
    const before = await connections();
    try {
      await asA(http().post(`/api/orgs/${orgId}/clusters/production/connect`).send({ app: 'slack' })).expect(
        404,
      );
      expect(link).not.toHaveBeenCalled();
    } finally {
      for (const spy of [...spies, link]) spy.mockRestore();
    }
    expect(await connections()).toEqual(before);
  });

  it('cluster owner lifecycle: an ACTIVE cluster connection blocks its owner; failed rows do not', async () => {
    // A FAILED cluster connection runs nothing → must NOT block removal.
    const dead = randomUUID();
    await db.query(
      `INSERT INTO connections (id, user_id, provider, auth_type, credential, created_at, status, org_id, environment)
       VALUES ($1,$2,'gmail','managed','enc',now(),'failed',$3,'prod')`,
      [dead, userB, orgId],
    );
    // (Can't actually remove B — later tests need them — but an ACTIVE row must block.)
    const active = randomUUID();
    await db.query(
      `INSERT INTO connections (id, user_id, provider, auth_type, credential, created_at, status, org_id, environment)
       VALUES ($1,$2,'slack','managed','enc',now(),'active',$3,'prod')`,
      [active, userB, orgId],
    );
    const blocked = await asA(http().delete(`/api/orgs/${orgId}/members/${userB}`)).expect(409);
    expect(blocked.body.detail).toMatch(/environments use an account of this person/);

    await db.query(`DELETE FROM connections WHERE id = ANY($1)`, [[dead, active]]);
  });

  it('member-leave SLOT guard (P0): a member whose PERSONAL connection fills an org env slot is 409-blocked until the slot is freed', async () => {
    // Env SLOTS reference PERSONAL pool connections (`org_id` NULL), not cluster rows.
    const slotOrg = await asA(http().post('/api/orgs').send({ name: 'Slot Guard Co' })).expect(201);
    const slotOrgId = slotOrg.body.id as string;
    await db.query(
      `INSERT INTO org_members (id, org_id, user_id, role, created_at)
       VALUES (gen_random_uuid(), $1, $2, 'member', now())`,
      [slotOrgId, userB],
    );

    // The org starts with a staging environment.
    const envs = await asA(http().get('/api/environments').set('X-Org-Id', slotOrgId)).expect(200);
    const staging = (envs.body.environments as Array<{ id: string; name: string }>).find(
      (e) => e.name === 'staging',
    )!;

    // The slot-assign API only slots the caller's OWN connections, so this state is built directly.
    const bConn = await asB(
      http().post('/api/connections').send({ provider: 'gmail', credential: 'b-personal' }),
    ).expect(201);
    const bConnId = bConn.body.id as string;
    await db.query(
      `INSERT INTO environment_connections (environment_id, app, connection_id, created_at)
       VALUES ($1, 'gmail', $2, now())`,
      [staging.id, bConnId],
    );

    // LEAVE is now blocked — the personal connection strands the org's staging env.
    const blockedLeave = await asB(http().delete(`/api/orgs/${slotOrgId}/members/${userB}`)).expect(409);
    expect(blockedLeave.body.detail).toBe(
      "This workspace's environments use an account of yours. Before you can leave, an owner or admin replaces or removes it under Integrations → Environments, or you disconnect it under Integrations.",
    );
    const blockedRemoval = await asA(http().delete(`/api/orgs/${slotOrgId}/members/${userB}`)).expect(409);
    expect(blockedRemoval.body.detail).toBe(
      "This workspace's environments use an account of this person. Replace or remove that account under Integrations → Environments first.",
    );
    // The guard aborted the delete — B is still a member.
    const roster = await asA(http().get(`/api/orgs/${slotOrgId}/members`)).expect(200);
    expect(roster.body.members.map((m: { user_id: string }) => m.user_id)).toContain(userB);

    // DEMOTE is guarded the same way (block-parity).
    const slack = await asB(
      http().post('/api/connections').send({ provider: 'slack', credential: 'b-personal' }),
    ).expect(201);
    await db.query(
      `INSERT INTO environment_connections (environment_id, app, connection_id, created_at)
       VALUES ($1, 'slack', $2, now())`,
      [staging.id, slack.body.id],
    );
    await asA(http().patch(`/api/orgs/${slotOrgId}/members/${userB}`).send({ role: 'admin' })).expect(200);
    const blockedDemote = await asA(
      http().patch(`/api/orgs/${slotOrgId}/members/${userB}`).send({ role: 'member' }),
    ).expect(409);
    expect(blockedDemote.body.detail).toBe(
      "This workspace's environments use 2 accounts of this person. Replace or remove those accounts under Integrations → Environments first.",
    );

    // Free the slot (owner reassigns/empties it) → the guard clears for BOTH sites.
    await db.query(
      `DELETE FROM environment_connections WHERE environment_id = $1 AND app IN ('gmail', 'slack')`,
      [staging.id],
    );

    // An un-slotted personal connection must never false-block a demote or leave.
    await asA(http().patch(`/api/orgs/${slotOrgId}/members/${userB}`).send({ role: 'member' })).expect(200);
    const left = await asB(http().delete(`/api/orgs/${slotOrgId}/members/${userB}`)).expect(200);
    expect(left.body.status).toBe('left');
    await asB(http().get(`/api/orgs/${slotOrgId}/members`)).expect(403); // no longer a member
  });

  it('canvas env-scoped triggers: a staging webhook fire carries the environment through to the resolver', async () => {
    // The per-`(workflow, env)` URL fires the staging-pinned version.
    const dep = await asA(
      http().post('/api/deploy').set('X-Org-Id', orgId).send({ workflow_json: concatIr() }),
    ).expect(201);
    const wfId = dep.body.workflow_id as string;

    const promoteStagingTo = async (workflowId: string): Promise<void> => {
      const versions = await asA(
        http().get(`/api/workflows/${workflowId}/versions`).set('X-Org-Id', orgId),
      ).expect(200);
      const v1 = (versions.body.versions as Array<{ id: string; version_number: number }>).find(
        (v) => v.version_number === 1,
      )!;
      await asA(
        http()
          .post(`/api/workflows/${workflowId}/promote`)
          .set('X-Org-Id', orgId)
          .send({ environment: 'staging', version_id: v1.id }),
      ).expect(201);
    };
    await promoteStagingTo(wfId);

    // An unauthenticated fire must produce a run that CARRIES environment=staging.
    const fired = await http().post(`/api/hooks/${wfId}/staging`).send({ title: 'hello' }).expect(202);
    const runId = fired.body.run_id as string;

    let row: { status: string; environment: string | null } | undefined;
    for (let i = 0; i < 100 && (!row || row.status === 'running'); i++) {
      const q = await db.query(`SELECT status, environment FROM runtime_runs WHERE run_id = $1`, [runId]);
      row = q.rows[0] as { status: string; environment: string | null } | undefined;
      if (!row || row.status === 'running') await new Promise((r) => setTimeout(r, 50));
    }
    expect(row?.environment).toBe('staging');
    expect(row?.status).toBe('completed');

    // The hard-fail below can only happen if BOTH environment AND org threaded through to the resolver.
    const connDep = await asA(
      http().post('/api/deploy').set('X-Org-Id', orgId).send({ workflow_json: connIr() }),
    ).expect(201);
    const connWfId = connDep.body.workflow_id as string;
    // Promoting now REFUSES an environment that cannot run the version, so reach the resolver's
    // hard-fail the way a user would: slot it, promote, then empty the slot.
    const envs = await asA(http().get('/api/environments').set('X-Org-Id', orgId)).expect(200);
    const stagingEnv = (envs.body.environments as Array<{ id: string; name: string }>).find(
      (e) => e.name === 'staging',
    )!;
    // slack.send_message runs only on the Composio rail, so only a one-click (managed) account can fill its slot.
    const connections = app.get(ConnectionsService);
    const slackConn = await connections.createManaged(userA, 'slack', 'ca_orgs_staging');
    await connections.setStatus(slackConn.id, 'active');
    await db.query(
      `INSERT INTO environment_connections (environment_id, app, connection_id) VALUES ($1, 'slack', $2)
       ON CONFLICT (environment_id, app) DO UPDATE SET connection_id = EXCLUDED.connection_id`,
      [stagingEnv.id, slackConn.id],
    );
    await promoteStagingTo(connWfId);
    await db.query(`DELETE FROM environment_connections WHERE environment_id = $1 AND app = 'slack'`, [
      stagingEnv.id,
    ]);
    const connFired = await http().post(`/api/hooks/${connWfId}/staging`).send({ title: 'x' }).expect(202);

    let errRow: { status: string; error: string | null } | undefined;
    for (let i = 0; i < 100 && (!errRow || errRow.status === 'running'); i++) {
      const q = await db.query(`SELECT status, error FROM runtime_runs WHERE run_id = $1`, [
        connFired.body.run_id,
      ]);
      errRow = q.rows[0] as { status: string; error: string | null } | undefined;
      if (!errRow || errRow.status === 'running') await new Promise((r) => setTimeout(r, 50));
    }
    expect(errRow?.status).toBe('error');
    expect(errRow?.error).toMatch(/^staging has no Slack account yet, so /);
  }, 30_000);

  it('delete org: owner-only; personal + non-empty refused; an empty org is removed', async () => {
    // The owner-gate must fire before anything destructive.
    const byMember = await asB(http().delete(`/api/orgs/${orgId}`)).expect(403);
    expect(byMember.body.detail).toBe('Only an owner can delete the organization');

    // The personal org can never be deleted.
    await asA(http().delete(`/api/orgs/${personalA}`)).expect(400);

    // A throwaway org with a workflow → refuses (deleting would orphan it).
    const disp = await asA(http().post('/api/orgs').send({ name: 'Disposable' })).expect(201);
    const dispId = disp.body.id as string;
    await asA(
      http()
        .post('/api/deploy')
        .set('X-Org-Id', dispId)
        .send({
          workflow_json: {
            name: 'blocker',
            nodes: [
              { id: 'n1', node_type: 'text.concat', name: 'S', parameters: { texts: ['a'], separator: '' } },
            ],
            edges: [],
          },
        }),
    ).expect(201);
    const nonEmpty = await asA(http().delete(`/api/orgs/${dispId}`)).expect(409);
    expect(nonEmpty.body.detail).toMatch(/workflow/i);

    // An empty org deletes cleanly and vanishes from the owner's list.
    const empty = await asA(http().post('/api/orgs').send({ name: 'Empty' })).expect(201);
    const emptyId = empty.body.id as string;
    // `connections` has no FK to orgs, so the delete must tear cluster rows down explicitly.
    const clusterInEmpty = randomUUID();
    await db.query(
      `INSERT INTO connections (id, user_id, provider, auth_type, credential, created_at, status, org_id, environment)
       VALUES ($1,$2,'slack','managed','enc',now(),'active',$3,'prod')`,
      [clusterInEmpty, userA, emptyId],
    );
    const gone = await asA(http().delete(`/api/orgs/${emptyId}`)).expect(200);
    expect(gone.body.status).toBe('deleted');
    const orphan = await db.query(`SELECT 1 FROM connections WHERE id = $1`, [clusterInEmpty]);
    expect(orphan.rows).toHaveLength(0); // cleaned up, not orphaned
    const list = await asA(http().get('/api/orgs')).expect(200);
    expect(list.body.orgs.map((o: { id: string }) => o.id)).not.toContain(emptyId);
    await asA(http().get(`/api/orgs/${emptyId}/members`)).expect(404); // fully gone
  });

  it('leave: a non-last-owner member removes itself; owner removes others', async () => {
    const left = await asB(http().delete(`/api/orgs/${orgId}/members/${userB}`)).expect(200);
    expect(left.body.status).toBe('left');
    await asB(http().get(`/api/orgs/${orgId}/members`)).expect(403); // no longer a member

    // Re-admit B (fresh invite), then the owner removes them.
    const invite = await asA(
      http().post(`/api/orgs/${orgId}/invites`).send({ email: 'member-b@e2e.local' }),
    ).expect(201);
    await asB(http().post(`/api/orgs/invites/${invite.body.token}/accept`)).expect(200);
    const removed = await asA(http().delete(`/api/orgs/${orgId}/members/${userB}`)).expect(200);
    expect(removed.body.status).toBe('removed');
    const members = await asA(http().get(`/api/orgs/${orgId}/members`)).expect(200);
    expect(members.body.members.map((m: { user_id: string }) => m.user_id)).toEqual([userA]);
  });

  it('revoke + expiry: revoked and expired invites 404 on accept (for a NON-member) and leave the pending list', async () => {
    const revokable = await asA(
      http().post(`/api/orgs/${orgId}/invites`).send({ email: 'c@e2e.local', role: 'admin' }),
    ).expect(201);
    await asA(http().delete(`/api/orgs/${orgId}/invites/${revokable.body.id}`)).expect(200);
    await asA(http().delete(`/api/orgs/${orgId}/invites/${revokable.body.id}`)).expect(404);
    await asB(http().post(`/api/orgs/invites/${revokable.body.token}/accept`)).expect(404);

    const expiring = await asA(
      http().post(`/api/orgs/${orgId}/invites`).send({ email: 'd@e2e.local' }),
    ).expect(201);
    await db.query(`UPDATE org_invites SET expires_at = now() - interval '1 minute' WHERE id = $1`, [
      expiring.body.id,
    ]);
    const expired = await asB(http().post(`/api/orgs/invites/${expiring.body.token}/accept`)).expect(404);
    expect(expired.body.detail).toBe('Invite not found or expired');
    const pending = await asA(http().get(`/api/orgs/${orgId}/invites`)).expect(200);
    expect(pending.body.invites).toHaveLength(0);
  });

  it('two owners leaving at once: the second waits on the first and is refused as the last owner', async () => {
    const probes = lockProbes(
      () => app,
      () => db,
    );
    const twin = (await asA(http().post('/api/orgs').send({ name: 'Twin owners' })).expect(201)).body
      .id as string;
    await db.query(
      `INSERT INTO org_members (id, org_id, user_id, role, created_at) VALUES (gen_random_uuid(), $1, $2, 'owner', now())`,
      [twin, userB],
    );
    const hold = bounded(probes.holdQuery(/SELECT user_id, role FROM org_members/, 'after'), "B's leave");
    try {
      const leavingB = asB(http().delete(`/api/orgs/${twin}/members/${userB}`)).then((res) => res);
      await hold.arrived;
      const leavingA = asA(http().delete(`/api/orgs/${twin}/members/${userA}`)).then((res) => res);
      await probes.lockWaiters(1);
      hold.release();
      expect((await leavingB).status).toBe(200);
      const refused = await leavingA;
      expect(refused.status).toBe(400);
      expect(refused.body.detail).toBe('The last owner cannot leave the organization');
    } finally {
      hold.restore();
    }
    const { rows } = await db.query(`SELECT user_id, role FROM org_members WHERE org_id = $1`, [twin]);
    expect(rows).toEqual([{ user_id: userA, role: 'owner' }]);
  });

  it('an owner leaving while a co-owner hands ownership to a third member waits for the hand-off and leaves, counting the new owner', async () => {
    const probes = lockProbes(
      () => app,
      () => db,
    );
    const userR = randomUUID();
    await db.query(
      `INSERT INTO users (id, email, name, created_at, updated_at) VALUES ($1, 'promoted-r@e2e.local', 'Promoted R', now(), now())`,
      [userR],
    );
    await insertPersonalOrgs(db, { id: randomUUID(), userId: userR, name: 'Promoted R' });
    const handed = (await asA(http().post('/api/orgs').send({ name: 'Handed over' })).expect(201)).body
      .id as string;
    await db.query(
      `INSERT INTO org_members (id, org_id, user_id, role, created_at)
       VALUES (gen_random_uuid(), $1, $2, 'owner', now()), (gen_random_uuid(), $1, $3, 'member', now())`,
      [handed, userB, userR],
    );
    const gate = probes.gateEmits('org.ownership_transferred', 'after');
    try {
      const transferring = asA(http().post(`/api/orgs/${handed}/transfer-ownership`))
        .send({ user_id: userR })
        .then((res) => res);
      await gate.arrived(0);
      const leaving = asB(http().delete(`/api/orgs/${handed}/members/${userB}`)).then((res) => res);
      await probes.lockWaiters(1);
      gate.release(0);
      expect((await transferring).status).toBe(201);
      expect((await leaving).status).toBe(200);
    } finally {
      gate.restore();
    }
    const { rows } = await db.query(
      `SELECT user_id, role FROM org_members WHERE org_id = $1 ORDER BY role, user_id`,
      [handed],
    );
    expect(rows).toEqual([
      { user_id: userA, role: 'admin' },
      { user_id: userR, role: 'owner' },
    ]);
  });

  it('domain events carry the org lifecycle', async () => {
    const rows = await db.query(`SELECT DISTINCT type FROM domain_events WHERE org_id = $1 ORDER BY type`, [
      orgId,
    ]);
    const types = rows.rows.map((r: { type: string }) => r.type);
    for (const expected of [
      'org.created',
      'org.renamed',
      'org.member_invited',
      'org.member_joined',
      'org.member_role_changed',
      'org.ownership_transferred',
      'org.member_left',
      'org.member_removed',
      'org.invite_revoked',
      'workflow.created',
    ]) {
      expect(types).toContain(expected);
    }
  });
});

describe('accepting an invite as an account an invite vouched for (e2e, isolated DB, with and without mail)', () => {
  let mailed: INestApplication;
  let offline: INestApplication;
  let db: Client;
  let side: Client;
  let catcher: MailCatcher;
  let restoreEnv: () => void;
  const probes = lockProbes(
    () => offline,
    () => db,
  );

  beforeAll(async () => {
    restoreEnv = snapshotEnv();
    catcher = await startMailCatcher();
    const url = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: url });
    side = new Client({ connectionString: url });
    await Promise.all([db.connect(), side.connect()]);
    mailed = await bootSsoApp(url, {
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: String(catcher.port),
      EMAIL_FROM: 'Sarati <no-reply@e2e.local>',
    });
    offline = await bootSsoApp(url, {});
  }, 60_000);

  afterAll(async () => {
    await mailed?.close();
    await offline?.close();
    await Promise.all([db?.end(), side?.end(), catcher?.close()]);
    restoreEnv();
    process.env.DATABASE_URL = ADMIN_URL;
  });

  const inviteTo = async (email: string): Promise<{ orgId: string; token: string }> => {
    const owner = await insertAccount(db, 'vouched-inviter', SSO_SECRET_KEY);
    const org = await request(offline.getHttpServer())
      .post('/api/orgs')
      .set('Authorization', `Bearer ${owner.session}`)
      .send({ name: `For ${email}` })
      .expect(201);
    const invite = await request(offline.getHttpServer())
      .post(`/api/orgs/${org.body.id as string}/invites`)
      .set('Authorization', `Bearer ${owner.session}`)
      .send({ email, role: 'member' })
      .expect(201);
    return { orgId: org.body.id as string, token: invite.body.token as string };
  };
  const accept = (on: INestApplication, session: string, token: string) =>
    request(on.getHttpServer())
      .post(`/api/orgs/invites/${token}/accept`)
      .set('Authorization', `Bearer ${session}`)
      .then((res) => res);
  const refusalOf = (res: request.Response) => ({ status: res.status, ...(res.body as object) });
  const unspent = async (token: string) =>
    (await db.query(`SELECT accepted_by FROM org_invites WHERE token = $1`, [token])).rows;

  it('lets a vouched account accept an invite to its address only while the instance sends no mail and no account holds it confirmed, else invite_needs_confirmed_email', async () => {
    const val = await insertAccount(db, 'accept-val', SSO_SECRET_KEY, { vouched: true });
    const first = await inviteTo(val.email);
    expect(refusalOf(await accept(mailed, val.session, first.token))).toEqual({
      status: 403,
      code: 'invite_needs_confirmed_email',
      detail: 'Confirm your email address to accept this invite: in Settings → Profile, choose Confirm.',
      email_delivery: true,
    });
    expect(await unspent(first.token)).toEqual([{ accepted_by: null }]);
    const joined = await accept(offline, val.session, first.token);
    expect({ status: joined.status, org: joined.body.org_id }).toEqual({ status: 200, org: first.orgId });

    const wil = await insertAccount(db, 'accept-wil', SSO_SECRET_KEY, { vouched: true });
    await insertAccount(db, 'accept-wil-prover', SSO_SECRET_KEY, { email: wil.email });
    const second = await inviteTo(wil.email);
    expect(refusalOf(await accept(offline, wil.session, second.token))).toEqual({
      status: 403,
      code: 'invite_needs_confirmed_email',
      detail:
        "This account's email address isn't confirmed, and this Sarati can't send the code that confirms it, so it can't accept this invite. Ask whoever runs this Sarati for help.",
      email_delivery: false,
    });
    expect(await unspent(second.token)).toEqual([{ accepted_by: null }]);
  });

  it('judges an accept by a vouched account under the admission lock, so an account confirming the address while it waits leaves it refused', async () => {
    const xan = await insertAccount(db, 'accept-xan', SSO_SECRET_KEY, { vouched: true });
    const invite = await inviteTo(xan.email);
    await side.query('SELECT pg_advisory_lock($1, 0)', [ADMISSION_LOCK_SPACE]);
    let accepting: Promise<request.Response> | undefined;
    try {
      const { rows: held } = await side.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      const waited = probes.queuedBehind(
        /^SELECT pg_advisory_xact_lock\(\$1, 0\)$/,
        (params) => params[0] === ADMISSION_LOCK_SPACE,
        held[0]!.pid,
      );
      accepting = accept(offline, xan.session, invite.token);
      await waited;
      await insertAccount(side, 'accept-xan-prover', SSO_SECRET_KEY, { email: xan.email });
    } finally {
      await side.query('SELECT pg_advisory_unlock($1, 0)', [ADMISSION_LOCK_SPACE]);
    }
    const refused = await accepting;
    expect({ status: refused.status, code: refused.body.code }).toEqual({
      status: 403,
      code: 'invite_needs_confirmed_email',
    });
    expect(await unspent(invite.token)).toEqual([{ accepted_by: null }]);
  });
});
