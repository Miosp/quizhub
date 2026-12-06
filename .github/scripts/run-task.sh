#!/usr/bin/env bash
# Runs a one-off task and fails unless it succeeds within its time limit.
# Usage: run-task.sh <Migrate|Loadgen> <limit in seconds>
set -euo pipefail

task=$1
limit_seconds=$2
readonly POLL_SECONDS=10
stack="Services-$ENVIRONMENT"

output() {
  local value
  value=$(aws cloudformation describe-stacks --stack-name "$1" \
    --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue" --output text)
  [[ -n $value && $value != None ]] || { echo "stack $1 has no output $2" >&2; return 1; }
  echo "$value"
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

exit_code=$(jq -r '.containers[0].exitCode // "none"' <<<"$state")
if [[ $exit_code != 0 ]]; then
  echo "::error::$task failed with exit code $exit_code: $(jq -r '.stoppedReason // "unknown reason"' <<<"$state")"
  exit 1
fi
