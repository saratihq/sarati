-- 058 — a sign-in flow belongs to the provider that began it (constitution row 32): `oidc_login_states.provider` names it, and an answer
-- is taken only on that provider's own callback. Rows from before name the `oidc` door, the only one there was. Disconnecting a provider
-- ends the sessions it opened (row 30), so `auth_sessions.revoked_reason` gains `provider_disconnected`. A spent flow is kept
-- (`spent_at`) with the session it opened (`opened_session_id`), so the tab that began it can end a session its answer never reached.
-- The columns and the check are added, and the reason check widened, only while missing, so a re-run reads the catalog and changes nothing.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'oidc_login_states' AND column_name = 'provider') THEN
    ALTER TABLE public.oidc_login_states ADD COLUMN provider character varying(16) DEFAULT 'oidc' NOT NULL;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'oidc_login_states' AND column_name = 'spent_at') THEN
    ALTER TABLE public.oidc_login_states ADD COLUMN spent_at timestamp with time zone;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'oidc_login_states' AND column_name = 'opened_session_id') THEN
    ALTER TABLE public.oidc_login_states ADD COLUMN opened_session_id uuid;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'oidc_login_states_provider_check') THEN
    ALTER TABLE public.oidc_login_states
      ADD CONSTRAINT oidc_login_states_provider_check CHECK (provider IN ('oidc', 'google', 'github'));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'auth_sessions_revoked_reason_check'
                    AND pg_get_constraintdef(oid) LIKE '%provider_disconnected%'
                    AND pg_get_constraintdef(oid) LIKE '%password_reset%') THEN
    ALTER TABLE public.auth_sessions DROP CONSTRAINT IF EXISTS auth_sessions_revoked_reason_check;
    ALTER TABLE public.auth_sessions
      ADD CONSTRAINT auth_sessions_revoked_reason_check CHECK (revoked_reason IN ('signed_out', 'revoked', 'others_revoked', 'password_changed', 'password_reset', 'refresh_reuse', 'operator', 'provider_disconnected'));
  END IF;
END $$;
