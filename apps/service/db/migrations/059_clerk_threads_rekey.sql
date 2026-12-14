-- 059 — composer threads belong to the account's own id: one keyed by a subject the account stored in users.clerk_user_id (Clerk's, or the
-- retired token sign-in's) moves to users.id, which every session now carries. Where the account already has a thread for the same canvas,
-- the one updated last stays, though never an empty one over one with messages, and the other goes with its events. A thread no account
-- names is left alone. Idempotent: a re-run finds none.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.composer_threads t JOIN public.users u ON t.user_key = u.clerk_user_id) THEN
    RETURN;
  END IF;
  LOCK TABLE public.composer_threads IN SHARE ROW EXCLUSIVE MODE;

  DELETE FROM public.composer_threads loser
   USING public.users u, public.composer_threads winner
   WHERE u.clerk_user_id IS NOT NULL
     AND loser.user_key IN (u.clerk_user_id, u.id::text)
     AND winner.user_key IN (u.clerk_user_id, u.id::text)
     AND winner.user_key <> loser.user_key
     AND winner.workflow_id IS NOT DISTINCT FROM loser.workflow_id
     AND (winner.last_seq > 0, winner.updated_at, winner.user_key = u.id::text)
       > (loser.last_seq > 0, loser.updated_at, loser.user_key = u.id::text);

  UPDATE public.composer_threads t
     SET user_key = u.id::text
    FROM public.users u
   WHERE t.user_key = u.clerk_user_id;
END $$;
