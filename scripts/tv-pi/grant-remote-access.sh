#!/bin/sh
# DD Mau TV Pi: one-time "let the Mac fix this Pi remotely" step. Run ON THE
# PI with sudo — the owner types the Pi password once:
#   scp scripts/tv-pi/grant-remote-access.sh ddmau@<pi>:/tmp/ && ssh -t ddmau@<pi> sudo sh /tmp/grant-remote-access.sh
# 1. ddmau may use sudo without a password (SSH is key-only, so only this
#    Mac's key — or someone at the keyboard who knows the password — gets in).
#    Same as Webster TV2. The file is validated; a bad one is removed.
# 2. Tailscale login (prints a link to open), so the Pi is reachable from
#    anywhere. Afterwards: in the Tailscale admin console, "Disable key
#    expiry" on this machine, or it drops off Tailscale after ~6 months.
set -e
F=/etc/sudoers.d/010-ddmau-nopasswd
echo 'ddmau ALL=(ALL) NOPASSWD: ALL' > "$F.tmp"
chmod 0440 "$F.tmp"
if visudo -cf "$F.tmp" >/dev/null; then mv "$F.tmp" "$F"; echo "✓ remote fixes allowed (passwordless sudo for ddmau)"; else rm -f "$F.tmp"; echo "sudo rule invalid — not installed"; exit 1; fi
if ! command -v tailscale >/dev/null 2>&1; then
  echo "Tailscale not installed — installing…"
  curl -fsSL https://pkgs.tailscale.com/stable/debian/trixie.noarmor.gpg -o /usr/share/keyrings/tailscale-archive-keyring.gpg
  curl -fsSL https://pkgs.tailscale.com/stable/debian/trixie.tailscale-keyring.list -o /etc/apt/sources.list.d/tailscale.list
  apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq tailscale
  systemctl enable --now tailscaled
fi
tailscale set --operator=ddmau 2>/dev/null || true
if tailscale status >/dev/null 2>&1; then
  echo "✓ Tailscale already logged in: $(tailscale ip -4 2>/dev/null | head -1)"
else
  echo
  echo ">>> Open the link below (Cmd-click), sign in to Tailscale and approve this Pi:"
  # --reset: an older login may have saved flags (e.g. --hostname) that make a
  # bare "tailscale up" refuse; reset = defaults (hostname = this Pi's name).
  tailscale up --reset
  tailscale set --operator=ddmau 2>/dev/null || true
  echo "✓ Tailscale logged in: $(tailscale ip -4 2>/dev/null | head -1)"
fi
echo "DONE — you can close this tab."
