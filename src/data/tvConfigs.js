// TV / kiosk display configs — per-TV settings that drive the
// MenuDisplay component when a kiosk browser hits ?tv=<tvId>.
//
// Andrew 2026-05-20 — Phase 2 of menu-TV feature. Each restaurant
// can have multiple TVs (front-of-house, drive-thru-style, bar
// area, etc.) and each TV picks its own location, layout, and
// category filter. Configs live in Firestore so admins manage
// them in the app, not by editing code.
//
// ─── Schema ───────────────────────────────────────────────────
// /tv_configs/{tvId} = {
//   tvId:         'webster-foh'         // doc id; URL-friendly slug
//   label:        'Webster Front'       // display name in admin
//   location:     'webster'|'maryland'  // which 86 list to pull
//
//   // 2026-05-20 — Andrew: "if the menu comes in as pdf or jpeg how
//   // can you make edits". Two top-level modes:
//   mode:         'menu'|'image'        // 'menu' = data-driven (default);
//                                        // 'image' = render uploaded PDF/JPEG
//
//   // For mode='menu':
//   layout:       'dense'|'rotate'|'spotlight'
//   includeCategories: string[]?        // null/empty = ALL categories
//   showPhotos:   boolean?              // show item photos when present
//   rotateSeconds:number?               // for 'rotate' layout; default 8
//   spotlightCategory: string?          // for 'spotlight' layout
//
//   // For mode='image':
//   imageUrls:        string[]?         // Firebase Storage URLs, one per page
//   imageRotateSeconds: number?         // if multiple pages, rotate every N sec
//   imageHitZones:    HitZone[]?        // SOLD OUT overlay regions; see below
//   imageBackground:  { kind: 'black'|'color'|'fall'|'snow'|'sky'|'xmas-*' (see data/tvBackgrounds.js), color?, motion?, speed? }?
//                                       // around the picture; absent = black. See tvBackgrounds.js
//
//   // 2026-05-20 — Andrew Wave 1 of "match the SaaS leaders". Auto-
//   // switch the displayed menu by time of day. Every "real" digital
//   // signage tool (Raydiant, ScreenCloud, NowSignage, Samsung VXT)
//   // has this; ours adds a kicker — each daypart can carry its own
//   // imageUrls + hitZones (so lunch and dinner can be entirely
//   // different PDFs with their own SOLD OUT mappings).
//   //
//   // dayparts: [{
//   //   label:    'Breakfast'|'Lunch'|'Dinner'|<custom>,
//   //   startHour: 0..23  // inclusive, 24h
//   //   endHour:   0..24  // exclusive (24 = until end of day)
//   //   imageUrls: string[]   // shown during this daypart
//   //   imageHitZones: HitZone[]?
//   //   imageRotateSeconds: number?
//   // }]
//   //
//   // When dayparts.length > 0, MenuDisplay picks the daypart that
//   // contains the current local hour and renders its content. If
//   // no daypart matches the current hour, falls back to the
//   // top-level imageUrls/hitZones. Backward-compatible — a TV
//   // config without `dayparts` behaves exactly as before.

// HitZone — Andrew 2026-05-20: "will i be able to keep the look of
// the menu the exact same — Image + overlay 'SOLD OUT' stickers on
// items". Admin clicks the menu image once per item to map a
// rectangle to a menu-item name. When that item appears in the
// location's 86 list, MenuDisplay overlays a red "SOLD OUT"
// sticker at the rectangle, preserving the original menu design.
//
// Same zones also carry a `priceOverride` — Andrew 2026-05-20 later:
// "i also want to be able to change pricing how can we do that".
// When the printed PDF price gets stale, admin sets a new price
// string on the zone; MenuDisplay covers the right ~30% of the
// zone with a white sticker showing the new price, preserving the
// rest of the menu design.
//
// Coordinates are fractions of the image's natural width/height
// (0..1) so the same hit zones work at any TV resolution.
// Shape:
//   {
//     page:        number   // index into imageUrls (0-based)
//     x, y:        number   // top-left in 0..1
//     width, height: number // size in 0..1
//     itemName:    string   // matches MENU_DATA item nameEn (after normalize())
//     category:    string?  // hint for the admin UI; not used by 86 matching
//     priceOverride: string?  // e.g. "$19.50" — covers the printed price when set
//     qrUrl:       string?  // 2026-05-20 — when set, MenuDisplay renders a
//                            // QR code overlay covering the zone that links
//                            // to this URL (e.g. catering page, online order,
//                            // nutrition info). The QR is generated client-
//                            // side from the qrcode npm package; no server
//                            // call needed.
//   }
//
//
//   // 2026-05-20 — Wave 3 of "match the SaaS leaders". A persistent
//   // text bar overlaid at the top or bottom of the TV. Common uses:
//   //   "🎉 Happy hour 3-5pm — half off boba teas"
//   //   "📞 Order online → ddmau.com/order"
//   //   "🎂 Closed Tuesday for staff training — reopens Wednesday"
//   //   "Welcome to DD Mau! Order at the counter."
//   // The strip auto-scrolls horizontally when the text is wider than
//   // the screen so long promos stay legible.
//   // For mode='split': two image sources side-by-side. Used to
//   // mimic the SaaS competitors' "menu + photo carousel" layout
//   // (Raydiant, Samsung VXT all push this). Left side gets the hit
//   // zones for 86/price/QR. Right side just rotates content.
//   split: {
//     leftImageUrls:        string[]       // main side (gets hit zones)
//     leftRotateSeconds:    number?
//     rightImageUrls:       string[]       // secondary side (carousel)
//     rightRotateSeconds:   number?
//     leftWidthPct:         number?         // 50..85; default 70
//     // imageHitZones live at the top level (apply to the LEFT side)
//   }?
//
//   promoStrip:   {
//     enabled:  boolean
//     position: 'top'|'bottom'
//     textEn:   string
//     textEs:   string?
//     style:    'sage'|'red'|'amber'|'sky'|'dark'   // background tint
//     speed:    number?                              // scroll px/sec; null = static
//     fontSize: 'small'|'medium'|'large'|'xl'?       // text size tier; default small
//   }?
//
//   updatedAt:    serverTimestamp
//   updatedBy:    string
// }
//
// Two TV IDs are reserved as backward-compat defaults:
//   ?tv=webster   → falls back to { location: 'webster',  layout: 'dense' }
//   ?tv=maryland  → falls back to { location: 'maryland', layout: 'dense' }
// Both still work without any config doc — useful for first-boot
// before admin sets anything up.

