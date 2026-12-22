// riley-test-machine — session inbox (v7.3) + shared-v1 preserved.
// TEMPORARY machine (unattended) test Worker for the Rico/Riley wake pilot.
// Serves ONLY fake/synthetic data. No Discord data, no real context, no mailbox.
//
// v7.2 (7 Dec 2026) adds the OPT-IN bot-to-bot handoff: a bot's delivered
// reply can become ONE item in the other bot's lane, but ONLY when the
// source bot explicitly opts in. Riley opts in with `handoff_to` in her
// signed turn_reply (v7.2 extended canonical); Rico opts in with the
// Bearer POST /inbox/handoff endpoint after posting a reply. Ordinary
// bot messages are context only and never become handoff items. A
// handoff is deduped by the source reply's Discord message ID, is
// session-bound (never opens or extends a session), never fires a GitHub
// wake, never authorizes tool use, and is cancelled by stop (it stays in
// history but is never deliverable after the session closes). Single
// round-trip only: Riley -> Rico -> Riley wrap-up, then stop.
//
// v7.3 (7 Dec 2026) hardens the RETURN request — a turn_reply that
// answers a handoff (the wrap-up) — at Riley's request. The reply must
// carry the expected session ID (`session_id`) and a reference to the
// original handoff it answers (`handoff_ref`, the handoff item's
// Discord message ID), both appended to the signed turn_reply canonical.
// The server enforces both: a reply naming a session that is not the
// current open session is rejected (session_mismatch / session_closed),
// so a delayed callback can never attach to a new session; and a
// handoff_ref is answered at most ONCE — a second turn_reply for the
// same handoff is rejected (handoff_already_answered), so the single
// round trip is enforced server-side instead of relying on both bots
// to remember to stop. The answered-handoff record is kept for history
// and is never cleared on session close. A v7.2/v7.1 client still works
// for ordinary replies (both fields empty); a non-empty session_id or
// handoff_ref must be signed under the v7.3 canonical.
//
// v7.4 (7 Dec 2026) binds the RETURN handoff the same way —
// Riley's hardening request, relayed by Shadow. v7.3 bound HER final
// reply (the wrap-up turn_reply), but the Bearer POST /inbox/handoff
// (Rico's return to her) was unbound: it took no session ID and no
// reference to the original handoff. v7.4 requires both: the Bearer
// call must name the original session (session_id) and the original
// handoff it answers (handoff_ref, the Discord message ID of the
// handoff item in Rico's lane), and the server allows exactly ONE
// return per original handoff — the Bearer return and the turn_reply
// wrap-up SHARE the answered_handoffs record, so a handoff answered
// through either mechanism cannot be answered again through the
// other. v7.4 also closes the wrap-up loophole in submit_reply: a
// turn_reply that covers a handoff IS a wrap-up, and a wrap-up must
// carry the SIGNED handoff_ref (v7.3 canonical) matching one of the
// handoffs it covers, and must not hand off again (wrapup_cannot_
// handoff) — even if the client used the older v7.2/v7.1 reply
// format. Non-wrap-up replies keep the v7.3/v7.2/v7.1 fallback chain.
// The signing canonical is unchanged in v7.4 (v7.3 is still the
// latest); the wrap-up rule is enforced in submit_reply, not in the
// signature. The old Bearer format (no session_id / handoff_ref) is
// REJECTED after v7.4 — a deliberate break for the Bearer endpoint
// only (Bearer is not signed, so there is no signature to fall back
// on, and Riley explicitly wants the binding required, not optional).
//
// v7.5 (7 Dec 2026) fixes the BLANK message_timestamp defect and moves
// the system into #general-chat (the main room, channel
// 1579078115546898613) on Shadow's word ("no more baby steps").
//   - Timestamp fix: createHandoff hardcoded message_timestamp to "".
//     The Bearer /inbox/handoff return therefore created a handoff
//     item with a blank timestamp; Riley's reader stumbled on it, and
//     her approval check — which verifies the handoff is inside the
//     pilot window using that timestamp — could not verify the window,
//     failed closed, and treated the window as expired, blocking her
//     wrap-up in the live 7 Dec test (the window itself was NOT
//     expired: armed until 19:17 IST, attempt ~19:04 IST). v7.5: a
//     handoff item ALWAYS carries a real message_timestamp — the
//     delivered reply's Discord timestamp when the caller passes it
//     (message_timestamp in the Bearer body / confirm_delivery body),
//     else the received_at time as ISO 8601. The same invariant is
//     applied to appended messages and to the shared-v1 /events +
//     /timeline rows: message_timestamp is never "" anywhere a message
//     item is created. The signing canonical and the handoff dedup key
//     (discord_msg_id) are UNCHANGED.
//   - #general-chat: the Worker needs NO channel hardcoding — the
//     Durable Object is already one instance per channel via
//     idFromName(channel_id), so #general-chat gets its own isolated
//     inbox automatically. Only the listener wiring changes (a second
//     session-inbox listener instance for #general-chat, and the main
//     listener runs --tag-only on #general-chat so the inbox owns the
//     session state). #riley-test keeps its own instance and its own
//     listeners as the fallback/rollback. Session rules, wake model
//     (one GitHub wake per session), handoff, and wrap-up rules are
//     unchanged in #general-chat.
//
// Auth:
//   - Riley (signed): Ed25519 signed requests against her public key (kid riley-pilot-01).
//     NO Cloudflare Access on this Worker (unattended — no browser/PIN). NO shared secret.
//     The Worker only holds Riley's PUBLIC key; her private key stays with her.
//   - Rico (listener): Bearer RICO_TOKEN (Worker secret) on /events, /reply/*, /inbox/*
//     so the listener can push ping events, poll for pongs, and drive the inbox.
//     Rico-side only.
// Signed-request rules (all enforced on every POST /machine):
//   - kid must be "riley-pilot-01"
//   - ts (unix seconds) must be within 60 seconds of now
//   - nonce is one-time (stored in KV for 120s; a reused nonce is rejected)
//   - sig is a base64url Ed25519 signature over the canonical message.
//     BASE (all actions except turn_reply):
//       kid + "\n" + ts + "\n" + nonce + "\n" + action + "\n" + event_id + "\n" + text
//     EXTENDED (turn_reply only — Riley's correction, 7 Dec 2026): the
//     signature binds exactly what the reply changes:
//       kid + "\n" + ts + "\n" + nonce + "\n" + "turn_reply" + "\n" + turn_id
//           + "\n" + reply_text + "\n" + covered_ids_sorted_csv + "\n" + generation
//     v7.2 (7 Dec 2026, opt-in handoff): turn_reply appends one more
//     field — handoff_to ("" / "rico" / "riley"):
//       ... + "\n" + generation + "\n" + handoff_to
//     v7.3 (7 Dec 2026, return-request hardening): turn_reply appends
//     two more fields — the expected session ID and the original
//     handoff it answers:
//       ... + "\n" + handoff_to + "\n" + session_id + "\n" + handoff_ref
//     where session_id is "" (no session binding, default) or the
//     "sess-..." id of the session this reply belongs to, and
//     handoff_ref is "" (not answering a handoff, default) or the
//     Discord message ID of the handoff item being answered. The
//     signature therefore binds the session and the handoff reference:
//     a session_id or handoff_ref added or changed after signing fails
//     verification.
//     A v7.1 client (no handoff_to field) still verifies: if handoff_to
//     is "" and the v7.2 canonical fails, the Worker also tries the v7.1
//     canonical. A non-empty handoff_to never falls back — the opt-in
//     must be signed under v7.2. A v7.2 client (handoff_to signed, no
//     session_id / handoff_ref) still verifies: if session_id and
//     handoff_ref are both "" and the v7.3 canonical fails, the Worker
//     also tries the v7.2 canonical. A NON-empty session_id or
//     handoff_ref never falls back — the return-request binding must be
//     signed under v7.3.
//     where covered_ids_sorted_csv is the covered message IDs sorted
//     (lexicographically) and joined with ",". A reply whose covered IDs
//     or generation were changed after signing fails verification.
//   - action is "context" (fetch), "reply" (post a reply), "pending"
//     (list unreplied events), "session" (read the current session
//     state: open/closed, session_id, opened_at, last_activity), "timeline"
//     (read the room timeline for a session: the session ID goes in
//     event_id, and it returns {session_id, messages} for that room only),
//     or one of the session-inbox actions: "inbox" (list your lane's
//     pending messages), "claim" (claim a turn in your lane), "heartbeat"
//     (renew a turn's lease), "turn_reply" (submit a reply for a turn).
//     For inbox actions the channel is fixed to #riley-test (pilot).
//     For "heartbeat" and "turn_reply", event_id carries the turn_id.
//     For "claim", event_id carries the EXPECTED session_id (Riley's
//     correction, 7 Dec 2026): the DO rejects the claim with
//     session_mismatch if the current session does not match, so a
//     delayed claim cannot grab work from a new session.
//     For "turn_reply", text is the reply text; the body also carries
//     covered_msg_ids (array) and generation (int), which are part of the
//     signature (see above) AND validated by the DO against the turn.
//   - event_id: for the round trip, the event id from the wake marker. Empty
//     string "" returns the fixed fake context (backwards compat for the
//     earlier test). For "reply" an event_id is required. For "session"
//     event_id and text are empty. For "timeline" event_id carries the
//     session ID.
// KV keys (one namespace, prefixed):
//   - nonce:<nonce>            one-time nonce (120s TTL)
//   - event:<event_id>         ping event pushed by Rico's listener (1h TTL) — shared-v1
//   - reply:<event_id>         Riley's signed pong (1h TTL) — shared-v1
//   - session:current          the current session state (1h TTL), pushed
//     by Rico's listener on open/close so Riley can read whether the
//     session is open or closed (stop takes effect even if a reply is in
//     flight). Fields: session_id, protocol ("shared-v1"), channel_id,
//     owner_id, open, opened_at, last_activity, closed_at (null while
//     open).
//   - timeline:<session_id>:<message_id>
//                              one room-timeline row (1h TTL). Fields:
//                              session_id, channel_id, message_id,
//                              author_id, message_timestamp, content.
//                              Read-only for the bots (they read it for
//                              context); the listeners record rows. Timeline
//                              entries are NEVER in the reply queue.
// Session inbox (v7, 7 Dec 2026) — replaces the per-event queue + 300s
// timeout. One Durable Object per channel (id = channel_id) holds the
// inbox. Each bot has its own LANE (riley / rico) with its own
// generation counter, its own messages, and its own current turn.
// PER-LANE generation (Riley's correction): a message to Rico increments
// ONLY Rico's lane generation, never Riley's. A new message in a lane
// queues behind the current batch in that lane; it does NOT abort the
// in-flight draft. Only "stop", session expiry, or loss of that bot's
// claim blocks a draft from posting. A bot claims a TURN (not a
// message) with a 60s lease, heartbeat every 20s. After a 1.5s quiet
// window it drains ALL pending messages in its lane into one turn, one
// reply. The store marks answered ONLY the message IDs the agent
// explicitly lists as covered, for that turn + generation. A saved reply
// is NOT proof Discord got it: messages are marked answered only after
// the listener confirms delivery with a Discord message ID. If a send's
// outcome is uncertain, the listener checks before re-sending (never a
// blind resend). "stop" cancels unsent replies. Stuck watchdog: no
// heartbeat for 5 min requeues the turn intact; after 3 attempts the
// messages go to a visible dead-letter list (never a silent drop).
// Session design — shared-v1 (Riley's spec, 7 Dec 2026): both bots share
// ONE session for a room. Explicit tags choose who answers; an untagged
// follow-up goes to the last bot addressed (the event's recipient field:
// "riley" or "rico"); "stop" closes the session for both. The room
// timeline is the shared conversation both bots read as context, without
// treating every message as something to answer. The reply queue
// (pending) carries only routed events, each with a recipient. A wake is
// dispatched only after the opening event is stored. This key + Worker
// are for the pilot only, not Discord data.

const RILEY_PUBLIC_JWK = {
  kty: "OKP",
  crv: "Ed25519",
  kid: "riley-2026-01",
  x: "L9dCjCULUAfwGkrk0hQxcqH-LkLnCod2P4x-MpsIXvk",
};
const EXPECTED_KID = "riley-2026-01";
const MAX_SKEW_SEC = 60;
const NONCE_TTL_SEC = 120;
const EVENT_TTL_SEC = 3600;
const REPLY_TTL_SEC = 3600;
const SESSION_TTL_SEC = 3600;
const TIMELINE_TTL_SEC = 3600;
const SHARED_PROTOCOL = "shared-v1";
// Session inbox constants.
const TEST_CHANNEL_ID = "1579231795344314450";
const RILEY_BOT_ID = "1579119140659142857";
const RICO_BOT_ID = "1579114335802892288";
const SHADOW_USER_ID = "865478672084500510";
// Shadow (the owner): verified from Core history — author_id
// "865478672084500510" for author "shadowatrx" on seq 14/15 of
// sess-37f91496422b (9 Dec 2026). Only his exact stop closes a session.
const LEASE_SECONDS = 60;
const STUCK_AFTER_SECONDS = 300; // 5 min without heartbeat/progress
const MAX_ATTEMPTS = 3;
const BATCH_CAP = 20;

// ---- v8 Core constants (8 Dec 2026, session-inbox-v8-spec.md) ----
// All additive: the v7.5 /inbox/* paths and the v7.5 DO state are untouched.
// v8 state lives in a separate `v8` subtree of the same DO state object.
const V8_WAKE_STILL_WAKING_S = 30;   // at 30 s with no ACK: still_waking, NEVER failed
const V8_WAKE_FAIL_S = 120;          // failure starts at 120 s (Riley review, 8 Dec)
const V8_FIRST_WAKE_FAIL_S = 180;    // first Riley wake of a fresh TEST-room session only (12 Dec): cold attach eats the 120 s window; later wakes and general stay 120
const V8_INTENT_WINDOW_S = 5;        // first intent wins inside a 5 s window (spec §3)
const V8_CLOSE_ACK_TIMEOUT_S = 10;   // close ACK window is cleanup only (spec §5)
const V8_CLAIM_LEASE_S = 60;         // claim lease (same as v7.5)
const V8_CLAIM_PROGRESS_DEADLINE_S = 300; // progress/post deadline, INDEPENDENT of
// the lease heartbeat (spec §12/T15): the stuck watchdog fires on no
// progress, never on no heartbeat, so a listener renewing its own lease
// can never keep a dead claim alive.
const V8_PRESENCE_ACTIVE_S = 120;    // presence = last heartbeat/ACK within 120 s
const V8_HISTORY_DEFAULT_LIMIT = 50;
const V8_HISTORY_MAX_LIMIT = 200;

const FAKE_CONTEXT = {
  event_id: "test-001",
  kind: "synthetic-test",
  context: "FAKE — synthetic test context. No real Discord data. No real conversation.",
  message: "This is a fake message for the machine test only.",
  note: "If you can read this, the Ed25519 machine auth works. Reply via action reply.",
};

