# TV Pi setup — the checklist for every new or re-flashed card

## Preferred (2026-12-14): a ready-to-plug card, built on the Mac
Everything is on the card — both stores' Wi-Fi, kiosk, Pi 4 color fix
(`tv-fullrange.sh`), watchdog, Chromium prefs — and first boot installs
Chromium + Tailscale and reboots into the menu (~5-10 min, needs internet).
1. Once: `python3 scripts/tv-pi/card/card-secrets.py "<store-1 SSID>" "<store-2 SSID>"`
   (owner types the Pi password + each Wi-Fi password; only hashes are saved to
   `~/.config/ddmau-tv-card/secrets.json` — delete that folder when done).
2. Per card: `diskutil list external`, then
   `scripts/tv-pi/card/flash-card.sh <hostname> <tv_id> <diskN>` (asks "yes" + the Mac password).
   OS image: `~/Developer/tv-pi-images/2026-11-30-raspios-trixie-arm64.img.xz`
   (same build as the Webster photo TV; checksum-pinned in the script).
3. Boot it on the store Wi-Fi (~5-10 min first-time setup, one reboot). Then
   from the Mac: `ssh ddmau@<ip> sudo tailscale up --reset` (owner opens the
   login link; in the Tailscale admin console "Disable key expiry" on the
   machine), verify (below), and lock it:
   `ssh ddmau@<ip> sudo /usr/local/sbin/ddmau-protect`. Unlock to change
   things: `sudo /usr/local/sbin/ddmau-unprotect` (both reboot).
   ddmau has passwordless sudo (SSH is key-only) so every fix is remote.
First-boot log on the Pi: `/var/log/ddmau-firstboot.log`.
Maryland Heights (2026-12-14): `ddmau-md-tv1` → `maryland-1`, `ddmau-md-tv2` → `maryland-2`,
`ddmau-md-photos` → `maryland-photos`.

## What every TV Pi has (2026-12-14 standard)
- Chromium opens `file:///usr/local/share/ddmau/start.html?tv=<id>` first: it
  shows `/var/lib/ddmau-tv/last-good.png` (last good picture of the menu) at
  once and switches to the live menu as soon as app.ddmaustl.com answers — so a
  Pi that boots with the internet down still shows the menu.
- The watchdog screenshots the live menu hourly while its heartbeat is healthy;
  `ddmau-save-snapshot` (root cron 15:15 daily) copies it to the card, through
  the overlay when power-cut protection is on.
- Invisible mouse pointer (`make-blank-cursor.py`, labwc `XCURSOR_THEME`).
- Power-cut protection (overlay) + weekly reboot Sun 4:30; Tailscale; timezone
  America/Chicago; passwordless sudo.

Bring an existing Pi up to this standard from the Mac:
1. `scp scripts/tv-pi/grant-remote-access.sh ddmau@<ip>:/tmp/ && ssh -t ddmau@<ip> sudo sh /tmp/grant-remote-access.sh`
   (owner types the Pi password once + opens the Tailscale link; skip if
   `sudo -n true` already works and Tailscale is logged in).
2. Protection must be OFF. `scripts/tv-pi/upgrade-tv-pi.sh ddmau@<ip> [ssh opts]`
   (idempotent; takes effect at the next reboot).
3. Reboot, check the menu, then `sudo /usr/local/sbin/ddmau-protect`.

## Older method (Imager GUI + setup script over SSH)

Every TV Pi gets the **power-cut protection** (read-only system). Without it, an
outage can damage the card. On 2026-11-25 a day-long outage at Webster killed
the photo TV that way, and the card had to be re-flashed.

## 1. Flash (Raspberry Pi Imager on the Mac)
- Device: the Pi's model. OS: Raspberry Pi OS (64-bit).
- Hostname: keep the old one (for example `ddmau-pi5`). User: `ddmau`. Time zone: America/Chicago.
- Wi-Fi: the store's SSID. Webster is **`DD Mau-5G`**, with a capital G. The owner types the password.
- SSH: **public key**, pasted from `~/.ssh/id_ed25519.pub` on the Mac.

## 2. Find it on the store Wi-Fi
Tailscale is not on a fresh card. Go through a live Pi at the same store, for example Webster TV2 (`ddmau@100.118.160.15`):
```
ssh ddmau@100.118.160.15 'for i in $(seq 2 254); do (ping -c1 -W1 192.168.1.$i >/dev/null 2>&1 &); done; sleep 3; ip neigh | grep -iE "2c:cf:67|d8:3a:dd|dc:a6:32|e4:5f:01"'
```
These are Raspberry Pi MAC prefixes. TV1 (ddmau-pi4) is `2c:cf:67:47:b9:88`.

## 3. Run the setup from the Mac
```
scripts/tv-pi/setup-tv-pi.sh ddmau@<lan-ip> <tv_id> -o HostKeyAlias=<name>-lan -J ddmau@100.118.160.15
```
`tv_id` is the `tv_configs` doc id, for example `webster-photos`. The script asks for the Pi's password once. It then:
- installs Chromium if the image lacks it (2026-11 images ship without it)
- locks the system read-only
- adds a weekly Sunday 4:30 AM reboot
- reboots the Pi

## 4. Verify
- `tv_heartbeats/<tv_id>.lastSeenAt` is fresh.
- `ssh … 'grep overlayroot /proc/cmdline'` shows `overlayroot=tmpfs`.
- `ssh … 'XDG_RUNTIME_DIR=/run/user/1000 WAYLAND_DISPLAY=wayland-0 grim /tmp/x.png'`, then scp the file and look at it.

## Changing a protected Pi later
1. Run `sudo raspi-config nonint do_overlayfs 1 && sudo reboot` to make it writable.
2. Make the change.
3. Run `sudo sh ~/protect.sh` to lock it again.

Anything edited while it is locked is lost on the next reboot.
