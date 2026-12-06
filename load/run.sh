#!/bin/sh
# Runs one scenario and uploads its summary. The time limit holds whatever the scenario itself does.
set -eu

SCENARIO="${SCENARIO:-smoke}"
SUMMARY_FILE=/tmp/summary.json
KILL_AFTER=30s

case "$SCENARIO" in
  smoke) TIME_LIMIT=5m ;;
  join-storm) TIME_LIMIT=6m ;;
  step) TIME_LIMIT=10m ;;
  marketplace | game | steady) TIME_LIMIT=30m ;;
  *)
    echo "unknown scenario" >&2
    exit 2
    ;;
esac

status=0
SUMMARY_FILE="$SUMMARY_FILE" timeout -k "$KILL_AFTER" "$TIME_LIMIT" \
  k6 run --no-usage-report --quiet "/load/scenarios/$SCENARIO.js" || status=$?

if [ -n "${RESULTS_BUCKET:-}" ] && [ -f "$SUMMARY_FILE" ]; then
  key="${RESULTS_PREFIX:-k6/}${ENVIRONMENT:-local}/$(date -u +%Y-%m-%dT%H-%M-%SZ)-$SCENARIO.json"
  timeout 60s aws s3 cp --only-show-errors "$SUMMARY_FILE" "s3://$RESULTS_BUCKET/$key"
fi
exit "$status"
