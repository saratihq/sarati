import { randomUUID } from 'node:crypto';

import { insertAccount } from './support/accounts';
import { lastReleaseWithout } from './support/earlier-build';
import { startMailCatcher, type MailCatcher } from './support/mail-catcher';
import { rollbackSuite } from './support/rollback';
import { ACCOUNT_EXISTS_SUBJECT, CODE_SUBJECT, codeIn } from './support/sign-up';

const BEFORE_055 = lastReleaseWithout('apps/service/db/migrations/055_email_challenges.sql');
const SECRET = 'an-e2e-secret-key-for-sign-up-codes-across-a-rollback';
const PASSWORD = 'a-long-enough-passphrase';
const PASSWORD_SIGN_IN = { MOCK_AUTH: 'false', LOCAL_AUTH_ENABLED: 'true', SECRET_KEY: SECRET };
const MAILED = (port: number) => ({
  ...PASSWORD_SIGN_IN,
  SMTP_HOST: '127.0.0.1',
  SMTP_PORT: String(port),
  EMAIL_FROM: 'Sarati <no-reply@e2e.local>',
});

/** A sign-up this build left waiting for its code, on the last release before 055 on the same database and back (child processes). */
describe(`sign-up codes on ${BEFORE_055.tag}, gone back to from this version and come back from (e2e)`, () => {
  const rollback = rollbackSuite(BEFORE_055.sha, () => undefined);
  let catcher: MailCatcher;
  let base = '';

  beforeAll(async () => {
    catcher = await startMailCatcher();
  });

  afterAll(async () => {
    await catcher.close();
  });

  const call = async (path: string, body: unknown, token?: string, from?: string) => {
    const res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(from ? { 'x-forwarded-for': from } : {}),
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  };
  const inviteTo = async (email: string, session: string): Promise<string> => {
    const org = await call('/api/orgs', { name: `Org for ${email}` }, session);
    const invite = await call(
      `/api/orgs/${org.body.id as string}/invites`,
      { email, role: 'member' },
      session,
    );
    expect(invite.status).toBe(201);
    return invite.body.token as string;
  };
  const accounts = async (...emails: string[]): Promise<string[]> =>
    (
      await rollback
        .db()
        .query<{ email: string }>(`SELECT email FROM users WHERE email = ANY($1) ORDER BY email`, [emails])
    ).rows.map((r) => r.email);

  it('leaves a code sent here unread there, where an invite opens an account at once, and back here the code still opens its account', async () => {
    const db = rollback.db();
    const owner = await insertAccount(db, 'rollback-codes-owner', SECRET);
    const mailed = MAILED(catcher.port);
    let service = await rollback.boot('this', mailed);
    base = service.base;
    const waiting = `waiting-${owner.id.slice(0, 8)}@e2e.local`;
    const there = `there-${owner.id.slice(0, 8)}@e2e.local`;
    const waitingInvite = await inviteTo(waiting, owner.session);
    const thereInvite = await inviteTo(there, owner.session);
    const pending = await call('/api/auth/local/register', {
      email: waiting,
      password: PASSWORD,
      invite_token: waitingInvite,
    });
    expect(pending.status).toBe(202);
    const code = codeIn(await catcher.to(waiting, CODE_SUBJECT));
    await service.crash();

    expect(await rollback.migrate('earlier')).toContain('schema is up to date');
    service = await rollback.boot('earlier', PASSWORD_SIGN_IN);
    base = service.base;
    const verifyThere = await call('/api/auth/local/register/verify', {
      challenge_id: pending.body.challenge_id,
      code,
    });
    expect(verifyThere.status).toBe(404);
    const opened = await call('/api/auth/local/register', {
      email: there,
      password: PASSWORD,
      invite_token: thereInvite,
    });
    expect(opened.status).toBe(201);
    expect(await accounts(waiting, there)).toEqual([there]);
    await service.crash();

    expect(await rollback.migrate('this')).toContain('schema is up to date');
    service = await rollback.boot('this', mailed);
    base = service.base;
    const verified = await call('/api/auth/local/register/verify', {
      challenge_id: pending.body.challenge_id,
      code,
    });
    expect(verified.status).toBe(201);
    expect(verified.body.joined_org_id).toEqual(expect.any(String));
    expect(await accounts(waiting, there)).toEqual([there, waiting]);
    const signIn = await call('/api/auth/local/login', { email: there, password: PASSWORD });
    expect(signIn.status).toBe(200);
    await service.crash();
  }, 300_000);

  it('holds every account and invite that release kept under another spelling of a domain as its mailbox is held here, so none is a second name for it, and of the accounts on one mailbox the one already so spelled keeps it, and every other made before it keeps an end that holds nothing the moment before it was made', async () => {
    const db = rollback.db();
    const owner = await insertAccount(db, 'rollback-spellings-owner', SECRET);
    const tag = owner.id.slice(0, 8);
    const hidden = (label: string) => `${label}-${tag}@bü\u00adcher.test`;
    const unicode = (label: string) => `${label}-${tag}@bücher.test`;
    const ascii = (label: string) => `${label}-${tag}@xn--bcher-kva.test`;
    const cherokee = (label: string) => `${label}-${tag}@xn--f9dt7l.test`;
    const capitals = (label: string) => `${label}-${tag}@ᏣᎳᎩ.test`;
    const small = (label: string) => `${label}-${tag}@ꮳꮃꭹ.test`;

    expect(await rollback.migrate('earlier')).toContain('schema is up to date');
    let service = await rollback.boot('earlier', { ...PASSWORD_SIGN_IN, TRUST_PROXY_HOPS: '1' });
    base = service.base;
    const there = await call('/api/auth/local/login', { email: owner.email, password: owner.password });
    expect(there.status).toBe(200);
    let clients = 0;
    const signUp = async (email: string): Promise<string> => {
      const invite_token = await inviteTo(email, there.body.token as string);
      clients += 1;
      const opened = await call(
        '/api/auth/local/register',
        { email, password: PASSWORD, invite_token },
        undefined,
        `198.18.0.${clients}`,
      );
      expect([email, opened.status]).toEqual([email, 201]);
      return (opened.body.user as { id: string }).id;
    };
    const leg = await signUp(hidden('leg'));
    const chrome = await signUp(ascii('chrome'));
    const olderTwin = await signUp(ascii('twin'));
    const newerTwin = await signUp(unicode('twin'));
    const olderCherokee = await signUp(cherokee('cher'));
    const newerCherokee = await signUp(capitals('cher'));
    const trioFirst = await signUp(ascii('trio'));
    const trioSecond = await signUp(hidden('trio'));
    const trioKeeper = await signUp(unicode('trio'));
    const pendingOrg = await call('/api/orgs', { name: 'Spellings' }, there.body.token as string);
    const pendingInvites: string[] = [];
    for (const email of [hidden('pend'), capitals('cpend')]) {
      const invite = await call(
        `/api/orgs/${pendingOrg.body.id as string}/invites`,
        { email, role: 'member' },
        there.body.token as string,
      );
      expect([email, invite.status]).toEqual([email, 201]);
      pendingInvites.push(invite.body.token as string);
    }
    await service.crash();
    const tombstone = randomUUID();
    await db.query(
      `INSERT INTO users (id, email, name, email_verified, deleted_at, created_at, updated_at)
       VALUES ($1, $2, 'Deleted user', false, now(), NULL, now())`,
      [tombstone, ascii('tomb')],
    );

    expect(await rollback.migrate('this')).toContain('schema is up to date');
    service = await rollback.boot('this', { ...MAILED(catcher.port), TRUST_PROXY_HOPS: '1' });
    base = service.base;
    for (const yielded of [olderTwin, newerCherokee, trioFirst, trioSecond]) {
      await service.logged(
        `Account ${yielded} shares its mailbox with an account that holds it under another spelling of its domain, so it no longer holds it`,
      );
    }
    await service.logged('Spelled the addresses of 6 accounts and 8 invites as their mailboxes are held');
    const tomb = await db.query<{ email: string }>(`SELECT email FROM users WHERE id = $1`, [tombstone]);
    expect(tomb.rows[0]!.email).not.toBe(unicode('tomb'));
    const accounts = [
      leg,
      chrome,
      olderTwin,
      newerTwin,
      olderCherokee,
      newerCherokee,
      trioFirst,
      trioSecond,
      trioKeeper,
    ];
    const held = await db.query<{ id: string; email: string; email_verified: boolean; made: Date }>(
      `SELECT id, email, email_verified, created_at - interval '1 millisecond' AS made FROM users WHERE id = ANY($1)`,
      [accounts],
    );
    expect(Object.fromEntries(held.rows.map((row) => [row.id, [row.email, row.email_verified]]))).toEqual({
      [leg]: [unicode('leg'), true],
      [chrome]: [unicode('chrome'), true],
      [olderTwin]: [unicode('twin'), false],
      [newerTwin]: [unicode('twin'), true],
      [olderCherokee]: [cherokee('cher'), true],
      [newerCherokee]: [cherokee('cher'), false],
      [trioFirst]: [unicode('trio'), false],
      [trioSecond]: [unicode('trio'), false],
      [trioKeeper]: [unicode('trio'), true],
    });
    const before = new Map(held.rows.map((row) => [row.id, row.made]));
    const leavings = await db.query<{ user_id: string; email: string; held_from: Date; held_until: Date }>(
      `SELECT user_id, email, held_from, held_until FROM held_addresses WHERE user_id = ANY($1::uuid[])
        ORDER BY held_until, held_from, user_id = $2 DESC`,
      [accounts, trioFirst],
    );
    expect(leavings.rows).toEqual([
      {
        user_id: olderTwin,
        email: unicode('twin'),
        held_from: before.get(newerTwin),
        held_until: before.get(newerTwin),
      },
      {
        user_id: trioFirst,
        email: unicode('trio'),
        held_from: before.get(trioKeeper),
        held_until: before.get(trioKeeper),
      },
      {
        user_id: trioSecond,
        email: unicode('trio'),
        held_from: before.get(trioKeeper),
        held_until: before.get(trioKeeper),
      },
    ]);

    for (const [token, again, typed, delivered] of [
      [pendingInvites[0]!, unicode('pend'), ascii('pend'), unicode('pend')],
      [pendingInvites[1]!, small('cpend'), cherokee('cpend'), capitals('cpend')],
    ] as const) {
      const doubled = await call(
        `/api/orgs/${pendingOrg.body.id as string}/invites`,
        { email: again, role: 'member' },
        owner.session,
      );
      expect([again, doubled.status, doubled.body.detail]).toEqual([
        again,
        409,
        'An invite for this email is already pending',
      ]);
      const redeemed = await call('/api/auth/local/register', {
        email: typed,
        password: PASSWORD,
        invite_token: token,
      });
      expect([typed, redeemed.status]).toEqual([typed, 202]);
      const joined = await call('/api/auth/local/register/verify', {
        challenge_id: redeemed.body.challenge_id,
        code: codeIn(await catcher.to(delivered, CODE_SUBJECT)),
      });
      expect([joined.status, joined.body.joined_org_id]).toEqual([201, pendingOrg.body.id]);
    }

    const heldAlready = await call('/api/auth/local/register', {
      email: ascii('leg'),
      password: PASSWORD,
      invite_token: await inviteTo(unicode('leg'), owner.session),
    });
    expect(heldAlready.status).toBe(202);
    await catcher.to(unicode('leg'), ACCOUNT_EXISTS_SUBJECT);
    for (const [email, id] of [
      [ascii('leg'), leg],
      [unicode('leg'), leg],
      [hidden('leg'), leg],
      [ascii('chrome'), chrome],
      [ascii('twin'), newerTwin],
      [cherokee('cher'), olderCherokee],
      [capitals('cher'), olderCherokee],
      [small('cher'), olderCherokee],
      [hidden('trio'), trioKeeper],
    ]) {
      clients += 1;
      const signedIn = await call(
        '/api/auth/local/login',
        { email, password: PASSWORD },
        undefined,
        `198.18.0.${clients}`,
      );
      expect([email, signedIn.status, (signedIn.body.user as { id: string } | undefined)?.id]).toEqual([
        email,
        200,
        id,
      ]);
    }
  }, 300_000);
});
