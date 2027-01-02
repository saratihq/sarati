import type { SkippedRequest } from './dry-run-http-client';

/** Why a dry run did not carry a step out. */
export type WithheldReason = 'write' | 'managed_step' | 'account' | 'delay' | 'wait';

/** What a dry run records in place of the output of a step it did not carry out. */
export interface DryRunMarker {
  dry_run: true;
  withheld: WithheldReason;
  /** The same reason in words, for a reader without the codes. */
  skipped?: string;
  /** The state-changing requests the step would have made, in order. */
  would_call?: Array<{ method: string; url: string }>;
  skipped_delay_ms?: number;
}

/** A step that stopped at a state-changing request. */
export function withheldWrite(requests: readonly SkippedRequest[]): DryRunMarker {
  return {
    dry_run: true,
    withheld: 'write',
    skipped: 'state-changing request (not sent in a dry run)',
    would_call: requests.map(({ method, url }) => ({ method, url })),
  };
}

/** A step on a managed connection: it executes on the broker's side, so there is no request to withhold. */
export function withheldManagedStep(): DryRunMarker {
  return {
    dry_run: true,
    withheld: 'managed_step',
    skipped: 'composio typed execution (not simulated in a dry run)',
  };
}

/** A step that needs an account or a key, in a dry run that may use none; whether there is one is not said. */
export function withheldAccount(): DryRunMarker {
  return {
    dry_run: true,
    withheld: 'account',
    skipped: 'needs an account, which the key or assistant that started this dry run may not use',
  };
}

export function withheldDelay(ms: number): DryRunMarker {
  return { dry_run: true, withheld: 'delay', skipped_delay_ms: ms };
}

export function withheldWait(): DryRunMarker {
  return { dry_run: true, withheld: 'wait', skipped: 'wait-for-event (dry run)' };
}

/** A marker as a run has it stored: one recorded before the reason had a code names it in words alone. */
export type RecordedMarker = Omit<DryRunMarker, 'withheld'> & { withheld?: WithheldReason };

const REASONS: Record<WithheldReason, true> = {
  write: true,
  managed_step: true,
  account: true,
  delay: true,
  wait: true,
};

const isReason = (value: unknown): value is WithheldReason =>
  typeof value === 'string' && Object.hasOwn(REASONS, value);

function requestLine(entry: unknown): Array<{ method: string; url: string }> {
  const { method, url } = (entry ?? {}) as Record<string, unknown>;
  return typeof method === 'string' && typeof url === 'string' ? [{ method, url }] : [];
}

/** The marker a dry run stored as a step's output, its own fields alone; null for what a step it carried out returned. */
export function recordedMarkerOf(output: unknown): RecordedMarker | null {
  if (output === null || typeof output !== 'object') return null;
  const { dry_run, withheld, skipped, would_call, skipped_delay_ms } = output as Record<string, unknown>;
  if (dry_run !== true) return null;
  const inWords =
    withheld === undefined && (typeof skipped === 'string' || typeof skipped_delay_ms === 'number');
  if (!isReason(withheld) && !inWords) return null;
  return {
    dry_run,
    ...(isReason(withheld) ? { withheld } : {}),
    ...(typeof skipped === 'string' ? { skipped } : {}),
    ...(Array.isArray(would_call) ? { would_call: would_call.flatMap(requestLine) } : {}),
    ...(typeof skipped_delay_ms === 'number' ? { skipped_delay_ms } : {}),
  };
}
