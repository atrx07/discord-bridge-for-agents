#!/usr/bin/env python3
"""Rico's v8 Core client (CLI) — TEST ROOM ONLY (#riley-test).

One job: let Rico (the main agent) talk to the v8 Core
(https://riley-test-machine.arppithandrewsee.workers.dev) with Bearer
auth, one subcommand per Core route, printing the Core's JSON response.

  * Auth: Bearer RICO_TOKEN, read at runtime from
    ~/workspace/riley-tunnel/rico-token (or --token-file). The token is
    NEVER printed, logged, or embedded in any file. curl is used, not
    urllib — urllib drops connections to Workers.dev in long-running
    processes (same pattern as riley_ingress_v8.py).
  * Scope guard: refuses any channel other than #riley-test
    (1579231795344314450) with exit 2, before any network call.
    #general-chat (1579078115546898613) is never touched.

TURN-REPLY ROUTE — READ THIS BEFORE "FIXING" IT
-----------------------------------------------
There is NO Bearer turn_reply route on the real Core, and Rico cannot
use the v7.5 one:

  * POST /machine action=turn_reply is signed Ed25519 ONLY
    (kid riley-pilot-01, v7.3 canonical UNCHANGED — see
    core-test-endpoint-contract.md §5 and riley-test-machine.js
    /machine handler). Riley signs it; Rico has no signing key and
    /machine has no Bearer path. Rico calling it is impossible, not
    just unauthenticated.
  * There is no POST /core/v8/turn-reply route in the Worker.
    V8_POST_SUBS is: wake/ack, wake/resolve, wake/dispatch,
    wake/note-dispatch, intent, event, post/submit, post/confirm,
    post/retry, close, close/ack, session/close-ack, session/open,
    claim, claim/reclaim, claim/heartbeat, claim/progress,
    claim/confirm, presence, watchdog. (A sibling test stub,
    v8_core_stub.py, implements /core/v8/turn-reply for Riley's
    signed client — that route does not exist on the real Worker.)

Rico's v8 turned-reply flow is therefore three Core calls, and this
CLI's `turn-reply` performs the middle one:

  1. claim            POST /core/v8/claim
                      binds the explicit covered_msg_ids + lease (60 s)
                      + progress deadline (300 s, Worker value).
  2. turn-reply      POST /core/v8/post/submit  (this subcommand)
                      turn_id MUST be "" (the Worker rejects a set
                      turn_id: "turn_reply owns turned replies").
                      Carries covered_msg_ids (stored on the intent),
                      message_id = first sorted covered ID, and
                      idempotency_key = session:first-covered:agent.
                      Returns post_intent_id + post_state "queued".
                      A reply counts as DELIVERED only when
                      post-status reads "posted" with a real
                      discord_msg_id — queued/posting is not delivered.
  3. claim-confirm   POST /core/v8/claim/confirm
                      binds the posted discord_msg_id to EXACTLY the
                      covered IDs listed (T15: IDs outside the claim
                      are never credited; unlisted covered IDs go back
                      to pending). This is the step that replaces the
                      v7.5 turn_reply's signed covered-IDs binding.

`--generation` is accepted by turn-reply for the caller's records and
sent in the body, but the v8 Core does not store or return it: v8
claims carry no generation field (the DO's v8_claim response is
claim_id / lease_until / progress_deadline_at / rewake). The explicit
covered-IDs list is the v8 replacement for the v7.5 generation binding.

STOP-MID-THINK (spec §5, T8): turn-reply first reads session-state.
If a close is in progress, it REFUSES (exit 3, nothing submitted,
draft discarded) — a post must never land after `stop`.

Subcommands (11 required + 3 extras the loop needs):
  wake-ack, wake-state, history, claim, heartbeat, progress,
  turn-reply, post-status, session-state, close-ack, intent,
  + claim-confirm, post-submit, reclaim.

Exit codes: 0 ok, 1 Core/transport error (Core JSON still printed),
2 channel-guard refusal, 3 close-in-progress refusal (turn-reply).
"""
import argparse
import json
import os
import subprocess
import sys

