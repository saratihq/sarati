import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';

import { validateEnv, type EnvConfig } from '../config/env.config';
import { BotCheck } from './bot-check';

const REAL = { TURNSTILE_SITE_KEY: '0x4AAAAAAAsite', TURNSTILE_SECRET_KEY: '0x4AAAAAAAsecret' };
const TEST_KEYS = {
  TURNSTILE_SITE_KEY: '1x00000000000000000000AA',
  TURNSTILE_SECRET_KEY: `1x${'0'.repeat(31)}AA`,
};

describe('the bot check', () => {
  let server: Server;
  let url = '';
  let replies: { status: number; body: unknown }[] = [];
  const asked: Record<string, unknown>[] = [];
  let logged: jest.SpyInstance[];

  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk: Buffer) => (body += chunk.toString()));
      req.on('end', () => {
        asked.push(JSON.parse(body) as Record<string, unknown>);
        const reply = replies.shift() ?? {
          status: 200,
          body: { success: false, 'error-codes': ['internal-error'] },
        };
        res.writeHead(reply.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(reply.body));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/siteverify`;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
  beforeEach(() => {
    asked.length = 0;
    replies = [];
    logged = [jest.spyOn(Logger.prototype, 'warn'), jest.spyOn(Logger.prototype, 'error')].map((spy) =>
      spy.mockImplementation(() => undefined),
    );
  });
  afterEach(() => logged.forEach((spy) => spy.mockRestore()));

  const checkWith = (keys: Record<string, string> = REAL, raw: Record<string, string> = {}): BotCheck => {
    const env = validateEnv({
      ...keys,
      TURNSTILE_VERIFY_URL: url,
      FRONTEND_URL: 'https://try.sarati.example',
      ...raw,
    });
    return new BotCheck({ get: () => env } as unknown as ConfigService<{ env: EnvConfig }, true>);
  };
  const vouched = (over: Record<string, unknown> = {}) => ({
    status: 200,
    body: { success: true, hostname: 'try.sarati.example', action: 'sign_up', ...over },
  });

  it('passes a token siteverify vouches for on FRONTEND_URL’s host for the action the door names, sending the secret, the address and one idempotency key', async () => {
    replies = [vouched()];
    expect(await checkWith().verdict('token-1', 'sign_up', '203.0.113.9')).toBe('passed');
    expect(asked).toEqual([
      {
        secret: REAL.TURNSTILE_SECRET_KEY,
        response: 'token-1',
        remoteip: '203.0.113.9',
        idempotency_key: expect.stringMatching(/^[0-9a-f-]{36}$/),
      },
    ]);
  });

  it('fails a token solved on another host, for another action, or refused', async () => {
    const check = checkWith();
    replies = [vouched({ hostname: 'evil.example' })];
    expect(await check.verdict('token-host', 'sign_up', null)).toBe('failed');
    replies = [vouched({ action: 'password_reset' })];
    expect(await check.verdict('token-action', 'sign_up', null)).toBe('failed');
    replies = [{ status: 200, body: { success: false, 'error-codes': ['invalid-input-response'] } }];
    expect(await check.verdict('token-bad', 'sign_up', null)).toBe('failed');
    replies = [{ status: 200, body: { success: false, 'error-codes': ['timeout-or-duplicate'] } }];
    expect(await check.verdict('token-old', 'sign_up', null)).toBe('failed');
  });

  it('spends each token here at its first use, and fails a missing or oversized one without asking', async () => {
    const check = checkWith();
    replies = [vouched()];
    expect(await check.verdict('token-once', 'sign_up', null)).toBe('passed');
    expect(await check.verdict('token-once', 'sign_up', null)).toBe('failed');
    expect(await check.verdict(undefined, 'sign_up', null)).toBe('failed');
    expect(await check.verdict('x'.repeat(2049), 'sign_up', null)).toBe('failed');
    expect(asked).toHaveLength(1);
  });

  it('is unavailable when siteverify fails twice or refuses the secret, retrying once with the same idempotency key', async () => {
    const check = checkWith();
    replies = [
      { status: 502, body: {} },
      { status: 503, body: {} },
    ];
    expect(await check.verdict('token-down', 'sign_up', null)).toBe('unavailable');
    expect(asked).toHaveLength(2);
    expect(asked[0]!.idempotency_key).toBe(asked[1]!.idempotency_key);
    replies = [{ status: 502, body: {} }, vouched()];
    expect(await check.verdict('token-flaky', 'sign_up', null)).toBe('passed');
    replies = [{ status: 200, body: { success: false, 'error-codes': ['invalid-input-secret'] } }];
    expect(await check.verdict('token-secret', 'sign_up', null)).toBe('unavailable');
    await expect(check.assertPassed('token-unreachable', 'sign_up', null)).rejects.toMatchObject({
      status: 503,
      details: { code: 'bot_check_unavailable' },
    });
  });

  it('asks again under the key its first ask used, about a token spent here already, refusing only a missing or oversized one without asking', async () => {
    const check = checkWith();
    const key = '00000000-0000-4000-8000-000000000001';
    replies = [{ status: 502, body: {} }, { status: 503, body: {} }, vouched()];
    expect(await check.verdict('token-again', 'sign_up', '203.0.113.9', key)).toBe('unavailable');
    expect(await check.verdictAgain('token-again', 'sign_up', '203.0.113.9', key)).toBe('passed');
    expect(asked.map((body) => [body.response, body.idempotency_key, body.remoteip])).toEqual([
      ['token-again', key, '203.0.113.9'],
      ['token-again', key, '203.0.113.9'],
      ['token-again', key, '203.0.113.9'],
    ]);
    expect(await check.verdict('token-again', 'sign_up', null)).toBe('failed');
    expect(await check.verdictAgain('', 'sign_up', null, key)).toBe('failed');
    expect(await check.verdictAgain('x'.repeat(2049), 'sign_up', null, key)).toBe('failed');
    expect(asked).toHaveLength(3);
  });

  it('answers a failed check 400 bot_check_failed', async () => {
    await expect(checkWith().assertPassed(undefined, 'password_reset', null)).rejects.toMatchObject({
      status: 400,
      details: { code: 'bot_check_failed' },
    });
  });

  it("holds Cloudflare's test secrets to success alone, since they answer for example.com, name no action and take one dummy token from every visitor", async () => {
    const check = checkWith(TEST_KEYS);
    for (const action of ['sign_up', 'sign_up', 'password_reset'] as const) {
      replies = [{ status: 200, body: { success: true, hostname: 'example.com' } }];
      expect(await check.verdict('XXXX.DUMMY.TOKEN.XXXX', action, null)).toBe('passed');
    }
    expect(asked).toHaveLength(3);
  });

  it('passes everything and asks nobody where TURNSTILE_* is unset', async () => {
    const check = new BotCheck({ get: () => validateEnv({}) } as unknown as ConfigService<
      { env: EnvConfig },
      true
    >);
    expect(check.siteKey).toBeNull();
    await expect(check.assertPassed(undefined, 'sign_up', null)).resolves.toBeUndefined();
    expect(asked).toEqual([]);
  });
});
