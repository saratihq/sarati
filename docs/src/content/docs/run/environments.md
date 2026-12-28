---
title: Environments
description: Point each environment at its own version, with its own accounts and its own URLs.
---

An environment is a **pointer at one version**. Each workspace has its own environments, starting
with `production`, `staging` and `uat`. You add, rename and delete them under
**Integrations → Environments**; in an organization, owners and admins do. Promoting never creates
one.

`production` and `uat` cannot be renamed or deleted.

The workflow overview shows which version each environment is on, and whether the branch head has
moved past it:

<img class="shot shot-dark" src="/shots/env-rail-dark.webp" alt="A workflow overview with the runtime rail showing the live version and trigger state." />
<img class="shot shot-light" src="/shots/env-rail-light.webp" alt="A workflow overview with the runtime rail showing the live version and trigger state." />

## Promote

Promoting moves the pointer. Nothing is copied, and the version being promoted does not change.

```
POST /api/workflows/<id>/promote
{"environment_id":"5c1e0f3a-…","version_id":"40cb9926-…"}

{"status":"promoted","environment":"staging","version_number":1,"previous_version_number":null,"warnings":[]}
```

`environment_id` is the environment's `id` from `GET /api/environments`, listed with the
workflow's workspace in `X-Org-Id`, and a rename doesn't change it. You can name the environment instead —
`{"environment":"staging","version_id":"40cb9926-…"}` — in any letter case, and `prod` reaches
`production`. A name the workspace doesn't have is refused with `404` and the code
`environment_not_found`, and nothing is created:

> This workspace has no environment named 'qa' — create it under Integrations → Environments first

Two environments can sit on different versions of the same workflow at the same time, and each has
its own webhook URL:

```bash
curl -X POST http://localhost:8080/api/hooks/<id>/production   # runs v7 → 10 stories
```

```bash
curl -X POST http://localhost:8080/api/hooks/<id>/staging      # runs v1 → 7 stories
```

Same workflow. Same moment. Different versions, because the pointers differ.

## Who can promote

In an organization, only owners and admins promote, publish or un-promote — to any environment,
`production` included; in your personal workspace, you do. An API key needs the `workflow:deploy`
scope. A member is refused, naming the environment:

> Only owners and admins can move the 'staging' pointer in an organization

