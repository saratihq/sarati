import { DomainError } from '../../common/domain-error';
import type { BreachedPasswords } from './breached-passwords';
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from './password';

/** Refuse a password about to be set — at sign-up, a reset, a change and the operator's CLI — that is too short (`password_too_short`), too long (`password_too_long`) or on the breached list (`password_breached`), before anything is spent on it. */
export function assertNewPassword(password: string, breached: BreachedPasswords): void {
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new DomainError(
      `Use at least ${MIN_PASSWORD_LENGTH} characters — length matters more than symbols.`,
      400,
      { code: 'password_too_short' },
    );
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    throw new DomainError(`Use at most ${MAX_PASSWORD_LENGTH} characters.`, 400, {
      code: 'password_too_long',
    });
  }
  if (breached.includes(password)) {
    throw new DomainError(
      'That password appears in known data breaches, so it would be among the first guessed. Choose another.',
      400,
      { code: 'password_breached' },
    );
  }
}
