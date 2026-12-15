import { randomBytes, randomUUID } from 'node:crypto';

import type { Client } from 'pg';

import { deletionFinished, OWN_ROWS } from '../src/accounts/account-deletion.sql';
import { placeholderEmailSql } from '../src/accounts/deleted-user';
import { sqlOverClient } from '../src/database/sql-port';
import { type Account, insertAccount } from './support/accounts';
import { columnsHolding } from './support/columns-holding';
import { lastReleaseWithout } from './support/earlier-build';
import { startMailCatcher, type MailCatcher } from './support/mail-catcher';
import { GoogleFake } from './support/provider-fakes';
import { rollbackSuite, type RollbackSuite } from './support/rollback';
import { CODE_SUBJECT, codeIn } from './support/sign-up';
import { clientAddress, FRONTEND_URL, newBinding } from './support/sso-app';

const BEFORE_062 = lastReleaseWithout('apps/service/db/migrations/062_held_addresses.sql');
const SECRET = 'an-e2e-secret-key-for-held-addresses-across-a-rollback';
const MAILED = (port: number) => ({
  MOCK_AUTH: 'false',
  LOCAL_AUTH_ENABLED: 'true',
  SECRET_KEY: SECRET,
  SMTP_HOST: '127.0.0.1',
  SMTP_PORT: String(port),
  EMAIL_FROM: 'Sarati <no-reply@e2e.local>',
  TRUST_PROXY_HOPS: '1',
});
const NAMED = `SELECT org_id::text AS org, payload ->> 'email' AS email FROM domain_events
                WHERE org_id = ANY($1::uuid[]) AND type IN ('org.member_invited', 'org.invite_revoked')
                ORDER BY array_position($1::uuid[], org_id), type`;

let catcher: MailCatcher;
let base = '';

beforeAll(async () => {
  catcher = await startMailCatcher();
});

afterAll(async () => {
  await catcher.close();
});

const call = async (path: string, body: unknown, token?: string, method = 'POST') => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      'x-forwarded-for': clientAddress(),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
};
/** A workspace `token`'s account makes whose only records of `email` are an invite it sent and revoked. */
const revokedIn = async (email: string, token: string): Promise<string> => {
  const org = (await call('/api/orgs', { name: `Org ${randomBytes(3).toString('hex')}` }, token)).body
    .id as string;
  const invite = await call(`/api/orgs/${org}/invites`, { email, role: 'member' }, token);
  expect(invite.status).toBe(201);
  expect(
    (await call(`/api/orgs/${org}/invites/${invite.body.id as string}`, {}, token, 'DELETE')).status,
  ).toBe(200);
  return org;
};
/** Moves `account` to `email` by the code emailed there. */
const changeTo = async (account: Account, email: string): Promise<void> => {
  const asked = await call('/api/account/email', { new_email: email }, account.session);
  expect(asked.status).toBe(202);
  const code = codeIn(await catcher.to(email, CODE_SUBJECT));
  const verified = await call(
    '/api/account/email/verify',
    { challenge_id: asked.body.challenge_id, code },
    account.session,
  );
  expect(verified.status).toBe(200);
};
/** `build`'s `sarati-delete-account` run on `who`, `email` typed back, once its mark is in: `deleted`, what it prints once a service has finished the deletion. */
const markedOn = async (
  rollback: RollbackSuite,
  build: 'this' | 'earlier',
  account: Account,
  email: string,
  who = email,
): Promise<{ deleted: Promise<{ code: number; out: string }> }> => {
  const deleted = rollback.cli(build, 'delete-account.cli.ts', [who], { input: `${email}\n` });
  await rollback.eventually(
    async () =>
      (await rollback.db().query(`SELECT deleted_at FROM users WHERE id = $1`, [account.id])).rows[0]
        ?.deleted_at,
    (deletedAt) => deletedAt !== null,
    'the mark there',
  );
  return { deleted };
};
/** The address each invite event of `orgs` names, workspace by workspace in their order. */
const namedIn = async (db: Client, orgs: string[]): Promise<Array<string | null>> =>
  (await db.query<{ email: string | null }>(NAMED, [orgs])).rows.map((row) => row.email);
