# Working in this repo

Sarati is a build-and-run automation platform whose differentiator is **native version control for
workflows** — branching, three-way merge, reviews, environment promotion — on its own execution
engine. Steps run on exactly two rails: the first-party Actions SDK (in-process) and Composio
(managed-auth broker).

## Source of truth

The code always wins. Never state what is built, done or remaining from a document or from memory —
read the current code first, and say so plainly when something written disagrees with it rather than
following either silently.

## The vault — invariants that must survive

Every load-bearing invariant has **one definition site** and a **named guarding test**, enforced by
`apps/service/test/invariants.e2e-spec.ts` and the `moat-*` dependency-cruiser rules.

Before touching `src/ir`, `src/compiler`, `src/workflows` or `src/environments` (all under
`apps/service/`): read the constitution,
[`apps/service/src/domain/README.md`](apps/service/src/domain/README.md). Never re-declare a vault
constant, and never re-answer "did the content change?" locally — the server's answer is
`computeDiff`, the client's is `irContentKey`.

**A red invariant test means the change is wrong, or it is deliberately amending the constitution and
has to say so. Never edit the test to make it pass.**

## How to work

- Discuss before building. Implement incrementally. Test every scenario before moving on.
- Nothing is done until it is **live-verified end to end** against the real thing — not compiled, not
  unit-mocked. Report per-item proof honestly; fewer and real beats many and assumed.
- Fix every lint, type and test error you touch. "Pre-existing" is not an excuse.
- One branch at a time; bundle related work into a single verified commit.
- Config burden lives in adapter code, never in user-facing configuration.
- Never recommend a patch, workaround or limitation where a correct fix exists.

## Comments: default to NONE

Only where the code cannot say it itself — a non-obvious constraint, an invariant reference,
fail-open vs fail-closed — and then **one line**. No rationale essays, no history, no restating the
code, no owner or date stamps. Reasoning belongs in the pull request, not in a comment. JSDoc only on
exported symbols and type fields, one line each.

## Persisted identifiers

These strings are written into saved data, issued tokens, live cookies or the database itself.
**Renaming one is a data migration — never a find-and-replace, and never part of a rebrand.**

- Node types (`orchestr:agent`, `orchestr:code`, `orchestr:if`, `orchestr:respond`, …) and the `orchestr_actions`
  catalog — in every saved workflow document.
- A Reply step's kind `reply` — in `runtime_runs.plan`, the DBOS arguments of every run of one and
  `runtime_run_steps.kind` — and `runtime_runs.answered_by`, the key of the step that answered: with either
  renamed, a run that has answered would answer again.
- The `orchestr:local` session issuer — in every issued local-session token — and its `method`
  (`password` | `oidc`) and `idp` claims, which decide whether a session still works after the
  sign-in configuration changes.
- The sign-in callback paths `/auth/oidc/callback`, `/auth/google/callback` and `/auth/github/callback`
  — registered as the redirect URI at every operator's identity provider, Google client and GitHub
  OAuth App; renaming one breaks sign-in on every install.
- The issuers Google and GitHub identities and sessions are stored under (`https://accounts.google.com`,
  `https://github.com`) and a GitHub identity's subject, its numeric user id — in `user_identities` and
  every session's `idp` claim; changing either orphans every account connected there.
- The `oidc_login_states.provider` values (`oidc`, `google`, `github`) — in the database and its check
  constraint — and the browser keys `sarati:oidc-pending`, `sarati:provider-callback` and
  `sarati:connect-offer`, which a sign-in under way reads back on its callback, on a reload of it and
  in Settings.
- The `orchestr_local_session` cookie and the `orchestr-oauth` `postMessage` type — renaming either
  signs users out or breaks the connect popup mid-flight.
- The `--orchestr-*` CSS custom properties — the client's token names.
- The `{{$account.*}}` reference and its field names (`email`, `handle`, `id`, `name`) — in every
  saved workflow that uses them.
