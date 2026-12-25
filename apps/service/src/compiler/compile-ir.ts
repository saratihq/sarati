import type { IRNode } from '../ir/models';
import { APP_SLUG } from '../runtime/app-slug';
import type { Condition, CompareOp } from '../runtime/condition';
import { type CodeNode, RETRY_WAIT_MAX_MS, type RunNode } from '../runtime/run-plan';
import { assertAnswerableTopic } from '../runtime/timer-wait';

/**
 * Shared helpers for lowering a `WorkflowIR` to an executable plan, reused by the ONE compiler
 * (`compileWorkflowIrDag`) so a node compiles to the same payload regardless of graph structure.
 * Triggers compile AWAY: the runtime supplies the firing payload as `trigger` in the initial scope.
 */

// The built-in engine's control nodes: a branch whose parameters ARE the runtime condition,
// a durable wait-for-event, and a sandboxed code snippet.
const ORCHESTR_IF = 'orchestr:if';
const ORCHESTR_WAIT = 'orchestr:wait_for_event';
const ORCHESTR_WAIT_FOR = 'orchestr:wait_for_duration';

/** Author-facing units for a scheduled wait; days is the point of it. */
const UNIT_MS: Record<string, number> = {
  minutes: 60_000,
  hours: 3_600_000,
  days: 86_400_000,
};
const ORCHESTR_CODE = 'orchestr:code';
const DEFAULT_WAIT_TIMEOUT_MS = 3_600_000; // 1h — approvals shouldn't park forever

/** The ONE IF-type predicate — never re-declare the type literal elsewhere. */
export function isIfNode(node: IRNode): boolean {
  return node.node_type === ORCHESTR_IF;
}

/**
 * The SINGLE definition of "which nodes are triggers" (vault) — the compiler and the trigger
 * reconciler both import THIS predicate; it is never re-declared. A node is a trigger if it is a
 * native canvas trigger kind, has a `*trigger`-suffixed type, or carries `metadata.trigger === true`.
 * That last marker is load-bearing: a catalog trigger is lexically identical to an action
 * (`gmail.new_email` vs `gmail.send_email`), and the moat rules forbid importing the trigger
 * catalog here, so the discriminator must be structural.
 */
export function isTriggerNode(
  node: Pick<IRNode, 'node_type'> & { metadata?: Record<string, unknown> },
): boolean {
  const type = node.node_type;
  if (type === ORCHESTR_WEBHOOK || type === ORCHESTR_SCHEDULE || type === ORCHESTR_CHAT) return true;
  if (/trigger$/i.test(type)) return true;
  return node.metadata?.trigger === true;
}

/** The ONE Reply-step predicate: the step that answers whoever waits for a run. */
export function isReplyNode(node: Pick<IRNode, 'node_type'>): boolean {
  return node.node_type === 'orchestr:respond';
}

/** A Code step, whose text is run as it is written: no reference in it is filled. */
export function isCodeNode(node: Pick<IRNode, 'node_type'>): boolean {
  return node.node_type === ORCHESTR_CODE;
}

// The native canvas trigger kinds, spelled as literals rather than imported from
// src/triggers, which the moat rules forbid. The trigger layer's constants carry the SAME values
// and a compiler test guards that they stay in lockstep.
const ORCHESTR_WEBHOOK = 'orchestr:webhook';
const ORCHESTR_SCHEDULE = 'orchestr:schedule';
const ORCHESTR_CHAT = 'orchestr:chat';

/** Node types that map 1:1 to an action: the public `<app>.<action>` namespace. */
export const PUBLIC_ACTION_TYPE = new RegExp(`^${APP_SLUG}\\.[\\w.-]+$`);
/** The internal `@scope/pkg:action` action form (back-compat). */
export const INTERNAL_ACTION_TYPE = /^@[\w.-]+\/[\w.-]+:[\w.-]+$/;

