--
-- PostgreSQL database dump
--

\restrict JhBUP2BYpXkELMHggQFED1Fg0TcwlHaJYTzEdDpncgnkx434dPhhffusTa5HYm5

-- Dumped from database version 16.14
-- Dumped by pg_dump version 16.14

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: approvaldecision; Type: TYPE; Schema: public; Owner: orchestr
--

CREATE TYPE public.approvaldecision AS ENUM (
    'approved',
    'rejected',
    'commented'
);



--
-- Name: reviewstatus; Type: TYPE; Schema: public; Owner: orchestr
--

CREATE TYPE public.reviewstatus AS ENUM (
    'open',
    'approved',
    'rejected',
    'merged',
    'closed'
);



--
-- Name: canonical_email(text); Type: FUNCTION; Schema: public; Owner: orchestr
--

CREATE FUNCTION public.canonical_email(address text) RETURNS text
    LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
    AS $$
SELECT CASE WHEN parts.domain IS NULL THEN lower(address)
            WHEN parts.domain IN ('gmail.com', 'googlemail.com') THEN replace(parts.local, '.', '') || '@gmail.com'
            ELSE parts.local || '@' || parts.domain END
  FROM (SELECT regexp_replace(lower(substring(address FROM '^(.*)@')), '^([^+]+)\+.*$', '\1') AS local,
               lower(substring(address FROM '@([^@]*)$')) AS domain) AS parts
$$;


--
-- Name: check_personal_owner(); Type: FUNCTION; Schema: public; Owner: orchestr
--

CREATE FUNCTION public.check_personal_owner() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.organizations o
              WHERE o.id = NEW.id AND o.is_personal <> (o.personal_owner_id IS NOT NULL)) THEN
    RAISE EXCEPTION 'organization % violates organizations_personal_owner_check: an organization names an owner exactly when it is personal', NEW.id
      USING ERRCODE = 'check_violation', TABLE = 'organizations', CONSTRAINT = 'organizations_personal_owner_check';
  END IF;
  RETURN NULL;
END
$$;


--
-- Name: claim_personal_org(); Type: FUNCTION; Schema: public; Owner: orchestr
--

CREATE FUNCTION public.claim_personal_org() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  UPDATE public.organizations SET personal_owner_id = NEW.user_id
   WHERE id = NEW.org_id AND is_personal AND personal_owner_id IS NULL;
  NEW.is_personal := FOUND;
  RETURN NEW;
END
$$;


SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: api_keys; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.api_keys (
    id uuid NOT NULL,
    user_id uuid NOT NULL,
    org_id uuid NOT NULL,
    name character varying(120) NOT NULL,
    key_hash character varying(128) NOT NULL,
    prefix character varying(12) NOT NULL,
    scopes json,
    last_used_at timestamp with time zone,
    expires_at timestamp with time zone,
    revoked_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now(),
    idempotency_key_hash character varying(64)
);



--
-- Name: composer_thread_events; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.composer_thread_events (
    thread_id uuid NOT NULL,
    seq integer NOT NULL,
    event jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);



--
-- Name: composer_threads; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.composer_threads (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_key text NOT NULL,
    workflow_id uuid,
    sdk_session_id text,
    last_seq integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    draft_id uuid
);



--
-- Name: composio_auth_configs; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.composio_auth_configs (
    toolkit_slug character varying(120) NOT NULL,
    auth_config_id character varying(120) NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    project_key character varying(64) NOT NULL
);



--
-- Name: connections; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.connections (
    id uuid NOT NULL,
    user_id uuid NOT NULL,
    provider character varying(120) NOT NULL,
    display_name character varying(200),
    auth_type character varying(30) NOT NULL,
    credential text NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    status character varying(20) DEFAULT 'active'::character varying NOT NULL,
    org_id uuid,
    environment character varying(100),
    status_reason text,
    last_checked_at timestamp with time zone,
    oauth_client text,
    account jsonb,
    account_checked_at timestamp with time zone,
    key_revision integer DEFAULT 0 NOT NULL,
    account_revision integer DEFAULT 0 NOT NULL
);



--
-- Name: domain_events; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.domain_events (
    id uuid NOT NULL,
    org_id uuid,
    actor_user_id uuid,
    actor_type character varying(20) DEFAULT 'user'::character varying NOT NULL,
    type character varying(100) NOT NULL,
    subject_type character varying(50),
    subject_id character varying(64),
    payload json,
    created_at timestamp with time zone DEFAULT now()
);



--
-- Name: environment_connections; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.environment_connections (
    environment_id uuid NOT NULL,
    app text NOT NULL,
    connection_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);



--
-- Name: environments; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.environments (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    org_id uuid NOT NULL,
    name text NOT NULL,
    is_prod boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);



--
-- Name: idempotency_keys; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.idempotency_keys (
    id uuid NOT NULL,
    user_id uuid NOT NULL,
    idempotency_key character varying(255) NOT NULL,
    method character varying(10) NOT NULL,
    path character varying(500) NOT NULL,
    status_code integer,
    response_body json,
    completed boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    made_by uuid
);



--
-- Name: node_icons; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.node_icons (
    node_type character varying(255) NOT NULL,
    svg text NOT NULL,
    source character varying(50) NOT NULL,
    created_at timestamp with time zone DEFAULT now()
);



--
-- Name: oauth_states; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.oauth_states (
    id uuid NOT NULL,
    state character varying(255) NOT NULL,
    user_id uuid NOT NULL,
    provider character varying(120),
    code_verifier character varying(255),
    oauth_client text,
    created_at timestamp with time zone DEFAULT now(),
    expires_at timestamp with time zone NOT NULL
);



--
-- Name: org_invites; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.org_invites (
    id uuid NOT NULL,
    org_id uuid NOT NULL,
    email character varying(320) NOT NULL,
    role character varying(20) DEFAULT 'member'::character varying NOT NULL,
    token character varying(80) NOT NULL,
    created_by uuid,
    created_at timestamp with time zone DEFAULT now(),
    expires_at timestamp with time zone NOT NULL,
    accepted_by uuid,
    accepted_at timestamp with time zone
);



--
-- Name: org_members; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.org_members (
    id uuid NOT NULL,
    org_id uuid NOT NULL,
    user_id uuid NOT NULL,
    role character varying(20) NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    is_personal boolean DEFAULT false NOT NULL,
    CONSTRAINT org_members_personal_role_check CHECK (((NOT is_personal) OR ((role)::text = 'owner'::text)))
);



--
-- Name: organizations; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.organizations (
    id uuid NOT NULL,
    name character varying(255) NOT NULL,
    is_personal boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    environments_seeded_at timestamp with time zone,
    personal_owner_id uuid,
    agents_paused boolean DEFAULT false NOT NULL,
    CONSTRAINT organizations_agents_paused_check CHECK ((NOT (is_personal AND agents_paused)))
);



--
-- Name: review_approvals; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.review_approvals (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    review_id uuid NOT NULL,
    reviewer_id uuid NOT NULL,
    decision public.approvaldecision NOT NULL,
    comment text,
    created_at timestamp with time zone DEFAULT now(),
    source_version_id uuid,
    nobody_else_could boolean DEFAULT false NOT NULL
);



--
-- Name: review_comments; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.review_comments (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    review_id uuid NOT NULL,
    author_id uuid NOT NULL,
    body text NOT NULL,
    node_id character varying(50),
    created_at timestamp with time zone DEFAULT now(),
    made_by_kind character varying(20),
    made_by_name character varying(120),
    made_by_client_id character varying(2048),
    CONSTRAINT review_comments_made_by_check CHECK ((made_by_kind IS NULL OR made_by_kind IN ('person', 'api_key', 'agent')) AND (COALESCE(made_by_kind, 'person') <> 'person' OR (made_by_name IS NULL AND made_by_client_id IS NULL)))
);



--
-- Name: runtime_activation_store; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.runtime_activation_store (
    activation_id uuid NOT NULL,
    key character varying(300) NOT NULL,
    value json
);



--
-- Name: runtime_blobs; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.runtime_blobs (
    id uuid NOT NULL,
    run_id character varying(200) NOT NULL,
    filename character varying(500) NOT NULL,
    mime_type character varying(255) NOT NULL,
    size_bytes integer NOT NULL,
    data bytea NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);