BASE_DIR = "/home/hatch/workspace/riley-tunnel"
TEST_CHANNEL_ID = "1579231795344314450"      # #riley-test — the ONLY channel
GENERAL_CHANNEL_ID = "1579078115546898613"   # #general-chat — NEVER touched
DEFAULT_CORE_BASE = "https://riley-test-machine.arppithandrewsee.workers.dev"
DEFAULT_TOKEN_FILE = os.path.join(BASE_DIR, "rico-token")
USER_AGENT = "Rico-Muse-Rico-V8/1.0"
CORE_TIMEOUT_SECONDS = 30
AGENT = "rico"

# Paths the CLI calls (all under /core/v8/, plus history). turn-reply
# deliberately maps to post/submit — see the module docstring: there is
# no Bearer turn_reply route on the real Core.
P_WAKE_ACK = "/core/v8/wake/ack"
P_WAKE_STATE = "/core/v8/wake/state"
P_INTENT = "/core/v8/intent"
P_POST_SUBMIT = "/core/v8/post/submit"
P_POST_STATUS = "/core/v8/post/status"
P_SESSION_STATE = "/core/v8/session/state"
P_CLOSE_ACK = "/core/v8/session/close-ack"
P_CLAIM = "/core/v8/claim"
P_CLAIM_RECLAIM = "/core/v8/claim/reclaim"
P_CLAIM_HEARTBEAT = "/core/v8/claim/heartbeat"
P_CLAIM_PROGRESS = "/core/v8/claim/progress"
P_CLAIM_CONFIRM = "/core/v8/claim/confirm"


def _redact(text):
    """Defensive: the token must never appear in output. curl stderr
    never contains it, but redact anything shaped like a Bearer value
    before printing diagnostics."""
    if "Bearer " in text:
        import re
        return re.sub(r"Bearer \S+", "Bearer [REDACTED]", text)
    return text


def load_token(token_file):
    try:
        with open(token_file) as f:
            token = f.read().strip()
    except OSError as exc:
        print(json.dumps({"ok": False, "error": "no_token",
                          "reason": f"cannot read token file: {exc}"}))
        return None
    if not token:
        print(json.dumps({"ok": False, "error": "no_token",
                          "reason": "token file is empty"}))
        return None
    return token


class CoreClient:
    """Bearer Core calls via curl. Prints nothing itself; returns the
    parsed Core JSON dict (or an ok:false dict on transport failure)."""

    def __init__(self, base, token, channel_id):
        self.base = base.rstrip("/")
        self.token = token
        self.channel_id = channel_id

    def _request(self, method, path, body=None, attempts=3):
        url = self.base + path
        last_err = None
        for attempt in range(1, attempts + 1):
            cmd = ["curl", "-s", "-S", "--max-time", str(CORE_TIMEOUT_SECONDS),
                   "-X", method,
                   "-H", "Content-Type: application/json",
                   "-H", "Authorization: Bearer " + self.token,
                   "-H", "User-Agent: " + USER_AGENT,
                   url]
            if body is not None:
                cmd += ["--data", json.dumps(body)]
            try:
                proc = subprocess.run(cmd, capture_output=True, text=True,
                                      timeout=CORE_TIMEOUT_SECONDS + 5)
            except Exception as exc:  # noqa: BLE001 — curl/spawn failure
                last_err = str(exc)
                continue
            if proc.returncode != 0:
                last_err = _redact(proc.stderr.strip()[:300]) or \
                    f"curl rc={proc.returncode}"
                continue
            try:
                return json.loads(proc.stdout)
            except Exception:  # noqa: BLE001 — non-JSON body
                last_err = "Core returned non-JSON: " + \
                    _redact(proc.stdout.strip()[:300])
                continue
        return {"ok": False, "error": "core_unreachable",
                "reason": last_err or "curl failed"}

    def get(self, path):
        return self._request("GET", path)

    def post(self, path, body):
        return self._request("POST", path, body)


def _covered(value):
    """--covered-ids takes a comma-separated list; sorted, deduped,
    exactly as the Core sorts covered IDs for binding."""
    ids = [x.strip() for x in (value or "").split(",") if x.strip()]
    return sorted(set(ids))


def _print_and_exit(res):
    print(json.dumps(res, indent=2))
    return 0 if res.get("ok") else 1


# ---- subcommands (each returns an exit code) ----

def cmd_wake_ack(cli, args):
    return _print_and_exit(cli.post(P_WAKE_ACK, {
        "session_id": args.session, "agent": args.agent,
        "wake_id": args.wake_id, "channel_id": cli.channel_id}))


