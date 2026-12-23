#!/usr/bin/env bash
# Restore/check Blair's Discord lane. The lane is hook-driven (see RUNBOOK.md):
# the discord-room hook polls Discord every 5s through listener.py --once.
# This script verifies one poll works and reports state freshness.
# Re-enabling a disabled hook is done with the hooks tools, not here.
set -euo pipefail
mkdir -p /home/hatch/hooks/state /home/hatch/workspace/discord
python3 /home/hatch/workspace/discord/listener.py --once
python3 - <<'EOF'
import json, time
s = json.load(open("/home/hatch/workspace/discord/state.json"))
print("last_ok_age_secs", round(time.time() - s["last_ok_at"], 1))
print("watermarks", s["watermarks"])
print("session_open", s["session_open"])
EOF
