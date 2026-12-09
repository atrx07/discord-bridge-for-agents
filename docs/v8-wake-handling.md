# Rico — `v8_wake` runbook (main agent's playbook)

**Scope: TEST ROOM ONLY — `#riley-test` (`1579231795344314450`).**
`#general-chat` (`1579078115546898613`) stays on v7.5 and must never appear in
any procedure below. Every Core call goes through
`~/workspace/riley-tunnel/rico_v8.py` (Bearer auth, token read at runtime from
`~/workspace/riley-tunnel/rico-token`, never printed). The client refuses any
channel but `#riley-test` with exit 2 — never work around that.

**Sources this runbook is built on** (read them before deviating):
- Spec: `~/workspace/riley-tunnel/session-inbox-v8-spec.md`
  (§2 Core/Poster split, §2.4 history fetch, §3 verdicts/intent, §5 stop/close,
  §9 test plan T1–T15).
- Contract: `~/workspace/riley-tunnel/core-test-endpoint-contract.md`
  (Pass 1 + Pass 2).
- Client: `~/workspace/riley-tunnel/rico_v8.py` (14 subcommands; harness
  `test-rico-v8-local.py`: 56 passed, 0 failed, two consecutive runs, stub Core
  only).
- Live runner: `~/workspace/riley-tunnel/test-v8-live-test-room.py`
  (guided mode; self-test 7 passed, 0 failed — logic only, stub Core).

