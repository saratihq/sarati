import type { AgentProvider, DagAgentTool } from './agent';
import type { Condition } from './condition';
import type { ActionNode, CodeNode, DelayNode, WaitForEventNode } from './run-plan';
import type { VariableUse } from './variable-rules';

/**
 * DagPlan — the FLAT general-DAG executable shape, and the ONE plan the runtime executes (
 * slice 4), emitted by both `compileWorkflowIrDag` and `runPlanToDag`. Control flow is expressed by
 * GUARDS over a deterministically topo-sorted node list, so a node reachable from N inflows appears
 * ONCE with N guards. Data flows by reference (`{{node.id}}`), never along edges — a guard carries
 * no payload.
 */

/**
 * A control-flow dependency on `source`'s output `port`. OR-join scheduling: a node runs when all
 * its guard sources are done AND ≥1 guard's port is live. Whether a port is conditional is read
 * from the SOURCE node's kind — the guard itself just records `(source, port)` verbatim.
 */
export interface Guard {
  /** id of the upstream `DagNode` this dependency points at. */
  source: string;
  /**
   * the upstream's output port — main = 0; IF then = 0, else = 1; a SWITCH's
   * ports are 0..N-1 for its N cases (in order) and N for the default/fallback. Absent where the
   * document's wire doesn't say it: that is no output of an IF or a SWITCH.
   */
  port?: number;
}

/** Run a provider action — `ActionNode`'s payload, with the error lane as a nested `DagPlan`. */
export type DagActionNode = Omit<ActionNode, 'onErrorBranch'> & {
  guards: Guard[];
  /** Error lane, compiled as a nested sub-plan (empty guards at its roots). */
  onErrorBranch?: DagPlan;
};

/**
 * Run a code snippet — an executable leaf like an action. `language` is dropped because
 * the snippet is already transpiled to JS by the time it reaches the runtime.
 */
export type DagCodeNode = Omit<CodeNode, 'onErrorBranch' | 'language'> & {
  guards: Guard[];
  /** Error lane, compiled as a nested sub-plan (empty guards at its roots). */
  onErrorBranch?: DagPlan;
  /** Its code reads the run's variables out of `steps` itself, so it is given them there. */
  takesVars?: true;
};

/** A conditional router carrying NO nested branches — its lanes are the guards on downstream nodes. */
export interface DagIfNode {
  kind: 'if';
  id: string;
  condition: Condition;
  guards: Guard[];
}

/**
 * An N-way conditional router — IF generalized: case `i` routes on port `i`, and the implicit port
 * `cases.length` is the default. Pure control flow, so like IF it produces no scope output.
 */
export interface DagSwitchNode {
  kind: 'switch';
  id: string;
  /** One condition per output port, in port order; first to evaluate true wins. */
  cases: { condition: Condition }[];
  guards: Guard[];
}

/** Per-item iteration; `body` runs in a real child scope, so it stays a nested sub-plan. */
export interface DagForEachNode {
  kind: 'forEach';
  id: string;
  /** The name a person knows the step by — what a refusal names. */
  name?: string;
  /** An expression giving a list, or the list itself as the author wrote it, its references still to be filled in. */
  items: string | unknown[];
  itemVar: string;
  body: DagPlan;
  guards: Guard[];
}

/**
 * Do-while iteration — the `mode: 'while'` driver of the same loop node, sharing
 * forEach's body peel and child scope. Round 1 always runs; `maxIterations` is the required hard
 * infinite-loop guard and reaching it stops cleanly, never with an error.
 */
export interface DagWhileNode {
  kind: 'while';
  id: string;
  /** The name a person knows the step by. */
  name?: string;
  /** Tested AFTER each round (do-while) against that round's child scope; loop on WHILE-true. */
  condition: Condition;
  /** Hard cap on rounds (a positive integer) — the infinite-loop guard; reaching it stops cleanly. */
  maxIterations: number;
  body: DagPlan;
  guards: Guard[];
}

/** Concurrent branches, each a real child scope — nested sub-plans for the same reason as `forEach`. */
export interface DagParallelNode {
  kind: 'parallel';
  id: string;
  branches: DagPlan[];
  guards: Guard[];
}

/**
 * A durable tool-calling AGENT — a work-bearing leaf producing `scope[id]` (an
 * `AgentResult`); its internal model + tool calls are durable steps, never separate DAG nodes.
 * `tools` is filled by `buildScopedDag`'s deferred peel of the `port_type:'tool'` edges (invariant #14).
 */
