#!/bin/bash
# Flash one DD Mau TV Pi card on the Mac — plug it into the Pi and it's a TV.
#
#   scripts/tv-pi/card/flash-card.sh <hostname> <tv_id> <diskN>
#   e.g. scripts/tv-pi/card/flash-card.sh ddmau-md-tv1 maryland-1 disk6
#
# Before the first card: python3 scripts/tv-pi/card/card-secrets.py "<ssid>" ...
# Find the card:          diskutil list external
#
# Asks for the MAC's password once (sudo, for writing the raw card). Refuses
# anything that isn't an external/removable disk between 8 and 260 GB.
# After flashing it checks the card's boot partition, then ejects it.
# First boot on the Pi takes ~5-10 min (installs Chromium + Tailscale, then
# reboots once into the menu). See scripts/tv-pi/README.md.
set -euo pipefail
HOST="${1:-}"; TV_ID="${2:-}"; DISK="${3:-}"
[ -n "$HOST" ] && [ -n "$TV_ID" ] && [ -n "$DISK" ] || { sed -n '2,13p' "$0"; exit 1; }
DISK="${DISK#/dev/}"
case "$DISK" in disk[0-9]|disk[0-9][0-9]) ;; *) echo "disk must look like disk6"; exit 1;; esac
HERE="$(cd "$(dirname "$0")" && pwd)"
IMAGER="/Applications/Raspberry Pi Imager.app/Contents/MacOS/rpi-imager"
IMG="${DDMAU_TV_IMAGE:-$HOME/Developer/tv-pi-images/2026-11-30-raspios-trixie-arm64.img.xz}"
IMG_SHA="f3bbec1ef9f0303d9bbb4e67f5cf5ce3ec05b07606919d2895f0feac04344577"

[ -f "$HOME/.config/ddmau-tv-card/secrets.json" ] || [ "${DDMAU_CHECK_ONLY:-0}" = "1" ] || { echo "Run card-secrets.py first."; exit 1; }
[ -f "$IMG" ] || { echo "Missing OS image: $IMG"; exit 1; }

# ── Safety: only a removable card of a sane size, never the Mac's own disk ──
INFO="$(diskutil info "/dev/$DISK")" || { echo "No such disk /dev/$DISK"; exit 1; }
field() { printf '%s\n' "$INFO" | awk -F': *' -v k="$1" '$1 ~ "^ *"k"$" {print $2; exit}'; }
INTERNAL="$(field 'Device Location')"; [ -z "$INTERNAL" ] && INTERNAL="$(field 'Internal')"
REMOVABLE="$(field 'Removable Media')"; PROTO="$(field 'Protocol')"; VIRT="$(field 'Virtual')"
BYTES="$(printf '%s\n' "$INFO" | sed -n 's/.*Disk Size:.*(\([0-9]*\) Bytes).*/\1/p' | head -1)"
GB=$(( ${BYTES:-0} / 1000000000 ))
ROOTDISK="$(diskutil info / | awk -F': *' '/Part of Whole/ {print $2}')"
echo "Target /dev/$DISK: ${GB} GB | location: $INTERNAL | removable: $REMOVABLE | protocol: $PROTO | virtual: ${VIRT:-?}"
[ "$DISK" != "$ROOTDISK" ] || { echo "REFUSED: that is the Mac's startup disk"; exit 1; }
case "$INTERNAL" in Internal|Yes) case "$PROTO" in "Secure Digital"|SD) ;; *) echo "REFUSED: internal disk"; exit 1;; esac;; esac
case "$VIRT" in Yes) echo "REFUSED: virtual disk (disk image)"; exit 1;; esac
case "$PROTO" in "Disk Image"|"Apple Fabric"|PCI*|NVMe*) echo "REFUSED: not a card ($PROTO)"; exit 1;; esac
[ "$GB" -ge 8 ] && [ "$GB" -le 260 ] || { echo "REFUSED: size ${GB} GB is not an SD card"; exit 1; }
diskutil list "/dev/$DISK" | sed -n '1,8p'
[ "${DDMAU_CHECK_ONLY:-0}" = "1" ] && { echo "CHECK_ONLY: target accepted"; exit 0; }

echo "Checking the OS image…"
echo "$IMG_SHA  $IMG" | shasum -a 256 -c --quiet - || { echo "OS image checksum MISMATCH"; exit 1; }

TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
python3 "$HERE/make-card.py" "$HOST" "$TV_ID" "$TMP"

read -r -p "ERASE /dev/$DISK (${GB} GB) and make it '$HOST' showing ?tv=$TV_ID ? Type yes: " OK
[ "$OK" = "yes" ] || { echo "Cancelled."; exit 1; }

diskutil unmountDisk "/dev/$DISK" >/dev/null
echo "Writing (Mac password next, then ~5-10 min)…"
sudo "$IMAGER" --cli --quiet --disable-eject \
  --cloudinit-userdata "$TMP/user-data" \
  --cloudinit-networkconfig "$TMP/network-config" \
  "$IMG" "/dev/$DISK"

# ── Check the boot partition really carries our files ──
sleep 3
diskutil mountDisk "/dev/$DISK" >/dev/null 2>&1 || true
sleep 2
BOOT="$(diskutil info "/dev/${DISK}s1" | awk -F': *' '/Mount Point/ {print $2}')"
[ -n "$BOOT" ] && [ -d "$BOOT" ] || { echo "Could not mount the card's boot partition to check it"; exit 1; }
cmp -s "$TMP/user-data" "$BOOT/user-data" && echo "✓ user-data" || { echo "user-data differs — copying ours"; (umask 077; cp "$BOOT/user-data" "$HOME/.config/ddmau-tv-card/imager-user-data.$HOST"); cp "$TMP/user-data" "$BOOT/user-data"; }
cmp -s "$TMP/network-config" "$BOOT/network-config" && echo "✓ network-config" || { echo "network-config differs — copying ours"; cp "$TMP/network-config" "$BOOT/network-config"; }
[ -f "$BOOT/meta-data" ] && echo "✓ meta-data (Imager's)" || { cp "$TMP/meta-data" "$BOOT/meta-data"; echo "✓ meta-data (ours)"; }
grep -q 'ds=nocloud' "$BOOT/cmdline.txt" && echo "✓ cmdline has ds=nocloud" || echo "(cmdline has no ds=nocloud — Pi OS still reads /boot/firmware)"
grep -q "hostname: $HOST" "$BOOT/user-data" && echo "✓ hostname $HOST" || { echo "HOSTNAME CHECK FAILED"; exit 1; }
sync
diskutil eject "/dev/$DISK" >/dev/null && echo "Ejected. Card '$HOST' (?tv=$TV_ID) is ready."
