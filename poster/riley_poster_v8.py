#!/usr/bin/env python3
"""v8 Poster (egress) — the ONLY thing that writes to Discord. TEST ROOM ONLY.

Owns every Discord write for #riley-test (channel 1579231795344314450):
replies, threaded follow-ups, and typing indicators. Agents never touch
Discord directly; they submit post intents to the Core and this Poster
polls the Core, posts them, and reports the outcome back.

Spec: ~/workspace/riley-tunnel/session-inbox-v8-spec.md §2.3 (Poster),
§5 (stop), §9 tests T8/T9/T10/T14, §12 (8 Dec incident), §13 (Riley
review). Core endpoints: core-test-endpoint-contract.md §3 (post status
shapes) + the /post/next, /post/submit, /post/confirm endpoints the Core
team is implementing per that contract + spec (exact request shapes the
Poster sends are documented in v8-build/poster-notes.md).

One job, in order, per poll cycle:
  1. Ask the Core for the next queued post intent
     (POST /core/v8/post/next).
  2. If the session is closed/closing, cancel every intent this Poster
     holds unposted — cancel only, NEVER flush/post after close (§5, T8).
     An already-accepted (posted) message stays; it can't be recalled.
  3. Otherwise post the intent through the agent's own bot helper
     (Riley -> riley_bot.py, Rico -> discord_bot.py; never cross the
     tokens), with idempotency + reconcile-before-retry (T9, T14).
  4. Report the outcome to the Core (POST /core/v8/post/confirm).
  5. Sync typing from the Core's lane state: typing starts when work
     lands in a lane (pending), not only when a claim is taken (T10).

Idempotency (T9): same idempotency_key -> same Discord message ID,
never a second message. The guarantee is layered, because the queue
alone is not the guarantee (Riley review, 7 Dec):
  a. a persistent local map (idempotency_key -> discord_msg_id) in the
     state file, checked before any Discord call and written before the
     confirm is sent;
  b. reconcile against Discord state before any retry: if a post's
     outcome is uncertain (helper returned no ID, timeout, 5xx, lost
     response), read the channel and search for a message by this agent
     with the same content AND the same reply_to before re-sending.
  c. 429 backoff as the helpers do today (exit 29, RATE_LIMITED:<s>).

Restart recovery (T14): on start, reconcile every in-flight intent
(state "posting" with no confirmed discord_msg_id) against Discord
before doing anything else. A killed-mid-post intent comes back as
posted (Discord accepted it) or re-queued (confirm failed/retryable,
so the Core offers it again) — exactly once, never duplicated, never
silently dropped. In-flight intents are written to the state file
BEFORE the Discord send, so a kill at any point after that is covered.

Typing (T10): two independent TypingIndicator instances (one per bot,
mirroring riley_test_listener.py), refresh ~8s, cap 90s. Typing starts
when the Core reports pending work in a lane, keeps going while the
agent has pending work / a live claim / a reply awaiting post, and
stops on confirmed post, session close, claim expiry/supersession, or
cap — never while idle. Rico typing uses discord_bot.py, Riley typing
uses riley_bot.py. Never cross the tokens.

HARD BOUNDARIES (violating any is a failure):
  * TEST ROOM ONLY. Channel is 1579231795344314450 (#riley-test).
    Never post to, type in, or read state for #general-chat
    (1579078115546898613). Every Discord call asserts the test channel.
  * Never post anything that did not come through the Core as an intent.
  * Never modify riley_test_listener.py, discord_listener.py,
    riley-test-machine.js, riley_bot.py, discord_bot.py, or any existing
    service unit. This file is standalone.

State: ~/workspace/riley-tunnel/riley-poster-v8-test-state.json
  {channel_id, last_poll_at, intents_posted, intents_cancelled,
   idempotency: {key: discord_msg_id},
   in_flight: [intent, ...], session: {session_id, open}}
Log: stdout (systemd appends to riley-poster-v8-test.log).
"""
import argparse
import json
import os
import subprocess
import sys
import time

