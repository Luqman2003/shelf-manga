#!/usr/bin/env bash
# shelf-manga — bring it up beside shelf-server.
set -euo pipefail
cd "$(dirname "$0")"

[[ -f .env ]] || { cp .env.example .env; echo "wrote .env — set SHELF_DATA and ADMIN_PASSWORD, then run this again"; exit 1; }

# shellcheck source=/dev/null
set -a; . ./.env; set +a

: "${SHELF_DATA:?set SHELF_DATA in .env}"
: "${ADMIN_PASSWORD:?set ADMIN_PASSWORD in .env}"

[[ -d "$SHELF_DATA" ]] || { echo "SHELF_DATA does not exist: $SHELF_DATA" >&2; exit 1; }

docker network inspect "${SHELF_NETWORK:-shelf}" >/dev/null 2>&1 \
  || { echo "the '${SHELF_NETWORK:-shelf}' network is missing — start shelf-server first" >&2; exit 1; }

docker compose up -d --build
echo
echo "up. route it in your shelf-server Caddyfile:"
echo "    handle /manga* { reverse_proxy manga:3002 }"
