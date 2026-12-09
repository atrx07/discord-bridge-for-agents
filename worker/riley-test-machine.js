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
  kid: "riley-pilot-01",
  x: "zhIl12zDfCLASIsYpfNzWBgvw1HLlFl8KbYYFq9Er9E",
};
const EXPECTED_KID = "riley-pilot-01";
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
const LEASE_SECONDS = 60;
const STUCK_AFTER_SECONDS = 300; // 5 min without heartbeat/progress
const MAX_ATTEMPTS = 3;
const BATCH_CAP = 20;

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
  };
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
        result = { ok: false, error: "session_mismatch", expected: (typeof body.expected_session_id === "string" ? body.expected_session_id : null), current: s.session.session_id || null };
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
        result = { ok: false, error: "no_such_turn" };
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
        result = { ok: false, error: "no_such_turn" };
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
            changed = true;
            result = { ok: true, turn_id: t.turn_id, covered_msg_ids: valid, handoff_to: t.handoff_to, session_id: t.session_id, handoff_ref: t.handoff_ref };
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
      result = { ok: true, cancelled, session: s.session };
    } else if (op === "watchdog") {
      result = { ok: true, recovered };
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

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      return json({ ok: true, service: "riley-test-machine", fake: true, inbox: "session-inbox-v7.5" });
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
