#!/usr/bin/env bash
# Delivery to integrators (SRS DLV, PRV; acceptance 2 and 3).
#   A. webhook: signed events arrive within 30 s of a confirmed payment, and failed deliveries are retried
#   B. a delivery that exhausts its retries is flagged, then replayed by an admin
#   C. webhook only: events for a product without a URL wait, and arrive once it registers one (PUT /v1/webhook)
# The gateway must be started for this test with:
#   ALLOW_INSECURE_WEBHOOKS=true WEBHOOK_BACKOFF_BASE_SEC=1 WEBHOOK_MAX_ATTEMPTS=4
# (those switches allow a local http receiver and fast retries; never use them in production).
set -euo pipefail
cd "$(dirname "$0")/.."
KB=${KB_URL:-http://127.0.0.1:8080}/1.0/kb
GW=${GW_URL:-http://127.0.0.1:8000}
PORT=9911
T=$(date +%s)
LOG=$(mktemp)
KBH=(-u admin:password -H "X-Killbill-ApiKey: insa" -H "X-Killbill-ApiSecret: insa-secret" -H "X-Killbill-CreatedBy: webhook-test")
json() { grep -o "\"$1\":\"[^\"]*\"" | head -1 | cut -d'"' -f4; }

# Staff sign-in needs 2FA and some actions a second person: scripts/admin-cli.mjs provides two QA admins.
read -r TOK TOK2 < <(GW_URL=$GW node scripts/admin-cli.mjs tokens) || true
export TOK TOK2
[ -n "$TOK" ] || { echo "could not sign in to the gateway"; exit 1; }
ADM=(-H "Authorization: Bearer $TOK" -H "Content-Type: application/json")
newkey() { GW_URL=$GW node scripts/admin-cli.mjs key insa-demo "$1"; }
integrator_id() { curl -s "${ADM[@]}" "$GW/admin/api/integrators" | tr '{' '\n' | grep "\"name\":\"$1\"" | json id; }

RECEIVER_PID=""
start_receiver() { WEBHOOK_SECRET=$SECRET node scripts/webhook-receiver.mjs $PORT "$LOG" "${1:-0}" >/dev/null 2>&1 & RECEIVER_PID=$!; sleep 1; }
stop_receiver() { [ -n "$RECEIVER_PID" ] && kill "$RECEIVER_PID" 2>/dev/null || true; RECEIVER_PID=""; sleep 1; }
# On exit, clear the test integrators' URLs: their local receiver is gone. Without a URL, later events just wait.
cleanup() {
  stop_receiver; rm -f "$LOG"
  [ -n "${WHID:-}" ] && curl -s -o /dev/null "${ADM[@]}" -d '{"callbackUrl":""}' "$GW/admin/api/integrators/$WHID" || true
  [ -n "${CID_:-}" ] && curl -s -o /dev/null "${ADM[@]}" -d '{"callbackUrl":""}' "$GW/admin/api/integrators/$CID_" || true
}
trap cleanup EXIT

# Buys pro-annual for a new customer through the gateway and confirms the payment. Prints the customer id.
buy_and_pay() { # $1 = api key, $2 = label
  local cid tx sig
  cid=$(curl -s -H "X-API-Key: $1" -H "Content-Type: application/json" -d "{\"externalKey\":\"$2-$T\",\"name\":\"$2 customer\",\"email\":\"w@example.et\",\"tin\":\"0011223344\"}" "$GW/v1/customers" | json id)
  curl -s -o /dev/null "${KBH[@]}" -H "Content-Type: application/json" -d '{"pluginName":"insa-pending-pay","pluginInfo":{}}' "$KB/accounts/$cid/paymentMethods?isDefault=true"
  curl -s -o /dev/null -H "X-API-Key: $1" -H "Content-Type: application/json" -d "{\"customerId\":\"$cid\",\"planName\":\"pro-annual\"}" "$GW/v1/subscriptions"
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    tx=$(curl -s "${KBH[@]}" "$KB/accounts/$cid/payments" | grep -oE '"transactionId":"[^"]*"' | head -1 | cut -d'"' -f4 || true)
    [ -n "$tx" ] && break; sleep 1
  done
  sig=$(printf '%s' "$tx|15000.00|ETB|SUCCESS" | openssl dgst -sha256 -hmac "${NOTIFY_SECRET:-dev-secret}" | awk '{print $NF}')
  curl -s -o /dev/null "${KBH[@]}" -H "Content-Type: text/plain" -d "kbTransactionId=$tx&amount=15000.00&currency=ETB&status=SUCCESS&sig=$sig" "$KB/paymentGateways/notification/insa-pending-pay"
  echo "$cid"
}

echo "== A. webhook delivery"
WH="wh-test-$T"; WHKEY=$(newkey "$WH"); WHID=$(integrator_id "$WH")
curl -s -o /dev/null -w "   set webhook mode: HTTP %{http_code}\n" "${ADM[@]}" -d "{\"callbackUrl\":\"http://127.0.0.1:$PORT/hook\"}" "$GW/admin/api/integrators/$WHID"
SECRET=$(curl -s "${ADM[@]}" "$GW/admin/api/integrators/$WHID/secret" | json webhookSecret)
start_receiver 2   # the first two requests fail on purpose
echo "   test event: $(curl -s -X POST -H "X-API-Key: $WHKEY" "$GW/v1/webhooks/test")  (expected to fail: simulated outage)"
PAID_AT=$(date +%s)
buy_and_pay "$WHKEY" "wh" >/dev/null
for _ in $(seq 1 30); do grep -q "subscription.activated" "$LOG" && break; sleep 1; done
echo "   provisioning event arrived $(( $(date +%s) - PAID_AT )) s after the purchase started (limit 30 s)"
echo "   receiver log:"
sed 's/^OK [^ ]* /OK /' "$LOG" | cut -c1-150 | sed 's/^/     /'
echo "   forged request to the receiver: HTTP $(curl -s -o /dev/null -w '%{http_code}' -H 'X-Timestamp: 1' -H 'X-Signature: sha256=00' -d '{}' http://127.0.0.1:$PORT/hook)"

echo "== B. receiver down: retries run out, admin replays"
stop_receiver
curl -s -o /dev/null -H "X-API-Key: $WHKEY" -H "Content-Type: application/json" -d "{\"externalKey\":\"down-$T\",\"name\":\"Created while receiver was down\",\"email\":\"d@example.et\"}" "$GW/v1/customers"
row() { curl -s "${ADM[@]}" "$GW/admin/api/deliveries" | tr '{' '\n' | grep "\"integrator\":\"$WH\"" | grep '"type":"customer.created"' | head -1; }
for _ in $(seq 1 25); do row | grep -q '"status":"failed"' && break; sleep 1; done
echo "   after retries: status=$(row | json status) attempts=$(row | grep -o '"attempts":[0-9]*' | cut -d: -f2)"
EID=$(row | json id)
: > "$LOG"; start_receiver 0
curl -s -o /dev/null -w "   admin replay: HTTP %{http_code}\n" -X POST "${ADM[@]}" -d '{}' "$GW/admin/api/deliveries/$EID/replay"
for _ in $(seq 1 15); do row | grep -q '"status":"acked"' && break; sleep 1; done
echo "   after replay: status=$(row | json status); receiver got: $(grep -c '^OK' "$LOG") event(s)"
stop_receiver

echo "== C. no webhook URL yet: events wait, then arrive when the product registers its URL"
CT="late-url-$T"; CKEY=$(newkey "$CT")
buy_and_pay "$CKEY" "late" >/dev/null
sleep 6
CID_=$(integrator_id "$CT")
waiting() { docker compose exec -T platform-db psql -U postgres -d platform -At -c "SELECT count(*) FROM events WHERE integrator_id = '$CID_' AND status = 'pending' AND attempts = 0" | tr -d ''; }
echo "   waiting before a URL is registered: $(waiting) event(s), none sent"
: > "$LOG"
REG=$(curl -s -X PUT -H "X-API-Key: $CKEY" -H "Content-Type: application/json" -d "{\"url\":\"http://127.0.0.1:$PORT/hook\"}" "$GW/v1/webhook")
SECRET=$(echo "$REG" | json signingSecret); start_receiver
for _ in $(seq 1 20); do [ "$(waiting)" = "0" ] && break; sleep 1; done
echo "   after PUT /v1/webhook: receiver got $(grep -c '^OK' "$LOG") event(s): $(grep '^OK' "$LOG" | awk '{print $3}' | tr '
' ' ')"
echo "   the batch pull endpoint is gone: HTTP $(curl -s -o /dev/null -w '%{http_code}' -H "X-API-Key: $CKEY" "$GW/v1/events")  (404 expected)"
stop_receiver
