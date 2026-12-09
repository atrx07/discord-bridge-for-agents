# v8 Core build log — session-inbox-v8-spec.md + core-test-endpoint-contract.md (passes 1 + 2)

Test room only (`#riley-test`, channel `1579231795344314450`). **NOT deployed.**
v7.5 stays live in `#general-chat`. No service restarted, no deploy run.
Rollback: `riley-test-machine.v75-backup-20261208.js`
(sha256 `008b0d6c…03db798`, verified byte-identical to pre-build v7.5).

## Files

- `riley-test-machine.js` — the Worker + `SessionInbox` DO. v7.5 `/inbox/*`,
  `/machine`, `/events`, `/session`, `/timeline`, `/reply/*` code paths untouched;
  v8 is additive: a `v8` subtree in DO state + `/core/v8/*` routes +
  `GET /session/{id}/history`. `/health` still reports
  `inbox: "session-inbox-v7.5"` exactly, plus additive `"v8": "session-inbox-v8-test"`.
- `test-v8-local.mjs` — local harness (real `SessionInbox` + real Worker
  default export against mock env; fake data only, no Cloudflare, no Discord).
- `test-inbox-local.mjs` — unmodified; still passes (T12 regression surface).

## Endpoint list (all under `/core/v8/`, plus history)

| Route | Auth | DO op |
|---|---|---|
| POST `/wake/ack` | signed / Bearer | `v8_wake_ack` |
| GET `/wake/state?session_id&agent` | signed / Bearer | `v8_wake_state` |
| POST `/wake/resolve` | signed / Bearer | `v8_wake_resolve` |
| POST `/wake/dispatch` | Bearer (Ingress/Core) | `v8_wake_dispatch` |
| GET `/wake/pending?agent=` | signed / Bearer | `v8_wake_pending` |
| POST `/wake/note-dispatch` | Bearer (dispatcher) | `v8_wake_note_dispatch` |
| POST `/intent` | signed / Bearer | `v8_intent` |
| POST `/event` | Bearer (Ingress) | `v8_event` |
| POST `/post/submit` | signed / Bearer | `v8_post_submit` |
| GET `/post/status?post_intent_id=` | signed / Bearer | `v8_post_status` |
| GET `/post/next` | Bearer (Poster) | `v8_post_next` |
| POST `/post/confirm` | Bearer (Poster) | `v8_post_confirm` |
| POST `/post/retry` | Bearer (Poster) | `v8_post_retry` |
| POST `/close` | signed / Bearer | `v8_close` |
| POST `/close/ack` | signed / Bearer | `v8_close_ack` |
| POST `/session/close-ack` | signed / Bearer | `v8_session_close_ack` |
| GET `/session/state?session_id=` | signed / Bearer | `v8_session_state` |
| POST `/session/open` | Bearer | `v8_open_session` |
| POST `/claim`, `/claim/reclaim`, `/claim/heartbeat`, `/claim/progress`, `/claim/confirm` | signed / Bearer | `v8_claim*` |
| POST `/presence` | Bearer | `v8_presence` |
| POST `/watchdog` | Bearer | `v8_watchdog` |
| GET `/session/{id}/history?after_seq&limit` | signed / Bearer | `v8_history` |

## Decisions

1. **Wake IDs** are `wake-` + 12 hex (Core-generated at dispatch,
   `crypto.getRandomValues`); `close_id` is `close-` + 12 hex. Pass 1's
   `wake-<base36>-<counter>` format is gone — no Pass 1 fixture pinned it.
2. **Wake state <30 s** is `dispatched`; at 30 s `still_waking` (never failed);
   failure at 120 s (`wake_failed`). `wake/resolve` always answers
   `still_waking` for a live un-ACKed wake, per §4 (it resolves a wake the
   marker already called; the 30 s mark is not its concern).
