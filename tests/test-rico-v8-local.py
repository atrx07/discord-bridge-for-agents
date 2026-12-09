#!/usr/bin/env python3
"""Local verification for Rico's v8 Core client (rico_v8.py) — fakes only.

Run:  python3 test-rico-v8-local.py
Exit 0 = all checks green.

NO live Core, NO Cloudflare, NO Discord, NO #general-chat. The CLI is
run as a subprocess against a stub Core (local HTTP server in this
file, fake data only) on 127.0.0.1 with a FAKE Bearer token written to
a temp file — the real rico-token is never read here.

The stub mirrors the REAL Worker (riley-test-machine.js, v8 build),
not the sibling test stub (v8_core_stub.py), where they differ:
  * NO /core/v8/turn-reply route (it does not exist on the Worker;
    /machine turn_reply is signed Riley-only). Rico's turned reply is
    claim -> post/submit -> post/status -> claim/confirm.
  * Claim progress deadline is 300 s (Worker V8_CLAIM_PROGRESS_DEADLINE_S),
    not the 120 s the sibling stub uses.
  * claim/confirm binds EXACTLY the listed covered IDs (intersection
    with the claim); unlisted covered IDs go back to pending; a list
    with no overlap is rejected (no_covered_ids).
  * History shape is contract §7: messages[], next_seq, has_more.
  * Wake: dispatched <30 s, still_waking 30–120 s, wake_failed >=120 s.
  * Close is two-phase with a 10 s timeout; queued posts are cancelled
    immediately when the close starts.
  * Virtual clock (POST /__test__/advance) so the 30 s / 120 s / 300 s
    thresholds are tested without waiting.

Checks:
  (a) channel guard — the CLI refuses #general-chat (exit 2) and makes
      no request at all.
  (b) wake — state at 30 s is still_waking (never failed); ACK inside
      the 120 s window succeeds; a second wake with no ACK fails only
      at 120 s.
  (c) history + watermark resume — pages in seq order with
      next_seq/has_more; a fetch after the watermark returns only the
      delta.
  (d) claim -> turn-reply -> post/status — queued is NOT delivered;
      after the (stub) Poster delivers, posted carries a real Discord
      message ID and only then counts as delivered; claim-confirm
      answers exactly the covered IDs.
  (e) turn-reply idempotency — same reply twice -> same post_intent_id,
      one Discord message.
  (f) stop-mid-think — once session-state shows a close in progress,
      turn-reply is NOT submitted (exit 3, draft discarded) and a new
      claim is rejected (session_closed); close-ACK completes the close.
  (g) T15 misattribution — a confirm listing the WRONG turn's message
      is rejected and credits nothing; a mixed list answers only the
      IDs that belong to this claim (the 8 Dec morning bug, replayed).
  (h) T15 progress deadline — heartbeats renew the lease only; the
      progress deadline still fires (re-claim + real re-wake) despite
      heartbeats; a progress call extends it.
  (i) intent — first intent wins; explicit silent ACK.
  (j) the fake token never appears in CLI output.
"""
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
import urllib.error
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

HERE = os.path.dirname(os.path.abspath(__file__))
CLI = os.path.join(HERE, "rico_v8.py")
TEST_CHANNEL = "1579231795344314450"
GENERAL_CHANNEL = "1579078115546898613"
FAKE_TOKEN = "fake-rico-token-for-local-tests-only"
RILEY_BOT_ID = "1579119140659142857"
RICO_BOT_ID = "1579114335802892288"
CLAIM_LEASE_S = 60
CLAIM_PROGRESS_DEADLINE_S = 300  # real Worker value (sibling stub: 120)
STILL_WAKING_AT_S = 30
WAKE_FAIL_AT_S = 120
CLOSE_TIMEOUT_S = 10

PASS = []
FAIL = []


def check(name, cond, detail=""):
    if cond:
        PASS.append(name)
        print(f"  PASS  {name}" + (f" — {detail}" if detail else ""))
    else:
        FAIL.append(name)
        print(f"  FAIL  {name}" + (f" — {detail}" if detail else ""))


def iso(ts):
    return time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(ts))


# ---------------------------------------------------------------- stub Core
class CoreState:
    def __init__(self):
        self.lock = threading.Lock()
        self.clock_offset = 0.0
        self.request_count = 0
        self.sessions = {}
        self.wakes = {}
        self.claims = {}
        self.posts = {}
        self.posts_by_key = {}
        self.history = {}
        self.seq = {}
        self.intents = {}
        self.presence = {}
        self.discord = []
        self._discord_ctr = 1579715000000002000
        self._claim_ctr = 0
        self._post_ctr = 0
        self._close_ctr = 0
        self.wake_dispatch_count = 0

    def now(self):
        return time.time() + self.clock_offset

    def advance(self, seconds):
        self.clock_offset += seconds
        return self.now()

    def next_discord_id(self):
        self._discord_ctr += 1
        return str(self._discord_ctr)

    def wake_state_of(self, w):
        if w.get("ack_at") is not None:
            return "acked"
        elapsed = self.now() - w["dispatched_at"]
        if elapsed >= WAKE_FAIL_AT_S:
            return "wake_failed"
        if elapsed >= STILL_WAKING_AT_S:
            return "still_waking"
        return "dispatched"

    def maybe_finalize_close(self, sid):
        s = self.sessions.get(sid)
        if not s or s.get("close_phase") != "closing":
            return
        acked = set(s["close_acks"])
        if acked >= {"riley", "rico"} or \
                self.now() >= s["close_initiated_at"] + CLOSE_TIMEOUT_S:
            s["close_phase"] = "closed"
            s["open"] = False
            s["closed_at"] = iso(self.now())

    def session_open_for_work(self, sid):
        s = self.sessions.get(sid)
        return bool(s and s["open"] and s.get("close_phase") == "open")


