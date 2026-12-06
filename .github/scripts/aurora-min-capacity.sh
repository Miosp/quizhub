#!/usr/bin/env bash
# Sets the minimum Aurora capacity that the running environment needs, outside the Data stack.
# Usage: aurora-min-capacity.sh <dev|demo|none>
#        aurora-min-capacity.sh running   (whichever environment is up, for after a Data deploy)
set -euo pipefail

readonly CLUSTER=quizhub
readonly MAX_CAPACITY=4
# A demo must not wait for the database to resume; dev may.
readonly DEMO_MIN_CAPACITY=0.5
readonly IDLE_MIN_CAPACITY=0

environment=$1
if [[ $environment == running ]]; then
  if ! status=$(aws cloudformation describe-stacks --stack-name Services-demo \
    --query 'Stacks[0].StackStatus' --output text 2>&1); then
    [[ $status == *"does not exist"* ]] || { echo "$status" >&2; exit 1; }
    status=DELETE_COMPLETE
  fi
  # A stack whose creation failed or that is being deleted runs no services.
  case "$status" in
    CREATE_FAILED | ROLLBACK_* | DELETE_*) environment=none ;;
    *) environment=demo ;;
  esac
fi

case "$environment" in
  demo) min_capacity=$DEMO_MIN_CAPACITY ;;
  dev | none) min_capacity=$IDLE_MIN_CAPACITY ;;
  *)
    echo "unknown environment: $environment" >&2
    exit 2
    ;;
esac

current=$(aws rds describe-db-clusters --db-cluster-identifier "$CLUSTER" \
  --query 'DBClusters[0].ServerlessV2ScalingConfiguration.MinCapacity' --output text)
if awk -v current="$current" -v wanted="$min_capacity" 'BEGIN { exit !(current == wanted) }'; then
  echo "minimum capacity is already $min_capacity ACU"
  exit 0
fi

aws rds modify-db-cluster --db-cluster-identifier "$CLUSTER" --apply-immediately \
  --serverless-v2-scaling-configuration "MinCapacity=$min_capacity,MaxCapacity=$MAX_CAPACITY" \
  --query 'DBCluster.Status' --output text
