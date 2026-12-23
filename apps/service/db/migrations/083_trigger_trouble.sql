-- 083 — the emails that say a workflow's trigger stopped working. `runtime_trigger_activations.fault` holds what `last_error` is of
-- and since when, written with it by whatever fails; one from before is read as unknown until its next try. `trigger_trouble`
-- in `failure_alerts` is the last such trouble a workflow and environment were in, there still until `trigger_ended_at`, on the
-- same row as their failed runs, so both keep one pace; in `failure_emails` what the email said of it. A row can now be there
-- for its trigger alone, with no failed run. Each is made only while missing, so a re-run waits on no writer.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'runtime_trigger_activations' AND column_name = 'fault') THEN
    ALTER TABLE public.runtime_trigger_activations ADD COLUMN fault jsonb;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'failure_alerts' AND column_name = 'trigger_ended_at') THEN
    ALTER TABLE public.failure_alerts
      ADD COLUMN trigger_trouble jsonb,
      ADD COLUMN trigger_ended_at timestamp with time zone,
      ALTER COLUMN failures SET DEFAULT 0,
      ALTER COLUMN first_failed_at DROP NOT NULL,
      ALTER COLUMN last_failed_at DROP NOT NULL,
      ALTER COLUMN last_run_id DROP NOT NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'failure_emails' AND column_name = 'trigger_trouble') THEN
    ALTER TABLE public.failure_emails ADD COLUMN trigger_trouble jsonb;
  END IF;
END $$;
