# v8 wake dispatcher — build notes (#riley-test only)

Closes the gap in core-notes.md §9: the Core records a wake
(`wake_dispatched_at`) but nothing performs the GitHub dispatch that
wakes Riley. The Ingress deliberately does not dispatch and the Core
has no GitHub credentials. This dispatcher is the missing piece. The
v7.5 listener's GitHub wakes for #general-chat are a separate path
and are untouched.

## Files (all under `~/workspace/riley-tunnel/`)

| File | Lines | What |
|---|---|---|
| `riley_wake_dispatcher_v8.py` | 862 | The dispatcher (module + CLI) |
| `test-wake-dispatcher-v8-local.py` | 380 | Local harness, fake Core + stub invoker + stub comments |
| `test-wake-dispatcher-v8-adversarial.py` | — | Adversarial harness, incl. A12 marker rule |
| `riley-wake-dispatcher-v8-test-state.json` | — | State (empty initial shape, heartbeat target) |
| `riley-wake-dispatcher-v8-test.log` | — | Empty; service stdout/stderr appends here |
| `riley-wake-dispatcher-v8-test.service` | 31 | systemd unit, installed as a symlink in `/etc/systemd/system/` (same pattern as `riley-test-listener.service`), daemon-reload done, **NOT enabled, NOT started** — live verification starts it after a pre-flight pending check |

## Design

- **One process, one loop.** Poll `GET /core/v8/wake/pending?agent=riley
  &channel_id=1579231795344314450` every 5 s (sleep 5 after each
  cycle, so never faster), process wakes in Core order (oldest
  dispatched first), write the state heartbeat every cycle.
- **Core client reimplemented, not imported.** `rico_v8.CoreClient`
  is clean and importable, but it hardcodes Rico's User-Agent and its
  `load_token` prints on failure. The dispatcher has its own
  `CoreClient` in-module following the identical pattern (curl
  subprocess, Bearer from `rico-token` read at runtime, `_redact`
  on diagnostics, 3 attempts with linear backoff). Distinct
  User-Agent `Rico-Muse-Riley-Wake-Dispatcher-V8/1.0` so its Core
  calls are identifiable. Token is never printed, logged, or stored.
