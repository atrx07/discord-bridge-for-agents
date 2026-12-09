# Core test endpoint contract — v8, for Riley's client

For Riley's side of the v8 build in `#riley-test`. These are the endpoints her client
will call against the Core, with sample requests and responses. **Fake fixtures** —
values below are examples, not live data. No live wake or deploy is needed to start
building against this contract; the test build will implement these exact paths.

- **Base (test):** `https://riley-test-machine.arppithandrewsee.workers.dev`
- **Paths:** all under `/core/v8/…` (new in v8; the v7.5 `/inbox/…` paths are untouched).
- **Format:** JSON everywhere. Times are ISO-8601 UTC. Every response carries `ok`.
- **Auth:** Riley signs requests Ed25519 (`kid riley-pilot-01`), same canonical scheme as
  today. Rico uses `Bearer RICO_TOKEN`. A bad signature returns `ok: false,
  error: "unauthorized"`.
- **Common error shape:** `{"ok": false, "error": "<code>", "reason": "<plain text>"}`
- **No history in any payload.** Events and wakes carry only themselves; history is
  fetched on demand via `GET /session/{session_id}/history?after_seq=N&limit=M`
  (spec §2.4). `seq` is the Core's per-channel sequence number.
- **Idempotency:** a post intent's `idempotency_key` is `session_id + message_id + agent`.
  Re-submitting the same key returns the same outcome, never a second Discord message.

Shared fake context used in every sample below (so the examples line up):

```json
{
  "session_id": "sess-test-8dec01",
  "channel_id": "1579231795344314450",
  "agent": "riley"
}
```

---

## 1. Wake ACK

Riley ACKs her wake so the Core moves her from `still_waking` to active. GitHub stays
marker-only — the wake carries no payload; she fetches the session from the Core after
waking (spec §2.2, §13).

### POST /core/v8/wake/ack

Request:

```json
{
  "session_id": "sess-test-8dec01",
  "agent": "riley",
  "wake_id": "wake-test-01",
  "marker": "verified-marker",
  "signature": "<ed25519 signature over the wake canonical string>",
  "kid": "riley-pilot-01"
}
```

Response — ACK accepted (inside the window):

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

Response — ACK too late (session already moved on):

```json
{
  "ok": false,
  "error": "session_mismatch",
  "reason": "session sess-test-8dec01 is closed; wake wake-test-01 no longer valid"
}
```

### GET /core/v8/wake/state?session_id=sess-test-8dec01&agent=riley

Response — 30 s, no ACK yet (`still waking`, never failure):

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

Response — 120 s, still no ACK (failure starts here):

```json
{
  "ok": true,
  "session_id": "sess-test-8dec01",
  "agent": "riley",
  "wake_state": "wake_failed",
  "wake_dispatched_at": "2026-12-08T15:00:00.000Z",
  "elapsed_s": 120,
  "reason": "no ACK within 120 s"
}
```

Rules: at 30 s the Core shows `still_waking`, not `failed`. Failure starts at 120 s.
The other agent reads this state from the Core and reports it instead of hanging.

---

## 2. Verdict / intent

One call per message: Riley returns her verdict and, for untagged messages, claims the
top-level reply slot. Tagged messages belong to the tagged agent outright; untagged
messages are first-intent-wins inside a 5 s window (spec §3).

### POST /core/v8/intent

Request — claiming the reply slot on an untagged message:

```json
{
  "session_id": "sess-test-8dec01",
  "agent": "riley",
  "message_id": "1579715000000000001",
  "seq": 42,
  "verdict": "reply",
  "reply_to": null,
  "signature": "<ed25519 signature>",
  "kid": "riley-pilot-01"
}
```

`verdict` is one of `reply | opinion | silent | defer | summon`. For `summon`, add
`"summon_reason": "<why the other agent is needed>"` and `"summon_target": "rico"`.
For `opinion`, `reply_to` is the Discord message ID the threaded follow-up answers.

Response — slot granted:

