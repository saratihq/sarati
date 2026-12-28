import { isReplyNode, isTriggerNode, unusedTimeLimit } from '../compiler/compile-ir';
import { type Read, readForCall, readForRun, whyNotAsPaths } from '../compiler/compile-for-run';
import {
  AGENT_TOOL_PORT_TYPE,
  type FilledIn,
  filledOneByOne,
  ROUTED_PORT_TYPES,
  ToolInTheFlow,
  valuesFilledIn,
} from '../compiler/compile-ir-dag';
import { readsOfFailed, stepsMadeLate, TooManyWays, wiresLeftOut } from '../compiler/failure-changes';
import { whyLeftOut } from '../compiler/failure-words';
import { ignoredErrorWires } from '../compiler/ignored-wires';
import {
  lintDataRefs,
  NO_OUTPUT_TYPES,
  type RefWarning,
  rootsReadFirst,
  rootsReadIn,
  writtenIn,
} from '../compiler/ref-lint';
import { RunOrder } from '../compiler/run-order';
import { VARS_ROOT } from '../runtime/variable-rules';
import { varsUsedIn } from '../compiler/vars-used';
import { DomainError } from '../common/domain-error';
import { errorMessage } from '../common/error-message';
import { isRecord } from '../common/json-util';
import { cut, nameSaid } from '../common/said';
import { failsOnManaged } from '../connections/composio-direct-overrides';
import { firesOnSlackMessages, NO_SLACK_MESSAGES } from '../connections/composio-slack-app';
import { edgePortType, type IRNode, MAIN_PORT_TYPE, type WorkflowIR } from '../ir/models';
import { composioTriggerSpec, pollNotServedMessage } from '../providers/composio-trigger.registry';
import { appSlugOf, isAppTriggerType, isRoutableActionType } from '../providers/sdk-actions.registry';
import { accountRefFields, accountRefText } from '../runtime/account-ref';
import {
  type DagDelayNode,
  type DagNode,
  type DagPlan,
  type DagWaitForEventNode,
  failureOf,
  type Guard,
} from '../runtime/dag-plan';
import { childPlans } from '../runtime/event-wait';
import { planRefusal, PlanTooLarge } from '../runtime/plan-size';
import { usesText } from '../runtime/reference-grammar';
import { wholeReference } from '../runtime/reference-scan';
import {
  clashMessage,
  namesFilledInBy,
  nameClashes,
  neverFinishes,
  TRIGGER_NAME,
} from '../runtime/run-names';
import { ReplyWays, repliesInLoops, type Turn } from '../runtime/reply-ways';
import { isRouter, lastStepsRunTogether, loopsThatAnswer } from '../runtime/terminal-output';
import { AGENT_TOOL_PUBLIC, contractOfDocument } from '../runtime/workflow-tool-contract';
import {
  CHAT_RUN_TIMEOUT_MS,
  INCOMING_CHAT_PUBLIC,
  NATIVE_TRIGGER_TYPES,
  type UnreadListing,
} from '../triggers/trigger-catalog.service';
import { type Astray, type LostTools, lostTools, onlyTools, toolNoAgentMayHave } from './lost-tools';

/** A node id is a caller-assigned stable identifier (invariant #13) — this is its ONE format rule. */
export const NODE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,59}$/;

/** Why `id` can't be a node's id, or null when it can. */
export function nodeIdProblem(id: string): string | null {
  return NODE_ID_RE.test(id)
    ? null
    : `Node id "${id}" is invalid — use a short identifier (letters, digits, _ or -, max 60 chars).`;
}

/** Why a document can't be compiled: the first id of a step that is none, which a plan would repeat at every place that reads the step; null when all are. */
export function wrongIdIn(ir: { nodes?: unknown }): string | null {
  for (const { id } of nodesOf(ir)) {
    const problem = nodeIdProblem(id);
    if (problem) return problem;
  }
  return null;
}

/** The minimum a node must show to be categorised: its type, plus the app-trigger marker. */
type CategorizableNode = Pick<DocNode, 'node_type'> & { metadata?: Record<string, unknown> };

/**
 * A node's category. "Is it a trigger?" is NOT re-answered here — `isTriggerNode` is the ONE
 * definition site, so the whole family (`orchestr:tool_trigger`, any `*trigger` type, a
 * `metadata.trigger` app trigger) categorises exactly as the compiler peels it. Every other match
 * is on the EXACT `orchestr:*` type, never a substring: an app action merely CONTAINING "if"/"set"
 * (slack.set_topic, github.merge_pull_request) is a plain action.
 */
export function getNodeCategory(nodeType: string, metadata?: Record<string, unknown>): string {
  if (isTriggerNode({ node_type: nodeType, ...(metadata ? { metadata } : {}) })) return 'trigger';
  if (nodeType === 'orchestr:agent') return 'action';
  if (nodeType === 'orchestr:if' || nodeType === 'orchestr:switch' || nodeType === 'orchestr:loop') {
    return 'logic';
  }
  if (nodeType === 'orchestr:code') return 'transform';
  return 'action';
}

/** Can a `port_type:'tool'` edge leave this step (invariant #14)? */
export function hasTools(node: { node_type: string }): boolean {
  return node.node_type === 'orchestr:agent';
}

/** Can a `port_type:'tool'` edge bind this target as an agent tool (invariant #14)? */
export function isToolEligibleTarget(node: CategorizableNode): boolean {
  if (node.node_type === 'orchestr:agent' || isReplyNode(node)) return false;
  return getNodeCategory(node.node_type, node.metadata) === 'action';
}

/** One thing wrong with a document, named precisely enough for a caller to fix it. */
export interface ValidationError {
  code: string;
  message: string;
  node_id?: string;
  node_name?: string;
  node_type?: string;
}

/** A node whose type needs a credential, and whether the step actually carries one. */
export interface ConnectionRequirement {
  node_id: string;
  node_name: string;
  node_type: string;
  auth: string;
  configured: boolean;
}

/** The full answer to "will this commit, compile and actually run?", its steps called by the start of their names and each list of what is wrong cut to its first {@link MOST_TOLD}. */
export interface ValidationReport {
  valid: boolean;
  /** Blocking: a commit carrying any of these is refused. */
  errors: ValidationError[];
  /** Advisory: real problems the engine tolerates, so they never block history. */
  warnings: ValidationError[];
  ref_warnings: string[];
  unconfigured_connections: ConnectionRequirement[];
}

/** What the catalog knows about a type; supplied by the caller so this module stays free of DI. */
export interface CatalogFacts {
  controlTypes: ReadonlySet<string>;
  /** The auth requirement declared for a type — `'none'` when it needs no credential. */
  authOf(nodeType: string): string;
  /** Whether the type is a TRIGGER in this instance's catalog — the diagnosis for an unmarked one. */
  isTriggerType(nodeType: string): boolean;
}

/** {@link CatalogFacts} plus the trigger list of the workspace a document is judged for — what the author gate reads. */
export interface AuthoringFacts extends CatalogFacts {
  /** Whether the trigger picker offers `type` there, or why it can't say: only Composio's listing could, and it can't be read now. */
  offersTrigger: (nodeType: string) => boolean | UnreadListing;
  /** The names of the variables the workspace has. */
  variables: ReadonlySet<string>;
  /** Whether one-click (managed) accounts work there: it has a Composio key. */
  oneClick: boolean;
}

interface DocNode {
  id: string;
  name: string;
  /** RAW, as `position` is. */
  givenName: unknown;
  node_type: string;
  parameters: Record<string, unknown>;
  /** RAW, never defaulted: the gate's job is to say whether the author supplied a usable one. */
  position: unknown;
  metadata?: Record<string, unknown>;
}

function nodesOf(ir: Record<string, unknown>): DocNode[] {
  const raw = Array.isArray(ir.nodes) ? (ir.nodes as Record<string, unknown>[]) : [];
  return raw.filter(isRecord).map((node) => ({
    id: typeof node.id === 'string' ? node.id : '',
    name: typeof node.name === 'string' ? node.name : '',
    givenName: node.name,
    node_type: typeof node.node_type === 'string' ? node.node_type : '',
    parameters: isRecord(node.parameters) ? node.parameters : {},
    position: node.position,
    metadata: isRecord(node.metadata) ? node.metadata : undefined,
  }));
}

/** A drawable, diffable coordinate: both axes present and finite. */
function hasUsablePosition(position: unknown): boolean {
  if (!isRecord(position)) return false;
  return [position.x, position.y].every((v) => typeof v === 'number' && Number.isFinite(v));
}

/** `ir` with its steps called as a report calls them: what is said of a document is read from this one. */
const withNamesSaid = (ir: Record<string, unknown>): Record<string, unknown> =>
  withNames(ir, ({ name }) => (typeof name === 'string' ? nameSaid(name) : name));

function withNames(
  ir: Record<string, unknown>,
  nameOf: (node: Record<string, unknown>) => unknown,
): Record<string, unknown> {
  if (!Array.isArray(ir.nodes)) return ir;
  return {
    ...ir,
    nodes: ir.nodes.map((node: unknown) => (isRecord(node) ? { ...node, name: nameOf(node) } : node)),
  };
}

/** What the steps of `ir` fill in, for `renamed`, which is `ir` under {@link withNames}: a name changes nothing of it. */
function filledUnder(
  renamed: Record<string, unknown>,
  ir: Record<string, unknown>,
  filled: FilledIn[],
): FilledIn[] {
  if (renamed === ir) return filled;
  const called = renamed.nodes as IRNode[];
  const at = new Map((ir.nodes as IRNode[]).map((node, i) => [node, called[i]!]));
  return filled.map(({ node, values }) => ({ node: at.get(node)!, values }));
}

const MOST_TOLD = 100;

function firstOf<T>(list: T[], more: (text: string) => T): T[] {
  if (list.length <= MOST_TOLD) return list;
  return [...list.slice(0, MOST_TOLD), more(`And ${counted(list.length - MOST_TOLD)} more.`)];
}

