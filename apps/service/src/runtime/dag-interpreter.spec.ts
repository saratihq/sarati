import type { RuntimeRunStatus } from '../database/entities/runtime-run.entity';
import { DbosDurableStep, RowGatedDurableStep } from '../dbos/dbos-durable-step';
import {
  DeterminismError,
  PassThroughDurableStep,
  RunCancelledError,
  type DurableStep,
} from '../providers/durable-step';
import { substrate } from '../providers/durable-step.testkit';
import type { ManagedIntegrationProvider } from '../providers/managed-integration-provider';
import type { CodeRunner } from './code-runner';
import { DagInterpreter } from './dag-interpreter';
import { eventTopicFor } from './event-wait';
import type { DagActionNode, DagNode, DagPlan, Guard } from './dag-plan';
import { FatalStepDurable } from './fatal-step.testkit';

/**
 * The gating scheduler's OWN semantics, on hand-built DagPlans: run/skip gating, IF port routing,
 * fan-in OR-join, nested-scope forEach/parallel, and error lanes. `forEach`/`parallel` have no IR
 * source, so they can only be proven here.
 */

/** Deterministic echo provider: every action returns `{ ran, props }`; `fail` throws. */
function echoProvider(fail: (actionId: string) => boolean = () => false): ManagedIntegrationProvider {
  return {
    key: 'echo',
    runAction: (input) =>
      fail(input.actionId)
        ? Promise.reject(new Error(`boom:${input.actionId}`))
        : Promise.resolve({ output: { ran: input.actionId, props: input.props } }),
    enableTrigger: () => Promise.resolve(),
    pollTrigger: () => Promise.resolve([]),
    disableTrigger: () => Promise.resolve(),
  };
}

const guard = (source: string, port = 0): Guard => ({ source, port });

function action(
  id: string,
  props: Record<string, unknown> = {},
  guards: Guard[] = [],
  extra: Partial<DagActionNode> = {},
): DagNode {
  return { kind: 'action', id, actionId: `act.${id}`, props, guards, ...extra };
}

const plan = (nodes: DagNode[]): DagPlan => ({ id: 'dag', nodes });

