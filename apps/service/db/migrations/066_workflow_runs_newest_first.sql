-- 066 — a workflow's runs, newest first: the Runs list reads every run of a workflow in the workspace, not one person's,
-- so it needs them in order. The index covers what the one on `workflow_id` alone did and replaces it, made before that
-- one is dropped. Idempotent: db:migrate re-runs every file.

CREATE INDEX IF NOT EXISTS ix_runtime_runs_workflow_started
    ON public.runtime_runs USING btree (workflow_id, started_at DESC);
DROP INDEX IF EXISTS public.ix_runtime_runs_workflow;
