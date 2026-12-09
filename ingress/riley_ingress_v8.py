#!/usr/bin/env python3
"""v8 Ingress — read-only Discord listener, TEST ROOM ONLY (#riley-test).

One job (spec §2.1): hold the Discord read path, normalise each message
into an event, append it to the Core via POST /core/v8/event. Nothing else.

  * NO decisions, NO posting, NO typing, NO verdicts, NO session decisions.
  * NO wake dispatch for Riley's GitHub wake — the Core records
    wake_dispatched_at; the dispatch trigger is a Core-side question (see
    v8-build/ingress-notes.md). This process never calls riley_wake.py.
  * Dedup by Discord message ID (local seen-set + the Core's own dedup).
  * Backfill on (re)start: re-reads channel history from the last
    watermark (?after= drain, plus a ?before= verification pass) and
    appends anything missed. A restart must never silently drop messages.

Exception to "read only", needed for Rico turns in the test room: a small
wake-relay loop in this same process watches the Core wake state for the
TEST channel and, when the Core records a wake for Rico, writes ONE hook
wake event to the shared events file (write_wake_event, modeled on
riley_test_listener.write_handoff_event) so the main agent wakes for
test-room Rico turns. The relay writes events for channel
1579231795344314450 ONLY — enforced by a hard guard, not by convention.

Scope guard: this process refuses to run against any channel other than
#riley-test (1579231795344314450). It never polls #general-chat
(1579078115546898613), never appends for it, never writes events for it.
It never reads riley-test-config.json / riley-general-config.json — only
its own riley-ingress-v8-test-config.json (or --config, still enforced
to the test channel).

Config (riley-ingress-v8-test-config.json):
  { "channel_id": "1579231795344314450",
    "poll_seconds_closed": 5, "poll_seconds_open": 2,
    "core_base": "https://riley-test-machine.arppithandrewsee.workers.dev",
    "events_file": "/home/hatch/hooks/state/discord-mention-events.jsonl" }

Event schema (spec §2.1) sent to POST /core/v8/event:
  event_id, channel_id, message_id, author, author_id, content,
  message_timestamp, mentions[] (Discord user IDs), session_id, seq,
  received_at
  * event_id is deterministic ("evt-<message_id>") so a retry after an
    ambiguous failure is idempotent.
  * mentions[] includes bot-authored mentions. A mention is a mention,
    whoever authored it (the exact v7.5 gap this fixes). Mentions are
    taken from the message's mentions[] array AND from <@id> patterns
    in the content, deduped, order preserved.
  * session_id is sent as null and seq is omitted: the Core stamps both
    on append (it owns sessions and per-channel sequence numbers). The
    append response is expected to carry the stamped seq + session_id;
    the Ingress records them in its state (last_append_seq,
    last_session_id) and uses them for its heartbeat and for the wake
    relay. If the Core ever stops returning them, the relay logs that
    it cannot poll wake state and keeps appending — appending never
    depends on the relay.
  * received_at is the Ingress's UTC receipt time, ISO-8601.

Poll cadence: 5 s closed / 2 s open (spec §2.1, same adaptive cadence as
today). "Open" here means the Core's last append response carried a
session_id seen within the last 10 minutes, or a Rico wake is currently
in progress. The Ingress does not decide sessions; it only observes
what the Core stamps.

State: riley-ingress-v8-test-state.json — last_poll_at, last_append_seq,
channel_id, last_message_id (watermark), last_session_id, session_open,
seen_ids (bounded, last 500), counters, last_relayed_wake. Written
atomically every poll cycle (heartbeat). A dead ingress is visible from
last_poll_at going stale.
Log: stdout (the systemd unit appends it to riley-ingress-v8-test.log).

Secrets (never in this file): RICO_TOKEN read from
~/workspace/riley-tunnel/rico-token. Discord reads go through the
custom.discord helper (Rico bot token via surrogate).

Dry-run / local verification (no live deploy, no service restarts):
  python3 riley_ingress_v8.py --dry-run --max-cycles N \
      --fake-messages <json file> --core-base http://127.0.0.1:PORT \
      --config <tmp config> --state <tmp state> --events-file <tmp file>
See test-ingress-v8-local.py for the full local harness.
"""
import argparse
import json
import os
import re
import subprocess
import sys
import time

