#!/bin/bash
# ─────────────────────────────────────────────────────────────────────────
# DD Mau menu-TV watchdog — installed 2026-09-17 (Andrew: Webster 1 + 2 sat on
# Chromium's white "Aw, Snap! Error code 5" page for 3 days after the renderer
# ran out of memory at 57 days of uptime; lwrespawn only relaunches when the
# whole BROWSER exits, so a dead tab never healed).
#
#   watchdog  (cron, every 2 min)  The menu page writes a heartbeat to
#             Firestore every 60 s. If OUR heartbeat is older than STALE_S on
#             TWO consecutive runs while the app AND Firestore are reachable
#             from this Pi, the page is dead → restart the browser (lwrespawn
#             brings it back). Network down ⇒ do nothing (a restart would land
#             on an error page). Restarts that do not bring the heartbeat back
#             back off: 3 tries 15 min apart, then hourly, then every 6 h.
#   nightly   (cron, minutes 7/27/47; acts only in the 04:xx America/Chicago
#             hour, once per day)  Restart the browser to reset memory growth —
#             only if the app is reachable.
#
# The heartbeat is trustworthy because the PAGE refuses to heartbeat from
# previews and personal devices (src/data/tvHeartbeatGate.js in the portal).
#
# No sudo anywhere. Log: ~/ddmau-tv-watchdog.log   Config: ~/.config/ddmau-tv.conf
# Dry run:  DDMAU_DRY=1 ~/bin/ddmau-tv-watchdog.sh watchdog
# Remove:   crontab -l | grep -v ddmau-tv-watchdog | crontab -
# ─────────────────────────────────────────────────────────────────────────
set -u
MODE="${1:-watchdog}"
CONF="$HOME/.config/ddmau-tv.conf"
LOG="$HOME/ddmau-tv-watchdog.log"
STATE="$HOME/.cache/ddmau-tv-watchdog"
APP_URL="https://app.ddmaustl.com/version.json"
PROJECT="dd-mau-staff-app"
API_KEY="AIzaSyDTJccmQHzvbgwW_9_1aDDkAgK0B4PJfkQ"   # the app's PUBLIC web key (same one every browser downloads)
STALE_S="${DDMAU_STALE_S:-180}"      # page beats every 60 s; 3 min silent, confirmed 2 min later = dead
MIN_GAP_S=900                        # never restart more than once per 15 min
BOOT_GRACE_S=180                     # give a freshly started browser time to load
HEALTHY_RESET_S=1800                 # only 30 min of health after a restart clears the failure count
DRY="${DDMAU_DRY:-0}"

case "$MODE" in watchdog|nightly) ;; *) echo "usage: $0 watchdog|nightly" >&2; exit 1 ;; esac
[ -r "$CONF" ] || { echo "missing $CONF (needs TV_ID=...)" >&2; exit 1; }
# shellcheck disable=SC1090
. "$CONF"
[ -n "${TV_ID:-}" ] || { echo "TV_ID not set in $CONF" >&2; exit 1; }
mkdir -p "$STATE"

log() {
  printf '%s [%s] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$MODE" "$*" >> "$LOG"
  [ "$DRY" = "1" ] && printf '%s\n' "$*"
  # keep the log small: last 600 lines once it passes ~256 KB
  if [ "$(stat -c %s "$LOG" 2>/dev/null || echo 0)" -gt 262144 ]; then
    tail -n 600 "$LOG" > "$LOG.tmp" && mv "$LOG.tmp" "$LOG"
  fi
  return 0
}
# Log a recurring condition only when it CHANGES. Problem states carry today's
# date in their key, so a condition that persists is re-logged once a day
# instead of going quiet forever.
status() {
  local key="$1"; shift
  [ "$key" = "ok" ] || key="$key@$(date +%F)"
  local prev; prev="$(cat "$STATE/status" 2>/dev/null || true)"
  if [ "$prev" != "$key" ] || [ "$DRY" = "1" ]; then log "$*"; fi
  [ "$DRY" = "1" ] || printf '%s' "$key" > "$STATE/status"
  return 0
}
# State files are plain integers; anything else (empty file after a power cut,
# a future-dated stamp) reads as the fallback so a guard can never fail OPEN.
num() { case "${1:-}" in ''|*[!0-9]*) printf '%s' "${2:-0}" ;; *) printf '%s' "$1" ;; esac; }
read_num() { num "$(cat "$1" 2>/dev/null)" "${2:-0}"; }
put() { [ "$DRY" = "1" ] || printf '%s' "$2" > "$STATE/$1"; }
now_s() { date +%s; }
since_restart_s() {
  local last s; last="$(read_num "$STATE/last_restart" 0)"; s=$(( $(now_s) - last ))
  [ "$s" -lt 0 ] && s=0                      # clock stepped back → treat as "just restarted"
  printf '%s' "$s"
}

