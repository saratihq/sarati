import type { WorkflowIR } from '../ir/models';
import type { DagPlan } from '../runtime/dag-plan';
import { PlanRoom } from '../runtime/plan-size';
import type { VariableUse } from '../runtime/variable-rules';
import { codeMentionsVars, handVarsToCode } from './code-vars';
import { compileWorkflowIrDag } from './compile-ir-dag';
import { varsUsedBy } from './vars-used';

/** The plan a run of `ir` starts on, which a save judges too; `workflowId` arms the self-reference guard, and past `room` it is refused as {@link compileWorkflowIrDag} does. */
export function compileForRun(
  ir: WorkflowIR,
  workflowId?: string,
  room: PlanRoom | null = new PlanRoom(),
): DagPlan {
  const plan = compileWorkflowIrDag(ir, workflowId, room);
  const first = new Map<string, VariableUse>();
  for (const use of varsUsedBy(ir)) if (!first.has(use.name)) first.set(use.name, use);
  if (first.size > 0) plan.vars = [...first.values()];
  if (codeMentionsVars(plan)) plan.allVars = true;
  if (plan.vars || plan.allVars) handVarsToCode(plan);
  return plan;
}
