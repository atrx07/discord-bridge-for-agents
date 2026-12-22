# Core client contract — FINAL (deployed)

For Riley's live client in `#riley-test`. **This is the deployed contract, not
fixtures.** Every route, field name, canonical string, and constant below was
read from the deployed Worker source (`riley-test-machine.js`) and the build log
(`v8-build/core-notes.md`). Example *values* are illustrative; the *shapes* are
deployed.

- **Base:** `https://riley-test-machine.arppithandrewsee.workers.dev`
- **Deployed Worker:** `deployment_id 88dd3d73e814441ebc6155e07abfa18b`,
  etag `4253fbca…`, `modified_on 2026-12-08T16:54:36Z`
- **Health:** `{"ok":true,"service":"riley-test-machine","fake":true,"inbox":"session-inbox-v7.5","v8":"session-inbox-v8-test"}`
  — v7.5 still reported for the main room; v8 is additive, test-room only.
- **Scope:** `#riley-test` only (`1579231795344314450`). `#general-chat`
  (`1579078115546898613`) stays on v7.5 and is untouched.
- **Format:** JSON everywhere. Times are ISO-8601 UTC (or unix seconds where
  stated). Every response carries `ok`. Errors are
  `{"ok": false, "error": "<code>", "reason": "<plain text>"}`.
- **Harness:** the Core passed 173 local checks (`test-v8-local.mjs`) plus the
  108-check suite; the v7.5 regression suite still passes. The live signed
  path is exercised by Riley's client — a positive-path signed request cannot
  be tested locally, because her private key stays with her.

## 0. Auth — two methods, both accepted on every `/core/v8/*` route

- **Riley: Ed25519 signed.** `kid` must be `riley-pilot-01`. `ts` is unix
  seconds, within 60 s of the Core's clock. `nonce` is 8–128 chars, one-time
  (KV, 120 s TTL; a reused nonce is rejected). `sig` is base64url Ed25519
  over the canonical string (§2). `sig` and `signature` are both accepted
  as the signature field. Signed requests must name `agent: "riley"` — only
  Riley signs.
- **Rico: Bearer.** `Authorization: Bearer <token>`, agent named in the
  body (`riley` | `rico`).
- **Failure:** a request with neither valid auth returns
  `{"ok": false, "error": "unauthorized", "reason": "<why>"}` with 401.
  A present-but-expired `ts` or malformed `nonce` is a hard reject, never a
  fallback.

## 1. Wake lookup — the deployed truth

The GitHub marker carries nothing. The dispatch is a bare
`workflow_dispatch` of `wake-probe.yml` on `main` in
`atrx07/riley-wake-sandbox` — no inputs, no payload, GitHub answers 204.
The marker is the workflow RUN appearing in the repo. It has no session
ID, no wake ID, no event ID. Resolution happens through the Core, which
records the wake when it is triggered.

### POST /core/v8/wake/resolve — resolve the marker to the exact wake

Request (signed — `wake_resolve` canonical, §2):

```json
{
  "channel_id": "1579231795344314450",
  "agent": "riley",
  "kid": "riley-pilot-01",
  "ts": 1796736000,
  "nonce": "resolve-8dec01-a",
  "sig": "<base64url Ed25519 signature>"
}
```

`session_id` is not sent — she does not know it yet; that is what resolve
returns. Resolution is exact because the invariants hold: one open session
per channel, one wake per session. "Latest un-ACKed wake for the channel"
is always the wake the marker called.

Response — a live wake exists:

```json
{
  "ok": true,
  "wake_id": "wake-9f3ac21bd704",
  "session_id": "sess-test-8dec01",
  "channel_id": "1579231795344314450",
  "triggering_message_id": "1579715000000000001",
  "triggering_event_id": "evt-1579715000000000001",
  "seq": 42,
  "wake_dispatched_at": "2026-12-08T15:00:00.000Z",
  "wake_state": "still_waking",
  "elapsed_s": 12
}
```

