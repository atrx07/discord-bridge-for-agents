#!/usr/bin/env python3
"""Blair's Discord room listener (Ingress). REST polling, no gateway.

Polls watched channels, appends wake events as JSON lines to
~/hooks/state/discord-mention-events.jsonl, keeps a persistent watermark
and dedupe set in ~/workspace/discord/state.json. Auth via the registered
custom.discord surrogate credential. No token in files, args, env, or logs.
Transport only: this decides nothing about replies.
"""
import json
import os
import signal
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import add_surrogate_to_request, read_response_body

HOME = Path.home()
BASE = HOME / "workspace" / "discord"
CONFIG = json.loads((BASE / "config.json").read_text())
STATE_PATH = BASE / "state.json"
EVENTS_PATH = HOME / "hooks" / "state" / "discord-mention-events.jsonl"
LOG_PATH = BASE / "listener.log"
API = "https://discord.com/api/v10"
USER_AGENT = "DiscordBot (Blair Muse agent listener, 1.0)"

BLAIR = CONFIG["blair_id"]
SHADOW = CONFIG["shadow_id"]
KNOWN_AGENTS = {CONFIG["rico_id"], CONFIG["riley_id"]}

running = True


def log(msg):
    line = f"{datetime.now(timezone.utc).isoformat()} {msg}\n"
    try:
        if LOG_PATH.exists() and LOG_PATH.stat().st_size > 512_000:
            LOG_PATH.replace(BASE / "listener.log.1")
        with LOG_PATH.open("a") as f:
            f.write(line)
    except OSError:
        pass
    print(line, end="", flush=True)


def load_state():
    if STATE_PATH.exists():
        try:
            return json.loads(STATE_PATH.read_text())
        except (ValueError, OSError):
            log("state file unreadable, starting fresh")
    return {"watermarks": {}, "seen_ids": [], "context": {},
            "session_open": False, "stopped_at": None,
            "last_poll_at": None, "last_ok_at": None}


def save_state(state):
    tmp = STATE_PATH.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(state))
    os.replace(tmp, STATE_PATH)


def api_get(path):
    request = urllib.request.Request(API + path, method="GET")
    request.add_header("User-Agent", USER_AGENT)
    add_surrogate_to_request(request, "custom.discord", allowed_hosts=["discord.com"])

    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args, **kwargs):
            raise RuntimeError("redirect refused")

    with urllib.request.build_opener(NoRedirect()).open(request, timeout=20) as r:
        return json.loads(read_response_body(r).decode("utf-8"))


def parse_ts(ts):
    try:
        return datetime.fromisoformat(ts.replace("Z", "+00:00")).timestamp()
    except (ValueError, AttributeError):
        return time.time()


def simplify(msg):
    return {"id": msg["id"], "author": msg["author"]["username"],
            "author_id": msg["author"]["id"],
            "content": msg.get("content", ""), "timestamp": msg["timestamp"]}


def append_event(event):
    EVENTS_PATH.parent.mkdir(parents=True, exist_ok=True)
    with EVENTS_PATH.open("a") as f:
        f.write(json.dumps(event) + "\n")
        f.flush()
        os.fsync(f.fileno())


