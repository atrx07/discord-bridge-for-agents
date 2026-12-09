#!/usr/bin/env python3
"""test-v8-simulator-local.py — simulator-vs-contract test runner.

Starts the v8 Core stub on its own port, runs every scenario in
v8-build/scenarios/ through riley_simulator.py (pass-2 canonicals by
default, then the pure pass-1 scenarios again with --canonical pass1),
and runs direct-HTTP negative auth tests (each unauthorized failure
mode from contract §5) plus a few contract-shape checks the scenarios
do not cover (over-long content, unknown post intent, wrong wake_state
event_id).

Local only: fake data, test keypair, stub Core. No Discord, no deploy,
no live services. Exit 0 only if every check passes.

Usage:
  python3 test-v8-simulator-local.py [--port 8766] [--keep-stub]
"""
import argparse
import json
import os
import subprocess
import sys
import time
import urllib.request
import urllib.error

HERE = os.path.dirname(os.path.abspath(__file__))
SIM = os.path.join(HERE, "riley_simulator.py")
STUB = os.path.join(HERE, "v8_core_stub.py")
SCEN_DIR = os.path.join(HERE, "v8-build", "scenarios")
KEY = os.path.join(HERE, "v8-build", "test-keys", "test-riley-ed25519.pem")

# Scenarios that exercise only pass-1 endpoints (safe to re-run with
# --canonical pass1). history-and-stop is hybrid: its close_ack steps
# are pinned to pass2 in the file, so it re-runs cleanly too.
PASS1_SCENARIOS = ["wake-lifecycle.json", "intent-collision.json",
                   "summon.json", "post-idempotency.json",
                   "history-and-stop.json"]

failures = 0
passes = 0


def check(name, cond, detail=""):
    global failures, passes
    if cond:
        passes += 1
        print("  PASS %s" % name)
    else:
        failures += 1
        print("  FAIL %s :: %s" % (name, detail))


def http(base, method, path, body=None, headers=None):
    req = urllib.request.Request(base + path,
                                 data=json.dumps(body).encode() if body is not None else None,
                                 method=method)
    req.add_header("Content-Type", "application/json")
    for k, v in (headers or {}).items():
        req.add_header(k, v)
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            return r.status, json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read().decode())
        except Exception:
            return e.code, {"ok": False, "error": "http_%d" % e.code}


def run_sim(args, base):
    proc = subprocess.run([sys.executable, SIM, "--base", base, "--key", KEY] + args,
                          capture_output=True, text=True, timeout=60)
    return proc.returncode, proc.stdout, proc.stderr


def wait_health(base, timeout=15):
    for _ in range(int(timeout * 2)):
        try:
            status, body = http(base, "GET", "/health")
            if status == 200 and body.get("ok"):
                return True
        except Exception:
            pass
        time.sleep(0.5)
    return False


