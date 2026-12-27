#!/bin/sh
# Makes the nightly backups. Node runs for one turn at a time and prints how many seconds to wait for the next.
. /run/sarati-backup/settings

# A dump in the way of an upgrade's migrations would hold the start up.
waited=0
until wget -q -T 5 -O /dev/null http://127.0.0.1:8001/api/ready 2>/dev/null || [ "$waited" -ge 600 ]; do
  waited=$((waited + 5))
  sleep 5
done

while :; do
  seconds=$(flock /data/backup/lock nice -n 10 node dist/scripts/backup.cli.js)
  case $seconds in '' | *[!0-9]*) seconds=3600 ;; esac
  sleep "$seconds"
done
