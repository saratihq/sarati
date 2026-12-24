-- 081 — who made a version, a review and a comment: a person, or the key or agent that acted for them, by the name it
-- had then and, for an agent, its client id. Empty on a row from before this, whose maker nobody recorded. A run keeps
-- the name of the key or agent that started it beside the kind and id 080 gave it, since an agent's row goes when it is
-- disconnected. Deleting an account takes off everything that says which key or agent it was, found through the five
-- indexes. Made only while missing, so a re-run takes no lock and changes nothing.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'workflow_versions_made_by_check') THEN
    ALTER TABLE public.workflow_versions
      ADD COLUMN IF NOT EXISTS made_by_kind character varying(20),
      ADD COLUMN IF NOT EXISTS made_by_name character varying(120),
      ADD COLUMN IF NOT EXISTS made_by_client_id character varying(2048),
      ADD CONSTRAINT workflow_versions_made_by_check CHECK (
        (made_by_kind IS NULL OR made_by_kind IN ('person', 'api_key', 'agent'))
        AND (COALESCE(made_by_kind, 'person') <> 'person' OR (made_by_name IS NULL AND made_by_client_id IS NULL)));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'workflow_reviews_made_by_check') THEN
    ALTER TABLE public.workflow_reviews
      ADD COLUMN IF NOT EXISTS made_by_kind character varying(20),
      ADD COLUMN IF NOT EXISTS made_by_name character varying(120),
      ADD COLUMN IF NOT EXISTS made_by_client_id character varying(2048),
      ADD CONSTRAINT workflow_reviews_made_by_check CHECK (
        (made_by_kind IS NULL OR made_by_kind IN ('person', 'api_key', 'agent'))
        AND (COALESCE(made_by_kind, 'person') <> 'person' OR (made_by_name IS NULL AND made_by_client_id IS NULL)));
    CREATE INDEX IF NOT EXISTS ix_workflow_reviews_named_maker
        ON public.workflow_reviews USING btree (author_id) WHERE COALESCE(made_by_name, made_by_client_id) IS NOT NULL;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'review_comments_made_by_check') THEN
    ALTER TABLE public.review_comments
      ADD COLUMN IF NOT EXISTS made_by_kind character varying(20),
      ADD COLUMN IF NOT EXISTS made_by_name character varying(120),
      ADD COLUMN IF NOT EXISTS made_by_client_id character varying(2048),
      ADD CONSTRAINT review_comments_made_by_check CHECK (
        (made_by_kind IS NULL OR made_by_kind IN ('person', 'api_key', 'agent'))
        AND (COALESCE(made_by_kind, 'person') <> 'person' OR (made_by_name IS NULL AND made_by_client_id IS NULL)));
    CREATE INDEX IF NOT EXISTS ix_review_comments_named_maker
        ON public.review_comments USING btree (author_id) WHERE COALESCE(made_by_name, made_by_client_id) IS NOT NULL;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'runtime_runs' AND column_name = 'started_by_name') THEN
    ALTER TABLE public.runtime_runs ADD COLUMN IF NOT EXISTS started_by_name character varying(120);
    CREATE INDEX IF NOT EXISTS ix_runtime_runs_named_starter
        ON public.runtime_runs USING btree (user_id) WHERE started_by_kind <> 'person' AND started_by_id <> user_id;
    CREATE INDEX IF NOT EXISTS ix_domain_events_named_actor
        ON public.domain_events USING btree (actor_user_id)
        WHERE CASE WHEN actor_type IN ('api_key', 'agent') THEN payload ->> 'credential_id' END IS NOT NULL;
    CREATE INDEX IF NOT EXISTS ix_domain_events_named_credential
        ON public.domain_events USING btree ((payload ->> 'user_id'))
        WHERE type IN ('agent.connected', 'agent.disconnected', 'api_key.created', 'api_key.revoked')
          AND subject_id IS NOT NULL;
  END IF;
END $$;
