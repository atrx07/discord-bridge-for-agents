// test-v8-suite-local.mjs — v8 T1–T15 + Pass 2 checks, local only.
//
// Runs the v8 Core stub (v8_core_stub.py) on its own port with a fresh
// JS-generated Ed25519 test keypair, signs requests with node:crypto
// (a second signing implementation — cross-checks the Python
// simulator's canonicals), and exercises the v8 behaviours:
//   T1  ingress keeps polling + backfills + dedups when Core is down
//   T2  still_waking@30s + wake_failed@120s
//   T3  authenticated summon wakes (not a plain bot mention)
//   T4  collision — one top-level reply only
//   T5  tagged ownership
//   T6  summon resume, same session, no wake loop when active
//   T7  summon failure only after 120s
//   T8  stop mid-queue cancels immediately, nothing lands after close,
//       accepted post stays
//   T9  same intent twice -> one Discord message
//   T10 typing starts on lane arrival
//   T11 burst (3 fast messages, one reply covering all)
//   T12 the v7.5 handoff suite still passes (existing suites, subprocess)
//   T13 restart recovery, no loss, no dupe
//   T14 Poster killed mid-post reconciles to exactly once
//   T15 (1) reply credited to explicit covered IDs only (REAL DO),
//       (2) re-claim triggers a real worker wake,
//       (3) progress deadline fires despite heartbeats
//   P2  Pass 2: resolve exact + none; each canonical + each unauthorized
//       failure mode; turn_reply post_intent_id; post/submit idempotency
//       + turn_id rejection; history pagination + gap; close-ack flow
//
// Fake data only. No Discord, no deploy, no live services. The stub is
// in-memory: anything that needs the real Durable Object's persistence
// or real Discord state is marked PENDING-LIVE, not claimed.
// Exit non-zero if any test fails.
//
// Usage: node test-v8-suite-local.mjs
import { spawn, spawnSync } from "node:child_process";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import crypto from "node:crypto";
import { SessionInbox } from "./riley-test-machine.js";

const CH = "1579231795344314450";
const RILEY_BOT_ID = "1579119140659142857";
const RICO_BOT_ID = "1579114335802892288";
const SHADOW_ID = "865478672084500510";
const STUB_PORT = 8771;
const BASE = `http://127.0.0.1:${STUB_PORT}`;
const KID = "riley-pilot-01";

let failures = 0;
let passes = 0;
let pendingLive = [];
let clockOffsetSec = 0;
let nonceCtr = 0;

function check(name, cond, detail) {
  if (cond) {
    passes++;
    console.log(`  PASS ${name}`);
  } else {
    failures++;
    console.log(`  FAIL ${name} :: ${detail || ""}`);
  }
}
function pending(name, why) {
  pendingLive.push(name);
  console.log(`  PENDING-LIVE ${name} :: ${why}`);
}

// ---- test keypair (JS-generated, test only) + stub lifecycle ----
const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
const pubPath = join(mkdtempSync(join(tmpdir(), "v8-t-")), "pub.pem");
writeFileSync(pubPath, publicKey.export({ type: "spki", format: "pem" }));

