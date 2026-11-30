#!/usr/bin/env bash
# Spike test 2: redirect-style payment. Purchase goes PENDING; only a correctly signed notification with the right
# amount makes it paid; duplicates and late FAILED notifications change nothing.
set -euo pipefail
KB=${KB_URL:-http://127.0.0.1:8080}/1.0/kb
SECRET=${NOTIFY_SECRET:-dev-secret}
A=(-u admin:password -H "X-Killbill-ApiKey: insa" -H "X-Killbill-ApiSecret: insa-secret" -H "X-Killbill-CreatedBy: pay-test")
H=("${A[@]}" -H "Content-Type: application/json")
EXT="pay-$(date +%s)"

AID=$(curl -si "${H[@]}" -d "{\"name\":\"Pay Test\",\"email\":\"p@example.et\",\"currency\":\"ETB\",\"externalKey\":\"$EXT\"}" "$KB/accounts" | tr -d '\r' | awk 'tolower($1)=="location:"{print $2}')
AID=${AID##*/}; echo "account $AID"
curl -s -o /dev/null -w "payment method (insa-pending-pay): HTTP %{http_code}\n" "${H[@]}" -d '{"pluginName":"insa-pending-pay","pluginInfo":{}}' "$KB/accounts/$AID/paymentMethods?isDefault=true"
curl -s -o /dev/null -w "subscription pro-annual (15,000 ETB): HTTP %{http_code}\n" "${H[@]}" -d "{\"accountId\":\"$AID\",\"planName\":\"pro-annual\"}" "$KB/subscriptions?callCompletion=true&callTimeoutSec=20"

show() {
  printf '   balance owed: '; curl -s "${H[@]}" "$KB/accounts/$AID?accountWithBalance=true" | grep -oE '"accountBalance":[-0-9.]+' | cut -d: -f2
  printf '   transactions: '; curl -s "${H[@]}" "$KB/accounts/$AID/payments" | grep -oE '"(transactionType|amount|status)":"?[^,"]*"?' | tr '\n' ' '; echo
}
sig() { printf '%s' "$1" | openssl dgst -sha256 -hmac "$SECRET" | awk '{print $NF}'; }
notify() { curl -s -o /dev/null -w "$1 -> HTTP %{http_code}\n" "${A[@]}" -H "Content-Type: text/plain" -d "$2" "$KB/paymentGateways/notification/insa-pending-pay"; }

sleep 2
echo "--- after purchase (expect PENDING, 15000 owed)"; show
TX=$(curl -s "${H[@]}" "$KB/accounts/$AID/payments" | grep -oE '"transactionId":"[^"]*"' | head -1 | cut -d'"' -f4)
[ -n "$TX" ] || { echo "no payment transaction was created"; exit 1; }

notify "forged signature  " "kbTransactionId=$TX&amount=15000.00&currency=ETB&status=SUCCESS&sig=deadbeef"
notify "wrong amount      " "kbTransactionId=$TX&amount=1.00&currency=ETB&status=SUCCESS&sig=$(sig "$TX|1.00|ETB|SUCCESS")"
echo "--- after bad notifications (expect still PENDING)"; show

GOOD="kbTransactionId=$TX&amount=15000.00&currency=ETB&status=SUCCESS&sig=$(sig "$TX|15000.00|ETB|SUCCESS")"
notify "valid notification" "$GOOD"
echo "--- after valid notification (expect SUCCESS, 0 owed)"; show

notify "duplicate         " "$GOOD"
notify "late FAILED       " "kbTransactionId=$TX&amount=15000.00&currency=ETB&status=FAILED&sig=$(sig "$TX|15000.00|ETB|FAILED")"
echo "--- after duplicate + late FAILED (expect unchanged: one SUCCESS, 0 owed)"; show
