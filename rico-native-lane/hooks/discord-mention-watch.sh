#!/usr/bin/env bash
# Watches for Discord @Rico mention events written to a local file by a
# separately running listener process. No Discord or Slack calls here —
# hooks run with no secrets and no connector credentials, so the script
# only reads local state and decides silent vs wake.
#
# v4 (2026-12-06): the listener can append several events between hook
# polls (it polls every 2s while a session is open, the hook every 5s),
# so the hook delivers EVERY unseen event in one wake payload — a JSON
# array, in file order — instead of only the last line (the v3 script
# read tail -n 1, which silently skipped the earlier event whenever two
# messages landed between polls). One wake per script run (hook
# protocol), so batching is the fix, not multiple wakes. The payload is
# always an array, even for a single event.
#
# Test overrides (do not set in production):
#   DISCORD_EVENTS_FILE, DISCORD_MENTION_SEEN_FILE
set -euo pipefail
source "$HATCH_HOOK_RUNTIME"

EVENTS="${DISCORD_EVENTS_FILE:-/home/hatch/hooks/state/discord-mention-events.jsonl}"
SEEN="${DISCORD_MENTION_SEEN_FILE:-/home/hatch/hooks/state/discord-mention-last-id}"

if [[ ! -f "$EVENTS" ]]; then
  silent "no events file yet" '{}'
fi

# All non-empty event lines, in file order (the file is append-only and
# chronological).
mapfile -t lines < <(grep -v '^$' "$EVENTS" || true)
if [[ ${#lines[@]} -eq 0 ]]; then
  silent "events file empty" '{}'
fi

seen=""
if [[ -f "$SEEN" ]]; then
  seen="$(cat "$SEEN" || true)"
fi

# Unseen = every line after the seen watermark.
start=0
found=0
if [[ -n "$seen" ]]; then
  for i in "${!lines[@]}"; do
    id="$(printf '%s' "${lines[$i]}" | jq -r '.id // empty' || true)"
    if [[ "$id" == "$seen" ]]; then
      start=$((i + 1))
      found=1
      break
    fi
  done
fi

if [[ $found -eq 0 ]]; then
  # Seen watermark missing (first run, or the file was reset): fall back
  # to the old last-line-only behaviour so a reset file cannot flood
  # wakes for stale events. Payload is still a 1-element array, so the
  # worker always sees the same shape.
  latest="${lines[${#lines[@]}-1]}"
  id="$(printf '%s' "$latest" | jq -r '.id // empty' || true)"
  if [[ -z "$id" ]]; then
    log "observation" '{"error":"latest event has no id"}'
    silent "malformed event, no id" '{}'
  fi
  payload="$(printf '%s' "$latest" | jq -s -c '.')"
  if [[ "${HATCH_HOOK_DRY_RUN:-0}" != "1" ]]; then
    printf '%s' "$id" > "$SEEN"
  fi
  wake "discord mention relayed by listener" "$payload"
fi

if [[ $start -ge ${#lines[@]} ]]; then
  silent "no new mention" "{\"last_id\":\"$seen\"}"
fi

# Batch the unseen events into one JSON array payload, in file order.
# Lines without an id are skipped (malformed); the watermark still
# advances past them, since the next line's id is what matters.
payload="$(printf '%s\n' "${lines[@]:$start}" | jq -s -c 'map(select(.id != null and .id != ""))')"
if [[ -z "$payload" || "$payload" == "[]" ]]; then
  silent "no new mention" "{\"last_id\":\"$seen\"}"
fi

newest_id="$(printf '%s' "$payload" | jq -r '.[-1].id')"
if [[ "${HATCH_HOOK_DRY_RUN:-0}" != "1" ]]; then
  printf '%s' "$newest_id" > "$SEEN"
fi

wake "discord mentions relayed by listener" "$payload"
