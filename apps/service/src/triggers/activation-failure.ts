import { ActionError } from '@sarati/actions-sdk';

import { DomainError } from '../common/domain-error';
import { errorMessage } from '../common/error-message';
import { appName } from '../connections/app-name';
import { ComposioRequestError } from '../connections/composio.provider';
import type { ConnectionsService } from '../connections/connections.service';
import { accountProblemText } from '../connections/environment-account-texts';
import { credentialRefusal } from '../connections/refused-key';
import type { RuntimeTriggerActivationEntity } from '../database/entities/runtime-trigger-activation.entity';
import { recordedWorkspaceRunLimit } from '../entitlements/run-limits';
import { ConnectionGoneError } from '../providers/sdk-trigger-auth';
import { WebhookAccountGoneError, WebhookCredentialError } from '../providers/sdk-webhook.provider';
import { activationError, storedReason } from './activation-error';
import type { Failure, FaultCause, FaultMoment } from './activation-fault';

const PASSING_STATUSES: ReadonlySet<number> = new Set([408, 425, 429]);
/** A 403 can be one too, as GitHub's is. */
const RATE_LIMITED = /rate.?limit/i;

/** A live version of which no run can start: it doesn't compile, or its trigger never fires here. */
export class VersionCannotRun extends Error {
  constructor(cause: unknown) {
    super(errorMessage(cause), { cause });
  }
}

/** A thrown error as the failure of what was under way. */
export function failureOf(err: unknown, during: FaultMoment): Failure {
  return { during, cause: causeOf(err), reason: activationError(err) };
}

const STOPPED_BY_KEY = {
  check: 'this trigger starts no runs',
  set_up: "this trigger can't be set up",
};

/** The failure of a trigger whose app refused the pasted key it listens with, marked for the key's owner; null for any other. */
export async function refusedKeyFailure(
  err: unknown,
  during: keyof typeof STOPPED_BY_KEY,
  { connectionId, environmentId }: Pick<RuntimeTriggerActivationEntity, 'connectionId' | 'environmentId'>,
  connections: Pick<ConnectionsService, 'markRefused' | 'environmentPlaceOf'>,
): Promise<Failure | null> {
  const answer = credentialRefusal(err);
  if (answer === null || !connectionId) return null;
  const marked = await connections.markRefused(connectionId, answer);
  const place = marked && (await connections.environmentPlaceOf(environmentId));
  if (!marked || !place) return null;
  const { provider, ...refusedKey } = marked;
  const problem = { kind: 'key_refused' as const, apps: [appName(provider)], answer };
  return {
    during,
    cause: 'refused',
    reason: storedReason(accountProblemText(place, [problem], STOPPED_BY_KEY[during])),
    refusedKey,
  };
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
