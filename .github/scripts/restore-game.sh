#!/usr/bin/env bash
# Brings back the items of one game from the point-in-time backups of the `game` table: restores the table as it
# was at that time into a temporary table, copies the game's items back and deletes the temporary table. Items
# that still exist are left as they are.
# Usage: restore-game.sh <game id> <time before the loss, e.g. 2026-12-10T14:05:00Z>
set -euo pipefail

game_id=$1
restore_time=$2
readonly TABLE=game
temporary="$TABLE-restore-$(date -u +%Y%m%d%H%M%S)"

cleanup() {
  if aws dynamodb describe-table --table-name "$temporary" >/dev/null 2>&1; then
    aws dynamodb delete-table --table-name "$temporary" --query 'TableDescription.TableStatus' --output text
  fi
}
trap cleanup EXIT

echo "restoring $TABLE as of $restore_time into $temporary"
aws dynamodb restore-table-to-point-in-time --source-table-name "$TABLE" --target-table-name "$temporary" \
  --restore-date-time "$restore_time" --billing-mode-override PAY_PER_REQUEST \
  --query 'TableDescription.TableStatus' --output text
# Restores take minutes; the waiter gives up after 25 of them, so it is asked again.
until aws dynamodb wait table-exists --table-name "$temporary" 2>/dev/null; do :; done

items=$(aws dynamodb query --table-name "$temporary" --key-condition-expression 'pk = :pk' \
  --expression-attribute-values "{\":pk\":{\"S\":\"GAME#$game_id\"}}" --output json | jq -c '.Items[]')
[[ -n $items ]] || { echo "the game had no items at $restore_time" >&2; exit 1; }

restored=0 kept=0
now=$(date +%s)
expired=0
while IFS= read -r item; do
  if (($(jq -r '.ttl.N // "0"' <<<"$item" | cut -d. -f1) < now)); then expired=$((expired + 1)); fi
  if error=$(aws dynamodb put-item --table-name "$TABLE" --item "$item" \
    --condition-expression 'attribute_not_exists(pk)' 2>&1); then
    restored=$((restored + 1))
  elif [[ $error == *ConditionalCheckFailedException* ]]; then
    kept=$((kept + 1))
  else
    echo "$error" >&2
    exit 1
  fi
done <<<"$items"

echo "game $game_id: $restored items restored, $kept still existed"
if ((expired > 0)); then
  echo "$expired restored items are past their expiry time, so DynamoDB will remove them again" >&2
fi
