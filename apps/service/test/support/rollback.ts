import { execFile } from 'node:child_process';
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { Client } from 'pg';

import { runBuild } from './earlier-build';
import { bootService, THIS_SERVICE, type ServiceProcess } from './service-process';
import { ADMIN_URL, createE2eDatabase } from './test-db';

/** The user every request runs as under mock auth. */
export const MOCK_USER_ID = '00000000-0000-0000-0000-000000000001';

/** A run as `runtime_runs` keeps it. */
export interface RunRow {
  run_id: string;
  status: string;
  error: string | null;
  finished_at: Date | null;
  decided_by: string | null;
}

/** One suite's database, which this build and an earlier one boot on in turn, and a loopback fixture beside them. */
export interface RollbackSuite {
  /** Boot this build, or the earlier one, as the suite's service. */
  boot: (build: 'this' | 'earlier', env?: Record<string, string>) => Promise<ServiceProcess>;
  /** Run this build's or the earlier one's `db:migrate` on the database, as its image does before it starts, answering with what it printed. */
  migrate: (build: 'this' | 'earlier') => Promise<string>;
  /** Run this build's or the earlier one's operator CLI `script` on the database with `env`, `input` on its stdin: its exit code and what it printed. */
  cli: (
    build: 'this' | 'earlier',
    script: string,
    args: string[],
    opts: { input?: string; env?: Record<string, string> },
  ) => Promise<{ code: number; out: string }>;
  /** The app database. */
  db: () => Client;
  /** A new connection to DBOS's system database, there once a build has booted, for the caller to end. */
  systemDb: () => Promise<Client>;
  /** The fixture's address for `path`. */
  fixtureUrl: (path: string) => string;
  /** POST `body` as JSON to `path` on the service booted last. */
  post: (path: string, body: unknown) => Promise<Response>;
  /** Read every 100ms until `done` holds, at most `tries` times, failing with `what` and the tail of the service's log. */
  eventually: <T>(
    read: () => Promise<T>,
    done: (value: T) => boolean,
    what: string,
    tries?: number,
  ) => Promise<T>;
  /** Every run, by its run id. */
  runs: () => Promise<Record<string, RunRow>>;
  /** Every DBOS workflow's status, by the run id it runs. */
  workflows: () => Promise<Record<string, string>>;
}

/** A {@link RollbackSuite} going back to the build at `sha`, its fixture answering with `onRequest`, on a new database as the build it `startsOn` makes one. */
export function rollbackSuite(
  sha: string,
  onRequest: RequestListener,
  { startsOn = 'this' }: { startsOn?: 'this' | 'earlier' } = {},
): RollbackSuite {
  let earlier = '';
  let databaseUrl = '';
  let db: Client | undefined;
  let dbos: Client | undefined;
  let service: ServiceProcess | undefined;
  // One a failed test left running would keep Jest from ever ending.
  const booted: ServiceProcess[] = [];
  const fixture = createServer(onRequest);

  beforeAll(async () => {
    earlier = await runBuild(sha);
    const maker = startsOn === 'this' ? THIS_SERVICE : earlier;
    databaseUrl = await createE2eDatabase(ADMIN_URL, join(maker, 'db', 'schema.sql'));
    db = new Client({ connectionString: databaseUrl });
    await db.connect();
    await new Promise<void>((r) => fixture.listen(0, '127.0.0.1', r));
  }, 300_000);

  afterAll(async () => {
    await Promise.all(booted.map((one) => one.crash()));
    await dbos?.end();
    await db?.end();
    fixture.closeAllConnections();
    await new Promise((r) => fixture.close(r));
  }, 60_000);

  const eventually = async <T>(
    read: () => Promise<T>,
    done: (value: T) => boolean,
    what: string,
    tries = 300,
  ): Promise<T> => {
    for (let i = 0; i < tries; i++) {
      const value = await read().catch(() => undefined);
      if (value !== undefined && done(value)) return value;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`never saw ${what}\n${service?.log().slice(-4_000) ?? ''}`);
  };

  return {
    boot: async (build, env) => {
      const which = build === 'this' ? { service: THIS_SERVICE } : { service: earlier, earlier: true };
      service = await bootService({ ...which, databaseUrl, env });
      booted.push(service);
      dbos ??= await connectSystemDatabase(databaseUrl);
      return service;
    },
    migrate: async (build) => {
      const { stdout, stderr } = await promisify(execFile)(process.execPath, ['scripts/migrate-db.mjs'], {
        cwd: build === 'this' ? THIS_SERVICE : earlier,
        env: { ...process.env, DATABASE_URL: databaseUrl },
      });
      return `${stdout}${stderr}`;
    },
    cli: (build, script, args, { input = '', env = {} }) =>
      new Promise((resolve) => {
        const child = execFile(
          process.execPath,
          ['-r', 'ts-node/register/transpile-only', `src/scripts/${script}`, ...args],
          {
            cwd: build === 'this' ? THIS_SERVICE : earlier,
            env: { PATH: process.env.PATH, DATABASE_URL: databaseUrl, ...env },
          },
          (error, stdout, stderr) =>
            resolve({
              code: error ? Number((error as { code?: number }).code ?? 1) : 0,
              out: stdout + stderr,
            }),
        );
        child.stdin?.end(input);
      }),
    db: () => db!,
    systemDb: () => connectSystemDatabase(databaseUrl),
    fixtureUrl: (path) => `http://127.0.0.1:${(fixture.address() as AddressInfo).port}${path}`,
    post: (path, body) =>
      fetch(`${service!.base}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    eventually,
    runs: async () => {
      const { rows } = await db!.query<RunRow>(
        `SELECT run_id, status, error, finished_at, decided_by FROM runtime_runs ORDER BY run_id`,
      );
      return Object.fromEntries(rows.map((r) => [r.run_id, r]));
    },
    workflows: async () => {
      const { rows } = await dbos!.query<{ workflow_uuid: string; status: string }>(
        `SELECT workflow_uuid, status FROM dbos.workflow_status`,
      );
      return Object.fromEntries(rows.map((r) => [r.workflow_uuid.slice(MOCK_USER_ID.length + 1), r.status]));
    },
  };
}

async function connectSystemDatabase(databaseUrl: string): Promise<Client> {
  const url = new URL(databaseUrl);
  url.pathname = `${url.pathname}_dbos`;
  const dbos = new Client({ connectionString: url.toString() });
  await dbos.connect();
  return dbos;
}
