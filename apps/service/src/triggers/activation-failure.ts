import { ActionError } from '@sarati/actions-sdk';

import { DomainError } from '../common/domain-error';
import { errorMessage } from '../common/error-message';
import { ComposioRequestError } from '../connections/composio.provider';
import { recordedWorkspaceRunLimit } from '../entitlements/run-limits';
import { ConnectionGoneError } from '../providers/sdk-trigger-auth';
import { WebhookAccountGoneError, WebhookCredentialError } from '../providers/sdk-webhook.provider';
import { activationError } from './activation-error';
import type { Failure, FaultCause, FaultMoment } from './activation-fault';

const PASSING_STATUSES: ReadonlySet<number> = new Set([408, 425, 429]);
/** A 403 can be one too, as GitHub's is. */
const RATE_LIMITED = /rate.?limit/i;

/** A live version that doesn't compile, so no run of it can start. */
export class VersionCannotRun extends Error {
  constructor(cause: unknown) {
    super(errorMessage(cause), { cause });
  }
}

/** A thrown error as the failure of what was under way. */
export function failureOf(err: unknown, during: FaultMoment): Failure {
  return { during, cause: causeOf(err), reason: activationError(err) };
}

function causeOf(err: unknown): FaultCause {
  if (err instanceof VersionCannotRun) return 'version';
  if (recordedWorkspaceRunLimit(activationError(err))) return 'no_room';
  return saysNo(err) ? 'refused' : 'passing';
}

// Whether a try made again would be answered the same; what isn't known to be is left to a day of tries.
function saysNo(err: unknown): boolean {
  if (RATE_LIMITED.test(errorMessage(err))) return false;
  if (err instanceof ConnectionGoneError || err instanceof WebhookAccountGoneError) return true;
  if (err instanceof WebhookCredentialError) return true;
  if (err instanceof ActionError) return !err.retryable && err.code !== 'unknown';
  if (!(err instanceof DomainError)) return false;
  const status = err instanceof ComposioRequestError ? err.upstreamStatus : err.status;
  return status < 500 && !PASSING_STATUSES.has(status);
}