export interface DagAgentNode {
  kind: 'agent';
  id: string;
  /** The name a person knows the step by — what a refusal names. */
  name?: string;
  systemPrompt: string;
  model: { provider: AgentProvider; model: string };
  /** Hard cap on model-call rounds (a positive integer) — the safety net (§7). */
  maxSteps: number;
  /** Input expression resolved to the first user message; OMITTED → the whole `scope.trigger` as JSON. */
  input?: string;
  /** Treat `input` as a VERBATIM message, skipping resolution — set only by the test-agent path,
   *  never by the compiler (an authored workflow always resolves). */
  inputLiteral?: boolean;
  /** The model's account chosen (`{ connectionId }`), or a credential it is called with as handed; absent → decided when it runs. */
  auth?: unknown;
  /** The bound tools — peeled from `port_type:'tool'` edges (invariant #14), attached after flatten. */
  tools: DagAgentTool[];
  onError?: 'continue';
  /** Retry policy of each model call, never of the loop: a tool the agent has used doesn't run again. */
  retry?: { maxAttempts: number; backoffMs: number };
  /** Error lane — run when the loop exhausts `max_steps` (§7); a nested sub-plan. */
  onErrorBranch?: DagPlan;
  guards: Guard[];
}

/**
 * Call another workflow as an ordinary STEP — a work-bearing leaf producing `scope[id]`
 * (the child's terminal output), run through the same seam that backs an agent's sub-workflow tool.
 * Only who decides to call differs: here the author wired it, so nothing bounds how often.
 */
export interface DagCallWorkflowNode {
  kind: 'callWorkflow';
  id: string;
  /** The workflow this step runs. */
  workflowId: string;
  /** The child's firing event (`{{trigger.<field>}}` inside it), resolved against the run scope. */
  input: Record<string, unknown>;
  onError?: 'continue';
  /** Error lane, compiled as a nested sub-plan (empty guards at its roots). */
  onErrorBranch?: DagPlan;
  guards: Guard[];
}

/** Answers whoever waits for the run, if no other has yet; its output is that answer, filled in. */
export interface DagReplyNode {
  kind: 'reply';
  id: string;
  answer: unknown;
  onError?: 'continue';
  guards: Guard[];
}

/** Durable delay (reuses `DelayNode`), flattened with guards. */
export type DagDelayNode = DelayNode & { guards: Guard[] };

/** Human-in-the-loop wait (reuses `WaitForEventNode`), flattened with guards. */
export type DagWaitForEventNode = WaitForEventNode & { guards: Guard[] };

export type DagNode = (
  | DagActionNode
  | DagCodeNode
  | DagIfNode
  | DagSwitchNode
  | DagForEachNode
  | DagWhileNode
  | DagParallelNode
  | DagAgentNode
  | DagCallWorkflowNode
  | DagReplyNode
  | DagDelayNode
  | DagWaitForEventNode
) & {
  /** The name a person knows the step by — what its run shows. */
  name?: string;
};

/** A flat, deterministically topo-sorted DAG of nodes (Kahn, tie-broken by IR order). */
export interface DagPlan {
  id: string;
  nodes: DagNode[];
  /** Each variable a workflow's steps read, with the first step that does; absent when they read none. */
  vars?: VariableUse[];
  /** A Code step mentions `$vars`, so its run is given every variable set where it runs beside those named in `vars`. */
  allVars?: true;
  /** Set on a plan its compile left without steps, as it came to more than this: `planRefusal` refuses it, and nothing runs it. */
  tooLarge?: string;
}

// No step can have this id: a "#" is refused in one.
const SCOPE_START = '#start';

/** What a scope's first wire comes from, for a step with other wires too: a Switch without cases always takes its one output. */
export const scopeStart = (): DagSwitchNode => ({ kind: 'switch', id: SCOPE_START, cases: [], guards: [] });

/** Whether a node or guard's source is {@link scopeStart}, which nobody drew. */
export const isScopeStart = (id: string): boolean => id === SCOPE_START;

/** Whether a run can go on from `node` by its output `port`: an If and a Switch have only their own, any other step has one whatever its number. */
export function hasOutput(node: DagNode, port: number | undefined): boolean {
  if (node.kind !== 'if' && node.kind !== 'switch') return true;
  const last = node.kind === 'if' ? 1 : node.cases.length;
  return port !== undefined && Number.isInteger(port) && port >= 0 && port <= last;
}

const ERROR_PORT = '#error';

/** What a guard names as its source when it waits for `id` to fail; persisted in the plan of every run. */
export const errorPortOf = (id: string): string => `${id}${ERROR_PORT}`;

/** The step whose failure a guard's `source` waits for; null for a guard on anything else. */
export const failureOf = (source: string): string | null =>
  source.endsWith(ERROR_PORT) ? source.slice(0, -ERROR_PORT.length) : null;
