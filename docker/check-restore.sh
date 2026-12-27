#!/bin/sh
# check-restore.sh <image>: a one-container install comes back from its nightly copy with SARATI_RESTORE, goes on from now, and every reason not to restore leaves the volume as it was.
# It moves this machine's clock: throwaway machines only.
set -eu
. "$(dirname "$0")/backup-storage.sh"
image=$1
base=http://127.0.0.1:8097
OWNER=owner@check.test
PASSWORD=a-long-enough-passphrase

cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    for name in restore-old restore-first restore-new restore-refused; do docker logs "$name" 2>&1 | grep -v '^{' | tail -40; done
    docker logs backup-storage 2>&1 | tail -5
  fi
  give_back_the_clock
}
trap cleanup EXIT

json='content-type: application/json'
sql() { docker exec "$1" psql -h 127.0.0.1 -U sarati -Atqc "$2"; }
# sarati <docker's options>: an install with the settings of the backups, in the network the storage is in
sarati() {
  docker run --network container:restore-net --memory 1g --memory-swap 1g -e "SARATI_URL=$base" \
    -e "SARATI_BACKUP_TO=$BUCKET" -e "SARATI_BACKUP_KEY_ID=$KEY_ID" -e "SARATI_BACKUP_KEY=$KEY" \
    -e "SARATI_BACKUP_PASSPHRASE=$PASSPHRASE" -e "SARATI_BACKUP_EMAIL=$OWNER" "$@"
}
until_up() {
  i=0
  until curl -fsS "$base/api/ready" >/dev/null 2>&1; do
    i=$((i + 1))
    [ "$i" -le 120 ] || fail "$1 does not come up"
    sleep 1
  done
}
# language <container>: how its database sorts and tells capitals from small letters, and what else was chosen when it was made
language() {
  sql "$1" "SELECT datcollate, datctype, pg_encoding_to_char(encoding), lower('É') FROM pg_database WHERE datname = 'sarati'"
  sql "$1" "SELECT name, setting FROM pg_settings WHERE source = 'configuration file' ORDER BY name"
}
on_volume() { docker run --rm -v "$1:/data" --entrypoint ls "$image" -A "/data/${2:-}" | tr '\n' ' '; }

# refused <volume> <what the log must say> <docker's options>: a start that ends by itself and changes nothing
refused() {
  volume=$1 why=$2
  shift 2
  before=$(on_volume "$volume")
  docker rm -f restore-refused >/dev/null 2>&1 || true
  if sarati -d --name restore-refused -v "$volume:/data" "$@" "$image" >/dev/null && ended=$(timeout 90 docker wait restore-refused); then :; else fail "it goes on instead of refusing: $why"; fi
  [ "$ended" != 0 ] || fail "a refusal ends well: $why"
  docker logs restore-refused 2>&1 | grep -Eq "^sarati restore: .*$why" || fail "a refusal does not say '$why'"
  after=$(on_volume "$volume")
  [ "$after" = "$before" ] || fail "a refusal ('$why') leaves something on the volume: $after"
}

# ---------------------------------------------------------------- the old install, and its night

docker rm -f backup-storage >/dev/null 2>&1 || true
docker run -d --name restore-net -p 127.0.0.1:7070:7070 -p 127.0.0.1:8097:8080 --entrypoint sleep "$image" 1000000000 >/dev/null
start_storage --network container:restore-net
sarati -d --name restore-old -v restore-old:/data "$image" >/dev/null
until_up 'the old install'
i=0
until docker exec restore-old pgrep -f '^sleep [0-9][0-9][0-9]' >/dev/null; do
  i=$((i + 1))
  [ "$i" -le 60 ] || fail 'the old install does not finish its first turn, in which there is no account'
  sleep 1
