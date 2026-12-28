import { randomUUID } from 'node:crypto';

import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';

import { cutText } from '../common/whole-json';
import { resolveDropdownParams } from './dropdown-values';
import { fillParams, type ParamCompleteFn } from './param-filler';
import type { PendingAnswers } from './pending-answers';
import type { BriefData, ComposerEvent, ComposeOp } from './protocol';
import { type ComposerSession, sessionCaller } from './sessions';
import type {
  ApplyOpsResult,
  CatalogEntry,
  ComposerAccount,
  RunRecord,
  StepRunAs,
  WorkflowServiceClient,
} from './workflow-client';

/**
 * The composer's tool surface — thin wrappers over workflow-service plus the
 * conversation tools (A1: brief / questions / assumptions). Handlers close
 * over the session (the draft they mutate) and the event channel, so
 * tool-side events (op_applied, brief, question, assumption) reach the
 * client the moment they happen, between the SDK's own stream events.
 */

export interface ToolContext {
  session: ComposerSession;
  client: WorkflowServiceClient;
  /** Sequenced session emitter — events reach the live SSE consumer AND the replay buffer. */
  emit: (event: ComposerEvent) => void;
  answers: PendingAnswers;
  /** The focused param-filling completion (PARAM_MODEL) — null leaves fill_params unregistered. */
  paramCompleter: ParamCompleteFn | null;
}

export const COMPOSER_TOOL_NAMES = [
  'mcp__composer__search_catalog',
  'mcp__composer__read_workflow',
  'mcp__composer__get_action_schema',
  'mcp__composer__apply_ops',
  'mcp__composer__post_brief',
  'mcp__composer__ask_user',
  'mcp__composer__note_assumption',
  'mcp__composer__test_step',
  'mcp__composer__get_samples',
  'mcp__composer__run_draft',
  'mcp__composer__read_run',
  'mcp__composer__list_runs',
  'mcp__composer__connections_status',
  'mcp__composer__list_variables',
  'mcp__composer__offer_save',
  'mcp__composer__find_trigger',
  'mcp__composer__need_connection',
  'mcp__composer__fill_params',
] as const;

/** The two-fix bound (code-enforced): after this many failures on one step, stop and report. */
export const MAX_FIX_ATTEMPTS = 2;

/** How long a clarifying question waits before the agent proceeds with its default. */
export const QUESTION_TIMEOUT_MS = 5 * 60 * 1000;

