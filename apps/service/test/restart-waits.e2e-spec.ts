import { createServer as createHttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { Client } from 'pg';

import { START_TOO_LARGE } from '../src/dbos/launch-guard';
import { ir, irEdge, irNode } from './support/golden-docs';
import { LEGACY_BUILD, restoreGoldenHistory } from './support/golden-history';
import { deploy } from './support/golden-outcome';
import { waitingIn } from './support/lock-probes';
import { bootService, THIS_SERVICE, type ServiceProcess } from './support/service-process';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const MOCK_USER_ID = '00000000-0000-0000-0000-000000000001';
const WINDOW_MS = 10 * 60_000;
const PARKED_WAIT_MINUTES = 1.0625;
const HERE = 'database = (SELECT oid FROM pg_database WHERE datname = current_database())';

interface Parked {
  step_key: string;
  waiting_since: Date;
  waiting_timeout_at: Date;
}

/** The real service in its own process, killed with SIGKILL and booted again on the same database (DBOS on). */
describe('waits across a crash and a reboot (e2e, child process, DBOS on, mock auth)', () => {
  let db: Client;
  let dbos: Client;
  let databaseUrl: string;
  let service: ServiceProcess | undefined;

  const url = (path: string): string => `${service!.base}${path}`;
  const post = (path: string, body: unknown): Promise<Response> =>
    fetch(url(path), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const json = async (path: string): Promise<Record<string, unknown>> =>
    (await (await fetch(url(path))).json()) as Record<string, unknown>;

  async function eventually<T>(
    read: () => Promise<T>,
    done: (value: T) => boolean,
    what: string,
  ): Promise<T> {
    for (let i = 0; i < 300; i++) {
      const value = await read().catch(() => undefined);
      if (value !== undefined && done(value)) return value;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`never saw ${what}\n${service?.log().slice(-4_000) ?? ''}`);
  }

  async function boot(env: Record<string, string> = {}): Promise<void> {
    service = await bootService({ service: THIS_SERVICE, databaseUrl, env });
  }

  const crash = (): Promise<void> => service!.crash();

  const pidOf = async (client: Client): Promise<number> =>
    (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;

  const parkedIn = async (runId: string): Promise<Parked[]> =>
    (
      await db.query<Parked>(
        `SELECT s.step_key, s.waiting_since, s.waiting_timeout_at FROM runtime_run_steps s
          WHERE s.run_id = $1 AND s.waiting_topic IS NOT NULL ORDER BY s.step_key`,
        [`${MOCK_USER_ID}:${runId}`],
      )
    ).rows;

  const recoveries = async (runIds: string[]): Promise<number[]> =>
    (
      await dbos.query<{ recovery_attempts: string }>(
        `SELECT recovery_attempts FROM dbos.workflow_status WHERE workflow_uuid = ANY($1) ORDER BY workflow_uuid`,
        [runIds.map((id) => `${MOCK_USER_ID}:${id}`)],
      )
    ).rows.map((r) => Number(r.recovery_attempts));

  const completed = (runId: string): Promise<Record<string, unknown>> =>
    eventually(
      () => json(`/api/runs/${runId}`),
      (d) => d.status === 'completed',
      `${runId} completed`,
    );

  beforeAll(async () => {
    databaseUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: databaseUrl });
    await db.connect();
    await boot();
    const sysUrl = new URL(databaseUrl);
    sysUrl.pathname = `${sysUrl.pathname}_dbos`;
    dbos = new Client({ connectionString: sysUrl.toString() });
    await dbos.connect();
  }, 90_000);

  afterAll(async () => {
    await service?.crash();
    await dbos?.end();
    await db.end();
  }, 30_000);

  it('keeps a pending wait and its deadline, never parks an answered one again, and stays up', async () => {
    const start = (runId: string, nodes: unknown[]) =>
      post('/api/runs/async', { run_id: runId, plan: { id: `plan-${runId}`, nodes } });
    const approval = (id: string) => ({ kind: 'waitForEvent', id, topic: 'approval', timeoutMs: WINDOW_MS });
    expect((await start('pending', [approval('approve')])).status).toBe(201);
    expect((await start('sequence', [approval('first'), approval('second')])).status).toBe(201);

    await eventually(
      () => parkedIn('pending'),
      (p) => p.length === 1,
      'pending parked',
    );
    await eventually(
      () => parkedIn('sequence'),
      (p) => p[0]?.step_key === 'first',
      'first parked',
    );
    expect(
      (await post('/api/runs/sequence/events', { topic: 'approval', payload: { decision: 'one' } })).status,
    ).toBe(200);
    const before = {
      pending: await parkedIn('pending'),
      sequence: await eventually(
        () => parkedIn('sequence'),
        (p) => p[0]?.step_key === 'second',
        'second parked',
      ),
    };
    const attempts = await recoveries(['pending', 'sequence']);

    await crash();
    await boot();
    await eventually(
      () => recoveries(['pending', 'sequence']),
      (now) => now.every((n, i) => n > attempts[i]!),
      'both runs recovered',
    );

    const listed = new Set<string>();
    for (let i = 0; i < 20; i++) {
      const inbox = (await json('/api/runs/waiting')).runs as Array<{ run_id: string; step_key: string }>;
      for (const row of inbox) listed.add(`${row.run_id}/${row.step_key}`);
      await new Promise((r) => setTimeout(r, 100));
    }
    expect([...listed].sort()).toEqual(['pending/approve', 'sequence/second']);
    expect(await parkedIn('pending')).toEqual(before.pending);
    expect(await parkedIn('sequence')).toEqual(before.sequence);

    expect(
      (await post('/api/runs/pending/events', { topic: 'approval', payload: { decision: 'yes' } })).status,
    ).toBe(200);
    expect(
      (await post('/api/runs/sequence/events', { topic: 'approval', payload: { decision: 'two' } })).status,
    ).toBe(200);
    expect((await completed('pending')).outputs).toMatchObject({ approve: { decision: 'yes' } });
    expect((await completed('sequence')).outputs).toMatchObject({
      first: { decision: 'one' },
      second: { decision: 'two' },
    });
    expect(service!.exitCode()).toBeNull();
    expect((await fetch(url('/api/health'))).ok).toBe(true);
  }, 120_000);

  it.each([
    ['once a handler that two failing steps share', 'shared-handler', ['approve'], []],
    [
      'the two copies of it each on its own step’s topic, where the drawing still ends a run once a failure is handled',
      'copied-handler',
      ['a#error/approve', 'b#error/approve'],
      ['approve'],
    ],
  ])(
    'parks %s, and keeps it so across a crash',
    async (_, runId, stepKeys, leadingBack) => {
      const runKey = `${MOCK_USER_ID}:${runId}`;
      const node = (id: string, node_type: string, parameters: Record<string, unknown>) => ({
        id,
        name: id,
        node_type,
        type_version: 1,
        parameters,
        position: { x: 0, y: 0 },
        metadata: {},
      });
      const failing = (id: string) =>
        node(id, 'orchestr:code', { language: 'js', code: `throw new Error("${id} failed")` });
      const wire = (source: string, target: string, port_type = 'main') => ({
        id: `${source}->${target}`,
        source_node_id: source,
        source_port: 0,
        target_node_id: target,
        target_port: 0,
        port_type,
      });
      const workflow_ir = {
        version: '1.0',
        name: 'shared handler',
        description: '',
        nodes: [
          node('look', 'text.concat', { texts: ['x'] }),
          failing('a'),
          failing('b'),
          node('approve', 'orchestr:wait_for_event', { topic: 'approval', timeout_ms: WINDOW_MS }),
        ],
        edges: [
          wire('look', 'a'),
          wire('a', 'approve', 'error'),
          wire('b', 'approve', 'error'),
          ...leadingBack.map((step) => wire(step, 'a')),
        ],
        settings: { execution_order: 'v1', extra: {} },
        metadata: {},
      };
      expect((await post('/api/runs/async', { run_id: runId, workflow_ir })).status).toBe(201);
      const routed = stepKeys.map((step_key) => ({
        step_key,
        delivery_topic: `orchestr:wait:${step_key}`,
      }));
      const parked = async () =>
        (
          await db.query<{ step_key: string; delivery_topic: string }>(
            `SELECT step_key, delivery_topic FROM runtime_run_steps
            WHERE run_id = $1 AND waiting_topic = 'approval' AND finished_at IS NULL ORDER BY step_key`,
            [runKey],
          )
        ).rows;
      await eventually(parked, (rows) => rows.length === stepKeys.length, 'parked');
      expect(await parked()).toEqual(routed);

      await crash();
      await boot();
      await eventually(parked, (rows) => rows.length === stepKeys.length, 'parked again');
      expect(await parked()).toEqual(routed);

      for (const { step_key } of routed) {
        const decided = await post(`/api/runs/${runId}/events`, {
          topic: 'approval',
          step_key,
          payload: { for: step_key },
        });
        expect(decided.status).toBe(200);
      }
      const answered = async () =>
        (
          await db.query<{ step_key: string; output: unknown }>(
            `SELECT step_key, output FROM runtime_run_steps
            WHERE run_id = $1 AND node_id = 'approve' AND finished_at IS NOT NULL ORDER BY step_key`,
            [runKey],
          )
        ).rows;
      await eventually(answered, (rows) => rows.length === stepKeys.length, 'answered');
      expect(await answered()).toEqual(
        routed.map(({ step_key }) => ({ step_key, output: { for: step_key } })),
      );
    },
    120_000,
  );

  it('keeps when a wait ended across a crash and its replay, so recovery never restarts the run’s time in flight', async () => {
    const runKey = `${MOCK_USER_ID}:clock`;
    const approval = (id: string) => ({ kind: 'waitForEvent', id, topic: 'approval', timeoutMs: WINDOW_MS });
    const first = async (): Promise<{ resumed_at: string | null; finished_at: string | null }> =>
      (
        await db.query(
          `SELECT resumed_at::text, finished_at::text FROM runtime_run_steps WHERE run_id = $1 AND step_key = 'first'`,
          [runKey],
        )
      ).rows[0];
    expect(
      (
        await post('/api/runs/async', {
          run_id: 'clock',
          plan: { id: 'plan-clock', nodes: [approval('first'), approval('second')] },
        })
      ).status,
    ).toBe(201);
    await eventually(
      () => parkedIn('clock'),
      (p) => p[0]?.step_key === 'first',
      'first parked',
    );
    expect((await post('/api/runs/clock/events', { topic: 'approval', payload: { d: 'one' } })).status).toBe(
      200,
    );
    await eventually(
      () => parkedIn('clock'),
      (p) => p[0]?.step_key === 'second',
      'second parked',
    );
    const before = await first();
    expect(before.resumed_at).not.toBeNull();
    const attempts = await recoveries(['clock']);

    await crash();
    await boot();
    await eventually(
      () => recoveries(['clock']),
      (now) => now[0]! > attempts[0]!,
      'clock recovered',
    );
    expect((await post('/api/runs/clock/events', { topic: 'approval', payload: { d: 'two' } })).status).toBe(
      200,
    );
    expect((await completed('clock')).outputs).toMatchObject({ first: { d: 'one' }, second: { d: 'two' } });
    // The run completed, so its replay went through the first wait again.
    expect(await first()).toEqual(before);
  }, 120_000);

  it('never lists or takes a decision for a wait that resumed just before the crash, while its replay is held', async () => {
    const approval = (id: string) => ({ kind: 'waitForEvent', id, topic: 'approval', timeoutMs: WINDOW_MS });
    const runKey = `${MOCK_USER_ID}:replayed`;
    expect(
      (
        await post('/api/runs/async', {
          run_id: 'replayed',
          plan: { id: 'plan-replayed', nodes: [approval('first'), approval('second')] },
        })
      ).status,
    ).toBe(201);
    await eventually(
      () => parkedIn('replayed'),
      (p) => p[0]?.step_key === 'first',
      'first parked',
    );
    expect(
      (
        await post('/api/runs/replayed/events', {
          topic: 'approval',
          step_key: 'first',
          payload: { d: 'one' },
        })
      ).status,
    ).toBe(200);
    await eventually(
      () => parkedIn('replayed'),
      (p) => p[0]?.step_key === 'second',
      'second parked',
    );

    await crash();
    await db.query(
      `UPDATE runtime_run_steps SET status = 'running', finished_at = NULL, output = NULL
        WHERE run_id = $1 AND step_key = 'first'`,
      [runKey],
    );
    // Holding DBOS's recorded outputs back keeps the replay parked inside first's recv.
    await dbos.query('BEGIN');
    await dbos.query('LOCK TABLE dbos.operation_outputs IN ACCESS EXCLUSIVE MODE');
    try {
      await boot();
      await eventually(
        () =>
          dbos.query<{ n: string }>(
            `SELECT count(*) AS n FROM pg_locks WHERE NOT granted AND relation = 'dbos.operation_outputs'::regclass AND ${HERE}`,
          ),
        (res) => Number(res.rows[0]!.n) > 0,
        'the replay held at its recorded recv',
      );
      await new Promise((r) => setTimeout(r, 1_000));

      const inbox = (await json('/api/runs/waiting')).runs as Array<{ run_id: string; step_key: string }>;
      expect(inbox.filter((r) => r.run_id === 'replayed').map((r) => r.step_key)).toEqual(['second']);
      const stray = await post('/api/runs/replayed/events', {
        topic: 'approval',
        step_key: 'first',
        payload: { d: 'stray' },
      });
      expect(stray.status).toBe(409);
      expect(await parkedIn('replayed')).toEqual([expect.objectContaining({ step_key: 'second' })]);
    } finally {
      await dbos.query('ROLLBACK');
    }

    await eventually(
      () =>
        db.query(`SELECT finished_at FROM runtime_run_steps WHERE run_id = $1 AND step_key = 'first'`, [
          runKey,
        ]),
      (res) => res.rows[0]?.finished_at !== null,
      'first finished on replay',
    );
    expect(
      (
        await post('/api/runs/replayed/events', {
          topic: 'approval',
          step_key: 'second',
          payload: { d: 'two' },
        })
      ).status,
    ).toBe(200);
    expect((await completed('replayed')).outputs).toMatchObject({
      first: { d: 'one' },
      second: { d: 'two' },
    });
  }, 120_000);

  it('sends a decision claimed just before a crash again as soon as the service is back, crediting who made it', async () => {
    const approval = { kind: 'waitForEvent', id: 'approve', topic: 'approval', timeoutMs: WINDOW_MS };
    expect(
      (await post('/api/runs/async', { run_id: 'claimed', plan: { id: 'plan-claimed', nodes: [approval] } }))
        .status,
    ).toBe(201);
    await eventually(
      () => parkedIn('claimed'),
      (p) => p.length === 1,
      'claimed parked',
    );

    // The claim commits; its send is held at the notifications table until the process is gone.
    await dbos.query('BEGIN');
    await dbos.query('LOCK TABLE dbos.notifications IN EXCLUSIVE MODE');
    let sent: Promise<Response | null> = Promise.resolve(null);
    try {
      sent = post('/api/runs/claimed/events', {
        topic: 'approval',
        payload: { d: 'before the crash' },
      }).catch(() => null);
      await eventually(
        () =>
          dbos.query<{ n: string }>(
            `SELECT count(*) AS n FROM pg_locks WHERE NOT granted AND relation = 'dbos.notifications'::regclass AND ${HERE}`,
          ),
        (res) => Number(res.rows[0]!.n) > 0,
        'the send held',
      );
      await crash();
      await dbos.query(
        `SELECT pg_terminate_backend(pid) FROM pg_locks
          WHERE NOT granted AND relation = 'dbos.notifications'::regclass AND ${HERE}`,
      );
    } finally {
      await dbos.query('ROLLBACK');
    }
    await sent;
    expect(
      (
        await dbos.query(`SELECT 1 FROM dbos.notifications WHERE destination_uuid = $1`, [
          `${MOCK_USER_ID}:claimed`,
        ])
      ).rows,
    ).toEqual([]);

    await boot();
    expect((await completed('claimed')).outputs).toMatchObject({ approve: { d: 'before the crash' } });
    await service!.logged(/boot: sent 1 decision\(s\) again that their runs had not taken/);
    expect(service!.log()).not.toMatch(/retry: sent/);
    expect((await json('/api/runs/claimed')).decided_by).toMatchObject({ id: MOCK_USER_ID });
  }, 120_000);

  /** A run from before waits were told apart, as the legacy engine left it parked before its fork: once past it, its two waits share one receive. */
  async function sharedReceiveRun(runId: string): Promise<string> {
    const runKey = `${MOCK_USER_ID}:${runId}`;
    // Served once, the mock user has the org the restore moves the run into.
    expect((await fetch(url('/api/runs/waiting'))).ok).toBe(true);
    await crash();
    await restoreGoldenHistory(db, dbos, `${LEGACY_BUILD}/shared-receive-before-fan-out`, runId);
    await boot();
    expect((await post(`/api/runs/${runId}/events`, { topic: 'gate', payload: { d: 'go' } })).status).toBe(
      200,
    );
    await eventually(
      () =>
        db.query<{ step_key: string }>(
          `SELECT step_key FROM runtime_run_steps
            WHERE run_id = $1 AND waiting_topic = 'approval' AND finished_at IS NULL AND delivery_topic IS NULL`,
          [runKey],
        ),
      (res) => res.rows.length === 2,
      `both ${runId} waits parked on the topic itself`,
    );
    return runKey;
  }

  const decide = (runId: string, d: string): Promise<Response> =>
    post(`/api/runs/${runId}/events`, { topic: 'approval', payload: { d } });

  const waitOutputs = async (runId: string): Promise<unknown[]> => {
    const outputs = (await completed(runId)).outputs as Record<string, unknown>;
    return [outputs.a1, outputs.a2];
  };

  it('lists the parallel waits of a run from before waits were told apart once, and a decision sent by topic is taken by exactly one of them', async () => {
    const runKey = await sharedReceiveRun('legacy');
    const rows = ((await json('/api/runs/waiting')).runs as Array<Record<string, unknown>>).filter(
      (r) => r.run_id === 'legacy',
    );
    expect(rows).toEqual([
      expect.objectContaining({ step_key: null, node_id: null, waits: 2, topic: 'approval' }),
    ]);

    const aimed = await post('/api/runs/legacy/events', {
      topic: 'approval',
      step_key: 'fork|0/a1',
      payload: { d: 'x' },
    });
    expect(aimed.status).toBe(409);
    expect(((await aimed.json()) as { detail: string }).detail).toBe(
      'Step "fork|0/a1" of run legacy shares one receive with another wait on "approval" — the run started ' +
        'before waits were told apart, so send the decision with the topic only',
    );

    const decided = await decide('legacy', 'x');
    expect(decided.status).toBe(200);
    expect(await decided.json()).toEqual({ status: 'sent', step_key: null });
    await eventually(
      () =>
        db.query(`SELECT 1 FROM runtime_run_steps WHERE run_id = $1 AND finished_at IS NOT NULL`, [runKey]),
      (res) => res.rows.length >= 1,
      'a wait took the decision',
    );
    // Both receives wake on it: the other ends with none if it looked before the first one's take committed, else it
    // goes on waiting. Ending with none takes it milliseconds, so one still parked after this is parked.
    await new Promise((r) => setTimeout(r, 5_000));
    const detail = await json('/api/runs/legacy');
    const steps = (
      detail.steps as Array<{
        step_key: string;
        output: unknown;
        finished_at: string | null;
        decided_by: unknown;
      }>
    ).filter((s) => s.step_key !== 'gate');
    const takers = steps.filter((s) => JSON.stringify(s.output) === JSON.stringify({ d: 'x' }));
    expect(takers).toHaveLength(1);
    expect(takers[0]!.decided_by).toMatchObject({ id: MOCK_USER_ID });
    const other = steps.find((s) => JSON.stringify(s.output) !== JSON.stringify({ d: 'x' }))!;
    expect(other.decided_by).toBeNull();
    if (detail.status === 'completed') {
      expect(other).toMatchObject({ output: null, finished_at: expect.any(String) });
    } else {
      // The shared receive was decided once for both waits, so a second decision is refused.
      expect(other.finished_at).toBeNull();
      const again = await decide('legacy', 'y');
      expect(again.status).toBe(409);
      expect(((await again.json()) as { detail: string }).detail).toBe(
        'Every wait of run legacy on topic "approval" is already decided',
      );
    }
    expect(detail.decided_by).toMatchObject({ id: MOCK_USER_ID });
  }, 120_000);

  it('ends the other parallel wait of a run from before waits were told apart with none when it sees the decision before it is taken', async () => {
    const runKey = await sharedReceiveRun('held-take');
    const sysUrl = new URL(databaseUrl);
    sysUrl.pathname = `${sysUrl.pathname}_dbos`;
    const holder = new Client({ connectionString: sysUrl.toString() });
    await holder.connect();
    try {
      // The first take cannot commit, so the other receive finds the decision still there and queues on its row.
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE dbos.operation_outputs IN EXCLUSIVE MODE');
      expect((await decide('held-take', 'x')).status).toBe(200);
      const [take] = await waitingIn(dbos, /INSERT INTO\s+"?dbos"?\.operation_outputs/i, {
        behind: await pidOf(holder),
        withinMs: 30_000,
      });
      await waitingIn(dbos, /UPDATE\s+"?dbos"?\.notifications/i, { behind: take, withinMs: 30_000 });
    } finally {
      await holder.query('ROLLBACK');
      await holder.end();
    }
    expect((await waitOutputs('held-take')).sort()).toEqual([null, { d: 'x' }].sort());
    const credits = await db.query<{ output: unknown; decided_by: string | null }>(
      `SELECT output, decided_by FROM runtime_run_steps WHERE run_id = $1 AND step_key LIKE 'fork|%'`,
      [runKey],
    );
    expect(credits.rows).toHaveLength(2);
    expect(credits.rows).toEqual(
      expect.arrayContaining([
        { output: { d: 'x' }, decided_by: MOCK_USER_ID },
        { output: null, decided_by: null },
      ]),
    );
    const kept = await db.query(`SELECT 1 FROM runtime_run_steps WHERE run_id = $1 AND finished_at IS NULL`, [
      runKey,
    ]);
    expect(kept.rows).toEqual([]);
  }, 120_000);

  it('never sends a decision again once its wait has given up, so the next wait on the topic is still a person’s', async () => {
    const runKey = `${MOCK_USER_ID}:late-claim`;
    const nodes = [
      { kind: 'waitForEvent', id: 'first', topic: 'approval', timeoutMs: 6_000 },
      { kind: 'waitForEvent', id: 'second', topic: 'approval', timeoutMs: WINDOW_MS },
    ];
    expect(
      (await post('/api/runs/async', { run_id: 'late-claim', plan: { id: 'plan-late-claim', nodes } }))
        .status,
    ).toBe(201);
    await eventually(
      () => parkedIn('late-claim'),
      (p) => p[0]?.step_key === 'first',
      'first parked',
    );

    await dbos.query('BEGIN');
    await dbos.query('LOCK TABLE dbos.notifications IN EXCLUSIVE MODE');
    let sent: Promise<Response | null> = Promise.resolve(null);
    try {
      sent = post('/api/runs/late-claim/events', { topic: 'approval', payload: { d: 'first' } }).catch(
        () => null,
      );
      await eventually(
        () =>
          dbos.query<{ n: string }>(
            `SELECT count(*) AS n FROM pg_locks WHERE NOT granted AND relation = 'dbos.notifications'::regclass AND ${HERE}`,
          ),
        (res) => Number(res.rows[0]!.n) > 0,
        'the send held',
      );
      await crash();
      await dbos.query(
        `SELECT pg_terminate_backend(pid) FROM pg_locks
          WHERE NOT granted AND relation = 'dbos.notifications'::regclass AND ${HERE}`,
      );
    } finally {
      await dbos.query('ROLLBACK');
    }
    await sent;
    await new Promise((r) => setTimeout(r, 7_000));

    await boot();
    await eventually(
      () => parkedIn('late-claim'),
      (p) => p[0]?.step_key === 'second',
      'second parked',
    );
    const listed = ((await json('/api/runs/waiting')).runs as Array<Record<string, unknown>>).filter(
      (r) => r.run_id === 'late-claim',
    );
    expect(listed).toEqual([expect.objectContaining({ step_key: 'second' })]);
    expect(
      (await dbos.query(`SELECT 1 FROM dbos.notifications WHERE destination_uuid = $1`, [runKey])).rows,
    ).toEqual([]);

    expect(
      (await post('/api/runs/late-claim/events', { topic: 'approval', payload: { d: 'second' } })).status,
    ).toBe(200);
    expect((await completed('late-claim')).outputs).toMatchObject({ first: null, second: { d: 'second' } });
  }, 120_000);

  it('ends in error a run whose recovery finds another op beside an error lane that finished, running nothing after it', async () => {
    const hits = new Map<string, number>();
    let handlerRan = (): void => undefined;
    const handled = new Promise<void>((resolve) => (handlerRan = resolve));
    const fixture = createHttpServer((req, res) => {
      hits.set(req.url ?? '', (hits.get(req.url ?? '') ?? 0) + 1);
      const answer = (): void => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
      };
      // The sibling lane goes on only once the error lane's handler has run, so the handler's op is recorded first.
      if (req.url === '/slow') void handled.then(answer);
      else answer();
      if (req.url === '/handled') handlerRan();
    });
    await new Promise<void>((r) => fixture.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(fixture.address() as AddressInfo).port}`;
    const get = (id: string) => ({
      kind: 'action',
      id,
      actionId: 'http.send_request',
      props: { method: 'GET', url: `${base}/${id}` },
    });
    const runKey = `${MOCK_USER_ID}:lane-beside`;
    const ops = async (): Promise<Map<string, number>> =>
      new Map(
        (
          await dbos.query<{ function_name: string; function_id: number }>(
            `SELECT function_name, function_id FROM dbos.operation_outputs WHERE workflow_uuid = $1`,
            [runKey],
          )
        ).rows.map((r) => [r.function_name, r.function_id]),
      );
    const handledOp = 'step|plan-lane-beside:fork|0/boom#error/handled';
    const nap = 'deadline|fork|1/nap';
    try {
      const boom = {
        kind: 'code',
        id: 'boom',
        language: 'js',
        code: 'throw new Error("boom failed");',
        onErrorBranch: [get('handled')],
      };
      const fork = {
        kind: 'parallel',
        id: 'fork',
        branches: [[boom], [get('slow'), { kind: 'delay', id: 'nap', ms: 20_000 }, get('after')]],
      };
      const nodes = [fork, get('tail')];
      expect(
        (await post('/api/runs/async', { run_id: 'lane-beside', plan: { id: 'plan-lane-beside', nodes } }))
          .status,
      ).toBe(201);
      const recorded = await eventually(
        ops,
        (now) => now.has(handledOp) && now.has(nap),
        'the lane and the nap recorded',
      );
      // A replay meets its ops in recorded order, so the sibling's next op comes after the lane's.
      expect(recorded.get(nap)!).toBeGreaterThan(recorded.get(handledOp)!);
      await crash();
      const moved = await dbos.query(
        `UPDATE dbos.operation_outputs SET function_name = 'deadline|elsewhere'
          WHERE workflow_uuid = $1 AND function_name = $2`,
        [runKey, nap],
      );
      expect(moved.rowCount).toBe(1);

      await boot();
      const run = await eventually(
        () =>
          db.query<{ status: string; error: string | null }>(
            `SELECT status, error FROM runtime_runs WHERE id = $1`,
            [runKey],
          ),
        (res) => res.rows[0]?.status !== 'running' && res.rows[0]?.status !== 'waiting',
        'the recovered run ended',
      );
      expect(run.rows[0]!.status).toBe('error');
      expect(run.rows[0]!.error).toMatch(
        /deadline\|elsewhere was recorded when deadline\|fork\|1\/nap was expected/,
      );
      const workflow = await eventually(
        () =>
          dbos.query<{ status: string }>(`SELECT status FROM dbos.workflow_status WHERE workflow_uuid = $1`, [
            runKey,
          ]),
        (res) => res.rows[0]?.status === 'ERROR' || res.rows[0]?.status === 'SUCCESS',
        'the recovered workflow ended',
      );
      expect(workflow.rows[0]!.status).toBe('ERROR');
      expect(Object.fromEntries(hits)).toEqual({ '/handled': 1, '/slow': 1 });
    } finally {
      handlerRan();
      await new Promise((r) => fixture.close(r));
    }
  }, 120_000);

  it('resumes a run killed with a step in flight beside a parked wait, running no recorded step again and answering each wait its own decision', async () => {
    const hits = new Map<string, number>();
    let held = true;
    const fixture = createHttpServer((req, res) => {
      hits.set(req.url ?? '', (hits.get(req.url ?? '') ?? 0) + 1);
      if (req.url === '/slow' && held) return;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ from: req.url }));
    });
    await new Promise<void>((r) => fixture.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(fixture.address() as AddressInfo).port}`;
    const get = (id: string) => ({
      kind: 'action',
      id,
      actionId: 'http.send_request',
      props: { method: 'GET', url: `${base}/${id}` },
    });
    const approval = (id: string) => ({ kind: 'waitForEvent', id, topic: 'approval', timeoutMs: WINDOW_MS });
    const runKey = `${MOCK_USER_ID}:side-by-side`;
    const parkedOn = async (): Promise<string[]> =>
      (
        await db.query<{ step_key: string }>(
          `SELECT step_key FROM runtime_run_steps
            WHERE run_id = $1 AND waiting_topic = 'approval' AND finished_at IS NULL ORDER BY step_key`,
          [runKey],
        )
      ).rows.map((r) => r.step_key);
    try {
      const fork = {
        kind: 'parallel',
        id: 'fork',
        branches: [[get('slow'), approval('a1')], [approval('a2'), get('fast')], [get('quick')]],
      };
      const nodes = [fork, get('last')];
      expect(
        (await post('/api/runs/async', { run_id: 'side-by-side', plan: { id: 'plan-side', nodes } })).status,
      ).toBe(201);
      await eventually(parkedOn, (keys) => keys.join() === 'fork|1/a2', 'a2 parked');
      await eventually(
        () =>
          db.query(
            `SELECT 1 FROM runtime_run_steps WHERE run_id = $1 AND step_key = 'fork|2/quick' AND finished_at IS NOT NULL`,
            [runKey],
          ),
        (res) => res.rows.length === 1 && hits.get('/slow') === 1,
        'quick done while slow is held',
      );

      await crash();
      held = false;
      await boot();
      await eventually(parkedOn, (keys) => keys.join() === 'fork|0/a1,fork|1/a2', 'both waits parked');
      for (const step_key of ['fork|1/a2', 'fork|0/a1']) {
        expect(
          (
            await post('/api/runs/side-by-side/events', {
              topic: 'approval',
              step_key,
              payload: { for: step_key },
            })
          ).status,
        ).toBe(200);
      }
      expect((await completed('side-by-side')).outputs).toMatchObject({
        a1: { for: 'fork|0/a1' },
        a2: { for: 'fork|1/a2' },
      });
      expect(Object.fromEntries(hits)).toEqual({ '/slow': 2, '/quick': 1, '/fast': 1, '/last': 1 });
    } finally {
      fixture.closeAllConnections();
      await new Promise((r) => fixture.close(r));
    }
  }, 120_000);

  it('ends in error a run whose recovery finds another op in a continue-on-fail step, running nothing after it', async () => {
    const hits = new Map<string, number>();
    const fixture = createHttpServer((req, res) => {
      hits.set(req.url ?? '', (hits.get(req.url ?? '') ?? 0) + 1);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
    await new Promise<void>((r) => fixture.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(fixture.address() as AddressInfo).port}`;
    const get = (id: string, extra: Record<string, unknown> = {}) => ({
      kind: 'action',
      id,
      actionId: 'http.send_request',
      props: { method: 'GET', url: `${base}/${id}` },
      ...extra,
    });
    const runKey = `${MOCK_USER_ID}:mismatched`;
    try {
      const nodes = [
        get('first', { onError: 'continue' }),
        { kind: 'delay', id: 'nap', ms: 20_000 },
        get('after'),
      ];
      expect(
        (await post('/api/runs/async', { run_id: 'mismatched', plan: { id: 'plan-mismatched', nodes } }))
          .status,
      ).toBe(201);
      await eventually(
        () => db.query(`SELECT 1 FROM runtime_run_steps WHERE run_id = $1 AND step_key = 'nap'`, [runKey]),
        (res) => res.rows.length === 1,
        'napping',
      );
      await crash();
      // Another op in the step's slot: what a replay that reaches its ops in a new order meets.
      const moved = await dbos.query(
        `UPDATE dbos.operation_outputs SET function_name = 'step|plan-mismatched:elsewhere'
          WHERE workflow_uuid = $1 AND function_name = 'step|plan-mismatched:first'`,
        [runKey],
      );
      expect(moved.rowCount).toBe(1);

      await boot();
      const run = await eventually(
        () =>
          db.query<{ status: string; error: string | null }>(
            `SELECT status, error FROM runtime_runs WHERE id = $1`,
            [runKey],
          ),
        (res) => res.rows[0]?.status !== 'running' && res.rows[0]?.status !== 'waiting',
        'the recovered run ended',
      );
      expect(run.rows[0]!.status).toBe('error');
      expect(run.rows[0]!.error).toMatch(
        /step\|plan-mismatched:elsewhere was recorded when step\|plan-mismatched:first was expected/,
      );
      expect([hits.get('/first'), hits.get('/after')]).toEqual([1, undefined]);
    } finally {
      await new Promise((r) => fixture.close(r));
    }
  }, 120_000);

  it('leaves a run that ended while its workflow was down as it ended: recovery writes nothing to it and drops its file blobs', async () => {
    const ids = [`${MOCK_USER_ID}:finished`, `${MOCK_USER_ID}:reaped`];
    for (const runId of ['finished', 'reaped']) {
      const nodes = [{ kind: 'delay', id: 'nap', ms: 20_000 }];
      expect(
        (await post('/api/runs/async', { run_id: runId, plan: { id: `plan-${runId}`, nodes } })).status,
      ).toBe(201);
    }
    await eventually(
      () => db.query(`SELECT 1 FROM runtime_run_steps WHERE run_id = ANY($1) AND step_key = 'nap'`, [ids]),
      (res) => res.rows.length === 2,
      'both napping',
    );
    const attempts = await recoveries(['finished', 'reaped']);
    await crash();
    await db.query(`UPDATE runtime_runs SET status = 'completed', finished_at = now() WHERE id = $1`, [
      ids[0],
    ]);
    await db.query(
      `UPDATE runtime_runs SET status = 'error', error = 'Reaped while the service was down', finished_at = now()
        WHERE id = $1`,
      [ids[1]],
    );
    const history = async (): Promise<unknown[]> =>
      (
        await db.query(
          `SELECT r.id, r.status, r.error, r.outputs::text, r.finished_at::text, s.step_key, s.status AS step,
                  s.started_at::text AS step_started, s.finished_at::text AS step_finished
             FROM runtime_runs r LEFT JOIN runtime_run_steps s ON s.run_id = r.id
            WHERE r.id = ANY($1) ORDER BY r.id, s.step_key`,
          [ids],
        )
      ).rows;
    const before = await history();
    for (const id of ids) {
      await db.query(
        `INSERT INTO runtime_blobs (id, run_id, filename, mime_type, size_bytes, data)
           VALUES (gen_random_uuid(), $1, 'left.txt', 'text/plain', 4, 'left'::bytea)`,
        [id],
      );
    }

    await boot();
    const workflows = await eventually(
      () =>
        dbos.query<{ status: string; error: string | null; recovery_attempts: string }>(
          `SELECT status, error, recovery_attempts FROM dbos.workflow_status
            WHERE workflow_uuid = ANY($1) ORDER BY workflow_uuid`,
          [ids],
        ),
      (res) => res.rows.every((w) => w.status === 'SUCCESS' || w.status === 'ERROR'),
      'both workflows ended',
    );
    expect(workflows.rows.map((w) => [w.status, /Run already ended/.test(w.error ?? '')])).toEqual([
      ['SUCCESS', false],
      ['ERROR', true],
    ]);
    expect(workflows.rows.map((w, i) => Number(w.recovery_attempts) > attempts[i]!)).toEqual([true, true]);
    expect(await history()).toEqual(before);
    expect((await db.query(`SELECT 1 FROM runtime_blobs WHERE run_id = ANY($1)`, [ids])).rows).toEqual([]);
  }, 120_000);

  it('ends a run killed after it completed, before DBOS recorded that, as it completed: its workflow succeeds with no write to it, and its id answers what it recorded', async () => {
    const runKey = `${MOCK_USER_ID}:end-unrecorded`;
    const plan = {
      id: 'plan-end-unrecorded',
      nodes: [{ kind: 'waitForEvent', id: 'approve', topic: 'approval', timeoutMs: WINDOW_MS }],
    };
    expect((await post('/api/runs/async', { run_id: 'end-unrecorded', plan })).status).toBe(201);
    await eventually(
      () => parkedIn('end-unrecorded'),
      (p) => p.length === 1,
      'the approval parked',
    );
    const sysUrl = new URL(databaseUrl);
    sysUrl.pathname = `${sysUrl.pathname}_dbos`;
    const holder = new Client({ connectionString: sysUrl.toString() });
    await holder.connect();
    try {
      // Held, DBOS can't record the workflow's end on its status row: the run completes, and the kill lands before DBOS records that.
      await holder.query('BEGIN');
      await holder.query(`SELECT 1 FROM dbos.workflow_status WHERE workflow_uuid = $1 FOR NO KEY UPDATE`, [
        runKey,
      ]);
      expect(
        (await post('/api/runs/end-unrecorded/events', { topic: 'approval', payload: { ok: true } })).status,
      ).toBe(200);
      await eventually(
        () => db.query(`SELECT status FROM runtime_runs WHERE id = $1`, [runKey]),
        (res) => res.rows[0]?.status === 'completed',
        'the run completed',
      );
      await crash();
    } finally {
      await holder.query('ROLLBACK');
      await holder.end();
    }
    const workflow = (): Promise<{ status: string }[]> =>
      dbos
        .query<{ status: string }>(`SELECT status FROM dbos.workflow_status WHERE workflow_uuid = $1`, [
          runKey,
        ])
        .then((res) => res.rows);
    expect(await workflow()).toEqual([{ status: 'PENDING' }]);
    const history = async (): Promise<unknown[]> =>
      (
        await db.query(
          `SELECT r.status, r.error, r.outputs::text, r.finished_at::text, r.decided_by, s.step_key,
                  s.status AS step, s.output::text AS step_output, s.finished_at::text AS step_finished
             FROM runtime_runs r JOIN runtime_run_steps s ON s.run_id = r.id WHERE r.id = $1`,
          [runKey],
        )
      ).rows;
    const before = await history();

    await boot();
    expect(
      await eventually(workflow, (rows) => rows[0]?.status !== 'PENDING', 'the recovered workflow ending'),
    ).toEqual([{ status: 'SUCCESS' }]);
    expect(await history()).toEqual(before);
    const resent = await post('/api/runs', { run_id: 'end-unrecorded', plan });
    expect([resent.status, await resent.json()]).toEqual([
      201,
      {
        planId: 'plan-end-unrecorded',
        outputs: { approve: { ok: true } },
        trace: [],
        run_id: 'end-unrecorded',
      },
    ]);
  }, 120_000);

  it('ends a run holding a decision its workflow can no longer resume, keeping who decided, and leaves one it can resume', async () => {
    const approval = { kind: 'waitForEvent', id: 'approve', topic: 'approval', timeoutMs: 4_000 };
    const runIds = ['stranded', 'failed', 'resumable'];
    const scoped = runIds.map((runId) => `${MOCK_USER_ID}:${runId}`);
    for (const runId of runIds) {
      expect(
        (await post('/api/runs/async', { run_id: runId, plan: { id: `plan-${runId}`, nodes: [approval] } }))
          .status,
      ).toBe(201);
    }
    await eventually(
      () =>
        db.query(`SELECT 1 FROM runtime_run_steps WHERE run_id = ANY($1) AND waiting_topic IS NOT NULL`, [
          scoped,
        ]),
      (res) => res.rows.length === 3,
      'all three parked',
    );
    await db.query(
      `UPDATE runtime_run_steps SET claimed_at = now(), claimed_by = $2, claimed_payload = '{"d":"never taken"}'
        WHERE run_id = ANY($1)`,
      [scoped, MOCK_USER_ID],
    );
    await crash();
    // Another application version's, as after DBOS_APP_VERSION changed: this one never recovers it.
    await dbos.query(
      `UPDATE dbos.workflow_status SET application_version = 'another' WHERE workflow_uuid = $1`,
      [`${MOCK_USER_ID}:stranded`],
    );
    // As one whose workflow failed and whose row the crash kept from saying so.
    await dbos.query(`UPDATE dbos.workflow_status SET status = 'ERROR' WHERE workflow_uuid = $1`, [
      `${MOCK_USER_ID}:failed`,
    ]);
    // Past all waits' windows by the max the reboot runs with.
    await new Promise((r) => setTimeout(r, 4_000 + 6_000));

    // Holding the recorded outputs keeps the resumable run parked while the boot reaper looks at it.
    await dbos.query('BEGIN');
    await dbos.query('LOCK TABLE dbos.operation_outputs IN ACCESS EXCLUSIVE MODE');
    try {
      await boot({ RUN_MAX_DURATION_SECONDS: '5' });
      for (const runId of ['stranded', 'failed']) {
        const reaped = await eventually(
          () =>
            db.query(
              `SELECT r.status, r.error, r.decided_by AS slot,
                      (SELECT string_agg(s.decided_by::text, ',') FROM runtime_run_steps s WHERE s.run_id = r.id) AS decided_by
                 FROM runtime_runs r WHERE r.run_id = $1`,
              [runId],
            ),
          (res) => res.rows[0]?.status === 'error',
          `the ${runId} run reaped`,
        );
        expect(reaped.rows[0]).toMatchObject({ decided_by: MOCK_USER_ID, slot: MOCK_USER_ID });
        expect(reaped.rows[0].error).toBe(
          'Decided, but the run could not resume to take the decision — run it again',
        );
      }
      const resumable = await db.query(`SELECT status FROM runtime_runs WHERE run_id = 'resumable'`);
      expect(resumable.rows[0].status).toBe('waiting');
    } finally {
      await dbos.query('ROLLBACK');
    }
    expect((await completed('resumable')).outputs).toEqual({ approve: null });
  }, 120_000);

  it('keeps a claim a cancel left while its wait was taking it, when the workflow stops at entry, until its run is long over', async () => {
    const runKey = `${MOCK_USER_ID}:never-resumed`;
    const nodes = [{ kind: 'waitForEvent', id: 'approve', topic: 'approval', timeoutMs: WINDOW_MS }];
    expect(
      (await post('/api/runs/async', { run_id: 'never-resumed', plan: { id: 'plan-never-resumed', nodes } }))
        .status,
    ).toBe(201);
    await eventually(
      () => parkedIn('never-resumed'),
      (p) => p.length === 1,
      'the approval parked',
    );
    const sysUrl = new URL(databaseUrl);
    sysUrl.pathname = `${sysUrl.pathname}_dbos`;
    const holder = new Client({ connectionString: sysUrl.toString() });
    await holder.connect();
    try {
      // The take cannot commit, so the cancel lands while the run is taking the decision, and the crash ends that take.
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE dbos.operation_outputs IN EXCLUSIVE MODE');
      expect(
        (await post('/api/runs/never-resumed/events', { topic: 'approval', payload: { d: 'x' } })).status,
      ).toBe(200);
      await waitingIn(dbos, /INSERT INTO\s+"?dbos"?\.operation_outputs/i, {
        behind: await pidOf(holder),
        withinMs: 30_000,
      });
      expect((await post('/api/runs/never-resumed/cancel', {})).status).toBe(200);
      await crash();
    } finally {
      await holder.query('ROLLBACK');
      await holder.end();
    }
    const stepOf = async (): Promise<Record<string, unknown>> =>
      (
        await db.query(
          `SELECT status, waiting_topic, claimed_by, decided_by FROM runtime_run_steps WHERE run_id = $1`,
          [runKey],
        )
      ).rows[0] as Record<string, unknown>;
    const left = { status: 'running', waiting_topic: null, claimed_by: MOCK_USER_ID, decided_by: null };
    expect(await stepOf()).toEqual(left);

    // As a recovery of it would: the workflow runs again on a run that has already ended.
    await dbos.query(`UPDATE dbos.workflow_status SET status = 'PENDING' WHERE workflow_uuid = $1`, [runKey]);
    await boot();
    await eventually(
      () =>
        dbos.query<{ status: string }>(`SELECT status FROM dbos.workflow_status WHERE workflow_uuid = $1`, [
          runKey,
        ]),
      (res) => res.rows[0]?.status === 'ERROR',
      'the workflow stopped at its entry',
    );
    expect(await stepOf()).toEqual(left);
    const detail = await json('/api/runs/never-resumed');
    const step = (detail.steps as Array<Record<string, unknown>>)[0]!;
    expect([detail.status, detail.waiting, detail.decided_by, step.waiting, step.decided_by]).toEqual([
      'cancelled',
      null,
      null,
      null,
      null,
    ]);
    const listed = ((await json('/api/runs/waiting')).runs as Array<Record<string, unknown>>).filter(
      (r) => r.run_id === 'never-resumed',
    );
    expect(listed).toEqual([]);

    await db.query(`UPDATE runtime_runs SET finished_at = now() - interval '2 hours' WHERE id = $1`, [
      runKey,
    ]);
    await crash();
    await boot();
    await eventually(
      () => stepOf(),
      (s) => s.claimed_by === null,
      'the boot reap dropping the claim',
    );
    expect((await json('/api/runs/never-resumed')).status).toBe('cancelled');
  }, 120_000);

  it('shows a called run that a crash ran again asleep until the deadline its Wait parked on again, which is when it wakes', async () => {
    const childId = await deploy(
      url(''),
      ir(
        [
          irNode('trigger', 'orchestr:tool_trigger', { tool_name: 'nap', description: 'Sleeps', inputs: [] }),
          irNode('pause', 'orchestr:wait_for_duration', { amount: PARKED_WAIT_MINUTES, unit: 'minutes' }),
        ],
        [irEdge('trigger', 'pause')],
      ),
    );
    const caller = ir([irNode('call', 'orchestr:call_workflow', { workflow_id: childId })], []);
    expect(
      (await post('/api/runs/from-ir', { run_id: 'call-again', await_ms: 0, workflow_ir: caller })).ok,
    ).toBe(true);
    const [firstPark] = await eventually(
      async () =>
        (
          await db.query<{ run_id: string; waiting_timeout_at: Date }>(
            `SELECT r.run_id, s.waiting_timeout_at FROM runtime_runs r JOIN runtime_run_steps s ON s.run_id = r.id
              WHERE r.workflow_id = $1 AND s.step_key = 'pause' AND s.waiting_timeout_at IS NOT NULL`,
            [childId],
          )
        ).rows,
      (rows) => rows.length === 1,
      'the called run parked',
    );

    await crash();
    await boot();
    const pauseOf = (detail: Record<string, unknown>): Record<string, unknown> | undefined =>
      (detail.steps as Array<Record<string, unknown>>).find((s) => s.step_key === 'pause');
    const untilOf = (waiting: unknown): unknown => (waiting as { until?: unknown } | null)?.until;
    const shown: Array<{ run: unknown; step: unknown }> = [];
    const giveUpAt = Date.now() + 3 * 60_000;
    let detail = await json(`/api/runs/${firstPark!.run_id}`);
    while (['running', 'waiting'].includes(detail.status as string) && Date.now() < giveUpAt) {
      if (detail.status === 'waiting') {
        shown.push({ run: untilOf(detail.waiting), step: untilOf(pauseOf(detail)?.waiting) });
      }
      await new Promise((r) => setTimeout(r, 250));
      detail = await json(`/api/runs/${firstPark!.run_id}`);
    }
    expect(detail.status).toBe('completed');
    const paused = pauseOf(detail)!;
    const sleptUntil = (paused.output as { slept_until: string }).slept_until;
    expect(Date.parse(sleptUntil)).toBeGreaterThan(firstPark!.waiting_timeout_at.getTime());
    expect(shown.at(-1)).toEqual({ run: sleptUntil, step: sleptUntil });
    expect(Date.parse(paused.finished_at as string)).toBeGreaterThanOrEqual(Date.parse(sleptUntil));
    await completed('call-again');
  }, 240_000);

  it('ends a waiting run whose stored start is too deep to load again before anything loads it, and takes up every other one', async () => {
    const start = async (runId: string, trigger: unknown): Promise<void> => {
      const nodes = [{ kind: 'waitForEvent', id: 'approve', topic: 'approval', timeoutMs: WINDOW_MS }];
      const plan = { id: `plan-${runId}`, nodes };
      expect((await post('/api/runs/async', { run_id: runId, plan, trigger_payload: trigger })).status).toBe(
        201,
      );
      await eventually(
        () => parkedIn(runId),
        (p) => p.length === 1,
        `${runId} parked`,
      );
    };
    const [deep, small, large] = ['start-too-deep', 'start-small', 'start-large'];
    await start(deep, { name: 'Ada' });
    await start(small, { name: 'Ada' });
    await start(large, { rows: Array.from({ length: 20_000 }, (_, id) => ({ id, name: 'Ada Lovelace' })) });
    const byId = [large, small, deep];
    const before = await recoveries(byId);

    await crash();
    // As a release before v0.2.36 could store one.
    const nest = `${'['.repeat(2_500)}${']'.repeat(2_500)}`;
    await dbos.query(
      `UPDATE dbos.workflow_status SET inputs = replace(inputs, '"Ada"', $2) WHERE workflow_uuid = $1`,
      [`${MOCK_USER_ID}:${deep}`, `[${Array.from({ length: 30 }, () => nest).join()}]`],
    );
    await boot();

    const ended = await json(`/api/runs/${deep}`);
    expect(ended).toMatchObject({ status: 'error', error: START_TOO_LARGE });
    expect((ended.steps as Array<{ status: string }>).map((s) => s.status)).not.toContain('waiting');
    const { rows } = await dbos.query<{ status: string }>(
      `SELECT status FROM dbos.workflow_status WHERE workflow_uuid = $1`,
      [`${MOCK_USER_ID}:${deep}`],
    );
    expect(rows).toEqual([{ status: 'CANCELLED' }]);
    expect(service!.log().split('was ended before the launch').length - 1).toBe(1);

    expect(await recoveries(byId)).toEqual([before[0]! + 1, before[1]! + 1, before[2]]);
    for (const runId of [small, large]) {
      expect(
        (await post(`/api/runs/${runId}/events`, { topic: 'approval', payload: { ok: true } })).status,
      ).toBe(200);
      await completed(runId);
    }
  }, 120_000);
});
