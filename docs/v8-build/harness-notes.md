# v8 test harness — build log

Test room only: **#riley-test `1579231795344314450`**. Never
#general-chat (`1579078115546898613`) — the live runner refuses any
other channel id and any base outside its allowlist. No real keys or
tokens anywhere: every signature here uses the local test keypair in
`v8-build/test-keys/` (kid `riley-pilot-01`, test-only, 600 on the
private key). No deploy, no service restarts, no real Discord message
during local tests.

## Files

| File | What it is |
|---|---|
| `riley_simulator.py` | Fake Riley client (stdlib + openssl). Pass 1 + Pass 2 shapes, `--canonical pass1\|pass2`, scenario JSON + single-command modes. |
| `v8_core_stub.py` | Fake v8 Core on `127.0.0.1:8765` (test port 8766/8771 for the runners). In-memory; verifies Ed25519 against the test pubkey. |
| `v8-build/test-keys/` | Test-only Ed25519 keypair (`test-riley-ed25519.pem` 600, `.pub.pem`, `.jwk.json`) + README. The real Riley key is NOT here and must never be put here. |
| `v8-build/scenarios/*.json` | 11 scripted scenarios (Pass 2) + 5 Pass 1 re-runs. |
| `test-v8-simulator-local.py` | Python runner: 11 Pass 2 scenarios + 5 Pass 1 re-runs + 17 auth negatives (N1–N13) + setup. **34 passed, 0 failed.** |
| `test-v8-suite-local.mjs` | T1–T15 + Pass 2 checks, JS-signed (node:crypto — a second signing implementation, cross-checks the Python one). Spawns its own stub on port 8771 with a fresh JS-generated keypair. **108 passed, 0 failed, 5 PENDING-LIVE.** |
| `test-v8-live-test-room.py` | Live test-room runner (L1–L7). **Not executed by the builder** — hand to the coordinator. Self-test verified against the stub: **7 passed, 0 failed.** |

## What each T-test checks (test-v8-suite-local.mjs)

- **T1** Ingress keeps polling while Core is down, backfills the 2 missed messages on restart, dedups re-appends. (A durable Core holding all 5 in one history is PENDING-LIVE — the stub is in-memory.)
- **T2** Wake failure is visible: `dispatched` at 0 s, `still_waking` at 30 s, `wake_failed` only at 120 s (`fails_at_s: 120`).
- **T3** Authenticated summon wakes; a plain bot mention wakes nothing. Resolve → ACK → same session; summon while active is a no-op.
- **T4** Collision: first intent granted, second denied with `slot_holder`; one post intent, one Discord message, re-deliver is a duplicate. (Real-Discord exactly-once count is PENDING-LIVE.)
- **T5** Tagged ownership: non-tagged agent's reply denied; tagged agent granted; the other may still thread an `opinion` (`slot: "thread"`).
- **T6** Summon resume: same session, no wake loop when active.
- **T7** Summon failure only after 120 s.
- **T8** Stop mid-queue: two-phase close (`open` stays true until ACK/timeout), queued send cancelled immediately, delivering a cancelled post is rejected, the already-accepted post stays posted; both lanes ACK → closed.
- **T9** Poster idempotency: same idempotency key → same `post_intent_id`; submit after posting returns the same intent.
- **T10** Typing starts on lane arrival (before any claim), stops on confirmed post, restarts on the next arrival, stops on close.
- **T11** Burst: one claim covers all 3 messages; one `turn_reply` covers exactly the 3; a mid-thought tag to Rico is answered first. (Wall-clock ordering is PENDING-LIVE.)
- **T12** Handoff regression: `test-inbox-local.mjs` (66), `test-handoff-local.mjs` (80), `test-handoff-return-v74-local.mjs` (47), `test-general-v75-local.mjs` (51), `test-machine-signing.mjs` (15) — all pass as subprocesses.
- **T13** Restart recovery: no message lost across the restart (all 3 backfilled); the Poster reconciles against Discord before retrying (exactly one copy, no re-post). (Real-DO persistence is PENDING-LIVE.)
- **T14** Poster killed mid-post: reconcile finds nothing → safe retry → exactly once; reconcile finds the landed copy → no second message. (Real kill-mid-post is PENDING-LIVE.)
- **T15** (1) Real `SessionInbox` class: confirm answers ONLY the explicitly covered IDs; the uncovered message stays pending; the older rico turn is untouched. (2) Re-claim dispatches a real worker wake (`wake_dispatch_count +1`). (3) Progress deadline fires despite 5 heartbeats — heartbeats renew the lease, never the deadline.

## Pass 2 checks (P2 section of the .mjs suite + simulator runner)

