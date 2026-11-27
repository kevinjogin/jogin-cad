#!/usr/bin/env bash
# Checks the live KEVOS CAD after a deploy (.github/workflows/kevos-deploy.yml), from outside, as an AI app and a computer
# would reach it: the Worker answers by itself, the server starts and reports the deployed commit, MCP refuses a request
# without a token with a Bearer challenge, the OAuth metadata names the MCP resource, and a computer's long poll is taken
# without a session (401: the Worker passes it on while the server runs, or holds it as 204 while it sleeps).
#
#   bash .github/scripts/kevos-checks.sh <public URL> <expected version> [<Worker name>: kevos-cad or kevos-cad-staging]
set -uo pipefail
base="${1:?public url}"
want="${2:?version}"
name="${3:-kevos-cad}"
fails=0
check() { local what="$1"; shift; if "$@"; then echo "ok    $what"; else echo "FAIL  $what"; fails=$((fails + 1)); fi; }

worker="$(curl -fsS --max-time 15 "$base/__worker/health" 2>/dev/null || true)"
worker_ok() { [ "$(jq -r '.worker // empty' <<<"$worker" 2>/dev/null)" = "$name" ] && [ "$(jq -r '.version // empty' <<<"$worker")" = "$want" ]; }
check "the Worker $name answers with version $want (got: ${worker:-nothing})" worker_ok

version=""
for _ in $(seq 1 60); do  # a cold start restores the data from R2 and starts Python: up to a few minutes
  version="$(curl -fsS --max-time 20 "$base/healthz" 2>/dev/null | jq -r '.version // empty' 2>/dev/null || true)"
  [ -n "$version" ] && break
  sleep 5
done
server_ok() { [ "$version" = "$want" ]; }
check "the server starts and /healthz reports $want (got: ${version:-no answer in 5 minutes})" server_ok

hdrs="$(curl -s -o /dev/null -D - --max-time 30 -X POST -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' --data '{}' "$base/mcp" | tr -d '\r')"
mcp_ok() { grep -q '^HTTP/[0-9.]* 401' <<<"$hdrs" && grep -qi '^www-authenticate: Bearer' <<<"$hdrs"; }
check "MCP refuses a request without a token (401, Bearer challenge)" mcp_ok

meta="$(curl -fsS --max-time 15 "$base/.well-known/oauth-protected-resource/mcp" 2>/dev/null | jq -r '.resource // empty' 2>/dev/null || true)"
meta_ok() { [ "$meta" = "$base/mcp" ]; }
check "the OAuth metadata names $base/mcp (got: ${meta:-none})" meta_ok

poll="$(curl -s -o /dev/null -w '%{http_code}' --max-time 40 "$base/v2/device/next?session=check&wait=1")"
poll_ok() { [ "$poll" = 401 ] || [ "$poll" = 204 ]; }
check "a computer's long poll without a signature is refused or held (got $poll)" poll_ok

[ "$fails" -eq 0 ] || { echo "$fails live check(s) failed"; exit 1; }
echo "All live checks passed for $base"
