import { isTriggerNode } from '../compiler/compile-ir';
import { AGENT_TOOL_PORT_TYPE, isLoopBodyEdge, reachable, successorsOf } from '../compiler/compile-ir-dag';
import { edgePortType, type IREdge, MAIN_PORT_TYPE, type WorkflowIR } from '../ir/models';
import type { DagForEachNode, DagNode, DagPlan, DagWhileNode } from '../runtime/dag-plan';
import { childPlans } from '../runtime/event-wait';

type Drawn = Pick<WorkflowIR, 'nodes' | 'edges'>;

/** An agent a run doesn't give every tool it is wired to, and what those are instead. */
export interface LostTools {
  agent: string;
  /** Those that are steps of the flow too. */
  steps: string[];
  /** Those an agent in a loop beside it has. */
  inLoop: string[];
  /** Set where the agent has no tools at all, because the way to it begins with a step that is a tool too. */
  astray: Astray | null;
}

export interface Astray {
  /** The step the way begins with, and an agent it is a tool of: this one, where it is. */
  first: string;
  toolOf: string;
  /** The agent's tools that are neither `steps` nor `inLoop`. */
  others: string[];
  /** Those of `others` that run as steps instead, whether the agent asks for them or not. */
  alone: string[];
  /** Whether a loop beside the agent or around it has lost its steps, which then run once, outside it. */
  emptiesLoop: boolean;
}

const isToolWire = (edge: IREdge): boolean => edgePortType(edge) === AGENT_TOOL_PORT_TYPE;

/** The tool wires of `plan`'s agents, but for one to a trigger or to a step that is gone. */
function toolWiresOf({ nodes, edges }: Drawn, plan: DagPlan): IREdge[] {
  const wires = edges.filter(isToolWire);
  if (wires.length === 0) return [];
  const agents = new Set(nodesIn(plan).flatMap(({ kind, id }) => (kind === 'agent' ? [id] : [])));
  const steps = new Set(nodes.filter((node) => !isTriggerNode(node)).map(({ id }) => id));
  return wires.filter((edge) => agents.has(edge.source_node_id) && steps.has(edge.target_node_id));
}

/** Each tool that is no step of `plan`, with an agent that has it; `lost` is what {@link lostTools} answers. */
export function onlyTools(ir: Drawn, plan: DagPlan, lost: LostTools[]): Map<string, string> {
  const wires = toolWiresOf(ir, plan);
  if (wires.length === 0) return new Map();
  const steps = new Set(nodesIn(plan).map(({ id }) => id));
  const lacks = new Map(
    lost.map(({ agent, steps: led, inLoop, astray }) => [
      agent,
      [...led, ...inLoop, ...(astray?.others ?? [])],
    ]),
  );
  return new Map(
    wires
      .filter(
        ({ source_node_id: agent, target_node_id: tool }) =>
          !steps.has(tool) && !lacks.get(agent)?.includes(tool),
      )
      .map(({ source_node_id: agent, target_node_id: tool }) => [tool, agent]),
  );
}

/** Each agent of `plan` that lacks a tool a wire of `ir` leads to. */
export function lostTools(ir: Drawn, plan: DagPlan): LostTools[] {
  const bound = toolWiresOf(ir, plan);
  if (bound.length === 0) return [];
  const drawing = new Drawing(
    ir.edges.filter((edge) => !isToolWire(edge)),
    new Map([...successorsOf(bound)].map(([agent, tools]) => [agent, [...new Set(tools)]])),
  );
  const lost = new Map<string, LostTools>();
  const look = (scope: DagPlan, taken: ReadonlySet<string>[]): void => {
    for (const node of scope.nodes) {
      // Where an error output is copied for each step it serves, its agent lacks the same in every copy.
      const lacks = lost.has(node.id) ? null : drawing.lackedBy(node, scope, taken);
      if (lacks) lost.set(node.id, lacks);
    }
    const inLoops = scope.nodes.filter(isLoop).flatMap(({ body }) => nodesIn(body).map(({ id }) => id));
    const forLoops = [...taken, new Set(scope.nodes.map(({ id }) => id))];
    const onErrors = [...forLoops, new Set(inLoops.flatMap((id) => [id, ...drawing.toolsOf(id)]))];
    for (const node of scope.nodes)
      for (const child of childPlans(node)) look(child, isLoop(node) ? forLoops : onErrors);
  };
  look(plan, []);
  return [...lost.values()];
}

class Drawing {
  private readonly steps: ReadonlySet<string>;

  constructor(
    private readonly flow: IREdge[],
    private readonly tools: ReadonlyMap<string, string[]>,
  ) {
    this.steps = new Set(flow.flatMap((edge) => [edge.source_node_id, edge.target_node_id]));
  }

  toolsOf(step: string): string[] {
    return this.tools.get(step) ?? [];
  }

  /** What `node` lacks of its tools in `scope`, where the levels around it have `taken` theirs; null for nothing. */
  lackedBy(node: DagNode, scope: DagPlan, taken: ReadonlySet<string>[]): LostTools | null {
    if (node.kind !== 'agent') return null;
    const tools = this.toolsOf(node.id);
    const elsewhere = tools.filter((tool) => taken.some((steps) => steps.has(tool)));
    const none = node.tools.length === 0;
    const lacks = none ? tools : elsewhere;
    if (lacks.length === 0) return null;
    const inLoop = elsewhere.filter((tool) => !this.steps.has(tool));
    const others = lacks.filter((tool) => !this.steps.has(tool) && !inLoop.includes(tool));
    return {
      agent: node.id,
      steps: lacks.filter((tool) => this.steps.has(tool)),
      inLoop,
      astray: none ? this.astray(node.id, scope, others) : null,
    };
  }

  /** A tool is no start of a flow, so nothing that only it leads to is told apart: not a loop's steps, nor an agent's tools. */
  private astray(agent: string, scope: DagPlan, others: string[]): Astray | null {
    const here = new Set(scope.nodes.map(({ id }) => id));
    const loops = new Set(scope.nodes.filter(isLoop).map(({ id }) => id));
    const wires = this.flow.filter(
      (edge) =>
        edgePortType(edge) === MAIN_PORT_TYPE &&
        here.has(edge.source_node_id) &&
        here.has(edge.target_node_id),
    );
    const before = successorsOf(
      wires.map((edge) => ({
        ...edge,
        source_node_id: edge.target_node_id,
        target_node_id: edge.source_node_id,
      })),
    );
    const begins = [...reachable([agent], before)].filter((step) => !before.has(step));
    const holders = [agent, ...this.tools.keys()];
    for (const toolOf of holders) {
      const first = begins.find((step) => this.toolsOf(toolOf).includes(step));
      if (first === undefined) continue;
      const alone = others.filter((tool) => here.has(tool));
      return { first, toolOf, others, alone, emptiesLoop: wires.some((edge) => isLoopBodyEdge(edge, loops)) };
    }
    return null;
  }
}

const isLoop = (node: DagNode): node is DagForEachNode | DagWhileNode =>
  node.kind === 'forEach' || node.kind === 'while';

const nodesIn = (plan: DagPlan): DagNode[] =>
  plan.nodes.flatMap((node) => [node, ...childPlans(node).flatMap(nodesIn)]);