export function buildComposerServer(ctx: ToolContext): ReturnType<typeof createSdkMcpServer> {
  const searchCatalog = tool(
    'search_catalog',
    'Search the action catalog for steps that can do a job (e.g. "post a message to a slack channel"). ' +
      'Returns candidate actions with their exact "type" and parameter schemas. ' +
      'Call this before adding any action step and copy the type verbatim.',
    {
      query: z.string().min(1).max(500).describe('What the step should do, in plain words'),
      top_k: z.number().int().min(1).max(15).default(8).describe('How many candidates to return'),
    },
    async ({ query, top_k }) => {
      try {
        const results = await ctx.client.searchCatalog(query, top_k, sessionCaller(ctx.session));
        if (results.length === 0) {
          return { content: [{ type: 'text' as const, text: `No catalog matches for "${query}".` }] };
        }
        return { content: [{ type: 'text' as const, text: results.map(formatEntry).join('\n\n') }] };
      } catch (err) {
        return toolError(err);
      }
    },
    { annotations: { readOnlyHint: true } },
  );

  const readWorkflow = tool(
    'read_workflow',
    'Read an existing workflow: its name and committed graph. ' +
      'Use it when the person refers to a workflow you are not already holding.',
    { workflow_id: z.string().min(1).describe('The workflow id (UUID)') },
    async ({ workflow_id }) => {
      try {
        const wf = await ctx.client.readWorkflow(workflow_id, sessionCaller(ctx.session));
        const text = [
          `Workflow "${wf.name}"`,
          wf.ir ? `Committed graph:\n${JSON.stringify(wf.ir)}` : 'No committed version yet.',
        ].join('\n');
        return { content: [{ type: 'text' as const, text }] };
      } catch (err) {
        return toolError(err);
      }
    },
    { annotations: { readOnlyHint: true } },
  );

  const applyOps = tool(
    'apply_ops',
    'Apply a batch of graph operations to the draft canvas. Each op is one of:\n' +
      '{"op":"add_node","node":{"id":"<snake_case>","name":"<human name>","node_type":"<exact catalog type or orchestr:trigger|orchestr:if|orchestr:wait_for_event>","parameters":{...}}}\n' +
      '{"op":"update_node","node_id":"<id>","name"?,"node_type"?,"parameters"?:{...merged keys}}\n' +
      '{"op":"connect","source_node_id":"<id>","target_node_id":"<id>","source_port"?:<output>}\n' +
      '{"op":"disconnect","source_node_id":"<id>","target_node_id":"<id>","source_port"?:<output>}\n' +
      '{"op":"remove_node","node_id":"<id>"}\n' +
      'source_port is the output a wire leaves by, 0 if left out: orchestr:if 0 then, 1 else; orchestr:loop 0 body, ' +
      '1 after; orchestr:switch 0 to cases.length, its cases in order and the default last — when its number of ' +
      'cases changes, the answer names the wires to put right.\n' +
      'node_type on update_node re-types the TRIGGER node ONLY (id "trigger") to set how the workflow ' +
      'starts: "orchestr:webhook" (something sends a request), "orchestr:schedule" (parameters: exactly one of ' +
      '{interval_minutes:N} or {cron:"0 9 * * 1-5"}, plus optional {timezone:"Europe/Zurich"}), ' +
      "or an app trigger type from find_trigger. Re-typing replaces the trigger's parameters. Actions keep their type.\n" +
      'The answer ends with what saving would warn of and did not when the turn began, if anything, and then with ' +
      "why the draft can't be saved yet, for as long as it can't.\n" +
      'The batch is atomic — on rejection nothing changed; fix the reported op and retry.',
    {
      ops: z
        .array(z.record(z.string(), z.unknown()))
        .min(1)
        .max(50)
        .describe('The operations, applied in order'),
    },
    ({ ops }) => runApplyOps(ctx, ops as ComposeOp[]),
  );

  const getActionSchema = tool(
    'get_action_schema',
    'Fetch ONE action\'s full parameter schema by its exact "type". ' +
      "Call this before setting a catalog action's parameters (add_node or update_node) — " +
      'search results are trimmed; this is the real schema.',
    { type: z.string().min(1).describe('The exact action type, e.g. slack.send_channel_message') },
    ({ type }) => runGetActionSchema(ctx, type),
    { annotations: { readOnlyHint: true } },
  );

  const postBrief = tool(
    'post_brief',
    'Show (or update) the plan card the person sees: name, goal, trigger, steps, and what you still ' +
      'need. Post it BEFORE building anything new, and re-post it whenever the plan changes — the card ' +
      'is replaced. The name you give here becomes the workflow name unless they rename it themselves, ' +
      'so a new workflow is never filed as "Untitled workflow".',
    {
      name: z
        .string()
        .min(1)
        .max(60)
        .describe(
          'A short list-friendly name for the workflow, as a person would title it in a list — ' +
            '"Hacker News mentions → Slack", not a sentence',
        ),
      goal: z.string().min(1).max(300).describe('What the workflow achieves, in one plain sentence'),
      trigger: z.string().min(1).max(200).describe('What starts it, in plain words ("A form is submitted")'),
      steps: z.array(z.string().min(1).max(200)).min(1).max(12).describe('The steps, one plain phrase each'),
      needs: z
        .array(z.string().min(1).max(200))
        .max(6)
        .default([])
        .describe('What you still need from them ("Which channel?") — empty when nothing is missing'),
    },
    (input) => Promise.resolve(runPostBrief(ctx, input)),
  );

  const askUser = tool(
    'ask_user',
    'Ask ONE clarifying question and wait for the answer (the person taps an option or types). ' +
      'Use it only when a wrong guess would be expensive — accounts/credentials, destinations ' +
      '(channels, sheets, addresses), or business rules (thresholds). Otherwise assume and use note_assumption.',
    {
      question: z.string().min(1).max(300).describe('The question, phrased like a colleague would ask it'),
      options: z.array(z.string().min(1).max(120)).min(2).max(4).describe('2–4 tappable answers'),
      node_id: z
        .string()
        .optional()
        .describe('The draft step this concerns — pins the question to that node on the canvas'),
      fallback: z
        .string()
        .optional()
        .describe('What you will do if no answer arrives (defaults to the first option)'),
    },
    (input) => runAskUser(ctx, input),
  );

  const noteAssumption = tool(
    'note_assumption',
    'Record an assumption on a draft step so it shows as a badge on the canvas ' +
      '(e.g. text "assumed: #general"). Use it for every guess you make instead of asking.',
    {
      node_id: z.string().min(1).describe('The draft step the assumption belongs to'),
      text: z.string().min(1).max(160).describe("Short badge text, e.g. 'assumed: #general'"),
    },
    (input) => Promise.resolve(runNoteAssumption(ctx, input)),
  );

  const testStep = tool(
    'test_step',
    'Run ONE draft step in isolation with sample upstream data and report the result. ' +
      'Cheap and transient — use it as you configure no-effect steps. sample_scope seeds ' +
      '{{refs}}: e.g. {"trigger": {"amount": 700}}.',
    {
      node_id: z.string().min(1).describe('The draft step to test'),
      sample_scope: z
        .record(z.string(), z.unknown())
        .default({})
        .describe('Upstream outputs to seed, keyed by step id (include "trigger")'),
    },
    ({ node_id, sample_scope }) => runTestStep(ctx, node_id, sample_scope),
  );

  const runDraft = tool(
    'run_draft',
    'Run the WHOLE draft canvas once, uncommitted, with a synthesized trigger payload. ' +
      'Green/red beads land on every step. Steps with live side effects actually fire — ' +
      "get the person's okay first (ask_user).",
    {
      trigger_payload: z
        .record(z.string(), z.unknown())
        .default({})
        .describe('The pretend triggering event — say in chat what you are using'),
    },
    ({ trigger_payload }) => runRunDraft(ctx, trigger_payload),
  );

  const getSamples = tool(
    'get_samples',
    "Real data from this workflow's last completed run: `trigger` + one key per executed step. " +
      'Fetch it BEFORE wiring {{refs}} or seeding test_step — real values beat invented ones, and ' +
      'quoting the real resolved line back to the person proves the mapping.',
    {},
    () => runGetSamples(ctx),
    { annotations: { readOnlyHint: true } },
  );

  const listRuns = tool(
    'list_runs',
    'The workflow\'s run history, newest first — the entry point for "why did this fail?". ' +
      'Read the failing run with read_run afterwards for per-step detail.',
    { limit: z.number().int().min(1).max(20).default(5).describe('How many recent runs') },
    ({ limit }) => runListRuns(ctx, limit),
    { annotations: { readOnlyHint: true } },
  );

  const connectionsStatus = tool(
    'connections_status',
    "The person's app connections (provider + status + which account each signs in as). Check BEFORE a " +
      'live-effect test so you can name exactly which connection a step still needs instead of discovering it red.',

    {},
    () => runConnectionsStatus(ctx),
    { annotations: { readOnlyHint: true } },
  );

  const listVariables = tool(
    'list_variables',
    "The workspace's variables: each one's name, its type and where it is set, not its value. Check BEFORE " +
      "writing {{$vars.name}} into a step: a workflow that uses a name not listed here can't run.",
    {},
    () => runListVariables(ctx),
    { annotations: { readOnlyHint: true } },
  );

  const offerSave = tool(
    'offer_save',
    'Show the save choices ("Save and turn on" / "Save as a draft" / "Keep tweaking") as tappable ' +
      'chips. Call it ONLY after a verified green run, say the offer in one warm sentence, then END ' +
      'your turn — the tap comes back as their next message.',
    {},
    () => Promise.resolve(runOfferSave(ctx)),
  );

  const readRun = tool(
    'read_run',
    "Read a run's record: per-step statuses and error details. Use it after a failed run_draft " +
      'to see exactly which step broke and why before fixing it.',
    { run_id: z.string().min(1).describe('The run id run_draft reported or list_runs listed') },
    ({ run_id }) => runReadRun(ctx, run_id),
    { annotations: { readOnlyHint: true } },
  );

  const findTrigger = tool(
    'find_trigger',
    'Find the exact trigger "type" for an app event ("a new row in the sheet", "a GitHub push"). ' +
      'Returns matching trigger types with their parameters. You do NOT need this for the two native ' +
      'kinds: "orchestr:webhook" (something sends us a request) and "orchestr:schedule" (every N ' +
      'minutes, or a cron time in a timezone) — use those directly. Once you have a type, SET THE TRIGGER by re-typing the canvas ' +
      'trigger node with apply_ops: {"op":"update_node","node_id":"trigger","node_type":"<type>", ' +
      '"parameters":{...}} — never a separate step.',
    {
      query: z.string().min(2).max(120).describe('The event in plain words, e.g. "new email" or "sheet row"'),
    },
    ({ query }) => runFindTrigger(ctx, query),
    { annotations: { readOnlyHint: true } },
  );

  const needConnection = tool(
    'need_connection',
    'Put a Connect button on a draft step that has no account to run as, or on an app trigger. Call it the ' +
      'moment you know (connections_status, or a run saying the step has no <app> account to run as), say in ' +
      'ONE sentence which account to connect and why, then keep going with what you can. It places nothing ' +
      'when the step already runs as an account or a Connect would not fix it — its result says what to do instead.',
    {
      node_id: z.string().min(1).describe('The draft step that needs the connection'),
      provider: z
        .string()
        .min(1)
        .describe('The app key — the part of the action type before the dot, e.g. "slack"'),
      provider_label: z.string().min(1).max(60).describe('The app name as a person says it, e.g. "Slack"'),
    },
    (input) => runNeedConnection(ctx, input),
  );

  const fillParamsTool = tool(
    'fill_params',
    "Fill ONE draft step's parameters from its full schema: say what the step should do (with the " +
      'concrete values you know, and the {{$vars.name}} to use for a variable: only what you write here ' +
      'reaches the step) and the parameters are generated, checked against the schema, and ' +
      'applied to the canvas. Use it for every catalog action instead of writing parameters by hand. ' +
      'Control steps (orchestr:*) you still set directly via apply_ops. The answer ends as one of apply_ops does.',
    {
      node_id: z.string().min(1).describe('The draft step to fill'),
      intent: z
        .string()
        .min(1)
        .max(500)
        .describe(
          'What the step should do, with concrete values ("post to #expense-review saying an expense of {{trigger.amount}} arrived"), or the variable in place of one ("post to {{$vars.channel}} saying …")',
        ),
    },
    ({ node_id, intent }) => runFillParams(ctx, node_id, intent),
  );

  const tools = [
    searchCatalog,
    readWorkflow,
    getActionSchema,
    applyOps,
    postBrief,
    askUser,
    noteAssumption,
    testStep,
    getSamples,
    runDraft,
    readRun,
    listRuns,
    connectionsStatus,
    listVariables,
    offerSave,
    findTrigger,
    needConnection,
    // The param sub-chain is measurable and droppable: no PARAM_MODEL, no tool.
    ...(ctx.paramCompleter ? [fillParamsTool] : []),
  ];

  return createSdkMcpServer({ name: 'composer', version: '0.1.0', tools });
}

