#!/usr/bin/env bash
# Run examples/python-oidc (or, with EXAMPLE=typescript, examples/typescript/oidc.mjs) against a real VTA and vti-oidc-provider in a real browser. The stack is openvti-starter's
# (its pinned images); the wallet is its scripted stand-in; DNS and TLS are a local Caddy with its own CA.
# Usage: STARTER=<openvti-starter checkout> [EXAMPLE=typescript] lab/python-oidc/run.sh [--keep]
# Needs docker, node >= 22, npm, git and a Chromium or Chrome (CHROME=path). Uses 127.0.0.1:8100, 8200, 18443, 19443.
set -euo pipefail
umask 002
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
KIT="$(cd "$HERE/../.." && pwd)"
STARTER="${STARTER:?set STARTER to a checkout of openvti-starter}"
export LAB_DIR="${LAB_DIR:-/tmp/kit-pyoidc-$(date +%F)}"
CHROME="${CHROME:-$(command -v google-chrome || command -v chromium || true)}"
[ -x "$CHROME" ] || { echo "set CHROME to a Chromium or Chrome binary" >&2; exit 2; }
export CHROME
PYTHON_IMAGE="${PYTHON_IMAGE:-python:3.11-slim}"
CADDY_IMAGE="${CADDY_IMAGE:-caddy:2.10-alpine}"
NODE_IMAGE="${NODE_IMAGE:-node:22-bookworm-slim}"
EXAMPLE="${EXAMPLE:-python}"
case "$EXAMPLE" in python | typescript) ;; *) echo "EXAMPLE is python or typescript" >&2; exit 2 ;; esac
# The compose project is the directory name, so this run has its own containers and volumes.
S="$LAB_DIR/kit-pyoidc-starter"
NET="kit-pyoidc-starter_default"
KEEP=0; [ "${1:-}" = "--keep" ] && KEEP=1
for p in 8100 8200 18443 19443; do
  if (exec 3<>"/dev/tcp/127.0.0.1/$p") 2>/dev/null; then echo "port $p is in use" >&2; exit 2; fi
done

cleanup() {
  [ "$KEEP" = 1 ] && return
  docker rm -f kit-pyoidc-front kit-pyoidc-app1 kit-pyoidc-app2 >/dev/null 2>&1 || true
  [ -d "$S" ] && (cd "$S" && npm run --silent oidc:down >/dev/null 2>&1; docker compose -p kit-pyoidc-starter down -v >/dev/null 2>&1) || true
}
trap cleanup EXIT

mkdir -p "$LAB_DIR/ca" "$LAB_DIR/shots"
rm -rf "$S"; git clone -q "$STARTER" "$S"
(cd "$S" && npm ci --no-audit --no-fund >/dev/null)
# A second client, registered for EdDSA; the starter's own (app-1) keeps the provider's default, ES256.
python3 - "$S/oidc-provider-entrypoint.sh" <<'PY'
import sys
path = sys.argv[1]
text = open(path).read()
anchor = "  # The published port reaches the provider"
second = '''  OUT2=$(vti-oidc-provider clients new-secret --client-id app-2)
  SECRET2=$(printf '%s\\n' "$OUT2" | sed -n 's/.*client_secret = \\([^ ]*\\).*/\\1/p' | head -1)
  DIGEST2=$(printf '%s\\n' "$OUT2" | sed -n 's/.*client_secret_sha256 = "\\{0,1\\}\\([0-9a-f]\\{64\\}\\).*/\\1/p' | head -1)
  printf '\\n[[clients]]\\nclient_id = "app-2"\\nclient_secret_sha256 = "%s"\\nredirect_uris = ["https://app-2.%s/callback"]\\nid_token_signed_response_alg = "EdDSA"\\n' "$DIGEST2" "$HOST" >> "$CONFIG"
  printf '{"secret":"%s"}\\n' "$SECRET2" > "$DIR/client2.json"
'''
assert anchor in text, "the starter's entrypoint changed"
open(path, "w").write(text.replace(anchor, second + anchor, 1))
PY
echo "== stack"; (cd "$S" && npm run up && npm run oidc:up)
ENVF="$S/.vta/oidc-lab-env.json"
secret1=$(node -p "require('$ENVF').clients['app-1'].secret")
secret2=$(cd "$S" && docker compose -p kit-pyoidc-starter -f docker-compose.yml -f docker-compose.oidc.yml --profile oidc exec -T oidc-provider cat /var/lib/oidc/client2.json | node -pe 'JSON.parse(require("fs").readFileSync(0)).secret')

echo "== front (TLS with its own CA)"
cat > "$LAB_DIR/Caddyfile" <<'CADDY'
{
	local_certs
}
oidc-lab.test {
	reverse_proxy vta:18443
}
app-1.oidc-lab.test {
	reverse_proxy kit-pyoidc-app1:8000
}
app-2.oidc-lab.test {
	reverse_proxy kit-pyoidc-app2:8000
}
CADDY
docker run -d --name kit-pyoidc-front --network "$NET" --network-alias oidc-lab.test --network-alias app-1.oidc-lab.test \
  --network-alias app-2.oidc-lab.test -p 127.0.0.1:19443:443 -v "$LAB_DIR/Caddyfile:/etc/caddy/Caddyfile:ro" "$CADDY_IMAGE" >/dev/null