import { db } from '../firebase';
import {
    doc, collection, onSnapshot, serverTimestamp,
    query, orderBy, limit as fsLimit, deleteField,
    getDoc as _fsGetDoc, setDoc as _fsSetDoc, deleteDoc as _fsDeleteDoc,
    runTransaction as _fsRunTransaction,
} from 'firebase/firestore';
import { recordAudit } from './audit';
// 2026-09-01 camera-crash sweep — watchdog shadows (health.js pattern):
// TV-config saves ran raw and hung silently on a wedged transport.
import { watchdogWrite, watchdogRead, watchdogTransaction } from './firestoreRevive';
const getDoc = (...a) => watchdogRead(_fsGetDoc(...a));
const setDoc = (...a) => watchdogWrite(_fsSetDoc(...a));
const deleteDoc = (...a) => watchdogWrite(_fsDeleteDoc(...a));
// Transactions commit over unary XHR, not the write stream — they must not
// count as write-stream progress for the stuck-write watchdog (2026-09-09).
const runTransaction = (...a) => watchdogTransaction(_fsRunTransaction(...a));

const COLLECTION = 'tv_configs';
// Subcollection of immutable snapshots — every time a TV config's
// published state changes (saveTvConfig OR publishTvConfigDraft
// OR rollbackTvConfig), the prior published state gets archived
// here under a numeric version doc id so admins can roll back.
const VERSIONS_SUBCOLLECTION = 'versions';

// Top-level modes:
//   • 'menu'  — data-driven board (MENU_DATA + overrides + live 86)
//   • 'image' — uploaded PDF/JPEG/video, full-bleed
//   • 'split' — Wave 6 of "match the leaders": two image sources
//               side-by-side (e.g. 70% menu PDF + 30% photo carousel).
//               Each side has its own imageUrls + rotateSeconds; the
//               LEFT side carries the hit zones (so 86 + price + QR
//               overlays still work on the menu side).
export const MODES = Object.freeze({
    MENU:  'menu',
    IMAGE: 'image',
    SPLIT: 'split',
});
export const DEFAULT_MODE = MODES.MENU;

// Layouts within mode='menu'. Keep in sync with MenuDisplay.jsx
// where each is implemented.
export const LAYOUTS = Object.freeze({
    DENSE:     'dense',      // 3-col single-page view (initial layout)
    ROTATE:    'rotate',     // cycles through categories every N sec
    SPOTLIGHT: 'spotlight',  // one big category + others compact
});
export const DEFAULT_LAYOUT = LAYOUTS.DENSE;
export const DEFAULT_ROTATE_SECONDS = 8;
export const DEFAULT_IMAGE_ROTATE_SECONDS = 12;

// Common restaurant dayparts; used as default suggestions in the
// daypart editor. Admin can also pick custom hours.
export const PRESET_DAYPARTS = Object.freeze([
    { label: 'Breakfast', startHour:  7, endHour: 11 },
    { label: 'Lunch',     startHour: 11, endHour: 15 },
    { label: 'Happy Hour',startHour: 15, endHour: 17 },
    { label: 'Dinner',    startHour: 17, endHour: 22 },
    { label: 'Late Night',startHour: 22, endHour: 24 },
]);

