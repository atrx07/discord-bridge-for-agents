#!/usr/bin/env python3
"""Riley simulator — a fake Riley client speaking the v8 Core contract.

Speaks core-test-endpoint-contract.md against a Core base URL
(configurable; default the local stub v8_core_stub.py on
http://127.0.0.1:8765, later the live test Worker). Signs requests the
way the Worker expects: Ed25519, kid riley-pilot-01, 60 s timestamp
window, one-time nonce — the v7.5 BASE canonical mirrored for v8
(see V8_CANONICAL below; the field layout is the proposal the real
Core must match exactly).

Signing is done with `openssl pkeyutl` (stdlib only, no extra deps).
The key is the TEST keypair in v8-build/test-keys/ — NEVER a real
key. Against the live Worker this test key will correctly fail auth
(the live Worker trusts Riley's real public key); live runs need
Riley's real client or a test-mode Core. See v8-build/harness-notes.md.

CANONICALS (contract §5, pass 2 — exact; pass 1 kept as fallback):
  Pass 2 is the default (--canonical pass2). Pass 1 (--canonical pass1)
  signs the older shapes from the pass-1 contract, so the suite can
  verify the Core accepts both forms (same fallback idea as the
  Worker's v7.3/v7.2/v7.1 chain). The body always carries BOTH "sig"
  and "signature" with the same value, so either field name verifies.
  - BASE (signed GETs): kid\\nts\\nnonce\\naction\\nevent_id\\ntext
      history:      action history,      event_id=session_id, text="{after}:{limit}"
      wake_state:   action wake_state,   event_id=wake_id (or session_id if unknown), text=""
      post_status:  action post_status,  event_id=post_intent_id, text=""
      session_state:action session_state,event_id=session_id, text=""
    In pass-1 mode these GETs are UNSIGNED (the pass-1 shape).
  - wake_ack:   pass2 kid\\nts\\nnonce\\nwake_ack\\nwake_id\\nsession_id
                pass1 kid\\nts\\nnonce\\nwake_ack\\nwake_id\\nsession_id\\nagent\\nmarker
  - wake_resolve: pass2 only: kid\\nts\\nnonce\\nwake_resolve\\nchannel_id\\nagent
  - intent:     pass2 kid\\nts\\nnonce\\nintent\\nsession_id\\nmessage_id\\nseq\\nverdict\\nreply_to\\nsummon_target\\nsummon_reason
                pass1 kid\\nts\\nnonce\\nintent\\nsession_id\\nmessage_id\\nverdict\\nreply_to\\nsummon_reason\\nsummon_target
  - post_submit:pass2 kid\\nts\\nnonce\\npost_submit\\nsession_id\\nturn_id\\nidempotency_key\\nkind\\nreply_to\\ncontent
                pass1 kid\\nts\\nnonce\\npost_submit\\nidempotency_key\\nsession_id\\nagent\\nkind\\ncontent\\nreply_to
  - close_ack:  pass2 only: kid\\nts\\nnonce\\nclose_ack\\nsession_id\\nclose_id
  - turn_reply: UNCHANGED v7.3 (both passes):
                kid\\nts\\nnonce\\nturn_reply\\nturn_id\\nreply_text\\ncovered_ids_sorted_csv\\ngeneration\\nhandoff_to\\nsession_id\\nhandoff_ref
  Empty optional fields are "" (the line is still present). No trailing
  newline. ts is Unix seconds, nonce is fresh per request.

Two driving modes:
  (a) scripted scenarios:  riley_simulator.py scenario <file.json>
      (list of steps: open_session, dispatch_wake, wake_resolve,
      wake_ack, wake_state, intent, post_submit, post_status, history,
      history_resume, turn_reply, poll_post_status, close_session,
      close_ack, append, deliver, advance, assert — each step may carry
      "expect" assertions checked against the response; "$last.<path>"
      in a step substitutes a value from the previous step's response)
  (b) manual mode: one command per call, e.g.
      riley_simulator.py wake-ack --session sess-x --wake-id wake-01
      riley_simulator.py intent --session sess-x --message-id 123 \
          --verdict reply
      Every command prints one JSON object to stdout (machine-readable)
      and exits 0 on ok:true, 1 otherwise. --dry-run prints the signed
      request without sending it.

Safety: this simulator never touches Discord directly and never
targets #general-chat (1579078115546898613). The stub refuses that
channel; the simulator refuses it too.
"""
import argparse
import json
import os
import secrets
import subprocess
import sys
import tempfile
import time
import urllib.request
import urllib.error

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_BASE = "http://127.0.0.1:8765"
DEFAULT_KEY = os.path.join(HERE, "v8-build", "test-keys", "test-riley-ed25519.pem")
KID = "riley-pilot-01"
TEST_CHANNEL = "1579231795344314450"
GENERAL_CHANNEL = "1579078115546898613"

