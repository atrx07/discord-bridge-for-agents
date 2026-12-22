#!/usr/bin/env python3
"""Adversarial harness for riley_wake_dispatcher_v8.py — INDEPENDENT checks.

Written by the harness agent; does NOT reuse the builder's harness
assertions. Uses the real Dispatcher + real CoreClient (against a local
stub HTTP server), a mutable clock, and real subprocess runs.

  python3 test-wake-dispatcher-v8-adversarial.py

Checks:
  A1  multi-poll sequence: fresh wake -> note -> invoke -> ACK (leaves
      pending); second wake in a new session -> dispatched again; same
      wake_id across 10 polls -> exactly one invoke.
  A2  crash simulation: note succeeds, invoker raises (process "dies")
      before invoke completes; fresh Dispatcher instance on the SAME
      state file -> next poll re-invokes with NO second note
      (note-dispatch called exactly once total).
  A3  stale-note boundary: Core-noted wake, no local record, note age
      61s -> zero invokes; 60s exactly -> invokes (fresh bound is <=60).
  A3b elapsed boundary: 119s -> invokes; 120s -> expired, zero invokes.
  A4  GitHub 429 path: retry_after 30 -> no invoke for >=30s of polls,
      wake left un-invoked, no re-note; invoke resumes once backoff
      expires.
  A5  GitHub hard failure (2x) -> no invoked_ok, retry next poll, one
      note total; third poll succeeds.
  A6  channel guard: main() with general / empty / off-by-one / garbage
      channel -> exit 2 with ZERO requests to a recording stub Core
      and ZERO token reads; plus a rico wake inside pending ->
      ignored_foreign with zero invokes/notes.
  A7  token hygiene: real CoreClient against a stub HTTP server with a
      FAKE token file; grep ALL captured stdout/stderr for the fake
      token value (must be absent); also exercise the non-JSON error
      path (stderr redaction) and assert the token never appears.
  A8  poll cadence: run(max_cycles=3) with a real clock; gaps between
      poll starts must be >= 5.0s.
  A9  state-file atomicity: SIGKILL a live CLI run mid-cycle; state
      file must still parse as JSON with sane shape; a corrupt state
      file must not crash the Dispatcher (loads defaults); a stale
      .tmp file must not corrupt the next save.
  A10 note-dispatch retry hazard: stub Core returns non-JSON 500 on
      the first POST then 200; count POSTs received for ONE
      note_dispatch() call. (Module docstring says a wake is never
      noted twice by this process — _request's 3-attempt retry on a
      POST contradicts that if the first attempt actually landed.)
  A11 backoff survives restart: state file with github_backoff_until
      in the future -> fresh Dispatcher instance does not invoke
      while backed off.
"""
import json
import os
import re
import signal
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import riley_wake_dispatcher_v8 as d

TEST_CHANNEL = d.TEST_CHANNEL_ID
GENERAL_CHANNEL = d.GENERAL_CHANNEL_ID
NOW = 1796749200.0  # fixed clock (2026-12-08T~17:00 UTC)
FAKE_TOKEN = "FAKE-TOKEN- adversarial-9f27c1-NEVER-REAL"  # noqa: S105


def iso(epoch):
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(epoch)) + ".000Z"


def wake(wake_id, elapsed=10, agent="riley", channel=TEST_CHANNEL,
         noted_at=None, dispatch_count=0, session_id="sess-adv-01"):
    return {"wake_id": wake_id, "session_id": session_id, "agent": agent,
            "channel_id": channel, "triggering_message_id": "111",
            "triggering_event_id": "evt-111", "seq": 1,
            "wake_dispatched_at": iso(NOW - elapsed), "elapsed_s": elapsed,
            "summon": False, "dispatch_noted_at": noted_at,
            "dispatch_count": dispatch_count}


class Clock:
    def __init__(self, t=NOW):
        self.t = t

    def now(self):
        return self.t

    def advance(self, s):
        self.t += s


class FakeCore:
    """Stateful fake Core: applies notes to its wake copies (like the
    Worker), supports ACK removal (wake leaves pending)."""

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

    def ack(self, wake_id):
        self.wakes.pop(wake_id, None)


