-- 087 — half an emoji or a NUL in a recorded run's plan becomes U+FFFD, as 077 does for events: the run page and the list of waiting runs read the
-- steps' names inside it, and one such plan failed them. No query reads inside a run's other JSON, so that stays as it was written.
-- The index holds only the plans to repair, so neither a later db:migrate nor the start-up check reads every run.
-- Idempotent: db:migrate re-runs every file, and a repaired row no longer matches.

CREATE INDEX IF NOT EXISTS ix_runtime_runs_plan_broken ON public.runtime_runs (id)
 WHERE plan::text LIKE '%\\u%' AND plan::text ~* '(?<!\\)((?:\\\\)*)\\u(?:0000|d[89ab][0-9a-f]{2}(?!\\ud[c-f][0-9a-f]{2})|(?<![^\\](?:\\\\)*\\ud[89ab][0-9a-f]{2}\\u)d[c-f][0-9a-f]{2})';

UPDATE public.runtime_runs
   SET plan = replace(replace(regexp_replace(regexp_replace(replace(plan::text, '\\', '\u005c'),
         '\\u(d[89ab][0-9a-f]{2})\\u(d[c-f][0-9a-f]{2})', '\\U\1\\U\2', 'gi'),
         '\\u(?:0000|[dD][89a-fA-F][0-9a-fA-F]{2})', '�', 'g'), '\U', '\u'), '\u005c', '\\')::json
 WHERE plan::text LIKE '%\\u%' AND plan::text ~* '(?<!\\)((?:\\\\)*)\\u(?:0000|d[89ab][0-9a-f]{2}(?!\\ud[c-f][0-9a-f]{2})|(?<![^\\](?:\\\\)*\\ud[89ab][0-9a-f]{2}\\u)d[c-f][0-9a-f]{2})';
