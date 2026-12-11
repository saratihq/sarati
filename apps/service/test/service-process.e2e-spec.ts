import { createServer, type AddressInfo, type Socket } from 'node:net';

import { freePort, startService, THIS_SERVICE } from './support/service-process';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

/** The harness that boots a service in a process of its own. */
describe('a spawned service (e2e)', () => {
  it('boots on another port when a process that never answers took the one it was given', async () => {
    const held: Socket[] = [];
    const taken = createServer((socket) => held.push(socket));
    await new Promise<void>((r) => taken.listen(0, r));
    const busy = (taken.address() as AddressInfo).port;
    const ports = [busy];
    const service = await startService(
      { service: THIS_SERVICE, databaseUrl: await createE2eDatabase(ADMIN_URL) },
      () => (ports.length ? Promise.resolve(ports.shift()!) : freePort()),
    );
    try {
      await service.answered;
      expect(Number(new URL(service.base).port)).not.toBe(busy);
      expect((await fetch(`${service.base}/api/health`)).ok).toBe(true);
      expect(await service.listeningPorts()).toContain(Number(new URL(service.base).port));
    } finally {
      await service.crash();
      held.forEach((socket) => socket.destroy());
      await new Promise((r) => taken.close(r));
    }
  }, 120_000);
});
