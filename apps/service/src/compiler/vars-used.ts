import { DomainError } from '../common/domain-error';
import type { IRNode } from '../ir/models';
import { isCodeNode, isIfNode } from './compile-ir';
import { isLoopNode, isSwitchNode, valuesFilledIn } from './compile-ir-dag';
import { variablesIn, VARS_ROOT } from './vars-ref';

/** A workflow document, whole or not. */
interface Doc {
  nodes?: unknown;
  edges?: unknown;
}

/** A variable one step of a workflow reads. */
export interface VariableUse {
  name: string;
  node_id: string;
  node_name: string;
}

/** Every variable a workflow reads, once for each step that does, in the document's order: the one answer for the compiler's doors and for whoever moves, lists or deletes. A Code step's text is not read. */
export function varsUsedBy(ir: Doc): VariableUse[] {
  return valuesFilledIn(ir).flatMap(({ node, values }) =>
    [...new Set(variablesIn(values))]
      .filter(Boolean)
      .map((name) => ({ name, node_id: node.id, node_name: node.name || node.id })),
  );
}

// What a condition or a loop doesn't fill in is a side it doesn't compare, which the editor doesn't show either.
const hidesTheRest = (node: IRNode): boolean => isIfNode(node) || isSwitchNode(node) || isLoopNode(node);

/** The steps, by id, that hold a `{{$vars…}}` where nothing is filled in, so that it stays text; each with the first. */
export function varsLeftAsText(ir: Doc): Map<string, string> {
  const left = new Map<string, string>();
  for (const { node, values } of valuesFilledIn(ir)) {
    if (isCodeNode(node) || hidesTheRest(node)) continue;
    const filled = variablesIn(values);
    for (const name of variablesIn(node.parameters)) {
      const at = filled.indexOf(name);
      if (at >= 0) filled.splice(at, 1);
      else if (!left.has(node.id)) left.set(node.id, `{{${name ? `${VARS_ROOT}.${name}` : VARS_ROOT}}}`);
    }
  }
  return left;
}

/** Refuses a workflow that reads a variable: a newer release fills it, and this one has no value to give it. */
export function assertReadsNoVariable(ir: Doc): void {
  const [use] = varsUsedBy(ir);
  if (!use) return;
  throw new DomainError(
    `"${use.node_name}" uses {{${VARS_ROOT}.${use.name}}}, which needs a newer Sarati. Update Sarati, or write the value into the step itself.`,
    400,
    { code: 'needs_newer_version', node_id: use.node_id },
  );
}
