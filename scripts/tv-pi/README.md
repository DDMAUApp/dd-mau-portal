# TV Pi setup — the checklist for every new or re-flashed card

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
