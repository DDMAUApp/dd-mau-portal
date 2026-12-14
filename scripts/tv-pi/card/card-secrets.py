#!/usr/bin/env python3
"""Ask (once) for the TV Pi login password and each store's Wi-Fi password.

    python3 scripts/tv-pi/card/card-secrets.py "<store-1 SSID>" "<store-2 SSID>"

Nothing typed is saved or shown: the login password is stored only as a
SHA-512 crypt hash, and each Wi-Fi password only as its WPA key (the same
64-character key Raspberry Pi Imager writes). Saved to
~/.config/ddmau-tv-card/secrets.json (owner-only). Delete that file when the
cards are done:  rm -rf ~/.config/ddmau-tv-card
"""
import getpass, hashlib, json, os, subprocess, sys

PI_ONLY = '--pi-only' in sys.argv  # change just the Pi password, keep the saved Wi-Fi
sys.argv = [a for a in sys.argv if a != '--pi-only']
if len(sys.argv) < 2 and not PI_ONLY:
    sys.exit('usage: card-secrets.py "<ssid 1>" ["<ssid 2>" ...]   or   card-secrets.py --pi-only')

def ask_twice(prompt):
    while True:
        a = getpass.getpass(prompt + ': ')
        b = getpass.getpass('  again: ')
        if a == b and a:
            return a
        print('  did not match — try again')

print('TV Pi login password (user "ddmau"; used for sudo at the keyboard).')
pw = ask_twice('Pi password')
pw_hash = subprocess.run(['openssl', 'passwd', '-6', '-stdin'], input=pw.encode(),
                         capture_output=True, check=True).stdout.decode().strip()
assert pw_hash.startswith('$6$'), 'hashing failed'
del pw

wifi = []
if PI_ONLY:
    wifi = json.load(open(os.path.expanduser('~/.config/ddmau-tv-card/secrets.json')))['wifi']
for ssid in ([] if PI_ONLY else sys.argv[1:]):
    while True:
        p = ask_twice(f'Wi-Fi password for "{ssid}"')
        if 8 <= len(p) <= 63:
            break
        print('  Wi-Fi passwords are 8 to 63 characters — try again')
    psk = hashlib.pbkdf2_hmac('sha1', p.encode(), ssid.encode(), 4096, 32).hex()
    del p
    wifi.append({'ssid': ssid, 'psk': psk})

d = os.path.expanduser('~/.config/ddmau-tv-card')
os.makedirs(d, mode=0o700, exist_ok=True)
path = os.path.join(d, 'secrets.json')
fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
with os.fdopen(fd, 'w') as f:
    json.dump({'pw_hash': pw_hash, 'wifi': wifi}, f)
print(f'Saved (hashes only) for: ' + ', '.join(w["ssid"] for w in wifi))