// Pure function — given a list of dayparts and a Date, returns the
// matching daypart (or null if none cover the current hour). Used by
// MenuDisplay every minute via a tick effect to decide what to show.
// Wraps across midnight if endHour < startHour (e.g. 22→4).
export function resolveActiveDaypart(dayparts, now = new Date()) {
    if (!Array.isArray(dayparts) || dayparts.length === 0) return null;
    const h = now.getHours() + now.getMinutes() / 60;
    for (const dp of dayparts) {
        const s = Number(dp?.startHour);
        const e = Number(dp?.endHour);
        if (!Number.isFinite(s) || !Number.isFinite(e)) continue;
        if (s < e) {
            // Normal range.
            if (h >= s && h < e) return dp;
        } else if (s > e) {
            // Wraps midnight (e.g. 22..4).
            if (h >= s || h < e) return dp;
        }
        // s === e → zero-length daypart, skip.
    }
    return null;
}

// 2026-05-23: gap-tolerant variant of resolveActiveDaypart. Used by
// MenuDisplay so a daypart gap (e.g. Breakfast 7-11, Lunch 12-15
// — what happens between 11 and 12?) falls back to the most-recent
// daypart's content instead of blanking the screen.
//
// Resolution order:
//   1. If a daypart covers `now`, return it (normal case).
//   2. Otherwise, of all dayparts that END before `now`, return the
//      one whose end-hour is closest to `now` (the one we just left).
//   3. If none have ended yet today, pick the one that ends LAST today
//      (yesterday's last daypart — better than nothing).
//   4. Returns null only if the dayparts list is empty / invalid.
//
// The fallback's `_isFallback: true` flag lets the caller decide whether
// to apply a subtle indicator ("schedule gap — showing last hour's
// content"); MVP just renders it transparently.
export function resolveActiveOrLastDaypart(dayparts, now = new Date()) {
    const active = resolveActiveDaypart(dayparts, now);
    if (active) return active;
    if (!Array.isArray(dayparts) || dayparts.length === 0) return null;
    const h = now.getHours() + now.getMinutes() / 60;
    let best = null;
    let bestGap = Infinity;
    for (const dp of dayparts) {
        const e = Number(dp?.endHour);
        if (!Number.isFinite(e)) continue;
        // Distance backwards from `now` to this daypart's end. If the
        // daypart hasn't ended yet today (e > h), we pretend it ended
        // yesterday at the same hour (gap = 24 - e + h) so today's
        // morning shows last night's last-active daypart content.
        const gap = h >= e ? h - e : (24 - e + h);
        if (gap < bestGap) {
            bestGap = gap;
            best = dp;
        }
    }
    return best ? { ...best, _isFallback: true, _gapHours: bestGap } : null;
}

// Validation helper for the editor — returns a list of {startHour,
// endHour} gap-spans the user should be warned about. Each gap is a
// stretch of clock time NOT covered by any daypart. Wraps across
// midnight if needed. Used by TvConfigsEditor to surface
// "11:00–12:00 has no daypart" warnings inline.
export function findDaypartGaps(dayparts) {
    if (!Array.isArray(dayparts) || dayparts.length === 0) return [];
    // Build a 0-24 number-line of which hours are covered. 0.5-hour
    // resolution is fine for warning purposes (we won't surface a
    // 6-minute gap; admins set times in whole/half hours).
    const STEP = 0.5;
    const covered = new Array(Math.round(24 / STEP)).fill(false);
    const idxFor = (h) => {
        const i = Math.floor(((h % 24 + 24) % 24) / STEP);
        return Math.min(Math.max(i, 0), covered.length - 1);
    };
    for (const dp of dayparts) {
        const s = Number(dp?.startHour);
        const e = Number(dp?.endHour);
        if (!Number.isFinite(s) || !Number.isFinite(e)) continue;
        if (s === e) continue;
        if (s < e) {
            for (let h = s; h < e; h += STEP) covered[idxFor(h)] = true;
        } else {
            // Wraps midnight
            for (let h = s; h < 24; h += STEP) covered[idxFor(h)] = true;
            for (let h = 0; h < e; h += STEP) covered[idxFor(h)] = true;
        }
    }
    // Walk the line and emit gap spans. Skip the trivial all-covered
    // and all-uncovered cases.
    const gaps = [];
    let gapStart = null;
    for (let i = 0; i < covered.length; i++) {
        if (!covered[i] && gapStart === null) gapStart = i * STEP;
        else if (covered[i] && gapStart !== null) {
            gaps.push({ startHour: gapStart, endHour: i * STEP });
            gapStart = null;
        }
    }
    if (gapStart !== null) gaps.push({ startHour: gapStart, endHour: 24 });
    return gaps;
}

// URL-safe slug for a TV id. Same kebab-case convention as the
// menu item slugs.
export function makeTvId(label, location) {
    const base = String(label || location || 'tv')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 48) || 'tv';
    return base;
}

