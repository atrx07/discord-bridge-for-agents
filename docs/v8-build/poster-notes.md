# v8 Poster build notes — #riley-test only

Built 8 Dec 2026 evening IST. Spec §2.3 (Poster), §5 (stop), §9 T8/T9/T10/T14,
§12 (8 Dec incident), §13 (Riley review). Core contract:
`core-test-endpoint-contract.md` §3 (post status shapes).

## Files

- `riley_poster_v8.py` — the Poster. Standalone; nothing existing modified.
- `riley-poster-v8-test.service` — systemd unit (created only, NOT installed /
  enabled / started; no live deploy, no service restarts in this build).
- `test-poster-v8-local.py` — local verification, fakes only.
- State (created at first run, not by this build):
  `riley-poster-v8-test-state.json` — last_poll_at, intents_posted,
  intents_cancelled, channel_id, idempotency map, in-flight intents, session.
- Log (created at first run): `riley-poster-v8-test.log`.

## Design decisions

1. **One intent per cycle, in order.** Each `run_once()` fetches one intent
   via `POST /core/v8/post/next`, posts or cancels it, reports via
   `POST /core/v8/post/confirm`, syncs typing, saves the heartbeat. No
   batching, no background threads — a crash can only strand at most the
   one intent in flight, and that one is covered by restart recovery.
2. **Core API the Poster sends (for the Core team to match).**
   - `POST /core/v8/post/next` `{channel_id}` →
     `{ok, intent: {...}|null, session: {session_id, open, closing?},
       lanes: {riley: {pending, claim_live, reply_waiting, turn_id},
               rico: {...}}}`. The `lanes` block is what drives T10 typing;
     `session.open == false` (or `closing == true`) is what drives T8.
   - `POST /core/v8/post/submit` `{post_intent_id, idempotency_key,
     post_state: "posting"}` — best-effort claim, sent when an intent is
     marked in-flight. A failure/404 here is logged and tolerated: the
     local state file is the crash record and `confirm` is authoritative.
     If the Core team instead intends `submit` as the results endpoint,
     `confirm` still carries the terminal state and nothing is lost.
   - `POST /core/v8/post/confirm` `{post_intent_id, idempotency_key,
     post_state: posted|failed|cancelled, discord_msg_id?, reason?,
     retryable?, session_id?, channel_id?}` — terminal outcome, retried
     up to 3 times. `post_state` values match contract §3.
   - All Core calls go through curl with Bearer `RICO_TOKEN` (from
     `rico-token`, never stored in code), reusing the
     `riley_test_listener.inbox_request` pattern: urllib to Workers.dev
     drops connections in long-running processes, curl does not.
3. **Idempotency is layered (T9).** The queue alone is not the guarantee
   (Riley review): (a) a persistent local map `idempotency_key ->
   discord_msg_id` in the state file, checked before any Discord call and
   written before the confirm is sent — survives restarts; (b) reconcile
   against Discord state before every retry. The key is the Core-supplied
   `idempotency_key` (`session_id + message_id + agent`); if absent, the
   Poster falls back to `session_id:turn_id:agent`.
4. **How reconciliation works.** `reconcile(intent)` reads #riley-test
   through the intent agent's own helper (`read`, newest first, limit 50)
   and looks for a message by that agent's bot ID with the same stripped
   content AND the same `reply_to` (`message_reference.message_id`, or
   none for top-level). For Rico a second page (`--before`) is read when
   the first page is full; `riley_bot.py read` has no `--before`, so her
   search is one page of 50 — recent posts sit at the top, accepted as
   the practical limit. A match means "Discord already accepted it":
   confirm `posted` with that ID, never re-post. A 429 or failed read
   during reconcile is treated as "not found this round", not as proof
   of absence — the intent stays in-flight for the next attempt.
