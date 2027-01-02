-- 091 — a failed run run again. `runtime_runs.again_of` is the id of the run the new one runs again; no foreign key, so the earlier run can
-- still be deleted. One new run per earlier run: one that did nothing itself lets go of it. `runtime_runs.start_data` is what a run refused before it
-- started would have started with: no durable record holds it. One that was to run another again keeps only that one's id there.
-- `runtime_run_steps.taken_over` marks a step whose result is the earlier run's.
-- Made only while missing, so a re-run waits on no writer.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'runtime_runs' AND column_name = 'again_of') THEN
    ALTER TABLE public.runtime_runs ADD COLUMN again_of varchar(200);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'runtime_runs' AND column_name = 'start_data') THEN
    ALTER TABLE public.runtime_runs ADD COLUMN start_data json;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'runtime_run_steps' AND column_name = 'taken_over') THEN
    ALTER TABLE public.runtime_run_steps ADD COLUMN taken_over boolean DEFAULT false NOT NULL;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_runtime_runs_again_of ON public.runtime_runs USING btree (again_of)
  WHERE again_of IS NOT NULL;
