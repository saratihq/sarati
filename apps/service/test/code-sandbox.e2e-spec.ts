import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { Client } from 'pg';

import { ir, irEdge, irNode } from './support/golden-docs';
import { orAfter } from './support/lock-probes';
import { bootService, THIS_SERVICE, type ServiceProcess } from './support/service-process';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const MOCK_USER_ID = '00000000-0000-0000-0000-000000000001';
const MiB = 1024 * 1024;
const BUSY_4S = 'const end = Date.now() + 4000; while (Date.now() < end) {}';
const BUSY_3S = 'const end = Date.now() + 3000; while (Date.now() < end) {}';
const SANDBOX_TRACE = { NODE_DEBUG: 'code-sandbox' };
const SANDBOX_STARTED = /^CODE-SANDBOX \d+: started a step$/m;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const code = (id: string, snippet: string) => irNode(id, 'orchestr:code', { language: 'js', code: snippet });

/** A webhook workflow running `steps` one after another. */
function chain(name: string, ...steps: ReturnType<typeof irNode>[]) {
  const nodes = [irNode('trigger', 'orchestr:webhook', {}), ...steps];
  return {
    ...ir(
      nodes,
      steps.map((step, i) => irEdge(nodes[i]!.id, step.id)),
    ),
    name,
  };
}

interface RunRow {
  status: string;
  error: string | null;
}

interface StepRow {
  node_id: string;
  status: string;
  error: string | null;
  output: unknown;
}

async function eventually<T>(what: string, read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  for (let i = 0; i < 600; i++) {
    const value = await read();
    if (done(value)) return value;
    await sleep(25);
  }
  throw new Error(`never saw ${what}`);
}

const sandboxStarts = (log: string): number => log.match(new RegExp(SANDBOX_STARTED, 'gm'))?.length ?? 0;

async function untilSandboxStarts(service: ServiceProcess, logFrom: number): Promise<void> {
  await eventually(
    'a Code step start on a sandbox thread',
    () => Promise.resolve(service.log().slice(logFrom)),
    (log) => SANDBOX_STARTED.test(log),
  );
}

async function rssOf(pid: number): Promise<number> {
  const { stdout } = await promisify(execFile)('ps', ['-o', 'rss=', '-p', String(pid)]);
  return Number(stdout.trim()) * 1024;
}

/** Exits within `ms` of SIGTERM, or is killed and fails. */
async function stopsWithin(service: ServiceProcess, ms: number): Promise<number> {
  const started = Date.now();
  const exited = await orAfter(
    service.terminate().then(() => true),
    ms,
    false,
  );
  if (!exited) {
    await service.crash();
    throw new Error(`the service had not exited ${ms} ms after SIGTERM\n${service.log().slice(-4_000)}`);
  }
  return Date.now() - started;
}

class Harness {
  db!: Client;
  databaseUrl = '';

  async open(): Promise<void> {
    this.databaseUrl = await createE2eDatabase(ADMIN_URL);
    this.db = new Client({ connectionString: this.databaseUrl });
    await this.db.connect();
  }

  async close(): Promise<void> {
    await this.db?.end();
  }

  async deploy(service: ServiceProcess, doc: unknown): Promise<string> {
    const res = await this.post(service, '/api/deploy', { workflow_json: doc });
    expect(res.status).toBe(201);
    return ((await res.json()) as { workflow_id: string }).workflow_id;
  }

  /** Fires `wf`'s production webhook and answers its run's id as the run tables key it. */
  async fire(
    service: ServiceProcess,
    wf: string,
    body: unknown = {},
  ): Promise<{ runId: string; key: string }> {
    const res = await this.post(service, `/api/hooks/${wf}/production`, body);
    expect(res.status).toBe(202);
    const runId = ((await res.json()) as { run_id: string }).run_id;
    return { runId, key: `${MOCK_USER_ID}:${runId}` };
  }