interface ToolResult {
  // Index signature matches MCP's CallToolResult so tool() accepts the handler.
  [key: string]: unknown;
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

type LandedBatch = Extract<ApplyOpsResult, { ok: true }>;

/** What saving would say of the draft now, as the end of an answer: its new warnings, then why it is refused; nothing when it says neither. */
function saidBySaving({ warnings, mayBeOlder, refusals }: LandedBatch): string[] {
  const lead = mayBeOlder
    ? "Saving would warn of this. The draft couldn't be checked when their message came in, so some of it may be older than your changes:"
    : "Saving would now warn of this, and didn't when their message came in:";
  return [...listed(lead, warnings), ...listed("It can't be saved yet:", refusals)];
}

const listed = (lead: string, lines: string[]): string[] =>
  lines.length === 0 ? [] : [lead, ...lines.map((line) => `- ${line}`)];

/**
 * The apply_ops handler, exported for direct unit testing: a landed batch
 * updates the session draft AND emits op_applied to the canvas; a rejected
 * batch surfaces the validation detail to the agent as a tool error.
 */
export async function runApplyOps(ctx: ToolContext, ops: ComposeOp[]): Promise<ToolResult> {
  try {
    const batch = await landBatch(ctx, ops);
    if ('rejected' in batch) return batch.rejected;
    const { ir, applied } = batch.landed;
    const text = [summarizeDraft(ir), ...applied, ...batch.heard].join('\n');
    return { content: [{ type: 'text', text }] };
  } catch (err) {
    return toolError(err);
  }
}

/** Lands one batch on the draft and the canvas. `heard` ends the answer of every tool that does: what became of dropdown values, then what saving would say. */
async function landBatch(
  ctx: ToolContext,
  ops: ComposeOp[],
): Promise<{ landed: LandedBatch; heard: string[]; unmatched: string[] } | { rejected: ToolResult }> {
  const { ops: settled, notes, unmatched } = await settleDropdownValues(ctx, ops);
  const { draftIr, workflowId, turnKnown: known } = ctx.session;
  const against = { workflowId, known };
  const landed = await ctx.client.applyOps(draftIr, settled, against, sessionCaller(ctx.session));
  if (!landed.ok) {
    const text = `Batch rejected: ${landed.detail}`;
    return { rejected: { content: [{ type: 'text', text }], isError: true } };
  }
  ctx.session.draftIr = landed.ir;
  ctx.session.turnKnown = landed.known;
  ctx.emit({ event: 'op_applied', data: { ops: settled, ir: landed.ir } });
  return { landed, heard: [...notes, ...saidBySaving(landed)], unmatched };
}

// Every entry is an object: the client's canvas reaches the draft only through normalizeCanvas.
function draftNodes(ctx: ToolContext): Array<Record<string, unknown>> {
  const nodes = ctx.session.draftIr?.nodes;
  return Array.isArray(nodes) ? (nodes as Array<Record<string, unknown>>) : [];
}

function draftNode(ctx: ToolContext, id: unknown): Record<string, unknown> | undefined {
  return draftNodes(ctx).find((n) => n.id === id);
}

/** The node type an op writes parameters on — its own for an add, the draft's for an update. */
function opNodeType(ctx: ToolContext, op: ComposeOp): string | null {
  const node = op.node;
  if (op.op === 'add_node' && node && typeof node === 'object') {
    const type = (node as Record<string, unknown>).node_type;
    return typeof type === 'string' ? type : null;
  }
  if (op.op !== 'update_node') return null;
  if (typeof op.node_type === 'string') return op.node_type;
  const current = draftNode(ctx, op.node_id);
  return typeof current?.node_type === 'string' ? current.node_type : null;
}

// The parameters a node holds once `op` lands: an update merges its patch over the draft's, as apply-ops does, unless it re-types.
function standingParameters(
  ctx: ToolContext,
  op: ComposeOp,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  if (op.op !== 'update_node') return patch;
  const current = draftNode(ctx, op.node_id);
  if (typeof op.node_type === 'string' && op.node_type !== current?.node_type) return patch;
  const before = current?.parameters;
  return { ...(before && typeof before === 'object' ? (before as Record<string, unknown>) : {}), ...patch };
}

// A step's options load as the account its run would use; a trigger's as the account it names, else the caller's first active one for its app.
async function connectionForNode(
  ctx: ToolContext,
  entry: CatalogEntry,
  op: ComposeOp,
  nodeType: string,
  parameters: Record<string, unknown>,
): Promise<string | null> {
  if (entry.kind === 'trigger') {
    const own = parameters.connectionId;
    if (typeof own === 'string' && own) return own;
    const provider = nodeType.split('.')[0] ?? '';
    const connections = await ctx.client.listConnections(sessionCaller(ctx.session));
    return connections.find((c) => c.provider === provider && c.status === 'active')?.id ?? null;
  }
  const standing = standingParameters(ctx, op, parameters);
  const step = {
    id: 'step',
    name: 'step',
    node_type: nodeType,
    parameters: { connectionId: standing.connectionId, model: standing.model },
  };
  const [answer] = await ctx.client.runAs({ nodes: [step], edges: [] }, sessionCaller(ctx.session));
  return answer?.connection_id ?? null;
}

/** Resolve every option-backed parameter in the batch to a stored VALUE before it is applied. */
async function settleDropdownValues(
  ctx: ToolContext,
  ops: ComposeOp[],
): Promise<{ ops: ComposeOp[]; notes: string[]; unmatched: string[] }> {
  const settled: ComposeOp[] = [];
  const notes: string[] = [];
  const unmatched: string[] = [];
  for (const op of ops) {
    const parameters = op.parameters ?? (op.node as Record<string, unknown> | undefined)?.parameters;
    const nodeType = opNodeType(ctx, op);
    if (!nodeType || !parameters || typeof parameters !== 'object') {
      settled.push(op);
      continue;
    }
    const params = parameters as Record<string, unknown>;
    const entry = await ctx.client.getActionSchema(nodeType, sessionCaller(ctx.session));
    if (!entry) {
      settled.push(op);
      continue;
    }
    let connectionId: string | null | undefined;
    const resolution = await resolveDropdownParams(entry.parameters ?? {}, params, async (prop) => {
      connectionId ??= await connectionForNode(ctx, entry, op, nodeType, params);
      return ctx.client.loadOptions(nodeType, prop, connectionId, sessionCaller(ctx.session));
    });
    notes.push(...resolution.notes);
    unmatched.push(...resolution.unmatched);
    settled.push(
      op.op === 'add_node'
        ? { ...op, node: { ...(op.node as Record<string, unknown>), parameters: resolution.parameters } }
        : { ...op, parameters: resolution.parameters },
    );
  }
  return { ops: settled, notes, unmatched };
}

/** The post_brief handler: emit the (replacing) plan card; chat stays primary, so keep talking too. */
export function runPostBrief(ctx: ToolContext, brief: BriefData): ToolResult {
  ctx.emit({ event: 'brief', data: brief });
  return {
    content: [
      {
        type: 'text',
        text:
          brief.needs.length > 0
            ? 'Brief posted. Say it in a sentence, ask if it sounds right, and END your turn — build only after they confirm.'
            : 'Brief posted. Say it in a sentence; if this is a confirmed or trivial request, go ahead and build.',
      },
    ],
  };
}

export interface AskUserInput {
  question: string;
  options: string[];
  node_id?: string;
  fallback?: string;
}

/**
 * The ask_user handler — the A1 pause: emit the question, then AWAIT the
 * answer registry. The SSE stream idles until POST /api/composer/answer
 * resolves it (either surface: thread chip or canvas chip; first answer
 * wins) or the timeout fires, in which case the agent proceeds with its
 * stated fallback and must record it as an assumption.
 */
export async function runAskUser(
  ctx: ToolContext,
  input: AskUserInput,
  timeoutMs: number = QUESTION_TIMEOUT_MS,
): Promise<ToolResult> {
  let created: { questionId: string; outcome: Promise<import('./pending-answers').AnswerOutcome> };
  try {
    created = ctx.answers.create(ctx.session.id, timeoutMs);
  } catch {
    return {
      content: [
        {
          type: 'text',
          text: 'A question is already waiting for an answer — wait for it to resolve, then ask the next one.',
        },
      ],
      isError: true,
    };
  }
  const { questionId, outcome } = created;
  ctx.emit({
    event: 'question',
    data: {
      question_id: questionId,
      question: input.question,
      options: input.options,
      ...(input.node_id ? { node_id: input.node_id } : {}),
    },
  });
  const result = await outcome;
  if (result.kind === 'answered') {
    ctx.emit({
      event: 'question_resolved',
      data: { question_id: questionId, answer: result.answer },
    });
    return { content: [{ type: 'text', text: `They answered: "${result.answer}"` }] };
  }
  if (result.kind === 'timeout') {
    const fallback = input.fallback?.trim() || input.options[0] || '';
    ctx.emit({
      event: 'question_resolved',
      data: { question_id: questionId, answer: fallback, timed_out: true },
    });
    return {
      content: [
        {
          type: 'text',
          text: `No answer after ${Math.round(timeoutMs / 60_000)} minutes. Proceed with "${fallback}", record it with note_assumption on the step it concerns, and mention it when you wrap up.`,
        },
      ],
    };
  }
  return {
    content: [{ type: 'text', text: 'The conversation ended before an answer arrived. Stop here.' }],
    isError: true,
  };
}

/** The note_assumption handler: badge a draft step; unknown ids bounce back with the survivors. */
export function runNoteAssumption(ctx: ToolContext, input: { node_id: string; text: string }): ToolResult {
  const nodes = draftNodes(ctx);
  if (!nodes.some((n) => n.id === input.node_id)) {
    const ids = nodes.map((n) => String(n.id)).join(', ') || '(none)';
    return {
      content: [
        {
          type: 'text',
          text: `note_assumption: no draft step with id "${input.node_id}" — existing step ids: ${ids}. Add the step first.`,
        },
      ],
      isError: true,
    };
  }
  ctx.emit({ event: 'assumption', data: { node_id: input.node_id, text: input.text } });
  return { content: [{ type: 'text', text: 'Noted — the badge is on the step.' }] };
}

/** The get_action_schema handler: the FULL parameter schema for one exact type. */
export async function runGetActionSchema(ctx: ToolContext, type: string): Promise<ToolResult> {
  try {
    const entry = await ctx.client.getActionSchema(type.trim(), sessionCaller(ctx.session));
    if (!entry) {
      return {
        content: [
          {
            type: 'text',
            text: `Unknown action type "${type}" — use search_catalog and copy the exact "type" value.`,
          },
        ],
        isError: true,
      };
    }
    const text = [
      `type: ${entry.type}`,
      `name: ${entry.name}`,
      `description: ${entry.description}`,
      `auth: ${entry.auth}`,
      `parameters (full schema):\n${JSON.stringify(entry.parameters ?? {}, null, 1)}`,
    ].join('\n');
    return { content: [{ type: 'text', text }] };
  } catch (err) {
    return toolError(err);
  }
}

/** Cap serialized outputs so a verbose HTTP response doesn't flood the agent's context. */
function capJson(value: unknown, max = 1_800): string {
  const json = JSON.stringify(value);
  if (json === undefined) return 'null';
  return json.length <= max ? json : `${cutText(json, max)}… (truncated, ${json.length} chars total)`;
}

/**
 * The test_step handler: run one draft step in isolation, drop a bead, and
 * hand the agent the outcome. A failing test is a NORMAL tool result (the
 * loop acts on it) — isError is reserved for "the tool itself broke".
 */
export async function runTestStep(
  ctx: ToolContext,
  nodeId: string,
  sampleScope: Record<string, unknown>,
): Promise<ToolResult> {
  const nodes = draftNodes(ctx);
  const node = nodes.find((n) => n.id === nodeId);
  if (!node) {
    const ids = nodes.map((n) => String(n.id)).join(', ') || '(none)';
    return {
      content: [{ type: 'text', text: `test_step: no draft step with id "${nodeId}" — existing: ${ids}` }],
      isError: true,
    };
  }
  if ((ctx.session.fixAttempts.get(nodeId) ?? 0) >= MAX_FIX_ATTEMPTS) {
    return {
      content: [
        {
          type: 'text',
          text: `You've already fixed and re-tested "${nodeId}" ${MAX_FIX_ATTEMPTS} times this turn — stop here. Tell them plainly what keeps failing, what you tried, and what you need from them.`,
        },
      ],
      isError: true,
    };
  }
  try {
    const outcome = await ctx.client.testStep(
      {
        id: String(node.id),
        node_type: String(node.node_type),
        name: typeof node.name === 'string' ? node.name : undefined,
        parameters:
          node.parameters && typeof node.parameters === 'object'
            ? (node.parameters as Record<string, unknown>)
            : {},
      },
      sampleScope,
      sessionCaller(ctx.session),
    );
    if (outcome.ok) {
      ctx.emit({ event: 'step_result', data: { node_id: nodeId, status: 'passed' } });
      return {
        content: [
          { type: 'text', text: `Step "${nodeId}" passed. Output: ${capJson(outcome.outputs[nodeId])}` },
        ],
      };
    }
    ctx.session.fixAttempts.set(nodeId, (ctx.session.fixAttempts.get(nodeId) ?? 0) + 1);
    ctx.emit({
      event: 'step_result',
      data: { node_id: nodeId, status: 'failed', summary: cutText(outcome.detail, 200) },
    });
    const attempts = ctx.session.fixAttempts.get(nodeId) ?? 0;
    const strikeNote =
      attempts >= MAX_FIX_ATTEMPTS
        ? ` That's failure ${attempts} on this step — if your next fix doesn't feel certain, stop and tell them honestly instead of trying again.`
        : '';
    return { content: [{ type: 'text', text: `Step "${nodeId}" failed: ${outcome.detail}${strikeNote}` }] };
  } catch (err) {
    return toolError(err);
  }
}

/**
 * The run_draft handler: run the whole draft uncommitted. We mint the run id
 * so the record is readable either way; after the run, beads land per step
 * from the record (failures) or the outputs (successes), then one run_result.
 */
export async function runRunDraft(
  ctx: ToolContext,
  triggerPayload: Record<string, unknown>,
): Promise<ToolResult> {
  const draft = ctx.session.draftIr;
  if (!draft || !Array.isArray(draft.nodes) || draft.nodes.length === 0) {
    return {
      content: [{ type: 'text', text: 'run_draft: the canvas is empty — nothing to run.' }],
      isError: true,
    };
  }
  const repeat = ctx.session.lastFailedNodeId;
  if (repeat && (ctx.session.fixAttempts.get(repeat) ?? 0) >= MAX_FIX_ATTEMPTS) {
    return {
      content: [
        {
          type: 'text',
          text: `"${repeat}" has already failed ${MAX_FIX_ATTEMPTS} fix attempts this turn — don't run again. Stop and tell them plainly what keeps failing, what you tried, and what you need.`,
        },
      ],
      isError: true,
    };
  }
  const runId = randomUUID();
  try {
    const outcome = await ctx.client.runFromIr(
      { ir: draft, runId, workflowId: ctx.session.workflowId, triggerPayload },
      sessionCaller(ctx.session),
    );
    if (outcome.ok) {
      for (const nodeId of Object.keys(outcome.outputs)) {
        if (nodeId === 'trigger') continue;
        ctx.emit({ event: 'step_result', data: { node_id: nodeId, status: 'passed' } });
      }
      ctx.session.lastFailedNodeId = null;
      ctx.emit({ event: 'run_result', data: { status: 'passed', run_id: runId } });
      return {
        content: [
          {
            type: 'text',
            text: `The whole draft ran clean (run ${runId}). Outputs: ${capJson(outcome.outputs)}. If this verifies a build or a fix, show the save choices with offer_save — asking in words alone gives them nothing to tap.`,
          },
        ],
      };
    }
    // A step failed — pull the record so beads reflect per-step reality.
    let failedNodeId: string | undefined;
    let stepLines = '';
    try {
      const record = await ctx.client.readRun(runId, sessionCaller(ctx.session));
      for (const step of record.steps) {
        if (!step.node_id) continue;
        const failed = step.status === 'error';
        if (failed && !failedNodeId) failedNodeId = step.node_id;
        ctx.emit({
          event: 'step_result',
          data: {
            node_id: step.node_id,
            status: failed ? 'failed' : 'passed',
            ...(failed && step.error ? { summary: cutText(step.error, 200) } : {}),
          },
        });
      }
      stepLines = formatRunRecord(record);
    } catch {
      stepLines = '(run record not readable)';
    }
    if (failedNodeId) {
      ctx.session.fixAttempts.set(failedNodeId, (ctx.session.fixAttempts.get(failedNodeId) ?? 0) + 1);
      ctx.session.lastFailedNodeId = failedNodeId;
    }
    ctx.emit({
      event: 'run_result',
      data: { status: 'failed', run_id: runId, ...(failedNodeId ? { failed_node_id: failedNodeId } : {}) },
    });
    return {
      content: [
        {
          type: 'text',
          text: `The draft run failed (run ${runId}): ${outcome.detail}\n${stepLines}`,
        },
      ],
    };
  } catch (err) {
    return toolError(err);
  }
}

/** The offer_save handler: the accept chips (fixed set, client-rendered). */
export function runOfferSave(ctx: ToolContext): ToolResult {
  ctx.emit({ event: 'offer', data: { offer_id: randomUUID() } });
  return {
    content: [
      {
        type: 'text',
        text: 'Save choices are showing. Say the offer in one warm sentence and end your turn — their tap arrives as the next message.',
      },
    ],
  };
}

/** The list_runs handler: workflow-scoped history, newest first. */
const SAMPLES_CHAR_CAP = 3500;
const SECRET_KEY = /token|secret|password|api[_-]?key|authorization|credential/i;

/** Hide secret-shaped values and stringify within a size cap — samples pass through chat. */
function renderSamples(outputs: Record<string, unknown>): string {
  const scrub = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(scrub);
    if (value !== null && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) out[k] = SECRET_KEY.test(k) ? '[hidden]' : scrub(v);
      return out;
    }
    return value;
  };
  const text = JSON.stringify(scrub(outputs), null, 1) ?? '{}';
  return text.length > SAMPLES_CHAR_CAP
    ? `${cutText(text, SAMPLES_CHAR_CAP)}\n… (truncated — big values cut, structure above is complete enough to wire refs)`
    : text;
}

