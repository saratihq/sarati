import { isTriggerNode } from '../compiler/compile-ir';
import { nodeIdIn, takenOverFrom, type WalkedRun, type WalkedStep } from '../dbos/run-walk';
import { computeDiff } from '../ir/diff';
import { edgePortType, type IREdge, type WorkflowIR } from '../ir/models';
import { type DagNode, type DagPlan, failureOf, isScopeStart } from '../runtime/dag-plan';
import { variablesInPlan } from '../runtime/reference-grammar';
import { type TakenOver, waitOp } from '../runtime/taken-over';

/** One version of a workflow, with the plan a run of it starts on. */
export interface RunVersion {
  ir: WorkflowIR;
  plan: DagPlan;
}

/** Why a version can't go on from where a run stopped: the step in its way, and what is with it. */
export interface InTheWay {
  /** `changed`: it, or a step in it, was changed though it had begun. `new_value`: it had begun, and a variable it uses has another value now. `moved`: it is done, and stands elsewhere now. `asked_again`: it would have to be answered again, and a loop behind it has begun. `too_large`: it did its work, and what it returned was too large to keep. */
  why: 'changed' | 'new_value' | 'moved' | 'asked_again' | 'too_large';
  step: string;
  /** The rounds of it that had begun, where it is a loop. */
  rounds: number | null;
}

/** What a run of a version does that goes on from where an earlier one stopped; every step by its id. */
export interface GoingOn {
  takenOver: TakenOver;
  /** The finished steps that were changed since, which keep their old results. */
  changed: string[];
  /** The steps the earlier run's version doesn't have, which run now. */
  added: string[];
  /** The unfinished steps this version no longer has. */
  gone: string[];
  /** The answered steps that are asked again, because a step behind them is new, was changed or uses a variable that was. */
  askedAgain: string[];
}

/** Where a step stands in a plan. */
interface Place {
  node: DagNode;
  /** The loops, branches and error lanes around it, outermost first. */
  inside: string;
  /** `inside` of every place it has: one that stands behind several error outputs is in the plan once for each. */
  places: Set<string>;
  /** The ids of the steps around it, outermost first. */
  around: string[];
  scope: DagPlan;
}

type Layout = ReadonlyMap<string, Place>;

function layoutOf(
  plan: DagPlan,
  inside = '',
  around: string[] = [],
  into = new Map<string, Place>(),
): Layout {
  for (const node of plan.nodes) {
    const first = into.get(node.id);
    if (first) first.places.add(inside);
    else into.set(node.id, { node, inside, places: new Set([inside]), around, scope: plan });
    const within = [...around, node.id];
    if (node.kind === 'forEach' || node.kind === 'while')
      layoutOf(node.body, `${inside}${node.id}#/`, within, into);
    if (node.kind === 'parallel') {
      node.branches.forEach((branch, i) => layoutOf(branch, `${inside}${node.id}|${i}/`, within, into));
    }
    if ('onErrorBranch' in node && node.onErrorBranch) {
      layoutOf(node.onErrorBranch, `${inside}${node.id}#error/`, within, into);
    }
  }
  return into;
}

/** What was changed from one version to the next, by step id. */
interface Changes {
  steps: ReadonlySet<string>;
  /** The connections added or removed, by the ids of their two steps. */
  wires: ReadonlyArray<readonly [string, string]>;
}

const NO_CHANGES: Changes = { steps: new Set(), wires: [] };

const LAYOUT_ONLY = new Set(['name', 'position', 'metadata']);

function changesBetween(before: WorkflowIR, now: WorkflowIR): Changes {
  const steps = new Set<string>();
  const wires: Array<readonly [string, string]> = [];
  const agentOf = new Map<string, string[]>();
  for (const edge of [...before.edges, ...now.edges]) {
    if (edgePortType(edge) !== 'tool') continue;
    agentOf.set(edge.target_node_id, [...(agentOf.get(edge.target_node_id) ?? []), edge.source_node_id]);
    agentOf.set(edge.source_node_id, [...(agentOf.get(edge.source_node_id) ?? []), edge.target_node_id]);
  }
  for (const { operation, target_id, keys, old_value, new_value } of computeDiff(before, now).entries) {
    if (operation === 'add_edge' || operation === 'remove_edge') {
      const edge = (new_value ?? old_value) as IREdge;
      wires.push([edge.source_node_id, edge.target_node_id]);
      if (edgePortType(edge) === 'tool') steps.add(edge.source_node_id).add(edge.target_node_id);
    } else if (operation === 'modify_node' && !LAYOUT_ONLY.has(keys![0]!)) {
      steps.add(target_id);
      // A tool's settings are its agent's.
      for (const id of agentOf.get(target_id) ?? []) steps.add(id);
    }
  }
  return { steps, wires };
}