STATE = CoreState()


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def _send(self, status, obj):
        data = json.dumps(obj).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _body(self):
        length = int(self.headers.get("Content-Length") or 0)
        if not length:
            return {}
        try:
            return json.loads(self.rfile.read(length).decode("utf-8"))
        except Exception:
            return {"_parse_error": True}

    def _check_auth(self):
        # The harness CLI always sends Bearer; the stub requires it.
        # (The real Worker also accepts Riley's Ed25519 signatures —
        # Rico's client never signs, so the stub only models Bearer.)
        return self.headers.get("Authorization") == "Bearer " + FAKE_TOKEN

    def _check_channel(self, body):
        ch = (body or {}).get("channel_id")
        if ch and ch != TEST_CHANNEL:
            self._send(403, {"ok": False, "error": "forbidden_channel",
                             "reason": "stub never serves #general-chat"})
            return False
        return True

    def do_GET(self):
        parsed = urlparse(self.path)
        q = parse_qs(parsed.query)
        path = parsed.path
        st = STATE
        with st.lock:
            st.request_count += 1
        if path == "/health":
            self._send(200, {"ok": True, "core": "v8-stub-for-rico-v8",
                             "channel": TEST_CHANNEL})
            return
        if not self._check_auth():
            self._send(401, {"ok": False, "error": "unauthorized",
                             "reason": "Bearer required"})
            return
        with st.lock:
            if path == "/core/v8/wake/state":
                sid = q.get("session_id", [""])[0]
                agent = q.get("agent", [""])[0]
                wakes = [w for w in st.wakes.values()
                         if w["session_id"] == sid and w["agent"] == agent]
                if not wakes:
                    self._send(200, {"ok": False, "error": "no_wake",
                                     "reason": "no wake dispatched for this "
                                     "session/agent"})
                    return
                w = max(wakes, key=lambda x: x["dispatched_at"])
                state = st.wake_state_of(w)
                out = {"ok": True, "session_id": sid, "agent": agent,
                       "wake_state": state,
                       "wake_dispatched_at": iso(w["dispatched_at"]),
                       "elapsed_s": round(st.now() - w["dispatched_at"], 1),
                       "fails_at_s": WAKE_FAIL_AT_S}
                if state == "acked":
                    out["wake_ack_at"] = iso(w["ack_at"])
                if state == "wake_failed":
                    out["reason"] = "no ACK within 120 s"
                self._send(200, out)
                return
            if path == "/core/v8/post/status":
                pid = q.get("post_intent_id", [""])[0]
                p = st.posts.get(pid)
                if not p:
                    self._send(404, {"ok": False, "error": "unknown_post_intent",
                                     "reason": "no post intent " + pid})
                    return
                self._send(200, self._post_view(p))
                return
            if path.startswith("/session/") and path.endswith("/history"):
                sid = path.split("/")[2]
                after = int(q.get("after_seq", ["0"])[0] or 0)
                limit = int(q.get("limit", ["50"])[0] or 50)
                page = [e for e in st.history.get(sid, []) if e["seq"] > after]
                page = sorted(page, key=lambda e: e["seq"])[:limit]
                messages = [{"seq": e["seq"], "message_id": e["message_id"],
                             "author": e["author"], "author_id": e["author_id"],
                             "content": e["content"],
                             "message_timestamp": e["message_timestamp"],
                             "mentions": e.get("mentions", [])}
                            for e in page]
                last = page[-1]["seq"] if page else None
                next_seq = (last + 1) if last is not None else after + 1
                has_more = any(e["seq"] > (last if last is not None else after)
                               for e in st.history.get(sid, []))
                self._send(200, {"ok": True, "session_id": sid,
                                 "messages": messages, "next_seq": next_seq,
                                 "has_more": has_more})
                return
            if path == "/core/v8/session/state":
                sid = q.get("session_id", [""])[0]
                s = st.sessions.get(sid)
                if not s:
                    self._send(404, {"ok": False, "error": "unknown_session",
                                     "reason": "no session " + sid})
                    return
                st.maybe_finalize_close(sid)
                close = None
                if s.get("close_phase") in ("closing", "closed"):
                    close = {"close_id": s["close_id"],
                             "reason": s["close_reason"],
                             "initiated_at": iso(s["close_initiated_at"]),
                             "acked": sorted(s["close_acks"]),
                             "timeout_s": CLOSE_TIMEOUT_S,
                             "close_state": s["close_phase"]}
                self._send(200, {"ok": True, "session_id": sid,
                                 "open": s["open"], "close": close})
                return
            if path == "/__test__/events":
                sid = q.get("session_id", [""])[0]
                evs = [{"seq": e["seq"], "message_id": e["message_id"],
                        "status": e["status"],
                        "answered_by": e.get("answered_by")}
                       for e in sorted(st.history.get(sid, []),
                                       key=lambda e: e["seq"])]
                self._send(200, {"ok": True, "session_id": sid,
                                 "events": evs})
                return
            if path == "/__test__/counts":
                self._send(200, {"ok": True,
                                 "requests": st.request_count,
                                 "posts": len(st.posts),
                                 "discord": len(st.discord),
                                 "wake_dispatch_count": st.wake_dispatch_count})
                return
        self._send(404, {"ok": False, "error": "not_found", "reason": path})

    def _post_view(self, p):
        return {"ok": True, "post_intent_id": p["post_intent_id"],
                "idempotency_key": p["idempotency_key"],
                "session_id": p["session_id"], "agent": p["agent"],
                "kind": p["kind"], "reply_to": p["reply_to"],
                "post_state": p["post_state"],
                "discord_msg_id": p["discord_msg_id"],
                "submitted_at": p["submitted_at"]}

    def do_POST(self):
        parsed = urlparse(self.path)
        path = parsed.path
        body = self._body()
        st = STATE
        with st.lock:
            st.request_count += 1
        if body.get("_parse_error"):
            self._send(400, {"ok": False, "error": "bad_json"})
            return
        if path == "/__test__/advance":
            with st.lock:
                now = st.advance(float(body.get("seconds", 0)))
            self._send(200, {"ok": True, "advanced_s": body.get("seconds", 0),
                             "now_iso": iso(now)})
            return
        if not self._check_auth():
            self._send(401, {"ok": False, "error": "unauthorized",
                             "reason": "Bearer required"})
            return
        if not self._check_channel(body):
            return
        with st.lock:
            # ---- stub-only setup ----
            if path == "/core/v8/session/open":
                sid = body.get("session_id", "")
                if not sid:
                    self._send(400, {"ok": False, "error": "missing_session_id"})
                    return
                st.sessions[sid] = {"session_id": sid,
                                    "channel_id": body.get("channel_id", TEST_CHANNEL),
                                    "open": True, "opened_at": iso(st.now()),
                                    "closed_at": None, "close_phase": "open",
                                    "close_id": None, "close_reason": "",
                                    "close_initiated_at": None, "close_acks": {}}
                st.history.setdefault(sid, [])
                st.seq.setdefault(sid, 0)
                self._send(200, {"ok": True, "session_id": sid, "open": True})
                return
            if path == "/core/v8/event/append":
                sid = body.get("session_id", "")
                mid = body.get("message_id", "")
                if not st.session_open_for_work(sid):
                    self._send(200, {"ok": False, "error": "session_closed",
                                     "reason": "session %s not open" % sid})
                    return
                if any(e["message_id"] == mid for e in st.history.get(sid, [])):
                    self._send(200, {"ok": True, "appended": False,
                                     "duplicate": True, "session_id": sid,
                                     "message_id": mid})
                    return
                st.seq[sid] += 1
                ev = {"seq": st.seq[sid], "session_id": sid,
                      "channel_id": body.get("channel_id", TEST_CHANNEL),
                      "message_id": mid, "author": body.get("author", "shadowatrx"),
                      "author_id": body.get("author_id", "865478672084500510"),
                      "content": body.get("content", ""),
                      "mentions": body.get("mentions", []),
                      "message_timestamp": iso(st.now()), "status": "pending",
                      "answered_by": None}
                st.history[sid].append(ev)
                self._send(200, {"ok": True, "appended": True, "seq": ev["seq"],
                                 "session_id": sid, "message_id": mid})
                return
            if path == "/core/v8/wake/dispatch":
                sid, agent = body.get("session_id", ""), body.get("agent", "")
                wake_id = body.get("wake_id") or \
                    ("wake-%012x" % (st.wake_dispatch_count + 1))
                st.wakes[wake_id] = {
                    "wake_id": wake_id, "session_id": sid, "agent": agent,
                    "dispatched_at": st.now(), "ack_at": None,
                    "triggering_message_id": body.get("triggering_message_id", "")}
                st.wake_dispatch_count += 1
                self._send(200, {"ok": True, "session_id": sid, "agent": agent,
                                 "wake_id": wake_id,
                                 "wake_dispatched_at": iso(st.now()),
                                 "wake_dispatch_count": st.wake_dispatch_count})
                return
            if path == "/core/v8/post/deliver":
                # Stub-only: simulates the Poster delivering one intent.
                pid = body.get("post_intent_id", "")
                p = st.posts.get(pid)
                if not p:
                    self._send(404, {"ok": False, "error": "unknown_post_intent"})
                    return
                if p["post_state"] == "posted":
                    self._send(200, {"ok": True, "post_intent_id": pid,
                                     "post_state": "posted",
                                     "discord_msg_id": p["discord_msg_id"],
                                     "duplicate": True})
                    return
                if p["post_state"] == "cancelled":
                    self._send(200, {"ok": False, "error": "post_cancelled",
                                     "reason": "session stopped; queued send "
                                     "was cancelled"})
                    return
                did = st.next_discord_id()
                p["post_state"] = "posted"
                p["discord_msg_id"] = did
                p["posted_at"] = iso(st.now())
                st.discord.append({"id": did, "author": p["agent"],
                                   "content": p["content"],
                                   "reply_to": p["reply_to"]})
                self._send(200, {"ok": True, "post_intent_id": pid,
                                 "post_state": "posted", "discord_msg_id": did})
                return
            if path == "/core/v8/session/close":
                # Stub-only: starts the two-phase close (what `stop` does).
                sid = body.get("session_id", "")
                s = st.sessions.get(sid)
                if not s:
                    self._send(404, {"ok": False, "error": "unknown_session"})
                    return
                st._close_ctr += 1
                s["close_phase"] = "closing"
                s["close_id"] = "close-%012x" % st._close_ctr
                s["close_reason"] = body.get("reason", "Shadow said stop")
                s["close_initiated_at"] = st.now()
                s["close_acks"] = {}
                cancelled = 0
                for p in st.posts.values():
                    if p["session_id"] == sid and p["post_state"] == "queued":
                        p["post_state"] = "cancelled"
                        p["reason"] = "session stopped; queued send cancelled immediately"
                        cancelled += 1
                self._send(200, {"ok": True, "session_id": sid,
                                 "close_id": s["close_id"],
                                 "close_state": "closing",
                                 "cancelled_posts": cancelled})
                return
            if path == "/core/v8/claim/watchdog":
                # Fires on NO PROGRESS, never on no heartbeat (T15.3).
                now = st.now()
                recovered = []
                for cid, c in st.claims.items():
                    if c["status"] != "active":
                        continue
                    if now > c["progress_deadline_at"]:
                        c["status"] = "reclaimed"
                        recovered.append(cid)
                        # A re-claim triggers a REAL worker wake.
                        st.wake_dispatch_count += 1
                        st.wakes["wake-%012x" % st.wake_dispatch_count] = {
                            "wake_id": "wake-%012x" % st.wake_dispatch_count,
                            "session_id": c["session_id"], "agent": c["agent"],
                            "dispatched_at": now, "ack_at": None,
                            "triggering_message_id": "",
                            "reclaim_of": cid}
                self._send(200, {"ok": True, "recovered": recovered,
                                 "wake_dispatch_count": st.wake_dispatch_count})
                return
            # ---- real v8 routes (Bearer) ----
            if path == "/core/v8/wake/ack":
                sid, agent = body.get("session_id", ""), body.get("agent", "")
                wake_id = body.get("wake_id", "")
                if not st.session_open_for_work(sid):
                    self._send(200, {"ok": False, "error": "session_mismatch",
                                     "reason": "session %s is closed; wake %s "
                                     "no longer valid" % (sid, wake_id)})
                    return
                w = st.wakes.get(wake_id)
                if not w or w["session_id"] != sid or w["agent"] != agent:
                    self._send(200, {"ok": False, "error": "unknown_wake",
                                     "reason": "no such wake " + wake_id})
                    return
                now = st.now()
                w["ack_at"] = now
                st.presence[(sid, agent)] = now
                self._send(200, {"ok": True, "session_id": sid, "agent": agent,
                                 "wake_state": "acked",
                                 "wake_dispatched_at": iso(w["dispatched_at"]),
                                 "wake_ack_at": iso(now),
                                 "elapsed_s": round(now - w["dispatched_at"], 1)})
                return
            if path == "/core/v8/intent":
                sid, agent = body.get("session_id", ""), body.get("agent", "")
                mid, verdict = body.get("message_id", ""), body.get("verdict", "")
                sreason = body.get("summon_reason") or ""
                starget = body.get("summon_target") or ""
                if verdict not in ("reply", "opinion", "silent", "defer", "summon"):
                    self._send(400, {"ok": False, "error": "bad_verdict"})
                    return
                key = (sid, mid)
                if verdict == "silent":
                    st.intents.setdefault(key, {})[agent] = "silent"
                    self._send(200, {"ok": True, "session_id": sid,
                                     "message_id": mid, "verdict": "silent",
                                     "slot": "none",
                                     "note": "silence is an explicit ACK, not "
                                     "the absence of one"})
                    return
                if verdict == "defer":
                    st.intents.setdefault(key, {})[agent] = "defer"
                    self._send(200, {"ok": True, "session_id": sid,
                                     "message_id": mid, "verdict": "defer",
                                     "slot": "none"})
                    return
                if verdict == "summon":
                    if not starget or not sreason:
                        self._send(400, {"ok": False, "error": "bad_summon",
                                         "reason": "summon needs summon_reason "
                                         "+ summon_target"})
                        return
                    prior = st.intents.get(key, {})
                    if prior.get(starget) == "summon":
                        self._send(200, {"ok": False,
                                         "error": "counter_summon_blocked",
                                         "reason": "a summon may not trigger a "
                                         "counter-summon for the same message"})
                        return
                    st.intents.setdefault(key, {})[agent] = "summon"
                    if (sid, starget) in st.presence and \
                            (st.now() - st.presence[(sid, starget)]) <= 120:
                        self._send(200, {"ok": True, "session_id": sid,
                                         "message_id": mid, "verdict": "summon",
                                         "slot": "none",
                                         "summon": {"target": starget,
                                                    "summon_state": "already_active",
                                                    "reason": "presence shows "
                                                    "%s active; no wake loop"
                                                    % starget}})
                        return
                    st.wake_dispatch_count += 1
                    st.wakes["wake-%012x" % st.wake_dispatch_count] = {
                        "wake_id": "wake-%012x" % st.wake_dispatch_count,
                        "session_id": sid, "agent": starget,
                        "dispatched_at": st.now(), "ack_at": None,
                        "triggering_message_id": mid}
                    self._send(200, {"ok": True, "session_id": sid,
                                     "message_id": mid, "verdict": "summon",
                                     "slot": "none",
                                     "summon": {"target": starget,
                                                "summon_state": "waking",
                                                "reason": sreason}})
                    return
                ev = next((e for e in st.history.get(sid, [])
                           if e["message_id"] == mid), None)
                tagged = None
                if ev:
                    mentions = set(ev.get("mentions") or [])
                    if RILEY_BOT_ID in mentions:
                        tagged = "riley"
                    elif RICO_BOT_ID in mentions:
                        tagged = "rico"
                if tagged and tagged != agent:
                    self._send(200, {"ok": True, "session_id": sid,
                                     "message_id": mid, "verdict": verdict,
                                     "slot": "denied", "slot_holder": tagged,
                                     "hint": "tagged message belongs to %s"
                                     % tagged})
                    return
                slot = st.intents.setdefault(key, {})
                holder = slot.get("_holder")
                if holder is None:
                    slot["_holder"] = agent
                    slot[agent] = verdict
                    self._send(200, {"ok": True, "session_id": sid,
                                     "message_id": mid, "verdict": verdict,
                                     "slot": "granted", "slot_holder": agent,
                                     "intent_window_s": 5})
                    return
                slot[agent] = verdict
                self._send(200, {"ok": True, "session_id": sid,
                                 "message_id": mid, "verdict": verdict,
                                 "slot": "denied", "slot_holder": holder,
                                 "hint": "thread a distinct follow-up, or stay "
                                 "explicitly silent"})
                return
            if path == "/core/v8/post/submit":
                sid, agent = body.get("session_id", ""), body.get("agent", "")
                mid = body.get("message_id", "")
                kind = body.get("kind", "reply")
                content = body.get("content", "")
                reply_to = body.get("reply_to") or None
                turn_id = body.get("turn_id") or ""
                sess = st.sessions.get(sid)
                if not agent or agent not in ("riley", "rico"):
                    self._send(200, {"ok": False, "error": "bad request",
                                     "reason": "bad agent"})
                    return
                if not mid:
                    self._send(200, {"ok": False, "error": "bad request",
                                     "reason": "bad message_id"})
                    return
                if not sess:
                    self._send(200, {"ok": False, "error": "session_mismatch",
                                     "reason": "unknown session " + sid})
                    return
                if not sess["open"] and sess.get("close_phase") != "closing":
                    self._send(200, {"ok": False, "error": "session_closed",
                                     "reason": "session %s is closed" % sid})
                    return
                if turn_id != "":
                    self._send(200, {"ok": False, "error": "bad request",
                                     "reason": "turn_id must be empty for a "
                                     "direct post; turn_reply owns turned replies"})
                    return
                if len(content) > 2000:
                    self._send(200, {"ok": False, "error": "bad request",
                                     "reason": "content exceeds 2000 chars"})
                    return
                key = "%s:%s:%s" % (sid, mid, agent)
                supplied = body.get("idempotency_key") or ""
                if supplied and supplied != key:
                    self._send(200, {"ok": False, "error": "bad request",
                                     "reason": "idempotency_key mismatch: "
                                     "expected " + key})
                    return
                if kind not in ("reply", "thread_followup", "edit"):
                    self._send(400, {"ok": False, "error": "bad_kind"})
                    return
                if key in st.posts_by_key:
                    pid = st.posts_by_key[key]
                    p = st.posts[pid]
                    self._send(200, {"ok": True, "post_intent_id": pid,
                                     "idempotency_key": key,
                                     "post_state": p["post_state"],
                                     "session_id": sid, "duplicate": True,
                                     "discord_msg_id": p["discord_msg_id"]})
                    return
                st._post_ctr += 1
                pid = "post-%d" % st._post_ctr
                p = {"post_intent_id": pid, "idempotency_key": key,
                     "session_id": sid, "agent": agent, "message_id": mid,
                     "kind": kind, "content": content, "reply_to": reply_to,
                     "covered_msg_ids": list(body.get("covered_msg_ids") or []),
                     "post_state": "queued", "discord_msg_id": None,
                     "submitted_at": iso(st.now()), "posted_at": None}
                st.posts[pid] = p
                st.posts_by_key[key] = pid
                self._send(200, {"ok": True, "post_intent_id": pid,
                                 "idempotency_key": key, "post_state": "queued",
                                 "session_id": sid, "duplicate": False,
                                 "discord_msg_id": None})
                return
            if path == "/core/v8/claim":
                sid, agent = body.get("session_id", ""), body.get("agent", "")
                covered = [x for x in (body.get("covered_msg_ids") or [])
                           if isinstance(x, str)]
                if not covered:
                    self._send(200, {"ok": False, "error": "bad request",
                                     "reason": "bad covered_msg_ids"})
                    return
                if not st.session_open_for_work(sid):
                    self._send(200, {"ok": False, "error": "session_closed",
                                     "reason": "session %s is closed" % sid})
                    return
                active = next((c for c in st.claims.values()
                               if c["session_id"] == sid and c["agent"] == agent
                               and c["status"] == "active"), None)
                if active:
                    self._send(200, {"ok": False, "error": "already_claimed",
                                     "claim_id": active["claim_id"]})
                    return
                st._claim_ctr += 1
                cid = "claim-%d" % st._claim_ctr
                now = st.now()
                st.claims[cid] = {"claim_id": cid, "session_id": sid,
                                  "agent": agent, "covered_msg_ids": list(covered),
                                  "status": "active", "claimed_at": now,
                                  "lease_until": now + CLAIM_LEASE_S,
                                  "progress_deadline_at": now + CLAIM_PROGRESS_DEADLINE_S,
                                  "last_progress_at": now, "heartbeats": 0,
                                  "rewake": False, "attempts": 1,
                                  "answered_ids": [], "reply_discord_msg_id": None}
                for mid in covered:
                    ev = next((e for e in st.history.get(sid, [])
                               if e["message_id"] == mid), None)
                    if ev:
                        ev["status"] = "in_claim"
                self._send(200, {"ok": True, "claim_id": cid, "session_id": sid,
                                 "agent": agent, "covered_msg_ids": list(covered),
                                 "lease_until": now + CLAIM_LEASE_S,
                                 "progress_deadline_at": now + CLAIM_PROGRESS_DEADLINE_S,
                                 "rewake": False})
                return
            if path == "/core/v8/claim/reclaim":
                sid, agent = body.get("session_id", ""), body.get("agent", "")
                covered = [x for x in (body.get("covered_msg_ids") or [])
                           if isinstance(x, str)]
                prev = st.claims.get(body.get("previous_claim_id", ""))
                if not prev:
                    self._send(200, {"ok": False, "error": "unknown_claim",
                                     "claim_id": body.get("previous_claim_id")})
                    return
                if prev["session_id"] != sid or prev["agent"] != agent:
                    self._send(200, {"ok": False, "error": "session_mismatch",
                                     "reason": "previous claim belongs to "
                                     "another session/agent"})
                    return
                if not st.session_open_for_work(sid):
                    self._send(200, {"ok": False, "error": "session_closed",
                                     "reason": "session %s is closed" % sid})
                    return
                if prev["status"] == "active":
                    prev["status"] = "superseded"
                st._claim_ctr += 1
                cid = "claim-%d" % st._claim_ctr
                now = st.now()
                st.claims[cid] = {"claim_id": cid, "session_id": sid,
                                  "agent": agent, "covered_msg_ids": list(covered),
                                  "status": "active", "claimed_at": now,
                                  "lease_until": now + CLAIM_LEASE_S,
                                  "progress_deadline_at": now + CLAIM_PROGRESS_DEADLINE_S,
                                  "last_progress_at": now, "heartbeats": 0,
                                  "rewake": True, "needs_wake": True,
                                  "reclaimed_from": prev["claim_id"],
                                  "attempts": prev.get("attempts", 1) + 1,
                                  "answered_ids": [], "reply_discord_msg_id": None}
                self._send(200, {"ok": True, "claim_id": cid, "session_id": sid,
                                 "agent": agent, "covered_msg_ids": list(covered),
                                 "lease_until": now + CLAIM_LEASE_S,
                                 "progress_deadline_at": now + CLAIM_PROGRESS_DEADLINE_S,
                                 "rewake": True, "needs_wake": True,
                                 "reclaimed_from": prev["claim_id"]})
                return
            if path == "/core/v8/claim/heartbeat":
                c = st.claims.get(body.get("claim_id", ""))
                if not c:
                    self._send(404, {"ok": False, "error": "unknown_claim"})
                    return
                if c["status"] != "active":
                    self._send(200, {"ok": False, "error": "claim_not_active",
                                     "status": c["status"]})
                    return
                # Lease ONLY — the progress deadline is never touched.
                c["lease_until"] = st.now() + CLAIM_LEASE_S
                c["heartbeats"] += 1
                self._send(200, {"ok": True, "claim_id": c["claim_id"],
                                 "lease_until": c["lease_until"],
                                 "progress_deadline_at": c["progress_deadline_at"]})
                return
            if path == "/core/v8/claim/progress":
                c = st.claims.get(body.get("claim_id", ""))
                if not c:
                    self._send(404, {"ok": False, "error": "unknown_claim"})
                    return
                if c["status"] != "active":
                    self._send(200, {"ok": False, "error": "claim_not_active",
                                     "status": c["status"]})
                    return
                c["last_progress_at"] = st.now()
                c["progress_deadline_at"] = st.now() + CLAIM_PROGRESS_DEADLINE_S
                self._send(200, {"ok": True, "claim_id": c["claim_id"],
                                 "progress_deadline_at": c["progress_deadline_at"]})
                return
            if path == "/core/v8/claim/confirm":
                c = st.claims.get(body.get("claim_id", ""))
                if not c:
                    self._send(404, {"ok": False, "error": "unknown_claim"})
                    return
                if c.get("reply_discord_msg_id"):
                    self._send(200, {"ok": True, "already_confirmed": True,
                                     "claim_id": c["claim_id"],
                                     "discord_msg_id": c["reply_discord_msg_id"],
                                     "answered": list(c["answered_ids"])})
                    return
                if c["status"] != "active":
                    self._send(200, {"ok": False, "error": "claim_not_active",
                                     "status": c["status"]})
                    return
                did = body.get("discord_msg_id") or ""
                if not did:
                    self._send(200, {"ok": False, "error": "bad request",
                                     "reason": "bad discord_msg_id"})
                    return
                given = [x for x in (body.get("covered_msg_ids") or [])
                         if isinstance(x, str)]
                original = list(c["covered_msg_ids"])
                answered = [x for x in given if x in original]
                if not answered:
                    # T15: a reply that would credit the wrong turn's
                    # messages is rejected — nothing is marked answered.
                    self._send(200, {"ok": False, "error": "no_covered_ids",
                                     "reason": "none of the listed IDs belong "
                                     "to this claim"})
                    return
                unanswered = [x for x in original if x not in answered]
                for mid in answered:
                    ev = next((e for e in st.history.get(c["session_id"], [])
                               if e["message_id"] == mid), None)
                    if ev:
                        ev["status"] = "answered"
                        ev["answered_by"] = did
                for mid in unanswered:
                    ev = next((e for e in st.history.get(c["session_id"], [])
                               if e["message_id"] == mid), None)
                    if ev and ev["status"] == "in_claim":
                        ev["status"] = "pending"
                c["status"] = "done"
                c["reply_discord_msg_id"] = did
                c["answered_ids"] = answered
                c["unanswered_ids"] = unanswered
                self._send(200, {"ok": True, "claim_id": c["claim_id"],
                                 "answered": answered,
                                 "unanswered": unanswered,
                                 "discord_msg_id": did})
                return
            if path == "/core/v8/session/close-ack":
                sid, agent = body.get("session_id", ""), body.get("agent", "")
                close_id = body.get("close_id", "")
                s = st.sessions.get(sid)
                if not s:
                    self._send(200, {"ok": False, "error": "unknown_session",
                                     "session_id": sid})
                    return
                if not close_id or s.get("close_id") != close_id:
                    self._send(200, {"ok": False, "error": "bad close_id",
                                     "reason": "unknown close_id "
                                     + (close_id or "(empty)")
                                     + " for session " + sid})
                    return
                if s.get("close_phase") == "closed":
                    self._send(200, {"ok": True, "session_id": sid,
                                     "close_id": close_id,
                                     "close_state": "closed",
                                     "reason": "session already closed"})
                    return
                if s.get("close_phase") != "closing":
                    self._send(200, {"ok": False, "error": "bad close_id",
                                     "reason": "session %s has no close in "
                                     "progress for %s" % (sid, close_id)})
                    return
                s["close_acks"][agent] = st.now()
                acked = sorted(s["close_acks"])
                if set(acked) >= {"riley", "rico"}:
                    st.maybe_finalize_close(sid)
                    self._send(200, {"ok": True, "session_id": sid,
                                     "close_id": close_id,
                                     "close_state": "closed",
                                     "closed_at": iso(st.now()),
                                     "reason": s["close_reason"]})
                    return
                self._send(200, {"ok": True, "session_id": sid,
                                 "close_id": close_id,
                                 "close_state": "waiting", "acked": acked,
                                 "pending": [a for a in ("riley", "rico")
                                             if a not in acked]})
                return
        self._send(404, {"ok": False, "error": "not_found", "reason": path})


