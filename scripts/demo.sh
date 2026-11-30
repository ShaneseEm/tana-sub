#!/usr/bin/env bash
# End-to-end demo through the gateway (the only door integrators use):
#   API key -> plans -> customer -> subscription -> entitlements.
# Needs: Kill Bill up and scripts/spike.sh run once; gateway running on :8000.
# Usage: bash scripts/demo.sh <api-key>
set -euo pipefail
GW=${GW_URL:-http://127.0.0.1:8000}
KEY=${1:?usage: demo.sh <api-key>}
H=(-H "X-API-Key: $KEY" -H "Content-Type: application/json")
EXT="demo-$(date +%s)"

echo "== 0. no key -> rejected"
curl -s -o /dev/null -w "HTTP %{http_code}\n" "$GW/v1/plans"

echo "== 1. plans visible to this integrator"
curl -s "${H[@]}" "$GW/v1/plans" | grep -o '"plan":"[^"]*"' | sort -u

echo "== 2. create customer ($EXT) with TIN"
CID=$(curl -s "${H[@]}" -d "{\"externalKey\":\"$EXT\",\"name\":\"Demo Buyer PLC\",\"email\":\"buyer@example.et\",\"tin\":\"0012345678\"}" "$GW/v1/customers" | grep -o '"id":"[^"]*"' | cut -d'"' -f4)
echo "customer: $CID"

echo "== 3. buy pro-monthly"
SID=$(curl -s "${H[@]}" -d "{\"customerId\":\"$CID\",\"planName\":\"pro-monthly\"}" "$GW/v1/subscriptions" | grep -o '"id":"[^"]*"' | cut -d'"' -f4)
echo "subscription: $SID"

echo "== 4. subscription state"
curl -s "${H[@]}" "$GW/v1/subscriptions/$SID" | grep -oE '"(planName|state|phaseType|chargedThroughDate|billingStartDate)":"?[^,"]*"?'

echo "== 5. entitlements (what the customer may use right now)"
curl -s "${H[@]}" "$GW/v1/customers/$CID/entitlements"; echo

echo "== 6. key for a different project -> forbidden"
curl -s -o /dev/null -w "HTTP %{http_code}\n" "${H[@]}" -H "X-Project: some-other-project" "$GW/v1/plans"
