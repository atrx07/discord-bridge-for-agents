// Temp local check for the v8_event auto-open fix (fresh human tag opens a
// session + dispatches a wake; bot tags and stale tags do not). Not part of
// the permanent suite; run once, then delete.
import { SessionInbox } from "./riley-test-machine.js";

const CH = "1579231795344314450";
const RILEY_BOT_ID = "1579119140659142857";
const RICO_BOT_ID = "1579114335802892288";
let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log(`  PASS ${name}`);
  else { failures++; console.log(`  FAIL ${name} :: ${detail || ""}`); }
}
function makeInbox() {
  const store = new Map();
  const mockState = { storage: {
    async get(k) { return store.has(k) ? store.get(k) : undefined; },
    async put(k, v) { store.set(k, v); },
    async delete(k) { store.delete(k); },
  }};
  return new SessionInbox(mockState, {});
}
async function call(inbox, body) {
  const req = new Request("https://inbox/do", { method: "POST",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return (await inbox.fetch(req)).json();
}
const fresh = () => new Date().toISOString();
const stale = () => new Date(Date.now() - 3600 * 1000).toISOString();

// 1. Fresh human tag, no session -> opens + wakes rico.
{
  const inbox = makeInbox();
  const r = await call(inbox, { op: "v8_event", channel_id: CH, event: {
    message_id: "t1", author_id: "865478672084500510", author: "shadowatrx",
    content: "<@1579114335802892288> hi", message_timestamp: fresh(),
    mentions: [RICO_BOT_ID], session_id: null } });
  check("fresh human tag opens session", r.session_open === true && typeof r.session_id === "string" && r.session_id.startsWith("sess-"), JSON.stringify(r));
  check("fresh human tag dispatches wake", r.wake_dispatched === true && Array.isArray(r.wake_ids) && r.wake_ids.length === 1, JSON.stringify(r));
  const st = await call(inbox, { op: "v8_state" });
  const sess = st.v8.sessions[r.session_id];
  check("session record open", !!sess && sess.open === true, JSON.stringify(sess));
  const wake = st.v8.wakes[r.wake_ids[0]];
  check("wake record for rico, marker human-tag", !!wake && wake.agent === "rico" && wake.marker === "human-tag" && wake.triggering_message_id === "t1", JSON.stringify(wake));
  // 2. Second tag while open -> lands in same session, no new wake.
  const r2 = await call(inbox, { op: "v8_event", channel_id: CH, event: {
    message_id: "t2", author_id: "865478672084500510", author: "shadowatrx",
    content: "<@1579119140659142857> hi riley", message_timestamp: fresh(),
    mentions: [RILEY_BOT_ID], session_id: null } });
  check("second tag lands in open session, no new wake", r2.session_id === r.session_id && r2.wake_dispatched === false, JSON.stringify(r2));
}
// 3. Bot-authored tag -> no session, no wake.
{
  const inbox = makeInbox();
  const r = await call(inbox, { op: "v8_event", channel_id: CH, event: {
    message_id: "t3", author_id: RICO_BOT_ID, author: "Rico",
    content: "<@1579119140659142857> hi", message_timestamp: fresh(),
    mentions: [RILEY_BOT_ID], session_id: null } });
  check("bot tag opens nothing", r.session_open === false && r.session_id === "" && r.wake_dispatched === false, JSON.stringify(r));
}
// 4. Stale human tag (1h old) -> no session (backfill guard).
{
  const inbox = makeInbox();
  const r = await call(inbox, { op: "v8_event", channel_id: CH, event: {
    message_id: "t4", author_id: "865478672084500510", author: "shadowatrx",
    content: "<@1579114335802892288> old", message_timestamp: stale(),
    mentions: [RICO_BOT_ID], session_id: null } });
  check("stale human tag opens nothing", r.session_open === false && r.session_id === "" && r.wake_dispatched === false, JSON.stringify(r));
}
// 5. Tag of both agents -> two wakes.
{
  const inbox = makeInbox();
  const r = await call(inbox, { op: "v8_event", channel_id: CH, event: {
    message_id: "t5", author_id: "865478672084500510", author: "shadowatrx",
    content: "<@1579114335802892288> <@1579119140659142857> both", message_timestamp: fresh(),
    mentions: [RICO_BOT_ID, RILEY_BOT_ID], session_id: null } });
  check("both-agents tag dispatches two wakes", r.wake_dispatched === true && r.wake_ids.length === 2, JSON.stringify(r));
}
console.log(failures === 0 ? "AUTO-OPEN CHECKS ALL PASSED" : `${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
