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

NETWORK="${SHELF_NETWORK:-shelf}"
docker network inspect "$NETWORK" >/dev/null 2>&1 \
  || { echo "the '$NETWORK' network is missing — start shelf-server first" >&2; exit 1; }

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

  current=$(suwayomi_query '{"query":"query{settings{extensionRepos}}"}') || true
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
    # Fetch the index now, so the Extensions screen has something in it
    # the first time it is opened rather than the second.
    suwayomi_query '{"query":"mutation{fetchExtensions(input:{}){extensions{pkgName}}}"}' >/dev/null || true
  else
    echo "could not set the extension repository — Suwayomi kept its own" >&2
  fi
}

configure_repos

echo
echo "up. shelf-server's Caddyfile already routes /manga — set"
echo "MANGA_UPSTREAM in its .env only if you renamed this service."