- The `auth_sessions.state` values `active`, `pending_second_factor` and `earlier_release`, and the
  column default `earlier_release` — in every session row; a default this build accepts lets a
  rolled-back release's sessions skip two-step.
- The TOTP parameters (SHA-1, 6 digits, 30 seconds, an RFC 4648 base32 secret) — in every enrolled
  authenticator app.
- The backup-code format (16 base32 characters, read upper case without spaces or hyphens) and its
  stored hash input `sha256('backup.' + user_id + '.' + code)` — changing either voids every code.
- The HKDF info strings `sarati:second-factor-failures` — the key of every account's wrong-code count at
  sign-in — and `sarati:session-failures` — the key of what each signed-in session got wrong,
  a provider's sessions of one account together for passwords.
- The events `user.two_step_enabled`, `user.two_step_disabled` (with `via` `user` or `operator`)
  and `user.backup_codes_regenerated` — in `domain_events`.
- The events `user.signed_in` (`signed_in_at`, `method`, `issuer`, `second_factor` `totp` or
  `backup_code`), `user.session_revoked` (`reason`, `sessions`, `signed_in_at`),
  `user.sign_in_paused` (`factor` `password` or `second_factor`, `paused_until`) and
  `user.confirm_paused` (the same two, `signed_in_at` and `issuer`), with the `count` and `last_at` of a row a
  day shares; and `agent.connected`, `agent.disconnected`, `api_key.created` and
  `api_key.revoked`, their `name`, `user_id`, `scopes` and `client_id`, their `reason` (`holder`,
  `agent`, `code_reused`, `token_reused`, `expired`, `operator`, `membership_ended`, and `admin`, an owner or
  admin of a team workspace ending somebody's agent there), the `actor_type` `api_key` and `agent`, and the `credential_id` of what either
  did — in `domain_events`. The trim and the daily count find the first four by name.
- The form a team workspace's API key, agent code and agent tokens are stored in, the first 64 hex characters of
  their SHA-512, and a personal workspace's, their SHA-256 — in `api_keys.key_hash`, `agent_grants.code_hash` and
  `agent_tokens.token_hash`. Changing either voids every one, and a team workspace's stored as a SHA-256 would work
  on a release that can't turn its agents off.
- The event `connection.key_replaced` (`app`, `environments`, `same_account`) and its subject type `connection` — in
  `domain_events` of every workspace whose environments used the connection.
- The mark of a refused key (`connection_id`, `key_revision`, `trouble` `refused` or `unreadable`, `note`) and its name
  `refused_key` — in `runtime_run_steps`, in an activation's `fault` and in the recorded refusal of a step of every
  in-flight run: who is told whose key it was is decided from it at each reading.
- The columns `connections.key_revision` and `account_revision`, `runtime_trigger_activations.key_revision` and
  `trigger_retired_webhooks.refused_key_revision` — counts compared with one another: setting one back leaves a
  webhook on a key that is gone, or starts a trigger's events anew.
- The scope names of a team workspace's keys and agents (`workflow:view`, `workflow:propose`,
  `workflow:call`, `run:preview`, `connection:list`, `connection:use`) — in `api_keys.scopes` and
  `agent_grants.scopes` of each. A release before them must know none of the names, so that such a key can do
  nothing there.
- The `runtime_runs.started_by_kind` values `person`, `api_key` and `agent` — in every run one of them started
  since migration 080, and in its check constraint: which runs a team workspace's agent sees and what a branch
  test takes as its input both read them.
- The same three as `made_by_kind` in `workflow_versions`, `workflow_reviews` and `review_comments` — in every
  version, review and comment made since migration 081, and in each table's check constraint. A row from before
  it holds none, which reads as unknown and never as `person`.
- What `idempotency_keys.made_by` holds: the id of the person, the key or the agent's connection that sent the
  request, so a key gets back only its own answers.
- The `sarati_refresh` cookie, its value format `<session id>.<secret>` and its path
  `/api/auth/session`, and the `sid` claim of an access token — renaming any signs everyone out.
