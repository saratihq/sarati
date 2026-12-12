import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { type INestApplication, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Client } from 'pg';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { INVITES_MAILED_PER_ORG_PER_DAY } from '../src/orgs/orgs.controller';
import { MailRecipientRefused, MailUnavailable } from '../src/mail/mail-errors';
import { SmtpTransport, type SmtpConfig } from '../src/mail/smtp.transport';
import { insertAccount, type Account } from './support/accounts';
import { listenOnLoopback } from './support/listen';
import { pause } from './support/lock-probes';
import { startMailCatcher, type MailCatcher } from './support/mail-catcher';
import { bootService, THIS_SERVICE, type ServiceProcess } from './support/service-process';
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
  'CLERK_ISSUER',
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

/** Every line the service logs while `act` runs. */
async function linesLoggedDuring(act: () => Promise<void>): Promise<string> {
  const spies = (['log', 'warn', 'error'] as const).map((level) => jest.spyOn(Logger.prototype, level));
  try {
    await act();
    return spies.flatMap((spy) => spy.mock.calls.map((call) => String(call[0]))).join('\n');
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

/** A self-signed certificate for 127.0.0.1, and its directory. */
function loopbackCertificate(): { dir: string; key: string; cert: string; certPath: string } {
  const dir = mkdtempSync(join(tmpdir(), 'sarati-mail-tls-'));
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-days',
      '1',
      '-subj',
      '/CN=127.0.0.1',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
    ],
    { stdio: 'ignore' },
  );
  return { dir, key: readFileSync(keyPath, 'utf8'), cert: readFileSync(certPath, 'utf8'), certPath };
}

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

  async function orgOf(app: INestApplication, owner: Account, name: string): Promise<string> {
    const res = await request(app.getHttpServer())
      .post('/api/orgs')
      .set('Authorization', `Bearer ${owner.session}`)
      .send({ name })
      .expect(201);
    return res.body.id as string;
  }

  function invite(app: INestApplication, owner: Account, orgId: string, email: string): request.Test {
    return request(app.getHttpServer())
      .post(`/api/orgs/${orgId}/invites`)
      .set('Authorization', `Bearer ${owner.session}`)
      .send({ email, role: 'member' });
  }

  async function madeEarlier(orgId: string, count: number, hoursAgo: number): Promise<void> {
    await db.query(
      `INSERT INTO domain_events (id, org_id, type, subject_type, subject_id, payload, created_at)
       SELECT gen_random_uuid(), $1, 'org.member_invited', 'org_invite', gen_random_uuid()::text, '{}'::json,
              now() - make_interval(hours => $3)
         FROM generate_series(1, $2)`,
      [orgId, count, hoursAgo],
    );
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

    it('tells the client the instance sends mail', async () => {
      const res = await request(app.getHttpServer()).get('/api/auth/local/status').expect(200);
      expect(res.body.email_delivery).toBe(true);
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
      const joined = await request(app.getHttpServer())
        .post('/api/auth/local/register')
        .send({
          email: 'joiner@e2e.local',
          password: 'a-long-enough-password',
          name: 'Joiner',
          invite_token: token,
        })
        .expect(201);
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
      await madeEarlier(orgId, INVITES_MAILED_PER_ORG_PER_DAY - 1, 1);
      await madeEarlier(orgId, 5, 25);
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
        `Invite ${over?.body.id as string} was not emailed: organization ${orgId} has made ${INVITES_MAILED_PER_ORG_PER_DAY} invites in the last 24 hours`,
      );
      expect(catcher.messages.slice(before).flatMap((mail) => mail.to)).toEqual(['fiftieth@e2e.local']);
    });

    it('two invites made at once with room for one more email: the second waits for the first, counts it and is not emailed', async () => {
      const orgId = await orgOf(app, owner, 'Racing');
      await madeEarlier(orgId, INVITES_MAILED_PER_ORG_PER_DAY - 1, 1);
      const before = catcher.messages.length;
      const holder = new Client({ connectionString: databaseUrl });
      await holder.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('LOCK TABLE domain_events IN SHARE MODE');
        const both = ['racer-one@e2e.local', 'racer-two@e2e.local'].map(async (email) =>
          invite(app, owner, orgId, email),
        );
        for (let waited = 0; ; waited += 25) {
          const { rows } = await db.query<{ parked: number }>(
            `SELECT count(*)::int AS parked FROM pg_locks
              WHERE NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
                AND (locktype = 'advisory' OR (locktype = 'relation' AND relation = 'domain_events'::regclass))`,
          );
          if (rows[0]?.parked === 2) break;
          if (waited > 10_000) throw new Error('the two invites never both waited on a lock');
          await pause(25);
        }
        await holder.query('COMMIT');
        const answers = await Promise.all(both);
        expect(answers.map((res) => res.status)).toEqual([201, 201]);
        expect(answers.map((res) => res.body.emailed as boolean).sort()).toEqual([false, true]);
      } finally {
        await holder.end();
      }
      expect(catcher.messages.length - before).toBe(1);
      const { rows } = await db.query<{ made: number }>(
        `SELECT count(*)::int AS made FROM domain_events WHERE org_id = $1 AND type = 'org.member_invited'`,
        [orgId],
      );
      expect(rows[0]?.made).toBe(INVITES_MAILED_PER_ORG_PER_DAY + 1);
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

    it.each([
      [
        'throttled-pat@e2e.local',
        'MailThrottled: Email could not be sent yet: Resend answered 429 rate_limit_exceeded',
      ],
      [
        'invalid-pat@e2e.local',
        'MailUnavailable: Email could not be sent: Resend answered 422 validation_error',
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
        await expect(transport.deliver(MESSAGE)).rejects.toBeInstanceOf(MailUnavailable);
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
      'emails an invite over %s, and logs no address',
      async (_case, port, implicit) => {
        const catcher = await startMailCatcher({ port, tls: { key: tls.key, cert: tls.cert, implicit } });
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
          expect(service.log()).toMatch(
            new RegExp(
              `Sending mail from e2e\\.local through 127\\.0\\.0\\.1:${catcher.port} \\((STARTTLS when offered|TLS)\\)`,
            ),
          );
          expect(service.log()).not.toMatch(/secure-pat|first@e2e/);
        } finally {
          await service?.crash();
          await catcher.close();
        }
      },
      120_000,
    );
  });
});