// Retry caps — `parameters.retry` comes from the version doc, so clamp it here: a typo
// or hostile config must not loop forever or sleep for hours inside a step.
const RETRY_MAX_ATTEMPTS_CAP = 10;

/** Parse + clamp `parameters.retry` into a step's retry policy; absent or ≤1 attempt ⇒ none. */
export function retryPolicyOf(
  raw: unknown,
): { retry: { maxAttempts: number; backoffMs: number } } | Record<string, never> {
  if (!raw || typeof raw !== 'object') return {};
  const r = raw as { maxAttempts?: unknown; backoffMs?: unknown };
  const attempts =
    typeof r.maxAttempts === 'number' && Number.isFinite(r.maxAttempts) ? Math.floor(r.maxAttempts) : 1;
  if (attempts <= 1) return {}; // 1 attempt = the ordinary single call — no retry
  const backoff = typeof r.backoffMs === 'number' && Number.isFinite(r.backoffMs) ? r.backoffMs : 0;
  return {
    retry: {
      maxAttempts: Math.min(attempts, RETRY_MAX_ATTEMPTS_CAP),
      backoffMs: Math.max(0, Math.min(backoff, RETRY_WAIT_MAX_MS)),
    },
  };
}

const isTimeLimit = (written: unknown): boolean => Number.isFinite(Number(written)) && Number(written) > 0;

/** What a Wait for event has as its time limit though it is none, so that it waits an hour; undefined for a time, for none written, and for every other step. */
export function unusedTimeLimit({
  node_type,
  parameters,
}: Pick<IRNode, 'node_type' | 'parameters'>): unknown {
  const written = parameters?.timeout_ms ?? '';
  if (node_type !== ORCHESTR_WAIT || isTimeLimit(written)) return undefined;
  return typeof written === 'string' && written.trim() === '' ? undefined : written;
}

/** The ONE IR-node → RunNode payload mapping (retry caps, onError, connectionId) — never duplicate it. */
export function mapNode(node: IRNode, translate: (value: unknown) => unknown): RunNode {
  if (node.node_type === ORCHESTR_WAIT_FOR) {
    const amount = Number(node.parameters.amount);
    const unit = typeof node.parameters.unit === 'string' ? node.parameters.unit : '';
    const perUnit = UNIT_MS[unit];
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new Error(`Wait "${node.name}" needs an "amount" — how long to wait, as a positive number`);
    }
    if (perUnit === undefined) {
      throw new Error(
        `Wait "${node.name}" needs a "unit" of ${Object.keys(UNIT_MS).join(', ')} — got "${unit}"`,
      );
    }
    return { kind: 'delay', id: node.id, ms: amount * perUnit };
  }
  if (node.node_type === ORCHESTR_WAIT) {
    const topic =
      typeof node.parameters.topic === 'string' && node.parameters.topic ? node.parameters.topic : node.id;
    assertAnswerableTopic(node.name, topic);
    return {
      kind: 'waitForEvent',
      id: node.id,
      topic,
      timeoutMs: isTimeLimit(node.parameters.timeout_ms)
        ? Number(node.parameters.timeout_ms)
        : DEFAULT_WAIT_TIMEOUT_MS,
    };
  }
  if (isCodeNode(node)) return buildCodeNode(node);
  if (PUBLIC_ACTION_TYPE.test(node.node_type) || INTERNAL_ACTION_TYPE.test(node.node_type)) {
    // Parameters ARE the props; `connectionId` becomes the checkpoint-safe auth reference, and the
    // Policy fields are destructured OUT so they never leak to the provider.
    const { connectionId, onError, retry, ...props } = node.parameters;
    return {
      kind: 'action',
      id: node.id,
      ...(node.name ? { name: node.name } : {}),
      actionId: node.node_type,
      props: translate(props) as Record<string, unknown>,
      ...(typeof connectionId === 'string' && connectionId ? { auth: { connectionId } } : {}),
      ...(onError === 'continue' ? { onError: 'continue' as const } : {}),
      ...retryPolicyOf(retry),
    };
  }
  throw new Error(`Step "${node.name}" isn't runnable on this engine yet (${node.node_type})`);
}