done
api() { # api <method> <path> [body]
  method=$1 path=$2
  shift 2
  curl -fsS -X "$method" "$base/api/$path" -H "Authorization: Bearer $token" -H "$json" ${1:+-d "$1"}
}
token=$(curl -fsS -X POST "$base/api/auth/local/register" -H "$json" -d "{\"email\":\"$OWNER\",\"password\":\"$PASSWORD\",\"name\":\"Owner\"}" | jq -r .token)
api POST connections '{"provider":"slack","credential":{"value":"xoxb-check"},"display_name":"Slack"}' >/dev/null
hourly() {
  api POST deploy "{\"workflow_json\":{\"name\":\"$1\",\"nodes\":[{\"id\":\"on\",\"name\":\"On\",\"node_type\":\"orchestr:schedule\",\"parameters\":{\"interval_minutes\":60}}],\"edges\":[]}}" | jq -r .workflow_id
}
on=$(hourly 'Every hour')
off=$(hourly 'Switched off')
api PUT "workflows/$off/switch" '{"on":false}' >/dev/null
api_key=$(api POST api-keys '{"name":"script","scopes":["workflow:read"]}' | jq -r .key)
key_answers() { curl -s -o /dev/null -w '%{http_code}' "$base/api/workflows" -H "Authorization: Bearer $api_key"; }
[ "$(key_answers)" = 200 ] || fail "the API key answers $(key_answers) on the old install"
triggers() { sql "$1" "SELECT count(*) FILTER (WHERE materialized IS NOT NULL) || ' of ' || count(*) FROM runtime_trigger_activations WHERE workflow_id = '$2'"; }
until_triggers() {
  i=0
  until [ "$(triggers "$1" "$on") $(triggers "$1" "$off")" = '1 of 1 0 of 0' ]; do
    i=$((i + 1))
    [ "$i" -le 60 ] || fail "$1: of the workflow that is on $(triggers "$1" "$on") triggers are set up, of the one that is off $(triggers "$1" "$off")"
    sleep 1
  done
}
until_triggers restore-old
sql restore-old "INSERT INTO runtime_runs (id, run_id, user_id, plan_id, status, workflow_id) SELECT 'asks', 'asks', id, 'p', 'waiting', '$on' FROM users;
  INSERT INTO runtime_run_steps (id, run_id, step_key, node_id, kind, status, waiting_topic, waiting_since) VALUES (gen_random_uuid(), 'asks', 'ask', 'ask', 'waitForEvent', 'running', 'approve', now())"
docker exec restore-old pkill -x sleep
i=0
until docker exec restore-old grep -q '"last_good":"' /data/backup/status.json 2>/dev/null; do
  i=$((i + 1))
  [ "$i" -le 120 ] || fail 'the old install makes no copy'
  sleep 1
done
install=$(docker exec restore-old node -p 'JSON.parse(require("node:fs").readFileSync("/data/backup/state.json")).install')
night=$(docker exec restore-old node -p 'JSON.parse(require("node:fs").readFileSync("/data/backup/state.json")).lastGood.folder')
[ "${night%/*}" = "$install" ] || fail "the night $night is not in the install's own folder"
language restore-old > /tmp/language
docker stop -t 30 restore-old >/dev/null
# Three times the schedule would have run.
take_the_clock
move_clock '+3 hours 10 minutes'

# ---------------------------------------------------------------- every reason not to

docker volume create restore-empty >/dev/null
yes='-e SARATI_ORIGINAL_IS_GONE=yes'
latest="-e SARATI_RESTORE=latest $yes"
# shellcheck disable=SC2086
{
  refused restore-empty 'SARATI_ORIGINAL_IS_GONE is not "yes"\. Stop the other Sarati first, for good' -e SARATI_RESTORE=latest
  refused restore-empty 'so remove DATABASE_URL\.' $latest -e DATABASE_URL=postgresql://sarati@127.0.0.1/sarati
  refused restore-empty 'so remove DBOS_SYSTEM_DATABASE_URL\.' $latest -e DBOS_SYSTEM_DATABASE_URL=postgresql://sarati@127.0.0.1/dbos
  refused restore-old 'the volume already holds a Sarati \(/data/postgres\)\. Attach a new, empty volume' $latest
  refused restore-empty 'names no complete copy\. There are:' $yes -e SARATI_RESTORE=20200101T030000Z
  docker logs restore-refused 2>&1 | grep -q "^  $night  .* UTC, [0-9.]* [MG]B" || fail 'the copies there are are not listed'
  refused restore-empty "SARATI_BACKUP_PASSPHRASE does not open $night" $latest -e 'SARATI_BACKUP_PASSPHRASE=not the passphrase at all'
  refused restore-empty 'FERNET_KEY is set to another key' $latest -e "FERNET_KEY=$(openssl rand -base64 32 | tr '+/' '-_')"
  docker stop backup-storage >/dev/null
  refused restore-empty 'the storage could not be reached' $latest
  docker start backup-storage >/dev/null
}
until_storage
[ -z "$(on_volume restore-empty)" ] || fail "refusals leave something behind: $(on_volume restore-empty)"
echo 'ok: eight reasons not to restore each end the start with one line, and the volume stays as it was'

