#!/usr/bin/env bash
# Smoke test of a built JOGIN CAD image, before it is deployed (.github/workflows/msp-deploy.yml, job "image").
# It starts the image as the Container runs (an empty /data, the public address of the Worker msp) and checks what
# production must also answer: the version, MCP refusing a request without a token, the OAuth metadata, the public
# product page, the installer download behind sign-in, and the add-in package in the image.
# A fresh /data has no account, so the server waits in setup mode, as a new server would.
#
#   bash .github/scripts/image-smoke.sh <image> <expected version (the commit's first 7 characters)>
#
# Exit 0 only when every check passed. The container's log goes to $RUNNER_TEMP/jogin-smoke.log.
set -uo pipefail
image="${1:?image}"
want="${2:?expected version}"
name="jogin-smoke-$$"
port=18080
data="$(mktemp -d)"
log="${RUNNER_TEMP:-/tmp}/jogin-smoke.log"
fails=0

cleanup() {
  docker logs "$name" > "$log" 2>&1 || true
  docker rm -f "$name" > /dev/null 2>&1 || true
}
trap cleanup EXIT

check() { # what, then a command that succeeds when it holds
  local what="$1"; shift
  if "$@"; then echo "ok    $what"; else echo "FAIL  $what"; fails=$((fails + 1)); fi
}
has_zip() { docker run --rm --entrypoint sh "$image" -c 'test -s /app/opensketch/static/downloads/OpenSketch-SOLIDWORKS.zip'; }
check "the image holds the add-in package (static/downloads/OpenSketch-SOLIDWORKS.zip)" has_zip

docker run -d --name "$name" -p "127.0.0.1:$port:8080" -v "$data:/data" \
  -e OPENSKETCH_PUBLIC_URL=https://msp.kevinjogincom.workers.dev \
  "$image" > /dev/null
base="http://127.0.0.1:$port"

version=""
for _ in $(seq 1 90); do
  version="$(curl -fsS --max-time 5 "$base/healthz" 2>/dev/null | jq -r '.version // empty' 2>/dev/null || true)"
  [ -n "$version" ] && break
  sleep 2
done
same_version() { [ "$version" = "$want" ]; }
check "it starts and /healthz reports version $want (got: ${version:-no answer in 180 s})" same_version

# An answer's status, a space and one header's value (empty when absent): the last response's, so a proxy's
# CONNECT answer before it is skipped.
ask() { # header-name, then curl arguments
  local header="$1"; shift
  curl -s -o /dev/null -D - --max-time 15 "$@" | tr -d '\r' |
    awk -v h="$(tr '[:upper:]' '[:lower:]' <<<"$header")" '/^HTTP\//{s=$2; v=""} tolower($0) ~ "^"h":"{sub(/^[^:]*: */,""); v=$0} END{print s" "v}'
}
public=(-H "Host: msp.kevinjogincom.workers.dev" -H "X-Forwarded-Proto: https")

read -r st auth < <(ask www-authenticate "${public[@]}" -X POST -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' --data '{}' "$base/mcp")
mcp_refuses() { [ "$st" = 401 ] && [[ "$auth" == Bearer* ]]; }
check "MCP refuses a request without a token: 401 with a Bearer challenge (got $st)" mcp_refuses

meta="$(curl -fsS --max-time 15 "${public[@]}" "$base/.well-known/oauth-protected-resource/mcp" 2>/dev/null | jq -r '.resource // empty' 2>/dev/null || true)"
meta_ok() { [ "$meta" = "https://msp.kevinjogincom.workers.dev/mcp" ]; }
check "the OAuth metadata names the MCP resource (got: ${meta:-none})" meta_ok

read -r st _ < <(ask location "${public[@]}" "$base/overview")
page_ok() { [ "$st" = 200 ]; }
check "the public product page answers (/overview: $st)" page_ok
brand_ok() { curl -fsS --max-time 15 "${public[@]}" "$base/overview" | grep -q 'JOGIN CAD'; }
check "the product page says JOGIN CAD" brand_ok

read -r st loc < <(ask location "${public[@]}" "$base/download/solidworks")
download_gated() { [[ "$st" =~ ^30[1237]$ ]] && [[ "$loc" == */login* || "$loc" == */setup* ]]; }
check "the installer download needs sign-in (/download/solidworks: $st to ${loc:-nowhere})" download_gated

if [ "$fails" -gt 0 ]; then
  echo "$fails smoke check(s) failed. The container's log: $log"
  exit 1
fi
echo "All smoke checks passed for $image"