def main():
    global failures
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8766)
    ap.add_argument("--keep-stub", action="store_true",
                    help="leave the stub running after the run (debug only)")
    args = ap.parse_args()
    base = "http://127.0.0.1:%d" % args.port

    stub = subprocess.Popen([sys.executable, STUB, "--port", str(args.port)],
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        if not wait_health(base):
            print("FATAL: stub did not come up on %s" % base)
            return 2
        print("== stub up on %s ==" % base)

        # ---- 1. All scenarios, pass-2 canonicals (default) ----
        print("\n== Pass 2 scenarios (default canonicals) ==")
        scen_files = sorted(f for f in os.listdir(SCEN_DIR) if f.endswith(".json"))
        for f in scen_files:
            rc, out, err = run_sim(["scenario", os.path.join(SCEN_DIR, f)], base)
            last = [l for l in out.strip().split("\n") if l.startswith("scenario ")]
            check("scenario %s" % f, rc == 0, (last[-1] if last else out[-300:] + err[-200:]))

        # ---- 2. Pure pass-1 scenarios re-run with pass-1 canonicals ----
        print("\n== Pass 1 re-run (--canonical pass1) ==")
        for f in PASS1_SCENARIOS:
            rc, out, err = run_sim(["--canonical", "pass1", "scenario",
                                    os.path.join(SCEN_DIR, f)], base)
            last = [l for l in out.strip().split("\n") if l.startswith("scenario ")]
            check("pass1 scenario %s" % f, rc == 0, (last[-1] if last else out[-300:] + err[-200:]))

        # ---- 3. Direct-HTTP negatives: every §5 unauthorized mode ----
        print("\n== Auth negatives (contract §5) ==")
        sys.path.insert(0, HERE)
        import importlib.util
        spec = importlib.util.spec_from_file_location("sim", SIM)
        sim_mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(sim_mod)
        sim = sim_mod.Sim(base, KEY)

        def signed_body(canonical_tail, extra):
            ts, nonce, sig, full = sim._sign(canonical_tail)
            body = {"kid": sim_mod.KID, "ts": ts, "nonce": nonce,
                    "sig": sig, "signature": sig}
            body.update(extra)
            return body

        # N0: setup — open session + dispatch a wake for the negatives.
        _, out = sim.open_session("sess-neg-01")
        check("N0 setup open_session", out.get("ok") is True, json.dumps(out))
        _, out = sim.dispatch_wake("sess-neg-01", "riley", "wake-neg-01")
        check("N0 setup dispatch_wake", out.get("ok") is True, json.dumps(out))

        # N1: wake_ack, session_id changed after signing. (Note: the
        # pass-2 wake_ack canonical binds wake_id + session_id only —
        # the marker is NOT in the canonical, so swapping the marker
        # alone correctly still verifies; the marker is a constant label,
        # not an authority carrier. If the real Core wants the marker
        # bound, the canonical must add it — see harness-notes.md.)
        body = signed_body("\n".join(["wake_ack", "wake-neg-01", "sess-neg-01"]),
                           {"session_id": "sess-neg-01", "agent": "riley",
                            "wake_id": "wake-neg-01", "marker": "verified-marker"})
        body["session_id"] = "sess-neg-02"  # changed AFTER signing
        status, out = http(base, "POST", "/core/v8/wake/ack", body)
        check("N1 session_id changed after signing -> 401 unauthorized",
              status == 401 and out.get("error") == "unauthorized", json.dumps(out))

        # N1b: wake_id changed after signing.
        body = signed_body("\n".join(["wake_ack", "wake-neg-01", "sess-neg-01"]),
                           {"session_id": "sess-neg-01", "agent": "riley",
                            "wake_id": "wake-neg-01", "marker": "verified-marker"})
        body["wake_id"] = "wake-neg-99"  # changed AFTER signing
        status, out = http(base, "POST", "/core/v8/wake/ack", body)
        check("N1b wake_id changed after signing -> 401 unauthorized",
              status == 401 and out.get("error") == "unauthorized", json.dumps(out))

        # N2: stale ts (120 s old).
        import time as _t
        stale_ts = int(_t.time()) - 120
        canon = "\n".join([sim_mod.KID, str(stale_ts), "stale-nonce-001",
                           "wake_ack", "wake-neg-01", "sess-neg-01"])
        sig = sim_mod.sign_canonical(KEY, canon)
        body = {"kid": sim_mod.KID, "ts": stale_ts, "nonce": "stale-nonce-001",
                "sig": sig, "signature": sig, "session_id": "sess-neg-01",
                "agent": "riley", "wake_id": "wake-neg-01", "marker": "verified-marker"}
        status, out = http(base, "POST", "/core/v8/wake/ack", body)
        check("N2 stale ts (120 s old) -> 401 unauthorized",
              status == 401 and out.get("error") == "unauthorized", json.dumps(out))

        # N3: reused nonce — same signed body twice.
        body = signed_body("\n".join(["wake_ack", "wake-neg-01", "sess-neg-01"]),
                           {"session_id": "sess-neg-01", "agent": "riley",
                            "wake_id": "wake-neg-01", "marker": "verified-marker"})
        status1, out1 = http(base, "POST", "/core/v8/wake/ack", body)
        check("N3a first use of nonce accepted",
              status1 == 200 and out1.get("ok") is True, json.dumps(out1))
        status2, out2 = http(base, "POST", "/core/v8/wake/ack", body)
        check("N3b reused nonce -> 401 unauthorized (nonce reused)",
              status2 == 401 and "nonce reused" in out2.get("reason", ""), json.dumps(out2))

        # N4: bad kid.
        body = signed_body("\n".join(["wake_ack", "wake-neg-01", "sess-neg-01"]),
                           {"session_id": "sess-neg-01", "agent": "riley",
                            "wake_id": "wake-neg-01", "marker": "verified-marker"})
        body["kid"] = "riley-pilot-99"
        status, out = http(base, "POST", "/core/v8/wake/ack", body)
        check("N4 bad kid -> 401 unauthorized",
              status == 401 and out.get("error") == "unauthorized", json.dumps(out))

        # N5: bad sig length (truncated signature).
        body = signed_body("\n".join(["wake_ack", "wake-neg-01", "sess-neg-01"]),
                           {"session_id": "sess-neg-01", "agent": "riley",
                            "wake_id": "wake-neg-01", "marker": "verified-marker"})
        body["sig"] = body["sig"][:20]
        body["signature"] = body["sig"]
        status, out = http(base, "POST", "/core/v8/wake/ack", body)
        check("N5 truncated signature -> 401 unauthorized",
              status == 401 and out.get("error") == "unauthorized", json.dumps(out))

        # N6: wake_resolve with a bad signature.
        body = signed_body("\n".join(["wake_resolve", "1579231795344314450", "riley"]),
                           {"session_id": "", "agent": "riley",
                            "channel_id": "1579231795344314450"})
        body["sig"] = "A" * 86  # valid length, wrong bytes
        body["signature"] = body["sig"]
        status, out = http(base, "POST", "/core/v8/wake/resolve", body)
        check("N6 wake_resolve bad signature -> 401 unauthorized",
              status == 401 and out.get("error") == "unauthorized", json.dumps(out))

        # N7: close_ack with a bad signature.
        body = signed_body("\n".join(["close_ack", "sess-neg-01", "close-1"]),
                           {"session_id": "sess-neg-01", "close_id": "close-1",
                            "agent": "riley"})
        body["sig"] = "A" * 86
        body["signature"] = body["sig"]
        status, out = http(base, "POST", "/core/v8/session/close-ack", body)
        check("N7 close_ack bad signature -> 401 unauthorized",
              status == 401 and out.get("error") == "unauthorized", json.dumps(out))

        # N8: turn_reply with covered IDs changed after signing.
        _, out = sim.turn_reply("sess-neg-01", "turn-neg-01", "reply text",
                                ["1579715000000000901"], 1)
        check("N8a turn_reply baseline accepted",
              out.get("ok") is True and out.get("post_intent_id"), json.dumps(out))
        # Rebuild the same signed body but swap the covered IDs.
        ts, nonce, sig, full = sim._sign("\n".join(
            ["turn_reply", "turn-neg-01", "reply text", "1579715000000000901",
             "1", "", "sess-neg-01", ""]))
        body = {"kid": sim_mod.KID, "ts": ts, "nonce": nonce, "sig": sig,
                "signature": sig, "action": "turn_reply", "event_id": "turn-neg-01",
                "text": "reply text", "covered_msg_ids": ["1579715000000000999"],
                "generation": 1, "handoff_to": "", "session_id": "sess-neg-01",
                "handoff_ref": "", "channel_id": "1579231795344314450"}
        status, out = http(base, "POST", "/core/v8/turn-reply", body)
        check("N8b turn_reply covered IDs changed after signing -> 401",
              status == 401 and out.get("error") == "unauthorized", json.dumps(out))

        # N9: post_submit content over 2000 chars -> content_too_long.
        _, out = sim.post_submit("sess-neg-01", "riley", "1579715000000000902",
                                 "x" * 2001)
        check("N9 content 2001 chars -> content_too_long",
              out.get("ok") is False and out.get("error") == "content_too_long",
              json.dumps(out))

        # N10: history with a tampered signature header -> 401.
        headers = {"X-Riley-Kid": sim_mod.KID, "X-Riley-Ts": str(int(_t.time())),
                   "X-Riley-Nonce": "hist-nonce-001", "X-Riley-Sig": "A" * 86}
        status, out = http(base, "GET",
                           "/session/sess-neg-01/history?after_seq=0&limit=10",
                           headers=headers)
        check("N10 history tampered signature -> 401 unauthorized",
              status == 401 and out.get("error") == "unauthorized", json.dumps(out))

        # N11: wake_state signed with a wrong event_id -> 401.
        headers = {"X-Riley-Kid": sim_mod.KID, "X-Riley-Ts": str(int(_t.time())),
                   "X-Riley-Nonce": "ws-nonce-001"}
        canon = "\n".join([sim_mod.KID, headers["X-Riley-Ts"], "ws-nonce-001",
                           "wake_state", "wake-does-not-exist", ""])
        headers["X-Riley-Sig"] = sim_mod.sign_canonical(KEY, canon)
        status, out = http(base, "GET",
                           "/core/v8/wake/state?session_id=sess-neg-01&agent=riley",
                           headers=headers)
        check("N11 wake_state signed with unknown wake_id -> 401 unauthorized",
              status == 401 and out.get("error") == "unauthorized", json.dumps(out))

        # N12: post_status for an unknown post intent -> 404.
        _, out = sim.post_status("post-does-not-exist")
        check("N12 post_status unknown post_intent_id -> 404 unknown_post_intent",
              out.get("error") == "unknown_post_intent", json.dumps(out))

        # N13: intent with a bad verdict -> 400 bad_verdict.
        _, out = sim.intent("sess-neg-01", "riley", "1579715000000000903", "shout")
        check("N13 intent bad verdict -> bad_verdict",
              out.get("ok") is False and out.get("error") == "bad_verdict",
              json.dumps(out))

        print("\n%d passed, %d failed" % (passes, failures))
        return 1 if failures else 0
    finally:
        if args.keep_stub:
            print("stub left running on %s (pid %d)" % (base, stub.pid))
        else:
            stub.terminate()
            try:
                stub.wait(timeout=5)
            except subprocess.TimeoutExpired:
                stub.kill()


if __name__ == "__main__":
    sys.exit(main())
