# Sourced by boot.sh; each value is written single-quoted, a ' as '\'', so sourcing the file never evaluates one.
quoted() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }

write_runtime_env() {
  printf 'DATABASE_URL=%s\nFRONTEND_URL=%s\n' "$(quoted "$DATABASE_URL")" "$(quoted "$FRONTEND_URL")" > "$1"
}