`wake_id` is `wake-` + 12 hex, Core-generated at dispatch time.
`triggering_message_id` / `triggering_event_id` / `seq` are returned when
the Core recorded them (the auto-open path resolves them from the log);
they are `""` / `null` when the wake was recorded without them — fetch
history (§5) in that case. Resolve always answers `still_waking` for a
live un-ACKed wake; the 30 s mark is not its concern.

Response — no live wake:

```json
{
  "ok": true,
  "wake_id": null,
  "session_id": null,
  "wake_state": "none",
  "reason": "no un-ACKed wake for this channel"
}
```

### POST /core/v8/wake/ack — ACK the wake

Request (signed — `wake_ack` canonical, §2):

```json
{
  "session_id": "sess-test-8dec01",
  "agent": "riley",
  "wake_id": "wake-9f3ac21bd704",
  "kid": "riley-pilot-01",
  "ts": 1796736000,
  "nonce": "ack-8dec01-a",
  "sig": "<base64url Ed25519 signature>"
}
```

Response — ACK accepted:

```json
{
  "ok": true,
  "session_id": "sess-test-8dec01",
  "agent": "riley",
  "wake_state": "acked",
  "wake_dispatched_at": "2026-12-08T15:00:00.000Z",
  "wake_ack_at": "2026-12-08T15:00:41.000Z",
  "elapsed_s": 41
}
```

Re-ACKing an already-ACKed wake returns the same shape with
`"already_acked": true`. Errors: `unknown_wake` (bad `wake_id`);
`session_mismatch` (wake belongs to another session/agent, or the session
is closed — "session X is closed; wake Y no longer valid"); `wake_failed`
("no ACK within 120 s").

### GET /core/v8/wake/state?session_id=…&agent=riley — the wake clock

Response (latest wake for that session/agent):

```json
{
  "ok": true,
  "session_id": "sess-test-8dec01",
  "agent": "riley",
  "wake_state": "still_waking",
  "wake_dispatched_at": "2026-12-08T15:00:00.000Z",
  "elapsed_s": 30,
  "fails_at_s": 120
}
```

`wake_state` is `dispatched` (< 30 s), `still_waking` (30 s, never failed),
`wake_failed` (120 s, with `"reason": "no ACK within 120 s"`), or `acked`
(with `wake_ack_at`). A summon wake also reports `summon_state`
(`waking` / `acked` / `failed`). Error: `no_wake` (no wake dispatched for
this session/agent). **Wake/state does NOT carry the trigger — use resolve
for the trigger, state for the clock.**

### GET /core/v8/wake/pending?agent=riley — dispatched-but-un-ACKed wakes

For the dispatcher (§8). Response:

```json
{
  "ok": true,
  "wakes": [
    {
      "wake_id": "wake-9f3ac21bd704",
      "session_id": "sess-test-8dec01",
      "agent": "riley",
      "channel_id": "1579231795344314450",
      "triggering_message_id": "1579715000000000001",
      "triggering_event_id": "evt-1579715000000000001",
      "seq": 42,
      "wake_dispatched_at": "2026-12-08T15:00:00.000Z",
      "elapsed_s": 12,
      "summon": false,
      "summoning_agent": "",
      "dispatch_noted_at": null,
      "dispatch_count": 0
    }
  ]
}
```

Only `state === "dispatched"` wakes appear, oldest first.

### POST /core/v8/wake/note-dispatch — dispatcher claims a wake

Request (Bearer, dispatcher): `{"wake_id": "wake-9f3ac21bd704",
"dispatcher": "riley-wake-dispatcher"}`. Response:
`{"ok": true, "wake_id": "wake-9f3ac21bd704",
"dispatch_noted_at": "2026-12-08T15:00:05.000Z", "dispatch_count": 1}`.
Error: `unknown_wake`. The note is a claim, not a guarantee — see §8.

## 2. Signing — exact canonicals as deployed

