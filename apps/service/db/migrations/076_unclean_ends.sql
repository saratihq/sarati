-- 076 — which steps were running each time the service ended without being told to. `instance_state` numbers the starts
-- and names the last one that was told to stop; a step's row names the start it began in and how many such ends it was
-- running in, its strikes, after three of which it isn't run again; `given_up` says that it isn't, which a later round
-- of the same step is at its first. It also keeps how many of the step's tries failed and, while it waits for the next,
-- when that is due, so that they count over a restart. Idempotent.

ALTER TABLE public.instance_state ADD COLUMN IF NOT EXISTS starts bigint DEFAULT 0 NOT NULL;
ALTER TABLE public.instance_state ADD COLUMN IF NOT EXISTS told_to_stop bigint;

ALTER TABLE public.runtime_run_steps ADD COLUMN IF NOT EXISTS begun_in bigint;
ALTER TABLE public.runtime_run_steps ADD COLUMN IF NOT EXISTS strikes integer DEFAULT 0 NOT NULL;
ALTER TABLE public.runtime_run_steps ADD COLUMN IF NOT EXISTS given_up boolean DEFAULT false NOT NULL;
ALTER TABLE public.runtime_run_steps ADD COLUMN IF NOT EXISTS failed_tries integer DEFAULT 0 NOT NULL;
ALTER TABLE public.runtime_run_steps ADD COLUMN IF NOT EXISTS next_try_at timestamp with time zone;

CREATE INDEX IF NOT EXISTS ix_runtime_run_steps_struck
    ON public.runtime_run_steps USING btree (run_id) WHERE strikes > 0;