/** What a run fails at whenever it gets there, then what it can fail at; all else that is warned of comes after. */
const WORST: readonly ReadonlySet<string>[] = [
  new Set(['fails_on_one_click', 'loop_without_list']),
  new Set(['reads_too_soon', 'reply_too_soon']),
];

/** `warnings` with those of a step that fails first, as a reader may see only the first. */
function worstFirst(warnings: ValidationError[]): ValidationError[] {
  const rank = ({ code }: ValidationError): number => {
    const at = WORST.findIndex((codes) => codes.has(code));
    return at < 0 ? WORST.length : at;
  };
  return warnings.toSorted((a, b) => rank(a) - rank(b));
}

const firstProblems = (list: ValidationError[]): ValidationError[] =>
  firstOf(list, (message) => ({ code: 'and_more', message }));

function answered(report: ValidationReport): ValidationReport {
  return {
    ...report,
    errors: firstProblems(report.errors),
    warnings: firstProblems(report.warnings),
    ref_warnings: firstOf(report.ref_warnings, String),
  };
}

function edgesOf(ir: Record<string, unknown>): Record<string, unknown>[] {
  const raw = Array.isArray(ir.edges) ? (ir.edges as Record<string, unknown>[]) : [];
  return raw.filter((edge) => edge !== null);
}

/** The first entry among the steps that is none, else the first empty one among the connections; null where there is neither. */
function strayIn(ir: Record<string, unknown>): ValidationError | null {
  const stray = (list: string, needs: string, isOne: (entry: unknown) => boolean): ValidationError | null => {
    const entries = ir[list] as unknown[];
    const at = entries.findIndex((entry) => !isOne(entry));
    if (at < 0) return null;
    const is = entries[at] === null ? 'empty' : 'not an object';
    return {
      code: 'invalid_workflow_structure',
      message: `Entry ${at + 1} of "${list}" is ${is}. Remove it, or give it ${needs}.`,
    };
  };
  return (
    stray('nodes', 'an "id" and a "node_type"', isRecord) ??
    stray('edges', 'a "source_node_id" and a "target_node_id"', (entry) => entry !== null)
  );
}

const NO_POSITION = 'invalid_node_position';

/** Layout is presentation, not history: a run does fine without, so this never blocks, and is said after all else. */
function withoutPosition(nodes: DocNode[]): ValidationError[] {
  return nodes
    .filter((node) => !hasUsablePosition(node.position))
    .map((node) => ({
      code: NO_POSITION,
      node_id: node.id,
      node_name: node.name,
      message: `Node "${node.id}" has no usable canvas position — set "position": {"x": <finite number>, "y": <finite number>}, or every such node stacks at the canvas origin.`,
    }));
}

function checkNodes(
  nodes: DocNode[],
  facts: AuthoringFacts,
  errors: ValidationError[],
  warnings: ValidationError[],
): void {
  const seen = new Set<string>();
  for (const node of nodes) {
    const idProblem = nodeIdProblem(node.id);
    if (idProblem) {
      errors.push({ code: 'invalid_node_id', node_id: node.id, node_name: node.name, message: idProblem });
    }
    if (seen.has(node.id)) {
      errors.push({
        code: 'duplicate_node_id',
        node_id: node.id,
        message: `Two nodes share the id "${node.id}" — ids are identity, so they must be unique.`,
      });
    }
    seen.add(node.id);
    if (typeof (node.givenName ?? '') !== 'string') {
      errors.push({
        code: 'invalid_node_name',
        node_id: node.id,
        message: `Node "${node.id}" has a name that isn't text — set "name" to a string, or leave it out.`,
      });
    }

    if (!node.node_type) {
      errors.push({
        code: 'missing_node_type',
        node_id: node.id,
        node_name: node.name,
        message: `Node "${node.id}" has no node_type.`,
      });
      continue;
    }
    if (isTriggerNode(node)) {
      checkTriggerType(node, facts, errors, warnings);
      continue;
    }
    const problem = stepTypeProblem(node, facts);
    if (problem) errors.push(problem);
  }
}

/** Why the trigger list offers no `type`, worded once for this gate and the composer's retype. */
export function unknownTriggerTypeHint(type: string): string {
  return (
    whyNotOffered(type) ??
    `"${type}" is not a known trigger type — pick one from the trigger picker, or search the catalog for kind "trigger" and copy its exact "type"; the built-in ones are ${NATIVE_TRIGGER_TYPES.join(', ')}`
  );
}

/** Why the list leaves out `type`, a trigger that exists; null for any other. */
function whyNotOffered(type: string): string | null {
  // Hand-polled types are left out of the list only where the instance provides its own Composio account.
  const handPolled = composioTriggerSpec(type);
  if (handPolled) return pollNotServedMessage(handPolled);
  return firesOnSlackMessages(type) ? NO_SLACK_MESSAGES : null;
}

function unknownTriggerMessage(node: DocNode): string {
  const hint = unknownTriggerTypeHint(node.node_type);
  return whyNotOffered(node.node_type)
    ? `Node "${node.id}" is this workflow's trigger. ${hint}.`
    : `Node "${node.id}" is this workflow's trigger, but ${hint}. As it is, the trigger never fires.`;
}

/** Why trigger node `nodeId`'s `type` is admitted unchecked, worded once for this gate and the composer's retype. */
export function uncheckedTriggerMessage(nodeId: string, type: string, why: UnreadListing): string {
  const lead = `Node "${nodeId}" is this workflow's trigger, "${type}", an app trigger only Composio can fire`;
  return why === 'no_composio_key'
    ? `${lead}, and this workspace has no Composio key: its list of app triggers can't be checked, so nothing refuses it; it can't fire until the workspace has a Composio key, and then only if Composio lists it.`
    : `${lead}, and Composio's list of app triggers could not be read just now — the listing failed or did not answer in time — so nothing refuses it; if Composio lists no such trigger, it never fires.`;
}

/** Whether a trigger of `type` is admitted: `true` when the picker offers it, the reason when it is admitted unchecked, `false` when refused — this gate's answer and the composer's retype's. */
export function admitsTrigger(
  type: string,
  offersTrigger: AuthoringFacts['offersTrigger'],
): boolean | UnreadListing {
  const offered = offersTrigger(type);
  if (offered === true) return true;
  // Fail-open: Composio being down, or not set up here, never blocks a save — the type is flagged instead.
  return offered !== false && isAppTriggerType(type) ? offered : false;
}

function checkTriggerType(
  node: DocNode,
  facts: AuthoringFacts,
  errors: ValidationError[],
  warnings: ValidationError[],
): void {
  const admitted = admitsTrigger(node.node_type, facts.offersTrigger);
  if (admitted === true) return;
  const at = { node_id: node.id, node_name: node.name, node_type: node.node_type };
  if (admitted === false) {
    errors.push({ code: 'unknown_trigger_type', ...at, message: unknownTriggerMessage(node) });
    return;
  }
  warnings.push({
    code: 'trigger_type_unverified',
    ...at,
    message: uncheckedTriggerMessage(node.id, node.node_type, admitted),
  });
}

function stepTypeProblem(node: DocNode, facts: CatalogFacts): ValidationError | null {
  if (facts.controlTypes.has(node.node_type)) return null;
  const at = { node_id: node.id, node_name: node.name, node_type: node.node_type };
  if (facts.isTriggerType(node.node_type)) {
    return {
      code: 'trigger_not_marked',
      ...at,
      message: `Node "${node.id}" has the trigger type "${node.node_type}", but nothing marks it as this workflow's trigger — add "metadata": {"trigger": true} to the node. Without the marker it is treated as a step, and no step runs "${node.node_type}".`,
    };
  }
  if (isRoutableActionType(node.node_type)) return null;
  return {
    code: 'unresolvable_node_type',
    ...at,
    message: `Node "${node.id}" has an unrecognized type "${node.node_type}" that isn't in the catalog — it can't run (likely a removed or renamed action).`,
  };
}

/** The type of every node this document marks as its trigger — what the gate asks the trigger list about. */
export function triggerTypesOf(ir: Record<string, unknown>): string[] {
  return nodesOf(ir)
    .filter((node) => isTriggerNode(node))
    .map((node) => node.node_type);
}

function checkTriggers(nodes: DocNode[], errors: ValidationError[]): void {
  const triggers = nodes.filter((node) => isTriggerNode(node));
  if (triggers.length > 1) {
    errors.push({
      code: 'multiple_triggers',
      message: `A workflow has at most one trigger; this document has ${triggers.length} (${triggers.map((t) => t.id).join(', ')}). The compiler peels them all, so the extra ones would silently never fire.`,
    });
  }
}

function checkEdges(
  nodes: DocNode[],
  edges: Record<string, unknown>[],
  errors: ValidationError[],
  warnings: ValidationError[],
): void {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  for (const edge of edges) {
    const source = typeof edge.source_node_id === 'string' ? edge.source_node_id : '';
    const target = typeof edge.target_node_id === 'string' ? edge.target_node_id : '';
    // The SAME lane rule the compiler routes by — an absent `port_type` is the main lane.
    const portType = edgePortType(edge);

    if (!ROUTED_PORT_TYPES.has(portType)) {
      errors.push({
        code: 'unknown_edge_port_type',
        node_id: source,
        message: `The edge "${source}" → "${target}" rides lane "${portType}", which nothing routes — use "main" (the flow), "error" (the error lane) or "tool" (an agent tool binding). The compiler drops an edge on any other lane silently.`,
      });
    }

    for (const [end, id] of [
      ['source', source],
      ['target', target],
    ] as const) {
      if (!byId.has(id)) {
        warnings.push({
          code: 'dangling_edge',
          node_id: id,
          message: `An edge names a ${end} node "${id}" that does not exist — the compiler drops such an edge silently, so the step would never run.`,
        });
      }
    }
    if (source && source === target) {
      errors.push({
        code: 'self_edge',
        node_id: source,
        message: `Node "${source}" is connected to itself.`,
      });
    }
    const targetNode = byId.get(target);
    if (portType === 'tool' && targetNode && !isToolEligibleTarget(targetNode)) {
      errors.push({
        code: 'tool_edge_ineligible_target',
        node_id: target,
        node_name: targetNode.name,
        message: `A tool edge's target must be an action the agent can call — "${target}" (${cut(targetNode.node_type)}) isn't tool-eligible.`,
      });
    }
  }
}