for _ in $(seq 30); do docker cp kit-pyoidc-front:/data/caddy/pki/authorities/local/root.crt "$LAB_DIR/ca/root.crt" 2>/dev/null && break; sleep 1; done
chmod 644 "$LAB_DIR/ca/root.crt"

echo "== the $EXAMPLE example, once per algorithm"
if [ "$EXAMPLE" = typescript ]; then
  # What a developer's own project holds: the example and the OIDC library, no kit package.
  rm -rf "$LAB_DIR/tsapp"; mkdir -p "$LAB_DIR/tsapp"
  cp "$KIT/examples/typescript/oidc.mjs" "$LAB_DIR/tsapp/"
  (cd "$LAB_DIR/tsapp" && npm init -y >/dev/null && npm install --no-audit --no-fund openid-client@6.9.1 >/dev/null)
  chmod -R a+rX "$LAB_DIR/tsapp"
fi
start_app() { # name, client, secret, alg
  if [ "$EXAMPLE" = typescript ]; then
    OIDC_CLIENT_SECRET="$3" docker run -d --name "$1" --network "$NET" \
      -v "$LAB_DIR/tsapp:/app:ro" -v "$LAB_DIR/ca:/ca:ro" -w /app -e NODE_EXTRA_CA_CERTS=/ca/root.crt -e LISTEN_HOST=0.0.0.0 \
      -e OIDC_ISSUER=https://oidc-lab.test -e OIDC_CLIENT_ID="$2" -e OIDC_CLIENT_SECRET \
      -e OIDC_REDIRECT_URI="https://$2.oidc-lab.test/callback" -e OIDC_ID_TOKEN_ALG="$4" \
      "$NODE_IMAGE" node oidc.mjs >/dev/null
    return
  fi
  OIDC_CLIENT_SECRET="$3" SESSION_SECRET="$(head -c 32 /dev/urandom | base64)" docker run -d --name "$1" --network "$NET" \
    -v "$KIT/examples/python-oidc:/app:ro" -v "$LAB_DIR/ca:/ca:ro" -w /app \
    -e PYTHONDONTWRITEBYTECODE=1 -e LISTEN_HOST=0.0.0.0 \
    -e OIDC_ISSUER=https://oidc-lab.test -e OIDC_CLIENT_ID="$2" -e OIDC_CLIENT_SECRET -e SESSION_SECRET \
    -e OIDC_REDIRECT_URI="https://$2.oidc-lab.test/callback" -e OIDC_ID_TOKEN_ALG="$4" \
    "$PYTHON_IMAGE" sh -c 'pip install -q --root-user-action=ignore -r requirements.txt && REQUESTS_CA_BUNDLE=/ca/root.crt exec python app.py' >/dev/null
}
start_app kit-pyoidc-app1 app-1 "$secret1" ES256
start_app kit-pyoidc-app2 app-2 "$secret2" EdDSA
for a in app1 app2; do
  ok=0; for _ in $(seq 120); do docker logs "kit-pyoidc-$a" 2>&1 | grep -qE "Running on|^listening" && { ok=1; break; }; sleep 1; done
  [ "$ok" = 1 ] || { docker logs "kit-pyoidc-$a" 2>&1 | tail -20; exit 1; }
done

echo "== browser"
rm -rf "$LAB_DIR/driver"; mkdir -p "$LAB_DIR/driver"
cp "$HERE/drive.mjs" "$HERE/package.json" "$LAB_DIR/driver/"
(cd "$LAB_DIR/driver" && npm install --no-audit --no-fund >/dev/null)
# The starter's scripted wallet only approves; take a copy that can also decline.
cp -r "$S/examples/oidc-sign-in/lab/vti-lab" "$LAB_DIR/driver/wallet"
sed -i 's/decision: "approve",/decision: w.decision ?? "approve",/' "$LAB_DIR/driver/wallet/lab/node/oob.mjs"
grep -q 'w.decision' "$LAB_DIR/driver/wallet/lab/node/oob.mjs" || { echo "the starter's wallet changed" >&2; exit 1; }
rc=0
(cd "$LAB_DIR/driver" && OIDC_ENV="$ENVF" STARTER_DIR="$S" SHOTS="$LAB_DIR/shots" timeout 600 node drive.mjs) || rc=$?
docker logs kit-pyoidc-app1 > "$LAB_DIR/app1.log" 2>&1; docker logs kit-pyoidc-app2 > "$LAB_DIR/app2.log" 2>&1
echo "== app refusals logged"; grep -h "sign-in refused" "$LAB_DIR"/app?.log || true
echo "screenshots and logs in $LAB_DIR"
exit $rc
