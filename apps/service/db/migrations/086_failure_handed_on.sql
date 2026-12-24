-- 086 — what a failed step handed on where its run went on from it: its error, and the answer an AI Agent had until then, as the steps
-- after it read them. NULL for a step that ended its run, and for one recorded before this file.
-- Made only while missing, so a re-run waits on no writer.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'runtime_run_steps' AND column_name = 'handed_on') THEN
    ALTER TABLE public.runtime_run_steps ADD COLUMN handed_on json;
  END IF;
END $$;
