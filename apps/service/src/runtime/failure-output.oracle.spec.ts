import { Logger } from '@nestjs/common';
import { compileForRun, whyNotAsPaths } from '../compiler/compile-for-run';
import { compileWorkflowIrDag, type ErrorOutputs, ToolInTheFlow } from '../compiler/compile-ir-dag';
import { validateForSave, type AuthoringFacts } from '../compose/author-validation';
import { drawingFor, drawn, sketch, soundDrawingFor } from './failure-output.drawings.testkit';
import {
  documentOf,
  seenIn,
  settingFor,
  TYPES,
  type Failing,
  type Setting,
} from './failure-output.engine.testkit';
import {
  type Drawing,
  type Fault,
  faultsOf,
  type Story,
  storyOf,
  type Wire,
} from './failure-output.oracle.testkit';
import { MAX_PLAN_BYTES, MAX_PLAN_STEPS, planRefusal } from './plan-size';

/**
 * The failure-output rule over drawings written by hand and generated ones: `failure-output.oracle.testkit.ts` says from the
 * drawing alone what must run, and the real compiler and engine are held to it.
 */

const SEEDS = 20_000;

const NOT_SHOWN = new Set(['if', 'switch', 'each', 'while']);

/** The oracle's steps that a run's history shows: routers and loops keep no row of their own. */
function shown(drawing: Drawing, story: Story): string[] {
  const kinds = new Map(drawing.steps.map((s) => [s.id, s.kind]));
  return [...story.ran]
    .filter((key) => !NOT_SHOWN.has(kinds.get(key.slice(key.lastIndexOf('/') + 1))!))
    .sort();
}

const toolsText = (tools: ReadonlyMap<string, string[]>): string =>
  [...tools]
    .filter(([, called]) => called.length > 0)
    .map(([agent, called]) => `${agent}: ${[...new Set(called)].sort().join(' ')}`)
    .sort()
    .join('; ');

/** Null when the engine did what the oracle says; else both, on the drawing. */
async function disagreement(
  drawing: Drawing,
  setting: Setting,
  errorOutputs?: ErrorOutputs,
): Promise<string | null> {
  const story = storyOf(drawing, setting);
  const tell = (seen: string): string =>
    `${sketch(drawing)}\n    oracle: ${story.ended}, ran ${shown(drawing, story).join(' ')}\n    engine: ${seen}`;
  let seen;
  try {
    seen = await seenIn(drawing, setting, errorOutputs);
  } catch (err) {
    return tell(`refused: ${String(err)}`);
  }
  const text = `${seen.ended}, ran ${seen.ran.join(' ')}; tools ${toolsText(seen.tools)}; ${seen.error ?? ''}`;
  if (seen.ended !== story.ended || new Set(seen.ran).size !== seen.ran.length) return tell(text);
  const may = shown(drawing, story);
  if (story.ended === 'failed') return seen.ran.every((key) => may.includes(key)) ? null : tell(text);
  const failedAgents = new Set([...story.tools.keys()].filter((key) => agentFails(setting, key)));
  const agrees =
    [...seen.ran].sort().join() === may.join() &&
    toolsText(seen.tools) === toolsText(new Map([...story.tools].filter(([key]) => !failedAgents.has(key))));
  return agrees ? null : tell(text);
}

function agentFails(setting: Setting, key: string): boolean {
  const at = key.lastIndexOf('/') + 1;
  return setting.fails(key.slice(at), key.slice(0, at));
}

/** The three shortest disagreements over `drawings`, or an empty text. */
async function brokenOver(
  drawings: Iterable<[number, Drawing]>,
  failing: Failing,
  errorOutputs?: ErrorOutputs,
): Promise<string> {
  const broken: string[] = [];
  for (const [seed, drawing] of drawings) {
    const found = await disagreement(drawing, settingFor(seed, drawing, failing), errorOutputs);
    if (found) broken.push(`seed ${seed}: ${found}`);
  }
  if (broken.length === 0) return '';
  const shortest = broken.sort((a, b) => a.length - b.length).slice(0, 3);
  return `${broken.length} of the drawings differ, among them\n${shortest.join('\n')}`;
}

