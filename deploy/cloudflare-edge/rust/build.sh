#!/bin/sh
# Builds src/atlas_kernels.wasm from rust/atlas-kernels and writes generated/WASM_SHA256.txt.
#   rust/build.sh           build and update the pin
#   rust/build.sh --check   build to a temp file and fail unless it equals the committed wasm (reproducibility check)
# Toolchain: rustup's stable (the Homebrew cargo on PATH has no wasm target). Paths are remapped so the output does not depend
# on where the checkout lives. The hash is reproducible for one toolchain version; the version is recorded next to the hash.
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
EDGE=$(cd "$HERE/.." && pwd)
RUSTUP=${RUSTUP:-/opt/homebrew/opt/rustup/bin/rustup}
CRATE="$HERE/atlas-kernels"
OUT="$EDGE/src/atlas_kernels.wasm"
PIN="$EDGE/generated/WASM_SHA256.txt"
export RUSTFLAGS="--remap-path-prefix=$HERE=/atlas-rust --remap-path-prefix=$HOME/.cargo=/cargo --remap-path-prefix=$HOME/.rustup=/rustup"
export CARGO_TARGET_DIR="$HERE/target"
SYSROOT=$("$RUSTUP" run stable rustc --print sysroot)
# `rustup run` leaves /opt/homebrew/bin ahead of the toolchain on PATH, and that cargo drives a rustc without the wasm target.
export RUSTC="$SYSROOT/bin/rustc"
"$SYSROOT/bin/cargo" build --release --locked --target wasm32-unknown-unknown --manifest-path "$CRATE/Cargo.toml"
BUILT="$CARGO_TARGET_DIR/wasm32-unknown-unknown/release/atlas_kernels.wasm"
HASH=$(shasum -a 256 "$BUILT" | cut -d' ' -f1)
VERSION=$("$RUSTC" --version)
if [ "${1:-}" = "--check" ]; then
  COMMITTED=$(shasum -a 256 "$OUT" | cut -d' ' -f1)
  if [ "$HASH" != "$COMMITTED" ]; then echo "NOT reproduced: rebuilt $HASH, committed $COMMITTED ($VERSION)"; exit 1; fi
  echo "reproduced: $HASH ($VERSION)"; exit 0
fi
cp "$BUILT" "$OUT"
printf '%s  src/atlas_kernels.wasm  (%s)\n' "$HASH" "$VERSION" > "$PIN"
echo "$HASH  $(wc -c < "$OUT" | tr -d ' ') bytes"
