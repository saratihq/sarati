# Sourced by boot.sh, whose `set -e` stops the start at the first thing here that fails.

# restore_if_asked <data> <database> <secrets file>: brings back the copy SARATI_RESTORE names before anything else starts, and first finishes a restore whose move was cut off.
restore_if_asked() {
  if [ -z "${SARATI_RESTORE:-}" ] && [ ! -e "$1/.restore" ] && [ ! -L "$1/.restore" ]; then return 0; fi
  # One start at a time. This shell and node hold the lock, but nothing node starts does: a Postgres left over from a killed start knows only a folder the next one deletes.
  exec 9< "$1"
  flock -n 9 || { echo "sarati restore: another start is bringing a copy back on this volume right now, so this one ends and touches nothing."; return 1; }
  bring_back "$@"
  exec 9<&-
}

bring_back() {
  work=$1/.restore
  # Whoever runs as node owns /data, but can make nothing there that belongs to backup.
  if [ -L "$work" ] || [ "$(stat -c %U "$work" 2>/dev/null)" != backup ]; then rm -rf "$work"; fi
  if [ -f "$work/ready.json" ]; then put_in_place "$1" "$2" "$3"; fi
  if [ -z "${SARATI_RESTORE:-}" ]; then
    rm -rf "$work"
    return 0
  fi
  rmdir "$2" 2>/dev/null || true
  database='' keys=''
  if [ -e "$2" ]; then database=$2; fi
  if [ -e "$3" ]; then keys=$3; fi
  mkdir -p "$work"
  chown backup:backup "$work"
  chmod 700 "$work"
  chown -R backup:backup /run/sarati-backup
  su-exec backup sh -c '. /run/sarati-backup/settings && cd /opt/sarati/service && exec node dist/scripts/restore.cli.js "$@"' \
    sh "$work" "$1/restored.json" "$database" "$keys" || { rmdir "$work" 2>/dev/null; return 1; }
  if [ -f "$work/ready.json" ]; then put_in_place "$1" "$2" "$3"; fi
  rm -rf "$work"
}

# Each step can be cut off and is done again by the next start; the record comes last.
put_in_place() {
  new=$1/.restore/new
  if [ -d "$new/db" ]; then
    rmdir "$2" 2>/dev/null || true
    [ ! -e "$2" ] || { echo "sarati restore: $2 is in the way of the copy. To keep the database that is there, delete $1/.restore."; return 1; }
    chown -R postgres:postgres "$new/db"
    mv "$new/db" "$2"
  fi
  if [ -f "$new/secrets.env" ]; then
    chown node:node "$new/secrets.env"
    mv "$new/secrets.env" "$3"
  fi
  if [ -f "$new/state.json" ]; then
    mkdir -p "$1/backup"
    mv "$new/state.json" "$1/backup/state.json"
  fi
  sync
  chown root:root "$1/.restore/ready.json"
  mv "$1/.restore/ready.json" "$1/restored.json"
  rm -rf "$1/.restore"
  echo "sarati restore: the copy is in place. Remove SARATI_RESTORE and SARATI_ORIGINAL_IS_GONE."
}
