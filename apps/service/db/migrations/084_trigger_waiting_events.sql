-- 084 — what an app sent for a trigger while its workspace had no room for the run waits here until there is some, for a day at
-- most. `run_id` is made once, as the event is stored, and never worked out again, so no event runs twice. `event` is json, not
-- jsonb, which takes neither a NUL nor half an emoji; what is asked of it has columns of its own. `epoch` is the set-up the
-- trigger had as the event came, null while a new one is being made. `starting_at` marks one whose run is being admitted, as
-- the account `starting_as`. An event goes with its trigger, and with the connection it came through.

CREATE TABLE IF NOT EXISTS public.trigger_waiting_events (
    run_id uuid NOT NULL,
    seq bigint GENERATED ALWAYS AS IDENTITY,
    activation_id uuid NOT NULL,
    connection_id uuid,
    epoch text,
    event json NOT NULL,
    bytes integer NOT NULL,
    received_at timestamp with time zone DEFAULT now() NOT NULL,
    starting_at timestamp with time zone,
    starting_as uuid,
    CONSTRAINT trigger_waiting_events_pkey PRIMARY KEY (run_id),
    CONSTRAINT trigger_waiting_events_activation_id_fkey FOREIGN KEY (activation_id) REFERENCES public.runtime_trigger_activations(id) ON DELETE CASCADE,
    CONSTRAINT trigger_waiting_events_connection_id_fkey FOREIGN KEY (connection_id) REFERENCES public.connections(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS ix_trigger_waiting_events_activation ON public.trigger_waiting_events USING btree (activation_id, seq);

CREATE INDEX IF NOT EXISTS ix_trigger_waiting_events_connection ON public.trigger_waiting_events USING btree (connection_id);
