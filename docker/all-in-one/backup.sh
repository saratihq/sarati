#!/bin/sh
# Makes the nightly backups. Node runs for one turn at a time and prints how many seconds to wait for the next.
. /run/sarati-backup/settings
# The process groups a turn has running, one number a line.
export BACKUP_PROGRAMS=/run/sarati-backup/programs

# A dump in the way of an upgrade's migrations would hold the start up.
waited=0
until wget -q -T 5 -O /dev/null http://127.0.0.1:8001/api/ready 2>/dev/null || [ "$waited" -ge 600 ]; do
  waited=$((waited + 5))
  sleep 5
done

exec 9> /data/backup/lock
while :; do
  waited=0
  until flock -n 9; do
    sleep 60
    waited=$((waited + 60))
    # Three hours are more than a check may take. After that it is said again every day.
    [ $((waited % 86400)) -ne 10800 ] || node dist/scripts/backup.cli.js --locked-out
  done
  : > "$BACKUP_PROGRAMS"
  seconds=$(nice -n 10 node dist/scripts/backup.cli.js)
  # Only a turn that was killed leaves any.
  while read -r group; do kill -KILL "-$group"; done < "$BACKUP_PROGRAMS"
  flock -u 9
  case $seconds in '' | *[!0-9]*) seconds=3600 ;; esac
  sleep "$seconds"
done