/** Whether both versions are started by the same kind of event, so that the one's data fits the other. */
export function startAlike(before: WorkflowIR, now: WorkflowIR): boolean {
  const kinds = ({ nodes }: WorkflowIR): string[] =>
    nodes.filter(isTriggerNode).map((node) => node.node_type);
  const [then, since] = [kinds(before), kinds(now)];
  return then.length === 0 ? since.length === 0 : then.some((kind) => since.includes(kind));
}

/** A round of a loop in a step's key, by the loop's id. */
const ROUND = /^(.*)#(\d+)$/;

// The loops a key stands in, with the round of each.
function roundsIn(key: string): Array<{ loop: string; round: number }> {
  return key
    .split('/')
    .slice(0, -1)
    .flatMap((part) => {
      const round = ROUND.exec(part);
      return round ? [{ loop: round[1]!, round: Number(round[2]) }] : [];
    });
}

/** `inside` of the place the step of `key` ran in, whatever the round. */
const placeOf = (key: string): string => key.slice(0, key.lastIndexOf('/') + 1).replaceAll(/#\d+\//g, '#/');

/** Whether the settings of `node` itself, not of a step inside it, name one of `variables`. */
const names = (node: DagNode, variables: ReadonlySet<string>): boolean =>
  [...variablesInPlan({ ...node, body: undefined, branches: undefined, onErrorBranch: undefined })].some(
    (name) => variables.has(name),
  );

/** Whether `node` itself, not a step inside it, may read one of `variables`. Which of them a called workflow or a Code step reads, nobody can tell. */
function mayRead(node: DagNode, variables: ReadonlySet<string>): boolean {
  if (variables.size === 0) return false;
  if (node.kind === 'callWorkflow' || (node.kind === 'code' && node.takesVars)) return true;
  if (node.kind === 'agent' && node.tools.some(({ kind }) => kind === 'workflow')) return true;
  return names(node, variables);
}

const isOver = ({ state }: WalkedStep): boolean => state === 'done' || state === 'handled';

/** All that can run once the step `id` is over: what follows it, and what follows the steps around it, whole. */
function behind(layout: Layout, id: string): Set<string> {
  const found = new Set<string>();
  const add = (plan: DagPlan, from: string): void => {
    const reached = new Set([from]);
    // A plan lists each step after the ones it follows.
    for (const node of plan.nodes) {
      if (node.id === from || !node.guards.some(({ source }) => reached.has(failureOf(source) ?? source)))
        continue;
      reached.add(node.id);
      found.add(node.id);
    }
  };
  const at = layout.get(id);
  if (!at) return found;
  add(at.scope, id);
  for (const outer of at.around) add(layout.get(outer)!.scope, outer);
  for (const [inner, { around }] of layout) if (around.some((outer) => found.has(outer))) found.add(inner);
  return found;
}

const hasErrorOutput = ({ node, scope }: Place): boolean =>
  ('onErrorBranch' in node && node.onErrorBranch !== undefined) ||
  scope.nodes.some(({ guards }) => guards.some(({ source }) => failureOf(source) === node.id));

const handlesFailure = (at: Place): boolean =>
  ('onError' in at.node && at.node.onError === 'continue') || hasErrorOutput(at);

/** Judges what `now` can take over of what a run of `before` did. */
class Judge {
  private readonly then: Layout;
  private readonly since: Layout;
  /** The steps that are over in any round, by id. */
  private readonly over = new Set<string>();
  /** The steps that are not over in some round, by id. */
  private readonly open = new Set<string>();
  /** How many rounds of each loop had begun. */
  private readonly rounds = new Map<string, number>();

  constructor(
    before: DagPlan,
    now: DagPlan,
    private readonly changes: Changes,
    private readonly walked: WalkedRun,
    /** The variables whose values are others now. */
    private readonly newValues: ReadonlySet<string>,
  ) {
    this.then = layoutOf(before);
    this.since = layoutOf(now);
    for (const [key, step] of walked.steps) {
      (isOver(step) ? this.over : this.open).add(step.nodeId);
      this.countRounds(key);
    }
    for (const key of Object.keys(walked.routes)) {
      const condition = key.endsWith(':condition') ? key.slice(0, -':condition'.length) : null;
      this.countRounds(condition === null ? key : `${condition}/`);
    }
  }

  private countRounds(key: string): void {
    for (const { loop, round } of roundsIn(key)) {
      this.rounds.set(loop, Math.max(this.rounds.get(loop) ?? 0, round + 1));
    }
  }

  inTheWay(): InTheWay | null {
    const { steps, routes, ops } = this.walked;
    for (const [loop, rounds] of this.rounds) {
      if (this.since.has(loop) && this.loopChanged(loop, rounds))
        return { why: 'changed', step: loop, rounds };
    }
    for (const [key, step] of steps) {
      const { nodeId } = step;
      const now = this.since.get(nodeId);
      if (!now) continue;
      if (isOver(step)) {
        if (!now.places.has(placeOf(key))) return { why: 'moved', step: nodeId, rounds: null };
        const astray = step.state === 'handled' && this.failureChanged(nodeId, now);
        if (now.node.kind !== step.kind || astray) return { why: 'changed', step: nodeId, rounds: null };
      } else if (Object.keys(ops).some((op) => op.startsWith(`${key}#`))) {
        // An AI Agent's earlier turns would go on under other instructions.
        if (this.changes.steps.has(nodeId)) return { why: 'changed', step: nodeId, rounds: null };
        if (names(now.node, this.newValues)) return { why: 'new_value', step: nodeId, rounds: null };
      }
    }
    for (const id of new Set(Object.keys(routes).map(nodeIdIn))) {
      if (this.routerChanged(id) && this.hasDoneBehind(id)) return { why: 'changed', step: id, rounds: null };
    }
    const again = this.askedAgain().find((id) =>
      [...this.rounds.keys()].some((loop) => this.behindThen(id).has(loop)),
    );
    return again === undefined ? null : { why: 'asked_again', step: again, rounds: null };
  }

  // Its rounds that are done stay as they are only while it goes over the same list, and has the same steps.
  private loopChanged(loop: string, rounds: number): boolean {
    if (this.changes.steps.has(loop)) return true;
    if (rounds < 2) return false;
    const isIn = (id: string): boolean =>
      [this.then, this.since].some((layout) => layout.get(id)?.around.includes(loop) === true);
    const moved = [...this.then, ...this.since].some(
      ([id]) => isIn(id) && this.then.get(id)?.inside !== this.since.get(id)?.inside,
    );
    return moved || this.changes.wires.some((ends) => ends.some(isIn));
  }

  // A failure that nothing handles now would end the new run before anything runs; one that leads another way would skip what is done.
  private failureChanged(id: string, now: Place): boolean {
    if (!handlesFailure(now)) return true;
    const then = this.then.get(id);
    return then !== undefined && hasErrorOutput(then) !== hasErrorOutput(now) && this.hasDoneBehind(id);
  }

  private routerChanged(id: string): boolean {
    const [then, now] = [this.then.get(id), this.since.get(id)];
    if (!then || !now || isScopeStart(id)) return false;
    return this.changes.steps.has(id) || then.inside !== now.inside;
  }

  private readonly behindThen = (id: string): Set<string> => behind(this.then, id);

  private readonly hasDoneBehind = (id: string): boolean =>
    [...this.behindThen(id)].some((step) => this.over.has(step));

  /** The answered waits with a step behind them that still has to run, and is new, was changed or has another value now. */
  askedAgain(): string[] {
    const answered = [...this.walked.steps].filter(([key, { nodeId, kind, state }]) => {
      const took = this.walked.ops[waitOp(key)];
      return (
        kind === 'waitForEvent' &&
        state === 'done' &&
        took &&
        'output' in took &&
        took.output !== null &&
        this.since.has(nodeId)
      );
    });
    const runsNow = (id: string): boolean => this.open.has(id) || !this.over.has(id) || this.rounds.size > 0;
    const isOther = (id: string): boolean =>
      this.changes.steps.has(id) || !this.then.has(id) || this.hasNewValue(id);
    return [...new Set(answered.map(([, { nodeId }]) => nodeId))].filter((id) =>
      [...behind(this.since, id)].some((step) => isOther(step) && runsNow(step)),
    );
  }

  // A loop that had begun goes over its old list, and an If that had decided stays with that.
  private hasNewValue(id: string): boolean {
    const { node } = this.since.get(id)!;
    if (node.kind === 'forEach' && this.rounds.has(id)) return false;
    const decided = this.rounds.size === 0 && Object.hasOwn(this.walked.routes, id);
    return !decided && mayRead(node, this.newValues);
  }

  changed(): string[] {
    return [...this.over].filter((id) => this.since.has(id) && this.changes.steps.has(id));
  }

  gone(): string[] {
    return [...this.open].filter((id) => !this.since.has(id));
  }

  added(): string[] {
    const dead = this.neverReached();
    return [...this.since.keys()].filter(
      (id) => !isScopeStart(id) && !this.then.has(id) && !this.over.has(id) && !dead.has(id),
    );
  }

  // The steps of the version no way that is still open leads to, by the outputs its routers left by.
  private neverReached(): Set<string> {
    const { routes } = this.walked;
    const dead = new Set<string>();
    for (const [id, { node, around, inside }] of this.since) {
      if (around.some((outer) => dead.has(outer))) dead.add(id);
      if (inside !== '' || node.guards.length === 0) continue;
      const closed = ({ source, port }: DagNode['guards'][number]): boolean => {
        const of = failureOf(source) ?? source;
        if (dead.has(of)) return true;
        if (of !== source) return this.over.has(of) && this.walked.steps.get(of)?.state === 'done';
        return !this.routerChanged(source) && Object.hasOwn(routes, source) && routes[source] !== port;
      };
      if (node.guards.every(closed)) dead.add(id);
    }
    return dead;
  }

  /** What the version takes over, a wait that is asked again and each router whose answer that may change left out. */
  takenOver(runId: string, nameOf: (id: string) => string): TakenOver {
    const over = takenOverFrom(runId, this.walked);
    const again = new Set(this.askedAgain());
    const ops = { ...over.ops };
    const steps = { ...over.steps };
    for (const key of Object.keys(steps)) {
      if (!again.has(nodeIdIn(key))) continue;
      delete steps[key];
      delete ops[waitOp(key)];
    }
    const asked = new Set([...again].flatMap((id) => [...this.behindThen(id)]));
    const routes = { ...over.routes };
    const held = { ...over.held };
    for (const [key, port] of Object.entries(over.routes)) {
      const id = nodeIdIn(key);
      if (!asked.has(id) && !this.routerChanged(id)) continue;
      delete routes[key];
      if (asked.has(id) && this.hasDoneBehind(id)) held[key] = { port, name: nameOf(id) };
    }
    const names = this.namesGone([...Object.keys(steps), ...Object.keys(over.begun)], nameOf);
    return {
      ...{ ...over, ops, steps, routes },
      ...(Object.keys(held).length > 0 ? { held } : {}),
      ...(Object.keys(names).length > 0 ? { names } : {}),
    };
  }

  private namesGone(keys: string[], nameOf: (id: string) => string): Record<string, string> {
    const ids = keys.flatMap((key) => [nodeIdIn(key), ...roundsIn(key).map(({ loop }) => loop)]);
    const gone = [...new Set(ids)].filter((id) => !this.since.has(id));
    return Object.fromEntries(gone.map((id) => [id, nameOf(id)]));
  }
}

/** The run to go on from, as `walked` followed it, and the names of the variables whose values are others now. */
export interface StoppedRun {
  runId: string;
  walked: WalkedRun;
  newValues: ReadonlySet<string>;
  nameOf: (id: string) => string;
}

/** What a run of `now` takes over from a run of `before`, or what is in its way. */
export const goOn = (before: RunVersion, now: RunVersion, run: StoppedRun): GoingOn | InTheWay =>
  goOnWith(before.plan, now.plan, run, changesBetween(before.ir, now.ir));

/** {@link goOn} for two plans alone; `changes` are those of the settings and connections, none for the plan the run had. */
export function goOnWith(
  before: DagPlan,
  now: DagPlan,
  { runId, walked, newValues, nameOf }: StoppedRun,
  changes: Changes = NO_CHANGES,
): GoingOn | InTheWay {
  // It did its work, so it can't be done again, and what it returned is gone.
  const lost = [...walked.steps.values()].find(({ state }) => state === 'spoiled');
  if (lost) return { why: 'too_large', step: lost.nodeId, rounds: null };
  const judge = new Judge(before, now, changes, walked, newValues);
  const inTheWay = judge.inTheWay();
  if (inTheWay) return inTheWay;
  return {
    takenOver: judge.takenOver(runId, nameOf),
    changed: judge.changed(),
    added: judge.added(),
    gone: judge.gone(),
    askedAgain: judge.askedAgain(),
  };
}
