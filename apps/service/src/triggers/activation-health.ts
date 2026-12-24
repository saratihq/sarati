import type { ActivationKind } from './canvas/trigger-activation';

/** One canvas-trigger activation's runtime health, read off its `runtime_trigger_activations` row. */
export interface ActivationHealth {
  /** The promoted env this activation runs under — canonical name (e.g. `production`). */
  environment: string;
  environment_id: string;
  /** Public trigger type (`orchestr:webhook`, `orchestr:schedule`, `rss.new-item`, …). */
  trigger_type: string;
  kind: ActivationKind;
  /** `false` only when an operator paused it (desired-present but not firing). */
  active: boolean;
  /** Held back or held by its environment's slot, so nothing is stood up, polled or changed at its app for it; `last_error` says why and what fixes it. */
  held_back_by_slot: boolean;
  /** Whether it takes events now: not while paused, held back or its last stand-up unfinished, and while held only a webhook or subscription the version its environment points at still holds as it is live, a webhook registered at the intake served for it, which a delivery reaches by path alone. */
  listening: boolean;
  /** `at_run_limit`: its last events wait for the workspace's runs to finish. */
  status: 'paused' | 'error' | 'at_run_limit' | 'ok' | 'idle';
  last_polled_at: string | null;
  last_error: string | null;
  /** When a webhook last turned a call away for the reason in `last_error`; null once a call is accepted or another version is live. */
  last_refused_at: string | null;
  /** Whether its last check left events in the app for the next one. */
  more_waiting: boolean;
  /** The last check whose app listed more at once than a check reads: when, and after how many events the rest were left out. */
  left_out: { at: string; after: number } | null;
  updated_at: string | null;
}

/** A trigger's health as a key or agent of a team workspace is told it: how it stands, not `last_error`, which can hold what its app answered. */
export type TeamToldHealth = Omit<ActivationHealth, 'last_error'>;

export function healthToldToTeam(health: ActivationHealth): TeamToldHealth {
  const told: TeamToldHealth & Partial<ActivationHealth> = { ...health };
  delete told.last_error;
  return told;
}

/** Store key: when a poll last left events for the next one; true of the activation only while it is that poll's time. */
export const MORE_WAITING_KEY = 'poll.more_waiting';
/** Store key: the last poll that left events out, as `ActivationHealth.left_out`. */
export const LEFT_OUT_KEY = 'poll.left_out';
/** Store key: a webhook's last {@link RefusedCall}; true of the activation only while its `last_error` is that reason. */
export const REFUSED_CALL_KEY = 'call.refused';

/** A call a webhook turned away: when, and why. */
export interface RefusedCall {
  at: string;
  reason: string;
}

/** What an activation's store holds for its health, by key. */
export type HealthNotes = ReadonlyMap<string, unknown>;

/** The health fields kept in an activation's store, read against the row they were written beside. */
export function notedHealth(
  notes: HealthNotes,
  row: { lastPolledAt: Date | null; lastError: string | null },
): Pick<ActivationHealth, 'last_refused_at' | 'more_waiting' | 'left_out'> {
  const refused = notes.get(REFUSED_CALL_KEY) as RefusedCall | undefined;
  return {
    last_refused_at: refused && refused.reason === row.lastError ? refused.at : null,
    more_waiting: row.lastPolledAt !== null && notes.get(MORE_WAITING_KEY) === row.lastPolledAt.toISOString(),
    left_out: (notes.get(LEFT_OUT_KEY) as ActivationHealth['left_out'] | undefined) ?? null,
  };
}
