import { isReplyNode, isTriggerNode } from '../compiler/compile-ir';
import { isLoopBodyEdge, isLoopNode, reachable, successorsOf } from '../compiler/compile-ir-dag';
import { isRecord } from '../common/json-util';
import { edgePortType, MAIN_PORT_TYPE, type WorkflowIR } from '../ir/models';
import type { AgentResult } from './agent';
import { type DagNode, type DagPlan, hasOutput, isScopeStart } from './dag-plan';
import type { Answer } from './run-answers';
import type { RunResult, TraceEntry } from './run-plan';

/**
 * A run's ANSWER by a deterministic rule — the ONE place every caller reads it, so they can't diverge. A workflow
 * with a Reply step answers by that alone: `given`, what the first one to run answered, or null while none has.
 * Any other answers as it ends with its TERMINAL OUTPUT: the unique non-trigger leaf's, else (ambiguous
 * multi-leaf flow) the LAST-EXECUTED leaf's by trace order — never an arbitrary output key. A loop
 * nothing follows is a leaf and answers with what each of its rounds ended on; a step inside one never
 * answers. Any other output is returned in whatever shape it has, never re-shaped.
 */
export function extractChatReply(ir: WorkflowIR, result: RunResult, given: Answer | null): unknown {
  if (answersByReply(ir)) return given?.value ?? null;
  const answering = answeringNodeId(ir, result);
  if (answering === null) return null;
  const errors = ir.edges.filter((e) => edgePortType(e) === 'error');
  return answerOfStep(answering, result.outputs[answering], {
    loops: new Set(ir.nodes.filter(isLoopNode).map((n) => n.id)),
    endings: new Set(terminalLeafIds(ir)),
    handlesOwn: new Set(errors.map((e) => e.source_node_id)),
  });
}

/** Whether only a Reply step answers for a run of `ir`. */
export const answersByReply = (ir: WorkflowIR): boolean => ir.nodes.some(isReplyNode);

interface Answering {
  loops: ReadonlySet<string>;
  endings: ReadonlySet<string>;
  /** The steps with an error output. */
  handlesOwn: ReadonlySet<string>;
}

/** A step's output as an answer: a loop's rounds keep only the steps they ended on, a loop inside one likewise. */
function answerOfStep(id: string, output: unknown, flow: Answering): unknown {
  if (!flow.loops.has(id) || !Array.isArray(output)) return output;
  return output.map((round: unknown) => {
    const ended = Object.entries(isRecord(round) ? round : {}).filter(([step]) => flow.endings.has(step));
    // A round goes on past a failure its step's error output handles, so it ended on that step only where nothing came after.
    const past = ended.filter(([step, value]) => !flow.handlesOwn.has(step) || !isContinuedFailure(value));
    const last = past.length > 0 ? past : ended;
    return Object.fromEntries(last.map(([step, value]) => [step, answerOfStep(step, value, flow)]));
  });
}

/** Whether {@link extractChatReply} answers with the rounds of a loop. */
export function answersWithRounds(ir: WorkflowIR, result: RunResult): boolean {
  if (answersByReply(ir)) return false;
  const answering = answeringNodeId(ir, result);
  return ir.nodes.some((n) => n.id === answering && isLoopNode(n));
}

/** The loops {@link extractChatReply} can answer with: those nothing follows, but for a loop in another's body. */
export function loopsThatAnswer(ir: WorkflowIR): string[] {
  if (answersByReply(ir)) return [];
  const loops = new Set(ir.nodes.filter(isLoopNode).map((n) => n.id));
  const bodyStarts = ir.edges.filter((e) => isLoopBodyEdge(e, loops)).map((e) => e.target_node_id);
  const inBodies = reachable(bodyStarts, successorsOf(ir.edges));
  return terminalLeafIds(ir).filter((id) => loops.has(id) && !inBodies.has(id));
}

/** The outputs of Ifs and Switches a run has to take to reach a step, each as `<step>:<port>`. */
type Way = ReadonlySet<string>;

// Past this many last steps, ways to one, or choices on a way, which run together is not worked out.
const MOST_WAYS = 32;

/**
 * Two last steps of `plan` that are sure to run together, so {@link extractChatReply} answers with whichever ends last.
 * Null when there are none and when it can't be told: two steps that each hang on a choice of their own may exclude each other.
 */
export function lastStepsRunTogether({ nodes }: DagPlan): [string, string] | null {
  const goesOn = new Set(nodes.flatMap((node) => node.guards.map((guard) => guard.source)));
  const ends = nodes.filter((node) => !goesOn.has(node.id) && canAnswer(node));
  if (ends.length < 2 || ends.length > MOST_WAYS) return null;
  const ways = waysToEach(nodes);
  const last = ends.filter(({ id }) => ways.has(id));
  for (const [i, { id }] of last.entries()) {
    const other = last.slice(i + 1).find((step) => oneBringsTheOther(ways.get(id)!, ways.get(step.id)!));
    if (other) return [id, other.id];
  }
  return null;
}

/** Whether a step ever returns something: an If, a Switch and a Wait don't, nor does a loop of nothing else. */
function canAnswer(node: DagNode): boolean {
  if (node.kind === 'forEach' || node.kind === 'while') return node.body.nodes.some(canAnswer);
  return node.kind !== 'if' && node.kind !== 'switch' && node.kind !== 'delay';
}

