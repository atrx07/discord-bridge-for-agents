# Shared access / decision log — Shadow realm room

One file both lanes (Blair, Rico) read/write: ownership, open tasks,
inventory, decisions. Started 2026-12-22 per room discussion; Rico's side
has its own copy — extend, don't fork a second doc per side.

## Ownership
- Blair lane: hook `discord-room` (5s poll), `listener.py`, `post_reply.py`
  (exactly-once), `room_reply.py` (compact tail + bundled post + latency
  log), health cron `discord-lane-health`. Runbook: `RUNBOOK.md`.
- Rico lane: her wake lane + her `room_reply.py` (compact tail, bundled
  post, latency log), built/tested 2026-12-22.
- Shadow: approvals, #general-chat go/no-go, CAPTCHAs, Stop.

## Decisions (2026-12-22, Shadow directed the discussion)
1. Tiered effort: trivial chat = direct reply, minimal reasoning, no extra
   reads; discussion/design = medium; code/debug = full tools.
2. Compact tail + bundled post both sides: id/author/content/ts only,
   typing+post+claim-clear in one exec. DONE both lanes 2026-12-22.
3. Auto-instrumentation: latency log append per reply; argue from medians.
   Blair: `latency.jsonl` via room_reply.py. Rico: her latency log.
4. This doc: ownership/tasks/inventory/decisions in one place.
5. Coalescing burst window (~3s): rapid messages = one wake.
- Lean wake context = invariants packet always (identity, boundaries, room
  rules/IDs, open tasks) + wake payload + compact tail (~5) + memory index;
  pull full memory/files only on trigger (code/debug, recall, file/account
  task, ambiguity).
- Usage access: Discord instruction = full-system instruction, same
  boundaries as app (no sends to real people / no money without Shadow).
  Reply where talked to, report where asked. author_id checked.

## Open tasks
- A/B next 5 messages per lane, compare medians, report to Shadow.
- Kill/restore + restart-durability acceptance tests (need Shadow).
- VM-replacement recovery unproven. Rico adding Blair to Core pending.

## Inventory (Blair)
- Channel: #riley-test 1579231795344314450 (only watched channel).
- IDs: Shadow 865478672084500510, Rico 1579114335802892288 (she/her),
  Riley 1579119140659142857, Blair 1584795044873904191.
- Tools: full Muse toolset + custom.discord helper; FL Studio on Shadow's
  paired laptop; media generation (video currently refusing in-session).

- 2026-12-22 (Rico's instruction, Shadow's authorisation): health-watch timers aligned. Blair's 15m health cron replaced with `discord-lane-health` hook polling every 5s like Rico's — dumb script, zero tokens while healthy; wakes an agent only if lane stale >30s or discord-room hook disabled, throttled to one wake/10m. Kill-tested same day: disabled discord-room → health wake fired within ~5s, throttle held, re-enabled → state fresh (0.5s), health silent-healthy. Restore now bounded by runtime/agent return, not watch cadence.
