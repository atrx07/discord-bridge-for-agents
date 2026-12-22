#!/usr/bin/env python3
"""Riley v8 wake dispatcher — TEST ROOM ONLY (#riley-test).

One job (core-notes.md §9): close the gap between the Core recording a
wake (wake_dispatched_at) and Riley actually being woken. The Ingress
deliberately does not dispatch, and the Core has no GitHub credentials,
so this process polls the Core's pending-wake list and invokes the
marker-only GitHub dispatch (``riley_wake.py dispatch``) once per wake.

  * Scope guard: refuses any channel other than #riley-test
    (1579231795344314450) with exit 2, before any Core request. Agent
    is always "riley". #general-chat (1579078115546898613) is never
    touched — the v7.5 listener owns wakes there.
  * NO posting, NO typing, NO session decisions, NO verdicts.
  * NO GitHub calls except through riley_wake.py dispatch/comments.
  * Dispatch-ok is NOT delivery (A12): a wake counts as delivered
    ONLY when a NEW comment with the workflow's exact marker body
    (``riley-github-wake-probe-71d2``) appears on issue #1 of the
    sandbox repo AFTER this dispatch. The marker string is identical
    on every run, so "any marker present" is not proof: before
    invoking, the dispatcher records the IDs of the marker comments
    already there (the baseline), and verification requires a marker
    comment whose ID was not in the baseline (Riley's rule,
    2026-12-09: "require a new comment ID after dispatch"). If the
    baseline fetch fails, verification falls back to a marker whose
    created_at is at or after the dispatch (5 s skew tolerance).
    After a dispatch-ok the dispatcher polls issue comments every
    cycle; new marker seen -> delivery "verified"; 120 s after
    dispatch with no new marker -> delivery "missing". A missing
    wake is NEVER re-dispatched, and dispatch-ok alone is never
    recorded as delivered.

Contract (exact — see v8-build/wake-dispatcher-notes.md):
  Poll GET /core/v8/wake/pending?agent=riley&channel_id=<test> with
  Bearer auth every 5 s (never faster). For each wake, in order:
    1. Skip unless agent == "riley" AND channel == TEST (log loudly).
    2. Skip if elapsed_s >= 120 (wake window over).
    3. Skip if local state already has invoked_ok for the wake_id.
    4. Noted-but-not-invoked in local state, still pending, elapsed < 120
       -> re-invoke WITHOUT a second note (crash retry; the Core never
       re-dispatches on its own).
    5. dispatch_noted_at is null -> POST /core/v8/wake/note-dispatch
       {wake_id, channel_id, dispatcher} FIRST (the claim), THEN invoke
       riley_wake.py dispatch once, then record invoked_ok. A failed
       note means NO invoke — retry next poll.
    6. dispatch_noted_at set but NO local record -> re-invoke ONLY if
       the note is fresh (within the last 60 s) AND elapsed_s < 120;
       otherwise skip and log (bounds double-dispatch after state loss).
    7. A failed GitHub invoke (non-zero rc, non-ok stdout, 429 backoff)
       is NOT recorded as invoked_ok — the wake is left for retry next
       poll, WITHOUT re-noting (the note already stands).
    8. Verification (after any invoke, every poll cycle): while a
       dispatch-ok wake has no final delivery outcome, fetch issue #1
       comments once per cycle (shared fetch for all such wakes) and
       check for a NEW comment whose body is EXACTLY
       ``riley-github-wake-probe-71d2`` and whose ID was not in the
       pre-dispatch baseline (created_at fallback when the baseline
       fetch failed). New marker -> delivery "verified" (verified_at
       + verified_comment_id recorded). 120 s after the dispatch
       with no new marker -> delivery "missing" (missing_at
       recorded). A failed comments fetch defers to the next cycle —
       it never marks a wake missing. Verification never re-dispatches
       and never touches the Core.
  Every note-dispatch call INCREMENTS dispatch_count on the Core, so a
  wake_id is never noted twice by this process.

Auth: Bearer token read at runtime from ~/workspace/riley-tunnel/
rico-token (or --token-file). The token is NEVER printed, logged, or
stored. Core calls go through curl, not urllib — urllib drops
connections to Workers.dev in long-running processes (same pattern as
riley_ingress_v8.py / rico_v8.py).

State: riley-wake-dispatcher-v8-test-state.json —
  {last_poll_at, wakes: {wake_id: {session_id, noted_at, invoked_at,
   github_ok, dispatch_count_seen, dispatched_epoch, delivery,
   baseline_marker_ids, verified_at, verified_epoch,
   verified_comment_id, verified_comment_created_at, missing_at,
   missing_epoch}}}.
  Written atomically every poll cycle (heartbeat). A dead dispatcher
  is visible from last_poll_at going stale. Delivery states:
  "pending" (dispatched, marker not yet seen), "verified" (exact
  marker comment observed on issue #1), "missing" (120 s after
  dispatch with no marker). github_ok stays the DISPATCH outcome
  (GitHub accepted the workflow_dispatch) — it is NOT delivery.
Log: stdout (the systemd unit appends it to
  riley-wake-dispatcher-v8-test.log). Every decision is one structured
  line: timestamp, wake_id, decision.

Smoke / local verification (no live GitHub dispatch, ever, in tests):
  The Dispatcher takes injectable `core`, `invoke_fn` AND
  `comments_fn` constructor arguments, and the CLI takes
  --fake-pending <json file> plus --max-cycles. Setting
  RILEY_WAKE_DISPATCHER_INVOKE=stub:ok makes the default invoker a
  recording stub that returns ok without touching GitHub; setting
  RILEY_WAKE_DISPATCHER_COMMENTS=stub:marker / stub:empty makes the
  default comments fetch a stub (marker present / no comments) without
  touching GitHub. See test-wake-dispatcher-v8-local.py for the full
  harness.
"""
import argparse
import json
import os
import re
import subprocess
import sys
import time
from datetime import datetime, timezone

