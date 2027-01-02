---
title: Runs
description: What ran, on which version, and what each step produced.
---

**Runs** lists a workflow's 50 newest runs, newest first. **From v0.2.38 on**, in a team workspace that
is everyone's, a trigger's included, with what each step returned, for anyone in the workspace to
open, and **Runs I started** leaves only your own: those you ran yourself, not the ones a trigger you
set up started. An API key or a connected agent lists and opens only the runs of the person it belongs
to.

| Column | |
|---|---|
| Status | Running, Waiting, Completed, Failed or Cancelled. Over the API a failed run is `error`. |
| Source | What started it — webhook, schedule, manual, chat. **From v0.2.38 on** also who, when a teammate did. |
| Environment | Which environment's pointer was used. |
| Version | The exact version that ran. |
| Started · Duration | |
| Error | The failure, when there was one. |

Every run records the version it executed, so a run from last week is still explainable after the
workflow has moved on.

<img class="shot shot-dark" src="/shots/run-detail-dark.webp" alt="A completed run opened: its step by name, how long it took, and the output it returned." />
<img class="shot shot-light" src="/shots/run-detail-light.webp" alt="A completed run opened: its step by name, how long it took, and the output it returned." />

## One run

Click a row for its step log: each step, its status, how long it took, and what it returned. The run
id is at the bottom.

**From v0.2.40 on**, a step shows by its name, the one it had when the run started, and **Output** beside
it opens all it returned. An output of more than 16,000 characters isn't kept whole: you see its start,
and how much was cut. A run from before the upgrade still shows its steps by their ids.
A character the history can't keep, such as half an emoji or a NUL, shows as `�`. The next step still gets
what the app sent. In what a person, a connected agent or your own program with an API key sends to Sarati,
such as the input it starts a run with, that character becomes `�` at once, so the first step gets `�` too.

**From v0.2.46 on**, a **Loop** is one row with how many rounds it had and how many failed. Open it for its
rounds, 50 at a time: those that failed come first, each with the step and its reason, then those that wait or have
a warning. Beside its number a round says what it worked on: the item itself if that is a text or a number, else its
name, title, email, subject, number or id. A loop of more than 50 rounds has a field that finds a round by its number
or that word. When a failure in a round ended the run, the run says on top which step it was, in which round, and why.

Sarati reads the count and the words back from what the run kept. Where it can't, the rounds have their numbers only,
and the count is of those in which a step ran. That is so for a loop that repeats until something is true, and it can
be for one over a very long list in a workflow that another workflow called.

**From v0.2.41 on**, a run that an API key or a connected agent started says so under its source, for example
*by your key Nightly* or *by Ada’s assistant Claude Code*. `GET /api/runs` gives it as `started_by`. A run from before
the upgrade says only whose it is.

While a run is still going the list refreshes on its own and stops once everything has settled.

Link straight to a run by adding `?run=<run-id>` to the Runs URL. **From v0.2.38 on**, one older
than the 50 listed opens above the list, and one that has been deleted says it is gone.

**From v0.2.38 on**, `GET /api/runs` gives each run an `id` as well as its `run_id`. Use the `id` to
open, cancel or answer a teammate's run; a `run_id` finds only your own. `started_by=me` lists only the
runs you started, and `run=<id or run_id>` only that one.

**From v0.2.40 on**, each step in `GET /api/runs/<run-id>` carries its `name` and `has_output`. Add
`?step_outputs=false` to leave out everything the steps returned, and read one step's with
`GET /api/runs/<run-id>/step-output?step_key=<step_key>`. A failed step's error stays, and it can
quote what an app answered.

**From v0.2.46 on**, `loop_names` in `GET /api/runs/<run-id>` names the loops its steps ran in, by id. A round is in
a step's `step_key`, counted from 0: `each#811/send` ran in round 812 of the loop `each`. `POST
/api/runs/<run-id>/loop-rounds` with `{"loop": "each"}` answers how many `rounds` that loop has, or `null` where that
isn't known. Add `"rounds": [811]`, 100 at most, for the `words` of those rounds, and `"text": "ana@"` for all the
rounds `found` whose word holds it. For a loop inside another, `loop` is the whole path: `each#811/line`. A round in
which no step ran leaves no step behind, so `loops_ended` lists the loops known to have gone through all their rounds,
by that same path. For one that isn't listed the steps don't show it: it may still go on, or was cut off, or its last
rounds had nothing to run.

## Dry runs

