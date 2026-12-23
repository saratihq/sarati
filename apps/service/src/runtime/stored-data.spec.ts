import { coerceWebhookBody } from '../triggers/triggers.service';
import {
  costMaximum,
  dataRefusal,
  isDataRefusal,
  MAX_DATA_DEPTH,
  RunDataTotal,
  StoredStartCost,
  triggerRefusal,
} from './stored-data';

const LIMIT = 2_097_152;
const nested = (levels: number, inner: unknown[] = []): unknown => {
  let value: unknown = inner;
  for (let level = 1; level < levels; level++) value = [value];
  return value;
};
const codeOf = (value: unknown, maxBytes = LIMIT): unknown =>
  dataRefusal(value, maxBytes, 400)?.details?.code ?? null;
const rows = (count: number, row: () => unknown): unknown[] => Array.from({ length: count }, row);

describe('dataRefusal', () => {
  it('refuses data nested past 200 levels whatever the byte limit, and allows exactly 200', () => {
    for (const maxBytes of [0, LIMIT, 100 * LIMIT]) {
      expect(codeOf(nested(MAX_DATA_DEPTH), maxBytes)).toBeNull();
      expect(codeOf(nested(MAX_DATA_DEPTH, [1, 'text', null]), maxBytes)).toBeNull();
      expect(codeOf(nested(MAX_DATA_DEPTH + 1), maxBytes)).toBe('data_too_deep');
    }
    expect(codeOf(JSON.parse(`${'{"a":'.repeat(201)}1${'}'.repeat(201)}`))).toBe('data_too_deep');
    expect(codeOf(nested(1_000_000))).toBe('data_too_deep');
    const loop: unknown[] = [];
    loop.push(loop);
    expect(codeOf(loop, 0)).toBe('data_too_deep');
  });

  it('allows ordinary data up to its byte limit: rows, map points, rows with dates or empty fields', () => {
    const row = () => ({ id: 1, name: 'Ada Lovelace', city: 'London', total: 12.5, paid: true });
    expect(codeOf(rows(40_000, row))).toBeNull();
    const points = rows(200_000, () => [13.40495, 52.52001]);
    expect(codeOf({ features: [{ geometry: { coordinates: [points] } }] })).toBeNull();
    const at = new Date(0);
    expect(codeOf(rows(50_000, () => ({ a: at, b: at, c: at, d: at, e: at })))).toBeNull();
    const none = undefined;
    expect(codeOf(rows(50_000, () => ({ a: none, b: none, c: none, d: none, e: none })))).toBeNull();
  });

  it('refuses many small pieces, counting each by its depth and each list or object by 16 more, unless the byte limit is 0', () => {
    const many = rows(500_000, () => ({}));
    expect(codeOf(many)).toBe('data_too_many_pieces');
    expect(codeOf(nested(198, new Array(41_000).fill(1)))).toBe('data_too_many_pieces');
    expect(codeOf(nested(198, new Array(40_000).fill(1)))).toBeNull();
    expect(codeOf(many, 0)).toBeNull();
    expect(codeOf(many, 8 * LIMIT)).toBeNull();
    expect([costMaximum(LIMIT), costMaximum(5_000_000), costMaximum(0)]).toEqual([
      8_000_000,
      10_000_000,
      Infinity,
    ]);
  });

  it('counts the path of every value superjson marks one by one', () => {
    const under = (value: unknown, count: number): unknown => ({
      ['k'.repeat(100_000)]: new Array(count).fill(value),
    });
    const markedValues: unknown[] = [
      undefined,
      NaN,
      Infinity,
      -Infinity,
      -0,
      10n,
      new Date(0),
      /x/,
      new Map(),
      new Set(),
      new URL('https://example.com'),
      new Error('no'),
      Buffer.from('ab'),
      new Float64Array(1),
    ];
    for (const value of markedValues) {
      expect([value, codeOf(under(value, 390))]).toEqual([value, null]);
      expect([value, codeOf(under(value, 400))]).toEqual([value, 'data_too_many_pieces']);
    }
    for (const value of [0, 1, 'text', null, true, {}, []]) {
      expect([value, codeOf(under(value, 4_000))]).toEqual([value, null]);
    }
    expect(codeOf(JSON.parse(`{"${'k'.repeat(100_000)}":[${'1e999,'.repeat(3_999)}1e999]}`))).toBe(
      'data_too_many_pieces',
    );
    const fields = Object.fromEntries(
      rows(400, () => 0).map((_, i) => [`${'k'.repeat(200_000)}${i}`, undefined]),
    );
    expect(codeOf(fields)).toBe('data_too_many_pieces');
  });

  it('says what is wrong in one sentence, with a code no retry can change', () => {
    const deep = dataRefusal(nested(201), LIMIT, 422)!;
    expect(deep).toMatchObject({
      status: 422,
      message: 'This data is nested too deeply: more than 200 levels.',
    });
    const many = dataRefusal(new Array(9_000_000).fill(1), LIMIT, 400)!;
    expect(many).toMatchObject({
      status: 400,
      message: 'This data has too many small pieces to store: split it into smaller parts.',
    });
    expect([deep, many, new Error('no'), null].map(isDataRefusal)).toEqual([true, true, false, false]);
  });
});

