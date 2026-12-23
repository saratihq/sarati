---
title: Steps
description: The built-in control steps, and where app actions come from.
---

**+ Add step** opens the catalog. Search matches app names, action names and descriptions.

Each entry is badged:

- **No account needed** — runs in-process, no credentials.
- **One-click managed sign-in available** — sign into the app once, then use it anywhere.

<img class="shot shot-dark" src="/shots/catalog-dark.webp" alt="The step catalog, each entry badged with whether it needs an account." />
<img class="shot shot-light" src="/shots/catalog-light.webp" alt="The step catalog, each entry badged with whether it needs an account." />

## Control steps

| Step | What it does |
|---|---|
| If | Branches the flow. The first output runs when the condition holds. |
| Switch | Routes by condition. N outputs, first match wins. |
| Loop | Repeats a body sub-flow. |
| Code | Runs a JavaScript or TypeScript snippet in a sandbox to transform data — up to 5 seconds and 128 MB, the run data it is given included. |
| Wait for event | Pauses the run until an event arrives — including a human decision. |
| AI Agent | A durable tool-calling agent. |
| Call workflow | Calls another workflow, and can be bound as an agent's tool. That workflow can't have a **Wait for event** step. |

A **Code** step reads an earlier step as `steps.fetch_rows` and the trigger as `trigger`. Click a name under
**Data in scope** to copy it as it has to be written, such as `steps.fetch_rows["first name"]`.

Each step may return at most 4 MB of data, and a Code step at most 1 MB. Files a step makes are
stored separately, up to 25 MB each, and do not count; they are deleted with their run, see
[How long runs are kept](/run/runs/#how-long-runs-are-kept). A step returning more fails, and an
error output or *Continue* catches it like any other failure. Return less by selecting the fields you
need, filtering, or fetching a page at a time — see [Limits](/run/runs/#limits).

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

A chat's reply, and what a **Call workflow** step, an agent or an API call gets back, is what the
workflow's last step returned. With several endings, it is the one that finished last. A **Wait**
returns nothing: beside another ending it never answers, and as the only one it leaves the answer empty.

A **Loop** with nothing after it answers with a list of what each round's last step returned, and an
empty list when it had no rounds. To answer with something else, such as one message, add a step after
the loop. Saving a chat that ends in a loop reminds you of this.

When a round's last step fails and is set to *Continue*, the list holds its error in that place. Someone
chatting reads [only that the step failed](/build/triggers/#what-a-visitor-reads). An error output inside the loop ends the run, and the answer is
then empty.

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
