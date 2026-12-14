import { AsyncLocalStorage } from 'node:async_hooks';
import dgram from 'node:dgram';
import dns from 'node:dns';
import { appendFileSync, existsSync, readdirSync, readFileSync, writeSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';

import { ADMIN_URL } from './test-db';

/** One suite's egress: what it reached for that no report has carried yet. */
export interface SuiteEgress {
  testPath: string;
  unreported: string[];
  finished: boolean;
}

/** The guard's process-wide state — every suite in the worker shares it through the `net` module. */
export interface EgressLedger {
  /** The suite whose async context made the call, so a leaked timer is charged to the suite that leaked it. */
  suites: AsyncLocalStorage<SuiteEgress>;
  /** Refusals no suite can report any more, made once the run's spool was read: this process reports them as it exits. */
  strays: string[];
  /** The suites this process ran, in order, so a worker that outlives the run names the suites that could have left it running. */
  ran: string[];
}

/** What the run's processes spooled for its global teardown: egress no suite could report, and workers still running as the run ended. */
export interface Spooled {
  strays: string[];
  held: string[];
}

/** The env var naming the run's spool directory, which its global setup makes and every process of the run inherits. */
export const EGRESS_SPOOL_ENV = 'E2E_EGRESS_SPOOL';

/** How long a suite's handles may take to close once its last hook is done, before what is still open fails it. */
const LEFT_RUNNING_GRACE_MS = 2_000;

const HELD = '.held';

type Fn = (...args: unknown[]) => unknown;
type Check = (self: unknown, args: unknown[]) => string | null;
type Refuse = (target: string) => Error;

const LEDGER = Symbol.for('sarati.e2e.no-egress');
const databaseHost = new URL(ADMIN_URL).hostname.toLowerCase();

const loopback = new net.BlockList();
loopback.addSubnet('127.0.0.0', 8, 'ipv4');
loopback.addAddress('::1', 'ipv6');
const unspecified = new net.BlockList();
unspecified.addAddress('0.0.0.0', 'ipv4');
unspecified.addAddress('::', 'ipv6');

/** The guard's state, installing the guard on first use — once per process, whichever realm asks first. */
export function egressLedger(): EgressLedger {
  const holder = net as unknown as Record<symbol, EgressLedger | undefined>;
  return (holder[LEDGER] ??= install());
}

/** Everything the run's processes spooled into `spool`, each entry naming the process that left it. */
export function readSpool(spool: string): Spooled {
  const spooled: Spooled = { strays: [], held: [] };
  for (const file of readdirSync(spool).sort()) {
    const pid = file.replace(HELD, '');
    const entries = readFileSync(join(spool, file), 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => `${line} (process ${pid})`);
    (file.endsWith(HELD) ? spooled.held : spooled.strays).push(...entries);
  }
  return spooled;
}

/** The report for what the run's processes left behind, or null when they left nothing. */
export function spooledReport({ strays, held }: Spooled): string | null {
  const parts = [
    strayReport(strays),
    held.length === 0
      ? null
      : `e2e workers outlived the run, held by what a suite left running past its end: ${held.join('; ')}`,
  ].filter((part) => part !== null);
  return parts.length === 0 ? null : parts.join('\n');
}

/** How many of each kind of resource keep this process alive: its timers, sockets, servers and child processes among them. */
export function liveResources(): Map<string, number> {
  const counts = new Map<string, number>();
  for (const kind of process.getActiveResourcesInfo()) counts.set(kind, (counts.get(kind) ?? 0) + 1);
  return counts;
}

/** What keeps this process alive beyond `before` once its handles have had {@link LEFT_RUNNING_GRACE_MS} to close, or nothing as soon as they have. */
export async function leftRunning(before: Map<string, number>): Promise<string[]> {
  const giveUp = Date.now() + LEFT_RUNNING_GRACE_MS;
  for (;;) {
    const left = [...liveResources()].flatMap(([kind, n]) =>
      Array<string>(Math.max(0, n - (before.get(kind) ?? 0))).fill(kind),
    );
    if (left.length === 0 || Date.now() >= giveUp) return left;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** The report for refusals no suite could carry, or null when there were none. */
export function strayReport(strays: string[]): string | null {
  if (strays.length === 0) return null;
  return `e2e egress refused: ${strays.join('; ')} — e2e suites must stay on loopback`;
}

/** The error that reports a suite's unreported refusals, or null when it made none. */
export function refusalReport(suite: SuiteEgress): Error | null {
  const targets = [...new Set(suite.unreported.splice(0))];
  if (targets.length === 0) return null;
  return new Error(
    `e2e egress refused: reached for ${targets.join(', ')} — e2e suites must stay on loopback`,
  );
}

/** Drains the running suite's refusals, so a test that provokes one on purpose can assert on it. */
export function takeRefusals(): string[] {
  return egressLedger().suites.getStore()?.unreported.splice(0) ?? [];
}

function bare(host: string): string {
  return host.toLowerCase().replace(/^\[|\]$/g, '');
}

function within(list: net.BlockList, host: string): boolean {
  const address = bare(host);
  const family = net.isIP(address);
  return family !== 0 && list.check(address, family === 4 ? 'ipv4' : 'ipv6');
}

function serverAddress(server: string): string {
  const bracketed = /^\[([^\]]+)\]/.exec(server);
  if (bracketed) return bracketed[1]!;
  return net.isIP(server) ? server : server.replace(/:\d+$/, '');
}

function isLocalName(host: string): boolean {
  const name = bare(host);
  return name === 'localhost' || name === databaseHost;
}

function install(): EgressLedger {
  const ledger: EgressLedger = { suites: new AsyncLocalStorage(), strays: [], ran: [] };
  const spool = process.env[EGRESS_SPOOL_ENV];
  // Synchronous, so an entry is on disk even if the process is killed the moment after.
  const spooled = (suffix: string, entry: string): boolean => {
    if (!spool || !existsSync(spool)) return false;
    appendFileSync(join(spool, `${process.pid}${suffix}`), `${entry}\n`);
    return true;
  };
  const refuse: Refuse = (target) => {
    const suite = ledger.suites.getStore();
    if (suite && !suite.finished) suite.unreported.push(target);
    else {
      const stray = `${target} ${suite ? `after ${suite.testPath} finished` : 'outside any suite'}`;
      if (!spooled('', stray)) ledger.strays.push(stray);
    }
    return Object.assign(
      new Error(`e2e egress refused: ${target} is not loopback — serve a 127.0.0.1 fixture or inject a fake`),
      { code: 'E2E_EGRESS_REFUSED' },
    );
  };
  guardSockets(refuse);
  guardDatagrams(refuse);
  guardDns(refuse);
  // A stray can land after the global teardown read the spool; stderr is async for a pipe, so it is written synchronously.
  process.once('exit', () => {
    const report = strayReport(ledger.strays.splice(0));
    if (report === null) return;
    writeSync(2, `\n${report}\n`);
    process.exitCode = 1;
  });
  // jest SIGTERMs a worker still alive half a second after the run, held by what a suite's own check may not count.
  if (process.send) {
    process.once('SIGTERM', () => {
      spooled(HELD, `the worker that ran ${ledger.ran.join(', ')}`);
      process.exit(1);
    });
  }
  return ledger;
}

function guard(owner: object, name: string, check: Check, promised: boolean, refuse: Refuse): void {
  const methods = owner as Record<string, unknown>;
  const original = methods[name] as Fn;
  const guarded = function (this: unknown, ...args: unknown[]): unknown {
    const target = check(this, args);
    if (target === null) return original.apply(this, args);
    const err = refuse(target);
    if (promised) return Promise.reject(err);
    const callback = args.at(-1);
    if (typeof callback === 'function') process.nextTick(callback, err);
    return undefined;
  };
  // `util.promisify(dns.lookup)` takes its result shape from symbol properties on the original.
  for (const key of Object.getOwnPropertySymbols(original)) {
    Object.defineProperty(guarded, key, Object.getOwnPropertyDescriptor(original, key)!);
  }
  methods[name] = guarded;
}

// A caller's own lookup may answer a local name with an outside address, so the answer is what gets checked.
function answeredWithin(lookup: Fn, accept: (address: string) => boolean, refuse: Refuse): Fn {
  return (hostname: unknown, ...rest: unknown[]) => {
    const callback = rest.pop() as Fn;
    return lookup(hostname, ...rest, (err: unknown, address: unknown, family: unknown) => {
      if (err) return callback(err);
      const answers = Array.isArray(address)
        ? (address as Array<{ address: string }>).map((a) => a.address)
        : [String(address)];
      const outside = answers.find((a) => !accept(a));
      if (outside === undefined) return callback(null, address, family);
      return callback(refuse(`${String(hostname)} → ${outside}`));
    });
  };
}

function guardSockets(refuse: Refuse): void {
  const connect = net.Socket.prototype.connect as unknown as (
    this: net.Socket,
    ...args: unknown[]
  ) => net.Socket;
  net.Socket.prototype.connect = function guardedConnect(this: net.Socket, ...args: unknown[]) {
    const [options, callback] = connectArgs(args);
    if (typeof options.path === 'string' && options.path !== '') return connect.apply(this, args);
    const host = typeof options.host === 'string' && options.host !== '' ? options.host : 'localhost';
    if (within(loopback, host)) return connect.apply(this, args);
    if (bare(host) === 'localhost') {
      const lookup =
        typeof options.lookup === 'function' ? (options.lookup as Fn) : (dns.lookup as unknown as Fn);
      const verified = answeredWithin(lookup, (address) => within(loopback, address), refuse);
      return connect.call(this, { ...options, lookup: verified }, callback);
    }
    if (bare(host) === databaseHost) return connect.apply(this, args);
    const err = refuse(`${host}:${String(options.port)}`);
    process.nextTick(() => this.destroy(err));
    return this;
  };
}

function guardDatagrams(refuse: Refuse): void {
  const local = (address: string): boolean => within(loopback, address) || within(unspecified, address);
  // Node 24 resolves a socket's addresses through an internal default, not `dns.lookup`, so every socket gets a checked lookup.
  const guarded = (type: unknown): unknown => {
    const options: { lookup?: unknown } = typeof type === 'object' && type !== null ? type : { type };
    const lookup =
      typeof options.lookup === 'function' ? (options.lookup as Fn) : (dns.lookup as unknown as Fn);
    return { ...options, lookup: answeredWithin(lookup, local, refuse) };
  };
  const Socket = dgram.Socket as unknown as new (type: unknown, listener?: unknown) => dgram.Socket;
  // `createSocket` constructs the module's own Socket, so both doors route through one guarded constructor.
  class GuardedSocket extends Socket {
    constructor(type: unknown, listener?: unknown) {
      super(guarded(type), listener);
    }
  }
  const exported = dgram as unknown as { Socket: unknown; createSocket: unknown };
  exported.Socket = GuardedSocket;
  exported.createSocket = (type: unknown, listener?: unknown) => new GuardedSocket(type, listener);
}

function guardDns(refuse: Refuse): void {
  // A bind resolves its address too, so the unspecified addresses pass here but never at connect.
  const lookupCheck: Check = (_, [host]) =>
    typeof host !== 'string' ||
    host === '' ||
    isLocalName(host) ||
    within(loopback, host) ||
    within(unspecified, host)
      ? null
      : `${host} (DNS lookup)`;
  guard(dns, 'lookup', lookupCheck, false, refuse);
  guard(dns.promises, 'lookup', lookupCheck, true, refuse);

  const serviceCheck: Check = (_, [address]) =>
    typeof address === 'string' && within(loopback, address)
      ? null
      : `${String(address)} (DNS lookupService)`;
  guard(dns, 'lookupService', serviceCheck, false, refuse);
  guard(dns.promises, 'lookupService', serviceCheck, true, refuse);

  // A query goes to its servers, and the system's own (even a 127.0.0.53 stub) forwards upstream: only a loopback server a test set up is local.
  const systemServers = new Set(dns.getServers());
  const queryCheck =
    (method: string, servers: (self: unknown) => string[]): Check =>
    (self, [name]) =>
      servers(self).every((s) => !systemServers.has(s) && within(loopback, serverAddress(s)))
        ? null
        : `${String(name)} (DNS ${method} via ${servers(self).join(', ')})`;
  const resolverServers = (resolver: unknown): string[] => (resolver as dns.Resolver).getServers();
  for (const method of Object.getOwnPropertyNames(dns.Resolver.prototype)) {
    if (!method.startsWith('resolve') && method !== 'reverse') continue;
    guard(dns, method, queryCheck(method, dns.getServers), false, refuse);
    guard(dns.promises, method, queryCheck(method, dns.promises.getServers), true, refuse);
    guard(dns.Resolver.prototype, method, queryCheck(method, resolverServers), false, refuse);
    guard(dns.promises.Resolver.prototype, method, queryCheck(method, resolverServers), true, refuse);
  }
}

// `net.connect` hands `Socket#connect` its normalized `[options, cb]` pair; the other forms are Node's own overloads.
function connectArgs(args: unknown[]): [Record<string, unknown>, unknown] {
  const [first, second, third] = args;
  if (Array.isArray(first)) return [first[0] as Record<string, unknown>, first[1]];
  if (typeof first === 'object' && first !== null) return [first as Record<string, unknown>, second];
  if (typeof first === 'string' && Number.isNaN(Number(first))) return [{ path: first }, second];
  return typeof second === 'string' ? [{ port: first, host: second }, third] : [{ port: first }, second];
}
