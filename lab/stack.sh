#!/usr/bin/env bash
# Bring the lab's real stack up or down: front (Caddy, own CA), redis, the starter's mediator and VTA images.
# Usage: lab/stack.sh up|down|status|logs <svc>
set -euo pipefail
umask 002
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export LAB_DIR="${LAB_DIR:-/tmp/hcplab}"
export STARTER="${STARTER:?set STARTER to a checkout of openvti-starter}"
# Unset: the images the starter pins (lab/node/images.mjs).
VTA_IMAGE="${VTA_IMAGE:-$(node "$HERE/node/images.mjs" vta "$STARTER")}"
MEDIATOR_IMAGE="${MEDIATOR_IMAGE:-$(node "$HERE/node/images.mjs" mediator "$STARTER")}"
export VTA_IMAGE MEDIATOR_IMAGE
export REDIS_IMAGE="${REDIS_IMAGE:-redis:7.4.6-alpine}"
export FRONT_IMAGE="${FRONT_IMAGE:-caddy@sha256:0c994536bddb66445885237f1a5dcc1916bccea922661c76b4e9fc24061f9b52}"
export VTA_HOST="${VTA_HOST:-vta.hcplab.test}"
export MEDIATOR_HOST="${MEDIATOR_HOST:-mediator.hcplab.test}"
export FRONT_PORT="${FRONT_PORT:-18443}" VTA_PORT="${VTA_PORT:-18100}"
export ADMIN_ENV="$LAB_DIR/admin.env"
# Another VTA entrypoint than the starter's (lab/python-connect uses one without TSP).
export VTA_ENTRYPOINT="${VTA_ENTRYPOINT:-$STARTER/vta-entrypoint.sh}"
DC=(docker compose -f "$HERE/stack/docker-compose.yml" --project-directory "$HERE/stack")
export MEDIATOR_DID="${MEDIATOR_DID:-}"
mkdir -p "$LAB_DIR/ca"
cmd="${1:-status}"; shift || true
wait_url() { # url, seconds
  local end=$((SECONDS + $2)); until curl -fsS --cacert "$LAB_DIR/ca/root.crt" --resolve "${1#https://}:$FRONT_PORT:127.0.0.1" "${1/\//\/}:$FRONT_PORT/${3:-.well-known/did.jsonl}" >/dev/null 2>&1; do
    [ $SECONDS -lt $end ] || return 1; sleep 2; done
}
case "$cmd" in
  up)
    for img in "$VTA_IMAGE" "$MEDIATOR_IMAGE" "$REDIS_IMAGE" "$FRONT_IMAGE"; do docker image inspect "$img" >/dev/null || { echo "image missing: $img (the starter: npm run images:pull; this script never builds or pulls)" >&2; exit 2; }; done
    [ -f "$ADMIN_ENV" ] || { node "$HERE/node/keys.mjs" > "$LAB_DIR/admin.json"; echo "ADMIN_DID=$(node -p "require('$LAB_DIR/admin.json').did")" > "$ADMIN_ENV"; chmod 600 "$LAB_DIR/admin.json" "$ADMIN_ENV"; }
    export MEDIATOR_DID=placeholder
    "${DC[@]}" up -d front
    # the front's CA: the VTA and the mediator trust it (SSL_CERT_FILE), the driver does too (NODE_EXTRA_CA_CERTS)
    for _ in $(seq 30); do docker compose -f "$HERE/stack/docker-compose.yml" --project-directory "$HERE/stack" cp front:/data/caddy/pki/authorities/local/root.crt "$LAB_DIR/ca/root.crt" 2>/dev/null && break; sleep 1; done
    [ -s "$LAB_DIR/ca/root.crt" ] || { echo "no CA from the front" >&2; exit 1; }
    chmod 755 "$LAB_DIR/ca"; chmod 644 "$LAB_DIR/ca/root.crt"
    "${DC[@]}" up -d redis mediator
    for _ in $(seq 60); do md="$("${DC[@]}" exec -T mediator grep -m1 '^mediator_did' /conf/mediator.toml 2>/dev/null | sed -E 's/.*"(did:\/\/)?(did:[^"]+)".*/\2/' || true)"; [ -n "$md" ] && break; sleep 2; done
    [ -n "${md:-}" ] || { echo "no mediator DID" >&2; "${DC[@]}" logs --tail 40 mediator; exit 1; }
    export MEDIATOR_DID="$md"; echo "$md" > "$LAB_DIR/mediator.did"
    "${DC[@]}" up -d vta
    echo "waiting for the VTA's and the mediator's DID logs through the front (60 s)"
    for h in "$MEDIATOR_HOST" "$VTA_HOST"; do
      end=$((SECONDS + 90)); until curl -fsS --cacert "$LAB_DIR/ca/root.crt" --resolve "$h:$FRONT_PORT:127.0.0.1" "https://$h:$FRONT_PORT/.well-known/did.jsonl" -o "$LAB_DIR/$h.did.jsonl" 2>/dev/null; do
        [ $SECONDS -lt $end ] || { echo "no DID log for $h" >&2; "${DC[@]}" logs --tail 15 vta mediator 2>&1 | cut -c1-300; exit 1; }; sleep 2; done
    done
    echo "up: mediator $md"; ;;
  down) export MEDIATOR_DID=x; "${DC[@]}" down -v --remove-orphans ;;
  status) export MEDIATOR_DID=x; "${DC[@]}" ps ;;
  logs) export MEDIATOR_DID=x; "${DC[@]}" logs --tail 80 "$@" ;;
  restart-vta) export MEDIATOR_DID="$(cat "$LAB_DIR/mediator.did")"; "${DC[@]}" restart vta ;;
  *) echo "usage: $0 up|down|status|logs|restart-vta" >&2; exit 2 ;;
esac
