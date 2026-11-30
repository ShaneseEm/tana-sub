#!/usr/bin/env bash
# Products and plans (SRS PRJ, PLN; spike test 5; acceptance 1 and 9).
#   A. an admin creates a new product with its own plans, entirely through the admin API
#   B. each product's key sees only that product's plans; invoices carry the product's own numbers
#   C. a price change applies to new buyers; existing subscribers keep their price at renewal
#   D. a retired plan cannot be bought
#   E. a credit note with refund returns the money and the customer owes nothing
# Needs Kill Bill in test mode, platform-db and the gateway.
# WARNING: part C moves Kill Bill's clock forward 31 days, then resets it to the real time.
set -euo pipefail
cd "$(dirname "$0")/.."
KB=${KB_URL:-http://127.0.0.1:8080}/1.0/kb
GW=${GW_URL:-http://127.0.0.1:8000}
T=$(date +%s); PID="sc$(printf '%x' "$T")"   # short and unique, so its invoice code is unique too
json() { grep -o "\"$1\":\"[^\"]*\"" | head -1 | cut -d'"' -f4 || true; }
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
Q() { docker compose exec -T platform-db psql -U postgres -d platform -At -c "$1" | tr -d '\r'; }

# Staff sign-in needs 2FA and some actions a second person: scripts/admin-cli.mjs provides two QA admins.
read -r TOK TOK2 < <(GW_URL=$GW node scripts/admin-cli.mjs tokens) || true
export TOK TOK2
[ -n "$TOK" ] || { echo "could not sign in to the gateway"; exit 1; }
ADM=(-H "Authorization: Bearer $TOK" -H "Content-Type: application/json")

echo "== A. create product '$PID' with its own plans"
echo "   create product: HTTP $(code "${ADM[@]}" -d "{\"id\":\"$PID\",\"name\":\"Vulnerability Scanner\",\"sellerTin\":\"0000000000\",\"internal\":true}" "$GW/admin/api/projects")"
echo "   same id again:  HTTP $(code "${ADM[@]}" -d "{\"id\":\"$PID\",\"name\":\"Vulnerability Scanner\",\"sellerTin\":\"0000000000\"}" "$GW/admin/api/projects")  (409 expected)"
echo "   bad id:         HTTP $(code "${ADM[@]}" -d '{"id":"Bad Id!","name":"x y","sellerTin":"0000000000"}' "$GW/admin/api/projects")  (400 expected)"
echo "   plan scan-monthly 500:  HTTP $(code "${ADM[@]}" -d '{"planId":"scan-monthly","product":"Scanner","billingPeriod":"MONTHLY","price":500,"trialDays":0}' "$GW/admin/api/plans?project=$PID")"
echo "   plan scan-annual 5000:  HTTP $(code "${ADM[@]}" -d '{"planId":"scan-annual","product":"Scanner","billingPeriod":"ANNUAL","price":5000,"trialDays":0}' "$GW/admin/api/plans?project=$PID")"
echo "   duplicate plan id:      HTTP $(code "${ADM[@]}" -d '{"planId":"scan-monthly","product":"Scanner","billingPeriod":"MONTHLY","price":1,"trialDays":0}' "$GW/admin/api/plans?project=$PID")  (409 expected)"
echo "   negative price:         HTTP $(code "${ADM[@]}" -d '{"planId":"bad-plan","product":"Scanner","billingPeriod":"MONTHLY","price":-5,"trialDays":0}' "$GW/admin/api/plans?project=$PID")  (400 expected)"

echo "== B. separation between products"
KEY=$(GW_URL=$GW node scripts/admin-cli.mjs key "$PID" scanner-backend)
OLD=$(GW_URL=$GW node scripts/admin-cli.mjs key insa-demo demo-backend)
plans_of() { curl -s -H "X-API-Key: $1" "$GW/v1/plans" | grep -o '"plan":"[^"]*"' | cut -d'"' -f4 | tr '\n' ' '; }
echo "   new product's key sees:  $(plans_of "$KEY")"
echo "   demo product's key sees: $(plans_of "$OLD")"
echo "   demo key asking for the new product: HTTP $(code -H "X-API-Key: $OLD" -H "X-Project: $PID" "$GW/v1/plans")  (403 expected)"
echo "   demo key buying the new product's plan: HTTP $(code -H "X-API-Key: $OLD" -H "Content-Type: application/json" -d '{"customerId":"00000000-0000-0000-0000-000000000000","planName":"scan-monthly"}' "$GW/v1/subscriptions")"

kh=(-H "X-API-Key: $KEY" -H "Content-Type: application/json")
events_of() { Q "SELECT coalesce(string_agg(type || coalesce('(' || (payload->>'number') || ')', ''), ' ' ORDER BY seq), '') FROM events WHERE payload->>'customerId' = '$1'"; }
wait_event() { for _ in $(seq 1 "${3:-30}"); do events_of "$1" | grep -q "$2" && return 0; sleep 1; done; return 0; }
# The test plays the payment provider, so it talks to Kill Bill directly for the payment method and the payment
# notification. That needs the new tenant's secret, read (decrypted) from the gateway's project file.
# Products live in the platform database now (decrypted with DATA_KEY, as the gateway does).
TENANT_SECRET=$(cd gateway && npx tsx -e 'import {Pool} from "pg"; import {loadProjects} from "./src/projects"; const pool = new Pool({ connectionString: process.env.DATABASE_URL ?? "postgres://postgres:platform@127.0.0.1:5433/platform" }); loadProjects(pool, {}).then((p) => { console.log(p[process.argv[1]].kbTenantSecret); return pool.end(); })' "$PID")
H=(-u admin:password -H "X-Killbill-ApiKey: $PID" -H "X-Killbill-ApiSecret: $TENANT_SECRET" -H "X-Killbill-CreatedBy: products-test")
buy() { # $1 label, $2 plan -> customer id
  local cid
  cid=$(curl -s "${kh[@]}" -d "{\"externalKey\":\"$1-$T\",\"name\":\"$1 buyer\",\"email\":\"b@example.et\",\"tin\":\"0012312312\"}" "$GW/v1/customers" | json id)
  curl -s -o /dev/null "${H[@]}" -H "Content-Type: application/json" -d '{"pluginName":"insa-pending-pay","pluginInfo":{}}' "$KB/accounts/$cid/paymentMethods?isDefault=true"
  curl -s -o /dev/null "${kh[@]}" -d "{\"customerId\":\"$cid\",\"planName\":\"$2\"}" "$GW/v1/subscriptions"
  echo "$cid"
}
pay() { # $1 customer, $2 amount
  local tx sig
  for _ in $(seq 1 "${3:-15}"); do
    tx=$(curl -s "${H[@]}" "$KB/accounts/$1/payments" | tr '{' '\n' | grep '"status":"PENDING"' | grep -oE '"transactionId":"[^"]*"' | head -1 | cut -d'"' -f4 || true)
    [ -n "$tx" ] && break; sleep 1
  done
  [ -n "$tx" ] || { echo "   (no pending payment for $1)"; return 0; }
  sig=$(printf '%s' "$tx|$2|ETB|SUCCESS" | openssl dgst -sha256 -hmac "${NOTIFY_SECRET:-dev-secret}" | awk '{print $NF}')
  curl -s -o /dev/null "${H[@]}" -H "Content-Type: text/plain" -d "kbTransactionId=$tx&amount=$2&currency=ETB&status=SUCCESS&sig=$sig" "$KB/paymentGateways/notification/insa-pending-pay"
}
totals() { Q "SELECT string_agg(kind || ' ' || number || ' ' || (total_minor/100)::text, ', ' ORDER BY issued_at, seq) FROM legal_invoices WHERE kb_account_id = '$1' AND kind <> 'proforma'"; }

echo "== C. price change: 500 -> 800 for new buyers only"
A=$(buy early scan-monthly); pay "$A" 500.00; wait_event "$A" subscription.activated
echo "   early buyer (bought at 500): $(events_of "$A")"
echo "   change price to 800 (done at once): $(curl -s "${ADM[@]}" -d '{"price":800,"reason":"products-test: price change"}' "$GW/admin/api/plans/scan-monthly/price?project=$PID" | json status)"
echo "   plan list now shows: $(curl -s -H "X-API-Key: $KEY" "$GW/v1/plans" | grep -oE '"plan":"scan-monthly"[^}]*"price":[0-9.]+' | grep -oE '"price":[0-9.]+')"
B=$(buy late scan-monthly); pay "$B" 800.00; wait_event "$B" subscription.activated
echo "   late buyer first invoice:  $(totals "$B")"
curl -s -o /dev/null -X PUT "${H[@]}" "$KB/test/clock?days=31&timeoutSec=30"; sleep 8
# After a 31-day jump Kill Bill has every account to catch up on, so the renewal payment can take a while to appear.
pay "$A" 500.00 120; pay "$B" 800.00 120; wait_event "$A" subscription.renewed 60; wait_event "$B" subscription.renewed 60
echo "   after one month, early buyer: $(totals "$A")"
echo "   after one month, late buyer:  $(totals "$B")"

echo "== D. retired plan"
echo "   retire scan-annual: HTTP $(code "${ADM[@]}" -d '{"retired":true}' "$GW/admin/api/plans/scan-annual/retire?project=$PID")"
echo "   plans offered now: $(plans_of "$KEY")"
C=$(curl -s "${kh[@]}" -d "{\"externalKey\":\"ret-$T\",\"name\":\"ret buyer\",\"email\":\"r@example.et\"}" "$GW/v1/customers" | json id)
echo "   buying the retired plan: HTTP $(code "${kh[@]}" -d "{\"customerId\":\"$C\",\"planName\":\"scan-annual\"}" "$GW/v1/subscriptions")  (400 expected)"

echo "== E. credit note with refund"
INVID=$(Q "SELECT id FROM legal_invoices WHERE kb_account_id = '$B' AND kind = 'tax' ORDER BY issued_at LIMIT 1")
bal() { curl -s "${H[@]}" "$KB/accounts/$B?accountWithBalance=true" | grep -oE '"accountBalance":[-0-9.]+' | cut -d: -f2; }
refunded() { curl -s "${H[@]}" "$KB/accounts/$B/payments" | grep -oE '"refundedAmount":[0-9.]+' | cut -d: -f2 | tr '\n' ' '; }
echo "   before: balance owed $(bal), refunded per payment: $(refunded)"
echo "   credit note + refund (done at once): $(curl -s "${ADM[@]}" -d '{"reason":"Customer cancelled within the refund window (test)","refund":true}' "$GW/admin/api/invoices/$INVID/credit-note?project=$PID" | grep -oE '"creditNote":"[^"]*"|"refunded":[0-9.]+' | tr '\n' ' ')"
sleep 3
echo "   after:  balance owed $(bal), refunded per payment: $(refunded)"
echo "   second refund attempt: HTTP $(code "${ADM[@]}" -d '{"reason":"trying again on the same invoice","refund":true}' "$GW/admin/api/invoices/$INVID/credit-note?project=$PID")  (409 expected)"

echo "== F. data at rest"
echo "   buyer TINs stored in plain text: $(Q "SELECT count(*) FROM legal_invoices WHERE buyer_tin IS NOT NULL AND buyer_tin NOT LIKE 'enc:v1:%'")  encrypted: $(Q "SELECT count(*) FROM legal_invoices WHERE buyer_tin LIKE 'enc:v1:%'")"
echo "   invoice numbers of this product: $(Q "SELECT string_agg(number, ' ' ORDER BY issued_at, seq) FROM (SELECT * FROM legal_invoices WHERE project_id = '$PID' ORDER BY issued_at LIMIT 3) x") ..."
echo "   numbering gaps or duplicates: $(Q "SELECT count(*) FROM (SELECT series_id FROM legal_invoices GROUP BY series_id HAVING count(*) <> max(seq) OR min(seq) <> 1) g")"

echo "--- resetting Kill Bill clock to real time"
curl -s -X POST "${H[@]}" "$KB/test/clock" | grep -oE '"localDate":"[^"]*"'