BASE_DIR = "/home/hatch/workspace/riley-tunnel"
TEST_CHANNEL_ID = "1579231795344314450"      # #riley-test — the ONLY channel
GENERAL_CHANNEL_ID = "1579078115546898613"   # #general-chat — NEVER touched
AGENT = "riley"
DISPATCHER_NAME = "riley-wake-dispatcher-v8-test"
STATE_PATH = os.path.join(BASE_DIR, "riley-wake-dispatcher-v8-test-state.json")
TOKEN_PATH = os.path.join(BASE_DIR, "rico-token")
WAKE_HELPER = "/home/hatch/workspace/custom-connectors/custom.github-riley-wake/bin/riley_wake.py"
CORE_BASE = "https://riley-test-machine.arppithandrewsee.workers.dev"
PENDING_PATH = "/core/v8/wake/pending"
NOTE_PATH = "/core/v8/wake/note-dispatch"
USER_AGENT = "Rico-Muse-Riley-Wake-Dispatcher-V8/1.0"
CORE_TIMEOUT_SECONDS = 30
INVOKE_TIMEOUT_SECONDS = 60  # same as the v7.5 listener's dispatch_wake()
POLL_SECONDS = 5             # never faster
WAKE_WINDOW_SECONDS = 120    # elapsed_s >= 120: wake window over
NOTE_FRESH_SECONDS = 60      # rule 6: only re-invoke a noted wake this fresh
VERIFY_WINDOW_SECONDS = 120  # rule 8: marker must appear within 120 s
BASELINE_SKEW_TOLERANCE_S = 5  # rule 8 fallback: when no baseline
# exists, a marker counts as new when its created_at is at or after
# (dispatched_epoch - 5 s) — the 5 s covers VM/GitHub clock skew; the
# workflow needs ~5 s to post, so a genuine new marker is never
# earlier than the dispatch, while old markers are minutes+ old.
                             #   of the dispatch, else delivery "missing"
COMMENTS_TIMEOUT_SECONDS = 30
MARKER_COMMENT_BODY = "riley-github-wake-probe-71d2"
RATE_LIMITED_RE = re.compile(r"RATE_LIMITED:([0-9.]+)")


def log(msg):
    line = f"{time.strftime('%Y-%m-%dT%H:%M:%S')} {msg}"
    print(line, flush=True)


def utc_now_iso():
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".000Z"


def _redact(text):
    """Defensive: the token must never appear in output. curl stderr
    never contains it, but redact anything shaped like a Bearer value
    before printing diagnostics."""
    if "Bearer " in text:
        return re.sub(r"Bearer \S+", "Bearer [REDACTED]", text)
    return text


