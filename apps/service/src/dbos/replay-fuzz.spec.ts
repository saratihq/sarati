import { isDeepStrictEqual } from 'node:util';

import { Logger } from '@nestjs/common';

import * as conditions from '../runtime/conditions';
import type { DagNode } from '../runtime/dag-plan';
import * as references from '../runtime/reference-resolver';

import {
  FAILURE_PATHS_MIX,
  FEATURES,
  FUZZ_ACTION,
  FUZZ_MIX,
  FUZZ_WORKFLOW,
  ROUTED_MIX,
  randomDagPlan,
  readingOtherWays,
  seeded,
  type Feature,
  type FuzzPlan,
  type Yield,
} from '../runtime/random-dag-plan.testkit';
import { replayRoutes, verdict as guardVerdict } from '../runtime/recovery-exposure';
import {
  EXECUTION,
  FUZZ_SCOPE,
  audit,
  cancelDuring,
  crashAndReplay,
  faultDuring,
  type Engine,
  type ReplayVerdict,
} from './replay-fuzz.testkit';
import { SLEEP, type OpRow } from './sim-dbos.testkit';

const SEEDS = 400;
const ROUTED_SEEDS = 200;
const CRASH_POINTS = [0.1, 0.3, 0.5, 0.7, 0.9];
// A cancel is seen at the next op, or within one 10 s recv poll; a step body already running is the most added to that.
const CANCEL_BOUND_MS = 11_000;

interface Totals {
  loud: number;
  silent: number;
  reruns: number;
  misdelivered: number;
  fatalLost: number;
  stuck: number;
  budgetRefusals: number;
  inFlightAtEnd: number;
  inFlightAtHealthyEnd: number;
  diverged: number;
  wrongLane: number;
  drifted: number;
  answeredNull: number;
  stepsInFlightAtEnd: number;
  writesAfterEnd: number;
  hanging: number[];
  /** Audit violations of runs that did not diverge. */
  badLogs: string[];
  /** Audit violations of every run, diverged or not. */
  anyBadLog: number;
  /** Seeds whose replay went wrong in any way. */
  mispaired: number[];
  /** Seeds the recovery guard refuses, judged on what the killed execution had committed. */
  refused: number[];
  /** How many refusals gave each kind of reason. */
  reasons: Record<string, number>;
}

const wentWrong = (verdict: ReplayVerdict): boolean =>
  verdict.stuck ||
  verdict.loud +
    verdict.silent +
    verdict.reruns +
    verdict.misdelivered +
    verdict.diverged +
    verdict.wrongLane +
    verdict.drifted +
    verdict.answeredNull >
    0;

// The guard's own verdict on what the crash left, from what the run checkpointed.
const judgedAtCrash = (fuzz: FuzzPlan, replayed: ReplayVerdict) =>
  guardVerdict(
    { plan: fuzz.plan, pins: fuzz.pins, initialScope: FUZZ_SCOPE },
    replayed.atCrash.ops,
    replayed.atCrash.steps,
    fuzz.budget,
  );

// A fuzz action after `guards`, answering in `latencyMs`, its output carrying `yields` as `v`.
const step = (id: string, guards: DagNode['guards'], latencyMs = 50, yields?: Yield): DagNode => ({
  kind: 'action',
  id,
  actionId: FUZZ_ACTION,
  props: { latencyMs, behaviour: 'ok', ...(yields ? { yields } : {}) },
  guards,
});

