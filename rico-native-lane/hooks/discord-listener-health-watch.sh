#!/usr/bin/env bash
# Health watch for the Discord listener + v8 Ingress/Poster services.
#
# A runtime/VM restart kills the listener and wipes its
# /etc/systemd/system symlink, so the service cannot even be found
# afterwards (proven 6 Dec 2026, twice). This hook checks the listener
# every 5s and restores it on the spot when it is down, so recovery
# lands in seconds instead of waiting for a 30-minute cron. It replaces
# the discord-listener-watchdog cron (removed 6 Dec 2026): the same
# restore logic, now driven by this hook instead of a scheduled turn.
#
# No agent turn fires while the listener is healthy: a healthy check
# ends silent. A wake fires only when something was restored (so the
# main agent can tell Shadow) or when a restore failed (a down listener
# that cannot be restored must surface, never stay silent). Repeat
# wakes for the same outage are deduped via the state file, so a
# persistently failing restore does not spam a wake every 5s.
#
# The restore itself is NOT duplicated here: it calls the shared
# watchdog script (~/workspace/discord-listener/discord-listener-watchdog.sh)
# and decides from its output (OK / RESTORED:<what> / FAILED:<service>).
# This script only does the cheap health check, the grace re-check, and
# the wake/silent decision. It makes no Discord calls and needs no
# connector access — systemctl only.
#
# Grace guard: a deliberate restart (e.g. for an update) leaves the
# service down for a few seconds. On first seeing it down, the script
# waits HEALTH_GRACE_SECS (default 10) and re-checks; only if it is
# still down does it restore and wake. A transient dip stays silent.
#
# Test overrides (do not set in production):
#   HEALTH_SERVICE, HEALTH_SRC, HEALTH_LINK, HEALTH_WATCHDOG,
#   HEALTH_STATE_FILE, HEALTH_GRACE_SECS, HEALTH_DEDUP_SECS (failure
#   wake dedup window, default 1800), HEALTH_RESTORE_DEDUP_SECS
#   (restore wake dedup window, default 300)
set -euo pipefail
source "$HATCH_HOOK_RUNTIME"

SERVICE="${HEALTH_SERVICE:-discord-listener.service}"
SRC="${HEALTH_SRC:-/home/hatch/workspace/discord-listener/discord-listener.service}"
LINK="${HEALTH_LINK:-/etc/systemd/system/discord-listener.service}"
WATCHDOG="${HEALTH_WATCHDOG:-/home/hatch/workspace/discord-listener/discord-listener-watchdog.sh}"
STATE_FILE="${HEALTH_STATE_FILE:-/home/hatch/hooks/state/discord-listener-health-last}"
GRACE_SECS="${HEALTH_GRACE_SECS:-10}"
DEDUP_SECS="${HEALTH_DEDUP_SECS:-1800}"
RESTORE_DEDUP_SECS="${HEALTH_RESTORE_DEDUP_SECS:-300}"
DRY="${HATCH_HOOK_DRY_RUN:-0}"

iso_now() { date -u +%Y-%m-%dT%H:%M:%SZ; }
epoch_now() { date +%s; }

# Healthy = the systemd link exists, points at the canonical unit, and
# the service is active. A wiped unit makes is-active fail (exit 4),
# so a missing link is caught by both halves.
# Services covered: the v7.5 listener plus the v8 test-room Ingress and
# Poster (added 22 Dec 2026 after Ingress died mid-test with its unit
# link wiped and nothing restored it). The wake dispatcher is excluded
# on purpose: it is stopped deliberately while Riley's client is down.
SERVICES=(
  "discord-listener.service|/home/hatch/workspace/discord-listener/discord-listener.service"
  "riley-ingress-v8-test.service|/home/hatch/workspace/riley-tunnel/riley-ingress-v8-test.service"
  "rico-native-poller.service|/home/hatch/workspace/riley-tunnel/rico-native-poller.service"
)
if [[ -n "${HEALTH_SERVICE:-}" ]]; then
  SERVICES=("$SERVICE|$SRC")
fi

healthy_one() {
  local svc="$1" src="$2" link="/etc/systemd/system/$1"
  [[ -L "$link" ]] \
    && [[ "$(readlink "$link" 2>/dev/null || true)" == "$src" ]] \
    && systemctl is-active --quiet "$svc"
}

healthy() {
  local entry
  for entry in "${SERVICES[@]}"; do
    healthy_one "${entry%%|*}" "${entry#*|}" || return 1
  done
}

# State file: "<status>|<epoch>|<detail>", status in healthy/restored/failed.
# Written on live runs only; dry runs never touch it.
record_state() {
  if [[ "$DRY" != "1" ]]; then
    printf '%s|%s|%s' "$1" "$(epoch_now)" "$2" > "$STATE_FILE"
  fi
}

