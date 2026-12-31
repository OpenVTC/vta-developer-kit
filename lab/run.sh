#!/usr/bin/env bash
# Run the whole lab: fresh real stack (the starter's VTA and mediator images), the driver's cases, the Rust e2e reference,
# RESULTS.md, then tear everything down. Local only. Usage: lab/run.sh [--keep-stack] [--skip-rust]
# Case 6 (the connect service and the Python example) runs when VTA_KIT_BIN names a real vta-kit-connect binary; it
# brings up its own fresh stacks, so --keep-stack does not keep the first one then (lab/python-connect/run.sh).
set -uo pipefail
umask 002
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
KIT="$(cd "$HERE/.." && pwd)"
export LAB_DIR="${LAB_DIR:-/tmp/hcplab-$(date +%F)}"
KEEP=0; RUST=1
for a in "$@"; do case "$a" in --keep-stack) KEEP=1;; --skip-rust) RUST=0;; esac; done
STARTER="${STARTER:?set STARTER to a checkout of openvti-starter}"
VTA_IMAGE="${VTA_IMAGE:-$(node "$HERE/node/images.mjs" vta "$STARTER")}" || exit 2
MEDIATOR_IMAGE="${MEDIATOR_IMAGE:-$(node "$HERE/node/images.mjs" mediator "$STARTER")}" || exit 2
export STARTER VTA_IMAGE MEDIATOR_IMAGE
mkdir -p "$LAB_DIR/tmp"; [ -f "$LAB_DIR/.keep-until" ] || printf '%s\nhcp kit lab run\n%s\n' "$(date -d '+2 days' +%F)" "$(id -un)" > "$LAB_DIR/.keep-until"
export TMPDIR="$LAB_DIR/tmp"
VTI_HCP14="${VTI_HCP14:-}"   # a checkout of the VTI repository at the step 14 client (feat/hcp-14); empty skips the Rust reference run

echo "== preflight"; free -h | sed -n 1,2p; uptime; nproc
command -v vartmp-tidy >/dev/null && vartmp-tidy check || true
docker info >/dev/null 2>&1 || { echo "docker is not available to $(id -un)"; exit 2; }
trap '[ "$KEEP" = 1 ] || "$HERE/stack.sh" down >/dev/null 2>&1' EXIT

echo "== kit build"; (cd "$KIT" && nice -n 10 npm run build >/dev/null) || { echo "kit build failed"; exit 1; }
echo "== stack (fresh)"; "$HERE/stack.sh" down >/dev/null 2>&1; rm -f "$LAB_DIR/admin.json" "$LAB_DIR/admin.env"
nice -n 10 "$HERE/stack.sh" up || { echo "stack failed"; exit 1; }

echo "== cases"
export NODE_EXTRA_CA_CERTS="$LAB_DIR/ca/root.crt" RESULTS_JSON="$LAB_DIR/results.json"
(cd "$KIT" && timeout 900 node --import ./lab/node/hook.mjs lab/node/run-cases.mjs) 2>&1 | tee "$LAB_DIR/cases.log"
docker logs hcplab-vta-1 2>&1 | grep -ciE "panic" | sed 's/^/vta log panics: /'

if [ -n "${HCP_E2E_LOG:-}" ] && grep -q '^rc=' "$HCP_E2E_LOG" 2>/dev/null; then
  echo "== Rust e2e: using the finished log $HCP_E2E_LOG"; cp "$HCP_E2E_LOG" "$LAB_DIR/hcp_e2e.log" 2>/dev/null || true
  rc="$(grep '^rc=' "$HCP_E2E_LOG" | tail -1 | cut -d= -f2)"
elif [ "$RUST" = 1 ] && [ -n "$VTI_HCP14" ] && [ -d "$VTI_HCP14" ]; then
  echo "== Rust vta-hcp-client e2e (reference; embedded MockVta and mediator, not the lab stack)"
  ( cd "$VTI_HCP14" && CARGO_TARGET_DIR="$LAB_DIR/target" HEAVY_WAIT="${HEAVY_WAIT:-1800}" cargo test --locked -p vta-mcp --features hcp-e2e -- hcp_e2e --nocapture ) > "$LAB_DIR/hcp_e2e.log" 2>&1
  rc=$?
else rc=skipped; fi
if [ -n "${VTA_KIT_BIN:-}" ]; then
  echo "== case 6: the connect service and the Python example"
  OUT="$RESULTS_JSON" "$HERE/python-connect/run.sh" 2>&1 | tee "$LAB_DIR/case6.log"
else
  node -e 'const fs=require("fs"),p=process.env.RESULTS_JSON,r=JSON.parse(fs.readFileSync(p));r.push({id:"6",title:"the connect service and the Python example against the real VTA",status:"not-run",detail:"not run: VTA_KIT_BIN is not set (lab/python-connect/run.sh)",seconds:0});fs.writeFileSync(p,JSON.stringify(r,null,2));'
fi

node -e '
const fs=require("fs"); const p=process.env.RESULTS_JSON; const r=JSON.parse(fs.readFileSync(p));
const log=fs.existsSync(process.env.LAB_DIR+"/hcp_e2e.log")?fs.readFileSync(process.env.LAB_DIR+"/hcp_e2e.log","utf8"):"";
const rc=process.argv[1]; const m=log.match(/test result: .*/g)||[]; const tests=(log.match(/^test .*(ok|FAILED)$/gm)||[]).join("; ");
const st= rc==="skipped"?"not-run": (rc==="0" && /\b0 failed/.test(m.join(" ")) && /[1-9]\d* passed/.test(m.join(" ")))?"pass":"fail";
r.push({id:"7",title:"Rust vta-hcp-client e2e (hcp_e2e, VTI hcp-14): TSP and DIDComm, hold, approve, query, revoke notice, persistent, restart",status:st,detail: st==="not-run"?"not run: skipped (--skip-rust), or no hcp-14 worktree. It is a long cargo build of vta-mcp; the shared heavy-run queue can hold it for a long time. Run lab/run.sh without --skip-rust when the queue is free.":`cargo rc=${rc}; ${tests}; ${m.join(" ")}. It runs the VTI repo test with its embedded MockVta and mediator, so it is the reference for the Rust client, not a run against this lab stack.`,seconds:0});
fs.writeFileSync(p,JSON.stringify(r,null,2));' "$rc"
node -e 'const i=(n)=>require("child_process").execSync("docker image inspect "+n+" --format {{.Id}}").toString().trim().slice(0,19);
require("fs").writeFileSync(process.env.LAB_DIR+"/meta.json",JSON.stringify({when:new Date().toISOString(),stack:process.env.VTA_IMAGE+" "+i(process.env.VTA_IMAGE)+", "+process.env.MEDIATOR_IMAGE+" "+i(process.env.MEDIATOR_IMAGE)+" (images consumed, not built); names vta.hcplab.test and mediator.hcplab.test behind a Caddy front with its own CA; DIDComm through the real mediator",note:"One Linux host, one run, a stand-in wallet (the VTA admin did:key and HCP management client). No phone."}))' || { echo "could not record the run; RESULTS.md not rewritten" >&2; exit 1; }
node "$HERE/node/render.mjs" "$LAB_DIR/results.json" "$HERE/RESULTS.md" "$LAB_DIR/meta.json" 
echo "== wrote $HERE/RESULTS.md"