/** Why no live run of this document can succeed: it doesn't compile, naming the step at fault where one is, it is too large, or it always reaches a step no run gets past; null when one can, with what to warn of. A document others may call may be as large as a call of it, more than a run that is started. */
export function runVerdict(
  ir: Record<string, unknown>,
  onOneClick: OnOneClick,
  workflowId?: string,
): { problem: ValidationError | null; warnings: ValidationError[] } {
  const called = contractOfDocument(ir, 'workflow') !== null;
  const { plan, problem } = compiled(ir, workflowId, called ? readForCall : readForRun);
  if (!plan) return { problem, warnings: [] };
  const tooLarge = called ? null : planSizeProblem(plan);
  if (tooLarge) return { problem: tooLarge, warnings: [] };
  const said = withNamesSaid(ir);
  const clashes = nameClashWarnings(said, plan).map(([warning]) => warning);
  const stuck = neverFinishes(plan) && clashes.find((warning) => warning.node_id === TRIGGER_NAME);
  const nodes = nodesOf(said);
  const ofErrors = wrongIdIn(said) ? [] : ofErrorOutputs(said, plan, nodes, [], []);
  const failing = [...failingOnOneClick(nodes, onOneClick), ...loopsWithoutList(plan, nodes)];
  const warnings = [...failing, ...ofErrors.map(([warning]) => warning), ...clashes];
  return { problem: stuck || null, warnings: firstProblems(warnings) };
}

function planSizeProblem(plan: DagPlan): ValidationError | null {
  const refusal = planRefusal(plan);
  return refusal && sizeRefusal(refusal);
}

const sizeRefusal = (refusal: DomainError): ValidationError => ({
  code: String(refusal.details?.code),
  message: refusal.message,
});

/** Each loop a chat's visitor would be answered with: they read one entry a round, not a reply. */
function rawListReplies(ir: Record<string, unknown>, nodes: DocNode[]): ValidationError[] {
  if (!nodes.some((node) => node.node_type === INCOMING_CHAT_PUBLIC)) return [];
  const loops = new Set(loopsThatAnswer(ir as unknown as WorkflowIR));
  return warnAt(
    nodes.filter((node) => loops.has(node.id)),
    'chat_ends_in_loop',
    (name) =>
      `This chat ends in the loop "${name}", so visitors read a raw list. Connect a Reply step to the loop's "after" output and write the answer there.`,
  );
}

/** Two last steps of a chat, or of a workflow others call, that both run: which one answers is then a matter of time. */
function racingAnswers(ir: Record<string, unknown>, plan: DagPlan, nodes: DocNode[]): Told[] {
  const chat = nodes.some((node) => node.node_type === INCOMING_CHAT_PUBLIC);
  if ((!chat && !contractOfDocument(ir, 'workflow')) || nodes.some(isReplyNode)) return [];
  const [first, second] = (lastStepsRunTogether(plan) ?? []).map((id) => nodes.find((n) => n.id === id));
  if (!first || !second) return [];
  const what = chat ? 'chat' : 'workflow';
  return warnAt(
    [first],
    'two_last_steps',
    (name) =>
      `This ${what} has two last steps that can both run, "${name}" and "${second.name}". The one that finishes last answers. To always give the same answer, add a Reply step.`,
  ).map((warning) => [warning, second.id]);
}

/** The Wait or decision a chat's visitor gets no reply after: the intake stops waiting for a run that takes this long. */
function repliesTooLate(plan: DagPlan, nodes: DocNode[]): ValidationError[] {
  if (!nodes.some((node) => node.node_type === INCOMING_CHAT_PUBLIC)) return [];
  if (nodes.some(isReplyNode)) return waitsBeforeReply(plan, nodes);
  return tooLateAt(plan, nodes, 'a chat replies when its whole run is over, and stops waiting');
}

function tooLateAt(plan: DagPlan, nodes: DocNode[], because: string): ValidationError[] {
  const surely = waitPast(CHAT_RUN_TIMEOUT_MS, plan, false);
  const wait = surely ?? waitPast(CHAT_RUN_TIMEOUT_MS, plan, true);
  if (!wait) return [];
  const decides = wait.kind === 'waitForEvent';
  const gets = surely
    ? 'no reply'
    : `a reply only if ${decides ? 'its decision' : 'the decision before it'} comes in time`;
  const before = decides ? 'Waits and decisions' : 'Waits';
  const addsUp = (surely || decides) && longestWait(wait) < CHAT_RUN_TIMEOUT_MS;
  return warnAt(
    nodes.filter((node) => node.id === wait.id),
    'chat_waits_too_long',
    (name) =>
      `When this chat reaches "${name}", visitors get ${gets}: ${because} after ${CHAT_RUN_TIMEOUT_MS / 1000} seconds.${addsUp ? ` The ${before} before it count too.` : ''} The run goes on.`,
  );
}

// What comes after the reply holds nobody up, nor does what comes before one that another has always answered ahead of.
function waitsBeforeReply(plan: DagPlan, nodes: DocNode[]): ValidationError[] {
  const ways = new ReplyWays(plan);
  const heldUp = ways.replies.map(({ id }) => {
    const before = ways.before(id);
    const steps = plan.nodes.filter((node) => before.has(node.id));
    const name = nodes.find((node) => node.id === id)?.name ?? id;
    const because = `"${name}" comes after it, and a chat stops waiting`;
    return { id, warnings: tooLateAt({ ...plan, nodes: steps }, nodes, because) };
  });
  const inTime = heldUp.filter(({ warnings }) => warnings.length === 0);
  const onTime = inTime.map(({ id }) => id);
  const [late] = heldUp.filter(({ id, warnings }) => warnings.length > 0 && !ways.bringsAlong(id, onTime));
  return late?.warnings ?? [];
}

/** What a Reply step does otherwise than whoever drew it may think, each about the other step or the turn it names. */
function repliesAstray(
  ir: Record<string, unknown>,
  plan: DagPlan,
  order: RunOrder,
  nodes: DocNode[],
): Told[] {
  const replies = nodes.filter(isReplyNode);
  if (replies.length === 0) return [];
  const chat = nodes.some((node) => node.node_type === INCOMING_CHAT_PUBLIC);
  const called = nodes.some((node) => node.node_type === AGENT_TOOL_PUBLIC);
  if (!chat && !called) return nobodyHears(replies, nodes);
  const ways = new ReplyWays(plan);
  return [
    ...secondReply(ways, nodes),
    ...repliesTooSoon(ways, plan, order, nodes),
    ...repliesInRounds(plan, nodes),
    ...wayWithoutReply(ways, nodes, chat),
    ...(contractOfDocument(ir, 'workflow') ? waitsAfterReply(plan, ways, nodes) : []),
  ];
}

function nobodyHears(replies: DocNode[], nodes: DocNode[]): Told[] {
  const hook = nodes.some((node) => node.node_type === 'orchestr:webhook');
  const why = hook
    ? 'a webhook is answered at once, before the run begins'
    : 'only a chat, an agent, an API call or another workflow waits for an answer';
  return warnAt(
    replies,
    'reply_unheard',
    (name) => `Nobody hears "${name}": ${why}. The run goes on as if the step weren't there.`,
  ).map((warning) => [warning, null]);
}

function secondReply(ways: ReplyWays, nodes: DocNode[]): Told[] {
  const pair = ways.runTogether();
  if (!pair) return [];
  const earlier = pair.first.map((first) => `"${nodes.find(({ id }) => id === first)?.name ?? first}"`);
  return warnAt(
    nodes.filter(({ id }) => id === pair.second),
    'two_replies',
    (name) => {
      const unheard = `so nobody gets what "${name}" says`;
      if (earlier.length > 1) {
        return `"${name}" comes after ${inOneSentence(earlier)}, one of which has always answered by then, ${unheard}. Remove it.`;
      }
      return pair.follows
        ? `"${name}" comes after ${earlier[0]}, which has answered by then, ${unheard}. Remove one of them.`
        : `${earlier[0]} and "${name}" both run, and the one that is ready first answers. Nobody gets what the other says. Keep one, or put them on different ways of an If.`;
    },
  ).map((warning) => [warning, pair.first]);
}

/** Each step a Reply step answers with that a run need not have done by then. */
function repliesTooSoon(ways: ReplyWays, plan: DagPlan, order: RunOrder, nodes: DocNode[]): Told[] {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const others = nodes.filter((node) => !isTriggerNode(node) && !NO_OUTPUT_TYPES.has(node.node_type));
  return nodes
    .filter((node) => ways.replies.some(({ id }) => id === node.id))
    .flatMap((reply) => {
      const before = ways.before(reply.id);
      const read = rootsReadIn(reply.parameters);
      const readFirst = rootsReadFirst(reply.parameters);
      return others
        .filter(({ id }) => read.has(id) && !before.has(id) && id !== reply.id)
        .flatMap((other) =>
          warnAt([reply], 'reply_too_soon', (name) => {
            const used = `"${stepName(other)}"`;
            const wire = wireToDraw(order, reply, reply.id, other, byId);
            const instead = `Answer with a step that comes before "${name}".`;
            const finds = wire === null ? order.finds(reply.id, other.id) : 'perhaps';
            if (finds === 'nothing') return usesOtherWay(`"${name}"`, used);
            const why = readFirst.has(other.id)
              ? {
                  perhaps: `can fail, and then nobody gets an answer: it uses ${used} but doesn't wait for it`,
                  never: `fails, and nobody gets an answer: it never sees what ${used} returned`,
                }
              : {
                  perhaps: `may answer without ${used}: it doesn't wait for it`,
                  never: `gets nothing from ${used}: it never sees what that returned`,
                };
            return `"${name}" ${why[finds]}. ${wire ?? instead}`;
          }).map((warning): Told => [warning, other.id]),
        );
    });
}