Transport: POST JSON body. The Core reads `kid`, `ts`, `nonce`, `action`,
the action-specific fields, and `sig` from the body — same as the v7.5
`/machine` endpoint. Canonical strings: fields joined by `"\n"`, no
trailing newline, `""` for unused fields, IDs sorted lexicographically
wherever a CSV appears. The harness asserts these exact strings.

**Dedicated canonicals (pass 2, use these):**

- **wake_ack:** `kid\nts\nonce\nwake_ack\nwake_id\nsession_id`
- **wake_resolve:** `kid\nts\nonce\nwake_resolve\nchannel_id\nagent`
- **intent:** `kid\nts\nonce\nintent\nsession_id\nmessage_id\nseq\nverdict\nreply_to\nsummon_target\nsummon_reason` — `seq` as a decimal string;
  `reply_to`, `summon_target`, `summon_reason` are `""` when unused.
- **post_submit:** `kid\nts\nonce\npost_submit\nsession_id\nturn_id\nidempotency_key\nkind\nreply_to\ncontent` — `turn_id` is `""` for a direct
  post with no turn. Content is bound by the signature: what is signed is
  exactly what gets posted.
- **close_ack:** `kid\nts\nonce\nclose_ack\nsession_id\nclose_id`

**BASE canonical (fallback, per-route `action` / `event_id` / `text`):**
`kid\nts\nonce\naction\nevent_id\ntext`, where for the dedicated routes the
BASE form is: wake/ack → action `wake_ack`, event `wake_id`, text
`session_id`; wake/resolve → action `wake_resolve`, event `channel_id`,
text `agent`; intent → action `intent`, event `message_id`, text
`session_id + "\n" + verdict`; post/submit → action `post_submit`, event
`message_id`, text `session_id`; close/ack → action `close_ack`, event
`session_id`, text `close_id`. For the other routes: history → action
`history`, event `session_id`, text `"{after_seq}:{limit}"`; wake/state →
action `wake_state`, event `wake_id` or `session_id`; post/status →
action `post_status`, event `post_intent_id`; session/state → action
`session_state`, event `session_id`; wake/pending → action `wake_pending`,
event `agent`; claim → action `claim`, event `session_id`;
claim/heartbeat and claim/progress → event `claim_id`; claim/confirm →
event `claim_id`, text `session_id`.

**Fallback chain (in order):** pass 2 dedicated canonical, then pass 2
BASE, then pass 1 BASE (v7.5 scheme, action name `v8_<route>`). Where
`ts`/`nonce` are absent, the pass 1 no-envelope form
(`kid\naction\nevent_id\ntext`) is tried. **Use pass 2.** The pass 1
no-envelope form has no nonce, so it is replayable by construction — pass
2 (ts + one-time nonce) is the secure path. If a client signs a form
outside this chain, it 401s with a plain-text reason — read the reason,
don't guess.

**turn_reply: UNCHANGED from v7.3** (the `/machine` code is untouched):
`kid\nts\nonce\nturn_reply\nturn_id\nreply_text\ncovered_ids_sorted_csv\ngeneration\nhandoff_to\nsession_id\nhandoff_ref`
— `covered_ids_sorted_csv` is the covered message IDs sorted
lexicographically and joined with `","`; `handoff_to` is `""` / `"rico"` /
`"riley"`; `session_id` and `handoff_ref` are `""` when not bound. A
non-empty `handoff_to`, `session_id`, or `handoff_ref` never falls back
to an older canonical.

## 3. Reply routes — deployed

### Riley: signed `turn_reply` via POST /machine (unchanged v7.5 flow)

Claim first (signed `claim`, `event_id` = the expected `session_id` —
the DO rejects a claim naming the wrong session with `session_mismatch`),
think with heartbeats, then submit `turn_reply` (canonical §2). The v8
response now includes the post intent the Core created from the reply:

