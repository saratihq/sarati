---
title: Compare versions
description: See exactly which fields changed, on which steps.
---

**Compare** puts two versions side by side and lists what differs.

Pick a **BASE** and a **HEAD**. They can be two versions of one branch, or the heads of two
different branches. A branch's list ends with the version it was started from. **From v0.2.40 on**
that one is named with its own branch, as in `main v3`.

## What a diff is

A diff is a list of field changes, not a text comparison.

| Step | Field | Before | After |
|---|---|---|---|
| Fetch Top Stories | Limit | `10` | `25` |

**From v0.2.45 on**, a field goes by its name here and in the window before you publish. Point at it to see
its path, such as `parameters.limit`, which is what the API answers. Where two changed fields of a step
have the same name, the path stands beside both. The keys inside a JSON field stay as they are written,
as in *Data › user.name*.

The header counts them — `1 MODIFIED` — and the changed steps are highlighted on both canvases.

**From v0.2.40 on**, on a touch screen one finger scrolls the page and two fingers move and zoom the
canvases, both at once. On a phone both open on the first change.

Click a highlighted step and a drawer opens with its accounting and the values themselves:

```
Fetch Top Stories                 hackernews.fetch_top_stories
~1 changed   +0 added   −0 removed

PARAMETERS                                             1 change
  Limit
    − 5
    + 45
```

A key removed from inside a JSON field shows its old value and says **removed**; one set to `null`
shows `null`.

<img class="shot shot-dark" src="/shots/compare-dark.webp" alt="Compare showing base and head side by side with one modified step." />
<img class="shot shot-light" src="/shots/compare-light.webp" alt="Compare showing base and head side by side with one modified step." />

## Why field-level matters

- Two people editing **different fields of the same step** merge cleanly. Text diffs cannot do
  this.
- A **renamed step** shows up as a rename. It keeps its identity, so it is not a delete plus an add,
  and everything pointing at it still points at it.
- **From v0.2.39 on**, two steps with the **same name** are shown as two steps. The id beside the name,
  the one under the step's title in the editor, says which one is meant. A step you deleted and added
  again shows as one removed and one added.
- A step's **error path** is a distinct connection from its normal path, so the two can never be
  collapsed into one.
- **From v0.2.39 on**, a **connection moved to another output** shows on the canvases too: from one side
  of an If to the other, from one case of a Switch to the next, or from the normal path to the error
  path. The old line is red where it was, the new one green where it is now. A faint dashed line on an
  output the step doesn't have, such as a case removed from a Switch, leads nowhere: no run follows it.

## Nothing to show

If two versions have the same content, the diff is empty — and saving in that state would not have
created a version in the first place.
