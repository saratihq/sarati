import { appName } from '../connections/app-name';
import { isModelTurn, type WalkedRun, type WalkedStep } from '../dbos/run-walk';
import type { ModelTurn } from '../runtime/agent';
import type { DagNode, DagPlan } from '../runtime/dag-plan';
import { childPlans } from '../runtime/event-wait';
import type { InTheWay } from './going-on';

/** Why a run can't be run again; `not_failed`, `again`, `called`, `test` and `no_right` go without saying. */
export type AgainRefusal =
  | 'not_failed'
  | 'again'
  | 'called'
  | 'test'
  | 'no_right'
  | 'no_workflow'
  | 'personal'
  | 'environment_deleted'
  | 'no_data'
  | 'cannot_tell';

/** What is done, in the order it was begun: a step, or so many rounds of a loop. */
export interface DonePart {
  name: string;
  rounds: number | null;
}

/** An unfinished step that may have worked all the same: `app` is the one it writes to, null for a workflow or an AI Agent. */
export interface UnsureStep {
  name: string;
  app: string | null;
  /** Whether an answer came, which didn't say what became of it. */
  answered: boolean;
}

/** An unfinished step that did a part of its work: a called workflow does it again, an AI Agent doesn't. */
export interface PartDone {
  name: string;
  parts: string[];
}

/** One version a run can be run again with. */
export interface AgainVersion {
  version_id: string | null;
  version_number: number | null;
  live: boolean;
  /** What a run does that goes on from where the earlier one stopped; null where it can only start from the beginning. */
  goes_on: { changed: string[]; added: string[]; gone: string[]; asked_again: string[] } | null;
  in_the_way: { why: InTheWay['why']; step: string; rounds: number | null } | null;
  /** The variables it uses whose values are others than the earlier run had. */
  variables: string[];
  /** Why no run of it can start now. */
  cannot_start: string | null;
}

/** What is known of a run as a person asks to run it again. */
export interface AgainOffer {
  refusal: AgainRefusal | null;
  /** The version that is live first. */
  versions: AgainVersion[];
  done: DonePart[];
  /** How many steps finished, each round's of a loop counted. */
  steps_done: number;
  /** The step it goes on from, and the round of its loop; null where no step was left unfinished. */
  from: { name: string; round: number | null } | null;
  unsure: UnsureStep[];
  called: PartDone[];
  agents: PartDone[];
}

const NOTHING: Omit<AgainOffer, 'refusal'> = {
  versions: [],
  done: [],
  steps_done: 0,
  from: null,
  unsure: [],
  called: [],
  agents: [],
};

export const refused = (refusal: AgainRefusal): AgainOffer => ({ ...NOTHING, refusal });

const isOver = ({ state }: WalkedStep): boolean => state === 'done' || state === 'handled';

/** The outermost loop a step's key stands in, and its round, counted from 1. */
function outerRound(key: string): { loop: string; round: number } | null {
  const found = /^(?:[^/]*[|][^/]*\/|[^/]*#error\/)*([^/#|]*)#(\d+)\//.exec(key);
  return found ? { loop: found[1]!, round: Number(found[2]) + 1 } : null;
}

/** The steps that are over: the rounds of a loop that were whole as one part, then those of the round it stopped in. */
function doneParts(steps: WalkedRun['steps'], nameOf: (id: string) => string): DonePart[] {
  const begun = new Map<string, { last: number; open: boolean }>();
  for (const [key, step] of steps) {
    const at = outerRound(key);
    if (!at) continue;
    const loop = begun.get(at.loop) ?? { last: 0, open: false };
    begun.set(at.loop, { last: Math.max(loop.last, at.round), open: loop.open || !isOver(step) });
  }
  const parts = new Map<string, DonePart>();
  for (const [key, step] of steps) {
    if (!isOver(step)) continue;
    const at = outerRound(key);
    const loop = at && begun.get(at.loop)!;
    const whole = loop ? loop.last - (loop.open ? 1 : 0) : 0;
    if (at && at.round <= whole) parts.set(`loop ${at.loop}`, { name: nameOf(at.loop), rounds: whole });
    else parts.set(step.nodeId, { name: nameOf(step.nodeId), rounds: null });
  }
  return [...parts.values()];
}

function nodesOf(plan: DagPlan, into = new Map<string, DagNode>()): Map<string, DagNode> {
  for (const node of plan.nodes) {
    into.set(node.id, node);
    for (const child of childPlans(node)) nodesOf(child, into);
  }
  return into;
}

// What the finished calls of an AI Agent's turns were to.
function callsMade(key: string, { ops }: WalkedRun): string[] {
  return Object.entries(ops).flatMap(([op, kept]) => {
    if (!op.startsWith(`${key}#`) || !isModelTurn(op) || !('output' in kept)) return [];
    const round = op.slice(0, -'model'.length);
    const calls = (kept.output as ModelTurn).toolCalls ?? [];
    return calls.filter(({ id }) => Object.hasOwn(ops, `${round}tool:${id}`)).map(({ name }) => name);
  });
}

/** What the walk says of a run, in names; `partsOf` gives the steps a called workflow finished, by the key of the step that called it. */
export function whatHappened(
  walked: WalkedRun,
  plan: DagPlan,
  nameOf: (id: string) => string,
  partsOf: ReadonlyMap<string, string[]>,
): Omit<AgainOffer, 'refusal' | 'versions'> {
  const nodes = nodesOf(plan);
  const open = [...walked.steps].filter(([, step]) => !isOver(step));
  const [first] = open;
  const round = first && outerRound(first[0])?.round;
  const unsure = open.flatMap(([key, { nodeId, kind }]): UnsureStep[] => {
    const sent = walked.begun[key]?.sent;
    if (sent === undefined || sent === 'nothing' || sent === 'refused') return [];
    const node = nodes.get(nodeId);
    const app = kind === 'action' && node?.kind === 'action' ? appName(node.actionId.split('.')[0]!) : null;
    return [{ name: nameOf(nodeId), app, answered: sent === null }];
  });
  const inPart = (kind: WalkedStep['kind'], parts: (key: string) => string[]): PartDone[] =>
    open
      .filter(([, step]) => step.kind === kind)
      .map(([key, { nodeId }]) => ({ name: nameOf(nodeId), parts: [...new Set(parts(key))] }))
      .filter((step) => step.parts.length > 0);
  return {
    done: doneParts(walked.steps, nameOf),
    steps_done: [...walked.steps.values()].filter(isOver).length,
    from: first ? { name: nameOf(first[1].nodeId), round: round && round > 1 ? round : null } : null,
    unsure,
    called: inPart('callWorkflow', (key) => partsOf.get(key) ?? []),
    agents: inPart('agent', (key) => callsMade(key, walked)),
  };
}
