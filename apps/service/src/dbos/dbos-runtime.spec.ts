import type { ConfigService } from '@nestjs/config';
import { DBOS } from '@dbos-inc/dbos-sdk';

import { ShutdownDeadline } from '../common/shutdown-deadline';
import type { EnvConfig } from '../config/env.config';
import type { JobsLifecycle } from '../jobs/jobs.module';
import type { CodeRunner } from '../runtime/code-runner';
import type { DagInterpreter } from '../runtime/dag-interpreter';
import { DbosLifecycle } from './dbos.lifecycle';
import { DbosRuntime } from './dbos-runtime';

jest.mock('@dbos-inc/dbos-sdk', () => {
  const done = (): Promise<unknown> => Promise.resolve(null);
  return {
    DBOS: {
      registerWorkflow: jest.fn((fn: unknown) => fn),
      isWithinWorkflow: jest.fn(() => false),
      setConfig: jest.fn(),
      launch: jest.fn(),
      shutdown: jest.fn(done),
      send: jest.fn(done),
      cancelWorkflow: jest.fn(done),
      deleteWorkflows: jest.fn(done),
      startWorkflow: jest.fn(() => () => Promise.resolve({ getResult: done })),
      listWorkflows: jest.fn(() => Promise.resolve([])),
      listWorkflowSteps: jest.fn(done),
      getWorkflowStatus: jest.fn(done),
      retrieveWorkflow: jest.fn(() => ({ getStatus: done, getResult: done })),
    },
    DBOSClient: { create: jest.fn() },
    Error: {
      DBOSConflictingWorkflowError: class extends Error {},
      DBOSMaxRecoveryAttemptsExceededError: class extends Error {},
    },
    StatusString: {
      PENDING: 'PENDING',
      ENQUEUED: 'ENQUEUED',
      SUCCESS: 'SUCCESS',
      ERROR: 'ERROR',
      CANCELLED: 'CANCELLED',
      MAX_RECOVERY_ATTEMPTS_EXCEEDED: 'MAX_RECOVERY_ATTEMPTS_EXCEEDED',
    },
  };
});

// Read as the file loads: each test clears the mocks.
const REGISTERED = [
  ...((DBOS.registerWorkflow as jest.Mock).mock.calls as Array<
    [unknown, { name: string; maxRecoveryAttempts: number }]
  >),
];

it('lets DBOS give up no run for the number of its starts', () => {
  expect(REGISTERED.map(([, { name, maxRecoveryAttempts }]) => [name, maxRecoveryAttempts])).toEqual([
    ['orchestr.runPlan', Number.MAX_SAFE_INTEGER],
    ['orchestr.runPlan.v2', Number.MAX_SAFE_INTEGER],
    ['orchestr.runPlan.v3', Number.MAX_SAFE_INTEGER],
  ]);
});

const DBOS_CALLS = [
  'send',
  'cancelWorkflow',
  'deleteWorkflows',
  'startWorkflow',
  'listWorkflows',
  'listWorkflowSteps',
  'getWorkflowStatus',
  'retrieveWorkflow',
] as const;
const dbosCalled = (): number =>
  DBOS_CALLS.reduce((n, call) => n + (DBOS[call] as unknown as jest.Mock).mock.calls.length, 0);

const config = (env: Partial<EnvConfig>): ConfigService<{ env: EnvConfig }, true> =>
  ({
    get: () =>
      ({
        databaseUrl: 'postgresql://orchestr:orchestr@localhost:5432/orchestr_svc',
        dbosSystemDatabaseUrl: '',
        dbosAppVersion: '',
        dbosExecutorId: '',
        ...env,
      }) as EnvConfig,
  }) as unknown as ConfigService<{ env: EnvConfig }, true>;

const jobs = { stop: () => Promise.resolve() } as unknown as JobsLifecycle;
const code = { stop: () => Promise.resolve() } as unknown as CodeRunner;

const PLAN = { id: 'plan', nodes: [] };

// Every method the runtime offers, so one added later is held to the launch as well.
const METHODS = Object.getOwnPropertyNames(DbosRuntime.prototype).filter(
  (name) => !['constructor', 'launched', 'notLaunched', 'outsideWorkflowOnceLaunched'].includes(name),
);

