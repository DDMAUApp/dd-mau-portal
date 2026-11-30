#!/bin/sh
# Set up a freshly flashed DD Mau TV Pi — run FROM THE MAC.
#
#   scripts/tv-pi/setup-tv-pi.sh <ssh-target> <tv_id> [ssh options...]
#   e.g. scripts/tv-pi/setup-tv-pi.sh ddmau@192.168.1.32 webster-photos \
#          -o HostKeyAlias=ddmau-pi5-lan -J ddmau@100.118.160.15
#
# Step 1 (no password): kiosk launcher, watchdog, crontab, browser prefs.
# Step 2 (asks for the Pi's sudo password ONCE): installs Chromium if the
#   image lacks it (2026-11 Trixie images ship WITHOUT it), then turns on the
#   POWER-CUT PROTECTION — read-only root (overlayfs) + read-only /boot +
#   weekly Sunday 04:30 reboot — and reboots.
#
# Why step 2 is not optional: 2026-11-25 a day-long power outage killed the
# Webster photo TV (pi5) — files half-written at the moment power dropped,
# polkit/udisks2/NetworkManager never came back, card had to be re-flashed.
# With the overlay on, nothing on the card is ever written, so a power cut
# cannot damage it.
#
# To change anything on a protected Pi later: sudo raspi-config nonint
# do_overlayfs 1 && sudo reboot (makes it writable), edit, then re-run
# protect (do_overlayfs 0) and reboot. Edits made while protected vanish on
# the next reboot.
set -e
TARGET="$1"; TV_ID="$2"
[ -n "$TARGET" ] && [ -n "$TV_ID" ] || { echo "usage: $0 <ssh-target> <tv_id> [ssh opts]"; exit 1; }
shift 2
HERE="$(cd "$(dirname "$0")" && pwd)"
TMP="$(mktemp -d)"
sed "s/__TV_ID__/$TV_ID/g" "$HERE/kiosk-autostart.template" > "$TMP/autostart"
printf 'TV_ID=%s\n' "$TV_ID" > "$TMP/ddmau-tv.conf"
printf '%s\n' '# DD Mau TV watchdog — see ~/bin/ddmau-tv-watchdog.sh' \
  '*/2 * * * * $HOME/bin/ddmau-tv-watchdog.sh watchdog' \
  '7,27,47 * * * * $HOME/bin/ddmau-tv-watchdog.sh nightly' > "$TMP/crontab.txt"

ssh "$@" "$TARGET" 'mkdir -p ~/bin ~/.config/labwc ~/.config/chromium/Default'
scp -q "$@" "$TMP/autostart" "$TARGET:.config/labwc/autostart"
scp -q "$@" "$HERE/ddmau-tv-watchdog.sh" "$TARGET:bin/"
scp -q "$@" "$TMP/ddmau-tv.conf" "$TARGET:.config/"
scp -q "$@" "$TMP/crontab.txt" "$TARGET:/tmp/"
scp -q "$@" "$HERE/protect.sh" "$TARGET:protect.sh"
ssh "$@" "$TARGET" 'chmod +x ~/bin/ddmau-tv-watchdog.sh ~/.config/labwc/autostart ~/protect.sh
  crontab /tmp/crontab.txt
  [ -f ~/.config/chromium/Default/Preferences ] || echo "{\"profile\":{\"exit_type\":\"Normal\",\"exited_cleanly\":true,\"default_content_setting_values\":{\"geolocation\":2,\"notifications\":2}}}" > ~/.config/chromium/Default/Preferences
  echo "step 1 done on $(hostname)"'
rm -rf "$TMP"

echo
echo "Step 2 — type the Pi's password when asked (installs Chromium if missing, locks the card, reboots):"
ssh -t "$@" "$TARGET" 'sudo sh ~/protect.sh'
