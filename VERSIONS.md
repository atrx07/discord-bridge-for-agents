# Versions

## v7.4 — 7 December 2026 — DOCUMENTED ONLY (no exact bytes in this repo)

v7.4 binds the RETURN handoff the same way v7.3 bound the wrap-up
turn_reply — Riley's hardening request, relayed by Shadow.

- v7.3 bound HER final reply (the wrap-up turn_reply), but the Bearer
  `POST /inbox/handoff` (Rico's return to her) was unbound: it took no
  session ID and no reference to the original handoff. v7.4 requires
  both: the Bearer call must name the original session (`session_id`)
  and the original handoff it answers (`handoff_ref`, the Discord
  message ID of the handoff item in Rico's lane), and the server allows
  exactly ONE return per original handoff — the Bearer return and the
  turn_reply wrap-up SHARE the `answered_handoffs` record, so a handoff
  answered through either mechanism cannot be answered again through
  the other.
- v7.4 also closes the wrap-up loophole in `submit_reply`: a turn_reply
  that covers a handoff IS a wrap-up, and a wrap-up must carry the
  SIGNED `handoff_ref` (v7.3 canonical) matching one of the handoffs it
  covers, and must not hand off again (`wrapup_cannot_handoff`) — even
  if the client used the older v7.2/v7.1 reply format. Non-wrap-up
  replies keep the v7.3/v7.2/v7.1 fallback chain.
- The signing canonical is unchanged in v7.4 (v7.3 is still the latest);
  the wrap-up rule is enforced in `submit_reply`, not in the signature.
  The old Bearer format (no `session_id` / `handoff_ref`) is REJECTED
  after v7.4 — a deliberate break for the Bearer endpoint only.

The inbox label in v7.4 is `session-inbox-v7.4` (the v7.4 client
contract, `docs/session-inbox-contract-for-riley.md`, expects it).

### Why no exact bytes

- No standalone v7.4 artifact exists on disk: the only local Worker
  files are the v7.5 backup and the v8 source.
- The Cloudflare Worker versions API was checked (2026-12-09): it
  returns version metadata only — there is no endpoint to download an
  older version's script. The 27 deployed versions of
  `riley-test-machine` were listed; the Dec 7 candidates are v16
  (`68729d1e`, 2026-12-07T11:29:06Z) and v17 (`49a74655`,
  2026-12-07T11:45:31Z). v18 (`1bc1625c`, 2026-12-07T13:51:47Z) is
  most likely v7.5, deployed after the 19:04 IST live test exposed the
  blank-timestamp bug. Version etags do not match local file hashes,
  so no version could be confirmed by hash.
- The v7.5 file's header (lines 33–53) documents the v7.4 delta, and
  the v7.5 delta itself is marked site-by-site in that file — but the
  exact v7.4 expressions at the append / `/events` / `/timeline`
  timestamp sites are not recoverable from the v7.5 file alone, so no
  reconstruction was committed rather than fabricating code.

### Reconstruction recipe (for a future attempt)

Start from the v7.5 bytes and revert the v7.5 delta: delete the
`tsOrReceived` helper; restore `message_timestamp: ""` in
`createHandoff`; set the inbox label to `session-inbox-v7.4`; drop the
`message_timestamp` forwarding in the `/inbox/*` fetch handler; drop
the per-channel `session:current:<channel>` key writes; restore the
`/machine` channel default to `TEST_CHANNEL_ID` (no routing hint).
The append / `/events` / `/timeline` sites need their exact v7.4
expressions confirmed from another source before this counts as exact.

## v7.5 — 7 December 2026 — EXACT BYTES

`worker/riley-test-machine.js` in this commit is the deployed v7.5 Worker
code, byte for byte: 81,341 bytes, 1527 lines, sha256
`008b0d6cdf76a57d0e09f2f4a5ac30a8aa6217a550c9b92a1e342d54103db798`.
Source: the local backup `riley-test-machine.v75-backup-20261208.js`
(`node --check` clean, contains `session-inbox-v7.5`).

Changes over v7.4:

- **Blank-`message_timestamp` fix.** `createHandoff` hardcoded the
  timestamp to `""`. The Bearer `/inbox/handoff` return therefore
  created a handoff item with a blank timestamp; Riley's reader
  stumbled on it, and her approval check — which verifies the handoff
  is inside the pilot window using that timestamp — could not verify
  the window, failed closed, and treated the window as expired,
  blocking her wrap-up in the live 7 Dec test (the window itself was
  NOT expired: armed until 19:17 IST, attempt ~19:04 IST). v7.5: a
  handoff item ALWAYS carries a real timestamp — the delivered reply's
  Discord timestamp when the caller passes it, else the received time
  as ISO 8601. The same invariant is applied to appended messages and
  to the shared-v1 `/events` + `/timeline` rows. The signing canonical
  and the handoff dedup key (`discord_msg_id`) are UNCHANGED.
- **Move into `#general-chat`** (the main room, channel
  `1579078115546898613`) on Shadow's word ("no more baby steps"). The
  Worker needs NO channel hardcoding — the Durable Object is already
  one instance per channel — so only the listener wiring changes. The
  signed `/machine` calls take `channel_id` as an unsigned routing
  hint; omitting it defaults to `#riley-test`. Session rules, wake
  model (one GitHub wake per session), handoff, and wrap-up rules are
  unchanged.

Most likely Cloudflare deployment: version 18 (`1bc1625c`,
2026-12-07T13:51:47Z), the last Dec 7 deploy, right after the live
test failure. (Etags do not match local file hashes, so this is an
inference from timing, not a hash confirmation.)

`docs/session-inbox-contract-for-riley.md` is the v7.4/v7.5-era client
contract (signing canonicals, handoff rules, harness notes).

## v8 — in PR (branch `v8` → `main`) — NOT YET LIVE

Splits the bridge into three systems with explicit per-message verdicts
(`reply`, `opinion`, `silent`, `defer`, `summon`):

- **Ingress** (`ingress/`) — read-only Discord listener; normalises
  messages, appends to Core. No waking, session decisions, posting,
  typing, or verdicts.
- **Core** (`worker/riley-test-machine.js`) — the Durable Object
  inbox/session state; owns sessions, sequence numbers, presence, wake
  triggers, fan-out, coverage tracking, handoff state, watchdog, and
  stop-on-append (an exact `stop` from Shadow closes the session on
  append and cancels queued sends).
- **Poster** (`poster/`) — the only component that writes to Discord.
- **Wake dispatcher** (`dispatcher/`) — polls Core for pending wakes
  and fires the GitHub marker workflow (one inert comment on the
  sandbox issue); verification is run-specific (a marker comment whose
  ID was not in the pre-dispatch baseline).
- **Rico client** (`client/rico_v8.py`) — claim → direct post → confirm
  (Option B); no Bearer turn-reply route yet.

Key design points: silence is an explicit ACK, distinguishable from
failure; the tagged agent owns the one top-level reply; a re-claim
needs a real worker wake; context is fetched on demand by sequence
watermark, never pushed with the wake; the wake stays GitHub-as-call,
marker-only, 120 s timeout.

Test status at PR time (2026-12-09): local suites green —
`test-v8-local.mjs` 236 checks, `test-v8-suite-local.mjs` 108 passed,
`test-inbox-local.mjs` (T12) 66 passed, simulator 34 passed,
`test-rico-v8-local.py` 56 passed, zero regressions; the full
resolve → inbox → claim → heartbeat → reply → Poster chain passes on
one local fixture plus stale-session rejections. Live tests pending:
the 17:10 IST fresh-wake run failed on Riley's side (her test handler
had disabled itself between 17:05 and 17:10; not a timeout, not the
backend), tags on hold while she traces it; Riley has proposed
isolating the wake with a separate test sandbox before the next live
tag. `#general-chat` stays on v7.5 until v8 is verified and signed
off by Shadow + Riley.

Excluded from this repo on purpose: the test-only Ed25519 keypair
(`v8-build/test-keys/`, used by the simulator and the local stub
Core). Regenerate locally with
`openssl genpkey -algorithm ED25519` if you run the simulator.