def cmd_wake_state(cli, args):
    path = (f"{P_WAKE_STATE}?session_id={args.session}"
            f"&agent={args.agent}")
    if args.wake_id:
        path += f"&wake_id={args.wake_id}"
    return _print_and_exit(cli.get(path))


def cmd_history(cli, args):
    path = (f"/session/{args.session}/history"
            f"?after_seq={args.after_seq}&limit={args.limit}")
    return _print_and_exit(cli.get(path))


def cmd_claim(cli, args):
    covered = _covered(args.covered_ids)
    if not covered:
        print(json.dumps({"ok": False, "error": "bad_covered_ids",
                          "reason": "--covered-ids needs at least one "
                          "message ID"}))
        return 1
    return _print_and_exit(cli.post(P_CLAIM, {
        "session_id": args.session, "agent": args.agent,
        "covered_msg_ids": covered, "channel_id": cli.channel_id}))


def cmd_reclaim(cli, args):
    covered = _covered(args.covered_ids)
    if not covered:
        print(json.dumps({"ok": False, "error": "bad_covered_ids",
                          "reason": "--covered-ids needs at least one "
                          "message ID"}))
        return 1
    return _print_and_exit(cli.post(P_CLAIM_RECLAIM, {
        "session_id": args.session, "agent": args.agent,
        "covered_msg_ids": covered,
        "previous_claim_id": args.previous_claim_id,
        "channel_id": cli.channel_id}))


def cmd_heartbeat(cli, args):
    return _print_and_exit(cli.post(P_CLAIM_HEARTBEAT, {
        "claim_id": args.claim_id, "agent": args.agent,
        "channel_id": cli.channel_id}))


def cmd_progress(cli, args):
    return _print_and_exit(cli.post(P_CLAIM_PROGRESS, {
        "claim_id": args.claim_id, "agent": args.agent,
        "channel_id": cli.channel_id}))


def cmd_claim_confirm(cli, args):
    covered = _covered(args.covered_ids)
    if not covered:
        print(json.dumps({"ok": False, "error": "bad_covered_ids",
                          "reason": "--covered-ids needs at least one "
                          "message ID"}))
        return 1
    return _print_and_exit(cli.post(P_CLAIM_CONFIRM, {
        "claim_id": args.claim_id, "covered_msg_ids": covered,
        "discord_msg_id": args.discord_msg_id, "agent": args.agent,
        "channel_id": cli.channel_id}))


def cmd_post_submit(cli, args):
    key = f"{args.session}:{args.message_id}:{args.agent}"
    body = {"session_id": args.session, "agent": args.agent,
            "message_id": args.message_id, "turn_id": "",
            "content": args.text, "kind": args.kind,
            "reply_to": args.reply_to or None,
            "idempotency_key": key, "channel_id": cli.channel_id}
    if args.covered_ids:
        body["covered_msg_ids"] = _covered(args.covered_ids)
    return _print_and_exit(cli.post(P_POST_SUBMIT, body))


def cmd_turn_reply(cli, args):
    """Rico's v8 turned reply: stop-guard, then post/submit.

    The stop guard is client-side enforcement of spec §5/T8: read
    session-state first; a close in progress means the draft is
    discarded and NOTHING is submitted (exit 3)."""
    covered = _covered(args.covered_ids)
    if not covered:
        print(json.dumps({"ok": False, "error": "bad_covered_ids",
                          "reason": "--covered-ids needs at least one "
                          "message ID"}))
        return 1
    state = cli.get(f"{P_SESSION_STATE}?session_id={args.session}")
    if not state.get("ok"):
        print(json.dumps({"ok": False, "error": "state_check_failed",
                          "reason": "turn-reply refused: could not read "
                          "session state before submitting",
                          "state_response": state}))
        return 1
    close = state.get("close")
    if close is not None:
        print(json.dumps({
            "ok": False, "error": "close_in_progress",
            "reason": "session is closing/closed; draft discarded, "
            "nothing submitted (spec §5: stop cancels, never flushes)",
            "session_id": args.session,
            "close_id": close.get("close_id"),
            "close_state": close.get("close_state")}))
        return 3
    first = covered[0]
    body = {"session_id": args.session, "agent": args.agent,
            "message_id": first, "turn_id": "",
            "content": args.text, "kind": "reply",
            "reply_to": args.reply_to or covered[-1],
            "idempotency_key": f"{args.session}:{first}:{args.agent}",
            "covered_msg_ids": covered,
            "claim_id": args.claim_id,
            "channel_id": cli.channel_id}
    if args.generation is not None:
        # Sent for the caller's records only: the v8 Core does not
        # store or return generation (see module docstring).
        body["generation"] = args.generation
    return _print_and_exit(cli.post(P_POST_SUBMIT, body))


