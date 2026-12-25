-- 089 — which step of a run answered whoever waits for it: the `step_key` of its Reply step, whose output is the answer.
-- NULL for a run no Reply step has answered.
-- Made only while missing, so a re-run waits on no writer.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'runtime_runs' AND column_name = 'answered_by') THEN
    ALTER TABLE public.runtime_runs ADD COLUMN answered_by varchar(500);
  END IF;
END $$;
