---
title: Users and organizations
description: Invite people, and decide who can ship.
---

The first account on an instance is the owner, and if two people sign up at once only one gets in.
Who can make an account after that depends on how the instance signs people in:

- **Email and password:** everyone after joins by invite — signing up without one is refused:

  ```json
  {"code":"signup_closed","own_account":false,
   "detail":"This instance is not open for signup — ask an owner for an invite link."}
  ```

- **[Google and GitHub](#google-and-github):** the same as a password — the first account, then
  only people signing in through an invite.
- **[Single sign-on](#single-sign-on):** anyone your identity provider signs in gets an account of
  their own the first time — only from your email domains, if you set them.
- **[Open sign-up](#open-sign-up):** with `OPEN_SIGNUP=true`, anyone can make an account with email
  and password, Google or GitHub — only from your email domains, if you set them.

Either way, an organization is joined only by an invite sent to your email address.

## Personal and organization

Every account has a **personal** workspace of its own, with one member: its owner. Nobody can be
invited into it, and its owner cannot leave it. Work you want to share lives in an organization,
which you create from the user menu.

The organization switcher decides which workspace you are looking at, and workflows do not move
between them. Opening a workflow that belongs to another of your workspaces (a teammate's link, a
bookmark, or a run in the approvals inbox) switches to that workspace and says so. A link to a
workflow in a workspace you are not in does not open, the same as a link to one that does not exist.

## Invite someone

**Settings → Organization → Members → Invite by email**, or:

```bash
curl -X POST http://localhost:8080/api/orgs/<org-id>/invites \
  -H 'Content-Type: application/json' \
  -d '{"email":"sam@example.com","role":"member"}'
```

That returns the invite with its token and `emailed`. With [email](/operate/configuration/#email)
set up, the invite is emailed to that address and `emailed` is `true`. Without it, when the mail
server refused it, or while the instance
[sends no email](/operate/configuration/#what-is-sent-and-logged), `emailed` is `false`, and you
send the link yourself: `<SARATI_URL>/join/<token>`,
also under **Settings → Organization → Members**. The new person opens it, sets a password or continues with
single sign-on, and lands in the organization.

An invite admits only the account at the address it was sent to. A new password account is created
with that address; someone who continues with single sign-on, or opens the link already signed in,
joins only if their account holds that address confirmed — for an account single sign-on made, one
the provider confirmed (the `email_verified` claim) — or, on a Sarati that sends no email, if it is
the account that signed up through an invite to that address while no other account holds it
confirmed. Anyone else is refused, and the invite stays pending; the page offers
**Sign out**, which comes back to the invite:

```json
{"code":"invite_email_mismatch",
 "detail":"This invite was sent to a different email address than sam@personal.example. Ask whoever invited you to invite that address, or sign in with the account the invite was sent to."}
```

So invite the email on the person's Sarati account, shown in **Settings → Profile**. For an account
that signs in only through single sign-on, that is the confirmed address its provider releases,
kept up to date at each sign-in. An account with a password keeps the address it was made with, or
the one it [changed to](#name-and-email), even once single sign-on is connected to it, so it can
differ from the provider's.

A first single sign-on carrying an invite that can still be used, but that was sent to another
address or to one your provider did not confirm, is refused and makes no account. One carrying an
invite that can no longer be used (accepted, revoked, expired, or into a personal workspace) makes
the account and joins nothing, as signing in from the sign-in screen does.

An invite admits one account: once someone has accepted it, the link is spent. A revoke and an
accept that cross, or two accepts by accounts not yet in the organization, take turns, and whichever
comes second answers `404`, as for an invite that isn't there. A password sign-up through the link
is an accept too: the account is made only together with joining, so a sign-up that comes second, or
uses a spent link, is refused as `signup_closed` and makes no account. Accepting again with an
account that is already in it is a no-op. A spent link says "This invite can't be used" as soon as
it opens.

Only an owner can invite someone as an owner; an admin's attempt is refused.

### Confirming the address

With [email](/operate/configuration/#email) set up, a password sign-up through an invite makes no
account until the person enters the 6-digit code Sarati emails to the address they signed up with.
The screen asks for it next, and the account opens, signed in and in the organization, once the code
is right:

- The code works for 10 minutes and takes 5 tries. A new one can be sent 30 seconds after the last,
  twice — three codes in all — and each new code ends the one before. After 30 minutes the sign-up
  starts again, so a code sent late works only until then, and the screen says for how long.
- From one network — one IP address, or one IPv6 /64 — an address gets at most 3 codes an hour and
  10 a day, and 10 tries a day, whichever sign-up, reset or [email change](#name-and-email) they
  are for; from every network together, 10 codes an hour, 30 a day and 30 tries a day. A right code
  is a try too. Each counts from when it was sent or tried, against the network its sign-up, reset
  or change began on. Someone on one
  or two other networks using up an address's codes and tries leaves its owner their own. Someone
  on three — three IPv6 /64s are easy to come by — can spend all 30 tries in minutes, and on four
  all 10 codes of an hour; until those run out, no code is sent to that address or checked, its
  owner's included, for up to a day. Past any limit, the screen says when to try again — and once a
  sign-up or reset has no tries or codes left, it offers starting again only then, even after a
  reload.
- An address is one mailbox however its domain is written: `pat@bücher.example` and
  `pat@xn--bcher-kva.example` share one account, one pending invite and one set of limits, and the
  person signs in and joins under either. An address written with invisible or look-alike
  characters is refused, at a sign-up, at an invite and from single sign-on, Google or GitHub, so it
  can't open a second account for the same mailbox.
- A sign-up through an invite that wasn't emailed is that invite's email: its first code counts
  against its organization's and its inviter's
  [50 invite emails a day](/operate/configuration/#email). Past either, nothing is sent and the
  screen says when to try again.
- An address that already has an account that confirmed it gets an email saying so, with how that
  account signs in, instead of a code — and the screen looks the same as for a new address, so it
  never tells anyone which addresses have an account here. No code opens a second account at an
  address someone confirmed. An address only an invite
  [vouched for](#an-address-an-invite-vouched-for) gets a code, and the code opens a confirmed
  account of its own beside the vouched one.
- If the invite is revoked, or the address gets an account another way, before the code is entered,
  the code makes no account, and once the invite is revoked no new code is sent.
- While the instance [sends no email](/operate/configuration/#what-is-sent-and-logged) — its
  provider's daily or monthly limit is spent, or the provider is down — the screen says no code was
  sent and, where it is known, when to try again, the same for every address and counting against
  no limit, and a screen waiting for a code says one that hasn't arrived won't. Where Google, GitHub
  or single sign-on is set up, the sign-up screen offers it, as it needs no email.

Without email, the account opens as soon as the form is sent, but nothing has proved the address,
so it is only *vouched for* by the invite: see
[An address an invite vouched for](#an-address-an-invite-vouched-for). The instance's first account
never needs a code, and its address is confirmed.

### An address an invite vouched for

On a Sarati that sends no email, anyone signed in can make an organization, invite any address and
read the invite's link, so a password sign-up through an invite proves nothing about the address.
The account opens at once, but its address is only vouched for by the invite, never confirmed, and
**Settings → Profile** says so. It signs in with that address and, while this Sarati sends no email
and no other account holds the address confirmed, can accept invites to it.

Once this Sarati sends email, until you confirm the address:

- a forgotten password can't be reset by email;
- you can't accept new invites.

To confirm it, choose **Confirm** beside your email in **Settings → Profile** and enter the code
emailed to it. Opened from an invite you couldn't accept yet, the join page takes you there and back.

Someone who proves the address — with an emailed code, Google, GitHub or single sign-on — gets an
account of their own; nothing is merged. While their account holds the address, password sign-in
there doesn't reach the vouched one, even where theirs has no password, and none of the vouched
account's notices — a password change, a pause, two-step, a provider connected — is emailed there;
its sessions, and any Google or GitHub connected to it, still sign it in, and the passwords it gives
confirming it's you or changing its password [count against its own devices](#too-many-wrong-tries-on-a-device-thats-signed-in), not the address. If they delete their account
or move it to another address, the vouched account's password signs it in again. Both accounts show
the same address, in member lists and in every workspace each one is in, and nothing there tells
them apart. Signing up again once email is on makes such a second account, and password sign-in
then doesn't reach the first while the second holds the address, so use **Confirm** instead.

Only one account can be vouched for at an address: another password sign-up through an invite to
it, without email, is refused as `email_taken`.

**If someone signed up with your address** on a Sarati without email: sign up with Google, GitHub
or single sign-on through your invite, or ask whoever runs Sarati to delete that account. They run
[`sarati-delete-account`](#deleting-an-account-from-the-server) with its id; given the address,
the command names each account using it, with its id, and changes nothing. Deleting it frees the
address at once.

<img class="shot shot-dark" src="/shots/org-members-dark.webp" alt="An organization's page in Settings: its name and your role, the invite form and its members, its provider keys, environments, and the danger zone." />
<img class="shot shot-light" src="/shots/org-members-light.webp" alt="An organization's page in Settings: its name and your role, the invite form and its members, its provider keys, environments, and the danger zone." />

## Open sign-up

With `OPEN_SIGNUP=true` [set](/operate/configuration/#open-sign-up), the sign-in screen offers
**Create an account**, and a stranger needs no invite. They can come in through every way in that
proves they own their address:

- **Email and password,** once the instance [sends email](/operate/configuration/#email). The account
  opens when they enter the code emailed to them, as [through an invite](#confirming-the-address).
- **Google and GitHub,** each once [configured](/operate/configuration/#sign-in-with-google-and-github),
  with an address Google or GitHub confirms.

**From v0.2.43 on**, where Google or GitHub is one of them, the sign-up screen starts with their
buttons. Where email is one too, **Continue with email** opens its form under them.

Single sign-on is never governed by it: who your identity provider signs in is
[its own setting](#single-sign-on). Each new account gets its personal workspace and joins no
organization. An invite still works the same way, but for one thing: while the instance sends no
email, an invite makes no account with email and password — anyone here can make an invite to any
address, and only an emailed code proves one — so the invited person uses Google or GitHub. Where the
invite can't be used — it's for another address, spent or expired — and the address could make an
account of its own here, at an allowed domain that isn't a throwaway one, the refusal says so with
`"own_account":true` and the page offers **Continue without the invite**. An invite link that has
stopped working by the time it's opened offers it only where `SIGNUP_ALLOWED_DOMAINS` isn't set, as
the page doesn't know the visitor's address yet.

What keeps strangers honest:

- **Your domains only, if you set them:** with `SIGNUP_ALLOWED_DOMAINS`, only addresses at those
  domains get in without an invite, in any letter case and either spelling of the domain — a
  subdomain needs its own entry. Anyone else is refused, and an invite still admits anyone:

  ```json
  {"code":"email_domain_not_allowed",
   "detail":"Sign-up here is open to some email domains only, and this address's isn't one of them. Use your work address, or ask an owner for an invite."}
  ```

- **No throwaway addresses:** an address at a disposable-email domain, or a subdomain of one, makes
  no account with email and password, Google or GitHub, through an invite too — only the instance's
  first account and [single sign-on](#single-sign-on) are exempt. The list of about eleven thousand domains is the
  [disposable-email-domains](https://github.com/disposable-email-domains/disposable-email-domains)
  project's, shipped inside each release:

  ```json
  {"code":"email_not_allowed",
   "detail":"Throwaway email addresses can't sign up here. Use an address you'll keep."}
  ```

- **One account per mailbox:** addresses that reach one inbox count as one. The part after a `+` is
  ignored for every domain, and Gmail also ignores dots and treats `googlemail.com` as `gmail.com`, so
  `J.Smith+news@googlemail.com` is the mailbox of `jsmith@gmail.com`. Signing up with another
  spelling of a mailbox that has an account emails that address what a taken address gets — that it
  already has an account, under which spelling, and how it signs in — and Google or GitHub answer
  "You already have an account". Accounts made before open sign-up was turned on keep working, even
  where two share a mailbox.
- **A check that it's a person:** with [Cloudflare Turnstile](/operate/configuration/#open-sign-up)
  set up, every sign-up with a password, every **Continue with Google** or **GitHub** that would make
  an account and every password reset request passes Cloudflare's check first. Google and GitHub
  have Cloudflare check it as the sign-in starts, so taking longer than the check's 5 minutes at
  Google or GitHub doesn't undo it. An existing account still signs in with Google or GitHub while
  Cloudflare is down: Sarati never waits on Cloudflare's answer for it, though the button may wait up
  to 8 seconds for the check to load and 15 more for it to finish before going on without it.
  A failed check answers `bot_check_failed`; while Cloudflare can't be reached, a sign-up, a new
  Google or GitHub account or a reset is refused with `503` `bot_check_unavailable` instead of
  letting it through.
- **Breached passwords, checked online:** a new password is also checked against
  [Have I Been Pwned](https://haveibeenpwned.com/Passwords) — at sign-up, a reset, **Settings → Security**, the
  weekly sign-in check and `sarati-set-password`. Only the first 5 characters of the password's
  SHA-1 hash leave the instance, padded so the answer's size tells nothing; the password never
  does. When the service hasn't answered in full within 2 seconds the password is let through, the
  built-in list still applies, and Sarati tries it again after 10 minutes.
- **Invites by the day:** an organization can make 50 invites a day, and so can an invite chain — a
  person who signed up on their own, everyone their invites signed up, and everyone those invites
  signed up in turn — whether or not the invites are emailed. Past that, making one is refused with
  `429` `invite_limit`, whose `limit` says which of the two is spent (`organization` or
  `invite_chain`), and a `Retry-After`; an invite link already made still works.

Lower the [run limits](/operate/configuration/#run-limits) too: every person can make workspaces,
and each gets those numbers.

## Google and GitHub

Once sign-in with Google or GitHub is [configured](/operate/configuration/#sign-in-with-google-and-github),
its button sits beside email and password on the sign-in, sign-up and invite pages.

- **Who gets an account:** exactly who a password admits — the instance's first account, then only
  someone signing in through an invite sent to an address Google or GitHub confirms, or anyone where
  [sign-up is open](#open-sign-up). Anyone else is refused with the answer a password sign-up gets,
  `signup_closed`. Google has to confirm the address
  (`email_verified`); GitHub has to list it as verified. Through an invite, any of the GitHub account's
  verified addresses counts, so the invite can go to a work address that isn't its primary one.
  Either spelling of a domain is the same address, as for a password: an invite to
  `pat@bücher.example` admits a GitHub account that lists `pat@xn--bcher-kva.example`. A Google
  address, or GitHub primary address, that mail can't be delivered to — its domain written with
  invisible or look-alike characters — makes no account.
- **An account follows the Google or GitHub account, not its address:** Sarati keys it by Google's
  subject and by GitHub's numeric user id, so a changed address or a renamed GitHub login still lands
  in the same account. An address never connects anyone to an account that already exists: a Google or
  GitHub account whose address another account holds is refused with "You already have an account",
  naming how that account signs in. Sign in that way, and Settings offers to connect it.
- **Connecting and disconnecting:** **Settings → Security** has a row for each provider the instance
  offers. **Connect** sends you to Google or GitHub to pick the account; if you last signed in more
  than 10 minutes ago, it first asks you to confirm it's you, with your password or a provider the
  account already uses. **Disconnect** asks the same, and is unavailable while that provider is the
  account's only way in — a password [added under **Settings → Security → Password**](#changing-a-password) is
  another. Disconnecting signs out every other device that signed in with that provider.
  Either change is emailed to the account's address, when it holds it confirmed, or through an invite
  while no other account holds it confirmed, and the instance sends mail.
- **What Sarati keeps:** the account's id at Google or GitHub and the address confirmed when it was
  connected. It asks Google for `openid`, `email` and `profile`, and GitHub for `user:email` only;
  GitHub's access token reads the account and its addresses once and is then revoked, never stored.
- **Signing out** of Sarati leaves Google or GitHub signed in — on a shared computer, sign out there
  too.

## Single sign-on

Once single sign-on is [configured](/operate/configuration/#single-sign-on):

- **Who gets an account:** the first person to sign in on an empty instance becomes its owner, as with
  a password. After that, anyone your identity provider signs in gets an account the first time, with
  a personal workspace and no organization until someone invites them. With `OIDC_ALLOWED_DOMAINS`
  set, only addresses at those domains get in, and only when the provider confirms the address
  (the `email_verified` claim).
- **A provider anyone can join:** with Google, Apple, GitLab.com or personal Microsoft accounts as the
  provider, anyone with an account there can make one here unless `OIDC_ALLOWED_DOMAINS` is set. In
  production the boot log warns.
- **An address the provider did not confirm holds nothing:** one account holds each confirmed
  address. An account made from an address the provider did not confirm (no `email_verified: true`)
  is still made, but no invite is matched to it, and it does not stop the person the provider does
  confirm at that address — or a password sign-up for it — from getting an account of their own. So
  someone who signs in first with another person's address locks no one out on this version, and gains no
  organization, and the sign-in answers alike whether an account already has that address or not.
  The address does show wherever their own account appears. Deleting such an account changes no one
  else's records of the address: the invites sent to it and the events naming it stay as they were.
  For a provider that lets people set their own address, set `OIDC_ALLOWED_DOMAINS` too, which also
  requires the address to be confirmed.
- **An account follows the person, not the email:** Sarati keys it by the provider's subject
  (`sub`), so someone whose email changes at the provider still lands in their own account. An
  account with no password takes the address the provider confirms at each sign-in, even with Google
  or GitHub connected too, unless another account holds it, so it can't
  [change its email](#name-and-email) in Sarati; an account with a password keeps its own. An email never
  connects anyone to an account that already exists: signing in with a confirmed address another
  account holds is refused with "You already have an account".
- **Connecting an existing account:** sign in with its password, then **Settings → Security → Single
  sign-on → Connect**. If you signed in more than 10 minutes ago it asks you to confirm it's you, then
  sends you to the provider, which signs you in again even if it already has you signed in (`max_age=0`, with `prompt=login` where the provider
  lists it), so the identity connected is the one that just signed in — never one someone left signed
  in on that browser. Sarati checks the ID token's `auth_time` to be sure; a provider that does not
  send it cannot connect accounts this way, and an operator connects them with `sarati-link-sso`
  instead. When `OIDC_ISSUER` is Google, Google shows its account picker instead: it is not asked to
  sign you in again and nothing checks that it did, so a browser still signed in to Google connects
  with one click. After that, either way leads into the same account. **Disconnect** asks you to confirm
  it's you, and works only while the account has another way in — its password while the instance
  allows passwords, or Google or GitHub; otherwise it says why it is unavailable.
- **Moving an instance over:** set the three `OIDC_*` values with `LOCAL_AUTH_ENABLED=true`, have
  everyone connect, then remove `LOCAL_AUTH_ENABLED`. Passwords then stop working, so every sign-in
  goes through the provider and its MFA.
- **Sessions:** a sign-in lasts 7 days on its device (see [Sessions](#sessions)). Removing someone
  at the provider stops their next sign-in, not one already open: end that with `sarati-sign-out`.
  Signing out of Sarati leaves the provider signed in, and the sign-in screen says so — on a shared
  computer, sign out there too.
- **Offboarding:** removing someone at the provider does not touch what they already hold here. To
  end their access to an organization at once, remove them from it in Settings → Organization → Members: that
  covers a session still open, and [their AI assistants there](/agents/team-workspaces/). Their [API keys](/agents/api-keys/) act only in their personal
  workspace, never in an organization, and keep working there until revoked; only their owner sees
  them, in Settings → Keys → API keys.

### Connecting accounts from the server

An operator with shell access can connect an account to its subject at the provider directly — for
an account that cannot sign in to connect it: one made before v0.2.27 by an identity-provider token
sent to the API, one made through Clerk, or one connected to an earlier `OIDC_ISSUER`. Connect them
before their owners sign in: a first sign-in through the provider by someone whose account is not
connected yet is refused as "You already have an account" when the provider confirms an email that
account holds, and otherwise makes them a new, empty account. The boot log counts the accounts still
waiting.

```bash
cd sarati && docker compose exec sarati sarati-link-sso --list
```

That lists each account that is not connected to `OIDC_ISSUER` but has signed in some other way,
tab-separated: its id, its email, and what Sarati knows about it — the subject the retired token
sign-in stored, a Clerk user id, or the subject it was connected as at another issuer. Then:

```bash
# An account the retired token sign-in made, to the subject it stored:
docker compose exec sarati sarati-link-sso sam@example.com
# Every such account at once:
docker compose exec sarati sarati-link-sso --all
# Any account, to the person's subject at your provider — by its email or its id:
docker compose exec sarati sarati-link-sso sam@example.com <their sub>
```

The `sub` is the person's ID at the provider, shown in its admin console. An account is found by the
email it holds confirmed, in any letter case, when it is the only account using that email; pass its
id from `--list` for any other. Given an address only an invite
[vouched for](#an-address-an-invite-vouched-for), or one more than one account uses, it names each
account with its id and connects nothing. It connects no account an invite only vouched for, by its
id either — `--list` marks one — since, while no other account holds its address confirmed, the
password whoever made it set would still sign in beside the subject: whoever made it connects single
sign-on in **Settings → Security**, and if they can't sign in,
[`sarati-set-password`](#setting-a-password-from-the-server) with its id hands it to them first, as
long as no other account holds its address confirmed. On a five-container install it is
`docker compose exec service` instead.

When someone signed in before their account was connected and got a new account, that one holds
their subject, so connecting the old one is refused. Add `--move` to take the subject off the new
account and give it to the old one:

```bash
docker compose exec sarati sarati-link-sso sam@example.com <their sub> --move
```

Their next sign-in lands in the old account. The new one is signed out wherever it signed in through
the provider, keeps what it holds but no longer signs in through it, and, with no password either,
gives up its address — which the old account, when it has no password of its own, takes at that
sign-in.

<div id="switching-from-clerk"></div>

### Upgrading from Clerk

Clerk is removed in [v0.2.31](/operate/upgrades/#clerk-is-removed): Sarati signs everyone in itself,
and everyone Clerk signed in is signed out. An account Clerk made has no password and nothing else to
sign in with until it gets one; the boot log counts those accounts and says how each gets in:

- **With email set up,** its owner uses **Forgot password?** on the sign-in screen: a code emailed
  to the account's address sets its first password — see [Resetting a password](#resetting-a-password).
- **Without email,** an owner sets one from the server with
  [`sarati-set-password`](#setting-a-password-from-the-server) and the account's address.
- **An account at a `…@users.clerk.local` address** — what Clerk sign-in stored when Clerk didn't
  share the person's own — receives no mail, so even with email set up it takes
  `sarati-set-password` with that address. Signed in, its owner moves it to their own address under
  [Settings → Profile](#name-and-email) with email set up; until then it stays the sign-in address.

Both need email and password on, which it is unless `LOCAL_AUTH_ENABLED=false` or the three
`OIDC_*` values are set. Signed in, **Settings → Security** connects Google or GitHub beside the
password.

With single sign-on, connect each account Clerk made to the person's subject at your provider
instead, so their first sign-in through it lands in their account. Do it before upgrading, on
v0.2.30 with Clerk still on and the new issuer named for each command as below, or after upgrading,
once the three `OIDC_*` values are set, without the `-e OIDC_ISSUER=…`:

1. List the accounts, then connect each to the person's subject at the new provider — its admin
   console shows it — from a file of `email,sub` lines:

   ```bash
   docker compose exec -e OIDC_ISSUER=https://login.example.com sarati sarati-link-sso --list
   while IFS=, read -r email sub; do
     docker compose exec -T -e OIDC_ISSUER=https://login.example.com sarati sarati-link-sso "$email" "$sub" < /dev/null
   done < subjects.csv
   ```

2. Remove the `CLERK_*` values, set the three `OIDC_*` values, and run `docker compose up -d`. The
   boot log counts any account still not connected.

Someone not connected yet who signs in with an email their Clerk account holds, confirmed by the
provider, is refused until it is connected; otherwise they get a new account, which `--move` sets
right.

### Changing `OIDC_ISSUER`

Accounts are connected per issuer, so a new `OIDC_ISSUER` — another provider, or the same one at a
new address — connects nobody, and every single sign-on session from the old one stops working.
Connect everyone at the new issuer first, as in [Upgrading from Clerk](#upgrading-from-clerk):
`docker compose exec -e OIDC_ISSUER=<the new issuer> sarati sarati-link-sso --list` shows each
account with the subject it has at the old one. For the same provider at a new address, whose
subjects stayed the same, connect each account to that subject; for another provider, to the
person's subject there. Then set the new `OIDC_ISSUER`.

## Roles

Three: `owner`, `admin`, `member`.

| | member | admin · owner |
|---|---|---|
| Read workflows and runs | ✅ | ✅ |
| Create branches, commit, open reviews | ✅ | ✅ |
| Approve a review | ✅ | ✅ |
| Cancel a run, a teammate's too | ✅ | ✅ |
| **Publish, promote or un-promote — to any environment** | ❌ | ✅ |
| [Switch a workflow off](/version-control/save-version-publish/#switching-a-workflow-off) or on again | ❌ | ✅ |
| [Test a branch](/version-control/reviews/#review-it) under an environment — on Default, anyone can | ❌ | ✅ |
| Delete a workflow, protect or unprotect a branch | ❌ | ✅ |
| [Let their own AI assistant work here](/agents/team-workspaces/), and end it | ✅ | ✅ |
| Turn all assistants off here, end somebody else's | ❌ | ✅ |
| Invite and remove people, org settings | ❌ | ✅ |
| Change roles, transfer ownership, invite or remove an owner, delete the organization | ❌ | owner only |

A member is a full contributor who cannot ship: a workflow a member creates is saved, not live,
until an owner or admin publishes it. Creating a workflow gives no extra rights over it:
the role decides, and leaving the organization, or being removed, ends access to its workflows and
their runs, including the ones you created. The refusals name the reason:

> Only owners and admins can move the 'staging' pointer in an organization

> Only owners can change member roles

In your personal workspace you are the owner, so none of this applies.

## Reviews need someone else

An author can't approve their own review while somebody else in the workspace could, which is anyone but a
viewer. So a second member is what turns
[protected branches](/version-control/branches/#protect-a-branch) into a real gate rather than a formality. Working alone, you can approve your own, otherwise nothing could ever
merge.

## Sessions

Each sign-in, by password, Google, GitHub or single sign-on, is a session on that device — with
[two-step verification](#two-step-verification) on, once its code is entered. It lasts 7 days from the
sign-in and ends early when it is signed out; using Sarati keeps it going without signing in again,
but never past the 7 days.

**Settings → Security → Where you're signed in** lists every device signed in to the account — its browser and
system, its address, when it signed in and when it was last active, with **This device** marking the
one in use. **Sign out** on a row ends that device's session, and **Sign out of all other devices**
ends every one but this. The device signed out is refused on its next request, the AI composer
included. A sign-in still waiting for its two-step code isn't listed, and turning two-step
verification on signs out every other device.

From v0.2.38 on, whatever signs out your other devices and keeps this one also gives this one a new
session. If someone copied this browser's cookies, their copy stops working at that moment too.

### Confirming it's you

Signing another device out, deleting the account, adding a first password, connecting or
disconnecting Google, GitHub or single sign-on, [changing the email](#name-and-email) and creating
an [API key](/agents/api-keys/) ask the
person to confirm it's them when their last sign-in was more than 10 minutes ago: by their password,
by signing in again at their identity provider (Google's account picker when it is Google), or by
choosing the connected account at Google or GitHub — whichever the account is connected to. It
happens in place, and the 10 minutes start again from there. An API key can't do any of these.

Once [two-step verification](#two-step-verification) is on, confirming it's you takes a code from
the authenticator app or a backup code, and nothing else: the password, Google, GitHub and single
sign-on are refused, so someone holding a signed-in browser and the password still can't turn
two-step off, make an API key or move the account to their own email. Changing the password then
needs this confirmation too, within the same 10 minutes, beside the current password.

A device can be left with none of these: signed in through Google, GitHub or single sign-on, it
disconnected that provider, and the account's other way in was then turned off or removed from
`.env`. Signing out there can leave no way back in, so it is never told to. With passwords on,
[email](/operate/configuration/#email) set up and the account's address confirmed, it offers a code
to set a password instead, which signs that device in afresh. Without email, or for an address the
account doesn't hold confirmed, which is sent no code, it asks an owner to set one with
[`sarati-set-password`](#setting-a-password-from-the-server); with passwords off, to turn them on,
and to set one if the account has none.

Google and GitHub are not asked to sign the person in again: a browser still signed in there confirms
with one click on their account picker. On a shared computer, sign out of Google or GitHub as well as
Sarati.

### Signing someone out from the server

An operator with shell access can end every session of an account at once — after removing someone
at the identity provider, say, or when a device is lost:

```bash
cd sarati && docker compose exec sarati sarati-sign-out someone@example.com
```

It takes the account's email or id, says how many sessions it ended, and each device signs in again
on its next request. By address, it acts only on the one account that uses the address and holds it confirmed. At an
address only an invite [vouched for](#an-address-an-invite-vouched-for), or one more than one
account uses, it names each account — its id, whether its address is confirmed, vouched for or
neither, and how it signs in — and signs no one out. Pass the id once you've checked who
asked: an address an invite vouched for may be someone else's. Their API keys are not touched: revoke those in **Settings → Keys → API keys**, which
only their owner sees. On a five-container install it is `docker compose exec service` instead;
running it by hand, `docker exec -it sarati`.

### What is recorded

Sarati keeps a record of what happens to an account's access, for its person and for you to look
back at when something seems wrong:

| Recorded | With |
| --- | --- |
| Each sign-in | how: password, Google, GitHub or single sign-on, and whether an authenticator or a backup code proved it |
| Devices signed out by anything but **Sign out** on the device itself | why, how many, and, when it was one, when that device had signed in |
| Password sign-in or two-step codes [paused](#too-many-wrong-passwords) | which of the two, and until when |
| Passwords or codes [paused on a device that's signed in](#too-many-wrong-tries-on-a-device-thats-signed-in) | which of the two, until when, when the device that gave the last wrong one had signed in, and, where devices are counted together, whether they signed in with Google, GitHub or single sign-on |
| An agent connected or disconnected | its name, what it may do, and why it ended |
| An API key made or revoked | its name, what it may do, and why it ended |

The first four are deleted after 90 days. In one day (UTC) an account's first 20 sign-ins, the first
20 times devices were signed out, and the first 20 pauses on signed-in devices (passwords and codes
apart) each have a record; the rest of that day share one with a count. The pauses of signing in of a
day share one too. Records of agents and API keys are kept until the account
is deleted. It takes them with it, except those of a team workspace, which stay there without the name.

None holds an IP address, the device, or any part of a password, code or key. An agent chooses its
own name, so its name proves nothing. A record that can't be written never stops a sign-in or a
sign-out: the service logs `Lost the record`, with the event and the account's id.

No screen shows these yet. An operator reads one account's in the database (on one container,
`exec sarati psql -h 127.0.0.1` in place of `exec db psql`; running it by hand,
`docker exec sarati psql -h 127.0.0.1 -U sarati sarati -c "…"`):

```bash
cd sarati && docker compose exec -T db psql -U sarati sarati -c "SELECT e.created_at, e.type, e.payload FROM domain_events e JOIN organizations o ON o.id = e.org_id JOIN users u ON u.id = o.personal_owner_id WHERE lower(u.email) = 'someone@example.com' AND (e.type IN ('user.signed_in', 'user.session_revoked', 'user.sign_in_paused', 'user.confirm_paused') OR e.type LIKE 'agent.%' OR e.type LIKE 'api_key.%') ORDER BY e.created_at"
```

## Passwords

Passwords are at least 12 characters — length beats symbols — and can't be one of the passwords
known from data breaches, which Sarati carries a list of, and on an instance
[open to sign-up](#open-sign-up) checks online too: signing up, a reset, **Settings → Security** and
`sarati-set-password` all refuse one. A password set before this check is checked at its next
sign-in, and again at the first sign-in a week after each check. A breached one doesn't sign in:
with [email](/operate/configuration/#email) set up, the person is emailed a code and chooses a new
password on the spot; without it, an owner sets one from the server. Signing in with it again while
that code still works brings the same code back instead of sending another, and once no more codes
can be sent for now the screen says how long to wait.

### Resetting a password

With email set up, **Forgot password?** on the sign-in screen asks for the address — filled in with
the one typed there — and emails it a 6-digit code. Entering the code with a new password signs in
on that device and signs the account out everywhere else. The code works for 10 minutes and 5
tries, and can be sent again after 30 seconds, as a sign-up's can.

Every address gets the same answer, so the screen never tells anyone whether an account exists. An
address with no account here, or one not yet confirmed — including one an invite only
[vouched for](#an-address-an-invite-vouched-for) — is emailed nothing; confirm it first in
**Settings → Profile**. An account with no
password and your identity provider (single sign-on) connected follows that provider, even with
Google or GitHub connected too: it is emailed how to sign in instead of a code until single sign-on
is disconnected. An account that signs in only with Google or GitHub, or that was made by Clerk or
by a single sign-on this instance no longer uses, is emailed a code and sets its first password this
way — for a Google or GitHub account, a way in beside them.

Each reset and password change is emailed to the account, at an address it holds confirmed, or
through an invite while no other account holds it confirmed, with a link to reset the password if it
wasn't them.

### Changing a password

**Settings → Security → Password** changes the password given the current one, however recently you signed
in — with [two-step verification](#two-step-verification) on, after
[confirming it's you](#confirming-its-you) by a code as well. An account without one — one that signs in only with Google or GitHub, or connected only to a
single sign-on this instance no longer uses — adds one there within 10 minutes of signing in or
[confirming it's you](#confirming-its-you), and can then disconnect Google or GitHub, since the
password is a way in. Where
this sign-in can't confirm it's you in place, Settings offers the reset instead on an instance that
sends [email](/operate/configuration/#email), to an account whose address is confirmed, which sets
a first password the same way; otherwise an owner sets one with
[`sarati-set-password`](#setting-a-password-from-the-server). An
account with no password and single sign-on connected follows your identity provider, even with
Google or GitHub connected too: it can't have a password here, and Settings says there is none to
set, until single sign-on is disconnected. Either way
every other device is signed out, and this one stays signed in. With email set up and your address
confirmed, **Forgot password?** beside the current password opens the reset with your address
filled in, and works from a device that is still signed in.

### Too many wrong passwords

Ten wrong passwords for one address within an hour, signing in under any spelling of its domain,
pause password sign-in there for an hour, whether or not the address has an account. Each is counted before it is checked, so passwords tried at once never get
past ten. An account with a password is emailed that it happened, at an address it holds confirmed,
or through an invite while no other account holds it confirmed. While it lasts even the right
password is refused, and the screen says it might be the pause. Devices already signed in stay
signed in, Google, GitHub and single sign-on still work, and a reset or `sarati-set-password` lifts
the pause at once. Wrong [two-step codes](#too-many-wrong-codes) are counted apart, per account,
and neither lifts their pause.
Renewing the pause every hour and spending an address's [code limits](#confirming-the-address),
someone on three networks can keep an account with a password out of both password sign-in and a
reset for a day; then `sarati-set-password` is the way back in.

Password sign-in at an address never reaches an account whose address isn't its own: one an invite
[vouched for](#an-address-an-invite-vouched-for) while another account holds the address confirmed,
or one neither vouched for nor holding its address confirmed. The passwords such an account gives
confirming it's you or changing its password never count toward the pause at its address or clear the
count there.

### Too many wrong tries on a device that's signed in

A password or a two-step code given on a device that's already signed in — confirming it's you,
changing the password, new backup codes or turning two-step off — is counted for that device alone,
passwords and codes apart. Ten wrong ones within an hour pause it there for an hour: the tenth is
answered with the pause, even the right one is refused until it ends, and the screen says how long to
wait. The device stays signed in, but it can't change the password while passwords are paused there,
nor sign out your other devices once its last confirmation is 10 minutes old.

A device signed in with Google, GitHub or single sign-on gave no password to sign in, so signing out
and in again there would bring ten fresh guesses at it. Wrong passwords are therefore counted together
on all your devices signed in the same way, and pause on all of them; Google, GitHub or single sign-on
still confirms it's you there, or a two-step code where two-step verification is on. Devices signed in
with your password keep a count of their own, and so do two-step codes on every device.

Signing in, and devices signed in another way, aren't affected, nor does a pause at
[sign-in](#too-many-wrong-passwords) affect a device that's signed in. So nobody at a device you left
signed in, or who only knows your address, can stop you from confirming it's you: on your devices that
share the pause, Google, GitHub or single sign-on still does it, or a two-step code. Then sign that
device out under **Where you're signed in**. If it was signed in with Google, GitHub or single sign-on,
sign it out there too, or it can sign in to Sarati again.

Reloading, signing out the others, or signing in again gives no fresh tries: signing in with the
password takes the password itself.

The account is emailed the first time in a day that this happens, at an address it holds confirmed,
or through an invite while no other account holds it confirmed, with a link to **Where you're signed
in**. If that email certainly wasn't sent, the next pause is emailed instead.

Forgotten the password? **Forgot password?** beside it emails a code where Sarati sends email and your
address is confirmed, Google, GitHub or single sign-on confirms it's you where one is connected, and
otherwise whoever runs this Sarati can set a new one with `sarati-set-password`.

### Setting a password from the server

An operator with shell access can set anyone's password — the way back in when the instance sends
no email:

```bash
cd sarati && docker compose exec sarati sarati-set-password someone@example.com
```

It takes the account's email or id. By address, it acts only on the one account that uses the address and holds it confirmed. At an
address only an invite [vouched for](#an-address-an-invite-vouched-for), or one more than one
account uses, it names each account — its id, whether its address is confirmed, vouched for or
neither, and how it signs in — and sets nothing. Pass the id once you've checked who
asked: an address an invite vouched for may be someone else's.
It sets a password only where password sign-in reaches the account. Given the id of an account an
invite only vouched for whose address another account holds confirmed, or of one neither vouched for
nor holding its address confirmed, it says so and how the account still signs in, and sets nothing:
password sign-in at an address reaches only the account whose address it is — one that holds it
confirmed, or holds it through an invite while no other account holds it confirmed — and this one
isn't, so a password would be no way in.
Given the id of an account an invite only vouched for while no other account holds its address
confirmed, it hands the account over: it says so before it asks for the password, and as it sets the
password it disconnects Google, GitHub, single sign-on and every
[assistant that signed in](/agents/mcp/#sign-in-from-the-assistant) from the account and revokes every API
key of it, so the password you set is its only way in and nothing whoever made the account connected
still signs in. What it made in its workspaces, connected apps included, stays. If whoever asked
didn't make the account, delete it instead with
[`sarati-delete-account`](#deleting-an-account-from-the-server) and its id.
It refuses a password on the breached list, and setting one signs the account out everywhere and
lifts a pause. It leaves [two-step verification](#two-step-verification) on: the next sign-in still
asks for a code, and [`sarati-reset-two-step`](#turning-off-someones-two-step-from-the-server) turns
it off. On a five-container install the service is its own container, so it is
`docker compose exec service` instead. Running it by hand without the installer, it is
`docker exec -it sarati`. Run from a source checkout, it needs the service's `DATABASE_URL`,
`SECRET_KEY` and `OPEN_SIGNUP` in its environment: whose address is whose depends on whether sign-up
is open, so without the service's `OPEN_SIGNUP` it could set a password that never signs in.

With single sign-on on and passwords off, this is also the way in while the provider is down: set
`LOCAL_AUTH_ENABLED=true`, run `docker compose up -d`, and sign in with the password you set.

## Two-step verification

With two-step verification on, signing in asks for one more thing after the password, Google,
GitHub or single sign-on: the 6-digit code an authenticator app on the person's phone shows, or one
of their backup codes. Someone who learns the password, or gets into the Google account, still
can't sign in. Anyone can turn it on for their own account; the instance needs its
[`FERNET_KEY`](/operate/configuration/#what-the-installer-writes), which every install has.

### Turning it on

**Settings → Security → Two-step verification → Set up**. If your last sign-in was more than 10
minutes ago, you [confirm it's you](#confirming-its-you) first, in place.

1. Scan the QR code with an authenticator app — most password managers are one — or type the setup
   key shown under it. The set-up works for 30 minutes; **Start again** gives a new one.
2. Enter the code the app shows, and **Turn on**.
3. Save the 10 backup codes it shows, with **Copy all** or **Download**. They are shown this once.

Turning it on signs out every other device, and the account is emailed that it happened, at an
address it holds confirmed, or through an invite while no other account holds it confirmed. A device someone else holds, signed in or confirmed within the last 10
minutes, can turn it on with their own phone and so keep the account's owner out; the email says
to ask whoever runs this Sarati to
[turn it off](#turning-off-someones-two-step-from-the-server) and then reset the password.

An account that signs in through single sign-on may already be asked for a second step by the
identity provider; this one comes after it.

### Signing in with a code

After the password — or Google, GitHub, single sign-on, a reset's new password, or a password sign-in
through an invite — the screen asks for the app's current code. Nothing is signed in until it is
right: no session begins, an invite is not accepted, and single sign-on doesn't move the account to
a new address. The step lasts 5 minutes and takes 5 codes; after that, sign in again. Each code from
the app works once, so a second sign-in within the same 30 seconds waits for the next code.
**Use a backup code instead** takes a backup code, which signs in once.

### Backup codes

Each of the 10 backup codes works once in place of a code from the app — the way in when the phone
is lost — written in any case, with or without its hyphens. **Settings → Security → Two-step
verification** shows how many are left. **New backup codes** makes another 10 and the old ones stop
working; like **Turn off**, it asks for a code from the app or a backup code. The account is emailed
each time.

**Turn off** deletes the app's key and the backup codes; devices stay signed in. Set it up again to
move to another phone.

A lost phone: sign in with a backup code, then turn two-step off with another and set it up on the
new phone. With neither the phone nor a backup code, ask whoever runs this Sarati to turn it off
from the server.

### Too many wrong codes

Ten wrong codes for one account within an hour, signing in, pause its codes there for an hour: the
tenth is answered with the pause, even the right code or a backup code is refused until it ends, and
the screen says how long to wait. Each is counted before it is checked, so codes tried at once never get past ten.
Codes given on a device that's already signed in are
[counted for that device](#too-many-wrong-tries-on-a-device-thats-signed-in) instead.
The account is emailed when a pause starts, at an address it holds confirmed, or through an invite
while no other account holds it confirmed, since whoever typed them got past its password or another
way in. Devices already signed in stay signed in.

The count is the account's own, apart from its address's
[wrong passwords](#too-many-wrong-passwords): a password reset and `sarati-set-password` leave it,
so someone who holds the mailbox gets no fresh guesses. A right code at sign-in, turning two-step off, or
`sarati-reset-two-step` clears it.

### Turning off someone's two-step from the server

When someone has lost both their phone and their backup codes, check the request came from them,
then:

```bash
cd sarati && docker compose exec sarati sarati-reset-two-step someone@example.com
```

It takes the account's email or id, deletes its authenticator key and backup codes, signs it out on
every device, clears its wrong codes and emails it that two-step verification is off. They then sign
in without a code, and can set it up again in Settings. An account with it off is left as it is.
By address, it acts only on the one account that uses the address and holds it confirmed. At an
address only an invite [vouched for](#an-address-an-invite-vouched-for), or one more than one
account uses, it names each account — its id, whether its address is confirmed, vouched for or
neither, and how it signs in — and turns nothing off. Pass the id once you've checked who
asked: an address an invite vouched for may be someone else's. On a
five-container install it is `docker compose exec service` instead; running it by hand,
`docker exec -it sarati`. Run from a source checkout, it needs the service's `DATABASE_URL`,
`SECRET_KEY` and `OPEN_SIGNUP` in its environment.

## Name and email

**Settings → Profile** shows the name and the email the account signs in with. **Edit** beside the
name changes it at once, without confirming it's you: up to 80 characters, never blank.

**Change** beside the email moves the account to another address, once a code proves it reaches
the person:

1. Enter the new address and **Send code**. If you last signed in more than 10 minutes ago, you
   [confirm it's you](#confirming-its-you) first, in place.
2. Enter the 6-digit code emailed to the new address. It works for 10 minutes and takes 5 tries, a
   new one can be sent 30 seconds after the last, twice, and the address's
   [code limits](#confirming-the-address) count it as they count a sign-up's.

From then on a password sign-in, a reset and every email use the new address, and the old one no
longer reaches the account. Google, GitHub and single sign-on still sign it in, and every device
already signed in stays signed in. A reset code or another change's code the account had waiting
stops working.

- **Every address is sent a code,** whether or not another account holds it, so the screen never
  tells anyone which addresses have an account here. The code for an address another account holds
  changes nothing, and the screen then says "Another account uses that email".
- **The old address is told,** when the account held it confirmed, or through an invite while no
  other account held it confirmed: an email says the account signs
  in with another address now, shown as its first character and domain (`s***@example.com`), that
  its devices stay signed in, and to ask whoever runs this Sarati for help if it wasn't them. Any
  other address may not be the person's, so it is told nothing.
- **On an instance [open to sign-up](#open-sign-up),** the new address follows a sign-up's rules,
  with the same answers: at one of your email domains when you set them, not a throwaway domain,
  and not another spelling of a mailbox another account holds, like `J.Smith+news@googlemail.com`
  for `jsmith@gmail.com` — which, like a taken address, is told only once its code is entered.
- **An account that follows your identity provider** — no password, and single sign-on connected,
  even with Google or GitHub too — takes its email from the provider at each sign-in, so Profile
  shows it without **Change**.
- **Without [email](/operate/configuration/#email),** nothing can prove a new address: Profile shows
  the email without **Change** and says to ask whoever runs this Sarati to set up email.
- **An address an invite only [vouched for](#an-address-an-invite-vouched-for)** shows as not
  confirmed. With email set up, **Confirm** beside it emails a code to that address, with the same
  lifetime, tries and limits as a change's; entering it confirms the address in place — nothing
  moves and nobody is emailed. If another account has confirmed the address meanwhile, the code
  changes nothing and the screen says "Another account has confirmed this address", so you can
  change this account's email instead. Without email, Profile
  says the address can't be confirmed until whoever runs this Sarati sets up email.

An API key can change neither.

## Deleting an account

Anyone can delete their own account from **Settings → Security → Delete account**. Before anything happens it
shows what goes: their personal workspace's workflows and connections, each workspace where they are
the only member, and each workspace they will leave, with who its workflows pass to. If their last
sign-in was more than 10 minutes ago, they [confirm it's them](#confirming-its-you) first, in place.
They then type their email to confirm. An API key cannot delete its account.

Deleting is refused, naming each reason and changing nothing, while the account:

- is the last owner of a workspace that has other members — they make another member an owner
  first;
- has a connected account that a workspace's environments use — an owner or admin replaces or removes
  it under **Integrations → Environments**, or they disconnect it under **Integrations**;
- is the only account on the instance.

From the moment they confirm, the account is refused everywhere: every device it is signed in on,
its API keys (MCP included), its password, Google, GitHub and single sign-on. Its email is free for
a new account at once. Every emailed code still waiting at its email, if it was confirmed — or held
through an invite while no other account held it confirmed — stops working unless another account asked for it. Anywhere else — its email otherwise, one it
[changed from](#name-and-email), or one only its Google, GitHub or single sign-on account showed,
any of which may be someone else's now — a code it was waiting on, such as one to move to a new
address, stops working but still counts against that address's code limits, and nobody else's code
is touched, so someone signing up there carries on. Its
[two-step verification](#two-step-verification) key and backup codes are deleted then too. In the
minute after, the service:

- deletes its workflows, runs and run history, connections (revoking their accounts at Composio),
  API keys, provider keys and composer conversations. The composer's working copies of those
  conversations, files on its disk, go within the hour, or when it next starts. Run from source, a
  copy in the folder of another checkout or another spelling of the database address goes the next
  time a composer runs with that checkout and address, or when any composer starts once that
  folder has gone 30 days unused;
- deletes each workspace where it was the only member, and empties its personal workspace;
- removes it from every other workspace. A workflow it created there passes to that workspace's
  earliest-joined owner and keeps running on its triggers;
- keeps what it did in shared workspaces — versions, reviews, comments, approvals and run history —
  shown as **Deleted user**, with no email and without the names of its API keys and connected assistants.
  A version saved before v0.2.30 that the upgrade could not
  match to one member, or saved while the instance ran an earlier release, keeps its author's name
  (see [v0.2.30](/operate/upgrades/#v0230));
- takes each address it had out of the workspaces' records made while the address was its own, and
  deletes the invites it accepted and those sent to one of its addresses in that time that expired.
  An address is someone's while they hold it confirmed; a record made while nobody does goes with
  whoever confirms it next or, until someone does, with whoever held it last, unless that one was
  deleted before the record was made. So once another
  account confirms an address this one [changed from](#name-and-email), single sign-on moved it
  from, or [`sarati-link-sso --move`](#connecting-accounts-from-the-server) took from it, that
  account's records of it stay — and deleting that account leaves this one's, unless this one left
  it before the upgrade to v0.2.31 or while the instance ran v0.2.30 again, which kept no record of
  when: a later holder's deletion can then take the address out of this one's records too, as
  v0.2.30's did. Likewise, once that account leaves the address while the instance runs v0.2.30
  again, and no account has held it here since, a deletion of this one begun on this version can
  take the address out of that account's records too, finished here or there. Holding an address
  through an invite counts as holding it confirmed only if no other account held it confirmed when
  this one left it, or when its deletion began, and then only from when the last other account to
  hold it left it, or from the start if none had. Its last address counts only if, when the deletion
  began, it was confirmed, or held through an invite while no other account held it confirmed.
  When it counts, deleting an account an invite vouched for ends a sign-up code waiting at the
  address, which can be its real owner's, and takes the address out only of the records made since
  the last other account to hold it left it — or, if none has, out of records made before it signed
  up too, as for anyone first to hold an address, which can include invites other workspaces sent to
  the real owner. If another account holds that address confirmed when the deletion begins, deleting
  this one takes it out only of the invites it accepted while holding it through an invite and their
  events. Any other address it never held confirmed is taken out nowhere, nor one only its single
  sign-on was linked at, since either may be someone else's.
  One it gave up to an account holding the same mailbox under another spelling of its domain was
  never recorded as its own, as no earlier version kept who held the mailbox when. If this one was
  made before the one that kept the mailbox took its address — when that one was made or, if later,
  last changed its address — or at a time unknown, deleting this one takes the address out only of
  the invites it accepted there, and the one that kept the mailbox takes the records made since it
  took its address; the rest go only with that one's deletion, and only once every one that gave the
  mailbox up as this one did is deleted before it. None of this holds if the one that kept the
  mailbox took its address at a time unknown, or no later than this one was made: that one's
  deletion then takes the records of this one's holding too, and this one's takes the address out of
  the invites it accepted there and, if it accepted one, out of the records made before that
  account, and every other one known to have held the address confirmed or through an invite, was
  made — no account holds
  an address before it exists. One of those already being deleted counts for none of this, as its
  own deletion takes the address out of its records, unless v0.2.30 marked or finished it after
  going back, as below; if one of the others has no recorded creation time, the address is taken out
  of none of those records, as any of them may be that account's. All of this is for a deletion
  begun and finished on this version; one finished on v0.2.30 after going back takes what that
  version takes, as [Going back](/operate/upgrades/#going-back) says. A deletion begun on v0.2.30
  after going back reads none of the addresses the account left here, whose record that version's
  mark replaced: finished here, it takes out its last address, confirmed or not, each one its single
  sign-on was linked at and each one an invite it accepted was sent to, as that version did, but,
  beyond the invites it accepted and their events, which go whenever they were sent, each only out
  of the records made before the first other account known to hold it confirmed or through an
  invite, or to have left it here, was made, one already being deleted aside, and out of none if one of those has no recorded
  creation time. So, begun there, the deletion of one that kept a mailbox takes the address out only
  of records made before the first account that gave the mailbox up as above was made, and none made
  since it took it, while one of those is not deleted; and that of one that gave the mailbox up
  takes it out, beyond the invites it accepted there, only of records made before the one that kept
  it was made. Coming back, a deletion v0.2.30 finished, begun there or here, is finished again here
  if the account left an address here, taking nothing more out. Either way, until it is finished
  here, the record that this one left an address here keeps the records of its holding that its
  deletion leaves naming that address out of what the deletion, begun on this version, of an
  account that took the address after this one, and holds it or left it here, takes; once it is
  finished, that record is gone, so such a deletion finishing after it can take the address out of
  them, and out of the records of an account that left the address unseen before this one, as
  v0.2.30's did.
  An invite belongs to the account that accepted it: deleting that account deletes the invite and
  takes the address out of its events, whenever it was sent, and deleting the account that held the
  address when it was sent leaves both;
- keeps a record of each invite it emailed, naming no address, so the
  [daily invite emails](/operate/configuration/#email) it shared with the accounts its invites signed
  up are not given back.

It can't be undone. Your backups and logs are your own: a deleted account stays in a backup until
that backup expires.

### Deleting an account from the server

When someone asks you to delete their account and can't do it themselves, check the request came
from them, then:

```bash
cd sarati && docker compose exec sarati sarati-delete-account someone@example.com
```

It lists what it would delete, or why it can't, asks you to type the account's email, and then waits
up to 5 minutes for the service to finish — the service has to be running. Pass the account's id
instead of an email for an account whose address is not confirmed, or only vouched for by an
invite, and whenever more than one account uses the address — always when removing an account
someone made at another person's address. Given an address more than one account uses, it names
them all, with their ids, and deletes nothing. Run it again for an account
already being deleted to wait for it. On a five-container install it is `docker compose exec service`
instead; running it by hand, `docker exec -it sarati`. Run from a source checkout, it needs the
service's `DATABASE_URL` and `OPEN_SIGNUP` in its environment.