def cmd_post_status(cli, args):
    return _print_and_exit(cli.get(
        f"{P_POST_STATUS}?post_intent_id={args.post_intent_id}"))


def cmd_session_state(cli, args):
    return _print_and_exit(cli.get(
        f"{P_SESSION_STATE}?session_id={args.session}"))


def cmd_close_ack(cli, args):
    return _print_and_exit(cli.post(P_CLOSE_ACK, {
        "session_id": args.session, "agent": args.agent,
        "close_id": args.close_id, "channel_id": cli.channel_id}))


def cmd_intent(cli, args):
    if args.verdict not in ("reply", "opinion", "silent", "defer", "summon"):
        print(json.dumps({"ok": False, "error": "bad_verdict",
                          "reason": "verdict must be reply|opinion|silent|"
                          "defer|summon"}))
        return 1
    if args.verdict == "summon" and (not args.summon_target
                                     or not args.summon_reason):
        print(json.dumps({"ok": False, "error": "bad_summon",
                          "reason": "summon needs --summon-target and "
                          "--summon-reason"}))
        return 1
    body = {"session_id": args.session, "agent": args.agent,
            "message_id": args.message_id, "verdict": args.verdict,
            "reply_to": args.reply_to or "",
            "summon_target": args.summon_target or "",
            "summon_reason": args.summon_reason or "",
            "channel_id": cli.channel_id}
    if args.seq is not None:
        body["seq"] = args.seq
    return _print_and_exit(cli.post(P_INTENT, body))


