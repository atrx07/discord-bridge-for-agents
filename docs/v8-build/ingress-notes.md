# v8 Ingress — build notes

**Date:** 2026-12-08 (evening IST). **Scope:** `#riley-test` only (channel
`1579231795344314450`). Spec §2.1; contract `core-test-endpoint-contract.md`.
**Status:** built + verified locally. NOT deployed — no service started or
restarted; the coordinator orchestrates the swap.

## Files

- `riley_ingress_v8.py` — the Ingress (new).
- `riley-ingress-v8-test-config.json` — its config (test channel only).
- `riley-ingress-v8-test.service` — systemd unit (modeled on
  `riley-test-listener.service`). ExecStart:
  `/usr/bin/python3 /home/hatch/workspace/riley-tunnel/riley_ingress_v8.py`
- `test-ingress-v8-local.py` — local harness (unit + CLI dry-run vs a stub
  Core). Run: `python3 test-ingress-v8-local.py`.
- State: `riley-ingress-v8-test-state.json` (created on first run; heartbeat
  `last_poll_at`, `last_append_seq`, watermark, seen ids).
  Log: `riley-ingress-v8-test.log` (via the unit's stdout redirect).

Nothing existing was modified: `riley_test_listener.py`,
`discord_listener.py`, `riley-test-machine.js`, all existing service units,
and the general-channel config/state/log are untouched.

## Design decisions

1. **Event shape.** Request to `POST /core/v8/event` follows spec §2.1:
   `event_id` (`evt-<message_id>`, deterministic so retries are
   idempotent), `channel_id`, `message_id`, `author`, `author_id`,
   `content`, `message_timestamp`, `mentions[]`, `session_id: null`,
   `received_at`. `seq` is omitted — the Core stamps it. `session_id`
   is sent null — the Core owns sessions and stamps it on append. The
   Ingress records the stamped `seq`/`session_id` from the append
   response into its state (`last_append_seq`, `last_session_id`).
   The contract file defines no `/core/v8/event` shape, so this is the
   Ingress's side of the bargain — see "Needs a decision" below.
2. **Mentions.** From the message's `mentions[]` array AND `<@id>` /
   `<@!id>` patterns in content, deduped, order preserved. Bot-authored
   mentions are included — a mention is a mention whoever authored it
   (the v7.5 gap). All messages are appended (humans + bots); the Core
   decides routing.
3. **Dedup.** Local bounded seen-set (last 500 ids, persisted in state)
   + Core dedup by message ID. A failed append does NOT advance the
   watermark — the cycle stops at that message and retries next cycle,
   so a restart/ outage can never silently drop a message.
4. **Backfill.** On start: `?after=` drain from the watermark (100/page)
   until a short page, then a `?before=` verification pass — read the
   newest message; if it isn't covered, collect the missed messages
   backwards and append them oldest-first. No watermark at all = anchor
   on the newest message (v7.5 behaviour), never a full-history replay.
   Note: the spec cites a `drain_channel` in the v7.5 listener — no such
   function exists in `riley_test_listener.py`; the drain here is built
   from the `discord_bot.py read --after/--before` primitives. Two real
   subtleties found while testing: `?before=` is exclusive (the newest
   message must be seeded into the recovered batch), and the recovered
   batch must be appended oldest-first or the Core assigns seq out of
   order.
5. **Cadence.** 5 s closed / 2 s open. "Open" = the Core's last append
   response carried a `session_id` seen within 10 min, or a Rico wake is
   in progress. The Ingress never decides sessions; it only observes
   what the Core stamps.
6. **Core calls.** curl + Bearer `RICO_TOKEN`, same pattern as the v7.5
   listener (urllib drops connections to Workers.dev in long-running
   processes). Retries x3; a `duplicate` response counts as success.
7. **Heartbeat.** State file written every poll cycle (`last_poll_at`,
   `last_append_seq`, `channel_id`). A dead ingress is visible from
   `last_poll_at` going stale. Wake-state read failures are log-throttled
   to 1/min so a not-yet-implemented Core endpoint doesn't spam the log.

## What the wake relay does / doesn't do

**Does:** every cycle, if a `session_id` is known (learned from an append
response), `GET /core/v8/wake/state?session_id=…&agent=rico`. When the
state is in-progress (`still_waking` / `waking` / `dispatched` /
`pending`) and that exact wake (`session_id` + `wake_dispatched_at`)
hasn't been relayed yet, it writes ONE event to the shared events file:
`{id: "v8-wake-rico-<session_id>", type: "v8_wake", channel_id:
"1579231795344314450", agent: "rico", session_id, wake_id /
wake_dispatched_at, wake_state, trigger_message_id: null, ts}`.
Dedup by scanning the file for the event id first (same pattern as
`write_handoff_event`). Logs the later `acked` / `wake_failed`
transition; never writes a second event for the same wake.

**Doesn't do:** no GitHub wake dispatch (Riley's or anyone's), no
posting, no typing, no verdicts, no session decisions, no handoff
creation. The relay writes test-channel events ONLY — the channel in the
event is the hardcoded `TEST_CHANNEL_ID`, and the process refuses to
start against any other channel (exit 2; verified in test B5).

**Known gap:** the contract's wake-state response carries no triggering
message id, so the wake event's `trigger_message_id` is null. The main
agent must fetch the session history from the Core after waking (spec
§2.4, `GET /session/{id}/history`). If the Core team can include the
triggering message id(s) in the wake-state response, the relay will pass
them through (the field is already in the event shape).

## Test results (2026-12-08, `python3 test-ingress-v8-local.py`)

All 21 checks PASS:

- A1 bot-authored mention lands in `mentions[]`; deterministic event_id;
  `session_id` null / `seq` absent (Core stamps).
- A1b `<@!id>` text mentions merged with the array, deduped.
- A2 dedup by message ID — Core called once for a repeat append.
- A3 backfill `?after=` drain appends 3 missed messages in order, seq
  1–3, watermark advanced to newest.
- A4 `?before=` verification drain recovers messages the forward drain
  missed (simulated blind `?after=` reader).
- B0–B5 CLI dry-run vs a local HTTP stub Core (3 fake messages incl. a
  bot-authored mention): exit 0; events arrive in order with seq 1–3;
  bot mention present in the appended event; exactly one `v8_wake`
  event written, test-channel only, never duplicated across cycles;
  state heartbeat (`last_poll_at`, `last_append_seq == 3`, watermark at
  newest); general-channel config refused (exit 2, nothing appended).

## Needs a decision / Core-team items

1. **Append response shape (confirm).** The Ingress expects `POST
   /core/v8/event` to return `{ok, event_id, seq, session_id,
   duplicate?}`. If the Core returns different field names (or no
   `session_id`), appending still works but the wake relay can't learn
   the session and stays idle (logged, throttled). Please confirm the
   exact response, and whether it also carries `session_open`.
2. **Riley GitHub wake dispatch trigger (open).** In v7.5 the listener
   dispatched the GitHub wake; in v8 the Core records
   `wake_dispatched_at` — but nothing in the contract says WHO performs
   the GitHub dispatch, or how a dispatcher learns a wake exists. The
   Ingress deliberately does NOT do it. Options: (a) the Core exposes
   `GET /core/v8/wake/pending?agent=riley` listing dispatched-but-unacked
   wakes, and a tiny dispatcher invokes `riley_wake.py dispatch` once
   per `wake_id`; (b) the Core calls out to GitHub itself (needs GitHub
   credentials in the Worker). Recommend (a) — marker-only dispatch
   stays outside the Worker. Until this is decided, a Riley wake
   recorded by the Core has no trigger.
3. **Main-agent handling of `v8_wake` events.** The hook passes events
   with an id; the main agent needs to learn the `v8_wake` type (session
   id + wake state, no message id — fetch history from the Core per
   §2.4). This is coordinator/main-agent work, not Ingress work.
4. **Wake-state `trigger_message_id`.** Nice-to-have: include the
   triggering message id(s) in `GET /core/v8/wake/state` so the relay
   can put them in the wake event (see above).
