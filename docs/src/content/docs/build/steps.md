---
title: Steps
description: The built-in control steps, and where app actions come from.
---

**+ Add step** opens the catalog. Search finds the steps holding every word you type, in any order, in
their app name, action name or description — `gmail send email`, `sheets add row`.

An app's step says what it needs before you add it:

- **No account needed**, under its name — runs in-process, no credentials.
- **Needs setup** — connect your own API key or OAuth app first. The AI steps are these.
- **Limited** — not available on one-click accounts yet.
- Nothing — sign in to the app once, with one click, then use it anywhere.

<img class="shot shot-dark" src="/shots/catalog-dark.webp" alt="The step catalog searched for date, each date step saying No account needed." />
<img class="shot shot-light" src="/shots/catalog-light.webp" alt="The step catalog searched for date, each date step saying No account needed." />

## Control steps

These need no account, except **AI Agent**, which runs on your own AI provider account.

| Step | What it does |
|---|---|
| If | Branches the flow. The first output runs when the condition holds. |
| Switch | Routes by condition. N outputs, first match wins. |
| Loop | Repeats a body sub-flow. |
| Code | Runs a JavaScript or TypeScript snippet in a sandbox to transform data — up to 5 seconds and 128 MB, the run data it is given included. |
| Wait for event | Pauses the run until an event arrives — including a human decision. |
| AI Agent | A durable tool-calling agent. |
| Call workflow | Calls another workflow, and can be bound as an agent's tool. |

Each step may return at most 4 MB of data, and a Code step at most 1 MB. Files a step makes are
stored separately, up to 25 MB each, and do not count; they are deleted with their run, see
[How long runs are kept](/run/runs/#how-long-runs-are-kept). A step returning more fails, and an
error output or *Continue* catches it like any other failure. Return less by selecting the fields you
need, filtering, or fetching a page at a time — see [Limits](/run/runs/#limits).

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