  post(service: ServiceProcess, path: string, body: unknown): Promise<Response> {
    return fetch(`${service.base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  async run(key: string): Promise<RunRow | undefined> {
    return (await this.db.query<RunRow>('SELECT status, error FROM runtime_runs WHERE id = $1', [key]))
      .rows[0];
  }

  async steps(key: string): Promise<StepRow[]> {
    return (
      await this.db.query<StepRow>(
        'SELECT node_id, status, error, output FROM runtime_run_steps WHERE run_id = $1 ORDER BY started_at',
        [key],
      )
    ).rows;
  }

  ended(key: string): Promise<RunRow | undefined> {
    return eventually(
      `run ${key} end`,
      () => this.run(key),
      (run) => run !== undefined && !['running', 'waiting'].includes(run.status),
    );
  }
}

/** A Code step runs on a sandbox thread of the service: it never stalls the service, and stays inside its limits. */
describe('Code steps on sandbox threads (e2e, spawned service)', () => {
  describe('one service, DBOS on, pinned to one CPU on Linux', () => {
    const h = new Harness();
    let service: ServiceProcess | undefined;

    beforeAll(async () => {
      await h.open();
      service = await bootService({
        service: THIS_SERVICE,
        databaseUrl: h.databaseUrl,
        oneCpu: true,
        env: SANDBOX_TRACE,
      });
    }, 90_000);

    afterAll(async () => {
      await service?.crash();
      await h.close();
    }, 30_000);

    it('a Code step that never stops leaves the service answering, and another Code step running, until its 5 s limit ends it', async () => {
      const looping = await h.deploy(service!, chain('loops', code('code', 'while (true) {}')));
      const quick = await h.deploy(service!, chain('quick', code('code', 'return { v: trigger.n * 2 };')));
      const logFrom = service!.log().length;
      const loop = await h.fire(service!, looping);
      await untilSandboxStarts(service!, logFrom);
      const loopingAt = Date.now();

      const answers: { status: number; ms: number }[] = [];
      const probing = (async () => {
        while (Date.now() - loopingAt < 3_500) {
          const sent = Date.now();
          const res = await fetch(`${service!.base}/api/health`);
          answers.push({ status: res.status, ms: Date.now() - sent });
          await sleep(Math.max(0, 100 - (Date.now() - sent)));
        }
      })();

      const quickAt = Date.now();
      const second = await h.fire(service!, quick, { n: 21 });
      expect(await h.ended(second.key)).toMatchObject({ status: 'completed' });
      expect(Date.now() - quickAt).toBeLessThan(3_000);
      expect((await h.run(loop.key))?.status).toBe('running');
      expect((await h.steps(second.key)).find((s) => s.node_id === 'code')?.output).toEqual({ v: 42 });

      await probing;
      expect(answers.length).toBeGreaterThan(20);
      expect(answers.filter((a) => a.status !== 200 || a.ms >= 500)).toEqual([]);

      expect(await h.ended(loop.key)).toMatchObject({ status: 'error' });
      expect((await h.steps(loop.key)).find((s) => s.node_id === 'code')?.error).toBe(
        'The Code step timed out after 5000ms',
      );
    }, 40_000);

    it('a memory bomb in a Code step ends as out of memory, never growing the service past the cap', async () => {
      const wf = await h.deploy(
        service!,
        chain('bomb', code('code', 'const a = []; for (;;) a.push(new Array(100000).fill(1));')),
      );
      const baseline = await rssOf(service!.pid);
      let peak = baseline;
      let sampling = true;
      const sampler = (async () => {
        while (sampling) {
          peak = Math.max(peak, await rssOf(service!.pid));
          await sleep(50);
        }
      })();
      const bomb = await h.fire(service!, wf);
      await h.ended(bomb.key);
      sampling = false;
      await sampler;

      expect((await h.steps(bomb.key)).find((s) => s.node_id === 'code')?.error).toBe(
        'The code stopped with an error: out of memory',
      );
      expect(peak - baseline).toBeLessThan(600 * MiB);
    }, 40_000);
  });

  describe('a service that stops or crashes, DBOS on', () => {
    const h = new Harness();

    beforeAll(() => h.open(), 30_000);
    afterAll(() => h.close());

    it('a crash after a Code step does not run it again: the resumed run reads what it returned', async () => {
      let service = await bootService({ service: THIS_SERVICE, databaseUrl: h.databaseUrl });
      try {
        const wf = await h.deploy(
          service,
          chain(
            'random then wait',
            code('rand', 'return { r: Math.random() };'),
            irNode('go', 'orchestr:wait_for_event', { topic: 'go', timeout_ms: 600_000 }),
            code('out', 'return steps.rand.r;'),
          ),
        );
        const fired = await h.fire(service, wf);
        await eventually(
          'the run park on its wait',
          () => h.run(fired.key),
          (run) => run?.status === 'waiting',
        );
        const drawn = (await h.steps(fired.key)).find((s) => s.node_id === 'rand')?.output as { r: number };
        expect(typeof drawn.r).toBe('number');

        await service.crash();
        service = await bootService({ service: THIS_SERVICE, databaseUrl: h.databaseUrl });
        await eventually(
          'the resumed run take its event',
          async () =>
            (await h.post(service, `/api/runs/${fired.runId}/events`, { topic: 'go', payload: {} })).status,
          (status) => status === 200,
        );
        expect(await h.ended(fired.key)).toMatchObject({ status: 'completed' });
        const out = (await h.steps(fired.key)).filter((s) => s.node_id === 'out');
        expect(out.map((s) => s.output)).toEqual([drawn.r]);
      } finally {
        await service.crash();
      }
    }, 120_000);

    describe('a second service, unpinned', () => {
      let stopping: ServiceProcess | undefined;

      beforeAll(async () => {
        stopping = await bootService({
          service: THIS_SERVICE,
          databaseUrl: h.databaseUrl,
          env: SANDBOX_TRACE,
        });
      }, 90_000);

      afterAll(() => stopping?.crash(), 30_000);

      it("a stop waits for a durable run's Code step at work, which completes, and the next start runs those after it", async () => {
        const wf = await h.deploy(
          stopping!,
          chain('three long steps', code('a', BUSY_4S), code('b', BUSY_4S), code('c', BUSY_4S)),
        );
        const logFrom = stopping!.log().length;
        const fired = await h.fire(stopping!, wf);
        await untilSandboxStarts(stopping!, logFrom);
        await stopsWithin(stopping!, 10_000);
        const first = (await h.steps(fired.key)).find((s) => s.node_id === 'a');
        expect(first?.status).toBe('completed');
        expect(await h.run(fired.key)).toMatchObject({ status: 'running' });
        expect(sandboxStarts(stopping!.log().slice(logFrom))).toBe(1);

        stopping = await bootService({
          service: THIS_SERVICE,
          databaseUrl: h.databaseUrl,
          env: SANDBOX_TRACE,
        });
        expect(await h.ended(fired.key)).toMatchObject({ status: 'completed' });
        expect(sandboxStarts(stopping.log())).toBe(2);
        expect((await h.steps(fired.key)).map((s) => [s.node_id, s.status])).toEqual([
          ['a', 'completed'],
          ['b', 'completed'],
          ['c', 'completed'],
        ]);
      }, 90_000);
    });
  });

  describe('a service that stops, DBOS off', () => {
    const h = new Harness();
    const off = { DBOS_ENABLED: 'false', ...SANDBOX_TRACE };
    let first: ServiceProcess | undefined;

    beforeAll(async () => {
      await h.open();
      first = await bootService({ service: THIS_SERVICE, databaseUrl: h.databaseUrl, env: off });
    }, 90_000);

    afterAll(async () => {
      await first?.crash();
      await h.close();
    }, 30_000);

    it('a stop that gives up on an in-process run leaves its Code step unfinished, never failed, for the next boot to end', async () => {
      let again: ServiceProcess | undefined;
      try {
        const wf = await h.deploy(
          first!,
          chain('three busy steps', code('a', BUSY_3S), code('b', BUSY_3S), code('c', BUSY_3S)),
        );
        const logFrom = first!.log().length;
        const fired = await h.fire(first!, wf);
        await untilSandboxStarts(first!, logFrom);
        await stopsWithin(first!, 10_000);
        expect(first!.log()).toContain(
          `stopped waiting for in-process run(s) still going 8000 ms into the stop`,
        );

        again = await bootService({ service: THIS_SERVICE, databaseUrl: h.databaseUrl, env: off });
        expect(await h.ended(fired.key)).toMatchObject({
          status: 'error',
          error: expect.stringContaining('The service restarted while this run was going'),
        });
        expect(
          (await h.steps(fired.key)).filter((s) => /^(The Code step|The code) /.test(s.error ?? '')),
        ).toEqual([]);
      } finally {
        await again?.crash();
      }
    }, 60_000);
  });
});