export async function runGetSamples(ctx: ToolContext): Promise<ToolResult> {
  if (!ctx.session.workflowId) {
    return {
      content: [
        {
          type: 'text',
          text: 'get_samples: this canvas is unsaved — no run history exists yet. Use clearly-labeled example values and SAY they are examples.',
        },
      ],
    };
  }
  try {
    const outputs = await ctx.client.latestRunSamples(ctx.session.workflowId, sessionCaller(ctx.session));
    if (!outputs) {
      return {
        content: [
          {
            type: 'text',
            text: 'No completed runs yet — any values you test with are examples; say so plainly.',
          },
        ],
      };
    }
    return {
      content: [
        {
          type: 'text',
          text: `Last completed run, keyed by ref root ({{<key>.path}}):\n${renderSamples(outputs)}`,
        },
      ],
    };
  } catch (err) {
    return {
      content: [
        { type: 'text', text: `get_samples failed: ${err instanceof Error ? err.message : String(err)}` },
      ],
      isError: true,
    };
  }
}

export async function runListRuns(ctx: ToolContext, limit: number): Promise<ToolResult> {
  if (!ctx.session.workflowId) {
    return {
      content: [
        {
          type: 'text',
          text: 'list_runs: this session has no workflow — run history lives on saved workflows.',
        },
      ],
      isError: true,
    };
  }
  try {
    const runs = await ctx.client.listRuns(ctx.session.workflowId, limit, sessionCaller(ctx.session));
    if (runs.length === 0) {
      return { content: [{ type: 'text', text: 'No runs recorded for this workflow yet.' }] };
    }
    const lines = runs.map(
      (r) =>
        `- ${r.run_id} · ${r.status}${r.started_at ? ` · ${r.started_at}` : ''}${r.error ? ` — ${cutText(r.error, 200)}` : ''}`,
    );
    return { content: [{ type: 'text', text: `Runs (newest first):\n${lines.join('\n')}` }] };
  } catch (err) {
    return toolError(err);
  }
}

