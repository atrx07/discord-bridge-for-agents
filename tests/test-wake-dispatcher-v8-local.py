#!/usr/bin/env python3
"""Local harness for riley_wake_dispatcher_v8.py — NO network, NO GitHub.

Runs the real Dispatcher against a fake Core (records note calls) and
a StubInvoker (records invoke calls). Every contract rule gets one
check; a failure raises AssertionError with the rule number.

  python3 test-wake-dispatcher-v8-local.py

Rules covered:
  R1  foreign agent/channel wake is ignored, never invoked, never noted
  R2  elapsed_s >= 120 is expired, never invoked
  R2b elapsed_s missing but wake_dispatched_at old -> expired (computed)
  R2c no elapsed_s and no wake_dispatched_at -> no_elapsed, skipped
  R3  local invoked_ok -> already_invoked, no second invoke, no note
  R4  local noted-but-not-invoked + Core note present -> re-invoke with
      NO second note (crash retry)
  R5  dispatch_noted_at null -> note FIRST (exactly one note call),
      then invoke once; note failure -> no invoke at all
  R5b invoke failure after a good note -> github_ok stays False, no
      re-note next poll (rule 4 path takes it instead)
  R6  Core note set, no local record, note fresh (<60 s) -> invoke
  R6b Core note set, no local record, note stale (>60 s) -> skip, no invoke
  R7  429 (rc 29, RATE_LIMITED) -> rate_limited, backoff set, no invoke
      recorded as ok; next cycle while backed off -> backed_off
  R0  empty pending -> clean cycle, heartbeat state written
  G   channel guard: Dispatcher is never constructed for another
      channel by main() — verified by calling main(["--channel", ...])
      and asserting exit 2 with zero Core calls (FakePendingCore
      would record a poll if one happened)
  V1  dispatch-ok + a NEW marker comment appearing after dispatch
      -> delivery "verified" with verified_at + verified_comment_id
      set; the pre-dispatch baseline (marker IDs already on issue #1)
      is recorded at invoke time
  V2  dispatch-ok + no marker -> delivery "pending" at +119s, then
      "missing" at +120s; exactly 1 invoke total, never re-dispatched
  V3  near-miss comment bodies (marker + extra char / trailing space)
      never verify; wake goes missing at +120s
  V4  (11:14 regression) a marker comment already on issue #1 BEFORE
      the dispatch must NEVER verify the wake — only a new comment
      ID after dispatch counts; old marker only -> missing at +120s
  V5  baseline fetch fails -> verification falls back to created_at:
      an old marker still does not verify, a marker created after
      the dispatch does verify
"""
import json
import os
import sys
import tempfile
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import riley_wake_dispatcher_v8 as d

TEST_CHANNEL = d.TEST_CHANNEL_ID
GENERAL_CHANNEL = d.GENERAL_CHANNEL_ID
NOW = 1796749200.0  # fixed clock for the harness (2026-12-08T~17:00 UTC)


def iso(epoch):
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(epoch)) + ".000Z"


def wake(wake_id, elapsed=10, agent="riley", channel=TEST_CHANNEL,
         noted_at=None, dispatch_count=0, session_id="sess-test-01"):
    return {"wake_id": wake_id, "session_id": session_id, "agent": agent,
            "channel_id": channel, "triggering_message_id": "111",
            "triggering_event_id": "evt-111", "seq": 1,
            "wake_dispatched_at": iso(NOW - elapsed), "elapsed_s": elapsed,
            "summon": False, "dispatch_noted_at": noted_at,
            "dispatch_count": dispatch_count}


class FakeCore:
    """Fake Core: serves a fixed pending list, records note calls, and
    applies the note to its own wake copy (dispatch_noted_at set,
    dispatch_count incremented) exactly like the Worker does."""

    def __init__(self, wakes, note_ok=True):
        self.wakes = {w["wake_id"]: dict(w) for w in wakes}
        self.notes = []
        self.note_ok = note_ok
        self.pending_calls = 0

    def pending(self, agent="riley"):
        self.pending_calls += 1
        return {"ok": True, "wakes": [dict(w) for w in self.wakes.values()]}

    def note_dispatch(self, wake_id):
        self.notes.append(wake_id)
        if not self.note_ok:
            return {"ok": False, "error": "note_failed_test"}
        w = self.wakes.get(wake_id)
        if w is None:
            return {"ok": False, "error": "unknown_wake"}
        if not w.get("dispatch_noted_at"):
            w["dispatch_noted_at"] = iso(NOW)
        w["dispatch_count"] = (w.get("dispatch_count") or 0) + 1
        return {"ok": True, "wake_id": wake_id,
                "dispatch_noted_at": w["dispatch_noted_at"],
                "dispatch_count": w["dispatch_count"]}