5. **Uncertain outcomes (T9/T14).** Any send failure other than a clean
   429 is treated as uncertain (the send may have landed even though the
   response was lost — the exact v7.5 `riley_bot_post` rule). The Poster
   reconciles, and only re-sends when reconciliation finds nothing.
   Max 3 attempts, then `confirm failed` with `retryable: true` so the
   Core re-offers the intent. A helper returning no message ID is
   handled the same way (reconcile, don't assume).
6. **429 backoff.** Helpers exit 29 with `RATE_LIMITED:<seconds>` on
   stderr; the Poster sleeps that long (capped at 60 s) and retries.
   A 429 still reconciles before the retry — cheap, and covers the case
   where the 429 arrived after acceptance.
7. **Stop / cancel-only (T8).** When `next` reports the session closed
   (or closing), the Poster cancels (a) any intent offered in that same
   response and (b) every intent it holds in-flight — each reported to
   the Core as `cancelled` — stops all typing, and never posts. An
   already-accepted message is never cancelled: `cancel_intent` checks
   the idempotency map first and skips anything already posted. The
   boundary is explicit: the Poster cancels what it has fetched; the
   Core owns its queue and must not offer new intents after close (if it
   does anyway, the Poster cancels them too, never posts them). An intent
   for a foreign channel or a non-current session is likewise refused
   and failed/cancelled, never posted.
8. **Restart recovery (T14).** `recover_in_flight()` runs once at startup,
   before polling. Every in-flight intent (marked `posting`, no confirmed
   `discord_msg_id`) is reconciled: accepted → confirm `posted` with the
   found ID; not found → confirm `failed` + `retryable: true` so the Core
   re-offers it. Never re-posts during recovery, never silently drops.
   In-flight intents are written to the state file BEFORE the Discord
   send (`_mark_posting`), so a kill at any point after that is covered.
   The idempotency map is checked first in recovery, covering a kill
   between the post landing and the map write.
9. **Typing (T10).** Two independent `TypingIndicator` instances (copied
   pattern from `riley_test_listener.py`: refresh ~8 s, cap 90 s, never
   raises, nothing while idle). Typing starts when the Core's `lanes`
   block reports pending work for that agent — pending messages, a live
   claim, or a reply awaiting post — not only when a claim is taken.
   An in-flight intent for the agent also counts as work. Typing stops
   on confirmed post, session close, lane empty, supersession (a new
   turn_id restarts the indicator), or cap. Rico typing goes through
   `discord_bot.py`, Riley typing through `riley_bot.py` — never crossed.
   If the Core does not (yet) report `lanes`, typing is driven only by
   in-flight intents; that fallback is logged in code, not silent.
10. **Kinds.** `reply` and `thread_followup` both post as a reply to
    `reply_to` (top-level when null). The helpers cannot create threads
    or post into a thread by ID, so a threaded follow-up is a reply to
    the message it follows up — the closest the helpers support.
    `edit` is NOT executed: neither helper has an edit subcommand and
    the intent shape carries no target message ID. The Poster confirms
    `failed` + `retryable: false` with that reason instead of inventing
    a write path. **Decision needed:** either add an `edit` subcommand
    to both helpers + a `target_msg_id` field to the intent, or drop
    `edit` from the v8 intent kinds.
11. **Test-room guard.** `TEST_CHANNEL_ID = 1579231795344314450` is
    asserted on construction and on every Discord call (send/read/
    typing); `GENERAL_CHANNEL_ID = 1579078115546898613` is refused
    explicitly. The Poster never reads #general-chat state, even for
    reconciliation.

## Local test results — 2026-12-08 15:54 IST

`python3 test-poster-v8-local.py` — fakes only (FakeCore + FakeDiscord),
no live Discord, no live Core. **33 passed, 0 failed.**

| Check | Result |
|---|---|
| (a) idempotency — same key twice → one message, same ID; fresh Poster on same state file still dedups | PASS (6 checks) |
| (b) reconcile-before-retry — lost response, message landed → no 2nd post, confirmed as landed ID | PASS (3) |
| (c) cancel-only on close — offered-after-close intent cancelled; held in-flight intent cancelled; counters increment | PASS (5) |
| (d) restart recovery — accepted mid-post intent → posted, not re-posted; unlanded intent → failed/retryable (re-queue) | PASS (6) |
| (e) typing on lane arrival — pending lane work types before any claim; stops on empty lane / close; Rico stays silent | PASS (7) |
| (f) 429 backoff — 429 then success, one message, backoff waited | PASS (4) |
| (g) edit kind — failed non-retryable, nothing posted | PASS (2) |

One failure found and fixed during the run: the first version of
`run_once()` returned on session-close without cancelling an intent
offered in the same `next` response (test (c) case 1). Fixed — the
close path now cancels the offered intent first, then everything held.
Re-run after the fix: 33/33 green.

## What is NOT verified (needs the coordinator / Core team)

- Nothing live: no real Discord message was posted, no service started,
  no systemd unit installed or enabled. Everything above is local.
- The Core endpoints (`/core/v8/post/next|submit|confirm`) do not exist
  yet — the Poster was verified against `FakeCore` implementing the
  shapes in "Design decisions §2". When the Core lands, the first live
  check should be one `next` call against the real Worker, then a
  single end-to-end intent in #riley-test.
- `edit` kind needs a decision (see §10 above).
- `thread_followup` posts as an in-channel reply, not into a thread —
  confirm that is acceptable, or add thread support to the helpers.
- Typing-on-pending depends on the Core returning the `lanes` block in
  `next` responses; without it, typing only starts once an intent is
  in flight (documented fallback, not a failure).
