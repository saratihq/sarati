-- 085 — whether a shared workspace's owners or admins turned its agents off: each is refused from its next request, and
-- works again once they are turned on, since nothing of it is deleted. On from the start, and a personal workspace has
-- no such switch. Made only while missing, so a re-run takes no lock and changes nothing.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'organizations' AND column_name = 'agents_paused') THEN
    ALTER TABLE public.organizations
      ADD COLUMN agents_paused boolean DEFAULT false NOT NULL,
      ADD CONSTRAINT organizations_agents_paused_check CHECK (NOT (is_personal AND agents_paused));
  END IF;
END $$;
