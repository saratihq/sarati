---
title: Save, version, publish
description: Saving is not deploying. The one rule to get right.
---

**Saving creates a version. It does not change what is running.**

Releasing is a separate, deliberate act: **Promote** (or **Publish**, which is promote-to-production).

## What saving does

`Save new version` commits your canvas as a new, immutable version at the head of the current
branch.

If nothing actually changed, no version is created. Sarati compares content, so re-saving an
untouched workflow — or one you edited and put back — is a no-op.

## The one exception

The **first** version of a brand-new workflow goes live in production immediately. A workflow that
could not run until you found a second button would be a worse product.

Except for a [member](/operate/users/#roles) of a shared organization: their new workflow is
saved, not live, and an owner or admin publishes it — the same as any other change to what runs.

A new workflow created over the API with `live: false` (`POST /api/deploy`) is saved as a draft
whoever creates it, and goes live only when it is published.

Every version after that one waits for you.

## Reading the state

The workflow overview shows both facts at once:

- The version feed, newest first, with `LATEST` on the branch head.
- The runtime rail: **Live on Sarati v2**, or **Off** while the workflow is [switched off](#switching-a-workflow-off).

<img class="shot shot-dark" src="/shots/overview-dark.webp" alt="The workflow overview: version feed on the left, live version and trigger state on the right." />
<img class="shot shot-light" src="/shots/overview-light.webp" alt="The workflow overview: version feed on the left, live version and trigger state on the right." />

When the head is ahead of what is live, the trigger card says so outright: *Live — the newest version
isn't published yet.*

When latest is ahead of live, you have saved work that is not released. That is a normal state, not
a warning.

## A worked example

| Moment | Latest on main | Live in production |
|---|---|---|
| First save of a new workflow | v1 | v1 |
| Save a change on a branch | v1 | v1 |
| Merge that branch into main | **v2** | v1 |
| Publish v2 | v2 | **v2** |

Merging is not deploying. A merge moves the branch head; the environment pointer stays where it is
until you move it.

## Publishing

**Promote** on a version moves an environment's pointer to it.

Nothing is copied and the version does not change — an environment is a pointer at a version. See
[Runs](/run/runs/) for what happens to work already in flight.

**From v0.2.43 on**, publishing also names each step that can't run there: one the environment's
[one-click account](/run/environments/#connections-belong-to-the-environment) can't carry out, or a loop without a list
to go through. The version is live all the same.

Its trigger is set up at the same time. If the trigger can't listen, the message says so and why; the
version is live all the same. See [Changing a live app trigger](/build/triggers/#changing-a-live-app-trigger).

**From v0.2.46 on**, the **Publish** and **Promote** windows also
[set the accounts](/run/environments/#connections-belong-to-the-environment) the version needs and the environment
doesn't have yet.

## Switching a workflow off

The **On** switch at the top of a workflow's page stops it without taking anything back. It is one switch for all
environments, and the versions that are live stay where they are. A question comes first: it names the workflows
that are on and call this one, and says how many runs are under way and how many events are thrown away.

While a workflow is off:

- **Nothing starts it.** Its schedule and its app triggers start no runs, and what comes in isn't run. A webhook
  and a chat answer `404` with *This workflow is switched off.* A **Call workflow** step, your AI assistant and the API are
  told the same, and no failed run can be [run again](/run/runs/#running-a-failed-run-again).
- **Runs under way finish,** and so do the calls they had already made to other workflows. To stop one,
  [cancel it](/run/runs/#cancelling). Events that [wait for room](/build/triggers/#events-that-wait-for-room) are thrown
  away.
- **You can still work on it.** Running it by hand, dry runs, testing a branch, saving and publishing go on as before.
  Publishing leaves it off: *Published v5, still off.*

Switching it on again sets up its triggers as publishing does, on the versions that are live by then. If one can't
listen, the message says so. A schedule goes on with its next time; it doesn't catch up on those it missed.

Whoever may [promote](/run/environments/#who-can-promote) may switch: in an organization an owner or admin, and an API
key with `workflow:deploy`. The trigger card says since when it is off and who did it. There is no switch where running
it by hand is the only way it starts.

Over the API, the first call says what switching off would do, and the second does it:

```
GET /api/workflows/<id>/switch
{"runs_under_way":1,"waiting_events":0,"callers":[{"workflow_id":"…","workflow_name":"Order paid"}]}

PUT /api/workflows/<id>/switch
{"on":false}
```

The switch holds what is live. Sending a workflow of your own to `POST /api/runs/from-ir` still runs what you send,
because that is you running it by hand.

## Getting back to a known-good version

Two different moves. Both work on a protected branch — protection must never leave you unable to
recover.

**Put an older version live.** Promote it. The pointer moves; history is untouched.

```
live_version: 7  →  promote v1  →  live_version: 1
```

**Bring an older version back as the current one.** Open it from the workflow's page and press
**Save v1 as the newest**, without changing anything. This writes a *new* version at the branch head
carrying the old content — history moves forward, never backwards, and the live pointer does not move
on its own. On a protected branch the button goes off as soon as you edit: an edit needs a review.

If somebody saved a newer version after you opened this one, nothing is written. You read who saved
what, then open theirs, or stay and save yours again on top of it.

Over the API it is called a rollback:

```
POST /api/workflows/<id>/versions/1/rollback?branch=main
{"base_version_id":"<the newest version you saw>","commit_message":"Back to v1"}

{"status":"rolled_back","new_version_number":7,"rolled_back_to":1,"version":{…}}
```

Both fields are optional. With `base_version_id`, a branch that has moved on answers
`409 branch_moved` and names its newest version, who saved it and with what message. Without it, the
rollback goes on top of whatever is there. `version` is the saved version, as a commit answers it.

Rolling back to a version whose content the head already holds writes nothing — the head stays put:

```
POST /api/workflows/<id>/versions/5/rollback?branch=main
{"status":"no_changes","new_version_number":7,"rolled_back_to":5,"no_changes":true,"version":{…}}
```

A version left behind by a deleted branch is never rolled back onto another branch — that would land
work nobody merged. It is refused with `409 version_orphaned`.

The `branch` matters: version numbers are per branch, so a bare number that exists on several
branches is refused rather than guessed.

> Version 1 is ambiguous: version numbers are per-branch and this one exists on
> evening-recap, main, more-stories… Pass `branch`, or reference the version by id.

After a rollback the head is the restored content but production is still where it was. Promote the
new version when you want it live.
