#!/usr/bin/env bash
# Spike test 3: an unpaid invoice moves the account through the grace stages on schedule,
# and paying while suspended restores service. Needs KILLBILL_SERVER_TEST_MODE=true (dev only).
# WARNING: moves Kill Bill's clock forward 31 days, then resets it to the real time.
set -euo pipefail
KB=${KB_URL:-http://127.0.0.1:8080}/1.0/kb
SECRET=${NOTIFY_SECRET:-dev-secret}
A=(-u admin:password -H "X-Killbill-ApiKey: insa" -H "X-Killbill-ApiSecret: insa-secret" -H "X-Killbill-CreatedBy: grace-test")
H=("${A[@]}" -H "Content-Type: application/json")
T=$(date +%s)

mk() { # $1 = external key suffix -> prints account id
  local loc
  loc=$(curl -si "${H[@]}" -d "{\"name\":\"Grace Test $1\",\"email\":\"g@example.et\",\"currency\":\"ETB\",\"externalKey\":\"grace-$1-$T\"}" "$KB/accounts" | tr -d '\r' | awk 'tolower($1)=="location:"{print $2}')
  echo "${loc##*/}"
}
stage() { curl -s "${A[@]}" "$KB/accounts/$1/overdue" | grep -oE '"name":"[^"]*"' | cut -d'"' -f4 | sed 's/__KILLBILL__CLEAR__OVERDUE_STATE__/CLEAR/'; }
substate() { curl -s "${A[@]}" "$KB/accounts/$1/bundles" | grep -oE '"state":"[^"]*"' | head -1 | cut -d'"' -f4; }
advance() { curl -s -o /dev/null -X PUT "${A[@]}" "$KB/test/clock?days=$1&timeoutSec=30"; sleep 6; }
report() { printf '   day %-3s unpaid: %-10s (subscription %s)   pays-later: %s\n' "$1" "$(stage "$UNPAID")" "$(substate "$UNPAID")" "$(stage "$PAYER")"; }

UNPAID=$(mk unpaid); PAYER=$(mk payer)
for a in "$UNPAID" "$PAYER"; do
  curl -s -o /dev/null "${H[@]}" -d "{\"accountId\":\"$a\",\"planName\":\"pro-annual\"}" "$KB/subscriptions?callCompletion=true&callTimeoutSec=20"
done
echo "two accounts bought pro-annual (15,000 ETB) with no payment"
echo "expected: day 1 GRACE, day 7 LIMITED, day 14 SUSPENDED, day 30 CANCELLED"
report 0
advance 2;  report 2
advance 6;  report 8
advance 7;  report 15

echo "--- 'pays-later' account now pays its invoice through the payment plugin"
curl -s -o /dev/null "${H[@]}" -d '{"pluginName":"insa-pending-pay","pluginInfo":{}}' "$KB/accounts/$PAYER/paymentMethods?isDefault=true&payAllUnpaidInvoices=true"
sleep 3
TX=$(curl -s "${A[@]}" "$KB/accounts/$PAYER/payments" | grep -oE '"transactionId":"[^"]*"' | head -1 | cut -d'"' -f4)
if [ -z "$TX" ]; then echo "   no payment transaction was created"; else
  SIG=$(printf '%s' "$TX|15000.00|ETB|SUCCESS" | openssl dgst -sha256 -hmac "$SECRET" | awk '{print $NF}')
  curl -s -o /dev/null -w "   notification -> HTTP %{http_code}\n" "${A[@]}" -H "Content-Type: text/plain" \
    -d "kbTransactionId=$TX&amount=15000.00&currency=ETB&status=SUCCESS&sig=$SIG" "$KB/paymentGateways/notification/insa-pending-pay"
  sleep 6
fi
report 15

advance 16; report 31

echo "--- resetting Kill Bill clock to real time"
curl -s -X POST "${A[@]}" "$KB/test/clock" | grep -oE '"localDate":"[^"]*"'