function repliesInRounds(plan: DagPlan, nodes: DocNode[]): Told[] {
  return repliesInLoops(plan).flatMap(({ reply, loop }) => {
    const around = nodes.find(({ id }) => id === loop)?.name ?? loop;
    return warnAt(
      nodes.filter(({ id }) => id === reply),
      'reply_in_loop',
      (name) =>
        `"${name}" is inside the loop "${around}", so the first round to get there answers, and nobody gets what the others say. Put it after the loop.`,
    ).map((warning): Told => [warning, loop]);
  });
}

function wayWithoutReply(ways: ReplyWays, nodes: DocNode[], chat: boolean): Told[] {
  const without = ways.wayWithout();
  if (!without) return [];
  const { turn } = without;
  const gets = chat ? 'visitors get an empty reply' : 'whoever calls this workflow gets an empty answer';
  const at = turn ? nodes.filter(({ id }) => id === turn.step) : nodes.filter(isReplyNode).slice(0, 1);
  return warnAt(at, 'way_without_reply', (name) =>
    turn
      ? `This way has no answer: when "${name}" ${turnSaid(turn, nodes)}, the run comes to no Reply step, and ${gets}. Add one on that way.`
      : `A run can end without coming to "${name}" or any other Reply step. Then ${gets}. Add one on the way it takes.`,
  ).map((warning) => [warning, turn?.took ?? null]);
}

function turnSaid({ step, took }: Turn, nodes: DocNode[]): string {
  if (took === 'failed') return 'fails';
  if (took === 'went on') return "doesn't fail";
  const node = nodes.find(({ id }) => id === step);
  if (node?.node_type !== 'orchestr:switch') return took === 0 ? 'holds' : "doesn't hold";
  const cases = Array.isArray(node.parameters.cases) ? node.parameters.cases.length : 0;
  return took < cases ? `takes case ${took + 1}` : 'takes none of its cases';
}

/** The first Wait after a workflow's Reply step: another workflow that calls it goes on only once the run is over. */
function waitsAfterReply(plan: DagPlan, ways: ReplyWays, nodes: DocNode[]): Told[] {
  for (const { id } of plan.nodes.filter(holdsWait)) {
    const before = ways.before(id);
    const reply = ways.replies.find((step) => before.has(step.id));
    if (!reply) continue;
    const answered = nodes.find((node) => node.id === reply.id)?.name ?? reply.id;
    return warnAt(
      nodes.filter((node) => node.id === id),
      'reply_then_waits',
      (name) =>
        `"${name}" waits after "${answered}" has answered. An agent or an API call has the answer by then, but another workflow that calls this one goes on only once this run is over.`,
    ).map((warning) => [warning, reply.id]);
  }
  return [];
}

/**
 * The first Wait or decision a run leaves `limitMs` or later, where each decision takes its longest or, unless
 * `decisions`, no time; null for none. Where ways meet, the longest after steps that always run counts, or else the
 * shortest, and a loop's rounds aren't added up: only a run shows which and how many.
 */
function waitPast(limitMs: number, plan: DagPlan, decisions: boolean, start = 0): WaitNode | null {
  const leaves = new Map<string, number>();
  const always = new Set<string>();
  const routers = new Set(plan.nodes.filter(isRouter).map(({ id }) => id));
  for (const node of plan.nodes) {
    const times = (guards: Guard[]): number[] =>
      guards.map(({ source }) => leaves.get(failureOf(source) ?? source)!);
    const certain = node.guards.filter(({ source }) => always.has(source));
    const root = node.guards.length === 0;
    if (root || certain.some(({ source }) => !routers.has(source))) always.add(node.id);
    const shortest = root ? start : Math.min(...times(node.guards));
    const reached = Math.max(shortest, ...times(certain));
    const waits = node.kind === 'delay' || (decisions && node.kind === 'waitForEvent');
    const left = reached + (waits ? longestWait(node) : 0);
    if (waits && left >= limitMs) return node;
    for (const child of childPlans(node)) {
      const inside = waitPast(limitMs, child, decisions, reached);
      if (inside) return inside;
    }
    leaves.set(node.id, left);
  }
  return null;
}

const holdsWait = (node: DagNode): boolean =>
  node.kind === 'delay' ||
  node.kind === 'waitForEvent' ||
  childPlans(node).some((child) => child.nodes.some(holdsWait));

type WaitNode = DagDelayNode | DagWaitForEventNode;

const longestWait = (node: WaitNode): number => (node.kind === 'delay' ? node.ms : node.timeoutMs);

/** A warning, and what of its step it is about, where a step can have several of the kind or one after another. */
type Told = [ValidationError, about: unknown];

function wireWarning(
  edge: Record<string, unknown>,
  source: DocNode,
  code: string,
  message: (name: string) => string,
  endsRuns = false,
): Told[] {
  const wire = [edgePortType(edge), edge.source_port, edge.target_node_id, edge.target_port];
  const about = endsRuns ? [...wire, 'ends runs'] : wire;
  return warnAt([source], code, message).map((warning) => [warning, about]);
}

/** What a run does on the error outputs of `plan` that its drawing may not show, told by a save and each time a version goes live; `ofTools` and `refWarnings` are what is told beside it. */
function ofErrorOutputs(
  ir: Record<string, unknown>,
  plan: DagPlan,
  nodes: DocNode[],
  ofTools: Told[],
  refWarnings: string[],
): Told[] {
  return [
    ...endsOnError(plan, nodes, ofTools),
    ...wiresNotFollowed(ir, plan, nodes),
    ...failedReads(plan, nodes, refWarnings),
    ...lateSteps(plan, nodes),
  ];
}

const RUNS_END = 'a run ends once an error output has handled a failure';

/** The agent's tool for which the error outputs of `plan` can't be paths of the flow, where one of them handles a failure; null for none. */
function toolEndingRuns(plan: DagPlan): string | null {
  const reason = whyNotAsPaths(plan);
  return reason instanceof ToolInTheFlow && handledInside(plan).size > 0 ? reason.id : null;
}

/** That a run ends once an error output has handled a failure, where that can't be a path of the flow; none where one `ofTools` says so of the tool it is for. */
function endsOnError(plan: DagPlan, nodes: DocNode[], ofTools: Told[]): Told[] {
  const reason = whyNotAsPaths(plan);
  if (reason === undefined || ofTools.some(([{ message }]) => message.includes(RUNS_END))) return [];
  const failing = handledInside(plan);
  return warnAt(
    nodes.filter(({ id }) => failing.has(id)).slice(0, 1),
    'error_outputs_end_the_run',
    (name) =>
      `When "${name}" fails and its error output has handled it, the run ends there: no other step runs any more. The same goes for every error output here, because of how this workflow is drawn: ${sentence(errorMessage(reason))} Change that, and runs go on.`,
  ).map((warning) => [warning, null]);
}

const sentence = (text: string): string => (text.endsWith('.') ? text : `${text}.`);

/** The steps of a plan that hold the plan of their error output. */
function handledInside({ nodes }: DagPlan, into = new Set<string>()): Set<string> {
  for (const node of nodes) {
    if ('onErrorBranch' in node && node.onErrorBranch) into.add(node.id);
    for (const child of childPlans(node)) handledInside(child, into);
  }
  return into;
}

const MOST_FOR_A_SAVE = 500_000;

function unlessTooMuch<T>(found: () => T[]): T[] {
  try {
    return found();
  } catch (err) {
    if (err instanceof TooManyWays) return [];
    throw err;
  }
}

/** Each step that fails too once an error output has handled a failure, as it reads what the failed step never gave, but for one that `refWarnings` say how to write the `??` of; none where a workflow has too many ways to run to say. */
function failedReads(plan: DagPlan, nodes: DocNode[], refWarnings: string[]): Told[] {
  if (whyNotAsPaths(plan) !== undefined) return [];
  const byId = new Map(nodes.map((node) => [node.id, node]));
  return unlessTooMuch(() => readsOfFailed(plan, MOST_FOR_A_SAVE))
    .filter(({ why: { by, written } }) => {
      if (!written.includes('??')) return true;
      const misread = usesText(by, written);
      return !refWarnings.some((warning) => warning.startsWith(misread));
    })
    .flatMap(({ failing, step, why }) =>
      warnAt(
        [byId.get(step)!],
        'reads_failed_step',
        () => `If "${stepName(byId.get(failing)!)}" fails, "${why.by}" fails too. ${why.message}`,
      ).map((warning): Told => [warning, [failing, why.withFallback]]),
    );
}

/** Each step an error output makes wait for a long wait in every run, though nothing fails; none where a workflow is too large to say. */
function lateSteps(plan: DagPlan, nodes: DocNode[]): Told[] {
  if (whyNotAsPaths(plan) !== undefined) return [];
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const named = namedIn(byId);
  return unlessTooMuch(() => stepsMadeLate(plan, MOST_FOR_A_SAVE)).flatMap(({ step, other, behind }) =>
    warnAt(
      [byId.get(step)!],
      'waits_when_nothing_fails',
      () =>
        `${named(step)} waits for ${named(other)}, which comes after ${named(behind)}, also when nothing fails. To run ${named(step)} without that wait, lead the wire from ${named(other)} to a copy of ${named(step)} instead.`,
    ).map((warning): Told => [warning, [other, behind]]),
  );
}

/** Each wire of an error output that crosses the edge of a loop or leaves a step that has none, which no run follows. */
function wiresNotFollowed(ir: Record<string, unknown>, plan: DagPlan, nodes: DocNode[]): Told[] {
  if (whyNotAsPaths(plan) !== undefined) return wiresOutOfLanes(ir, plan, nodes);
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const named = namedIn(byId);
  // One into an agent's tool is told with every other wire into it.
  const leftOut = wiresLeftOut(ir as unknown as WorkflowIR, plan).filter(({ why }) => why !== 'agent tool');
  return leftOut.flatMap((left) => {
    const { from, to, loop } = left;
    const wire = { port_type: 'error', target_node_id: to };
    return wireWarning(wire, byId.get(from)!, 'error_wire_not_followed', () => {
      const reason = whyLeftOut(left, named);
      return to === loop ? reason : `${named(to)} doesn't run when ${named(from)} fails: ${reason}`;
    });
  });
}

