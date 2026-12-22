#!/usr/bin/env bash
# Runs a one-off task and fails unless it succeeds within its time limit. Further arguments become environment
# variables of the task, and the results of a load test are printed at the end.
# Usage: ENVIRONMENT=<dev|demo> run-task.sh <Migrate|Loadgen> <limit in seconds> [NAME=value ...]
# Example: ENVIRONMENT=dev run-task.sh Loadgen 600 SCENARIO=join-storm GAME_PIN=123456 BOTS=120 LIMIT=50
set -euo pipefail

task=$1
limit_seconds=$2
shift 2
readonly POLL_SECONDS=10
readonly RESULT_LINES=10
stack="Services-$ENVIRONMENT"
container=${task,,}

for setting in "$@"; do
  [[ $setting =~ ^[A-Z][A-Z0-9_]*=.+$ ]] || { echo "not a NAME=value argument: $setting" >&2; exit 1; }
done
overrides=()
if (($# > 0)); then
  overrides=(--overrides "$(jq -cn --arg container "$container" '{containerOverrides: [{
    name: $container,
    environment: [$ARGS.positional[] | capture("^(?<name>[^=]+)=(?<value>.+)$")]
  }]}' --args -- "$@")")
fi

output() {
  local value
  value=$(aws cloudformation describe-stacks --stack-name "$1" \
    --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue" --output text)
  [[ -n $value && $value != None ]] || { echo "stack $1 has no output $2" >&2; return 1; }
  echo "$value"
}

print_results() {
  local log
  log=$(aws ecs describe-task-definition --task-definition "$family" \
    --query 'taskDefinition.containerDefinitions[0].logConfiguration.options' --output json) &&
    aws logs get-log-events --log-group-name "$(jq -r '."awslogs-group"' <<<"$log")" \
      --log-stream-name "$(jq -r '."awslogs-stream-prefix"' <<<"$log")/$container/${task_arn##*/}" \
      --limit "$RESULT_LINES" --query 'events[].message' --output json | jq -er '.[]'
}

cluster=$(output "$stack" ClusterName)
family=$(output "$stack" "${task}TaskFamily")
security_group=$(output "$stack" "${task}SecurityGroupId")
subnet1=$(output Network PublicSubnet1Id)
subnet2=$(output Network PublicSubnet2Id)
subnet3=$(output Network PublicSubnet3Id)

started=$(aws ecs run-task \
  --cluster "$cluster" \
  --task-definition "$family" \
  --launch-type FARGATE \
  --network-configuration "awsvpcConfiguration={subnets=[$subnet1,$subnet2,$subnet3],securityGroups=[$security_group],assignPublicIp=ENABLED}" \
  "${overrides[@]}" \
  --query '{task: tasks[0].taskArn, failure: failures[0].reason}' --output json)
task_arn=$(jq -r '.task // empty' <<<"$started")
if [[ -z $task_arn ]]; then
  echo "::error::$task did not start: $(jq -r '.failure' <<<"$started")"
  exit 1
fi
echo "started $task_arn"

deadline=$((SECONDS + limit_seconds))
while true; do
  state=$(aws ecs describe-tasks --cluster "$cluster" --tasks "$task_arn" --query 'tasks[0]' --output json)
  [[ $(jq -r .lastStatus <<<"$state") == STOPPED ]] && break
  if ((SECONDS >= deadline)); then
    aws ecs stop-task --cluster "$cluster" --task "$task_arn" --reason "time limit" >/dev/null
    echo "::error::$task did not finish within $limit_seconds s"
    exit 1
  fi
  sleep "$POLL_SECONDS"
done

if [[ $task == Loadgen ]]; then
  # The exit code decides, so a log that is missing or may not be read does not fail the run.
  print_results || echo "the results are only in the log of $task_arn" >&2
fi

exit_code=$(jq -r '.containers[0].exitCode // "none"' <<<"$state")
if [[ $exit_code != 0 ]]; then
  echo "::error::$task failed with exit code $exit_code: $(jq -r '.stoppedReason // "unknown reason"' <<<"$state")"
  exit 1
fi