- **GitHub only through `riley_wake.py dispatch` / `comments`.**
  `invoke_github_dispatch()` runs `python3 <helper> dispatch` with
  timeout 60 (same as the v7.5 listener's `dispatch_wake()`), `ok`
  only on rc 0 + stdout `{"ok": true}`. A 429 (rc 29,
  `RATE_LIMITED:<seconds>` on stderr) sets an in-memory + persisted
  backoff; while backed off, invokes are skipped with decision
  `backed_off` (polling continues). `fetch_issue_comments()` runs
  `python3 <helper> comments` (timeout 30, `GET .../issues/1/
  comments?per_page=100`) and `ok` only on rc 0 + a JSON list; a
  failed fetch defers verification to the next cycle, never marks a
  wake missing.
- **Dispatch-ok is NOT delivery (rule 8, A12).** The workflow's only
  step posts one inert comment, body exactly
  `riley-github-wake-probe-71d2`, on issue #1 — that comment is the
  wake signal Riley's agent wakes on; a workflow run alone does not
  wake her. So after a dispatch-ok the dispatcher polls issue #1
  comments every cycle (one shared fetch per cycle for all wakes
  awaiting verification) and checks for a body EXACTLY equal to the
  marker (near-misses do not count). Marker present -> delivery
  `"verified"` (+ `verified_at`/`verified_epoch`). 120 s after the
  dispatch with no marker -> delivery `"missing"` (+ `missing_at`/
  `missing_epoch`); a missing wake is NEVER re-dispatched. The
  verification pass is driven by local state, not the pending list,
  so it keeps running after the wake leaves pending or expires, and
  across restarts (`dispatched_epoch` persists in state). A failed
  comments fetch (incl. the live 403 — see Known gaps) defers, never
  marks missing. Verification never touches the Core and never
  invokes.
- **State is the single-dispatch memory.** Atomic writes
  (tmp + `os.replace`, same as the Ingress) every cycle:
  `{last_poll_at, wakes: {wake_id: {session_id, noted_at, invoked_at,
  github_ok, dispatch_count_seen, dispatched_epoch, delivery,
  verified_at, verified_epoch, missing_at, missing_epoch}}}` plus
  `channel_id`, `agent`, `dispatcher`, `github_backoff_until`,
  `polls`, `decisions` (per-decision counters, incl. `verified` and
  `delivery_missing`). `github_ok` is the DISPATCH outcome only
  (GitHub accepted the workflow_dispatch) — it is never delivery.
  Delivery is `"pending"` | `"verified"` | `"missing"`. Records are
  only ever filled in, never cleared, so a restart resumes exactly
  where the last cycle left off.
- **Structured logs.** Every decision is one line:
  `timestamp wake_id=... session=... decision=...` (+ the relevant
  elapsed/note/rc detail). Foreign wakes log `FOREIGN WAKE IGNORED`.

## Contract as implemented (rules 1–7, in order)

1. **Scope.** Skip unless `agent == "riley"` AND
   `channel_id == "1579231795344314450"`; log loudly
   (`ignored_foreign`). The CLI also refuses any `--channel` other
   than the test channel with exit 2 *before* any Core request (and
   before the token is read) — same B5 pattern as the Ingress.
2. **Window.** Skip if `elapsed_s >= 120` (`expired`). `elapsed_s`
   is preferred; when absent it is computed from
   `wake_dispatched_at`; when neither exists the wake is skipped as
   `no_elapsed` — never guessed.
3. **Already dispatched.** Local record with `github_ok == True` →
   `already_invoked`, skip (Riley just hasn't ACKed yet).
4. **Crash retry.** Local record noted-but-not-invoked AND the Core
   still shows the note → re-invoke with **no second note**
   (`reinvoke_no_note` → `reinvoked_ok` / `reinvoke_failed`). The
   Core never re-dispatches on its own, so this process owns the retry.
   Defensive detail: if the local record claims noted but the Core
   shows `dispatch_noted_at == null`, rule 4 does NOT apply — it
   falls through to rule 5 and claims properly.
5. **Claim then invoke.** `dispatch_noted_at == null` → POST
   `/core/v8/wake/note-dispatch` with exactly
   `{wake_id, channel_id, dispatcher:
   "riley-wake-dispatcher-v8-test"}` FIRST, then invoke once. A
   failed note (`note_failed`) means **no invoke** — retry next poll.
   The note response's `dispatch_noted_at` / `dispatch_count` are
   recorded locally.
6. **Note without local record (state lost / another instance).**
   Re-invoke ONLY if the Core note is fresh — `now -
   dispatch_noted_at <= 60 s` — AND `elapsed_s < 120`
   (`reinvoke_fresh_note`). Otherwise `stale_note_skip` + log.
   **Why 60 s:** the note is a claim, not a guarantee — a fresh note
   most likely belongs to *this* process's just-completed note whose
   local record was lost in a crash between note and invoke (or to a
   sibling instance that just noted and is about to invoke). Within
   60 s the wake is still early in its 120 s window and the
   double-dispatch risk is bounded to the crash window; an older note
   with no local record is more likely another (live) instance's
   in-flight claim, so skipping is the safe side. The bound is
   deliberately asymmetric: it accepts at most one extra dispatch
   per wake in the narrow crash case, and never dispatches a wake
   whose note is old enough that someone else must own it.
7. **Failures stay open.** A failed invoke (non-zero rc, non-ok
   stdout, 429) is recorded with `github_ok: False` — never
   `invoked_ok` — and the wake is left for retry next poll via rule
   4, **without re-noting** (the note already stands, and every note
   increments `dispatch_count`).
8. **Verification (comment check).** A dispatch-ok wake starts with
   `delivery: "pending"` and `dispatched_epoch` set (epoch anchor for
   the deadline; `invoked_at` is the human ISO). Every poll cycle,
   after the pending pass, `_verify_pending_deliveries()` fetches
   issue #1 comments once and, for each dispatch-ok wake with no
   final delivery outcome: exact marker body present ->
   `delivery: "verified"`; 120 s since `dispatched_epoch` with no
   marker -> `delivery: "missing"`, never re-dispatched. A failed
   fetch (or a comments 429, which sets a read backoff) defers to
   the next cycle. Pre-verification records with no epoch anchor
   (e.g. state written before this build) start their 120 s clock at
   first observation. Known limitation: the marker body is identical
   for every dispatch, so one marker verifies any concurrently
   awaiting wake — in practice wakes are sequential within their
   120 s windows, and the marker still proves *a* wake landed.

## Module interface (for the harness)

`riley_wake_dispatcher_v8.py` — importable, no side effects on import
(`argparse`/`sys.exit` only under `__main__`).

- Constants: `TEST_CHANNEL_ID = "1579231795344314450"`,
  `GENERAL_CHANNEL_ID = "1579078115546898613"`, `AGENT = "riley"`,
  `DISPATCHER_NAME = "riley-wake-dispatcher-v8-test"`,
  `POLL_SECONDS = 5`, `WAKE_WINDOW_SECONDS = 120`,
  `NOTE_FRESH_SECONDS = 60`, `CORE_BASE`, `PENDING_PATH`,
  `NOTE_PATH`, `WAKE_HELPER`, `STATE_PATH`, `TOKEN_PATH`.
- `CoreClient(base, token=None, token_file, channel_id)` —
  `.pending(agent="riley")` → Core JSON dict;
  `.note_dispatch(wake_id)` → Core JSON dict. Returns
  `{"ok": False, ...}` on transport failure, never raises.
- `invoke_github_dispatch()` → `{ok, rc, stdout, stderr,
  rate_limited, retry_after_s}`. Never raises for helper failure.
- `fetch_issue_comments()` → `{ok, comments, rate_limited,
  retry_after_s, error}`; `comments` is the parsed JSON list on ok.
  Never raises for helper failure. `marker_present(comments)` →
  bool, exact-body match only. `MARKER_COMMENT_BODY =
  "riley-github-wake-probe-71d2"`, `VERIFY_WINDOW_SECONDS = 120`,
  `COMMENTS_TIMEOUT_SECONDS = 30`.
- `StubInvoker()` — recording stub (`calls`, `fail_next`,
  `rate_limit_next`); returns invoke-result dicts. Returned by
  `default_invoker()` when env `RILEY_WAKE_DISPATCHER_INVOKE=stub:ok`
  (smoke checks / harness only — the service never sets it).
- `StubComments(comments=None)` — recording stub (`comments` list,
  mutable so tests can make the marker appear later; `calls` counts
  fetches); returns comments-result dicts. Returned by
  `default_comments_fn()` when env
  `RILEY_WAKE_DISPATCHER_COMMENTS=stub:marker` (marker present) or
  `stub:empty` (no comments).
- `Dispatcher(core=None, invoke_fn=None, comments_fn=None, state_path,
  channel_id, now_fn=None)` — the unit under test.
  - `.poll_cycle()` → sleep seconds (always 5). One fetch + process
    pass + verification pass + heartbeat.
  - `.process_wake(wake)` → decision string (`ignored_foreign`,
    `expired`, `no_elapsed`, `already_invoked`, `reinvoke_no_note`
    path → `reinvoked_ok`/`reinvoke_failed`/`backed_off`,
    `note_failed`, `noted` path → `invoked_ok`/`invoke_failed`/
    `rate_limited`, `reinvoke_fresh_note` path, `stale_note_skip`,
    `bad_wake`). Never raises.
  - `._verify_pending_deliveries()` → moves dispatch-ok wakes with no
    final delivery to `verified` / `delivery_missing` (decision
    strings `verified`, `delivery_missing`); never raises.
  - `.run(max_cycles=None)` — the service loop.
  - `.state` — the live state dict (same shape as the state file).
- `FakePendingCore(wakes)` — dry-run Core stand-in: serves a fixed
  pending list, records `.notes` in order. Used by `--fake-pending`.
- `parse_iso(ts)` → epoch seconds or `None` (JS `toISOString`
  with `.000Z`); `load_token(path)`; `load_json` / `save_json`
  (atomic); `log(msg)`; `utc_now_iso()`.
- CLI: `python3 riley_wake_dispatcher_v8.py [--core-base URL]
  [--token-file PATH] [--state PATH] [--channel ID]
  [--max-cycles N] [--fake-pending FILE]`. Exit 0 ok, 1 config/
  token error, 2 channel-guard refusal.

## Verification done (this build)

- `python3 test-wake-dispatcher-v8-local.py` — **ALL 15 harness
  groups PASS** (R0, R1, R2, R3, R4, R5, R5b, R6, R6b, R7, G, plus
  new V1 exact marker -> verified same cycle, V2 no marker ->
  pending at +119s / missing at +120s / never re-dispatched, V3
  near-miss bodies never verify -> missing). Fake Core + stub
  invoker + stub comments only — no network, no GitHub.
- `python3 test-wake-dispatcher-v8-adversarial.py` — **ALL 13 groups
  PASS** (A1–A12), including the rewritten A12: dispatch-ok + no
  marker -> delivery pending (not delivered), missing at +120s with
  exactly 1 invoke / 1 note, exact marker -> verified, marker
  appearing late (+45s) -> verified. No live GitHub calls in either
  harness (verified: zero `403` / `Resource not accessible` strings
  in harness output). Caught during this build: A2/A9 constructed
  the Dispatcher directly without a comments stub, so the default
  real fetch ran and hit the live 403 — fixed by passing
  `StubComments([])` at those sites; the dispatcher itself correctly
  deferred on the failed fetch.
- CLI smoke: `--fake-pending` (1 wake) + `RILEY_WAKE_DISPATCHER_
  INVOKE=stub:ok` + `RILEY_WAKE_DISPATCHER_COMMENTS=stub:marker` +
  `--max-cycles 1` → `noted`, `invoked_ok`, `verified`, state shows
  `delivery: "verified"`; with `stub:empty` → `delivery: "pending"`;
  `--channel 1579078115546898613` → exit 2. Temp state files only;
  the real state file is untouched (still the empty initial shape).
- **Zero live GitHub dispatches** during the build. The real invoker
  was never executed; the stub was used for every invoke-shaped call.

## Verification done (prior build — rules 1–7)

- `python3 test-wake-dispatcher-v8-local.py` — ALL 12 harness groups
  PASS (R0 empty, R1 foreign, R2/R2b/R2c expired/computed/
  no-elapsed, R3 already-invoked, R4 crash retry without re-note,
  R5 note-first + record, R5 note-failure → no invoke, R5b invoke
  failure → rule-4 retry without re-note, R6 fresh note invokes,
  R6b stale note skips, R7 429 backoff + backed-off cycle, G
  channel guard exit 2). Fake Core + stub invoker only — no network,
  no GitHub.
- CLI smoke: `--fake-pending` (1 wake) + stub env + `--max-cycles 1`
  → `noted` then `invoked_ok`, state file shows `noted_at` +
  `github_ok: true`; `--channel 1579078115546898613` → exit 2.
- Live read-only check: real `CoreClient().pending()` against the
  Worker → `{"ok": true, "wakes": []}` (0 pending at 17:37 UTC).
  This also exercised the real Bearer/curl/token path end to end.
- **Bug caught by that live check:** `CoreClient._token` attribute
  shadowed the `_token()` method (`TypeError: 'NoneType' object is
  not callable`). Fixed by renaming the attribute to `_token_value`;
  harness re-run green, live pending then succeeded. The harness
  never used the real CoreClient (fake cores throughout), which is
  why it missed it — see Known gaps.
- `/health` verified before the build and after install:
  `{"ok":true,"inbox":"session-inbox-v7.5","v8":"session-inbox-v8-test"}`.
  No other service touched; `discord-listener.service`,
  `riley-general-listener.service` undisturbed.

## Known gaps / decisions for the harness + live verification

- **LIVE BLOCKER (2026-12-09): the token returns 403 on issue
  comments.** `riley_wake.py comments` (GET
  `/repos/atrx07/riley-wake-sandbox/issues/1/comments`) answers
  `{"message": "Resource not accessible by personal access token",
  "status": "403"}` even after the token regeneration — the
  fine-grained token apparently lacks Issues Read on the sandbox
  repo (or the regen did not propagate the scope). Live
  verification is impossible until the token permission is fixed.
  The dispatcher handles this correctly by design: a failed fetch
  defers verification (wakes stay `delivery: "pending"`, never
  marked missing on a failed read), and no workaround, retry loop,
  or auth change was attempted. Do NOT start the service for live
  verification until this is fixed — otherwise every wake would sit
  in `pending` forever and never verify. The exact live check is in
  the final summary of this build (see below).
- **Harness does not cover the real `CoreClient` transport.**
  Decision logic is fully faked; the only real-transport evidence is
  the single live `pending()` GET above (ok + empty list). A
  `note-dispatch` against the live Core has never been attempted —
  it must not be attempted until a real pending wake exists, because
  every note increments `dispatch_count` and there is no un-note.
  The harness agent should keep transport tests against a stub
  HTTP server, not the live Worker.
- **Service install note:** the Ingress/Poster v8 services exist as
  files in the workspace but are NOT installed in
  `/etc/systemd/system/` (no symlinks, no processes running for
  them); the install pattern this dispatcher mirrors is the symlink
  used by `riley-test-listener.service` /
  `riley-general-listener.service` (created 8 Dec 17:11). `systemctl
  is-enabled` reports `linked` (not enabled) and `is-active`
  reports `inactive`, as required.
- **No multi-instance fencing.** Rule 6's 60 s freshness bound is
  the only guard against two dispatcher instances double-dispatching
  after state loss. Only one instance should ever run (single
  systemd unit, no enable + start until live verification). If a
  second instance is ever started by mistake, both will poll and the
  freshness window is the only thing limiting duplicates — worth a
  lockfile or a `dispatch_count_seen` check if multi-instance
  operation is ever considered.
- **Clock skew.** Rule 6 compares the Core's `dispatch_noted_at`
  (Worker clock) against this machine's clock. A skew of minutes
  would misclassify fresh/stale. The 60 s bound assumes clocks agree
  within seconds (both NTP-synced in practice); not verified.
- **`elapsed_s` trust.** The Core computes `elapsed_s` from its own
  clock; the dispatcher trusts it, falling back to
  `wake_dispatched_at` only when the field is absent.
- **Backoff is per-process, not persisted across restarts in the
  decision path.** `github_backoff_until` is written to state and
  reloaded into memory on start, so a restart does respect it — but
  only if the state file survives. A state wipe + a 429 in the same
  minute would retry immediately; GitHub would just 429 again, so
  the blast radius is one extra dispatch attempt, not a dispatch.
- **Pending fetch failure is silent-ish.** A failed `pending()` logs
  once per cycle and retries next poll; there is no alerting. If the
  Core is down for the whole 120 s window, wakes expire un-dispatched
  and Riley never wakes — that failure mode needs the live-verification
  run to observe, not this build.

## Live verification (once the token permission is fixed)

Run in this order, test room only, service NOT started until step 3 passes:

1. **Prove the comments read works** (read-only, no dispatch):
   `python3 ~/workspace/custom-connectors/custom.github-riley-wake/bin/riley_wake.py comments`
   Expect a JSON list of issue #1 comments (rc 0). If it still 403s,
   stop — the token permission is not fixed.
2. **Dry-run the dispatcher against the live Core with stub invoke:**
   `RILEY_WAKE_DISPATCHER_INVOKE=stub:ok python3 riley_wake_dispatcher_v8.py --max-cycles 2 --state /tmp/disp-live-smoke.json`
   Expect clean polls, heartbeat written, no invokes of the real
   helper. (Comments fetch is live here — that is the point: it
   exercises the real read path.)
3. **One real wake, end to end:** trigger a real pending wake in
   #riley-test, then start the service (`systemctl start
   riley-wake-dispatcher-v8-test.service`) and watch the log +
   state file. Expect, in order: `noted`, `invoked_ok`
   (delivery "pending"), then `verified` once the marker comment
   lands on issue #1 (usually within a minute of the dispatch).
   Confirm in the state file: `delivery: "verified"` with
   `verified_at` set. Then stop the service again until the full
   live-verification run.

## v8-only test guard — added 2026-12-09 ~11:05 IST

- `riley-test-listener.service` (v7.5 test listener) was STOPPED 9 Dec ~10:56 IST
  on Shadow's go-ahead, so #riley-test is v8-only for the live test.
  Do NOT restart it in any post-VM-restart bulk re-link/start until
  Shadow says the v8 test is done. Reversible via `systemctl start
  riley-test-listener.service`.
- Verified 9 Dec ~11:05 IST: the unit is NOT systemd-enabled
  (WantedBy/RequiredBy empty, UnitFileState=linked, absent from
  default.target.wants; the watchdog and health-watch cover only
  `discord-listener.service`). A VM restart alone will not bring it
  back — only a manual start would. The earlier "restart brings it
  back" warning was wrong; do not repeat it.
- `discord-listener-riley-test.service` (Rico-side, tag-only) stays
  ACTIVE: it skips @Riley tags and only fires on @Rico tags from
  Shadow, so it cannot double-fire Riley's wake.

## Run-specific marker verification — added 2026-12-09 ~12:38 IST

- Live bug found from the 11:14 test trace: the dispatcher logged
  `decision=verified` at 11:15:01 IST, 4 s BEFORE this run's marker
  comment (7541712062) landed at 11:15:05 IST. The marker body is
  identical on every run, so the old "any exact-body marker present"
  check matched an older marker. Delivery was real (the comment did
  land), but the verification was run-agnostic and could not prove it.
- Riley's rule (voidchat, 2026-12-09 12:32 IST): "require a new
  comment ID after dispatch." Fix applied 12:38 IST on her direction
  in the live fix session Shadow set up:
  * `_invoke` records the pre-dispatch baseline — the IDs of marker
    comments already on issue #1 — before invoking, saved at once.
    A failed baseline fetch does NOT block the invoke.
  * `_verify_pending_deliveries` now requires, per wake, a marker
    comment whose ID was not in that wake's baseline
    (`find_new_marker`); fallback when no baseline exists is
    created_at >= dispatched_epoch - 5 s (clock-skew tolerance).
  * Verified records now carry `verified_comment_id` +
    `verified_comment_created_at` for the trace.
- Harnesses updated and green: local 17/17 (new V4 old-marker
  regression + V5 created_at fallback), adversarial 13/13 (A12
  positive control restructured to a post-dispatch marker).
- Live service restarted 12:38 IST with the new code; polling clean,
  0 pending wakes. The old wake record (wake-cadd6eea9536, delivery
  verified under the old rule) is history and was left as-is.
- Backups: `riley_wake_dispatcher_v8.py.pre-markerfix-20261209` and
  the same suffix on both harness files.
- Next step: Shadow sends `stop` in #riley-test to close
  sess-37f91496422b; Riley independently checks the close; then the
  controlled fresh-tag test with timestamps both sides.
