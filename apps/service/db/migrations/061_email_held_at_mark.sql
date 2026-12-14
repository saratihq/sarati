-- 061 — a deletion's mark keeps whether the account held its address confirmed (`users.email_held_at_mark`, constitution row 29), and
-- its finish takes that address out of other workspaces' records only then. A mark an earlier version made leaves it null, and its finish
-- takes the address out as that version did; nothing is backfilled. The column is added only while missing, so a re-run reads the
-- catalog, takes no lock and changes nothing.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'email_held_at_mark') THEN
    ALTER TABLE public.users ADD COLUMN email_held_at_mark boolean;
  END IF;
END $$;