read_state() {
  if [[ -f "$STATE_FILE" ]]; then
    cat "$STATE_FILE" || true
  fi
}

# True when the recorded state is $1 with detail $2 and younger than $3 secs.
state_recent() {
  local want_status="$1" want_detail="$2" window="$3"
  local state st ep dt
  state="$(read_state)"
  [[ -n "$state" ]] || return 1
  IFS='|' read -r st ep dt <<< "$state"
  [[ "$st" == "$want_status" ]] || return 1
  [[ "$dt" == "$want_detail" ]] || return 1
  [[ "$ep" =~ ^[0-9]+$ ]] || return 1
  (( $(epoch_now) - ep < window ))
}

if healthy; then
  # Healthy again after a failure: record the recovery, stay silent.
  if [[ "$(read_state)" != "healthy|"* ]]; then
    record_state "healthy" ""
  fi
  silent "listener healthy" "{\"service\":\"$SERVICE\"}"
  exit 0
fi

# Down on first sight: wait out the grace window and re-check, so a
# deliberate restart does not trigger a restore or a wake.
sleep "$GRACE_SECS"
if healthy; then
  if [[ "$(read_state)" != "healthy|"* ]]; then
    record_state "healthy" ""
  fi
  log "observation" "{\"recovered\":\"grace window\",\"service\":\"$SERVICE\"}"
  silent "listener recovered during grace window" "{\"service\":\"$SERVICE\"}"
  exit 0
fi

# Still down. On a dry run, report what would happen without doing it.
if [[ "$DRY" == "1" ]]; then
  wake "listener down, would restore" "$(jq -n -c --arg service "$SERVICE" --arg at "$(iso_now)" '{would_restore:true, service:$service, at:$at}')"
  exit 0
fi

# Restore each down service through the shared watchdog script.
wd_out="OK"
wd_rc=0
for entry in "${SERVICES[@]}"; do
  svc="${entry%%|*}"; src="${entry#*|}"
  healthy_one "$svc" "$src" && continue
  set +e
  one_out="$(WATCHDOG_SERVICE="$svc" WATCHDOG_SRC="$src" WATCHDOG_LINK="/etc/systemd/system/$svc" bash "$WATCHDOG" 2>&1)"
  one_rc=$?
  set -e
  if [[ $one_rc -ne 0 ]]; then
    wd_out="$one_out"; wd_rc=$one_rc; SERVICE="$svc"; break
  fi
  if [[ "$one_out" == RESTORED:* ]]; then
    if [[ "$wd_out" == "OK" ]]; then wd_out="RESTORED:$svc:${one_out#RESTORED:}"; else wd_out="$wd_out,$svc:${one_out#RESTORED:}"; fi
  fi
done

if [[ $wd_rc -eq 0 && "$wd_out" == "OK" ]]; then
  # Something else fixed it between our check and the restore (e.g.
  # systemd's own restart). Healthy now; stay silent.
  if [[ "$(read_state)" != "healthy|"* ]]; then
    record_state "healthy" ""
  fi
  log "observation" "{\"recovered\":\"watchdog reported OK\",\"service\":\"$SERVICE\"}"
  silent "listener recovered" "{\"service\":\"$SERVICE\"}"
  exit 0
fi

if [[ $wd_rc -eq 0 && "$wd_out" == RESTORED:* ]]; then
  what="${wd_out#RESTORED:}"
  if state_recent "restored" "$what" "$RESTORE_DEDUP_SECS"; then
    log "observation" "{\"restore\":\"already reported\",\"restored\":\"$what\",\"service\":\"$SERVICE\"}"
    silent "restore already reported" "{\"restored\":\"$what\",\"service\":\"$SERVICE\"}"
    exit 0
  fi
  record_state "restored" "$what"
  wake "discord listener restored" "$(jq -n -c --arg restored "$what" --arg service "$SERVICE" --arg at "$(iso_now)" '{restored:$restored, service:$service, at:$at}')"
  exit 0
fi

# Restore failed (or unexpected output): must surface, but dedup repeat
# wakes for the same outage so a persistent failure does not spam a
# worker every 5s.
if state_recent "failed" "$SERVICE" "$DEDUP_SECS"; then
  log "observation" "{\"restore_failure\":\"already reported\",\"service\":\"$SERVICE\"}"
  silent "restore failure already reported" "{\"service\":\"$SERVICE\"}"
  exit 0
fi
record_state "failed" "$SERVICE"
wake "discord listener restore failed" "$(jq -n -c --arg service "$SERVICE" --arg output "$wd_out" --arg at "$(iso_now)" '{failed:$service, output:$output, at:$at}')"
exit 0
