-- 056 — a password is guessed only so often and checked against breached ones (constitution rows 20, 29 and 31): `sign_in_failures`
-- counts a mailbox's wrong passwords under an HMAC of the mailbox, never an address, and holds when its password sign-in is
-- paused; `users.password_checked_at` is when the account's password was last checked against the breached list;
-- `email_challenges.requester` is an HMAC of the network a challenge was begun from, so its sends and guesses count against that
-- network's budget for the mailbox. The table and its index are created and the columns added only while missing, so a re-run
-- changes nothing.

CREATE TABLE IF NOT EXISTS public.sign_in_failures (
    key_hash bytea NOT NULL,
    failures smallint NOT NULL,
    window_started_at timestamp with time zone NOT NULL,
    paused_until timestamp with time zone,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT sign_in_failures_pkey PRIMARY KEY (key_hash),
    CONSTRAINT sign_in_failures_key_check CHECK (octet_length(key_hash) = 32),
    CONSTRAINT sign_in_failures_failures_check CHECK (failures >= 1)
);

CREATE INDEX IF NOT EXISTS ix_sign_in_failures_updated_at ON public.sign_in_failures USING btree (updated_at);

ALTER TABLE public.users ADD COLUMN IF NOT EXISTS password_checked_at timestamp with time zone;

ALTER TABLE public.email_challenges ADD COLUMN IF NOT EXISTS requester bytea;
