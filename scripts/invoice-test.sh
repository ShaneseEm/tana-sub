#!/usr/bin/env bash
# Spike test 4 / acceptance 7: legal invoices.
#  - numbering stays gap-free and duplicate-free when many invoices are issued at once
#  - the integrator API returns the invoice and its PDF
#  - issued invoices cannot be changed in the database
# Needs: Kill Bill, platform-db and the gateway running. Usage: bash scripts/invoice-test.sh
set -euo pipefail
cd "$(dirname "$0")/.."
KB=${KB_URL:-http://127.0.0.1:8080}/1.0/kb
GW=${GW_URL:-http://127.0.0.1:8000}
H=(-u admin:password -H "X-Killbill-ApiKey: insa" -H "X-Killbill-ApiSecret: insa-secret" -H "X-Killbill-CreatedBy: invoice-test" -H "Content-Type: application/json")
Q() { docker compose exec -T platform-db psql -U postgres -d platform -At -c "$1"; }
T=$(date +%s)

# Staff sign-in needs 2FA and some actions a second person: scripts/admin-cli.mjs provides two QA admins.
read -r TOK TOK2 < <(GW_URL=$GW node scripts/admin-cli.mjs tokens) || true
export TOK TOK2
[ -n "$TOK" ] || { echo "could not sign in to the gateway"; exit 1; }

echo "== 1. eight customers buy at the same moment, while four refreshes run in parallel"
BEFORE=$(Q "SELECT count(*) FROM legal_invoices")
buy() {
  local loc aid
  loc=$(curl -si "${H[@]}" -d "{\"name\":\"Load Test $1\",\"email\":\"l@example.et\",\"currency\":\"ETB\",\"externalKey\":\"load-$1-$T\"}" "$KB/accounts" | tr -d '\r' | awk 'tolower($1)=="location:"{print $2}')
  aid=${loc##*/}
  curl -s -o /dev/null "${H[@]}" -d "{\"accountId\":\"$aid\",\"planName\":\"pro-annual\"}" "$KB/subscriptions?callCompletion=true&callTimeoutSec=20"
}
for i in 1 2 3 4 5 6 7 8; do buy "$i" & done
for i in 1 2 3 4; do curl -s -o /dev/null -H "Authorization: Bearer $TOK" "$GW/admin/api/invoices?sync=1" & done
wait
curl -s -o /dev/null -H "Authorization: Bearer $TOK" "$GW/admin/api/invoices?sync=1"
AFTER=$(Q "SELECT count(*) FROM legal_invoices")
echo "   documents: $BEFORE -> $AFTER (expected +8)"
echo "   duplicate numbers: $(Q "SELECT count(*) FROM (SELECT number FROM legal_invoices GROUP BY number HAVING count(*) > 1) d")"
echo "   series with gaps:  $(Q "SELECT count(*) FROM (SELECT series_id FROM legal_invoices GROUP BY series_id HAVING count(*) <> max(seq) OR min(seq) <> 1) g")"
echo "   Kill Bill invoices with two proformas: $(Q "SELECT count(*) FROM (SELECT kb_invoice_id FROM legal_invoices WHERE kind='proforma' GROUP BY kb_invoice_id HAVING count(*) > 1) d")"
echo "   unbalanced ledger transactions: $(Q "SELECT count(*) FROM (SELECT txn_id FROM ledger_entries GROUP BY txn_id HAVING sum(debit_minor) <> sum(credit_minor)) u")"

echo "== 2. integrator API"
KEY=$(GW_URL=$GW node scripts/admin-cli.mjs key insa-demo invoice-test)
CID=$(curl -s -H "X-API-Key: $KEY" -H "Content-Type: application/json" -d "{\"externalKey\":\"inv-$T\",\"name\":\"Invoice Test PLC\",\"email\":\"i@example.et\",\"tin\":\"0099887766\"}" "$GW/v1/customers" | grep -o '"id":"[^"]*"' | cut -d'"' -f4)
curl -s -o /dev/null -H "X-API-Key: $KEY" -H "Content-Type: application/json" -d "{\"customerId\":\"$CID\",\"planName\":\"pro-annual\"}" "$GW/v1/subscriptions"
KBINV=""
for _ in $(seq 1 20); do
  KBINV=$(curl -s "${H[@]}" "$KB/accounts/$CID/invoices" | grep -o '"invoiceId":"[^"]*"' | head -1 | cut -d'"' -f4 || true)
  [ -n "$KBINV" ] && break; sleep 1
done
curl -s -H "X-API-Key: $KEY" "$GW/v1/invoices/$KBINV" | grep -oE '"(number|kind|totalMinor|vatMinor|buyerTin|sellerTin)":"[^"]*"' | tr '\n' ' '; echo
curl -s -o /dev/null -w "   PDF: HTTP %{http_code} %{content_type} %{size_download} bytes\n" -H "X-API-Key: $KEY" "$GW/v1/invoices/$KBINV/pdf"
curl -s -o /dev/null -w "   without key: HTTP %{http_code}\n" "$GW/v1/invoices/$KBINV"
curl -s -o /dev/null -w "   unknown invoice: HTTP %{http_code}\n" -H "X-API-Key: $KEY" "$GW/v1/invoices/00000000-0000-0000-0000-000000000000"
OTHER=$(Q "SELECT kb_invoice_id FROM legal_invoices WHERE kb_account_id <> '$CID' ORDER BY issued_at DESC LIMIT 1" | tr -d '\r')
curl -s -o /dev/null -w "   another customer's invoice: HTTP %{http_code} (404 expected)\n" -H "X-API-Key: $KEY" "$GW/v1/invoices/$OTHER"

echo "== 3. issued documents cannot be changed"
{ Q "UPDATE legal_invoices SET total_minor = 1" 2>&1 || true; } | head -1 | sed 's/^/   update: /'
{ Q "DELETE FROM legal_invoices" 2>&1 || true; } | head -1 | sed 's/^/   delete: /'
echo "   documents still present: $(Q "SELECT count(*) FROM legal_invoices")"
