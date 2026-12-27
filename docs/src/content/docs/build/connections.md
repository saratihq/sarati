---
title: Connections
description: Give a step an account — one-click, or your own key.
---

Many steps need no account at all. Hover a step in the catalog to see which: *No account needed* or
*One-click managed sign-in available*.

When a step does need one, the workflow never holds the credential. It names the app; the
[environment](/run/environments/) supplies the account.

Connected accounts and the environments that use them live under **Integrations**:

<img class="shot shot-dark" src="/shots/integrations-dark.webp" alt="The integrations screen: how many accounts are connected, and which one each environment uses for each app." />
<img class="shot shot-light" src="/shots/integrations-light.webp" alt="The integrations screen: how many accounts are connected, and which one each environment uses for each app." />

## One-click sign-in

With a Composio key on the instance, the catalog offers managed sign-in for a large set of apps —
121 on the instance these docs were written against.

Starting a connect creates a pending connection and hands back a hosted link:

```json
{"connection_id": "e5050a29-…", "redirect_url": "https://connect.composio.dev/link/lk_…"}
```

You complete the sign-in there. The connection polls `pending` until you do, then `active`:

```json
{"id":"3207defd-…","provider":"slack","auth_type":"managed","status":"active"}
```

Set it up by adding a Composio API key under **Provider keys** in Settings. Working inside an
organization that is the organization's key, on its page, set by an owner or admin and used by every
member; working outside one it is your own, under **Settings → Keys**. Managed connections turn on the moment it is saved. Get a key
from the [Composio dashboard](https://app.composio.dev/developers).

A key belongs to one Composio project, and so does every account connected through it. Switch to a
key from another project and the next connect uses that project; accounts connected under the old
one stay there and stop working, so connect those apps again.

Without a key, managed connections are simply absent: built-in actions and bring-your-own auth work
exactly as before.

### On an instance that provides its own Composio account

Some instances — a public one to try Sarati on, say — connect everyone's apps through
[one Composio account of their own](/operate/configuration/#one-composio-account-for-the-whole-instance).
There is no Composio key to add: **Provider keys** in Settings shows *Provided by this instance*, and
one-click sign-in is simply there.

Each person may run a set number of **app actions** a month on it, shown in Settings with the date
the count starts again (midnight UTC on the first). Every request a one-click account sends to its
app counts once, against the account's owner: a step, a test or dry run, an AI Agent's tool call, the
account check when you connect, a dropdown loading in the step inspector, each page of a long
listing. From v0.2.38 on, a number, list or fixed choice left empty counts as not set, so a step that
requires it fails before anything is sent and costs none; empty text is sent as it is, since some apps
read it as "clear this". Once they are used up, steps on one-click accounts fail naming the limit and the
reset date until the month turns, and a dropdown in the step inspector says so under its text field;
bring-your-own connections and steps that need no account carry on.

App triggers cost no app actions there: each event one delivers counts as a trigger event. For new
Gmail mail that means Composio's **New Gmail Message Received Trigger** — Sarati's own **New Email**
trigger, which asks Gmail every minute, is not offered on such an instance.

## Using one in a step

A step that needs an account runs as one, decided when it runs:

- **Under an environment** — a promoted run, or a test you point at one — it runs as the account
  assigned to that environment for the app, whatever the step names.
- **Otherwise** — building, testing, a review test on Default — it runs as the account you picked on
  the step, or, with none picked, as your only active account for that app (only one-click accounts
  count for a one-click-only step). A `zoho` account serves `zoho-crm` steps, and a `facebook` one
  serves `facebook-pages` steps.

Some app actions have no built-in action in Sarati and run only through one-click sign-in. A step
using one runs only as a one-click account: an account you connected with your own key doesn't count
for it, on the step or in an environment, so with one of each it runs as the one-click one.

Nothing is written into the workflow until you pick: the step's **Account** field says what it will
run as — *Runs as your only active Gmail account · you@example.com*. Picking one is an ordinary edit
you save.

When there is no account to run as, the step stops before it calls the app, naming itself:

```json
{"detail":"Step \"List channels\" has no Slack account to run as — connect one"}
```

It never guesses between two accounts, never swaps one you picked for another, and never runs as
one you picked that has stopped working or is for another app:

```
Step "Email me the report" has no Gmail account chosen and you have 2 active Gmail accounts — pick one on the step
Step "Email me the report" runs as a Gmail account that no longer exists or isn't yours — pick one of your Gmail accounts on the step
Step "Email me the report" runs as a Gmail account that isn't active — pick another of your Gmail accounts on the step
Step "Email me the report" runs as an account for Slack, not Gmail — pick one of your Gmail accounts on the step
Step "Remind me" runs only on a one-click (managed) Slack account, and you have none — connect one under Integrations
Step "Remind me" runs as an account that uses its own credentials, and it runs only on a one-click (managed) Slack account — pick one on the step, or connect one under Integrations
```

With an account to run as, the step runs against it and returns real data — a Slack
`list_channels` comes back with the workspace's actual channels.

Where the app can say which account a connection signs in as, the connection is labelled with it —
`gmail · you@example.com` — so two accounts for the same app are told apart. Sarati asks when the
account is connected and again when you **Test** it under **Integrations**. A step can also write to
that account: see [Your own account](/build/data/#your-own-account).

**From v0.2.38 on**, everyone in a team workspace sees what a run's steps returned, a test's too, for
runs from before the upgrade as well. Test a step that reads your own mail there, and your teammates
can open that mail under [**Runs**](/run/runs/). Use a
workflow in your personal workspace for what only you should see.

## The AI Agent step needs one too

An **AI Agent** step calls a model, and that model call is a connection like any other: connect
Claude (or OpenAI, Gemini, Mistral) under **Integrations → Use your own credentials**. The model runs
as that account exactly as any step does — your only active one for the provider, or the one you
pick on the step's model. An [environment](/run/environments/) run resolves it from that
environment's account for the provider instead.

The Anthropic key under **Provider keys** in Settings is a different credential: it powers the
[AI composer](/agents/ai-composer/) — the thing that builds workflows for you — and is never used to
run a step. Setting it does not give agent steps a model, which is why an agent step can fail for a
missing Claude connection on an instance whose composer works.

## Bring your own key

Under **Integrations → Use your own credentials**, pick the app and paste its key. Asana and Todoist take
a token you make in the app; the form says where. An account like this runs triggers and Sarati's own
steps. The steps that run only through one-click sign-in need [a one-click account](#one-click-sign-in)
besides.

### Buffer, for a LinkedIn page and other social accounts

LinkedIn's one-click account can't post as a company page. [Buffer](https://buffer.com) can: connect the page
there, make a key under **Settings → API** in Buffer, and paste it in Sarati. Searching the apps for *LinkedIn
page* finds it too. The same step posts to the other networks you connected in Buffer, except Pinterest and
YouTube. Instagram and TikTok need a picture.

The key needs the permissions `account:read` and `posts:write`, and for posts with a picture `assets:read` and
`assets:write` as well. Buffer ends a key when the time you pick for it is over, and from then on the step fails.
So pick the longest, and connect a new key before that day.

**Create post** puts the text in the next free slot of the channel's queue, unless you choose another time under
**When**. Two kinds of channel can't be posted to by an app: a personal Instagram profile and a Facebook group.
Buffer then reminds you to post it yourself, and the channel list says *reminder only*.

Buffer can't tell a repeated post from a new one. So Sarati sends each post once: if no clear answer comes back,
the step fails and says that Buffer may have taken the post. Look in Buffer before you run it again, and leave
*Retry on failure* at 1 on this step: a higher number can post twice. A post can also go out twice if the service
stops while it is being sent, because the step runs again after the restart.

Over the API, create the connection directly:

```bash
curl -X POST http://localhost:8080/api/connections \
  -H 'Content-Type: application/json' \
  -d '{"provider":"github","credential":"…","display_name":"GitHub (my token)"}'
```

```json
{"id":"a3c48023-…","provider":"github","auth_type":"token","status":"active"}
```

## The credential never comes back

No connections endpoint returns it — not the create response, not the list, not the references, and
not the output of a step that just used it. What you get is the id, provider, display name, auth
type and status.

That holds for both kinds. A managed Slack connection runs a real action against the workspace, and
the OAuth token appears nowhere in the API surface.

## Is the key right?

When you paste a key for **Airtable, Asana, Buffer, Calendly, HubSpot, Intercom, Linear, Notion or Stripe**,
Sarati asks the app at once whether it takes the key, with one request that only reads. **Test** under
**Integrations** asks again. A key for a new connection is saved whatever the app answers:

| The app | The connection |
|---|---|
| accepts the key | is active |
| refuses it | is marked **Failed**: steps and triggers don't run as it until a **Test** finds it working |
| knows it, but won't let it read what Sarati asks for | stays active and says what the key may not read |
| gives no clear answer within 10 seconds | stays as it was and says that the key couldn't be checked |

The form says which of these it was. Enter another key there, and it takes the place of the one the app refused.
With the same key the button reads **Check again**: that repeats the check and adds nothing.

A key you added over the API, or before Sarati checked keys, hasn't been asked about. Its dot in the list says
*Saved — not checked yet* until you press **Test**.

Over the API, `POST /api/connections/<id>/test` does the same:

```json
{"ok":false,"status":"failed",
 "detail":"The app refuses this key — connect again with a new one."}
```

**Any other app, OpenAI and Claude among them, can't be asked.** The form then says that the key is saved, not that
it works, and the connection has no **Test**: a mistyped key counts as active until the first step that uses it
fails. Over the API, `unchecked` tells the two apart:

```json
{"unchecked":true,"ok":false,"status":"active",
 "detail":"We can't check this key. The first run will show whether it works."}
```

The same goes for a sign-in through an OAuth app when the app gave no way to renew it. **Test** then says until when
the sign-in is good at most. In the list of connections, `checkable` is `false` where a test would learn nothing.

### Putting a new key in place of an old one

**Reconnect** on a connection that stopped working connects a new account the way the old one was made: with a
new key where you pasted one, with a new sign-in elsewhere. A sign-in goes the same way as before: one-click,
the OAuth app your operator set up, or your own. All sign-ins share one window: if another one takes it over, the
first stops, and its old connection stays.

For your own OAuth app, Sarati still has the client ID and secret, so you only sign in again. If the app
refuses them, choose **Change your OAuth app's details**. The secret is never shown, so enter it again there.

- **If the app refuses the new key,** Sarati doesn't keep it, and the old connection stays as it was.
- **Once the new one works,** the old one is removed, and the new one has its name.
- **Both stay, and Sarati says so,** if the old one works again by then or can't be tested just then, if an
  environment still uses it, or if the app gave no clear answer about the new key.

The new connection doesn't take over what pointed at the old one. Pick it on each step and trigger that names
the old one. An environment holds it only once you assign it there, under **Integrations → Environments**.

## Losing the key

Credentials are encrypted with the install's `FERNET_KEY`. Lose that and they are unrecoverable —
back up your `.env`. See [Back up](/operate/upgrades/#back-up).

## Inbound app triggers need a public URL

A webhook from a third-party app is a **push**. Nothing on the internet can reach `localhost`, so
app triggers do not fire on a laptop instance without a tunnel.

To receive them, expose the instance (`cloudflared` needs no signup) and point `PUBLIC_BASE_URL` at
the public URL — that one is the instance's address, so it stays in `.env`. Then add your **Composio
webhook secret** under **Provider keys** in Settings, beside the API key and scoped the same way, and
register `<public URL>/api/hooks/composio` as the project's webhook in the Composio dashboard under
**Settings → Webhooks**, sending trigger messages in the V3 payload (Composio's default).

Composio sends every trigger event in a project to that one URL, so each Sarati instance that
receives app triggers needs a Composio project of its own.

A delivery is verified against the secret of whichever user or organization owns the workflow it is
for — on an instance that provides its own Composio account, against that account's. Without a
secret, deliveries are rejected rather than run.

Polling triggers need none of this — they reach out rather than being pushed to. Gmail's **New
Email** is one: on a one-click account it asks Gmail through your Composio project on every poll
(once a minute by default, `TRIGGER_POLL_INTERVAL_SECONDS`), whether or not mail arrived — 1,440 tool
calls a day against the project's monthly allowance, and up to 35 more for every 100 mails that come
in at once. Composio's **New Gmail Message Received
Trigger** is pushed instead — so it needs the public URL above — and costs one trigger event per mail.
Your own `curl` to a [webhook trigger](/build/triggers/) also works without a tunnel, because it is on
the same machine.