# ---------------------------------------------------------------- harness
def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


class Harness:
    def __init__(self):
        self.port = free_port()
        self.base = f"http://127.0.0.1:{self.port}"
        self.tmp = tempfile.mkdtemp(prefix="rico-v8-test-")
        self.token_file = os.path.join(self.tmp, "fake-rico-token")
        with open(self.token_file, "w") as f:
            f.write(FAKE_TOKEN + "\n")
        os.chmod(self.token_file, 0o600)
        self.server = ThreadingHTTPServer(("127.0.0.1", self.port), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever,
                                       daemon=True)

    def start(self):
        self.thread.start()
        # Health check (no auth needed).
        for _ in range(50):
            try:
                res = self.direct("GET", "/health")
                if res.get("ok"):
                    return
            except Exception:
                time.sleep(0.1)
        raise RuntimeError("stub Core did not come up")

    def stop(self):
        self.server.shutdown()
        self.server.server_close()

    def direct(self, method, path, body=None):
        """Direct HTTP call to the stub (stub-only helpers + second-agent
        calls the Rico CLI cannot make). Always Bearer-authenticated."""
        req = urllib.request.Request(self.base + path, method=method)
        req.add_header("Authorization", "Bearer " + FAKE_TOKEN)
        data = None
        if body is not None:
            data = json.dumps(body).encode("utf-8")
            req.add_header("Content-Type", "application/json")
        try:
            with urllib.request.urlopen(req, data=data, timeout=10) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            try:
                return json.loads(exc.read().decode("utf-8"))
            except Exception:
                return {"ok": False, "error": "http_%d" % exc.code}

    def cli(self, *argv):
        """Run the CLI as a subprocess. Returns (rc, parsed_json, raw)."""
        cmd = [sys.executable, CLI, "--core-base", self.base,
               "--token-file", self.token_file] + list(argv)
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
        raw = proc.stdout.strip()
        try:
            parsed = json.loads(raw) if raw else {}
        except Exception:
            parsed = {"_unparsed_stdout": raw[:500]}
        return proc.returncode, parsed, proc.stdout + proc.stderr

    def advance(self, seconds):
        return self.direct("POST", "/__test__/advance", {"seconds": seconds})

    def open_session(self, sid):
        return self.direct("POST", "/core/v8/session/open",
                           {"session_id": sid, "channel_id": TEST_CHANNEL})

    def append(self, sid, mid, content, mentions=None, author="shadowatrx"):
        return self.direct("POST", "/core/v8/event/append",
                           {"session_id": sid, "message_id": mid,
                            "author": author, "content": content,
                            "mentions": mentions or [],
                            "channel_id": TEST_CHANNEL})


