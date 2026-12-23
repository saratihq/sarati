import { Injectable } from '@nestjs/common';

import { compileWorkflowIrDag } from '../compiler/compile-ir-dag';
import { varsUsedBy } from '../compiler/vars-used';
import { runPlanToDag } from '../compiler/run-plan-to-dag';
import type { WorkflowIR } from '../ir/models';
import type { DagPlan } from './dag-plan';
import type { RunPlan } from './run-plan';
import type { VariableUse } from './variable-rules';

/**
 * The single named seam producing an executable `DagPlan`, so every entry point names ONE producer
 * instead of reaching into `src/compiler` itself.
 */
@Injectable()
export class RuntimeCompiler {
  /** Lower a versioned `WorkflowIR`; `workflowId` arms the self-reference guard. */
  compile(ir: WorkflowIR, workflowId?: string): DagPlan {
    const plan = compileWorkflowIrDag(ir, workflowId);
    const first = new Map<string, VariableUse>();
    for (const use of varsUsedBy(ir)) if (!first.has(use.name)) first.set(use.name, use);
    return first.size > 0 ? { ...plan, vars: [...first.values()] } : plan;
  }

  /** Lower a raw, client-supplied nested-tree `RunPlan`, preserving that API. */
  fromRunPlan(plan: RunPlan): DagPlan {
    return runPlanToDag(plan);
  }
}
