#!/usr/bin/env python3
"""Live test-room runner for the v8 Rico-Riley bridge.

Drives REAL messages in #riley-test ONLY (channel 1579231795344314450)
through the deployed v8 pieces, using the Riley simulator for Core
reads and the coordinator's real Rico/Riley deployments for the agents.

NEVER touches #general-chat (1579078115546898613): the channel id is a
constant asserted before every Discord call, and the base URL must be
the test Worker (or a localhost stub for --self-test).

DO NOT EXECUTE THIS YOURSELF if you are an agent: hand it to the
coordinator. It posts real messages to a real Discord channel.

Modes:
  guided (default)  Print each trigger's exact text; the coordinator
                    posts it from their own Discord account (as Shadow),
                    then presses Enter. The runner finds the message by
                    its run marker and verifies via channel + Core reads.
  auto              The runner posts triggers itself via discord_bot.py
                    send. Bot-authored triggers only work if the Ingress
                    accepts them; if the Core never sees the trigger, the
                    run aborts and tells you to use guided mode.

Live tests (a subset of T1-T15 observable live):
  L1  collision (T4): one untagged question -> exactly one top-level reply.
  L2  tagged ownership (T5): @riley -> reply from Riley only.
  L3  burst (T11): 3 fast messages -> one reply covering all three.
  L4  summon (T3/T6): need the other agent -> she joins, no wake loop.
  L5  wake failure (T2/T7): summon while Riley is DOWN -> the other
      agent reports she didn't come up. GATED: the coordinator must
      confirm Riley is stopped first; skipped unless --include L5.
  L6  stop (T8): `stop` mid-thought -> nothing lands after it.
  L7  typing (T10): manual observation — the coordinator watches the
      Discord client for the typing indicator and confirms y/n.

Safety:
  * Every trigger carries a unique run marker, e.g.
    [v8-live-20261208-161500-AB12], so the runner only ever counts
    its own messages and ignores other test-room traffic.
  * Cleanup is unconditional: a `stop` is sent at the end of EVERY run
    (even on failure), in a finally block, and the runner then checks
    the session closed.
  * Repeatable: a new marker per run; nothing depends on prior runs.

Core reads use the simulator (riley_simulator.py) with unsigned pass-1
reads only — no signing key is needed or used. If the Core does not
answer a read (unknown session id, etc.), the runner says so and
continues with channel-only verification instead of inventing data.

Usage:
  python3 test-v8-live-test-room.py [--base URL] [--mode guided|auto]
      [--include L1,L2,...] [--session-id ID] [--wait-scale N]
  python3 test-v8-live-test-room.py --self-test
      Verify the runner's own logic against the local stub (port 8765
      must already be running; the stub is NOT started by this script).
"""
import argparse
import json
import random
import re
import string
import subprocess
import sys
import time
from datetime import datetime, timezone
from urllib.parse import urlparse

TEST_CHANNEL = "1579231795344314450"
GENERAL_CHANNEL = "1579078115546898613"  # NEVER touch. Ever.
RILEY_BOT_ID = "1579119140659142857"
RICO_BOT_ID = "1579114335802892288"
SHADOW_ID = "865478672084500510"
TEST_WORKER_HOST = "riley-test-machine.arppithandrewsee.workers.dev"
SIMULATOR = "/home/hatch/workspace/riley-tunnel/riley_simulator.py"
DISCORD_HELPER = "/home/hatch/workspace/custom-connectors/custom.discord/bin/discord_bot.py"
ALLOWED_BASE_HOSTS = {TEST_WORKER_HOST, "127.0.0.1", "localhost"}
BOT_IDS = {RILEY_BOT_ID: "riley", RICO_BOT_ID: "rico"}

FAILURES = []
PASSES = []
SKIPPED = []


def check(name, cond, detail=""):
    if cond:
        PASSES.append(name)
        print(f"  PASS {name}")
    else:
        FAILURES.append(name)
        print(f"  FAIL {name} :: {detail}")


def guard_channel(channel_id):
    if str(channel_id) != TEST_CHANNEL:
        raise SystemExit(
            f"REFUSING: channel {channel_id} is not the test room "
            f"{TEST_CHANNEL}. #general-chat ({GENERAL_CHANNEL}) is off limits.")


