import { appName } from '../connections/app-name';
import { isModelTurn, isOfAgent, isOver, type WalkedRun, type WalkedStep } from '../dbos/run-walk';
import type { DagAgentTool, ModelTurn } from '../runtime/agent';
import { STEP_OUTPUT_TOO_LARGE } from '../runtime/step-output-cap';
import type { TakenOp } from '../runtime/taken-over';
import type { Sent } from '../runtime/what-was-sent';
import type { DagNode, DagPlan } from '../runtime/dag-plan';
import { childPlans } from '../runtime/event-wait';
import type { InTheWay } from './going-on';

/** Why a run can't be run again; `at_work`: not yet. `not_failed`, `again`, `test` and `no_right` go without saying. `no_promote`: they may edit, and only a version that isn't live is left. */
export type AgainRefusal =
  | 'not_failed'
  | 'again'
  | 'switched_off'
  | 'at_work'
  | 'called'
  | 'test'
  | 'no_right'
  | 'no_promote'
  | 'no_workflow'
  | 'personal'
  | 'environment_deleted'
  | 'never_began'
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
  /** Whether it is known that no answer came; else it failed in a way that doesn't tell. */
  no_answer: boolean;
  /** Whether it did work, and failed only as its result was too large to keep. */
  too_large: boolean;
}

/** A step that failed and that the run went on from: it stays failed, unless the run starts from the beginning. */
export interface FailedPart {
  name: string;
  app: string | null;
  /** Whether it may have worked all the same; `no_answer` as in {@link UnsureStep}. */
  may_have_worked: boolean;
  no_answer: boolean;
  /** What of it is done: an AI Agent's calls, or the steps of a called workflow. */
  parts: string[];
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
  /** The steps it waits for, where it is refused as `at_work`. */
  at_work: string[];
  /** The version that is live first. */
  versions: AgainVersion[];
  done: DonePart[];
  failed: FailedPart[];
  /** The step it goes on from, and the round of its loop; null where no step was left unfinished. */
  from: { name: string; round: number | null } | null;
  unsure: UnsureStep[];
  called: PartDone[];
  agents: PartDone[];
  /** The apps it failed for the key of, where another account's has taken that key's place since, or one nobody can tell the account of. */
  other_account: string[];
}

/** What is known of the run itself, whichever version it is run again with. */
export type WhatHappened = Omit<AgainOffer, 'refusal' | 'at_work' | 'versions' | 'other_account'>;

const NOTHING: Omit<AgainOffer, 'refusal' | 'at_work'> = {
  versions: [],
  done: [],
  failed: [],
  from: null,
  unsure: [],
  called: [],
  agents: [],
  other_account: [],
};

export const refused = (refusal: AgainRefusal, atWork: string[] = []): AgainOffer => ({
  ...NOTHING,
  refusal,
  at_work: atWork,
});

