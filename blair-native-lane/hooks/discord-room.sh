#!/usr/bin/env bash
set -euo pipefail
source "$HATCH_HOOK_RUNTIME"
# Poll Discord once (listener appends wake events), then deliver unseen events
# coalesced: while a wake turn holds the claim, new events accumulate instead
# of spawning serial turns. Typing fires at wake time, not send time.
if ! python3 "$HOME/workspace/discord/listener.py" --once 2>>"$HOME/workspace/discord/listener.log"; then
  log "discord poll failed" '{}'
fi
payload=$(python3 - "$HATCH_HOOK_STATE_DIR" "$HATCH_HOOK_DRY_RUN" <<'PYEOF'
import json, os, sys, time
state_dir, dry = sys.argv[1], sys.argv[2]
events_path = os.path.expanduser("~/hooks/state/discord-mention-events.jsonl")
seen_path = os.path.join(state_dir, "seen-ids.json")
claim_path = os.path.expanduser("~/workspace/discord/claim.json")
seen = set()
if os.path.exists(seen_path):
    try:
        seen = set(json.load(open(seen_path)))
    except Exception:
        seen = set()
unseen = []
if os.path.exists(events_path):
    for line in open(events_path):
        line = line.strip()
        if not line:
            continue
        try:
            e = json.loads(line)
        except Exception:
            continue
        if e.get("id") not in seen:
            unseen.append(e)
if not unseen:
    print(json.dumps({"events": [], "held": False}))
    sys.exit(0)
# Single-flight claim: a live wake turn is already working; hold events so
# they coalesce into the next turn as one batch. Claim expires after 120s.
if dry != "1" and os.path.exists(claim_path):
    try:
        claim = json.load(open(claim_path))
        if time.time() - claim.get("claimed_at", 0) < 120:
            print(json.dumps({"events": [], "held": True, "pending": len(unseen)}))
            sys.exit(0)
    except Exception:
        pass
batch = unseen[:20]
if dry != "1":
    seen.update(e["id"] for e in batch)
    os.makedirs(state_dir, exist_ok=True)
    json.dump(list(seen)[-500:], open(seen_path, "w"))
    json.dump({"claimed_at": time.time(), "event_ids": [e["id"] for e in batch]},
              open(claim_path, "w"))
print(json.dumps({"events": batch, "held": False}))
PYEOF
)
count=$(printf '%s' "$payload" | jq '.events | length')
held=$(printf '%s' "$payload" | jq -r '.held')
if [ "$count" -gt 0 ]; then
  if [ "$HATCH_HOOK_DRY_RUN" != "1" ]; then
    for ch in $(printf '%s' "$payload" | jq -r '[.events[].channel_id] | unique[]'); do
      python3 "$HOME/workspace/custom-connectors/custom.discord/bin/discord_bot.py" typing "$ch" >/dev/null 2>&1 || true
    done
  fi
  wake "discord room events" "$payload"
elif [ "$held" = "true" ]; then
  silent "lane claimed, events coalescing" "$payload"
else
  silent "no new discord room events" '{}'
fi