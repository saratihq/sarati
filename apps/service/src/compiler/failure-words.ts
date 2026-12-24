import { nameSaid } from '../common/said';
import type { WorkflowIR } from '../ir/models';
import {
  type FailureChange,
  failureChanges,
  type FailureChanges,
  type Kept,
  type LateStep,
  type LeftOutWire,
  TooManyWays,
} from './failure-changes';

/** What the report says of one version, a list of lines for each kind of change. */
export type FailureLines = ReadonlyArray<readonly string[]>;

const MOST_NAMES = 5;
const MOST_FOR_THE_REPORT = 200_000_000;

/** What was found of a version, or why nothing could be. */
type Found = FailureChanges | { unjudged: string };

/** What changed for the document of a version that runs live, `title` being what to call it. */
export function failureLines(title: string, document: Record<string, unknown>): FailureLines {
  const isDrawing = Array.isArray(document.nodes) && Array.isArray(document.edges);
  const ir = document as unknown as WorkflowIR;
  const found: Found = isDrawing
    ? unlessTooMuch(() => failureChanges(ir, MOST_FOR_THE_REPORT) ?? { unjudged: NO_RUN })
    : { unjudged: NO_RUN };
  const say = new Words(isDrawing ? ir.nodes : []);
  return GROUPS.map(({ tell }) => tell(found, say).map((line) => `  ${title}: ${line}`));
}

const NO_RUN = 'no run of it can start';

function unlessTooMuch(judged: () => Found): Found {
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

/** The release error outputs became paths with. */
export const PATHS_SINCE = 'v0.2.42';

const INTRODUCTION = [
  `Since ${PATHS_SINCE}, a run goes on after the error output of a step has handled its failure. Before, the run stopped there.`,
  'So a run that ended as completed before can now end as failed. Nothing changes for a workflow that is not listed here.',
];

const KEPT: Readonly<Record<Kept, string>> = {
  size: 'it was too large to run',
  wires: 'an error output led to a step it could not lead to',
};

const changesOf = (found: Found): FailureChange[] => ('changes' in found ? found.changes : []);
const leftOutOf = (found: Found): LeftOutWire[] => ('leftOut' in found ? found.leftOut : []);
const lateOf = (found: Found): LateStep[] => ('late' in found ? found.late : []);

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
      'Every run of these failed at its start before, and now they run. To keep one from running, remove its version from the environment:',
    tell: (found) => ('startsNow' in found && found.startsNow ? [KEPT[found.startsNow]] : []),
  },
  {
    heading:
      'These steps now run as well, where before the failure could cut them off. To keep them from running, lead a wire from the failed step to each one in brackets:',
    tell: (found, say) =>
      changesOf(found).flatMap(({ failing, starts, ...change }) =>
        say.after(failing, runBy(change, 'beside')).map((line) => `${line} (${say.names(starts)})`),
      ),
  },
  {
    heading:
      'These wires were ignored before and are followed now, on to the steps after them. Remove one you do not want:',
    tell: (found, say) => {
      // One on from a handler that several steps share is new for each of them.
      const wires = new Map(
        changesOf(found).flatMap(({ wires }) => wires.map((wire) => [`${wire.from}>${wire.to}`, wire])),
      );
      return [...wires.values()].map(({ from, to }) => `${say.name(from)} to ${say.name(to)}`);
    },
  },
  {
    heading: 'These loops now go on with their next round, and the steps named with them run too:',
    tell: (found, say) =>
      changesOf(found).flatMap((change) => say.after(change.failing, change.loops, runBy(change, 'loop'))),
  },
  {
    heading:
      'These steps now also wait for a step that comes after a long wait. To run one without that wait, lead the wire to a copy of it:',
    tell: (found, say) => [
      ...changesOf(found).flatMap(({ waits }) =>
        waits.map(({ handler, ...wait }) => say.waits({ step: handler, ...wait })),
      ),
      ...lateOf(found).map((late) => `${say.waits(late)}, also when nothing fails`),
    ],
  },
  {
    heading: 'These steps handled a failure before and no longer do:',
    tell: (found, say) =>
      changesOf(found).flatMap((change) =>
        change.lost.length > 0 ? [say.lost(change, leftOutOf(found))] : [],
      ),
  },
  {
    heading: 'These wires were ignored before and still are:',
    tell: (found, say) => {
      const lost = new Set(changesOf(found).flatMap((change) => change.lost));
      return leftOutOf(found)
        .filter(({ to }) => !lost.has(to))
        .map((wire) => say.reason(wire));
    },
  },
  {
    heading: 'These go on running as they did before, because of how they are drawn:',
    tell: (found) => ('refused' in found && found.refused !== null ? [found.refused] : []),
  },
  {
    heading: 'These could not be judged:',
    tell: (found) => ('unjudged' in found ? [found.unjudged] : []),
  },
];

const runBy = ({ run }: Pick<FailureChange, 'run'>, way: FailureChange['run'][number]['by']): string[] =>
  run.filter(({ by }) => by === way).map(({ step }) => step);

const listed = (words: readonly string[]): string =>
  words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`;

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

  waits({ step, other, behind }: LateStep): string {
    return `${this.name(step)} waits for ${this.name(other)}, which comes after ${this.name(behind)}`;
  }

  reason(wire: LeftOutWire): string {
    return whyLeftOut(wire, (id) => this.name(id));
  }
}

/** Why no run follows a wire of an error output, and what to change. */
export function whyLeftOut(wire: LeftOutWire, named: (id: string) => string): string {
  const { from, to, why, loop, handled } = wire;
  const [start, end] = [named(from), named(to)];
  switch (why) {
    case 'out of a loop':
      if (to === loop) {
        const then = handled
          ? 'Remove the wire: the loop goes on with its next item anyway.'
          : `To go on to the next item when ${start} fails, remove its error output and set it to Continue.`;
        return `The error output of ${start} leads back to the loop it is in, ${end}, and that wire isn't followed. ${then}`;
      }
      return `${start} is inside loop ${named(loop!)} and ${end} is outside it. Give the loop its own copy of ${end}.`;
    case 'into a loop':
      return `${end} is inside loop ${named(loop!)}, so only steps in that loop can lead to it. Give the error output of ${start} a step of its own.`;
    case 'agent tool':
      return `The wire from ${start} to ${end} has an agent's tool at one end, and a tool is no step of the flow. Remove the wire.`;
    case 'no error output':
      return `${start} has no error output. Remove the wire to ${end}.`;
  }
}