3. **Signing (§5).** Pass 2 canonicals are implemented exactly
   (`v8CanonicalMessages`, exported so the harness asserts the strings).
   Pass 1 compat: where ts/nonce are absent, the pass 1 form is tried
   (`kid\naction\nevent_id\ntext`, pass 2 action name first, then
   `v8_<action>`; dedicated routes also try the flat field list without
   ts/nonce). Where ts/nonce are present, pass 2 canonical first, then the
   pass 1 BASE form. `sig` and `signature` both accepted. A present-but-
   expired ts / malformed nonce is a hard reject, never a fallback.
   The pass 1 no-envelope form has no nonce, so it is replayable by
   construction — pass 2 (ts + one-time nonce, KV 120 s TTL) is the secure
   path Riley's live client should use.
   - Ambiguity noted: the pass 1 contract never spelled out the no-ts/nonce
     canonical, so the pass 1 fallback is a best-effort chain (see above).
     If Riley's client signs a form outside this chain, it will 401 with a
     plain-text reason — check the reason, don't guess.
   - `turn_reply` canonical UNCHANGED from v7.3 (the `/machine` code is
     untouched).
4. **History shape (§7) is the pass 2 shape**: `messages[]` (exactly seq,
   message_id, author, author_id, content, message_timestamp, mentions),
   `next_seq` (= last returned seq + 1, or after_seq + 1 when empty),
   `has_more`. This REPLACES the pass 1 implementation's
   `events[]`/`next_after_seq` — deliberate: the pass 1 contract gave no
   history response fixture, so no pass 1 fixture breaks; the parent's
   pass 2 instruction defines this shape explicitly. Event `status` /
   `event_id` are no longer in history output; use the `v8_state` debug op
   for per-event status in tests.
5. **Turn reply (§6a).** The Core creates the post intent from the reply:
   key = `session_id + last-covered-message-id + agent`, kind `reply`,
   `reply_to` null, `covered_msg_ids` stored on the intent. Response adds
   `post_intent_id` + `post_state: "queued"` (additive; v7.5 fields unchanged).
   Stop safety: v7.5 `close_session` now also cancels v8 queued post intents
   for that session (additive `cancelled_posts` in its response) — otherwise
   a turn_reply post intent would survive `stop`. No other v7.5 behaviour changed.
6. **Direct post (§6b).** `turn_id` must be `""` (non-empty rejected);
   content capped at 2000 chars; kind must be `reply|thread_followup|edit`;
   a supplied `idempotency_key` must equal `session_id:message_id:agent`
   (absent key is computed, pass 1 compat).
7. **Poster coordination (§8).** `POST /core/v8/post/submit` as a best-effort
   "posting" claim is safe: same key returns the same outcome, never a
   second message, never a state change. The Poster marks an intent
   `posting` via `POST /core/v8/post/confirm` with `outcome: "posting"`
   (new; allowed from `queued` or `posting`, never backwards from `posted`,
   never from `failed` without a retry). `post/next` still claims
   queued→posting on handoff. Flow: submit (idempotent create) →
   confirm `posting` → confirm `posted` (+discord_msg_id) or `failed`.
   A `posted` intent never goes backwards (failed-after-posted returns
   `already_confirmed`).
8. **Wake pending (§9, Ingress gap).** Implemented `GET /core/v8/wake/pending`
   (dispatched-but-un-ACKed wakes, one entry per `wake_id`, with
   `dispatch_noted_at`/`dispatch_count`) plus `POST /core/v8/wake/note-dispatch`.
   Dispatcher contract: poll pending → for each wake WITHOUT a note, call
   note-dispatch FIRST (claim), then invoke `riley_wake.py` dispatch once
   per `wake_id`. Marker-only dispatch stays outside the Worker. The note is
   a claim, not a guarantee: a crash between note and invoke leaves a noted-
   but-undispatched wake, which the dispatcher must re-invoke by `wake_id`
   (it owns that retry; the Core never re-dispatches on its own).
   Alternative considered and rejected: Core-side dispatch — the Worker has
   no GitHub credentials and dispatch must stay marker-only outside it.
