#!/usr/bin/env bash
# Usage: aurora-min-capacity.sh <ACU>
set -euo pipefail

readonly CLUSTER=quizhub
readonly MAX_CAPACITY=4
min_capacity=$1

current=$(aws rds describe-db-clusters --db-cluster-identifier "$CLUSTER" \
  --query 'DBClusters[0].ServerlessV2ScalingConfiguration.MinCapacity' --output text)
if awk -v current="$current" -v wanted="$min_capacity" 'BEGIN { exit !(current == wanted) }'; then
  echo "minimum capacity is already $min_capacity ACU"
  exit 0
fi

aws rds modify-db-cluster --db-cluster-identifier "$CLUSTER" --apply-immediately \
  --serverless-v2-scaling-configuration "MinCapacity=$min_capacity,MaxCapacity=$MAX_CAPACITY" \
  --query 'DBCluster.Status' --output text