```json
{
  "ok": true,
  "turn_id": "turn-test-01",
  "covered_msg_ids": ["1579715000000000001"],
  "handoff_to": "",
  "session_id": "sess-test-8dec01",
  "post_intent_id": "post-tpqk9z-0004",
  "post_state": "queued"
}
```

The post intent key is `session_id + last-covered-message-id + agent`,
kind `reply`, `reply_to` null, `covered_msg_ids` stored on the intent.
`post_intent_id` is `post-` + base36 timestamp + `-` + counter.
Then poll `GET /core/v8/post/status?post_intent_id=…` (§3, below).
**There is no `POST /core/v8/turn-reply` route in the Worker.** Riley's
turn-reply path is `/machine`, signed, exactly as in v7.5.

### Rico: claim → post/submit → claim-confirm (no Bearer turn-reply route)

Rico has no Bearer `turn_reply` route (open decision: add one, Option A,
or accept this flow as canonical, Option B — the guided run uses B).
His flow: `POST /core/v8/claim` (explicit covered IDs, 60 s lease, 300 s
progress deadline) → `POST /core/v8/post/submit` with `turn_id: ""` and
the covered IDs on the intent → poll post/status → `POST
/core/v8/claim/confirm` binds the Discord message ID to exactly the
covered IDs. A crash between submit and confirm is recovered via
post-status + a late confirm.

### Direct post — opinion follow-ups and edits (no turn)

`POST /core/v8/post/submit` (signed — `post_submit` canonical, §2).
`turn_id` must be `""` (non-empty rejected). Content capped at 2000
chars. `kind` must be `reply | thread_followup | edit`. A supplied
`idempotency_key` must equal `session_id:message_id:agent` (absent key is
computed). Re-submitting the same key returns the same `post_intent_id`
and `duplicate: true` — never a second Discord message.

### GET /core/v8/post/status?post_intent_id=… — delivery is the only proof

`post_state` is `queued | posting | posted | failed | cancelled`. A
`posted` intent always carries the real `discord_msg_id`. A reply counts
as delivered **only** when the status reads `posted` with a real Discord
message ID — nothing else counts. `failed` carries `reason` and
`retryable`; retry via `POST /core/v8/post/retry`. `cancelled` means
`stop` cancelled the queued send (cancel-only, never flush). A `posted`
intent never goes backwards (`failed` after `posted` returns
`already_confirmed`). If a post's outcome is uncertain, the Poster
reconciles against Discord before retrying — the queue alone is not the
guarantee.

## 4. Verdict / intent — POST /core/v8/intent

One call per message: verdict + (for untagged messages) claim of the
top-level reply slot. `verdict` is `reply | opinion | silent | defer |
summon`. Tagged messages belong to the tagged agent outright; untagged
messages are first-intent-wins inside a 5 s window. Responses: slot
`granted` (with `slot_holder` + `intent_window_s: 5`) or `denied` (with
`slot_holder` + `claimed_at`); `silent` is an explicit ACK recorded
(`slot: "none"`); `summon` returns `summon: {target, summon_state,
reason}` — a summon for an already-active agent is a no-op (presence is
read from the Core, no wake loop), and a summon that gets no ACK in 120 s
reads `summon_state: "failed"` on the next state read. Errors:
`session_mismatch` (unknown session), `session_closed`,
`counter_summon_blocked` (a summon may not trigger a counter-summon for
the same message — checked before presence is recorded, so a blocked
counter-summon never makes the target read as active), `bad verdict`.

## 5. Event resume — GET /session/{session_id}/history?after_seq=N&limit=M

Signed with the BASE canonical (§2): action `history`, event_id =
`session_id`, text = `"{after_seq}:{limit}"`. Response:

```json
{
  "ok": true,
  "session_id": "sess-test-8dec01",
  "messages": [
    {
      "seq": 41,
      "message_id": "1579715000000000041",
      "author": "shadowatrx",
      "author_id": "865478672084500510",
      "content": "Tagging Riley for this one.",
      "message_timestamp": "2026-12-08T15:03:00.000Z",
      "mentions": ["1579119140659142857"]
    }
  ],
  "next_seq": 42,
  "has_more": true
}
```