def parse_iso(ts):
    """Parse a Core ISO timestamp (JS toISOString, e.g.
    2026-12-08T17:05:05.000Z) to epoch seconds. Returns None when the
    value is missing or unparsable — callers treat that as 'unknown',
    never as fresh."""
    if not ts or not isinstance(ts, str):
        return None
    try:
        dt = datetime.fromisoformat(ts.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.timestamp()
    except ValueError:
        return None


def load_json(path, default):
    try:
        with open(path) as f:
            return json.load(f)
    except Exception:
        return default


def save_json(path, obj):
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(obj, f, indent=2)
    os.replace(tmp, path)


def load_token(token_file):
    try:
        with open(token_file) as f:
            token = f.read().strip()
    except OSError as exc:
        log(f"no_token: cannot read token file: {exc}")
        return None
    if not token:
        log("no_token: token file is empty")
        return None
    return token


# ---- Core client (curl, Bearer — same pattern as rico_v8.py) ----

class CoreClient:
    """GET /core/v8/wake/pending + POST /core/v8/wake/note-dispatch.
    Prints nothing itself; returns the parsed Core JSON dict (or an
    ok:false dict on transport failure). GET retries transient
    failures (3 attempts, linear backoff — safe, it is idempotent).
    note-dispatch is attempted EXACTLY ONCE (attempts=1): every call
    increments dispatch_count on the Core, so a retry could
    double-note the same wake. The dispatcher only calls
    note_dispatch() after deciding to note, and treats any non-ok
    response as 'note failed, do not invoke' — the next poll
    re-checks the Core's pending state instead of re-POSTing, so a
    note that landed but whose response was lost is not re-noted."""

    def __init__(self, base=CORE_BASE, token=None, token_file=TOKEN_PATH,
                 channel_id=TEST_CHANNEL_ID):
        self.base = base.rstrip("/")
        self.channel_id = channel_id
        self._token_value = token
        self._token_file = token_file

    def _token(self):
        if self._token_value is not None:
            return self._token_value
        return load_token(self._token_file)

    def _request(self, method, path, body=None, attempts=3):
        token = self._token()
        if not token:
            return {"ok": False, "error": "no_token"}
        url = self.base + path
        last_err = None
        for attempt in range(1, attempts + 1):
            cmd = ["curl", "-s", "-S", "--max-time", str(CORE_TIMEOUT_SECONDS),
                   "-X", method,
                   "-H", "Content-Type: application/json",
                   "-H", "Authorization: Bearer " + token,
                   "-H", "User-Agent: " + USER_AGENT,
                   url]
            if body is not None:
                cmd += ["--data", json.dumps(body)]
            try:
                proc = subprocess.run(cmd, capture_output=True, text=True,
                                      timeout=CORE_TIMEOUT_SECONDS + 5)
            except Exception as exc:  # noqa: BLE001 — curl/spawn failure
                last_err = str(exc)
            else:
                if proc.returncode != 0:
                    last_err = _redact(proc.stderr.strip()[:300]) or \
                        f"curl rc={proc.returncode}"
                else:
                    try:
                        return json.loads(proc.stdout)
                    except Exception:  # noqa: BLE001 — non-JSON body
                        last_err = "Core returned non-JSON: " + \
                            _redact(proc.stdout.strip()[:300])
            if attempt < attempts:
                time.sleep(attempt)
        return {"ok": False, "error": "core_unreachable",
                "reason": last_err or "curl failed"}

    def pending(self, agent=AGENT):
        """GET wake/pending for this channel+agent. Returns the Core
        response dict; on failure ok:false with no 'wakes' key."""
        path = (f"{PENDING_PATH}?agent={agent}"
                f"&channel_id={self.channel_id}")
        return self._request("GET", path)

    def note_dispatch(self, wake_id):
        """POST wake/note-dispatch — the claim. Body is exactly the
        contract shape {wake_id, channel_id, dispatcher}. Attempted
        EXACTLY ONCE (attempts=1): each call increments
        dispatch_count on the Core, so a retry of this POST could
        double-note the same wake (A10). Returns the Core response
        dict; the caller must check ok before invoking."""
        return self._request("POST", NOTE_PATH, {
            "wake_id": wake_id,
            "channel_id": self.channel_id,
            "dispatcher": DISPATCHER_NAME}, attempts=1)


# ---- GitHub invoke (marker-only, through riley_wake.py) ----

def invoke_github_dispatch():
    """Run `python3 riley_wake.py dispatch` (timeout 60, same as the
    v7.5 listener). Returns a dict:
      {ok, rc, stdout, stderr, rate_limited, retry_after_s}
    ok is True only when rc == 0 AND stdout parses as {"ok": true}.
    On a 429 the helper exits 29 and prints RATE_LIMITED:<seconds> to
    stderr — parsed here so the caller can back off that long instead
    of retrying at once. Never raises for a helper failure."""
    try:
        proc = subprocess.run(
            ["python3", WAKE_HELPER, "dispatch"],
            capture_output=True, text=True, timeout=INVOKE_TIMEOUT_SECONDS)
    except Exception as exc:  # noqa: BLE001 — spawn/timeout failure
        return {"ok": False, "rc": None, "stdout": "", "stderr": str(exc)[:300],
                "rate_limited": False, "retry_after_s": None}
    stdout = (proc.stdout or "").strip()
    stderr = (proc.stderr or "").strip()
    rate_limited = proc.returncode == 29
    retry_after = None
    m = RATE_LIMITED_RE.search(stderr)
    if m:
        try:
            retry_after = float(m.group(1))
        except ValueError:
            retry_after = 1.0
    ok = False
    if proc.returncode == 0:
        try:
            ok = bool(json.loads(stdout).get("ok"))
        except Exception:  # noqa: BLE001 — non-JSON stdout is not ok
            ok = False
    return {"ok": ok, "rc": proc.returncode, "stdout": stdout[:300],
            "stderr": _redact(stderr[:300]), "rate_limited": rate_limited,
            "retry_after_s": retry_after}


class StubInvoker:
    """Recording stub for tests / smoke checks: never touches GitHub.
    `calls` lists every wake_id invoked, in order. `fail_next` /
    `rate_limit_next` let a test force one failure / 429, then the
    stub goes back to ok. Enable from the CLI with
    RILEY_WAKE_DISPATCHER_INVOKE=stub:ok."""

    def __init__(self):
        self.calls = []
        self.fail_next = 0
        self.rate_limit_next = None

    def __call__(self, wake_id):
        self.calls.append(wake_id)
        if self.rate_limit_next is not None:
            secs = self.rate_limit_next
            self.rate_limit_next = None
            return {"ok": False, "rc": 29, "stdout": "",
                    "stderr": f"RATE_LIMITED:{secs}",
                    "rate_limited": True, "retry_after_s": secs}
        if self.fail_next > 0:
            self.fail_next -= 1
            return {"ok": False, "rc": 1, "stdout": "",
                    "stderr": "stub forced failure",
                    "rate_limited": False, "retry_after_s": None}
        return {"ok": True, "rc": 0, "stdout": '{"ok": true}',
                "stderr": "", "rate_limited": False, "retry_after_s": None}


def default_invoker():
    """The real invoker, unless the stub env override is set (smoke
    checks / harness only — the service never sets it). Returns a
    callable wake_id -> invoke-result dict."""
    if os.environ.get("RILEY_WAKE_DISPATCHER_INVOKE") == "stub:ok":
        log("INVOKE STUB ENABLED (RILEY_WAKE_DISPATCHER_INVOKE=stub:ok): "
            "no real GitHub dispatch will happen")
        return StubInvoker()
    return lambda wake_id: invoke_github_dispatch()


# ---- Issue #1 comment check (marker verification, rule 8) ----

def marker_present(comments):
    """True only when a comment body is EXACTLY the marker. Near-misses
    (extra characters, trailing space) do not count — the workflow
    posts one inert comment with exactly this body, and that comment
    is the wake signal Riley's agent wakes on."""
    return any(isinstance(c, dict) and c.get("body") == MARKER_COMMENT_BODY
               for c in (comments or []))


def find_new_marker(comments, baseline_ids, dispatched_epoch):
    """Return the first exact-marker comment that is NEW relative to
    this dispatch, else None. The marker body is identical on every
    run, so a body match alone proves nothing (2026-12-09 live bug:
    the dispatcher "verified" 4 s BEFORE this run's comment landed,
    by matching an older identical marker).
      * baseline_ids is a list of marker comment IDs seen on issue #1
        BEFORE the dispatch: a marker counts when its id is not in
        that list. Id-less markers use the created_at test below.
      * baseline_ids is None (baseline fetch failed): fall back to
        created_at >= dispatched_epoch - BASELINE_SKEW_TOLERANCE_S.
      * dispatched_epoch None -> no created_at test is possible, so
        only the id test can pass; with no baseline and no epoch,
        nothing verifies (callers anchor the epoch first)."""
    for c in (comments or []):
        if not isinstance(c, dict) or c.get("body") != MARKER_COMMENT_BODY:
            continue
        cid = c.get("id")
        if baseline_ids is not None:
            if isinstance(cid, int) and cid not in baseline_ids:
                return c
            if cid is None:
                created = parse_iso(c.get("created_at"))
                if (created is not None and dispatched_epoch is not None
                        and created >= dispatched_epoch
                        - BASELINE_SKEW_TOLERANCE_S):
                    return c
            continue
        created = parse_iso(c.get("created_at"))
        if (created is not None and dispatched_epoch is not None
                and created >= dispatched_epoch
                - BASELINE_SKEW_TOLERANCE_S):
            return c
    return None


def fetch_issue_comments():
    """Run `python3 riley_wake.py comments` (timeout 30) — GET issue #1
    comments, per_page=100. Returns a dict:
      {ok, comments, rate_limited, retry_after_s, error}
    ok is True only when rc == 0 AND stdout parses as a JSON list.
    Never raises for a helper failure. A failed fetch returns ok
    False: the caller DEFERS verification to the next cycle — a failed
    read never marks a wake missing. (The live 403 on issue comments
    was fixed 2026-12-09 by adding Pull requests: Read to the token;
    a 403 now would be a new regression, not the old blocker.)"""
    try:
        proc = subprocess.run(
            ["python3", WAKE_HELPER, "comments"],
            capture_output=True, text=True,
            timeout=COMMENTS_TIMEOUT_SECONDS)
    except Exception as exc:  # noqa: BLE001 — spawn/timeout failure
        return {"ok": False, "comments": None, "rate_limited": False,
                "retry_after_s": None, "error": str(exc)[:200]}
    stdout = (proc.stdout or "").strip()
    stderr = (proc.stderr or "").strip()
    rate_limited = proc.returncode == 29
    retry_after = None
    m = RATE_LIMITED_RE.search(stderr)
    if m:
        try:
            retry_after = float(m.group(1))
        except ValueError:
            retry_after = 1.0
    if proc.returncode != 0:
        # First stderr line only: the helper prints the API error body
        # then raises, so the rest of stderr is a Python traceback.
        first_line = (stderr.splitlines() or [""])[0][:200]
        return {"ok": False, "comments": None, "rate_limited": rate_limited,
                "retry_after_s": retry_after,
                "error": _redact(first_line) or f"rc={proc.returncode}"}
    try:
        comments = json.loads(stdout)
    except Exception:  # noqa: BLE001 — non-JSON stdout is not ok
        return {"ok": False, "comments": None, "rate_limited": False,
                "retry_after_s": None, "error": "non-JSON comments output"}
    if not isinstance(comments, list):
        return {"ok": False, "comments": None, "rate_limited": False,
                "retry_after_s": None, "error": "comments output not a list"}
    return {"ok": True, "comments": comments, "rate_limited": False,
            "retry_after_s": None, "error": None}


class StubComments:
    """Recording stub for tests / smoke checks: never touches GitHub.
    `comments` is the list a fetch returns — tests mutate it to make
    the marker appear later. `calls` counts fetches. Enable from the
    CLI with RILEY_WAKE_DISPATCHER_COMMENTS=stub:marker (marker
    present) or stub:empty (no comments)."""

    def __init__(self, comments=None):
        self.comments = list(comments or [])
        self.calls = 0

    def __call__(self):
        self.calls += 1
        return {"ok": True, "comments": list(self.comments),
                "rate_limited": False, "retry_after_s": None, "error": None}


def default_comments_fn():
    """The real comments fetch, unless the stub env override is set
    (smoke checks / harness only — the service never sets it). Returns
    a callable () -> comments-result dict."""
    env = os.environ.get("RILEY_WAKE_DISPATCHER_COMMENTS")
    if env == "stub:marker":
        log("COMMENTS STUB ENABLED (stub:marker): no live GitHub read")
        return StubComments([{"body": MARKER_COMMENT_BODY}])
    if env == "stub:empty":
        log("COMMENTS STUB ENABLED (stub:empty): no live GitHub read")
        return StubComments([])
    return fetch_issue_comments


# ---- Dispatcher ----

class Dispatcher:
    """Polls wake/pending and dispatches each wake at most once.

    Injectable for tests: `core` (CoreClient-like with .pending() /
    .note_dispatch(wake_id)), `invoke_fn` (wake_id -> invoke-result
    dict), `comments_fn` (() -> comments-result dict with .comments
    list), `now_fn` (epoch seconds). The real service uses the
    defaults; the harness passes fakes."""

    def __init__(self, core=None, invoke_fn=None, comments_fn=None,
                 state_path=STATE_PATH, channel_id=TEST_CHANNEL_ID,
                 now_fn=None):
        self.channel_id = channel_id
        self.state_path = state_path
        self.core = core or CoreClient(channel_id=channel_id)
        self.invoke_fn = invoke_fn if invoke_fn is not None \
            else default_invoker()
        self.comments_fn = comments_fn if comments_fn is not None \
            else default_comments_fn()
        self._now = now_fn or time.time
        self.state = load_json(state_path, {})
        self.state.setdefault("channel_id", self.channel_id)
        self.state.setdefault("agent", AGENT)
        self.state.setdefault("dispatcher", DISPATCHER_NAME)
        self.state.setdefault("last_poll_at", None)
        self.state.setdefault("wakes", {})
        self.state.setdefault("github_backoff_until", None)
        self.state.setdefault("polls", 0)
        self.state.setdefault("decisions", {})
        self._backoff_until = self.state.get("github_backoff_until") or 0
        self._comments_backoff_until = 0

    # -- state helpers --
    def _save_state(self):
        try:
            save_json(self.state_path, self.state)
        except Exception as exc:  # noqa: BLE001
            log(f"state save failed: {exc}")

    def _heartbeat(self):
        self.state["last_poll_at"] = utc_now_iso()
        self.state["channel_id"] = self.channel_id
        self.state["github_backoff_until"] = self._backoff_until or None
        self._save_state()

    def _count(self, decision):
        counts = self.state.setdefault("decisions", {})
        counts[decision] = counts.get(decision, 0) + 1

    def _record(self, wake_id, wake, noted_at=None, invoked_at=None,
                github_ok=None, dispatch_count_seen=None,
                dispatched_epoch=None, delivery=None,
                verified_at=None, verified_epoch=None,
                missing_at=None, missing_epoch=None):
        """Upsert the local record for a wake. Fields are only ever
        filled in, never cleared: noted_at is set by a successful note
        (or observed from the Core), invoked_at/github_ok by an invoke
        outcome, delivery/verified_*/missing_* by the verification
        pass (rule 8). github_ok is the DISPATCH outcome only — it is
        never delivery; delivery is "pending" | "verified" | "missing"."""
        rec = self.state.setdefault("wakes", {}).setdefault(wake_id, {})
        # Follow the CURRENT session: setdefault kept the first
        # session_id seen, so a wake_id reused across sessions would
        # keep a stale one. (The record's session_id is informational
        # only — nothing reads it back.)
        if wake.get("session_id") is not None:
            rec["session_id"] = wake.get("session_id")
        if noted_at is not None:
            rec["noted_at"] = noted_at
        if invoked_at is not None:
            rec["invoked_at"] = invoked_at
        if github_ok is not None:
            rec["github_ok"] = github_ok
        if dispatch_count_seen is not None:
            rec["dispatch_count_seen"] = dispatch_count_seen
        if dispatched_epoch is not None:
            rec["dispatched_epoch"] = dispatched_epoch
        if delivery is not None:
            rec["delivery"] = delivery
        if verified_at is not None:
            rec["verified_at"] = verified_at
        if verified_epoch is not None:
            rec["verified_epoch"] = verified_epoch
        if missing_at is not None:
            rec["missing_at"] = missing_at
        if missing_epoch is not None:
            rec["missing_epoch"] = missing_epoch
        return rec

    # -- elapsed --
    def _elapsed_s(self, wake):
        """Elapsed seconds since dispatch. Prefer the Core's elapsed_s;
        fall back to computing from wake_dispatched_at. None when
        neither is available (caller skips, never guesses)."""
        elapsed = wake.get("elapsed_s")
        if isinstance(elapsed, (int, float)):
            return float(elapsed)
        dispatched_at = parse_iso(wake.get("wake_dispatched_at"))
        if dispatched_at is not None:
            return self._now() - dispatched_at
        return None

    # -- invoke path (shared by rules 4, 5, 6) --
    def _invoke(self, wake_id, wake, decision_ok, decision_fail):
        """Invoke GitHub dispatch once for this wake_id. Handles the
        429 backoff (sets it, does not retry at once) and records the
        outcome. Returns the decision string."""
        if self._now() < self._backoff_until:
            log(f"  wake_id={wake_id} decision=backed_off "
                f"backoff_until={self._backoff_until}")
            self._count("backed_off")
            return "backed_off"
        # Rule 8 baseline (Riley's rule, 2026-12-09): the marker body
        # is identical on every run, so verification needs a NEW
        # comment ID. Record the marker IDs already on issue #1 BEFORE
        # this dispatch; captured once per wake_id and saved at once,
        # so a crash after invoke cannot lose it (a re-captured
        # baseline could include our own marker). A failed baseline
        # fetch does NOT block the invoke — verification then falls
        # back to created_at. (Residual crash window: invoke succeeds
        # but the invoked_ok record is not yet saved — same class as
        # the pre-existing double-dispatch window; not widened here.)
        rec = self.state.setdefault("wakes", {}).setdefault(wake_id, {})
        if "baseline_marker_ids" not in rec:
            base = self.comments_fn()
            if base.get("ok"):
                rec["baseline_marker_ids"] = sorted(
                    c["id"] for c in (base.get("comments") or [])
                    if isinstance(c, dict)
                    and c.get("body") == MARKER_COMMENT_BODY
                    and isinstance(c.get("id"), int))
                log(f"  wake_id={wake_id} baseline: "
                    f"{len(rec['baseline_marker_ids'])} pre-existing "
                    f"marker comment(s)")
            else:
                log(f"  wake_id={wake_id} baseline fetch failed: "
                    f"{base.get('error')} — verification will use the "
                    f"created_at fallback")
            self._save_state()
        res = self.invoke_fn(wake_id)
        if res.get("rate_limited"):
            retry_after = res.get("retry_after_s") or 1.0
            self._backoff_until = self._now() + float(retry_after)
            # Not ok: record the failed outcome so the wake stays open
            # for retry after the backoff (rule 4), never as invoked_ok.
            self._record(wake_id, wake, github_ok=False)
            log(f"  wake_id={wake_id} decision=rate_limited "
                f"retry_after_s={retry_after} rc={res.get('rc')} "
                f"stderr={res.get('stderr', '')[:200]}")
            self._count("rate_limited")
            return "rate_limited"
        if res.get("ok"):
            # Dispatch accepted by GitHub — but that is NOT delivery.
            # Delivery starts as "pending": rule 8 (the verification
            # pass) moves it to "verified" when the exact marker
            # comment appears on issue #1, or to "missing" 120 s after
            # this dispatch with no marker. dispatched_epoch is the
            # verification deadline's anchor (epoch, so the injected
            # clock in tests drives it; invoked_at is the human ISO).
            self._record(wake_id, wake, invoked_at=utc_now_iso(),
                         github_ok=True, dispatched_epoch=self._now(),
                         delivery="pending")
            log(f"  wake_id={wake_id} decision={decision_ok} "
                f"session={wake.get('session_id')} rc={res.get('rc')} "
                f"(dispatch-ok only — delivery pending marker check)")
            self._count(decision_ok)
            return decision_ok
        # Failure is NOT recorded as invoked_ok — the wake stays open
        # for retry next poll, without re-noting (the note stands).
        self._record(wake_id, wake, github_ok=False)
        log(f"  wake_id={wake_id} decision={decision_fail} "
            f"session={wake.get('session_id')} rc={res.get('rc')} "
            f"stderr={res.get('stderr', '')[:200]}")
        self._count(decision_fail)
        return decision_fail

    # -- per-wake decision (the contract, in order) --
    def process_wake(self, wake):
        """Apply rules 1–7 to one pending wake. Returns the decision
        string. Never raises — a bad wake is logged and skipped."""
        wake_id = wake.get("wake_id") or ""
        if not wake_id:
            log("  wake_id=? decision=bad_wake (pending entry without wake_id)")
            self._count("bad_wake")
            return "bad_wake"
        prefix = f"wake_id={wake_id} session={wake.get('session_id')}"

        # Rule 1: defensive scope — riley + test channel only.
        if wake.get("agent") != AGENT or wake.get("channel_id") != TEST_CHANNEL_ID:
            log(f"  {prefix} decision=ignored_foreign agent={wake.get('agent')} "
                f"channel_id={wake.get('channel_id')} "
                f"FOREIGN WAKE IGNORED — not riley/#riley-test, never dispatched")
            self._count("ignored_foreign")
            return "ignored_foreign"

        # Rule 2: the wake window is over — re-dispatching is wrong.
        elapsed = self._elapsed_s(wake)
        if elapsed is None:
            log(f"  {prefix} decision=no_elapsed (no elapsed_s and no "
                f"wake_dispatched_at; skipped, never guessed)")
            self._count("no_elapsed")
            return "no_elapsed"
        if elapsed >= WAKE_WINDOW_SECONDS:
            log(f"  {prefix} decision=expired elapsed_s={elapsed:.0f} "
                f"(window is {WAKE_WINDOW_SECONDS}s; wake left to fail)")
            self._count("expired")
            return "expired"

        local = self.state.get("wakes", {}).get(wake_id)
        noted_at_core = wake.get("dispatch_noted_at")
        noted_ts_core = parse_iso(noted_at_core)

        # Rule 3: already dispatched (local invoked_ok).
        if local and local.get("github_ok") is True:
            log(f"  {prefix} decision=already_invoked elapsed_s={elapsed:.0f}")
            self._count("already_invoked")
            return "already_invoked"

        # Rule 4: noted-but-not-invoked locally, still pending, in
        # window -> crash retry: re-invoke WITHOUT a second note.
        # (Only when the Core also shows the note; if the Core shows
        # no note, fall through to rule 5 and claim it properly.)
        if local and local.get("noted_at") and noted_at_core:
            # No decision is logged here: the outcome is not known
            # until _invoke returns, and it may be backed_off /
            # rate_limited rather than a re-invoke. _invoke logs the
            # single true decision; this line keeps the crash-retry
            # context (which note, how old).
            log(f"  {prefix} crash retry, no second note "
                f"(noted_at={local.get('noted_at')} elapsed_s={elapsed:.0f})")
            return self._invoke(wake_id, wake, "reinvoked_ok", "reinvoke_failed")

        # Rule 5: no note yet -> claim FIRST, then invoke once.
        if not noted_at_core:
            res = self.core.note_dispatch(wake_id)
            if not res.get("ok"):
                log(f"  {prefix} decision=note_failed elapsed_s={elapsed:.0f} "
                    f"note_response={res} (no invoke; retry next poll)")
                self._count("note_failed")
                return "note_failed"
            noted_at = res.get("dispatch_noted_at") or utc_now_iso()
            self._record(wake_id, wake, noted_at=noted_at,
                         dispatch_count_seen=res.get("dispatch_count"))
            log(f"  {prefix} decision=noted dispatch_count="
                f"{res.get('dispatch_count')} (claim recorded, invoking)")
            return self._invoke(wake_id, wake, "invoked_ok", "invoke_failed")

        # Rule 6: noted on the Core but NO local record (state lost, or
        # another instance noted it) -> re-invoke ONLY if the note is
        # fresh (within NOTE_FRESH_SECONDS) and still in window.
        if noted_ts_core is not None and \
                (self._now() - noted_ts_core) <= NOTE_FRESH_SECONDS:
            log(f"  {prefix} decision=reinvoke_fresh_note "
                f"(no local record; note is fresh, "
                f"noted_at={noted_at_core} elapsed_s={elapsed:.0f})")
            self._record(wake_id, wake, noted_at=noted_at_core,
                         dispatch_count_seen=wake.get("dispatch_count"))
            return self._invoke(wake_id, wake, "invoked_ok", "invoke_failed")
        log(f"  {prefix} decision=stale_note_skip "
            f"(no local record; note is stale, noted_at={noted_at_core} "
            f"elapsed_s={elapsed:.0f}; not re-invoking — another "
            f"instance may own this wake)")
        self._count("stale_note_skip")
        return "stale_note_skip"

    # -- comment verification (rule 8, A12) --
    def _verify_pending_deliveries(self):
        """One verification pass per poll cycle: for every local wake
        with a successful dispatch (github_ok True) and no final
        delivery outcome, check issue #1 comments for the exact marker.
        One shared fetch for all such wakes.
          * marker present -> delivery "verified" (+verified_at/epoch)
          * 120 s since dispatch, no marker -> delivery "missing"
            (+missing_at/epoch). NEVER re-dispatched.
          * fetch failure / rate limit -> defer to next cycle. A failed
            read never marks a wake missing.
        Never touches the Core, never invokes. Driven by local state,
        not the pending list, so it keeps running after the wake leaves
        pending (Riley ACKs late) or expires. Idempotent: a wake with
        delivery "verified"/"missing" is never re-checked."""
        awaiting = [(wid, rec) for wid, rec in
                    (self.state.get("wakes") or {}).items()
                    if rec.get("github_ok") is True
                    and rec.get("delivery") not in ("verified", "missing")]
        if not awaiting:
            return
        now = self._now()
        if now < self._comments_backoff_until:
            return
        res = self.comments_fn()
        if res.get("rate_limited"):
            retry_after = res.get("retry_after_s") or 1.0
            self._comments_backoff_until = now + float(retry_after)
            log(f"verify: comments fetch rate-limited, "
                f"retry_after_s={retry_after} "
                f"({len(awaiting)} wake(s) awaiting verification)")
            return
        if not res.get("ok"):
            log(f"verify: comments fetch failed: {res.get('error')} "
                f"({len(awaiting)} wake(s) awaiting verification; "
                f"deferring to next cycle)")
            return
        comments = res.get("comments") or []
        changed = False
        for wake_id, rec in awaiting:
            anchor = rec.get("dispatched_epoch")
            if anchor is None:
                anchor = parse_iso(rec.get("invoked_at"))
            if anchor is None:
                # Pre-verification record (no dispatch epoch): start
                # the 120 s clock at first observation.
                anchor = now
                rec["dispatched_epoch"] = anchor
            # Per-wake, run-specific: only a marker comment whose ID
            # was not in this wake's pre-dispatch baseline counts
            # (created_at fallback when the baseline fetch failed).
            new_marker = find_new_marker(
                comments, rec.get("baseline_marker_ids"), anchor)
            if new_marker is not None:
                rec["delivery"] = "verified"
                rec["verified_at"] = utc_now_iso()
                rec["verified_epoch"] = now
                rec["verified_comment_id"] = new_marker.get("id")
                rec["verified_comment_created_at"] = \
                    new_marker.get("created_at")
                log(f"  wake_id={wake_id} decision=verified "
                    f"(new marker comment id={new_marker.get('id')} "
                    f"created_at={new_marker.get('created_at')})")
                self._count("verified")
                changed = True
            elif now - anchor >= VERIFY_WINDOW_SECONDS:
                rec["delivery"] = "missing"
                rec["missing_at"] = utc_now_iso()
                rec["missing_epoch"] = now
                log(f"  wake_id={wake_id} decision=delivery_missing "
                    f"(no NEW marker comment {VERIFY_WINDOW_SECONDS}s "
                    f"after dispatch; never re-dispatched)")
                self._count("delivery_missing")
                changed = True
        if changed:
            self._save_state()

    # -- poll cycle --
    def poll_cycle(self):
        """One poll cycle: fetch pending, process each wake in Core
        order, run the comment-verification pass, write the heartbeat.
        Returns the sleep interval (always POLL_SECONDS — never
        faster)."""
        res = self.core.pending()
        self.state["polls"] = self.state.get("polls", 0) + 1
        if not res.get("ok"):
            log(f"pending fetch failed: {res} (nothing dispatched; "
                f"retry next poll)")
            self._count("pending_failed")
        else:
            wakes = res.get("wakes") or []
            log(f"poll: {len(wakes)} pending wake(s)")
            for wake in wakes:
                if not isinstance(wake, dict):
                    log(f"  decision=bad_wake (non-dict pending entry: {wake!r})")
                    self._count("bad_wake")
                    continue
                try:
                    self.process_wake(wake)
                except Exception as exc:  # noqa: BLE001 — one bad wake
                    log(f"  wake_id={wake.get('wake_id')} decision=error "
                        f"error={exc} (skipped; other wakes still processed)")
                    self._count("error")
        # Verification runs even when the pending fetch failed: it is
        # driven by local state, not the pending list.
        try:
            self._verify_pending_deliveries()
        except Exception as exc:  # noqa: BLE001 — a failed verify pass
            log(f"verify pass error: {exc} (deferred to next cycle)")
        self._heartbeat()
        return POLL_SECONDS

    def run(self, max_cycles=None):
        log(f"riley wake dispatcher starting (TEST ROOM ONLY). "
            f"channel={self.channel_id} agent={AGENT} "
            f"poll={POLL_SECONDS}s window={WAKE_WINDOW_SECONDS}s "
            f"dispatcher={DISPATCHER_NAME}")
        cycles = 0
        while max_cycles is None or cycles < max_cycles:
            sleep_s = self.poll_cycle()
            cycles += 1
            if max_cycles is not None and cycles >= max_cycles:
                break
            time.sleep(sleep_s)
        log(f"riley wake dispatcher stopped after {cycles} cycle(s)")


class FakePendingCore:
    """Core stand-in for --dry-run: serves a fixed pending list from a
    JSON file ({"wakes": [...]}) and records every note call, without
    any network. `notes` lists noted wake_ids in order."""

    def __init__(self, wakes):
        self._wakes = list(wakes or [])
        self.notes = []

    def pending(self, agent=AGENT):
        return {"ok": True, "wakes": [dict(w) for w in self._wakes]}

    def note_dispatch(self, wake_id):
        self.notes.append(wake_id)
        return {"ok": True, "wake_id": wake_id,
                "dispatch_noted_at": utc_now_iso(), "dispatch_count": 1}


def main(argv=None):
    parser = argparse.ArgumentParser(
        description="Riley v8 wake dispatcher — #riley-test only "
        "(polls Core wake/pending, invokes riley_wake.py dispatch "
        "once per wake_id).")
    parser.add_argument("--core-base", default=CORE_BASE,
                        help="Core base URL (default: live Worker; "
                        "tests point it at a stub)")
    parser.add_argument("--token-file", default=TOKEN_PATH,
                        help="file holding the Bearer token (read at "
                        "runtime, never printed)")
    parser.add_argument("--state", default=STATE_PATH,
                        help="state JSON path (heartbeat + per-wake records)")
    parser.add_argument("--channel", default=TEST_CHANNEL_ID,
                        help="channel ID (must be #riley-test)")
    parser.add_argument("--max-cycles", type=int, default=None,
                        help="stop after N poll cycles (dry-run / tests)")
    parser.add_argument("--fake-pending", default=None,
                        help="JSON file with {\"wakes\": [...]} used "
                        "instead of the Core (dry-run / smoke check; "
                        "no network, no GitHub unless the real invoker "
                        "runs — combine with "
                        "RILEY_WAKE_DISPATCHER_INVOKE=stub:ok)")
    args = parser.parse_args(argv)

    # HARD GUARD: test room only. Any other channel — including
    # #general-chat — refuses to run. Checked before any Core request
    # (and before the token is even read). Never silently re-target.
    if args.channel != TEST_CHANNEL_ID:
        log(f"REFUSED: channel {args.channel} is not #riley-test "
            f"({TEST_CHANNEL_ID}); this dispatcher runs test-room only.")
        return 2

    core = None
    if args.fake_pending:
        fake = load_json(args.fake_pending, {})
        if not isinstance(fake, dict) or not isinstance(fake.get("wakes"), list):
            log(f"--fake-pending {args.fake_pending} must be a JSON object "
                f"with a \"wakes\" list; exiting.")
            return 1
        core = FakePendingCore(fake["wakes"])
        log(f"dry-run: {len(fake['wakes'])} fake pending wake(s) from "
            f"{args.fake_pending}")

    dispatcher = Dispatcher(core=core, state_path=args.state,
                            channel_id=args.channel)
    if core is None:
        # Real CoreClient with the requested base/token file (the
        # default constructor points at the live Worker + rico-token).
        dispatcher.core = CoreClient(base=args.core_base,
                                     token_file=args.token_file,
                                     channel_id=args.channel)
    dispatcher.run(max_cycles=args.max_cycles)
    return 0


if __name__ == "__main__":
    sys.exit(main())
