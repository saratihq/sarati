import { SequencedDurableStep } from '../dbos/sequenced-durable-step';
import { SimExecution, SimWorkflow, VirtualClock, simOps } from '../dbos/sim-dbos.testkit';
import { PassThroughDurableStep, type DurableStep } from '../providers/durable-step';
import { substrate } from '../providers/durable-step.testkit';
import { OutputCappedDurableStep } from './output-capped-durable-step';
import { MeteredDurableStep } from './run-meter';
import { jsonBytesExceed, stepOutputTooLarge } from './step-output-cap';

const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));
const KIB_64 = 65_536;
const clock = new VirtualClock();

// One execution of a one-op run on `wf`, its op returning `value`, under the cap `max` (0: none): what it settled with.
async function execute(
  wf: SimWorkflow,
  value: unknown,
  max: number,
): Promise<{ value?: unknown; error?: unknown }> {
  const sequenced = new SequencedDurableStep(simOps(new SimExecution(wf, () => 5), clock));
  const durable: DurableStep = max > 0 ? new OutputCappedDurableStep(sequenced, max) : sequenced;
  let settled: { value?: unknown; error?: unknown } | undefined;
  void durable
    .root(() => durable.run('big', () => Promise.resolve(value)))
    .then(
      (ran) => (settled = { value: ran }),
      (error: unknown) => (settled = { error }),
    );
  await clock.drive(() => settled !== undefined);
  return settled!;
}

describe('jsonBytesExceed', () => {
  it('counts a value as the JSON it is stored as: strings by UTF-8 bytes, nested objects and arrays, a byte array as its array of numbers', () => {
    const values: unknown[] = [
      'héllo ✓ 😀',
      'quote " and \\ backslash\n',
      { a: [1, 'b', { c: null, d: false }], e: true, f: 'ü', skipped: undefined, fn: () => 1 },
      [undefined, () => 1, Symbol('s'), -0, 1.5e21, Number.NaN],
      { at: new Date(0), nested: { deeper: { deepest: ['x', 'y'] } } },
    ];
    for (const value of values) {
      const size = bytes(value);
      expect([value, jsonBytesExceed(value, size)]).toEqual([value, false]);
      expect([value, jsonBytesExceed(value, size - 1)]).toEqual([value, true]);
    }

    const buffer = Buffer.alloc(100, 255);
    expect(jsonBytesExceed(buffer, 402)).toBe(false);
    expect(jsonBytesExceed(buffer, 401)).toBe(true);
    expect(jsonBytesExceed({ file: new Uint8Array(100) }, 401)).toBe(true);
    expect(jsonBytesExceed(new Float64Array([1.5, 2]), bytes([1.5, 2]))).toBe(false);
    expect(jsonBytesExceed(new Float64Array([1.5, 2]), bytes([1.5, 2]) - 1)).toBe(true);
    expect(jsonBytesExceed(undefined, 0)).toBe(false);
  });

  it('a value exactly at the limit passes and one byte over is refused', () => {
    const value = { items: ['a', 'b'], total: 2 };
    const size = bytes(value);

    expect(jsonBytesExceed(value, size)).toBe(false);
    expect(jsonBytesExceed({ ...value, total: 20 }, size)).toBe(true);
    expect(jsonBytesExceed('x'.repeat(98), 100)).toBe(false);
    expect(jsonBytesExceed('x'.repeat(99), 100)).toBe(true);
  });

  it('judges a string longer than the limit by its length alone, and stops walking once past the limit', () => {
    const long = 'é'.repeat(1_000);
    const later = jest.fn(() => 'later');
    const value = { first: long };
    Object.defineProperty(value, 'second', { enumerable: true, get: later });
    const byteLength = jest.spyOn(Buffer, 'byteLength');
    try {
      expect(jsonBytesExceed(value, 100)).toBe(true);
      expect(byteLength.mock.calls.filter(([text]) => typeof text === 'string' && text.length > 100)).toEqual(
        [],
      );
      expect(later).not.toHaveBeenCalled();
    } finally {
      byteLength.mockRestore();
    }
  });

  it('walks a Map or Set as the array of entries it is stored as, reading only the entries before the limit, and judges a key longer than the limit by its length', () => {
    let read = 0;
    const counted = function* (n: number): Generator<[string, number]> {
      for (let i = 0; i < n; i++, read++) yield [`k${i}`, i];
    };
    class CountingMap extends Map<string, number> {
      override [Symbol.iterator](): MapIterator<[string, number]> {
        return counted(this.size);
      }
    }
    const map = new CountingMap(Array.from({ length: 10_000 }, (_, i): [string, number] => [`k${i}`, i]));
    const set = new Set(['a', 'b']);

    expect(jsonBytesExceed(map, 100)).toBe(true);
    expect(read).toBeLessThan(20);
    expect(jsonBytesExceed(new Map([['a', 1]]), bytes([['a', 1]]))).toBe(false);
    expect(jsonBytesExceed(new Map([['a', 1]]), bytes([['a', 1]]) - 1)).toBe(true);
    expect(jsonBytesExceed(set, bytes(['a', 'b']))).toBe(false);
    expect(jsonBytesExceed(set, bytes(['a', 'b']) - 1)).toBe(true);
    const byteLength = jest.spyOn(Buffer, 'byteLength');
    try {
      expect(jsonBytesExceed({ ['é'.repeat(1_000)]: 1 }, 100)).toBe(true);
      expect(byteLength.mock.calls.filter(([text]) => typeof text === 'string' && text.length > 100)).toEqual(
        [],
      );
    } finally {
      byteLength.mockRestore();
    }
  });
});