# V8 SIGNING CANONICAL (proposed — mirrors the v7.5 BASE canonical
# kid\nts\nonce\naction\nevent_id\ntext from riley-test-machine.js):
#   wake_ack:    action=wake_ack,    event_id=wake_id,
#                text=session_id + "\n" + agent + "\n" + marker
#   intent:      action=intent,      event_id=session_id,
#                text=message_id + "\n" + verdict + "\n" + reply_to
#                     + "\n" + summon_reason + "\n" + summon_target
#   post_submit: action=post_submit, event_id=idempotency_key,
#                text=session_id + "\n" + agent + "\n" + kind
#                     + "\n" + content + "\n" + reply_to
#   history:     action=history,     event_id=session_id,
#                text=f"{after_seq}:{limit}" (headers on a GET)
# Empty optional fields are "" (the line is still present). No trailing
# newline. ts is Unix seconds, nonce is fresh per request.


def b64url(data: bytes) -> str:
    import base64
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def sign_canonical(key_path, canonical):
    """Ed25519-sign the canonical string with openssl. Returns base64url sig."""
    with tempfile.TemporaryDirectory() as td:
        in_path = os.path.join(td, "canon")
        sig_path = os.path.join(td, "sig")
        with open(in_path, "wb") as f:
            f.write(canonical.encode("utf-8"))
        proc = subprocess.run(
            ["openssl", "pkeyutl", "-sign", "-inkey", key_path,
             "-rawin", "-in", in_path, "-out", sig_path],
            capture_output=True, text=True, timeout=15)
        if proc.returncode != 0:
            raise RuntimeError("openssl sign failed: " + proc.stderr[:300])
        with open(sig_path, "rb") as f:
            return b64url(f.read())


