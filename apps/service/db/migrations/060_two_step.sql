-- 060 — two-step verification (constitution row 33): `user_totp` holds an account's authenticator secret, Fernet-encrypted, confirmed
-- by its first code, and the last time step a code proved, so no step proves twice; `user_backup_codes` holds the digests of its backup
-- codes, which go with its authenticator. A session row now says whether it is `active` or a sign-in still waiting for its second factor,
-- with that step's digest, its judged attempts and what a provider sign-in carries to it. Rows before this are this build's sessions, so
-- they stay active; the default then becomes `earlier_release`, which this build never accepts, so a row an earlier release opens later
-- is refused once this one runs again. Tables, columns and checks are created only while missing, so a re-run changes nothing. An answer
-- that shows a secret once, kept for an Idempotency-Key by an earlier release, becomes the refusal its replay gets, on every run, under
-- any spelling Express routes to it — any ASCII case, one trailing slash — matched as COLLATE "C", which lowers ASCII alone in any locale.

CREATE TABLE IF NOT EXISTS public.user_totp (
    user_id uuid NOT NULL,
    secret_enc text NOT NULL,
    confirmed_at timestamp with time zone,
    last_step bigint DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT user_totp_pkey PRIMARY KEY (user_id),
    CONSTRAINT user_totp_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE,
    CONSTRAINT user_totp_last_step_check CHECK (last_step >= 0)
);

CREATE TABLE IF NOT EXISTS public.user_backup_codes (
    id uuid NOT NULL,
    user_id uuid NOT NULL,
    code_hash character varying(64) NOT NULL,
    used_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT user_backup_codes_pkey PRIMARY KEY (id),
    CONSTRAINT user_backup_codes_user_code_key UNIQUE (user_id, code_hash),
    CONSTRAINT user_backup_codes_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.user_totp(user_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS ix_user_backup_codes_unused ON public.user_backup_codes USING btree (user_id) WHERE used_at IS NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'auth_sessions' AND column_name = 'state') THEN
    ALTER TABLE public.auth_sessions ADD COLUMN state character varying(24) DEFAULT 'active' NOT NULL;
    ALTER TABLE public.auth_sessions ALTER COLUMN state SET DEFAULT 'earlier_release';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'auth_sessions' AND column_name = 'second_factor_hash') THEN
    ALTER TABLE public.auth_sessions
      ADD COLUMN second_factor_hash character varying(64),
      ADD COLUMN second_factor_attempts smallint DEFAULT 0 NOT NULL,
      ADD COLUMN pending_invite character varying(80),
      ADD COLUMN pending_address character varying(320);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'auth_sessions_state_check') THEN
    ALTER TABLE public.auth_sessions
      ADD CONSTRAINT auth_sessions_state_check CHECK (state IN ('active', 'pending_second_factor', 'earlier_release'));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'auth_sessions_second_factor_check') THEN
    ALTER TABLE public.auth_sessions
      ADD CONSTRAINT auth_sessions_second_factor_check CHECK ((state = 'pending_second_factor') = (second_factor_hash IS NOT NULL));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'auth_sessions_pending_carry_check') THEN
    ALTER TABLE public.auth_sessions
      ADD CONSTRAINT auth_sessions_pending_carry_check CHECK (state = 'pending_second_factor' OR (pending_invite IS NULL AND pending_address IS NULL));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'auth_sessions_second_factor_attempts_check') THEN
    ALTER TABLE public.auth_sessions
      ADD CONSTRAINT auth_sessions_second_factor_attempts_check CHECK (second_factor_attempts >= 0);
  END IF;
END $$;

UPDATE public.idempotency_keys
   SET status_code = 409,
       response_body = '{"detail":"This request already ran, and its answer is shown only once — use a fresh Idempotency-Key to run it again.","code":"answer_shown_once"}'
 WHERE status_code < 400
   AND regexp_replace(lower(path COLLATE "C"), '/$', '') IN (
         '/api/api-keys', '/api/auth/session/reverify', '/api/auth/google/reverify/complete', '/api/auth/github/reverify/complete',
         '/api/auth/oidc/reverify/complete', '/api/account/two-step/totp', '/api/account/two-step/totp/confirm',
         '/api/account/two-step/backup-codes', '/api/account/password', '/api/account/sessions/revoke-others',
         '/api/auth/google/link', '/api/auth/github/link', '/api/auth/oidc/link');