/**
 * Lower an `orchestr:code` IR node to a `CodeNode`. `code` is RAW source, never
 * `translate`d — a snippet reads run data through its injected `steps`/`trigger`, not `{{ref}}`s.
 */
function buildCodeNode(node: IRNode): CodeNode {
  const rawCode = node.parameters.code;
  if (typeof rawCode !== 'string' || rawCode.trim() === '') {
    throw new Error(`The Code step "${node.name}" needs a non-empty "code" snippet`);
  }
  const { onError, retry, language } = node.parameters;
  return {
    kind: 'code',
    id: node.id,
    language,
    code: rawCode,
    ...(onError === 'continue' ? { onError: 'continue' as const } : {}),
    ...retryPolicyOf(retry),
  };
}

// ─── Condition lowering ───

const RUNTIME_OPS: ReadonlySet<CompareOp> = new Set([
  'eq',
  'ne',
  'gt',
  'gte',
  'lt',
  'lte',
  'contains',
  'truthy',
  'falsy',
]);

/**
 * The ONE lowering of the native `{left, op, right}` shape into a runtime `Condition` — IF and
 * every switch case go through it, so a branch and a case are compiled identically. `label` names
 * the owning node in errors.
 */
export function compileNativeCondition(
  params: { left?: unknown; op?: unknown; right?: unknown },
  translate: (value: unknown) => unknown,
  label: string,
): Condition {
  const op = params.op;
  if (typeof op !== 'string' || !RUNTIME_OPS.has(op as CompareOp)) {
    throw new Error(`${label}: unsupported op "${String(op)}"`);
  }
  const condition: Condition = { left: translate(params.left ?? ''), op: op as CompareOp };
  if (op !== 'truthy' && op !== 'falsy') condition.right = translate(params.right ?? '');
  return condition;
}

/** Lower an IF node's condition — its parameters ARE the runtime `{left, op, right}` shape. */
export function compileIfCondition(node: IRNode, translate: (value: unknown) => unknown): Condition {
  return compileNativeCondition(node.parameters, translate, `IF node "${node.name}"`);
}

// ─── Expression translation ───

/**
 * Normalise param-value expressions: native `{{ref}}`s pass through untouched, the `$node`/`$json`
 * forms rewrite to `{{<id>.body.…}}` (or `{{trigger.…}}`), and a leading `=` is stripped. An
 * unknown node name is left untouched. `readVars` has the last word on each text.
 */
export function makeTranslator(
  nameToId: Map<string, string>,
  triggerIds: Set<string>,
  upstreamId: string | undefined,
  readVars: (text: string) => string,
): (value: unknown) => unknown {
  const NODE_REF = /\{\{\s*\$node\["([^"]+)"\]\.json\.([\w.]+)\s*\}\}/g;
  const JSON_REF = /\{\{\s*\$json\.([\w.]+)\s*\}\}/g;

  const refFor = (id: string, path: string): string =>
    triggerIds.has(id) ? `{{trigger.${path}}}` : `{{${id}.body.${path}}}`;

  function translateString(raw: string): string {
    const expr = raw.startsWith('=') ? raw.slice(1) : raw;
    return readVars(
      expr
        .replace(NODE_REF, (match, name: string, path: string) => {
          const id = nameToId.get(name);
          return id ? refFor(id, path) : match;
        })
        .replace(JSON_REF, (match, path: string) => (upstreamId ? refFor(upstreamId, path) : match)),
    );
  }

  function translate(value: unknown): unknown {
    if (typeof value === 'string') return translateString(value);
    if (Array.isArray(value)) return value.map(translate);
    if (value !== null && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(value)) out[key] = translate(val);
      return out;
    }
    return value;
  }

  return translate;
}
