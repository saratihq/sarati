import type { SDKAssistantMessageError, SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';

import type { AiFailure } from '../tracing/on/filter';

const GENERIC_ERROR = 'The composer hit a problem — please try again.';

const REPLACE_KEY = 'under Provider keys in Settings — a new key takes effect straight away';
const RETRY = 'Wait a minute, then send the message again.';

/** What the person can do about each way the model provider refuses a turn. */
const ACTIONABLE: Partial<Record<SDKAssistantMessageError, (model: string) => string>> = {
  authentication_failed: () =>
    `Anthropic rejected the API key saved for the composer. Replace it ${REPLACE_KEY}.`,
  billing_error: () =>
    `The Anthropic account behind the composer's API key is out of credit. Add credit to that account, or replace the key ${REPLACE_KEY}.`,
  rate_limit: () => `Anthropic is rate-limiting the composer's API key. ${RETRY}`,
  overloaded: () => `Anthropic is overloaded right now. ${RETRY}`,
  server_error: () => `Anthropic returned a server error. ${RETRY}`,
  model_not_found: (model) =>
    `The composer's model (${model}) is not available to the saved Anthropic API key. Set COMPOSER_MODEL to a model the key can use, or replace the key ${REPLACE_KEY}.`,
};

/** The sentence shown for a turn the provider refused; the generic one when the reason has no remedy of its own. */
export function providerFailureMessage(error: SDKAssistantMessageError | null, model: string): string {
  return (error && ACTIONABLE[error]?.(model)) ?? GENERIC_ERROR;
}

const BY_STOP_REASON: Record<string, AiFailure> = {
  refusal: 'refusal',
  max_tokens: 'max_output_tokens',
  model_context_window_exceeded: 'prompt_too_long',
};
const BY_STATUS: Record<number, AiFailure> = {
  401: 'authentication_failed',
  402: 'billing_error',
  403: 'authentication_failed',
  404: 'model_not_found',
  413: 'prompt_too_long',
  429: 'rate_limit',
  529: 'overloaded',
};
const BY_SDK_ERROR: Partial<Record<SDKAssistantMessageError, AiFailure>> = {
  authentication_failed: 'authentication_failed',
  billing_error: 'billing_error',
  rate_limit: 'rate_limit',
  overloaded: 'overloaded',
  server_error: 'server_error',
  model_not_found: 'model_not_found',
  max_output_tokens: 'max_output_tokens',
};

/** Why one call to the model failed, by how its answer stopped or the status it was refused with; null when neither says it did. */
export function callFailure(stopReason: string | null, status?: number | null): AiFailure | null {
  const failure = BY_STOP_REASON[stopReason ?? ''] ?? BY_STATUS[status ?? 0];
  if (failure) return failure;
  return (status ?? 0) >= 500 ? 'server_error' : null;
}

/** Why the composer's answer failed, null when it did not. The Agent SDK calls an overloaded provider a server error and a refusal an invalid request, so its own word goes last. */
export function answerFailure(
  result: SDKResultMessage,
  error: SDKAssistantMessageError | null,
): AiFailure | null {
  if (result.subtype !== 'success') return 'error';
  if (!result.is_error) return null;
  if (result.terminal_reason === 'prompt_too_long') return 'prompt_too_long';
  return (
    callFailure(result.stop_reason, result.api_error_status) ?? (error && BY_SDK_ERROR[error]) ?? 'error'
  );
}