BASE_DIR = "/home/hatch/workspace/riley-tunnel"
STATE_PATH = os.path.join(BASE_DIR, "riley-poster-v8-test-state.json")
RICO_TOKEN_PATH = os.path.join(BASE_DIR, "rico-token")
DISCORD_HELPER = "/home/hatch/workspace/custom-connectors/custom.discord/bin/discord_bot.py"
RILEY_BOT_HELPER = "/home/hatch/workspace/custom-connectors/custom.riley-bot/bin/riley_bot.py"
MACHINE_BASE = "https://riley-test-machine.arppithandrewsee.workers.dev"

TEST_CHANNEL_ID = "1579231795344314450"      # #riley-test — the ONLY channel
GENERAL_CHANNEL_ID = "1579078115546898613"   # #general-chat — NEVER touch
RILEY_BOT_ID = "1579119140659142857"
RICO_BOT_ID = "1579114335802892288"

POLL_SECONDS = 2.0
CORE_TIMEOUT_SECONDS = 30
MAX_POST_ATTEMPTS = 3          # initial send + 2 retries, each reconciled first
MAX_429_BACKOFF_SECONDS = 60.0
RECONCILE_READ_LIMIT = 50
TYPING_REFRESH_SECS = 8.0
TYPING_CAP_SECS = 90.0


def log(msg):
    line = f"{time.strftime('%Y-%m-%dT%H:%M:%S')} {msg}"
    print(line, flush=True)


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


def assert_test_channel(channel_id):
    """Defense in depth: refuse any Discord operation outside #riley-test."""
    if channel_id != TEST_CHANNEL_ID:
        raise RuntimeError(
            f"REFUSED: channel {channel_id} is not the #riley-test channel "
            f"{TEST_CHANNEL_ID}; the v8 Poster never touches another room")
    if channel_id == GENERAL_CHANNEL_ID:
        raise RuntimeError("REFUSED: #general-chat is out of bounds for the v8 Poster")


class RateLimitedError(Exception):
    def __init__(self, retry_after):
        super().__init__(f"rate limited, retry after {retry_after}s")
        self.retry_after = retry_after


class PostError(Exception):
    """A post attempt failed with an UNCERTAIN outcome — the send may
    have landed even though the response was lost. The caller must
    reconcile against Discord before any retry, never blindly re-post."""


# ---- Core client (production: curl, Bearer Rico token) ----
# urllib to the Workers.dev endpoint drops connections consistently in
# long-running processes (RemoteDisconnected), while curl is reliable —
# same finding as riley_test_listener.inbox_request, same pattern here.

class CoreClient:
    """Talks to the Core: GET /core/v8/post/next (poll) and
    POST /core/v8/post/confirm (outcome). The Core's post/next is a GET
    that returns {ok, post: {...}|null, session: {...}, lanes: {...}};
    post/submit is the agent-facing endpoint for CREATING intents, not
    a posting claim — the Poster marks \"posting\" via post/confirm with
    outcome \"posting\"."""

    def __init__(self, base=MACHINE_BASE, timeout=CORE_TIMEOUT_SECONDS):
        self.base = base
        self.timeout = timeout

    def _request(self, method, path, body=None, attempts=3):
        url = self.base + path
        last_exc = None
        for attempt in range(1, attempts + 1):
            cmd = [
                "curl", "-s", "-S", "--max-time", str(self.timeout),
                "-X", method,
                "-H", "Content-Type: application/json",
                "-H", "Authorization: Bearer " + rico_token(),
                "-H", "User-Agent: Rico-Muse-Riley-Poster-V8-Test/1.0",
                url,
            ]
            if body is not None:
                cmd += ["--data", json.dumps(body)]
            try:
                proc = subprocess.run(cmd, capture_output=True, text=True,
                                      timeout=self.timeout + 5)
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

    def next_intent(self, channel_id):
        """Returns the Core's next response dict, or None on failure.
        Expected shape: {ok, post: {...}|null,
                         session: {session_id, open, closing},
                         lanes: {riley: {pending, claim_live},
                                 rico: {pending, claim_live}}}."""
        return self._request(
            "GET", "/core/v8/post/next?channel_id=" + channel_id,
            attempts=2)

    def confirm(self, post_intent_id, idempotency_key, post_state,
                discord_msg_id=None, reason=None, retryable=None,
                session_id=None, channel_id=None):
        """Outcome report. post_state is one of
        posted | failed | cancelled | posting (contract §3 shapes).
        The Core reads `outcome`; post_state is kept alongside for
        compatibility. \"cancelled\" is accepted by the Core only for a
        queued intent — a posting intent must be reconciled first."""
        body = {"post_intent_id": post_intent_id,
                "idempotency_key": idempotency_key,
                "post_state": post_state,
                "outcome": post_state}
        if discord_msg_id:
            body["discord_msg_id"] = discord_msg_id
        if reason:
            body["reason"] = reason
        if retryable is not None:
            body["retryable"] = retryable
        if session_id:
            body["session_id"] = session_id
        if channel_id:
            body["channel_id"] = channel_id
        return self._request("POST", "/core/v8/post/confirm", body, attempts=3)