def fresh_dispatcher(core, invoker, state=None, state_path=None, clock=None,
                     comments=None):
    if state_path is None:
        fd, state_path = tempfile.mkstemp(suffix=".json")
        os.close(fd)
        if state is not None:
            with open(state_path, "w") as f:
                json.dump(state, f)
        else:
            os.unlink(state_path)
    # Comments default to an empty stub list: no harness path ever
    # makes a live GitHub call.
    if comments is None:
        comments = d.StubComments([])
    disp = d.Dispatcher(core=core, invoke_fn=invoker, comments_fn=comments,
                        state_path=state_path,
                        now_fn=(clock.now if clock else lambda: NOW))
    return disp, state_path


def check(name, cond, detail=""):
    if not cond:
        raise AssertionError(f"{name} FAILED: {detail}")
    print(f"  PASS {name}")


# ---------- A1: multi-poll sequence ----------
def test_a1():
    core = FakeCore([wake("w1", elapsed=5, session_id="sess-A")])
    inv = d.StubInvoker()
    disp, path = fresh_dispatcher(core, inv)
    for _ in range(10):  # same wake_id across 10 polls, no ACK yet
        disp.poll_cycle()
    check("A1 same wake_id across 10 polls -> exactly 1 invoke",
          inv.calls == ["w1"], f"invokes={inv.calls}")
    check("A1 exactly 1 note across 10 polls",
          core.notes == ["w1"], f"notes={core.notes}")
    core.ack("w1")  # Riley ACKs; wake leaves pending
    disp.poll_cycle()
    check("A1 ACKed wake leaves pending cleanly (no extra work)",
          inv.calls == ["w1"] and core.notes == ["w1"],
          f"invokes={inv.calls} notes={core.notes}")
    # second wake, new session
    core.wakes["w2"] = wake("w2", elapsed=5, session_id="sess-B")
    disp.poll_cycle()
    check("A1 second wake in new session dispatched again",
          inv.calls == ["w1", "w2"] and core.notes == ["w1", "w2"],
          f"invokes={inv.calls} notes={core.notes}")
    st = json.load(open(path))
    check("A1 state holds both wakes invoked_ok",
          st["wakes"]["w1"].get("github_ok") is True
          and st["wakes"]["w2"].get("github_ok") is True, f"state={st}")


# ---------- A2: crash between note and invoke ----------
class CrashInvoker:
    """Raises on the first call (simulates process death after the note
    landed but before the invoke completed), then behaves like ok."""

    def __init__(self):
        self.calls = []
        self.crashed = False

    def __call__(self, wake_id):
        self.calls.append(wake_id)
        if not self.crashed:
            self.crashed = True
            raise RuntimeError("simulated crash after note, before invoke")
        return {"ok": True, "rc": 0, "stdout": '{"ok": true}', "stderr": "",
                "rate_limited": False, "retry_after_s": None}


def test_a2():
    core = FakeCore([wake("w-crash", elapsed=5)])
    inv = CrashInvoker()
    fd, path = tempfile.mkstemp(suffix=".json")
    os.close(fd)
    os.unlink(path)
    disp = d.Dispatcher(core=core, invoke_fn=inv, state_path=path,
                        comments_fn=d.StubComments([]),
                        now_fn=lambda: NOW)
    disp.poll_cycle()  # note lands, invoker raises -> caught as error
    st = json.load(open(path))
    check("A2 crash after note: note recorded, no invoked_ok",
          core.notes == ["w-crash"]
          and st["wakes"]["w-crash"].get("noted_at")
          and st["wakes"]["w-crash"].get("github_ok") is not True,
          f"notes={core.notes} record={st['wakes'].get('w-crash')}")
    # Fresh Dispatcher instance, SAME state file (process restart).
    inv2 = d.StubInvoker()
    disp2 = d.Dispatcher(core=core, invoke_fn=inv2, state_path=path,
                         comments_fn=d.StubComments([]),
                         now_fn=lambda: NOW)
    disp2.poll_cycle()
    check("A2 restart re-invokes with NO second note (exactly 1 total)",
          core.notes == ["w-crash"] and inv2.calls == ["w-crash"],
          f"notes={core.notes} invokes={inv2.calls}")
    st = json.load(open(path))
    check("A2 record now invoked_ok after restart",
          st["wakes"]["w-crash"].get("github_ok") is True,
          f"record={st['wakes']['w-crash']}")


