/**
 * The `orchestr:agent` runtime contract (/§2) — the durable tool-calling loop's seams
 * and shapes, in ONE place so the compiler, the interpreter, and the model/tool providers agree.
 * Nothing here talks to a provider directly: everything goes through an injected port, keeping the
 * loop ours and every credential on the existing opaque-auth seam.
 */

import { accountRefText } from './account-ref';
import type { DryRun } from './dry-run';
import { referencesIn } from './reference-scan';
import { cut } from './step-warnings';

/** The provider families the agent's model call supports (set). */
export type AgentProvider = 'openai' | 'claude' | 'gemini' | 'mistral';

/** How each provider is written to a person — a message names the app, not the enum value. */
export const AGENT_PROVIDER_LABEL: Readonly<Record<AgentProvider, string>> = {
  claude: 'Claude',
  openai: 'OpenAI',
  mistral: 'Mistral',
  gemini: 'Gemini',
};

/** A permissive JSON-schema shape — the tool `parameters` the model call is handed. */
export type JsonSchema = Record<string, unknown>;

/** One message in the running conversation buffer; `system` is passed alongside, never buffered. */
export interface AgentMessage {
  role: 'user' | 'assistant' | 'tool';
  /** Free-form text content (the user prompt, the model's prose, or a tool result rendered for the model). */
  content: string;
  /** Present on an `assistant` turn that requested tools — the calls it made (echoed back for context). */
  toolCalls?: ToolCall[];
  /** Present on a `tool` turn — which `ToolCall.id` this result answers. */
  toolCallId?: string;
}

/** A tool the model may call, as the model call receives it (name + description + JSON-schema params). */
export interface ToolSchema {
  name: string;
  description: string;
  parameters: JsonSchema;
}

/** A tool invocation the model requested — normalized across providers. */
export interface ToolCall {
  /** Provider-assigned call id — threads the result back to this call in the next turn. */
  id: string;
  /** The tool name (`<slug>.<action>` / the node's alias) — resolved against the agent's bound tools. */
  name: string;
  /** The arguments the model produced for the tool (validated against the tool's schema by the provider). */
  input: unknown;
}

/** Aggregate token usage — summed across the loop's model calls. */
export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

/** One normalized model turn; an empty `toolCalls` is the natural final answer. */
export interface ModelTurn {
  text?: string;
  toolCalls: ToolCall[];
  usage?: Usage;
}

/** What the loop hands the model call each round (system + running buffer + the bound tools' schemas). */
export interface ModelCallRequest {
  provider: AgentProvider;
  model: string;
  system: string;
  messages: AgentMessage[];
  tools: ToolSchema[];
  temperature?: number;
  maxTokens?: number;
}

/** What the model call's account is decided from (`connections/run-as-account.ts`); only the SDK transport reads the key. */
export interface AgentModelAuth {
  /** The account chosen on the step (`{ connectionId }`, else decided by the run-as rule), or an inline credential the model is called with as handed. */
  connection: unknown;
  /** The run's tenant — scopes the connection credential lookup. */
  externalUserId: string;
  /** Env NAME (history) + the legacy pre-006 cluster key with `orgId`; null on a Default run. */
  environment?: string | null;
  /** Env slot key — resolves `(environmentId, <provider>)` to the env's model connection; null on a Default run. */
  environmentId?: string | null;
  /** The run's org — the legacy `(org, env, app)` cluster key with `environment`; null on a Default run. */
  orgId?: string | null;
  /** The agent step's name, for a message that has to name it. */
  stepName?: string;
  /** The run's own: one that may use no account calls no model. */
  dryRun: DryRun;
}

/**
 * The tool-aware model-call seam — a loop-internal engine primitive, NOT a catalog
 * action; the per-provider bodies live in the SDK's `callAgentModel`.
 */
export interface AgentModelPort {
  call(req: ModelCallRequest, auth: AgentModelAuth): Promise<ModelTurn>;
  /** How many ms the vendor asks for before the call that failed with `err` is made again, 0 when it names none; null when making it again can't help. */
  askAgainIn(err: unknown): number | null;
}

/** DI token for the tool-aware model call. Optional — unbound → the agent step fails loudly. */
export const AGENT_MODEL_CALL = Symbol('AGENT_MODEL_CALL');

/**
 * Optional seam describing an ACTION tool for the model call, derived from the
 * action's existing prop schema. Behind a seam so the pure runtime never imports the SDK catalog.
 */
export interface AgentToolCatalog {
  describeAction(actionId: string): { description: string; parameters: JsonSchema } | undefined;
}

/**
 * Optional seam describing a SUB-WORKFLOW tool for the model call — the contract its
 * `orchestr:tool_trigger` declares. Behind a seam because resolving it reads the
 * published version, which the pure runtime must not do itself. `undefined` = nothing declared.
 */
export interface AgentWorkflowCatalog {
  describeWorkflow(
    workflowId: string,
    /** The caller's environment — the tool described must be the version that would run. */
    environmentId: string | null,
  ): Promise<{ description: string; parameters: JsonSchema } | undefined>;
}

