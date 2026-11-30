#!/usr/bin/env bash
# Rehearses the FIRST START of a new production server, on a throwaway copy of the stack ("birtu-fresh": own
# containers and empty volumes, no ports). Uses the production gateway image (NODE_ENV=production) with a generated
# .env (random passwords, Kill Bill test mode off) and checks:
#   - everything starts on empty databases; no products, keys, invoices or teams from anywhere else
#   - the first INSA admin is created; Kill Bill's default admin password no longer works, the new one does
#   - Kill Bill's test clock is off; the gateway REFUSES to start when Kill Bill runs in test mode
# Then removes the copy. Touches nothing of the running system.     scripts/fresh-start-check.sh
set -euo pipefail
export MSYS_NO_PATHCONV=1
cd "$(dirname "$0")/.."
export COMPOSE_PROJECT_NAME=birtu-fresh COMPOSE_PATH_SEPARATOR=: COMPOSE_FILE=docker-compose.yml:scripts/drill/compose.drill.yml
mkdir -p backups; work="$(mktemp -d ./backups/.fresh-check-XXXXXX)"; envf="$work/fresh.env"
trap 'docker compose --env-file "$envf" down -v --remove-orphans > /dev/null 2>&1 || true; rm -rf "$work"' EXIT
rnd() { node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"; }
sed -e "s|^KB_ADMIN_PASSWORD=.*|KB_ADMIN_PASSWORD=$(rnd)|; s|^KB_DB_PASSWORD=.*|KB_DB_PASSWORD=$(rnd)|; s|^PLATFORM_DB_PASSWORD=.*|PLATFORM_DB_PASSWORD=$(rnd)|" \
    -e "s|^ADMIN_PASSWORD=.*|ADMIN_PASSWORD=$(rnd)|; s|^DATA_KEY=.*|DATA_KEY=$(node -e "console.log(require('crypto').randomBytes(32).toString('base64'))")|; s|^KB_EVENT_SECRET=.*|KB_EVENT_SECRET=$(rnd)|" \
    -e "s|^SANDBOX_PROVIDER_SECRET=.*|SANDBOX_PROVIDER_SECRET=$(rnd)|; s|^KAUI_GATEWAY_SECRET=.*|KAUI_GATEWAY_SECRET=$(rnd)|; s|^BACKUP_DIR=.*|BACKUP_DIR=$work/b|; s|^HEALTH_TOKEN=.*|HEALTH_TOKEN=$(rnd)|; s|^SMTP_URL=.*|SMTP_URL=smtp://mail.invalid:25|" \
    .env.production.example > "$envf"
val() { grep -E "^$1=" "$envf" | cut -d= -f2-; }
dc() { docker compose --env-file "$envf" "$@"; }
fail=0
ok() { if [ "$1" = "1" ]; then echo "PASS $2"; else echo "FAIL $2${3:+  -> $3}"; fail=1; fi; }

node scripts/check-env.mjs "$envf" > /dev/null && ok 1 "the generated production .env passes check-env" || ok 0 "the generated production .env passes check-env"
echo "building the production gateway image..."
dc build gateway > /dev/null 2>&1
echo "starting a fresh stack (Kill Bill takes about 2 minutes)..."
dc up -d killbill-db platform-db killbill gateway > /dev/null 2>&1

# The gateway container has node: use it to call the gateway and Kill Bill from inside the private network.
call() { dc exec -T gateway node -e "fetch(process.argv[1],{headers:process.argv[2]?{Authorization:'Basic '+Buffer.from(process.argv[2]).toString('base64')}:{}}).then(async r=>{console.log(r.status+' '+(await r.text()).slice(0,200))}).catch(e=>console.log('000 '+e.message))" "$@" < /dev/null 2>/dev/null || echo "000 gateway not running"; }
up=0
for _ in $(seq 1 120); do
  if [ "$(dc ps gateway --format '{{.State}}' 2>/dev/null)" = "running" ] && call http://127.0.0.1:8000/health | grep -q '^200'; then up=1; break; fi
  # Until Kill Bill is up the gateway may stop: start it again (in production a restart policy does this).
  [ "$(dc ps -a gateway --format '{{.State}}' 2>/dev/null)" = "exited" ] && dc up -d gateway > /dev/null 2>&1
  sleep 5
done
errs=""; [ "$up" = 1 ] || errs="$(dc logs gateway 2>&1 | grep -a 'level.:50' | tail -2 | cut -c1-300)"
ok "$up" "the production gateway starts on empty databases" "$errs"

pg() { dc exec -T platform-db psql -U postgres -d platform -tAc "$1" < /dev/null 2>/dev/null; }
for t in product_configs api_keys legal_invoices developers key_requests; do
  n=$(pg "SELECT count(*) FROM $t"); ok $([ "$n" = "0" ] && echo 1 || echo 0) "clean start: $t is empty" "$n rows"
done
n=$(pg "SELECT count(*) FROM staff_users WHERE username = 'admin'"); ok $([ "$n" = "1" ] && echo 1 || echo 0) "the first INSA admin is created from ADMIN_USER / ADMIN_PASSWORD"
n=$(pg "SELECT count(*) FROM staff_users WHERE username <> 'admin'"); ok $([ "$n" = "0" ] && echo 1 || echo 0) "no demo staff exist" "$n"
env=$(dc exec -T gateway printenv NODE_ENV < /dev/null 2>/dev/null | tr -d '\r'); ok $([ "$env" = "production" ] && echo 1 || echo 0) "the gateway runs with NODE_ENV=production"

r=$(call http://killbill:8080/1.0/kb/security/permissions admin:password); ok $([[ "$r" == 401* ]] && echo 1 || echo 0) "Kill Bill's default admin password 'password' is refused" "$r"
r=$(call http://killbill:8080/1.0/kb/security/permissions "admin:$(val KB_ADMIN_PASSWORD)"); ok $([[ "$r" == 200* ]] && echo 1 || echo 0) "Kill Bill accepts the new admin password from .env" "$r"
r=$(call http://killbill:8080/1.0/kb/test/clock "admin:$(val KB_ADMIN_PASSWORD)"); ok $([[ "$r" != 200* ]] && echo 1 || echo 0) "Kill Bill's test clock is off" "$r"
# From another container (as the gateway connects; inside its own container Postgres trusts everyone).
dbtry() { dc exec -T gateway node -e "const {Pool}=require('pg');new Pool({connectionString:process.argv[1]}).query('SELECT 1').then(()=>{console.log('accepted');process.exit(0)},e=>{console.log('refused: '+e.message);process.exit(0)})" "$1" < /dev/null 2>/dev/null; }
r=$(dbtry "postgres://postgres:platform@platform-db:5432/platform"); ok $([[ "$r" == refused* ]] && echo 1 || echo 0) "the platform database refuses the development password 'platform'" "$r"
r=$(dbtry "postgres://postgres:$(val PLATFORM_DB_PASSWORD)@platform-db:5432/platform"); ok $([[ "$r" == accepted ]] && echo 1 || echo 0) "the platform database accepts the password from .env" "$r"

# A first product, as INSA > Products makes it (a Kill Bill tenant + an encrypted product row). Needed because the
# test-mode check uses a product's tenant; on a brand-new server it runs when the first product is created.
echo "adding a first product..."
TS="$(rnd)"
r=$(dc exec -T gateway node -e "
const P=process.argv[1], S=process.argv[2];
fetch('http://killbill:8080/1.0/kb/tenants',{method:'POST',headers:{Authorization:'Basic '+Buffer.from('admin:'+P).toString('base64'),'Content-Type':'application/json','X-Killbill-CreatedBy':'fresh-check'},body:JSON.stringify({apiKey:'freshcheck',apiSecret:S})})
.then(async r=>{ if(r.status!==201) throw new Error('tenant '+r.status);
  const {encrypt}=require('/app/dist/crypto'); const {Pool}=require('pg'); const pool=new Pool({connectionString:process.env.DATABASE_URL});
  const cfg={name:'Fresh Check',currency:'ETB',kbTenantKey:'freshcheck',kbTenantSecret:encrypt(S),kbCatalogName:'freshcheck',invoiceCode:'FRESH',sellerTin:'0011223344',internal:true};
  await pool.query('INSERT INTO product_configs (id,cfg) VALUES (\$1,\$2)',['freshcheck',JSON.stringify(cfg)]); await pool.end(); console.log('ok'); })
.catch(e=>console.log('failed '+e.message))" "$(val KB_ADMIN_PASSWORD)" "$TS" < /dev/null 2>&1 | tail -1)
ok $([ "$r" = "ok" ] && echo 1 || echo 0) "first product added" "$r"

gw_state() { # waits for the gateway to answer (started) or to log the test-mode refusal
  for _ in $(seq 1 36); do
    dc logs --since "$1" gateway 2>&1 | grep -aq "TEST MODE" && { echo refused; return; }
    call http://127.0.0.1:8000/health | grep -q '^200' && { echo started; return; }
    sleep 5
  done; echo "neither"; }
t0=$(date -u +%FT%TZ); dc restart gateway > /dev/null 2>&1
st=$(gw_state "$t0"); ok $([ "$st" = started ] && echo 1 || echo 0) "with a product and test mode OFF the production gateway starts" "$st"

echo "now Kill Bill in TEST MODE: the production gateway must refuse to start..."
sed -i 's|^KB_TEST_MODE=.*|KB_TEST_MODE=true|' "$envf"; dc up -d --force-recreate killbill > /dev/null 2>&1
for _ in $(seq 1 60); do call http://killbill:8080/1.0/kb/security/permissions "admin:$(val KB_ADMIN_PASSWORD)" | grep -q '^200' && break; sleep 5; done
t0=$(date -u +%FT%TZ); dc restart gateway > /dev/null 2>&1
st=$(gw_state "$t0"); ok $([ "$st" = refused ] && echo 1 || echo 0) "the gateway refuses to start while Kill Bill runs in test mode" "$st"

[ $fail = 0 ] && echo "FRESH START CHECK PASSED" || { echo "FRESH START CHECK FAILED"; exit 1; }
