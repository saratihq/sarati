---
title: AI assistants in a team workspace
description: Let your AI assistant work in a workspace you share. It reads and proposes; a person takes every change from there.
---

**From v0.2.48 on**, an assistant that [signs in](/agents/mcp/#sign-in-from-the-assistant) can work in a workspace
you share with others. There it reads and proposes. It never changes what your teammates work from, and it
publishes nothing.

[API keys](/agents/api-keys/) still work in your personal workspace only.

## Let one in

1. Connect the assistant [as you always do](/agents/mcp/#connect). It opens a Sarati page in your browser.
2. Under **Where may it work?**, choose the workspace. **Personal** is chosen at first.
3. Tick what it may do there, and approve.

| Tick | It may |
|---|---|
| **Propose changes** | Read workflows, create a branch, commit to it, open a review, comment on one, create a workflow, and test with [dry runs](/build/testing/#the-whole-workflow). Ticked at first |
| **Use my accounts in dry runs** | Use your own connected accounts in those dry runs, and see which you have, never your teammates' |
| **Run published workflows** | Run the ones that start with [**Called by another workflow**](/build/triggers/), for real and on production's accounts |

It works in that one workspace and never gets more than your own role allows. To use it in another one, sign
in from it again and choose that one.

Before the first one:

- **[Protect `main`](/version-control/branches/#protect-a-branch).** Until you do, you can merge your own
  assistant's branch without anybody else looking at it.
- **Read an assistant's changes before you test its branch.** A branch test runs the steps for real, on your
  own accounts or on those of the environment you pick.

## See them, and stop them

**Settings → your workspace → Assistants** lists every assistant there: whose it is, what it may do, and when it was
last used. Every member sees the list.

- **Revoke** ends one at once. Everybody can revoke their own; an owner or admin can revoke anyone's. The
  branches and reviews it made stay.
- **Members may let assistants work here** is an owner's or admin's switch. Turned off, every assistant there stops
  at its next request, and none can be let in. Runs already started carry on. Turned on again, they work
  without signing in anew, except one that made no request for 30 days.

When you leave the workspace, or are removed from it, your assistants there stop for good. Coming back does not
bring them back.

## What it can't do

It can't commit to the default branch, protected or not, or to a branch that neither it nor you made. It
can't approve, merge, publish or promote, answer an approval step, manage people, or change accounts and
environments. Such a request is refused with `403` and the reason.

**You can't approve what your own assistant made** while a teammate could.

**A new workflow is the one exception.** Its first version lands on the default branch without a review,
because there is nothing yet to compare it with. No trigger, assistant or other workflow can start it for
real until a person publishes it, so read it first. Every later change needs a branch.

## What it sees of runs

What a run reads can hold your customers' data, and an assistant passes what it reads to an outside AI model.
So it sees little of a run, and only of those that your own assistants started:

| The run | It sees |
|---|---|
| A dry run it started itself | Everything: what each step returned, and every error |
| Your other assistants' dry runs | The same with **Use my accounts in dry runs**. Without it, how the run ended and which step failed |
| A real run it started by calling a workflow | How it ended, which step failed, and the workflow's answer |
| Your other assistants' real runs | How it ended and which step failed |
| A run started by a trigger, by a person or by a review's test | Nothing |

When a step fails in a real run it reads `Step "Send invoice" failed`, without what the app said, because
apps put data into their error messages. Of a review's test it sees the verdict and which steps
returned something else, never the values.

**A workflow's answer is for whoever calls it.** What its last step returns goes to the assistant that called
it, so don't end a workflow you let assistants call with data they shouldn't have.

## Your accounts in a dry run

A dry run sends nothing that changes something, but it reads for real. With **Use my accounts in dry runs**
an assistant's dry run reads from your own accounts, your mail included, and an AI step calls its model on your
AI account. Without it, each step that needs an account is left out, the run goes on, and the step says so.

A web request step needs no account, so a dry run sends one that only reads either way, with everything
typed into it. A password or token typed into its address or its headers can also be read by every member
and by every assistant that may read the workflow. Where Sarati has a step for that app, use it with a
connected account instead.

## Addresses that need no sign-in

A workflow's webhook and chat addresses are made of its id and the name of its environment, and an assistant
can read both. So one that can send web requests can start such a workflow without **Run published
workflows**, as any member can. Give a webhook a [signing secret](/build/triggers/#verify-signatures) to
refuse that. A chat address has no such check.

## What reaches the AI model

Whatever an assistant reads goes to the AI service behind it: the steps of your workflows, commit messages,
comments, and the names in them. Teammates write some of that text, and text can try to steer an assistant.
It can still only propose. With **Run published workflows** it could also be led to call one, so tick that
only for an assistant that needs it.