function* generated(seeds = SEEDS): Iterable<[number, Drawing]> {
  for (let seed = 0; seed < seeds; seed++) {
    yield [seed, soundDrawingFor(seed)];
    const other = drawingFor(seed, seed % 2 === 1);
    if (faultsOf(other).length === 0) yield [seed, other];
  }
}

/** A run written out by hand: the steps that fail, then every step that runs, and each skipped one with what it was skipped for. */
type Example = [says: string, shape: string, fails: string, ran: string, skipped: string];

const EXAMPLES: Example[] = [
  ['a handler that leads back into the flow', 'T>a; a>b; a!h; h>b', 'a', 'a b h', ''],
  ['a handler that leads nowhere', 'T>a; T>b; a>c; b>c; a!h', 'a', 'a b h', 'c:a'],
  ['the same, leading back', 'T>a; T>b; a>c; b>c; a!h; h>c', 'a', 'a b c h', ''],
  ['one handler shared by two steps, one of which never ran', 'T>a; a>b; a!h; b!h', 'a', 'a h', 'b:a'],
  ['one handler shared by two steps, the later one failing', 'T>a; a>b; a!h; b!h', 'b', 'a b h', ''],
  ['two failures, one of them led back', 'T>a; T>b; a>c; b>c; a!h; h>c; b!k', 'a b', 'a b h k', 'c:b'],
  [
    'a step wired to an error output runs, whatever else failed',
    'T>a; T>b; a>h; b!h; a!k',
    'a b',
    'a b h k',
    '',
  ],
  ['a skipped step passes the failure on', 'T>a; T>d; a>b; b>c; d>c; a!h', 'a', 'a d h', 'b:a c:a'],
  ['a handler that fails, with a handler of its own', 'T>a; a>b; a!h; h!k; k>b', 'a h', 'a b h k', ''],
  ['a step wired from the trigger and from an error output', 'T>a; T>h; a!h', '', 'a', 'h:'],
  ['the same, a step further on', 'T>a; T>k; a!h; h>k', '', 'a', 'h: k:'],
  ['a step wired from the trigger and from behind an If', 'T>i:I; i>1>b; T>b', '', 'i b', ''],
  ['the same, a step further on', 'T>i:I; i>1>a; a>b; T>b; b>c', '', 'i b c', 'a:'],
  ['a step wired from the trigger and from one that failed', 'T>a; a>b; T>b; a!h', 'a', 'a h', 'b:a'],
  ['a step wired from the trigger, with the failure led back', 'T>a; a>b; T>b; a!h; h>b', 'a', 'a b h', ''],
  [
    'a step a loop leads to itself and through an If',
    'T>L:L; L*i:I; i>1>x; L*x; x>y',
    '',
    'L L#0/i L#0/x L#0/y L#1/i L#1/x L#1/y',
    '',
  ],
  ['a step an error output leads to itself and through an If', 'T>a; a!i:I; i>1>x; a!x', 'a', 'a i x', ''],
  [
    'the other rounds of a loop, and the steps after it',
    'T>L:L; L*x; x>y; x!h; L>1>m',
    'L#0/x',
    'L L#0/x L#0/h L#1/x L#1/y m',
    'L#0/y:x L#1/h:',
  ],
  [
    'a failure led back inside a round',
    'T>L:L; L*x; x>y; x!h; h>y; L>1>m',
    'L#1/x',
    'L L#0/x L#0/y L#1/x L#1/h L#1/y m',
    'L#0/h:',
  ],
  ['a failure before a loop', 'T>a; a>L:L; L*x; L>1>m; a!h; h>m', 'a', 'a h m', 'L:a'],
  [
    'a While goes on to its next round',
    'T>W:W; W*x; x>y; x!h',
    'W#0/x',
    'W W#0/x W#0/h W#1/x W#1/y',
    'W#0/y:x W#1/h:',
  ],
  [
    'a loop inside a loop',
    'T>L:L; L*M:L; M*x; x!h; M>1>z',
    'L#0/M#1/x',
    'L L#0/M L#0/M#0/x L#0/M#1/x L#0/M#1/h L#0/z L#1/M L#1/M#0/x L#1/M#1/x L#1/z',
    'L#0/M#0/h: L#1/M#0/h: L#1/M#1/h:',
  ],
  ['a tool that fails goes back to its agent', 'T>g:G; g~s; g>b; g!h', 's', 'g b', 'h:'],
  ['an agent that fails', 'T>g:G; g~s; g>b; g!h; h>b', 'g', 'g b h', ''],
  ['an agent and its handler share a tool', 'T>g:G; g~s; g!h:G; h~s; h>b; g>b', 'g', 'g b h', ''],
  ['an If went another way: nothing failed', 'T>i:I; i>a; i>1>b; a>c; b>c', '', 'i a c', 'b:'],
  ['a failure on the way the If took', 'T>i:I; i>a; i>1>b; a>c; b>c; a!h', 'a', 'i a h', 'b: c:a'],
];

