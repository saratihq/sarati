import { DomainError } from '../common/domain-error';
import type { AgentProvider, DagAgentTool } from '../runtime/agent';
import { edgePortType, MAIN_PORT_TYPE, type IREdge, type IRNode, type WorkflowIR } from '../ir/models';
import {
  type DagAgentNode,
  type DagCallWorkflowNode,
  type DagReplyNode,
  type DagForEachNode,
  type DagNode,
  type DagPlan,
  type DagSwitchNode,
  type DagWhileNode,
  errorPortOf,
  type Guard,
  scopeStart,
} from '../runtime/dag-plan';
import { PlanRoom, PlanTooLarge } from '../runtime/plan-size';
import { itemVarOf, VARS_NAME } from '../runtime/run-names';
import { isRecord } from '../common/json-util';
import { nameSaid } from '../common/said';
import { cutText } from '../common/whole-json';
import { toDagCodeNode } from './code-node';
import { assertStepKeyId } from './step-key-id';
import { readFromRun } from './vars-ref';
import {
  INTERNAL_ACTION_TYPE,
  PUBLIC_ACTION_TYPE,
  compileIfCondition,
  compileNativeCondition,
  isCodeNode,
  isIfNode,
  isReplyNode,
  isTriggerNode,
  makeTranslator,
  mapNode,
  retryPolicyOf,
} from './compile-ir';

/**
 * The ONE compiler (slice 4) — lowers a `WorkflowIR` to a flat, deterministically
 * topo-sorted `DagPlan` where each node records its incoming `(source, port)` guards, so fan-in /
 * reconvergence / diamonds all work. Per-node payloads reuse `compile-ir.ts`'s helpers, so a node
 * compiles identically regardless of graph structure. Nested sub-graphs (error lanes, loop bodies,
 * agent tools) are peeled by `buildScopedDag` and compiled recursively. Unmapped types and cycles
 * are hard errors.
 */

// Structured loop node (slice 6 items-mode; while-mode). Its outgoing main edges
// split by `source_port`: BODY (0) feeds the per-round sub-graph, AFTER (1) is the continuation —
// mirroring IF's 0=then / 1=else convention, which the client builds to.
const ORCHESTR_LOOP = 'orchestr:loop';
const LOOP_BODY_PORT = 0;
const LOOP_AFTER_PORT = 1;

// IF generalized to N ways: an ordered `cases` array, first match wins. `source_port: i` is case
// `i`'s output and `source_port: cases.length` the default — flat, like IF (no nested scope).
const ORCHESTR_SWITCH = 'orchestr:switch';

// Durable tool-calling node. Its tools are the edges leaving it on `port_type: 'tool'`
// (invariant #14), peeled below out of the structural main flow onto the agent step's `tools[]`.
const ORCHESTR_AGENT = 'orchestr:agent';
export const AGENT_TOOL_PORT_TYPE = 'tool';
/** Error output: edges leaving a node on this lane. */
const ERROR_PORT_TYPE = 'error';
/** The lanes this compiler routes — an edge on any other lane reaches no step at all. */
export const ROUTED_PORT_TYPES: ReadonlySet<string> = new Set([
  MAIN_PORT_TYPE,
  ERROR_PORT_TYPE,
  AGENT_TOOL_PORT_TYPE,
]);
const ORCHESTR_CALL_WORKFLOW = 'orchestr:call_workflow';
const DEFAULT_AGENT_MAX_STEPS = 25;
// The hard loop cap must itself be capped — an unbounded `max_steps` is a fan-out vector, since
// each sub-workflow tool call spawns a nested run.
const MAX_AGENT_MAX_STEPS = 100;
const DEFAULT_AGENT_MODEL = { provider: 'claude' as AgentProvider, model: 'claude-opus-4-8' };
const AGENT_PROVIDERS: ReadonlySet<AgentProvider> = new Set(['openai', 'claude', 'gemini', 'mistral']);

/** The provider an AI Agent step's model calls — the default when it names none; null for any other step, or a model this compiler refuses. */
export function agentModelProvider(node: { node_type: unknown; parameters?: unknown }): AgentProvider | null {
  if (node.node_type !== ORCHESTR_AGENT) return null;
  const raw = isRecord(node.parameters) ? node.parameters.model : undefined;
  if (raw === undefined || raw === null) return DEFAULT_AGENT_MODEL.provider;
  const provider = isRecord(raw) ? raw.provider : undefined;
  return AGENT_PROVIDERS.has(provider as AgentProvider) ? (provider as AgentProvider) : null;
}

/** The single loop-type predicate (mirrors `isIfNode`); the loop is a structured node with a nested body. */
export function isLoopNode(node: IRNode): boolean {
  return node.node_type === ORCHESTR_LOOP;
}

/** Whether a main `edge` leads into the body of one of the loops `loopIds`, not on from it. */
export function isLoopBodyEdge(edge: IREdge, loopIds: ReadonlySet<string>): boolean {
  return loopIds.has(edge.source_node_id) && edge.source_port === LOOP_BODY_PORT;
}

/** `ir` with no error output wired, so that no step has an error path of its own. */
export function withoutErrorOutputs(ir: WorkflowIR): WorkflowIR {
  return { ...ir, edges: ir.edges.filter((e) => edgePortType(e) !== ERROR_PORT_TYPE) };
}

/** The single agent-type predicate (mirrors `isIfNode`); its tools peel from `port_type:'tool'` edges. */
function isAgentNode(node: IRNode): boolean {
  return node.node_type === ORCHESTR_AGENT;
}

/** Which driver a loop uses: `items` (default) or `while`; an unknown mode fails loud. */
function loopModeOf(node: IRNode): 'items' | 'while' {
  const mode = node.parameters.mode;
  if (mode === undefined || mode === null || mode === 'items') return 'items';
  if (mode === 'while') return 'while';
  const shown = typeof mode === 'string' ? mode : typeof mode;
  throw new Error(`Loop "${node.name}" has an unknown mode "${shown}" — expected "items" or "while"`);
}

/** The single switch-type predicate (mirrors `isIfNode`); a flat N-way router, no nested scope. */
export function isSwitchNode(node: IRNode): boolean {
  return node.node_type === ORCHESTR_SWITCH;
}

/**
 * Compile a `WorkflowIR` to a flat `DagPlan`.
 * @param enclosingWorkflowId Id of the workflow being compiled — a `orchestr:call_workflow` tool
 *   pointing at it is a hard error; undefined skips the check.
 * @param room What the plan may come to, past which it is refused before its copies are made; null for any size.
 * @param errorOutputs `lanes` is the rule before the one there is now, for a version `paths` refuses ({@link compileForRun}); `ownLanes` is that rule for what it takes, with a handler only where its own step fails.
 */
export function compileWorkflowIrDag(
  ir: WorkflowIR,
  enclosingWorkflowId?: string,
  room: PlanRoom | null = new PlanRoom(),
  errorOutputs: ErrorOutputs = 'paths',
): DagPlan {
  const { plan, refusal } = compileOnce(ir, enclosingWorkflowId, room, errorOutputs);
  if (!plan) throw refusal;
  return plan;
}

/** What an error output becomes: a plan of its own inside the step that fails, after which the run ends (`lanes`), or a path of the flow like any other. */
export type ErrorOutputs = 'lanes' | 'ownLanes' | 'paths';

/** A step with the values a run fills references in. */
export interface FilledIn {
  node: IRNode;
  values: unknown[];
}

