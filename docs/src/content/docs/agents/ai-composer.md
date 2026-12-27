---
title: The AI composer
description: Describe a workflow and it builds one on the canvas. What it does well, and where to check it.
---

The composer is off until the workspace you are working in has an Anthropic key. In an organization
an owner or admin adds it under **Provider keys** on the organization's page in Settings, and every
member's composer uses it; in your personal workspace you add your own under **Settings → Keys →
Provider keys**. It takes effect immediately — nothing to edit,
nothing to restart.
Get a key from the [Anthropic Console](https://console.anthropic.com/settings/keys).

In an organization, if you are not an owner or admin, its page says only an owner or admin of it can
change its keys, and that your own are under **Settings → Keys**.

That key powers the composer and nothing else. An **AI Agent** step runs on a
[connection](/build/connections/#the-ai-agent-step-needs-one-too) of your own to Claude, OpenAI, Gemini
or Mistral, which is a separate credential — setting one does not set the other.

Without a key, **New workflow** opens a bare canvas. With one, the same entry point opens the
composer alongside the canvas.

<img class="shot shot-dark" src="/shots/composer-dark.webp" alt="The composer panel beside an empty canvas, offering starting points and a prompt box." />
<img class="shot shot-light" src="/shots/composer-light.webp" alt="The composer panel beside an empty canvas, offering starting points and a prompt box." />

## What a real run looks like

Asked to post to Slack when a new email arrives, it plans, asks which mail account to watch, builds
both steps, and marks what still needs connecting — sped up 4×:

<video class="shot" src="/shots/agent-at-work.mp4" poster="/shots/agent-at-work-poster.webp" width="1128" height="664" autoplay loop muted playsinline aria-label="The composer planning a workflow, asking which email account to watch, then building a Gmail trigger and a Slack step with Connect buttons on both."></video>

A Connect button stays on a step only while the step has no account to run as, so connecting the
app anywhere in the editor takes it away. While Sarati can't check what a step runs as, the composer
still places the button and it stays where the composer put it.

Walked through in full, with a different request:

> Every weekday at 9am, fetch the top Hacker News stories and keep only the ones with more than 100
> points.

It sketches a plan before touching the canvas — trigger, steps, and what it still needs — then
waits:

> **Still needs:** Where should the filtered stories go — a Slack channel, an email, a spreadsheet,
> or just leave them for now?

Answer, and it builds. It narrates as it goes, and it tests its own work when nothing is
destructive:

> Let me run this fetch to make sure it returns real stories.
>
> That works — it came back with the front-page stories filtered to over 100 points. The top one
> right now is "Muse Glimmer: 30B-parameter model…" with 882 points.

## What it produces

Ordinary steps. Nothing special, nothing hidden:

```
orchestr:schedule   {"cron": "0 9 * * 1-5", "timezone": "UTC"}
http.send_request   {"method": "GET", "url": "https://hn.algolia.com/api/v1/search", …}
```

That is the same structure you get building by hand, so it diffs, reviews and merges like anything
else. A prompt change shows up as a field change.

**From v0.2.45 on**, it can use your [variables](/build/variables/) in the steps it builds. It sees their
names, their types and where each is set. It sees a value only where a step's result holds one, in a test
or in the last run. It can't add or change one.

## Check its work

It is a drafting tool, not an oracle.

**It states its assumptions on the node, not just in chat.** The schedule above carries a small
`assumed: UTC` label, because "9am" does not say whose 9am. Set the timezone you actually meant.

**It may solve the same request differently each time.** One run fetched the stories and filtered
them in a code step; another did both in a single HTTP call with a query filter. Both work — read
what it built.

**It names the workflow from its plan.** Rename it in the header whenever you like — once you have,
it never renames over you, however often it re-plans.

## Saving

Nothing becomes a workflow until you save. The conversation is kept as you go, so reopening the
editor picks it up where you left off; **clear conversation** deletes it. Reopening never changes
the canvas: it shows what you saved, plus any unsaved draft you choose to resume. A build still
running when you come back merges only its own changes onto that canvas.

**From v0.2.45 on**, each workflow you haven't saved yet has a conversation of its own, and saving the workflow keeps it.
Deleting the draft from the dashboard deletes it, and so does signing out. One nobody wrote in for 30 days is
deleted from the server; the draft itself stays in your browser. A conversation about a saved workflow stays until you
clear it or delete the workflow.

With your next message on the same branch, the composer is told which steps of its last draft are
not on the canvas, and to leave them off unless you ask for them back. On a workflow that already
exists, its save chip saves a new version — or says nothing was saved when the canvas has no changes.

| | |
|---|---|
| **Save and turn on** | Creates the workflow and makes it live — or, like **Save**, creates nothing while the canvas has no steps or a required field is empty. |
| **Keep tweaking** | Carries on the conversation. Nothing becomes a workflow until you save. |

The composer commits versions. It never moves a live pointer on an existing workflow — see
[Save, version, publish](/version-control/save-version-publish/).