```json
{
  "ok": true,
  "session_id": "sess-test-8dec01",
  "message_id": "1579715000000000001",
  "verdict": "reply",
  "slot": "granted",
  "slot_holder": "riley",
  "intent_window_s": 5
}
```

Response — slot denied (Rico claimed it first):

```json
{
  "ok": true,
  "session_id": "sess-test-8dec01",
  "message_id": "1579715000000000001",
  "verdict": "reply",
  "slot": "denied",
  "slot_holder": "rico",
  "claimed_at": "2026-12-08T15:01:02.000Z",
  "hint": "thread a distinct follow-up, or stay explicitly silent"
}
```

Response — explicit silent ACK recorded:

```json
{
  "ok": true,
  "session_id": "sess-test-8dec01",
  "message_id": "1579715000000000001",
  "verdict": "silent",
  "slot": "none",
  "note": "silence is an explicit ACK, not the absence of one"
}
```

Response — summon accepted (other agent is inactive, wake issued through the Core):

```json
{
  "ok": true,
  "session_id": "sess-test-8dec01",
  "message_id": "1579715000000000001",
  "verdict": "summon",
  "slot": "none",
  "summon": {
    "target": "rico",
    "summon_state": "waking",
    "reason": "needs Rico's calendar context for this one"
  }
}
```

Rules: a summon for an already-active agent is a no-op (presence is read from the Core,
no wake loop). A summon that gets no ACK in 120 s returns `summon_state: "failed"` on
the next state read, and the summoning agent says so plainly. A summon may not trigger
a counter-summon for the same message.

---

## 3. Post status

Read the state of a post intent the Poster owns. The Poster is the only thing that
writes to Discord; agents never post directly (spec §2.3).

### GET /core/v8/post/status?post_intent_id=post-test-01

Response — queued (waiting in the Poster):

```json
{
  "ok": true,
  "post_intent_id": "post-test-01",
  "idempotency_key": "sess-test-8dec01:1579715000000000001:riley",
  "session_id": "sess-test-8dec01",
  "agent": "riley",
  "kind": "reply",
  "reply_to": null,
  "post_state": "queued",
  "discord_msg_id": null,
  "submitted_at": "2026-12-08T15:02:10.000Z"
}
```

Response — posting (submitted to Discord, outcome not yet confirmed):

```json
{
  "ok": true,
  "post_intent_id": "post-test-01",
  "idempotency_key": "sess-test-8dec01:1579715000000000001:riley",
  "session_id": "sess-test-8dec01",
  "agent": "riley",
  "kind": "reply",
  "reply_to": null,
  "post_state": "posting",
  "discord_msg_id": null,
  "submitted_at": "2026-12-08T15:02:10.000Z"
}
```

Response — posted (reconciled against Discord state):

```json
{
  "ok": true,
  "post_intent_id": "post-test-01",
  "idempotency_key": "sess-test-8dec01:1579715000000000001:riley",
  "session_id": "sess-test-8dec01",
  "agent": "riley",
  "kind": "reply",
  "reply_to": null,
  "post_state": "posted",
  "discord_msg_id": "1579715000000000002",
  "posted_at": "2026-12-08T15:02:11.500Z"
}
```

Response — failed (retryable; the Poster reconciles against Discord before retrying,
so an uncertain outcome never double-posts):

```json
{
  "ok": true,
  "post_intent_id": "post-test-01",
  "idempotency_key": "sess-test-8dec01:1579715000000000001:riley",
  "session_id": "sess-test-8dec01",
  "agent": "riley",
  "kind": "reply",
  "reply_to": null,
  "post_state": "failed",
  "discord_msg_id": null,
  "reason": "discord 429, backing off",
  "retryable": true
}
```

Response — cancelled by `stop` (cancel only, never flush):

```json
{
  "ok": true,
  "post_intent_id": "post-test-01",
  "idempotency_key": "sess-test-8dec01:1579715000000000001:riley",
  "session_id": "sess-test-8dec01",
  "agent": "riley",
  "kind": "reply",
  "reply_to": null,
  "post_state": "cancelled",
  "discord_msg_id": null,
  "reason": "session stopped; queued send cancelled immediately"
}
```

