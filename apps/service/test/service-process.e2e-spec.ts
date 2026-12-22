import { createServer as createHttpServer } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { dirname } from 'node:path';

import { Client } from 'pg';

import { holdPort, startService, THIS_SERVICE } from './support/service-process';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

/** The harness that boots a service in a process of its own. */
describe('a spawned service (e2e)', () => {
  it('has no address while it boots, however long that takes, then the one it listens on, from its first start', async () => {
    const databaseUrl = await createE2eDatabase(ADMIN_URL);
    const holder = new Client({ connectionString: databaseUrl });
    await holder.connect();
    await holder.query('BEGIN');
    await holder.query('LOCK TABLE runtime_runs IN ACCESS EXCLUSIVE MODE');
    const service = startService({ service: THIS_SERVICE, databaseUrl });
    try {
      await waitsOnALock(holder, 'runtime_runs');
      expect(() => service.base).toThrow('no address before it answers');
      expect(await service.listeningPorts()).toEqual([]);
      const { pid } = service;
      await holder.query('ROLLBACK');
      await service.answered;
      expect((await fetch(`${service.base}/api/health`)).ok).toBe(true);
      expect(await service.listeningPorts()).toEqual([Number(new URL(service.base).port)]);
      expect(service.pid).toBe(pid);
    } finally {
      await service.crash();
      await holder.end();
    }
  }, 120_000);

  it('a port held for a server to come is given to no other, and is that server’s from then until it closes', async () => {
    const held = await holdPort();
    const listensOn = (port: number): Promise<string> =>
      new Promise((resolve) => {
        const other = createServer();
        other.once('error', (err: NodeJS.ErrnoException) => resolve(err.code!));
        other.listen(port, '127.0.0.1', () => other.close(() => resolve('listened')));
      });
    expect(await listensOn(held.port)).toBe('EADDRINUSE');

    const server = createHttpServer((_req, res) => res.end('mine'));
    try {
      const handed = held.handTo(server);
      // At once: a port let go first would be free for a moment.
      expect(server.listening).toBe(true);
      await handed;
      expect((server.address() as AddressInfo).port).toBe(held.port);
      expect(await (await fetch(`http://127.0.0.1:${held.port}/`)).text()).toBe('mine');
      expect(await listensOn(held.port)).toBe('EADDRINUSE');
    } finally {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
    expect(await listensOn(held.port)).toBe('listened');
  });

  it('fails a boot as soon as it cannot run lsof, naming it, and stops the service', async () => {
    const databaseUrl = await createE2eDatabase(ADMIN_URL);
    const path = process.env.PATH!;
    process.env.PATH = dirname(process.execPath);
    const service = startService({ service: THIS_SERVICE, databaseUrl, env: { PATH: path } });
    try {
      await expect(service.answered).rejects.toThrow(/lsof/);
      expect(() => process.kill(service.pid, 0)).toThrow('ESRCH');
    } finally {
      process.env.PATH = path;
      await service.crash();
    }
  }, 120_000);
});

/** Resolves once somebody waits for a lock on `table`; pg_locks is live even inside the transaction that holds it. */
async function waitsOnALock(db: Client, table: string): Promise<void> {
  for (let i = 0; i < 600; i++) {
    const { rows } = await db.query(`SELECT 1 FROM pg_locks WHERE NOT granted AND relation = $1::regclass`, [
      table,
    ]);
    if (rows.length > 0) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('nothing ever waited on the lock');
}