/** The connections_status handler: provider + status, read-only. */
export async function runConnectionsStatus(ctx: ToolContext): Promise<ToolResult> {
  try {
    const connections = await ctx.client.listConnections(sessionCaller(ctx.session));
    if (connections.length === 0) {
      return {
        content: [{ type: 'text', text: 'No app connections yet — steps that need one will say so.' }],
      };
    }
    const lines = connections.map(
      (c) =>
        `- ${c.provider}${c.display_name ? ` (${c.display_name})` : ''}: ${c.status}${c.one_click ? ', one-click' : ''} [connection_id: ${c.id}]${accountNote(c.account)}`,
    );
    return {
      content: [
        {
          type: 'text',
          text:
            `Connections:\n${lines.join('\n')}\n\n` +
            "A step runs as the account its `connectionId` names, or — naming none — as the person's only " +
            'active account for its app. If a run fails saying they have several, ask which and set that ' +
            "step's connectionId to its id above with update_node (never ask the person to reconnect an " +
            'account that is already active).\n\n' +
            'A step can use the account it runs as: {{$account.email}}, {{$account.handle}}, {{$account.id}} or ' +
            "{{$account.name}}, filled with whichever account runs the step. It works only for a field that step's " +
            'account lists above.',
        },
      ],
    };
  } catch (err) {
    return toolError(err);
  }
}

