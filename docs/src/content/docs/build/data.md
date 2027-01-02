---
title: Data between steps
description: Reference an earlier step's output in any field.
---

Any field can read what an earlier step produced.

## Insert a reference

Click the `{}` button on a field and pick from the earlier step's output.

Or type it:

```
{{step_id.path}}
```

The trigger is `trigger`:

```
{{trigger.body.email}}
```

An item of a list is read by its number, counted from 0:

```
{{fetch_rows.rows.0.name}}
```

A field reads each dot as a step down, so a key with a dot in its own name, such as `user.name`, is
read in a [**Code**](/build/steps/) step:

```js
return steps.fetch_rows["user.name"];
```

A step's id is shown under its name in the inspector — for example `fetch_top_stories`. It is the
step's identity and does not change when you rename the step.

A step can use only the steps before it. One beside it or after it may not be done yet, and then the run
fails, also where a `??` says what to use instead. What the steps of a loop return can be used only in
the same round. **From v0.2.46 on**, the editor warns you about a step that uses another one without waiting for it.
It doesn't look into the code of a **Code** step: there, a step that isn't done yet is missing from `steps`.

Only a reference written in the workflow is filled in. Text that comes in with a run — a form, a chat
message, an app's answer — is used exactly as it came, braces included, and so is what an AI Agent's
model writes for its tools.

In an **AI Agent** step, references go in **Task / user message**; its system prompt is sent as it is
written.

## When there is no value

A reference to something that isn't there is empty, and a step that asks for a value of a failed step fails
too. Say what to use instead after `??`:

```
{{get_price.price ?? "none"}}
```

It is used when the step returned no such field or `null`, when the step was skipped, and when it failed
and the run went on. An empty text, `0` and `false` are values, so they stay.

Put a space on each side of `??`. After it comes a text in double quotes, a number, or another reference,
which can have a `??` of its own: `{{quote.price ?? get_price.price ?? 0}}`. Nothing else can stand there: no
sums, and no `{{$account…}}`. Saving warns about a reference it can't read. To work something out, use a
[**Code**](/build/steps/) step; there a failed step has only `error`, so check `steps.get_price.error` first.

## Your own account

A step that signs in to an app can refer to the account it signs in as: the **Me** group in the
`{}` menu, or typed —

```
{{$account.email}}
```

`email`, `handle`, `id` and `name` are what the app says about that account, where it says them. On
an email recipient field, **Send to me** fills it in with one click.

It is whichever account runs the step: yours while you build and test, and the account assigned to
the [environment](/run/environments/) once it is promoted — a workflow promoted to production writes
to production's account, not yours. When Sarati can't tell which account that is, the step stops
before it calls the app instead of sending to an empty address. A step that signs in to nothing —
joining text, say — has no account to refer to, so `{{$account…}}` there stops it too, whatever
account it holds, and the editor warns you. A step with no account picked gets no warning: its run
decides the account. In a **Call workflow** step, use it in the app step of the workflow it calls.
An **AI Agent**'s task and system prompt don't fill it in: use it in a separate app step after the
agent.

Sarati knows the account for Gmail, and for Google Sheets, Google Drive and GitHub when they are
connected with one-click sign-in. Slack names the workspace, not the person, so a Slack step has no
**Me**.

## A value that differs between environments

**From v0.2.40 on**, `{{$vars.channel}}` reads a [variable](/build/variables/): one name, with a
different value in each environment. From v0.2.46 on, the `{}` menu lists them after the earlier steps.

## Get real fields to pick from

The picker can only offer fields it has seen. Run the step once with
[**Test this step**](/build/testing/) and its real output becomes available to every later step.

Until then you are typing paths from memory, and testing a step that uses them
[asks first](/build/testing/#one-step), because it would run with empty values.

## Expressions

The `fx` toggle on a dropdown, checkbox, number or JSON field turns it into a text field, so it can
hold a `{{…}}` reference instead of a fixed value. References are substituted as they are; nothing is
computed, apart from a [`??`](#when-there-is-no-value).

## Emptied fields

Empty a number, date, file or JSON field and it is not set: the step runs with the field's default,
if it has one. An emptied text field stays an empty text. A field marked `*` has to be filled before
you can save.

While what you type in a JSON field isn't valid JSON yet, the last valid value stays in use, also
when you save. With `fx` on, the text itself is used and saved, finished or not. The field says
which.

## Pinned data

After testing a step you can **Pin for runs**. The pinned output is then used instead of calling
the service again, so you can build and re-run the rest of the workflow against a fixed payload.

When you open the editor again, it shows the answers of your latest run. An answer of more than
16,000 characters is stored shortened, so its step counts as not tested: test it again before you
pick its fields or pin it.

Pinned data is a build-time convenience. **Clear** it before you rely on the workflow in
production.