// Live subscription to the heartbeat collection that MenuDisplay
// writes to every 60s. Returns { [tvId]: { lastSeenAt, userAgent } }
// keyed by tvId so the dashboard can look up "is this screen alive
// right now?" in O(1). One doc per tvId — if multiple Pis point at
// the same id, last-writer-wins, which is fine for "anything alive?".
// The checkTvHeartbeats Cloud Function reads the same collection
// to fire offline alerts, so we're not duplicating any infra.
const HEARTBEATS_COLLECTION = 'tv_heartbeats';
export function subscribeTvHeartbeats(cb) {
    const unsub = onSnapshot(collection(db, HEARTBEATS_COLLECTION), (snap) => {
        const byTvId = {};
        snap.forEach(d => { byTvId[d.id] = { tvId: d.id, ...d.data() }; });
        cb(byTvId);
    }, (err) => {
        console.warn('tv_heartbeats subscription failed:', err);
        cb({});
    });
    return unsub;
}

// Live subscription. Returns an array of TV configs ordered by
// location → label (stable for admin display).
export function subscribeTvConfigs(cb) {
    const unsub = onSnapshot(collection(db, COLLECTION), (snap) => {
        const list = [];
        snap.forEach(d => list.push({ tvId: d.id, ...d.data() }));
        list.sort((a, b) => {
            const la = a.location || '';
            const lb = b.location || '';
            if (la !== lb) return la.localeCompare(lb);
            return (a.label || a.tvId || '').localeCompare(b.label || b.tvId || '');
        });
        cb(list);
    }, (err) => {
        console.warn('tv_configs subscription failed:', err);
        cb([]);
    });
    return unsub;
}

// One-shot read. Falls back to defaults for the two reserved
// "webster" and "maryland" tvIds so first-time-no-config still
// renders something sensible.
export async function getTvConfig(tvId) {
    if (!tvId) return null;
    const snap = await getDoc(doc(db, COLLECTION, tvId));
    if (snap.exists()) {
        return { tvId, ...snap.data() };
    }
    if (tvId === 'webster' || tvId === 'maryland') {
        return {
            tvId,
            label: tvId === 'webster' ? 'Webster' : 'MD Heights',
            location: tvId,
            layout: DEFAULT_LAYOUT,
            _isDefault: true,
        };
    }
    return null;
}

// Live subscription to ONE config — used by MenuDisplay so layout/
// category changes from admin reflect on the TV without a refresh.
// Same default-fallback rules as getTvConfig.
export function subscribeTvConfig(tvId, cb) {
    if (!tvId) { cb(null); return () => {}; }
    const unsub = onSnapshot(doc(db, COLLECTION, tvId), (snap) => {
        if (snap.exists()) {
            cb({ tvId, ...snap.data() });
        } else if (tvId === 'webster' || tvId === 'maryland') {
            cb({
                tvId,
                label: tvId === 'webster' ? 'Webster' : 'MD Heights',
                location: tvId,
                layout: DEFAULT_LAYOUT,
                _isDefault: true,
            });
        } else {
            cb(null);
        }
    }, (err) => {
        console.warn('tv_config subscription failed:', err);
        cb(null);
    });
    return unsub;
}

// ── Publish / Draft / Version internals ────────────────────────────────
// What we're protecting against, and how:
//   • "I saved while editing and the TV showed half my work to a customer."
//     → draftSnapshot field. saveTvConfigDraft writes there; root stays
//       unchanged so the TV keeps rendering the previously-published
//       state. publishTvConfigDraft promotes draft → root atomically.
//   • "I broke the menu with a bad save and don't know how to undo."
//     → /tv_config_versions/{tvId}/versions/v<N> subcollection. Every
//       transition of the published state (live save, publish-from-draft,
//       rollback) writes the PRIOR root to this subcollection first.
//       rollbackTvConfig copies a chosen version back to root.
//
// Keys we maintain on the root doc to make the above work:
//   publishedVersion: integer counter, +1 on each transition.
//   publishedAt:      serverTimestamp of the last transition.
//   publishedBy:      who triggered it.
//   draftSnapshot:    null | {full payload of pending edits}.
//   draftSavedAt:     serverTimestamp of the most recent draft save.
//   draftSavedBy:     who saved the draft.
//
// Backward compat: existing docs have no publishedVersion. The
// transaction defaults to 0 in that case, so the first save under the
// new flow becomes v1. MenuDisplay reads the root doc — same as before
// — so live TVs continue working without any client-side change.

// Fields that belong to the DRAFT layer, not the published layer.
// We strip these before archiving / restoring so draft state doesn't
// leak across version boundaries.
const DRAFT_ONLY_FIELDS = ['draftSnapshot', 'draftSavedAt', 'draftSavedBy'];
function stripDraftLayer(obj) {
    if (!obj || typeof obj !== 'object') return obj;
    const out = { ...obj };
    for (const k of DRAFT_ONLY_FIELDS) delete out[k];
    return out;
}

