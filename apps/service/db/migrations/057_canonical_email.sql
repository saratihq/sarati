-- 057 — one account per mailbox on an instance open to sign-up (constitution row 20): `canonical_email` reads the address an account holds,
-- spelled as `heldAddress` spells it, as the mailbox it delivers to — lower case, a `+tag` dropped from the local part, and for Gmail every
-- dot dropped and googlemail.com read as gmail.com — and `ix_users_canonical_email` finds the live, confirmed account at one. It is not
-- unique: accounts an instance made before it opened may already share a mailbox, so the upgrade keeps every one of them, and an admission
-- asks under `7302` instead. An emailed code's mailbox is `canonical_email` of the address as mail is delivered to it (row 31), so a
-- challenge an earlier version keyed by that address is keyed again. `oidc_login_states.bot_token`, `bot_check_key` and `bot_verdict` keep
-- the bot check a Google or GitHub sign-in began with — its token, the idempotency key Cloudflare is asked under as the sign-in starts, and
-- Cloudflare's verdict — which only a sign-in that would make an account reads. The function is replaced with the same body, the index
-- created and each column added only while missing, and a mailbox keyed again only while it differs, so a re-run changes nothing.

CREATE OR REPLACE FUNCTION public.canonical_email(address text) RETURNS text
    LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
    AS $$
SELECT CASE WHEN parts.domain IS NULL THEN lower(address)
            WHEN parts.domain IN ('gmail.com', 'googlemail.com') THEN replace(parts.local, '.', '') || '@gmail.com'
            ELSE parts.local || '@' || parts.domain END
  FROM (SELECT regexp_replace(lower(substring(address FROM '^(.*)@')), '^([^+]+)\+.*$', '\1') AS local,
               lower(substring(address FROM '@([^@]*)$')) AS domain) AS parts
$$;

CREATE INDEX IF NOT EXISTS ix_users_canonical_email ON public.users USING btree (public.canonical_email((email)::text))
    WHERE ((deleted_at IS NULL) AND email_verified);

UPDATE public.email_challenges SET mailbox = public.canonical_email(mailbox)
 WHERE mailbox IS DISTINCT FROM public.canonical_email(mailbox);

ALTER TABLE public.oidc_login_states ADD COLUMN IF NOT EXISTS bot_token text,
    ADD COLUMN IF NOT EXISTS bot_check_key uuid,
    ADD COLUMN IF NOT EXISTS bot_verdict character varying(12)
        CONSTRAINT oidc_login_states_bot_verdict_check CHECK (bot_verdict IN ('passed', 'failed', 'unavailable'));