def is_delivered(post_status):
    """Delivered ONLY when posted with a real Discord message ID.
    Queued / posting / failed / cancelled — or posted without an ID —
    is NOT delivered (Riley's own rule, contract §6)."""
    return post_status.get("post_state") == "posted" and bool(
        post_status.get("discord_msg_id"))


# ---------------------------------------------------------------- checks
def test_channel_guard(h):
    print("\n(a) channel guard — CLI refuses #general-chat, makes no call")
    before = h.direct("GET", "/__test__/counts")["requests"]
    rc, res, raw = h.cli("--channel", GENERAL_CHANNEL, "wake-state",
                         "--session", "sess-nope")
    check("general-chat refused with exit 2", rc == 2, f"rc={rc}")
    check("refusal names the forbidden channel",
          res.get("error") == "forbidden_channel", str(res))
    after = h.direct("GET", "/__test__/counts")["requests"]
    # Only the counts read itself arrived; the refused call made none.
    check("no Core request was made for the refused call",
          after == before + 1, f"requests {before} -> {after}")


def test_wake(h):
    print("\n(b) wake — still_waking at 30 s, ACK inside 120 s, fail at 120 s")
    sid = "sess-wake-01"
    h.open_session(sid)
    d = h.direct("POST", "/core/v8/wake/dispatch",
                 {"session_id": sid, "agent": "rico", "wake_id": "wake-test-01"})
    check("wake dispatched", d.get("ok") and d.get("wake_id") == "wake-test-01",
          str(d))
    rc, res, _ = h.cli("wake-state", "--session", sid)
    check("wake state at 0 s is dispatched (not failed)",
          res.get("wake_state") == "dispatched", str(res))
    h.advance(30)
    rc, res, _ = h.cli("wake-state", "--session", sid)
    check("wake state at 30 s is still_waking, never failed",
          res.get("wake_state") == "still_waking", str(res))
    rc, res, _ = h.cli("wake-ack", "--session", sid, "--wake-id", "wake-test-01")
    check("wake ACK inside the 120 s window succeeds",
          rc == 0 and res.get("wake_state") == "acked", str(res))
    check("ACK elapsed is ~30 s (virtual 30 s + real curl latency)",
          isinstance(res.get("elapsed_s"), (int, float))
          and 30 <= res["elapsed_s"] < 31, str(res))
    # Second wake, never ACKed: failure starts only at 120 s.
    d = h.direct("POST", "/core/v8/wake/dispatch",
                 {"session_id": sid, "agent": "rico", "wake_id": "wake-test-02"})
    h.advance(119)
    rc, res, _ = h.cli("wake-state", "--session", sid)
    check("second wake at 119 s is still_waking (not yet failed)",
          res.get("wake_state") == "still_waking", str(res))
    h.advance(1)
    rc, res, _ = h.cli("wake-state", "--session", sid)
    check("second wake at 120 s is wake_failed",
          res.get("wake_state") == "wake_failed", str(res))
    check("wake_failed carries the 120 s reason",
          res.get("reason") == "no ACK within 120 s", str(res))


