import type { RefusedKey } from '../connections/refused-key';
import { type ActivationFault, type FaultCause, hasLasted, startsNothing } from './activation-fault';
import type { ActivationKind } from './canvas/trigger-activation';
import type { ScheduleHealth } from './schedule';

/** What keeps a trigger from starting runs as it should: it takes no events; it is held while still taking what its app sends; its checks fail, or its live version can't run; its calls are refused; or its events wait for room. */
export type TroubleKind = 'not_listening' | 'held' | 'failing' | 'refusing' | 'waiting';

/** What puts a trouble right: an account for the environment, a new key for the one it has, another version, or whatever the trigger's error names. */
export type TroubleFix = 'account' | 'key' | 'version' | 'trigger';

export interface TriggerTrouble {
  kind: TroubleKind;
  /** Null when nobody has to do anything, or it isn't known yet. */
  fix: TroubleFix | null;
  /** When it began; null when that isn't known. */
  since: string | null;
  /** It may have begun before `since`. */
  since_at_least: boolean;
  /** The trigger starts nothing and has for so long that whoever hears of its workflow's failed runs is told. */
  lasting: boolean;
}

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
  /** What its app sent while the workspace had no room and waits here for some: how many events, and since when. */
  waiting_events: WaitingEvents | null;
  /** The last stretch in which events could neither start nor wait, so the app was told to send them again later. */
  turned_away: TurnedAway | null;
  /** The last change of the trigger, or of its account, that threw waiting events away. */
  thrown_away: ThrownAway | null;
  updated_at: string | null;
  /** When a schedule runs; null for any other kind. */
  schedule: ScheduleHealth | null;
  /** THE answer to what is wrong with it, which the card, the lists and the emails all read; null while nothing is. */
  trouble: TriggerTrouble | null;
}

/** What is known of a trigger before its trouble is judged. */
export type TriggerStanding = Omit<ActivationHealth, 'schedule' | 'trouble'>;

/** An activation's health as whoever asks is told it. */
export interface ActivationHealthTold extends ActivationHealth {
  /** Set for the owner of the pasted key it is in trouble for. */
  refused_key: RefusedKey | null;
}

/** A webhook a trigger registers as a connection, for the person whose connection it is. */
export interface ConnectionWebhook {
  workflow_id: string;
  environment: string;
  /** Registered with the connection's key as it is now, and taking events. */
  listening: boolean;
  last_error: string | null;
}

export interface WaitingEvents {
  count: number;
  since: string;
}

export interface TurnedAway {
  since: string;
  last: string;
}

export interface ThrownAway {
  at: string;
  count: number;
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
/** Store key: `ActivationHealth.turned_away`. */
export const TURNED_AWAY_KEY = 'events.turned_away';
/** Store key: `ActivationHealth.thrown_away`. */
export const THROWN_AWAY_KEY = 'events.thrown_away';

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
): Pick<ActivationHealth, 'last_refused_at' | 'more_waiting' | 'left_out' | 'turned_away' | 'thrown_away'> {
  const refused = notes.get(REFUSED_CALL_KEY) as RefusedCall | undefined;
  return {
    last_refused_at: refused && refused.reason === row.lastError ? refused.at : null,
    more_waiting: row.lastPolledAt !== null && notes.get(MORE_WAITING_KEY) === row.lastPolledAt.toISOString(),
    left_out: (notes.get(LEFT_OUT_KEY) as ActivationHealth['left_out'] | undefined) ?? null,
    turned_away: (notes.get(TURNED_AWAY_KEY) as TurnedAway | undefined) ?? null,
    thrown_away: (notes.get(THROWN_AWAY_KEY) as ThrownAway | undefined) ?? null,
  };
}

const FIXES: Record<FaultCause, TroubleFix | null> = {
  unassigned: 'account',
  account: 'account',
  version: 'version',
  refused: 'trigger',
  passing: 'trigger',
  no_room: null,
};

/** What is wrong with a trigger whose health is `entry`, `fault` being what its error is of. Reading it writes nothing. */
export function troubleOf(entry: TriggerStanding, fault: ActivationFault | null): TriggerTrouble | null {
  const kind = kindOf(entry, fault);
  if (!kind) return null;
  // Its events wait for room, whatever else its last one failed for.
  const waited = kind === 'waiting' && fault?.cause !== 'no_room' ? entry.waiting_events : null;
  return {
    kind,
    fix: waited || !fault ? null : fault.refused_key ? 'key' : FIXES[fault.cause],
    since: waited?.since ?? fault?.since ?? null,
    since_at_least: !waited && fault?.first_seen_at !== undefined,
    lasting: STARTS_NOTHING.has(kind) && fault !== null && hasLasted(fault),
  };
}

const STARTS_NOTHING: ReadonlySet<TroubleKind> = new Set(['not_listening', 'failing', 'refusing']);

// A trigger somebody stopped is in no trouble, whatever its row says: any such reason is asked first.
function kindOf(entry: TriggerStanding, fault: ActivationFault | null): TroubleKind | null {
  if (!entry.active) return null;
  if (!entry.listening) return 'not_listening';
  if (entry.held_back_by_slot)
    return fault?.during === 'pause' || pausedAtComposio(entry, fault) ? 'not_listening' : 'held';
  const waiting = entry.waiting_events ? 'waiting' : null;
  if (entry.last_error === null) return waiting;
  if (entry.last_refused_at) return 'refusing';
  // An app's event that couldn't start a run says nothing of the next one, unless no run of the live version can; a subscription that can't be renewed starts none either, once that isn't likely to pass.
  if (entry.kind !== 'polling' && entry.kind !== 'schedule')
    return fault && startsNothing(fault) && (fault.cause !== 'passing' || hasLasted(fault))
      ? 'failing'
      : waiting;
  return entry.status === 'at_run_limit' ? 'waiting' : 'failing';
}

// Where Composio's list of paused triggers can't be read, a held one that is sent nothing for as long as a trouble has to last is taken to be paused.
function pausedAtComposio(entry: TriggerStanding, fault: ActivationFault | null): boolean {
  if (entry.kind !== 'composio_subscription' || !fault || !hasLasted(fault)) return false;
  return !entry.last_polled_at || Date.parse(entry.last_polled_at) <= Date.parse(fault.since);
}
