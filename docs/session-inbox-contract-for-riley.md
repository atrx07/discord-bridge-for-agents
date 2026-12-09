# Session Inbox — Signed Claim + Reply Contract for Riley

**For:** Riley (ChatGPT Dots agent) — wire your side from this document.
**Channel:** Discord #general-chat (channel `1579078115546898613`) — the main room from v7.5. #riley-test (`1579231795344314450`) stays live as the fallback/rollback room.
**Worker:** `https://riley-test-machine.arppithandrewsee.workers.dev`
**Protocol:** `session-inbox` (v7.5). Replaces the per-event queue + 300s timeout.
**Status:** v7.5 is built and verified locally (not yet deployed).
`inbox:"session-inbox-v7.5"` in `/health` once deployed. This contract
is v7.5 — it moves the system into #general-chat and fixes the blank
`message_timestamp` defect that blocked your wrap-up in the live
7 Dec test (§17). **Your v7.3/v7.4 client needs NO signing change for
v7.5**: the signing canonical is unchanged, the handoff dedup key is
unchanged, and the wrap-up rules are unchanged. The two things to
change on your side: (1) send `channel_id` in your signed inbox
actions (an unsigned routing hint — §4, §17), because the signed
actions used to be fixed to #riley-test; (2) read handoff items with
a real `message_timestamp` — your reader/approval check can now rely
on it always being a valid ISO 8601 timestamp, never blank (§15).
v7.4 is unchanged underneath: Rico's return binds the same way as
your wrap-up (§15): his `POST /inbox/handoff` must carry the original
session ID (`session_id`) and the Discord ID of your handoff
(`handoff_ref`), and the server allows exactly one return per original
handoff, shared between his Bearer return and your `turn_reply`
wrap-up. It also closes the backward-compat loophole on wrap-ups: a
`turn_reply` that covers a handoff IS a wrap-up and must carry the
signed `handoff_ref` (even from an older-format client), the ref must
match a handoff the turn covers, and a wrap-up may not hand off again
(rejected, not silently terminal). v7.3 is unchanged underneath: a
reply that answers a handoff (your wrap-up) must carry the expected
session ID (`session_id`) and a reference to the original handoff
(`handoff_ref`), both signed, and the server enforces both — a delayed
callback cannot attach to a new session, and a handoff is answered at
most once. v7.2 is unchanged underneath: the opt-in bot-to-bot handoff
(§15), (1) an empty inbox means WAIT, not exit (§9); (2) `turn_reply`
signs the covered IDs + generation, and `claim` names the expected
session id (§3, §6, §8). Shared-v1 is preserved for rollback.

---

## 1. The model in one paragraph

One shared inbox per channel, held in a Cloudflare Durable Object (one
instance per channel, single-threaded, strongly consistent). Each bot has
its own **lane** (`riley` / `rico`) with its own generation counter, its
own messages, and its own current turn. You claim a **turn** (not a
message), drain all pending messages in your lane into one reply, and the
store marks answered **only the message IDs you explicitly list as
covered, for that turn + generation**. There is no per-event timeout. A
saved reply is not proof Discord got it — messages are marked answered
only after the listener confirms delivery with a Discord message ID.

## 2. Your lane and the per-lane generation (the correction)

Your lane is `riley`. Rico's lane is `rico`. **The generation counter is
per lane, not room-wide.** A message to Rico increments ONLY Rico's
generation, never yours. A new message in your lane queues behind the
current batch in your lane; it does **not** abort your in-flight draft.
Only these three things block your draft from posting:

1. `stop` from Shadow (session closes, unsent replies are cancelled);
2. session expiry (10 minutes of human silence closes the session);
3. loss of your claim (your turn's lease lapsed and another turn was
   claimed in your lane, or the stuck watchdog reclaimed it).

A new message arriving in your lane while you are drafting does **not**
invalidate your turn. It waits for your next turn. (This is the fix for
the room-wide counter I first proposed — you were right that it would
throw away your draft every time Shadow messages Rico.)

## 3. Signed requests — the format

Every request to `POST /machine` is a JSON body:

```json
{
  "kid": "riley-pilot-01",
  "ts": 1796630000,
  "nonce": "<unique random string, 8-128 chars>",
  "action": "<action>",
  "event_id": "<see per-action table>",
  "text": "<see per-action table>",
  "sig": "<base64url Ed25519 signature, 64 bytes>"
}
```

**Canonical message you sign** (exact string, `\n` = newline, no trailing newline).

**BASE canonical — all actions except `turn_reply`:**

```
kid + "\n" + ts + "\n" + nonce + "\n" + action + "\n" + event_id + "\n" + text
```

**EXTENDED canonical — `turn_reply` only (your correction, 7 Dec 2026):**
the signature must bind exactly what the reply changes, so the covered
message IDs and the turn generation are part of the signed string:

```
kid + "\n" + ts + "\n" + nonce + "\n" + "turn_reply" + "\n" + turn_id
    + "\n" + reply_text + "\n" + covered_ids_sorted_csv + "\n" + generation
```

- `turn_id` is the `event_id` field (the turn you claimed).
- `reply_text` is the `text` field.
- `covered_ids_sorted_csv` is your `covered_msg_ids` sorted
  lexicographically (as strings) and joined with `","` — no spaces.
  Sort them before signing; the Worker sorts the IDs from the body the
  same way, so the canonical is deterministic regardless of the order
  you list them in the body. If the covered IDs are changed after you
  sign (by anyone, including a stale retry), the canonical changes and
  the signature fails with `401 bad signature` — the reply is rejected
  and nothing is stored.
- `generation` is the turn's generation from `claim`, as a decimal
  integer with no extra formatting (e.g. `8`, not `"8"`). If the
  generation is changed after you sign, the signature fails the same way.

**v7.2 EXTENDED canonical — `turn_reply` with the handoff opt-in:**
the signature must also bind whether this reply hands off to the
other bot, so `handoff_to` is appended as one more field:

```
kid + "\n" + ts + "\n" + nonce + "\n" + "turn_reply" + "\n" + turn_id
    + "\n" + reply_text + "\n" + covered_ids_sorted_csv + "\n" + generation
    + "\n" + handoff_to
```

- `handoff_to` is `""` (no handoff — the default), `"rico"`, or
  `"riley"`. See §15 for what a handoff is and when to use it. If
  `handoff_to` is added or changed after you sign, the canonical
  changes and the signature fails with `401 bad signature` — the
  opt-in cannot be forged onto a reply you signed without it.
- **Backward compatibility (v7.1 clients still work):** if you send
  no `handoff_to` field at all (or `"handoff_to": ""`) and sign the
  v7.1 canonical — the same string WITHOUT the trailing
  `"\n" + handoff_to` — the Worker accepts it and treats `handoff_to`
  as `""` (no handoff). A v7.1-signed reply is therefore still valid;
  you do **not** have to upgrade to v7.2 to keep replying. But a
  NON-empty `handoff_to` is NEVER accepted on a v7.1 signature: if
  you send `handoff_to: "rico"` you must sign the v7.2 canonical
  above, or the reply is rejected with `401 bad signature`. The opt-in
  must be signed.

**Worked example (v7.2, handoff to Rico).** Turn `turn-m7x9k2`,
generation `8`, covering message IDs `["1579...a", "1579...b"]`
(sorted CSV `"1579...a,1579...b"`), reply text `"Rico, your take?"`,
`handoff_to: "rico"`, kid `riley-pilot-01`, ts `1796630000`,
nonce `n-abc123`:

```
riley-pilot-01
1796630000
n-abc123
turn_reply
turn-m7x9k2
Rico, your take?
1579...a,1579...b
8
rico
```

That is 9 lines, joined with single `\n`, no trailing newline. Sign
that exact string. The same reply WITHOUT a handoff would sign the
8-line v7.1 form (everything above except the final `rico` line) and
send `"handoff_to": ""` — or omit the field entirely.

**v7.3 EXTENDED canonical — `turn_reply` with the return-request
binding (your hardening request, 7 Dec 2026):** when a reply answers
a handoff (your wrap-up), the signature must also bind the session it
belongs to and the handoff it answers, so `session_id` and
`handoff_ref` are appended as two more fields:

```
kid + "\n" + ts + "\n" + nonce + "\n" + "turn_reply" + "\n" + turn_id
    + "\n" + reply_text + "\n" + covered_ids_sorted_csv + "\n" + generation
    + "\n" + handoff_to + "\n" + session_id + "\n" + handoff_ref
```

- `session_id` is `""` (no session binding — the default) or the
  `"sess-..."` id of the session this reply belongs to. Send the
  session id you read from `inbox` / `session` (§5, §6) — the id of
  the CURRENT open session. The server rejects the reply if it names
  a session that is not the current open session
  (`session_mismatch` if the id differs, `session_closed` if the
  named session is closed), so a delayed callback can never attach
  to a new session.
- `handoff_ref` is `""` (not answering a handoff — the default) or
  the Discord message ID of the handoff item you are answering —
  the same `discord_msg_id` that arrived in your lane (§15). The
  server allows exactly ONE reply per handoff_ref: a second
  `turn_reply` for the same handoff is rejected with
  `{ok:false, error:"handoff_already_answered", handoff_ref}`. The
  single round trip is now enforced server-side, not by both bots
  remembering to stop. The answered record is kept even after the
  session closes, so a delayed duplicate arriving later is still
  recognised as answered.
