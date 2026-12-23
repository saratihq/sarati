import { DomainError } from '../common/domain-error';
import { type DagNode, type DagPlan, isScopeStart } from './dag-plan';
import { childPlans } from './event-wait';
import { sizeText } from './size-text';
import { dataRefusal, jsonBytesExceed, PLAN_TOO_LARGE, storesWithin } from './stored-data';

/** The most steps a compiled plan may hold, an error path counted for each step that shares it. */
export const MAX_PLAN_STEPS = 10_000;

/** The most a compiled plan may take as a run stores it, counted alike. */
export const MAX_PLAN_BYTES = 4 * 1024 * 1024;

const MOST_STEPS = `${MAX_PLAN_STEPS.toLocaleString('en-US')} steps`;
const MOST_BYTES = sizeText(MAX_PLAN_BYTES);

/** The refusal of a workflow that comes to more than `most`. */
export class PlanTooLarge extends DomainError {
  constructor(readonly most: string) {
    super(
      `This workflow is too large to run: its steps and the error paths they share come to more than ${most}. Let fewer steps share a long error path, or split the workflow.`,
      400,
      { code: PLAN_TOO_LARGE },
    );
  }
}

// The least a wire takes in a stored plan, as its target's guard: `{"source":"a"}`.
const WIRE_BYTES = 14;

/** What a workflow compiles to so far, so that one too large for a run is refused before its copies are made. */
export class PlanRoom {
  private steps = 0;
  private wires = 0;

  /** Refuses as `planRefusal` would refuse the plan, were as many more steps and wires in it. */
  assertHolds(steps: number, wires: number): void {
    if (this.steps + steps > MAX_PLAN_STEPS) throw new PlanTooLarge(MOST_STEPS);
    if ((this.wires + wires) * WIRE_BYTES > MAX_PLAN_BYTES) throw new PlanTooLarge(MOST_BYTES);
  }

  take(steps: number, wires: number): void {
    this.assertHolds(steps, wires);
    this.steps += steps;
    this.wires += wires;
  }
}

const judged = new WeakMap<DagPlan, DomainError | null>();

/** Why no run may start on `plan`, as the error a save and a start refuse it with; null when one may. A plan is judged once, however often it is asked about. */
export function planRefusal(plan: DagPlan): DomainError | null {
  let refusal = judged.get(plan);
  if (refusal === undefined) judged.set(plan, (refusal = judge(plan)));
  return refusal;
}

function judge(plan: DagPlan): DomainError | null {
  if (plan.tooLarge) return new PlanTooLarge(plan.tooLarge);
  if (stepsExceed(plan, MAX_PLAN_STEPS)) return new PlanTooLarge(MOST_STEPS);
  // What was drawn is a part of the plan, so it fits when all of it does.
  if (storesWithin(plan, MAX_PLAN_BYTES)) return null;
  const drawn = asDrawn(plan);
  if (jsonBytesExceed(drawn, MAX_PLAN_BYTES)) return new PlanTooLarge(MOST_BYTES);
  return dataRefusal(drawn, MAX_PLAN_BYTES, 400);
}

// The steps somebody drew: a scope's start is the compile step's own, so it takes none of the room.
function asDrawn(plan: DagPlan): DagPlan {
  const drawn = { ...plan };
  const open = [drawn];
  const copied = (child: DagPlan): DagPlan => {
    const copy = { ...child };
    open.push(copy);
    return copy;
  };
  for (let next = open.pop(); next; next = open.pop()) {
    const started = next.nodes.some(({ id }) => isScopeStart(id));
    next.nodes = drawnNodes(next.nodes).map((node) => ({
      ...withPlans(node, copied),
      ...(started ? { guards: node.guards.filter(({ source }) => !isScopeStart(source)) } : {}),
    }));
  }
  return drawn;
}

const drawnNodes = (nodes: DagNode[]): DagNode[] => nodes.filter(({ id }) => !isScopeStart(id));

function withPlans(node: DagNode, change: (plan: DagPlan) => DagPlan): DagNode {
  if (node.kind === 'forEach' || node.kind === 'while') return { ...node, body: change(node.body) };
  if (node.kind === 'parallel') return { ...node, branches: node.branches.map(change) };
  if (!('onErrorBranch' in node) || !node.onErrorBranch) return node;
  return { ...node, onErrorBranch: change(node.onErrorBranch) };
}

// Stops once past `max`.
function stepsExceed(plan: DagPlan, max: number): boolean {
  let steps = 0;
  const open = [plan];
  for (let next = open.pop(); next; next = open.pop()) {
    steps += drawnNodes(next.nodes).length;
    if (steps > max) return true;
    open.push(...next.nodes.flatMap(childPlans));
  }
  return false;
}