/** A record of `email` in `witness`'s own workspace, an invite it revoked `ago` before now, by its id. */
const recordedBy = async (
  db: Client,
  witness: Account,
  email: string,
  ago = '0 seconds',
): Promise<string> => {
  const id = randomUUID();
  await db.query(
    `INSERT INTO domain_events (id, org_id, actor_user_id, type, subject_type, subject_id, payload, created_at)
     VALUES ($1, $2, $3, 'org.invite_revoked', 'org_invite', gen_random_uuid()::text,
             json_build_object('email', $4::text, 'role', 'member'), now() - $5::interval)`,
    [id, witness.personalOrg, witness.id, email, ago],
  );
  return id;
};
/** The address each record of `ids` names, in their order. */
const namedBy = async (db: Client, ids: string[]): Promise<Array<string | null>> => {
  const { rows } = await db.query<{ id: string; email: string | null }>(
    `SELECT id::text, payload ->> 'email' AS email FROM domain_events WHERE id = ANY($1::uuid[])`,
    [ids],
  );
  return ids.map((id) => {
    const row = rows.find((r) => r.id === id);
    return row ? row.email : 'missing';
  });
};
/** Whether the account `id`'s deletion has written its placeholder address, as a finish there does last. */
const placeholderOf = async (db: Client, id: string): Promise<boolean> =>
  (
    await db.query<{ placeholder: boolean }>(
      `SELECT u.email = ${placeholderEmailSql('u')} AS placeholder FROM users u WHERE u.id = $1`,
      [id],
    )
  ).rows[0]?.placeholder ?? false;

