import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { Logger } from '@nestjs/common';

import {
  MailLimitReached,
  MailRecipientRefused,
  MailThrottled,
  MailUnavailable,
  type MailError,
} from './mail-errors';
import type { Mailer, MailEnvelope } from './mailer';
import { mailerFor } from './transports';

const TO = 'pat@acme.example';
const ENVELOPE: MailEnvelope = {
  purpose: 'sign_up_code',
  ref: 'challenge-1',
  to: TO,
  idempotencyKey: 'sign_up_code:challenge-1:1',
};
const CONTENT = { subject: 'Your Sarati code', text: '123456', html: '<p>123456</p>' };

type ErrorClass = abstract new (...args: never[]) => MailError;

/** Resend refuses a send for one message alone, for every message alike, or for a spent limit — each as its scope makes it, and only a spent limit pauses the mailer itself (constitution row 31). */
describe('mail through Resend', () => {
  let server: Server;
  let url = '';
  let mailer: Mailer;
  let answer: { status: number; body: unknown };
  const send = () => mailer.send(ENVELOPE, () => CONTENT);
  const mailerThrough = (apiUrl: string): Mailer =>
    mailerFor({
      frontendUrl: 'http://127.0.0.1:3100',
      mailTransport: {
        kind: 'resend',
        apiKey: 're_unit_fake_key',
        apiUrl,
        from: { name: 'Sarati', address: 'no-reply@acme.example' },
      },
    });

  beforeAll(async () => {
    server = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(answer.status, { 'content-type': 'application/json' }).end(JSON.stringify(answer.body));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    mailer = mailerThrough(url);
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(() => new Promise((resolve) => server.close(resolve)));

  const refusalOf = async (status: number, name: string): Promise<MailError> => {
    answer = { status, body: { statusCode: status, name, message: `Refused for ${TO}` } };
    return (await send().catch((err: unknown) => err)) as MailError;
  };

  it("names the message by Resend's id", async () => {
    answer = { status: 200, body: { id: 're-1' } };
    await expect(send()).resolves.toEqual({ sent: true, trace: 'Resend id re-1' });
  });

  it.each<[number, string, ErrorClass]>([
    [400, 'validation_error', MailRecipientRefused],
    [409, 'invalid_idempotent_request', MailRecipientRefused],
    [422, 'validation_error', MailRecipientRefused],
    [422, 'missing_required_field', MailRecipientRefused],
    [409, 'concurrent_idempotent_requests', MailThrottled],
    [429, 'rate_limit_exceeded', MailThrottled],
    [401, 'validation_error', MailUnavailable],
    [401, 'missing_api_key', MailUnavailable],
    [403, 'validation_error', MailUnavailable],
    [403, 'restricted_api_key', MailUnavailable],
    [403, 'suspended_api_key', MailUnavailable],
    [404, 'not_found', MailUnavailable],
    [405, 'method_not_allowed', MailUnavailable],
    [500, 'application_error', MailUnavailable],
    [503, 'service_unavailable', MailUnavailable],
  ])(
    'takes %i %s as %p: only a failure of every message alike is the provider unavailable',
    async (status, name, kind) => {
      const refusal = await refusalOf(status, name);
      expect(refusal).toBeInstanceOf(kind);
      expect(refusal.message).toMatch(new RegExp(`Resend answered ${status} ${name}$`));
      expect(refusal.message).not.toContain(TO);
      expect(mailer.pause).toBeNull();
    },
  );

  it.each([
    [400, 'validation_error', 'unclear'],
    [422, 'validation_error', 'unclear'],
    [403, 'validation_error', 'unclear'],
    [403, 'suspended_api_key', 'everybody'],
    [409, 'invalid_idempotent_request', 'message'],
    [409, 'concurrent_idempotent_requests', 'message'],
    [429, 'rate_limit_exceeded', 'everybody'],
    [401, 'missing_api_key', 'everybody'],
    [500, 'application_error', 'unclear'],
  ])('answering %i %s, speaks of: %s', async (status, name, concerns) => {
    expect((await refusalOf(status, name)).concerns).toBe(concerns);
  });

  it('takes an answer with no id as the provider unavailable, the message perhaps sent', async () => {
    answer = { status: 200, body: {} };
    const refusal = await send().catch((err: unknown) => err);
    expect(refusal).toBeInstanceOf(MailUnavailable);
    expect(refusal).toMatchObject({ surelyUnsent: false });
  });

  it.each([
    [401, 'missing_api_key', true],
    [403, 'validation_error', true],
    [422, 'validation_error', true],
    [429, 'rate_limit_exceeded', true],
    [429, 'daily_quota_exceeded', true],
    [500, 'application_error', false],
    [502, 'bad_gateway', false],
    [504, 'gateway_timeout', false],
  ])('answering %i %s, surely sent nothing: %s', async (status, name, surelyUnsent) => {
    expect((await refusalOf(status, name)).surelyUnsent).toBe(surelyUnsent);
  });

  it('surely sent nothing where it can’t be reached, but not where it hangs up on the request', async () => {
    const hangsUp = createServer((req) => void req.resume().on('end', () => req.socket.destroy()));
    await new Promise<void>((resolve) => hangsUp.listen(0, '127.0.0.1', resolve));
    const apiUrl = `http://127.0.0.1:${(hangsUp.address() as AddressInfo).port}`;
    const through = mailerThrough(apiUrl);
    const tried = async () =>
      (await through.send(ENVELOPE, () => CONTENT).catch((e: unknown) => e)) as MailError;
    expect(await tried()).toMatchObject({ name: 'MailUnavailable', surelyUnsent: false });
    await new Promise((resolve) => hangsUp.close(resolve));
    expect(await tried()).toMatchObject({ name: 'MailUnavailable', surelyUnsent: true });
  });

  it('takes a spent daily limit as reached until midnight UTC, when Resend resets it', async () => {
    const midnight = new Date();
    midnight.setUTCHours(24, 0, 0, 0);
    const refusal = await refusalOf(429, 'daily_quota_exceeded');
    expect(refusal).toBeInstanceOf(MailLimitReached);
    expect(refusal).toMatchObject({ period: 'daily', until: midnight });
    expect(mailer.pause).toEqual({ reason: 'daily_limit', until: midnight });
    expect(refusal.message).toBe(
      `Email could not be sent: Resend's daily limit is reached, so no email is sent until ${midnight.toISOString()} (Resend answered 429 daily_quota_exceeded)`,
    );
  });

  it('takes a spent monthly limit as reached, promising no reset since Resend names none, and asks again at midnight UTC', async () => {
    const midnight = new Date();
    midnight.setUTCHours(24, 0, 0, 0);
    const refusal = await refusalOf(429, 'monthly_quota_exceeded');
    expect(refusal).toBeInstanceOf(MailLimitReached);
    expect(refusal).toMatchObject({ period: 'monthly', until: midnight });
    expect(mailer.pause).toEqual({ reason: 'monthly_limit', until: midnight });
    expect(refusal.message).toBe(
      `Email could not be sent: Resend's monthly limit is reached, so no email is sent until Resend allows more, asking again at ${midnight.toISOString()} (Resend answered 429 monthly_quota_exceeded)`,
    );
  });
});