/** The list_variables handler: names, types and where each is set, read-only. */
export async function runListVariables(ctx: ToolContext): Promise<ToolResult> {
  try {
    const variables = await ctx.client.listVariables(sessionCaller(ctx.session));
    if (variables.length === 0) {
      const text = `This workspace has no variables yet. ${ADD_A_VARIABLE}`;
      return { content: [{ type: 'text', text }] };
    }
    const lines = variables.map(({ name, type, set_in, not_set_in }) => {
      const set = set_in.length > 0 ? `set in ${set_in.join(', ')}` : 'not set anywhere';
      const missing =
        set_in.length > 0 && not_set_in.length > 0 ? `, not set in ${not_set_in.join(', ')}` : '';
      return `- {{$vars.${name}}} (${type}): ${set}${missing}`;
    });
    const text =
      `Variables:\n${lines.join('\n')}\n\n` +
      'A step holds the reference, and each run fills in the value of the environment it runs in; a test here ' +
      'uses the value under Default. A run, and going live in an environment, is refused while a variable the ' +
      'workflow uses is not set there. This list leaves the values out; the result of a step can hold one. ' +
      `You can't change them. ${ADD_A_VARIABLE}`;
    return { content: [{ type: 'text', text }] };
  } catch (err) {
    return toolError(err);
  }
}

const ADD_A_VARIABLE =
  'Only an owner or admin of the workspace can add or set one, in Integrations, under Environments.';