BASE_DIR = "/home/hatch/workspace/riley-tunnel"
TEST_CHANNEL_ID = "1579231795344314450"      # #riley-test — the ONLY channel
GENERAL_CHANNEL_ID = "1579078115546898613"   # #general-chat — NEVER touched
CONFIG_PATH = os.path.join(BASE_DIR, "riley-ingress-v8-test-config.json")
STATE_PATH = os.path.join(BASE_DIR, "riley-ingress-v8-test-state.json")
RICO_TOKEN_PATH = os.path.join(BASE_DIR, "rico-token")
# Shared events file the discord-mention-watch hook reads. The wake relay
# writes test-channel events here ONLY (hard guard in write_wake_event).
EVENTS_FILE = "/home/hatch/hooks/state/discord-mention-events.jsonl"
DISCORD_HELPER = "/home/hatch/workspace/custom-connectors/custom.discord/bin/discord_bot.py"
MACHINE_BASE = "https://riley-test-machine.arppithandrewsee.workers.dev"
CORE_EVENT_PATH = "/core/v8/event"
CORE_WAKE_STATE_PATH = "/core/v8/wake/state"
USER_AGENT = "Rico-Muse-Riley-Ingress-V8/1.0"
CORE_TIMEOUT_SECONDS = 30
SESSION_OPEN_WINDOW_SECONDS = 600  # 10 min, mirrors the v7.5 session window
SEEN_IDS_CAP = 500
MENTION_RE = re.compile(r"<@!?(\d+)>")
# Wake states that mean "a wake is in progress, not yet ACKed/failed".
# The contract names "still_waking"; the others are defensive — a Core
# that reports a wake as dispatched/pending/waking is still a wake.
WAKE_IN_PROGRESS = {"still_waking", "waking", "dispatched", "pending"}


def log(msg):
    line = f"{time.strftime('%Y-%m-%dT%H:%M:%S')} {msg}"
    print(line, flush=True)


def utc_now_iso():
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".000Z"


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


def rico_token():
    with open(RICO_TOKEN_PATH) as f:
        return f.read().strip()


def discord_read(channel_id, after=None, before=None, limit=20):
    """Read one page of channel history via the custom.discord helper.
    Returns a list (Discord order: newest first), or the string
    "rate_limited" on rc 29. Raises on other failures."""
    cmd = ["python3", DISCORD_HELPER, "read", channel_id, "--limit", str(limit)]
    if after:
        cmd += ["--after", after]
    if before:
        cmd += ["--before", before]
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
    if proc.returncode == 29:
        return "rate_limited"
    if proc.returncode != 0:
        raise RuntimeError(f"discord read failed rc={proc.returncode}: {proc.stderr[:300]}")
    return json.loads(proc.stdout)


# ---- Event normalisation (spec §2.1) ----

def extract_mentions(msg):
    """All mentioned Discord user IDs, in order, deduped. Sources: the
    message's mentions[] array AND <@id> / <@!id> patterns in content.
    Bot-authored mentions are included — a mention is a mention,
    whoever authored it (the v7.5 gap: bot mentions never woke Riley)."""
    seen = []
    for m in (msg.get("mentions") or []):
        mid = (m or {}).get("id")
        if mid and mid not in seen:
            seen.append(str(mid))
    for mid in MENTION_RE.findall(msg.get("content") or ""):
        if mid not in seen:
            seen.append(mid)
    return seen


def normalise_event(msg, channel_id):
    """One Discord message -> one v8 event dict. session_id is None and
    seq is absent: the Core stamps both on append. event_id is
    deterministic ("evt-<message_id>") so retries are idempotent."""
    author = msg.get("author") or {}
    return {
        "event_id": "evt-" + str(msg.get("id", "")),
        "channel_id": channel_id,
        "message_id": str(msg.get("id", "")),
        "author": author.get("username", "?"),
        "author_id": str(author.get("id", "")),
        "content": msg.get("content", ""),
        "message_timestamp": msg.get("timestamp", ""),
        "mentions": extract_mentions(msg),
        "session_id": None,
        "received_at": utc_now_iso(),
    }