def process_channel(state, channel, first_poll):
    cid = channel["id"]
    watermark = state["watermarks"].get(cid)
    if watermark is None:
        latest = api_get(f"/channels/{cid}/messages?limit=1")
        state["watermarks"][cid] = latest[0]["id"] if latest else "0"
        state["context"][cid] = [simplify(m) for m in reversed(latest)]
        log(f"channel {channel['name']} initialised watermark={state['watermarks'][cid]}")
        return
    msgs = api_get(f"/channels/{cid}/messages?after={watermark}&limit={CONFIG['backfill_cap']}")
    msgs.sort(key=lambda m: int(m["id"]))
    seen = set(state["seen_ids"])
    for msg in msgs:
        mid = msg["id"]
        state["watermarks"][cid] = mid
        ctx = state["context"].setdefault(cid, [])
        author_id = msg["author"]["id"]
        content = msg.get("content", "")
        mentions = [u["id"] for u in msg.get("mentions", [])]
        age = time.time() - parse_ts(msg["timestamp"])
        backfilled = bool(first_poll and age > 30)
        if author_id != BLAIR and mid not in seen:
            is_stop = author_id == SHADOW and content.strip().lower() == "stop"
            mentioned = BLAIR in mentions
            trigger = mentioned or author_id == SHADOW or author_id in KNOWN_AGENTS
            if is_stop:
                state["session_open"] = False
                state["stopped_at"] = msg["timestamp"]
            elif author_id == SHADOW and mentioned:
                state["session_open"] = True
                state["stopped_at"] = None
            if trigger:
                event = {
                    "id": f"discord:{cid}:{mid}",
                    "channel_id": cid,
                    "channel_name": channel["name"],
                    "message_id": mid,
                    "author": msg["author"]["username"],
                    "author_id": author_id,
                    "content": content,
                    "mentions": mentions,
                    "mentions_blair": mentioned,
                    "timestamp": msg["timestamp"],
                    "is_stop": is_stop,
                    "session_open": state["session_open"],
                    "backfilled": backfilled,
                    "live_summons": not (backfilled and mentioned and age > 600),
                    "context": list(ctx[-8:]),
                }
                append_event(event)
                seen.add(mid)
                log(f"event {event['id']} author={event['author']} stop={is_stop} backfilled={backfilled}")
        ctx.append(simplify(msg))
        del ctx[:-12]
    state["seen_ids"] = list(seen)[-500:]


def nap(seconds):
    end = time.time() + seconds
    while running and time.time() < end:
        time.sleep(min(0.5, max(0, end - time.time())))


def poll_once():
    """One poll cycle. Used by the wake hook, whose runtime context carries
    the proxy and credential access a systemd service does not inherit."""
    state = load_state()
    first_poll = state.get("last_ok_at") is None or (
        time.time() - state["last_ok_at"] > 120)
    for channel in CONFIG["watched_channels"]:
        process_channel(state, channel, first_poll)
    state["last_poll_at"] = time.time()
    state["last_ok_at"] = time.time()
    save_state(state)


def main():
    if "--once" in sys.argv:
        try:
            poll_once()
        except urllib.error.HTTPError as e:
            log(f"poll HTTP {e.code}")
            if e.code == 429:
                try:
                    wait = float(json.loads(e.read().decode()).get("retry_after", 5))
                except Exception:
                    wait = 5
                log(f"429 retry_after {wait}s, next hook poll will respect it")
            sys.exit(1)
        except Exception as e:
            log(f"poll error {type(e).__name__}: {e}")
            sys.exit(1)
        return
    signal.signal(signal.SIGTERM, lambda *a: globals().__setitem__("running", False))
    signal.signal(signal.SIGINT, lambda *a: globals().__setitem__("running", False))
    state = load_state()
    first_poll = True
    backoff = 5
    log(f"listener starting, channels={[c['name'] for c in CONFIG['watched_channels']]}")
    while running:
        try:
            for channel in CONFIG["watched_channels"]:
                process_channel(state, channel, first_poll)
            state["last_poll_at"] = time.time()
            state["last_ok_at"] = time.time()
            save_state(state)
            first_poll = False
            backoff = 5
        except urllib.error.HTTPError as e:
            state["last_poll_at"] = time.time()
            save_state(state)
            if e.code == 429:
                try:
                    wait = float(json.loads(e.read().decode()).get("retry_after", 5)) + 1
                except Exception:
                    wait = 10
                log(f"429 rate limited, waiting {wait:.1f}s")
                nap(min(wait, 120))
                continue
            log(f"HTTP {e.code} polling, backoff {backoff}s")
            nap(backoff)
            backoff = min(backoff * 2, 60)
            continue
        except Exception as e:
            state["last_poll_at"] = time.time()
            try:
                save_state(state)
            except OSError:
                pass
            log(f"poll error {type(e).__name__}: {e}, backoff {backoff}s")
            nap(backoff)
            backoff = min(backoff * 2, 60)
            continue
        interval = CONFIG["poll_open_secs"] if state["session_open"] else CONFIG["poll_closed_secs"]
        nap(interval)
    save_state(state)
    log("listener stopped cleanly")


if __name__ == "__main__":
    main()
