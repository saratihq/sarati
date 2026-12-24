import { ActionError } from '@sarati/actions-sdk';

import { errorMessage } from '../common/error-message';
import { cutText, whole } from '../common/whole-json';

const MAX_LENGTH = 1000;
/** `String(err)` on a thrown Error glues its class name on: "TypeError: Invalid URL". */
const ERROR_CLASS_PREFIX = /^[A-Z]\w*Error:\s*/;

/** A thrown failure as an activation's `last_error`: product copy, never a JS error class; a trigger its slot holds back carries the slot rule's message instead. */
export function activationError(err: unknown): string {
  const unreachable = unreachableTarget(err);
  const message = unreachable
    ? `Couldn't reach ${unreachable.origin} (${unreachable.reason}) — check the address, and any egress proxy in between.`
    : errorMessage(err).trim().replace(ERROR_CLASS_PREFIX, '');
  return storedReason(message);
}

/** A reason at the length a `last_error` keeps, and as text its column takes; one that quotes a step's name can be of any length. */
export function storedReason(message: string): string {
  return whole(cutText(message, MAX_LENGTH));
}

// The SDK says where it could not get to and why, so the copy does not parse its message.
function unreachableTarget(err: unknown): { origin: string; reason: string } | null {
  if (!(err instanceof ActionError) || err.code !== 'transport_unreachable') return null;
  const detail = err.detail as { origin?: unknown; reason?: unknown } | undefined;
  if (typeof detail?.origin !== 'string' || typeof detail.reason !== 'string') return null;
  return { origin: detail.origin, reason: detail.reason };
}
