#!/usr/bin/env bash
# Fails the Aurora writer over to the reader while a running environment serves the marketplace, and reports how
# long the marketplace could not read the database and whether the services reconnected without a restart.
# Usage: aurora-failover-check.sh <dev|demo>
set -euo pipefail

environment=$1
readonly CLUSTER=quizhub
readonly BASE_URL=${BASE_URL:-https://play.quizhub.ludwina.top}
readonly PROBE_INTERVAL_SECONDS=1
readonly PROBE_TIMEOUT_SECONDS=10
readonly WAKE_LIMIT_SECONDS=120
readonly FAILOVER_LIMIT_SECONDS=600
readonly SETTLE_SECONDS=30
readonly POLL_SECONDS=5
# A listed template proves that the page read the database, which a streamed error page does not.
readonly TEMPLATE_LINK='href="/marketplace/[0-9a-f-]{36}"'
readonly DATABASE_SERVICES=(library hosts)

probe_log=$(mktemp)
probe_pid=
trap 'kill "$probe_pid" 2>/dev/null || true; rm -f "$probe_log"' EXIT

cluster_name=$(aws cloudformation describe-stacks --stack-name "Services-$environment" \
  --query "Stacks[0].Outputs[?OutputKey=='ClusterName'].OutputValue" --output text)

writer() {
  aws rds describe-db-clusters --db-cluster-identifier "$CLUSTER" \
    --query 'DBClusters[0].DBClusterMembers[?IsClusterWriter].DBInstanceIdentifier' --output text
}

zone_of() {
  aws rds describe-db-instances --db-instance-identifier "$1" --query 'DBInstances[0].AvailabilityZone' --output text
}

task_arns() {
  local service
  for service in "${DATABASE_SERVICES[@]}"; do
    aws ecs list-tasks --cluster "$cluster_name" --service-name "$service" --query 'taskArns' --output text
  done | tr '\t' '\n' | sort
}

probe() {
  while true; do
    local sent body
    sent=$(date +%s)
    # The body is read whole, so that a match early in the page does not cut off curl.
    if body=$(curl -sf --max-time "$PROBE_TIMEOUT_SECONDS" "$BASE_URL/marketplace") && grep -Eq "$TEMPLATE_LINK" <<<"$body"; then
      echo "$sent up"
    else
      echo "$sent down"
    fi
    sleep "$PROBE_INTERVAL_SECONDS"
  done
}

probe >"$probe_log" &
probe_pid=$!

echo "waiting until the marketplace reads the database"
deadline=$((SECONDS + WAKE_LIMIT_SECONDS))
until grep -q ' up$' "$probe_log"; do
  ((SECONDS < deadline)) || { echo "the marketplace did not answer within $WAKE_LIMIT_SECONDS s" >&2; exit 1; }
  sleep "$POLL_SECONDS"
done

old_writer=$(writer)
old_zone=$(zone_of "$old_writer")
tasks_before=$(task_arns)
started=$(date +%s)
echo "failing over from $old_writer ($old_zone)"
aws rds failover-db-cluster --db-cluster-identifier "$CLUSTER" --query 'DBCluster.Status' --output text

deadline=$((SECONDS + FAILOVER_LIMIT_SECONDS))
while true; do
  status=$(aws rds describe-db-clusters --db-cluster-identifier "$CLUSTER" --query 'DBClusters[0].Status' --output text)
  new_writer=$(writer)
  [[ $status == available && $new_writer != "$old_writer" ]] && break
  ((SECONDS < deadline)) || { echo "the failover did not finish within $FAILOVER_LIMIT_SECONDS s" >&2; exit 1; }
  sleep "$POLL_SECONDS"
done
sleep "$SETTLE_SECONDS"
kill "$probe_pid"

# The longest time from a failed probe to the next successful one, after the failover started. Probes are sent
# at least a second apart, longer when they wait for their timeout, so the time comes from when they were sent.
read -r longest_down down_probes total_probes < <(awk -v started="$started" '
  $1 < started { next }
  { total++; last = $1 }
  $2 == "down" { down++; if (!since) since = $1; next }
  since { if ($1 - since > longest) longest = $1 - since; since = 0 }
  END { if (since && last - since > longest) longest = last - since; printf "%d %d %d\n", longest, down, total }' "$probe_log")

echo "writer: $old_writer ($old_zone) -> $new_writer ($(zone_of "$new_writer"))"
echo "marketplace without database: longest $longest_down s, $down_probes of $total_probes probes failed"
# Autoscaling may add tasks meanwhile; a restart shows as a task that is gone.
stopped=$(comm -23 <(echo "$tasks_before") <(task_arns))
if [[ -z $stopped ]]; then
  echo "services reconnected without a restart: ${DATABASE_SERVICES[*]} kept their tasks"
else
  echo "tasks of ${DATABASE_SERVICES[*]} stopped during the failover:" >&2
  echo "$stopped" >&2
  exit 1
fi
echo "RDS events:"
aws rds describe-events --source-type db-cluster --source-identifier "$CLUSTER" \
  --start-time "$(date -u -d "@$started" +%Y-%m-%dT%H:%M:%SZ)" --query 'Events[].[Date,Message]' --output text