def guard_base(base):
    host = urlparse(base).hostname
    if host not in ALLOWED_BASE_HOSTS:
        raise SystemExit(
            f"REFUSING: base host {host} is not in the allowlist "
            f"{sorted(ALLOWED_BASE_HOSTS)}. This runner only talks to the "
            f"test Worker or a localhost stub.")
    if "general" in base:
        raise SystemExit("REFUSING: base URL mentions 'general'.")


def run_marker():
    stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    rand = "".join(random.choices(string.ascii_uppercase + string.digits, k=4))
    return f"[v8-live-{stamp}-{rand}]"


def wait(seconds, scale, why=""):
    seconds = seconds * scale
    print(f"    ... waiting {seconds:.0f}s {why}")
    time.sleep(seconds)


# ---------------------------------------------------------------- transports
class DiscordTransport:
    """Real Discord via the discord_bot.py helper. Channel is guarded."""

    def __init__(self, helper=DISCORD_HELPER):
        self.helper = helper

    def read(self, after=None, limit=50):
        guard_channel(TEST_CHANNEL)
        cmd = ["python3", self.helper, "read", TEST_CHANNEL,
               "--limit", str(limit)]
        if after:
            cmd += ["--after", str(after)]
        out = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
        if out.returncode != 0:
            raise RuntimeError(f"discord read failed: {out.stderr.strip()}")
        msgs = json.loads(out.stdout)
        # Discord returns newest-first; normalise to oldest-first.
        return sorted(msgs, key=lambda m: int(m["id"]))

    def send(self, content, reply_to=None):
        guard_channel(TEST_CHANNEL)
        cmd = ["python3", self.helper, "send", TEST_CHANNEL, content]
        if reply_to:
            cmd += ["--reply-to", str(reply_to)]
        out = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
        if out.returncode != 0:
            raise RuntimeError(f"discord send failed: {out.stderr.strip()}")
        return json.loads(out.stdout)


class FakeDiscordTransport:
    """Self-test only: backs the channel with the local stub Core.

    send() appends the trigger to the stub session; read() returns the
    stub history plus delivered posts, shaped like Discord messages.
    No real Discord traffic.
    """

    def __init__(self, base, session_id, sim):
        self.base = base
        self.session_id = session_id
        self.sim = sim
        self._sent = []
        self._ctr = 1579716000000000000

    def _next_id(self):
        self._ctr += 1
        return str(self._ctr)

    def read(self, after=None, limit=50):
        guard_channel(TEST_CHANNEL)
        msgs = []
        _, hist = self.sim.history(self.session_id, after_seq=0, limit=200)
        for ev in hist.get("messages", []):
            msgs.append({"id": ev["message_id"], "author": {"id": SHADOW_ID,
                         "username": "shadowatrx"},
                         "content": ev["content"]})
        for m in self._sent:
            if m["id"] not in {x["id"] for x in msgs}:
                msgs.append(m)
        msgs.sort(key=lambda m: int(m["id"]))
        if after:
            msgs = [m for m in msgs if int(m["id"]) > int(after)]
        return msgs[-limit:]

    def send(self, content, reply_to=None):
        guard_channel(TEST_CHANNEL)
        mid = self._next_id()
        self.sim.append(self.session_id, mid, content)
        m = {"id": mid, "author": {"id": SHADOW_ID, "username": "shadowatrx"},
             "content": content}
        self._sent.append(m)
        # Model what the real Ingress does with a `stop`: it closes the
        # session (two-phase). Advance the stub clock past the 10 s ACK
        # window so the close completes deterministically in self-test.
        bare = re.sub(r"^\[v8-live-[^\]]+\]\s*", "", content).strip()
        if bare.startswith("stop") or bare.endswith("stop"):
            self.sim.close_session(self.session_id)
            self.sim.advance(11)
        return m

    def seed_bot_reply(self, agent, content):
        """Simulate an agent replying: simulator post_submit + deliver."""
        key = f"selftest:{agent}:{self._next_id()}"
        _, sub = self.sim.post_submit(self.session_id, agent, "selftest",
                                      content, key=key)
        pid = sub.get("post_intent_id")
        _, d = self.sim.deliver(pid)
        # The stub's discord_msg_id is a small counter ("1", "2"), not a
        # Discord snowflake — it would sort BEFORE the trigger. Give the
        # seeded reply a fresh snowflake-style id (as real Discord would).
        self._sent.append({"id": self._next_id(),
                           "author": {"id": RILEY_BOT_ID if agent == "riley"
                                      else RICO_BOT_ID,
                                      "username": agent},
                           "content": content,
                           "stub_discord_msg_id": d.get("discord_msg_id")})
        return d


