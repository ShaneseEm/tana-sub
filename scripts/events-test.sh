#!/usr/bin/env bash
# Integrator isolation and the subscription lifecycle events.
#   A. one integrator cannot read or change another integrator's customers
#   B. change-plan produces subscription.upgraded / subscription.downgraded
#   C. cancel produces subscription.cancelled
#   D. grace stages produce past_due / suspended, paying produces resumed, a later paid invoice produces renewed
# Needs Kill Bill in test mode (KILLBILL_SERVER_TEST_MODE=true), platform-db and the gateway.
# WARNING: part D moves Kill Bill's clock forward 15 days, then resets it to the real time.
set -euo pipefail
cd "$(dirname "$0")/.."
KB=${KB_URL:-http://127.0.0.1:8080}/1.0/kb
GW=${GW_URL:-http://127.0.0.1:8000}
T=$(date +%s)
KBH=(-u admin:password -H "X-Killbill-ApiKey: insa" -H "X-Killbill-ApiSecret: insa-secret" -H "X-Killbill-CreatedBy: events-test")
json() { grep -o "\"$1\":\"[^\"]*\"" | head -1 | cut -d'"' -f4 || true; }
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

# Staff sign-in needs 2FA and some actions a second person: scripts/admin-cli.mjs provides two QA admins.
read -r TOK TOK2 < <(GW_URL=$GW node scripts/admin-cli.mjs tokens) || true
export TOK TOK2
[ -n "$TOK" ] || { echo "could not sign in to the gateway"; exit 1; }
newkey() { GW_URL=$GW node scripts/admin-cli.mjs key insa-demo "$1"; }
A=$(newkey "alpha-$T"); B=$(newkey "beta-$T")
ah=(-H "X-API-Key: $A" -H "Content-Type: application/json"); bh=(-H "X-API-Key: $B" -H "Content-Type: application/json")

customer() { curl -s "${ah[@]}" -d "{\"externalKey\":\"$1-$T\",\"name\":\"$1 customer\",\"email\":\"e@example.et\"}" "$GW/v1/customers" | json id; }
subscribe() { curl -s "${ah[@]}" -d "{\"customerId\":\"$1\",\"planName\":\"$2\"}" "$GW/v1/subscriptions" | json id; }
events_of() { # $1 = customer id -> that customer's event types in order
  # Delivery is by webhook only: read what was sent to the integrator from the delivery log.
  docker compose exec -T platform-db psql -U postgres -d platform -At -c "SELECT coalesce(string_agg(type, ' ' ORDER BY seq), '') FROM events WHERE payload->>'customerId' = '$1'" | tr -d ''
}
wait_event() { for _ in $(seq 1 "${3:-20}"); do events_of "$1" | grep -q "$2" && return 0; sleep 1; done; return 0; }
pay() { # $1 customer, $2 amount: confirm the pending payment for that amount
  local tx sig
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    tx=$(curl -s "${KBH[@]}" "$KB/accounts/$1/payments" | tr '{' '\n' | grep '"status":"PENDING"' | grep -oE '"transactionId":"[^"]*"' | head -1 | cut -d'"' -f4 || true)
    [ -n "$tx" ] && break; sleep 1
  done
  [ -n "$tx" ] || { echo "   (no pending payment found for $1)"; return 0; }
  sig=$(printf '%s' "$tx|$2|ETB|SUCCESS" | openssl dgst -sha256 -hmac "${NOTIFY_SECRET:-dev-secret}" | awk '{print $NF}')
  curl -s -o /dev/null "${KBH[@]}" -H "Content-Type: text/plain" -d "kbTransactionId=$tx&amount=$2&currency=ETB&status=SUCCESS&sig=$sig" "$KB/paymentGateways/notification/insa-pending-pay"
}
method() { curl -s -o /dev/null "${KBH[@]}" -H "Content-Type: application/json" -d '{"pluginName":"insa-pending-pay","pluginInfo":{}}' "$KB/accounts/$1/paymentMethods?isDefault=true&payAllUnpaidInvoices=${2:-false}"; }
advance() { curl -s -o /dev/null -X PUT "${KBH[@]}" "$KB/test/clock?days=$1&timeoutSec=30"; sleep 7; }

echo "== A. isolation: integrator beta against integrator alpha's customer"
C1=$(customer iso); S1=$(subscribe "$C1" pro-annual)
for _ in $(seq 1 15); do INV=$(curl -s "${KBH[@]}" "$KB/accounts/$C1/invoices" | json invoiceId); [ -n "$INV" ] && break; sleep 1; done
echo "   read subscription:      alpha $(code "${ah[@]}" "$GW/v1/subscriptions/$S1")   beta $(code "${bh[@]}" "$GW/v1/subscriptions/$S1")"
echo "   read entitlements:      alpha $(code "${ah[@]}" "$GW/v1/customers/$C1/entitlements")   beta $(code "${bh[@]}" "$GW/v1/customers/$C1/entitlements")"
echo "   read invoice:           alpha $(code "${ah[@]}" "$GW/v1/invoices/$INV")   beta $(code "${bh[@]}" "$GW/v1/invoices/$INV")"
echo "   read invoice PDF:       alpha $(code "${ah[@]}" "$GW/v1/invoices/$INV/pdf")   beta $(code "${bh[@]}" "$GW/v1/invoices/$INV/pdf")"
echo "   beta changes plan:      $(code "${bh[@]}" -d '{"planName":"free-monthly"}' "$GW/v1/subscriptions/$S1/change-plan")"
echo "   beta cancels:           $(code "${bh[@]}" -d '{"at":"now"}' "$GW/v1/subscriptions/$S1/cancel")"
echo "   beta subscribes for it: $(code "${bh[@]}" -d "{\"customerId\":\"$C1\",\"planName\":\"pro-annual\"}" "$GW/v1/subscriptions")"
echo "   beta reuses externalKey: $(code "${bh[@]}" -d "{\"externalKey\":\"iso-$T\",\"name\":\"x\",\"email\":\"x@example.et\"}" "$GW/v1/customers")  (409 = taken, no data returned)"
echo "   alpha looks its own up:  $(curl -s "${ah[@]}" -d "{\"externalKey\":\"iso-$T\",\"name\":\"x\",\"email\":\"x@example.et\"}" "$GW/v1/customers")"
echo "   malformed id:           $(code "${ah[@]}" "$GW/v1/subscriptions/..%2F..%2Faccounts")   bad plan name: $(code "${ah[@]}" -d '{"planName":"../x"}' "$GW/v1/subscriptions/$S1/change-plan")"
echo "   subscription still on:  $(curl -s "${ah[@]}" "$GW/v1/subscriptions/$S1" | json planName) / $(curl -s "${ah[@]}" "$GW/v1/subscriptions/$S1" | json state)"

echo "== B. upgrade and downgrade"
C2=$(customer chg); S2=$(subscribe "$C2" pro-monthly); wait_event "$C2" subscription.activated
echo "   upgrade to enterprise-annual: HTTP $(code "${ah[@]}" -d '{"planName":"enterprise-annual","at":"now"}' "$GW/v1/subscriptions/$S2/change-plan")"; wait_event "$C2" subscription.upgraded
echo "   downgrade to pro-monthly:     HTTP $(code "${ah[@]}" -d '{"planName":"pro-monthly","at":"now"}' "$GW/v1/subscriptions/$S2/change-plan")"; wait_event "$C2" subscription.downgraded
echo "   same plan again:              HTTP $(code "${ah[@]}" -d '{"planName":"pro-monthly"}' "$GW/v1/subscriptions/$S2/change-plan")  (409 expected)"
echo "   events: $(events_of "$C2")"

echo "== C. cancel"
C3=$(customer cxl); S3=$(subscribe "$C3" free-monthly); wait_event "$C3" subscription.activated
echo "   cancel now: HTTP $(code "${ah[@]}" -d '{"at":"now"}' "$GW/v1/subscriptions/$S3/cancel")"; wait_event "$C3" subscription.cancelled
echo "   events: $(events_of "$C3")"

echo "== D. grace stages, resume and renewal (moves the test clock 15 days)"
G=$(customer grace); subscribe "$G" pro-annual >/dev/null                       # never pays until suspended
R=$(customer renew); method "$R"; subscribe "$R" pro-monthly >/dev/null          # 14-day trial, then pays monthly
# Kill Bill invoices asynchronously: wait until both customers are fully set up before moving the clock,
# otherwise the invoice is dated after the jump and every stage arrives late.
wait_event "$G" invoice.issued 40; wait_event "$R" subscription.activated 40
advance 2; advance 6; advance 7
wait_event "$G" subscription.suspended 120
echo "   unpaid customer after 15 days:   $(events_of "$G")"
echo "   entitlement now: $(curl -s "${ah[@]}" "$GW/v1/customers/$G/entitlements" | grep -oE '"(billingStage|access)":"[^"]*"' | tr '\n' ' ')"
method "$G" true; pay "$G" 15000.00; wait_event "$G" subscription.resumed 25
echo "   after paying:                    $(events_of "$G")"
echo "   entitlement now: $(curl -s "${ah[@]}" "$GW/v1/customers/$G/entitlements" | grep -oE '"(billingStage|access)":"[^"]*"' | tr '\n' ' ')"
pay "$R" 1500.00; wait_event "$R" subscription.renewed 25
echo "   trial customer after first bill: $(events_of "$R")"

echo "--- resetting Kill Bill clock to real time"
curl -s -X POST "${KBH[@]}" "$KB/test/clock" | grep -oE '"localDate":"[^"]*"'