--
-- Name: runtime_run_steps; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.runtime_run_steps (
    id uuid NOT NULL,
    run_id character varying(200) NOT NULL,
    step_key character varying(300) NOT NULL,
    node_id character varying(200) NOT NULL,
    kind character varying(20) NOT NULL,
    status character varying(20) NOT NULL,
    output json,
    error text,
    started_at timestamp with time zone DEFAULT now() NOT NULL,
    finished_at timestamp with time zone,
    pinned boolean DEFAULT false NOT NULL,
    continued boolean DEFAULT false NOT NULL,
    attempts integer DEFAULT 1 NOT NULL,
    warnings json,
    waiting_topic character varying(200),
    waiting_since timestamp with time zone,
    waiting_timeout_at timestamp with time zone,
    claimed_at timestamp with time zone,
    delivery_topic character varying(500),
    claimed_by uuid,
    claimed_payload json,
    resumed_at timestamp with time zone,
    decided_by uuid,
    decided_at timestamp with time zone,
    begun_in bigint,
    strikes integer DEFAULT 0 NOT NULL,
    given_up boolean DEFAULT false NOT NULL,
    failed_tries integer DEFAULT 0 NOT NULL,
    next_try_at timestamp with time zone,
    handed_on json,
    refused_key jsonb,
    taken_over boolean DEFAULT false NOT NULL
);



--
-- Name: runtime_runs; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.runtime_runs (
    id character varying(200) NOT NULL,
    run_id character varying(120) NOT NULL,
    user_id uuid NOT NULL,
    plan_id character varying(200) NOT NULL,
    plan json,
    status character varying(20) DEFAULT 'running'::character varying NOT NULL,
    outputs json,
    error text,
    started_at timestamp with time zone DEFAULT now() NOT NULL,
    finished_at timestamp with time zone,
    workflow_id uuid,
    source character varying(20),
    waiting_node_id character varying(200),
    waiting_topic character varying(200),
    waiting_since timestamp with time zone,
    waiting_timeout_at timestamp with time zone,
    decided_by uuid,
    decided_at timestamp with time zone,
    environment character varying(100),
    workflow_version_id uuid,
    environment_id uuid,
    review_id uuid,
    dry_run boolean DEFAULT false NOT NULL,
    parent_run_id character varying(200),
    parent_step_key character varying(500),
    org_id uuid,
    limits json,
    steps_used integer DEFAULT 0 NOT NULL,
    active_since timestamp with time zone,
    failure_counted boolean DEFAULT false NOT NULL,
    vars jsonb,
    called_vars jsonb,
    started_by_kind character varying(20),
    started_by_id uuid,
    started_by_name character varying(120),
    answered_by character varying(500),
    again_of character varying(200),
    start_data json,
    CONSTRAINT runtime_runs_started_by_check CHECK ((started_by_kind IS NULL) = (started_by_id IS NULL) AND (started_by_kind IS NULL OR started_by_kind IN ('person', 'api_key', 'agent')))
);



--
-- Name: runtime_trigger_activations; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.runtime_trigger_activations (
    id uuid NOT NULL,
    workflow_id uuid NOT NULL,
    environment_id uuid NOT NULL,
    trigger_node_id character varying(64) NOT NULL,
    kind character varying(40) NOT NULL,
    trigger_type character varying(300) NOT NULL,
    version_id uuid,
    props json,
    composio_trigger_instance_id character varying(64),
    connection_id uuid,
    connection_owner_user_id uuid,
    paused boolean DEFAULT false NOT NULL,
    last_polled_at timestamp with time zone,
    last_error text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    materialized jsonb,
    webhook_url text,
    held boolean DEFAULT false NOT NULL,
    fault jsonb,
    key_revision integer DEFAULT 0 NOT NULL
);



--
-- Name: user_settings; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.user_settings (
    id uuid NOT NULL,
    user_id uuid NOT NULL,
    github_token character varying(500),
    github_repo character varying(255),
    github_sync_enabled boolean DEFAULT false NOT NULL
);



--
-- Name: users; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.users (
    id uuid NOT NULL,
    email character varying(255) NOT NULL,
    hashed_password character varying(255),
    name character varying(255) NOT NULL,
    created_at timestamp with time zone,
    updated_at timestamp with time zone,
    clerk_user_id character varying(64),
    email_verified boolean DEFAULT true NOT NULL,
    deleted_at timestamp with time zone,
    former_emails text[],
    password_checked_at timestamp with time zone,
    email_held_at_mark boolean,
    email_vouched boolean DEFAULT false NOT NULL
);



--
-- Name: composio_webhook_deliveries; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.composio_webhook_deliveries (
    webhook_id text NOT NULL,
    trigger_id text,
    received_at timestamp with time zone DEFAULT now() NOT NULL,
    admitted_at timestamp with time zone DEFAULT now()
);



--
-- Name: webhook_trigger_secrets; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.webhook_trigger_secrets (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workflow_id uuid NOT NULL,
    environment_id uuid,
    node_id text NOT NULL,
    secret text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);



--
-- Name: platform_secrets; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.platform_secrets (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    user_id uuid,
    org_id uuid,
    secret text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT platform_secrets_name_check CHECK ((name = ANY (ARRAY['composio_api_key'::text, 'composio_webhook_secret'::text, 'anthropic_api_key'::text]))),
    CONSTRAINT platform_secrets_one_owner CHECK (((user_id IS NULL) <> (org_id IS NULL)))
);



--
-- Name: workflow_branches; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.workflow_branches (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workflow_id uuid NOT NULL,
    name character varying(100) NOT NULL,
    head_version_id uuid,
    created_by uuid,
    is_default boolean DEFAULT false NOT NULL,
    is_protected boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now()
);



--
-- Name: workflow_env_pointers; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.workflow_env_pointers (
    workflow_id uuid NOT NULL,
    environment character varying(100) NOT NULL,
    version_id uuid NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    environment_id uuid
);



--
-- Name: workflow_reviews; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.workflow_reviews (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workflow_id uuid NOT NULL,
    source_branch_id uuid NOT NULL,
    target_branch_id uuid NOT NULL,
    title character varying(255) NOT NULL,
    description text,
    status public.reviewstatus DEFAULT 'open'::public.reviewstatus NOT NULL,
    author_id uuid NOT NULL,
    merged_version_id uuid,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    last_test json,
    made_by_kind character varying(20),
    made_by_name character varying(120),
    made_by_client_id character varying(2048),
    CONSTRAINT workflow_reviews_made_by_check CHECK ((made_by_kind IS NULL OR made_by_kind IN ('person', 'api_key', 'agent')) AND (COALESCE(made_by_kind, 'person') <> 'person' OR (made_by_name IS NULL AND made_by_client_id IS NULL)))
);



--
-- Name: workflow_version_tags; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.workflow_version_tags (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workflow_id uuid NOT NULL,
    version_id uuid NOT NULL,
    tag character varying(100) NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    branch_id uuid,
    activated boolean DEFAULT true NOT NULL
);



--
-- Name: workflow_versions; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.workflow_versions (
    id uuid NOT NULL,
    workflow_id uuid NOT NULL,
    version_number integer NOT NULL,
    workflow_json json NOT NULL,
    diff text,
    commit_message character varying(500),
    created_at timestamp with time zone DEFAULT now(),
    author character varying(255),
    workflow_ir json,
    ir_diff json,
    branch_id uuid,
    parent_id uuid,
    merge_parent_id uuid,
    author_id uuid,
    made_by_kind character varying(20),
    made_by_name character varying(120),
    made_by_client_id character varying(2048),
    CONSTRAINT workflow_versions_made_by_check CHECK ((made_by_kind IS NULL OR made_by_kind IN ('person', 'api_key', 'agent')) AND (COALESCE(made_by_kind, 'person') <> 'person' OR (made_by_name IS NULL AND made_by_client_id IS NULL)))
);



--
-- Name: workflows; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.workflows (
    id uuid NOT NULL,
    name character varying(255) NOT NULL,
    description text,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    active_version_id uuid,
    user_id uuid,
    default_branch_id uuid,
    source character varying(20) DEFAULT 'generated'::character varying NOT NULL,
    org_id uuid,
    switched_off_at timestamp with time zone,
    template_slug character varying(80)
);



--
-- Name: api_keys api_keys_pkey; Type: CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.api_keys
    ADD CONSTRAINT api_keys_pkey PRIMARY KEY (id);


--
-- Name: composer_thread_events composer_thread_events_pkey; Type: CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.composer_thread_events
    ADD CONSTRAINT composer_thread_events_pkey PRIMARY KEY (thread_id, seq);


--
-- Name: composer_threads composer_threads_pkey; Type: CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.composer_threads
    ADD CONSTRAINT composer_threads_pkey PRIMARY KEY (id);


--
-- Name: composio_auth_configs composio_auth_configs_project_pkey; Type: CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.composio_auth_configs
    ADD CONSTRAINT composio_auth_configs_project_pkey PRIMARY KEY (project_key, toolkit_slug);


--
-- Name: connections connections_pkey; Type: CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.connections
    ADD CONSTRAINT connections_pkey PRIMARY KEY (id);


--
-- Name: domain_events domain_events_pkey; Type: CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.domain_events
    ADD CONSTRAINT domain_events_pkey PRIMARY KEY (id);


