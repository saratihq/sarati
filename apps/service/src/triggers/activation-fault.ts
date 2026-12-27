import type { RuntimeTriggerActivationEntity } from '../database/entities/runtime-trigger-activation.entity';
import { now } from '../database/ids';
import { recordedWorkspaceRunLimit } from '../entitlements/run-limits';
import type { RefusedKeyMark } from '../connections/refused-key';

/** What was under way when a trigger failed (persisted); `pause` is Composio having paused it. */
export type FaultMoment = 'slot' | 'set_up' | 'check' | 'call' | 'event' | 'delete' | 'pause';

/** Why a trigger failed (persisted): it was never given an account, the one it had is gone or can't serve it, its live version can't run, the app or the trigger's own settings say no, something that may pass by itself, or no room for its runs. */
export type FaultCause = 'unassigned' | 'account' | 'version' | 'refused' | 'passing' | 'no_room';

/** What an activation's `last_error` is of, written with it, so it is true only while its `reason` is that error. */
export interface ActivationFault {
  reason: string;
  during: FaultMoment;
  cause: FaultCause;
  /** When it began failing, with nothing since that worked. */
  since: string;
  /** When this was first recorded of one that was failing already, for an earlier release: it began at `since` or before. */
  first_seen_at?: string;
  tried_at: string;
  /** How long its tries have failed one after another; a time in which none was made adds {@link LONGEST_GAP_MS} at most. */
  failing_ms: number;
  /** The same, of the tries since one last failed for something that may pass. */
  refused_ms: number;
  /** The pasted key it failed for, told to the key's owner only. */
  refused_key?: RefusedKeyMark;
}

/** One failure, as it is recorded. */
export interface Failure {
  during: FaultMoment;
  cause: FaultCause;
  reason: string;
  /** The pasted key whose replacement puts it right. */
  refusedKey?: RefusedKeyMark;
}

type FailingRow = Pick<RuntimeTriggerActivationEntity, 'lastError' | 'fault' | 'lastPolledAt' | 'updatedAt'>;
/** What an activation holds of a failure, or of none. */
export type ActivationOutcome = Pick<RuntimeTriggerActivationEntity, 'lastError' | 'fault'>;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** Twice what lies between two tries of the slowest, a set-up the sweep makes again. */
const LONGEST_GAP_MS = HOUR_MS / 2;
/** What an activation holds once something of it worked. */
export const WORKED: Readonly<ActivationOutcome> = { lastError: null, fault: null };

/** What a row's error is of; null when it has none, or one an earlier release wrote. */
export function faultOf(row: Pick<FailingRow, 'lastError' | 'fault'>): ActivationFault | null {
  return row.fault && row.fault.reason === row.lastError ? row.fault : null;
}

/** Whether a row's error is one an earlier release wrote, which says nothing of what it is of. */
export function hasUnknownError(row: Pick<FailingRow, 'lastError' | 'fault'>): boolean {
  return row.lastError !== null && faultOf(row) === null;
}

/** What an activation holds once it failed at `at`: the error, and what it is of, since when. */
export function failedAt(row: FailingRow, failure: Failure, at: Date = now()): ActivationOutcome {
  const { during, cause, reason, refusedKey } = failure;
  const known = faultOf(row);
  const before = known && startsNothing(known) && startsNothing(failure) ? known : null;
  // Not of one that failed for an earlier release: what lies before it was first seen doesn't count.
  const lastCheck = during === 'check' && (known || row.lastError === null) ? row.lastPolledAt : null;
  const lastTry = before ? new Date(before.tried_at) : lastCheck;
  const gap = lastTry ? Math.min(Math.max(at.getTime() - lastTry.getTime(), 0), LONGEST_GAP_MS) : 0;
  const fault: ActivationFault = {
    reason,
    during,
    cause,
    ...(before
      ? { since: before.since, ...(before.first_seen_at && { first_seen_at: before.first_seen_at }) }
      : beganAt(row, during, at)),
    tried_at: at.toISOString(),
    failing_ms: (before?.failing_ms ?? 0) + gap,
    refused_ms: mayPass(cause) || !before || mayPass(before.cause) ? 0 : before.refused_ms + gap,
    ...(refusedKey ? { refused_key: refusedKey } : {}),
  };
  return { lastError: reason, fault };
}

/** What an activation holds once Composio runs its trigger again: one held for its account stays held. */
export function pauseEnded(row: Pick<FailingRow, 'lastError' | 'fault'>): ActivationOutcome {
  const fault = faultOf(row);
  if (fault?.during !== 'pause') return { lastError: row.lastError, fault: row.fault };
  return fault.cause === 'account'
    ? { lastError: row.lastError, fault: { ...fault, during: 'slot' } }
    : WORKED;
}

/** Whether the trigger starts no run while it holds: not so of a failed event, which says nothing of the next one, nor of a failed delete. */
export function startsNothing({ during, cause }: Pick<Failure, 'during' | 'cause'>): boolean {
  if (cause === 'no_room' || cause === 'unassigned' || during === 'delete') return false;
  return during !== 'event' || cause === 'version';
}

/** Whether it has gone on long enough to be told about: an hour, or a day of tries when it may pass by itself. What is refused, held or can't run stays so with no try; of the rest only the time in which it was tried counts, and of one that began under an earlier release only the time since it was first seen, so an upgrade tells of nothing at once. */
export function hasLasted(fault: ActivationFault, at: Date = now()): boolean {
  if (!startsNothing(fault)) return false;
  if (fault.during === 'check' || fault.during === 'set_up')
    return fault.refused_ms >= HOUR_MS || fault.failing_ms >= DAY_MS;
  return at.getTime() - Date.parse(fault.first_seen_at ?? fault.since) >= HOUR_MS;
}

function mayPass(cause: FaultCause): boolean {
  return cause === 'passing' || cause === 'no_room';
}

// An error an earlier release wrote names no time: the trigger is known only to have stood still at its last check or event, or once its slot was last refused. Its words are never compared with today's, which another release words anew.
function beganAt(
  row: FailingRow,
  during: FaultMoment,
  at: Date,
): Pick<ActivationFault, 'since' | 'first_seen_at'> {
  if (!hasUnknownError(row) || recordedWorkspaceRunLimit(row.lastError!)) return { since: at.toISOString() };
  const { lastPolledAt, updatedAt } = row;
  let since = at;
  if (during === 'check') since = lastPolledAt ?? at;
  if (during === 'slot') since = lastPolledAt && lastPolledAt > updatedAt ? lastPolledAt : updatedAt;
  return { since: since.toISOString(), first_seen_at: at.toISOString() };
}
