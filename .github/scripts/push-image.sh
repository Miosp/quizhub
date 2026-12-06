#!/usr/bin/env bash
# Builds and pushes one image, unless its tag already exists: tags are immutable.
# Usage: push-image.sh <name> <context> [<target>]
set -euo pipefail

name=$1
context=$2
target=${3:-}
repository="quizhub/$name"

if error=$(aws ecr describe-images --repository-name "$repository" --image-ids "imageTag=$IMAGE_TAG" 2>&1 >/dev/null); then
  echo "$repository:$IMAGE_TAG already exists"
  exit 0
fi
if [[ $error != *ImageNotFoundException* ]]; then
  echo "$error" >&2
  exit 1
fi

docker buildx build \
  --platform linux/arm64 \
  --provenance=false \
  --sbom=false \
  ${target:+--target "$target"} \
  --tag "$REGISTRY/$repository:$IMAGE_TAG" \
  --push \
  "$context"
