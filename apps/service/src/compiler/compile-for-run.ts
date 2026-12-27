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
import {
  type CompiledOnce,
  compileOnce,
  type FilledIn,
  filledOneByOne,
  valuesFilledIn,
} from './compile-ir-dag';
import { varsUsedIn } from './vars-used';

/** The plan a run of `ir` starts on, which a save judges too; `workflowId` arms the self-reference guard. One that comes to more than a run may is refused as {@link compileOnce} does. */
export function compileForRun(ir: WorkflowIR, workflowId?: string): DagPlan {
  return planOf(compiledEitherWay(ir, workflowId, ofARun, planRefusal));
}

/** {@link compileForRun} where another workflow calls `ir`, which may be larger than one that is started: past {@link OF_A_CALLED_RUN} it is refused. */
export function compileForCall(ir: WorkflowIR, workflowId: string | undefined): DagPlan {
  return planOf(readForCall(ir, workflowId));
}

/** A document's plan, or why it has none, and what {@link valuesFilledIn} answers for it, so that nobody has to compile it again. */
export type Read = Pick<CompiledOnce, 'plan' | 'refusal'> & { filled: FilledIn[] };

/** {@link compileForRun}, with all it read. */
export function readForRun(ir: WorkflowIR, workflowId?: string): Read {
  const { plan, refusal, filled, tooLarge } = compiledEitherWay(ir, workflowId, ofARun, planRefusal);
  return { plan, refusal, filled: filled ?? filledOneByOne(ir, tooLarge) };
}

/** {@link compileForCall}, with all it read. */
export function readForCall(ir: WorkflowIR, workflowId: string | undefined): Read {
  const room = (): PlanRoom => new PlanRoom(OF_A_CALLED_RUN);
  // What its steps fill in is said as of a run, whose room is smaller.
  const filled = valuesFilledIn(ir);
  const { plan, refusal } = compiledEitherWay(ir, workflowId, room, calledPlanRefusal, filled);
  const tooLarge = plan && calledPlanRefusal(plan);
  return tooLarge ? { plan: null, refusal: tooLarge, filled } : { plan, refusal, filled };
}

const ofARun = (): PlanRoom => new PlanRoom();

function planOf({ plan, refusal }: Pick<CompiledOnce, 'plan' | 'refusal'>): DagPlan {
  if (!plan) throw refusal;
  return plan;
}

const keptAsLanes = new WeakMap<DagPlan, unknown>();

/** Why the error outputs of the version `plan` is of can't be paths, so that each ends the run once it has handled a failure; undefined where they are. */
export const whyNotAsPaths = (plan: DagPlan): unknown => keptAsLanes.get(plan);

/** Constitution row 12: a version whose error outputs can't all be made into paths keeps the rule before that one, whole. `known` is what its steps fill in, where that isn't to be read on the way. */
function compiledEitherWay(
  ir: WorkflowIR,
  workflowId: string | undefined,
  room: () => PlanRoom,
  refusalOf: (plan: DagPlan) => DomainError | null,
  known: FilledIn[] | null = null,
): CompiledOnce {
  const paths = compileOnce(ir, workflowId, room(), 'paths');
  let filled = known ?? paths.filled;
  let refusal = paths.refusal;
  if (paths.plan) {
    refusal = refusalOf(withVars(paths.plan, filled!));
    if (!refusal) return { ...paths, filled };
  }
  const lanes = compileOnce(ir, workflowId, room(), 'lanes');
  filled ??= lanes.filled;
  if (!lanes.plan) {
    // What is refused either way is refused in the words of the rule there is now, but for its size, which a start is recorded with.
    return { ...lanes, refusal: lanes.refusal instanceof PlanTooLarge ? lanes.refusal : refusal, filled };
  }
  let plan = withVars(lanes.plan, filled!);
  if (!refusalOf(plan)) {
    // With each handler kept to its own step's failure. Fail-open: what starts without that still starts.
    const own = compileOnce(ir, workflowId, room(), 'ownLanes').plan;
    if (own && !refusalOf(withVars(own, filled!))) plan = own;
  }
  keptAsLanes.set(plan, refusal);
  return { ...lanes, plan, filled };
}

function withVars(plan: DagPlan, filled: FilledIn[]): DagPlan {
  const first = new Map<string, VariableUse>();
  for (const use of varsUsedIn(filled)) if (!first.has(use.name)) first.set(use.name, use);
  if (first.size > 0) plan.vars = [...first.values()];
  if (codeMentionsVars(plan)) plan.allVars = true;
  if (plan.vars || plan.allVars) handVarsToCode(plan);
  return plan;
}
