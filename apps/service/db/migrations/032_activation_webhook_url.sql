-- 032 — an activation records the intake URL a provider was told to deliver to, so a changed URL registers again.
-- A live webhook carries over the URL its registration record already holds, so 032 re-registers nothing recorded; a row
-- with no such record keeps NULL and is registered once more. Idempotent: db:migrate re-runs every file.

ALTER TABLE runtime_trigger_activations ADD COLUMN IF NOT EXISTS webhook_url text;

-- Half an emoji or a NUL in a registration, which the read below and every other fails on, becomes U+FFFD, as in 077. What a poll has seen stays as
-- its app sent it: changed, it would no longer match, and its event would start a second run. So the read below looks inside a registration only.
UPDATE runtime_activation_store
   SET value = replace(replace(regexp_replace(regexp_replace(replace(value::text, '\\', '\u005c'),
         '\\u(d[89ab][0-9a-f]{2})\\u(d[c-f][0-9a-f]{2})', '\\U\1\\U\2', 'gi'),
         '\\u(?:0000|[dD][89a-fA-F][0-9a-fA-F]{2})', '�', 'g'), '\U', '\u'), '\u005c', '\\')::json
 WHERE key = 'webhook.registration' AND value::text LIKE '%\\u%' AND value::text ~* '(?<!\\)((?:\\\\)*)\\u(?:0000|d[89ab][0-9a-f]{2}(?!\\ud[c-f][0-9a-f]{2})|(?<![^\\](?:\\\\)*\\ud[89ab][0-9a-f]{2}\\u)d[c-f][0-9a-f]{2})';

UPDATE runtime_trigger_activations a
   SET webhook_url = s.value ->> 'webhookUrl',
       materialized = a.materialized || jsonb_build_object('webhookUrl', s.value ->> 'webhookUrl')
  FROM runtime_activation_store s
 WHERE s.activation_id = a.id
   AND s.key = 'webhook.registration'
   AND a.kind = 'registered_webhook'
   AND a.webhook_url IS NULL
   AND a.materialized IS NOT NULL
   AND NOT (a.materialized ? 'webhookUrl')
   AND CASE WHEN s.key = 'webhook.registration' THEN s.value ->> 'webhookUrl' END IS NOT NULL;
