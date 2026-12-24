---
title: Merge conflicts
description: When two branches change the same field, or one edits a step the other deleted, you pick what lands.
---

Two branches changing **different** fields of the same step merge cleanly. No prompt, no choice.

A conflict happens when both sides changed **the same field**, or when one side edited a step
[the other deleted](#edited-on-one-branch-deleted-on-the-other).

## What you see

The merge stops before writing anything and opens the resolver:

> **Resolve merge conflicts** — busy-hours → main
> 1 change differs on both sides. Nothing has merged yet.

For each conflicting field you get the step, the field path, and three choices:

| | |
|---|---|
| **Originally** | the value both branches started from |
| **Use theirs** | the incoming branch's value |
| **Use current** | the target branch's value |
| **Edit** | write a value that is neither |

The footer counts progress — `0 of 1 resolved` — and **Complete merge** stays disabled until every
conflict has a decision.

<img class="shot shot-dark" src="/shots/conflict-resolver-dark.webp" alt="The conflict resolver showing the original value and the two competing sides for one field." />
<img class="shot shot-light" src="/shots/conflict-resolver-light.webp" alt="The conflict resolver showing the original value and the two competing sides for one field." />

Cancelling changes nothing. Until you complete the merge, both branches are exactly as they were.

A value you pick or type is checked with the rest of the merged workflow, as a save checks it: when
a save would refuse the result, such as a trigger type the trigger picker does not offer, the merge
is refused with the reason and nothing merges.

## Into a protected branch

A merge into a [protected branch](/version-control/branches/#protect-a-branch) never opens the
resolver: whatever you picked or typed would land with no review and no test. It is refused instead,
with **Update *your-branch* from *target***. That brings the target branch's changes into your
branch, where the resolver opens as usual — then test it, get the review approved again, and merge
with nothing left to resolve.

If your branch is protected too, it takes no update itself. Create a branch from it, update that one
from the target, and review it instead.

## A worked example

`main` and `busy-hours` both forked from a version where `limit` was `10`. Then `main` moved to `5`
and `busy-hours` moved to `45`:

```
Fetch Top Stories · parameters.limit
  Originally    10
  Use theirs    45   ← busy-hours (incoming)
  Use current    5   ← main (target)
```

Choosing **Use theirs** and completing the merge writes one new version on `main` whose `limit` is
`45`.

## Why it is a field and not a file

The comparison is three-way — ancestor, target, source — on **fields inside a step**, so:

- Two people editing different settings on one step never collide.
- The conflict names `parameters.limit`, not a line number.
- A step renamed on one side keeps its identity; it is not a delete plus an add.

## Inside a JSON field

A field that holds JSON is compared key by key, however deep, so two people changing different keys
of one object merge cleanly. A list counts as one value: when both sides changed it, you pick one
side's whole list.

- When one branch replaces or empties the whole field and the other changes a key inside it, the
  conflict is on the field, and the side you pick lands with everything it holds.
- A side that removed the key reads **removed**, and picking it removes the key. A key that never
  existed on a side reads **not there**. `null` is a value somebody wrote.
- A key with a dot in its name is written in brackets, so it can't be taken for a key inside
  another: `parameters.data['user.name']`.

## Edited on one branch, deleted on the other

If one branch edits a step and the other deletes it, the whole step is the conflict, and there are
two choices:

| | |
|---|---|
| **Keep the edited step** | the step stays, with its edits and its connections |
| **Accept the deletion** | the step goes, and every connection to and from it |

**From v0.2.38 on**, connecting something to the step counts as an edit too. If you accept the deletion, what
only that step led to has nothing before it any more and runs on every start, so connect it again.
**From v0.2.39 on**, **Accept the deletion** names those steps before you pick it. If two deleted steps
led to the same one, its name shows up on one once you have accepted the other. If both branches added
the step, the note follows the version you pick.

A step both branches deleted, or one deleted and the other left alone, goes without asking.

## Adds on both sides

If both branches add a step with the same id but different content, that is a **whole-node**
conflict rather than a field one, because there is no sensible way to interleave two different
definitions. Pick one side's step entire, with that side's connections, or edit your own version of
it, which keeps the connections either branch gave the step.