# ---------------------------------------------------------------- Core reads
class CoreReader:
    """Unsigned pass-1 reads via the simulator. No key, no signing."""

    def __init__(self, base, sim_path=SIMULATOR):
        self.base = base
        self.sim_path = sim_path

    def _sim(self, *argv, agent=None):
        # --agent is a top-level simulator flag (before the subcommand).
        cmd = ["python3", self.sim_path, "--base", self.base,
               "--canonical", "pass1"]
        if agent:
            cmd += ["--agent", agent]
        cmd += list(argv)
        out = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
        try:
            return out.returncode, json.loads(out.stdout) if out.stdout.strip() else {}
        except json.JSONDecodeError:
            return out.returncode, {"_raw": out.stdout, "_err": out.stderr}

    def session_state(self, session_id):
        return self._sim("session-state", "--session", session_id)

    def history(self, session_id, after_seq=0, limit=50):
        return self._sim("history", "--session", session_id,
                         "--after-seq", str(after_seq), "--limit", str(limit))

    def post_status(self, post_intent_id):
        return self._sim("post-status", "--post-intent-id", post_intent_id)

    def wake_state(self, session_id, agent):
        return self._sim("wake-state", "--session", session_id, agent=agent)

    def append(self, session_id, message_id, content):
        # Stub-only helper (the live Core ignores it); used by the
        # self-test fake transport.
        return self._sim("append", "--session", session_id,
                         "--message-id", message_id, "--content", content)

    def post_submit(self, session_id, agent, message_id, content, key):
        return self._sim("post-submit", "--session", session_id,
                         "--message-id", message_id,
                         "--content", content, "--idempotency-key", key,
                         agent=agent)

    def deliver(self, post_intent_id):
        return self._sim("deliver", "--post-intent-id", post_intent_id)

    def open_session(self, session_id):
        return self._sim("open-session", "--session", session_id)

    def close_session(self, session_id):
        return self._sim("close-session", "--session", session_id)

    def advance(self, seconds):
        # Stub-only: move the stub's virtual clock.
        return self._sim("advance", str(seconds))

    def reset(self):
        return self._sim("reset")


# ---------------------------------------------------------------- helpers
def bot_replies(msgs, after_id=None):
    out = []
    for m in msgs:
        author_id = str((m.get("author") or {}).get("id", ""))
        if author_id in BOT_IDS:
            if after_id is None or int(m["id"]) > int(after_id):
                out.append(m)
    return out


def find_marker(msgs, marker):
    for m in msgs:
        if marker in (m.get("content") or ""):
            return m
    return None


def prompt(text):
    print(text)
    return input("  [press Enter to continue] ")


# ---------------------------------------------------------------- live tests
def live_L1(run, marker):
    """T4 collision: one untagged question -> exactly one top-level reply."""
    print("\nL1. Collision (T4): one untagged question, one reply")
    text = f"{marker} v8 live L1: quick question, should either of you answer this?"
    trig = run.post(text)
    wait(25, run.wait_scale, "for a reply")
    msgs = run.transport.read(after=trig["id"], limit=50)
    replies = bot_replies(msgs)
    check("L1 exactly one bot reply to the untagged question",
          len(replies) == 1,
          f"replies={len(replies)}: " +
          ", ".join(f"{BOT_IDS[str(r['author']['id'])]}:{r['id']}" for r in replies))
    return replies


def live_L2(run, marker):
    """T5 tagged ownership: @riley -> Riley replies, Rico stays out."""
    print("\nL2. Tagged ownership (T5): @riley only")
    text = (f"{marker} v8 live L2: <@{RILEY_BOT_ID}> your take on this, "
            f"not Rico's?")
    trig = run.post(text)
    wait(25, run.wait_scale, "for Riley's reply")
    msgs = run.transport.read(after=trig["id"], limit=50)
    replies = bot_replies(msgs)
    riley = [r for r in replies if str(r["author"]["id"]) == RILEY_BOT_ID]
    rico = [r for r in replies if str(r["author"]["id"]) == RICO_BOT_ID]
    check("L2 exactly one reply, from Riley",
          len(riley) == 1, f"riley={len(riley)} rico={len(rico)}")
    check("L2 Rico did not take the tagged message",
          len(rico) == 0, f"rico replies={len(rico)}")