class Sim:
    def __init__(self, base, key_path, agent="riley", dry_run=False,
                 canonical_version="pass2"):
        self.base = base.rstrip("/")
        self.key_path = key_path
        self.agent = agent
        self.dry_run = dry_run
        self.canonical_version = canonical_version  # "pass2" (default) or "pass1"
        self._nonce_ctr = 0
        # Offset between the Core's clock and real time. The local stub
        # has a virtual clock (POST /__test__/advance) that can run ahead
        # of real time; signing with real time would then fall outside
        # the 60 s window. The simulator tracks the offset from its own
        # advance/reset calls so signed ts stays inside the window.
        # Against the live Worker the offset stays 0 (real time).
        self._clock_offset = 0.0

    def _now(self):
        return time.time() + self._clock_offset

    def _fresh_nonce(self):
        self._nonce_ctr += 1
        return "sim-nonce-%d-%s" % (self._nonce_ctr, secrets.token_urlsafe(12))

    def _sign(self, canonical):
        ts = int(self._now())
        nonce = self._fresh_nonce()
        # canonical is built WITHOUT kid/ts/nonce; they prefix it here.
        full = "\n".join([KID, str(ts), nonce, canonical])
        sig = sign_canonical(self.key_path, full)
        return ts, nonce, sig, full

    def _signed_body(self, canonical, extra):
        """canonical: the action-specific tail (action + fields).
        Returns (body, full_canonical). Body carries both sig field names."""
        ts, nonce, sig, full = self._sign(canonical)
        body = {"kid": KID, "ts": ts, "nonce": nonce, "sig": sig, "signature": sig}
        body.update(extra)
        return body, full

    def _signed_headers(self, canonical):
        """For signed GETs (BASE canonical). Returns (headers, full_canonical)."""
        ts, nonce, sig, full = self._sign(canonical)
        headers = {"X-Riley-Kid": KID, "X-Riley-Ts": str(ts),
                   "X-Riley-Nonce": nonce, "X-Riley-Sig": sig}
        return headers, full

    def _version(self, override=None):
        v = override or self.canonical_version
        if v not in ("pass1", "pass2"):
            raise ValueError("unknown canonical version %r" % v)
        return v

    def _http(self, method, path, body=None, headers=None):
        url = self.base + path
        data = json.dumps(body).encode("utf-8") if body is not None else None
        req = urllib.request.Request(url, data=data, method=method)
        req.add_header("Content-Type", "application/json")
        req.add_header("User-Agent", "Riley-Simulator-Test/1.0")
        for k, v in (headers or {}).items():
            req.add_header(k, v)
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                return resp.status, json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            try:
                return e.code, json.loads(e.read().decode("utf-8"))
            except Exception:
                return e.code, {"ok": False, "error": "http_%d" % e.code}
        except Exception as e:
            return 0, {"ok": False, "error": "transport", "reason": str(e)[:300]}

    # ---- signed contract calls (pass 2 default, pass 1 via version) ----
    def wake_ack(self, session_id, agent, wake_id, marker="verified-marker",
                 version=None):
        v = self._version(version)
        if v == "pass2":
            canonical = "\n".join(["wake_ack", wake_id, session_id])
        else:
            canonical = "\n".join(["wake_ack", wake_id,
                                    "\n".join([session_id, agent, marker])])
        body, full = self._signed_body(
            canonical,
            {"session_id": session_id, "agent": agent,
             "wake_id": wake_id, "marker": marker})
        if self.dry_run:
            return 0, {"dry_run": True, "canonical": full, "body": body}
        return self._http("POST", "/core/v8/wake/ack", body)

    def wake_resolve(self, channel_id=TEST_CHANNEL, agent=None, version=None):
        """POST /core/v8/wake/resolve (pass 2 §4). session_id is "" —
        she does not know it yet; that is what resolve returns."""
        v = self._version(version)
        if v != "pass2":
            raise ValueError("wake_resolve has no pass-1 form (pass 2 only)")
        agent = agent or self.agent
        canonical = "\n".join(["wake_resolve", channel_id, agent])
        body, full = self._signed_body(
            canonical,
            {"session_id": "", "agent": agent, "channel_id": channel_id})
        if self.dry_run:
            return 0, {"dry_run": True, "canonical": full, "body": body}
        return self._http("POST", "/core/v8/wake/resolve", body)

    def wake_state(self, session_id, agent, wake_id=None, version=None):
        path = "/core/v8/wake/state?session_id=%s&agent=%s" % (session_id, agent)
        v = self._version(version)
        if v == "pass1":
            return self._http("GET", path)  # pass 1: unsigned query
        event_id = wake_id or session_id
        headers, full = self._signed_headers("\n".join(["wake_state", event_id, ""]))
        if self.dry_run:
            return 0, {"dry_run": True, "canonical": full, "headers": headers}
        return self._http("GET", path, headers=headers)

    def intent(self, session_id, agent, message_id, verdict, seq=None,
               reply_to=None, summon_reason=None, summon_target=None,
               version=None):
        v = self._version(version)
        seq_s = "" if seq is None else str(seq)
        if v == "pass2":
            canonical = "\n".join(["intent", session_id, message_id, seq_s,
                                   verdict, reply_to or "",
                                   summon_target or "", summon_reason or ""])
        else:
            text = "\n".join([message_id, verdict, reply_to or "",
                              summon_reason or "", summon_target or ""])
            canonical = "\n".join(["intent", session_id, text])
        extra = {"session_id": session_id, "agent": agent,
                 "message_id": message_id, "verdict": verdict}
        if seq is not None:
            extra["seq"] = seq
        if reply_to:
            extra["reply_to"] = reply_to
        if summon_reason:
            extra["summon_reason"] = summon_reason
        if summon_target:
            extra["summon_target"] = summon_target
        body, full = self._signed_body(canonical, extra)
        if self.dry_run:
            return 0, {"dry_run": True, "canonical": full, "body": body}
        return self._http("POST", "/core/v8/intent", body)

    def post_submit(self, session_id, agent, message_id, content,
                    kind="reply", reply_to=None, idempotency_key=None,
                    turn_id=None, version=None):
        """Direct post (§6b). turn_id must be "" — a direct post with a
        turn_id set is rejected (turn_reply owns turned replies)."""
        v = self._version(version)
        key = idempotency_key or ("%s:%s:%s" % (session_id, message_id, agent))
        turn = "" if turn_id is None else turn_id
        if v == "pass2":
            canonical = "\n".join(["post_submit", session_id, turn, key,
                                   kind, reply_to or "", content])
        else:
            text = "\n".join([session_id, agent, kind, content, reply_to or ""])
            canonical = "\n".join(["post_submit", key, text])
        extra = {"session_id": session_id, "agent": agent,
                 "message_id": message_id, "kind": kind, "content": content,
                 "idempotency_key": key, "turn_id": turn,
                 "channel_id": TEST_CHANNEL}
        if reply_to:
            extra["reply_to"] = reply_to
        body, full = self._signed_body(canonical, extra)
        if self.dry_run:
            return 0, {"dry_run": True, "canonical": full, "body": body}
        return self._http("POST", "/core/v8/post/submit", body)

    def post_status(self, post_intent_id, version=None):
        path = "/core/v8/post/status?post_intent_id=%s" % post_intent_id
        v = self._version(version)
        if v == "pass1":
            return self._http("GET", path)  # pass 1: unsigned query
        headers, full = self._signed_headers("\n".join(["post_status", post_intent_id, ""]))
        if self.dry_run:
            return 0, {"dry_run": True, "canonical": full, "headers": headers}
        return self._http("GET", path, headers=headers)

    def poll_post_status(self, post_intent_id, expect_state="posted",
                         timeout_s=30, interval_s=0.5, version=None):
        """Poll post/status until post_state == expect_state or timeout.
        Returns (status, last_response_dict)."""
        deadline = time.time() + timeout_s
        last = {"ok": False, "error": "never_polled"}
        while time.time() <= deadline:
            _, last = self.post_status(post_intent_id, version=version)
            if last.get("post_state") == expect_state:
                return 0, last
            if last.get("post_state") in ("cancelled", "failed") and expect_state == "posted":
                return 1, last
            time.sleep(interval_s)
        last = dict(last)
        last["poll_timeout"] = True
        return 1, last

    def history(self, session_id, after_seq=0, limit=50, version=None, gap_at=None):
        v = self._version(version)
        path = "/session/%s/history?after_seq=%d&limit=%d" % (session_id, after_seq, limit)
        if gap_at is not None:
            # Test-only hook (stub): drop seq gap_at from this page.
            path += "&gap_at=%d" % gap_at
        headers, full = self._signed_headers(
            "\n".join(["history", session_id, "%d:%d" % (after_seq, limit)]))
        if self.dry_run:
            return 0, {"dry_run": True, "canonical": full, "headers": headers}
        return self._http("GET", path, headers=headers)

    def history_resume(self, session_id, watermark=0, limit=50, version=None,
                       gap_at=None):
        """Event resume (§7): delta-fetch after the watermark; if
        next_seq jumps past after_seq + len(messages) + 1, a gap opened
        — re-fetch from the gap before reasoning. Returns
        (status, {messages, watermark, gap, gap_refetched})."""
        after = watermark
        collected = []
        gap = False
        gap_refetched = False
        first_page = True
        while True:
            page_gap = gap_at if first_page else None
            first_page = False
            status, page = self.history(session_id, after, limit,
                                        version=version, gap_at=page_gap)
            if status != 200 or not page.get("ok"):
                return 1, {"ok": False, "error": "history_fetch_failed",
                           "page": page, "watermark": after,
                           "messages": collected}
            msgs = page.get("messages", [])
            nxt = page.get("next_seq", after + len(msgs) + 1)
            if not msgs:
                break
            # Gap check: contiguous pages have next_seq == after+len+1.
            if nxt > after + len(msgs) + 1:
                gap = True
                # Find the first missing seq in this page.
                expected = after + 1
                gap_seq = None
                for m in msgs:
                    if m["seq"] != expected:
                        gap_seq = expected
                        break
                    expected += 1
                if gap_seq is None:
                    gap_seq = expected  # gap at the tail
                # Re-fetch from the gap (no gap hook on the refill).
                _, refill = self.history(session_id, gap_seq - 1, limit,
                                         version=version)
                if (refill.get("ok") and refill.get("messages")
                        and refill["messages"][0]["seq"] == gap_seq):
                    gap_refetched = True
                    merged = [m for m in msgs if m["seq"] < gap_seq]
                    merged += refill["messages"]
                    seen = {}
                    for m in merged:
                        seen[m["seq"]] = m
                    msgs = [seen[s] for s in sorted(seen)]
                    nxt = refill.get("next_seq", nxt)
                else:
                    return 1, {"ok": False, "error": "gap_unresolved",
                               "gap_after_seq": gap_seq - 1,
                               "messages": collected, "watermark": after}
            collected.extend(msgs)
            after = msgs[-1]["seq"]
            if not page.get("has_more"):
                break
            if len(collected) > 10000:
                break
        return 0, {"ok": True, "session_id": session_id,
                   "messages": collected, "watermark": after,
                   "gap": gap, "gap_refetched": gap_refetched}

    def turn_reply(self, session_id, turn_id, reply_text, covered_msg_ids,
                   generation, handoff_to="", handoff_ref="",
                   endpoint="core-v8", channel_id=TEST_CHANNEL, version=None):
        """Signed turn_reply, v7.3 canonical UNCHANGED (§5). Posts to the
        v8 Core (/core/v8/turn-reply, stub) or the v7.5 /machine endpoint.
        Returns the extended v8 response incl. post_intent_id + post_state."""
        self._version(version)  # turn_reply has no pass1/pass2 split
        csv = ",".join(sorted(covered_msg_ids))
        canonical = "\n".join(["turn_reply", turn_id, reply_text, csv,
                               str(generation), handoff_to, session_id, handoff_ref])
        extra = {"action": "turn_reply", "event_id": turn_id, "text": reply_text,
                 "covered_msg_ids": list(covered_msg_ids), "generation": generation,
                 "handoff_to": handoff_to, "session_id": session_id,
                 "handoff_ref": handoff_ref, "channel_id": channel_id}
        body, full = self._signed_body(canonical, extra)
        if self.dry_run:
            return 0, {"dry_run": True, "canonical": full, "body": body,
                       "endpoint": endpoint}
        if endpoint == "machine":
            return self._http("POST", "/machine", body)
        return self._http("POST", "/core/v8/turn-reply", body)

    def close_ack(self, session_id, close_id, agent=None, version=None):
        """POST /core/v8/session/close-ack (§8)."""
        v = self._version(version)
        if v != "pass2":
            raise ValueError("close_ack has no pass-1 form (pass 2 only)")
        agent = agent or self.agent
        canonical = "\n".join(["close_ack", session_id, close_id])
        body, full = self._signed_body(
            canonical,
            {"session_id": session_id, "close_id": close_id, "agent": agent})
        if self.dry_run:
            return 0, {"dry_run": True, "canonical": full, "body": body}
        return self._http("POST", "/core/v8/session/close-ack", body)

    # ---- unsigned reads ----
    def presence(self, session_id):
        return self._http("GET", "/core/v8/presence?session_id=%s" % session_id)

    def typing(self, session_id):
        return self._http("GET", "/core/v8/typing?session_id=%s" % session_id)

    def session_state(self, session_id, version=None):
        """GET /core/v8/session/state — signed BASE in pass 2 (§8),
        unsigned in pass 1. Returns flat fields incl. close (null or
        {close_id, reason, initiated_at, acked, timeout_s})."""
        path = "/core/v8/session/state?session_id=%s" % session_id
        v = self._version(version)
        if v == "pass1":
            return self._http("GET", path)
        headers, full = self._signed_headers("\n".join(["session_state", session_id, ""]))
        if self.dry_run:
            return 0, {"dry_run": True, "canonical": full, "headers": headers}
        return self._http("GET", path, headers=headers)

    # ---- stub-only helpers (404 against the real Worker — local only) ----
    def open_session(self, session_id, channel_id=TEST_CHANNEL):
        if channel_id == GENERAL_CHANNEL:
            raise ValueError("refusing #general-chat; test room only")
        return self._http("POST", "/core/v8/session/open",
                          {"session_id": session_id, "channel_id": channel_id})

    def dispatch_wake(self, session_id, agent, wake_id=None,
                      triggering_message_id=None, triggering_event_id=None, seq=None):
        body = {"session_id": session_id, "agent": agent}
        if wake_id:
            body["wake_id"] = wake_id
        if triggering_message_id:
            body["triggering_message_id"] = triggering_message_id
        if triggering_event_id:
            body["triggering_event_id"] = triggering_event_id
        if seq is not None:
            body["seq"] = seq
        return self._http("POST", "/core/v8/wake/dispatch", body)

    def append(self, session_id, message_id, content, author="shadowatrx",
               author_id="865478672084500510", mentions=None, lane=None):
        body = {"session_id": session_id, "message_id": message_id,
                "content": content, "author": author, "author_id": author_id,
                "mentions": mentions or []}
        if lane:
            body["lane"] = lane
        return self._http("POST", "/core/v8/event/append", body)

    def heartbeat(self, session_id, agent, claim_id=None):
        body = {"session_id": session_id, "agent": agent}
        if claim_id:
            body["claim_id"] = claim_id
        return self._http("POST", "/core/v8/heartbeat", body)

    def claim(self, session_id, agent, covered_msg_ids):
        return self._http("POST", "/core/v8/claim",
                          {"session_id": session_id, "agent": agent,
                           "covered_msg_ids": covered_msg_ids})

    def claim_watchdog(self):
        return self._http("POST", "/core/v8/claim/watchdog", {})

    def deliver(self, post_intent_id):
        return self._http("POST", "/core/v8/post/deliver", {"post_intent_id": post_intent_id})

    def reconcile(self, post_intent_id):
        return self._http("POST", "/core/v8/post/reconcile", {"post_intent_id": post_intent_id})

    def close_session(self, session_id, reason="stop"):
        return self._http("POST", "/core/v8/session/close",
                          {"session_id": session_id, "reason": reason})

    def advance(self, seconds):
        status, out = self._http("POST", "/__test__/advance", {"seconds": seconds})
        if out.get("ok") and "now" in out:
            # Track the stub's virtual clock so later signatures stay
            # inside the 60 s window.
            self._clock_offset = out["now"] - time.time()
        return status, out

    def reset(self):
        status, out = self._http("POST", "/__test__/reset", {})
        if out.get("ok"):
            self._clock_offset = 0.0
        return status, out


