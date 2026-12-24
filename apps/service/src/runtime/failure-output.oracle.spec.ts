import { Logger } from '@nestjs/common';
import { compileWorkflowIrDag, type ErrorOutputs } from '../compiler/compile-ir-dag';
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
import { faultsOf, storyOf, type Drawing, type Story } from './failure-output.oracle.testkit';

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
];

const FACTS: AuthoringFacts = {
  controlTypes: new Set(Object.values(TYPES).filter((type) => type.startsWith('orchestr:'))),
  authOf: () => 'none',
  isTriggerType: () => false,
  offersTrigger: () => true,
  variables: new Set(),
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

/** Generated drawings that compile with each error output a plan of its own. */
function* asLanes(taken: (drawing: Drawing) => boolean = () => true): Iterable<[number, Drawing]> {
  for (const [seed, drawing] of generated()) {
    if (!taken(drawing)) continue;
    try {
      compileWorkflowIrDag(
        documentOf(drawing, settingFor(seed, drawing, 'nothing')),
        undefined,
        undefined,
        'lanes',
      );
    } catch {
      continue;
    }
    yield [seed, drawing];
  }
}

describe('the plan of a run an earlier version started, and of a drawing whose error outputs can’t be paths', () => {
  const withoutHandler = (drawing: Drawing): boolean => !hasHandler(drawing);

  it('runs a drawing in which nothing fails as the rule says', async () => {
    expect(await brokenOver(asLanes(), 'nothing', 'lanes')).toBe('');
  }, 120_000);

  it('goes on after a step set to Continue, and hands a tool’s failure to its agent', async () => {
    expect(await brokenOver(asLanes(withoutHandler), 'handled', 'lanes')).toBe('');
  }, 120_000);

  it('ends the run on a failure nobody handles, and runs nothing that waits for it', async () => {
    expect(await brokenOver(asLanes(withoutHandler), 'anything', 'lanes')).toBe('');
  }, 120_000);
});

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

  it.failing(
    'says something of every generated drawing with something wrong',
    () => {
      const silent: string[] = [];
      for (let seed = 0; seed < FEWER; seed++) {
        const drawing = drawingFor(seed, seed % 2 === 1);
        const faults = faultsOf(drawing);
        const { refused, warned } = saved(drawing);
        if (faults.length > 0 && refused.length + warned.length === 0)
          silent.push(`seed ${seed} (${faults[0]!.why}): ${sketch(drawing)}`);
      }
      expect(silent.sort((a, b) => a.length - b.length).slice(0, 5)).toEqual([]);
    },
    180_000,
  );
});
