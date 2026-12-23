import { applyDiff, computeDiff, pathOf } from './diff';
import { deepEqual, type IRNode, type WorkflowIR } from './models';
import { threeWayMerge, type ConflictEntry, type MergeResult } from './merge';

/**
 * Constitution row 5: whatever one side changed is in the merged document or in the conflicts, never in neither.
 * The referee is the three-way rule itself, written without `diff.ts`, over documents whose keys and values are
 * the awkward ones: dots, brackets, `__proto__`, null beside missing, empty objects, lists.
 */

type Json = null | string | number | boolean | Json[] | { [key: string]: Json };
type Rec = { [key: string]: Json };
type Side = 'source' | 'target';

const ROUNDS = 6000;
const KEYS = [
  'a',
  'b',
  'a.b',
  'b.a',
  '',
  '["a"]',
  "['a']",
  "a'b",
  'a"b',
  'a\\',
  "\\'.",
  '__proto__',
  'constructor',
  'x y',
  ' a',
  'a ',
];

const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const isEmpty = (v: unknown): boolean => v === null || v === undefined;
const get = (record: Rec, key: string): Json | undefined =>
  Object.hasOwn(record, key) ? record[key] : undefined;
const set = (record: Rec, key: string, value: Json | undefined): void => {
  if (value === undefined) delete record[key];
  else Object.defineProperty(record, key, { value, writable: true, enumerable: true, configurable: true });
};
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** mulberry32 */
function dice(seed: number): (sides: number) => number {
  let state = seed;
  return (sides) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * sides);
  };
}

function randomValue(roll: (sides: number) => number, depth: number): Json {
  const plain: Json[] = [null, '', 'text', 0, 1, false, [], [null], [{ a: null }], [{}], {}];
  if (depth === 0 || roll(3) === 0) return copy(plain[roll(plain.length)]!);
  return randomRecord(roll, depth - 1);
}

function randomRecord(roll: (sides: number) => number, depth: number): Rec {
  const record: Rec = {};
  for (let i = roll(4); i > 0; i--) set(record, KEYS[roll(KEYS.length)]!, randomValue(roll, depth));
  return record;
}

/** `record` with up to three keys set, removed or replaced, at any depth. */
function edited(roll: (sides: number) => number, record: Rec): Rec {
  const result = copy(record);
  for (let i = roll(4); i > 0; i--) {
    let at = result;
    for (;;) {
      const inner = Object.keys(at).filter((key) => isRec(get(at, key)));
      if (inner.length === 0 || roll(3) === 0) break;
      at = get(at, inner[roll(inner.length)]!) as Rec;
    }
    const known = Object.keys(at);
    const key = known.length > 0 && roll(3) > 0 ? known[roll(known.length)]! : KEYS[roll(KEYS.length)]!;
    set(at, key, roll(3) === 0 ? undefined : randomValue(roll, 2));
  }
  return result;
}

const document = (parameters: Rec, metadata: Rec, extra: Rec): WorkflowIR => ({
  version: '1',
  name: 'w',
  description: '',
  nodes: [
    {
      id: 'step',
      name: 'Step',
      node_type: 'text.concat',
      type_version: 1,
      parameters,
      position: { x: 0, y: 0 },
      credentials: null,
      metadata,
    },
  ],
  edges: [],
  settings: { execution_order: 'v1', extra },
  metadata: {},
});

const places = (ir: WorkflowIR): Array<[string, Rec]> => [
  ['parameters', ir.nodes[0]!.parameters as Rec],
  ['metadata', ir.nodes[0]!.metadata as Rec],
  ['settings', ir.settings as unknown as Rec],
];

/** The three-way rule, key by key; `clashes` are the places it can't answer. */
function referee([base, source, target]: [Rec, Rec, Rec], at: string[], pick: Side, clashes: string[]): Rec {
  const merged: Rec = {};
  const same = (a: Json | undefined, b: Json | undefined): boolean =>
    (at.length === 1 && isEmpty(a) && isEmpty(b)) || deepEqual(a, b);
  for (const key of new Set([base, source, target].flatMap((r) => Object.keys(r)))) {
    const [b, s, t] = [get(base, key), get(source, key), get(target, key)];
    if (same(s, t)) set(merged, key, t);
    else if (same(b, s)) set(merged, key, t);
    else if (same(b, t)) set(merged, key, s);
    else if (isRec(b) && isRec(s) && isRec(t)) {
      set(merged, key, referee([b, s, t], [...at, key], pick, clashes));
    } else {
      clashes.push(pathOf([...at, key]));
      set(merged, key, pick === 'source' ? s : t);
    }
  }
  return merged;
}