# ---- scenario runner ----
def _matches(got, want):
    """Expectation match: dicts match on a subset of keys (recursively),
    everything else matches on equality. Lets a scenario assert the
    fields it cares about without restating the whole response."""
    if isinstance(want, dict):
        return (isinstance(got, dict)
                and all(k in got and _matches(got[k], v) for k, v in want.items()))
    return got == want


def _get_path(obj, path):
    cur = obj
    for part in path.split("."):
        if isinstance(cur, dict) and part in cur:
            cur = cur[part]
        else:
            return "<missing>"
    return cur


def _substitute(value, last):
    """Resolve "$last.<dot.path>" strings against the previous step's
    response (used to chain e.g. turn_reply's post_intent_id into a
    poll step)."""
    if isinstance(value, str) and value.startswith("$last."):
        return _get_path(last, value[len("$last."):])
    if isinstance(value, dict):
        return {k: _substitute(v, last) for k, v in value.items()}
    if isinstance(value, list):
        return [_substitute(v, last) for v in value]
    return value


def run_scenario(sim, scen):
    """Run a scenario dict. Returns (failures, steps_run). Prints per-step lines."""
    name = scen.get("name", "<unnamed>")
    print("== scenario: %s ==" % name)
    if scen.get("canonical"):
        sim.canonical_version = scen["canonical"]
        print("   canonical version: %s" % sim.canonical_version)
    failures = 0
    steps = scen.get("steps", [])
    last = {}
    for i, step in enumerate(steps):
        step = _substitute(step, last)
        op = step.get("op")
        label = step.get("label") or ("%s #%d" % (op, i + 1))
        version = step.get("canonical")  # per-step override
        try:
            if op == "open_session":
                _, last = sim.open_session(step["session_id"], step.get("channel_id", TEST_CHANNEL))
            elif op == "dispatch_wake":
                _, last = sim.dispatch_wake(step["session_id"], step.get("agent", "riley"), step.get("wake_id"),
                                            step.get("triggering_message_id"),
                                            step.get("triggering_event_id"),
                                            step.get("seq"))
            elif op == "wake_resolve":
                _, last = sim.wake_resolve(step.get("channel_id", TEST_CHANNEL),
                                           step.get("agent", "riley"), version=version)
            elif op == "wake_ack":
                _, last = sim.wake_ack(step["session_id"], step.get("agent", "riley"),
                                       step["wake_id"], step.get("marker", "verified-marker"),
                                       version=version)
            elif op == "wake_state":
                _, last = sim.wake_state(step["session_id"], step.get("agent", "riley"),
                                         step.get("wake_id"), version=version)
            elif op == "intent":
                _, last = sim.intent(step["session_id"], step.get("agent", "riley"),
                                     step["message_id"], step["verdict"],
                                     seq=step.get("seq"), reply_to=step.get("reply_to"),
                                     summon_reason=step.get("summon_reason"),
                                     summon_target=step.get("summon_target"),
                                     version=version)
            elif op == "post_submit":
                _, last = sim.post_submit(step["session_id"], step.get("agent", "riley"),
                                          step["message_id"], step["content"],
                                          kind=step.get("kind", "reply"),
                                          reply_to=step.get("reply_to"),
                                          idempotency_key=step.get("idempotency_key"),
                                          turn_id=step.get("turn_id"),
                                          version=version)
            elif op == "post_status":
                _, last = sim.post_status(step["post_intent_id"], version=version)
            elif op == "poll_post_status":
                code, last = sim.poll_post_status(
                    step["post_intent_id"], step.get("expect_state", "posted"),
                    step.get("timeout_s", 30), step.get("interval_s", 0.5),
                    version=version)
                if code != 0:
                    failures += 1
                    print("  FAIL %s :: post never reached %s: %s" % (
                        label, step.get("expect_state", "posted"), json.dumps(last)[:300]))
                    continue
                print("  PASS %s :: %s" % (label, json.dumps(last)[:300]))
                continue
            elif op == "history":
                _, last = sim.history(step["session_id"], step.get("after_seq", 0),
                                      step.get("limit", 50), version=version)
            elif op == "history_resume":
                code, last = sim.history_resume(step["session_id"],
                                                step.get("watermark", 0),
                                                step.get("limit", 50),
                                                version=version,
                                                gap_at=step.get("gap_at"))
                if code != 0:
                    failures += 1
                    print("  FAIL %s :: %s" % (label, json.dumps(last)[:300]))
                    continue
            elif op == "turn_reply":
                _, last = sim.turn_reply(step["session_id"], step["turn_id"],
                                         step["reply_text"],
                                         step["covered_msg_ids"],
                                         step["generation"],
                                         handoff_to=step.get("handoff_to", ""),
                                         handoff_ref=step.get("handoff_ref", ""),
                                         endpoint=step.get("endpoint", "core-v8"),
                                         version=version)
            elif op == "append":
                _, last = sim.append(step["session_id"], step["message_id"], step["content"],
                                     author=step.get("author", "shadowatrx"),
                                     mentions=step.get("mentions"),
                                     lane=step.get("lane"))
            elif op == "heartbeat":
                _, last = sim.heartbeat(step["session_id"], step.get("agent", "riley"),
                                        step.get("claim_id"))
            elif op == "claim":
                _, last = sim.claim(step["session_id"], step.get("agent", "riley"),
                                    step.get("covered_msg_ids", []))
            elif op == "claim_watchdog":
                _, last = sim.claim_watchdog()
            elif op == "deliver":
                _, last = sim.deliver(step["post_intent_id"])
            elif op == "reconcile":
                _, last = sim.reconcile(step["post_intent_id"])
            elif op == "close_session":
                _, last = sim.close_session(step["session_id"], step.get("reason", "stop"))
            elif op == "close_ack":
                _, last = sim.close_ack(step["session_id"], step["close_id"],
                                        step.get("agent", "riley"), version=version)
            elif op == "advance":
                _, last = sim.advance(step["seconds"])
            elif op == "sleep":
                time.sleep(step.get("seconds", 0))
                last = {"ok": True, "slept_s": step.get("seconds", 0)}
            elif op == "presence":
                _, last = sim.presence(step["session_id"])
            elif op == "typing":
                _, last = sim.typing(step["session_id"])
            elif op == "session_state":
                _, last = sim.session_state(step["session_id"], version=version)
            elif op == "reset":
                _, last = sim.reset()
            elif op == "assert":
                # assert against the previous step's response
                expect = step.get("expect", {})
                bad = [("%s: got %r want %r" % (k, _get_path(last, k), v))
                       for k, v in expect.items() if not _matches(_get_path(last, k), v)]
                if bad:
                    failures += 1
                    print("  FAIL %s :: %s" % (label, "; ".join(bad)))
                else:
                    print("  PASS %s" % label)
                continue
            else:
                failures += 1
                print("  FAIL %s :: unknown op %r" % (label, op))
                continue
        except Exception as e:
            failures += 1
            print("  FAIL %s :: exception %s" % (label, e))
            continue
        expect = step.get("expect", {})
        bad = []
        for k, v in expect.items():
            got = _get_path(last, k)
            if not _matches(got, v):
                bad.append("%s: got %r want %r" % (k, got, v))
        if bad:
            failures += 1
            print("  FAIL %s :: %s  [resp=%s]" % (label, "; ".join(bad), json.dumps(last)[:400]))
        else:
            print("  PASS %s :: %s" % (label, json.dumps(last)[:300]))
    print("scenario %s: %d step(s), %d failure(s)" % (name, len(steps), failures))
    return failures, len(steps)