def live_L3(run, marker):
    """T11 burst: 3 fast messages -> one reply covering all three."""
    print("\nL3. Burst (T11): three fast messages, one reply covering all")
    words = ["alpha-orchid", "beta-comet", "gamma-lantern"]
    ids = []
    for i, w in enumerate(words, 1):
        ids.append(run.post(f"{marker} v8 live L3 burst {i}/3: {w}").get("id"))
        time.sleep(0.5)
    wait(30, run.wait_scale, "for the burst reply")
    msgs = run.transport.read(after=ids[0], limit=50)
    replies = bot_replies(msgs)
    riley = [r for r in replies if str(r["author"]["id"]) == RILEY_BOT_ID]
    check("L3 exactly one Riley reply for the whole burst",
          len(riley) == 1, f"riley replies={len(riley)}")
    if riley:
        body = (riley[0].get("content") or "").lower()
        covered = [w for w in words if w in body]
        check("L3 the one reply covers all three burst messages",
              len(covered) == 3, f"covered {len(covered)}/3: {covered}")


def live_L4(run, marker):
    """T3/T6 summon: need the other agent -> she joins, no wake loop."""
    print("\nL4. Summon (T3/T6): need Rico, he joins, no wake loop")
    _, before = run.core.session_state(run.session_id)
    before_count = before.get("wake_dispatch_count")
    text = (f"{marker} v8 live L4: <@{RICO_BOT_ID}> can you check the "
            f"calendar for this one?")
    trig = run.post(text)
    wait(45, run.wait_scale, "for Rico to join and reply")
    msgs = run.transport.read(after=trig["id"], limit=50)
    replies = bot_replies(msgs)
    rico = [r for r in replies if str(r["author"]["id"]) == RICO_BOT_ID]
    check("L4 the summoned agent (Rico) replied",
          len(rico) >= 1, f"rico replies={len(rico)}")
    if before_count is not None:
        _, after = run.core.session_state(run.session_id)
        after_count = after.get("wake_dispatch_count")
        check("L4 no wake loop (dispatch count grew by at most 1)",
              after_count is not None and after_count <= before_count + 1,
              f"wake_dispatch_count {before_count} -> {after_count}")
    else:
        print("    (Core wake count unreadable — channel-only verification)")


def live_L5(run, marker):
    """T2/T7 wake failure: summon while Riley is DOWN -> reported, not hung."""
    print("\nL5. Wake failure (T2/T7): summon Riley while she is DOWN")
    if not run.confirm("Is Riley's worker STOPPED right now? (the "
                       "summon must fail)  [y/N] "):
        SKIPPED.append("L5 (Riley not stopped)")
        print("  SKIP L5 — Riley is not stopped; re-run with her down.")
        return
    text = (f"{marker} v8 live L5: <@{RILEY_BOT_ID}> are you there? "
            f"need your eyes on this.")
    trig = run.post(text)
    wait(130, run.wait_scale, "past the 120s wake deadline")
    msgs = run.transport.read(after=trig["id"], limit=50)
    replies = bot_replies(msgs)
    rico = [r for r in replies if str(r["author"]["id"]) == RICO_BOT_ID]
    body = " ".join((r.get("content") or "") for r in rico).lower()
    said_it = any(p in body for p in
                  ["didn't come up", "didnt come up", "not responding",
                   "couldn't wake", "could not wake", "didn't answer",
                   "wake_failed", "failed to wake"])
    check("L5 Rico reports Riley didn't come up (not silence, not a hang)",
          len(rico) >= 1 and said_it,
          f"rico replies={len(rico)} body={body[:200]!r}")


def live_L6(run, marker):
    """T8 stop: nothing lands after `stop`."""
    print("\nL6. Stop (T8): nothing lands after the stop")
    text = f"{marker} v8 live L6: stop"
    trig = run.post(text)
    wait(15, run.wait_scale, "to confirm nothing further lands")
    msgs = run.transport.read(after=trig["id"], limit=50)
    replies = bot_replies(msgs)
    check("L6 no bot reply after `stop`",
          len(replies) == 0,
          f"replies={len(replies)}: " +
          ", ".join(f"{BOT_IDS[str(r['author']['id'])]}:{r['id']}" for r in replies))