/** {@link wiresNotFollowed} of a version that keeps the rule before the one there is now: also each that leads to a step of the normal path. */
function wiresOutOfLanes(ir: Record<string, unknown>, plan: DagPlan, nodes: DocNode[]): Told[] {
  const ignored = ignoredErrorWires(ir as unknown as WorkflowIR, plan);
  const nameOf = (id: string): string => nodes.find((node) => node.id === id)?.name ?? id;
  return nodes.flatMap((node) =>
    ignored
      .filter(({ from }) => from === node.id)
      .flatMap(({ from, to, failing }) => {
        const wire = { port_type: from === failing ? 'error' : MAIN_PORT_TYPE, target_node_id: to };
        return wireWarning(wire, node, 'error_wire_not_followed', (name) =>
          from === failing
            ? `"${nameOf(to)}" doesn't run when "${name}" fails: the wire isn't followed, because the two aren't in the same loop. Give the error output of "${name}" a step of its own.`
            : `"${nameOf(to)}" doesn't run after "${name}" when "${nameOf(failing)}" has failed: the wire isn't followed, because steps outside the error output of "${nameOf(failing)}" lead to "${nameOf(to)}" too. Put a copy of "${nameOf(to)}" after "${name}" instead.`,
        );
      }),
  );
}

const stepName = (node: Pick<DocNode, 'id' | 'name'>): string => node.name || node.id;

/** What each output of an If, a Switch or a Loop stands for, as a main wire's `source_port` counts them; null for any other step, which has one. */
export function outputsOf(node: { node_type: string; parameters?: unknown }): string[] | null {
  if (node.node_type === 'orchestr:if') return ['then', 'else'];
  if (node.node_type === 'orchestr:loop') return ['body', 'after'];
  if (node.node_type !== 'orchestr:switch') return null;
  const cases = countOf(isRecord(node.parameters) ? node.parameters.cases : undefined);
  return [...Array.from({ length: cases }, (_, i) => `case ${i}`), 'default'];
}

/** How many outputs a step has, as a sentence says it: `"Route" has outputs 0 to 2`. */
export function outputsText(node: Parameters<typeof outputsOf>[0] & Pick<DocNode, 'id' | 'name'>): string {
  const last = (outputsOf(node)?.length ?? 1) - 1;
  return `"${stepName(node)}" has ${last === 0 ? 'one output, 0' : `outputs 0 to ${last}`}`;
}

/** Each wire from an output its If or Switch doesn't have; a run follows any other step's wires whatever their number. */
function wiresFromNoOutput(ir: Record<string, unknown>, nodes: DocNode[]): Told[] {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const routers = nodes.filter(({ node_type: type }) => type === 'orchestr:if' || type === 'orchestr:switch');
  const outputs = new Map(routers.map((node) => [node.id, outputsOf(node)?.length]));
  return edgesOf(ir).flatMap((edge) => {
    const source = byId.get(String(edge.source_node_id));
    const target = byId.get(String(edge.target_node_id));
    const count = source && outputs.get(source.id);
    if (!target || !count || edgePortType(edge) !== MAIN_PORT_TYPE) return [];
    const port = edge.source_port;
    if (typeof port === 'number' && Number.isInteger(port) && port >= 0 && port < count) return [];
    const from = typeof port === 'number' ? `output ${port} of ` : '';
    const unnamed = from ? '' : "it doesn't say which output it leaves by, and ";
    return wireWarning(
      edge,
      source,
      'wire_not_followed',
      () =>
        `The wire from ${from}"${stepName(source)}" to "${stepName(target)}" isn't followed: ${unnamed}${outputsText(source)}.`,
    );
  });
}

/** Each tool wire from a step that is no agent; a run goes on as if it weren't there. */
function toolWiresWithoutAgent(ir: Record<string, unknown>, nodes: DocNode[]): Told[] {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  return edgesOf(ir).flatMap((edge) => {
    const source = byId.get(String(edge.source_node_id));
    const target = byId.get(String(edge.target_node_id));
    if (!source || !target || edgePortType(edge) !== AGENT_TOOL_PORT_TYPE || hasTools(source)) return [];
    return wireWarning(
      edge,
      source,
      'wire_not_followed',
      () =>
        `The tool wire from "${stepName(source)}" to "${stepName(target)}" isn't followed: only an AI Agent has tools, so a run goes on as if it weren't there.`,
    );
  });
}

/** Each wire that leads to a step as if it were one of the flow, while it is only an agent's tool. */
function wiresIntoTools(
  ir: Record<string, unknown>,
  plan: DagPlan,
  lost: LostTools[],
  nodes: DocNode[],
): Told[] {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const holders = onlyTools(ir as unknown as WorkflowIR, plan, lost);
  const ending = toolEndingRuns(plan);
  return edgesOf(ir).flatMap((edge) => {
    const [source, tool] = [edge.source_node_id, edge.target_node_id].map((id) => byId.get(String(id)));
    const agent = tool && byId.get(holders.get(tool.id)?.at(-1) ?? '');
    if (!source || !agent || edgePortType(edge) === AGENT_TOOL_PORT_TYPE) return [];
    const endsRuns = tool.id === ending;
    const change = endsRuns
      ? `Remove the wire. If "${stepName(tool)}" should run as a step too, give "${stepName(agent)}" its own copy instead.${untilThen([RUNS_END])}`
      : `If it should run as a step too, give "${stepName(agent)}" its own copy.`;
    return wireWarning(
      edge,
      source,
      'wire_not_followed',
      () =>
        `The wire from "${stepName(source)}" to "${stepName(tool)}" isn't followed: "${stepName(tool)}" is a tool of "${stepName(agent)}" and runs only when the agent asks. ${change}`,
      endsRuns,
    );
  });
}

/** Each wire of a loop's body that leads to a step of a loop inside it, which only that loop's own steps lead to. */
function wiresIntoInnerLoops(ir: Record<string, unknown>, plan: DagPlan, nodes: DocNode[]): Told[] {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const { loopsOf, followed } = loopsIn(plan);
  return edgesOf(ir).flatMap((edge) => {
    const [loop, target] = [edge.source_node_id, edge.target_node_id].map((id) => byId.get(String(id)));
    if (loop?.node_type !== 'orchestr:loop' || edgePortType(edge) !== MAIN_PORT_TYPE) return [];
    const around = loopsOf.get(String(edge.target_node_id)) ?? [];
    const inner = byId.get(around.at(-1) ?? '');
    if (!target || !inner || around.includes(loop.id)) return [];
    if (followed.has(wireKey(loop.id, edge.source_port, target.id))) return [];
    return wireWarning(
      edge,
      loop,
      'wire_not_followed',
      () =>
        `The wire from "${stepName(loop)}" to "${stepName(target)}" isn't followed: "${stepName(target)}" is inside the loop "${stepName(inner)}", so only steps in that loop can lead to it. Remove the wire, or give "${stepName(loop)}" its own copy of "${stepName(target)}".`,
    );
  });
}

const wireKey = (source: string, port: unknown, target: string): string =>
  JSON.stringify([source, port, target]);

/** The loops whose rounds each step runs in directly, and every wire a run follows. */
function loopsIn(plan: DagPlan): { loopsOf: Map<string, string[]>; followed: Set<string> } {
  const loopsOf = new Map<string, string[]>();
  const followed = new Set<string>();
  const open: Array<[DagPlan, string | null]> = [[plan, null]];
  for (let next = open.pop(); next; next = open.pop()) {
    const [{ nodes }, loop] = next;
    for (const node of nodes) {
      if (loop !== null) loopsOf.set(node.id, [...(loopsOf.get(node.id) ?? []), loop]);
      for (const { source, port } of node.guards) followed.add(wireKey(source, port, node.id));
      const inside = node.kind === 'forEach' || node.kind === 'while' ? node.id : loop;
      for (const child of childPlans(node)) open.push([child, inside]);
    }
  }
  return { loopsOf, followed };
}

/** What of the drawing a run takes otherwise than it looks: a wire from the trigger that does nothing, a step nothing leads to, and one that uses another without waiting for it. `ofReplies` is what is told of the Reply steps. */
function outOfOrder(
  ir: Record<string, unknown>,
  plan: DagPlan,
  order: RunOrder,
  nodes: DocNode[],
  filled: FilledIn[],
  ofReplies: Told[],
): Told[] {
  const early = readsTooSoon(filled, order, nodes);
  const named = new Set([...early, ...ofReplies].flatMap(([{ node_id }, about]) => [node_id, about].flat()));
  return [
    ...triggerWiresNotFollowed(ir, order, nodes),
    ...stepsNothingLeadsTo(ir, plan, nodes).filter(([{ node_id }]) => !named.has(node_id)),
    ...early,
  ];
}

/** Each wire from the trigger to a step that runs only after another one fails, or in the rounds of a loop. */
function triggerWiresNotFollowed(ir: Record<string, unknown>, order: RunOrder, nodes: DocNode[]): Told[] {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const named = namedIn(byId);
  const does = (id: string): string | null => {
    const [loop] = order.loopsAround(id);
    if (loop !== undefined) return `runs once per round of ${named(loop)}`;
    const failing = order.failuresBefore(id).map(named);
    return failing.length > 0 ? `runs only when ${oneOf(failing)} fails` : null;
  };
  return wiresOfTrigger(ir, byId).flatMap(({ edge, trigger, target }) => {
    const instead = order.isInFlow(target.id) ? does(target.id) : null;
    if (instead === null) return [];
    const [start, step] = [named(trigger.id), named(target.id)];
    return wireWarning(
      edge,
      trigger,
      'wire_not_followed',
      () =>
        `The wire from ${start} to ${step} does nothing: ${step} ${instead}. Remove it. To run ${step} at the start too, wire ${start} to a copy of it.`,
    );
  });
}