# ---- Core client (curl, Bearer — same pattern as the v7.5 listener:
# urllib to Workers.dev drops connections in long-running processes) ----

class CoreClient:
    """POST /core/v8/event + GET /core/v8/wake/state against the Core.
    All calls are Rico Bearer auth. Retries on transient failure. The
    append is idempotent (Core dedups by message_id; event_id is
    deterministic), so a retry after an ambiguous failure is safe."""

    def __init__(self, base=MACHINE_BASE, channel_id=TEST_CHANNEL_ID):
        self.base = base.rstrip("/")
        self.channel_id = channel_id

    def _request(self, method, path, body=None, attempts=3):
        url = self.base + path
        last_exc = None
        for attempt in range(1, attempts + 1):
            cmd = [
                "curl", "-s", "-S", "--max-time", str(CORE_TIMEOUT_SECONDS),
                "-X", method,
                "-H", "Content-Type: application/json",
                "-H", "Authorization: Bearer " + rico_token(),
                "-H", "User-Agent: " + USER_AGENT,
                url,
            ]
            if body is not None:
                cmd += ["--data", json.dumps(body)]
            try:
                proc = subprocess.run(cmd, capture_output=True, text=True,
                                      timeout=CORE_TIMEOUT_SECONDS + 5)
            except Exception as exc:
                last_exc = exc
                log(f"  core {method} {path} attempt {attempt} failed: {exc}")
                if attempt < attempts:
                    time.sleep(attempt)
                continue
            if proc.returncode != 0:
                last_exc = RuntimeError(f"curl rc={proc.returncode}: {proc.stderr[:200]}")
                log(f"  core {method} {path} attempt {attempt} failed: {last_exc}")
                if attempt < attempts:
                    time.sleep(attempt)
                continue
            try:
                return json.loads(proc.stdout)
            except Exception as exc:
                last_exc = exc
                log(f"  core {method} {path} attempt {attempt} bad JSON: {exc}")
                if attempt < attempts:
                    time.sleep(attempt)
        log(f"  core {method} {path} failed after {attempts} attempts: {last_exc}")
        return None

    def append(self, event):
        """Append one event. Returns the Core response dict, or None on
        repeated failure. A response with ok:false + error 'duplicate'
        counts as already-appended (handled by the caller).
        The Core's v8_event reads the event NESTED under \"event\" with
        channel_id at the top level (the Worker's opBody convention) —
        a bare event body is rejected as \"bad message_id\"."""
        if not event.get("message_id"):
            return None
        return self._request("POST", CORE_EVENT_PATH,
                             {"channel_id": self.channel_id, "event": event})

    def wake_state(self, session_id, agent):
        """GET /core/v8/wake/state?session_id=...&agent=... Returns the
        Core response dict, or None on failure."""
        if not session_id:
            return None
        path = (f"{CORE_WAKE_STATE_PATH}?session_id={session_id}"
                f"&agent={agent}")
        return self._request("GET", path, attempts=2)


class FakeReader:
    """In-memory Discord reader for --dry-run / local tests. Holds a
    newest-first message list (Discord order) and answers --after /
    --before / --limit exactly like discord_bot.py read. A message is
    'after X' when int(id) > int(X) (snowflake order)."""

    def __init__(self, messages):
        self.messages = list(messages or [])

    def read(self, channel_id, after=None, before=None, limit=20):
        out = []
        for msg in self.messages:
            mid = str(msg.get("id", ""))
            if after and not _snowflake_after(mid, after):
                continue
            if before and not _snowflake_after(before, mid):
                continue
            out.append(msg)
            if len(out) >= limit:
                break
        return out


def _snowflake_after(a, b):
    try:
        return int(a) > int(b)
    except (TypeError, ValueError):
        return str(a) > str(b)


# ---- Ingress ----