--
-- Name: environment_connections environment_connections_pkey; Type: CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.environment_connections
    ADD CONSTRAINT environment_connections_pkey PRIMARY KEY (environment_id, app);


--
-- Name: environments environments_pkey; Type: CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.environments
    ADD CONSTRAINT environments_pkey PRIMARY KEY (id);


--
-- Name: idempotency_keys idempotency_keys_pkey; Type: CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.idempotency_keys
    ADD CONSTRAINT idempotency_keys_pkey PRIMARY KEY (id);


--
-- Name: node_icons node_icons_pkey; Type: CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.node_icons
    ADD CONSTRAINT node_icons_pkey PRIMARY KEY (node_type);


--
-- Name: oauth_states oauth_states_pkey; Type: CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.oauth_states
    ADD CONSTRAINT oauth_states_pkey PRIMARY KEY (id);


--
-- Name: org_invites org_invites_pkey; Type: CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.org_invites
    ADD CONSTRAINT org_invites_pkey PRIMARY KEY (id);


--
-- Name: org_invites org_invites_token_key; Type: CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.org_invites
    ADD CONSTRAINT org_invites_token_key UNIQUE (token);


--
-- Name: org_members org_members_pkey; Type: CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.org_members
    ADD CONSTRAINT org_members_pkey PRIMARY KEY (id);


--
-- Name: organizations organizations_pkey; Type: CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.organizations
    ADD CONSTRAINT organizations_pkey PRIMARY KEY (id);


--
-- Name: organizations organizations_id_is_personal_key; Type: CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.organizations
    ADD CONSTRAINT organizations_id_is_personal_key UNIQUE (id, is_personal);


--
-- Name: organizations organizations_personal_owner_id_key; Type: CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.organizations
    ADD CONSTRAINT organizations_personal_owner_id_key UNIQUE (personal_owner_id);


--
-- Name: review_approvals review_approvals_pkey; Type: CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.review_approvals
    ADD CONSTRAINT review_approvals_pkey PRIMARY KEY (id);


--
-- Name: review_comments review_comments_pkey; Type: CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.review_comments
    ADD CONSTRAINT review_comments_pkey PRIMARY KEY (id);


--
-- Name: runtime_activation_store runtime_activation_store_pkey; Type: CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.runtime_activation_store
    ADD CONSTRAINT runtime_activation_store_pkey PRIMARY KEY (activation_id, key);


--
-- Name: runtime_blobs runtime_blobs_pkey; Type: CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.runtime_blobs
    ADD CONSTRAINT runtime_blobs_pkey PRIMARY KEY (id);


--
-- Name: runtime_run_steps runtime_run_steps_pkey; Type: CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.runtime_run_steps
    ADD CONSTRAINT runtime_run_steps_pkey PRIMARY KEY (id);


--
-- Name: runtime_runs runtime_runs_pkey; Type: CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.runtime_runs
    ADD CONSTRAINT runtime_runs_pkey PRIMARY KEY (id);


--
-- Name: runtime_trigger_activations runtime_trigger_activations_pkey; Type: CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.runtime_trigger_activations
    ADD CONSTRAINT runtime_trigger_activations_pkey PRIMARY KEY (id);


--
-- Name: runtime_trigger_activations uq_activation_wf_env_node; Type: CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.runtime_trigger_activations
    ADD CONSTRAINT uq_activation_wf_env_node UNIQUE (workflow_id, environment_id, trigger_node_id);


--
-- Name: workflow_branches uq_branch_workflow_name; Type: CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.workflow_branches
    ADD CONSTRAINT uq_branch_workflow_name UNIQUE (workflow_id, name);


--
-- Name: idempotency_keys uq_idempotency_user_key; Type: CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.idempotency_keys
    ADD CONSTRAINT uq_idempotency_user_key UNIQUE (user_id, idempotency_key);


--
-- Name: org_members uq_org_member; Type: CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.org_members
    ADD CONSTRAINT uq_org_member UNIQUE (org_id, user_id);


--
-- Name: runtime_run_steps uq_runtime_run_steps_run_step; Type: CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.runtime_run_steps
    ADD CONSTRAINT uq_runtime_run_steps_run_step UNIQUE (run_id, step_key);


--
-- Name: workflow_versions uq_version_branch_number; Type: CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.workflow_versions
    ADD CONSTRAINT uq_version_branch_number UNIQUE (workflow_id, branch_id, version_number);


--
-- Name: user_settings user_settings_pkey; Type: CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.user_settings
    ADD CONSTRAINT user_settings_pkey PRIMARY KEY (id);


--
-- Name: user_settings user_settings_user_id_key; Type: CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.user_settings
    ADD CONSTRAINT user_settings_user_id_key UNIQUE (user_id);


--
-- Name: users users_pkey; Type: CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_pkey PRIMARY KEY (id);


--
-- Name: composio_webhook_deliveries composio_webhook_deliveries_pkey; Type: CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.composio_webhook_deliveries
    ADD CONSTRAINT composio_webhook_deliveries_pkey PRIMARY KEY (webhook_id);


--
-- Name: idx_composio_webhook_deliveries_received_at; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE INDEX idx_composio_webhook_deliveries_received_at ON public.composio_webhook_deliveries USING btree (received_at);


--
-- Name: webhook_trigger_secrets webhook_trigger_secrets_pkey; Type: CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.webhook_trigger_secrets
    ADD CONSTRAINT webhook_trigger_secrets_pkey PRIMARY KEY (id);


--
-- Name: platform_secrets platform_secrets_pkey; Type: CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.platform_secrets
    ADD CONSTRAINT platform_secrets_pkey PRIMARY KEY (id);


--
-- Name: uq_platform_secret_user; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE UNIQUE INDEX uq_platform_secret_user ON public.platform_secrets USING btree (name, user_id) WHERE (user_id IS NOT NULL);


--
-- Name: uq_platform_secret_org; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE UNIQUE INDEX uq_platform_secret_org ON public.platform_secrets USING btree (name, org_id) WHERE (org_id IS NOT NULL);


--
-- Name: platform_secrets platform_secrets_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.platform_secrets
    ADD CONSTRAINT platform_secrets_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;


--
-- Name: platform_secrets platform_secrets_org_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.platform_secrets
    ADD CONSTRAINT platform_secrets_org_id_fkey FOREIGN KEY (org_id) REFERENCES public.organizations(id) ON DELETE CASCADE;


--
-- Name: workflow_branches workflow_branches_pkey; Type: CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.workflow_branches
    ADD CONSTRAINT workflow_branches_pkey PRIMARY KEY (id);


--
-- Name: workflow_env_pointers workflow_env_pointers_pkey; Type: CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.workflow_env_pointers
    ADD CONSTRAINT workflow_env_pointers_pkey PRIMARY KEY (workflow_id, environment);


--
-- Name: workflow_reviews workflow_reviews_pkey; Type: CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.workflow_reviews
    ADD CONSTRAINT workflow_reviews_pkey PRIMARY KEY (id);


--
-- Name: workflow_version_tags workflow_version_tags_pkey; Type: CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.workflow_version_tags
    ADD CONSTRAINT workflow_version_tags_pkey PRIMARY KEY (id);


--
-- Name: workflow_versions workflow_versions_pkey; Type: CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.workflow_versions
    ADD CONSTRAINT workflow_versions_pkey PRIMARY KEY (id);


--
-- Name: workflows workflows_pkey; Type: CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.workflows
    ADD CONSTRAINT workflows_pkey PRIMARY KEY (id);


--
-- Name: ix_activation_composio_instance; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE INDEX ix_activation_composio_instance ON public.runtime_trigger_activations USING btree (composio_trigger_instance_id);


--
-- Name: ix_activation_kind; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE INDEX ix_activation_kind ON public.runtime_trigger_activations USING btree (kind);


--
-- Name: ix_activation_workflow; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE INDEX ix_activation_workflow ON public.runtime_trigger_activations USING btree (workflow_id);


--
-- Name: ix_api_keys_prefix; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE INDEX ix_api_keys_prefix ON public.api_keys USING btree (prefix);


--
-- Name: ix_api_keys_membership; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE INDEX ix_api_keys_membership ON public.api_keys USING btree (org_id, user_id);


--
-- Name: ix_api_keys_user_id; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE INDEX ix_api_keys_user_id ON public.api_keys USING btree (user_id);


--
-- Name: ix_domain_events_created_at; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE INDEX ix_domain_events_created_at ON public.domain_events USING btree (created_at);


--
-- Name: ix_domain_events_org_created; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE INDEX ix_domain_events_org_created ON public.domain_events USING btree (org_id, created_at);


--
-- Name: ix_domain_events_switched_off; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE INDEX ix_domain_events_switched_off ON public.domain_events USING btree (subject_id, created_at DESC) WHERE ((type)::text = 'workflow.switched_off'::text);


--
-- Name: ix_domain_events_type; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE INDEX ix_domain_events_type ON public.domain_events USING btree (type);