describe('triggerRefusal', () => {
  const refused = (trigger: unknown): unknown => triggerRefusal(trigger, LIMIT)?.details?.code ?? null;

  it("counts a webhook's body once, though its trigger holds it as `body` and spread", () => {
    const points = rows(170_000, () => [1, 2]);
    const body = { features: [{ geometry: { coordinates: [points] } }] };
    expect(refused(coerceWebhookBody(body))).toBeNull();
    // As two copies, which a caller that sends both holds, it is over.
    expect(refused({ ...structuredClone(body), body })).toBe('data_too_many_pieces');
    expect(refused(coerceWebhookBody({ a: nested(MAX_DATA_DEPTH - 1) }))).toBeNull();
    expect(refused(coerceWebhookBody({ a: nested(MAX_DATA_DEPTH) }))).toBe('data_too_deep');
    expect(refused(coerceWebhookBody(nested(MAX_DATA_DEPTH)))).toBeNull();
    expect(refused(coerceWebhookBody({ body: { body: 1 }, other: 2 }))).toBeNull();
    for (const plain of [undefined, null, 'text', { body: null, a: 1 }, { body: 'text' }]) {
      expect(refused(plain)).toBeNull();
    }
  });

  it("counts a webhook's marked values in both places, since superjson writes a path for each", () => {
    const list = (count: number) => ({ ['k'.repeat(100_000)]: new Array(count).fill(-0) as number[] });
    expect(refused(list(390))).toBeNull();
    expect(refused(coerceWebhookBody(list(190)))).toBeNull();
    expect(refused(coerceWebhookBody(list(210)))).toBe('data_too_many_pieces');
  });
});