A [dry run](/build/testing/#the-whole-workflow) is listed with the rest, as **Dry run** rather than
Completed — it sent nothing, so it never reads as a run that did. Open it and each step it did not
carry out says what it did instead:

```
Post summary   Not sent — would call POST https://slack.com/api/chat.postMessage
Pause          Wait skipped — 48h 0m
Approve        Not waited for — a dry run does not pause for an event
```

Over the API the run carries `dry_run: true`, and each such step's output carries `withheld`:
`write`, `managed_step`, `account`, `delay` or `wait`. `account` is a step that needs an account in a
dry run whose key or assistant may not use any.

## Durability

Runs are durable. If the engine is killed or redeployed mid-flight, the run resumes when it comes
back instead of being orphaned.

A run v0.2.25 or later started resumes where it was, parallel branches included: no step that had
finished runs again, except in a workflow it was calling, which runs again from its start if the call
had not finished: a **Wait** in it starts over and waits its full time again. A step of it that was cut off,
and that it doesn't come to this time, says so and has no end time. The exception is a run v0.2.24 or earlier started that resuming could leave with a
step's result or a decision in the wrong place. As it resumes it ends in `error` with a message saying
why, each ending "so it can't be resumed safely — run it again.":

- **"This run had already run steps side by side when it stopped…"** — it had run steps in parallel
  branches, or steps that start at the same time, even if they had all finished.
- **"This run's AI Agent step was refused a sub-workflow call before it stopped…"** — the step asked
  to call a workflow once the run had made 64 such calls, some of them inside the workflows it
  called, and carried on without it. Resuming would not count those again, so it could make the call
  it was refused.
- **"This run's history can't be matched to its workflow…"** — what it recorded does not fit its
  workflow, so there is no telling whether resuming it is safe.

None of its steps runs again, its waits leave the inbox, and a decision it had not taken yet is
recorded on its wait, with who made it, but not applied. Each step it had under way ends in `error`
saying *Stopped when the service did — the run can't be resumed safely*, and none of them is named
as the step that failed. Run the workflow again. A run that stopped before any of this resumes as
usual; [Upgrades](/operate/upgrades/#upgrade) says how to list the runs v0.2.24 or earlier started
that would end this way.

When the service stops, for a restart or an upgrade, it finishes the steps it is working on, for up to
8 seconds, and begins no others. A step that takes longer runs again at the next start.

Killing the service outright during a ten-second HTTP step:

```
21:46:13  run starts, step in flight
21:46:17  docker compose kill service     ← SIGKILL, run still "running"
21:46:33  service healthy again
21:46:43  run completed
```

No intervention, no retry by hand. The run picks up and finishes.

### A step that takes the service down

A step can end the whole service, for example by asking for more data than the server has memory for. The
service starts again and runs the step again. If it has gone down three times while the same step was
running, the step isn't tried a fourth time. It fails with this message, which an error output or
*Continue* catches, and the runs beside it go on:

*The service stopped unexpectedly 3 times while this step was running, so it was not tried again. Another step may have been the cause.*

A step that was running beside it all three times fails with it, since the service can't tell the two
apart. A short step does too, if it begins each time together with one that ends the service at once.

In a loop, each round runs the same step again. Once one round of it has been given up, a later round is
given up the first time the service stops while it runs. No further round is started in that run, and each
fails with a message that says so:

- after three stops in a row that each cost the step a round, when no round of it has ended by itself in
  between. A step that takes the service down in every round does so five times at most in one run.
- after ten such stops in all, for a step that does it only in some rounds. That is twelve times at most.

Rounds or calls that run at the same time, and are lost in the same stop, count once.

A loop that runs beside such a step can lose the rounds that were running when the service went down. Its
other rounds go on, unless three stops cost it rounds with none ending in between, or ten did in all. The
first happens to a loop whose rounds take longer than the other step takes to stop the service. The next
run of the workflow counts from the beginning.

A step that waits, for an approval, on a **Wait** step or for its next try, is never given up this way. A
restart, an upgrade and a start that fails, because the port is in use for example, don't count. In a
workflow another one calls, only the step inside it counts. An **AI Agent**'s count starts again each time
the model has answered or a tool has returned.

A service that stands still for about three minutes, without answering anything, ends itself so that it is
started again. What it was running then counts in the same way.

A run stays on the version it started with. Promoting a new version does not move work already in
flight.

## When a step fails

The run ends in `error` and both the run and the failing step carry the reason:

```
run status : error
run error  : http.send_request failed: HTTP 500
step boom  : error — http.send_request failed: HTTP 500
```

**From v0.2.46 on**, [**Run again**](#running-a-failed-run-again) goes on from the step that failed. To need it less
often, decide beforehand what a failure does:

- **Per step** — set *Retry on failure* attempts above 1 in the step's inspector. An **AI Agent** asks
  the model again only when that can help: the vendor was too busy, had a fault of its own or didn't
  answer. A wrong key or an unknown model fails the step at once.
- **Per step** — set *On failure* to *Continue*, or give the step an
  [error output](/build/canvas/#when-a-step-fails), so one failure does not end the run. In **Runs**, that step reads
  *Failed, and the run went on.* in grey. Only a step that ended the run is red.
- **Per run** — fire the trigger again. Send an `Idempotency-Key` header if a duplicate would
  matter.

[Not every step has the first two](/build/canvas/#when-a-step-fails).

## Running a failed run again

**From v0.2.46 on**, open a failed run and press **Run again**. A new run goes on from the step that failed: what the
earlier one finished isn't done again, and the steps behind it get its results. The two runs link to each other. A
cancelled run in which a step had failed can be run again too, once no step of it is still working.

If an app refused your key, [replace it](/build/connections/#replace-a-key) first: **Replace key** is at the step that
failed, and **Run again** stands under the steps. The new run goes on with the new key. Where that one may be another
account's, the dialog says so: what is done was done with the old key, and only **From the beginning** does it again with
the new one.

The dialog names what is done and stays so, and warns of what may happen twice:

- **A step that may have worked.** *Slack didn't answer, but it may have worked. Look there first.* A step whose app
  clearly refused it isn't named: nothing was done. A request that got no answer goes out with the same
  `Idempotency-Key` again, as long as nothing in it changed. An app that knows the header then does it once; an app
  connected with one click doesn't get it. A run that failed before the upgrade says it of every step that failed.
- **A step that returned [more than one step may](#limits).** It worked, and it runs again. Let it return less first:
  pick the fields you need, or fetch a page at a time.
- **A called workflow** starts over, with the steps of it that were done.

A step that failed and led on, by its error output or by *Continue*, stays failed. The dialog says so, and says when it
may have worked. A step that worked but returned [more than a run may hold](#limits) counts as done, but no run
can go on after it: only **From the beginning** is left.

**From the beginning** runs every step again, with the event the first run had. It asks once more, and names what
happens twice.

What is live now counts:

- **The live version** goes on. A step that was changed since and is done keeps its old result; an added one runs.
  An approval is asked again when a step behind it was changed, or uses a variable that has another value now. Where the
  live version can't go on from there, for example because the loop or the AI Agent it stopped in was changed, or because
  a step that failed would now lead another way, past steps that are done, the dialog says why and offers the version
  the run had. Choosing that one, when it isn't live any more, takes the right to promote to the environment.
- **Variables** have the value of today in the steps still to run, and the dialog names those that were changed. A loop
  that had begun goes on over the same list. An **AI Agent** that had begun can't go on once a variable it uses was
  changed. What a called workflow reads is compared once the first run had called it. Before that, it reads its
  variables as it is called, like in any run, and nobody is asked again.
- **The limits** count anew.
- **An answer is given once.** A chat visitor or a caller who already had one gets no second.

The new run is listed with what started the first one, and with who pressed the button, when a teammate did. A run can
be run again once. If the new one fails or is cancelled, go on from there: it knows what all the runs before it did. Only
a new run that stopped before it began a step itself gives the button back to the first, and links to it.

Not every failed run has the button. In its place it says why: its data isn't stored (a finished run is kept
[14 days](#how-long-runs-are-kept)), it isn't certain which steps are done, its environment was deleted, its
workflow is [switched off](/version-control/save-version-publish/#switching-a-workflow-off), or it uses the accounts of
the person who started it, and only they can. A run another workflow called is run again with the one that
called it. Whoever may not edit the workflow sees no button, and neither has a dry run or a review's test.

Over the API, `GET /api/runs/<id>/again` says what running it again would do, and `POST` to the same address starts it,
with the `version_id` and the `variables` of one version in that answer, and `from`: `failure` or `beginning`. It answers
`201` with the new `run_id`, or `409` with the code `run_again_already` and the `run_id` of the run there is, or with
`run_again_variables_changed` when other variables than those have a new value by now: ask again what it would do. A
`500` with the code `run_again_not_started` means that no run was started. After any other `500` one may have been: `POST`
again, which never starts a second one. Keys and connected agents of a team workspace can't do either.

## Cancelling

**From v0.2.45 on**, press **Cancel** on a running or waiting run in the workflow's **Runs**, or **Cancel run** once it
is open. A question says first what the run has already done, because that stays done. Anyone who may edit workflows in
the workspace can cancel any run of them, a run that waits for an approval too. Someone who can only view can't.

Over the API:

```bash
curl -X POST http://localhost:8080/api/runs/<run-id>/cancel
```

Idempotent — cancelling an already-finished run is not an error, and answers with the status it
finished in.

The run is listed as **Cancelled** at once, and no further step starts. A step already making its
call finishes, because a request that has gone out can't be taken back, and that includes the HTTP
client retrying that one request. An AI Agent stops before its next tool, and what its tools have done so far stays done. The step's own retry setting makes no further attempt, a step waiting
for its next one ends within about ten seconds, and nothing after it starts. A caller still waiting on
the run's answer gets `409` with the code `run_cancelled`.

In **Runs**, each step the cancel stopped says *Cancelled*. Over the API it has the status `error`,
with `cancelled: true` and the error *Cancelled before it finished*, and `failed_node_id` doesn't name it.

Every wait or delay the run is parked on ends, and a decision someone sent that the run had not yet
taken is dropped. One the run had already taken stands, and its wait records who made it. On a durable run
(the default) that can take up to about ten seconds, so a delay with less than that left simply runs
out. A run v0.2.24 or earlier started is slower to stop: there a delay of a minute or less runs out
first.
On a run that isn't durable (`DBOS_ENABLED=false`, or a dry run) it ends at once. A workflow the run
is calling is cancelled with it, and no further step of it starts.

If the engine can't be told of a durable run's cancel, the cancel answers `500` and changes nothing,
so it is safe to try again.

A run that another run's step started can't be cancelled on its own (`409`, code `called_run`).
Cancel the run that called it.

## Limits

A run runs within its workspace's limits on steps, loop rounds and time in flight, and a workspace
within its limits on runs at once — [Run limits](/operate/configuration/#run-limits) lists them. A run
past one ends in `error`, reading *Run limit reached:*, naming the limit and the variable that raises
it, and its step that would have crossed it reads the same. A workflow the run called reads that the
run that called it reached the limit, since its steps and time count toward that run's. A caller waiting on its answer gets `422`
with the code `run_limit_reached`, the `limit` it reached and its `max`. A run the workspace has no
room for is never recorded: its caller gets `429` with the code `workspace_run_limit` and a
`Retry-After` header. An event an app sends [waits for room](/build/triggers/#events-that-wait-for-room) instead.

A run keeps its data in memory until it ends, also while it waits, and all unfinished runs of the instance
share one maximum (`UNFINISHED_RUNS_MAX_BYTES`), of which one workspace may hold half. A new run past it is
refused the same way. For runs that wait long, start with an id or a link and fetch the data after the wait.

A step may return at most 4 MB of data, measured as the JSON it is stored as
(`STEP_OUTPUT_MAX_BYTES`). A step returning more fails with
*Step returned too much data: more than 4 MB…*, which an error output or *Continue* catches, and an AI
Agent's tool hands back to the model. Return less: pick the fields you need, filter, or fetch a page
at a time. All the results one AI Agent step gets from its tools share the same 4 MB: one that no longer
fits is left out, and the model reads that the call was made and its result left out.

A step may take in four times that, 16 MB, counted once its references are filled in. A text named ten
times counts ten times. A step given more fails before it runs, with *This step's input is too large:
more than 16 MB…*, which is caught the same way and is not repeated by *Retry on failure*. Neither is a
step whose app answers through Composio with too much: the same call brings the same answer, and a
change it made may already be done.

The Ifs, switches and while loops of one run may compare 100 million characters in all, with every loop
round counted again; text that is only compared, or searched for 200 characters or fewer, counts a
tenth. A condition counts as at least 25, and as more when its own text and what it compares come to
more. A thousand orders each looked up in a text of 150 KB come to 15 million, and 250,000 rows through
a switch of ten short cases to 63 million at most. Past 100 million the run ends with *The conditions of
this run compare too much data in all, loop rounds included…*, naming the step it was in. A workflow the
run calls has a count of its own.

The 16 MB a step may take in work a little differently in three steps. All cases of one **Switch** share
them, and so do both sides of an **If**; a side that is nothing but one reference doesn't count. A
**Code** step is given everything the steps before it returned, 32 MB at most.

These have limits too:

| What | At most |
|---|---|
| A text or JSON response a step reads from another service | four times `STEP_OUTPUT_MAX_BYTES`, 16 MB unless set, and 1 MB more through Composio |
| A file a step reads, makes or downloads | 25 MB |
| How deep a run's data or a step's output is nested | 200 levels |
| What one run keeps in all: what started it, every result, each loop round, errors and warnings | 16 times `STEP_OUTPUT_MAX_BYTES` and never less than 32 MB, so 64 MB unless set; or about 450,000 short rows, whichever comes first. Many tiny values [count for more](/operate/troubleshooting/) |
| What all workflows a run has called may keep together, while they are in progress at the same moment | as much as one run; one after the other, each has its own |
| Tests of a single step at once, in one workspace | 20, or `WORKSPACE_MAX_RUNNING_RUNS` where that is lower; one more is refused until one finishes |
| Warnings a step keeps | the first 20, each up to 200 characters, and how many more there were |
| A password **Generate Password** makes | 4,096 characters |
| The margin of a QR code | 100 modules |
| A PDF a step makes | 10,000 pages |

A run whose data is over the limit when it starts is refused: a webhook, form or chat call is answered
`400`, and an agent or the API gets the same sentence as an error. An item a trigger finds itself, or an
event from a connected app, becomes a failed run with the reason, and the trigger goes on with the next.
A step over one fails like any other. An error output or *Continue* catches it; an If, a switch or a
loop has neither, so there the run ends, once the steps running beside it are done. *Retry on failure*
doesn't try data again that is too large or nested too deeply for the run: it would be refused again.

Once a run holds the most it may, a further step with *Continue* still does its work, such as sending a
mail, and is then marked failed. In a loop that can go on for many rounds before the run ends, so keep
less from each step there instead of relying on *Continue*.

[Workflow size](/operate/configuration/#workflow-size) lists how many steps, connections and cases a
workflow may have, and how long names and keys may be. Running a change to a larger one before you save
it is refused too.

### Built-in steps

Each of these steps also has 512 MB of memory and a maximum time, and only a few run at once on the
whole install:

| Steps | Time | At once | Waits up to |
|---|---|---|---|
| **Replace**, **Find** and **Find All** with **Use regular expression** on; those and **Split** on very long text; **Remove HTML Tags**, **Extract from HTML**, **HTML to Markdown**, **Markdown to HTML**, **Run JSONata Query**, **Convert XML to JSON**, **Convert JSON to XML**, **Text to QR Code**, **Generate RSA Signature** | 5 seconds | 2 | 60 seconds |
| **Convert Excel to CSV** and every PDF step | 60 seconds | 1 | 120 seconds |

- **Markdown to HTML** needs the most memory. A document of small tables with one row works up to about
  75 KB, and a page of mixed content up to about 160 KB, or less when two large ones run at once. Fewer,
  larger tables need far less.
- They start a little later than other steps, by about a twentieth of a second, or a tenth for a PDF. You
  notice it in a loop over thousands of items.
- A step that waited too long fails with *Too many steps like this one are running. Try again in a moment.*
- A step over one of its own limits fails with a message that says which. *Retry on failure*, where it is
  on, does try it again, with the full time for each try.
- A very large PNG may not fit into a PDF: one of 24 megapixels does, one of 48 does not. A JPEG of that
  size does.

## When a workflow fails, you're emailed

Where Sarati is [set up to send email](/operate/configuration/#email), whoever made a workflow is emailed
when a run of it that a trigger started fails: a webhook, a schedule, an app's trigger or a public chat. The
email names the workflow, the environment, the time and the step, and links to the run. It never holds
the error, which can contain what the run was given.

- **Not for every run.** A run you start yourself, run again or a program starts, a dry run, and a run another workflow called
  email nobody. A failure the workflow handles, with an error output or *Continue*, is not a failed run. A run that failed
  before its first step counts after ten minutes, since the same event delivered again starts it anew.
- **At most one a day** for each workflow and environment, saying how often it has failed since the first time. After
  the third they come once a week. A workflow that hasn't failed for 7 days starts over.
- **Nobody gets more than 5 in 24 hours**, and the instance sends 20 at most
  ([`FAILURE_EMAILS_PER_DAY`](/operate/configuration/#emails-about-failed-workflows)). The others wait and
  go once there is room, if the workflow failed again in the last 24 hours. A first failure goes before a repeat, and
  whoever has had the fewest that day goes first.
- **If its maker can't be emailed**, the workspace's owners are, three of them at a time, and the email says why: when the maker left
  the workspace, never confirmed their address, or their mail server refuses it. **Settings → Preferences** then tells the
  maker so. Once they change the address, or enter a code Sarati emailed to it, the emails go to them again; until then
  they are tried once a week beside the owners, so a refusal put right at the mail server ends by itself.

Turn them off for one workflow with **Email me when it fails** on its **Runs** page, which the email
links to and only the people it goes to see. Turn them off for all of them in **Settings → Preferences**. When a maker turns
them off, nobody else is emailed instead.

### When its trigger stops working

The same people are emailed when a workflow's trigger stops working in an environment, since no run is
there to fail then. The email says since when, and what puts it right:

| What is wrong | When it is emailed |
|---|---|
| The environment's account is gone or no longer active, and the trigger starts nothing | After an hour |
| The account of a one-click trigger is no longer active, and its app has sent nothing since | After an hour |
| Composio has paused a one-click trigger whose account still works | After an hour |
| The live version can't run | After an hour |
| The app says no to the trigger, or it can't be set up as it is | After an hour of tries |
| The app doesn't answer, is out of order or asks for fewer requests | Once no check has worked for 24 hours |

- **Not for every trigger that starts nothing.** One whose environment was never given an account and one that waits
  for other runs to finish email nobody, and neither does one event that couldn't start a run.
- **It shares the pace and the switches above.** If runs of the workflow failed there too, one email says both. A trigger
  that stays broken is told of again a day later, and once a week after the third email.
- **Sarati can't see an app that stops sending.** A webhook somebody deleted at the app looks like one that has nothing
  to say.
- **Calls with a wrong signature show and email nothing**, even if every call is turned away for it: anybody who knows
  the address can send such calls. If a webhook starts no runs, compare its secret with the one at the app.

The button opens the workflow's overview at its **Trigger** card, which gives the reason in full. The email leaves
it out, as it can contain what the app answered.

## How long runs are kept

A finished run is deleted 14 days after it finishes, with its steps, the files they stored and its
durable record (`RUN_HISTORY_MAX_AGE_HOURS`, in hours; `0` keeps every run).

- A run still running or waiting — on an approval, a **Wait**, or a workflow it calls — is never
  deleted, however old.
- Each person's latest completed run of a workflow, which the editor shows as sample data and
  **Test this branch** sends as its trigger, keeps its history, and so do the two runs an open
  review's last test shows.
- A review's test verdicts are kept, so the merge gate reads them whatever was deleted.
- A deleted run's link opens nothing.

## When a worker dies

Durable resume covers a worker that comes back. A worker that does not come back would otherwise
leave runs stuck `running` forever, so a reaper sweeps at boot and every five minutes. At boot it
first ends, in `error`, every run that can't survive a restart — a dry run, a run that ran while DBOS
was off, a run whose start was not yet saved to DBOS, or any run when the service starts again with
DBOS off — that was running or waiting when the service stopped. Each pass then stops a run running here
past the time its limits give it, as a cancel would stop it, reading *Run limit reached:*. Then it
moves to a terminal `error`:

- a run in flight for longer than `RUN_MAX_DURATION_SECONDS` since it started or last resumed from a
  wait, that this instance is not running and can't resume. Time a run spends parked — on an
  approval, or on a **Wait** longer than a minute — never counts. A shorter **Wait** sleeps in flight
  and does count, and so does a **Wait** inside a called sub-workflow, against the run that called it;
- a run whose approval window has passed, or whose **Wait** step is past its wake by that long, with
  no decision on its way to it;
- a run holding a decision whose wait is past its window by `RUN_MAX_DURATION_SECONDS`, when this
  instance can no longer resume it to take the decision. Its error reads *Decided, but the run could
  not resume to take the decision — run it again*, and the wait they decided shows them, as
  *Resolved by …*.

A run with a decision on its way that can still resume is left to take it. Set
`RUN_MAX_DURATION_SECONDS=0` to turn off these three; a run past its time limit is still stopped,
and a run a restart cut off is still ended.

## Nothing here yet

An empty list means nothing has fired. Check that a version is live in the environment you are
firing at — a webhook URL for an environment with nothing live answers `404 Webhook not found`. Check too that the
workflow isn't [switched off](/version-control/save-version-publish/#switching-a-workflow-off).