class Ingress:
    def __init__(self, config, state_path, events_file, reader=None,
                 core=None, dry_run=False):
        self.channel_id = config["channel_id"]
        self.poll_closed = config.get("poll_seconds_closed", 5)
        self.poll_open = config.get("poll_seconds_open", 2)
        self.state_path = state_path
        self.events_file = events_file
        self.dry_run = dry_run
        # reader: callable(channel_id, after, before, limit) -> list |
        # "rate_limited". Defaults to the real Discord helper.
        self.reader = reader or (lambda ch, after=None, before=None, limit=20:
                                 discord_read(ch, after=after, before=before,
                                              limit=limit))
        self.core = core or CoreClient(config.get("core_base", MACHINE_BASE),
                                       channel_id=self.channel_id)
        self.state = load_json(state_path, {})
        self.state.setdefault("channel_id", self.channel_id)
        self.state.setdefault("last_message_id", None)
        self.state.setdefault("last_poll_at", None)
        self.state.setdefault("last_append_seq", None)
        self.state.setdefault("last_session_id", None)
        self.state.setdefault("session_open", False)
        self.state.setdefault("last_session_seen_at", 0)
        self.state.setdefault("seen_ids", [])
        self.state.setdefault("appended_count", 0)
        self.state.setdefault("duplicate_count", 0)
        self.state.setdefault("error_count", 0)
        self.state.setdefault("last_relayed_wake", None)
        self.state.setdefault("last_wake_state", None)
        self._seen = set(self.state.get("seen_ids") or [])
        self._last_relay_log_at = 0.0
        self._last_wake_err_log_at = 0.0
        self._wake_in_progress = False

    # -- state helpers --
    def _save_state(self):
        # Bounded seen-set: keep the newest 500 so the file stays small;
        # the Core's own dedup is the real backstop for older IDs.
        seen = list(self._seen)[-SEEN_IDS_CAP:]
        self._seen = set(seen)
        self.state["seen_ids"] = seen
        save_json(self.state_path, self.state)

    def _is_session_open(self):
        if not self.state.get("last_session_id"):
            return False
        if self.state.get("session_open") is False:
            return False
        seen_at = self.state.get("last_session_seen_at") or 0
        return (time.time() - seen_at) < SESSION_OPEN_WINDOW_SECONDS

    def _note_append_response(self, res):
        """Record what the Core stamped on an append: seq + session_id.
        Tolerates responses that omit either (relay just can't poll
        wake state until a session_id shows up)."""
        if not isinstance(res, dict):
            return
        if res.get("seq") is not None:
            try:
                self.state["last_append_seq"] = int(res["seq"])
            except (TypeError, ValueError):
                self.state["last_append_seq"] = res.get("seq")
        sid = res.get("session_id")
        if sid:
            self.state["last_session_id"] = sid
            self.state["last_session_seen_at"] = time.time()
            if res.get("session_open") is not None:
                self.state["session_open"] = bool(res.get("session_open"))
            else:
                self.state["session_open"] = True

    # -- append path --
    def append_one(self, msg):
        """Normalise + append one message. Returns True when the message
        is safely recorded (appended, or already known), False when the
        append failed and the caller must stop and retry next cycle
        (the watermark is NOT advanced past a failed message)."""
        mid = str(msg.get("id", ""))
        if not mid:
            return True
        if mid in self._seen:
            self.state["duplicate_count"] = self.state.get("duplicate_count", 0) + 1
            log(f"  dedup: already appended {mid} (local seen-set)")
            return True
        event = normalise_event(msg, self.channel_id)
        res = self.core.append(event)
        if res is None:
            self.state["error_count"] = self.state.get("error_count", 0) + 1
            log(f"  append FAILED (core unreachable) msg={mid}; watermark held")
            return False
        if not res.get("ok"):
            if res.get("error") == "duplicate":
                self.state["duplicate_count"] = self.state.get("duplicate_count", 0) + 1
                log(f"  append duplicate (core already has it): {mid}")
            else:
                self.state["error_count"] = self.state.get("error_count", 0) + 1
                log(f"  append FAILED msg={mid}: {res}")
                return False
        else:
            self.state["appended_count"] = self.state.get("appended_count", 0) + 1
            if res.get("duplicate"):
                self.state["duplicate_count"] = self.state.get("duplicate_count", 0) + 1
            log(f"  appended msg={mid} seq={res.get('seq')} "
                f"session={res.get('session_id')}")
        self._note_append_response(res)
        self._seen.add(mid)
        return True

    def _advance_watermark(self, mid):
        self.state["last_message_id"] = mid

    def _process_newest_first(self, msgs):
        """Process one Discord page oldest-first. Stops at the first
        failed append (watermark held there) so the next cycle retries
        from exactly that message. Returns True if the whole page was
        processed."""
        for msg in reversed(msgs):
            mid = str(msg.get("id", ""))
            if not self.append_one(msg):
                return False
            if mid:
                self._advance_watermark(mid)
        return True

    # -- backfill --
    def backfill(self):
        """On start/restart, re-read history from the last watermark and
        append anything missed. Two passes:
          1. ?after= drain: page forward from the watermark (limit 100)
             until a short page — this is the main catch-up.
          2. ?before= verification: read the newest message; if its id
             is not the watermark and not in the seen-set, drain
             backwards from it until reaching a known id — catches
             anything the forward drain missed (ordering quirk, a page
             boundary). Appends are deduped by message ID, so an
             overlap between the passes is harmless.
        No watermark at all: anchor on the newest message (v7.5
        behaviour) — do NOT replay full history on a first run."""
        watermark = self.state.get("last_message_id")
        if not watermark:
            try:
                msgs = self.reader(self.channel_id, limit=1)
            except Exception as exc:
                log(f"backfill anchor failed: {exc}")
                return
            if msgs == "rate_limited":
                log("backfill anchor rate limited; will retry next cycle")
                return
            if isinstance(msgs, list) and msgs:
                self._advance_watermark(str(msgs[0].get("id", "")))
                self._save_state()
                log(f"backfill: no watermark, anchored on {self.state['last_message_id']}")
            return
        log(f"backfill: draining from watermark {watermark}")
        after = watermark
        total = 0
        while True:
            try:
                msgs = self.reader(self.channel_id, after=after, limit=100)
            except Exception as exc:
                log(f"backfill read error: {exc}")
                break
            if msgs == "rate_limited":
                log("backfill rate limited; will retry next cycle")
                break
            if not isinstance(msgs, list) or not msgs:
                break
            if not self._process_newest_first(msgs):
                break  # append failed; watermark held, retry next cycle
            total += len(msgs)
            if len(msgs) < 100:
                break
            after = str(msgs[0].get("id", ""))  # newest on the page
        if total:
            log(f"backfill: caught up {total} message(s) after watermark")
        # Verification pass: newest message must be known by now.
        try:
            newest = self.reader(self.channel_id, limit=1)
        except Exception as exc:
            log(f"backfill verify read error: {exc}")
            self._save_state()
            return
        if newest == "rate_limited" or not isinstance(newest, list) or not newest:
            self._save_state()
            return
        newest_id = str(newest[0].get("id", ""))
        if newest_id and newest_id != self.state.get("last_message_id") \
                and newest_id not in self._seen:
            log(f"backfill verify: newest {newest_id} not covered by "
                f"forward drain; running ?before= drain")
            # Collect the missed messages first (newest-first, as the
            # pages arrive), then append them oldest-first so the Core
            # sees them in order. ?before= is exclusive, so the newest
            # message itself never appears in a before-page — seed the
            # collection with it. The watermark is set to the newest id
            # only after the whole batch is appended.
            missed = [newest[0]]
            before = newest_id
            guard = 0
            while guard < 20:  # at most 2000 messages, then stop loudly
                guard += 1
                try:
                    page = self.reader(self.channel_id, before=before, limit=100)
                except Exception as exc:
                    log(f"backfill before-drain read error: {exc}")
                    break
                if page == "rate_limited" or not isinstance(page, list) or not page:
                    break
                covered = False
                for msg in page:  # newest-first within the page
                    mid = str(msg.get("id", ""))
                    if mid in self._seen or mid == self.state.get("last_message_id"):
                        covered = True
                        break
                    missed.append(msg)
                if covered or len(page) < 100:
                    break
                before = str(page[-1].get("id", ""))  # oldest on the page
            appended_all = True
            for msg in reversed(missed):  # oldest-first
                if not self.append_one(msg):
                    appended_all = False
                    break
            if appended_all:
                self._advance_watermark(newest_id)
            log(f"backfill verify: ?before= drain done ({len(missed)} "
                f"message(s) recovered)")
        self._save_state()

    # -- wake relay (Rico only, test channel only) --
    def write_wake_event(self, session_id, wake):
        """Write ONE hook wake event for a Rico wake recorded by the Core.
        Modeled on riley_test_listener.write_handoff_event: dedup by
        event id (scan the file first), one JSON line. HARD GUARD: the
        event's channel is always TEST_CHANNEL_ID — this relay never
        writes an event for any other channel."""
        channel_id = TEST_CHANNEL_ID
        dispatched_at = wake.get("wake_dispatched_at", "")
        event_id = f"v8-wake-rico-{session_id}"
        try:
            with open(self.events_file) as f:
                for line in f:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        if json.loads(line).get("id") == event_id:
                            return None
                    except Exception:
                        continue
        except FileNotFoundError:
            pass
        event = {
            "id": event_id,
            "type": "v8_wake",
            "channel_id": channel_id,
            "agent": "rico",
            "session_id": session_id,
            "wake_id": dispatched_at,
            "wake_dispatched_at": dispatched_at,
            "wake_state": wake.get("wake_state", ""),
            # The Core wake-state response carries no triggering
            # message id (contract §1); the main agent fetches the
            # session history from the Core after waking (spec §2.4).
            "trigger_message_id": wake.get("trigger_message_id"),
            "ts": utc_now_iso(),
        }
        with open(self.events_file, "a") as f:
            f.write(json.dumps(event) + "\n")
        log(f"  wake event written: {event_id} (session {session_id})")
        return event_id

    def wake_relay(self):
        """Watch Core wake state for Rico on the last-known session and
        relay a new wake to the main agent exactly once. Never raises;
        never writes for any channel but #riley-test; never dispatches
        Riley's GitHub wake (that stays a Core-side trigger — see
        v8-build/ingress-notes.md)."""
        session_id = self.state.get("last_session_id")
        if not session_id:
            now = time.time()
            if now - self._last_relay_log_at > 60:
                self._last_relay_log_at = now
                log("  wake relay: no session_id known yet (waiting for "
                    "first append response); relay idle")
            return
        try:
            res = self.core.wake_state(session_id, "rico")
        except Exception as exc:
            log(f"  wake relay read error: {exc}")
            return
        if not res or not res.get("ok"):
            # Throttled: while the Core team is still implementing
            # /core/v8/wake/state this would otherwise spam every cycle.
            now = time.time()
            if now - self._last_wake_err_log_at > 60:
                self._last_wake_err_log_at = now
                log(f"  wake relay: wake/state returned {res} (throttled)")
            return
        wake_state = res.get("wake_state", "")
        self.state["last_wake_state"] = wake_state
        dispatched_at = res.get("wake_dispatched_at", "")
        if wake_state in WAKE_IN_PROGRESS:
            self._wake_in_progress = True
            last = self.state.get("last_relayed_wake") or {}
            if last.get("session_id") == session_id \
                    and last.get("wake_dispatched_at") == dispatched_at:
                return  # already relayed this wake
            try:
                wrote = self.write_wake_event(session_id, res)
            except Exception as exc:
                log(f"  write_wake_event error: {exc}")
                return
            if wrote:
                self.state["last_relayed_wake"] = {
                    "session_id": session_id,
                    "wake_dispatched_at": dispatched_at,
                }
                self._save_state()
        elif wake_state in ("acked", "wake_failed"):
            if self._wake_in_progress:
                log(f"  wake relay: rico wake {wake_state} "
                    f"(session {session_id}, elapsed {res.get('elapsed_s')}s)")
                self._wake_in_progress = False

    # -- main loop --
    def poll_cycle(self):
        """One poll cycle: read after the watermark, append oldest-first,
        run the wake relay, write the heartbeat. Returns the sleep
        interval for the next cycle (2 s open / 5 s closed)."""
        last_id = self.state.get("last_message_id")
        try:
            msgs = self.reader(self.channel_id, after=last_id, limit=20)
        except Exception as exc:
            log(f"read error: {exc}")
            self._heartbeat()
            return self.poll_closed
        if msgs == "rate_limited":
            log("rate limited, backing off 10s")
            self._heartbeat()
            return 10
        if not isinstance(msgs, list):
            log(f"unexpected read result: {msgs!r}")
            self._heartbeat()
            return self.poll_closed
        if msgs:
            self._process_newest_first(msgs)
        try:
            self.wake_relay()
        except Exception as exc:
            log(f"wake_relay error: {exc}")
        self._heartbeat()
        if self._is_session_open() or self._wake_in_progress:
            return self.poll_open
        return self.poll_closed

    def _heartbeat(self):
        """Own heartbeat: last_poll_at (+ counters) to the state file
        every cycle. A dead ingress is visible from this going stale."""
        self.state["last_poll_at"] = utc_now_iso()
        self.state["channel_id"] = self.channel_id
        try:
            self._save_state()
        except Exception as exc:
            log(f"heartbeat save failed: {exc}")

    def run(self, max_cycles=None):
        log(f"v8 ingress starting (TEST ROOM ONLY). channel={self.channel_id} "
            f"closed={self.poll_closed}s open={self.poll_open}s "
            f"dry_run={self.dry_run}")
        self.backfill()
        cycles = 0
        while max_cycles is None or cycles < max_cycles:
            sleep_s = self.poll_cycle()
            cycles += 1
            if max_cycles is not None and cycles >= max_cycles:
                break
            time.sleep(sleep_s)
        log(f"v8 ingress stopped after {cycles} cycle(s)")


