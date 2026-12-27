import { DomainError } from '../common/domain-error';
import { type DagNode, type DagPlan, isScopeStart } from './dag-plan';
import { childPlans } from './event-wait';
import { sizeText } from './size-text';
import {
  DATA_TOO_DEEP,
  dataRefusal,
  jsonBytesExceed,
  MAX_DATA_DEPTH,
  NESTED_TOO_DEEPLY,
  PLAN_TOO_LARGE,
  storesWithin,
} from './stored-data';

/** The most steps a compiled plan may hold, an error path counted for each step that shares it. */
export const MAX_PLAN_STEPS = 10_000;

/** The most a compiled plan may take as a run stores it, counted alike. */
export const MAX_PLAN_BYTES = 4 * 1024 * 1024;

// What each scope adds to how deep a stored plan goes, at the least: the plan, its list of steps and a step.
const LEVELS_OF_A_SCOPE = 3;

/** What a compiled plan may come to, an error path counted for each step that shares it. */
export interface PlanMost {
  steps: number;
  /** As a run stores it. */
  bytes: number;
  /** How many scopes stand inside one another, the workflow being the first and each loop's body one: absent for any number. */
  scopes?: number;
}

const OF_A_RUN: PlanMost = {
  steps: MAX_PLAN_STEPS,
  bytes: MAX_PLAN_BYTES,
  scopes: Math.floor(MAX_DATA_DEPTH / LEVELS_OF_A_SCOPE),
};

/** What the plan of a workflow another one calls may come to: it is stored nowhere whole, and one saved before there was a maximum still runs. */
export const OF_A_CALLED_RUN: PlanMost = { steps: 50_000, bytes: 20 * 1024 * 1024 };

const LEVELS = `${MAX_DATA_DEPTH} levels`;

const stepsText = (most: PlanMost): string => `${most.steps.toLocaleString('en-US')} steps`;

/** The refusal of a workflow that comes to more than `most`. */
export class PlanTooLarge extends DomainError {
  constructor(readonly most: string) {
    super(
      most === LEVELS
        ? NESTED_TOO_DEEPLY
        : `This workflow is too large to run: its steps and the error paths they share come to more than ${most}. Let fewer steps share a long error path, or split the workflow.`,
      400,
      { code: most === LEVELS ? DATA_TOO_DEEP : PLAN_TOO_LARGE },
    );
  }
}

// The least a wire takes in a stored plan, as its target's guard: `{"source":"a"}`.
const WIRE_BYTES = 14;

/** What a workflow compiles to so far, so that one too large for a run is refused before its copies are made. */
export class PlanRoom {
  private steps = 0;
  private wires = 0;
  private scopes = 1;

  constructor(private readonly most: PlanMost = OF_A_RUN) {}

  /** Refuses as the plan would be refused, were as many more steps and wires in it. */
  assertHolds(steps: number, wires: number): void {
    if (this.steps + steps > this.most.steps) throw new PlanTooLarge(stepsText(this.most));
    if ((this.wires + wires) * WIRE_BYTES > this.most.bytes)
      throw new PlanTooLarge(sizeText(this.most.bytes));
  }

  /** Builds a scope that stands inside the one being built. */
  inside<T>(build: () => T): T {
    this.scopes++;
    const built = build();
    this.scopes--;
    return built;
  }

  take(steps: number, wires: number): void {
    if (steps > 0 && this.scopes > (this.most.scopes ?? Infinity)) throw new PlanTooLarge(LEVELS);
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
  const refusal = stepsRefusal(plan, OF_A_RUN);
  if (refusal) return refusal;
  // What was drawn is a part of the plan, so it fits when all of it does.
  if (storesWithin(plan, MAX_PLAN_BYTES)) return null;
  const drawn = asDrawn(plan);
  if (jsonBytesExceed(drawn, MAX_PLAN_BYTES)) return new PlanTooLarge(sizeText(MAX_PLAN_BYTES));
  return dataRefusal(drawn, MAX_PLAN_BYTES, 400);
}

/** Why no other workflow may call the one that compiled to `plan`; null when one may. */
export function calledPlanRefusal(plan: DagPlan): DomainError | null {
  const { bytes } = OF_A_CALLED_RUN;
  const refusal = stepsRefusal(plan, OF_A_CALLED_RUN);
  if (refusal) return refusal;
  const fits = storesWithin(plan, bytes) || !jsonBytesExceed(asDrawn(plan), bytes);
  return fits ? null : new PlanTooLarge(sizeText(bytes));
}

function stepsRefusal(plan: DagPlan, most: PlanMost): DomainError | null {
  if (plan.tooLarge) return new PlanTooLarge(plan.tooLarge);
  return stepsExceed(plan, most.steps) ? new PlanTooLarge(stepsText(most)) : null;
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