function exampleSetting(drawing: Drawing, fails: string): Setting {
  const failing = new Set(fails.split(' ').filter(Boolean));
  return {
    fails: (step, place) => failing.has(`${place}${step}`),
    continues: () => false,
    port: () => 0,
    picks: () => 0,
    rounds: () => 2,
    size: () => 2,
  };
}

/** Drawings that may not be saved, by what is wrong with them. */
const REFUSED: [says: string, shape: string, why: string][] = [
  ['a handler leading back to the step that failed', 'T>a; a!h; h>a', 'circle'],
  ['from inside a loop to a step outside it', 'T>L:L; L*x; x!h; L>1>h', 'loop edge'],
  ['one handler shared by a step in a loop and one outside', 'T>a; a>L:L; L*x; x!h; a!h', 'loop edge'],
  ['from outside into a loop', 'T>a; a>L:L; L*x; a!x', 'loop edge'],
  ['a tool shared by an agent in a loop and one outside', 'T>L:L; L*g:G; g~s; L>1>h:G; h~s', 'loop edge'],
  ['an error output an If does not have', 'T>i:I; i!h', 'no error output'],
  ['an error output a loop does not have', 'T>L:L; L*x; L!h', 'no error output'],
  ['an error wire out of a tool', 'T>g:G; g~s; s!h', 'tool'],
  ['an error wire into a tool', 'T>a; a!s; T>g:G; g~s', 'tool'],
  ['a tool wired into its own agent', 'T>g:G; g~s; s>g', 'tool'],
  ['a tool the flow to its agent begins with', 's:x>g:G; g~s; g~t:x; g!h', 'tool'],
  ['a tool the round to its agent begins with', 'T>L:L; L*s; s>g:G; g~s; g~t; g!h', 'tool'],
];

const FACTS: AuthoringFacts = {
  controlTypes: new Set(Object.values(TYPES).filter((type) => type.startsWith('orchestr:'))),
  authOf: () => 'none',
  isTriggerType: () => false,
  offersTrigger: () => true,
  variables: new Set(),
  oneClick: false,
};

/** What saving refuses whatever a drawing's error outputs do: a second trigger, and what may not be a tool. */
const OF_NO_CONCERN = /^(multiple_triggers|self_edge|tool_edge_ineligible_target)$/;

/** What saving says of this drawing. */
function saved(drawing: Drawing): { refused: string[]; warned: string[] } {
  const document = { ...documentOf(drawing, settingFor(0, drawing, 'nothing')) };
  const { errors, warnings } = validateForSave(document, FACTS);
  const tell = (told: typeof errors): string[] => told.map(({ code, message }) => `${code}: ${message}`);
  return { refused: tell(errors.filter(({ code }) => !OF_NO_CONCERN.test(code))), warned: tell(warnings) };
}

