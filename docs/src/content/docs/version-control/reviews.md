---
title: Reviews
description: Propose a change, test it against what is live, approve it, merge it.
---

A review proposes merging one branch into another. On a protected branch it is the only way in.

## Open one

From the workflow overview, open a review from your branch into `main`. Give it a title and, if it
helps, context for reviewers.

It appears in the workflow's activity feed alongside the versions, showing `source → target`,
comment count and approvals.

**From v0.2.38 on**, two branches have one review at a time. While it is open, approved or waiting on
requested changes, opening another is refused, and the message says what the first one needs:

> The review of 'your-branch' into 'main' is still under way: Maya asked for changes. Fix 'your-branch'
> and have them approve it, or close it to start over.

Commits to your branch show up in the review already open, so a fix never needs a new one. To start
over, close the first review. It stays in the activity feed as closed.

<img class="shot shot-dark" src="/shots/review-diff-dark.webp" alt="An open review with its field-level diff, test panel and approve controls." />
<img class="shot shot-light" src="/shots/review-diff-light.webp" alt="An open review with its field-level diff, test panel and approve controls." />

## Review it

- The **field-level diff is right there** in the review — `1 change — main v2 → your-branch v1`,
  then each changed step with its old and new values. You do not have to leave for
  [Compare](/version-control/compare/).
