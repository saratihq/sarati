import { Logger } from '@nestjs/common';

import type { DagNode } from '../runtime/dag-plan';
import {
  FAILURE_PATHS_MIX,
  FUZZ_ACTION,
  FUZZ_MIX,
  FUZZ_WORKFLOW,
  type FuzzPlan,
  type PlanMix,
  randomDagPlan,
  readingOtherWays,
  ROUTED_MIX,
  seeded,
} from '../runtime/random-dag-plan.testkit';
import { goOnUntilDone } from './replay-fuzz.testkit';

const SEEDS = 400;

beforeAll(() => Logger.overrideLogger(false));

describe('going on from a run that failed', () => {
  it.each<{
    what: string;
    mix: PlanMix;
    how: Parameters<typeof goOnUntilDone>[2];
    drawn?: typeof readingOtherWays;
  }>([
    { what: 'after a run that failed', mix: FUZZ_MIX, how: {} },
    { what: 'after a run whose failures lead somewhere', mix: FAILURE_PATHS_MIX, how: {} },
    { what: 'after a run full of Ifs and Switches', mix: ROUTED_MIX, how: {} },
    { what: 'after a run that was cancelled', mix: FUZZ_MIX, how: { cancels: true } },
    { what: 'though the service goes down meanwhile', mix: FAILURE_PATHS_MIX, how: { crashes: true } },
    { what: 'though the workflow is changed between', mix: FUZZ_MIX, how: { changes: true } },
    {
      what: 'though a workflow whose failures lead somewhere is',
      ...{ mix: FAILURE_PATHS_MIX, how: { changes: true, cancels: true } },
    },
    {
      what: 'though steps read those of another way, after a run from before skipped steps settled first',
      ...{ mix: ROUTED_MIX, how: { byTurn: true }, drawn: readingOtherWays },
    },
  ])(
    'does no step again that was done, whatever the plan, $what',
    async ({ mix, how, drawn }) => {
      const wrong: Record<number, string[]> = {};
      let wentOn = 0;
      let tookOver = 0;
      let changed = 0;
      for (let seed = 1; seed <= SEEDS; seed++) {
        const plain = randomDagPlan(seeded(seed), 'fuzz', mix);
        const fuzz = drawn ? drawn(plain, seeded(seed * 31)) : plain;
        const ended = await goOnUntilDone(fuzz, seed, how);
        if (ended.wrong.length > 0) wrong[seed] = ended.wrong;
        if (ended.runs > 1) wentOn += 1;
        if (ended.takenOver > 0) tookOver += 1;
        if (ended.plans > 1) changed += 1;
      }
      expect(wrong).toEqual({});
      expect(wentOn).toBeGreaterThan(SEEDS / 5);
      expect(tookOver).toBeGreaterThan(SEEDS / 10);
      expect(changed).toBeGreaterThanOrEqual(how?.changes ? SEEDS / 10 : 0);
    },
    120_000,
  );

  const after = (...sources: string[]): DagNode['guards'] => sources.map((source) => ({ source, port: 0 }));
  const step = (id: string, guards: DagNode['guards'], props: object = {}): DagNode => ({
    ...{ kind: 'action', id, actionId: FUZZ_ACTION, guards },
    props: { latencyMs: 5, behaviour: 'ok', ...props },
  });
  // Each run but the last is ended by its step `stop`.
  const drawn = (nodes: DagNode[]): FuzzPlan => ({
    ...{ plan: { id: 'fuzz', nodes }, pins: {}, budget: 9 },
    ...{ features: new Set<never>(), fatal: new Set(['stop']) },
  });

  it.each([
    { how: 'it went on after it', onError: 'continue' as const, behind: 'reads' },
    { how: 'its error way was gone', onError: undefined, behind: 'reads#error' },
  ])('does no step now that failed on a skipped one before, where $how', async ({ onError, behind }) => {
    const nodes: DagNode[] = [
      ...Array.from({ length: 7 }, (_, i) => step(`busy${i}`, [], { latencyMs: 100 })),
      { kind: 'if', id: 'pick', condition: { left: false, op: 'truthy' }, guards: [] },
      { ...step('reads', [{ source: 'pick', port: 1 }], { reads: '{{skipped.v}}' }), onError } as DagNode,
      step('skipped', after('pick')),
      step('behind', after(behind)),
      step('stop', after('busy0'), { behaviour: 'fatal' }),
    ];
    const { wrong, runs, takenOver } = await goOnUntilDone(drawn(nodes), 1, { byTurn: true });
    expect({ wrong, runs, takenOver }).toEqual({ wrong: [], runs: 3, takenOver: 9 });
  });

  it('does no step now that failed before it did anything, though those of its error branch are done', async () => {
    const reads = step('reads', [], { reads: '{{slow.v}}' });
    const told = step('told', [], { latencyMs: 500 });
    const nodes: DagNode[] = [
      { ...reads, onErrorBranch: { id: 'fuzz#reads:error', nodes: [told] } } as DagNode,
      step('slow', [], { latencyMs: 20 }),
      step('busy', [], { latencyMs: 50 }),
      step('stop', after('busy'), { behaviour: 'fatal' }),
    ];
    const { wrong, runs, takenOver } = await goOnUntilDone(drawn(nodes), 1);
    expect({ wrong, runs, takenOver }).toEqual({ wrong: [], runs: 3, takenOver: 4 });
  });

  const ai = (rounds: number, maxSteps: number, ...tools: string[]): DagNode => ({
    ...{ kind: 'agent', id: 'ai', systemPrompt: `fuzz node=ai rounds=${rounds} calls=1`, maxSteps },
    ...{ model: { provider: 'claude', model: 'fuzz' }, guards: [] },
    tools: tools.map((name) => ({
      ...{ kind: 'action', name, actionId: FUZZ_ACTION },
      props: { latencyMs: 5, behaviour: 'ok' },
    })),
  });
  const told = step('told', after('ai#error'));
  const failedOver = (agent: DagNode): DagNode[] => [
    ...[agent, step('sent', after('ai')), told],
    step('stop', after('told'), { behaviour: 'fatal' }),
  ];
  const doneWith = (agent: DagNode): DagNode[] => [
    ...[agent, step('sent', after('ai'))],
    step('stop', after('sent'), { behaviour: 'fatal' }),
  ];
  it.each<{ what: string; then: DagNode[]; now: DagNode[] }>([
    {
      what: 'more turns, and it had left by its error output',
      ...{ then: failedOver(ai(5, 3, 'look')), now: failedOver(ai(5, 8, 'look')) },
    },
    {
      what: 'more turns, and it was cut short',
      ...{ then: doneWith(ai(5, 3, 'look')), now: doneWith(ai(5, 8, 'look')) },
    },
    {
      what: 'fewer turns than it had',
      ...{ then: doneWith(ai(5, 8, 'look')), now: doneWith(ai(5, 2, 'look')) },
    },
    {
      what: 'an error output, and it was cut short',
      ...{ then: doneWith(ai(5, 3, 'look')), now: [...doneWith(ai(5, 3, 'look')), told] },
    },
    {
      what: 'a tool less',
      ...{ then: doneWith(ai(2, 5, 'look')), now: doneWith(ai(2, 5)) },
    },
    {
      what: 'its tool under another name',
      ...{ then: doneWith(ai(2, 5, 'look')), now: doneWith(ai(2, 5, 'look_up')) },
    },
  ])('leaves an AI Agent that is over as it was, though it has $what', async ({ then, now }) => {
    const changes = { id: 'fuzz', nodes: now };
    const { wrong, runs, plans, completed } = await goOnUntilDone(drawn(then), 1, { changes });
    expect({ wrong, runs, plans, completed }).toEqual({ wrong: [], runs: 3, plans: 2, completed: true });
  });

  const beside = '{{beside.v}}';
  it.each<{ what: string; reads: DagNode }>([
    { what: 'an action', reads: step('reads', after('late'), { reads: beside }) },
    {
      what: 'a called workflow',
      reads: {
        ...{ kind: 'callWorkflow', id: 'reads', workflowId: FUZZ_WORKFLOW },
        ...{ input: { a: beside }, guards: after('late') },
      },
    },
    {
      what: 'an AI Agent',
      reads: {
        ...{ kind: 'agent', id: 'reads', systemPrompt: 'fuzz node=reads rounds=1 calls=1', maxSteps: 2 },
        ...{ model: { provider: 'claude', model: 'fuzz' }, tools: [], input: beside, guards: after('late') },
      },
    },
  ])(
    'comes to its end where $what that is done read a step beside it, which now ends later',
    async ({ reads }) => {
      const nodes: DagNode[] = [
        step('late', [], { latencyMs: 5_000 }),
        reads,
        step('first', []),
        step('beside', after('first')),
        step('stop', after('reads'), { behaviour: 'fatal' }),
      ];
      const { wrong, runs, completed } = await goOnUntilDone(drawn(nodes), 1);
      expect({ wrong, runs, completed }).toEqual({ wrong: [], runs: 3, completed: true });
    },
  );
});
