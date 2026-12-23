import type { RuntimeTriggerActivationEntity } from '../database/entities/runtime-trigger-activation.entity';
import { now } from '../database/ids';
import { recordedWorkspaceRunLimit } from '../entitlements/run-limits';

/** What was under way when a trigger failed (persisted). */
export type FaultMoment = 'slot' | 'set_up' | 'check' | 'call' | 'event' | 'delete';

/** Why a trigger failed (persisted): it was never given an account, the one it had is gone or can't serve it, its live version can't run, the app or the trigger's own settings say no, something that may pass by itself, or no room for its runs. */
export type FaultCause = 'unassigned' | 'account' | 'version' | 'refused' | 'passing' | 'no_room';

/** What an activation's `last_error` is of, written with it, so it is true only while its `reason` is that error. */
export interface ActivationFault {
  reason: string;
  during: FaultMoment;
  cause: FaultCause;
  /** When it began failing, with nothing since that worked. */
  since: string;
  /** It was failing already when this was first recorded, so it began at `since` or before. */
  at_least?: true;
  tried_at: string;
  /** How long its tries have failed one after another; a time in which none was made adds {@link LONGEST_GAP_MS} at most. */
  failing_ms: number;
  /** The same, of the tries since one last failed for something that may pass. */
  refused_ms: number;
}

/** One failure, as it is recorded. */
export interface Failure {
  during: FaultMoment;
  cause: FaultCause;
  reason: string;
}

type FailingRow = Pick<RuntimeTriggerActivationEntity, 'lastError' | 'fault' | 'lastPolledAt' | 'updatedAt'>;
type Outcome = Pick<RuntimeTriggerActivationEntity, 'lastError' | 'fault'>;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** Twice what lies between two tries of the slowest, a set-up the sweep makes again. */
const LONGEST_GAP_MS = HOUR_MS / 2;
/** What an activation holds once something of it worked. */
export const WORKED: Readonly<Outcome> = { lastError: null, fault: null };

/** What a row's error is of; null when it has none, or one an earlier release wrote. */
export function faultOf(row: Pick<FailingRow, 'lastError' | 'fault'>): ActivationFault | null {
  return row.fault && row.fault.reason === row.lastError ? row.fault : null;
}

/** What an activation holds once it failed at `at`: the error, and what it is of, since when. */
export function failedAt(row: FailingRow, failure: Failure, at: Date = now()): Outcome {
  const { during, cause, reason } = failure;
  const known = faultOf(row);
  const before = known && startsNothing(known) && startsNothing(failure) ? known : null;
  const lastTry = before ? new Date(before.tried_at) : during === 'check' ? row.lastPolledAt : null;
  const gap = lastTry ? Math.min(Math.max(at.getTime() - lastTry.getTime(), 0), LONGEST_GAP_MS) : 0;
  const fault: ActivationFault = {
    reason,
    during,
    cause,
    ...(before
      ? { since: before.since, ...(before.at_least && { at_least: true }) }
      : beganAt(row, during, reason, at)),
    tried_at: at.toISOString(),
    failing_ms: (before?.failing_ms ?? 0) + gap,
    refused_ms: mayPass(cause) || !before || mayPass(before.cause) ? 0 : before.refused_ms + gap,
  };
  return { lastError: reason, fault };
}

/** Whether the trigger starts no run while it holds: not so of a failed event, which says nothing of the next one, nor of a failed delete. */
export function startsNothing({ during, cause }: Pick<Failure, 'during' | 'cause'>): boolean {
  if (cause === 'no_room' || cause === 'unassigned' || during === 'delete') return false;
  return during !== 'event' || cause === 'version';
}

/** Whether it has gone on long enough to be told about: an hour, or a day of tries when it may pass by itself. What is refused, held or can't run stays so with no try; of the rest only the time in which it was tried counts. */
export function hasLasted(fault: ActivationFault, at: Date = now()): boolean {
  if (!startsNothing(fault)) return false;
  if (fault.during === 'check' || fault.during === 'set_up')
    return fault.refused_ms >= HOUR_MS || fault.failing_ms >= DAY_MS;
  return at.getTime() - Date.parse(fault.since) >= HOUR_MS;
}

function mayPass(cause: FaultCause): boolean {
  return cause === 'passing' || cause === 'no_room';
}

// An error an earlier release wrote names no time: it is known only to have been there at the last check, or once its row was last set up.
function beganAt(
  row: FailingRow,
  during: FaultMoment,
  reason: string,
  at: Date,
): Pick<ActivationFault, 'since' | 'at_least'> {
  const { lastError } = row;
  const earlier = lastError !== null && faultOf(row) === null;
  if (earlier && during === 'check' && !recordedWorkspaceRunLimit(lastError))
    return { since: (row.lastPolledAt ?? at).toISOString(), at_least: true };
  if (earlier && lastError === reason)
    return { since: (during === 'slot' ? row.updatedAt : at).toISOString(), at_least: true };
  return { since: at.toISOString() };
}