/** What compiling a document once finds out. */
export interface CompiledOnce {
  /** Null where it is refused, for `refusal`. */
  plan: DagPlan | null;
  refusal: unknown;
  /** Each step with the values it fills in, also where only what one of them says is refused; null where the drawing is. */
  filled: FilledIn[] | null;
  /** Whether the drawing is refused for what it comes to. */
  tooLarge: boolean;
}

/** {@link compileWorkflowIrDag}, with what else it finds out on the way. */
export function compileOnce(
  ir: WorkflowIR,
  enclosingWorkflowId: string | undefined,
  room: PlanRoom | null,
  errorOutputs: ErrorOutputs,
): CompiledOnce {
  const values = new Map<IRNode, unknown[]>();
  const said: unknown[] = [];
  // What a step says decides nothing about the drawing, so its refusal can wait until all of it is read.
  const orLater = <T>(read: () => T, otherwise: T): T => {
    if (said.length > 0) return otherwise;
    try {
      return read();
    } catch (err) {
      said.push(err);
      return otherwise;
    }
  };
  const seen = (node: IRNode, translate: Translate): Translate => {
    const ofStep = values.get(node) ?? [];
    values.set(node, ofStep);
    return (value) => {
      ofStep.push(value);
      return orLater(() => translate(value), value);
    };
  };
  const callsOther = (node: IRNode): void =>
    orLater(() => assertCallsOther(node, enclosingWorkflowId), undefined);
  try {
    const plan = compileDrawing(ir, room, errorOutputs, seen, callsOther);
    const filled = stepsOf(ir).map((node) => ({ node, values: values.get(node) ?? [] }));
    return { plan: said.length > 0 ? null : plan, refusal: said[0], filled, tooLarge: false };
  } catch (err) {
    const refusal = said.length > 0 ? said[0] : err;
    return { plan: null, refusal, filled: null, tooLarge: err instanceof PlanTooLarge };
  }
}

type Translate = (value: unknown) => unknown;

function compileDrawing(
  ir: WorkflowIR,
  room: PlanRoom | null,
  errorOutputs: ErrorOutputs,
  seen: (node: IRNode, translate: Translate) => Translate,
  callsOther: (node: IRNode) => void,
): DagPlan {
  for (const node of ir.nodes) assertStepKeyId(node.id);
  const byId = new Map(ir.nodes.map((n) => [n.id, n]));
  const nameToId = new Map(ir.nodes.map((n) => [n.name, n.id]));
  const triggerIds = new Set(ir.nodes.filter(isTriggerNode).map((n) => n.id));
  // Original IR order — the load-bearing tie-break for the Kahn topo sort below.
  const irIndex = new Map(ir.nodes.map((n, i) => [n.id, i] as const));

  const mainEdges = ir.edges.filter(
    (e) => edgePortType(e) === MAIN_PORT_TYPE && byId.has(e.source_node_id) && byId.has(e.target_node_id),
  );

  // First main upstream per node — the `$json` referent, skipping IF/SWITCH (pure routers,
  // no data output) so `$json` inside a branch resolves to the nearest real data producer.
  const upstreamOf = new Map<string, string>();
  for (const e of mainEdges) {
    if (!upstreamOf.has(e.target_node_id)) upstreamOf.set(e.target_node_id, e.source_node_id);
  }
  const jsonReferent = (nodeId: string): string | undefined => {
    let current = upstreamOf.get(nodeId);
    for (let hops = 0; current !== undefined && hops < ir.nodes.length; hops++) {
      const upstreamNode = byId.get(current);
      if (!upstreamNode || (!isIfNode(upstreamNode) && !isSwitchNode(upstreamNode))) return current;
      current = upstreamOf.get(current);
    }
    return current;
  };

  const skipped = (id: string): boolean => triggerIds.has(id);
  const real = ir.nodes.filter((n) => !skipped(n.id));
  const realEdges = mainEdges.filter((e) => !skipped(e.source_node_id) && !skipped(e.target_node_id));
  assertNoCycle(real, realEdges, byId);
  const errorEdges = ir.edges.filter(
    (e) =>
      edgePortType(e) === ERROR_PORT_TYPE &&
      byId.has(e.source_node_id) &&
      byId.has(e.target_node_id) &&
      !skipped(e.source_node_id) &&
      !skipped(e.target_node_id),
  );
  const toolEdges = ir.edges.filter((e) => bindsTool(e, byId));
  const translatorFor = (node: IRNode): Translate =>
    seen(
      node,
      makeTranslator(nameToId, triggerIds, jsonReferent(node.id), (text) => readFromRun(text, node)),
    );
  const lowering = lowerOnce(translatorFor, callsOther, room, errorOutputs);

  return buildScopedDag(
    ir.name || 'workflow',
    real,
    realEdges,
    errorEdges,
    toolEdges,
    byId,
    irIndex,
    lowering,
    mainEdges.filter((e) => skipped(e.source_node_id)).map((e) => e.target_node_id),
  );
}

/** Refuses the step `id`, called `name`, which no agent can have as a tool. */
export class ToolInTheFlow extends Error {
  constructor(
    readonly id: string,
    name: string,
  ) {
    super(`"${name}" can't be an agent's tool: it is a step of the flow too. Give the agent its own copy.`);
  }
}

/** Whether `edge` binds its target to an agent as a tool (invariant #14); a trigger's never does. */
function bindsTool(edge: IREdge, byId: ReadonlyMap<string, IRNode>): boolean {
  if (edgePortType(edge) !== AGENT_TOOL_PORT_TYPE) return false;
  const [from, to] = [byId.get(edge.source_node_id), byId.get(edge.target_node_id)];
  return !!from && !!to && !isTriggerNode(from) && !isTriggerNode(to) && isAgentNode(from);
}

/** A workflow document, whole or not. */
export interface Doc {
  nodes?: unknown;
  edges?: unknown;
}

const recordsIn = (list: unknown): unknown[] => (Array.isArray(list) ? list.filter(isRecord) : []);
const stepsOf = (ir: Doc): IRNode[] => recordsIn(ir.nodes) as IRNode[];

/** Each step of a document with the values a run fills references in, as compiling it hands them on; {@link filledOneByOne} for one that can't be compiled. */
export function valuesFilledIn(ir: Doc): FilledIn[] {
  let tooLarge = false;
  for (const errorOutputs of ['paths', 'lanes'] as const) {
    const once = compileOnce(ir as WorkflowIR, undefined, new PlanRoom(), errorOutputs);
    if (once.filled) return once.filled;
    tooLarge = once.tooLarge;
  }
  return filledOneByOne(ir, tooLarge);
}

/** {@link valuesFilledIn} of a document whose drawing is refused: each step on its own, but for those that can't be compiled so. Of one `tooLarge` for a run, a tool as the step it may be as well: no value a run fills is missed, though one it doesn't may be among them. */
export function filledOneByOne(ir: Doc, tooLarge: boolean): FilledIn[] {
  const nodes = stepsOf(ir);
  const filled = new Map<IRNode, unknown[]>();
  const recorderFor = (node: IRNode): Translate => {
    const values = filled.get(node) ?? [];
    filled.set(node, values);
    return (value) => {
      values.push(value);
      return value;
    };
  };
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const toolEdges = (recordsIn(ir.edges) as IREdge[]).filter((e) => bindsTool(e, byId));
  const tools = new Set(toolEdges.map((e) => e.target_node_id));
  const lowering = lowerOnce(recorderFor, () => undefined, null, 'paths');
  return nodes.flatMap((node) => {
    // Nothing of these two is filled, and a Code step's text would be translated for nothing.
    if (isTriggerNode(node) || isCodeNode(node)) return [{ node, values: [] }];
    const isTool = tools.has(node.id);
    const asTool = isTool && lowers(() => lowering.tool(node));
    const asStep = (!isTool || tooLarge) && lowers(() => lowering.step(node, []));
    return asTool || asStep ? [{ node, values: filled.get(node) ?? [] }] : [];
  });
}

