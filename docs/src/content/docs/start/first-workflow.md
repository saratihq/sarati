---
title: Your first workflow
description: Build a workflow, run it, then branch it, review it and merge it.
---

Twelve minutes, no accounts to connect. You will build a workflow, fire it, change it on a branch,
review the change, and merge it.

Follow it on [your own install](/start/install/) or on [try.sarati.io](https://try.sarati.io), our
free demo. The demo supplies no AI model (AI steps need your own provider key), allows 50 app actions
a month on one-click connections, and keeps no backups. This guide needs none of the three.

**From v0.2.40 on**, you can see where this leads first: while your personal workspace is empty, its
dashboard offers **Open the example**, a small workflow that opens on the canvas unsaved. Press **Save** to
keep it, and it comes with a change waiting in review: run it, click **Review the change**, approve it and
merge it. It is under **Help** as well, wherever you are.

## 1. Create your account

- **Your own install:** open <http://localhost:8080>. The first account is the owner; everyone after
  joins by invite ([single sign-on](/operate/users/#single-sign-on) admits people differently).
- **try.sarati.io:** [sign up](https://try.sarati.io/signup). You get a workspace of your own.

## 2. New workflow

Click **New workflow**. You land on the canvas with a **Trigger** step already placed.

<img class="shot shot-dark" src="/shots/canvas-dark.webp" alt="The canvas with a trigger step and one action wired to it." />
<img class="shot shot-light" src="/shots/canvas-light.webp" alt="The canvas with a trigger step and one action wired to it." />

## 3. Add a step

Click **+ Add step**, search `hacker`, and pick **Fetch Top Stories**.

It needs no account: it runs in-process with no credentials. The new step wires itself to the trigger.

<img class="shot shot-dark" src="/shots/catalog-dark.webp" alt="The step catalog open beside the canvas, with a search box and the control steps first." />
<img class="shot shot-light" src="/shots/catalog-light.webp" alt="The step catalog open beside the canvas, with a search box and the control steps first." />

## 4. Test it before it exists anywhere

Click the step, then **Test this step**. Real Hacker News data comes back.

<img class="shot shot-dark" src="/shots/step-inspector-dark.webp" alt="The step inspector showing real Hacker News output captured from a test run." />
<img class="shot shot-light" src="/shots/step-inspector-light.webp" alt="The step inspector showing real Hacker News output captured from a test run." />

Testing a single step costs nothing and needs no save. The output is captured so later steps can
pick fields from it.

## 5. Make it fire on a webhook

Click the **Trigger** step → **Change** → **Incoming webhook**.

## 6. Name it and save

Rename the workflow to `Daily digest`, then **Save**.

> "Daily digest" v1 is on main and live — later saves wait until you publish them

Saving is a commit. The first version of a new workflow goes live on production immediately; every
version after this one needs an explicit publish. In a shared organization, a member's new workflow
is only saved — an owner or admin publishes it.

## 7. Fire it

Click the **Trigger** step and copy the webhook URL. It starts with your Sarati's address,
`http://localhost:8080` or `https://try.sarati.io`. Then:

```bash
curl -X POST '<webhook URL>' \
  -H 'Content-Type: application/json' \
  -d '{"source":"terminal"}'
```

```json
{"status":"accepted","fired":1,"run_id":"13000cf9-…","run_ids":["13000cf9-…"]}
```

The webhook accepts and returns a run id. It does not wait for the workflow to finish.

## 8. See the run

Go back to the workflow with the arrow at the top left, and open **Runs**. One row:
`Completed · WEBHOOK · PRODUCTION · v1 · 1.6s`. Click it to see each step,
and **Output** beside a step for what it returned.

<img class="shot shot-dark" src="/shots/run-detail-dark.webp" alt="A completed run opened: its step by name, how long it took, and the output it returned." />
<img class="shot shot-light" src="/shots/run-detail-light.webp" alt="A completed run opened: its step by name, how long it took, and the output it returned." />

That is the whole build-and-run loop. The rest is what makes it safe to change.

## 9. Branch it

Click **Daily digest** at the top to go back to the workflow. Click the branch selector (**main**) →
**New branch**, type `more-stories`, click **Create**.

The view switches to the branch and tells you where it came from:

> "more-stories" starts from main v1. What you change here stays on this branch until you merge it.

## 10. Change one field

Click **Open in the editor**. Open **Fetch Top Stories**, set
**Number of stories** to `25`, and **Save to more-stories**.

> **v1 saved on "more-stories"**\
> It stays on this branch until you merge it into main

That is the branch's *own* v1. Main still has its v1, and production is untouched.

## 11. Read the diff

Go back to the workflow, click **Compare**, then click the changed step. One field differs:

| Step | Field | Before | After |
|---|---|---|---|
| Fetch Top Stories | `parameters.limit` | `10` | `25` |

A field, not a wall of text. Two people editing different fields of the same step do not conflict.

<img class="shot shot-dark" src="/shots/compare-dark.webp" alt="Compare showing base and head side by side with one modified step." />
<img class="shot shot-light" src="/shots/compare-light.webp" alt="Compare showing base and head side by side with one modified step." />

## 12. Protect main

Go back to the workflow, open the branch selector, and click the lock beside **main**.

Now try **Merge into main** on `more-stories`:

> Branch 'main' is protected — merge it through an approved review

And try editing main directly: pick **main** in the branch selector and click its **v1** card. **Save new
version** is switched off, and the editor says why:

> main is protected · start a branch and open a review to change it

There is no way around it.

## 13. Open a review, approve, merge

Back on the `more-stories` branch, click **New review**, give it a title, **Create review**. Open
**DETAILS** — the diff is right there, `1 change — main v1 → more-stories v1`.

<video class="shot shot-dark" src="/shots/review-merge-dark.webm" poster="/shots/review-merge-poster-dark.webp" width="1280" height="800" autoplay loop muted playsinline aria-label="A review showing the field-level diff, then approving it and merging."></video>
<video class="shot shot-light" src="/shots/review-merge-light.webm" poster="/shots/review-merge-poster-light.webp" width="1280" height="800" autoplay loop muted playsinline aria-label="A review showing the field-level diff, then approving it and merging."></video>

<img class="shot shot-dark" src="/shots/review-diff-dark.webp" alt="An open review showing the field-level diff, the test-this-branch panel, and the approve controls." />
<img class="shot shot-light" src="/shots/review-diff-light.webp" alt="An open review showing the field-level diff, the test-this-branch panel, and the approve controls." />

**Approve**, then **Merge**.

Working alone, you can approve your own review, otherwise you could never merge. Once somebody else in
the workspace can approve it, they have to.

## 14. Merging is not deploying

Main is now on v2. Production is still on v1, and the trigger says so:

> Live — the newest version isn't published yet

Click **Publish v2**. It shows what production will start doing; confirm it, then fire the webhook again.
The step fetches 25 stories this time. **Runs** shows only the start of an output this long.

| | Latest on main | Live in production |
|---|---|---|
| after the merge | v2 | v1 |
| after publishing | v2 | v2 |

## What you just did

Built a workflow, ran it, changed it without touching what was running, proved the change in a
diff, and released it deliberately.

Next: [How Sarati works](/start/how-it-works/) for the model behind it, or
[Triggers](/build/triggers/) to make it fire on something real.