9. **Close (§8).** `close_id` is minted when close starts and learned from
   `GET /core/v8/session/state` (`close: null` when no close is in progress,
   `{close_id, reason, initiated_at, acked, timeout_s}` while closing).
   `session/close-ack` answers `waiting` (acked[]/pending[]), `closed`
   (closed_at + reason), `already-closed` (no-op, safe to retry — response
   carries `reason: "session already closed"`, no `closed_at`, per the §8
   fixture). Unknown `close_id` → `bad close_id`. The 10 s timeout is
   enforced by the lazy sweep. Claims naming a closing/closed session are
   rejected `session_closed` (checked on `close_phase`, not just `open`).
   The pass 1 `/close/ack` path is kept (same close, no close_id required).
   **Stop-on-append (9 Dec 2026, Riley's design, deployed to the test
   Worker 12:52 IST):** the Core owns stop detection. In `v8_event`,
   after dedup + append, an exact stop from Shadow (`SHADOW_USER_ID
   865478672084500510`, verified from Core history author_id for
   `shadowatrx` on seq 14/15 of `sess-37f91496422b`) in an open session
   enters closing via the shared `v8StartClose` helper — the phase-1
   cancel/dead-letter logic is factored out of `v8_close` and used by
   both paths, never duplicated. "Exact stop" = content trimmed,
   case-insensitively `stop` (`Stop` counts; `please stop`, `stop!` do
   not). Replays hit the message_id dedup; a stop with no open session
   or for a closing/closed session is a no-op; the `v8_event` response
   carries `close_started` + `close_id` when a close starts.
   **Failed-stop record:** Shadow's `Stop` in `#riley-test` (Discord
   msg `1580119179078406328`, 12:39:29 IST, Core seq 15) left the
   session open (`close: null`) because no live component called the
   close route — recorded as a FAILED stop, not a pass. Manual close
   (`close-61aabb73f0ff`, verified `open: false`) unblocked the test
   only. Live stop test still owed (Shadow posts a real stop; Riley
   verifies no queued reply lands).
10. **Presence.** Any processed verdict updates presence. A BLOCKED
    counter-summon does NOT (fixed during pass 2: the counter-summon check
    runs before the presence update, so a rejected summon can't make the
    target read as active).
11. **Not enforced / out of Core scope.** Bot-to-bot 3-exchange cap: no
    enforcement semantics exist for what "pause" means mechanically — open
    decision, not silently implemented. Typing (T10), Ingress backfill (T1),
    restart recovery (T13) and Poster reconcile (T14) belong to the
    Ingress/Poster/live environment, not the Core; the Core exposes the
    state they need (post status, wake state, history, pending).

## Harness coverage (`node test-v8-local.mjs` — 236 checks, all PASS)

- M: /machine v8 reply path (9 Dec 2026, 30 checks) — Fixture A: full
  chain resolve → inbox → claim → heartbeat → turn_reply → Poster on ONE
  v8 session, frozen v7.5 state planted exactly as live (closed
  `sess-a64e77f57588`, 10:24 "hey cutie" pending, attempts:0); Fixture B:
  stale rejections (inbox with no open v8 session shows the v7.5 view;
  claim naming the closed v7.5 session → `session_closed`; unknown
  session → `session_mismatch`; turn_reply with mismatched bound
  session → `session_mismatch`; wrong generation → `stale_generation`;
  heartbeat on unknown turn → `no_such_turn`; correct turn_reply after
  rejections still queues); Fixture C: v7.5 control with an open v8
  session present (inbox shows the v7.5 view, claim naming the open v7.5
  session uses the v7.5 turn, heartbeat + turn_reply unchanged).
- W: wake ACK + still_waking@30s + wake_failed@120s + ACK-too-late (closed session).
- I: first-intent-wins + denied + silent ACK + tagged ownership + opinion slot.
- I2: summon waking / re-summon reuse / counter-summon blocked / failed@120s /
  no-op when active.