--
-- Name: ix_domain_events_named_actor; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE INDEX ix_domain_events_named_actor ON public.domain_events USING btree (actor_user_id) WHERE (
CASE
    WHEN ((actor_type)::text = ANY ((ARRAY['api_key'::character varying, 'agent'::character varying])::text[])) THEN (payload ->> 'credential_id'::text)
    ELSE NULL::text
END IS NOT NULL);


--
-- Name: ix_domain_events_named_credential; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE INDEX ix_domain_events_named_credential ON public.domain_events USING btree (((payload ->> 'user_id'::text))) WHERE (((type)::text = ANY ((ARRAY['agent.connected'::character varying, 'agent.disconnected'::character varying, 'api_key.created'::character varying, 'api_key.revoked'::character varying])::text[])) AND (subject_id IS NOT NULL));


--
-- Name: ix_idempotency_keys_created_at; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE INDEX ix_idempotency_keys_created_at ON public.idempotency_keys USING btree (created_at);


--
-- Name: ix_oauth_states_state; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE UNIQUE INDEX ix_oauth_states_state ON public.oauth_states USING btree (state);


--
-- Name: ix_org_invites_org_id; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE INDEX ix_org_invites_org_id ON public.org_invites USING btree (org_id);


--
-- Name: ix_org_members_org_id; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE INDEX ix_org_members_org_id ON public.org_members USING btree (org_id);


--
-- Name: ix_org_members_user_id; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE INDEX ix_org_members_user_id ON public.org_members USING btree (user_id);


--
-- Name: uq_org_members_personal_org; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE UNIQUE INDEX uq_org_members_personal_org ON public.org_members USING btree (org_id) WHERE is_personal;


--
-- Name: ix_review_approvals_review; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE INDEX ix_review_approvals_review ON public.review_approvals USING btree (review_id);


--
-- Name: ix_runtime_blobs_run; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE INDEX ix_runtime_blobs_run ON public.runtime_blobs USING btree (run_id);


--
-- Name: ix_runtime_run_steps_resumed; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE INDEX ix_runtime_run_steps_resumed ON public.runtime_run_steps USING btree (run_id, resumed_at) WHERE (resumed_at IS NOT NULL);


--
-- Name: ix_runtime_run_steps_open; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE INDEX ix_runtime_run_steps_open ON public.runtime_run_steps USING btree (run_id) WHERE (finished_at IS NULL);


--
-- Name: ix_runtime_run_steps_waiting; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE INDEX ix_runtime_run_steps_waiting ON public.runtime_run_steps USING btree (run_id) WHERE (waiting_topic IS NOT NULL);


--
-- Name: ix_runtime_run_steps_struck; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE INDEX ix_runtime_run_steps_struck ON public.runtime_run_steps USING btree (run_id) WHERE (strikes > 0);


--
-- Name: ix_runtime_runs_parent; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE INDEX ix_runtime_runs_parent ON public.runtime_runs USING btree (parent_run_id) WHERE (parent_run_id IS NOT NULL);


--
-- Name: ix_runtime_runs_org; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE INDEX ix_runtime_runs_org ON public.runtime_runs USING btree (org_id) WHERE (org_id IS NOT NULL);


--
-- Name: ix_runtime_runs_user_started; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE INDEX ix_runtime_runs_user_started ON public.runtime_runs USING btree (user_id, started_at DESC);


--
-- Name: ix_runtime_runs_named_starter; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE INDEX ix_runtime_runs_named_starter ON public.runtime_runs USING btree (user_id) WHERE ((started_by_kind)::text <> 'person'::text AND started_by_id <> user_id);


--
-- Name: ix_runtime_runs_workflow_started; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE INDEX ix_runtime_runs_workflow_started ON public.runtime_runs USING btree (workflow_id, started_at DESC);


--
-- Name: ix_runtime_runs_workspace_unfinished; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE INDEX ix_runtime_runs_workspace_unfinished ON public.runtime_runs USING btree (org_id, user_id) WHERE parent_run_id IS NULL AND status IN ('running', 'waiting');


--
-- Name: ix_runtime_runs_ended_roots; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE INDEX ix_runtime_runs_ended_roots ON public.runtime_runs USING btree (finished_at, id) WHERE parent_run_id IS NULL AND status IN ('completed', 'error', 'cancelled');


--
-- Name: ix_runtime_runs_samples; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE INDEX ix_runtime_runs_samples ON public.runtime_runs USING btree (workflow_id, user_id, finished_at DESC NULLS LAST, id DESC) WHERE workflow_id IS NOT NULL AND status = 'completed' AND outputs IS NOT NULL;


--
-- Name: ix_runtime_runs_plan_broken; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE INDEX ix_runtime_runs_plan_broken ON public.runtime_runs USING btree (id) WHERE plan::text LIKE '%\\u%' AND plan::text ~* '(?<!\\)((?:\\\\)*)\\u(?:0000|d[89ab][0-9a-f]{2}(?!\\ud[c-f][0-9a-f]{2})|(?<![^\\](?:\\\\)*\\ud[89ab][0-9a-f]{2}\\u)d[c-f][0-9a-f]{2})';


--
-- Name: ix_runtime_runs_failures_uncounted; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE INDEX ix_runtime_runs_failures_uncounted ON public.runtime_runs USING btree (finished_at, id) WHERE NOT failure_counted AND status = 'error' AND source IN ('trigger', 'webhook') AND parent_run_id IS NULL AND NOT dry_run AND workflow_id IS NOT NULL;


--
-- Name: uq_runtime_runs_again_of; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE UNIQUE INDEX uq_runtime_runs_again_of ON public.runtime_runs USING btree (again_of) WHERE again_of IS NOT NULL;


--
-- Name: ix_users_clerk_user_id; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE UNIQUE INDEX ix_users_clerk_user_id ON public.users USING btree (clerk_user_id);


--
-- Name: ix_users_confirmed_email; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE UNIQUE INDEX ix_users_confirmed_email ON public.users USING btree (lower((email)::text)) WHERE email_verified;


--
-- Name: ix_users_canonical_email; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE INDEX ix_users_canonical_email ON public.users USING btree (public.canonical_email((email)::text)) WHERE ((deleted_at IS NULL) AND email_verified);


--
-- Name: ix_users_vouched_email; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE UNIQUE INDEX ix_users_vouched_email ON public.users USING btree (lower((email)::text)) WHERE (email_vouched AND (deleted_at IS NULL));


--
-- Name: ix_users_deleted; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE INDEX ix_users_deleted ON public.users USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);


--
-- Name: ix_workflow_branches_wf; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE INDEX ix_workflow_branches_wf ON public.workflow_branches USING btree (workflow_id);


--
-- Name: ix_review_comments_named_maker; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE INDEX ix_review_comments_named_maker ON public.review_comments USING btree (author_id) WHERE (COALESCE(made_by_name, made_by_client_id) IS NOT NULL);


--
-- Name: ix_workflow_reviews_named_maker; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE INDEX ix_workflow_reviews_named_maker ON public.workflow_reviews USING btree (author_id) WHERE (COALESCE(made_by_name, made_by_client_id) IS NOT NULL);


--
-- Name: ix_workflow_reviews_wf; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE INDEX ix_workflow_reviews_wf ON public.workflow_reviews USING btree (workflow_id);


--
-- Name: ix_workflow_version_tags_tag; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE INDEX ix_workflow_version_tags_tag ON public.workflow_version_tags USING btree (tag);


--
-- Name: ix_workflow_version_tags_wf; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE INDEX ix_workflow_version_tags_wf ON public.workflow_version_tags USING btree (workflow_id);


--
-- Name: ix_workflow_versions_wf_branch; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE INDEX ix_workflow_versions_wf_branch ON public.workflow_versions USING btree (workflow_id, branch_id);


--
-- Name: ix_workflow_versions_author_id; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE INDEX ix_workflow_versions_author_id ON public.workflow_versions USING btree (author_id) WHERE (author_id IS NOT NULL);


--
-- Name: ix_workflows_org_id; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE INDEX ix_workflows_org_id ON public.workflows USING btree (org_id);


--
-- Name: uq_api_keys_key_hash; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE UNIQUE INDEX uq_api_keys_key_hash ON public.api_keys USING btree (key_hash);


--
-- Name: uq_api_keys_user_idempotency_key; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE UNIQUE INDEX uq_api_keys_user_idempotency_key ON public.api_keys USING btree (user_id, idempotency_key_hash) WHERE (idempotency_key_hash IS NOT NULL);


--
-- Name: uq_composer_threads_user_scratch; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE UNIQUE INDEX uq_composer_threads_user_scratch ON public.composer_threads USING btree (user_key, COALESCE((draft_id)::text, ''::text)) WHERE (workflow_id IS NULL);