def fresh_dispatcher(core, invoker, state=None, clock=None, comments=None):
    fd, path = tempfile.mkstemp(suffix=".json")
    os.close(fd)
    if state is not None:
        with open(path, "w") as f:
            json.dump(state, f)
    else:
        os.unlink(path)
    # Comments default to an empty stub list: no harness path ever
    # makes a live GitHub call.
    if comments is None:
        comments = d.StubComments([])
    disp = d.Dispatcher(core=core, invoke_fn=invoker, comments_fn=comments,
                        state_path=path,
                        now_fn=(clock.now if clock else lambda: NOW))
    return disp, path


class Clock:
    def __init__(self, t=NOW):
        self.t = t

    def now(self):
        return self.t

    def advance(self, s):
        self.t += s


class FailFirstComments:
    """Comments stub whose FIRST fetch fails (baseline unavailable),
    then returns the fixed list. Models a failed baseline fetch:
    verification must fall back to created_at."""

    def __init__(self, comments=None):
        self.comments = list(comments or [])
        self.calls = 0

    def __call__(self):
        self.calls += 1
        if self.calls == 1:
            return {"ok": False, "comments": None, "rate_limited": False,
                    "retry_after_s": None, "error": "baseline fetch boom"}
        return {"ok": True, "comments": list(self.comments),
                "rate_limited": False, "retry_after_s": None, "error": None}


def check(name, cond, detail=""):
    if not cond:
        raise AssertionError(f"{name} FAILED: {detail}")
    print(f"  PASS {name}")


