import { getHeapStatistics } from 'node:v8';

import { coerceWebhookBody } from '../triggers/triggers.service';
import { HeldData } from './held-data';
import { heldBytes, startHeldBytes } from './stored-data';

const refusalOf = (act: () => void): unknown => {
  try {
    act();
    return null;
  } catch (err) {
    return (err as { details?: { limit?: unknown } }).details?.limit;
  }
};

describe('HeldData', () => {
  const start = (id: string, size: number, workspace = 'one') => ({ id, workspace, size });
  const held = (data: HeldData): number => (data as unknown as { total: number }).total;

  it('takes a quarter of the heap this process may use unless told a number, and none for 0', () => {
    expect(new HeldData(null).max).toBe(Math.floor(getHeapStatistics().heap_size_limit / 4));
    expect(new HeldData(5_000).max).toBe(5_000);
    expect(refusalOf(() => new HeldData(0).admit([start('a', Number.MAX_SAFE_INTEGER)]))).toBeNull();
  });

  it('refuses a run past what one workspace may hold, half of all, and one past all of it whichever its workspace', () => {
    const data = new HeldData(100);
    data.admit([start('a', 50)]);
    expect(refusalOf(() => data.admit([start('b', 1)]))).toBe('workspace.unfinished_bytes');
    data.admit([start('c', 40, 'two')]);
    expect(refusalOf(() => data.admit([start('d', 11, 'three')]))).toBe('instance.unfinished_bytes');
    data.admit([start('d', 10, 'three')]);
  });

  it('admits runs that start together all or none', () => {
    const data = new HeldData(100);
    data.admit([start('first', 10)]);
    expect(refusalOf(() => data.admit([start('a', 25), start('b', 25)]))).toBe('workspace.unfinished_bytes');
    data.admit([start('c', 40)]);
  });

  it('lets in a run larger than its workspace’s half, or than all of it, once nothing else is unfinished there, so a poll never stops at it for ever', () => {
    const data = new HeldData(100);
    data.admit([start('other', 5, 'two')]);
    data.admit([start('large', 90)]);
    expect(refusalOf(() => data.admit([start('b', 1)]))).toBe('workspace.unfinished_bytes');
    data.of('large')!.release();
    expect(refusalOf(() => data.admit([start('larger', 200)]))).toBe('instance.unfinished_bytes');
    data.of('other')!.release();
    data.admit([start('larger', 200)]);
    expect(refusalOf(() => data.admit([start('c', 1, 'two')]))).toBe('instance.unfinished_bytes');
  });

  it('gives a run’s room back once, when it ends or never starts, and keeps one opened since on its id', () => {
    const data = new HeldData(100);
    data.admit([start('a', 50)]);
    const run = data.open('a', 'elsewhere', () => 1_000);
    expect(run.size).toBe(50);
    run.release();
    data.admit([start('a', 50)]);
    run.release();
    run.add(5);
    expect(refusalOf(() => data.admit([start('b', 1)]))).toBe('workspace.unfinished_bytes');
    data.of('a')!.release();
    data.admit([start('b', 50)]);
  });

  it('takes back what a run held before one opened on its id takes its place', () => {
    const data = new HeldData(100);
    const [first] = data.admit([start('a', 30)]);
    const [second] = data.admit([start('a', 20)]);
    expect(held(data)).toBe(20);
    first!.release();
    expect(held(data)).toBe(20);
    second!.release();
    expect(held(data)).toBe(0);
  });

  it('lets nothing start past the maximum but what starts nothing, as a run sent again does', () => {
    const data = new HeldData(100);
    data.open('large', 'one', () => 200);
    expect(data.admit([])).toEqual([]);
    expect(refusalOf(() => data.admit([start('b', 1)]))).toBe('instance.unfinished_bytes');
  });

  const codeOf = (act: () => void): unknown => {
    try {
      act();
      return null;
    } catch (err) {
      return (err as { details?: { code?: unknown } }).details?.code;
    }
  };
  const FULL = 'unfinished_runs_full';

  // Large enough for an even share here to be more than the least one.
  const U = 10_000;

  it('refuses a result past the maximum only to a run that has taken more than an even share since, whatever it started from or a replay brought back', () => {
    const data = new HeldData(100 * U);
    const large = data.open('large', 'one', () => 90 * U);
    const small = data.open('small', 'two', () => 5 * U);
    large.add(90 * U);
    expect(codeOf(() => large.take(50 * U))).toBeNull();
    expect(codeOf(() => large.take(U))).toBe(FULL);
    expect(codeOf(() => small.take(51 * U))).toBe(FULL);
    expect(codeOf(() => small.take(50 * U))).toBeNull();
    expect(small.collected).toBe(50 * U);
  });

  it('counts a share from 0 again once the runs have fallen back to the maximum, and never what was taken below it', () => {
    const data = new HeldData(100 * U);
    const run = data.open('run', 'one', () => 0);
    run.take(10 * U);
    for (const other of ['first', 'second']) {
      const filling = data.open(other, 'two', () => 100 * U);
      expect(codeOf(() => run.take(20 * U))).toBeNull();
      expect(codeOf(() => run.take(30 * U))).toBeNull();
      expect(codeOf(() => run.take(U))).toBe(FULL);
      filling.release();
      run.giveBack(run.collected - 50 * U);
      expect(held(data)).toBe(50 * U);
    }
  });

  it('counts a result its run did not keep in neither what is held nor its share', () => {
    const data = new HeldData(100 * U);
    const run = data.open('run', 'one', () => 100 * U);
    run.take(80 * U);
    run.giveBack(80 * U);
    expect(codeOf(() => run.take(100 * U))).toBeNull();
    expect(held(data)).toBe(200 * U);
  });

  it('gives a tree of called runs one even share: theirs count in it until they end, and make no more parts of it', () => {
    const data = new HeldData(100 * U);
    data.open('other', 'two', () => 100 * U);
    const caller = data.open('caller', 'one', () => 0);
    caller.take(20 * U);
    const called = data.open('called', 'one', () => 0, { root: 'caller', again: false });
    const calledByIt = data.open('called-by-it', 'one', () => 0, { root: 'caller', again: false });
    called.take(15 * U);
    expect(codeOf(() => calledByIt.take(16 * U))).toBe(FULL);
    calledByIt.take(15 * U);
    expect(codeOf(() => caller.take(U))).toBe(FULL);
    called.release();
    expect(codeOf(() => caller.take(15 * U))).toBeNull();
    expect(codeOf(() => caller.take(U))).toBe(FULL);
  });

  it('never holds a run to a share of less than 64 KiB, however many are unfinished', () => {
    const data = new HeldData(1_000_000);
    const [run, other] = Array.from({ length: 100 }, (_, i) => data.open(`run-${i}`, 'one', () => 10_000));
    expect(codeOf(() => run!.take(40_000))).toBeNull();
    expect(codeOf(() => run!.take(40_000))).toBe(FULL);
    expect(codeOf(() => other!.take(64 * 1024))).toBeNull();
    expect(codeOf(() => other!.take(1))).toBe(FULL);
  });

  it('counts what a called run an earlier process began takes, and never refuses it nor counts it in its tree’s share', () => {
    const data = new HeldData(100 * U);
    const caller = data.open('caller', 'one', () => 100 * U);
    const called = data.open('called', 'one', () => 0, { root: 'caller', again: true });
    expect(codeOf(() => called.take(150 * U))).toBeNull();
    expect(held(data)).toBe(250 * U);
    expect(codeOf(() => caller.take(100 * U))).toBeNull();
    expect(codeOf(() => caller.take(1))).toBe(FULL);
  });

  it('refuses a decision’s data as it would a result, but never a small one, which lets a full run end', () => {
    const data = new HeldData(100_000);
    const run = data.open('full', 'one', () => 100_000);
    run.take(100_000);
    expect(codeOf(() => run.expect(16 * 1024))).toBeNull();
    expect(codeOf(() => run.expect(16 * 1024 + 1))).toBe(FULL);
  });

  it('counts a decision once: as it is sent, for one sent here, and not at all when it could not be sent', () => {
    const data = new HeldData(100_000);
    const run = data.open('run', 'one', () => 100_000);
    run.expect(60_000);
    expect(held(data)).toBe(160_000);
    expect(codeOf(() => run.expect(60_000))).toBe(FULL);
    // A small one that came first, then the one sent, then one an earlier start had sent.
    run.receive(10);
    run.receive(60_000);
    expect(held(data)).toBe(160_010);
    run.receive(30_000);
    expect(held(data)).toBe(190_010);
    expect(run.over).toBe(60_000);

    const notSent = run.expect(20_000);
    notSent();
    expect(held(data)).toBe(190_010);
    expect(run.over).toBe(60_000);
  });

  it('never lets what the runs take past twice the maximum, called runs starting and ending among them, whatever they return', () => {
    const data = new HeldData(1_000 * U);
    const callers = data.admit(Array.from({ length: 10 }, (_, i) => start(`run-${i}`, 50 * U)));
    const runs = [...callers];
    let seed = 7;
    const next = (below: number): number => (seed = (seed * 48_271) % 2_147_483_647) % below;
    let most = 0;
    let refused = 0;
    for (let i = 0; i < 20_000; i++) {
      const run = runs[next(runs.length)]!;
      const act = next(10);
      if (act === 0)
        runs.push(data.open(`called-${i}`, 'one', () => 0, { root: run.share.id, again: false }));
      else if (act === 1 && run.share !== run) {
        run.release();
        runs.splice(runs.indexOf(run), 1);
      } else if (codeOf(() => run.take(next(97) * U)) !== null) refused++;
      expect(held(data)).toBe(runs.reduce((sum, { size }) => sum + size, 0));
      most = Math.max(most, held(data));
    }
    expect(refused).toBeGreaterThan(1_000);
    expect(most).toBeGreaterThan(1_500 * U);
    expect(most).toBeLessThanOrEqual(2_000 * U);
  });
});

