-- 088 — a workflow's on/off switch: since when it is switched off, for every environment; NULL while it is on. Who switched it is read from its last
-- `workflow.switched_off` event, which the index finds.
-- Idempotent: db:migrate re-runs every file.

ALTER TABLE public.workflows ADD COLUMN IF NOT EXISTS switched_off_at timestamp with time zone;

CREATE INDEX IF NOT EXISTS ix_domain_events_switched_off ON public.domain_events (subject_id, created_at DESC)
 WHERE type = 'workflow.switched_off';