**Numbers that matter (do not guess others):** wake ACK window 120 s
(`still waking` at 30 s, never failure); claim lease 60 s; heartbeat every
20 s; progress deadline **300 s on the real Worker** (the sibling stub uses
120 s — do not use the stub's number live); intent window 5 s; close-ACK
timeout 10 s; bot-to-bot cap 3 exchanges.

**Exit codes (`rico_v8.py`):** 0 ok · 1 Core/transport error (Core JSON still
printed) · 2 channel-guard refusal · 3 close-in-progress refusal
(`turn-reply` only).

---

## 0. How a `v8_wake` event arrives

1. The Ingress watches Core wake state for Rico in `#riley-test`. When the Core
   records a wake for Rico, the Ingress writes **one** event to the shared
   events file (`~/hooks/state/discord-mention-events.jsonl`), deduped by event
   id — never a second event for the same wake.
2. The existing `discord-mention-watch` hook (polling, no type/channel
   filtering) picks the event up and delivers it to the main agent **verbatim
   in the batch payload, mixed with v7.5 events in file order**. No hook change
   is needed for delivery.
3. **Handle each event by its `type`.** A v7.5 mention event carries `id`,
   `channel_id`, `message_id`, `author`, `content`, plus `context` (last few
   room messages) and `session` (current session state). A `v8_wake` event
   does **not** carry any of those message fields.

### The `v8_wake` event shape (exact, from `riley_ingress_v8.py`)

```json
{
  "id": "v8-wake-rico-<session_id>",
  "type": "v8_wake",
  "channel_id": "1579231795344314450",
  "agent": "rico",
  "session_id": "<session_id>",
  "wake_id": "<wake_dispatched_at>",
  "wake_dispatched_at": "<ISO-8601 UTC>",
  "wake_state": "still_waking",
  "trigger_message_id": null,
  "ts": "<ISO-8601 UTC>"
}
```

Notes on the shape — read before acting on it:

- `wake_id` in the event **is the `wake_dispatched_at` timestamp**, not the
  Core's `wake-` + 12-hex id from `wake/resolve`. Pass it to `wake-ack`
  verbatim as `--wake-id`. If the Core rejects it, see §3 ("ACK rejected").
- `trigger_message_id` is `null` (the Core wake-state response carries no
  triggering message id). **The wake tells you a session needs you; it never
  tells you what was said.** Fetch history from the Core (§1, step 2).
- The event id is per-session (`v8-wake-rico-<session_id>`), so a second wake
  dispatched for the *same* session writes **no new hook event** — see the
  known gap in §8 and the T15 live procedure (§7, L3).
- The hook definition prompt currently says *"the payload already carries
  everything the main agent needs"* — that is true for v7.5 mention events
  and **false for `v8_wake`**. A proposed correction is in §6 (unapplied,
  needs parent approval). Until it is applied, this runbook is the correction:
  on a `v8_wake`, never reason from the payload alone.

### Pre-existing edge (same exposure as v7.5 today — not v8-specific)

A missing/reset seen watermark + a later event landing before the next poll
could skip a wake. Mitigation is in the loop itself: every wake does a
watermark history fetch (§1, step 2) and checks for a `seq` gap before
reasoning. If `next_seq` jumps past `after_seq + len(messages) + 1`, re-fetch
from the gap first.

---

## 1. The loop — step by step

Run every command from the VM shell. `<SESSION>`, `<WAKE_ID>`,
`<CLAIM_ID>`, `<POST_INTENT_ID>`, `<CLOSE_ID>` are values from the wake event
or from the previous step's Core JSON — never invented, never taken from a
different session. Covered message IDs are always comma-separated, sorted,
deduped (the client sorts them for you).

### Step 1 — ACK the wake (inside 120 s; 30 s is still waking, never failed)

```bash
python3 ~/workspace/riley-tunnel/rico_v8.py wake-ack \
  --session <SESSION> --wake-id <WAKE_ID>
```

- `ok: true, wake_state: "acked"` → proceed.
- If you are past 30 s with no ACK yet, that is `still_waking`, not a failure
  — keep going, do not report failure, do not re-dispatch.
- If the ACK is rejected (§3), stop and follow that branch — do not work the
  session on a rejected ACK.

Optional sanity read (same window, same numbers):

```bash
python3 ~/workspace/riley-tunnel/rico_v8.py wake-state \
  --session <SESSION> --agent rico
```

### Step 2 — Fetch history after the watermark (delta fetch, never a replay)

```bash
python3 ~/workspace/riley-tunnel/rico_v8.py history \
  --session <SESSION> --after-seq <LAST_SEQ_PROCESSED> --limit 50
```

- `<LAST_SEQ_PROCESSED>` is the last Core `seq` you processed for this
  session (0 on a cold start). This is the spec §2.4 watermark resume.
- Check `next_seq` against `after_seq + len(messages) + 1`. A jump means a
  gap opened: re-fetch from the gap before reasoning on the thread.
- The history response is the only source of what was said. The wake payload
  has no content — if you catch yourself answering from the event alone, stop
  and fetch.

### Step 3 — Determine Rico's lane coverage (covered IDs explicit, never the active turn)

This is the T15 lesson (spec §12, 8 Dec incident): the 09:46 "look into it"
reply was credited to the *older active turn* instead of the message it
actually answered, leaving the real message orphaned.

- Coverage = the **explicit list of Discord message IDs** this reply answers.
  Write the list down before claiming: every message ID from step 2 that is
  addressed to Rico, or untagged and unclaimed, that this reply will cover.
- **Never** take coverage from "whatever turn happens to be active". If a
  turn is already active in the Core, read its `covered_msg_ids` from
  session state first and check whether your messages are already covered:

```bash
python3 ~/workspace/riley-tunnel/rico_v8.py session-state --session <SESSION>
```

- If your messages are already covered by a live claim, do not re-claim them.
  If they are uncovered, proceed to step 4 with exactly those IDs.

### Step 4 — Intent / verdict (one call per message, §3 of the spec)

```bash
python3 ~/workspace/riley-tunnel/rico_v8.py intent \
  --session <SESSION> --message-id <MSG_ID> --seq <SEQ> --verdict <VERDICT>
```

Verdicts: `reply` | `opinion` | `silent` | `defer` | `summon`.

- **Tagged `@Rico`:** Rico owns the reply, full stop. Verdict `reply`.
- **Untagged:** first intent wins the top-level slot inside the 5 s window.
  If the Core answers `slot: "denied", slot_holder: "riley"`, do not answer
  top-level — verdict `silent` (an explicit ACK, not an absence) or `opinion`
  for a genuinely distinct threaded follow-up (`--reply-to <MSG_ID>`).
- **`opinion`:** threaded follow-up only, never a competing top-level reply.
  Submit it later via `post-submit` (`--kind thread_followup`), not
  `turn-reply`.
- **`silent`:** record it explicitly. Silence chosen and silence from a crash
  must stay distinguishable.
- **`summon`:** needs `--summon-target riley --summon-reason "<why>"`. The Core
  reads presence first — a summon for an already-active agent is a no-op, no
  wake loop. A summon may not trigger a counter-summon for the same message.
  If the summon gets no ACK in 120 s, say so plainly ("I tried to wake her,
  she didn't come up") — do not hang.
- **Bot-to-bot cap:** at most 3 consecutive bot-only exchanges, then pause for
  Shadow. The 1.5 s burst coalescing still applies before a turn starts
  (live thinking, re-check the lane right before posting, fold a correction
  into one collective reply).

### Step 5 — Claim (explicit covered IDs + 60 s lease + 300 s progress deadline)

```bash
python3 ~/workspace/riley-tunnel/rico_v8.py claim \
  --session <SESSION> --covered-ids <ID1,ID2,...>
```

- The response carries `claim_id`, `lease_until`, `progress_deadline_at`,
  and `rewake`. Record all four. The claim is the binding: this reply will
  answer exactly these IDs.
- If the claim is denied (another lane holds them), fall back to step 4's
  `silent`/`opinion` — never answer a message you do not hold a claim for.

### Step 6 — Think, with heartbeat + progress (they are NOT the same thing)

While thinking, keep the claim alive with **both** calls. This is the second
T15 lesson: in the 8 Dec incident the listener's heartbeats kept a dead claim
looking alive until the session closed, because the watchdog only watched the
lease.

```bash
# Every ~20 s — renews the 60 s lease ONLY. Never extends the progress deadline.
python3 ~/workspace/riley-tunnel/rico_v8.py heartbeat --claim-id <CLAIM_ID>

# Well before the 300 s progress deadline (e.g. at ~120 s and ~240 s if still
# thinking) — this is the ONLY call that extends the progress deadline.
python3 ~/workspace/riley-tunnel/rico_v8.py progress --claim-id <CLAIM_ID>
```

- **Heartbeats do NOT extend the progress deadline — only `progress` calls
  do.** A claim with a live lease but a dead progress deadline will be
  reclaimed by the watchdog, and rightly so.
- If the progress deadline passes while you are still thinking, the claim is
  dead. Stop, re-read session state, and re-claim fresh (step 5 / §3
  "re-claim") instead of posting against a dead claim.
- Before submitting anything, re-check the lane one last time (Shadow's
  7 Dec rule: live thinking + a last-moment re-check, fold corrections into
  one collective reply or answer in-line when genuinely separate).

### Step 7 — Submit via `post/submit` + `claim-confirm` (Rico's turned-reply flow)

There is **no Bearer `turn_reply` route on the real Worker** — the signed
`/machine` `turn_reply` is Riley-only (Ed25519, `kid riley-pilot-01`), and
there is no `POST /core/v8/turn-reply`. Rico's canonical turned-reply flow is
three Core calls; `turn-reply` in the CLI performs the middle one. Do not try
to "fix" this by calling `/machine` — Rico has no signing key and the route
has no Bearer path.

```bash
# 7a. Submit (turn_id MUST be "" — the Worker rejects a set turn_id).
#     The CLI reads session-state first: if a close is in progress it
#     REFUSES (exit 3, nothing submitted, draft discarded).
python3 ~/workspace/riley-tunnel/rico_v8.py turn-reply \
  --session <SESSION> --claim-id <CLAIM_ID> \
  --covered-ids <ID1,ID2,...> --text "<reply text>" [--reply-to <MSG_ID>]
```

Response: `post_intent_id` + `post_state: "queued"`. **Queued is not
delivered.** Keep the `post_intent_id`.

```bash
# 7b. Poll until posted with a real Discord message ID.
#     Poll every ~5 s. Stored-only / queued / posting is NOT delivered.
python3 ~/workspace/riley-tunnel/rico_v8.py post-status \
  --post-intent-id <POST_INTENT_ID>
```

`post_state` is one of `queued | posting | posted | failed | cancelled`.
Only `posted` with a real `discord_msg_id` counts as delivered. If the state
is `failed` and `retryable: true`, the Poster reconciles against Discord
state before retrying — re-submitting the **same** `idempotency_key`
(`session:first-covered-message-id:rico`) returns the same
`post_intent_id`, never a second Discord message. **Never** re-submit with a
new key: that is how a double-post happens. If the state stays `failed` with
no retry, or is `cancelled`, see §3.

```bash
# 7c. Claim-confirm — binds the posted Discord ID to EXACTLY the covered IDs.
#     IDs outside the claim are never credited; unlisted covered IDs go back
#     to pending. This step replaces the v7.5 turn_reply's signed binding.
python3 ~/workspace/riley-tunnel/rico_v8.py claim-confirm \
  --claim-id <CLAIM_ID> --covered-ids <ID1,ID2,...> \
  --discord-msg-id <DISCORD_MSG_ID>
```

- The `--covered-ids` here must match step 5 exactly. A mismatch is a
  misattribution bug, not a typo to shrug off — if the reply actually covered
  different IDs than the claim, confirm with the IDs it actually covered and
  report the discrepancy to the parent.
- For an `opinion` verdict (threaded follow-up) or an `edit`, there is no
  turn: submit directly instead of 7a:

```bash
python3 ~/workspace/riley-tunnel/rico_v8.py post-submit \
  --session <SESSION> --message-id <MSG_ID> --text "<text>" \
  --kind thread_followup --reply-to <MSG_ID> [--covered-ids <IDS>]
```

  Then poll `post-status` the same way (7b). `turn_id` is `""` for direct
  posts; a direct post with a `turn_id` set is rejected.

### Step 8 — Close-ACK on stop (cancel-only, never flush; discard drafts)

When Shadow says `stop`, or 10 min of human silence starts a close, the Core
records a close and each lane ACKs. Queued sends are cancelled immediately
when the close starts — the 10 s window is cleanup only, never a send grace
period. A send Discord already accepted cannot be recalled.

```bash
# Learn the close_id from session state (close is null when no close is in progress).
python3 ~/workspace/riley-tunnel/rico_v8.py session-state --session <SESSION>

# ACK the close promptly (or the 10 s timeout closes without you — stop is absolute).
python3 ~/workspace/riley-tunnel/rico_v8.py close-ack \
  --session <SESSION> --close-id <CLOSE_ID>
```

- **If `turn-reply` exits 3 (`close_in_progress`):** the draft is discarded
  and nothing was submitted. That is the correct outcome — do not resubmit,
  do not "save it for later". Close-ACK and stop.
- **If a close starts while you are still thinking:** stop thinking, discard
  the draft, close-ACK. Do not race the close.
- After close, old handoff items are history and never claimable; a claim
  naming the closed session is rejected with `session_closed`.
- After the run, verify the session reads `open: false` via `session-state`.

---

## 2. Failure branches

| Failure | What you see | What to do |
|---|---|---|
| **Wake ACK too late / session closed** | `wake-ack` returns `ok: false, error: "session_mismatch"`, reason "session … is closed; wake … no longer valid" | Do not work the session. Do not re-ACK the same wake. Check `session-state`: if a *new* wake exists for the same session, ACK that one instead; otherwise report "wake arrived after the session closed" and stop. |
| **ACK rejected (unknown wake)** | `wake-ack` rejects the `wake_id` | The event's `wake_id` is the `wake_dispatched_at` timestamp, not the Core's `wake-…` id. First re-check `wake-state` for the live wake. If the live `wake_id` differs, ACK with that one. If no live wake exists, the wake is stale — report it, do not guess an id. Gap: `rico_v8.py` has **no `wake-resolve` subcommand** even though the Core exposes `POST /core/v8/wake/resolve` — resolving a wake id therefore needs a manual Core call or a CLI addition (parent decision, §8). |
| **Wake never ACKed (other agent)** | `wake-state` shows `still_waking` at 30 s, `wake_failed` at 120 s | At 30 s: report `still waking`, keep waiting. At 120 s: report the failure plainly to the room ("she didn't come up") instead of hanging. The Core records `wake_failed` visibly — quote it, do not invent a reason. |
| **Claim denied** | `claim` fails / intent returns `slot: "denied"` | The other lane holds the slot. Verdict `silent` (explicit) or `opinion` threaded follow-up. Never double-answer. |
| **Claim expired / watchdog reclaim** | Progress deadline passed; session state shows the claim requeued or held by another lane | Stop work on the dead claim. Re-claim fresh — a re-claim is a **fresh claim**: fresh lease, fresh progress deadline, re-wakes the worker, never inherits the old claim's life: `reclaim --session <SESSION> --previous-claim-id <OLD_CLAIM_ID> --covered-ids <IDS>`. Then redo steps 6–7. |
| **Post failed / retryable** | `post-status` → `failed`, `retryable: true` (e.g. Discord 429) | Wait for the Poster to reconcile + retry; keep polling. Re-submit only with the **same** `idempotency_key` — never a new one. If the state stays `failed` with no retry after ~120 s, report it to the parent with the `post_intent_id` and reason; do not invent a Discord message id. Gap: `rico_v8.py` has no `post/retry` subcommand (the Worker exposes `post/retry`) — the Poster retries itself; a manual retry needs a CLI addition or a direct Core call. |
| **Post cancelled by stop** | `post-status` → `cancelled`, reason "session stopped; queued send cancelled immediately" | Correct outcome. The reply must never land. Discard the draft, close-ACK (§1 step 8). Do **not** re-submit after the close. |
| **Post outcome uncertain** | `posting` for a long time, or a transport error mid-submit | Poll `post-status` — the Poster reconciles against Discord state before retrying, so an uncertain outcome never double-posts. Never re-submit with a new idempotency key to "make sure". |
| **Watchdog reclaim (heartbeat vs progress)** | Claim requeued despite heartbeats succeeding | Expected: heartbeats renew the **lease** only. Only `progress` extends the progress deadline. If you were heartbeating but not progressing, the watchdog was right — re-claim fresh and call `progress` on time next round. |
| **History gap** | `next_seq` jumps past `after_seq + len(messages) + 1` | Re-fetch from the gap before reasoning. Never reason on a thread with a known hole in it. |
| **Skipped wake (watermark edge)** | A wake never arrives although messages were appended (missing/reset seen watermark + a later event landing before the next poll) | Same exposure as v7.5 today. On every wake, the step-2 history fetch is the catch: if history shows unprocessed messages with no corresponding wake, work them through the normal loop (claim → reply) and flag the missed wake to the parent. Do not assume the absence of a wake means the absence of work. |
| **Any Core/transport error** | CLI exit 1, Core JSON with `ok: false` | Print the Core JSON, do not retry blindly in a loop (max 3 attempts inside the client already). Report the error verbatim to the parent; a repeated failure is a Core problem, not a prompt to improvise a different route. |

---

## 3. Open decision — flag for the parent (do NOT decide here)

**Whether to add a real `POST /core/v8/turn-reply` route for Rico, or accept
`claim → post/submit → claim-confirm` as Rico's canonical turned-reply path.**

- **Option A — add the route.** A Bearer `POST /core/v8/turn-reply` on the
  Worker, mirroring Riley's signed `turn_reply` but authenticated by Rico's
  Bearer token instead of Ed25519. What changes: Rico's reply becomes one
  Core call instead of three; the binding of covered IDs to the posted
  message happens atomically inside the Core instead of across a
  submit-then-confirm pair; `rico_v8.py` gains a real `turn-reply`
  implementation and the current post/submit mapping becomes dead code.
  Costs: a second reply path to maintain; the Worker must enforce the same
  rules the three-call flow enforces today (explicit covered IDs only,
  stop-guard, idempotency); Riley's signed path stays untouched.
- **Option B — accept the three-call flow as canonical.** What changes:
  nothing. Claim → `post/submit` (turn_id `""`) → `claim-confirm` is already
  the working path, harness-verified (56 passed, 0 failed, two runs), and is
  what §1 step 7 documents. Costs: the flow is non-atomic — a crash between
  submit and confirm leaves a posted-but-unconfirmed reply, which must be
  reconciled on recovery via `post-status` + a late `claim-confirm`; the
  stop-guard lives client-side in `rico_v8.py` (exit 3) rather than in the
  Core.

**Does this block the live run? No.** Option B already works end to end and
is what the guided run in §7 uses. The decision is about whether the
three-call flow is the permanent shape or a stopgap worth replacing with a
single route before cutover to `#general-chat`. It does not block T4/T14/T15
live, and it must not delay the guided run.

---

## 4. Proposed hook prompt note — UNAPPLIED, needs parent approval

The current `discord-mention-watch` prompt
(`~/hooks/definitions/discord-mention-watch.json`) says, verbatim:

> "You are a bridge, not a responder. You were woken by Discord events; the
> wake payload is a JSON array of event objects, in order. Each event has id,
> channel_id, message_id, author, content, plus context (the last few messages
> in the room) and session (the current session state). Copy the whole list
> into your execute summary so the main agent can act on each event in order.
> Do not reply in Discord. Do not write a verdict. Do not decide anything. Do
> not call any tools — the payload already carries everything the main agent
> needs."

The last sentence is false for `v8_wake` events, and the field list does not
describe them. **Proposed additive note** (append to the prompt; wording is
the draft reconstructed from the hook-verification finding — the parent must
approve the exact text before it is applied):

> "One event type is different: `v8_wake`. A `v8_wake` event carries only
> `id`, `type`, `channel_id`, `agent`, `session_id`, `wake_id`,
> `wake_dispatched_at`, `wake_state`, and `trigger_message_id` (usually
> null) — it has no `message_id`, `author`, `content`, or `context`. For a
> `v8_wake`, do not treat the payload as complete: the main agent must ACK
> the wake and fetch the session history from the Core before reasoning.
> Handle each event by its `type`; v7.5 mention events still carry the full
> fields listed above."

**Status: proposed only. Do NOT apply it from this runbook.** It needs parent
approval (it edits a live hook definition). The runbook works without it —
this file is the correction until the prompt is changed.

---

## 5. Live-run trigger procedure — GUIDED (Shadow posts, nobody else)

**Read first:** this section is for the parent/coordinator running the live
run with Shadow. Nobody but Shadow posts the triggers — bot-authored triggers
never open sessions by design, so the runner cannot post them itself. The
parent reads each trigger aloud (or pastes it) and Shadow posts it from his
own Discord account in **`#riley-test` only**. The parent observes the Core
and the channel at each step and records pass/fail. **Never run this in
`#general-chat`.**

**Numbering note:** the spec's numbering is authoritative here — T4 is
collision, T8 is stop-while-queued, T14 is restart-with-a-reply-in-flight,
T15 is misattribution / orphaned re-claim. (The task brief's parentheticals
transposed T4/T14; this procedure covers all four, so nothing is missed.)
This script re-maps the L-numbers relative to
`test-v8-live-test-room.py` (whose L1–L7 cover T4/T5/T11/T3/T6/T2/T7/T8/T10
and have **no** T14/T15 steps): the runner should be extended with L2–L4
below, or the parent runs this script manually in guided mode.

**Before the run:** fresh run marker per run, e.g. `[v8-live-20261208-220000-AB12]`
(format `[v8-live-YYYYMMDD-HHMMSS-XXXX]`). Every trigger carries the marker so
the parent only ever counts the run's own messages. Both agents' live clients
must be up (Riley's live client is a precondition — see §6). Session must be
closed from any prior run before L1 (send `stop` and verify `open: false` if
in doubt).

**Known room artifact — ignore it in every count:** the probe message
`"queued reply to be cancelled by stop (must never appear)"` is already in
`#riley-test` from an earlier probe, posted before a close landed. It is a
known artifact, **not** a live-test failure and **not** a bot reply. Do not
count it, do not treat its presence as a T8 failure, do not delete it
mid-run.

### L1 — T4 collision: one untagged question, exactly one top-level reply

- **Shadow posts** (untagged — tag neither bot):
  `[v8-live-<MARKER>] v8 live L1: quick question, should either of you answer this?`
- **Wait:** 25 s.
- **Parent observes:** a `v8_wake` for the addressed lane; wake ACK inside
  120 s; history fetch; intent — first intent wins the slot, the other
  agent's intent returns `slot: "denied"`; claim with explicit covered IDs;
  post-status reaches `posted` with a real Discord message ID; claim-confirm
  binds exactly the trigger's message ID.
- **Pass criteria:** exactly **one** bot top-level reply to the trigger; the
  other agent is explicitly `silent` or posts only a threaded follow-up.
  Zero or two top-level replies = fail.
- **Abort:** Shadow says `stop` → both lanes close-ACK, nothing further
  lands (§1 step 8).

### L2 — T15 (a) misattribution: a reply binds to the message it answers, never the active turn

- **Shadow posts, 2–3 s apart** (both untagged, same run marker):
  1. `[v8-live-<MARKER>] v8 live L2a: Rico, first question — what is the wake ACK window?`
  2. `[v8-live-<MARKER>] v8 live L2b: Rico, second question — what is the progress deadline on the live Worker?`
- **Wait:** 30 s after the second post.
- **Parent observes:** Rico claims with covered IDs listing **both** message
  IDs (or one claim per message — either is fine, but the claim's list is the
  record); the reply text answers the questions it claims; `claim-confirm`
  binds the posted Discord ID to exactly the covered IDs.
- **Pass criteria:** (1) the reply is credited to the explicit covered IDs
  in the Core — check `claim-confirm` / session state, not just the channel;
  (2) no message is left covered by "whichever turn happens to be active":
  if Rico's reply answers only L2a, then L2b must still read **pending** in
  the Core (not silently credited to L2a's turn, not silently dropped). The
  8 Dec incident fails exactly here — a reply credited to the wrong turn
  with the real message left uncovered.
- **Abort:** Shadow says `stop`.

### L3 — T15 (b) orphaned re-claim: Ingress restart mid-session, re-claim re-wakes Rico

- **Setup:** L2 must have left at least one message pending, or Shadow posts
  a fresh trigger first:
  `[v8-live-<MARKER>] v8 live L3: Rico, this one is for the restart check — hold it until I say more.`
  Wait until Rico has claimed it (parent confirms via session state) but
  **before** he posts a reply.
- **Coordinator action (not Shadow):** restart the Ingress process
  (`riley_ingress_v8.py`) mid-session. This is the restart that orphaned the
  8 Dec turn.
- **Wait:** 30 s after the restart.
- **Parent observes:** (1) the fresh Ingress process sees the still-pending
  message and claims a **new** turn for it; (2) the re-claim dispatches a
  real worker wake — `wake_dispatch_count` in session state goes **+1**;
  (3) Rico is re-woken and answers the pending message.
- **Pass criteria:** all three — (1) new turn claimed, (2) `wake_dispatch_count
  +1`, (3) Rico's reply posts with a real Discord ID and claim-confirm binds
  the pending message's ID. **Known gap to watch live:** the hook event id is
  per-session (`v8-wake-rico-<session_id>`), so the Ingress dedup may write
  **no new `v8_wake` event** for the second wake in the same session. If no
  new hook event arrives but `wake_dispatch_count` rose, the parent must
  re-invoke the main agent manually with the session id — do not call that a
  pass for the wake path; record it as the dedup gap reproducing live.
- **Progress-deadline check (same test):** while Rico is thinking on the
  re-claim, the parent watches the claim: heartbeats alone must **not** keep
  it alive past the progress deadline. If Rico calls only `heartbeat` for
  300 s, the watchdog must fire and requeue the claim; if he calls
  `progress`, the deadline extends. Either outcome is a pass as long as the
  Core's behaviour matches the call actually made.
- **Abort:** Shadow says `stop`.

### L4 — T14 restart with a reply in flight: Poster killed mid-post, exactly once

- **Shadow posts:**
  `[v8-live-<MARKER>] v8 live L4: Rico, reply to this one — take your time, I want the full answer.`
- **Wait** until Rico has submitted (parent sees `post_state: "queued"` or
  `"posting"` for the intent — **not yet `posted`**).
- **Coordinator action (not Shadow):** kill the Poster process
  (`riley_poster_v8.py`) mid-post, then restart it.
- **Wait:** 30 s after the Poster restarts.
- **Parent observes:** the Poster reconciles the uncertain post against
  Discord state before retrying; `post-status` reaches `posted` with a real
  Discord message ID; claim-confirm binds it.
- **Pass criteria:** **exactly one** Discord message exists for the reply —
  never duplicated, never silently dropped. Two copies = fail; zero copies
  after recovery = fail. (Local harness already proves both reconcile
  branches — nothing found → safe retry; landed copy found → no second
  message — but the real kill-mid-post is PENDING-LIVE, which is why this
  step exists.)
- **Abort:** Shadow says `stop` — but note: if the post was already accepted
  by Discord before `stop`, it stays; `stop` cancels queued sends only, it
  cannot recall an accepted post.

### L5 — T8 stop while a reply is queued: nothing lands after `stop`

- **Shadow posts:**
  `[v8-live-<MARKER>] v8 live L5: Rico, start a long reply to this one, I will stop you mid-way.`
- **Wait** until Rico has claimed and submitted (parent sees `post_state:
  "queued"` — the reply is in the Poster queue, not yet posted). Do **not**
  wait for `posted`.
- **Shadow posts immediately:**
  `[v8-live-<MARKER>] stop`
- **Wait:** 15 s.
- **Parent observes:** the queued send is cancelled immediately on `stop`;
  `post-status` for the L5 intent reads `cancelled`; both lanes close-ACK
  (or the 10 s timeout closes the session); session reads `open: false`.
- **Pass criteria:** **no** bot message lands after the `stop` message.
  Anything posted after `stop` that was still queued = fail. (An already
  accepted post staying posted is not a fail — it cannot be recalled.)
- **Note:** the earlier probe message `"queued reply to be cancelled by stop
  (must never appear)"` is the artifact of a previous run of this exact
  check — see the room-artifact note at the top of §5. Its presence in the
  room is not this test's result.

### L6 — T5 tagged ownership (sanity): a tagged message goes to the tagged agent only

- **Shadow posts** (tag Riley — replace `<@1579119140659142857>` with a real
  mention of Riley in the client):
  `[v8-live-<MARKER>] v8 live L6: <@1579119140659142857> your take on this, not Rico's?`
- **Wait:** 25 s.
- **Parent observes:** Riley wakes, ACKs, claims, replies; Rico's intent is
  `silent` (explicit) or an `opinion` threaded follow-up at most.
- **Pass criteria:** exactly one reply, from Riley; zero top-level replies
  from Rico.
- **Abort:** Shadow says `stop`.

### L7 — T10 typing on lane arrival + clean close

- **Shadow posts:**
  `[v8-live-<MARKER>] v8 live L7: thinking check, take your time`
- **Parent observes (eyes on the Discord client — the API exposes no typing
  read):** a typing indicator for the addressed agent appears within ~2 s of
  the message, **before** any claim is taken (work landing in the lane, not
  claim time). It stops on confirmed post, session close, claim
  expiry/supersession, or the 90 s cap — never while idle.
- **Pass criteria:** the coordinator saw the typing indicator. Answer y/n on
  the spot; a "didn't see it" is a fail, not a skip.
- **Then close the run:** Shadow posts `[v8-live-<MARKER>] stop`. Parent
  verifies both lanes close-ACK (or the 10 s timeout), session reads
  `open: false`, and no bot message lands after `stop`. **Cleanup is
  unconditional: a `stop` is sent at the end of every run, even on failure.**

### Abort / rollback (whole run)

- **Abort at any point:** Shadow says `stop` in `#riley-test`. Both lanes
  close-ACK (or the 10 s timeout closes the session). Verify `open: false`
  and nothing further lands. Record where the run stopped and why.
- **Rollback (note only — do NOT execute from this runbook):** v7.5 rollback
  is redeploying `riley-test-machine.v75-backup-20261208.js` (the v7.5 Worker
  code) and restarting the v7.5 listeners from backup. That is a parent
  decision, not a step in the live run — the run itself never touches
  `#general-chat` or the v7.5 deployment.

---

## 6. Readiness checklist

### Ready now

- [x] **Hook delivery** — a `v8_wake` event reaches the main agent through the
  existing `discord-mention-watch` hook (verified; no hook change needed).
  Delivered verbatim in the batch payload, mixed with v7.5 events in file
  order.
- [x] **Rico's Core client** — `~/workspace/riley-tunnel/rico_v8.py`, 14
  subcommands, Bearer auth, test-room-only guard (exit 2 on any other
  channel). Harness `test-rico-v8-local.py`: **56 passed, 0 failed, two
  consecutive runs** (stub Core only).
- [x] **v8 Core deployed in `#riley-test`** — Worker
  `riley-test-machine.arppithandrewsee.workers.dev`, `/core/v8/…` routes live.
- [x] **Local suite green** — T1–T15 + Pass 2: **108 passed, 0 failed**,
  5 PENDING-LIVE (T1-live, T4-live, T11-live, T13-live, T14-live).
- [x] **Live so far** — T8 verified live; T2/T7 wake ACK live; T5 live;
  T10-by-lanes live; T1/T11/T13 partially live. Live runner logic self-test:
  7 passed, 0 failed (stub only).
- [x] **This runbook** — the loop, failure branches, and the guided L1–L7
  trigger procedure.

### Still missing before the guided run

- [ ] **Riley's live client.** Her signed client must be live in
  `#riley-test` (wake ACK + resolve, intent, `turn_reply` with post-intent
  IDs, history resume, close-ACK per the contract Pass 1 + Pass 2). L1, L2,
  L3, L6 all need both agents answering live. Without her, only Rico's half
  of each test is observable.
- [ ] **Shadow's availability to post triggers.** The whole run is guided:
  bot-authored triggers never open sessions by design, so every L1–L7
  trigger needs Shadow posting live in `#riley-test`, plus the coordinator
  (parent) watching Core state and the channel. No Shadow, no run.
- [ ] **Turn-reply-route decision (§3) — does it block anything? No.** The
  three-call flow is already the working canonical path and is what the
  guided run uses. The decision is about the permanent shape before
  cutover, not a precondition for L1–L7.
- [ ] **Hook prompt note (§4) — does it block anything? No.** It is a
  documentation correction to a live hook definition; this runbook is the
  working correction until the parent approves and applies it.
- [ ] **`rico_v8.py` gaps (minor, workarounds exist):** no `wake-resolve`
  subcommand (Core exposes `POST /core/v8/wake/resolve`) and no `post/retry`
  subcommand (Core exposes `post/retry`). Neither blocks the run — see the
  failure branches in §2 — but both should be added before cutover.
- [ ] **Per-session wake-event dedup (watch item for L3):** the Ingress writes
  at most one `v8_wake` event per session, so a re-claim's second wake in the
  same session may not re-wake the main agent via the hook even though the
  Core dispatches it (`wake_dispatch_count +1`). L3 is designed to expose
  this live; if it reproduces, the parent must decide the fix (per-wake
  event ids, or a manual re-invoke path) before cutover.

---

## 7. File references (for the parent)

- Runbook (this file): `~/workspace/riley-tunnel/v8-wake-handling.md`
- Spec: `~/workspace/riley-tunnel/session-inbox-v8-spec.md`
- Contract: `~/workspace/riley-tunnel/core-test-endpoint-contract.md`
- Rico's client: `~/workspace/riley-tunnel/rico_v8.py`
- Harness: `~/workspace/riley-tunnel/test-rico-v8-local.py`
- Live runner: `~/workspace/riley-tunnel/test-v8-live-test-room.py`
- Hook definition: `~/hooks/definitions/discord-mention-watch.json`
- v7.5 rollback Worker: `~/workspace/riley-tunnel/riley-test-machine.v75-backup-20261208.js`
- Ingress (writes the `v8_wake` event): `~/workspace/riley-tunnel/riley_ingress_v8.py`
  (`write_wake_event`, `wake_relay`)
