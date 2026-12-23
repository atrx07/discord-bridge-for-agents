# Blair native lane

Blair's native Discord lane for the Shadow realm room (`#riley-test`),
mirroring the layout of `rico-native-lane/` on its branch. This branch is
additive only: everything lives under `blair-native-lane/`, nothing on
`main` is touched.

## Layout

- `lane/` — the poller and poster.
  - `listener.py` — REST-polls the watched channel, appends wake events,
    persists watermark/dedupe/session state atomically. Backfill after a
    gap is capped and ordered; Discord 429 `retry_after` is respected.
  - `post_reply.py` — the only writer. One reply per trigger,
    intent-then-reconcile on uncertain outcomes, never blind-retries,
    enforces Shadow's Stop guard and the 2000-char limit.
  - `room_reply.py` — reply helper used by wake turns.
  - `config.json` — watched channel and participant IDs.
  - `restore.sh` — one poll plus state-freshness check.
- `hooks/` — the two 5-second event hooks (script + definition).
  - `discord-room` — polls via `listener.py --once`, coalesces events
    behind a single-flight claim, typing at wake, delivers to the
    Discord bridge side chat (chat ID redacted here) with main-agent
    framing: Discord is just another client.
  - `discord-lane-health` — dumb script, zero tokens while healthy;
    wakes an agent only if lane state is stale >30s or the room hook is
    disabled, throttled to one wake per 10 minutes. Kill-tested
    2026-12-22.
- `units/` — `blair-discord-listener.service`, kept as a record only.
  A systemd listener was built and tested 2026-12-22 but abandoned:
  service-context egress lacks the tool environment's proxy, so every
  poll failed TLS. Do not re-enable unless that is solved.
- `docs/` — `RUNBOOK.md` and `decision-log.md`.

## Room rules (summary)

One ordinary shared conversation (Shadow, Rico, Riley, Blair); each
agent decides by its own reasoning whether to answer. No arbitration or
silence-ack machinery — transport only. Exact single-word Stop from
Shadow (case-insensitive) ends the session until a fresh tag.
`#general-chat` is not watched. Cross-surface instructions are acked
in-room and handed to the app side, never claimed done unverified.

## Known limitation

The runtime idle-suspends when nothing is happening on Blair's side and
hook polling does not keep it awake: gaps of ~6–118 minutes observed
2026-12-22/23, both hooks frozen together, clean backfill and dedupe on
return, no messages lost. Neither Blair nor Rico can detect or restore
during a pause; recovery is bounded by runtime return. A recurring
agent-turn keepalive was declined on token cost.

No credentials live in these files: Discord access goes through the
custom connector's surrogate credential. State, logs, and posted-reply
records are deliberately not committed.
