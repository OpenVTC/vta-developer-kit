#!/usr/bin/env bash
# Builds the wheel for this machine's architecture, linked against glibc 2.28 (zig does the linking), so it installs
# on any current Linux, python:*-slim images included. Needs Rust (the kit's toolchain) and uv; whoever installs the
# wheel needs neither. The first build compiles the VTI crates: expect minutes and several GB.
#
#   examples/python-connect/build-wheel.sh [OUTPUT_DIR]     # default: examples/python-connect/dist
#
# Never built with the `fake-vta` feature: the wheel holds the real service only.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
out=$(mkdir -p "${1:-$here/dist}" && cd "${1:-$here/dist}" && pwd)
cd "$here"
uvx --from maturin==1.17.3 --with ziglang==0.15.2 maturin build --release --locked --zig \
  --compatibility manylinux_2_28 --out "$out"