/** What a connection's provider said about the account behind it, for the composer's list. */
function accountNote(account: ComposerAccount | null): string {
  if (!account) return '';
  if (account.subject === 'workspace') {
    return ` — in the workspace ${account.name ?? account.id ?? 'with no name'} (no person to address)`;
  }
  const fields = (['email', 'handle', 'id', 'name'] as const)
    .filter((field) => account[field] !== null)
    .map((field) => `${field} ${account[field]}`);
  return fields.length > 0 ? ` — signs in as ${fields.join(', ')}` : '';
}

/** The read_run handler: the per-step record, formatted for the fix loop. */
export async function runReadRun(ctx: ToolContext, runId: string): Promise<ToolResult> {
  try {
    const record = await ctx.client.readRun(runId, sessionCaller(ctx.session));
    return { content: [{ type: 'text', text: formatRunRecord(record) }] };
  } catch (err) {
    return toolError(err);
  }
}

function formatRunRecord(record: RunRecord): string {
  const steps = record.steps
    .map((s) => `  - ${s.node_id ?? '(unknown)'}: ${s.status}${s.error ? ` — ${cutText(s.error, 300)}` : ''}`)
    .join('\n');
  return [
    `run ${record.run_id}: ${record.status}${record.error ? ` — ${cutText(record.error, 300)}` : ''}`,
    steps || '  (no step records)',
  ].join('\n');
}

/**
 * The find_trigger handler: search the trigger catalog for an app
 * event and return exact types + params. The agent then re-types the canvas
 * trigger node with apply_ops — there is no separate trigger row. The two native
 * kinds (orchestr:webhook / orchestr:schedule) need no lookup.
 */