function lowers(lower: () => unknown): boolean {
  try {
    lower();
    return true;
  } catch {
    return false;
  }
}

/** What a sentence calls a step, whose name in a hand-written document may be no text. */
export const calledSaid = ({ id, name }: { id: string; name: unknown }): string =>
  nameSaid(typeof name === 'string' && name ? name : id);

/** `node` as a step is built from it: in a hand-written document its name may be no text, and one without settings is refused in words. */
function readable(node: IRNode): IRNode {
  if ((node.parameters ?? null) === null) {
    throw new DomainError(
      `The step "${calledSaid(node)}" has no "parameters". Add its settings there, or {} if it has none.`,
      400,
      { node_id: node.id },
    );
  }
  return typeof (node.name ?? '') === 'string' ? node : { ...node, name: node.id };
}

/** What each step and agent tool compiles to, wherever in the plan it stands. */
interface Lowering {
  step(node: IRNode, guards: Guard[]): DagNode;
  tool(node: IRNode): DagAgentTool;
  /** Compiles a scope that stands inside another, if there is room. */
  inside(scope: () => DagPlan): DagPlan;
  room: PlanRoom | null;
  errorOutputs: ErrorOutputs;
}

// Error lanes repeat every step they share, so each is worked out once and only its own guards, body, tools and lane differ.
function lowerOnce(
  translatorFor: (node: IRNode) => Translate,
  callsOther: (node: IRNode) => void,
  room: PlanRoom | null,
  errorOutputs: ErrorOutputs,
): Lowering {
  const steps = new Map<IRNode, DagNode>();
  const tools = new Map<IRNode, DagAgentTool>();
  return {
    step(node, guards) {
      let known = steps.get(node);
      if (!known) {
        const read = readable(node);
        known = {
          ...buildDagNode(read, translatorFor(node), []),
          ...(read.name ? { name: read.name } : {}),
        };
        callsOther(node);
        steps.set(node, known);
      }
      return { ...known, guards };
    },
    tool(node) {
      let known = tools.get(node);
      if (!known) {
        known = buildAgentTool(readable(node), translatorFor(node));
        callsOther(node);
        tools.set(node, known);
      }
      return { ...known };
    },
    inside: (scope) => (room ? room.inside(scope) : scope()),
    room,
    errorOutputs,
  };
}

/** Adjacency map source → targets, over the given edge set. */
export function successorsOf(edges: IREdge[]): Map<string, string[]> {
  const succ = new Map<string, string[]>();
  for (const e of edges) addTarget(succ, e);
  return succ;
}

function addTarget(targets: Map<string, string[]>, edge: IREdge): void {
  const known = targets.get(edge.source_node_id);
  if (known) known.push(edge.target_node_id);
  else targets.set(edge.source_node_id, [edge.target_node_id]);
}

/** Breadth-first reachable set from `starts` over an adjacency map (starts included), going no further from one that is `closed`. */
export function reachable(
  starts: string[],
  succ: Map<string, string[]>,
  closed?: (id: string) => boolean,
): Set<string> {
  const seen = new Set<string>(starts);
  for (const id of seen) {
    if (closed?.(id)) continue;
    for (const next of succ.get(id) ?? []) seen.add(next);
  }
  return seen;
}

/** The steps of one cycle reachable from `starts`, in wire order, or null. */
function cycleFrom(starts: string[], succ: Map<string, string[]>): string[] | null {
  const settled = new Set<string>();
  for (const start of starts) {
    const path = [start];
    while (path.length > 0) {
      const at = path[path.length - 1]!;
      const next = (succ.get(at) ?? []).find((id) => !settled.has(id));
      if (next === undefined) settled.add(path.pop()!);
      else if (path.includes(next)) return path.slice(path.indexOf(next));
      else path.push(next);
    }
  }
  return null;
}

/** The shortest way from one of `starts` to `target`, both included; empty when none leads there. */
function wayTo(target: string, starts: string[], succ: Map<string, string[]>): string[] {
  const cameFrom = new Map<string, string | null>(starts.map((id) => [id, null]));
  for (const id of cameFrom.keys()) {
    if (id === target) break;
    for (const next of succ.get(id) ?? []) if (!cameFrom.has(next)) cameFrom.set(next, id);
  }
  const way: string[] = [];
  for (let at = cameFrom.has(target) ? target : null; at !== null; at = cameFrom.get(at) ?? null)
    way.unshift(at);
  return way;
}

/** Steps as their author reads them: every name, in wire order. */
function wayText(ids: string[], byId: Map<string, IRNode>): string {
  return ids.map((id) => `"${byId.get(id)?.name ?? id}"`).join(' → ');
}

/** The last step of `way` that is left by its error output, or null. */
function lastFailureOn(way: string[], errorEdges: IREdge[]): string | null {
  const failing = way.filter((from, i) =>
    errorEdges.some((e) => e.source_node_id === from && e.target_node_id === way[i + 1]),
  );
  return failing.at(-1) ?? null;
}

/** What to do about the wire `from` → `to` that leads out of the body of `loop` and back to it. */
function backToLoopAdvice(loop: string, [from, to]: readonly string[], byId: Map<string, IRNode>): string {
  const [named, start, end] = [loop, from!, to!].map((id) => wayText([id], byId));
  return `Loop ${named} repeats its body by itself — remove the wire from ${start} to ${to === loop ? 'it' : end}.`;
}

/** The wire of a cycle that leaves the body of `loop`: the first after it to a step that comes before the loop, or to the loop. */
function leavingBody(
  loop: string,
  back: string[],
  entries: readonly string[],
  fullSucc: Map<string, string[]>,
): string[] {
  const at = back.indexOf(loop);
  const round = [...back.slice(at + 1), ...back.slice(1, at + 1)];
  const before = reachable(
    entries.filter((id) => id !== loop),
    fullSucc,
    (id) => id === loop,
  );
  const out = round.findIndex((id, i) => i > 0 && (id === loop || before.has(id)));
  return round.slice(out - 1, out + 1);
}

function assertNoCycle(nodes: IRNode[], mainEdges: IREdge[], byId: Map<string, IRNode>): void {
  const cycle = cycleFrom(
    nodes.map((n) => n.id),
    successorsOf(mainEdges),
  );
  if (!cycle) return;
  const around = [...cycle, cycle[0]!];
  const loop = cycle.find(
    (id, i) =>
      isLoopNode(byId.get(id)!) &&
      mainEdges.some(
        (e) =>
          e.source_node_id === id && e.source_port === LOOP_BODY_PORT && e.target_node_id === around[i + 1],
      ),
  );
  throw new DomainError(
    `These steps form a cycle: ${wayText(around, byId)}. ` +
      (loop
        ? `Loop ${wayText([loop], byId)} repeats its body by itself — leave the last step of the body unconnected.`
        : 'A run only moves forward — to repeat steps, put them in the body of a Loop.'),
    400,
    { node_id: cycle[0] },
  );
}

/** The steps of an error output, with the wires between them. */
interface Lane {
  starts: string[];
  nodes: IRNode[];
  main: IREdge[];
  error: IREdge[];
  tool: IREdge[];
  /** How many steps it puts in the plan at least, and how many wires that lead to one. */
  steps: number;
  wires: number;
}