def main():
    parser = argparse.ArgumentParser(
        description="v8 Ingress — read-only Discord listener, #riley-test only")
    parser.add_argument("--config", default=CONFIG_PATH,
                        help="config JSON path (channel_id, poll intervals, ...)")
    parser.add_argument("--state", default=STATE_PATH,
                        help="state JSON path (watermark, heartbeat, seen ids)")
    parser.add_argument("--events-file", default=None,
                        help="shared events file for the wake relay "
                             "(default: from config, else the hook default)")
    parser.add_argument("--core-base", default=None,
                        help="Core base URL override (default: from config, "
                             "else the Worker URL)")
    parser.add_argument("--dry-run", action="store_true",
                        help="local verification: use --fake-messages instead "
                             "of Discord, run --max-cycles then exit")
    parser.add_argument("--max-cycles", type=int, default=None,
                        help="stop after N poll cycles (dry-run / tests)")
    parser.add_argument("--fake-messages", default=None,
                        help="JSON file with a newest-first message list, "
                             "used as the Discord reader in --dry-run")
    args = parser.parse_args()

    config = load_json(args.config, {})
    channel_id = config.get("channel_id")
    if not channel_id:
        log(f"CONFIG MISSING: set channel_id in {args.config}; exiting.")
        return 1
    # HARD GUARD: test room only. Any other channel — including
    # #general-chat — refuses to start. Never silently re-target.
    if channel_id != TEST_CHANNEL_ID:
        log(f"REFUSED: channel {channel_id} is not #riley-test "
            f"({TEST_CHANNEL_ID}); this ingress runs test-room only.")
        return 2
    if args.core_base:
        config["core_base"] = args.core_base
    events_file = args.events_file or config.get("events_file") or EVENTS_FILE

    reader = None
    if args.dry_run:
        if not args.fake_messages:
            log("--dry-run needs --fake-messages <json file>; exiting.")
            return 1
        fake = load_json(args.fake_messages, [])
        if not isinstance(fake, list):
            log(f"--fake-messages {args.fake_messages} is not a JSON list; exiting.")
            return 1
        fake_reader = FakeReader(fake)
        reader = (lambda ch, after=None, before=None, limit=20:
                  fake_reader.read(ch, after=after, before=before, limit=limit))
        log(f"dry-run: {len(fake)} fake message(s) from {args.fake_messages}")

    ingress = Ingress(config, args.state, events_file, reader=reader,
                      dry_run=args.dry_run)
    ingress.run(max_cycles=args.max_cycles)
    return 0


if __name__ == "__main__":
    sys.exit(main())
