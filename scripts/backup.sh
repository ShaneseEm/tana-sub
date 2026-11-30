#!/usr/bin/env bash
# Daily backup of everything Birtu Bill needs to come back after a lost server:
#   platform.pgdump        the platform database (invoices and VAT records, products, API keys, teams, webhooks,
#                          audit log, payments) - Postgres custom format
#   killbill-kaui.sql.gz   Kill Bill's database (accounts, subscriptions, Kill Bill invoices) and Kaui's settings
#   manifest.txt           row counts at backup time (scripts/restore-test.sh compares against them)
#   SHA256SUMS             checksums, to notice a damaged copy
# NOT included, on purpose: the .env file (passwords, DATA_KEY). Keep it in INSA's password vault: without DATA_KEY the
# encrypted columns in the backup cannot be read.
#
# Run from the project folder, every night (cron):   15 2 * * *  cd /srv/birtu-bill && scripts/backup.sh >> /var/log/birtu-backup.log 2>&1
# Settings from .env: BACKUP_DIR (default ./backups/db), BACKUP_KEEP_DAYS (default 30), KB_DB_PASSWORD.
# A backup appears in BACKUP_DIR only when it is complete (written to a temporary folder first).
set -euo pipefail
export MSYS_NO_PATHCONV=1   # Git Bash on Windows: keep paths inside containers as they are
cd "$(dirname "$0")/.."

# Read single values from .env without running it as a script (values may contain spaces or < >).
setting() { [ -f .env ] && grep -E "^$1=" .env | tail -1 | cut -d= -f2- | sed -E 's/^["'\'']|["'\'']$//g' || true; }
BACKUP_DIR="${BACKUP_DIR:-$(setting BACKUP_DIR)}"; BACKUP_DIR="${BACKUP_DIR:-./backups/db}"
KEEP="${BACKUP_KEEP_DAYS:-$(setting BACKUP_KEEP_DAYS)}"; KEEP="${KEEP:-30}"
KBP="$(setting KB_DB_PASSWORD)"; KBP="${KBP:-killbill}"

stamp="$(date -u +%Y-%m-%dT%H%M%SZ)"
mkdir -p "$BACKUP_DIR"
tmp="$BACKUP_DIR/.incomplete-$stamp"
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp"
say() { echo "$(date -u +%FT%TZ) backup: $*"; }
# Tells the gateway's health checks (Kaui > INSA > Health, alerts) how this run went.
beat() { docker compose exec -T platform-db psql -U postgres -d platform -q -c "CREATE TABLE IF NOT EXISTS ops_heartbeats (name text PRIMARY KEY, at timestamptz NOT NULL DEFAULT now(), ok boolean NOT NULL, detail jsonb NOT NULL DEFAULT '{}')"   -c "INSERT INTO ops_heartbeats (name, at, ok, detail) VALUES ('$1', now(), $2, '$3') ON CONFLICT (name) DO UPDATE SET at = now(), ok = EXCLUDED.ok, detail = EXCLUDED.detail" < /dev/null > /dev/null 2>&1 || true; }
trap 'rm -rf "$tmp"; beat backup false "{\"error\": \"backup stopped at line $LINENO\"}"' ERR

say "platform database"
docker compose exec -T platform-db pg_dump -U postgres -Fc platform > "$tmp/platform.pgdump"
docker compose exec -T platform-db pg_restore --list < "$tmp/platform.pgdump" > /dev/null   # the file can be read back

say "Kill Bill and Kaui databases"
docker compose exec -T -e MYSQL_PWD="$KBP" killbill-db mariadb-dump -uroot --single-transaction --routines --triggers --databases killbill kaui \
  | gzip > "$tmp/killbill-kaui.sql.gz"
gzip -t "$tmp/killbill-kaui.sql.gz"
zcat "$tmp/killbill-kaui.sql.gz" | tail -1 | grep -q "Dump completed" || { say "Kill Bill dump is incomplete"; exit 1; }

say "row counts"
pg() { docker compose exec -T platform-db psql -U postgres -d platform -tAc "$1"; }
kb() { docker compose exec -T -e MYSQL_PWD="$KBP" killbill-db mariadb -uroot -N -e "$1"; }
{
  echo "taken_utc=$stamp"
  for t in legal_invoices product_configs api_keys key_requests developers audit_log checkouts events; do
    echo "platform.$t=$(pg "SELECT count(*) FROM $t" 2>/dev/null || echo missing)"
  done
  for t in killbill.accounts killbill.subscriptions killbill.invoices killbill.tenants kaui.kaui_tenants kaui.kaui_allowed_users; do
    echo "$t=$(kb "SELECT count(*) FROM $t" 2>/dev/null || echo missing)"
  done
} > "$tmp/manifest.txt"
(cd "$tmp" && sha256sum platform.pgdump killbill-kaui.sql.gz manifest.txt > SHA256SUMS)

mv "$tmp" "$BACKUP_DIR/$stamp"
trap - EXIT ERR
size="$(du -sh "$BACKUP_DIR/$stamp" | cut -f1)"
say "done: $BACKUP_DIR/$stamp ($size)"
beat backup true "{\"folder\": \"$stamp\", \"size\": \"$size\"}"
# Free disk space: the backup disk and the server's own disk (where Docker keeps the databases).
# (Only a percentage from 0 to 100 is kept; anything else, e.g. from an unusual df, is reported as unknown.)
freePct() { local v; v="$(df -P "$1" 2>/dev/null | awk 'NR==2 { gsub("%","",$5); print 100-$5 }')"; [[ "$v" =~ ^[0-9]+$ ]] && [ "$v" -le 100 ] && echo "$v" || echo null; }
bf="$(freePct "$BACKUP_DIR")"; rf="$(freePct /var/lib/docker 2>/dev/null)"; [ "$rf" = null ] && rf="$(freePct /)"
beat disk true "{\"freePct\": $bf, \"rootFreePct\": $rf}"
if [ "$bf" != null ] && [ "$bf" -lt 10 ]; then say "WARNING: only ${bf}% free on the backup disk"; fi

# Keep the last $KEEP days (always at least the 3 newest backups).
ls -1d "$BACKUP_DIR"/20*Z 2>/dev/null | sort | head -n -3 | while read -r old; do
  if [ -n "$(find "$old" -maxdepth 0 -mtime +"$KEEP")" ]; then rm -rf "$old"; say "removed old backup $(basename "$old")"; fi
done
