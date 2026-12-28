# Sourced by the checks of backups, which run on throwaway machines only: they move the machine's clock.
[ "${SARATI_CHECK_THROWAWAY:-}" = 1 ] || { echo "this check moves the clock of the machine it runs on: set SARATI_CHECK_THROWAWAY=1" >&2; exit 1; }
fail() { echo "::error::$1"; exit 1; }

STORAGE=ghcr.io/versity/versitygw:v1.12.0@sha256:6c597c8e9f7aa4ea25ebc1c414349949d1b385a08eac84705e1ec2a876bb8158
export KEY_ID=check-backup-key
KEY=$(openssl rand -hex 16)
PASSPHRASE=$(openssl rand -hex 16)
export KEY PASSPHRASE BUCKET=http://127.0.0.1:7070/locked

booted=$(( $(date +%s) - $(cut -d. -f1 /proc/uptime) ))
take_the_clock() { sudo timedatectl set-ntp false || true; }
move_clock() { sudo date -s "$1" >/dev/null; }
give_back_the_clock() {
  move_clock "@$(( booted + $(cut -d. -f1 /proc/uptime) ))"
  sudo timedatectl set-ntp true || true
}

# s3 <method> <what follows the bucket> [curl's options]
s3() {
  method=$1 path=$2
  shift 2
  curl -fsS --aws-sigv4 aws:amz:us-east-1:s3 --user "$KEY_ID:$KEY" -X "$method" "$@" "$BUCKET$path"
}

until_storage() {
  i=0
  until curl -fsS http://127.0.0.1:7070/health >/dev/null 2>&1; do
    i=$((i + 1))
    [ "$i" -le 30 ] || { docker logs backup-storage; fail 'the test storage does not start'; }
    sleep 1
  done
}

# start_storage <docker's network options>: a storage with one bucket, whose default lock is 6 days
start_storage() {
  docker run -d --name backup-storage "$@" -v /data -v /versions \
    -e ROOT_ACCESS_KEY="$KEY_ID" -e ROOT_SECRET_KEY="$KEY" "$STORAGE" \
    --port :7070 --health /health posix --versioning-dir /versions /data >/dev/null
  until_storage
  s3 PUT '' -H 'x-amz-bucket-object-lock-enabled: true'
  lock='<ObjectLockConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><ObjectLockEnabled>Enabled</ObjectLockEnabled><Rule><DefaultRetention><Mode>COMPLIANCE</Mode><Days>6</Days></DefaultRetention></Rule></ObjectLockConfiguration>'
  s3 PUT '?object-lock=' -H "Content-MD5: $(printf %s "$lock" | openssl md5 -binary | base64)" --data-binary "$lock"
}

# flip <night>: changes one byte in the largest file of a night; a second time makes it whole again
flip() {
  docker run --rm --volumes-from backup-storage --user 0 --entrypoint node "$image" -e '
    const fs = require("node:fs");
    const files = fs.readdirSync(process.argv[1], { recursive: true, withFileTypes: true }).filter((f) => f.isFile());
    const paths = files.map((f) => f.parentPath + "/" + f.name).sort((a, b) => fs.statSync(b).size - fs.statSync(a).size);
    const file = fs.openSync(paths[0], "r+");
    const byte = Buffer.alloc(1);
    fs.readSync(file, byte, 0, 1, 1000);
    byte[0] ^= 1;
    fs.writeSync(file, byte, 0, 1, 1000);' "/data/locked/$1/data"
}