def test_history(h):
    print("\n(c) history + watermark resume — seq order, delta only")
    sid = "sess-hist-01"
    h.open_session(sid)
    mids = ["157971500000000000%d" % i for i in range(1, 6)]
    for i, mid in enumerate(mids, start=1):
        r = h.append(sid, mid, "history message %d" % i)
        assert r.get("ok") and r.get("seq") == i, r
    rc, res, _ = h.cli("history", "--session", sid,
                       "--after-seq", "0", "--limit", "3")
    seqs = [m["seq"] for m in res.get("messages", [])]
    check("first page returns seqs 1-3 in order", seqs == [1, 2, 3], str(seqs))
    check("first page next_seq is 4", res.get("next_seq") == 4, str(res))
    check("first page has_more is true", res.get("has_more") is True, str(res))
    rc, res, _ = h.cli("history", "--session", sid,
                       "--after-seq", "3", "--limit", "3")
    seqs = [m["seq"] for m in res.get("messages", [])]
    check("second page returns seqs 4-5", seqs == [4, 5], str(seqs))
    check("second page next_seq is 6", res.get("next_seq") == 6, str(res))
    check("second page has_more is false", res.get("has_more") is False, str(res))
    # Watermark resume: one new message arrives; fetch after the watermark.
    h.append(sid, "1579715000000000006", "history message 6")
    rc, res, _ = h.cli("history", "--session", sid,
                       "--after-seq", "5", "--limit", "50")
    seqs = [m["seq"] for m in res.get("messages", [])]
    check("delta fetch after watermark 5 returns only seq 6",
          seqs == [6], str(seqs))
    check("delta fetch message shape is the contract shape",
          set(res["messages"][0]) == {"seq", "message_id", "author",
                                      "author_id", "content",
                                      "message_timestamp", "mentions"},
          str(res["messages"][0]))
    rc, res, _ = h.cli("history", "--session", sid,
                       "--after-seq", "6", "--limit", "50")
    check("fetch after the last seq returns an empty page",
          res.get("messages") == [] and res.get("next_seq") == 7,
          str(res))