beforeAll(() => Logger.overrideLogger(false));

describe('failure output: what the rule says', () => {
  it.each(EXAMPLES)('%s: %s', (_says, shape, fails, ran, skipped) => {
    const drawing = drawn(shape);
    const story = storyOf(drawing, exampleSetting(drawing, fails));
    expect(faultsOf(drawing)).toEqual([]);
    expect(story.ended).toBe('completed');
    expect([...story.ran].sort()).toEqual(ran.split(' ').sort());
    const reasons = [...story.skipped].map(([key, failed]) => `${key}:${failed.join('+')}`);
    expect(reasons.sort()).toEqual(skipped.split(' ').filter(Boolean).sort());
  });

  it.each(REFUSED)('refuses %s: %s', (_says, shape, why) => {
    expect([...new Set(faultsOf(drawn(shape)).map((fault) => fault.why))]).toEqual([why]);
  });

  it('finds nothing wrong with drawings made without a fault', () => {
    for (let seed = 0; seed < SEEDS; seed++) expect(faultsOf(soundDrawingFor(seed))).toHaveLength(0);
  });
});

const hasHandler = (drawing: Drawing): boolean => drawing.wires.some((w) => w.output === 'error');

describe('failure output: what the engine does', () => {
  it.each(['nothing', 'handled', 'anything'] as const)(
    'runs every generated drawing as the rule says when %s fails',
    async (failing) => {
      expect(await brokenOver(generated(), failing)).toBe('');
    },
    120_000,
  );

  it.each(EXAMPLES)('%s: %s', async (_says, shape, fails) => {
    const drawing = drawn(shape);
    expect(await disagreement(drawing, exampleSetting(drawing, fails))).toBeNull();
  });
});

/** Whether a drawing is refused for an agent's tool even without its error outputs and what only they lead to. */
function toolsTakenAnyway({ steps, wires }: Drawing): boolean {
  const kinds = new Map(steps.map(({ id, kind }) => [id, kind]));
  const flow = wires.filter(({ from, output }) =>
    output === 'tool' ? kinds.get(from) === 'agent' : output === 'normal' && kinds.get(from) !== 'trigger',
  );
  const into = (output: Wire['output']): Set<string> =>
    new Set(
      [...flow, ...wires.filter((w) => w.output === 'error')]
        .filter((w) => w.output === output)
        .map((w) => w.to),
    );
  const [ledTo, handlers, tools] = [into('normal'), into('error'), into('tool')];
  const from = (first: Iterable<string>, not: ReadonlySet<string> = new Set()): Set<string> => {
    const reached = new Set([...first].filter((id) => !not.has(id)));
    for (const id of reached)
      for (const wire of flow) if (wire.from === id && !not.has(wire.to)) reached.add(wire.to);
    return reached;
  };
  const first = steps.map(({ id }) => id).filter((id) => !ledTo.has(id) && !handlers.has(id));
  const main = from(first.filter((id) => !tools.has(id)));
  const kept = new Set([...main, ...from(first, from(handlers, main))]);
  const rest: Drawing = {
    steps: steps.filter(({ id }) => kept.has(id)),
    wires: flow.filter(({ from, to }) => kept.has(from) && kept.has(to)),
  };
  try {
    compileWorkflowIrDag(documentOf(rest, settingFor(0, rest, 'nothing')));
    return false;
  } catch (err) {
    return String(err).includes("can't be an agent's tool");
  }
}

/** Generated drawings that compile with each error output a plan of its own. */
function* asLanes(taken: (drawing: Drawing) => boolean = () => true): Iterable<[number, Drawing]> {
  for (const [seed, drawing] of generated())
    if (taken(drawing) && compilesAsLanes(seed, drawing)) yield [seed, drawing];
}