/** Some loops for each step of a scope, a bit each: a word per step for the first 32 loops, then one per step for the next 32. */
type LoopsAt = Uint32Array;

/** For each step the loops of `from` that lead to it, each going no further at a step that stops it. */
function follow(from: LoopsAt, next: ReadonlyArray<readonly number[]>, stops: LoopsAt): LoopsAt {
  const size = next.length;
  const at = new Uint32Array(from.length);
  // A ring in which a step waits again only for loops that are new to it: each loop goes along each wire once at most.
  const waiting = new Uint32Array(size);
  for (let word = 0; word < from.length; word += size) {
    const closed = stops.slice(word, word + size);
    const open = from.slice(word, word + size).map((loops, step) => loops & ~closed[step]!);
    let [first, count] = [0, 0];
    for (let step = 0; step < size; step++) if (open[step] !== 0) waiting[count++] = step;
    while (count > 0) {
      const step = waiting[first]!;
      const loops = open[step]!;
      first = (first + 1) % size;
      count--;
      open[step] = 0;
      closed[step] = closed[step]! | loops;
      at[word + step] = at[word + step]! | loops;
      for (const to of next[step]!) {
        const more = loops & ~closed[to]!;
        if (more === 0) continue;
        if (open[to] === 0) waiting[(first + count++) % size] = to;
        open[to] = open[to]! | more;
      }
    }
  }
  return at;
}

/** The error wires a run follows: of those a saved drawing may hold, one that crosses the edge of a loop's body is none, nor is one from there back to the loop where a run comes to it without them: the next item comes anyway. */
function withinTheirLoops(
  scopeErr: IREdge[],
  nodes: IRNode[],
  scopeMain: IREdge[],
  mainOnly: IREdge[],
  scopeTool: IREdge[],
  bodyStartsByLoop: Map<string, string[]>,
  entries: readonly string[],
): IREdge[] {
  if (scopeErr.length === 0 || bodyStartsByLoop.size === 0) return scopeErr;
  const size = nodes.length;
  const steps = new Map(nodes.map(({ id }, i) => [id, i]));
  const loops = new Map([...bodyStartsByLoop.keys()].map((id, i) => [id, i]));
  const words = Array.from({ length: Math.ceil(loops.size / 32) }, (_, i) => i * size);
  const none = (): LoopsAt => new Uint32Array(words.length * size);
  const add = (to: LoopsAt, id: string, loop: number): void => {
    const at = (loop >> 5) * size + steps.get(id)!;
    to[at] = to[at]! | (1 << (loop & 31));
  };
  const has = (loopsAt: LoopsAt, id: string, loop: number): boolean =>
    ((loopsAt[(loop >> 5) * size + steps.get(id)!]! >>> (loop & 31)) & 1) === 1;
  const withAllAt = (loopsAt: LoopsAt, ids: Iterable<string>): LoopsAt => {
    const more = loopsAt.slice();
    for (const id of ids) {
      const step = steps.get(id);
      if (step !== undefined) for (const word of words) more[word + step] = ~0;
    }
    return more;
  };
  const nextBy = (edges: IREdge[]): number[][] => {
    const next = nodes.map((): number[] => []);
    for (const e of edges) next[steps.get(e.source_node_id)!]!.push(steps.get(e.target_node_id)!);
    return next;
  };

  const starts = new Set([...bodyStartsByLoop.values()].flat());
  const rootsWith = (errors: IREdge[]): string[] => {
    const led = new Set([...mainOnly, ...errors].map((e) => e.target_node_id));
    return nodes.map((n) => n.id).filter((id) => !led.has(id) && !starts.has(id));
  };
  const itself = none();
  const intoBodies = none();
  for (const [id, loop] of loops) {
    add(itself, id, loop);
    for (const first of bodyStartsByLoop.get(id)!) add(intoBodies, first, loop);
  }
  const past = follow(itself, nextBy(mainOnly), none());

  const fullNext = nextBy([...scopeMain, ...scopeErr, ...scopeTool]);
  const inside = follow(intoBodies, fullNext, past);
  const before = follow(withAllAt(none(), [...entries, ...rootsWith(scopeErr)]), fullNext, inside);
  const isIdle = ({ source_node_id: from, target_node_id: to }: IREdge): boolean => {
    const loop = loops.get(to);
    return loop !== undefined && has(before, to, loop) && has(inside, from, loop);
  };
  const followed = scopeErr.filter((e) => !isIdle(e));

  const outside = reachable(rootsWith(followed), successorsOf(mainOnly));
  const followedNext = nextBy([...scopeMain, ...followed, ...scopeTool]);
  const around = follow(intoBodies, followedNext, withAllAt(past, outside));
  const isWithin = ({ source_node_id, target_node_id }: IREdge): boolean => {
    const [from, to] = [steps.get(source_node_id)!, steps.get(target_node_id)!];
    return words.every((word) => around[word + from] === around[word + to]);
  };
  const within = new Set(followed.filter(isWithin));
  // Where none is left that leads to a step, all stay: such a drawing is refused, and its step never starts by itself.
  const ledStill = [...mainOnly, ...within, ...scopeTool].map((e) => e.target_node_id);
  const still = new Set([...entries, ...starts, ...ledStill]);
  return followed.filter((e) => within.has(e) || !still.has(e.target_node_id));
}

/** Refuses an error output that leads back to its own step; `elsewhere` are the steps judged with another scope. */
function assertNoFailureCycle(
  errorEdges: IREdge[],
  scopeErr: IREdge[],
  elsewhere: (id: string) => boolean,
  bodyEdges: IREdge[],
  fullSucc: Map<string, string[]>,
  byId: Map<string, IRNode>,
  entries: readonly string[],
): void {
  for (const [srcId, starts] of successorsOf(errorEdges)) {
    if (elsewhere(srcId)) continue;
    const way = wayTo(srcId, starts, fullSucc);
    if (way.length === 0) continue;
    const back = [srcId, ...way];
    const intoBody = back.findIndex((from, i) =>
      bodyEdges.some((e) => e.source_node_id === from && e.target_node_id === back[i + 1]),
    );
    const toLoop = back.slice(0, intoBody + 1);
    const loop = toLoop.at(-1);
    throw new DomainError(
      `The error output of ${wayText([srcId], byId)} leads back to it, which makes a cycle: ${wayText(back, byId)}. ` +
        (loop === undefined || lastFailureOn(toLoop, scopeErr) === null
          ? 'To try a step again, set its Retry on failure instead.'
          : backToLoopAdvice(loop, leavingBody(loop, back, entries, fullSucc), byId)),
      400,
      { node_id: srcId },
    );
  }
}

/**
 * Compile ONE scope (the top-level flow, or a peeled sub-graph) into a `DagPlan`, recursing into
 * each nested sub-graph so lanes and bodies may nest arbitrarily. A sub-graph is what its entry
 * reaches MINUS anything already in the parent flow — it never steals a shared node, and
 * reconverging back into the main flow is a hard error. `entries` are the steps the scope's first wires lead to:
 * the trigger's, a loop's into its body, an error output's.
 */
