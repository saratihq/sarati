import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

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
      res.writeHead(200, { 'content-type': 'application/json' });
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
});
