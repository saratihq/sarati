/**
 * The capability seam for action/trigger execution: the runtime calls THIS contract, never a concrete vendor.
 * `ActionRouterProvider` is the bound implementation. Connection management belongs to the auth phase, not here.
 */

import type { WrittenAccountRefs } from '../runtime/account-ref';
import type { DryRun } from '../runtime/dry-run';

/** A node's resolved input map — upstream `{{N.field}}` refs already substituted in. */
export type ConfiguredProps = Record<string, unknown>;

/** Result of one action run. `output` is what downstream nodes reference. */
export interface RunActionResult {
  output: unknown;
  /** Non-fatal notes on a SUCCESSFUL run (a dropped prop, an unconverted value), so a silently-ignored input is visible. */
  warnings?: string[];
}

export interface RunActionInput {
  /** Our end-user identity — scopes connections/accounts per tenant. */
  externalUserId: string;
  /** The PUBLIC action type, `"<slug>.<action>"`, e.g. `"http.send_request"`. */
  actionId: string;
  /** The node's configured inputs (the action's `propsValue`). */
  props: ConfiguredProps;
  /** The account chosen on the step (`{ connectionId }`, else decided by the run-as rule), or an inline credential the step runs on as handed. */
  auth?: unknown;
  /** The step's name, for a message that has to name it. */
  stepName?: string;
  /** The scoped run id, so any file blobs this step produces are cleaned up with the run. */
  runId?: string;
  /**
   * Deterministic per-step base key (`<runId>:<stepKey>`) stamped as `Idempotency-Key: <base>#<n>` per mutating
   * request, so a crash-replay re-issues byte-identical keys and a cooperative API dedupes. Absent = no key.
   */
  idempotencyKey?: string;
  /** Preview mode: the SDK rail stubs mutating HTTP (reads still run); the Composio rail skips the action entirely; one that may use no account skips every step needing one. */
  dryRun?: DryRun;
  /** The env NAME a run recorded; with `orgId`, the LEGACY pre-006 slot key (`environmentId` is the current one). */
  environment?: string | null;
  environmentId?: string | null;
  orgId?: string | null;
  /** The account references the step's own fields write, still unfilled in `props`; absent when they write none. */
  accountRefs?: WrittenAccountRefs;
}

// ─── Trigger lifecycle ───

import type { ProviderStore } from './provider-store';

/**
 * Everything one trigger invocation needs. The STORE holds the poll/dedup cursor, so the SAME store instance
 * (backed by the trigger's DB row) must be passed to enable, every poll, and disable.
 */
export interface TriggerInput {
  externalUserId: string;
  /** The PUBLIC trigger type, `"<slug>.<trigger>"`, e.g. `"gmail.gmail_new_email_received"`. */
  triggerId: string;
  props: ConfiguredProps;
  auth?: unknown;
  store: ProviderStore;
}

export interface TriggerEvent {
  payload: unknown;
  /** The event's identity in its trigger, so a poll that yields it again starts the same run. */
  key: string;
}

export interface PolledEvents {
  events: TriggerEvent[];
  /** Whether more wait in the app for the next poll. */
  more: boolean;
  /** Set when the app listed more at once than a poll reads: how many it read, the rest being left out for good. */
  leftOutAfter?: number;
}

/** DI token for the runtime's action provider — the interpreter depends on this SEAM, not a concrete vendor. */
export const MANAGED_INTEGRATION_PROVIDER = Symbol('MANAGED_INTEGRATION_PROVIDER');

export interface ManagedIntegrationProvider {
  /** Stable provider key, e.g. `"router"`. */
  readonly key: string;

  /** Run one configured action and return its output. */
  runAction(input: RunActionInput): Promise<RunActionResult>;

  /** Start a trigger: seeds the dedup cursor so only post-enable events fire. */
  enableTrigger(input: TriggerInput): Promise<void>;
  /** One poll: returns only NEW events since the cursor. */
  pollTrigger(input: TriggerInput): Promise<PolledEvents>;
  /** Stop a trigger (best-effort cleanup). */
  disableTrigger(input: TriggerInput): Promise<void>;
}