function expected(
  sides: [WorkflowIR, WorkflowIR, WorkflowIR],
  pick: Side,
): { places: Rec[]; clashes: string[] } {
  const clashes: string[] = [];
  const [base, source, target] = sides.map(places) as [
    Array<[string, Rec]>,
    Array<[string, Rec]>,
    Array<[string, Rec]>,
  ];
  const merged = base.map(([name, record], i) =>
    referee([record, source[i]![1], target[i]![1]], [name], pick, clashes),
  );
  return { places: merged, clashes: clashes.sort() };
}

/** Every key and value in key order, so that two texts are one exactly when the values are. */
const textOf = (value: Json): string =>
  Array.isArray(value)
    ? `[${value.map(textOf).join()}]`
    : isRec(value)
      ? `{${Object.keys(value)
          .sort()
          .map((key) => `${JSON.stringify(key)}:${textOf(get(value, key)!)}`)
          .join()}}`
      : JSON.stringify(value);

/** A whole field without a value may be missing or null, so both read as missing here. */
const contentOf = (records: Rec[]): string[] =>
  records.map((record) => {
    const fields = Object.keys(record).filter((key) => !isEmpty(get(record, key)));
    return fields
      .sort()
      .reduce((text, key) => `${text}${JSON.stringify(key)}:${textOf(get(record, key)!)}\n`, '');
  });
const contentIn = (ir: WorkflowIR | null): string[] => contentOf(places(ir!).map(([, record]) => record));

function mergePicking(sides: [WorkflowIR, WorkflowIR, WorkflowIR], pick: Side): MergeResult {
  const { conflicts } = threeWayMerge(...sides);
  if (conflicts.length === 0) return threeWayMerge(...sides);
  return threeWayMerge(
    ...sides,
    conflicts.map((c) => ({ node_id: c.node_id, field_path: c.field_path, choice: pick })),
  );
}

describe('every change arrives or is asked about, over random documents', () => {
  const random = (seed: number): [WorkflowIR, WorkflowIR, WorkflowIR] => {
    const roll = dice(seed);
    const records = [randomRecord(roll, 3), randomRecord(roll, 1), randomRecord(roll, 1)] as const;
    const side = (): WorkflowIR => document(...(records.map((r) => edited(roll, r)) as [Rec, Rec, Rec]));
    return [document(...(records.map((r) => copy(r)) as [Rec, Rec, Rec])), side(), side()];
  };
  const eachRound = (check: (sides: [WorkflowIR, WorkflowIR, WorkflowIR]) => void): void => {
    for (let seed = 1; seed <= ROUNDS; seed++) {
      const sides = random(seed);
      const before = JSON.stringify(sides);
      try {
        check(sides);
      } catch (err) {
        throw new Error(`seed ${seed}: ${before}`, { cause: err });
      }
      expect(JSON.stringify(sides)).toBe(before);
    }
  };

  it('gives exactly the one side that changed, whichever it is', () => {
    eachRound(([base, changed]) => {
      const merges = [threeWayMerge(base, changed, base), threeWayMerge(base, base, changed)];
      for (const { conflicts, merged } of merges) {
        expect(conflicts).toEqual([]);
        expect(contentIn(merged)).toEqual(contentIn(changed));
        expect(computeDiff(changed, merged!).entries).toEqual([]);
      }
      expect(contentIn(applyDiff(base, computeDiff(base, changed)))).toEqual(contentIn(changed));
    });
  });

  it('merges what the three-way rule can answer and asks about exactly the rest', () => {
    let clean = 0;
    eachRound((sides) => {
      const { conflicts, merged } = threeWayMerge(...sides);
      const rule = expected(sides, 'target');
      expect(conflicts.map((c) => c.field_path).sort()).toEqual(rule.clashes);
      if (conflicts.length > 0) return;
      clean++;
      expect(contentIn(merged)).toEqual(contentOf(rule.places));
    });
    expect(clean).toBeGreaterThan(ROUNDS / 10);
    expect(ROUNDS - clean).toBeGreaterThan(ROUNDS / 10);
  });

  it.each(['source', 'target'] as const)(
    'leaves exactly the %s value at every place it was picked',
    (pick) => {
      eachRound((sides) => {
        const { conflicts, merged } = mergePicking(sides, pick);
        expect(conflicts).toEqual([]);
        expect(contentIn(merged)).toEqual(contentOf(expected(sides, pick).places));
      });
    },
  );

  // The client reads the same table back, in lib/keysOfPath.spec.ts.
  it.each<[string[], string]>([
    [['parameters', 'data', 'user', 'name'], 'parameters.data.user.name'],
    [['parameters', 'data', 'user.name', 'id'], "parameters.data['user.name'].id"],
    [['data', "it's v1.0"], String.raw`data['it\'s v1.0']`],
    [['data', 'say "hi".'], `data['say "hi".']`],
    [['data', 'a\\.b'], String.raw`data['a\\.b']`],
    [['data', '\\".'], String.raw`data['\\".']`],
    [['data', 'a.\nb'], String.raw`data['a.\nb']`],
    [['data', ' city '], "data[' city ']"],
    [['data', ''], "data['']"],
    [['data', 'x[0]'], "data['x[0]']"],
    [['data', "it's", 'a"b', 'x y', 'é-1'], `data.it's.a"b.x y.é-1`],
  ])('writes %j as %s', (keys, text) => {
    expect(pathOf(keys)).toBe(text);
  });

  it('writes no two places the same', () => {
    const roll = dice(7);
    const byText = new Map<string, string>();
    for (let i = 0; i < ROUNDS; i++) {
      const keys = Array.from({ length: 1 + roll(4) }, () => KEYS[roll(KEYS.length)]!);
      const known = byText.get(pathOf(keys));
      expect(known ?? JSON.stringify(keys)).toBe(JSON.stringify(keys));
      byText.set(pathOf(keys), JSON.stringify(keys));
    }
  });
});

