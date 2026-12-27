#!/bin/sh
# check-backup.sh <image> <a running container of it without backups>: weeks of nightly backups of a one-container install with 1 GB of memory, into a bucket whose files are locked for 6 days.
# It moves this machine's clock: throwaway machines only.
set -eu
. "$(dirname "$0")/backup-storage.sh"
image=$1 without=$2
base=http://127.0.0.1:8096
OWNER=backups@check.test

cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    docker logs backup-one 2>&1 | grep -v '^{' | tail -80
    docker logs backup-storage 2>&1 | tail -10
    docker exec backup-doubles tail -40 /tmp/mails || true
    nights || true
  fi
  give_back_the_clock
}
trap cleanup EXIT

# ---------------------------------------------------------------- what the check looks at

# The backup's program between two turns: its `sleep`, unless it still waits for the service to answer.
resting() {
  docker exec backup-one sh -c 'for p in $(pgrep -x sleep); do
    set -- $(tr "\0" " " < "/proc/$p/cmdline"); [ "${2:-0}" -le 5 ] || echo "$p"; done' 2>/dev/null || true
}
wait_for_rest() {
  i=0
  until now=$(resting); [ -n "$now" ] && [ "$now" != "${1:-none}" ]; do
    i=$((i + 1))
    [ "$i" -le 400 ] || fail 'the backup does not finish its turn'
    sleep 1
  done
}
begin_turn() { was=$(resting); mark; docker exec backup-one pkill -x sleep; }
turn() { begin_turn; wait_for_rest "$was"; }

logs() { docker logs backup-one 2>&1; }
mails() { docker exec backup-doubles sh -c 'cat /tmp/mails 2>/dev/null || true'; }
mark() { logged=$(logs | wc -l); mailed=$(mails | wc -l); }
new_logs() { logs | tail -n "+$((logged + 1))"; }
new_mails() { mails | tail -n "+$((mailed + 1))"; }
said() { new_logs | grep -Eq "$1" || { new_logs | grep 'sarati backup' || true; fail "$2: its log does not say '$1'"; }; }
silent() { if new_logs | grep -E "$1"; then fail "$2"; fi; }
told() { new_mails | tr '\n' ' ' | grep -Eq "$1" || { new_mails; fail "$2: no email says '$1'"; }; }
untold() { if new_mails | grep -E "$1"; then fail "$2"; fi; }

# One line for every night in the bucket: its folder, how many snapshots it has, how many bytes.
nights() {
  docker exec -w /opt/sarati/service -e "KEY=$KEY" backup-doubles node -e '
    const { BackupStorage } = require("./dist/backup/backup-storage.js");
    new BackupStorage("http://127.0.0.1:7070/locked", "'"$KEY_ID"'", process.env.KEY).versions().then((versions) => {
      const nights = {};
      for (const { key, size, latest, deleteMarker } of versions) {
        const night = (nights[key.split("/").slice(0, 2).join("/")] ??= { snapshots: 0, bytes: 0 });
        night.bytes += size;
        if (latest && !deleteMarker && key.includes("/snapshots/")) night.snapshots += 1;
      }
      for (const [folder, { snapshots, bytes }] of Object.entries(nights)) console.log(folder, snapshots, bytes);
    });' | sort -t/ -k2
}
complete() { nights | grep -c ' 3 [0-9]*$' || true; }
broken_off() { nights | grep -c ' [0-2] [0-9]*$' || true; }
newest() { nights | grep ' 3 [0-9]*$' | tail -1 | cut -d' ' -f1; }
in_bucket() { nights | grep -q "^$1 "; }
health() { curl -s -o /dev/null -w '%{http_code}' "$1/api/health/backup"; }
healthy() { got=$(health "$base"); [ "$got" = "$1" ] || fail "$2: /api/health/backup answers $got, not $1"; }
nothing_runs() {
  left=$(docker exec backup-one sh -c 'pgrep -l -x restic; pgrep -l -x pg_dump' || true)
  [ -z "$left" ] || fail "$1: still running: $left"
}
sql() { docker exec backup-one psql -h 127.0.0.1 -U sarati -Atqc "$1"; }
storage_mode() { docker exec backup-doubles sh -c 'printf %s "$1" > /tmp/storage' sh "$1"; }
refuse_mail() { docker exec backup-doubles sh -c 'printf %s "$1" > /tmp/refuse-mail' sh "$1"; }

