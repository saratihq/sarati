import { execFile, spawn } from 'node:child_process';
import { createServer, type AddressInfo, type Server } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';

/** This build's `apps/service`. */
export const THIS_SERVICE = join(__dirname, '..', '..');

/** A loopback port that refuses every connection: below every ephemeral range, privileged on Linux, and not one fetch blocks. */
export const REFUSING_PORT = 2;

/** How long a container stop gives the service to exit before it kills it: Docker's default, which a stop must end inside. */
const STOP_GRACE_MS = 10_000;

/** The longest a stop may take under test: a second inside the grace, so the work after its 8 s deadline keeps headroom under more load. */
export const STOP_BOUND_MS = STOP_GRACE_MS - 1_000;

/** A loopback port known before the server that will answer on it exists. */
export interface HeldPort {
  port: number;
  /** Hands the listening socket itself to `server`, so the port is never free in between. */
  handTo(server: Server): Promise<void>;
}

/** Listens on a port until its server takes it over: one only looked up and let go can be given to another process first. */
export async function holdPort(): Promise<HeldPort> {
  const holder = createServer();
  await new Promise<void>((r) => holder.listen(0, '127.0.0.1', r));
  return {
    port: (holder.address() as AddressInfo).port,
    handTo: (server) => new Promise((r) => server.listen(holder, r)),
  };
}

/** lsof's exit status when it lists nothing, as for a process that listens on no port. */
const LISTS_NOTHING = 1;

async function tcpPortsListenedOnBy(pid: number | undefined): Promise<number[]> {
  const listed = await promisify(execFile)(
    'lsof',
    ['-nP', '-a', '-p', String(pid), '-iTCP', '-sTCP:LISTEN', '-Fn'],
    // The suite's own environment, which jest keeps apart from the one node:child_process reads by default.
    { env: process.env },
  ).catch((err: unknown) => {
    if ((err as { code?: unknown }).code === LISTS_NOTHING) return { stdout: '' };
    throw err;
  });
  const ports = listed.stdout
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
  /** Where it answers, `http://127.0.0.1:<port>`; throws until it does, since it has no port before. */
  readonly base: string;
  /** Its process id. */
  pid: number;
  /** What of its output has reached this process: all of it only once `crash()` or `terminate()` has resolved. */
  log(): string;
  /** Resolves once its log holds `pattern`, or fails after 10 s naming it and the log's tail. */
  logged(pattern: string | RegExp): Promise<void>;
  /** Every TCP port the process listens on, on any interface. */
  listeningPorts(): Promise<number[]>;
  /** Its exit code once it has exited, null while it runs or when a signal ended it. */
  exitCode(): number | null;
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
  /** The port it asks for, which may be in use; absent, it listens on one of its own. */
  port?: number;
  /** A module of `test/support` loaded before the service. */
  preload?: string;
  /** On Linux, pins it to one CPU (`taskset -c 0`, which execs it, keeping its pid); elsewhere ignored. */
  oneCpu?: boolean;
}

/**
 * Boot the `apps/service` at `service` on `databaseUrl`, DBOS on and mock auth, and wait for it to answer. An `earlier`
 * build boots through `test/golden/r0-boot.ts`, with a scripted model behind its agent node.
 */
export async function bootService(opts: ServiceOptions): Promise<ServiceProcess> {
  const service = startService(opts);
  await service.answered;
  return service;
}

/** {@link bootService} without waiting: `answered` settles once it answers, or rejects if it never does. */
export function startService(opts: ServiceOptions): ServiceProcess & { answered: Promise<void> } {
  const entry = opts.earlier || opts.model ? join(__dirname, '..', 'golden', 'r0-boot.ts') : 'src/main.ts';
  const preload = [opts.port ? undefined : 'any-port', opts.preload]
    .filter((name) => name !== undefined)
    .flatMap((name) => ['-r', join(__dirname, name)]);
  const node = [process.execPath, '-r', 'ts-node/register/transpile-only', ...preload, entry];
  const [command, ...args] =
    opts.oneCpu && process.platform === 'linux' ? ['taskset', '-c', '0', ...node] : node;
  const child = spawn(command!, args, {
    cwd: opts.service,
    env: {
      ...process.env,
      GOLDEN_R0: opts.service,
      DATABASE_URL: opts.databaseUrl,
      DBOS_SYSTEM_DATABASE_URL: '',
      // Without a `port`, named only for its config: `any-port` has it listen on one of its own.
      PORT: String(opts.port ?? 1),
      LISTEN_HOST: '127.0.0.1',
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
  let log = '';
  const exited = new Promise((r) => child.once('close', r));
  child.stdout.on('data', (chunk: Buffer) => (log += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (log += chunk.toString()));
  let base: string | undefined;
  const service = {
    get base() {
      if (!base) throw new Error('the service has no address before it answers');
      return base;
    },
    pid: child.pid!,
    log: () => log,
    logged: async (pattern: string | RegExp) => {
      const deadline = Date.now() + LOG_WAIT_MS;
      while (!holds(log, pattern)) {
        if (Date.now() >= deadline) {
          const what = typeof pattern === 'string' ? JSON.stringify(pattern) : String(pattern);
          throw new Error(`the service never logged ${what} in ${LOG_WAIT_MS} ms\n${log.slice(-4_000)}`);
        }
        await new Promise((r) => setTimeout(r, 25));
      }
    },
    listeningPorts: () => tcpPortsListenedOnBy(child.pid),
    exitCode: () => child.exitCode,
    crash: async () => {
      if (child.exitCode === null) child.kill('SIGKILL');
      await exited;
    },
    terminate: async () => {
      if (child.exitCode === null) child.kill('SIGTERM');
      await exited;
    },
  };
  const answered = (async () => {
    for (let i = 0; i < 900; i++) {
      if (child.exitCode !== null || child.signalCode !== null) {
        await exited;
        throw new Error(`the service exited as it booted\n${log.slice(-4_000)}`);
      }
      // An earlier build can listen on a second port, its DBOS admin server's.
      for (const port of await service.listeningPorts()) {
        const at = `http://127.0.0.1:${port}`;
        if (await answering(at)) {
          base = at;
          return;
        }
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`the service never answered\n${log.slice(-4_000)}`);
  })().catch(async (err: unknown) => {
    await service.crash();
    throw err;
  });
  answered.catch(() => undefined);
  return Object.assign(service, { answered });
}
