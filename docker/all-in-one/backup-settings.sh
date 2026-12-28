# Sourced by boot.sh, after runtime-env.sh, whose `quoted` it uses.

# take_backup_settings <file>: moves every SARATI_BACKUP_* out of the environment into a file only the backup's user can read, so no other program ever holds one. Fails when none was set.
take_backup_settings() {
  given=
  mkdir -p "$(dirname "$1")"
  rm -f "$1"
  (umask 077 && : > "$1")
  for name in $(env | sed -n 's/^\(SARATI_BACKUP_[A-Z0-9_]*\)=.*/\1/p'); do
    eval "value=\${$name:-}"
    [ -z "$value" ] || given=1
    printf 'export %s=%s\n' "$name" "$(quoted "$value")" >> "$1"
    unset "$name"
  done
  unset value
  [ -n "$given" ]
}
