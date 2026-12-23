import { nameSaid } from '../common/said';
import type { WorkflowIR } from '../ir/models';
import type { DagPlan } from '../runtime/dag-plan';
import {
  type FailureChange,
  failureChanges,
  type FailureChanges,
  type LeftOutWire,
  TooManyWays,
} from './failure-changes';

/** What to tell the person who publishes `ir` of one of its error outputs. */
export interface FailureNote {
  step: string;
  message: string;
}

/** What the report says of one version, a list of lines for each kind of change. */
export type FailureLines = ReadonlyArray<readonly string[]>;

const MOST_NAMES = 5;
/** How many names of one kind a note says, as it is read in passing. */
const SAID = 2;
/** What a publish may look at while it holds its locks: a tenth of a second. A hundred steps in a row, each with an error output, take half of it. */
const MOST_FOR_A_NOTE = 500_000;
const MOST_FOR_THE_REPORT = 200_000_000;

/** What was found of a version, or why nothing could be. */
type Found = FailureChanges | { unjudged: string };

/** One note for each error output of `ir`, which runs as `plan` today, those that break something first, after which a run will do something else than today; none where it does the same, or where that takes too long to say while a version goes live. */
export function failureNotes(ir: WorkflowIR, plan?: DagPlan): FailureNote[] {
  const notes = unlessTooMuch(() => {
    const { changes, leftOut } = failureChanges(ir, MOST_FOR_A_NOTE, plan) ?? NOTHING;
    const say = new Words(ir.nodes);
    return [...changes.filter(breaks), ...changes.filter((change) => !breaks(change))].map((change) => ({
      step: change.failing,
      message: say.note(change, leftOut),
    }));
  });
  return 'unjudged' in notes ? [] : notes;
}

/** What changes for the document of a version that runs live, `title` being what to call it. */
export function failureLines(title: string, document: Record<string, unknown>): FailureLines {
  const isDrawing = Array.isArray(document.nodes) && Array.isArray(document.edges);
  const ir = document as unknown as WorkflowIR;
  const found: Found = isDrawing
    ? unlessTooMuch(() => failureChanges(ir, MOST_FOR_THE_REPORT) ?? { unjudged: NO_RUN })
    : { unjudged: NO_RUN };
  const say = new Words(isDrawing ? ir.nodes : []);
  return GROUPS.map(({ tell }) => tell(found, say).map((line) => `  ${title}: ${line}`));
}

const NOTHING: Pick<FailureChanges, 'changes' | 'leftOut'> = { changes: [], leftOut: [] };
const NO_RUN = 'no run of it can start today, as it does not compile';

function unlessTooMuch<T>(judged: () => T): T | { unjudged: string } {
  try {
    return judged();
  } catch (err) {
    if (err instanceof TooManyWays) return { unjudged: err.message };
    throw err;
  }
}

/** The report over every version, line by line. */
export function failureReport(versions: readonly FailureLines[]): string[] {
  const told = GROUPS.flatMap(({ heading }, i) => {
    const lines = versions.flatMap((version) => version[i]!);
    return lines.length > 0 ? ['', heading, ...lines] : [];
  });
  return told.length > 0 ? [...INTRODUCTION, ...told] : ['Nothing changes for your workflows.'];
}

const INTRODUCTION = [
  'In a coming version, a run goes on after the error output of a step has handled its failure. Today the run stops there.',
  'So a run that ends as completed today can then end as failed. Nothing changes until that version, and nothing for a workflow that is not listed here.',
];

const changesOf = (found: Found): FailureChange[] => ('changes' in found ? found.changes : []);
const leftOutOf = (found: Found): LeftOutWire[] => ('leftOut' in found ? found.leftOut : []);

