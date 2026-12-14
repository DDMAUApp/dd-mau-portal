#!/usr/bin/env python3
"""Point a TV Pi's kiosk launcher at the local start page (2026-12-14).

    python3 fix-launcher.py <launcher-file>

Rewrites the final Chromium argument "https://app.ddmaustl.com/?tv=<id>" to
"file:///usr/local/share/ddmau/start.html?tv=<id>" and shortens the network
wait (the start page covers the offline case). Idempotent. Also repairs a
\\"...\\" quoting slip from the first rollout.
"""
import re, sys

p = sys.argv[1]
s = open(p).read()
n = s.replace('\\"file:///usr/local/share/ddmau/start.html', '"file:///usr/local/share/ddmau/start.html')
n = re.sub(r'(start\.html\?tv=[a-z0-9-]+)\\"', r'\1"', n)
n = re.sub(r'(?m)^(\s*)"https://app\.ddmaustl\.com/\?tv=([a-z0-9-]+)"\s*$',
           r'\1"file:///usr/local/share/ddmau/start.html?tv=\2"', n)
n = n.replace('nm-online -s -q -t 60', 'nm-online -s -q -t 20')
n = n.replace('for i in $(seq 1 30); do', 'for i in $(seq 1 8); do')
if n != s:
    open(p, 'w').write(n)
    print('launcher updated:', p)
else:
    print('launcher already up to date:', p)
