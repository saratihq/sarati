import { callFailure, providerFailureMessage } from './provider-failure';

const MODEL = 'claude-opus-4-8';
const GENERIC = providerFailureMessage(null, MODEL);

describe('providerFailureMessage', () => {
  it.each([
    ['authentication_failed', /rejected the API key.*under Provider keys in Settings/],
    ['billing_error', /out of credit.*under Provider keys in Settings/],
    ['rate_limit', /rate-limiting.*Wait a minute/],
    ['overloaded', /overloaded.*Wait a minute/],
    ['server_error', /server error.*Wait a minute/],
    ['model_not_found', /\(claude-opus-4-8\).*COMPOSER_MODEL/],
  ] as const)('%s says what happened and what to do about it', (error, expected) => {
    const message = providerFailureMessage(error, MODEL);
    expect(message).toMatch(expected);
    expect(message).not.toBe(GENERIC);
  });

  it.each(['unknown', 'invalid_request', 'max_output_tokens', 'oauth_org_not_allowed'] as const)(
    '%s has no remedy of its own, so it keeps the generic sentence',
    (error) => {
      expect(providerFailureMessage(error, MODEL)).toBe(GENERIC);
    },
  );

  it('never asks for a retry when retrying cannot help', () => {
    for (const error of ['authentication_failed', 'billing_error', 'model_not_found'] as const) {
      expect(providerFailureMessage(error, MODEL)).not.toMatch(/try again|send the message again/i);
    }
  });
});

describe('callFailure', () => {
  it.each([
    ['refusal', undefined, 'refusal'],
    ['max_tokens', undefined, 'max_output_tokens'],
    ['end_turn', undefined, null],
    [null, 401, 'authentication_failed'],
    [null, 429, 'rate_limit'],
    [null, 529, 'overloaded'],
    [null, 503, 'server_error'],
    [null, 400, null],
    [null, undefined, null],
  ] as const)('calls one that stopped with %s and status %s %s', (stop, status, failure) => {
    expect(callFailure(stop, status)).toBe(failure);
  });
});
