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

/** Each tool that is no step of `plan`, with the agents that have it; `lost` is what {@link lostTools} answers. */
export function onlyTools(ir: Drawn, plan: DagPlan, lost: LostTools[]): Map<string, string[]> {
  const wires = toolWiresOf(ir, plan);
  if (wires.length === 0) return new Map();
  const steps = new Set(nodesIn(plan).map(({ id }) => id));
  const lacks = new Map(
    lost.map(({ agent, steps: led, inLoop, astray }) => [
      agent,
      new Set([...led, ...inLoop, ...(astray?.others ?? [])]),
    ]),
  );
  const holders = new Map<string, string[]>();
  for (const { source_node_id: agent, target_node_id: tool } of wires) {
    if (steps.has(tool) || lacks.get(agent)?.has(tool)) continue;
    const known = holders.get(tool);
    if (!known) holders.set(tool, [agent]);
    else if (!known.includes(agent)) known.push(agent);
  }
  return holders;
}

/** Each agent of `plan` that lacks a tool a wire of `ir` leads to. */
export function lostTools(ir: Drawn, plan: DagPlan): LostTools[] {
  const bound = toolWiresOf(ir, plan);
  if (bound.length === 0) return [];
  const drawing = new Drawing(
    ir.edges.filter((edge) => !isToolWire(edge)),
    new Map([...successorsOf(bound)].map(([agent, tools]) => [agent, [...new Set(tools)]])),
    new Set(nodesIn(plan).flatMap((node) => (isLoop(node) ? [node.id] : []))),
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

/** The first tool that keeps an agent from having any, as a way to it begins with that; null where only one that handles a failure lacks them. `plan` has each error output inside its step. */
export function toolNoAgentMayHave(plan: DagPlan, lost: LostTools[]): string | null {
  const astray = lost.filter((one) => one.astray);
  if (astray.length === 0) return null;
  const inFlow = ({ nodes }: DagPlan): string[] =>
    nodes.flatMap((node) => [node.id, ...(isLoop(node) ? inFlow(node.body) : [])]);
  const flow = new Set(inFlow(plan));
  return astray.find(({ agent }) => flow.has(agent))?.astray?.first ?? null;
}

/** One level of a plan: its steps, those each is led to from, and whether a step a loop should repeat is among them. */
interface Level {
  here: ReadonlySet<string>;
  before: Map<string, string[]>;
  emptiesLoop: boolean;
}

/** What is read once, however many agents ask: a drawing may hold hundreds of them. */
class Drawing {
  private readonly steps: ReadonlySet<string>;
  /** The steps the main wires come from, by the one they lead to. */
  private readonly before: ReadonlyMap<string, string[]>;
  /** The steps each loop repeats first. */
  private readonly repeated: ReadonlyMap<string, string[]>;
  /** An agent each tool is one of. */
  private readonly holders: ReadonlyMap<string, string>;
  private readonly levels = new Map<DagPlan, Level>();

  constructor(
    flow: IREdge[],
    private readonly tools: ReadonlyMap<string, string[]>,
    loops: ReadonlySet<string>,
  ) {
    const main = flow.filter((edge) => edgePortType(edge) === MAIN_PORT_TYPE);
    this.steps = new Set(flow.flatMap((edge) => [edge.source_node_id, edge.target_node_id]));
    this.before = successorsOf(
      main.map((edge) => ({
        ...edge,
        source_node_id: edge.target_node_id,
        target_node_id: edge.source_node_id,
      })),
    );
    this.repeated = successorsOf(main.filter((edge) => isLoopBodyEdge(edge, loops)));
    this.holders = new Map([...tools].flatMap(([agent, own]) => own.map((tool) => [tool, agent] as const)));
  }

  toolsOf(step: string): string[] {
    return this.tools.get(step) ?? [];
  }

  /** What `node` lacks of its tools in `scope`, where the levels around it have `taken` theirs; null for nothing. */
  lackedBy(node: DagNode, scope: DagPlan, taken: ReadonlySet<string>[]): LostTools | null {
    if (node.kind !== 'agent') return null;
    const tools = this.toolsOf(node.id);
    const isTaken = (tool: string): boolean => taken.some((steps) => steps.has(tool));
    const none = node.tools.length === 0;
    const lacks = none ? tools : tools.filter(isTaken);
    if (lacks.length === 0) return null;
    const noSteps = lacks.filter((tool) => !this.steps.has(tool));
    const others = noSteps.filter((tool) => !isTaken(tool));
    return {
      agent: node.id,
      steps: lacks.filter((tool) => this.steps.has(tool)),
      inLoop: noSteps.filter(isTaken),
      astray: none ? this.astray(node.id, scope, others) : null,
    };
  }

  /** A tool is no start of a flow, so nothing that only it leads to is told apart: not a loop's steps, nor an agent's tools. */
  private astray(agent: string, scope: DagPlan, others: string[]): Astray | null {
    const { here, before, emptiesLoop } = this.levelOf(scope);
    const begins = [...reachable([agent], before)].filter((step) => !before.has(step));
    const own = new Set(this.toolsOf(agent));
    const ownFirst = begins.find((step) => own.has(step));
    const first = ownFirst ?? begins.find((step) => this.holders.has(step));
    if (first === undefined) return null;
    const toolOf = ownFirst === undefined ? this.holders.get(first)! : agent;
    return { first, toolOf, others, alone: others.filter((tool) => here.has(tool)), emptiesLoop };
  }

  private levelOf(scope: DagPlan): Level {
    const known = this.levels.get(scope);
    if (known) return known;
    const here = new Set(scope.nodes.map(({ id }) => id));
    const before = new Map<string, string[]>();
    for (const step of here) {
      const from = this.before.get(step)?.filter((id) => here.has(id)) ?? [];
      if (from.length > 0) before.set(step, from);
    }
    const emptiesLoop = [...here].some((id) => this.repeated.get(id)?.some((step) => here.has(step)));
    const level = { here, before, emptiesLoop };
    this.levels.set(scope, level);
    return level;
  }
}

const isLoop = (node: DagNode): node is DagForEachNode | DagWhileNode =>
  node.kind === 'forEach' || node.kind === 'while';

const nodesIn = (plan: DagPlan): DagNode[] =>
  plan.nodes.flatMap((node) => [node, ...childPlans(node).flatMap(nodesIn)]);
