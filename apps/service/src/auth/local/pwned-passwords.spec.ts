import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { Logger } from '@nestjs/common';

import { breachCountIn, PWNED_PAUSE_MS, PwnedPasswords, rangeOf } from './pwned-passwords';

// SHA-1("password1234") = E6B6AFBD6D76BB5D2041542D7D2E3FAC5BB05593.
const PASSWORD = 'password1234';
const SUFFIX = 'FBD6D76BB5D2041542D7D2E3FAC5BB05593';

describe('the online breached-password check', () => {
  let server: Server;
  let base = '';
  let reply: { status: number; body: string } = { status: 200, body: '' };
  let trickle = false;
  const asked: { path: string; padding: string | undefined }[] = [];
  let warn: jest.SpyInstance;

  beforeAll(async () => {
    server = createServer((req, res) => {
      asked.push({ path: req.url ?? '', padding: req.headers['add-padding'] as string | undefined });
      res.writeHead(reply.status, { 'content-type': 'text/plain' });
      if (!trickle) {
        res.end(reply.body);
        return;
      }
      const drip = setInterval(() => res.write('0018A45C4D1DEF81644B54AB7F969B88D65:0\r\n'), 300);
      res.on('close', () => clearInterval(drip));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  beforeEach(() => {
    asked.length = 0;
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    warn.mockRestore();
    jest.useRealTimers();
    trickle = false;
  });

  it('sends only the first five hex digits of the SHA-1', () => {
    expect(rangeOf(PASSWORD)).toEqual({ prefix: 'E6B6A', suffix: SUFFIX });
  });

  it('counts the suffix in a range answer in either case, a padding line as none, and refuses anything else', () => {
    expect(breachCountIn(`0018A45C4D1DEF81644B54AB7F969B88D65:1\r\n${SUFFIX}:240\r\n`, SUFFIX)).toBe(240);
    expect(breachCountIn(`${SUFFIX.toLowerCase()}:3`, SUFFIX)).toBe(3);
    expect(breachCountIn(`${SUFFIX}:0\n`, SUFFIX)).toBe(0);
    expect(breachCountIn('', SUFFIX)).toBe(0);
    expect(() => breachCountIn('<html>blocked</html>', SUFFIX)).toThrow();
  });

  it('asks the range of the prefix alone, padded, and finds a hit and a miss', async () => {
    const check = new PwnedPasswords(base);
    reply = { status: 200, body: `${SUFFIX}:12\r\n0018A45C4D1DEF81644B54AB7F969B88D65:0\r\n` };
    expect(await check.includes(PASSWORD)).toBe(true);
    reply = { status: 200, body: `${SUFFIX}:0\r\n` };
    expect(await check.includes(PASSWORD)).toBe(false);
    expect(asked).toEqual([
      { path: '/range/E6B6A', padding: 'true' },
      { path: '/range/E6B6A', padding: 'true' },
    ]);
  });

  it('fails open on an outage, rests for ten minutes, and warns once without the prefix', async () => {
    jest.useFakeTimers({
      doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'queueMicrotask'],
    });
    const check = new PwnedPasswords(base);
    reply = { status: 503, body: 'down' };
    expect(await check.includes(PASSWORD)).toBe(false);
    reply = { status: 200, body: `${SUFFIX}:12\r\n` };
    expect(await check.includes(PASSWORD)).toBe(false);
    expect(asked).toHaveLength(1);
    expect(warn.mock.calls.map(([line]) => String(line))).toEqual([
      expect.stringMatching(
        /^The online breached-password check at http:\/\/127\.0\.0\.1:\d+\/ failed \(it answered 503\)/,
      ),
    ]);
    expect(String(warn.mock.calls[0]![0])).not.toContain('E6B6A');
    jest.advanceTimersByTime(PWNED_PAUSE_MS);
    expect(await check.includes(PASSWORD)).toBe(true);
    reply = { status: 200, body: 'not a range' };
    expect(await check.includes(PASSWORD)).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('gives up on an answer still trickling in after two seconds, and rests as for an outage', async () => {
    const check = new PwnedPasswords(base);
    trickle = true;
    const began = Date.now();
    expect(await check.includes(PASSWORD)).toBe(false);
    expect(Date.now() - began).toBeLessThan(3_000);
    expect(await check.includes(PASSWORD)).toBe(false);
    expect(asked).toHaveLength(1);
    expect(warn.mock.calls.map(([line]) => String(line))).toEqual([
      expect.stringMatching(
        /failed \(http:\/\/127\.0\.0\.1:\d+\/range\/<prefix> did not answer within 2 s\)/,
      ),
    ]);
  });

  it('asks nobody where it is off', async () => {
    expect(await new PwnedPasswords(null).includes(PASSWORD)).toBe(false);
    expect(asked).toEqual([]);
  });
});