# A copy damaged in the bucket: found out while it is loaded, so the count of its downloads is left, and nothing else.
flip "$night"
docker volume create restore-damaged >/dev/null
# shellcheck disable=SC2086
sarati -d --name restore-damaged -v restore-damaged:/data $latest "$image" >/dev/null
ended=$(timeout 120 docker wait restore-damaged) || fail 'it goes on with a damaged copy'
[ "$ended" != 0 ] || fail 'a damaged copy ends well'
docker logs restore-damaged 2>&1 | grep -q "^sarati restore: $night could not be brought back: restic could not read sarati\.dump" \
  || { docker logs restore-damaged 2>&1 | grep '^sarati restore'; fail 'a damaged copy is not named as the reason'; }
[ "$(on_volume restore-damaged) $(on_volume restore-damaged .restore)" = '.restore  downloads.json ' ] \
  || fail "a damaged copy leaves $(on_volume restore-damaged)with $(on_volume restore-damaged .restore)"
flip "$night"
echo 'ok: a copy with one byte changed is not brought back, and the log says that it could not be read'

# A migration that fails on the copy.
echo 'SELECT 1 / 0;' > /tmp/999_broken.sql
chmod 644 /tmp/999_broken.sql
docker volume create restore-broken >/dev/null
# shellcheck disable=SC2086
sarati -d --name restore-broken -v restore-broken:/data -v /tmp/999_broken.sql:/opt/sarati/service/db/migrations/999_broken.sql:ro $latest "$image" >/dev/null
for try in 1 2 3 4; do
  [ "$try" = 1 ] || docker start restore-broken >/dev/null
  ended=$(timeout 120 docker wait restore-broken) || fail 'it goes on after a migration that failed'
  [ "$ended" != 0 ] || fail 'a migration that failed ends well'
done
docker logs restore-broken > /tmp/broken.log 2>&1
[ "$(grep -c "$night could not be brought back: migration failed: division by zero\." /tmp/broken.log)" = 3 ] || { cat /tmp/broken.log; fail 'not three tries that name the migration'; }
grep -q 'was downloaded 3 times and could not be brought back' /tmp/broken.log || { cat /tmp/broken.log; fail 'the fourth start downloads again'; }
[ "$(on_volume restore-broken) $(on_volume restore-broken .restore)" = '.restore  downloads.json ' ] \
  || fail "a restore that failed leaves $(on_volume restore-broken)with $(on_volume restore-broken .restore)"
echo 'ok: a migration that fails ends the restore, after three downloads no more follow, and only their count is left'

# ---------------------------------------------------------------- two starts at once on one volume

echo 'SELECT pg_sleep(10);' > /tmp/999_slow.sql
chmod 644 /tmp/999_slow.sql
# shellcheck disable=SC2086
sarati -d --name restore-first -v restore-twice:/data -v /tmp/999_slow.sql:/opt/sarati/service/db/migrations/999_slow.sql:ro $latest "$image" >/dev/null
i=0
until docker exec restore-first test -f /data/.restore/new/db/postmaster.pid 2>/dev/null; do
  i=$((i + 1))
  [ "$i" -le 300 ] || fail 'the first of two starts does not begin'
  sleep 0.1
done
# shellcheck disable=SC2086
for asked in "$latest" ''; do
  docker rm -f restore-second >/dev/null 2>&1 || true
  sarati -d --name restore-second -v restore-twice:/data $asked "$image" >/dev/null
  ended=$(timeout 30 docker wait restore-second) || fail 'a second start goes on beside the first'
  [ "$ended" != 0 ] || fail 'a second start ends well beside the first'
  docker logs restore-second 2>&1 | grep -q '^sarati restore: another start is bringing a copy back on this volume right now' \
    || { docker logs restore-second 2>&1 | tail -5; fail 'a second start does not say why it ends'; }
done
if docker logs restore-first 2>&1 | grep -q 'the copy is in place'; then fail 'the first start was done before the second one came, so this proves nothing'; fi
until_up 'the first of two starts'
whole() { sql restore-first 'SELECT (SELECT count(*) FROM workflows), (SELECT count(*) FROM auth_sessions WHERE revoked_at IS NULL)'; }
[ "$(whole)" = '2|0' ] || fail "the first of two starts brought back $(whole)"
echo 'ok: a second start on the same volume ends by itself, asked to restore or not, and the first brings back everything'

