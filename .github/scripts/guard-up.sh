#!/usr/bin/env bash
# Refuses a deployment while another environment exists or a game is running.
set -euo pipefail

stack="Services-$ENVIRONMENT"

stack_status() {
  local output
  if output=$(aws cloudformation describe-stacks --stack-name "$1" --query 'Stacks[0].StackStatus' --output text 2>&1); then
    echo "$output"
  elif [[ $output == *"does not exist"* ]]; then
    echo NONE
  else
    echo "$output" >&2
    return 1
  fi
}

for other in dev demo; do
  [[ $other == "$ENVIRONMENT" ]] && continue
  status=$(stack_status "Services-$other")
  if [[ $status != NONE ]]; then
    echo "::error::Services-$other exists ($status). Only one environment can have the public address."
    exit 1
  fi
done

status=$(stack_status "$stack")
case "$status" in
  NONE) exit 0 ;;
  *_IN_PROGRESS)
    echo "::error::$stack is $status"
    exit 1
    ;;
esac

game_loop=$(aws cloudformation describe-stacks --stack-name "$stack" \
  --query "Stacks[0].Outputs[?OutputKey=='GameLoopArn'].OutputValue" --output text)
# A stack whose creation failed has no outputs and no games.
[[ -z $game_loop || $game_loop == None ]] && exit 0

running=$(aws stepfunctions list-executions --state-machine-arn "$game_loop" --status-filter RUNNING \
  --query 'length(executions)' --output text)
if [[ $running != 0 ]]; then
  echo "::error::$running game(s) are running; a deployment would reset their capacity."
  exit 1
fi
