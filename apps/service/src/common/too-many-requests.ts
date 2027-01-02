import { DomainError } from './domain-error';

/** The one refusal every rate limit answers with; `together` when a person's agents and keys reached their shared total. */
export function tooManyRequests(waitSeconds: number, together = false): DomainError {
  const seconds = Math.max(1, waitSeconds);
  const what = together ? 'Too many requests from your assistants and keys together.' : 'Too many requests.';
  const wait = `Try again in ${seconds} ${seconds === 1 ? 'second' : 'seconds'}.`;
  return new DomainError(`${what} ${wait}`, 429, { retry_after_s: seconds });
}