# Hourly-ish cron: leave at once outside the 04:xx Central hour — BEFORE the
# lock, so these no-op runs never starve a watchdog run (review 2026-09-17).
CHI_DATE="$(TZ=America/Chicago date +%F)"
if [ "$MODE" = nightly ] && [ "${DDMAU_FORCE_HOUR:-0}" != "1" ]; then
  [ "$(TZ=America/Chicago date +%H)" = "04" ] || exit 0
  [ "$(cat "$STATE/nightly_done" 2>/dev/null)" = "$CHI_DATE" ] && exit 0
fi

# One instance at a time. The watchdog gives way instantly; the nightly WAITS
# (it has one job a day and must not lose a coin flip to a 2-second watchdog run).
exec 9>"$STATE/lock"
if [ "$MODE" = nightly ]; then
  flock -w 120 9 || { log "could not get the lock in 120 s — will retry at the next slot"; exit 0; }
else
  flock -n 9 || exit 0
fi

app_reachable() { curl -fsS -o /dev/null --max-time 10 "$APP_URL?t=$(now_s)"; }

# The kiosk BROWSER process = a process named exactly "chromium" whose command
# line has no --type= flag (renderers, gpu, zygotes and utilities all carry
# one). Oldest-pid guessing could pick an orphaned child after a SIGKILL.
browser_pid() {
  local p
  p="$(pgrep -x chromium -a 2>/dev/null | grep -v -- '--type=' | awk 'NR==1{print $1}')"
  [ -n "$p" ] && printf '%s' "$p"
}
browser_age_s() { local p; p="$(browser_pid)" || return 1; num "$(ps -o etimes= -p "$p" 2>/dev/null | tr -d ' ')" 999999; }

restart_browser() {
  local why="$1" pid
  pid="$(browser_pid)" || { status "no-browser" "browser is not running at all and lwrespawn did not bring it back — needs a reboot ($why)"; return 1; }
  if [ "$DRY" = "1" ]; then log "DRY RUN: would restart browser pid $pid — $why"; return 0; fi
  put last_restart "$(now_s)"
  log "restarting browser pid $pid — $why"
  kill "$pid" 2>/dev/null
  # lwrespawn relaunches within ~1 s; escalate if the old process ignores SIGTERM.
  local i; for i in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$pid" 2>/dev/null || break; /bin/sleep 1; done
  if kill -0 "$pid" 2>/dev/null; then
    log "pid $pid ignored SIGTERM — sending SIGKILL"
    kill -9 "$pid" 2>/dev/null
    rm -f "$HOME"/.config/chromium/Singleton* 2>/dev/null
  fi
  put status "restarted"
  return 0
}

# "Last good menu" picture (2026-12-14). While the page is HEALTHY (fresh
# heartbeat) and the browser has been up 10+ min (so it is the live menu, not
# the start page), save a screenshot at most hourly. ddmau-save-snapshot (root,
# daily) keeps it across reboots; start.html shows it when the Pi starts with
# no internet. Never fatal.
snapshot_if_due() {
  [ "$DRY" = "1" ] && return 0
  command -v grim >/dev/null 2>&1 || return 0
  [ "$(browser_age_s || echo 0)" -ge 600 ] || return 0
  local last; last="$(read_num "$STATE/last_snapshot" 0)"
  [ $(( $(now_s) - last )) -ge 3600 ] || return 0
  local wl; wl="$(ls /run/user/"$(id -u)"/wayland-* 2>/dev/null | grep -v lock | head -1)"
  [ -n "$wl" ] || return 0
  if XDG_RUNTIME_DIR="/run/user/$(id -u)" WAYLAND_DISPLAY="$(basename "$wl")" grim "$STATE/last-good.png.tmp" 2>/dev/null \
     && [ "$(stat -c %s "$STATE/last-good.png.tmp" 2>/dev/null || echo 0)" -ge 20000 ]; then
    mv -f "$STATE/last-good.png.tmp" "$STATE/last-good.png"
    put last_snapshot "$(now_s)"
  else
    rm -f "$STATE/last-good.png.tmp"
  fi
  return 0
}