describe('what a run holds', () => {
  it('counts a value by its bytes, 64 for each list and object, and 24 for each key', () => {
    expect(heldBytes('ä')).toBe(4);
    expect(heldBytes([1, 2])).toBe(5 + 64);
    expect(heldBytes([{ a: 1 }, {}])).toBe(12 + 3 * 64 + 24);
    expect(heldBytes(undefined)).toBe(0);
    expect(heldBytes('x'.repeat(10), 11)).toBeNull();
    expect(heldBytes('x'.repeat(10), 12)).toBe(12);
  });

  it('counts the stored text of a start beside what it holds, and a webhook’s body twice but for what its two copies share', () => {
    const of = (initialScope: Record<string, unknown>, stored: boolean): number =>
      startHeldBytes({ plan: [], initialScope }, stored) - startHeldBytes({ plan: [] }, stored);
    const body = { rows: [[1], [2]] };
    const bytes = JSON.stringify(body).length;
    expect(of({ trigger: { of: body } }, false)).toBe(bytes + 7 + 5 * 64 + 2 * 24);
    expect(of({ trigger: { of: body } }, true)).toBe(2 * (bytes + 7) + 5 * 64 + 2 * 24);
    expect(of({ trigger: coerceWebhookBody(body) }, true)).toBe(4 * bytes + 4 * 64 + 2 * 24);
  });
});
