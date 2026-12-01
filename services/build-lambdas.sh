#!/bin/sh
# Builds target/lambda/<name>/bootstrap for arm64. Other hosts need QEMU, or another PLATFORM to try the build.
set -eu
cd "$(dirname "$0")"
docker buildx build --platform "${PLATFORM:-linux/arm64}" --target lambda --output type=local,dest=target/lambda .
