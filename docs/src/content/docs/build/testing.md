---
title: Test as you build
description: Run one step, or the whole workflow, before anything is live.
---

## One step

Open a step and click **Test this step**. It runs with its current inputs and shows the real
output.

Two things follow:

- You see whether the step actually works, with real data, before wiring anything after it.
- Its fields become available to [later steps](/build/data/).

If the step uses data from an earlier step that has none yet, nothing is sent. Sarati names the
earlier step and asks: test that one first, or choose **Run with empty values**. For the trigger's
data, load or paste a [sample event](/build/triggers/#sample-event). Testing an AI Agent asks the
same, also for what its tools use.

The inspector shows **Input** and **Output** tabs, so you can see what the step received as well as
what it returned.

<img class="shot shot-dark" src="/shots/step-inspector-dark.webp" alt="A step tested on its own, showing its real output." />
<img class="shot shot-light" src="/shots/step-inspector-light.webp" alt="A step tested on its own, showing its real output." />

## The whole workflow

Two buttons run the workflow you are editing, top to bottom. Both run your unsaved editor state —
neither touches the version that is live in production.

**Dry run** shows what the workflow would do without doing the parts that change anything:

- Reads run for real. A `GET` reaches the real system with your real credentials.
- Writes are not sent. A step that would `POST`, `PUT`, `PATCH` or `DELETE` stops there and lists the
  call it would have made.
- Waits are skipped: a delay does not delay, and an approval is not waited for.
- Steps on a [managed connection](/build/connections/) are not run at all.
- Every step still decides the account it runs as, and a step with none to run as stops the run
  there, as it would a real one — a step on a managed connection included.
- An AI Agent step still calls its model; the tools it picks follow the same rules.

The rule is the HTTP method, not the intent. A search an API exposes as `POST` is withheld, and a
`GET` that changes something is sent. A step after a withheld one gets nothing from it, so a dry run
proves less the more of a workflow hangs on its writes.

**Run** does all of it for real: messages sent, data written, approvals waited for.

**From v0.2.46 on**, a workflow started by a webhook, a chat, another workflow or an app starts here with the
[sample event](/build/triggers/#sample-event) you gave its trigger, and the result says so. Without one it
starts with an empty event, as it always did before. The trigger can also hold the event of your last run,
which may be a customer's: only **Test this step** uses that one, until you press **Use for Run** beside it.

**From v0.2.47 on**, a workflow you start from a template on the dashboard asks first, the first time you press
**Run**. A window says what the run will do, for example add a row to a sheet and send a message to a channel. It
asks for what is still missing, one thing after another: an app to connect, the sheet, the channel. What you pick
is written into the step, and stays there when you close the window. Nothing runs until you press **Run now**. If
a field is empty that the window doesn't ask for, **Run** stays grey, and the line beside **Save** names it.
**Run** and **Dry run** start with the template's example, unless you gave the trigger a sample event.

Some templates can make the sheet they need: **Make a sheet for me** puts one in your own Google Drive, with its
headings, and chooses it. That happens when you press it, before the run. With a one-click Google connection it uses
two actions.

When such a run has ended, sentences say what it did, for example *Added a row to Website leads*, with a link to that
sheet, and what comes next. If a step failed, they say which one and why, and what was done before it. Another run does
that again. **What each step returned** opens the data.

A run that completes although a round of a [loop](/build/steps/#a-loops-list) failed says how many did, for
example *Completed, but 1 round of "Each order" failed*.

Both land in [run history](/run/runs/#dry-runs), where a dry run is marked as one.

## Testing a change against what is live

When a change is up for review, the review panel can run **both** versions and compare their
output field by field, so you can see what the change actually does before approving it. See
[Reviews](/version-control/reviews/).