--
-- Name: uq_composer_threads_user_workflow; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE UNIQUE INDEX uq_composer_threads_user_workflow ON public.composer_threads USING btree (user_key, workflow_id) WHERE (workflow_id IS NOT NULL);


--
-- Name: uq_connections_org_env_provider; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE UNIQUE INDEX uq_connections_org_env_provider ON public.connections USING btree (org_id, environment, provider) WHERE (org_id IS NOT NULL);


--
-- Name: uq_environments_org_lower_name; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE UNIQUE INDEX uq_environments_org_lower_name ON public.environments USING btree (org_id, lower(name));


--
-- Name: uq_per_branch_tag; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE UNIQUE INDEX uq_per_branch_tag ON public.workflow_version_tags USING btree (workflow_id, tag, branch_id) WHERE ((tag)::text = ANY (ARRAY[('dev'::character varying)::text, ('latest'::character varying)::text]));


--
-- Name: uq_tag_per_workflow_exclusive; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE UNIQUE INDEX uq_tag_per_workflow_exclusive ON public.workflow_version_tags USING btree (workflow_id, tag) WHERE ((tag)::text <> ALL (ARRAY[('dev'::character varying)::text, ('latest'::character varying)::text]));


--
-- Name: uq_webhook_secret_wf_env_node; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE UNIQUE INDEX uq_webhook_secret_wf_env_node ON public.webhook_trigger_secrets USING btree (workflow_id, COALESCE(environment_id, '00000000-0000-0000-0000-000000000000'::uuid), node_id);


--
-- Name: uq_workflow_env_pointers_workflow_env; Type: INDEX; Schema: public; Owner: orchestr
--

CREATE UNIQUE INDEX uq_workflow_env_pointers_workflow_env ON public.workflow_env_pointers USING btree (workflow_id, environment_id) WHERE (environment_id IS NOT NULL);


--
-- Name: org_members org_members_claim_personal_org; Type: TRIGGER; Schema: public; Owner: orchestr
--

CREATE TRIGGER org_members_claim_personal_org BEFORE INSERT ON public.org_members FOR EACH ROW WHEN ((NOT new.is_personal)) EXECUTE FUNCTION public.claim_personal_org();


--
-- Name: organizations organizations_personal_owner_check; Type: TRIGGER; Schema: public; Owner: orchestr
--

CREATE CONSTRAINT TRIGGER organizations_personal_owner_check AFTER INSERT OR UPDATE OF id, is_personal, personal_owner_id ON public.organizations DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.check_personal_owner();


--
-- Name: api_keys api_keys_membership_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.api_keys
    ADD CONSTRAINT api_keys_membership_fkey FOREIGN KEY (org_id, user_id) REFERENCES public.org_members(org_id, user_id) ON DELETE CASCADE;


--
-- Name: api_keys api_keys_org_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.api_keys
    ADD CONSTRAINT api_keys_org_id_fkey FOREIGN KEY (org_id) REFERENCES public.organizations(id) ON DELETE CASCADE;


--
-- Name: api_keys api_keys_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.api_keys
    ADD CONSTRAINT api_keys_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;


--
-- Name: composer_thread_events composer_thread_events_thread_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.composer_thread_events
    ADD CONSTRAINT composer_thread_events_thread_id_fkey FOREIGN KEY (thread_id) REFERENCES public.composer_threads(id) ON DELETE CASCADE;


--
-- Name: composer_threads composer_threads_workflow_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.composer_threads
    ADD CONSTRAINT composer_threads_workflow_id_fkey FOREIGN KEY (workflow_id) REFERENCES public.workflows(id) ON DELETE CASCADE;


--
-- Name: connections connections_org_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.connections
    ADD CONSTRAINT connections_org_id_fkey FOREIGN KEY (org_id) REFERENCES public.organizations(id) ON DELETE SET NULL;


--
-- Name: connections connections_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.connections
    ADD CONSTRAINT connections_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;


--
-- Name: domain_events domain_events_actor_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.domain_events
    ADD CONSTRAINT domain_events_actor_user_id_fkey FOREIGN KEY (actor_user_id) REFERENCES public.users(id) ON DELETE SET NULL;


--
-- Name: domain_events domain_events_org_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.domain_events
    ADD CONSTRAINT domain_events_org_id_fkey FOREIGN KEY (org_id) REFERENCES public.organizations(id) ON DELETE SET NULL;


--
-- Name: environment_connections environment_connections_connection_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.environment_connections
    ADD CONSTRAINT environment_connections_connection_id_fkey FOREIGN KEY (connection_id) REFERENCES public.connections(id) ON DELETE CASCADE;


--
-- Name: environment_connections environment_connections_environment_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.environment_connections
    ADD CONSTRAINT environment_connections_environment_id_fkey FOREIGN KEY (environment_id) REFERENCES public.environments(id) ON DELETE CASCADE;


--
-- Name: environments environments_org_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.environments
    ADD CONSTRAINT environments_org_id_fkey FOREIGN KEY (org_id) REFERENCES public.organizations(id) ON DELETE CASCADE;


--
-- Name: workflows fk_workflows_active_version; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.workflows
    ADD CONSTRAINT fk_workflows_active_version FOREIGN KEY (active_version_id) REFERENCES public.workflow_versions(id) ON DELETE SET NULL;


--
-- Name: workflows fk_workflows_organization; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.workflows
    ADD CONSTRAINT fk_workflows_organization FOREIGN KEY (org_id) REFERENCES public.organizations(id) ON DELETE SET NULL;


--
-- Name: workflows fk_workflows_user_id; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.workflows
    ADD CONSTRAINT fk_workflows_user_id FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE SET NULL;


--
-- Name: idempotency_keys idempotency_keys_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.idempotency_keys
    ADD CONSTRAINT idempotency_keys_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;


--
-- Name: oauth_states oauth_states_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.oauth_states
    ADD CONSTRAINT oauth_states_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;


--
-- Name: org_invites org_invites_org_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.org_invites
    ADD CONSTRAINT org_invites_org_id_fkey FOREIGN KEY (org_id) REFERENCES public.organizations(id) ON DELETE CASCADE;


--
-- Name: org_members org_members_org_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.org_members
    ADD CONSTRAINT org_members_org_id_fkey FOREIGN KEY (org_id) REFERENCES public.organizations(id) ON DELETE CASCADE;


--
-- Name: org_members org_members_org_id_is_personal_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.org_members
    ADD CONSTRAINT org_members_org_id_is_personal_fkey FOREIGN KEY (org_id, is_personal) REFERENCES public.organizations(id, is_personal) ON DELETE CASCADE;


--
-- Name: org_members org_members_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.org_members
    ADD CONSTRAINT org_members_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;


--
-- Name: organizations organizations_personal_owner_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.organizations
    ADD CONSTRAINT organizations_personal_owner_id_fkey FOREIGN KEY (personal_owner_id) REFERENCES public.users(id) ON DELETE CASCADE;


