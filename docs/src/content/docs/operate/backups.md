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

You need the bucket, its key and the passphrase, but nothing from the old server.

**Turn the old Sarati off first, if it still runs.** Two made from one database delete each other's
one-click triggers and run every schedule twice.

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

The new Sarati makes copies in a folder of its own. It never touches the old ones, and emails you that they
are there. Delete them at your storage once you no longer need them.

## Turn it off

Remove all the `SARATI_BACKUP_` lines from `.env`, then have Sarati forget its backups and start without
them:

```bash
docker compose exec sarati rm -r /data/backup && docker compose up -d
```

If you only remove the lines, Sarati can't tell whether you meant it, and emails you every week that the
backups have stopped. The copies stay in the bucket until you delete them there.