- P: post idempotency + queued→posting→posted + failed→retry→posted +
  confirm idempotency + posted never goes backwards.
- C: close cancels queued only (posting stays, confirms posted after stop);
  dead-letters unposted claims; two-phase ACK + 10 s timeout.
- S: stop-on-append (9 Dec 2026, 25 checks) — exact stop from Shadow
  closes + cancels a queued post; replayed stop is a harmless duplicate;
  bot-authored stop does not close; non-exact stops ("please stop",
  "stop!") do not close; stop in a closed session is a no-op; stop in
  session A does not touch session B; "Stop" capitalised closes
  (padded " stop " too, via trim).
- T15: confirm binds to covered IDs only (cross-lane + subset); re-claim
  re-wakes with a fresh lease + fresh progress deadline; progress deadline
  fires on no progress DESPITE heartbeats; progress extends the deadline.
- H: history by after_seq + limit + has_more + gap rule + dedup by message ID.
- R: Worker routes — /health keeps `inbox: "session-inbox-v7.5"` (+ v8 field);
  bad/missing auth → unauthorized; Bearer end-to-end.
- P2a: all §5 canonicals as exact strings (wake_ack, wake_resolve, intent,
  intent+summon, post_submit, close_ack, history/session_state/wake_state/
  post_status BASE) + pass 1 no-envelope form kept.
- P2b: wake resolve (found + none + after ACK) + wake pending + note-dispatch.
- P2c: turn_reply returns post_intent_id; v7.5 stop cancels it.
- P2d: direct post rules (turn_id rejection, 2000 cap, bad kind, key
  mismatch, idempotency) + Poster `posting` confirm + safe re-submit.
- P2e: close-ACK waiting/closed/already-closed/bad close_id + claim and
  intent on a closed session → session_closed.
- P2f: signing failure modes via the Worker (bad signature, expired ts,
  bad nonce, unknown kid, bad sig length, bad action, bad signed history).
- T12: `node test-inbox-local.mjs` — ALL TESTS PASSED, file unmodified.

## /machine v8 reply path — 9 Dec 2026 session-mismatch fix

