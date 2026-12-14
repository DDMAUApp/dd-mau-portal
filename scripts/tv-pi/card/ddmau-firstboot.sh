#!/bin/sh
# DD Mau TV Pi — first boot (runs ONCE as root from cloud-init runcmd).
# Written onto the card by scripts/tv-pi/flash-card.sh. Log:
# /var/log/ddmau-firstboot.log   Done marker: /var/lib/ddmau-firstboot.done
#
# The kiosk files, watchdog, color fix and both stores' Wi-Fi are already on
# the card (cloud-init write_files + network-config). This adds what needs the
# internet or root, then reboots once into the finished TV.
exec >>/var/log/ddmau-firstboot.log 2>&1
[ -f /var/lib/ddmau-firstboot.done ] && { echo "$(date -Is) already done"; exit 0; }
echo "$(date -Is) firstboot start on $(hostname)"

# Wait for the internet (Wi-Fi can take a while on first boot).
for i in $(seq 1 90); do
  curl -sf -o /dev/null --max-time 5 https://deb.debian.org/ && break
  sleep 5
done

retry() { n=0; until "$@"; do n=$((n+1)); [ $n -ge 4 ] && return 1; sleep 20; done; }

# 1. Chromium — 2026-11 Trixie images ship WITHOUT it.
if ! command -v chromium >/dev/null 2>&1; then
  retry sh -c 'apt-get update && DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=300 install -y chromium' \
    && echo "chromium installed" || echo "CHROMIUM INSTALL FAILED"
fi

# 2. Tailscale (official signed apt repo, same as the Webster Pis). The
#    owner logs it in once over SSH: `tailscale up` (no sudo — operator).
if ! command -v tailscale >/dev/null 2>&1; then
  retry sh -c 'curl -fsSL https://pkgs.tailscale.com/stable/debian/trixie.noarmor.gpg -o /usr/share/keyrings/tailscale-archive-keyring.gpg \
    && curl -fsSL https://pkgs.tailscale.com/stable/debian/trixie.tailscale-keyring.list -o /etc/apt/sources.list.d/tailscale.list \
    && apt-get update && DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=300 install -y tailscale' \
    && echo "tailscale installed" || echo "TAILSCALE INSTALL FAILED"
fi
if command -v tailscale >/dev/null 2>&1; then
  systemctl enable --now tailscaled
  sleep 3
  tailscale set --operator=ddmau && echo "tailscale operator=ddmau"
fi

# 3. Pi 4 true 4K output (the color script then picks 4K30 on 4K TVs).
if ! grep -q '^hdmi_enable_4kp60=1' /boot/firmware/config.txt; then
  printf '\n[all]\nhdmi_enable_4kp60=1\n' >> /boot/firmware/config.txt
fi

# 4. Never blank the screen.
raspi-config nonint do_blanking 1 || true

# 5. Sudo rule (passwordless, for remote fixes). A bad sudoers file would
#    break sudo entirely — remove it if it doesn't validate.
for f in /etc/sudoers.d/010-ddmau-nopasswd /etc/sudoers.d/020-ddmau-tv; do
  [ -f "$f" ] || continue
  chmod 0440 "$f"
  visudo -cf "$f" || { echo "sudoers rule $f INVALID — removed"; rm -f "$f"; }
done

# 5b. Invisible mouse pointer (labwc reads XCURSOR_* at session start).
su ddmau -c 'python3 /usr/local/share/ddmau/make-blank-cursor.py ~/.local/share/icons/ddmau-blank' \
  && { grep -q XCURSOR_THEME /home/ddmau/.config/labwc/environment 2>/dev/null \
       || printf 'XCURSOR_THEME=ddmau-blank\nXCURSOR_SIZE=24\n' >> /home/ddmau/.config/labwc/environment; echo "blank cursor set"; }

# 6. Watchdog crontab + ownership of the user's files.
chown -R ddmau:ddmau /home/ddmau/.config /home/ddmau/bin /home/ddmau/.ddmau-crontab
crontab -u ddmau /home/ddmau/.ddmau-crontab && echo "crontab installed"

touch /var/lib/ddmau-firstboot.done
echo "$(date -Is) firstboot done — rebooting"
sync
systemctl reboot
