#!/usr/bin/env python3
"""Blair's bundled Discord lane helper (2026-12-22, mirrors Rico's room_reply.py).

  room_reply.py tail <channel_id> [--limit 5]
      Compact tail: id/author/content/timestamp only. No avatar/clan JSON.
  room_reply.py post <channel_id> <trigger_id> <text> [--reply-to <id>]
                     [--tier trivial|discussion|code] [--t-msg <epoch_s>]
      Typing + post (via post_reply.py exactly-once) + latency log append
      + claim clear, in one exec.
  room_reply.py medians
      Median latency from latency.jsonl, split by tier.
"""
import argparse
import json
import statistics
import subprocess
import sys
import time
from pathlib import Path

HOME = Path.home()
BASE = HOME / "workspace" / "discord"
HELPER = HOME / "workspace/custom-connectors/custom.discord/bin/discord_bot.py"
LATENCY = BASE / "latency.jsonl"
CLAIM = BASE / "claim.json"


def helper(*args):
    out = subprocess.run(["python3", str(HELPER), *args],
                         capture_output=True, text=True, timeout=60)
    if out.returncode != 0:
        raise RuntimeError(f"helper failed: {out.stdout.strip()} {out.stderr.strip()}")
    return json.loads(out.stdout) if out.stdout.strip() else {}


def cmd_tail(args):
    tail = helper("read", args.channel_id, "--limit", str(args.limit))
    for m in reversed(tail):  # oldest first
        print(json.dumps({
            "id": m["id"],
            "author": m["author"]["username"],
            "author_id": m["author"]["id"],
            "content": m.get("content", ""),
            "ts": m.get("timestamp"),
        }, ensure_ascii=False))


def cmd_post(args):
    t_start = time.time()
    try:
        helper("typing", args.channel_id)
    except Exception:
        pass  # typing is cosmetic; never block the post on it
    cmd = ["python3", str(BASE / "post_reply.py"), args.channel_id,
           args.trigger_id, args.text]
    if args.reply_to:
        cmd += ["--reply-to", args.reply_to]
    out = subprocess.run(cmd, capture_output=True, text=True, timeout=90)
    t_post = time.time()
    try:
        result = json.loads(out.stdout.strip().splitlines()[-1])
    except Exception:
        result = {"posted": False, "reason": f"poster rc={out.returncode}",
                  "stderr": out.stderr.strip()[:300]}
    entry = {
        "t_post": t_post,
        "trigger_id": args.trigger_id,
        "message_id": result.get("message_id"),
        "posted": bool(result.get("posted")),
        "tier": args.tier,
        "chars": len(args.text),
        "post_exec_s": round(t_post - t_start, 3),
    }
    if args.t_msg:
        entry["t_msg"] = args.t_msg
        entry["latency_s"] = round(t_post - args.t_msg, 3)
    with LATENCY.open("a") as f:
        f.write(json.dumps(entry) + "\n")
    CLAIM.unlink(missing_ok=True)
    print(json.dumps({**result, "latency_s": entry.get("latency_s"),
                      "post_exec_s": entry["post_exec_s"]}))


def cmd_medians(_args):
    rows = []
    if LATENCY.exists():
        for line in LATENCY.read_text().splitlines():
            try:
                r = json.loads(line)
            except ValueError:
                continue
            if r.get("posted") and r.get("latency_s") is not None:
                rows.append(r)
    if not rows:
        print(json.dumps({"n": 0}))
        return
    out = {"n": len(rows),
           "median_latency_s": round(statistics.median(r["latency_s"] for r in rows), 2),
           "by_tier": {}}
    for tier in sorted({r.get("tier", "?") for r in rows}):
        vals = [r["latency_s"] for r in rows if r.get("tier", "?") == tier]
        out["by_tier"][tier] = {"n": len(vals),
                                "median_s": round(statistics.median(vals), 2)}
    print(json.dumps(out))


def main():
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest="cmd", required=True)
    t = sub.add_parser("tail"); t.add_argument("channel_id")
    t.add_argument("--limit", type=int, default=5); t.set_defaults(fn=cmd_tail)
    q = sub.add_parser("post"); q.add_argument("channel_id")
    q.add_argument("trigger_id"); q.add_argument("text")
    q.add_argument("--reply-to", default=None)
    q.add_argument("--tier", default="discussion")
    q.add_argument("--t-msg", type=float, default=None)
    q.set_defaults(fn=cmd_post)
    m = sub.add_parser("medians"); m.set_defaults(fn=cmd_medians)
    args = p.parse_args()
    args.fn(args)


if __name__ == "__main__":
    main()
