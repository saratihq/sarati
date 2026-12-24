-- 080 — what a key or an agent in a shared workspace needs of the database. An API key names its holder's membership of
-- the workspace it acts in, as an agent's grant does (065), so it goes when that membership goes; one whose holder is no
-- member there is deleted, and each live one named in a WARNING. A run names who started it: a person, or the key or
-- agent that acted for them; empty for a trigger's, and for one from before this. No foreign key there, since a run
-- outlives the key that started it. A kept answer to an Idempotency-Key names who sent the request, so a key gets back
-- only its own; empty for one an earlier release kept. Made only while missing, so a re-run takes no lock and changes nothing.

DO $$
DECLARE
  r record;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'api_keys_membership_fkey') THEN
    LOCK TABLE public.org_members, public.api_keys IN SHARE ROW EXCLUSIVE MODE;
    FOR r IN
      DELETE FROM public.api_keys k USING public.users u
       WHERE u.id = k.user_id
         AND NOT EXISTS (SELECT 1 FROM public.org_members m WHERE m.org_id = k.org_id AND m.user_id = k.user_id)
      RETURNING k.id, k.name, k.prefix, u.email, k.org_id,
                k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at >= now()) AS live
    LOOP
      IF r.live THEN
        RAISE WARNING '080 deleted API key % (%, %…) of %: they are not a member of its workspace %',
          r.name, r.id, r.prefix, r.email, r.org_id;
      END IF;
    END LOOP;
    CREATE INDEX IF NOT EXISTS ix_api_keys_membership ON public.api_keys USING btree (org_id, user_id);
    ALTER TABLE ONLY public.api_keys
      ADD CONSTRAINT api_keys_membership_fkey FOREIGN KEY (org_id, user_id)
      REFERENCES public.org_members(org_id, user_id) ON DELETE CASCADE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'runtime_runs_started_by_check') THEN
    ALTER TABLE public.runtime_runs
      ADD COLUMN IF NOT EXISTS started_by_kind character varying(20),
      ADD COLUMN IF NOT EXISTS started_by_id uuid,
      ADD CONSTRAINT runtime_runs_started_by_check CHECK (
        (started_by_kind IS NULL) = (started_by_id IS NULL)
        AND (started_by_kind IS NULL OR started_by_kind IN ('person', 'api_key', 'agent')));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'idempotency_keys' AND column_name = 'made_by') THEN
    ALTER TABLE public.idempotency_keys ADD COLUMN IF NOT EXISTS made_by uuid;
  END IF;
END $$;
