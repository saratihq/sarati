---
title: Configuration
description: Every setting goes in your install's .env.
---

Settings go in the `.env` file in the `sarati` directory the installer created — one container or
five, the same file. Then:

```bash
cd sarati && docker compose up -d
```

Running it by hand without the installer, they are `-e` flags instead:

```bash
docker run -d --name sarati --stop-timeout 30 -p 8080:8080 -v sarati:/data -e LOG_LEVEL=debug sarati/sarati
```

Four values are owned by the install and should not be set by hand: `SECRET_KEY`, `FERNET_KEY`,
`CORS_ORIGINS` and `FRONTEND_URL` — those follow `SARATI_URL` and the generated secrets. So is
`DATABASE_URL`, except to run one container on [your own Postgres](/start/install/#your-own-postgres).
`PUBLIC_BASE_URL` follows `SARATI_URL` as well, and is the one address you may
[set apart](#commonly-set). [Your own domain](/operate/own-domain/) walks through changing the address.

## What the installer writes

A one-container install needs no generated secrets at all — the container writes its own into the
data volume, beside the database they decrypt. Only a five-container install has the three key rows
below.

| | |
|---|---|
| `COMPOSE_PROJECT_NAME` | This install's name. `docker compose` in this directory acts on it, and its volumes are named after it, so changing it points at a different, empty install. |
| `SARATI_STACK` | `single` or `compose`: the shape the install was built with, which the installer keeps. |
| `SARATI_URL` | The one origin everything is reached through. |
| `SARATI_PORT` | Host port for the proxy, 1 to 65535, optionally after an IP address to listen on, like `127.0.0.1:8080`. Default `8080`. |
| `SARATI_VERSION` | Image tag. Default `latest`. |
| `SECRET_KEY` | Signs sessions. Rotating it signs everyone out; two-step backup codes keep working. |
| `FERNET_KEY` | Encrypts stored credentials and two-step authenticator keys. **Lose it and they are unrecoverable:** people with two-step on then sign in with a backup code, turn two-step off with another and set it up again. |
| `POSTGRES_PASSWORD` | The bundled database's password. |

## Commonly set

```bash
# The one address everything is reached through — change it when you put Sarati behind a domain.
SARATI_URL=https://sarati.example.com

# Where third parties send webhooks, and where agents sign in to /mcp. It follows SARATI_URL; set
# it only when inbound traffic arrives somewhere else, such as a tunnel in front of a laptop
# instance. Agent sign-in needs it https, or plain http on this machine.
PUBLIC_BASE_URL=https://your-tunnel.example.com

# trace | debug | info | warn | error. Empty → info.
LOG_LEVEL=

# How long a run nothing on this instance holds may stay in flight since it started or last resumed
# from a wait before it is declared dead. 0 turns that off; a run past RUN_MAX_ACTIVE_SECONDS is
# still stopped.
RUN_MAX_DURATION_SECONDS=3600

# Schedule and polling cadence. 0 disables; pg-boss will not go below 60.
TRIGGER_POLL_INTERVAL_SECONDS=60

# Requests one person, key or agent may send — see "Rate limits".
THROTTLE_LIMIT=60
THROTTLE_TTL_MS=60000
MCP_CALLS_PER_MINUTE=240

# Address ranges of a proxy in front of Sarati's own, space-separated — see "Behind another proxy".
SARATI_TRUSTED_PROXIES=

# One container only: the header a platform's edge writes each visitor's address into — see
# "A platform's edge".
SARATI_CLIENT_IP_HEADER=

# The largest request in bytes. Sign-in and agent sign-in take 64 KB at most, whatever this says.
MAX_REQUEST_BODY_BYTES=2097152

# The Claude model the AI composer calls — change it when your Anthropic key cannot use this one.
COMPOSER_MODEL=claude-opus-4-8

# Where the AI composer reaches Claude, when that is your own gateway: everything written to the
# composer, and its key, goes there. Empty is Anthropic itself. AI steps in a workflow don't use it.
ANTHROPIC_BASE_URL=
```

## Run limits

Every run runs within limits, so one workflow can't run forever or take an instance over. The
defaults leave a normal install alone; lower them on an instance strangers can use. Each number but
the last applies per workspace, `0` turns that limit off, and none but the last may be more than
`2147483647`. Every
organization is a workspace with numbers of its own, and anyone signed in can create organizations,
so the workspace limits bound what runs at once in one workspace, not what one person runs.

| Variable | Default | What it limits |
|---|---|---|
| `RUN_MAX_STEPS` | `250000` | Steps one run may take: every action, Code step, AI Agent model or tool call and sub-workflow call, the steps of every workflow it calls included. |
| `RUN_MAX_LOOP_ROUNDS` | `250000` | Loop rounds one run may take: a **Loop**'s items plus its while rounds, over every loop in the run. |
| `RUN_MAX_ACTIVE_SECONDS` | `86400` | Seconds a run may stay in flight, counted from its start, the last time it came back from waiting, or the service's last start, whichever is latest — so a restart, like the end of a wait, starts its clock again. Time the whole run is parked — on an approval, or a long **Wait**, a **Wait** in a workflow it calls included — never counts, and nor does time the service is down. A branch parked beside a busy one doesn't stop the clock. |
| `WORKSPACE_MAX_RUNNING_RUNS` | `1000` | Runs one workspace may have running at once. A run with a branch busy beside a parked one is running. |
| `WORKSPACE_MAX_UNFINISHED_RUNS` | `10000` | Runs one workspace may have running or waiting — on an approval or a timer — at once. |
| `UNFINISHED_RUNS_MAX_BYTES` | a quarter of the memory Node gives the service | Memory all running and waiting runs of the instance may hold together before a new one is refused, in bytes. One workspace may hold half of it, so an instance with a single workspace gets only half unless you raise the number. |

- **A run past one of its limits ends** in `error`, reading *Run limit reached:* and naming the limit
  and the variable that raises it. The step that would have crossed it does nothing, and no error
  output or *Continue* absorbs it. A run takes the limits in force when it started, and keeps them
  through a restart. A workflow another run calls counts toward that run's steps and time, so its
  history names the run that called it.
- **A run past its time** is ended at its next step, or by the reaper within five minutes when a step
  is still in flight. The step in flight finishes, because a request that has gone out can't be taken
  back; it isn't tried again, and nothing after it starts.
- **A run the workspace has no room for** is refused before anything is recorded: the caller gets
  `429` with a `Retry-After` header, a webhook is answered `429`, and a schedule or polling trigger
  keeps its place and takes the event on its next poll. In a workspace that stays full, a schedule can
  start late, as events that already wait take the room first. A branch test needs room for both of its runs,
  or runs neither, and a live run over MCP that is refused costs none of the caller's hourly live runs.
  A run another run calls is never counted or refused.
- **An event an app sends while there is no room waits** for up to 24 hours, or for
  `RUN_HISTORY_MAX_AGE_HOURS` if that is shorter, and starts by itself once there is some
  ([more](/build/triggers/#events-that-wait-for-room)). This needs the checks every minute: with
  `TRIGGER_POLL_INTERVAL_SECONDS=0` or `PGBOSS_ENABLED=false` nothing waits, and the app gets `429`. Then the
  event runs only if the app sends it again: Composio tries four times within about 15 seconds, GitHub
  never does. If you switch the checks off while events wait, those stay in the database, data included,
  until you switch them on again.
- **What unfinished runs hold in memory** is counted for the whole instance. Until it ends, a run keeps
  its trigger's data, its steps and every result so far in memory, also while it waits. A new run that
  would take all of them past `UNFINISHED_RUNS_MAX_BYTES`, or its workspace past half of it, is refused
  the same way, with `429`; a run with no other beside it is always let in. A run already going is never
  stopped for it. Only while the memory is full, and only for a run that has taken more than an even share
  since it filled up, is a step's result not kept: the step fails although it did its work, with an error
  an error output or *Continue* catches. What the runs take can bring them to twice the number, a little
  more with thousands of runs, and what waited through a restart comes on top, so raise it only on a
  machine with the memory for that.
- **After a start that failed**, the next one ends the largest unfinished runs, each saying why, until the
  rest fit twice `UNFINISHED_RUNS_MAX_BYTES`, or once it when the start before failed too. A start after a
  normal stop, after one that stayed up for a minute, or after one that failed for another reason, such as
  a port in use, ends none.
- **Tests of a single step** are counted on their own: a workspace may have as many running at once as
  `WORKSPACE_MAX_RUNNING_RUNS` allows runs, and never more than 20. One more is refused with `429`
  until one finishes.
- **A run that can't survive a restart** — a dry run, a run that ran while `DBOS_ENABLED=false`, a
  run whose start was not yet saved to DBOS, or any run when the service starts again with DBOS off —
  and was going when the service stopped is ended as it starts again, so it holds no place in its
  workspace.

For an instance open to anyone, something like this — and, since every person can make workspaces
that each get these numbers, gate sign-up too ([open sign-up](#open-sign-up)'s checks and
`SIGNUP_ALLOWED_DOMAINS`, [`OIDC_ALLOWED_DOMAINS`](#single-sign-on), or invites):

```bash
RUN_MAX_STEPS=1000
RUN_MAX_LOOP_ROUNDS=1000
RUN_MAX_ACTIVE_SECONDS=600
WORKSPACE_MAX_RUNNING_RUNS=3
WORKSPACE_MAX_UNFINISHED_RUNS=20
RUN_MAX_DURATION_SECONDS=900
```

## Workflow size

One workflow holds at most:

| What | Most |
|---|---|
| Steps, its trigger included | 1,000 |
| Connections | 5,000 |
| Cases of one **Switch** | 200 |
| Characters of a step's name | 200 |
| Characters of the keys that lead to one value in a step | 1,000 |

The keys are counted from `parameters` on, with a dot between two: `parameters.data.email` has 21.

A save that would hold more is refused and says what is over, from the editor, the API and an agent
alike, and so is a merge whose result would. Move part of the workflow into one of its own and
call that with a [**Call workflow**](/build/steps/) step; shorten a name or a key. These numbers can't be
changed.

A workflow that was already larger keeps opening, running, publishing and rolling back as it is
saved. Saving it again asks for it to be within the maximum.

In a few drawings a run [ends once an error output has handled a failure](/build/canvas/#where-an-error-output-cant-lead).
When several steps there share an error path, the run holds a copy of that path for each of them. Counted that
way, a workflow may come to at most 10,000 steps and 4 MB: 300 steps that share an error path of 10
come to 3,300. A save over that is refused too: *This workflow is too large to run*. Let fewer steps
share a long error path, or split the workflow. One saved before still opens. Each
run of it fails with that reason, and from v0.2.38 on publishing or promoting it is refused, until it is
saved smaller. One that others call as a step may come to 50,000 steps and 20 MB: up to there it still goes
live, and still runs where it is called.

## Run history and step output

Finished runs are deleted a while after they finish, and one step may return only so much data, so a
disk does not fill with old runs or one step's oversized answer.

| Variable | Default | Open to strangers | What it sets |
|---|---|---|---|
| `RUN_HISTORY_MAX_AGE_HOURS` | `336` | `24` | Hours a finished run is kept, counted from when it finished, with its steps, the files they stored and its durable record. `0` keeps every run. A run still running or waiting is never deleted, and each person's latest completed run of a workflow and the runs an open review's test shows keep their history. See [How long runs are kept](/run/runs/#how-long-runs-are-kept). |
| `STEP_OUTPUT_MAX_BYTES` | `4194304` | `1048576` | The most one step may return, measured as the JSON it is stored as. A step returning more fails with an error an error output or *Continue* can catch. A step's input may hold four times as much once its references are filled in, and so may a text or JSON response it reads; one run may keep 16 times as much in all, at least 32 MB. `0` is no limit for any of them, nor for what [a run's conditions compare](/run/runs/#limits); what a built-in step works out itself still stops at 16 MB then. Files are stored apart and do not count; each may be 25 MB. |

Old runs are deleted when the service starts and every 15 minutes; with `PGBOSS_ENABLED=false`,
only when it starts.

## Rate limits

A signed-in request counts for the person who sent it, from whatever address, so an office behind one
address doesn't share a limit. Each API key and each connected agent has a count of its own, so a
runaway script never locks its owner out of the browser.

| Variable | Default | What it sets |
|---|---|---|
| `THROTTLE_LIMIT` | `60` | Requests each person, key or agent may send one API route in `THROTTLE_TTL_MS`. Some routes have a number of their own, such as 240 for the run list and an open run, and this doesn't change those. |
| `THROTTLE_TTL_MS` | `60000` | The milliseconds `THROTTLE_LIMIT` counts over. |
| `MCP_CALLS_PER_MINUTE` | `240` | Requests a minute each agent, key or person may send `/mcp`. `0` is no limit. |

- **All of one person's keys and agents together** get twice each number.
- **Settings only a signed-in person can use,** such as sessions, keys and two-step verification,
  count per sign-in, so a stolen session can't use up the tries its owner needs to end it. Ten wrong
  passwords or codes there in an hour [pause that device
  alone](/operate/users/#too-many-wrong-tries-on-a-device-thats-signed-in). Confirming it's you, and
  changing a password or an email address, count per address as well.
- **Requests that aren't signed in count per address:** sign-in, five attempts a minute, sign-up,
  webhooks and chat. The sign-in screen itself may be opened 300 times a minute from one address, so
  an office doesn't use it up.
- **Refused keys and tokens count per address too:** past 240 in a minute, that address has every key
  or agent token Sarati hasn't accepted lately refused unread. People signed in there aren't affected.
- **A connected agent** may renew its sign-in 10 times a minute.
- **Steps in a run don't count.** [Run limits](#run-limits) cover those.

A request over a limit is answered `429` with a `Retry-After` header and the wait in words: *Too many
requests. Try again in 24 seconds.* Counts are kept in memory and start again when the service does.

## Behind another proxy

Requests that aren't signed in count per visitor address — an IPv6 visitor per `/64`, which one
subscriber is handed whole — sign-in's five attempts a minute included. Sarati's own proxy works that address
out and hands it on, so nothing needs setting when visitors reach it directly. When another proxy sits
in front — Cloudflare, a load balancer, your own nginx — every visitor arrives from that proxy's
addresses and they all share one limit, so one visitor's failed sign-ins lock everyone out. List the
proxy's addresses so each visitor's own is used:

```bash
# Cloudflare's published ranges, from https://www.cloudflare.com/ips/ — space-separated.
SARATI_TRUSTED_PROXIES=173.245.48.0/20 103.21.244.0/22 2400:cb00::/32
```

- **How the address is read:** from the right of `X-Forwarded-For`, skipping only the listed ranges,
  so a visitor cannot choose their own by sending the header. `private_ranges` stands for every
  private range, for a proxy on your own network.
- **List only proxies you run or pay for:** an address in a listed range can claim to be any visitor.
- **`CF-Connecting-IP` is read only if `SARATI_CLIENT_IP_HEADER` names it:** anyone can send it to a
  server that Cloudflare does not front.

Sarati never sends `Strict-Transport-Security`, the header that makes a browser insist on `https://`.
Set it at your own proxy, and only once everyone reaches Sarati by `https://`. Set too early, it locks
people out: in a browser that has seen it once, the plain `http://` address under that name stops
working until the header's `max-age` runs out, even after you remove the header. Start with a short
`max-age`, such as five minutes.

### A platform's edge

Some platforms run the one container behind an edge of their own whose addresses change and are not
published, so there is nothing to list. Railway is one. Name the header that edge writes each
visitor's address into instead:

```bash
# Railway's edge writes X-Real-IP: https://docs.railway.com/networking/public-networking/specs-and-limits
SARATI_CLIENT_IP_HEADER=X-Real-IP
```

- **Only where the edge is the only way to reach the container and replaces the header on every
  request.** Anywhere else, anyone can send the header and name any address, so sign-in attempts
  become unlimited. On Railway that means no TCP proxy on the service, and nothing but your own
  services on its private network.
- **The header is read from whoever connects,** unless `SARATI_TRUSTED_PROXIES` lists ranges too:
  then only an address in them can name a visitor, and anything else counts as the address it
  connects from.
- **One header name, of letters, digits and hyphens.** `X-Forwarded-For` and `Forwarded` are
  refused, since a visitor can add to them; for a proxy that writes those, list it in
  `SARATI_TRUSTED_PROXIES`. A refused value stops the container as it starts, with a line naming
  `SARATI_CLIENT_IP_HEADER`.
- **One container only:** a five-container install's proxy reads `SARATI_TRUSTED_PROXIES` alone.

Once it is set, send one request from your own connection with a made-up address in the header,
`curl -H 'X-Real-IP: 203.0.113.7' https://sarati.example.com/api/health` for Railway's. `client_ip`
on the newest `handled request` line of the container's log must be your own address — neither the
edge's nor `203.0.113.7`. If it is `203.0.113.7`, the edge passes the header on: unset the variable.

### A Cloudflare Tunnel

`cloudflared` connects to Sarati itself, so tunnel requests arrive from wherever `cloudflared` runs —
not from Cloudflare's ranges, which change nothing here. Cloudflare has already put the visitor on
`X-Forwarded-For`; list the address Sarati sees `cloudflared` connect from. To find it, send one request
through the tunnel and read `client_ip` on the newest `handled request` line of the proxy's log: while
`SARATI_TRUSTED_PROXIES` is empty, that is the address that connected. The log is `cd sarati && docker
compose logs proxy` for five containers, and `cd sarati && docker compose logs sarati` for one. Once
the address is listed, the same line shows each visitor's own address.

With `cloudflared` on the same machine as Docker, that is Docker's gateway address, which every other
connection to the published port from that machine shares — and anything arriving from a listed
address can name its own. List it only where nobody else reaches that port. Leaving
`SARATI_TRUSTED_PROXIES` empty is safe: tunnel visitors then share one limit, and nobody can name an
address.

### The service and agent images without Sarati's proxy

Running the `sarati-service` and `sarati-agent` images behind a proxy of your own instead of the
bundled one, set the same two values on both:

- **`TRUST_PROXY_HOPS`:** the number of proxies in front that each append to `X-Forwarded-For`. Its
  default, `0`, uses the connecting address. Counting too few only makes visitors share a limit;
  counting too many lets any visitor write the address their limits count against, so sign-in attempts
  become unlimited. The agent sends the address it reads on to the service with every call, so the two
  must agree. It is also the address each request log prints.
- **`LISTEN_HOST`:** the interface each listens on, on its `PORT`, the only port either opens. A trusted
  hop is believed whoever connects, so bind them where only your proxy can reach — `127.0.0.1` when it
  runs on the same machine. Unset, they listen on every interface.

The one-container image and `docker-compose.yaml` set `TRUST_PROXY_HOPS=1` for Sarati's own proxy, and
the one-container image binds both to `127.0.0.1`.

## Not here: the two platform API keys

Three settings are **not** environment variables — the Composio API key and its webhook signing
secret (managed connections), and the Anthropic key (the AI composer). They belong to a **user or an
organization** and are set under **Provider keys** in Settings in the running app — **Settings → Keys**
for your own, the organization's page for an organization's — where each takes effect
immediately — no restart, no redeploy. The one exception is an instance that gives everyone
[its own Composio account](#one-composio-account-for-the-whole-instance).

Working inside an organization, you use that organization's keys and its owners and admins set them.
Working outside one, you use your own. They are encrypted at rest with `FERNET_KEY`, like every stored
credential, and the API never reads any of them back.

Setting `COMPOSIO_API_KEY`, `COMPOSIO_WEBHOOK_SECRET` or `ANTHROPIC_API_KEY` in `.env` does nothing.
If you are upgrading and had them there, enter them once in Settings and delete the lines.

## One Composio account for the whole instance

An instance anyone can try — a public demo, a classroom — can connect everyone's apps through **one
Composio account of its own**, so nobody needs a Composio key. Each person still adds their own
Anthropic key in Settings if they want the AI composer.

```bash
# Both or neither — the service stops at boot naming the one missing, and the limit below needs both.
INSTANCE_COMPOSIO_API_KEY=ak_…
INSTANCE_COMPOSIO_WEBHOOK_SECRET=whsec_…
# App actions each person may run on it per UTC calendar month. Default 500; 0 runs none.
INSTANCE_COMPOSIO_MONTHLY_ACTIONS_PER_PERSON=500
```

With them set:

- **Every connection, step and trigger uses this account.** Settings shows *Managed connections
  (Composio) · Provided by this instance* with nothing to enter, and nobody — owner, admin or member —
  can set or remove a Composio key there or through the API (`409`). Keys people stored earlier are
  kept but unused, and come back if you unset the variables.
- **Each person has a monthly allowance of app actions,** so one person cannot use up the account for
  everyone. Every request the account sends to an app counts once, charged before it is sent to the
  person whose connected account it runs as — a step, a test, an AI Agent's tool call, an account
  check on connect, a dropdown in the step inspector, each page of a listing and each retry. A step
  that runs as an [environment's account](/run/environments/) is charged to that account's owner.
  An [API key](/agents/api-keys/#scopes) spends it outside a run only if it has `connection:write`.
  Settings shows each person their count and when it resets: midnight UTC on the first of the month.
  Past the limit a step fails naming the limit and the reset date
  ([the message](/operate/troubleshooting/#a-step-says-the-monthly-limit-of-app-actions-is-used-up));
  nothing is sent. `0` turns app actions off while connecting still works. For no limit, leave the
  variables unset instead — then each person or organization uses its own key.
- **Trigger events are counted, not limited.** Each delivered trigger event is counted for the
  account's owner and shown in Settings, but none is held back.
- **Gmail's new-mail trigger is Composio's *New Gmail Message Received Trigger***
  (`gmail.gmail_new_gmail_message`). Composio watches the inbox itself, and each mail it delivers is
  one trigger event. Sarati's own *New Email* trigger (`gmail.gmail_new_email_received`) is not
  offered: it asks Gmail with an app action on every poll (once a minute by default,
  `TRIGGER_POLL_INTERVAL_SECONDS`) whether or not mail arrived — 1,440 a day, which would use up the
  default limit in about eight hours. In a workflow that already has it, the trigger never checks, and
  its status names the one to use instead.

Set it up once:

1. Use a **Composio project of its own**. Composio sends a project's trigger deliveries to one URL, so
   another install on the same project stops receiving its own, and every connected account, Sarati
   user id and tool call shows in that project's dashboard — say so in the instance's terms.
2. In that project's webhook settings, send deliveries to `<PUBLIC_BASE_URL>/api/hooks/composio`, and
   copy its signing secret into `INSTANCE_COMPOSIO_WEBHOOK_SECRET`. Keep both values only in the
   instance's environment: anyone holding the secret can sign a delivery for every person.
3. Size the limit against the plan. On Composio's free plan, apps signed in through Composio's own
   OAuth apps — how Sarati connects them — share a smaller part of the monthly tool calls and trigger
   events, requests through its proxy (most of Sarati's own actions use it) the smallest part, and the
   plan pauses at its limit for everyone until the month turns. Check
   [Composio's pricing](https://composio.dev/pricing) and your dashboard's usage page, then set the
   limit so that the people you expect, times the limit, fits — or gate sign-up
   ([`OIDC_ALLOWED_DOMAINS`](#single-sign-on) or invites), since every account gets its own allowance.

Changing `INSTANCE_COMPOSIO_API_KEY` to another project, or turning it on for an install whose people
already connected apps with their own keys, leaves those connections in the other project: each person
connects their apps again. Turning it off does the same the other way: the connections made through
the instance's account stay in its project, so each person connects those apps again with their own
key.

## Email

With a mail transport set, an invite is emailed to the address it names, and its link still shows
in **Settings → Organization → Members** for you to share, and a password sign-up through an invite is
confirmed by a code emailed to its address before the account is made
([Confirming the address](/operate/users/#confirming-the-address)), as is a new address someone
[changes their email](/operate/users/#name-and-email) to. Without one, nothing is emailed: copying
that link is how an invite reaches someone, the account is made as soon as the person signs up, its
address only vouched for by the invite, not confirmed — once you turn email on, each such person can
confirm theirs from Profile; see
[An address an invite vouched for](/operate/users/#an-address-an-invite-vouched-for) — and no
account's email can be changed, since nothing can prove the new address. Set one transport in
`.env` and run `docker compose up -d`:

```bash
# SMTP: your provider's relay. The port decides TLS — see below.
SMTP_HOST=smtp.example.com
SMTP_PORT=587
SMTP_USERNAME=
SMTP_PASSWORD=
# Or Resend's HTTPS API, where the host blocks outbound SMTP. Never both.
RESEND_API_KEY=
# Who mail comes from: "Name <address>", or an address alone, shown as Sarati. Required with either.
EMAIL_FROM="Sarati <no-reply@mail.example.com>"
```

- **TLS follows the port.** 465 and 2465 speak TLS from the first byte; any other port must upgrade
  with STARTTLS, and a server that doesn't offer it is sent nothing. A mail server on this machine
  (`127.0.0.1`, `localhost`) is upgraded whenever it offers STARTTLS. There is no `SMTP_SECURE`.
- **Certificates are always checked.** For a relay behind a private authority, mount its
  certificate and set `NODE_EXTRA_CA_CERTS` as in
  [A provider behind a private certificate authority](#a-provider-behind-a-private-certificate-authority).
- **The username and password are read as written** — spaces, `/` and `+` included. Leave both
  empty for a relay that takes no login.
- **Links are built from `FRONTEND_URL`**, which `SARATI_URL` sets. With a transport set, it must be
  the bare address people reach Sarati at.
- **Each organization's invites are emailed 50 a day, and so are each person's, across every
  organization they invite into, shared with every account their invites signed up and every
  account those invites signed up in turn.** An invite counts once its email is sent or tried. Past
  either, in any 24 hours, an invite is still made, and its link is the way to send it. An invite
  that wasn't emailed counts the first time someone signing up through its link is emailed a code,
  or told their address already has an account; past either, that sign-up is told when to try again
  and nothing is sent. Revoking an invite, or deleting its organization or the account that sent
  it, doesn't give its place back. Where [sign-up is open](#open-sign-up), every invite counts the
  moment it is made, emailed or not, and past either none is made.

### Emails about failed workflows

Once a transport is set, [whoever made a workflow is emailed when it fails](/run/runs/#when-a-workflow-fails-youre-emailed)
or [its trigger stops working](/run/runs/#when-its-trigger-stops-working).
Nothing else needs setting up.

| Variable | Default | What it sets |
|---|---|---|
| `FAILURE_EMAILS_PER_DAY` | `20` | The most of these emails the instance sends in any 24 hours, to everybody together. `0` sends none. |

At the most, the others wait, and the log says how many once a day:
`10 email(s) about failed workflows are held back: 20 were sent in the last 24 hours, …`. The default leaves
room for sign-up codes and invites on a free plan of 100 emails a day; raise it if yours allows more.
With `PGBOSS_ENABLED=false` none is sent.

### What stops the service at boot

The service stops at boot, naming the variable and never its value, when `SMTP_PORT`,
`SMTP_USERNAME` or `SMTP_PASSWORD` is set without `SMTP_HOST`; when only one of `SMTP_USERNAME`
and `SMTP_PASSWORD` is set; when both transports are set; when either is set without
`EMAIL_FROM`; when `EMAIL_FROM` is not one address, or a name and one address; when `SMTP_HOST`
is not a bare host name or IP address (the port goes in `SMTP_PORT`); or when `SMTP_PORT` is not a
whole number from 1 to 65535. `EMAIL_FROM` alone is a warning.

At boot, an SMTP transport connects and signs in without sending anything, then logs
`Sending mail from example.com through smtp.example.com:587 (STARTTLS)`, or why it can't yet.
Starting up never waits for it, and until the server answers, each invite says it couldn't be
emailed.

### Providers

| Provider | `SMTP_HOST` | `SMTP_PORT` | `SMTP_USERNAME` | `SMTP_PASSWORD` |
| --- | --- | --- | --- | --- |
| Resend | `smtp.resend.com` | 587, 2587, 465 or 2465 | `resend` | an API key |
| Amazon SES | your Region's SMTP endpoint, like `email-smtp.us-east-1.amazonaws.com` | 587, 2587, 465 or 2465 | the SMTP user name | the SMTP password — not your AWS access keys |
| Postmark | `smtp.postmarkapp.com` | 587 or 2525 | the Server API token | the same token |
| Cloudflare Email Sending | `smtp.mx.cloudflare.net` | 465 | `api_token` | an API token with Email Sending: Edit |
| Gmail or Google Workspace | `smtp.gmail.com` | 587 or 465 | your full address | an app password (2,000 messages a day) |

### Hosts that block outbound SMTP

Some hosts refuse mail ports: DigitalOcean blocks 25, 465 and 587 on every Droplet, Hetzner Cloud
blocks 25 and 465, and Railway turns SMTP off on its Free, Trial and Hobby plans. There, use
another port your provider offers (2587 or 2525), or set `RESEND_API_KEY` instead of `SMTP_*` to
send over HTTPS. A blocked port shows in the boot line as
`did not answer in time — this host may block outbound SMTP`.

### Your sending domain

Mail that fails these checks lands in spam or is refused, Gmail's and Yahoo's included. At your DNS
provider, for the domain in `EMAIL_FROM`:

1. Send from a subdomain, like `mail.example.com`, and verify it at your provider.
2. Publish the provider's DKIM records. Sarati doesn't sign mail itself; your provider does.
3. Publish the SPF record your provider gives you, for its bounce (return-path) domain.
4. Publish `_dmarc` with `p=none` and an address for reports, and tighten it to `quarantine` or
   `reject` once reports come back clean.
5. Turn off open and click tracking at your provider: it rewrites every link, the invite's
   included.

### What is sent and logged

An invite email names the organization, the person who invited them and the role, links to
`<SARATI_URL>/join/<token>`, and says when the invite expires. A sign-up, reset or email change
code email holds the 6-digit code and how long it works; an email change's goes to the new address,
a code that confirms an account's own address (Profile → **Confirm**) goes to that address, and once
a change is made the old one, when the account held it confirmed, or through an invite while no
other account held it confirmed, is told the account
signs in with another address now, shown as its first character and domain. An address an account
holds confirmed is sent, instead of a sign-up code, an email saying so, with the ways that account
signs in and a link to sign in, while one only an invite
[vouched for](/operate/users/#an-address-an-invite-vouched-for) is sent the code; an account with
no password and single sign-on connected, even beside Google or GitHub, is sent, instead of a reset
code, how to sign in there. A password reset or change, and a pause after too many wrong
passwords, are each emailed to the account, with a link to reset the password, and so is connecting
or disconnecting Google, GitHub or single sign-on, and turning two-step verification on or off,
new backup codes and a pause after too many wrong codes, or after too many wrong passwords or codes
on a device that's signed in, at an address the account holds confirmed,
or through an invite while no other account holds it confirmed. An email about a failed workflow names the
workflow, its environment, the step, how often and when it failed, and links to the run; it never holds the
error or what the run was given. None
of them loads a remote image or tracks anything. Resend gets an `Idempotency-Key` of `invite:<invite id>`,
`sign_up_code:<challenge id>:<send>`, `account_exists:<challenge id>:<send>`,
`password_reset_code:<challenge id>:<send>`, `reset_use_provider:<challenge id>:<send>`,
`password_changed:<random id>`, `sign_in_paused:<user id>:<paused until>`,
`method_connected:<identity id>`, `method_disconnected:<identity id>`,
`email_change_code:<challenge id>:<send>`, `email_changed:<challenge id>`,
`two_step_enabled:<random id>`, `two_step_disabled:<random id>`,
`backup_codes_regenerated:<random id>`, `two_step_paused:<user id>:<paused until>`,
`confirm_paused:<user id>:<time>` or `workflow_failed:<email id>`, so a request
it sees twice is sent once.

A code or notice is sent once what it is about is saved, and the answer never waits for it. When
the mail server or Resend can't take it right then, it is tried again after about 5 and then 30
seconds, and given up after the third try. If that last try found the provider down — unreachable,
failing on its side, or refusing the instance's key or sender — the instance then sends no email for
a minute. A refusal of that one message or its address, such as a mailbox the server doesn't know,
ends only that message and is not tried again. When Resend says its sending limit is spent — on its
free plan, 100 emails a day and 3,000 a month — that message is not tried again, and the instance
sends no email until midnight UTC, when Resend resets the daily limit. Resend names no reset for the
monthly limit, so the instance asks it again each midnight UTC, and the screens name no time.

While it sends none, every screen that asks for a code says no code was sent, why, and, where it is
known, when to try again, the same for every address and counting against none of its limits; a
screen already waiting for a code says one that hasn't arrived won't. Where Google, GitHub or single
sign-on is set up, the sign-up screens offer it, as it needs no email. An invite is still made, its
link shown to send yourself, and a notice is not sent later. An email about a failed workflow is the exception:
it waits and goes once email works again, for up to a day. One whose answer never came is tried up to three times, five
minutes apart, so over SMTP it can, rarely, arrive twice. Restart the service once a higher limit
is in place to send again sooner.

The log names each message by its purpose and id, and how the provider knows it — `Emailed invite
<id>: the mail server answered "250 …", Message-ID <…>` or `Emailed sign_up_code <challenge id>:
Resend id <…>`, to look up in the provider's logs, or `Could not email invite <id>:
MailRecipientRefused: …` with the server's reply codes — never the address, the link, the code or
what the message said. A spent limit is one line, `Could not email <purpose> <id>: MailLimitReached:
Email could not be sent: Resend's daily limit is reached, so no email is sent until <midnight UTC>
(Resend answered 429 daily_quota_exceeded)` — or, for the monthly limit, `… Resend's monthly limit
is reached, so no email is sent until Resend allows more, asking again at <midnight UTC> (Resend
answered 429 monthly_quota_exceeded)` — and each invite or notice not sent while none is sent is one
`MailPaused` line.

### Testing it

Send a test message from the server. It prints Resend's id for it, or the mail server's reply
accepting it and its `Message-ID`, to look up in the provider's logs — or why it wasn't sent:

```bash
cd sarati && docker compose exec sarati sarati-test-mail you@example.com
```

On a five-container install the service is `service` instead of `sarati`.

## Backups

**From v0.2.46 on**, the `SARATI_BACKUP_` settings make an encrypted copy every night, in a storage of your
own. They are for the one-container install, and [Nightly backups](/operate/backups/) explains each.

`SARATI_RESTORE`, together with `SARATI_ORIGINAL_IS_GONE=yes`, brings such a copy back into a new, empty
volume: [Get back from a copy](/operate/backups/#get-back-from-a-copy). Remove both once it is done.

## Integrations and auth

Sign-in (`AUTH_GOOGLE_*` and `AUTH_GITHUB_*` beside email and password, `OIDC_*` for your own
identity provider) and operator OAuth apps (`OAUTH_<PROVIDER>_CLIENT_ID` / `_CLIENT_SECRET`) are set
here too. With every auth variable empty, email and password is the way in. With
`LOCAL_AUTH_ENABLED=false` and no provider set, no one can sign in through the browser: the boot log
says so and names what to set, and scheduled runs, triggers and API keys keep working.

### Sign in with Google and GitHub

A **Continue with Google** and a **Continue with GitHub** button join email and password on the
sign-in screen, each once its two values are set. Neither turns passwords off, and neither lets
strangers in unless [sign-up is open](#open-sign-up): after the first account, only people with an
invite get one —
[Users](/operate/users/#google-and-github) says who. Put what Google and GitHub give you in `.env` and
run `docker compose up -d`:

```bash
# Google: an OAuth client of type "Web application".
AUTH_GOOGLE_CLIENT_ID=
AUTH_GOOGLE_CLIENT_SECRET=
# GitHub: an OAuth App.
AUTH_GITHUB_CLIENT_ID=
AUTH_GITHUB_CLIENT_SECRET=
```

**At Google** ([Google's guide](https://support.google.com/cloud/answer/15549257)):

1. Open the [Google Auth Platform Clients page](https://console.developers.google.com/auth/clients)
   and pick or create a project. A project not yet set up for Google Auth Platform asks you to do
   that first: choose **External** as the audience to let any Google account reach the sign-in, or
   **Internal** for only your Google Workspace organization's.
2. Click **Create client**, choose **Web application** as the application type, and name it.
3. Under **Authorized redirect URIs**, add `<SARATI_URL>/auth/google/callback`. Sarati needs no
   JavaScript origin. Google takes only an `https://` address on a domain name here — not a raw IP
   address — except `http://localhost` or `http://127.0.0.1` for trying it on this machine.
4. Click **Create**, and copy the client ID and secret into `.env` — Google shows the secret only
   now.
5. Nothing to publish: an External app starts out **Testing**, which limits sign-in to the test users
   on its **Audience** page — except for an app that asks only for `openid`, `email` and `profile`,
   as Sarati does. Any Google account can sign in to it, with no warning and no 7-day expiry. Publish
   it only if you want your app's name and logo, once Google verifies them, shown on its consent
   screen.

**At GitHub** ([GitHub's guide](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/creating-an-oauth-app)):

1. Open your profile picture → **Settings** → **Developer settings** → **OAuth apps**, or an
   organization's settings to have the organization own it, and click **New OAuth App**
   (**Register a new application** the first time).
2. Give it a name, your `SARATI_URL` as the **Homepage URL**, and
   `<SARATI_URL>/auth/github/callback` as the **Authorization callback URL**. Leave **Enable Device
   Flow** off.
3. Click **Register application**, generate a client secret on the app's page, and copy the client
   ID and secret into `.env`.

**Expire user access tokens** makes no difference, on or off: during each sign-in Sarati uses the
access token to read the account and its verified addresses, then revokes it. While it is on, GitHub
sends a refresh token too, which Sarati never uses or stores.

- **Each pair goes together:** setting one of `AUTH_GOOGLE_CLIENT_ID` and `AUTH_GOOGLE_CLIENT_SECRET`
  without the other stops the service at boot and names the missing one — never its value. The same
  goes for GitHub's pair.
- **`AUTH_`, not `OAUTH_`:** `OAUTH_GOOGLE_CLIENT_ID` and `OAUTH_GITHUB_CLIENT_ID`, with their
  secrets, register Google and GitHub app connections for steps, and sign-in never reads them; the
  boot log warns while one is set without its `AUTH_` pair.
- **Google once:** with `OIDC_ISSUER` set to Google and `AUTH_GOOGLE_CLIENT_ID` set too, the service
  stops at boot — keep `AUTH_GOOGLE_*`, which admits only the first account and invited people.
- **`SARATI_URL` is the address people use:** both redirect URIs are built from it, so a sign-in
  started at any other address cannot finish. In production it must be `https://`, or `http://` to
  this machine.

### Open sign-up

Let anyone make an account, without an invite, through every way in that proves they own their
address — [Users](/operate/users/#open-sign-up) says what it admits and what it refuses:

```bash
OPEN_SIGNUP=true
# Comma-separated; empty → any domain. Only the domains listed, not their subdomains.
SIGNUP_ALLOWED_DOMAINS=
# Cloudflare Turnstile's check that a sign-up is a person. Both or neither.
TURNSTILE_SITE_KEY=
TURNSTILE_SECRET_KEY=
```

Then run `docker compose up -d`. Email and password is open once [email](#email) is set up, and
Google and GitHub once [configured](#sign-in-with-google-and-github); the sign-in screen then shows
**Create an account**. Single sign-on is never governed by it.

**At Cloudflare** ([Cloudflare's guide](https://developers.cloudflare.com/turnstile/get-started/widget-management/dashboard/)),
free on any plan:

1. Open [Turnstile](https://dash.cloudflare.com/?to=/:account/turnstile) in the Cloudflare
   dashboard and select **Add widget**.
2. Name it, pick the **Region** your visitors are in, add the host name of your `SARATI_URL` under
   **Hostname management**, and choose the **Managed** widget mode.
3. Select **Create**, and copy the sitekey into `TURNSTILE_SITE_KEY` and the secret key into
   `TURNSTILE_SECRET_KEY`.

Sarati checks each token with Cloudflare's
[Siteverify API](https://developers.cloudflare.com/turnstile/get-started/server-side-validation/):
that it passed, was solved on your `SARATI_URL`'s host for that form, and is used once. Visitors'
browsers load Turnstile from `challenges.cloudflare.com`. With Cloudflare's test keys — the site
key and the secret both, outside production — every check passes or fails alike and only whether it
passed is checked.

- **Stops at boot,** naming the variable: `OPEN_SIGNUP` with no way in open, `SIGNUP_ALLOWED_DOMAINS`
  without `OPEN_SIGNUP` or with an entry that isn't a domain (by its place in the list, never its
  value), one Turnstile key without the other, and a Cloudflare
  [test key](https://developers.cloudflare.com/turnstile/troubleshooting/testing/) in production or
  beside a real one.
- **Warns at boot:** email and password on with no email set up, as that way in stays closed, to
  invited people too, and an open instance in production without Turnstile.
- **Breached passwords are checked online** at `api.pwnedpasswords.com` while `OPEN_SIGNUP` is on,
  sending only the first 5 characters of each password's SHA-1 hash. `PWNED_PASSWORDS_URL` points
  that at a copy of the same API on this machine instead; production refuses any other host.

### Single sign-on

People sign in through your own identity provider — any that speaks OpenID Connect. At the provider,
register Sarati as a web application with a client secret (the authorization code flow), and give it
one redirect URI:

```
<SARATI_URL>/auth/oidc/callback
```

On an instance that already has password accounts, add `LOCAL_AUTH_ENABLED=true` as well and
follow [Moving an instance over](/operate/users/#single-sign-on) — otherwise passwords turn off
before anyone has connected. Then put the three values the provider gives you in `.env` and run
`docker compose up -d`:

```bash
# The issuer exactly as the provider's tokens carry it — trailing slash included, or not.
OIDC_ISSUER=https://login.example.com
OIDC_CLIENT_ID=sarati
OIDC_CLIENT_SECRET=
# The email domains people may sign in from, comma-separated. Empty admits any.
OIDC_ALLOWED_DOMAINS=example.com
```

The sign-in screen then leads with **Continue with single sign-on**. Who that admits, and how
people already on the instance move over, is in [Users](/operate/users/#single-sign-on).

- **A provider anyone can join needs `OIDC_ALLOWED_DOMAINS`:** with `accounts.google.com`, Apple,
  GitLab.com or personal Microsoft accounts, anyone with an account there can otherwise make one
  here. In production the boot log warns while it is unset. Set it, too, for a provider that lets
  people set an address it has not verified — [Users](/operate/users/#single-sign-on) says why.
- **The three go together:** setting `OIDC_CLIENT_ID` or `OIDC_CLIENT_SECRET` without the other two
  stops the service at boot and names what is missing. `OIDC_ISSUER` alone does nothing, and the
  boot log says so.
- **The issuer has to match exactly:** Sarati reads `<OIDC_ISSUER>/.well-known/openid-configuration`
  and refuses a document whose `issuer` differs by so much as a trailing slash. Every endpoint comes
  from that document, so there is nothing else to set.
- **What the provider has to offer:** the `openid`, `email` and `profile` scopes, PKCE with `S256`,
  and ID tokens signed with RS256, PS256 or ES256. Sarati authenticates with the client secret as
  HTTP Basic, or in the request body when that is all the provider accepts. A new account needs an
  email address, from the ID token or from the provider's UserInfo endpoint. Invites and
  `OIDC_ALLOWED_DOMAINS` need the `email_verified` claim, which Microsoft Entra ID does not send.
  Connecting an existing account needs `max_age`, answered with `auth_time` in the ID token — except
  with Google as `OIDC_ISSUER`, which shows its account picker and is not asked for, or checked for, a
  fresh sign-in.
- **Changing `OIDC_ISSUER` later** connects nobody: accounts are connected per issuer —
  [Users](/operate/users/#changing-oidc_issuer) says how to carry them over.
- **`SARATI_URL` is the address people use:** the redirect URI is built from it, and a sign-in
  started at any other address cannot finish. In production, `SARATI_URL` and `OIDC_ISSUER` must be
  `https://`, or `http://` to this machine; anything else stops the service at boot.
- **A provider behind a private certificate authority:** mount the authority's certificate into the
  container and point `NODE_EXTRA_CA_CERTS` at it — see below.
- **Email and password turns off:** once the three are set, `LOCAL_AUTH_ENABLED` defaults to off,
  and a password session already issued stops working. Set `LOCAL_AUTH_ENABLED=true` to keep
  passwords beside single sign-on while people move over, or as a way in while the provider is down.
  In production the boot log then warns that passwords skip the provider's MFA and offboarding.
- **The composer:** the AI composer asks the service about each session it is handed, so it takes
  exactly the ones the service does. It needs only the shared `SECRET_KEY`, which both stacks hand it.

#### A provider behind a private certificate authority

Save the authority's certificate as `ca.pem` in the install directory, beside
`docker-compose.yaml`, and add a `docker-compose.override.yaml` there. Compose reads it with the
main file, and an upgrade leaves it alone:

```yaml
services:
  sarati:
    volumes:
      - ./ca.pem:/etc/sarati/ca.pem:ro
```

On a five-container install the service is `service` instead of `sarati`. Then add
`NODE_EXTRA_CA_CERTS=/etc/sarati/ca.pem` to `.env` and run `docker compose up -d`. Until then, the
service log says `unable to verify the first certificate`.

### Terms and privacy policy

Link your own terms of use and privacy policy from the sign-in screen: put either or both in `.env`
and run `docker compose up -d`.

```bash
# Each empty → not linked.
TERMS_URL=https://example.com/terms
PRIVACY_POLICY_URL=https://example.com/privacy
```

Every sign-in screen — email and password, single sign-on and an invite's — then shows one line
under its button, *By continuing, you agree to the Terms of use and the Privacy policy.*, linking
only the ones set, each opening in a new tab. With neither set, the screens are unchanged.

- **`https://` only:** `http://` is accepted only to this machine, for trying it out. Anything else,
  or a link carrying a username or password, stops the service at boot naming the variable.

### Private addresses

```bash
# Hosts the SSRF guard lets back in: comma-separated hostnames or IP addresses, each covering every port.
ORCHESTR_HTTP_ALLOWED_HOSTS=
```

A step or trigger that calls an address straight from this server refuses one that is not public:
private, loopback, link-local (cloud metadata included), carrier-grade NAT and reserved ranges, in
any spelling. `[::ffff:127.0.0.1]`, 6to4 and NAT64 addresses (`64:ff9b::/96` and the local-use
`64:ff9b:1::/96`) are judged by the IPv4 address they carry; the rest of `64:ff9b:1::/48` is
refused, so on a DNS64 network with another local-use prefix, allowlist the hostnames you call. The
address checked is the one actually connected to, with or without a proxy, so a name that resolves
to a private address is refused, and every redirect is checked again.

- **What it covers:** every step and trigger that sends from this server, including app steps and
  triggers on your own credentials. Only the HTTP and GraphQL steps and the HTTP and RSS polling
  triggers can reach a host you name. A connection's credential only ever goes to its own app's
  domains, and no entry here changes that
  ([the refusal and what to set](/operate/troubleshooting/#a-step-wont-send-its-connections-credential)),
  so for a step or trigger with a connection an entry matters only for that app's own domains, as
  under an egress proxy or synthetic DNS below. A step on a managed connection is sent by Composio,
  not from this server.
- **Your own OAuth clients:** an OAuth client entered in the Connect dialog has its endpoints checked
  when you connect, where a host this server cannot resolve is refused too. Its token endpoint is
  checked again on every token exchange, and a token exchange never follows a redirect.
- **Agent sign-in:** the metadata document an agent names as its client ID is fetched only from a
  public address, since anyone can name one. No entry here lets one in: a host listed here is refused.
- **Letting a host in:** add its bare hostname or address. Entries are matched after URL
  normalisation: `127.0.0.1` also covers `127.1`, but not `localhost` or any IPv6 spelling, which
  need entries of their own. An entry covers every port and scheme on its host, so one written with a
  port or scheme (`localhost:11434`, `https://wiki.internal`) is ignored rather than widened, as is
  one that is not a host (a range, a wildcard, a path). Each is reported once in the log. A redirect
  target needs its own entry.
- **Who an entry is for:** everyone. Allowlisting a host lets every user on this server send any
  request to any port on it through the HTTP step and read the reply, so list only hosts you would
  expose to all members.
- **Behind an egress proxy:** set Node's `NODE_USE_ENV_PROXY=1` with `HTTP_PROXY` / `HTTPS_PROXY`
  (and `NO_PROXY`) pointing at an `http://` or `https://` proxy, and steps go through it; a SOCKS
  proxy is not supported. The target is resolved and judged on this server, and the proxy is asked
  for a tunnel to that address (`CONNECT 93.184.215.14:443`), with TLS still verified against the
  name. A proxy that filters destinations by domain name will refuse those tunnels, so list the
  domains it should see in `ORCHESTR_HTTP_ALLOWED_HOSTS`: they go to the proxy by name, unjudged,
  leaving the proxy as the only control for them. The same applies to a name this server cannot
  resolve, which is otherwise refused. `.env` reaches every process in the container, so the
  composer's calls to the service and the container's own health check would go to the proxy too:
  list the stack's own addresses in `NO_PROXY` — `localhost,127.0.0.1,::1`, plus `service` on the
  five-container stack — and any internal host you allowlisted, so it is reached directly.
- **What it cannot see:** it judges addresses, not what answers at them. A service of yours on a
  public address — the server's own public IP, a cloud network's global IPv6 range — is not covered,
  so restrict outbound traffic at the network where that matters.
- **Synthetic DNS:** if this server's DNS answers public names with private addresses — a fake-IP
  proxy such as Clash or Surge (`198.18.0.0/15`), or ZPA (`100.64.0.0/10`) — every app step on your
  own credentials is refused. Turn that mode off for this server, or allowlist the hostnames you
  call.

`COMPOSIO_BASE_URL`, and `RESEND_API_URL` once `RESEND_API_KEY` is set, point the service at a proxy
or a self-hosted API instead of the provider's own. Requests to them carry an API secret, so in
production each has to be `https://`, or `http://` to the same machine (`localhost`, `127.0.0.1`,
`::1`); anything else stops the service at boot. Neither may carry a username, a password, a query
string or a fragment, in any environment: the service stops at boot and names only the address and
path. Every request that carries the Composio API key — to
Composio's own API or to `COMPOSIO_BASE_URL`, from a managed step or from the service itself —
follows a redirect only while it stays on the same origin. One to any other origin fails the call
without retrying and names where it pointed, so neither the key nor the request leaves that origin
([the message](/operate/troubleshooting/#a-managed-step-says-composio-redirected-it-elsewhere)).

## Tracing

Sarati can send an OpenTelemetry trace of each request it answers and each run of a workflow to a
receiver you run or rent, such as Jaeger, Grafana Tempo or Axiom: which route or which steps, how long
each took, which database queries were slow or failed, and how many tokens an answer of the AI
composer used. It is off until you set an address, and what it sends goes to that address only.

| Variable | What it sets |
|---|---|
| `OTEL_EXPORTER_OTLP_ENDPOINT` | The receiver's address, such as `http://collector:4318`. Sarati adds `/v1/traces` to it. |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | The whole address for traces, used as it is. Goes before the one above. |
| `OTEL_EXPORTER_OTLP_HEADERS` | What the receiver wants with each delivery, usually its key: `authorization=Bearer%20<key>`. Separate several with commas. |
| `OTEL_TRACES_SAMPLER`, `OTEL_TRACES_SAMPLER_ARG` | Which requests and runs are traced. All of them unless set; `traceidratio` and `0.1` trace one in ten. A run is traced if the request that started it is. |
| `OTEL_SERVICE_NAME` | The name the traces carry. Unless set, it is `sarati-agent` for the AI composer and `sarati-service` for the rest; once set, both carry yours. |
| `OTEL_SDK_DISABLED` | `true` turns tracing off, whatever else is set. |

These are OpenTelemetry's own names, so **a server that already has an address set for its other
programs also turns this on** once the variable reaches Sarati's container. Sarati speaks
`http/protobuf` only. With another protocol, exporter or sampler set, or an address that isn't an
`http(s)` URL, it starts with tracing off, and one error line in the log names the setting.

- **What is sent of a request:** its method, its route as our code names it
  (`/api/workflows/:workflowId/invoke`, never the address that was asked for), its status, how long it
  took, and how many database queries it made, with the time they took and how many failed. A request
  its caller broke off before the answer says so instead of a status.
- **What is sent of a run:** its id, when it started, how long it took, how many steps it made and how
  many of them failed, and whether it failed or was cancelled. It stands under the request that
  started it. An id your own program chose for the run is left out unless it is a UUID.
- **What is sent of a step:** what it does (the action by its name in the catalog, such as
  `gmail.send_email`, or `code`, `workflow` or `model`), how long it took with its retries, and, if it
  failed, the HTTP status the app answered or a fixed word such as `transport_timeout`. An AI Agent
  shows each call to its model and to a tool as a step. If, Switch, Loop, waits and pinned steps aren't
  shown. A run and those it calls show up to 500 steps between them, and count all.
- **What is sent of a query:** its SQL with every value taken out, its time and its error code. Only
  the two slowest queries from 5 ms and the first three failed ones of a request, a run or a step are
  sent; the rest are counted. Up to three more that end after it are sent too, outside that count. SQL
  that Sarati can't read to its end is left out.
- **What is sent of an answer of the AI composer:** which model gave it, how long it took, how many
  tokens it read and wrote, and whether it failed, with a fixed word for the reason such as
  `overloaded`, `rate_limit` or `refusal`. Its request leaves without the number of queries.
- **What is never sent:** what you write to the composer and what it answers, what a step was given
  and what it returned, names, those of workflows and steps included, emails, visitors' addresses, web
  addresses, headers, keys, what a request or its answer held, the text of an error, and anything about
  the machine.
- **A run that a restart cut off** is sent once, when it ends, from its first start on. Steps that were
  done before the restart aren't sent again, and its queries are counted from the restart on. A run
  cancelled while it waits is sent up to ten seconds later. A run the reaper ends shows its steps, but
  usually has no entry of its own.
- **Health checks** aren't traced, nor is a trace that a caller started carried on.
- **What it costs:** requests and runs take about 10 to 20% more processor time. The service takes 20
  to 30 MB more memory, and the AI composer's program 30 to 40 MB. Tracing one request in ten sends a
  tenth as much, but saves only part of that.
- **A receiver that is slow or down** never holds up a request or a run. In each of the two programs
  up to 8,192 entries wait in memory, and what comes on top is dropped. The log says how many were
  lost, at most once a minute.
- **A program that is killed** instead of stopped, by a power cut or by running out of memory, sends
  nothing of its last seconds, and the log doesn't say so.

A run names its workflow by a code in `sarati.workflow`, not by its id: whoever knows the id can call
the workflow's webhook and its public chat. To find the workflow, put the code in place of `CODE` (on
one container, `exec sarati psql -h 127.0.0.1` in place of `exec db psql`):

```bash
cd sarati && docker compose exec -T db psql -U sarati sarati -c "SELECT id, name FROM workflows WHERE encode(sha256(id::text::bytea), 'hex') LIKE 'CODE%'"
```

## Container defaults differ from the source template

Running the Docker stack, not from a clone:

- **`DBOS_ENABLED` defaults to `true`** and `DBOS_APP_VERSION` to `orchestr-1`, so
  [durable resume](/run/runs/#durability) is on without configuring anything. Never change
  `DBOS_APP_VERSION`: DBOS resumes only the runs recorded under the value it starts with.
- `ENVIRONMENT=production` and `PORT=8001` are baked into the image.
- **`TRUST_PROXY_HOPS=1`** comes from the one-container image and from `docker-compose.yaml`: Sarati's
  own proxy is the one hop in front. The one-container image also listens on loopback only
  (`LISTEN_HOST=127.0.0.1`), so nothing but that proxy reaches the service. Leave both unset in `.env`.
- If `SECRET_KEY` and `FERNET_KEY` are absent, the entrypoint generates them into
  `/data/secrets.env` on the service's data volume on first boot — so **that volume has to outlive
  the container**.

`apps/service/.env.example` in the repository is the full list, with a comment on every setting. It
carries development defaults, not these.

## Checking a setting landed

```bash
cd sarati && docker compose exec sarati printenv THROTTLE_LIMIT
```

On a five-container install the service is its own container, so it is `docker compose exec service`
instead.

Nothing back means the setting is not reaching the service — check it is in the same directory's
`.env` and that you ran `docker compose up -d` rather than restarting the container.
