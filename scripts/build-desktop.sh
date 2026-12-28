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
# Which version it is, for the app's update button (src/desktop.js).
program=../dist/vicar-desktop-$(uname -m)
printf '{"name":"%s","size":%s,"sha256":"%s"}\n' "$(sed -n 's/^version = "\(.*\)"/\1/p' Cargo.toml | head -n 1)" \
  "$(wc -c < "$program" | tr -d ' ')" "$(openssl dgst -sha256 -r "$program" | cut -d' ' -f1)" > "$program.json"
ls -l "../dist/vicar-desktop-$(uname -m)"
