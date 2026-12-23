#!/bin/sh
# SARATI_CHECK_THROWAWAY=1 sh docker/check-agent-stop.sh <base url> (from a five-container install's directory, after check-client-address.sh, which makes the account and its key)
# A stopped composer goes at once when it answers nobody, and else ends its answer in a sentence before Docker's 10 s are up.
set -eu
[ "${SARATI_CHECK_THROWAWAY:-}" = 1 ] && [ $# -eq 1 ] || {
  echo 'usage: SARATI_CHECK_THROWAWAY=1 sh docker/check-agent-stop.sh <base url>. It restarts the agent of the install it is run from: only for a throwaway stack.' >&2
  exit 2
}
base=$1
fail() {
  echo "::error::$1" >&2
  docker compose logs --no-color --tail 60 agent >&2 || true
  exit 1
}

dir=$(mktemp -d)
cleanup() {
  docker compose up -d --no-deps agent >/dev/null 2>&1 || true
  rm -rf "$dir"
}
trap cleanup EXIT

# A model that writes four words a second for a minute. The composer gives the program it starts no address but Anthropic's, so this one is handed over as that starts.
cat >"$dir/model.cjs" <<'JS'
const child = require('node:child_process');
const { createServer } = require('node:http');
const { syncBuiltinESMExports } = require('node:module');

const { spawn } = child;
let model;
child.spawn = (command, args, options) => {
  if (!options?.env?.ANTHROPIC_API_KEY) return spawn(command, args, options);
  const ANTHROPIC_BASE_URL = `http://127.0.0.1:${model.address().port}`;
  return spawn(command, args, { ...options, env: { ...options.env, ANTHROPIC_BASE_URL } });
};
syncBuiltinESMExports();

model = createServer((req, res) => {
  req.resume();
  if (!req.url.startsWith('/v1/messages')) return res.writeHead(404).end('{}');
  const say = (event) => res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  const message = { id: 'msg_1', type: 'message', role: 'assistant', model: 'any', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  say({ type: 'message_start', message });
  say({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
  let words = 0;
  const writing = setInterval(() => {
    words += 1;
    say({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `word-${words} ` } });
    if (words < 240) return;
    clearInterval(writing);
    say({ type: 'content_block_stop', index: 0 });
    say({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } });
    say({ type: 'message_stop' });
    res.end();
  }, 250);
  res.on('close', () => clearInterval(writing));
}).listen(0, '127.0.0.1');
model.unref();
JS
cat >"$dir/compose.yaml" <<YAML
services:
  agent:
    environment:
      NODE_OPTIONS: --require /check/model.cjs
    volumes: ["$dir/model.cjs:/check/model.cjs:ro"]
YAML
chmod 755 "$dir"
chmod 644 "$dir/model.cjs"

token=$(curl -sS -X POST "$base/api/auth/local/login" -H 'content-type: application/json' \
  -d '{"email":"owner@check.test","password":"a-long-enough-passphrase"}' | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')
[ -n "$token" ] || fail "could not sign in at $base"
up() {
  i=0
  until curl -sS "$base/api/composer/status" -H "Authorization: Bearer $token" 2>/dev/null | grep -qF '{"status":"ok"}'; do
    i=$((i + 1))
    [ "$i" -le 60 ] || fail 'the composer did not come up'
    sleep 1
  done
}

# stopped <seconds it may take> <what it was doing>
stopped() {
  began=$(date +%s)
  docker compose stop agent >/dev/null
  took=$(($(date +%s) - began))
  code=$(docker inspect -f '{{.State.ExitCode}}' "$(docker compose ps -aq agent)")
  [ "$code" != 137 ] || fail "the agent, $2, was killed: it did not go in the time Docker gives it"
  [ "$took" -le "$1" ] || fail "the agent, $2, took $took s to stop"
  echo "ok: the agent, $2, stopped in about $took s (exit code $code)"
}

docker compose -f docker-compose.yaml -f "$dir/compose.yaml" up -d --no-deps agent >/dev/null
up
stopped 5 'answering nobody'

docker compose start agent >/dev/null
up
curl -sS -N --max-time 90 -X POST "$base/api/composer/stream" -H "Authorization: Bearer $token" \
  -H 'content-type: application/json' -d '{"message":"Write for a minute."}' >"$dir/answer" 2>/dev/null &
i=0
until grep -q 'word-4' "$dir/answer"; do
  i=$((i + 1))
  [ "$i" -le 60 ] || fail "the composer does not answer: $(head -c 600 "$dir/answer")"
  sleep 0.5
done
stopped 10 'in the middle of an answer'
wait
ended='Sarati was restarted, so the composer stopped here.'
grep -qF "$ended" "$dir/answer" || fail "the answer broke off without a word: $(tail -c 400 "$dir/answer")"
echo 'ok: the answer ended in a sentence'

docker compose start agent >/dev/null
up
curl -sS -N --max-time 30 -X POST "$base/api/composer/attach" -H "Authorization: Bearer $token" \
  -H 'content-type: application/json' -d '{"scratch":true}' >"$dir/again" || true
for said in 'Write for a minute.' 'word-4' "$ended"; do
  grep -qF "$said" "$dir/again" || fail "after the restart the chat no longer holds '$said': $(head -c 600 "$dir/again")"
done
echo 'ok: after the restart the chat still holds what was asked, what was answered and how it ended'