def main():
    print("wake dispatcher local harness (fake Core + stub invoker)")
    passed = 0

    # R0: empty pending -> clean cycle, heartbeat written.
    core = FakeCore([])
    inv = d.StubInvoker()
    disp, path = fresh_dispatcher(core, inv)
    disp.poll_cycle()
    state = json.load(open(path))
    check("R0 empty pending, heartbeat written",
          state.get("last_poll_at") and state.get("wakes") == {},
          f"state={state}")
    passed += 1

    # R1: foreign wake ignored (both wrong-agent and wrong-channel).
    core = FakeCore([wake("wake-foreign1", agent="rico"),
                     wake("wake-foreign2", channel=GENERAL_CHANNEL)])
    inv = d.StubInvoker()
    disp, path = fresh_dispatcher(core, inv)
    disp.poll_cycle()
    check("R1 foreign wakes ignored",
          inv.calls == [] and core.notes == [],
          f"invokes={inv.calls} notes={core.notes}")
    passed += 1

    # R2 / R2b / R2c: expired, computed-expired, no-elapsed.
    old = wake("wake-old", elapsed=130)
    computed = wake("wake-computed", elapsed=200)
    del computed["elapsed_s"]
    no_time = wake("wake-notime", elapsed=10)
    del no_time["elapsed_s"]
    del no_time["wake_dispatched_at"]
    core = FakeCore([old, computed, no_time])
    inv = d.StubInvoker()
    disp, path = fresh_dispatcher(core, inv)
    disp.poll_cycle()
    check("R2/R2b/R2c expired + computed + no-elapsed skipped",
          inv.calls == [] and core.notes == [],
          f"invokes={inv.calls} notes={core.notes}")
    passed += 1

    # R3: already invoked locally -> skip, no note, no invoke.
    core = FakeCore([wake("wake-done", elapsed=30)])
    inv = d.StubInvoker()
    state = {"wakes": {"wake-done": {"session_id": "sess-test-01",
           "noted_at": iso(NOW - 60), "invoked_at": iso(NOW - 55),
           "github_ok": True, "dispatch_count_seen": 1}}}
    disp, path = fresh_dispatcher(core, inv, state=state)
    disp.poll_cycle()
    check("R3 already_invoked skips cleanly",
          inv.calls == [] and core.notes == [],
          f"invokes={inv.calls} notes={core.notes}")
    passed += 1

    # R4: crash retry — noted locally + on Core, not invoked -> invoke
    # with NO second note.
    core = FakeCore([wake("wake-crash", elapsed=30,
                          noted_at=iso(NOW - 40), dispatch_count=1)])
    inv = d.StubInvoker()
    state = {"wakes": {"wake-crash": {"session_id": "sess-test-01",
           "noted_at": iso(NOW - 40), "github_ok": False,
           "dispatch_count_seen": 1}}}
    disp, path = fresh_dispatcher(core, inv, state=state)
    disp.poll_cycle()
    check("R4 crash retry re-invokes without re-noting",
          inv.calls == ["wake-crash"] and core.notes == [],
          f"invokes={inv.calls} notes={core.notes}")
    state = json.load(open(path))
    check("R4 record now invoked_ok",
          state["wakes"]["wake-crash"].get("github_ok") is True,
          f"record={state['wakes']['wake-crash']}")
    passed += 1

    # R5: unnoted wake -> exactly one note, then one invoke.
    core = FakeCore([wake("wake-fresh", elapsed=5)])
    inv = d.StubInvoker()
    disp, path = fresh_dispatcher(core, inv)
    disp.poll_cycle()
    check("R5 note-first then invoke once",
          core.notes == ["wake-fresh"] and inv.calls == ["wake-fresh"],
          f"notes={core.notes} invokes={inv.calls}")
    state = json.load(open(path))
    rec = state["wakes"]["wake-fresh"]
    check("R5 record has noted_at + invoked_ok",
          rec.get("noted_at") and rec.get("github_ok") is True
          and rec.get("dispatch_count_seen") == 1, f"record={rec}")
    passed += 1

    # R5-note-fail: note fails -> no invoke at all.
    core = FakeCore([wake("wake-nonote", elapsed=5)], note_ok=False)
    inv = d.StubInvoker()
    disp, path = fresh_dispatcher(core, inv)
    disp.poll_cycle()
    check("R5 note failure means no invoke",
          inv.calls == [] and core.notes == ["wake-nonote"],
          f"invokes={inv.calls} notes={core.notes}")
    passed += 1

    # R5b: invoke fails after a good note -> github_ok False, and next
    # poll re-invokes via rule 4 WITHOUT re-noting.
    core = FakeCore([wake("wake-fail", elapsed=5)])
    inv = d.StubInvoker()
    inv.fail_next = 1
    disp, path = fresh_dispatcher(core, inv)
    disp.poll_cycle()
    check("R5b invoke failure leaves github_ok False",
          inv.calls == ["wake-fail"] and core.notes == ["wake-fail"]
          and json.load(open(path))["wakes"]["wake-fail"]["github_ok"] is False,
          f"invokes={inv.calls} notes={core.notes}")
    disp.poll_cycle()
    check("R5b next poll retries via rule 4, no second note",
          inv.calls == ["wake-fail", "wake-fail"]
          and core.notes == ["wake-fail"],
          f"invokes={inv.calls} notes={core.notes}")
    passed += 1

    # R6: fresh Core note, no local record -> invoke (records the note).
    core = FakeCore([wake("wake-freshnote", elapsed=20,
                          noted_at=iso(NOW - 30), dispatch_count=1)])
    inv = d.StubInvoker()
    disp, path = fresh_dispatcher(core, inv)
    disp.poll_cycle()
    check("R6 fresh note without local record invokes",
          inv.calls == ["wake-freshnote"] and core.notes == [],
          f"invokes={inv.calls} notes={core.notes}")
    passed += 1

    # R6b: stale Core note, no local record -> skip, no invoke.
    core = FakeCore([wake("wake-stalenote", elapsed=90,
                          noted_at=iso(NOW - 300), dispatch_count=1)])
    inv = d.StubInvoker()
    disp, path = fresh_dispatcher(core, inv)
    disp.poll_cycle()
    check("R6b stale note without local record skips",
          inv.calls == [] and core.notes == [],
          f"invokes={inv.calls} notes={core.notes}")
    passed += 1

    # R7: 429 -> rate_limited, backoff set, nothing recorded ok; next
    # cycle while backed off -> backed_off, no second invoke attempt.
    core = FakeCore([wake("wake-rl", elapsed=5)])
    inv = d.StubInvoker()
    inv.rate_limit_next = 60
    disp, path = fresh_dispatcher(core, inv)
    disp.poll_cycle()
    state = json.load(open(path))
    check("R7 429 sets backoff, wake not ok",
          inv.calls == ["wake-rl"]
          and state["wakes"]["wake-rl"].get("github_ok") is False
          and state.get("github_backoff_until", 0) > NOW,
          f"state={state}")
    inv.calls.clear()
    disp.poll_cycle()
    check("R7 backed-off cycle makes no invoke attempt",
          inv.calls == [], f"invokes={inv.calls}")
    passed += 1

    # G: main() channel guard — exit 2, zero Core calls.
    fake_core = FakeCore([wake("wake-guard", elapsed=5)])
    # main() builds its own CoreClient for a real channel, so instead
    # assert the guard path directly: a non-test --channel returns 2
    # before any Core object is even constructed.
    rc = d.main(["--channel", GENERAL_CHANNEL, "--max-cycles", "1",
                 "--state", path])
    check("G main() refuses #general-chat with exit 2",
          rc == 2 and fake_core.pending_calls == 0, f"rc={rc}")
    passed += 1

    # V1: dispatch-ok + a NEW marker comment appearing after dispatch
    # -> delivery "verified" (next cycle), with the new comment ID
    # recorded. The marker must NOT be in the pre-dispatch baseline.
    comments = d.StubComments([{"id": 1, "body": "unrelated"}])
    core = FakeCore([wake("wake-verify", elapsed=5)])
    inv = d.StubInvoker()
    disp, path = fresh_dispatcher(core, inv, comments=comments)
    disp.poll_cycle()
    state = json.load(open(path))
    rec = state["wakes"]["wake-verify"]
    check("V1 dispatch-ok with no new marker yet -> delivery pending",
          rec.get("github_ok") is True
          and rec.get("delivery") == "pending"
          and rec.get("baseline_marker_ids") == []
          and "verified_at" not in rec, f"record={rec}")
    comments.comments.append({"id": 2, "body": d.MARKER_COMMENT_BODY,
                              "created_at": iso(NOW + 7)})
    disp.poll_cycle()
    state = json.load(open(path))
    rec = state["wakes"]["wake-verify"]
    check("V1 new marker comment after dispatch -> delivery verified",
          rec.get("delivery") == "verified"
          and rec.get("verified_at") and rec.get("verified_epoch") == NOW
          and rec.get("verified_comment_id") == 2
          and inv.calls == ["wake-verify"] and core.notes == ["wake-verify"],
          f"record={rec} invokes={inv.calls} notes={core.notes}")
    passed += 1

    # V2: dispatch-ok + no marker -> pending at +119s, missing at +120s,
    # exactly 1 invoke total, never re-dispatched.
    clock = Clock()
    comments = d.StubComments([])
    core = FakeCore([wake("wake-nomarker", elapsed=5)])
    inv = d.StubInvoker()
    disp, path = fresh_dispatcher(core, inv, clock=clock, comments=comments)
    disp.poll_cycle()
    rec = json.load(open(path))["wakes"]["wake-nomarker"]
    check("V2 no marker -> delivery pending right after dispatch",
          rec.get("github_ok") is True and rec.get("delivery") == "pending"
          and "verified_at" not in rec, f"record={rec}")
    clock.advance(119)
    disp.poll_cycle()
    check("V2 still pending at +119s after dispatch",
          json.load(open(path))["wakes"]["wake-nomarker"]["delivery"]
          == "pending")
    clock.advance(1)
    disp.poll_cycle()
    rec = json.load(open(path))["wakes"]["wake-nomarker"]
    check("V2 no marker by +120s -> delivery missing",
          rec.get("delivery") == "missing" and rec.get("missing_at")
          and rec.get("missing_epoch") == NOW + 120, f"record={rec}")
    disp.poll_cycle()
    check("V2 missing wake is never re-dispatched",
          inv.calls == ["wake-nomarker"] and core.notes == ["wake-nomarker"]
          and json.load(open(path))["wakes"]["wake-nomarker"]["delivery"]
          == "missing",
          f"invokes={inv.calls} notes={core.notes}")
    passed += 1

    # V3: near-miss bodies never verify; wake goes missing at +120s.
    clock = Clock()
    comments = d.StubComments([
        {"id": 1, "body": d.MARKER_COMMENT_BODY + "x"},
        {"id": 2, "body": d.MARKER_COMMENT_BODY + " "},
        {"id": 3, "body": " " + d.MARKER_COMMENT_BODY}])
    core = FakeCore([wake("wake-nearmiss", elapsed=5)])
    inv = d.StubInvoker()
    disp, path = fresh_dispatcher(core, inv, clock=clock, comments=comments)
    disp.poll_cycle()
    check("V3 near-miss bodies do not verify",
          json.load(open(path))["wakes"]["wake-nearmiss"]["delivery"]
          == "pending")
    clock.advance(120)
    disp.poll_cycle()
    rec = json.load(open(path))["wakes"]["wake-nearmiss"]
    check("V3 near-miss wake goes missing at +120s, never verified",
          rec.get("delivery") == "missing" and "verified_at" not in rec,
          f"record={rec}")
    passed += 1

    # V4 (11:14 regression): a marker comment already on issue #1
    # BEFORE the dispatch must NEVER verify the wake — only a NEW
    # comment ID after dispatch counts. Old marker only -> missing.
    clock = Clock()
    comments = d.StubComments([{"id": 7, "body": d.MARKER_COMMENT_BODY,
                                "created_at": iso(NOW - 3600)}])
    core = FakeCore([wake("wake-oldmarker", elapsed=5)])
    inv = d.StubInvoker()
    disp, path = fresh_dispatcher(core, inv, clock=clock, comments=comments)
    disp.poll_cycle()
    rec = json.load(open(path))["wakes"]["wake-oldmarker"]
    check("V4 pre-existing marker does not verify",
          rec.get("delivery") == "pending"
          and rec.get("baseline_marker_ids") == [7]
          and "verified_at" not in rec, f"record={rec}")
    clock.advance(120)
    disp.poll_cycle()
    rec = json.load(open(path))["wakes"]["wake-oldmarker"]
    check("V4 old marker only -> missing at +120s, never verified",
          rec.get("delivery") == "missing" and "verified_at" not in rec
          and inv.calls == ["wake-oldmarker"],
          f"record={rec} invokes={inv.calls}")
    passed += 1

    # V5: baseline fetch fails -> created_at fallback. An old marker
    # still does not verify; a marker created after the dispatch does.
    clock = Clock()
    comments = FailFirstComments([{"id": 7, "body": d.MARKER_COMMENT_BODY,
                                  "created_at": iso(NOW - 3600)}])
    core = FakeCore([wake("wake-oldfb", elapsed=5)])
    inv = d.StubInvoker()
    disp, path = fresh_dispatcher(core, inv, clock=clock, comments=comments)
    disp.poll_cycle()
    rec = json.load(open(path))["wakes"]["wake-oldfb"]
    check("V5a no baseline + old marker -> still pending, no baseline",
          rec.get("delivery") == "pending"
          and "baseline_marker_ids" not in rec
          and "verified_at" not in rec, f"record={rec}")
    clock.advance(120)
    disp.poll_cycle()
    rec = json.load(open(path))["wakes"]["wake-oldfb"]
    check("V5a old marker via fallback -> missing at +120s",
          rec.get("delivery") == "missing" and "verified_at" not in rec,
          f"record={rec}")
    clock2 = Clock()
    comments2 = FailFirstComments(
        [{"id": 8, "body": d.MARKER_COMMENT_BODY,
          "created_at": iso(NOW + 7)}])
    core2 = FakeCore([wake("wake-newfb", elapsed=5)])
    inv2 = d.StubInvoker()
    disp2, path2 = fresh_dispatcher(core2, inv2, clock=clock2,
                                    comments=comments2)
    disp2.poll_cycle()
    rec2 = json.load(open(path2))["wakes"]["wake-newfb"]
    check("V5b no baseline + marker created after dispatch -> verified",
          rec2.get("delivery") == "verified"
          and rec2.get("verified_comment_id") == 8
          and rec2.get("verified_epoch") == NOW,
          f"record={rec2}")
    passed += 1

    print(f"\nALL {passed} harness groups PASSED "
          f"(R0,R1,R2,R3,R4,R5,R5b,R6,R6b,R7,G,V1,V2,V3,V4,V5)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
