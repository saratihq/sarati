-- 073 — the one row of what an instance keeps about itself: `unsettled_starts` counts the starts in a row that ended
-- before the service had been up for a minute. A start after one of those ends the largest unfinished runs when
-- together they hold more than it has memory for; one after a stop, or after a start that lasted, ends none. Idempotent.

CREATE TABLE IF NOT EXISTS public.instance_state (
    id boolean DEFAULT true NOT NULL,
    unsettled_starts integer DEFAULT 0 NOT NULL,
    CONSTRAINT instance_state_pkey PRIMARY KEY (id),
    CONSTRAINT instance_state_one_row_check CHECK (id)
);

INSERT INTO public.instance_state (id) VALUES (true) ON CONFLICT (id) DO NOTHING;
