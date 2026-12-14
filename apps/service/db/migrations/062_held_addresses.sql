-- 062 — `held_addresses` (constitution row 29): a row each time an email change, single sign-on or `sarati-link-sso --move` takes a
-- confirmed address from a live account (when, by the app's clock under the admission lock), and, for the boot's yield of an account
-- made before the keeper took the mailbox or at a time unknown, an empty one at the moment before that taking, when that taking is
-- known (`held_from` = `held_until`), so it holds no record; a deletion takes the address out only of the records made while the
-- account held it. A deletion's finish, which deletes the account's rows, first sets `succeeded` on every other account's row of an
-- address that ended before one of the account's own ends of it (a row of its own, or its deletion when its mark found confirmed the
-- address it still holds), so that holding still ends at its row.
-- Nothing is backfilled: an address left before this keeps the bound upgrades.md gives it. The table and its indexes are created only
-- while the table is missing, so a re-run reads the catalog, takes no lock and changes nothing.

DO $$
BEGIN
  IF to_regclass('public.held_addresses') IS NULL THEN
    CREATE TABLE public.held_addresses (
        id uuid NOT NULL,
        user_id uuid NOT NULL,
        email character varying(320) NOT NULL,
        held_from timestamp with time zone,
        held_until timestamp with time zone NOT NULL,
        succeeded boolean DEFAULT false NOT NULL,
        CONSTRAINT held_addresses_pkey PRIMARY KEY (id),
        CONSTRAINT held_addresses_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE,
        CONSTRAINT held_addresses_email_check CHECK (email = lower(email)),
        CONSTRAINT held_addresses_span_check CHECK (held_from <= held_until)
    );
    CREATE INDEX ix_held_addresses_email ON public.held_addresses USING btree (email, held_until);
    CREATE INDEX ix_held_addresses_user_id ON public.held_addresses USING btree (user_id);
  END IF;
END $$;
