-- 077 — half an emoji or a NUL in a recorded event becomes U+FFFD: Postgres stores either in `json` and then fails on every read into that row, so
-- one such event stopped every account deletion. It runs before 081, whose indexes read into the payload.
-- Idempotent: db:migrate re-runs every file, and a repaired row no longer matches; `\u` alone, which few events hold, rules out the others cheaply.
-- A repair marks the whole pairs first and then replaces every half left: looking back from each one instead takes minutes where there are thousands.
-- U+FFFD stands here as itself: a database in SQL_ASCII refuses any statement that names it by number.

DO $$
DECLARE
  -- The escape of a NUL, or of half a pair the other half doesn't follow or come before; one behind an odd backslash is text that spells it, and stays.
  broken CONSTANT text := '(?<!\\)((?:\\\\)*)\\u(?:0000|d[89ab][0-9a-f]{2}(?!\\ud[c-f][0-9a-f]{2})'
    || '|(?<![^\\](?:\\\\)*\\ud[89ab][0-9a-f]{2}\\u)d[c-f][0-9a-f]{2})';
BEGIN
  UPDATE public.domain_events
     SET payload = replace(replace(regexp_replace(regexp_replace(replace(payload::text, '\\', '\u005c'),
           '\\u(d[89ab][0-9a-f]{2})\\u(d[c-f][0-9a-f]{2})', '\\U\1\\U\2', 'gi'),
           '\\u(?:0000|[dD][89a-fA-F][0-9a-fA-F]{2})', '�', 'g'), '\U', '\u'), '\u005c', '\\')::json
   WHERE payload::text LIKE '%\\u%' AND payload::text ~* broken;
END $$;