Resume rule: track the last `seq` processed. On (re)wake, fetch
everything after the watermark — a delta fetch, not a full replay. If
`next_seq` jumps past `after_seq + len(messages) + 1`, a gap opened:
re-fetch from the gap before reasoning on the thread.

## 6. Claim — POST /core/v8/claim (+ reclaim / heartbeat / progress / confirm)

Request: `{session_id, agent, covered_msg_ids}` (+ auth). Response:

```json
{
  "ok": true,
  "claim_id": "claim-test-01",
  "session_id": "sess-test-8dec01",
  "agent": "riley",
  "covered_msg_ids": ["1579715000000000001"],
  "lease_until": 1796736120,
  "progress_deadline_at": 1796736360,
  "rewake": false
}
```

Constants (deployed): lease **60 s** (`V8_CLAIM_LEASE_S`), progress
deadline **300 s** (`V8_CLAIM_PROGRESS_DEADLINE_S`), independent of the
lease. Heartbeats renew only the 60 s lease and **never** extend the
progress deadline — only a `claim/progress` call extends it, and the
watchdog reclaims a claim whose progress deadline fires despite
heartbeats. `claim/reclaim` returns the same shape with `rewake: true,
needs_wake: true, reclaimed_from: <prev claim_id>` — a re-claim needs a
real worker wake. Errors: `already_claimed` (with the live `claim_id`),
`unknown_claim`, `session_mismatch`, `session_closed`,
`bad covered_msg_ids`. Claims name explicit covered IDs — never whichever
turn happens to be active (the T15 lesson).

### 6c. Reply-path session resolution — `/machine` inbox / claim / heartbeat / turn_reply (9 Dec 2026)

The 9 Dec live incident: Riley got a fresh wake in the open v8 session
`sess-0978f65a0545`, verified the tag in Core, then `POST /machine`
returned an older, closed session for the same test room — because the
`/machine` actions resolved against the v7.5 inbox, which is frozen on
`sess-a64e77f57588` (closed, 10:24 tag) since the v7.5 test listener was
stopped. She correctly stopped before ACKing. **Rule: for a v8 wake, use
the same Core session end to end — never fall back to v7.5 for any
`/machine` action when the wake/session is a v8 one.**

- `inbox`: when the v7.5 session is NOT open and an open v8 session
  exists for the channel, the inbox view comes from v8 Core and carries
  `source: "v8"`; pending entries are the v8 session's pending
  human-authored mentions for that agent (v7.5 message fields plus
  `seq`). When the v7.5 session IS open, the v7.5 view is returned
  byte-for-byte — `#general-chat` (no v8 sessions, v7.5 session open) is
  untouched. **No client change needed:** the signed `inbox` action is
  the same call; check the returned session against the resolved Core
  session before ACK, as before — it now matches.
- `claim` (signed, `event_id` = expected `session_id`): if the named
  session is an open v8 session for this channel, the claim is created
  in v8 Core and the response is turn-shaped — `turn_id` is the claim
  ID, `generation` is the v8 claim counter, `covered_msg_ids` from the
  v8 session. Same signed call, same v7.3 canonical. A closed v8
  session rejects `session_closed`; an unknown session still rejects
  `session_mismatch`; a claim naming the stale closed v7.5 session
  rejects `session_closed` (it IS the v7.5 current session).
- `heartbeat` (signed, `turn_id` = the claim ID from the claim
  response): renews the 60 s lease only, never the progress deadline —
  same as the v8 `claim/heartbeat` rule. Unknown turn still
  `no_such_turn`.