- The `auth_sessions.revoked_reason` values and the `reverify` purpose of `oidc_login_states` — in
  the database and its check constraints.
- The `method` a `user.provisioned` event records (`password`, `oidc`, `google`, `github`) — in
  `domain_events.payload` of every account's first event — and the `user.adopted` event type, which
  nothing writes now but older instances' `domain_events` still hold.
- The `users.clerk_user_id` column and its `ix_users_clerk_user_id` index — the subject Clerk or the
  retired token sign-in stored, which `sarati-link-sso`, account deletion and migration 059 read — and
  the `…@users.clerk.local` placeholder addresses Clerk-made accounts hold, which the boot notice counts.
- The `email_challenges.purpose` values (`sign_up`, `password_reset`, `email_change`) — in the
  database and its check constraint — and the HKDF info `sarati:email-code`, which keys every code
  stored there; renaming it fails every code already sent.
- The run-limit metric names (`run.steps`, `run.loop_rounds`, `run.active_seconds`,
  `workspace.running_runs`, `workspace.unfinished_runs`) — what an `ee/` provider answers, the three
  `run.*` ones keys of every budgeted run's DBOS arguments and `runtime_runs.limits`; their operator
  variables (`RUN_MAX_STEPS`, …) in every install's `.env`; and `RUN_LIMIT_PREFIX`
  (`Run limit reached: `), which keeps a run a limit ended final.
- The `nameBasedId` namespace and derivation (`apps/service/src/database/ids.ts`) and what a trigger
  run is named by (a poll's or registered webhook's: the activation id, its `admission.epoch` store
  value and the event's key; a Composio delivery's: the activation id and its `webhook-id`) — in every
  keyed trigger run's id; changing any of them runs a resent delivery again.
- The `orchestr:timer:` waiting-topic prefix — in `runtime_run_steps.waiting_topic`, the run's kept
  `runtime_runs.waiting_topic` slot, and the DBOS recv topic of every in-flight timed wait.
- The delivery topic `orchestr:wait:<step key>` — in `runtime_run_steps.delivery_topic` and the DBOS
  recv topic of an in-flight wait another wait on its topic can be parked beside; the whole format, not
  just the prefix, since a decision already sent to the old spelling is never received under a new one.
- The `sharedTopicsByStep` field of the durable workflow's checkpointed args, and what
  `waitsRoutedByStep` answers for a plan that carries it — the field is absent on every run started
  before it existed, which keeps those runs receiving on each wait's authored topic, and changing the
  answer for a given plan moves in-flight receives, so it needs a new field.
- The `skippedStepsFirst` field of the durable workflow's checkpointed args — absent on every run started before
  skipped steps settled first, which keeps those runs settling each as its turn comes; a run read by the other rule
  goes another way than its history, and may do a step twice.
- The `traceparent` field of the durable workflow's checkpointed args and its W3C form
  (`00-<trace id>-<span id>-0<0|1>`) — in every run a request started while tracing was on; a change
  takes an in-flight run out of its request's trace.
- The claim key `<scoped run id>|<step key>|<waiting_since ISO>` — in `dbos.notifications.message_uuid`
  of every claimed decision, and sent again until its run takes it; a different key lands a second copy.
- The sub-workflow charge key `<scoped run id>|<step key>` — in `runtime_sub_workflow_charges.call_key` of every call an
  agent's step charged; a different key charges a call its step makes again after a crash a second time.
- The DBOS workflow names `orchestr.runPlan`, `orchestr.runPlan.v2` and `orchestr.runPlan.v3`, and the default DBOS application
  version `orchestr-1` — in `dbos.workflow_status` of every in-flight run; renaming any leaves those runs
  unrecoverable, and the reaper ends any of them holding a decision.
