import { isRecord } from '../common/json-util';
import { nameSaid } from '../common/said';
import { edgePortType, type IREdge, type IRNode } from '../ir/models';
import { type VariableUse, VARS_ROOT } from '../runtime/variable-rules';
import { mentionsVars } from './code-vars';
import { isCodeNode, isIfNode, unusedTimeLimit } from './compile-ir';
import { AGENT_TOOL_PORT_TYPE, isLoopNode, isSwitchNode, valuesFilledIn } from './compile-ir-dag';
import { variablesIn } from './vars-ref';

/** A workflow document, whole or not. */
interface Doc {
  nodes?: unknown;
  edges?: unknown;
}

/** A step of a workflow, by its id and its name as a message says it. */
export type StepSaid = Omit<VariableUse, 'name'>;

/** Every variable a workflow reads, once for each step that does, in the document's order: the one answer for the compiler's doors and for whoever moves, lists or deletes. A Code step's text is not read. */
export function varsUsedBy(ir: Doc): VariableUse[] {
  return valuesFilledIn(ir).flatMap(({ node, values }) =>
    [...new Set(variablesIn(values))]
      .filter(Boolean)
      .map((name) => ({ name, node_id: node.id, node_name: nameSaid(node.name || node.id) })),
  );
}

/** The Code steps of a workflow that mention `$vars`. Which names one reads nobody can tell, so {@link varsUsedBy} leaves it out and whoever goes by that answer says so. */
export function codeStepsWithVars(ir: Doc): StepSaid[] {
  const nodes = Array.isArray(ir.nodes) ? (ir.nodes.filter(isRecord) as unknown as IRNode[]) : [];
  return nodes
    .filter((node) => isCodeNode(node) && mentionsVars(node.parameters?.code))
    .map((node) => ({ node_id: node.id, node_name: nameSaid(node.name || node.id) }));
}

/** {@link varsUsedBy} for one AI step on its own: what it reads itself and what its tools read as tools, wherever else in the flow they stand. */
export function varsUsedByAgent(ir: { nodes: IRNode[]; edges: IREdge[] }, id: string): VariableUse[] {
  const edges = ir.edges.filter((e) => e.source_node_id === id && edgePortType(e) === AGENT_TOOL_PORT_TYPE);
  const alone = new Set([id, ...edges.map((e) => e.target_node_id)]);
  return varsUsedBy({ nodes: ir.nodes.filter((node) => alone.has(node.id)), edges });
}

// What a condition or a loop doesn't fill in is a side it doesn't compare, which the editor doesn't show either.
const hidesTheRest = (node: IRNode): boolean => isIfNode(node) || isSwitchNode(node) || isLoopNode(node);

// A time limit that is none has a warning of its own, which says how long the wait takes then.
const withoutUnusedTimeLimit = (node: IRNode): unknown =>
  unusedTimeLimit(node) === undefined ? node.parameters : { ...node.parameters, timeout_ms: undefined };

/** The steps, by id, that hold a `{{$vars…}}` where nothing is filled in, so that it stays text; each with the first. */
export function varsLeftAsText(ir: Doc): Map<string, string> {
  const left = new Map<string, string>();
  for (const { node, values } of valuesFilledIn(ir)) {
    if (isCodeNode(node) || hidesTheRest(node)) continue;
    const filled = new Map<string, number>();
    for (const name of variablesIn(values)) filled.set(name, (filled.get(name) ?? 0) + 1);
    for (const name of variablesIn(withoutUnusedTimeLimit(node))) {
      const more = filled.get(name) ?? 0;
      if (more > 0) filled.set(name, more - 1);
      else if (!left.has(node.id)) left.set(node.id, `{{${name ? `${VARS_ROOT}.${name}` : VARS_ROOT}}}`);
    }
  }
  return left;
}
