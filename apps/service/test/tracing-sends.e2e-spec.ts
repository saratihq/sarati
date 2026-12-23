import { once } from 'node:events';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { hostname, userInfo } from 'node:os';

import { SHUTDOWN_WAIT_MS } from '../src/common/shutdown-deadline';
import { bootService, pinoLines, THIS_SERVICE, type ServiceProcess } from './support/service-process';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

/** What a collector on this machine was sent, byte for byte, answered with `status`, or never when it has none. */
class Collector {
  readonly deliveries: { url: string; headers: IncomingHttpHeaders; body: Buffer }[] = [];
  private readonly server: Server;

  constructor(status?: number) {
    this.server = createServer((req, res) => {
      const parts: Buffer[] = [];
      req.on('data', (part: Buffer) => parts.push(part));
      req.on('end', () => {
        this.deliveries.push({ url: req.url!, headers: req.headers, body: Buffer.concat(parts) });
        if (status) res.writeHead(status).end('key-7-answer');
      });
    });
  }

  async listen(): Promise<number> {
    await once(this.server.listen(0, '127.0.0.1'), 'listening');
    return (this.server.address() as AddressInfo).port;
  }

  close(): void {
    this.server.close();
    this.server.closeAllConnections();
  }
}

describe('what tracing sends (e2e, spawned service, a collector on this machine)', () => {
  let databaseUrl: string;
  let service: ServiceProcess | undefined;
  let collector: Collector | undefined;

  beforeAll(async () => {
    databaseUrl = await createE2eDatabase(ADMIN_URL);
  }, 60_000);
  afterEach(async () => {
    await service?.crash();
    collector?.close();
  });

  /** Boots the service with the collector as its receiver, has it make one entry full of secrets, and stops it. */
  async function entryThenStop(
    status?: number,
    ...alsoLoaded: string[]
  ): Promise<{ log: string; stopMs: number }> {
    collector = new Collector(status);
    const port = await collector.listen();
    service = await bootService({
      service: THIS_SERVICE,
      databaseUrl,
      preload: ['secret-entry', ...alsoLoaded],
      env: {
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: '',
        OTEL_EXPORTER_OTLP_ENDPOINT: `http://someone:key-7-password@127.0.0.1:${port}/key-7-path`,
        OTEL_EXPORTER_OTLP_HEADERS: 'x-dataset=key-7-dataset',
        OTEL_RESOURCE_ATTRIBUTES: 'team=key-7-team',
      },
    });
    process.kill(service.pid, 'SIGWINCH');
    await service.logged(/^entry made$/m);
    const asked = Date.now();
    await service.terminate();
    return { log: service.log(), stopMs: Date.now() - asked };
  }

  const said = (log: string): string[] =>
    pinoLines<{ context?: string; msg: string }>(log).flatMap((line) =>
      line.context === 'Tracing' ? [line.msg] : [],
    );

  it('holds none of the secrets an entry was made with, nor anything about the machine', async () => {
    const { log } = await entryThenStop(200);
    expect(collector!.deliveries).toHaveLength(1);
    const { url, headers, body } = collector!.deliveries[0]!;
    const sent = body.toString('utf8');
    expect(sent).toContain('SELECT seen FROM t WHERE a = ? AND b = ? AND c = ?');
    expect(sent).toContain('sarati-service');
    for (const secret of ['key-7', hostname(), userInfo().username, process.execPath, 'src/main']) {
      expect([secret, sent.includes(secret)]).toEqual([secret, false]);
    }
    // The person running Sarati set these for the receiver, and only it gets them.
    expect(url).toBe('/key-7-path/v1/traces');
    expect(headers['x-dataset']).toBe('key-7-dataset');
    expect(headers.authorization).toBe(`Basic ${Buffer.from('someone:key-7-password').toString('base64')}`);
    expect(said(log)).toEqual([]);
    expect(log).not.toContain('key-7');
  }, 120_000);

  it.each<[string, number | undefined, string]>([
    ['refuses', 401, ' (last reason: 401)'],
    ['is out of order', 503, ''],
    ['never answers', undefined, ''],
  ])(
    'is counted and named in the log when the receiver %s, and never holds up a stop',
    async (_, status, why) => {
      const { log, stopMs } = await entryThenStop(status, 'stuck-thread-pool');
      expect(collector!.deliveries.length).toBeGreaterThan(0);
      expect(said(log)).toEqual([
        `Tracing entries lost: 1, made in the same time: 1. Queue full: 0, not delivered: 1${why}.`,
      ]);
      expect(log).not.toContain('key-7');
      expect(stopMs).toBeLessThan(SHUTDOWN_WAIT_MS / 2);
    },
    120_000,
  );
});
