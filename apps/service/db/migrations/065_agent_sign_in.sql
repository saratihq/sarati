-- 065 — agent sign-in: an MCP client connects through Sarati's own OAuth authorization server for its `/mcp`, with one
-- browser approval and no key to copy. `agent_oauth_clients` holds each client a Dynamic Client Registration made, and
-- when a person last approved it (a client named by its metadata document's URL needs no row); `agent_oauth_requests`
-- each authorization request waiting on a person's answer; `agent_grants` each approval — the agent a person connected,
-- in their personal workspace as a key is, with the scopes they chose — and `agent_tokens` the access and refresh tokens
-- it holds. Only the SHA-256 of a request's handle, a client secret, a code or a token is kept, but for the pair a
-- refresh token was rotated into, sealed with FERNET_KEY for the minute that token may still ask for it again. A grant
-- names its holder's membership of that workspace, so its deletion, or the account's, deletes the grant and its tokens
-- with it. Every table, column and constraint is made only while missing, so a re-run takes no lock and changes nothing.

CREATE TABLE IF NOT EXISTS public.agent_oauth_clients (
    client_id character varying(64) NOT NULL,
    client_name character varying(120),
    redirect_uris json NOT NULL,
    secret_hash character varying(64),
    granted_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT agent_oauth_clients_pkey PRIMARY KEY (client_id)
);

CREATE TABLE IF NOT EXISTS public.agent_oauth_requests (
    handle_hash character varying(64) NOT NULL,
    client_id character varying(2048) NOT NULL,
    client_name character varying(120),
    redirect_uri character varying(2048) NOT NULL,
    state character varying(2048),
    code_challenge character varying(128) NOT NULL,
    resource character varying(2048) NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT agent_oauth_requests_pkey PRIMARY KEY (handle_hash)
);

CREATE TABLE IF NOT EXISTS public.agent_grants (
    id uuid NOT NULL,
    user_id uuid NOT NULL,
    org_id uuid NOT NULL,
    client_id character varying(2048) NOT NULL,
    client_name character varying(120),
    scopes json NOT NULL,
    resource character varying(2048) NOT NULL,
    redirect_uri character varying(2048) NOT NULL,
    code_challenge character varying(128) NOT NULL,
    code_hash character varying(64) NOT NULL,
    code_expires_at timestamp with time zone NOT NULL,
    code_redeemed_at timestamp with time zone,
    last_used_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT agent_grants_pkey PRIMARY KEY (id),
    CONSTRAINT uq_agent_grants_code_hash UNIQUE (code_hash)
);

CREATE TABLE IF NOT EXISTS public.agent_tokens (
    token_hash character varying(64) NOT NULL,
    grant_id uuid NOT NULL,
    kind character varying(16) NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    used_at timestamp with time zone,
    successor_sealed text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT agent_tokens_pkey PRIMARY KEY (token_hash),
    CONSTRAINT agent_tokens_kind_check CHECK (((kind)::text = ANY ((ARRAY['access'::character varying, 'refresh'::character varying])::text[])))
);

DO $$
BEGIN
  -- A database that ran an earlier 065 has these tables without the columns added since.
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'agent_oauth_clients' AND column_name = 'granted_at') THEN
    ALTER TABLE public.agent_oauth_clients ADD COLUMN IF NOT EXISTS granted_at timestamp with time zone;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'agent_tokens' AND column_name = 'successor_sealed') THEN
    ALTER TABLE public.agent_tokens ADD COLUMN IF NOT EXISTS successor_sealed text;
  END IF;
  IF to_regclass('public.ix_agent_grants_user_id') IS NULL THEN
    CREATE INDEX ix_agent_grants_user_id ON public.agent_grants USING btree (user_id);
  END IF;
  IF to_regclass('public.ix_agent_grants_membership') IS NULL THEN
    CREATE INDEX ix_agent_grants_membership ON public.agent_grants USING btree (org_id, user_id);
  END IF;
  IF to_regclass('public.ix_agent_tokens_grant_id') IS NULL THEN
    CREATE INDEX ix_agent_tokens_grant_id ON public.agent_tokens USING btree (grant_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'agent_grants_membership_fkey') THEN
    ALTER TABLE ONLY public.agent_grants
      ADD CONSTRAINT agent_grants_membership_fkey FOREIGN KEY (org_id, user_id)
      REFERENCES public.org_members(org_id, user_id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'agent_tokens_grant_id_fkey') THEN
    ALTER TABLE ONLY public.agent_tokens
      ADD CONSTRAINT agent_tokens_grant_id_fkey FOREIGN KEY (grant_id) REFERENCES public.agent_grants(id) ON DELETE CASCADE;
  END IF;
END $$;
