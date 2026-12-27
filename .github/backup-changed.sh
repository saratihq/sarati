#!/bin/sh
# backup-changed.sh <commit before>: writes `backup=true` to GITHUB_OUTPUT when something of the backups, the image or this workflow changed since, or when that can't be told.
set -eu
before=${1:-origin/main}
since=$(git merge-base HEAD "$before" 2>/dev/null) || since=
if [ -n "$since" ] && git diff --quiet "$since" HEAD -- \
  apps/service/src/backup 'apps/service/src/scripts/*backup*' 'apps/service/src/scripts/*restore*' 'apps/service/test/backup*' apps/service/Dockerfile \
  docker .github/workflows/ci.yml .github/backup-changed.sh pnpm-lock.yaml; then
  changed=false
else
  changed=true
fi
echo "backup=$changed" | tee -a "$GITHUB_OUTPUT"
