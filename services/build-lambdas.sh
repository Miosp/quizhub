#!/bin/sh
# Builds target/lambda/<name>/bootstrap for arm64. Other hosts cross-compile with cargo-zigbuild, which needs
# Zig and the Rust standard library for aarch64-unknown-linux-musl.
set -eu
cd "$(dirname "$0")"
if [ "$(uname -m)" = aarch64 ]; then
  docker buildx build --platform linux/arm64 --target lambda --output type=local,dest=target/lambda .
  exit
fi

rust_target=aarch64-unknown-linux-musl
cargo zigbuild --release --locked --target "$rust_target" -p lambdas
built=$(cargo metadata --format-version 1 --no-deps | jq -r .target_directory)/$rust_target/release
for source in lambdas/src/bin/*.rs; do
  name=$(basename "$source" .rs)
  mkdir -p "target/lambda/$name"
  cp "$built/$name" "target/lambda/$name/bootstrap"
done
