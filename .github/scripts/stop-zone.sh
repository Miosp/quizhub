#!/usr/bin/env bash
# Stops the tasks of web and game in one Availability Zone, to show that a running game goes on in the other zones.
# These two, because players need only them during a game and they always run in at least two zones. library and
# hosts have a single task in dev, so stopping it would show a missing replica instead of a lost zone.
# ECS starts replacements right away, and may place them in the same zone.
# Usage: stop-zone.sh <dev|demo> <zone, e.g. eu-central-1a>
set -euo pipefail

environment=$1
zone=$2
readonly SERVICES=(web game)
readonly PARALLEL_STOPS=10

cluster=$(aws cloudformation describe-stacks --stack-name "Services-$environment" \
  --query "Stacks[0].Outputs[?OutputKey=='ClusterName'].OutputValue" --output text)

# The load balancer decides whether a web task gets requests; the other services have a container health check.
target_group=$(aws ecs describe-services --cluster "$cluster" --services web \
  --query 'services[0].loadBalancers[0].targetGroupArn' --output text)
healthy_web_addresses=$(aws elbv2 describe-target-health --target-group-arn "$target_group" \
  --query "TargetHealthDescriptions[?TargetHealth.State=='healthy'].Target.Id" --output json)

tasks='[]'
for service in "${SERVICES[@]}"; do
  arns=$(aws ecs list-tasks --cluster "$cluster" --service-name "$service" --query 'taskArns' --output json)
  [[ $arns != '[]' ]] || { echo "$service has no tasks in $environment" >&2; exit 1; }
  described=$(aws ecs describe-tasks --cluster "$cluster" --tasks "$arns" --query 'tasks' --output json)
  tasks=$(jq --arg service "$service" --argjson healthy_web "$healthy_web_addresses" --argjson known "$tasks" '
    $known + map({
      arn: .taskArn,
      service: $service,
      zone: .availabilityZone,
      healthy: (if $service == "web"
        then .containers[0].networkInterfaces[0].privateIpv4Address | IN($healthy_web[])
        else .healthStatus == "HEALTHY" end)
    })' <<<"$described")
done

# One line for each other zone, for example "eu-central-1b: 2 game, 2 web".
healthy_elsewhere=$(jq -r --arg zone "$zone" 'map(select(.zone != $zone and .healthy)) | group_by(.zone)[]
  | "\(.[0].zone): \(group_by(.service) | map("\(length) \(.[0].service)") | join(", "))"' <<<"$tasks")

mapfile -t stopping < <(jq -r --arg zone "$zone" '.[] | select(.zone == $zone).arn' <<<"$tasks")
if ((${#stopping[@]} == 0)); then
  echo "no task to stop in $zone; healthy tasks:" >&2
  echo "$healthy_elsewhere" >&2
  exit 1
fi
for service in "${SERVICES[@]}"; do
  if ! grep -qw "$service" <<<"$healthy_elsewhere"; then
    echo "not stopping $zone: no healthy task of $service would be left in another zone" >&2
    exit 1
  fi
done

printf '%s\n' "${stopping[@]}" | xargs -n 1 -P "$PARALLEL_STOPS" \
  aws ecs stop-task --cluster "$cluster" --reason "stop-zone.sh $zone" --task >/dev/null
echo "stopped ${#stopping[@]} tasks in $zone; healthy tasks left:"
echo "$healthy_elsewhere"