function buildScopedDag(
  id: string,
  nodes: IRNode[],
  mainEdges: IREdge[],
  errorEdges: IREdge[],
  toolEdges: IREdge[],
  byId: Map<string, IRNode>,
  irIndex: Map<string, number>,
  lowering: Lowering,
  entries: readonly string[],
): DagPlan {
  const present = new Set(nodes.map((n) => n.id));
  const scopeMain = mainEdges.filter((e) => present.has(e.source_node_id) && present.has(e.target_node_id));
  const scopeErr = errorEdges.filter((e) => present.has(e.source_node_id) && present.has(e.target_node_id));
  // Tool edges in THIS scope (invariant #14) — peeled below, so the target leaves the
  // structural flow entirely (never a standalone step, never reconverges).
  const scopeTool = toolEdges.filter((e) => present.has(e.source_node_id) && present.has(e.target_node_id));
  const toolTargets = new Set(scopeTool.map((e) => e.target_node_id));

  // ── Loop body edges (a loop node's `source_port: 0` outgoing main edges) ────────
  const loopIds = new Set(nodes.filter(isLoopNode).map((n) => n.id));
  const startsBody = (e: IREdge): boolean => isLoopBodyEdge(e, loopIds);
  const bodyEdges = scopeMain.filter(startsBody);
  const bodyStartsByLoop = successorsOf(bodyEdges);
  const allBodyStarts = new Set(bodyEdges.map((e) => e.target_node_id));

  // ── The parent (structural) flow: everything reachable WITHOUT descending a loop
  //    body port or an error edge. ─────────────────────────────────────────────────
  const mainOnly = scopeMain.filter((e) => !startsBody(e));
  // Sub-graph gathering follows main + error + tool edges, so a nested lane/agent inside a
  // body is pulled into that body and peeled by the recursion rather than orphaned.
  // `structuralSucc` stays main-only — the parent flow never descends an error edge.
  const fullSucc = successorsOf([...scopeMain, ...scopeErr, ...scopeTool]);
  const asPaths = lowering.errorOutputs === 'paths';
  // Gathered through a step of the flow around it, a sub-graph takes that step's own handler along.
  const gathered = (starts: string[], isAround: (id: string) => boolean): string[] => [
    ...reachable(starts, fullSucc, lowering.errorOutputs === 'ownLanes' ? isAround : undefined),
  ];
  const paths = asPaths
    ? withinTheirLoops(scopeErr, nodes, scopeMain, mainOnly, scopeTool, bodyStartsByLoop, entries)
    : [];
  const structuralMain = [...mainOnly, ...paths];
  const structuralSucc = successorsOf(structuralMain);
  const errorTargets = new Set((asPaths ? [] : scopeErr).map((e) => e.target_node_id));
  const hasStructPred = new Set(structuralMain.map((e) => e.target_node_id));
  // A body-start / error target / tool target belongs to its sub-graph, never a structural root.
  const mainRoots = nodes
    .map((n) => n.id)
    .filter(
      (nid) =>
        !hasStructPred.has(nid) && !errorTargets.has(nid) && !allBodyStarts.has(nid) && !toolTargets.has(nid),
    );
  const mainReachable = reachable(mainRoots, structuralSucc);

  // ── Peel loop bodies. Only STRUCTURAL loops of THIS scope peel here; a nested loop
  //    lands in its parent's body and is peeled when we recurse into it. ───────────
  const bodyIdsByLoop = new Map<string, Set<string>>();
  const allBodyLaneIds = new Set<string>();
  const behindBodies = new Set<string>();
  for (const [loopId, starts] of bodyStartsByLoop) {
    if (!mainReachable.has(loopId)) continue; // nested loop — peeled within its parent body
    for (const s of starts) {
      if (mainReachable.has(s)) {
        throw new Error(
          `Loop body must lead to dedicated steps, not one already in the main flow ("${byId.get(s)?.name ?? s}")`,
        );
      }
    }
    const isAround = (bid: string): boolean => mainReachable.has(bid) || bid === loopId;
    const bodyIds = new Set(gathered(starts, isAround).filter((bid) => !isAround(bid)));
    reachable(starts, fullSucc).forEach((bid) => behindBodies.add(bid));
    for (const bid of bodyIds) {
      if (allBodyLaneIds.has(bid)) {
        throw new Error(
          `Loop bodies overlap at "${byId.get(bid)?.name ?? bid}" — a step can belong to only one loop`,
        );
      }
      allBodyLaneIds.add(bid);
    }
    bodyIdsByLoop.set(loopId, bodyIds);
  }
  // A body must not merge back into the main flow: after-loop steps connect FROM the
  // loop's AFTER port, never from inside the body.
  for (const e of scopeMain) {
    if (allBodyLaneIds.has(e.source_node_id) && mainReachable.has(e.target_node_id)) {
      if (bodyIdsByLoop.get(e.target_node_id)?.has(e.source_node_id)) {
        const starts = bodyStartsByLoop.get(e.target_node_id)!;
        const way = [...wayTo(e.source_node_id, starts, fullSucc), e.target_node_id];
        const failing = lastFailureOn(way, scopeErr);
        if (failing !== null) {
          throw new DomainError(
            `The error output of ${wayText([failing], byId)} leads back to the loop it runs in: ${wayText(way.slice(way.indexOf(failing)), byId)}. ` +
              backToLoopAdvice(e.target_node_id, way.slice(-2), byId),
            400,
            { node_id: failing },
          );
        }
      }
      throw new Error(
        `Loop body must not merge back into the main flow ("${byId.get(e.target_node_id)?.name ?? e.target_node_id}") — connect after-loop steps to the loop's port ${LOOP_AFTER_PORT}`,
      );
    }
  }

  if (asPaths) {
    assertNoFailureCycle(
      paths,
      scopeErr,
      (srcId) => allBodyLaneIds.has(srcId),
      bodyEdges,
      fullSucc,
      byId,
      entries,
    );
  }

  // ── Peel error lanes (only edges whose SOURCE is a structural node of THIS scope —
  //    an error edge from inside a body is compiled with that body). ───────────────
  const hasLane = (srcId: string): boolean => mainReachable.has(srcId) || !behindBodies.has(srcId);
  const structErrorEdges = asPaths ? [] : scopeErr.filter((e) => hasLane(e.source_node_id));
  const structErrorTargets = [...new Set(structErrorEdges.map((e) => e.target_node_id))];
  for (const t of structErrorTargets) {
    if (mainReachable.has(t)) {
      throw new Error(
        `Error output must lead to a dedicated handler step, not one already in the main flow ("${byId.get(t)?.name ?? t}")`,
      );
    }
  }
  const errorLaneIds = new Set(
    [...reachable(structErrorTargets, fullSucc)].filter(
      (eid) => !mainReachable.has(eid) && !allBodyLaneIds.has(eid),
    ),
  );

  // ── Peel agent tools (invariant #14). Only STRUCTURAL agents of THIS scope bind here;
  //    a tool target must be dedicated, like a loop body / error lane. ──────────────
  const toolTargetsByAgent = new Map<string, string[]>();
  const allToolLaneIds = new Set<string>();
  const refuseTool = (id: string): never => {
    throw new ToolInTheFlow(id, byId.get(id)?.name ?? id);
  };
  for (const e of scopeTool) {
    const [agent, target] = [e.source_node_id, e.target_node_id];
    if (!mainReachable.has(agent)) {
      // Nested, and peeled in its own scope; or behind a tool the flow begins with, where as lanes it runs without its tools.
      if (asPaths && !allBodyLaneIds.has(agent)) {
        refuseTool([...toolTargets].find((id) => reachable([id], fullSucc).has(agent)) ?? target);
      }
      continue;
    }
    if (mainReachable.has(target) || allBodyLaneIds.has(target) || errorLaneIds.has(target))
      refuseTool(target);
    addTarget(toolTargetsByAgent, e);
    allToolLaneIds.add(target);
  }
  // A bound tool is a LEAF (invariant #14). The tool peel binds only the leaf, so an outgoing
  // main/error edge would orphan its target into an unconditional DAG root that fires detached
  // from the agent — reject it here rather than silently sweep it in.
  for (const e of [...scopeMain, ...scopeErr]) {
    if (allToolLaneIds.has(e.source_node_id)) {
      const toolName = byId.get(e.source_node_id)?.name ?? e.source_node_id;
      throw new DomainError(
        `Agent tool "${toolName}" cannot have an outgoing ${edgePortType(e)} edge — a tool is a leaf whose output returns to the agent, not a step in the flow. Remove the edge.`,
      );
    }
  }

  // ── Flatten the structural flow (loops become forEach placeholders) ────────────
  const structuralIds = new Set(
    nodes
      .map((n) => n.id)
      .filter((nid) => !allBodyLaneIds.has(nid) && !errorLaneIds.has(nid) && !allToolLaneIds.has(nid)),
  );
  const structuralNodes = nodes.filter((n) => structuralIds.has(n.id));
  const structuralEdges = structuralMain.filter(
    (e) => structuralIds.has(e.source_node_id) && structuralIds.has(e.target_node_id),
  );
  const dag = flattenDag(id, structuralNodes, structuralEdges, byId, irIndex, lowering, entries);
  const nodeById = new Map(dag.nodes.map((n) => [n.id, n]));

  // ── Attach each loop's body sub-plan (recursively compiled; its roots ungated) ───
  for (const [loopId, bodyIds] of bodyIdsByLoop) {
    const loopNode = nodeById.get(loopId);
    if (!loopNode || (loopNode.kind !== 'forEach' && loopNode.kind !== 'while')) {
      throw new Error(`Loop node "${byId.get(loopId)?.name ?? loopId}" did not lower to a loop step`);
    }
    const bodyNodes = nodes.filter((n) => bodyIds.has(n.id));
    loopNode.body = lowering.inside(() =>
      buildScopedDag(
        `${id}#${loopId}:body`,
        bodyNodes,
        scopeMain,
        scopeErr,
        scopeTool,
        byId,
        irIndex,
        lowering,
        bodyStartsByLoop.get(loopId)!,
      ),
    );
  }

  // ── Attach each agent's bound tools (invariant #14) — the deferred tool-edge peel ──
  for (const [agentId, targets] of toolTargetsByAgent) {
    const agentNode = nodeById.get(agentId);
    if (!agentNode || agentNode.kind !== 'agent') {
      throw new Error(`Agent node "${byId.get(agentId)?.name ?? agentId}" did not lower to an agent step`);
    }
    agentNode.tools = targets.map((t) => lowering.tool(byId.get(t)!));
    // Names are already provider-legal; make the bound SET unique so no two tools collide.
    dedupeToolNames(agentNode.tools);
  }

  // ── Attach each source's error lane (recursively compiled; its roots ungated) ───
  const laneStartsBySource = successorsOf(structErrorEdges);
  // A lane holding its own source would peel the same lane again without end.
  const laned = (srcId: string): boolean => nodeById.has(srcId);
  assertNoFailureCycle(structErrorEdges, scopeErr, laned, bodyEdges, fullSucc, byId, entries);
  const failing = asPaths ? paths.filter((e) => nodeById.has(e.source_node_id)) : structErrorEdges;
  const canFail = [...successorsOf(failing).keys()].map((srcId) => {
    const source = nodeById.get(srcId);
    if (
      !source ||
      (source.kind !== 'action' &&
        source.kind !== 'code' &&
        source.kind !== 'agent' &&
        source.kind !== 'callWorkflow')
    ) {
      throw new Error(
        `Error output leaves "${byId.get(srcId)?.name ?? srcId}", which isn't a step in the main flow`,
      );
    }
    return source;
  });
  const errorSources = asPaths ? [] : canFail;
  // Sources wired to the same first steps share one lane: what is in it is gathered once.
  const lanes = new Map<string, Lane>();
  const isAroundLanes = (lid: string): boolean => mainReachable.has(lid) || allBodyLaneIds.has(lid);
  const laneOf = (starts: string[]): Lane => {
    const key = JSON.stringify(starts);
    const known = lanes.get(key);
    if (known) return known;
    const ids = new Set(gathered(starts, isAroundLanes).filter((lid) => errorLaneIds.has(lid)));
    const within = (e: IREdge): boolean => ids.has(e.source_node_id) && ids.has(e.target_node_id);
    const main = scopeMain.filter(within);
    const lane = {
      starts,
      nodes: nodes.filter((n) => ids.has(n.id)),
      main,
      error: scopeErr.filter(within),
      tool: scopeTool.filter(within),
      steps: [...ids].filter((lid) => !toolTargets.has(lid)).length,
      wires: main.filter((e) => !startsBody(e)).length,
    };
    lanes.set(key, lane);
    return lane;
  };
  let [steps, wires] = [0, 0];
  // All of them are counted before the first copy is made.
  const laneBySource = errorSources.map((source) => {
    const lane = laneOf(laneStartsBySource.get(source.id)!);
    lowering.room?.assertHolds((steps += lane.steps), (wires += lane.wires));
    return { source, lane };
  });
  for (const { source, lane } of laneBySource) {
    source.onErrorBranch = lowering.inside(() =>
      buildScopedDag(
        `${id}#${source.id}:error`,
        lane.nodes,
        lane.main,
        lane.error,
        lane.tool,
        byId,
        irIndex,
        lowering,
        lane.starts,
      ),
    );
  }

  return dag;
}

