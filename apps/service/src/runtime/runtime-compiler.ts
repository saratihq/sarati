import { Injectable } from '@nestjs/common';

import { compileForCall, compileForRun } from '../compiler/compile-for-run';
import { withoutErrorOutputs } from '../compiler/compile-ir-dag';
import { runPlanToDag } from '../compiler/run-plan-to-dag';
import type { WorkflowIR } from '../ir/models';
import type { DagPlan } from './dag-plan';
import { PlanTooLarge } from './plan-size';
import type { RunPlan } from './run-plan';

/**
 * The single named seam producing an executable `DagPlan`, so every entry point names ONE producer
 * instead of reaching into `src/compiler` itself.
 */
@Injectable()
export class RuntimeCompiler {
  /** Lower a versioned `WorkflowIR`; `workflowId` arms the self-reference guard. One too large for a run comes back marked so, without its steps: its start is recorded, and refused, as any whose plan is. */
  compile(ir: WorkflowIR, workflowId?: string): DagPlan {
    try {
      return compileForRun(ir, workflowId);
    } catch (err) {
      if (!(err instanceof PlanTooLarge)) throw err;
      return { id: ir.name || 'workflow', nodes: [], tooLarge: err.most };
    }
  }

  /** {@link compile} for a workflow another one calls, which may be larger; past that it throws. */
  compileCalled(ir: WorkflowIR, workflowId: string): DagPlan {
    return compileForCall(ir, workflowId);
  }

  /** {@link compile} for one step of `ir` that is run without the rest: how deeply the others are nested is no matter, nor how often they share an error path. */
  compileForOneStep(ir: WorkflowIR): DagPlan {
    try {
      return compileForCall(ir, undefined);
    } catch (err) {
      if (!(err instanceof PlanTooLarge)) throw err;
      return compileForCall(withoutErrorOutputs(ir), undefined);
    }
  }

  /** Lower a raw, client-supplied nested-tree `RunPlan`, preserving that API. */
  fromRunPlan(plan: RunPlan): DagPlan {
    return runPlanToDag(plan);
  }
}
