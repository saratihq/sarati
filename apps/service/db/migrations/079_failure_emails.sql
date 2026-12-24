-- 079 — the emails that say a workflow failed. `runtime_runs.failure_counted` marks a failed run once it is counted into its
-- workflow and environment's `failure_alerts` row, which goes a week after its last failure; the runs from before start as
-- counted, so an upgrade emails nobody about them. `failure_emails` holds one row per person per email, a user id and never an
-- address: what is sent, tried again and capped. Its `alert_id` is no foreign key, so a workflow's delete never waits on it.
-- `failure_email_opt_outs` holds who turned them off, for one workflow or, with none named, for all; `refused_addresses` whose
-- address a mail server refused for good, as a hash of it, and when it last did. The column, its default and the index are made only while missing, so
-- a re-run waits on no writer.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'runtime_runs' AND column_name = 'failure_counted') THEN
    ALTER TABLE public.runtime_runs ADD COLUMN failure_counted boolean DEFAULT true NOT NULL;
    ALTER TABLE public.runtime_runs ALTER COLUMN failure_counted SET DEFAULT false;
  END IF;
  IF to_regclass('public.ix_runtime_runs_failures_uncounted') IS NULL THEN
    CREATE INDEX ix_runtime_runs_failures_uncounted ON public.runtime_runs USING btree (finished_at, id)
      WHERE NOT failure_counted AND status = 'error' AND source IN ('trigger', 'webhook') AND parent_run_id IS NULL AND NOT dry_run AND workflow_id IS NOT NULL;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.failure_alerts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workflow_id uuid NOT NULL,
    environment_id uuid NOT NULL,
    failures integer NOT NULL,
    first_failed_at timestamp with time zone NOT NULL,
    last_failed_at timestamp with time zone NOT NULL,
    last_run_id character varying(200) NOT NULL,
    emails integer DEFAULT 0 NOT NULL,
    next_email_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT failure_alerts_pkey PRIMARY KEY (id),
    CONSTRAINT uq_failure_alerts_workflow_environment UNIQUE (workflow_id, environment_id),
    CONSTRAINT failure_alerts_workflow_id_fkey FOREIGN KEY (workflow_id) REFERENCES public.workflows(id) ON DELETE CASCADE,
    CONSTRAINT failure_alerts_environment_id_fkey FOREIGN KEY (environment_id) REFERENCES public.environments(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS ix_failure_alerts_environment ON public.failure_alerts USING btree (environment_id);

CREATE TABLE IF NOT EXISTS public.failure_emails (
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
    CONSTRAINT failure_emails_pkey PRIMARY KEY (id),
    CONSTRAINT failure_emails_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS ix_failure_emails_alert ON public.failure_emails USING btree (alert_id);

CREATE INDEX IF NOT EXISTS ix_failure_emails_user ON public.failure_emails USING btree (user_id);

CREATE TABLE IF NOT EXISTS public.failure_email_opt_outs (
    user_id uuid NOT NULL,
    workflow_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT failure_email_opt_outs_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE,
    CONSTRAINT failure_email_opt_outs_workflow_id_fkey FOREIGN KEY (workflow_id) REFERENCES public.workflows(id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_failure_email_opt_outs_all ON public.failure_email_opt_outs USING btree (user_id) WHERE (workflow_id IS NULL);

CREATE UNIQUE INDEX IF NOT EXISTS uq_failure_email_opt_outs_workflow ON public.failure_email_opt_outs USING btree (user_id, workflow_id) WHERE (workflow_id IS NOT NULL);

CREATE INDEX IF NOT EXISTS ix_failure_email_opt_outs_workflow ON public.failure_email_opt_outs USING btree (workflow_id);

CREATE TABLE IF NOT EXISTS public.refused_addresses (
    user_id uuid NOT NULL,
    address_hash character varying(64) NOT NULL,
    refused_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT refused_addresses_pkey PRIMARY KEY (user_id),
    CONSTRAINT refused_addresses_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE
);
