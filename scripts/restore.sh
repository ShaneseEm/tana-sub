#!/usr/bin/env bash
# REAL RESTORE: replaces ALL data of this Birtu Bill server with a backup made by scripts/backup.sh.
# Use only after losing data or a server. Practise with scripts/restore-test.sh first (it touches nothing).
#
#   scripts/restore.sh <backup folder> --yes-replace-all-data
#
# Before: stop the gateway (docker compose stop gateway, or Ctrl+C a gateway started by hand) and put the same .env
# back that the backed-up server used (same DATA_KEY, or encrypted values cannot be read).
# It stops Kill Bill and both Kaui sites, replaces the platform, Kill Bill and Kaui databases, starts them again and
# compares the row counts with the backup's manifest.
set -euo pipefail
export MSYS_NO_PATHCONV=1
cd "$(dirname "$0")/.."
dir="${1:-}"
[ -n "$dir" ] && [ -f "$dir/manifest.txt" ] || { echo "usage: scripts/restore.sh <backup folder> --yes-replace-all-data"; exit 2; }
[ "${2:-}" = "--yes-replace-all-data" ] || { echo "This replaces ALL current data with $dir. Add --yes-replace-all-data to go ahead."; exit 2; }
setting() { [ -f .env ] && grep -E "^$1=" .env | tail -1 | cut -d= -f2- | sed -E 's/^["'\'']|["'\'']$//g' || true; }
KBP="$(setting KB_DB_PASSWORD)"; KBP="${KBP:-killbill}"
say() { echo "$(date -u +%FT%TZ) restore: $*"; }

(cd "$dir" && sha256sum -c --quiet SHA256SUMS) || { say "the backup files are damaged (checksums): stopped, nothing changed"; exit 1; }
if curl -s -m 2 -o /dev/null http://127.0.0.1:8000/health; then say "a gateway still answers on port 8000: stop it first. Nothing changed."; exit 1; fi

say "stopping Kill Bill and Kaui"
docker compose stop gateway kaui kaui-teams killbill > /dev/null 2>&1 || true

say "platform database"
docker compose exec -T platform-db psql -U postgres -v ON_ERROR_STOP=1 -q -c "DROP DATABASE IF EXISTS platform WITH (FORCE)" -c "CREATE DATABASE platform"
docker compose exec -T platform-db pg_restore -U postgres -d platform --no-owner --exit-on-error < "$dir/platform.pgdump"

say "Kill Bill and Kaui databases"
docker compose exec -T -e MYSQL_PWD="$KBP" killbill-db mariadb -uroot -e "DROP DATABASE IF EXISTS killbill; DROP DATABASE IF EXISTS kaui;"
zcat "$dir/killbill-kaui.sql.gz" | docker compose exec -T -e MYSQL_PWD="$KBP" killbill-db mariadb -uroot

say "starting Kill Bill and Kaui (start the gateway yourself afterwards)"
docker compose up -d killbill kaui kaui-teams > /dev/null 2>&1

fail=0; checked=0
while IFS='=' read -r name want; do
  [ "$name" = "taken_utc" ] && continue
  if [[ "$name" == platform.* ]]; then got=$(docker compose exec -T platform-db psql -U postgres -d platform -tAc "SELECT count(*) FROM ${name#platform.}" < /dev/null 2>/dev/null || echo missing)
  else got=$(docker compose exec -T -e MYSQL_PWD="$KBP" killbill-db mariadb -uroot -N -e "SELECT count(*) FROM $name" < /dev/null 2>/dev/null || echo missing); fi
  checked=$((checked + 1))
  if [ "$got" = "$want" ]; then echo "  ok   $name: $got"; else echo "  DIFF $name: backup $want, now $got"; fail=1; fi
done < "$dir/manifest.txt"
# Every line of the manifest must have been compared (a command that reads stdin inside the loop would skip lines).
[ "$checked" -eq "$(grep -vc '^taken_utc=' "$dir/manifest.txt")" ] || { say "only $checked tables were compared"; fail=1; }
[ $fail = 0 ] && say "done: data is as of $(grep taken_utc "$dir/manifest.txt" | cut -d= -f2). Start the gateway, then check Kaui > INSA > Audit log > Verify." \
  || { say "finished WITH DIFFERENCES (see above)"; exit 1; }