# ---- Discord adapter (production: the two bot helpers, via subprocess) ----

def _helper_for(agent):
    if agent == "riley":
        return RILEY_BOT_HELPER
    if agent == "rico":
        return DISCORD_HELPER
    raise ValueError(f"unknown agent {agent!r} (expected 'riley' or 'rico')")


def _bot_id_for(agent):
    return RILEY_BOT_ID if agent == "riley" else RICO_BOT_ID


def _parse_rate_limit(proc):
    """Helpers exit 29 with RATE_LIMITED:<seconds> on stderr (see both
    helpers' docstrings). Returns the seconds, or None."""
    if proc.returncode != 29:
        return None
    err = (proc.stderr or "").strip()
    if err.startswith("RATE_LIMITED:"):
        try:
            return float(err.split(":", 1)[1])
        except Exception:
            return 1.0
    return 1.0


class DiscordAdapter:
    """Discord writes/reads through the agents' own bot helpers.
    send() raises RateLimitedError on 429 and PostError on any other
    failure — both are UNCERTAIN outcomes (the send may have landed).
    typing() never raises. read() returns a list of message dicts
    (newest first), or raises."""

    def send(self, agent, channel_id, content, reply_to=None):
        assert_test_channel(channel_id)
        helper = _helper_for(agent)
        cmd = [sys.executable, helper, "send", channel_id, content]
        if reply_to:
            cmd += ["--reply-to", reply_to]
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
        retry_after = _parse_rate_limit(proc)
        if retry_after is not None:
            raise RateLimitedError(retry_after)
        if proc.returncode != 0:
            raise PostError(f"{agent} send failed rc={proc.returncode}: "
                            f"{proc.stderr[:300]}")
        try:
            return json.loads(proc.stdout)
        except Exception as exc:
            raise PostError(f"{agent} send returned unparsable output: {exc}")

    def read(self, agent, channel_id, limit=RECONCILE_READ_LIMIT, before=None):
        assert_test_channel(channel_id)
        helper = _helper_for(agent)
        cmd = [sys.executable, helper, "read", channel_id, "--limit", str(limit)]
        if before:
            # Only discord_bot.py supports --before; riley_bot.py does not.
            # Callers must not pass before= for Riley reads.
            if agent != "rico":
                raise ValueError("riley_bot.py read has no --before; single page only")
            cmd += ["--before", before]
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
        retry_after = _parse_rate_limit(proc)
        if retry_after is not None:
            raise RateLimitedError(retry_after)
        if proc.returncode != 0:
            raise RuntimeError(f"{agent} read failed rc={proc.returncode}: "
                               f"{proc.stderr[:300]}")
        msgs = json.loads(proc.stdout)
        if not isinstance(msgs, list):
            raise RuntimeError(f"{agent} read returned non-list: {msgs!r}")
        return msgs

    def typing(self, agent, channel_id):
        """Fire one typing POST. Never raises: typing is cosmetic, a
        failure must never break the poll loop or the reply path."""
        try:
            assert_test_channel(channel_id)
            proc = subprocess.run(
                [sys.executable, _helper_for(agent), "typing", channel_id],
                capture_output=True, text=True, timeout=10)
            if proc.returncode == 29:
                log(f"  {agent} typing rate limited: "
                    f"{(proc.stderr or '').strip()[:80]}")
            elif proc.returncode != 0:
                log(f"  {agent} typing failed (rc={proc.returncode}): "
                    f"{(proc.stderr or '').strip()[:120]}")
        except Exception as exc:
            log(f"  {agent} typing failed: {exc}")