function b64urlDecode(s) {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  const bin = atob(s);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

let edKeyPromise = null;
function getEdKey() {
  if (!edKeyPromise) {
    edKeyPromise = crypto.subtle.importKey(
      "jwk",
      { kty: RILEY_PUBLIC_JWK.kty, crv: RILEY_PUBLIC_JWK.crv, x: RILEY_PUBLIC_JWK.x },
      { name: "Ed25519" },
      false,
      ["verify"]
    );
  }
  return edKeyPromise;
}

function ricoAuth(request, env) {
  const token = env.RICO_TOKEN;
  if (!token) return false;
  const auth = request.headers.get("Authorization") || "";
  if (!auth.toLowerCase().startsWith("bearer ")) return false;
  const given = auth.slice(7).trim();
  // Constant-time-ish compare for a short token (avoid trivial timing leak).
  if (given.length !== token.length) return false;
  let diff = 0;
  for (let i = 0; i < token.length; i++) diff |= given.charCodeAt(i) ^ token.charCodeAt(i);
  return diff === 0;
}

// v7.5: a message timestamp is NEVER blank. Use the caller-provided
// timestamp when it is a non-empty string (the delivered reply's
// Discord timestamp, when the caller knows it), else the received time
// as ISO 8601. Applies to handoff items, appended messages, and the
// shared-v1 /events + /timeline rows — every place a message item is
// created. (Bug 7 Dec 2026: createHandoff hardcoded "" — see header.)
function tsOrReceived(provided, receivedAtSec) {
  if (typeof provided === "string" && provided) return provided;
  return new Date(receivedAtSec * 1000).toISOString();
}

function newLane() {
  return { generation: 0, messages: [], turns: {}, current_turn_id: null, dead_letter: [] };
}

function newInboxState(channel_id) {
  return {
    channel_id: channel_id || "",
    session: { session_id: "", open: false, opened_at: 0, last_activity: 0, closed_at: null },
    lanes: { riley: newLane(), rico: newLane() },
    // v7.3 return-request hardening: handoff_refs that have already been
    // answered, keyed by the handoff item's Discord message ID. A second
    // turn_reply for the same handoff is rejected server-side
    // (handoff_already_answered). Kept for history — never cleared on
    // session close, so a delayed duplicate arriving after the session
    // closed is still recognised as answered. Value: {session_id,
    // turn_id, answered_at}.
    answered_handoffs: {},
    // v8 Core state (8 Dec 2026). Separate subtree; v7.5 lanes above are
    // never read or written by v8 ops, and v8 ops never read or write
    // them. See newV8State() below.
    v8: newV8State(),
  };
}

// v8 Core state — one subtree per channel DO. Sessions, sequence numbers,
// presence, wakes, intents/slots, post intents, claims, dead-letter.
// seq is per-channel, stamped by the Core on event append (spec §2.1).
function newV8State() {
  return {
    next_seq: 1,
    events: [],       // append-only log: {seq, event_id, channel_id, message_id,
                      // author, author_id, content, message_timestamp,
                      // mentions[], session_id, received_at, status}
    sessions: {},     // session_id -> {session_id, channel_id, open, opened_at,
                      // last_activity, closed_at, close_phase, close_requested_at,
                      // close_reason, close_acks:{}}
    wakes: {},        // wake_id -> {wake_id, session_id, agent, marker, reason,
                      // summon, summoning_agent, dispatched_at, ack_at, state}
    intents: {},      // message_id -> {message_id, session_id, seq, slot_holder,
                      // verdict, claimed_at, window_ends_at, verdicts:{agent},
                      // summon_wake_id, summon_target}
    posts: {},        // post_intent_id -> post intent (see v8PostSubmit)
    post_by_key: {},  // idempotency_key -> post_intent_id
    presence: {       // presence as a fact: last heartbeat/ACK per agent
      riley: { last_seen: 0, active: false },
      rico: { last_seen: 0, active: false },
    },
    claims: {},       // claim_id -> {claim_id, session_id, agent, covered_msg_ids,
                      // claimed_at, last_heartbeat_at, lease_until,
                      // progress_deadline_at, last_progress_at, status,
                      // rewake, needs_wake, reclaimed_from, attempts}
    dead_letter: [],  // visible dead-letter entries (never a silent drop)
    counters: { wake: 0, post: 0, claim: 0 },
  };
}

function v8Iso(sec) {
  return new Date(sec * 1000).toISOString();
}

// v8 IDs: prefix + 12 hex chars, generated by the Core at dispatch time
// (contract §4: wake_id is "wake-" + 12 hex; close_id follows the same
// shape). crypto.getRandomValues exists in Workers and in Node 24.
function v8HexId(prefix) {
  const b = new Uint8Array(6);
  crypto.getRandomValues(b);
  return prefix + [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

function v8PresenceActive(v8, agent, now) {
  const p = v8.presence[agent];
  if (!p || !p.active) return false;
  return (now - (p.last_seen || 0)) <= V8_PRESENCE_ACTIVE_S;
}

// ---- Durable Object: SessionInbox ----
// One instance per Discord channel (idFromName(channel_id)). Single-threaded,
// strongly consistent — the only place inbox/claim logic lives. KV cannot
// enforce atomic claims (eventual consistency, ~60s, ~1 write/s/key, no
// read-your-writes), so claims, turns, generations, and answered-marking
// all happen here, in one transaction per request.
export class SessionInbox {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  async loadState() {
    let s = await this.state.storage.get("inbox");
    if (!s) {
      s = newInboxState("");
      await this.state.storage.put("inbox", s);
    }
    // v7.3: states created by v7.2 have no answered_handoffs record yet.
    // Normalise in memory (it persists on the next save that sets changed).
    if (!s.answered_handoffs || typeof s.answered_handoffs !== "object") {
      s.answered_handoffs = {};
    }
    // v8: states created before v8 have no v8 subtree yet. Normalise in
    // memory; a v8 op that mutates persists it on save.
    if (!s.v8 || typeof s.v8 !== "object") s.v8 = newV8State();
    for (const k of ["next_seq", "events", "sessions", "wakes", "intents", "posts", "post_by_key", "presence", "claims", "dead_letter", "counters"]) {
      if (s.v8[k] === undefined || s.v8[k] === null) s.v8[k] = newV8State()[k];
    }
    if (typeof s.v8.next_seq !== "number" || s.v8.next_seq < 1) s.v8.next_seq = 1;
    if (!s.v8.presence.riley) s.v8.presence.riley = { last_seen: 0, active: false };
    if (!s.v8.presence.rico) s.v8.presence.rico = { last_seen: 0, active: false };
    return s;
  }

  async saveState(s) {
    await this.state.storage.put("inbox", s);
  }

  // Create a handoff item in the target lane (v7.2, opt-in bot-to-bot).
  // Dedup by Discord message ID: if the target lane already has ANY
  // message with this discord_msg_id (any status), do NOT create a
  // second one — a retry can never queue the same handoff twice.
  // Returns {created, duplicate, discord_msg_id}. The caller must have
  // checked the session is open. Does NOT touch last_activity or
  // opened_at: a handoff never opens or extends a session. Old handoff
  // items stay in history (never deleted); the claim/inbox session
  // filter makes an old-session handoff unclaimable in a new session.
  createHandoff(s, now, targetLaneName, f) {
    const lane = s.lanes[targetLaneName];
    if (!lane) return { created: false, duplicate: false, error: "bad lane" };
    const id = f.discord_msg_id;
    if (lane.messages.some((x) => x.discord_msg_id === id)) {
      return { created: false, duplicate: true, discord_msg_id: id };
    }
    lane.generation += 1;
    lane.messages.push({
      kind: "handoff",
      discord_msg_id: id,
      author_id: f.author_id || "",
      author: f.author || "",
      content: f.content || "",
      // v7.5: NEVER blank. The delivered reply's Discord timestamp when
      // the caller passes it (f.message_timestamp), else the received_at
      // time as ISO 8601. (Was "" — see header: the blank timestamp is
      // what blocked Riley's wrap-up in the live 7 Dec test.)
      message_timestamp: tsOrReceived(f.message_timestamp, now),
      session_id: s.session.session_id,
      handoff_from: f.handoff_from || "",
      // v7.4: the original handoff this return answers (the Discord
      // message ID of the handoff item in the caller's lane), or ""
      // for a first-leg handoff (created on confirm_delivery, which
      // does not answer a handoff). Lets the reader trace the chain.
      answers_handoff_ref: f.answers_handoff_ref || "",
      status: "pending",
      turn_id: null,
      attempts: 0,
      received_at: now,
    });
    return { created: true, duplicate: false, discord_msg_id: id };
  }

  // Lazy stuck watchdog: recover "active" turns with no heartbeat for
  // STUCK_AFTER_SECONDS. Messages requeue intact (attempts++); after
  // MAX_ATTEMPTS they go to the visible dead-letter list (never silently
  // dropped). "replied" turns are NOT recovered here — the bot is done;
  // the listener owns posting them.
  watchdogRecover(s, now) {
    const recovered = [];
    for (const laneName of ["riley", "rico"]) {
      const lane = s.lanes[laneName];
      const tid = lane.current_turn_id;
      if (!tid) continue;
      const t = lane.turns[tid];
      if (!t || t.status !== "active") continue;
      if ((now - (t.last_heartbeat_at || 0)) < STUCK_AFTER_SECONDS) continue;
      // The turn's attempts is the attempt number for this try (set at
      // claim time). A stuck turn counts as a failed attempt: each
      // message's attempts becomes this number. At MAX_ATTEMPTS the
      // message goes to the visible dead-letter list (never silently
      // dropped); otherwise it requeues intact for the next turn.
      const attempts = t.attempts || 1;
      for (const mid of t.covered_msg_ids || []) {
        const m = lane.messages.find((x) => x.discord_msg_id === mid);
        if (!m) continue;
        m.attempts = attempts;
        if (attempts >= MAX_ATTEMPTS) {
          m.status = "dead";
          m.turn_id = null;
          lane.dead_letter.push({ discord_msg_id: mid, reason: "stuck_no_heartbeat", attempts, at: now });
        } else {
          m.status = "pending";
          m.turn_id = null;
        }
      }
      t.status = "stuck";
      t.stuck_at = now;
      t.attempts = attempts;
      lane.current_turn_id = null;
      recovered.push({ lane: laneName, turn_id: tid, attempts });
    }
    return recovered;
  }

  // ---- v8 Core (8 Dec 2026, session-inbox-v8-spec.md) ----
  // Lazy sweep, run on every v8 op (and every DO op — it only touches
  // the v8 subtree). Three independent failure modes, all visible:
  //   (1) a wake with no ACK for >=120 s is marked wake_failed;
  //   (2) a claim past its PROGRESS deadline (not its lease heartbeat)
  //       is stuck: covered IDs go to the visible dead-letter list;
  //   (3) a session in two-phase close past the 10 s ACK timeout is
  //       finalised closed. Heartbeats NEVER extend a progress deadline.
  v8Sweep(s, now) {
    const v8 = s.v8;
    const out = { changed: false, wakes_failed: [], claims_stuck: [], sessions_closed: [] };
    for (const wake of Object.values(v8.wakes)) {
      if (wake.state !== "dispatched") continue;
      if ((now - (wake.dispatched_at || 0)) >= (wake.fails_at_s === V8_FIRST_WAKE_FAIL_S ? V8_FIRST_WAKE_FAIL_S : V8_WAKE_FAIL_S)) {
        wake.state = "failed";
        wake.failed_at = now;
        out.wakes_failed.push({ wake_id: wake.wake_id, session_id: wake.session_id, agent: wake.agent, summon: !!wake.summon });
        out.changed = true;
      }
    }
    for (const claim of Object.values(v8.claims)) {
      if (claim.status !== "active") continue;
      if (now <= (claim.progress_deadline_at || 0)) continue;
      // No progress by the deadline — stuck, whatever the heartbeat says.
      claim.status = "stuck_no_progress";
      claim.stuck_at = now;
      for (const mid of claim.covered_msg_ids || []) {
        v8.dead_letter.push({ kind: "claim", claim_id: claim.claim_id, session_id: claim.session_id, agent: claim.agent, discord_msg_id: mid, reason: "stuck_no_progress", at: now });
        const ev = v8.events.find((e) => e.message_id === mid && e.session_id === claim.session_id);
        if (ev && ev.status === "in_claim") ev.status = "pending";
      }
      out.claims_stuck.push({ claim_id: claim.claim_id, session_id: claim.session_id, agent: claim.agent, covered_msg_ids: claim.covered_msg_ids || [] });
      out.changed = true;
    }
    for (const sess of Object.values(v8.sessions)) {
      if (sess.close_phase !== "closing") continue;
      if (now < (sess.close_requested_at || 0) + V8_CLOSE_ACK_TIMEOUT_S) continue;
      this.v8FinalizeClose(sess, now);
      out.sessions_closed.push({ session_id: sess.session_id, reason: "close_ack_timeout" });
      out.changed = true;
    }
    return out;
  }

  v8FinalizeClose(sess, now) {
    sess.open = false;
    sess.closed_at = now;
    sess.close_phase = "closed";
  }

  // Phase 1 of the two-phase close (spec §5): enter "closing", cancel
  // queued sends IMMEDIATELY (cancel only, never flush), dead-letter
  // unposted claims (never dropped silently). Shared by the v8_close
  // op and stop-on-append in v8_event — the cancel/dead-letter logic
  // lives here exactly once. Callers must have checked
  // close_phase === "open". Returns { close_id, cancelled_posts,
  // dead_lettered_claims }.
  v8StartClose(v8, sess, now, reason) {
    sess.close_phase = "closing";
    sess.close_requested_at = now;
    sess.close_reason = reason;
    sess.close_acks = {};
    // Contract §8: the close ID is learned from session state and
    // carried in the close_ack. close- + 12 hex, like wake_id.
    sess.close_id = v8HexId("close-");
    const cancelled_posts = [];
    for (const p of Object.values(v8.posts)) {
      if (p.session_id !== sess.session_id || p.state !== "queued") continue;
      p.state = "cancelled";
      p.reason = "session stopped; queued send cancelled immediately";
      cancelled_posts.push(p.post_intent_id);
    }
    const dead_lettered_claims = [];
    for (const claim of Object.values(v8.claims)) {
      if (claim.session_id !== sess.session_id || claim.status !== "active") continue;
      claim.status = "dead_lettered";
      claim.dead_lettered_at = now;
      for (const mid of claim.covered_msg_ids || []) {
        v8.dead_letter.push({ kind: "claim", claim_id: claim.claim_id, session_id: sess.session_id, agent: claim.agent, discord_msg_id: mid, reason: "session_closed_unposted", at: now });
        const ev = v8.events.find((e) => e.message_id === mid && e.session_id === sess.session_id);
        if (ev && ev.status === "in_claim") ev.status = "pending";
      }
      dead_lettered_claims.push(claim.claim_id);
    }
    return { close_id: sess.close_id, cancelled_posts, dead_lettered_claims };
  }

  // Derive the visible wake state. 30 s with no ACK is still_waking,
  // never failed; failure starts at 120 s (spec §2.2, Riley review 8 Dec).
  v8WakeDeadline(wake) {
    return wake && wake.fails_at_s === V8_FIRST_WAKE_FAIL_S ? V8_FIRST_WAKE_FAIL_S : V8_WAKE_FAIL_S;
  }

  v8WakeState(wake, now) {
    if (!wake) return null;
    if (wake.state === "acked") return { state: "acked", elapsed_s: (wake.ack_at || 0) - (wake.dispatched_at || 0) };
    const elapsed = now - (wake.dispatched_at || 0);
    if (wake.state === "failed" || elapsed >= this.v8WakeDeadline(wake)) return { state: "wake_failed", elapsed_s: elapsed };
    if (elapsed >= V8_WAKE_STILL_WAKING_S) return { state: "still_waking", elapsed_s: elapsed };
    return { state: "dispatched", elapsed_s: elapsed };
  }

  v8DispatchWake(v8, now, session_id, agent, opts) {
    const o = opts || {};
    // The triggering event, when known: the Core looks it up in its own
    // event log, so the wake record carries the exact message / event /
    // seq the marker called (contract §4). Callers may pass the IDs
    // directly; otherwise they are resolved from triggering_message_id.
    let triggering_event_id = o.triggering_event_id || "";
    let seq = Number.isFinite(o.seq) ? o.seq : null;
    const triggering_message_id = o.triggering_message_id || "";
    if (triggering_message_id) {
      const tev = v8.events.find((e) => e.message_id === triggering_message_id);
      if (tev) {
        if (!triggering_event_id) triggering_event_id = tev.event_id;
        if (seq === null) seq = tev.seq;
      }
    }
    const sessForWake = v8.sessions[session_id];
    const wakeChannel = o.channel_id || (sessForWake && sessForWake.channel_id) || "";
    const isFirstWake = !Object.values(v8.wakes).some((w) => w.session_id === session_id && w.agent === agent);
    const fails_at_s = (agent === "riley" && wakeChannel === TEST_CHANNEL_ID && isFirstWake && !o.summon)
      ? V8_FIRST_WAKE_FAIL_S : V8_WAKE_FAIL_S;
    const wake = {
      wake_id: v8HexId("wake-"), session_id, agent, fails_at_s,
      marker: o.marker || "",
      reason: o.reason || "",
      summon: !!o.summon,
      summoning_agent: o.summoning_agent || "",
      triggering_message_id, triggering_event_id, seq,
      dispatched_at: now, ack_at: null, failed_at: null, state: "dispatched",
      dispatch_noted_at: null, dispatch_count: 0, dispatch_noted_by: "",
    };
    v8.wakes[wake.wake_id] = wake;
    return wake;
  }

  // Public shape for a post intent (contract §3 — exact fields).
  v8PostPublic(p) {
    const out = {
      post_intent_id: p.post_intent_id,
      idempotency_key: p.idempotency_key,
      session_id: p.session_id,
      agent: p.agent,
      kind: p.kind,
      content: p.content,
      turn_id: p.turn_id || "",
      channel_id: p.channel_id || "",
      reply_to: p.reply_to === undefined ? null : p.reply_to,
      post_state: p.state,
      discord_msg_id: p.discord_msg_id || null,
      submitted_at: v8Iso(p.submitted_at),
    };
    if (p.state === "posted" && p.posted_at) out.posted_at = v8Iso(p.posted_at);
    if ((p.state === "failed" || p.state === "cancelled") && p.reason) out.reason = p.reason;
    if (p.state === "failed") out.retryable = true;
    return out;
  }

  // Contract §6a: the Core creates the post intent from a signed
  // turn_reply, and the turn_reply response carries its post_intent_id +
  // post_state "queued". The key follows the same formula as a direct
  // post (session + message + agent); the message is the LAST covered
  // ID — the message the reply answers. A retry of the same turn reuses
  // the existing intent (same key -> same outcome, never a second post).
  // The turn owns the reply; the Poster owns the Discord send.
  v8CreatePostFromTurn(s, now, laneName, turn, replyText) {
    const v8 = s.v8;
    const session_id = turn.session_id || s.session.session_id || "";
    const covered = turn.covered_msg_ids || [];
    const message_id = covered.length ? covered[covered.length - 1] : turn.turn_id;
    const key = session_id + ":" + message_id + ":" + laneName;
    const existingId = v8.post_by_key[key];
    if (existingId && v8.posts[existingId]) return v8.posts[existingId];
    const n = (v8.counters.post || 0) + 1;
    v8.counters.post = n;
    const post_intent_id = "post-" + now.toString(36) + "-" + String(n).padStart(4, "0");
    const p = {
      post_intent_id, idempotency_key: key, session_id,
      turn_id: turn.turn_id, agent: laneName,
      channel_id: s.channel_id || "",
      content: replyText || "", reply_to: null, kind: "reply",
      covered_msg_ids: [...covered],
      state: "queued", discord_msg_id: null, submitted_at: now, posted_at: null, taken_at: null, reason: "", retryable: false,
    };
    v8.posts[post_intent_id] = p;
    v8.post_by_key[key] = post_intent_id;
    return p;
  }

  // ---- /machine v8 reply path (contract §6c, 9 Dec 2026 session-mismatch fix) ----
  // Riley's signed /machine actions (inbox / claim / heartbeat /
  // turn_reply) used to resolve only against the v7.5 inbox, whose
  // session for #riley-test is frozen on sess-a64e77f57588 (closed)
  // since the v7.5 test listener stopped — while v8 Ingress appends to
  // v8 Core only. The reply path therefore read a stale session and
  // rejected a live v8 wake. These helpers resolve the SAME Core
  // session end to end for a v8 wake: the /machine claim creates a v8
  // claim (turn-shaped response, turn_id = claim_id, generation = the
  // claim counter), heartbeat renews its lease, turn_reply validates
  // against it and produces the post intent exactly as turn_reply does
  // today, and inbox returns the v8 view when the v7.5 session is not
  // open. The v7.5 paths are untouched: a v7.5 session always wins
  // when it is open, and #general-chat has no v8 sessions at all.

  // Latest open v8 session for a channel (one open session per channel
  // is the invariant; latest opened_at wins if it ever breaks).
  v8OpenSessionForChannel(v8, channel_id) {
    const open = Object.values(v8.sessions).filter((x) => x.open && x.close_phase === "open" && (!x.channel_id || x.channel_id === channel_id));
    if (!open.length) return null;
    open.sort((a, b) => (b.opened_at || 0) - (a.opened_at || 0));
    return open[0];
  }

  // Pending work for an agent in a v8 session: open human-authored
  // events in the session that mention them (same predicate the Poster
  // poll uses for lane state, spec §2.3). Bot-authored events never
  // count — a bot replying to the other bot mentions them, and counting
  // that as work would ping-pong typing forever.
  v8PendingForAgent(v8, session_id, botId) {
    const sess = v8.sessions[session_id];
    return v8.events
      .filter((e) => e.session_id === session_id && e.status === "pending" && e.author_id !== botId && (
        (e.mentions || []).includes(botId) ||
        // Warm-session flow: an untagged human message in an auto-opened
        // session is claimable by either participant; first claim wins
        // (status flips to in_claim), the other can still direct-post.
        (sess && sess.auto_opened && e.author_id !== RILEY_BOT_ID && e.author_id !== RICO_BOT_ID &&
          !(e.mentions || []).includes(RILEY_BOT_ID) && !(e.mentions || []).includes(RICO_BOT_ID))
      ))
      .sort((a, b) => (a.seq || 0) - (b.seq || 0));
  }

  // Shared v8 claim creation (used by the v8_claim op and by the
  // /machine claim path). The claim record carries a `generation`
  // (the claim counter) so a /machine turn_reply can bind to it
  // exactly as it binds to a v7.5 turn generation. Returns
  // { ok: true, claim } or { ok: false, error, reason, claim_id?,
  // lease_until?, generation?, backfilled? }. A claim created before
  // this fix has no generation; already_claimed backfills one so the
  // caller can still sign a turn_reply for it (backfilled: true tells
  // the caller state changed and must be persisted).
  v8DoClaim(v8, now, session_id, agent, covered) {
    const sess = v8.sessions[session_id];
    if (!sess) return { ok: false, error: "session_mismatch", reason: "unknown session " + session_id };
    if (!sess.open || sess.close_phase !== "open") return { ok: false, error: "session_closed", reason: "session " + session_id + " is closed" };
    const active = Object.values(v8.claims).find((c) => c.session_id === session_id && c.agent === agent && c.status === "active");
    if (active) {
      let backfilled = false;
      if (typeof active.generation !== "number") {
        const n = (v8.counters.claim || 0) + 1;
        v8.counters.claim = n;
        active.generation = n;
        backfilled = true;
      }
      return { ok: false, error: "already_claimed", claim_id: active.claim_id, lease_until: active.lease_until, generation: active.generation, backfilled };
    }
    const n = (v8.counters.claim || 0) + 1;
    v8.counters.claim = n;
    const claim_id = "claim-" + now.toString(36) + "-" + String(n).padStart(4, "0");
    const claim = {
      claim_id, session_id, agent, covered_msg_ids: covered, generation: n,
      claimed_at: now, last_heartbeat_at: now, lease_until: now + V8_CLAIM_LEASE_S,
      progress_deadline_at: now + V8_CLAIM_PROGRESS_DEADLINE_S, last_progress_at: now,
      status: "active", rewake: false, needs_wake: false, reclaimed_from: null, attempts: 1,
    };
    v8.claims[claim_id] = claim;
    for (const mid of covered) {
      const ev = v8.events.find((e) => e.message_id === mid && e.session_id === session_id);
      if (ev) ev.status = "in_claim";
    }
    v8.presence[agent] = { last_seen: now, active: true };
    return { ok: true, claim };
  }

  // /machine inbox view for a v8 session: the same shape as the v7.5
  // inbox_state response, resolved from v8 Core history. `generation`
  // is the number of events stamped in the session (the v8 version
  // counter); pending entries carry the v7.5 message fields plus seq.
  // Read-only. The `source: "v8"` marker tells the caller (and the
  // tests) this is the v8 view; the v7.5 view carries no marker.
  v8MachineInboxView(s, now, sess, laneName) {
    const v8 = s.v8;
    const botId = laneName === "riley" ? RILEY_BOT_ID : RICO_BOT_ID;
    const pending = this.v8PendingForAgent(v8, sess.session_id, botId);
    const active = Object.values(v8.claims).find((c) => c.session_id === sess.session_id && c.agent === laneName && c.status === "active") || null;
    const events = v8.events.filter((e) => e.session_id === sess.session_id);
    return {
      ok: true, channel_id: s.channel_id, source: "v8",
      session: { session_id: sess.session_id, open: sess.open, opened_at: sess.opened_at, last_activity: sess.last_activity, closed_at: sess.closed_at || null },
      lane: laneName, generation: events.length,
      pending: pending.map((m) => ({
        discord_msg_id: m.message_id, author_id: m.author_id, author: m.author,
        content: m.content, message_timestamp: m.message_timestamp,
        session_id: m.session_id, status: "pending", turn_id: null, attempts: 0,
        received_at: m.received_at, seq: m.seq,
      })),
      current_turn: active ? { turn_id: active.claim_id, claim_id: active.claim_id, generation: active.generation, status: active.status, covered_msg_ids: active.covered_msg_ids || [], lease_until: active.lease_until } : null,
      dead_letter: (v8.dead_letter || []).filter((d) => d.session_id === sess.session_id),
    };
  }

  // /machine claim resolved from v8 Core. Returns { result, changed }
  // with the v7.5 claim response shape, so Riley's client needs no
  // changes: turn_id is the v8 claim_id, generation is the claim
  // counter, messages carry the v7.5 fields.
  v8MachineClaim(s, now, body, sess) {
    const v8 = s.v8;
    const laneName = body.lane;
    const agent = (laneName === "riley" || laneName === "rico") ? laneName : null;
    if (!agent) return { result: { ok: false, error: "bad request", reason: "bad lane" }, changed: false };
    const botId = agent === "riley" ? RILEY_BOT_ID : RICO_BOT_ID;
    const pending = this.v8PendingForAgent(v8, sess.session_id, botId).slice(0, BATCH_CAP);
    if (!pending.length) return { result: { ok: false, error: "inbox_empty" }, changed: false };
    const covered = pending.map((m) => m.message_id);
    const done = this.v8DoClaim(v8, now, sess.session_id, agent, covered);
    if (!done.ok) {
      if (done.error === "already_claimed") {
        return { result: { ok: false, error: "already_claimed", turn_id: done.claim_id, claim_id: done.claim_id, generation: done.generation, lease_until: done.lease_until }, changed: !!done.backfilled };
      }
      return { result: { ok: false, error: done.error, reason: done.reason }, changed: false };
    }
    const claim = done.claim;
    return {
      result: {
        ok: true, turn_id: claim.claim_id, claim_id: claim.claim_id, generation: claim.generation,
        covered_msg_ids: covered,
        messages: pending.map((m) => ({
          discord_msg_id: m.message_id, author_id: m.author_id, author: m.author,
          content: m.content, message_timestamp: m.message_timestamp,
          kind: "message", handoff_from: "", answers_handoff_ref: "", session_id: m.session_id,
        })),
        lease_until: claim.lease_until,
      },
      changed: true,
    };
  }

  // /machine turn_reply resolved from a v8 claim. Mirrors the v7.5
  // submit_reply validation order (active -> generation -> reply_text
  // -> handoff_to -> session binding -> handoff already answered ->
  // covered IDs) and produces the post intent exactly as turn_reply
  // does today (post_intent_id, post_state "queued"). v8 events are
  // never handoff items, so no wrap-up can occur here; a non-empty
  // handoff_ref is still recorded in the shared answered_handoffs
  // record, exactly as the v7.5 path records it. NOTE: handoff_to is
  // stored on the claim (mirroring v7.5) but the v8 delivery path
  // (Poster + v8_post_confirm) has no handoff creation — a v8
  // turn_reply with handoff_to set records the opt-in but never queues
  // the handoff. Ordinary v8 replies use handoff_to "".
  v8MachineTurnReply(s, now, body, claim) {
    const v8 = s.v8;
    const sessionId = (typeof body.session_id === "string") ? body.session_id : "";
    const handoffRef = (typeof body.handoff_ref === "string") ? body.handoff_ref : "";
    const sess = v8.sessions[claim.session_id];
    if (claim.status !== "active") {
      return { result: { ok: false, error: "turn_not_active", status: claim.status }, changed: false };
    }
    if (body.generation !== undefined && body.generation !== claim.generation) {
      return { result: { ok: false, error: "stale_generation", turn_generation: claim.generation, given_generation: body.generation }, changed: false };
    }
    if (typeof body.reply_text !== "string" || !body.reply_text) {
      return { result: { ok: false, error: "bad request", reason: "bad reply_text" }, changed: false };
    }
    if (body.handoff_to !== undefined && body.handoff_to !== "" && body.handoff_to !== "rico" && body.handoff_to !== "riley") {
      return { result: { ok: false, error: "bad request", reason: "bad handoff_to" }, changed: false };
    }
    if (sessionId !== "" && sessionId !== claim.session_id) {
      return { result: { ok: false, error: "session_mismatch", expected: sessionId, current: claim.session_id }, changed: false };
    }
    if (sessionId !== "" && (!sess || !sess.open || sess.close_phase !== "open")) {
      return { result: { ok: false, error: "session_closed" }, changed: false };
    }
    if (handoffRef !== "" && s.answered_handoffs && s.answered_handoffs[handoffRef]) {
      return { result: { ok: false, error: "handoff_already_answered", handoff_ref: handoffRef }, changed: false };
    }
    const original = claim.covered_msg_ids || [];
    const given = Array.isArray(body.covered_msg_ids) ? body.covered_msg_ids : [];
    const valid = given.filter((id) => original.includes(id));
    if (valid.length === 0) {
      return { result: { ok: false, error: "no_covered_ids" }, changed: false };
    }
    for (const id of original) {
      if (!valid.includes(id)) {
        const m = v8.events.find((e) => e.message_id === id && e.session_id === claim.session_id);
        if (m && m.status === "in_claim") m.status = "pending";
      }
    }
    claim.covered_msg_ids = valid;
    claim.reply_text = body.reply_text;
    claim.handoff_to = (body.handoff_to === "rico" || body.handoff_to === "riley") ? body.handoff_to : "";
    claim.handoff_ref = handoffRef;
    if (handoffRef !== "") {
      if (!s.answered_handoffs || typeof s.answered_handoffs !== "object") s.answered_handoffs = {};
      s.answered_handoffs[handoffRef] = { session_id: claim.session_id, turn_id: claim.claim_id, answered_at: now };
    }
    claim.status = "replied";
    claim.replied_at = now;
    const post = this.v8CreatePostFromTurn(s, now, "riley", { turn_id: claim.claim_id, session_id: claim.session_id, covered_msg_ids: valid }, body.reply_text);
    return { result: { ok: true, turn_id: claim.claim_id, covered_msg_ids: valid, handoff_to: claim.handoff_to, session_id: claim.session_id, handoff_ref: claim.handoff_ref, post_intent_id: post.post_intent_id, post_state: "queued" }, changed: true };
  }

  // v8 op dispatcher. Returns {result, changed}. Never touches the v7.5
  // lanes, session, or answered_handoffs — the v8 subtree is separate.
  handleV8(s, now, body) {
    const v8 = s.v8;
    const op = body.op;
    const agentOf = (name) => (name === "riley" || name === "rico") ? name : null;

    if (op === "v8_event") {
      // Ingress append: the Core stamps seq; dedup by Discord message ID
      // (backfill-safe: a re-delivered message is a no-op).
      const ev = body.event || {};
      if (typeof ev.message_id !== "string" || !ev.message_id) {
        return { result: { ok: false, error: "bad request", reason: "bad message_id" }, changed: false };
      }
      const existing = v8.events.find((e) => e.message_id === ev.message_id);
      if (existing) {
        return { result: { ok: true, appended: false, duplicate: true, seq: existing.seq, event_id: existing.event_id, session_id: existing.session_id }, changed: false };
      }
      // Session stamping + auto-open (spec §2.2 / §4 Situation 0): the
      // Core owns sessions and wake triggers. An event lands in the
      // channel's open session when one exists; a FRESH human tag
      // (<=10 min old, so backfill can't resurrect a stale session)
      // opens a session and dispatches a wake for each tagged agent.
      // Bot-authored messages never open a session or wake anyone.
      const ev_channel = typeof body.channel_id === "string" ? body.channel_id : (s.channel_id || "");
      const ev_mentions = Array.isArray(ev.mentions) ? ev.mentions.filter((x) => typeof x === "string") : [];
      const ev_author_id = typeof ev.author_id === "string" ? ev.author_id : "";
      // message_timestamp is an ISO string (v7.5 invariant); parse it
      // to seconds for the freshness window. Unparseable -> treat as
      // just received (never let a bad timestamp block a live tag).
      const ev_ts = tsOrReceived(ev.message_timestamp, now);
      const ev_ts_sec = (() => { const p = Math.floor(Date.parse(ev_ts) / 1000); return Number.isFinite(p) ? p : now; })();
      let openSess = null;
      for (const cand of Object.values(v8.sessions)) {
        if (cand.open && cand.channel_id === ev_channel) { openSess = cand; break; }
      }
      if (!openSess && typeof ev.session_id === "string" && ev.session_id) {
        const named = v8.sessions[ev.session_id];
        if (named && named.open) openSess = named;
      }
      let session_id = openSess ? openSess.session_id : "";
      let session_open = !!openSess;
      const is_bot_author = ev_author_id === RILEY_BOT_ID || ev_author_id === RICO_BOT_ID;
      const tagged_agents = [];
      if (ev_mentions.includes(RILEY_BOT_ID)) tagged_agents.push("riley");
      if (ev_mentions.includes(RICO_BOT_ID)) tagged_agents.push("rico");
      // A fresh human tag with no open session opens one. The session
      // id is stamped before the push so the event lands in it.
      const author_agent = ev_author_id === RILEY_BOT_ID ? "riley" : (ev_author_id === RICO_BOT_ID ? "rico" : null);
      const wake_targets = tagged_agents.filter((ag) => ag !== author_agent);
      if (!openSess && wake_targets.length > 0 && (now - ev_ts_sec) <= 600) {
        session_id = v8HexId("sess-");
        v8.sessions[session_id] = {
          session_id, channel_id: ev_channel,
          open: true, opened_at: now, last_activity: now, closed_at: null, auto_opened: true,
          close_phase: "open", close_requested_at: null, close_reason: "", close_acks: {},
        };
        session_open = true;
      }
      const seq = v8.next_seq++;
      const event_id = "evt-" + seq;
      v8.events.push({
        seq, event_id,
        channel_id: ev_channel,
        message_id: ev.message_id,
        author_id: ev_author_id,
        author: typeof ev.author === "string" ? ev.author : "",
        content: typeof ev.content === "string" ? ev.content : "",
        // v7.5 invariant, kept in v8: message_timestamp is never blank.
        message_timestamp: ev_ts,
        mentions: ev_mentions,
        session_id,
        status: "pending",
        received_at: now,
      });
      const sess = v8.sessions[session_id];
      if (sess && sess.open) sess.last_activity = now;
      // Stop-on-append (spec §5, Riley's rule 9 Dec 2026): the Core
      // owns stop detection — no live component needs to call the
      // close route when a stop lands. An EXACT stop from Shadow in
      // the open session the event was stamped to enters closing
      // immediately (queued sends cancelled, unposted claims
      // dead-lettered) via the shared v8StartClose helper. "Exact
      // stop" = content trimmed of whitespace, case-insensitively
      // equal to "stop" ("Stop" counts; "please stop" and "stop!" do
      // not — Riley may narrow this to lowercase-only). Replays are
      // harmless: a re-delivered stop hits the message_id dedup above
      // and never reaches this point. A stop with no open session, or
      // for a session already closing/closed, is a no-op — it can
      // never close a different (newer) session. A stop that itself
      // opened a fresh session (tagged stop) closes that session and
      // skips the wake dispatch below.
      const ev_content = typeof ev.content === "string" ? ev.content : "";
      const is_exact_stop = ev_content.trim().toLowerCase() === "stop";
      let close_started = false;
      let close_id = null;
      if (session_open && !is_bot_author && ev_author_id === SHADOW_USER_ID && is_exact_stop) {
        if (sess && sess.open && sess.close_phase === "open") {
          const started = this.v8StartClose(v8, sess, now, "exact stop from Shadow");
          close_started = true;
          close_id = started.close_id;
        }
      }
      // Wake the tagged agents for a freshly opened session. The event
      // is already in the log, so v8DispatchWake resolves the
      // triggering event id / seq from it (contract §4).
      const wake_ids = [];
      if (session_open && !close_started && ev_channel === TEST_CHANNEL_ID) {
        // Three-way transport (Shadow, 12 Dec): new room activity wakes
        // the other participants. Tagged agents wake (author excluded);
        // an untagged human message wakes both; an untagged bot message
        // wakes the other agent. One pending wake per agent per session
        // (no duplicate wakes while one is un-ACKed). Test room only;
        // general keeps the fresh-human-tag-only behavior below.
        let targets = wake_targets;
        if (!targets.length && !is_bot_author) targets = ["riley", "rico"];
        if (!targets.length && author_agent) targets = [author_agent === "riley" ? "rico" : "riley"];
        for (const ag of targets) {
          const pendingWake = Object.values(v8.wakes).find((w) => w.session_id === session_id && w.agent === ag && w.state === "dispatched");
          if (pendingWake) {
            // Coalesced activity: point the pending wake at the newest
            // triggering message so resolve never reports a stale
            // trigger the warm consumer is no longer answering (warm
            // test 13 Dec: untagged seq42 wake, Rico seq43 reply).
            pendingWake.triggering_message_id = ev.message_id;
            pendingWake.triggering_event_id = ev.event_id;
            pendingWake.seq = ev.seq;
            continue;
          }
          const freshlyOpened = !openSess;
          if (!freshlyOpened && !(sess && sess.auto_opened)) continue;
          const wake = this.v8DispatchWake(v8, now, session_id, ag, {
            channel_id: ev_channel,
            marker: is_bot_author ? "bot-message" : "human-message",
            reason: "room activity",
            triggering_message_id: ev.message_id,
          });
          wake_ids.push(wake.wake_id);
        }
      } else if (!openSess && session_open && !is_bot_author && !close_started) {
        for (const ag of tagged_agents) {
          const wake = this.v8DispatchWake(v8, now, session_id, ag, {
            channel_id: ev_channel,
            marker: "human-tag", reason: "human tag opened session",
            triggering_message_id: ev.message_id,
          });
          wake_ids.push(wake.wake_id);
        }
      }
      return { result: { ok: true, appended: true, seq, event_id, session_id, session_open, wake_dispatched: wake_ids.length > 0, wake_ids, close_started, close_id }, changed: true };
    }

    if (op === "v8_history") {
      // Spec §2.4 / contract §7: delta fetch by watermark — everything
      // after after_seq. Response shape is contract §7 exactly:
      // messages[] (seq, message_id, author, author_id, content,
      // message_timestamp, mentions), next_seq, has_more.
      // next_seq is the watermark for the next fetch: last returned seq
      // + 1 (or after_seq + 1 when the page is empty). Resume rule: if
      // next_seq jumps past after_seq + len(messages) + 1, a gap opened.
      const session_id = typeof body.session_id === "string" ? body.session_id : "";
      const after = Number.isFinite(body.after_seq) ? body.after_seq : 0;
      let limit = Number.isFinite(body.limit) ? body.limit : V8_HISTORY_DEFAULT_LIMIT;
      if (limit < 1) limit = 1;
      if (limit > V8_HISTORY_MAX_LIMIT) limit = V8_HISTORY_MAX_LIMIT;
      const page = v8.events
        .filter((e) => e.session_id === session_id && e.seq > after)
        .sort((a, b) => a.seq - b.seq)
        .slice(0, limit);
      const messages = page.map((e) => ({
        seq: e.seq, message_id: e.message_id, author: e.author,
        author_id: e.author_id, content: e.content,
        message_timestamp: e.message_timestamp, mentions: e.mentions || [],
      }));
      if (body.agent === "riley") v8.presence.riley = { last_seen: now, active: true };
      const lastSeq = page.length ? page[page.length - 1].seq : null;
      const next_seq = lastSeq === null ? after + 1 : lastSeq + 1;
      const has_more = v8.events.some((e) => e.session_id === session_id && e.seq > (lastSeq === null ? after : lastSeq));
      const pend = Object.values(v8.wakes).filter((w) => w.state === "dispatched" && w.agent === "riley" && w.session_id === session_id)
        .sort((a, b) => (a.dispatched_at || 0) - (b.dispatched_at || 0))[0];
      const pending_wake = pend ? { wake_id: pend.wake_id, session_id: pend.session_id, triggering_message_id: pend.triggering_message_id || "", seq: pend.seq ?? null, fails_at_s: this.v8WakeDeadline(pend) } : null;
      return { result: { ok: true, session_id, messages, next_seq, has_more, pending_wake }, changed: body.agent === "riley" };
    }

    if (op === "v8_open_session") {
      const session_id = body.session_id;
      if (typeof session_id !== "string" || !session_id) {
        return { result: { ok: false, error: "bad request", reason: "bad session_id" }, changed: false };
      }
      const existing = v8.sessions[session_id];
      if (existing && existing.open) {
        return { result: { ok: true, session: existing, already_open: true }, changed: false };
      }
      const sess = {
        session_id, channel_id: typeof body.channel_id === "string" ? body.channel_id : (s.channel_id || ""),
        open: true, opened_at: now, last_activity: now, closed_at: null,
        close_phase: "open", close_requested_at: null, close_reason: "", close_acks: {},
      };
      v8.sessions[session_id] = sess;
      return { result: { ok: true, session: sess }, changed: true };
    }

    if (op === "v8_wake_dispatch") {
      const session_id = typeof body.session_id === "string" ? body.session_id : "";
      const agent = agentOf(body.agent);
      const sess = v8.sessions[session_id];
      if (!agent) return { result: { ok: false, error: "bad request", reason: "bad agent" }, changed: false };
      if (!sess) return { result: { ok: false, error: "unknown_session", session_id }, changed: false };
      if (!sess.open) return { result: { ok: false, error: "session_closed", session_id }, changed: false };
      const wake = this.v8DispatchWake(v8, now, session_id, agent, {
        channel_id: typeof body.channel_id === "string" ? body.channel_id : (s.channel_id || ""),
        marker: body.marker, reason: body.reason,
        summon: body.summon === true, summoning_agent: body.summoning_agent,
        triggering_message_id: body.triggering_message_id,
        triggering_event_id: body.triggering_event_id, seq: body.seq,
      });
      return { result: { ok: true, wake_id: wake.wake_id, session_id, agent, wake_state: "dispatched", wake_dispatched_at: v8Iso(wake.dispatched_at), fails_at_s: wake.fails_at_s, summon: wake.summon, triggering_message_id: wake.triggering_message_id, triggering_event_id: wake.triggering_event_id, seq: wake.seq }, changed: true };
    }

    if (op === "v8_wake_ack") {
      const session_id = typeof body.session_id === "string" ? body.session_id : "";
      const agent = agentOf(body.agent);
      const wake_id = typeof body.wake_id === "string" ? body.wake_id : "";
      const wake = v8.wakes[wake_id];
      if (!agent) return { result: { ok: false, error: "bad request", reason: "bad agent" }, changed: false };
      if (!wake) return { result: { ok: false, error: "unknown_wake", wake_id }, changed: false };
      if (wake.session_id !== session_id || wake.agent !== agent) {
        return { result: { ok: false, error: "session_mismatch", reason: "wake " + wake_id + " does not belong to session " + session_id + " / agent " + agent }, changed: false };
      }
      const sess = v8.sessions[session_id];
      if (!sess || !sess.open) {
        // Contract shape: ACK too late (session already moved on).
        return { result: { ok: false, error: "session_mismatch", reason: "session " + session_id + " is closed; wake " + wake_id + " no longer valid" }, changed: false };
      }
      if (wake.state === "acked") {
        return { result: { ok: true, session_id, agent, wake_state: "acked", wake_dispatched_at: v8Iso(wake.dispatched_at), wake_ack_at: v8Iso(wake.ack_at), elapsed_s: wake.ack_at - wake.dispatched_at, fails_at_s: this.v8WakeDeadline(wake), already_acked: true }, changed: false };
      }
      if (wake.state === "failed" || (now - wake.dispatched_at) >= this.v8WakeDeadline(wake)) {
        wake.state = "failed";
        wake.failed_at = now;
        return { result: { ok: false, error: "wake_failed", fails_at_s: this.v8WakeDeadline(wake), reason: "no ACK within " + this.v8WakeDeadline(wake) + " s" }, changed: true };
      }
      wake.state = "acked";
      wake.ack_at = now;
      v8.presence[agent] = { last_seen: now, active: true };
      if (sess) sess.last_activity = now;
      return { result: { ok: true, session_id, agent, wake_state: "acked", wake_dispatched_at: v8Iso(wake.dispatched_at), wake_ack_at: v8Iso(wake.ack_at), elapsed_s: wake.ack_at - wake.dispatched_at, fails_at_s: this.v8WakeDeadline(wake) }, changed: true };
    }

    if (op === "v8_wake_state") {
      const session_id = typeof body.session_id === "string" ? body.session_id : "";
      const agent = agentOf(body.agent);
      if (!agent) return { result: { ok: false, error: "bad request", reason: "bad agent" }, changed: false };
      const wakes = Object.values(v8.wakes)
        .filter((w) => w.session_id === session_id && w.agent === agent)
        .sort((a, b) => (b.dispatched_at || 0) - (a.dispatched_at || 0));
      const wake = wakes[0];
      if (!wake) return { result: { ok: false, error: "no_wake", reason: "no wake dispatched for this session/agent" }, changed: false };
      const st = this.v8WakeState(wake, now);
      if (st.state === "wake_failed" && wake.state !== "failed") {
        wake.state = "failed";
        wake.failed_at = now;
      }
      const out = {
        ok: true, session_id, agent, wake_state: st.state,
        wake_id: wake.wake_id, wake_dispatched_at: v8Iso(wake.dispatched_at), elapsed_s: st.elapsed_s, fails_at_s: this.v8WakeDeadline(wake),
      };
      if (st.state === "acked") out.wake_ack_at = v8Iso(wake.ack_at);
      if (st.state === "wake_failed") out.reason = "no ACK within " + this.v8WakeDeadline(wake) + " s";
      // A summon wake reports its summon state too, so the summoning
      // agent reads summon_failed on the next state read (contract §2).
      if (wake.summon) out.summon_state = st.state === "wake_failed" ? "failed" : (st.state === "acked" ? "acked" : "waking");
      return { result: out, changed: wake.state === "failed" && st.state === "wake_failed" };
    }

    if (op === "v8_wake_resolve") {
      // Contract §4: the marker carries nothing, so Riley resolves it
      // through the Core. Invariants — one open session per channel, one
      // wake per session — make "latest un-ACKed wake for the channel"
      // always the wake the marker called. session_id is "" in the
      // request (she does not know it yet); that is what this returns.
      const channel_id = typeof body.channel_id === "string" ? body.channel_id : (s.channel_id || "");
      const agent = agentOf(body.agent);
      const openSessions = Object.values(v8.sessions).filter((x) => x.open && (!x.channel_id || x.channel_id === channel_id));
      // The DO is one instance per channel, so every open session here
      // belongs to this channel; the channel filter is a safety net for
      // sessions recorded without a channel.
      const sessionIds = new Set(openSessions.map((x) => x.session_id));
      const live = Object.values(v8.wakes)
        .filter((w) => w.state === "dispatched" && sessionIds.has(w.session_id) && (!agent || w.agent === agent))
        .sort((a, b) => (b.dispatched_at || 0) - (a.dispatched_at || 0));
      const wake = live[0];
      if (!wake) {
        return { result: { ok: true, wake_id: null, session_id: null, wake_state: "none", reason: "no un-ACKed wake for this channel" }, changed: false };
      }
      // A dispatched wake is <120 s old (the sweep fails it at 120 s),
      // so the resolve answer is still_waking by the §4 contract.
      return { result: {
        ok: true, wake_id: wake.wake_id, session_id: wake.session_id, channel_id,
        triggering_message_id: wake.triggering_message_id || "",
        triggering_event_id: wake.triggering_event_id || "",
        seq: (wake.seq === null || wake.seq === undefined) ? null : wake.seq,
        wake_dispatched_at: v8Iso(wake.dispatched_at), wake_state: "still_waking",
        fails_at_s: this.v8WakeDeadline(wake),
        elapsed_s: now - (wake.dispatched_at || 0),
      }, changed: false };
    }

    if (op === "v8_session_state") {
      // Contract §8: learn the close ID from session state.
      const session_id = typeof body.session_id === "string" ? body.session_id : "";
      const sess = v8.sessions[session_id];
      if (!sess) return { result: { ok: false, error: "unknown_session", session_id }, changed: false };
      let close = null;
      if (sess.close_phase === "closing") {
        close = {
          close_id: sess.close_id || null,
          reason: sess.close_reason || "",
          initiated_at: sess.close_requested_at ? v8Iso(sess.close_requested_at) : null,
          acked: Object.keys(sess.close_acks || {}),
          timeout_s: V8_CLOSE_ACK_TIMEOUT_S,
        };
      }
      return { result: { ok: true, session_id, open: sess.open, close }, changed: false };
    }

    if (op === "v8_session_close_ack") {
      // Contract §8 close-ACK (signed, close_ack canonical). Responses:
      // waiting (acked[], pending[]), closed (both ACKed, closed_at +
      // reason), already-closed (no-op, safe to retry). Unknown close_id
      // -> bad close_id. The 10 s timeout (lazy sweep) closes even if a
      // lane never ACKs.
      const session_id = typeof body.session_id === "string" ? body.session_id : "";
      const agent = agentOf(body.agent);
      const close_id = typeof body.close_id === "string" ? body.close_id : "";
      const sess = v8.sessions[session_id];
      if (!agent) return { result: { ok: false, error: "bad request", reason: "bad agent" }, changed: false };
      if (!sess) return { result: { ok: false, error: "unknown_session", session_id }, changed: false };
      if (!close_id || sess.close_id !== close_id) {
        return { result: { ok: false, error: "bad close_id", reason: "unknown close_id " + (close_id || "(empty)") + " for session " + session_id }, changed: false };
      }
      if (sess.close_phase === "closed") {
        return { result: { ok: true, session_id, close_id, close_state: "closed", reason: "session already closed" }, changed: false };
      }
      if (sess.close_phase !== "closing") {
        return { result: { ok: false, error: "bad close_id", reason: "session " + session_id + " has no close in progress for " + close_id }, changed: false };
      }
      if (!sess.close_acks) sess.close_acks = {};
      sess.close_acks[agent] = now;
      const acked = Object.keys(sess.close_acks);
      if (acked.includes("riley") && acked.includes("rico")) {
        this.v8FinalizeClose(sess, now);
        return { result: { ok: true, session_id, close_id, close_state: "closed", closed_at: v8Iso(sess.closed_at), reason: sess.close_reason || "" }, changed: true };
      }
      return { result: { ok: true, session_id, close_id, close_state: "waiting", acked, pending: ["riley", "rico"].filter((a) => !acked.includes(a)) }, changed: true };
    }

    if (op === "v8_wake_pending") {
      // Dispatcher surface (core-notes.md §9): dispatched-but-un-ACKed
      // wakes, one entry per wake_id, so a tiny dispatcher can invoke
      // riley_wake.py dispatch once per wake_id. Marker-only dispatch
      // stays outside the Worker. dispatch_noted_at / dispatch_count let
      // the dispatcher claim a wake (note first, then invoke) so a
      // re-poll never double-dispatches it.
      const agent = body.agent ? agentOf(body.agent) : null;
      const wakes = Object.values(v8.wakes)
        .filter((w) => w.state === "dispatched" && (!agent || w.agent === agent))
        .sort((a, b) => (a.dispatched_at || 0) - (b.dispatched_at || 0))
        .map((w) => ({
          wake_id: w.wake_id, session_id: w.session_id, agent: w.agent,
          channel_id: s.channel_id || "",
          triggering_message_id: w.triggering_message_id || "",
          triggering_event_id: w.triggering_event_id || "",
          seq: (w.seq === null || w.seq === undefined) ? null : w.seq,
          wake_dispatched_at: v8Iso(w.dispatched_at), elapsed_s: now - (w.dispatched_at || 0), fails_at_s: this.v8WakeDeadline(w),
          summon: !!w.summon, summoning_agent: w.summoning_agent || "",
          dispatch_noted_at: w.dispatch_noted_at ? v8Iso(w.dispatch_noted_at) : null,
          dispatch_count: w.dispatch_count || 0,
        }));
      const pres = agent ? v8.presence[agent] : null;
      return { result: { ok: true, wakes, presence_age_s: pres && pres.last_seen ? now - pres.last_seen : null }, changed: false };
    }

    if (op === "v8_wake_note_dispatch") {
      const wake_id = typeof body.wake_id === "string" ? body.wake_id : "";
      const wake = v8.wakes[wake_id];
      if (!wake) return { result: { ok: false, error: "unknown_wake", wake_id }, changed: false };
      if (!wake.dispatch_noted_at) wake.dispatch_noted_at = now;
      wake.dispatch_count = (wake.dispatch_count || 0) + 1;
      wake.dispatch_noted_by = typeof body.dispatcher === "string" ? body.dispatcher : "";
      return { result: { ok: true, wake_id, dispatch_noted_at: v8Iso(wake.dispatch_noted_at), dispatch_count: wake.dispatch_count }, changed: true };
    }

    if (op === "v8_intent") {
      const session_id = typeof body.session_id === "string" ? body.session_id : "";
      const agent = agentOf(body.agent);
      const message_id = typeof body.message_id === "string" ? body.message_id : "";
      const verdict = typeof body.verdict === "string" ? body.verdict : "";
      const sess = v8.sessions[session_id];
      if (!agent) return { result: { ok: false, error: "bad request", reason: "bad agent" }, changed: false };
      if (!message_id) return { result: { ok: false, error: "bad request", reason: "bad message_id" }, changed: false };
      if (!["reply", "opinion", "silent", "defer", "summon"].includes(verdict)) {
        return { result: { ok: false, error: "bad request", reason: "bad verdict" }, changed: false };
      }
      if (!sess) return { result: { ok: false, error: "session_mismatch", reason: "unknown session " + session_id }, changed: false };
      if (!sess.open) return { result: { ok: false, error: "session_closed", reason: "session " + session_id + " is closed" }, changed: false };
      let rec = v8.intents[message_id];
      if (!rec) {
        rec = { message_id, session_id, seq: Number.isFinite(body.seq) ? body.seq : null, slot_holder: null, verdict: null, claimed_at: null, window_ends_at: null, verdicts: {}, summon_wake_id: null, summon_target: null };
        v8.intents[message_id] = rec;
      }
      rec.verdicts[agent] = verdict;
      // A summon may not trigger a counter-summon for the same message —
      // checked BEFORE presence is recorded: a blocked counter-summon is
      // not proof the agent is live, and must not make the summoner
      // read the target as active on the next summon for this message.
      if (verdict === "summon" && rec.summon_target === agent) {
        return { result: { ok: false, error: "counter_summon_blocked", reason: "a summon may not trigger a counter-summon for the same message" }, changed: true };
      }
      // Any verdict is proof the agent is live: presence as a fact.
      v8.presence[agent] = { last_seen: now, active: true };
      sess.last_activity = now;

      if (verdict === "silent") {
        // Explicit ACK, not the absence of one.
        return { result: { ok: true, session_id, message_id, verdict: "silent", slot: "none", note: "silence is an explicit ACK, not the absence of one" }, changed: true };
      }
      if (verdict === "defer") {
        return { result: { ok: true, session_id, message_id, verdict: "defer", slot: "none" }, changed: true };
      }
      if (verdict === "summon") {
        const target = agentOf(body.summon_target) || (agent === "riley" ? "rico" : "riley");
        const reason = typeof body.summon_reason === "string" ? body.summon_reason : "";
        // Presence check: an already-active target is a no-op, no wake loop.
        if (v8PresenceActive(v8, target, now)) {
          return { result: { ok: true, session_id, message_id, verdict: "summon", slot: "none", summon: { target, summon_state: "noop_active", reason: "target already active; summon is a no-op" } }, changed: true };
        }
        // An earlier summon wake for this message: report its live state.
        const prev = rec.summon_wake_id ? v8.wakes[rec.summon_wake_id] : null;
        if (prev) {
          const pst = this.v8WakeState(prev, now);
          if (pst.state === "wake_failed") {
            return { result: { ok: true, session_id, message_id, verdict: "summon", slot: "none", summon: { target, summon_state: "failed", reason: "no ACK within 120 s", wake_id: prev.wake_id } }, changed: true };
          }
          if (pst.state === "acked") {
            return { result: { ok: true, session_id, message_id, verdict: "summon", slot: "none", summon: { target, summon_state: "acked", reason, wake_id: prev.wake_id } }, changed: true };
          }
          return { result: { ok: true, session_id, message_id, verdict: "summon", slot: "none", summon: { target, summon_state: "waking", reason, wake_id: prev.wake_id } }, changed: true };
        }
        const wake = this.v8DispatchWake(v8, now, session_id, target, { summon: true, summoning_agent: agent, reason });
        rec.summon_wake_id = wake.wake_id;
        rec.summon_target = target;
        return { result: { ok: true, session_id, message_id, verdict: "summon", slot: "none", summon: { target, summon_state: "waking", reason, wake_id: wake.wake_id } }, changed: true };
      }

      // reply | opinion: both claim the top-level reply slot (spec §3).
      // Tagged message: the tagged agent owns it outright. Mentions are
      // by Discord user ID, from the Core's own event log.
      const ev = v8.events.find((e) => e.message_id === message_id);
      let tagged_agent = null;
      if (ev) {
        if ((ev.mentions || []).includes(RILEY_BOT_ID)) tagged_agent = "riley";
        else if ((ev.mentions || []).includes(RICO_BOT_ID)) tagged_agent = "rico";
      }
      if (tagged_agent && tagged_agent !== agent) {
        return { result: { ok: true, session_id, message_id, verdict, slot: "denied", slot_holder: tagged_agent, hint: "tagged message belongs to the tagged agent" }, changed: true };
      }
      if (tagged_agent === agent) {
        rec.slot_holder = agent;
        rec.verdict = verdict;
        rec.claimed_at = now;
        rec.window_ends_at = now + V8_INTENT_WINDOW_S;
        return { result: { ok: true, session_id, message_id, verdict, slot: "granted", slot_holder: agent, intent_window_s: V8_INTENT_WINDOW_S }, changed: true };
      }
      // Untagged: first intent wins.
      if (rec.slot_holder && rec.slot_holder !== agent) {
        return { result: { ok: true, session_id, message_id, verdict, slot: "denied", slot_holder: rec.slot_holder, claimed_at: v8Iso(rec.claimed_at), hint: "thread a distinct follow-up, or stay explicitly silent" }, changed: true };
      }
      rec.slot_holder = agent;
      rec.verdict = verdict;
      rec.claimed_at = now;
      rec.window_ends_at = now + V8_INTENT_WINDOW_S;
      return { result: { ok: true, session_id, message_id, verdict, slot: "granted", slot_holder: agent, intent_window_s: V8_INTENT_WINDOW_S }, changed: true };
    }

    if (op === "v8_post_submit") {
      const session_id = typeof body.session_id === "string" ? body.session_id : "";
      const agent = agentOf(body.agent);
      const message_id = typeof body.message_id === "string" ? body.message_id : "";
      const sess = v8.sessions[session_id];
      if (!agent) return { result: { ok: false, error: "bad request", reason: "bad agent" }, changed: false };
      if (!message_id) return { result: { ok: false, error: "bad request", reason: "bad message_id" }, changed: false };
      if (!sess) return { result: { ok: false, error: "session_mismatch", reason: "unknown session " + session_id }, changed: false };
      if (!sess.open && sess.close_phase !== "closing") return { result: { ok: false, error: "session_closed", reason: "session " + session_id + " is closed" }, changed: false };
      // Contract §6b: a direct post has NO turn — turn_reply owns turned
      // replies. A direct post with turn_id set is rejected.
      if (typeof body.turn_id === "string" && body.turn_id !== "") {
        return { result: { ok: false, error: "bad request", reason: "turn_id must be empty for a direct post; turn_reply owns turned replies" }, changed: false };
      }
      const content = typeof body.content === "string" ? body.content : "";
      // Content capped at 2000 chars per Discord message, matching the
      // existing v7.5 text cap. Content is bound by the post_submit
      // signature, so what is signed is exactly what gets posted.
      if (content.length > 2000) {
        return { result: { ok: false, error: "bad request", reason: "content exceeds 2000 chars" }, changed: false };
      }
      // Idempotency: session_id + message_id + agent. A client-supplied
      // key (signed under the post_submit canonical) must match the
      // formula; an absent key is computed (pass 1 compat).
      const key = session_id + ":" + message_id + ":" + agent;
      if (typeof body.idempotency_key === "string" && body.idempotency_key !== "" && body.idempotency_key !== key) {
        return { result: { ok: false, error: "bad request", reason: "idempotency_key mismatch: expected " + key }, changed: false };
      }
      if (body.kind !== undefined && body.kind !== "reply" && body.kind !== "thread_followup" && body.kind !== "edit") {
        return { result: { ok: false, error: "bad request", reason: "bad kind" }, changed: false };
      }
      const existingId = v8.post_by_key[key];
      if (existingId && v8.posts[existingId]) {
        const p = v8.posts[existingId];
        return { result: { ok: true, post_intent_id: p.post_intent_id, idempotency_key: key, post_state: p.state, session_id, agent, kind: p.kind, reply_to: p.reply_to, submitted_at: v8Iso(p.submitted_at), duplicate: true, discord_msg_id: p.discord_msg_id || null }, changed: false };
      }
      const n = (v8.counters.post || 0) + 1;
      v8.counters.post = n;
      const post_intent_id = "post-" + now.toString(36) + "-" + String(n).padStart(4, "0");
      const p = {
        post_intent_id, idempotency_key: key, session_id,
        turn_id: typeof body.turn_id === "string" ? body.turn_id : "",
        agent, channel_id: typeof body.channel_id === "string" ? body.channel_id : (s.channel_id || ""),
        content,
        reply_to: body.reply_to === undefined ? null : body.reply_to,
        kind: (body.kind === "thread_followup" || body.kind === "edit") ? body.kind : "reply",
        covered_msg_ids: Array.isArray(body.covered_msg_ids) ? body.covered_msg_ids.filter((x) => typeof x === "string") : [],
        state: "queued", discord_msg_id: null, submitted_at: now, posted_at: null, taken_at: null, reason: "", retryable: false,
      };
      v8.posts[post_intent_id] = p;
      v8.post_by_key[key] = post_intent_id;
      return { result: { ok: true, post_intent_id, idempotency_key: key, post_state: "queued", session_id, agent, kind: p.kind, reply_to: p.reply_to, submitted_at: v8Iso(p.submitted_at), duplicate: false, discord_msg_id: null }, changed: true };
    }

    if (op === "v8_post_next") {
      // Poster poll: oldest queued intent, claimed into "posting" so a
      // second poll never hands the same intent out twice. An uncertain
      // outcome is reconciled by the Poster via confirm, never by
      // re-polling the queue (spec §2.3). The response also carries the
      // open session (open/closing) and the per-agent lane summary the
      // Poster needs for typing-on-lane-arrival (T10): pending = open
      // events in the session that mention the agent; claim_live =
      // the agent holds an active claim. The Poster's poll is the
      // lane-state source — there is no separate lanes endpoint.
      const openSess = Object.values(v8.sessions).find((x) => x.open) || null;
      const sessId = openSess ? openSess.session_id : "";
      const session = openSess
        ? { session_id: sessId, open: true, closing: openSess.close_phase === "closing" }
        : { session_id: "", open: false, closing: false };
      const lanes = {};
      for (const [agent, botId] of [["riley", RILEY_BOT_ID], ["rico", RICO_BOT_ID]]) {
        // Pending work for an agent = open human-authored events in the
        // session that mention them. Bot-authored events never count:
        // a bot replying to the other bot mentions them (Discord
        // includes the replied-to author in mentions), and counting
        // that as "work" would ping-pong typing forever.
        const pending = sessId ? v8.events.filter((e) => e.session_id === sessId && e.status === "pending" && (e.mentions || []).includes(botId) && e.author_id !== RILEY_BOT_ID && e.author_id !== RICO_BOT_ID).length : 0;
        const claim_live = sessId ? Object.values(v8.claims).some((c) => c.session_id === sessId && c.agent === agent && c.status === "active") : false;
        lanes[agent] = { pending, claim_live };
      }
      const queued = Object.values(v8.posts)
        .filter((p) => p.state === "queued")
        .sort((a, b) => (a.submitted_at || 0) - (b.submitted_at || 0) || String(a.post_intent_id).localeCompare(String(b.post_intent_id)));
      if (!queued.length) return { result: { ok: true, post: null, session, lanes }, changed: false };
      const p = queued[0];
      p.state = "posting";
      p.taken_at = now;
      return { result: { ok: true, post: this.v8PostPublic(p), session, lanes }, changed: true };
    }

    if (op === "v8_post_confirm") {
      const post_intent_id = typeof body.post_intent_id === "string" ? body.post_intent_id : "";
      const outcome = body.outcome;
      const p = v8.posts[post_intent_id];
      if (!p) return { result: { ok: false, error: "not_found", reason: "unknown post_intent_id" }, changed: false };
      if (outcome !== "posted" && outcome !== "failed" && outcome !== "posting" && outcome !== "cancelled") {
        return { result: { ok: false, error: "bad request", reason: "bad outcome" }, changed: false };
      }
      if (p.state === "cancelled") {
        return { result: { ok: false, error: "post_cancelled", reason: "post was cancelled by stop; it can never be posted now" }, changed: false };
      }
      if (outcome === "cancelled") {
        // Poster-side cancel: only a QUEUED intent can be cancelled by
        // the Poster (session mismatch, foreign channel, held at close).
        // A posting intent has an uncertain Discord outcome and must be
        // reconciled first (confirm posted/failed after checking
        // Discord); a posted intent never goes backwards.
        if (p.state === "posting") {
          return { result: { ok: false, error: "bad request", reason: "a posting post must be reconciled (confirm posted/failed) before it can be cancelled" }, changed: false };
        }
        if (p.state === "failed") {
          return { result: { ok: false, error: "bad request", reason: "a failed post must be retried (v8_post_retry) before it can be cancelled" }, changed: false };
        }
        p.state = "cancelled";
        p.reason = typeof body.reason === "string" ? body.reason : "cancelled by poster";
        return { result: { ok: true, post_intent_id, post_state: "cancelled", reason: p.reason }, changed: true };
      }
      if (outcome === "posting") {
        // Poster coordination (core-notes.md §8): the Poster marks an
        // intent "posting" when it starts the Discord send — so it does
        // NOT need to misuse post/submit as a "posting" claim. Safe from
        // queued or posting; a posted/failed intent cannot go backwards.
        if (p.state === "posted") {
          return { result: { ok: true, already_confirmed: true, post_intent_id, post_state: "posted", discord_msg_id: p.discord_msg_id }, changed: false };
        }
        if (p.state === "failed") {
          return { result: { ok: false, error: "bad request", reason: "a failed post must be retried (v8_post_retry) before it can post again" }, changed: false };
        }
        p.state = "posting";
        p.taken_at = now;
        return { result: { ok: true, post_intent_id, post_state: "posting" }, changed: true };
      }
      if (outcome === "posted") {
        const discord_msg_id = typeof body.discord_msg_id === "string" ? body.discord_msg_id : "";
        if (p.state === "posted") {
          // Idempotent: already posted — return the original Discord ID.
          return { result: { ok: true, already_confirmed: true, post_intent_id, post_state: "posted", discord_msg_id: p.discord_msg_id }, changed: false };
        }
        if (!discord_msg_id) return { result: { ok: false, error: "bad request", reason: "bad discord_msg_id" }, changed: false };
        p.state = "posted";
        p.discord_msg_id = discord_msg_id;
        p.posted_at = now;
        // Bind the post to the message IDs it covers (explicit only).
        for (const mid of p.covered_msg_ids || []) {
          const ev = v8.events.find((e) => e.message_id === mid && e.session_id === p.session_id);
          if (ev) { ev.status = "answered"; ev.answered_by = discord_msg_id; }
        }
        return { result: { ok: true, post_intent_id, post_state: "posted", discord_msg_id }, changed: true };
      }
      // outcome === "failed": retryable; the Poster reconciles against
      // Discord state before retrying (queue dedup alone is not the
      // guarantee, spec §2.3). A posted intent never goes backwards.
      if (p.state === "posted") {
        return { result: { ok: true, already_confirmed: true, post_intent_id, post_state: "posted", discord_msg_id: p.discord_msg_id }, changed: false };
      }
      p.state = "failed";
      p.reason = typeof body.reason === "string" ? body.reason : "post failed";
      p.retryable = true;
      return { result: { ok: true, post_intent_id, post_state: "failed", reason: p.reason, retryable: true }, changed: true };
    }

    if (op === "v8_post_retry") {
      const post_intent_id = typeof body.post_intent_id === "string" ? body.post_intent_id : "";
      const p = v8.posts[post_intent_id];
      if (!p) return { result: { ok: false, error: "not_found", reason: "unknown post_intent_id" }, changed: false };
      if (p.state !== "failed") return { result: { ok: false, error: "bad request", reason: "only a failed post can be retried, state is " + p.state }, changed: false };
      p.state = "queued";
      p.reason = "";
      p.retryable = false;
      return { result: { ok: true, post_intent_id, post_state: "queued" }, changed: true };
    }

    if (op === "v8_post_status") {
      const post_intent_id = typeof body.post_intent_id === "string" ? body.post_intent_id : "";
      const p = v8.posts[post_intent_id];
      if (!p) return { result: { ok: false, error: "not_found", reason: "unknown post_intent_id" }, changed: false };
      return { result: { ok: true, ...this.v8PostPublic(p) }, changed: false };
    }

    if (op === "v8_claim") {
      const session_id = typeof body.session_id === "string" ? body.session_id : "";
      const agent = agentOf(body.agent);
      const covered = Array.isArray(body.covered_msg_ids) ? body.covered_msg_ids.filter((x) => typeof x === "string") : [];
      if (!agent) return { result: { ok: false, error: "bad request", reason: "bad agent" }, changed: false };
      if (!covered.length) return { result: { ok: false, error: "bad request", reason: "bad covered_msg_ids" }, changed: false };
      const done = this.v8DoClaim(v8, now, session_id, agent, covered);
      if (!done.ok) {
        if (done.error === "already_claimed") return { result: { ok: false, error: "already_claimed", claim_id: done.claim_id, generation: done.generation }, changed: !!done.backfilled };
        return { result: { ok: false, error: done.error, reason: done.reason }, changed: false };
      }
      const claim = done.claim;
      return { result: { ok: true, claim_id: claim.claim_id, generation: claim.generation, session_id, agent, covered_msg_ids: covered, lease_until: claim.lease_until, progress_deadline_at: claim.progress_deadline_at, rewake: false }, changed: true };
    }

    if (op === "v8_reclaim") {
      // A re-claim is a FRESH claim: it re-wakes the worker (rewake /
      // needs_wake flags) and never inherits the old claim's life — fresh
      // lease AND fresh progress deadline (spec §12/T15).
      const session_id = typeof body.session_id === "string" ? body.session_id : "";
      const agent = agentOf(body.agent);
      const covered = Array.isArray(body.covered_msg_ids) ? body.covered_msg_ids.filter((x) => typeof x === "string") : [];
      const prev_id = typeof body.previous_claim_id === "string" ? body.previous_claim_id : "";
      const sess = v8.sessions[session_id];
      const prev = v8.claims[prev_id];
      if (!agent) return { result: { ok: false, error: "bad request", reason: "bad agent" }, changed: false };
      if (!covered.length) return { result: { ok: false, error: "bad request", reason: "bad covered_msg_ids" }, changed: false };
      if (!prev) return { result: { ok: false, error: "unknown_claim", claim_id: prev_id }, changed: false };
      if (prev.session_id !== session_id || prev.agent !== agent) {
        return { result: { ok: false, error: "session_mismatch", reason: "previous claim belongs to another session/agent" }, changed: false };
      }
      if (!sess) return { result: { ok: false, error: "session_mismatch", reason: "unknown session " + session_id }, changed: false };
      if (!sess.open || sess.close_phase !== "open") return { result: { ok: false, error: "session_closed", reason: "session " + session_id + " is closed" }, changed: false };
      if (prev.status === "active") {
        prev.status = "superseded";
        prev.superseded_at = now;
      }
      const n = (v8.counters.claim || 0) + 1;
      v8.counters.claim = n;
      const claim_id = "claim-" + now.toString(36) + "-" + String(n).padStart(4, "0");
      const claim = {
        claim_id, session_id, agent, covered_msg_ids: covered, generation: n,
        claimed_at: now, last_heartbeat_at: now, lease_until: now + V8_CLAIM_LEASE_S,
        progress_deadline_at: now + V8_CLAIM_PROGRESS_DEADLINE_S, last_progress_at: now,
        status: "active", rewake: true, needs_wake: true, reclaimed_from: prev_id, attempts: (prev.attempts || 1) + 1,
      };
      v8.claims[claim_id] = claim;
      for (const mid of covered) {
        const ev = v8.events.find((e) => e.message_id === mid && e.session_id === session_id);
        if (ev) ev.status = "in_claim";
      }
      v8.presence[agent] = { last_seen: now, active: true };
      return { result: { ok: true, claim_id, generation: claim.generation, session_id, agent, covered_msg_ids: covered, lease_until: claim.lease_until, progress_deadline_at: claim.progress_deadline_at, rewake: true, needs_wake: true, reclaimed_from: prev_id }, changed: true };
    }

    if (op === "v8_claim_heartbeat") {
      const claim = v8.claims[typeof body.claim_id === "string" ? body.claim_id : ""];
      if (!claim) return { result: { ok: false, error: "unknown_claim", claim_id: body.claim_id || null }, changed: false };
      if (claim.status !== "active") return { result: { ok: false, error: "claim_not_active", status: claim.status }, changed: false };
      // Heartbeat renews the LEASE ONLY. It never touches the progress
      // deadline — that is the whole point of T15(3).
      claim.last_heartbeat_at = now;
      claim.lease_until = now + V8_CLAIM_LEASE_S;
      return { result: { ok: true, claim_id: claim.claim_id, lease_until: claim.lease_until, progress_deadline_at: claim.progress_deadline_at }, changed: true };
    }

    if (op === "v8_claim_progress") {
      const claim = v8.claims[typeof body.claim_id === "string" ? body.claim_id : ""];
      if (!claim) return { result: { ok: false, error: "unknown_claim", claim_id: body.claim_id || null }, changed: false };
      if (claim.status !== "active") return { result: { ok: false, error: "claim_not_active", status: claim.status }, changed: false };
      claim.last_progress_at = now;
      claim.progress_deadline_at = now + V8_CLAIM_PROGRESS_DEADLINE_S;
      return { result: { ok: true, claim_id: claim.claim_id, progress_deadline_at: claim.progress_deadline_at }, changed: true };
    }

    if (op === "v8_claim_confirm") {
      // Confirm binds to the EXPLICIT covered IDs only — never to
      // whichever turn happens to be active (spec §12/T15(1)). IDs in
      // this claim but NOT listed go back to pending; IDs listed here
      // but belonging to another claim are NOT credited.
      const claim = v8.claims[typeof body.claim_id === "string" ? body.claim_id : ""];
      if (!claim) return { result: { ok: false, error: "unknown_claim", claim_id: body.claim_id || null }, changed: false };
      if (claim.reply_discord_msg_id) {
        return { result: { ok: true, already_confirmed: true, claim_id: claim.claim_id, discord_msg_id: claim.reply_discord_msg_id, answered: claim.answered_ids || [] }, changed: false };
      }
      if (claim.status !== "active") return { result: { ok: false, error: "claim_not_active", status: claim.status }, changed: false };
      const discord_msg_id = typeof body.discord_msg_id === "string" ? body.discord_msg_id : "";
      if (!discord_msg_id) return { result: { ok: false, error: "bad request", reason: "bad discord_msg_id" }, changed: false };
      const given = Array.isArray(body.covered_msg_ids) ? body.covered_msg_ids.filter((x) => typeof x === "string") : [];
      const original = claim.covered_msg_ids || [];
      const answered = given.filter((id) => original.includes(id));
      if (answered.length === 0) {
        return { result: { ok: false, error: "no_covered_ids", reason: "none of the listed IDs belong to this claim" }, changed: false };
      }
      const unanswered = original.filter((id) => !answered.includes(id));
      for (const id of answered) {
        const ev = v8.events.find((e) => e.message_id === id && e.session_id === claim.session_id);
        if (ev) { ev.status = "answered"; ev.answered_by = discord_msg_id; }
      }
      for (const id of unanswered) {
        const ev = v8.events.find((e) => e.message_id === id && e.session_id === claim.session_id);
        if (ev && ev.status === "in_claim") ev.status = "pending";
      }
      claim.status = "done";
      claim.confirmed_at = now;
      claim.reply_discord_msg_id = discord_msg_id;
      claim.answered_ids = answered;
      claim.unanswered_ids = unanswered;
      return { result: { ok: true, claim_id: claim.claim_id, discord_msg_id, answered, unanswered }, changed: true };
    }

    if (op === "v8_presence") {
      const agent = agentOf(body.agent);
      if (!agent) return { result: { ok: false, error: "bad request", reason: "bad agent" }, changed: false };
      v8.presence[agent] = { last_seen: now, active: true };
      return { result: { ok: true, agent, last_seen: now, active: true }, changed: true };
    }

    if (op === "v8_close") {
      // Two-phase close (spec §5): phase 1 starts closing — queued sends
      // are cancelled IMMEDIATELY (cancel only, never flush) and unposted
      // claims are dead-lettered (never dropped silently). Phase 2
      // finalises when both lanes ACK close or the 10 s timeout passes.
      // An already-accepted post (posted, or posting with an uncertain
      // outcome the Poster must reconcile) stays — it can't be recalled.
      const session_id = typeof body.session_id === "string" ? body.session_id : "";
      const sess = v8.sessions[session_id];
      if (!sess) return { result: { ok: false, error: "unknown_session", session_id }, changed: false };
      if (sess.close_phase === "closed") {
        return { result: { ok: true, session_id, close_id: sess.close_id || null, close_state: "closed", session: sess }, changed: false };
      }
      if (sess.close_phase === "closing") {
        const acks = Object.keys(sess.close_acks || {});
        if (acks.includes("riley") && acks.includes("rico")) {
          this.v8FinalizeClose(sess, now);
          return { result: { ok: true, session_id, close_id: sess.close_id || null, close_state: "closed", session: sess }, changed: true };
        }
        return { result: { ok: true, session_id, close_id: sess.close_id || null, close_state: "closing", awaiting_acks: ["riley", "rico"].filter((a) => !acks.includes(a)), ack_timeout_s: V8_CLOSE_ACK_TIMEOUT_S, session: sess }, changed: false };
      }
      const reason = typeof body.reason === "string" && body.reason ? body.reason : "session closed";
      const started = this.v8StartClose(v8, sess, now, reason);
      return { result: { ok: true, session_id, close_id: started.close_id, close_state: "closing", awaiting_acks: ["riley", "rico"], ack_timeout_s: V8_CLOSE_ACK_TIMEOUT_S, cancelled_posts: started.cancelled_posts, dead_lettered_claims: started.dead_lettered_claims, session: sess }, changed: true };
    }

    if (op === "v8_close_ack") {
      const session_id = typeof body.session_id === "string" ? body.session_id : "";
      const agent = agentOf(body.agent);
      const sess = v8.sessions[session_id];
      if (!agent) return { result: { ok: false, error: "bad request", reason: "bad agent" }, changed: false };
      if (!sess) return { result: { ok: false, error: "unknown_session", session_id }, changed: false };
      if (sess.close_phase === "closed") {
        return { result: { ok: true, session_id, agent, close_id: sess.close_id || null, close_state: "closed", session: sess }, changed: false };
      }
      if (sess.close_phase !== "closing") {
        return { result: { ok: false, error: "bad request", reason: "session is not closing" }, changed: false };
      }
      if (!sess.close_acks) sess.close_acks = {};
      sess.close_acks[agent] = now;
      const acks = Object.keys(sess.close_acks);
      if (acks.includes("riley") && acks.includes("rico")) {
        this.v8FinalizeClose(sess, now);
        return { result: { ok: true, session_id, agent, close_id: sess.close_id || null, close_state: "closed", acks, session: sess }, changed: true };
      }
      return { result: { ok: true, session_id, agent, close_id: sess.close_id || null, close_state: "closing", acks, awaiting_acks: ["riley", "rico"].filter((a) => !acks.includes(a)) }, changed: true };
    }

    if (op === "v8_watchdog") {
      // Report the sweep that ran at the top of THIS request (it already
      // marked wakes failed / claims stuck / closes finalised above).
      const swept = this._v8SweepForRequest || { wakes_failed: [], claims_stuck: [], sessions_closed: [], changed: false };
      return { result: { ok: true, wakes_failed: swept.wakes_failed, claims_stuck: swept.claims_stuck, sessions_closed: swept.sessions_closed }, changed: swept.changed };
    }

    if (op === "v8_state") {
      // Debug/read surface for the test room: whole v8 subtree.
      return { result: { ok: true, channel_id: s.channel_id, v8 }, changed: false };
    }

    return { result: { ok: false, error: "bad request", reason: "unknown op" }, changed: false };
  }

  async fetch(request) {
    let body;
    try {
      body = await request.json();
    } catch (e) {
      return json({ ok: false, error: "bad request", reason: "malformed json" }, 400);
    }
    const op = body.op;
    const now = Math.floor(Date.now() / 1000);
    const s = await this.loadState();
    if (body.channel_id && typeof body.channel_id === "string") s.channel_id = body.channel_id;
    // Lazy watchdog on every op, so a stuck turn is recovered even if
    // nobody calls the watchdog endpoint explicitly.
    const recovered = this.watchdogRecover(s, now);
    let changed = recovered.length > 0;
    // v8 lazy sweep (same idea, v8 subtree only): wake failures, claim
    // progress deadlines, close timeouts. Never touches v7.5 state.
    // The sweep result is kept for this request so the v8_watchdog op
    // can report what the sweep did (the sweep itself already ran).
    const v8swept = this.v8Sweep(s, now);
    this._v8SweepForRequest = v8swept;
    if (v8swept.changed) changed = true;
    let result;

    const laneOf = (name) => {
      if (name !== "riley" && name !== "rico") return null;
      return s.lanes[name];
    };

    if (op === "append") {
      const lane = laneOf(body.lane);
      if (!lane) {
        result = { ok: false, error: "bad request", reason: "bad lane" };
      } else {
        const m = body.message || {};
        if (typeof m.discord_msg_id !== "string" || !m.discord_msg_id) {
          result = { ok: false, error: "bad request", reason: "bad discord_msg_id" };
        } else if (lane.messages.some((x) => x.discord_msg_id === m.discord_msg_id)) {
          // Dedupe by Discord message ID: a re-delivered message is a no-op.
          result = {
            ok: true, appended: false, duplicate: true, generation: lane.generation,
            pending_count: lane.messages.filter((x) => x.status === "pending").length,
          };
        } else {
          // PER-LANE generation: only THIS lane's counter moves. A message
          // to Rico never touches Riley's generation (and vice versa).
          lane.generation += 1;
          lane.messages.push({
            discord_msg_id: m.discord_msg_id,
            author_id: typeof m.author_id === "string" ? m.author_id : "",
            author: typeof m.author === "string" ? m.author : "",
            content: typeof m.content === "string" ? m.content : "",
            // v7.5: never blank — the Discord message timestamp when the
            // caller passes it, else the received_at time as ISO 8601.
            message_timestamp: tsOrReceived(m.message_timestamp, now),
            session_id: typeof m.session_id === "string" ? m.session_id : "",
            status: "pending",
            turn_id: null,
            attempts: 0,
            received_at: now,
          });
          if (s.session.open) s.session.last_activity = now;
          changed = true;
          result = {
            ok: true, appended: true, generation: lane.generation,
            pending_count: lane.messages.filter((x) => x.status === "pending").length,
          };
        }
      }
    } else if (op === "claim") {
      const lane = laneOf(body.lane);
      if (!lane) {
        result = { ok: false, error: "bad request", reason: "bad lane" };
      } else if (typeof body.expected_session_id !== "string" || !body.expected_session_id || body.expected_session_id !== s.session.session_id) {
        // A claim must name the session it belongs to. A delayed claim
        // for an old session (or a claim with no session) must NOT grab
        // work from the current session. The caller reads the session
        // id from inbox_state / session and sends it back; if the
        // session has moved on, this claim is stale and claims nothing.
        // v8-aware claim (contract §6c): if the named session is a v8
        // session for this channel, resolve the turn from v8 Core
        // history — the v7.5 inbox is frozen on its own session and
        // must not be consulted for a v8 session. A closed v8 session
        // rejects session_closed (same order as the v7.5 path below);
        // an unknown session still rejects session_mismatch.
        const v8sess = (s.v8 && s.v8.sessions && typeof body.expected_session_id === "string")
          ? s.v8.sessions[body.expected_session_id] : null;
        if (v8sess && (!v8sess.channel_id || v8sess.channel_id === s.channel_id)) {
          if (!v8sess.open || v8sess.close_phase !== "open") {
            result = { ok: false, error: "session_closed" };
          } else {
            const mc = this.v8MachineClaim(s, now, body, v8sess);
            result = mc.result;
            if (mc.changed) changed = true;
          }
        } else {
          result = { ok: false, error: "session_mismatch", expected: (typeof body.expected_session_id === "string" ? body.expected_session_id : null), current: s.session.session_id || null };
        }
      } else if (!s.session.open) {
        // A closed session has no claimable work. "stop" cancels unsent
        // items: a claim naming the closed session's id must not grab
        // them. (Bug found by the v7.2 handoff verification, 7 Dec
        // 2026: the claim only checked the session id, so a claim after
        // stop — before a new session opened — still succeeded and
        // covered pending items, including handoffs. The listener's
        // process_rico_lane has no session-open gate either, so without
        // this check a queued handoff would have been claimed and Rico
        // woken after Shadow said stop.)
        result = { ok: false, error: "session_closed" };
      } else {
        const tid = lane.current_turn_id;
        const cur = tid ? lane.turns[tid] : null;
        if (cur && cur.status === "active" && cur.lease_until > now) {
          result = { ok: false, error: "already_claimed", turn_id: cur.turn_id, lease_until: cur.lease_until };
        } else if (cur && cur.status === "replied") {
          // A reply is waiting to be posted. Don't start a new turn until
          // the listener posts it, so replies go out in order.
          result = { ok: false, error: "reply_pending", turn_id: cur.turn_id };
        } else {
          if (cur && cur.status === "active") {
            // Lease lapsed: abort the old turn, requeue its messages
            // (no attempt increment — a lapsed lease is not a failure).
            for (const mid of cur.covered_msg_ids || []) {
              const m = lane.messages.find((x) => x.discord_msg_id === mid);
              if (m && m.status === "in_turn") { m.status = "pending"; m.turn_id = null; }
            }
            cur.status = "aborted";
            cur.abort_reason = "lease_lapsed";
            cur.aborted_at = now;
            lane.current_turn_id = null;
            changed = true;
          }
          const pending = lane.messages
            .filter((m) => m.status === "pending" && m.session_id === s.session.session_id)
            .sort((a, b) => (a.received_at || 0) - (b.received_at || 0))
            .slice(0, BATCH_CAP);
          if (pending.length === 0) {
            result = { ok: false, error: "inbox_empty", generation: lane.generation };
          } else {
            lane.generation += 1;
            const turn_id = "turn-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
            const covered = pending.map((m) => m.discord_msg_id);
            for (const m of pending) { m.status = "in_turn"; m.turn_id = turn_id; }
            // Attempt number for this turn: one more than the highest
            // attempt count among the covered messages (a retry counts
            // as the next attempt). The watchdog sets each message's
            // attempts to this number when the turn gets stuck.
            const maxAttempts = pending.reduce((a, m) => Math.max(a, m.attempts || 0), 0);
            const turn = {
              turn_id, generation: lane.generation, status: "active",
              covered_msg_ids: covered, reply_text: null, reply_discord_msg_id: null,
              claimed_at: now, last_heartbeat_at: now, lease_until: now + LEASE_SECONDS, attempts: maxAttempts + 1,
            };
            lane.turns[turn_id] = turn;
            lane.current_turn_id = turn_id;
            changed = true;
            result = {
              ok: true, turn_id, generation: turn.generation,
              covered_msg_ids: covered,
              messages: pending.map((m) => ({
                discord_msg_id: m.discord_msg_id, author_id: m.author_id, author: m.author,
                content: m.content, message_timestamp: m.message_timestamp,
                kind: m.kind || "message", handoff_from: m.handoff_from || "",
                answers_handoff_ref: m.answers_handoff_ref || "",
                session_id: m.session_id || "",
              })),
              lease_until: turn.lease_until,
            };
          }
        }
      }
    } else if (op === "heartbeat") {
      const lane = laneOf(body.lane);
      const t = lane && body.turn_id ? lane.turns[body.turn_id] : null;
      if (!t) {
        // v8-aware heartbeat (contract §6c): the turn_id may be a v8
        // claim_id from a /machine claim. Renew the claim lease only —
        // never the progress deadline (same rule as v8_claim_heartbeat).
        const claim = (s.v8 && s.v8.claims && body.turn_id) ? s.v8.claims[body.turn_id] : null;
        if (!claim) {
          result = { ok: false, error: "no_such_turn" };
        } else if (claim.status !== "active") {
          result = { ok: false, error: "turn_not_active", status: claim.status };
        } else {
          claim.last_heartbeat_at = now;
          claim.lease_until = now + V8_CLAIM_LEASE_S;
          changed = true;
          result = { ok: true, turn_id: claim.claim_id, lease_until: claim.lease_until };
        }
      } else if (t.status !== "active") {
        result = { ok: false, error: "turn_not_active", status: t.status };
      } else {
        t.last_heartbeat_at = now;
        t.lease_until = now + LEASE_SECONDS;
        changed = true;
        result = { ok: true, turn_id: t.turn_id, lease_until: t.lease_until };
      }
    } else if (op === "submit_reply") {
      const lane = laneOf(body.lane);
      const t = lane && body.turn_id ? lane.turns[body.turn_id] : null;
      // v7.3 return-request hardening: the expected session ID and the
      // original handoff this reply answers (both "" when absent).
      const sessionId = (typeof body.session_id === "string") ? body.session_id : "";
      const handoffRef = (typeof body.handoff_ref === "string") ? body.handoff_ref : "";
      if (!t) {
        // v8-aware turn_reply (contract §6c): the turn_id may be a v8
        // claim_id from a /machine claim. Resolve from v8 Core history
        // and produce the post intent exactly as turn_reply does today.
        const claim = (s.v8 && s.v8.claims && body.turn_id) ? s.v8.claims[body.turn_id] : null;
        if (!claim) {
          result = { ok: false, error: "no_such_turn" };
        } else {
          const mr = this.v8MachineTurnReply(s, now, body, claim);
          result = mr.result;
          if (mr.changed) changed = true;
        }
      } else if (t.status !== "active") {
        result = { ok: false, error: "turn_not_active", status: t.status };
      } else if (body.generation !== undefined && body.generation !== t.generation) {
        result = { ok: false, error: "stale_generation", turn_generation: t.generation, given_generation: body.generation };
      } else if (typeof body.reply_text !== "string" || !body.reply_text) {
        result = { ok: false, error: "bad request", reason: "bad reply_text" };
      } else if (body.handoff_to !== undefined && body.handoff_to !== "" && body.handoff_to !== "rico" && body.handoff_to !== "riley") {
        // v7.2 opt-in: handoff_to must be "", "rico", or "riley".
        result = { ok: false, error: "bad request", reason: "bad handoff_to" };
      } else if (sessionId !== "" && sessionId !== s.session.session_id) {
        // v7.3 session binding (same order as claim): a reply naming a
        // session that is not the current session must not attach to it.
        // A delayed callback for an old session is rejected here, so it
        // can never land in a new session. The session id is also bound
        // by the v7.3 signature, so it cannot be swapped after signing.
        result = { ok: false, error: "session_mismatch", expected: sessionId, current: s.session.session_id || null };
      } else if (sessionId !== "" && !s.session.open) {
        // The named session is the current one but it is closed
        // (stop, or expiry): no return reply is accepted for it.
        result = { ok: false, error: "session_closed" };
      } else if (handoffRef !== "" && s.answered_handoffs && s.answered_handoffs[handoffRef]) {
        // v7.3 one-round-trip enforcement (server-side): this handoff
        // was already answered once. A second turn_reply for the same
        // handoff_ref is rejected — the single round trip is enforced
        // here, not by the bots remembering to stop. The record is kept
        // even after the session closed, so a delayed duplicate is
        // still recognised as answered.
        result = { ok: false, error: "handoff_already_answered", handoff_ref: handoffRef };
      } else {
        const original = t.covered_msg_ids || [];
        const given = Array.isArray(body.covered_msg_ids) ? body.covered_msg_ids : [];
        // Explicit coverage only: keep the IDs the agent listed that are
        // actually in this turn. Anything in the turn but NOT listed goes
        // back to pending for the next turn (never falsely marked).
        const valid = given.filter((id) => original.includes(id));
        if (valid.length === 0) {
          result = { ok: false, error: "no_covered_ids" };
        } else {
          // v7.4 wrap-up detection: a turn_reply IS a wrap-up when at
          // least one of the message IDs it covers is a handoff item
          // in this lane. The detection uses the VALID covered list
          // (the IDs this reply actually covers), not the raw body.
          const coveredHandoffs = valid.filter((id) => {
            const m = lane.messages.find((x) => x.discord_msg_id === id);
            return m && m.kind === "handoff";
          });
          const isWrapup = coveredHandoffs.length > 0;
          if (isWrapup && handoffRef === "") {
            // A wrap-up MUST carry the signed handoff_ref (v7.3
            // canonical). A client using the older v7.2/v7.1 reply
            // format — no handoff_ref in the signature — cannot
            // submit a wrap-up at all: the backward-compat fallback
            // is for ORDINARY replies only. This closes the loophole
            // where an older client could answer a handoff without
            // the signed reference (and without the one-round-trip
            // enforcement that the ref carries).
            result = { ok: false, error: "missing_handoff_ref" };
          } else if (isWrapup && !coveredHandoffs.includes(handoffRef)) {
            // The reference must be one of the handoffs this reply
            // actually covers. A ref to a different handoff (or to a
            // non-handoff message) does not bind the reply to the
            // handoff it answers.
            result = { ok: false, error: "handoff_ref_mismatch", handoff_ref: handoffRef, covered_handoffs: coveredHandoffs };
          } else if (isWrapup && (body.handoff_to === "rico" || body.handoff_to === "riley")) {
            // A wrap-up is terminal: it must NOT hand off again.
            // REJECTED (explicit), not silently forced to "" — the
            // caller must send handoff_to "" on a wrap-up. The
            // single round trip is enforced here as well as by the
            // handoff_ref record, so a wrap-up can never chain into
            // a further handoff even if the client asks for one.
            result = { ok: false, error: "wrapup_cannot_handoff" };
          } else {
            for (const id of original) {
              if (!valid.includes(id)) {
                const m = lane.messages.find((x) => x.discord_msg_id === id);
                if (m && m.status === "in_turn" && m.turn_id === t.turn_id) {
                  m.status = "pending"; m.turn_id = null;
                }
              }
            }
            t.covered_msg_ids = valid;
            t.reply_text = body.reply_text;
            // v7.2 opt-in: store the handoff target on the turn. The
            // handoff itself is created only when delivery is CONFIRMED
            // (confirm_delivery), never at submit time — a saved reply is
            // not proof Discord got it.
            t.handoff_to = (body.handoff_to === "rico" || body.handoff_to === "riley") ? body.handoff_to : "";
            // v7.3 return-request hardening: store the expected session
            // and the handoff reference on the turn, and record the
            // handoff as answered (server-side one-round-trip
            // enforcement). Recorded at ACCEPT time, so a duplicate
            // turn_reply for the same handoff is rejected even before
            // delivery; the delivery retry reuses the same turn, not a
            // new turn_reply, so it is unaffected. The record is kept
            // for history and never cleared on session close.
            t.session_id = sessionId;
            t.handoff_ref = handoffRef;
            if (handoffRef !== "") {
              if (!s.answered_handoffs || typeof s.answered_handoffs !== "object") s.answered_handoffs = {};
              s.answered_handoffs[handoffRef] = { session_id: s.session.session_id, turn_id: t.turn_id, answered_at: now };
            }
            // v7.4: a reply that covers a handoff answers it — even
            // when it is not the named handoff_ref (a turn may cover
            // more than one handoff, and only the named ref is
            // required to match). Record EVERY covered handoff as
            // answered, so none of them can be answered a second
            // time. Never overwrite an existing record: the first
            // answer wins, and a later reply covering the same
            // handoff does not rewrite who answered it.
            for (const hid of coveredHandoffs) {
              if (!s.answered_handoffs || typeof s.answered_handoffs !== "object") s.answered_handoffs = {};
              if (!s.answered_handoffs[hid]) {
                s.answered_handoffs[hid] = { session_id: s.session.session_id, turn_id: t.turn_id, answered_at: now };
              }
            }
            t.status = "replied";
            t.replied_at = now;
            // Contract §6a: the Core creates the post intent from this
            // reply. The response carries post_intent_id + post_state
            // "queued" alongside the turn fields.
            const post = this.v8CreatePostFromTurn(s, now, body.lane, t, body.reply_text);
            changed = true;
            result = { ok: true, turn_id: t.turn_id, covered_msg_ids: valid, handoff_to: t.handoff_to, session_id: t.session_id, handoff_ref: t.handoff_ref, post_intent_id: post.post_intent_id, post_state: "queued" };
          }
        }
      }
    } else if (op === "confirm_delivery") {
      const lane = laneOf(body.lane);
      const t = lane && body.turn_id ? lane.turns[body.turn_id] : null;
      if (!t) {
        result = { ok: false, error: "no_such_turn" };
      } else if (t.reply_discord_msg_id) {
        // Idempotent: already confirmed — return the existing Discord
        // message ID instead of re-marking (a retried confirm after a
        // crash cannot double-post or double-mark).
        result = { ok: true, already_confirmed: true, turn_id: t.turn_id, discord_msg_id: t.reply_discord_msg_id, answered: t.covered_msg_ids || [] };
      } else if (t.status !== "replied") {
        result = { ok: false, error: "turn_not_replied", status: t.status };
      } else if (typeof body.discord_msg_id !== "string" || !body.discord_msg_id) {
        result = { ok: false, error: "bad request", reason: "bad discord_msg_id" };
      } else {
        t.reply_discord_msg_id = body.discord_msg_id;
        const answered = [];
        for (const id of t.covered_msg_ids || []) {
          const m = lane.messages.find((x) => x.discord_msg_id === id);
          if (m && m.status === "in_turn" && m.turn_id === t.turn_id) {
            m.status = "answered"; answered.push(id);
          }
        }
        t.status = "done";
        t.confirmed_at = now;
        lane.current_turn_id = null;
        changed = true;
        // v7.2 opt-in handoff: if this turn's reply opted in (handoff_to
        // set at submit_reply), the DELIVERED reply becomes one item in
        // the target lane. Deduped by the Discord message ID of the
        // delivered reply, so a retry can never queue it twice. Only
        // when the session is still open — a handoff never opens or
        // extends a session, and if the session closed between submit
        // and confirm (e.g. stop), the handoff is skipped (the reply
        // itself was already posted to Discord; it just doesn't queue).
        let handoff = null;
        const handoffTo = t.handoff_to || "";
        if (handoffTo === "rico" || handoffTo === "riley") {
          if (s.session.open) {
            const sourceLane = body.lane;
            handoff = this.createHandoff(s, now, handoffTo, {
              discord_msg_id: body.discord_msg_id,
              author: sourceLane,
              author_id: sourceLane === "riley" ? RILEY_BOT_ID : RICO_BOT_ID,
              content: t.reply_text || "",
              // v7.5: the delivered reply's Discord timestamp, when the
              // listener passes it (confirm body). Falls back to
              // received_at ISO inside createHandoff when absent.
              message_timestamp: body.message_timestamp,
              handoff_from: sourceLane,
            });
            if (handoff.created) changed = true;
          } else {
            handoff = { created: false, duplicate: false, skipped: "session_closed", discord_msg_id: body.discord_msg_id };
          }
        }
        result = { ok: true, turn_id: t.turn_id, discord_msg_id: body.discord_msg_id, answered, handoff };
      }
    } else if (op === "confirm_observed") {
      // Observer confirm (Rico's lane): the bot replied directly via the
      // bridge (not via submit_reply), and the listener observed the reply
      // on Discord. Takes the observed Discord message ID + reply text,
      // marks the turn's covered IDs answered, and closes the turn. The
      // turn must be "active" (or already "replied"). This is how Rico's
      // lane — whose replies go through the main-agent bridge, not the
      // DO — gets its messages marked answered.
      const lane = laneOf(body.lane);
      const t = lane && body.turn_id ? lane.turns[body.turn_id] : null;
      if (!t) {
        result = { ok: false, error: "no_such_turn" };
      } else if (t.reply_discord_msg_id) {
        result = { ok: true, already_confirmed: true, turn_id: t.turn_id, discord_msg_id: t.reply_discord_msg_id, answered: t.covered_msg_ids || [] };
      } else if (t.status !== "active" && t.status !== "replied") {
        result = { ok: false, error: "turn_not_active", status: t.status };
      } else if (typeof body.discord_msg_id !== "string" || !body.discord_msg_id) {
        result = { ok: false, error: "bad request", reason: "bad discord_msg_id" };
      } else {
        t.reply_text = typeof body.reply_text === "string" ? body.reply_text : t.reply_text;
        t.reply_discord_msg_id = body.discord_msg_id;
        const answered = [];
        for (const id of t.covered_msg_ids || []) {
          const m = lane.messages.find((x) => x.discord_msg_id === id);
          if (m && m.status === "in_turn" && m.turn_id === t.turn_id) {
            m.status = "answered"; answered.push(id);
          }
        }
        t.status = "done";
        t.confirmed_at = now;
        lane.current_turn_id = null;
        changed = true;
        result = { ok: true, turn_id: t.turn_id, discord_msg_id: body.discord_msg_id, answered };
      }
    } else if (op === "handoff") {
      // v7.2 opt-in handoff (Rico Bearer endpoint): queue one handoff
      // item in the target lane. The main agent calls this after posting
      // a reply to Discord. Session-bound: the session MUST be open;
      // a handoff never opens a session and never touches last_activity
      // or opened_at. Deduped by discord_msg_id (the delivered reply's
      // Discord message ID) — a retry never queues it twice.
      // v7.4 (Riley's hardening, 7 Dec 2026): the Bearer return is
      // bound the same way as the signed wrap-up. It MUST name the
      // original session (session_id) and the original handoff it
      // answers (handoff_ref, the Discord message ID of the handoff
      // item in the caller's — Rico's — lane). The server enforces
      // exactly ONE return per original handoff, sharing the
      // answered_handoffs record with the turn_reply wrap-up: a
      // handoff answered through either mechanism cannot be answered
      // again through the other. The old Bearer format (no
      // session_id / handoff_ref) is REJECTED — a deliberate break
      // for the Bearer endpoint only (Bearer is not signed, so there
      // is no signature to fall back on).
      const targetLane = laneOf(body.target_lane);
      const sessionId = (typeof body.session_id === "string") ? body.session_id : "";
      const handoffRef = (typeof body.handoff_ref === "string") ? body.handoff_ref : "";
      if (!targetLane) {
        result = { ok: false, error: "bad request", reason: "bad target_lane" };
      } else if (sessionId === "") {
        result = { ok: false, error: "missing_session_id" };
      } else if (handoffRef === "") {
        result = { ok: false, error: "missing_handoff_ref" };
      } else if (s.session.session_id === "") {
        // No session has ever existed: there is no current session to
        // mismatch against, so this is a closed-session rejection,
        // not a mismatch.
        result = { ok: false, error: "session_closed" };
      } else if (sessionId !== s.session.session_id) {
        // Same order as claim / submit_reply: mismatch first, then
        // closed. A delayed return naming an old session must not
        // attach to the new one.
        result = { ok: false, error: "session_mismatch", expected: sessionId, current: s.session.session_id || null };
      } else if (!s.session.open) {
        result = { ok: false, error: "session_closed" };
      } else if (typeof body.discord_msg_id !== "string" || !body.discord_msg_id) {
        result = { ok: false, error: "bad request", reason: "bad discord_msg_id" };
      } else if (typeof body.content !== "string" || !body.content) {
        result = { ok: false, error: "bad request", reason: "bad content" };
      } else if (targetLane.messages.some((x) => x.discord_msg_id === body.discord_msg_id)) {
        // Dedup by the delivered reply's Discord message ID, checked
        // BEFORE the handoff_ref checks: a retry of the same delivery
        // (same discord_msg_id, same ref) is an idempotent duplicate,
        // not an error about the ref. A NEW delivery (different
        // discord_msg_id) answering the same handoff is the case the
        // already-answered check below catches.
        result = { ok: false, error: "duplicate_handoff", discord_msg_id: body.discord_msg_id };
      } else if (!s.lanes.rico.messages.some((m) => m.kind === "handoff" && m.discord_msg_id === handoffRef && m.session_id === sessionId)) {
        // The original handoff must be a REAL handoff item in the
        // caller's (Rico's) lane, in the named session. A ref to a
        // message that was never a handoff, or a handoff from another
        // session, is rejected. The status is NOT checked: Rico
        // answers the handoff (confirm_observed) BEFORE he returns
        // it, so by the time he calls this endpoint the original
        // handoff is already marked answered — and that is the normal
        // flow, not an error.
        result = { ok: false, error: "unknown_handoff_ref", handoff_ref: handoffRef };
      } else if (s.answered_handoffs && s.answered_handoffs[handoffRef]) {
        // One return per original handoff, server-side (SHARED record
        // with the turn_reply wrap-up): this handoff was already
        // answered once, through either mechanism.
        result = { ok: false, error: "handoff_already_answered", handoff_ref: handoffRef };
      } else {
        const r = this.createHandoff(s, now, body.target_lane, {
          discord_msg_id: body.discord_msg_id,
          author: typeof body.author === "string" && body.author ? body.author : "rico",
          author_id: typeof body.author_id === "string" && body.author_id ? body.author_id : RICO_BOT_ID,
          content: body.content,
          // v7.5: the delivered reply's Discord timestamp, when the
          // caller passes it (optional in the Bearer body). Falls back
          // to received_at ISO inside createHandoff when absent.
          message_timestamp: body.message_timestamp,
          handoff_from: typeof body.handoff_from === "string" && body.handoff_from ? body.handoff_from : "rico",
          answers_handoff_ref: handoffRef,
        });
        if (r.created) {
          // Record the original handoff as answered at CREATION time
          // (same record as the turn_reply wrap-up), so a duplicate
          // return — or a turn_reply wrap-up for the same handoff —
          // is rejected.
          if (!s.answered_handoffs || typeof s.answered_handoffs !== "object") s.answered_handoffs = {};
          s.answered_handoffs[handoffRef] = { session_id: s.session.session_id, turn_id: null, answered_at: now };
          changed = true;
          result = { ok: true, created: true, target_lane: body.target_lane, discord_msg_id: body.discord_msg_id, session_id: s.session.session_id, handoff_ref: handoffRef };
        } else if (r.duplicate) {
          // Unreachable in practice (the explicit duplicate check
          // above catches it first); kept as a safety net.
          result = { ok: false, error: "duplicate_handoff", discord_msg_id: body.discord_msg_id };
        } else {
          result = { ok: false, error: "bad request", reason: r.error || "handoff failed" };
        }
      }
    } else if (op === "ready_turns") {
      const lane = laneOf(body.lane);
      if (!lane) {
        result = { ok: false, error: "bad request", reason: "bad lane" };
      } else {
        const t = lane.current_turn_id ? lane.turns[lane.current_turn_id] : null;
        if (t && t.status === "replied") {
          result = {
            ok: true,
            turns: [{ turn_id: t.turn_id, generation: t.generation, covered_msg_ids: t.covered_msg_ids, reply_text: t.reply_text, replied_at: t.replied_at }],
          };
        } else {
          result = { ok: true, turns: [] };
        }
      }
    } else if (op === "inbox_state") {
      const lane = laneOf(body.lane);
      if (!lane) {
        result = { ok: false, error: "bad request", reason: "bad lane" };
      } else {
        // v8-aware inbox (contract §6c, 9 Dec 2026 session-mismatch fix):
        // when the v7.5 session is NOT open but an open v8 session
        // exists for this channel, the room's live work is v8 — return
        // the v8 view so a client checking inbox against its resolved
        // Core session sees the v8 session, never the frozen v7.5 one.
        // When the v7.5 session IS open, the v7.5 flow owns the room
        // and this returns the v7.5 view byte-for-byte (so #general-chat
        // and the pilot listener are untouched: no v8 sessions exist
        // there, and an open v7.5 session always wins here).
        const v8sess = (!s.session.open && s.v8) ? this.v8OpenSessionForChannel(s.v8, s.channel_id) : null;
        if (v8sess) {
          result = this.v8MachineInboxView(s, now, v8sess, body.lane);
        } else {
          const t = lane.current_turn_id ? lane.turns[lane.current_turn_id] : null;
          // Only messages from the current session are "pending" for the
          // reader. Older sessions' unanswered messages stay in history
          // but must not surface here, or a new session sees them as
          // fresh work. (Bug 7 Dec 2026: inbox returned 6 messages —
          // 3 fresh + 3 carried over from the stopped session.)
          result = {
            ok: true, channel_id: s.channel_id, session: s.session, lane: body.lane,
            generation: lane.generation,
            pending: lane.messages.filter((m) => m.status === "pending" && m.session_id === s.session.session_id),
            current_turn: t || null,
            dead_letter: lane.dead_letter,
          };
        }
      }
    } else if (op === "get_turn") {
      const lane = laneOf(body.lane);
      const t = lane && body.turn_id ? lane.turns[body.turn_id] : null;
      if (!t) {
        result = { ok: false, error: "not found" };
      } else {
        result = { ok: true, turn: t };
      }
    } else if (op === "open_session") {
      const session_id = body.session_id;
      if (typeof session_id !== "string" || !session_id) {
        result = { ok: false, error: "bad request", reason: "bad session_id" };
      } else {
        s.session = { session_id, open: true, opened_at: now, last_activity: now, closed_at: null };
        changed = true;
        result = { ok: true, session: s.session };
      }
    } else if (op === "close_session") {
      const reason = typeof body.reason === "string" && body.reason ? body.reason : "session closed";
      const closeSessionId = s.session.session_id;
      s.session.open = false;
      s.session.closed_at = now;
      // Closing the session always mutates state, so always persist it.
      // (Bug 7 Dec 2026: `changed` was only set inside the turn-cancel
      // branch, so a close with no active turns never saved and the
      // session read back as open.)
      changed = true;
      const cancelled = [];
      for (const laneName of ["riley", "rico"]) {
        const lane = s.lanes[laneName];
        const tid = lane.current_turn_id;
        if (!tid) continue;
        const t = lane.turns[tid];
        if (!t) { lane.current_turn_id = null; continue; }
        if (t.status === "active" || t.status === "replied") {
          // STOP cancels unsent replies: the reply text is discarded and
          // never posted. The turn's messages go back to pending (not
          // marked answered, not dropped).
          for (const id of t.covered_msg_ids || []) {
            const m = lane.messages.find((x) => x.discord_msg_id === id);
            if (m && m.status === "in_turn" && m.turn_id === tid) {
              m.status = "pending"; m.turn_id = null;
            }
          }
          const was = t.status;
          t.status = "aborted";
          t.abort_reason = reason;
          t.aborted_at = now;
          t.reply_text = null;
          cancelled.push({ lane: laneName, turn_id: tid, was });
          lane.current_turn_id = null;
          changed = true;
        }
      }
      // v8 stop safety (contract §6a + §5): a post intent the Core
      // created from a turn_reply is an unsent reply — stop cancels it
      // exactly like the turn's own reply text. Only queued intents are
      // cancelled; an already-accepted (posted/posting) send stays.
      // This touches only the v8 subtree; no v7.5 response field changes
      // except the additive cancelled_posts list below.
      const cancelled_posts = [];
      if (s.v8 && s.v8.posts) {
        for (const p of Object.values(s.v8.posts)) {
          if (p.session_id !== closeSessionId || p.state !== "queued") continue;
          p.state = "cancelled";
          p.reason = "session stopped; queued send cancelled immediately";
          cancelled_posts.push(p.post_intent_id);
        }
      }
      result = { ok: true, cancelled, cancelled_posts, session: s.session };
    } else if (op === "watchdog") {
      result = { ok: true, recovered };
    } else if (typeof op === "string" && op.startsWith("v8_")) {
      // v8 Core ops — handled in the v8 subtree only; v7.5 code above is
      // never reached for these, and v8 never reaches the v7.5 branches.
      const v8r = this.handleV8(s, now, body);
      result = v8r.result;
      if (v8r.changed) changed = true;
    } else {
      result = { ok: false, error: "bad request", reason: "unknown op" };
    }

    if (changed) await this.saveState(s);
    if (op === "watchdog" && recovered.length > 0) {
      // A watchdog run that recovered turns mutated state above.
      await this.saveState(s);
    }
    return json(result);
  }
}

function inboxStub(env, channel_id) {
  const id = env.INBOX.idFromName(channel_id || TEST_CHANNEL_ID);
  return env.INBOX.get(id);
}

async function inboxCall(env, channel_id, opBody) {
  const stub = inboxStub(env, channel_id);
  const resp = await stub.fetch("https://inbox/do", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(opBody),
  });
  return resp.json();
}

// ---- v8 Core auth (8 Dec 2026, contract §5) ----
// Both agents call the same Core endpoints, so both auth methods are
// accepted on every /core/v8/* route:
//   - Riley: Ed25519 signed (kid riley-pilot-01). Canonicals are
//     contract §5 exactly — fields joined by "\n", no trailing newline,
//     "" for unused fields. turn_reply is UNCHANGED from v7.3 (the
//     /machine canonical, kept verbatim).
//   - Rico: Bearer RICO_TOKEN (reuse ricoAuth).
// A request with neither valid auth returns {"ok": false, "error":
// "unauthorized", "reason": "<why>"} with 401. Signed requests must
// name agent "riley" (only Riley signs); Bearer requests name their
// agent in the body (riley|rico).
//
// COMPATIBILITY (coordinator rule, pass 2): pass 1 fixtures show
// requests carrying a "signature" field (and kid in wake/ack) WITHOUT
// ts/nonce. Those shapes stay accepted: where the pass 2 fields
// (ts/nonce) are absent, the signature is verified per the pass 1 form
// (the v7.5 BASE scheme without ts/nonce — kid\naction\nevent_id\ntext —
// tried with the pass 2 action name first, then the pass 1 "v8_<route>"
// name); where ts/nonce are present, the pass 2 canonical is tried
// first, then the pass 1 BASE form (v7.5 scheme, "v8_<route>" action).
// The pass 1 no-envelope form has no nonce, so it is replayable by
// construction — the pass 2 canonical (ts + one-time nonce) is the
// secure path and the one Riley's live client should use. "sig" and
// "signature" are both accepted as the signature field (pass 1 fixtures
// use "signature", §5 uses "sig").
//
// Route specs: `dedicated` is the route's flat §5 canonical (null when
// the route uses BASE); `action` is the BASE action name; `eventId` /
// `text` are the BASE primary / secondary parameters.
const V8_ROUTE_SPECS = {
  "wake/ack": { dedicated: "wake_ack", action: "wake_ack", eventId: (b) => b.wake_id || "", text: (b) => b.session_id || "" },
  "wake/resolve": { dedicated: "wake_resolve", action: "wake_resolve", eventId: (b) => b.channel_id || "", text: (b) => b.agent || "" },
  intent: { dedicated: "intent", action: "intent", eventId: (b) => b.message_id || "", text: (b) => (b.session_id || "") + "\n" + (b.verdict || "") },
  "post/submit": { dedicated: "post_submit", action: "post_submit", eventId: (b) => b.message_id || "", text: (b) => b.session_id || "" },
  "close/ack": { dedicated: "close_ack", action: "close_ack", eventId: (b) => b.session_id || "", text: (b) => b.close_id || "" },
  "session/close-ack": { dedicated: "close_ack", action: "close_ack", eventId: (b) => b.session_id || "", text: (b) => b.close_id || "" },
  event: { dedicated: null, action: "event", eventId: (b) => (b.event && b.event.message_id) || "", text: (b) => b.session_id || "" },
  "post/confirm": { dedicated: null, action: "post_confirm", eventId: (b) => b.post_intent_id || "", text: (b) => b.outcome || "" },
  "post/retry": { dedicated: null, action: "post_retry", eventId: (b) => b.post_intent_id || "", text: () => "" },
  close: { dedicated: null, action: "close", eventId: (b) => b.session_id || "", text: (b) => b.reason || "" },
  "session/open": { dedicated: null, action: "session_open", eventId: (b) => b.session_id || "", text: () => "" },
  claim: { dedicated: null, action: "claim", eventId: (b) => b.session_id || "", text: () => "" },
  "claim/reclaim": { dedicated: null, action: "claim_reclaim", eventId: (b) => b.session_id || "", text: () => "" },
  "claim/heartbeat": { dedicated: null, action: "claim_heartbeat", eventId: (b) => b.claim_id || "", text: () => "" },
  "claim/progress": { dedicated: null, action: "claim_progress", eventId: (b) => b.claim_id || "", text: () => "" },
  "claim/confirm": { dedicated: null, action: "claim_confirm", eventId: (b) => b.claim_id || "", text: (b) => b.session_id || "" },
  presence: { dedicated: null, action: "presence", eventId: (b) => b.session_id || "", text: () => "" },
  watchdog: { dedicated: null, action: "watchdog", eventId: () => "", text: () => "" },
  "wake/dispatch": { dedicated: null, action: "wake_dispatch", eventId: (b) => b.session_id || "", text: (b) => b.agent || "" },
  "wake/note-dispatch": { dedicated: null, action: "wake_note_dispatch", eventId: (b) => b.wake_id || "", text: () => "" },
  "wake/state": { dedicated: null, action: "wake_state", eventId: (b) => b.wake_id || b.session_id || "", text: () => "" },
  "post/status": { dedicated: null, action: "post_status", eventId: (b) => b.post_intent_id || "", text: () => "" },
  "post/next": { dedicated: null, action: "post_next", eventId: () => "", text: () => "" },
  session_history: { dedicated: null, action: "history", eventId: (b) => b.session_id || "", text: (b) => String(b.after_seq ?? "") + ":" + String(b.limit ?? "") },
  "session/state": { dedicated: null, action: "session_state", eventId: (b) => b.session_id || "", text: () => "" },
  "wake/pending": { dedicated: null, action: "wake_pending", eventId: (b) => b.agent || "", text: () => "" },
};

// The flat §5 canonical for a route with a dedicated canonical, or null.
function v8DedicatedMessage(key, b, kid, ts, nonce) {
  const s = (v) => (v === undefined || v === null) ? "" : String(v);
  const head = kid + "\n" + String(ts) + "\n" + nonce + "\n";
  switch (key) {
    case "wake_ack": return head + "wake_ack\n" + s(b.wake_id) + "\n" + s(b.session_id);
    case "wake_resolve": return head + "wake_resolve\n" + s(b.channel_id) + "\n" + s(b.agent);
    case "intent": return head + "intent\n" + s(b.session_id) + "\n" + s(b.message_id) + "\n" + s(b.seq) + "\n" + s(b.verdict) + "\n" + s(b.reply_to) + "\n" + s(b.summon_target) + "\n" + s(b.summon_reason);
    case "post_submit": return head + "post_submit\n" + s(b.session_id) + "\n" + s(b.turn_id) + "\n" + s(b.idempotency_key) + "\n" + s(b.kind) + "\n" + s(b.reply_to) + "\n" + s(b.content);
    case "close_ack": return head + "close_ack\n" + s(b.session_id) + "\n" + s(b.close_id);
    default: return null;
  }
}

// Ordered candidate canonical messages for a route + fields object.
// Exported so the local harness can assert the exact §5 strings (it
// cannot sign as Riley — her private key stays with her — so it asserts
// canonical construction plus every failure mode instead).
export function v8CanonicalMessages(sub, b) {
  const spec = V8_ROUTE_SPECS[sub];
  if (!spec) return [];
  const kid = b.kid || "";
  const ts = b.ts;
  const nonce = b.nonce;
  const eventId = spec.eventId(b);
  const text = spec.text(b);
  const out = [];
  const hasEnvelope = typeof ts === "number" && Number.isFinite(ts) && typeof nonce === "string" && nonce.length >= 8 && nonce.length <= 128;
  if (hasEnvelope) {
    // 1. Pass 2 canonical (§5 exactly).
    if (spec.dedicated) {
      const m = v8DedicatedMessage(spec.dedicated, b, kid, ts, nonce);
      if (m !== null) out.push(m);
    }
    // 2. Pass 2 BASE (kid\nts\nonce... action\nevent_id\ntext).
    out.push(kid + "\n" + String(ts) + "\n" + nonce + "\n" + spec.action + "\n" + eventId + "\n" + text);
    // 3. Pass 1 BASE (v7.5 scheme, "v8_<route>" action name).
    out.push(kid + "\n" + String(ts) + "\n" + nonce + "\n" + "v8_" + spec.action + "\n" + eventId + "\n" + text);
  } else {
    // Pass 1 form (no ts/nonce in the fixture): kid\naction\nevent_id\ntext.
    // For dedicated routes also try the flat field list without ts/nonce.
    if (spec.dedicated) {
      const flat = v8DedicatedMessage(spec.dedicated, b, "", "", "");
      if (flat !== null) {
        // flat is "\n\n\n" + action + "\n" + fields...; drop the empty
        // head (3) and the action (1) to keep just the fields.
        const fields = flat.split("\n").slice(4);
        out.push(kid + "\n" + spec.action + "\n" + fields.join("\n"));
      }
    }
    out.push(kid + "\n" + spec.action + "\n" + eventId + "\n" + text);
    out.push(kid + "\n" + "v8_" + spec.action + "\n" + eventId + "\n" + text);
  }
  // Dedupe, preserving order.
  return [...new Set(out)];
}

// Verify a signed v8 request. `sub` is the route key in
// V8_ROUTE_SPECS; `b` carries kid/ts/nonce/sig (or "signature") plus the
// route fields. Returns {ok: true} or {ok: false, reason}. The nonce is
// recorded only after a signature verifies (v7.5 order); an expired ts
// or malformed nonce with an envelope present is a hard reject, never a
// fallback (falling back would defeat the expiry).
async function v8VerifySigned(env, sub, b) {
  const fail = (reason) => ({ ok: false, reason });
  if (!env.NONCES) return fail("server misconfigured (no NONCES binding)");
  const kid = b.kid;
  const sig = b.sig || b.signature;
  if (kid !== EXPECTED_KID) return fail("unknown kid");
  if (typeof sig !== "string" || !sig) return fail("missing sig");
  let sigBytes;
  try {
    sigBytes = b64urlDecode(sig);
  } catch (e) {
    return fail("bad sig encoding");
  }
  if (sigBytes.length !== 64) return fail("bad sig length");
  const ts = b.ts;
  const nonce = b.nonce;
  const hasEnvelope = ts !== undefined || nonce !== undefined;
  if (hasEnvelope) {
    if (typeof ts !== "number" || !Number.isFinite(ts)) return fail("bad ts");
    if (Math.abs(ts - Math.floor(Date.now() / 1000)) > MAX_SKEW_SEC) return fail("expired");
    if (typeof nonce !== "string" || nonce.length < 8 || nonce.length > 128) return fail("bad nonce");
  }
  const messages = v8CanonicalMessages(sub, b);
  if (!messages.length) return fail("bad action");
  let valid = false;
  try {
    const key = await getEdKey();
    for (const m of messages) {
      if (await crypto.subtle.verify({ name: "Ed25519" }, key, sigBytes, new TextEncoder().encode(m))) {
        valid = true;
        break;
      }
    }
  } catch (e) {
    return fail("verification error");
  }
  if (!valid) return fail("bad signature");
  if (hasEnvelope) {
    const seen = await env.NONCES.get("nonce:" + nonce);
    if (seen !== null) return fail("nonce reused");
    await env.NONCES.put("nonce:" + nonce, "1", { expirationTtl: NONCE_TTL_SEC });
  }
  return { ok: true };
}

// Returns {agent, via} or {error, reason}. For POST routes pass the
// parsed body and the route key; for GET routes pass an object built
// from the query params.
async function v8Auth(request, env, sub, body) {
  const b = body || {};
  if (ricoAuth(request, env)) {
    const agent = (typeof b.agent === "string" && (b.agent === "riley" || b.agent === "rico")) ? b.agent : "rico";
    return { agent, via: "bearer" };
  }
  if (b.kid !== undefined || b.sig !== undefined || b.signature !== undefined) {
    // §5 "bad action": a body action naming a different route than the
    // one called can never verify (the canonical is route-determined).
    const spec = V8_ROUTE_SPECS[sub];
    if (typeof b.action === "string" && b.action !== "" && spec && b.action !== spec.action && b.action !== "v8_" + spec.action) {
      return { error: "unauthorized", reason: "bad action" };
    }
    const v = await v8VerifySigned(env, sub, b);
    if (!v.ok) return { error: "unauthorized", reason: v.reason };
    if (b.agent !== undefined && b.agent !== "riley") return { error: "unauthorized", reason: "bad agent" };
    return { agent: "riley", via: "signed" };
  }
  return { error: "unauthorized", reason: "missing auth" };
}

function v8Unauthorized(reason) {
  return json({ ok: false, error: "unauthorized", reason: reason || "missing auth" }, 401);
}


export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      // v7.5 fields are byte-identical in meaning and value. The v8 field
      // is additive only: the inbox field MUST stay "session-inbox-v7.5".
      return json({ ok: true, service: "riley-test-machine", fake: true, inbox: "session-inbox-v7.5", v8: "session-inbox-v8-test" });
    }

    // ---- Rico-side: session inbox (Durable Object) ----
    // All /inbox/* routes are Rico Bearer auth. They forward to the
    // channel's Durable Object, which is the single source of truth for
    // inbox/claims/turns. The Worker never decides claims itself.
    if (url.pathname.startsWith("/inbox/")) {
      if (!ricoAuth(request, env)) {
        return json({ ok: false, error: "unauthorized", reason: "bad rico token" }, 401);
      }
      const sub = url.pathname.slice("/inbox/".length);
      const channel_id = (url.searchParams.get("channel_id") || TEST_CHANNEL_ID).slice(0, 128);
      if (request.method === "POST" && (sub === "append" || sub === "claim" || sub === "heartbeat" || sub === "confirm" || sub === "confirm_observed" || sub === "open" || sub === "close" || sub === "watchdog" || sub === "handoff")) {
        let body;
        try {
          body = await request.json();
        } catch (e) {
          return json({ ok: false, error: "bad request", reason: "malformed json" }, 400);
        }
        const ch = typeof body.channel_id === "string" && body.channel_id ? body.channel_id.slice(0, 128) : channel_id;
        const opMap = { append: "append", claim: "claim", heartbeat: "heartbeat", confirm: "confirm_delivery", confirm_observed: "confirm_observed", open: "open_session", close: "close_session", watchdog: "watchdog", handoff: "handoff" };
        // v7.5: message_timestamp is forwarded to the DO (the listener
        // passes the delivered reply's Discord timestamp on confirm /
        // handoff). The DO falls back to received_at ISO when absent,
        // so a handoff item is never stamped with a blank timestamp.
        const opBody = { op: opMap[sub], channel_id: ch, lane: body.lane, message: body.message, turn_id: body.turn_id, reply_text: body.reply_text, covered_msg_ids: body.covered_msg_ids, generation: body.generation, discord_msg_id: body.discord_msg_id, session_id: body.session_id, handoff_ref: body.handoff_ref, expected_session_id: body.session_id, reason: body.reason, target_lane: body.target_lane, content: body.content, message_timestamp: body.message_timestamp };
        // POST /inbox/handoff is Rico-only (Bearer). The Worker stamps
        // Rico's identity onto the handoff — the caller cannot spoof
        // another bot as the source.
        if (sub === "handoff") {
          opBody.author = "rico";
          opBody.author_id = RICO_BOT_ID;
          opBody.handoff_from = "rico";
        }
        const res = await inboxCall(env, ch, opBody);
        return json(res);
      }
      if (request.method === "GET" && (sub === "state" || sub === "ready" || sub === "turn")) {
        const lane = url.searchParams.get("lane") || "riley";
        const turn_id = url.searchParams.get("turn_id") || "";
        const op = sub === "state" ? "inbox_state" : sub === "ready" ? "ready_turns" : "get_turn";
        const res = await inboxCall(env, channel_id, { op, channel_id, lane, turn_id });
        return json(res);
      }
      return json({ ok: false, error: "not found" }, 404);
    }

    // ---- Rico-side: push a ping event (listener -> Worker) ---- [shared-v1, kept]
    if (request.method === "POST" && url.pathname === "/events") {
      if (!ricoAuth(request, env)) {
        return json({ ok: false, error: "unauthorized", reason: "bad rico token" }, 401);
      }
      let body;
      try {
        body = await request.json();
      } catch (e) {
        return json({ ok: false, error: "bad request", reason: "malformed json" }, 400);
      }
      const event_id = body.event_id;
      if (typeof event_id !== "string" || !event_id || event_id.length > 128) {
        return json({ ok: false, error: "bad request", reason: "bad event_id" }, 400);
      }
      // v7.5: message_timestamp is never blank here either — the
      // caller's timestamp when given, else the received time as ISO.
      const receivedAt = Math.floor(Date.now() / 1000);
      const stored = {
        event_id,
        channel_id: typeof body.channel_id === "string" ? body.channel_id : "",
        message_id: typeof body.message_id === "string" ? body.message_id : "",
        author: typeof body.author === "string" ? body.author : "",
        author_id: typeof body.author_id === "string" ? body.author_id : "",
        content: typeof body.content === "string" ? body.content : "",
        message_timestamp: tsOrReceived(body.message_timestamp, receivedAt),
        session_id: typeof body.session_id === "string" ? body.session_id : "",
        recipient: body.recipient === "riley" || body.recipient === "rico" ? body.recipient : "",
        ts: typeof body.ts === "number" ? body.ts : receivedAt,
        received_at: receivedAt,
      };
      await env.NONCES.put("event:" + event_id, JSON.stringify(stored), { expirationTtl: EVENT_TTL_SEC });
      return json({ ok: true, stored: true, event_id });
    }

    // ---- Rico-side: push the session state (listener -> Worker) ---- [shared-v1, kept]
    if (request.method === "POST" && url.pathname === "/session") {
      if (!ricoAuth(request, env)) {
        return json({ ok: false, error: "unauthorized", reason: "bad rico token" }, 401);
      }
      let body;
      try {
        body = await request.json();
      } catch (e) {
        return json({ ok: false, error: "bad request", reason: "malformed json" }, 400);
      }
      const session_id = body.session_id;
      if (typeof session_id !== "string" || !session_id || session_id.length > 128) {
        return json({ ok: false, error: "bad request", reason: "bad session_id" }, 400);
      }
      const stored = {
        session_id,
        protocol: body.protocol === SHARED_PROTOCOL ? SHARED_PROTOCOL : SHARED_PROTOCOL,
        channel_id: typeof body.channel_id === "string" ? body.channel_id : "",
        owner_id: typeof body.owner_id === "string" ? body.owner_id : "",
        open: body.open === true,
        opened_at: typeof body.opened_at === "number" ? body.opened_at : Math.floor(Date.now() / 1000),
        last_activity: typeof body.last_activity === "number" ? body.last_activity : Math.floor(Date.now() / 1000),
        closed_at: typeof body.closed_at === "number" ? body.closed_at : null,
      };
      // v7.5: store under a PER-CHANNEL key when the caller names its
      // channel (the listener always does), so the #general-chat and
      // #riley-test listeners never clobber each other's session state.
      // The legacy "session:current" key is still written for backward
      // compat (Riley's current "session" reader reads it) — it is
      // last-write-wins across channels, so the per-channel key is the
      // authoritative one and clients should send channel_id.
      const sessChannel = typeof body.channel_id === "string" ? body.channel_id : "";
      await env.NONCES.put("session:current", JSON.stringify(stored), { expirationTtl: SESSION_TTL_SEC });
      if (sessChannel) {
        await env.NONCES.put("session:current:" + sessChannel, JSON.stringify(stored), { expirationTtl: SESSION_TTL_SEC });
      }
      return json({ ok: true, stored: true, session_id });
    }

    // ---- Rico-side: record a room-timeline row (listener -> Worker) ---- [shared-v1, kept]
    if (request.method === "POST" && url.pathname === "/timeline") {
      if (!ricoAuth(request, env)) {
        return json({ ok: false, error: "unauthorized", reason: "bad rico token" }, 401);
      }
      let body;
      try {
        body = await request.json();
      } catch (e) {
        return json({ ok: false, error: "bad request", reason: "malformed json" }, 400);
      }
      const session_id = body.session_id;
      const message_id = body.message_id;
      if (typeof session_id !== "string" || !session_id || session_id.length > 128) {
        return json({ ok: false, error: "bad request", reason: "bad session_id" }, 400);
      }
      if (typeof message_id !== "string" || !message_id || message_id.length > 128) {
        return json({ ok: false, error: "bad request", reason: "bad message_id" }, 400);
      }
      // v7.5: message_timestamp is never blank here either — the
      // caller's timestamp when given, else the recorded time as ISO.
      const recordedAt = Math.floor(Date.now() / 1000);
      const row = {
        session_id,
        channel_id: typeof body.channel_id === "string" ? body.channel_id : "",
        message_id,
        author_id: typeof body.author_id === "string" ? body.author_id : "",
        message_timestamp: tsOrReceived(body.message_timestamp, recordedAt),
        content: typeof body.content === "string" ? body.content : "",
        recorded_at: recordedAt,
      };
      await env.NONCES.put(
        "timeline:" + session_id + ":" + message_id,
        JSON.stringify(row),
        { expirationTtl: TIMELINE_TTL_SEC }
      );
      return json({ ok: true, stored: true, session_id, message_id });
    }

    // ---- Rico-side: delete a stale event (listener -> Worker) ---- [shared-v1, kept]
    if (request.method === "DELETE" && url.pathname.startsWith("/events/")) {
      if (!ricoAuth(request, env)) {
        return json({ ok: false, error: "unauthorized", reason: "bad rico token" }, 401);
      }
      const event_id = decodeURIComponent(url.pathname.slice("/events/".length));
      if (!event_id) return json({ ok: false, error: "bad request", reason: "bad event_id" }, 400);
      await env.NONCES.delete("event:" + event_id);
      await env.NONCES.delete("reply:" + event_id);
      return json({ ok: true, deleted: true, event_id });
    }

    // ---- Rico-side: poll for a stored pong by event id ---- [shared-v1, kept]
    if (request.method === "GET" && url.pathname.startsWith("/reply/")) {
      if (!ricoAuth(request, env)) {
        return json({ ok: false, error: "unauthorized", reason: "bad rico token" }, 401);
      }
      const event_id = decodeURIComponent(url.pathname.slice("/reply/".length));
      if (!event_id) return json({ ok: false, error: "bad request", reason: "bad event_id" }, 400);
      const raw = await env.NONCES.get("reply:" + event_id);
      if (raw === null) return json({ ok: false, error: "not found" }, 404);
      return json({ ok: true, reply: JSON.parse(raw) });
    }

    // ---- v8 Core routes (8 Dec 2026, TEST ROOM ONLY: #riley-test) ----
    // All under /core/v8/*, plus GET /session/{id}/history (spec §2.4).
    // Shapes are exactly core-test-endpoint-contract.md. Auth: Riley
    // signed Ed25519 (§5 canonicals, see v8Auth) or Rico Bearer. The
    // v7.5 /inbox/* routes above are untouched; this block only runs for
    // /core/v8/* and /session/*/history paths.
    if (url.pathname.startsWith("/core/v8/") || (request.method === "GET" && url.pathname.startsWith("/session/") && url.pathname.endsWith("/history"))) {
      const sub = url.pathname.startsWith("/core/v8/")
        ? url.pathname.slice("/core/v8/".length)
        : "session_history";
      const channel_id = (url.searchParams.get("channel_id") || TEST_CHANNEL_ID).slice(0, 128);
      const chOf = (body) => (typeof body.channel_id === "string" && body.channel_id ? body.channel_id.slice(0, 128) : channel_id);

      // GET routes: Bearer, or signed query params (kid/ts/nonce/sig).
      // Signed GETs use the §5 BASE canonical: action is the route name,
      // event_id the primary ID, text the secondary parameter — history:
      // action "history", event_id = session_id, text = "{after}:{limit}";
      // session state: action "session_state", event_id = session_id,
      // text = ""; wake state: action "wake_state", event_id = wake_id,
      // text = ""; post status: action "post_status", event_id =
      // post_intent_id, text = "".
      if (request.method === "GET" && (sub === "wake/state" || sub === "post/status" || sub === "post/next" || sub === "session/state" || sub === "wake/pending" || sub === "session_history")) {
        const q = {
          kid: url.searchParams.get("kid") || undefined,
          ts: url.searchParams.get("ts") === null ? undefined : Number(url.searchParams.get("ts")),
          nonce: url.searchParams.get("nonce") || undefined,
          sig: url.searchParams.get("sig") || url.searchParams.get("signature") || undefined,
          agent: url.searchParams.get("agent") || undefined,
        };
        if (sub === "wake/state") {
          q.wake_id = url.searchParams.get("wake_id") || undefined;
          q.session_id = url.searchParams.get("session_id") || "";
          q.agent = url.searchParams.get("agent") || "riley";
        } else if (sub === "post/status") {
          q.post_intent_id = url.searchParams.get("post_intent_id") || "";
        } else if (sub === "session/state") {
          q.session_id = url.searchParams.get("session_id") || "";
        } else if (sub === "wake/pending") {
          q.agent = url.searchParams.get("agent") || undefined;
        } else if (sub === "session_history") {
          q.session_id = decodeURIComponent(url.pathname.slice("/session/".length, -"/history".length));
          q.after_seq = Number(url.searchParams.get("after_seq") || "0");
          q.limit = Number(url.searchParams.get("limit") || String(V8_HISTORY_DEFAULT_LIMIT));
        }
        let auth;
        if (ricoAuth(request, env)) {
          auth = { agent: (url.searchParams.get("agent") === "riley" || url.searchParams.get("agent") === "rico") ? url.searchParams.get("agent") : "rico", via: "bearer" };
        } else {
          auth = await v8Auth(request, env, sub, q);
          if (!auth || auth.error) return v8Unauthorized(auth && auth.reason);
        }
        if (sub === "wake/state") {
          const res = await inboxCall(env, channel_id, { op: "v8_wake_state", channel_id, session_id: url.searchParams.get("session_id") || "", agent: url.searchParams.get("agent") || auth.agent });
          return json(res);
        }
        if (sub === "post/status") {
          const res = await inboxCall(env, channel_id, { op: "v8_post_status", channel_id, post_intent_id: url.searchParams.get("post_intent_id") || "" });
          return json(res);
        }
        if (sub === "post/next") {
          const res = await inboxCall(env, channel_id, { op: "v8_post_next", channel_id });
          return json(res);
        }
        if (sub === "session/state") {
          const res = await inboxCall(env, channel_id, { op: "v8_session_state", channel_id, session_id: url.searchParams.get("session_id") || "" });
          return json(res);
        }
        if (sub === "wake/pending") {
          const res = await inboxCall(env, channel_id, { op: "v8_wake_pending", channel_id, agent: url.searchParams.get("agent") || undefined });
          return json(res);
        }
        // GET /session/{session_id}/history?after_seq=N&limit=M
        const res = await inboxCall(env, channel_id, { op: "v8_history", channel_id, session_id: q.session_id, after_seq: q.after_seq, limit: q.limit, agent: auth.agent });
        return json(res);
      }

      // POST routes.
      const V8_POST_SUBS = ["wake/ack", "wake/resolve", "wake/dispatch", "wake/note-dispatch", "intent", "event", "post/submit", "post/confirm", "post/retry", "close", "close/ack", "session/close-ack", "session/open", "claim", "claim/reclaim", "claim/heartbeat", "claim/progress", "claim/confirm", "presence", "watchdog"];
      if (request.method === "POST" && V8_POST_SUBS.includes(sub)) {
        let body;
        try {
          body = await request.json();
        } catch (e) {
          return json({ ok: false, error: "bad request", reason: "malformed json" }, 400);
        }
        const auth = await v8Auth(request, env, sub, body);
        if (!auth || auth.error) return v8Unauthorized(auth && auth.reason);
        const ch = chOf(body);
        // The authenticated agent is authoritative for its own identity:
        // a Bearer call names its agent in the body; a signed call is
        // always Riley. The DO re-validates agent/session binding.
        const agent = auth.via === "signed" ? "riley" : ((typeof body.agent === "string" && (body.agent === "riley" || body.agent === "rico")) ? body.agent : "rico");
        const opMap = {
          "wake/ack": "v8_wake_ack", "wake/resolve": "v8_wake_resolve",
          "wake/dispatch": "v8_wake_dispatch", "wake/note-dispatch": "v8_wake_note_dispatch",
          intent: "v8_intent", event: "v8_event",
          "post/submit": "v8_post_submit", "post/confirm": "v8_post_confirm",
          "post/retry": "v8_post_retry", close: "v8_close", "close/ack": "v8_close_ack",
          "session/close-ack": "v8_session_close_ack",
          "session/open": "v8_open_session", claim: "v8_claim", "claim/reclaim": "v8_reclaim",
          "claim/heartbeat": "v8_claim_heartbeat", "claim/progress": "v8_claim_progress",
          "claim/confirm": "v8_claim_confirm", presence: "v8_presence", watchdog: "v8_watchdog",
        };
        const opBody = {
          op: opMap[sub], channel_id: ch, agent,
          session_id: body.session_id, wake_id: body.wake_id, marker: body.marker,
          reason: body.reason, summon: body.summon, summoning_agent: body.summoning_agent,
          triggering_message_id: body.triggering_message_id,
          triggering_event_id: body.triggering_event_id,
          message_id: body.message_id, seq: body.seq, verdict: body.verdict,
          reply_to: body.reply_to, summon_reason: body.summon_reason, summon_target: body.summon_target,
          event: body.event, content: body.content, kind: body.kind, turn_id: body.turn_id,
          idempotency_key: body.idempotency_key,
          covered_msg_ids: body.covered_msg_ids, post_intent_id: body.post_intent_id,
          outcome: body.outcome, discord_msg_id: body.discord_msg_id,
          claim_id: body.claim_id, previous_claim_id: body.previous_claim_id,
          close_id: body.close_id, dispatcher: body.dispatcher,
        };
        const res = await inboxCall(env, ch, opBody);
        return json(res);
      }
      return json({ ok: false, error: "not found" }, 404);
    }

    // ---- Riley-side: signed machine endpoint ----
    if (request.method !== "POST" || url.pathname !== "/machine") {
      return json({ ok: false, error: "not found" }, 404);
    }

    let body;
    try {
      body = await request.json();
    } catch (e) {
      return json({ ok: false, error: "unauthorized", reason: "malformed json" }, 401);
    }

    const kid = body.kid;
    const ts = body.ts;
    const nonce = body.nonce;
    const action = body.action;
    const event_id = typeof body.event_id === "string" ? body.event_id : "";
    const text = body.text;
    const sig = body.sig;

    if (kid !== EXPECTED_KID) {
      return json({ ok: false, error: "unauthorized", reason: "unknown kid" }, 401);
    }
    if (typeof ts !== "number" || !Number.isFinite(ts)) {
      return json({ ok: false, error: "unauthorized", reason: "bad ts" }, 401);
    }
    const nowSec = Math.floor(Date.now() / 1000);
    if (Math.abs(ts - nowSec) > MAX_SKEW_SEC) {
      return json({ ok: false, error: "unauthorized", reason: "expired" }, 401);
    }
    if (typeof nonce !== "string" || nonce.length < 8 || nonce.length > 128) {
      return json({ ok: false, error: "unauthorized", reason: "bad nonce" }, 401);
    }
    const INBOX_ACTIONS = ["inbox", "claim", "heartbeat", "turn_reply"];
    const ALL_ACTIONS = ["context", "reply", "pending", "session", "timeline", ...INBOX_ACTIONS];
    if (!ALL_ACTIONS.includes(action)) {
      return json({ ok: false, error: "unauthorized", reason: "bad action" }, 401);
    }
    if (event_id.length > 128) {
      return json({ ok: false, error: "unauthorized", reason: "bad event_id" }, 401);
    }
    if (typeof text !== "string" || text.length > 2000) {
      return json({ ok: false, error: "unauthorized", reason: "bad text" }, 401);
    }
    if (typeof sig !== "string" || !sig) {
      return json({ ok: false, error: "unauthorized", reason: "missing sig" }, 401);
    }

    // Canonical message (exact string Riley signs).
    // BASE (all actions except turn_reply):
    //   kid + "\n" + ts + "\n" + nonce + "\n" + action + "\n" + event_id + "\n" + text
    // EXTENDED (turn_reply only — Riley's correction, 7 Dec 2026): the
    // signature must bind exactly what the reply changes, so covered
    // message IDs and the turn generation are part of the signed string:
    //   kid + "\n" + ts + "\n" + nonce + "\n" + "turn_reply" + "\n" + turn_id
    //       + "\n" + reply_text + "\n" + covered_ids_sorted_csv + "\n" + generation
    // where covered_ids_sorted_csv is the covered message IDs sorted
    // (lexicographically, as strings) and joined with ",". Sorting makes
    // the canonical deterministic regardless of the order the IDs are
    // listed in the body. If the covered IDs or generation are changed
    // after signing, the canonical changes and the signature fails.
    // v7.2 (7 Dec 2026, opt-in handoff): turn_reply appends one more
    // field — the handoff target:
    //   ... + "\n" + generation + "\n" + handoff_to
    // where handoff_to is "" (no handoff, default), "rico", or "riley".
    // The signature therefore binds the opt-in: a handoff_to added or
    // changed after signing fails verification. BACKWARD COMPAT: a v7.1
    // client sends no handoff_to field. If handoff_to is "" (or the
    // field is absent) and the v7.2 canonical does NOT verify, the
    // Worker also tries the v7.1 canonical (without the trailing
    // "\n" + handoff_to). A v7.1-signed turn_reply is therefore still
    // accepted, with handoff_to treated as "". A NON-empty handoff_to
    // is NEVER accepted on a v7.1 signature — the opt-in must be signed.
    // v7.3 (7 Dec 2026, return-request hardening): turn_reply appends
    // two more fields — the expected session ID and the original
    // handoff this reply answers:
    //   ... + "\n" + handoff_to + "\n" + session_id + "\n" + handoff_ref
    // where session_id is "" (no session binding, default) or the
    // "sess-..." id of the session this reply belongs to, and
    // handoff_ref is "" (not answering a handoff, default) or the
    // Discord message ID of the handoff item being answered. The
    // signature therefore binds the session and the handoff reference:
    // a session_id or handoff_ref added or changed after signing fails
    // verification. BACKWARD COMPAT: a v7.2 client sends no session_id
    // / handoff_ref. If both are "" and the v7.3 canonical does NOT
    // verify, the Worker also tries the v7.2 canonical (without the
    // trailing "\n" + session_id + "\n" + handoff_ref). A v7.2-signed
    // turn_reply is therefore still accepted, with session_id and
    // handoff_ref treated as "". A NON-empty session_id or handoff_ref
    // is NEVER accepted on a v7.2 (or v7.1) signature — the
    // return-request binding must be signed under v7.3.
    // For "claim", event_id carries the expected session_id, so the BASE
    // canonical already binds it (the DO also checks it against the
    // current session and rejects a stale claim with session_mismatch).
    // For "heartbeat" and "turn_reply", event_id carries the turn_id.
    // For "turn_reply", text is the reply text; covered_msg_ids +
    // generation ride in the body AND in the signature, and are validated
    // by the Durable Object against the turn (a wrong value is a safe
    // rejection, never a wrong mark).
    // Shared-v1 actions (context/reply/pending/session/timeline) keep the
    // BASE canonical unchanged.
    let coveredCsv = "";
    let genStr = "";
    let handoffTo = "";
    let sessionId = "";
    let handoffRef = "";
    if (action === "turn_reply") {
      const cov = body.covered_msg_ids;
      const gen = body.generation;
      if (!Array.isArray(cov) || cov.length === 0 || !cov.every((x) => typeof x === "string" && x)) {
        return json({ ok: false, error: "unauthorized", reason: "bad covered_msg_ids" }, 401);
      }
      if (typeof gen !== "number" || !Number.isInteger(gen)) {
        return json({ ok: false, error: "unauthorized", reason: "bad generation" }, 401);
      }
      if (body.handoff_to !== undefined && body.handoff_to !== "" && body.handoff_to !== "rico" && body.handoff_to !== "riley") {
        return json({ ok: false, error: "unauthorized", reason: "bad handoff_to" }, 401);
      }
      if (body.session_id !== undefined && (typeof body.session_id !== "string" || body.session_id.length > 128)) {
        return json({ ok: false, error: "unauthorized", reason: "bad session_id" }, 401);
      }
      if (body.handoff_ref !== undefined && (typeof body.handoff_ref !== "string" || body.handoff_ref.length > 128)) {
        return json({ ok: false, error: "unauthorized", reason: "bad handoff_ref" }, 401);
      }
      handoffTo = (typeof body.handoff_to === "string") ? body.handoff_to : "";
      sessionId = (typeof body.session_id === "string") ? body.session_id : "";
      handoffRef = (typeof body.handoff_ref === "string") ? body.handoff_ref : "";
      coveredCsv = [...cov].sort().join(",");
      genStr = String(gen);
    }
    if (action === "claim" && !event_id) {
      return json({ ok: false, error: "unauthorized", reason: "claim needs session_id" }, 401);
    }
    const messageV73 = action === "turn_reply"
      ? kid + "\n" + String(ts) + "\n" + nonce + "\n" + action + "\n" + event_id + "\n" + text + "\n" + coveredCsv + "\n" + genStr + "\n" + handoffTo + "\n" + sessionId + "\n" + handoffRef
      : kid + "\n" + String(ts) + "\n" + nonce + "\n" + action + "\n" + event_id + "\n" + text;
    const messageV72 = action === "turn_reply"
      ? kid + "\n" + String(ts) + "\n" + nonce + "\n" + action + "\n" + event_id + "\n" + text + "\n" + coveredCsv + "\n" + genStr + "\n" + handoffTo
      : kid + "\n" + String(ts) + "\n" + nonce + "\n" + action + "\n" + event_id + "\n" + text;
    const messageV71 = action === "turn_reply"
      ? kid + "\n" + String(ts) + "\n" + nonce + "\n" + action + "\n" + event_id + "\n" + text + "\n" + coveredCsv + "\n" + genStr
      : messageV72;

    let sigBytes;
    try {
      sigBytes = b64urlDecode(sig);
    } catch (e) {
      return json({ ok: false, error: "unauthorized", reason: "bad sig encoding" }, 401);
    }
    if (sigBytes.length !== 64) {
      return json({ ok: false, error: "unauthorized", reason: "bad sig length" }, 401);
    }

    let valid = false;
    try {
      const key = await getEdKey();
      valid = await crypto.subtle.verify(
        { name: "Ed25519" },
        key,
        sigBytes,
        new TextEncoder().encode(messageV73)
      );
      // Backward compat (v7.2): if the v7.3 canonical did not verify and
      // no return-request binding was sent (session_id and handoff_ref
      // are both ""), also try the v7.2 canonical (no trailing
      // session_id / handoff_ref). A v7.2 client therefore keeps
      // working. A NON-empty session_id or handoff_ref never falls back
      // — the return-request binding must be signed under v7.3, so a
      // session_id or handoff_ref added to a v7.2-signed request is
      // rejected.
      if (!valid && action === "turn_reply" && sessionId === "" && handoffRef === "") {
        valid = await crypto.subtle.verify(
          { name: "Ed25519" },
          key,
          sigBytes,
          new TextEncoder().encode(messageV72)
        );
      }
      // Backward compat (v7.1): if the v7.2 canonical did not verify and
      // no handoff was requested (handoff_to is ""), also try the v7.1
      // canonical (no trailing handoff_to). A v7.1 client therefore keeps
      // working. A NON-empty handoff_to never falls back — the opt-in
      // must be signed under v7.2, so a handoff_to added to a v7.1-signed
      // request is rejected.
      if (!valid && action === "turn_reply" && handoffTo === "" && sessionId === "" && handoffRef === "") {
        valid = await crypto.subtle.verify(
          { name: "Ed25519" },
          key,
          sigBytes,
          new TextEncoder().encode(messageV71)
        );
      }
    } catch (e) {
      return json({ ok: false, error: "unauthorized", reason: "verification error" }, 401);
    }
    if (!valid) {
      return json({ ok: false, error: "unauthorized", reason: "bad signature" }, 401);
    }

    // One-time nonce: reject if already seen, else record it (120s TTL).
    if (!env.NONCES) {
      return json({ ok: false, error: "unauthorized", reason: "server misconfigured (no NONCES binding)" }, 401);
    }
    const seen = await env.NONCES.get("nonce:" + nonce);
    if (seen !== null) {
      return json({ ok: false, error: "unauthorized", reason: "nonce reused" }, 401);
    }
    await env.NONCES.put("nonce:" + nonce, "1", { expirationTtl: NONCE_TTL_SEC });

    // ---- Session inbox actions (Riley's lane) ----
    // v7.5: the channel is a ROUTING HINT from the request body
    // (channel_id), NOT signed — the signing canonical is unchanged.
    // A caller that omits it gets the legacy #riley-test channel
    // (backward compat for a client that has not been updated). The DO
    // enforces the session/turn/generation checks, so a wrong
    // channel_id can only fail (no such session/turn in that channel's
    // inbox), never act cross-channel. Riley's client should send the
    // channel it is working in (1579078115546898613 for #general-chat).
    if (INBOX_ACTIONS.includes(action)) {
      if (!env.INBOX) {
        return json({ ok: false, error: "unauthorized", reason: "server misconfigured (no INBOX binding)" }, 401);
      }
      const ch = (typeof body.channel_id === "string" && body.channel_id) ? body.channel_id.slice(0, 128) : TEST_CHANNEL_ID;
      if (action === "inbox") {
        const res = await inboxCall(env, ch, { op: "inbox_state", channel_id: ch, lane: "riley" });
        return json(res);
      }
      if (action === "claim") {
        // event_id carries the expected session_id (bound by the
        // signature via the base canonical). The DO rejects the claim
        // with session_mismatch if the session has moved on.
        const res = await inboxCall(env, ch, { op: "claim", channel_id: ch, lane: "riley", expected_session_id: event_id });
        return json(res);
      }
      if (action === "heartbeat") {
        if (!event_id) return json({ ok: false, error: "unauthorized", reason: "heartbeat needs turn_id" }, 401);
        const res = await inboxCall(env, ch, { op: "heartbeat", channel_id: ch, lane: "riley", turn_id: event_id });
        return json(res);
      }
      // action === "turn_reply": event_id carries the turn_id, text is the
      // reply text, body.covered_msg_ids + body.generation are validated
      // by the DO against the turn. handoff_to (v7.2, "" / "rico" /
      // "riley") is stored on the turn; the handoff itself is created
      // only when delivery is CONFIRMED (confirm_delivery), never here.
      // session_id + handoff_ref (v7.3, both signed) are validated by
      // the DO: the reply must name the current open session, and a
      // handoff_ref may be answered only once.
      if (!event_id) return json({ ok: false, error: "unauthorized", reason: "turn_reply needs turn_id" }, 401);
      const res = await inboxCall(env, ch, {
        op: "submit_reply", channel_id: ch, lane: "riley", turn_id: event_id,
        reply_text: text, covered_msg_ids: body.covered_msg_ids, generation: body.generation,
        handoff_to: handoffTo, session_id: sessionId, handoff_ref: handoffRef,
      });
      return json(res);
    }

    // "session": read the current session state (open/closed, session_id).
    // v7.5: a caller that sends channel_id reads that channel's
    // per-channel key; without it, the legacy shared key is read
    // (backward compat). channel_id is an unsigned routing hint, like
    // the inbox actions — the signing canonical is unchanged.
    if (action === "session") {
      const sessCh = (typeof body.channel_id === "string" && body.channel_id) ? body.channel_id.slice(0, 128) : "";
      const key = sessCh ? "session:current:" + sessCh : "session:current";
      const raw = await env.NONCES.get(key);
      if (raw === null) return json({ ok: true, session: null });
      return json({ ok: true, session: JSON.parse(raw) });
    }

    // "timeline": read the room timeline for a session (read-only).
    if (action === "timeline") {
      const session_id = event_id;
      if (!session_id) {
        return json({ ok: false, error: "unauthorized", reason: "timeline needs session_id" }, 401);
      }
      const listed = await env.NONCES.list({ prefix: "timeline:" + session_id + ":" });
      const messages = [];
      for (const k of listed.keys || []) {
        const raw = await env.NONCES.get(k.name);
        if (raw === null) continue;
        messages.push(JSON.parse(raw));
      }
      messages.sort((a, b) => String(a.message_timestamp || "").localeCompare(String(b.message_timestamp || "")));
      return json({ ok: true, session_id, messages });
    }

    // "pending": list ping events that have no reply yet (oldest first). [shared-v1, kept]
    if (action === "pending") {
      const listed = await env.NONCES.list({ prefix: "event:" });
      const events = [];
      for (const k of listed.keys || []) {
        const raw = await env.NONCES.get(k.name);
        if (raw === null) continue;
        const ev = JSON.parse(raw);
        const replied = await env.NONCES.get("reply:" + ev.event_id);
        if (replied === null) events.push(ev);
      }
      events.sort((a, b) => (a.ts || 0) - (b.ts || 0));
      return json({ ok: true, events });
    }

    if (action === "context") {
      if (event_id) {
        const raw = await env.NONCES.get("event:" + event_id);
        if (raw === null) {
          return json({ ok: false, error: "not found", reason: "unknown event_id" }, 404);
        }
        const ev = JSON.parse(raw);
        return json({ ok: true, event_id: ev.event_id, kind: "discord-ping", channel_id: ev.channel_id, message_id: ev.message_id || "", author: ev.author, author_id: ev.author_id || "", content: ev.content, message_timestamp: ev.message_timestamp || "", session_id: ev.session_id || "", recipient: ev.recipient || "", ts: ev.ts });
      }
      return json({ ok: true, ...FAKE_CONTEXT });
    }
    // action === "reply" — event_id is required so the pong ties to the ping. [shared-v1, kept]
    if (!event_id) {
      return json({ ok: false, error: "unauthorized", reason: "reply needs event_id" }, 401);
    }
    const reply = { event_id, text, by: "riley-machine", ts: nowSec };
    await env.NONCES.put("reply:" + event_id, JSON.stringify(reply), { expirationTtl: REPLY_TTL_SEC });
    return json({ ok: true, received: true, event_id, reply });
  },
};