# start_one [docker's options]: Sarati on the volume of the check, with a gigabyte of memory
start_one() {
  docker rm -f backup-one >/dev/null 2>&1 || true
  docker run -d --name backup-one --network container:backup-net --memory 1g --memory-swap 1g \
    -v sarati-check-backup:/data -e "SARATI_URL=$base" "$@" "$image" >/dev/null
  logged=0
  i=0
  until curl -fsS "$base/api/ready" >/dev/null 2>&1; do
    i=$((i + 1))
    [ "$i" -le 120 ] || fail 'the install that makes backups does not come up'
    sleep 2
  done
}
start_with_backups() {
  start_one -e SARATI_BACKUP_TO=http://127.0.0.1:7071/locked -e "SARATI_BACKUP_KEY_ID=$KEY_ID" \
    -e "SARATI_BACKUP_KEY=$KEY" -e "SARATI_BACKUP_PASSPHRASE=$PASSPHRASE" -e "SARATI_BACKUP_EMAIL=$OWNER" "$@"
}
with_mail='-e SMTP_HOST=127.0.0.1 -e SMTP_PORT=2525 -e EMAIL_FROM=sarati@check.test'

# ---------------------------------------------------------------- the stage

docker run -d --name backup-net -p 127.0.0.1:7070:7070 -p 127.0.0.1:8096:8080 --entrypoint sleep "$image" 1000000000 >/dev/null
take_the_clock
# At noon, so that three hours of tries fit into one night.
move_clock 'tomorrow 12:00'
start_storage --network container:backup-net
docker run -d --name backup-doubles --network container:backup-net \
  -v "$(cd "$(dirname "$0")" && pwd)/backup-doubles.mjs:/doubles.mjs:ro" --entrypoint node "$image" /doubles.mjs >/dev/null

# ---------------------------------------------------------------- an install without backups

