---
title: Troubleshooting
description: The failures you are most likely to hit, and what each one means.
---

Every message on this page is one the product actually prints.

## The installer stops on the port

```
error: Port 8080 is already in use. Re-run with SARATI_PORT=9090 (or any free port).
```

Something else holds the port: another program, or another install. The install being upgraded
never counts, because its own container publishing the port is not a conflict. Pick another port
with `SARATI_PORT`. For an install that already has a `.env`, the message says to set `SARATI_PORT`
there instead, with `SARATI_URL` to match, so later upgrades keep the port. A port given on an
address, like `127.0.0.1:8080`, gets a suggestion on the same address.

```
error: /home/you/sarati/.env sets SARATI_PORT=8080, and SARATI_PORT=9090 would override it while SARATI_URL stays as it is.
```

An install's port is its `.env`'s. A different `SARATI_PORT` on the command line would publish the
new port while sign-in and webhook URLs still name the old one, so change it in the `.env`, with
`SARATI_URL` to match, and re-run without it.

```
error: SARATI_PORT takes a port, optionally after an IP address like 127.0.0.1: or [::1]:, not 'localhost:8080'.
```

A port outside 1 to 65535, or written with a leading zero, and an address that is not an IP address
are refused before anything is downloaded. When the value comes from a `.env`, the message names
that `.env`.

## The installer refuses because the database outlived its `.env`

```
error: A Sarati database already exists on this machine, but its .env is gone — new secrets would not match it.
```

This is a guard, not a bug, and only a five-container install can reach it: fresh secrets against an
old database give Postgres a password it never had, and a new `FERNET_KEY` cannot decrypt what the
old one stored. A `.env` that is there but lacks any of `SECRET_KEY`, `FERNET_KEY` and
`POSTGRES_PASSWORD` is refused the same way, with `…but /home/you/sarati/.env does not hold its keys`. A one-container install keeps its keys inside the data volume, so the two cannot be
separated in the first place.

To keep what it stores, restore that install's `.env` into the directory you are installing to and
run the command the message gives. To leave that database alone and run a separate install beside
it:

```bash
COMPOSE_PROJECT_NAME=sarati-2 SARATI_DIR=/home/you/sarati-2 SARATI_PORT=9090 sh -c 'curl -fsSL https://get.sarati.io | sh'
```

To erase the old database and start over:

```bash
docker volume rm sarati_db-data
```

When that install's containers were started from the directory you are installing to, the message
gives the command that removes them first. When they were started from another directory, it names
that directory and gives no erase command, because that install still uses the database. To erase it
anyway, remove its containers first:

```bash
docker rm -f $(docker ps -aq --filter label=com.docker.compose.project=sarati)
```

## The installer refuses to take over another install

```
error: The install named sarati runs from /home/you/sarati — installing it here would take it over.
```

Every install has a name, `sarati` unless you gave it another, and runs from one directory. Running
the installer from a second directory under the same name would move that install, data and all,
under the new directory's settings. The message gives the command that installs a separate one
under a name and port nothing else uses, and the one that upgrades it from its own directory when
that would work. When that directory names no install, it also gives the command that moves it
here, copying its `.env` across first when it has one, so it keeps its port and settings. After a
move, it says to remove the old directory's `docker-compose.yaml`, because `docker compose` there
would still act on the install, or, when another install was also started there, gives the command
that names that one instead.

```
error: The install named sarati is not running, but its data is kept — installing it here would take it over.
```

The same guard, for an install removed with `docker compose down`: its containers are gone, its data
is not. Start it again from its own directory, or move its `.env` and `docker-compose.yaml` here and
run the command the message gives. If the directory is gone, the message gives the command that
starts it from here, on the port you asked for; a five-container install needs its `.env` put back
first, because it holds the keys to its database.

```
error: The install named sarati was started from /home/you/sarati, which no longer exists — installing it here would take it over.
```

The same guard, for an install whose directory was moved or deleted while its containers kept
running. If you moved it, run the installer in its new place. To bring it here instead, the message
says to move its `.env` and `docker-compose.yaml` across first, so it keeps its settings, and gives
the command that starts it here afresh only for a directory that is truly gone.

```
error: /home/you/sarati did not exist until this run made it, but the install named sarati was started there.
```

The installer was pointed at the directory an install was moved away from. Nothing is written, and
the directory the run made is removed. Run it in the directory the install was moved to, or move
that directory back and run it again; either way the install keeps its settings. Only when the
directory is truly gone does the message give the command that starts the install there afresh,
after its `.env` is restored for a five-container install.

```
error: /home/you/sarati/.env records a one-container install, but the install named sarati keeps five-container data — the two store their data differently.
```

A `.env` whose shape contradicts the data of the install it would be taken for is refused, rather
than starting an empty install under that name. When the `.env` names no install, the message
gives the command that names it as its own; otherwise, the command that installs that shape
separately.

```
error: /home/you/sarati-2/.env names this install sarati-2, not other.
```

A directory keeps the name it was installed with. Re-run without `COMPOSE_PROJECT_NAME` to upgrade it.

### After the old second-instance instructions

The installer used not to save a second install's name, so `docker compose` in its directory acted
on the first install instead: `down` stopped the first, and `up -d` restarted it from the second
directory. Run the installer for the first install's own directory first, then for each of the
others. It saves each install's name as it goes, and asks when it cannot tell:

```bash
SARATI_DIR=/home/you/sarati sh -c 'curl -fsSL https://get.sarati.io | sh'
```

```
error: /home/you/sarati/.env names no install, and it could belong to sarati (runs from /home/you/sarati-2).
```

Name it, which moves the first install back:

```bash
COMPOSE_PROJECT_NAME=sarati SARATI_DIR=/home/you/sarati sh -c 'curl -fsSL https://get.sarati.io | sh'
```

It then gives the command that names the second directory's install, which is the next step:

```
warning: docker compose in /home/you/sarati-2 would act on this install, though sarati-2 also started there.
  To name it there:  COMPOSE_PROJECT_NAME=sarati-2 SARATI_DIR=/home/you/sarati-2 sh -c 'curl -fsSL https://get.sarati.io | sh'
```

Starting from the second directory instead can give:

```
error: /home/you/sarati-2 could hold more than one install: sarati, sarati-2.
```

or, when the first install holds the second's port:

```
error: Port 9090 is held by the install named sarati, which was also started from /home/you/sarati-2.
```

Either way, run the command above that names `sarati`, which moves the first install back, then the
one that names `sarati-2`.

A second install whose directory was moved since is asked about by the directory it left:

```
error: /home/you/apps/sarati-2/.env names no install, and it could belong to sarati-2 (started from /home/you/sarati-2, which no longer exists).
```

Name it there, and its containers move with it:

```bash
COMPOSE_PROJECT_NAME=sarati-2 SARATI_DIR=/home/you/apps/sarati-2 sh -c 'curl -fsSL https://get.sarati.io | sh'
```

## A webhook returns 404

```json
{"detail":"Webhook not found"}
```

No version carrying that trigger is live in that environment. Promote one — a URL exists as soon as
you save, but it does nothing until something is live behind it. Check the id too. If the workspace
has no environment of that name, create it under Integrations → Environments before promoting.

