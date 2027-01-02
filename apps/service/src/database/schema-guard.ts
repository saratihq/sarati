import { Inject, Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { Pool } from 'pg';

import { PG_POOL } from './tokens';

const AGENT_SIGN_IN_COLUMNS = [
  ...['client_id', 'client_name', 'redirect_uris', 'secret_hash', 'granted_at', 'created_at'].map(
    (c) => `agent_oauth_clients.${c}`,
  ),
  ...[
    'handle_hash',
    'client_id',
    'client_name',
    'redirect_uri',
    'state',
    'code_challenge',
    'resource',
    'expires_at',
    'created_at',
  ].map((c) => `agent_oauth_requests.${c}`),
  ...[
    'id',
    'user_id',
    'org_id',
    'client_id',
    'client_name',
    'scopes',
    'resource',
    'redirect_uri',
    'code_challenge',
    'code_hash',
    'code_expires_at',
    'code_redeemed_at',
    'last_used_at',
    'created_at',
  ].map((c) => `agent_grants.${c}`),
  ...['token_hash', 'grant_id', 'kind', 'expires_at', 'used_at', 'successor_sealed', 'created_at'].map(
    (c) => `agent_tokens.${c}`,
  ),
];

/**
 * Boot-time schema canaries so a database behind the code fails fast. Every new file in
 * db/migrations/ MUST add one canary here probing the artifact it creates.
 */
export const CANARIES: Array<{ migration: string; probe: string }> = [
  {
    migration: '001_connection_env_clusters.sql',
    probe:
      "SELECT 1 FROM information_schema.columns WHERE table_name='connections' AND column_name='environment'",
  },
  {
    migration: '002_run_environment.sql',
    probe:
      "SELECT 1 FROM information_schema.columns WHERE table_name='runtime_runs' AND column_name='environment'",
  },
  {
    migration: '004_connection_health.sql',
    probe:
      "SELECT 1 FROM information_schema.columns WHERE table_name='connections' AND column_name='status_reason'",
  },
  {
    migration: '005_env_promotion_pointers.sql',
    probe: "SELECT 1 FROM information_schema.tables WHERE table_name='workflow_env_pointers'",
  },
  {
    migration: '006_environments.sql',
    probe: "SELECT 1 FROM information_schema.tables WHERE table_name='environments'",
  },
  {
    migration: '008_production_rename.sql',
    // Data canary: a lingering is_prod row still NAMED 'prod' means 008 never ran.
    probe: "SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM environments WHERE is_prod AND lower(name)='prod')",
  },
  {
    migration: '007_composer_threads.sql',
    probe: "SELECT 1 FROM information_schema.tables WHERE table_name='composer_threads'",
  },
  {
    migration: '009_trigger_activations.sql',
    probe: "SELECT 1 FROM information_schema.tables WHERE table_name='runtime_trigger_activations'",
  },
  {
    migration: '010_drop_engine_layer.sql',
    // A DROP canary: the engine_type column still present means 010 never ran.
    probe:
      "SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='workflows' AND column_name='engine_type')",
  },
  {
    migration: '011_run_step_pinned.sql',
    probe:
      "SELECT 1 FROM information_schema.columns WHERE table_name='runtime_run_steps' AND column_name='pinned'",
  },
  {
    migration: '012_run_step_continued.sql',
    probe:
      "SELECT 1 FROM information_schema.columns WHERE table_name='runtime_run_steps' AND column_name='continued'",
  },
  {
    migration: '013_run_step_attempts.sql',
    probe:
      "SELECT 1 FROM information_schema.columns WHERE table_name='runtime_run_steps' AND column_name='attempts'",
  },
  {
    migration: '014_drop_legacy_triggers.sql',
    // A DROP canary: the legacy runtime_triggers table still present means 014 never ran.
    probe: "SELECT 1 WHERE to_regclass('public.runtime_triggers') IS NULL",
  },
  {
    migration: '015_review_test.sql',
    probe:
      "SELECT 1 FROM information_schema.columns WHERE table_name='runtime_runs' AND column_name='review_id'",
  },
  {
    migration: '016_connections_fks.sql',
    probe:
      "SELECT 1 FROM information_schema.table_constraints WHERE table_name='connections' AND constraint_name='connections_org_id_fkey' AND constraint_type='FOREIGN KEY'",
  },
  {
    migration: '017_webhook_secrets.sql',
    probe: "SELECT 1 FROM information_schema.tables WHERE table_name='webhook_trigger_secrets'",
  },
  {
    migration: '018_run_dry_run.sql',
    probe:
      "SELECT 1 FROM information_schema.columns WHERE table_name='runtime_runs' AND column_name='dry_run'",
  },
  {
    migration: '019_byo_oauth_client.sql',
    probe:
      "SELECT 1 FROM information_schema.columns WHERE table_name='connections' AND column_name='oauth_client'",
  },
  {
    migration: '020_composio_trigger_instance.sql',
    probe:
      "SELECT 1 FROM information_schema.columns WHERE table_name='runtime_trigger_activations' AND column_name='composio_trigger_instance_id'",
  },
  {
    migration: '021_run_step_ref_warnings.sql',
    probe:
      "SELECT 1 FROM information_schema.columns WHERE table_name='runtime_run_steps' AND column_name='warnings'",
  },
  {
    migration: '022_composio_webhook_deliveries.sql',
    probe: "SELECT 1 FROM information_schema.tables WHERE table_name='composio_webhook_deliveries'",
  },
  {
    migration: '023_platform_secrets.sql',
    probe: "SELECT 1 FROM information_schema.tables WHERE table_name='platform_secrets'",
  },
  {
    migration: '024_sub_workflow_runs.sql',
    probe:
      "SELECT 1 FROM information_schema.columns WHERE table_name='runtime_runs' AND column_name='parent_run_id'",
  },
  {
    migration: '025_composio_auth_config_project.sql',
    probe: "SELECT 1 FROM pg_constraint WHERE conname='composio_auth_configs_project_pkey'",
  },
  {
    migration: '026_connection_account.sql',
    probe:
      "SELECT 1 FROM information_schema.columns WHERE table_name='connections' AND column_name='account_checked_at'",
  },
  {
    migration: '027_review_test_results.sql',
    probe: "SELECT 1 FROM information_schema.tables WHERE table_name='review_test_results'",
  },
  {
    migration: '028_runtime_run_org.sql',
    probe:
      "SELECT 1 FROM information_schema.columns WHERE table_name='runtime_runs' AND column_name='org_id'",
  },
  {
    migration: '029_review_approval_version.sql',
    probe:
      "SELECT 1 FROM information_schema.columns WHERE table_name='review_approvals' AND column_name='source_version_id'",
  },
  {
    migration: '030_activation_materialized.sql',
    probe:
      "SELECT 1 FROM information_schema.columns WHERE table_name='runtime_trigger_activations' AND column_name='materialized'",
  },
  {
    migration: '031_trigger_retired_webhooks.sql',
    probe: "SELECT 1 FROM information_schema.tables WHERE table_name='trigger_retired_webhooks'",
  },
  {
    migration: '032_activation_webhook_url.sql',
    probe:
      "SELECT 1 FROM information_schema.columns WHERE table_name='runtime_trigger_activations' AND column_name='webhook_url'",
  },
  {
    migration: '033_run_step_waits.sql',
    probe:
      "SELECT 1 FROM information_schema.columns WHERE table_name='runtime_run_steps' AND column_name='resumed_at'",
  },
  {
    migration: '037_env_pointer_unique.sql',
    probe: "SELECT 1 FROM pg_indexes WHERE indexname='uq_workflow_env_pointers_workflow_env'",
  },
  {
    migration: '038_run_step_decider.sql',
    probe:
      "SELECT 1 FROM information_schema.columns WHERE table_name='runtime_run_steps' AND column_name='decided_by'",
  },
  {
    migration: '039_run_step_resumed_backfill.sql',
    probe: "SELECT 1 FROM pg_indexes WHERE indexname='ix_runtime_run_steps_resumed'",
  },
  {
    migration: '040_run_sub_workflow_charges.sql',
    probe:
      "SELECT 1 FROM information_schema.columns WHERE table_name='runtime_sub_workflow_charges' AND column_name='lineage'",
  },
  {
    migration: '041_activation_held.sql',
    probe:
      "SELECT 1 FROM information_schema.columns WHERE table_name='runtime_trigger_activations' AND column_name='held'",
  },
  {
    migration: '042_org_default_environments.sql',
    probe:
      "SELECT 1 FROM information_schema.columns WHERE table_name='organizations' AND column_name='environments_seeded_at'",
  },
  {
    migration: '043_sso_sign_in.sql',
    probe:
      "SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='users' AND column_name='email_verified' AND to_regclass('public.user_identities') IS NOT NULL AND to_regclass('public.ix_oidc_login_states_expires_at') IS NOT NULL AND to_regclass('public.ix_users_confirmed_email') IS NOT NULL AND to_regclass('public.ix_users_email') IS NULL",
  },
  {
    migration: '044_personal_org_single_member.sql',
    probe:
      "SELECT 1 FROM pg_constraint WHERE conname='organizations_personal_owner_member_fkey' AND to_regclass('public.uq_org_members_personal_org') IS NOT NULL AND EXISTS (SELECT 1 FROM pg_constraint WHERE conname='organizations_personal_owner_check' AND contype='t') AND EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='org_members_claim_personal_org')",
  },
  {
    migration: '045_composio_delivery_admitted.sql',
    probe:
      "SELECT 1 FROM information_schema.columns WHERE table_name='composio_webhook_deliveries' AND column_name='admitted_at'",
  },
  {
    migration: '046_api_keys_pinned.sql',
    probe:
      "SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='api_keys' AND column_name='org_id' AND is_nullable='NO'",
  },
  {
    migration: '047_composio_usage.sql',
    probe:
      "SELECT 1 FROM pg_constraint WHERE conname='composio_usage_month_start' AND to_regclass('public.composio_usage') IS NOT NULL",
  },
  {
    migration: '048_run_limits.sql',
    probe:
      "SELECT 1 FROM information_schema.columns WHERE table_name='runtime_runs' AND column_name='active_since' AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='runtime_runs' AND column_name='steps_used') AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='runtime_runs' AND column_name='limits') AND EXISTS (SELECT 1 FROM pg_indexes WHERE indexname='ix_runtime_runs_workspace_unfinished') AND EXISTS (SELECT 1 FROM pg_indexes WHERE indexname='ix_runtime_run_steps_open')",
  },
  {
    migration: '049_webhook_secret_production.sql',
    // Data canary: a workspace workflow's secret kept for no environment means 049 never ran.
    probe:
      'SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM webhook_trigger_secrets s JOIN workflows w ON w.id = s.workflow_id WHERE s.environment_id IS NULL AND w.org_id IS NOT NULL)',
  },
  {
    migration: '050_orgless_workflows_to_personal_workspace.sql',
    // Data canary: a workflow in no workspace whose owner has a personal one means 050 never ran.
    probe:
      'SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM workflows w JOIN organizations o ON o.personal_owner_id = w.user_id WHERE w.org_id IS NULL)',
  },
  {
    migration: '051_run_history_retention.sql',
    probe:
      "SELECT 1 FROM pg_indexes WHERE indexname='ix_runtime_runs_ended_roots' AND EXISTS (SELECT 1 FROM pg_indexes WHERE indexname='ix_runtime_runs_samples')",
  },
  {
    migration: '052_account_tombstone.sql',
    probe:
      "SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='users' AND column_name='deleted_at' AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='users' AND column_name='former_emails') AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='workflow_versions' AND column_name='author_id')",
  },
  {
    migration: '053_stranded_decision_error.sql',
    // Data canary: an ended run whose error still names who decided means 053 never ran.
    probe:
      "SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM runtime_runs WHERE status = 'error' AND error LIKE 'Decided by %, but the run could not resume to take the decision — run it again')",
  },
  {
    migration: '054_auth_sessions.sql',
    probe:
      "SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='auth_sessions' AND column_name='previous_authenticated_at' AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='oidc_login_states' AND column_name='session_id') AND EXISTS (SELECT 1 FROM pg_constraint WHERE conname='oidc_login_states_purpose_check' AND pg_get_constraintdef(oid) LIKE '%reverify%')",
  },
  {
    migration: '055_email_challenges.sql',
    probe:
      "SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='email_challenges' AND column_name='mailbox'",
  },
  {
    migration: '056_password_protection.sql',
    probe:
      "SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='sign_in_failures' AND column_name='paused_until' AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='users' AND column_name='password_checked_at') AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='email_challenges' AND column_name='requester')",
  },
  {
    migration: '057_canonical_email.sql',
    probe:
      "SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname='ix_users_canonical_email' AND indexdef LIKE '%canonical_email%' AND (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='oidc_login_states' AND column_name IN ('bot_token', 'bot_check_key', 'bot_verdict')) = 3",
  },
  {
    migration: '058_sign_in_providers.sql',
    probe:
      "SELECT 1 FROM pg_constraint WHERE conname='oidc_login_states_provider_check' AND conrelid=to_regclass('public.oidc_login_states') AND EXISTS (SELECT 1 FROM pg_constraint WHERE conname='auth_sessions_revoked_reason_check' AND pg_get_constraintdef(oid) LIKE '%provider_disconnected%' AND pg_get_constraintdef(oid) LIKE '%password_reset%') AND (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='oidc_login_states' AND column_name IN ('spent_at', 'opened_session_id')) = 2",
  },
  {
    migration: '059_clerk_threads_rekey.sql',
    // Data canary: a thread keyed by the subject an account stored means 059 never ran; one no account names never stops boot.
    probe:
      'SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM composer_threads t JOIN users u ON t.user_key = u.clerk_user_id)',
  },
  {
    migration: '060_two_step.sql',
    probe:
      "SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='user_backup_codes' AND column_name='used_at' AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='auth_sessions' AND column_name='pending_address') AND EXISTS (SELECT 1 FROM pg_constraint WHERE conname='auth_sessions_state_check' AND conrelid=to_regclass('public.auth_sessions')) AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='auth_sessions' AND column_name='state' AND column_default LIKE '%earlier_release%')",
  },
  {
    migration: '061_email_held_at_mark.sql',
    probe:
      "SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='users' AND column_name='email_held_at_mark'",
  },
  {
    migration: '062_held_addresses.sql',
    probe:
      "SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='held_addresses' AND column_name='succeeded'",
  },
  {
    migration: '063_email_vouched.sql',
    probe:
      "SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='users' AND column_name='email_vouched' AND EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname='ix_users_vouched_email')",
  },
  {
    migration: '064_api_key_idempotency.sql',
    probe:
      "SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='api_keys' AND column_name='idempotency_key_hash' AND EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname='uq_api_keys_user_idempotency_key')",
  },
  {
    migration: '065_agent_sign_in.sql',
    probe: `SELECT 1 FROM pg_constraint WHERE conname = 'agent_tokens_grant_id_fkey' AND EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'agent_grants_membership_fkey') AND (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public' AND table_name || '.' || column_name IN (${AGENT_SIGN_IN_COLUMNS.map((c) => `'${c}'`).join(', ')})) = ${AGENT_SIGN_IN_COLUMNS.length}`,
  },
  {
    migration: '066_workflow_runs_newest_first.sql',
    probe:
      "SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname='ix_runtime_runs_workflow_started'",
  },
  {
    migration: '073_instance_state.sql',
    probe:
      "SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='instance_state' AND column_name='unsettled_starts'",
  },
  {
    migration: '074_workspace_vars.sql',
    probe:
      "SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='runtime_runs' AND column_name='called_vars'",
  },
  {
    migration: '076_unclean_ends.sql',
    probe: "SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname='ix_runtime_run_steps_struck'",
  },
  {
    migration: '077_event_text_whole.sql',
    // Data canary: an event that holds half an emoji or a NUL means 077 never ran; it looks for just what 077 repairs.
    probe: String.raw`SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM domain_events WHERE payload::text LIKE '%\\u%' AND payload::text ~* '(?<!\\)((?:\\\\)*)\\u(?:0000|d[89ab][0-9a-f]{2}(?!\\ud[c-f][0-9a-f]{2})|(?<![^\\](?:\\\\)*\\ud[89ab][0-9a-f]{2}\\u)d[c-f][0-9a-f]{2})')`,
  },
  {
    migration: '079_failure_emails.sql',
    probe:
      "SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname='ix_runtime_runs_failures_uncounted' AND (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name || '.' || column_name IN ('failure_alerts.next_email_at', 'failure_emails.settled_at', 'failure_email_opt_outs.workflow_id', 'refused_addresses.refused_at')) = 4",
  },
  {
    migration: '080_team_credentials.sql',
    probe:
      "SELECT 1 FROM pg_constraint WHERE conname='api_keys_membership_fkey' AND EXISTS (SELECT 1 FROM pg_constraint WHERE conname='runtime_runs_started_by_check') AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='idempotency_keys' AND column_name='made_by')",
  },
  {
    migration: '081_made_by.sql',
    probe:
      "SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='runtime_runs' AND column_name='started_by_name' AND (SELECT count(*) FROM pg_constraint WHERE conname IN ('workflow_versions_made_by_check', 'workflow_reviews_made_by_check', 'review_comments_made_by_check')) = 3",
  },
  {
    migration: '082_approved_as_nobody_else_could.sql',
    probe:
      "SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='review_approvals' AND column_name='nobody_else_could'",
  },
  {
    migration: '083_trigger_trouble.sql',
    probe:
      "SELECT 1 WHERE (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name || '.' || column_name IN ('runtime_trigger_activations.fault', 'failure_alerts.trigger_ended_at', 'failure_emails.trigger_trouble')) = 3",
  },
  {
    migration: '084_trigger_waiting_events.sql',
    probe:
      "SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname='ix_trigger_waiting_events_connection'",
  },
  {
    migration: '085_agents_paused.sql',
    probe:
      "SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='organizations' AND column_name='agents_paused' AND EXISTS (SELECT 1 FROM pg_constraint WHERE conname='organizations_agents_paused_check')",
  },
  {
    migration: '086_failure_handed_on.sql',
    probe:
      "SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='runtime_run_steps' AND column_name='handed_on'",
  },
  {
    migration: '087_plan_text_whole.sql',
    // Data canary, read off the index 087 makes: it holds just the plans 087 repairs.
    probe: String.raw`SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname='ix_runtime_runs_plan_broken' AND NOT EXISTS (SELECT 1 FROM runtime_runs WHERE plan::text LIKE '%\\u%' AND plan::text ~* '(?<!\\)((?:\\\\)*)\\u(?:0000|d[89ab][0-9a-f]{2}(?!\\ud[c-f][0-9a-f]{2})|(?<![^\\](?:\\\\)*\\ud[89ab][0-9a-f]{2}\\u)d[c-f][0-9a-f]{2})')`,
  },
  {
    migration: '088_workflow_switch.sql',
    probe:
      "SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname='ix_domain_events_switched_off' AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='workflows' AND column_name='switched_off_at')",
  },
  {
    migration: '089_run_answered_by.sql',
    probe:
      "SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='runtime_runs' AND column_name='answered_by'",
  },
  {
    migration: '090_key_revision.sql',
    probe:
      "SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='runtime_run_steps' AND column_name='refused_key'",
  },
  {
    migration: '091_run_again.sql',
    probe: "SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname='uq_runtime_runs_again_of'",
  },
  {
    migration: '093_template_and_draft_chat.sql',
    probe:
      "SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname='uq_composer_threads_user_scratch' AND indexdef LIKE '%draft_id%' AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='workflows' AND column_name='template_slug')",
  },
];

/**
 * Migrations that leave nothing on a current database to probe, so a canary is impossible rather
 * than merely absent. Only ever add one whose artifact a LATER migration removes.
 */
export const NO_SURVIVING_ARTIFACT: ReadonlySet<string> = new Set([
  // 003 alters `runtime_triggers`, which 014 drops; canary 014 asserts that end state instead.
  '003_trigger_environment.sql',
]);

@Injectable()
export class SchemaGuard implements OnApplicationBootstrap {
  private readonly logger = new Logger(SchemaGuard.name);

  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async onApplicationBootstrap(): Promise<void> {
    const missing: string[] = [];
    for (const { migration, probe } of CANARIES) {
      const res = await this.pool.query(probe);
      if (res.rowCount === 0) missing.push(migration);
    }
    if (missing.length > 0) {
      this.logger.error(
        `Database schema is behind the code — missing artifacts from: ${missing.join(', ')}. ` +
          'Run `pnpm db:migrate` (idempotent) against this DATABASE_URL, then start the service again.',
      );
      throw new Error('schema out of date — run pnpm db:migrate');
    }
  }
}