[ "$(health "http://127.0.0.1:$(docker port "$without" 8080 | head -1 | sed 's/.*://')")" = 404 ] \
  || fail 'an install without backups does not say 404'
docker exec "$without" sh -c '! grep -q "program:backup" /etc/supervisord.conf && [ ! -e /data/backup ]' \
  || fail 'an install without backups still has something of them'
echo 'ok: without the settings nothing of the backup is there'

# ---------------------------------------------------------------- no account, no backup

start_with_backups
wait_for_rest
[ -z "$(nights)" ] || fail 'an install without accounts made a backup'
healthy 503 'before the first backup'
echo 'ok: an install without accounts makes no backup'

token=$(curl -fsS -X POST "$base/api/auth/local/register" -H 'content-type: application/json' \
  -d "{\"email\":\"$OWNER\",\"password\":\"a-long-enough-passphrase\",\"name\":\"Owner\"}" | jq -r .token)
curl -fsS -o /dev/null -X POST "$base/api/connections" -H "Authorization: Bearer $token" -H 'content-type: application/json' \
  -d '{"provider":"slack","credential":{"value":"xoxb-check"},"display_name":"Slack"}'
curl -fsS -o /dev/null -X POST "$base/api/deploy" -H "Authorization: Bearer $token" -H 'content-type: application/json' \
  -d '{"workflow_json":{"name":"Kept","nodes":[{"id":"chat","name":"Chat","node_type":"orchestr:chat","parameters":{}}],"edges":[]}}'

# ---------------------------------------------------------------- the first night

# shellcheck disable=SC2086
start_with_backups $with_mail
mark
logged=0
# Every command line there is while the first night is made.
docker exec backup-one sh -c 'while [ ! -e /tmp/enough ]; do for f in /proc/[0-9]*/cmdline; do tr "\0" " " < "$f"; echo; done; done 2>/dev/null' \
  > /tmp/cmdlines.txt &
watching=$!
wait_for_rest
docker exec backup-one touch /tmp/enough
wait "$watching" || true

[ "$(complete)" = 1 ] || fail 'the first night is not complete'
healthy 200 'after the first night'
counted=$(sql "SELECT 'accounts: ' || (SELECT count(*) FROM users) || ', workflows: ' || (SELECT count(*) FROM workflows) || ', versions: ' || (SELECT count(*) FROM workflow_versions)")
said "was tried out\. .*\($counted\)" 'the first night'
told 'Your first Sarati backup is done' 'the first night'
told 'sarati-check-backup --ask' 'the first night'
echo "ok: the first night is complete, was restored on trial ($counted), and an email says so"

# ---------------------------------------------------------------- nobody else sees the settings

grep -q 'restic --quiet' /tmp/cmdlines.txt && grep -q pg_dump /tmp/cmdlines.txt \
  || fail 'the command lines were not watched while the backup ran'
logs > /tmp/one.log
for value in "$KEY" "$KEY_ID" "$PASSPHRASE" "$OWNER" 127.0.0.1:7071; do
  ! grep -qF "$value" /tmp/cmdlines.txt || fail 'a value of the settings is on a command line'
done
for value in "$KEY" "$KEY_ID" "$PASSPHRASE" 127.0.0.1:7071; do
  ! grep -qF "$value" /tmp/one.log || fail 'a value of the settings is in the log'
done
# What a user can read of the environments, the settings and the state; docker exec itself brings the settings along, so they are blanked.
readable_by() {
  docker exec -u "$1" -e SARATI_BACKUP_TO= -e SARATI_BACKUP_KEY_ID= -e SARATI_BACKUP_KEY= -e SARATI_BACKUP_PASSPHRASE= -e SARATI_BACKUP_EMAIL= \
    backup-one sh -c 'cat /proc/[0-9]*/environ /run/sarati-backup/settings /data/backup/state.json 2>/dev/null' | tr '\0' '\n' || true
}
readable_by backup | grep -qF "$PASSPHRASE" || fail 'the look at what a user can read finds nothing even as the backup itself'
for user in node postgres; do
  seen=$(readable_by "$user")
  echo "$seen" | grep -q '^PATH=' || fail "nothing at all was read as $user"
  for value in "$KEY" "$KEY_ID" "$PASSPHRASE" 127.0.0.1:7071; do
    ! echo "$seen" | grep -qF "$value" || fail "a value of the settings can be read as $user"
  done
done
echo 'ok: the settings are in no log and on no command line, and neither node nor postgres can read them'

# ---------------------------------------------------------------- sarati-check-backup

docker exec backup-one sarati-check-backup | tee /tmp/checked.txt | grep -qF "The backup opens. Restored into a database of its own, it holds everything that was counted when it was made ($counted)" \
  || fail "sarati-check-backup: $(cat /tmp/checked.txt)"
echo "$PASSPHRASE" | docker exec -i backup-one sarati-check-backup --ask | grep -q 'The backup opens with your passphrase' \
  || fail 'sarati-check-backup --ask does not open the backup with the right passphrase'
if echo 'not the passphrase at all' | docker exec -i backup-one sarati-check-backup --ask > /tmp/checked.txt 2>&1; then
  fail 'sarati-check-backup --ask opens the backup with a wrong passphrase'
fi
grep -q 'This passphrase does not open the backup' /tmp/checked.txt || fail "a wrong passphrase: $(cat /tmp/checked.txt)"
[ -z "$(docker exec backup-one sh -c 'ls -d /tmp/sarati-trial-* 2>/dev/null')" ] || fail 'a trial restore left its database behind'
echo 'ok: sarati-check-backup opens it, with the right passphrase only'

# ---------------------------------------------------------------- a row that can't be loaded

# In front of restic: the account's row loses the tab before its address, so loading it fails with the address in Postgres' own words.
docker exec -i backup-one sh -c 'cd /usr/local/bin && mv restic restic.real && cat > restic && chmod +x restic' <<WRAPPER
#!/bin/sh
case " \$* " in
  *' /sarati.dump '*) /usr/local/bin/restic.real "\$@" | node -e '
    const dump = require("node:fs").readFileSync(0);
    dump[dump.indexOf("\\t$OWNER\\t")] = 120;
    process.stdout.write(dump);' ;;
  *) exec /usr/local/bin/restic.real "\$@" ;;
