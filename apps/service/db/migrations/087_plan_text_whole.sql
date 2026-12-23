-- 087 — half an emoji or a NUL in a recorded run's plan becomes U+FFFD, as 077 does for events: the run page and the list of waiting runs read the
-- steps' names inside it, and one such plan failed them. No query reads inside a run's other JSON, so that stays as it was written.
-- The index holds only the plans to repair, so neither a later db:migrate nor the start-up check reads every run.
-- Idempotent: db:migrate re-runs every file, and a repaired row no longer matches.

CREATE INDEX IF NOT EXISTS ix_runtime_runs_plan_broken ON public.runtime_runs (id)
 WHERE plan::text LIKE '%\\u%' AND plan::text ~* '(?<!\\)((?:\\\\)*)\\u(?:0000|d[89ab][0-9a-f]{2}(?!\\ud[c-f][0-9a-f]{2})|(?<![^\\](?:\\\\)*\\ud[89ab][0-9a-f]{2}\\u)d[c-f][0-9a-f]{2})';

UPDATE public.runtime_runs
   SET plan = regexp_replace(plan::text, '(?<!\\)((?:\\\\)*)\\u(?:0000|d[89ab][0-9a-f]{2}(?!\\ud[c-f][0-9a-f]{2})|(?<![^\\](?:\\\\)*\\ud[89ab][0-9a-f]{2}\\u)d[c-f][0-9a-f]{2})', '\1�', 'gi')::json
 WHERE plan::text LIKE '%\\u%' AND plan::text ~* '(?<!\\)((?:\\\\)*)\\u(?:0000|d[89ab][0-9a-f]{2}(?!\\ud[c-f][0-9a-f]{2})|(?<![^\\](?:\\\\)*\\ud[89ab][0-9a-f]{2}\\u)d[c-f][0-9a-f]{2})';
