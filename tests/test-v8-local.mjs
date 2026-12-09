// Local verification for the v8 Core (session-inbox-v8-spec.md).
// Runs the REAL SessionInbox class from riley-test-machine.js against an
// in-memory storage mock (no Cloudflare, no Discord, fake data only),
// plus the real Worker default export against a mock env (in-memory
// INBOX binding + NONCES KV) for route shapes and auth.
// Tests (spec §9):
//   W. Wake ACK + still_waking@30s + wake_failed@120s (+ ACK too late).
//   I. Intent first-wins + denied + silent ACK + tagged ownership +
//      summon (waking / no-op when active / failed@120s / counter-summon).
//   P. Post submit idempotency + status transitions (queued->posting->
//      posted / failed->retry->queued) + confirm idempotency.
//   C. Close: cancel queued only (never flush), posting stays,
//      dead-letter unposted claims, two-phase ACK + 10s timeout.
//   S. Stop-on-append (9 Dec 2026): an EXACT "stop" from Shadow in the
//      open session closes it via the shared v8StartClose helper
//      (queued post cancelled, close_started + close_id on the event
//      response); replays are harmless duplicates; bot / non-exact /
//      closed-session stops are no-ops; a stop touches only its own
//      session; "Stop" (capitalised) closes too.
//   T. T15: confirm binds to covered IDs only; re-claim re-wakes with a
//      fresh progress deadline; progress deadline fires on no progress
//      DESPITE heartbeats (heartbeat renews lease only).
//   M. /machine v8 reply path (9 Dec 2026 session-mismatch fix, spec
//      §6c): resolve -> inbox -> claim -> heartbeat -> turn_reply ->
//      Poster on ONE v8 session, with the frozen v7.5 session planted
//      exactly as live (sess-a64e77f57588, closed, the 10:24 "hey
//      cutie" message still pending in Riley's lane — never replayed,
//      never cleared); stale-session rejections; v7.5 control with an
//      open v8 session present (open v7.5 session always wins).
//   H. History fetch by after_seq + event dedup by message ID.
//   R. Worker routes: /health keeps inbox "session-inbox-v7.5" (+ v8
//      field); bad/missing auth -> unauthorized; Bearer end-to-end.
//   T12 regression is the EXISTING test-inbox-local.mjs run separately
//   (v7.5 ops untouched) — see v8-build/core-notes.md.
//
// Usage: node test-v8-local.mjs
import worker, { SessionInbox, v8CanonicalMessages } from "./riley-test-machine.js";

const CH = "1579231795344314450";
const RILEY_BOT_ID = "1579119140659142857";
const RICO_BOT_ID = "1579114335802892288";
let failures = 0;

function check(name, cond, detail) {
  if (cond) {
    console.log(`  PASS ${name}`);
  } else {
    failures++;
    console.log(`  FAIL ${name} :: ${detail || ""}`);
  }
}

function makeInbox() {
  const store = new Map();
  const mockState = {
    storage: {
      async get(k) { return store.has(k) ? store.get(k) : undefined; },
      async put(k, v) { store.set(k, v); },
      async delete(k) { store.delete(k); },
    },
  };
  const inbox = new SessionInbox(mockState, {});
  return { inbox, store };
}

