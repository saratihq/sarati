---
title: Steps
description: The built-in control steps, and where app actions come from.
---

**+ Add step** opens the catalog. Search matches app names, action names and descriptions.

Each entry names its app, or **Control** for the steps below. Hover one to see what it needs, such as
*No account needed* or *One-click managed sign-in available*. Two kinds carry a badge as well:

- **Needs setup** — connect the app with your own OAuth app or API key first.
- **Limited** — doesn't run on a one-click (managed) connection yet.

<img class="shot shot-dark" src="/shots/catalog-dark.webp" alt="The step catalog open beside the canvas, with a search box and the control steps first." />
<img class="shot shot-light" src="/shots/catalog-light.webp" alt="The step catalog open beside the canvas, with a search box and the control steps first." />

## Control steps

| Step | What it does |
|---|---|
| If | Branches the run: one way when a condition holds, another when it doesn't. |
| Switch | Branches the run more than two ways and takes the first whose condition holds. |
| Loop | Repeats steps, once for each item of a list or as long as a condition holds. |
| Code | Runs a JavaScript or TypeScript snippet in a sandbox to transform data — up to 5 seconds and 128 MB, the run data it is given included. |
| Wait | Pauses the run for minutes, hours or days, then carries on. |
| Wait for event | Pauses the run until a person decides or another system answers, or the time is up. See [Approvals](/run/approvals/). |
| Reply | Answers the visitor of a chat, or whoever called the workflow, and the run goes on. See [What a workflow answers with](#what-a-workflow-answers-with). |
| AI Agent | Gives a task to an AI model, which calls the steps you connect as tools until it has an answer. |
| Call workflow | Runs another workflow and hands on its result, also as an agent's tool. That workflow can't have a **Wait for event** step. |

Each step may return at most 4 MB of data, and a Code step at most 1 MB. Files a step makes are
stored separately, up to 25 MB each, and do not count; they are deleted with their run, see
[How long runs are kept](/run/runs/#how-long-runs-are-kept). A step returning more fails, and an
error output or *Continue* catches it like any other failure. Return less by selecting the fields you
need, filtering, or fetching a page at a time — see [Limits](/run/runs/#limits).

## Writing code

A **Code** step runs JavaScript, or TypeScript whose types are removed without being checked. You write
the inside of a function:

```js
const { amount, currency } = steps.invoice;
if (!currency) throw new Error("The invoice names no currency");
return { label: `${amount} ${currency}` };
```

- **What it reads.** `steps.invoice` is what the step with the id `invoice` returned, and `trigger` is
  what started the run. Inside a loop over a list, `steps.item` is the round's element. Above the code,
  **What your code can read** lists the steps before it; click one to copy it as it has to be written,
  such as `steps.fetch_rows["first name"]`. From v0.2.40 on, `$vars.channel` is a
  [variable](/build/variables/#in-a-code-step). All of it is a copy: changing it changes nothing outside the
  step.
- **What it hands on.** Later steps read what you `return`, here as `{{convert.label}}` when the step's id
  is `convert`. It travels as JSON, so a date arrives as text. Code that returns nothing hands on `null`.
- **What it can't do.** There is no network, no files and no packages: `fetch`, `require` and `import`
  don't work, and neither do `setTimeout` and `console`. Fetch data in a step before it, and press **Test
  this step** to see what your code returns. `await` works.
- **When it fails.** An error you throw fails the step with its message. So does running longer than
  5 seconds, needing more than 128 MB, the data it reads included, or returning more than 1 MB.

## AI steps

A text step, **Generate text** for Claude, OpenAI, Gemini or Mistral, hands on the answer as `text` and the
model that wrote it as `model`. An **AI Agent** offers the same models.

Vendors turn old models off. Where OpenAI has named the day and the model that takes over, the list shows
both, such as *gpt-4o (gpt-6-luna from January 14, 2027)*. A step saved with the old one runs on the new one
from that day, and `model` says which of them wrote the answer.

## A loop's list

A **Loop** goes through a list from an earlier step, such as `{{fetch_rows.rows}}`, or one you write
into *Items* yourself as JSON:

```json
["ana", "{{trigger.name}}"]
```

Anything else isn't a list, and the run fails at the loop. Saving warns you when that is already
certain. Text a step returns stays text even when it looks like a list, an AI step's answer for example.
Turn it into a list in a **Code** step before the loop:

```js
return JSON.parse(steps.ask.text);
```

## What a workflow answers with

A chat's reply, and what a **Call workflow** step, an agent or an API call gets back, is what a **Reply**
step says. In a workflow without one it is what the last step returned.

### With a Reply step

Write the answer into its one field, for example `{{ask.text}}`. A field that holds nothing but one
reference passes the value on as it is, a list or an object too. In the settings of a **Chat** or a
**Called by another workflow** trigger, **Add a Reply step** puts one after the step that answers now, with the same
answer. After a loop you write the answer yourself.

- **Who waits gets the answer as soon as the step runs,** and the steps after it go on: save the
  conversation there, or tell a colleague. Another workflow is the exception. Its **Call workflow** step, or
  its agent, gets the answer when the whole run has ended.
- **Only a Reply step answers.** What the last step returns no longer counts, so a way through the workflow that
  comes to no Reply step gives an empty answer, `null`. Saving warns you of one.
- **It waits only for the steps before it.** Put it after every step it answers with, or it can fail because
  one isn't done yet. Saving warns you, and names the wire to draw.
- **The first one answers.** You can have one on each way of an If. When a run comes to a second one, that step
  does nothing, and the run says so.
- **An answer stays given.** If a later step fails, the run fails, and whoever asked keeps the answer. A **Call
  workflow** step does fail then, since it was still waiting for the run's end.
- **A webhook, a schedule or an app** doesn't wait for an answer, so a Reply step does nothing there. Saving tells
  you. An AI Agent can't use one as a tool.

### Without one

The last step answers, once the whole run has ended. With several endings, it is the one that finished
last. A **Wait** returns nothing: beside another ending it never answers, and as the only one it leaves the
answer empty.

A **Loop** with nothing after it answers with a list of what each round's last step returned, and an
empty list when it had no rounds. To answer with something else, such as one message, add a **Reply** step
after the loop. Saving a chat that ends in a loop reminds you of this.

When a round's last step fails and is set to *Continue*, the list holds its error in that place. Someone
chatting reads [only that the step failed](/build/triggers/#what-a-visitor-reads). When an
error output inside the loop handles a failure, the list holds what the last step after it returned.

A **Call workflow** step passes on at most 4 MB. When the list is larger, the step has no result and
a warning says so, and the run goes on; return what you need from a step after the loop. Any other
answer over 4 MB fails the step.

## App actions

Everything else in the catalog is an action: send a message, create an issue, fetch a record.

Actions with no account requirement cover a lot on their own — HTTP requests, text, JSON, CSV,
XML, dates, maths, crypto, PDF, QR codes, and a few public APIs. They are useful for real work and
they make a workflow testable before you have connected anything.

## Writing your own

Actions are typed and defined once, in their own open-source package:

```bash
pnpm add @sarati/actions-sdk
```

See the [Actions SDK](https://www.npmjs.com/package/@sarati/actions-sdk) for `defineAction`,
`defineTrigger`, prop schemas and the HTTP client. It is MIT-licensed and independent of this
platform.