/** Each kind of change, said once above the workflows it is about. */
const GROUPS: ReadonlyArray<{
  heading: string;
  tell: (found: Found, say: Words) => string[];
}> = [
  {
    heading: 'Change these first. A step reads what the failed step never gave, so it fails too:',
    tell: (found) => changesOf(found).flatMap(({ fail }) => fail.map(({ why }) => why.message)),
  },
  {
    heading:
      'These steps then run as well, where today the failure can cut them off. To keep them from running, lead a wire from the failed step to each one in brackets:',
    tell: (found, say) =>
      changesOf(found).flatMap(({ failing, starts, ...change }) =>
        say.after(failing, runBy(change, 'beside')).map((line) => `${line} (${say.names(starts)})`),
      ),
  },
  {
    heading:
      'These wires are ignored today and are followed then, on to the steps after them. Remove one you do not want:',
    tell: (found, say) =>
      changesOf(found).flatMap(({ wires }) =>
        wires.map(({ from, to }) => `${say.name(from)} to ${say.name(to)}`),
      ),
  },
  {
    heading: 'These loops then go on with their next round, and the steps named with them run too:',
    tell: (found, say) =>
      changesOf(found).flatMap((change) => say.after(change.failing, change.loops, runBy(change, 'loop'))),
  },
  {
    heading: 'These steps then also wait for a step that comes after a long wait:',
    tell: (found, say) =>
      changesOf(found).flatMap(({ waits }) =>
        waits.map(
          ({ handler, other, behind }) =>
            `${say.name(handler)} waits for ${say.name(other)}, which comes after ${say.name(behind)}`,
        ),
      ),
  },
  {
    heading: 'These steps handle a failure today and then no longer do:',
    tell: (found, say) =>
      changesOf(found).flatMap((change) =>
        change.lost.length > 0 ? [say.lost(change, leftOutOf(found))] : [],
      ),
  },
  {
    heading: 'These wires are ignored today and then as well:',
    tell: (found, say) => {
      const lost = new Set(changesOf(found).flatMap((change) => change.lost));
      return leftOutOf(found)
        .filter(({ to }) => !lost.has(to))
        .map((wire) => say.reason(wire));
    },
  },
  {
    heading: 'These go on running as they do today, because of how they are drawn:',
    tell: (found) => ('refused' in found && found.refused !== null ? [found.refused] : []),
  },
  {
    heading: 'These could not be judged:',
    tell: (found) => ('unjudged' in found ? [found.unjudged] : []),
  },
];

const runBy = ({ run }: Pick<FailureChange, 'run'>, way: FailureChange['run'][number]['by']): string[] =>
  run.filter(({ by }) => by === way).map(({ step }) => step);

/** Whether a step then fails, or a handler no longer runs. */
const breaks = ({ fail, lost }: FailureChange): boolean => fail.length + lost.length > 0;

const run = (steps: readonly string[]): string => (steps.length > 1 ? 'run' : 'runs');
const them = (steps: readonly unknown[]): string => (steps.length > 1 ? 'them' : 'it');