esac
WRAPPER
if docker exec backup-one sarati-check-backup > /tmp/checked.txt 2>&1; then fail 'a copy with a broken row opens'; fi
docker exec backup-one sh -c 'cd /usr/local/bin && mv restic.real restic'
grep -q 'COPY failed for table "users": ERROR:  invalid input syntax for type uuid' /tmp/checked.txt || fail "a broken row: $(cat /tmp/checked.txt)"
if grep -qF "$OWNER" /tmp/checked.txt; then fail "a broken row's words are passed on"; fi
echo "ok: a row that can't be loaded is not quoted: $(tail -1 /tmp/checked.txt)"

# ---------------------------------------------------------------- the guide's way back, by hand

printf 'RESTIC_REPOSITORY=s3:%s/%s\nRESTIC_PASSWORD=%s\nAWS_ACCESS_KEY_ID=%s\nAWS_SECRET_ACCESS_KEY=%s\nAWS_DEFAULT_REGION=us-east-1\n' \
  "$BUCKET" "$(newest)" "$PASSPHRASE" "$KEY_ID" "$KEY" > /tmp/backup.env
fetch() {
  docker run --rm --network container:backup-net --env-file /tmp/backup.env --entrypoint restic "$image" \
    -q --no-cache dump --no-lock --path "/$1" latest "$1" > "/tmp/$1"
}
fetch keys.json
fetch sarati.dump
back=http://127.0.0.1:8098
docker run -d --name backup-restored -p 127.0.0.1:8098:8080 -e "SARATI_URL=$back" \
  -e "SECRET_KEY=$(jq -r .SECRET_KEY /tmp/keys.json)" -e "FERNET_KEY=$(jq -r .FERNET_KEY /tmp/keys.json)" "$image" >/dev/null
until_back() {
  i=0
  until curl -fsS "$back/api/ready" >/dev/null 2>&1; do
    i=$((i + 1))
    [ "$i" -le 120 ] || { docker logs backup-restored 2>&1 | tail -40; fail "the install brought back by hand does not come up $1"; }
    sleep 1
  done
}
until_back 'at first'
docker exec -i backup-restored pg_restore --clean --if-exists -h 127.0.0.1 -U sarati -d sarati < /tmp/sarati.dump \
  || fail "the guide's pg_restore does not go through"
docker restart -t 30 backup-restored >/dev/null
until_back 'after its restart'
token=$(curl -fsS -X POST "$back/api/auth/local/login" -H 'content-type: application/json' \
  -d "{\"email\":\"$OWNER\",\"password\":\"a-long-enough-passphrase\"}" | jq -r .token)
curl -fsS "$back/api/workflows" -H "Authorization: Bearer $token" | grep -q '"Kept"' \
  || fail 'the workflow is not in the install brought back by hand'