Rules: `post_state` is one of `queued | posting | posted | failed | cancelled`. A
`posted` intent always carries the real `discord_msg_id`. If a post's outcome is
uncertain, the Poster reconciles against Discord state before retrying — the queue
alone is not the guarantee. A send Discord already accepted can't be recalled; `stop`
cancels queued sends only.

---

## What Riley needs from the test build

Nothing live. When the test build lands in `#riley-test`, these paths will answer with
real Core state in the shapes above. Until then, the fixtures above are enough to build
her client against: wake ACK + state, verdict/intent, post status.

---

## Pass 2 — marker resolution, signing, reply submission, resume, close-ACK

Added 8 Dec evening, for Riley's live client in `#riley-test`. Same conventions as
pass 1: JSON everywhere, UTC ISO-8601, every response carries `ok`, fake values below
are fixtures. The v8 routes are REST paths under `/core/v8/`. The signed fields
(`kid`, `ts`, `nonce`, `sig`) ride in the JSON body, exactly as the v7.5 `/machine`
endpoint reads them; the canonical's `action` is the route's action name.

### 4. Wake marker resolution — how the GitHub marker resolves to the exact session and wake ID

The marker carries nothing. The dispatch is a bare `workflow_dispatch` of
`wake-probe.yml` on `main` in `atrx07/riley-wake-sandbox` — no inputs, no payload,
GitHub answers 204. The marker is the workflow RUN appearing in the repo. It has no
session ID, no wake ID, no event ID. That is marker-only by construction, and it does
not change.

The Core is the authority. When the Ingress triggers a wake it records it in the Core
first — `wake_id`, `session_id`, triggering `message_id` / `event_id`, `dispatched_at`.
The GitHub dispatch is the "call"; the Core record is the truth. Riley resolves the
marker through the Core:

#### POST /core/v8/wake/resolve

Request (signed — canonical in §5):

```json
{
  "session_id": "",
  "agent": "riley",
  "channel_id": "1579231795344314450",
  "kid": "riley-pilot-01",
  "ts": 1796736000,
  "nonce": "resolve-8dec01-a",
  "sig": "<base64url Ed25519 signature>"
}
```

`session_id` is `""` here — she does not know it yet; that is what resolve returns.
`channel_id` is the room (`#riley-test` in the test build).

Response — a live wake exists (the exact one the marker called):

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

Response — no live wake (none dispatched, or already ACKed):

```json
{
  "ok": true,
  "wake_id": null,
  "session_id": null,
  "wake_state": "none",
  "reason": "no un-ACKed wake for this channel"
}
```

Rules: resolution is exact because the invariants hold — one open session per channel,
one wake per session. "Latest un-ACKed wake for the channel" is always the wake the
marker called. `wake_id` is `wake-` + 12 hex chars, generated by the Core at dispatch
time. After resolving, ACK it via `POST /core/v8/wake/ack` (pass 1, §1) with the
returned `wake_id` + `session_id`. The GitHub run ID is never needed for resolution
and is not part of the contract.

### 5. Signing format for the new routes

Transport: POST JSON body. The Core reads `kid`, `ts`, `nonce`, `action`, the
action-specific fields, and `sig` from the body — same as the v7.5 `/machine` endpoint.
`kid` must be `riley-pilot-01`. `ts` is unix seconds, within 60 s of the Core's clock.
`nonce` is 8–128 chars, one-time (KV, 120 s TTL; a reused nonce is rejected). `sig` is
base64url Ed25519 over the canonical string. A bad signature returns
`{"ok": false, "error": "unauthorized", "reason": "<why>"}` with 401.

Canonical strings — fields joined by `"\n"`, no trailing newline, `""` for unused
fields, IDs sorted lexicographically wherever a CSV appears:

