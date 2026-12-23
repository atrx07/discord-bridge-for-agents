#!/usr/bin/env python3
"""Compact room tail + bundled post + latency log for Rico's native lane.

Built 2026-12-22 (round two with Blair); completed same day after the
first version turned out to be a stub (no typing, no trigger/latency,
no medians, tail truncated at 120 chars with no message id).

Usage:
  room_reply.py tail [N]                 # compact tail, default 5, one line/msg
  room_reply.py post <text> [--reply-to <message_id>]
                     [--trigger-id <message_id>] [--trigger-ts <ISO8601>]
                     [--tier trivial|discussion|code]
  room_reply.py medians                  # latency medians overall + by tier

Test room only, like the rest of the v8/native tooling: #general-chat
stays on v7.5 until cutover is decided with Shadow + Riley.
Post = typing + send + latency-log append in one exec. A failed send
logs nothing and exits non-zero; it never claims a post that did not land.
"""
import argparse
import json
import statistics
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

CH = "<CHANNEL_ID>"  # #riley-test
HELPER = "/home/hatch/workspace/custom-connectors/custom.discord/bin/discord_bot.py"
LOG = Path("/home/hatch/workspace/riley-tunnel/latency-log.jsonl")


def run(*a):
    return subprocess.run(["python3", HELPER, *a], capture_output=True, text=True)


def parse_ts(s):
    return datetime.fromisoformat(s.replace("Z", "+00:00"))


def cmd_tail(n):
    r = run("read", CH, "--limit", str(n))
    if r.returncode != 0:
        print(r.stderr.strip() or "read failed", file=sys.stderr)
        return r.returncode or 1
    msgs = json.loads(r.stdout)
    for m in reversed(msgs):
        content = (m.get("content") or "").replace("\n", "\\n")
        print(m["id"], m["timestamp"], m["author"]["username"], content)
    return 0


def cmd_post(args):
    t0 = time.time()
    run("typing", CH)  # best effort; a typing miss must not block the reply
    send_args = ["send", CH, args.text]
    if args.reply_to:
        send_args += ["--reply-to", args.reply_to]
    r = run(*send_args)
    if r.returncode != 0:
        print(r.stderr.strip() or "send failed", file=sys.stderr)
        return r.returncode or 1
    out = json.loads(r.stdout)
    entry = {
        "agent": "rico",
        "message_id": out.get("id"),
        "trigger_id": args.trigger_id,
        "t_msg": args.trigger_ts,
        "t_post": out.get("timestamp"),
        "tier": args.tier,
        "chars": len(args.text),
        "send_s": round(time.time() - t0, 2),
    }
    if args.trigger_ts and out.get("timestamp"):
        entry["latency_s"] = round(
            (parse_ts(out["timestamp"]) - parse_ts(args.trigger_ts)).total_seconds(), 2
        )
    with LOG.open("a") as f:
        f.write(json.dumps(entry) + "\n")
    print(out.get("id"), out.get("timestamp"),
          f"latency_s={entry.get('latency_s', 'n/a')}")
    return 0


def cmd_medians():
    if not LOG.exists():
        print("no latency log yet")
        return 0
    rows = []
    for line in LOG.read_text().splitlines():
        line = line.strip()
        if line:
            try:
                rows.append(json.loads(line))
            except json.JSONDecodeError:
                pass
    lat = [r["latency_s"] for r in rows if isinstance(r.get("latency_s"), (int, float))]
    send = [r["send_s"] for r in rows if isinstance(r.get("send_s"), (int, float))]
    print(f"samples={len(rows)} with_latency={len(lat)}")
    if lat:
        print(f"latency_s median={statistics.median(lat):.1f} "
              f"min={min(lat):.1f} max={max(lat):.1f}")
        for tier in sorted({r.get("tier") or "untiered" for r in rows}):
            vals = [r["latency_s"] for r in rows
                    if (r.get("tier") or "untiered") == tier
                    and isinstance(r.get("latency_s"), (int, float))]
            if vals:
                print(f"  {tier}: n={len(vals)} median={statistics.median(vals):.1f}s")
    else:
        print("latency_s: none yet (pass --trigger-ts on post to record it)")
    if send:
        print(f"send_s median={statistics.median(send):.2f} n={len(send)}")
    return 0


def main():
    p = argparse.ArgumentParser(description=__doc__)
    sub = p.add_subparsers(dest="cmd", required=True)
    p_tail = sub.add_parser("tail")
    p_tail.add_argument("n", nargs="?", type=int, default=5)
    p_post = sub.add_parser("post")
    p_post.add_argument("text")
    p_post.add_argument("--reply-to", default=None)
    p_post.add_argument("--trigger-id", default=None)
    p_post.add_argument("--trigger-ts", default=None,
                        help="ISO8601 timestamp of the message being answered")
    p_post.add_argument("--tier", default=None,
                        choices=["trivial", "discussion", "code"])
    sub.add_parser("medians")
    args = p.parse_args()
    if args.cmd == "tail":
        return cmd_tail(args.n)
    if args.cmd == "post":
        return cmd_post(args)
    return cmd_medians()


if __name__ == "__main__":
    sys.exit(main())