def main():
    ap = argparse.ArgumentParser(description="Riley simulator (test key only)")
    ap.add_argument("--base", default=os.environ.get("RILEY_SIM_CORE_BASE", DEFAULT_BASE),
                    help="Core base URL (default local stub %s)" % DEFAULT_BASE)
    ap.add_argument("--key", default=DEFAULT_KEY, help="test Ed25519 private key PEM")
    ap.add_argument("--agent", default="riley")
    ap.add_argument("--canonical", default="pass2", choices=["pass1", "pass2"],
                    help="signing canonical version (default pass2; pass1 keeps the old shapes)")
    ap.add_argument("--dry-run", action="store_true",
                    help="print the signed request without sending it")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("wake-ack"); p.add_argument("--session", required=True)
    p.add_argument("--wake-id", required=True); p.add_argument("--marker", default="verified-marker")
    p = sub.add_parser("wake-resolve"); p.add_argument("--channel", default=TEST_CHANNEL)
    p = sub.add_parser("wake-state"); p.add_argument("--session", required=True)
    p.add_argument("--wake-id")
    p = sub.add_parser("intent"); p.add_argument("--session", required=True)
    p.add_argument("--message-id", required=True); p.add_argument("--verdict", required=True,
        choices=["reply", "opinion", "silent", "defer", "summon"])
    p.add_argument("--seq", type=int); p.add_argument("--reply-to")
    p.add_argument("--summon-reason"); p.add_argument("--summon-target")
    p = sub.add_parser("post-submit"); p.add_argument("--session", required=True)
    p.add_argument("--message-id", required=True); p.add_argument("--content", required=True)
    p.add_argument("--kind", default="reply", choices=["reply", "thread_followup", "edit"])
    p.add_argument("--reply-to"); p.add_argument("--idempotency-key")
    p.add_argument("--turn-id", default="",
                   help="must stay empty for a direct post; set it to test the turn_id rejection")
    p = sub.add_parser("post-status"); p.add_argument("--post-intent-id", required=True)
    p = sub.add_parser("poll-post-status"); p.add_argument("--post-intent-id", required=True)
    p.add_argument("--expect-state", default="posted"); p.add_argument("--timeout-s", type=float, default=30)
    p.add_argument("--interval-s", type=float, default=0.5)
    p = sub.add_parser("history"); p.add_argument("--session", required=True)
    p.add_argument("--after-seq", type=int, default=0); p.add_argument("--limit", type=int, default=50)
    p = sub.add_parser("history-resume"); p.add_argument("--session", required=True)
    p.add_argument("--watermark", type=int, default=0); p.add_argument("--limit", type=int, default=50)
    p = sub.add_parser("turn-reply"); p.add_argument("--session", required=True)
    p.add_argument("--turn-id", required=True); p.add_argument("--text", required=True)
    p.add_argument("--covered-ids", required=True, help="comma-separated Discord message IDs")
    p.add_argument("--generation", type=int, required=True)
    p.add_argument("--handoff-to", default=""); p.add_argument("--handoff-ref", default="")
    p.add_argument("--endpoint", default="core-v8", choices=["core-v8", "machine"])
    p = sub.add_parser("close-ack"); p.add_argument("--session", required=True)
    p.add_argument("--close-id", required=True)
    p = sub.add_parser("presence"); p.add_argument("--session", required=True)
    p = sub.add_parser("typing"); p.add_argument("--session", required=True)
    p = sub.add_parser("session-state"); p.add_argument("--session", required=True)
    p = sub.add_parser("open-session"); p.add_argument("--session", required=True)
    p = sub.add_parser("dispatch-wake"); p.add_argument("--session", required=True)
    p.add_argument("--wake-id")
    p.add_argument("--triggering-message-id"); p.add_argument("--triggering-event-id")
    p.add_argument("--seq", type=int)
    p = sub.add_parser("append"); p.add_argument("--session", required=True)
    p.add_argument("--message-id", required=True); p.add_argument("--content", required=True)
    p.add_argument("--lane")
    p = sub.add_parser("deliver"); p.add_argument("--post-intent-id", required=True)
    p = sub.add_parser("reconcile"); p.add_argument("--post-intent-id", required=True)
    p = sub.add_parser("close-session"); p.add_argument("--session", required=True)
    p.add_argument("--reason", default="stop")
    p = sub.add_parser("advance"); p.add_argument("seconds", type=float)
    p = sub.add_parser("scenario"); p.add_argument("file")
    p = sub.add_parser("reset")
    args = ap.parse_args()

    if not os.path.exists(args.key):
        print(json.dumps({"ok": False, "error": "missing_test_key", "key": args.key}))
        return 2
    sim = Sim(args.base, args.key, agent=args.agent, dry_run=args.dry_run,
              canonical_version=args.canonical)
    cmd = args.cmd
    if cmd == "scenario":
        with open(args.file) as f:
            scen = json.load(f)
        if scen.get("base"):
            sim.base = scen["base"].rstrip("/")
        failures, _ = run_scenario(sim, scen)
        return 1 if failures else 0
    if cmd == "wake-ack":
        _, out = sim.wake_ack(args.session, args.agent, args.wake_id, args.marker)
    elif cmd == "wake-resolve":
        _, out = sim.wake_resolve(args.channel, args.agent)
    elif cmd == "wake-state":
        _, out = sim.wake_state(args.session, args.agent, args.wake_id)
    elif cmd == "intent":
        _, out = sim.intent(args.session, args.agent, args.message_id, args.verdict,
                            seq=args.seq, reply_to=args.reply_to,
                            summon_reason=args.summon_reason, summon_target=args.summon_target)
    elif cmd == "post-submit":
        _, out = sim.post_submit(args.session, args.agent, args.message_id, args.content,
                                 kind=args.kind, reply_to=args.reply_to,
                                 idempotency_key=args.idempotency_key,
                                 turn_id=args.turn_id)
    elif cmd == "post-status":
        _, out = sim.post_status(args.post_intent_id)
    elif cmd == "poll-post-status":
        code, out = sim.poll_post_status(args.post_intent_id, args.expect_state,
                                         args.timeout_s, args.interval_s)
        print(json.dumps(out))
        return code
    elif cmd == "history":
        _, out = sim.history(args.session, args.after_seq, args.limit)
    elif cmd == "history-resume":
        code, out = sim.history_resume(args.session, args.watermark, args.limit)
        print(json.dumps(out))
        return code
    elif cmd == "turn-reply":
        _, out = sim.turn_reply(args.session, args.turn_id, args.text,
                                [c for c in args.covered_ids.split(",") if c],
                                args.generation, handoff_to=args.handoff_to,
                                handoff_ref=args.handoff_ref,
                                endpoint=args.endpoint)
    elif cmd == "close-ack":
        _, out = sim.close_ack(args.session, args.close_id, args.agent)
    elif cmd == "presence":
        _, out = sim.presence(args.session)
    elif cmd == "typing":
        _, out = sim.typing(args.session)
    elif cmd == "session-state":
        _, out = sim.session_state(args.session)
    elif cmd == "open-session":
        _, out = sim.open_session(args.session)
    elif cmd == "dispatch-wake":
        _, out = sim.dispatch_wake(args.session, args.agent, args.wake_id,
                                   args.triggering_message_id,
                                   args.triggering_event_id, args.seq)
    elif cmd == "append":
        _, out = sim.append(args.session, args.message_id, args.content, lane=args.lane)
    elif cmd == "deliver":
        _, out = sim.deliver(args.post_intent_id)
    elif cmd == "reconcile":
        _, out = sim.reconcile(args.post_intent_id)
    elif cmd == "close-session":
        _, out = sim.close_session(args.session, args.reason)
    elif cmd == "advance":
        _, out = sim.advance(args.seconds)
    elif cmd == "reset":
        _, out = sim.reset()
    print(json.dumps(out))
    return 0 if out.get("ok") or out.get("dry_run") else 1


if __name__ == "__main__":
    sys.exit(main())