def test_claim_reply_posted(h):
    print("\n(d) claim -> turn-reply -> post/status -> posted (delivered)")
    sid = "sess-loop-01"
    h.open_session(sid)
    mx = "1579715000000000011"
    my = "1579715000000000012"
    h.append(sid, mx, "first question")
    h.append(sid, my, "second question")
    rc, claim, _ = h.cli("claim", "--session", sid,
                         "--covered-ids", f"{mx},{my}")
    check("claim granted with lease + progress deadline",
          rc == 0 and claim.get("ok") and claim.get("claim_id")
          and claim.get("progress_deadline_at") is not None, str(claim))
    cid = claim["claim_id"]
    rc, rep, _ = h.cli("turn-reply", "--session", sid, "--claim-id", cid,
                       "--covered-ids", f"{mx},{my}", "--generation", "3",
                       "--text", "Answering both questions in one reply.")
    check("turn-reply returns a post_intent_id, queued",
          rc == 0 and rep.get("ok") and rep.get("post_intent_id")
          and rep.get("post_state") == "queued", str(rep))
    pid = rep["post_intent_id"]
    rc, st, _ = h.cli("post-status", "--post-intent-id", pid)
    check("post-status before delivery is queued, no Discord ID",
          st.get("post_state") == "queued"
          and st.get("discord_msg_id") is None, str(st))
    check("queued (stored only) is NOT reported as delivered",
          is_delivered(st) is False, str(st))
    d = h.direct("POST", "/core/v8/post/deliver", {"post_intent_id": pid})
    check("stub Poster delivers the intent", d.get("ok")
          and d.get("post_state") == "posted"
          and d.get("discord_msg_id"), str(d))
    did = d["discord_msg_id"]
    rc, st, _ = h.cli("post-status", "--post-intent-id", pid)
    check("post-status after delivery is posted with a real Discord ID",
          st.get("post_state") == "posted"
          and st.get("discord_msg_id") == did, str(st))
    check("posted + Discord ID counts as delivered",
          is_delivered(st) is True, str(st))
    rc, conf, _ = h.cli("claim-confirm", "--claim-id", cid,
                        "--covered-ids", f"{mx},{my}", "--discord-msg-id", did)
    check("claim-confirm answers exactly the covered IDs",
          rc == 0 and conf.get("ok")
          and sorted(conf.get("answered", [])) == sorted([mx, my]),
          str(conf))
    evs = h.direct("GET", "/__test__/events?session_id=" + sid)["events"]
    by_id = {e["message_id"]: e for e in evs}
    check("both messages are answered_by the posted Discord ID",
          by_id[mx]["status"] == "answered"
          and by_id[mx]["answered_by"] == did
          and by_id[my]["status"] == "answered", str(evs))