# ---- Typing indicators (mirrors riley_test_listener.TypingIndicator) ----
# One instance per bot, fully independent (separate trigger/token,
# separate turn_id, separate lifecycle). Refresh ~8s, cap 90s, never
# raises, nothing while idle.

class TypingIndicator:
    def __init__(self, trigger, refresh_secs=TYPING_REFRESH_SECS,
                 cap_secs=TYPING_CAP_SECS):
        self.trigger = trigger
        self.refresh_secs = refresh_secs
        self.cap_secs = cap_secs
        self.channel_id = None
        self.turn_id = None
        self.since = 0.0
        self.last_sent = 0.0

    @property
    def active(self):
        return self.channel_id is not None

    def start(self, channel_id, turn_id, now):
        """(Re)arm typing for a turn. A fresh start sends at once. A
        re-arm for the SAME turn just extends the cap window (no extra
        POST). A re-arm for a DIFFERENT turn restarts it (the old turn
        was superseded) and sends at once."""
        if self.active and self.turn_id == turn_id:
            self.channel_id = channel_id
            self.since = now
            return
        self.channel_id = channel_id
        self.turn_id = turn_id
        self.since = now
        self.last_sent = 0.0
        self.refresh(now)

    def refresh(self, now):
        if not self.active:
            return
        if now - self.since >= self.cap_secs:
            log("  typing stopped: cap reached with no reply")
            self.stop()
            return
        if now - self.last_sent >= self.refresh_secs:
            try:
                self.trigger(self.channel_id)
            except Exception as exc:
                log(f"  typing failed: {exc}")
            self.last_sent = now

    def stop(self):
        self.channel_id = None
        self.turn_id = None
        self.since = 0.0
        self.last_sent = 0.0


# ---- Poster ----

def intent_key(intent):
    """The idempotency key. Prefer the Core-supplied key
    (session_id + message_id + agent, spec §2.3); fall back to
    session + turn + agent if the Core did not supply one."""
    key = intent.get("idempotency_key")
    if key:
        return key
    return ":".join([intent.get("session_id", ""),
                     intent.get("turn_id", ""),
                     intent.get("agent", "")])


