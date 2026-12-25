-- 090 — how often a connection's pasted key was replaced, and which of its keys a trigger's webhook was registered with: where the two
-- differ, the webhook is registered again. 0 is the key a connection was made with, so 090 registers nothing again by itself.
-- Made only while missing, so a re-run waits on no writer.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'connections' AND column_name = 'key_revision') THEN
    ALTER TABLE public.connections ADD COLUMN key_revision integer DEFAULT 0 NOT NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'runtime_trigger_activations' AND column_name = 'key_revision') THEN
    ALTER TABLE public.runtime_trigger_activations ADD COLUMN key_revision integer DEFAULT 0 NOT NULL;
  END IF;
END $$;
