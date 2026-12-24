import type { DataSource } from 'typeorm';

import { DagInterpreter } from './dag-interpreter';
import type { DagActionNode, DagNode, DagPlan } from './dag-plan';
import type { RunRecorder } from './run-recorder.service';
import {
  ENDS_IN_A_ROW_MAX,
  ENDS_IN_ALL_MAX,
  givenUpText,
  notStartedText,
  STRIKES_MAX,
  UncleanEnds,
} from './unclean-ends';

const action = (id: string, extra: Partial<DagActionNode> = {}): DagNode => ({
  kind: 'action',
  id,
  actionId: `act.${id}`,
  props: {},
  guards: [],
  ...extra,
});

/** Runs `node` in a run with its history, its step refused as `refused` says; answers what was called and what came out. */
async function running(node: DagNode, refused: string | null) {
  const calls: string[] = [];
  const none = (): Promise<void> => Promise.resolve();
  const provider = {
    runAction: ({ actionId }: { actionId: string }) => {
      calls.push(actionId);
      return Promise.resolve({ output: { ran: actionId } });
    },
  };
  const recorder = {
    ...{ runStarted: none, runFinished: none, stepStarted: none, stepFinished: none, stepContinued: none },
    ...{ stepAttempts: none, stepWarnings: none, isStopped: () => Promise.resolve(false) },
    failedTries: () => Promise.resolve(null),
    stepRefusal: ({ stepKey }: { stepKey: string }) => Promise.resolve(stepKey === node.id ? refused : null),
  } as unknown as RunRecorder;
  const plan: DagPlan = { id: 'p', nodes: [node] };
  const ended = await new DagInterpreter(provider as never)
    .run(plan, { externalUserId: 'u', runId: 'r', recorder })
    .then(
      ({ outputs }) => outputs,
      (err: Error) => err.message,
    );
  return { calls, ended };
}

const GIVEN_UP = givenUpText(STRIKES_MAX);

describe('a step running when the service went down', () => {
  it('is run again until it is refused, and then fails without being run or retried', async () => {
    const retried = action('bad', { retry: { maxAttempts: 3, backoffMs: 0 } });
    expect(await running(retried, null)).toEqual({ calls: ['act.bad'], ended: { bad: { ran: 'act.bad' } } });
    expect(await running(retried, GIVEN_UP)).toEqual({ calls: [], ended: GIVEN_UP });
  });

  it('takes its error output, or goes on, as after any failure', async () => {
    const lane: DagPlan = { id: 'p#bad:error', nodes: [action('handler')] };
    expect((await running(action('bad', { onErrorBranch: lane }), GIVEN_UP)).calls).toEqual(['act.handler']);
    expect((await running(action('bad', { onError: 'continue' }), GIVEN_UP)).ended).toMatchObject({
      bad: { error: { message: GIVEN_UP } },
    });
  });
});

