#!/bin/sh
# Build the Linux desktop app and put it where the installer takes it from:
# dist/vicar-desktop-<arch>. Needs Rust and WebKitGTK's development files
# (desktop/README.md). Build on a distribution no newer than the PC's.
set -eu
cd "$(dirname "$0")/../desktop"
cargo build --release --locked
mkdir -p ../dist
target=${CARGO_TARGET_DIR:-target}
cp "$target/release/vicar-desktop" "../dist/vicar-desktop-$(uname -m)"
ls -l "../dist/vicar-desktop-$(uname -m)"
