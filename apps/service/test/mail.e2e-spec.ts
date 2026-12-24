import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { createServer as createTcpServer, type AddressInfo } from 'node:net';
import { inspect, promisify } from 'node:util';

import { type INestApplication, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Client } from 'pg';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { AccountDeletionService } from '../src/accounts/account-deletion.service';
import {
  INVITE_EMAILED_EVENT,
  INVITES_MAILED_PER_ORG_PER_DAY,
  INVITES_MAILED_PER_ROOT_PER_DAY,
} from '../src/orgs/invite-mail-budget';
import { MailError, MailRecipientRefused, MailThrottled, MailUnavailable } from '../src/mail/mail-errors';
import { SmtpTransport, type SmtpConfig } from '../src/mail/smtp.transport';
import { addMember, insertAccount, type Account } from './support/accounts';
import { listenOnLoopback } from './support/listen';
import { pause } from './support/lock-probes';
import { loopbackCertificate } from './support/loopback-tls';
import { startMailCatcher, type MailCatcher, type MailCatcherOptions } from './support/mail-catcher';
import { bootService, THIS_SERVICE, type ServiceProcess } from './support/service-process';
import { signUpConfirmed } from './support/sign-up';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const SECRET_KEY = 'an-e2e-secret-key-for-invite-mail-sessions';
const FRONTEND_URL = 'http://127.0.0.1:3999';
const SENDER = 'Acme Automation <no-reply@e2e.local>';
const LOGIN = { username: 'sarati', password: ' s3cret pass/word+ ' };
const BOOT_VARS = [
  'DATABASE_URL',
  'PGBOSS_ENABLED',
  'DBOS_ENABLED',
  'THROTTLE_LIMIT',
  'MOCK_AUTH',
  'LOCAL_AUTH_ENABLED',
  'SECRET_KEY',
  'FRONTEND_URL',
  'DRIFT_POLL_INTERVAL_SECONDS',
  'SMTP_HOST',
  'SMTP_PORT',
  'SMTP_USERNAME',
  'SMTP_PASSWORD',
  'RESEND_API_KEY',
  'RESEND_API_URL',
  'EMAIL_FROM',
];

function unsetBootVars(): void {
  for (const name of BOOT_VARS) delete process.env[name];
}

async function bootApp(databaseUrl: string, mail: Record<string, string>): Promise<INestApplication> {
  unsetBootVars();
  Object.assign(process.env, {
    DATABASE_URL: databaseUrl,
    PGBOSS_ENABLED: 'false',
    DBOS_ENABLED: 'false',
    THROTTLE_LIMIT: '10000',
    MOCK_AUTH: 'false',
    LOCAL_AUTH_ENABLED: 'true',
    SECRET_KEY,
    FRONTEND_URL,
    DRIFT_POLL_INTERVAL_SECONDS: '0',
    ...mail,
  });
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
  configureApp(app);
  await app.init();
  await listenOnLoopback(app);
  return app;
}

/** What `sarati-test-mail pat@e2e.local` prints, run as the operator runs it, with the service's mail settings in `env`. */
async function testMailCli(env: Record<string, string>): Promise<string> {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ['-r', 'ts-node/register/transpile-only', 'src/scripts/test-mail.cli.ts', 'pat@e2e.local'],
    {
      cwd: THIS_SERVICE,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: process.env.HOME ?? '',
        FRONTEND_URL,
        EMAIL_FROM: SENDER,
        ...env,
      },
    },
  );
  return stdout;
}