/** The outermost loop a step's key stands in, and its round, counted from 1. */
function outerRound(key: string): { loop: string; round: number } | null {
  const found = /^(?:[^/]*[|][^/]*\/|[^/]*#error\/)*([^/#|]*)#(\d+)\//.exec(key);
  return found ? { loop: found[1]!, round: Number(found[2]) + 1 } : null;
}

/** The steps that are done: the rounds of a loop that were whole as one part, then those of the round it stopped in. */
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
    if (step.state === 'open') continue;
    const at = outerRound(key);
    const loop = at && begun.get(at.loop)!;
    const whole = loop ? loop.last - (loop.open ? 1 : 0) : 0;
    if (at && at.round <= whole) parts.set(`loop ${at.loop}`, { name: nameOf(at.loop), rounds: whole });
    else if (step.state !== 'handled') parts.set(step.nodeId, { name: nameOf(step.nodeId), rounds: null });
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

/** A call an AI Agent's model asked for: the tool it was to, and what came of it; null where it never ended. */
interface CallMade {
  name: string;
  app: string | null;
  op: TakenOp | null;
  sent: Sent | undefined;
}

function callsMade(key: string, tools: readonly DagAgentTool[], { ops, sent }: WalkedRun): CallMade[] {
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  return Object.entries(ops).flatMap(([turn, kept]) => {
    if (!isOfAgent(turn, key) || !isModelTurn(turn) || !('output' in kept)) return [];
    const round = turn.slice(0, -'model'.length);
    return ((kept.output as ModelTurn).toolCalls ?? []).map(({ id, name }): CallMade => {
      const at = `${round}tool:${id}`;
      const op = Object.hasOwn(ops, at) ? ops[at]! : null;
      const failed = op && 'error' in op ? op.error.sent : undefined;
      const tool = byName.get(name);
      return {
        name: (tool?.kind === 'action' && tool.stepName) || name,
        app: tool?.kind === 'action' ? appOf(tool.actionId) : null,
        op,
        sent: op ? failed : sent.has(at) ? sent.get(at) : 'nothing',
      };
    });
  });
}

const appOf = (actionId: string): string => appName(actionId.split('.')[0]!);

const mayHaveWorked = (sent: Sent | null | undefined): boolean => sent !== 'nothing' && sent !== 'refused';

const returnedTooMuch = (op: TakenOp | undefined): boolean =>
  op !== undefined && 'error' in op && op.error.details?.code === STEP_OUTPUT_TOO_LARGE;

/** What the walk says of a run, in names; `partsOf` gives the steps a called workflow finished, by the key of the step that called it. */
export function whatHappened(
  walked: WalkedRun,
  plan: DagPlan,
  nameOf: (id: string) => string,
  partsOf: ReadonlyMap<string, string[]>,
): WhatHappened {
  const nodes = nodesOf(plan);
  const open = [...walked.steps].filter(([, { state }]) => state === 'open');
  const [first] = open;
  const round = first && outerRound(first[0])?.round;
  const callsOf = (key: string): CallMade[] => {
    const node = nodes.get(walked.steps.get(key)!.nodeId);
    return node?.kind === 'agent' ? callsMade(key, node.tools, walked) : [];
  };
  const unsureCalls = (key: string): CallMade[] =>
    callsOf(key).filter(({ op, sent }) => !(op && 'output' in op) && mayHaveWorked(sent));
  const doneCalls = (key: string): string[] =>
    callsOf(key).flatMap(({ name, op }) => (op && 'output' in op ? [name] : []));
  const appAt = (nodeId: string): string | null => {
    const node = nodes.get(nodeId);
    return node?.kind === 'action' ? appOf(node.actionId) : null;
  };
  const unsure = open.flatMap(([key, { nodeId }]): UnsureStep[] => {
    const calls = unsureCalls(key);
    const named = calls.map(({ name, app, sent }) => ({
      ...{ name, app, no_answer: sent === 'unanswered', too_large: false },
    }));
    const begun = walked.begun[key];
    // The call cut off is what the step itself is unsure of; one an earlier run cut off has no name here.
    if (!begun || !mayHaveWorked(begun.sent) || calls.some(({ op }) => op === null)) return named;
    const step = { name: nameOf(nodeId), app: appAt(nodeId), no_answer: begun.sent === 'unanswered' };
    return [...named, { ...step, too_large: returnedTooMuch(walked.ops[key]) }];
  });
  // One entry for a step, however many rounds it failed in.
  const failed = new Map<string, { sent: Array<Sent | null | undefined>; parts: string[] }>();
  for (const [key, { nodeId, kind, state, sent }] of walked.steps) {
    if (state !== 'handled') continue;
    const of = failed.get(nodeId) ?? { sent: [], parts: [] };
    failed.set(nodeId, of);
    of.sent.push(...[sent, ...unsureCalls(key).map((call) => call.sent)].filter(mayHaveWorked));
    of.parts.push(...(kind === 'callWorkflow' ? (partsOf.get(key) ?? []) : doneCalls(key)));
  }
  const inPart = (kind: WalkedStep['kind'], parts: (key: string) => string[]): PartDone[] =>
    open
      .filter(([, step]) => step.kind === kind)
      .map(([key, { nodeId }]) => ({ name: nameOf(nodeId), parts: [...new Set(parts(key))] }))
      .filter((step) => step.parts.length > 0);
  return {
    done: doneParts(walked.steps, nameOf),
    failed: [...failed].map(([nodeId, { sent, parts }]) => ({
      ...{ name: nameOf(nodeId), app: appAt(nodeId), may_have_worked: sent.length > 0 },
      no_answer: sent.length > 0 && sent.every((what) => what === 'unanswered'),
      parts: [...new Set(parts)],
    })),
    from: first ? { name: nameOf(first[1].nodeId), round: round && round > 1 ? round : null } : null,
    unsure,
    called: inPart('callWorkflow', (key) => partsOf.get(key) ?? []),
    agents: inPart('agent', doneCalls),
  };
}
