---
title: Start from a template
description: Pick a workflow that has already run for real, connect your apps, and publish it.
---

The dashboard's **Start from a template** section lists the templates your release ships. Each one
ran against real apps before it was listed, and each page says when.

## What a template page tells you

- **What it does**, and a preview of its steps.
- **What you'll connect**: each app it signs in to, and which kind of account serves it.
- **What you'll fill in**: the blanks it leaves for you, such as the Slack channel to post in. It
  saves once those are filled.

A template your instance can't run yet stays listed, marked, with the reason:

- its trigger receives deliveries from outside apps, and the instance has no public URL
  ([`PUBLIC_BASE_URL`](/operate/configuration/));
- it needs one-click accounts, which an admin turns on by adding a Composio key in **Settings**;
- its trigger is a one-click app event, which needs the Composio webhook secret set too.

## Using one

1. Click **Use template**. It opens in the editor, exactly as shipped.
2. Fill in the blanks, then **Save draft**. A workflow made from a template is always saved as a
   draft, whoever saves it: nothing runs until it is published.
3. The editor shows the steps left:
   - **Try it with your accounts**: connect what the banner asks for, then **Run** it once.
   - **Production's accounts**: once published, its trigger runs it with Production's accounts. An
     owner or admin assigns them under **Integrations** — see
     [Environments](/run/environments/).
   - **Publish**: it goes live, and runs on its own from then on.

Your copy is yours: a later release that changes the template doesn't change it.