function compilesAsLanes(seed: number, drawing: Drawing, errorOutputs: ErrorOutputs = 'lanes'): boolean {
  try {
    compileWorkflowIrDag(
      documentOf(drawing, settingFor(seed, drawing, 'nothing')),
      undefined,
      undefined,
      errorOutputs,
    );
    return true;
  } catch {
    return false;
  }
}

describe('the plan of a run an earlier version started, and of a drawing whose error outputs can’t be paths', () => {
  const withoutHandler = (drawing: Drawing): boolean => !hasHandler(drawing);

  /** The steps that ran in a run of `drawing` though none of those whose error outputs alone lead to them had failed. */
  const ranUnasked = async (
    drawing: Drawing,
    setting: Setting,
    errorOutputs: ErrorOutputs,
  ): Promise<string[]> => {
    const { ran } = await seenIn(drawing, setting, errorOutputs);
    return ran.filter((key) => {
      const place = key.slice(0, key.lastIndexOf('/') + 1);
      const into = drawing.wires.filter((w) => `${place}${w.to}` === key);
      return (
        into.length > 0 &&
        into.every((w) => w.output === 'error') &&
        !into.some((w) => ran.includes(`${place}${w.from}`) && setting.fails(w.from, place))
      );
    });
  };

  it.each(['lanes', 'ownLanes'] as const)(
    'runs a drawing in which nothing fails as the rule says (%s)',
    async (errorOutputs) => {
      expect(await brokenOver(asLanes(), 'nothing', errorOutputs)).toBe('');
    },
    120_000,
  );

  it.each([
    ['a tool of the handler that is a step of the flow', 'T>a; a>c; a!g:G; c!h; g~c', 'a', 'a g'],
    ['the same, when that step fails', 'T>a; a>c; a!g:G; c!h; g~c', 'c', 'a c h'],
    ['a loop behind an error output, around a step of the flow', 'T>a; a>c; a!l:L; l*c; c!h', 'a', 'a l'],
    [
      'an error output in a loop that leads to a step after it',
      'T>l:L; l*b; l>1>d; b>e; e!d; d!k; k!d',
      '',
      'l l#0/b l#0/e l#1/b l#1/e d',
    ],
    [
      'the same, when the step after it fails',
      'T>l:L; l*b; l>1>d; b>e; e!d; d!k; k!d',
      'd',
      'l l#0/b l#0/e l#1/b l#1/e d k',
    ],
  ])('runs a handler where its own step fails and nowhere else: %s', async (_says, shape, fails, ran) => {
    const drawing = drawn(shape);
    const setting = exampleSetting(drawing, fails);
    expect(whyNotAsPaths(compileForRun(documentOf(drawing, setting)))).toBeDefined();
    const seen = await seenIn(drawing, setting, 'ownLanes');
    expect(seen.ended).toBe('completed');
    const kinds = new Map(drawing.steps.map(({ id, kind }) => [id, kind]));
    const loops = ran.split(' ').filter((key) => !NOT_SHOWN.has(kinds.get(key)!));
    expect(seen.ran.sort()).toEqual(loops.sort());
  });

  it('runs no handler of a generated drawing unless a step it is wired to failed, as an earlier version did', async () => {
    const unasked = { lanes: 0, ownLanes: 0 };
    for (let seed = 0; seed < 5 * SEEDS; seed++) {
      const drawing = drawingFor(seed, seed % 2 === 1);
      if (!hasHandler(drawing) || !compilesAsLanes(seed, drawing, 'ownLanes')) continue;
      if (!compilesAsLanes(seed, drawing)) continue;
      const setting = settingFor(seed, drawing, 'anything');
      for (const rule of ['lanes', 'ownLanes'] as const)
        unasked[rule] += (await ranUnasked(drawing, setting, rule)).length;
    }
    expect(unasked.ownLanes).toBe(0);
    expect(unasked.lanes).toBeGreaterThan(10);
  }, 240_000);

  it('is what a drawing gets whose error outputs can’t be paths, and every drawing that had a plan has one', () => {
    let kept = 0;
    for (let seed = 0; seed < SEEDS; seed++) {
      const drawing = drawingFor(seed, seed % 2 === 1);
      if (!compilesAsLanes(seed, drawing)) continue;
      const document = documentOf(drawing, settingFor(seed, drawing, 'nothing'));
      const plan = compileForRun(document);
      const refused = whyNotAsPaths(plan) !== undefined;
      if (refused) kept += 1;
      const rule = refused ? 'ownLanes' : 'paths';
      expect(plan).toEqual(compileWorkflowIrDag(document, undefined, undefined, rule));
    }
    expect(kept).toBeGreaterThan(500);
  }, 120_000);

  it('is the one of an earlier version where a run could start on that alone: a circle it never came to', () => {
    const drawing = drawn('l:L*a; a>b:G; b!a; b~c; l>1>c; c!h; h>b');
    const document = documentOf(drawing, exampleSetting(drawing, ''));
    const compiled = (rule: ErrorOutputs) => compileWorkflowIrDag(document, undefined, undefined, rule);
    expect(() => compiled('ownLanes')).toThrow('leads back to it, which makes a cycle: "b" → "a" → "b"');
    expect(compileForRun(document)).toEqual(compiled('lanes'));
    expect(saved(drawing).refused).toEqual([]);
  });

  describe('and its size', () => {
    /** The document of `shape`, in which step `long` says a text of more than half of what a plan may take. */
    const saying = (shape: string, long: string) => {
      const drawing = drawn(shape);
      const document = documentOf(drawing, exampleSetting(drawing, ''));
      const node = document.nodes.find(({ id }) => id === long)!;
      node.parameters = { ...node.parameters, note: 'x'.repeat(0.6 * MAX_PLAN_BYTES) };
      return document;
    };
    const compiled = (document: ReturnType<typeof documentOf>, rule: ErrorOutputs) =>
      compileWorkflowIrDag(document, undefined, undefined, rule);
    const TWICE = 'T>l:L; l*b; l>1>d; d>m; b>e; e!d; d!k; m!k; m!q; k!d';

    it('is the one of an earlier version where that fits a run and its own would have too many steps', () => {
      const chain = Array.from({ length: MAX_PLAN_STEPS / 2 }, (_, i) => `k${i || ''}>k${i + 1}`).join('; ');
      const drawing = drawn(`${TWICE}; ${chain}`);
      const document = documentOf(drawing, exampleSetting(drawing, ''));
      expect(() => compiled(document, 'ownLanes')).toThrow('This workflow is too large to run');
      expect(compileForRun(document)).toEqual(compiled(document, 'lanes'));
    });

    it('is the one of an earlier version where that fits a run and its own would be too long', () => {
      const document = saying(TWICE, 'k');
      expect(planRefusal(compiled(document, 'ownLanes'))).not.toBeNull();
      const plan = compileForRun(document);
      expect(planRefusal(plan)).toBeNull();
      expect(plan).toEqual(compiled(document, 'lanes'));
    });

    it('stays refused where it was, though its own would fit', () => {
      const document = saying('T>a; a>c; a!g:G; c!h; g~c', 'h');
      expect(planRefusal(compiled(document, 'ownLanes'))).toBeNull();
      expect(planRefusal(compileForRun(document))).not.toBeNull();
    });
  });

  it('goes on after a step set to Continue, and hands a tool’s failure to its agent', async () => {
    expect(await brokenOver(asLanes(withoutHandler), 'handled', 'lanes')).toBe('');
  }, 120_000);

  it('ends the run on a failure nobody handles, and runs nothing that waits for it', async () => {
    expect(await brokenOver(asLanes(withoutHandler), 'anything', 'lanes')).toBe('');
  }, 120_000);
});