function callEach(runtime: DbosRuntime): Array<{ method: string; call: Promise<unknown> }> {
  return METHODS.map((method) => {
    const fn = (runtime as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>)[method]!;
    const call = fn.call(
      runtime,
      method === 'startDurably' ? PLAN : 'run',
      { runId: 'run', externalUserId: 'u' },
      {},
      'key',
    );
    call.catch(() => undefined);
    return { method, call };
  });
}

const settled = async (call: Promise<unknown>): Promise<boolean> => {
  let done = false;
  void call.then(
    () => (done = true),
    () => (done = true),
  );
  await new Promise((resolve) => setImmediate(resolve));
  return done;
};

describe('DbosRuntime, held to the launch', () => {
  beforeEach(() => jest.clearAllMocks());

  it('offers the calls the service makes of DBOS', () => {
    expect(METHODS.sort()).toEqual(
      [
        'canResume',
        'cancelWorkflow',
        'forgetWorkflow',
        'getRunStatus',
        'holdsWorkflow',
        'recordOf',
        'sendEvent',
        'startDurably',
        'startedWith',
        'stepReturned',
        'wontResume',
        'workflowStates',
      ].sort(),
    );
  });

  it('holds every call until DBOS has launched, then lets each through', async () => {
    let launch!: () => void;
    (DBOS.launch as jest.Mock).mockReturnValue(new Promise<void>((resolve) => (launch = resolve)));
    const runtime = new DbosRuntime({} as DagInterpreter);
    const lifecycle = new DbosLifecycle(
      config({ dbosEnabled: true }),
      runtime,
      jobs,
      code,
      new ShutdownDeadline(),
    );
    const booting = lifecycle.onApplicationBootstrap();

    const calls = callEach(runtime);
    for (const { method, call } of calls) expect([method, await settled(call)]).toEqual([method, false]);
    expect(dbosCalled()).toBe(0);

    launch();
    await booting;
    for (const { call } of calls) await call;
    expect(dbosCalled()).toBeGreaterThanOrEqual(METHODS.length);
  });

  it('fails every call, rather than holding it, once DBOS will not launch', async () => {
    const runtime = (): DbosRuntime => new DbosRuntime({} as DagInterpreter);

    (DBOS.launch as jest.Mock).mockRejectedValue(new Error('no system database'));
    const failed = runtime();
    await expect(
      new DbosLifecycle(
        config({ dbosEnabled: true }),
        failed,
        jobs,
        code,
        new ShutdownDeadline(),
      ).onApplicationBootstrap(),
    ).rejects.toThrow('no system database');

    const off = runtime();
    await new DbosLifecycle(
      config({ dbosEnabled: false }),
      off,
      jobs,
      code,
      new ShutdownDeadline(),
    ).onApplicationBootstrap();

    const stopped = runtime();
    new DbosLifecycle(
      config({ dbosEnabled: true }),
      stopped,
      jobs,
      code,
      new ShutdownDeadline(),
    ).onModuleDestroy();

    for (const [runtimeOf, reason] of [
      [failed, 'DBOS failed to launch: no system database'],
      [off, 'DBOS is off (DBOS_ENABLED=false)'],
      [stopped, 'the service is stopping'],
    ] as const) {
      for (const { call } of callEach(runtimeOf)) await expect(call).rejects.toThrow(reason);
    }
    expect(dbosCalled()).toBe(0);
  });

  it('keeps every call going through once DBOS has launched, whatever a later stop says', async () => {
    (DBOS.launch as jest.Mock).mockResolvedValue(undefined);
    const runtime = new DbosRuntime({} as DagInterpreter);
    const lifecycle = new DbosLifecycle(
      config({ dbosEnabled: true }),
      runtime,
      jobs,
      code,
      new ShutdownDeadline(),
    );
    await lifecycle.onApplicationBootstrap();
    lifecycle.onModuleDestroy();

    for (const { call } of callEach(runtime)) await call;
    expect(dbosCalled()).toBeGreaterThanOrEqual(METHODS.length);
  });
});