If it says *This workflow is switched off.*, with the code `workflow_off`, somebody
[switched it off](/version-control/save-version-publish/#switching-a-workflow-off). The trigger card on its page says who and
when. The call isn't kept: once the workflow is on, send it again.

## A webhook returns 401

```json
{"detail":"Invalid webhook signature"}
```

Signature verification is on and the delivery did not match. The signature covers the **exact bytes**
sent, so re-serializing the body between signing and sending breaks it. Confirm a secret is set:

```bash
curl "http://localhost:8080/api/workflows/<id>/webhook-secret?node_id=trigger&environment=production"
```

`{"secret_present":false}` means verification is on with nothing to verify against.

Since v0.2.28 a secret set without `environment` is production's, and the upgrade gave production
each secret kept for no environment, so a trigger that took unsigned deliveries there before can
refuse them now. See [the v0.2.28 note](/operate/upgrades/#a-signing-secret-that-names-no-environment-guards-production).

## A webhook returns 415

```json
{"detail":"Unsupported Content-Type \"multipart/form-data\": send JSON, form fields or text"}
```

Sarati can't read the body, so nothing ran. A webhook or chat takes:

- JSON: `application/json`, or any `+json` type.
- Form fields: `application/x-www-form-urlencoded`.
- Text: `text/*`, `application/xml`, or any `+xml` type.
- A body with no `Content-Type`, as long as it is UTF-8 text.

Set the sender's content type to one of those. The same `415` comes for a `charset` Sarati doesn't
know (`Unsupported charset "…"`) and for a body compressed with anything but `gzip`, `deflate` or
`br` (`unsupported content encoding "…"`). `multipart/form-data` and `application/octet-stream`
aren't read, so a sender that can only post those can't start a run.

## A promote or publish says a trigger or step "can't run there"

```
The Gmail account for staging no longer works, so "New email" can't run there. An owner or admin of
the workspace connects Gmail again and picks that account under Integrations → Environments.
```

The environment's account for that app can't serve a trigger or step of the version: there is none, it
is for another app, it no longer works, or it is of the wrong kind — one that uses its own credentials where
only a one-click account runs the trigger or step, or a one-click one for a trigger that signs in
with its own. A trigger listens as the environment's account even when it names one of its own, so
picking an account on the trigger does not help. **From v0.2.46 on**, the **Publish** and **Promote** windows
[set the account](/run/environments/#connections-belong-to-the-environment) where there is none or it no longer
works. Otherwise pick a working account under **Integrations → Environments** and promote again. If the message says
that the app **refused the key** of the account, its owner's [**Replace key**](/build/connections/#replace-a-key) is
enough. **Reconnect**, for one made by signing in, connects a new account, which the environment uses only once an
owner or admin picks it there.

"This trigger starts no runs" on the workflow overview, under **Not listening**, means the trigger
waits for the environment's account, and starts once a working one is picked. A trigger whose own account stopped
being active is **held** as it was, and the overview's reason says what it still does: a polled feed
is not listening and picks up from where it stopped once a **Test** under Integrations finds that
account working, while a webhook or subscription still starts a run for each delivery, which the
service checks without the account. Composio may stop sending for a one-click account that has
expired: the reason says that new events may not start runs, and after an hour without an event the
trigger reads **Not listening**. One whose new version's change, or move to a renamed
environment's URL, waits for the account is not listening either, and starts afresh once the account
works again. One whose move to a new public URL for the service waits still starts a run for each
delivery that reaches the service at its old address, and moves once the account works again. A
trigger whose stand-up failed is not listening until one succeeds, and the overview gives the app's
error. See
[Environments](/run/environments/#triggers-listen-as-the-environments-account).

## A step "can't run, because its id … is …"

```
"Send mail" can't run, because its id, "trigger", is the name every run keeps the trigger's data under.
```

Steps read each other by id, as in `{{send_mail.id}}`, and a run fills in a few names itself:

- `trigger`, everywhere.
- `item` and `itemIndex` inside a loop over items. A loop that calls its item something else, such as
  `row`, fills in `row` and `rowIndex` instead.
- `loopRound` and `loopPrev` inside a loop that repeats while a condition holds.

A step that has one of these ids there can't run. One that has the id of a later loop's item does run,
but the steps inside that loop read the loop's item in its place. The editor gives no new step such an
id; a workflow saved earlier, imported or written through the API can have one.

An id can't be changed. In the editor, copy the step and paste it: the copy keeps the settings and gets
an id of its own. Connect the copy in the old step's place, delete the old step, and pick its data again
in the steps that read it. Through the API, save the step under another id, and change its connections
and the references to it along with it.

Saving warns of such a step. A version that would fail there on every run its trigger starts can't be
published, promoted or restored: it is refused with `422` and the code `reserved_node_id`. One that
reaches the step only sometimes goes live, with the same warning.

## Renaming an environment says a webhook would be left at its old URL

```
Renaming 'staging' would leave "New customer" in "Billing" registered at its old URL, which serves
nothing, because the Stripe account it was registered with (Billing Stripe) no longer works. An owner
or admin of the workspace connects Stripe again and picks that account under Integrations →
Environments. Then it can be renamed.
```

A webhook trigger in that environment is held: the account it was registered with at the app no longer
works, and without it the webhook can be neither deleted nor registered again at the new URL. Once
the account works again, a **Test** under Integrations brings it back; or pick another
account under **Integrations → Environments**, which registers the trigger anew as that account,
deleting the old webhook with it first where the app keeps one per address, as GitHub does, if that
account can reach it. Then rename. See [Rename and delete](/run/environments/#rename-and-delete).

## A run ends in `error`

The run and the failing step both carry the reason, for example
`http.send_request failed: HTTP 500`. Mend what it names, then press **Run again** on the run: it goes on
from the step that failed. **From v0.2.46 on**; see [Runs](/run/runs/#when-a-step-fails).

## A run is stuck `running`

If the worker came back, it resumes on its own. If it never comes back, the reaper moves the run to
`error` once it has been in flight for `RUN_MAX_DURATION_SECONDS` since it started or last resumed
from a wait, within five minutes. A run still running here is stopped instead once it is past
`RUN_MAX_ACTIVE_SECONDS`.

## A run reads "Run limit reached: …"

The run reached one of its workspace's [run limits](/operate/configuration/#run-limits), and the
message names which: its steps (`RUN_MAX_STEPS`, the steps of workflows it calls included), its loop
rounds (`RUN_MAX_LOOP_ROUNDS`) or its time in flight (`RUN_MAX_ACTIVE_SECONDS`). Nothing after the
step that reached it ran. On a workflow another run called, the message names that run: its steps
and time are what reached the limit. Make the workflow do less in one run — split a long list across runs, lower
a loop's maximum — or, on an instance you run, raise the variable it names and restart. A run keeps
the limits it started under, so only runs started after the restart get the new number; the restart
does start the time of every run in flight again.

## A run reads "The service restarted while this run was going…"

The run was a dry run, or ran while `DBOS_ENABLED=false`, so it ran inside the service process and
nothing can pick it up after a restart; or the service stopped after recording the run but before
saving its start to DBOS, so DBOS has nothing to resume; or the service started again with
`DBOS_ENABLED=false`, so nothing here can resume it. The service ended it as it started again, so it
doesn't hold a place in its workspace's [run limits](/operate/configuration/#run-limits). Run it
again. A durable run — any run other than a dry run, started with DBOS on and saved to it — resumes
on its own.

## A run is refused: "This workspace already has … runs …"

The workspace has as many runs going as its [run limits](/operate/configuration/#run-limits) allow,
so the run was refused before anything was recorded: `429`, with a `Retry-After` header saying when to
try again. Retry once one finishes, or [cancel](/run/runs/#cancelling) runs waiting on approvals you no longer need. A schedule
or polling trigger keeps its place and takes the event on its next poll. An event an app sends
[waits for up to 24 hours](/build/triggers/#events-that-wait-for-room). On an instance you run,
`WORKSPACE_MAX_RUNNING_RUNS` and `WORKSPACE_MAX_UNFINISHED_RUNS` raise the limits.

## A run failed with "This event couldn't start for 24 hours."

An app sent the event while there was no room for its run, and for a day there was none, or the live
version couldn't run. Nothing ran and the event's data is gone. The run says when the event came, so you
can look it up in the app. Make room as above, and see on the workflow's overview what its trigger is
waiting for.

## A run is refused: "…unfinished runs… hold as much data as…"

Running and waiting runs keep their data in memory until they end, and together they may hold
`UNFINISHED_RUNS_MAX_BYTES`, one workspace half of it
([Run limits](/operate/configuration/#run-limits)). The run was refused before anything was recorded:
`429`, with a `Retry-After` header. Finish or [cancel](/run/runs/#cancelling) runs that wait with a lot of data; a cancelled one
gives its room back within about 15 seconds. To keep each run small, start it with an id or a link and
fetch the data in a step after the wait. On an instance you run, give the service more memory, or raise
the variable if it has memory to spare.

A step that fails with *This step did its work, but its result was not kept: …* is the same limit for a run
already going. If it sent a message or wrote a row, that happened, and running it again does it a second time.
An error output or *Continue* catches it. *The called workflow was not started: …* is the limit for a call to another
workflow, before its first step. A decision sent with more than 16 KB of data can be answered *This decision
was not taken: …*; the run goes on waiting, so send it again with less.

## A run ends with "This run couldn't go on after a restart: …"

*…the unfinished runs together held more data than the server has memory for, and this was one of the
largest*: the service had just failed to start, or stopped within its first minute, and this start ended
the largest runs so that the others could go on. The service's log names each run it ended and how much it
held. Give the service more memory, then run it again.

*…what it started with is nested too deeply, or in too many pieces, to load again*: run it again with less
data, or data that is nested less.

## A step reads "The service stopped unexpectedly 3 times while this step was running…"

*The service stopped unexpectedly 3 times while this step was running, so it was not tried again. Another step may have been the cause.*

In a loop, a later round can say one of these instead:

*The service stopped unexpectedly while this step was running, as it had in an earlier round, so it was not tried again. Another step may have been the cause.*

*The service stopped unexpectedly at least 3 times in a row while this step was running, so it is not started again in this run. Another step may have been the cause.*

*The service stopped unexpectedly at least 10 times while this step was running, so it is not started again in this run. Another step may have been the cause.*

The service went down three times without being told to, and this step was at work each time. The service's
log has a line at that start, `The service ended without being told to 3 times or more while these step(s) were running`,
which names every such step. If it names one, that one is most likely the cause: have it fetch or build
less at a time, or give the service more memory, then run the workflow again. If it names several, only
one of them may be, so look first at the one that handles the most data.
[A step that takes the service down](/run/runs/#a-step-that-takes-the-service-down) says what counts.

A last line from `Watchdog`, `The service has been frozen for 180 looks`, says it ended itself because it
had stood still for about three minutes.

## A run reads "…so it can't be resumed safely — run it again."

The service stopped — a restart, a crash or an upgrade — and resuming the run, which v0.2.24 or
earlier started, could have put a step's result or a decision in the wrong place: it had run steps
side by side, an AI Agent step in it was refused a sub-workflow call and carried on, or what it
recorded does not fit its workflow. The message says which. Nothing in it ran again: each step it had
under way reads *Stopped when the service did*, and a decision it had not taken yet is recorded on
its wait, with who made it, but not applied. Run the workflow again. The service log names the run
at warn level with the reason, followed by a `RunNotResumable` error and its stack trace: that is
the run ending, not a fault in the service.
[Durability](/run/runs/#durability) says which runs this happens to, and
[Upgrades](/operate/upgrades/#upgrade) how to list them before a restart.

## A decision is refused: "Run … has stopped, so a decision can no longer reach it"

The run is still listed as waiting, but its workflow is no longer running, so nothing can take a
decision: it is refused rather than recorded. That happens when the service gives up on the run as
it recovers it: the recovery guard could not read the run's history and gave up after 40 tries, logging
`Couldn't read the history of run … in 40 tries`. That covers errors such as a lock held on the
history's tables; while the database can't be reached at all, the read waits instead, and DBOS logs
`Database connection failed` as it tries again.

The run stays listed until its wait's window passes; then the reaper ends it in `error` with
*Approval window expired before a decision was recorded.* Run the workflow again.

A run a later version started is never refused this way after going back to this one: its decision
is recorded here, and the run takes it once you upgrade again.

## A run reads "Decided by … the run has yet to take it"

Someone decided, and the decision is waiting for the run to pick it up — the run is down, or catching
up after a restart. It is sent again until the run takes it. If the run can never resume here, the
reaper ends it in `error` once the wait is past its window by `RUN_MAX_DURATION_SECONDS`, with
*Decided, but the run could not resume to take the decision — run it again*. A run nothing can resume
after a restart is ended as the service starts again instead, with
[*The service restarted while this run was going…*](#a-run-reads-the-service-restarted-while-this-run-was-going).
Either way, who decided still shows on the run, as *Resolved by …*.

## "This data is nested too deeply" or "has too many small pieces to store"

What a run stores may hold lists and objects inside one another at most 200 levels deep, and at most
some hundreds of thousands of values. A step that returns more fails with this reason, which an error
output or *Continue* catches. A webhook, form, chat or API call that sends more is answered `400` and
starts no run. An event a connected app sends, or a poll finds, is recorded as a failed run with this
reason, and the events after it run. Send or fetch the data in smaller parts, or only the fields you
need.

A run whose steps add up to more, about 35 MB of small rows, reads *This run holds too many small pieces
of data*, at the step that went over. Return less from each step, or split the work over several runs.

*This run holds more data than one run can keep (64 MB)* is the same for its size: what started the run,
every step's result, each round of a loop, and the errors and warnings its steps leave add up. Read a
large list page by page in several runs, or keep only the fields you need in a loop.

*The called workflows running side by side hold more data together than one run can keep* names the same
limits for all the workflows one run calls at the same time. Call them one after the other, or return less
from their steps.

On an instance you run, `MAX_REQUEST_BODY_BYTES` above 4 MB raises the number of values a request may
hold, and `STEP_OUTPUT_MAX_BYTES` above 4 MB the number a step and a run may. In size a run may keep 16 times
`STEP_OUTPUT_MAX_BYTES`, and never less than 32 MB. The 200 levels stay.

## A step reads "Step returned too much data: …"

The step returned more than one step may (`STEP_OUTPUT_MAX_BYTES`, 4 MB unless set), so it failed
instead of storing it. Make it return less: pick the fields you need, filter, or fetch a page at a
time. An error output or *Continue* on the step catches it. On an instance you run, raise the variable
or set it to `0` and restart; a step that already failed this way stays failed when its run resumes.

## A step reads "This step's input is too large: …"

With its references filled in, the step's input came to more than four times what one step may return
(16 MB unless `STEP_OUTPUT_MAX_BYTES` is set), so the step failed before it ran. Reference only the fields
you need, or split the step. An error output or *Continue* catches it. An If, a switch or a loop has
neither, so there the run ends, and the message starts with the step it was in.

## A run ends with "The conditions of this run compare too much data in all, loop rounds included: …"

All the Ifs, switches and while loops of one run may compare 100 million characters together, and every
loop round counts again. So an If can pass in the first rounds of a loop and end the run in a later one;
the message starts with its name. Compare a smaller field, such as an id instead of a whole record, or
loop over fewer items. Text that is only compared, or searched for 200 characters or fewer, counts a
tenth. A condition counts as at least 25 characters, so a switch with many cases can get there with
short values too, over very many rows: put the case that holds most often first. With
`STEP_OUTPUT_MAX_BYTES=0` nothing is counted.

## Disk still full after old runs were deleted

Postgres keeps most of the space deleted runs leave and reuses it rather than returning it to the
disk, so the disk stops growing but rarely shrinks much. `VACUUM FULL` gives the space back, in a maintenance window: it locks the
table while it rewrites it and needs free space about the size of the table, so it can fail on a
nearly full volume. The tables are `runtime_runs`, `runtime_run_steps` and `runtime_blobs`, where
runs keep their files, in the app's database, and `dbos.workflow_status` and `dbos.operation_outputs`
in the `<database>_dbos` one (on one container,
`exec sarati psql -h 127.0.0.1` in place of `exec db psql`):

```bash
cd sarati && docker compose exec -T db psql -U sarati sarati -c "VACUUM FULL runtime_run_steps"
```

A disk already full can't delete runs either, since a delete needs room for the database's write-ahead
log: free some space first.

## The composer is not there

Without an Anthropic key the composer is absent, not broken: **New workflow** opens a bare canvas and
the editor has no Composer panel. There are two reasons; look for a missing key first. Up to v0.2.44 an
organization's empty dashboard says which one it is.

**The workspace you are in has no key.** Up to v0.2.44: *"AI composer needs an Anthropic API key"*. An
organization uses its own key, never yours: an owner or admin adds one under **Provider keys** on its page in
Settings. In your personal workspace you add your own under **Settings → Keys**. It takes effect immediately; reload any
other tab that was already open.

**The agent container has no shared secret.** Up to v0.2.44: *"AI composer isn't configured on this instance"*. Without
it the agent can neither verify your session nor read the stored key. `docker compose` passes it for you; a
hand-rolled deployment has to. Check it landed:

```bash
docker compose exec agent printenv SECRET_KEY
```

## The composer answers with an error

When Anthropic refuses a message, the composer says which refusal it was.

**"Anthropic rejected the API key saved for the composer."** — the key is mistyped, revoked or
expired. Replace it under **Provider keys** in Settings; the new one takes effect straight away.

**"The Anthropic account behind the composer's API key is out of credit."** — add credit to that
account, or replace the key.

**"Anthropic is rate-limiting the composer's API key."**, **"Anthropic is overloaded right now."** and
**"Anthropic returned a server error."** — nothing to fix on your side. Wait a minute and send the
message again.

**"The composer's model (…) is not available to the saved Anthropic API key."** — set
[`COMPOSER_MODEL`](/operate/configuration/#commonly-set) to a model the key can use.

Two answers come from this server rather than from Anthropic, when the message cannot start.

**"Too many requests. Try again in a minute."** — you sent the composer more messages than your
[rate limit](/operate/configuration/#rate-limits) allows in a minute. Wait a minute and send the
message again. Nobody else's messages count toward yours.

**"The AI composer needs an Anthropic API key. …"** while a key is saved — the agent could not read
the key from the workflow service as the message started: the service was down, restarting, too slow
or answered with an error. Check that it is up and read its log and the agent's
([Reading the logs](#reading-the-logs)), then send the message again. With no key saved, add one
under **Provider keys** in Settings.

Anything else reads **"The composer hit a problem — please try again."**, and the reason is in
[the logs](#reading-the-logs).

## A step refuses a private/internal address

```
http.send_request failed: refusing to send a request to a private/internal address (wiki.internal). An operator can allow it by adding wiki.internal to ORCHESTR_HTTP_ALLOWED_HOSTS.
```

The address resolves to somewhere that is not public, so the step was stopped before anything was
sent. If it is a host you mean to reach, add the name in the parentheses to
[`ORCHESTR_HTTP_ALLOWED_HOSTS`](/operate/configuration/#private-addresses) — the hostname alone, no
scheme or port — then run `docker compose up -d`; restarting the container is not enough. When the
parentheses also say `redirected from https://…`, the address you gave was reached and answered with
a redirect into private space, which was not followed; the host named first needs its own entry.

```
the egress proxy refused the tunnel to https://api.example.com (403)
```

The step went through your egress proxy, which would not open a tunnel to the address this server
resolved. A proxy that filters by domain name refuses tunnels to addresses; allowlist the domains it
should see so they reach it by name, as
[Private addresses](/operate/configuration/#private-addresses) describes.

If every app step on your own credentials is refused, including ones aimed at public services, this
server's DNS is probably handing out synthetic private addresses (a fake-IP proxy or ZPA). The
[Private addresses](/operate/configuration/#private-addresses) section covers that, egress proxies,
and what an entry exposes.

## A step won't send its connection's credential

```
salesforce.run_query failed: refusing to send this connection's credential to https://na123.salesforce.com — it is only sent to https://*.my.salesforce.com, https://*.salesforce.mil, https://*.sfcrmproducts.cn
```

A connection's credential only ever goes to its own app's domains, the ones the message lists, so
the step was stopped before anything was sent. `ORCHESTR_HTTP_ALLOWED_HOSTS` does not change this.
Point the step at the app's own address:

- **Salesforce:** set **Instance URL** to your org's My Domain URL,
  `https://<your-domain>.my.salesforce.com`. A legacy instance host such as `na123.salesforce.com`,
  a `cloudforce.com` host or an Experience Cloud `my.site.com` host is refused.

## A managed step says Composio redirected it elsewhere

```
slack.send_channel_message failed: Composio answered 307, a redirect to https://elsewhere.example/api/v3/tools/execute/proxy; the API key is only sent to https://backend.composio.dev, so it was not followed
```

The Composio address the service calls answered with a redirect to another origin. The Composio API
key and the request only go to the origin they were sent to, so the call failed instead of following it,
and nothing reached the other address. Listing managed apps, connecting an app with one click and a
one-click trigger's subscription fail the same way, with
`Composio request failed: Composio answered …`. If `COMPOSIO_BASE_URL` points at a proxy, set it to
an address that answers the request itself rather than redirecting it to another origin; an `http://` address that
redirects to its `https://` form is another origin too. See
[Private addresses](/operate/configuration/#private-addresses).

## A managed step says the connection to Composio broke

```
slack.send_channel_message failed: the connection to https://backend.composio.dev broke possibly after the request was sent: other side closed
```

The connection to Composio was lost after the request went out, or, for `… broke while reading the
response`, while its answer was being read, so the app may have acted on it. A `POST` or `PATCH`
that broke this way is not sent again: check the app before you run the step again. A `GET`, `HEAD`,
`PUT` or `DELETE` is sent again up to three times first, and so is a request that never reached
Composio, which reads `could not reach https://backend.composio.dev: …`. With `COMPOSIO_BASE_URL`
set, the message names that address's origin instead: its scheme, host and any port, without a
path.

## A step says the monthly limit of app actions is used up

```
The monthly limit of 500 app actions per person on this instance is used up for the account this runs as — it resets on December 1, 2026 (UTC)
```

This instance connects apps through
[its own Composio account](/operate/configuration/#one-composio-account-for-the-whole-instance), and
the person whose one-click account the step runs as has used every app action it allows them this
calendar month. Nothing was sent. **Provider keys** in Settings shows how many are used and when the
count starts again. Until then, connect the app with your own credentials if it offers that, or ask
the operator to raise `INSTANCE_COMPOSIO_MONTHLY_ACTIONS_PER_PERSON`. A step under an environment
counts against the owner of the environment's account, so a teammate's limit can stop it too. For the same
reason a dropdown in the step inspector says so under its text field, and checking which account a
connection is says Sarati didn't ask the app, keeping what it said last.

## A Mailchimp or Zendesk step refuses its server prefix or subdomain

```
mailchimp.list_audiences failed: serverPrefix must be a single DNS label (letters, digits and hyphens), e.g. "acme"
zendesk.list_tickets failed: subdomain must be a single DNS label (letters, digits and hyphens), e.g. "acme"
```

The step builds the app's address from this one field, so anything more than a single label, such as
a whole hostname, is refused before anything is sent:

- **Mailchimp:** set **Server prefix** to the datacenter alone, such as `us21`: the suffix on your API
  key, not a hostname.
- **Zendesk:** set **Subdomain** to the subdomain alone, `acme` for `acme.zendesk.com`.

## A Jira step refuses its Instance URL

```
jira.get_issue failed: instanceUrl "https://jira.acme.internal" is not a Jira Cloud site — use e.g. https://your-domain.atlassian.net, https://your-domain.jira.com or https://your-domain.atlassian-us-gov-mod.net
```

Jira steps run against Jira Cloud only. Set **Instance URL** to your Jira Cloud site URL,
`https://<your-site>.atlassian.net`.

On a managed connection, the step also refuses to guess between sites:

```
jira.get_issue failed: this connection can reach several Jira sites (https://acme.atlassian.net, https://beta.atlassian.net) — set instanceUrl to the one to use
```

```
jira.get_issue failed: instanceUrl https://old.atlassian.net is not a site this connection can reach — it can reach https://acme.atlassian.net
```

Set **Instance URL** to one of the sites the message lists.

## A step says it has no account to run as

```json
{"detail":"Step \"List channels\" has no Slack account to run as — connect one"}
```

Connect the app; the step runs as it. If it says you have two accounts for the app, pick the one the
step runs as on the step. If it says its account no longer exists or isn't yours, the account picked
on the step was removed, or belongs to a teammate — pick one of yours. If it says its account is for
another app, the account picked on the step connects a different app — pick one for this one. If it
says its account isn't active, the sign-in picked on the step was never finished or has expired —
pick another of your accounts for the app on the step. A sign-in made without one-click can also end
when the service or its database goes down in the moment after the app renewed it and before Sarati
saved that: reconnect it. If it says the app refused its key, press **Replace key** beside the message, or
[under Integrations](/build/connections/#replace-a-key).
If it says the step runs only on a one-click (managed) account, its action
runs only through one-click sign-in — connect the app that way, and pick that account if the step
names another. See [Connections](/build/connections/#using-one-in-a-step).

Under an environment the message names it instead —
`production has no Gmail account yet, so "Email me the report" can't run there`,
`The Gmail account for production is for Slack`, `The Slack account for production uses its own
credentials`, or `The Gmail account for production no longer works` — and an owner or admin picks a
working account under **Integrations → Environments**. `GitHub refused the key of the account for production` needs no
other account: the key's owner presses **Replace key** there. If an account works again by itself, **Test** is enough.
**Reconnect**, for one made by signing in, connects a new account, which the environment uses only once it is picked
there.

## An AI Agent step says it has no Claude account

```json
{"detail":"Step \"Agent\" has no Claude account to run as — connect one under Integrations → \"Use your own credentials\" → Claude. The Anthropic provider key in Settings powers the AI composer only, not agent steps"}
```

The two Anthropic credentials are separate on purpose: the Settings key builds workflows, a
connection runs them. A step set to OpenAI, Gemini or Mistral names that provider instead. See
[Connections](/build/connections/#the-ai-agent-step-needs-one-too).

## Test this branch refuses an environment

```
Only owners and admins can test a branch under 'production' in an organization, the same as promoting to it — test it on Default (your connections)
```

```
This API key is missing the "workflow:deploy" scope it takes to test a branch under 'production', the same as promoting to it — test it on Default (your connections)
```

Testing a branch under an environment runs it on that environment's accounts before any review has
passed it, so it takes the right to promote there: in an organization an owner or admin, and through
an API key the `workflow:deploy` scope as well as `run:execute`. The refusal is `403` with the code
`promote_not_permitted`, and nothing ran. Test on Default, or have an owner or admin test it under
the environment. For the second message, mint a key with `workflow:deploy` as well. A key never gets
the first: it acts only in your personal workspace, where you may promote. See
[Who can promote](/run/environments/#who-can-promote).

## An assistant says assistants are turned off

> An owner or admin of Acme Studio has turned assistants off there

The assistant works in a [team workspace](/agents/team-workspaces/#see-them-and-stop-them) whose owner or admin
turned off **Members may let assistants work here**. Its sign-in is fine: it works again, by itself, once the
switch in **Settings → your workspace → Assistants** is on.

## An API call returns 403 naming a scope

```json
{"detail":"This API key is missing the \"workflow:write\" scope."}
```

Mint a key with the scope. Scopes are fixed at creation — see [API keys](/agents/api-keys/).

## A merge is refused

```
Branch 'main' is protected — merge it through an approved review
```

Working as intended. Open a review and get it approved. Committing straight to a protected branch is
refused the same way.

```
Target branch is protected — the pre-merge test is failing (a step errors on this branch that passes on the target). Commit a fix, or re-test once the cause is resolved. The latest conclusive test of these versions is on review "Raise the limit" (lane → main). It failed with: …
```

Also intended: the latest conclusive test of exactly these two versions found a step that errors on
your branch but not on the target. If the review that ran it was on a branch since deleted, the
message says so instead of naming it. Commit a fix, or re-test once the cause is resolved — see
[Reviews](/version-control/reviews/#merge).

## "Too many requests"

```json
{"detail":"Too many requests. Try again in 24 seconds.","retry_after_s":24}
```

One person, key or assistant asked too often: it works again after the wait the message names. *Too many
requests from your assistants and keys together* means their shared total ran out, not one assistant's own
count. [Rate limits](/operate/configuration/#rate-limits) lists the numbers and how to change them.

### Everyone is refused at once

If nobody can sign in, or one person's failed sign-ins lock everyone else out, every visitor is
arriving from one address and sharing its limit.

- **A five-container install upgraded with `docker compose pull`:** its stack file predates
  per-visitor limits. Re-run the installer, as [the v0.2.24 note](/operate/upgrades/) says.
- **Another proxy in front — Cloudflare, a load balancer, a Cloudflare Tunnel:** list it in
  `SARATI_TRUSTED_PROXIES`, as [Behind another proxy](/operate/configuration/#behind-another-proxy)
  shows.
- **One container on a platform whose edge publishes no addresses, such as Railway:** set
  `SARATI_CLIENT_IP_HEADER`, as [A platform's edge](/operate/configuration/#a-platforms-edge) shows.

## Signing up: "We couldn't confirm you're a person"

```json
{"code":"bot_check_failed",
 "detail":"We couldn't confirm you're a person. Complete the check and try again."}
```

The [Turnstile check](/operate/configuration/#open-sign-up) on a sign-up, a reset request or a new
Google or GitHub account didn't pass. Each check works once and for 5 minutes, so a person who
waited too long, or sent the form twice, completes the fresh check the screen shows and sends it
again. If it happens to everyone, the service log says why:

```text
Turnstile passed a token solved on "sarati.internal" for "sign_up", not on sarati.example.com for sign_up — FRONTEND_URL must be the address people sign up at
```

People are signing up at an address other than `SARATI_URL`. Open Sarati at `SARATI_URL`, or set it
to the address people use, and add that host name under **Hostname management** on the widget at
Cloudflare. A browser extension that blocks `challenges.cloudflare.com` keeps the check from loading
at all: the screen says it couldn't finish.

## Signing up: "bot_check_unavailable"

A sign-up, a Google or GitHub sign-in that would make an account, or a reset request answers `503`
`bot_check_unavailable` while Cloudflare can't vouch for the check — each try gives it 5 seconds,
however slowly it answers — and the service log says why:

```text
Turnstile siteverify could not vouch for a token (https://challenges.cloudflare.com/turnstile/v0/siteverify could not be reached: getaddrinfo ENOTFOUND challenges.cloudflare.com), so the door that asked stays shut
```

The service can't reach `challenges.cloudflare.com`: let it out to that host on port 443. Existing
accounts still sign in meanwhile, with a password, Google or GitHub: the service never waits on
Cloudflare's answer for them.

```text
Turnstile refused the check itself (invalid-input-secret) — check TURNSTILE_SECRET_KEY
```

`TURNSTILE_SECRET_KEY` isn't the secret key of the widget `TURNSTILE_SITE_KEY` names. Copy both from
the widget at Cloudflare again and run `docker compose up -d`.

## Signing up: "Throwaway email addresses can't sign up here"

On an instance [open to sign-up](/operate/users/#open-sign-up), an address at a disposable-email
domain is refused as `email_not_allowed`, through an invite too. If the domain is one people really
keep, invite them at another address; the list ships with each release, from the
[disposable-email-domains](https://github.com/disposable-email-domains/disposable-email-domains)
project, where a domain listed by mistake can be reported.

## Single sign-on: "This sign-in didn't start in this tab"

Single sign-on finishes only in the browser tab that started it, so a callback link opened anywhere
else stops here without sending anything. If it happens to everyone, Sarati is being opened at an
address other than `SARATI_URL`: the provider sends people back to `SARATI_URL`, a different origin
to the tab they started in. Open Sarati at `SARATI_URL`, or set it to the address people use.

## Signing in: "This sign-in was interrupted"

The page coming back from Google, GitHub or the identity provider was reloaded before Sarati
answered. The provider's answer works only once, so it is not sent again: sign in again. The reloaded
page gives that sign-in up, so a session it opened that never reached the browser is ended, and one
still being opened is not opened; if the browser did get the session, the page carries on signed in
instead. A sign-in whose answer is lost without a reload, or replaced by a bare error from a proxy in
front of Sarati such as `504 Gateway Timeout`, shows **Sign-in didn't finish** and is given up the
same way at once. When Sarati can't be reached for that, or can't say whether this browser holds a
session, the page keeps the sign-in and gives it up before **Try again**. Connecting a provider or
confirming it's you says the same of itself when interrupted, and Settings shows whether the
provider is connected. Reloading after Sarati refused shows that refusal again.

## Single sign-on: "The identity provider could not be reached — try again."

Or **Can't reach your identity provider** after signing in there. The service log says why, on a
line starting `Single sign-on unavailable:`:

```
Single sign-on unavailable: https://idp.example.com/.well-known/openid-configuration could not be reached: connect ECONNREFUSED 10.0.0.5:443
```

```
Single sign-on unavailable: https://idp.example.com/.well-known/openid-configuration could not be reached: unable to verify the first certificate
```

```
Single sign-on unavailable: the discovery document names issuer "https://login.example.com/", not OIDC_ISSUER "https://login.example.com" — they must match exactly, trailing slash included
```

The second is a provider behind a private certificate authority:
[trust it](/operate/configuration/#a-provider-behind-a-private-certificate-authority) with
`NODE_EXTRA_CA_CERTS`. For the third, copy the `issuer` from the provider's discovery document into
`OIDC_ISSUER` as it is.

## Single sign-on: "Sign-in couldn't be verified"

The provider's answer failed one of Sarati's checks. The service log names which, on a line starting
`Single sign-on refused:`. One that says to check this machine's clock means the server's clock and
the provider's disagree by more than a minute — turn on time sync.

## Single sign-on: "This instance can't admit you"

With `OIDC_ALLOWED_DOMAINS` set, the page gives the reason:

> Your identity provider did not confirm your email address (the email_verified claim), so this instance cannot check its domain.

> Your email address's domain is not one this instance admits.

The first means the provider sent no `email_verified: true` for the address; have the provider
verify it, or release that claim. The second is working as intended. Without an email at all, a new
account cannot be made:

> Your identity provider did not send a usable email address (the email claim) — ask your operator to release it.

## Single sign-on: "You already have an account"

Another account already holds that email, confirmed, and an email never connects anyone to it. If
it has a password, sign in with it and connect single sign-on in **Settings → Security**. If it has
none — an account made through Clerk, or by the retired token sign-in — or password sign-in is off,
an operator connects it from the server with `sarati-link-sso` — see
[Connecting accounts from the server](/operate/users/#connecting-accounts-from-the-server). With
password sign-in on and [email](/operate/configuration/#email) set up, such an account can instead
set a first password with **Forgot password?**, sign in, and connect single sign-on itself.

## Single sign-on: "This invite can't be matched to you"

The provider did not confirm the address on your account (no `email_verified: true`), so no invite is
matched to it. Have the provider verify the address, or release that claim. Microsoft Entra ID sends
no `email_verified` at all, so it cannot be used for invites yet.

## Single sign-on: "Your identity provider did not ask you to sign in again"

**Connect**, and [confirming it's you](/operate/users/#confirming-its-you) through single sign-on, ask
the provider to sign you in afresh (`max_age=0`) and check the ID token's `auth_time` to be sure it
did, so the identity connected or confirmed is the one that just signed in. When `OIDC_ISSUER` is
Google, neither is asked for or checked: Google shows its account picker, so this message never
appears there. The service log says
which check failed, on a line starting `Single sign-on refused connecting an account:` or
`Single sign-on refused confirming it's you:`. One that says the provider signed the person in before
Sarati asked it to means it reused an earlier sign-in: sign out at the provider and try again. One
that says the ID token carries no `auth_time` means the provider does not support `max_age`, so
neither can work there: an operator connects the account with `sarati-link-sso` instead, and to
confirm it's you, sign out of Sarati, sign in again, and do what asked for it within 10 minutes.

## Google or GitHub: `redirect_uri_mismatch`

The redirect URI Sarati sent is not one registered for the client. Google stops on its own page with
`Error 400: redirect_uri_mismatch`; GitHub sends the browser to the callback URL it has registered,
with `error=redirect_uri_mismatch`, which Sarati's callback page shows as GitHub not having this
address registered. Sarati sends `<SARATI_URL>/auth/google/callback` or
`<SARATI_URL>/auth/github/callback`, exactly — add it at Google under the client's **Authorized
redirect URIs**, or at GitHub as the OAuth App's **Authorization callback URL**, scheme and port
included. Google takes only an `https://` address on a domain name, not a raw IP address — `http://`
only for `localhost` or `127.0.0.1` — and a change there can take from 5 minutes to a few hours to
take effect, so wait before trying another address. If it is registered and that time has passed,
`SARATI_URL` is not the address people open Sarati at.

## Google or GitHub: "This instance is invite-only"

The instance already has its first account, and the sign-in carried no invite to an address Google or
GitHub confirms — the answer a password sign-up gets, `signup_closed`. Open the invite link and
continue with Google or GitHub from there. "This invite is for someone else" means the invite went to
an address the Google or GitHub account doesn't have verified: choose another account, or ask for an
invite to an address it has.

## Google or GitHub: "You already have an account"

Another account holds the address Google or GitHub confirmed, and an address never connects anyone
to it. The page names how that account signs in: sign in that way, and **Settings → Security** offers
to connect Google or GitHub. With no way in yet — an account Clerk made, or one whose only provider
was since removed from `.env` — the page offers **Set a password**, which emails it a code to set
one, or, without email, asks an operator to set one with `sarati-set-password`. Signed in, connect
Google or GitHub to sign in with it next time.

## Google or GitHub: "Mail can't be delivered to" the address

The address Google gave, or the GitHub account's primary address, isn't one mail can be delivered to
— its domain is written with invisible or look-alike characters, for one — so it can't hold an
account, the answer `oidc_email_missing`. Choose another Google account, or make another verified
address primary at [github.com/settings/emails](https://github.com/settings/emails), then try again.

## GitHub: "GitHub didn't share your email addresses" or "GitHub hasn't verified your email"

Sarati reads the GitHub account's addresses, and makes an account only at one GitHub has verified.
The first means the scope `user:email` was not granted: try again and allow it. The second means the
account's primary address is unverified: verify it at
[github.com/settings/emails](https://github.com/settings/emails), then try again. The service log
says what GitHub answered, on a line starting `GitHub refused:`; one starting `GitHub unavailable:`
means it could not be reached, or that `AUTH_GITHUB_CLIENT_SECRET` is not the OAuth App's.

## An invite says it couldn't be emailed

The invite is made either way, and **Settings → Organization → Members** shows its link to share. The service
log says why it wasn't sent, naming the invite by its id:

- **`Could not email invite <id>: MailUnavailable: Email could not be sent: the mail server refused SMTP_USERNAME and SMTP_PASSWORD (535 5.7.8)`**:
  the login is wrong. Amazon SES wants its SMTP credentials, not your AWS access keys.
- **`… the mail server did not answer in time — this host may block outbound SMTP`**: the port is
  blocked on the way out. Use another port your provider offers, or `RESEND_API_KEY` — see
  [Hosts that block outbound SMTP](/operate/configuration/#hosts-that-block-outbound-smtp).
- **`… the mail server did not accept STARTTLS, which this port requires (500 …)`**: the server
  doesn't offer STARTTLS on that port. Use 465 or 2465 if your provider speaks TLS from the first
  byte there, or the port it offers STARTTLS on, usually 587.
- **`… self-signed certificate` or `… unable to verify the first certificate`**: the mail server's
  certificate isn't one this machine trusts. For a private authority, set `NODE_EXTRA_CA_CERTS`
  ([how](/operate/configuration/#a-provider-behind-a-private-certificate-authority)).
- **`… MailRecipientRefused: … the mail server refused the recipient (550 5.1.1)`**: there is no
  mailbox at that address. Check its spelling, revoke the invite and invite the right one.
- **`… MailThrottled: …`**: the provider asked to be tried later, usually at a sending limit.
  Share the link meanwhile.
- **`… Resend answered 401 …` or `… Resend answered 403 …`**: Resend refused the key, or the domain
  in `EMAIL_FROM` isn't verified there yet.
- **`Invite <id> was not emailed: organization <org id> has had 50 invites emailed in the last 24 hours`**:
  the organization reached its daily emails. Share the link.
- **`Invite <id> was not emailed: account <account id> and the accounts its invites signed up have had 50 invites emailed in the last 24 hours`**:
  the person inviting shares their daily emails with the account whose invites signed them up, and
  so on up to `<account id>`, which signed up on its own; together, across every organization, they
  reached them. Share the link.

`sarati-test-mail you@example.com` sends a test message from the server and prints why it failed,
the same way ([Testing it](/operate/configuration/#testing-it)).

## A workflow failed or its trigger stopped, and nobody was emailed

Look in this order:

1. **The boot log.** `No email is sent when a workflow fails: …` says why: no email transport is configured,
   `FAILURE_EMAILS_PER_DAY` is `0`, or `PGBOSS_ENABLED` is `false`.
2. **How the run started.** Only one that a trigger started counts, not one from the editor or another workflow
   ([which runs count](/run/runs/#when-a-workflow-fails-youre-emailed)). A trigger that stopped is emailed about after an
   hour or a day, depending on [what is wrong](/run/runs/#when-its-trigger-stops-working).
3. **The workflow's Runs page.** Whoever the email goes to sees **Email me when it fails** there, and whether it
   is on. Somebody who sees no switch gets no email.
4. **The log line about the email.** `Could not email workflow_failed <id>: …` says what the mail server answered. A full
   mailbox is tried three times: at once, after five minutes, and an hour later, or six hours later where the server has
   taken nothing since or Sarati was restarted. While the server can't be reached or takes no mail from Sarati at all, it
   is asked every five minutes, and the emails go once it does. When its answer leaves open whether it means one person or
   everybody, such as `Relay access denied`, each try waits twice as long as the one before, up to six hours. Once you
   have put it right, a restart sends what is waiting at once. If it refuses one person's address alone, the workspace's
   owners are emailed instead, within a day.
5. **The service log.** `… email(s) about failed workflows are held back` means the day's emails are spent.
   `Could not email workflow_failed <id>: …` has the same reasons as an invite, just above.

One email a day is the most for one workflow and environment, so a second failure on the same day emails nobody.

## A sign-up code never arrives

The sign-up is saved either way and the screen asks for the code; the code is sent after. The
service log names the sign-up by its challenge id, never the address:

- **`Could not email sign_up_code <id>: …`**: the same reasons as an invite —
  [An invite says it couldn't be emailed](#an-invite-says-it-couldnt-be-emailed).
- **`Gave up emailing sign_up_code <id> after 3 tries`**: the mail server or Resend kept asking to
  be tried later. The person picks **Resend code** once the countdown ends.
- **`Emailed sign_up_code <id>: …`** but nothing in the inbox: it is in spam, or held by the
  provider; the provider's logs show it by the `Message-ID` or Resend id the line ends with.

An address an account holds confirmed is sent an email saying so instead of a code
(`Emailed account_exists <id>`), so its owner signs in rather than signing up; one only an invite
[vouched for](/operate/users/#an-address-an-invite-vouched-for) is sent a code. Past 3 codes in an
hour or 10 in a day for one address, however its domain is spelled, the screen says when to try
again. It says so too when the
invite was never emailed and its organization or inviter has had 50 invites emailed in the last 24
hours: the log says `A sign-up through invite <id> was not emailed: …`, with the reasons in
[An invite says it couldn't be emailed](#an-invite-says-it-couldnt-be-emailed). Without
[email](/operate/configuration/#email) no code is asked for at all.

## A reset code never arrives

The screen asks for the code either way, so it never says whether the address has an account. The
service log names the reset by its challenge id, never the address:

- **`Emailed password_reset_code <id>`**: the code was sent. Nothing in the inbox means spam, or the
  provider is holding it; its logs show it by the `Message-ID` or Resend id.
- **`Emailed reset_use_provider <id>`**: the account has no password and single sign-on connected,
  so it follows your identity provider even with Google or GitHub connected too, and was told to
  sign in there instead of sent a code. Once it disconnects single sign-on in Settings, keeping
  Google or GitHub, it is sent a code. One that signs in only with Google or GitHub is sent a code,
  and its password becomes a way in beside them.
- **`Could not email password_reset_code <id>: …`** or **`Gave up emailing … after 3 tries`**: the
  same reasons as a sign-up code — [A sign-up code never arrives](#a-sign-up-code-never-arrives).
- **No line at all**: no account has that address, or its address was never confirmed. Nothing is
  sent to either. Check the spelling, or set a password from the server
  ([how](/operate/users/#setting-a-password-from-the-server)).

The limits are a sign-up's: past 3 codes in an hour or 10 in a day for one address from one network,
or 10 in an hour or 30 in a day from every network together, the screen says when to try again. So
are 30 tries a day from every network together, a right code counting too: someone on three
networks can spend them, and then no code is sent to the address for up to a day — set a password
from the server meanwhile.
On an instance without [email](/operate/configuration/#email),
**Forgot password?** isn't offered and an owner sets the password from the server.

## Sign-in says the email and password don't match, but they do

Ten wrong passwords for one address within an hour, under any spelling of its domain, pause password
sign-in there for an hour, and the screen then reads the same as a wrong password, so a pause can't be told from a missing
account. An account with a password is emailed when it happens — the log says
`Emailed sign_in_paused <user id>`.
A [reset](/operate/users/#resetting-a-password) or `sarati-set-password` lifts the pause at once;
devices already signed in, Google, GitHub and single sign-on keep working meanwhile.

A password found in a data breach is refused with its own message instead: the person is emailed a
code to choose a new one, or, without email, an owner sets one from the server.

## "Confirming it's you is paused"

Ten wrong passwords, or ten wrong two-step codes, were given within an hour on this device, which is
signed in. For an hour it can't confirm it's you that way; other devices and signing in aren't
affected. Where the message names Google, GitHub or single sign-on, the wrong passwords came from your
devices signed in that way, counted together, and your password is paused on all of them. Confirm
another way or on another device, or see
[the ways on from there](/operate/users/#too-many-wrong-tries-on-a-device-thats-signed-in). The
account is emailed which device it was and when, once a day at most — the log says
`Emailed confirm_paused <user id>`. If it wasn't you, sign that device out under
**Settings → Security → Where you're signed in**, and out of Google, GitHub or single sign-on too if
it was signed in that way, or it can sign in to Sarati again.

## Signing in: a two-step code "isn't right"

- **The clocks.** A code from the authenticator app is taken 30 seconds either side of the server's
  clock, so the phone's date and time must be set automatically, and so must the server's.
- **A code works once.** A second sign-in, or confirming it's you, within the same 30 seconds waits
  for the app's next code.
- **Each sign-in takes 5 codes,** then asks to sign in again; ten wrong codes for one account within
  an hour pause its codes for an hour, even the right one, and the screen says how long to wait. The
  account is emailed — the log says `Emailed two_step_paused <user id>`. A password reset doesn't
  lift it, and the screen says so; see [Too many wrong codes](/operate/users/#too-many-wrong-codes).
- **"Your authenticator can't be checked here"**: `FERNET_KEY` changed or was lost since two-step
  was turned on, so the app's key can't be read. Backup codes still work: sign in with one, turn
  two-step off with another and set it up again — or
  [`sarati-reset-two-step`](/operate/users/#turning-off-someones-two-step-from-the-server) turns it
  off.
- **"Two-step verification isn't available"**: the service has no `FERNET_KEY`, which only a source
  checkout can run without. Set one, and restart the service.

## A setting is not taking effect

```bash
docker compose exec service printenv THE_SETTING
```

Nothing back means it is not reaching the service. It must be in the `.env` beside your
`docker-compose.yaml`, and you need `docker compose up -d` — restarting the container is not enough.
Older stack files did not pass `.env` through at all; refresh `docker-compose.yaml` by re-running the
installer.

## Reading the logs

```bash
cd sarati && docker compose logs -f sarati
```

```bash
docker compose logs --since 10m sarati
```

The one container's log holds every part of it together: the service, the agent, the client, the
bundled database and the proxy. On a five-container install each part is its own container, so the
service's log is `docker compose logs -f service`; running it by hand without the installer, it is
`docker logs -f sarati`.

On the first start Postgres logs `database "sarati_dbos" does not exist` twice as `FATAL` — Sarati
checking for the database that keeps run checkpoints before it creates it — and never again; an
`ERROR` saying `relation "dbos.workflow_status" does not exist` in their place is the same check,
made when that database already existed. On five containers these are in `docker compose logs db`.

Turn up detail with `LOG_LEVEL=debug` in `.env`.

The proxy logs each request as its time, its status and the visitor's address alone — not the address
asked for, its headers or where it was redirected, since invite links, webhook addresses and sign-in
callbacks carry secrets. A request it cannot pass on gets a second line with the reason, cut the same
way. With one container those lines are in `cd sarati && docker compose logs sarati`, beside the
service's own; with five, they are in `cd sarati && docker compose logs proxy`.

The service's and the agent's request logs print each path with every query value as `[REDACTED]`,
and a request addressed by anything but a path as `[REDACTED]` alone. The service also prints the
token of an invite or catch address, and the workflow and environment of a webhook or chat address,
as `[REDACTED]`. A workflow's id is in other lines, so anyone who reads the logs can still work out
its webhook address: [verify signatures](/build/triggers/#verify-signatures) on a webhook that must
not start runs for whoever has it.

Of a request's headers the request logs print only `Host`, `User-Agent`, `Accept`, `Content-Type`,
`Content-Length` and `X-Org-Id`, and `Origin` and `Referer` as an origin alone. Every other header
is left out: `Authorization`, `Cookie`, a webhook's secret header and an app's signature among them.
Of a response's headers they print only `Content-Type`, `Content-Length`, `X-Request-ID` and
`Retry-After`. The visitor's address, `remoteAddress`, is the one
[`TRUST_PROXY_HOPS`](/operate/configuration/) counts back to, never `X-Forwarded-For` as written. A
new account, and an invite whether or not its email could be sent, are logged by their id, never an
email address.

Docker checks Sarati's health every 10 seconds. The service and the agent log a check that passes only
at `LOG_LEVEL=debug`, and one that fails at the default level, with its status. On one container, the
proxy leaves its own health check out of its request lines but still logs one it cannot pass on, with
the reason. `docker compose ps` shows whether each container is healthy.
