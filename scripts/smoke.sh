#!/usr/bin/env bash
# Staging smoke test against a running stack whose Slack calls go to scripts/fake-slack.mjs.
# Usage: scripts/smoke.sh <base-url> <api-key> <slack-signing-secret> [fake-slack-url]
set -euo pipefail
BASE="${1:?base url}"; KEY="${2:?api key}"; SECRET="${3:?signing secret}"; SLACK="${4:-http://localhost:4000}"
TEAM="T0SMOKE$RANDOM"; NOW="$(date +%s)"; THREAD="$NOW.000100"; REPLY="$((NOW + 1)).000100"
auth=(-H "authorization: Bearer $KEY" -H "content-type: application/json")
fail() { echo "FAIL: $*" >&2; exit 1; }
# Signs a body the way Slack does and posts it.
slack() {
  local path="$1" type="$2" body="$3" ts sig
  ts="$(date +%s)"
  sig="v0=$(printf 'v0:%s:%s' "$ts" "$body" | openssl dgst -sha256 -hmac "$SECRET" -r | cut -d' ' -f1)"
  curl -sf -X POST "$BASE/slack/$path" -H "content-type: $type" -H "x-slack-request-timestamp: $ts" -H "x-slack-signature: $sig" --data-raw "$body"
}
event() { # text ts [thread_ts]
  local thread=""; [ -n "${3:-}" ] && thread=",\"thread_ts\":\"$3\""
  slack events application/json "{\"type\":\"event_callback\",\"team_id\":\"$TEAM\",\"event_id\":\"Ev$2\",\"event\":{\"type\":\"app_mention\",\"user\":\"UALICE\",\"channel\":\"C0SALES\",\"channel_type\":\"channel\",\"text\":\"$1\",\"ts\":\"$2\"$thread}}"
}
latest() { curl -sf "${auth[@]}" "$BASE/v1/requests?limit=1"; }
status() { latest | sed -E 's/.*"status":"([a-z_]+)".*/\1/'; }
waitfor() { for _ in $(seq 1 30); do [ "$(status)" = "$1" ] && return 0; sleep 1; done; fail "request never reached $1 (is $(status))"; }

curl -sf "$BASE/healthz" | grep -q ok || fail healthz
curl -sf "$BASE/readyz" | grep -q ready || fail readyz
curl -sf -X PUT "${auth[@]}" "$BASE/v1/workspace" \
  -d "{\"teamId\":\"$TEAM\",\"botToken\":\"xoxb-smoke-test-token\",\"defaultAssignee\":\"USAM\",\"escalationUser\":\"UGC\"}" >/dev/null || fail workspace
curl -sf -X POST "${auth[@]}" "$BASE/v1/rules" -d '{"requestType":"contract_review","minValue":1000000,"assignee":"UPRIYA","priority":"high"}' >/dev/null || fail rule
[ "$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/slack/events" -H 'content-type: application/json' -d '{}')" = 401 ] || fail "unsigned call accepted"

event "<@UBOT> Need an MSA reviewed for Axis Group. Need it back by Friday" "$THREAD" | grep -q created || fail "mention not taken"
waitfor needs_info
event "It is about \$1.8M" "$REPLY" "$THREAD" | grep -q reply || fail "reply not taken"
waitfor open
ID="$(latest | sed -E 's/.*"items":\[\{"id":([0-9]+).*/\1/')"
curl -sf "${auth[@]}" "$BASE/v1/requests/$ID" | grep -q '"assignee":"UPRIYA"' || fail "not routed by the rule"
payload="{\"type\":\"block_actions\",\"team\":{\"id\":\"$TEAM\"},\"user\":{\"id\":\"UPRIYA\"},\"actions\":[{\"action_id\":\"accept\",\"value\":\"$ID\"}]}"
slack interactions application/x-www-form-urlencoded "payload=$(printf '%s' "$payload" | jq -sRr @uri)" >/dev/null
waitfor accepted
for _ in $(seq 1 15); do curl -sf "$SLACK/messages" | grep -q "is working on request #$ID" && break; sleep 1; done
curl -sf "$SLACK/messages" | grep -q "is working on request #$ID" || fail "requester not told"
curl -sf "$SLACK/messages" | grep -q "need a little more" || fail "never asked for the value"
curl -sf "${auth[@]}" "$BASE/v1/summary" | grep -q '"accepted":' || fail summary
curl -sf "$BASE/metrics" | grep -q legal_requests_total || fail metrics
echo "smoke ok: request #$ID asked for its value, routed to UPRIYA, accepted"
