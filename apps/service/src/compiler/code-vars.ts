import type { DagPlan } from '../runtime/dag-plan';
import { childPlans } from '../runtime/event-wait';
import { VARS_NAME } from '../runtime/run-names';
import { VARS_ROOT } from '../runtime/variable-rules';

const MENTIONED = /(?<![\w$])\$vars(?![\w$])/;

const HELD = `steps.${VARS_NAME}`;

// Answers each variable by its name; JavaScript itself asks an object for the four that never throw. Short, as a plan is stored with it for every step.
const TAKEN = `(h=>(delete ${HELD},new Proxy(Object.freeze(h),{get(h,n){if(typeof n=="string"&&!Object.hasOwn(h,n)&&!["then","toJSON","toString","valueOf"].includes(n))throw Error('This run has no value for the variable "'+n+'"');return h[n]}})))(${HELD}??{})`;

/** Whether a Code step's text mentions `$vars`. */
export const mentionsVars = (code: unknown): boolean => typeof code === 'string' && MENTIONED.test(code);

/** Whether a Code step of `plan` mentions `$vars`. Which names it reads nobody can tell, so its run is given every one set. */
export function codeMentionsVars(plan: DagPlan): boolean {
  return plan.nodes.some(
    (node) => (node.kind === 'code' && mentionsVars(node.code)) || childPlans(node).some(codeMentionsVars),
  );
}

/** Has each Code step of a plan whose run is given variables take them out of `steps` itself, so that it does on an earlier release too: as `$vars` where it mentions them. */
export function handVarsToCode(plan: DagPlan): void {
  for (const node of plan.nodes) {
    if (node.kind === 'code') {
      const reads = mentionsVars(node.code);
      node.code = reads
        ? `return((${VARS_ROOT})=>${inside(node.code)})(${TAKEN});`
        : `delete ${HELD};return ${inside(node.code)};`;
      if (reads) node.takesVars = true;
    }
    childPlans(node).forEach(handVarsToCode);
  }
}

// The code starts on the first line and keeps its line numbers. In a function of its own, whatever it declares wins.
const inside = (code: string): string => `(async()=>{${code}\n})()`;