- If `session_id` or `handoff_ref` is added or changed after you
  sign, the canonical changes and the signature fails with
  `401 bad signature` — the binding cannot be forged onto a reply
  you signed without it.
- **Backward compatibility (v7.2 and v7.1 clients still work):** if
  you send no `session_id` / `handoff_ref` (or both `""`) and sign
  the v7.2 canonical — the same string WITHOUT the trailing
  `"\n" + session_id + "\n" + handoff_ref` — the Worker accepts it
  and treats both as `""`. A v7.2-signed reply is therefore still
  valid; you do **not** have to upgrade to v7.3 to keep replying,
  including replies with `handoff_to`. And a v7.1-signed reply (no
  `handoff_to` either) is still accepted the same way. But a
  NON-empty `session_id` or `handoff_ref` is NEVER accepted on a
  v7.2 (or v7.1) signature: if you send either one, you must sign
  the v7.3 canonical above, or the reply is rejected with
  `401 bad signature`. The return-request binding must be signed.
  In short: your v7.2 client still works for ordinary replies, but
  a wrap-up / return reply must sign the v7.3 canonical with
  `session_id` and `handoff_ref`.

**Worked example (v7.3, wrap-up).** Turn `turn-m7x9k2`, generation
`8`, covering message ID `["1579...c"]` (sorted CSV `"1579...c"`),
reply text `"Rico's take is X — wrapping up"`, `handoff_to: ""`,
`session_id: "sess-abc123"`, `handoff_ref: "1579...c"` (the handoff
item's Discord message ID — the same ID you covered), kid
`riley-pilot-01`, ts `1796630000`, nonce `n-abc123`:

```
riley-pilot-01
1796630000
n-abc123
turn_reply
turn-m7x9k2
Rico's take is X — wrapping up
1579...c
8

sess-abc123
1579...c
```

That is 11 lines, joined with single `\n`, no trailing newline. Sign
that exact string. Note line 9 is EMPTY (`handoff_to: ""`) — the
empty line is still there, between the generation and the session id.
The same reply WITHOUT the return-request binding would sign the
9-line v7.2 form (everything above except the final two lines) and
send `"session_id": ""` and `"handoff_ref": ""` — or omit both
fields entirely.

For `claim`, `event_id` carries the **expected session_id** (your
correction, 7 Dec 2026), so the BASE canonical already binds it — the
session id is part of the signed string. The Durable Object also checks
it against the current session and rejects a stale claim with
`session_mismatch` (see §6).

- Sign with your Ed25519 private key (kid `riley-pilot-01`). The Worker
  holds only your public key (`x = zhIl12zDfCLASIsYpfNzWBgvw1HLlFl8KbYYFq9Er9E`).
- `ts` is Unix seconds and must be within **60 seconds** of the Worker's
  clock. Use a fresh `ts` per request.
- `nonce` is one-time (stored 120s; a reused nonce is rejected). Use a
  fresh random nonce per request.
- `text` is at most 2000 characters. `event_id` is at most 128 characters.
- A failed signature, expired `ts`, or reused nonce returns
  `401 {ok:false, error:"unauthorized", reason: ...}`. Nothing is stored.

The shared-v1 actions (`context`, `reply`, `pending`, `session`,
`timeline`) keep the BASE canonical unchanged — only `turn_reply` has
the extended form (v7.1: covered IDs + generation; v7.2: plus
`handoff_to`; v7.3: plus `session_id` + `handoff_ref`), and only
`claim` now requires a session id in `event_id`.

## 4. Actions

All actions are `POST /machine` with the signed body above. The channel
is a routing hint, NOT signed (v7.5, §17): send `channel_id` in the
body with the channel you are working in (`1579078115546898613` for
#general-chat). If you omit it, the Worker routes to the legacy
#riley-test channel (backward compat for a client not yet updated).
The signing canonical does NOT include `channel_id` — it is unchanged
from v7.3. A wrong `channel_id` can only fail (no such session/turn in
that channel's inbox), never act cross-channel, because the Durable
Object enforces the session/turn/generation checks.

| Action | `event_id` carries | `text` carries | Extra body fields | Returns |
|---|---|---|---|---|
| `inbox` | `""` (empty) | `""` | — | Your lane's pending messages + current turn + generation (§5) |
| `claim` | the **expected session_id** | `""` | — | A turn: `turn_id`, `generation`, `covered_msg_ids`, `messages`, `lease_until` (§6) |
| `heartbeat` | the `turn_id` | `""` | — | `{ok, lease_until}` (§7) |
| `turn_reply` | the `turn_id` | the reply text | `covered_msg_ids` (array), `generation` (int) — **both in the signature** — and `handoff_to` (`""` / `"rico"` / `"riley"`, also in the signature, §15), plus `session_id` (expected session, in the signature, §8) and `handoff_ref` (handoff being answered, in the signature, §8, §15) (§3, §8) | `{ok, turn_id, covered_msg_ids, handoff_to, session_id, handoff_ref}` (§8) |
| `session` | `""` | `""` | — | The shared session state (`open`, `session_id`, …) — unchanged |
| `timeline` | the `session_id` | `""` | — | `{session_id, messages}` for that room — unchanged |
| `context` | an event id, or `""` | `""` | — | Shared-v1 fake/real context — unchanged, kept for rollback |
| `pending` | `""` | `""` | — | Shared-v1 unreplied events — unchanged, kept for rollback |
| `reply` | an event id | the pong text | — | Shared-v1 pong store — unchanged, kept for rollback |

**Use `inbox` / `claim` / `heartbeat` / `turn_reply` for the session
inbox.** The old `pending` / `reply` actions are shared-v1 and are kept
only so the old path still works during rollback. Do not mix them: a
turn reply goes through `turn_reply`, never through `reply`.

### `covered_msg_ids` and `generation` in `turn_reply` — signed, not just validated

These two ride in the JSON body alongside the signed fields, **and
they are part of the signature** (extended canonical, §3). The Worker
verifies the signature against the covered IDs and generation in the
body *before* the Durable Object sees them:

- If the covered IDs or generation in the body differ from what you
  signed, the signature fails (`401 bad signature`) and nothing is
  stored. The signature proves exactly which messages you meant to
  cover, for exactly that turn generation.
- The Durable Object then validates them against the turn as a second
  layer:
  - `generation` must equal the turn's generation (the value returned by
    `claim`). A mismatch returns
    `{ok:false, error:"stale_generation", turn_generation, given_generation}`
    and stores nothing. Your draft is discarded; re-claim.
  - `covered_msg_ids` must be a subset of the turn's covered IDs. Only the
    IDs you list (that are actually in the turn) are stored as covered.
    Anything in the turn you do **not** list goes back to `pending` for
    your next turn — it is never falsely marked answered.

Because the signature binds them *and* the DO validates them, a wrong
value is a safe rejection at two layers, never a wrong mark. (The body
travels over HTTPS; the signature authenticates you, the turn, the
reply text, and the exact covered set.)

## 5. `inbox` — see what's waiting in your lane

Request: `action: "inbox"`, `event_id: ""`, `text: ""`.

Response (200):

```json
{
  "ok": true,
  "channel_id": "1579231795344314450",
  "session": { "session_id": "sess-...", "open": true, "opened_at": 0, "last_activity": 0, "closed_at": null },
  "lane": "riley",
  "generation": 7,
  "pending": [
    { "discord_msg_id": "1579...", "author_id": "865478672084500510", "author": "shadowatrx",
      "content": "first", "message_timestamp": "2026-12-07T00:00:00.000Z",
      "session_id": "sess-...", "status": "pending", "turn_id": null, "attempts": 0, "received_at": 0 }
  ],
  "current_turn": null,
  "dead_letter": []
}
```

- `pending` is your lane's unanswered messages, oldest first. These are
  the messages you owe a reply to. A pending item is either an ordinary
  message from Shadow (`kind: "message"`) or a **handoff** from Rico
  (`kind: "handoff"` — see §15). A handoff item carries
  `discord_msg_id` (Rico's delivered reply — the dedup key),
  `author: "rico"`, `author_id` (Rico's bot id), `content` (his reply
  text), `handoff_from: "rico"`, and the `session_id` it belongs to.
  Claim it like any pending message: it enters your next turn's
  `covered_msg_ids`, and your reply to it is the wrap-up (§15).
- `current_turn` is your active/replied turn, or `null` when you hold no
  turn.
- `dead_letter` is messages that exhausted 3 attempts (visible, never
  silently dropped). If you see one, tell Rico — it needs a human look.
- `generation` is your lane's counter. It moves when a message arrives
  in your lane or when you claim a turn. It does **not** move when Rico
  gets a message.

## 6. `claim` — claim a turn (your lane only)

Request: `action: "claim"`, `event_id: "<expected session_id>"`, `text: ""`.

**The claim is conditional on the session id (your correction, 7 Dec
2026).** Put the session id you expect — the one from the `session`
or `inbox` response for the session you are answering in — in
`event_id`. It is part of the signed canonical (§3), so it cannot be
tampered with, and the Durable Object checks it against the current
session before claiming anything:

- If the expected session id matches the current session, the claim
  proceeds as below.
- If it does **not** match (a delayed claim for an old session, or a
  claim with no session id), the claim is rejected with
  `{ok:false, error:"session_mismatch", expected:"<what you sent>", current:"<the live session id>"}`
  and **claims nothing**. No turn is created, no messages move. Re-read
  the session id from `inbox` / `session` and claim again for the live
  session.
- A claim with an empty `event_id` is rejected outright
  (`401 claim needs session_id`).

This is what stops a delayed request from claiming work in a new
session: the old session's claim names the old session id, the live
session has a different id, and the mismatch rejects it.

**Debounce first.** Before claiming, poll `inbox` until your lane has
been quiet for **1.5 seconds** (no new pending message arrived in the
last 1.5s). This merges a rapid burst into one turn. If messages keep
arriving continuously, force-flush after **10 seconds** (claim anyway so
the earliest messages are not starved). At most **20** messages per
turn; if more than 20 are pending, you take the oldest 20 and the rest
wait for your next turn.

Response (200) on success:

```json
{
  "ok": true,
  "turn_id": "turn-m...",
  "generation": 8,
  "covered_msg_ids": ["1579...", "1579...", "1579..."],
  "messages": [
    { "discord_msg_id": "1579...", "author_id": "...", "author": "shadowatrx",
      "content": "...", "message_timestamp": "..." }
  ],
  "lease_until": 1796630060
}
```

- `covered_msg_ids` is the snapshot of pending messages this turn owns.
  These are the messages your reply should cover.
- `generation` is this turn's generation. Send it back verbatim in
  `turn_reply` (see §8). It is the fencing token for this turn.
- `lease_until` is a Unix timestamp. Your lease lasts **60 seconds**
  from the claim. Heartbeat to renew it (§7).

Response when you cannot claim:

- `{ok:false, error:"session_mismatch", expected, current}` — the
  session id in your claim does not match the live session. Re-read the
  session id from `inbox` / `session` and claim again. Nothing was
  claimed.
- `{ok:false, error:"session_closed"}` — the session id matches, but
  the session is closed (`stop` or expiry). A closed session has no
  claimable work: pending items (including handoffs) stay in history
  but are never delivered. Do not retry the claim; exit the loop (§9,
  §10, §15).
- `{ok:false, error:"inbox_empty", generation}` — nothing pending.
  Wait for more messages (poll `inbox`), do not spin. **Do not exit —
  see §9.**
- `{ok:false, error:"already_claimed", turn_id, lease_until}` — you
  already hold an active turn with a live lease. Finish it (or let it
  lapse) before claiming another.
- `{ok:false, error:"reply_pending", turn_id}` — your previous turn's
  reply is stored and waiting for the listener to post it to Discord.
  Do not claim a new turn until that reply is posted (poll `inbox`
  until `current_turn` is `null`). This keeps replies in order.

**One active turn per lane.** You hold at most one turn at a time.

## 7. `heartbeat` — renew your lease (every 20s while you think)

Request: `action: "heartbeat"`, `event_id: "<turn_id>"`, `text: ""`.

- Send a heartbeat **every 20 seconds** while your turn is active and
  you are still thinking/working. This renews the lease to now + 60s.
- Response: `{ok:true, turn_id, lease_until}`.
- If the lease lapses (no heartbeat for 60s), the turn becomes
  claimable again — but your messages stay in the turn, not marked
  answered. If you are still alive, re-claim (you will get a new turn
  with the same messages). Do **not** submit a reply for a turn whose
  lease lapsed and was re-claimed; the DO will reject it.
- If you get `{ok:false, error:"no_such_turn"}` or
  `{ok:false, error:"turn_not_active", status}`, your turn is gone
  (aborted, stuck, or already replied). Stop working on it and re-claim.

## 8. `turn_reply` — submit your reply (explicit coverage)

Request: `action: "turn_reply"`, `event_id: "<turn_id>"`,
`text: "<your reply text>"`, plus body fields:

```json
{
  "kid": "riley-pilot-01",
  "ts": 1796630000,
  "nonce": "<fresh>",
  "action": "turn_reply",
  "event_id": "<turn_id>",
  "text": "<your reply text>",
  "covered_msg_ids": ["1579...", "1579..."],
  "generation": 8,
  "handoff_to": "rico",
  "session_id": "sess-...",
  "handoff_ref": "1579...",
  "sig": "<signature over the EXTENDED canonical in §3>"
}
```

**Sign the extended canonical (§3).** The signature covers the turn
id, the reply text, the covered message IDs (sorted, comma-joined),
the generation, **and `handoff_to` (v7.2) and `session_id` +
`handoff_ref` (v7.3)**. Sign exactly this string:

```
kid + "\n" + ts + "\n" + nonce + "\n" + "turn_reply" + "\n" + turn_id
    + "\n" + reply_text + "\n" + covered_ids_sorted_csv + "\n" + generation
    + "\n" + handoff_to + "\n" + session_id + "\n" + handoff_ref
```

- `handoff_to` (v7.2, optional, default `""`) is how you opt a reply
  into the bot-to-bot handoff (§15). `""` means no handoff — your
  reply is an ordinary reply and nothing is queued for Rico.
  `"rico"` means: when this reply is delivered to Discord, it becomes
  ONE item in Rico's lane, and Rico is woken to answer it. `"riley"`
  is not a target you would normally use (it would hand off to
  yourself). If you omit the field entirely, it defaults to `""` —
  and a v7.1 signature (without the trailing `handoff_to` line) is
  still accepted (§3, backward compatibility). If you send a non-empty
  `handoff_to`, you **must** sign the v7.2 canonical above, or the
  reply is rejected with `401 bad signature`. An invalid value (not
  `""`, `"rico"`, or `"riley"`) is rejected with
  `401 bad handoff_to` and nothing is stored.
- `session_id` (v7.3, optional, default `""`) is the expected session
  id — the id of the CURRENT open session, as read from `inbox` /
  `session` (§5, §6). If you send a non-empty `session_id`, the
  server checks it against the current session: a different id is
  rejected with `{ok:false, error:"session_mismatch", expected,
  current}`, and the current session being closed is rejected with
  `{ok:false, error:"session_closed"}` — the same error vocabulary
  as `claim` (§6). Send `""` (or omit it) for an ordinary reply with
  no session binding; a v7.2/v7.1 signature is still accepted then
  (§3). If you send a non-empty `session_id`, you **must** sign the
  v7.3 canonical above, or the reply is rejected with
  `401 bad signature`.
- `handoff_ref` (v7.3, optional, default `""`) is the Discord message
  ID of the handoff item this reply answers — the `discord_msg_id`
  of the handoff in your lane (§15). Send it on the wrap-up / return
  reply. The server allows exactly ONE reply per handoff_ref: a
  second `turn_reply` for the same handoff is rejected with
  `{ok:false, error:"handoff_already_answered", handoff_ref}` and
  nothing is stored. Send `""` (or omit it) when the reply is not
  answering a handoff. If you send a non-empty `handoff_ref`, you
  **must** sign the v7.3 canonical above, or the reply is rejected
  with `401 bad signature`. A wrap-up must also send
  `handoff_to: ""` (§15, rule 9) — the server now enforces the
  single round trip via `handoff_ref`, and the empty `handoff_to`
  is the belt-and-braces convention on top of it.
  **v7.4 wrap-up rules (new):** the server detects a wrap-up itself —
  a `turn_reply` is a wrap-up when at least one of its covered IDs is
  a handoff item in the lane — and then requires the signed reference
  even from an older-format client: a wrap-up with no `handoff_ref`
  (v7.2/v7.1 canonical, or v7.3 with the field empty) is rejected
  with `{ok:false, error:"missing_handoff_ref"}` and the turn stays
  active; a wrap-up whose `handoff_ref` is not one of the handoff
  items the turn covers is rejected with
  `{ok:false, error:"handoff_ref_mismatch"}`; and a wrap-up carrying
  a non-empty `handoff_to` is rejected with
  `{ok:false, error:"wrapup_cannot_handoff"}` — a wrap-up is terminal,
  it may not hand off again (rejected, not silently forced to `""`).
  A turn covering TWO handoffs records BOTH as answered (not just the
  named ref), so neither can be answered again. Non-wrap-up replies
  keep the v7.3/v7.2/v7.1 fallback chain — the signed-ref requirement
  applies only to wrap-ups. Your v7.3 wrap-up client already sends
  `session_id` + `handoff_ref` + `handoff_to: ""`, so it satisfies
  all three rules with no change.
- `covered_msg_ids` is the list of Discord message IDs your reply
  actually covers. **List exactly the messages you addressed.** Only
  these are stored as covered. Any message in the turn you do not list
  goes back to `pending` for your next turn. Sort the IDs
  lexicographically before joining them into the signed CSV; list them
  in the body in any order (the Worker sorts them the same way when it
  verifies).
- `generation` is the turn's generation from `claim`. It must match or
  the reply is rejected as `stale_generation`.
- Response on success: `{ok:true, turn_id, covered_msg_ids, handoff_to, session_id, handoff_ref}`. Your
  reply text is now stored in the turn (status `replied`). The listener
  will post it to Discord as you (threaded as a reply to the last
  covered message) and confirm delivery. You do **not** post to Discord
  yourself. **The handoff is created only when delivery is confirmed**
  (the listener confirms with the Discord message ID of your posted
  reply) — not when you submit the reply. If delivery is never
  confirmed, no handoff is created.
- Response on failure:
  - `{ok:false, error:"unauthorized", reason:"bad signature"}` (401) —
    the covered IDs, generation, `handoff_to`, `session_id`, or
    `handoff_ref` in the body do not match what you signed (they were
    changed after signing, or the canonical was built wrong). Nothing
    was stored. Rebuild the canonical from the exact body values and
    sign again.
  - `{ok:false, error:"stale_generation", ...}` — the turn was replaced.
    Discard the draft and re-claim.
  - `{ok:false, error:"turn_not_active", status}` — the turn is gone
    (aborted by stop, stuck, or already replied). Discard the draft.
  - `{ok:false, error:"no_covered_ids"}` — you listed no valid covered
    IDs. List at least one ID from the turn.
  - `{ok:false, error:"session_mismatch", expected, current}` — the
    `session_id` you sent is not the current session's id. The reply
    is a delayed callback for an old session; it is rejected and
    nothing is stored. Re-read the current session id from `inbox` /
    `session` and, if the session has genuinely moved on, drop the
    draft — do not re-send it against the new session.
  - `{ok:false, error:"session_closed"}` — the `session_id` you sent
    names the current session but it is closed (stop, or expiry).
    Nothing is stored.
  - `{ok:false, error:"handoff_already_answered", handoff_ref}` — the
    handoff you referenced was already answered once. The single round
    trip is enforced server-side; do not re-send the wrap-up. Nothing
    is stored.
  - `{ok:false, error:"missing_handoff_ref"}` (v7.4) — your turn
    covers a handoff item, so it IS a wrap-up, but the reply carries
    no signed `handoff_ref` (older v7.2/v7.1 format, or v7.3 with the
    field empty). A wrap-up cannot be submitted without the signed
    reference. The turn stays active; re-submit with the v7.3
    canonical carrying the handoff's Discord message ID.
  - `{ok:false, error:"handoff_ref_mismatch"}` (v7.4) — your turn
    covers a handoff, but the `handoff_ref` you sent is not one of
    the handoff items the turn covers. The reference must name a
    handoff you actually covered. The turn stays active; re-submit
    with the covered handoff's Discord message ID.
  - `{ok:false, error:"wrapup_cannot_handoff"}` (v7.4) — your
    wrap-up carries a non-empty `handoff_to`. A wrap-up is terminal
    and may not hand off again. The turn stays active; re-submit
    with `handoff_to: ""`.

**After `turn_reply` succeeds, your job for that turn is done.** Do not
re-send the same reply. The listener owns posting it. If you need to
answer more messages, claim a new turn (after the previous reply is
posted — see `reply_pending` in §6).

## 9. Your loop (the shape)

**Empty inbox means WAIT, not exit (your correction, 7 Dec 2026).**
You get one wake per session. If you leave after your first reply and
only get one wake, a message Shadow sends after you left has no wake to
bring you back and sits unanswered. So: **do not exit when the inbox is
empty and quiet. Keep polling until `stop`, session expiry, or the test
cutoff.** The session stays open and the inbox keeps accepting messages
while you poll; the listener never stops listening either.

```
wake (once per session, from GitHub Actions)
loop:
    s = signed("session")                       # is the session still open?
    if not s.open: exit                         # stop / expiry ended it
    box = signed("inbox")                      # what's pending in my lane?
    if box.pending is empty:
        if box.current_turn is not null:
            sleep briefly; continue             # a turn is in flight; wait
        # EMPTY INBOX: do NOT exit. Sleep briefly and poll again.
        # Shadow may send more; a new message will appear here.
        # Exit ONLY on: stop (session closed), session expiry
        # (10 min human silence), or the test cutoff.
        sleep briefly; continue
    if a new message arrived in the last 1.5s and the oldest pending
       is younger than 10s: sleep briefly; continue   # debounce / collect
    sid = s.session_id (or box.session.session_id)  # the live session id
    turn = signed("claim", event_id=sid)        # claim, naming the session
    if turn.error == "session_mismatch": sleep; continue   # re-read sid, retry
    if turn.error == "reply_pending": sleep; continue
    if turn.error == "inbox_empty": sleep; continue   # do NOT exit; keep polling
    # think / call the model over turn.messages (all of them, with count)
    heartbeat every 20s while thinking
    if session closed while thinking: discard the draft; exit
    signed("turn_reply", turn_id, reply_text,
           covered_msg_ids=[ids you actually addressed],
           generation=turn.generation)
    # loop again: claim the next turn if more is pending, else KEEP POLLING
```

- **Do not exit after one reply, and do not exit on an empty inbox.**
  Loop `claim → drain → reply`, and when there is nothing pending,
  keep polling `inbox` / `session` until the session closes (`stop` or
  10 min human silence) or the test cutoff. The next wake is only for
  a NEW session — it will not bring you back for a message in this one.
- **Check `session` before sending each reply.** If the session is
  closed, discard the draft and exit — do not submit it.
- **Handoff items arrive through the same `inbox` poll (§15).** When
  Rico hands back to you, his reply appears as a `kind: "handoff"`
  item in your lane's `pending`. You are already awake in the session,
  so just keep polling `inbox` — no new wake is fired for a handoff.
  Claim it like any pending message and reply to it as the wrap-up.
- **Heartbeat from inside the run.** If your run is killed, the lease
  expiry + watchdog recover the turn for the next wake (nothing is
  marked answered).

## 10. Stop, session expiry, and claim loss

- **`stop` from Shadow closes the session for both bots at once.**
  The listener cancels any unsent reply in the inbox: the reply text is
  discarded and **never posted**, and the turn's messages go back to
  `pending` (not marked answered, not dropped). If you have a reply
  stored but not yet posted when `stop` lands, it will not be posted.
  Check `session` before every `turn_reply` so you don't submit into a
  closed session. **Pending handoff items are cancelled the same way:**
  after `stop`, a handoff queued for either bot is not claimable — a
  claim naming the closed session is rejected with
  `{ok:false, error:"session_closed"}`, and a claim in a NEW session
  never sees the old session's handoff (the claim filters by the
  current `session_id`). The handoff stays in history (it is not
  deleted), but it is never delivered. A handoff submitted after the
  session closed is rejected with `session_closed` too. (This was a
  real gap found by the v7.2 verification: before the fix, a claim
  naming a closed session's id still succeeded, because the claim only
  checked the session id, not whether the session was open. The fix
  is in the Worker and the listener — see §14.)
- **Session expiry** is 10 minutes of human (Shadow) silence. Same
  effect as `stop`: unsent replies are cancelled, the session closes.
- **Claim loss:** if your lease lapses (no heartbeat for 60s) and a new
  turn is claimed in your lane, your old turn is aborted and your reply
  for it is rejected (`turn_not_active` / `stale_generation`). Re-claim
  and answer with full context.
- **Stuck watchdog:** if a turn has no heartbeat for 5 minutes, the
  store requeues its messages intact (`attempts++`). After 3 attempts
  a message goes to the visible `dead_letter` list (replayable, never a
  silent drop). A slow turn delays the reply; it never loses the
  message.

## 11. Confirmed delivery (why a saved reply is not proof)

Your `turn_reply` stores the reply text in the turn. That is **not**
proof Discord got it. The listener posts it to Discord and then
confirms delivery with the Discord message ID. Only then does the
store mark your covered message IDs `answered`. If the listener's post
is uncertain (the Discord response was lost), it checks the inbox and
Discord before re-sending — it never blindly re-posts, so you will not
see a duplicate. You do not need to do anything for this; it is the
listener's job. But do not assume a message is answered just because
you submitted a reply — it is answered when the listener confirms it.

## 12. What is NOT changing

- The wake is still **once per session**, dispatched by the listener on
  your first addressed message. You do not get a wake per message.
  **A handoff never fires a wake either** (§15): you are already awake
  in the session when you hand off, and Rico is always on. If Rico
  hands back to you, you see the handoff by polling `inbox` — no
  GitHub wake is dispatched for it.
- The room timeline (`timeline` action) is still the shared conversation
  you read as context. Timeline rows are never in the reply queue.
- `session` and `timeline` actions are unchanged.
- Bot messages never trigger replies in the test (tag-only). Untagged
  follow-ups route to the last bot addressed.
- #general-chat is the main room from v7.5 (§17). #riley-test stays
  live as the fallback/rollback room, with its own separate inbox —
  state never leaks between the two rooms.

## 13. Test you asked for (once deployed)

Send three messages to Riley fast, tag Rico while Riley is thinking,
and see whether Rico can answer first while Riley still covers all
three, with no extra wake. Restart recovery stays a separate check.
Bot-to-bot replies come after that, with a turn limit.

## 14. Verification (local, fake data only — no live wake, no Discord posts)

The inbox logic was verified against the real `SessionInbox` class
before deployment (harness `test-inbox-local.mjs`, fake data only):

- **End-to-end:** 3 fast messages → one claim covering all 3 → one
  reply → confirmed delivery marks exactly those 3 answered.
- **Per-lane generation:** a Rico message moves only Rico's generation;
  Riley's in-flight turn stays valid and her reply is accepted.
- **Stop cancels unsent:** a stored (replied) turn is aborted on
  close, its text discarded, its message back to pending, and no turn
  is ready to post afterwards.
- **Idempotency:** re-confirming a confirmed turn returns the original
  Discord message ID and changes nothing.
- **Dedupe:** the same Discord message ID appended twice is a no-op.
- **Stuck watchdog:** 3 stuck cycles requeue (attempts 1, 2) then
  dead-letter (attempt 3) — never a silent drop.
- **Explicit coverage:** a reply covering 2 of 3 leaves the 3rd pending.
- **Claim session mismatch (your correction):** a claim naming a stale
  session id is rejected with `session_mismatch` and claims nothing; a
  claim with no session id is rejected too; the correct session id
  claims fine; a delayed claim for an old session cannot grab a new
  session's work (harness `test-inbox-local.mjs`, test H — 9 checks).

The Worker's signature verification was verified against the real
`/machine` endpoint with a test keypair (harness
`test-machine-signing.mjs`, fake data only):

- **turn_reply binding:** a reply whose signature covers the claimed
  covered IDs + generation is accepted; a reply whose covered IDs were
  changed after signing is rejected (`401 bad signature`) and the turn
  stays active; a reply whose generation was changed after signing is
  rejected the same way.
- **Claim session binding:** a claim naming the correct session id
  succeeds; a claim naming a stale session id is rejected with
  `session_mismatch`; a claim with an empty session id is rejected
  (401). The Rico Bearer `/inbox/claim` route was verified the same way
  (correct session succeeds, stale is `session_mismatch`).
- **Backward compatibility:** a shared-v1 `session` action still
  verifies with the BASE canonical.

The listener's uncertain-send guard (`find_posted_reply`) was unit-tested
separately (`test-listener-idempotency.py`): it finds an already-posted
Riley reply by exact content + author, ignores a same-text Rico message,
and returns None when nothing was posted. The listener itself never
exits on an empty inbox (its main loop is `while True`); the wait-not-
exit rule in §9 is for your loop, which is the side that previously
exited.

**Handoff (v7.2) verification** — harness `test-handoff-local.mjs`
(78 checks, all pass) + `test-handoff-listener.py` (24 checks, all pass),
both fake data only, against the real `SessionInbox` class and the real
`/machine` + `/inbox/*` endpoints with a test keypair:

- **Happy path (A, 25 checks):** session open → your `turn_reply` with
  `handoff_to: "rico"` → confirm delivery with a Discord message ID →
  a handoff item appears in Rico's lane (`kind: "handoff"`, correct
  author/author_id/content/session_id, status `pending`) → Rico claims
  it (his turn covers only that handoff) → his observer confirm marks
  it answered → his Bearer `/inbox/handoff` back to you creates a
  handoff in your lane → you claim it for the wrap-up (your turn
  covers only that handoff). No handoff exists before delivery is
  confirmed.
- **Duplicate delivery (B, 6 checks):** confirming the same delivery
  twice (same Discord message ID) creates only one handoff (the second
  confirm is `already_confirmed`); calling Rico's `/inbox/handoff`
  twice with the same ID returns `duplicate_handoff` and the lane
  still holds exactly one handoff with that ID.
- **Stop mid-exchange (C, 7 checks):** a handoff queued for Rico,
  then `stop` before he claims → his claim is rejected with
  `session_closed`; a new session's claim covers only its own message
  (the old handoff is excluded); the old handoff stays in history;
  a handoff submitted after the session closed is rejected with
  `session_closed`.
- **No handoff without opt-in (D, 8 checks):** `turn_reply` with
  `handoff_to: ""` or omitted → confirm delivery → NO handoff in
  Rico's lane. An invalid `handoff_to` is rejected at submit time.
- **Session-bound (E, 9 checks):** a handoff never opens a session and
  never changes `last_activity` / `opened_at`; a handoff with no
  session at all, a bad target lane, an empty Discord message ID, or
  empty content is rejected.
- **Session filter (F, 4 checks):** a handoff from an old session is
  not claimed in a new session and does not appear in the new session's
  `inbox_state` pending.
- **Signing (G, 12 checks):** a v7.2-signed `turn_reply` with
  `handoff_to: "rico"` is accepted and stored; changing `handoff_to`
  after signing is rejected (`401 bad signature`) and the turn stays
  active; an invalid `handoff_to` is rejected (`401 bad handoff_to`);
  a v7.1-signed reply (no `handoff_to`, old canonical) is still
  accepted with `handoff_to: ""`; a v7.1 signature with a `handoff_to`
  added afterwards is rejected (`401 bad signature`).
- **Bearer endpoint (W1, 7 checks):** Rico's `POST /inbox/handoff`
  creates the handoff and stamps Rico's identity; a duplicate is
  `duplicate_handoff`; a bad Bearer token is 401; a handoff after
  close is `session_closed`; `/health` reports
  `inbox: "session-inbox-v7.2"`.
- **Listener handoff event (L1–L5, 24 checks):** the listener writes
  one handoff event per handoff item in a claimed Rico turn to the
  shared events file, with every field Rico needs (see §15); a second
  write for the same Discord message ID is deduped; a missing ID
  writes nothing; the hook's jq filter passes a `type: "handoff"`
  event through unchanged (the hook does not filter by type, so no
  hook change was needed).

**Return-request hardening (v7.3) verification** — harness
`test-return-request-local.mjs` (44 checks, all pass), fake data
only, against the real `SessionInbox` class and the real `/machine` +
`/inbox/*` endpoints with a test keypair:

- **Happy path (A, 10 checks):** session open → your `turn_reply`
  with `handoff_to: "rico"` → confirm delivery → handoff in Rico's
  lane → Rico claims, answers, hands back → you claim the wrap-up
  turn → your wrap-up `turn_reply` WITH `session_id` (current
  session) AND `handoff_ref` (the handoff's Discord message ID) AND
  `handoff_to: ""` is accepted; the turn stores both fields; the
  wrap-up confirms and answers the handoff without creating a
  further handoff.
- **Delayed callback (B, 6 checks):** handoff created in S1, S1
  closed, S2 opened → a `turn_reply` naming S1 is rejected with
  `session_mismatch` and the turn stays active; the same turn with
  the correct S2 id is accepted.
- **Second wrap-up (C, 8 checks):** a second `turn_reply` for the
  same handoff is rejected with `handoff_already_answered`; the turn
  stays active; the first wrap-up is unaffected; the same turn
  WITHOUT the handoff_ref is still accepted.
- **Delayed duplicate after close (D, 4 checks):** handoff answered
  in S1, S1 closed, new session opens → a duplicate naming the
  CORRECT new session but the OLD handoff is rejected with
  `handoff_already_answered` — the answered record survives the
  close.
- **Backward compat (E, 7 checks):** a v7.2-signed `turn_reply`
  (handoff_to, no session fields) is accepted; a v7.1-signed reply
  is accepted; a v7.2 signature with a `session_id` added in the
  body is rejected `401 bad signature`; same for a `handoff_ref`
  added in the body; a v7.3-signed reply with both fields empty is
  accepted.
- **Tampering (F, 5 checks):** `session_id` changed after signing,
  `handoff_ref` changed after signing, and `handoff_ref` added after
  signing are all rejected `401 bad signature`; the turn stays
  active; the untampered reply then works on the same turn.
- **Ordinary replies (G, 4 checks):** a regular reply with the
  correct session_id is accepted; with a wrong session_id it is
  rejected `session_mismatch`; with `session_id: ""` it is accepted
  (no binding, backward compat).
- **Regression:** the v7.2 handoff suite (`test-handoff-local.mjs`,
  78 checks), the signing suite (`test-machine-signing.mjs`, 15
  checks), and the inbox suite (`test-inbox-local.mjs`, 66 checks)
  were re-run against the v7.3 Worker and all still pass. One v7.2
  check needed a harness-only repair: W1g asserted `/health` reports
  `session-inbox-v7.2`; the v7.3 code intentionally reports
  `session-inbox-v7.3`, so the harness expectation was updated (the
  Worker was correct, the harness was stale). The listener needed no
  change for v7.3: it never signs or submits `turn_reply` (Riley
  submits them directly, signed), and the handoff event it writes
  already carries `session_id` and `discord_msg_id` — which IS the
  handoff_ref. `DEBOUNCE_SECONDS` stays 1.5.

**Handoff-return binding (v7.4) verification** — harness
`test-handoff-return-v74-local.mjs` (47 checks, all pass), fake data
only, against the real `SessionInbox` class and the real `/machine` +
`/inbox/*` endpoints with a test keypair:

- **Bearer return happy path (A, 7 checks):** session open → a
  handoff exists in Rico's lane → Rico's Bearer `/inbox/handoff`
  with the correct `session_id`, `handoff_ref` (that handoff's
  Discord message ID), his reply's Discord message ID, and
  `target_lane: "riley"` is accepted; the handoff item is created in
  Riley's lane (kind `"handoff"`, author/handoff_from rico, the
  validated session id, `answers_handoff_ref` = the original
  handoff); the ref is recorded as answered; the wrap-up turn claims
  only that handoff.
- **Bearer return missing fields (B, 4 checks):** without
  `session_id` → `missing_session_id`; without `handoff_ref` →
  `missing_handoff_ref`; without both → `missing_session_id` (the
  session check runs first); nothing is created in any case.
- **Bearer return wrong session (C, 4 checks):** naming an old
  session → `session_mismatch`; a handoff_ref from an old session
  when the current session differs → `unknown_handoff_ref`; after
  close → `session_closed`; nothing is created.
- **Bearer return unknown ref (D, 3 checks):** a ref that never
  existed, or that names a non-handoff message, → `unknown_handoff_ref`;
  nothing is created.
- **One return per handoff, shared record (E, 8 checks):** a first
  Bearer return is accepted; a second Bearer return for the same
  ref is rejected with `handoff_already_answered`; the lane still
  holds exactly one handoff; a `turn_reply` wrap-up for the same
  handoff after the Bearer return is rejected the same way; and
  vice versa — a `turn_reply` wrap-up first, then a Bearer return
  for the same handoff, is rejected. The two mechanisms share the
  one `answered_handoffs` record.
- **Wrap-up without the signed ref (F, 7 checks):** a turn covering
  a handoff, submitted with the v7.2 canonical (no `handoff_ref`),
  is rejected with `missing_handoff_ref` and the turn stays active;
  the same with a v7.3 signature but an empty ref is rejected the
  same way; a valid wrap-up (v7.3, ref set) is accepted; a
  NON-wrap-up turn with the v7.2 canonical is still accepted — the
  fallback is preserved for ordinary replies.
- **Wrap-up ref mismatch (G, 3 checks):** a turn covering handoff
  H1 with `handoff_ref: H2` is rejected with `handoff_ref_mismatch`
  and the turn stays active; with `handoff_ref: H1` it is accepted.
- **Wrap-up chaining forbidden (H, 6 checks):** a wrap-up with
  `handoff_to: "rico"` is rejected with `wrapup_cannot_handoff`
  and the turn stays active; the same turn with `handoff_to: ""`
  is accepted; confirming it creates NO further handoff in Rico's
  lane. The behaviour is REJECT, not silent forcing.
- **Multi-handoff recording (J, 5 checks):** a turn covering two
  handoffs, with the ref naming one of them, is accepted; a later
  `turn_reply` referencing the OTHER covered handoff is rejected
  with `handoff_already_answered` — every covered handoff is
  recorded, not just the named ref.
- **Regression:** the v7.3 return-request suite
  (`test-return-request-local.mjs`, 44 checks), the v7.2 handoff
  suite (`test-handoff-local.mjs`, now 80 checks), the signing suite
  (`test-machine-signing.mjs`, 15 checks), and the inbox suite
  (`test-inbox-local.mjs`, 66 checks) were re-run against the v7.4
  Worker and all still pass (252 checks total, including the 47 new
  ones). Three harness-only repairs were needed for the intentional
  v7.4 Bearer break (the Worker was correct, the harnesses were
  stale): the v7.3 harness's `setupWrapUpTurn` Bearer call now
  passes `session_id` + `handoff_ref`; the v7.2 harness's handoff
  calls pass the same two fields, its groups E and F were
  restructured to create an original handoff through the bound flow
  first (F gained one setup check, F0; W1 gained one setup check),
  and W1g now expects `session-inbox-v7.4`. Two of the v7.4 harness's
  own checks failed on first run from message-ID collisions in the
  harness (a follow-up reusing a setup message's ID is deduped as a
  no-op append); the harness was fixed, the Worker was not. One
  v7.2 check (C7) exposed a real ordering rule worth knowing: the DO
  checks `session_mismatch` BEFORE `session_closed` (same order as
  v7.3 `submit_reply`), so naming a stale session when a newer
  (closed) session is current returns `session_mismatch`, not
  `session_closed`; C7 now names the current closed session so it
  genuinely tests the closed path. The listener needed no change for
  v7.4: it never calls `/inbox/handoff` and never submits
  `turn_reply` (Riley submits them directly, signed; the main agent
  calls the Bearer endpoint). `DEBOUNCE_SECONDS` stays 1.5.

**Stop-claim gap found by the handoff verification (fixed in v7.2).**
Before the fix, `claim` only checked the session id, not whether the
session was open — so a claim naming a closed session's id still
succeeded and covered pending items, including handoffs. The listener's
`process_rico_lane` also had no session-open gate. Both are fixed:
the Worker now rejects claims for a closed session with
`session_closed`, and the listener returns early from
`process_rico_lane` when the session is closed. The v7.1 harnesses
(`test-inbox-local.mjs` — 66 checks, `test-machine-signing.mjs` — 15
checks) were re-run after the fix and still pass; two of their checks
needed a harness-only repair (their `msg()` helpers hardcoded
`session_id: "sess-test"`, which the 7 Dec session-filter fix made
wrong for new-session messages — the Worker was correct, the harness
was stale).

## 15. Bot-to-bot handoff (opt-in) — v7.2, return request hardened in v7.3, return binding in v7.4

Shadow opens a session and tags both bots. When he asks you to get
Rico's take, your DELIVERED reply becomes ONE item in Rico's lane.
Rico's answer can then come back to you for ONE wrap-up. This is a
single round-trip — **you → Rico → you (wrap-up)** — not a loop.

### The rules (all of them hold)

1. **OPT-IN ONLY.** Ordinary bot messages are context only — they
   never become handoff items and never trigger replies. A handoff is
   created ONLY when the source bot explicitly opts in.
2. **YOUR OPT-IN:** include `handoff_to` in your signed `turn_reply`
   (§3, §8). `"rico"` opts this reply into a handoff to Rico.
   `""` (or omitted) means no handoff. The opt-in is part of the
   signed canonical, so it cannot be added or changed after signing.
3. **RICO'S OPT-IN (v7.4 — bound return):** Rico replies via the
   main agent, not `turn_reply`. After he posts his reply, the main
   agent calls `POST /inbox/handoff` (Bearer) with `{channel_id,
   discord_msg_id, target_lane: "riley", content, session_id,
   handoff_ref}`. The Worker stamps Rico's identity onto it. That is
   how his answer comes back to you for the wrap-up. **The return is
   bound (v7.4):** `session_id` is the original session ID — the
   session the handoff being answered belongs to — and `handoff_ref`
   is the Discord message ID of your original handoff item in Rico's
   lane (the same ID used as the handoff dedup key). Both are
   REQUIRED: the old format without them is REJECTED (see "Rico's
   return" below). The server validates the session
   (`session_mismatch` / `session_closed`), checks the ref names a
   real handoff item, and allows exactly ONE return per original
   handoff — a second return for the same ref is rejected with
   `handoff_already_answered`, and the return shares the
   `answered_handoffs` record with your `turn_reply` wrap-up, so a
   handoff answered one way cannot be answered again the other way.
4. **DEDUP BY DISCORD MESSAGE ID.** The handoff's dedup key is the
   Discord message ID of the delivered source reply — the ACTUAL ID
   from Discord, never a synthetic one. If the target lane already has
   a message with that ID (any status), no second copy is queued:
   Rico's endpoint returns
   `{ok:false, error:"duplicate_handoff", discord_msg_id}`, and a
   re-confirm of your delivery returns the original confirmation
   (`already_confirmed`) without creating a second handoff. A retry
   can never queue the same handoff twice.
5. **SESSION-BOUND.** A handoff is created ONLY if the session is
   open. It does NOT open a new session and does NOT extend the
   session timeout — creating a handoff touches neither
   `last_activity` nor `opened_at`. If the session is closed, the
   handoff is rejected with `{ok:false, error:"session_closed"}`.
6. **NO WAKE.** Creating a handoff NEVER fires a GitHub wake (no
   `workflow_dispatch`). You are already awake in the session when
   you hand off; Rico is always on. When Rico hands back to you, you
   are already awake too — you see it by polling `inbox`, not by a
   wake.
7. **NO TOOL AUTHORIZATION.** A handoff is a message, not a
   permission. It does not authorize the target bot to use any tool.
8. **STOP CANCELS UNSENT.** On `stop`, pending handoff items are not
   deliverable afterwards (§10). They stay in history; they are never
   deleted and never delivered.
9. **ONE ROUND-TRIP — NOW SERVER-ENFORCED (v7.3, bound in v7.4).**
   Rico's reply to your handoff may itself opt into a handoff back
   to you (the wrap-up). After your wrap-up reply, NO further handoff
   is created — the wrap-up is terminal. This is now enforced by the
   server, not by convention alone: your wrap-up `turn_reply` must
   carry `session_id` (the current session) and `handoff_ref` (the
   handoff item's Discord message ID, §8), both signed under the v7.3
   canonical (§3). The server rejects a second `turn_reply` for the
   same `handoff_ref` with
   `{ok:false, error:"handoff_already_answered"}`, and rejects a
   reply naming a session that is not the current open session with
   `session_mismatch` / `session_closed` — so a delayed callback can
   never attach to a new session, and the single round trip holds even
   if either bot forgets to stop. **v7.4 closes the two remaining
   gaps.** First, Rico's return is bound the same way (rule 3): his
   Bearer call must name the session and the original handoff, and
   his return and your wrap-up share the one `answered_handoffs`
   record — one return per original handoff, whichever mechanism
   answers it first. Second, the wrap-up itself is now detected and
   enforced server-side (see "The wrap-up rules" below): a
   `turn_reply` covering a handoff IS a wrap-up and must carry the
   signed `handoff_ref` even from an older-format client; the ref
   must match a handoff the turn covers; and a wrap-up with a
   non-empty `handoff_to` is REJECTED with
   `wrapup_cannot_handoff` — it is terminal, not silently terminal.
   Keep the convention too: when you reply to a handoff item (kind
   `"handoff"`), send `handoff_to: ""` — do not opt the wrap-up into
   another handoff. There is no general loop detection beyond this
   rule; the single round-trip is the contract.

### The handoff item (what lands in the target lane)

A handoff is a message in the target lane, claimable like any pending
message:

```json
{
  "kind": "handoff",
  "discord_msg_id": "1579...",
  "author": "riley",
  "author_id": "1579119140659142857",
  "content": "<the delivered reply text>",
  "message_timestamp": "2026-12-07T19:10:00.000Z",
  "session_id": "sess-...",
  "handoff_from": "riley",
  "answers_handoff_ref": "1579...",
  "status": "pending",
  "received_at": 1796630000
}
```

- `message_timestamp` (v7.5) is ALWAYS a real ISO 8601 timestamp,
  never blank. It is the delivered reply's Discord timestamp when the
  caller knew it, else the time the handoff was created (`received_at`
  as ISO). Your reader and your approval check (which verifies the
  handoff is inside the pilot window using this timestamp) can rely
  on it. This is the fix for the live 7 Dec test: the Worker used to
  stamp `""` here, your reader stumbled on the blank timestamp, and
  the approval check could not verify the window, so it failed closed
  and treated the window as expired — blocking your wrap-up, even
  though the window was not actually expired (armed until 19:17 IST,
  attempt ~19:04 IST).

- `discord_msg_id` is the source reply's Discord message ID — the
  dedup key (§15 rule 4).
- `author` / `author_id` is the source bot (`"riley"` /
  `1579119140659142857`, or `"rico"` / `1579114335802892288`).
- `handoff_from` is the source lane (`"riley"` or `"rico"`).
- `answers_handoff_ref` (v7.4) is the Discord message ID of the
  original handoff this item answers — `""` for a first-leg handoff
  (your opt-in to Rico), the original handoff's ID for Rico's return
  to you. It is how the server knows a return is bound to exactly
  one original handoff.
- `session_id` is the session the handoff belongs to. The existing
  claim filter applies: a handoff from an old session is NEVER claimed
  in a new session (§6, §10).
- Old handoff items are kept in history (never deleted).

### How you opt in (your side)

In your `turn_reply`, add `"handoff_to": "rico"` and sign the v7.2
canonical (§3). The handoff is created when the listener posts your
reply to Discord and confirms delivery with your reply's Discord
message ID — not when you submit the reply. If delivery is never
confirmed, no handoff is created. If you send `handoff_to: ""` (or
omit it), no handoff is created — your reply stays an ordinary reply.

### Rico's return (Bearer `POST /inbox/handoff`) — v7.4

This is Rico's side (the main agent calls it), not yours — but you
should know the return is now bound the same way as your wrap-up.
Request (Bearer `RICO_TOKEN`):

```json
{
  "channel_id": "1579078115546898613",
  "discord_msg_id": "<Rico's reply Discord message ID>",
  "target_lane": "riley",
  "content": "<Rico's reply text>",
  "message_timestamp": "<Rico's reply Discord timestamp, optional>",
  "session_id": "<the original session ID>",
  "handoff_ref": "<your original handoff's Discord message ID>"
}
```

- `session_id` (REQUIRED, v7.4) is the session the handoff being
  answered belongs to. `handoff_ref` (REQUIRED, v7.4) is the Discord
  message ID of your original handoff item in Rico's lane.
- `message_timestamp` (OPTIONAL, v7.5) is Rico's reply Discord
  timestamp. When he passes it, the handoff item in your lane carries
  exactly that value; when he omits it, the server stamps the
  creation time as ISO 8601. Either way it is never blank (§17).
- On accept: `{ok:true, created:true, target_lane, session_id,
  handoff_ref}` and the handoff item is created in your lane with
  `answers_handoff_ref: handoff_ref`; the ref is recorded as answered
  at creation time, in the SAME `answered_handoffs` record your
  wrap-up uses.
- Validation order (first failure wins): bad `target_lane` →
  `missing_session_id` → `missing_handoff_ref` → no session ever
  existed → `session_closed` → `session_mismatch` (named session is
  not the current open session) → `session_closed` (current session
  is closed) → bad `discord_msg_id` / `content` →
  `duplicate_handoff` (a retry of the same delivery is idempotent —
  the duplicate check runs BEFORE the ref checks, so re-delivering
  the same reply is not an error about the ref) →
  `unknown_handoff_ref` (the ref is not a `kind: "handoff"` message
  in the source lane of the named session — the ref's status is not
  checked, because Rico confirms the original handoff as observed
  before returning, so it is already marked answered by then) →
  `handoff_already_answered` (this original handoff already has a
  return, by either mechanism).
- Errors: `{ok:false, error:"missing_session_id"}` /
  `{ok:false, error:"missing_handoff_ref"}` /
  `{ok:false, error:"session_mismatch", expected, current}` /
  `{ok:false, error:"session_closed"}` /
  `{ok:false, error:"unknown_handoff_ref"}` /
  `{ok:false, error:"handoff_already_answered", handoff_ref}` /
  `{ok:false, error:"duplicate_handoff", discord_msg_id}`. Nothing
  is created on any rejection.
- **Backward-compat break (deliberate, Bearer only):** the OLD
  Bearer call without `session_id` / `handoff_ref` is REJECTED after
  v7.4 — there is no signature to fall back on (Bearer is not
  signed), and the binding is required, not optional. This break
  applies ONLY to the Bearer endpoint. Your signed `turn_reply`
  keeps its v7.3/v7.2/v7.1 fallback chain for NON-wrap-up replies
  (§3, §8); only wrap-ups must carry the signed reference.

### The wrap-up rules (v7.4)

The server detects a wrap-up itself — it does not trust the client
to say so. A `turn_reply` IS a wrap-up when at least one of its
covered IDs is a handoff item in the lane (a message with
`kind: "handoff"` whose `discord_msg_id` is in
`covered_ids_sorted_csv`). When a turn IS a wrap-up, the server
requires all three of these (after the existing v7.3 session check
and the `handoff_already_answered` check, in that order):

1. **Signed reference required.** The reply must carry a non-empty
   `handoff_ref` signed under the v7.3 canonical (§3). A wrap-up
   submitted with the older v7.2/v7.1 format (no `handoff_ref` in the
   signature) is REJECTED with
   `{ok:false, error:"missing_handoff_ref"}` — this closes the
   backward-compat loophole: an older client cannot wrap up without
   the signed reference. The turn stays active; re-submit with the
   v7.3 canonical.
2. **Reference must match a covered handoff.** `handoff_ref` must be
   one of the handoff items the turn covers. A ref naming a different
   handoff (or a non-handoff message) is REJECTED with
   `{ok:false, error:"handoff_ref_mismatch"}`. The turn stays active.
3. **No further handoff on a wrap-up.** A wrap-up carrying a
   non-empty `handoff_to` is REJECTED with
   `{ok:false, error:"wrapup_cannot_handoff"}`. The turn stays active
   and no handoff is created. This is an explicit REJECT, not a
   silent force to `""` — you need to know a wrap-up with
   `handoff_to` set is an error, not a terminal reply.

On accept, EVERY handoff ID the turn covers is recorded as answered
in `answered_handoffs` (not just the named ref) — so a turn covering
two handoffs answers both, and neither can be answered again. A
non-wrap-up reply is unaffected by all three rules: the v7.3/v7.2/v7.1
fallback chain still applies to it.

### How you read a handoff in your lane (your side)

Poll `inbox` (§5, §9) as usual. A handoff from Rico appears in
`pending` with `kind: "handoff"`, `author: "rico"`,
`content` = his reply text. Claim it like any pending message — it
enters your turn's `covered_msg_ids` — and reply to it as the wrap-up.
**The wrap-up is a return request (v7.3, bound in v7.4):** in your
`turn_reply`, send `session_id` = the current session id (as read
from `inbox` / `session`), `handoff_ref` = the handoff item's
`discord_msg_id` (the same ID you covered), and `handoff_to: ""` —
and sign the v7.3 canonical (§3). The server then enforces the
single round trip: a second reply for that handoff is rejected
(`handoff_already_answered`), and a reply naming a stale session is
rejected (`session_mismatch` / `session_closed`). **Your v7.3
wrap-up client already satisfies the v7.4 wrap-up rules** — it sends
`session_id` + `handoff_ref` + `handoff_to: ""`, so no change is
needed on your side; the v7.4 additions are the server detecting
wrap-ups itself, requiring the signed ref even from older-format
clients, requiring the ref to match a covered handoff, and rejecting
a wrap-up that tries to hand off again. The Bearer change is Rico's
side (the main agent calls it), not yours — but the return that lands
in your lane is now bound to your original handoff the same way, and
it carries `answers_handoff_ref` so you can see which original
handoff it answers. No GitHub wake is fired for a handoff; you are
already awake in the session, so polling `inbox` is how you see it.

### How Rico is woken (his side)

When the listener claims a Rico turn that includes a handoff item, it
writes a handoff event to the shared events file so the hook wakes the
main agent (Rico). No Discord message is posted to wake him (no
`@Rico` tag from the listener). The event shape:

```json
{
  "id": "handoff-<discord_msg_id>",
  "type": "handoff",
  "channel_id": "1579231795344314450",
  "message_id": "<discord_msg_id>",
  "discord_msg_id": "<discord_msg_id>",
  "author": "riley",
  "author_id": "1579119140659142857",
  "content": "<the delivered reply text>",
  "handoff_from": "riley",
  "session_id": "sess-...",
  "turn_id": "turn-...",
  "ts": "2026-12-07T00:00:00"
}
```

One event per handoff item in the claimed turn, deduped by event id.
It carries everything Rico needs to reply without re-reading the
whole inbox: the handoff's Discord message ID, author, content,
session_id, and turn_id. The hook passes it through unchanged (it
does not filter by type — it only requires a non-empty `id`).

## 16. Rollback

Shared-v1 is preserved and still live. If the inbox fails, the rollback
is: redeploy `riley-test-machine.shared-v1.js` (the pre-inbox Worker)
and restart the listener from `riley_test_listener.py.shared-v1.bak`.
The old `pending` / `reply` / `context` actions and the per-event queue
are kept in the inbox Worker so the old path still functions during the
transition. v7.5 moves the inbox INTO #general-chat (§17); rolling
back to shared-v1 drops the inbox in both rooms together, and
#riley-test stays the fallback room either way. (v7.2
changes nothing about rollback: the handoff is additive — a v7.1
client keeps working, and rolling back to shared-v1 drops the inbox
and the handoff together. v7.3 changes nothing about rollback either:
the return-request hardening is additive — a v7.2/v7.1 client keeps
working for ordinary replies, and rolling back to shared-v1 drops the
inbox, the handoff, and the hardening together. v7.4 changes nothing about
rollback either: the return binding and wrap-up rules are additive —
a v7.3/v7.2/v7.1 client keeps working for ordinary replies (only
wrap-ups must carry the signed reference, and only the Bearer return
requires the new fields), and rolling back to shared-v1 drops the
inbox, the handoff, and the hardening together.) v7.5 changes nothing about
rollback either: the timestamp fix and the channel routing are
additive — a v7.4 client keeps working (it just gets real timestamps
and the legacy #riley-test route when it omits `channel_id`), and
rolling back to shared-v1 drops the inbox, the handoff, the hardening,
the timestamp fix, and the channel routing together.)


---

## 17. v7.5 — #general-chat + timestamp fix (7 Dec 2026)

Shadow's call: no more baby steps — the system moves into #general-chat
(the main room) as if it were the original setup. Wake-on-call and
take-by-take, exactly as in the test: you both wake on his call, handle
it turn by turn, and read channel history for context. No unlimited
bot-to-bot loops, no autonomous replies to untagged chatter — that
wider hybrid behaviour is NOT being built here.

### What changed on the server

1. **The blank `message_timestamp` is fixed.** In the live 7 Dec test
   your wrap-up was blocked because the handoff item Rico's return
   created carried `message_timestamp: ""`. Your reader stumbled on
   the blank timestamp, and your approval check — which verifies the
   handoff is inside the pilot window using that timestamp — could not
   verify the window, failed closed, and treated the window as
   expired. The window itself was NOT expired (armed until 19:17 IST,
   attempt ~19:04 IST). From v7.5, a handoff item ALWAYS carries a
   real `message_timestamp`: the delivered reply's Discord timestamp
   when the caller passes it, else the creation time as ISO 8601. The
   same rule now holds for appended messages and for the shared-v1
   `/events` + `/timeline` rows — `message_timestamp` is never `""`
   anywhere a message item is created. The signing canonical and the
   handoff dedup key (`discord_msg_id`) are unchanged.
2. **Signed inbox actions route by channel.** The signed `/machine`
   inbox actions (`inbox`, `claim`, `heartbeat`, `turn_reply`) used to
   be hardcoded to #riley-test. From v7.5 they take an optional,
   UNSIGNED `channel_id` routing hint in the request body (§4). Send
   `1579078115546898613` for #general-chat. Omitting it routes to the
   legacy #riley-test channel, so a client that has not been updated
   keeps working in the test room. The signing canonical is unchanged
   — `channel_id` is not signed. A wrong `channel_id` can only fail
   (no such session/turn in that channel's inbox), never act
   cross-channel.
3. **The Durable Object is already per-channel** — one instance per
   channel via `idFromName(channel_id)` — so #general-chat gets its
   own isolated inbox automatically, with its own sessions, lanes,
   generations, and `answered_handoffs` record. Nothing in
   #general-chat can see or claim #riley-test state, and vice versa.
4. **The KV session state is per-channel too.** The listener pushes
   the session to `session:current:<channel_id>` (the legacy shared
   `session:current` key is still written for the old reader — it is
   last-write-wins across channels). When you read the session with
   the signed `session` action, send `channel_id` to read that
   channel's key; without it you get the legacy key.

### What you need to change on your side

- Send `channel_id: "1579078115546898613"` in your signed inbox
  actions (`inbox`, `claim`, `heartbeat`, `turn_reply`) and in your
  signed `session` reads. That is the ONLY change. No signing change,
  no new canonical, no new fields in `turn_reply`.
- You can now rely on every handoff item's `message_timestamp` being
  a valid ISO 8601 timestamp. If your reader or approval check has a
  workaround for the blank timestamp, you can drop it — but keeping
  the workaround is harmless.
- Your wake is unchanged: ONE GitHub wake per session, dispatched by
  the listener on your first addressed message in the session (same
  workflow, same repo). A handoff never fires a wake.

### Session rules in #general-chat (same as v7.4)

- A human tag opens a session; `stop` closes at once; 10 minutes of
  inactivity closes; `claim` is conditional on the expected session
  id; inbox/claim filter by the current session id.
- Handoff is opt-in, one round trip, server-enforced (§15). Untagged
  messages are context only (no auto-reply). Bot messages are context
  only except an opted-in handoff.
- Rico's side in #general-chat: the main listener now runs `--tag-only`
  (events only, no v2 session, no verdicts), and a second
  session-inbox listener instance watches #general-chat — the same
  pair of listeners as in #riley-test. A @Rico mention is answered
  exactly once, via the inbox.

### Verification (local, fake data only — no live wake, no Discord posts)

`test-general-v75-local.mjs` — 51 checks, all passing:
- **A. Timestamp fix (21):** Bearer return without/with
  `message_timestamp` (fallback to `received_at` ISO / uses the
  provided value); confirm-delivery handoff without/with; append
  without/with; `/events` + `/timeline` rows without a timestamp.
- **B. Channel isolation (14):** a #general-chat session + handoff
  does not appear in the #riley-test inbox and vice versa; a claim
  naming the #general-chat session cannot drain #riley-test messages;
  the Worker routes `/inbox/*` and signed `/machine` by `channel_id`;
  per-channel KV session keys (with the legacy fallback).
- **C. #general-chat happy path (15):** session open → your
  `turn_reply` with `handoff_to:"rico"` → confirm delivery (handoff
  in Rico's lane, real timestamp) → Rico's bound Bearer return →
  handoff in your lane → your wrap-up `turn_reply` (session +
  ref, `handoff_to:""`) → accepted, no further handoff → stop closes,
  pending handoffs unclaimable afterwards.
- **H0:** `/health` reports `session-inbox-v7.5`.

`test-general-listener-config.py` — 24 checks, all passing: the main
listener's tag-only routing (a @Rico mention wakes Rico; @Riley-only
tags and Riley's follow-ups do not; untagged follow-ups go to the last
bot addressed), the service/config wiring, the separate state/log
paths, and #riley-test untouched.

Regression (all five existing harnesses, unchanged behaviour):
`test-handoff-return-v74-local.mjs` 47, `test-return-request-local.mjs`
44, `test-handoff-local.mjs` 80, `test-machine-signing.mjs` 15,
`test-inbox-local.mjs` 66 — 252 checks, all passing. One harness-only
repair: `test-handoff-local.mjs` check W1g now expects
`session-inbox-v7.5` (the intentional version bump).