/**
 * Flatten a node/edge set into a `DagPlan`: attach each node's incoming `(source, port)` guards and
 * emit in deterministic Kahn topological order (tie-broken by IR index).
 */
function flattenDag(
  id: string,
  nodes: IRNode[],
  edges: IREdge[],
  byId: Map<string, IRNode>,
  irIndex: Map<string, number>,
  lowering: Lowering,
  entries: readonly string[],
): DagPlan {
  lowering.room?.take(nodes.length, edges.length);
  const present = new Set(nodes.map((n) => n.id));
  const guardsByTarget = new Map<string, Guard[]>();
  const indegree = new Map<string, number>(nodes.map((n) => [n.id, 0]));
  const adjacency = new Map<string, string[]>(nodes.map((n) => [n.id, []]));
  const normal = new Map<string, string[]>();

  for (const e of edges) {
    if (!present.has(e.source_node_id) || !present.has(e.target_node_id)) continue;
    const isError = edgePortType(e) === ERROR_PORT_TYPE;
    const guard: Guard = isError
      ? { source: errorPortOf(e.source_node_id), port: 0 }
      : { source: e.source_node_id, port: e.source_port };
    if (!isError) addTarget(normal, e);
    const existing = guardsByTarget.get(e.target_node_id);
    if (existing) existing.push(guard);
    else guardsByTarget.set(e.target_node_id, [guard]);
    adjacency.get(e.source_node_id)!.push(e.target_node_id);
    indegree.set(e.target_node_id, (indegree.get(e.target_node_id) ?? 0) + 1);
  }

  // Always pop the ready node with the smallest IR index: the same IR must always yield
  // the same order (determinism is load-bearing).
  const ready = nodes.filter((n) => (indegree.get(n.id) ?? 0) === 0).map((n) => n.id);
  // A step only error outputs lead to waits for one of them, whatever else begins it.
  const begun = reachable(ready, normal);
  const order: IRNode[] = [];
  while (ready.length > 0) {
    let pick = 0;
    for (let i = 1; i < ready.length; i++) {
      if ((irIndex.get(ready[i]!) ?? 0) < (irIndex.get(ready[pick]!) ?? 0)) pick = i;
    }
    const nodeId = ready.splice(pick, 1)[0]!;
    const node = byId.get(nodeId);
    if (node) order.push(node);
    for (const target of adjacency.get(nodeId) ?? []) {
      const next = (indegree.get(target) ?? 0) - 1;
      indegree.set(target, next);
      if (next === 0) ready.push(target);
    }
  }
  const start = scopeStart();
  const joined = [...new Set(entries)].filter((nodeId) => guardsByTarget.has(nodeId) && begun.has(nodeId));
  for (const nodeId of joined) guardsByTarget.get(nodeId)!.push({ source: start.id, port: 0 });
  const dagNodes = order.map((node) => lowering.step(node, guardsByTarget.get(node.id) ?? []));
  return { id, nodes: joined.length > 0 ? [start, ...dagNodes] : dagNodes };
}