[Switching a workflow on or off](/version-control/save-version-publish/#switching-a-workflow-off) takes the same right.

[Testing a branch](/version-control/reviews/#review-it) under an environment takes it too,
because it runs the branch on that environment's accounts before any review has passed it. On
Default, it runs as your own accounts, and anyone who can run the branch can test it there.

## Where a branch can go

`staging` and any environment you add accept a version from **any branch** — that is the point of a
staging environment.

`production` and `uat` take the default branch only:

> 'production' promotes from the default branch only — merge the branch first.

So the path to production runs through `main`, and through whatever review gate `main` carries.

## Connections belong to the environment

A step names the app it needs; the environment supplies the account. Staging hits the sandbox
account, production hits the real one, and the workflow document never contains a credential. A
step runs as its environment's account whether or not it names one of its own. Sharing a workflow
therefore never shares a credential.

**From v0.2.38 on**, a version that can't run at all, because its steps form a circle or it is [too
large](/operate/configuration/#workflow-size), is refused with the reason, and nothing goes live.

An environment takes only an account for the app it is picked for — another app's is refused.
Promoting or publishing to an environment that has no account for a step's app, whose
account can't run the step, or whose account for it no longer works, is refused up front:

> staging has no Gmail account yet, so "Email me the report" can't run there. An owner or admin of the
> workspace picks one of their own under Integrations → Environments.

**From v0.2.46 on**, you set the accounts where you publish. **Publish** and **Promote** list each app the version
needs an account for, and the account it will run as there:

- With one account of yours that fits, it is chosen already. With several you pick one, and with none **Connect**
  is right there.
- An account the environment already has is shown and stays, because other workflows there may use it. Change it
  under Integrations → Environments.
- An account that no longer works is replaced: the window names both, and how many other workflows run on the new
  one too.
- An account that works, but can't run this version, is replaced only if no other workflow in the environment uses
  it. If others do, publishing waits until you change it under Integrations → Environments.
- The environment has one account per app. If the steps of a workflow name different ones, you choose which.

The accounts and the version go live together, or neither does. In a workspace with several people, everybody's
workflows in that environment then run on the account you choose. If somebody changes it while your window is
open, nothing is set and you are asked to look again.

This takes the right to promote there. Everybody else sees what is missing.

The refusal names up to three steps and counts the rest: "and 2 more". It lists every one under
`steps`, each with its reason. In a personal workspace the message says it to you: "Pick one of yours
under Integrations → Environments."

A step whose action runs only through one-click sign-in can't run on an account connected with its
own key:

> The Slack account for staging uses its own credentials, and "Remind me" runs only on a one-click
> (managed) one, so it can't run there. An owner or admin of the workspace picks a one-click Slack
> account of their own under Integrations → Environments.

An account that no longer works is refused the same way:

> The Gmail account for staging no longer works, so "Email me the report" can't run there. An owner or
> admin of the workspace connects Gmail again and picks that account under Integrations →
> Environments.

If the app refused the account's pasted key, a new account isn't needed, and the message says so:

> GitHub refused the key of the account for staging, so "List issues" can't run there. The owner of the GitHub
> key replaces it under Integrations.

Its owner presses [**Replace key**](/build/connections/#replace-a-key) beside the account under
**Integrations → Environments**, and it stays the same account here. **Use another account** picks a different one.
**Reconnect**, for an account made by signing in, connects a new one, which the environment uses only once an owner or
admin picks it there. If the old account works again by itself, for example after the app was down, its owner's
**Test** is enough.

A run already there stops before that step calls the app, naming the step and the environment as it
is called now.

To ask before publishing, `GET /api/workflows/<id>/environments/<environment id>/readiness` judges
the version Publish would release — the default branch's head — against that environment's
accounts and changes nothing. Its `refusal` is the body Publish's `428` would carry, or `null` when
every step and app trigger has an account to run as there.

**From v0.2.46 on**, `?version_id=<id>` asks about another version, and the answer covers
[variables](/build/variables/) too: `variables_refusal` is the body of the `409` for a value that isn't set,
or `null`, and `variables_missing` lists each one with the step that uses it. `exists` is `false` there when
the workspace has no variable of that name. `accounts_missing` gives the reasons in `refusal` one app at a
time, and `code_steps_with_variables` the Code steps whose variables nobody checked.

`accounts` has one entry for each app the version needs an account for: the one that is set (`slot`), why it can't
run the version (`why`), your own accounts that fit (`choices`) and the one to start with (`chosen`). `may_assign`
says whether you may set them. To do so, send them with `POST …/publish` or `POST …/promote`:

```json
{"accounts": [{"app": "slack", "connection_id": "<yours>", "replaces": null}]}
```

`replaces` is the `connection_id` you saw in `slot`, or `null` for none. If the environment has another by then,
the answer is `409` with the code `environment_account_changed`, and nothing has changed. A release never
replaces an account that can run the version: naming one in `replaces` is a `409` with
`environment_account_works`, "production already has a Slack account that works", so leave that app out. `409` with
`environment_account_in_use` means the account there still works and other workflows use it, which counts those
that are switched off; `other_workflows` says how many, as in `accounts`, and `choices` is empty then. An API key needs `connection:write` for it, besides `workflow:deploy`.

### Triggers listen as the environment's account

An app trigger — a GitHub or Stripe webhook, a polled Slack or Gmail feed, a one-click (Composio)
subscription — listens as its environment's account for its app, whether or not it names an account
of its own. Promoting, publishing or restoring a version whose trigger that account can't serve is
refused in the same words. The refusal lists the triggers apart from the steps, under `triggers`, with the same reasons:

```
{"code":"environment_slots_inactive","environment":"staging","apps":["gmail"],"steps":[],
 "triggers":[{"node_id":"watch","node_name":"New email","app":"gmail","reason":"inactive_slot"}]}
```

A one-click (Composio) trigger — a subscription, or Gmail's polled new-mail trigger — runs only on a
one-click account, so an account connected with its own key is refused as it is for a step that runs
only on one:

> The Gmail account for staging uses its own credentials, and "New email" runs only on a one-click
> (managed) one, so it can't run there. An owner or admin of the workspace picks a one-click Gmail
> account of their own under Integrations → Environments.

Any other app trigger — a GitHub or Stripe webhook, a polled Slack feed — signs in with the account's
own credentials, which a one-click account never hands over, so a one-click account is refused for
it, with the reason `needs_own_credentials_slot`:

> The Stripe account for staging is one-click (managed), and "New customer" runs only on one that uses
> its own credentials, so it can't run there. An owner or admin of the workspace picks a Stripe account
> of their own that uses its own credentials under Integrations → Environments.

A live trigger whose own account stops being active is **held**, not taken down. What it set up at
the app stays — a GitHub or Stripe webhook, a Composio subscription — and so does how far its feed
had read:

- A polled feed isn't polled while it is held, so the workflow overview shows it as **Not
  listening**. Once the account is active again it picks up from where it stopped, including what
  arrived while it was held.
- A webhook or a subscription still receives what its app sends, and each delivery still starts a
  run, so the overview shows it as **Held**. Composio may stop sending for an account that has
  expired, so for a one-click trigger the overview says that new events may not start runs. A GitHub, Stripe or other webhook the service verifies
  itself checks each delivery with the webhook's signing secret alone, never with the account, so a
  delivery fires however the account stopped working, and none renews its token. A trigger that reads
  more from the app to describe the event, as ClickUp's reads the task, reads with no credential while
  it is held, and the run starts with what the delivery carried. A step of that run that calls the
  app as the account is refused, as any step is while the account isn't active.
- Nothing is changed at the app with the account while it isn't active. A new version's trigger
  settings wait until the account is active again, keeping what is live. Meanwhile what the app
  sends is for the old trigger, so it starts no run, and a polled feed isn't polled, so the overview
  shows the trigger as **Not listening** and its reason says the change waits. Once the account is
  active again the change is made and the trigger starts afresh, without what happened at the app
  meanwhile. A webhook's move for a rename made just before the account stopped being active waits
  too: the app keeps sending to the old environment name's URL, which no longer serves the trigger,
  so it reads as **Not listening** in the same words. Any later rename is refused instead, because
  the webhook would stay at a URL that no longer serves it; see [Rename and delete](#rename-and-delete).
- A webhook's move to a new public URL for the service waits as well, but its path stays the same,
  and the service takes a delivery by its path whatever address it came in on. So while the old
  address still reaches the service — another name for the same host, or `http` where it is now
  `https` — what the app sends there still starts a run, and the overview shows it as **Held**, its
  reason saying the move waits. An old address that no longer reaches the service, such as a
  replaced tunnel's, delivers nothing. Once the account is active again the webhook moves to the new
  URL.
- A webhook taken down meanwhile — its trigger removed or replaced, its environment given another account,
  its workflow or environment deleted — is deleted at the app once that account is active again; if
  the account is removed first, the log names the webhook to delete in the app. An app that keeps one
  webhook per address, such as GitHub, refuses the trigger registered anew as the environment's new account
  while the old webhook is there, so the old one is deleted with the new account first, once the app
  answers that it deleted it. If the new account can't reach it — GitHub answers an account that
  can't administer the repository as if the webhook weren't there — the delete waits for the
  account that registered it, and the trigger's reason gives the app's refusal.

The overview gives the reason, and who puts it right: an owner or admin connects the app again and
picks that account, or the owner of a refused key replaces it. If the old account works again by itself, its owner's **Test** under Integrations is
enough. A trigger whose stand-up
never finished had nothing live to hold, so it waits as a new one does, saying it starts no runs.
Until a stand-up finishes, the overview shows a trigger as **Not listening**, with the app's error.

A live trigger is taken down when its environment's account for the app is removed or replaced, or is
one of the wrong kind: one that uses its own credentials for a one-click trigger, or a
one-click one for any other. It starts fresh once the account serves it. These changes, and any change
to an account — it stops or starts being active, or is removed — reconcile the triggers that listen
as it straight away, not at the fifteen-minute sweep. An account that keeps flipping queues at most
one more reconcile for each workflow while one runs, not one per change. If the account changes again
before it serves the trigger, or the environment is renamed, the reason changes with it. Creating a
workflow is not refused this way: when its first version goes live, a trigger the account can't
serve waits in the same way, with the reason on the overview. A trigger that signs in to nothing — a
schedule, an incoming webhook or chat, an RSS or HTTP feed — needs no account.

## Variables

**From v0.2.40 on**, a value that isn't the same everywhere, such as the Slack channel, can be a
[variable](/build/variables/): one name, with its own value in each environment. A version goes live only
where every variable its steps use is set; what a **Code** step reads
[isn't checked](/build/variables/#in-a-code-step).

## Rename and delete

An environment's name is part of its URLs, so renaming `staging` to `qa` moves
`/api/hooks/<id>/staging` to `/api/hooks/<id>/qa`. A trigger registered with an app — a GitHub or
Stripe webhook — follows on its own: the webhook at the old URL is deleted and a new one is
registered at the new URL. A URL you gave a sender yourself, for an incoming webhook or a chat,
changes too, so update it there.

When a rename would move one of those, Sarati asks first: the confirmation lists each incoming
webhook and chat promoted to the environment, with its old and new URL. Through the API, the rename
answers `409` with that list in `url_changes`; send the list back as `confirm_url_changes` to go
ahead. Each entry counts for exactly the old and new URL it names, so if a webhook or chat was
promoted there since, or the environment was renamed meanwhile, the rename answers `409` again with
the current list, and nothing moves without being listed first:

```
PATCH /api/environments/<id>
{"name":"qa","confirm_url_changes":[{"workflow_id":"7fb69691-…","trigger":"webhook",
  "from":"/api/hooks/7fb69691-…/staging","to":"/api/hooks/7fb69691-…/qa"}]}
```

A webhook registered with an app can only be moved with the account it was registered with, so while
that account isn't active the rename is refused with `409`, before anything is asked to be
confirmed: the old webhook would stay registered at a URL that no longer serves it, and what the app
sends would be lost until the account is active again. The refusal names each such trigger, its
workflow and the account, and lists them under `held_webhooks`:

> Renaming 'staging' would leave "New customer" in "Billing" registered at its old URL, which serves
> nothing, because the Stripe account it was registered with (Billing Stripe) no longer works. An owner
> or admin of the workspace connects Stripe again and picks that account under Integrations →
> Environments. Then it can be renamed.

A webhook already taken down, waiting for its account to come back so it can be deleted, does not
hold up a rename.

Deleting an environment unpromotes every workflow from it and removes its triggers from their apps
before the environment goes: webhooks are deleted and subscriptions cancelled. A webhook the app
can't delete just then, or doesn't answer for within ten seconds, is retried on later reconciles after
the environment is gone, every fifteen minutes when pg-boss is enabled; see
[Changing a live app trigger](/build/triggers/#changing-a-live-app-trigger). Deleting a workflow
removes its triggers from their apps the same way.

If a workflow is promoted or published while one of these deletes is running, the delete keeps the
environment or workflow and answers `409`; send it again. A promote that lands just before an
environment's delete doesn't hold it up: its trigger is either never set up there, or set up and
removed with the others. A change that reaches a workflow as its delete is finishing waits for the
delete, then answers `404`. So does picking an account for an environment as its
delete is finishing; one picked before then lands, and the delete removes it with the
environment.

A promote that reaches an environment as a rename or a delete of it is finishing waits for it. One
by name then answers `404` if the name is gone, and makes no environment of that name; one by
`environment_id` lands on the renamed environment, or answers `404` once it is deleted.

## Publishing

**Publish** is promote-to-production. See
[Save, version, publish](/version-control/save-version-publish/).
