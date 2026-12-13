/** Every code the password door's sign-up and sign-in answer with; the client explains each one (`lib/authErrors.ts`). */
export const AUTH_ERROR_CODES = [
  'local_auth_disabled',
  'signup_closed',
  'email_invalid',
  'password_too_short',
  'email_taken',
  'invalid_credentials',
  'code_invalid',
  'code_expired',
  'resend_too_soon',
  'too_many_codes',
] as const;