# Its database deleted by hand, then its keys too, but not the note that they were brought back.
docker stop -t 30 restore-first >/dev/null
docker run --rm -v restore-twice:/data --entrypoint sh "$image" -c 'cd /data && rm -rf postgres && test -f secrets.env && test -f restored.json'
docker start restore-first >/dev/null
ended=$(timeout 90 docker wait restore-first) || fail 'a volume with keys and the note of a restore, but no database, comes up'
[ "$ended" != 0 ] || fail 'a volume with keys, but no database, ends well'
docker logs restore-first 2>&1 | grep -q '^sarati restore: the volume already holds a Sarati (/data/secrets\.env)' || fail 'keys without their database are not named'
docker run --rm -v restore-twice:/data --entrypoint sh "$image" -c 'cd /data && test ! -e postgres && rm secrets.env && test -f restored.json'
docker start restore-first >/dev/null
until_up 'a volume with nothing but the note of a restore'
[ "$(whole)" = '2|0' ] || fail "a volume with nothing but the note of a restore comes up with $(whole)"
echo 'ok: a note left behind without its database is not believed, and the copy is brought back again'
docker rm -f -v restore-first restore-second >/dev/null

# ---------------------------------------------------------------- the restore, killed once in the middle

# shellcheck disable=SC2086
sarati -d --name restore-new -v restore-new:/data $latest "$image" >/dev/null
i=0
until docker logs restore-new 2>&1 | grep -q 'bringing back the copy'; do
  i=$((i + 1))
  [ "$i" -le 300 ] || fail 'the restore does not begin'
  sleep 0.1
done
docker kill restore-new >/dev/null
[ "$(on_volume restore-new)" = '.restore ' ] || fail "a restore killed in the middle leaves $(on_volume restore-new)"
docker start restore-new >/dev/null
until_up 'the restored install'
docker logs restore-new > /tmp/new.log 2>&1
for line in 'Stop the other Sarati first, for good' '[1-9][0-9]* sessions? ended, 1 API key revoked, 0 assistants disconnected' \
  '1 trigger will be set up again from now' '1 run that was going when the copy was made ended' \
  "  run asks of workflow $on, waiting since" 'the copy is in place\. Remove SARATI_RESTORE and SARATI_ORIGINAL_IS_GONE'; do
  grep -Eq "^sarati restore: .*$line" /tmp/new.log || { grep '^sarati' /tmp/new.log; fail "the restore's log does not say '$line'"; }
done

[ "$(sql restore-new 'SELECT count(*) FROM auth_sessions WHERE revoked_at IS NULL')" = 0 ] || fail 'somebody is still signed in'
[ "$(key_answers)" = 401 ] || fail "an API key from before answers $(key_answers), not 401"
until_triggers restore-new
token=$(curl -fsS -X POST "$base/api/auth/local/login" -H "$json" -d "{\"email\":\"$OWNER\",\"password\":\"$PASSWORD\"}" | jq -r .token)
api GET workflows | grep -q '"Every hour"' || fail 'the workflow is not there'
api GET "triggers/activations?workflow_id=$on" | jq -e --arg now "$(date -u +%Y-%m-%dT%H:%M:%S)" '.activations[0].schedule.next_run_at > $now' >/dev/null \
  || fail 'the schedule does not go on from now'
[ "$(sql restore-new "SELECT string_agg(id || ' ' || status || ' ' || (error LIKE 'Sarati was restored from a copy%'), ',') FROM runtime_runs")" = 'asks error true' ] \
  || fail "the runs after the restore: $(sql restore-new 'SELECT id, status, source, error FROM runtime_runs')"
