import { ActionError } from '@sarati/actions-sdk';

import { DomainError } from './domain-error';
import { isRecord } from './json-util';

const MAX_CAUSE_DEPTH = 8;

/** What the refusal with this `code` carries, whichever rail it crossed and whatever wraps it; null for any other failure. */
export function refusalDetails(err: unknown, code: string): Record<string, unknown> | null {
  for (let at = err, depth = 0; at instanceof Error && depth < MAX_CAUSE_DEPTH; at = at.cause, depth++) {
    const details =
      at instanceof DomainError ? at.details : at instanceof ActionError ? at.detail : undefined;
    if (isRecord(details) && details.code === code) return details;
  }
  return null;
}
