#!/usr/bin/env bash
# Rewrite the VTI path dependencies (../../.vti/oob/*, ../../.vti/connect/*) to git dependencies at a URL and a revision.
# Use it once the VTI branches that carry the changes are pushed (docs/VTI-DEPENDENCIES.md); it does not guess either value.
#
#   scripts/pin-vti.sh --url <git-url> --oob-rev <sha> [--connect-rev <sha>]   rewrite (connect defaults to the oob rev)
#   scripts/pin-vti.sh --restore                                               put the path dependencies back (git checkout)
#   scripts/pin-vti.sh --check                                                 list what is path and what is git
#
# After a rewrite run `cargo check` in each of crates/vta-kit-signin and modules/connect-service: it moves the lock file; commit it.
# It rewrites both the path form and an existing git form, so it also moves a pin that is already committed.
# Revisions must be full or abbreviated commit SHAs, not branch names: a moving branch defeats the pin.
set -euo pipefail
cd "$(dirname "$0")/.."
files=(crates/vta-kit-signin/Cargo.toml modules/connect-service/Cargo.toml)
url="" oob="" connect="" mode=rewrite
while [ $# -gt 0 ]; do
  case "$1" in
    --url) url="${2:?}"; shift 2;;
    --oob-rev) oob="${2:?}"; shift 2;;
    --connect-rev) connect="${2:?}"; shift 2;;
    --restore) mode=restore; shift;;
    --check) mode=check; shift;;
    -h|--help) sed -n 2,12p "$0"; exit 0;;
    *) echo "unknown argument: $1" >&2; exit 2;;
  esac
done
case "$mode" in
  check) grep -nE '^(vti-|vta-)[a-z-]+ *= *\{ *(path|git)' "${files[@]}" | sed -E 's/default-features.*//' ; exit 0;;
  restore) git checkout -- "${files[@]}"; echo "restored path dependencies"; exit 0;;
esac
[ -n "$url" ] && [ -n "$oob" ] || { echo "need --url and --oob-rev (see --help)" >&2; exit 2; }
connect="${connect:-$oob}"
for r in "$oob" "$connect"; do
  [[ "$r" =~ ^[0-9a-f]{7,40}$ ]] || { echo "not a commit SHA: $r" >&2; exit 2; }
done
[[ "$url" =~ ^(https://|ssh://|git@|file://) ]] || { echo "url must be https://, ssh://, git@ or file://: $url" >&2; exit 2; }
sed -i -E \
  -e "s#path = \"\.\./\.\./\.vti/oob/[a-z-]+\"#git = \"$url\", rev = \"$oob\"#" \
  -e "s#git = \"[^\"]*\", rev = \"[0-9a-f]+\"#git = \"$url\", rev = \"$oob\"#" \
  crates/vta-kit-signin/Cargo.toml
sed -i -E \
  -e "s#path = \"\.\./\.\./\.vti/connect/[a-z-]+\"#git = \"$url\", rev = \"$connect\"#" \
  -e "s#git = \"[^\"]*\", rev = \"[0-9a-f]+\"#git = \"$url\", rev = \"$connect\"#" \
  modules/connect-service/Cargo.toml
if grep -n '\.vti/' "${files[@]}"; then echo "some path dependencies were not rewritten" >&2; exit 1; fi
echo "pinned to $url (oob $oob, connect $connect); now run cargo check in each of the two crates and commit the lock files"
