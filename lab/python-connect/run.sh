#!/usr/bin/env bash
# Lab case 6: the connect service and the Python example against a real VTA and mediator, once over TSP and once over
# DIDComm, with a stand-in wallet. A fresh stack per transport; torn down afterwards.
# Usage: STARTER=<openvti-starter checkout> VTA_KIT_BIN=<real vta-kit-connect> lab/python-connect/run.sh
#   VTA_KIT_BIN: `cargo build --locked` in modules/connect-service, without the fake-vta feature.
#   Needs the kit built (`npm ci && npm run build`) and the starter's VTA and mediator images.
#   VTA_KIT_WHEEL=<wheel> instead of VTA_KIT_BIN: the service and the Python client both come from `pip install` of the
#   wheel (examples/python-connect/build-wheel.sh) in a PYTHON_IMAGE that has no Rust.
#   OUT=<file> gets the two result rows as JSON (lab/run.sh passes its own results file).
set -uo pipefail
umask 002
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LAB="$(cd "$HERE/.." && pwd)"
export STARTER="${STARTER:?set STARTER to a checkout of openvti-starter}"
export LAB_DIR="${LAB_DIR:-/tmp/hcplab-py-$(date +%F)}"
export OUT="${OUT:-$LAB_DIR/case6.json}"
export VTA_IMAGE="${VTA_IMAGE:-$(node "$LAB/node/images.mjs" vta "$STARTER")}"
export MEDIATOR_IMAGE="${MEDIATOR_IMAGE:-$(node "$LAB/node/images.mjs" mediator "$STARTER")}"
mkdir -p "$LAB_DIR"
if [ -n "${VTA_KIT_WHEEL:-}" ]; then
  ctx=$(mktemp -d "$LAB_DIR/wheel.XXXXXX") && cp "$VTA_KIT_WHEEL" "$ctx/" || exit 2
  printf 'FROM %s\nCOPY *.whl /tmp/wheels/\nRUN pip install --no-cache-dir /tmp/wheels/*.whl && ! command -v cargo\n' \
    "${PYTHON_IMAGE:-python:3.11-slim}" > "$ctx/Dockerfile"
  docker build -q -t kitlab-wheel "$ctx" >/dev/null || { echo "the wheel did not install" >&2; exit 2; }
  export SERVICE_IMAGE=kitlab-wheel PYTHON_IMAGE=kitlab-wheel INSTALLED_CLIENT=1
  # The installed binary, taken out of the image: the driver mounts it into the service's container.
  docker run --rm kitlab-wheel sh -c 'cat "$(command -v vta-kit-connect)"' > "$ctx/vta-kit-connect" && chmod 755 "$ctx/vta-kit-connect" || exit 2
  VTA_KIT_BIN="$ctx/vta-kit-connect"
fi
export VTA_KIT_BIN="${VTA_KIT_BIN:?set VTA_KIT_BIN to a real (no fake-vta) vta-kit-connect binary, or VTA_KIT_WHEEL}"
trap '"$LAB/stack.sh" down >/dev/null 2>&1; docker rm -f kitlab-connect >/dev/null 2>&1' EXIT

# The VTA advertises what its setup file enables, and a client takes TSP first: for DIDComm, leave TSP off.
sed 's/^tsp     = true"$/tsp     = false"/' "$STARTER/vta-entrypoint.sh" > "$LAB_DIR/vta-entrypoint-didcomm.sh"
cmp -s "$STARTER/vta-entrypoint.sh" "$LAB_DIR/vta-entrypoint-didcomm.sh" && { echo "the starter's VTA entrypoint changed" >&2; exit 2; }
# What was run, recorded in each result row: the binary has no version of its own.
VTI_REV="$(sed -n 's/^vta-hcp-client .*rev = "\([0-9a-f]*\)".*/\1/p' "$LAB/../modules/connect-service/Cargo.toml")"
export BINARY_ID="${VTA_KIT_WHEEL:+wheel install; }binary sha256 $(sha256sum "$VTA_KIT_BIN" | cut -c1-64); VTI pin of this checkout ${VTI_REV:0:9}"
echo "images: $VTA_IMAGE $MEDIATOR_IMAGE; $BINARY_ID"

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
