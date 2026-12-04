-- 051 — run retention (constitution row 27): the scan for ended top-level runs, and the editor's sample a pass keeps and
-- `latestRunOutputs` reads; predicates spelled as the queries spell them. Idempotent: db:migrate re-runs every file.

CREATE INDEX IF NOT EXISTS ix_runtime_runs_ended_roots ON public.runtime_runs USING btree (finished_at, id)
    WHERE parent_run_id IS NULL AND status IN ('completed', 'error', 'cancelled');
CREATE INDEX IF NOT EXISTS ix_runtime_runs_samples
    ON public.runtime_runs USING btree (workflow_id, user_id, finished_at DESC NULLS LAST, id DESC)
    WHERE workflow_id IS NOT NULL AND status = 'completed' AND outputs IS NOT NULL;
