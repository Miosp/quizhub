#!/usr/bin/env bash
# Destroys the per-session stack of one environment. Runs in the infra directory.
# Usage: destroy-session.sh <environment>
set -euo pipefail

environment=$1
stack="Services-$environment"

if ! description=$(aws cloudformation describe-stacks --stack-name "$stack" --output json 2>&1); then
  if [[ $description == *"does not exist"* ]]; then
    echo "$stack does not exist"
    exit 0
  fi
  echo "$description" >&2
  exit 1
fi

if jq -e '.Stacks[0].Tags | any(.Key == "lifetime" and .Value == "permanent")' <<<"$description" >/dev/null; then
  echo "$stack is permanent, skipped"
  exit 0
fi

# Configuration versions created while the environment was running are not part of the stack.
delete_configuration_versions() {
  local application=$1 profile version
  for profile in $(aws appconfig list-configuration-profiles --application-id "$application" \
    --query 'Items[].Id' --output text); do
    for version in $(aws appconfig list-hosted-configuration-versions --application-id "$application" \
      --configuration-profile-id "$profile" --query 'Items[].VersionNumber' --output text); do
      aws appconfig delete-hosted-configuration-version --application-id "$application" \
        --configuration-profile-id "$profile" --version-number "$version"
    done
  done
}

output() {
  jq -r --arg key "$1" '.Stacks[0].Outputs // [] | .[] | select(.OutputKey == $key) | .OutputValue' <<<"$description"
}

# A running game would otherwise keep waiting on services that no longer exist.
stop_running_executions() {
  local state_machine=$1 execution
  for execution in $(aws stepfunctions list-executions --state-machine-arn "$state_machine" \
    --status-filter RUNNING --query 'executions[].executionArn' --output text); do
    aws stepfunctions stop-execution --execution-arn "$execution" --cause "environment destroyed" >/dev/null
    echo "stopped $execution"
  done
}

for key in GameLoopArn PublishTemplateArn; do
  state_machine=$(output "$key")
  if [[ -n $state_machine ]]; then
    stop_running_executions "$state_machine" || echo "::warning::executions of $key could not be stopped"
  fi
done

application=$(output ConfigApplicationId)
if [[ -n $application ]]; then
  delete_configuration_versions "$application" || echo "::warning::configuration versions could not be deleted"
fi

npx cdk destroy "$stack" --exclusively --force -c "env=$environment"
