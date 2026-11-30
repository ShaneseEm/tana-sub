#!/usr/bin/env bash
# Practises the REAL restore (scripts/restore.sh) on a throwaway copy of the stack ("birtu-drill": own containers and
# volumes, no ports), never on the real data. Then removes the copy.   scripts/restore-drill.sh [backup folder]
set -euo pipefail
export MSYS_NO_PATHCONV=1
cd "$(dirname "$0")/.."
dir="${1:-$(ls -1d backups/db/20*Z 2>/dev/null | sort | tail -1)}"
export COMPOSE_PROJECT_NAME=birtu-drill COMPOSE_PATH_SEPARATOR=: COMPOSE_FILE=docker-compose.yml:scripts/drill/compose.drill.yml
trap 'docker compose down -v --remove-orphans > /dev/null 2>&1 || true' EXIT
echo "drill: empty practice databases"
docker compose up -d platform-db killbill-db > /dev/null
for _ in $(seq 1 90); do docker compose logs killbill-db 2>&1 | grep -q "MariaDB init process done" && docker compose logs platform-db 2>&1 | grep -q "PostgreSQL init process complete" && break; sleep 2; done
for _ in $(seq 1 30); do docker compose exec -T platform-db pg_isready -U postgres > /dev/null 2>&1 && break; sleep 2; done
echo "drill: restoring $dir into the practice copy"
scripts/restore.sh "$dir" --yes-replace-all-data
echo "RESTORE DRILL PASSED"
