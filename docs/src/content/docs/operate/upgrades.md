---
title: Upgrades and backups
description: Move to a new version without losing anything, and be able to go back.
---

## Upgrade

Re-run the installer. It keeps your `.env`, adding the install's name (`COMPOSE_PROJECT_NAME`) when
it has none, refreshes the stack definition, pulls the new images and restarts what changed in place
— the proxy too, unless the installer last started it on the same `docker/Caddyfile` it just fetched
and found that file on disk unchanged. No need to stop anything first.

```bash
curl -fsSL https://get.sarati.io | sh
```

Already have the current stack file and only want new images — not when a note below says the stack
file changed:

```bash
cd sarati && docker compose pull && docker compose up -d
```

Running it by hand, without the installer:

```bash
docker pull sarati/sarati && docker stop -t 30 sarati && docker rm sarati
```

```bash
docker run -d --name sarati --stop-timeout 30 -p 8080:8080 -v sarati:/data sarati/sarati
```

Pin a version instead of tracking `latest` by setting `SARATI_VERSION` in `.env`. Pin 0.2.26 or
later: every earlier version has a published
[security advisory](https://github.com/saratihq/sarati/security/advisories), and the installer warns
when it starts one.

Sarati runs as one instance. An upgrade stops it and starts the new version on the same data, and runs
in flight carry on where they were: a run waiting for an approval or on a **Wait** step keeps waiting.
The exception is a run v0.2.24 or earlier started that can't be resumed safely — one that had
already run steps side by side (parallel branches, or steps that start at the same time), whose AI
Agent step was refused a sub-workflow call and carried on, or whose history doesn't fit its workflow:
it [ends in `error`](/run/runs/#durability) as the new version starts, saying why, and none of its
steps runs again. A restart treats it the same
way. Let those runs finish first, or run them again after. Runs v0.2.25 or later started resume where
they were, through later restarts and upgrades.

The boot log counts the runs v0.2.24 or earlier started that are in flight under this install's
`DBOS_APP_VERSION` and `DBOS_EXECUTOR_ID`, the ones it resumes, for example
`Runs v0.2.24 or earlier started, in flight at boot: 3 can resume, 1 can't be resumed safely and will fail, 0 had already ended`,
and names each one that fails at warn level with its reason, followed by a `RunNotResumable` error
and its stack trace: that is the run ending, not the service failing. Runs v0.2.25 or later started
are not counted there: they resume where they were, so only a run v0.2.24 or earlier started is
judged this way. From v0.2.24 on, you can list them before you restart or upgrade:

```bash
cd sarati && docker compose exec sarati sarati-legacy-report
```

It only reads, and prints each run the boot log would count as `would resume`
or `would fail` with the reason, or `already ended` for one that had finished or been cancelled but
not yet stopped, which stays as it ended. A run can still move on between the report and the
restart, so each is judged again as it resumes. On a five-container install it is
`docker compose exec service` instead; running it by hand, `docker exec sarati`.

### Going back

Set `SARATI_VERSION` to the earlier version and upgrade again. Running it by hand, name the version
on the image in both commands, `sarati/sarati:0.2.26` for example. What carries on there depends on
the version you go back to.

**Before you go back, see to these**, if you use them:

- **To v0.2.47 or earlier**, an AI assistant that works in a [team workspace](/agents/team-workspaces/) is refused there.
  Approved again on that version, it works in your personal workspace. Its branches and reviews stay.
- **To v0.2.46 or earlier**, set each OpenAI step and **AI Agent** that runs `gpt-6-luna` or `gpt-6-sol` back to
  `gpt-4o` and publish. Those versions ask the new models in a way OpenAI refuses. This helps until January 14,
  2027: from then on no OpenAI model on those versions' list answers.
- **To v0.2.45 or earlier**, take the [Reply steps](#a-reply-step-answers-while-the-run-goes-on) out of your live
  workflows. No run of one starts there. Let runs under way finish first, or cancel them.
  [This lists both](#a-reply-step-answers-while-the-run-goes-on).
- **To v0.2.45 or earlier**, also let the runs started with [**Run again**](#a-failed-run-can-be-run-again) finish, or
  cancel them. They stand still there.
- **To v0.2.44 or earlier**, take each workflow that is [switched off](#a-workflow-can-be-switched-off) out of every
  environment: on the version that is live, **Promote**, then **Remove from production**. The dashboard's **Off** filter
  lists them. An earlier version doesn't know the switch and starts them again. Once you come back they are off as
  before.
- **To v0.2.41 or earlier**, change four drawings in your live workflows that can't start there: an error output
  that leads to a step of the normal path, one that leads back to the loop its step is in, a step that handles a
  failure and has an error output of its own, and an **AI Agent** on an error output that shares a tool with
  another agent. A workflow that was *too large to run* there is so again. `sarati-failure-report` lists them all
  on this version, under *Every run of these failed at its start before*. A run stops there again once an error
  output has handled a failure. In v0.2.41, runs under way finish as they would here, but a workflow they call
  there runs the old way.
- **To v0.2.40 or earlier**, let the runs of workflows with an error output finish. There, such a run ends in an
  error once that step fails or has failed, and what should handle the failure doesn't run. One that went on
  there can also end in an error after you come back to this version.
- **To v0.2.40 or earlier**, also take [what a reference names after `??`](/build/data/#when-there-is-no-value)
  out of your live workflows. There `{{get_price.price ?? "none"}}` is empty, even when the step returned a price. A run already under way
  keeps its own: let it finish first, or cancel it. [This lists both](#a-reference-can-name-what-to-use-instead).
- **To v0.2.39 or earlier**, take out the [variables](#variables). v0.2.38 and earlier don't fill them in: a
  step sends the text `{{$vars.channel}}` itself.

**To v0.2.41 or earlier**, events that [wait for room](/build/triggers/#events-that-wait-for-room) stay in the
database and don't start there. Once you come back, those that came less than 24 hours ago start, unless you
changed their trigger or connected its account again there, and each older one is recorded as a failed run. To lose none, wait until this counts none, then go back:

```bash
cd sarati && docker compose exec -T sarati psql -h 127.0.0.1 -U sarati sarati -c "SELECT count(*) FROM trigger_waiting_events"
```

**To v0.2.41, v0.2.40, v0.2.39, v0.2.38, v0.2.37, v0.2.36, v0.2.35, v0.2.34, v0.2.33, v0.2.32, v0.2.31, v0.2.30,
v0.2.29, v0.2.28, v0.2.27, v0.2.26 or v0.2.25**, all other runs carry on as they do here: each resumes a run this
version started, on the same engine. Its approvals stay listed and answerable there, a **Wait** step wakes there,
a step it was running when you went back runs again there, and coming back to this version picks it up where it was.
On v0.2.39 and earlier, a run that has been through more than a hundred starts of the service is given up: it
stays listed, takes no decision, and goes on once you come back to this version.

**To v0.2.24**, a run v0.2.25 or later started doesn't carry on: v0.2.24 logs at boot that it can't
recover it. It stays in flight there: its approvals stay listed, and a decision made there is taken
when you come back to this version, which picks the run up where it was. Three things end it there in
an error, and coming back leaves it that way, running nothing more: an approval whose window passes, a
**Wait** step still parked `RUN_MAX_DURATION_SECONDS` after its time is up, and a step it was running
when you went back, once the run has been in flight for `RUN_MAX_DURATION_SECONDS`. Come back before
any of them to keep such runs: a **Wait** step whose time came while you were away then wakes.

**To v0.2.23 or earlier**, a run v0.2.25 or later started doesn't carry on either: let those runs
finish before going back that far. A run v0.2.24 or earlier started carries on there, and keeps its
waits only if none of them runs beside another step: approvals that come one after another, even on
the same topic, and a wait inside a loop. Let any such run with parallel branches, or with steps that
start side by side, finish before going back, even when only one of its approvals shows in the inbox.
There it can lose that approval, put a decision on the wrong wait, or end in an error. So can a run
with two approvals on one topic, neither waiting for the other, when the **If** and **Switch** steps
before either of them have more than 4096 combinations of routes, even if the two never wait at the
same time.

For a run that keeps its waits there:

- Its approval stays listed and answerable, and a **Wait** step still wakes.
- A decision made here that the run had not taken yet is applied there, but is not recorded with who
  made it. If it had not even gone out, because the service stopped as it was made, its wait is
  listed there to decide again.
- It shows one decider per run: whoever answered its last approval. A run with several approvals
  shows only that one there, and coming back to this version shows each on its own step again.
- The time it spent parked counts against `RUN_MAX_DURATION_SECONDS` there, so a run that resumed
  from a long wait may end in an error.
- Coming back to this version picks it up where it was left.

A step with no account chosen fails there: those versions need an app step to name an account, even
under an environment, where the environment's account is still the one it runs as. A run on Default
and **Test this branch** fail the same way. Pick an account on the step, and promote that version
again for an environment to run it. An AI Agent step is the exception under an environment: there it
runs as the environment's account with or without one.

**Triggers, going back to v0.2.25 or earlier.** None of them holds a trigger whose environment's
account isn't active: there such a trigger is polled as that account, and a change a promote left
waiting for it is tried at its app as that account. A webhook delete waiting for its account to be
active again is tried there with that account from v0.2.23 to v0.2.25, which give up one the app
refuses that account for: the log names the webhook at warn level, so you can delete it in the app.
Earlier versions never try it. Coming back, this version judges every app trigger by its
environment's account again when it starts, without waiting for a sweep: one whose account isn't
active is held, one held whose account is active again listens again, and one held back for an
account that is active again is set up with that account.

**Personal workspaces, going back to v0.2.26 or earlier.** Accounts are made there as here, each with
a personal workspace of its own, and the database still holds each to one member, its owner. Those
versions still let an owner invite someone into it through the API, but nobody joins: accepting the
invite answers `500`, and a sign-up with it makes the account and then answers `500` without
joining. Coming back, the upgrade deletes each such invite (`044 deleted the pending invite …`).

**API keys, going back to v0.2.26 or earlier.** Every key keeps the one workspace it acts in, and a
key made there is made for its holder's personal workspace, as here, since every account has one
after this upgrade; coming back changes no key. Those versions hold a key to its workspace less
closely: `GET /api/orgs` with a key lists every workspace its owner belongs to, and a key with
`org:manage` can create an organization and accept an invite into one.

**Environments, going back to v0.2.26 or earlier.** Those versions make environments you didn't
create. Every start there makes one for each name a
[cluster connection](#an-environment-is-made-only-by-creating-it) gives that the workspace doesn't
have, one you deleted or renamed here included, and puts the connection in that environment's slot
for its app when the slot is empty. Listing a workspace's environments there makes `staging` again
where you deleted or renamed it, and a promote to a name the workspace doesn't have creates it.
Coming back keeps what they made: delete those environments, or remove those accounts from them,
under **Integrations → Environments**.

**Sign-in, going back to v0.2.26 or earlier.** Those versions have no single sign-on in the browser,
and they turn email and password on unless `CLERK_ISSUER` is set or `LOCAL_AUTH_ENABLED=false`.
While it is on there, a single sign-on session issued here keeps working until its 10-minute token
lapses; while it is off, none does.
After that, an account single sign-on made has no password, so it can't sign in there until an
operator sets one with `sarati-set-password`. With `OIDC_ISSUER` set, those versions take an
identity provider's token sent as `Authorization: Bearer` again, and an invite there admits any
signed-in account holding its link.
Here one address can belong to two accounts: one made by password or an invite, and one single
sign-on made from an address the provider did not confirm. Those versions find an account by its
address alone, so there a password sign-in can refuse the real owner and `sarati-set-password` can
change the wrong account's password. Before going back, list such addresses with
`SELECT lower(email), count(*) FROM users GROUP BY 1 HAVING count(*) > 1`, and give each account in
them with `email_verified = false` another address, or remove it.

**Composio, going back to v0.2.26 or earlier.** Those versions ignore the `INSTANCE_COMPOSIO_*`
variables: each person and organization uses the Composio key it stored, so a connection made
through the instance's account, which lives in the instance's Composio project, has to be connected
again. The `composio_usage` table and the new column on the table of Composio deliveries stay,
unread. A delivery this version took but could not start every run for is dropped there as a
duplicate if Composio sends it again.

**Going back to v0.2.40 or v0.2.39**, nobody is emailed about a trigger that stopped, and on v0.2.39 nobody about
a failed run either. Coming forward again, a workflow that failed there in the last 24 hours is emailed about.

**Going back to v0.2.38** undoes what [v0.2.39 changed](#v0239).

- **Let a large import finish first,** until its last runs have started. v0.2.38 reads less in one check
  and leaves out the rest for good, for example more than 200 changed Asana tasks, 50 Jira issues or 20
  emails on a managed Gmail connection. Upgrading again doesn't bring them back.
- **Editing an old Asana task starts a run there again.**
- **The [records](/operate/users/#what-is-recorded) of sign-ins stay**, and nothing deletes them after 90
  days until you upgrade again. Deleting an account there deletes its records.

**Going back to v0.2.37** undoes what [v0.2.38 changed](#v0238).

- **Save your edits before you go back.** v0.2.37 doesn't offer a draft made in v0.2.38. It is there
  again once you upgrade.
- **A trigger on a long list starts nothing there**, a sheet of 5,000 rows for example, another app's
  list of 1,000, or, coming from v0.2.39, any Asana project: each check fails with *object is not
  iterable*. What was added meanwhile starts when you upgrade again.
- **A run that a schedule or polled trigger starts there, and that waits, can hold up all the others
  again**, for up to 15 minutes each time.
- **Reviews follow the old rules there**: an approval by someone who has left counts again.
- **A public chat there answers with every step's result again**, not only the reply.

**Going back to v0.2.36** needs nothing else. What [v0.2.37 changed](#v0237) ends with it.

**Going back to v0.2.35** needs nothing else. The [limits v0.2.36 added](#v0236) end with it.

**Going back to v0.2.34** undoes what [v0.2.35 changed](#v0235). An agent that signed in is refused
at `/mcp` with `401` there, and needs an [API key](/agents/api-keys/) to connect. Its approval stays,
unread, and counts again when you come back within 30 days of its last use. So an account you
[hand over with `sarati-set-password`](/operate/users/#setting-a-password-from-the-server) there keeps
the agents connected before that: once back, run the command on it again, which disconnects them.
If the account has confirmed its address since, have its new holder revoke them instead, under
**Settings → Keys → Connected agents**.

**Going back to v0.2.32** undoes what [v0.2.33 changed](#v0233). `SARATI_CLIENT_IP_HEADER` is
ignored there, whatever it holds, so one container behind a platform's edge counts every visitor as
the edge address they arrived from again.

**Going back to v0.2.31** undoes what [v0.2.32 changed](#v0232). An account an invite
[vouched for](#without-email-an-invite-vouches-for-an-address-and-no-longer-confirms-it) here has no
password sign-in on v0.2.31, which reads only confirmed addresses, and its `sarati-set-password`
can't reach it; invites to it are refused as `invite_email_unverified`, and a password sign-up
through an invite to its address makes a second, confirmed account there, which holds the address
when you come back. A session it signed in with here keeps working there until it ends. There, a
password change and a wrong-password pause are emailed to an account's address whether or not that
address is its own, the passwords an account whose address isn't its own gives confirming it's you
or changing its password count toward, and clear, the pause at its address again, and a vouched
account is told of no two-step or provider change. To keep
such accounts signing in there, first list them, with `<OPEN_SIGNUP>` `true` on an instance
[open to sign-up](/operate/users/#open-sign-up) (`OPEN_SIGNUP=true`) and `false` on any other:

```sql
SELECT u.id, u.email, u.created_at FROM users u
 WHERE u.email_vouched AND NOT u.email_verified AND u.deleted_at IS NULL
   AND NOT EXISTS (SELECT 1 FROM users p WHERE p.email_verified AND (lower(p.email) = lower(u.email)
     OR (<OPEN_SIGNUP> AND p.deleted_at IS NULL AND canonical_email(p.email) = canonical_email(u.email))))
 ORDER BY u.created_at;
```

and confirm only the ones you know are the person whose address it is, by their ids:

```sql
UPDATE users u SET email_verified = true, email_vouched = false
 WHERE u.id = ANY('{<id>,<id>}'::uuid[]) AND u.email_vouched AND u.deleted_at IS NULL
   AND NOT EXISTS (SELECT 1 FROM users p WHERE p.email_verified AND (lower(p.email) = lower(u.email)
     OR (<OPEN_SIGNUP> AND p.deleted_at IS NULL AND canonical_email(p.email) = canonical_email(u.email))));
```

Confirming one makes the address its own for good: coming back keeps it confirmed, since nothing
tells it apart, a reset then reaches it, and any Google or GitHub connected to it still signs it in.
Confirm one someone made at another person's address and it holds that address from then on. An
account left out is vouched for again, as before, once you come back, and one whose address another
account holds confirmed — on an instance open to sign-up, under any spelling of its mailbox — isn't
listed and stays unconfirmed. The `email_vouched` column and its index stay, unread.

**Going back to v0.2.30** undoes what [v0.2.31 changed](#v0231). Invites are no longer emailed,
and the email settings are ignored. A `FRONTEND_URL` that is not an http(s) URL no longer stops the
service. On one container, `/data/runtime.env` is written again with `DATABASE_URL` alone. The
record of each invite emailed stays, unread, and counts again when you come back.
A sign-in made here, even one
signed out here, keeps working there until its 10-minute token lapses, then signs in again; there is
no device list, no signing out another device, and the `auth_sessions` table stays, unread. An agent
you gave only `SECRET_KEY` needs `OIDC_ISSUER` and `OIDC_CLIENT_ID` back before you go, and
`LOCAL_AUTH_ENABLED` where it was set: without them the composer there refuses single sign-on
sessions, and with Clerk on, password sessions too. Coming back, a sign-in made on v0.2.30 is refused
once, as at the upgrade. A password changed there with `sarati-set-password` doesn't sign out the
sessions made here, so after coming back run `sarati-sign-out` for that account. A sign-up waiting
for its emailed code can't be finished there, which has no code step; signing up through the invite
link again makes the account at once. The `email_challenges` table stays, unread, and a code
sent before going back still works on coming back, within its 10 minutes. There, an address's two
spellings, like `pat@bücher.example` and `pat@xn--bcher-kva.example`, are two addresses again, so a
browser that sends the other one can't sign in, join or be invited under it; coming back, any
address it kept another way is rewritten again, as at the upgrade. There, nothing checks a
password against the breached list or pauses an address after wrong passwords, and a reset waiting
for its code can't be finished, so ask an owner to run `sarati-set-password`. A pause still under
way comes back with you for the rest of its hour, which v0.2.30's `sarati-set-password` doesn't
lift — this version's does. A password set there is checked at its first sign-in here. The
`sign_in_failures` table and the `password_checked_at` column stay, unread. There, sign-up is
invite-only again whatever `OPEN_SIGNUP` says, its other settings are ignored, and invites are not
capped; accounts made here keep working. Two accounts made there can share a
mailbox, and both keep working when you come back. The `canonical_email` function, its index and
the `bot_token`, `bot_check_key` and `bot_verdict` columns on sign-in flows stay, unread.
Clerk signs people in there again only while the `CLERK_*` values are still set, and in the browser
only from a client built with a Clerk key. With `CLERK_ISSUER` set it turns email and password off
unless `LOCAL_AUTH_ENABLED=true`, so add that to keep the accounts that set a password here signing
in, at the service and the composer. A composer conversation the upgrade moved to its account isn't
found under a Clerk sign-in there, which starts a new one; coming back, where an account then has
two for one workflow, the one changed last stays, though never an empty one over one with
messages, and the other is deleted. Deletion refuses an account Clerk made there again.
There, nobody can change their name or email, and `GET /api/auth/me` has no `email_verified`. An
account whose email was changed here signs in there with its new address, and the old one signs in
nothing. An email change waiting for its code can't be finished there. A deletion there takes the
account's last address, whether or not it was confirmed, and each address it moved away from, out of
every record up to the deletion, another account's since included — one begun here and finished
there included. One begun there also replaces the addresses the account moved away from with the
ones its single sign-on was linked at, so its finish there leaves those older addresses in the
records and takes the linked ones out. The `email_held_at_mark` column and the `held_addresses`
table stay, unread, and nothing is kept there when single sign-on or `sarati-link-sso --move` moves
an account's address, so coming back, a later holder's deletion can take that address out of the
moved account's records too, and so can an earlier holder's begun here, as v0.2.30 does when it
finishes one begun here. A deletion begun there reads none of the addresses the account left here,
whose record that version's mark replaced: finished here, it takes out only its last address,
confirmed or not, each one its single sign-on was linked at and each one an invite it accepted was
sent to — the invites it accepted, and their events, whenever they were sent, and each address
otherwise only out of the records made before the first other account known to hold it confirmed,
or to hold it vouched, or to have left it here, was made, and out of none if one of those has no
recorded creation time. An address it held only through an invite when it accepted that invite
counts only as the invite, unless it is also its last address or one its single sign-on was linked
at, and an account already being deleted counts for none of this, as for a deletion begun before
the upgrade. Coming back, a deletion finished there, begun here or there, is finished again here if
the account left an address here, which deletes the account's rows in `held_addresses` and takes
nothing more out. Either way, until it is finished here, the record that the account left an
address here keeps the records of its holding that its deletion leaves naming that address out of
what the deletion, begun here, of an account that took the address after it, and holds it or left
it here, takes, as any such record does; once it is finished, that record is gone, so such a
deletion finishing after it can take the address out of them, and out of the records of an account
that left the address unseen before this one, as v0.2.30's does. A deletion there deletes no
emailed code either:
every code or notice sent to an address the account held, its last one included, stays until you
come back, which deletes the account's own at once, wherever they are — so a code it asked for to
move to an address it never held stops counting against that address's code limits — and the rest
a day past the last send or guess each could take. Delete such an account after coming back.
There, two-step verification is never asked: an account with it on signs in with its password or
single sign-on alone, and deleting it there takes only a fresh sign-in, until you come back — so go
back only for as long as you must. Nothing there turns two-step on or off or makes backup codes, and
`sarati-reset-two-step` isn't there. The `user_totp` and `user_backup_codes` tables and the new
`auth_sessions` columns stay, unread, so coming back every account keeps the two-step it had, and
every sign-in made there is refused, as above: the next one asks for the code again. An account
deleted there keeps its authenticator key and backup codes until this version, coming back,
finishes the deletion. A request whose answer is shown once, sent here with an `Idempotency-Key`
and retried there with the same key within 24 hours, is refused there the same way. One sent there
shows its answer again on a retry there, as that version always did, until you come back, which
turns the answer it kept into that refusal.

**Going back to v0.2.29** undoes what [v0.2.30 changed](#v0230), and first needs no account deletion
in progress and none in the last 12 hours — [check it](#people-can-delete-their-own-accounts) before
you go. The request logs print every header again, `Authorization`, `Cookie` and `X-Internal-Token`
as `[REDACTED]`, the agent's every query value too, and a new account or an invite whose email could
not be sent is logged by its address; `remoteAddress` is the proxy in front again. Run from
source, the composer writes into your `~/.claude` and reads your Claude Code settings and
`CLAUDE.md` files again. A run the reaper ends because it could not resume to take a decision names
who decided in its error again, until you upgrade again. The sign-in screen links no terms or
privacy policy, and `TERMS_URL` and `PRIVACY_POLICY_URL` are ignored.

**Going back to v0.2.28** undoes what [v0.2.29 changed](#v0229): the two indexes the upgrade built
stay, and v0.2.28 ignores them. Runs already deleted stay deleted, a step already refused for its size
stays refused, and run history grows again until you come back, which deletes what has passed
`RUN_HISTORY_MAX_AGE_HOURS` by then. A key with only `workflow:write` can't create a workflow there.
A Code step runs on the service's own thread again, so a looping snippet stalls the service for its 5
seconds, as it did before.

**Going back to v0.2.27** undoes what [v0.2.28 changed](#v0228): a signing secret set, read or
cleared without `environment` is kept for no environment again, a Code step in another language runs
as JavaScript again, and saves and merges no longer refuse it, a trigger nothing can fire or a
document with no `edges`. A workflow v0.2.28 moved into a personal workspace stays there. Each
v0.2.28 note ends with what going back does.

**Going back to v0.2.25 or earlier** also undoes everything else
[v0.2.26 changed](#v0226-the-service-opens-no-port-but-its-own). Above all, with durable runs on, the
images' default, the service opens the DBOS admin API on port 3001 again, on every interface: it
answers without signing in, and can cancel, resume or fork any run. Neither stack file nor the
one-container image publishes that port, but any container on the same Docker network can reach it,
and so can anything that reaches the machine when the service runs outside Docker. That is the flaw
[GHSA-33cr-cppq-j5hp](https://github.com/saratihq/sarati/security/advisories/GHSA-33cr-cppq-j5hp)
describes, and the installer warns when it starts such a version.

## Notes for specific versions

The newest version comes first, and in each version the notes that ask something of you. From v0.2.39 on,
a command that looks something up is written for one container. On [five](/start/install/#the-pieces-apart),
write `exec -T db psql` in place of `exec -T sarati psql -h 127.0.0.1`. Running it by hand, write
`docker exec sarati` in place of `cd sarati && docker compose exec -T sarati`.

### Coming from v0.2.38 or earlier

You can go straight to v0.2.42. You then get what v0.2.39, v0.2.40, v0.2.41 and v0.2.42 changed at once, so
see which of these are about you.

Before you upgrade:

- **A step of yours has an error output.** The run now goes on after it, so
  [one that completed can fail](#before-you-upgrade-a-run-goes-on-after-a-handled-failure).
- **You have a public chat that ends in a loop.** Visitors can now
  [read what each round returned](#a-public-chat-that-ends-in-a-loop-now-answers), without anybody saving the
  workflow. If they shouldn't, put a step after the loop first.
- **You use *New Email* on a one-click Gmail connection, for mail that a Gmail filter keeps out of the inbox.**
  That mail [starts no more runs, and nothing tells you](#new-email-on-a-one-click-gmail-connection-watches-the-inbox).
  Choose its label in the trigger first.
- **You use *New record* in Salesforce, *New contact* in HubSpot or *New conversation* in Intercom.** One that
  had stopped [starts a run for everything it missed](#a-trigger-that-had-stopped-goes-on-from-where-it-stood).
- **You use If or Switch.** [Some steps they skipped run every time](#a-steps-first-wire-always-counts).
- **You use *New task* in Asana to hear of edits.** [It starts for new tasks only](#new-task-in-asana-starts-for-new-tasks-only).
- **Sarati sends email.** People are now emailed [when a workflow fails](#youre-emailed-when-a-workflow-fails) and
  [when its trigger stops](#youre-emailed-when-a-trigger-stops-working).
- **You run a second install made from the same database,** or made triggers at Composio yourself.
  [Sarati could delete them](#unused-one-click-triggers-at-composio-are-removed).
- **Your `.env` names an address for traces, or `ANTHROPIC_BASE_URL`.** Sarati now sends
  [requests](#requests-can-be-traced-with-opentelemetry), [runs](#runs-are-traced-too) and
  [the composer's conversations](#the-ai-composer-follows-anthropic_base_url) there.
- **You have scripts or agents that use the API.** [Answering a merge's conflicts takes two version
  ids](#scripts-and-agents-that-read-changes-or-merge), [an `Idempotency-Key` answers only whoever sent
  it](#an-idempotency-key-answers-only-whoever-sent-it), [`author` in a commit is
  ignored](#author-in-a-commit-is-ignored), [a failed Code step says it in other
  words](#what-a-failed-code-step-says), and [some approvals have a shorter key](#scripts-that-use-the-api).
- **You show Sarati inside another page.** [It no longer opens there](#sarati-no-longer-shows-inside-another-sites-page).

As you upgrade:

- **You run five containers.** [Re-run the installer](#five-containers-re-run-the-installer); `docker compose pull`
  isn't enough.
- **You run the container by hand.** [Give it 30 seconds to stop](#one-container-has-30-seconds-to-stop).

Right after it:

- **You use *New email* in Outlook for another folder than the inbox.**
  [Choose that folder](#new-email-in-outlook-watches-the-inbox-only).

### v0.2.48

#### AI assistants can work in a team workspace

There is nothing to do. When you connect an assistant that signs in, you can now choose
[a workspace you share](/agents/team-workspaces/) instead of your personal one. There it reads and proposes,
and a person takes every change from there. Assistants and API keys you have already stay in your personal
workspace.

**Owners and admins:** this is on from the start. To keep assistants out of a workspace, turn off **Members may let
assistants work here** in **Settings → your workspace → Assistants**. Every member sees there which ones work in it.

A review you can't approve, because you opened it or your own assistant made part of it, now says so before you
press **Approve**.

### v0.2.47

#### Update before January 14 if a workflow uses an OpenAI model

On January 14, 2027 OpenAI turns off `gpt-4o`, `gpt-4o-mini`, `gpt-4.1` and `gpt-4.1-mini`, the four on
Sarati's list until now. On an earlier version, every OpenAI step and every **AI Agent** set to one of them
fails from that day on. From this version on they carry on by themselves with `gpt-6-luna`, the model OpenAI
names in their place. You change nothing, and a run in progress that day goes on.

`gpt-6-luna` answers in its own way and has its own price at OpenAI, so try it before that day: pick it on the
step, test it and publish. A new OpenAI step starts with it, and the larger `gpt-6-sol` is on the list too.

This lists the live workflows that name one of the four:

```bash
cd sarati && docker compose exec -T sarati psql -h 127.0.0.1 -U sarati sarati -c "SELECT w.name AS workflow, p.environment FROM workflow_env_pointers p JOIN workflow_versions v ON v.id = p.version_id JOIN workflows w ON w.id = p.workflow_id WHERE coalesce(v.workflow_ir, v.workflow_json)::text ~ 'gpt-4(o|[.]1)' ORDER BY 1, 2"
```

#### An empty dashboard offers a first template

**Never miss a website lead** stands under **New workflow** as long as you have no workflow: a form on your website
adds a row to your Google Sheet and tells your team in Slack. It opens unsaved, and
[**Run** says first what it will do](/build/testing/). There is nothing to do.

### v0.2.46

Before you upgrade:

- **You want to keep something said in an old conversation about a workflow that was never saved.**
  [Copy it](#the-dashboard-is-quieter-and-shows-what-you-havent-saved). The first start deletes some of them.

Right after it:

- **A step or a run of yours failed with *points at unknown step*.**
  [It now goes on](#an-if-that-uses-a-skipped-step-finds-it-empty). Look at whether it goes the way you want.
- **A workflow of yours starts on a Slack message,** through one-click Slack on your own Composio project.
  [See whether it says that it starts no runs](#slack-triggers-that-cant-start-arent-offered).
- **You set a password with a letter like *ü* or *é* from the server's terminal.**
  [Set it once more](#passwords-with-accented-letters-set-from-the-server).

Before you go back to v0.2.45 or earlier:

- **A live workflow has a Reply step.** [Take it out](#a-reply-step-answers-while-the-run-goes-on).
- **Somebody pressed Run again.** [Let those runs finish, or cancel them](#a-failed-run-can-be-run-again).

For everything else there is nothing to do.

#### An If that uses a skipped step finds it empty

This is about you if a step or a run of yours failed with *points at unknown step*. **It now goes on: an empty value is
not equal to 100, and neither more nor less than 100. Look at which way the If or Switch takes then, and whether you
want that.**

- **On an empty value,** *is not equal to* and *is false* hold, and the other conditions don't. A Switch then takes its
  default output.
- **Until now it depended on the order** in which you had added the steps: a step that used one on a way the run did
  not take found it empty, or failed. Now it always finds it empty, as long as it comes after the If or Switch that
  chose the way. [`??`](/build/data/#when-there-is-no-value) says what to use instead.
- **The editor warns you about such a step:** it *can't use* the other one, since *each run does only one of the two*.
- **A run that was already under way at such an If when you upgrade still fails there.**
  [Run it again](/run/runs/#running-a-failed-run-again), and it goes on.
- **A loop over the items of a skipped step still fails**, and says that its Items gave nothing.
- **On going back to v0.2.45 or earlier**, a run started here ends in an error if it has passed such an If, or comes to
  one. Nothing it did is done twice. One that had passed it can't be run again after the next upgrade either: start it
  anew. That does every step again, so check its apps first.

#### The dashboard is quieter, and shows what you haven't saved

- Workflows you never saved stand on the dashboard, one line each, with a bin.
  [**New workflow**](/build/canvas/#edits-you-have-not-saved) opens an empty canvas at once and no longer asks about
  them. Drafts you have today show there too.
- Each unsaved workflow has its own conversation with the composer. Until now they all shared one, so a new workflow
  opened with the talk about the last. Saving the workflow keeps it, and deleting such a workflow deletes it too. So does
  signing out, which names the drafts it deletes.
- **A conversation about a workflow you never saved is deleted 30 days after its last message**, by the server and for
  good, also where a browser still has the draft. One about a saved workflow stays.
- A second new workflow with the same name gets a number: *Untitled workflow 2*.
- Click anywhere on a workflow's card to open it; there is no **Open** button any more. The search and the filters appear
  from seven workflows on, and find your drafts too.
- The three number boxes at the top are gone, and so is what the empty dashboard said beside **New workflow**.
  **Open the example** is under **Help**.

There is nothing to do, unless you want to keep something said in an old conversation about a workflow that was never
saved: copy it **before** you upgrade. The first start deletes those nobody wrote in for 30 days, and where this browser
has no draft of it, a younger one no longer shows either.

If you go back to v0.2.45, **New workflow** asks about your drafts again. That release knows one conversation about
unsaved workflows for all of them, and takes any one of those you have by then: **Start fresh** deletes that one, and
**Save** moves it to the workflow you save. The others are back with their drafts once you upgrade again.

#### A Reply step answers while the run goes on

The new [Reply step](/build/steps/#with-a-reply-step) answers the visitor of a chat, or an agent or script that called
the workflow, at once. The steps after it go on without them. Nothing changes for a workflow that has none.

A script that calls `POST /api/workflows/<id>/invoke` meets a new `status` once you add one: `answered`, with the answer
in `output`, while the run goes on.

**Before you go back to v0.2.45 or earlier, take the Reply steps out of every live workflow.** No run of one starts
there, so a chat answers `422`. A run under way goes on there without its Reply step, or ends in an error when it had
already answered: let it finish first, or cancel it. This lists the live workflows and the runs under way that have one:

```bash
cd sarati && docker compose exec -T sarati psql -h 127.0.0.1 -U sarati sarati -c "SELECT coalesce(w.name, u.name) AS workflow, coalesce(u.environment, 'Default') AS environment, u.used_by FROM (SELECT p.workflow_id, NULL AS name, p.environment, 'live version' AS used_by, coalesce(v.workflow_ir, v.workflow_json)::text AS doc FROM workflow_env_pointers p JOIN workflow_versions v ON v.id = p.version_id UNION ALL SELECT workflow_id, plan_id, environment, status || ' run of ' || to_char(started_at, 'YYYY-MM-DD HH24:MI'), plan::text FROM runtime_runs WHERE status IN ('running', 'waiting')) u LEFT JOIN workflows w ON w.id = u.workflow_id WHERE u.doc ~ '\"orchestr:respond\"|\"kind\": *\"reply\"' ORDER BY 1, 2, 3"
```

#### A failed run can be run again

**Runs** has a new button on a failed run, [**Run again**](/run/runs/#running-a-failed-run-again). There is nothing to
do. For a run that failed before the upgrade, it warns that each failed step may have worked, since that wasn't
recorded yet.

**Before you go back to v0.2.45 or earlier, let the runs started with it finish, or cancel them.** They stand still
there: an approval can still be given, but the run takes it only once you come back. This lists those under way:

```bash
cd sarati && docker compose exec -T sarati psql -h 127.0.0.1 -U sarati sarati -c "SELECT coalesce(w.name, r.plan_id) AS workflow, coalesce(r.environment, 'Default') AS environment, r.status, r.started_at FROM runtime_runs r LEFT JOIN workflows w ON w.id = r.workflow_id WHERE r.again_of IS NOT NULL AND r.status IN ('running', 'waiting') ORDER BY 1, 2"
```

#### A pasted key is replaced in place

This is about connections with a pasted key. From v0.2.46 on, **Replace key** under **Integrations** puts a new key in
the same connection, so every step, trigger and environment that uses it goes on.
[What happens to its triggers](/build/connections/#replace-a-key).

- **A run, trigger or editor that stops for your refused key** has **Replace key** beside the message. It used to ask
  for a second account. A failed run then [goes on with the new key](/run/runs/#running-a-failed-run-again).
- **Under Environments, Replace is now called Use another account,** because that is what it does.
- **Reconnect is only for connections made by signing in.** On a pasted key, **Replace key** stands in its place.
- **A key you paste for GitHub is checked too,** and the connection says whose it is.
- **A webhook the app won't let Sarati delete is no longer given up.** Its delete waits for the next key of that
  connection. Until now it was dropped after the first refusal.

There is nothing to do. If you go back to an earlier version, the new keys stay in place there.

#### A loop is one row of a run

An opened run now shows a [**Loop**](/run/runs/#one-run) as one row that opens onto its rounds, the failed ones first,
each with what it worked on. Until now every step of every round stood in one long list that didn't say the round.
Runs from before the upgrade show this way too. The API lists the steps as it did.

There is nothing to do.

#### Set the accounts where you publish

**Publish** and **Promote** now [list the accounts](/run/environments/#connections-belong-to-the-environment) the
version will run as, and set those the environment lacks when you press. Until now you set each one under
**Integrations** first. An account that is set already and works stays as it is.

There is nothing to do. The API takes them too, as `accounts`; a call without it does what it did.

#### Slack triggers that can't start aren't offered

This is about you if your Composio project has Slack set up on the app that Slack has approved. That app isn't sent
messages, so the four triggers for Slack messages never started a run there, while their workflow read *Live*. They are
no longer in the trigger picker, and a workflow that has one says why it starts no runs. Pick another trigger there: until
you do, saving that workflow is refused with the same reason. Reactions and Slack's other triggers work as before.
Sarati looks at the app each trigger's own account was connected through, so accounts on either app can stand side by side.

When Slack is connected for the first time, Sarati now asks Composio for the older app by name, which is sent messages.
[Which Slack app you connect](/build/connections/#which-slack-app-you-connect).

#### A refused Slack post says what to do

This is about you if a workflow posts to Slack through a one-click account. When Slack refuses a post because the person
who connected isn't in the channel, the run now says so, and to join it with that account. Until now it showed Slack's code,
`not_in_channel`. A script that starts a run and waits for it finds the code in the answer's `app_code`.

#### Sarati can back itself up every night

This is about the one-container install with its own database. Give it a bucket and a passphrase, and it makes an
encrypted copy every night, keeps the newest seven, and emails you when something is wrong:
[Nightly backups](/operate/backups/). Two settings on a new, empty volume
[bring a copy back](/operate/backups/#get-back-from-a-copy).

It is off until you set it up. Without the settings, nothing is copied and nothing leaves your server.

#### Passwords with accented letters, set from the server

`sarati-set-password`, typed into a terminal, saved a password with a letter like *ü* or *é* wrongly, so signing in with
it failed. **If you set such a password with it, set it once more.** Passwords people chose in the browser are fine.

#### Posts through Buffer, to a LinkedIn page too

This is about you if you want a workflow to post to a LinkedIn company page, which LinkedIn's one-click account
can't do. Connect [Buffer](/build/connections/#buffer-for-a-linkedin-page-and-other-social-accounts) with a key of
your own. Nothing you have changes.

#### A website can read that its form was taken

This is about you if a page on a website sends to a webhook. From v0.2.46 on, a script on any page can read that Sarati
took the call, and the ids of the runs it started, so your form can say thank you only when that is true. Until now the
browser kept every answer from it. It still keeps refusals from it, and a page could always send. There is nothing to
do. [A whole form to copy](/build/triggers/#a-form-on-your-website).

#### *Read rows* says which sheet it read

This is about you if a workflow reads a Google Sheet. The step's result now holds the sheet's id as well, as
`spreadsheetId`, so that a later step can write to the same sheet. There is nothing to do.

#### Variables have a screen

Under **Integrations**, below the environments, owners and admins now add, change and delete the workspace's
[variables](/build/variables/), and everybody in the workspace reads them. Until now that took the API. The AI
composer can use them in the steps it builds.

**Promote** and **Publish** now say before you press which accounts and variables an environment still lacks, and
a review lists the variables its branch starts to use. Which variables a **Code** step reads still isn't checked,
so all three name the Code steps that use any.

In a step's settings, the `{}` button lists the variables after the data of earlier steps, and the line under a
field that uses one shows its value in Default. A **Code** step lists them above the code.

The API now refuses a whole number too long to be kept exactly, over 9,007,199,254,740,991. It used to round it.
Use a text for one.

There is nothing to do. A number saved before stays as it is.

#### Warnings stand at the step they are about

The editor now shows [what a run would trip over](/build/canvas/#warnings) while you edit: a few words under the
step's card, the whole sentence on top of its settings, and how many there are beside the save button. Until now a
message told you after each save, and only the first. A new workflow has them before its first save too.

Merging, publishing and promoting still tell you in a message. There is nothing to do.

#### You are warned about three more mistakes

This is about you if you edit workflows. From v0.2.46 on, the editor and every save also warn you about a wire from
the trigger that does nothing, a step [nothing leads to](/build/canvas/#add-and-wire), and a step that [uses another
one](/build/data/) without waiting for it, with the wire to draw. Nothing is refused, and every workflow runs as
before.

#### Run starts with the event you gave the trigger

**Run** and **Dry run** in the editor used to start every workflow with an empty event. One started by a webhook, a
chat, another workflow or an app now starts with the [sample event](/build/triggers/#sample-event) you pasted or
caught in its trigger, and the result says so. An event that came with your last run, which may be a customer's, is
used only after you press **Use for Run**. A sample now also stays when you save a new workflow for the first time.

There is nothing to do. Clear the sample if a run should start with an empty event.

#### Three PagerDuty actions can be used

This is about you if you use PagerDuty. A workflow with *Get a trigger*, *Update a trigger* or *Add service to incident
workflow trigger* couldn't be saved, since each counted as a second start. From v0.2.46 on they are ordinary steps.

- **On the canvas there is nothing to do.** Add them from the list as any other step.
- **A script that writes workflows uses their new types:** `pagerduty.get_a_trigger_action`,
  `pagerduty.update_a_trigger_action` and `pagerduty.add_service_to_incident_workflow_trigger_action`.
- **In v0.2.45 and earlier such a step fails**, since its type isn't known there.

#### Smaller things in the editor

- A workflow's newest version has an **Open in the editor** button. Clicking the version still opens it too.
- Beside the save button, *Fill in to save* leads the fields that are still empty.
- Searching for a step finds every word you type, in any order, and shows steps with the words in their name first. It
  no longer finds words inside web addresses.
- What an app says of a step and its fields shows as plain words, without the code of links, bold or line breaks.
- A run that completed although a round of a loop failed says so beside the canvas.
- A warning that comes while you type in a step's field waits until you leave the field.
- With the last step deleted, **Undo** and **+ Add step** stay.
- **Connect** for an app that takes a key, such as Claude, opens a small form for the key right there. Until now it said
  that the app can't be connected, and you had to find **Integrations** yourself.

### v0.2.45

There is nothing to do for this upgrade. What scripts and agents that use the API notice stands at the end of each part.

#### A workflow can be switched off

This is about everyone. A workflow's page has an on/off switch, for owners and admins. While it is off, nothing starts
the workflow, and publishing leaves it off. Runs under way finish, unless you
[cancel them](#you-can-cancel-a-run-on-its-page). [What it does](/version-control/save-version-publish/#switching-a-workflow-off).

- **Every workflow is on after the upgrade.**
- **The dashboard's Paused is now called Not live yet.** It never meant that somebody had stopped the workflow, only that
  no version was published. **Off** is a filter of its own, and **Active** leaves out what is switched off.
- **Scripts:** a webhook or chat of a workflow that is off answers `404`, and calling it over the API answers `409`, each
  with the code `workflow_off`. A workflow's `active` still says whether a version is live; `off_since` says whether it is
  switched off. Publishing and promoting answer `switched_off` as well.

#### You can cancel a run on its page

This is about everyone, too. A running or waiting run has a **Cancel** button in the workflow's **Runs**, whether the
workflow is on or off. It asks first, and says what the run has already done, which stays done. Until now only
`POST /api/runs/<run-id>/cancel` did it. [What cancelling does](/run/runs/#cancelling).

- **Cancelling now takes the right to edit workflows in the workspace.** Until now anyone who could see a run could
  cancel it over the API. For owners, admins and members nothing changes. A person who can only view gets `403` with the
  code `may_not_cancel`, for a run of their own too.
- **Scripts and assistants:** each step of `GET /api/runs/<run-id>` and of `orchestr_get_run` has `cancelled`, `true` for
  one a cancel stopped. Its status is still `error`, but `failed_node_id` no longer names it, neither there nor in the
  `409` with the code `run_cancelled`.

#### A failure the run went on from is no longer red

A step that failed and didn't end its run, because of its error output or *Continue*, now reads *Failed, and the run went
on.* in grey in **Runs**. Until now it looked like one that ended the run.

- **Scripts:** each step of `GET /api/runs/<run-id>` has `cut_off`, `true` for one a restart cut off in a run that then
  started over and ended without it. Such a step has `continued` as well, though it didn't fail.

#### Schedules say when they run

This is about you if a workflow runs on a schedule. Its overview now says when it runs and when its next run is, instead
of when it was last checked. *Every day at* and *Every week on* are new choices for a schedule, so that few need a cron
expression. [How to set one](/build/triggers/#setting-a-schedule).

- **A cron that says a time each day, or on days of the week, opens as one of the new choices.** It stays as it is until
  you change it.
- **Every schedule runs as before, but for the days the clocks change.** Where they go forward at midnight, as in Cairo,
  Santiago, Beirut, Havana and the Azores, a daily or weekly time in the hour that is skipped didn't run at all. Now it
  runs an hour later. On Lord Howe Island, where they go back by half an hour, a schedule could run every minute for a
  while; now it runs once.
- **Scripts:** `GET /api/triggers/activations` answers `schedule` as well, with `next_run_at`.

#### A failed step of a one-click app says why

Some of these failures read only *the managed action reported failure*. When the app's answer holds a reason, the step
now shows it, up to 1,000 characters of it.

#### Asking for the versions of a branch that is gone

This is about scripts that call `GET /api/workflows/<id>/versions?branch=<name>`. For a branch the workflow doesn't have,
such as one deleted by its merge, the answer is now `404`. Until now it gave the versions of every branch. Without
`branch` it still does.

### v0.2.43

#### A step behind an error output runs only when its own step fails

This is about the few workflows in which a run still
[ends once an error output has handled a failure](/build/canvas/#where-an-error-output-cant-lead); saving tells you
when yours is one. In some of them a step behind an error output also ran when another step failed, or in every round
of a loop, and not always when its own step did. Now it runs only when the step it is
wired to fails. Saving still tells you of a wire that isn't followed.

There is nothing to do. Runs under way finish the old way; a called workflow that the upgrade cuts off starts again
the new way.

#### One-click Google steps: what changes

This is about you if a workflow uses Google Calendar, Google Sheets or Google Docs through one-click sign-in. With your
own Google credentials nothing changes.

- **Create event emails nobody** when *Notify guests* is *No one*. *External guests only* isn't possible for a new
  event there: with guests, the step now fails and says so, instead of emailing all of them. Saving tells you too. And
  the account's owner is no longer added as a guest.
- **Create event fails when End is before Start.** It made an event of 30 minutes.
- **Delete event can't email the guests there,** whatever *Notify guests* says. That hasn't changed, but the run now
  tells you, unless you chose *No one*.
- **Update row needs a cell in its range**, such as `Sheet1!A2`. With only a tab's name it added rows at the end; now it
  fails and says so, and saving tells you. The same goes for whole columns or rows, such as `Sheet1!A:C`. To add rows,
  use *Add row*.
- **List calendars gives up to 100 calendars,** not 10.
- **Append text in Google Docs is now sent to Google.** Until now the step always failed without asking. *Get event by id*
  still can't run there, and saving now tells you.
- **Update event** still doesn't pass *Notify guests* on. That hasn't changed.

#### Publishing tells you which steps can't run

Until now only saving did, so a version could go live whose next run failed. Publishing, promoting and restoring now
name each step the one-click account of that environment can't run, and each loop without a list to go through. The
version still goes live.

A warning about several steps begins with one that fails, and **Show all** opens the rest.

#### The example opens unsaved

**Open the example** made a workflow as soon as you pressed it. Now it only opens it: look around, run it, go back, and
nothing is left behind. **Save** makes it a workflow, with the change to review. Examples you already have stay.

#### "Connect an agent" is now "Connect your AI assistant"

It's about the assistant you already use, such as Claude Code, not about the *AI Agent* step. The list in
**Settings → Keys** is now called **Connected assistants**. Everything that is connected stays connected.

#### Some fields have a clearer name

Fields of Sarati's own steps were named after their key: Google Calendar's *Notify guests* read *Send Updates*, Slack's
*Message* read *Text*, Linear's *Team* read *Team ID*. The form, the warnings and a failed run now all say the clearer
name. Nothing in your workflows changes, and there is nothing to do.

### v0.2.42

#### Before you upgrade: a run goes on after a handled failure

This is about workflows in which a step has an [error output](/build/canvas/#when-a-step-fails): a wire to what
should run when that step fails, such as a mail to you. If none of yours has one, nothing in this version needs
doing first.

Until now the run stopped after that. Now it [goes on](/build/canvas/#go-on-after-a-failure), in live workflows
too: steps beside the failed one run, a loop takes its next item, and a wire back to the normal path is followed.
A step that then asks for a value the failed step never gave fails too. So a run that ended as completed can now
end as failed, and whoever made the workflow is [emailed](/run/runs/#when-a-workflow-fails-youre-emailed).

After a failure, a step that asks for a value of a step the failure skipped used to fail. Now it runs, with an
empty value or with what stands after [`??`](/build/data/#when-there-is-no-value).

1. **Be on v0.2.41.** From an earlier version, set `SARATI_VERSION=0.2.41` in `.env` and upgrade to it first. You can
   also upgrade straight to this version: do step 4 first, and steps 2 and 3 right after the upgrade.
2. **List what changes for your live workflows.** This only reads, and needs nothing but the database:

   ```bash
   cd sarati && docker compose exec sarati sarati-failure-report
   ```

   If the answer is `Nothing changes for your workflows.`, go on to step 4. Otherwise it names each workflow, the
   environments that run it, and what to change. On five containers it is `docker compose exec service` instead;
   running it by hand, `docker exec sarati`.
3. **Change two of its groups:** *Change these first*, and the steps that no longer handle a failure. In the others,
   change only what you don't want; they stay on the list. Publish each change, and promote it to every environment
   the list names. It works the same in both versions.
4. **Take off what must not begin to run.** Some live workflows failed at the start of every run until now, and may
   begin to run: they were *too large to run*, or have one of the four drawings that
   [can't start in v0.2.41](#going-back). If you know of one and no longer want it, open **Promote** at its live
   version and choose **Remove from production** now.
5. **Upgrade, then run the command once more.** If you set `SARATI_VERSION` in step 1, set it to `latest` first. Only
   this version also lists:
   - **Workflows that may begin to run,** the ones of step 4.
   - **Steps that now start later, although nothing fails.** A wire from a step that handles a failure used to be
     ignored, and now its target waits for it, through a long **Wait** too. To run the target without that, lead the
     wire to a copy of it.

   The command lists only what is live. So run it again after you publish, restore or promote a version saved before
   the upgrade. Doing so also warns you where a step fails, waits or doesn't run because of an error output.

Runs under way finish the old way. A workflow that such a run calls after the upgrade runs the new way.

#### A one-click trigger that Composio paused says so

This is about one-click triggers. Composio pauses a trigger when its account expires, and until now Sarati went on
showing both as working. Now the account reads as expired and the workflow as not listening, within fifteen minutes.
If you see that right after the upgrade, the trigger was paused before it: connect the account again and assign it
under **Integrations → Environments** ([more](/build/triggers/)).

In an organization that uses a Composio key of its own, Sarati notices neither a paused trigger nor an expired
account yet, and **Test** can't check a one-click account there. Disconnecting one there doesn't delete it at
Composio, so delete it in your Composio account too. A later version mends all of this.

#### An event an app sends to a full workspace waits

This is about workflows that an app's events start. An event sent while the workspace was full was lost, unless the
app sent it again. Now it waits up to 24 hours and starts once there is room
([more](/build/triggers/#events-that-wait-for-room)). One that can't start in that time is a failed run, which counts
for the [failure emails](/run/runs/#when-a-workflow-fails-youre-emailed). A **Webhook** step, a form and a chat still
answer `429`.

#### A key nobody could check is no longer called working

This is about keys you paste for OpenAI, Claude, GitHub or another app that Sarati
[can't ask about a key](/build/connections/#is-the-key-right). It said *Connected*, and **Test** said that the key was
working, though nobody had asked the app. Now it says that the key is saved and that the first run shows whether it
works, and **Test** is gone there. Your connections go on as before.

#### Scripts that use the API

- **An approval after an error output has a shorter key:** `approval`, where it was `charge#error/approval`. A script
  that sends such a `step_key` has to send the new one for runs started after the upgrade. `GET /api/runs/waiting`
  gives the key of each.
- **`POST /api/connections/<id>/test`** answers `"ok": false` with `"unchecked": true` for a key nobody can check, where
  it answered `"ok": true`. The `status` stays `active`.
- **An app is answered `202`** for an event that waits for room.

### v0.2.41

#### Unused one-click triggers at Composio are removed

This is about you if you run a second install made from the same database, or made triggers at Composio
yourself. Within about half an hour, Sarati now removes every one-click trigger at Composio that sits on an
account connected in Sarati and that no live workflow here uses.

Before you upgrade, give the second install a Composio key of its own. Move triggers you made yourself to an
account you connect at Composio, not in Sarati.

#### You're emailed when a trigger stops working

Where [email](/operate/configuration/#email) is set up, whoever made a workflow is now also emailed when its trigger
stops working ([when, and what is wrong](/run/runs/#when-its-trigger-stops-working)). A trigger already broken at the
upgrade is told of an hour or a day after it.

What turns off [the emails about failed runs](#youre-emailed-when-a-workflow-fails) turns these off too. The
triggers already broken at the upgrade take at most half of a day's emails, so if you have many of them, the last
are told of on a later day.

#### Error outputs: v0.2.42 changes what runs after them

This is about workflows with an error output. Nothing changes in this version. In v0.2.42 a run goes on once an
error output has handled a failure, where it ends in this one. Publish, promote and restore now say what that
changes for the workflow, and [one command lists it](#before-you-upgrade-a-run-goes-on-after-a-handled-failure)
for every live one.

#### A reference can name what to use instead

`{{get_price.price ?? "none"}}` gives `none` when there is no price, or when the step before it failed and the
run went on. [How to write it](/build/data/#when-there-is-no-value). References you have work as before.

**Before you go back to v0.2.40 or earlier, take the `??` out of every live workflow.** There such a reference is
always empty. The run doesn't fail, and somebody gets a mail that says *Price: .* A run already under way, one that
waits for an approval for example, keeps the references it started with: let it finish first, or cancel it. This
lists the live workflows and the runs under way that use one:

```bash
cd sarati && docker compose exec -T sarati psql -h 127.0.0.1 -U sarati sarati -c "SELECT coalesce(w.name, u.name) AS workflow, coalesce(u.environment, 'Default') AS environment, u.used_by FROM (SELECT p.workflow_id, NULL AS name, p.environment, 'live version' AS used_by, coalesce(v.workflow_ir, v.workflow_json)::text AS doc FROM workflow_env_pointers p JOIN workflow_versions v ON v.id = p.version_id UNION ALL SELECT workflow_id, plan_id, environment, status || ' run of ' || to_char(started_at, 'YYYY-MM-DD HH24:MI'), plan::text FROM runtime_runs WHERE status IN ('running', 'waiting')) u LEFT JOIN workflows w ON w.id = u.workflow_id WHERE u.doc ~ '[{][{][^{}]*[?][?]' ORDER BY 1, 2, 3"
```

#### History says which key or agent acted for you

This is about you if you use API keys or connected agents. A version, a review, a comment and a run one of them
made now name it after you, for example *by Ada via Agent Cursor*. The name stays after the key is revoked, and
goes when your account is deleted. What was made before the upgrade says nothing extra.

#### `author` in a commit is ignored

This is about scripts that call `POST /api/workflows/<id>/commit`. A version now names the person whose key or
session saved it, whatever `author` says. The script goes on working. To say more about a change, use
`commit_message`.

#### A step's name and the keys in it have a maximum length

This is about scripts, and about names you pasted. A step's name may have 200 characters, and the keys that lead
to one value in a step 1,000. A saved workflow with longer ones still opens, runs and goes live, and the next
save asks you to shorten them. A script gets `422` with the step's name
([all maximums](/operate/configuration/#workflow-size)).

#### A trigger's error stays until a check works

Publishing a change that leaves the trigger as it was no longer hides its error for up to a minute, and the
publish says that the trigger is still failing. An app's trigger whose live version can't run now reads
**Live, but its trigger is failing** too.

### v0.2.40

#### New email in Outlook watches the inbox only

This is about workflows that start with *New email* in Outlook and need mail from another folder. That mail starts
no more runs until you choose the folder, so do it right after the upgrade: pick it in the trigger's *Folder* field
and publish. In an environment other than production, promote it too. Only mail that comes from then on starts
a run.

This lists every live workflow on that trigger with no folder chosen, before the upgrade and after it:

```bash
cd sarati && docker compose exec -T sarati psql -h 127.0.0.1 -U sarati sarati -c "SELECT w.name AS workflow, e.name AS environment FROM runtime_trigger_activations a JOIN workflows w ON w.id = a.workflow_id JOIN environments e ON e.id = a.environment_id WHERE a.trigger_type = 'outlook.new_email' AND COALESCE(a.props->>'folder', '') = '' ORDER BY w.name, e.name"
```

- **Sent mail, drafts and mail in other folders start nothing any more,** nor does mail that a rule in Outlook
  moves out of the inbox before the next check. A mail you move soon after it came no longer starts a second
  run.
- **In a folder you choose,** mail counts when it is put there within five minutes after it came, as a rule in
  Outlook does. Mail you move there later starts nothing.

#### You're emailed when a workflow fails

This is about every install where [email](/operate/configuration/#email) is set up. Whoever made a workflow is now
emailed when it fails ([what is sent, and when](/run/runs/#when-a-workflow-fails-youre-emailed)): at most once a day
for each workflow and environment, and 20 a day from the whole instance. Runs that failed before the upgrade
email nobody.

It is on for everybody. To send none, set `FAILURE_EMAILS_PER_DAY=0` in `.env` before you upgrade. Each person can
turn them off for one workflow or for all.

#### Runs are traced too

This is about you if Sarati sends [traces](/operate/configuration/#tracing). It now also sends one for each run and
one for each of its steps: the run's id, how long it took, what each step does and whether it failed. Never what
a step was given or returned, nor the names of workflows and steps. Expect more entries at your receiver.

#### The AI composer follows `ANTHROPIC_BASE_URL`

This is about you if `.env` has a line of that name. It did nothing for the composer's conversations. Now they go
to the address it names, with the composer's key. Take the line out if they should go to Anthropic.

#### One container has 30 seconds to stop

This is about you if you run the container by hand. The `docker run` line now gives it 30 seconds to stop
(`--stop-timeout 30`). The one you have keeps Docker's 10 until you make it anew, so stop it with
`docker stop -t 30 sarati` this once, as [the upgrade commands](#upgrade) do.

However you run it, one container now goes on trying to start a part that ends right after its start, for 75 days.
Until now the database could stay down after it was killed, until you restarted the container.

#### An `Idempotency-Key` answers only whoever sent it

This is about scripts and agents that send one. Each now gets back only its own kept answers. If you change your
API key, or reconnect an agent, between a request and its retry, the retry is refused with `422` and the code
`idempotency_key_taken`. The first request may have gone through: check before you send it again.

#### A review's test no longer takes a run a key or an agent started

This is about you if an API key or a connected agent starts your runs. **Test this branch** on the latest run now
takes your newest finished one that you or a trigger started. To test with the other, paste its trigger data as
JSON. See [Reviews](/version-control/reviews/).

#### What a failed Code step says

This is about workflows and scripts that look for the words of its error. `Code node threw:` is now
`The code stopped with an error:`, and `Code node timed out after 5000ms` is
`The Code step timed out after 5000ms`. What a save says of a Code step it refuses changed alike. Runs that
failed before keep the old words, so look for both.

#### A workflow that others call has a maximum size

This is about workflows with tens of thousands of steps. One that others call may come to at most
[50,000 steps and 20 MB](/operate/configuration/#workflow-size); there was no maximum before. A larger one no
longer goes live, and a call of it fails and says so. Let fewer steps in it share a long error path, or split it.

In return it is read and prepared once for each version, not for each call. A very large one took up to half a
minute a time, and the service answered nobody meanwhile.

#### A pasted key is checked with its app

This is about connections to Airtable, Asana, Calendly, HubSpot, Intercom, Linear, Notion and Stripe with a
pasted key. Sarati now asks the app whether it takes the key, when you paste it and on each **Test** under
**Integrations**. Until now a test said only that the key was stored.

- **A key the app refuses is marked Failed,** and nothing runs as that connection until it works again. The
  upgrade checks no key by itself, so test the ones you have. [What each answer means](/build/connections/#is-the-key-right).
- **Reconnect asks for the new key** there, and signs in again through the same app on a connection made through an
  OAuth app of your own or the operator's. Until now both opened one-click sign-in.
- **Every Reconnect keeps the old connection** if the new one doesn't work, or if the old one works again by then, and
  names the environments that still use it.

#### Two steps at once no longer end a sign-in

This is about connections made through an OAuth app of your own, or one the operator set up. Two steps that needed
a renewal at the same moment each asked for one, and the connection could end as **Expired** though it still
worked. Now they share one. If a connection says *The provider declined to renew access*, press **Test** once
before you reconnect it.

#### Variables

A workspace can now have [variables](/build/variables/): one name, with a different value in each
environment, which a step reads as `{{$vars.name}}`. They get [a screen in v0.2.46](#variables-have-a-screen):
until then an owner or admin sets them through the API, at `/api/variables`. Nothing changes until somebody
adds one.

**Before you go back, take the variables out of every live workflow.** Write the value into the step
itself and publish. Another environment has its own value: save a version with that one and promote it
there. If you leave a variable in:

- **On v0.2.38 and earlier the step sends the text as it stands.** The run doesn't fail, and somebody
  gets a mail that says *to {{$vars.channel}}!*.
- **On v0.2.39 no new run of that workflow starts.** A webhook's sender is told why, and a schedule's
  trigger shows it.
- **A Code step that reads `$vars` fails** on all of them.

This lists the live workflows that use one:

```bash
cd sarati && docker compose exec -T sarati psql -h 127.0.0.1 -U sarati sarati -c "SELECT w.name AS workflow, p.environment FROM workflow_env_pointers p JOIN workflow_versions v ON v.id = p.version_id JOIN workflows w ON w.id = p.workflow_id WHERE coalesce(v.workflow_ir, v.workflow_json)::text LIKE '%\$vars%' ORDER BY 1, 2"
```

A run already under way finishes there with the values it was given. The variables stay, and workflows
that use them run again once you come back.

#### Runs that wait no longer hold up a stop

A stop, a restart or an upgrade now ends within about 8 seconds, however many runs wait for an approval
or on a **Wait** step. Until now one of them was enough to hold the service until Docker killed it, and this
upgrade still stops the version you have, so it can take longer one last time. Every run goes on where it was at
the next start, except for what the stop cuts off:

- **A step that needs more than the 8 seconds** runs again at the next start, as before. The log names it.
- **A step that waits for its next retry** goes on at the next start with the tries it has left: a step's tries now
  count over a restart too.
- **A workflow that a run was calling** starts over from its first step, if the call takes longer than the stop
  waits.

#### A step that takes the service down is given up after three times

A step that ended the whole service, by filling its memory for example, was run again at every start, about a
hundred times. Now it fails after the third, with a message, and the runs beside it go on. In a loop it is five
times at most for the whole run, or twelve if it happens only in some rounds, and a loop beside such a step can
lose rounds: [A step that takes the service down](/run/runs/#a-step-that-takes-the-service-down). A service that stands still
for about three minutes now ends itself, so that it is started again.

A run that only waits is no longer given up after about a hundred restarts. One an earlier version had given up,
and that is still listed as running or waiting, goes on once you upgrade.

#### Smaller changes

- **Google Drive, Notion, Outlook and Gmail with your own credentials** find what their app lists up to five
  minutes late, instead of two. The first check after the upgrade still looks two minutes back, so nothing
  older starts.
- **On a Gmail connection with your own credentials,** *New email* with a label and no search text also starts for
  mail you send to yourself.
- **Saving warns of a tool wire from a step that is no AI Agent.** No run ever followed one. The composer and
  connected agents can no longer draw one, and they hear with each edit what saving would newly warn of.
- **An API key is told less of other workspaces.** `GET /api/connections/<id>/references` and a refused
  `DELETE /api/connections/<id>` name only the environments in the key's own workspace, and `unlisted` says how many
  more there are.
- **An API key whose owner isn't a member of its workspace is deleted.** It was refused already, and no release has
  made one, so you have one only if somebody changed the database by hand. The log names each:
  `docker compose logs sarati | grep '080 '`.
- **An authorization URL with a `?` in it** works for an OAuth app of your own.
- **A workspace's name in an invite email** no longer turns into a link when it looks like a web address.

### v0.2.39

#### A trigger that had stopped goes on from where it stood

This is about workflows that start with **New record** (Salesforce), **New contact** (HubSpot) or **New
conversation** (Intercom). Such a trigger could stop for good after a large import, for example of more than 200
Salesforce records within two seconds, while Sarati still showed it as working. After the upgrade it goes on: it
starts a run for everything created since, oldest first and 100 a minute, even if that is months ago. If the
workflow sends emails, those go out too.

- **See which ones that could be.** This lists every workflow on one of the three, with the time its
  trigger last moved: when the newest item it started a run for was created. If your app holds newer
  items than that, the trigger had stopped. Without a time, it hasn't checked its app yet.

  ```bash
  cd sarati && docker compose exec -T sarati psql -h 127.0.0.1 -U sarati sarati -c "SELECT w.name AS workflow, e.name AS environment, a.trigger_type, CASE WHEN s.value #>> '{}' ~ '^[0-9]{10,13}([.][0-9]+)?$' THEN to_timestamp(left(s.value #>> '{}', 10)::numeric) END AS last_moved FROM runtime_trigger_activations a JOIN workflows w ON w.id = a.workflow_id JOIN environments e ON e.id = a.environment_id LEFT JOIN runtime_activation_store s ON s.activation_id = a.id AND s.key = 'cursor' WHERE a.trigger_type IN ('salesforce.new_record', 'hubspot.new_contact', 'intercom.new_conversation') ORDER BY last_moved"
  ```

- **To skip what a trigger missed,** publish a version with another trigger before you upgrade, for
  example a schedule, and publish the version you want after it. In an environment other than
  production, promote both instead. A new trigger only looks at what is created from then on.

#### A step's first wire always counts

This is about a step behind an **If** or a **Switch** that also has a wire from where things start: the trigger, a
**Loop** or an error output. Until now only the wire from the If counted: when it went the other way, the step
was skipped. Now the step runs every time, in live workflows too, once what is before it is done. What it reads
from a step that was skipped is empty.

If it should run on that side only, remove the wire from the start and publish again. A run already waiting when
you upgrade still ends the old way. This lists these steps in your live workflows, before you upgrade:

```bash
cd sarati && docker compose exec -T sarati psql -h 127.0.0.1 -U sarati sarati -c "WITH live AS (SELECT w.name, p.environment, coalesce(v.workflow_ir, v.workflow_json) AS doc FROM workflow_env_pointers p JOIN workflow_versions v ON v.id = p.version_id JOIN workflows w ON w.id = p.workflow_id) SELECT DISTINCT live.name AS workflow, environment, found.name AS step FROM live CROSS JOIN LATERAL (WITH RECURSIVE step AS (SELECT n->>'id' AS at, n->>'name' AS name, n->>'node_type' AS type, n->>'node_type' ~* '^orchestr:(webhook|schedule|chat)\$|trigger\$' OR coalesce(n->'metadata'->>'trigger', '') = 'true' AS trig FROM json_array_elements(doc->'nodes') n), wire AS (SELECT a.at AS a, a.type, e->>'target_node_id' AS b, CASE WHEN coalesce(e->>'port_type', 'main') = 'main' THEN CASE WHEN trig THEN 'trigger' WHEN a.type = 'orchestr:loop' AND coalesce(e->>'source_port', '0') = '0' THEN 'first' ELSE 'on' END WHEN e->>'port_type' = 'error' AND NOT trig THEN 'first' ELSE 'tool' END AS kind FROM json_array_elements(doc->'edges') e JOIN step a ON a.at = e->>'source_node_id'), inside AS (SELECT DISTINCT a AS scope, b AS at FROM wire WHERE kind = 'first' UNION SELECT '', at FROM step WHERE NOT trig AND at NOT IN (SELECT b FROM wire WHERE kind <> 'trigger') UNION SELECT scope, b FROM inside JOIN wire ON a = at WHERE kind = 'on'), way AS (SELECT scope, at, true AS always FROM inside i WHERE NOT EXISTS (SELECT 1 FROM wire JOIN inside f ON f.at = a WHERE b = i.at AND kind = 'on' AND f.scope = i.scope) UNION SELECT scope, b, always AND type NOT IN ('orchestr:if', 'orchestr:switch') FROM way JOIN wire ON a = at WHERE kind = 'on') SELECT step.name FROM way JOIN step USING (at) JOIN wire ON b = at AND (kind = 'first' AND a = scope OR kind = 'trigger' AND scope = '') GROUP BY scope, at, step.name HAVING NOT bool_or(always)) found ORDER BY 1, 2, 3"
```

`(0 rows)` means there is none. A step that both sides of an If lead to is listed as well; it ran every
time already.

#### Five containers: re-run the installer

This is about installs with five containers. `docker-compose.yaml` changed, and only the installer refreshes it,
so `docker compose pull` alone is not enough this time. With the new file the AI composer keeps its chats over a
restart or an upgrade. Chats from before the upgrade are gone.

#### Requests can be traced with OpenTelemetry

This is about you if `OTEL_EXPORTER_OTLP_ENDPOINT` or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` is already set. Sarati
starts sending traces there with this version: each request's route, status and time, its slow and failed
database queries without their values, and the model, time and tokens of each answer of the AI composer, never
what was written or answered. `OTEL_SDK_DISABLED=true` keeps it off. With no address set, nothing is ever sent.
[Tracing](/operate/configuration/#tracing) lists the settings and what it costs.

#### New Email on a one-click Gmail connection watches the inbox

This is about workflows that start with *New Email* on a managed Gmail connection.

- **It no longer starts for mail you sent yourself,** meaning mail to others. A workflow that answers new mail
  could start itself with its own answers.
- **Nor for mail that a Gmail filter keeps out of the inbox,** unless you choose its label in the
  trigger. With a label chosen, all mail that arrives with the label counts, except what you only sent, and mail
  without it doesn't. You can choose the label before you upgrade.
- **Nor, without a label, for mail that is archived or deleted before the next check,** or while Sarati is down.

On a Gmail connection with your own credentials, *New email* with a label and no search text now starts for all
mail that arrives with that label too. Until now that mail also had to be in the inbox.

#### New task in Asana starts for new tasks only

This is about workflows that relied on edits. Before, a task that was already in the project started a run when
somebody edited it for the first time. Now editing an old task starts nothing. A task moved in from another
project still does, but in a project of more than 5,000 tasks only one created there does.

#### A public chat that ends in a loop now answers

This is about public chats. One that ends in a loop answered with nothing. It now answers with what the last step
of each round returned, so visitors can read that, also where nobody has saved the workflow since. If they
shouldn't, put a step after the loop that says what they may read. That works before the upgrade too.

#### Sarati no longer shows inside another site's page

This is about dashboards that show Sarati in a frame. Every page now refuses that, so nobody can lay a page of
their own over Sarati's buttons. Use a link instead.

#### Sign-ins, agents and API keys are recorded

This is about you if you run Sarati for other people: your own privacy policy, the page you set as
`PRIVACY_POLICY_URL`, may have to say so. Sarati now keeps [a record](/operate/users/#what-is-recorded) of what happens to
an account's access: sign-ins, devices signed out and pauses for 90 days, agents and API keys until the account
is deleted. None holds an IP address, the device, or any part of a password, code or key.

#### Scripts and agents that read changes or merge

- **A script that answers conflicts** must send `source_version_id` and `target_version_id` with its
  `resolutions`, or it gets `400` `merge_versions_required`. The answer that lists the conflicts carries both. When
  a branch has moved since, it gets `409` `review_moved`.
- **In diffs and conflict answers from the API and MCP,** a side that has no such key leaves its value out; `null`
  means that the value is null. A key with a dot in its name is written in brackets:
  `parameters.data['user.name']`.
- **In a comparison,** `renames` also holds `old_id` and `new_id`, and each entry `name_shared`: another step has
  the same name.
- **The message Sarati writes for a version saved without one** tells steps of the same name apart.

#### Merges and reviews

- **A merge brings every change inside a JSON field, or asks about it.** A removed key is removed, where `null`
  used to be written, and a key with a dot in its name stays one key. When one branch replaced a field and the
  other changed something inside it, the merge asks. What earlier merges wrote
  [stays as it is](#check-json-fields-that-a-merge-changed).
- **A merge lands what you were shown.** If somebody saves to either branch while you read a review or pick sides,
  nothing is merged, and the page loads the new state.
- **An approval that no longer counts turns grey**, with the reason beside it.
- **Comparing two versions no longer mixes up steps that have the same name.** A step that was deleted and added
  again shows as one removed and one added. A connection moved to another output now shows in the pictures.

#### Wrong tries on a signed-in device pause that device only

Ten wrong passwords or two-step codes given on a device that's signed in, to confirm it's you or to change the
password for example, paused the whole account for an hour. Now they
[pause that device alone](/operate/users/#too-many-wrong-tries-on-a-device-thats-signed-in), and wrong ones at sign-in no
longer pause a device that's signed in. Devices signed in with Google, GitHub or single sign-on share the pause
for wrong passwords. The account is emailed which device it was and when, once a day at most.

A script that confirms with a session's token now gets `429` `confirm_paused` with `retry_after_s` for the tenth
wrong password or code within an hour, and for every one in the hour after it. That was `401`
`invalid_credentials`, `400` `current_password_invalid` or `429` `two_step_paused`, which stays what a sign-in
answers. `issuer` names the provider where its sessions share the pause.

#### Triggers

- **Many new items at once no longer go missing,** for example when more than 20 emails came in a minute on a
  managed Gmail connection. One check starts at most 100 runs, for the oldest items first, and the rest start at
  the next checks, a minute apart.
- **A trigger that goes live starts nothing for what is there already.** On Airtable, Mailchimp, Google Calendar,
  Gmail, Google Drive, Notion and Outlook, something created in the two minutes before could start a run.
- **A schedule starts on time** while an app answers slowly or a trigger works through a large import.
- **Publish, restore and promote say when a trigger isn't listening, and why.** They wait for it for up to ten
  seconds. The workflow list says it too, in place of *Active*.
- **A webhook whose live version can't run shows why on the overview**, with the time of the last refused
  call. It answered `422` before and still does, but nothing in Sarati showed it.
- **Over the API**, `POST /api/workflows/:id/publish`, `/restore` and `/promote` also answer `triggers`:
  how each trigger in that environment stands, `[]` without one, and `null` while that isn't known yet. Each
  workflow in `GET /api/workflows` has them for all its environments. The entries are those of
  `GET /api/triggers/activations`, which now also have `last_refused_at`, `more_waiting` and `left_out`.

#### Steps and runs

- **A Loop goes through a list typed into its *Items* as JSON.** Until now the run failed there. Saving warns
  when *Items* can never be a list.
- **An AI Agent step follows its failure settings.** Set to *Continue*, it lets the run go on. Set to retry, it
  asks the model again when that can help, not for a wrong key.
- **A step waiting to try again stops** when its run is cancelled or out of time.
- **An answer of more than 16,000 characters is stored shortened,** and its step now counts as not tested in the
  editor. If you tested a branch with *Latest run* and the trigger's data was longer than that, test it again:
  both versions ran on a shortened stand-in.
- **A step whose id a run fills in itself can't go live.** A run keeps the trigger's data under the name
  `trigger`, and a **Loop** its item under the one you give it, so a step with such an id failed with *Duplicate
  node id*. Only the composer, an agent, the API or an import could give one. Saving now names the step and what
  to do. What is live already stays live.
- **The composer and connected agents can wire every output of a Switch.** Before, they couldn't get past the
  second. Saving also warns of a wire from an output an **If** or a **Switch** doesn't have, such as one left
  over from a case that is gone: no run follows it.

### v0.2.38

**In a team workspace, everyone now sees every run of its workflows** in the **Runs** list, a
trigger's and a teammate's test included, with what each step returned. Until now the list held only
your own runs. This goes for the runs already kept, too: a test that read someone's own mail is then
there for their teammates to open. **Runs I started** on that page lists only yours.

#### A public chat answers with its reply only

- **The answer has `run_id`, `session_id` and `reply`, and nothing else.** `outputs`, the result of every
  step, is gone, and an AI Agent's reply comes without the tool calls it made. A site that read either
  has to read the run instead, signed in or with a key that holds `workflow:read`.
- **`reply` is always there.** It is `null` when the last step didn't run or returned nothing, where the
  field was missing until now. A failed step set to *Continue* reads `{"__errored":true}` in it, without
  its error. [What a visitor reads](/build/triggers/#what-a-visitor-reads) has the rest.
- **A chat whose run fails says only that it couldn't answer**, with the run's id. So does one whose last
  step fails and is set to *Continue*. The reason is on the run, in Runs. A live version that can't run
  now shows up there too.
- **An agent's live steps need a sign-in** and the right to open the workflow. An editor tab left open
  over the upgrade shows none until it is reloaded; the reply still comes.
- **A key that holds only `workflow:invoke`** gets the answer or the error, without the steps. Over MCP,
  the error of a failed run now has the run's id, for every key.
- **If your site picks its own chat session ids, make them random and secret.**

#### A Loop whose last step leads back to it no longer runs

v0.2.37 ran the steps inside once, not once for each item, and still said *Completed*. Now its webhook
answers `422`, and no run is recorded. Remove that connection and publish again: a Loop repeats by itself.

To list the live workflows this stops, before you upgrade (on one container,
`exec sarati psql -h 127.0.0.1` in place of `exec db psql`; running it by hand,
`docker exec sarati psql -h 127.0.0.1 -U sarati sarati -c "…"`):

```bash
cd sarati && docker compose exec -T db psql -U sarati sarati -c "WITH RECURSIVE live AS (SELECT w.name, p.environment, v.id, coalesce(v.workflow_ir, v.workflow_json) AS doc FROM workflow_env_pointers p JOIN workflow_versions v ON v.id = p.version_id JOIN workflows w ON w.id = p.workflow_id), line AS (SELECT DISTINCT id, e->>'source_node_id' AS a, e->>'target_node_id' AS b, coalesce(e->>'source_port', '0') AS port FROM live, json_array_elements(doc->'edges') e), body AS (SELECT l.id, n->>'id' AS loop, n->>'name' AS loop_name, line.b AS at FROM live l, json_array_elements(l.doc->'nodes') n, line WHERE n->>'node_type' = 'orchestr:loop' AND line.id = l.id AND line.a = n->>'id' AND line.port = '0' UNION SELECT body.id, loop, loop_name, line.b FROM body JOIN line ON line.id = body.id AND line.a = at WHERE at <> loop) SELECT DISTINCT live.name AS workflow, environment, loop_name AS loop FROM body JOIN live ON live.id = body.id WHERE at = loop ORDER BY 1, 2"
```

`(0 rows)` means there is none.

#### Triggers

- **A long run no longer holds up other triggers.** A schedule or polled trigger starts its runs on time,
  even while an earlier run is still going, its own or another workflow's. Before, one run that waited, on
  an approval for example, could hold up every schedule and polled trigger on the server. If two runs of a
  schedule at once would do harm, give it more time between runs.
- **Runs that wait now add up.** Once the workspace holds
  [the most it may](/operate/configuration/#run-limits), its webhooks and chats are refused too.
- **Schedules no longer skip a turn.** *Every N minutes* did so most: *every minute* ran about 4 times in 5.
  Cron did now and then. Now each minute is checked, so expect more runs from short intervals.
- **A trigger no longer starts runs again for old rows** once a sheet has more than 5,000 rows, or an
  HTTP or RSS list more than 1,000 items. Right after the upgrade, some old items may start one more
  run, or a row added at that moment may not start one. Todoist's *New task* now sees every task, not
  only the first 200.
- **A workflow's page says when its trigger is failing:** a warning dot, the whole error, and that no
  runs start until a check works. Until now it kept reading *Live*.

#### Reviews count each reviewer's latest decision

- **An approval by someone who has left the workspace no longer counts.** Into a protected branch, such a
  review needs another approval before it merges.
- **A request for changes also holds any other open review of the same two branches.** The refused merge
  names that review and what it needs.
- **A reviewer who asked for changes and approved later no longer holds the review.** In v0.2.37 it
  stayed held for good.

[Approve](/version-control/reviews/#approve) has the rules.

#### Signing out your other devices also stops a copy of this one

Changing your password, signing out every other device, turning two-step verification on and
disconnecting Google, GitHub or single sign-on keep the device you're on signed in, now under a new
session: a copy of its cookies stops working at once.

- **A page left open from before the upgrade signs in again after one of these.** Reload it first.
- **A script that does one with a session's token has to use the new token it gets back.** The old
  one is refused from then on. `POST /api/account/password` and `DELETE /api/auth/<provider>/link`
  answer `200` with `token`, `expires_at` and `session_expires_at`, where they answered `204`, and
  `POST /api/account/sessions/revoke-others` and `POST /api/account/two-step/totp/confirm` add those
  three to their answer. Each also sets a new refresh cookie. [API keys](/agents/api-keys/) are unchanged.

#### Rate limits count each person, not each address

People behind one office address no longer use up each other's requests, and one person is counted
once wherever they connect from. [Rate limits](/operate/configuration/#rate-limits) has every rule.

- **If you set `THROTTLE_LIMIT` yourself,** it used to be what one address could send. It is now what
  each signed-in person, key or agent can send, so a number raised for a busy office can come down.
- **All of a person's keys together start at most twice `THROTTLE_LIMIT` workflows a minute,** 120
  unless you set it, through `POST /api/workflows/<id>/invoke`. One key used from several servers has
  one count, 60 unless you set it, where each server used to have its own. If yours start more, raise
  `THROTTLE_LIMIT`: this route now follows it.
- **A new setting, `MCP_CALLS_PER_MINUTE`,** changes the 240 requests a minute each agent may send
  `/mcp`. All of one person's agents and keys together get twice that.
- **The message changed** from *Rate limit exceeded. Please try again later.* to *Too many requests.
  Try again in 24 seconds.* The status is still `429`, so a script should read that, not the words.

#### Running and waiting runs share one maximum of memory

A new run is refused with `429` once all of them together hold a quarter of the memory Node gives the
service, or those of one workspace half of that
([`UNFINISHED_RUNS_MAX_BYTES`](/operate/configuration/#run-limits)). An instance with a single workspace
gets only that half unless you raise the number.

- **Runs waiting when you upgrade all go on**, also when they hold more than the maximum. The service says
  so in its log, and refuses new runs until enough have finished. The one exception is a run started before
  v0.2.36 with data nested hundreds of levels deep: it is ended, saying why.
- **If the upgraded service doesn't stay up for lack of memory**, start it again: it then ends the largest
  waiting runs, each saying why, and keeps the others. To keep them all, give it more memory first. Going
  back to v0.2.37 in between doesn't change that: the next start of v0.2.38 still ends them if they don't fit.
- If thousands of runs wait in one workspace, set the number higher before you upgrade, or new runs there
  may be refused until enough have finished.

#### Check JSON fields that a merge changed

When a branch removes a key from inside a JSON field, the merge writes `null` there instead. When a key
has a dot in its name, `"user.name"` arrives as `"user": {"name": …}`. The review shows neither. Every
version before v0.2.39 does this, so open the step on main after such a merge and look at the field.

To put it right, work on a branch: copy the step, paste it, correct the field in the copy, delete the old
step and connect the copy in its place. A new step is merged exactly as it is written. It has a new id, so
change the references to the old one; saving names each step that still reads it.

#### Also changed

- **A merge asks when one branch deletes a step and the other connects something to it.** Until now that
  connection was dropped without a word, so a step put behind a deleted *If* ran every time. Look at
  workflows merged that way: a step with nothing leading to it runs on every start.
- **Signing out closes your work in every other tab of that browser too.** It first names the workflows
  with unsaved edits and asks.
- **An app step whose answer is too large fails and says so,** through Composio past 17 MB unless
  `STEP_OUTPUT_MAX_BYTES` is set. It isn't tried again, since a change it made may already be done.

### v0.2.37

There is no migration and no new setting, and v0.2.36's data works as it is.

**Known fault, to be fixed in v0.2.38:** after you copy and paste a step, pressing Delete or Backspace
removes the original instead of the copy. Click the copy before you press it. **Undo** brings the original
back.

#### Only a reference written in the workflow is filled in

[Text that comes in with a run](/build/data/#insert-a-reference) — a form, a chat message, an app's
answer — now reaches every step exactly as it came. References in your steps' own fields are filled in
as before, beside such text too.

- **A reference an AI Agent's model writes for a tool is sent as text.** The step then shows a warning
  naming it; put it in **Task / user message** if you meant it to be filled in.
- **`{{$account.email}}` in an AI Agent's task or system prompt stays text.** The AI may copy it into a
  tool or its answer, where the version before still filled it in: a mail could now go to
  `{{$account.email}}` itself. Write the address in the task instead, or send the mail from a separate
  app step after the agent. Saving such a workflow warns you, and so does each run.
- **`{{$account.email}}` in a Call workflow step's input is passed on as text.** Use it in the app step
  of the workflow it calls instead. Saving such a workflow warns you.
- **Saving warns about a reference in an AI Agent's system prompt,** which was never filled in there.
- **A run in progress during the upgrade** follows this from its next step on, and an AI Agent step at
  work from its next tool call on.

#### Also changed

- **Undo stops at the merge after "Rebase onto latest".** Before, undoing further and saving could take a
  colleague's change out again. The version your colleague saved still has it.
- **One blocked visitor no longer makes others reach a limit early.** Someone told "Rate limit exceeded", or
  stopped from signing in after a try or two, may have met this.
- **A connected agent stays connected while its vendor's site is down.** Before, it could ask you to approve
  it again.
- **The sign-in screen offers "Try again" after 10 seconds without an answer**, and an invite opened then no
  longer looks used or invalid.
- **Moving several steps saves all of them**, moves by arrow key too. A focused step opens with [Enter or
  Space](/build/canvas/#use-the-keyboard), and a workflow list that can't load says so and offers **Retry**.
- **A stop always gets its last log lines out**, such as the name of a dry run it cut off. They were
  sometimes missing. Your other runs carry on after the restart, as before.

### v0.2.36

There is no migration and no new setting, and v0.2.35's data works as it is. Steps, runs and workflows
now have limits on time, memory and size. Ordinary workflows stay far below them, and
[Limits](/run/runs/#limits) lists them all.

#### What to look at

- **Markdown to HTML refuses large documents with many small tables**, from about 75 KB when it is only
  tables of one row. Split the document, or make fewer, larger tables.
- **A pattern or query that is too slow fails after 5 seconds.** Make it simpler, or give it less text.
- **A run whose results come to more than 64 MB in all is refused**, for example a loop over 1,000
  rows that keeps 100 KB of each. Keep only the fields you need, or split the work over several runs.
- **A step fails when what it reads is too large.** Ask for less. A webhook, form or chat call that sends
  too much is answered `400`.
- **A Switch with many cases can end a run over very many rows**, for example 50 cases over 80,000 rows
  when none of them holds. Put the most frequent case first, or split the rows over several runs.
- **Many heavy steps at once wait for their turn.** One that waits longer than a minute, or two for a PDF
  or Excel step, fails; try it again later.
- **A workflow has at most 1,000 steps, 5,000 connections and 200 cases in a Switch.** One saved above
  that still opens, runs and publishes, but has to be within them [when you save it
  again](/operate/configuration/#workflow-size).
- **A workflow no longer starts when many steps share a long or large error path**, for example 150 steps
  sharing two Code steps of 20 KB. The most is 10,000 steps or 4 MB, the path counted for each step. Put
  the path into a workflow of its own and call it with the values it needs. From v0.2.42 on this is about
  [a few drawings](/operate/configuration/#workflow-size) only.
- **A run in progress goes on after the upgrade**, and fails at the step where it is over a limit.
- **A loop round in which every step was skipped is now empty.** A condition on a whole round may answer
  differently, such as a while loop that goes on while `{{loopPrev}}` is empty. That goes for a run that
  waits during the upgrade too.

#### Also changed

- **Opening a branch again always shows the branch's own newest version**, and **Compare** uses it too.
  Before, both could show the version it started from; nothing saved was lost.
- **Next Day of Week refuses a day that isn't a whole number**, such as `Monday`. `7` is still Sunday.
- **Run JSONata Query names the mistake in a wrong query**, and button text is easier to read.

### v0.2.35

**Five containers: re-run the installer.** `docker/Caddyfile` changed, and only the installer
refreshes it, so `docker compose pull` alone is not enough this time. Behind the old file an agent
can't find where to sign in, while one with an API key connects as before. One container gets the
change with the new image.

#### An agent can sign in, with no key to copy

An agent that supports MCP authorization now needs only your instance's address. It opens a Sarati
page in your browser, where you choose what it may do and approve it:
[Sign in from the agent](/agents/mcp/#sign-in-from-the-assistant).

- **It turns on by itself** where [`PUBLIC_BASE_URL`](/operate/configuration/), which follows
  `SARATI_URL` unless you set it, is `https`, or plain `http` on the machine itself, as on a default
  install. Anywhere else the service logs `Agent sign-in is off:` and why as it starts, and agents
  connect with a key.
- **The upgrade connects no agent.** Each person approves their own, signed in, and it acts as them
  at `/mcp` alone, in their personal workspace.
- **API keys work as before,** and **Connect an agent** can still make one.
- **An agent left unused for 30 days is disconnected** and has to be approved again. End one sooner
  under **Settings → Keys → Connected agents**.
- **The first start adds four tables,** `agent_oauth_clients`, `agent_oauth_requests`,
  `agent_grants` and `agent_tokens`, and changes none you already have.

### v0.2.33

#### One container on Railway can count limits per visitor

On Railway, every visitor reaches the one container from one of Railway's edge addresses, which
change and are not published, so there was nothing to list in `SARATI_TRUSTED_PROXIES` and visitors
shared their limits — five sign-in attempts a minute among them — with everyone else arriving through
the same edge address. Set `SARATI_CLIENT_IP_HEADER=X-Real-IP` and the container's proxy takes each
visitor's address from the header Railway's edge writes;
[A platform's edge](/operate/configuration/#a-platforms-edge) says when that is safe.

- **Unset or empty, nothing changes:** the proxy reads `X-Forwarded-For` from the ranges in
  `SARATI_TRUSTED_PROXIES`, as before.
- **A value that is not one header name of letters, digits and hyphens, or that is `X-Forwarded-For`
  or `Forwarded`, stops the container as it starts,** with a line naming `SARATI_CLIENT_IP_HEADER`.
- **A five-container install is unchanged** and ignores the setting.

### v0.2.32

#### Without email, an invite vouches for an address and no longer confirms it

On an instance that sends no email, anyone signed in can make an organization, invite any address
and read the invite's link. A password sign-up through that link used to hold the address
confirmed, which locked its real owner out of it. Now such a sign-up still opens at once, but its
address is only *vouched for* — see
[An address an invite vouched for](/operate/users/#an-address-an-invite-vouched-for):

- **The account signs in with the address,** and while there is no email and no other account holds
  the address confirmed, accepts invites to it. `GET /api/auth/me` says `email_vouched: true` and
  `email_verified: false`.
- **Whoever proves the address gets an account of their own** — by an emailed code once email is on,
  or with Google, GitHub or single sign-on through an invite — and nothing is merged. While their
  account holds the address, password sign-in there doesn't reach the vouched one; if they delete
  their account or move it to another address, the vouched account's password signs it in again.
- **One account is vouched for at an address:** another password sign-up through an invite to it,
  without email, answers `409` `email_taken`.
- **An account's notices go only to an address that is its own:** one it holds confirmed, or holds
  through an invite while no other account holds it confirmed. An account whose address is neither
  is no longer emailed when its password changes or its password sign-in pauses.
- **An account whose address isn't its own counts its own wrong passwords apart.** Password sign-in
  at that address reaches another account, or none, yet the passwords this one gave confirming it's
  you or changing its password counted toward the address's
  [wrong-password pause](/operate/users/#too-many-wrong-passwords), and a right one cleared that
  count. Now they count against the account alone: they neither pause password sign-in at the address
  nor clear its count, and ten wrong ones refuse only its own passwords for an hour.
- **Once you turn email on,** until the person confirms the address with **Confirm** in
  **Settings → Profile**, a reset can't reach the account and it can't accept new invites
  (`invite_needs_confirmed_email`).
- **The operator commands act by address only on the one account that has confirmed it.**
  `sarati-set-password`, `sarati-link-sso`, `sarati-sign-out`, `sarati-reset-two-step` and
  `sarati-delete-account`, given an address only an invite vouched for or one more than one account
  uses, name each account with its id, standing and ways in, and change nothing; pass the id.
  `sarati-set-password` now takes an id too. Given the id of a vouched account whose address no
  other account holds confirmed, it disconnects every provider from it and revokes its API keys as it
  sets the password, so that password is its only way in; given one whose address another account
  holds confirmed, or one neither vouched for nor holding its address confirmed, it sets nothing,
  since password sign-in there doesn't reach it.
  `sarati-link-sso` connects no vouched account, by its id either, and `--list` marks one.
- **Every account from before this version keeps its address confirmed.** Earlier versions confirmed
  every invite sign-up, with or without email, and kept nothing that tells a proven one from one made
  without email, so none is demoted — demoting them would take the emailed reset and invites away
  from every real person. To remove an account someone made at another person's address, run
  `sarati-delete-account <id>`: it frees the address at once, and the real owner signs up through an
  invite.
- **The first start adds the `email_vouched` column and its index** (migration 063); there is
  nothing to do.

#### A create of an API key sent again never makes a second key

A key now keeps a hash of the `Idempotency-Key` its create carried. A retry with that key is refused
`409` `answer_shown_once` however late it comes, where before, a retry more than 24 hours on made a
second key. `POST /api/api-keys/revoke-by-idempotency-key` revokes exactly the key such a create made
— see [API keys](/agents/api-keys/#mint-one). The first start adds the `idempotency_key_hash` column
and its index (migration 064); there is nothing to do. A key made before, or after going back to
v0.2.31, keeps no hash, so it is revoked by its id.

### v0.2.31

**Settings** has a page for each job — Profile, Security, Keys, Preferences, and the page of the organization you're working in — and an old link lands where its section moved; `/settings` is still Profile.

#### Invites can be emailed

Set `SMTP_HOST`, or `RESEND_API_KEY`, with `EMAIL_FROM`, and an invite is emailed to the address it
names — see [Email](/operate/configuration/#email). With neither set, nothing changes: the link under
**Settings → Organization → Members** is how an invite arrives. Either way:

- **The invite's answer carries `emailed`,** `true` once its email was handed to the provider.
- **Invites are emailed 50 a day per organization, and 50 a day per person** across every
  organization, shared with the accounts their invites signed up. An account made before this
  version shares its 50 with no one, whoever invited it.
- **An invite's log lines name it by id.** `Invite <id> email failed: …` becomes
  `Could not email invite <id>: <reason>`, carrying the server's reply codes, or its reply with every
  address and secret taken out when it gave none, and with no mail
  set up a new invite logs `No email transport is configured, so invite <id> was not emailed`, no
  longer naming its role or organization.
- **On one container, `/data/runtime.env` also holds `FRONTEND_URL`,** so the message
  `sarati-test-mail` sends names the address the instance is reached at, and the command refuses a
  `FRONTEND_URL` that is not a bare origin, as the service does with a transport set.
- **A `FRONTEND_URL` that is not an http(s) URL stops the service at start,** naming the variable
  and what is wrong with it, never its value, whether or not mail is set up. The installer sets it
  from `SARATI_URL`, which `CORS_ORIGINS` already required to be one, so only a hand-set value can
  be refused.

Going back to v0.2.30 ignores the email settings: invites are made as before, and their links are
the way to send them.

#### A sign-up through an invite confirms its address with an emailed code

With email set up, a password sign-up through an invite link makes no account until the person
enters the 6-digit code emailed to the address they signed up with — see
[Confirming the address](/operate/users/#confirming-the-address). Without email, it opens at once,
as before, and the instance's first account never needs a code. From v0.2.32, such an address is
only [vouched for](#without-email-an-invite-vouches-for-an-address-and-no-longer-confirms-it).

- **The sign-up answers `202`** with `challenge_id`, `resend_after`, `expires_in` and
  `resends_left`, and the account opens on `POST /api/auth/local/register/verify` with that id and
  the code; `POST /api/auth/local/register/resend` sends a new one.
- **An address that already has an account is answered the same,** and is emailed that it has one
  instead of a code: the screen no longer says `email_taken` to anyone signing up there. Without
  email it still does.
- **A sign-up through an invite that wasn't emailed counts as its email** against the daily invite
  emails above, the first time it is emailed; past them it answers `429` `too_many_codes` with
  `Retry-After`, the same for an address that has an account.
- **An address mail can't be sent to,** like one with accented letters before the `@` or no dot
  after it, or one whose domain is written with invisible or look-alike characters, is refused as
  `email_invalid`, with email set up or not — at a sign-up and now at an invite too.
- **An address is one mailbox however its domain is written:** an account, a pending invite and an
  address's code limits under `bücher.example` hold under `xn--bcher-kva.example` too, and a
  single sign-on email whose domain is written with invisible or look-alike characters counts as
  no usable email. Every address is kept as `pat@bücher.example`, its domain in Unicode — or in
  ASCII, like `pat@xn--f9dt7l.example`, where its Unicode form keeps capital letters, as Cherokee
  domains do — so signing in, an invite and `sarati-set-password` work under either spelling.
- **The first start rewrites an address an earlier version kept another way,** like
  `pat@xn--bcher-kva.example` or one with an invisible character in its domain, into that spelling,
  for every account and invite. Where two accounts held one mailbox that way, the one already
  spelled so, or else the older, keeps the address. The other keeps its workspaces but no longer
  holds the address: it can't sign in with a password, an invite to the address goes to the one that
  kept it, and the service logs its id, so you can [delete it](/operate/users/#deleting-an-account)
  once nothing in it is needed. No earlier version kept who held the address when, so an account
  that gave it up and was made before the one that kept it took it — when that one was made or, if
  later, last changed its address — or at a time unknown, keeps none of the records naming it:
  deleting it takes the address out only of the invites it accepted there and, if its deletion was
  begun on v0.2.30 after going back, as any deletion begun there, of records made before the one
  that kept it was made. The one that kept it takes the records made since it took its address, or
  all of them if it took it at a time unknown or no later than every other was made; the rest go
  only with its deletion, and only once every account that gave the mailbox up as above is deleted
  before it — unless its deletion was begun on v0.2.30 after going back: as any deletion begun
  there, it then takes the address out only of the records made before the first account that gave
  the mailbox up was made, and none made since it took it, while one of those is not deleted.
  Either one's deletion finished on v0.2.30 after going back takes what any deletion finished there
  takes, as [Going back](#going-back) says. v0.2.30 kept no time when it
  confirmed an account's address in place after it was made, so deleting the one that kept the
  mailbox can take another account's records from before it was confirmed.
- **A refusal that leaves a sign-up nothing to try** — its last wrong code, an expired code or
  sign-up, or its codes spent — carries `retry_after_s` when its address must wait for a new code.
- **The first start adds the `email_challenges` table.** A sign-up's row is deleted a day after
  the last code or try it could take, and deleting an account deletes every row naming it or its
  address, under either spelling.

#### Sign in with Google and GitHub

Set `AUTH_GOOGLE_CLIENT_ID` and `AUTH_GOOGLE_CLIENT_SECRET`, or `AUTH_GITHUB_CLIENT_ID` and
`AUTH_GITHUB_CLIENT_SECRET`, and that provider's button joins email and password on the sign-in
screen — see [Sign in with Google and GitHub](/operate/configuration/#sign-in-with-google-and-github).
With neither set, nothing changes. They admit whom a password admits: the first account, then only
people with an invite — see [Users](/operate/users/#google-and-github).

- **Connecting a provider moved:** **Settings → Security** has a row for each provider the instance
  offers, single sign-on's included. Connecting no longer asks for the password: like disconnecting,
  it asks you to confirm it's you when you last signed in more than 10 minutes ago, and
  `POST /api/auth/<provider>/link/start` ignores `current_password`. Disconnecting works while the
  account keeps another way in, Google or GitHub included, and signs out the other devices that
  signed in with that provider. Either change is emailed to the account's confirmed address.
- **An account that signs in only with Google or GitHub may take a password:** **Forgot password?**
  emails it a code, and **Settings → Security → Password** sets one once it confirms it's you through Google or
  GitHub. The password is then a way in beside them, so the last of them can be disconnected. Only an
  account with no password and single sign-on connected, even beside Google or GitHub, is told to
  sign in there instead (`password_follows_provider`).
- **`GET /api/auth/me`'s `sign_in` changed:** `sso` gives way to `providers`, one entry per configured
  provider (`google`, `github`, `oidc`), each `{ connected, email }`. `GET /api/auth/local/status`
  gains `providers`, the providers it offers, and keeps `oidc` for this version.
- **Every provider has its own routes,** `/api/auth/google/…` and `/api/auth/github/…` beside
  `/api/auth/oidc/…`, and its own callback page, `/auth/google/callback` and `/auth/github/callback`.
- **"You already have an account" now names the ways in** — `ways_in` on the `409`
  `oidc_account_exists` answer — and, signed in that way, Settings offers to connect the provider.
- **A Google or GitHub address is taken as a sign-up's is:** in the one spelling its mailbox is held
  under, so `pat@xn--bcher-kva.example` from GitHub finds the account or invite at
  `pat@bücher.example`. A primary address mail can't be delivered to is refused as
  `oidc_email_missing`, and connecting such an account records no address for it.
- **Single sign-on through Google** (`OIDC_ISSUER` is Google) now shows Google's account picker to
  connect and to confirm it's you, instead of asking for a fresh sign-in (`max_age=0`), which Google
  does not offer: a browser still signed in to Google connects with one click.
- **The first start adds three columns** to the table of sign-in attempts: `provider`, so an answer
  is taken only on the callback of the provider that began it, and `spent_at` and
  `opened_session_id`, so reloading the callback page before Sarati answered ends a session the
  browser never got. Single sign-on attempts under way carry on.

Going back to v0.2.30 leaves Google and GitHub accounts in place, but only those with a password or
single sign-on connected can sign in there: before going back, have the rest set a password with
**Forgot password?** or **Settings → Security → Password**, or give them one with `sarati-set-password`, or come
back to this version. A Google or GitHub sign-in
started before going back can't be finished there.

#### Everyone signs in again once, and every sign-in is a session you can see and end

After the upgrade, everyone signs in again once: the browser goes back to the sign-in screen,
because a sign-in from an earlier version is refused. From then on each sign-in is a [session](/operate/users/#sessions) on its device
that lasts 7 days and can be ended at any time.

- **Where you're signed in:** **Settings → Security** lists each device signed in to the account, and signs one
  out, or every other. It is refused on its next request, the AI composer included.
- **Confirming it's you:** signing another device out, deleting the account and creating an API key
  ask for the password, or a fresh sign-in at single sign-on, Google or GitHub, when the last sign-in
  was more than 10 minutes ago, in place rather than by signing out. A device left with no way to
  confirm is offered an emailed code to set a password, or sent to an owner — see
  [Confirming it's you](/operate/users/#confirming-its-you).
- **Signing out everywhere:** `sarati-set-password` now signs the account out on every device, and
  `sarati-sign-out someone@example.com` does only that. See
  [Signing someone out from the server](/operate/users/#signing-someone-out-from-the-server).
- **Moving single sign-on off an account:** `sarati-link-sso --move` now signs the account it takes
  the subject off out wherever it signed in through single sign-on. See
  [Connecting accounts from the server](/operate/users/#connecting-accounts-from-the-server).
- **A browser keeps a second cookie,** `sarati_refresh`, sent only to `/api/auth/session` and never
  readable by the page. It renews the 10-minute token every request carries, and each renewal
  replaces it; an old one used again, past 30 seconds' grace, ends its session. A reverse proxy in front of Sarati
  passes it untouched.
- **The first start adds the `auth_sessions` table** and a column on the table of single sign-on
  attempts. Sessions are deleted a day after they end.
- **The AI composer no longer reads `OIDC_ISSUER`, `OIDC_CLIENT_ID` or `LOCAL_AUTH_ENABLED`.** It
  asks the service about each session instead, with `SECRET_KEY` alone, so a hand-rolled deployment
  can drop them from the agent.

#### Forgot password by emailed code, changing a password, and breached passwords refused

With email set up, **Forgot password?** emails a 6-digit code that sets a new password and signs the
account out everywhere else — see [Resetting a password](/operate/users/#resetting-a-password).
**Settings → Security → Password** changes the password, or adds a first one to an account that has none.

- **New routes:** `POST /api/auth/local/password-reset` (`202`, the same for every address),
  `…/password-reset/resend` and `…/password-reset/complete`, which signs in like a password
  sign-in; and `POST /api/account/password` (`204`), which takes a session, never an API key, and
  the current password whenever the account has one (`400` `current_password_required`). A new
  password over 200 characters is refused as `password_too_long`.
  `GET /api/auth/local/status` adds `password_reset`.
- **Breached passwords are refused** at sign-up, reset, change and by `sarati-set-password`, as
  `password_breached`. A password set before is checked at its next sign-in; a breached one answers
  `403` `password_breached` there, with a reset code emailed when email is set up — the one still
  working if there is one — or, once no more codes can be sent, `retry_after_s`. The list ships in
  the image (`data/breached-passwords.txt`), and the service won't start without it.
- **Ten wrong passwords for one address in an hour pause password sign-in there for an hour,**
  under every spelling of its domain, counted at sign-in, re-verification and a password change,
  answered the same as a wrong password, and an account with a password is emailed. Existing
  sessions, Google, GitHub and single sign-on keep working; a reset or `sarati-set-password` lifts
  the pause.
- **Code budgets count per network.** An address gets 3 codes an hour, 10 a day and 10 tries a day
  from one network, a right code counting too, and 10, 30 and 30 from all of them. A stranger on one
  or two networks spending an address's codes leaves its owner a reset; on three — three IPv6 /64s,
  say — they can spend its 30 tries, and on four its 10 codes of an hour, and until those run out no
  code reaches the address or is checked, its owner's included, for up to a day. Behind a proxy of
  your own, set
  [`TRUST_PROXY_HOPS`](/operate/configuration/#the-service-and-agent-images-without-saratis-proxy)
  or every visitor shares one network.
- **Error answers in the service's `{ detail }` shape are `Cache-Control: no-store`,** a rate
  limit's `429` and a missing session's `401` included.
- **`sarati-set-password` needs `SECRET_KEY`** in production to find an address's pause. In the
  images it reads the one the service uses, from its environment or the generated
  `/data/secrets.env`; run from a source checkout, pass it as the service has it.
- **The first start adds the `sign_in_failures` table**, a `password_checked_at` column on
  users and a `requester` column on emailed codes, a keyed hash of the network a code was asked
  from. A pause's row is deleted a day after it was last touched, and it holds a keyed hash of
  the address's mailbox, never the address.

#### An instance can open sign-up to anyone

Nothing changes until you set `OPEN_SIGNUP=true` — see [Open sign-up](/operate/users/#open-sign-up)
and its [settings](/operate/configuration/#open-sign-up). Then strangers make accounts with email and
password, Google or GitHub, and:

- **`GET /api/auth/local/status` adds `open_signup`,** the ways in open to strangers (empty while it
  is off), **`open_signup_narrowed`**, whether `SIGNUP_ALLOWED_DOMAINS` narrows them (never to which
  domains), **and `bot_check`**, `{ "site_key": … }` with Turnstile set up or `null`.
- **Sign-up, a reset request and a Google or GitHub start take `bot_token`,** the Turnstile token,
  once `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY` are set — with or without `OPEN_SIGNUP`, so
  an invite's sign-up passes the check too. Without one, a sign-up or reset answers `400`
  `bot_check_failed`, or `503` `bot_check_unavailable` while Cloudflare can't be reached; a Google
  or GitHub start has Cloudflare check its token at once, without waiting, and the sign-in answers
  the same only when it would make an account, so the service never waits on Cloudflare's answer
  for an account that exists.
  Production refuses Cloudflare's test keys, and anywhere a test key needs the other key to be one
  too.
- **New refusals while it is on:** `403` `email_domain_not_allowed` outside `SIGNUP_ALLOWED_DOMAINS`,
  `422` `email_not_allowed` for a throwaway domain, and `429` `invite_limit` past the day's invites,
  whose `limit` says whether the organization's budget (`organization`) or its invite chain's
  (`invite_chain`) is spent. Without mail, an invite no longer makes an email and password account,
  `403` `signup_closed`; invited people join with Google or GitHub. The service won't start without
  the disposable-domain list it ships with (`data/disposable-email-domains.txt`).
- **A sign-up's refused invite says whether the address can still make an account of its own:** when
  a password sign-up, or a Google or GitHub sign-in that would make an account, answers
  `signup_closed` or `invite_email_mismatch`, the answer carries `own_account`, `true` only where
  open sign-up would admit that address, at an allowed domain that isn't a throwaway one. Where no
  account is made — accepting an invite while signed in, or signing in with Google or GitHub to an
  account that already exists — and through single sign-on, which open sign-up never governs, an
  invite sent to another address answers `invite_email_mismatch` without it.
- **The "you already have an account" email names the account's spelling** of the mailbox when a
  sign-up used another one.
- **`OIDC_ALLOWED_DOMAINS` takes a domain written in Unicode,** like `bücher.example`, as the same
  domain as its ASCII form.
- **The first start adds a `canonical_email` function and an index on it, and `bot_token`,
  `bot_check_key` and `bot_verdict` columns on sign-in flows.** No account is changed or removed, and two accounts already sharing a
  mailbox both keep working.
- **Emailed codes count against the mailbox, on every instance:** every `+tag` and Gmail spelling of
  one address shares its hourly and daily budget, and the first start rekeys the codes already
  sent.

#### Clerk is removed

Sarati signs everyone in itself — email and password, Google, GitHub and single sign-on — and the
service, the AI composer and the sign-in screen no longer offer Clerk. See
[Upgrading from Clerk](/operate/users/#upgrading-from-clerk).

- **Everyone Clerk signed in is signed out.** The browser goes to the sign-in screen, and a Clerk
  token is refused with `401`, `token_rejected` at the service. A saved link to `/sso-callback`, the
  page Clerk came back to, opens the dashboard, or the sign-in screen when signed out.
- **`CLERK_ISSUER`, `CLERK_SECRET_KEY`, `CLERK_API_URL` and `CLERK_AUTHORIZED_PARTIES` are no longer
  read.** The service and the composer start with them set, and warn at boot, naming them, until you
  remove them from `.env`. A client built from source no longer reads
  `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`; the published images never set it.
- **Email and password turns on** where `CLERK_ISSUER` kept it off, with `LOCAL_AUTH_ENABLED` and the
  three `OIDC_*` values unset, and the boot log says so. Sign-up stays invite-only once the instance
  has an account, unless `OPEN_SIGNUP` is on. Set `LOCAL_AUTH_ENABLED=false` to keep it off; with no
  other way in configured, the boot log then warns that no one can sign in through the browser, and
  scheduled runs, triggers and API keys keep working.
- **An account Clerk made gets in by setting a password.** It has none and nothing else to sign in
  with, so the boot log counts these accounts and names the way for them: **Forgot password?** with
  email set up, otherwise `sarati-set-password`, or `sarati-link-sso` where single sign-on is
  configured. An account at a `…@users.clerk.local` address, which receives no mail, is counted apart
  and takes `sarati-set-password`, after which that address stays its sign-in address until its
  owner [changes it](#people-can-change-their-name-and-email) with email set up; where single
  sign-on is configured, it is counted with the rest and connected with `sarati-link-sso` like them.
- **Google or GitHub at such an account's address** answers "You already have an account" and makes
  no second account: the page's **Set a password** opens the emailed-code reset, or, without email,
  it asks an owner for `sarati-set-password`. A password sign-up at that address is emailed that the
  account exists, with the link to set its password.
- **An account Clerk made can delete itself:** deletion no longer refuses it, and `clerk_account` is
  gone from the reasons it can give.
- **The first start moves the AI composer's conversations to their accounts:** one kept under the
  user id Clerk issued, or under the subject the retired token sign-in stored, is kept under its
  account's id, so its owner finds it again once signed in. Where the account already had one for the
  same workflow, or for a new, unsaved one, the one changed last stays, though never an empty one over
  one with messages, and the other is deleted. A conversation no account names is left as it is.
- **Run from source,** `next dev` without a Clerk key made a `.clerk/` folder in `apps/client`,
  holding the secret key of a Clerk instance it created, and added a `.clerk/` line to
  `apps/client/.gitignore`: delete the folder and that line.

#### People can change their name and email

**Settings → Profile** edits the account's name, and moves it to another email once the person
enters a code sent to the new address — see [Name and email](/operate/users/#name-and-email). Without
email set up, the name can still be edited, and the email shows without **Change**.

- **New routes,** each for a session only — an API key is refused with `403` `session_required`:
  - `PATCH /api/account/profile` with `name` answers `200` with the name it saved, and `422`
    `name_required` for a blank one.
  - `POST /api/account/email` with `new_email` answers `202` with `challenge_id`, `resend_after`,
    `expires_in` and `resends_left`, the same for every address, whether or not another account
    holds it. It refuses `400` `email_invalid` for an address mail can't be sent to, `422`
    `email_unchanged` for the account's own address, `403` `reauth_required` when the last sign-in
    was more than 10 minutes ago, `409` `email_follows_provider` for an account with no password and
    single sign-on connected, `429` `too_many_codes` past the address's code limits, and, where
    sign-up is open, an address a sign-up there would be refused, with the same answer.
  - `POST /api/account/email/resend` with `challenge_id` sends a new code, as a sign-up's resend
    does.
  - `POST /api/account/email/verify` with `challenge_id` and `code` answers `200` with the new
    `email`, or `409` `email_taken` when another account holds it.

  Without email, the three email routes answer `404` `email_change_unavailable`.
- **`GET /api/auth/me` adds `email_verified`,** whether the account's address is confirmed.
  Confirming it's you and **Settings → Security** offer an emailed reset only when it is, since no
  reset code goes to any other address.
- **Deleting an account takes an address out only of the records made while it held it
  confirmed:** a record naming an address belongs to whoever held it confirmed when it was made —
  or, made while nobody did, to whoever confirms it next, or until then whoever held it last. So
  deleting an account that changed its address, was moved by single sign-on, or gave it up to
  `sarati-link-sso --move` leaves the records of whoever confirmed that address since, and deleting
  that later account leaves the earlier one's. Its last address counts if it was confirmed when the
  deletion began; an address it never confirmed is matched nowhere, so deleting an account made from
  another person's address changes no workspace's records of it. An invite belongs to the account
  that accepted it: deleting that account deletes it and takes the address out of its events,
  wherever they are, and deleting the account that held the address when it was sent leaves both. An
  expired invite sent to one of its addresses while it held it is deleted. v0.2.30 took every
  address out of every record up to the deletion, the last one confirmed or not and each one its
  single sign-on was linked at.
- **Deleting an account ends every emailed code still waiting at its last address,** if that was
  confirmed, unless another account asked for it, and deletes no code anywhere else — not at an
  address it moved away from, one it never confirmed, or one only its Google, GitHub or single
  sign-on account showed: a code it was waiting on there, such as one to move to a new address, is
  ended but kept for a day, so that address's code limits still count it, and nobody else's is
  touched.
- **A deletion begun before the upgrade** and not yet finished takes its last address, and each one
  its single sign-on was linked at, out of every record up to the deletion as v0.2.30 did, except
  those made after another account that holds that address confirmed, or left it since the upgrade,
  was made: no account holds an address before it exists. So an account that confirms the address
  after the deletion began keeps every record of it. An account already being deleted counts for
  none of this, so which of the two finishes first changes nothing: its own deletion takes the
  address out of its records, unless v0.2.30 marked or finished it after going back, as
  [Going back](#going-back) says. If one of the others has no recorded creation time, the address
  is taken out of none of those records, as any of them may be that account's.
- **Nothing recorded when an account left an address before the upgrade.** Deleting it takes such an
  address — known only where an invite it accepted was sent to it — out of that invite and its
  events, whenever they were sent, and out of the records made up to the deletion and before any
  other account that holds it confirmed, or left it since the upgrade, was made, an account already
  being deleted aside, and out of none if one of the others has no recorded creation time, as above
  — unless it has held that address since the upgrade: then, besides that invite and its events,
  only the records since whoever last left it here before that holding lose it, as for the account
  that holds an address now, below, so its own records from before the upgrade keep it once another
  account left the address here before then. When it left was never recorded, so this can take a
  record made after it left, while nobody held the address or while another account held it that
  also left it before the upgrade. Deleting the account that holds an address now — unless its
  deletion was begun or finished on v0.2.30 after going back, as [Going back](#going-back) says —
  takes it out of the records
  made since whoever last left it after the upgrade, which, for an address that changed hands before
  the upgrade, still includes the earlier holder's records, as v0.2.30 did. An account single
  sign-on moved to another address before the upgrade kept the old one only as the address its
  single sign-on was linked at, which a deletion no longer reads.
- **A `user.email_changed` event** records `{ "source": "change" }` for an email change, and still
  `{ "issuer": … }` when single sign-on moves the address. Neither names an address.

The first start adds one column, `users.email_held_at_mark`: whether the account's address was
confirmed when its deletion began, unset on every account until then and on a deletion begun before
the upgrade. It adds one table, `held_addresses`: a row each time an account stops holding a
confirmed address — by an email change, single sign-on moving it or `sarati-link-sso --move` — with
when, and a row holding none of the records for an account that gives its mailbox up at the start
to one holding it in another spelling, at the moment before that one took it, when that time is
known, if it was made before then or at a time unknown; each is deleted with its account when its
deletion finishes, which first marks as succeeded every other account's row of an address that
ended before one of the finishing account's own ends of it — one of its rows, or its deletion when
its mark found confirmed the address it still holds — so the holding that row records still ends
there. An email change's codes are kept with the others in `email_challenges`, and the addresses an
account moves away from also in `users.former_emails`, which v0.2.30 added, still written so that
v0.2.30, if you go back, takes them out when it finishes a deletion begun here.

#### Two-step verification with an authenticator app

Anyone can turn on two-step verification for their own account in **Settings → Security**: signing
in then asks for a code from an authenticator app, or a backup code, after the password, Google,
GitHub or single sign-on — see [Two-step verification](/operate/users/#two-step-verification).
Nothing changes for an account until its owner turns it on.

- **A sign-in of an account with two-step on answers a step, not a session.** A password sign-in, a
  reset's new password, and single sign-on, Google and GitHub answer `200` with
  `second_factor_required: true`, `second_factor_token`, `expires_in` and `expires_at`, and set no
  cookie. `POST /api/auth/session/second-factor` with `second_factor_token` and `totp` or
  `backup_code` answers the session. A wrong code is `400` `code_invalid` with `attempts_left`; a
  step past its 5 minutes or 5 codes, `400` `second_factor_expired`; the tenth wrong code in an hour,
  and every code for the hour after it, `429` `two_step_paused` with `retry_after_s`. A script that signs in with a password
  to such an account needs the code too — give it an [API key](/agents/api-keys/) instead.
- **Confirming it's you takes a code once two-step is on.** `POST /api/auth/session/reverify` takes
  exactly one of `password`, `totp` and `backup_code` (`400` `reverify_one_method` otherwise). With
  two-step on, a password, Google, GitHub or single sign-on answers `409`
  `reverify_with_second_factor`, and changing the password needs a recent confirmation too
  (`403` `reauth_required`).
- **New routes,** each for a session only — an API key is refused with `403` `session_required`:
  - `POST /api/account/two-step/totp`, within 10 minutes of signing in or confirming it's you,
    answers `200` with `otpauth_uri` and `secret`; `409` `two_step_already_on`, or `503`
    `two_step_unavailable` on a service without `FERNET_KEY`.
  - `POST /api/account/two-step/totp/confirm` with `code` turns it on within 30 minutes of the start:
    `200` with ten `backup_codes`, shown once, and every other session ends. A wrong code is `400`
    `code_invalid`, and a set-up past its 30 minutes `409` `two_step_off`.
  - `POST /api/account/two-step/backup-codes` with `totp` or `backup_code` answers `200` with new
    `backup_codes`, and the old ones stop working.
  - `DELETE /api/account/two-step` with `totp` or `backup_code` turns it off, `204`; with neither, it
    only discards a set-up not yet confirmed.

  An authenticator code the service's `FERNET_KEY` can't check, because the key changed since it was
  set up, answers `409` `authenticator_unreadable`; backup codes still work.
- **`GET /api/auth/me` adds `sign_in.two_step`,** `{ "on": …, "backup_codes_left": … }`.
- **An answer that shows a secret once is never kept for an `Idempotency-Key`.** Sent with one,
  starting and confirming two-step, new backup codes, confirming it's you and creating an API key
  keep, in place of their answer, only the refusal the same key then gets: `409`
  `answer_shown_once`. Creating an API key used to show the key again there, and the upgrade turns
  every such answer an earlier version kept into that refusal, so no key stays stored with it.
- **`sarati-reset-two-step someone@example.com`** turns it off from the server, signing the account
  out everywhere — see
  [Turning off someone's two-step from the server](/operate/users/#turning-off-someones-two-step-from-the-server).
- **Events:** `user.two_step_enabled`, `user.backup_codes_regenerated` and
  `user.two_step_disabled`, whose `via` is `user` or `operator`. None names an address, a key or a
  code.
- **The first start adds the `user_totp` and `user_backup_codes` tables, and `state`,
  `second_factor_hash`, `second_factor_attempts`, `pending_invite` and `pending_address` columns on
  `auth_sessions`.** Every session already signed in stays signed in. An authenticator's key is
  encrypted with `FERNET_KEY`, and a backup code is kept only as a hash. A set-up not confirmed
  within 30 minutes is deleted.

### v0.2.30

#### People can delete their own accounts

**Settings → Security → Delete account** deletes an account, and `sarati-delete-account` does it from the
server. See [Deleting an account](/operate/users/#deleting-an-account).

- **The first start adds three columns** — when an account was deleted, the addresses its single
  sign-on was linked at until its deletion finishes, and which account saved each version — and
  fills in the last for the versions saved so far, matching each version's author
  name to the one member of its workspace with that name. A version whose name matches no member, or
  more than one, is left unmatched, and keeps its author name when that person's account is deleted.
- **A run the reaper ends because it could not resume to take a decision no longer names who
  decided in its error.** It reads *Decided, but the run could not resume to take the decision — run
  it again*, and who decided still shows on the run, as *Resolved by …*. The first start rewrites
  the error of each run the reaper ended this way before, so it names no one either.
- **Going back to v0.2.29 needs no deletion in progress, and none in the last 12 hours.** v0.2.29
  doesn't finish a deletion, and accepts a deleted account's session for up to 12 hours after it
  was signed. Before going back, this has to answer 0 (on one container,
  `exec sarati psql -h 127.0.0.1` in place of `exec db psql`):

  ```bash
  cd sarati && docker compose exec -T db psql -U sarati sarati -c "SELECT count(*) FROM users WHERE deleted_at IS NOT NULL AND (deleted_at > now() - interval '12 hours' OR email <> 'deleted-' || id || '@deleted.invalid')"
  ```

  There, a deleted account's work in shared workspaces still shows as Deleted user, and it can't
  sign in. A version saved while you are on v0.2.29 records no account, so it keeps its author's
  name if that person deletes their account after you come back.

#### The composer keeps its working files in a folder of its own

The agent gives the composer a folder of its own under `~/.sarati/composer` of the user it runs as,
never that user's own `~/.claude`, and the composer no longer reads your user, project or local
Claude Code settings or `CLAUDE.md` files. A machine-wide Claude Code policy an administrator
installed still applies to it, as it does to every Claude Code process on that machine. In a
container nothing changes for you.

Run from source, the composer no longer writes into your Claude Code history. Its files from before
the upgrade stay in the `~/.claude/projects` folder named after the agent's directory, where
deleting an account doesn't reach them. A conversation started before the upgrade carries on, its
next answer starting from the canvas rather than its earlier working copy. Each checkout and
database gets a folder of its own. The next agent to start, from any checkout, removes a folder no
agent has used for 30 days; a conversation it held carries on from the canvas. Going back to v0.2.29,
the composer writes into `~/.claude` again, a conversation held under `~/.sarati/composer` carries
on from the canvas, and that folder stays until you remove it, or until an agent of v0.2.30 or later
from another checkout starts once it has gone 30 days unused.

#### The request logs keep no secret header, and accounts and invites are logged by id

The service's and the agent's request logs now print only a request's `Host`, `User-Agent`,
`Accept`, `Content-Type`, `Content-Length` and `X-Org-Id` headers, and its `Origin` and `Referer` as
an origin alone. Every other header is left out, so a webhook's secret header, an app's signature,
an API key header and `X-Forwarded-For` no longer reach the logs, and `Authorization` and `Cookie`
are no longer there as `[REDACTED]`. A response is printed with only its `Content-Type`,
`Content-Length`, `X-Request-ID` and `Retry-After` headers. The agent now prints every query value,
and a request addressed by anything but a path, as `[REDACTED]` too. `remoteAddress` is now the
visitor's address, the one `TRUST_PROXY_HOPS` counts back to, where it was the address of the proxy
in front, and `remotePort` is no longer printed.

A new account is logged by its id: `local account <id> created` and
`single sign-on account <id> created`, where the line named its email. An invite whose email could
not be sent is logged as `Invite <id> email failed`, where the line named its address. To find an
account's email (on one container, `exec sarati psql -h 127.0.0.1` in place of `exec db psql`;
running it by hand, `docker exec sarati psql -h 127.0.0.1 -U sarati sarati -c "…"`):

```bash
cd sarati && docker compose exec -T db psql -U sarati sarati -c "SELECT email FROM users WHERE id = '<id>'"
```

Lines written before go with the container they came from, unless Docker sends its logs somewhere
else, where they still hold those headers and addresses. See
[Reading the logs](/operate/troubleshooting/#reading-the-logs). Going back to v0.2.29 logs those
headers and addresses again, the agent's query values with them.

#### The sign-in screen can link your terms and privacy policy

Set `TERMS_URL`, `PRIVACY_POLICY_URL` or both in `.env`, and every sign-in screen links them under
its button. Nothing changes until you set one. See
[Terms and privacy policy](/operate/configuration/#terms-and-privacy-policy). A value that is not an
`https://` URL, or `http://` to this machine, stops the service at boot. Going back to v0.2.29 ignores
both.

### v0.2.29

#### Run history older than 14 days is deleted

A finished run is now deleted `RUN_HISTORY_MAX_AGE_HOURS` after it finishes — 336 hours, 14 days,
unless you set it — with its steps, the files they stored and its durable record in DBOS. See
[How long runs are kept](/run/runs/#how-long-runs-are-kept).

- **The first start after upgrading starts deleting the runs that finished more than 14 days ago,**
  with their DBOS records, then again every 15 minutes (only at each start with
  `PGBOSS_ENABLED=false`). A long history goes in the background, 100 runs at a time, and a stop
  leaves no run half deleted. A pass stops after 10 minutes, so a long history can take more than one:
  the next 15-minute tick, or the next start with `PGBOSS_ENABLED=false`. A run still running or
  waiting is never deleted, nor is one whose called workflow's run is. Each person's latest completed
  run of a workflow and the runs an open review's last test shows keep their history, and lose only
  their DBOS record. Review verdicts, which the merge gate reads, are kept.
- **Deleted runs can't be brought back.** To keep everything, set `RUN_HISTORY_MAX_AGE_HOURS=0` in
  `.env` before you upgrade. Running it by hand, pass `-e RUN_HISTORY_MAX_AGE_HOURS=0` on the new
  `docker run`, and on every later one. To see first at most how many would go (on one container,
  `exec sarati psql -h 127.0.0.1` in place of `exec db psql`; running it by hand,
  `docker exec sarati psql -h 127.0.0.1 -U sarati sarati -c "…"`):

  ```bash
  cd sarati && docker compose exec -T db psql -U sarati sarati -c "SELECT count(*) FILTER (WHERE finished_at < now() - interval '14 days') AS older_than_14_days, count(*) FILTER (WHERE finished_at IS NULL) AS ended_without_finish_time FROM runtime_runs WHERE parent_run_id IS NULL AND status IN ('completed', 'error', 'cancelled')"
  ```

  The runs kept above are counted too, so fewer may go. A run counted under
  `ended_without_finish_time` is never deleted.
- **The disk stops growing but rarely shrinks much:** Postgres reuses most of the space. See
  [Disk still full after old runs were deleted](/operate/troubleshooting/#disk-still-full-after-old-runs-were-deleted).
- **The first start builds two indexes on the runs table before the service answers;**
  `db:migrate` runs it, and it takes longer the more runs there are. Where a new container starts
  while the old one still runs, the old one's runs wait for it to finish.
- **A provider sending again an event whose run was deleted** runs it again, unless something else
  remembers the event: Composio's deliveries are remembered for 7 days.
- **Going back to v0.2.28** keeps the two indexes, which it ignores. Deleted runs stay deleted, and
  run history grows again until you come back.

#### A step returning more than 4 MB fails

A step may now return at most 4 MB of data, measured as the JSON it is stored as
(`STEP_OUTPUT_MAX_BYTES`). A step returning more fails with *Step returned too much data: …*, which an
error output or *Continue* catches. If a workflow passes more than that through one step, raise
`STEP_OUTPUT_MAX_BYTES`, or set it to `0` for no limit. A run in flight across the upgrade replays
what its steps already returned; the limit applies to steps that run after.

- **Before you upgrade, list the steps that have returned more,** while the runs older than 14 days
  are still there. It only reads, and names each workflow, the step's node id, the largest output it
  recorded and in how many runs (on one container, `exec sarati psql -h 127.0.0.1`
  in place of `exec db psql`; running it by hand,
  `docker exec sarati psql -h 127.0.0.1 -U sarati sarati -c "…"`):

  ```bash
  cd sarati && docker compose exec -T db psql -U sarati sarati -c "SELECT w.name AS workflow, s.node_id AS step, max((s.output->>'size_chars')::numeric) AS largest_chars, count(DISTINCT s.run_id) AS runs FROM runtime_run_steps s JOIN runtime_runs r ON r.id = s.run_id LEFT JOIN workflows w ON w.id = r.workflow_id WHERE s.output->>'truncated' = 'true' AND CASE WHEN json_typeof(s.output->'size_chars') = 'number' THEN (s.output->>'size_chars')::numeric > 4194304 END GROUP BY 1, 2 ORDER BY 3 DESC"
  ```

  It counts characters, which is how run history records a large output's size, and the limit counts
  bytes: text in a non-Latin script can take up to three times as many bytes as characters, so a step
  returning such text can pass 4 MB from about 1.4 million characters.
- **Going back to v0.2.28**, a step refused for its size stays refused, and no step is refused for its
  size there.

#### A key that may save can create a workflow over the API

`POST /api/deploy` now also takes a key with `workflow:write`, where it used to need
`workflow:deploy`: the workflow such a key creates is saved as a draft, and goes live when someone who
may publish publishes it. Sending `live: false` saves the new workflow as a draft whoever creates it;
left out, it goes live for a creator who may publish, as before. And
`GET /api/workflows/<id>/environments/<environment id>/readiness` answers what Publish there would
refuse, changing nothing; a key needs `connection:read` for it as well as `workflow:read`. See
[API keys](/agents/api-keys/#scopes), [the one exception](/version-control/save-version-publish/#the-one-exception)
and [connections belong to the environment](/run/environments/#connections-belong-to-the-environment).

Going back to v0.2.28 refuses a key with only `workflow:write` there again and has no readiness route.
It ignores `live`, so a workflow created there goes live for a creator who may publish. A workflow
saved as a draft stays a draft.

#### A Code step runs on a thread of its own, within a real 128 MB

A Code step runs in a sandbox on a thread of its own, so a snippet that loops never stalls the API,
webhooks or health checks: the rest of the service keeps answering while it runs, and its 5 seconds
end it as before, with `Code node timed out after 5000ms`.

- **The 128 MB limit holds, and it includes the run data the step is given.** A snippet that grows
  past it ends with `Code node threw: out of memory`, and its memory goes back once the step ends.
  A step handed about 20 to 30 MB of records can now run out of memory where it used to run, slowly,
  while the service froze. Have earlier steps return less data, or only the fields the snippet uses.
- **Run data over 32 MB is refused** before the snippet starts, with
  `Code node input is too large — <n>KB exceeds the 32768KB a Code step can take in. Have earlier steps return less data.`
- **A snippet's error text is kept to its first 2,000 characters**, followed by `…`.
- **Two Code steps run at once.** Others wait their turn, first come first served, and each one's
  5 seconds start when it starts, never while it waits. Waiting still counts toward a run's time in
  flight, one of its [run limits](/operate/configuration/#run-limits). On one CPU, the two share the
  core.
- **`for (;;) await 0` now ends as a timeout**, `Code node timed out after 5000ms`.

This change needs no migration: runs in flight resume, and a Code step they already ran is not run
again. Going back to v0.2.28 restores the old behaviour.

### v0.2.28

#### A signing secret that names no environment guards production

A webhook signing secret set through the API without `environment`, on a workflow in a workspace, was
kept for no environment. A delivery is checked against its own environment's secret, so that one was
never read: where production had no secret of its own, a trigger with **Verify signatures** on took
unsigned deliveries there, though setting the secret answered that it was set and reading it back said
it was there. The editor always names production, so only a secret set through the API or a script
was affected.

Now setting, reading or clearing a secret without `environment` acts on production's. Upgrading gives
production each secret kept for no environment, so wherever the trigger's live production version has
**Verify signatures** on, a delivery there without a valid signature is refused `401`. Where
production already had a secret of its own for that trigger, deliveries are checked against it as
before, and the other goes. Each is logged:

```
049 gave the signing secret of trigger <node> in workflow <id>, which named no environment, to its production environment <id>: …
049 deleted the signing secret of trigger <node> in workflow <id> that named no environment: …
```

Find them after upgrading with `cd sarati && docker compose logs sarati | grep '049 '`; on five
containers it is `docker compose logs service`; running it by hand, `docker logs sarati`.

Going back to v0.2.27 keeps each one production's, and checked there. But there a secret set, read or
cleared without `environment` is again kept for no environment, so name `production` to reach it;
and coming back, the upgrade deletes one set that way for a trigger production has a secret for.

#### A workflow in no workspace moves into its owner's personal workspace

On v0.2.26 or earlier, an account with no personal workspace made its workflows in no workspace, and
so did an owner a member had removed from their own personal workspace. v0.2.27 gave each such
account a personal workspace, or added the owner back to theirs, and every session of theirs acts
there, so those workflows left their dashboard: **Run**, starting one through the API and **Test
this branch** answered `404`, and their API keys could not reach them. Each still opened by its
link, and only its webhook and chat triggers ran it.

The upgrade moves each one into its owner's personal workspace. A workflow with no owner stays in
none, where nobody reaches it. Each change is a warning in the upgrade log:

```
050 moved workflow <name> (<id>) of <email> into their personal workspace <id>, with its <n> unfinished run(s): …
050 linked workflow <name> (<id>) to environment <name> of workspace <id>: … (assigned: <apps, or none>), …
050 dropped the <name> pointer of workflow <name> (<id>) at version <id> (v<n> on <branch>): …
050 gave the signing secret of trigger <node> in workflow <name> (<id>), which named no environment, to each environment of workspace <id> without its own (<names>): …
050 moved workflow <name> (<id>) out of reach of workspace <name> (<id>), whose runs called it <n> time(s): …
```

Find them after upgrading with `cd sarati && docker compose logs sarati | grep '050 '`; on five
containers it is `docker compose logs service`; running it by hand, `docker logs sarati`. A second
boot changes nothing and logs none of these.

What changes for a moved workflow:

- **It is back on its owner's dashboard**, and **Run**, an asynchronous start and **Test this
  branch** work. The owner's API keys, which act in their personal workspace, reach it and its
  runs, and a version of it published to production as a tool joins the workspace's MCP tools —
  where one named like a tool already there leaves both out, so rename one.
- **Each environment it was promoted to by name is the workspace's environment of that name**, in
  any letter case (`050 linked …`). A name the workspace has no environment for — a `staging`
  deleted there, a name only ever promoted to, or `default` — is dropped (`050 dropped …`): its
  webhook and chat URLs under that name answer `404` from now on. To serve the version the line
  names, promote it to an environment the workspace has and use that environment's URL —
  production and uat take only a version on main — or create an environment of that name and
  promote it there. `default` is reserved, so for it create one under another name.
- **Its schedule triggers start, and so do its polls that sign in to nothing.** In no workspace
  they never ran. They start as the service starts after the upgrade, with pg-boss on or off.
  **Each other poll or app trigger starts once the account assigned to its app in that environment
  serves it**: active, one-click for a Composio trigger, its own credentials for an SDK one.
  Until then it is held back, saying why, and starts once you assign one that does under
  **Integrations → Environments**.
- **A run its triggers start takes the environment's accounts**: each app step runs as the account
  assigned to that environment for its app, not as the owner's own, and one whose app has none
  assigned answers `428` until you assign one under **Integrations → Environments**. Each
  `050 linked …` line lists the apps assigned there. **Run** and **Test this branch** on Default
  still use the owner's accounts.
- **A workflow it calls runs at the version promoted to the environment it was fired in.** Fired
  under `qa`, it calls the version each called workflow has in `qa`, and a called workflow promoted
  only to production fails the call with `has no live version in the "qa" environment — promote it
  there first`. In no workspace it always called production's. An AI Agent's workflow tools follow
  the same rule.
- **Its signing secret guards each environment of the workspace** (`050 gave the signing secret …`):
  wherever the trigger has **Verify signatures** on, a delivery there without a valid signature is
  refused `401`. The editor sets production's; set another environment's through the API with
  `environment`.
- **Its unfinished runs count against the workspace's run limits**, from the first boot.
- **A run in another workspace can no longer call it.** A workflow calls only workflows in its own
  workspace, and one in no workspace could be called by its owner's runs from anywhere. Each
  workspace whose runs called it is a `050 moved workflow … out of reach of workspace …` line, and a
  call from there now fails with `Sub-workflow "<id>" not found or not accessible.` A workspace whose
  workflows call it but never did is not in the log. Recreate the workflow in the workspace that
  calls it.

Going back to v0.2.27 keeps every moved workflow in the personal workspace: on the dashboard,
runnable, and its signing secret checked under each environment. But a run started in no workspace
before this upgrade, on v0.2.27 or earlier, that calls another workflow only after you go back fails
that call there with `Sub-workflow "<id>" not found or not accessible.`: let such runs finish, here
or before upgrading, before going back. Coming back moves nothing again.

#### A Code step in another language, or a trigger nothing can fire, is refused

A **Code** step runs JavaScript or TypeScript, named `js` or `ts`. A workflow that gave one any other
`language` — `python`, `javascript` or `typescript` spelled out, `JS`, or an empty string — was
saved, and its snippet then ran as JavaScript. A
workflow whose trigger had a type no trigger list offers, such as `orchestr:webhok`, `form_trigger`
or a misspelled app trigger like `gmail.new_emial`, was saved too, and that trigger never fired. So
was a document with no `edges` array, which no run could start. The editor offers none of these,
so only a workflow written through the API, MCP or the composer, or merged with a value typed into
the conflict resolver, could hold one.

Now creating, deploying or saving such a workflow is refused `422`, and so is a merge whose result
holds one — **Merge**, **Update** from another branch, or merging a review. Nothing is written,
and `orchestr_open_review` reads such a merge as `mergeable: false`:

- `unsupported_code_language`: `Code node "calc" has "language": "python", which the sandbox
  does not run — set it to "js" or "ts", or remove it for "js"`. A Code step with no
  `language`, or with `"language": null`, is still JavaScript.
- `unknown_trigger_type`: `Node "start" is this workflow's trigger, but "orchestr:webhok" is not a
  known trigger type — pick one from the trigger picker, or search the catalog for kind "trigger"
  and copy its exact "type"; the built-in ones are orchestr:trigger, orchestr:webhook,
  orchestr:schedule, orchestr:chat, orchestr:tool_trigger. As it is, the trigger never fires.`
- `invalid_workflow_structure`: `A workflow document needs a "nodes" array and an "edges" array —
  an empty "edges" when nothing is connected.`

A merge now faces every check a save does, not only these, so a merge of branches saved on v0.2.27
or earlier can be refused `422` for any reason a save gives, such as a step whose action is no
longer in the catalog, and writes nothing. Open the branch whose head holds the problem, fix it
there and save, then merge again.

A trigger's type is checked against the list the trigger picker offers in the workflow's workspace,
Composio's app triggers included, and the composer gives the same answer when it changes a trigger.
`orchestr_validate` and `orchestr_edit_workflow` given a `workflow_id` you can read check in that
workflow's workspace, as its save does. On an instance that provides its own Composio account that
list leaves out the hand-polled `gmail.gmail_new_email_received`, so a workflow saved with it is
refused there too, in the words its trigger already used: `Use "New Gmail Message Received Trigger"
(gmail.gmail_new_gmail_message) instead: this instance doesn't run "New Email"
(gmail.gmail_new_email_received), …`.

An app trigger is named `<app>.<trigger>`: the app a lowercase slug (a letter, then letters, digits,
`_` or `-`) other than `orchestr`, which names only the built-in triggers (`orchestr:webhook`), and
the trigger after the dot lowercase and not empty. A type of any other shape, such as
`Acme.new_deal`, `gmail.New_Mail`, `gmail.` or `orchestr.webhook`, is refused whatever Composio
lists, and the trigger picker no longer offers a Composio trigger whose type has another shape. A
version saved earlier with a capital after the dot is still subscribed as it was. A listing once
read is used while it refreshes, so a save waits on Composio only until a workspace's listing has
been read once since the service started, and while a listing has not answered within 5 seconds,
saves after the one that waited don't wait on it. A merge asks
for it only when the trigger of either branch, or of the merged workflow, is an app trigger only
Composio fires, or when you typed an app's type to resolve a conflict. When Composio can't be asked
— the workspace has no Composio key, its listing fails with none kept from earlier, or it does not
answer within 5 seconds — an `<app>.<trigger>` type is saved or merged as written, never refused for
that, and flagged `trigger_type_unverified`, saying which: on the save's, the merge's and
`orchestr_validate`'s answer (`warnings`, also on `orchestr_commit` and `orchestr_create_workflow`),
on `orchestr_edit_workflow`'s line for a change to it, and in the editor as **Saved, with a
warning**, **Merged, with a warning** or **Updated, with a warning**. A merge whose branch moves
while it runs, to a trigger not yet checked, checks that one; should it move so twice, the merge
answers `409` `merge_moved`: merge again.

- With no key: `Node "start" is this workflow's trigger, "gmail.new_emial", an app trigger only
  Composio can fire, and this workspace has no Composio key: its list of app triggers can't be
  checked, so nothing refuses it; it can't fire until the workspace has a Composio key, and then
  only if Composio lists it.`
- With a listing that failed or ran late: `…, and Composio's list of app triggers could not be
  read just now — the listing failed or did not answer in time — so nothing refuses it; if
  Composio lists no such trigger, it never fires.`

**Run** in the editor, `POST /api/runs/from-ir`, and `POST /api/runs/async` and
`orchestr_test_workflow` with a `workflow_ir`, now refuse such a workflow `400` `compile_failed`
before any step runs, naming the language, the type or the missing array, and **Test this agent**
answers `400` for a draft holding such a Code step anywhere in it. A run of a saved version is not
refused for its trigger's type. A version saved earlier with such a Code step no longer runs its
snippet as JavaScript: each run of it is refused before any step runs, and **Test step** on it
answers `400`. The editor shows that step's language as, for example, `python (not supported)`: pick
JavaScript or TypeScript and save.

That holds for a version promoted to an environment too, even one that ran as it should because its
snippet was JavaScript under `"language": "javascript"`: a webhook or chat delivery to it is
answered `422`, saying it can't run, and a run its schedule, poll or app trigger starts is refused,
so their events are lost unless the sender tries again. Before upgrading, list such steps in every
promoted version with:

```sql
SELECT w.name, p.environment, p.version_id, n->>'id' AS step, n->'parameters'->>'language' AS language
FROM workflow_env_pointers p
JOIN workflows w ON w.id = p.workflow_id
JOIN workflow_versions v ON v.id = p.version_id
CROSS JOIN LATERAL json_array_elements(CASE WHEN json_typeof(COALESCE(v.workflow_ir, v.workflow_json)->'nodes') = 'array'
  THEN COALESCE(v.workflow_ir, v.workflow_json)->'nodes' ELSE '[]' END) n
WHERE n->>'node_type' = 'orchestr:code'
  AND json_typeof(n->'parameters'->'language') IS DISTINCT FROM 'null'
  AND n->'parameters'->>'language' NOT IN ('js', 'ts');
```

Set each to `js` or `ts`, save, and promote it again. A plan sent to `POST /api/runs` is held to the same rule: a Code
step naming another language, which was transpiled as TypeScript, is refused `400` `compile_failed`,
and one naming none runs as JavaScript.

Going back to v0.2.27 saves and merges such workflows again, and runs a Code step in another
language as JavaScript again.

### v0.2.27

**Re-run the installer, on one container too.** Both stack files changed, and only the installer
refreshes them, so `docker compose pull` alone is not enough this time.

- **Five containers:** with the new `docker/Caddyfile`, the proxy logs each request as its time,
  status and visitor's address alone — never the address asked for, its headers or where it was
  redirected, which can carry an invite link, a webhook address or a sign-in callback's code. The
  installer restarts the proxy to load it, and says
  `Restarted the proxy, so it runs the docker/Caddyfile just fetched.` It now marks the proxy with
  that file's checksum, which only it sets, so the first `docker compose up -d` you run yourself
  after it restarts the proxy once. One container gets the same proxy log from the new image. Lines
  the proxy wrote before go with the container it replaces, unless Docker sends its logs somewhere
  else, where they still hold those addresses.
- **One container:** the stack file now gives the container 30 seconds to stop
  (`stop_grace_period: 30s`) instead of Docker's 10. Inside it the service has up to 15 seconds, then
  the bundled database 10 more. With the old file, a stop while DBOS waits on a durable run kills
  the container before the database has shut down, and the database then recovers from its log at
  the next start. Running it by hand, stop it with `docker stop -t 30 sarati` before
  `docker rm sarati`.
- **The installer saves the install's name in its `.env`.** Its first run adds
  `COMPOSE_PROJECT_NAME=sarati`, or the name a second install was given, and says
  `Saved COMPOSE_PROJECT_NAME=sarati into .env, so docker compose here acts on this install alone.`
  A second install made with the old instructions shared the first one's name, so `docker compose`
  in its directory acted on the first install. Run the installer for the first install's directory
  first, then for each of the others — see
  [After the old second-instance instructions](/operate/troubleshooting/#after-the-old-second-instance-instructions).
- **The installer stops before downloading anything, and says what to run, rather than take over or
  break an install.** Besides checking Docker, earlier versions refused only a port in use, a
  five-container database whose `.env` was gone, and an unknown `SARATI_STACK`. It now also stops
  when an install of the same name runs from another directory, keeps its data with nothing running,
  or was started from a directory since moved or deleted; when the directory could hold more than
  one install, or its `.env` names none and could belong to another; when the install's
  `COMPOSE_PROJECT_NAME`, given on the command line or in `.env`, is not a valid name, or one given
  on the command line differs from the one in `.env` or the one started there; when `.env` records a
  shape other than the one the install's data is kept in, or `SARATI_STACK` asks for a shape other
  than the install's, which it used to switch to; when a five-container `.env` lacks `SECRET_KEY`,
  `FERNET_KEY` or `POSTGRES_PASSWORD` while its database exists; when it cannot read `.env`, or must
  write to a read-only one, to save the name in one that has none or add a key a five-container one
  lacks, naming the line to add or the `chmod` to run; and on a `SARATI_PORT` that is not a port
  from 1 to 65535, optionally after an IP address, or that the command line gives other than `.env`
  does. To change the port, change it in `.env`, with `SARATI_URL` to match. See
  [The installer refuses to take over another install](/operate/troubleshooting/#the-installer-refuses-to-take-over-another-install).
- **The installer takes the port from `.env`.** Earlier versions checked, and waited on, port 8080
  unless `SARATI_PORT` was given. It looks for something already on the port at the address it
  binds, from Linux's socket table where it can read it, else with `nc`, and names another install
  started from the same directory that holds it.
- **A five-container `.env` you wrote yourself gets the keys it lacks** when there is no database
  yet, and the installer says
  `Keeping the existing .env, and adding the keys a five-container install needs…`. A `.env` that
  names no shape is taken for five containers only when it holds `POSTGRES_PASSWORD`; otherwise the
  install keeps the shape of its data, and a new one is one container unless `SARATI_STACK` says
  otherwise. Earlier versions took any `.env` for five containers.
- **A failed download leaves the file it was fetching as it was,** where it could leave it cut short.

**The service's own log carries no credential either.** Its request log now prints every query
value, and the secret part of an invite, webhook, catch or chat address, as `[REDACTED]`, and a
referring page as its origin alone; a request line no longer has `query` or `params` fields. A new
invite no longer logs its link and the invitee's address, only
`No mail provider is configured, so the <role> invite to "<org>" was not emailed; its link is in the organization's settings`.
Sarati sends no invite email, so copy the link under **Settings → Organization → Members**. The error of a
failed delete of an app trigger's webhook, which the log prints, now has the account's credential
taken out, as every other call to an app already did. See [Reading the logs](/operate/troubleshooting/#reading-the-logs).
Lines the service wrote before go with the container it replaces, unless Docker sends its logs
somewhere else, where they still hold those links and addresses.

#### Runs have limits

Every run now runs within limits on its steps, loop rounds and time in flight, and every workspace
within limits on runs at once — see [Run limits](/operate/configuration/#run-limits). The defaults
leave a normal install alone, unless a workspace already holds about as many runs as they allow. A
run past one ends reading *Run limit reached:*; a run its workspace has no room for is refused `429`
with `Retry-After` and recorded nowhere, and a webhook, schedule or polling trigger delivers it again
as it would after any refusal. The upgrade adds three columns and an index to the runs table, and
an index to its steps; `db:migrate` runs it.

- **Runs in flight across the upgrade** keep running without limits of their own, since they started
  before there were any, but they count toward their workspace's limits on runs at once. Before
  upgrading, see how many each workspace holds (on one container, `exec sarati psql -h 127.0.0.1`
  in place of `exec db psql`):

  ```bash
  cd sarati && docker compose exec -T db psql -U sarati sarati -c "SELECT org_id, CASE WHEN org_id IS NULL THEN user_id END AS user_id, count(*) AS unfinished FROM runtime_runs WHERE parent_run_id IS NULL AND status IN ('running', 'waiting') GROUP BY 1, 2 ORDER BY unfinished DESC LIMIT 5"
  ```

  A run with no workspace counts toward its user's runs, so those rows name the user. One holding
  fewer than `1000` can't be refused. One holding `1000` or more has its new runs refused while
  `1000` of them are busy, and one holding `10000` has them all refused. If one is that high, set
  `WORKSPACE_MAX_RUNNING_RUNS` or `WORKSPACE_MAX_UNFINISHED_RUNS` higher, or to `0`, before you
  upgrade, or its new runs are refused until enough of those finish.
- **A run the reaper finds past `RUN_MAX_DURATION_SECONDS` that is still running here** is no longer
  marked crashed while it goes on; it is left to finish, or stopped once past `RUN_MAX_ACTIVE_SECONDS`.
- **Cancelling a durable run** now cancels a workflow it is calling too, which before finished first.
- **A dry run, a run that ran while DBOS was off, a run whose start was not yet saved to DBOS, or any
  run when the service starts again with DBOS off,** that was running or waiting when the service
  stopped, is now ended in `error` as the service starts again, reading
  *The service restarted while this run was going, and nothing can resume it…*. Earlier versions
  left it until `RUN_MAX_DURATION_SECONDS`, or its wait's window, passed. A decision already on its
  way to it is still recorded, with who made it. With DBOS off, that includes every run waiting on
  an approval when you upgrade. With DBOS on, starting the service once with `DBOS_ENABLED=false`
  ends every unfinished run, and turning DBOS back on doesn't bring them back.
- **A run its workspace has no room for frees its `Idempotency-Key`,** so a retry with the same key
  runs. A retry with the key of any other refused request still gets that refusal back. A schedule
  or polling trigger refused this way records why on its trigger, which the workflow overview shows
  as *Trigger error:*. In the editor, such a run reads **Not started**, not **Failed**.
- **`RUN_MAX_DURATION_SECONDS=0`** no longer turns the reaper off: it still runs every five minutes,
  to stop runs past `RUN_MAX_ACTIVE_SECONDS`.
- **Going back to v0.2.26** keeps every run: a run this version started carries on there without
  limits, and coming back picks its limits and step count up again. A run a limit ended stays ended.

#### A webhook is answered once its run has started

A webhook, an app trigger's own webhook and a Composio delivery are now answered only once each run
they start is recorded and saved to DBOS. Earlier versions answered first and started the run after,
so a stop or a restart in between lost the event: the sender had its answer and sent nothing again.
The upgrade adds a column to the table of Composio deliveries; `db:migrate` runs it. See
[Incoming webhook](/build/triggers/#incoming-webhook).

What a sender or caller sees change:

- **A delivery whose run can't be started answers `500`**, where it answered `202`. It is not taken
  as a duplicate, so sending it again runs it, and a run it had already started does not run twice.
- **A webhook whose live version can't run answers `422`** with `Workflow can't run: …`, and nothing
  runs. It used to answer `202`, and only the service log said why.
- **A run recorded but not started ends in `error`,** reading
  `Workflow can't run: it could not be started: …`.
- **A schedule, or an app trigger that checks a feed, moves past what it found only once each run is
  started.** A check that fails part-way, or that a stop cuts short, is made again at the next poll,
  and a run it had already started does not run twice. See
  [Schedules and polled app triggers](/build/triggers/#schedules-and-polled-app-triggers).

#### A stop holds the work under way to one 8-second deadline

A stop, a restart or an upgrade now gives the work under way one deadline of 8 seconds, after which
the service drops the connections still open. Earlier versions could be held by one open request,
such as a chat's event stream, until Docker killed the container. While it stops:

- **Every response asks its client to close the connection,** and the service keeps answering until
  its scheduled jobs have stopped, then closes HTTP. No new scheduled job is taken, but a webhook or
  run request that reaches the service before HTTP closes is still answered, and its run started.
- **An MCP call answers `503`** with `Retry-After: 10` and a JSON-RPC error saying the service is
  stopping.
- **A call that waits a bounded time for its run answers at once with the run's id,** and the run
  carries on.
- **A chat's live event stream ends.**
- **A scheduled job stops at a safe point.** A job just handed out goes back to its queue without
  spending a retry, and one still running at the deadline is failed for pg-boss to retry.
- **A run going on in the service's own process** (a dry run, or any run with `DBOS_ENABLED=false`)
  gets until the deadline to finish or park, and none is cancelled. A durable run carries on after
  the restart, as before. DBOS still waits for one that is running or parked, so such a stop lasts
  until the service is killed: on five containers Docker kills its container at 10 seconds; on one,
  supervisord kills the service at 15, then stops the database.
- **A branch test that a stop keeps from starting either run keeps no result,** like a cancelled one.
  See [Reviews](/version-control/reviews/).
- **On the next start, scheduled jobs begin only once DBOS has launched.**

On one container, the new image signals the proxy, the composer, the client and the service at
once, so an open request no longer holds the service's stop back. The proxy gives the answers still
on their way 9 seconds, past the service's 8-second deadline, so what the service answers in that
time gets through. The bundled database stops after them.

#### Triggers are judged by their account as the service starts

There is nothing to change on upgrade. Each time the service starts it reconciles every workflow
with an app trigger that listens as its environment's account, without waiting for the
fifteen-minute sweep: a trigger whose account stopped being active while the service was down is
held, one held whose account is active again listens again, and one held back for an account that
is now active is set up with it. Earlier versions, as they started, reconciled only a trigger whose
last change hadn't finished, or a webhook registered at an old address. Upgrading from v0.2.25 or
earlier, a trigger the [v0.2.26 note](#v0226-the-service-opens-no-port-but-its-own) says stops
listening at the first sweep does so as the service starts.

The workflow overview's trigger card now puts *Trigger error:* before a trigger's own failure, such
as a check of its feed that failed or a run its workspace had no room for, where it read
*Last run failed:*.

#### `DBOS_APP_VERSION` stays as it is

The images set `DBOS_APP_VERSION` to `orchestr-1`. Leave it that way: DBOS resumes only the runs
recorded under the value it starts with, so a new value strands every run in flight, and no upgrade
needs one. Running outside the images in production, the service refuses to start without it, and
its error now says so. The boot count of runs v0.2.24 or earlier started, and
`sarati-legacy-report`, now list only the runs recorded under this install's `DBOS_APP_VERSION` and
`DBOS_EXECUTOR_ID`, which are the runs DBOS resumes. Earlier versions also counted the runs recorded
under another value, which DBOS leaves where they are. Their wording changed too, so a search or an
alert on the old lines needs the new ones: the boot log reads
`Runs v0.2.24 or earlier started, in flight at boot: …`, or
`Couldn't judge the runs v0.2.24 or earlier started, in flight at boot: …`, and the report starts
`Runs v0.2.24 or earlier started, in flight as of now; …`. Each said `an earlier version` where they
now say `v0.2.24 or earlier`.

#### Sign in through your own identity provider, and invites for one address

People can now sign in through your own OpenID Connect provider — see
[Single sign-on](/operate/configuration/#single-sign-on).

What changes for every instance:

- **An invite admits only the account at the address it was sent to.** Earlier versions let any
  signed-in account holding the link join. Another account is now refused with `403` and the code
  `invite_email_mismatch`, and the invite stays pending; a pending invite still works for its own
  address. Someone whose account has another email needs an invite to that one —
  [Users](/operate/users/#invite-someone).
- **One account holds each email, in any letter case.** Earlier versions kept two accounts apart
  when their emails differed only in letter case, as Clerk or an identity-provider token could make
  them. The upgrade leaves the address to the one already in lower case, or else the older, and the
  upgrade log names the other on a line ending `an invite to it goes to the other`; that account
  keeps everything else. Password sign-in finds an account by its email in any letter case.

What changes for an instance that had `OIDC_*` set:

- **An identity provider's token is no longer an API credential.** Earlier versions accepted one
  sent as `Authorization: Bearer`, made an account for any subject it named, and needed only
  `OIDC_ISSUER`. It is now refused with `401` and the code `token_rejected`. Scripts and integrations
  that sent one switch to [API keys](/agents/api-keys/).
- **`OIDC_JWKS_URL` and `OIDC_AUDIENCE` are no longer read:** the boot log warns about each until
  you remove it. `OIDC_ISSUER` on its own does nothing, and the boot log says so until you add
  `OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET`.
- **Accounts that path made are not connected for you.** Connect them before their owners sign in:
  `sarati-link-sso --list` names each one with the subject the old path stored, and
  `sarati-link-sso --all` connects every one to it
  ([Connecting accounts from the server](/operate/users/#connecting-accounts-from-the-server)). The
  boot log counts the accounts still waiting. Otherwise a first sign-in is refused as "You already
  have an account", or, for an account the old path gave an `@oidc.local` address, makes a second,
  empty account — which `sarati-link-sso <email> --move` sets right.

What changes once you set the three `OIDC_*` values:

- **Email and password turns off,** and password sessions already issued stop working at the
  restart. Set `LOCAL_AUTH_ENABLED=true` to keep passwords while people
  [move over](/operate/users/#single-sign-on).
- **The redirect URI is fixed:** `<SARATI_URL>/auth/oidc/callback`, registered at your provider.
- **Clerk and your own provider cannot both be set:** `CLERK_ISSUER` with `OIDC_CLIENT_ID` stops
  the service at boot. Moving from Clerk means connecting each account to its subject at the new
  provider — [Switching from Clerk](/operate/users/#switching-from-clerk).

#### Signing in goes back only to a page of this app

After signing in, by password, single sign-on or Clerk, Sarati opens the page named in the sign-in
address's `redirect_url`. Earlier versions let through a value the browser reads as another site,
such as `/%5Cevil.example`, so a link to your sign-in page could send someone there once they signed
in. A value with a backslash or a control character, or whose dot segments make it start with `//`,
now opens the dashboard, as one naming another site already did. A page of this app opens as before,
with its query and fragment.

#### Signing up with an invite makes an account only by joining

There is nothing to change on upgrade. What a caller of `POST /api/auth/local/register` sees
change:

- **A sign-up with an invite makes its account in the same step as joining.** When the invite is
  revoked or accepted by another account, or its organization deleted, while the sign-up is under
  way, the sign-up is refused with `403` and the code `signup_closed` and makes no account. It used
  to make the account and then answer `404`, leaving an account no invite had let in. A revoke that
  reaches the invite while a sign-up holds it waits for it, and once the sign-up lands answers `404`
  as for an accepted invite. See [Invite someone](/operate/users/#invite-someone).
- **A sign-up carrying an invite token on an instance with no accounts yet is judged by that
  invite.** One that names no invite is refused with `403` `signup_closed`, and the instance still
  waits for its first account. It used to make the owner account and then answer `404`.
- **Sign-ups take turns.** Two first sign-ups at once on an empty instance make one account, and the
  other is refused with `403` `signup_closed`; both could get in before. Two sign-ups of one email at
  once make one account, and the other answers `409` `email_taken`, or `403` `signup_closed` on an
  empty instance, which the first account closes; it used to answer `500`.

#### A personal workspace has one member: its owner

Earlier versions let the owner of a personal workspace invite people into it through the API, though
the app never offered it, and the invite joined them to it. A personal workspace is now its owner's
alone, and the database refuses a second member. The upgrade sets right one someone else joined.
Each thing it does is a warning in the upgrade log, on a line starting `044`:

- **It keeps only the owner, as owner.** Every other member is removed (`044 removed …`). The
  workflows they created there, with their runs and any approvals still waiting, stay in the
  workspace with its owner. The removed member can no longer open any of them, and nothing moves a
  workflow from one workspace to another. Each `044 removed …` line gives the number of workflows
  that member created there. An earlier version could file a member's work under "Personal" in this
  workspace without their choosing, so a non-zero count is worth raising with them. A trigger on one
  of those workflows still runs it as the member who created it, so on Default its steps use that
  member's own accounts: delete the workflow, signed in as the owner, if they should no longer act
  there. An owner a member had demoted gets the role back (`044 gave … back the owner role …`), and
  one a member had removed is added back (`044 added … back …`). The owner is the account the
  workspace was made for, worked out from its records, never someone an invite let in.
- **It empties each environment slot there filled with a removed member's connection**
  (`044 emptied the <app> slot of environment <name> in personal workspace <id>: it held connection
  <id> of <email>, …`). A step or trigger that ran as that account in that environment stops until
  the owner assigns an account of their own to the slot.
- **It revokes each API key a removed member had pinned to it** (`044 revoked API key …`). A key
  they make now acts in their own workspace.
- **It deletes the pending invites into it** (`044 deleted the pending invite …`).

Two rarer cases: a personal workspace no account can be shown to own, or a second one an account came
to own, becomes a shared organization and keeps its members (`044 made personal workspace … a shared
organization …`), and every API key pinned to it is revoked (`044 revoked API key … that is now a
shared organization`): a new key is pinned only to its holder's personal workspace, so its members
reach the organization by signing in. And an account left with no personal workspace gets one, with
production, staging and uat (`044 gave … a personal workspace of its own …`). The workflows such an
account made in no workspace, as one the upgrade adds back to its own workspace did while out of it,
stay in none: they leave its dashboard, and **Run** and **Test this branch** answer `404` for them,
though each still opens by its link and its webhook and chat triggers still run it. v0.2.28
[moves them into that workspace](#a-workflow-in-no-workspace-moves-into-its-owners-personal-workspace).

To find what it emptied, revoked and removed after upgrading:

```bash
cd sarati && docker compose logs sarati | grep '044 '
```

On a five-container install it is `docker compose logs service`; running it by hand,
`docker logs sarati`. A second boot changes nothing and logs none of these.

What a caller of the API sees change:

- **An invite into a personal workspace is refused**, for every role, with `400` and
  `The personal organization has no other members`, as transferring its ownership already was. So
  are changing a role there, removing someone and leaving.
- **An invite into a personal workspace an earlier version made answers as a spent one** wherever it
  is still held: a preview or an accept `404`, a sign-up with it `403` `signup_closed`, and a first
  single sign-on with it makes the account and joins nothing.
- **`GET /api/orgs` marks only your own personal workspace `is_personal`**, and lists it first. A
  request with no `X-Org-Id` acts in it, with the role your membership holds.
- **A new API key is pinned to your own personal workspace.** An account with none is refused one
  with `409`.

Going back to v0.2.26 or earlier still makes accounts there; what else changes for personal
workspaces is under [Going back](#going-back).

#### Every API key acts in one workspace

Earlier versions left an [API key](/agents/api-keys/) with no workspace when its account had no
personal workspace as the key was made, and such a key reached every workspace its owner belonged to.
The upgrade gives each one its owner's personal workspace, revoked and expired keys too, and the
database then holds no key without one. Each key it moves that still works is a warning in the
upgrade log:

```
046 pinned API key ci (…, ork_AbCdEfGh…) of ada@example.com to their personal workspace …: it reached every organization they belong to, and now acts only there
```

To find them after upgrading:

```bash
cd sarati && docker compose logs sarati | grep '046 '
```

On a five-container install it is `docker compose logs service`; running it by hand,
`docker logs sarati`. A second boot changes nothing and logs none of these.

What a caller of the API sees change on such a key:

- **A request naming another workspace in `X-Org-Id` is refused** with `403` and
  `This API key is scoped to a different organization`, a team organization its owner belongs to
  included, and that organization's workflows answer `404`.
- **It no longer manages a team organization's settings, members, invites or platform keys.** Do
  that signed in.
- **A workflow in no workspace answers `404` to it.** Only an account with no personal workspace made
  one, on an earlier version. Signed in, it opens by its link, but it is not on the dashboard and
  **Run** answers `404` for it too. v0.2.28
  [moves it into its owner's personal workspace](#a-workflow-in-no-workspace-moves-into-its-owners-personal-workspace),
  where the key reaches it.

And on every key:

- **`GET /api/orgs` lists only the workspace the key acts in.** It listed every workspace its owner
  belongs to.
- **Creating an organization and accepting an invite are refused** with `403`, and the invite stays
  unused; a key holding `org:manage` gets `This API key is scoped to a different organization`.
  Earlier versions let such a key do both. Do them signed in.

Going back to v0.2.26 or earlier keeps every key in its one workspace — see
[Going back](#going-back).

#### An environment is made only by creating it

A workspace starts with `production`, `staging` and `uat`, and an owner or admin adds, renames and
deletes environments under **Integrations → Environments**. Nothing else makes an environment or
brings one back. See [Environments](/run/environments/).

What changes:

- **A promote to a name the workspace doesn't have answers `404` and creates nothing.** It used to
  create the environment, so a promote to a deleted `staging`, to `default` or to a typo made one.
  The refusal has the code `environment_not_found` and says to create the environment under
  Integrations → Environments first; for `default` it says the name belongs to the connection pool.
  `POST /api/workflows/<id>/promote` takes `environment_id`, the environment's `id`, which a rename
  doesn't change; a name in `environment` still works, in any letter case, and `prod` still reaches
  `production`. See [Promote](/run/environments/#promote).
- **The Promote menu lists only the environments the workflow's workspace has.** If it can't load
  them it reads *Couldn't load environments, so there's nothing to promote to yet.*, with **Retry**.
  It used to offer `production`, `staging` and `uat` anyway. A workspace with none reads
  *This workspace has no environments yet.*
- **Listing environments no longer makes any.** Earlier versions made each of `production`,
  `staging` and `uat` a workspace lacked whenever its environments were listed, as
  Integrations → Environments does, so a deleted or renamed `staging` came back. The upgrade gives
  each workspace whichever of the three it never had, once, leaving out a `staging` it deleted or
  renamed.
- **The cluster connect route, `POST /api/orgs/<id>/clusters/<env>/connect`, is removed** and
  answers `404`. It connected an account for one environment of an organization, a cluster
  connection. Cluster connections an earlier version made are still listed by
  `GET /api/orgs/<id>/clusters`, still run from any environment slot that holds them, and can still
  be deleted with
  `DELETE /api/orgs/<id>/clusters/connections/<connection-id>`. To give an environment an account,
  connect it under **Integrations** and assign it to the environment under
  **Integrations → Environments**.
- **A restart no longer brings back an environment a cluster connection still names, nor refills a
  slot an owner emptied.** Earlier versions read the environment name on each cluster connection at
  every start: an environment of that name the workspace didn't have was made, one you had deleted
  or renamed included, and the connection went into that environment's slot for its app whenever
  the slot was empty.

After upgrading:

- **What an earlier version made by mistake stays:** a deleted `staging` that a list, a restart or a
  promote brought back, a `default` or a typo that a promote or a restart made, and a slot a restart
  filled again after an owner emptied it. Delete the environment, or remove the account from it,
  under Integrations → Environments.
- **A cluster connection made since the instance last started on an earlier version is not put in
  its environment's slot** by this upgrade, as the next restart there would have done, and no
  environment is made for a name it gives that the workspace doesn't have. Add the environment if
  the workspace lacks it, then assign it an account under Integrations → Environments.

#### A branch test acts in its workflow's workspace

There is nothing to change on upgrade. `POST /api/workflows/<id>/reviews/<review-id>/test` and
`GET …/test/readiness` now answer `404` `Workflow <id> not found` when the request acts in a
workspace other than the workflow's, as a run of it does, and nothing is kept. Such a request —
another `X-Org-Id`, or none for a workflow outside your personal workspace — used to get an
**Inconclusive** result, both sides failing `Workflow <id> not found`, which became the review's
last test. The environment, and the right to test under it, are now decided in the workflow's
workspace.

#### Opening a workflow from another of your workspaces switches to it

Opening a workflow in another of your workspaces — a teammate's link, a bookmark, an entry in the
approvals inbox — now reloads the page in that workspace and says *Switched to* and its name.
Earlier versions opened it in the active workspace, with that workspace's role, environments and
connections, and there **Run** answered `404` `Workflow <id> not found` and **Test this branch** gave
an **Inconclusive** result, both sides failing `Workflow <id> not found`. If the
switch doesn't hold, the page reads *Couldn't switch to* and the workspace's name, with
**Try again**. A link to a workflow in a workspace you are not in still doesn't open. See
[Users](/operate/users/#personal-and-organization).

#### The composer works in the workspace you are in

In a team organization the composer showed as available on the organization's Anthropic key, then
ran each message on your personal workspace's key, or answered
*The AI composer needs an Anthropic API key* when that workspace had none, and its tools acted in
your personal workspace. Each message now uses the active workspace's key, so in an organization
the organization's key pays for it, and its tools act in that organization. Your personal workspace
works as before.

#### The agent keeps running when a composer message can't start

Earlier versions stopped the agent process when a composer message could not start: when the agent
could not read the Anthropic key as the message began (the service was down, slow or answered an
error, the key had just been removed, or the visitor had run past the rate limit), or when the Agent
SDK failed to start. Every conversation under way went with it. Now that one message ends with the
reason and the others carry on — see
[The composer answers with an error](/operate/troubleshooting/#the-composer-answers-with-an-error).
A conversation cleared while its message is starting stops before the model is called, and a canvas
holding a step that isn't an object no longer breaks the message or its tools.

#### A managed write that may have reached the app is sent once

A step on a managed (Composio) connection that writes, such as a `POST` or `PATCH` that posts a
Slack message, could reach the app up to four times: when the connection to Composio broke after the
request went out, or while its answer was being read, Sarati sent it again up to three more times.
Now it is sent once and the step fails, reading
`<action> failed: the connection to https://backend.composio.dev broke possibly after the request was sent: …`
or `… broke while reading the response: …`, with the origin of your `COMPOSIO_BASE_URL` in place
of Composio's address if you set one. It used to read `Composio proxy unreachable: …`. The app may have acted on
it, so check there before you run it again. A `GET`, `HEAD`, `PUT` or `DELETE` is still sent again,
and so is a request that never reached Composio, which now reads
`could not reach https://backend.composio.dev: …`. A step's own **Retry on failure** still runs the
step again after either failure. See
[the message](/operate/troubleshooting/#a-managed-step-says-the-connection-to-composio-broke).

The same release moves the Actions SDK to 0.3.0, so **an AI Agent step runs each tool call its model
asks for in one turn as a call of its own.** A model sometimes gave two calls in one turn the same
id. Earlier versions then ran both under one step key, so they shared an `Idempotency-Key`, and a
second call to a sub-workflow tool wrote over the first one's run. Each call now gets an id of its
own in its turn.

#### One Composio account for the whole instance

An instance can now connect everyone's apps through one Composio account of its own, with a monthly
allowance of app actions for each person — see
[One Composio account for the whole instance](/operate/configuration/#one-composio-account-for-the-whole-instance).
Nothing changes until you set `INSTANCE_COMPOSIO_API_KEY` and `INSTANCE_COMPOSIO_WEBHOOK_SECRET`:
until then each person or organization uses its own key, as before. Setting one without the other,
or `INSTANCE_COMPOSIO_MONTHLY_ACTIONS_PER_PERSON` without both, stops the service at boot, naming
what is missing. The upgrade adds one table, `composio_usage`, which stays empty until then;
`db:migrate` runs it.

What changes for every instance:

- **A Composio trigger subscription left behind in a personal workspace is now removed.** At most
  every fifteen minutes, as triggers are polled, the service deletes a subscription from your
  Composio project when it is on an account Sarati connected and no live trigger has used it on two
  passes in a row. Earlier versions looked a personal workspace's Composio key up as an
  organization's, and left those subscriptions in place. The first passes after the upgrade can
  delete some that no workflow was using.
- **Changing the Composio key in your personal workspace logs a warning** for each workflow there
  whose live subscription was made with the previous key, as it already did in an organization.

#### A key that may only read sends nothing on an account

Loading a step's dropdown from a connected account (`POST /api/node-types/<type>/options` with a
`connection_id`) and asking an app again which account a connection is
(`GET /api/connections/<id>/account?refresh=1`) send requests on that account, so an API key now needs
`connection:write` for them, where `workflow:read` or `connection:read` was enough. Without it they
answer `403` naming the scope, and nothing is sent. Such a key still loads a dropdown that needs no
account and reads the account a connection last named; for a connection never asked, it gets
`account: null` without Sarati asking. Signed-in sessions are unchanged.

#### Merging a branch takes turns with protecting it and with its reviews

There is nothing to change on upgrade. What a caller of the API sees change:

- **Merge into main and the delete of its branch are one step.** A protect that reaches the branch
  while the merge is under way waits for it, then answers `404` for the branch it deleted; a protect
  that landed first keeps the branch, and the merge answers `merged` with `cleaned_up: null`. A
  protect landing between the two used to make the merge land and then answer `409`
  `branch_protected`, so the app showed an error for a merge that had happened. Merging the default
  branch into another (`POST /api/workflows/<id>/branches/<name>/merge`) answers `merged` and keeps
  it, where it landed the merge and then answered `400`.
- **Updating a protected branch is refused `409` `branch_protected` even when the protect lands
  while the update waits,** where the update could land in it.
- **A review rejected or closed while a merge of its branches is under way is never overridden.** One
  that lands first is seen, so a merge into a protected branch with no approved review left is
  refused. One that arrives while the merge holds the review waits for it. The merge used to go
  through on an approval just withdrawn, or delete a review just closed, with its comments.
- **Two branch deletes at once no longer fail on a deadlock** when reviews run between the two
  branches both ways: one waits for the other.

#### A Wait wakes at the time it shows

There is nothing to change on upgrade. What a run shows change:

- **A parked Wait wakes at the time its run shows.** The `until` a parked **Wait** shows, and the
  `slept_until` the step outputs, are now the time its timer was set for. Earlier versions could
  show a time a little before or after the moment it woke.
- **A wait with more than about 24.8 days to go no longer ends the moment it starts** inside a
  workflow another run calls, in a dry run, or with `DBOS_ENABLED=false`. That covers a **Wait** step
  and the timeout of a **Wait for event**, such as a 30-day approval. It now waits its full time.
- **Those waits read the clock at least every 10 seconds,** so one whose time a machine's sleep or a
  clock jump passed wakes within 10 seconds of it, where it woke late by the jump.

#### A run killed just after it completed stays completed

With durable runs on, a run can complete in the moment before the service is killed, before DBOS
records its end. As the service starts again, that run is now recovered as completed: nothing in it
runs again, and its history stays as it was. Earlier versions recorded it as failed in DBOS, and
sending its `run_id` again to `POST /api/runs` answered `422` `run_failed`,
*Run … failed: Run already ended completed*. It now answers with the outputs the run recorded and an
empty `trace`.

#### A TypeScript Code step may await and return

A **Code** step written in TypeScript runs as the async function body its editor describes, so one
snippet may both `await` and `return`. Earlier versions refused such a step with
`Top-level return cannot be used inside an ECMAScript module`, both when a run started and when a
version with it was saved. TypeScript is still type-stripped, not type-checked: a type error runs as
JavaScript, and only a syntax error is refused.

What a caller of the API sees change:

- **A TypeScript Code step is read as a function body, so what only a module's top level allows is
  refused** where it used to run, as a run starts, with `400` and the code `compile_failed`, and as a
  version with it is saved: a `namespace` or `module` block, `declare module`, `import x = N.y`,
  and, in a step with no `return`, an `import type`, `export type` or `export interface` line.
  Write a namespace's contents as plain declarations, and drop type-only imports and exports. A step
  whose first line starts with `#!`, which always failed as it ran, is refused the same way.
- **A TypeScript syntax error names the line and column in the step's own code**, both counted from
  1, as in `Code node "calc" has a TypeScript syntax error at line 2, column 28: Unexpected "="`, and
  says `at the end of the snippet` for one left unclosed. It used to read
  `has a TypeScript error: Error: Transform failed with 1 error: <stdin>:2:29: ERROR: Unexpected "="`,
  its column counted from 0 and in bytes.

#### Webhooks take form fields and text

A webhook, a test-event catch and a chat now read the body by its `Content-Type`, so form fields and
text reach the run, and a signature is checked over the body's bytes whatever its type. See
[What the run receives](/build/triggers/#what-the-run-receives).

In the editor, a sample pasted on a webhook trigger is now read as a delivery's body and shaped as a
caught one is, so `{{trigger.body.email}}` resolves in **Test this step**, and any JSON value is
taken. A paste used to be kept as pasted, so `{{trigger.body…}}` found nothing, and a value other
than an object was refused. While **Send a test event** listens, each event it catches is applied
once, so **Clear** or a paste stays until another event lands; it used to put the last event back
within two seconds. A later step's field picker offers **Send a test event** only when the trigger
is a webhook; for any other trigger it takes a pasted object, kept as pasted.

What a caller of the API sees change:

- **Form fields, text and any JSON value reach `{{trigger.body}}`.** A body sent as
  `application/x-www-form-urlencoded`, `text/*`, XML or a `+json` type used to start a run with
  nothing in `{{trigger.body}}`, and a bare JSON value such as `42` or `"ping"` was refused with
  `400`. A body with no `Content-Type` is read as UTF-8 text, where it was dropped too. A chat takes
  `chatInput` and `sessionId` as form fields, or the message as text.
- **A correctly signed form or text delivery is accepted.** It used to be refused with `401`,
  because its signature was checked over no bytes. An empty signed JSON body is now checked over no
  bytes, where it was checked over `{}`.
- **A body Sarati can't read is refused with `415`, and nothing runs**, where it used to start a run
  with nothing in `{{trigger.body}}`: `application/octet-stream`, `multipart/form-data` and any other
  type not listed, a `charset` it doesn't know, and a body with no `Content-Type` that isn't UTF-8.
  A sender that can only post `multipart/form-data`, such as an inbound-email service, can't start a
  run. See [A webhook returns 415](/operate/troubleshooting/#a-webhook-returns-415).
- **A request whose body can't be read answers with what went wrong, on every route,** where it
  used to answer `500`: a `Content-Encoding` other than `gzip`, `deflate` or `br`, for one, answers
  `415 unsupported content encoding "…"`.
- **Invalid JSON sent to a webhook or chat answers `400`** and says the body is not valid JSON,
  where the detail used to be the parser's message.
- **An empty body leaves `{{trigger.body}}` empty**, where an empty `application/json` body made it
  `{}`.
- **A GitHub delivery sent as form fields is its event:** `{{trigger.body}}` is the event, as when it
  is sent as JSON, where it used to be empty.
- **A caught test event is the trigger as a run sees it.** `GET /api/catch/:id` returns `payload` with
  the body at `body` and an object's fields beside it, where it returned the body alone. It also
  returns `deliveries`, how many events have landed on the catch.
- **`POST /api/triggers/webhook-sample` is new.** It reads its body as a webhook delivery's and
  answers `payload`, the trigger a run of it would see. It takes `workflow:write` and stores nothing.
- **A body refused before it reaches a route, as invalid JSON, too large or of a type Sarati can't
  read, carries the CORS headers,** so a browser on an origin in `CORS_ORIGINS` can read the refusal,
  where it saw a network error.

#### A rejection left behind Undo is still sent

A rejection in the Approvals inbox waits five seconds behind **Undo** before it is sent. Earlier
versions dropped it when the page went away in that time, by a reload, a closed tab, signing out or
switching workspace, and the wait stayed undecided. It is now sent as the page goes, as the account
and in the workspace that rejected it. See [Deciding](/run/approvals/#deciding).

#### A health check that passes is not logged

Docker checks Sarati's health every 10 seconds, and earlier versions logged every check: two lines on
one container, one from the proxy and one from the service, and one line each from the service and
the agent on five, about 17,000 lines a day on an idle install. A check that passes is now logged only
at `LOG_LEVEL=debug`; one that fails is still logged at the default level, with its status.
See [Reading the logs](/operate/troubleshooting/#reading-the-logs).

#### The service keeps running when Postgres ends a connection

Earlier versions stopped the whole service process when Postgres ended one of its idle connections,
as a database restart, a failover or an `idle_session_timeout` does, or the connection a trigger's
lock was held on while it was polled, set up, changed or removed, and the service then started
again: by Docker on five containers, by the container's own supervisor on one. Now the service logs a warning,
`Lost an idle database connection: …` or `Activation <id> lost its lock with its database connection: …`,
and carries on, opening a new connection when it next needs one.

### v0.2.26: the service opens no port but its own

The service listens on its `PORT` alone. Earlier versions, with durable runs on (`DBOS_ENABLED`, the
images' default), also opened port 3001 on every interface for the admin API of DBOS, the library
that makes runs durable. That API answers without signing in: it lists runs with what each started
with and every step's output, and cancels, resumes or forks any run. Neither stack file nor the
one-container image publishes the port, but any container on the same Docker network could reach it,
and so could anything that reaches the machine when the service runs outside Docker. Nothing in
Sarati used it, so it needs nothing from you. The advisory is
[GHSA-33cr-cppq-j5hp](https://github.com/saratihq/sarati/security/advisories/GHSA-33cr-cppq-j5hp).

What a caller of the API sees change:

- **Testing a branch under an environment takes the right to promote there.** In an organization
  only owners and admins have it, and an API key needs `workflow:deploy` as well as `run:execute`,
  in a personal workspace too. Without it the test answers `403` with the code
  `promote_not_permitted` and nothing runs; testing on Default is unchanged. A promote, publish,
  restore or un-promote refused for a member's role now carries the same code. See
  [Who can promote](/run/environments/#who-can-promote).
- **Promoting, publishing or restoring checks each app trigger against the environment's account
  for its app,** as it checks each step. Before, it refused only a trigger that named an account of
  its own where the environment had none assigned. A version whose trigger the account can't serve —
  there is none, it is for another app, it isn't active, or it is of the wrong kind — is refused with
  `428`, the trigger listed under `triggers`. A trigger already live on such an account stops
  listening at the first fifteen-minute sweep after the upgrade, when pg-boss is enabled (the
  default), and the workflow overview shows it as **Not listening** with the reason; one whose
  account only stopped being active is **held** instead,
  keeping what it set up at the app. A change to an account reconciles the triggers that listen as it
  straight away. The refusal for an account that isn't active now says its owner tests it under
  Integrations, where it used to say to reconnect it: **Reconnect** connects a new account, which
  the slot holds only once an owner assigns it. See
  [Triggers listen as the environment's account](/run/environments/#triggers-listen-as-the-environments-account).
- **Renaming an environment is refused with `409`** while one of its webhook triggers is registered
  with an account that isn't active, each listed under `held_webhooks`. No webhook delete is sent
  with such an account either: it waits until the account is active again. See
  [Rename and delete](/run/environments/#rename-and-delete).
- **Every request carrying the Composio API key follows a redirect only while it stays on the same
  origin.** One to another origin fails the call without retrying and names where it pointed, and
  neither the key nor the request reaches it. A managed step used to follow it there, key and all,
  and the service's own calls to Composio, such as a connect link, followed no redirect at all. See
  [the message](/operate/troubleshooting/#a-managed-step-says-composio-redirected-it-elsewhere).
  A username or password in `COMPOSIO_BASE_URL` or `CLERK_API_URL` now stops the service at boot;
  see [What survives](#what-survives).
- **Deleting an environment just after promoting into it** removes the new trigger with the others.
  It could answer `409` and leave that trigger set up at its app until a later reconcile.
- **A delete that crosses another write ends as if the two ran one after the other.** Deleting a
  workflow, an environment or an organization while another delete, or a write under the same
  organization, was under way could fail on a deadlock or with a `500`. Now they take turns: a write
  already under way lands first and the delete sees it, and a write that reaches what the delete
  holds waits for it, then answers `404` if what it changes is gone. A revoke and an accept of one
  invite, or two accepts, take turns the same way, so an invite admits one account.

### v0.2.25: runs with parallel branches resume as they ran

Runs this version starts resume after a crash, a restart or an upgrade where they were, parallel
branches included. A run an earlier version started goes on as [v0.2.24](#v0224-moving-to-this-version)
describes.

What a caller of the API sees change:

- **A raw plan's node ids keep to the rule a saved workflow's do:** letters, digits, `_` and `-`, at
  most 60 characters, starting with a letter or digit. `POST /api/runs` and `POST /api/runs/async`
  refuse a plan with any other id with `400` and the code `compile_failed` before any step runs.
- **A document handed to `POST /api/runs/from-ir`, to `POST /api/runs/async` as `workflow_ir`, or to
  MCP's `orchestr_test_workflow` is checked as a save checks it.** One with a step type no catalog
  knows, or an id outside that rule, is refused before any step runs.
- **A step in an error lane is keyed under the step that failed into it**, as `<that step's id>#error/<its
  id>`: in a run's `steps[].step_key`, in its waits in the inbox, and in a decision aimed at a
  `step_key`. A run an earlier version started keeps the keys it had.
- **A delay of 10 to 60 seconds ends within about ten seconds of a cancel**, where it used to run out.

### v0.2.24: moving to this version

**Five containers: re-run the installer.** The stack file changed — part of the rate-limit fix below
is in `docker-compose.yaml` and `docker/Caddyfile`, which only the installer refreshes — so
`docker compose pull` alone is not enough this time. One container needs only the new image.

**A run that can't be resumed safely now ends in an error when it resumes** — one that had already
run steps side by side, whose AI Agent step was refused a sub-workflow call and carried on, or whose
history doesn't fit its workflow. It
used to resume, and could then put a step's result or a decision in the wrong place, or end in an
error later. The runs in flight as you upgrade are judged the same way when this version first
starts, and its boot log says how many will fail. Earlier versions can't list them for you, so let
runs with parallel branches, and AI Agent steps that call workflows, finish before upgrading.

A few saved steps that ran before now stop with an error before sending anything, because they
could act on the wrong Jira site or send a credential somewhere it does not belong. Check the
workflows that use them before you upgrade; each fix is one field on the step.

- **A managed Jira step with a blank Instance URL, on a connection that reaches two or more sites,**
  used to run on the first of them. It now refuses and lists the sites: set Instance URL to the one
  to use.
- **A managed Jira step whose Instance URL names a site the connection can't reach,** such as
  `https://old.atlassian.net`, used to run on the connection's first site instead. It now refuses and
  lists the sites the connection can reach: set Instance URL to one of them.
- **A managed Jira step whose Instance URL is not a Jira Cloud host,** such as a self-hosted
  `https://jira.acme.com`, used to have it ignored. It now refuses: set Instance URL to your Jira
  Cloud site, `https://<your-site>.atlassian.net`.
- **A Salesforce step or trigger whose Instance URL is a legacy instance host** —
  `na123.salesforce.com`, a `cloudforce.com` host or an Experience Cloud `my.site.com` host — now
  refuses to send its credential there. Set Instance URL to your org's My Domain URL,
  `https://<your-domain>.my.salesforce.com`.

The messages and what to set are in Troubleshooting:
[a Jira step](/operate/troubleshooting/#a-jira-step-refuses-its-instance-url) and
[a Salesforce step](/operate/troubleshooting/#a-step-wont-send-its-connections-credential).

Rate limits now count per visitor — an IPv6 visitor per `/64` — and the AI composer's calls count
against the visitor who made them. Before, the service saw Sarati's own proxy as every visitor, so
they all shared one limit: one person's failed sign-ins locked everyone out, and anyone could switch
the composer off for everybody.

- **Behind another proxy** — Cloudflare, a load balancer, a Cloudflare Tunnel — list it in
  `SARATI_TRUSTED_PROXIES`; [Behind another proxy](/operate/configuration/#behind-another-proxy) says
  how.
- **`TRUST_PROXY_HEADERS` is replaced:** remove it from `.env`. With Sarati's own proxy it is ignored —
  a leftover `true` is reported in the boot log, a leftover `false` silently. `TRUST_PROXY_HOPS` is only
  for the images run without that proxy.
- **One container answers on 8080 only:** its service (8001) and composer (8010) now listen inside the
  container alone, so reach everything — the MCP endpoint included — through port 8080.

`COMPOSIO_FALLBACK_APPS` is removed. In v0.2.23 and earlier it only changed where a listed app's
step went when its type was neither a built-in action nor in the Composio catalog, and saving a
workflow refuses such a type, so nothing changes for a step a workflow can save. If the variable is
still set, the service logs one warning at boot and otherwise ignores it; delete the line from
`.env`.

### v0.2.23: outbound requests to private addresses

Every step and trigger that calls an address from this server now refuses a private or internal one,
in any spelling, on every redirect. Before, the HTTP and GraphQL steps, the HTTP and RSS triggers and
the OAuth token exchange checked the address once before sending — not the address actually connected
to, any redirect, or an IPv6 spelling of an IPv4 address, which let a private address through. Upgrade
from any earlier version.

What can newly refuse, and the fix for each, is in
[Private addresses](/operate/configuration/#private-addresses):

- app steps on your own credentials aimed at a host on your network
- redirects into private space
- an OAuth client entered in the Connect dialog whose host this server cannot resolve
- a server whose DNS hands out synthetic private addresses

Steps behind an egress proxy go through it when Node's `NODE_USE_ENV_PROXY=1` is set; keep the
stack's own addresses in `NO_PROXY`, as
[Private addresses](/operate/configuration/#private-addresses) lists.

## What survives

Everything in the volumes: workflows, versions, branches, reviews, users, stored credentials, and
runs for `RUN_HISTORY_MAX_AGE_HOURS` after they finish (14 days unless you set it). Removing a container removes nothing you care about. An upgrade keeps the same workflow
count and leaves connected accounts `active`, because the `FERNET_KEY` it already had still decrypts
them.

**Upgrading from v0.2.19 or earlier**, an approved review into a protected branch needs approving
[once more](/version-control/reviews/#approve): since v0.2.20 an approval covers one exact version, and
those given before name none.

**Upgrading from v0.2.22 or earlier** starts every live trigger over once, as the upgraded service
starts: webhooks registered with an app are deleted and registered again, subscriptions are renewed,
polled triggers start from that moment, and schedules restart their interval. An item that arrives
between a polled trigger's last check and that moment may not start a run. Earlier releases did not
record what each trigger had registered, so this is the one time it is rebuilt from scratch. If an
earlier release changed an app-webhook trigger into a different kind of trigger, or emptied the
environment slot one ran on, the webhook it left registered can't be deleted for you: the service
log names it at warn level after that first rebuild, at the latest on the fifteen-minute sweep that
follows it, so you can delete it in the app. A webhook that an earlier release replaced after the
slot moved to another account, or after a GitHub trigger's repository changed, was never recorded,
so it is neither deleted nor named in the log: look in the old account or repository for webhooks
that point at this install, and delete them there.

**Upgrading from v0.2.22 or earlier** with `COMPOSIO_BASE_URL` set to a plain `http://` address on
another host stops the service at boot: every request to it carries the Composio API key, so it has
to be `https://`, or `http://` to the same machine. A value that isn't an http(s) URL, or that
carries a `?` or `#`, now stops it at boot too — neither ever sent a request to the right path.

**Upgrading from v0.2.25 or earlier** with a username or password in `COMPOSIO_BASE_URL` stops the
service at boot, and the message names only the address and path. Take them out of the URL: they
were never sent. Requests to the Composio API dropped them, and every managed step failed with an
error that repeated them.

## Back up

Your install is one container or five — `docker compose ps` in the `sarati` directory tells you
which. It matters here and almost nowhere else.

**Never run two installs made from one database on the same Composio key: they delete each other's
one-click triggers.** Turn the first off before the copy starts, or give the copy a key of its own.

### One container

**From v0.2.46 on**, Sarati can do this by itself, every night, into a storage of your own:
[Nightly backups](/operate/backups/). By hand it goes like this.

Everything lives in one volume, so the complete backup is that volume. Stop it first: a database
copied while it is running is not a consistent copy.

```bash
cd sarati && docker compose stop
```

```bash
docker run --rm -v sarati_data:/data -v "$PWD":/backup alpine tar czf /backup/sarati-data.tgz -C /data .
```

```bash
docker compose start
```

Restore by unpacking into a fresh volume and pointing an install at it:

```bash
docker run --rm -v sarati-restored:/data -v "$PWD":/backup alpine tar xzf /backup/sarati-data.tgz -C /data
```

```bash
docker run -d --name sarati --stop-timeout 30 -p 8080:8080 -v sarati-restored:/data sarati/sarati
```

**Without downtime**, dump the database and copy the keys out instead. This covers workflows,
versions, users and credentials, but not the checkpoints of runs that are in flight — those live in
a second database the dump does not reach.

```bash
cd sarati && docker compose exec sarati pg_dump --clean --if-exists --exclude-schema=pgboss -h 127.0.0.1 -U sarati sarati > sarati-backup.sql
```

```bash
docker compose cp sarati:/data/secrets.env sarati-secrets.env
```

**The dump is useless without that second file.** It holds `FERNET_KEY`, and no other key can
decrypt the credentials inside the dump.

Load one back, then restart so the engine reconnects:

```bash
docker compose exec -T sarati psql -h 127.0.0.1 -U sarati sarati < sarati-backup.sql && docker compose restart
```

### Five containers

Two things, and you need both.

**The database.**

```bash
cd sarati && docker compose exec -T db pg_dump -U sarati sarati > sarati-backup.sql
```

**The `.env` file**, which holds `FERNET_KEY`. A database backup without it is useless — the
credentials in it cannot be decrypted by any other key.

```bash
cp sarati/.env ~/somewhere-safe/sarati.env
```

Restore by stopping the stack, putting the `.env` back, bringing the database up on its own, and
loading the dump:

```bash
cd sarati && docker compose down
```

```bash
docker compose up -d db
```

```bash
cat sarati-backup.sql | docker compose exec -T db psql -U sarati sarati
```

```bash
docker compose up -d
```

## Start over

To wipe the instance and its data:

```bash
cd sarati && docker compose down -v
```

That deletes the volumes. Everything goes, including credentials.
