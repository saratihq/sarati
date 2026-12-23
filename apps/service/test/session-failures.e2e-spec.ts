import type { INestApplication } from '@nestjs/common';
import { Client } from 'pg';
import type request from 'supertest';

import { AccountDeletionService } from '../src/accounts/account-deletion.service';
import { MAIL_RETRY_DELAYS_MS, MAIL_RETRY_JITTER } from '../src/mail/mail-dispatcher';
import { insertAccount, sessionFor, type Account } from './support/accounts';
import { pause } from './support/lock-probes';
import { startMailCatcher, type MailCatcher } from './support/mail-catcher';
import { OidcBrowser } from './support/oidc-browser';
import { type RealIdp, startRealIdp } from './support/oidc-idp';
import { GithubFake, GoogleFake } from './support/provider-fakes';
import { rateMinute } from './support/rate-minute';
import {
  bootSsoApp,
  clientAddress,
  from,
  newBinding,
  REDIRECT_URI,
  snapshotEnv,
  SSO_SECRET_KEY,
} from './support/sso-app';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';
import { stepNow, totpNow, wrongTotpNow } from './support/totp';

const AGED = { verifiedAgoMs: 11 * 60_000 };
const AGED_MORE = { verifiedAgoMs: 12 * 60_000 };
const AGED_MOST = { verifiedAgoMs: 13 * 60_000 };
const SAME_SITE = { 'Sec-Fetch-Site': 'same-origin' };
const MAC_CHROME =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const NEW_PASSWORD = 'a-new-passphrase-nobody-guessed';
const PASSWORDS_SUBJECT = 'Too many wrong passwords on a device signed in to your Sarati account';
const CODES_SUBJECT =
  'Too many wrong two-step verification codes on a device signed in to your Sarati account';

type Outcome = [status: number, code: string | undefined];
type Provider = 'google' | 'github' | 'oidc';
const NINE_WRONG_PASSWORDS: Outcome[] = Array<Outcome>(9).fill([401, 'invalid_credentials']);
const PAUSED: Outcome = [429, 'confirm_paused'];