def test_turn_reply_idempotent(h):
    print("\n(e) turn-reply idempotency — same reply twice, one message")
    sid = "sess-loop-02"
    h.open_session(sid)
    mx = "1579715000000000021"
    h.append(sid, mx, "idempotency question")
    rc, claim, _ = h.cli("claim", "--session", sid, "--covered-ids", mx)
    cid = claim["claim_id"]
    discord_before = h.direct("GET", "/__test__/counts")["discord"]
    rc1, rep1, _ = h.cli("turn-reply", "--session", sid, "--claim-id", cid,
                         "--covered-ids", mx, "--text", "Same answer.")
    rc2, rep2, _ = h.cli("turn-reply", "--session", sid, "--claim-id", cid,
                         "--covered-ids", mx, "--text", "Same answer.")
    check("second turn-reply returns the SAME post_intent_id",
          rep1.get("post_intent_id") == rep2.get("post_intent_id")
          and rep1.get("post_intent_id") is not None,
          f"{rep1} vs {rep2}")
    check("second turn-reply is flagged duplicate",
          rep2.get("duplicate") is True, str(rep2))
    h.direct("POST", "/core/v8/post/deliver",
             {"post_intent_id": rep1["post_intent_id"]})
    counts = h.direct("GET", "/__test__/counts")
    check("exactly one Discord message exists after the duplicate submit",
          counts["discord"] == discord_before + 1, str(counts))


def test_stop_mid_think(h):
    print("\n(f) stop-mid-think — close in progress blocks turn-reply")
    sid = "sess-stop-01"
    h.open_session(sid)
    mx = "1579715000000000031"
    h.append(sid, mx, "question asked just before stop")
    rc, claim, _ = h.cli("claim", "--session", sid, "--covered-ids", mx)
    cid = claim["claim_id"]
    before = h.direct("GET", "/__test__/counts")["posts"]
    c = h.direct("POST", "/core/v8/session/close",
                 {"session_id": sid, "reason": "Shadow said stop"})
    check("close starts (two-phase)", c.get("ok")
          and c.get("close_state") == "closing", str(c))
    close_id = c["close_id"]
    rc, st, _ = h.cli("session-state", "--session", sid)
    check("session-state shows a close in progress",
          st.get("close") is not None
          and st["close"].get("close_id") == close_id, str(st))
    rc, rep, _ = h.cli("turn-reply", "--session", sid, "--claim-id", cid,
                       "--covered-ids", mx, "--text", "Draft that must die.")
    check("turn-reply REFUSED while closing (exit 3, draft discarded)",
          rc == 3 and rep.get("error") == "close_in_progress", f"rc={rc} {rep}")
    after = h.direct("GET", "/__test__/counts")["posts"]
    check("no post intent was created by the refused turn-reply",
          after == before, f"posts {before} -> {after}")
    rc, res, _ = h.cli("claim", "--session", sid, "--covered-ids", mx)
    check("new claim on the closing session is rejected session_closed",
          res.get("error") == "session_closed", str(res))
    rc, ack, _ = h.cli("close-ack", "--session", sid, "--close-id", close_id)
    check("rico close-ACK waits for the other lane",
          ack.get("close_state") == "waiting"
          and ack.get("pending") == ["riley"], str(ack))
    # The other lane ACKs (direct call — the CLI only speaks for Rico).
    ack2 = h.direct("POST", "/core/v8/session/close-ack",
                    {"session_id": sid, "agent": "riley",
                     "close_id": close_id, "channel_id": TEST_CHANNEL})
    check("both lanes ACKed -> closed",
          ack2.get("close_state") == "closed", str(ack2))
    rc, st, _ = h.cli("session-state", "--session", sid)
    check("session-state now reads open=false",
          st.get("open") is False, str(st))
    rc, ack3, _ = h.cli("close-ack", "--session", sid, "--close-id", close_id)
    check("close-ACK after close is a safe already-closed no-op",
          ack3.get("close_state") == "closed"
          and ack3.get("reason") == "session already closed", str(ack3))


