---
title: The canvas
description: Add steps, wire them, and handle errors per step.
---

The canvas is the editor. Open a workflow and click its newest version, or create a new one.

Every new workflow starts with a **Trigger** step already placed. It is the one way in: to start the workflow
another way, [change what kind it is](/build/triggers/). Don't delete it. Without it nothing but you starts the
workflow, and the catalog has no other. **Undo** brings it back, and so does an earlier version.

<img class="shot shot-dark" src="/shots/canvas-dark.webp" alt="The canvas with a trigger step wired to an action." />
<img class="shot shot-light" src="/shots/canvas-light.webp" alt="The canvas with a trigger step wired to an action." />

## Add and wire

**+ Add step** opens the catalog. Picking a step drops it on the canvas and wires it to the step
you had selected.

To wire by hand, drag from one step's output port to another's input port.

```
Drag cards to rearrange · drag port → port to wire steps · Delete removes a selected step or wire
```

A step with several wires into it runs once. It waits until every step before it has run or been
skipped, and runs if at least one wire was taken. So a step wired straight from the trigger always runs,
even with a second wire from behind an **If** that went the other way. Only a failure can keep it from
starting: see [When a step fails](#when-a-step-fails).

Some steps belong to another one, and a wire from the trigger as well doesn't change that. The steps of a
loop run only in its rounds, an agent's tools only when the agent calls them, and the steps of an error
output only after that failure.

With a loop inside another, a wire from the outer loop straight to a step of the inner one isn't
followed: that step runs only in the inner loop's rounds. Saving warns you about it.

Select several steps to move them together: hold Shift and drag a box around them, or click each one
with ⌘ held (Ctrl on Windows and Linux).

Moving a step is presentation, not history: it creates no version. **Undo** still takes a move back,
like an edit, and steps you moved together go back together.

## Use the keyboard

Tab to a step, then:

| Key | What it does |
|---|---|
| Enter or Space | Opens the step's settings, with focus in them. |
| Escape | Closes the settings and goes back to the step. |
| ⌘ Enter (Ctrl Enter on Windows and Linux) | Adds the step to the ones selected. |
| Arrow keys | Move the step, and the ones selected with it. Hold Shift for bigger moves. |
| Delete or Backspace | Removes the step, and the ones selected with it. |

Tab reaches the wires too: Delete or Backspace removes the one you are on.

## Rename a step

Click the step's title in the inspector. The rename is tracked as a rename: the step keeps its
identity, so a diff shows "renamed", not "deleted and added".

## When a step fails

What a step offers depends on what it does:

| Step | On failure | Retry on failure | Error output |
|---|---|---|---|
| App step, **Code**, **AI Agent** | yes | yes | yes |
| **Call workflow** | yes | no | yes |
| **If**, **Switch**, **Loop**, **Wait**, **Wait for event** | no | no | no |
| Any step used as an agent's tool | no | no | no |

The first two are in the step's inspector.

**On failure**

| Option | What happens |
|---|---|
| Stop the run | The run stops at this step. The default. |
| Continue — skip this step's error | The run carries on to the next step. |

**Retry on failure** — how many tries the step gets in all. `1` means run once and do not retry; `3` means
up to two more after the first one fails. An **AI Agent** gets as many for each call to the model, and
tools it already used don't run again. A called workflow isn't run again as a whole, because it may
already have sent something: set the retry on its own steps.

For anything more than skip-or-stop, give the step an **error output**: drag from its error port to
the steps that should handle the failure. The error lane runs *instead of* the normal path, never
both: steps already running finish, but no other step starts any more, on any branch.

An error lane has steps of its own. A wire from it back to the normal path isn't followed, and one step
can't handle failures both inside a loop and outside it. An AI Agent in an error lane or a loop can't use
a step of the flow around it as its tool: give it a copy. Saving warns you about all of these.

Where a step has none of these:

- **Loop** — set the steps inside it to *Continue*, and it goes on with the next item.
- **An agent's tool** — the agent reads the error and decides what to do next.
- **Wait for event** — nobody answering in time isn't a failure. The run goes on without an answer.

### What a coming version changes

Today the run ends once an error lane is done. In a coming version it goes on after that, as after any
other step. Nothing changes until then, and nothing for a workflow in which only the lane runs after the
failed step.

Where something does change, publishing tells you the worst of it for each error output, and what to do.
Repair that, publish again, and you read the next. Whoever runs the instance can
[list everything at once](/operate/upgrades/#error-outputs-in-a-coming-version). What you change now works
the same in both versions.

In these drawings "Get price" fails, and "Alert" is on its error output.

**A later step reads what the failed one never gave.** "Log" runs after "Alert", asks for the price and
fails too, so the run ends as failed:

```
Get price ────────────────────► Log
    └── error ──► Alert ─────────┘
```

Give the reference a fallback: `{{get_price.price ?? "none"}}`. What stands after `??` is used when there
is no value, and that works today already. Put a space on each side of `??`, and a text in double quotes.
Or remove the wire from "Alert" to "Log".

**A step that handles the failure no longer does.** "Alert" is inside a loop that "Get price" isn't in, so
it can't be reached from there, and the run ends as failed:

```
Get stock ── error ──► Each order ── each ──► Alert
    └──► Get price ── error ────────────────────┘
```

The same goes for a step outside the loop the failed one is in, and for an agent's tool. Give "Get price"
its own copy of "Alert".

**A step beside the failed one runs as well.** Today the failure can cut "Update sheet" off:

```
Start ──► Get price ── error ──► Alert
  └─────► Update sheet
```

If it should run, there is nothing to do. If not, lead a wire from "Get price" to "Update sheet": it then
runs only when "Get price" succeeded.

**A wire back to the normal path is followed.** It is ignored today:

```
Get price ─────────────► Update sheet ──► Send mail
    └── error ──► Alert ───┘
```

"Update sheet" and "Send mail" then run after "Alert". If they shouldn't, remove the wire.

**A loop goes on with its next round.** Today the first failure ends the run, even when it is handled:

```
Each order ── each ──► Get price ── error ──► Alert
    └── done ──► Send report
```

The other orders are then worked through, and "Send report" runs. There is nothing to repair.

**A step that handles two failures waits for both.** It runs once, when both steps are done. If one of
them comes after a long **Wait**, the other's failure is told only then:

```
Start ──► Get price ── error ────────────────────► Alert
  └─────► Wait 3 days ──► Get stock ── error ────────┘
```

Give each of the two its own copy of "Alert".

## Save

The save button names where the version is going: **Save new version** on `main`, **Save to
&lt;branch&gt;** when you are on a branch, with the header reading *"saves commit to this branch, the
live workflow is untouched"*.

If nothing changed, no version is created — Sarati compares the content, not the file.

See [Save, version, publish](/version-control/save-version-publish/).

### Edits you have not saved

They are kept as a draft in this browser, and offered when you open the workflow again: **Continue
draft** or **Start fresh**. The draft stays when a save fails after you left, or when your session
ends. Each tab keeps its own. It goes once nothing is unsaved, or when the workflow is deleted.

Edits you made on a branch, or starting from an older version, are offered only when you open that
branch or that version again.

A draft is not a version, and no other browser or device sees it. If someone saved a newer version
since, saving the draft asks before it merges the two.

Signing out deletes your drafts from this browser. If you have any, Sarati names the workflows and
asks first. Deleting your account deletes them too.

When your session ends by itself, or is signed out from another device, the drafts stay. No other
account is offered them, but somebody who uses the same browser and knows where to look can read
them.
