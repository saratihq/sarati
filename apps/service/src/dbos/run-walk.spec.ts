import { Logger } from '@nestjs/common';

import {
  FAILURE_PATHS_MIX,
  FUZZ_MIX,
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
});
