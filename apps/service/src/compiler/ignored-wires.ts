import { edgePortType, MAIN_PORT_TYPE, type WorkflowIR } from '../ir/models';
import type { DagPlan } from '../runtime/dag-plan';
import { childPlans } from '../runtime/event-wait';

/** A wire of an error output that no run follows: `from` is the step `failing` itself, or one that handles its failure. */
export interface IgnoredWire {
  from: string;
  to: string;
  failing: string;
}

/**
 * The wires that lead from an error output to a step that isn't its own, which `plan` leaves out: a step the normal
 * path or a loop leads to belongs there. An agent's tool is left aside.
 */
export function ignoredErrorWires({ edges }: Pick<WorkflowIR, 'edges'>, plan: DagPlan): IgnoredWire[] {
  const targets = (type: string): Map<string, string[]> => {
    const bySource = new Map<string, string[]>();
    for (const edge of edges.filter((e) => edgePortType(e) === type)) {
      const known = bySource.get(edge.source_node_id);
      if (known) known.push(edge.target_node_id);
      else bySource.set(edge.source_node_id, [edge.target_node_id]);
    }
    return bySource;
  };
  const [onError, onward] = [targets('error'), targets(MAIN_PORT_TYPE)];
  const tools = new Set([...targets('tool').values()].flat());
  const ignored = new Map<string, IgnoredWire>();
  const open = [plan];
  for (let next = open.pop(); next; next = open.pop()) {
    for (const { id: failing, ...node } of next.nodes) {
      const own =
        'onErrorBranch' in node && node.onErrorBranch ? stepsIn(node.onErrorBranch) : new Set<string>();
      const wires = [
        ...(onError.get(failing) ?? []).map((to) => ({ from: failing, to, failing })),
        ...[...own].flatMap((from) => (onward.get(from) ?? []).map((to) => ({ from, to, failing }))),
      ];
      for (const wire of wires)
        if (!own.has(wire.to) && !tools.has(wire.to)) ignored.set(`${wire.from}|${wire.to}`, wire);
    }
    open.push(...next.nodes.flatMap(childPlans));
  }
  return [...ignored.values()];
}

function stepsIn(plan: DagPlan): Set<string> {
  const steps = new Set<string>();
  const open = [plan];
  for (let next = open.pop(); next; next = open.pop()) {
    for (const { id } of next.nodes) steps.add(id);
    open.push(...next.nodes.flatMap(childPlans));
  }
  return steps;
}
