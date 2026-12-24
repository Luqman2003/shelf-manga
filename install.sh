#!/usr/bin/env bash
# shelf-manga — bring it up beside shelf-server.
#
#   ./install.sh ../shelf-server     read settings from a checkout
#   ./install.sh                     look in the usual places
#
# Idempotent: re-running keeps your existing .env.
set -euo pipefail
cd "$(dirname "$0")"

die() { echo "$*" >&2; exit 1; }

docker info >/dev/null 2>&1 || die \
  "Can't reach Docker. Check that it is running, then run this again.
On Linux, also check that your user is in the docker group."

# --- find shelf-server -------------------------------------------------

find_server() {
  local candidate
  for candidate in "${1:-}" ../shelf-server ../Shelf-server ~/shelf-server; do
    [ -n "$candidate" ] || continue
    [ -f "$candidate/.env" ] && [ -d "$candidate/data" ] && {
      (cd "$candidate" && pwd); return 0
    }
  done
  return 1
}

read_var() {  # read_var FILE NAME — the value, unquoted, or empty
  awk -F= -v k="$2" '$1 == k { sub(/^[^=]*=/, ""); gsub(/^"|"$/, ""); print; exit }' "$1" 2>/dev/null
}

# --- .env --------------------------------------------------------------

if [[ ! -f .env ]]; then
  server=$(find_server "${1:-}") || die \
    "Could not find shelf-server. Install it first, then run:  ./install.sh /path/to/shelf-server"

  password=$(read_var "$server/.env" ADMIN_PASSWORD)
  username=$(read_var "$server/.env" ADMIN_USERNAME)
  base=$(read_var "$server/.env" BASE_URL)
  network=$(read_var "$server/.env" SHELF_NETWORK)
  [[ -n "$password" ]] || die "shelf-server's .env has no ADMIN_PASSWORD. Run its install.sh first."

  # Two containers called suwayomi on one network would each get half the
  # requests, so somebody who already runs one keeps theirs.
  profile=suwayomi
  if docker ps -a --filter "network=${network:-shelf}" \
      --format '{{.Names}} {{.Label "com.docker.compose.service"}}' | grep -qw suwayomi; then
    profile=
  fi

  sed -e "s|^SHELF_DATA=.*|SHELF_DATA=${server}/data|" \
      -e "s|^ADMIN_USERNAME=.*|ADMIN_USERNAME=${username:-shelf}|" \
      -e "s|^ADMIN_PASSWORD=.*|ADMIN_PASSWORD=${password}|" \
      -e "s|^BASE_URL=.*|BASE_URL=${base}|" \
      -e "s|^SHELF_NETWORK=.*|SHELF_NETWORK=${network:-shelf}|" \
      -e "s|^COMPOSE_PROFILES=.*|COMPOSE_PROFILES=${profile}|" \
      -e "s|^SHELF_UID=.*|SHELF_UID=$(id -u)|" \
      -e "s|^SHELF_GID=.*|SHELF_GID=$(id -g)|" \
      .env.example > .env
  chmod 600 .env
  echo "Read the settings from ${server}"
fi

# shellcheck source=/dev/null
set -a; . ./.env; set +a

: "${SHELF_DATA:?set SHELF_DATA in .env}"
: "${ADMIN_PASSWORD:?set ADMIN_PASSWORD in .env}"

[[ -d "$SHELF_DATA" ]] || { echo "SHELF_DATA does not exist: $SHELF_DATA" >&2; exit 1; }

# The server's address can change later, and covers and links built on the
# old one stop loading. SHELF_DATA says which server this belongs to.
server_env="$(dirname "$SHELF_DATA")/.env"
base=$(read_var "$server_env" BASE_URL || true)
if [ -n "$base" ] && [ "$base" != "${BASE_URL:-}" ]; then
  sed "s|^BASE_URL=.*|BASE_URL=${base}|" .env > .env.new && cat .env.new > .env && rm .env.new
  export BASE_URL="$base"
  echo "Changed the address to ${base}, matching shelf-server."
fi

