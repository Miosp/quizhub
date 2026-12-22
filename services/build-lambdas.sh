#!/bin/sh
# Builds target/lambda/<name>/bootstrap for arm64. Other hosts cross-compile with cargo-zigbuild, which needs
# Zig, jq and the Rust standard library for aarch64-unknown-linux-musl.
set -eu
cd "$(dirname "$0")"
# Binaries of removed functions would otherwise still be deployed.
rm -rf target/lambda
if [ "$(uname -m)" = aarch64 ]; then
  # Outside of GitHub Actions, buildx ignores the cache options.
  docker buildx build --platform linux/arm64 --target lambda --output type=local,dest=target/lambda \
    --cache-from type=gha,scope=services --cache-to type=gha,scope=services,mode=max,ignore-error=true .
  exit
fi

for tool in cargo-zigbuild zig jq; do
  command -v "$tool" >/dev/null || { echo "$tool is missing" >&2; exit 1; }
done
rust_target=aarch64-unknown-linux-musl
cargo zigbuild --release --locked --target "$rust_target" -p lambdas
metadata=$(cargo metadata --format-version 1 --no-deps)
built=$(printf '%s' "$metadata" | jq -r .target_directory)/$rust_target/release
for source in lambdas/src/bin/*.rs; do
  name=$(basename "$source" .rs)
  mkdir -p "target/lambda/$name"
  cp "$built/$name" "target/lambda/$name/bootstrap"
done