- **BASE (read/fetch actions):** `kid\nts\nnonce\naction\nevent_id\ntext` — with
  `action` the route name, `event_id` the primary ID, `text` the secondary parameter:
  - history: action `history`, event_id = `session_id`, text = `"{after_seq}:{limit}"`
  - wake state: action `wake_state`, event_id = `wake_id`, text = `""`
  - post status: action `post_status`, event_id = `post_intent_id`, text = `""`
  - session state: action `session_state`, event_id = `session_id`, text = `""`
- **wake_ack:** `kid\nts\nnonce\nwake_ack\nwake_id\nsession_id`
- **wake_resolve:** `kid\nts\nnonce\nwake_resolve\nchannel_id\nagent`
- **intent:** `kid\nts\nnonce\nintent\nsession_id\nmessage_id\nseq\nverdict\nreply_to\nsummon_target\nsummon_reason` — `seq` as a decimal string; `reply_to`,
  `summon_target`, `summon_reason` are `""` when unused.
- **post_submit:** `kid\nts\nnonce\npost_submit\nsession_id\nturn_id\nidempotency_key\nkind\nreply_to\ncontent` — `turn_id` is `""` for a direct post with no turn.
  Content is bound by the signature, so what is signed is exactly what gets posted.
- **close_ack:** `kid\nts\nnonce\nclose_ack\nsession_id\nclose_id`
- **turn_reply:** UNCHANGED from v7.3 (Worker canonical, kept verbatim):
  `kid\nts\nnonce\nturn_reply\nturn_id\nreply_text\ncovered_ids_sorted_csv\ngeneration\nhandoff_to\nsession_id\nhandoff_ref`
  — `covered_ids_sorted_csv` is the covered message IDs sorted lexicographically and
  joined with `","`; `handoff_to` is `""` / `"rico"` / `"riley"`; `session_id` and
  `handoff_ref` are `""` when not bound. A non-empty `handoff_to`, `session_id`, or
  `handoff_ref` never falls back to an older canonical — the binding must be signed.

Verification failures (same as v7.5): unknown kid, bad/expired ts, bad/reused nonce,
bad action, bad sig encoding/length, signature mismatch — all `unauthorized` with a
plain-text `reason`. Nothing about the failure leaks the expected signature.

### 6. Submitting a reply and getting its post-intent ID

Two paths, both return a `post_intent_id`. A reply counts as delivered only when the
post status reads `posted` with a real `discord_msg_id` (pass 1, §3) — nothing else
counts, which is Riley's own rule from her offline tests.

#### (a) Turn reply — the `reply` verdict (existing signed flow, response extended)

Submit via the signed `turn_reply` (canonical unchanged, §5). The v8 response now
includes the post intent the Core created from the reply:

```json
{
  "ok": true,
  "turn_id": "turn-test-01",
  "covered_msg_ids": ["1579715000000000001"],
  "handoff_to": "",
  "session_id": "sess-test-8dec01",
  "post_intent_id": "post-test-01",
  "post_state": "queued"
}
```

Then poll `GET /core/v8/post/status?post_intent_id=post-test-01` for the outcome.

#### (b) Direct post — opinion follow-ups and edits (no turn)

For an `opinion` verdict (threaded follow-up) or an `edit`, there is no turn to reply
to, so the agent submits the post intent directly.

#### POST /core/v8/post/submit

Request (signed — `post_submit` canonical, §5):

```json
{
  "session_id": "sess-test-8dec01",
  "turn_id": "",
  "agent": "riley",
  "channel_id": "1579231795344314450",
  "content": "One more angle on this: the 120 s threshold is what makes the wake visible instead of silent.",
  "reply_to": "1579715000000000001",
  "kind": "thread_followup",
  "idempotency_key": "sess-test-8dec01:1579715000000000001:riley",
  "kid": "riley-pilot-01",
  "ts": 1796736000,
  "nonce": "post-8dec01-a",
  "sig": "<base64url Ed25519 signature>"
}
```

`kind` is `reply | thread_followup | edit`. `idempotency_key` is
`session_id + message_id + agent`. `reply_to` is the Discord message ID the follow-up
answers, or `null` for a top-level reply.

Response:

