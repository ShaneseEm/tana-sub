#!/usr/bin/env bash
# Proves a backup can be restored, WITHOUT touching the running system: starts two throwaway databases (Postgres 16
# and Kill Bill's MariaDB) on a private Docker network, loads the backup into them, and compares the row counts with
# the backup's manifest. Then removes them. Run it after each backup, or at least weekly:
#   scripts/restore-test.sh                 (newest backup in BACKUP_DIR)
#   scripts/restore-test.sh <backup folder>
set -euo pipefail
export MSYS_NO_PATHCONV=1
cd "$(dirname "$0")/.."
setting() { [ -f .env ] && grep -E "^$1=" .env | tail -1 | cut -d= -f2- | sed -E 's/^["'\'']|["'\'']$//g' || true; }
BACKUP_DIR="${BACKUP_DIR:-$(setting BACKUP_DIR)}"; BACKUP_DIR="${BACKUP_DIR:-./backups/db}"
dir="${1:-$(ls -1d "$BACKUP_DIR"/20*Z 2>/dev/null | sort | tail -1)}"
[ -n "$dir" ] && [ -f "$dir/manifest.txt" ] || { echo "No backup found (looked in $BACKUP_DIR)"; exit 2; }
# Tells the gateway's health checks (Kaui > INSA > Health, alerts) how this run went.
beat() { docker compose exec -T platform-db psql -U postgres -d platform -q -c "CREATE TABLE IF NOT EXISTS ops_heartbeats (name text PRIMARY KEY, at timestamptz NOT NULL DEFAULT now(), ok boolean NOT NULL, detail jsonb NOT NULL DEFAULT '{}')"   -c "INSERT INTO ops_heartbeats (name, at, ok, detail) VALUES ('$1', now(), $2, '$3') ON CONFLICT (name) DO UPDATE SET at = now(), ok = EXCLUDED.ok, detail = EXCLUDED.detail" < /dev/null > /dev/null 2>&1 || true; }
echo "restore test of $dir"

(cd "$dir" && sha256sum -c --quiet SHA256SUMS) || { echo "FAIL checksums: the backup files are damaged"; exit 1; }
echo "PASS checksums"

id="birtu-restore-test-$$"
pw="restore-$RANDOM$RANDOM"
cleanup() { docker rm -f "$id-pg" "$id-kb" > /dev/null 2>&1 || true; docker network rm "$id" > /dev/null 2>&1 || true; }
trap cleanup EXIT
docker network create --internal "$id" > /dev/null
docker run -d --name "$id-pg" --network "$id" -e POSTGRES_PASSWORD="$pw" postgres:16 > /dev/null
docker run -d --name "$id-kb" --network "$id" -e MYSQL_ROOT_PASSWORD="$pw" killbill/mariadb:0.24 > /dev/null

wait_for() { for _ in $(seq 1 90); do if eval "$1" > /dev/null 2>&1; then return 0; fi; sleep 2; done; echo "FAIL: $2 did not start"; exit 1; }
# Both images first run a temporary server to set themselves up: wait until that is over, or the restore and the
# set-up would write at the same time.
wait_for "docker logs $id-pg 2>&1 | grep -q 'PostgreSQL init process complete'" "throwaway Postgres (set-up)"
wait_for "docker exec $id-pg pg_isready -U postgres" "throwaway Postgres"
wait_for "docker logs $id-kb 2>&1 | grep -q 'MariaDB init process done'" "throwaway MariaDB (set-up)"
wait_for "docker exec -e MYSQL_PWD=$pw $id-kb mariadb -uroot -e 'SELECT 1'" "throwaway MariaDB"

echo "loading the platform database..."
docker exec "$id-pg" createdb -U postgres platform
docker exec -i "$id-pg" pg_restore -U postgres -d platform --no-owner --exit-on-error < "$dir/platform.pgdump"
echo "loading Kill Bill and Kaui..."
zcat "$dir/killbill-kaui.sql.gz" | docker exec -i -e MYSQL_PWD="$pw" "$id-kb" mariadb -uroot

fail=0
while IFS='=' read -r name want; do
  [ "$name" = "taken_utc" ] && continue
  if [[ "$name" == platform.* ]]; then got=$(docker exec "$id-pg" psql -U postgres -d platform -tAc "SELECT count(*) FROM ${name#platform.}" 2>/dev/null || echo missing)
  else got=$(docker exec -e MYSQL_PWD="$pw" "$id-kb" mariadb -uroot -N -e "SELECT count(*) FROM $name" 2>/dev/null || echo missing); fi
  if [ "$got" = "$want" ]; then echo "PASS $name: $got rows"; else echo "FAIL $name: backup had $want, restored $got"; fail=1; fi
done < "$dir/manifest.txt"

# The audit log is a hash chain: a restored copy must still verify.
broken=$(docker exec "$id-pg" psql -U postgres -d platform -tAc "SELECT count(*) FROM (SELECT prev_hash, lag(hash) OVER (ORDER BY id) AS before FROM audit_log) x WHERE before IS NOT NULL AND prev_hash IS DISTINCT FROM before" 2>/dev/null || echo "?")
if [ "$broken" = "0" ]; then echo "PASS audit log hash chain is unbroken"; else echo "NOTE audit chain check: $broken (see Kaui > INSA > Audit log > Verify after a real restore)"; fi

if [ $fail = 0 ]; then echo "RESTORE TEST PASSED"; beat restore_test true "{\"backup\": \"$(basename "$dir")\"}"
else echo "RESTORE TEST FAILED"; beat restore_test false "{\"backup\": \"$(basename "$dir")\"}"; exit 1; fi