--
-- Name: organizations organizations_personal_owner_member_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.organizations
    ADD CONSTRAINT organizations_personal_owner_member_fkey FOREIGN KEY (id, personal_owner_id) REFERENCES public.org_members(org_id, user_id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: review_approvals review_approvals_review_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.review_approvals
    ADD CONSTRAINT review_approvals_review_id_fkey FOREIGN KEY (review_id) REFERENCES public.workflow_reviews(id) ON DELETE CASCADE;


--
-- Name: review_approvals review_approvals_reviewer_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.review_approvals
    ADD CONSTRAINT review_approvals_reviewer_id_fkey FOREIGN KEY (reviewer_id) REFERENCES public.users(id) ON DELETE CASCADE;


--
-- Name: review_comments review_comments_author_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.review_comments
    ADD CONSTRAINT review_comments_author_id_fkey FOREIGN KEY (author_id) REFERENCES public.users(id) ON DELETE CASCADE;


--
-- Name: review_comments review_comments_review_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.review_comments
    ADD CONSTRAINT review_comments_review_id_fkey FOREIGN KEY (review_id) REFERENCES public.workflow_reviews(id) ON DELETE CASCADE;


--
-- Name: runtime_activation_store runtime_activation_store_activation_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.runtime_activation_store
    ADD CONSTRAINT runtime_activation_store_activation_id_fkey FOREIGN KEY (activation_id) REFERENCES public.runtime_trigger_activations(id) ON DELETE CASCADE;


--
-- Name: runtime_run_steps runtime_run_steps_run_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.runtime_run_steps
    ADD CONSTRAINT runtime_run_steps_run_id_fkey FOREIGN KEY (run_id) REFERENCES public.runtime_runs(id) ON DELETE CASCADE;


--
-- Name: runtime_runs runtime_runs_environment_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.runtime_runs
    ADD CONSTRAINT runtime_runs_environment_id_fkey FOREIGN KEY (environment_id) REFERENCES public.environments(id) ON DELETE SET NULL;


--
-- Name: runtime_runs runtime_runs_workflow_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.runtime_runs
    ADD CONSTRAINT runtime_runs_workflow_id_fkey FOREIGN KEY (workflow_id) REFERENCES public.workflows(id) ON DELETE SET NULL;


--
-- Name: runtime_runs runtime_runs_workflow_version_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.runtime_runs
    ADD CONSTRAINT runtime_runs_workflow_version_id_fkey FOREIGN KEY (workflow_version_id) REFERENCES public.workflow_versions(id) ON DELETE SET NULL;


--
-- Name: runtime_trigger_activations runtime_trigger_activations_environment_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.runtime_trigger_activations
    ADD CONSTRAINT runtime_trigger_activations_environment_id_fkey FOREIGN KEY (environment_id) REFERENCES public.environments(id) ON DELETE CASCADE;


--
-- Name: runtime_trigger_activations runtime_trigger_activations_version_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.runtime_trigger_activations
    ADD CONSTRAINT runtime_trigger_activations_version_id_fkey FOREIGN KEY (version_id) REFERENCES public.workflow_versions(id) ON DELETE SET NULL;


--
-- Name: runtime_trigger_activations runtime_trigger_activations_workflow_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.runtime_trigger_activations
    ADD CONSTRAINT runtime_trigger_activations_workflow_id_fkey FOREIGN KEY (workflow_id) REFERENCES public.workflows(id) ON DELETE CASCADE;


--
-- Name: user_settings user_settings_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.user_settings
    ADD CONSTRAINT user_settings_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;


--
-- Name: webhook_trigger_secrets webhook_trigger_secrets_environment_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.webhook_trigger_secrets
    ADD CONSTRAINT webhook_trigger_secrets_environment_id_fkey FOREIGN KEY (environment_id) REFERENCES public.environments(id) ON DELETE CASCADE;


--
-- Name: webhook_trigger_secrets webhook_trigger_secrets_workflow_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.webhook_trigger_secrets
    ADD CONSTRAINT webhook_trigger_secrets_workflow_id_fkey FOREIGN KEY (workflow_id) REFERENCES public.workflows(id) ON DELETE CASCADE;


--
-- Name: workflow_branches workflow_branches_created_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.workflow_branches
    ADD CONSTRAINT workflow_branches_created_by_fkey FOREIGN KEY (created_by) REFERENCES public.users(id) ON DELETE SET NULL;


--
-- Name: workflow_branches workflow_branches_head_version_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.workflow_branches
    ADD CONSTRAINT workflow_branches_head_version_id_fkey FOREIGN KEY (head_version_id) REFERENCES public.workflow_versions(id) ON DELETE SET NULL;


--
-- Name: workflow_branches workflow_branches_workflow_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.workflow_branches
    ADD CONSTRAINT workflow_branches_workflow_id_fkey FOREIGN KEY (workflow_id) REFERENCES public.workflows(id) ON DELETE CASCADE;


--
-- Name: workflow_env_pointers workflow_env_pointers_environment_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.workflow_env_pointers
    ADD CONSTRAINT workflow_env_pointers_environment_id_fkey FOREIGN KEY (environment_id) REFERENCES public.environments(id) ON DELETE CASCADE;


--
-- Name: workflow_env_pointers workflow_env_pointers_version_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.workflow_env_pointers
    ADD CONSTRAINT workflow_env_pointers_version_id_fkey FOREIGN KEY (version_id) REFERENCES public.workflow_versions(id) ON DELETE CASCADE;


--
-- Name: workflow_env_pointers workflow_env_pointers_workflow_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.workflow_env_pointers
    ADD CONSTRAINT workflow_env_pointers_workflow_id_fkey FOREIGN KEY (workflow_id) REFERENCES public.workflows(id) ON DELETE CASCADE;


--
-- Name: workflow_reviews workflow_reviews_author_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.workflow_reviews
    ADD CONSTRAINT workflow_reviews_author_id_fkey FOREIGN KEY (author_id) REFERENCES public.users(id) ON DELETE CASCADE;


--
-- Name: workflow_reviews workflow_reviews_merged_version_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.workflow_reviews
    ADD CONSTRAINT workflow_reviews_merged_version_id_fkey FOREIGN KEY (merged_version_id) REFERENCES public.workflow_versions(id) ON DELETE SET NULL;


--
-- Name: workflow_reviews workflow_reviews_source_branch_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.workflow_reviews
    ADD CONSTRAINT workflow_reviews_source_branch_id_fkey FOREIGN KEY (source_branch_id) REFERENCES public.workflow_branches(id) ON DELETE CASCADE;


--
-- Name: workflow_reviews workflow_reviews_target_branch_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.workflow_reviews
    ADD CONSTRAINT workflow_reviews_target_branch_id_fkey FOREIGN KEY (target_branch_id) REFERENCES public.workflow_branches(id) ON DELETE CASCADE;


--
-- Name: workflow_reviews workflow_reviews_workflow_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.workflow_reviews
    ADD CONSTRAINT workflow_reviews_workflow_id_fkey FOREIGN KEY (workflow_id) REFERENCES public.workflows(id) ON DELETE CASCADE;


--
-- Name: workflow_version_tags workflow_version_tags_branch_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.workflow_version_tags
    ADD CONSTRAINT workflow_version_tags_branch_id_fkey FOREIGN KEY (branch_id) REFERENCES public.workflow_branches(id) ON DELETE SET NULL;


--
-- Name: workflow_version_tags workflow_version_tags_version_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.workflow_version_tags
    ADD CONSTRAINT workflow_version_tags_version_id_fkey FOREIGN KEY (version_id) REFERENCES public.workflow_versions(id) ON DELETE CASCADE;


--
-- Name: workflow_version_tags workflow_version_tags_workflow_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.workflow_version_tags
    ADD CONSTRAINT workflow_version_tags_workflow_id_fkey FOREIGN KEY (workflow_id) REFERENCES public.workflows(id) ON DELETE CASCADE;


--
-- Name: workflow_versions workflow_versions_branch_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.workflow_versions
    ADD CONSTRAINT workflow_versions_branch_id_fkey FOREIGN KEY (branch_id) REFERENCES public.workflow_branches(id) ON DELETE SET NULL;


--
-- Name: workflow_versions workflow_versions_author_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.workflow_versions
    ADD CONSTRAINT workflow_versions_author_id_fkey FOREIGN KEY (author_id) REFERENCES public.users(id);


--
-- Name: workflow_versions workflow_versions_merge_parent_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.workflow_versions
    ADD CONSTRAINT workflow_versions_merge_parent_id_fkey FOREIGN KEY (merge_parent_id) REFERENCES public.workflow_versions(id) ON DELETE SET NULL;


--
-- Name: workflow_versions workflow_versions_parent_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.workflow_versions
    ADD CONSTRAINT workflow_versions_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES public.workflow_versions(id) ON DELETE SET NULL;


--
-- Name: workflow_versions workflow_versions_workflow_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.workflow_versions
    ADD CONSTRAINT workflow_versions_workflow_id_fkey FOREIGN KEY (workflow_id) REFERENCES public.workflows(id) ON DELETE CASCADE;


--
-- Name: workflows workflows_default_branch_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: orchestr
--

ALTER TABLE ONLY public.workflows
    ADD CONSTRAINT workflows_default_branch_id_fkey FOREIGN KEY (default_branch_id) REFERENCES public.workflow_branches(id) ON DELETE SET NULL;


--
-- Name: review_test_results; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.review_test_results (
    id uuid NOT NULL,
    workflow_id uuid NOT NULL,
    review_id uuid,
    source_version_id uuid NOT NULL,
    target_version_id uuid NOT NULL,
    verdict character varying(10) NOT NULL,
    decisive boolean NOT NULL,
    tested_at timestamp with time zone NOT NULL,
    summary json NOT NULL,
    CONSTRAINT review_test_results_pkey PRIMARY KEY (id),
    CONSTRAINT review_test_results_workflow_id_fkey FOREIGN KEY (workflow_id) REFERENCES public.workflows(id) ON DELETE CASCADE,
    CONSTRAINT review_test_results_review_id_fkey FOREIGN KEY (review_id) REFERENCES public.workflow_reviews(id) ON DELETE SET NULL
);

CREATE INDEX ix_review_test_results_versions ON public.review_test_results USING btree (workflow_id, source_version_id, target_version_id, tested_at DESC);

CREATE INDEX ix_review_test_results_review ON public.review_test_results USING btree (review_id);

--
-- Name: trigger_retired_webhooks; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.trigger_retired_webhooks (
    id uuid NOT NULL,
    workflow_id uuid NOT NULL,
    environment_id uuid NOT NULL,
    trigger_node_id character varying(64) NOT NULL,
    webhook jsonb NOT NULL,
    last_error text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    refused_key_revision integer,
    CONSTRAINT trigger_retired_webhooks_pkey PRIMARY KEY (id)
);

CREATE INDEX ix_trigger_retired_webhooks_workflow ON public.trigger_retired_webhooks USING btree (workflow_id);

--
-- Name: runtime_sub_workflow_charges; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.runtime_sub_workflow_charges (
    root_run_id character varying(200) NOT NULL,
    call_key character varying(600) NOT NULL,
    allowed boolean NOT NULL,
    charged_at timestamp with time zone DEFAULT now() NOT NULL,
    lineage character varying(200)[] DEFAULT '{}'::character varying[] NOT NULL,
    CONSTRAINT runtime_sub_workflow_charges_pkey PRIMARY KEY (root_run_id, call_key),
    CONSTRAINT runtime_sub_workflow_charges_root_run_id_fkey FOREIGN KEY (root_run_id) REFERENCES public.runtime_runs(id) ON DELETE CASCADE
);

--
-- Name: user_identities; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.user_identities (
    id uuid NOT NULL,
    user_id uuid NOT NULL,
    issuer character varying(512) NOT NULL,
    subject character varying(255) NOT NULL,
    email_at_link character varying(255),
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    last_login_at timestamp with time zone,
    CONSTRAINT user_identities_pkey PRIMARY KEY (id),
    CONSTRAINT user_identities_issuer_subject_key UNIQUE (issuer, subject),
    CONSTRAINT user_identities_user_issuer_key UNIQUE (user_id, issuer),
    CONSTRAINT user_identities_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE
);

--
-- Name: auth_sessions; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.auth_sessions (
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
    state character varying(24) DEFAULT 'earlier_release'::character varying NOT NULL,
    second_factor_hash character varying(64),
    second_factor_attempts smallint DEFAULT 0 NOT NULL,
    pending_invite character varying(80),
    pending_address character varying(320),
    CONSTRAINT auth_sessions_pkey PRIMARY KEY (id),
    CONSTRAINT auth_sessions_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE,
    CONSTRAINT auth_sessions_method_check CHECK (method IN ('password', 'oidc')),
    CONSTRAINT auth_sessions_idp_check CHECK ((method = 'oidc') = (idp IS NOT NULL)),
    CONSTRAINT auth_sessions_revoked_reason_check CHECK (revoked_reason IN ('signed_out', 'revoked', 'others_revoked', 'password_changed', 'password_reset', 'refresh_reuse', 'operator', 'provider_disconnected')),
    CONSTRAINT auth_sessions_revoked_check CHECK ((revoked_at IS NULL) = (revoked_reason IS NULL)),
    CONSTRAINT auth_sessions_previous_check CHECK ((previous_refresh_hash IS NULL) = (previous_authenticated_at IS NULL)),
    CONSTRAINT auth_sessions_state_check CHECK (state IN ('active', 'pending_second_factor', 'earlier_release')),
    CONSTRAINT auth_sessions_second_factor_check CHECK ((state = 'pending_second_factor') = (second_factor_hash IS NOT NULL)),
    CONSTRAINT auth_sessions_pending_carry_check CHECK (state = 'pending_second_factor' OR (pending_invite IS NULL AND pending_address IS NULL)),
    CONSTRAINT auth_sessions_second_factor_attempts_check CHECK (second_factor_attempts >= 0)
);

CREATE INDEX ix_auth_sessions_user_live ON public.auth_sessions USING btree (user_id) WHERE revoked_at IS NULL;

CREATE INDEX ix_auth_sessions_expires_at ON public.auth_sessions USING btree (expires_at);

--
-- Name: oidc_login_states; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.oidc_login_states (
    state_hash character varying(64) NOT NULL,
    nonce character varying(64) NOT NULL,
    code_verifier character varying(128) NOT NULL,
    binding_hash character varying(64) NOT NULL,
    purpose character varying(16) NOT NULL,
    user_id uuid,
    invite_token character varying(80),
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    session_id uuid,
    provider character varying(16) DEFAULT 'oidc' NOT NULL,
    spent_at timestamp with time zone,
    opened_session_id uuid,
    bot_token text,
    bot_check_key uuid,
    bot_verdict character varying(12),
    CONSTRAINT oidc_login_states_pkey PRIMARY KEY (state_hash),
    CONSTRAINT oidc_login_states_purpose_check CHECK (purpose IN ('sign_in', 'link', 'reverify')),
    CONSTRAINT oidc_login_states_provider_check CHECK (provider IN ('oidc', 'google', 'github')),
    CONSTRAINT oidc_login_states_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE,
    CONSTRAINT oidc_login_states_session_id_fkey FOREIGN KEY (session_id) REFERENCES public.auth_sessions(id) ON DELETE CASCADE,
    CONSTRAINT oidc_login_states_session_check CHECK ((purpose = 'reverify') = (session_id IS NOT NULL)),
    CONSTRAINT oidc_login_states_bot_verdict_check CHECK (bot_verdict IN ('passed', 'failed', 'unavailable'))
);

CREATE INDEX ix_oidc_login_states_expires_at ON public.oidc_login_states USING btree (expires_at);

--
-- Name: composio_usage; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.composio_usage (
    user_id uuid NOT NULL,
    month date NOT NULL,
    actions integer DEFAULT 0 NOT NULL,
    trigger_events integer DEFAULT 0 NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT composio_usage_pkey PRIMARY KEY (user_id, month),
    CONSTRAINT composio_usage_month_start CHECK (EXTRACT(day FROM month) = 1),
    CONSTRAINT composio_usage_counts_check CHECK (actions >= 0 AND trigger_events >= 0),
    CONSTRAINT composio_usage_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE
);


--
-- Name: email_challenges; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.email_challenges (
    id uuid NOT NULL,
    purpose character varying(16) NOT NULL,
    email character varying(320) NOT NULL,
    mailbox character varying(320) NOT NULL,
    user_id uuid,
    name character varying(80),
    hashed_password character varying(255),
    invite_token character varying(80),
    code_hash character varying(64),
    sent_at timestamp with time zone[] DEFAULT ARRAY[now()] NOT NULL,
    guessed_at timestamp with time zone[] DEFAULT '{}'::timestamp with time zone[] NOT NULL,
    sends smallint GENERATED ALWAYS AS (cardinality(sent_at)) STORED,
    attempts smallint GENERATED ALWAYS AS (cardinality(guessed_at)) STORED,
    last_sent_at timestamp with time zone GENERATED ALWAYS AS (sent_at[cardinality(sent_at)]) STORED,
    expires_at timestamp with time zone NOT NULL,
    consumed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    requester bytea,
    CONSTRAINT email_challenges_pkey PRIMARY KEY (id),
    CONSTRAINT email_challenges_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE,
    CONSTRAINT email_challenges_purpose_check CHECK (purpose IN ('sign_up', 'password_reset', 'email_change')),
    CONSTRAINT email_challenges_email_check CHECK (email = lower(email)),
    CONSTRAINT email_challenges_counts_check CHECK (attempts >= 0 AND sends >= 1),
    CONSTRAINT email_challenges_consumed_check CHECK (consumed_at IS NULL OR (code_hash IS NULL AND hashed_password IS NULL))
);

CREATE INDEX ix_email_challenges_mailbox_created ON public.email_challenges USING btree (mailbox, created_at);

CREATE INDEX ix_email_challenges_created_at ON public.email_challenges USING btree (created_at);

--
-- Name: held_addresses; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.held_addresses (
    id uuid NOT NULL,
    user_id uuid NOT NULL,
    email character varying(320) NOT NULL,
    held_from timestamp with time zone,
    held_until timestamp with time zone NOT NULL,
    succeeded boolean DEFAULT false NOT NULL,
    CONSTRAINT held_addresses_pkey PRIMARY KEY (id),
    CONSTRAINT held_addresses_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE,
    CONSTRAINT held_addresses_email_check CHECK (email = lower(email)),
    CONSTRAINT held_addresses_span_check CHECK (held_from <= held_until)
);

CREATE INDEX ix_held_addresses_email ON public.held_addresses USING btree (email, held_until);

CREATE INDEX ix_held_addresses_user_id ON public.held_addresses USING btree (user_id);

--
-- Name: sign_in_failures; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.sign_in_failures (
    key_hash bytea NOT NULL,
    failures smallint NOT NULL,
    window_started_at timestamp with time zone NOT NULL,
    paused_until timestamp with time zone,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT sign_in_failures_pkey PRIMARY KEY (key_hash),
    CONSTRAINT sign_in_failures_key_check CHECK (octet_length(key_hash) = 32),
    CONSTRAINT sign_in_failures_failures_check CHECK (failures >= 1)
);

CREATE INDEX ix_sign_in_failures_updated_at ON public.sign_in_failures USING btree (updated_at);

--
-- Name: user_totp; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.user_totp (
    user_id uuid NOT NULL,
    secret_enc text NOT NULL,
    confirmed_at timestamp with time zone,
    last_step bigint DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT user_totp_pkey PRIMARY KEY (user_id),
    CONSTRAINT user_totp_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE,
    CONSTRAINT user_totp_last_step_check CHECK (last_step >= 0)
);

--
-- Name: user_backup_codes; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.user_backup_codes (
    id uuid NOT NULL,
    user_id uuid NOT NULL,
    code_hash character varying(64) NOT NULL,
    used_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT user_backup_codes_pkey PRIMARY KEY (id),
    CONSTRAINT user_backup_codes_user_code_key UNIQUE (user_id, code_hash),
    CONSTRAINT user_backup_codes_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.user_totp(user_id) ON DELETE CASCADE
);

CREATE INDEX ix_user_backup_codes_unused ON public.user_backup_codes USING btree (user_id) WHERE used_at IS NULL;

--
-- Name: agent_oauth_clients; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.agent_oauth_clients (
    client_id character varying(64) NOT NULL,
    client_name character varying(120),
    redirect_uris json NOT NULL,
    secret_hash character varying(64),
    granted_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT agent_oauth_clients_pkey PRIMARY KEY (client_id)
);

--
-- Name: agent_oauth_requests; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.agent_oauth_requests (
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

--
-- Name: agent_grants; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.agent_grants (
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
    CONSTRAINT uq_agent_grants_code_hash UNIQUE (code_hash),
    CONSTRAINT agent_grants_membership_fkey FOREIGN KEY (org_id, user_id) REFERENCES public.org_members(org_id, user_id) ON DELETE CASCADE
);

CREATE INDEX ix_agent_grants_user_id ON public.agent_grants USING btree (user_id);

CREATE INDEX ix_agent_grants_membership ON public.agent_grants USING btree (org_id, user_id);

--
-- Name: agent_tokens; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.agent_tokens (
    token_hash character varying(64) NOT NULL,
    grant_id uuid NOT NULL,
    kind character varying(16) NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    used_at timestamp with time zone,
    successor_sealed text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT agent_tokens_pkey PRIMARY KEY (token_hash),
    CONSTRAINT agent_tokens_kind_check CHECK (((kind)::text = ANY ((ARRAY['access'::character varying, 'refresh'::character varying])::text[]))),
    CONSTRAINT agent_tokens_grant_id_fkey FOREIGN KEY (grant_id) REFERENCES public.agent_grants(id) ON DELETE CASCADE
);

CREATE INDEX ix_agent_tokens_grant_id ON public.agent_tokens USING btree (grant_id);

--
-- Name: instance_state; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.instance_state (
    id boolean DEFAULT true NOT NULL,
    unsettled_starts integer DEFAULT 0 NOT NULL,
    starts bigint DEFAULT 0 NOT NULL,
    told_to_stop bigint,
    CONSTRAINT instance_state_pkey PRIMARY KEY (id),
    CONSTRAINT instance_state_one_row_check CHECK (id)
);

INSERT INTO public.instance_state (id) VALUES (true);

--
-- Name: failure_alerts; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.failure_alerts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workflow_id uuid NOT NULL,
    environment_id uuid NOT NULL,
    failures integer DEFAULT 0 NOT NULL,
    first_failed_at timestamp with time zone,
    last_failed_at timestamp with time zone,
    last_run_id character varying(200),
    emails integer DEFAULT 0 NOT NULL,
    next_email_at timestamp with time zone DEFAULT now() NOT NULL,
    trigger_trouble jsonb,
    trigger_ended_at timestamp with time zone,
    CONSTRAINT failure_alerts_pkey PRIMARY KEY (id),
    CONSTRAINT uq_failure_alerts_workflow_environment UNIQUE (workflow_id, environment_id),
    CONSTRAINT failure_alerts_workflow_id_fkey FOREIGN KEY (workflow_id) REFERENCES public.workflows(id) ON DELETE CASCADE,
    CONSTRAINT failure_alerts_environment_id_fkey FOREIGN KEY (environment_id) REFERENCES public.environments(id) ON DELETE CASCADE
);

CREATE INDEX ix_failure_alerts_environment ON public.failure_alerts USING btree (environment_id);

--
-- Name: failure_emails; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.failure_emails (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    alert_id uuid NOT NULL,
    user_id uuid,
    number integer NOT NULL,
    failures integer,
    first_failed_at timestamp with time zone,
    last_failed_at timestamp with time zone,
    last_run_id character varying(200),
    tries integer DEFAULT 0 NOT NULL,
    tried_at timestamp with time zone,
    settled_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    trigger_trouble jsonb,
    CONSTRAINT failure_emails_pkey PRIMARY KEY (id),
    CONSTRAINT failure_emails_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE SET NULL
);

CREATE INDEX ix_failure_emails_alert ON public.failure_emails USING btree (alert_id);

CREATE INDEX ix_failure_emails_user ON public.failure_emails USING btree (user_id);

--
-- Name: failure_email_opt_outs; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.failure_email_opt_outs (
    user_id uuid NOT NULL,
    workflow_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT failure_email_opt_outs_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE,
    CONSTRAINT failure_email_opt_outs_workflow_id_fkey FOREIGN KEY (workflow_id) REFERENCES public.workflows(id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX uq_failure_email_opt_outs_all ON public.failure_email_opt_outs USING btree (user_id) WHERE (workflow_id IS NULL);

CREATE UNIQUE INDEX uq_failure_email_opt_outs_workflow ON public.failure_email_opt_outs USING btree (user_id, workflow_id) WHERE (workflow_id IS NOT NULL);

CREATE INDEX ix_failure_email_opt_outs_workflow ON public.failure_email_opt_outs USING btree (workflow_id);

--
-- Name: refused_addresses; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.refused_addresses (
    user_id uuid NOT NULL,
    address_hash character varying(64) NOT NULL,
    refused_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT refused_addresses_pkey PRIMARY KEY (user_id),
    CONSTRAINT refused_addresses_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE
);

--
-- Name: workspace_vars; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.workspace_vars (
    org_id uuid NOT NULL,
    name text NOT NULL,
    type text NOT NULL,
    default_value jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT workspace_vars_pkey PRIMARY KEY (org_id, name),
    CONSTRAINT workspace_vars_name_check CHECK (name ~ '^[a-z][a-z0-9_]{0,49}$'),
    CONSTRAINT workspace_vars_type_check CHECK (type IN ('text', 'number', 'boolean')),
    CONSTRAINT workspace_vars_org_id_fkey FOREIGN KEY (org_id) REFERENCES public.organizations(id) ON DELETE CASCADE
);

--
-- Name: workspace_var_values; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.workspace_var_values (
    org_id uuid NOT NULL,
    name text NOT NULL,
    environment_id uuid NOT NULL,
    value jsonb NOT NULL,
    CONSTRAINT workspace_var_values_pkey PRIMARY KEY (org_id, name, environment_id),
    CONSTRAINT workspace_var_values_name_fkey FOREIGN KEY (org_id, name) REFERENCES public.workspace_vars(org_id, name) ON DELETE CASCADE,
    CONSTRAINT workspace_var_values_environment_id_fkey FOREIGN KEY (environment_id) REFERENCES public.environments(id) ON DELETE CASCADE
);

CREATE INDEX ix_workspace_var_values_environment_id ON public.workspace_var_values USING btree (environment_id);

--
-- Name: trigger_waiting_events; Type: TABLE; Schema: public; Owner: orchestr
--

CREATE TABLE public.trigger_waiting_events (
    run_id uuid NOT NULL,
    seq bigint GENERATED ALWAYS AS IDENTITY,
    activation_id uuid NOT NULL,
    connection_id uuid,
    epoch text,
    event json NOT NULL,
    bytes integer NOT NULL,
    received_at timestamp with time zone DEFAULT now() NOT NULL,
    starting_at timestamp with time zone,
    starting_as uuid,
    CONSTRAINT trigger_waiting_events_pkey PRIMARY KEY (run_id),
    CONSTRAINT trigger_waiting_events_activation_id_fkey FOREIGN KEY (activation_id) REFERENCES public.runtime_trigger_activations(id) ON DELETE CASCADE,
    CONSTRAINT trigger_waiting_events_connection_id_fkey FOREIGN KEY (connection_id) REFERENCES public.connections(id) ON DELETE CASCADE
);

CREATE INDEX ix_trigger_waiting_events_activation ON public.trigger_waiting_events USING btree (activation_id, seq);

CREATE INDEX ix_trigger_waiting_events_connection ON public.trigger_waiting_events USING btree (connection_id);

--
-- PostgreSQL database dump complete
--

\unrestrict JhBUP2BYpXkELMHggQFED1Fg0TcwlHaJYTzEdDpncgnkx434dPhhffusTa5HYm5

