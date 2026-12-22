#!/bin/sh
# Built-in steps run in the image, through the real proxy: a pattern, a JSONata query, a Markdown page, an XML document, a QR code and a PDF.
set -eu
base="$1"
fail() { echo "::error::$1"; exit 1; }

# check-client-address.sh recreates the proxy as it exits.
i=0
until curl -fsS -o /dev/null --max-time 3 "$base/api/ready" 2>/dev/null; do
  i=$((i + 1))
  [ "$i" -le 60 ] || fail "$base is not ready to run a step"
  sleep 1
done

# The account check-client-address.sh registered.
token=$(curl -sS -X POST "$base/api/auth/local/login" -H 'content-type: application/json' \
  -d '{"email":"owner@check.test","password":"a-long-enough-passphrase"}' | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')
[ -n "$token" ] || fail "could not sign in at $base to run a step"

# step <type> <its parameters> <what the answer must hold>
step() {
  got=$(curl -sS --max-time 60 -X POST "$base/api/runs/test-step" -H "Authorization: Bearer $token" \
    -H 'content-type: application/json' -d "{\"node\":{\"id\":\"s\",\"node_type\":\"$1\",\"parameters\":$2}}") \
    || fail "$1 did not answer at $base"
  echo "$got" | grep -qF "$3" || fail "$1 does not run at $base: $(echo "$got" | cut -c1-300)"
  echo "ok: $1"
}
step text.replace '{"text":"order 42","find":"[0-9]+","replacement":"sent","useRegex":true}' '"result":"order sent"'
step json.run_jsonata_query '{"data":{"n":[1,2,3]},"query":"$sum(n)"}' '"result":6'
step text.markdown_to_html '{"markdown":"**bold**"}' '<strong>bold</strong>'
step xml.convert_xml_to_json '{"xml":"<order id=\"42\">sent</order>"}' '"@_id":"42"'
# A file comes back as its bytes: a PNG opens with these, a PDF with "%PDF-".
step qrcode.text_to_qrcode '{"text":"order 42"}' '"data":{"type":"Buffer","data":[137,80,78,71,13,10,26,10,'
step pdf.text_to_pdf '{"text":"order 42"}' '"data":{"type":"Buffer","data":[37,80,68,70,45,'
