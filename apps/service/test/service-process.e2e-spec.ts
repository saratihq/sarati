import { createServer as createHttpServer } from 'node:http';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { dirname } from 'node:path';

import { freePort, startService, THIS_SERVICE } from './support/service-process';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

/** Boots a service handed first the port `taken` listens on, and checks it came up on a port of its own. */
async function bootsPast(taken: Server): Promise<void> {
  await new Promise<void>((r) => taken.listen(0, '127.0.0.1', r));
  const busy = (taken.address() as AddressInfo).port;
  const ports = [busy];
  const service = await startService(
    { service: THIS_SERVICE, databaseUrl: await createE2eDatabase(ADMIN_URL) },
    () => (ports.length ? Promise.resolve(ports.shift()!) : freePort()),
  );
  try {
    await service.answered;
    const port = Number(new URL(service.base).port);
    expect(port).not.toBe(busy);
    expect((await fetch(`${service.base}/api/health`)).ok).toBe(true);
    expect(await service.listeningPorts()).toContain(port);
  } finally {
    await service.crash();
  }
}

/** The harness that boots a service in a process of its own. */
describe('a spawned service (e2e)', () => {
  it('boots on another port when a process that never answers took the one it was given', async () => {
    const held: Socket[] = [];
    const taken = createServer((socket) => held.push(socket));
    try {
      await bootsPast(taken);
    } finally {
      held.forEach((socket) => socket.destroy());
      await new Promise((r) => taken.close(r));
    }
  }, 120_000);

  it('boots on another port when a process that answers its health check took the one it was given', async () => {
    let asked = 0;
    const taken = createHttpServer((_req, res) => {
      asked++;
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"ok"}');
    });
    try {
      await bootsPast(taken);
      expect(asked).toBeGreaterThan(0);
    } finally {
      taken.closeAllConnections();
      await new Promise((r) => taken.close(r));
    }
  }, 120_000);

  it('fails a boot that answers as soon as it cannot run lsof, naming it, and stops the service', async () => {
    const databaseUrl = await createE2eDatabase(ADMIN_URL);
    const path = process.env.PATH!;
    process.env.PATH = dirname(process.execPath);
    const service = await startService({ service: THIS_SERVICE, databaseUrl, env: { PATH: path } });
    try {
      await expect(service.answered).rejects.toThrow(/lsof/);
      expect(() => process.kill(service.pid, 0)).toThrow('ESRCH');
    } finally {
      process.env.PATH = path;
      await service.crash();
    }
  }, 120_000);
});
