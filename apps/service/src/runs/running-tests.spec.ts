import {
  maxRunningTests,
  WORKSPACE_RUNNING_RUNS,
  WORKSPACE_UNFINISHED_RUNS,
} from '../entitlements/run-limits';
import { RunningTests } from './running-tests';

/** A test that runs until it is ended or failed. */
function heldTest() {
  let end!: (value: string) => void;
  let fail!: (err: Error) => void;
  const outcome = new Promise<string>((resolve, reject) => {
    end = resolve;
    fail = reject;
  });
  return { run: () => outcome, end, fail };
}

describe('the step tests a workspace runs at once', () => {
  const refusal = {
    message: 'This workspace has 2 step tests running, the most it may have at once. Wait for one to finish.',
    status: 429,
    details: { code: 'workspace_test_limit', max: 2, retry_after_s: 30 },
  };

  it.each([
    [3, 3],
    [20, 20],
    [1_000, 20],
    [null, 20],
  ])('with a maximum of %s runs at once are at most %s', (runs, tests) => {
    expect(maxRunningTests({ [WORKSPACE_RUNNING_RUNS]: runs, [WORKSPACE_UNFINISHED_RUNS]: null })).toBe(
      tests,
    );
  });

  it('refuses the one over the maximum without running it, and no other workspace’s', async () => {
    const tests = new RunningTests();
    const held = [heldTest(), heldTest(), heldTest()];
    const first = tests.run('a', 2, held[0]!.run);
    const second = tests.run('a', 2, held[1]!.run);
    const over = jest.fn();

    await expect(tests.run('a', 2, over)).rejects.toMatchObject(refusal);
    expect(over).not.toHaveBeenCalled();
    const elsewhere = tests.run('b', 2, held[2]!.run);

    held.forEach((test, i) => test.end(`done ${i}`));
    await expect(Promise.all([first, second, elsewhere])).resolves.toEqual(['done 0', 'done 1', 'done 2']);
  });

  it('frees a place when a test ends, when it fails and when it throws at once, and keeps no entry for an idle workspace', async () => {
    const tests = new RunningTests();
    const kept = heldTest();
    const keeping = tests.run('a', 2, kept.run);

    const ended = heldTest();
    const ending = tests.run('a', 2, ended.run);
    ended.end('done');
    await ending;
    const failed = heldTest();
    const failing = tests.run('a', 2, failed.run);
    failed.fail(new Error('no'));
    await expect(failing).rejects.toThrow('no');
    const throwing = tests.run('a', 2, () => {
      throw new Error('at once');
    });
    await expect(throwing).rejects.toThrow('at once');
    // One place was held throughout, so just one is free.
    const last = heldTest();
    const lasting = tests.run('a', 2, last.run);
    await expect(tests.run('a', 2, kept.run)).rejects.toMatchObject(refusal);

    kept.end('done');
    last.end('done');
    await Promise.all([keeping, lasting]);
    expect(Reflect.get(tests, 'running')).toEqual(new Map());
  });
});
