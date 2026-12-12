import { execFile, spawn } from 'node:child_process';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';

/** This build's `apps/service`. */
export const THIS_SERVICE = join(__dirname, '..', '..');

/** A loopback port nothing listens on. */
export async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
  const { port } = probe.address() as AddressInfo;
  await new Promise((r) => probe.close(r));
  return port;
}

// lsof exits non-zero, failing the read, when the process listens on nothing.
async function tcpPortsListenedOnBy(pid: number | undefined): Promise<number[]> {
  const { stdout } = await promisify(execFile)('lsof', [
    '-nP',
    '-a',
    '-p',
    String(pid),
    '-iTCP',
    '-sTCP:LISTEN',
    '-Fn',
  ]);
  const ports = stdout
    .split('\n')
    .filter((line) => line.startsWith('n'))
    .map((line) => Number(line.slice(line.lastIndexOf(':') + 1)));
  return [...new Set(ports)].sort((a, b) => a - b);
}

const answering = (base: string): Promise<boolean> =>
  fetch(`${base}/api/health`, { signal: AbortSignal.timeout(5_000) }).then(
    (res) => res.ok,
    () => false,
  );

/** The pino lines of a service's log, without the plain-text lines DBOS writes beside them. */
export function pinoLines<T>(log: string): T[] {
  return log
    .split('\n')
    .filter((line) => line.startsWith('{"level":'))
    .map((line) => JSON.parse(line) as T);
}

const LOG_WAIT_MS = 10_000;

const holds = (log: string, pattern: string | RegExp): boolean =>
  typeof pattern === 'string' ? log.includes(pattern) : log.search(pattern) !== -1;

/** A service in a process of its own. */
export interface ServiceProcess {
  /** Where it answers, `http://127.0.0.1:<port>`. */
  base: string;
  /** Its process id. */
  pid: number;
  /** What of its output has reached this process: all of it only once `crash()` or `terminate()` has resolved. */
  log(): string;
  /** Resolves once its log holds `pattern`, or fails after 10 s naming it and the log's tail. */
  logged(pattern: string | RegExp): Promise<void>;
  /** Every TCP port the process listens on, on any interface. */
  listeningPorts(): Promise<number[]>;
  /** Kill it with SIGKILL, as a crash would, and wait for it to be gone. */
  crash(): Promise<void>;
  /** Send it SIGTERM, as a container stop does; resolves once it has exited. */
  terminate(): Promise<void>;
}

interface ServiceOptions {
  service: string;
  databaseUrl: string;
  earlier?: boolean;
  /** Boots through `test/golden/r0-boot.ts` with this model behind the agent node: one that calls a tool every turn. */
  model?: 'tool-every-turn';
  env?: Record<string, string>;
  /** On Linux, pins it to one CPU (`taskset -c 0`, which execs it, keeping its pid); elsewhere ignored. */
  oneCpu?: boolean;
}

/**
 * Boot the `apps/service` at `service` on `databaseUrl`, DBOS on and mock auth, and wait for it to answer. An `earlier`
 * build boots through `test/golden/r0-boot.ts`, with a scripted model behind its agent node.
 */
export async function bootService(opts: ServiceOptions): Promise<ServiceProcess> {
  const service = await startService(opts);
  await service.answered;
  return service;
}

/** How many ports a boot tries: one another process took between the probe and the bind is replaced. */
const BIND_ATTEMPTS = 5;

/**
 * {@link bootService} without waiting: `answered` settles once it answers, or rejects if it never does. A boot that
 * dies on EADDRINUSE starts again on the next port `nextPort` gives.
 */
export async function startService(
  opts: ServiceOptions,
  nextPort: () => Promise<number> = freePort,
): Promise<ServiceProcess & { answered: Promise<void> }> {
  const entry = opts.earlier || opts.model ? join(__dirname, '..', 'golden', 'r0-boot.ts') : 'src/main.ts';
  const node = [process.execPath, '-r', 'ts-node/register/transpile-only', entry];
  const [command, ...args] =
    opts.oneCpu && process.platform === 'linux' ? ['taskset', '-c', '0', ...node] : node;
  const launch = (port: number) => {
    const child = spawn(command!, args, {
      cwd: opts.service,
      env: {
        ...process.env,
        GOLDEN_R0: opts.service,
        DATABASE_URL: opts.databaseUrl,
        DBOS_SYSTEM_DATABASE_URL: '',
        PORT: String(port),
        MOCK_AUTH: 'true',
        PGBOSS_ENABLED: 'false',
        DBOS_ENABLED: 'true',
        THROTTLE_LIMIT: '10000',
        ORCHESTR_HTTP_ALLOWED_HOSTS: '127.0.0.1',
        ...(opts.model ? { GOLDEN_MODEL: opts.model } : {}),
        ...opts.env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const run = { port, child, log: '', exited: new Promise((r) => child.once('close', r)) };
    child.stdout.on('data', (chunk: Buffer) => (run.log += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (run.log += chunk.toString()));
    return run;
  };
  let run = launch(await nextPort());
  const service: ServiceProcess = {
    base: `http://127.0.0.1:${run.port}`,
    pid: run.child.pid!,
    log: () => run.log,
    logged: async (pattern) => {
      const deadline = Date.now() + LOG_WAIT_MS;
      while (!holds(run.log, pattern)) {
        if (Date.now() >= deadline) {
          const what = typeof pattern === 'string' ? JSON.stringify(pattern) : String(pattern);
          throw new Error(`the service never logged ${what} in ${LOG_WAIT_MS} ms\n${run.log.slice(-4_000)}`);
        }
        await new Promise((r) => setTimeout(r, 25));
      }
    },
    listeningPorts: () => tcpPortsListenedOnBy(run.child.pid),
    crash: async () => {
      if (run.child.exitCode === null) run.child.kill('SIGKILL');
      await run.exited;
    },
    terminate: async () => {
      if (run.child.exitCode === null) run.child.kill('SIGTERM');
      await run.exited;
    },
  };
  const answered = (async () => {
    let attempts = 1;
    for (let i = 0; i < 900; i++) {
      if (run.child.exitCode !== null) {
        await run.exited;
        if (!run.log.includes('EADDRINUSE') || attempts === BIND_ATTEMPTS) {
          throw new Error(`the service exited as it booted\n${run.log.slice(-4_000)}`);
        }
        attempts++;
        run = launch(await nextPort());
        Object.assign(service, { base: `http://127.0.0.1:${run.port}`, pid: run.child.pid! });
        continue;
      }
      if (await answering(service.base)) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    await service.crash();
    throw new Error(`the service never answered\n${run.log.slice(-4_000)}`);
  })();
  answered.catch(() => undefined);
  return Object.assign(service, { answered });
}
