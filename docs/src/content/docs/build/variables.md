---
title: Variables
description: One name, a different value in each environment.
---

**From v0.2.40 on**, a workspace can have **variables**: one name, with a different value in each
[environment](/run/environments/). A step writes

```
{{$vars.channel}}
```

and the same version posts to `#staging` on staging and to `#sales` on production.

## Add one

**From v0.2.44 on**, under **Integrations**, below the environments, click **New variable**. Give it a name
and a type, then a value under **Default** and in each environment that needs one. Before v0.2.44 there is no
screen for them, only [the API](#over-the-api).

- **Name:** small letters, digits and `_`, starting with a letter, up to 50 characters.
- **Type:** text (up to 1,000 characters), number, or true or false. A number too long to be kept exactly is
  refused: use a text for an order number or an ID.
- **Neither can be changed later,** because saved versions refer to the variable by its name. For
  another name or type, add a new variable and use it in your steps.
- **Empty is a value.** A text can be set to empty: **Set to empty**. That isn't the same as *not set*,
  which [stops a run](#when-a-value-isnt-set). **Remove the value** makes it *not set* again.

The list shows every value in every environment. Click a variable's pencil to change its values or delete it.

In an organization, owners and admins add, change and delete variables, and every member reads them.
A workspace can have 100. Deleting an environment deletes the values set in it.

### No passwords or keys

Everyone in the workspace can read a variable. Each run also keeps a copy of the values it was given,
until [the run is deleted](/run/runs/#how-long-runs-are-kept), and a step's result can hold one it used.
For passwords and keys, use a [connection](/build/connections/).

If a password was in a variable, deleting the variable isn't enough: change the password in the app it
belongs to.

## Use one in a step

Write `{{$vars.channel}}` in any field that can [read an earlier step](/build/data/). A field that
holds nothing else gets the value in its own type, so a number stays a number. Inside a longer text it
becomes part of the text.

**From v0.2.44 on**, the `{}` button on a field lists the variables after the data of earlier steps, each with
its value in Default. The field keeps the name, and the line under it shows what a run from the editor would
use: `#test-orders · with Default's value`. It also says when there is no variable of that name or it has no
value in Default. A [**Loop**](/build/steps/#a-loops-list)'s **Items** need a list, so none is offered there.

Two places fill nothing in, and saving warns you there:

- **A trigger's settings.** Write the value itself.
- **An AI Agent's system prompt.** Use the variable in **Task / user message** instead.

Saving also warns you when the workspace has no variable of that name.

### In a Code step

Write it without the braces:

```js
return `Orders for ${$vars.channel}`;
```

**From v0.2.44 on**, **What your code can read** lists them above the code; click one to copy it.

Reading one that isn't set fails the step, with the variable's name in the error. Sarati doesn't work
out which variables your code reads, so nothing warns you earlier: a run starts, a version goes live
and a variable can be deleted, even if a Code step needs it.

**From v0.2.44 on**, Sarati names the Code steps that use `$vars` where that matters: before you delete a
variable or remove a value, in **Promote** and **Publish**, and in a review. Check those yourself.

## Which value a run gets

| Run | Values of |
|---|---|
| Started by a trigger, a webhook or a chat | the environment it runs in |
| Called by an agent or over the API | `production` |
| **Run**, **Dry run** and **Test this step** in the editor | Default |
| [**Test this branch**](/version-control/reviews/#review-it) | the environment you test under, for both versions |
| Called by another workflow's **Call workflow** step | the same as the workflow that calls it |

In the editor, a **Call workflow** step runs the other workflow's version in `production`, with
Default's values.

**A run keeps the values it started with,** also while it waits for days. A value you change while a run
is under way reaches neither that run nor anything it calls, once one of them has read it. The next run
gets the new one.

`GET /api/runs/<run-id>` lists the values a run was given under `variables`.

## When a value isn't set

Default never stands in for an environment.

**Going live is refused** while the environment lacks a value the version uses, whether you publish,
promote or restore:

> production has no value for the variable "channel", which "Post to Slack" uses

**From v0.2.44 on**, **Promote** and **Publish** say it before you press, with a link to where the value is
set. Come back to the tab and they check again. A [review](/version-control/reviews/#review-it) lists the
variables its branch starts to use, and where they have no value yet.

A new workflow that lacks one is saved as a draft instead.

**A run is refused before its first step,** and listed as failed with the same reason. Whoever sent the
webhook or the chat message learns only that it failed. In a workflow another one calls, the step that
calls it fails.

**A value in use can't be taken away.** While a live version uses a variable, you can change its value
there, but not clear it, and the variable can't be deleted:

> The variable "channel" is in use: "Order alerts" in production. First make a version live there that
> doesn't use it

Default's value can always be cleared.

## Over the API

```
POST /api/variables
{"name":"channel","type":"text","default_value":"#test",
 "values":{"5c1e0f3a-…":"#sales"}}
```

It answers with the variable in the same form. `values` goes by the environment's `id`, from
`GET /api/environments`. The types are `text`, `number` and `boolean`.

| Request | |
|---|---|
| `GET /api/variables` | Lists them, values included. |
| `PATCH /api/variables/channel` | Changes only the values you send. `null` clears one. |
| `DELETE /api/variables/channel` | Deletes the variable and all its values. |
| `GET /api/variables/code-steps` | From v0.2.44 on: the live Code steps that use `$vars`, which no refusal covers. |

Send the workspace in `X-Org-Id`. In your personal workspace an API key reads with `workflow:read` and
changes with `workflow:deploy`; in an organization no key does either.

A refusal for a value that isn't set is a `409` with the code `variables_not_set`, and the names under
`variables`. One for a variable in use has the code `variable_in_use`, and the workflows under `used_by`.
