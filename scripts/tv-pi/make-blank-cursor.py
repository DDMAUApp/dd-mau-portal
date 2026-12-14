#!/usr/bin/env python3
"""Write an invisible mouse-pointer theme for a TV Pi (2026-12-14).

    python3 make-blank-cursor.py <out_dir>    # e.g. ~/.local/share/icons/ddmau-blank

labwc (and Chromium via cursor-shape) draw pointers from the theme named in
~/.config/labwc/environment (XCURSOR_THEME=ddmau-blank, XCURSOR_SIZE=24).
Every common pointer name points at one fully transparent 1x1 image, and the
theme inherits nothing, so no name can fall back to a visible arrow.
Pure stdlib — runs on the Pi or the Mac.
"""
import os, struct, sys

out = os.path.expanduser(sys.argv[1] if len(sys.argv) > 1 else '~/.local/share/icons/ddmau-blank')
cur = os.path.join(out, 'cursors')
os.makedirs(cur, exist_ok=True)

def xcursor(size=24):
    # One image chunk: header 36 bytes, ARGB pixels (1x1 transparent).
    w = h = 1
    img = struct.pack('<IIIIIIIII', 36, 0xfffd0002, size, 1, w, h, 0, 0, 0) + struct.pack('<I', 0)
    toc = struct.pack('<III', 0xfffd0002, size, 16 + 12)
    return b'Xcur' + struct.pack('<III', 16, 0x10000, 1) + toc + img

NAMES = '''default left_ptr arrow top_left_arrow pointer hand hand1 hand2 pointing_hand
text xterm ibeam vertical-text wait watch progress left_ptr_watch half-busy
crosshair cross tcross move fleur grab grabbing openhand closedhand all-scroll
not-allowed no-drop forbidden crossed_circle help question_arrow context-menu
cell plus copy alias link dnd-move dnd-copy dnd-link dnd-none
col-resize row-resize sb_h_double_arrow sb_v_double_arrow
n-resize s-resize e-resize w-resize ne-resize nw-resize se-resize sw-resize
ew-resize ns-resize nesw-resize nwse-resize size_hor size_ver size_bdiag size_fdiag
top_side bottom_side left_side right_side top_left_corner top_right_corner
bottom_left_corner bottom_right_corner zoom-in zoom-out right_ptr center_ptr
X_cursor pirate'''.split()

data = xcursor()
with open(os.path.join(cur, 'default'), 'wb') as f:
    f.write(data)
for n in NAMES:
    p = os.path.join(cur, n)
    if n != 'default' and not os.path.lexists(p):
        os.symlink('default', p)
with open(os.path.join(out, 'index.theme'), 'w') as f:
    f.write('[Icon Theme]\nName=ddmau-blank\nComment=Invisible pointer for DD Mau TVs\n')
print(f'blank cursor theme: {out} ({len(NAMES)} names)')