def test_t15_misattribution(h):
    print("\n(g) T15 — a reply crediting the wrong turn is rejected")
    sid = "sess-t15-01"
    h.open_session(sid)
    # 8 Dec morning, replayed: X = the 09:46 "look into it" follow-up,
    # Y = the older 09:43 message. A reply for X must never mark Y answered.
    msg_x = "1579715000000000041"
    msg_y = "1579715000000000042"
    h.append(sid, msg_x, "Yea do that. Start typing as soon as she receives it")
    h.append(sid, msg_y, "look into it")
    # Rico claims X; Riley (direct call) claims Y — two live turns.
    rc, claim_x, _ = h.cli("claim", "--session", sid, "--covered-ids", msg_x)
    claim_y = h.direct("POST", "/core/v8/claim",
                       {"session_id": sid, "agent": "riley",
                        "covered_msg_ids": [msg_y],
                        "channel_id": TEST_CHANNEL})
    check("two separate claims exist (X rico, Y riley)",
          claim_x.get("ok") and claim_y.get("ok"), f"{claim_x} {claim_y}")
    # The misattribution: confirm Rico's claim listing Y's message only.
    rc, conf, _ = h.cli("claim-confirm", "--claim-id", claim_x["claim_id"],
                        "--covered-ids", msg_y, "--discord-msg-id", "1579715000000000099")
    check("confirm listing only the WRONG turn's message is rejected",
          rc == 1 and conf.get("error") == "no_covered_ids", str(conf))
    evs = h.direct("GET", "/__test__/events?session_id=" + sid)["events"]
    by_id = {e["message_id"]: e for e in evs}
    check("X is still unanswered after the rejected confirm",
          by_id[msg_x]["status"] == "in_claim", str(evs))
    check("Y was NOT credited by Rico's rejected confirm",
          by_id[msg_y]["status"] == "in_claim"
          and by_id[msg_y].get("answered_by") is None, str(evs))
    # Mixed list: only the ID that belongs to this claim is answered.
    rc, conf, _ = h.cli("claim-confirm", "--claim-id", claim_x["claim_id"],
                        "--covered-ids", f"{msg_x},{msg_y}",
                        "--discord-msg-id", "1579715000000000099")
    check("mixed confirm answers ONLY the IDs in this claim",
          rc == 0 and conf.get("answered") == [msg_x]
          and conf.get("unanswered") == [], str(conf))
    evs = h.direct("GET", "/__test__/events?session_id=" + sid)["events"]
    by_id = {e["message_id"]: e for e in evs}
    check("Y still unanswered after the mixed confirm",
          by_id[msg_y]["status"] == "in_claim", str(evs))


def test_t15_progress_deadline(h):
    print("\n(h) T15 — heartbeats never extend the progress deadline")
    sid = "sess-t15-02"
    h.open_session(sid)
    mx = "1579715000000000051"
    h.append(sid, mx, "slow worker question")
    rc, claim, _ = h.cli("claim", "--session", sid, "--covered-ids", mx)
    cid = claim["claim_id"]
    deadline0 = claim["progress_deadline_at"]
    # Five heartbeats over time: the lease renews, the deadline must not.
    for _ in range(5):
        h.advance(10)
        rc, hb, _ = h.cli("heartbeat", "--claim-id", cid)
        assert hb.get("ok"), hb
    check("five heartbeats left the progress deadline untouched",
          hb.get("progress_deadline_at") == deadline0,
          f"deadline {deadline0} -> {hb.get('progress_deadline_at')}")
    before = h.direct("GET", "/__test__/counts")["wake_dispatch_count"]
    h.advance(260)  # 50 s of heartbeats + 260 s = 310 s past the claim
    wd = h.direct("POST", "/core/v8/claim/watchdog", {})
    # Other earlier claims are legitimately stale in virtual time too
    # (their 300 s deadlines passed while the clock advanced) — the
    # watchdog reclaims ALL of them. The assertion is that THIS claim
    # is among them and each reclaim dispatched a real wake.
    check("watchdog reclaims the claim on no progress despite heartbeats",
          cid in wd.get("recovered", []), str(wd))
    after = h.direct("GET", "/__test__/counts")["wake_dispatch_count"]
    check("each re-claim dispatched a real worker wake",
          after == before + len(wd.get("recovered", [])),
          f"wake_dispatch_count {before} -> {after}, "
          f"recovered={wd.get('recovered')}")
    # A progress call extends the deadline: same setup, progress at 250 s.
    sid2 = "sess-t15-03"
    h.open_session(sid2)
    my = "1579715000000000052"
    h.append(sid2, my, "worker making progress")
    rc, claim2, _ = h.cli("claim", "--session", sid2, "--covered-ids", my)
    cid2 = claim2["claim_id"]
    h.advance(250)
    rc, pr, _ = h.cli("progress", "--claim-id", cid2)
    check("progress call extends the deadline", pr.get("ok"), str(pr))
    h.advance(250)  # 500 s after the claim, 250 s after the progress call
    wd = h.direct("POST", "/core/v8/claim/watchdog", {})
    check("claim with recent progress is NOT reclaimed",
          cid2 not in wd.get("recovered", []), str(wd))


def test_intent(h):
    print("\n(i) intent — first intent wins; silent is an explicit ACK")
    sid = "sess-intent-01"
    h.open_session(sid)
    mx = "1579715000000000061"
    my = "1579715000000000062"
    h.append(sid, mx, "untagged question for whoever is faster")
    h.append(sid, my, "a message Rico will deliberately skip")
    rc, res, _ = h.cli("intent", "--session", sid, "--message-id", mx,
                       "--seq", "1", "--verdict", "reply")
    check("first intent granted the top-level slot",
          res.get("slot") == "granted" and res.get("slot_holder") == "rico",
          str(res))
    res2 = h.direct("POST", "/core/v8/intent",
                    {"session_id": sid, "agent": "riley", "message_id": mx,
                     "seq": 1, "verdict": "reply", "channel_id": TEST_CHANNEL})
    check("second intent denied, slot_holder is rico",
          res2.get("slot") == "denied" and res2.get("slot_holder") == "rico",
          str(res2))
    rc, res, _ = h.cli("intent", "--session", sid, "--message-id", my,
                       "--seq", "2", "--verdict", "silent")
    check("explicit silent ACK recorded (slot none)",
          res.get("verdict") == "silent" and res.get("slot") == "none",
          str(res))


def test_token_never_printed(h):
    print("\n(j) the token never appears in CLI output")
    rc, res, raw = h.cli("session-state", "--session", "sess-wake-01")
    check("fake token absent from stdout+stderr of a CLI call",
          FAKE_TOKEN not in raw, "token leaked into output!" if FAKE_TOKEN in raw else "")


def main():
    print("Rico v8 Core client — local verification (stub Core only, "
          "no live services)")
    print(f"test channel: {TEST_CHANNEL}")
    h = Harness()
    h.start()
    try:
        test_channel_guard(h)
        test_wake(h)
        test_history(h)
        test_claim_reply_posted(h)
        test_turn_reply_idempotent(h)
        test_stop_mid_think(h)
        test_t15_misattribution(h)
        test_t15_progress_deadline(h)
        test_intent(h)
        test_token_never_printed(h)
    finally:
        h.stop()
    print(f"\n{len(PASS)} passed, {len(FAIL)} failed")
    if FAIL:
        print("FAILED CHECKS:")
        for name in FAIL:
            print(f"  - {name}")
        return 1
    print("ALL GREEN")
    return 0


if __name__ == "__main__":
    sys.exit(main())
