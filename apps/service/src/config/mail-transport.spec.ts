import { Logger } from '@nestjs/common';

import { mailTransportOf, smtpTlsOf, validateEnv } from './env.config';

const PROD = {
  ENVIRONMENT: 'production',
  DATABASE_URL: 'postgresql://u:p@db.example.com:5432/orchestr',
  FERNET_KEY: 'x',
  SECRET_KEY: 'real-secret',
  DBOS_ENABLED: 'true',
  DBOS_APP_VERSION: 'orchestr-1',
  FRONTEND_URL: 'https://sarati.example.com',
};
const SENDER = { EMAIL_FROM: 'Acme Automation <no-reply@acme.example>' };

describe('how this instance sends mail', () => {
  let warn: jest.SpyInstance;
  const warned = (): string[] =>
    warn.mock.calls.map((call) => String(call[0])).filter((text) => /EMAIL_FROM|SMTP_|RESEND_/.test(text));
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => warn.mockRestore());

  it('sends nothing when no transport is set', () => {
    expect(validateEnv({}).mailTransport).toEqual({ kind: 'none' });
    expect(warned()).toEqual([]);
  });

  it('sends through SMTP on 587 with STARTTLS required, as EMAIL_FROM, its password read as written', () => {
    const cfg = validateEnv({
      ...PROD,
      ...SENDER,
      SMTP_HOST: 'email-smtp.eu-west-1.amazonaws.com',
      SMTP_USERNAME: 'AKIAEXAMPLE',
      SMTP_PASSWORD: ' BIg/pass+word= ',
    });
    expect(cfg.mailTransport).toEqual({
      kind: 'smtp',
      host: 'email-smtp.eu-west-1.amazonaws.com',
      port: 587,
      tls: 'starttls',
      auth: { username: 'AKIAEXAMPLE', password: ' BIg/pass+word= ' },
      from: { name: 'Acme Automation', address: 'no-reply@acme.example' },
    });
  });

  it('sends through Resend at its API, as "Sarati" when EMAIL_FROM names no one', () => {
    expect(
      mailTransportOf({ RESEND_API_KEY: 're_test_key', EMAIL_FROM: 'no-reply@acme.example' }, true),
    ).toEqual({
      kind: 'resend',
      apiKey: 're_test_key',
      apiUrl: 'https://api.resend.com',
      from: { name: 'Sarati', address: 'no-reply@acme.example' },
    });
  });

  it.each([
    [465, 'mail.example.com', 'implicit'],
    [2465, 'mail.example.com', 'implicit'],
    [587, 'mail.example.com', 'starttls'],
    [25, 'mail.example.com', 'starttls'],
    [2525, 'mail.example.com', 'starttls'],
    [2525, '127.0.0.1', 'starttls-if-offered'],
    [25, 'localhost', 'starttls-if-offered'],
    [465, '127.0.0.1', 'implicit'],
  ] as const)('secures port %i on %s with %s', (port, host, tls) => {
    expect(smtpTlsOf(host, port)).toBe(tls);
  });

  it('warns, and sends nothing, when EMAIL_FROM is set alone', () => {
    expect(validateEnv(SENDER).mailTransport).toEqual({ kind: 'none' });
    expect(warned()).toEqual([
      'EMAIL_FROM is set but no email transport is, so nothing is emailed — set SMTP_HOST or RESEND_API_KEY',
    ]);
  });

  it.each([
    [{ SMTP_PORT: '587' }, 'SMTP_PORT only work beside SMTP_HOST'],
    [{ SMTP_USERNAME: 'u', SMTP_PASSWORD: 'p' }, 'SMTP_USERNAME, SMTP_PASSWORD only work beside SMTP_HOST'],
    [
      { SMTP_HOST: 'smtp.example.com', RESEND_API_KEY: 're_x', ...SENDER },
      'SMTP_HOST and RESEND_API_KEY are both set',
    ],
    [{ SMTP_HOST: 'smtp.example.com' }, 'SMTP_HOST needs EMAIL_FROM'],
    [{ RESEND_API_KEY: 're_x' }, 'RESEND_API_KEY needs EMAIL_FROM'],
    [{ SMTP_HOST: 'smtp.example.com', SMTP_USERNAME: 'u', ...SENDER }, 'SMTP_PASSWORD is missing'],
    [{ SMTP_HOST: 'smtp.example.com', SMTP_PASSWORD: 'p', ...SENDER }, 'SMTP_USERNAME is missing'],
    [
      { SMTP_HOST: 'smtp.example.com', SMTP_PASSWORD: 'a\nb', SMTP_USERNAME: 'u', ...SENDER },
      'SMTP_PASSWORD must not',
    ],
    [
      { SMTP_HOST: 'smtp.example.com', SMTP_PORT: '0', ...SENDER },
      'SMTP_PORT must be a whole number from 1 to 65535',
    ],
    [{ SMTP_HOST: 'smtp.example.com', SMTP_PORT: '65536', ...SENDER }, 'SMTP_PORT must be a whole number'],
    [{ SMTP_HOST: 'smtp.example.com', SMTP_PORT: '58 7', ...SENDER }, 'SMTP_PORT must be a whole number'],
    [{ SMTP_HOST: 'smtp://smtp.example.com', ...SENDER }, 'SMTP_HOST must be a bare host name or IP address'],
    [{ SMTP_HOST: 'smtp.example.com:587', ...SENDER }, 'SMTP_HOST must be a bare host name or IP address'],
    [
      { SMTP_HOST: 'smtp.example.com', EMAIL_FROM: 'two@a.example, three@b.example' },
      'EMAIL_FROM must be one address',
    ],
    [
      { SMTP_HOST: 'smtp.example.com', EMAIL_FROM: 'Name <not-an-address>' },
      'EMAIL_FROM must be one address',
    ],
    [
      { SMTP_HOST: 'smtp.example.com', EMAIL_FROM: 'Bad "Name" <a@b.example>' },
      'EMAIL_FROM must be one address',
    ],
    [{ RESEND_API_KEY: 're_x y', ...SENDER }, 'RESEND_API_KEY'],
  ])('refuses %j at boot, naming the variable', (env, message) => {
    expect(() => validateEnv(env)).toThrow(message);
  });

  it('never echoes a refused SMTP host, password, sender or FRONTEND_URL', () => {
    const transport = { SMTP_HOST: 'smtp.example.com', ...SENDER };
    const refusals = [
      { SMTP_HOST: 'secret-host.example.com/path', ...SENDER },
      { SMTP_HOST: 'smtp.example.com', SMTP_USERNAME: 'u', SMTP_PASSWORD: 'hunter2\r', ...SENDER },
      { SMTP_HOST: 'smtp.example.com', EMAIL_FROM: 'Private <person@private.example' },
      { ...transport, FRONTEND_URL: 'https://ops:hunter2@frontend-secret.example.com' },
      { ...transport, FRONTEND_URL: 'https://frontend-secret.example.com/?k=sk_live_probe' },
      { ...transport, FRONTEND_URL: 'https://frontend-secret.example.com/app' },
    ].map((env) => {
      try {
        validateEnv(env);
        return '';
      } catch (err) {
        return (err as Error).message;
      }
    });
    expect(refusals.every(Boolean)).toBe(true);
    expect(refusals.join('\n')).not.toMatch(/secret-host|hunter2|private\.example|frontend-secret|sk_live/);
  });

  it('keeps a Resend test address off plaintext in production, unless it is this machine', () => {
    const resend = { ...PROD, ...SENDER, RESEND_API_KEY: 're_x' };
    expect(() => validateEnv({ ...resend, RESEND_API_URL: 'http://resend.internal' })).toThrow(
      /RESEND_API_URL/,
    );
    expect(validateEnv({ ...resend, RESEND_API_URL: 'http://127.0.0.1:4010' }).mailTransport).toMatchObject({
      apiUrl: 'http://127.0.0.1:4010',
    });
  });

  it('refuses a transport while FRONTEND_URL, which every emailed link is built from, is not a bare origin', () => {
    expect(() =>
      validateEnv({
        ...SENDER,
        SMTP_HOST: 'smtp.example.com',
        FRONTEND_URL: 'https://sarati.example.com/app?x=1',
      }),
    ).toThrow('every emailed link is built from it');
    expect(validateEnv({ FRONTEND_URL: 'https://sarati.example.com/app' }).mailTransport).toEqual({
      kind: 'none',
    });
  });
});