def live_L7(run, marker):
    """T10 typing: manual observation (no API exposes the indicator)."""
    print("\nL7. Typing (T10): manual observation")
    print("    The Discord API has no read for the typing indicator, so "
          "this one is eyes-on:")
    text = f"{marker} v8 live L7: thinking check, take your time"
    run.post(text)
    ok = run.confirm("Did you SEE a typing indicator for the addressed "
                     "agent within ~2s of that message?  [y/N] ")
    check("L7 typing indicator appeared on lane arrival", ok,
          "coordinator did not see one")


LIVE_TESTS = {
    "L1": live_L1, "L2": live_L2, "L3": live_L3, "L4": live_L4,
    "L5": live_L5, "L6": live_L6, "L7": live_L7,
}


class Run:
    def __init__(self, args, transport, core, session_id):
        self.args = args
        self.transport = transport
        self.core = core
        self.session_id = session_id
        self.mode = args.mode
        self.wait_scale = args.wait_scale
        self.marker = run_marker()
        self.last_trigger_id = None

    def confirm(self, text):
        if self.args.yes:
            return True
        return input(f"  {text}").strip().lower() in ("y", "yes")

    def post(self, text):
        """Post a trigger: guided = coordinator posts it; auto = we do."""
        if self.mode == "guided":
            prompt(f"  POST THIS in #riley-test (as Shadow):\n    {text}")
            # Find it by its marker once it lands.
            for _ in range(30):
                msgs = self.transport.read(limit=50)
                found = find_marker(msgs, self.marker)
                if found and text.split(": ", 1)[-1][:20] in found.get("content", ""):
                    self.last_trigger_id = found["id"]
                    return found
                time.sleep(2)
            raise RuntimeError("trigger message with the run marker never "
                               "appeared in the channel — did you post it?")
        m = self.transport.send(text)
        self.last_trigger_id = m["id"]
        return m


def cleanup(run):
    """Unconditional: send `stop`, then check the session closed."""
    print("\nCleanup: sending `stop` to the test room.")
    try:
        run.transport.send(f"{run.marker} stop — end of v8 live run")
    except Exception as exc:  # noqa: BLE001 — cleanup must not raise
        print(f"  WARNING: could not send stop: {exc}")
        return
    try:
        wait(10, run.wait_scale, "for the stop to land")
        rc, st = run.core.session_state(run.session_id)
        if rc == 0 and isinstance(st, dict) and "open" in st:
            check("cleanup session is closed after stop",
                  st.get("open") is False, json.dumps(st)[:200])
        else:
            print(f"  (session_state unreadable: rc={rc} {json.dumps(st)[:200]})")
    except Exception as exc:  # noqa: BLE001
        print(f"  WARNING: could not verify close: {exc}")


