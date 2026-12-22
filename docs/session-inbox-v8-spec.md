# Session inbox v8 — split the listener into ingress, core, and poster

**Status:** UN-BENCHED 8 Dec 2026 evening IST — Shadow's S3 exams ended Tue 8 Dec 16:00 IST, so the bench condition expired. Riley's 8 Dec review: ready for a test-room build once the four contradictions (§13) are fixed. Build in `#riley-test` first; v7.5 stays live in `#general-chat` until v8 is built, verified, and cut over. Nothing built yet.
**Date:** 2026-12-07, evening IST — written after Shadow's redesign message in the Discord bridge side chat.
**Supersedes:** nothing yet. v7.5 stays live in `#general-chat` until v8 is approved, built, verified, and cut over.
**Author:** Rico, from Shadow's plan + the refined reply already sent in the side chat.

## 0. What v7.5 actually is today (verified, not assumed)

- Worker `riley-test-machine` health: `session-inbox-v7.5`, verified live 2026-12-07.
- Four services active: `discord-listener.service` (main, `--tag-only` on `#general-chat` `1579078115546898613`), `riley-general-listener.service`, `riley-test-listener.service`, `discord-listener-riley-test.service`.
- Last live session closed cleanly on `stop` at 20:01 IST (log: `SESSION closed (Shadow said stop)`).
- Riley + Rico typing indicators are live in the session-inbox listener (built and verified locally by the typing coordinator, then deployed; `riley_bot.py` now has a `typing` subcommand).
- The 1.5 s burst coalescing (`DEBOUNCE_SECONDS = 1.5` in `riley_test_listener.py`) stays. It works and is separate from anything below.

## 1. Why v7.5 is flaky — the structural diagnosis

Shadow's word for it is right: flaky by design, not by one bug. Today three pieces each do several jobs, and a failure in any one of them looks like a failure of all of them:

| Piece today | Jobs it currently does |
|---|---|
| `discord_listener.py` (main listener) | Discord poll/gateway, session tracking, mention routing, event writing, Rico typing |
| `riley_test_listener.py` (session-inbox listener, general + test instances) | Inbox polling, turn claims + heartbeats, GitHub wake dispatch, Riley reply posting, Rico handoff events, timeline posts, Riley + Rico typing |
| `riley-test-machine.js` Worker / Durable Object `SessionInbox` | Session state, per-lane claims, handoff creation + one-round-trip enforcement, watchdog, signing verification |

Concrete symptoms already seen live, all explained by this split being absent:

1. **Silence is ambiguous.** When Riley didn't answer the Asus batch, nobody could tell from the outside whether she chose silence, never got the message, or her wake never fired. (Her wake had been paused and was never armed for that round.)
2. **A bot mention doesn't wake.** Riley did not wake on Rico's mention of her in `#general-chat` — mention detection / wake triggering only covered human mentions in that path.
3. **One process dying kills everything downstream.** The 2026-12-07 ~19:17 IST VM restart left `#general-chat` half-migrated: `@Rico` tags worked, Riley wasn't wired in yet, both `#riley-test` listeners were dead. The health watch only restores the main listener.
4. **Posting is a shared responsibility.** Riley replies are posted by the session-inbox listener; Rico replies go through the main agent + helper; typing lives in two places. A duplicate or a lost reply has no single owner to blame or fix.
5. **No visible failure mode.** A wake that never fires, a claim that never lands, a reply stuck in a queue — all of these currently fail silently.

**Design principle for v8:** each system does exactly one job, owns its own health, and every silent outcome becomes an explicit, visible state. If an agent is silent, it must say so (an explicit silent ACK). If a wake fails, the inbox says so. If a post fails, the poster says so.

## 2. The split — three systems

### 2.1 Ingress (the listener) — read only, never decides

- **One job:** hold the Discord read path, normalise each message into an event, append it to the Core. Nothing else.
- **No** waking, **no** session decisions, **no** posting, **no** typing, **no** verdicts.
- Event schema (append-only, deduplicated by Discord message ID — as today):
  `event_id, channel_id, message_id, author, author_id, content, message_timestamp, mentions[] (by Discord user ID, never by literal "@Name" text), session_id, seq, received_at`
  - `mentions[]` must include bot-authored mentions. This is the exact gap from tonight: a mention is a mention, whoever authored it.
  - `seq` is a per-channel sequence number stamped by the Core on append, so agents process in order and can spot a late or missing event instead of reasoning on a stale thread.
