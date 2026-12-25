import type { DomainError } from '../common/domain-error';
import type { WorkflowIR } from '../ir/models';
import type { DagPlan } from '../runtime/dag-plan';
import {
  calledPlanRefusal,
  OF_A_CALLED_RUN,
  planRefusal,
  PlanRoom,
  PlanTooLarge,
} from '../runtime/plan-size';
import type { VariableUse } from '../runtime/variable-rules';
import { codeMentionsVars, handVarsToCode } from './code-vars';
import { compileWorkflowIrDag, type ErrorOutputs } from './compile-ir-dag';
import { varsUsedBy } from './vars-used';

/** The plan a run of `ir` starts on, which a save judges too; `workflowId` arms the self-reference guard. One that comes to more than a run may is refused as {@link compileWorkflowIrDag} does. */
export function compileForRun(ir: WorkflowIR, workflowId?: string): DagPlan {
  return compiledEitherWay(ir, workflowId, () => new PlanRoom(), planRefusal);
}

/** {@link compileForRun} where another workflow calls `ir`, which may be larger than one that is started: past {@link OF_A_CALLED_RUN} it is refused. */
export function compileForCall(ir: WorkflowIR, workflowId: string | undefined): DagPlan {
  const plan = compiledEitherWay(ir, workflowId, () => new PlanRoom(OF_A_CALLED_RUN), calledPlanRefusal);
  const refusal = calledPlanRefusal(plan);
  if (refusal) throw refusal;
  return plan;
}

const keptAsLanes = new WeakMap<DagPlan, unknown>();

/** Why the error outputs of the version `plan` is of can't be paths, so that each ends the run once it has handled a failure; undefined where they are. */
export const whyNotAsPaths = (plan: DagPlan): unknown => keptAsLanes.get(plan);

/** Constitution row 12: a version whose error outputs can't all be made into paths keeps the rule before that one, whole. */
function compiledEitherWay(
  ir: WorkflowIR,
  workflowId: string | undefined,
  room: () => PlanRoom,
  refusalOf: (plan: DagPlan) => DomainError | null,
): DagPlan {
  const compiled = (errorOutputs: ErrorOutputs): DagPlan =>
    withVars(ir, compileWorkflowIrDag(ir, workflowId, room(), errorOutputs));
  let refusal: unknown;
  try {
    const plan = compiled('paths');
    refusal = refusalOf(plan);
    if (!refusal) return plan;
  } catch (err) {
    refusal = err;
  }
  try {
    const plan = asLanes(compiled, refusalOf);
    keptAsLanes.set(plan, refusal);
    return plan;
  } catch (err) {
    // What is refused either way is refused in the words of the rule there is now, but for its size, which a start is recorded with.
    throw err instanceof PlanTooLarge ? err : refusal;
  }
}

/** The rule before, which says alone what is refused, with each handler kept to its own step's failure. */
function asLanes(
  compiled: (errorOutputs: ErrorOutputs) => DagPlan,
  refusalOf: (plan: DagPlan) => DomainError | null,
): DagPlan {
  const plan = compiled('lanes');
  if (refusalOf(plan)) return plan;
  try {
    const own = compiled('ownLanes');
    return refusalOf(own) ? plan : own;
  } catch {
    // Fail-open: what starts today still starts, as it does today.
    return plan;
  }
}

function withVars(ir: WorkflowIR, plan: DagPlan): DagPlan {
  const first = new Map<string, VariableUse>();
  for (const use of varsUsedBy(ir)) if (!first.has(use.name)) first.set(use.name, use);
  if (first.size > 0) plan.vars = [...first.values()];
  if (codeMentionsVars(plan)) plan.allVars = true;
  if (plan.vars || plan.allVars) handVarsToCode(plan);
  return plan;
}
