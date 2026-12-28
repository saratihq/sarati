-- 093 — `workflows.template_slug`: the template a workflow was first saved from, written once; its example start and first Run's words are found by it.
-- `composer_threads.draft_id`: the unsaved workflow a chat is about, so two of them no longer share one; NULL in the one chat from before.
-- The index keeps its name: an earlier release's 007 makes its own only where none of that name is, and would fail on a person's second chat.
-- Idempotent: db:migrate re-runs every file.

ALTER TABLE public.workflows ADD COLUMN IF NOT EXISTS template_slug character varying(80);
ALTER TABLE public.composer_threads ADD COLUMN IF NOT EXISTS draft_id uuid;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes
     WHERE schemaname = 'public' AND indexname = 'uq_composer_threads_user_scratch' AND indexdef LIKE '%draft_id%'
  ) THEN
    DROP INDEX IF EXISTS public.uq_composer_threads_user_scratch;
    CREATE UNIQUE INDEX uq_composer_threads_user_scratch
        ON public.composer_threads (user_key, COALESCE(draft_id::text, '')) WHERE workflow_id IS NULL;
  END IF;
END $$;