// ── Save merge (2026-09-28) ─────────────────────────────────────────────
// Andrew: "i resize the images to fit and change the scrolling announcements
// but it keeps reverting". webster-photos went v48→v59 in 7 min, alternating
// fit contain/cover and the ticker text: every Save wrote the WHOLE editor
// form, so a second (or stale) editor put back the field the first had just
// changed. It also silently deleted fields the editor doesn't manage
// (contrastBoost, alertsMuted, reloadRequestedAt).
//   • keys the payload doesn't carry → keep the server's value (unmanaged)
//   • keys this editor did NOT change (payload == base, the doc as the
//     editor opened it) but someone else did (server != base) → keep the
//     server's value — only the fields THIS save changed are written.
// The editor clears a field by sending null explicitly, so omission never
// means "clear".
const META_KEYS = new Set(['tvId', 'updatedAt', 'updatedBy', 'publishedVersion', 'publishedAt', 'publishedBy', ...['draftSnapshot', 'draftSavedAt', 'draftSavedBy']]);
function stableJson(v) {
    if (v === undefined) return 'undefined';
    if (v === null || typeof v !== 'object') return JSON.stringify(v);
    if (typeof v.toMillis === 'function') return `ts:${v.toMillis()}`;
    if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
    return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${stableJson(v[k])}`).join(',')}}`;
}
//
// imageUrls and imageLayers are one thing, index-aligned, so they can't merge
// field by field (2026-11-04, webster-photos v62: an editor opened on v60 saved
// over v61, re-baked its old picture 1 and silently replaced Potstickers; the
// merge kept the server's layers and took the editor's URLs). When this editor
// and someone else BOTH changed the pictures, there's no safe merge: refuse,
// inside the transaction, before anything commits. When only someone else did,
// the whole pair comes from the server.
const PICTURE_FIELDS = ['imageUrls', 'imageLayers'];
// For comparing only. Missing, null and [] all mean "no pictures", and a recipe
// list padded with trailing nulls means the same as a shorter one; the editor
// sends [] for docs that never had imageLayers, which isn't a change.
function pictureJson(doc, k) {
    const list = Array.isArray(doc?.[k]) ? [...doc[k]] : [];
    if (k === 'imageLayers') while (list.length && list[list.length - 1] == null) list.pop();
    return stableJson(list);
}
const picturesDiffer = (a, b, keys = PICTURE_FIELDS) => keys.some(k => pictureJson(a, k) !== pictureJson(b, k));

export function mergeTvLiveSave(payload, base, prev) {
    const next = { ...(payload || {}) };
    const kept = [];
    const hasBoth = !!base && typeof base === 'object' && !!prev && typeof prev === 'object';
    const carried = PICTURE_FIELDS.filter(k => k in next);
    const editorChanged = hasBoth && picturesDiffer(next, base, carried);
    const serverChanged = hasBoth && picturesDiffer(prev, base);
    // next == prev is the same save arriving twice, not a conflict.
    if (editorChanged && serverChanged && picturesDiffer(next, prev, carried)) {
        const e = new Error('This screen changed since you opened it. Close and reopen it, then redo your change.');
        e.code = 'tv/stale-editor';
        throw e;
    }
    if (prev && typeof prev === 'object') {
        for (const k of Object.keys(prev)) {
            if (META_KEYS.has(k)) continue;
            if (!(k in next)) { next[k] = prev[k]; continue; }
            if (base && typeof base === 'object'
                && stableJson(next[k]) === stableJson(base[k])
                && stableJson(prev[k]) !== stableJson(base[k])) {
                next[k] = prev[k];
                kept.push(k);
            }
        }
    }
    if (serverChanged && !editorChanged) {
        for (const k of PICTURE_FIELDS) {
            if (k in prev) {
                if (stableJson(next[k]) !== stableJson(prev[k]) && !kept.includes(k)) kept.push(k);
                next[k] = prev[k];
            } else {
                delete next[k];     // never hand Firestore an undefined
            }
        }
    }
    return { next, kept };
}

// Sanitize the tvId the way the rest of this file expects (matches
// saveTvConfig's previous behavior).
function normalizeTvId(tvId) {
    return String(tvId || '')
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-')
        .slice(0, 48) || 'tv';
}

// ── Remote reload ─────────────────────────────────────────────
// Andrew 2026-06-10: "how can i reset the pi without unpluging it".
// Stamps reloadRequestedAt on the config doc; every TV watches the
// field (MenuDisplay) and calls location.reload() when it CHANGES
// from the value it booted with. Change-detection, not a clock
// comparison, so a Pi with a skewed clock can never reload-loop.
// Note: saveTvConfig wholesale-replaces the doc, so the stamp doesn't
// survive an editor save — fine, the next press writes a fresh one.
export async function requestTvReload(tvId, byName) {
    const id = normalizeTvId(tvId);
    // Merge-writing onto a MISSING doc would create a config with no
    // location/layout and break the reserved-default fallback — only
    // allow reload for screens that have a real saved config.
    const snap = await getDoc(doc(db, COLLECTION, id));
    if (!snap.exists()) {
        throw new Error('This TV has no saved settings yet — open Edit and Save once first.');
    }
    await setDoc(doc(db, COLLECTION, id), {
        reloadRequestedAt: serverTimestamp(),
        reloadRequestedBy: byName || null,
    }, { merge: true });
}