/** A loop's wire to a step of a loop inside it, which has nothing to do with an error output. */
const intoALoopInside = ({ steps }: Drawing, { why, wire }: Fault): boolean =>
  why === 'loop edge' &&
  wire.output === 'normal' &&
  ['each', 'while'].includes(steps.find(({ id }) => id === wire.from)!.kind);

describe('failure output: what saving says', () => {
  const OF_AN_ERROR_OUTPUT = /^error_/;
  /** Each takes several compiles. */
  const FEWER = SEEDS / 4;

  it('takes every drawing the rule finds nothing wrong with, and warns of none of its error outputs', () => {
    const wrong: string[] = [];
    for (const [seed, drawing] of generated(FEWER)) {
      const { refused, warned } = saved(drawing);
      const said = [...refused, ...warned.filter((words) => OF_AN_ERROR_OUTPUT.test(words))];
      if (said.length > 0) wrong.push(`seed ${seed}: ${sketch(drawing)}: ${said.join(' ')}`);
    }
    expect(wrong.sort((a, b) => a.length - b.length).slice(0, 5)).toEqual([]);
  }, 180_000);

  it.each(REFUSED)('refuses %s, or says what it does instead: %s', (_says, shape) => {
    const { refused, warned } = saved(drawn(shape));
    expect([...refused, ...warned]).not.toEqual([]);
  });

  it('says something of every generated drawing with something wrong', () => {
    const silent: string[] = [];
    for (let seed = 0; seed < FEWER; seed++) {
      const drawing = drawingFor(seed, seed % 2 === 1);
      const faults = faultsOf(drawing).filter((fault) => !intoALoopInside(drawing, fault));
      const { refused, warned } = saved(drawing);
      if (faults.length > 0 && refused.length + warned.length === 0)
        silent.push(`seed ${seed} (${faults[0]!.why}): ${sketch(drawing)}`);
    }
    expect(silent.sort((a, b) => a.length - b.length).slice(0, 5)).toEqual([]);
  }, 180_000);

  it('says of every drawing that keeps the rule before, and handles a failure, that a run ends then', () => {
    const silent: string[] = [];
    let forTools = 0;
    for (let seed = 0; seed < SEEDS; seed++) {
      const drawing = drawingFor(seed, seed % 2 === 1);
      if (!hasHandler(drawing) || !compilesAsLanes(seed, drawing)) continue;
      const reason = whyNotAsPaths(compileForRun(documentOf(drawing, settingFor(seed, drawing, 'nothing'))));
      const { refused, warned } = saved(drawing);
      if (reason === undefined || refused.length > 0) continue;
      if (reason instanceof ToolInTheFlow) forTools += 1;
      const ends = warned.filter((words) => /the run ends there|a run ends once an error output/.test(words));
      if (ends.length === 0) silent.push(`seed ${seed}: ${sketch(drawing)}: ${warned.join(' ')}`);
    }
    expect(silent.sort((a, b) => a.length - b.length).slice(0, 5)).toEqual([]);
    expect(forTools).toBeGreaterThan(50);
  }, 300_000);

  it('refuses of the drawings that run only the ones that run without an agent’s tools whatever happens', () => {
    const wrong: string[] = [];
    let seen = 0;
    for (let seed = 0; seed < SEEDS; seed++) {
      const drawing = drawingFor(seed, seed % 2 === 1);
      if (!compilesAsLanes(seed, drawing)) continue;
      const { refused } = saved(drawing);
      const isRefused = refused.length > 0;
      if (isRefused) seen += 1;
      const others = refused.filter((words) => !words.includes("can't be an agent's tool"));
      if (isRefused !== toolsTakenAnyway(drawing) || others.length > 0)
        wrong.push(`seed ${seed}: ${sketch(drawing)}: ${refused.join(' ') || 'saved'}`);
    }
    expect(wrong.sort((a, b) => a.length - b.length).slice(0, 5)).toEqual([]);
    expect(seen).toBeGreaterThan(500);
  }, 300_000);
});
