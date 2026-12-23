import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { Agent, errors, getGlobalDispatcher, setGlobalDispatcher } from 'undici';

import { BoundedRequestError, boundedRequest } from './bounded-request';

const LIMITS = { timeoutMs: 300, maxBytes: 1024 };

describe('a bounded request', () => {
  let server: Server;
  let base = '';
  const open = new Set<ServerResponse>();

  beforeAll(async () => {
    server = createServer((req, res) => {
      open.add(res);
      res.on('close', () => open.delete(res));
      if (req.url === '/quick') {
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
        return;
      }
      if (req.url === '/hang-up') {
        req.resume().on('end', () => req.socket.destroy());
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === '/large') {
        res.end('x'.repeat(LIMITS.maxBytes + 1));
        return;
      }
      if (req.url === '/broken') {
        res.write('{"ok":', () => req.socket.destroy());
        return;
      }
      res.write('{"ok":');
      // A byte every 100 ms: never idle long enough for an idle timer, never done.
      const drip = setInterval(() => res.write(' '), 100);
      res.on('close', () => clearInterval(drip));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    for (const res of open) res.destroy();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('answers within its time', async () => {
    const unhurried = { ...LIMITS, timeoutMs: 10_000 };
    const answer = await boundedRequest(`${base}/quick`, { method: 'GET', headers: {} }, unhurried);
    expect([answer.status, answer.json]).toEqual([200, { ok: true }]);
  });

  it('gives up on an answer that trickles past its time, however steadily it arrives', async () => {
    const began = Date.now();
    const asked = boundedRequest(`${base}/trickle?secret=x`, { method: 'GET', headers: {} }, LIMITS);
    await expect(asked).rejects.toThrow(BoundedRequestError);
    await expect(asked).rejects.toThrow(`${base}/trickle did not answer within 0.3 s`);
    expect(Date.now() - began).toBeLessThan(1_500);
  });

  describe('that got no usable answer says whether it certainly never left', () => {
    const failing = async (url: string, limits = { ...LIMITS, timeoutMs: 10_000 }) => {
      const err = await boundedRequest(url, { method: 'POST', headers: {}, body: '{}' }, limits).catch(
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(BoundedRequestError);
      return (err as BoundedRequestError).neverSent;
    };
    const closedPort = async (): Promise<number> => {
      const gone = createServer();
      await new Promise<void>((resolve) => gone.listen(0, '127.0.0.1', resolve));
      const { port } = gone.address() as AddressInfo;
      await new Promise((resolve) => gone.close(resolve));
      return port;
    };

    it('where nothing listens, at one address or at each of several', async () => {
      const port = await closedPort();
      expect(await failing(`http://127.0.0.1:${port}/`)).toBe(true);
      expect(await failing(`http://localhost:${port}/`)).toBe(true);
    });

    it('where the name is not found', async () => {
      expect(await failing('http://nowhere.invalid/')).toBe(true);
    });

    it('where connecting took too long', async () => {
      const usual = getGlobalDispatcher();
      setGlobalDispatcher(
        new Agent({
          connect: (_, done) => done(new errors.ConnectTimeoutError('Connect Timeout Error'), null),
        }),
      );
      try {
        expect(await failing(`${base}/quick`)).toBe(true);
      } finally {
        setGlobalDispatcher(usual);
      }
    });

    it.each(['/hang-up', '/broken', '/large'])('but not once it was heard, as at %s', async (path) => {
      expect(await failing(`${base}${path}`)).toBe(false);
    });

    it('nor when its own time was up', async () => {
      expect(await failing(`${base}/trickle`, LIMITS)).toBe(false);
    });
  });
});