/** An address an account left here, the account deleted on the last release before 062, which cannot see the leaving, and the instance come back (child processes, password sign-in, a mail catcher). */
describe(`an address left here, its account deleted on ${BEFORE_062.tag}, and back (e2e)`, () => {
  const rollback = rollbackSuite(BEFORE_062.sha, () => undefined);

  it('finishes again, once it comes back, a deletion finished there, deleting its record of the address and taking that address out of none of the records, as that release’s mark had replaced it', async () => {
    const db = rollback.db();
    const witness = await insertAccount(db, 'held-rollback-witness', SECRET);
    const ana = await insertAccount(db, 'held-rollback-ana', SECRET);
    const bob = await insertAccount(db, 'held-rollback-bob', SECRET);
    const address = ana.email;
    const anaNow = `now-${ana.email}`;
    let service = await rollback.boot('this', MAILED(catcher.port));
    base = service.base;
    const anas = await revokedIn(address, witness.session);
    await changeTo(ana, anaNow);
    await db.query(`UPDATE users SET email = $2 WHERE id = $1`, [bob.id, address]);
    const bobs = await revokedIn(address, witness.session);
    await service.crash();

    expect(await rollback.migrate('earlier')).toContain('schema is up to date');
    const marked = await markedOn(rollback, 'earlier', ana, anaNow);
    service = await rollback.boot('earlier', MAILED(catcher.port));
    expect(await marked.deleted).toMatchObject({ code: 0, out: expect.stringContaining('is deleted') });
    expect(await namedIn(db, [anas, bobs])).toEqual([address, address, address, address]);
    expect(await columnsHolding(db, address)).toContain('held_addresses.email');
    await service.crash();
    // That release keeps the change's code and the sessions, own rows here; without them only the leaving leaves the deletion unfinished.
    await db.query(
      `WITH codes AS (DELETE FROM email_challenges WHERE user_id = $1) DELETE FROM auth_sessions WHERE user_id = $1`,
      [ana.id],
    );
    const others = OWN_ROWS.filter((row) => row.table !== 'held_addresses').map((row) => row.held('u'));
    expect(
      (
        await db.query(
          `SELECT u.email = ${placeholderEmailSql('u')} AS placeholder, ${others.join(' OR ')} AS held
             FROM users u WHERE u.id = $1`,
          [ana.id],
        )
      ).rows,
    ).toEqual([{ placeholder: true, held: false }]);

    await rollback.migrate('this');
    service = await rollback.boot('this', MAILED(catcher.port));
    await rollback.eventually(
      async () => deletionFinished(sqlOverClient(db), ana.id),
      (done) => done,
      'the deletion finished again here',
    );
    expect(await namedIn(db, [anas, bobs])).toEqual([address, address, address, address]);
    expect((await db.query(`SELECT 1 FROM held_addresses WHERE user_id = $1`, [ana.id])).rows).toEqual([]);
    await service.crash();
  }, 300_000);

  it('finishes a deletion marked there, whose address another account made since confirmed before coming back, taking the address out of every record made before that account and none of its own', async () => {
    const db = rollback.db();
    const witness = await insertAccount(db, 'legacy-next-witness', SECRET);
    const tee = await insertAccount(db, 'legacy-next-tee', SECRET);
    const address = tee.email;
    let service = await rollback.boot('this', MAILED(catcher.port));
    base = service.base;
    const tees = await revokedIn(address, witness.session);
    await service.crash();

    expect(await rollback.migrate('earlier')).toContain('schema is up to date');
    const marked = await markedOn(rollback, 'earlier', tee, address);
    expect((await db.query(`SELECT email_held_at_mark FROM users WHERE id = $1`, [tee.id])).rows).toEqual([
      { email_held_at_mark: null },
    ]);
    const nora = await insertAccount(db, 'legacy-next-nora', SECRET);
    await db.query(`UPDATE users SET email = $2 WHERE id = $1`, [nora.id, address]);
    await recordedBy(db, witness, address);

    await rollback.migrate('this');
    service = await rollback.boot('this', MAILED(catcher.port));
    await rollback.eventually(
      async () => deletionFinished(sqlOverClient(db), tee.id),
      (done) => done,
      'the deletion finished here',
    );
    expect(await marked.deleted).toMatchObject({ code: 0, out: expect.stringContaining('is deleted') });
    expect(await namedIn(db, [tees])).toEqual([null, null]);
    expect(await namedIn(db, [witness.personalOrg])).toEqual([address]);
    await service.crash();
  }, 300_000);

  it.each([
    ['while that one holds it unconfirmed', false],
    ['once that one has changed its own address here since', true],
  ])(
    'finishes a deletion marked there, of an account that left here an address that release’s --move had taken from another, taking it out of none of the records naming it %s',
    async (_, movesOn) => {
      const db = rollback.db();
      const witness = await insertAccount(db, 'moved-off-witness', SECRET);
      const gus = await insertAccount(db, 'moved-off-gus', SECRET);
      const ivy = await insertAccount(db, 'moved-off-ivy', SECRET);
      const hal = await insertAccount(db, 'moved-off-hal', SECRET);
      const address = gus.email;
      const sso = {
        OIDC_ISSUER: 'https://idp.moved-off.e2e',
        subject: `sub-${randomBytes(4).toString('hex')}`,
      };
      await db.query(
        `WITH linked AS (INSERT INTO user_identities (id, user_id, issuer, subject, email_at_link, created_at)
                         VALUES (gen_random_uuid(), $1, $2, $3, $4, now()))
         UPDATE users SET hashed_password = NULL WHERE id = $1`,
        [gus.id, sso.OIDC_ISSUER, sso.subject, address],
      );
      let service = await rollback.boot('this', MAILED(catcher.port));
      base = service.base;
      const guss = await revokedIn(address, witness.session);
      await service.crash();

      expect(await rollback.migrate('earlier')).toContain('schema is up to date');
      expect(
        await rollback.cli('earlier', 'link-sso.cli.ts', [ivy.email, sso.subject, '--move'], {
          env: { OIDC_ISSUER: sso.OIDC_ISSUER },
        }),
      ).toMatchObject({ code: 0, out: expect.stringContaining('gives up its address') });
      expect(
        (await db.query(`SELECT email, email_verified FROM users WHERE id = $1`, [gus.id])).rows,
      ).toEqual([{ email: address, email_verified: false }]);

      await rollback.migrate('this');
      service = await rollback.boot('this', MAILED(catcher.port));
      base = service.base;
      await changeTo(hal, address);
      const hals = await revokedIn(address, witness.session);
      await changeTo(hal, `now-${hal.email}`);
      if (movesOn) await changeTo(gus, `now-${gus.email}`);
      await service.crash();

      expect(await rollback.migrate('earlier')).toContain('schema is up to date');
      const marked = await markedOn(rollback, 'earlier', hal, `now-${hal.email}`);
      await rollback.migrate('this');
      service = await rollback.boot('this', MAILED(catcher.port));
      await rollback.eventually(
        async () => deletionFinished(sqlOverClient(db), hal.id),
        (done) => done,
        'the deletion finished here',
      );
      expect(await marked.deleted).toMatchObject({ code: 0, out: expect.stringContaining('is deleted') });
      expect(await namedIn(db, [guss, hals])).toEqual([address, address, address, address]);
      expect(
        (
          await db.query(`SELECT deleted_at, email = $2 AS stayed FROM users WHERE id = $1`, [
            gus.id,
            address,
          ])
        ).rows,
      ).toEqual([{ deleted_at: null, stayed: !movesOn }]);
      await service.crash();
    },
    300_000,
  );

  it('gives that release no address of an account that gave its mailbox up at the start to take out, so its deletion, begun here and finished there, leaves the records the keeper made in the old spelling since it took the address', async () => {
    const db = rollback.db();
    const witness = await insertAccount(db, 'yield-there-witness', SECRET);
    const yan = await insertAccount(db, 'yield-there-yan', SECRET);
    const kim = await insertAccount(db, 'yield-there-kim', SECRET);
    const box = `box-${randomBytes(4).toString('hex')}`;
    const [ascii, unicode] = [`${box}@xn--bcher-kva.example`, `${box}@bücher.example`];
    const madeAt = (account: Account, email: string, ago: string) =>
      db.query(`UPDATE users SET email = $2, created_at = now() - $3::interval WHERE id = $1`, [
        account.id,
        email,
        ago,
      ]);
    await madeAt(yan, ascii, '2 hours');
    await madeAt(kim, unicode, '1 hour');
    const records = [
      await recordedBy(db, witness, ascii, '90 minutes'),
      await recordedBy(db, witness, ascii, '30 minutes'),
      await recordedBy(db, witness, unicode, '20 minutes'),
    ];
    const service = await rollback.boot('this', MAILED(catcher.port));
    await service.crash();
    expect((await db.query(`SELECT email, email_verified FROM users WHERE id = $1`, [yan.id])).rows).toEqual([
      { email: unicode, email_verified: false },
    ]);
    const marked = await markedOn(rollback, 'this', yan, unicode, yan.id);

    expect(await rollback.migrate('earlier')).toContain('schema is up to date');
    const there = await rollback.boot('earlier', MAILED(catcher.port));
    await rollback.eventually(
      () => placeholderOf(db, yan.id),
      (done) => done,
      'that release finishing it',
    );
    expect(await namedBy(db, records)).toEqual([ascii, ascii, null]);
    await there.crash();

    await rollback.migrate('this');
    const back = await rollback.boot('this', MAILED(catcher.port));
    expect(await marked.deleted).toMatchObject({ code: 0, out: expect.stringContaining('is deleted') });
    expect(await namedBy(db, records)).toEqual([ascii, ascii, null]);
    expect(
      (await db.query(`SELECT email, email_verified, deleted_at FROM users WHERE id = $1`, [kim.id])).rows,
    ).toEqual([{ email: unicode, email_verified: true, deleted_at: null }]);
    await back.crash();
  }, 300_000);
});