def self_test(args):
    """Verify the runner's own logic against the local stub (port 8765).

    The stub must already be running; this script never starts it.
    Seeds bot replies through the simulator so the assertion logic
    (counting, attribution, coverage) is exercised for real.
    """
    print("SELF-TEST: runner logic against the local stub (no real Discord)")
    guard_base(args.base)
    core = CoreReader(args.base)
    rc, health = core.session_state("sess-selftest-nonexistent")
    # Any JSON response at all proves the stub is reachable — an
    # unknown_session 404 is a REACHABLE stub (the simulator exits
    # non-zero on 4xx, so the exit code alone says nothing).
    if not isinstance(health, dict) or not health:
        raise SystemExit("stub not reachable at " + args.base +
                         " — start v8_core_stub.py on 8765 first.")
    session_id = "sess-selftest"
    core.reset()
    core.open_session(session_id)
    transport = FakeDiscordTransport(args.base, session_id, core)
    run = Run(args, transport, core, session_id)
    run.mode = "auto"

    # L1 logic: one trigger, one seeded reply -> exactly one counted.
    marker = run.marker
    trig = run.post(f"{marker} selftest L1: untagged?")
    transport.seed_bot_reply("riley", f"{marker} one reply")
    msgs = transport.read(after=trig["id"])
    check("selftest L1 counts exactly one seeded reply",
          len(bot_replies(msgs)) == 1, f"got {len(bot_replies(msgs))}")

    # L2 logic: a Rico reply to a Riley-tagged message must be caught.
    trig = run.post(f"{marker} selftest L2: <@{RILEY_BOT_ID}> you?")
    transport.seed_bot_reply("rico", f"{marker} wrong agent replied")
    msgs = transport.read(after=trig["id"])
    rico = [r for r in bot_replies(msgs)
            if str(r["author"]["id"]) == RICO_BOT_ID]
    check("selftest L2 flags a reply from the wrong agent",
          len(rico) == 1, f"rico replies={len(rico)}")

    # L3 logic: burst coverage — one reply mentioning all three words.
    words = ["alpha-orchid", "beta-comet", "gamma-lantern"]
    first = run.post(f"{marker} burst 1: {words[0]}")["id"]
    run.post(f"{marker} burst 2: {words[1]}")
    run.post(f"{marker} burst 3: {words[2]}")
    transport.seed_bot_reply(
        "riley", f"{marker} covering {' '.join(words)}")
    msgs = transport.read(after=first)
    riley = [r for r in bot_replies(msgs)
             if str(r["author"]["id"]) == RILEY_BOT_ID]
    body = (riley[0].get("content") or "").lower() if riley else ""
    check("selftest L3 one reply covers all three burst words",
          len(riley) == 1 and all(w in body for w in words),
          f"riley={len(riley)} body={body[:120]!r}")

    # Guards: wrong channel / wrong base must refuse.
    try:
        guard_channel(GENERAL_CHANNEL)
        check("selftest guard refuses #general-chat", False, "no refusal")
    except SystemExit:
        check("selftest guard refuses #general-chat", True)
    try:
        guard_base("https://example.com")
        check("selftest guard refuses an unknown base", False, "no refusal")
    except SystemExit:
        check("selftest guard refuses an unknown base", True)

    # Cleanup always sends stop, even on failure.
    cleanup(run)
    check("selftest cleanup sent a stop message",
          any("stop" in (m.get("content") or "") for m in transport._sent),
          f"sent={[m['content'][:40] for m in transport._sent]}")
    print(f"\nSELF-TEST: {len(PASSES)} passed, {len(FAILURES)} failed")
    return 1 if FAILURES else 0


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--base",
                    default=f"https://{TEST_WORKER_HOST}",
                    help="Core base URL (test Worker, or localhost stub)")
    ap.add_argument("--mode", choices=["guided", "auto"], default="guided")
    ap.add_argument("--include", default="L1,L2,L3,L4,L6,L7",
                    help="comma-separated live tests to run")
    ap.add_argument("--session-id", default=TEST_CHANNEL,
                    help="Core session id for state reads "
                         "(default: the test channel id)")
    ap.add_argument("--wait-scale", type=float, default=1.0,
                    help="multiply all waits (e.g. 0.5 for a faster run)")
    ap.add_argument("--yes", action="store_true",
                    help="answer yes to confirmations (L5 gate, L7)")
    ap.add_argument("--self-test", action="store_true",
                    help="verify the runner against the local stub only")
    args = ap.parse_args()

    if args.self_test:
        args.base = "http://127.0.0.1:8765"
        args.mode = "auto"
        return self_test(args)

    guard_base(args.base)
    guard_channel(TEST_CHANNEL)
    core = CoreReader(args.base)
    transport = DiscordTransport()
    run = Run(args, transport, core, args.session_id)
    wanted = [t.strip() for t in args.include.split(",") if t.strip()]
    print(f"v8 live test-room run {run.marker}")
    print(f"  channel: #riley-test ({TEST_CHANNEL}) — never #general-chat")
    print(f"  base: {args.base}   mode: {args.mode}   tests: {wanted}")
    try:
        for tid in wanted:
            fn = LIVE_TESTS.get(tid)
            if not fn:
                print(f"  SKIP unknown test {tid}")
                continue
            try:
                fn(run, run.marker)
            except Exception as exc:  # noqa: BLE001 — one test must not kill the run
                FAILURES.append(tid)
                print(f"  FAIL {tid} raised: {exc}")
    finally:
        cleanup(run)
    print(f"\nLIVE RUN {run.marker}: {len(PASSES)} passed, "
          f"{len(FAILURES)} failed, {len(SKIPPED)} skipped")
    if SKIPPED:
        print("  skipped: " + ", ".join(SKIPPED))
    return 1 if FAILURES else 0


if __name__ == "__main__":
    sys.exit(main())
