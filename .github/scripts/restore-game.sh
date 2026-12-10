#!/usr/bin/env bash
# Brings back the items of one game from the point-in-time backups of the `game` table: restores the table as it
# was at that time into a temporary table, copies the game's items back and deletes the temporary table. Items
# that still exist are left as they are.
# Usage: restore-game.sh <game id> <time before the loss, e.g. 2026-12-10T14:05:00Z>
set -euo pipefail

game_id=$1
restore_time=$2
readonly TABLE=game
# A restore of a small table takes minutes; each wait gives up after 25 of them.
readonly RESTORE_WAITS=4
temporary="$TABLE-restore-$(date -u +%Y%m%d%H%M%S)"

cleanup() {
  if aws dynamodb describe-table --table-name "$temporary" >/dev/null 2>&1; then
    # A table that is still being restored cannot be deleted yet.
    aws dynamodb wait table-exists --table-name "$temporary" ||
      { echo "delete the table $temporary once it is ACTIVE" >&2; return; }
    aws dynamodb delete-table --table-name "$temporary" --query 'TableDescription.TableStatus' --output text
  fi
}
trap cleanup EXIT

echo "restoring $TABLE as of $restore_time into $temporary"
aws dynamodb restore-table-to-point-in-time --source-table-name "$TABLE" --target-table-name "$temporary" \
  --restore-date-time "$restore_time" --billing-mode-override PAY_PER_REQUEST \
  --query 'TableDescription.TableStatus' --output text
for ((wait = 1; ; wait++)); do
  aws dynamodb wait table-exists --table-name "$temporary" && break
  ((wait < RESTORE_WAITS)) || { echo "the restore did not finish" >&2; exit 1; }
done

items_of() {
  aws dynamodb query --table-name "$temporary" --key-condition-expression 'pk = :pk' \
    --expression-attribute-values "{\":pk\":{\"S\":\"$1\"}}" --output json | jq -c '.Items[]'
}
items=$(items_of "GAME#$game_id")
[[ -n $items ]] || { echo "the game had no items at $restore_time" >&2; exit 1; }
# Players find the game through the item of its PIN.
pin=$(jq -r 'select(.sk.S == "META") | .pin.S // empty' <<<"$items")
[[ -z $pin ]] || items+=$'\n'$(items_of "PIN#$pin")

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