const listed = (words: readonly string[]): string =>
  words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`;

/** The worst that changes, in words, and the steps they speak of. */
interface Worst {
  said: readonly string[];
  words: string;
}

class Words {
  private readonly named: ReadonlyMap<string, string>;

  constructor(nodes: WorkflowIR['nodes']) {
    this.named = new Map(nodes.map(({ id, name }) => [id, nameSaid(name || id)]));
  }

  name(id: string): string {
    return `"${this.named.get(id) ?? id}"`;
  }

  names(ids: readonly string[], most = MOST_NAMES): string {
    return this.listed(
      ids.map((id) => this.name(id)),
      most,
    );
  }

  private listed(words: readonly string[], most: number): string {
    const more = words.length - most;
    return listed(more > 1 ? [...words.slice(0, most), `${more} more`] : words);
  }

  after(failing: string, ids: readonly string[], more: readonly string[] = []): string[] {
    if (ids.length === 0) return [];
    const then = more.length > 0 ? `, then ${this.names(more)}` : '';
    return [`after ${this.name(failing)} fails, ${this.names(ids)}${then}`];
  }

  /** The worst of `change`, what to do about just that, and how much more there is. */
  note(change: FailureChange, leftOut: readonly LeftOutWire[]): string {
    const { fail, run, loops, waits, lost } = change;
    const { said, words } = this.worst(change, leftOut);
    const already = new Set(said);
    const changed = new Set([
      ...fail.map(({ step }) => step),
      ...run.map(({ step }) => step),
      ...loops,
      ...waits.map(({ handler }) => handler),
      ...lost,
    ]);
    const more = [...changed].filter((step) => !already.has(step)).length;
    const rest = `${more} more ${more > 1 ? 'things change' : 'thing changes'} after ${this.name(change.failing)}.`;
    return [`In a coming version ${words}`, ...(more > 0 ? [rest] : [])].join(' ');
  }

  private worst(change: FailureChange, leftOut: readonly LeftOutWire[]): Worst {
    const { failing, fail, run: runs, loops, wires, waits, lost, ends } = change;
    const failed = this.name(failing);
    const [first] = fail;
    if (first) {
      const { by, reads, withFallback } = first.why;
      const instead = this.keepingOut(change, [first.step]);
      const or = instead.length === 1 ? `, or ${instead[0]}` : '';
      return {
        said: [first.step],
        words: `the run goes on after ${failed} fails, and "${by}" would then fail too: it reads ${reads}. Give it a fallback, ${withFallback}${or}.`,
      };
    }
    if (lost.length > 0) {
      const end = ends ? ', and the run ends as failed' : '';
      return {
        said: lost,
        words: `${this.names(lost, SAID)} no longer ${run(lost)} when ${failed} fails${end}. To keep ${them(lost)}, ${this.keeping(change, leftOut)}.`,
      };
    }
    const beside = runBy(change, 'beside');
    const also = beside.length > 0 ? beside : runBy(change, 'handler');
    if (also.length > 0) {
      const instead = this.keepingOut(change, also);
      return {
        said: also,
        words: `${this.names(also, SAID)} also ${run(also)} when ${failed} fails. To prevent that, ${listed(instead)}.`,
      };
    }
    if (loops.length > 0)
      return {
        said: [...loops, ...runs.map(({ step }) => step)],
        words: `loop ${this.names(loops, SAID)} ${loops.length > 1 ? 'go' : 'goes'} on with the next round after ${failed} fails, where today the run ends. There is nothing to repair.`,
      };
    const [wait] = waits;
    if (wait)
      return {
        said: [wait.handler],
        words: `${this.name(wait.handler)} also waits for ${this.name(wait.other)}, which comes after ${this.name(wait.behind)}. To prevent that, give each of the two steps a copy of ${this.name(wait.handler)}.`,
      };
    return {
      said: [],
      words: `${this.wires(wires)} ${wires.length > 1 ? 'are' : 'is'} followed when ${failed} fails, and ignored today. To keep it as it is, remove ${them(wires)}.`,
    };
  }

  private wires(wires: ReadonlyArray<{ from: string; to: string }>): string {
    return `the ${wires.length > 1 ? 'wires' : 'wire'} from ${this.listed(
      wires.map(({ from, to }) => `${this.name(from)} to ${this.name(to)}`),
      SAID,
    )}`;
  }

  private keepingOut({ failing, keepOut }: FailureChange, steps: readonly string[]): string[] {
    const { starts, wires } = keepOut(steps);
    return [
      ...(starts.length > 0 ? [`lead a wire from ${this.name(failing)} to ${this.names(starts, SAID)}`] : []),
      ...(wires.length > 0 ? [`remove ${this.wires(wires)}`] : []),
    ];
  }

  // What to change for the first handler that is lost to stay one.
  private keeping({ failing, lost, cutOff }: FailureChange, leftOut: readonly LeftOutWire[]): string {
    const failed = this.name(failing);
    const [first] = cutOff;
    if (!first) return `lead a wire from the error output of ${failed} to ${this.name(lost[0]!)}`;
    const tools = leftOut.find(({ from, to }) => from === failing && to === first)?.tools ?? [];
    return tools.includes(failing)
      ? `give the agent its own copy of ${this.names(tools)}`
      : `give ${failed} its own copy of ${this.name(first)}`;
  }

  lost({ failing, lost, cutOff, ends }: FailureChange, leftOut: readonly LeftOutWire[]): string {
    const known = leftOut.filter(({ from, to }) => from === failing && lost.includes(to));
    const others = cutOff.filter((step) => !known.some(({ to }) => to === step));
    const reasons = [
      ...known.map((wire) => this.reason(wire)),
      ...others.map((step) => `Give ${this.name(failing)} its own copy of ${this.name(step)}.`),
    ];
    const what = `${this.names(lost)} no longer ${lost.length > 1 ? 'run' : 'runs'} when ${this.name(failing)} fails`;
    return [`${what}${ends ? ', and the run ends as failed' : ''}.`, ...reasons].join(' ');
  }

  /** Why a wire is not followed and what to change, as saving will say it. */
  reason({ from, to, why, loop }: LeftOutWire): string {
    const [start, end] = [this.name(from), this.name(to)];
    switch (why) {
      case 'out of a loop':
        return `${start} is inside loop ${this.name(loop!)} and ${end} is outside it. Give the loop its own copy of ${end}.`;
      case 'into a loop':
        return `${end} is inside loop ${this.name(loop!)}, so only steps in that loop can lead to it.`;
      case 'agent tool':
        return `The wire from ${start} to ${end} has an agent's tool at one end, and a tool is no step of the flow. Remove the wire.`;
      case 'no error output':
        return `${start} has no error output. Remove the wire to ${end}.`;
    }
  }
}
