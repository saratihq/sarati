---
title: Triggers
description: The five ways a workflow starts, and how to get a webhook URL.
---

A workflow has exactly one trigger. Click the **Trigger** step, then **Change**.

| Trigger | Starts the workflow when |
|---|---|
| Manual start | You click Run. |
| Incoming webhook | A request arrives at its URL. |
| Schedule | A timer fires. |
| Chat | A chat message arrives. |
| Called by another workflow | Another workflow's step, or an AI agent, runs it and uses its result. |

Beyond these, the same picker searches app triggers — Slack, GitHub and others — which fire on
events in an app. One that signs in listens as the account each environment assigns for its app
([how](/run/environments/#triggers-listen-as-the-environments-account)); an RSS or HTTP feed signs
in to nothing. The count depends on your
instance: the built-in actions bring a few dozen, and configuring
[managed connections](/build/connections/) takes it into the hundreds. Slack's triggers for messages need
[the older of Composio's two Slack apps](/build/connections/#which-slack-app-you-connect).

<img class="shot shot-dark" src="/shots/trigger-picker-dark.webp" alt="The trigger picker listing manual, incoming webhook, schedule, chat and called by another workflow." />
<img class="shot shot-light" src="/shots/trigger-picker-light.webp" alt="The trigger picker listing manual, incoming webhook, schedule, chat and called by another workflow." />

## Incoming webhook

Save the workflow first. The URL does not exist until there is a version to point at.

```
http://<your-host>/api/hooks/<workflow-id>/production
```

The URL is **stable forever** and belongs to one environment. Each environment gets its own, so
staging and production never share a URL.

It starts working once a version carrying this trigger is live in that environment.

```bash
curl -X POST http://localhost:8080/api/hooks/<workflow-id>/production \
  -H 'Content-Type: application/json' \
  -d '{"hello":"world"}'
```

```json
{"status":"accepted","fired":1,"run_id":"13000cf9-…","run_ids":["13000cf9-…"]}
```

The response is an acknowledgement, not the workflow's output. `202` is sent once the run is
recorded and started durably, so a restart after it does not lose the run. To see what it produced,
open [Runs](/run/runs/).

Other answers:

| | |
|---|---|
| `404 Webhook not found` | No version carrying this trigger is live in that environment — or the id is wrong. |
| `404 This workflow is switched off.` | Somebody [switched it off](/version-control/save-version-publish/#switching-a-workflow-off). Nothing ran, and the call isn't kept for later. |
| `202` with `"fired": 0` | Accepted, but nothing ran: a duplicate delivery, or a handshake. Not an error. |
| `415` | Sarati can't read the body: its `Content-Type`, `charset` or `Content-Encoding` is not one of those below. Nothing ran. See [A webhook returns 415](/operate/troubleshooting/#a-webhook-returns-415). |
| `400 The request body is not valid JSON` | Sent as JSON, but it does not parse. Nothing ran. |
| `422 Workflow can't run: …` | The version live in that environment can't run. Nothing ran. The workflow overview says why, and when a call was last refused. |
| `429` | The workspace has as many runs going as its [run limits](/operate/configuration/#run-limits) allow. Nothing ran and nothing was recorded. Send it again after `Retry-After`. |
| `500` | Sarati could not start the run, for example because its database was unreachable. Send the delivery again: it is not treated as a duplicate, and nothing it already started runs twice. |

### What the run receives

`{{trigger.body}}` is the whole body, decoded by its `Content-Type`:

| Content-Type | `{{trigger.body}}` |
|---|---|
| `application/json`, or any `+json` type | The parsed JSON: an object, array, string, number, boolean or `null`. |
| `application/x-www-form-urlencoded` | An object of the fields. A field sent more than once is a list of its values. |
| `text/*`, `application/xml`, or any `+xml` type | The text. |
| None | The text, which must be UTF-8. |

JSON, form fields and text are read in the declared `charset`, UTF-8 if none. A body sent
compressed with `gzip`, `deflate` or `br` is read once it is decompressed.

An object's fields are also at `{{trigger.<field>}}`. A request with no body still starts a run, with
nothing in `{{trigger.body}}`.

A GitHub delivery is its event whichever **Content type** the GitHub webhook is set to: sent as form
fields, the event GitHub puts in the field `payload` arrives as `{{trigger.body}}`, just as it does
sent as JSON.

### A form on your website

Point your form at the workflow's address, and each time somebody sends it, a run starts with its fields. This is
a whole form to copy. Put your workflow's address in it: open its **Webhook** trigger in the editor and press
**Copy URL**.

```html
<form id="contact">
  <label>Your name <input name="name" required></label>
  <label>Your email <input name="email" type="email" required></label>
  <label>Your message <textarea name="message" required></textarea></label>
  <button>Send</button>
  <p role="status"></p>
</form>
<script>
  const form = document.getElementById("contact");
  const status = form.querySelector("[role=status]");
  const send = form.querySelector("button");
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const fields = new URLSearchParams(new FormData(form));
    fields.set("page", location.href);
    status.textContent = "Sending...";
    send.disabled = true;
    try {
      const answer = await fetch("https://sarati.example.com/api/hooks/<workflow-id>/production", { method: "POST", body: fields });
      if (!answer.ok) throw new Error();
      form.reset();
      status.textContent = "Thank you, we'll be in touch.";
    } catch {
      status.textContent = "That didn't go through. Please try again.";
    } finally {
      send.disabled = false;
    }
  });
</script>
```

- **The visitor stays on your page** and reads there how it went. "Thank you" comes only once Sarati has
  taken the form. This needs v0.2.46 or later: before that, the page can't read the answer.
- **Any page can read that Sarati took a call**, and the ids of the runs it started. It can't read anything else: a
  refusal, a workflow that is switched off and an address that doesn't exist look the same to it.
- **The names of the fields** are what your steps use: `name="email"` is `{{trigger.email}}`.
- **Without the script**, a form with this address as its `action` works too, but the visitor then lands on
  Sarati's short technical answer.
- **A form builder** that can send to a webhook needs no script: give it the address, send one form and look at
  the run to see what its fields are called.
- **The address is visible** to anyone who reads your page, as with any form. Whoever has it can send you forms, so
  [signatures](#verify-signatures) don't fit here: a page can't keep a secret. Files can't be sent this way.

### Verify signatures

Turn on **Verify signatures** in the trigger to reject requests that are not signed by the sender
you expect. Do this before pointing a real service at the URL — without it, anyone who learns the
URL can start runs.

Presets cover the common senders (GitHub's `x-hub-signature-256`, Shopify's base64
`x-shopify-hmac-sha256`, Stripe). The generic scheme lets you name the header, algorithm, encoding
and prefix yourself; it defaults to `x-signature`, HMAC-SHA256, hex.

The signing secret is set through its own endpoint, per environment, so it never enters a workflow
version or a diff:

```bash
curl -X PUT http://localhost:8080/api/workflows/<id>/webhook-secret \
  -H 'Content-Type: application/json' \
  -d '{"node_id":"trigger","secret":"whsec_…","environment":"production"}'
```

Leave out `environment` and the secret is production's. Reading it back tells you only whether one
exists — `{"secret_present":true}`.

Signing a delivery is an HMAC over the **exact bytes** you send:

```bash
BODY='{"event":"invoice.paid"}'
SIG=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$SECRET" -hex | sed 's/^.*= //')
curl -X POST "$URL" -H "x-signature: $SIG" -H 'Content-Type: application/json' -d "$BODY"
```

| Delivery | Result |
|---|---|
| No signature header | `401 Invalid webhook signature` |
| Wrong signature | `401 Invalid webhook signature` |
| Correct signature | `202` and the run starts |

The signature is checked over the body's bytes as they were sent, once any `Content-Encoding` is
undone, whatever their content type: an empty body over no bytes, never over a re-serialized copy.
The comparison is constant-time.

### Sample event

**Send a test event — I'll catch it** gives you an address to send real requests to and keeps the
latest one as a sample, so later steps can pick real field names instead of guessing. The sample is
the trigger as a run would see it: the body at `body`, and an object's fields beside it. No sender
handy? Paste a sample event instead: it is read as a delivery's body and shaped the same way.
**Clear**, or a paste, stays until another event arrives.

Catching a sample does not run the workflow. **From v0.2.46 on**, [**Run** and **Dry run**](/build/testing/#the-whole-workflow)
in the editor start with it, and every other trigger but a schedule and a start by hand takes a pasted one too.
It is kept in this browser tab only, and goes when you reload the page or open another workflow.

## Chat

A chat has its own address in each environment. It answers with what the workflow's **Reply** step says, or
with what its last step gave when it has none.
Anyone who knows the address can send it a message.

```bash
curl -X POST http://localhost:8080/api/chat/<workflow-id>/production \
  -H 'Content-Type: application/json' \
  -d '{"chatInput":"Where is my order?","sessionId":"b1f7c0de-…"}'
```

```json
{"run_id":"13000cf9-…","session_id":"b1f7c0de-…","reply":{"text":"It left our warehouse this morning."}}
```

A reply is always these three fields and nothing else. The message is `{{trigger.chatInput}}`. It
can also be sent as form fields, or as the text alone.

Other answers:

| | |
|---|---|
| `400` | There is no message in the request. |
| `404 Chat workflow not found` | No version with a Chat trigger is live in that environment, or the id is wrong. |
| `404 This workflow is switched off.` | Somebody [switched it off](/version-control/save-version-publish/#switching-a-workflow-off). The chat answers again once it is on. |
| `422` with a `run_id` | The run failed before it answered, or its last step did and is set to *Continue*. The answer says only that the workflow couldn't answer. The reason is on that run, in [Runs](/run/runs/), for people who may open it. |
| `429` | Too many messages at once, or the workspace has as many runs going as its [run limits](/operate/configuration/#run-limits) allow. Send it again after `Retry-After`. |
| `504` | No answer came within 30 seconds. The run goes on, and its result is in Runs. |

**To answer before the run is over, add a [Reply step](/build/steps/#with-a-reply-step).** The visitor has the
answer as soon as it runs, and what comes after it takes as long as it needs.

A chat without one replies when its whole run is over, so a **Wait** beside the reply holds it back too. Saving warns
you when Waits of 30 seconds or more, or a **Wait for event** that can take that long, leave a visitor
without a reply. It adds up those that follow one another, an event at the longest it can take, but not the
rounds of a loop, and it doesn't look into workflows the chat calls.

### What a visitor reads

`reply` is what the Reply step says, or `null` when the run came to none. Without a Reply step it is what the
last step returned, or `null` when that step didn't run or returned nothing, and a
loop with nothing after it gives [a list with an entry for each
round](/build/steps/#without-one). Of the
other steps, `reply` holds only what the step that answers puts into it, so look at that step before you give
the address to anyone:

- **An AI Agent's answer comes without the tool calls it made.** With other words around it, `{{agent}}` becomes a
  text that has them in it: write `{{agent.text}}` there.
- **A step that failed and is set to *Continue* reads `{"__errored":true}`**, without its error. The
  error does reach the visitor when you write it into a text, as `{{risky}}` does, or copy it into
  something new in a Code step.

**With more than one last step, the one that ends last answers.** When two ways run side by side,
that can be another one for each message, and the visitor may read what a step that saves a record
returned. To always give the same answer, add a Reply step. The two ways of an If are no problem, since only one of them runs, nor is a
**Wait** with nothing after it, which returns nothing and never answers beside another step. Saving
warns you when two last steps are sure to run together.

### The session id must be random and secret

`sessionId` groups the messages of one conversation, and reaches the workflow as
`{{trigger.sessionId}}`. Leave it out of the first message and Sarati makes a random one, which the
answer returns as `session_id`; send that one with the messages after it.

If your site picks its own, make it random and tell it only to that visitor. **Never use a customer
number, an email address or anything else that can be guessed.** Sarati itself keeps no memory of a
conversation from one message to the next, but a workflow that saves or looks up something by
`{{trigger.sessionId}}` treats whoever sends that id as the same visitor.

### An agent's steps while it works

The editor's **Try it** shows each tool an AI Agent calls while it works. Those steps carry what the
tools were sent and what they returned, so only a signed-in person who may open the workflow can
follow them. A visitor to the chat address can't, and neither can an API key.

## Setting a schedule

Under **Repeats**, choose how a schedule comes round:

| Repeats | Runs |
|---|---|
| Every few minutes | At the distance you set, day and night. |
| Every day at | Once a day, at the time you set. |
| Every week on | At the time you set, on the days you pick. |
| On a cron schedule | Whenever the [cron expression](https://en.wikipedia.org/wiki/Cron#Cron_expression) says, for anything else, such as the first of each month. |

A time holds in the timezone you choose, and goes on holding there when the clocks change. On the day they go
forward, a time that is skipped runs an hour later: 02:30 runs at 03:30, and where they change at midnight, as in
Cairo, 00:30 runs at 01:30. On the day they go back, a time that comes twice runs once, the first time.

The step on the canvas says when it runs, such as *Weekdays at 9:00 AM*, with the city behind it where the clocks
aren't yours: *Weekdays 9:00 AM London*. Once it is live, the workflow's overview says it in full, for example
*Every day at 9:00 AM, Asia/Dubai*, and when its next run is, by your own clock.

## Schedules and polled app triggers

A schedule, or an app trigger that checks a feed, moves on (past the time it fired, or past the items
it found) only once each run it starts is recorded and started. A check that fails part of the way is
made again, and a run it had already started does not run twice. The items one check finds each start
their own run, and those runs go on side by side.

One check starts at most 100 runs, for the oldest items first. The rest start at the next checks, a
minute apart, and none is left out: 1,000 rows pasted into a sheet take about ten minutes. Meanwhile
the workflow overview says that more are waiting.

If an app lists more at once than one check can read, which takes 25,000 items or more, the trigger
goes on from there, and what came after them starts no run. The overview says so, with the time.

*New task* in Asana starts a run for each task that is new to the project, whether it was created there
or moved in from another one. A task taken out and put back starts nothing. In a project that holds more
than 5,000 tasks when the trigger goes live, only tasks created from then on start a run.

A schedule starts its next run on time, even while its last one is still going, or while an app takes
long to answer. If two at once would do harm, give it more time between runs. An interval counts from
the minute the last run started in: after a run at 9:00:36, *every 15 minutes* runs again at 9:15.

App triggers are checked five at a time, and the next round begins when the last one is done. So while
one of them works through a large import, the others can be checked a little less often than every
minute.

## Changing a live app trigger

An app trigger that is live in an environment is registered with the app — a webhook in GitHub or
Stripe, a subscription, or a place in a polled feed. Promoting a version that changes the trigger's
type or its settings, or giving the environment a different account, replaces that
registration:

1. The old one is deleted, with the account and settings that created it.
2. The new one starts fresh from that moment; it never picks up where the old one was.

Until the new one is in place, an old polled trigger is not checked, so nothing it finds starts the
version you promoted.

A version whose trigger the environment's account can't serve is refused when you promote it, so
nothing is replaced. If the account stops being active after the promote, before the trigger is
replaced, what is live stays at the app but starts no run, and the change waits until the account is
active again. If the new trigger is for another app, the old one is taken down all the same, and the
new one waits for its account; see
[Triggers listen as the environment's account](/run/environments/#triggers-listen-as-the-environments-account).

A promote that changes only other steps, or where the trigger sits on the canvas, replaces nothing:
a polled trigger carries on from where it was.

Renaming the environment replaces a webhook the same way, because the address the app calls carries
the environment's name: the webhook at the old address is deleted and one is registered at the new
one. While the account the webhook was registered with isn't active, neither can be done, so the
rename is refused; see [Rename and delete](/run/environments/#rename-and-delete).

If the app can't delete the old webhook, or doesn't answer within ten seconds, the new trigger goes
live anyway, and the delete is tried again every fifteen minutes — even after you remove the trigger,
its workflow or its environment. No delete is sent with an account that isn't active: it waits until
the account that registered the webhook is active again. An app that allows one webhook per address,
such as GitHub, gets that delete first when a trigger is registered again at the same address. While
the old webhook's account isn't active, that delete is made with the account registering the new
one, if it can reach the webhook, and counts only once the app answers that it deleted it.
A webhook that a live trigger has registered again is never deleted: Typeform keeps one webhook per
form for each workflow environment, and a new trigger on that form takes it over.

If the app refuses the delete, because the key may not delete webhooks or no longer works, Sarati keeps it and
sends it again after you [replace the key](/build/connections/#replace-a-key). Until then the service log names the
webhook and the repository or form it is on (at warn level), so you can also delete it in the app yourself. Your
trigger runs either way. Only once the account that created the webhook is removed is its delete given up, which the
log says too.

A registration that failed to start shows its error on the workflow overview, which reads **Not
listening**, and is retried every fifteen minutes, when you publish or promote again, and when the
service starts. Until it has started, the trigger fires nothing: a polled trigger whose feed could
not be read when it started is not checked, so it never fires the items that were already in its feed.

The workflow list says the same as the overview, in place of *Active*.

When a check of a polled trigger or a schedule fails, the overview reads **Live, but its trigger is
failing** and gives the error. No runs start until a check works. That check clears the error by
itself and picks up from where the trigger stopped.

When a webhook's live version can't run, it reads **Live, but its calls are refused** and gives the
reason and the time of the last refused call. The next call that is accepted clears it, and so does
another version. A trigger that listens to an app and whose live version can't run reads **Live, but its
trigger is failing** until another version is live. So does one from a one-click app that the app no longer lets Sarati
renew, until it can be set up there again.

Composio pauses a one-click trigger when its account expires. Sarati looks every fifteen minutes. If the account
has expired, it reads as expired everywhere, and the overview reads **Not listening** until you connect it again
and assign it. If the account still works, Sarati first tries to set the trigger up again. If that doesn't
help, the overview reads **Live, but its trigger is failing** until Composio runs the trigger again. Events from
the time in between are not caught up. In an organization that uses a Composio key of its own, Sarati
notices neither the pause nor the expired account yet.

Calls turned away for a wrong signature don't show here, as anybody who knows the address can send them.

[You're emailed](/run/runs/#when-its-trigger-stops-working) when a trigger goes on not working.

When there is more to start than the [run limits](/operate/configuration/#run-limits) have room for, it
reads **Live, waiting for other runs to finish**. What is waiting starts by itself once there is
room, at one of the next checks.

### Events that wait for room

An event an app sends while the workspace is full waits in Sarati for up to 24 hours. That covers one-click
triggers and the webhooks Sarati sets up in an app. The overview says how many wait and since when. They
start in the order they came, on the version that is live by then.

- **Publishing another version** keeps them, as long as the trigger stays the same. So does connecting the
  same account again and assigning it, for GitHub, Gmail, Google Sheets and Google Drive. Other apps don't
  tell Sarati whose account it is, so there the events are thrown away.
- **Changing the trigger's settings, or its account,** throws them away. The overview then says how many and
  when. Removing the trigger or its connection, [switching the workflow off](/version-control/save-version-publish/#switching-a-workflow-off),
  taking it offline and deleting it remove them too.
- **After 24 hours** an event is recorded as a failed run: *This event couldn't start for 24 hours.* It
  says when the event came, so you can look it up in the app, and it counts for the
  [failure emails](/run/runs/#when-a-workflow-fails-youre-emailed).
- **At most 100 wait for one trigger, and 20 MB for one workspace.** After that the app is told to send the
  event again later. Not every app does, so the overview says when that was.

A call to a **Webhook** step, a form or a chat never waits: whoever sent it gets `429` at once and can send
it again.

## Localhost and inbound triggers

A webhook is a push. A service on the internet cannot reach `http://localhost`.

For local development, expose your instance with a tunnel and set `PUBLIC_BASE_URL` to the public
URL so generated webhook URLs are the ones a sender can actually reach.

If the tunnel's address changes, update `PUBLIC_BASE_URL` and restart. Webhooks registered with apps
move to the new address when the service starts, except one whose account isn't active: it moves once
the account is active again. A URL you gave a sender yourself has to be updated there.

Your own `curl` on the same machine works without any of this.
