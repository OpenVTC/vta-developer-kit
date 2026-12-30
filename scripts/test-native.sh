#!/usr/bin/env bash
# Runs the native tests: Rust and TypeScript. With --delete-modules it first removes modules/, as CI does
# (design note §3.1 rule 5: native tests pass with every module deleted). Run it from a throwaway copy if you use that flag
# locally: `git worktree add --detach ../kit-native && (cd ../kit-native && scripts/test-native.sh --delete-modules)`.
set -euo pipefail
cd "$(dirname "$0")/.."
umask 002
if [ "${1:-}" = "--delete-modules" ]; then rm -rf modules; fi
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
npm ci
npm run typecheck
npm test