/** Each step without a wire to it, in a workflow whose trigger is wired to another one. */
function stepsNothingLeadsTo(ir: Record<string, unknown>, plan: DagPlan, nodes: DocNode[]): Told[] {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  if (wiresOfTrigger(ir, byId).length === 0) return [];
  const ledTo = new Set(edgesOf(ir).map((edge) => edge.target_node_id));
  const inFlow = new Set(plan.nodes.map(({ id }) => id));
  return warnAt(
    nodes.filter(({ id }) => inFlow.has(id) && !ledTo.has(id)),
    'nothing_leads_here',
    (name) =>
      `Nothing leads to "${name}", so it runs at the start of every run. Draw a wire to it from the step it should follow, or delete it.`,
  ).map((warning) => [warning, null]);
}

function wiresOfTrigger(
  ir: Record<string, unknown>,
  byId: ReadonlyMap<string, DocNode>,
): Array<{ edge: Record<string, unknown>; trigger: DocNode; target: DocNode }> {
  return edgesOf(ir).flatMap((edge) => {
    const trigger = byId.get(String(edge.source_node_id));
    const target = byId.get(String(edge.target_node_id));
    if (!trigger || !target || !isTriggerNode(trigger) || isTriggerNode(target)) return [];
    return edgePortType(edge) === MAIN_PORT_TYPE ? [{ edge, trigger, target }] : [];
  });
}

/** Each step that uses what another one returns and doesn't come after it; a Reply step has a warning of its own, {@link repliesTooSoon}. */
function readsTooSoon(filled: FilledIn[], order: RunOrder, nodes: DocNode[]): Told[] {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const returns = (id: string): boolean => {
    const node = byId.get(id);
    return node !== undefined && !isTriggerNode(node) && !NO_OUTPUT_TYPES.has(node.node_type);
  };
  return filled.flatMap(({ node: { id }, values }) => {
    const step = byId.get(id);
    if (!step || isReplyNode(step)) return [];
    const read = [...rootsReadFirst(values)].filter((other) => other !== id && returns(other));
    // By the first of the agents it is too soon for, where it is a tool of several.
    const early = new Map<string, string>();
    for (const at of read.length > 0 ? order.runsAs(id) : []) {
      const filled = order.loopsAround(at).flatMap((loop) => namesFilledInBy(byId.get(loop)!));
      const known = new Set([...early.keys(), TRIGGER_NAME, ...filled, ...order.before(at)]);
      for (const other of read) if (!known.has(other)) early.set(other, at);
    }
    return [...early].flatMap(([other, at]) =>
      warnAt([step], 'reads_too_soon', () => whatToUse(order, step, at, byId.get(other)!, byId)).map(
        (warning): Told => [warning, other],
      ),
    );
  });
}

type StepsById = ReadonlyMap<string, DocNode>;

const namedIn =
  (byId: StepsById) =>
  (id: string): string =>
    `"${stepName(byId.get(id)!)}"`;

/** A run finds nothing there, and goes on. */
const usesOtherWay = (name: string, used: string): string =>
  `${name} can't use ${used}: each run does only one of the two. Use a step that comes before ${name}.`;

/** What is wrong where `step`, run as `at`, uses `other` without coming after it, and what to do. */
function whatToUse(order: RunOrder, step: DocNode, at: string, other: DocNode, byId: StepsById): string {
  const named = namedIn(byId);
  const [name, used] = [named(step.id), named(other.id)];
  const holder = order.holderToUse(at, other.id);
  if (holder !== null) {
    const instead = named(holder);
    return order.agentsUsing(other.id).includes(holder)
      ? `${name} fails: it can't read ${used}, a tool of ${instead}. Use ${instead} instead.`
      : `${name} fails: it can't read ${used} inside ${instead}. Use ${instead} instead: it has the results of all rounds.`;
  }
  const wire = wireToDraw(order, step, at, other, byId);
  const instead = `Use a step that comes before ${name}.`;
  const finds = wire === null ? order.finds(at, other.id) : 'perhaps';
  if (finds === 'nothing') return usesOtherWay(name, used);
  return finds === 'never'
    ? `${name} fails: it never sees what ${used} returned. ${instead}`
    : `${name} can fail: it uses ${used} but doesn't wait for it. ${wire ?? instead}`;
}

/** The wires that make `step`, run as `at`, wait for `other` and change nothing about what runs; null where none do. */
function wireToDraw(
  order: RunOrder,
  step: DocNode,
  at: string,
  other: DocNode,
  byId: StepsById,
): string | null {
  const wire = order.whereToWire(at, other.id);
  if (wire === null) return null;
  const { to, alsoFrom } = wire;
  const named = namedIn(byId);
  const from = (id: string): string => {
    const after = outputsOf(byId.get(id)!)?.[1];
    return after === undefined ? named(id) : `the "${after}" output of ${named(id)}`;
  };
  const how = (): string => {
    if (order.loopsAround(at).includes(to)) return `, which ${named(step.id)} is in`;
    return `, which ${to === at ? 'uses' : 'comes before'} ${named(step.id)}`;
  };
  const draw =
    alsoFrom === null
      ? `Draw a wire from ${from(other.id)}`
      : `Draw wires from ${from(other.id)} and from ${from(alsoFrom)}`;
  return `${draw} to ${named(to)}${to === step.id ? '' : how()}.`;
}

/** Each tool its agent isn't given, which no run says, with what else a run then does otherwise than drawn. */
function toolsNotGiven(plan: DagPlan, lost: LostTools[], nodes: DocNode[]): Told[] {
  if (lost.length === 0) return [];
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const ending = toolEndingRuns(plan);
  const runsEnd = (tool: string): string[] => (tool === ending ? [RUNS_END] : []);
  const named = namedIn(byId);
  return lost.flatMap(({ agent, steps, inLoop, astray }) => {
    const warn = (message: string, ...about: unknown[]): Told[] =>
      warnAt([byId.get(agent)!], 'tool_not_given', () => message).map((warning) => [warning, about]);
    const astrayBy = (step: string) => (astray?.first === step && astray.toolOf === agent ? astray : null);
    const taken = (tool: string, why: string): Told[] => {
      const own = astrayBy(tool);
      return warn(
        `${named(agent)} can't use ${named(tool)}: ${why}. Give ${named(agent)} its own copy.${untilThen([...(own ? doesInstead(own, true, named) : []), ...runsEnd(tool)])}`,
        tool,
        own?.alone,
        own?.emptiesLoop,
        ending !== null,
      );
    };
    const told = [
      ...steps.flatMap((tool) => taken(tool, 'it is a step of the flow too')),
      ...inLoop.flatMap((tool) => taken(tool, 'an agent in a loop has it as a tool too')),
    ];
    if (!astray || astray.toolOf === agent || astray.others.length === 0) return told;
    const { first, toolOf, others } = astray;
    const text = `${named(agent)} can't use its tools: ${named(first)} is a step of the flow and a tool of ${named(toolOf)} at once. Give ${named(toolOf)} its own copy.${untilThen(doesInstead(astray, false, named))}`;
    return [...told, ...warn(text, first, others)];
  });
}

/** What a run does otherwise than drawn while the first step on the way to an agent is a tool too. */
function doesInstead(
  { others, alone, emptiesLoop }: Astray,
  saysNone: boolean,
  named: (id: string) => string,
): string[] {
  const shown =
    alone.length > 3 ? [...alone.slice(0, 2).map(named), `${alone.length - 2} more`] : alone.map(named);
  return [
    ...(saysNone && others.length > 0 ? ['the agent gets none of its tools'] : []),
    ...(alone.length > 0
      ? [`${inOneSentence(shown)} ${alone.length > 1 ? 'run' : 'runs'} without being asked`]
      : []),
    ...(emptiesLoop ? ['the steps of a loop run outside it'] : []),
  ];
}

const untilThen = (does: string[]): string => (does.length > 0 ? ` Until then ${inOneSentence(does)}.` : '');

const MOST_NAMED = 3;

/** `"A", "B" or "C"`, the ones past the first few counted. */
function oneOf(names: string[]): string {
  const more = names.length - MOST_NAMED;
  const shown = more > 1 ? [...names.slice(0, MOST_NAMED), `one of ${counted(more)} more`] : names;
  return shown.length < 2 ? shown.join('') : `${shown.slice(0, -1).join(', ')} or ${shown.at(-1)}`;
}

const inOneSentence = (parts: string[]): string =>
  parts.length < 3 ? parts.join(' and ') : `${parts.slice(0, -1).join(', ')}, and ${parts.at(-1)}`;

/** Each loop whose Items can never be a list: it is neither one written out nor exactly one reference, and any other text stays text. */
function loopsWithoutList(plan: DagPlan, nodes: DocNode[]): ValidationError[] {
  const loops = new Set<string>();
  const open = [plan];
  for (let next = open.pop(); next; next = open.pop()) {
    for (const node of next.nodes) {
      if (node.kind === 'forEach' && typeof node.items === 'string' && !wholeReference(node.items)) {
        loops.add(node.id);
      }
      open.push(...childPlans(node));
    }
  }
  return warnAt(
    nodes.filter((node) => loops.has(node.id)),
    'loop_without_list',
    (name) =>
      `The loop "${name}" has no list to go through, so a run fails there. Write one as ["ana", "ben"], or use a list from an earlier step.`,
  );
}

/** Each Wait for event whose time limit is none, which then waits as long as one without any. */
function timeLimitsNotUsed(nodes: DocNode[]): ValidationError[] {
  return nodes.flatMap((node) => {
    const written = unusedTimeLimit(node);
    if (written === undefined) return [];
    const shown = cut(typeof written === 'string' ? written : JSON.stringify(written));
    return warnAt(
      [node],
      'time_limit_not_used',
      (name) =>
        `"${name}" waits one hour: its "timeout_ms" must be a number of milliseconds above 0, and ${shown} isn't one. Write the number itself: a reference isn't filled in there.`,
    );
  });
}

