#!/usr/bin/env bash
# Waits for the ci run of a commit on main and fails unless it succeeded. The timeout of the job limits the wait.
set -euo pipefail

POLL_SECONDS=20

ci_result() {
  gh run list --workflow ci --event push --commit "$GITHUB_SHA" --limit 1 --json status,conclusion |
    jq -r 'if length == 0 then "missing" elif .[0].status == "completed" then .[0].conclusion else "unfinished" end'
}

result=$(ci_result)
while [[ $result == unfinished ]]; do
  echo "ci has not finished for $GITHUB_SHA"
  sleep "$POLL_SECONDS"
  result=$(ci_result)
done
if [[ $result != success ]]; then
  echo "::error::Only a commit with green tests can be deployed. The ci run of $GITHUB_SHA: $result."
  exit 1
fi