export async function saveTvConfig({ tvId, payload, byName, base = null }) {
    if (!tvId) throw new Error('tvId required');
    const cleanId = normalizeTvId(tvId);
    const rootRef = doc(db, COLLECTION, cleanId);

    // Atomic save + archive. Done in a single transaction so we
    // can't end up with a partially-archived state (e.g. version
    // doc written but root not updated, or vice versa). If the
    // doc didn't exist before, there's nothing to archive — the
    // version counter starts at 1 with no v0 row, which is the
    // correct "this is the first publish" representation.
    let nextVersion = 1;
    let keptFromServer = [];
    await runTransaction(db, async (tx) => {
        const snap = await tx.get(rootRef);
        const prev = snap.exists() ? snap.data() : null;
        const prevVersion = Number(prev?.publishedVersion || 0);
        nextVersion = prevVersion + 1;

        // Archive the prior published state before we overwrite it.
        // Strip the draft layer + the published markers (those are
        // ABOUT the version, not part of it).
        if (prev) {
            const versionRef = doc(db, COLLECTION, cleanId, VERSIONS_SUBCOLLECTION, `v${prevVersion || 0}`);
            const archive = stripDraftLayer(prev);
            delete archive.publishedAt;
            delete archive.publishedBy;
            delete archive.publishedVersion;
            tx.set(versionRef, {
                ...archive,
                version: prevVersion,
                supersededAt: serverTimestamp(),
                supersededBy: byName || null,
                reason: 'live_save',
            });
        }

        // Write the new root. We DON'T merge here on purpose —
        // a live save replaces the published layer wholesale, so
        // removing a field (e.g. clearing an imageUrls array via
        // omission) actually clears. Draft fields are preserved
        // by reading them off prev and re-attaching, otherwise
        // saving a live edit while there's an unrelated pending
        // draft would silently wipe the draft.
        const draftFields = {};
        if (prev?.draftSnapshot)  draftFields.draftSnapshot  = prev.draftSnapshot;
        if (prev?.draftSavedAt)   draftFields.draftSavedAt   = prev.draftSavedAt;
        if (prev?.draftSavedBy)   draftFields.draftSavedBy   = prev.draftSavedBy;
        const merged = mergeTvLiveSave(
            stripDraftLayer(payload || {}),
            base ? stripDraftLayer(base) : null,
            prev ? stripDraftLayer(prev) : null,
        );
        keptFromServer = merged.kept;
        tx.set(rootRef, {
            ...merged.next,
            tvId: cleanId,
            updatedAt: serverTimestamp(),
            updatedBy: byName || null,
            publishedVersion: nextVersion,
            publishedAt: serverTimestamp(),
            publishedBy: byName || null,
            ...draftFields,
        });
    });

    recordAudit({
        action: 'tv_config.save',
        actorName: byName || 'admin',
        targetType: 'tv_config',
        targetId: cleanId,
        details: {
            label: payload?.label,
            location: payload?.location,
            layout: payload?.layout,
            version: nextVersion,
            ...(keptFromServer.length ? { keptFromServer } : {}),
        },
    });
    return { version: nextVersion, keptFromServer };
}