opened=$(docker exec -i -w /opt/sarati/service backup-restored node -e '
  const { openDatabase, opensASecret } = require("./dist/backup/database.js");
  const { FERNET_KEY } = JSON.parse(require("node:fs").readFileSync(0));
  openDatabase("postgresql://sarati@127.0.0.1/sarati").then(async (db) => {
    console.log(await opensASecret(db, FERNET_KEY));
    await db.end();
  });' < /tmp/keys.json)
[ "$opened" = true ] || fail "the stored login does not open in the install brought back by hand: $opened"
docker rm -f -v backup-restored >/dev/null
echo "ok: the guide's steps bring everything back by hand: the password signs in, the workflow is there, the stored login opens"

# ---------------------------------------------------------------- eight nights

# Beside a prompt nobody answers, as when the window it is in was closed. In this container alone it ends after one minute, not five.
docker exec -w /opt/sarati/service/dist/scripts backup-one sh -c "sed -i 's/ MINUTES = 5;/ MINUTES = 1;/' ask-passphrase.cli.js && grep -q ' MINUTES = 1;' ask-passphrase.cli.js" \
  || fail 'the limit of the prompt is not where it was'
mkfifo /tmp/nobody
exec 8<> /tmp/nobody
asked=$(cut -d. -f1 /proc/uptime)
{ docker exec -i backup-one sarati-check-backup --ask < /tmp/nobody > /tmp/unanswered.txt 2>&1 || true; cut -d. -f1 /proc/uptime > /tmp/gave-up; } &
unanswered=$!

first=$(newest)
for night in 2 3 4 5 6 7; do
  move_clock '+1 day'
  turn
  [ "$night" != 2 ] || { grep -q 'Passphrase: ' /tmp/unanswered.txt && [ ! -e /tmp/gave-up ]; } || fail 'the first of these nights was not made beside an open prompt'
  [ "$(complete)" = "$night" ] || { nights; fail "there are $(complete) nights after night $night"; }
done
silent 'was tried out' 'a trial restore before a week was over'
in_bucket "$first" || fail 'the first night went too early'
move_clock '+1 day'
turn
[ "$(complete)" = 7 ] || { nights; fail "$(complete) nights are kept, not 7"; }
if in_bucket "$first"; then nights; fail 'something of the first night is left'; fi
said "$first is no longer kept and was deleted" 'the eighth night'
said 'was tried out' 'the eighth night'
echo 'ok: after eight nights seven are kept, and of the first no version is left'

wait "$unanswered"
exec 8>&-
grep -q 'No passphrase came within 1 minutes, so nothing was checked' /tmp/unanswered.txt || fail "an open prompt: $(cat /tmp/unanswered.txt)"
lasted=$(($(cat /tmp/gave-up) - asked))
if [ "$lasted" -lt 58 ] || [ "$lasted" -gt 80 ]; then fail "an open prompt ended after $lasted s"; fi
echo "ok: nights were made beside an open prompt, which ended by itself after $lasted s"

# ---------------------------------------------------------------- a check that fails, and emails

docker exec -i backup-one sh -c 'cd /usr/local/bin && mv restic restic.real && cat > restic && chmod +x restic' <<'WRAPPER'
#!/bin/sh
case " $* " in *' check '*) echo 'Fatal: repository contains errors' >&2; exit 1 ;; esac
exec /usr/local/bin/restic.real "$@"
WRAPPER
refuse_mail yes
move_clock '+1 day'
turn
said 'try 1 .* restic could not check: Fatal: repository contains errors' 'a check that fails'
move_clock '+1 hour'
docker exec -i backup-one sh -c 'cd "$(dirname "$(command -v pg_dump)")" && mv pg_dump pg_dump.real && cat > pg_dump && chmod +x pg_dump' <<'WRAPPER'
#!/bin/sh
echo 'pg_dump: error: made up' >&2
exit 1
WRAPPER
turn
docker exec backup-one sh -c 'cd "$(dirname "$(command -v pg_dump)")" && mv pg_dump.real pg_dump'
said 'try 2 .* failed: restic could not save sarati.dump: pg_dump: error: made up' 'a dump that fails'
untold . 'an email went out after two tries'
silent 'was not emailed' 'an email was due after two tries'
move_clock '+1 hour'
turn
said 'try 3 ' 'the third try'
said '"Your Sarati backups are failing" was not emailed' 'a mail server that refuses'
[ "$(complete) $(broken_off)" = '7 3' ] || { nights; fail 'a night whose check failed counts, or pushed another one out'; }
refuse_mail ''
move_clock '+1 hour'
turn
silent 'try [0-9]' 'there was a fourth try'
told 'Your Sarati backups are failing' 'once the mail server takes it'
told 'repository contains errors' 'the failure'
healthy 200 'before 36 hours are over'
move_clock '+1 day'
turn
untold 'Your Sarati backups are failing' 'the failure was emailed again within a week'
healthy 503 'more than 36 hours after the last good night'
move_clock '+7 days'
turn
told 'Your Sarati backups are failing' 'a week later'
[ "$(broken_off)" -le 2 ] || { nights; fail 'broken-off nights stay once their lock is over'; }
docker exec backup-one sh -c 'cd /usr/local/bin && mv restic.real restic'
move_clock '+1 hour'
turn
told 'Your Sarati backups work again' 'the first good night after the failure'
healthy 200 'after the first good night'
echo 'ok: a failing check makes no night, three tries are all, and the emails go out, come again and end'

# ---------------------------------------------------------------- an upload cut off in the middle, with 300 MB of data