# Seconds since our last heartbeat, measured against FIRESTORE's clock (the
# response Date header) so a wrong Pi clock can never fake staleness. Prints
# the age, or "ERR <reason>" with a non-zero exit — never a number on failure.
heartbeat_age_s() {
  timeout 40 python3 - "$TV_ID" "$PROJECT" "$API_KEY" <<'PY'
import sys, json, urllib.request, urllib.error, email.utils, datetime
tv, project, key = sys.argv[1:4]
url = ("https://firestore.googleapis.com/v1/projects/%s/databases/(default)/documents/tv_heartbeats/%s"
       "?mask.fieldPaths=lastSeenAt&key=%s") % (project, tv, key)
try:
    with urllib.request.urlopen(url, timeout=12) as r:
        now = email.utils.parsedate_to_datetime(r.headers["Date"])
        doc = json.load(r)
    seen = datetime.datetime.fromisoformat(doc["fields"]["lastSeenAt"]["timestampValue"].replace("Z", "+00:00"))
    age = int((now - seen).total_seconds())
    print(age if age > 0 else 0)
except urllib.error.HTTPError as e:          # 403/404 etc: unknown, never "stale"
    print("ERR http-%s" % e.code); sys.exit(2)
except Exception as e:                       # offline, parse error: unknown, never "stale"
    print("ERR %s" % type(e).__name__); sys.exit(2)
PY
}

if [ "$MODE" = nightly ]; then
  if ! app_reachable; then log "app not reachable — skipping this slot (a restart now would land on an error page)"; exit 0; fi
  s="$(since_restart_s)"
  if [ "$s" -lt "$MIN_GAP_S" ] && [ "$DRY" != "1" ]; then
    log "browser was already restarted ${s}s ago — that counts as tonight's reset"
    put nightly_done "$CHI_DATE"; exit 0
  fi
  restart_browser "nightly memory reset" && put nightly_done "$CHI_DATE"
  exit 0
fi

# ── watchdog ──────────────────────────────────────────────────────────────
age_b="$(browser_age_s || echo 999999)"
if [ "$age_b" -lt "$BOOT_GRACE_S" ] && [ "$DRY" != "1" ]; then exit 0; fi
if ! app_reachable; then
  put stale_streak 0
  status "app-unreachable" "app not reachable from this Pi — network problem, leaving the browser alone"
  exit 0
fi
age="$(heartbeat_age_s 2>/dev/null)"; rc=$?
case "$age" in ''|*[!0-9]*) rc=2 ;; esac
if [ "$rc" -ne 0 ]; then
  put stale_streak 0
  reason="$(printf '%s' "${age:-no output}" | tr -c 'A-Za-z0-9 _-' ' ' | cut -c1-40)"
  status "hb-unknown-$reason" "could not read our heartbeat from Firestore ($reason) — leaving the browser alone (tv=$TV_ID)"
  exit 0
fi
if [ "$age" -le "$STALE_S" ]; then
  put stale_streak 0
  if [ "$(since_restart_s)" -gt "$HEALTHY_RESET_S" ] && [ "$DRY" != "1" ]; then rm -f "$STATE/fail_count"; fi
  status "ok" "healthy — heartbeat ${age}s old (tv=$TV_ID)"
  snapshot_if_due
  exit 0
fi
# Stale. One reading is not proof (the page's own catch-up write may be seconds
# away after an internet blip) — act on the second consecutive stale run.
streak=$(( $(read_num "$STATE/stale_streak" 0) + 1 ))
put stale_streak "$streak"
if [ "$streak" -lt 2 ] && [ "$DRY" != "1" ]; then
  status "stale-unconfirmed" "heartbeat ${age}s stale — confirming on the next run before touching the browser"
  exit 0
fi
# A restart that did not bring the heartbeat back is not fixing anything.
fails="$(read_num "$STATE/fail_count" 0)"
if [ "$fails" -ge 6 ]; then gap=21600; elif [ "$fails" -ge 3 ]; then gap=3600; else gap=$MIN_GAP_S; fi
s="$(since_restart_s)"
if [ "$s" -lt "$gap" ] && [ "$DRY" != "1" ]; then
  status "stale-cooldown-$fails" "heartbeat ${age}s stale; ${fails} restart(s) have not fixed it, last one ${s}s ago — next try after ${gap}s. If the menu IS showing, the heartbeat write is what is broken, not the page."
  exit 0
fi
if restart_browser "heartbeat ${age}s stale on 2 runs while app + Firestore are reachable (attempt $((fails + 1)))"; then
  put fail_count "$((fails + 1))"
  put stale_streak 0
fi
exit 0
