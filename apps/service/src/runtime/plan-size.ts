import { DomainError } from '../common/domain-error';
import { type DagNode, type DagPlan, isScopeStart } from './dag-plan';
import { childPlans } from './event-wait';
import { dataRefusal, jsonBytesExceed, PLAN_TOO_LARGE } from './stored-data';

/** The most steps a compiled plan may hold, an error path counted for each step that shares it. */
export const MAX_PLAN_STEPS = 10_000;

/** The most a compiled plan may take as a run stores it, counted alike. */
export const MAX_PLAN_BYTES = 4 * 1024 * 1024;

/** Why no run may start on `plan`, as the error a save and a start refuse it with; null when one may. */
export function planRefusal(plan: DagPlan): DomainError | null {
  if (stepsExceed(plan, MAX_PLAN_STEPS)) return tooLarge('10,000 steps');
  const drawn = asDrawn(plan);
  if (jsonBytesExceed(drawn, MAX_PLAN_BYTES)) return tooLarge('4 MB');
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

function tooLarge(most: string): DomainError {
  return new DomainError(
    `This workflow is too large to run: its steps and the error paths they share come to more than ${most}. Let fewer steps share a long error path, or split the workflow.`,
    400,
    { code: PLAN_TOO_LARGE },
  );
}
