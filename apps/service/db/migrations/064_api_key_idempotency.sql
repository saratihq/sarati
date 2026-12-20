-- 064 — an API key keeps the SHA-256 of the `Idempotency-Key` its create carried (`api_keys.idempotency_key_hash`), one key to each per
-- user (`uq_api_keys_user_idempotency_key`): a create sent again with it is refused `answer_shown_once` however late it comes, and
-- `POST /api/api-keys/revoke-by-idempotency-key` revokes exactly the key it made. Nothing is backfilled: nothing an earlier release
-- kept ties a key to the Idempotency-Key that made it. The column and the index are added only while missing, so a re-run waits on
-- no writer and changes nothing.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'api_keys' AND column_name = 'idempotency_key_hash') THEN
    ALTER TABLE public.api_keys ADD COLUMN idempotency_key_hash character varying(64);
  END IF;
  IF to_regclass('public.uq_api_keys_user_idempotency_key') IS NULL THEN
    CREATE UNIQUE INDEX uq_api_keys_user_idempotency_key ON public.api_keys USING btree (user_id, idempotency_key_hash)
      WHERE (idempotency_key_hash IS NOT NULL);
  END IF;
END $$;