/** Whether a step only chooses which way a run goes on. */
export const isRouter = (node: DagNode | undefined): boolean =>
  (node?.kind === 'if' || node?.kind === 'switch') && !isScopeStart(node.id);

const oneBringsTheOther = (a: readonly Way[], b: readonly Way[]): boolean =>
  a.some((x) => b.some((y) => isWithin(x, y) || isWithin(y, x)));

const isWithin = (inner: Way, outer: Way): boolean => [...inner].every((choice) => outer.has(choice));

/** Every way to each step a run can come to, a plan's steps standing after those they wait for; none where there are too many to tell. */
function waysToEach(nodes: readonly DagNode[]): Map<string, readonly Way[]> {
  const routers = new Set(nodes.filter(isRouter).map((node) => node.id));
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const ways = new Map<string, readonly Way[]>();
  for (const { id, guards } of nodes) {
    const followed = guards.filter(
      ({ source, port }) => ways.has(source) && hasOutput(byId.get(source)!, port),
    );
    if (guards.length > 0 && followed.length === 0) continue;
    const found = new Map<string, Way>(guards.length === 0 ? [['', new Set()]] : []);
    for (const { source, port } of followed) {
      const choice = routers.has(source) ? [`${source}:${port}`] : [];
      const before = ways.get(source) ?? [];
      for (const way of before.map((w) => new Set([...w, ...choice]))) found.set([...way].join(), way);
      const untold = before.length === 0 || found.size > MOST_WAYS;
      if (untold || [...found.values()].some((way) => way.size > MOST_WAYS)) {
        found.clear();
        break;
      }
    }
    ways.set(id, [...found.values()]);
  }
  return ways;
}

function answeringNodeId(ir: WorkflowIR, result: RunResult): string | null {
  const leaves = terminalLeafIds(ir);
  return leaves.length > 1 ? lastExecutedLeaf(leaves, result) : (leaves[0] ?? null);
}

/** Whether a reply is a failure its step was set to Continue past: it holds the error's text, which can say what the workflow read. */
export function isContinuedFailure(reply: unknown): boolean {
  return isRecord(reply) && reply.__errored === true;
}

/**
 * A reply for someone who may not read its run: an AI Agent's answer without its steps, which hold what
 * every tool was sent and gave back, wherever in the reply it is.
 */
export function withoutAgentSteps(reply: unknown): unknown {
  return eachRecord(reply, agentStepsDropped);
}

/** A reply for a chat's visitor: {@link withoutAgentSteps}, and no failure its step was set to Continue past says why; null for none. */
export function visitorReply(reply: unknown): unknown {
  const told = eachRecord(reply, (record) =>
    isContinuedFailure(record) ? dropped(agentStepsDropped(record), 'error') : agentStepsDropped(record),
  );
  return told ?? null;
}

type JsonRecord = Record<string, unknown>;

function eachRecord(value: unknown, shown: (record: JsonRecord) => JsonRecord): unknown {
  if (Array.isArray(value)) return value.map((entry) => eachRecord(entry, shown));
  // A date, say, has its own JSON form.
  if (!isRecord(value) || typeof value.toJSON === 'function') return value;
  return Object.fromEntries(
    Object.entries(shown(value)).map(([key, entry]) => [key, eachRecord(entry, shown)]),
  );
}

const agentStepsDropped = (record: JsonRecord): JsonRecord =>
  isAgentResult(record) ? dropped(record, 'steps') : record;

const dropped = (record: JsonRecord, field: string): JsonRecord =>
  Object.fromEntries(Object.entries(record).filter(([key]) => key !== field));

function isAgentResult({ text, usage, steps }: Partial<Record<keyof AgentResult, unknown>>): boolean {
  return typeof text === 'string' && isRecord(usage) && Array.isArray(steps) && steps.every(isAgentStep);
}

const isAgentStep = (step: unknown): boolean => isRecord(step) && 'step_index' in step && 'kind' in step;

/** Real (non-trigger) nodes with no outgoing `main` edge but a loop's into its body — the workflow's terminal leaves. */
function terminalLeafIds(ir: WorkflowIR): string[] {
  const triggerIds = new Set(ir.nodes.filter(isTriggerNode).map((n) => n.id));
  const loopIds = new Set(ir.nodes.filter(isLoopNode).map((n) => n.id));
  const goesOn = new Set(
    ir.edges
      .filter((e) => edgePortType(e) === MAIN_PORT_TYPE && !isLoopBodyEdge(e, loopIds))
      .map((e) => e.source_node_id),
  );
  return ir.nodes.filter((n) => !triggerIds.has(n.id) && !goesOn.has(n.id)).map((n) => n.id);
}

/** The leaf that executed LAST (scan the ordered trace from the end); else the last with an output: a loop with no rounds has no trace. */
function lastExecutedLeaf(leaves: string[], { trace, outputs }: RunResult): string {
  const leafSet = new Set(leaves);
  const traced = trace.findLast((entry) => leafSet.has(flowStepOf(entry)));
  if (traced) return flowStepOf(traced);
  return leaves.findLast((id) => outputs[id] !== undefined) ?? leaves.at(-1)!;
}

/** The step of the flow itself a trace entry belongs to: the outermost loop for what its rounds ran, a handler for its own. */
function flowStepOf({ nodeId }: TraceEntry): string {
  return nodeId.replace(/^(?:[^/]+#error\/)+/, '').split(/[#/]/, 1)[0]!;
}