export async function runFindTrigger(ctx: ToolContext, query: string): Promise<ToolResult> {
  try {
    const catalog = await ctx.client.listTriggerCatalog(sessionCaller(ctx.session));
    const tokens = query
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 2);
    const scored = catalog
      // App/polling triggers only — the two native kinds are used directly.
      .filter((e) => e.type.includes('.'))
      .map((e) => {
        const hay = `${e.type} ${e.name} ${e.description}`.toLowerCase();
        const score = tokens.reduce((n, t) => n + (hay.includes(t) ? 1 : 0), 0);
        return { e, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 8);
    if (scored.length === 0) {
      return {
        content: [
          {
            type: 'text',
            text: `No app trigger matches "${query}". If they want a timed run use orchestr:schedule (parameters:{interval_minutes:N}); for "something sends us a request" use orchestr:webhook. Re-type the trigger node with apply_ops.`,
          },
        ],
      };
    }
    const lines = scored.map(({ e }) => {
      const params = Object.keys(e.parameters ?? {});
      const paramNote = params.length ? ` (parameters: ${params.join(', ')})` : '';
      return `- ${e.type} — ${e.name}${e.description ? `: ${e.description}` : ''}${paramNote}`;
    });
    return {
      content: [
        {
          type: 'text',
          text: `Trigger types for "${query}":\n${lines.join('\n')}\n\nSet one by re-typing the trigger node: apply_ops {"op":"update_node","node_id":"trigger","node_type":"<type>","parameters":{...}}.`,
        },
      ],
    };
  } catch (err) {
    return toolError(err);
  }
}

/** The need_connection handler: pin a Connect chip on a draft step (cleared by a green re-test) — only where the canvas shows one. */
export async function runNeedConnection(
  ctx: ToolContext,
  input: { node_id: string; provider: string; provider_label: string },
): Promise<ToolResult> {
  const nodes = draftNodes(ctx);
  const node = nodes.find((n) => n.id === input.node_id);
  if (!node) {
    const ids = nodes.map((n) => String(n.id)).join(', ') || '(none)';
    return {
      content: [
        {
          type: 'text',
          text: `need_connection: no draft step with id "${input.node_id}" — existing step ids: ${ids}.`,
        },
      ],
      isError: true,
    };
  }
  const label = input.provider_label.trim();
  let placed = 'The Connect button is on the step.';
  if (!isAppTrigger(node)) {
    const asked = await askRunAs(ctx, node, input.node_id);
    // Fail-open, as the canvas shows a composer's Connect while the rule can't be asked.
    if ('failed' in asked) {
      placed = `Sarati couldn't check which account the step runs as (${asked.failed}), so the Connect button is on the step.`;
    } else {
      const instead = connectIsNoFix(asked.answer, label);
      if (instead) {
        resolveStandingNeed(ctx, input.node_id);
        return { content: [{ type: 'text', text: `No Connect button was placed: ${instead}` }] };
      }
    }
  }
  ctx.emit({
    event: 'connection_needed',
    data: { node_id: input.node_id, provider: input.provider.trim().toLowerCase(), provider_label: label },
  });
  return {
    content: [
      {
        type: 'text',
        text: `${placed} Say in one sentence which account and why, keep going with what you can, and re-test that step when a note says the connection landed.`,
      },
    ],
  };
}

async function askRunAs(
  ctx: ToolContext,
  node: Record<string, unknown>,
  nodeId: string,
): Promise<{ answer: StepRunAs | undefined } | { failed: string }> {
  try {
    const steps = await ctx.client.runAs({ nodes: [node], edges: [] }, sessionCaller(ctx.session));
    return { answer: steps.find((step) => step.node_id === nodeId) };
  } catch (err) {
    return { failed: err instanceof Error ? err.message : String(err) };
  }
}

function resolveStandingNeed(ctx: ToolContext, nodeId: string): void {
  if (ctx.session.snapshot.connectionNeeds.has(nodeId)) {
    ctx.emit({ event: 'connection_resolved', data: { node_id: nodeId } });
  }
}

// The canvas shows a composer's Connect on a step only while it has no account to run as.
function connectIsNoFix(answer: StepRunAs | undefined, label: string): string | null {
  if (!answer) return 'the step uses no account, so there is nothing to connect.';
  if (answer.connection_id) {
    return `the step already runs as their ${label} account. If it failed on authentication, that sign-in stopped working. Under Integrations, Reconnect shows only on an account marked as needing attention, and signs in again in place of it; one still marked active has none, and connecting ${label} again adds a second account beside it — have them remove the one that stopped working. Then re-test, and if it then fails on its account, call need_connection on it again for what to do.`;
  }
  if (answer.state === 'several') {
    return `${answer.message ?? 'they have several accounts for it'}. Ask which with ask_user and set the step's connectionId to it with update_node.`;
  }
  if (answer.state === 'none') return null;
  return `${answer.message ?? 'its account cannot run it'}. ${pickInstead(answer, label)}`;
}

// A chosen account the step can't run as is cleared, so the rule decides at run time; an id is written only for a pick they make.
function pickInstead(answer: StepRunAs, label: string): string {
  const kind = answer.state === 'needs_managed' ? 'one-click' : 'active';
  const [only, ...more] = answer.accounts;
  if (!only) {
    return `They have no ${kind} ${label} account it can run as: set the step's connectionId to null with update_node, then call need_connection again so they can connect one.`;
  }
  if (more.length === 0) {
    return `Set the step's connectionId to null with update_node: with none chosen it runs as their only ${kind} ${label} account, decided when it runs — never write that account's id into the step.`;
  }
  return `They have ${answer.accounts.length} ${kind} ${label} accounts it can run as: ask which with ask_user, then set the step's connectionId to that one with update_node.`;
}

function isAppTrigger(node: Record<string, unknown>): boolean {
  const type = typeof node.node_type === 'string' ? node.node_type : '';
  const metadata = node.metadata as { trigger?: unknown } | undefined;
  return type.includes('.') && (metadata?.trigger === true || /trigger$/i.test(type));
}

/** The longest step name a warning says whole; of a longer one it may say one character less and "…". */
const MAX_NAME_SAID = 80;

/** How a warning about a value in the step called `name` begins, whether or not it says a long name whole. */
const warnedAs = (name: string): string =>
  name.length <= MAX_NAME_SAID ? `"${name}" ` : `"${cutText(name, MAX_NAME_SAID - 1)}`;

/** What to say instead of filling `nodeId` in again this turn; null while it may be. */
function filledEnough(ctx: ToolContext, nodeId: string): string | null {
  if ((ctx.session.wrongFills.get(nodeId) ?? 0) < MAX_FIX_ATTEMPTS) return null;
  return `You've filled in "${nodeId}" ${MAX_FIX_ATTEMPTS} times this turn and it still isn't right — stop here. Tell them plainly what is wrong, what you tried, and what you need from them; once they've answered, set it with update_node.`;
}

/**
 * The fill_params handler (A4): a focused secondary completion fills ONE
 * step's parameters from its real schema, validated in code, then applied
 * through the same apply_ops path (canvas updates + server-side validation).
 */
export async function runFillParams(ctx: ToolContext, nodeId: string, intent: string): Promise<ToolResult> {
  if (!ctx.paramCompleter) {
    return {
      content: [
        {
          type: 'text',
          text: 'fill_params is not enabled — use get_action_schema and set the parameters yourself.',
        },
      ],
      isError: true,
    };
  }
  const nodes = draftNodes(ctx);
  const node = nodes.find((n) => n.id === nodeId);
  if (!node) {
    const ids = nodes.map((n) => String(n.id)).join(', ') || '(none)';
    return {
      content: [{ type: 'text', text: `fill_params: no draft step with id "${nodeId}" — existing: ${ids}` }],
      isError: true,
    };
  }
  const type = String(node.node_type);
  if (type.startsWith('orchestr:')) {
    return {
      content: [
        {
          type: 'text',
          text: `fill_params: "${type}" is a control step — set its parameters directly with apply_ops.`,
        },
      ],
      isError: true,
    };
  }
  const enough = filledEnough(ctx, nodeId);
  if (enough) return { content: [{ type: 'text', text: enough }], isError: true };
  try {
    const entry = await ctx.client.getActionSchema(type, sessionCaller(ctx.session));
    if (!entry) {
      return {
        content: [{ type: 'text', text: `fill_params: unknown action type "${type}".` }],
        isError: true,
      };
    }
    const current =
      node.parameters && typeof node.parameters === 'object'
        ? (node.parameters as Record<string, unknown>)
        : {};
    const filled = await fillParams(ctx.paramCompleter, entry, intent, current);
    if (!filled.ok) {
      return {
        content: [
          {
            type: 'text',
            text: `fill_params: ${filled.detail}. Fall back to get_action_schema and set the parameters yourself.`,
          },
        ],
        isError: true,
      };
    }
    const batch = await landBatch(ctx, [{ op: 'update_node', node_id: nodeId, parameters: filled.params }]);
    if ('rejected' in batch) return batch.rejected;
    const named = warnedAs(typeof node.name === 'string' && node.name ? node.name : nodeId);
    const wrong =
      batch.unmatched.length > 0 || batch.landed.valueWarnings.some((line) => line.startsWith(named));
    ctx.session.wrongFills.set(nodeId, wrong ? (ctx.session.wrongFills.get(nodeId) ?? 0) + 1 : 0);
    const stop = filledEnough(ctx, nodeId);
    const set = `Parameters set on "${nodeId}": ${capJson(filled.params)}`;
    return { content: [{ type: 'text', text: [set, ...batch.heard, ...(stop ? [stop] : [])].join('\n') }] };
  } catch (err) {
    return toolError(err);
  }
}

/** Compact post-apply summary so the agent tracks canvas state without re-reading it. */
export function summarizeDraft(ir: Record<string, unknown>): string {
  const nodes = Array.isArray(ir.nodes) ? (ir.nodes as Array<Record<string, unknown>>) : [];
  const edges = Array.isArray(ir.edges) ? (ir.edges as Array<Record<string, unknown>>) : [];
  const nodeList = nodes.map((n) => `${String(n.id)} (${String(n.node_type)})`).join(', ');
  const edgeList = edges
    .map((e) => `${String(e.source_node_id)}:${String(e.source_port)}→${String(e.target_node_id)}`)
    .join(', ');
  return `Applied. Canvas now has ${nodes.length} step(s): ${nodeList || '(none)'}${
    edges.length > 0 ? ` — wired: ${edgeList}` : ''
  }`;
}

function formatEntry(e: CatalogEntry): string {
  const params = Object.entries(e.parameters ?? {})
    .filter(([, v]) => v && typeof v === 'object')
    .map(([key, v]) => {
      const p = v as { type?: unknown; required?: unknown; description?: unknown };
      const req = p.required === true ? 'required' : 'optional';
      const desc = typeof p.description === 'string' ? ` — ${cutText(p.description, 120)}` : '';
      const kind = typeof p.type === 'string' ? p.type : 'unknown';
      return `  - ${key} (${kind}, ${req})${desc}`;
    })
    .join('\n');
  return [
    `type: ${e.type}`,
    `name: ${e.name}${e.category ? ` [${e.category}]` : ''}`,
    `description: ${cutText(e.description, 240)}`,
    params ? `parameters:\n${params}` : 'parameters: (none)',
  ].join('\n');
}

function toolError(err: unknown): { content: Array<{ type: 'text'; text: string }>; isError: true } {
  return {
    content: [{ type: 'text' as const, text: err instanceof Error ? err.message : String(err) }],
    isError: true,
  };
}
