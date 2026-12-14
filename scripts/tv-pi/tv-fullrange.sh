#!/bin/bash
# DD Mau TV Pi (Pi 4): full-range color + sharpest mode the TV supports.
#
# Standard TV modes (CEA) make the Pi 4 send limited-range video, and TVs that
# treat the input as a PC show washed-out flat color (Webster 2026-07-11). A
# custom (non-CEA) mode or an EDID PC mode makes it send full-range RGB.
#
# Tries, in order, only modes this TV actually lists (a mode the TV can't show
# = "Mode not supported" black screen):
#   custom 3840x2160@30 (needs hdmi_enable_4kp60=1)  ->  EDID 2560x1440 PC mode
#   ->  custom 1920x1080@60.
# Re-applies whenever the TV (re)connects: boot, TV power-cycle, cable replug.
# No sudo — talks to the compositor via wlr-randr. Log: ~/tv-fullrange.log
# Started from ~/.config/labwc/autostart.
export XDG_RUNTIME_DIR=/run/user/1000
LOG="$HOME/tv-fullrange.log"
applied=""
while true; do
  WAYLAND_DISPLAY=$(basename "$(ls /run/user/1000/wayland-* 2>/dev/null | grep -v lock | head -1)" 2>/dev/null)
  export WAYLAND_DISPLAY
  conn=""
  for c in /sys/class/drm/card*-HDMI-A-*/status; do
    if [ "$(cat "$c" 2>/dev/null)" = "connected" ]; then
      conn=$(basename "$(dirname "$c")"); conn=${conn#card?-}; break
    fi
  done
  if [ -n "$conn" ]; then
    if [ "$applied" != "$conn" ] && [ -n "$WAYLAND_DISPLAY" ]; then
      sleep 3
      modes=$(wlr-randr 2>/dev/null | awk -v c="$conn" '$1==c{f=1;next} /^[^ ]/{f=0} f')
      m1440=$(printf '%s\n' "$modes" | grep -o '2560x1440 px, [0-9.]*' | head -1 | sed 's/ px, /@/')
      if printf '%s\n' "$modes" | grep -q '3840x2160 px' \
         && wlr-randr --output "$conn" --custom-mode 3840x2160@30 >>"$LOG" 2>&1; then
        echo "$(date -Is) full-range 4K30 on $conn" >>"$LOG"; applied="$conn"
      elif [ -n "$m1440" ] && wlr-randr --output "$conn" --mode "$m1440" >>"$LOG" 2>&1; then
        echo "$(date -Is) 1440p PC mode ($m1440) on $conn" >>"$LOG"; applied="$conn"
      elif printf '%s\n' "$modes" | grep -q '1920x1080 px' \
         && wlr-randr --output "$conn" --custom-mode 1920x1080@60 >>"$LOG" 2>&1; then
        echo "$(date -Is) full-range 1080p60 on $conn" >>"$LOG"; applied="$conn"
      else
        # Nothing we know fits: leave the TV's own preferred mode alone.
        echo "$(date -Is) no full-range mode applied on $conn; keeping the TV's default" >>"$LOG"; applied="$conn"
      fi
    fi
  else
    applied=""
  fi
  sleep 10
done
