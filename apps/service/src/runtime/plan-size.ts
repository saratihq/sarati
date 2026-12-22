import { DomainError } from '../common/domain-error';
import type { DagPlan } from './dag-plan';
import { childPlans } from './event-wait';
import { dataRefusal, jsonBytesExceed, PLAN_TOO_LARGE } from './stored-data';

/** The most steps a compiled plan may hold, an error path counted for each step that shares it. */
export const MAX_PLAN_STEPS = 10_000;

/** The most a compiled plan may take as a run stores it, counted alike. */
export const MAX_PLAN_BYTES = 4 * 1024 * 1024;

/** Why no run may start on `plan`, as the error a save and a start refuse it with; null when one may. */
export function planRefusal(plan: DagPlan): DomainError | null {
  if (stepsExceed(plan, MAX_PLAN_STEPS)) return tooLarge('10,000 steps');
  if (jsonBytesExceed(plan, MAX_PLAN_BYTES)) return tooLarge('4 MB');
  return dataRefusal(plan, MAX_PLAN_BYTES, 400);
}

// Stops once past `max`.
function stepsExceed(plan: DagPlan, max: number): boolean {
  let steps = 0;
  const open = [plan];
  for (let next = open.pop(); next; next = open.pop()) {
    steps += next.nodes.length;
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
