-- 063 — an account an invite opened while the instance sent no mail holds its address vouched, not confirmed (`users.email_vouched`,
-- constitution row 20), one live account to an address (`ix_users_vouched_email`). A vouch beside a confirmation, or on a tombstone,
-- which only an earlier release can leave after going back, is ended. Nothing is backfilled: every account from before keeps its
-- address confirmed. The column and the index are added only while missing, so a re-run waits on no writer and changes nothing.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'email_vouched') THEN
    ALTER TABLE public.users ADD COLUMN email_vouched boolean NOT NULL DEFAULT false;
  END IF;
  UPDATE public.users SET email_vouched = false WHERE email_vouched AND (email_verified OR deleted_at IS NOT NULL);
  IF to_regclass('public.ix_users_vouched_email') IS NULL THEN
    CREATE UNIQUE INDEX ix_users_vouched_email ON public.users USING btree (lower((email)::text))
      WHERE (email_vouched AND (deleted_at IS NULL));
  END IF;
END $$;