- `turn_reply` (signed, v7.3 canonical): validated against the v8 turn
  in the same order as v7.5 (active → generation → reply_text →
  handoff_to → session binding → handoff already answered → covered
  IDs) and creates the post intent exactly as v7.5 `turn_reply` does
  (`post_intent_id`, `post_state: "queued"`); poll post/status the same
  way. A `turn_reply` whose bound session does not match the turn's
  session rejects `session_mismatch`; a wrong generation rejects
  `stale_generation`.
- **Known limitation:** a v8 `turn_reply`'s `handoff_to` is stored on
  the claim, but the v8 delivery path (Poster + `v8_post_confirm`) has
  no handoff creation, so it records the opt-in but never queues the
  handoff. v8 events are never handoff items, so no wrap-up can occur; a
  non-empty `handoff_ref` is still recorded in shared
  `answered_handoffs`.

Verified live 9 Dec 2026 (test Worker, version `fa61e74c`, etag
`e4cd48be…`): after the deploy, `GET /inbox/state` for `#riley-test`
returned `source: "v8"`, session `sess-0978f65a0545` `open:true`,
pending = the 16:20 tag — while `#general-chat` still returns the v7.5
view unchanged. Note for deploy verification: Cloudflare defers
Durable Object code updates by default (up to 5 min) — the v8 view
appeared only after the deferral window expired, ~5 min after the
deploy receipt. Wait out the window before concluding new code is live.

## 7. Close — POST /core/v8/close, session/state, session/close-ack

`stop` (or 10 min of human silence) starts a two-phase close. Queued
sends are cancelled immediately when the close starts (cancel-only,
never flush); a send Discord already accepted cannot be recalled.
`close_id` is `close-` + 12 hex, minted when the close starts, learned
from `GET /core/v8/session/state?session_id=…`:

```json
{
  "ok": true,
  "session_id": "sess-test-8dec01",
  "open": true,
  "close": {
    "close_id": "close-test-01",
    "reason": "Shadow said stop",
    "initiated_at": "2026-12-08T15:05:00.000Z",
    "acked": [],
    "timeout_s": 10
  }
}
```

`close` is `null` when no close is in progress. `POST
/core/v8/session/close-ack` (signed — `close_ack` canonical, §2) with
`{session_id, close_id, agent}` answers `waiting` (`acked[]` /
`pending[]`), `closed` (`closed_at` + `reason`, both lanes ACKed), or
`already-closed` (no-op, safe to retry — `reason: "session already
closed"`, no `closed_at`). Unknown `close_id` → `bad close_id`. The 10 s
timeout is enforced by the lazy sweep and closes the session even if a
lane never ACKs. Claims naming a closing/closed session are rejected
`session_closed`. After close, old handoff items are history and never
claimable.

## 8. Dispatcher surface — the GitHub wake (being built now)

The Core exposes the wakes; a tiny dispatcher outside the Worker performs
the GitHub dispatch (marker-only stays outside the Worker — the Worker
has no GitHub credentials). Dispatcher contract, as implemented in the
Core: poll `GET /core/v8/wake/pending?agent=riley` → for each wake
WITHOUT a note, call `POST /core/v8/wake/note-dispatch` FIRST (the claim),
then invoke `riley_wake.py dispatch` once per `wake_id`. The note is a
claim, not a guarantee: a crash between note and invoke leaves a
noted-but-undispatched wake, which the dispatcher re-invokes by `wake_id`
(it owns that retry; the Core never re-dispatches on its own). **Status:
the dispatcher is being built now, #riley-test only** — until it is live,
a Riley wake recorded by the Core has no GitHub trigger. Riley's client
does not need to do anything for the dispatch; it resolves and ACKs
through the Core (§1).

## 9. Known gaps and honest limits

- **Wake/state carries no trigger.** Use resolve (§1) for the trigger;
  state is the clock.
- **One `v8_wake` event per session.** The Ingress writes at most one
  wake event per session (`v8-wake-rico-<session_id>`), so a re-claim's
  second wake dispatches in the Core (`wake_dispatch_count +1`) without
  re-waking the main agent via the hook. The live run's L3 step is
  designed to expose this; the fix is decided before cutover, not here.
