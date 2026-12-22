#!/usr/bin/env bash
# Holds the nightly teardown until the UTC time in KEEP_UP_UNTIL, for example 2027-02-01T18:00Z.
# A malformed value or a time too far ahead does not hold it, so a typo cannot keep a stack alive for months.
set -euo pipefail

MAX_HOURS_AHEAD=24
UTC_TIME='^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(:[0-9]{2})?Z$'

keep_up_until=${KEEP_UP_UNTIL:-}

decide() {
  echo "hold=$1" >> "$GITHUB_OUTPUT"
  exit 0
}

report() {
  local level=$1 message=$2
  echo "::$level::$message"
  echo "$message" >> "$GITHUB_STEP_SUMMARY"
}

if [[ -z $keep_up_until ]]; then
  decide false
fi
if [[ ! $keep_up_until =~ $UTC_TIME ]] || ! until=$(date -u -d "$keep_up_until" +%s 2>/dev/null); then
  report warning "KEEP_UP_UNTIL is ignored: '$keep_up_until' is not a UTC time like 2027-02-01T18:00Z."
  decide false
fi
now=$(date -u +%s)
if ((until <= now)); then
  decide false
fi
if ((until > now + MAX_HOURS_AHEAD * 3600)); then
  report warning "KEEP_UP_UNTIL is ignored: $keep_up_until is more than $MAX_HOURS_AHEAD hours ahead."
  decide false
fi
report notice "Teardown skipped: KEEP_UP_UNTIL is $keep_up_until. The first nightly run after that time destroys the environment; the down workflow does it at once."
decide true
