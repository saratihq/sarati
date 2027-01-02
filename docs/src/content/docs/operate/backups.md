---
title: Nightly backups
description: Have Sarati copy its database every night into a storage of your own, and tell you when it can't.
---

**From v0.2.46 on.** Give Sarati a bucket, and it makes an encrypted copy of itself there every night. It
checks each copy, tries one out every week, and emails you when something is wrong.

This works for the one-container install with its own database. For five containers or
[your own Postgres](/start/install/#your-own-postgres), see [Back up](/operate/upgrades/#back-up).

## Turn it on

### 1. Make a bucket that locks its files

Any storage that speaks S3 and has **Object Lock** will do, such as Backblaze B2 or Amazon S3. Keep it with
another company than your server, so one lost account can't take both.

- Make the bucket **private**, with **Object Lock** on.
- Set its **default lock to exactly 6 days**, in *compliance* mode where you are asked. During those days
  nobody can delete a copy, neither you nor someone who broke into your server. With a longer lock, old
  copies can't go when Sarati no longer keeps them.
- Make a **key for this bucket alone** that may list, read, write and delete files. On Backblaze, also tick
  *Allow List All Bucket Names*.

### 2. Make a passphrase

Let your password manager make one of 40 letters and digits, and **keep it there**, together with the
bucket's address and the key. Every copy is encrypted with it. Without it nobody can open a copy, and we
can't help.

### 3. Tell Sarati

Add these lines to the `.env` in your `sarati` directory, then run `docker compose up -d`. With
`docker run`, pass each as `-e NAME=value`.

```bash
SARATI_BACKUP_TO=https://s3.us-east-005.backblazeb2.com/your-bucket
SARATI_BACKUP_KEY_ID=
SARATI_BACKUP_KEY=
SARATI_BACKUP_PASSPHRASE=
SARATI_BACKUP_EMAIL=you@example.com
```

| | |
|---|---|
| `SARATI_BACKUP_TO` | The storage's S3 endpoint, a slash, and the bucket's name. |
| `SARATI_BACKUP_KEY_ID`, `SARATI_BACKUP_KEY` | The key from step 1. |
| `SARATI_BACKUP_PASSPHRASE` | The passphrase from step 2, at least 20 characters. |
| `SARATI_BACKUP_EMAIL` | Who hears about the backups. Needs [email](/operate/configuration/#email) set up; without it, problems are only in the log. |
| `SARATI_BACKUP_MAX_GB` | Optional. The most the bucket may hold, in gigabytes. Default `9`, which stays inside Backblaze's free 10 GB. `0` means no limit. |

The first copy is made within minutes, once your Sarati has an account. An email says when it is done.

### 4. Try your passphrase once

Sarati has the passphrase. This proves that *you* have it too:

```bash
docker compose exec sarati sarati-check-backup --ask
```

Paste the passphrase from your password manager. Sarati restores the newest copy into a database of its own
with it, and says what it found. Nothing in your Sarati changes. The question waits five minutes. With
`docker run`, it is `docker exec -it sarati sarati-check-backup --ask`.

## What is copied, and for how long

- **In a copy:** everything in Sarati's database, such as accounts, workflows, versions, run history and
  connections, and the two keys that open the logins stored in it.
- **Not in a copy:** how far a run had got while the copy was made, and your `.env`. Keep a copy of the
  `.env` yourself.
- **When:** every night after 03:00 UTC. If a try fails, there are two more, an hour apart. If Sarati
  restarts while a copy is being made, that try ends, so that Sarati is back at once.
- **How many:** the newest 7. What people delete in Sarati is therefore still in the copies for about a
  week, and longer if nights fail.
- **A night that is suddenly tiny** pushes no larger one out for 30 days, and you get an email, so that a
  database emptied by mistake doesn't replace the good copies.

## The emails

You get one when the first copy is done, when three tries in one night have failed, and when backups work
again. You also get one when a setting is missing, a copy can't be restored, a night is unusually small, old
copies can't be deleted, the maximum is passed, or another Sarati's copies are in the bucket. Those that
report a problem come again every week until it is over. If the disk is full, so that the backup can't note
down what it did, no copy is made and the email comes every night. If a check hangs for more than three
hours, no copy can be made either, and the email comes every day until you restart Sarati.

An email can't tell you that the whole server is gone. For that, have a monitoring service ask
`https://<your-sarati>/api/health/backup` once a day:

| Answer | Meaning |
|---|---|
| `200` | The newest good copy is less than 36 hours old, and the last one tried out could be restored. |
| `503` | It is older, there is none yet, or the last one tried out could not be restored. |
| `404` | Backups are not set up. |

## Get back from a copy

You need the bucket, its key and the passphrase, but nothing from the old server. Sarati fetches the copy
itself, into a new, empty volume.

**Stop the other Sarati first, for good,** if it still runs. Two made from one database run every schedule
twice and delete each other's one-click triggers.

**1. Prepare the new one, without starting it.** The [installer](/start/install/) starts Sarati at once, so
fetch its file by hand:

```bash
mkdir sarati && cd sarati && curl -fsSL -o docker-compose.yaml https://raw.githubusercontent.com/saratihq/sarati/main/docker-compose.single.yaml
```

Put your old `.env` beside it. If you don't have it any more, make one with the address and the
[settings of the backups](#3-tell-sarati):

```bash
SARATI_STACK=single
SARATI_URL=https://sarati.example.com
SARATI_BACKUP_TO=https://s3.us-east-005.backblazeb2.com/your-bucket
SARATI_BACKUP_KEY_ID=
SARATI_BACKUP_KEY=
SARATI_BACKUP_PASSPHRASE=
SARATI_BACKUP_EMAIL=you@example.com
```

**2. Add these two lines** to that `.env`:

```bash
SARATI_RESTORE=latest
SARATI_ORIGINAL_IS_GONE=yes
```

`latest` is the newest copy. For an older one, write its name instead, like `20270104T030000Z`: each night's
folder in the bucket is named by its time in UTC.

**3. Start it and read along.** It takes a few minutes:

```bash
docker compose up -d && docker compose logs -f
```

The log says how old the copy is. If it's older than it should be, run `docker compose down` and look in the
bucket: whoever has its key can delete copies, though not change what is in one unnoticed. To start over with another
copy, delete the new volume with `docker compose down -v` first.

When it says that the copy is in place, remove the two lines again and run `docker compose up -d` once more.
If you forget, nothing is brought back twice.

If something is in the way, the log names it in a line that starts with `sarati restore:`, and the volume
stays as it was. The usual one is *the volume already holds a Sarati*: it was started there once and made
itself a new, empty database. Nothing is ever written over, so give it another volume. If you are certain
that nothing in this one is needed, `docker compose down -v` deletes it.

With `docker run`, use a new volume name and pass every setting as `-e NAME=value`.

### What is different afterwards

Everything is as it was that night, and goes on from now:

- **Everybody signs in again,** with the password of that night. Assistants connect again. Invites nobody had
  accepted are gone, so send them again.
- **Two-step backup codes used since then work again.** Whoever used one makes new ones under
  **Settings → Security → Two-step verification**.
- **Every API key is revoked,** because one that was revoked after the copy would work again. The log says how
  many. Tell the people whose scripts used one.
- **Triggers start from now.** What a schedule or an app missed in between isn't made up for. A workflow that
  was switched off stays off.
- **Runs that were under way have ended,** with an error that says why. Each may have finished on the old
  Sarati, so look before you start one again. Approvals that were waiting can't be decided any more; the log
  names them.
- **A workflow that was already failing that night** sends no email about it for a day.
- **Copies go on** in the same folder of the bucket.

**What people changed after that night is undone.** Tell them: "Check your password, two-step verification,
sign-ins, members, connections and webhook secrets. Anything you changed after *(time of the copy)* is as it
was before. A key you replaced since is the old one again, so replace it once more. A workflow you switched off,
changed or deleted since is back as it was, and runs. If you turned assistants off for a workspace since, turn
them off again."

### Accounts deleted since the copy

They are back too, and their workflows run. [Delete each again](/operate/users/#deleting-an-account-from-the-server)
right away, by its id. The old server's log has the ids, in lines like `account 1f0c… deleted`. If that log is
gone, nothing else names them, so tell everybody: "If you deleted your account after *(time of the copy)*, it is
back. Sign in with your old password and delete it again, or write to me. If it lists a workspace you had
handed on, write to me first."

**Read the list the command shows before you type the email.** It deletes every workspace where this person is
the only member, with its workflows. If they had handed one on to somebody who joined after that night, the copy
doesn't know. Press Enter, and nothing is deleted. Then put the new owner in first:

1. That person makes an account again, through an invite or [open sign-up](/operate/users/#open-sign-up).
2. Open the database with `docker compose exec sarati psql -h 127.0.0.1 -U sarati`, and look up the workspace
   and the new account:

   ```sql
   SELECT o.id, o.name, m.user_id, u.email, m.role FROM org_members me JOIN organizations o ON o.id = me.org_id JOIN org_members m ON m.org_id = o.id JOIN users u ON u.id = m.user_id WHERE me.user_id = '<id>' AND NOT me.is_personal;
   SELECT id, email, name FROM users WHERE lower(email) = lower('<email>') AND deleted_at IS NULL;
   ```

3. Make that account an owner of the workspace, and run the command again. It now says that the person leaves
   the workspace:

   ```sql
   INSERT INTO org_members (id, org_id, user_id, role) VALUES (gen_random_uuid(), '<workspace>', '<member>', 'owner');
   ```

The command can also refuse:

- **It says *last owner of* a workspace.** The person had handed it on. Ask its members who the owner was. If
  the first statement above lists that person, make them owner again; if not, put them in as above. Then run the
  command again.

  ```sql
  UPDATE org_members SET role = 'owner' WHERE org_id = '<workspace>' AND user_id = '<member>';
  ```

- **It says the environments of a workspace use an account of theirs.** An owner or admin of that workspace
  picks another one under **Integrations → Environments**. If nobody does, take it out, and the workflows that
  need it stop:

  ```sql
  DELETE FROM environment_connections x USING connections c, environments e WHERE c.id = x.connection_id AND e.id = x.environment_id AND c.user_id = '<id>' AND e.org_id = '<workspace>';
  UPDATE connections SET org_id = NULL WHERE user_id = '<id>' AND org_id = '<workspace>';
  ```

  Before you run the command again, wait 15 minutes, or run `docker compose restart` and give it a minute. In
  that time Sarati deletes the webhooks made with that account. Once the account is gone, it can't, and they
  stay at the app.
- **It says this is the only account.** Everybody else joined after that night, so somebody has to make an
  account first. With single sign-on they just sign in. Otherwise turn on
  [open sign-up](/operate/configuration/#open-sign-up) until one person has signed up. That needs email, Google
  or GitHub set up; without one of them Sarati doesn't start with it.

### By hand

Take this way only if you want to load the database yourself. Nothing under
[What is different afterwards](#what-is-different-afterwards) is done for you then: sessions and keys of that
night work again, and events that waited then still start their runs.

**1. Find the copy.** In the bucket is one folder for your install, and in it one for each night, named by
its time in UTC, like `20270104T030000Z`. Put the one you want into a file named `backup.env`:

```bash
RESTIC_REPOSITORY=s3:https://s3.us-east-005.backblazeb2.com/your-bucket/<install>/<night>
RESTIC_PASSWORD=<passphrase>
AWS_ACCESS_KEY_ID=<key id>
AWS_SECRET_ACCESS_KEY=<key>
AWS_DEFAULT_REGION=us-east-005
```

The last line is the part of the endpoint after `s3.`. Copies are made with [restic](https://restic.net),
which is in Sarati's image.

**2. Fetch its two files.**

```bash
docker run --rm --env-file backup.env --entrypoint restic sarati/sarati -q --no-cache dump --no-lock --path /keys.json latest keys.json > keys.json
```

```bash
docker run --rm --env-file backup.env --entrypoint restic sarati/sarati -q --no-cache dump --no-lock --path /sarati.dump latest sarati.dump > sarati.dump
```

**3. Install Sarati anew** with the [installer](/start/install/), and don't sign up. In its `.env`, set
`SECRET_KEY` and `FERNET_KEY` to the values in `keys.json`, and `SARATI_VERSION` to the `version` there.
Leave the backup settings out for now. Then:

```bash
docker compose up -d
```

**4. Load the database,** then restart so everything reads it afresh:

```bash
docker compose exec -T sarati pg_restore --clean --if-exists -h 127.0.0.1 -U sarati -d sarati < sarati.dump && docker compose restart
```

**5. Sign in and look around.** Everything is as it was that night. That includes what people have undone
since: a password they changed, a key they revoked, someone they removed from a workspace. Do those again.
Then add the backup settings, and delete `backup.env`, `keys.json` and `sarati.dump`: together they open
everything.

A Sarati brought back by hand makes copies in a folder of its own. It never touches the old ones, and emails
you that they are there. Delete them at your storage once you no longer need them.

## Turn it off

Remove all the `SARATI_BACKUP_` lines from `.env`, then have Sarati forget its backups and start without
them:

```bash
docker compose exec sarati rm -r /data/backup && docker compose up -d
```

If you only remove the lines, Sarati can't tell whether you meant it, and emails you every week that the
backups have stopped. The copies stay in the bucket until you delete them there.
