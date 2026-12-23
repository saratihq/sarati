-- 074 — a workspace's variables: one row per name, with its type and the value under Default, and one row per value an
-- environment has of its own. A value that is not set has no row (NULL under Default); an empty text is a value. A run keeps
-- the values it was given, and the top one of a run tree those the runs it calls read beside them. Idempotent.

CREATE TABLE IF NOT EXISTS public.workspace_vars (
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

CREATE TABLE IF NOT EXISTS public.workspace_var_values (
    org_id uuid NOT NULL,
    name text NOT NULL,
    environment_id uuid NOT NULL,
    value jsonb NOT NULL,
    CONSTRAINT workspace_var_values_pkey PRIMARY KEY (org_id, name, environment_id),
    CONSTRAINT workspace_var_values_name_fkey FOREIGN KEY (org_id, name) REFERENCES public.workspace_vars(org_id, name) ON DELETE CASCADE,
    CONSTRAINT workspace_var_values_environment_id_fkey FOREIGN KEY (environment_id) REFERENCES public.environments(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS ix_workspace_var_values_environment_id ON public.workspace_var_values USING btree (environment_id);

ALTER TABLE public.runtime_runs ADD COLUMN IF NOT EXISTS vars jsonb;
ALTER TABLE public.runtime_runs ADD COLUMN IF NOT EXISTS called_vars jsonb;
