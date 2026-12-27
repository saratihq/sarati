#!/bin/sh
# restic uploads into a bucket whose default lock is 6 days, nothing deletes a file before they are over, and a delete by version id works after.
# It moves this machine's clock: throwaway machines only.
set -eu
[ "${SARATI_CHECK_THROWAWAY:-}" = 1 ] || { echo "this check moves the clock of the machine it runs on: set SARATI_CHECK_THROWAWAY=1" >&2; exit 1; }
fail() { echo "::error::$1"; exit 1; }

RESTIC=ghcr.io/restic/restic:0.20.0@sha256:ccb3af1abb107769156f339823d746722eba67bed2d0590a775a566ae7fc2454
STORAGE=ghcr.io/versity/versitygw:v1.12.0@sha256:6c597c8e9f7aa4ea25ebc1c414349949d1b385a08eac84705e1ec2a876bb8158
port=7070
export KEY_ID=check-backup-key
KEY=$(openssl rand -hex 16)
PASSPHRASE=$(openssl rand -hex 16)
export KEY PASSPHRASE BUCKET="http://127.0.0.1:$port/locked"

real_time() { echo $(( booted + $(cut -d. -f1 /proc/uptime) )); }
booted=$(( $(date +%s) - $(cut -d. -f1 /proc/uptime) ))
cleanup() {
  sudo date -s "@$(real_time)" >/dev/null
  sudo timedatectl set-ntp true || true
  docker rm -f backup-lock-storage >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker run -d --name backup-lock-storage --network host -v /data -v /versions \
  -e ROOT_ACCESS_KEY="$KEY_ID" -e ROOT_SECRET_KEY="$KEY" "$STORAGE" \
  --port "127.0.0.1:$port" --health /health posix --versioning-dir /versions /data >/dev/null
i=0
until curl -fsS "http://127.0.0.1:$port/health" >/dev/null 2>&1; do
  i=$((i + 1))
  [ "$i" -le 30 ] || { docker logs backup-lock-storage; fail 'the test storage does not start'; }
  sleep 1
done

# s3 <method> <what follows the bucket> [curl's options]
s3() {
  method=$1 path=$2
  shift 2
  curl -fsS --aws-sigv4 aws:amz:us-east-1:s3 --user "$KEY_ID:$KEY" -X "$method" "$@" "$BUCKET$path"
}
s3 PUT '' -H 'x-amz-bucket-object-lock-enabled: true'
lock='<ObjectLockConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><ObjectLockEnabled>Enabled</ObjectLockEnabled><Rule><DefaultRetention><Mode>COMPLIANCE</Mode><Days>6</Days></DefaultRetention></Rule></ObjectLockConfiguration>'
s3 PUT '?object-lock=' -H "Content-MD5: $(printf %s "$lock" | openssl md5 -binary | base64)" --data-binary "$lock"

restic() {
  docker run --rm --network host -e RESTIC_REPOSITORY="s3:$BUCKET/install/night" -e RESTIC_PASSWORD="$PASSPHRASE" \
    -e AWS_ACCESS_KEY_ID="$KEY_ID" -e AWS_SECRET_ACCESS_KEY="$KEY" "$RESTIC" --no-cache "$@"
}
restic version
restic init
# 40 MB that don't compress, so several files of restic's own size.
restic backup --stdin-from-command --stdin-filename sarati.dump -- sh -c 'echo begins; head -c 40000000 /dev/urandom; echo ends'
restic check --no-lock
echo 'ok: restic uploads into the locked bucket'

s3 GET '/install/night/config?retention=' | tee /tmp/retention.xml | grep -q '<Mode>COMPLIANCE</Mode>' \
  || fail "a file restic uploaded did not get the bucket's lock: $(cat /tmp/retention.xml)"
echo "ok: a file restic uploaded is locked: $(cat /tmp/retention.xml)"

# remove <what the storage must answer>
remove() {
  got=$(cd apps/service && pnpm -s exec ts-node --transpile-only test/backup-lock.ts)
  echo "$1: $got"
  echo "$got" | grep -Eq "$2" || fail "deleting by version id, $1: expected $2, got '$got'"
}
readable() {
  [ "$(restic dump -q --no-lock latest sarati.dump | tail -c 5)" = ends ] || fail "the copy does not read back $1"
}
remove 'right after the upload' '^files=([0-9]+) hidden=[1-9][0-9]* deleted=0 locked=\1 refused=0 left=\1$'
readable 'after the refused delete'

sudo timedatectl set-ntp false || true
sudo date -s '+5 days +23 hours' >/dev/null
remove 'an hour before the lock ends' '^files=([0-9]+) hidden=[0-9]+ deleted=0 locked=\1 refused=0 left=\1$'
sudo date -s '+2 hours' >/dev/null
remove 'an hour after the lock ended' '^files=([0-9]+) hidden=[0-9]+ deleted=\1 locked=0 refused=0 left=0$'
echo 'ok: a version can be deleted once its lock is over, and not before'