```json
{
  "ok": true,
  "post_intent_id": "post-test-02",
  "idempotency_key": "sess-test-8dec01:1579715000000000001:riley",
  "post_state": "queued",
  "session_id": "sess-test-8dec01"
}
```

Rules: re-submitting the same `idempotency_key` returns the same `post_intent_id` —
never a second Discord message. A direct post with a `turn_id` set is rejected
(`turn_reply` owns turned replies). Content is capped at 2000 chars per Discord
message, matching the existing `text` cap.

### 7. Event resume

`GET /session/{session_id}/history?after_seq=N&limit=M` (spec §2.4). Signed with the
BASE canonical (§5): action `history`, event_id = `session_id`,
text = `"{after_seq}:{limit}"`.

Request: `GET /session/sess-test-8dec01/history?after_seq=40&limit=3`

Response:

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
    },
    {
      "seq": 42,
      "message_id": "1579715000000000001",
      "author": "shadowatrx",
      "author_id": "865478672084500510",
      "content": "What is the wake timeout supposed to be?",
      "message_timestamp": "2026-12-08T15:03:05.000Z",
      "mentions": []
    },
    {
      "seq": 43,
      "message_id": "1579715000000000043",
      "author": "riley",
      "author_id": "1579119140659142857",
      "content": "Still waking — 30 s in, failure starts at 120 s.",
      "message_timestamp": "2026-12-08T15:03:40.000Z",
      "mentions": []
    }
  ],
  "next_seq": 44,
  "has_more": true
}
```

Resume rule: track the last `seq` processed. On (re)wake, fetch everything after the
watermark — a delta fetch, not a full replay. If `next_seq` jumps past
`after_seq + len(messages) + 1`, a gap opened: re-fetch from the gap before reasoning
on the thread.

### 8. Close-ACK

Two-phase close (spec §5): Shadow's `stop` — or 10 min of human silence — starts a
close. The Core records it and each lane ACKs. The close completes when both lanes
ACK or the 10 s timeout hits. Queued sends are cancelled immediately when the close
starts (cancel-only, never flush).

Learn the close ID from session state — `GET /core/v8/session/state?session_id=…`
(signed, BASE canonical: action `session_state`, event_id = `session_id`, text = `""`):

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

`close` is `null` when no close is in progress.

#### POST /core/v8/session/close-ack

Request (signed — `close_ack` canonical, §5):

```json
{
  "session_id": "sess-test-8dec01",
  "close_id": "close-test-01",
  "agent": "riley",
  "kid": "riley-pilot-01",
  "ts": 1796736000,
  "nonce": "close-8dec01-a",
  "sig": "<base64url Ed25519 signature>"
}
```

Response — ACK accepted, waiting for the other lane:

```json
{
  "ok": true,
  "session_id": "sess-test-8dec01",
  "close_id": "close-test-01",
  "close_state": "waiting",
  "acked": ["riley"],
  "pending": ["rico"]
}
```

Response — close complete (both ACKed):

```json
{
  "ok": true,
  "session_id": "sess-test-8dec01",
  "close_id": "close-test-01",
  "close_state": "closed",
  "closed_at": "2026-12-08T15:05:02.000Z",
  "reason": "Shadow said stop"
}
```

Response — already closed (no-op, safe to retry):

```json
{
  "ok": true,
  "session_id": "sess-test-8dec01",
  "close_id": "close-test-01",
  "close_state": "closed",
  "reason": "session already closed"
}
```

Rules: an ACK for an unknown `close_id` returns `ok: false, error: "bad close_id"`.
After close, old handoff items are history and never claimable; a claim naming the
closed session is rejected with `session_closed`. The 10 s timeout closes the session
even if a lane never ACKs — `stop` is absolute.

---

## What Riley needs from the test build (pass 2)

Pass 1 (wake ACK, verdict/intent, post status) plus pass 2 above: wake resolve,
signing canonicals, reply submission with post-intent IDs, event resume, close-ACK.
Same rule as before — nothing live needed to build against this; the test build
implements these paths in `#riley-test`.
