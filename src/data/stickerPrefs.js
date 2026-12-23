// Per-device sticker memory (2026-12-22, Andrew: "make this more user
// friendly and smoother"). Kept in localStorage on purpose — the store
// tablets each live at one station, so "what this tablet prints" is the
// useful signal, and it costs no Firestore reads.
//   • copies  — the last copy count used for each sticker, so the print
//               screen opens on 5× for the thing that's always printed 5×.
//   • usage   — how often each sticker was printed here, for the
//               "Printed most here" row at the top of the Stickers page.

import { TEST_MODE } from './testMode';

const COPIES_KEY = 'ddmau:stickerCopies';
const USE_KEY = 'ddmau:stickerUse';
const MAX_ENTRIES = 200;

export function stickerKey(kind, nameEn) {
    const n = String(nameEn || '').trim().toLowerCase();
    if (!n) return '';
    return `${String(kind || '').trim().toLowerCase()}|${n}`;
}

function read(key) {
    try {
        const v = JSON.parse(localStorage.getItem(key) || '{}');
        return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
    } catch { return {}; }
}
function write(key, obj) {
    try { localStorage.setItem(key, JSON.stringify(obj)); } catch { /* quota / private mode */ }
}
// Keep the newest MAX_ENTRIES by `at`.
function trim(obj) {
    const keys = Object.keys(obj);
    if (keys.length <= MAX_ENTRIES) return obj;
    keys.sort((a, b) => (Number(obj[b]?.at) || 0) - (Number(obj[a]?.at) || 0));
    const out = {};
    for (const k of keys.slice(0, MAX_ENTRIES)) out[k] = obj[k];
    return out;
}

export function getRememberedCopies(key) {
    if (!key) return null;
    const n = Math.floor(Number(read(COPIES_KEY)[key]?.n));
    return n >= 1 && n <= 20 ? n : null;
}

export function rememberCopies(key, n, now = Date.now()) {
    if (!key || TEST_MODE) return;   // 🧪 test mode never changes the tablet's memory
    const c = Math.floor(Number(n));
    if (!(c >= 1 && c <= 20)) return;
    const all = read(COPIES_KEY);
    all[key] = { n: c, at: now };
    write(COPIES_KEY, trim(all));
}

export function recordStickerUse(key, now = Date.now()) {
    if (!key || TEST_MODE) return;
    const all = read(USE_KEY);
    const prev = all[key] || { n: 0 };
    all[key] = { n: (Number(prev.n) || 0) + 1, at: now };
    write(USE_KEY, trim(all));
}

// Most-printed keys on this device, newest-first on ties. Only stickers
// printed at least twice count (one-offs aren't "usual"). Entries untouched
// for 60 days drop out so last season's specials fade away.
export function topStickerKeys(limit = 8, now = Date.now()) {
    const all = read(USE_KEY);
    const cutoff = now - 60 * 86400000;
    return Object.entries(all)
        .filter(([, v]) => (Number(v?.n) || 0) >= 2 && (Number(v?.at) || 0) >= cutoff)
        .sort((a, b) => (b[1].n - a[1].n) || (b[1].at - a[1].at))
        .slice(0, limit)
        .map(([k]) => k);
}