describe('UncleanEnds', () => {
  interface Row {
    run_id: string;
    step_key: string;
    strikes: number;
    given_up: boolean;
    begun_in: string;
    at_work: boolean;
    root: string;
    workflow: string | null;
  }
  const row = (step_key: string, strikes: number, extra: Partial<Row> = {}): Row => ({
    ...{ run_id: 'r', step_key, strikes, given_up: false, begun_in: '3', at_work: false },
    ...{ root: 'r', workflow: null },
    ...extra,
  });
  /** On a database that holds `steps`, each its own id, knows those in `ended` to have ended before and `inARow` ends to have cost them rounds in a row; `locked` names the statement that fails. */
  const onSteps = (
    steps: Row[],
    { ended = [] as string[], inARow = ENDS_IN_A_ROW_MAX, locked = '' } = {},
  ) => {
    const said: string[] = [];
    const givenUp: string[] = [];
    const limits: string[] = [];
    const query = (sql: string, params: unknown[] = []): Promise<unknown> => {
      if (locked && sql.includes(locked)) return Promise.reject(new Error('lock timeout'));
      if (sql.startsWith('SET LOCAL')) limits.push(sql);
      said.push(sql.trim().split(/\s+/).slice(0, 2).join(' '));
      if (sql.includes('RETURNING starts')) {
        return Promise.resolve([{ starts: '4', before: '3', failed: 1, unclean: true }]);
      }
      if (sql.includes('strikes + 1')) return Promise.resolve([{ struck: 1 }]);
      if (sql.includes('AS at_work'))
        return Promise.resolve(steps.map((step) => ({ ...step, id: step.step_key })));
      if (sql.includes('AS in_a_row')) return Promise.resolve([{ in_a_row: inARow, still_at_work: [] }]);
      if (sql.includes('AS marked'))
        return Promise.resolve([{ marked: !ended.includes(params[1] as string) }]);
      if (sql.includes('given_up = true')) givenUp.push(...(params[0] as string[]));
      return Promise.resolve([]);
    };
    const transaction = (work: (em: { query: typeof query }) => Promise<unknown>) => work({ query });
    const ends = new UncleanEnds({ query, manager: { query }, transaction } as unknown as DataSource);
    const refusal = (stepKey: string, at: { runId?: string; root?: string; workflow?: string } = {}) =>
      ends.refusal({ runId: 'r', root: 'r', workflow: null, stepKey, ...at });
    return { said, limits, givenUp, ends, refusal };
  };

  it('writes nothing for a step without a strike as its parts end, and clears one it has once', async () => {
    const { said, ends } = onSteps([row('agent', 2, { at_work: true })]);
    expect(await ends.begin(1)).toBe(1);
    expect(ends.thisStart).toBe('4');
    const before = said.length;
    await ends.movedOn('r', 'other');
    expect(said).toHaveLength(before);
    await ends.movedOn('r', 'agent');
    await ends.movedOn('r', 'agent');
    expect(said.slice(before)).toEqual(['UPDATE runtime_run_steps']);
  });

  it('gives each of its statements before the launch ten seconds at most', async () => {
    const { limits, ends } = onSteps([row('bad', 3, { at_work: true })]);
    await ends.begin(7);
    expect(limits).toEqual(Array(4).fill('SET LOCAL lock_timeout = 7; SET LOCAL statement_timeout = 10000'));
  });

  it('marks no start as told to stop before it has its number', async () => {
    const { said, ends } = onSteps([]);
    await ends.toldToStop();
    expect(said).toEqual([]);
    await ends.begin(1);
    await ends.toldToStop();
    expect(said.at(-1)).toBe('UPDATE instance_state');
  });

  it('gives a step up at its third strike, and a later round of it at its first', async () => {
    const twice = onSteps([
      row('loop#0/bad', 2, { at_work: true }),
      row('loop#0/beside', 1, { at_work: true }),
    ]);
    await twice.ends.begin(1);
    expect(twice.givenUp).toEqual([]);
    expect(await twice.refusal('loop#0/bad')).toBeNull();

    const third = onSteps([row('loop#0/bad', 3, { at_work: true })]);
    await third.ends.begin(1);
    expect(third.givenUp).toEqual(['loop#0/bad']);
    expect(await third.refusal('loop#0/bad')).toBe(GIVEN_UP);
    expect(await third.refusal('loop#1/bad')).toBeNull();

    const later = onSteps([
      row('loop#0/bad', 3, { given_up: true }),
      row('loop#1/bad', 1, { at_work: true }),
      row('loop#1/beside', 1, { at_work: true }),
      row('loop#0/once', 1),
    ]);
    await later.ends.begin(1);
    expect(later.givenUp).toEqual(['loop#1/bad']);
    expect(await later.refusal('loop#1/bad')).toBe(givenUpText(1));
    expect(await later.refusal('loop#1/beside')).toBeNull();
    expect(await later.refusal('loop#2/bad')).toBeNull();
  });

  /** `rounds` of a step given up, `atOnce` of them in each end of the service. */
  const givenUp = (rounds: number, atOnce = 1) =>
    Array.from({ length: rounds }, (_, i) =>
      row(`loop#${i + 1}/bad`, i < atOnce ? 3 : 1, {
        given_up: true,
        begun_in: `before ${Math.floor(i / atOnce)}`,
      }),
    );

  it('starts no round after three ends in a row that cost it one, in that run alone, but runs again one that had ended before', async () => {
    const steps = [...givenUp(2), row('loop#3/bad', 1, { at_work: true })];
    const { ends, refusal } = onSteps(steps, { ended: ['loop#0/bad'] });
    await ends.begin(1);
    expect(await refusal('loop#4/bad')).toBe(notStartedText(ENDS_IN_A_ROW_MAX));
    expect(await refusal('loop#0/bad')).toBeNull();
    expect(await refusal('loop#4/beside')).toBeNull();
    expect(await refusal('loop#4/bad', { runId: 'other', root: 'other' })).toBeNull();
    expect(await refusal('loop#4/bad', { workflow: 'called' })).toBeNull();
  });

  it('starts one after more than three that were not in a row, until the tenth, and reads that once in a start', async () => {
    const nine = onSteps(givenUp(9), { inARow: 2 });
    await nine.ends.begin(1);
    const before = nine.said.length;
    expect(await nine.refusal('loop#20/bad')).toBeNull();
    expect(await nine.refusal('loop#21/bad')).toBeNull();
    expect(nine.said.slice(before)).toEqual(['WITH RECURSIVE']);

    const ten = onSteps(givenUp(10), { inARow: 1 });
    await ten.ends.begin(1);
    expect(await ten.refusal('loop#20/bad')).toBe(notStartedText(ENDS_IN_ALL_MAX));
  });

  it('counts the rounds that one end of the service cost as one', async () => {
    const twoEnds = onSteps(givenUp(8, 4));
    await twoEnds.ends.begin(1);
    const before = twoEnds.said.length;
    expect(await twoEnds.refusal('loop#20/bad')).toBeNull();
    expect(twoEnds.said).toHaveLength(before);

    const nineEnds = onSteps(givenUp(36, 4), { inARow: 2 });
    await nineEnds.ends.begin(1);
    expect(await nineEnds.refusal('loop#40/bad')).toBeNull();
  });

  it('reads once in a start that no later one is started, and starts one when it cannot read it', async () => {
    const { said, ends, refusal } = onSteps(givenUp(3));
    await ends.begin(1);
    const before = said.length;
    for (const round of [4, 5, 6]) {
      expect(await refusal(`loop#${round}/bad`)).toBe(notStartedText(ENDS_IN_A_ROW_MAX));
    }
    expect(said.slice(before).filter((sql) => sql === 'WITH RECURSIVE')).toHaveLength(1);

    const locked = onSteps(givenUp(3), { locked: 'AS in_a_row' });
    await locked.ends.begin(1);
    expect(await locked.refusal('loop#4/bad')).toBeNull();
  });

  it('counts the calls of one workflow in a run together, by its step', async () => {
    const called = (run_id: string, begun_in: string, given_up: boolean) =>
      row('bad', 1, { ...{ run_id, begun_in, given_up, at_work: !given_up }, workflow: 'w' });
    const { ends, refusal } = onSteps([
      called('c1', '1', true),
      called('c2', '2', true),
      called('c3', '3', false),
    ]);
    await ends.begin(1);
    expect(await refusal('bad', { runId: 'c4', workflow: 'w' })).toBe(notStartedText(ENDS_IN_A_ROW_MAX));
    expect(await refusal('bad', { runId: 'c4', workflow: 'another' })).toBeNull();
  });

  it.each(['strikes + 1', 'AS at_work', 'given_up = true'])(
    'numbers the start though a lock keeps it from %s',
    async (locked) => {
      const { ends } = onSteps([row('bad', 3, { at_work: true })], { locked });
      expect(await ends.begin(1)).toBe(1);
      expect(ends.thisStart).toBe('4');
    },
  );
});