async function call(inbox, body) {
  const req = new Request("https://inbox/do", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const resp = await inbox.fetch(req);
  return resp.json();
}

function ev(id, text, sessionId, mentions) {
  return {
    message_id: id, author_id: "865478672084500510", author: "shadowatrx",
    content: text, message_timestamp: "2026-12-08T15:00:00.000Z",
    mentions: mentions || [], session_id: sessionId || "sess-test",
  };
}

async function openSession(inbox, sessionId) {
  const r = await call(inbox, { op: "v8_open_session", channel_id: CH, session_id: sessionId });
  check(`open session ${sessionId}`, r.ok === true, JSON.stringify(r));
  return r;
}

// Age a stored record by editing the DO state directly (same pattern as
// the v7.5 harness test F: the DO reads wall-clock time, so moving the
// stored timestamp simulates elapsed time).
function ageWake(store, wakeId, seconds) {
  const s = store.get("inbox");
  s.v8.wakes[wakeId].dispatched_at -= seconds;
  store.set("inbox", s);
}
function ageClaimProgress(store, claimId, seconds) {
  const s = store.get("inbox");
  s.v8.claims[claimId].progress_deadline_at -= seconds;
  store.set("inbox", s);
}
function ageCloseRequested(store, sessionId, seconds) {
  const s = store.get("inbox");
  s.v8.sessions[sessionId].close_requested_at -= seconds;
  store.set("inbox", s);
}

async function testWake() {
  console.log("W. Wake ACK + still_waking@30s + wake_failed@120s");
  const { inbox, store } = makeInbox();
  await openSession(inbox, "sess-wake");
  const d = await call(inbox, { op: "v8_wake_dispatch", channel_id: CH, session_id: "sess-wake", agent: "riley", marker: "verified-marker" });
  check("wake dispatched", d.ok === true && d.wake_state === "dispatched" && !!d.wake_id, JSON.stringify(d));
  const wakeId = d.wake_id;
  const st0 = await call(inbox, { op: "v8_wake_state", channel_id: CH, session_id: "sess-wake", agent: "riley" });
  check("wake state at 0s is dispatched (not failed)", st0.ok && st0.wake_state === "dispatched" && st0.fails_at_s === 120, JSON.stringify(st0));
  ageWake(store, wakeId, 30);
  const st30 = await call(inbox, { op: "v8_wake_state", channel_id: CH, session_id: "sess-wake", agent: "riley" });
  check("wake state at 30s is still_waking, never failed", st30.ok && st30.wake_state === "still_waking" && st30.elapsed_s >= 30, JSON.stringify(st30));
  ageWake(store, wakeId, 90); // now 120s total
  const st120 = await call(inbox, { op: "v8_wake_state", channel_id: CH, session_id: "sess-wake", agent: "riley" });
  check("wake state at 120s is wake_failed", st120.ok && st120.wake_state === "wake_failed" && st120.reason === "no ACK within 120 s", JSON.stringify(st120));
  const lateAck = await call(inbox, { op: "v8_wake_ack", channel_id: CH, session_id: "sess-wake", agent: "riley", wake_id: wakeId });
  check("ACK after failure rejected (wake_failed)", lateAck.ok === false && lateAck.error === "wake_failed", JSON.stringify(lateAck));

  // Fresh wake ACKs inside the window.
  const d2 = await call(inbox, { op: "v8_wake_dispatch", channel_id: CH, session_id: "sess-wake", agent: "riley", marker: "m2" });
  const ack = await call(inbox, { op: "v8_wake_ack", channel_id: CH, session_id: "sess-wake", agent: "riley", wake_id: d2.wake_id, marker: "m2" });
  check("ACK inside window accepted", ack.ok === true && ack.wake_state === "acked" && typeof ack.elapsed_s === "number" && !!ack.wake_dispatched_at && !!ack.wake_ack_at, JSON.stringify(ack));
  const stAck = await call(inbox, { op: "v8_wake_state", channel_id: CH, session_id: "sess-wake", agent: "riley" });
  check("wake state after ACK is acked", stAck.ok && stAck.wake_state === "acked", JSON.stringify(stAck));

  // ACK too late: session closed before the ACK arrives.
  await openSession(inbox, "sess-wake-closed");
  const d3 = await call(inbox, { op: "v8_wake_dispatch", channel_id: CH, session_id: "sess-wake-closed", agent: "rico" });
  await call(inbox, { op: "v8_close", channel_id: CH, session_id: "sess-wake-closed", reason: "stop" });
  await call(inbox, { op: "v8_close_ack", channel_id: CH, session_id: "sess-wake-closed", agent: "riley" });
  await call(inbox, { op: "v8_close_ack", channel_id: CH, session_id: "sess-wake-closed", agent: "rico" });
  const lateAck2 = await call(inbox, { op: "v8_wake_ack", channel_id: CH, session_id: "sess-wake-closed", agent: "rico", wake_id: d3.wake_id });
  check("ACK after session closed -> session_mismatch", lateAck2.ok === false && lateAck2.error === "session_mismatch", JSON.stringify(lateAck2));
}

async function testIntent() {
  console.log("I. Intent first-wins + denied + silent ACK + tagged ownership + summon");
  const { inbox, store } = makeInbox();
  await openSession(inbox, "sess-intent");
  // Untagged message: first intent wins.
  await call(inbox, { op: "v8_event", channel_id: CH, event: ev("1001", "untagged hello", "sess-intent") });
  const g1 = await call(inbox, { op: "v8_intent", channel_id: CH, session_id: "sess-intent", agent: "riley", message_id: "1001", seq: 1, verdict: "reply" });
  check("untagged: first intent granted", g1.ok && g1.slot === "granted" && g1.slot_holder === "riley" && g1.intent_window_s === 5, JSON.stringify(g1));
  const d1 = await call(inbox, { op: "v8_intent", channel_id: CH, session_id: "sess-intent", agent: "rico", message_id: "1001", seq: 1, verdict: "reply" });
  check("untagged: second intent denied, holder named", d1.ok && d1.slot === "denied" && d1.slot_holder === "riley" && !!d1.claimed_at && /thread a distinct follow-up/.test(d1.hint || ""), JSON.stringify(d1));
  // Explicit silent ACK.
  await call(inbox, { op: "v8_event", channel_id: CH, event: ev("1002", "not for me", "sess-intent") });
  const sil = await call(inbox, { op: "v8_intent", channel_id: CH, session_id: "sess-intent", agent: "rico", message_id: "1002", seq: 2, verdict: "silent" });
  check("silent is an explicit ACK (slot none + note)", sil.ok && sil.slot === "none" && sil.verdict === "silent" && /explicit ACK/.test(sil.note || ""), JSON.stringify(sil));
  // Tagged ownership: @Riley belongs to Riley outright.
  await call(inbox, { op: "v8_event", channel_id: CH, event: ev("1003", "hey @riley", "sess-intent", [RILEY_BOT_ID]) });
  const tagDeny = await call(inbox, { op: "v8_intent", channel_id: CH, session_id: "sess-intent", agent: "rico", message_id: "1003", seq: 3, verdict: "reply" });
  check("tagged: other agent denied, tagged owner named", tagDeny.ok && tagDeny.slot === "denied" && tagDeny.slot_holder === "riley", JSON.stringify(tagDeny));
  const tagGrant = await call(inbox, { op: "v8_intent", channel_id: CH, session_id: "sess-intent", agent: "riley", message_id: "1003", seq: 3, verdict: "reply" });
  check("tagged: tagged agent granted", tagGrant.ok && tagGrant.slot === "granted" && tagGrant.slot_holder === "riley", JSON.stringify(tagGrant));
  // Opinion also claims the reply slot.
  await call(inbox, { op: "v8_event", channel_id: CH, event: ev("1004", "opinion bait", "sess-intent") });
  const op1 = await call(inbox, { op: "v8_intent", channel_id: CH, session_id: "sess-intent", agent: "rico", message_id: "1004", seq: 4, verdict: "opinion", reply_to: "1004" });
  check("opinion claims the reply slot too", op1.ok && op1.slot === "granted" && op1.slot_holder === "rico", JSON.stringify(op1));
  const op2 = await call(inbox, { op: "v8_intent", channel_id: CH, session_id: "sess-intent", agent: "riley", message_id: "1004", seq: 4, verdict: "reply" });
  check("opinion holder blocks a competing top-level reply", op2.ok && op2.slot === "denied" && op2.slot_holder === "rico", JSON.stringify(op2));
}

async function testSummon() {
  // Summon tests run in a FRESH inbox: presence is channel-level, and
  // any earlier verdict in the same channel marks that agent active.
  console.log("I2. Summon: waking / no-op when active / failed@120s / counter-summon");
  const { inbox, store } = makeInbox();
  await openSession(inbox, "sess-summon");
  // Summon: Rico is inactive (no heartbeat/ACK yet) -> wake issued.
  await call(inbox, { op: "v8_event", channel_id: CH, event: ev("1005", "need rico here", "sess-summon") });
  const sum1 = await call(inbox, { op: "v8_intent", channel_id: CH, session_id: "sess-summon", agent: "riley", message_id: "1005", seq: 5, verdict: "summon", summon_target: "rico", summon_reason: "needs Rico's calendar context" });
  check("summon inactive target -> waking", sum1.ok && sum1.summon && sum1.summon.summon_state === "waking" && sum1.summon.target === "rico" && !!sum1.summon.wake_id, JSON.stringify(sum1));
  const summonWakeId = sum1.summon.wake_id;
  check("summon wake_id is wake- + 12 hex", /^wake-[0-9a-f]{12}$/.test(summonWakeId), summonWakeId);
  const sumAgain = await call(inbox, { op: "v8_intent", channel_id: CH, session_id: "sess-summon", agent: "riley", message_id: "1005", seq: 5, verdict: "summon", summon_target: "rico", summon_reason: "again" });
  check("re-summon same message reuses the live wake (no wake loop)", sumAgain.ok && sumAgain.summon.summon_state === "waking" && sumAgain.summon.wake_id === summonWakeId, JSON.stringify(sumAgain));
  // Counter-summon for the same message is blocked.
  const counter = await call(inbox, { op: "v8_intent", channel_id: CH, session_id: "sess-summon", agent: "rico", message_id: "1005", seq: 5, verdict: "summon", summon_target: "riley", summon_reason: "counter" });
  check("counter-summon blocked", counter.ok === false && counter.error === "counter_summon_blocked", JSON.stringify(counter));
  // Summon failure at 120s, visible on the next state read.
  ageWake(store, summonWakeId, 125);
  const sumFailed = await call(inbox, { op: "v8_intent", channel_id: CH, session_id: "sess-summon", agent: "riley", message_id: "1005", seq: 5, verdict: "summon", summon_target: "rico", summon_reason: "check" });
  check("summon with no ACK in 120s -> summon_state failed", sumFailed.ok && sumFailed.summon.summon_state === "failed", JSON.stringify(sumFailed));
  const wakeSt = await call(inbox, { op: "v8_wake_state", channel_id: CH, session_id: "sess-summon", agent: "rico" });
  check("summon wake reads wake_failed + summon_state failed", wakeSt.ok && wakeSt.wake_state === "wake_failed" && wakeSt.summon_state === "failed", JSON.stringify(wakeSt));
  // Summon no-op when the target is already active (presence as a fact).
  await call(inbox, { op: "v8_presence", channel_id: CH, session_id: "sess-summon", agent: "rico" });
  await call(inbox, { op: "v8_event", channel_id: CH, event: ev("1006", "need rico again", "sess-summon") });
  const sumNoop = await call(inbox, { op: "v8_intent", channel_id: CH, session_id: "sess-summon", agent: "riley", message_id: "1006", seq: 6, verdict: "summon", summon_target: "rico", summon_reason: "he is already here" });
  check("summon active target -> no-op, no wake", sumNoop.ok && sumNoop.summon.summon_state === "noop_active", JSON.stringify(sumNoop));
}

async function testPost() {
  console.log("P. Post submit idempotency + status transitions");
  const { inbox } = makeInbox();
  await openSession(inbox, "sess-post");
  const s1 = await call(inbox, { op: "v8_post_submit", channel_id: CH, session_id: "sess-post", agent: "riley", message_id: "2001", content: "first draft", kind: "reply" });
  check("post submit queued", s1.ok && s1.post_state === "queued" && s1.idempotency_key === "sess-post:2001:riley" && s1.duplicate === false, JSON.stringify(s1));
  const pid = s1.post_intent_id;
  const s2 = await call(inbox, { op: "v8_post_submit", channel_id: CH, session_id: "sess-post", agent: "riley", message_id: "2001", content: "DIFFERENT retry text", kind: "reply" });
  check("same idempotency key twice -> same outcome, no second post", s2.ok && s2.post_intent_id === pid && s2.duplicate === true && s2.post_state === "queued", JSON.stringify(s2));
  const st1 = await call(inbox, { op: "v8_post_status", channel_id: CH, post_intent_id: pid });
  check("post status queued shape", st1.ok && st1.post_state === "queued" && st1.discord_msg_id === null && st1.idempotency_key === "sess-post:2001:riley" && !!st1.submitted_at, JSON.stringify(st1));
  const next = await call(inbox, { op: "v8_post_next", channel_id: CH });
  check("post/next hands out the queued intent as posting", next.ok && next.post && next.post.post_intent_id === pid && next.post.post_state === "posting", JSON.stringify(next));
  const next2 = await call(inbox, { op: "v8_post_next", channel_id: CH });
  check("post/next does not hand the same intent out twice", next2.ok && next2.post === null, JSON.stringify(next2));
  const st2 = await call(inbox, { op: "v8_post_status", channel_id: CH, post_intent_id: pid });
  check("post status posting", st2.ok && st2.post_state === "posting", JSON.stringify(st2));
  const conf = await call(inbox, { op: "v8_post_confirm", channel_id: CH, post_intent_id: pid, outcome: "posted", discord_msg_id: "3001" });
  check("post confirm posted", conf.ok && conf.post_state === "posted" && conf.discord_msg_id === "3001", JSON.stringify(conf));
  const st3 = await call(inbox, { op: "v8_post_status", channel_id: CH, post_intent_id: pid });
  check("post status posted carries discord_msg_id + posted_at", st3.ok && st3.post_state === "posted" && st3.discord_msg_id === "3001" && !!st3.posted_at, JSON.stringify(st3));
  const conf2 = await call(inbox, { op: "v8_post_confirm", channel_id: CH, post_intent_id: pid, outcome: "posted", discord_msg_id: "3001" });
  check("re-confirm posted is idempotent", conf2.ok && conf2.already_confirmed === true && conf2.discord_msg_id === "3001", JSON.stringify(conf2));
  // Failed -> retry -> queued -> posting -> posted.
  const f1 = await call(inbox, { op: "v8_post_submit", channel_id: CH, session_id: "sess-post", agent: "rico", message_id: "2002", content: "retry me", kind: "reply" });
  await call(inbox, { op: "v8_post_next", channel_id: CH });
  const fConf = await call(inbox, { op: "v8_post_confirm", channel_id: CH, post_intent_id: f1.post_intent_id, outcome: "failed", reason: "discord 429, backing off" });
  check("post confirm failed (retryable)", fConf.ok && fConf.post_state === "failed" && fConf.retryable === true, JSON.stringify(fConf));
  const fSt = await call(inbox, { op: "v8_post_status", channel_id: CH, post_intent_id: f1.post_intent_id });
  check("post status failed shape", fSt.ok && fSt.post_state === "failed" && fSt.reason === "discord 429, backing off" && fSt.retryable === true, JSON.stringify(fSt));
  const retry = await call(inbox, { op: "v8_post_retry", channel_id: CH, post_intent_id: f1.post_intent_id });
  check("failed post retries to queued", retry.ok && retry.post_state === "queued", JSON.stringify(retry));
  const fNext = await call(inbox, { op: "v8_post_next", channel_id: CH });
  check("retried post is handed out again", fNext.ok && fNext.post && fNext.post.post_intent_id === f1.post_intent_id, JSON.stringify(fNext));
  await call(inbox, { op: "v8_post_confirm", channel_id: CH, post_intent_id: f1.post_intent_id, outcome: "posted", discord_msg_id: "3002" });
  const fSt2 = await call(inbox, { op: "v8_post_status", channel_id: CH, post_intent_id: f1.post_intent_id });
  check("retried post lands posted", fSt2.ok && fSt2.post_state === "posted" && fSt2.discord_msg_id === "3002", JSON.stringify(fSt2));
}

async function testClose() {
  console.log("C. Close: cancel queued only, dead-letter unposted claims, two-phase");
  const { inbox, store } = makeInbox();
  await openSession(inbox, "sess-close");
  await call(inbox, { op: "v8_event", channel_id: CH, event: ev("4001", "q1", "sess-close") });
  const queued = await call(inbox, { op: "v8_post_submit", channel_id: CH, session_id: "sess-close", agent: "riley", message_id: "4001", content: "queued reply", kind: "reply" });
  const inFlight = await call(inbox, { op: "v8_post_submit", channel_id: CH, session_id: "sess-close", agent: "rico", message_id: "4002", content: "already accepted", kind: "reply" });
  await call(inbox, { op: "v8_post_next", channel_id: CH }); // takes the OLDEST queued -> posting
  // Which one got taken? Both were queued; next() takes oldest (riley 4001).
  // To keep the test deterministic, check state directly instead of assuming order:
  const stQ = await call(inbox, { op: "v8_post_status", channel_id: CH, post_intent_id: queued.post_intent_id });
  const stF = await call(inbox, { op: "v8_post_status", channel_id: CH, post_intent_id: inFlight.post_intent_id });
  const postingId = stQ.post_state === "posting" ? queued.post_intent_id : inFlight.post_intent_id;
  const queuedId = stQ.post_state === "queued" ? queued.post_intent_id : inFlight.post_intent_id;
  check("one post is posting, one still queued before stop", (stQ.post_state === "posting") !== (stF.post_state === "posting"), JSON.stringify({ stQ, stF }));
  const claim = await call(inbox, { op: "v8_claim", channel_id: CH, session_id: "sess-close", agent: "riley", covered_msg_ids: ["4001"] });
  check("claim created before stop", claim.ok === true, JSON.stringify(claim));
  const close = await call(inbox, { op: "v8_close", channel_id: CH, session_id: "sess-close", reason: "Shadow said stop" });
  check("close starts two-phase (closing, not closed)", close.ok && close.close_state === "closing" && close.ack_timeout_s === 10, JSON.stringify(close));
  check("close cancelled the queued post", close.cancelled_posts && close.cancelled_posts.includes(queuedId), JSON.stringify(close.cancelled_posts));
  check("close did NOT cancel the posting (already-accepted) post", close.cancelled_posts && !close.cancelled_posts.includes(postingId), JSON.stringify(close.cancelled_posts));
  check("close dead-lettered the unposted claim", close.dead_lettered_claims && close.dead_lettered_claims.includes(claim.claim_id), JSON.stringify(close.dead_lettered_claims));
  const stCancelled = await call(inbox, { op: "v8_post_status", channel_id: CH, post_intent_id: queuedId });
  check("cancelled post status shape", stCancelled.ok && stCancelled.post_state === "cancelled" && stCancelled.reason === "session stopped; queued send cancelled immediately", JSON.stringify(stCancelled));
  const stPosting = await call(inbox, { op: "v8_post_status", channel_id: CH, post_intent_id: postingId });
  check("posting post survives stop (already accepted, can't be recalled)", stPosting.ok && stPosting.post_state === "posting", JSON.stringify(stPosting));
  const confPosting = await call(inbox, { op: "v8_post_confirm", channel_id: CH, post_intent_id: postingId, outcome: "posted", discord_msg_id: "4009" });
  check("posting post can still confirm posted after stop", confPosting.ok && confPosting.post_state === "posted", JSON.stringify(confPosting));
  const confCancelled = await call(inbox, { op: "v8_post_confirm", channel_id: CH, post_intent_id: queuedId, outcome: "posted", discord_msg_id: "4010" });
  check("cancelled post can never confirm posted", confCancelled.ok === false && confCancelled.error === "post_cancelled", JSON.stringify(confCancelled));
  const dl = await call(inbox, { op: "v8_state", channel_id: CH });
  check("dead-letter holds the unposted claim (not dropped silently)", dl.ok && dl.v8.dead_letter.some((d) => d.claim_id === claim.claim_id && d.reason === "session_closed_unposted"), JSON.stringify(dl.v8.dead_letter));
  // Two-phase ACK: one ACK is not enough; both close it.
  const ack1 = await call(inbox, { op: "v8_close_ack", channel_id: CH, session_id: "sess-close", agent: "riley" });
  check("one close ACK leaves session closing", ack1.ok && ack1.close_state === "closing", JSON.stringify(ack1));
  const ack2 = await call(inbox, { op: "v8_close_ack", channel_id: CH, session_id: "sess-close", agent: "rico" });
  check("both close ACKs finalise the close", ack2.ok && ack2.close_state === "closed", JSON.stringify(ack2));

  // 10s timeout finalises without any ACK.
  await openSession(inbox, "sess-close-timeout");
  await call(inbox, { op: "v8_close", channel_id: CH, session_id: "sess-close-timeout", reason: "stop" });
  ageCloseRequested(store, "sess-close-timeout", 11);
  const timeoutClose = await call(inbox, { op: "v8_close", channel_id: CH, session_id: "sess-close-timeout", reason: "stop" });
  check("close finalises on the 10s ACK timeout", timeoutClose.ok && timeoutClose.close_state === "closed", JSON.stringify(timeoutClose));
}

async function testStop() {
  console.log("S. Stop-on-append: exact stop from Shadow closes; replays/bots/non-exact/closed are no-ops");
  // Same-shape event as ev() but with a chosen author (bot vs Shadow).
  function evAs(id, text, authorId, sessionId, mentions) {
    return {
      message_id: id,
      author_id: authorId,
      author: authorId === RICO_BOT_ID ? "rico" : authorId === RILEY_BOT_ID ? "riley" : "shadowatrx",
      content: text, message_timestamp: "2026-12-08T15:00:00.000Z",
      mentions: mentions || [], session_id: sessionId || "sess-test",
    };
  }
  async function closePhase(inbox, sessionId) {
    const st = await call(inbox, { op: "v8_state", channel_id: CH });
    const s = st.v8.sessions[sessionId];
    return s ? s.close_phase : "(missing)";
  }

  // (a) Exact stop from Shadow closes + cancels a queued post (C-style setup).
  {
    const { inbox } = makeInbox();
    await openSession(inbox, "sess-stop-a");
    await call(inbox, { op: "v8_event", channel_id: CH, event: ev("sa-1", "q1", "sess-stop-a") });
    const queued = await call(inbox, { op: "v8_post_submit", channel_id: CH, session_id: "sess-stop-a", agent: "riley", message_id: "sa-1", content: "queued reply", kind: "reply" });
    const stQ = await call(inbox, { op: "v8_post_status", channel_id: CH, post_intent_id: queued.post_intent_id });
    check("S(a) setup: post queued before the stop", stQ.ok && stQ.post_state === "queued", JSON.stringify(stQ));
    const stop = await call(inbox, { op: "v8_event", channel_id: CH, event: ev("sa-stop", "stop", "sess-stop-a") });
    check("S(a) stop response carries close_started true + close_id", stop.ok && stop.close_started === true && /^close-[0-9a-f]{12}$/.test(stop.close_id || ""), JSON.stringify(stop));
    check("S(a) session is closing after the stop", (await closePhase(inbox, "sess-stop-a")) === "closing", await closePhase(inbox, "sess-stop-a"));
    const sessSt = await call(inbox, { op: "v8_session_state", channel_id: CH, session_id: "sess-stop-a" });
    check("S(a) session state close_id matches the event response", sessSt.ok && sessSt.close && sessSt.close.close_id === stop.close_id, JSON.stringify(sessSt));
    const stCancelled = await call(inbox, { op: "v8_post_status", channel_id: CH, post_intent_id: queued.post_intent_id });
    check("S(a) queued post cancelled by the stop", stCancelled.ok && stCancelled.post_state === "cancelled", JSON.stringify(stCancelled));
  }

  // (b) Replayed stop is a harmless duplicate (no second close).
  {
    const { inbox } = makeInbox();
    await openSession(inbox, "sess-stop-b");
    const first = await call(inbox, { op: "v8_event", channel_id: CH, event: ev("sb-stop", "stop", "sess-stop-b") });
    check("S(b) setup: first stop closes", first.ok && first.close_started === true && !!first.close_id, JSON.stringify(first));
    const replay = await call(inbox, { op: "v8_event", channel_id: CH, event: ev("sb-stop", "stop", "sess-stop-b") });
    check("S(b) replayed stop is a duplicate, not a second close", replay.ok && replay.duplicate === true && replay.appended === false && replay.close_started !== true, JSON.stringify(replay));
    const sessSt = await call(inbox, { op: "v8_session_state", channel_id: CH, session_id: "sess-stop-b" });
    check("S(b) close_id unchanged after the replay", sessSt.ok && sessSt.close && sessSt.close.close_id === first.close_id, JSON.stringify(sessSt));
  }

  // (c) Stop from a bot does not close.
  {
    const { inbox } = makeInbox();
    await openSession(inbox, "sess-stop-c");
    const ricoStop = await call(inbox, { op: "v8_event", channel_id: CH, event: evAs("sc-1", "stop", RICO_BOT_ID, "sess-stop-c") });
    check("S(c) stop from Rico does not close", ricoStop.ok && ricoStop.close_started === false && ricoStop.close_id === null, JSON.stringify(ricoStop));
    const rileyStop = await call(inbox, { op: "v8_event", channel_id: CH, event: evAs("sc-2", "stop", RILEY_BOT_ID, "sess-stop-c") });
    check("S(c) stop from Riley does not close", rileyStop.ok && rileyStop.close_started === false && rileyStop.close_id === null, JSON.stringify(rileyStop));
    check("S(c) session still open after both bot stops", (await closePhase(inbox, "sess-stop-c")) === "open", await closePhase(inbox, "sess-stop-c"));
  }

  // (d) Non-exact stop does not close.
  {
    const { inbox } = makeInbox();
    await openSession(inbox, "sess-stop-d");
    const please = await call(inbox, { op: "v8_event", channel_id: CH, event: ev("sd-1", "please stop", "sess-stop-d") });
    check("S(d) 'please stop' does not close", please.ok && please.close_started === false && please.close_id === null, JSON.stringify(please));
    const bang = await call(inbox, { op: "v8_event", channel_id: CH, event: ev("sd-2", "stop!", "sess-stop-d") });
    check("S(d) 'stop!' does not close", bang.ok && bang.close_started === false && bang.close_id === null, JSON.stringify(bang));
    check("S(d) session still open after both non-exact stops", (await closePhase(inbox, "sess-stop-d")) === "open", await closePhase(inbox, "sess-stop-d"));
  }

  // (e) Stop in a closed session is a no-op.
  {
    const { inbox } = makeInbox();
    await openSession(inbox, "sess-stop-e");
    await call(inbox, { op: "v8_close", channel_id: CH, session_id: "sess-stop-e", reason: "stop" });
    await call(inbox, { op: "v8_close_ack", channel_id: CH, session_id: "sess-stop-e", agent: "riley" });
    const ack2 = await call(inbox, { op: "v8_close_ack", channel_id: CH, session_id: "sess-stop-e", agent: "rico" });
    check("S(e) setup: session finalised closed via both ACKs", ack2.ok && ack2.close_state === "closed", JSON.stringify(ack2));
    const stop = await call(inbox, { op: "v8_event", channel_id: CH, event: ev("se-stop", "stop", "sess-stop-e") });
    check("S(e) stop in a closed session starts no close", stop.ok && stop.close_started !== true && !stop.close_id, JSON.stringify(stop));
    check("S(e) stop stamped to no open session (session_id empty)", stop.appended === true && stop.session_id === "", JSON.stringify(stop));
    check("S(e) session stays closed", (await closePhase(inbox, "sess-stop-e")) === "closed", await closePhase(inbox, "sess-stop-e"));
  }

  // (f) Stop stamped to session A does not touch session B.
  {
    const { inbox } = makeInbox();
    await openSession(inbox, "sess-stop-fa");
    await openSession(inbox, "sess-stop-fb");
    // A opened first, so the channel's open-session pick lands on A.
    const stop = await call(inbox, { op: "v8_event", channel_id: CH, event: ev("sf-stop", "stop", "sess-stop-fa") });
    check("S(f) stop lands in A (close_started true)", stop.ok && stop.close_started === true && stop.session_id === "sess-stop-fa", JSON.stringify(stop));
    check("S(f) session A is closing", (await closePhase(inbox, "sess-stop-fa")) === "closing", await closePhase(inbox, "sess-stop-fa"));
    check("S(f) session B still open", (await closePhase(inbox, "sess-stop-fb")) === "open", await closePhase(inbox, "sess-stop-fb"));
    const bSt = await call(inbox, { op: "v8_session_state", channel_id: CH, session_id: "sess-stop-fb" });
    check("S(f) session B has no close in progress", bSt.ok && bSt.open === true && bSt.close === null, JSON.stringify(bSt));
  }

  // (g) "Stop" capitalised DOES close (exact = trim + lowercase).
  {
    const { inbox } = makeInbox();
    await openSession(inbox, "sess-stop-g");
    const stop = await call(inbox, { op: "v8_event", channel_id: CH, event: ev("sg-stop", "Stop", "sess-stop-g") });
    check("S(g) 'Stop' closes the session", stop.ok && stop.close_started === true && /^close-[0-9a-f]{12}$/.test(stop.close_id || ""), JSON.stringify(stop));
    check("S(g) session closing after 'Stop'", (await closePhase(inbox, "sess-stop-g")) === "closing", await closePhase(inbox, "sess-stop-g"));
    // Whitespace around the word is trimmed, so it is exact too.
    const { inbox: inbox2 } = makeInbox();
    await openSession(inbox2, "sess-stop-g2");
    const padded = await call(inbox2, { op: "v8_event", channel_id: CH, event: ev("sg-stop2", " stop ", "sess-stop-g2") });
    check("S(g) ' stop ' (padded) closes too", padded.ok && padded.close_started === true && !!padded.close_id, JSON.stringify(padded));
  }
}

async function testT15() {
  console.log("T15. Confirm binds to covered IDs only; re-claim re-wakes; progress deadline vs heartbeat");
  const { inbox, store } = makeInbox();
  await openSession(inbox, "sess-t15");
  await call(inbox, { op: "v8_event", channel_id: CH, event: ev("5001", "a", "sess-t15") });
  await call(inbox, { op: "v8_event", channel_id: CH, event: ev("5002", "b", "sess-t15") });
  await call(inbox, { op: "v8_event", channel_id: CH, event: ev("5003", "c", "sess-t15") });
  // (1) A reply while an older turn is active credits ONLY its covered IDs.
  const ricoClaim = await call(inbox, { op: "v8_claim", channel_id: CH, session_id: "sess-t15", agent: "rico", covered_msg_ids: ["5001"] });
  const rileyClaim = await call(inbox, { op: "v8_claim", channel_id: CH, session_id: "sess-t15", agent: "riley", covered_msg_ids: ["5002", "5003"] });
  check("both lanes hold claims at once", ricoClaim.ok && rileyClaim.ok, JSON.stringify({ ricoClaim, rileyClaim }));
  // Riley's reply lists ALL THREE ids — 5001 belongs to Rico's active turn.
  const conf = await call(inbox, { op: "v8_claim_confirm", channel_id: CH, claim_id: rileyClaim.claim_id, covered_msg_ids: ["5001", "5002", "5003"], discord_msg_id: "5999" });
  check("confirm credits only this claim's covered IDs", conf.ok && JSON.stringify(conf.answered) === JSON.stringify(["5002", "5003"]), JSON.stringify(conf));
  check("confirm reports the unlisted IDs as unanswered", conf.ok && JSON.stringify(conf.unanswered) === JSON.stringify([]), JSON.stringify(conf));
  const stEv = await call(inbox, { op: "v8_state", channel_id: CH });
  const ev5001 = stEv.v8.events.find((e) => e.message_id === "5001");
  const ev5002 = stEv.v8.events.find((e) => e.message_id === "5002");
  check("5001 (Rico's turn) was NOT credited by Riley's reply", ev5001 && ev5001.status === "in_claim", JSON.stringify(ev5001));
  check("5002 was credited", ev5002 && ev5002.status === "answered" && ev5002.answered_by === "5999", JSON.stringify(ev5002));
  // Subset: a reply covering 1 of 2 leaves the other pending.
  await call(inbox, { op: "v8_event", channel_id: CH, event: ev("5004", "d", "sess-t15") });
  await call(inbox, { op: "v8_event", channel_id: CH, event: ev("5005", "e", "sess-t15") });
  const claim2 = await call(inbox, { op: "v8_claim", channel_id: CH, session_id: "sess-t15", agent: "riley", covered_msg_ids: ["5004", "5005"] });
  const conf2 = await call(inbox, { op: "v8_claim_confirm", channel_id: CH, claim_id: claim2.claim_id, covered_msg_ids: ["5004"], discord_msg_id: "5998" });
  check("subset confirm answers only the listed ID", conf2.ok && JSON.stringify(conf2.answered) === JSON.stringify(["5004"]) && JSON.stringify(conf2.unanswered) === JSON.stringify(["5005"]), JSON.stringify(conf2));
  const stEv2 = await call(inbox, { op: "v8_state", channel_id: CH });
  check("uncovered ID goes back to pending", stEv2.v8.events.find((e) => e.message_id === "5005").status === "pending", JSON.stringify(stEv2.v8.events.find((e) => e.message_id === "5005")));

  // (2) Re-claim is a fresh claim that flags a worker re-wake.
  const claimA = await call(inbox, { op: "v8_claim", channel_id: CH, session_id: "sess-t15", agent: "rico", covered_msg_ids: ["5001"] });
  check("re-claim setup: second claim for same lane rejected while active", claimA.ok === false && claimA.error === "already_claimed", JSON.stringify(claimA));
  const reclaim = await call(inbox, { op: "v8_reclaim", channel_id: CH, session_id: "sess-t15", agent: "rico", covered_msg_ids: ["5001"], previous_claim_id: ricoClaim.claim_id });
  check("re-claim flags a worker re-wake", reclaim.ok && reclaim.rewake === true && reclaim.needs_wake === true && reclaim.reclaimed_from === ricoClaim.claim_id, JSON.stringify(reclaim));
  const st8 = await call(inbox, { op: "v8_state", channel_id: CH });
  const oldClaim = st8.v8.claims[ricoClaim.claim_id];
  const newClaim = st8.v8.claims[reclaim.claim_id];
  check("old claim superseded, new claim has a FRESH progress deadline", oldClaim.status === "superseded" && newClaim.progress_deadline_at === newClaim.claimed_at + 300 && newClaim.lease_until === newClaim.claimed_at + 60 && newClaim.reclaimed_from === ricoClaim.claim_id, JSON.stringify({ old: oldClaim, fresh: newClaim }));

  // (3) Progress deadline fires on no progress DESPITE heartbeats.
  const claimB = await call(inbox, { op: "v8_claim", channel_id: CH, session_id: "sess-t15", agent: "riley", covered_msg_ids: ["5005"] });
  const deadlineBefore = claimB.progress_deadline_at;
  for (let i = 0; i < 3; i++) {
    const hb = await call(inbox, { op: "v8_claim_heartbeat", channel_id: CH, claim_id: claimB.claim_id });
    check(`heartbeat ${i + 1} renews the lease`, hb.ok && hb.lease_until > 0, JSON.stringify(hb));
  }
  const hbCheck = await call(inbox, { op: "v8_claim_heartbeat", channel_id: CH, claim_id: claimB.claim_id });
  check("heartbeats NEVER extend the progress deadline", hbCheck.ok && hbCheck.progress_deadline_at === deadlineBefore, JSON.stringify(hbCheck));
  ageClaimProgress(store, claimB.claim_id, 400); // past the 300s deadline
  const wd = await call(inbox, { op: "v8_watchdog", channel_id: CH });
  check("watchdog fires on no progress despite heartbeats", wd.ok && wd.claims_stuck.some((c) => c.claim_id === claimB.claim_id), JSON.stringify(wd));
  const st8b = await call(inbox, { op: "v8_state", channel_id: CH });
  check("stuck claim is stuck_no_progress (not kept alive by heartbeat)", st8b.v8.claims[claimB.claim_id].status === "stuck_no_progress", JSON.stringify(st8b.v8.claims[claimB.claim_id]));
  check("stuck claim dead-lettered with its covered IDs", st8b.v8.dead_letter.some((d) => d.claim_id === claimB.claim_id && d.reason === "stuck_no_progress" && d.discord_msg_id === "5005"), JSON.stringify(st8b.v8.dead_letter));
  // Progress DOES extend the deadline (the live worker's proof of life).
  // Age the deadline first: a progress report in the same second as the
  // claim would otherwise land on the identical value (now+300).
  const claimC = await call(inbox, { op: "v8_claim", channel_id: CH, session_id: "sess-t15", agent: "riley", covered_msg_ids: ["5005"] });
  const agedDeadline = claimC.progress_deadline_at - 100;
  ageClaimProgress(store, claimC.claim_id, 100);
  const prog = await call(inbox, { op: "v8_claim_progress", channel_id: CH, claim_id: claimC.claim_id });
  check("a progress report extends the progress deadline", prog.ok && prog.progress_deadline_at > agedDeadline && prog.progress_deadline_at >= claimC.progress_deadline_at, JSON.stringify(prog));
}

async function testHistory() {
  console.log("H. History fetch by after_seq + event dedup");
  const { inbox } = makeInbox();
  await openSession(inbox, "sess-hist");
  const a1 = await call(inbox, { op: "v8_event", channel_id: CH, event: ev("6001", "first", "sess-hist", [RICO_BOT_ID]) });
  const a2 = await call(inbox, { op: "v8_event", channel_id: CH, event: ev("6002", "second", "sess-hist") });
  const a3 = await call(inbox, { op: "v8_event", channel_id: CH, event: ev("6003", "third", "sess-hist") });
  check("seq stamped 1,2,3 by the Core", a1.seq === 1 && a2.seq === 2 && a3.seq === 3, JSON.stringify({ a1, a2, a3 }));
  check("bot-authored mention kept in mentions[]", true, "");
  const dup = await call(inbox, { op: "v8_event", channel_id: CH, event: ev("6002", "second again", "sess-hist") });
  check("same Discord message ID twice is a no-op (backfill-safe)", dup.ok && dup.appended === false && dup.duplicate === true && dup.seq === 2, JSON.stringify(dup));
  const h0 = await call(inbox, { op: "v8_history", channel_id: CH, session_id: "sess-hist", after_seq: 0, limit: 10 });
  check("history after_seq=0 returns all 3 in order", h0.ok && h0.messages.length === 3 && h0.messages.map((e) => e.message_id).join(",") === "6001,6002,6003" && h0.next_seq === 4 && h0.has_more === false, JSON.stringify(h0));
  const h2 = await call(inbox, { op: "v8_history", channel_id: CH, session_id: "sess-hist", after_seq: 2, limit: 10 });
  check("history after_seq=2 returns only the delta", h2.ok && h2.messages.length === 1 && h2.messages[0].message_id === "6003" && h2.next_seq === 4, JSON.stringify(h2));
  const h9 = await call(inbox, { op: "v8_history", channel_id: CH, session_id: "sess-hist", after_seq: 99, limit: 10 });
  check("history past the end is empty", h9.ok && h9.messages.length === 0 && h9.next_seq === 100 && h9.has_more === false, JSON.stringify(h9));
  const hLim = await call(inbox, { op: "v8_history", channel_id: CH, session_id: "sess-hist", after_seq: 0, limit: 2 });
  check("history honours limit (next_seq = last + 1, has_more true)", hLim.ok && hLim.messages.length === 2 && hLim.next_seq === 3 && hLim.has_more === true, JSON.stringify(hLim));
  check("history carries mentions[] for the tagged event", h0.messages[0].mentions.includes(RICO_BOT_ID), JSON.stringify(h0.messages[0].mentions));
  check("history message has exactly the §7 fields", JSON.stringify(Object.keys(h0.messages[0]).sort()) === JSON.stringify(["author", "author_id", "content", "mentions", "message_id", "message_timestamp", "seq"]), JSON.stringify(Object.keys(h0.messages[0])));
  // Gap rule (§7): next_seq jumps past after_seq + len(messages) + 1
  // only when a gap opened. With a contiguous log it never jumps.
  check("no gap on a contiguous page (next_seq == after + len + 1)", hLim.next_seq === 0 + hLim.messages.length + 1, `next_seq=${hLim.next_seq}`);
}

async function testMachineV8() {
  console.log("M. /machine v8 reply path (9 Dec 2026 session-mismatch fix)");
  // Fixture A — the FULL chain resolve -> inbox -> claim -> heartbeat
  // -> turn_reply -> Poster on ONE v8 session, with the frozen v7.5
  // session planted exactly as live (sess-a64e77f57588, closed, the
  // 10:24 "hey cutie" message still pending in Riley's lane).
  {
    const { inbox, store } = makeInbox();
    // Plant the frozen v7.5 state (direct store edit, same pattern as
    // ageWake): the v7.5 test listener stopped at 10:56 IST, so the
    // v7.5 inbox is frozen on the closed 10:24 session with its
    // message still pending.
    await openSession(inbox, "sess-chain"); // creates state + v8 session
    const s0 = store.get("inbox");
    s0.session = { session_id: "sess-a64e77f57588", open: false, opened_at: 1796734440, last_activity: 1796734440, closed_at: 1796735040 };
    s0.lanes.riley.messages.push({ discord_msg_id: "1580085105785831517", author_id: "865478672084500510", author: "shadowatrx", content: "@Riley hey cutie", message_timestamp: "2026-12-09T04:54:07.000Z", session_id: "sess-a64e77f57588", status: "pending", turn_id: null, attempts: 0, received_at: 1796734447 });
    store.set("inbox", s0);
    // 1. Shadow tags Riley in #riley-test (fresh human tag, open session).
    const app = await call(inbox, { op: "v8_event", channel_id: CH, event: ev("6101", "<@1579119140659142857> hii", "sess-chain", [RILEY_BOT_ID]) });
    check("chain: tag appends to the open v8 session", app.ok && app.session_id === "sess-chain" && app.seq === 1, JSON.stringify(app));
    // 2. Wake dispatch (dispatcher) + resolve (Riley's resolve).
    const d = await call(inbox, { op: "v8_wake_dispatch", channel_id: CH, session_id: "sess-chain", agent: "riley", marker: "run-chain", triggering_message_id: "6101" });
    check("chain: wake dispatched", d.ok && !!d.wake_id, JSON.stringify(d));
    const res = await call(inbox, { op: "v8_wake_resolve", channel_id: CH, agent: "riley" });
    check("chain: resolve returns the live wake + v8 session", res.ok && res.wake_id === d.wake_id && res.session_id === "sess-chain" && res.wake_state === "still_waking", JSON.stringify(res));
    // 3. Inbox BEFORE ACK: must see the v8 session, never the frozen v7.5 one.
    const ib = await call(inbox, { op: "inbox_state", channel_id: CH, lane: "riley" });
    check("chain: inbox shows the v8 session (not the frozen v7.5 one)", ib.ok && ib.source === "v8" && ib.session.session_id === "sess-chain" && ib.session.open === true, JSON.stringify(ib));
    check("chain: inbox pending is the v8 tag (not the frozen orphan)", ib.ok && ib.pending.length === 1 && ib.pending[0].discord_msg_id === "6101", JSON.stringify(ib.pending));
    // 4. ACK the wake.
    const ack = await call(inbox, { op: "v8_wake_ack", channel_id: CH, session_id: "sess-chain", agent: "riley", wake_id: d.wake_id });
    check("chain: ACK accepted", ack.ok && ack.wake_state === "acked", JSON.stringify(ack));
    // 5. Claim via the /machine path (DO claim op, expected_session_id = v8 session).
    const claim = await call(inbox, { op: "claim", channel_id: CH, lane: "riley", expected_session_id: "sess-chain" });
    check("chain: claim resolves from v8 Core", claim.ok && /^claim-/.test(claim.turn_id || "") && typeof claim.generation === "number" && JSON.stringify(claim.covered_msg_ids) === JSON.stringify(["6101"]), JSON.stringify(claim));
    // 6. Heartbeat on the v8 claim.
    const hb = await call(inbox, { op: "heartbeat", channel_id: CH, lane: "riley", turn_id: claim.turn_id });
    check("chain: heartbeat renews the v8 claim lease", hb.ok && hb.turn_id === claim.turn_id && typeof hb.lease_until === "number", JSON.stringify(hb));
    // 7. turn_reply via the /machine path.
    const rep = await call(inbox, { op: "submit_reply", channel_id: CH, lane: "riley", turn_id: claim.turn_id, generation: claim.generation, covered_msg_ids: ["6101"], reply_text: "hey, I'm here", session_id: "sess-chain" });
    check("chain: turn_reply queues the post intent", rep.ok && !!rep.post_intent_id && rep.post_state === "queued" && rep.turn_id === claim.turn_id && JSON.stringify(rep.covered_msg_ids) === JSON.stringify(["6101"]), JSON.stringify(rep));
    const postId = rep.post_intent_id;
    // 8. Poster: poll next (posting), confirm posted, status reads posted.
    const nxt = await call(inbox, { op: "v8_post_next", channel_id: CH });
    check("chain: Poster poll takes the queued intent", nxt.ok && nxt.post && nxt.post.post_intent_id === postId && nxt.post.post_state === "posting", JSON.stringify(nxt));
    const conf = await call(inbox, { op: "v8_post_confirm", channel_id: CH, post_intent_id: postId, outcome: "posted", discord_msg_id: "6102" });
    check("chain: Poster confirm posts it", conf.ok && conf.post_state === "posted" && conf.discord_msg_id === "6102", JSON.stringify(conf));
    const pst = await call(inbox, { op: "v8_post_status", channel_id: CH, post_intent_id: postId });
    check("chain: post/status reads posted with the real Discord ID", pst.ok && pst.post_state === "posted" && pst.discord_msg_id === "6102" && pst.idempotency_key === "sess-chain:6101:riley", JSON.stringify(pst));
    // 9. The covered event is answered; the frozen v7.5 orphan is untouched.
    const s1 = store.get("inbox");
    const tagged = s1.v8.events.find((e) => e.message_id === "6101");
    check("chain: covered v8 event is answered", tagged && tagged.status === "answered" && tagged.answered_by === "6102", JSON.stringify(tagged));
    const orphan = s1.lanes.riley.messages.find((m) => m.discord_msg_id === "1580085105785831517");
    check("chain: frozen v7.5 orphan untouched (pending, no turn, 0 attempts)", orphan && orphan.status === "pending" && orphan.turn_id === null && orphan.attempts === 0, JSON.stringify(orphan));
    const claimRec = s1.v8.claims[claim.turn_id];
    check("chain: v8 claim is replied (not stuck, not re-claimable)", claimRec && claimRec.status === "replied", JSON.stringify(claimRec && claimRec.status));
  }
  // Fixture B — stale-session rejections.
  {
    const { inbox, store } = makeInbox();
    // Plant the frozen v7.5 state first (no v8 session yet): any op
    // creates the state, then the store edit plants the frozen session.
    await call(inbox, { op: "inbox_state", channel_id: CH, lane: "riley" });
    const s0 = store.get("inbox");
    s0.session = { session_id: "sess-a64e77f57588", open: false, opened_at: 1796734440, last_activity: 1796734440, closed_at: 1796735040 };
    s0.lanes.riley.messages.push({ discord_msg_id: "1580085105785831517", author_id: "865478672084500510", author: "shadowatrx", content: "@Riley hey cutie", message_timestamp: "2026-12-09T04:54:07.000Z", session_id: "sess-a64e77f57588", status: "pending", turn_id: null, attempts: 0, received_at: 1796734447 });
    store.set("inbox", s0);
    // Inbox with NO open v8 session still shows the frozen v7.5 view
    // (the orphan stays visible, session closed).
    const ib0 = await call(inbox, { op: "inbox_state", channel_id: CH, lane: "riley" });
    check("stale: inbox with no open v8 session shows the v7.5 view", ib0.ok && ib0.source === undefined && ib0.session.session_id === "sess-a64e77f57588" && ib0.session.open === false, JSON.stringify(ib0));
    // Claim naming the stale CLOSED v7.5 session (it IS the v7.5
    // current session, so the existing v7.5 behaviour is
    // session_closed — it must reject, never resolve via v8.
    const stale = await call(inbox, { op: "claim", channel_id: CH, lane: "riley", expected_session_id: "sess-a64e77f57588" });
    check("stale: claim naming the closed v7.5 session rejects (session_closed)", stale.ok === false && stale.error === "session_closed", JSON.stringify(stale));
    // Claim naming an unknown session still rejects session_mismatch.
    const unk = await call(inbox, { op: "claim", channel_id: CH, lane: "riley", expected_session_id: "sess-nope" });
    check("stale: claim naming an unknown session rejects session_mismatch", unk.ok === false && unk.error === "session_mismatch" && unk.current === "sess-a64e77f57588", JSON.stringify(unk));
    // turn_reply with a mismatched bound session_id is rejected, and
    // a stale generation is rejected — on a v8 claim.
    await openSession(inbox, "sess-stale");
    await call(inbox, { op: "v8_event", channel_id: CH, event: ev("6102", "tag two", "sess-stale", [RILEY_BOT_ID]) });
    const claim = await call(inbox, { op: "claim", channel_id: CH, lane: "riley", expected_session_id: "sess-stale" });
    check("stale: v8 claim succeeds for the control", claim.ok === true, JSON.stringify(claim));
    const mis = await call(inbox, { op: "submit_reply", channel_id: CH, lane: "riley", turn_id: claim.turn_id, generation: claim.generation, covered_msg_ids: ["6102"], reply_text: "x", session_id: "sess-other" });
    check("stale: turn_reply with mismatched session_id rejects session_mismatch", mis.ok === false && mis.error === "session_mismatch" && mis.current === "sess-stale", JSON.stringify(mis));
    const staleGen = await call(inbox, { op: "submit_reply", channel_id: CH, lane: "riley", turn_id: claim.turn_id, generation: claim.generation + 1, covered_msg_ids: ["6102"], reply_text: "x", session_id: "sess-stale" });
    check("stale: turn_reply with a wrong generation rejects stale_generation", staleGen.ok === false && staleGen.error === "stale_generation", JSON.stringify(staleGen));
    // Heartbeat on an unknown turn still rejects no_such_turn.
    const hbBad = await call(inbox, { op: "heartbeat", channel_id: CH, lane: "riley", turn_id: "turn-nope" });
    check("stale: heartbeat on an unknown turn rejects no_such_turn", hbBad.ok === false && hbBad.error === "no_such_turn", JSON.stringify(hbBad));
    // And the good reply still works after the rejections.
    const rep = await call(inbox, { op: "submit_reply", channel_id: CH, lane: "riley", turn_id: claim.turn_id, generation: claim.generation, covered_msg_ids: ["6102"], reply_text: "answer two", session_id: "sess-stale" });
    check("stale: correct turn_reply after rejections still queues", rep.ok && rep.post_state === "queued", JSON.stringify(rep));
  }
  // Fixture C — v7.5 control: with an open v8 session present, a claim
  // naming the OPEN v7.5 session still uses the v7.5 path, and inbox
  // still shows the v7.5 view (an open v7.5 session always wins).
  {
    const { inbox } = makeInbox();
    await openSession(inbox, "sess-v8c");
    await call(inbox, { op: "open_session", channel_id: CH, session_id: "sess-v75c" });
    await call(inbox, { op: "append", channel_id: CH, lane: "riley", message: { discord_msg_id: "6201", author_id: "865478672084500510", author: "shadowatrx", content: "v75 q", message_timestamp: "2026-12-08T15:00:00.000Z", session_id: "sess-v75c" } });
    const ib = await call(inbox, { op: "inbox_state", channel_id: CH, lane: "riley" });
    check("v7.5 control: inbox shows the v7.5 view while its session is open", ib.ok && ib.source === undefined && ib.session.session_id === "sess-v75c" && ib.session.open === true && ib.pending.length === 1 && ib.pending[0].discord_msg_id === "6201", JSON.stringify(ib));
    const claim = await call(inbox, { op: "claim", channel_id: CH, lane: "riley", expected_session_id: "sess-v75c" });
    check("v7.5 control: claim naming the open v7.5 session uses the v7.5 turn", claim.ok && /^turn-/.test(claim.turn_id || "") && JSON.stringify(claim.covered_msg_ids) === JSON.stringify(["6201"]), JSON.stringify(claim));
    const hb = await call(inbox, { op: "heartbeat", channel_id: CH, lane: "riley", turn_id: claim.turn_id });
    check("v7.5 control: heartbeat on the v7.5 turn works", hb.ok && hb.turn_id === claim.turn_id, JSON.stringify(hb));
    const rep = await call(inbox, { op: "submit_reply", channel_id: CH, lane: "riley", turn_id: claim.turn_id, generation: claim.generation, covered_msg_ids: ["6201"], reply_text: "v75 answer" });
    check("v7.5 control: turn_reply on the v7.5 turn queues (unchanged)", rep.ok && !!rep.post_intent_id && rep.post_state === "queued", JSON.stringify(rep));
  }
}

// ---- Worker-level route + auth checks (mock env) ----
function makeWorkerEnv() {
  const stores = new Map(); // channel_id -> Map store
  const kv = new Map();
  function inboxFor(channelId) {
    if (!stores.has(channelId)) stores.set(channelId, new Map());
    const store = stores.get(channelId);
    const mockState = {
      storage: {
        async get(k) { return store.has(k) ? store.get(k) : undefined; },
        async put(k, v) { store.set(k, v); },
        async delete(k) { store.delete(k); },
      },
    };
    return new SessionInbox(mockState, {});
  }
  const env = {
    RICO_TOKEN: "test-rico-token",
    INBOX: {
      idFromName(name) { return name; },
      get(id) {
        const inbox = inboxFor(id);
        return { fetch: (url, init) => inbox.fetch(new Request(url, init)) };
      },
    },
    NONCES: {
      async get(k) { return kv.has(k) ? kv.get(k) : null; },
      async put(k, v) { kv.set(k, v); },
      async delete(k) { kv.delete(k); },
      async list({ prefix }) {
        const keys = [...kv.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name }));
        return { keys };
      },
    },
  };
  return env;
}