sql "CREATE TABLE ballast AS SELECT md5(random()::text) || md5(random()::text) AS stuff FROM generate_series(1, 3100000)"
move_clock '+1 day'
storage_mode 'refuse 3'
turn
said 'try 1 .* failed: restic could not save sarati.dump' 'a storage that refuses in the middle'
nothing_runs 'after a storage that refuses in the middle'
wait_until_held() {
  i=0
  until [ "$(docker logs backup-doubles 2>&1 | grep -c holding)" -gt "$1" ]; do
    i=$((i + 1))
    [ "$i" -le 120 ] || fail 'the upload was never held'
    sleep 1
  done
}
held=$(docker logs backup-doubles 2>&1 | grep -c holding || true)
storage_mode 'hold 3'
move_clock '+1 hour'
begin_turn
wait_until_held "$held"
docker exec backup-one pkill -KILL -x restic
wait_for_rest "$was"
said 'try 2 ' 'restic killed in the middle'
nothing_runs 'after restic was killed'
storage_mode 'hold 4'
held=$(docker logs backup-doubles 2>&1 | grep -c holding)
move_clock '+1 hour'
begin_turn
wait_until_held "$held"
docker kill backup-one >/dev/null
storage_mode ''
docker start backup-one >/dev/null
wait_for_rest
silent 'try [0-9]' 'there was a fourth try after the container was killed'
told 'The last one said: nothing, it was cut off' 'the container killed in its third try'
before=$(complete)
# Kills the service and nothing else, and counts the seconds until it answers again.
crash_service() {
  began=$(cut -d. -f1 /proc/uptime)
  crashed=$(docker exec -u node backup-one sh -c 'for p in $(pgrep -f "^node dist/main.js"); do
    [ "$(readlink "/proc/$p/cwd")" != /opt/sarati/service ] || { echo "$p"; kill -9 "$p"; }; done')
  [ -n "$crashed" ] || fail 'the service was not found, so it did not restart'
  until curl -fsS "$base/api/ready" >/dev/null 2>&1; do
    back=$(($(cut -d. -f1 /proc/uptime) - began))
    [ "$back" -le 120 ] || fail 'the service does not come back after a crash'
    sleep 1
  done
  back=$(($(cut -d. -f1 /proc/uptime) - began))
}
crash_service
alone=$back
storage_mode 'hold 3'
held=$(docker logs backup-doubles 2>&1 | grep -c holding)
move_clock '+1 day'
begin_turn
wait_until_held "$held"
locks=$(sql "SELECT count(*) FROM pg_locks JOIN pg_stat_activity USING (pid) WHERE application_name = 'sarati-backup' AND relation = 'users'::regclass")
[ "$locks" -ge 1 ] || fail 'the dump holds no lock while its upload is held, so a restart proves nothing'
crash_service
if [ "$back" -gt "$((alone + 10))" ]; then
  docker logs -t backup-one 2>&1 | tail -n "+$((logged + 1))" | grep -v ' applied ' | cut -c1-260 | head -150
  fail "beside a backup the service comes back after $back s, without one after $alone s"
fi
wait_for_rest "$was"
[ "$i" -le 30 ] || fail "the try a start ended took $i s more"
said 'A backup was under way and was ended' 'a start beside a backup'
said 'try 1 .* failed: the database connection was ended: Sarati started' 'a backup ended by a start'
nothing_runs 'after a start beside a backup'
echo "ok: a crashed service is back after $back s beside a backup whose upload is held ($alone s without one), and that try ends within $i s more"
held=$(docker logs backup-doubles 2>&1 | grep -c holding)
move_clock '+1 hour'
begin_turn
wait_until_held "$held"
docker exec backup-one pkill -KILL -f backup.cli.js
wait_for_rest "$was"
nothing_runs "after the backup's own program was killed"
echo "ok: what the backup's own program had running ends with it, even when it is killed"
storage_mode ''
move_clock '+1 hour'
turn
said 'is complete' 'the try after a start and a killed container'
large=$(newest)
echo "ok: an upload cut off in the middle leaves nothing running, and the next night is complete ($before nights before it)"

docker exec backup-one sarati-check-backup | grep -q 'The backup opens' || fail 'the large night does not open'
killed=$(docker exec backup-one sh -c 'grep "^oom_kill " /sys/fs/cgroup/memory.events | cut -d" " -f2')
[ "$killed" = 0 ] || fail "$killed programs were killed for want of memory"
echo "ok: with 1 GB of memory, $(sql "SELECT pg_size_pretty(pg_database_size('sarati'))") of database are saved and restored on trial"

# ---------------------------------------------------------------- one byte changed

flip() {
  docker run --rm --volumes-from backup-storage --user 0 --entrypoint node "$image" -e '
    const fs = require("node:fs");
    const files = fs.readdirSync(process.argv[1], { recursive: true, withFileTypes: true }).filter((f) => f.isFile());
    const paths = files.map((f) => f.parentPath + "/" + f.name).sort((a, b) => fs.statSync(b).size - fs.statSync(a).size);
    const file = fs.openSync(paths[0], "r+");
    const byte = Buffer.alloc(1);
    fs.readSync(file, byte, 0, 1, 1000);
    byte[0] ^= 1;
    fs.writeSync(file, byte, 0, 1, 1000);' "/data/locked/$large/data"
}
flip
if docker exec backup-one sarati-check-backup > /tmp/checked.txt 2>&1; then fail 'a night with one byte changed opens'; fi
echo "ok: a night with one byte changed does not open: $(tail -1 /tmp/checked.txt)"
flip

# ---------------------------------------------------------------- small nights

sql 'DROP TABLE ballast'
move_clock '+1 day'
turn
until_day=$(date -u -d "$(echo "${large#*/}" | sed 's/^\(....\)\(..\)\(..\)T\(..\)\(..\).*/\1-\2-\3 \4:\5 UTC/') 30 days" '+%-d %B')
told "unusually small.*kept until [A-Z][a-z]+ $until_day" 'the first small night'
for night in 2 3 4 5 6 7; do
  move_clock '+1 day'
  turn
done
in_bucket "$large" || fail 'small nights pushed the large one out within 30 days'
move_clock '+31 days'
turn
if in_bucket "$large"; then nights; fail 'the large night stays after 30 days of small ones'; fi
[ "$(complete)" = 7 ] || { nights; fail 'not seven nights are kept once small ones count as normal'; }
echo "ok: small nights push nothing out until $until_day, and then count as normal"

# ---------------------------------------------------------------- another install's nights

before=$(complete)
docker exec -u backup backup-one node -e '
  const fs = require("node:fs");
  const file = "/data/backup/state.json";
  const state = JSON.parse(fs.readFileSync(file));
  Object.assign(state, { install: crypto.randomUUID(), lastGood: null, tries: null });
  fs.writeFileSync(file, JSON.stringify(state));'
turn
[ "$(complete)" = "$((before + 1))" ] || { nights; fail 'a changed state file deleted another night'; }
told 'also holds copies made by another Sarati' "another install's nights"
echo "ok: a changed state file deletes nothing, and another install's nights stay"

# ---------------------------------------------------------------- the maximum, and settings that go missing

# shellcheck disable=SC2086
start_with_backups $with_mail -e SARATI_BACKUP_MAX_GB=0.0001
wait_for_rest
before=$(nights | wc -l)
move_clock '+1 day'
turn
said 'over the maximum of .* SARATI_BACKUP_MAX_GB would have to be at least 1' 'a maximum too low'
[ "$(nights | wc -l)" -le "$before" ] || fail 'something was uploaded over the maximum'

# shellcheck disable=SC2086
start_with_backups $with_mail -e SARATI_BACKUP_KEY= -e SARATI_BACKUP_EMAIL=
wait_for_rest
told 'Your Sarati backups have stopped' 'settings that went missing'
told 'SARATI_BACKUP_KEY is missing' 'settings that went missing'
told "To: $OWNER.*SARATI_BACKUP_EMAIL is missing" 'an address that went missing'
echo 'ok: over the maximum nothing is uploaded, and settings that go missing are told to the last known address'

docker exec backup-one rm -r /data/backup
# shellcheck disable=SC2086
start_one $with_mail
healthy 404 'once Sarati forgot its backups'
docker exec backup-one sh -c '! grep -q "program:backup" /etc/supervisord.conf && [ ! -e /data/backup ]' \
  || fail 'something of the backups is left once they are turned off'
echo 'ok: turned off as the guide says, nothing of the backups is left'