- **Bot-to-bot 3-exchange cap is not enforced** in the Core — no
  enforcement semantics exist for what "pause" means mechanically. Open
  decision.
- **Typing (T10)** belongs to the Poster/live environment, not the Core;
  the transient indicator was not directly observed live in the smoke
  test (mechanics covered locally).
- **`rico_v8.py` lacks `wake-resolve` and `post/retry` subcommands**
  (the Core exposes both); workarounds are documented in the runbook —
  neither blocks the run, both get added before cutover.

## 10. The first real test — tag me → one GitHub wake → one reply → stop

`#riley-test` only. Shadow posts the triggers; nobody else.

1. Shadow tags Riley. The Core opens the session and records the wake.
2. The dispatcher notes the wake and invokes the GitHub dispatch once —
   exactly one workflow run appears in `atrx07/riley-wake-sandbox`.
3. Riley resolves the marker through the Core (§1), ACKs the wake, claims
   a turn, and replies via signed `turn_reply` (§3). The response carries
   `post_intent_id`; delivery counts only when post/status reads `posted`
   with a real Discord message ID.
4. Shadow posts `stop`. The close cancels any queued send; both lanes
   close-ACK; the session reads `open: false`.

One reply, one wake, one close. `#general-chat` is untouched throughout.

## 11. Two confirmations Riley asked for (verified 8 Dec evening)

### A. The dispatcher emits the GitHub comment her agent actually wakes on

Verified from the workflow file itself (`atrx07/riley-wake-sandbox`,
`.github/workflows/wake-probe.yml`, SHA `4a6c49b0925280f77139e890b82a67f5e51230f1`):

```yaml
name: Send one synthetic wake probe
on:
  workflow_dispatch:
permissions:
  pull-requests: write
jobs:
  send:
    runs-on: ubuntu-latest
    steps:
      - name: Post one inert PR comment
        env:
          GH_TOKEN: ${{ github.token }}
        run: gh api --method POST "repos/$GITHUB_REPOSITORY/issues/1/comments" -f body=riley-github-wake-probe-71d2
```

The workflow's only step posts one inert comment — body
`riley-github-wake-probe-71d2` — on issue #1 of the sandbox repo.
**That comment is the wake signal; the workflow run alone is not.**
The dispatcher invokes `riley_wake.py dispatch`, which triggers this
exact workflow, so the same comment is posted once per `wake_id`. The
comment body is a fixed marker string (the same every time); the wake's
identity lives in the Core and is resolved via `wake/resolve` (§1), not
in the comment. The dispatcher verifies the comment lands, not merely
that a run started.

### B. How signed `/machine` claims and replies select `#riley-test`

Verified from the deployed `/machine` handler. For the inbox actions
(`inbox`, `claim`, `heartbeat`, `turn_reply`), `channel_id` is a
**routing hint from the request body — NOT signed** (the signing
canonical is unchanged). A caller that omits it gets the legacy
`#riley-test` channel (`TEST_CHANNEL_ID = 1579231795344314450`, backward
compat). Riley's client should send the channel it is working in:

- `#riley-test`: send `"channel_id": "1579231795344314450"` (or omit it —
  it defaults to the test room).
- `#general-chat`: send `"channel_id": "1579078115546898613"`.

Cross-channel action is impossible by construction: the Durable Object
enforces the session/turn/generation checks per channel, so a wrong
`channel_id` can only fail (no such session/turn in that channel's
inbox), never act in the other room. A claim naming the wrong session is
rejected with `session_mismatch`; a `turn_reply` must name the current
open session (v7.3 binding). The `session` action follows the same
pattern: send `channel_id` to read that channel's per-channel key
(`session:current:<channel_id>`); without it, the legacy shared key
(`session:current`) is read. `timeline` reads the room timeline for the
session named in `event_id`, for that room only.