/** One IR node → one flat `DagNode`, reusing compile-ir.ts's per-node mapping. */
function buildDagNode(node: IRNode, translate: Translate, guards: Guard[]): DagNode {
  if (node.node_type === ORCHESTR_CALL_WORKFLOW) return buildCallWorkflowNode(node, translate, guards);
  if (isLoopNode(node)) {
    return loopModeOf(node) === 'while'
      ? buildWhileNode(node, translate, guards)
      : buildForEachNode(node, translate, guards);
  }
  if (isAgentNode(node)) return buildAgentNode(node, translate, guards);
  if (isSwitchNode(node)) return buildSwitchNode(node, translate, guards);
  if (isIfNode(node)) {
    return { kind: 'if', id: node.id, condition: compileIfCondition(node, translate), guards };
  }
  if (isReplyNode(node)) return buildReplyNode(node, translate, guards);
  // mapNode only ever emits action / code / delay / waitForEvent from IR (IF + switch +
  // loop are handled above; parallel has no IR source yet).
  const run = mapNode(node, translate);
  switch (run.kind) {
    case 'delay':
      return { ...run, guards };
    case 'waitForEvent':
      return { ...run, guards };
    case 'code':
      // Transpile (ts→js) + attach guards; the error lane is attached below.
      return toDagCodeNode(run, guards);
    case 'action':
      // `ActionNode` declares `onErrorBranch?: RunNode[]` (never set by mapNode — the lane is
      // attached later as a nested DagPlan), so reset that field to land on `DagActionNode`.
      return { ...run, onErrorBranch: undefined, guards };
    default:
      throw new Error(`Step "${node.name}" compiled to an unexpected control node — cannot flatten`);
  }
}

/** The list a loop's Items field holds, written out as JSON; null when it holds anything else, such as a reference. */
export function listWrittenIn(items: string): unknown[] | null {
  try {
    // JSON refuses the no-break space or byte order mark a copied text can start with.
    const written: unknown = JSON.parse(items.trim());
    return Array.isArray(written) ? written : null;
  } catch {
    return null;
  }
}

/**
 * Loop-Over-Items (slice 6) → a `DagForEachNode`; the body references `{{item}}` /
 * `{{itemIndex}}`. `body` is an empty placeholder — `buildScopedDag` peels and attaches the real one.
 */
function buildForEachNode(
  node: IRNode,
  translate: (value: unknown) => unknown,
  guards: Guard[],
): DagForEachNode {
  const rawItems = node.parameters.items;
  if (typeof rawItems !== 'string' || rawItems.trim() === '') {
    throw new Error(
      `Loop "${node.name}" needs an "items" expression resolving to an array (e.g. {{step.rows}})`,
    );
  }
  // Read before its references are filled in, so what they hold never changes what the list is.
  const items = translate(listWrittenIn(rawItems) ?? rawItems) as string | unknown[];
  const itemVar = itemVarOf(node.parameters);
  if (itemVar === VARS_NAME) {
    throw new DomainError(
      `Loop "${node.name}" can't call its item "${itemVar}": a run keeps the workflow's variables under that name.`,
      400,
      { node_id: node.id },
    );
  }
  const body = { id: `${node.id}:body`, nodes: [] };
  return { kind: 'forEach', id: node.id, name: node.name, items, itemVar, body, guards };
}

/**
 * Loop while-mode → a `DagWhileNode`; the condition is the same `{left, op, right}` shape
 * IF/Switch carry. `max_iterations` is REQUIRED and positive — the hard infinite-loop guard.
 */
function buildWhileNode(node: IRNode, translate: (value: unknown) => unknown, guards: Guard[]): DagWhileNode {
  const rawCondition = node.parameters.condition;
  if (rawCondition === null || typeof rawCondition !== 'object' || Array.isArray(rawCondition)) {
    throw new Error(
      `While loop "${node.name}" needs a "condition" object {left, op, right} (the same shape as an IF)`,
    );
  }
  const condition = compileNativeCondition(rawCondition, translate, `While loop "${node.name}" condition`);
  const rawMax = node.parameters.max_iterations;
  if (typeof rawMax !== 'number' || !Number.isInteger(rawMax) || rawMax <= 0) {
    throw new Error(
      `While loop "${node.name}" needs "max_iterations" — a positive integer cap (the required infinite-loop guard)`,
    );
  }
  return {
    kind: 'while',
    id: node.id,
    name: node.name,
    condition,
    maxIterations: rawMax,
    body: { id: `${node.id}:body`, nodes: [] },
    guards,
  };
}

/**
 * Switch → a `DagSwitchNode`: an ordered array of the same `{left, op, right}` conditions IF carries.
 * Case `i` routes on `source_port: i`, the default on `source_port: cases.length`. Flat, like IF.
 */
function buildSwitchNode(
  node: IRNode,
  translate: (value: unknown) => unknown,
  guards: Guard[],
): DagSwitchNode {
  const rawCases = node.parameters.cases;
  if (!Array.isArray(rawCases) || rawCases.length === 0) {
    throw new Error(
      `Switch "${node.name}" needs a non-empty "cases" array — each a condition {left, op, right}; case i routes on source_port i, the default on source_port cases.length`,
    );
  }
  const cases = rawCases.map((rawCase, i) => {
    if (rawCase === null || typeof rawCase !== 'object' || Array.isArray(rawCase)) {
      throw new Error(`Switch "${node.name}" case ${i} must be an object condition {left, op, right}`);
    }
    return {
      condition: compileNativeCondition(
        rawCase as Record<string, unknown>,
        translate,
        `Switch "${node.name}" case ${i}`,
      ),
    };
  });
  return { kind: 'switch', id: node.id, cases, guards };
}

/**
 * Agent → a `DagAgentNode`: system prompt, model, the bounded `max_steps` cap, and the
 * input expression. `tools` is an empty placeholder — `buildScopedDag` peels and attaches the real
 * descriptors from the `port_type:'tool'` edges (invariant #14).
 */
