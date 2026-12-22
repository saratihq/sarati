#!/bin/sh
# Agent sign-in through the real proxy: both discovery documents, the /mcp challenge and the consent page.
set -eu
base="$1"
issuer="$2"
fail() { echo "::error::$1"; exit 1; }

meta=$(curl -fsS "$base/.well-known/oauth-authorization-server") \
  || fail "the proxy does not reach the authorization server metadata"
echo "$meta" | grep -qF "\"issuer\":\"$issuer\"" || fail "the authorization server metadata names another issuer: $meta"

prm=$(curl -fsS "$base/.well-known/oauth-protected-resource/mcp") \
  || fail "the proxy does not reach the protected resource metadata"
echo "$prm" | grep -qF "\"resource\":\"$issuer/mcp\"" || fail "the protected resource metadata names another resource: $prm"

challenge=$(curl -sS -o /dev/null -D - -X POST -H 'content-type: application/json' -d '{}' "$base/mcp" \
  | tr -d '\r' | grep -i '^www-authenticate:') || fail "/mcp answers no WWW-Authenticate challenge through the proxy"
echo "$challenge" | grep -qF "resource_metadata=\"$issuer/.well-known/oauth-protected-resource/mcp\"" \
  || fail "the /mcp challenge points elsewhere: $challenge"

curl -fsS -o /dev/null "$base/oauth/authorize" || fail "the proxy does not serve the consent page"
echo "agent sign-in reachable through the proxy at $base, issuer $issuer"
