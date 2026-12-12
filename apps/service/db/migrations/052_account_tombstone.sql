-- 052 — account deletion (constitution row 29): a deleted account stays a tombstone under its id (`users.deleted_at`), keeping the addresses its
-- single sign-on was linked at until its finish scrubs them (`users.former_emails`), and a version names the
-- account that saved it (`workflow_versions.author_id`), so its author text can be scrubbed by id, never by name. Each column and its index is
-- added only while the column is missing, so a re-run reads the catalog, takes no lock and changes nothing. The backfill runs once, in the branch
-- that adds author_id: a version takes the one current member of its workflow's workspace whose name is its author; any other stays unset, counted.

DO $$
DECLARE
  unmatched bigint;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'deleted_at') THEN
    ALTER TABLE public.users ADD COLUMN deleted_at timestamp with time zone;
    CREATE INDEX ix_users_deleted ON public.users USING btree (deleted_at) WHERE deleted_at IS NOT NULL;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'former_emails') THEN
    ALTER TABLE public.users ADD COLUMN former_emails text[];
  END IF;

  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'workflow_versions' AND column_name = 'author_id') THEN
    ALTER TABLE public.workflow_versions ADD COLUMN author_id uuid;
    ALTER TABLE public.workflow_versions
      ADD CONSTRAINT workflow_versions_author_id_fkey FOREIGN KEY (author_id) REFERENCES public.users(id);
    CREATE INDEX ix_workflow_versions_author_id ON public.workflow_versions USING btree (author_id) WHERE author_id IS NOT NULL;

    UPDATE public.workflow_versions v
       SET author_id = (SELECT m.user_id FROM public.org_members m JOIN public.users u ON u.id = m.user_id
                         WHERE m.org_id = w.org_id AND u.name = v.author)
      FROM public.workflows w
     WHERE w.id = v.workflow_id AND v.author IS NOT NULL
       AND (SELECT count(*) FROM public.org_members m JOIN public.users u ON u.id = m.user_id
             WHERE m.org_id = w.org_id AND u.name = v.author) = 1;

    SELECT count(*) INTO unmatched FROM public.workflow_versions WHERE author IS NOT NULL AND author_id IS NULL;
    IF unmatched > 0 THEN
      RAISE WARNING '052 matched no single member of its workspace to the author of % version(s); if that author deletes their account, those versions keep the author text', unmatched;
    END IF;
  END IF;
END $$;