function buildAgentNode(node: IRNode, translate: (value: unknown) => unknown, guards: Guard[]): DagAgentNode {
  const p = node.parameters;
  const systemPrompt = typeof p.system_prompt === 'string' ? p.system_prompt : '';

  const rawModel = p.model;
  let model = DEFAULT_AGENT_MODEL;
  if (rawModel !== undefined && rawModel !== null) {
    if (typeof rawModel !== 'object' || Array.isArray(rawModel)) {
      throw new Error(`Agent "${node.name}" "model" must be an object { provider, model }`);
    }
    const m = rawModel as { provider?: unknown; model?: unknown };
    if (!AGENT_PROVIDERS.has(m.provider as AgentProvider)) {
      throw new Error(
        `Agent "${node.name}" has an unknown model provider "${String(m.provider)}" — expected openai/claude/gemini/mistral`,
      );
    }
    if (typeof m.model !== 'string' || m.model.trim() === '') {
      throw new Error(`Agent "${node.name}" "model.model" must be a non-empty model id`);
    }
    model = { provider: m.provider as AgentProvider, model: m.model };
  }

  // Bounded on BOTH sides: an unbounded cap is itself a fan-out vector.
  const rawMax = p.max_steps;
  let maxSteps = DEFAULT_AGENT_MAX_STEPS;
  if (rawMax !== undefined && rawMax !== null) {
    if (typeof rawMax !== 'number' || !Number.isInteger(rawMax) || rawMax <= 0) {
      throw new Error(`Agent "${node.name}" "max_steps" must be a positive integer (the hard loop cap)`);
    }
    if (rawMax > MAX_AGENT_MAX_STEPS) {
      throw new Error(
        `Agent "${node.name}" "max_steps" (${rawMax}) exceeds the ceiling of ${MAX_AGENT_MAX_STEPS} — lower it`,
      );
    }
    maxSteps = rawMax;
  }

  const rawInput = p.input;
  const input =
    typeof rawInput === 'string' && rawInput.trim() !== '' ? (translate(rawInput) as string) : undefined;
  const connectionId = p.connectionId;

  return {
    kind: 'agent',
    id: node.id,
    ...(node.name ? { name: node.name } : {}),
    systemPrompt,
    model,
    maxSteps,
    ...(input !== undefined ? { input } : {}),
    ...(typeof connectionId === 'string' && connectionId ? { auth: { connectionId } } : {}),
    tools: [], // filled by buildScopedDag from the port_type:'tool' edges (invariant #14)
    ...(p.onError === 'continue' ? { onError: 'continue' as const } : {}),
    ...retryPolicyOf(p.retry),
    guards,
  };
}

// Params that configure a tool NODE itself, never passed as base props to the tool call.
const TOOL_RESERVED_PARAMS = new Set(['tool_name', 'tool_description', 'connectionId', 'onError', 'retry']);

// A model-facing tool name must be a provider-legal identifier; 64 is the strictest cap
// (OpenAI/Mistral `^[a-zA-Z0-9_-]{1,64}$`), so one sanitized name round-trips all four providers.
// Execution is keyed by `actionId`, never this name, so remapping is safe.
const MODEL_TOOL_NAME_MAX = 64;
function sanitizeToolName(raw: string): string {
  const cleaned = raw
    .replace(/[^a-zA-Z0-9_-]/g, '_') // illegal chars → `_`
    .replace(/_+/g, '_'); // collapse repeats
  return cutText(cleaned, MODEL_TOOL_NAME_MAX) || 'tool'; // never empty (e.g. a name of only illegal chars)
}

// Two tools sanitizing to the same identifier would mis-resolve in the loop's by-name find and be
// rejected by every provider — the compile-time uniqueness guard invariant #14 relies on. Mutates in place.
function dedupeToolNames(tools: DagAgentTool[]): void {
  const seen = new Set<string>();
  const nextSuffix = new Map<string, number>();
  for (const tool of tools) {
    const wanted = tool.name;
    let n = nextSuffix.get(wanted) ?? 2;
    for (; seen.has(tool.name); n++) {
      const suffix = `_${n}`;
      tool.name = wanted.slice(0, MODEL_TOOL_NAME_MAX - suffix.length) + suffix;
    }
    nextSuffix.set(wanted, n);
    seen.add(tool.name);
  }
}

/** The workflow an `orchestr:call_workflow` node targets, as an agent's tool and as a step. */
function calledWorkflowId(node: IRNode): string {
  const raw = node.parameters.workflow_id;
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new DomainError(`Call workflow "${node.name}" needs a workflow to call — pick one.`);
  }
  return raw.trim();
}

/** Refuses a call of the very workflow it is in, an immediate infinite loop; the run-time depth guard also bounds an indirect one (A→B→A). */
function assertCallsOther(node: IRNode, enclosingWorkflowId: string | undefined): void {
  if (enclosingWorkflowId === undefined || node.node_type !== ORCHESTR_CALL_WORKFLOW) return;
  if (calledWorkflowId(node) !== enclosingWorkflowId) return;
  throw new DomainError(
    `Call workflow "${node.name}" can't call its own workflow — that is an infinite loop. Point it at a different workflow.`,
  );
}

/** Whether a step of `document`, an AI Agent's tool included, calls the workflow `workflowId`. */
export function callsWorkflow(document: Partial<WorkflowIR> | null, workflowId: string): boolean {
  return (document?.nodes ?? []).some(
    ({ node_type, parameters }) =>
      node_type === ORCHESTR_CALL_WORKFLOW &&
      typeof parameters.workflow_id === 'string' &&
      parameters.workflow_id.trim() === workflowId,
  );
}

/**
 * Lower a main-path `orchestr:call_workflow` to a runnable step. Its `input` parameters
 * become the child's firing event, so `{{trigger.<field>}}` inside the child reads them.
 */
function buildCallWorkflowNode(node: IRNode, translate: Translate, guards: Guard[]): DagCallWorkflowNode {
  const rawInput = node.parameters.input;
  const input = isRecord(rawInput) ? (translate(rawInput) as Record<string, unknown>) : {};
  return {
    kind: 'callWorkflow',
    id: node.id,
    workflowId: calledWorkflowId(node),
    input,
    ...(node.parameters.onError === 'continue' ? { onError: 'continue' as const } : {}),
    guards,
  };
}

function buildReplyNode(node: IRNode, translate: (value: unknown) => unknown, guards: Guard[]): DagReplyNode {
  const { answer, onError } = node.parameters;
  if (answer === undefined || answer === null || (typeof answer === 'string' && answer.trim() === '')) {
    throw new Error(`Reply "${node.name}" needs an "answer": what the visitor gets`);
  }
  return {
    kind: 'reply',
    id: node.id,
    answer: translate(answer),
    ...(onError === 'continue' ? { onError } : {}),
    guards,
  };
}

/**
 * Lower ONE bound tool node to a `DagAgentTool` descriptor (/§4): `orchestr:call_workflow`
 * becomes a sub-workflow tool, anything else an action tool whose params become the call's base props.
 */
function buildAgentTool(node: IRNode, translate: Translate): DagAgentTool {
  const alias = typeof node.parameters.tool_name === 'string' ? node.parameters.tool_name.trim() : '';
  const description =
    typeof node.parameters.tool_description === 'string' ? node.parameters.tool_description : undefined;

  if (node.node_type === ORCHESTR_CALL_WORKFLOW) {
    const workflowId = calledWorkflowId(node);
    return {
      kind: 'workflow',
      name: sanitizeToolName(alias || node.name || workflowId),
      workflowId,
      ...(description !== undefined ? { description } : {}),
    };
  }

  if (!PUBLIC_ACTION_TYPE.test(node.node_type) && !INTERNAL_ACTION_TYPE.test(node.node_type)) {
    throw new Error(`Agent tool "${node.name}" isn't a runnable action or sub-workflow (${node.node_type})`);
  }
  const baseProps: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node.parameters)) {
    if (!TOOL_RESERVED_PARAMS.has(key)) baseProps[key] = value;
  }
  const connectionId = node.parameters.connectionId;
  return {
    kind: 'action',
    name: sanitizeToolName(alias || node.node_type),
    stepName: node.name || node.id,
    actionId: node.node_type,
    props: translate(baseProps) as Record<string, unknown>,
    ...(typeof connectionId === 'string' && connectionId ? { auth: { connectionId } } : {}),
    ...(description !== undefined ? { description } : {}),
  };
}