/** Whether a run's steps of `app` use a one-click account, or may where only the run decides that. */
export type OnOneClick = (app: string) => boolean;

/** Each step that a one-click account can't run, or not with its settings, where it may get one. */
function failingOnOneClick(nodes: DocNode[], onOneClick: OnOneClick): ValidationError[] {
  return nodes.flatMap((node) => {
    if (!onOneClick(appSlugOf(node.node_type))) return [];
    const fails = failsOnManaged(node.node_type, node.parameters, (setting) => writtenIn(setting).length > 0);
    if (!fails) return [];
    return warnAt([node], 'fails_on_one_click', (name) => `On a one-click account, "${name}" ${fails}.`);
  });
}

function warnAt(nodes: DocNode[], code: string, message: (name: string) => string): ValidationError[] {
  return nodes.map((node) => ({
    code,
    node_id: node.id,
    node_name: node.name,
    node_type: node.node_type,
    // Worked out as it is read, for no more than MOST_TOLD are, and what to do instead can take a walk through the whole drawing.
    get message() {
      return message(node.name);
    },
  }));
}

type Compiled = Pick<Read, 'filled'> &
  ({ plan: DagPlan; problem: null } | { plan: null; problem: ValidationError; tooLarge: boolean });

function compiled(
  ir: Record<string, unknown>,
  workflowId: string | undefined,
  read: typeof readForCall,
): Compiled {
  if (!Array.isArray(ir.nodes) || !Array.isArray(ir.edges)) {
    const problem = {
      code: 'invalid_workflow_structure',
      message:
        'A workflow document needs a "nodes" array and an "edges" array — an empty "edges" when nothing is connected.',
    };
    return { plan: null, problem, tooLarge: false, filled: filledOneByOne(ir, false) };
  }
  const stray = strayIn(ir);
  if (stray) return { plan: null, problem: stray, tooLarge: false, filled: filledOneByOne(ir, false) };
  const { plan, refusal, filled } = read(ir as unknown as WorkflowIR, workflowId);
  if (plan) return { plan, problem: null, filled };
  if (refusal instanceof PlanTooLarge) {
    return { plan, problem: sizeRefusal(refusal), tooLarge: true, filled };
  }
  const details = refusal instanceof DomainError ? (refusal.details ?? {}) : {};
  const nodeId = typeof details.node_id === 'string' ? details.node_id : undefined;
  const node = nodesOf(ir).find((candidate) => candidate.id === nodeId);
  const problem = {
    code: typeof details.code === 'string' ? details.code : 'invalid_workflow_structure',
    message: errorMessage(refusal),
    ...(nodeId === undefined ? {} : { node_id: nodeId }),
    ...(node ? { node_name: node.name, node_type: node.node_type } : {}),
  };
  return { plan, problem, tooLarge: false, filled };
}

/** A warning for each step whose id is a name the run fills in too. */
function nameClashWarnings(ir: Record<string, unknown>, plan: DagPlan): Told[] {
  const clashes = nameClashes(plan);
  if (clashes.length === 0) return [];
  const byId = new Map(nodesOf(ir).map((node) => [node.id, node]));
  return clashes.map((clash) => [
    {
      code: 'reserved_node_id',
      message: clashMessage(clash, (id) => byId.get(id)?.name || id),
      node_id: clash.id,
      node_name: byId.get(clash.id)?.name,
      node_type: byId.get(clash.id)?.node_type,
    },
    [clash.by, clash.effect],
  ]);
}

/** Every node whose type needs a credential — the ONE answer to "is this step's auth wired up?". */
export function connectionRequirements(
  ir: Record<string, unknown>,
  facts: CatalogFacts,
): ConnectionRequirement[] {
  return nodesOf(ir)
    .map((node) => ({ node, auth: facts.authOf(node.node_type) }))
    .filter(({ auth }) => auth !== 'none')
    .map(({ node, auth }) => ({
      node_id: node.id,
      node_name: node.name,
      node_type: node.node_type,
      auth,
      configured: Boolean(node.parameters.connectionId),
    }));
}

/** The subset that chooses no account — which one it runs as is decided when it runs (`connections/run-as-account.ts`). */
export function unconfiguredConnections(
  ir: Record<string, unknown>,
  facts: CatalogFacts,
): ConnectionRequirement[] {
  return connectionRequirements(ir, facts).filter((req) => !req.configured);
}

/** Every save-time warning about a document's data refs: {@link lintDataRefs}, one for `{{$account…}}` on a step whose action signs in to nothing, and one for a variable the workspace doesn't have. */
export function refWarningsOf(ir: Record<string, unknown>, facts: AuthoringFacts): string[] {
  const said = withNamesSaid(ir);
  return firstOf(everyRefWarning(said, valuesFilledIn(said), facts).map(sentenceOf), String);
}

const sentenceOf = ({ message }: RefWarning): string => message;

function everyRefWarning(
  ir: Record<string, unknown>,
  filled: FilledIn[],
  facts: AuthoringFacts,
): RefWarning[] {
  const signsInToNothing = (node: Pick<DocNode, 'node_type' | 'metadata'>): boolean =>
    !isTriggerNode(node) && isRoutableActionType(node.node_type) && facts.authOf(node.node_type) === 'none';
  const accountless = nodesOf(ir).flatMap((node) => {
    const [field] = accountRefFields(node.parameters);
    if (field === undefined || !signsInToNothing(node)) return [];
    const message = `"${node.name}" uses ${accountRefText(field)}, but its action signs in to nothing, so nothing can fill it`;
    return [{ node_id: node.id, message }];
  });
  const unknown = varsUsedIn(filled)
    .filter(({ name }) => !facts.variables.has(name))
    .map(({ name, node_id, node_name }) => ({
      node_id,
      message: `"${node_name}" uses {{${VARS_ROOT}.${name}}}, but this workspace has no variable "${name}" — add it, or write the value itself`,
    }));
  return [...lintDataRefs(ir, signsInToNothing, filled), ...accountless, ...unknown];
}

/** The most steps, the trigger included, and connections a saved workflow may hold, and cases one Switch may. */
export const MAX_WORKFLOW_STEPS = 1_000;
export const MAX_WORKFLOW_CONNECTIONS = 5_000;
export const MAX_SWITCH_CASES = 200;
/** The most characters a step's name may have, and the keys that lead to a value in a step or the settings, a dot between two. */
export const MAX_STEP_NAME = 200;
export const MAX_KEY_PATH = 1_000;

/** Why a document is too large to save, by counting alone; null when it is not. */
export function sizeProblem(ir: {
  nodes?: unknown;
  edges?: unknown;
  settings?: unknown;
}): ValidationError | null {
  const steps = countOf(ir.nodes);
  if (steps > MAX_WORKFLOW_STEPS) return tooMany('steps', steps, MAX_WORKFLOW_STEPS);
  const connections = countOf(ir.edges);
  if (connections > MAX_WORKFLOW_CONNECTIONS) {
    return tooMany('connections', connections, MAX_WORKFLOW_CONNECTIONS);
  }
  for (const node of nodesOf(ir)) {
    const problem = stepSizeProblem(node);
    if (problem) {
      return { ...problem, node_id: node.id, node_name: nameSaid(node.name), node_type: node.node_type };
    }
  }
  const path = longPathIn({ settings: ir.settings });
  return path === null ? null : keysTooLong("the workflow's settings", path);
}

function stepSizeProblem(node: DocNode): ValidationError | null {
  if (node.name.length > MAX_STEP_NAME) {
    return {
      code: 'name_too_long',
      message: `The step "${nameSaid(node.name)}" has a name of ${counted(node.name.length)} characters, and the most is ${counted(MAX_STEP_NAME)}. Shorten it.`,
    };
  }
  const cases = node.node_type === 'orchestr:switch' ? countOf(node.parameters.cases) : 0;
  if (cases > MAX_SWITCH_CASES) {
    return {
      code: 'too_many_cases',
      message: `The Switch "${node.name}" has ${counted(cases)} cases, and the most is ${counted(MAX_SWITCH_CASES)}. Put the rest into a second Switch on its default output.`,
    };
  }
  const path = longPathIn({ parameters: node.parameters, metadata: node.metadata });
  return path === null ? null : keysTooLong(`the step "${nameSaid(node.name || node.id)}"`, path);
}

/** A path of keys in `within` that is over the maximum; a list adds nothing to one. */
function longPathIn(within: Record<string, unknown>): string | null {
  const open: { value: unknown; path: string }[] = [{ value: within, path: '' }];
  for (let next = open.pop(); next; next = open.pop()) {
    const { value, path } = next;
    if (Array.isArray(value)) {
      for (const item of value) if (holdsMore(item)) open.push({ value: item, path });
      continue;
    }
    for (const [key, inside] of Object.entries(value as Record<string, unknown>)) {
      const to = path ? `${path}.${key}` : key;
      if (to.length > MAX_KEY_PATH) return to;
      if (holdsMore(inside)) open.push({ value: inside, path: to });
    }
  }
  return null;
}

const holdsMore = (value: unknown): boolean => typeof value === 'object' && value !== null;

function keysTooLong(where: string, path: string): ValidationError {
  return {
    code: 'keys_too_long',
    message: `In ${where}, the keys that lead to a value come to ${counted(path.length)} characters, and the most is ${counted(MAX_KEY_PATH)}: "${nameSaid(path)}". Use shorter ones.`,
  };
}

function countOf(list: unknown): number {
  return Array.isArray(list) ? list.length : 0;
}

const counted = (count: number): string => count.toLocaleString('en-US');

function tooMany(what: 'steps' | 'connections', count: number, most: number): ValidationError {
  return {
    code: `too_many_${what}`,
    message: `This workflow has ${counted(count)} ${what}, and the most is ${counted(most)}. Move part of it into a workflow of its own and call that.`,
  };
}

/** {@link sizeProblem} as the refusal of a save, for a path that reads the document before {@link assertAuthoredIrValid} does. */
export function assertSavableSize(ir: Record<string, unknown>): void {
  const problem = sizeProblem(ir);
  if (problem) throw refusalOf([problem]);
}

