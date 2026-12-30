#!/usr/bin/env bash
# Lab case 6: the connect service and the Python example against a real VTA and mediator, once over TSP and once over
# DIDComm, with a stand-in wallet. A fresh stack per transport; torn down afterwards.
# Usage: STARTER=<openvti-starter checkout> VTA_KIT_BIN=<real vta-kit-connect> lab/python-connect/run.sh
#   VTA_KIT_BIN: `cargo build --locked` in modules/connect-service, without the fake-vta feature.
#   Needs the kit built (`npm ci && npm run build`) and the starter's VTA and mediator images.
#   OUT=<file> gets the two result rows as JSON (lab/run.sh passes its own results file).
set -uo pipefail
umask 002
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LAB="$(cd "$HERE/.." && pwd)"
export STARTER="${STARTER:?set STARTER to a checkout of openvti-starter}"
export VTA_KIT_BIN="${VTA_KIT_BIN:?set VTA_KIT_BIN to a real (no fake-vta) vta-kit-connect binary}"
export LAB_DIR="${LAB_DIR:-/tmp/hcplab-py-$(date +%F)}"
export OUT="${OUT:-$LAB_DIR/case6.json}"
export VTA_IMAGE="${VTA_IMAGE:-$(node "$LAB/node/images.mjs" vta "$STARTER")}"
export MEDIATOR_IMAGE="${MEDIATOR_IMAGE:-$(node "$LAB/node/images.mjs" mediator "$STARTER")}"
mkdir -p "$LAB_DIR"
trap '"$LAB/stack.sh" down >/dev/null 2>&1; docker rm -f kitlab-connect >/dev/null 2>&1' EXIT

# The VTA advertises what its setup file enables, and a client takes TSP first: for DIDComm, leave TSP off.
sed 's/^tsp     = true"$/tsp     = false"/' "$STARTER/vta-entrypoint.sh" > "$LAB_DIR/vta-entrypoint-didcomm.sh"
cmp -s "$STARTER/vta-entrypoint.sh" "$LAB_DIR/vta-entrypoint-didcomm.sh" && { echo "the starter's VTA entrypoint changed" >&2; exit 2; }
echo "images: $VTA_IMAGE $MEDIATOR_IMAGE; binary: $("$VTA_KIT_BIN" --version 2>/dev/null || echo unversioned)"

# A leg's row says "fail" until its driver writes what happened, so a leg that stops early is never missing or stale.
placeholder() {
  node -e 'const fs=require("fs"),[out,leg]=process.argv.slice(1);const rows=(fs.existsSync(out)?JSON.parse(fs.readFileSync(out)):[]).filter(r=>r.id!=="6-"+leg);
rows.push({id:"6-"+leg,title:"the connect service and the Python example against the real VTA, over "+(leg==="tsp"?"TSP":"DIDComm"),status:"fail",detail:"did not finish: the stack did not start, or the driver was stopped",seconds:0});
fs.writeFileSync(out,JSON.stringify(rows,null,2));' "$OUT" "$1"
}

rc=0
for leg in tsp didcomm; do
  echo "== case 6 over $leg"
  placeholder "$leg"
  "$LAB/stack.sh" down >/dev/null 2>&1; rm -f "$LAB_DIR/admin.json" "$LAB_DIR/admin.env"
  unset VTA_ENTRYPOINT; [ "$leg" = didcomm ] && export VTA_ENTRYPOINT="$LAB_DIR/vta-entrypoint-didcomm.sh"
  "$LAB/stack.sh" up || { echo "stack failed" >&2; rc=1; continue; }
  NODE_EXTRA_CA_CERTS="$LAB_DIR/ca/root.crt" LEG="$leg" timeout 600 node --import "$LAB/node/hook.mjs" "$HERE/case6.mjs" || rc=1
done
exit $rc
