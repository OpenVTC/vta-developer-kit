#!/usr/bin/env bash
# Local-development setup for the VTI-dependent crates (crates/vta-kit-signin, modules/connect-service).
# Their Cargo.toml files use path dependencies through two git-ignored symlinks under .vti/:
#   .vti/oob      a checkout of the verifiable-trust-infrastructure repo that has the inbound-cookie change on
#                 vti-oob-server's HttpContext (branch feat/oidc-provider or feat/oidc-integration), used by the sign-in crate
#   .vti/connect  a checkout of the same repo that has vta-hcp-client with persistent grants (branch feat/native-hcp-client
#                 or feat/hcp-14), used by the connect service
# Usage: scripts/link-vti.sh <oob-checkout> [<connect-checkout>]   (the second defaults to the first)
# See docs/VTI-DEPENDENCIES.md for which branches and commits were verified. To use git dependencies instead, see pin-vti.sh.
set -euo pipefail
cd "$(dirname "$0")/.."
oob="${1:?usage: scripts/link-vti.sh <oob-checkout> [<connect-checkout>]}"
connect="${2:-$oob}"
for d in "$oob" "$connect"; do [ -d "$d/vta-sdk" ] || { echo "not a VTI checkout (no vta-sdk/): $d" >&2; exit 1; }; done
[ -d "$oob/vti-oob-server" ] || { echo "no vti-oob-server/ in $oob" >&2; exit 1; }
[ -d "$connect/vta-hcp-client" ] || { echo "no vta-hcp-client/ in $connect" >&2; exit 1; }
mkdir -p .vti
ln -sfn "$(cd "$oob" && pwd)" .vti/oob
ln -sfn "$(cd "$connect" && pwd)" .vti/connect
echo "linked .vti/oob -> $(readlink .vti/oob)"
echo "linked .vti/connect -> $(readlink .vti/connect)"
