import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { AUTH_ERROR_CODES } from './auth-error-codes';

const DOOR = [
  'auth/local/local-auth.service.ts',
  'auth/local/admission.service.ts',
  'auth/local/new-password.ts',
  'auth/local/passwords.service.ts',
  'auth/local/reset-codes.ts',
  'auth/email-challenges.ts',
  'mail/mail-pause.ts',
  'mail/recipient.ts',
  'auth/bot-check.ts',
  'orgs/invite-mail-budget.ts',
  'auth/two-step/two-step-errors.ts',
  'auth/two-step/two-step.service.ts',
  'auth/sign-in/second-factor-sign-in.service.ts',
  'auth/sessions/sessions.controller.ts',
  'auth/sessions/session-principal.ts',
  'auth/reverification.ts',
];

function codesIn(file: string): string[] {
  const text = readFileSync(join(__dirname, '..', '..', file), 'utf8');
  return [...text.matchAll(/\bcode: '([a-z_]+)'/g)].map(([, code]) => code!);
}

/** The client explains every code in the list, so a code the door throws outside it would reach a person unexplained. */
describe('AUTH_ERROR_CODES', () => {
  it('lists exactly the codes the password door, two-step verification and confirming it is you, the shared admission rule, the bot check, the open-instance invite cap and a paused mail throw', () => {
    const thrown = new Set(DOOR.flatMap(codesIn));
    expect([...thrown].sort()).toEqual([...AUTH_ERROR_CODES].sort());
  });
});