describe('OutputCappedDurableStep', () => {
  it('OutputCappedDurableStep refuses inside the step body: the substrate records the refusal, never the value', async () => {
    const recorded: Array<{ ok: boolean; value: unknown }> = [];
    const recording = substrate({
      run: async <T>(_name: string, fn: () => Promise<T>): Promise<T> => {
        try {
          const value = await fn();
          recorded.push({ ok: true, value });
          return value;
        } catch (err) {
          recorded.push({ ok: false, value: (err as Error).message });
          throw err;
        }
      },
    });
    const capped = new OutputCappedDurableStep(recording, 64);
    await expect(capped.run('big', () => Promise.resolve('x'.repeat(100)))).rejects.toMatchObject({
      details: { code: 'step_output_too_large' },
    });
    await expect(capped.run('small', () => Promise.resolve('ok'))).resolves.toBe('ok');
    expect(recorded).toEqual([
      { ok: false, value: stepOutputTooLarge(64).message },
      { ok: true, value: 'ok' },
    ]);

    const wf = new SimWorkflow('capped', clock);
    const live = await execute(wf, 'x'.repeat(KIB_64 + 1), KIB_64);
    expect(live.error).toMatchObject({ status: 422, details: { code: 'step_output_too_large' } });
    const [row] = [...wf.rows.values()].filter((op) => op.name === 'step|big');
    expect(row?.output).toBeUndefined();
    expect(row?.error?.message).toBe(stepOutputTooLarge(KIB_64).message);
  });

  it('a refusal replays as recorded whatever the limit is now', async () => {
    const wf = new SimWorkflow('replayed', clock);
    const value = 'x'.repeat(KIB_64 + 1);

    const live = await execute(wf, value, KIB_64);
    const replay = await execute(wf, value, 0);

    expect(replay).toEqual(live);
    expect(replay.error).toMatchObject({ message: stepOutputTooLarge(KIB_64).message });
    expect(wf.stats.reruns).toEqual([]);
  });

  it("the refusal keeps its message and code step_output_too_large through DBOS's error serialisation, and isFatal never claims it", async () => {
    const wf = new SimWorkflow('serialised', clock);
    await execute(wf, 'x'.repeat(200), 100);
    const replay = await execute(wf, 'x'.repeat(200), 100);
    const refusal = stepOutputTooLarge(100);
    expect(replay.error).toMatchObject({
      message: refusal.message,
      status: 422,
      details: { code: 'step_output_too_large' },
    });
    const deserialized = Object.assign(new Error(refusal.message), {
      name: 'DomainError',
      status: 422,
      details: refusal.details,
    });
    const sequenced = new SequencedDurableStep(simOps(new SimExecution(wf, () => 5), clock));
    const substrates: DurableStep[] = [
      new PassThroughDurableStep(),
      sequenced,
      new OutputCappedDurableStep(sequenced, 100),
      new MeteredDurableStep(
        new OutputCappedDurableStep(sequenced, 100),
        { charge: () => Promise.resolve(), resuming: () => Promise.resolve() },
        false,
      ),
    ];
    for (const durable of substrates) {
      for (const error of [refusal, replay.error, deserialized]) expect(durable.isFatal(error)).toBe(false);
    }
  });
});