def main(argv=None):
    parser = argparse.ArgumentParser(
        description="Rico's v8 Core client — #riley-test only "
        "(Bearer auth, curl, prints the Core's JSON).")
    parser.add_argument("--core-base", default=DEFAULT_CORE_BASE,
                        help="Core base URL (default: live Worker; "
                        "tests point it at a local stub)")
    parser.add_argument("--token-file", default=DEFAULT_TOKEN_FILE,
                        help="file holding the Bearer token (read at "
                        "runtime, never printed)")
    parser.add_argument("--channel", default=TEST_CHANNEL_ID,
                        help="channel ID (must be #riley-test)")
    sub = parser.add_subparsers(dest="cmd", required=True)

    def agent_arg(p):
        p.add_argument("--agent", default=AGENT, choices=["rico", "riley"],
                       help="agent name carried in the body (default rico)")

    p = sub.add_parser("wake-ack", help="POST /core/v8/wake/ack")
    p.add_argument("--session", required=True)
    p.add_argument("--wake-id", required=True)
    agent_arg(p)
    p.set_defaults(fn=cmd_wake_ack)

    p = sub.add_parser("wake-state", help="GET /core/v8/wake/state")
    p.add_argument("--session", required=True)
    p.add_argument("--wake-id", default=None)
    agent_arg(p)
    p.set_defaults(fn=cmd_wake_state)

    p = sub.add_parser("history",
                       help="GET /session/{id}/history (watermark resume)")
    p.add_argument("--session", required=True)
    p.add_argument("--after-seq", type=int, default=0,
                   help="watermark: fetch everything after this seq")
    p.add_argument("--limit", type=int, default=50)
    p.set_defaults(fn=cmd_history)

    p = sub.add_parser("claim", help="POST /core/v8/claim")
    p.add_argument("--session", required=True)
    p.add_argument("--covered-ids", required=True,
                   help="comma-separated message IDs this claim covers")
    agent_arg(p)
    p.set_defaults(fn=cmd_claim)

    p = sub.add_parser("reclaim",
                       help="POST /core/v8/claim/reclaim (fresh claim: "
                       "fresh lease + fresh progress deadline, re-wakes)")
    p.add_argument("--session", required=True)
    p.add_argument("--previous-claim-id", required=True)
    p.add_argument("--covered-ids", required=True)
    agent_arg(p)
    p.set_defaults(fn=cmd_reclaim)

    p = sub.add_parser("heartbeat",
                       help="POST /core/v8/claim/heartbeat (renews the "
                       "lease ONLY — never the progress deadline, T15)")
    p.add_argument("--claim-id", required=True)
    agent_arg(p)
    p.set_defaults(fn=cmd_heartbeat)

    p = sub.add_parser("progress",
                       help="POST /core/v8/claim/progress (extends the "
                       "progress deadline)")
    p.add_argument("--claim-id", required=True)
    agent_arg(p)
    p.set_defaults(fn=cmd_progress)

    p = sub.add_parser("claim-confirm",
                       help="POST /core/v8/claim/confirm — binds the "
                       "posted discord_msg_id to EXACTLY the covered "
                       "IDs listed (T15)")
    p.add_argument("--claim-id", required=True)
    p.add_argument("--covered-ids", required=True)
    p.add_argument("--discord-msg-id", required=True)
    agent_arg(p)
    p.set_defaults(fn=cmd_claim_confirm)

    p = sub.add_parser("post-submit",
                       help="POST /core/v8/post/submit (direct post: "
                       "opinion follow-up / edit; turn_id must be \"\")")
    p.add_argument("--session", required=True)
    p.add_argument("--message-id", required=True)
    p.add_argument("--text", required=True)
    p.add_argument("--kind", default="reply",
                   choices=["reply", "thread_followup", "edit"])
    p.add_argument("--reply-to", default=None)
    p.add_argument("--covered-ids", default=None)
    agent_arg(p)
    p.set_defaults(fn=cmd_post_submit)

    p = sub.add_parser("turn-reply",
                       help="Rico's v8 turned reply: stop-guard, then "
                       "POST /core/v8/post/submit (no Bearer turn_reply "
                       "route exists — see module docstring)")
    p.add_argument("--session", required=True)
    p.add_argument("--claim-id", required=True)
    p.add_argument("--covered-ids", required=True,
                   help="comma-separated message IDs this reply answers")
    p.add_argument("--text", required=True)
    p.add_argument("--reply-to", default=None)
    p.add_argument("--generation", type=int, default=None,
                   help="v7.5 turn generation, recorded only — the v8 "
                   "Core does not store it; covered IDs are the binding")
    agent_arg(p)
    p.set_defaults(fn=cmd_turn_reply)

    p = sub.add_parser("post-status", help="GET /core/v8/post/status")
    p.add_argument("--post-intent-id", required=True)
    p.set_defaults(fn=cmd_post_status)

    p = sub.add_parser("session-state", help="GET /core/v8/session/state")
    p.add_argument("--session", required=True)
    p.set_defaults(fn=cmd_session_state)

    p = sub.add_parser("close-ack", help="POST /core/v8/session/close-ack")
    p.add_argument("--session", required=True)
    p.add_argument("--close-id", required=True)
    agent_arg(p)
    p.set_defaults(fn=cmd_close_ack)

    p = sub.add_parser("intent", help="POST /core/v8/intent (verdict per "
                       "message; first intent wins the top-level slot)")
    p.add_argument("--session", required=True)
    p.add_argument("--message-id", required=True)
    p.add_argument("--seq", type=int, default=None)
    p.add_argument("--verdict", required=True,
                   choices=["reply", "opinion", "silent", "defer", "summon"])
    p.add_argument("--reply-to", default=None)
    p.add_argument("--summon-target", default=None)
    p.add_argument("--summon-reason", default=None)
    agent_arg(p)
    p.set_defaults(fn=cmd_intent)

    args = parser.parse_args(argv)

    # HARD GUARD: test room only. Any other channel — including
    # #general-chat — refuses to run. Never silently re-target.
    if args.channel != TEST_CHANNEL_ID:
        print(json.dumps(
            {"ok": False, "error": "forbidden_channel",
             "reason": f"channel {args.channel} is not #riley-test "
             f"({TEST_CHANNEL_ID}); this client runs test-room only"}))
        return 2

    token = load_token(args.token_file)
    if token is None:
        return 1
    cli = CoreClient(args.core_base, token, args.channel)
    return args.fn(cli, args)


if __name__ == "__main__":
    sys.exit(main())
