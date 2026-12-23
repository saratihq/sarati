-- 082 — whether an approval was given by somebody a rule stops, because it stopped everybody else who may approve as
-- well. Kept with the approval, since people come and go and it can't be worked out later. Made only while missing, so a
-- re-run takes no lock and changes nothing.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'review_approvals' AND column_name = 'nobody_else_could') THEN
    ALTER TABLE public.review_approvals ADD COLUMN nobody_else_could boolean DEFAULT false NOT NULL;
  END IF;
END $$;
