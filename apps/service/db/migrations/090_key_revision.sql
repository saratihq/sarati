-- 090 — how often a connection's pasted key was replaced, since which of its keys it has been the account it is now, and which of its keys
-- a trigger was set up with: a webhook made with an earlier key, or a trigger set up for an earlier account, is set up again. A webhook delete
-- its app refused notes the key it was refused with, and is asked again with a later one. A step that failed for a key notes which, for the
-- key's owner. 0 is the key a connection was made with, so 090 sets nothing up again by itself. Made only while missing, so a re-run waits on
-- no writer.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'connections' AND column_name = 'key_revision') THEN
    ALTER TABLE public.connections ADD COLUMN key_revision integer DEFAULT 0 NOT NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'connections' AND column_name = 'account_revision') THEN
    ALTER TABLE public.connections ADD COLUMN account_revision integer DEFAULT 0 NOT NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'runtime_trigger_activations' AND column_name = 'key_revision') THEN
    ALTER TABLE public.runtime_trigger_activations ADD COLUMN key_revision integer DEFAULT 0 NOT NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'trigger_retired_webhooks' AND column_name = 'refused_key_revision') THEN
    ALTER TABLE public.trigger_retired_webhooks ADD COLUMN refused_key_revision integer;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'runtime_run_steps' AND column_name = 'refused_key') THEN
    ALTER TABLE public.runtime_run_steps ADD COLUMN refused_key jsonb;
  END IF;
END $$;