NETWORK="${SHELF_NETWORK:-shelf}"
docker network inspect "$NETWORK" >/dev/null 2>&1 \
  || { echo "the '$NETWORK' network is missing — start shelf-server first" >&2; exit 1; }

echo "Starting shelf-manga. The first time downloads about 700 MB, so it can take a while…"
docker compose up -d --build

# ---------------------------------------------------------- extensions
#
# A fresh Suwayomi has no extension repository, and with none there is
# nothing to install — so every search answers nothing, correctly and
# uselessly, and the Extensions screen in the app is empty with no way
# to tell why. Nobody should have to find that out by hitting it.
#
# Done over Suwayomi's own GraphQL rather than by editing `server.conf`,
# because the setting is live state: writing that file under a running
# server is either ignored or overwritten when it exits.
#
# Additive, so somebody who has already chosen their repositories keeps
# them, and a second run changes nothing.

suwayomi_query() {
  # `-i`, or the query never arrives: without it `docker run` does not
  # attach stdin, so `--data-binary @-` reads nothing and Suwayomi
  # answers "Server Error" to an empty body — which looks exactly like
  # being unreachable.
  docker run --rm -i --network "$NETWORK" curlimages/curl:latest \
    -s --max-time 20 "${SUWAYOMI_URL:-http://suwayomi:4567}/api/graphql" \
    -H 'Content-Type: application/json' --data-binary @- <<<"$1" 2>/dev/null
}

configure_repos() {
  local wanted="${EXTENSION_REPOS:-}" current payload
  [[ -n "$wanted" ]] || return 0

  # A Suwayomi started a moment ago takes a while to answer the first time.
  for _ in $(seq 1 30); do
    current=$(suwayomi_query '{"query":"query{settings{extensionRepos}}"}') || true
    [[ "$current" == *extensionRepos* ]] && break
    sleep 4
  done
  if [[ "$current" != *extensionRepos* ]]; then
    echo >&2
    echo "could not reach Suwayomi at ${SUWAYOMI_URL:-http://suwayomi:4567}, so its" >&2
    echo "extension repositories were left alone. Until one is set there is" >&2
    echo "nothing to install and every search will find nothing." >&2
    return 0
  fi

  if [[ "$current" == *"$wanted"* ]]; then
    echo "extension repository already configured"
    return 0
  fi

  # Built with python rather than by hand: these are URLs inside JSON
  # inside a shell string, and sed on that is how a repository list ends
  # up holding a mangled URL with nothing to show you it happened.
  payload=$(ADD="$wanted" python3 -c '
import json, os, sys
repos = json.load(sys.stdin)["data"]["settings"]["extensionRepos"] or []
if os.environ["ADD"] not in repos:
    repos.append(os.environ["ADD"])
print(json.dumps({
    "query": "mutation($r:[String!]){setSettings(input:{settings:{extensionRepos:$r}}){settings{extensionRepos}}}",
    "variables": {"r": repos},
}))' <<<"$current") || {
    echo "could not build the repository update — left Suwayomi alone" >&2
    return 0
  }

  if [[ "$(suwayomi_query "$payload")" == *extensionRepos* ]]; then
    echo "added the extension repository to Suwayomi"
    # Fetch the index now, so the page has something in it the first time
    # it is opened. Suwayomi reads a new repository in the background and
    # answers with an empty list until it has.
    local listed=""
    for _ in $(seq 1 15); do
      listed=$(suwayomi_query '{"query":"mutation{fetchExtensions(input:{}){extensions{pkgName}}}"}') || true
      [[ "$listed" == *pkgName* ]] && break
      sleep 2
    done
    [[ "$listed" == *pkgName* ]] || echo "the list of extensions is still empty. On the page, open Extensions and choose Check for updates." >&2
  else
    echo "could not set the extension repository — Suwayomi kept its own" >&2
  fi
}

configure_repos

echo
echo "shelf-manga is running."
echo
echo "  Open this page and sign in with your Shelf Server login:"
echo
echo "      ${BASE_URL:-http://127.0.0.1:3000}/manga/"
echo
echo "  Under Extensions, install one. Then search and press + on what you want."
echo