describe('RunDataTotal', () => {
  const inLoops = (loops: number): string =>
    `${Array.from({ length: loops }, (_, i) => `loop${i}#0/`).join('')}step`;
  // How often a run may hold `output` at `stepKey`, and the refusal of the next one.
  const fill = (stepKey: string, output: unknown, maxBytes?: number) => {
    const total = new RunDataTotal(maxBytes ?? 4_194_304, undefined);
    for (let held = 0; held < 100_000; held++) {
      try {
        total.hold(stepKey, output);
      } catch (refusal) {
        return { held, refusal };
      }
    }
    return { held: Infinity, refusal: null };
  };

  it('counts a marked value by its whole path, through every loop around its step', () => {
    const marked = new Array(10_000).fill(-0);
    const most = [0, 1, 3, 5, 10].map((loops) => fill(inLoops(loops), marked).held);
    expect(most).toEqual([...most].sort((a, b) => b - a));
    expect(new Set(most).size).toBe(most.length);
    [1, 3, 5, 10].forEach((loops, i) => {
      const spelled = inLoops(loops).length * (2 * loops + 2);
      expect(most[i + 1]! * marked.length * spelled).toBeLessThan(10 * 4 * costMaximum(4_194_304));
    });
  });

  it('counts ordinary rows in five nested loops as it does outside of one', () => {
    const page = rows(1_000, () => ({ id: 1, name: 'Ada', tags: ['a', 'b'], paid: true, note: null }));
    const outside = fill('step', page);
    expect(outside.held).toBeGreaterThan(100);
    expect(fill(inLoops(5), page).held).toBe(outside.held);
  });

  it.each([
    [4_194_304, '64 MB', 67],
    [1_048_576, '32 MB', 33],
    [65_536, '32 MB', 33],
  ])('holds 16 times what one step may return (%i bytes), and 32 MB at the least', (maxBytes, size, held) => {
    const full = fill('step', 'x'.repeat(1_000_000), maxBytes);
    expect(full.held).toBe(held);
    expect(full.refusal).toMatchObject({
      message: `This run holds more data than one run can keep (${size}): this step's result and the ones before it. Return less from each step, or split the work over several runs.`,
      status: 422,
      details: { code: 'run_data_too_large' },
    });
  });

  it("counts a text as it is printed, a webhook's body twice, and each step's key", () => {
    expect(fill('step', '\u0001'.repeat(1_000_000)).held).toBe(11);
    expect(fill('k'.repeat(1_000_000), null).held).toBe(67);
    const total = new RunDataTotal(4_194_304, {
      trigger: coerceWebhookBody({ text: 'x'.repeat(33_000_000) }),
    });
    total.hold('step', 'x'.repeat(1_000_000));
    expect(() => total.hold('step', 'x'.repeat(200_000))).toThrow('This run holds more data');
  });

  it('gives a refused result back, so a smaller one still fits', () => {
    const total = new RunDataTotal(4_194_304, undefined);
    for (let i = 0; i < 67; i++) total.hold('step', 'x'.repeat(1_000_000));
    expect(() => total.hold('step', 'x'.repeat(1_000_000))).toThrow('This run holds more data');
    expect(total.hold('step', { error: { message: 'too much' } })).toEqual({
      error: { message: 'too much' },
    });
  });

  it('sets no maximum where a step has none', () => {
    const total = new RunDataTotal(0, undefined);
    for (let i = 0; i < 200; i++) total.hold('step', 'x'.repeat(1_000_000));
  });
});

describe('StoredStartCost', () => {
  const STEP_MAX = 4_194_304;
  const MAX = 2 * 4 * costMaximum(STEP_MAX);
  // The text of lists nested `levels` deep, `times` over.
  const nests = (levels: number, times: number): string =>
    `[${Array.from({ length: times }, () => '['.repeat(levels) + ']'.repeat(levels)).join()}]`;
  const costOf = (levels: number): number => (levels * (levels + 1)) / 2 + 49 * levels;
  const exceeds = (text: string, part = text.length, stepMax = STEP_MAX): boolean => {
    const start = new StoredStartCost(stepMax);
    for (let from = 0; from < text.length; from += part) {
      if (start.exceedsWith(text.slice(from, from + part))) return true;
    }
    return false;
  };

  it('counts every list and object by its depth and 48 more, up to twice what one run may cost', () => {
    const fits = Math.floor((MAX - 49) / costOf(1_000));
    expect(exceeds(nests(1_000, fits))).toBe(false);
    expect(exceeds(nests(1_000, fits + 1))).toBe(true);
    expect(
      exceeds(
        nests(1_000, fits + 1)
          .replaceAll('[', '{')
          .replaceAll(']', '}'),
      ),
    ).toBe(true);
  });

  it('counts no bracket inside a text, wherever the text is cut into parts', () => {
    const quoted = JSON.stringify([`"${'[{'.repeat(700_000)}\\`, '\\"[', { '[': 'x' }]);
    for (const part of [quoted.length, 999, 2]) expect(exceeds(quoted, part)).toBe(false);
    const fits = Math.floor((MAX - 49) / costOf(1_000));
    expect(exceeds(nests(1_000, fits + 1), 777)).toBe(true);
  });

  it('knows from the size alone which text can never be over, and has no maximum where a step has none', () => {
    const start = new StoredStartCost(STEP_MAX);
    const levels = Math.floor(Math.sqrt(2 * MAX));
    expect(start.couldExceed(20_000)).toBe(false);
    expect(start.couldExceed(2 * levels)).toBe(true);
    expect(new StoredStartCost(0).couldExceed(1e12)).toBe(false);
  });
});