- **Resolve**: exact live wake (wake_id, session, `triggering_message_id`) and `wake_state: "none"` when there is none.
- **Canonicals**: wake_ack / intent / post_submit accepted in BOTH Pass 2 and Pass 1 forms (fallback chain, mirroring the Worker's v7.3/v7.2/v7.1 chain).
- **Unauthorized modes**: stale ts (120 s), session_id changed after signing, unknown kid, missing signature, turn_reply covered IDs changed after signing — all 401.
- **turn_reply**: returns `post_intent_id` + `post_state`; polling `post/status` reaches `posted`.
- **post/submit**: same idempotency key → same intent; direct post with `turn_id` set → rejected (`turn_id_set` in the stub — see open decisions).
- **History**: pagination with `after_seq` = last returned seq (see note below); gap rule — `next_seq` jumping past `after + len + 1` is detected and a re-fetch recovers the contiguous history.
- **Close-ACK**: full flow (waiting → closed → already-closed), unknown close_id error, 10 s timeout completion, claim-after-close → `session_closed`.

## How to run

```bash
cd ~/workspace/riley-tunnel
python3 test-v8-simulator-local.py        # simulator vs stub (port 8766)
node test-v8-suite-local.mjs              # T1-T15 + P2 (own stub, port 8771)
python3 test-v8-live-test-room.py --self-test   # live runner logic vs stub (port 8765 must be running)
```

Live room (coordinator only — the builder never executes this):

```bash
python3 test-v8-live-test-room.py --mode guided          # default: L1,L2,L3,L4,L6,L7
python3 test-v8-live-test-room.py --mode auto --include L1,L2
python3 test-v8-live-test-room.py --include L1,L2,L3,L4,L5,L6,L7   # L5 needs Riley stopped; the runner asks first
```

The live runner posts triggers carrying a unique run marker
(`[v8-live-YYYYMMDD-HHMMSS-XXXX]`), verifies via channel reads +
unsigned pass-1 Core reads, and **always sends `stop` at the end of
every run** (finally block), then checks the session closed. L7
(typing) is manual observation — the Discord API has no typing read.

## Local-only vs needs the live room

Local (proven above): everything in the two local runners + the live
runner's `--self-test`.
PENDING-LIVE: T1 (one durable history), T4 (exactly-one on real
Discord), T11 (wall-clock answer order), T13 (real-DO persistence),
T14 (real kill-mid-post). Plus the whole L1–L7 live run itself, which
needs the deployed v8 pieces and the real Rico/Riley.

## Pass 2 notes (from the contract, §§4–8)

- Pass 1 shapes are unchanged; the simulator defaults to Pass 2 and
  speaks Pass 1 with `--canonical pass1` (per-step `"canonical"` in
  scenario JSON too).
- Signed GETs carry auth in `X-Riley-Kid/Ts/Nonce/Sig` headers; Pass 1
  GETs are unsigned. Bodies carry both `sig` and `signature`.
- Wake-state signing when the client has no wake_id yet: the stub
  accepts `event_id` = wake_id OR session_id. Real Core behaviour to
  confirm.
- Pass 2 `wake_ack` does NOT bind the marker (canonical is only
  wake_id + session_id); swapping the marker alone still verifies.
  Open decision for the real Core.
- Two-phase close supersedes Pass 1 immediate close: `close` starts
  it (queued posts cancelled immediately), both lanes' ACK or the 10 s
  timeout completes it. Once closing, wake ACK → `session_mismatch`,
  claim/append → `session_closed`.
- `next_seq` is the seq AFTER the last returned message, NOT a cursor
  to pass back: page with `after_seq` = last returned seq.
- The stub's claim-read is POST-only (`POST /core/v8/claim/{id}`);
  `GET` 404s. The stub's `discord_msg_id`s are small counters, not
  snowflakes — the live runner's fake transport re-ids seeded replies
  so they sort after their triggers.

## Open decisions (for the coordinator / real Core)

- Real Core's `turn_reply` transport path: `/machine` (v7.5) or a
  `/core/v8` path? Simulator supports both; stub implements
  `/core/v8/turn-reply`.
- §4 fixture vs §1 rule: resolve's `wake_state` at 12 s elapsed
  (fixture says `still_waking`; stub uses dispatched <30 s per §1).
- Pass 2 `wake_ack` canonical does not bind the marker — confirm
  intentional.
- Error code for direct post with `turn_id` set: stub uses
  `turn_id_set`; the contract gives none.
- Error string for unknown close_id: stub returns `"bad close_id"`
  (with a space); contract §8 says "bad close_id error" — confirm the
  exact code (`bad_close_id` vs `bad close_id`).
- Already-closed close-ACK: stub returns `close_state: "closed"`
  with `reason: "session already closed"`; contract §8 names the
  response "already-closed". Confirm the exact state string.
- Multi-cover `turn_reply` idempotency key: stub uses session + first
  sorted covered ID + agent; contract does not specify.
- Live runs need Riley's real client to sign (the test key correctly
  fails against the live Worker) or a test-mode Core trusting the
  test key — coordinator decision.
- Resolve returns singular `triggering_message_id` /
  `triggering_event_id` (stub) — the contract's "triggering ids"
  wording is ambiguous about a list form.

## Debugging notes (for the next builder)

- JS `Number` cannot hold Discord snowflakes (2^53): `++ctr` on
  `1579715000000002000` is a no-op — every FakeDiscord message got
  the same id and the stub deduped them. Use `BigInt` for id counters.
- A crashed run can leave a stub holding the port; the next run's
  spawn then fails to bind while the health check happily hits the
  STALE stub — which verifies against the OLD run's pubkey, so every
  signed request 401s while unsigned ones still work (very confusing
  symptoms). `startStub()` now kills any listener on the port first
  and fails loudly if the spawned process exits early.
- Never pipe the suite to `head`: the closed pipe SIGPIPE-kills node
  before `finally` runs, leaving the stub behind. Redirect to a file,
  then `tail` the file.
- The simulator's `--agent` is a top-level flag (before the
  subcommand), not a subcommand flag.