// Copy an existing TV screen to the OTHER location as a brand-new, INDEPENDENT
// screen (Andrew 2026-07-14: "if i want this used at both locations make it a
// copy — sharing might make things complicated"). Clones ALL the content
// (mode, layout, imageUrls / imageLayers / split, dayparts, promoStrip,
// showPhotos, spotlight, etc. — images are URLs so nothing is re-uploaded),
// assigns the target location, a fresh unique tvId, and a label that names the
// location so the two are easy to tell apart. Because it's a real copy, editing
// one location's screen later never affects the other.
//
// @param source        the full config object (from subscribeTvConfigs)
// @param targetLocation 'webster' | 'maryland'
// @param existingIds    array of tvIds already in use (to guarantee uniqueness)
// @returns { tvId, location, label } of the new copy
export async function copyTvConfigToLocation({ source, targetLocation, existingIds = [], byName }) {
    if (!source) throw new Error('source config required');
    if (targetLocation !== 'webster' && targetLocation !== 'maryland') {
        throw new Error('targetLocation must be webster or maryland');
    }
    // Deep-clone the content, then strip the doc id + all server-managed /
    // versioning / draft / heartbeat fields (those describe THIS doc, not the
    // content we're copying).
    const payload = JSON.parse(JSON.stringify(source));
    for (const k of [
        'tvId', 'updatedAt', 'updatedBy', 'publishedVersion', 'publishedAt', 'publishedBy',
        'createdAt', 'draftSnapshot', 'draftSavedAt', 'draftSavedBy', 'lastSeenAt', 'userAgent', 'version',
    ]) { delete payload[k]; }

    payload.location = targetLocation;
    // Label: strip any existing "— Webster/MD Heights" suffix, then append the
    // target location's label so both copies read clearly.
    const targetLabel = targetLocation === 'maryland' ? 'MD Heights' : 'Webster';
    const baseLabel = String(source.label || source.tvId || 'TV')
        .replace(/\s*[—-]\s*(Webster|MD Heights|Maryland Heights|Maryland)\s*$/i, '')
        .trim() || 'TV';
    payload.label = `${baseLabel} — ${targetLabel}`;

    // Unique, URL-friendly id that can't collide with an existing screen.
    const taken = new Set(existingIds);
    let id = makeTvId(payload.label, targetLocation);
    if (taken.has(id)) {
        let n = 2;
        while (taken.has(`${id}-${n}`)) n += 1;
        id = `${id}-${n}`;
    }
    await saveTvConfig({ tvId: id, payload, byName });
    return { tvId: id, location: targetLocation, label: payload.label };
}

// ── Draft layer ─────────────────────────────────────────────────────────
// Writes go to the `draftSnapshot` field on the root doc. The published
// layer stays untouched, so live TVs continue showing the previously-
// published state. publishTvConfigDraft promotes the draft to live; the
// existing saveTvConfig flow above continues to "publish immediately"
// for users who don't opt into the draft workflow.

export async function saveTvConfigDraft({ tvId, payload, byName }) {
    if (!tvId) throw new Error('tvId required');
    const cleanId = normalizeTvId(tvId);
    const rootRef = doc(db, COLLECTION, cleanId);
    // Use merge=true so the draftSnapshot doesn't accidentally clear
    // published fields. The snapshot ITSELF is wholesale-replaced
    // (the payload that came in is the complete next-state).
    await setDoc(rootRef, {
        draftSnapshot: stripDraftLayer(payload || {}),
        draftSavedAt: serverTimestamp(),
        draftSavedBy: byName || null,
    }, { merge: true });
    recordAudit({
        action: 'tv_config.draft.save',
        actorName: byName || 'admin',
        targetType: 'tv_config',
        targetId: cleanId,
        details: { label: payload?.label, layout: payload?.layout },
    });
}

export async function publishTvConfigDraft({ tvId, byName }) {
    if (!tvId) throw new Error('tvId required');
    const cleanId = normalizeTvId(tvId);
    const rootRef = doc(db, COLLECTION, cleanId);
    let nextVersion = 1;
    let snapshotPublished = null;
    await runTransaction(db, async (tx) => {
        const snap = await tx.get(rootRef);
        if (!snap.exists()) throw new Error('TV config not found');
        const prev = snap.data();
        const draft = prev.draftSnapshot;
        if (!draft || typeof draft !== 'object') throw new Error('No draft to publish');
        const prevVersion = Number(prev.publishedVersion || 0);
        nextVersion = prevVersion + 1;
        // Archive the OLD published state to versions, then promote
        // the draft to live + clear the draft fields. Same atomic
        // pattern as saveTvConfig.
        if (prev) {
            const versionRef = doc(db, COLLECTION, cleanId, VERSIONS_SUBCOLLECTION, `v${prevVersion}`);
            const archive = stripDraftLayer(prev);
            delete archive.publishedAt;
            delete archive.publishedBy;
            delete archive.publishedVersion;
            tx.set(versionRef, {
                ...archive,
                version: prevVersion,
                supersededAt: serverTimestamp(),
                supersededBy: byName || null,
                reason: 'publish_draft',
            });
        }
        snapshotPublished = draft;
        // 2026-09-28: a full (non-merge) set already drops the draft fields —
        // the old deleteField() sentinels are REJECTED by Firestore outside
        // merge writes. Unmanaged fields (contrastBoost, alertsMuted…) are
        // carried over from the live doc via mergeTvLiveSave.
        const merged = mergeTvLiveSave(stripDraftLayer(draft), null, stripDraftLayer(prev));
        tx.set(rootRef, {
            ...merged.next,
            tvId: cleanId,
            updatedAt: serverTimestamp(),
            updatedBy: byName || null,
            publishedVersion: nextVersion,
            publishedAt: serverTimestamp(),
            publishedBy: byName || null,
        });
    });
    recordAudit({
        action: 'tv_config.publish_draft',
        actorName: byName || 'admin',
        targetType: 'tv_config',
        targetId: cleanId,
        details: { version: nextVersion, label: snapshotPublished?.label },
    });
}

