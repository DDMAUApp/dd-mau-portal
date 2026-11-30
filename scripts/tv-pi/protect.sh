#!/bin/sh
# DD Mau TV Pi: power-cut protection. Run ON THE PI with sudo (setup-tv-pi.sh
# copies it to ~/protect.sh). Installs Chromium if missing, then makes the
# system read-only (overlayfs root + read-only /boot) and adds a weekly clean
# reboot (Sun 04:30) that also empties the RAM overlay. Reboots at the end.
set -e
command -v chromium >/dev/null 2>&1 || { apt-get update && apt-get install -y chromium; }
echo "30 4 * * 0 root /sbin/reboot" > /etc/cron.d/ddmau-weekly-reboot
raspi-config nonint do_overlayfs 0
grep -q overlayroot=tmpfs /boot/firmware/cmdline.txt && echo "overlay: ON after reboot"
grep -q "defaults,ro" /etc/fstab && echo "boot partition: read-only"
echo "PROTECT_OK — rebooting"
reboot
