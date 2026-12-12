-- 055 — an emailed code proves one mailbox once (constitution row 31): `email_challenges` holds a pending sign-up, never an account,
-- with the HMAC of the code it emailed, the mailbox it went to, when each of its codes was sent and each guess made, and when it stops
-- working. The table and its indexes are created only while missing, so a re-run changes nothing. A table an earlier build of 055
-- made, with no `mailbox`, gains it: its rows, pending sign-ups that last 30 minutes, are deleted, and its index by address goes.

CREATE TABLE IF NOT EXISTS public.email_challenges (
    id uuid NOT NULL,
    purpose character varying(16) NOT NULL,
    email character varying(320) NOT NULL,
    mailbox character varying(320) NOT NULL,
    user_id uuid,
    name character varying(80),
    hashed_password character varying(255),
    invite_token character varying(80),
    code_hash character varying(64),
    sent_at timestamp with time zone[] DEFAULT ARRAY[now()] NOT NULL,
    guessed_at timestamp with time zone[] DEFAULT '{}'::timestamp with time zone[] NOT NULL,
    sends smallint GENERATED ALWAYS AS (cardinality(sent_at)) STORED,
    attempts smallint GENERATED ALWAYS AS (cardinality(guessed_at)) STORED,
    last_sent_at timestamp with time zone GENERATED ALWAYS AS (sent_at[cardinality(sent_at)]) STORED,
    expires_at timestamp with time zone NOT NULL,
    consumed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT email_challenges_pkey PRIMARY KEY (id),
    CONSTRAINT email_challenges_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE,
    CONSTRAINT email_challenges_purpose_check CHECK (purpose IN ('sign_up', 'password_reset', 'email_change')),
    CONSTRAINT email_challenges_email_check CHECK (email = lower(email)),
    CONSTRAINT email_challenges_counts_check CHECK (attempts >= 0 AND sends >= 1),
    CONSTRAINT email_challenges_consumed_check CHECK (consumed_at IS NULL OR (code_hash IS NULL AND hashed_password IS NULL))
);

ALTER TABLE public.email_challenges ADD COLUMN IF NOT EXISTS mailbox character varying(320);
DELETE FROM public.email_challenges WHERE mailbox IS NULL;
ALTER TABLE public.email_challenges ALTER COLUMN mailbox SET NOT NULL;
DROP INDEX IF EXISTS public.ix_email_challenges_email_created;

CREATE INDEX IF NOT EXISTS ix_email_challenges_mailbox_created ON public.email_challenges USING btree (mailbox, created_at);
CREATE INDEX IF NOT EXISTS ix_email_challenges_created_at ON public.email_challenges USING btree (created_at);