/** What a signed-in session gives to confirm it's you is counted against that session alone, but a password against its account and provider where it was opened without one (constitution rows 30 and 33). */
describe('wrong tries from a signed-in session (e2e, isolated DB)', () => {
  let app: INestApplication;
  let db: Client;
  let catcher: MailCatcher;
  let idp: RealIdp;
  const google = new GoogleFake();
  const github = new GithubFake();
  let restoreEnv: () => void;
  /** Addresses the mail server refuses, and those whose message it keeps and then hangs up on. */
  const refused = new Set<string>();
  const unanswered = new Set<string>();
  /** The rate limits' minute has passed: ten requests from one sign-in are let through again. */
  let aMinuteLater: () => void;

  beforeAll(async () => {
    restoreEnv = snapshotEnv();
    catcher = await startMailCatcher({
      refuseRecipient: (address) =>
        refused.has(address) ? { code: 550, message: '5.1.1 Unknown recipient' } : null,
      losesAnswer: (address) => unanswered.has(address),
    });
    await Promise.all([google.start(), github.start()]);
    idp = await startRealIdp({ redirectUri: REDIRECT_URI, accounts: {} });
    const databaseUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: databaseUrl });
    await db.connect();
    app = await bootSsoApp(databaseUrl, {
      LOCAL_AUTH_ENABLED: 'true',
      OIDC_ISSUER: idp.issuer,
      OIDC_CLIENT_ID: idp.clientId,
      OIDC_CLIENT_SECRET: idp.clientSecret,
      AUTH_GOOGLE_CLIENT_ID: google.clientId,
      AUTH_GOOGLE_CLIENT_SECRET: google.clientSecret,
      AUTH_GOOGLE_ISSUER: google.issuer,
      AUTH_GITHUB_CLIENT_ID: github.clientId,
      AUTH_GITHUB_CLIENT_SECRET: github.clientSecret,
      AUTH_GITHUB_URL: github.webUrl,
      AUTH_GITHUB_API_URL: github.apiUrl,
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: String(catcher.port),
      EMAIL_FROM: 'Sarati <no-reply@e2e.local>',
    });
    jest.spyOn(app.get(AccountDeletionService), 'sweep').mockResolvedValue();
    aMinuteLater = rateMinute(app);
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.end();
    await catcher?.close();
    await Promise.all([google.stop(), github.stop(), idp?.stop()]);
    restoreEnv();
    process.env.DATABASE_URL = ADMIN_URL;
  });

  const person = (label: string): Promise<Account> => insertAccount(db, label, SSO_SECRET_KEY);
  const sessionOf = (who: Account, opts: { verifiedAgoMs?: number } = AGED): Promise<string> =>
    sessionFor(db, who.id, SSO_SECRET_KEY, opts);
  const post = (token: string, path: string, body: object = {}): request.Test =>
    from(app).post(path).set('Authorization', `Bearer ${token}`).send(body);
  const confirm = (token: string, given: object) => post(token, '/api/auth/session/reverify', given);
  const change = (token: string, current_password: string) =>
    post(token, '/api/account/password', { current_password, new_password: NEW_PASSWORD });
  const endOthers = (token: string) => post(token, '/api/account/sessions/revoke-others');
  const me = (token: string) => from(app).get('/api/auth/me').set('Authorization', `Bearer ${token}`);
  const login = (who: Account, password = who.password, address = clientAddress()) =>
    from(app, address).post('/api/auth/local/login').send({ email: who.email, password });
  const idOf = (token: string): string =>
    (JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()) as { sid: string }).sid;
  const outcome = (res: request.Response): Outcome => [res.status, res.body.code as string | undefined];

  const times = async (n: number, give: (i: number) => PromiseLike<request.Response>): Promise<Outcome[]> => {
    const outcomes: Outcome[] = [];
    for (let i = 0; i < n; i++) outcomes.push(outcome(await give(i)));
    return outcomes;
  };
  const wrongPasswords = (token: string, n: number) =>
    times(n, (i) => confirm(token, { password: `a-wrong-guess-${i}` }));

  /** Two-step on for `who`: its secret and backup codes, and its session under its new id. */
  const enrol = async (who: Account, token = who.session) => {
    const secret = (await post(token, '/api/account/two-step/totp').expect(200)).body.secret as string;
    const on = await post(token, '/api/account/two-step/totp/confirm', { code: totpNow(secret) }).expect(200);
    await freshStep(who);
    return { secret, backupCodes: on.body.backup_codes as string[], session: on.body.token as string };
  };
  // The last step proven is moved back, so the code shown now proves again with no wait.
  const freshStep = (who: Account) =>
    db.query(`UPDATE user_totp SET last_step = $2 WHERE user_id = $1`, [who.id, stepNow() - 2]);
  const giveCode = (token: string, factor: object) =>
    from(app)
      .post('/api/auth/session/second-factor')
      .send({ second_factor_token: token, ...factor });
  /** The token of a sign-in of `who` waiting for its second factor. */
  const stepOf = async (who: Account, password = who.password): Promise<string> =>
    (await login(who, password).expect(200)).body.second_factor_token as string;
  /** Pauses `who`'s second factor at sign-in: ten wrong codes over two steps, five each. */
  const pauseCodesAtSignIn = async (who: Account, wrong: string): Promise<Outcome[]> => {
    const outcomes: Outcome[] = [];
    for (let round = 0; round < 2; round++) {
      const step = await stepOf(who);
      outcomes.push(...(await times(5, () => giveCode(step, { totp: wrong }))));
    }
    return outcomes;
  };
  const mailsTo = (who: Account) => catcher.messages.filter((m) => m.to.includes(who.email));

  it('pause confirming in the session that gave ten wrong passwords and nowhere else, so its owner still confirms, signs in and ends it', async () => {
    const ada = await person('ada');
    const [thief, owner] = [await sessionOf(ada, AGED_MORE), await sessionOf(ada)];

    expect(await wrongPasswords(thief, 9)).toEqual(NINE_WRONG_PASSWORDS);
    const tenth = await confirm(thief, { password: 'a-wrong-guess-10' });
    expect(outcome(tenth)).toEqual(PAUSED);
    expect(tenth.body.retry_after_s).toBe(3600);
    expect(tenth.headers['retry-after']).toBe('3600');
    await login(ada).expect(200);
    expect(outcome(await endOthers(owner))).toEqual([403, 'reauth_required']);
    const confirmed = await confirm(owner, { password: ada.password }).expect(200);

    aMinuteLater();
    const right = await confirm(thief, { password: ada.password });
    expect(outcome(right)).toEqual(PAUSED);
    expect(right.body.retry_after_s).toBeGreaterThan(3500);
    expect(outcome(await change(thief, ada.password))).toEqual(PAUSED);
    await endOthers(confirmed.body.token as string).expect(200);
    await me(thief).expect(401);
  });

  it('count a wrong current password with the wrong ones confirming it is you gave, in the same session', async () => {
    const bea = await person('bea');
    const token = await sessionOf(bea);
    expect(await wrongPasswords(token, 5)).toEqual(NINE_WRONG_PASSWORDS.slice(0, 5));
    expect(await times(4, () => change(token, 'not-the-password'))).toEqual(
      Array(4).fill([400, 'current_password_invalid']),
    );
    expect(outcome(await change(token, 'not-the-password'))).toEqual(PAUSED);
  });

  it('are not counted at sign-in, nor are a sign-in’s wrong ones against a session: a stranger who knows only the address stops nobody confirming', async () => {
    const cy = await person('cy');
    const owner = await sessionOf(cy);
    expect(await times(10, (i) => login(cy, `a-wrong-guess-${i}`))).toEqual(
      Array(10).fill([401, 'invalid_credentials']),
    );
    expect(outcome(await login(cy))).toEqual([401, 'invalid_credentials']);

    await confirm(owner, { password: cy.password }).expect(200);
    expect(outcome(await login(cy))).toEqual([401, 'invalid_credentials']);
    await change(owner, cy.password).expect(200);
    await login(cy, NEW_PASSWORD).expect(200);
  });

  it('are ten an hour for one session, however often it is renewed or given a new id', async () => {
    const dee = await person('dee');
    const signedIn = await login(dee).expect(200);
    const cookie = ([] as string[])
      .concat(signedIn.headers['set-cookie'] ?? [])
      .find((c) => c.startsWith('sarati_refresh='))!
      .split(';')[0]!;
    expect(await wrongPasswords(signedIn.body.token as string, 4)).toEqual(NINE_WRONG_PASSWORDS.slice(0, 4));

    const renewed = await from(app)
      .post('/api/auth/session/refresh')
      .set(SAME_SITE)
      .set('Cookie', cookie)
      .expect(200);
    expect(await wrongPasswords(renewed.body.token as string, 3)).toEqual(NINE_WRONG_PASSWORDS.slice(0, 3));

    const moved = (await endOthers(renewed.body.token as string).expect(200)).body.token as string;
    expect(outcome(await confirm(renewed.body.token as string, { password: 'x' }))[0]).toBe(401);
    expect(await wrongPasswords(moved, 3)).toEqual([...NINE_WRONG_PASSWORDS.slice(0, 2), PAUSED]);

    aMinuteLater();
    const again = (await endOthers(moved).expect(200)).body.token as string;
    expect(outcome(await confirm(again, { password: dee.password }))).toEqual(PAUSED);

    await db.query(`UPDATE sign_in_failures SET paused_until = now() - interval '1 second'`);
    await confirm(again, { password: dee.password }).expect(200);
    aMinuteLater();
    expect(await wrongPasswords(again, 9)).toEqual(NINE_WRONG_PASSWORDS);
  });

  it('are only ever judged within the ten, of many given at once', async () => {
    const eve = await person('eve');
    const token = await sessionOf(eve);
    await wrongPasswords(token, 5);
    aMinuteLater();
    const outcomes = await Promise.all(
      Array.from({ length: 10 }, async (_, i) =>
        outcome(await confirm(token, { password: `another-wrong-guess-${i}` })),
      ),
    );
    expect(outcomes.filter(([status]) => status === 401)).toHaveLength(4);
    expect(outcomes.filter(([, code]) => code === 'confirm_paused')).toHaveLength(6);
  });

  it('as codes, pause that session alone too, so its owner confirms by a code, signs in anew and ends it', async () => {
    const fay = await person('fay');
    const { secret, backupCodes } = await enrol(fay);
    const [thief, owner] = [await sessionOf(fay, AGED_MORE), await sessionOf(fay)];
    const wrong = wrongTotpNow(secret);

    const left = [];
    for (let i = 0; i < 9; i++)
      left.push((await confirm(thief, { totp: wrong }).expect(400)).body.attempts_left);
    expect(left).toEqual([9, 8, 7, 6, 5, 4, 3, 2, 1]);
    const tenth = await confirm(thief, { totp: wrong });
    expect([...outcome(tenth), tenth.body.retry_after_s]).toEqual([...PAUSED, 3600]);
    aMinuteLater();
    expect(outcome(await confirm(thief, { totp: totpNow(secret) }))).toEqual(PAUSED);
    expect(outcome(await confirm(thief, { backup_code: backupCodes[0] }))).toEqual(PAUSED);

    await giveCode(await stepOf(fay), { totp: totpNow(secret) }).expect(200);
    const confirmed = await confirm(owner, { backup_code: backupCodes[0] }).expect(200);
    await endOthers(confirmed.body.token as string).expect(200);
    await me(thief).expect(401);
  });

  it('as codes, are apart from a sign-in’s: codes paused there leave a session confirming, whose right code does not lift that pause', async () => {
    const gil = await person('gil');
    const { secret } = await enrol(gil);
    const owner = await sessionOf(gil);
    expect((await pauseCodesAtSignIn(gil, wrongTotpNow(secret))).at(-1)).toEqual([429, 'two_step_paused']);

    await confirm(owner, { totp: totpNow(secret) }).expect(200);
    await freshStep(gil);
    expect(outcome(await giveCode(await stepOf(gil), { totp: totpNow(secret) }))).toEqual([
      429,
      'two_step_paused',
    ]);
  });

  it('as codes, outlast a right password and the new id a change of password gives', async () => {
    const hal = await person('hal');
    const { secret, session } = await enrol(hal);
    const wrong = wrongTotpNow(secret);
    expect(await times(9, () => confirm(session, { totp: wrong }))).toEqual(
      Array(9).fill([400, 'code_invalid']),
    );
    const moved = (await change(session, hal.password).expect(200)).body.token as string;
    expect(outcome(await confirm(moved, { totp: wrong }))).toEqual(PAUSED);
  });

  it('as codes for new backup codes or turning two-step off, count the same', async () => {
    const ivy = await person('ivy');
    const { secret, session } = await enrol(ivy);
    const totp = wrongTotpNow(secret);
    const off = () =>
      from(app).delete('/api/account/two-step').set('Authorization', `Bearer ${session}`).send({ totp });
    expect(await times(5, () => post(session, '/api/account/two-step/backup-codes', { totp }))).toEqual(
      Array(5).fill([400, 'code_invalid']),
    );
    expect(await times(4, off)).toEqual(Array(4).fill([400, 'code_invalid']));
    expect(outcome(await off())).toEqual(PAUSED);
    aMinuteLater();
    expect(outcome(await post(session, '/api/account/two-step/backup-codes', { totp }))).toEqual(PAUSED);
  });

  it('leave turning two-step off to clear the codes paused at sign-in, so a new authenticator does not start paused', async () => {
    const jo = await person('jo');
    const { secret, session } = await enrol(jo);
    expect((await pauseCodesAtSignIn(jo, wrongTotpNow(secret))).at(-1)).toEqual([429, 'two_step_paused']);
    await from(app)
      .delete('/api/account/two-step')
      .set('Authorization', `Bearer ${session}`)
      .send({ totp: totpNow(secret) })
      .expect(204);

    const next = await enrol(jo, session);
    await giveCode(await stepOf(jo), { totp: totpNow(next.secret) }).expect(200);
  });

  it('are emailed to the account at the tenth, once a day however many of its sessions pause, naming where to look', async () => {
    const kim = await person('kim');
    const [first, second, third] = [
      await sessionOf(kim),
      await sessionOf(kim, AGED_MORE),
      await sessionOf(kim, AGED_MOST),
    ];
    await db.query(
      `UPDATE auth_sessions SET created_at = '2026-12-03T23:30:00Z', user_agent = $2 WHERE id = $1`,
      [idOf(first), MAC_CHROME],
    );
    await wrongPasswords(first, 9);
    await pause(300);
    expect(mailsTo(kim)).toEqual([]);
    await wrongPasswords(first, 1);
    aMinuteLater();
    await wrongPasswords(first, 1);
    const notice = await catcher.to(kim.email, PASSWORDS_SUBJECT);
    expect(notice.text).toMatch(
      /Chrome on macOS, signed in to your Sarati account since December 3, 2026, gave too many wrong passwords on \w+ \d+, 20\d\d at \d\d:\d\d \(dates in UTC\)\. It can't confirm it's you for 60 minutes\./,
    );
    expect(notice.text).toContain("For the next 24 hours we won't email you if this happens again");
    expect(notice.text).toContain('/settings/security#sessions');

    await wrongPasswords(second, 10);
    await pause(500);
    expect(mailsTo(kim)).toHaveLength(1);

    await db.query(`UPDATE sign_in_failures SET window_started_at = now() - interval '25 hours'
                     WHERE failures = 1 AND paused_until IS NULL`);
    await wrongPasswords(third, 10);
    await catcher.to(kim.email, PASSWORDS_SUBJECT);
    expect(mailsTo(kim)).toHaveLength(2);
  });

  it('are emailed at the next pause where the day’s email certainly was not sent, and then no more that day', async () => {
    const lia = await person('lia');
    const [first, second, third] = [
      await sessionOf(lia),
      await sessionOf(lia, AGED_MORE),
      await sessionOf(lia, AGED_MOST),
    ];
    refused.add(lia.email);
    expect((await wrongPasswords(first, 10)).at(-1)).toEqual(PAUSED);
    await pause(500);
    refused.delete(lia.email);
    expect(mailsTo(lia)).toEqual([]);

    await wrongPasswords(second, 10);
    await catcher.to(lia.email, PASSWORDS_SUBJECT);
    await wrongPasswords(third, 10);
    await pause(500);
    expect(mailsTo(lia)).toHaveLength(1);
  });

  it('are emailed no second time that day where the mail server took the email and only its answer was lost, though it refused the next try', async () => {
    const moe = await person('moe');
    const [first, second] = [await sessionOf(moe), await sessionOf(moe, AGED_MORE)];
    unanswered.add(moe.email);
    await wrongPasswords(first, 10);
    await catcher.to(moe.email, PASSWORDS_SUBJECT);
    refused.add(moe.email);
    await pause(MAIL_RETRY_DELAYS_MS[0]! * (1 + MAIL_RETRY_JITTER) + 500);
    refused.delete(moe.email);
    unanswered.delete(moe.email);

    expect((await wrongPasswords(second, 10)).at(-1)).toEqual(PAUSED);
    await pause(500);
    expect(mailsTo(moe)).toHaveLength(1);
  });

  it('are emailed as codes where codes were given, never in words the device sent, and not at all at an address that is not the account’s own', async () => {
    const lou = await person('lou');
    const { secret, session } = await enrol(lou);
    const wrong = wrongTotpNow(secret);
    await db.query(`UPDATE auth_sessions SET user_agent = 'https://evil.example/click' WHERE id = $1`, [
      idOf(session),
    ]);
    await times(10, () => confirm(session, { totp: wrong }));
    const notice = await catcher.to(lou.email, CODES_SUBJECT);
    expect(notice.text).toContain('A device signed in to your Sarati account since');
    expect(notice.raw).not.toContain('evil');

    const max = await person('max');
    await db.query(`UPDATE users SET email_verified = false WHERE id = $1`, [max.id]);
    expect((await wrongPasswords(await sessionOf(max), 10)).at(-1)).toEqual(PAUSED);
    await pause(500);
    expect(mailsTo(max)).toEqual([]);
  });

  describe('in a session opened through a provider, which takes no password', () => {
    const NAMES = { google: 'Google', github: 'GitHub', oidc: 'single sign-on' };
    const issuerOf = (provider: Provider): string =>
      ({ google: 'https://accounts.google.com', github: 'https://github.com', oidc: idp.issuer })[provider];

    /** `who`, a password account, connected to `provider` too, signing in there as `<label>`. */
    const connect = async (who: Account, provider: Provider): Promise<string> => {
      const login = `${provider}-${who.id}`;
      const subject = {
        google: () => google.add(login, { email: who.email }).sub,
        github: () =>
          String(
            github.add(login, [{ email: who.email, primary: true, verified: true, visibility: 'private' }])
              .id,
          ),
        oidc: () => {
          idp.setAccounts({ [login]: { email: who.email, email_verified: true, name: login } });
          return login;
        },
      }[provider]();
      await db.query(
        `INSERT INTO user_identities (id, user_id, issuer, subject, created_at) VALUES (gen_random_uuid(), $1, $2, $3, now())`,
        [who.id, issuerOf(provider), subject],
      );
      return login;
    };

    const back = async (provider: Provider, url: string, login: string) => {
      if (provider === 'oidc') return new OidcBrowser().authorize(url, REDIRECT_URI, login);
      const params = await (provider === 'google' ? google : github).authorize(url, login);
      return { code: params.get('code'), state: params.get('state'), iss: params.get('iss') };
    };

    /** What signing in through `provider` as `login` answers, by the provider's own pages. */
    const through = async (provider: Provider, login: string): Promise<request.Response> => {
      const address = clientAddress();
      const { binding, bindingHash } = newBinding();
      const started = await from(app, address)
        .post(`/api/auth/${provider}/start`)
        .send({ binding_hash: bindingHash })
        .expect(200);
      const { code, state, iss } = await back(provider, started.body.authorize_url as string, login);
      return from(app, address)
        .post(`/api/auth/${provider}/complete`)
        .send({ code, state, binding, ...(iss === null ? {} : { iss }) })
        .expect(200);
    };
    const tokenThrough = async (provider: Provider, login: string): Promise<string> =>
      (await through(provider, login)).body.token as string;
    const signOut = (token: string) =>
      from(app)
        .post('/api/auth/session/sign-out')
        .set(SAME_SITE)
        .set('Authorization', `Bearer ${token}`)
        .expect(204);

    it.each<Provider>(['google', 'github', 'oidc'])(
      'signing out and in again through %s brings no fresh tries, while a session opened by the password keeps its own',
      async (provider) => {
        const who = await person(`again-${provider}`);
        const login = await connect(who, provider);
        const byPassword = await sessionOf(who);

        const first = await tokenThrough(provider, login);
        expect(await wrongPasswords(first, 5)).toEqual(NINE_WRONG_PASSWORDS.slice(0, 5));
        await signOut(first);
        const second = await tokenThrough(provider, login);
        aMinuteLater();
        expect(await wrongPasswords(second, 5)).toEqual([...NINE_WRONG_PASSWORDS.slice(0, 4), PAUSED]);
        await signOut(second);

        const third = await tokenThrough(provider, login);
        aMinuteLater();
        const right = await confirm(third, { password: who.password });
        expect([...outcome(right), right.body.issuer]).toEqual([...PAUSED, issuerOf(provider)]);
        expect(outcome(await change(third, who.password))).toEqual(PAUSED);

        expect(await wrongPasswords(byPassword, 1)).toEqual(NINE_WRONG_PASSWORDS.slice(0, 1));
        await confirm(byPassword, { password: who.password }).expect(200);
        const notice = await catcher.to(
          who.email,
          `Too many wrong passwords on devices signed in to Sarati with ${NAMES[provider]}`,
        );
        expect(notice.text).toContain(
          `Too many wrong passwords were given on devices signed in to your Sarati account with ${NAMES[provider]}.`,
        );
        expect(notice.raw).not.toContain(issuerOf(provider));
      },
    );

    it('are counted apart for each provider, and cleared by the right one', async () => {
      const ned = await person('ned');
      const [byGoogle, byGithub] = [
        await tokenThrough('google', await connect(ned, 'google')),
        await tokenThrough('github', await connect(ned, 'github')),
      ];
      expect(await wrongPasswords(byGoogle, 9)).toEqual(NINE_WRONG_PASSWORDS);
      expect(await wrongPasswords(byGithub, 1)).toEqual(NINE_WRONG_PASSWORDS.slice(0, 1));
      aMinuteLater();
      await confirm(byGoogle, { password: ned.password }).expect(200);
      expect(await wrongPasswords(byGoogle, 9)).toEqual(NINE_WRONG_PASSWORDS);
      aMinuteLater();
      expect(outcome(await confirm(byGoogle, { password: 'x' }))).toEqual(PAUSED);
      await confirm(byGithub, { password: ned.password }).expect(200);
    });

    it('are one account’s alone: another signed in through the same provider confirms', async () => {
      const [oda, pia] = [await person('oda'), await person('pia')];
      const [odas, pias] = [
        await tokenThrough('google', await connect(oda, 'google')),
        await tokenThrough('google', await connect(pia, 'google')),
      ];
      expect((await wrongPasswords(odas, 10)).at(-1)).toEqual(PAUSED);
      await confirm(pias, { password: pia.password }).expect(200);
    });

    it('are the provider’s with two-step on too, past a code that passed, while codes stay each session’s own', async () => {
      const quin = await person('quin');
      const login = await connect(quin, 'google');
      const { secret } = await enrol(quin);
      const past = async (): Promise<string> => {
        const step = (await through('google', login)).body.second_factor_token as string;
        const token = (await giveCode(step, { totp: totpNow(secret) }).expect(200)).body.token as string;
        await freshStep(quin);
        return token;
      };
      const [first, second] = [await past(), await past()];
      expect(await times(5, () => change(first, 'not-the-password'))).toEqual(
        Array(5).fill([400, 'current_password_invalid']),
      );
      aMinuteLater();
      expect((await times(5, () => change(second, 'not-the-password'))).at(-1)).toEqual(PAUSED);

      aMinuteLater();
      expect((await times(10, () => confirm(first, { totp: wrongTotpNow(secret) }))).at(-1)).toEqual(PAUSED);
      aMinuteLater();
      const paused = await confirm(first, { totp: totpNow(secret) });
      expect([...outcome(paused), paused.body.issuer]).toEqual([...PAUSED, undefined]);
      await confirm(second, { totp: totpNow(secret) }).expect(200);
    });
  });
});