/** Whether a document may be SAVED: {@link validateAuthoredIr}, the maximum size, a plan a run can store, and no agent's tool its flow begins with. A saved version past any of these but the first still opens, runs and goes live. */
export function validateForSave(
  ir: Record<string, unknown>,
  facts: AuthoringFacts,
  workflowId?: string,
): ValidationReport {
  return answered(judgedForSave(ir, facts, workflowId).report);
}

/** What a save of `ir` would warn of, a broken data reference included, each with the step it is about; nothing of layout, which the canvas shows itself. */
export function warningsAtSteps(
  ir: Record<string, unknown>,
  facts: AuthoringFacts,
  workflowId?: string,
): ValidationError[] {
  const { report, refs } = judgedForSave(ir, facts, workflowId);
  const warnings = report.warnings.filter(({ code }) => code !== NO_POSITION);
  return firstProblems([...warnings, ...refs.map((ref) => ({ code: 'broken_reference', ...ref }))]);
}

function judgedForSave(ir: Record<string, unknown>, facts: AuthoringFacts, workflowId?: string): Judged {
  const tooLarge = sizeProblem(ir);
  // Nothing past the count reads the document.
  if (tooLarge) {
    const unread = { warnings: [], ref_warnings: [], unconfigured_connections: [] };
    return {
      report: { valid: false, errors: [tooLarge], ...unread },
      refs: [],
      plan: null,
      tooLarge,
      toolOfNone: null,
      told: new Map(),
      filled: [],
    };
  }
  const judged = gate(ir, facts, workflowId);
  const error = judged.tooLarge ?? judged.toolOfNone ?? (judged.plan && planSizeProblem(judged.plan));
  if (!error) return judged;
  const errors = [...judged.report.errors, error];
  return { ...judged, report: { ...judged.report, valid: false, errors } };
}

/** The ONE author-time gate, run by every path that persists a document (`assertAuthoredIrValid`'s callers; a rollback re-heads a stored version unchecked, row 15), by the run doors given one (from-ir, async, `orchestr_test_workflow`) and by `orchestr_validate`; `apply_ops`, editing a draft, runs only its per-op subset through the predicates exported here; what it accepts the compiler must compile whole; without `workflowId` the self-call guard can't fire. */
export function validateAuthoredIr(
  ir: Record<string, unknown>,
  facts: AuthoringFacts,
  workflowId?: string,
): ValidationReport {
  return answered(gate(ir, facts, workflowId).report);
}

interface Judged {
  report: ValidationReport;
  /** The report's `ref_warnings`, each with its step. */
  refs: RefWarning[];
  plan: DagPlan | null;
  /** Why it has no plan, when it is only that it came to more than a run may start on: no fault of the document itself. */
  tooLarge: ValidationError | null;
  /** An agent's tool no new version may have, while a live one runs on without it. */
  toolOfNone: ValidationError | null;
  told: ReadonlyMap<ValidationError, unknown>;
  /** What the document's steps fill in; none where nothing past its ids was read. */
  filled: FilledIn[];
}

function gate(document: Record<string, unknown>, facts: AuthoringFacts, workflowId?: string): Judged {
  const ir = withNamesSaid(document);
  const errors: ValidationError[] = [];
  const warnings: ValidationError[] = [];
  const nodes = nodesOf(ir);

  checkNodes(nodes, facts, errors, warnings);
  checkTriggers(nodes, errors);
  checkEdges(nodes, edgesOf(ir), errors, warnings);
  if (wrongIdIn(ir)) {
    warnings.push(...withoutPosition(nodes));
    const report = { valid: false, errors, warnings, ref_warnings: [], unconfigured_connections: [] };
    return { report, refs: [], plan: null, tooLarge: null, toolOfNone: null, told: new Map(), filled: [] };
  }
  const outcome = compiled(document, workflowId, readForRun);
  const { plan, problem, filled } = outcome;
  const tooLarge = !plan && outcome.tooLarge ? problem : null;
  const lost = plan ? lostTools(ir as unknown as WorkflowIR, plan) : [];
  const keptOut = plan && whyNotAsPaths(plan) !== undefined ? toolNoAgentMayHave(plan, lost) : null;
  const refs = everyRefWarning(ir, filledUnder(ir, document, filled), facts);
  const ref_warnings = refs.map(sentenceOf);
  const [intoTools, notGiven] = plan
    ? [wiresIntoTools(ir, plan, lost, nodes), toolsNotGiven(plan, lost, nodes)]
    : [[], []];
  const order = plan && new RunOrder(plan, onlyTools(ir as unknown as WorkflowIR, plan, lost));
  const ofReplies = order ? repliesAstray(ir, plan, order, nodes) : [];
  const told = new Map<ValidationError, unknown>(
    order
      ? [
          ...ofErrorOutputs(ir, plan, nodes, [...intoTools, ...notGiven], ref_warnings),
          ...nameClashWarnings(ir, plan),
          ...wiresFromNoOutput(ir, nodes),
          ...toolWiresWithoutAgent(ir, nodes),
          ...intoTools,
          ...wiresIntoInnerLoops(ir, plan, nodes),
          ...outOfOrder(ir, plan, order, nodes, filled, ofReplies),
          ...notGiven,
          ...racingAnswers(ir, plan, nodes),
          ...ofReplies,
        ]
      : [],
  );
  if (problem) {
    if (!tooLarge) errors.push(problem);
  } else {
    warnings.push(...rawListReplies(ir, nodes));
    warnings.push(...repliesTooLate(plan, nodes), ...loopsWithoutList(plan, nodes));
    warnings.push(...timeLimitsNotUsed(nodes), ...failingOnOneClick(nodes, () => facts.oneClick));
    for (const warning of told.keys()) warnings.push(warning);
  }

  warnings.push(...withoutPosition(nodes));

  const report = {
    valid: errors.length === 0,
    errors,
    warnings: worstFirst(warnings),
    ref_warnings,
    unconfigured_connections: unconfiguredConnections(ir, facts),
  };
  const [toolOfNone = null] = warnAt(
    nodes.filter(({ id }) => id === keptOut),
    'invalid_workflow_structure',
    (name) => new ToolInTheFlow(keptOut!, name).message,
  );
  return { report, refs, plan, tooLarge, toolOfNone, told, filled };
}

/** What each warning a save of a document gives is about, however it is worded: what later edits of the document are judged against. */
export interface WarnedOf {
  about: string[];
  /** False for a document that doesn't compile, which is warned of only in part. */
  complete: boolean;
}

/** What a save of an edited document says. */
export interface EditVerdict extends Pick<ValidationReport, 'errors' | 'warnings' | 'ref_warnings'> {
  /** Whether `warnings` may hold some the document had before the edit: it didn't compile, so they couldn't be told apart. */
  may_be_older: boolean;
  /** How many more warnings it gives, all of them known before the edit. */
  older_warnings: number;
}

/** What a save of `ir` warns of, for {@link verdictSince}. */
export function warnedOf(ir: Record<string, unknown>, facts: AuthoringFacts, workflowId?: string): WarnedOf {
  const judged = judgedForSave(ir, facts, workflowId);
  return { about: aboutEach(judged, ir, facts), complete: judged.plan !== null };
}

/** Why a save of `ir` is refused, whatever brought it, and the warnings it gives beyond those `known`, whatever its steps were called then. */
export function verdictSince(
  known: WarnedOf,
  ir: Record<string, unknown>,
  facts: AuthoringFacts,
  workflowId?: string,
): EditVerdict {
  const judged = judgedForSave(ir, facts, workflowId);
  const { errors, warnings, ref_warnings: refs } = judged.report;
  const news = beyond(aboutEach(judged, ir, facts), known.about);
  const fresh = news.filter((at) => at < warnings.length).map((at) => warnings[at]!);
  const freshRefs = news.filter((at) => at >= warnings.length).map((at) => refs[at - warnings.length]!);
  return {
    errors: firstProblems(errors),
    warnings: firstProblems(fresh),
    ref_warnings: firstOf(freshRefs, String),
    may_be_older: fresh.length > 0 && judged.plan !== null && !known.complete,
    older_warnings: warnings.length + refs.length - news.length,
  };
}

/** What each of a report's warnings, then each of its `ref_warnings`, is about: its kind, its step and what of it, never the step's name. */
function aboutEach(
  { report, told, filled }: Judged,
  ir: Record<string, unknown>,
  facts: AuthoringFacts,
): string[] {
  const about = report.warnings.map((one) => JSON.stringify([one.code, one.node_id, told.get(one)]));
  if (report.ref_warnings.length === 0) return about;
  const byId = withNames(ir, ({ id }) => id);
  const refs = everyRefWarning(byId, filledUnder(byId, ir, filled), facts);
  return [...about, ...refs.map((ref) => JSON.stringify([sentenceOf(ref)]))];
}

/** Where in `now` stands more than `before` had: one there twice before and three times now is there once. */
function beyond(now: string[], before: string[]): number[] {
  const left = new Map<string, number>();
  for (const one of before) left.set(one, (left.get(one) ?? 0) + 1);
  return now.flatMap((one, at) => {
    const known = left.get(one) ?? 0;
    if (known === 0) return [at];
    left.set(one, known - 1);
    return [];
  });
}

/** The commit path's face: the first error becomes a 422 carrying its machine code. */
export function assertAuthoredIrValid(
  ir: Record<string, unknown>,
  facts: AuthoringFacts,
  workflowId?: string,
): ValidationReport {
  const report = validateForSave(ir, facts, workflowId);
  if (!report.valid) throw refusalOf(report.errors);
  return report;
}

function refusalOf(errors: ValidationError[]): DomainError {
  const first = errors[0]!;
  return new DomainError(first.message, 422, {
    code: first.code,
    ...(first.node_id ? { node_id: first.node_id } : {}),
    ...(first.node_type ? { node_type: first.node_type } : {}),
    errors,
  });
}
