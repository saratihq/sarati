---
title: The canvas
description: Add steps, wire them, and handle errors per step.
---

The canvas is the editor. Open a workflow and click its newest version, or create a new one. From v0.2.46 on, that
version has an **Open in the editor** button.

Every new workflow starts with a **Trigger** step already placed. It is the one way in: to start the workflow
another way, [change what kind it is](/build/triggers/). Don't delete it. Without it nothing but you starts the
workflow, and the catalog has no other. **Undo** brings it back, and so does an earlier version.

<img class="shot shot-dark" src="/shots/canvas-dark.webp" alt="The canvas with a trigger step wired to an action." />
<img class="shot shot-light" src="/shots/canvas-light.webp" alt="The canvas with a trigger step wired to an action." />

## Add and wire

**+ Add step** opens the catalog. Picking a step drops it on the canvas and wires it to the step
you had selected.

To wire by hand, drag from one step's output port to another's input port. Drag a card to move its step.
**Delete** removes the selected step or wire.

A step with several wires into it runs once. It waits until every step before it has run or been
skipped, and runs if at least one wire was taken. So a step wired straight from the trigger always runs,
even with a second wire from behind an **If** that went the other way. Only a failure can keep it from
starting: see [When a step fails](#when-a-step-fails).

Some steps belong to another one, and a wire from the trigger as well doesn't change that. The steps of a
loop run only in its rounds, an agent's tools only when the agent calls them, and the steps of an error
output only after that failure. Saving warns you about such a wire: remove it. To run the step at the start
too, connect the trigger to a copy of it.

A step without a wire to it runs at the start of every run. **From v0.2.46 on**, the editor
[warns you](#warnings) about one, once the trigger is connected to another step. To start several steps at once,
connect the trigger to each.

A step can use what another one returned only if it waits for it. **From v0.2.46 on**, the editor warns you about one that
doesn't, and names the wire to draw. That isn't always a wire to the step itself: one straight to a step behind an
**If** would make it run whichever way the **If** goes, so the warning names the **If**. Where the step you use has an
error output, it can name a second wire, from the end of that path, so that a failure skips nothing.

With a loop inside another, a wire from the outer loop straight to a step of the inner one isn't
followed: that step runs only in the inner loop's rounds. The editor [warns you](#warnings) about it.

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
the steps that should handle the failure. They run *instead of* the normal path, never both. Then the
run goes on: steps beside the failed one run, and a loop goes on with its next item. A run whose
failures were all handled ends as completed.

Where a step has none of these:

- **Loop** — set the steps inside it to *Continue* or give them an error output, and it goes on with the
  next item.
- **An agent's tool** — the agent reads the error and decides what to do next.
- **Wait for event** — nobody answering in time isn't a failure. The run goes on without an answer.

### Go on after a failure

Lead a wire from the step that handles the failure back to the normal path:

```
Get price ─────────────► Update sheet ──► Send mail
    └── error ──► Alert ───┘
```

"Update sheet" and "Send mail" then run either way: after "Get price", or after "Alert" when it failed.
Without the wire from "Alert" they are skipped.

A failed step has no values. If "Update sheet" asks for the price it fails too, unless the reference
[says what to use instead](/build/data/#when-there-is-no-value): `{{get_price.price ?? "none"}}`. Why the step failed is in
`{{get_price.error.message}}`.

**A step with several wires waits for all of them**, also when nothing fails. Here "Update sheet" runs
after three days, in every run:

```
Start ──► Get price ────────────────────────────► Update sheet
  └─────► Wait 3 days ──► Get stock ── error ──► Alert ──┘
```

To run it without that wait, lead the wire from "Alert" to a copy of "Update sheet".

In the same way, a step that handles the failures of two others runs once, when both are done. If one of
them comes after a long **Wait**, the other's failure is told only then. Give each its own copy.

### Where an error output can't lead

The editor [warns you](#warnings) about each of these, or saving refuses it, and either says what to change.
Publishing, restoring or promoting a version warns you again about most of them. With some of them a run ends once
any error output of that workflow has handled a failure. The warning then says so.

- **Into a loop, or out of one.** A step can't handle failures both inside a loop and outside it: the wire
  isn't followed. Nor can it handle those of two loops: saving refuses that. Give each loop its own copy of
  the step.
- **To an agent's tool.** That wire isn't followed either. An AI Agent in a loop, or on an error output,
  can't use a step of the flow around it as its tool: give it a copy.
- **Back to the failed step, or to one before it.** Saving mostly refuses this. To try a step again, use
  *Retry on failure*.

## Warnings

While you edit, Sarati checks what a run would trip over: a reference to a step that is gone, a wire nothing
follows, a step that waits longer than you'd think. It asks a moment after you stop typing, and nothing is saved.

- Under the step's card, a few words in amber, such as *Value may be missing*.
- On top of the step's settings, the whole sentence, with what to change.
- Beside the save button, how many there are and at which steps. Press it to open the first.

A warning never stops you from saving. It goes once the step is right. When Sarati can't be asked, say while you
are offline, the save tells you instead.

## Save

The save button names where the version is going: **Save new version** on `main`, **Save to
&lt;branch&gt;** when you are on a branch, with the header reading *"what you save stays on this branch, and
what is live doesn't change"*.

If nothing changed, no version is created — Sarati compares the content, not the file.

See [Save, version, publish](/version-control/save-version-publish/).

### Edits you have not saved

They are kept as a draft in this browser, and offered when you open the workflow again: **Continue
draft** or **Start fresh**. The draft stays when a save fails after you left, or when your session
ends. Each tab keeps its own. It goes once nothing is unsaved, or when the workflow is deleted.

**From v0.2.46 on**, workflows you never saved stand on the dashboard, one line each: click one to go on with it, or
its bin to delete it. **New workflow** always opens an empty canvas, and each unsaved workflow has its own conversation
with the composer. Up to v0.2.44, **New workflow** asks about the newest of them first, and **Start fresh** deletes it.

Edits you made on a branch, or starting from an older version, are offered only when you open that
branch or that version again. If the branch has been deleted since, they are offered on main.

A draft is not a version, and no other browser or device sees it. If someone saved a newer version
since, saving the draft asks before it merges the two.

Signing out deletes your drafts from this browser. If you have any, Sarati names the workflows and
asks first. Deleting your account deletes them too.

When your session ends by itself, or is signed out from another device, the drafts stay. No other
account is offered them, but somebody who uses the same browser and knows where to look can read
them.