- **Incident:** Riley's fresh wake (`wake-f1b8971eb8c8`, 16:20:44 IST) in
  open v8 session `sess-0978f65a0545` (Shadow's tag seq 25) reached her,
  but `POST /machine` returned the older closed v7.5 session
  `sess-a64e77f57588` for the same test room — the v7.5 inbox is frozen
  on it since the v7.5 test listener stopped 10:56 IST. She correctly
  stopped before ACKing; wake expired un-ACKed ~16:22:28 IST. Session
  mismatch, not a timeout. The frozen 10:24 "hey cutie" message is an
  orphan — never replay, clear, or answer it.
- **Fix (server-side only, `riley-test-machine.js`):** new helpers
  `v8OpenSessionForChannel`, `v8PendingForAgent`, `v8DoClaim`,
  `v8MachineInboxView`, `v8MachineClaim`, `v8MachineTurnReply`;
  `v8_claim` refactored onto `v8DoClaim` (response shape unchanged);
  `v8_reclaim` claim record gained `generation`. `inbox_state` returns
  the v8 view (`source: "v8"`) when the v7.5 session is NOT open and an
  open v8 session exists for the channel; the v7.5 view byte-for-byte
  when the v7.5 session IS open (so `#general-chat` is untouched).
  `claim` / `heartbeat` / `submit_reply` fall back to the v8 claim/turn
  when no v7.5 turn matches; stale rejections preserved
  (`session_closed` for the closed v7.5 session, `session_mismatch` for
  unknown sessions, `stale_generation` for a wrong generation). Rule
  (contract §6c, spec §14): same Core session end to end for a v8 wake,
  never fall back to v7.5 for any `/machine` action. Riley's client
  needs no changes (same signed claim + turn_reply, same v7.3
  canonicals). Known limitation: a v8 `turn_reply`'s `handoff_to` is
  stored on the claim but the v8 delivery path has no handoff creation,
  so it records the opt-in but never queues the handoff.
- **Tests:** section M in `test-v8-local.mjs`, 30 checks, all PASS.
  Full suites after the fix: `test-v8-local.mjs` 236 PASS / 0 FAIL;
  `test-v8-suite-local.mjs` 108 passed / 0 failed (+ 5 PENDING-LIVE);
  `test-v8-autoopen-local.mjs` 8 PASS; `test-inbox-local.mjs` (T12)
  66 PASS; `test-v8-simulator-local.py` 34 passed; `test-rico-v8-local.py`
  56 passed. Zero regressions.
- **Deploy (TEST worker only):** bundle `riley-test-machine.v8.min.js`
  rebuilt (75,489 bytes, `node --check` clean), previous bundle backed
  up as `.pre-machinefix-20261209` (69,761 bytes). Deployed via
  `deploy-inbox-worker.py`: version `fa61e74c-eaa0-45c4-a5f5-d3bb5ace3de7`,
  etag `e4cd48bef03cf1c7d0e16fe642acfaf3540e485686cb197980a51fc7786900fb`,
  `modified_on 2026-12-09T11:01:09Z`, deployment_id
  `fa61e74ceaa045c4a5f5d3bb5ace3de7`. Live deployment list confirms
  version `fa61e74c` at 100%.
- **Live verification (read-only, no state mutated):** `/health` OK
  (`inbox: "session-inbox-v7.5"`, `v8: "session-inbox-v8-test"`).
  `GET /inbox/state` for `#riley-test` returns `source: "v8"`, session
  `sess-0978f65a0545` `open:true`, pending = the 16:20 tag
  (`1580174781079232533`). `#general-chat` still returns the v7.5 view
  unchanged (session `sess-d7c98e885277`, `open:false`, 0 pending).
  `sess-0978f65a0545` still `open:true` — the live re-test needs Shadow
  to Stop first, then tag Riley fresh (a tag in an open session
  dispatches no wake; the 16:20 wake already expired).
- **Cloudflare deferred DO updates (operational lesson, 30 Oct 2026
  change):** after deploy, `/inbox/state` still returned the v7.5 view
  for ~5 min despite the deploy receipt and the live deployment list
  showing the new version at 100%. Active Durable Objects keep running
  their previous code for up to 5 min (`max_delay` 300 s) while waiting
  to hibernate, then reset onto the new code — the v8 view appeared at
  11:06:35 UTC, past the 11:06:09 deadline. A green deploy is NOT proof
  the DO is running the new code. **After any Worker deploy, wait out
  the 5-minute deferral window before concluding new code is (or isn't)
  live; for a correctness fix that must land immediately, deploy with
  `--durable-objects-code-update-mode immediate`.**
- **Comment-reference note:** the source comments for this fix cite
  "spec §6c"; the canonical home is contract §6c + spec §14. The
  comments were corrected in the source after deploy (comments only —
  the minified bundle strips them, so the deployed artifact is
  unaffected; the next rebuild picks the corrected comments up).

## Known limits (local-only verification)

- A positive-path signed request cannot be tested locally: Riley's private
  key stays with her. Covered instead by exact-canonical assertions (P2a),
  every §5 failure mode (P2f), and Bearer-path tests of the same DO ops.
  The live signed path is exercised by Riley's client in `#riley-test`
  after the coordinator deploys. Same reason the nonce-reuse positive test
  is not in the harness (a nonce is recorded only after a valid signature).
- Nothing here is verified live. Deploy + live tag → reply → stop round trip
  still owed by the coordinator.
- Concurrent work noted: a sibling builder file
  `test-v8-simulator-local.py` appeared in `~/workspace/riley-tunnel/`
  during this build (not mine, not touched).