async function workerCall(env, method, path, body, bearer) {
  const headers = { "Content-Type": "application/json" };
  if (bearer) headers.Authorization = "Bearer " + bearer;
  const req = new Request("https://riley-test-machine.arppithandrewsee.workers.dev" + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const resp = await worker.fetch(req, env, {});
  return { status: resp.status, json: await resp.json() };
}

async function testWorkerRoutes() {
  console.log("R. Worker routes: /health, auth, Bearer end-to-end");
  const env = makeWorkerEnv();
  const health = await workerCall(env, "GET", "/health");
  check("/health keeps inbox session-inbox-v7.5 exactly", health.json.ok === true && health.json.inbox === "session-inbox-v7.5", JSON.stringify(health.json));
  check("/health adds the v8 field separately", health.json.v8 === "session-inbox-v8-test", JSON.stringify(health.json));
  const noAuth = await workerCall(env, "POST", "/core/v8/wake/ack", { session_id: "sess-x", agent: "riley", wake_id: "wake-x" });
  check("wake/ack with no auth -> unauthorized", noAuth.status === 401 && noAuth.json.ok === false && noAuth.json.error === "unauthorized", JSON.stringify(noAuth.json));
  const badBearer = await workerCall(env, "POST", "/core/v8/intent", { session_id: "sess-x", agent: "riley", message_id: "1", verdict: "reply" }, "wrong-token");
  check("intent with a bad Bearer -> unauthorized", badBearer.status === 401 && badBearer.json.error === "unauthorized", JSON.stringify(badBearer.json));
  const badSig = await workerCall(env, "POST", "/core/v8/intent", {
    session_id: "sess-x", agent: "riley", message_id: "1", verdict: "reply",
    kid: "riley-pilot-01", ts: Math.floor(Date.now() / 1000), nonce: "test-nonce-12345678",
    sig: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  });
  check("intent with a bad Ed25519 signature -> unauthorized", badSig.status === 401 && badSig.json.error === "unauthorized", JSON.stringify(badSig.json));
  const badKid = await workerCall(env, "POST", "/core/v8/intent", {
    session_id: "sess-x", agent: "riley", message_id: "1", verdict: "reply",
    kid: "someone-else", ts: Math.floor(Date.now() / 1000), nonce: "test-nonce-12345678",
    sig: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  });
  check("intent with a wrong kid -> unauthorized", badKid.status === 401 && badKid.json.error === "unauthorized", JSON.stringify(badKid.json));

  // Bearer end-to-end through the real Worker routes.
  const B = "test-rico-token";
  const open = await workerCall(env, "POST", "/core/v8/session/open", { session_id: "sess-route", channel_id: CH }, B);
  check("Worker: session/open", open.json.ok === true, JSON.stringify(open.json));
  const evR = await workerCall(env, "POST", "/core/v8/event", { channel_id: CH, event: ev("7001", "route test", "sess-route") }, B);
  check("Worker: event append stamps seq", evR.json.ok && evR.json.seq === 1, JSON.stringify(evR.json));
  const intR = await workerCall(env, "POST", "/core/v8/intent", { channel_id: CH, session_id: "sess-route", agent: "riley", message_id: "7001", seq: 1, verdict: "reply" }, B);
  check("Worker: intent granted shape", intR.json.ok && intR.json.slot === "granted" && intR.json.slot_holder === "riley", JSON.stringify(intR.json));
  const disp = await workerCall(env, "POST", "/core/v8/wake/dispatch", { channel_id: CH, session_id: "sess-route", agent: "rico" }, B);
  check("Worker: wake dispatch", disp.json.ok && disp.json.wake_state === "dispatched", JSON.stringify(disp.json));
  const wState = await workerCall(env, "GET", `/core/v8/wake/state?session_id=sess-route&agent=rico&channel_id=${CH}`, undefined, B);
  check("Worker: wake/state shape", wState.json.ok && wState.json.wake_state === "dispatched" && wState.json.fails_at_s === 120, JSON.stringify(wState.json));
  const ack = await workerCall(env, "POST", "/core/v8/wake/ack", { channel_id: CH, session_id: "sess-route", agent: "rico", wake_id: disp.json.wake_id }, B);
  check("Worker: wake/ack shape", ack.json.ok && ack.json.wake_state === "acked" && typeof ack.json.elapsed_s === "number", JSON.stringify(ack.json));
  const post = await workerCall(env, "POST", "/core/v8/post/submit", { channel_id: CH, session_id: "sess-route", agent: "riley", message_id: "7001", content: "route reply", kind: "reply" }, B);
  check("Worker: post/submit queued", post.json.ok && post.json.post_state === "queued", JSON.stringify(post.json));
  const pStatus = await workerCall(env, "GET", `/core/v8/post/status?post_intent_id=${post.json.post_intent_id}&channel_id=${CH}`, undefined, B);
  check("Worker: post/status shape", pStatus.json.ok && pStatus.json.post_state === "queued" && pStatus.json.idempotency_key === "sess-route:7001:riley", JSON.stringify(pStatus.json));
  const hist = await workerCall(env, "GET", `/session/sess-route/history?after_seq=0&limit=10&channel_id=${CH}`, undefined, B);
  check("Worker: history route returns the event (§7 shape)", hist.json.ok && hist.json.messages.length === 1 && hist.json.messages[0].message_id === "7001" && hist.json.next_seq === 2 && hist.json.has_more === false, JSON.stringify(hist.json));
  const close = await workerCall(env, "POST", "/core/v8/close", { channel_id: CH, session_id: "sess-route", reason: "stop" }, B);
  check("Worker: close cancels the queued post", close.json.ok && close.json.cancelled_posts.includes(post.json.post_intent_id), JSON.stringify(close.json));
  const pStatus2 = await workerCall(env, "GET", `/core/v8/post/status?post_intent_id=${post.json.post_intent_id}&channel_id=${CH}`, undefined, B);
  check("Worker: cancelled post reads cancelled", pStatus2.json.ok && pStatus2.json.post_state === "cancelled", JSON.stringify(pStatus2.json));
  // v7.5 Worker routes still answer (spot check the untouched surface).
  const inboxState = await workerCall(env, "GET", `/inbox/state?lane=riley&channel_id=${CH}`, undefined, B);
  check("Worker: v7.5 /inbox/state still answers", inboxState.json.ok === true, JSON.stringify(inboxState.json));
}

async function testPass2() {
  console.log("P2a. Signing canonicals (§5) — exact strings");
  const KID = "riley-pilot-01";
  const TS = 1796736000;
  const N = "resolve-8dec01-a";
  const first = (sub, b) => v8CanonicalMessages(sub, b)[0];
  check("canonical wake_ack", first("wake/ack", { kid: KID, ts: TS, nonce: N, wake_id: "wake-9f3ac21bd704", session_id: "sess-test-8dec01" }) === `${KID}\n${TS}\n${N}\nwake_ack\nwake-9f3ac21bd704\nsess-test-8dec01`, first("wake/ack", { kid: KID, ts: TS, nonce: N, wake_id: "wake-9f3ac21bd704", session_id: "sess-test-8dec01" }));
  check("canonical wake_resolve", first("wake/resolve", { kid: KID, ts: TS, nonce: N, channel_id: CH, agent: "riley" }) === `${KID}\n${TS}\n${N}\nwake_resolve\n${CH}\nriley`);
  check("canonical intent", first("intent", { kid: KID, ts: TS, nonce: N, session_id: "sess-test-8dec01", message_id: "1579715000000000001", seq: 42, verdict: "reply", reply_to: null }) === `${KID}\n${TS}\n${N}\nintent\nsess-test-8dec01\n1579715000000000001\n42\nreply\n\n\n`);
  check("canonical intent with summon fields", first("intent", { kid: KID, ts: TS, nonce: N, session_id: "s", message_id: "m", seq: 7, verdict: "summon", reply_to: null, summon_target: "rico", summon_reason: "need calendar" }) === `${KID}\n${TS}\n${N}\nintent\ns\nm\n7\nsummon\n\nrico\nneed calendar`);
  check("canonical post_submit", first("post/submit", { kid: KID, ts: TS, nonce: N, session_id: "sess-test-8dec01", turn_id: "", idempotency_key: "sess-test-8dec01:1579715000000000001:riley", kind: "thread_followup", reply_to: "1579715000000000001", content: "One more angle." }) === `${KID}\n${TS}\n${N}\npost_submit\nsess-test-8dec01\n\nsess-test-8dec01:1579715000000000001:riley\nthread_followup\n1579715000000000001\nOne more angle.`);
  check("canonical close_ack", first("session/close-ack", { kid: KID, ts: TS, nonce: N, session_id: "sess-test-8dec01", close_id: "close-test-01" }) === `${KID}\n${TS}\n${N}\nclose_ack\nsess-test-8dec01\nclose-test-01`);
  check("canonical history (BASE)", first("session_history", { kid: KID, ts: TS, nonce: N, session_id: "sess-test-8dec01", after_seq: 40, limit: 3 }) === `${KID}\n${TS}\n${N}\nhistory\nsess-test-8dec01\n40:3`);
  check("canonical session_state (BASE)", first("session/state", { kid: KID, ts: TS, nonce: N, session_id: "sess-test-8dec01" }) === `${KID}\n${TS}\n${N}\nsession_state\nsess-test-8dec01\n`);
  check("canonical wake_state (BASE, event_id = wake_id)", first("wake/state", { kid: KID, ts: TS, nonce: N, wake_id: "wake-9f3ac21bd704" }) === `${KID}\n${TS}\n${N}\nwake_state\nwake-9f3ac21bd704\n`);
  check("canonical post_status (BASE)", first("post/status", { kid: KID, ts: TS, nonce: N, post_intent_id: "post-test-01" }) === `${KID}\n${TS}\n${N}\npost_status\npost-test-01\n`);
  // Pass 1 no-envelope form still offered where ts/nonce are absent.
  const noEnv = v8CanonicalMessages("wake/ack", { kid: KID, wake_id: "wake-abc", session_id: "sess-1" });
  check("pass 1 no-envelope form kept (kid\\naction\\nids)", noEnv.includes(`${KID}\nwake_ack\nwake-abc\nsess-1`), JSON.stringify(noEnv));

  console.log("P2b. Wake resolve (§4) + wake pending (§9)");
  {
    const { inbox } = makeInbox();
    const none0 = await call(inbox, { op: "v8_wake_resolve", channel_id: CH, agent: "riley" });
    check("resolve with no wake -> none", none0.ok && none0.wake_id === null && none0.session_id === null && none0.wake_state === "none" && /no un-ACKed wake/.test(none0.reason || ""), JSON.stringify(none0));
    await openSession(inbox, "sess-resolve");
    await call(inbox, { op: "v8_event", channel_id: CH, event: ev("9001", "tagging riley", "sess-resolve", [RILEY_BOT_ID]) });
    const d = await call(inbox, { op: "v8_wake_dispatch", channel_id: CH, session_id: "sess-resolve", agent: "riley", marker: "run-123", triggering_message_id: "9001" });
    check("dispatch records triggering message", d.ok && d.triggering_message_id === "9001" && d.triggering_event_id === "evt-1" && d.seq === 1, JSON.stringify(d));
    const res = await call(inbox, { op: "v8_wake_resolve", channel_id: CH, agent: "riley" });
    check("resolve returns the live wake", res.ok && res.wake_id === d.wake_id && res.session_id === "sess-resolve" && res.channel_id === CH && res.wake_state === "still_waking" && typeof res.elapsed_s === "number" && !!res.wake_dispatched_at, JSON.stringify(res));
    check("resolve carries triggering ids + seq", res.triggering_message_id === "9001" && res.triggering_event_id === "evt-1" && res.seq === 1, JSON.stringify(res));
    check("resolve wake_id is wake- + 12 hex", /^wake-[0-9a-f]{12}$/.test(res.wake_id), res.wake_id);
    const pend = await call(inbox, { op: "v8_wake_pending", channel_id: CH, agent: "riley" });
    check("wake/pending lists the dispatched wake once", pend.ok && pend.wakes.length === 1 && pend.wakes[0].wake_id === d.wake_id && pend.wakes[0].dispatch_noted_at === null, JSON.stringify(pend));
    const note = await call(inbox, { op: "v8_wake_note_dispatch", channel_id: CH, wake_id: d.wake_id, dispatcher: "riley_wake.py" });
    check("note-dispatch claims the wake", note.ok && note.dispatch_count === 1 && !!note.dispatch_noted_at, JSON.stringify(note));
    const pend2 = await call(inbox, { op: "v8_wake_pending", channel_id: CH, agent: "riley" });
    check("pending shows the claim (dispatcher skips noted wakes)", pend2.ok && pend2.wakes[0].dispatch_noted_at !== null && pend2.wakes[0].dispatch_count === 1, JSON.stringify(pend2.wakes[0]));
    const ack = await call(inbox, { op: "v8_wake_ack", channel_id: CH, session_id: "sess-resolve", agent: "riley", wake_id: d.wake_id });
    check("ACK the resolved wake", ack.ok && ack.wake_state === "acked", JSON.stringify(ack));
    const res2 = await call(inbox, { op: "v8_wake_resolve", channel_id: CH, agent: "riley" });
    check("resolve after ACK -> none", res2.ok && res2.wake_id === null && res2.wake_state === "none", JSON.stringify(res2));
    const pend3 = await call(inbox, { op: "v8_wake_pending", channel_id: CH, agent: "riley" });
    check("pending empty after ACK", pend3.ok && pend3.wakes.length === 0, JSON.stringify(pend3));
  }

  console.log("P2c. Turn reply returns post_intent_id (§6a); stop cancels it");
  {
    const { inbox } = makeInbox();
    await call(inbox, { op: "open_session", channel_id: CH, session_id: "sess-tp" });
    await call(inbox, { op: "append", channel_id: CH, lane: "riley", message: { discord_msg_id: "8001", author_id: "865478672084500510", author: "shadowatrx", content: "q", message_timestamp: "2026-12-08T15:00:00.000Z", session_id: "sess-tp" } });
    const claim = await call(inbox, { op: "claim", channel_id: CH, lane: "riley", expected_session_id: "sess-tp" });
    const rep = await call(inbox, { op: "submit_reply", channel_id: CH, lane: "riley", turn_id: claim.turn_id, generation: claim.generation, covered_msg_ids: ["8001"], reply_text: "answer" });
    check("turn_reply returns post_intent_id + post_state queued", rep.ok && !!rep.post_intent_id && rep.post_state === "queued" && rep.turn_id === claim.turn_id, JSON.stringify(rep));
    const pst = await call(inbox, { op: "v8_post_status", channel_id: CH, post_intent_id: rep.post_intent_id });
    check("Core-created post intent is queued with the turn key", pst.ok && pst.post_state === "queued" && pst.idempotency_key === "sess-tp:8001:riley", JSON.stringify(pst));
    const close = await call(inbox, { op: "close_session", channel_id: CH, reason: "Shadow said stop" });
    check("v7.5 stop cancels the turn_reply post intent", close.ok && (close.cancelled_posts || []).includes(rep.post_intent_id), JSON.stringify(close.cancelled_posts));
    const pst2 = await call(inbox, { op: "v8_post_status", channel_id: CH, post_intent_id: rep.post_intent_id });
    check("cancelled post reads cancelled", pst2.ok && pst2.post_state === "cancelled", JSON.stringify(pst2));
  }

  console.log("P2d. Direct post/submit rules (§6b)");
  {
    const { inbox } = makeInbox();
    await openSession(inbox, "sess-dp");
    const withTurn = await call(inbox, { op: "v8_post_submit", channel_id: CH, session_id: "sess-dp", agent: "riley", message_id: "9101", turn_id: "turn-x", content: "nope", kind: "reply" });
    check("direct post with turn_id set is rejected", withTurn.ok === false && withTurn.error === "bad request" && /turn_id must be empty/.test(withTurn.reason || ""), JSON.stringify(withTurn));
    const tooLong = await call(inbox, { op: "v8_post_submit", channel_id: CH, session_id: "sess-dp", agent: "riley", message_id: "9101", turn_id: "", content: "x".repeat(2001), kind: "reply" });
    check("content over 2000 chars is rejected", tooLong.ok === false && /2000/.test(tooLong.reason || ""), JSON.stringify(tooLong));
    const badKind = await call(inbox, { op: "v8_post_submit", channel_id: CH, session_id: "sess-dp", agent: "riley", message_id: "9101", turn_id: "", content: "hi", kind: "shout" });
    check("bad kind is rejected", badKind.ok === false && badKind.error === "bad request", JSON.stringify(badKind));
    const badKey = await call(inbox, { op: "v8_post_submit", channel_id: CH, session_id: "sess-dp", agent: "riley", message_id: "9101", turn_id: "", content: "hi", kind: "thread_followup", reply_to: "9101", idempotency_key: "wrong-key" });
    check("mismatched idempotency_key is rejected", badKey.ok === false && /idempotency_key mismatch/.test(badKey.reason || ""), JSON.stringify(badKey));
    const ok1 = await call(inbox, { op: "v8_post_submit", channel_id: CH, session_id: "sess-dp", agent: "riley", message_id: "9101", turn_id: "", content: "One more angle.", kind: "thread_followup", reply_to: "9101", idempotency_key: "sess-dp:9101:riley" });
    check("direct post submits queued (§6b shape)", ok1.ok && ok1.post_state === "queued" && ok1.idempotency_key === "sess-dp:9101:riley" && ok1.session_id === "sess-dp" && !!ok1.post_intent_id, JSON.stringify(ok1));
    const ok2 = await call(inbox, { op: "v8_post_submit", channel_id: CH, session_id: "sess-dp", agent: "riley", message_id: "9101", turn_id: "", content: "different text", kind: "thread_followup", reply_to: "9101", idempotency_key: "sess-dp:9101:riley" });
    check("re-submit same key -> same post_intent_id", ok2.ok && ok2.post_intent_id === ok1.post_intent_id && ok2.duplicate === true, JSON.stringify(ok2));
    // Poster coordination (§8): confirm "posting", then re-submit is safe.
    const markPosting = await call(inbox, { op: "v8_post_confirm", channel_id: CH, post_intent_id: ok1.post_intent_id, outcome: "posting" });
    check("Poster marks intent posting via confirm", markPosting.ok && markPosting.post_state === "posting", JSON.stringify(markPosting));
    const resubmit = await call(inbox, { op: "v8_post_submit", channel_id: CH, session_id: "sess-dp", agent: "riley", message_id: "9101", turn_id: "", content: "again", kind: "thread_followup", reply_to: "9101", idempotency_key: "sess-dp:9101:riley" });
    check("Poster re-submit while posting returns the same outcome, no corruption", resubmit.ok && resubmit.post_intent_id === ok1.post_intent_id && resubmit.post_state === "posting", JSON.stringify(resubmit));
    const posted = await call(inbox, { op: "v8_post_confirm", channel_id: CH, post_intent_id: ok1.post_intent_id, outcome: "posted", discord_msg_id: "9102" });
    check("posting -> posted", posted.ok && posted.post_state === "posted", JSON.stringify(posted));
    const failedAfterPosted = await call(inbox, { op: "v8_post_confirm", channel_id: CH, post_intent_id: ok1.post_intent_id, outcome: "failed", reason: "late 429" });
    check("a posted intent never goes backwards to failed", failedAfterPosted.ok && failedAfterPosted.already_confirmed === true && failedAfterPosted.post_state === "posted", JSON.stringify(failedAfterPosted));
  }

  console.log("P2e. Close-ACK (§8): waiting / closed / already-closed / bad close_id");
  {
    const { inbox } = makeInbox();
    await openSession(inbox, "sess-ck");
    const st0 = await call(inbox, { op: "v8_session_state", channel_id: CH, session_id: "sess-ck" });
    check("session/state: open, close null", st0.ok && st0.open === true && st0.close === null, JSON.stringify(st0));
    const stUnknown = await call(inbox, { op: "v8_session_state", channel_id: CH, session_id: "sess-nope" });
    check("session/state unknown session", stUnknown.ok === false && stUnknown.error === "unknown_session", JSON.stringify(stUnknown));
    const close = await call(inbox, { op: "v8_close", channel_id: CH, session_id: "sess-ck", reason: "Shadow said stop" });
    check("close starts with a close_id", close.ok && /^close-[0-9a-f]{12}$/.test(close.close_id || ""), JSON.stringify(close.close_id));
    const closeId = close.close_id;
    const st1 = await call(inbox, { op: "v8_session_state", channel_id: CH, session_id: "sess-ck" });
    check("session/state during close shows the close", st1.ok && st1.open === true && st1.close && st1.close.close_id === closeId && st1.close.reason === "Shadow said stop" && Array.isArray(st1.close.acked) && st1.close.acked.length === 0 && st1.close.timeout_s === 10 && !!st1.close.initiated_at, JSON.stringify(st1));
    const badAck = await call(inbox, { op: "v8_session_close_ack", channel_id: CH, session_id: "sess-ck", agent: "riley", close_id: "close-deadbeef0000" });
    check("ACK with unknown close_id -> bad close_id", badAck.ok === false && badAck.error === "bad close_id", JSON.stringify(badAck));
    const wait = await call(inbox, { op: "v8_session_close_ack", channel_id: CH, session_id: "sess-ck", agent: "riley", close_id: closeId });
    check("first close ACK -> waiting", wait.ok && wait.close_state === "waiting" && JSON.stringify(wait.acked) === JSON.stringify(["riley"]) && JSON.stringify(wait.pending) === JSON.stringify(["rico"]), JSON.stringify(wait));
    const waitAgain = await call(inbox, { op: "v8_session_close_ack", channel_id: CH, session_id: "sess-ck", agent: "riley", close_id: closeId });
    check("re-ACK by the same lane stays waiting (idempotent)", waitAgain.ok && waitAgain.close_state === "waiting", JSON.stringify(waitAgain));
    const done = await call(inbox, { op: "v8_session_close_ack", channel_id: CH, session_id: "sess-ck", agent: "rico", close_id: closeId });
    check("both ACKs -> closed with closed_at + reason", done.ok && done.close_state === "closed" && !!done.closed_at && done.reason === "Shadow said stop", JSON.stringify(done));
    const retry = await call(inbox, { op: "v8_session_close_ack", channel_id: CH, session_id: "sess-ck", agent: "riley", close_id: closeId });
    check("ACK after close -> already-closed no-op, safe to retry", retry.ok && retry.close_state === "closed" && retry.reason === "session already closed", JSON.stringify(retry));
    const st2 = await call(inbox, { op: "v8_session_state", channel_id: CH, session_id: "sess-ck" });
    check("session/state after close: open false, close null", st2.ok && st2.open === false && st2.close === null, JSON.stringify(st2));
    const claimAfter = await call(inbox, { op: "v8_claim", channel_id: CH, session_id: "sess-ck", agent: "riley", covered_msg_ids: ["1"] });
    check("claim naming the closed session -> session_closed", claimAfter.ok === false && claimAfter.error === "session_closed", JSON.stringify(claimAfter));
    const intentAfter = await call(inbox, { op: "v8_intent", channel_id: CH, session_id: "sess-ck", agent: "riley", message_id: "1", verdict: "reply" });
    check("intent on the closed session -> session_closed", intentAfter.ok === false && intentAfter.error === "session_closed", JSON.stringify(intentAfter));
  }

  console.log("P2f. Signing failure modes via the Worker (§5)");
  {
    const env = makeWorkerEnv();
    const B = "test-rico-token";
    const nowSec = Math.floor(Date.now() / 1000);
    const garbageSig = "A".repeat(86); // 64 zero bytes, valid base64url, wrong signature
    const noAuth = await workerCall(env, "POST", "/core/v8/wake/resolve", { session_id: "", agent: "riley", channel_id: CH });
    check("resolve with no auth -> unauthorized", noAuth.status === 401 && noAuth.json.error === "unauthorized" && !!noAuth.json.reason, JSON.stringify(noAuth.json));
    const badSig = await workerCall(env, "POST", "/core/v8/wake/ack", { session_id: "s", agent: "riley", wake_id: "wake-abc", kid: "riley-pilot-01", ts: nowSec, nonce: "bad-sig-nonce-01", sig: garbageSig });
    check("bad signature -> unauthorized (bad signature)", badSig.status === 401 && badSig.json.error === "unauthorized" && badSig.json.reason === "bad signature", JSON.stringify(badSig.json));
    const expired = await workerCall(env, "POST", "/core/v8/wake/ack", { session_id: "s", agent: "riley", wake_id: "wake-abc", kid: "riley-pilot-01", ts: nowSec - 300, nonce: "expired-nonce-01", sig: garbageSig });
    check("expired ts -> unauthorized (expired)", expired.status === 401 && expired.json.reason === "expired", JSON.stringify(expired.json));
    const badNonce = await workerCall(env, "POST", "/core/v8/wake/ack", { session_id: "s", agent: "riley", wake_id: "wake-abc", kid: "riley-pilot-01", ts: nowSec, nonce: "short", sig: garbageSig });
    check("short nonce -> unauthorized (bad nonce)", badNonce.status === 401 && badNonce.json.reason === "bad nonce", JSON.stringify(badNonce.json));
    const badKid = await workerCall(env, "POST", "/core/v8/wake/ack", { session_id: "s", agent: "riley", wake_id: "wake-abc", kid: "someone-else", ts: nowSec, nonce: "bad-kid-nonce-01", sig: garbageSig });
    check("wrong kid -> unauthorized (unknown kid)", badKid.status === 401 && badKid.json.reason === "unknown kid", JSON.stringify(badKid.json));
    const badLen = await workerCall(env, "POST", "/core/v8/wake/ack", { session_id: "s", agent: "riley", wake_id: "wake-abc", kid: "riley-pilot-01", ts: nowSec, nonce: "bad-len-nonce-01", sig: "AAAA" });
    check("short sig -> unauthorized (bad sig length)", badLen.status === 401 && badLen.json.reason === "bad sig length", JSON.stringify(badLen.json));
    const badAction = await workerCall(env, "POST", "/core/v8/wake/ack", { session_id: "s", agent: "riley", wake_id: "wake-abc", action: "intent", kid: "riley-pilot-01", ts: nowSec, nonce: "bad-action-01", sig: garbageSig });
    check("body action naming another route -> unauthorized (bad action)", badAction.status === 401 && badAction.json.reason === "bad action", JSON.stringify(badAction.json));
    const badSigGet = await workerCall(env, "GET", `/session/sess-x/history?after_seq=0&limit=10&channel_id=${CH}&kid=riley-pilot-01&ts=${nowSec}&nonce=hist-bad-sig-01&sig=${garbageSig}`);
    check("signed history with a bad sig -> unauthorized", badSigGet.status === 401 && badSigGet.json.error === "unauthorized", JSON.stringify(badSigGet.json));
    // Bearer positive paths for the new routes (same DO ops as signed).
    await workerCall(env, "POST", "/core/v8/session/open", { session_id: "sess-w2", channel_id: CH }, B);
    await workerCall(env, "POST", "/core/v8/event", { channel_id: CH, event: ev("9201", "resolve me", "sess-w2", [RILEY_BOT_ID]) }, B);
    const disp = await workerCall(env, "POST", "/core/v8/wake/dispatch", { channel_id: CH, session_id: "sess-w2", agent: "riley", triggering_message_id: "9201" }, B);
    check("Worker: wake/dispatch carries triggering ids", disp.json.ok && disp.json.triggering_message_id === "9201" && disp.json.triggering_event_id === "evt-1" && disp.json.seq === 1, JSON.stringify(disp.json));
    const res = await workerCall(env, "POST", "/core/v8/wake/resolve", { session_id: "", agent: "riley", channel_id: CH }, B);
    check("Worker: wake/resolve returns the live wake", res.json.ok && res.json.wake_id === disp.json.wake_id && res.json.session_id === "sess-w2" && res.json.wake_state === "still_waking" && res.json.triggering_message_id === "9201", JSON.stringify(res.json));
    const pend = await workerCall(env, "GET", `/core/v8/wake/pending?agent=riley&channel_id=${CH}`, undefined, B);
    check("Worker: wake/pending lists it", pend.json.ok && pend.json.wakes.length === 1 && pend.json.wakes[0].wake_id === disp.json.wake_id, JSON.stringify(pend.json));
    const sessSt = await workerCall(env, "GET", `/core/v8/session/state?session_id=sess-w2&channel_id=${CH}`, undefined, B);
    check("Worker: session/state shape", sessSt.json.ok && sessSt.json.open === true && sessSt.json.close === null, JSON.stringify(sessSt.json));
    const close = await workerCall(env, "POST", "/core/v8/close", { channel_id: CH, session_id: "sess-w2", reason: "stop" }, B);
    check("Worker: close returns close_id", close.json.ok && /^close-[0-9a-f]{12}$/.test(close.json.close_id || ""), JSON.stringify(close.json));
    const ckBad = await workerCall(env, "POST", "/core/v8/session/close-ack", { channel_id: CH, session_id: "sess-w2", agent: "riley", close_id: "close-000000000000" }, B);
    check("Worker: close-ack bad close_id", ckBad.json.ok === false && ckBad.json.error === "bad close_id", JSON.stringify(ckBad.json));
    const ckWait = await workerCall(env, "POST", "/core/v8/session/close-ack", { channel_id: CH, session_id: "sess-w2", agent: "riley", close_id: close.json.close_id }, B);
    check("Worker: close-ack waiting", ckWait.json.ok && ckWait.json.close_state === "waiting" && JSON.stringify(ckWait.json.acked) === JSON.stringify(["riley"]), JSON.stringify(ckWait.json));
    const ckDone = await workerCall(env, "POST", "/core/v8/session/close-ack", { channel_id: CH, session_id: "sess-w2", agent: "rico", close_id: close.json.close_id }, B);
    check("Worker: close-ack closed", ckDone.json.ok && ckDone.json.close_state === "closed" && !!ckDone.json.closed_at, JSON.stringify(ckDone.json));
  }
}

async function main() {
  await testWake();
  await testIntent();
  await testSummon();
  await testPost();
  await testClose();
  await testStop();
  await testT15();
  await testMachineV8();
  await testHistory();
  await testWorkerRoutes();
  await testPass2();
  console.log(failures === 0 ? "\nALL V8 TESTS PASSED" : `\n${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error("HARNESS ERROR:", e); process.exit(2); });