- The sequenced engine's op names and what it records under them — `step|<plan id>:<step key>` (an
  agent's `#<round>:model` and `:tool:<call id>` suffixes included), `wait|<step key>` recording
  `{ topic, deadline }`, `deadline|<step key>` recording `{ deadline, ms }`, `sched|<n>` recording
  `{ inFlight, settled }`, and the `StepBodyError` name a failed step's recorded error carries, with a
  refusal's `status` and `details` — in `dbos.operation_outputs` of every in-flight `orchestr.runPlan.v2`
  run, whose replay checks each name
  and reads each shape; a change needs a new workflow name.
- What that error says in `sent` of what its step sent (`nothing`, `refused`, `unanswered`) — in
  `dbos.operation_outputs` of every run kept. Absent, or `unanswered`, it may have worked, which is also
  what a run from before v0.2.44 says; no replay reads it, and running the run again does.
- The `takenOver` field of the durable workflow's checkpointed args, its shape (`TakenOver`) and the op keys in it (a step's
  key, an agent's `#<round>:model` and `:tool:<call id>`, `wait|<step key>`, `deadline|<step key>`) — in every
  `orchestr.runPlan.v3` run, which answers those ops from it and is itself read when it is run again; a v3 run
  otherwise records what a v2 run does.
- `runtime_runs.again_of`, a scoped run id, and the shape of `runtime_runs.start_data` (`scope`, `pins`) — in every run
  that was run again, and in every run refused before it began.
- An error lane's step path `<path><source id>#error/` — in `runtime_run_steps.step_key`, the
  `orchestr:wait:` topic of a wait inside a lane, and every op name of an in-flight
  `orchestr.runPlan.v2` run.
- The slug of every template shipped (its directory's name under `apps/service/data/templates`) — in
  `workflows.template_slug` of each workflow saved from it since migration 093; renaming or reusing one changes what
  the first real Run of those workflows says and starts with, and so does a changed start event or step id under the
  same slug: either needs a new one.
- The `workflows.source` value `example` and the `example: true` mark in `domain_events.payload` — the
  first is how a person's example is found again, so renaming it makes everyone a second one; the
  second keeps examples out of our counts.

The user-visible product name is Sarati and is free to change. None of the above is user-visible except
the reserved topic prefixes `orchestr:timer:` and `orchestr:wait:`, which the docs name as reserved and
which must not be renamed either.

## Working on the UI

One primary action per screen; real loading, empty and error states, not just the happy path;
keyboard-accessible; match existing tokens — `apps/client/src/app/globals.css` is the token source,
and a token that is not in it does not exist.

Next.js here has breaking changes from what you remember: read the relevant guide in
`node_modules/next/dist/docs/` before writing framework code.

**JSX copy gotcha (swc #11568, unfixed in Next 16.2.x):** in a multi-line JSX text run containing an
HTML entity (`&apos;`, `&rarr;`, …), SWC drops a same-line boundary space after an inline element or
expression — `…{provider} account…` renders as `claudeaccount`. Write those boundaries as an explicit
`{" "}`, and check suspect copy in the rendered DOM rather than by eye.

## The gate

**You are the gate.** `pnpm check` (lint + format + typecheck + depcruise + test + e2e) green from
the repo root before every merge — the same command CI is configured to run, so a branch you never
ran green is unverified whatever a check mark says. If `main` is red, fix it, don't inherit it.

Sonar-level hygiene: low complexity, no duplication, no dead code, no swallowed errors. A behaviour
change carries a live test, not a unit mock.

The service's e2e suite needs its Postgres up; setup is in
[CONTRIBUTING.md](CONTRIBUTING.md#getting-set-up).

Running the e2e suite from a git worktree collects **zero** tests and exits 1, because
`apps/service/test/jest-e2e.json` ignores `/.claude/` to stop the main checkout collecting worktree
copies. From a worktree, inside `apps/service`:
`pnpm exec jest --config test/jest-e2e.json --testPathIgnorePatterns=/node_modules/`.

## Commits

Prefix is exactly one of `feat` / `chore` / `fix` (optional scope); everything else — `test`, `docs`,
`refactor` — maps onto `chore`. Subject is **one line**, no body. The `Co-Authored-By:` trailer is
the only allowed footer. Delete the branch on merge.
