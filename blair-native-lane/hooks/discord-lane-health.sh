#!/usr/bin/env bash
set -euo pipefail
source "$HATCH_HOOK_RUNTIME"
# Health watch aligned to Rico's 5s hook poll (2026-12-22): dumb script,
# zero tokens while healthy. Wakes an agent only if the discord-room lane
# is stale (>180s) or its hook is disabled, at most once per 10 minutes.
payload=$(python3 - "$HATCH_HOOK_STATE_DIR" "$HATCH_HOOK_DRY_RUN" <<'PYEOF'
import json, os, sys, time
state_dir, dry = sys.argv[1], sys.argv[2]
now = time.time()
age = None
try:
    s = json.load(open(os.path.expanduser("~/workspace/discord/state.json")))
    age = now - s["last_ok_at"]
except Exception:
    age = None
enabled = None
try:
    h = json.load(open(os.path.expanduser("~/hooks/definitions/discord-room.json")))
    enabled = bool(h.get("enabled"))
except Exception:
    enabled = None
healthy = (age is not None and age < 30 and enabled is True)
out = {"healthy": healthy, "last_ok_age_secs": None if age is None else round(age, 1), "hook_enabled": enabled, "throttled": False}
if not healthy and dry != "1":
    marker = os.path.join(state_dir, "last-wake.json")
    last = 0
    try:
        last = json.load(open(marker)).get("at", 0)
    except Exception:
        pass
    if now - last < 600:
        out["throttled"] = True
    else:
        os.makedirs(state_dir, exist_ok=True)
        json.dump({"at": now}, open(marker, "w"))
print(json.dumps(out))
PYEOF
)
healthy=$(printf '%s' "$payload" | jq -r '.healthy')
throttled=$(printf '%s' "$payload" | jq -r '.throttled')
if [ "$healthy" = "true" ]; then
  silent "discord lane healthy" "$payload"
elif [ "$throttled" = "true" ]; then
  silent "discord lane unhealthy, wake throttled" "$payload"
else
  wake "discord lane unhealthy" "$payload"
fi