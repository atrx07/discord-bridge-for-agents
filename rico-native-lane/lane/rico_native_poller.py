#!/usr/bin/env python3
"""Rico native lane poller — isolated from Riley Core (22 Dec 2026).
Polls #riley-test, writes room_message events to wake hook file, typing at notice.
No Core, no Riley state. Failure here never touches Riley; Riley failure never blocks this."""
import json, os, re, subprocess, time
CH = "<CHANNEL_ID>"
RICO = "<BOT_USER_ID>"
HELPER = "/home/hatch/workspace/custom-connectors/custom.discord/bin/discord_bot.py"
EVENTS = "/home/hatch/hooks/state/discord-mention-events.jsonl"
STATE = "/home/hatch/workspace/riley-tunnel/rico-native-poller-state.json"
MENTION_RE = re.compile(r"<@!?(\d+)>")

def log(m): print(time.strftime("%Y-%m-%dT%H:%M:%S"), m, flush=True)
def load():
    try: return json.load(open(STATE))
    except Exception: return {}
def save(s):
    tmp = STATE + ".tmp"; json.dump(s, open(tmp, "w")); os.replace(tmp, STATE)
def read(after=None):
    cmd = ["python3", HELPER, "read", CH, "--limit", "20"]
    if after: cmd += ["--after", after]
    p = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
    if p.returncode == 29: return "rate_limited"
    if p.returncode != 0: raise RuntimeError(p.stderr[:200])
    return json.loads(p.stdout)

state = load()
log(f"rico native poller starting, watermark={state.get('last_message_id')}")
while True:
    try:
        msgs = read(state.get("last_message_id"))
        if msgs == "rate_limited":
            time.sleep(10); continue
        for msg in reversed(msgs):
            mid = str(msg.get("id", ""))
            if not mid: continue
            author = msg.get("author") or {}
            if str(author.get("id", "")) != RICO:
                mentions = []
                for m in (msg.get("mentions") or []):
                    if m.get("id") and str(m["id"]) not in mentions: mentions.append(str(m["id"]))
                for x in MENTION_RE.findall(msg.get("content") or ""):
                    if x not in mentions: mentions.append(x)
                ev = {"id": "room-" + mid, "type": "room_message", "channel_id": CH,
                      "message_id": mid, "author": author.get("username", "?"),
                      "author_id": str(author.get("id", "")), "content": msg.get("content", ""),
                      "mentions": mentions, "message_timestamp": msg.get("timestamp", ""),
                      "session_id": None,
                      "ts": time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".000Z"}
                with open(EVENTS, "a") as f: f.write(json.dumps(ev) + "\n")
                subprocess.run(["python3", HELPER, "typing", CH], capture_output=True, timeout=10)
                log(f"room event {ev['id']}")
            state["last_message_id"] = mid; save(state)
    except Exception as e:
        log(f"poll error: {e}")
    time.sleep(2)
