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
import { ANSWER_TOO_LARGE } from '../common/capped-text';
import { DomainError } from '../common/domain-error';
import type { CodeRunner } from './code-runner';
import { ScriptedAgentModel } from './agent.testkit';
import { DagInterpreter } from './dag-interpreter';
import { eventTopicFor } from './event-wait';
import type { DagActionNode, DagNode, DagPlan, Guard } from './dag-plan';
import { FatalStepDurable } from './fatal-step.testkit';
import type { AfterFailedTry, FailedTries } from './run-recorder.service';
import type { CalledRunsData } from './stored-data';
import { calledLoopTooLarge } from './sub-workflow-runner';
import { WAKE_POLL_MS } from './timer-wait';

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
    pollTrigger: () => Promise.resolve({ events: [], more: false }),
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

  it('runs nothing of a plan its compile left without steps', async () => {
    const plan: DagPlan = { id: 'p', nodes: [], tooLarge: '10,000 steps' };
    await expect(interpreter.run(plan, { externalUserId: 'u' })).rejects.toThrow('more than 10,000 steps');
  });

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

  it.each<[string, DagNode]>([
    ['If', { kind: 'if', id: 'check', condition: { left: false, op: 'truthy' }, guards: [] }],
    [
      'Switch',
      { kind: 'switch', id: 'check', cases: [{ condition: { left: false, op: 'truthy' } }], guards: [] },
    ],
  ])(
    'a wire saved without the number of its output follows a step that ran, never one that was skipped or an %s',
    async (_kind, router) => {
      const unsaid = (source: string): Guard => ({ source });
      const { outputs } = await interpreter.run(
        plan([
          router,
          action('skipped', {}, [guard(router.id, 5)]),
          action('behind', {}, [unsaid('skipped')]),
          action('straight', {}, [unsaid(router.id)]),
          action('ran'),
          action('next', {}, [unsaid('ran')]),
        ]),
        { externalUserId: 'u' },
      );
      expect(Object.keys(outputs).filter((id) => outputs[id] !== undefined)).toEqual(['ran', 'next']);
    },
  );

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
        isStopped: () => Promise.resolve(false),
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

  it('data nested too deeply or in too many pieces fails its step once, whatever the byte limit, and an error lane or Continue takes it', async () => {
    let levels: unknown = [];
    for (let level = 0; level < 300; level++) levels = [levels];
    let calls = 0;
    const answering = (output: unknown, maxBytes?: number) =>
      new DagInterpreter(
        {
          ...echoProvider(),
          runAction: (input) => {
            if (input.actionId === 'act.read') calls++;
            return Promise.resolve({
              output: input.actionId === 'act.read' ? output : { props: input.props },
            });
          },
        },
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        maxBytes,
      );
    const tooDeep = 'This data is nested too deeply: more than 200 levels.';

    for (const maxBytes of [undefined, 0]) {
      await expect(
        answering(levels, maxBytes).run(plan([action('read')]), { externalUserId: 'u' }),
      ).rejects.toMatchObject({ status: 422, message: tooDeep, details: { code: 'data_too_deep' } });
    }
    await expect(
      answering(Array.from({ length: 500_000 }, () => ({}))).run(plan([action('read')]), {
        externalUserId: 'u',
      }),
    ).rejects.toMatchObject({ status: 422, details: { code: 'data_too_many_pieces' } });

    calls = 0;
    const caught = await answering(levels).run(
      plan([
        action('read', {}, [], {
          retry: { maxAttempts: 3, backoffMs: 0 },
          onErrorBranch: {
            id: 'dag#read:error',
            nodes: [action('handler', { msg: '{{read.error.message}}' })],
          },
        }),
      ]),
      { externalUserId: 'u' },
    );
    expect(caught.outputs.handler).toEqual({ props: { msg: tooDeep } });
    expect(calls).toBe(1);
    const carriedOn = await answering(levels).run(
      plan([
        action('read', {}, [], { onError: 'continue' }),
        action('after', { msg: '{{read.error.message}}' }, [guard('read')]),
      ]),
      { externalUserId: 'u' },
    );
    expect(carriedOn.outputs.after).toEqual({ props: { msg: tooDeep } });
  });

  describe("what one run holds: its trigger's data and every step's output", () => {
    // Close to the most one step may return, in a few hundred values: each marked under a long name.
    const heavy = JSON.parse(
      `${'['.repeat(10)}{"${'k'.repeat(100_000)}":[${new Array(60).fill('-0').join()}]}${']'.repeat(10)}`,
    ) as unknown;
    const tooMuch = /^This run holds too many small pieces of data/;
    const heavyProvider = (light: ReadonlySet<string> = new Set()): ManagedIntegrationProvider => ({
      ...echoProvider(),
      runAction: (input) =>
        Promise.resolve({ output: light.has(input.actionId) ? { props: input.props } : heavy }),
    });
    const chainOf = (count: number, extra: Partial<DagActionNode> = {}): DagNode[] =>
      Array.from({ length: count }, (_, i) =>
        action(`read${i + 1}`, {}, i === 0 ? [] : [guard(`read${i}`)], extra),
      );

    it('refuses the step that goes over four times what one step may hold, and not the end of the run', async () => {
      const run = (count: number, trigger?: unknown) =>
        new DagInterpreter(heavyProvider()).run(plan(chainOf(count)), {
          externalUserId: 'u',
          initialScope: { trigger },
        });
      await expect(run(4)).resolves.toBeDefined();
      await expect(run(5)).rejects.toMatchObject({
        status: 422,
        message: expect.stringMatching(tooMuch),
        details: { code: 'run_data_too_many_pieces' },
      });
      await expect(run(3, heavy)).resolves.toBeDefined();
      await expect(run(4, heavy)).rejects.toMatchObject({ details: { code: 'run_data_too_many_pieces' } });
    });

    it('counts a list, an object and a marked value more than one step does, since the results are stored as one value', async () => {
      const run = (output: unknown, count: number) =>
        new DagInterpreter({ ...echoProvider(), runAction: () => Promise.resolve({ output }) }).run(
          plan(chainOf(count)),
          { externalUserId: 'u' },
        );
      for (const output of [
        Array.from({ length: 200_000 }, () => [0, 0]),
        Array.from({ length: 200_000 }, () => ({})),
        new Array(200_000).fill(-0),
      ]) {
        await expect(run(output, 3)).resolves.toBeDefined();
        await expect(run(output, 5)).rejects.toMatchObject({ details: { code: 'run_data_too_many_pieces' } });
      }
    });

    it('sets no maximum where a step has none', async () => {
      const uncapped = new DagInterpreter(
        heavyProvider(),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        0,
      );
      await expect(uncapped.run(plan(chainOf(8)), { externalUserId: 'u' })).resolves.toBeDefined();
    });

    it('counts every round of a loop and every pinned step', async () => {
      const seen: string[] = [];
      const loop = plan([
        action('seed', { items: [1, 2, 3, 4, 5, 6, 7] }),
        {
          kind: 'forEach',
          id: 'each',
          items: '{{seed.props.items}}',
          itemVar: 'item',
          body: { id: 'dag#each', nodes: [action('read')] },
          guards: [guard('seed')],
        },
      ]);
      const provider = heavyProvider(new Set(['act.seed']));
      const counting: ManagedIntegrationProvider = {
        ...provider,
        runAction: (input) => {
          seen.push(input.actionId);
          return provider.runAction(input);
        },
      };
      await expect(new DagInterpreter(counting).run(loop, { externalUserId: 'u' })).rejects.toThrow(tooMuch);
      expect(seen).toEqual(['act.seed', ...new Array(4).fill('act.read')]);

      const pins = Object.fromEntries(['read1', 'read2', 'read3', 'read4'].map((id) => [id, heavy]));
      await expect(
        new DagInterpreter(heavyProvider()).run(plan(chainOf(5)), { externalUserId: 'u', pins }),
      ).rejects.toThrow(tooMuch);
    });

    it('refuses the same step on a replay, which gets every result as recorded', async () => {
      const recorded = new Map<string, unknown>();
      const bodies: string[] = [];
      const recording = () =>
        substrate({
          run: async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
            if (!recorded.has(name)) {
              bodies.push(name);
              recorded.set(name, await fn());
            }
            return recorded.get(name) as T;
          },
        });
      const nodes = [
        ...chainOf(8, { onError: 'continue' }),
        action('last', { fifth: '{{read5.error.message}}', eighth: '{{read8.error.message}}' }, [
          guard('read8'),
        ]),
      ];
      const once = () =>
        new DagInterpreter(heavyProvider(new Set(['act.last']))).run(plan(nodes), {
          externalUserId: 'u',
          durable: recording(),
        });

      const live = await once();
      const replay = await once();
      expect(live.outputs.last).toEqual({
        props: { fifth: expect.stringMatching(tooMuch), eighth: expect.stringMatching(tooMuch) },
      });
      expect(live.outputs.read4).toEqual(heavy);
      expect(replay.outputs).toEqual(live.outputs);
      expect(bodies).toHaveLength(9);
    });

    describe('in bytes, where one step may return 1 MB and so a run hold 32 MB', () => {
      const tooLarge = /^This run holds more data than one run can keep \(32 MB\)/;
      const text = 'x'.repeat(1_000_000);
      const texts = (runAction: ManagedIntegrationProvider['runAction']) =>
        new DagInterpreter(
          { ...echoProvider(), runAction },
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          1_048_576,
        );
      const eachOf = (count: number, body: DagNode[]): DagNode => ({
        kind: 'forEach',
        id: 'each',
        items: new Array(count).fill(0) as unknown as string,
        itemVar: 'item',
        body: { id: 'dag#each', nodes: body },
        guards: [],
      });

      it('refuses the round of a loop that goes over', async () => {
        let ran = 0;
        const run = texts(() => Promise.resolve({ output: (ran++, text) })).run(
          plan([eachOf(999, [action('read')])]),
          { externalUserId: 'u' },
        );
        await expect(run).rejects.toMatchObject({
          message: expect.stringMatching(tooLarge),
          details: { code: 'run_data_too_large' },
        });
        expect(ran).toBe(34);
      });

      it('counts what a failed step leaves for its error output or for Continue', async () => {
        let ran = 0;
        const failing = texts(() => Promise.reject(new Error(`${ran++}${text}`)));
        const tolerant = action('read', {}, [], { onError: 'continue' });
        await expect(failing.run(plan([eachOf(999, [tolerant])]), { externalUserId: 'u' })).rejects.toThrow(
          tooLarge,
        );
        expect(ran).toBe(34);

        const handled = action('last', {}, [], {
          onErrorBranch: plan([action('handler', { why: '{{last.error.message}}' })]),
        });
        const trigger = 'x'.repeat(33_000_000);
        await expect(
          failing.run(plan([handled]), { externalUserId: 'u', initialScope: { trigger } }),
        ).rejects.toThrow(tooLarge);
      });

      it("counts the warnings a step keeps, and an If's", async () => {
        const missing = Object.fromEntries(
          Array.from({ length: 1_000 }, (_, i) => [`p${i}`, `{{trigger.${'m'.repeat(300)}${i}}}`]),
        );
        const quiet = texts(() => Promise.resolve({ output: null }));
        const run = (nodes: DagNode[], taken: number) =>
          quiet.run(plan(nodes), {
            externalUserId: 'u',
            initialScope: { trigger: { taken: 'x'.repeat(taken) } },
          });
        const roomy = await run([action('read', missing)], 33_550_000);
        const [entry] = roomy.trace;
        expect(entry!.warnings).toHaveLength(21);
        expect(entry!.warnings!.at(-1)).toBe('and 980 more');
        expect(Math.max(...entry!.warnings!.map((w) => w.length))).toBe(200);
        await expect(run([action('read', missing)], 33_551_000)).rejects.toThrow(tooLarge);

        const check: DagNode = {
          kind: 'if',
          id: 'check',
          condition: { left: `{{trigger.${'m'.repeat(300)}}}`, op: 'eq', right: '1' },
          guards: [],
        };
        await expect(run([check], 33_554_000)).resolves.toBeDefined();
        await expect(run([check], 33_554_300)).rejects.toThrow(tooLarge);
      });

      it('refuses at the same step on a replay, with texts, warnings and failures in between', async () => {
        const recorded = new Map<string, () => unknown>();
        let bodies = 0;
        const recording = () =>
          substrate({
            run: async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
              if (!recorded.has(name)) {
                bodies++;
                await fn().then(
                  (value) => recorded.set(name, () => value),
                  (error: unknown) =>
                    recorded.set(name, () => {
                      throw error;
                    }),
                );
              }
              return recorded.get(name)!() as T;
            },
          });
        const mixed = texts((input) =>
          input.actionId === 'act.bad' ? Promise.reject(new Error(text)) : Promise.resolve({ output: text }),
        );
        const nodes = Array.from({ length: 40 }, (_, i) =>
          action(`s${i}`, { gone: '{{trigger.gone}}' }, i === 0 ? [] : [guard(`s${i - 1}`)], {
            onError: 'continue',
            actionId: i % 3 === 0 ? 'act.bad' : 'act.good',
          }),
        );
        const once = () =>
          mixed
            .run(plan(nodes), { externalUserId: 'u', initialScope: { trigger: {} }, durable: recording() })
            .then(
              () => 'done',
              (error: Error) => error.message,
            );
        const live = await once();
        const first = bodies;
        expect(live).toMatch(tooLarge);
        expect(first).toBeLessThan(40);
        await expect(once()).resolves.toBe(live);
        expect(bodies).toBe(first);
      });
    });
  });

  describe('a step skipped in a round of a loop', () => {
    const gated = (body: DagNode[] = []): DagNode => ({
      kind: 'forEach',
      id: 'each',
      items: '{{trigger.items}}',
      itemVar: 'item',
      body: {
        id: 'dag#each',
        nodes: [
          { kind: 'if', id: 'gate', condition: { left: '{{item}}', op: 'truthy' }, guards: [] },
          action('only', {}, [guard('gate')]),
          ...body,
        ],
      },
      guards: [],
    });
    const run = (items: unknown[], nodes: DagNode[]) =>
      new DagInterpreter(echoProvider()).run(plan(nodes), {
        externalUserId: 'u',
        initialScope: { trigger: { items } },
      });

    it('is read as nothing inside its round, and left out of the finished one', async () => {
      const after = action('after', { seen: '{{only.ran}}' }, [guard('only'), guard('gate', 1)]);
      const result = await run(
        [0, 1],
        [gated([after]), action('next', { v: '{{each.0.only}}' }, [guard('each')])],
      );
      const [skipped, ran] = result.outputs.each as Array<Record<string, unknown>>;
      expect(Object.keys(skipped!)).toEqual(['after']);
      expect(skipped!.after).toEqual({ ran: 'act.after', props: { seen: undefined } });
      expect(Object.keys(ran!)).toEqual(['only', 'after']);
      expect(result.outputs.next).toEqual({ ran: 'act.next', props: { v: undefined } });
    });

    it('leaves a round of nothing but skipped steps empty, for a condition and for its keys', async () => {
      const result = await run(
        [0],
        [
          gated(),
          { kind: 'if', id: 'any', condition: { left: '{{each.0}}', op: 'truthy' }, guards: [guard('each')] },
          action('some', {}, [guard('any', 0)]),
          action('none', {}, [guard('any', 1)]),
        ],
      );
      expect(result.outputs.each).toStrictEqual([{}]);
      expect(result.trace.map((entry) => entry.node)).toEqual(['none']);
    });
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
      pollTrigger: () => Promise.resolve({ events: [], more: false }),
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
    pollTrigger: () => Promise.resolve({ events: [], more: false }),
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
        isStopped: () => Promise.resolve(cancelled),
        stepStarted: () => Promise.resolve(),
        stepFinished: () => Promise.resolve(),
        stepInterrupted: () => Promise.resolve(),
        stepAttempts: () => Promise.resolve(),
        stepTryFailed: () => Promise.resolve(),
        failedTries: () => Promise.resolve(null),
        stepTryBegins: () => Promise.resolve(),
        stepRefusal: () => Promise.resolve(null),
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

  it.each([
    ['cancelled', 2],
    ['not ended', 3],
  ])('reads during a long wait whether its run ended: %s, it makes %i tries', async (_, tries) => {
    jest.useFakeTimers();
    try {
      let polls = 0;
      const isStopped = (): Promise<boolean> => Promise.resolve(tries === 2 && ++polls > 9);
      const none = (): Promise<void> => Promise.resolve();
      const recorder = {
        ...{ runStarted: none, runFinished: none, runUnwoundByCancel: none, stepStarted: none },
        ...{ stepFinished: none, stepInterrupted: none, stepTryFailed: none, failedTries: none, isStopped },
        ...{ stepRefusal: () => Promise.resolve(null), stepTryBegins: none },
      } as unknown as Parameters<DagInterpreter['run']>[1]['recorder'];
      const ended = new DagInterpreter(provider)
        .run(plan([action('boom', {}, [], { retry: { maxAttempts: 3, backoffMs: 60_000 } })]), {
          externalUserId: 'u',
          runId: 'run-1',
          recorder,
        })
        .catch((err: unknown) => err);
      await jest.advanceTimersByTimeAsync(tries === 2 ? 60_000 + 4 * WAKE_POLL_MS : 120_000);
      expect(calls).toHaveLength(tries);
      expect(await ended).toEqual(tries === 2 ? new RunCancelledError() : new Error('boom'));
    } finally {
      jest.useRealTimers();
    }
  });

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
    const undecidable = plan([
      action('a'),
      {
        kind: 'if',
        id: 'check',
        condition: { left: '{{a.missingField}}', op: 'eq', right: 'x' },
        guards: [guard('a')],
      },
      action('yes', {}, [guard('check', 0)]),
      action('no', {}, [guard('check', 1)]),
    ]);
    const warnings = ['Reference {{a.missingField}} resolved to nothing.'];
    const routing = { nodeId: 'check', node: 'check', warnings };

    const result = await interpreter.run(undecidable, { externalUserId: 'u' });
    expect(result.trace.find((entry) => entry.nodeId === 'check')).toEqual(routing);
    // The decision itself is still made and still routes — this is a note, not a failure.
    expect(result.outputs.no).toEqual({ ran: 'act.no', props: {} });

    const dry = await interpreter.run(undecidable, { externalUserId: 'u', dryRun: { readsAccounts: true } });
    expect(dry.trace.find((entry) => entry.nodeId === 'check')).toEqual({
      ...routing,
      output: { selected_port: 1 },
    });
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

describe('a called workflow whose loop returns more than its caller may pass on', () => {
  const calling = plan([
    { kind: 'callWorkflow', id: 'call', workflowId: 'child', input: {}, guards: [] },
    action('after', { got: '{{call}}' }, [guard('call')]),
  ]);
  const runWhere = (failure: Error) => {
    const interpreter = new DagInterpreter(echoProvider());
    interpreter.setSubWorkflowRunner({ run: () => Promise.reject(failure) });
    return interpreter.run(calling, { externalUserId: 'u' });
  };
  // As DBOS hands a recorded refusal back on a replay.
  const replayed = Object.assign(new Error(calledLoopTooLarge().message), {
    details: calledLoopTooLarge().details,
  });

  it.each([
    ['first run', calledLoopTooLarge()],
    ['replayed', replayed],
  ])('leaves the call without a result, says so on it, and goes on (%s)', async (_name, refusal) => {
    const { outputs, trace } = await runWhere(refusal);
    expect(outputs.call).toBeUndefined();
    expect(outputs.after).toMatchObject({ ran: 'act.after' });
    expect(trace.find((entry) => entry.node === 'call')?.warnings).toEqual([
      'The called workflow ended in a loop whose list is too large to pass on, so this step has no result. Add a step after the loop that returns what you need.',
    ]);
  });

  it('still ends the run on any other failure of the call', async () => {
    await expect(runWhere(new Error('nope'))).rejects.toThrow('nope');
  });
});

describe('what the called runs of one run hold together, where one run may hold 32 MB', () => {
  const together = /^The called workflows running side by side hold more data together than one run can keep/;
  const read = (i: number): DagNode => action(`read${i}`, {}, i === 0 ? [] : [guard(`read${i - 1}`)]);
  const until = async (done: () => boolean, turns = 10_000): Promise<void> => {
    for (let i = 0; i < turns && !done(); i++) await new Promise((resolve) => setImmediate(resolve));
  };
  // Each called run holds 5 MB, then meets the others before it ends.
  const child = plan([
    ...Array.from({ length: 5 }, (_, i) => read(i)),
    action('meet', {}, [guard('read4')]),
    action('last', {}, [guard('meet')]),
  ]);

  function setUp(
    meet: (arrived: number) => Promise<unknown>,
    durables: PassThroughDurableStep[] = [],
    called = child,
    stepMaxBytes = 1_048_576,
  ) {
    let arrived = 0;
    const totals = new Set<CalledRunsData>();
    const refusals: string[] = [];
    const interpreter = new DagInterpreter(
      {
        ...echoProvider(),
        runAction: async ({ actionId }) => ({
          output: actionId.startsWith('act.read')
            ? 'x'.repeat(1_000_000)
            : actionId === 'act.meet'
              ? await meet(++arrived)
              : null,
        }),
      },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      stepMaxBytes,
    );
    interpreter.setSubWorkflowRunner({
      run: async (call, ctx) => {
        totals.add(ctx.calledRunsData);
        const durable = new PassThroughDurableStep();
        durables.push(durable);
        const next = call.workflowId === 'child' ? called : callers(1, 'child');
        const { calledRunsData } = ctx;
        const initialScope = { trigger: call.input };
        try {
          await interpreter.run(next, { externalUserId: 'u', initialScope, calledRunsData, durable });
        } catch (error) {
          refusals.push((error as Error).message);
          throw error;
        }
        return 'done';
      },
    });
    return { interpreter, totals, refusals, arrived: () => arrived };
  }
  const callers = (count: number, workflowId = 'child', onError?: 'continue'): DagPlan =>
    plan(
      Array.from({ length: count }, (_, i): DagNode => ({
        kind: 'callWorkflow',
        id: `call${i}`,
        workflowId,
        input: {},
        onError,
        guards: [],
      })),
    );

  it.each(['child', 'caller of the child'])(
    'refuses some of eight side by side and lets the rest finish (each calls the %s)',
    async (workflowId) => {
      let open!: () => void;
      const opened = new Promise<void>((resolve) => (open = resolve));
      const { interpreter, totals, refusals, arrived } = setUp(() => opened);
      const running = interpreter.run(callers(8, workflowId, 'continue'), { externalUserId: 'u' });
      await until(() => arrived() + refusals.filter((r) => together.test(r)).length >= 8);
      expect(arrived()).toBeGreaterThan(0);
      expect(refusals.length).toBeGreaterThan(0);
      open();
      const { outputs } = await running;
      expect(Object.values(outputs).filter((output) => output === 'done').length).toBe(arrived());
      expect([...totals]).toEqual([{ bytes: 0, cost: 0 }]);
    },
  );

  it('lets the same eight pass one after the other, whatever the run that calls them holds itself', async () => {
    const { interpreter, totals, refusals } = setUp(() => Promise.resolve(null));
    const loop: DagNode = {
      kind: 'forEach',
      id: 'each',
      items: new Array(8).fill(0) as unknown as string,
      itemVar: 'item',
      body: callers(1),
      guards: [],
    };
    const { outputs } = await interpreter.run(plan([loop]), {
      externalUserId: 'u',
      initialScope: { trigger: 'x'.repeat(30_000_000) },
    });
    expect(outputs.each).toEqual(new Array(8).fill({ call0: 'done' }));
    expect(refusals).toEqual([]);
    expect([...totals]).toEqual([{ bytes: 0, cost: 0 }]);
  });

  it('refuses a called run for what it is given, before its first step, and never the run that calls them', async () => {
    let open!: () => void;
    const opened = new Promise<void>((resolve) => (open = resolve));
    const { interpreter, totals, refusals, arrived } = setUp(
      () => opened,
      [],
      plan([action('meet')]),
      4_194_304,
    );
    const calls = callers(8, 'child', 'continue');
    for (const node of calls.nodes) if (node.kind === 'callWorkflow') node.input = { given: '{{trigger}}' };
    const initialScope = { trigger: 'x'.repeat(12_000_000) };
    const running = interpreter.run(calls, { externalUserId: 'u', initialScope });
    await until(() => arrived() + refusals.length >= 8);
    expect([arrived(), refusals]).toEqual([5, new Array(3).fill(expect.stringMatching(together))]);
    open();
    const { outputs } = await running;
    expect(Object.values(outputs).filter((output) => output === 'done')).toHaveLength(5);
    expect([...totals]).toEqual([{ bytes: 0, cost: 0 }]);

    const over = { trigger: 'x'.repeat(65 * 1024 * 1024) };
    await expect(
      interpreter.run(plan([]), { externalUserId: 'u', initialScope: over }),
    ).resolves.toMatchObject({ trace: [] });
  });

  it('a called run refused at its start takes nothing from those beside it while its failure is recorded', async () => {
    let write!: () => void;
    const written = new Promise<void>((resolve) => (write = resolve));
    const called: CalledRunsData = { bytes: 0, cost: 0 };
    const interpreter = new DagInterpreter(echoProvider());
    const recorder = { runFinished: () => written } as unknown as Parameters<
      typeof interpreter.run
    >[1]['recorder'];
    const options = { externalUserId: 'u', calledRunsData: called, recorder };
    const refused = interpreter.run(plan([action('a')]), {
      ...options,
      runId: 'refused',
      initialScope: { trigger: 'x'.repeat(65 * 1024 * 1024) },
    });
    const beside = interpreter.run(plan([action('a')]), { externalUserId: 'u', calledRunsData: called });
    expect((await beside).outputs.a).toEqual({ ran: 'act.a', props: {} });
    write();
    await expect(refused).rejects.toThrow(/^This run holds more data than one run can keep/);
    expect(called).toEqual({ bytes: 0, cost: 0 });
  });

  it.each(['if', 'switch'])(
    'a called run whose %s fails ends, and gives back what it holds, only after the step beside it',
    async (kind) => {
      let open!: () => void;
      const opened = new Promise<void>((resolve) => (open = resolve));
      const condition = { left: '{{nosuch.x}}', op: 'eq', right: 'x' } as const;
      const router: DagNode =
        kind === 'if'
          ? { kind: 'if', id: 'check', condition, guards: [guard('read0')] }
          : { kind: 'switch', id: 'check', cases: [{ condition }], guards: [guard('read0')] };
      const { interpreter, totals, refusals, arrived } = setUp(
        () => opened,
        [],
        plan([read(0), action('meet', {}, [guard('read0')]), router]),
      );
      let ended = false;
      const running = interpreter
        .run(callers(1, 'child', 'continue'), { externalUserId: 'u' })
        .finally(() => (ended = true));
      await until(() => arrived() > 0);
      await until(() => ended, 20);
      expect([ended, refusals]).toEqual([false, []]);
      expect([...totals][0]!.bytes).toBeGreaterThan(1_000_000);
      open();
      await running;
      expect(refusals).toEqual([expect.stringContaining('unknown step "nosuch"')]);
      expect([...totals]).toEqual([{ bytes: 0, cost: 0 }]);
    },
  );

  it('gives everything back when a called run fails or is cancelled', async () => {
    const failed = setUp(() => Promise.reject(new Error('boom')));
    await failed.interpreter.run(callers(2, 'child', 'continue'), { externalUserId: 'u' });
    expect(failed.refusals).toEqual(['boom', 'boom']);
    expect([...failed.totals]).toEqual([{ bytes: 0, cost: 0 }]);

    const durables: PassThroughDurableStep[] = [];
    let held = 0;
    const cancelled = setUp(() => {
      held = [...cancelled.totals][0]!.bytes;
      durables[0]!.cancel();
      return Promise.resolve(null);
    }, durables);
    await cancelled.interpreter.run(callers(1, 'child', 'continue'), { externalUserId: 'u' });
    expect(held).toBeGreaterThan(5_000_000);
    expect(cancelled.refusals).toHaveLength(1);
    expect([...cancelled.totals]).toEqual([{ bytes: 0, cost: 0 }]);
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
      pollTrigger: () => Promise.resolve({ events: [], more: false }),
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

describe.each(['action', 'code'] as const)('the tries of a step that a restart cut off (%s)', (kind) => {
  const retry = { maxAttempts: 3, backoffMs: 0 };
  const tried = async (
    before: FailedTries | null,
    failure = new Error('boom'),
    policy: { onError?: 'continue' } = {},
  ) => {
    const failed: Array<[number, AfterFailedTry]> = [];
    let tries = 0;
    const none = (): Promise<void> => Promise.resolve();
    const recorder = {
      ...{ runStarted: none, runFinished: none, stepStarted: none, stepFinished: none, stepAttempts: none },
      stepContinued: none,
      ...{ stepRefusal: () => Promise.resolve(null), isStopped: () => Promise.resolve(false) },
      stepTryBegins: none,
      failedTries: () => Promise.resolve(before),
      stepTryFailed: (_run: string, _step: string, n: number, then: AfterFailedTry) =>
        Promise.resolve(void failed.push([n, then])),
    } as unknown as Parameters<DagInterpreter['run']>[1]['recorder'];
    const fail = () => (tries++, Promise.reject(failure));
    const step: DagNode =
      kind === 'action'
        ? action('a', {}, [], { retry, ...policy })
        : { kind, id: 'a', guards: [], code: 'a', retry, ...policy };
    const ended = await new DagInterpreter({ ...echoProvider(), runAction: fail }, undefined, undefined, {
      run: fail,
    } as never)
      .run(plan([step]), { externalUserId: 'u', runId: 'run-1', recorder })
      .catch((err: Error) => err.message);
    return { tries, failed, ended };
  };
  const last = { error: 'boom' };

  it('count on: those that failed before are not made again', async () => {
    expect((await tried(null)).failed).toEqual([
      [1, { againInMs: 0 }],
      [2, { againInMs: 0 }],
      [3, last],
    ]);
    expect(await tried({ tries: 2, waitMs: 0, error: null })).toEqual({
      ...{ tries: 1, failed: [[3, last]], ended: 'boom' },
    });
  });

  it('are over if the last had failed: the step fails with the error it left, and nothing is called', async () => {
    expect(await tried({ tries: 3, waitMs: 0, error: 'the last one' })).toEqual({
      ...{ tries: 0, failed: [], ended: 'the last one' },
    });
    // As when an earlier version, which knows no count, ran the step in between and cleared its error.
    expect(await tried({ tries: 3, waitMs: 0, error: null })).toMatchObject({ tries: 1, ended: 'boom' });
  });

  it('end the step with the same data for those after it as without a restart', async () => {
    const refused = new DomainError('no such list', 404, { code: 'not_found' });
    const without = await tried(null, refused, { onError: 'continue' });
    const after = await tried({ tries: 3, waitMs: 0, error: 'no such list' }, refused, {
      onError: 'continue',
    });
    expect(without.ended).toMatchObject({ outputs: { a: { error: { message: 'no such list' } } } });
    expect([after.tries, after.ended]).toEqual([0, without.ended]);
  });

  it('are over after a failure that no try can change', async () => {
    const tooLarge = new DomainError('too large', 422, { code: ANSWER_TOO_LARGE });
    expect(await tried(null, tooLarge)).toEqual({
      ...{ tries: 1, failed: [[1, { error: 'too large' }]], ended: 'too large' },
    });
  });
});

describe('a step that reads one on a way the run did not take', () => {
  const never = { left: false, op: 'truthy' } as const;
  const isNot = { left: '{{skipped.v}}', op: 'ne', right: 100 } as const;
  const check: DagNode = { kind: 'if', id: 'check', condition: never, guards: [] };
  const skipped = action('skipped', {}, [guard('check', 0)]);
  const beside = [guard('check', 1)];
  const said = action('said', {}, [guard('reads', 0)]);
  const started = (nodes: DagNode[], skippedStepsFirst?: boolean, others = 0) => {
    const busy = Array.from({ length: others }, (_, i) => action(`busy${i}`, {}, beside));
    return new DagInterpreter(echoProvider()).run(plan([check, ...busy, ...nodes]), {
      externalUserId: 'u',
      skippedStepsFirst,
    });
  };
  const readers: Array<[string, DagNode[]]> = [
    ['an If', [{ kind: 'if', id: 'reads', condition: isNot, guards: beside }, said]],
    ['a Switch', [{ kind: 'switch', id: 'reads', cases: [{ condition: isNot }], guards: beside }, said]],
    [
      'a loop that goes round while',
      [
        {
          kind: 'while',
          id: 'reads',
          condition: { left: '{{skipped.v}}', op: 'truthy' },
          maxIterations: 5,
          body: plan([action('round')]),
          guards: beside,
        },
        said,
      ],
    ],
    ['an action', [action('reads', { got: '{{skipped.v}}' }, beside), said]],
  ];

  it.each(readers)('finds it empty and goes on: %s, whichever was added first', async (_kind, reads) => {
    for (const nodes of [
      [skipped, ...reads],
      [...reads, skipped],
    ]) {
      expect((await started(nodes)).outputs.said).toMatchObject({ ran: 'act.said' });
    }
  });

  it.each(readers)('finds it empty with as many at work as may be: %s', async (_kind, reads) => {
    const { outputs } = await started([...reads, skipped], undefined, 7);
    expect(outputs.said).toMatchObject({ ran: 'act.said' });
  });

  it('says in either order that a loop over it was given nothing', async () => {
    const loop: DagNode = {
      kind: 'forEach',
      id: 'reads',
      name: 'Each row',
      items: '{{skipped.v}}',
      itemVar: 'item',
      body: plan([action('round')]),
      guards: beside,
    };
    for (const nodes of [
      [skipped, loop],
      [loop, skipped],
    ]) {
      await expect(started(nodes)).rejects.toThrow(
        'The loop "Each row" has no list to go through: its Items gave nothing.',
      );
    }
  });

  it('reaches a whole way of skipped steps, one after the other', async () => {
    const { outputs } = await started([
      { kind: 'if', id: 'reads', condition: { ...isNot, left: '{{last.v}}' }, guards: beside },
      said,
      skipped,
      action('next', {}, [guard('skipped')]),
      action('last', {}, [guard('next')]),
    ]);
    expect(outputs.said).toMatchObject({ ran: 'act.said' });
  });

  it('still fails on a step there is none of', async () => {
    const typo = action('reads', { got: '{{skiped.v}}' }, beside);
    await expect(started([typo, skipped])).rejects.toThrow('points at unknown step "skiped"');
  });

  describe('in a run from before skipped steps settled first', () => {
    const unknown = 'points at unknown step "skipped"';

    it.each(readers.filter(([, [reads]]) => reads!.kind !== 'while'))(
      'fails where it always did: %s added before it',
      async (_kind, reads) => {
        expect((await started([skipped, ...reads], false)).outputs.said).toBeDefined();
        await expect(started([...reads, skipped], false)).rejects.toThrow(unknown);
      },
    );

    it.each<[string, DagNode]>([
      ['a step that calls it', { kind: 'callWorkflow', id: 'w', workflowId: 'child', input: {}, guards: [] }],
      [
        'the tool of an agent',
        {
          kind: 'agent',
          id: 'ask',
          systemPrompt: '',
          model: { provider: 'claude', model: 'm' },
          maxSteps: 2,
          tools: [{ kind: 'workflow', name: 'child', workflowId: 'child' }],
          guards: [],
        },
      ],
    ])('hands its rule to the workflow it calls, by %s', async (_by, call) => {
      const rules: boolean[] = [];
      for (const skippedStepsFirst of [undefined, false]) {
        const model = new ScriptedAgentModel([
          { toolCalls: [{ id: 'c1', name: 'child', input: {} }] },
          { text: 'done', toolCalls: [] },
        ]);
        const interpreter = new DagInterpreter(echoProvider(), undefined, undefined, undefined, model);
        interpreter.setSubWorkflowRunner({
          run: (_call, ctx) => {
            rules.push(ctx.skippedStepsFirst);
            return Promise.resolve({});
          },
        });
        await interpreter.run(plan([call]), { externalUserId: 'u', skippedStepsFirst });
      }
      expect(rules).toEqual([true, false]);
    });
  });
});
