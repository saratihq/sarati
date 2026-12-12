-- 054 — every sign-in is a row (constitution row 30): `auth_sessions` holds what a session's tokens name, its rotating refresh secret's
-- digest and when its holder last proved who they are, and `oidc_login_states` may carry a re-verification bound to the session that
-- started it. The table and its indexes are created only while missing; the column and the widened purpose check are added only while
-- missing or different, so a re-run reads the catalog and changes nothing.

CREATE TABLE IF NOT EXISTS public.auth_sessions (
    id uuid NOT NULL,
    user_id uuid NOT NULL,
    method character varying(16) NOT NULL,
    idp character varying(512),
    refresh_hash character varying(64) NOT NULL,
    previous_refresh_hash character varying(64),
    previous_authenticated_at timestamp with time zone,
    rotated_at timestamp with time zone,
    authenticated_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    last_seen_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    revoked_at timestamp with time zone,
    revoked_reason character varying(24),
    user_agent character varying(256),
    ip inet,
    CONSTRAINT auth_sessions_pkey PRIMARY KEY (id),
    CONSTRAINT auth_sessions_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE,
    CONSTRAINT auth_sessions_method_check CHECK (method IN ('password', 'oidc')),
    CONSTRAINT auth_sessions_idp_check CHECK ((method = 'oidc') = (idp IS NOT NULL)),
    CONSTRAINT auth_sessions_revoked_reason_check CHECK (revoked_reason IN ('signed_out', 'revoked', 'others_revoked', 'password_changed', 'password_reset', 'refresh_reuse', 'operator')),
    CONSTRAINT auth_sessions_revoked_check CHECK ((revoked_at IS NULL) = (revoked_reason IS NULL)),
    CONSTRAINT auth_sessions_previous_check CHECK ((previous_refresh_hash IS NULL) = (previous_authenticated_at IS NULL))
);

CREATE INDEX IF NOT EXISTS ix_auth_sessions_user_live ON public.auth_sessions USING btree (user_id) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS ix_auth_sessions_expires_at ON public.auth_sessions USING btree (expires_at);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'oidc_login_states' AND column_name = 'session_id') THEN
    ALTER TABLE public.oidc_login_states ADD COLUMN session_id uuid;
    ALTER TABLE public.oidc_login_states
      ADD CONSTRAINT oidc_login_states_session_id_fkey FOREIGN KEY (session_id) REFERENCES public.auth_sessions(id) ON DELETE CASCADE;
    ALTER TABLE public.oidc_login_states
      ADD CONSTRAINT oidc_login_states_session_check CHECK ((purpose = 'reverify') = (session_id IS NOT NULL));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'oidc_login_states_purpose_check'
                    AND pg_get_constraintdef(oid) LIKE '%reverify%') THEN
    ALTER TABLE public.oidc_login_states DROP CONSTRAINT IF EXISTS oidc_login_states_purpose_check;
    ALTER TABLE public.oidc_login_states
      ADD CONSTRAINT oidc_login_states_purpose_check CHECK (purpose IN ('sign_in', 'link', 'reverify'));
  END IF;
END $$;
