#!/usr/bin/env bash
# Phase 0 spike: bootstrap a Kill Bill tenant ("project"), upload catalog + overdue config,
# create a customer and a subscription. Run after `docker compose up -d killbill kaui`.
set -euo pipefail

KB=${KB_URL:-http://127.0.0.1:8080}
AUTH="admin:password"
TENANT_KEY=${1:-insa}
TENANT_SECRET=${2:-insa-secret}
H=(-u "$AUTH" -H "X-Killbill-ApiKey: $TENANT_KEY" -H "X-Killbill-ApiSecret: $TENANT_SECRET" -H "X-Killbill-CreatedBy: spike")

echo "== waiting for Kill Bill"
until curl -sf "$KB/1.0/healthcheck" >/dev/null; do sleep 3; done

echo "== 1. create tenant (one tenant per INSA project => data isolation, PRJ-3)"
curl -s -o /dev/null -w "tenant: HTTP %{http_code}\n" -u "$AUTH" \
  -H "X-Killbill-CreatedBy: spike" -H "Content-Type: application/json" \
  -d "{\"apiKey\":\"$TENANT_KEY\",\"apiSecret\":\"$TENANT_SECRET\"}" "$KB/1.0/kb/tenants"

echo "== 2. upload catalog (needs ETB currency support - spike test #5)"
curl -s -o /dev/null -w "catalog: HTTP %{http_code}\n" "${H[@]}" \
  -H "Content-Type: text/xml" --data-binary @killbill/catalog.xml "$KB/1.0/kb/catalog/xml"

echo "== 3. upload overdue (grace) config - spike test #3"
curl -s -o /dev/null -w "overdue: HTTP %{http_code}\n" "${H[@]}" \
  -H "Content-Type: text/xml" --data-binary @killbill/overdue.xml "$KB/1.0/kb/overdue"

echo "== 3b. tell Kill Bill to push invoice and payment events to the gateway (auto-issues legal invoices)"
curl -s -o /dev/null -w "event callback: HTTP %{http_code}\n" -X POST "${H[@]}" \
  "$KB/1.0/kb/tenants/registerNotificationCallback?cb=http://host.docker.internal:8000/internal/kb-events/${PROJECT_ID:-insa-demo}/${KB_EVENT_SECRET:-dev-event-secret}"

echo "== 4. create customer"
ACCOUNT_ID=$(curl -s "${H[@]}" "$KB/1.0/kb/accounts?externalKey=cust-001" | grep -o '"accountId":"[^"]*"' | head -1 | cut -d'"' -f4 || true)
if [ -z "$ACCOUNT_ID" ]; then
  LOC=$(curl -si "${H[@]}" -H "Content-Type: application/json"     -d '{"name":"Test Customer","email":"test@example.et","currency":"ETB","externalKey":"cust-001","locale":"en_US"}'     "$KB/1.0/kb/accounts" | tr -d '
' | awk 'tolower($1)=="location:"{print $2}')
  ACCOUNT_ID=${LOC##*/}
fi
echo "account: $ACCOUNT_ID"

echo "== 5. create subscription (pro-monthly, 14-day trial)"
curl -si "${H[@]}" -H "Content-Type: application/json" \
  -d "{\"accountId\":\"$ACCOUNT_ID\",\"planName\":\"pro-monthly\"}" \
  "$KB/1.0/kb/subscriptions" | head -n 1

echo "== 6. current catalog plans"
curl -s "${H[@]}" -H "Accept: application/json" "$KB/1.0/kb/catalog/availableBasePlans?accountId=$ACCOUNT_ID" | grep -o '"plan":"[^"]*"' | sort -u

echo "== done. Kaui admin UI: http://127.0.0.1:9090 (admin/password)"
echo "To test grace stages: advance the clock (test mode only):"
echo "  curl -u $AUTH -X POST \"$KB/1.0/kb/test/clock?days=45\" -H 'X-Killbill-CreatedBy: spike' ..."
