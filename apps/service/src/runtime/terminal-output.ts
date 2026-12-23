import { isTriggerNode } from '../compiler/compile-ir';
import { isRecord } from '../common/json-util';
import { edgePortType, MAIN_PORT_TYPE, type WorkflowIR } from '../ir/models';
import type { AgentResult } from './agent';
import type { RunResult, TraceEntry } from './run-plan';

/** Reply-extraction seam for the deferred first-class respond node; no node carries this type in v1. */
const RESPOND_NODE_TYPE = 'orchestr:respond';

/**
 * A run's TERMINAL OUTPUT by a deterministic rule — the ONE place both the chat
 * intake and the sub-workflow-as-tool runner read a finished run's "answer", so they can't diverge:
 * an `orchestr:respond` node that ran wins, else the unique non-trigger leaf, else (ambiguous
 * multi-leaf flow) the LAST-EXECUTED leaf by trace order — never an arbitrary output key. The
 * node's output is returned in whatever shape it has, never re-shaped.
 */
export function extractChatReply(ir: WorkflowIR, result: RunResult): unknown {
  const respondNode = ir.nodes.find((n) => n.node_type === RESPOND_NODE_TYPE);
  if (respondNode && respondNode.id in result.outputs) return result.outputs[respondNode.id];

  const leaves = terminalLeafIds(ir);
  if (leaves.length === 0) return null;
  if (leaves.length === 1) return result.outputs[leaves[0]!];
  return result.outputs[lastExecutedLeaf(leaves, result.trace)];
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

/** Real (non-trigger) nodes with no outgoing `main` edge — the workflow's terminal leaves. */
function terminalLeafIds(ir: WorkflowIR): string[] {
  const triggerIds = new Set(ir.nodes.filter(isTriggerNode).map((n) => n.id));
  const hasMainOut = new Set(
    ir.edges.filter((e) => edgePortType(e) === MAIN_PORT_TYPE).map((e) => e.source_node_id),
  );
  return ir.nodes.filter((n) => !triggerIds.has(n.id) && !hasMainOut.has(n.id)).map((n) => n.id);
}

/** The leaf that executed LAST (scan the ordered trace from the end); IR-last as the fallback. */
function lastExecutedLeaf(leaves: string[], trace: TraceEntry[]): string {
  const leafSet = new Set(leaves);
  for (let i = trace.length - 1; i >= 0; i--) {
    if (leafSet.has(trace[i]!.node)) return trace[i]!.node;
  }
  return leaves[leaves.length - 1]!;
}
