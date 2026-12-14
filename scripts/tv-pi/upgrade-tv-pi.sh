#!/bin/sh
# Bring an existing DD Mau TV Pi up to the 2026-12-14 standard — run FROM THE
# MAC. Needs passwordless sudo on the Pi (grant-remote-access.sh) and the
# power-cut protection OFF (changes made while it's on vanish at reboot).
#
#   scripts/tv-pi/upgrade-tv-pi.sh <ssh-target> [ssh options...]
#
# Adds, without touching anything else:
#   - start page: Chromium opens /usr/local/share/ddmau/start.html?tv=<id>,
#     which shows the last good menu picture at once and switches to the live
#     menu as soon as the site answers (menu even when booting offline)
#   - watchdog with the hourly "last good menu" screenshot
#   - ddmau-save-snapshot + daily root cron (keeps the picture across reboots)
#   - invisible mouse pointer
#   - ddmau-protect / ddmau-unprotect helpers
# The launcher edit and the pointer take effect at the next reboot.
set -eu
T="${1:?usage: $0 <ssh-target> [ssh opts]}"; shift
HERE="$(cd "$(dirname "$0")" && pwd)"
scp -q "$@" "$HERE/start.html" "$HERE/ddmau-save-snapshot" "$HERE/ddmau-tv-watchdog.sh" \
  "$HERE/make-blank-cursor.py" "$HERE/fix-launcher.py" "$HERE/card/ddmau-protect" "$HERE/card/ddmau-unprotect" "$T:/tmp/"
ssh "$@" "$T" 'set -eu
grep -q overlayroot=tmpfs /proc/cmdline && { echo "REFUSED: power-cut protection is ON — run sudo /usr/local/sbin/ddmau-unprotect (or raspi-config nonint do_overlayfs 1) and reboot first"; exit 1; }
sudo -n true || { echo "REFUSED: needs passwordless sudo (grant-remote-access.sh)"; exit 1; }
. ~/.config/ddmau-tv.conf; echo "TV_ID=$TV_ID on $(hostname)"
# root parts
sudo install -d -m 0755 /usr/local/share/ddmau /var/lib/ddmau-tv
sudo install -m 0644 /tmp/start.html /usr/local/share/ddmau/start.html
sudo install -m 0755 /tmp/ddmau-save-snapshot /tmp/ddmau-protect /tmp/ddmau-unprotect /usr/local/sbin/
echo "15 15 * * * root /usr/local/sbin/ddmau-save-snapshot >> /var/log/ddmau-snapshot.log 2>&1" | sudo tee /etc/cron.d/ddmau-snapshot >/dev/null
# user parts
install -m 0755 /tmp/ddmau-tv-watchdog.sh ~/bin/ddmau-tv-watchdog.sh
python3 /tmp/make-blank-cursor.py ~/.local/share/icons/ddmau-blank >/dev/null
grep -q XCURSOR_THEME ~/.config/labwc/environment 2>/dev/null || printf "XCURSOR_THEME=ddmau-blank\nXCURSOR_SIZE=24\n" >> ~/.config/labwc/environment
# launcher: whichever this Pi uses (labwc autostart, or TV1-style ~/bin/dd-mau-kiosk.sh)
for f in ~/.config/labwc/autostart ~/bin/dd-mau-kiosk.sh; do
  [ -f "$f" ] || continue
  grep -q "https://app.ddmaustl.com/?tv=" "$f" || continue
  cp -n "$f" "$f.bak-2026-12-14" 2>/dev/null || true
  python3 /tmp/fix-launcher.py "$f"
  sh -n "$f" && echo "launcher syntax OK"
  grep -n "start.html\|nm-online\|seq 1" "$f"
done
rm -f /tmp/fix-launcher.py /tmp/start.html /tmp/ddmau-save-snapshot /tmp/ddmau-tv-watchdog.sh /tmp/make-blank-cursor.py /tmp/ddmau-protect /tmp/ddmau-unprotect
echo "UPGRADE_OK — takes effect at the next reboot"'