describe('DbosRuntime, for data it would store', () => {
  const runtimeWith = (maxRequestBodyBytes: number): DbosRuntime => {
    const runtime = new DbosRuntime(
      {} as DagInterpreter,
      undefined,
      undefined,
      config({ maxRequestBodyBytes }),
    );
    runtime.launched();
    return runtime;
  };
  const deep = JSON.parse(`${'['.repeat(300)}${']'.repeat(300)}`) as unknown;
  const pieces = Array.from({ length: 500_000 }, () => ({}));
  const refusal = (code: string) => ({ status: 400, details: { code } });

  beforeEach(() => jest.clearAllMocks());

  it('refuses a start whose trigger, pins or plan is nested too deeply or has too many pieces, and a plan too large to run, before DBOS sees it', async () => {
    const runtime = runtimeWith(2_097_152);
    const start = (data: Record<string, unknown>, plan: unknown = PLAN) =>
      runtime.startDurably(plan as never, { externalUserId: 'u', runId: 'run', ...data });

    await expect(start({ initialScope: { trigger: { a: deep } } })).rejects.toMatchObject(
      refusal('data_too_deep'),
    );
    await expect(start({ initialScope: { trigger: pieces } })).rejects.toMatchObject(
      refusal('data_too_many_pieces'),
    );
    await expect(start({ pins: { step: deep } })).rejects.toMatchObject(refusal('data_too_deep'));
    await expect(start({}, { ...PLAN, nodes: [{ props: deep }] })).rejects.toMatchObject(
      refusal('data_too_deep'),
    );
    const large = {
      ...PLAN,
      nodes: Array.from({ length: 10_001 }, (_, i) => ({ id: `s${i}`, kind: 'delay' })),
    };
    await expect(start({}, large)).rejects.toMatchObject(refusal('plan_too_large'));
    expect(dbosCalled()).toBe(0);

    await start({ initialScope: { trigger: { a: 1 } }, pins: { step: [1] } });
    expect(DBOS.startWorkflow).toHaveBeenCalledTimes(1);
  });

  it('refuses the answer to a wait alike, and sets no maximum of pieces where no byte limit is set', async () => {
    const runtime = runtimeWith(2_097_152);
    await expect(runtime.sendEvent('run', 'approval', { note: deep })).rejects.toMatchObject(
      refusal('data_too_deep'),
    );
    await expect(runtime.sendEvent('run', 'approval', pieces)).rejects.toMatchObject(
      refusal('data_too_many_pieces'),
    );
    expect(dbosCalled()).toBe(0);

    await runtimeWith(0).sendEvent('run', 'approval', pieces);
    await expect(runtimeWith(0).sendEvent('run', 'approval', deep)).rejects.toMatchObject(
      refusal('data_too_deep'),
    );
    expect(DBOS.send).toHaveBeenCalledTimes(1);
  });
});

describe('DbosRuntime, for retention', () => {
  const launched = (): DbosRuntime => {
    const runtime = new DbosRuntime({} as DagInterpreter);
    runtime.launched();
    return runtime;
  };

  beforeEach(() => jest.clearAllMocks());

  it('workflowStates answers ended for SUCCESS, ERROR, CANCELLED and MAX_RECOVERY_ATTEMPTS_EXCEEDED, live for any other status, and nothing for an id DBOS does not hold, asking by exactly the ids given', async () => {
    const held = [
      ['done', 'SUCCESS'],
      ['failed', 'ERROR'],
      ['cancelled', 'CANCELLED'],
      ['exhausted', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED'],
      ['pending', 'PENDING'],
      ['enqueued', 'ENQUEUED'],
    ];
    (DBOS.listWorkflows as jest.Mock).mockResolvedValueOnce(
      held.map(([workflowID, status]) => ({ workflowID, status })),
    );
    const ids = [...held.map(([id]) => id!), 'unknown'];

    const states = await launched().workflowStates(ids);

    expect(DBOS.listWorkflows).toHaveBeenCalledTimes(1);
    expect(DBOS.listWorkflows).toHaveBeenCalledWith({
      workflowIDs: ids,
      loadInput: false,
      loadOutput: false,
    });
    expect(Object.fromEntries(states)).toEqual({
      done: 'ended',
      failed: 'ended',
      cancelled: 'ended',
      exhausted: 'ended',
      pending: 'live',
      enqueued: 'live',
    });
  });

  it('forgetWorkflow deletes exactly that one workflow, without children', async () => {
    await launched().forgetWorkflow('owner:run-1');

    expect(DBOS.deleteWorkflows).toHaveBeenCalledTimes(1);
    expect(DBOS.deleteWorkflows).toHaveBeenCalledWith(['owner:run-1'], false);
  });
});
