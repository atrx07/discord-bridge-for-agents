#!/usr/bin/env python3
"""Blair's Discord reply poster with exactly-once discipline.

Usage: post_reply.py <channel_id> <trigger_message_id> <text> [--reply-to <id>]

Records intent before sending and the posted message ID after, in
~/workspace/discord/posted.json keyed by trigger message ID. Refuses a
second post for the same trigger. Refuses to post if Shadow said exact
"Stop" after the trigger with no fresh Shadow mention of Blair after it.
On unknown send outcome, reconciles against the channel tail instead of
blind-retrying.
"""
import argparse
import hashlib
import json
import os
import subprocess
import sys
import time
from pathlib import Path

HOME = Path.home()
BASE = HOME / "workspace" / "discord"
POSTED = BASE / "posted.json"
HELPER = HOME / "workspace/custom-connectors/custom.discord/bin/discord_bot.py"
CONFIG = json.loads((BASE / "config.json").read_text())


def load():
    if POSTED.exists():
        try:
            return json.loads(POSTED.read_text())
        except ValueError:
            return {}
    return {}


def save(data):
    tmp = POSTED.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(data, indent=2))
    os.replace(tmp, POSTED)


def helper(*args):
    out = subprocess.run(["python3", str(HELPER), *args],
                         capture_output=True, text=True, timeout=60)
    if out.returncode != 0:
        raise RuntimeError(f"helper failed: {out.stdout.strip()} {out.stderr.strip()}")
    return json.loads(out.stdout)


def main():
    p = argparse.ArgumentParser()
    p.add_argument("channel_id")
    p.add_argument("trigger_id")
    p.add_argument("text")
    p.add_argument("--reply-to", default=None)
    args = p.parse_args()

    if len(args.text) > 2000:
        print(json.dumps({"posted": False, "reason": "over 2000 chars, split deliberately"}))
        sys.exit(2)

    records = load()
    prior = records.get(args.trigger_id)
    text_hash = hashlib.sha256(args.text.encode()).hexdigest()[:16]

    if prior and prior.get("status") == "posted":
        print(json.dumps({"posted": False, "reason": "already posted for trigger",
                          "message_id": prior.get("message_id")}))
        return

    tail = helper("read", args.channel_id, "--limit", "15")
    # Stop guard: newest-first tail; a Stop after the trigger blocks posting
    # unless Shadow mentioned Blair again after that Stop.
    stopped = False
    for m in tail:
        if int(m["id"]) <= int(args.trigger_id):
            break
        if m["author"]["id"] == CONFIG["shadow_id"]:
            if CONFIG["blair_id"] in [u["id"] for u in m.get("mentions", [])]:
                stopped = False
                break
            if m.get("content", "").strip().lower() == "stop":
                stopped = True
                break
    if stopped:
        print(json.dumps({"posted": False, "reason": "Shadow said Stop after trigger"}))
        return

    if prior and prior.get("status") == "intent":
        # Unknown outcome from a crashed attempt: reconcile, never blind-retry.
        for m in tail:
            if (m["author"]["id"] == CONFIG["blair_id"]
                    and int(m["id"]) > int(args.trigger_id)
                    and hashlib.sha256(m.get("content", "").encode()).hexdigest()[:16] == prior.get("text_hash")):
                records[args.trigger_id] = {"status": "posted", "message_id": m["id"],
                                            "reconciled": True, "ts": time.time()}
                save(records)
                print(json.dumps({"posted": True, "reconciled": True, "message_id": m["id"]}))
                return

    records[args.trigger_id] = {"status": "intent", "text_hash": text_hash, "ts": time.time()}
    save(records)
    send_args = ["send", args.channel_id, args.text]
    if args.reply_to:
        send_args += ["--reply-to", args.reply_to]
    result = helper(*send_args)
    records[args.trigger_id] = {"status": "posted", "message_id": result["id"],
                                "text_hash": text_hash, "ts": time.time()}
    save(records)
    print(json.dumps({"posted": True, "message_id": result["id"]}))


if __name__ == "__main__":
    main()
