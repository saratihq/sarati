import type { WorkflowIR } from '../ir/models';
import type { DagPlan } from '../runtime/dag-plan';
import { calledPlanRefusal, OF_A_CALLED_RUN, PlanRoom } from '../runtime/plan-size';
import type { VariableUse } from '../runtime/variable-rules';
import { codeMentionsVars, handVarsToCode } from './code-vars';
import { compileWorkflowIrDag } from './compile-ir-dag';
import { varsUsedBy } from './vars-used';

/** The plan a run of `ir` starts on, which a save judges too; `workflowId` arms the self-reference guard, and past `room` it is refused as {@link compileWorkflowIrDag} does. */
export function compileForRun(ir: WorkflowIR, workflowId?: string, room = new PlanRoom()): DagPlan {
  const plan = compileWorkflowIrDag(ir, workflowId, room);
  const first = new Map<string, VariableUse>();
  for (const use of varsUsedBy(ir)) if (!first.has(use.name)) first.set(use.name, use);
  if (first.size > 0) plan.vars = [...first.values()];
  if (codeMentionsVars(plan)) plan.allVars = true;
  if (plan.vars || plan.allVars) handVarsToCode(plan);
  return plan;
}

/** {@link compileForRun} where another workflow calls `ir`, which may be larger than one that is started: past {@link OF_A_CALLED_RUN} it is refused. */
export function compileForCall(ir: WorkflowIR, workflowId: string | undefined): DagPlan {
  const plan = compileForRun(ir, workflowId, new PlanRoom(OF_A_CALLED_RUN));
  const refusal = calledPlanRefusal(plan);
  if (refusal) throw refusal;
  return plan;
}