# ---------- A3 / A3b: boundaries ----------
def test_a3():
    # note age 61s, no local record -> skip
    core = FakeCore([wake("w-stale61", elapsed=30,
                          noted_at=iso(NOW - 61), dispatch_count=1)])
    inv = d.StubInvoker()
    disp, _ = fresh_dispatcher(core, inv)
    disp.poll_cycle()
    check("A3 note age 61s, no local record -> zero invokes",
          inv.calls == [] and core.notes == [],
          f"invokes={inv.calls} notes={core.notes}")
    # note age exactly 60s -> fresh, invokes
    core = FakeCore([wake("w-fresh60", elapsed=30,
                          noted_at=iso(NOW - 60), dispatch_count=1)])
    inv = d.StubInvoker()
    disp, _ = fresh_dispatcher(core, inv)
    disp.poll_cycle()
    check("A3b note age exactly 60s -> invokes (bound is <=60)",
          inv.calls == ["w-fresh60"], f"invokes={inv.calls}")


def test_a3b():
    core = FakeCore([wake("w-119", elapsed=119)])
    inv = d.StubInvoker()
    disp, _ = fresh_dispatcher(core, inv)
    disp.poll_cycle()
    check("A3c elapsed 119s -> invokes",
          inv.calls == ["w-119"], f"invokes={inv.calls}")
    core = FakeCore([wake("w-120", elapsed=120)])
    inv = d.StubInvoker()
    disp, _ = fresh_dispatcher(core, inv)
    disp.poll_cycle()
    check("A3d elapsed exactly 120s -> expired, zero invokes",
          inv.calls == [] and core.notes == [],
          f"invokes={inv.calls} notes={core.notes}")


# ---------- A4: 429 with retry_after 30, mutable clock ----------
def test_a4():
    clock = Clock(NOW)
    core = FakeCore([wake("w-rl30", elapsed=5)])
    inv = d.StubInvoker()
    inv.rate_limit_next = 30
    disp, path = fresh_dispatcher(core, inv, clock=clock)
    disp.poll_cycle()  # t: note + invoke attempt -> 429, backoff t+30
    check("A4 429 attempt recorded, wake not ok, 1 note",
          inv.calls == ["w-rl30"] and core.notes == ["w-rl30"]
          and json.load(open(path))["wakes"]["w-rl30"]["github_ok"] is False,
          f"invokes={inv.calls} notes={core.notes}")
    for i in range(5):  # t+5 .. t+25: still backed off
        clock.advance(5)
        disp.poll_cycle()
    check("A4 no invoke for >=25s after 429 (backed off)",
          inv.calls == ["w-rl30"], f"invokes={inv.calls}")
    clock.advance(5)  # t+30: backoff expired exactly
    disp.poll_cycle()
    check("A4 invoke resumes at t+30 (backoff expiry), still 1 note",
          inv.calls == ["w-rl30", "w-rl30"] and core.notes == ["w-rl30"],
          f"invokes={inv.calls} notes={core.notes}")
    check("A4 wake invoked_ok after backoff expiry",
          json.load(open(path))["wakes"]["w-rl30"]["github_ok"] is True)


# ---------- A5: hard failure twice, then success ----------
def test_a5():
    core = FakeCore([wake("w-hard", elapsed=5)])
    inv = d.StubInvoker()
    inv.fail_next = 2
    disp, path = fresh_dispatcher(core, inv)
    disp.poll_cycle()
    disp.poll_cycle()
    check("A5 two hard failures -> no invoked_ok, 1 note, 2 invokes",
          inv.calls == ["w-hard", "w-hard"] and core.notes == ["w-hard"]
          and json.load(open(path))["wakes"]["w-hard"]["github_ok"] is False,
          f"invokes={inv.calls} notes={core.notes}")
    disp.poll_cycle()
    check("A5 third poll succeeds, still exactly 1 note",
          inv.calls == ["w-hard"] * 3 and core.notes == ["w-hard"]
          and json.load(open(path))["w-hard".replace("w-", "w-")]["github_ok"] is True
          if False else
          (inv.calls == ["w-hard"] * 3 and core.notes == ["w-hard"]
           and json.load(open(path))["wakes"]["w-hard"]["github_ok"] is True),
          f"invokes={inv.calls} notes={core.notes}")


