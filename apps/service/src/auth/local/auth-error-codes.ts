/** Every code the password door's sign-up, sign-in, reset and change answer with; the client explains each one (`lib/authErrors.ts`). */
export const AUTH_ERROR_CODES = [
  'local_auth_disabled',
  'signup_closed',
  'email_invalid',
  'password_too_short',
  'password_too_long',
  'password_breached',
  'email_taken',
  'invalid_credentials',
  'code_invalid',
  'code_expired',
  'resend_too_soon',
  'too_many_codes',
  'password_reset_unavailable',
  'current_password_required',
  'current_password_invalid',
  'password_follows_provider',
] as const;