describe('one field of a step, as people write it', () => {
  const withData = (data?: Json): WorkflowIR => document(data === undefined ? {} : { data }, {}, {});
  const dataOf = (ir: WorkflowIR | null): unknown => ir!.nodes[0]!.parameters.data;
  const only = (conflicts: ConflictEntry[]): ConflictEntry => {
    expect(conflicts).toHaveLength(1);
    return conflicts[0]!;
  };

  it.each<[string, Json, Json]>([
    ['a removed key stays removed', { status: 'open', owner: 'ana' }, { status: 'open' }],
    ['a null somebody wrote stays null', { status: 'open' }, { status: 'open', owner: null }],
    ['a removed null is a change', { status: 'open', owner: null }, { status: 'open' }],
    ['a key with a dot keeps its name', { 'user.name': 'ana' }, { 'user.name': 'maya' }],
    ['an added key with a dot keeps its name', {}, { 'ana@acme.com': true }],
    [
      'a key named like the way to another leaves the other alone',
      { user: { name: 'x' }, 'user.name': 'ana' },
      { user: { name: 'x' }, 'user.name': 'maya' },
    ],
    [
      'a key named like a way through a text is not dropped',
      { user: 'x', 'user.name': 'ana' },
      { user: 'x', 'user.name': 'maya' },
    ],
  ])('%s', (_name, before, after) => {
    const { merged } = threeWayMerge(withData(before), withData(after), withData(before));
    expect(dataOf(merged)).toStrictEqual(after);
  });

  it.each<[string, Json | undefined, Json]>([
    ['replaced', 'text', { x: 2 }],
    ['emptied', undefined, { x: 2 }],
    ['set to a list', [1], { x: 1, y: 1 }],
  ])(
    'a field %s on one side and changed inside on the other is one conflict, on the field',
    (_name, whole, inside) => {
      const base = withData({ x: 1 });
      const [source, target] = [withData(whole), withData(inside)];
      const conflict = only(threeWayMerge(base, source, target).conflicts);
      expect(conflict).toMatchObject({ kind: 'field', field_path: 'parameters.data', target_value: inside });
      expect(conflict.source_value).toStrictEqual(whole);
      expect(conflict.ancestor_value).toStrictEqual({ x: 1 });
      const other = only(threeWayMerge(base, target, source).conflicts);
      expect(other).toMatchObject({ field_path: 'parameters.data', source_value: inside });

      for (const [choice, value] of [
        ['source', whole],
        ['target', inside],
      ] as const) {
        const { merged } = threeWayMerge(base, source, target, [
          { node_id: 'step', field_path: 'parameters.data', choice },
        ]);
        expect(dataOf(merged)).toStrictEqual(value);
      }
    },
  );

  const NO_ACCOUNT: Array<IRNode['credentials'] | undefined> = [null, {}, undefined];
  it.each(NO_ACCOUNT.flatMap((source) => NO_ACCOUNT.map((target) => [source, target])))(
    'an account removed on both sides goes without asking, stored as %j and %j',
    (source, target) => {
      const withAccount = (credentials?: IRNode['credentials']): WorkflowIR => {
        const ir = withData();
        ir.nodes[0]!.credentials = credentials;
        return ir;
      };
      const base = withAccount({ slack: { id: 'c1' } });
      const { conflicts, merged } = threeWayMerge(base, withAccount(source), withAccount(target));
      expect(conflicts).toEqual([]);
      expect(merged!.nodes[0]!.credentials).toBeNull();
    },
  );

  it.each<[string, (ir: WorkflowIR, value: unknown) => void, (ir: WorkflowIR) => unknown]>([
    ["a step's parameters", (ir, v) => (ir.nodes[0]!.parameters = v as Rec), (ir) => ir.nodes[0]!.parameters],
    ["a step's metadata", (ir, v) => (ir.nodes[0]!.metadata = v as Rec), (ir) => ir.nodes[0]!.metadata],
    ['the settings', (ir, v) => (ir.settings.extra = v as Rec), (ir) => ir.settings.extra],
  ])(
    '%s stored as a list take a change like empty ones, and stay as they are without one',
    (_name, put, read) => {
      const holding = (value: unknown): WorkflowIR => {
        const ir = withData();
        put(ir, value);
        return ir;
      };
      const base = holding(['x']);
      const changed = threeWayMerge(base, holding({ k: 1 }), holding(['x']));
      expect(changed.conflicts).toEqual([]);
      expect(read(changed.merged!)).toStrictEqual({ k: 1 });
      expect(read(threeWayMerge(base, holding(['x']), holding(['x'])).merged!)).toStrictEqual(['x']);

      const sides = [base, holding({ k: 1 }), holding({ k: 2 })] as const;
      const { node_id, field_path } = only(threeWayMerge(...sides).conflicts);
      const picked = threeWayMerge(...sides, [{ node_id, field_path, choice: 'source' }]);
      expect(read(picked.merged!)).toStrictEqual({ k: 1 });
    },
  );

  it.each<[string, Json, Json]>([
    ['one of them', 0, { x: 1 }],
    ['what stands beside every level', 0, 'replaced'],
    ['all of them', 2, { x: 1 }],
  ])(
    'many keys far inside cost no text for every level above them, where the other side changed %s',
    (_name, leaf, beside) => {
      const [keys, levels] = [500, 180];
      const nested = (leaves: Json, first: Json, next: Json): WorkflowIR => {
        let value: Rec = Object.fromEntries(Array.from({ length: keys }, (_, i) => [`k${i}`, leaves]));
        value.k0 = first;
        for (let level = 0; level < levels; level++) value = { in: value, next };
        return withData(value);
      };
      const sides = [nested(0, 0, { x: 1 }), nested(1, 1, { x: 1 }), nested(leaf, 2, beside)] as const;
      const texts = jest.spyOn(JSON, 'stringify');
      try {
        expect(threeWayMerge(...sides).conflicts).toHaveLength(leaf === 0 ? 1 : keys);
        expect(texts.mock.calls.length).toBeLessThan(10 * (keys + levels));
      } finally {
        texts.mockRestore();
      }
    },
  );

  it('a conflict in the settings lands the side that was picked', () => {
    const settings = (k: string): WorkflowIR => document({}, {}, { k });
    const sides = [settings('a'), settings('b'), settings('c')] as const;
    expect(only(threeWayMerge(...sides).conflicts).field_path).toBe('settings.extra.k');
    const { merged } = threeWayMerge(...sides, [
      { node_id: 'settings', field_path: 'settings.extra.k', choice: 'source' },
    ]);
    expect(merged!.settings.extra).toEqual({ k: 'b' });
  });

  it('refuses a change that has nowhere to go instead of dropping it', () => {
    const inside = computeDiff(withData({ x: { y: 1 } }), withData({ x: { y: 2 } }));
    for (const inTheWay of [{ x: 'text' }, 'text', ['x']]) {
      expect(() => applyDiff(withData(inTheWay), inside)).toThrow("A change can't be applied");
    }
    expect(() => applyDiff({ ...withData(), nodes: [] }, inside)).toThrow('Step · parameters.data.x.y');
  });
});