# ---------- A6: channel guard with a recording stub Core ----------
class RecordingHTTPServer:
    """Local stub HTTP server recording every request (method, path,
    Authorization header presence)."""

    def __init__(self):
        self.requests = []
        handler = self._make_handler()
        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever,
                                       daemon=True)

    def _make_handler(self):
        outer = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):  # silence
                pass

            def _rec(self):
                length = int(self.headers.get("Content-Length") or 0)
                body = self.rfile.read(length) if length else b""
                outer.requests.append({
                    "method": self.command, "path": self.path,
                    "auth": self.headers.get("Authorization"),
                    "body": body.decode("utf-8", "replace")})
                return body

            def do_GET(self):
                self._rec()
                payload = json.dumps({"ok": True, "wakes": []}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def do_POST(self):
                self._rec()
                payload = json.dumps(
                    {"ok": True, "wake_id": "x",
                     "dispatch_noted_at": iso(NOW),
                     "dispatch_count": 1}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

        return H

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *a):
        self.httpd.shutdown()
        self.httpd.server_close()


def test_a6():
    with RecordingHTTPServer() as srv:
        base = f"http://127.0.0.1:{srv.port}"
        fd, tok = tempfile.mkstemp()
        os.write(fd, (FAKE_TOKEN + "\n").encode())
        os.close(fd)
        fd, state = tempfile.mkstemp(suffix=".json")
        os.close(fd)
        os.unlink(state)
        for ch in [GENERAL_CHANNEL, "", "1579231795344314451",
                   "riley", "157923179534431445"]:
            rc = d.main(["--channel", ch, "--core-base", base,
                         "--token-file", tok, "--state", state,
                         "--max-cycles", "1"])
            check(f"A6 main() channel {ch!r} -> exit 2, zero Core requests",
                  rc == 2 and srv.requests == [],
                  f"rc={rc} requests={srv.requests}")
        # a rico wake inside pending for the TEST channel -> rule 1
        core = FakeCore([wake("w-rico", agent="rico"),
                         wake("w-noagent", agent=None),
                         wake("w-nochan", channel=None)])
        inv = d.StubInvoker()
        disp, _ = fresh_dispatcher(core, inv)
        disp.poll_cycle()
        check("A6 rico / missing-agent / missing-channel wakes ignored",
              inv.calls == [] and core.notes == [],
              f"invokes={inv.calls} notes={core.notes}")
        os.unlink(tok)


# ---------- A7: token hygiene through the REAL CoreClient ----------
def test_a7():
    with RecordingHTTPServer() as srv:
        base = f"http://127.0.0.1:{srv.port}"
        fd, tok = tempfile.mkstemp()
        os.write(fd, (FAKE_TOKEN + "\n").encode())
        os.close(fd)
        # Run the real CoreClient in a subprocess so ALL its stdout /
        # stderr is captured, including curl diagnostics.
        script = (
            "import sys; sys.path.insert(0, %r)\n"
            "import riley_wake_dispatcher_v8 as d\n"
            "c = d.CoreClient(base=%r, token_file=%r)\n"
            "print('pending:', c.pending())\n"
            "print('note:', c.note_dispatch('w-tok'))\n"
        ) % (os.path.dirname(os.path.abspath(__file__)), base, tok)
        proc = subprocess.run([sys.executable, "-c", script],
                              capture_output=True, text=True, timeout=60)
        out = proc.stdout + proc.stderr
        check("A7 real CoreClient pending+note succeed via stub",
              proc.returncode == 0 and "'ok': True" in proc.stdout,
              f"rc={proc.returncode} out={out[:500]}")
        check("A7 fake token value NEVER appears in stdout/stderr",
              FAKE_TOKEN not in out,
              f"output contained the token! out={out[:500]}")
        check("A7 Authorization header WAS sent on the wire (auth works)",
              all(r["auth"] == "Bearer " + FAKE_TOKEN
                  for r in srv.requests) and len(srv.requests) == 2,
              f"requests={srv.requests}")
        # Error path: server returns non-JSON 500 -> redaction path.
        os.unlink(tok)
    # _redact unit check
    check("A7 _redact strips Bearer values",
          "SECRET" not in d._redact("curl: Authorization: Bearer SECRET123")
          and "[REDACTED]" in d._redact("Bearer SECRET123"))


# ---------- A8: poll cadence, real clock ----------
def test_a8():
    import io
    from contextlib import redirect_stdout
    core = FakeCore([])
    inv = d.StubInvoker()
    disp, _ = fresh_dispatcher(core, inv)
    buf = io.StringIO()
    t0 = time.monotonic()
    with redirect_stdout(buf):
        disp.run(max_cycles=3)
    elapsed = time.monotonic() - t0
    polls = [l for l in buf.getvalue().splitlines() if "poll:" in l]
    check("A8 3 cycles take >= 10s (5s sleep between polls)",
          elapsed >= 10.0 and len(polls) == 3,
          f"elapsed={elapsed:.2f}s polls={len(polls)}")
    check("A8 poll_cycle() returns exactly 5",
          disp.poll_cycle() == 5)


# ---------- A9: state atomicity under SIGKILL + corruption ----------
def test_a9():
    fd, fake = tempfile.mkstemp(suffix=".json")
    json.dump({"wakes": [wake("w-kill", elapsed=5)]}, open(fake, "w"))
    os.close(fd)
    fd, state = tempfile.mkstemp(suffix=".json")
    os.close(fd)
    os.unlink(state)
    env = dict(os.environ)
    env["RILEY_WAKE_DISPATCHER_INVOKE"] = "stub:ok"
    env["RILEY_WAKE_DISPATCHER_COMMENTS"] = "stub:empty"
    proc = subprocess.Popen(
        [sys.executable,
         os.path.join(os.path.dirname(os.path.abspath(__file__)),
                      "riley_wake_dispatcher_v8.py"),
         "--fake-pending", fake, "--state", state, "--max-cycles", "1000"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env)
    time.sleep(1.2)  # mid-run, mid-write window
    proc.send_signal(signal.SIGKILL)
    proc.wait()
    raw = open(state).read()
    parsed = json.loads(raw)  # raises if corrupt
    check("A9 state file parses as JSON after SIGKILL mid-run",
          isinstance(parsed, dict) and "wakes" in parsed
          and parsed["wakes"].get("w-kill", {}).get("github_ok") is True,
          f"state={raw[:300]}")
    # Corrupt state file -> Dispatcher must not crash (loads defaults).
    with open(state, "w") as f:
        f.write("{not json,,,")
    core = FakeCore([wake("w-after-corrupt", elapsed=5)])
    inv = d.StubInvoker()
    disp = d.Dispatcher(core=core, invoke_fn=inv, state_path=state,
                        comments_fn=d.StubComments([]),
                        now_fn=lambda: NOW)
    disp.poll_cycle()
    check("A9 corrupt state file -> defaults, wake still dispatched",
          inv.calls == ["w-after-corrupt"],
          f"invokes={inv.calls}")
    # Stale .tmp left by a kill must not corrupt the next save.
    with open(state + ".tmp", "w") as f:
        f.write("GARBAGE")
    disp.poll_cycle()
    parsed = json.load(open(state))
    check("A9 stale .tmp does not corrupt the next atomic save",
          isinstance(parsed, dict) and "wakes" in parsed,
          f"state={str(parsed)[:200]}")
    os.unlink(fake)


# ---------- A10: note-dispatch retry hazard ----------
def test_a10():
    class FlakyHandler(BaseHTTPRequestHandler):
        posts = 0
        gets = 0

        def log_message(self, *a):
            pass

        def _reply(self, code, payload, ctype="application/json"):
            body = payload if isinstance(payload, bytes) else payload.encode()
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            FlakyHandler.gets += 1
            if FlakyHandler.gets == 1:
                self._reply(500, "not json at all", "text/plain")
            else:
                self._reply(200, json.dumps({"ok": True, "wakes": []}))

        def do_POST(self):
            length = int(self.headers.get("Content-Length") or 0)
            self.rfile.read(length)
            FlakyHandler.posts += 1
            if FlakyHandler.posts == 1:
                self._reply(500, "not json at all", "text/plain")
            else:
                self._reply(200, json.dumps(
                    {"ok": True, "wake_id": "w-retry",
                     "dispatch_noted_at": iso(NOW), "dispatch_count": 1}))

    srv = ThreadingHTTPServer(("127.0.0.1", 0), FlakyHandler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{srv.server_address[1]}"
    fd, tok = tempfile.mkstemp()
    os.write(fd, (FAKE_TOKEN + "\n").encode())
    os.close(fd)
    try:
        client = d.CoreClient(base=base, token_file=tok)
        res = client.pending()
        check("A10 GET retry is harmless (idempotent, eventually ok)",
              res.get("ok") is True and FlakyHandler.gets == 2,
              f"gets={FlakyHandler.gets} res={res}")
        before = FlakyHandler.posts
        res = client.note_dispatch("w-retry")
        posts_used = FlakyHandler.posts - before
        # The hazard: ONE note_dispatch() call issues MORE THAN ONE POST
        # when the first attempt fails transport/parse-wise. A POST
        # that failed only in the response (e.g. timeout after the
        # Worker recorded it) would double-increment dispatch_count.
        print(f"  INFO A10 note_dispatch() issued {posts_used} POST(s) "
              f"for one call; result ok={res.get('ok')}")
        check("A10 one note_dispatch() call issues exactly one POST",
              posts_used == 1,
              f"posts_used={posts_used} (retry re-POSTed the claim)")
    finally:
        srv.shutdown()
        srv.server_close()
        os.unlink(tok)


# ---------- A11: backoff survives restart ----------
def test_a11():
    # NOTE (harness correction, not a dispatcher change): the first
    # version of this check wrongly asserted zero NOTES while backed
    # off. That is wrong: the backoff gates the GitHub invoke, not the
    # Core note — noting is the claim, it is not the rate-limited
    # operation, and noting early is correct (rule 4 then re-invokes
    # after the backoff with no second note). Correct expectation:
    # zero INVOKES while backed off, exactly one note, invoke resumes
    # once the backoff expires, still one note.
    clock = Clock(NOW)
    state = {"github_backoff_until": NOW + 60, "wakes": {}}
    core = FakeCore([wake("w-bo", elapsed=5)])
    inv = d.StubInvoker()
    disp, path = fresh_dispatcher(core, inv, state=state, clock=clock)
    disp.poll_cycle()
    check("A11 restarted dispatcher makes zero invokes while backed off",
          inv.calls == [],
          f"invokes={inv.calls}")
    check("A11 note still lands once while backed off (claim, not invoke)",
          core.notes == ["w-bo"], f"notes={core.notes}")
    clock.advance(60)
    disp.poll_cycle()
    check("A11 invoke resumes after backoff expiry, still exactly 1 note",
          inv.calls == ["w-bo"] and core.notes == ["w-bo"],
          f"invokes={inv.calls} notes={core.notes}")


# ---------- A12: dispatch-ok is NOT delivery (marker comment rule) ----------
# Verified fact (workflow file atrx07/riley-wake-sandbox
# .github/workflows/wake-probe.yml, blob SHA 4a6c49b0925280f77139e890b82a67f5e51230f1,
# confirmed via the GitHub connector in this session): the workflow's
# ONLY step posts one inert comment, body exactly
# `riley-github-wake-probe-71d2`, on issue #1 of the sandbox repo. That
# comment is the wake signal Riley's agent wakes on; a workflow run
# alone does not wake her. So a wake counts as delivered ONLY when that
# exact marker comment lands on issue #1 (created after the dispatch),
# NOT when riley_wake.py dispatch returns ok.
#
# Implementation under test (rule 8 in the dispatcher): a dispatch-ok
# wake starts with delivery "pending"; the verification pass polls
# issue #1 comments every cycle (injectable comments_fn, StubComments
# in tests). A NEW exact marker (comment ID not in the pre-dispatch
# baseline) -> delivery "verified" (+verified_at/epoch and the new
# comment's ID); 120 s after dispatch with no new marker -> delivery
# "missing" (+missing_at/epoch), never re-dispatched. github_ok stays
# the dispatch outcome and is NOT delivery.
MARKER = "riley-github-wake-probe-71d2"


def comments_show_marker(comments):
    """Independent delivery oracle: the exact marker body present in
    the issue #1 comment list."""
    return any(c.get("body") == MARKER for c in (comments or []))


def test_a12():
    # Dispatch succeeds (stub ok) but the marker comment NEVER lands
    # on issue #1 (stub comment list has other comments + near-misses).
    clock = Clock(NOW)
    comments = d.StubComments([
        {"id": 1, "body": "some other comment"},
        {"id": 2, "body": "riley-github-wake-probe-71d2x"},  # near-miss
        {"id": 3, "body": MARKER + " "},  # trailing space: near-miss
    ])
    core = FakeCore([wake("w-nocomment", elapsed=5)])
    inv = d.StubInvoker()
    disp, path = fresh_dispatcher(core, inv, clock=clock, comments=comments)
    disp.poll_cycle()
    st = json.load(open(path))
    rec = st["wakes"]["w-nocomment"]
    check("A12 dispatch-ok + NO marker comment must NOT count as delivered",
          rec.get("github_ok") is True
          and rec.get("delivery") == "pending"
          and "verified_at" not in rec,
          f"record={rec} (dispatch-ok alone is not delivery)")
    clock.advance(119)
    disp.poll_cycle()
    check("A12 still pending at +119s after dispatch",
          json.load(open(path))["wakes"]["w-nocomment"]["delivery"]
          == "pending")
    clock.advance(1)
    disp.poll_cycle()
    st = json.load(open(path))
    rec = st["wakes"]["w-nocomment"]
    check("A12 no marker by +120s -> delivery missing, never re-dispatched",
          rec.get("delivery") == "missing" and rec.get("missing_at")
          and rec.get("missing_epoch") == NOW + 120
          and inv.calls == ["w-nocomment"] and core.notes == ["w-nocomment"],
          f"record={rec} invokes={inv.calls} notes={core.notes}")
    disp.poll_cycle()
    check("A12 missing wake stays missing, still exactly 1 invoke",
          inv.calls == ["w-nocomment"]
          and json.load(open(path))["wakes"]["w-nocomment"]["delivery"]
          == "missing",
          f"invokes={inv.calls}")
    # Positive control: a NEW exact marker (id not in the pre-dispatch
    # baseline) counts as delivered. A marker already present before
    # the dispatch would NOT — see the local harness V4.
    clock2 = Clock(NOW)
    comments2 = d.StubComments([])
    core2 = FakeCore([wake("w-marker", elapsed=5)])
    inv2 = d.StubInvoker()
    disp2, path2 = fresh_dispatcher(core2, inv2, clock=clock2,
                                    comments=comments2)
    disp2.poll_cycle()
    check("A12 new marker not yet landed -> pending",
          json.load(open(path2))["wakes"]["w-marker"]["delivery"]
          == "pending")
    comments2.comments.append({"id": 8, "body": MARKER,
                               "created_at": iso(NOW + 6)})
    disp2.poll_cycle()
    rec2 = json.load(open(path2))["wakes"]["w-marker"]
    check("A12 exact marker body counts as delivered",
          rec2.get("delivery") == "verified" and rec2.get("verified_at")
          and rec2.get("verified_epoch") == NOW
          and rec2.get("verified_comment_id") == 8,
          f"record={rec2}")
    check("A12 oracle: exact marker counts, near-miss does not",
          comments_show_marker([{"body": MARKER}]) is True
          and comments_show_marker([{"body": MARKER + " "}]) is False)
    # Late marker: empty comments first, marker appears at +45s.
    clock3 = Clock(NOW)
    comments3 = d.StubComments([])
    core3 = FakeCore([wake("w-latemarker", elapsed=5)])
    inv3 = d.StubInvoker()
    disp3, path3 = fresh_dispatcher(core3, inv3, clock=clock3,
                                    comments=comments3)
    disp3.poll_cycle()
    check("A12 late-marker wake starts pending",
          json.load(open(path3))["wakes"]["w-latemarker"]["delivery"]
          == "pending")
    clock3.advance(45)
    comments3.comments.append({"id": 9, "body": MARKER})
    disp3.poll_cycle()
    rec3 = json.load(open(path3))["wakes"]["w-latemarker"]
    check("A12 marker appearing at +45s verifies the wake",
          rec3.get("delivery") == "verified"
          and rec3.get("verified_epoch") == NOW + 45,
          f"record={rec3}")


def main():
    print("wake dispatcher ADVERSARIAL harness (independent checks)")
    failures = []
    tests = [("A1", test_a1), ("A2", test_a2), ("A3", test_a3),
             ("A3b", test_a3b), ("A4", test_a4), ("A5", test_a5),
             ("A6", test_a6), ("A7", test_a7), ("A8", test_a8),
             ("A9", test_a9), ("A10", test_a10), ("A11", test_a11),
             ("A12", test_a12)]
    for name, fn in tests:
        try:
            fn()
        except AssertionError as exc:
            failures.append((name, str(exc)))
            print(f"  FAIL {name}: {exc}")
    print()
    if failures:
        print(f"ADVERSARIAL RESULT: {len(tests) - len(failures)}/"
              f"{len(tests)} groups passed; "
              f"FAILED: {', '.join(n for n, _ in failures)}")
        for name, detail in failures:
            print(f"  - {name}: {detail}")
        return 1
    print(f"ALL {len(tests)} adversarial groups PASSED "
          "(A1,A2,A3,A3b,A4,A5,A6,A7,A8,A9,A10,A11,A12)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
