---
title: API keys
description: Mint a scoped key, use it as a bearer token, revoke it.
---

API keys authenticate scripts, CI and MCP clients. They are scoped, and the scopes are enforced on
every request.

## Mint one

**Settings → Keys → API keys**. A key acts as you until it is revoked, so if you last signed in more than
10 minutes ago, Sarati asks you to [confirm it's you](/operate/users/#confirming-its-you) first. Over
the API it takes a signed-in session's token, never another key:

```bash
curl -X POST http://localhost:8080/api/api-keys \
  -H "Authorization: Bearer $SESSION_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"name":"Docs read-only","scopes":["workflow:read","run:execute"]}'
```

A session last confirmed more than 10 minutes ago is refused with `403` and `reauth_required`. It
confirms first with `POST /api/auth/session/reverify` and `{"password": "…"}`, then mints with the
token that answer returns, since a token from before the confirmation still counts as unconfirmed.
An account without a password confirms through the provider it signs in with, in Settings. With
[two-step verification](/operate/users/#two-step-verification) on, it confirms only with
`{"totp": "123456"}` or `{"backup_code": "…"}`, and a password answers `409`
`reverify_with_second_factor`.

Keys made before two-step verification was turned on keep working, as every key does until it is
revoked: turning it on signs devices out, not keys. Revoke any you no longer recognise.

The plaintext key comes back **once**, prefixed `ork_`. It is never shown again — store it when you
create it or mint a new one. A retry sent with the same `Idempotency-Key` doesn't show it again
either, and never makes a second key, however late it comes: it answers `409` `answer_shown_once`.
One sent while the first is still being answered gets `409` `idempotency_in_progress`; send it again
in a moment.

A key whose answer you lost is revoked by the `Idempotency-Key` its create carried — exactly that
key, never another with the same name:

```bash
curl -X POST http://localhost:8080/api/api-keys/revoke-by-idempotency-key \
  -H "Authorization: Bearer $SESSION_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"idempotency_key":"…"}'
```

It answers `{"status":"revoked"}`, or `{"status":"none"}` when that create made no key, or its key is
already revoked. Then mint a new one. Settings and **Connect your AI assistant** do this for you when a
connection drops mid-create.

## Scopes

Grant the fewest that work. The settings screen names them in plain English; the API uses the
scope strings.

| In Settings | Scope |
|---|---|
| Read workflows | `workflow:read` |
| Create and edit workflows | `workflow:write` |
| Publish, promote and merge, and switch a workflow on or off | `workflow:deploy` |
| [Dry runs](/build/testing/#the-whole-workflow) — reads run for real | `run:dry` |
| Run for real | `run:execute` |
| Call published workflows | `workflow:invoke` |
| See connected accounts | `connection:read` |
| Manage connected accounts | `connection:write` |
| Manage your provider keys (Composio, Anthropic) | `org:manage` |

<img class="shot shot-dark" src="/shots/api-keys-dark.webp" alt="The API keys panel: name, scope checkboxes, and existing keys showing only their prefix." />
<img class="shot shot-light" src="/shots/api-keys-light.webp" alt="The API keys panel: name, scope checkboxes, and existing keys showing only their prefix." />

Loading a step's dropdown from a connected account, or asking an app again which account a connection
is (`GET /api/connections/<id>/account?refresh=1`), sends requests on that account, so it takes
`connection:write`; with only `connection:read` a key reads what was last stored.

A key with `workflow:write` but not `workflow:deploy` can create a workflow (`POST /api/deploy`); it
is saved as a draft, and goes live when someone who may publish publishes it.

Asking whether an environment's accounts can run a workflow
(`GET /api/workflows/<id>/environments/<environment id>/readiness`) reads accounts, so it takes
`connection:read` as well as `workflow:read`.

Testing a branch under an environment takes `workflow:deploy` as well as `run:execute` — the same
as promoting there, since it runs the branch on that environment's accounts. On Default,
`run:execute` is enough.

The list shows each key's **prefix only** — never the key itself — with its scopes and last use.

`key:manage` is deliberately **not grantable** — a key cannot mint another key. Listing keys with a
key returns `403`.

## Use it

```bash
curl -H "Authorization: Bearer ork_…" http://localhost:8080/api/workflows
```

A missing scope is refused by name, so the fix is obvious:

```json
{"detail":"This API key is missing the \"workflow:write\" scope."}
```

A key acts only in the one workspace it is made for: your personal workspace. (In one you share, let
[an AI assistant sign in](/agents/team-workspaces/) instead.) A request with it acts
there, with or without `X-Org-Id`; one whose `X-Org-Id` names another workspace is refused, a team
organization you belong to included. That organization's workflows answer `404` as if they did not
exist, even ones you can open yourself. Its organization routes refuse, and so do creating an
organization and accepting an invite into one:

```json
{"detail":"This API key is scoped to a different organization"}
```

`GET /api/orgs` with a key lists only its workspace. So on a key, `org:manage` changes only your own
keys under **Settings → Keys → Provider keys**. Work in a team organization signed in.

An earlier version could leave a key with no workspace, reaching every one its owner belonged to.
Upgrading to v0.2.27 gives each such key its owner's personal workspace —
[what changes](/operate/upgrades/#every-api-key-acts-in-one-workspace). A workflow you made in no
workspace on an earlier version is out of a key's reach until v0.2.28 moves it into your personal
workspace — [what changes](/operate/upgrades/#a-workflow-in-no-workspace-moves-into-its-owners-personal-workspace).

## Revoke

```bash
curl -X DELETE http://localhost:8080/api/api-keys/<key-id>
```

Revocation is immediate. The list shows each key's prefix, scopes and last use, so an unused key is
easy to spot.