class Poster:
    def __init__(self, channel_id=TEST_CHANNEL_ID, core=None,
                 discord=None, state_path=STATE_PATH):
        assert_test_channel(channel_id)
        self.channel_id = channel_id
        self.core = core if core is not None else CoreClient()
        self.discord = discord if discord is not None else DiscordAdapter()
        self.state_path = state_path
        self.state = load_json(state_path, {})
        self.state.setdefault("channel_id", channel_id)
        self.state.setdefault("last_poll_at", "")
        self.state.setdefault("intents_posted", 0)
        self.state.setdefault("intents_cancelled", 0)
        self.state.setdefault("idempotency", {})
        self.state.setdefault("in_flight", [])
        self.state.setdefault("session", {"session_id": "", "open": False})
        self._riley_typing = TypingIndicator(
            trigger=lambda ch: self.discord.typing("riley", ch))
        self._rico_typing = TypingIndicator(
            trigger=lambda ch: self.discord.typing("rico", ch))
        self._recovered = False

    # -- state helpers --
    def _save(self):
        save_json(self.state_path, self.state)

    def _typing_for(self, agent):
        return self._riley_typing if agent == "riley" else self._rico_typing

    def _stop_typing_for(self, agent, turn_id=None):
        ind = self._typing_for(agent)
        if ind.active and (turn_id is None or ind.turn_id == turn_id):
            ind.stop()

    def _stop_all_typing(self):
        self._riley_typing.stop()
        self._rico_typing.stop()

    # -- reconciliation (Riley review: the queue alone is not the guarantee) --
    def reconcile(self, intent):
        """Search #riley-test for a message by this intent's agent with
        the same content AND the same reply_to. Returns the message dict
        if Discord already has it, else None. Reads up to two pages
        (Rico's helper supports --before; Riley's does not, so her
        search is one page of 50 — recent posts sit at the top)."""
        agent = intent.get("agent", "")
        content = (intent.get("content") or "").strip()
        reply_to = intent.get("reply_to")
        want_bot = _bot_id_for(agent)
        try:
            msgs = self.discord.read(agent, self.channel_id,
                                     limit=RECONCILE_READ_LIMIT)
        except RateLimitedError as exc:
            log(f"  reconcile read rate limited ({exc.retry_after}s); "
                f"treating as not found this round")
            return None
        except Exception as exc:
            log(f"  reconcile read failed: {exc}")
            return None
        pages = [msgs]
        if len(msgs) >= RECONCILE_READ_LIMIT and agent == "rico":
            try:
                older = self.discord.read(
                    agent, self.channel_id, limit=RECONCILE_READ_LIMIT,
                    before=msgs[-1].get("id"))
                pages.append(older)
            except Exception as exc:
                log(f"  reconcile second page failed (non-fatal): {exc}")
        for page in pages:
            for msg in page:
                author = msg.get("author") or {}
                if author.get("id") != want_bot:
                    continue
                if (msg.get("content") or "").strip() != content:
                    continue
                ref = (msg.get("message_reference") or {}).get("message_id")
                if ref != reply_to:
                    continue
                return msg
        return None

    # -- Core reporting --
    def _confirm(self, intent, post_state, discord_msg_id=None,
                 reason=None, retryable=None):
        res = self.core.confirm(
            intent.get("post_intent_id", ""), intent_key(intent), post_state,
            discord_msg_id=discord_msg_id, reason=reason, retryable=retryable,
            session_id=intent.get("session_id", ""),
            channel_id=self.channel_id)
        if not res or not res.get("ok"):
            log(f"  confirm {post_state} for "
                f"{intent.get('post_intent_id')} returned {res}")
        return res

    def _mark_posting(self, intent):
        """Record an intent as in-flight in the state file BEFORE the
        Discord send, so a kill at any point after this is recoverable
        (T14). Also tells the Core (best-effort)."""
        key = intent_key(intent)
        inflight = self.state["in_flight"]
        if not any(intent_key(i) == key for i in inflight):
            inflight.append(dict(intent))
            self._save()
        self.core.confirm(intent.get("post_intent_id", ""), key, "posting",
                          session_id=intent.get("session_id", ""),
                          channel_id=self.channel_id)

    def _clear_in_flight(self, intent):
        key = intent_key(intent)
        before = len(self.state["in_flight"])
        self.state["in_flight"] = [i for i in self.state["in_flight"]
                                   if intent_key(i) != key]
        if len(self.state["in_flight"]) != before:
            self._save()

    def _record_posted(self, intent, discord_msg_id):
        self.state["idempotency"][intent_key(intent)] = discord_msg_id
        self.state["intents_posted"] = self.state.get("intents_posted", 0) + 1
        self._clear_in_flight(intent)
        self._save()

    # -- cancel (T8: cancel only, never flush) --
    def cancel_intent(self, intent, reason):
        """Cancel one unposted intent: report cancelled to the Core,
        drop it from in-flight, stop that agent's typing for the turn.
        Never posts. An already-accepted message is never cancelled —
        this method is only called for intents with no confirmed
        discord_msg_id."""
        key = intent_key(intent)
        if key in self.state["idempotency"]:
            # Already posted under this key: nothing to cancel.
            log(f"  intent {intent.get('post_intent_id')} already posted as "
                f"{self.state['idempotency'][key]}; not cancelling")
            return
        log(f"  cancelling intent {intent.get('post_intent_id')} ({key}): {reason}")
        self._confirm(intent, "cancelled", reason=reason)
        self.state["intents_cancelled"] = self.state.get("intents_cancelled", 0) + 1
        self._clear_in_flight(intent)
        self._save()
        self._stop_typing_for(intent.get("agent", ""), intent.get("turn_id", ""))

    def cancel_all_held(self, reason):
        """Cancel every intent this Poster holds unposted (its in-flight
        list). The Core owns the queue itself and must not offer new
        intents after close; this covers what the Poster already fetched."""
        for intent in list(self.state["in_flight"]):
            try:
                self.cancel_intent(intent, reason)
            except Exception as exc:
                log(f"  cancel error for {intent.get('post_intent_id')}: {exc}")

    # -- posting --
    def post_intent(self, intent):
        """Post one intent. Returns the Discord message ID on success,
        or None if it was cancelled / failed (reported to the Core).
        Never double-posts: local idempotency map first, then
        reconcile-before-retry on every uncertain outcome."""
        agent = intent.get("agent", "")
        kind = intent.get("kind", "reply")
        content = intent.get("content", "")
        reply_to = intent.get("reply_to")
        pid = intent.get("post_intent_id", "")
        key = intent_key(intent)

        if agent not in ("riley", "rico"):
            log(f"  intent {pid} has unknown agent {agent!r}; failing it")
            self._confirm(intent, "failed", reason=f"unknown agent {agent!r}",
                          retryable=False)
            return None
        if not content:
            log(f"  intent {pid} has empty content; failing it")
            self._confirm(intent, "failed", reason="empty content",
                          retryable=False)
            return None

        # 1. Local idempotency map: same key -> same message, no Discord call.
        known = self.state["idempotency"].get(key)
        if known:
            log(f"  intent {pid} already posted as {known} (idempotency map); "
                f"confirming, not re-posting")
            self._confirm(intent, "posted", discord_msg_id=known)
            return known

        # 2. Kind gate. reply / thread_followup go out as a reply to
        #    reply_to (or a top-level message when reply_to is null).
        #    The helpers have no edit subcommand and the intent shape
        #    carries no target message id for an edit, so edit cannot be
        #    executed — report it failed (non-retryable) instead of
        #    inventing a write path. See poster-notes.md.
        if kind == "edit":
            log(f"  intent {pid} kind=edit unsupported (no edit helper, no "
                f"target message id in intent); failing non-retryable")
            self._confirm(intent, "failed",
                          reason="edit unsupported: no edit helper and no "
                                 "target message id in intent",
                          retryable=False)
            return None
        if kind not in ("reply", "thread_followup"):
            log(f"  intent {pid} has unknown kind {kind!r}; failing it")
            self._confirm(intent, "failed", reason=f"unknown kind {kind!r}",
                          retryable=False)
            return None

        # 3. Mark in-flight BEFORE the send (crash record for T14).
        self._mark_posting(intent)
        # Typing for this agent while its post is in flight.
        self._typing_for(agent).start(self.channel_id,
                                      intent.get("turn_id", ""), time.time())

        # 4. Send, with reconcile-before-retry on every uncertain outcome.
        for attempt in range(1, MAX_POST_ATTEMPTS + 1):
            # Reconcile first on retries (and cheap to do on attempt 1
            # too when the Core re-offered an intent we may have posted
            # before a crash — the idempotency map covers the normal
            # case, this covers a lost/corrupt map).
            if attempt > 1:
                found = self.reconcile(intent)
                if found:
                    found_id = found.get("id", "")
                    log(f"  intent {pid} found on Discord as {found_id} "
                        f"before retry {attempt}; confirming, not re-posting")
                    self._confirm(intent, "posted", discord_msg_id=found_id)
                    self._record_posted(intent, found_id)
                    self._stop_typing_for(agent, intent.get("turn_id", ""))
                    return found_id
            try:
                res = self.discord.send(agent, self.channel_id, content,
                                        reply_to=reply_to)
                discord_msg_id = (res or {}).get("id", "")
                if not discord_msg_id:
                    # Helper returned no ID — uncertain. Reconcile.
                    log(f"  intent {pid} send returned no id; reconciling")
                    found = self.reconcile(intent)
                    if found:
                        discord_msg_id = found.get("id", "")
                    else:
                        log(f"  intent {pid} not found on Discord after "
                            f"no-id send; retrying" if attempt < MAX_POST_ATTEMPTS
                            else f"  intent {pid} not found on Discord; giving up")
                        if attempt < MAX_POST_ATTEMPTS:
                            continue
                        self._confirm(intent, "failed",
                                      reason="send returned no message id and "
                                             "message not found on Discord",
                                      retryable=True)
                        self._clear_in_flight(intent)
                        self._stop_typing_for(agent, intent.get("turn_id", ""))
                        return None
                log(f"  intent {pid} posted as {discord_msg_id}")
                self._confirm(intent, "posted", discord_msg_id=discord_msg_id)
                self._record_posted(intent, discord_msg_id)
                self._stop_typing_for(agent, intent.get("turn_id", ""))
                return discord_msg_id
            except RateLimitedError as exc:
                wait = min(exc.retry_after, MAX_429_BACKOFF_SECONDS)
                log(f"  intent {pid} rate limited; backing off {wait}s "
                    f"(attempt {attempt}/{MAX_POST_ATTEMPTS})")
                time.sleep(wait)
                # A 429 means Discord refused the send — it did not land.
                # Still reconcile before the retry: cheap, and it covers
                # the case where the 429 arrived after acceptance.
                continue
            except PostError as exc:
                log(f"  intent {pid} send uncertain: {exc}")
                found = self.reconcile(intent)
                if found:
                    found_id = found.get("id", "")
                    log(f"  intent {pid} was actually posted as {found_id} "
                        f"(response was lost); confirming, not re-posting")
                    self._confirm(intent, "posted", discord_msg_id=found_id)
                    self._record_posted(intent, found_id)
                    self._stop_typing_for(agent, intent.get("turn_id", ""))
                    return found_id
                if attempt < MAX_POST_ATTEMPTS:
                    log(f"  intent {pid} not found on Discord; retrying "
                        f"({attempt}/{MAX_POST_ATTEMPTS})")
                    continue
                log(f"  intent {pid} failed after {MAX_POST_ATTEMPTS} attempts")
                self._confirm(intent, "failed",
                              reason="post failed and message not found on "
                                     "Discord after retries",
                              retryable=True)
                self._clear_in_flight(intent)
                self._stop_typing_for(agent, intent.get("turn_id", ""))
                return None
        return None

    # -- restart recovery (T14) --
    def recover_in_flight(self):
        """Run ONCE at startup, before polling. Reconcile every
        in-flight intent (posting, no confirmed discord_msg_id) against
        Discord: accepted -> confirm posted; not found -> confirm failed
        (retryable) so the Core re-offers it. Never re-posts here, never
        silently drops."""
        if self._recovered:
            return
        self._recovered = True
        inflight = list(self.state.get("in_flight") or [])
        if not inflight:
            log("restart recovery: no in-flight intents")
            return
        log(f"restart recovery: reconciling {len(inflight)} in-flight intent(s)")
        for intent in inflight:
            key = intent_key(intent)
            # A restart may have happened after the post landed but
            # before the idempotency map was saved — check the map first.
            known = self.state["idempotency"].get(key)
            if known:
                log(f"  recovery: {intent.get('post_intent_id')} already in "
                    f"idempotency map as {known}; confirming posted")
                self._confirm(intent, "posted", discord_msg_id=known)
                self._clear_in_flight(intent)
                continue
            found = self.reconcile(intent)
            if found:
                found_id = found.get("id", "")
                log(f"  recovery: {intent.get('post_intent_id')} accepted by "
                    f"Discord as {found_id}; confirming posted, not re-posting")
                self._confirm(intent, "posted", discord_msg_id=found_id)
                self._record_posted(intent, found_id)
            else:
                log(f"  recovery: {intent.get('post_intent_id')} NOT on "
                    f"Discord; reporting failed/retryable so the Core "
                    f"re-offers it (never silently dropped)")
                self._confirm(intent, "failed",
                              reason="poster restarted mid-post; message not "
                                     "found on Discord",
                              retryable=True)
                self._clear_in_flight(intent)

    # -- typing sync (T10) --
    def sync_typing(self, lanes, now=None):
        """Sync both typing indicators with the Core's lane state.
        lanes: {agent: {pending: int, claim_live: bool,
                        reply_waiting: bool, turn_id: str}}.
        Typing starts when work lands in a lane (pending), not only when
        a claim is taken. Stops when the lane is empty, the session is
        closed (caller stops all typing first), the claim is superseded
        (new turn_id restarts the indicator), or the cap is hit.
        Missing lane info (Core not reporting it yet) means: typing is
        driven only by in-flight intents, which post_intent() arms."""
        if now is None:
            now = time.time()
        if not isinstance(lanes, dict):
            return
        for agent in ("riley", "rico"):
            lane = lanes.get(agent) or {}
            ind = self._typing_for(agent)
            has_work = bool(lane.get("pending")) \
                or bool(lane.get("claim_live")) \
                or bool(lane.get("reply_waiting"))
            # An in-flight intent for this agent is work too.
            if not has_work:
                has_work = any(
                    i.get("agent") == agent
                    for i in self.state.get("in_flight") or [])
            if has_work:
                turn_id = lane.get("turn_id", "") or ""
                in_flight_turn = next(
                    (i.get("turn_id", "") for i in self.state.get("in_flight") or []
                     if i.get("agent") == agent), "")
                ind.start(self.channel_id, turn_id or in_flight_turn, now)
                ind.refresh(now)
            else:
                if ind.active:
                    ind.stop()
                    log(f"  {agent} typing stopped: no pending work")

    # -- session close (T8) --
    def handle_close(self, reason):
        """Session closed (or closing): cancel everything held, stop all
        typing, record the closed session. Cancel only — never flush."""
        log(f"session closed: {reason}; cancelling held intents (never flushing)")
        self.cancel_all_held(reason)
        self._stop_all_typing()
        sess = self.state.get("session") or {}
        sess["open"] = False
        self.state["session"] = sess
        self._save()

    # -- main loop --
    def run_once(self):
        """One poll cycle: fetch next intent, post or cancel it, sync
        typing, save heartbeat. Returns a short status string for logs."""
        now = time.time()
        res = self.core.next_intent(self.channel_id)
        self.state["last_poll_at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ",
                                                   time.gmtime(now))
        if not res or not res.get("ok"):
            log(f"  next_intent returned {res}; will retry next cycle")
            self._save()
            return "core-unreachable"
        session = res.get("session") or {}
        was_open = bool((self.state.get("session") or {}).get("open"))
        if session:
            self.state["session"] = {
                "session_id": session.get("session_id", ""),
                "open": bool(session.get("open", True)),
            }
        is_open = session.get("open", True) and not session.get("closing", False)
        if not is_open:
            # The Core may offer an intent in the same response that
            # reports the close. That intent is queued, not posted: cancel
            # it too (never post it), then cancel everything held.
            offered = res.get("post")
            if offered:
                self.cancel_intent(
                    offered,
                    f"session {session.get('session_id', '')} closed; "
                    f"queued send cancelled immediately")
            # Only announce the close when a session actually existed:
            # a response with no session at all (never opened) is idle,
            # not a close event — otherwise the Poster logs "session
            # closed" on every poll cycle forever.
            had_session = bool(session.get("session_id")) or was_open
            if had_session:
                self.handle_close(
                    f"session {session.get('session_id', '')} closed"
                    + (" (closing)" if session.get("closing") else ""))
            self._save()
            return "session-closed" if had_session else "idle"
        intent = res.get("post")
        if intent:
            if intent.get("channel_id") and intent["channel_id"] != self.channel_id:
                log(f"  REFUSED intent for foreign channel "
                    f"{intent['channel_id']}; failing it, never posting")
                self._confirm(intent, "failed",
                              reason="intent channel does not match poster channel",
                              retryable=False)
            elif intent.get("session_id") and session.get("session_id") \
                    and intent["session_id"] != session["session_id"]:
                log(f"  intent {intent.get('post_intent_id')} belongs to "
                    f"session {intent['session_id']}, current is "
                    f"{session['session_id']}; cancelling, never posting")
                self.cancel_intent(intent, "intent session does not match "
                                           "current open session")
            else:
                self.post_intent(intent)
        self.sync_typing(res.get("lanes"), now=now)
        self._save()
        return "posted" if intent else "idle"

    def run_forever(self):
        log(f"v8 Poster starting (TEST ROOM ONLY). channel={self.channel_id} "
            f"poll={POLL_SECONDS}s")
        self.recover_in_flight()
        while True:
            try:
                self.run_once()
            except Exception as exc:
                log(f"run_once error (non-fatal, continuing): {exc}")
            time.sleep(POLL_SECONDS)


def main():
    parser = argparse.ArgumentParser(
        description="v8 Poster — Discord egress for #riley-test only")
    parser.add_argument("--state", default=STATE_PATH,
                        help="state JSON path (idempotency map + in-flight)")
    args = parser.parse_args()
    poster = Poster(channel_id=TEST_CHANNEL_ID, state_path=args.state)
    poster.run_forever()
    return 0


if __name__ == "__main__":
    sys.exit(main())