/** DI token for the action-tool describer. Optional. */
export const AGENT_TOOL_CATALOG = Symbol('AGENT_TOOL_CATALOG');

// ─── Compiled tool descriptors (the compiler attaches these to a DagAgentNode) ───

/** An ACTION tool: an SDK/Composio action bound by a `port_type:'tool'` edge. */
export interface DagAgentActionTool {
  kind: 'action';
  /** Tool name the model calls — the node's alias, else `<slug>.<action>` (the actionId). */
  name: string;
  /** The name a person knows the tool's step by — what a refusal names; absent on a plan compiled before it existed. */
  stepName?: string;
  /** The action to run (`<slug>.<action>`). */
  actionId: string;
  /** Base props configured on the tool node; the model's call input overlays these. */
  props: Record<string, unknown>;
  /** Connection reference for the action's auth (opaque; the transport injects the key). */
  auth?: unknown;
  /** Author-supplied override description; else derived from the action catalog at run time. */
  description?: string;
}

/** A SUB-WORKFLOW tool: a bound `orchestr:call_workflow` node run nested by the runner. */
export interface DagAgentWorkflowTool {
  kind: 'workflow';
  name: string;
  /** The sub-workflow this tool runs. */
  workflowId: string;
  description?: string;
  /** The tool's declared input schema (from the sub-workflow's input contract); open by default in v1. */
  parameters?: JsonSchema;
}

export type DagAgentTool = DagAgentActionTool | DagAgentWorkflowTool;

/** A recorded step of one agent run — one shape for both the trace and the SSE event. */
export interface AgentStep {
  /** 0-based position within THIS loop invocation — resets per invocation, so it is NOT the stream
   *  dedup key (the SSE channel dedups on its own session-unique `id`). */
  step_index: number;
  kind: 'model' | 'tool' | 'final';
  /** Present when `kind === 'tool'` — the resolved tool name. */
  tool?: string;
  /** Present when `kind === 'tool'` — the tool call input. */
  input?: unknown;
  /** Present when `kind === 'tool'` — the tool result (or normalized error). */
  output?: unknown;
  /** Present when `kind === 'model' | 'final'` — the model's text. */
  text?: string;
}

/** What a tool result reads as, to the model and in the agent's steps, when the results before it and this one are more than one step may return. */
export const TOOL_RESULT_LEFT_OUT =
  "This call was made, but its result was left out: the tools of this step have returned more data than one step can keep. Don't repeat a call that sends or changes something. To read data, ask for less, for example fewer rows.";

/** The agent node's output: deterministic reply + trace + aggregate usage. */
export interface AgentResult {
  text: string;
  steps: AgentStep[];
  usage: Usage;
  /** Set when `max_steps` was hit without a natural final answer — `text` is then a synthesized
   *  close-out from a final tool-less model pass, not a completion. */
  truncated?: boolean;
}

/**
 * The live step-stream seam — best-effort and fire-and-forget: `publish` never blocks
 * the loop and a failure never affects the durable run (the trace `steps[]` is the source of truth).
 * Keyed by the SCOPED `workflow:env:session` channel key, never a bare session id, so a subscriber
 * and the run feeding it rendezvous only within the same tenant's `(workflow, env)`.
 */
export interface AgentStepSink {
  publish(channelKey: string, step: AgentStep): void;
}

/** DI token for the live step-stream sink. Optional — unbound → the loop publishes nothing. */
export const AGENT_STEP_SINK = Symbol('AGENT_STEP_SINK');

/**
 * Thrown when the loop hits `max_steps` without a natural final answer AND the node has an error
 * lane — the hand-off path only; it carries the partial result so nothing is lost.
 */
export class AgentStepsExhausted extends Error {
  constructor(
    readonly maxSteps: number,
    /** The partial (truncated) agent output accumulated up to the cap — never discarded. */
    readonly result: AgentResult,
  ) {
    super(`Agent did not reach a final answer within max_steps (${maxSteps})`);
    this.name = 'AgentStepsExhausted';
  }
}

/** Said once per AI step: a reference its model wrote for a tool stays text, whoever meant it. */
export const sentAsTextNote = (ref: string): string =>
  `The AI wrote {{${cut(ref, 60)}}} for a tool, and it was sent as text. If you meant it to be filled in, put it in "Task / user message".`;

/** Said on an AI step whose own texts hold a `{{$account…}}`: its model reads them as written, and nothing fills it there. */
export const accountNotFilledNote = (field: string): string =>
  `${cut(accountRefText(field), 60)} is not filled in for the AI. Write the value itself, or use the reference in a separate app step.`;

/** The first reference to a name in `scope` that the model wrote for one of its tools, judged by the name alone. */
export function referenceWrittenIn(
  calls: readonly ToolCall[],
  tools: readonly DagAgentTool[],
  scope: Record<string, unknown>,
): string | undefined {
  const names = new Set(tools.map((tool) => tool.name));
  for (const call of calls) {
    if (!names.has(call.name)) continue;
    for (const { content } of referencesIn(call.input)) {
      const [name = ''] = content.split('.');
      if (Object.hasOwn(scope, name.trim())) return content.trim();
    }
  }
  return undefined;
}