/** Every line the service logs while `act` runs, each with every value logged on it. */
async function linesLoggedDuring(act: () => Promise<void>): Promise<string> {
  const spies = (['log', 'warn', 'error'] as const).map((level) => jest.spyOn(Logger.prototype, level));
  const shown = (value: unknown): string => (typeof value === 'string' ? value : inspect(value));
  try {
    await act();
    return spies.flatMap((spy) => spy.mock.calls.map((call) => call.map(shown).join(' '))).join('\n');
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

/** A self-signed certificate for 127.0.0.1, and its directory. */
describe('invite mail (e2e)', () => {
  let databaseUrl = '';
  let db: Client;

  beforeAll(async () => {
    databaseUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: databaseUrl });
    await db.connect();
  });

  afterAll(async () => {
    await db.end();
    process.env.DATABASE_URL = ADMIN_URL;
  });

  type Member = Pick<Account, 'id' | 'email' | 'session'>;

  async function orgOf(app: INestApplication, owner: Member, name: string): Promise<string> {
    const res = await request(app.getHttpServer())
      .post('/api/orgs')
      .set('Authorization', `Bearer ${owner.session}`)
      .send({ name })
      .expect(201);
    return res.body.id as string;
  }

  function invite(
    app: INestApplication,
    owner: Member,
    orgId: string,
    email: string,
    role = 'member',
  ): request.Test {
    return request(app.getHttpServer())
      .post(`/api/orgs/${orgId}/invites`)
      .set('Authorization', `Bearer ${owner.session}`)
      .send({ email, role });
  }

  /** An account `inviter`'s invite into `orgId` signs up, confirming its address with the code `catcher` received, and whether that invite was emailed. */
  async function signedUp(
    app: INestApplication,
    catcher: MailCatcher,
    inviter: Member,
    orgId: string,
    label: string,
    role = 'member',
  ): Promise<Member & { emailed: boolean }> {
    const email = `${label}-${randomBytes(4).toString('hex')}@e2e.local`;
    const made = await invite(app, inviter, orgId, email, role).expect(201);
    const joined = await signUpConfirmed(app.getHttpServer(), catcher, {
      email,
      password: 'a-long-enough-password',
      invite_token: made.body.token as string,
    });
    const { token, user } = joined.body as { token: string; user: { id: string } };
    return { id: user.id, email, session: token, emailed: made.body.emailed as boolean };
  }

  async function emailedEarlier(
    to: { orgId?: string; root?: string },
    count: number,
    hoursAgo: number,
  ): Promise<void> {
    await db.query(
      `INSERT INTO domain_events (id, org_id, actor_user_id, type, subject_type, subject_id, payload, created_at)
       SELECT gen_random_uuid(), NULL, NULL, $1, 'org_invite', gen_random_uuid()::text,
              json_build_object('org_id', $2::text, 'admission_root', $3::text), now() - make_interval(hours => $5)
         FROM generate_series(1, $4)`,
      [INVITE_EMAILED_EVENT, to.orgId ?? null, to.root ?? null, count, hoursAgo],
    );
  }

  async function bothAtOnce(sends: Array<() => request.Test>): Promise<request.Response[]> {
    const holder = new Client({ connectionString: databaseUrl });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE domain_events IN SHARE MODE');
      const answers = sends.map(async (send) => send());
      for (let waited = 0; ; waited += 25) {
        const { rows } = await db.query<{ parked: number }>(
          `SELECT count(*)::int AS parked FROM pg_locks
            WHERE NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
              AND (locktype = 'advisory' OR (locktype = 'relation' AND relation = 'domain_events'::regclass))`,
        );
        if (rows[0]?.parked === sends.length) break;
        if (waited > 10_000) throw new Error('the invites never all waited on a lock');
        await pause(25);
      }
      await holder.query('COMMIT');
      return await Promise.all(answers);
    } finally {
      await holder.end();
    }
  }

  describe('through SMTP', () => {
    let app: INestApplication;
    let catcher: MailCatcher;
    let owner: Account;

    beforeAll(async () => {
      catcher = await startMailCatcher({
        login: LOGIN,
        refuseRecipient: (address) => {
          if (address.startsWith('refused-')) {
            return { code: 550, message: `5.1.1 <${address}>: Recipient address rejected: User unknown` };
          }
          if (address.startsWith('busy-'))
            return { code: 451, message: `4.7.1 <${address}>: Try again later` };
          return null;
        },
      });
      app = await bootApp(databaseUrl, {
        SMTP_HOST: '127.0.0.1',
        SMTP_PORT: String(catcher.port),
        SMTP_USERNAME: LOGIN.username,
        SMTP_PASSWORD: LOGIN.password,
        EMAIL_FROM: SENDER,
      });
      owner = await insertAccount(db, 'mail-owner', SECRET_KEY);
    }, 30_000);

    afterAll(async () => {
      await app.close();
      await catcher.close();
      unsetBootVars();
    });

    it('tells the client the instance sends mail, so a forgotten password can be reset', async () => {
      const res = await request(app.getHttpServer()).get('/api/auth/local/status').expect(200);
      expect(res.body).toMatchObject({ email_delivery: true, password_reset: true });
    });

    it('emails an invite to its address, signed in to the mail server, and the invitee joins through its link', async () => {
      const orgId = await orgOf(app, owner, 'Acme & <Co>');
      const res = await invite(app, owner, orgId, 'Joiner@E2E.local').expect(201);
      expect(res.body.emailed).toBe(true);

      const mail = await catcher.next();
      expect(mail).toMatchObject({
        from: 'no-reply@e2e.local',
        to: ['joiner@e2e.local'],
        user: LOGIN.username,
      });
      expect(mail.ehlo).toBe('[127.0.0.1]');
      expect(mail.headers.get('from')).toMatch(/^"?Acme Automation"? <no-reply@e2e\.local>$/);
      expect(mail.subject).toBe('Join Acme & <Co> on Sarati');
      expect(mail.html).toContain('Join Acme &amp; &lt;Co&gt; on Sarati');
      const token = new RegExp(`${FRONTEND_URL}/join/([0-9a-f]+)`).exec(mail.text)?.[1];
      expect(token).toBe(res.body.token);
      expect(mail.html).toContain(`href="${FRONTEND_URL}/join/${token}"`);

      const preview = await request(app.getHttpServer()).get(`/api/orgs/invites/${token}`).expect(200);
      expect(preview.body).toMatchObject({ org_id: orgId, org_name: 'Acme & <Co>', role: 'member' });
      const joined = await signUpConfirmed(app.getHttpServer(), catcher, {
        email: 'joiner@e2e.local',
        password: 'a-long-enough-password',
        name: 'Joiner',
        invite_token: token!,
      });
      const orgs = await request(app.getHttpServer())
        .get('/api/orgs')
        .set('Authorization', `Bearer ${joined.body.token as string}`)
        .expect(200);
      expect(orgs.body.orgs).toContainEqual(expect.objectContaining({ id: orgId, role: 'member' }));
    });

    it('makes an invite the mail server refuses, answering emailed:false and logging it by id, never by address', async () => {
      const orgId = await orgOf(app, owner, 'Refusing');
      let id = '';
      const lines = await linesLoggedDuring(async () => {
        const res = await invite(app, owner, orgId, 'refused-pat@e2e.local').expect(201);
        expect(res.body).toMatchObject({ emailed: false, email: 'refused-pat@e2e.local' });
        id = res.body.id as string;
      });
      expect(lines).toContain(
        `Could not email invite ${id}: MailRecipientRefused: Email could not be sent: the mail server refused the recipient (550 5.1.1)`,
      );
      expect(lines).not.toMatch(/refused-pat|Recipient address rejected|RCPT/i);
      const pending = await request(app.getHttpServer())
        .get(`/api/orgs/${orgId}/invites`)
        .set('Authorization', `Bearer ${owner.session}`)
        .expect(200);
      expect(pending.body.invites).toEqual([expect.objectContaining({ id, token: expect.any(String) })]);
    });

    it('answers emailed:false when the mail server asks to be tried later, logging it as throttled', async () => {
      const orgId = await orgOf(app, owner, 'Throttled');
      let id = '';
      const lines = await linesLoggedDuring(async () => {
        const res = await invite(app, owner, orgId, 'busy-pat@e2e.local').expect(201);
        expect(res.body.emailed).toBe(false);
        id = res.body.id as string;
      });
      expect(lines).toContain(
        `Could not email invite ${id}: MailThrottled: Email could not be sent yet: the mail server answered 451 4.7.1`,
      );
      expect(lines).not.toMatch(/busy-pat/);
    });

    it(`emails ${INVITES_MAILED_PER_ORG_PER_DAY} of an org's invites a day, counting revoked ones, and still makes the rest`, async () => {
      const orgId = await orgOf(app, owner, 'Capped');
      await emailedEarlier({ orgId }, INVITES_MAILED_PER_ORG_PER_DAY - 1, 1);
      await emailedEarlier({ orgId }, 5, 25);
      const before = catcher.messages.length;

      const last = await invite(app, owner, orgId, 'fiftieth@e2e.local').expect(201);
      expect(last.body.emailed).toBe(true);
      await request(app.getHttpServer())
        .delete(`/api/orgs/${orgId}/invites/${last.body.id as string}`)
        .set('Authorization', `Bearer ${owner.session}`)
        .expect(200);

      let over: request.Response | undefined;
      const lines = await linesLoggedDuring(async () => {
        over = await invite(app, owner, orgId, 'fifty-first@e2e.local').expect(201);
      });
      expect(over?.body).toMatchObject({ emailed: false, token: expect.any(String) });
      expect(lines).toContain(
        `Invite ${over?.body.id as string} was not emailed: organization ${orgId} has had ${INVITES_MAILED_PER_ORG_PER_DAY} invites emailed in the last 24 hours`,
      );
      expect(catcher.messages.slice(before).flatMap((mail) => mail.to)).toEqual(['fiftieth@e2e.local']);
    });

    it('two invites made at once with room for one more email: the second waits for the first, counts it and is not emailed', async () => {
      const orgId = await orgOf(app, owner, 'Racing');
      const admin = await insertAccount(db, 'racing-admin', SECRET_KEY);
      await addMember(db, orgId, admin.id, 'admin');
      await emailedEarlier({ orgId }, INVITES_MAILED_PER_ORG_PER_DAY - 1, 1);
      const before = catcher.messages.length;
      const answers = await bothAtOnce([
        () => invite(app, owner, orgId, 'racer-one@e2e.local'),
        () => invite(app, admin, orgId, 'racer-two@e2e.local'),
      ]);
      expect(answers.map((res) => res.status)).toEqual([201, 201]);
      expect(answers.map((res) => res.body.emailed as boolean).sort()).toEqual([false, true]);
      expect(catcher.messages.length - before).toBe(1);
      const { rows } = await db.query<{ emailed: number }>(
        `SELECT count(*)::int AS emailed FROM domain_events WHERE type = $1 AND payload ->> 'org_id' = $2`,
        [INVITE_EMAILED_EVENT, orgId],
      );
      expect(rows[0]?.emailed).toBe(INVITES_MAILED_PER_ORG_PER_DAY);
    });

    it(`emails ${INVITES_MAILED_PER_ROOT_PER_DAY} of one account's invites a day across all its organizations, and still makes the rest`, async () => {
      const inviter = await insertAccount(db, 'org-hopper', SECRET_KEY);
      await emailedEarlier({ root: inviter.id }, INVITES_MAILED_PER_ROOT_PER_DAY - 1, 1);
      await emailedEarlier({ root: inviter.id }, 5, 25);
      const before = catcher.messages.length;

      const last = await invite(app, inviter, await orgOf(app, inviter, 'Hop one'), 'hop-one@e2e.local');
      expect([last.status, last.body.emailed]).toEqual([201, true]);
      const fresh = await orgOf(app, inviter, 'Hop two');
      let over: request.Response | undefined;
      const lines = await linesLoggedDuring(async () => {
        over = await invite(app, inviter, fresh, 'hop-two@e2e.local').expect(201);
      });
      expect(over?.body).toMatchObject({ emailed: false, token: expect.any(String) });
      expect(lines).toContain(
        `Invite ${over?.body.id as string} was not emailed: account ${inviter.id} and the accounts its invites signed up have had ${INVITES_MAILED_PER_ROOT_PER_DAY} invites emailed in the last 24 hours`,
      );
      expect(lines).not.toContain(inviter.email);
      expect(catcher.messages.slice(before).flatMap((mail) => mail.to)).toEqual(['hop-one@e2e.local']);
    });

    it("shares an account's daily emails with every account its invites signed up, however far down, an unemailed invite's sign-up code taking its place among them, so accounts signed up from unemailed invites email nothing more", async () => {
      const root = await insertAccount(db, 'chain-root', SECRET_KEY);
      await emailedEarlier({ root: root.id }, INVITES_MAILED_PER_ROOT_PER_DAY - 2, 1);
      await emailedEarlier({ root: root.id }, 1, 23);
      const before = catcher.messages.length;

      const first = await signedUp(app, catcher, root, await orgOf(app, root, 'Chain'), 'chain-one');
      expect(first.emailed).toBe(true);
      const email = `chain-two-${randomBytes(4).toString('hex')}@e2e.local`;
      const unemailed = await invite(app, first, await orgOf(app, first, 'Chain two'), email).expect(201);
      expect(unemailed.body.emailed).toBe(false);
      const signUp = {
        email,
        password: 'a-long-enough-password',
        invite_token: unemailed.body.token as string,
      };
      await db.query(
        `UPDATE domain_events SET created_at = now() - interval '25 hours'
          WHERE type = $1 AND payload ->> 'admission_root' = $2 AND created_at < now() - interval '22 hours'`,
        [INVITE_EMAILED_EVENT, root.id],
      );
      const joined = await signUpConfirmed(app.getHttpServer(), catcher, signUp);
      const second: Member = {
        id: joined.body.user.id as string,
        email,
        session: joined.body.token as string,
      };
      let over: request.Response | undefined;
      const lines = await linesLoggedDuring(async () => {
        over = await invite(app, second, await orgOf(app, second, 'Chain three'), 'chain-end@e2e.local');
      });
      expect([over?.status, over?.body.emailed]).toEqual([201, false]);
      expect(lines).toContain(
        `Invite ${over?.body.id as string} was not emailed: account ${root.id} and the accounts its invites signed up have had ${INVITES_MAILED_PER_ROOT_PER_DAY} invites emailed in the last 24 hours`,
      );
      const invites = catcher.messages.slice(before).filter((mail) => mail.subject.startsWith('Join '));
      expect(invites.flatMap((mail) => mail.to)).toEqual([first.email]);
    });

    it('still counts the emails of an account deleted since, for the accounts its invites signed up', async () => {
      const root = await insertAccount(db, 'gone-root', SECRET_KEY);
      await emailedEarlier({ root: root.id }, INVITES_MAILED_PER_ROOT_PER_DAY - 2, 1);
      const heir = await signedUp(app, catcher, root, await orgOf(app, root, 'Handed on'), 'heir', 'owner');
      const alone = await orgOf(app, root, 'Alone');
      expect((await invite(app, root, alone, 'alone-pat@e2e.local').expect(201)).body.emailed).toBe(true);
      expect(heir.emailed).toBe(true);

      await request(app.getHttpServer())
        .post('/api/account/deletion')
        .set('Authorization', `Bearer ${root.session}`)
        .send({ confirm_email: root.email })
        .expect(202);
      expect(await app.get(AccountDeletionService).finish(root.id)).toBe(true);
      const { rows } = await db.query(`SELECT 1 FROM organizations WHERE id = $1`, [alone]);
      expect(rows).toEqual([]);

      const over = await invite(app, heir, await orgOf(app, heir, 'After'), 'after-pat@e2e.local').expect(
        201,
      );
      expect(over.body).toMatchObject({ emailed: false, token: expect.any(String) });
    });

    it('an account and one its invite signed up, inviting at once in two organizations with room for one more email: the second waits for the first, counts it and is not emailed', async () => {
      const root = await insertAccount(db, 'racing-root', SECRET_KEY);
      const joiner = await signedUp(app, catcher, root, await orgOf(app, root, 'Race home'), 'racing-joiner');
      await emailedEarlier({ root: root.id }, INVITES_MAILED_PER_ROOT_PER_DAY - 2, 1);
      const orgs = [await orgOf(app, root, 'Race one'), await orgOf(app, joiner, 'Race two')];
      const before = catcher.messages.length;
      const answers = await bothAtOnce([
        () => invite(app, root, orgs[0] as string, 'root-racer@e2e.local'),
        () => invite(app, joiner, orgs[1] as string, 'joiner-racer@e2e.local'),
      ]);
      expect(answers.map((res) => res.status)).toEqual([201, 201]);
      expect(answers.map((res) => res.body.emailed as boolean).sort()).toEqual([false, true]);
      expect(catcher.messages.length - before).toBe(1);
    });
  });

  describe('through Resend', () => {
    interface Posted {
      method: string;
      url: string;
      headers: IncomingHttpHeaders;
      body: Record<string, unknown>;
    }
    let app: INestApplication;
    let fake: Server;
    let owner: Account;
    const posted: Posted[] = [];

    beforeAll(async () => {
      fake = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
          posted.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });
          const to = String((body.to as string[])[0]);
          const answer = (status: number, json: unknown, headers: Record<string, string> = {}): void => {
            res
              .writeHead(status, { 'content-type': 'application/json', ...headers })
              .end(JSON.stringify(json));
          };
          if (to.startsWith('throttled-')) {
            answer(
              429,
              { name: 'rate_limit_exceeded', message: `Too many requests for ${to}` },
              { 'retry-after': '7' },
            );
          } else if (to.startsWith('invalid-')) {
            answer(422, { name: 'validation_error', message: `Invalid \`to\` field: ${to}` });
          } else {
            answer(200, { id: `resend-${posted.length}` });
          }
        });
      });
      await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve));
      app = await bootApp(databaseUrl, {
        RESEND_API_KEY: 're_e2e_fake_key',
        RESEND_API_URL: `http://127.0.0.1:${(fake.address() as AddressInfo).port}`,
        EMAIL_FROM: SENDER,
      });
      owner = await insertAccount(db, 'resend-owner', SECRET_KEY);
    }, 30_000);

    afterAll(async () => {
      await app.close();
      await new Promise((resolve) => fake.close(resolve));
      unsetBootVars();
    });

    it('posts the invite to Resend with its key, an idempotency key naming the invite, and the message', async () => {
      const orgId = await orgOf(app, owner, 'Resent');
      const res = await invite(app, owner, orgId, 'pat@e2e.local').expect(201);
      expect(res.body.emailed).toBe(true);

      const sent = posted.at(-1);
      expect(sent).toMatchObject({ method: 'POST', url: '/emails' });
      expect(sent?.headers).toMatchObject({
        authorization: 'Bearer re_e2e_fake_key',
        'content-type': 'application/json',
        'idempotency-key': `invite:${res.body.id as string}`,
        'user-agent': 'Sarati',
      });
      expect(sent?.body).toEqual({
        from: '"Acme Automation" <no-reply@e2e.local>',
        to: ['pat@e2e.local'],
        subject: 'Join Resent on Sarati',
        text: expect.stringContaining(`${FRONTEND_URL}/join/${res.body.token as string}`),
        html: expect.stringContaining(`href="${FRONTEND_URL}/join/${res.body.token as string}"`),
      });
    });

    it("sarati-test-mail prints Resend's id for the message", async () => {
      const printed = await testMailCli({
        RESEND_API_KEY: 're_e2e_fake_key',
        RESEND_API_URL: `http://127.0.0.1:${(fake.address() as AddressInfo).port}`,
      });
      expect(posted.at(-1)?.body.to).toEqual(['pat@e2e.local']);
      expect(printed).toBe(`Sent the test message: Resend id resend-${posted.length}.\n`);
    });

    it.each([
      [
        'throttled-pat@e2e.local',
        'MailThrottled: Email could not be sent yet: Resend answered 429 rate_limit_exceeded',
      ],
      [
        'invalid-pat@e2e.local',
        'MailRecipientRefused: Email could not be sent: Resend answered 422 validation_error',
      ],
    ])(
      'answers emailed:false when Resend refuses %s, logging its status and name, never the address',
      async (email, logged) => {
        const orgId = await orgOf(app, owner, `Refused ${email.split('-')[0]}`);
        let id = '';
        const lines = await linesLoggedDuring(async () => {
          const res = await invite(app, owner, orgId, email).expect(201);
          expect(res.body.emailed).toBe(false);
          id = res.body.id as string;
        });
        expect(lines).toContain(`Could not email invite ${id}: ${logged}`);
        expect(lines).not.toContain(email);
      },
    );
  });

  describe('with no transport', () => {
    let app: INestApplication;
    let owner: Account;

    beforeAll(async () => {
      app = await bootApp(databaseUrl, {});
      owner = await insertAccount(db, 'unmailed-owner', SECRET_KEY);
    }, 30_000);

    afterAll(async () => {
      await app.close();
      unsetBootVars();
    });

    it('tells the client the instance sends no mail', async () => {
      const res = await request(app.getHttpServer()).get('/api/auth/local/status').expect(200);
      expect(res.body.email_delivery).toBe(false);
    });

    it('makes an invite past both daily caps with its link, warning of no cap since it emails nothing, and logs it by id alone', async () => {
      const orgId = await orgOf(app, owner, 'Unmailed');
      await emailedEarlier({ orgId, root: owner.id }, INVITES_MAILED_PER_ORG_PER_DAY, 1);
      let res: request.Response | undefined;
      const lines = await linesLoggedDuring(async () => {
        res = await invite(app, owner, orgId, 'unmailed-pat@e2e.local').expect(201);
      });
      expect(res?.body).toMatchObject({ emailed: false, token: expect.stringMatching(/^[0-9a-f]{48}$/) });
      expect(lines).toContain(
        `No email transport is configured, so invite ${res?.body.id as string} was not emailed`,
      );
      expect(lines).not.toMatch(/unmailed-pat|was not emailed:/);
      const { rows } = await db.query(`SELECT 1 FROM domain_events WHERE type = $1 AND subject_id = $2`, [
        INVITE_EMAILED_EVENT,
        res?.body.id,
      ]);
      expect(rows).toEqual([]);
    });
  });

  it('refuses to boot with a FRONTEND_URL that is not an http(s) URL, mail or none', async () => {
    const booted = bootApp(databaseUrl, { FRONTEND_URL: 'sarati.acme.test' });
    try {
      await expect(booted).rejects.toThrow('FRONTEND_URL must be the http(s) URL Sarati is reached at');
    } finally {
      await booted.then(
        (app) => app.close(),
        () => undefined,
      );
      unsetBootVars();
    }
  });

  describe('the SMTP transport on its own', () => {
    const MESSAGE = {
      purpose: 'test' as const,
      ref: 'ref-1',
      to: 'pat@e2e.local',
      subject: 'Probe',
      text: 'Probe',
      html: '<p>Probe</p>',
      idempotencyKey: 'test:ref-1',
    };
    const config = (port: number, over: Partial<SmtpConfig> = {}): SmtpConfig => ({
      kind: 'smtp',
      host: '127.0.0.1',
      port,
      tls: 'starttls-if-offered',
      auth: null,
      from: { name: 'Sarati', address: 'no-reply@e2e.local' },
      ...over,
    });
    let tls: ReturnType<typeof loopbackCertificate>;

    beforeAll(() => {
      tls = loopbackCertificate();
    });
    afterAll(() => rmSync(tls.dir, { recursive: true, force: true }));

    it('names SMTP_USERNAME and SMTP_PASSWORD and the reply codes when the server refuses them, sending and verifying', async () => {
      const catcher = await startMailCatcher({ login: LOGIN });
      try {
        const transport = new SmtpTransport(
          config(catcher.port, { auth: { username: LOGIN.username, password: 'wrong' } }),
          'localhost',
        );
        const refused =
          'Email could not be sent: the mail server refused SMTP_USERNAME and SMTP_PASSWORD (535 5.7.8)';
        for (const attempt of [transport.deliver(MESSAGE), transport.verify()]) {
          const failure = await attempt.catch((err: unknown) => err);
          expect(failure).toBeInstanceOf(MailUnavailable);
          expect((failure as Error).message).toBe(refused);
        }
        expect(catcher.messages).toEqual([]);
      } finally {
        await catcher.close();
      }
    });

    it('sends nothing to a server that does not offer STARTTLS when the port requires it', async () => {
      const catcher = await startMailCatcher();
      try {
        const transport = new SmtpTransport(config(catcher.port, { tls: 'starttls' }), 'localhost');
        for (const attempt of [transport.deliver(MESSAGE), transport.verify()]) {
          const failure = await attempt.catch((err: unknown) => err);
          expect(failure).toBeInstanceOf(MailUnavailable);
          expect((failure as Error).message).toMatch(
            /^Email could not be sent: the mail server did not accept STARTTLS, which this port requires \(5\d\d[^)]*\) — use port 465 or 2465 for TLS from the first byte, or a port it offers STARTTLS on$/,
          );
        }
        expect(catcher.messages).toEqual([]);
      } finally {
        await catcher.close();
      }
    });

    it.each([
      ['STARTTLS', false, 'starttls-if-offered'],
      ['TLS from the first byte', true, 'implicit'],
    ] as const)(
      'sends nothing over %s to a certificate this process does not trust',
      async (_case, implicit, mode) => {
        const catcher = await startMailCatcher({ tls: { key: tls.key, cert: tls.cert, implicit } });
        try {
          const transport = new SmtpTransport(config(catcher.port, { tls: mode }), 'localhost');
          await expect(transport.deliver(MESSAGE)).rejects.toThrow(/self[- ]signed certificate/i);
          expect(catcher.messages).toEqual([]);
        } finally {
          await catcher.close();
        }
      },
    );

    it("names the message by the server's acceptance, with the queue id it gives, and the Message-ID the message carries, as sarati-test-mail prints it", async () => {
      const catcher = await startMailCatcher({ queuedAs: 'Q1A2B3C4' });
      try {
        const accepted = `the mail server answered "250 2.0.0 Ok: queued as Q1A2B3C4"`;
        const trace = await new SmtpTransport(config(catcher.port), 'localhost').deliver(MESSAGE);
        expect(trace).toBe(`${accepted}, Message-ID ${(await catcher.next()).headers.get('message-id')}`);
        const printed = await testMailCli({ SMTP_HOST: '127.0.0.1', SMTP_PORT: String(catcher.port) });
        const caught = await catcher.next();
        expect(caught.to).toEqual(['pat@e2e.local']);
        expect(printed).toBe(
          `Sent the test message: ${accepted}, Message-ID ${caught.headers.get('message-id')}.\n`,
        );
      } finally {
        await catcher.close();
      }
    });

    it.each<
      [
        string,
        MailCatcherOptions,
        abstract new (...args: never[]) => MailError,
        string,
        MailError['concerns'],
      ]
    >([
      [
        'a recipient deferred for now',
        { refuseRecipient: (address) => ({ code: 450, message: `4.2.0 <${address}>: Greylisted` }) },
        MailThrottled,
        'Email could not be sent yet: the mail server answered 450 4.2.0',
        'message',
      ],
      [
        'a recipient whose mailbox is full',
        { refuseRecipient: (address) => ({ code: 452, message: `4.2.2 <${address}>: Mailbox full` }) },
        MailThrottled,
        'Email could not be sent yet: the mail server answered 452 4.2.2',
        'message',
      ],
      [
        'a recipient while the relay is over its peak',
        {
          refuseRecipient: () => ({
            code: 450,
            message: '4.2.1 Peak SMTP relay limit exceeded for customer',
          }),
        },
        MailThrottled,
        'Email could not be sent yet: the mail server answered 450 4.2.1',
        'unclear',
      ],
      [
        'the message itself',
        { refuseMessage: { code: 554, message: '5.7.1 Message rejected as spam' } },
        MailRecipientRefused,
        'Email could not be sent: the mail server refused the message (554 5.7.1)',
        'unclear',
      ],
      [
        'the message for now',
        { refuseMessage: { code: 451, message: '4.7.1 Try again later' } },
        MailThrottled,
        'Email could not be sent yet: the mail server answered 451 4.7.1',
        'unclear',
      ],
      [
        'a recipient unknown there',
        { refuseRecipient: () => ({ code: 550, message: '5.1.1 No such user' }) },
        MailRecipientRefused,
        'Email could not be sent: the mail server refused the recipient (550 5.1.1)',
        'message',
      ],
      [
        'to relay',
        { refuseRecipient: () => ({ code: 554, message: '5.7.1 Relay access denied' }) },
        MailRecipientRefused,
        'Email could not be sent: the mail server refused the recipient (554 5.7.1)',
        'unclear',
      ],
      [
        'a recipient, with no code that names it',
        { refuseRecipient: () => ({ code: 550, message: 'No such user' }) },
        MailRecipientRefused,
        'Email could not be sent: the mail server refused the recipient (550)',
        'unclear',
      ],
      [
        'the whole session at the recipient',
        { refuseRecipient: () => ({ code: 421, message: '4.3.2 Shutting down' }) },
        MailUnavailable,
        'Email could not be sent: the mail server answered 421 4.3.2',
        'everybody',
      ],
      [
        'the sender',
        { refuseSender: { code: 451, message: '4.3.0 Sender refused for now' } },
        MailUnavailable,
        'Email could not be sent: the mail server answered 451 4.3.0',
        'everybody',
      ],
    ])(
      'takes a refusal of %s as only that message’s, as every message’s or as either, by what was refused',
      async (_case, refusing, kind, message, concerns) => {
        const catcher = await startMailCatcher(refusing);
        try {
          const failure = await new SmtpTransport(config(catcher.port), 'localhost')
            .deliver(MESSAGE)
            .catch((err: unknown) => err);
          expect(failure).toBeInstanceOf(kind);
          expect((failure as Error).message).toBe(message);
          expect((failure as MailError).concerns).toBe(concerns);
          expect(catcher.messages).toEqual([]);
        } finally {
          await catcher.close();
        }
      },
    );

    it.each<[string, 'recipient' | 'message', string, MailError['concerns']]>([
      ['5.1.1 No such user', 'recipient', 'recipient', 'message'],
      ['5.1.10 The domain takes no mail', 'recipient', 'recipient', 'message'],
      ['5.2.1 Mailbox disabled', 'recipient', 'recipient', 'message'],
      ['5.1.1 No such user', 'message', 'recipient', 'message'],
      ['5.1.0 Sender address rejected', 'recipient', 'recipient', 'unclear'],
      ['5.1.8 Sender address rejected', 'recipient', 'recipient', 'unclear'],
      ['Sender verify failed', 'recipient', 'recipient', 'unclear'],
      ['5.4.5 Daily user sending limit exceeded', 'message', 'message', 'unclear'],
      ['5.2.252 SendAsDenied', 'message', 'message', 'unclear'],
      ['5.2.2 Submission quota exceeded', 'message', 'message', 'unclear'],
      ['5.2.3 Message too long', 'message', 'message', 'unclear'],
    ])('reads 550 %s to the %s as a refused %s, about: %s', async (answer, at, refused, concerns) => {
      const refusal = { code: 550, message: answer };
      const catcher = await startMailCatcher(
        at === 'recipient' ? { refuseRecipient: () => refusal } : { refuseMessage: refusal },
      );
      try {
        await expect(
          new SmtpTransport(config(catcher.port), 'localhost').deliver(MESSAGE),
        ).rejects.toMatchObject({ name: 'MailRecipientRefused', refused, concerns });
      } finally {
        await catcher.close();
      }
    });

    describe('says whether a failure surely sent nothing:', () => {
      const failure = async (port: number, over: Partial<SmtpConfig> = {}): Promise<MailError> => {
        const failed = await new SmtpTransport(config(port, over), 'localhost')
          .deliver(MESSAGE)
          .catch((err: unknown) => err);
        expect(failed).toBeInstanceOf(MailError);
        return failed as MailError;
      };

      it.each<[string, MailCatcherOptions, Partial<SmtpConfig>]>([
        ['a refused sign-in', { login: LOGIN }, { auth: { username: LOGIN.username, password: 'wrong' } }],
        ['a refused sender', { refuseSender: { code: 451, message: '4.3.0 Later' } }, {}],
        ['a refused recipient', { refuseRecipient: () => ({ code: 550, message: '5.1.1 Unknown' }) }, {}],
        ['a refused message', { refuseMessage: { code: 451, message: '4.7.1 Later' } }, {}],
      ])('yes for %s', async (_case, behaviour, over) => {
        const catcher = await startMailCatcher(behaviour);
        try {
          expect((await failure(catcher.port, over)).surelyUnsent).toBe(true);
          expect(catcher.messages).toEqual([]);
        } finally {
          await catcher.close();
        }
      });

      it('yes where nothing listens, and where a server hangs up before it lets anyone in', async () => {
        const hangsUp = createTcpServer((socket) => socket.destroy());
        await new Promise<void>((resolve) => hangsUp.listen(0, '127.0.0.1', resolve));
        const { port } = hangsUp.address() as AddressInfo;
        const everybodys = { surelyUnsent: true, concerns: 'everybody' };
        const hungUp = await failure(port).finally(() => new Promise((resolve) => hangsUp.close(resolve)));
        expect(hungUp).toMatchObject(everybodys);
        expect(await failure(port)).toMatchObject(everybodys);
      });

      it('yes where a server hangs before it lets anyone in, and no where it hangs after, which may be about this message alone', async () => {
        const hanging = async (answers: (line: string) => string | null, greeting = '') => {
          const server = createTcpServer((socket) => {
            socket.on('error', () => undefined).write(greeting);
            socket.on('data', (sent) => {
              for (const line of sent.toString().split('\r\n').filter(Boolean)) {
                const answer = answers(line);
                if (answer) socket.write(`${answer}\r\n`);
              }
            });
          });
          await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
          return failure((server.address() as AddressInfo).port).finally(() => server.close());
        };
        const until = (stop: RegExp) => (line: string) =>
          stop.test(line)
            ? null
            : /^(EHLO|MAIL|RCPT)/.test(line)
              ? '250 ok'
              : /^DATA/.test(line)
                ? '354 go'
                : null;
        const [greeting, recipient, message] = await Promise.all([
          hanging(() => null),
          hanging(until(/^RCPT/), '220 mail ESMTP\r\n'),
          hanging(until(/^\.$/), '220 mail ESMTP\r\n'),
        ]);
        expect(greeting).toMatchObject({ surelyUnsent: true, concerns: 'everybody' });
        expect(recipient).toMatchObject({ surelyUnsent: false, concerns: 'unclear' });
        expect(message).toMatchObject({ surelyUnsent: false, concerns: 'unclear' });
      }, 40_000);

      it('no where the server took the message and hung up without an answer', async () => {
        const catcher = await startMailCatcher({ losesAnswer: () => true });
        try {
          expect(await failure(catcher.port)).toMatchObject({ surelyUnsent: false, concerns: 'unclear' });
          expect(catcher.messages).toHaveLength(1);
        } finally {
          await catcher.close();
        }
      });
    });

    it('takes the recipient refusal as the recipient’s, quoting no address', async () => {
      const catcher = await startMailCatcher({
        refuseRecipient: (address) => ({ code: 550, message: `5.1.1 <${address}>: unknown` }),
      });
      try {
        const transport = new SmtpTransport(config(catcher.port), 'localhost');
        const failure = await transport.deliver(MESSAGE).catch((err: unknown) => err);
        expect(failure).toBeInstanceOf(MailRecipientRefused);
        expect((failure as Error).message).not.toContain('pat@e2e.local');
      } finally {
        await catcher.close();
      }
    });
  });

  describe('a production service over TLS, trusting the server through NODE_EXTRA_CA_CERTS', () => {
    let tls: ReturnType<typeof loopbackCertificate>;
    beforeAll(() => {
      tls = loopbackCertificate();
    });
    afterAll(() => rmSync(tls.dir, { recursive: true, force: true }));

    it.each([
      ['STARTTLS, which a server on this machine is upgraded with whenever it offers it', 0, false],
      ['TLS from the first byte, on port 2465', 2465, true],
    ] as const)(
      'emails an invite over %s, and logs no address, not even one the server refuses',
      async (_case, port, implicit) => {
        const catcher = await startMailCatcher({
          port,
          tls: { key: tls.key, cert: tls.cert, implicit },
          refuseRecipient: (address) =>
            address.startsWith('refused-')
              ? { code: 550, message: `5.1.1 <${address}>: Recipient address rejected: User unknown` }
              : null,
        });
        let service: ServiceProcess | undefined;
        try {
          service = await bootService({
            service: THIS_SERVICE,
            databaseUrl: await createE2eDatabase(ADMIN_URL),
            env: {
              ENVIRONMENT: 'production',
              MOCK_AUTH: 'false',
              LOCAL_AUTH_ENABLED: 'true',
              SECRET_KEY,
              FERNET_KEY: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
              DBOS_APP_VERSION: 'e2e-production',
              FRONTEND_URL,
              SMTP_HOST: '127.0.0.1',
              SMTP_PORT: String(catcher.port),
              EMAIL_FROM: SENDER,
              NODE_EXTRA_CA_CERTS: tls.certPath,
            },
          });
          const base = service.base;
          const post = (path: string, body: unknown, session?: string): Promise<Response> =>
            fetch(`${base}${path}`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                ...(session ? { authorization: `Bearer ${session}` } : {}),
              },
              body: JSON.stringify(body),
            });
          const first = await post('/api/auth/local/register', {
            email: 'first@e2e.local',
            password: 'a-long-enough-password',
            name: 'First',
          });
          const session = ((await first.json()) as { token: string }).token;
          const org = (await (await post('/api/orgs', { name: 'Secure' }, session)).json()) as { id: string };
          const res = await post(`/api/orgs/${org.id}/invites`, { email: 'secure-pat@e2e.local' }, session);
          expect(res.status).toBe(201);
          expect(((await res.json()) as { emailed: boolean }).emailed).toBe(true);

          const mail = await catcher.next();
          expect(mail).toMatchObject({ to: ['secure-pat@e2e.local'], secure: true });
          await service.logged(
            new RegExp(
              `Sending mail from e2e\\.local through 127\\.0\\.0\\.1:${catcher.port} \\((STARTTLS when offered|TLS)\\)`,
            ),
          );
          const refused = await post(
            `/api/orgs/${org.id}/invites`,
            { email: 'refused-pat@e2e.local' },
            session,
          );
          const answer = (await refused.json()) as { id: string; emailed: boolean };
          expect([refused.status, answer.emailed]).toEqual([201, false]);
          await service.logged(`Could not email invite ${answer.id}: MailRecipientRefused`);
          expect(service.log()).not.toMatch(/secure-pat|refused-pat|first@e2e|Recipient address rejected/);
        } finally {
          await service?.crash();
          await catcher.close();
        }
      },
      120_000,
    );
  });
});
