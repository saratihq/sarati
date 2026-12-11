#!/bin/sh
# Runs a command with HOME set to a fresh directory, removed afterwards: no test reaches the real ~/.claude.
home="$(mktemp -d)" || exit 1
trap 'rm -rf "$home"' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
HOME="$home" "$@"