- **From v0.2.46 on, the [variables](/build/variables/) your branch starts to use** are listed under it, with
  their value in each environment. A line below says where one has no value yet: in production, or in another
  environment this workflow is live in. Code steps that use variables are named too, since which ones they read
  [isn't checked](/build/variables/#in-a-code-step).
- **Test this branch** runs both versions for real — the target as the baseline, your branch as the
  head — and compares their **output** field by field. A diff tells you what changed; this tells you
  what it does.
- Comments are per review.

Pick the environment to run against, and whether the trigger payload comes from the **latest run**
or JSON you paste. The latest run is your own newest one that finished, and never one an API key or a
connected agent started: its data is what they chose, so paste it if you want to test with it. Trigger data of more than 16,000 characters isn't kept whole with its run: the test
is then refused before anything runs, and asks you to paste an example. On **Default (your connections)** each step runs as the account picked on it, or
your only active one for its app; under an environment, as that environment's.

Under an environment, your branch — content no review has passed yet — runs on that environment's
accounts, so testing there takes the same right as [promoting](/run/environments/#who-can-promote)
there: in an organization, an owner or admin, and through an API key the `workflow:deploy` scope as
well as `run:execute`. Default stays open to anyone who can run the branch. Without that right the
panel offers only Default and says why; asked anyway, the test is refused before anything runs:

> Only owners and admins can test a branch under 'production' in an organization, the same as
> promoting to it — test it on Default (your connections)

Before you run it, the panel names every step of the version on the card that a run would refuse for
want of an account, in the words the run would use, and links to where it is fixed. It checks again
when you come back to the tab, so an account assigned elsewhere frees the run. If the fix was a change
to the branch, press **Show the changes** on the card first. It checks the workflow's own steps: a step inside a workflow it calls is decided when the run reaches it. Asked
with an API key, this check takes `connection:read` as well as `workflow:read`, since it reads your
accounts. A refused AI Agent tool is handed back to its agent as the tool's result, so the agent may
carry on without it. An environment with no account for one of those apps, whose account can't run
the step, or whose account for it no longer works, is refused outright rather than run:

> production has no Gmail account yet, so "Email me the report" can't run there. An owner or admin of
> the workspace picks one of their own under Integrations → Environments. Or test on Default (your
> connections).

> The Gmail account for production no longer works, so "Email me the report" can't run there. An owner
> or admin of the workspace connects Gmail again and picks that account under Integrations →
> Environments. Or test on Default (your connections).

If it says that an app refused the account's key, the key's owner
[replaces it](/build/connections/#replace-a-key), and the environment goes on with the same account.

**From v0.2.40 on**, only the versions on the card are run. If either branch has changed since you
opened the review, nothing runs, and the card reloads with the new changes.

The result is **Passed**, **Failing** or **Inconclusive** — the target failed too, so it can't tell —
plus every output field that moved. It names the two versions it tested, and turns gray once either
branch has moved on:

```
✓ Passed     Tested your-branch v1 against main v2 · just now
Fetch Top Stories · count           25 → 10
Fetch Top Stories · stories[10…24]  15 entries removed
```

:::caution
**This executes live steps.** Sarati asks first, in its own words:

> Run a real test? This runs both for real on staging: "add-email" and the branch it merges into. Real
> effects can fire: messages sent, data written, external calls made.

Point it at a non-production environment unless you mean it.
:::

Over the API, `POST /api/workflows/<id>/reviews/<review>/test` takes the versions you looked at as
`source_version_id` and `target_version_id`, as [a merge does](#merge), and answers `409` with the code
`review_moved` if either branch has moved on. Without them, whatever the branches hold at that moment
is run. The answer names what it ran in `source_version` and `target_version`.

This test has no dry form. The editor's [Dry run](/build/testing/#the-whole-workflow) does, and an
agent testing over [MCP](/agents/mcp/#testing-is-dry-unless-you-confirm) is dry unless the run is
confirmed.

An untested review says so — *"This review was never tested."*

## Approve

Approve, or request changes. **From v0.2.38 on**, each reviewer's latest decision is the one that
counts:

- A request for changes holds until **the same person** approves. Nobody else's approval clears it, and
  the card names who asked.
- Request changes on your own review and the next approval clears it.
- Someone who leaves the workspace takes their decisions with them. Their request for changes stops
  holding the review, and their approval no longer carries it.

**From v0.2.39 on**, a decision that no longer counts stays on the card in grey, with the reason. An
approved review whose approval is out of date reads **approval out of date** instead of **approved**.

**You can't approve your own review while somebody else in the workspace could.** Viewers don't count, as
they can't approve. Working alone you can, otherwise you could never merge anything. You can always
request changes.

An approval covers the version it was given on. Into a protected branch, a commit to your branch
after approval needs approving again — the card says *Approved before the latest changes*, and
Merge waits until then. If the branch changes while you have the review open, your decision is
refused and the card reloads, so you never approve changes you were not shown.

**From v0.2.40 on**, a card never swaps the changes you are reading. When you come back to its tab, or
something else on the page refreshes it, and either branch has moved on, the card says so above them:

> 'add-email' has changed since you loaded this review.

**Show the changes** loads the newer ones. Until then the card keeps the ones you read, and what you
approve, merge or test there is never anything newer.

Approvals given before Sarati 0.2.20 recorded no version. After upgrading, an approved review into a
protected branch needs approving once more — the card says *Approved before approvals covered one
exact version*.

## Merge

Merge from the review once it is approved.

Merging into a protected branch before approval is refused:

> Target branch is protected — review must be approved before merging

Into a protected branch, a failing test also blocks the merge — from the review or with **Merge into
main** on the workflow overview alike. A test fails when a step errors on your branch but not on the
target. What counts is the latest conclusive test of exactly the content being merged — any two
versions holding that content, run from any review. Every result is kept, even after the branch it
ran from is deleted, so putting failing content back on a branch doesn't lift the failure. The
refusal and the review card name the review that ran it and what failed. A passing re-test, or a
commit that changes either side, lifts it. A test where the target fails too shows as **Inconclusive**: it decides nothing,
so an earlier failure still stands. A test whose run someone cancels, or whose run on either branch
Sarati refuses to start because it is shutting down, has no result at all: it is not kept, and
neither blocks nor lifts a merge.

A merge lands what you were shown. If either branch changes while you have the review open, the merge
is refused, nothing is written, and the card reloads with the new changes. The same holds for what
you picked in the [conflict resolver](/version-control/conflicts/), and **Merge into main** is
refused if the branch has newer changes than the page shows.

Over the API, `POST /api/workflows/<id>/reviews/<review>/merge` and
`POST /api/workflows/<id>/branches/<name>/merge` check this only if you say what you looked at, so
send `source_version_id` and `target_version_id`: the review answers them as `source_head_version_id`
and `target_head_version_id`, and a merge that stops on conflicts answers both beside them. A branch
that has moved on gets `409` with the code `review_moved`. Without them, whatever the branches hold
at that moment is merged. What you picked on conflicts, sent as `resolutions`, always needs both:
without them the merge is refused with `400` and the code `merge_versions_required`.

`POST /api/workflows/<id>/branches/<name>/update`, which brings another branch's changes into
`<name>`, follows the same rules. There `source_version_id` is the version of the branch the changes
come from, and `target_version_id` the one of `<name>`.

A merge is checked as a save is. When the merged workflow is one a save would refuse — a step whose
action is no longer in the catalog, a Code step in a language the sandbox does not run, a trigger
type the trigger picker does not offer — the merge is refused `422` with the reason, nothing is
written, and `orchestr_open_review` reads the review as `mergeable: false`. Fix it on the branch
whose head holds it, save, and merge again.

After a successful merge the target branch has a new version — the merge commit — and the review is
marked merged in the feed. **From v0.2.40 on**, its **Details** keep showing what the merge changed on the
target, whatever happens to either branch later.

**The merge does not deploy.** Production still points where it pointed. Promote the new version
when you want it live — see [Save, version, publish](/version-control/save-version-publish/).

## Conflicts

If both branches changed the same field of the same step, or one edited a step the other deleted, the
merge stops and opens the resolver — see [Merge conflicts](/version-control/conflicts/). Into a
protected branch it is refused instead, and you resolve them on your branch with
**Update *your-branch* from *target***, on the review's card.