export async function discardTvConfigDraft({ tvId, byName }) {
    if (!tvId) throw new Error('tvId required');
    const cleanId = normalizeTvId(tvId);
    await setDoc(doc(db, COLLECTION, cleanId), {
        draftSnapshot: deleteField(),
        draftSavedAt:  deleteField(),
        draftSavedBy:  deleteField(),
    }, { merge: true });
    recordAudit({
        action: 'tv_config.discard_draft',
        actorName: byName || 'admin',
        targetType: 'tv_config',
        targetId: cleanId,
    });
}

// ── Rollback ───────────────────────────────────────────────────────────
// Restore a previous version doc to root. Same archive-then-overwrite
// pattern as saveTvConfig — the CURRENT live state gets archived as a
// new version row before being replaced, so rollback itself is
// reversible.

export async function rollbackTvConfig({ tvId, versionId, byName }) {
    if (!tvId || !versionId) throw new Error('tvId + versionId required');
    const cleanId = normalizeTvId(tvId);
    const rootRef = doc(db, COLLECTION, cleanId);
    const versionRef = doc(db, COLLECTION, cleanId, VERSIONS_SUBCOLLECTION, versionId);
    let nextVersion = 1;
    let restoredFrom = null;
    await runTransaction(db, async (tx) => {
        const [rootSnap, verSnap] = await Promise.all([tx.get(rootRef), tx.get(versionRef)]);
        if (!verSnap.exists()) throw new Error('Version not found');
        const verData = verSnap.data();
        restoredFrom = verData;
        if (rootSnap.exists()) {
            const prev = rootSnap.data();
            const prevVersion = Number(prev.publishedVersion || 0);
            nextVersion = prevVersion + 1;
            const archiveRef = doc(db, COLLECTION, cleanId, VERSIONS_SUBCOLLECTION, `v${prevVersion}`);
            const archive = stripDraftLayer(prev);
            delete archive.publishedAt;
            delete archive.publishedBy;
            delete archive.publishedVersion;
            tx.set(archiveRef, {
                ...archive,
                version: prevVersion,
                supersededAt: serverTimestamp(),
                supersededBy: byName || null,
                reason: 'rollback',
                rolledBackTo: versionId,
            });
        }
        // Restore — strip the version's metadata + draft fields.
        const restore = stripDraftLayer({ ...verData });
        delete restore.version;
        delete restore.supersededAt;
        delete restore.supersededBy;
        delete restore.reason;
        delete restore.rolledBackTo;
        // Rollback only: the merge below keeps any key the version lacks, and a
        // version saved while the TV was on black has no imageBackground. Without
        // this the pictures would revert and the background wouldn't. Live saves
        // still rely on omission meaning "keep".
        if (!('imageBackground' in restore)) restore.imageBackground = null;
        // 2026-09-28: no deleteField() in a non-merge set (Firestore rejects
        // it — rollback always failed); the full set drops the draft fields.
        const live = rootSnap.exists() ? stripDraftLayer(rootSnap.data()) : null;
        const merged = mergeTvLiveSave(restore, null, live);
        tx.set(rootRef, {
            ...merged.next,
            tvId: cleanId,
            updatedAt: serverTimestamp(),
            updatedBy: byName || null,
            publishedVersion: nextVersion,
            publishedAt: serverTimestamp(),
            publishedBy: byName || null,
        });
    });
    recordAudit({
        action: 'tv_config.rollback',
        actorName: byName || 'admin',
        targetType: 'tv_config',
        targetId: cleanId,
        details: { from: versionId, asVersion: nextVersion, label: restoredFrom?.label },
    });
}

// ── Version history subscription ──────────────────────────────────────
// Powers the dashboard's "History" modal. Returns the N most recent
// version docs, newest-first. We don't paginate — restaurants change
// menus on the order of weeks, not seconds, so 30 entries is a deep
// rollback window. Adjust if a restaurant proves us wrong.
export function subscribeTvConfigVersions(tvId, cb, max = 30) {
    if (!tvId) { cb([]); return () => {}; }
    const cleanId = normalizeTvId(tvId);
    const q = query(
        collection(db, COLLECTION, cleanId, VERSIONS_SUBCOLLECTION),
        orderBy('version', 'desc'),
        fsLimit(max),
    );
    const unsub = onSnapshot(q, (snap) => {
        const out = [];
        snap.forEach(d => out.push({ id: d.id, ...d.data() }));
        cb(out);
    }, (err) => {
        console.warn('tv_config versions subscription failed:', err);
        cb([]);
    });
    return unsub;
}

export async function deleteTvConfig({ tvId, byName }) {
    if (!tvId) throw new Error('tvId required');
    await deleteDoc(doc(db, COLLECTION, tvId));
    recordAudit({
        action: 'tv_config.delete',
        actorName: byName || 'admin',
        targetType: 'tv_config',
        targetId: tvId,
        details: {},
    });
}