const REASONS: Array<[RegExp, string]> = [
  [/could run beside another step/, 'beside another'],
  [/matches no node/, 'matches no node'],
  [/matches \d+ nodes/, 'ambiguous'],
  [/receive or a sleep/, 'unexplained receive or sleep'],
  [/refused a sub-workflow call/, 'refused sub-workflow call'],
  [/can't be read/, 'unreadable model turn'],
];

/** Every plan, uninterrupted, then killed and replayed on `engine`, summed; on the legacy engine, judged by its recovery guard too. */
async function fuzz(engine: Engine, mix = FUZZ_MIX): Promise<Totals> {
  const totals: Totals = {
    loud: 0,
    silent: 0,
    reruns: 0,
    misdelivered: 0,
    fatalLost: 0,
    stuck: 0,
    budgetRefusals: 0,
    inFlightAtEnd: 0,
    inFlightAtHealthyEnd: 0,
    diverged: 0,
    wrongLane: 0,
    drifted: 0,
    answeredNull: 0,
    stepsInFlightAtEnd: 0,
    writesAfterEnd: 0,
    hanging: [],
    badLogs: [],
    anyBadLog: 0,
    mispaired: [],
    refused: [],
    reasons: {},
  };
  for (let seed = 1; seed <= SEEDS; seed++) {
    const plan = randomDagPlan(seeded(seed), 'fuzz', mix);
    const verdict = await crashAndReplay(plan, seed, engine);
    if (!verdict.firstSettled) totals.hanging.push(seed);
    const diverged = verdict.loud + verdict.silent + verdict.reruns + verdict.misdelivered > 0;
    const logs = diverged ? verdict.firstAudit : [...verdict.firstAudit, ...verdict.replayAudit];
    totals.badLogs.push(...logs.map((violation) => `seed ${seed}: ${violation}`));
    totals.anyBadLog += verdict.firstAudit.length + verdict.replayAudit.length;
    totals.loud += verdict.loud;
    totals.silent += verdict.silent;
    totals.reruns += verdict.reruns;
    totals.misdelivered += verdict.misdelivered;
    totals.fatalLost += verdict.fatalLost ? 1 : 0;
    totals.stuck += verdict.stuck ? 1 : 0;
    totals.budgetRefusals += verdict.budgetRefusals;
    totals.inFlightAtEnd += verdict.inFlightAtEnd;
    totals.inFlightAtHealthyEnd += verdict.inFlightAtHealthyEnd;
    totals.diverged += verdict.diverged;
    totals.wrongLane += verdict.wrongLane;
    totals.drifted += verdict.drifted;
    totals.answeredNull += verdict.answeredNull;
    totals.stepsInFlightAtEnd += verdict.stepsInFlightAtEnd;
    totals.writesAfterEnd += verdict.writesAfterEnd;
    if (engine !== 'legacy') continue;
    if (wentWrong(verdict)) totals.mispaired.push(seed);
    const judged = judgedAtCrash(plan, verdict);
    if (!judged.resumable) {
      totals.refused.push(seed);
      const kind = REASONS.find(([pattern]) => pattern.test(judged.reason))?.[1] ?? judged.reason;
      totals.reasons[kind] = (totals.reasons[kind] ?? 0) + 1;
    }
  }
  const { hanging, badLogs, mispaired, refused, reasons, ...counts } = totals;
  const safeRefused = refused.filter((seed) => !mispaired.includes(seed)).length;
  process.stdout.write(
    `${engine} over ${SEEDS} plans: ${JSON.stringify({ ...counts, hanging: hanging.length, badLogs: badLogs.length })}\n` +
      (engine === 'legacy'
        ? `the recovery guard: ${mispaired.length} replays went wrong, ${refused.length} refused ` +
          `(${refused.length - safeRefused} of them went wrong, ${safeRefused} would have replayed safely), ` +
          `by reason ${JSON.stringify(reasons)}\n`
        : ''),
  );
  return totals;
}

/** What a tally holds when no replay went wrong. */
const CLEAN = {
  loud: 0,
  silent: 0,
  reruns: 0,
  misdelivered: 0,
  fatalLost: 0,
  stuck: 0,
  budgetRefusals: 0,
  inFlightAtEnd: 0,
  inFlightAtHealthyEnd: 0,
  diverged: 0,
  wrongLane: 0,
  drifted: 0,
  answeredNull: 0,
  stepsInFlightAtEnd: 0,
  writesAfterEnd: 0,
  hanging: [],
  badLogs: [],
  anyBadLog: 0,
  mispaired: [],
  refused: [],
  reasons: {},
};

let legacy: Promise<Totals> | undefined;
const fuzzOnce = (): Promise<Totals> => (legacy ??= fuzz('legacy'));

describe('crash-and-replay fuzz over SimDBOS', () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  beforeAll(() => Logger.overrideLogger(false));
  beforeEach(() => {
    unhandled.length = 0;
    process.on('unhandledRejection', onUnhandled);
  });
  afterEach(async () => {
    await new Promise((resolve) => setImmediate(resolve));
    process.off('unhandledRejection', onUnhandled);
    expect(unhandled).toEqual([]);
  });

  it('generates every shape a replay has to survive, many times over', () => {
    const seen = new Map<Feature, number>();
    for (let seed = 1; seed <= SEEDS; seed++) {
      for (const feature of randomDagPlan(seeded(seed)).features)
        seen.set(feature, (seen.get(feature) ?? 0) + 1);
    }
    expect(FEATURES.filter((feature) => (seen.get(feature) ?? 0) < 10)).toEqual(['failure-path']);
  });

  it("still mis-pairs on today's engine in every way DBOS lets through, but never past a fatal error or with an op in flight", async () => {
    const legacy = await fuzzOnce();
    expect(legacy.hanging).toEqual([]);
    expect(legacy.badLogs).toEqual([]);
    expect(legacy.loud).toBeGreaterThan(0);
    expect(legacy.silent).toBeGreaterThan(0);
    expect(legacy.reruns).toBeGreaterThan(0);
    expect(legacy.misdelivered).toBeGreaterThan(0);
    expect(legacy.wrongLane).toBeGreaterThan(0);
    expect(legacy.drifted).toBeGreaterThan(0);
    expect(legacy.answeredNull).toBeGreaterThan(0);
    expect(legacy.budgetRefusals).toBeGreaterThan(0);
    expect([legacy.fatalLost, legacy.inFlightAtEnd, legacy.writesAfterEnd]).toEqual([0, 0, 0]);
  }, 120_000);

  it('replays every plan through the sequencer with no mis-pair of any kind, where the same lanes without it mis-pair', async () => {
    const sequenced = await fuzz('sequenced');
    expect({ ...sequenced, budgetRefusals: 0, inFlightAtEnd: 0 }).toEqual(CLEAN);
    expect(sequenced.budgetRefusals).toBeGreaterThan(0);

    const unsequenced = await fuzz('unsequenced');
    expect(unsequenced.loud).toBeGreaterThan(0);
    expect(unsequenced.silent).toBeGreaterThan(0);
    expect(unsequenced.reruns).toBeGreaterThan(0);
    expect(unsequenced.misdelivered).toBeGreaterThan(0);
    expect(unsequenced.drifted).toBeGreaterThan(0);
  }, 240_000);

  it.each([
    ['killed part-way', undefined],
    [
      'killed once it has ended, so the replay ends where it did, at the same op and the same loop round',
      1.5,
    ],
  ])(
    'replays every plan with seeded small run limits through the sequencer with no mis-pair, %s',
    async (_, crashAt) => {
      const wrong: string[] = [];
      let limitEnded = 0;
      for (let seed = 1; seed <= SEEDS; seed++) {
        const verdict = await crashAndReplay(randomDagPlan(seeded(seed)), seed, 'sequenced-limited', crashAt);
        const faults = {
          loud: verdict.loud,
          silent: verdict.silent,
          reruns: verdict.reruns,
          misdelivered: verdict.misdelivered,
          fatalLost: verdict.fatalLost,
          stuck: verdict.stuck,
          diverged: verdict.diverged,
          wrongLane: verdict.wrongLane,
          drifted: verdict.drifted,
          answeredNull: verdict.answeredNull,
          inFlightAtHealthyEnd: verdict.inFlightAtHealthyEnd,
          stepsInFlightAtEnd: verdict.stepsInFlightAtEnd,
          writesAfterEnd: verdict.writesAfterEnd,
          audit: verdict.firstAudit.length + verdict.replayAudit.length,
          sameEnd: verdict.sameEnd,
        };
        const clean = Object.entries(faults).every(([key, value]) =>
          key === 'sameEnd' ? value === true : value === 0 || value === false,
        );
        if (!clean) wrong.push(`seed ${seed}: ${JSON.stringify(faults)}`);
        limitEnded += verdict.limitEnded;
      }
      expect(wrong).toEqual([]);
      expect(limitEnded).toBeGreaterThan(SEEDS / 4);
    },
    240_000,
  );

  it('replays every plan whose error outputs are paths through the sequencer with no mis-pair of any kind', async () => {
    let paths = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const { features } = randomDagPlan(seeded(seed), 'fuzz', FAILURE_PATHS_MIX);
      if (features.has('failure-path') && features.has('fails')) paths += 1;
    }
    expect(paths).toBeGreaterThan(SEEDS / 2);
    const sequenced = await fuzz('sequenced', FAILURE_PATHS_MIX);
    expect({ ...sequenced, budgetRefusals: 0, inFlightAtEnd: 0 }).toEqual(CLEAN);
  }, 240_000);

  it.each([
    ['Ifs and Switches', ROUTED_MIX],
    ['error outputs that are paths', FAILURE_PATHS_MIX],
  ])(
    'settles skipped steps first without moving a start, over plans of %s that read across ways, and replays a run of either rule by its own',
    async (_, mix) => {
      let unknown = 0;
      const { resolveReferences, resolveReference } = references;
      const counting =
        <A extends unknown[], T>(resolve: (...args: A) => T) =>
        (...args: A): T => {
          try {
            return resolve(...args);
          } catch (err) {
            if (/points at unknown step/.test((err as Error).message)) unknown += 1;
            throw err;
          }
        };
      const spies = [
        jest.spyOn(references, 'resolveReferences').mockImplementation(counting(resolveReferences)),
        jest.spyOn(references, 'resolveReference').mockImplementation(counting(resolveReference)),
      ];
      const wrong: string[] = [];
      const moved: number[] = [];
      let freed = 0;
      try {
        for (let seed = 1; seed <= SEEDS; seed++) {
          const drawn = readingOtherWays(randomDagPlan(seeded(seed), 'fuzz', mix), seeded(seed * 31));
          const first = await crashAndReplay(drawn, seed, 'sequenced');
          unknown = 0;
          const byTurn = await crashAndReplay(drawn, seed, 'sequenced-by-turn');
          if (wentWrong(first) || first.replayAudit.length > 0) wrong.push(`seed ${seed}, first`);
          if (wentWrong(byTurn) || byTurn.replayAudit.length > 0) wrong.push(`seed ${seed}, by turn`);
          if (isDeepStrictEqual(first.ops, byTurn.ops)) continue;
          if (unknown > 0) freed += 1;
          else moved.push(seed);
        }
      } finally {
        spies.forEach((spy) => spy.mockRestore());
      }
      process.stdout.write(`skipped steps first: ${freed} plans go on where a read by turn failed them\n`);
      expect({ wrong, moved }).toEqual({ wrong: [], moved: [] });
      if (mix === ROUTED_MIX) expect(freed).toBeGreaterThan(0);
    },
    240_000,
  );

  it('starts a step that reads a skipped one with seven others at work, which failed it while skipped steps waited their turn', async () => {
    const beside = [{ source: 'check', port: 1 }];
    const reading = (others: number): FuzzPlan => ({
      plan: {
        id: 'fuzz',
        nodes: [
          { kind: 'if', id: 'check', condition: { left: false, op: 'truthy' }, guards: [] },
          ...Array.from({ length: others }, (_, i) => step(`busy${i}`, beside)),
          {
            ...step('reads', beside),
            props: { latencyMs: 50, behaviour: 'ok', reads: '{{skipped.v}}' },
          } as DagNode,
          step('skipped', [{ source: 'check', port: 0 }]),
          step('after', [{ source: 'reads', port: 0 }]),
        ],
      },
      pins: {},
      budget: 64,
      features: new Set(),
      fatal: new Set(),
    });
    const goesOn = async (others: number, engine: Engine): Promise<boolean> => {
      const verdict = await crashAndReplay(reading(others), 1, engine);
      expect([wentWrong(verdict), verdict.sameEnd]).toEqual([false, true]);
      return verdict.ops.some((op) => op.endsWith('step|fuzz:after'));
    };
    expect([await goesOn(6, 'sequenced-by-turn'), await goesOn(7, 'sequenced-by-turn')]).toEqual([
      true,
      false,
    ]);
    expect([await goesOn(6, 'sequenced'), await goesOn(7, 'sequenced')]).toEqual([true, true]);
  });

  it('still breaks a sequenced replay on the shared in-memory sub-workflow budget that the charged one replaces', async () => {
    const shared = await fuzz('sequenced-shared');
    expect(shared.loud + shared.diverged + shared.drifted).toBeGreaterThan(0);
  }, 120_000);

  it("ends every sequenced run on a refused write that left no row, never branching on it, where today's engine goes past it", async () => {
    const tally = async (engine: Engine): Promise<{ injected: number; absorbed: number }> => {
      const counts = { injected: 0, absorbed: 0 };
      for (let seed = 1; seed <= SEEDS; seed++) {
        const fault = await faultDuring(randomDagPlan(seeded(seed)), seed, engine);
        counts.injected += fault.injected ? 1 : 0;
        counts.absorbed += fault.absorbed ? 1 : 0;
      }
      return counts;
    };
    const [sequenced, legacy] = [await tally('sequenced'), await tally('legacy')];
    process.stdout.write(`refused writes: ${JSON.stringify({ sequenced, legacy })}\n`);
    expect(sequenced.absorbed).toBe(0);
    expect(sequenced.injected).toBeGreaterThan(SEEDS / 2);
    expect(legacy.absorbed).toBeGreaterThan(0);
  }, 240_000);

  it('ends every sequenced run within one poll of a cancel, whatever it had in flight', async () => {
    const latencies: number[] = [];
    let cancelled = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const ended = await cancelDuring(randomDagPlan(seeded(seed)), seed);
      if (!ended) continue;
      latencies.push(ended.latencyMs);
      if (ended.cancelled) cancelled += 1;
    }
    expect(latencies.filter((ms) => ms > CANCEL_BOUND_MS)).toEqual([]);
    expect(cancelled).toBeGreaterThan(SEEDS / 2);
  }, 120_000);

  it('has the recovery guard refuse every run whose replay goes wrong, judged on what the crash left', async () => {
    const { mispaired, refused } = await fuzzOnce();
    expect(mispaired.length).toBeGreaterThan(0);
    expect(mispaired.filter((seed) => !refused.includes(seed))).toEqual([]);
  }, 120_000);

  it("has the recovery guard refuse every replay that goes wrong after a sub-workflow step's child spent the budget an agent is then refused", async () => {
    // `spend`'s child spends the run's one call, so the agent's call is refused; a replay's child spends nothing.
    const fuzz: FuzzPlan = {
      plan: {
        id: 'fuzz',
        nodes: [
          { kind: 'callWorkflow', id: 'spend', workflowId: FUZZ_WORKFLOW, input: {}, guards: [] },
          {
            kind: 'agent',
            id: 'ask',
            systemPrompt: 'fuzz node=ask rounds=2 calls=1',
            model: { provider: 'claude', model: 'fuzz' },
            maxSteps: 3,
            tools: [{ kind: 'workflow', name: 'w0', workflowId: FUZZ_WORKFLOW }],
            guards: [{ source: 'spend', port: 0 }],
          },
          {
            kind: 'action',
            id: 'tail',
            actionId: FUZZ_ACTION,
            props: { latencyMs: 50, behaviour: 'ok' },
            guards: [{ source: 'ask', port: 0 }],
          },
        ],
      },
      pins: {},
      budget: 1,
      features: new Set(),
      fatal: new Set(),
    };
    const wrong: number[] = [];
    const missed: number[] = [];
    for (let seed = 1; seed <= 60; seed++) {
      const verdict = await crashAndReplay(fuzz, seed, 'legacy');
      if (!wentWrong(verdict)) continue;
      wrong.push(seed);
      const judged = judgedAtCrash(fuzz, verdict);
      if (judged.resumable || judged.cause !== 'refused-call') missed.push(seed);
    }
    expect(wrong.length).toBeGreaterThan(0);
    expect(missed).toEqual([]);
  }, 120_000);

  it.each([
    [
      'a pinned step the run routed away',
      [
        { kind: 'if', id: 'gate', condition: { left: '{{trigger.items}}', op: 'truthy' }, guards: [] },
        step('pinned', [{ source: 'gate', port: 1 }]),
        step('q', [{ source: 'gate', port: 0 }]),
        step('join', [
          { source: 'pinned', port: 0 },
          { source: 'q', port: 0 },
        ]),
      ] as DagNode[],
      'pinned',
      'join',
      { pinned: { v: true } },
    ],
    [
      'a pin on a wait',
      [{ kind: 'waitForEvent', id: 'pinned', topic: 'approval', timeoutMs: 2_000, guards: [] }] as DagNode[],
      'pinned',
      'pinned',
      { pinned: { v: true } },
    ],
    ['a Date a step answered', [step('prep', [], 50, 'date')], 'prep', 'prep', {}],
  ])(
    'has the recovery guard refuse every replay that goes wrong past a router reading %s',
    async (_, head, read, after, pins) => {
      // What the router reads is false on replay — no pin applies, a Date has no keys — so it takes port 1, where two chains race.
      const fuzz: FuzzPlan = {
        plan: {
          id: 'fuzz',
          nodes: [
            ...head,
            {
              kind: 'if',
              id: 'r',
              condition: { left: `{{${read}.v}}`, op: 'truthy' },
              guards: [{ source: after, port: 0 }],
            },
            step('solo', [{ source: 'r', port: 0 }]),
            step('fast', [{ source: 'r', port: 1 }], 10),
            step('fast2', [{ source: 'fast', port: 0 }]),
            step('slow', [{ source: 'r', port: 1 }], 300),
            step('slow2', [{ source: 'slow', port: 0 }]),
          ],
        },
        pins,
        budget: 64,
        features: new Set(),
        fatal: new Set(),
      };
      const wrong: number[] = [];
      const missed: number[] = [];
      for (let seed = 1; seed <= 60; seed++) {
        const replay = await crashAndReplay(fuzz, seed);
        if (!wentWrong(replay)) continue;
        wrong.push(seed);
        if (judgedAtCrash(fuzz, replay).resumable) missed.push(seed);
      }
      expect(wrong.length).toBeGreaterThan(0);
      expect(missed).toEqual([]);
    },
    120_000,
  );

  it('takes, for every router it judges on a routed plan, the port the replay takes, and refuses every replay that goes wrong', async () => {
    const routedPort = conditions.routedPort;
    const replayed = new Map<string, number>();
    let top = new Set<unknown>();
    const spy = jest.spyOn(conditions, 'routedPort').mockImplementation((router, scope, sink) => {
      const port = routedPort(router, scope, sink);
      if ((scope as Record<symbol, unknown>)[EXECUTION] === 'replay' && top.has(router)) {
        replayed.set((router as DagNode).id, port);
      }
      return port;
    });
    const mismatched: string[] = [];
    const admitted: string[] = [];
    let judged = 0;
    let wrong = 0;
    try {
      for (let seed = 1; seed <= ROUTED_SEEDS; seed++) {
        const fuzz = randomDagPlan(seeded(seed), 'fuzz', ROUTED_MIX);
        top = new Set(fuzz.plan.nodes);
        for (const crashAt of CRASH_POINTS) {
          replayed.clear();
          const replay = await crashAndReplay(fuzz, seed, 'legacy', crashAt);
          const run = { plan: fuzz.plan, pins: fuzz.pins, initialScope: FUZZ_SCOPE };
          for (const [id, port] of replayRoutes(run, replay.atCrash.ops)) {
            if (!replayed.has(id)) continue;
            judged += 1;
            if (replayed.get(id) !== port) {
              mismatched.push(
                `seed ${seed} at ${crashAt}: ${id} judged ${port}, replayed ${replayed.get(id)}`,
              );
            }
          }
          if (!wentWrong(replay)) continue;
          wrong += 1;
          if (judgedAtCrash(fuzz, replay).resumable) admitted.push(`seed ${seed} at ${crashAt}`);
        }
      }
    } finally {
      spy.mockRestore();
    }
    process.stdout.write(
      `routed plans: ${judged} routes judged against their replay, ${wrong} replays went wrong, ${admitted.length} let through\n`,
    );
    expect(mismatched).toEqual([]);
    expect(admitted).toEqual([]);
    expect(judged).toBeGreaterThan(500);
  }, 600_000);

  it('audits a log for a gap, a name the plan never issues, and a row past what the execution reserved', () => {
    const plan = { id: 'p', nodes: [{ kind: 'delay' as const, id: 'pause', ms: 5, guards: [] }] };
    const row = (id: number, name: string): [number, OpRow] => [id, { id, name, recordedAt: 0 }];
    const rows = new Map([row(0, 'p:pause'), row(2, 'p:elsewhere'), row(4, SLEEP)]);
    expect(audit(plan, rows, { reserved: 4, rowless: [{ id: 3, why: 'zero sleep' }] })).toEqual([
      'op 2 is named "p:elsewhere", which the plan never issues',
      'op 4 lies past the 4 ids reserved',
      'op 1 was reserved and never recorded',
    ]);
  });
});