opened=$(docker exec -w /opt/sarati/service restore-new sh -c '. /data/secrets.env && node -e "
  const { openDatabase, opensASecret } = require(\"./dist/backup/database.js\");
  openDatabase(\"postgresql://sarati@127.0.0.1/sarati\").then(async (db) => {
    console.log(await opensASecret(db, process.argv[1]));
    await db.end();
  });" "$FERNET_KEY"')
[ "$opened" = true ] || fail "the stored login does not open: $opened"
[ "$(docker exec restore-new stat -c '%U %a' /data/secrets.env /data/postgres /data/restored.json /data/backup/state.json | tr '\n' ' ')" = 'node 600 postgres 700 root 644 backup 600 ' ] \
  || fail "whose the files are: $(docker exec restore-new stat -c '%n %U %a' /data/secrets.env /data/postgres /data/restored.json /data/backup/state.json)"
[ "$(docker exec restore-new sh -c 'psql -h 127.0.0.1 -U sarati -Atqc "SHOW fsync; SHOW full_page_writes; SHOW wal_level"' | tr '\n' ' ')" = 'on on replica ' ] \
  || fail 'the database still runs as it did while the copy was loaded'
language restore-new > /tmp/language-restored
diff /tmp/language /tmp/language-restored || fail 'the restored database was made another way than a new one'
echo "ok: the restored database was made like a new one: $(head -1 /tmp/language)"
echo 'ok: killed once in the middle, the restore begins again: the password signs in, the login opens, the key and the sessions are ended, and only the workflow that is on runs, from now'

# The old one's volume, whose settings and keys are the same.
standing=$(docker run --rm -v restore-old:/data --entrypoint sh "$image" -c 'pg="su-exec postgres pg_ctl -D /data/postgres -w"
  $pg -o "-c listen_addresses= -c unix_socket_directories=/tmp" start >/dev/null
  psql -h /tmp -U sarati -Atqc "SELECT (SELECT count(*) > 0 FROM auth_sessions WHERE revoked_at IS NULL), (SELECT count(*) FROM api_keys WHERE revoked_at IS NULL), (SELECT status FROM runtime_runs)"
  $pg stop >/dev/null')
[ "$standing" = 't|1|waiting' ] || fail "the old install was touched: $standing"
echo 'ok: the old install, stopped beside it, is as it was'

# ---------------------------------------------------------------- its own nights go on

i=0
until docker logs restore-new 2>&1 | grep -q "$install/.* is complete"; do
  i=$((i + 1))
  [ "$i" -le 150 ] || fail 'the restored install makes no copy into the folder of the old one'
  sleep 1
done
echo 'ok: its copies go on in the folder of the old ones'

# ---------------------------------------------------------------- the settings left behind, and a move cut off

docker stop backup-storage >/dev/null
docker restart -t 30 restore-new >/dev/null
until_up 'the restored install with the settings left behind and the storage down'
docker logs restore-new 2>&1 | grep -q "^sarati restore: $night is in place already\. Remove SARATI_RESTORE" || fail 'the settings left behind are not named'
[ "$(sql restore-new 'SELECT count(*) > 0 FROM auth_sessions WHERE revoked_at IS NULL')" = t ] || fail 'the second start signs everybody out again'
docker stop -t 30 restore-new >/dev/null
docker run --rm -v restore-new:/data --entrypoint sh "$image" -c 'cd /data && mkdir -p .restore/new && mv postgres .restore/new/db && mv restored.json .restore/ready.json && chown backup:backup .restore .restore/new'
docker start restore-new >/dev/null
until_up 'a restore whose move was cut off'
[ "$(sql restore-new 'SELECT count(*) FROM workflows') $(docker exec restore-new sh -c 'ls -d /data/.restore 2>/dev/null; stat -c %U /data/restored.json')" = '2 root' ] \
  || fail 'a move that was cut off is not finished'
docker start backup-storage >/dev/null
until_storage
echo 'ok: settings left behind stop no later start, even with the storage down, and a move that was cut off is finished'

# ---------------------------------------------------------------- an old night under a newer name

planted=$install/20991231T030000Z
# Not what restic has deleted again, its locks: the storage keeps those, but answers 404.
files=$(docker run --rm --network container:restore-net -e BUCKET -e KEY_ID -e KEY -w /opt/sarati/service --entrypoint node "$image" -e '
  const { BackupStorage } = require("./dist/backup/backup-storage.js");
  const { BUCKET, KEY_ID, KEY } = process.env;
  const night = process.argv[1] + "/";
  new BackupStorage(BUCKET, KEY_ID, KEY).versions(night).then((versions) => {
    for (const { key, latest, deleteMarker } of versions) if (latest && !deleteMarker) console.log(key.slice(night.length));
  });' "$night")
for file in $files; do
  s3 GET "/$night/$file" -o /tmp/moved
  s3 PUT "/$planted/$file" -H "Content-MD5: $(openssl md5 -binary /tmp/moved | base64)" --data-binary @/tmp/moved
done
# shellcheck disable=SC2086
for asked in "$latest" "$yes -e SARATI_RESTORE=$planted"; do
  refused restore-empty "$planted is not what it seems: the bucket lists it as $planted, but it was made as $night: somebody with the key of the bucket has renamed it\. Name another copy\. There are:" $asked
  docker logs restore-refused 2>&1 | grep -q "^  $night  " || fail 'the copies there are to choose from are not listed'
done
echo 'ok: an old night put under a newer name is not brought back, as the newest or named by hand'

docker rm -f -v restore-old restore-new restore-refused restore-damaged restore-broken restore-net backup-storage >/dev/null