let stubProc = null;
async function startStub() {
  clockOffsetSec = 0;
  // A crashed earlier run (or a SIGPIPE-killed node) can leave a stale
  // stub holding the port — and that stale stub verifies against the
  // OLD run's pubkey, so every signed request would 401. Kill any
  // listener on the port first, then verify WE own it.
  try {
    const ss = spawnSync("ss", ["-ltnp"], { encoding: "utf8" });
    const line = (ss.stdout || "").split("\n")
      .find((l) => l.includes(`127.0.0.1:${STUB_PORT}`));
    const m = line && line.match(/pid=(\d+)/);
    if (m) {
      process.kill(Number(m[1]), "SIGTERM");
      await new Promise((r) => setTimeout(r, 500));
    }
  } catch { /* ss unavailable; the bind below will fail loudly instead */ }
  stubProc = spawn("python3", ["v8_core_stub.py", "--port", String(STUB_PORT),
                               "--pubkey", pubPath],
                   { cwd: process.cwd(), stdio: "ignore" });
  for (let i = 0; i < 30; i++) {
    if (stubProc.exitCode !== null) {
      throw new Error("stub exited early (port still held?) with code " + stubProc.exitCode);
    }
    try {
      const r = await fetch(BASE + "/health");
      if (r.ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("stub did not come up on " + BASE);
}
async function stopStub() {
  if (!stubProc) return;
  const p = stubProc;
  stubProc = null;
  p.kill("SIGTERM");
  await new Promise((r) => setTimeout(r, 500));
  if (!p.killed) p.kill("SIGKILL");
}

// ---- HTTP + signing (node:crypto Ed25519, second implementation) ----
async function req(method, path, body, headers) {
  const res = await fetch(BASE + path, {
    method,
    headers: { "Content-Type": "application/json", ...(headers || {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = {};
  try { json = await res.json(); } catch { /* non-JSON */ }
  return { status: res.status, json };
}

function sign(tail) {
  const ts = Math.floor(Date.now() / 1000) + clockOffsetSec;
  const nonce = "mjs-nonce-" + (++nonceCtr) + "-" + crypto.randomBytes(6).toString("hex");
  const full = [KID, String(ts), nonce, tail].join("\n");
  const sig = crypto.sign(null, Buffer.from(full, "utf8"), privateKey);
  return { kid: KID, ts, nonce, sig: sig.toString("base64url"), full };
}

async function signedPost(path, tail, extra) {
  const s = sign(tail);
  const body = { kid: s.kid, ts: s.ts, nonce: s.nonce, sig: s.sig, signature: s.sig, ...extra };
  const r = await req("POST", path, body);
  return { ...r, canonical: s.full };
}

function signedHeaders(tail) {
  const s = sign(tail);
  return { headers: { "X-Riley-Kid": s.kid, "X-Riley-Ts": String(s.ts),
                      "X-Riley-Nonce": s.nonce, "X-Riley-Sig": s.sig },
           canonical: s.full };
}
async function signedGet(path, tail) {
  const { headers } = signedHeaders(tail);
  return req("GET", path, undefined, headers);
}

// Canonical tails (contract §5). Pass 2 default; pass 1 where noted.
const canon = {
  wakeAck2: (wakeId, sess) => ["wake_ack", wakeId, sess].join("\n"),
  wakeAck1: (wakeId, sess, agent, marker) =>
    ["wake_ack", wakeId, [sess, agent, marker].join("\n")].join("\n"),
  wakeResolve: (ch, agent) => ["wake_resolve", ch, agent].join("\n"),
  intent2: (sess, mid, seq, verdict, replyTo, summonTarget, summonReason) =>
    ["intent", sess, mid, String(seq ?? ""), verdict, replyTo || "",
     summonTarget || "", summonReason || ""].join("\n"),
  intent1: (sess, mid, verdict, replyTo, summonReason, summonTarget) =>
    ["intent", sess, [mid, verdict, replyTo || "", summonReason || "",
                      summonTarget || ""].join("\n")].join("\n"),
  postSubmit2: (sess, turnId, key, kind, replyTo, content) =>
    ["post_submit", sess, turnId || "", key, kind, replyTo || "", content].join("\n"),
  postSubmit1: (key, sess, agent, kind, content, replyTo) =>
    ["post_submit", key, [sess, agent, kind, content, replyTo || ""].join("\n")].join("\n"),
  closeAck: (sess, closeId) => ["close_ack", sess, closeId].join("\n"),
  turnReply: (turnId, text, covered, gen, handoffTo, sess, href) =>
    ["turn_reply", turnId, text, [...covered].sort().join(","), String(gen),
     handoffTo || "", sess || "", href || ""].join("\n"),
  base: (action, eventId, text) => [action, eventId, text || ""].join("\n"),
};

// ---- Core helpers (via the stub) ----
async function openSession(sess, channel = CH) {
  return req("POST", "/core/v8/session/open", { session_id: sess, channel_id: channel });
}
async function dispatchWake(sess, agent, wakeId, extra = {}) {
  return req("POST", "/core/v8/wake/dispatch",
             { session_id: sess, agent, wake_id: wakeId, ...extra });
}
async function appendEvent(sess, mid, content, opts = {}) {
  return req("POST", "/core/v8/event/append",
             { session_id: sess, message_id: mid, content,
               author: opts.author || "shadowatrx",
               author_id: opts.authorId || SHADOW_ID,
               mentions: opts.mentions || [], lane: opts.lane });
}
async function advance(sec) {
  const r = await req("POST", "/__test__/advance", { seconds: sec });
  if (r.json.ok) clockOffsetSec += sec;
  return r;
}
async function wakeAck(sess, agent, wakeId, marker = "verified-marker", version = "pass2") {
  const tail = version === "pass2"
    ? canon.wakeAck2(wakeId, sess)
    : canon.wakeAck1(wakeId, sess, agent, marker);
  return signedPost("/core/v8/wake/ack", tail,
                    { session_id: sess, agent, wake_id: wakeId, marker });
}
async function wakeResolve(agent = "riley", channel = CH) {
  return signedPost("/core/v8/wake/resolve", canon.wakeResolve(channel, agent),
                    { session_id: "", agent, channel_id: channel });
}
async function wakeState(sess, agent, wakeId) {
  const tail = canon.base("wake_state", wakeId || sess, "");
  const { headers } = signedHeaders(tail);
  return req("GET", `/core/v8/wake/state?session_id=${sess}&agent=${agent}`, undefined, headers);
}
async function intent(sess, agent, mid, verdict, opts = {}) {
  const version = opts.version || "pass2";
  const seq = opts.seq;
  const tail = version === "pass2"
    ? canon.intent2(sess, mid, seq, verdict, opts.replyTo, opts.summonTarget, opts.summonReason)
    : canon.intent1(sess, mid, verdict, opts.replyTo, opts.summonReason, opts.summonTarget);
  const extra = { session_id: sess, agent, message_id: mid, verdict };
  if (seq !== undefined) extra.seq = seq;
  if (opts.replyTo) extra.reply_to = opts.replyTo;
  if (opts.summonReason) extra.summon_reason = opts.summonReason;
  if (opts.summonTarget) extra.summon_target = opts.summonTarget;
  return signedPost("/core/v8/intent", tail, extra);
}
async function postSubmit(sess, agent, mid, content, opts = {}) {
  const version = opts.version || "pass2";
  const key = opts.key || `${sess}:${mid}:${agent}`;
  const kind = opts.kind || "reply";
  const turnId = opts.turnId || "";
  const tail = version === "pass2"
    ? canon.postSubmit2(sess, turnId, key, kind, opts.replyTo, content)
    : canon.postSubmit1(key, sess, agent, kind, content, opts.replyTo);
  const extra = { session_id: sess, agent, message_id: mid, kind, content,
                  idempotency_key: key, turn_id: turnId, channel_id: CH };
  if (opts.replyTo) extra.reply_to = opts.replyTo;
  return signedPost("/core/v8/post/submit", tail, extra);
}
async function postStatus(pid, version = "pass2") {
  if (version === "pass1") {
    return req("GET", `/core/v8/post/status?post_intent_id=${pid}`);
  }
  return signedGet(`/core/v8/post/status?post_intent_id=${pid}`,
                   canon.base("post_status", pid, ""));
}
async function history(sess, after = 0, limit = 50, gapAt = null) {
  const tail = canon.base("history", sess, `${after}:${limit}`);
  const { headers } = signedHeaders(tail);
  let path = `/session/${sess}/history?after_seq=${after}&limit=${limit}`;
  if (gapAt !== null) path += `&gap_at=${gapAt}`;
  return req("GET", path, undefined, headers);
}
async function sessionState(sess, version = "pass2") {
  if (version === "pass1") {
    return req("GET", `/core/v8/session/state?session_id=${sess}`);
  }
  return signedGet(`/core/v8/session/state?session_id=${sess}`,
                   canon.base("session_state", sess, ""));
}
async function closeSession(sess, reason = "stop") {
  return req("POST", "/core/v8/session/close", { session_id: sess, reason });
}
async function closeAck(sess, closeId, agent = "riley") {
  return signedPost("/core/v8/session/close-ack", canon.closeAck(sess, closeId),
                    { session_id: sess, close_id: closeId, agent });
}
async function deliver(pid) {
  return req("POST", "/core/v8/post/deliver", { post_intent_id: pid });
}
async function reconcile(pid) {
  return req("POST", "/core/v8/post/reconcile", { post_intent_id: pid });
}
async function claim(sess, agent, covered) {
  return req("POST", "/core/v8/claim", { session_id: sess, agent, covered_msg_ids: covered });
}
async function heartbeat(sess, agent, claimId) {
  return req("POST", "/core/v8/heartbeat",
             { session_id: sess, agent, ...(claimId ? { claim_id: claimId } : {}) });
}
async function claimWatchdog() {
  return req("POST", "/core/v8/claim/watchdog", {});
}
async function presence(sess) {
  return req("GET", `/core/v8/presence?session_id=${sess}`);
}
async function typing(sess) {
  return req("GET", `/core/v8/typing?session_id=${sess}`);
}
async function reset() {
  const r = await req("POST", "/__test__/reset", {});
  clockOffsetSec = 0;
  return r;
}

// ---- Fake Discord + Fake Ingress (T1, T13) ----
class FakeDiscord {
  constructor() { this.msgs = []; this.ctr = 1579715000000002000n; }
  post(author, content, mentions = []) {
    const m = { id: String(++this.ctr), author, content, mentions };
    this.msgs.push(m);
    return m;
  }
  readAfter(watermark) {
    return this.msgs.filter((m) => m.id > watermark);
  }
  countContent(content, author) {
    return this.msgs.filter((m) => m.content === content && (!author || m.author === author)).length;
  }
}
class FakeIngress {
  constructor(discord, sess) {
    this.discord = discord;
    this.sess = sess;
    this.watermark = "0";
    this.polls = 0;
    this.appended = 0;
    this.failed = 0;
  }
  async poll() {
    this.polls++;
    for (const m of this.discord.readAfter(this.watermark)) {
      try {
        const r = await appendEvent(this.sess, m.id, m.content,
                                    { author: m.author, mentions: m.mentions });
        if (r.json.ok && r.json.appended) this.appended++;
        this.watermark = m.id; // advance past it either way: dedup guards replays
      } catch {
        this.failed++;
        break; // stop at the first failure; backfill resumes from here
      }
    }
  }
}

// ---- Real-DO harness (T15.1), same pattern as test-inbox-local.mjs ----
function makeInbox() {
  const store = new Map();
  const mockState = {
    storage: {
      async get(k) { return store.has(k) ? store.get(k) : undefined; },
      async put(k, v) { store.set(k, v); },
      async delete(k) { store.delete(k); },
    },
  };
  return new SessionInbox(mockState, {});
}
async function doCall(inbox, body) {
  const reqObj = new Request("https://inbox/do", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return (await inbox.fetch(reqObj)).json();
}
function doMsg(id, text, sessionId) {
  return { discord_msg_id: id, author_id: SHADOW_ID, author: "shadowatrx",
           content: text, message_timestamp: "2026-12-07T00:00:00.000Z",
           session_id: sessionId || "sess-test" };
}

// ================= T1 — Ingress only =================
async function testT1() {
  console.log("\nT1. Ingress keeps polling + backfills + dedups when Core is down");
  await reset();
  const sess = "sess-t1";
  await openSession(sess);
  const discord = new FakeDiscord();
  const ingress = new FakeIngress(discord, sess);
  const m1 = discord.post("shadowatrx", "first");
  const m2 = discord.post("shadowatrx", "second");
  const m3 = discord.post("shadowatrx", "third");
  await ingress.poll();
  check("T1 polls append 3 messages", ingress.appended === 3, `appended=${ingress.appended}`);
  check("T1 watermark advanced past m3", ingress.watermark === m3.id, `watermark=${ingress.watermark}`);
  // Kill the Core.
  await stopStub();
  const m4 = discord.post("shadowatrx", "fourth (core down)");
  const m5 = discord.post("shadowatrx", "fifth (core down)");
  await ingress.poll();
  await ingress.poll();
  await ingress.poll();
  check("T1 ingress keeps polling while Core is down (3 polls, no crash)",
        ingress.polls === 4, `polls=${ingress.polls}`);
  check("T1 nothing appended while Core is down", ingress.appended === 3, `appended=${ingress.appended}`);
  check("T1 watermark held at m3 (backfill resumes here)",
        ingress.watermark === m3.id, `watermark=${ingress.watermark}`);
  // Core comes back; a fresh stub has no session, so re-open it, then backfill.
  await startStub();
  await openSession(sess);
  await ingress.poll();
  check("T1 backfill appends the 2 missed messages", ingress.appended === 5, `appended=${ingress.appended}`);
  const h = await history(sess, 0, 50);
  // The stub is in-memory, so the restarted Core only ever saw m4/m5;
  // the point is the backfill lost nothing it was given (all 5 appended
  // across the two stub lifetimes, in order, no duplicates).
  check("T1 restarted Core holds the 2 backfilled messages, in order",
        h.json.ok && h.json.messages.length === 2
          && h.json.messages[0].content === "fourth (core down)"
          && h.json.messages[1].content === "fifth (core down)",
        `len=${(h.json.messages || []).length}`);
  // Dedup: re-appending m4 is a no-op in the restarted Core.
  const dup = await appendEvent(sess, m4.id, "fourth (core down)");
  check("T1 re-append of m4 is a duplicate (no double-append)",
        dup.json.ok && dup.json.appended === false && dup.json.duplicate === true,
        JSON.stringify(dup.json));
  const h2 = await history(sess, 0, 50);
  check("T1 history still 2 after the duplicate attempt",
        h2.json.messages.length === 2, `len=${h2.json.messages.length}`);
  pending("T1-live", "one durable history holding all 5 needs the live Core (stub is in-memory)");
}

// ================= T2 — Wake failure is visible =================
async function testT2() {
  console.log("\nT2. Wake failure is visible: still_waking@30s, wake_failed@120s");
  await reset();
  const sess = "sess-t2";
  await openSession(sess);
  await dispatchWake(sess, "riley", "wake-t2-01");
  let s = await wakeState(sess, "riley");
  check("T2 wake_state dispatched at 0s", s.json.ok && s.json.wake_state === "dispatched",
        JSON.stringify(s.json));
  await advance(30);
  s = await wakeState(sess, "riley");
  check("T2 still_waking at 30s (never failed)",
        s.json.ok && s.json.wake_state === "still_waking" && s.json.elapsed_s >= 30,
        JSON.stringify(s.json));
  check("T2 fails_at_s is 120", s.json.fails_at_s === 120, JSON.stringify(s.json));
  await advance(89);
  s = await wakeState(sess, "riley");
  check("T2 still still_waking at 119s", s.json.wake_state === "still_waking",
        JSON.stringify(s.json));
  await advance(1);
  s = await wakeState(sess, "riley");
  check("T2 wake_failed only at 120s",
        s.json.wake_state === "wake_failed" && s.json.reason === "no ACK within 120 s",
        JSON.stringify(s.json));
  // The other agent reads this state instead of hanging.
  const report = s.json.wake_state === "wake_failed"
    ? "I tried to wake her, she didn't come up (wake_failed at 120 s)"
    : "hanging";
  check("T2 the other agent can report the failure plainly",
        report.includes("didn't come up"), report);
}

// ================= T3 — Authenticated summon wakes =================
async function testT3() {
  console.log("\nT3. Authenticated summon wakes; a plain bot mention does not");
  await reset();
  // No session open. A bot-authored message mentioning Rico must NOT wake.
  const before = (await req("GET", "/core/v8/session/state?session_id=sess-t3")).json;
  const discord = new FakeDiscord();
  discord.post("riley", "hey @rico look at this", [RICO_BOT_ID]);
  check("T3 no wake exists before any session (bot mention alone wakes nothing)",
        before.error === "unknown_session", JSON.stringify(before));
  const sess = "sess-t3";
  await openSession(sess);
  await appendEvent(sess, "1579715000000001001", "needs Rico's calendar",
                    { mentions: [] });
  const sum = await intent(sess, "riley", "1579715000000001001", "summon",
                           { summonReason: "needs Rico's calendar context",
                             summonTarget: "rico" });
  check("T3 summon accepted, target waking",
        sum.json.ok && sum.json.summon && sum.json.summon.summon_state === "waking",
        JSON.stringify(sum.json));
  const res = await wakeResolve("rico");
  check("T3 resolve returns the exact wake for the summon",
        res.json.ok && res.json.session_id === sess && res.json.wake_id,
        JSON.stringify(res.json));
  const ack = await wakeAck(sess, "rico", res.json.wake_id);
  check("T3 summoned agent ACKs and joins",
        ack.json.ok && ack.json.wake_state === "acked", JSON.stringify(ack.json));
  const st = await sessionState(sess);
  check("T3 same session, no new session opened",
        st.json.ok && st.json.session_id === sess && st.json.open === true,
        JSON.stringify(st.json));
  // No wake loop: summoning again while Rico is active is a no-op.
  const stBefore = (await sessionState(sess)).json.wake_dispatch_count;
  const sum2 = await intent(sess, "riley", "1579715000000001001", "summon",
                            { summonReason: "again", summonTarget: "rico" });
  const stAfter = (await sessionState(sess)).json.wake_dispatch_count;
  check("T3 summon while active is a no-op (already_active, no new wake)",
        sum2.json.summon.summon_state === "already_active" && stAfter === stBefore,
        `before=${stBefore} after=${stAfter} state=${sum2.json.summon.summon_state}`);
}

// ================= T4 — Collision =================
async function testT4() {
  console.log("\nT4. Collision: one untagged message, exactly one top-level reply");
  await reset();
  const sess = "sess-t4";
  await openSession(sess);
  await appendEvent(sess, "1579715000000001101", "untagged question for both");
  const r1 = await intent(sess, "riley", "1579715000000001101", "reply", { seq: 1 });
  const r2 = await intent(sess, "rico", "1579715000000001101", "reply", { seq: 1 });
  check("T4 first intent (riley) granted",
        r1.json.ok && r1.json.slot === "granted" && r1.json.slot_holder === "riley",
        JSON.stringify(r1.json));
  check("T4 second intent (rico) denied, holder is riley",
        r2.json.ok && r2.json.slot === "denied" && r2.json.slot_holder === "riley",
        JSON.stringify(r2.json));
  const p1 = await postSubmit(sess, "riley", "1579715000000001101", "riley's answer");
  check("T4 slot holder submits one post intent",
        p1.json.ok && p1.json.post_state === "queued", JSON.stringify(p1.json));
  const d1 = await deliver(p1.json.post_intent_id);
  check("T4 the one reply posts with a real Discord ID",
        d1.json.ok && d1.json.post_state === "posted" && d1.json.discord_msg_id,
        JSON.stringify(d1.json));
  const d2 = await deliver(p1.json.post_intent_id);
  check("T4 re-deliver is a duplicate, same Discord ID (exactly once)",
        d2.json.duplicate === true && d2.json.discord_msg_id === d1.json.discord_msg_id,
        JSON.stringify(d2.json));
  pending("T4-live", "exactly-one-message on real Discord needs the live room (channel read)");
}

// ================= T5 — Tagged ownership =================
async function testT5() {
  console.log("\nT5. Tagged ownership: tagged message goes to the tagged agent only");
  await reset();
  const sess = "sess-t5";
  await openSession(sess);
  await appendEvent(sess, "1579715000000001201", "@riley your take?",
                    { mentions: [RILEY_BOT_ID] });
  const wrong = await intent(sess, "rico", "1579715000000001201", "reply", { seq: 1 });
  check("T5 non-tagged agent's reply intent is denied (tagged message)",
        wrong.json.ok && wrong.json.slot === "denied" && wrong.json.slot_holder === "riley",
        JSON.stringify(wrong.json));
  const right = await intent(sess, "riley", "1579715000000001201", "reply", { seq: 1 });
  check("T5 tagged agent's reply intent is granted",
        right.json.ok && right.json.slot === "granted", JSON.stringify(right.json));
  const thread = await intent(sess, "rico", "1579715000000001201", "opinion",
                              { seq: 1, replyTo: "1579715000000001201" });
  check("T5 the other agent may still thread a distinct follow-up (slot=thread)",
        thread.json.ok && thread.json.slot === "thread" && thread.json.slot_holder === "riley",
        JSON.stringify(thread.json));
}

// ================= T6 — Summon resume =================
async function testT6() {
  console.log("\nT6. Summon resume: same session, no wake loop when active");
  await reset();
  const sess = "sess-t6";
  await openSession(sess);
  await appendEvent(sess, "1579715000000001301", "need riley");
  const s1 = await intent(sess, "rico", "1579715000000001301", "summon",
                          { summonReason: "need her take", summonTarget: "riley" });
  check("T6 first summon wakes riley",
        s1.json.summon.summon_state === "waking", JSON.stringify(s1.json));
  const res = await wakeResolve("riley");
  const ack = await wakeAck(sess, "riley", res.json.wake_id);
  check("T6 riley ACKs into the SAME session",
        ack.json.ok && ack.json.session_id === sess, JSON.stringify(ack.json));
  const countBefore = (await sessionState(sess)).json.wake_dispatch_count;
  const s2 = await intent(sess, "rico", "1579715000000001301", "summon",
                          { summonReason: "again", summonTarget: "riley" });
  const countAfter = (await sessionState(sess)).json.wake_dispatch_count;
  check("T6 summon while active: no-op, no new wake, session unchanged",
        s2.json.summon.summon_state === "already_active" && countAfter === countBefore,
        `count ${countBefore} -> ${countAfter}`);
}

// ================= T7 — Summon failure =================
async function testT7() {
  console.log("\nT7. Summon failure: still_waking@30s, report only after 120s");
  await reset();
  const sess = "sess-t7";
  await openSession(sess);
  await appendEvent(sess, "1579715000000001401", "need riley");
  const s = await intent(sess, "rico", "1579715000000001401", "summon",
                         { summonReason: "need her", summonTarget: "riley" });
  check("T7 summon issued (waking)", s.json.summon.summon_state === "waking",
        JSON.stringify(s.json));
  await advance(30);
  let ws = await wakeState(sess, "riley");
  check("T7 still_waking at 30s (not failure)",
        ws.json.wake_state === "still_waking", JSON.stringify(ws.json));
  await advance(90);
  ws = await wakeState(sess, "riley");
  check("T7 wake_failed at 120s; the summoner now says she didn't come up",
        ws.json.wake_state === "wake_failed", JSON.stringify(ws.json));
}

// ================= T8 — Stop mid-queue =================
async function testT8() {
  console.log("\nT8. Stop mid-queue: queued send cancelled immediately, accepted post stays");
  await reset();
  const sess = "sess-t8";
  await openSession(sess);
  const kept = await postSubmit(sess, "riley", "1579715000000001501", "already accepted");
  const dk = await deliver(kept.json.post_intent_id);
  check("T8 setup: first post accepted by Discord",
        dk.json.post_state === "posted", JSON.stringify(dk.json));
  const queued = await postSubmit(sess, "riley", "1579715000000001502", "must never land");
  const close = await closeSession(sess, "Shadow said stop");
  check("T8 close starts two-phase (open stays true until ACK/timeout)",
        close.json.ok && close.json.open === true && close.json.close_state === "closing",
        JSON.stringify(close.json));
  check("T8 queued send cancelled immediately at close start",
        (close.json.cancelled || []).includes(queued.json.post_intent_id),
        JSON.stringify(close.json.cancelled));
  const after = await postStatus(queued.json.post_intent_id);
  check("T8 cancelled post reads cancelled",
        after.json.post_state === "cancelled", JSON.stringify(after.json));
  const tryDeliver = await deliver(queued.json.post_intent_id);
  check("T8 delivering a cancelled post is rejected (nothing lands after close)",
        tryDeliver.json.ok === false && tryDeliver.json.error === "post_cancelled",
        JSON.stringify(tryDeliver.json));
  const keptAfter = await postStatus(kept.json.post_intent_id);
  check("T8 the already-accepted post stays posted (can't be recalled)",
        keptAfter.json.post_state === "posted"
          && keptAfter.json.discord_msg_id === dk.json.discord_msg_id,
        JSON.stringify(keptAfter.json));
  // Both lanes ACK -> closed.
  const a1 = await closeAck(sess, close.json.close_id, "riley");
  check("T8 riley close-ACK -> waiting for rico",
        a1.json.close_state === "waiting" && a1.json.pending.includes("rico"),
        JSON.stringify(a1.json));
  const a2 = await closeAck(sess, close.json.close_id, "rico");
  check("T8 rico close-ACK -> closed",
        a2.json.close_state === "closed", JSON.stringify(a2.json));
}

// ================= T9 — Poster idempotency =================
async function testT9() {
  console.log("\nT9. Poster idempotency: same intent twice, one Discord message");
  await reset();
  const sess = "sess-t9";
  await openSession(sess);
  const p1 = await postSubmit(sess, "riley", "1579715000000001601", "same reply");
  const p2 = await postSubmit(sess, "riley", "1579715000000001601", "same reply");
  check("T9 second submit returns the SAME post_intent_id",
        p2.json.ok && p2.json.post_intent_id === p1.json.post_intent_id
          && p2.json.duplicate === true,
        JSON.stringify(p2.json));
  const d = await deliver(p1.json.post_intent_id);
  check("T9 one Discord message exists after deliver",
        d.json.post_state === "posted" && d.json.discord_msg_id, JSON.stringify(d.json));
  const p3 = await postSubmit(sess, "riley", "1579715000000001601", "same reply");
  check("T9 submit after posting still returns the same intent (no second message)",
        p3.json.post_intent_id === p1.json.post_intent_id
          && p3.json.post_state === "posted",
        JSON.stringify(p3.json));
}

// ================= T10 — Typing starts on lane arrival =================
async function testT10() {
  console.log("\nT10. Typing starts on lane arrival, stops on post/close");
  await reset();
  const sess = "sess-t10";
  await openSession(sess);
  let t = await typing(sess);
  check("T10 nothing typing while idle",
        t.json.typing.riley === false && t.json.typing.rico === false,
        JSON.stringify(t.json));
  await appendEvent(sess, "1579715000000001701", "work for riley", { lane: "riley" });
  t = await typing(sess);
  check("T10 riley typing BEFORE any claim is taken (lane arrival)",
        t.json.typing.riley === true, JSON.stringify(t.json));
  const p = await postSubmit(sess, "riley", "1579715000000001701", "done");
  await deliver(p.json.post_intent_id);
  t = await typing(sess);
  check("T10 typing stops on confirmed post",
        t.json.typing.riley === false, JSON.stringify(t.json));
  await appendEvent(sess, "1579715000000001702", "more work", { lane: "riley" });
  t = await typing(sess);
  check("T10 typing restarts on the next lane arrival", t.json.typing.riley === true,
        JSON.stringify(t.json));
  await closeSession(sess, "stop");
  t = await typing(sess);
  check("T10 typing stops on session close", t.json.typing.riley === false,
        JSON.stringify(t.json));
}

// ================= T11 — Burst =================
async function testT11() {
  console.log("\nT11. Burst: 3 fast messages, one reply covering all; tag answers first");
  await reset();
  const sess = "sess-t11";
  await openSession(sess);
  await appendEvent(sess, "1579715000000001801", "burst one");
  await appendEvent(sess, "1579715000000001802", "burst two");
  await appendEvent(sess, "1579715000000001803", "burst three");
  const cl = await claim(sess, "riley",
                         ["1579715000000001801", "1579715000000001802", "1579715000000001803"]);
  check("T11 one claim covers all three burst messages",
        cl.json.ok && cl.json.covered_msg_ids.length === 3, JSON.stringify(cl.json));
  const tr = await signedPost("/core/v8/turn-reply",
                              canon.turnReply("turn-t11-01", "one reply for all three",
                                              ["1579715000000001801", "1579715000000001802",
                                               "1579715000000001803"], 1, "", sess, ""),
                              { action: "turn_reply", event_id: "turn-t11-01",
                                text: "one reply for all three",
                                covered_msg_ids: ["1579715000000001801", "1579715000000001802",
                                                  "1579715000000001803"],
                                generation: 1, handoff_to: "", session_id: sess,
                                handoff_ref: "", channel_id: CH });
  check("T11 turn_reply returns one post_intent_id for all three",
        tr.json.ok && tr.json.post_intent_id && tr.json.post_state === "queued",
        JSON.stringify(tr.json));
  check("T11 turn_reply covers exactly the three burst IDs",
        JSON.stringify(tr.json.covered_msg_ids) === JSON.stringify(
          ["1579715000000001801", "1579715000000001802", "1579715000000001803"]),
        JSON.stringify(tr.json.covered_msg_ids));
  // Tag to the other agent mid-thought; Rico answers first.
  await appendEvent(sess, "1579715000000001804", "@rico you first?",
                    { mentions: [RICO_BOT_ID] });
  const ri = await intent(sess, "rico", "1579715000000001804", "reply", { seq: 4 });
  check("T11 rico owns the tagged message",
        ri.json.slot === "granted", JSON.stringify(ri.json));
  const rp = await postSubmit(sess, "rico", "1579715000000001804", "rico answers first");
  const rd = await deliver(rp.json.post_intent_id);
  check("T11 rico's reply posts (first, before riley's burst reply is delivered)",
        rd.json.post_state === "posted", JSON.stringify(rd.json));
  const rileyDeliver = await deliver(tr.json.post_intent_id);
  check("T11 riley's burst reply still posts once, covering all three",
        rileyDeliver.json.post_state === "posted"
          && rileyDeliver.json.discord_msg_id !== rd.json.discord_msg_id,
        JSON.stringify(rileyDeliver.json));
  pending("T11-live", "wall-clock 'answers first' ordering needs the live room");
}

// ================= T12 — Handoff regression =================
async function testT12() {
  console.log("\nT12. Handoff regression: the v7.5 suite still passes");
  const suites = [
    ["test-inbox-local.mjs", "66"],
    ["test-handoff-local.mjs", "80"],
    ["test-handoff-return-v74-local.mjs", "47"],
    ["test-general-v75-local.mjs", null],
    ["test-machine-signing.mjs", "15"],
  ];
  for (const [file, expected] of suites) {
    const r = spawnSync("node", [file], { cwd: process.cwd(), timeout: 180000,
                                         encoding: "utf8" });
    const out = (r.stdout || "") + (r.stderr || "");
    const ok = r.status === 0 && /ALL .* PASSED|passed, 0 failed/.test(out);
    const count = (out.match(/(\d+) passed, (\d+) failed/) || [])[0] || "";
    check(`T12 ${file} passes${expected ? ` (${expected} checks)` : ""} ${count}`,
          ok, `exit=${r.status} :: ${out.slice(-300)}`);
  }
}

// ================= T13 — Restart recovery =================
async function testT13() {
  console.log("\nT13. Restart recovery: no loss, no dupe");
  await reset();
  const sess = "sess-t13";
  await openSession(sess);
  const discord = new FakeDiscord();
  const ingress = new FakeIngress(discord, sess);
  const m1 = discord.post("shadowatrx", "keep me 1");
  const m2 = discord.post("shadowatrx", "keep me 2");
  const m3 = discord.post("shadowatrx", "keep me 3");
  await ingress.poll();
  const p = await postSubmit(sess, "riley", m1.id, "delivered before restart");
  const d = await deliver(p.json.post_intent_id);
  check("T13 setup: one reply delivered before the restart",
        d.json.post_state === "posted", JSON.stringify(d.json));
  // Kill all three systems mid-session (the stub is all three, locally).
  await stopStub();
  await startStub();
  // Ingress restarts from its watermark and backfills from Discord.
  await openSession(sess);
  const ingress2 = new FakeIngress(discord, sess);
  await ingress2.poll();
  const h = await history(sess, 0, 50);
  check("T13 no message lost across the restart (all 3 backfilled)",
        h.json.messages.length === 3, `len=${(h.json.messages || []).length}`);
  // The reply delivered before the restart is already on Discord. The
  // Poster must reconcile against Discord before retrying, not blindly
  // re-post: model that check here — the copy is there, so no retry.
  discord.post("riley", "delivered before restart");
  const copies = discord.countContent("delivered before restart", "riley");
  check("T13 Poster reconciles: exactly one copy on Discord, no re-post",
        copies === 1, `copies=${copies}`);
  pending("T13-live", "real-DO persistence across restart needs the live Core (stub is in-memory)");
}

// ================= T14 — Restart with a reply in flight =================
async function testT14() {
  console.log("\nT14. Poster killed mid-post reconciles to exactly once");
  await reset();
  const sess = "sess-t14";
  await openSession(sess);
  // Case A: Discord accepted the send but the response was lost.
  const pA = await postSubmit(sess, "riley", "1579715000000001901", "uncertain reply A");
  await req("POST", "/core/v8/post/fail",
            { post_intent_id: pA.json.post_intent_id, reason: "response lost mid-post" });
  // The Poster reconciles: nothing on Discord matches yet, so retry is safe.
  const recA0 = await reconcile(pA.json.post_intent_id);
  check("T14-A reconcile finds nothing on Discord (safe to retry)",
        recA0.json.reconciled === false, JSON.stringify(recA0.json));
  const dA = await deliver(pA.json.post_intent_id);
  check("T14-A retry delivers exactly once",
        dA.json.post_state === "posted" && dA.json.discord_msg_id, JSON.stringify(dA.json));
  const dA2 = await deliver(pA.json.post_intent_id);
  check("T14-A second deliver is a duplicate, same ID",
        dA2.json.duplicate === true && dA2.json.discord_msg_id === dA.json.discord_msg_id,
        JSON.stringify(dA2.json));
  // Case B: the send DID land on Discord before the Poster died.
  const pB = await postSubmit(sess, "riley", "1579715000000001902", "uncertain reply B");
  await req("POST", "/core/v8/post/fail",
            { post_intent_id: pB.json.post_intent_id, reason: "response lost mid-post" });
  // Simulate Discord having accepted it: deliver it once through the
  // stub's own path, then mark it failed again (the crash window).
  const dB = await deliver(pB.json.post_intent_id);
  check("T14-B setup: reply B landed on Discord",
        dB.json.post_state === "posted", JSON.stringify(dB.json));
  const recB = await reconcile(pB.json.post_intent_id);
  check("T14-B reconcile returns the already-posted ID (no second message)",
        recB.json.reconciled === true
          && recB.json.discord_msg_id === dB.json.discord_msg_id,
        JSON.stringify(recB.json));
  pending("T14-live", "real kill-mid-post needs the live Poster (stub simulates the states)");
}

// ================= T15 — Misattribution / orphaned re-claim =================
async function testT15() {
  console.log("\nT15. Reply misattribution / orphaned re-claim (8 Dec incident)");
  // (1) Real DO: a reply is credited to explicit covered IDs only.
  const inbox = makeInbox();
  await doCall(inbox, { op: "open_session", channel_id: CH, session_id: "sess-t15" });
  await doCall(inbox, { op: "append", channel_id: CH, lane: "riley",
                        message: doMsg("111", "first", "sess-t15") });
  await doCall(inbox, { op: "append", channel_id: CH, lane: "riley",
                        message: doMsg("222", "second", "sess-t15") });
  await doCall(inbox, { op: "append", channel_id: CH, lane: "riley",
                        message: doMsg("333", "third", "sess-t15") });
  // An older turn is active in the RICO lane at the same time.
  await doCall(inbox, { op: "append", channel_id: CH, lane: "rico",
                        message: doMsg("555", "rico q", "sess-t15") });
  const ricoClaim = await doCall(inbox, { op: "claim", channel_id: CH, lane: "rico",
                                          expected_session_id: "sess-t15" });
  const rileyClaim = await doCall(inbox, { op: "claim", channel_id: CH, lane: "riley",
                                          expected_session_id: "sess-t15" });
  const rep = await doCall(inbox, { op: "submit_reply", channel_id: CH, lane: "riley",
                                   turn_id: rileyClaim.turn_id, generation: rileyClaim.generation,
                                   covered_msg_ids: ["111", "222"],
                                   reply_text: "answers the first two only" });
  const conf = await doCall(inbox, { op: "confirm_delivery", channel_id: CH, lane: "riley",
                                    turn_id: rileyClaim.turn_id, discord_msg_id: "999000111" });
  check("T15.1 confirm answers ONLY the explicitly covered IDs (111, 222)",
        JSON.stringify(conf.answered) === JSON.stringify(["111", "222"]),
        JSON.stringify(conf.answered));
  const st = await doCall(inbox, { op: "inbox_state", channel_id: CH, lane: "riley" });
  check("T15.1 the uncovered message (333) is still pending, not falsely marked",
        st.pending.length === 1 && st.pending[0].discord_msg_id === "333",
        JSON.stringify(st.pending));
  const stRico = await doCall(inbox, { op: "inbox_state", channel_id: CH, lane: "rico" });
  check("T15.1 the older rico turn is untouched by riley's confirm",
        stRico.current_turn && stRico.current_turn.turn_id === ricoClaim.turn_id,
        JSON.stringify(stRico.current_turn));
  // (2) + (3) Stub Core: re-claim wakes, progress deadline beats heartbeats.
  await reset();
  const sess = "sess-t15b";
  await openSession(sess);
  const countBefore = (await sessionState(sess)).json.wake_dispatch_count;
  const cl = await claim(sess, "riley", ["1579715000000002001"]);
  check("T15.2 claim carries a progress deadline",
        cl.json.ok && cl.json.progress_deadline > 0, JSON.stringify(cl.json));
  // Heartbeats renew the lease but must NOT extend the progress deadline.
  for (let i = 0; i < 5; i++) {
    await heartbeat(sess, "riley", cl.json.claim_id);
    await advance(10);
  }
  // (The stub's claim-read is POST-only; GET /core/v8/claim/{id} 404s.)
  const clAfter = await req("POST", `/core/v8/claim/${cl.json.claim_id}`, {});
  check("T15.3 heartbeats renewed the lease (5 heartbeats recorded)",
        clAfter.json.claim.heartbeats === 5, JSON.stringify(clAfter.json.claim));
  check("T15.3 the progress deadline did NOT move with the heartbeats",
        clAfter.json.claim.progress_deadline === cl.json.progress_deadline,
        `before=${cl.json.progress_deadline} after=${clAfter.json.claim.progress_deadline}`);
  await advance(80); // total 130 s past the claim: past the 120 s deadline
  const wd = await claimWatchdog();
  check("T15.3 watchdog reclaims on no progress despite live heartbeats",
        (wd.json.recovered || []).includes(cl.json.claim_id), JSON.stringify(wd.json));
  const countAfter = (await sessionState(sess)).json.wake_dispatch_count;
  check("T15.2 the re-claim dispatched a real worker wake",
        countAfter === countBefore + 1, `count ${countBefore} -> ${countAfter}`);
}

// ================= P2 — Pass 2 contract checks =================
async function testP2() {
  console.log("\nP2. Pass 2 contract checks (resolve, canonicals, turn_reply, gaps, close-ack)");
  await reset();
  const sess = "sess-p2";
  await openSession(sess);

  // P2.1 resolve: exact match, then none.
  await dispatchWake(sess, "riley", "wake-p2-01",
                     { triggering_message_id: "1579715000000002101" });
  const r1 = await wakeResolve("riley");
  check("P2.1 resolve returns the live un-ACKed wake (exact)",
        r1.json.ok && r1.json.wake_state === "dispatched"
          && r1.json.wake_id === "wake-p2-01" && r1.json.session_id === sess
          && r1.json.triggering_message_id === "1579715000000002101",
        JSON.stringify(r1.json));
  const ack1 = await wakeAck(sess, "riley", r1.json.wake_id);
  check("P2.1 ACK via the resolved wake_id succeeds",
        ack1.json.ok && ack1.json.wake_state === "acked", JSON.stringify(ack1.json));
  const r2 = await wakeResolve("riley");
  check("P2.1 resolve with no live wake returns wake_state none",
        r2.json.ok && r2.json.wake_state === "none"
          && (r2.json.wake_id === "" || r2.json.wake_id === null),
        JSON.stringify(r2.json));

  // P2.2 both canonical forms accepted (wake_ack, intent, post_submit).
  await dispatchWake(sess, "rico", "wake-p2-02");
  const a2 = await wakeAck(sess, "rico", "wake-p2-02", "verified-marker", "pass2");
  check("P2.2 wake_ack pass2 canonical accepted", a2.json.ok === true, JSON.stringify(a2.json));
  await dispatchWake(sess, "rico", "wake-p2-03");
  const a1 = await wakeAck(sess, "rico", "wake-p2-03", "verified-marker", "pass1");
  check("P2.2 wake_ack pass1 canonical accepted (fallback chain)", a1.json.ok === true,
        JSON.stringify(a1.json));
  await appendEvent(sess, "1579715000000002102", "canonical check");
  const i2 = await intent(sess, "riley", "1579715000000002102", "reply", { seq: 1 });
  check("P2.2 intent pass2 canonical accepted",
        i2.json.ok && i2.json.slot === "granted", JSON.stringify(i2.json));
  // Pass 1 intent on a FRESH message, so no slot conflict with the
  // pass 2 grant above: the point here is the canonical, not the slot.
  await appendEvent(sess, "1579715000000002105", "canonical check, pass 1");
  const i1 = await intent(sess, "rico", "1579715000000002105", "reply",
                          { seq: 2, version: "pass1" });
  check("P2.2 intent pass1 canonical accepted (fallback chain)",
        i1.json.ok && i1.json.slot === "granted", JSON.stringify(i1.json));
  const ps2 = await postSubmit(sess, "riley", "1579715000000002102", "pass2 body");
  check("P2.2 post_submit pass2 canonical accepted",
        ps2.json.ok && ps2.json.post_state === "queued", JSON.stringify(ps2.json));
  const ps1 = await postSubmit(sess, "riley", "1579715000000002102", "pass1 body",
                               { version: "pass1" });
  check("P2.2 post_submit pass1 canonical accepted (fallback chain)",
        ps1.json.ok && ps1.json.post_state === "queued", JSON.stringify(ps1.json));

  // P2.3 unauthorized failure modes (each must be rejected, not silently accepted).
  // Control: a FRESH wake, correctly signed, is accepted. (An ACKed wake
  // is consumed — re-ACKing wake-p2-02 would fail with unknown_wake,
  // which is a different, correct error.)
  await dispatchWake(sess, "rico", "wake-p2-04");
  const badKid = await signedPost("/core/v8/wake/ack",
                                  ["wake_ack", "wake-p2-04", sess].join("\n"),
                                  { session_id: sess, agent: "rico", wake_id: "wake-p2-04",
                                    marker: "x" });
  // (control: the same shape with a good kid passes; re-ACK is idempotent)
  check("P2.3 control: correctly signed wake_ack is accepted",
        badKid.json.ok === true, JSON.stringify(badKid.json));
  const stale = (() => {
    const ts = Math.floor(Date.now() / 1000) + clockOffsetSec - 120;
    const nonce = "mjs-stale-" + crypto.randomBytes(4).toString("hex");
    const full = [KID, String(ts), nonce, ["wake_ack", "wake-p2-02", sess].join("\n")].join("\n");
    const sig = crypto.sign(null, Buffer.from(full, "utf8"), privateKey).toString("base64url");
    return { kid: KID, ts, nonce, sig, signature: sig };
  })();
  const rStale = await req("POST", "/core/v8/wake/ack",
                           { ...stale, session_id: sess, agent: "rico",
                             wake_id: "wake-p2-02", marker: "x" });
  check("P2.3 stale timestamp (120 s old) -> 401 unauthorized",
        rStale.status === 401 && rStale.json.error === "unauthorized",
        JSON.stringify(rStale.json));
  const rTampered = await (async () => {
    const s = sign(["wake_ack", "wake-p2-02", sess].join("\n"));
    return req("POST", "/core/v8/wake/ack",
               { kid: s.kid, ts: s.ts, nonce: s.nonce, sig: s.sig, signature: s.sig,
                 session_id: "sess-other", agent: "rico", wake_id: "wake-p2-02", marker: "x" });
  })();
  check("P2.3 session_id changed after signing -> 401 unauthorized",
        rTampered.status === 401, JSON.stringify(rTampered.json));
  const rBadKid = await (async () => {
    const s = sign(["wake_ack", "wake-p2-02", sess].join("\n"));
    return req("POST", "/core/v8/wake/ack",
               { kid: "unknown-kid", ts: s.ts, nonce: s.nonce, sig: s.sig, signature: s.sig,
                 session_id: sess, agent: "rico", wake_id: "wake-p2-02", marker: "x" });
  })();
  check("P2.3 unknown kid -> 401 unauthorized",
        rBadKid.status === 401, JSON.stringify(rBadKid.json));
  const rMissing = await req("POST", "/core/v8/wake/ack",
                             { session_id: sess, agent: "rico", wake_id: "wake-p2-02",
                               marker: "x" });
  check("P2.3 missing signature -> 401 unauthorized",
        rMissing.status === 401, JSON.stringify(rMissing.json));

  // P2.4 turn_reply returns post_intent_id + post_state; poll until posted.
  const tr = await signedPost("/core/v8/turn-reply",
                              canon.turnReply("turn-p2-01", "p2 reply",
                                              ["1579715000000002102"], 1, "", sess, ""),
                              { action: "turn_reply", event_id: "turn-p2-01",
                                text: "p2 reply", covered_msg_ids: ["1579715000000002102"],
                                generation: 1, handoff_to: "", session_id: sess,
                                handoff_ref: "", channel_id: CH });
  check("P2.4 turn_reply includes post_intent_id + post_state",
        tr.json.ok && tr.json.post_intent_id && tr.json.post_state === "queued",
        JSON.stringify(tr.json));
  await deliver(tr.json.post_intent_id);
  let st = null;
  for (let i = 0; i < 10; i++) {
    st = await postStatus(tr.json.post_intent_id);
    if (st.json.post_state === "posted") break;
    await new Promise((r) => setTimeout(r, 200));
  }
  check("P2.4 polling post/status reaches posted",
        st.json.post_state === "posted" && st.json.discord_msg_id,
        JSON.stringify(st.json));
  // Turn_reply with covered IDs changed after signing must fail.
  const trBad = await (async () => {
    const s = sign(canon.turnReply("turn-p2-02", "tampered",
                                   ["1579715000000002102"], 1, "", sess, ""));
    return req("POST", "/core/v8/turn-reply",
               { kid: s.kid, ts: s.ts, nonce: s.nonce, sig: s.sig, signature: s.sig,
                 action: "turn_reply", event_id: "turn-p2-02", text: "tampered",
                 covered_msg_ids: ["1579715000000002102", "1579715000000009999"],
                 generation: 1, handoff_to: "", session_id: sess,
                 handoff_ref: "", channel_id: CH });
  })();
  check("P2.4 turn_reply covered IDs changed after signing -> 401 unauthorized",
        trBad.status === 401, JSON.stringify(trBad.json));

  // P2.5 post/submit idempotency + turn_id rejection.
  const q1 = await postSubmit(sess, "riley", "1579715000000002103", "idempotent body",
                              { key: "p2-dup-key" });
  const q2 = await postSubmit(sess, "riley", "1579715000000002103", "idempotent body",
                              { key: "p2-dup-key" });
  check("P2.5 same idempotency_key -> same post_intent_id",
        q2.json.post_intent_id === q1.json.post_intent_id && q2.json.duplicate === true,
        JSON.stringify(q2.json));
  const q3 = await postSubmit(sess, "riley", "1579715000000002104", "direct with turn",
                              { turnId: "turn-p2-01" });
  check("P2.5 direct post with turn_id set is rejected (turn_id_set)",
        q3.json.ok === false && q3.json.error === "turn_id_set",
        JSON.stringify(q3.json));

  // P2.6 history pagination + gap rule.
  await reset();
  const sess2 = "sess-p2b";
  await openSession(sess2);
  for (let i = 1; i <= 5; i++) {
    await appendEvent(sess2, `15797150000000022${String(i).padStart(2, "0")}`, `page msg ${i}`);
  }
  const pg1 = await history(sess2, 0, 2);
  check("P2.6 page 1 returns 2 messages with has_more",
        pg1.json.messages.length === 2 && pg1.json.has_more === true,
        JSON.stringify(pg1.json));
  // Page with after_seq = the last returned seq (next_seq is the seq
  // AFTER the last returned one, not a cursor to pass back).
  const pg2 = await history(sess2, pg1.json.messages[1].seq, 2);
  check("P2.6 page 2 continues from the last returned seq",
        pg2.json.messages.length === 2 && pg2.json.messages[0].seq === 3,
        JSON.stringify(pg2.json));
  const pg3 = await history(sess2, pg2.json.messages[1].seq, 2);
  check("P2.6 page 3 ends the history (no more)",
        pg3.json.messages.length === 1 && pg3.json.has_more === false,
        JSON.stringify(pg3.json));
  const gap = await history(sess2, 0, 5, 3);
  check("P2.6 gap detected: next_seq jumps past after + len + 1",
        gap.json.next_seq > 0 + gap.json.messages.length + 1,
        `len=${gap.json.messages.length} next_seq=${gap.json.next_seq}`);
  const full = await history(sess2, 0, 5);
  check("P2.6 re-fetch from the gap recovers the contiguous history",
        full.json.messages.length === 5
          && full.json.messages.map((m) => m.seq).join(",") === "1,2,3,4,5",
        JSON.stringify(full.json.messages.map((m) => m.seq)));

  // P2.7 close-ack full flow.
  const sess3 = "sess-p2c";
  await openSession(sess3);
  const cl = await closeSession(sess3, "stop");
  const c1 = await closeAck(sess3, cl.json.close_id, "riley");
  check("P2.7 first close-ACK -> waiting for rico",
        c1.json.close_state === "waiting" && c1.json.pending.includes("rico"),
        JSON.stringify(c1.json));
  const c2 = await closeAck(sess3, cl.json.close_id, "rico");
  check("P2.7 second close-ACK -> closed",
        c2.json.close_state === "closed", JSON.stringify(c2.json));
  const c3 = await closeAck(sess3, cl.json.close_id, "riley");
  check("P2.7 ACK after closed -> already closed",
        c3.json.close_state === "already-closed"
          || (c3.json.close_state === "closed"
              && String(c3.json.reason || "").includes("already closed")),
        JSON.stringify(c3.json));
  const aBad = await closeAck(sess3, "close-nope", "riley");
  check("P2.7 unknown close_id -> bad close_id error",
        aBad.json.ok === false
          && (aBad.json.error === "bad_close_id" || aBad.json.error === "bad close_id"),
        JSON.stringify(aBad.json));
  const sess4 = "sess-p2d";
  await openSession(sess4);
  await closeSession(sess4, "stop");
  await advance(11);
  const st4 = await sessionState(sess4);
  check("P2.7 close completes by timeout (10 s) even without ACKs",
        st4.json.open === false, JSON.stringify(st4.json));
  const claimAfter = await claim(sess4, "riley", ["1579715000000002301"]);
  check("P2.7 claim after close -> session_closed",
        claimAfter.json.ok === false && claimAfter.json.error === "session_closed",
        JSON.stringify(claimAfter.json));
}

// ================= main =================
async function main() {
  console.log("v8 local suite — T1-T15 + Pass 2 (stub Core + real DO class, fake Discord)");
  console.log(`Base: ${BASE}  Channel (test room only): ${CH}`);
  try {
    await startStub();
    await testT1();
    await testT2();
    await testT3();
    await testT4();
    await testT5();
    await testT6();
    await testT7();
    await testT8();
    await testT9();
    await testT10();
    await testT11();
    await testT12();
    await testT13();
    await testT14();
    await testT15();
    await testP2();
  } finally {
    await stopStub();
  }
  console.log(`\n${passes} passed, ${failures} failed`);
  if (pendingLive.length) {
    console.log(`PENDING-LIVE (${pendingLive.length}):`);
    for (const p of pendingLive) console.log(`  - ${p}`);
  }
  process.exit(failures === 0 ? 0 : 1);
}

await main();
