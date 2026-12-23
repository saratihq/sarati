import type { DataSource } from 'typeorm';

import { DagInterpreter } from './dag-interpreter';
import type { DagActionNode, DagNode, DagPlan } from './dag-plan';
import type { RunRecorder } from './run-recorder.service';
import { givenUpText, STRIKES_MAX, UncleanEnds } from './unclean-ends';

const action = (id: string, extra: Partial<DagActionNode> = {}): DagNode => ({
  kind: 'action',
  id,
  actionId: `act.${id}`,
  props: {},
  guards: [],
  ...extra,
});

/** Runs `node` in a run with its history, its step struck `strikes` times; answers what was called and what came out. */
async function running(node: DagNode, strikes: number) {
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
    stepStrikes: (_run: string, step: string) => (step === node.id ? strikes : 0),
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

describe('a step running when the service went down', () => {
  it('is run again until its third time, and then fails without being run or retried', async () => {
    const retried = action('bad', { retry: { maxAttempts: 3, backoffMs: 0 } });
    expect(await running(retried, STRIKES_MAX - 1)).toEqual({
      calls: ['act.bad'],
      ended: { bad: { ran: 'act.bad' } },
    });
    expect(await running(retried, STRIKES_MAX)).toEqual({ calls: [], ended: givenUpText(STRIKES_MAX) });
  });

  it('takes its error output, or goes on, as after any failure', async () => {
    const lane: DagPlan = { id: 'p#bad:error', nodes: [action('handler')] };
    expect((await running(action('bad', { onErrorBranch: lane }), STRIKES_MAX)).calls).toEqual([
      'act.handler',
    ]);
    expect((await running(action('bad', { onError: 'continue' }), STRIKES_MAX)).ended).toMatchObject({
      bad: { error: { message: givenUpText(STRIKES_MAX) } },
    });
  });
});

describe('UncleanEnds', () => {
  const answering = (steps: unknown[]) => {
    const said: string[] = [];
    const query = (sql: string): Promise<unknown> => {
      said.push(sql.trim().split(/\s+/).slice(0, 2).join(' '));
      return Promise.resolve(
        sql.includes('RETURNING') ? [{ starts: '4', failed: 1, struck: steps.length }] : steps,
      );
    };
    return { said, ends: new UncleanEnds({ query, manager: { query } } as unknown as DataSource) };
  };

  it('writes nothing for a step without a strike as its parts end, and clears one it has once', async () => {
    const { said, ends } = answering([{ run_id: 'r', step_key: 'agent', strikes: 2 }]);
    expect(await ends.begin()).toBe(1);
    expect([ends.thisStart, ends.strikes('r', 'agent'), ends.strikes('r', 'other')]).toEqual(['4', 2, 0]);
    const before = said.length;
    await ends.movedOn('r', 'other');
    expect(said).toHaveLength(before);
    await ends.movedOn('r', 'agent');
    await ends.movedOn('r', 'agent');
    expect(said.slice(before)).toEqual(['UPDATE runtime_run_steps']);
    expect(ends.strikes('r', 'agent')).toBe(0);
  });

  it('marks no start as told to stop before it has its number', async () => {
    const { said, ends } = answering([]);
    await ends.toldToStop();
    expect(said).toEqual([]);
    await ends.begin();
    await ends.toldToStop();
    expect(said.at(-1)).toBe('UPDATE instance_state');
  });
});