- **Backfill on reconnect.** If the listener restarts, it re-reads channel history from its last watermark (`?after=` + `?before=` drain, as `drain_channel` does today) and appends anything missed. A restart must never again mean messages silently vanish — cf. the 05:17 IST restart that wiped both `#riley-test` listeners and the 21:15–21:43 IST deaf window.
- Poll cadence unchanged: 5 s closed / 2 s open (today's adaptive cadence; ~2.5 req/5 s, inside Discord rate limits).
- Health: its own heartbeat. A dead ingress looks like a dead ingress, not a dead everything.

### 2.2 Core (the inbox / session state) — the only stateful piece

- **Lives where it lives today:** the Durable Object `SessionInbox` in `riley-test-machine.js`, one instance per channel (`idFromName(channel_id)`). Keep the Durable Object — Riley already agreed it is the right fit for atomic claims (KV cannot enforce them: ~60 s propagation, ~1 write/s/key, no read-your-writes).
- **Owns:** sessions, sequence numbers, presence, wake triggers, fan-out, coverage tracking, handoff state, watchdog.
- **Owns nothing else:** no Discord reads, no Discord writes, no typing.
- **Kept from v7.5 unchanged:** per-lane generation counters (Riley's correction — a message to Rico must never abort Riley's in-flight draft), explicit `covered_ids` only, claim lease 60 s + heartbeat every 20 s, 5-minute stuck watchdog → requeue, 3 attempts → visible dead-letter, stop cancels unsent replies, one-round-trip handoff enforcement, Ed25519 signed `turn_reply` canonical (v7.3–v7.5), Bearer `/inbox/handoff` binding (`session_id` + `handoff_ref`, one return per handoff).
- **New in v8:**
  - **Presence as a fact.** Each agent's presence = last heartbeat / ACK time in the Core. Nobody guesses it; the active agent reads it from the Core before summoning.
  - **Wake with a visible failure mode.** When a wake is triggered, the Core records `wake_dispatched_at`. At 30 s with no ACK the Core shows `still waking`, not `failed` — Riley's wake path has taken ~90 s before (Riley review, 7 Dec). Only after 120 s does it mark `wake_failed` (Riley review, 8 Dec: start with 120 s for failure), visible to the other agent and to Shadow — instead of the message silently dropping, as the Asus batch did.
  - **Wake stays GitHub-as-call, not inbox-as-call (Riley review, 7 Dec; reaffirmed 8 Dec).** GitHub stays marker-only — her wake gets a verified marker, not a custom payload, and she fetches the session from the Core after waking. The session and message IDs live in the Core; the woken agent fetches them after waking (§2.4). No history rides along with the wake itself.
  - **Stop is two-phase** (see §5). Close requires the other lane's ACK or a timeout (cleanup only); closing cancels the Poster queue — it never flushes a queued send after `stop`.
  - **Confirm binds to covered IDs.** A reply confirms exactly the message IDs it covers — never whichever turn happens to be active. (§9 T15; 8 Dec incident.)
  - **Claim progress deadline (8 Dec incident).** A claim carries a post/progress deadline of its own, independent of the lease heartbeat. The stuck watchdog fires on no progress — not on no heartbeat — so a listener renewing its own lease can never keep a dead claim alive. A re-claim is a fresh claim: it re-wakes the worker, it never inherits the old claim's life. (§9 T15.)
  - **No history pushed with events.** Each event carries only itself: the message, author, mentions, seq, timestamp. Both agents are main agents — they hold the session context themselves once woken. Nothing is re-sent per message (§2.4).

### 2.3 Poster (egress) — the only thing that writes to Discord

- **One job:** own every Discord write — replies, threaded follow-ups, edits, typing indicators. Agents never touch Discord directly.
- **Contract:** an agent submits a **post intent** — `{idempotency_key, session_id, turn_id, agent, channel_id, content, reply_to (Discord message ID or null), kind: reply | thread_followup | edit}`. `idempotency_key = session_id + message_id + agent`. The Poster queues it, handles rate limits (429 backoff, as the helpers do today) and retries, and returns the Discord message ID. A retry can never double-post: same key → same Discord message ID, returned again. And if a post's outcome is uncertain, the Poster reconciles against Discord state before retrying — the queue alone is not the guarantee (Riley review, 7 Dec).
- **Typing belongs here, not in the listeners.** Typing starts when work lands in the agent's lane (pending), not only when a claim is taken — the live fix from 8 Dec morning (verified 70 checks, 0 failed). The Poster shows that agent typing (refresh ~8 s, cap 90 s, as today). The other agent waits or queues a follow-up while a claim is live. Typing stops on confirmed post, session close, claim expiry/supersession, or cap — never while idle. This also fixes the class of bug where Rico's typing didn't show while working a handoff (fixed ad hoc in the typing build; v8 makes it structural).
- **Queue discipline on close:** closing a session cancels the Poster queue — cancel only, never flush. No post may land after close.
- **Health:** its own heartbeat. A dead poster looks like a dead poster.

### 2.4 Context on demand — a fetch route, not a push

- **Principle (Shadow, 2026-12-07):** both agents are main agents with their own reasoning and memory. They hold the session context themselves. History is never pushed with events or wakes — no fighting a local LLM's window.
- **Route:** the Core exposes an authenticated fetch — `GET /session/{session_id}/history?after_seq=N&limit=M` — returning messages in order from the Core's append-only log. Either agent calls it only when its reasoning demands it: cold start, a gap in `seq`, a compacted or lost context, or a question that needs earlier messages.
- **Watermark resume:** each agent tracks the last `seq` it processed. On (re)wake it asks for everything after its watermark — a delta fetch, not a full replay.
- **What this kills:** the wake context bundle, the rolling summary, and the per-event history push. No stale-copy divergence between two agents holding different snapshots, no payload bloat.

## 3. The agents — verdicts, not vibes

Each agent reasons over the events the Core fans out to it and returns an **explicit verdict per message**:

| Verdict | Meaning |
|---|---|
| `reply` | I own the top-level reply to this message. |
| `opinion` | I have something distinct to add — as a threaded follow-up, not a competing top-level reply. (Claiming the opinion slot still counts as claiming the reply slot.) |
| `silent` | I saw this and I am deliberately not replying. **This is an explicit ACK, not the absence of one.** |
| `defer` | Not mine / not now — leave it pending for the other agent or for Shadow. |
| `summon` | I need the other agent — summon them (see §4.3). |

**Why the explicit `silent` matters:** today silence and a crash look identical from the outside. With an explicit silent ACK, "she chose not to answer" and "she never got it" are distinguishable states, and the Core can say which one it is.

**Intent phase (collision control) — the biggest hole in the plan as first stated.** If both agents reason independently over the same untagged message, both reply and talk over each other. Fix:

- **Tagged message:** the tagged agent owns the reply, full stop. The other may only add a threaded follow-up if it has something genuinely distinct.
- **Untagged message:** first intent wins the top-level reply slot. The other stays silent, reacts, or posts a threaded follow-up only if it adds something non-duplicative. Intent claims are first-come-first-served in the Core, with a short intent window (default 5 s — open decision §7). One top-level slot, not one slot total (Riley review, 7 Dec): a distinct threaded follow-up doesn't steal the main answer.
- **Bot-to-bot turn-taking:** cap consecutive bot-only exchanges (default 3 — open decision §7), then pause for Shadow. This is the loop guard for the main run's "intelligent hybrid" requirement; it does not change the handoff's server-enforced one-round-trip rule for a single handoff item.
- **Mid-reply interference:** while one agent holds a claim, the other does not start a competing answer. It waits or queues a threaded follow-up.

**Kept:** the 1.5 s burst coalescing before claiming a turn (live thinking, re-check the lane right before posting, fold a correction into one collective reply or answer in-line when genuinely separate — Shadow's 2026-12-07 rule, "don't nerf yourself"). Coalescing is about *when* a turn starts; the intent phase is about *who* owns it. They are separate mechanisms and both stay.

## 4. Shadow's three situations, mapped onto v8

### Situation 0 — inactive, someone gets mentioned

- Listener (Ingress) sees the mention — by Discord user ID, **including bot-authored mentions** — and appends the event to the Core.
- **Only a human tag opens a session (Riley review, 7 Dec).** A bot-authored mention never opens a new session; an authenticated summon can only bring the other agent into an already-open one. If no session is open and a human tags an agent, the Core opens a session and triggers the wake (§2.2). At 30 s with no ACK the Core shows `still waking`, not `failed` (§2.2).
- **No two wake routes with different contracts.** GitHub dispatch for Rico, Riley's wake path for her — same ACK rules for both. Her GitHub comment stays marker-only (no payload); the session is fetched from the Core after waking.
- Untagged messages while inactive: context only, appended to the Core, no wake. A session opens on a mention, not on chatter.

### Situation 1 — both active

- Ingress appends every message; Core fans every event out to **both** agents' open sessions — each event on its own (§2.2–2.4); either agent fetches history via the Core route only if its reasoning needs it.
- Each agent returns a verdict per message (§3). Tagged → tagged agent owns it. Untagged → first intent wins; the other may thread a genuinely distinct follow-up or stay explicitly silent.
- Both agents decide for themselves, per message, whether it is a task for them, an opinion worth pressing, or silence — which is exactly what Shadow asked for. The Core only enforces the collision rules (one top-level reply slot, intent window, bot-to-bot cap), it does not decide content.
- Ordering is by Core `seq`, so a late or missing event is detectable, not silently reasoned-around.

### Situation 2 — one active, one inactive, the active one needs the other

- The active agent sends a `summon` verdict. The Core checks **presence as a fact** (last heartbeat/ACK): if the other agent is already active (recent heartbeat), the summon is ignored — no wake loop.
- A summon inside an open session is a **resume, not a new session**: it carries `session_id + summoning_agent + reason`. The visible Discord mention still goes in the channel for transparency (posted via the Poster, so it is deduplicated like any other post), but the wake itself goes through the Core.
- **Loop guard:** I summon Riley, she summons me, repeat forever — prevented by the presence check + the rule that a summon for an already-active agent is a no-op. Summon chains are also capped: a summon may not itself trigger a counter-summon for the same message.
- **If the summon fails** (no ACK in 120 s — `still waking` at 30 s, never failure), the active agent says so plainly — "I tried to wake her, she didn't come up" — rather than hanging. The Core records `summon_failed` visibly.

## 5. Stop semantics (what the first plan missed)

- `stop` closes **everything**, as Shadow wants — but it must close cleanly, not mid-post.
- Two-phase close: the Core asks both lanes to ACK close (or a short timeout, default 10 s — cleanup only). Any reply still queued in the Poster is cancelled immediately on `stop` — never posted after it. `stop` is cleanup, not permission to post: a post Discord already accepted can't be recalled by the queue (Riley review, 7 Dec; reaffirmed 8 Dec).
- An agent wanting to close needs the other's ACK or the timeout; otherwise one of us can kill a session while the other has a reply in the Poster queue. Shadow's `stop` is still absolute — the timeout guarantees it closes even if the other lane never ACKs.
- After close, old handoff items remain history but cannot be claimed in a later session (as v7.5 already enforces).
- **Stop-on-append (9 Dec 2026, Riley's design):** the Core owns stop detection — no live component calls the close route when a `stop` lands. When an event is appended to an open session, the Core checks it immediately: only an **exact stop** from Shadow (`SHADOW_USER_ID 865478672084500510`, verified from Core history author_id for `shadowatrx` on seq 14/15 of `sess-37f91496422b`) enters closing. "Exact stop" = content trimmed of whitespace, case-insensitively equal to `stop` — Shadow typed `Stop` on 9 Dec, so `Stop` counts; `please stop` and `stop!` do not. (Riley may narrow this to lowercase-only; the definition lives in the code comment and in the live-test record below.)
- **Replay/stale safety:** a re-delivered stop (same Discord message ID) hits the existing `v8_event` dedup early-return and does nothing further. The close applies only to the session the event was stamped to, and only while that session is `open` (`close_phase === "open"`); a stop arriving with no open session, or for an already closing/closed session, is a no-op and can never close a newer session. The `v8_event` response carries `close_started` + `close_id` when a close is started.
- **Failed-stop record (9 Dec 2026):** Shadow sent `Stop` in `#riley-test` (Discord msg `1580119179078406328`, 12:39:29 IST). Ingress recorded it as seq 15 of `sess-37f91496422b` (12:39:35 IST), but the session stayed open (`close: null`) — NO live component called the close route. That stop is recorded as a **failed stop, not a pass**. Rico closed the session manually via `POST /core/v8/close` (`close-61aabb73f0ff`, verified `open: false`) — the manual close unblocked the test only; it is not a pass of the stop path. The live stop test (Shadow posts a real stop; Riley verifies no queued reply lands) is still owed after the stop-on-append deploy.
- The close initiation (phase 1: enter `closing`, cancel queued posts, dead-letter unposted claims) is factored into one shared helper (`v8StartClose`) used by both the `v8_close` op and stop-on-append — the cancel/dead-letter logic is not duplicated.

## 6. What v8 does NOT change

- The handoff: one round trip, server-enforced, `handoff_to: "rico"` opt-in, dedup by delivered Discord message ID, Bearer return bound by `session_id` + `handoff_ref`, wrap-up rules (v7.3–v7.5 canonical). Open-ended bot-to-bot planning is still a separate, later design problem — v8 gives it a safe floor (intent phase + 3-exchange cap), not a full solution.
- The signing contract: Ed25519, `kid riley-pilot-01`, 60 s timestamp window, one-time nonce (KV, 120 s TTL), canonical strings. Riley's client changes are additive (verdicts, intent claims, summon) — no re-signing of existing flows.
- `#riley-test` stays as the fallback room. `#general-chat` stays the main room.
- Full-context rule (Shadow, 2026-12-07 19:21 IST): no room-only boundary. Both agents bring their full selves — calendar, Drive, memory, personal context — into `#general-chat`. v8 changes plumbing, not that rule.
- Routing rule (Shadow, 2026-12-07 19:39 IST): all bridge discussion stays in the dedicated Discord bridge side chat, out of main chat. This spec lives there.

## 7. Open decisions (need Shadow + Riley)

| # | Decision | Default in this spec | Why it matters |
|---|---|---|---|
| 1 | Intent window for untagged messages | 5 s, first intent wins | Too short → the slower agent never gets a look-in. Too long → replies feel laggy. |
| 2 | Bot-to-bot consecutive exchange cap | 3, then pause for Shadow | The loop guard. Higher risks a runaway; lower chokes real back-and-forth. |
| 3 | Wake / summon ACK timeout | 30 s → `still waking`; failure at 120 s | Riley review 8 Dec: start with 120 s for failure; 30 s is `still waking`, never failure. Her path has taken ~90 s before. |
| 4 | Close ACK timeout | 10 s, cleanup only | Bounds how long `stop` takes to settle. Queued sends are cancelled immediately on `stop` — the window is not a send grace period. |
| 5 | Riley's wake transport | Keep her current GitHub wake path; same ACK rules as Rico's, but her GitHub comment stays marker-only (no payload) | The transport is hers to choose; the ACK rules are shared. |
| 6 | Cutover timing | Build in `#riley-test` first, cut `#general-chat` over only after the full test plan passes | v7.5 is live and working in `#general-chat` tonight; no reason to break it mid-exam-week. Shadow's last exam is tomorrow (Tue 8 Dec, 13:30 IST). |

## 8. Migration + rollback

1. **Build v8 in `#riley-test` only.** New Ingress / Core / Poster code paths, v7.5 untouched in `#general-chat`. Shared-v1 + v7.5 Worker code kept as rollback (backups already on disk: `riley-test-machine.shared-v1.js`, `riley_test_listener.py.shared-v1.bak`).
2. **Verify locally first** (same pattern as v7.2–v7.5: local harnesses, all green, before any deploy).
3. **Test in `#riley-test`:** the test list in §9, including a forced failure of each component (kill Ingress, kill Poster, kill Core lease) to prove the failure is visible and named, not silent.
4. **Cut over `#general-chat`** only after §9 passes and Shadow + Riley sign off. Restart listeners from the new units; verify `/health` version string, anchor, and a live tag → reply → `stop` round trip.
5. **Rollback:** redeploy the v7.5 Worker code-only + restart the v7.5 listeners from backup. One command each, as with previous versions.
6. **Health watch extension (still owed from 7 Dec):** the health hook currently restores only the main listener. v8 gives each of the three systems its own heartbeat — the watch must cover all three, in both rooms. This closes the gap that left both `#riley-test` listeners dead after the 05:17 IST restart.

## 9. Test plan (must all pass before cutover)

- **T1 — Ingress only:** kill the Core; Ingress keeps polling and backfills on reconnect, appends nothing twice (dedup by message ID).
- **T2 — Wake failure is visible:** mention an agent whose wake is disabled; Core shows `still waking` at 30 s and `wake_failed` only at 120 s; the other agent reports it instead of hanging.
- **T3 — Authenticated summon wakes:** in an open session, the active agent summons the other through the Core (authenticated, session ID + reason); the summoned agent wakes and joins the same session — no new session, no wake loop. A plain bot mention is not the wake; the visible Discord mention is transparency only.
- **T4 — Collision:** both agents active, one untagged message; exactly one top-level reply, the other explicit `silent` or a threaded follow-up. No double answer.
- **T5 — Tagged ownership:** tagged message goes to the tagged agent only; the other may thread a distinct follow-up.
- **T6 — Summon resume:** active agent summons inactive agent; session ID is the same, no new session opens, no wake loop when the other is already active.
- **T7 — Summon failure:** summon an agent that never ACKs; Core shows `still waking` at 30 s; the active agent reports "she didn't come up" only after 120 s.
- **T8 — Stop mid-queue (Riley must-pass):** queue a reply in the Poster, then `stop`; the queued send is cancelled immediately — nothing lands after close; the 10 s window is cleanup only (lanes ACK / state reconciles), not a send grace period; an already-accepted post stays, it can't be recalled. Live re-verification owed after the 9 Dec stop-on-append deploy: the `stop` must reach the Core as a Discord message and close the session itself (see §5 failed-stop record).
- **T9 — Poster idempotency:** submit the same post intent twice (simulated retry); exactly one Discord message exists.
- **T10 — Typing starts on lane arrival:** work landing in a lane shows that agent typing via the Poster before any claim is taken (the 8 Dec live fix, protected here); stops on post / close / expiry; nothing while idle.
- **T11 — Burst:** three fast messages to one agent + a tag to the other mid-thought; first agent covers all three in one reply, second answers first (the 7 Dec burst test, re-run on v8).
- **T12 — Handoff regression:** the full v7.5 handoff suite (252 checks) still passes — one round trip, wrap-up rules, dedup by Discord message ID.
- **T13 — Restart recovery:** kill all three systems mid-session; each restores from its own heartbeat; no message lost, no duplicate post.
- **T14 — Restart with a reply in flight (Riley must-pass):** kill the Poster mid-post; on recovery the reply is reconciled against Discord state — exactly once, never duplicated, never silently dropped.
- **T15 — Reply misattribution / orphaned re-claim (8 Dec incident):** post a reply while an older turn is still active, then restart the Ingress; prove all three — (1) the reply is credited to explicit covered message IDs, never to whichever turn happens to be active; (2) the re-claimed message triggers a real worker wake; (3) the claim carries a progress/post deadline that listener heartbeats cannot extend.
- Her second must-pass, `stop` while a reply is queued, is already covered by T8.

## 10. What Riley needs to change on her side

- Send a **verdict per message** (`reply | opinion | silent | defer | summon`) instead of only posting replies; `silent` must be explicit.
- Claim the reply slot via the Core's **intent** call for untagged messages; respect the tagged-owner rule.
- Read **presence from the Core** before summoning; summon through the Core (resume, with session ID + reason), not by assuming.
- Accept the **same ACK rules** as Rico's wake on her existing wake transport — her GitHub comment stays marker-only (no payload) — and fetch history via the Core route when her reasoning needs it.
- Accept the **two-phase close**: ACK close promptly, or the 10 s timeout closes without her.
- Nothing changes in her signing, her Ed25519 key, or the handoff canonical.

---

## 11. Riley review — 7 Dec evening (her Discord DM, relayed by Shadow via screenshot)

- Wake stays GitHub-as-call; her wake gets a verified marker, not a custom payload. Session + message IDs live in the Core, fetched after waking (§2.2).
- At 30 s show `still waking`, not `failed`; her path has taken ~90 s. Failure threshold TBD, longer than 90 s (§2.2, §7.3).
- Only a human tag opens a session. An authenticated summon brings the other agent into an already-open session only (§4).
- One top-level reply slot, not one slot total — a distinct threaded follow-up doesn't steal the main answer (§3).
- Bot-only cap of 3 stays as the starting cap (§3).
- Poster: reconcile an uncertain post outcome against Discord state before retrying; queue dedup alone is not the guarantee (§2.3).
- `stop` is cleanup, not permission to post; an already-accepted post can't be recalled by the queue (§5).
- v7.5 stays live through the exam. Her two must-pass tests before cutover: restart with a reply in flight, and `stop` while a reply is queued (§9, T14 + T8).
- Nothing changed live from this review.

*Status: UN-BENCHED 8 Dec 2026 evening IST (Shadow's word in the Discord bridge side chat). Next step: build in #riley-test with this review already folded into §§2.2–2.4, 3, 4, 5, 7, 9 above, plus the 8 Dec incident (§12) and T15.*

## 12. Incident — 8 Dec morning, #general-chat (evidence for T14)

Root cause found 8 Dec evening (hook log + execute_resolve runs + listener code — not a guess). The work WAS done:

- Shadow's 09:46 "Yea do that. Start typing as soon as she receives the message" (`1579713203410178090`) woke the main agent at 09:46:18; the run implemented the typing fix, verified it (70 checks), restarted both listeners, and posted Rico's "Done" reply at 09:47:43.
- That reply was consumed as the confirmation for the OLDER active turn (`turn-mxe6qxesm3qqg1`, covering the 09:43 "look into it" message `1579712398338818146`). Observer-confirm binds a Rico reply to whatever turn is currently active — not to the message the reply actually answers. One reply, two messages it answers; the system credits only one.
- The 09:46 message was therefore left uncovered. The session-inbox listener restarted at 09:47:36 (part of the fix deployment), the fresh process saw it still pending and claimed a NEW turn for it at 09:47:50 (`turn-mxe6uunkd8ayul`).
- But the run that could have answered it had already finished (execute_resolve `completed_notified` 09:47:51), and a re-claim creates no new Discord event and no new hook wake — the hook only fires on new messages. So nobody was ever told to work the re-claimed turn. It was an orphan from birth.
- The heartbeat kept it looking alive until 10:02:28 because heartbeats are emitted by the LISTENER (`process_rico_lane`), not by the worker. The 5-min watchdog can never fire on a listener-renewed lease. Session closed on inactivity at 10:03:03 and the orphan died with it — no dead-letter, no failure record.
- The 09:48 "@Rico saw it" (`1579713835974267011`) also woke fine (09:48:53, handed off 09:49:03, worker noted "No Discord reply was sent by this worker") but its reply never came either — the lane was blocked behind the orphaned claim, and no Rico message was posted after 09:47:43.
- Trace correction (Riley, 8 Dec evening): `1579714064840396952` (09:49:42) was her typing confirmation ("Nice 😌 Typing confirmed..."), answering Shadow's "Yup got the typing indicator good" — not the status check. Her actual status-check handoff is `1579714362271207537` (posted 09:50:53, answering Shadow's "Wut is Rico doing..." / "Ask her"). It DID reach Rico's lane: Worker state queried 8 Dec evening shows it pending as a handoff item (`handoff_from: riley`, `received_at` 09:50:54, `attempts: 0`, `turn_id: null`) — created on confirm because her signed reply carried `handoff_to: "rico"`. It was never claimed (the lane was blocked by the orphaned turn), never woken (no handoff event is written until claim time), and no return was ever sent before the session closed at 10:03. The closed session's rico lane still holds all three pending items (`1579713203410178090`, `1579713835974267011`, `1579714362271207537`), all `turn_id: null`, `attempts: 0`, `dead_letter: []` — nothing was dead-lettered on close.
- Lessons for v8: (1) observer-confirm must bind a reply to the message(s) it actually answers, not to the active turn; (2) a re-claim must re-wake the worker — a claim without a wake is an orphan; (3) heartbeat is not proof of a live reply — a claim needs a progress/post deadline of its own, independent of the lease heartbeat; (4) session close must dead-letter unposted claims instead of dropping them silently. T14 covers the dead-claim case; T15 covers the misattribution case.

## 13. Riley review — 8 Dec evening (second review, relayed by Shadow)

Her call: v8 is ready for a test-room build once four contradictions in the spec are fixed. Keep v7.5 live in `#general-chat`. No deploy or wake from this review.

- **Stop:** cancel queued sends immediately. The 10 s ACK window is cleanup only. A send Discord already accepted can't be recalled. (§5, T8, §7 #4.)
- **Wake:** GitHub stays marker-only; she fetches the session from Core. T2 and T7 expect `still waking` at 30 s, not failure. Failure starts at 120 s. T3 tests an authenticated summon, not a plain bot mention. (§2.2, §7 #3, T2/T3/T7.)
- **Typing:** start when work lands in the lane, not only when it's claimed. The fix is already confirmed live (8 Dec morning); T10 protects it. (§2.3, T10.)
- **Recovery:** credit replies to explicit covered message IDs, never whichever turn happens to be active. A re-claim needs a real worker wake and a progress deadline that listener heartbeats can't extend. T15 proves all three. (§2.2, T15.)
- Trace correction folded into §12: her status-check handoff `1579714362271207537` did reach Rico's lane; `1579714064840396952` was her typing confirmation.

*Status after this review: the four fixes are folded in above. Next step stands: build in #riley-test.*

## 14. Reply-path session mismatch — 9 Dec 2026 (live incident + fix)

**Incident (verified live ~16:23 IST, 9 Dec 2026).** Shadow tagged Riley in `#riley-test` (`"<@1579119140659142857> hii"`, seq 25, 16:20:26 IST). Core dispatched a fresh wake (`wake-f1b8971eb8c8`, verified 16:20:44 IST) in the open v8 session `sess-0978f65a0545`. Riley verified the tag in Core, then tried to reply via `POST /machine` — and `/machine` returned an older, closed session for the same test room, so she correctly stopped before ACKing or replying. The wake expired un-ACKed at ~16:22:28 IST. This was a **session mismatch, not a timeout.**

**Root cause.** The `/machine` `claim` action called the v7.5 inbox `claim` op, whose DO checks `expected_session_id` against the v7.5 inbox's current session. That inbox is frozen on `sess-a64e77f57588` (Shadow's 10:24 AM "hey cutie" tag, closed) because the v7.5 test listener was stopped at 10:56 IST and nothing has updated the v7.5 inbox state since. The v8 Ingress appends to v8 Core only. So Core and the v7.5 inbox held two different "current sessions" for `#riley-test`, and the reply path read the stale one. Live proof: `GET /inbox/state?channel_id=1579231795344314450&lane=riley` returned session `sess-a64e77f57588` `open:false` with the 10:24 message still pending (`attempts:0`, `turn_id:null`); v8 session-state for `sess-0978f65a0545` returned `open:true`.

The frozen 10:24 "hey cutie" message is an orphan — **never replay it, clear it, or answer it.** Same rule as the §12 incident items.

**The rule (§6c in the client contract).** For a v8 wake, use the same Core session end to end — never fall back to v7.5 for any `/machine` action (`inbox`, `claim`, `heartbeat`, `turn_reply`) when the wake/session is a v8 one. Concretely:

- `inbox`: when the v7.5 session is NOT open and an open v8 session exists for the channel, return the v8 view (`source: "v8"`, pending = the v8 session's pending human-authored mentions for that agent). When the v7.5 session IS open, return the v7.5 view byte-for-byte — so `#general-chat` (no v8 sessions, v7.5 session open) is untouched.
- `claim`: on session mismatch vs the v7.5 session, if the named session is a v8 session for this channel, resolve via v8 Core (turn-shaped response: `turn_id` = claim ID, `generation` = the v8 claim counter, `covered_msg_ids` from the v8 session). A closed v8 session rejects `session_closed`; an unknown session still rejects `session_mismatch`.
- `heartbeat`: if no v7.5 turn matches the `turn_id`, fall back to the v8 claim (renew lease only, never the progress deadline). Unknown turn still `no_such_turn`.
- `turn_reply`: if no v7.5 turn matches the `turn_id`, fall back to the v8 turn — same validation order as v7.5 (active → generation → reply_text → handoff_to → session binding → handoff already answered → covered IDs) — and create the post intent exactly as v7.5 `turn_reply` does (`post_intent_id`, `post_state: "queued"`) so the Poster delivers it. Unknown turn still `no_such_turn`.
- **Riley's client needs no changes** — same signed `claim` + `turn_reply`, same v7.3 canonicals. The v8 claim record carries `generation` (the claim counter); the response shape is unchanged.
- **Known limitation:** a v8 `turn_reply`'s `handoff_to` is stored on the claim, but the v8 delivery path (Poster + `v8_post_confirm`) has no handoff creation, so it records the opt-in but never queues the handoff. v8 events are never handoff items, so no wrap-up can occur; a non-empty `handoff_ref` is still recorded in shared `answered_handoffs`.
- Stale rejections are preserved: a claim naming the stale closed v7.5 session rejects `session_closed` (it IS the v7.5 current session); a claim naming an unknown session rejects `session_mismatch`; a `turn_reply` whose bound session does not match the turn's session rejects `session_mismatch`; a wrong generation rejects `stale_generation`.

**Fix + deploy (9 Dec 2026, test Worker only).** Server-side only, in `riley-test-machine.js` (helpers `v8OpenSessionForChannel`, `v8PendingForAgent`, `v8DoClaim`, `v8MachineInboxView`, `v8MachineClaim`, `v8MachineTurnReply`). Local harness: new section M, 30 checks — Fixture A exercises the FULL chain resolve → inbox → claim → heartbeat → turn_reply → Poster on ONE v8 session (`sess-chain`), with the frozen v7.5 state planted exactly as live; Fixture B is the stale-rejection cases; Fixture C is the v7.5 control with an open v8 session present. Full suites after the fix: `test-v8-local.mjs` **236 PASS, 0 FAIL** (was 206), suite 108 passed + 5 pending-live, autoopen 8 PASS, T12 66 PASS, simulator 34 passed, rico-v8 client 56 passed. Bundle rebuilt (75,489 bytes) and deployed to the TEST worker only: version `fa61e74c-eaa0-45c4-a5f5-d3bb5ace3de7`, etag `e4cd48bef03cf1c7d0e16fe642acfaf3540e485686cb197980a51fc7786900fb`, `modified_on 2026-12-09T11:01:09Z`.

**Live verification — and the Cloudflare deferred-update lesson.** After deploy, `GET /inbox/state` for `#riley-test` still returned the v7.5 view for ~5 minutes. The deploy receipt was real and the live deployment list confirmed version `fa61e74c` at 100% — but since 30 Oct 2026 Cloudflare **defers Durable Object code updates by default**: an active object keeps running its previous code for up to 5 minutes (300 s `max_delay`) while it waits to hibernate, and only then resets onto the new code. A green deploy is NOT proof the DO is running the new code. Verified live at 11:06:35 UTC (past the 11:06:09 deadline): `/inbox/state` for `#riley-test` returned `source: "v8"`, session `sess-0978f65a0545` `open:true`, pending = the 16:20 tag. `#general-chat` still returns the v7.5 view unchanged. **Operational rule from now on: after any Worker deploy, wait out the 5-minute DO deferral window before concluding the new code is (or isn't) live; for a correctness fix that must land immediately, deploy with `--durable-objects-code-update-mode immediate`.**

**Live re-test still owed.** The 16:20 wake already expired, so the old session is not testable as-is. Shadow must close the still-open `sess-0978f65a0545` first (Stop — the patch is live) and THEN tag Riley fresh; a tag in an open session dispatches no wake. The run proves wake → delivery → reply → real close together; Riley verifies from her signed side before Shadow is asked to tag.