describe('DagInterpreter (gating scheduler)', () => {
  const interpreter = new DagInterpreter(echoProvider());

  it('runs a linear chain and passes an upstream output into a downstream step', async () => {
    const result = await interpreter.run(
      plan([action('a'), action('b', { up: '{{a.ran}}' }, [guard('a')])]),
      { externalUserId: 'u' },
    );
    expect(result.outputs.a).toEqual({ ran: 'act.a', props: {} });
    expect(result.outputs.b).toEqual({ ran: 'act.b', props: { up: 'act.a' } });
    // Execution order is the plan's topo order (observability trace).
    expect(result.trace.map((t) => t.nodeId)).toEqual(['a', 'b']);
  });

  it('IF: runs the live port, SKIPS the dead port (writes nothing)', async () => {
    const built = (flag: boolean): DagPlan =>
      plan([
        { kind: 'if', id: 'check', condition: { left: flag, op: 'truthy' }, guards: [] },
        action('yes', {}, [guard('check', 0)]),
        action('no', {}, [guard('check', 1)]),
      ]);
    const truthy = await interpreter.run(built(true), { externalUserId: 'u' });
    expect(truthy.outputs.yes).toEqual({ ran: 'act.yes', props: {} });
    expect(truthy.outputs.no).toBeUndefined(); // dead branch — never recorded
    expect(truthy.outputs.check).toBeUndefined(); // an IF produces no scope output

    const falsy = await interpreter.run(built(false), { externalUserId: 'u' });
    expect(falsy.outputs.no).toEqual({ ran: 'act.no', props: {} });
    expect(falsy.outputs.yes).toBeUndefined();
  });

  it('skip propagates: a node guarded only by a skipped node is itself skipped', async () => {
    const result = await interpreter.run(
      plan([
        { kind: 'if', id: 'check', condition: { left: false, op: 'truthy' }, guards: [] },
        action('dead', {}, [guard('check', 0)]), // else port — skipped
        action('deadChild', {}, [guard('dead')]), // only inflow is the skipped node
        action('alive', {}, [guard('check', 1)]), // else port — runs
      ]),
      { externalUserId: 'u' },
    );
    expect(result.outputs.dead).toBeUndefined();
    expect(result.outputs.deadChild).toBeUndefined(); // skip cascades through the dead node
    expect(result.outputs.alive).toEqual({ ran: 'act.alive', props: {} });
  });

  it('fan-in OR-join: a node with N guards runs ONCE when ANY live path reaches it', async () => {
    // split → m1, split → m2, m1 → join, m2 → join (diamond) — join has 2 guards.
    const result = await interpreter.run(
      plan([
        action('split'),
        action('m1', {}, [guard('split')]),
        action('m2', {}, [guard('split')]),
        action('join', {}, [guard('m1'), guard('m2')]),
      ]),
      { externalUserId: 'u' },
    );
    expect(result.trace.filter((t) => t.nodeId === 'join')).toHaveLength(1); // ONCE
    expect(result.outputs.join).toEqual({ ran: 'act.join', props: {} });
  });

  it('forEach: runs the nested body per element in a child scope; output is the per-iteration array', async () => {
    const body: DagPlan = { id: 'dag#each', nodes: [action('call', { v: '{{letter}}' }, [])] };
    const result = await interpreter.run(
      plan([
        action('seed', { items: ['a', 'b', 'c'] }),
        {
          kind: 'forEach',
          id: 'each',
          items: '{{seed.props.items}}',
          itemVar: 'letter',
          body,
          guards: [guard('seed')],
        },
      ]),
      { externalUserId: 'u' },
    );
    const iterations = result.outputs.each as Array<{ call: { props: { v: string } } }>;
    expect(iterations).toHaveLength(3);
    expect(iterations.map((it) => it.call.props.v)).toEqual(['a', 'b', 'c']);
    // Path-scoped durable/trace keys keep iterations distinct.
    expect(result.trace.map((t) => t.nodeId)).toEqual(['seed', 'each#0/call', 'each#1/call', 'each#2/call']);
  });

  it('parallel: runs each nested branch in its own scope, merging new outputs back', async () => {
    const left: DagPlan = { id: 'dag#l', nodes: [action('left', { side: 'L' })] };
    const right: DagPlan = { id: 'dag#r', nodes: [action('right', { side: 'R' })] };
    const result = await interpreter.run(
      plan([{ kind: 'parallel', id: 'fork', branches: [left, right], guards: [] }]),
      { externalUserId: 'u' },
    );
    expect(result.outputs.left).toEqual({ ran: 'act.left', props: { side: 'L' } });
    expect(result.outputs.right).toEqual({ ran: 'act.right', props: { side: 'R' } });
  });

  it('delay: pauses via the DurableStep with a plan-scoped, path-scoped key', async () => {
    const sleeps: Array<{ name: string; ms: number }> = [];
    const recording = substrate({
      sleep: (name, ms) => {
        sleeps.push({ name, ms });
        return Promise.resolve();
      },
      receive: () => Promise.resolve(null),
    });
    await interpreter.run(
      plan([
        action('before'),
        { kind: 'delay', id: 'wait', ms: 40, guards: [guard('before')] },
        action('after', {}, [guard('wait')]),
      ]),
      { externalUserId: 'u', durable: recording },
    );
    expect(sleeps).toEqual([{ name: 'dag:wait', ms: 40 }]);
  });

  it('waitForEvent: suspends until an event is delivered, then binds the payload', async () => {
    const durable = new PassThroughDurableStep();
    const runPromise = interpreter.run(
      plan([
        { kind: 'waitForEvent', id: 'approval', topic: 'approve', timeoutMs: 2000, guards: [] },
        action('act', { decision: '{{approval.decision}}' }, [guard('approval')]),
      ]),
      { externalUserId: 'u', durable },
    );
    for (let i = 0; i < 50 && !durable.deliver('approve', { decision: 'ok' }); i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    const result = await runPromise;
    expect(result.outputs.approval).toEqual({ decision: 'ok' });
    expect(result.outputs.act).toEqual({ ran: 'act.act', props: { decision: 'ok' } });
  });

  describe('waits parked at once', () => {
    type Parking = { op: 'waiting' | 'resumed'; stepKey: string; topic?: string };

    const recorderInto = (
      log: Parking[],
      park: (stepKey: string) => Promise<Date | null> = () => Promise.resolve(null),
    ): Parameters<typeof interpreter.run>[1]['recorder'] =>
      ({
        runStarted: () => Promise.resolve(),
        runFinished: () => Promise.resolve(),
        runUnwoundByCancel: () => Promise.resolve(),
        isCancelled: () => Promise.resolve(false),
        stepStarted: () => Promise.resolve(),
        stepFinished: () => Promise.resolve(),
        stepWaiting: (_runId: string, stepKey: string, topic: string) => {
          log.push({ op: 'waiting', stepKey, topic });
          return park(stepKey);
        },
        stepResumed: (_runId: string, stepKey: string) => {
          log.push({ op: 'resumed', stepKey });
          return Promise.resolve();
        },
      }) as unknown as Parameters<typeof interpreter.run>[1]['recorder'];

    const deliverWhenParked = async (
      durable: PassThroughDurableStep,
      topic: string,
      payload: unknown,
    ): Promise<void> => {
      for (let i = 0; i < 100 && !durable.deliver(topic, payload); i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
    };

    it('parks two waits on one topic at once, each receiving on its own step, so an event answers only the step it names', async () => {
      const durable = new PassThroughDurableStep();
      const log: Parking[] = [];
      const running = interpreter.run(
        plan([
          { kind: 'waitForEvent', id: 'first', topic: 'approval', timeoutMs: 5_000, guards: [] },
          { kind: 'waitForEvent', id: 'second', topic: 'approval', timeoutMs: 5_000, guards: [] },
        ]),
        { externalUserId: 'u', durable, runId: 'run-1', recorder: recorderInto(log) },
      );

      for (let i = 0; i < 100 && log.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
      expect(log).toEqual([
        { op: 'waiting', stepKey: 'first', topic: 'approval' },
        { op: 'waiting', stepKey: 'second', topic: 'approval' },
      ]);
      expect(durable.deliver('approval', { decision: 'nobody' })).toBe(false);
      await deliverWhenParked(durable, eventTopicFor('second'), { decision: 'two' });
      await deliverWhenParked(durable, eventTopicFor('first'), { decision: 'one' });

      expect((await running).outputs).toMatchObject({
        first: { decision: 'one' },
        second: { decision: 'two' },
      });
    });

    it('receives waits on topics nothing else shares on the topics themselves, exactly as before', async () => {
      const durable = new PassThroughDurableStep();
      const log: Parking[] = [];
      const running = interpreter.run(
        plan([
          { kind: 'waitForEvent', id: 'legal', topic: 'legal', timeoutMs: 5_000, guards: [] },
          { kind: 'waitForEvent', id: 'finance', topic: 'finance', timeoutMs: 5_000, guards: [] },
        ]),
        { externalUserId: 'u', durable, runId: 'run-1', recorder: recorderInto(log) },
      );

      for (let i = 0; i < 100 && log.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
      expect(log).toEqual([
        { op: 'waiting', stepKey: 'legal', topic: 'legal' },
        { op: 'waiting', stepKey: 'finance', topic: 'finance' },
      ]);
      await deliverWhenParked(durable, 'finance', { decision: 'yes' });
      await deliverWhenParked(durable, 'legal', { decision: 'no' });

      expect((await running).outputs).toMatchObject({
        legal: { decision: 'no' },
        finance: { decision: 'yes' },
      });
    });

    it('receives a single wait inside a loop on its topic every round, the rounds one after another', async () => {
      const topics: string[] = [];
      const recording = substrate({
        sleep: () => Promise.resolve(),
        receive: <T>(_n: string, topic: string): Promise<T | null> => {
          topics.push(topic);
          return Promise.resolve({ round: topics.length } as T);
        },
      });
      const result = await interpreter.run(
        plan([
          {
            kind: 'forEach',
            id: 'each',
            items: '{{trigger.items}}',
            itemVar: 'item',
            body: {
              id: 'dag#each',
              nodes: [
                { kind: 'waitForEvent', id: 'approve', topic: 'approval', timeoutMs: 5_000, guards: [] },
              ],
            },
            guards: [],
          },
        ]),
        {
          externalUserId: 'u',
          durable: recording,
          runId: 'run-1',
          recorder: recorderInto([]),
          initialScope: { trigger: { items: [1, 2] } },
        },
      );
      expect(topics).toEqual(['approval', 'approval']);
      expect(result.outputs.each).toEqual([{ approve: { round: 1 } }, { approve: { round: 2 } }]);
    });

    it('receives waits one after another on one topic on the topic itself, where an earlier version sends', async () => {
      const topics: string[] = [];
      const recording = substrate({
        sleep: () => Promise.resolve(),
        receive: <T>(_n: string, topic: string): Promise<T | null> => {
          topics.push(topic);
          return Promise.resolve({ round: topics.length } as T);
        },
      });
      const result = await interpreter.run(
        plan([
          { kind: 'waitForEvent', id: 'manager', topic: 'approval', timeoutMs: 5_000, guards: [] },
          {
            kind: 'waitForEvent',
            id: 'director',
            topic: 'approval',
            timeoutMs: 5_000,
            guards: [{ source: 'manager', port: 0 }],
          },
        ]),
        { externalUserId: 'u', durable: recording, runId: 'run-1', recorder: recorderInto([]) },
      );
      expect(topics).toEqual(['approval', 'approval']);
      expect(result.outputs).toMatchObject({ manager: { round: 1 }, director: { round: 2 } });
    });

    it('counts an event with no payload as answered and binds null, and only a timeout as unanswered', async () => {
      const answered: Array<[string, boolean | undefined]> = [];
      const recorder = {
        ...recorderInto([]),
        stepResumed: (_runId: string, stepKey: string, took?: boolean) => {
          answered.push([stepKey, took]);
          return Promise.resolve();
        },
      } as unknown as Parameters<typeof interpreter.run>[1]['recorder'];
      const durable = new PassThroughDurableStep();
      const running = interpreter.run(
        plan([
          { kind: 'waitForEvent', id: 'given', topic: 'given', timeoutMs: 5_000, guards: [] },
          { kind: 'waitForEvent', id: 'lapsed', topic: 'lapsed', timeoutMs: 50, guards: [] },
        ]),
        { externalUserId: 'u', durable, runId: 'run-1', recorder },
      );
      await deliverWhenParked(durable, 'given', undefined);

      const result = await running;
      expect(result.outputs).toEqual({ given: null, lapsed: null });
      expect(answered.sort()).toEqual([
        ['given', true],
        ['lapsed', false],
      ]);
    });

    it('receives every wait on its topic in a run recovered from before shared topics were routed by step', async () => {
      const topics: string[] = [];
      const recording = substrate({
        sleep: () => Promise.resolve(),
        receive: <T>(_n: string, topic: string): Promise<T | null> => {
          topics.push(topic);
          return Promise.resolve({} as T);
        },
      });
      await interpreter.run(
        plan([
          { kind: 'waitForEvent', id: 'first', topic: 'approval', timeoutMs: 5_000, guards: [] },
          { kind: 'waitForEvent', id: 'second', topic: 'approval', timeoutMs: 5_000, guards: [] },
        ]),
        {
          externalUserId: 'u',
          durable: recording,
          runId: 'run-1',
          recorder: recorderInto([]),
          sharedTopicsByStep: false,
        },
      );
      expect(topics).toEqual(['approval', 'approval']);
    });

    it.each([
      [
        'an approval',
        { kind: 'waitForEvent', id: 'approve', topic: 'approval', timeoutMs: 5_000, guards: [] },
      ],
      ['a timer', { kind: 'delay', id: 'pause', ms: 61_000, guards: [] }],
    ] as Array<[string, DagNode]>)(
      'fails the step, never the process, when %s is cancelled while its park is still being written',
      async (_label, node) => {
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown): void => {
          unhandled.push(reason);
        };
        process.on('unhandledRejection', onUnhandled);
        try {
          const cancelled = substrate({
            sleep: () => Promise.resolve(),
            receive: () => Promise.reject(new Error('Workflow has been cancelled')),
            timer: () => ({ due: null, fired: Promise.reject(new Error('Workflow has been cancelled')) }),
          });
          const slowPark = (): Promise<null> => new Promise((r) => setTimeout(() => r(null), 50));
          await expect(
            interpreter.run(plan([node]), {
              externalUserId: 'u',
              durable: cancelled,
              runId: 'run-1',
              recorder: recorderInto([], slowPark),
            }),
          ).rejects.toThrow('Workflow has been cancelled');
          await new Promise((r) => setImmediate(r));
          expect(unhandled).toEqual([]);
        } finally {
          process.off('unhandledRejection', onUnhandled);
        }
      },
    );

    it('reports a replayed timer whose deadline its substrate cannot read as due when it first parked, not a fresh wait from now', async () => {
      const firstParked = new Date('2026-10-09T09:00:00.000Z');
      const finished: Record<string, unknown> = {};
      const recorder = {
        ...recorderInto([], () => Promise.resolve(firstParked)),
        stepFinished: (_runId: string, stepKey: string, output: unknown) => {
          finished[stepKey] = output;
          return Promise.resolve();
        },
      } as unknown as Parameters<typeof interpreter.run>[1]['recorder'];
      const woke = substrate({
        sleep: () => Promise.resolve(),
        timer: () => ({ due: null, fired: Promise.resolve(null) }),
      });
      await interpreter.run(plan([{ kind: 'delay', id: 'pause', ms: 61_000, guards: [] }]), {
        externalUserId: 'u',
        durable: woke,
        runId: 'run-1',
        recorder,
      });
      expect(finished.pause).toEqual({ slept_until: firstParked.toISOString() });
    });

    it('records a timer due when its substrate armed it, and reports that one, whatever history answers', async () => {
      const armed = new Date('2026-10-09T09:01:01.000Z');
      const parkedUntil: unknown[] = [];
      const finished: Record<string, unknown> = {};
      const recorder = {
        ...recorderInto([]),
        stepWaiting: (...args: unknown[]) => {
          parkedUntil.push(args[5]);
          return Promise.resolve(new Date('2026-10-09T09:00:01.000Z'));
        },
        stepFinished: (_runId: string, stepKey: string, output: unknown) => {
          finished[stepKey] = output;
          return Promise.resolve();
        },
      } as unknown as Parameters<typeof interpreter.run>[1]['recorder'];
      const woke = substrate({
        sleep: () => Promise.resolve(),
        timer: () => ({ due: armed, fired: Promise.resolve(null) }),
      });
      await interpreter.run(plan([{ kind: 'delay', id: 'pause', ms: 61_000, guards: [] }]), {
        externalUserId: 'u',
        durable: woke,
        runId: 'run-1',
        recorder,
      });
      expect(parkedUntil).toEqual([armed]);
      expect(finished.pause).toEqual({ slept_until: armed.toISOString() });
    });
  });

  it('pinning: a pinned action replays its output and never calls the provider', async () => {
    const seen: string[] = [];
    const recording = substrate({
      run: <T>(name: string, fn: () => Promise<T>) => {
        seen.push(name);
        return fn();
      },
      sleep: () => Promise.resolve(),
      receive: () => Promise.resolve(null),
    });
    const result = await interpreter.run(
      plan([action('fetch'), action('push', { up: '{{fetch.id}}' }, [guard('fetch')])]),
      { externalUserId: 'u', durable: recording, pins: { fetch: { id: 99 } } },
    );
    expect(result.outputs.fetch).toEqual({ id: 99 }); // replayed verbatim
    expect(result.outputs.push).toEqual({ ran: 'act.push', props: { up: 99 } });
    expect(seen).toEqual(['dag:push']); // only push went through the durable provider step
  });

  it('error lane: a throwing action runs its nested lane, skips the main successor, completes', async () => {
    const failing = new DagInterpreter(echoProvider((id) => id === 'act.boom'));
    const lane: DagPlan = {
      id: 'dag#boom:error',
      nodes: [action('handler', { msg: '{{boom.error.message}}' }, [])],
    };
    const result = await failing.run(
      plan([action('boom', {}, [], { onErrorBranch: lane }), action('after', {}, [guard('boom')])]),
      { externalUserId: 'u' },
    );
    expect((result.outputs.handler as { props: { msg: string } }).props.msg).toContain('boom:act.boom');
    expect(result.outputs.after).toBeUndefined(); // main successor skipped — never both lanes
    expect((result.outputs.boom as { __errored: boolean }).__errored).toBe(true);
  });

  it('keys each copy of a handler two failing steps share under its own source, and under their path on the legacy engine', async () => {
    const failing = new DagInterpreter(echoProvider((id) => id === 'act.a' || id === 'act.b'));
    const shared = (source: string): Partial<DagActionNode> => ({
      onErrorBranch: { id: `dag#${source}:error`, nodes: [action('handler')] },
    });
    const keysOf = async (ownErrorLanePaths?: boolean): Promise<string[]> => {
      const seen: string[] = [];
      await failing.run(plan([action('a', {}, [], shared('a')), action('b', {}, [], shared('b'))]), {
        externalUserId: 'u',
        ownErrorLanePaths,
        durable: substrate({
          run: <T>(name: string, fn: () => Promise<T>) => {
            seen.push(name);
            return fn();
          },
        }),
      });
      return seen.filter((name) => name.endsWith('handler')).sort();
    };

    expect(await keysOf()).toEqual(['dag:a#error/handler', 'dag:b#error/handler']);
    expect(await keysOf(false)).toEqual(['dag:handler', 'dag:handler']);
  });

  it("an oversized step output takes its node's error lane; with continue-on-fail the run carries on with the error in scope; with neither the run fails", async () => {
    const capped = new DagInterpreter(
      echoProvider(),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      512,
    );
    const big = { blob: 'x'.repeat(1_000) };
    const tooLarge = 'Step returned too much data: more than 512 bytes';

    const laned = await capped.run(
      plan([
        action('big', big, [], {
          onErrorBranch: {
            id: 'dag#big:error',
            nodes: [action('handler', { msg: '{{big.error.message}}' })],
          },
        }),
        action('after', {}, [guard('big')]),
      ]),
      { externalUserId: 'u' },
    );
    expect((laned.outputs.handler as { props: { msg: string } }).props.msg).toContain(tooLarge);
    expect(laned.outputs.after).toBeUndefined();

    const continued = await capped.run(
      plan([
        action('big', big, [], { onError: 'continue' }),
        action('after', { msg: '{{big.error.message}}' }, [guard('big')]),
      ]),
      { externalUserId: 'u' },
    );
    expect((continued.outputs.big as { __errored: boolean }).__errored).toBe(true);
    expect((continued.outputs.after as { props: { msg: string } }).props.msg).toContain(tooLarge);

    await expect(capped.run(plan([action('big', big)]), { externalUserId: 'u' })).rejects.toMatchObject({
      status: 422,
      details: { code: 'step_output_too_large' },
    });
    await expect(capped.run(plan([action('small')]), { externalUserId: 'u' })).resolves.toBeDefined();
  });

  it('continue-on-fail: a tolerated throw captures the error and lets the run go on', async () => {
    const failing = new DagInterpreter(echoProvider((id) => id === 'act.boom'));
    const result = await failing.run(
      plan([
        action('boom', {}, [], { onError: 'continue' }),
        action('after', { msg: '{{boom.error.message}}' }, [guard('boom')]),
      ]),
      { externalUserId: 'u' },
    );
    expect((result.outputs.boom as { __errored: boolean }).__errored).toBe(true);
    expect((result.outputs.after as { props: { msg: string } }).props.msg).toContain('boom:act.boom');
  });

  it('retry-on-fail: the provider is retried up to maxAttempts inside the one step', async () => {
    let calls = 0;
    const flaky: ManagedIntegrationProvider = {
      key: 'flaky',
      runAction: () => {
        calls += 1;
        return calls < 3
          ? Promise.reject(new Error(`transient ${calls}`))
          : Promise.resolve({ output: { onCall: calls } });
      },
      enableTrigger: () => Promise.resolve(),
      pollTrigger: () => Promise.resolve([]),
      disableTrigger: () => Promise.resolve(),
    };
    const result = await new DagInterpreter(flaky).run(
      plan([action('a', {}, [], { retry: { maxAttempts: 3, backoffMs: 0 } })]),
      { externalUserId: 'u' },
    );
    expect(calls).toBe(3);
    expect(result.outputs.a).toEqual({ onCall: 3 });
  });

  it('rejects a plan with duplicate node ids', async () => {
    await expect(interpreter.run(plan([action('a'), action('a')]), { externalUserId: 'u' })).rejects.toThrow(
      /Duplicate node id "a"/,
    );
  });
});

describe('a fatal error is never absorbed', () => {
  const calls: string[] = [];
  const provider: ManagedIntegrationProvider = {
    key: 'counting',
    runAction: (input) => {
      calls.push(input.actionId);
      return input.actionId === 'act.boom'
        ? Promise.reject(new Error('boom'))
        : Promise.resolve({ output: { ran: input.actionId } });
    },
    enableTrigger: () => Promise.resolve(),
    pollTrigger: () => Promise.resolve([]),
    disableTrigger: () => Promise.resolve(),
  };
  const lane: DagPlan = { id: 'dag#doomed:error', nodes: [action('handler')] };
  beforeEach(() => {
    calls.length = 0;
  });

  it.each([
    ['continue-on-fail', { onError: 'continue' as const }],
    ['an error lane', { onErrorBranch: lane }],
  ])('ends the run on a fatal error %s would otherwise absorb', async (_, policy) => {
    const run = new DagInterpreter(provider).run(
      plan([action('doomed', {}, [], policy), action('after', {}, [guard('doomed')])]),
      { externalUserId: 'u', durable: new FatalStepDurable((name) => name.endsWith(':doomed')) },
    );
    await expect(run).rejects.toBeInstanceOf(DeterminismError);
    expect(calls).toEqual([]);
  });

  it('never retries a fatal error', async () => {
    const fatal: ManagedIntegrationProvider = {
      ...provider,
      runAction: (input) => {
        calls.push(input.actionId);
        return Promise.reject(new DeterminismError('fatal in the body'));
      },
    };
    const run = new DagInterpreter(fatal).run(
      plan([action('a', {}, [], { retry: { maxAttempts: 3, backoffMs: 0 } })]),
      { externalUserId: 'u' },
    );
    await expect(run).rejects.toBeInstanceOf(DeterminismError);
    expect(calls).toEqual(['act.a']);
  });

  it.each([
    ['in process', () => new PassThroughDurableStep()],
    [
      'behind the row gate',
      (row: () => Promise<RuntimeRunStatus | null>) =>
        new RowGatedDurableStep(new PassThroughDurableStep(), row),
    ],
  ])(
    'unwinds the run as a cancel when its row shows one outside the gate, over an error lane that finished first, %s',
    async (_, substrate) => {
      let cancelled = false;
      const ended: string[] = [];
      const failing: ManagedIntegrationProvider = {
        ...provider,
        runAction: (input) => {
          calls.push(input.actionId);
          if (input.actionId !== 'act.handler') return Promise.reject(new Error(`${input.actionId} failed`));
          cancelled = true;
          return Promise.resolve({ output: { ran: input.actionId } });
        },
      };
      const recorder = {
        runStarted: () => Promise.resolve(),
        runFinished: () => Promise.resolve(void ended.push('finished')),
        runUnwoundByCancel: () => Promise.resolve(void ended.push('cancelled')),
        isCancelled: () => Promise.resolve(cancelled),
        stepStarted: () => Promise.resolve(),
        stepFinished: () => Promise.resolve(),
        stepAttempts: () => Promise.resolve(),
        stepContinued: () => Promise.resolve(),
        stepWarnings: () => Promise.resolve(),
      } as unknown as Parameters<DagInterpreter['run']>[1]['recorder'];
      const run = new DagInterpreter(failing).run(
        plan([
          action('boom', {}, [], { onErrorBranch: lane }),
          action('flaky', {}, [], { retry: { maxAttempts: 3, backoffMs: 20 } }),
        ]),
        {
          externalUserId: 'u',
          durable: substrate(() => Promise.resolve(cancelled ? 'cancelled' : 'running')),
          runId: 'run-1',
          recorder,
        },
      );
      await expect(run).rejects.toBeInstanceOf(RunCancelledError);
      expect(ended).toEqual(['cancelled']);
      expect(calls).toEqual(['act.boom', 'act.flaky', 'act.handler']);
    },
  );

  const laneThenFatal = (): DagNode[] => [action('boom', {}, [], { onErrorBranch: lane }), action('late')];
  it.each([
    ['at the root', plan(laneThenFatal())],
    [
      'inside a parallel node',
      plan([
        {
          kind: 'parallel',
          id: 'fork',
          branches: [
            { id: 'dag#0', nodes: [laneThenFatal()[0]!] },
            { id: 'dag#1', nodes: [laneThenFatal()[1]!] },
          ],
          guards: [],
        },
      ]),
    ],
  ])('lets a fatal error win over an error lane that finished first, %s', async (_, shape) => {
    const run = new DagInterpreter(provider).run(shape, {
      externalUserId: 'u',
      durable: new FatalStepDurable((name) => name.endsWith('late'), 20),
    });
    await expect(run).rejects.toBeInstanceOf(DeterminismError);
    expect(calls).toEqual(['act.boom', 'act.handler']);
  });
});

/**
 * A branch decided on a reference that resolved to nothing used to leave no trace at all: `if` and
 * `switch` are pure routing and get no step, so the run took a path for a reason nobody could see.
 */
describe('a branch that could not resolve its condition says so', () => {
  const interpreter = new DagInterpreter(echoProvider());

  it('records the routing decision and names the reference behind it', async () => {
    const result = await interpreter.run(
      plan([
        action('a'),
        {
          kind: 'if',
          id: 'check',
          condition: { left: '{{a.missingField}}', op: 'eq', right: 'x' },
          guards: [guard('a')],
        },
        action('yes', {}, [guard('check', 0)]),
        action('no', {}, [guard('check', 1)]),
      ]),
      { externalUserId: 'u' },
    );

    const routing = result.trace.find((entry) => entry.nodeId === 'check');
    expect(routing?.warnings).toEqual(['Reference {{a.missingField}} resolved to nothing.']);
    // The decision itself is still made and still routes — this is a note, not a failure.
    expect(routing?.output).toEqual({ selected_port: 1 });
    expect(result.outputs.no).toEqual({ ran: 'act.no', props: {} });
  });

  it('stays quiet for `falsy`, where a missing value IS the question being asked', async () => {
    const result = await interpreter.run(
      plan([
        action('a'),
        {
          kind: 'if',
          id: 'check',
          condition: { left: '{{a.missingField}}', op: 'falsy' },
          guards: [guard('a')],
        },
        action('yes', {}, [guard('check', 0)]),
      ]),
      { externalUserId: 'u' },
    );
    expect(result.trace.find((entry) => entry.nodeId === 'check')).toBeUndefined();
    expect(result.outputs.yes).toEqual({ ran: 'act.yes', props: {} });
  });

  it('adds nothing when every operand resolves', async () => {
    const result = await interpreter.run(
      plan([
        action('a'),
        {
          kind: 'if',
          id: 'check',
          condition: { left: '{{a.ran}}', op: 'eq', right: 'act.a' },
          guards: [guard('a')],
        },
        action('yes', {}, [guard('check', 0)]),
      ]),
      { externalUserId: 'u' },
    );
    expect(result.trace.find((entry) => entry.nodeId === 'check')).toBeUndefined();
    expect(result.outputs.yes).toEqual({ ran: 'act.yes', props: {} });
  });
});

describe('what a code step and a called workflow hand the run', () => {
  it('hands later steps the whole result each returned, never a field of it', async () => {
    // Each result carries an `output` of its own: only an action's result is unwrapped to it.
    const fromCode = { shape: 'code', output: 'not the output' };
    const fromCall = { answer: 42, output: 'not the output' };
    const interpreter = new DagInterpreter(echoProvider(), undefined, undefined, {
      run: () => Promise.resolve(fromCode),
    } as unknown as CodeRunner);
    interpreter.setSubWorkflowRunner({ run: () => Promise.resolve(fromCall) });
    const result = await interpreter.run(
      plan([
        { kind: 'code', id: 'c', code: 'return 1', guards: [] },
        { kind: 'callWorkflow', id: 'w', workflowId: 'child', input: {}, guards: [guard('c')] },
        action('after', { fromCode: '{{c.shape}}', fromCall: '{{w.answer}}' }, [guard('w')]),
      ]),
      { externalUserId: 'u' },
    );
    expect(result.outputs.c).toEqual(fromCode);
    expect(result.outputs.w).toEqual(fromCall);
    expect((result.outputs.after as { props: unknown }).props).toEqual({ fromCode: 'code', fromCall: 42 });
  });
});

// The legacy engine's substrate as a recovered run gets it, its steps run in place of DBOS's.
class LegacyLanes extends DbosDurableStep {
  override run<T>(_name: string, fn: () => Promise<T>): Promise<T> {
    return fn();
  }
}

describe('a failure and a success that land together', () => {
  const substrates: Record<string, () => DurableStep> = {
    'in process': () => new PassThroughDurableStep(),
    'on the legacy engine': () =>
      new RowGatedDurableStep(new LegacyLanes(), () => Promise.resolve('running')),
  };

  it.each([
    ['in process', 'ahead of', ['fails', 'passes']],
    ['in process', 'behind', ['passes', 'fails']],
    ['on the legacy engine', 'ahead of', ['fails', 'passes']],
    ['on the legacy engine', 'behind', ['passes', 'fails']],
  ])('%s, starts no step after the success when the failure is planned %s it', async (on, _, order) => {
    let open!: () => void;
    const together = new Promise<void>((resolve) => (open = resolve));
    const ran: string[] = [];
    const provider: ManagedIntegrationProvider = {
      key: 'echo',
      runAction: async (input) => {
        ran.push(input.actionId);
        if (input.actionId === 'act.after') return { output: {} };
        await together;
        if (input.actionId === 'act.fails') throw new Error('boom:fails');
        return { output: { ran: input.actionId } };
      },
      enableTrigger: () => Promise.resolve(),
      pollTrigger: () => Promise.resolve([]),
      disableTrigger: () => Promise.resolve(),
    };
    const nodes = [...order.map((id) => action(id)), action('after', {}, [guard('passes')])];
    const running = new DagInterpreter(provider).run(plan(nodes), {
      externalUserId: 'u',
      durable: substrates[on]!(),
    });
    await new Promise((resolve) => setImmediate(resolve));
    open();
    await expect(running).rejects.toThrow('boom:fails');
    expect(ran).not.toContain('act.after');
  });
});