/** Leavings that release kept no record of, by its single sign-on, around an address an account left here and was then deleted there (child processes, a loopback provider, a mail catcher). */
describe(`an address left here, moved off unseen on ${BEFORE_062.tag}, its account deleted there, and back (e2e)`, () => {
  const rollback = rollbackSuite(BEFORE_062.sha, () => undefined);
  const directory = new GoogleFake();

  beforeAll(async () => {
    await directory.start();
  });

  afterAll(async () => {
    await directory.stop();
  });

  const thereEnv = (): Record<string, string> => ({
    ...MAILED(catcher.port),
    FRONTEND_URL,
    OIDC_ISSUER: directory.issuer,
    OIDC_CLIENT_ID: directory.clientId,
    OIDC_CLIENT_SECRET: directory.clientSecret,
  });
  /** Links `account` to the provider, which confirms it at `moved-` its address, and drops its password, so that release's single sign-on moves it there. */
  const followsProvider = async (db: Client, account: Account): Promise<void> => {
    const { sub } = directory.add(account.id, { email: `moved-${account.email}` });
    await db.query(
      `WITH linked AS (INSERT INTO user_identities (id, user_id, issuer, subject, email_at_link, created_at)
                       VALUES (gen_random_uuid(), $1, $2, $3, $4, now()))
       UPDATE users SET hashed_password = NULL WHERE id = $1`,
      [account.id, directory.issuer, sub, account.email],
    );
  };
  /** A single sign-on of `account` there, which moves it off its address with no record but an event naming none. */
  const signsOnThere = async (account: Account): Promise<void> => {
    const { binding, bindingHash } = newBinding();
    const started = await call('/api/auth/oidc/start', { binding_hash: bindingHash });
    expect(started.status).toBe(200);
    const answer = await directory.authorize(started.body.authorize_url as string, account.id);
    const done = await call('/api/auth/oidc/complete', {
      code: answer.get('code'),
      state: answer.get('state'),
      iss: answer.get('iss'),
      binding,
    });
    expect([done.status, (done.body.user as { email?: string } | undefined)?.email]).toEqual([
      200,
      `moved-${account.email}`,
    ]);
  };

  it('finishes deletions marked there, of accounts that left an address here, taking it out of none of the records of a live account that held it before or after them and left it there unseen, those made since it left included, whether that release finished the deletion or not', async () => {
    const db = rollback.db();
    const person = (who: string): Promise<Account> => insertAccount(db, `unseen-${who}`, SECRET);
    const witness = await person('witness');
    const [ana, bob, cy, eve, dan, fay] = [
      await person('ana'),
      await person('bob'),
      await person('cy'),
      await person('eve'),
      await person('dan'),
      await person('fay'),
    ];
    const [x1, x2, x3] = [ana.email, eve.email, dan.email];
    const now = (account: Account): string => `now-${account.email}`;
    let service = await rollback.boot('this', MAILED(catcher.port));
    base = service.base;
    const eves = await revokedIn(x2, witness.session);
    await service.crash();
    await followsProvider(db, eve);

    expect(await rollback.migrate('earlier')).toContain('schema is up to date');
    service = await rollback.boot('earlier', thereEnv());
    base = service.base;
    await signsOnThere(eve);
    await service.crash();

    await rollback.migrate('this');
    service = await rollback.boot('this', MAILED(catcher.port));
    base = service.base;
    await changeTo(ana, now(ana));
    await changeTo(dan, now(dan));
    await changeTo(bob, x1);
    const bobs = await revokedIn(x1, witness.session);
    await changeTo(fay, x3);
    const fays = await revokedIn(x3, witness.session);
    await changeTo(cy, x2);
    await changeTo(cy, now(cy));
    await service.crash();
    await followsProvider(db, bob);
    await followsProvider(db, fay);

    expect(await rollback.migrate('earlier')).toContain('schema is up to date');
    const danMarked = await markedOn(rollback, 'earlier', dan, now(dan));
    service = await rollback.boot('earlier', thereEnv());
    base = service.base;
    expect(await danMarked.deleted).toMatchObject({ code: 0, out: expect.stringContaining('is deleted') });
    await signsOnThere(bob);
    await signsOnThere(fay);
    await service.crash();
    await recordedBy(db, witness, x1);
    const marked = [
      await markedOn(rollback, 'earlier', ana, now(ana)),
      await markedOn(rollback, 'earlier', cy, now(cy)),
    ];

    await rollback.migrate('this');
    service = await rollback.boot('this', MAILED(catcher.port));
    for (const account of [ana, cy, dan]) {
      await rollback.eventually(
        async () => deletionFinished(sqlOverClient(db), account.id),
        (done) => done,
        'the deletions finished here',
      );
    }
    for (const { deleted } of marked)
      expect(await deleted).toMatchObject({ code: 0, out: expect.stringContaining('is deleted') });
    expect(await namedIn(db, [bobs, eves, fays, witness.personalOrg])).toEqual([x1, x1, x2, x2, x3, x3, x1]);
    expect(
      (
        await db.query(
          `SELECT count(*)::int AS live FROM users WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL`,
          [[bob.id, eve.id, fay.id]],
        )
      ).rows,
    ).toEqual([{ live: 3 }]);
    expect(
      (
        await db.query(`SELECT 1 FROM held_addresses WHERE user_id = ANY($1::uuid[])`, [
          [ana.id, cy.id, dan.id],
        ])
      ).rows,
    ).toEqual([]);
    await service.crash();
  }, 300_000);

  it('finishes again, once it comes back, a deletion begun here and finished there, taking out nothing more: a live account that held the address before and left it there unseen keeps its record in another spelling', async () => {
    const db = rollback.db();
    const witness = await insertAccount(db, 'refinish-witness', SECRET);
    const bob = await insertAccount(db, 'refinish-bob', SECRET);
    const ana = await insertAccount(db, 'refinish-ana', SECRET);
    const box = `box-${randomBytes(4).toString('hex')}`;
    const [ascii, unicode] = [`${box}@xn--bcher-kva.example`, `${box}@bücher.example`];
    const anaNow = `now-${ana.email}`;
    await db.query(`UPDATE users SET email = $2 WHERE id = $1`, [bob.id, ascii]);
    const bobs = await recordedBy(db, witness, ascii);
    await followsProvider(db, bob);

    expect(await rollback.migrate('earlier')).toContain('schema is up to date');
    let service = await rollback.boot('earlier', thereEnv());
    base = service.base;
    await signsOnThere(bob);
    await service.crash();

    await db.query(`UPDATE users SET email = $2, created_at = now() WHERE id = $1`, [ana.id, unicode]);
    await rollback.migrate('this');
    service = await rollback.boot('this', MAILED(catcher.port));
    base = service.base;
    const anas = await revokedIn(unicode, witness.session);
    await changeTo(ana, anaNow);
    await service.crash();
    const marked = await markedOn(rollback, 'this', ana, anaNow);

    expect(await rollback.migrate('earlier')).toContain('schema is up to date');
    service = await rollback.boot('earlier', MAILED(catcher.port));
    await rollback.eventually(
      () => placeholderOf(db, ana.id),
      (done) => done,
      'that release finishing it',
    );
    expect([await namedBy(db, [bobs]), await namedIn(db, [anas])]).toEqual([[ascii], [null, null]]);
    await service.crash();

    await rollback.migrate('this');
    service = await rollback.boot('this', MAILED(catcher.port));
    expect(await marked.deleted).toMatchObject({ code: 0, out: expect.stringContaining('is deleted') });
    expect([await namedBy(db, [bobs]), await namedIn(db, [anas])]).toEqual([[ascii], [null, null]]);
    expect((await db.query(`SELECT 1 FROM held_addresses WHERE user_id = $1`, [ana.id])).rows).toEqual([]);
    expect((await db.query(`SELECT deleted_at FROM users WHERE id = $1`, [bob.id])).rows).toEqual([
      { deleted_at: null },
    ]);
    await service.crash();
  }, 300_000);
});
