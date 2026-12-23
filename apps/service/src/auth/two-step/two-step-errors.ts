import { DomainError } from '../../common/domain-error';
import type { SecondFactorTurn } from '../local/sign-in-failures';
import { confirmPaused } from '../reverification';
import type { Proof } from './second-factors';

/** 400 for a second-factor step that is unknown, ended, lapsed or out of codes — one answer for each — so its sign-in starts again. */
export function secondFactorExpired(): DomainError {
  return new DomainError('This sign-in has expired — sign in again.', 400, { code: 'second_factor_expired' });
}

/** 400 for a wrong code, with how many more may be tried, if that is known. */
export function codeWrong(attemptsLeft: number | null): DomainError {
  return new DomainError("That code isn't right.", 400, {
    code: 'code_invalid',
    ...(attemptsLeft === null ? {} : { attempts_left: attemptsLeft }),
  });
}

/** 429 while too many wrong codes at sign-in have paused the account's second factor, and when to try again. */
export function twoStepPaused(retryAfterS: number): DomainError {
  return new DomainError('Too many wrong codes — two-step verification is paused for now.', 429, {
    code: 'two_step_paused',
    retry_after_s: retryAfterS,
  });
}

/** 409 when the account's authenticator secret cannot be read with this instance's FERNET_KEY. */
export function authenticatorUnreadable(): DomainError {
  return new DomainError(
    "This account's authenticator can't be read on this instance — use a backup code, or ask an owner of this Sarati to reset two-step verification.",
    409,
    { code: 'authenticator_unreadable' },
  );
}

/** 409 for turning two-step on when it already is. */
export function twoStepAlreadyOn(): DomainError {
  return new DomainError('Two-step verification is already on for this account.', 409, {
    code: 'two_step_already_on',
  });
}

/** 409 for an act that needs two-step on, or a set-up begun, when it is not. */
export function twoStepOff(): DomainError {
  return new DomainError('Two-step verification is off for this account.', 409, { code: 'two_step_off' });
}

/** 503 when this instance has no FERNET_KEY to keep an authenticator secret with. */
export function twoStepUnavailable(): DomainError {
  return new DomainError("Two-step verification isn't available on this instance.", 503, {
    code: 'two_step_unavailable',
  });
}

/** 409 for confirming it's you by a password or a provider once the account has two-step on. */
export function reverifyWithSecondFactor(): DomainError {
  return new DomainError(
    'This account has two-step verification on — confirm it is you with a code from your authenticator app or a backup code.',
    409,
    { code: 'reverify_with_second_factor' },
  );
}

/** 400 for a confirmation that gives other than exactly one way of proving it's you. */
export function reverifyOneMethod(): DomainError {
  return new DomainError("Confirm it's you one way at a time.", 400, { code: 'reverify_one_method' });
}

/** The refusal for a second factor that did not prove the account `turn` counted it against, `codesLeft` more of its codes allowed: a wrong code that paused the account's second factor, or its session's confirming, answers that it is paused. */
export function refusedProof(
  proof: Exclude<Proof, 'proven'>,
  turn: SecondFactorTurn,
  codesLeft = turn.codesLeft,
): DomainError {
  if (proof === 'off') return twoStepOff();
  if (proof === 'unreadable') return authenticatorUnreadable();
  if (turn.pausesForS !== null) {
    return turn.session ? confirmPaused(turn.pausesForS, null) : twoStepPaused(turn.pausesForS);
  }
  return codeWrong(codesLeft);
}
