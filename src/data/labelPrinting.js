// Date-code / prep label printing — Epson TM-L100 (linerless 80mm).
//
// Andrew 2026-05-20 — Vietnamese Jolt-equivalent feature. Tap "Print
// prep label" on a recipe / inventory item / catering line → an 80mm
// linerless sticker spits out at the kitchen pass with the item
// name, prep date, use-by date, prepped-by employee, allergens, and
// the top ingredients. Sticks to any food container, doesn't peel
// off in the walk-in, no liner to throw away.
//
// ─── Architecture ─────────────────────────────────────────────
// The browser talks DIRECTLY to the printer's built-in HTTP server
// (no Cloud Function, no print server PC, no driver install). This
// is the entire point of Epson's ePOS-Print API:
//
//    Browser  ─POST XML over LAN─►  TM-L100 HTTP server  ─prints─►  label
//
// Endpoint: http://<printer-ip>/cgi-bin/epos/service.cgi?devid=<id>&timeout=<ms>
// Body:     SOAP envelope wrapping an <epos-print> document
// CORS:     CORRECTED 2026-06-10 — the TM-L100 has NO CORS allow-list
//           setting (verified against the Technical Reference Guide
//           Rev.B + ePOS-Print XML manual Rev.AF; the ePOS service is
//           designed to be called cross-origin and answers any
//           origin). What actually blocks BROWSER printing is mixed
//           content: an HTTPS page may not fetch http://<printer-ip>.
//           The native apps bypass that via CapacitorHttp (below);
//           web/PWA cannot print directly — use the phone/iPad app.
//
// Connectivity: the browser must be on the same LAN as the printer.
// Staff devices use the restaurant Wi-Fi → the printer's static IP
// is reachable. Off-shift staff trying to print from home → they
// can't reach the printer; we'll detect + degrade gracefully later.
//
// ─── Config model ─────────────────────────────────────────────
// /config/printers/{location} = {
//   name:        "Webster Kitchen Pass"
//   ip:          "192.168.1.42"
//   port:        80              // TM-L100 default
//   deviceId:    "local_printer" // Epson default device id
//   model:       "TM-L100"
//   enabled:     true
//   lastTestedAt: Timestamp
//   lastTestOk:  bool
//   updatedAt:   Timestamp
//   updatedBy:   string
// }
//
// Per-location so a multi-location operator can add stores without
// touching the existing config. Mirrors how ops/inventory_{loc} works.

import { db } from '../firebase';
import { TEST_MODE, testModePrintSkipped } from './testMode';
// 2026-06-06 — Native HTTP for direct printer access. On iOS/Android we POST
// to the Epson ePOS endpoint via CapacitorHttp (OS network stack) instead of
// the WebView's fetch. That sidesteps the HTTPS→HTTP mixed-content block AND
// the printer's CORS allow-list — which is what lets the phone/tablet apps
// print straight to the TM-L100 over Wi-Fi with no Pi. Used ONLY for the
// printer call (see sendToPrinter); we never enable the global fetch patch,
// which would route Firestore through native and break its live listeners.
import { Capacitor, CapacitorHttp } from '@capacitor/core';
import {
    doc, collection, getDoc, setDoc, addDoc, onSnapshot, serverTimestamp,
    query, orderBy, limit as fsLimit, deleteField,
} from 'firebase/firestore';
import { recordAudit } from './audit';
import { allergenLabel, sortAllergens } from './allergens';
import { getLabelFormat, getLabelFormatFast } from './labelFormat';
// Pi 5 print bridge — Andrew 2026-05-22. When configured, all Brother
// QL-820NWB prints try the bridge FIRST (HTTPS POST to a Tailscale
// Funnel URL → Flask on the Pi → brother_ql raster → printer). If the
// bridge is disabled, unreachable, or the Brother is offline, we fall
// through to the existing PDF + Web Share Sheet path so date stickers
// still work. See src/data/printBridge.js + /pi5-print-bridge/.
import { tryPrintViaBridge, payloadToBridgeFormat } from './printBridge';
import { printBrotherDirect, warmBrotherDirect } from './brotherIpp';
import { riceStickerBrotherLines } from './riceSticker';

// ── Public types ──────────────────────────────────────────────
// PrinterConfig shape — see header. Defaults applied at print time
// so even a partial config doc renders sane requests.
export const DEFAULT_PRINTER_PORT = 80;
export const DEFAULT_DEVICE_ID = 'local_printer';
export const DEFAULT_TIMEOUT_MS = 10_000;

// Shelf life defaults by recipe category. Tunable — admin can
// override per-recipe (future). Kept conservative so default prints
// always pass an inspector's "looks reasonable" sniff test.
export const DEFAULT_SHELF_LIFE_DAYS = 5;
export const SHELF_LIFE_BY_CATEGORY = Object.freeze({
    'Sauces & Dressings':  7,
    'Stocks & Broths':     5,
    'Marinades & Brines':  4,
    'Proteins':            3,   // raw/marinated proteins
    'Cooked Proteins':     5,
    'Vegetables':          4,
    'Prep':                4,
    'Other':               5,
});

// Resolve the shelf life days for a recipe object. Recipe-level
// override wins; falls back to category-derived; finally to the
// global default. Returns an integer day count.
//
// 2026-09-23 review (M5): `fallbackDays` = the Label Format's "Default
// shelf life (days)". It used to be unreachable (this always returned ≥5,
// so the `|| format.defaultShelfLifeDays` after it never ran). Now it is
// the LAST-resort fallback only: an item's own shelf life and a SPECIFIC
// category default (Proteins 3d, Sauces 7d…) still win. 'Other' is the
// catch-all bucket (sides/drinks/chemicals/status all map to it) whose
// value IS the global default, so it defers to the admin's setting too.
// Omitting fallbackDays keeps the exact old results.
export function resolveShelfLifeDays(recipe, fallbackDays = null) {
    const fb = Math.floor(Number(fallbackDays));
    const fallback = Number.isFinite(fb) && fb > 0 ? Math.min(60, fb) : DEFAULT_SHELF_LIFE_DAYS;
    if (!recipe) return fallback;
    if (Number.isFinite(recipe.shelfLifeDays) && recipe.shelfLifeDays > 0) {
        return Math.floor(recipe.shelfLifeDays);
    }
    const cat = recipe.category || '';
    if (cat !== 'Other' && SHELF_LIFE_BY_CATEGORY[cat]) return SHELF_LIFE_BY_CATEGORY[cat];
    return fallback;
}

// ── Config CRUD ───────────────────────────────────────────────
//
// 2026-05-20 — Andrew: "add the option to print off the office
// printer or off the kitchen printer". Each location now supports
// multiple "slots": 'kitchen' (default) and 'office'. Per-slot
// docs live at /config/printers_{location}_{slot}. The legacy
// /config/printers_{location} doc is still read as a fallback
// when slot='kitchen' so existing setups keep working without a
// migration step.
export const PRINTER_SLOTS = Object.freeze(['kitchen', 'office']);
export const DEFAULT_PRINTER_SLOT = 'kitchen';

// 2026-05-20 (later same day) — Andrew also asked about non-
// linerless alternatives because linerless thermal might not stick
// to freezer surfaces. So each slot can now be one of two TYPES:
//
//   • epson_linerless — Epson TM-L100 (existing path). Browser
//     POSTs ePOS-Print XML straight to the printer's HTTP server
//     over the LAN. Fully unattended — no dialog, no human in the
//     loop. Best for high-volume kitchen prep where every second
//     matters.
//
//   • brother_ql      — Brother QL-820NWB or similar AirPrint
//     printer using DK adhesive labels (with liner). The browser
//     renders the label as HTML, then calls window.print() in a
//     hidden iframe. The OS print dialog opens and the user picks
//     the Brother via AirPrint discovery. One extra tap vs Epson
//     but supports freezer-safe DK rolls, no bridge or driver
//     install, and zero CORS configuration because the print
//     dialog is the OS, not the printer's HTTP server.
//
// Why expose both: linerless thermal doesn't always grab on cold/
// wet surfaces (deli containers in the walk-in / freezer). DK
// rolls with permanent acrylic adhesive do. Andrew runs both so we
// can pick the right tool per use case (kitchen pass = Epson fast,
// office/walk-in tagging = Brother sticks-to-anything).
export const PRINTER_TYPES = Object.freeze({
    EPSON_LINERLESS: 'epson_linerless',
    BROTHER_QL:      'brother_ql',
});
export const DEFAULT_PRINTER_TYPE = PRINTER_TYPES.EPSON_LINERLESS;

// Brother DK roll defaults — DK-2205 (62mm continuous tape) with a
// 90mm cut length. Admin can change in AdminPanel to match whatever
// roll is loaded (DK-1201 29×90, DK-1247 103×164, etc.).
export const DEFAULT_BROTHER_LABEL_WIDTH_MM  = 62;
export const DEFAULT_BROTHER_LABEL_HEIGHT_MM = 90;

// Label size presets — Andrew 2026-05-20: "lets make 3 tabs in the
// print screen for the labels. 3x3 3x2 3x1.5 or something like that
// depending on the printer and paper size".
//
// 2026-05-20 update: per-printer preset lists, because Andrew is
// running two label printers with different paper widths:
//   • Epson TM-L100 thermal: 80mm-wide continuous (sold as "3-inch
//     thermal paper" — the colloquial restaurant name).
//   • Brother QL-820NWB: 62mm-wide DK-4205-compatible continuous
//     removable roll (2.4" wide × 100ft, black on white).
//
// Both rolls are continuous so we can cut to any length. The
// heights below are the cut lengths each preset asks for.
//
// Architecture:
//   • EPSON_LABEL_PRESETS and BROTHER_LABEL_PRESETS each list 3
//     presets with the same conceptual IDs ('full', 'medium',
//     'small') and the same section-toggle behavior. Only physical
//     dimensions + display names differ.
//   • getLabelSizePresets(printerType) returns the right list at
//     call time. The modal + free-text printer both look up the
//     configured printer's type and feed it through.
//   • LABEL_SIZE_PRESETS stays exported as an alias to the Epson
//     list (matches DEFAULT_PRINTER_TYPE) so any leftover caller
//     that doesn't yet pass printerType still gets sensible dims.
//
// Each preset:
//   • Has physical dimensions (inch + mm) so the Brother HTML
//     @page can size correctly and the Epson knows roughly how
//     much content to fit before cutting.
//   • Carries layout overrides — smaller labels auto-drop non-
//     essential sections so the date + title still dominate.
//
// Admin's saved /config/label_format remains the base; the preset
// applies on top of it at print time. Staff's choice persists in
// localStorage so the same size sticks across prints.
//
// Note on widthIn vs widthMm for Epson: 80mm = 3.15" but staff
// universally call this "3 inch thermal paper", so widthIn shows
// the colloquial 3 while widthMm carries the precise 80 the
// Brother @page CSS would need. Epson prints at its native paper
// width regardless of these values; the dims are mainly for
// display and for the Brother @page rule.
// Andrew 2026-05-20 (later same day): "make the whole tab say small
// medium and large" — staff already know which roll is loaded; the
// tab is just a content-density choice. So the display names drop
// the dimensions; widthIn/heightIn/widthMm/heightMm are kept (still
// used for Brother @page sizing) but no longer shown in the UI.
// ID 'full' is kept (not renamed to 'large') to preserve any value
// staff have already cached in localStorage.
// Tabs render in array order — Andrew wants "small medium and
// large" so the array is in ascending size.
export const EPSON_LABEL_PRESETS = Object.freeze([
    {
        id: 'small',
        nameEn: 'Small',
        nameEs: 'Pequeña',
        widthIn: 3, heightIn: 1.5,
        widthMm: 80, heightMm: 38,
        // Keep only the essentials. Andrew (5/20) "add [the title]
        // next to the date" + (5/21) "small still doesnt have the
        // staff name on it fix it". Show: date, title, use-by, by-
        // name. Hide: ingredients, notes, allergens, location, time,
        // and the "PREPPED" header line (the date number speaks
        // for itself at scale 3).
        showIngredients: false,
        showNotes: false,
        showAllergens: false,
        showLocation: false,
        showTime: false,
        showPreppedLabel: false,
        // showByName left at default (true) so prep cook's initials
        // print on every small sticker.
        // Both date and title at scale 3 — readable + same prominence.
        titleScale: 3,
        dateNumberScale: 3,
    },
    {
        id: 'medium',
        nameEn: 'Medium',
        nameEs: 'Media',
        widthIn: 3, heightIn: 2,
        widthMm: 80, heightMm: 51,
        // Drop the two biggest section blocks so date+title still pop.
        showIngredients: false,
        showNotes: false,
        // Date is still the focal point at scale 5.
    },
    {
        id: 'full',
        nameEn: 'Large',
        nameEs: 'Grande',
        widthIn: 3, heightIn: 3,
        widthMm: 80, heightMm: 80,
        // No section overrides — uses admin's saved format as-is.
        // Default scales unchanged.
    },
]);

export const BROTHER_LABEL_PRESETS = Object.freeze([
    {
        id: 'small',
        nameEn: 'Small',
        nameEs: 'Pequeña',
        widthIn: 2.4, heightIn: 1,
        widthMm: 62, heightMm: 25,
        // Andrew (5/20) "no name. add it next to the date" + (5/21)
        // "small still doesnt have the staff name on it fix it".
        // Brother's CSS sizes the date by % of width (~17mm tall on
        // 62mm wide) which would overflow a 25mm label once we add
        // by-name + use-by. buildBrotherPrintDoc detects short
        // labels (h < 35mm) and switches to a `.compact` rule that
        // scales the date down to fit. titleScale here is honored
        // only by Epson; Brother's title font is in CSS too.
        showIngredients: false,
        showNotes: false,
        showAllergens: false,
        showLocation: false,
        showTime: false,
        showPreppedLabel: false,
        // showByName left at default (true) so prep cook's initials
        // print on every small sticker.
        titleScale: 3,
        dateNumberScale: 2,
    },
    {
        id: 'medium',
        nameEn: 'Medium',
        nameEs: 'Media',
        widthIn: 2.4, heightIn: 1.5,
        widthMm: 62, heightMm: 38,
        showIngredients: false,
        showNotes: false,
    },
    {
        id: 'full',
        nameEn: 'Large',
        nameEs: 'Grande',
        widthIn: 2.4, heightIn: 2.4,
        widthMm: 62, heightMm: 62,
    },
]);

// Backward-compat alias — matches DEFAULT_PRINTER_TYPE so any
// caller that hasn't been updated to pass printerType still gets
// the right defaults.
export const LABEL_SIZE_PRESETS = EPSON_LABEL_PRESETS;

// Return the preset list for a given printer type. Defaults to
// the Epson list when the type is missing/unknown (matches
// DEFAULT_PRINTER_TYPE).
export function getLabelSizePresets(printerType) {
    return printerType === PRINTER_TYPES.BROTHER_QL
        ? BROTHER_LABEL_PRESETS
        : EPSON_LABEL_PRESETS;
}

export const DEFAULT_LABEL_SIZE_PRESET = 'full';

// Apply a preset's overrides on top of a format. Returns a new
// format object — the preset wins for any field it specifies.
// Also stamps the preset's physical dimensions so Brother HTML
// can size the @page correctly. printerType picks which list of
// presets to resolve from (Epson 80mm vs Brother 62mm); defaults
// to Epson to match DEFAULT_PRINTER_TYPE.
export function applyLabelSizePreset(format, presetId, printerType) {
    const list = getLabelSizePresets(printerType);
    const preset = list.find(p => p.id === presetId);
    if (!preset) return format || {};
    const out = { ...(format || {}) };
    // Override section toggles + scales when the preset specifies.
    // showPreppedLabel added 2026-05-20 — Small preset uses it to
    // drop the "PREPPED" line on tight 1"-tall labels so the item
    // name has room to print next to the date.
    for (const k of ['showIngredients', 'showNotes', 'showAllergens',
        'showLocation', 'showByName', 'showTime', 'showTitle',
        'showPreppedLabel',
        'titleScale', 'dateNumberScale']) {
        if (k in preset) out[k] = preset[k];
    }
    // Stamp physical dims for the printer page size.
    out._presetWidthMm = preset.widthMm;
    out._presetHeightMm = preset.heightMm;
    out._presetId = preset.id;
    return out;
}

// Per-kind format overrides (Andrew 2026-07-26: "change certain stickers
// to be formatted differently — sanitizers with the item name larger").
// /config/label_format carries kindFormats: { [kind]: {...} }; a sticker's
// kind ('chemical', 'status', …) rides on the recipe object into every
// print path, so matching overrides shallow-merge over the base format.
export function resolveLabelFormatForKind(format, kind, recipe = null) {
    const ov = kind && format?.kindFormats?.[kind];
    const merged = (!ov || typeof ov !== 'object') ? format : { ...format, ...ov };
    // 2026-12-22: a rotation flag with no clock of its own (USE FIRST, DO
    // NOT USE…) goes on a container that already carries its real date — a
    // made-up "Use by" (today + 5) could contradict it. Drop the line.
    if (recipe?.noUseBy) return { ...merged, showUseBy: false };
    return merged;
}

function printerDocPath(location, slot) {
    const safeSlot = PRINTER_SLOTS.includes(slot) ? slot : DEFAULT_PRINTER_SLOT;
    return `printers_${location}_${safeSlot}`;
}

export async function getPrinterConfig(location, slot = DEFAULT_PRINTER_SLOT) {
    if (!location) throw new Error('location required');
    const safeSlot = PRINTER_SLOTS.includes(slot) ? slot : DEFAULT_PRINTER_SLOT;
    const primary = await getDoc(doc(db, 'config', printerDocPath(location, safeSlot)));
    if (primary.exists()) {
        return { id: location, slot: safeSlot, ...primary.data() };
    }
    // Backward-compat: the legacy single-printer-per-location doc
    // counts as the kitchen printer.
    if (safeSlot === 'kitchen') {
        const legacy = await getDoc(doc(db, 'config', `printers_${location}`));
        if (legacy.exists()) {
            return { id: location, slot: 'kitchen', legacy: true, ...legacy.data() };
        }
    }
    return null;
}

// Live subscription per (location, slot). Feeds the print modals.
export function subscribePrinterConfig(location, cb, slot = DEFAULT_PRINTER_SLOT) {
    if (!location) { cb(null); return () => {}; }
    const safeSlot = PRINTER_SLOTS.includes(slot) ? slot : DEFAULT_PRINTER_SLOT;
    let primaryHit = false;
    // Track the legacy doc's latest value so a LATER deletion of the
    // kitchen slot doc can fall back to it (or to null) instead of
    // silently keeping the deleted config forever (2026-07-22 audit M8).
    let legacyValue = null;
    const unsubPrimary = onSnapshot(doc(db, 'config', printerDocPath(location, safeSlot)), (snap) => {
        if (snap.exists()) {
            primaryHit = true;
            cb({ id: location, slot: safeSlot, ...snap.data() });
        } else if (safeSlot !== 'kitchen') {
            // Office slot with no doc → no legacy fallback exists.
            primaryHit = false;
            cb(null);
        } else if (primaryHit) {
            // Kitchen slot doc was DELETED after we'd seen it — fall back
            // to the legacy doc (or null) so consumers drop the dead config.
            primaryHit = false;
            cb(legacyValue);
        }
        // else: initial miss on kitchen — wait for the legacy listener.
    }, (err) => {
        // 2026-07-22 (audit H3): a Firestore listener error is TERMINAL —
        // the listener stops for good. Signal "error" distinctly from
        // "no printer configured" so the hot-path cache doesn't poison
        // itself with a permanent null (which read as no_printer_configured
        // on every print until app relaunch).
        console.warn('subscribePrinterConfig (primary) failed:', err);
        cb(null, { error: true });
    });
    let unsubLegacy = () => {};
    if (safeSlot === 'kitchen') {
        unsubLegacy = onSnapshot(doc(db, 'config', `printers_${location}`), (snap) => {
            legacyValue = snap.exists()
                ? { id: location, slot: 'kitchen', legacy: true, ...snap.data() }
                : null;
            // Legacy fallback only if the primary slot doc isn't there.
            if (primaryHit) return;
            cb(legacyValue);
        }, (err) => {
            console.warn('subscribePrinterConfig (legacy) failed:', err);
        });
    }
    return () => { unsubPrimary(); unsubLegacy(); };
}

// ── Hot-path config cache ─────────────────────────────────────
// Andrew 2026-06-11: "the print for the stickers is kinda sticky.
// might take a bit to print". printPrepLabel/printFreeText/testPrint
// awaited 1-2 sequential Firestore round-trips (printer config, then
// label format) BEFORE the first byte reached the printer — 0.5-2s of
// dead spinner on kitchen Wi-Fi. Both docs change rarely and already
// have live subscriptions elsewhere in the app. First call starts a
// per-(location,slot) onSnapshot and every later print resolves the
// config in 0ms — and stays CURRENT, because the snapshot keeps it
// fresh (this is a live mirror, not a stale TTL cache). Falls back to
// the one-shot read while the first snapshot is in flight.
const _printerCfgCache = new Map();   // `${location}_${slot}` -> { value, ready }
function getPrinterConfigFast(location, slot = DEFAULT_PRINTER_SLOT) {
    if (!location) return Promise.resolve(null);
    const safeSlot = PRINTER_SLOTS.includes(slot) ? slot : DEFAULT_PRINTER_SLOT;
    const key = `${location}_${safeSlot}`;
    let entry = _printerCfgCache.get(key);
    if (!entry) {
        entry = { value: undefined, ready: false };
        _printerCfgCache.set(key, entry);
        try {
            // Intentionally never unsubscribed — one tiny doc listener
            // per printer for the app session keeps prints instant.
            subscribePrinterConfig(location, (cfg, info) => {
                if (info?.error) {
                    // Listener died (terminal in Firestore). Mark the entry
                    // NOT ready so the next print falls back to a one-shot
                    // read instead of serving a poisoned permanent null
                    // ("no printer configured" all day — audit H3).
                    entry.value = undefined;
                    entry.ready = false;
                    return;
                }
                entry.value = cfg;
                entry.ready = true;
            }, safeSlot);
        } catch { /* fall through to one-shot below */ }
    }
    if (entry.ready) return Promise.resolve(entry.value);
    return getPrinterConfig(location, safeSlot).then((cfg) => {
        // Don't clobber a fresher snapshot that landed mid-flight.
        if (!entry.ready) { entry.value = cfg; entry.ready = true; }
        return entry.value;
    });
}

// Prefetch the pdf-lib chunk (2026-07-22 audit P2) — the Brother fallback
// path builds a PDF via a dynamic import, so the FIRST fallback print paid
// the chunk download mid-print. Print modals call this when the resolved
// printer is a brother_ql so the chunk is already cached by print time.
// Fire-and-forget; safe to call repeatedly (browser caches the module).
export function prefetchPdfLib() {
    try { import('pdf-lib').catch(() => {}); } catch { /* best-effort */ }
}

// Fire-and-forget pre-warm — call when a print modal OPENS so the
// configs are hot by the time the user taps Print (they spend a few
// seconds picking size/copies anyway). Safe to call repeatedly.
export function warmPrintConfigs(location, slot = DEFAULT_PRINTER_SLOT) {
    try {
        // Warm BOTH formats — the Brother toggle is a per-print decision, so
        // either doc can be the one needed when Print is tapped.
        getLabelFormatFast('epson').catch(() => {});
        getLabelFormatFast('brother').catch(() => {});
        warmPrinterConnection(location, slot);
        // 2026-07-23 — Pi bridge warming REMOVED (Andrew: "the Pis are just
        // for the TVs now, not the printer"). Both stores print direct to
        // Wi-Fi printers; warming the retired bridge burned a Firestore read
        // + network probe every 25s for nothing. The print-time bridge path
        // (tryPrintViaBridge) still exists for slots explicitly configured
        // as brother_ql — it health-probes on demand.
    } catch { /* warming is best-effort */ }
}

// Synchronous read of the live-mirrored printer config (2026-07-23).
// Print modals seed their `printer` state from this so a modal that
// opens AFTER the first subscription tick paints the config in the
// same frame — no "No printer set up" flash while the async
// subscription warms up. Returns undefined while the mirror hasn't
// resolved yet (callers treat undefined as "still connecting", vs
// null = definitively no config).
export function getCachedPrinterConfig(location, slot = DEFAULT_PRINTER_SLOT) {
    if (!location) return undefined;
    const safeSlot = PRINTER_SLOTS.includes(slot) ? slot : DEFAULT_PRINTER_SLOT;
    const entry = _printerCfgCache.get(`${location}_${safeSlot}`);
    return entry && entry.ready ? entry.value : undefined;
}

// ── Live printer WARM STATE (2026-07-13) ────────────────────────────
// "Printer ready" in the modals used to mean only "config loaded" — it
// lit green before we'd ever touched the printer. Now we track the real
// connection: 'connecting' while a wake is in flight, 'ready' once the
// printer answers, 'offline' if it doesn't, 'idle' if none is configured.
// The print modals subscribe so the status strip shows "Printer loading…"
// until the device is genuinely reachable (Andrew 2026-07-13).
//
// MULTI-DEVICE NOTE: this state is PER-DEVICE — every phone/tablet warms
// and tracks its own connection independently (there is no shared server
// print queue yet). The wake ping is a read-only IPP Get-Printer-Attributes
// / HTTP GET, so many devices warming the same printer can't collide the
// way concurrent PRINT jobs can. See the printPrepLabel comment on the
// QL-820NWB dropping a job that lands mid-print — that cross-device
// collision is the real scaling limit and wants a server queue at SaaS scale.
const _warmState = new Map();            // `${location}_${slot}` -> { status, at }
const _warmSubs = new Map();             // key -> Set<cb>
function _setWarm(key, status) {
    const prev = _warmState.get(key);
    _warmState.set(key, { status, at: Date.now() });
    if (prev?.status !== status) {
        const subs = _warmSubs.get(key);
        if (subs) subs.forEach((cb) => { try { cb(status); } catch { /* subscriber threw */ } });
    }
}
export function getPrinterWarmState(location, slot = DEFAULT_PRINTER_SLOT) {
    return _warmState.get(`${location}_${slot}`)?.status || 'connecting';
}
// Subscribe to warm-state changes for a (location, slot). Fires the current
// state immediately. Returns an unsubscribe fn.
export function subscribePrinterWarmState(location, slot, cb) {
    const key = `${location}_${PRINTER_SLOTS.includes(slot) ? slot : DEFAULT_PRINTER_SLOT}`;
    let set = _warmSubs.get(key);
    if (!set) { set = new Set(); _warmSubs.set(key, set); }
    set.add(cb);
    try { cb(_warmState.get(key)?.status || 'connecting'); } catch { /* subscriber threw */ }
    return () => { set.delete(cb); };
}

// Resolve THIS location's config and wake whatever it actually uses (Epson
// `ip` + Brother `brotherIp`, direct-to-Wi-Fi — NOT the dormant Pi bridge),
// updating warm state as it goes. Throttled + silent no-ops off-network.
async function warmPrinterConnection(location, slot = DEFAULT_PRINTER_SLOT) {
    const key = `${location}_${PRINTER_SLOTS.includes(slot) ? slot : DEFAULT_PRINTER_SLOT}`;
    // Web can't reach a LAN printer directly (mixed content) — nothing to
    // warm, so don't strand the UI on "loading". Treat as ready.
    if (!Capacitor.isNativePlatform()) { _setWarm(key, 'ready'); return; }
    // Only show "connecting" if we don't already have a FRESH verdict —
    // green OR red. Without the 'offline' half (audit M5), every 25s
    // keep-alive tick flipped a dead printer offline→connecting(spinner)→
    // offline, making the status strip flicker forever.
    const cur = _warmState.get(key);
    const fresh = cur && (Date.now() - cur.at) < 30000
        && (cur.status === 'ready' || cur.status === 'offline');
    if (!fresh) {
        _setWarm(key, 'connecting');
    }
    try {
        const cfg = await getPrinterConfigFast(location, slot);
        if (!cfg) { _setWarm(key, 'idle'); return; }
        const checks = [];
        if (cfg.brotherIp) checks.push(warmBrotherDirect(cfg.brotherIp));
        if (cfg.ip && cfg.type !== PRINTER_TYPES.BROTHER_QL) checks.push(warmEpsonConnection(cfg));
        if (checks.length === 0) { _setWarm(key, 'ready'); return; }
        const results = await Promise.all(checks);
        _setWarm(key, results.some(Boolean) ? 'ready' : 'offline');
    } catch {
        _setWarm(key, 'offline');
    }
}

// Wake the Epson TM-L100 ahead of a print by opening its network path.
// A GET to the ePOS endpoint spins up the NIC without submitting a job
// (a GET can't print). Returns true if the printer answered. Native + LAN
// only; throttled; never throws.
const _epsonWarmAt = new Map();          // `${ip}:${port}` -> last warm ms
const _epsonReachable = new Map();       // `${ip}:${port}` -> bool
async function warmEpsonConnection(printer) {
    if (!printer?.ip || !Capacitor.isNativePlatform()) return false;
    const port = printer.port || DEFAULT_PRINTER_PORT;
    const key = `${printer.ip}:${port}`;
    const now = Date.now();
    if (now - (_epsonWarmAt.get(key) || 0) < 8000) {
        return _epsonReachable.get(key) ?? true;          // recently warmed
    }
    _epsonWarmAt.set(key, now);
    try {
        // GET the ePOS SERVICE endpoint, not the web root: `/` answers
        // 301 → the printer's self-signed HTTPS config page, which iOS
        // follows and hangs on — so a root probe reported a healthy
        // printer as offline. service.cgi answers 200 in ~20ms and a GET
        // there cannot print (jobs require a POST body).
        const res = await CapacitorHttp.get({
            url: `http://${printer.ip}:${port}/cgi-bin/epos/service.cgi?devid=${encodeURIComponent(printer.deviceId || DEFAULT_DEVICE_ID)}&timeout=1000`,
            connectTimeout: 3000,
            readTimeout: 3000,
        });
        const ok = Number(res?.status) > 0;               // any reply (even 404) = NIC awake
        _epsonReachable.set(key, ok);
        return ok;
    } catch {
        _epsonReachable.set(key, false);
        return false;
    }
}

export async function savePrinterConfig({
    location, slot = DEFAULT_PRINTER_SLOT,
    name, ip, port, deviceId, model, enabled, byName,
    type = DEFAULT_PRINTER_TYPE,
    labelWidthMm, labelHeightMm, paperWidthMm, leftOffsetMm,
    // Per-print Brother direct-Wi-Fi target (the toggle). A SEPARATE field on the
    // same doc — NOT a type switch — so Epson stays the default printer and is
    // never disabled by configuring a Brother. Empty = no Brother → no toggle.
    brotherIp, brotherRightShift,
}) {
    if (!location) throw new Error('location required');
    const safeSlot = PRINTER_SLOTS.includes(slot) ? slot : DEFAULT_PRINTER_SLOT;
    const safeType = Object.values(PRINTER_TYPES).includes(type) ? type : DEFAULT_PRINTER_TYPE;
    const trimmedIp = String(ip || '').trim();
    if (trimmedIp && !/^[0-9a-zA-Z.\-:]+$/.test(trimmedIp)) {
        throw new Error('printer ip looks malformed');
    }
    const defaultModel = safeType === PRINTER_TYPES.BROTHER_QL ? 'QL-820NWB' : 'TM-L100';
    // Integer 1–65535 or the default — a bad port saved here breaks
    // EVERY print for the location with a cryptic URL-parse error.
    const portNum = Math.trunc(Number(port));
    const payload = {
        name: String(name || '').slice(0, 100) || `${location} ${safeSlot} printer`,
        ip: trimmedIp,
        port: (Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535) ? portNum : DEFAULT_PRINTER_PORT,
        deviceId: String(deviceId || DEFAULT_DEVICE_ID).slice(0, 64),
        model: String(model || defaultModel).slice(0, 64),
        slot: safeSlot,
        type: safeType,
        enabled: enabled !== false,
        updatedAt: serverTimestamp(),
        updatedBy: byName || null,
    };
    // Brother direct-Wi-Fi override (per-print toggle target). Lives alongside
    // the Epson config; only used when a print explicitly opts in (useBrother).
    const trimmedBrotherIp = String(brotherIp || '').trim();
    if (trimmedBrotherIp && !/^[0-9a-zA-Z.\-:]+$/.test(trimmedBrotherIp)) {
        throw new Error('brother ip looks malformed');
    }
    payload.brotherIp = trimmedBrotherIp;
    const bShift = Number(brotherRightShift);
    payload.brotherRightShift = Number.isFinite(bShift) ? Math.max(0, Math.min(120, bShift)) : 16;
    // Brother needs DK roll dimensions so the @page CSS matches the
    // physical label. Epson reads these too (default), but the field
    // is only meaningful for the browser-print path.
    if (safeType === PRINTER_TYPES.BROTHER_QL) {
        const w = Number(labelWidthMm);
        const h = Number(labelHeightMm);
        payload.labelWidthMm  = Number.isFinite(w) && w > 0 ? w : DEFAULT_BROTHER_LABEL_WIDTH_MM;
        payload.labelHeightMm = Number.isFinite(h) && h > 0 ? h : DEFAULT_BROTHER_LABEL_HEIGHT_MM;
    }
    // Epson roll width (TM-L100 supports 80/58/40 mm; 80 is the
    // standard liner-free roll). Stored so the admin UI + future
    // per-width label layouts agree with the physical roll — the
    // printer itself auto-detects 58/80 from the roll guides.
    if (safeType === PRINTER_TYPES.EPSON_LINERLESS) {
        const pw = Number(paperWidthMm);
        payload.paperWidthMm = [40, 58, 80].includes(pw) ? pw : 80;
        // Left-margin nudge (mm) for a printer that prints too far left.
        // 0–20 mm; 0 = no shift. Applied via the ePOS GS L command.
        const off = Number(leftOffsetMm);
        payload.leftOffsetMm = Number.isFinite(off) ? Math.max(0, Math.min(20, off)) : 0;
    } else {
        // Switching a row to Brother must not strand a stale Epson
        // width on the doc (merge:true never deletes keys).
        payload.paperWidthMm = deleteField();
        payload.leftOffsetMm = deleteField();
    }
    await setDoc(doc(db, 'config', printerDocPath(location, safeSlot)), payload, { merge: true });
    recordAudit({
        action: 'printer.config.update',
        actorName: byName || 'admin',
        targetType: 'printer_config',
        targetId: `${location}_${safeSlot}`,
        details: { slot: safeSlot, type: safeType, name: payload.name, ip: payload.ip, enabled: payload.enabled },
    });
}

// ── Back-dated prep date/time (2026-09-23 review C4) ─────────
// The print modal's 📅 picker used to pin ANY picked day to 12:00 noon, so
// the label printed a made-up "12:00p" prep time and hour-based use-by
// clocks counted from that fake noon (a 4h hold labeled at 5pm printed a
// 4:00p discard — already past; labeled at 7am it printed 4:00p, 5h late).
// These build the real instant instead:
//   • picking TODAY → `now` (the real time of day);
//   • picking another day → that calendar day at `timeOf`'s time of day
//     (the time the modal currently shows — now, unless staff set one);
//   • never later than `now` — a future prep time would push the use-by out.
// Local-calendar constructors only, so the picked CALENDAR day never shifts;
// day-based use-by math is untouched (setDate in buildLabelPayload).
export function prepDateFromPick(ymd, { now = new Date(), timeOf = null } = {}) {
    const [y, m, d] = String(ymd || '').split('-').map(Number);
    if (!y || !m || !d) return null;
    if (y === now.getFullYear() && m - 1 === now.getMonth() && d === now.getDate()) {
        return new Date(now.getTime());
    }
    const t = timeOf instanceof Date && !isNaN(timeOf) ? timeOf : now;
    const out = new Date(y, m - 1, d, t.getHours(), t.getMinutes(), 0, 0);
    // Reject impossible dates (2026-02-31 would silently roll into March).
    if (isNaN(out) || out.getFullYear() !== y || out.getMonth() !== m - 1 || out.getDate() !== d) return null;
    return out > now ? new Date(now.getTime()) : out;
}

// Same calendar day as `date`, at "HH:MM" (an <input type="time"> value).
// Clamped to `now` like prepDateFromPick. null on a malformed value.
export function prepDateWithTime(date, hhmm, now = new Date()) {
    const mt = /^(\d{1,2}):(\d{2})/.exec(String(hhmm || ''));
    if (!mt || !(date instanceof Date) || isNaN(date)) return null;
    const h = Number(mt[1]);
    const mi = Number(mt[2]);
    if (h > 23 || mi > 59) return null;
    const out = new Date(date.getFullYear(), date.getMonth(), date.getDate(), h, mi, 0, 0);
    return out > now ? new Date(now.getTime()) : out;
}

// ── Label content layout ──────────────────────────────────────
// Build the printable label payload from input data. Returns an
// object the renderer can stringify. Keeps content building
// separate from XML serialization so we can render previews on
// screen using the same payload shape.
//
// payload shape:
//   { titleLines: string[], metaLines: string[], allergens: string[],
//     ingredients: string[], location: string, footer: string }
export const WEEKDAYS_EN_FULL = ['SUNDAY', 'MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY'];
export const WEEKDAYS_ES_FULL = ['DOMINGO', 'LUNES', 'MARTES', 'MIÉRCOLES', 'JUEVES', 'VIERNES', 'SÁBADO'];

export function buildLabelPayload({
    itemName,
    itemNameEs,
    prepDate = new Date(),
    shelfLifeDays = DEFAULT_SHELF_LIFE_DAYS,
    // Hour-based shelf life (2026-07-26, Andrew feature #2): line items
    // (hot-hold, cut herbs, sauces on the line) discard in HOURS, not
    // days. When set (1–96) it overrides shelfLifeDays and the use-by
    // line carries a time of day.
    shelfLifeHours = null,
    // Thaw-state flag (feature #6): 'thawed' stamps the label so a
    // pulled-from-freezer item is visibly on its shorter clock.
    thawState = null,
    preppedBy,
    location,
    allergens = [],
    ingredients = [],
    language = 'en',
    notes = '',
    // 2026-08-11 (bottles) — the sticker row's own short description
    // ("Sweet, tangy, garlic-chili classic"). Only rendered when the
    // kind's format opts in via showItemDesc (bottles today).
    desc = '',
    // Extra meta lines printed ABOVE the use-by line (2026-11-02, rice
    // cooling stickers: "BATCH #3", "FRIDGE BY 12:15p"). Each entry is a
    // plain string or { en, es, at?: Date, text?: string } — `at` is
    // formatted with this label's own time format so it matches the
    // printed prep/use-by times.
    extraMetaLines = [],
    // Andrew 2026-05-20: "make a label edit button so i can go in
    // and edit all the labels format at once". `format` carries the
    // admin's saved label preferences — section toggles, sizes, text
    // overrides, date/time formats. Defaults applied when missing.
    format = null,
    // Epson linerless roll width (mm). Sizes the dividers + clamps the
    // date/title magnification so content fits a narrow roll instead of
    // running off the right edge. Defaults to the 80 mm standard roll.
    paperWidthMm = 80,
    // Epson left-margin nudge (mm) — shifts the whole label right for a
    // printer that prints too far to the left. 0 = no shift (default).
    leftOffsetMm = 0,
}) {
    const isEs = language === 'es';
    const tx = (en, es) => (isEs ? es : en);
    // FIX (review 2026-05-22): adding a fixed `shelfLifeDays * 86400000` ms is
    // off by one calendar day across a DST transition. prepDate is a local
    // wall-clock date; near spring-forward a late-night prep overshoots past
    // midnight and prints a use-by date one day too LATE (a food-safety risk),
    // and the (Wed) weekday below is then wrong too. setDate() does true
    // calendar-date arithmetic on the local civil date — DST-safe, preserves
    // the prep time-of-day, and rolls month/year correctly.
    const hoursBased = Number.isFinite(Number(shelfLifeHours)) && Number(shelfLifeHours) > 0;
    const useByDate = new Date(prepDate);
    if (hoursBased) {
        // Hour clocks are literal elapsed time (a 4-hour hold is 4 real
        // hours even across a DST edge), so plain ms math is CORRECT here —
        // unlike the calendar-day case below.
        useByDate.setTime(useByDate.getTime() + Math.min(96, Number(shelfLifeHours)) * 3600000);
    } else {
        useByDate.setDate(useByDate.getDate() + shelfLifeDays);
    }

    const dateFmtIsDayFirst = format?.dateFormat === 'dd/mm/yy';
    const timeFmt24h = format?.timeFormat === '24h';
    const showWeekday = format?.showUseByWeekday !== false;

    const fmtDate = (d) => {
        // Short month/day plus 2-digit year — fits on a 80mm label.
        const mm = String(d.getMonth() + 1).padStart(2, '0');
        const dd = String(d.getDate()).padStart(2, '0');
        const yy = String(d.getFullYear()).slice(-2);
        return dateFmtIsDayFirst ? `${dd}/${mm}/${yy}` : `${mm}/${dd}/${yy}`;
    };
    const fmtTime = (d) => {
        if (timeFmt24h) {
            return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
        }
        let h = d.getHours();
        const ampm = h >= 12 ? 'p' : 'a';
        h = h % 12 || 12;
        const m = String(d.getMinutes()).padStart(2, '0');
        return `${h}:${m}${ampm}`;
    };

    // ── Width-aware sizing ────────────────────────────────────────
    // cols = printable Font-A columns for this roll. We clamp the date
    // and title magnification so each line's char-count × magnification
    // never exceeds cols (the printer hard-wraps overflow mid-character,
    // which reads as "cut off"). The configured scales are treated as a
    // CEILING — a narrow roll can only ever shrink them, never grow.
    const cols = paperColumns(paperWidthMm);
    const prepDateNumberStr = fmtDate(prepDate);
    const cfgDateScale  = Number(format?.dateNumberScale) || 5;
    const cfgTitleScale = Number(format?.titleScale) || 2;
    // Date: largest magnification that keeps the whole date on one line.
    const fitDateScale = Math.max(2, Math.min(cfgDateScale,
        Math.floor(cols / Math.max(1, prepDateNumberStr.length))));
    // Title: fit to the ACTUAL name (Andrew 2026-07-26 — "make the item
    // font larger"; the old flat floor(cols/8) rule capped the title at
    // scale 4 on the 58 mm roll no matter what). The binding constraint
    // is the LONGEST WORD: wrapWords never splits inside a word, so the
    // scale must let the longest word fit one line. Short names ("PHO")
    // can now print huge; long words auto-shrink — never clipped.
    const titleLine = (isEs && itemNameEs) ? itemNameEs : itemName;
    const titleUpper = String(titleLine || 'Item').toUpperCase();
    const longestWord = Math.max(1,
        ...titleUpper.split(/\s+/).filter(Boolean).map(w => w.length));
    const fitTitleScale = Math.max(1, Math.min(cfgTitleScale,
        Math.floor(cols / longestWord)));
    const titleWrap = Math.max(longestWord, Math.floor(cols / fitTitleScale));
    // TALL text (2026-07-27 — "SANITIZER unchanged, EGG large"): a long
    // single word can never get WIDER than the roll, so width-only
    // scaling left long names small. Epson width/height are independent:
    // keep width at the fit limit, but let HEIGHT go all the way to the
    // configured size — tall narrow text reads much bigger, never clips.
    const titleHeightScale = Math.max(fitTitleScale, Math.min(8, cfgTitleScale));

    const titleLines = wrapWords(titleUpper, titleWrap);

    // Second-language title (Andrew 2026-07-27 — "item spanish translation
    // toggle"): when on, the OTHER language's name prints as a smaller line
    // under the main title so one sticker reads for EN + ES staff. Skipped
    // when identical (Tofu, Churros…) or missing. Width-fit like the title.
    let titleLines2 = [];
    let title2Scale = 1;
    if (format?.showTitleTranslation) {
        const altRaw = isEs ? itemName : itemNameEs;
        const altUpper = String(altRaw || '').toUpperCase().trim();
        if (altUpper && altUpper !== titleUpper.trim()) {
            const longest2 = Math.max(1,
                ...altUpper.split(/\s+/).filter(Boolean).map(w => w.length));
            // Configurable max size (Andrew 2026-07-27: "the item name in
            // spanish needs a size format too") — was hardcoded ≤2. Width
            // auto-fit still shrinks long words, same as the main title.
            const cfg2 = Math.max(1, Math.min(6, Math.floor(Number(format?.title2Scale)) || 2));
            title2Scale = Math.max(1, Math.min(cfg2, Math.floor(cols / longest2)));
            titleLines2 = wrapWords(altUpper, Math.max(longest2, Math.floor(cols / title2Scale)));
        }
    }

    // Big prep date at the top — for FIFO scanning. Format-aware:
    // admin can override the "PREPPED" prefix text (e.g. "MADE",
    // "PREP") via /config/label_format.
    const prepDateLabel  = format?.showPreppedLabel === false
        ? ''
        : isEs
            ? (format?.preppedLabelTextEs || 'HECHO')
            : (format?.preppedLabelTextEn || 'PREPPED');
    // Per-kind date kill-switch (2026-08-11, catering round 3 — Andrew:
    // "lets leave off the date too"). Empty strings = every renderer's
    // existing if-guards skip the whole date line. Default (undefined)
    // keeps the date — it's the entire point of a prep label; only
    // customer-facing kinds turn it off.
    const showDate = format?.showDate !== false;
    const prepDateNumber = showDate ? fmtDate(prepDate) : '';
    const prepDateBig    = !showDate ? ''
        : prepDateLabel
            ? `${prepDateLabel} ${prepDateNumber}`
            : prepDateNumber;
    const prepTimeBig    = (!showDate || format?.showTime === false) ? '' : fmtTime(prepDate);
    // Day of the week over the date stamp (Andrew 2026-09-28: "any day
    // stamp i want the day of the week … todays stickers should have
    // MONDAY and under that 9/28"). Full word, label language, same big
    // bold treatment as the date — width-fit so WEDNESDAY / MIÉRCOLES
    // never wrap on a narrow roll. Off via Label Format showPrepWeekday.
    const prepWeekday = (!showDate || format?.showPrepWeekday === false)
        ? ''
        : (isEs ? WEEKDAYS_ES_FULL : WEEKDAYS_EN_FULL)[prepDate.getDay()];
    // Size (Andrew 2026-09-28 round 2: "make the day a little bigger"):
    // default one step above the date, admin-set via Label Format
    // weekdayScale. HEIGHT honors it; WIDTH is fit to the roll so a long
    // name (WEDNESDAY) prints tall-and-narrow instead of wrapping.
    // 2026-09-28 round 3 (40 mm roll: "above monday there is too much
    // space"): the default follows the date's PRINTED size (fitDateScale —
    // 2 on a 40 mm roll), not its configured 5, and the height never runs
    // more than one step past the width. A 3-wide × 6-tall MONDAY magnified
    // the font's built-in top gap 6× — the blank band above the word.
    const cfgWeekday = Math.max(2, Math.min(8,
        Number(format?.weekdayScale) || (fitDateScale + 1)));
    const weekdayScale = prepWeekday
        ? Math.max(2, Math.min(cfgWeekday, Math.floor(cols / prepWeekday.length)))
        : cfgWeekday;
    const weekdayHeightScale = Math.max(weekdayScale, Math.min(cfgWeekday, weekdayScale + 1));

    const weekday = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'][useByDate.getDay()];
    const weekdayEs = ['Dom','Lun','Mar','Mié','Jue','Vie','Sáb'][useByDate.getDay()];
    const metaLines = [];
    for (const x of (Array.isArray(extraMetaLines) ? extraMetaLines : [])) {
        if (!x) continue;
        if (typeof x === 'string') { metaLines.push(x.slice(0, 40)); continue; }
        const label = isEs ? (x.es || x.en || '') : (x.en || x.es || '');
        const val = (x.at instanceof Date && !isNaN(x.at)) ? fmtTime(x.at) : String(x.text ?? '');
        const line = `${label} ${val}`.trim();
        if (line) metaLines.push(line.slice(0, 40));
    }
    if (format?.showUseBy !== false) {
        // Admin-overridable label word (2026-07-27 — e.g. "DISCARD BY").
        const useByLabel = isEs
            ? (format?.useByLabelTextEs || 'Caduca')
            : (format?.useByLabelTextEn || 'Use by');
        // Hour-based labels carry the discard TIME — "Use by: 07/26/26
        // 2:30p" — because the date alone is useless for a 4-hour hold.
        const useByLine = hoursBased
            ? `${useByLabel}: ${fmtDate(useByDate)} ${fmtTime(useByDate)}`
            : (showWeekday
                ? `${useByLabel}: ${fmtDate(useByDate)} (${isEs ? weekdayEs : weekday})`
                : `${useByLabel}: ${fmtDate(useByDate)}`);
        metaLines.push(useByLine);
    }
    if (thawState === 'thawed') {
        // ASCII on purpose (audit 2026-07-27 #6): ❄ U+2744 isn't in the
        // TM-L100's Font-A codepages and can print as a garbage glyph;
        // plain asterisks keep the print and every preview identical.
        metaLines.push(isEs ? '* DESCONGELADO *' : '* THAWED *');
    }
    if (format?.showByName !== false) {
        metaLines.push(`${tx('By', 'Por')}:     ${(preppedBy || '').slice(0, 22)}`);
    }
    // Giant use-by band (feature #3 — the day-dot convention, monochrome):
    // a shelf reads at a glance by the huge weekday ("JUE") instead of
    // squinting at dates. Hour-based labels show the discard TIME instead.
    // Off via Label Format `showUseByBand: false`.
    // 2026-09-23 review: an hour clock that runs past midnight (a 12h hold
    // started at 8pm) printed only "8:00a" — indistinguishable from 8am
    // TODAY. When the discard time lands on a different calendar day than
    // the prep, lead with the weekday: "THU 8:00a".
    const useBySameDay = useByDate.getFullYear() === prepDate.getFullYear()
        && useByDate.getMonth() === prepDate.getMonth()
        && useByDate.getDate() === prepDate.getDate();
    const useByBig = (format?.showUseByBand === false || format?.showUseBy === false)
        ? ''
        : (hoursBased
            ? (useBySameDay
                ? fmtTime(useByDate)
                : `${(isEs ? weekdayEs : weekday).toUpperCase()} ${fmtTime(useByDate)}`)
            : (isEs ? weekdayEs : weekday).toUpperCase());
    if (location && format?.showLocation !== false) {
        metaLines.push(`${tx('Loc', 'Loc')}:    ${location}`);
    }

    // Trim allergen list to fit. Allergens go LAST visually so a
    // line that overflows still keeps the date info readable.
    // 2026-09-23 review: print readable names in the label's language
    // ("Shellfish" / "Mariscos"), not internal codes ("shell", "treenut"),
    // most-dangerous first, and keep ALL of them (the old slice(0, 8) could
    // silently drop an allergen off a food label). Unknown entries (free
    // text) are kept as written.
    const allergenList = format?.showAllergens === false
        ? []
        : (() => {
            const raw = [...new Set((allergens || []).filter(Boolean).map(String))];
            const known = sortAllergens(raw);
            const unknown = raw.filter((a) => !known.includes(a));
            return [...known.map((c) => allergenLabel(c, isEs ? 'es' : 'en')), ...unknown];
        })();

    // Top ingredients — keep first 4 to avoid 4-inch-tall labels.
    const ingredientList = format?.showIngredients === false
        ? []
        : (ingredients || []).filter(Boolean).slice(0, 4);

    const footer = format?.showFooter === false
        ? ''
        : (format?.footerText || 'DD MAU');

    return {
        // Brand band (2026-08-11, catering): black bar with white brand text
        // at the very top of the label. Rendered via <text reverse> on the
        // Epson, an inverted rect on the Brother canvas, and inverted divs in
        // both previews. null = no band (every kind except catering today).
        brandBand: format?.showBrandBand === true
            ? String(format?.brandBandText || 'DD MAU').slice(0, 24)
            : null,
        // ── Bottles / "framed premium" elements (2026-08-11, Andrew's
        // Look 2 pick for retail sauce bottles). All opt-in per kind:
        // headerText  — small letterspaced brand line at the very top
        //               (NOT inverted — that's brandBand's job)
        // headerOrnament — "◆ ◆ ◆" row under the header
        // frame       — double border around the whole label (Brother
        //               canvas + previews; Epson approximates with "=" rules)
        // itemDesc    — the sticker row's own 4-5 word description
        // addressLines — the printing STORE's address (resolved from the
        //               location this device prints for; no hand-picking)
        headerText: String(format?.headerText || '').trim().slice(0, 24) || null,
        headerOrnament: format?.showOrnament === true,
        frame: format?.showFrame === true,
        itemDesc: format?.showItemDesc === true ? String(desc || '').trim().slice(0, 60) : '',
        // `location` arrives as a display LABEL and the two callers use
        // different ones ('Maryland Heights' vs 'MD Heights') — match both
        // so preview and print always agree. Anything else = Webster (the
        // flagship), same fallback the employer auto-fill uses.
        addressLines: format?.showAddress === true
            ? (/maryland|md\s*heights/i.test(String(location || ''))
                ? ['11982 DORSETT RD', 'MARYLAND HEIGHTS, MO 63043']
                : ['8169 BIG BEND BLVD', 'WEBSTER GROVES, MO 63119'])
            : [],
        titleLines: format?.showTitle === false ? [] : titleLines,
        titleLines2: format?.showTitle === false ? [] : titleLines2,
        title2Scale,
        metaLines,
        prepDateLabel,    // e.g. "PREPPED" — small text above the date number
        prepDateNumber,   // e.g. "05/20/26" — printed HUGE
        prepDateBig,      // legacy combined "PREPPED 05/20/26"
        prepWeekday,      // e.g. "MONDAY" — printed big, right above the date
        weekdayScale,        // Epson WIDTH scale (fit to the roll)
        weekdayHeightScale,  // Epson HEIGHT scale (the configured size)
        prepTimeBig,
        // Giant use-by band — weekday for day clocks, discard time for
        // hour clocks. Empty string = don't render.
        useByBig,
        // Machine-readable use-by for the print log (expiring-today view).
        useByIso: useByDate.toISOString(),
        hoursBased,
        allergens: allergenList,
        ingredients: ingredientList,
        notes: format?.showNotes === false ? '' : String(notes || '').slice(0, 120),
        footer,
        // Printable columns for this roll — sizes the Epson dividers so
        // they span the label exactly instead of wrapping to a 2nd row.
        cols,
        // Width-clamped size scales (configured value capped to what the
        // roll can show). On the standard 80 mm roll these equal the
        // admin's chosen scales; on a narrow roll they shrink to fit.
        dateNumberScale: fitDateScale,
        titleScale:      fitTitleScale,
        titleHeightScale,
        // Ceiling for the giant use-by band ("SAT" / discard time) —
        // admin-set (2..8, default 4 = the old hardcoded cap); the
        // renderers still shrink it to fit the roll.
        useByBandScale: Math.max(2, Math.min(8, Number(format?.useByBandScale) || 4)),
        // 2026-07-27 "more control" batch (all previously hardcoded).
        timeScale:    Math.max(1, Math.min(4, Number(format?.timeScale) || 2)),
        metaScale:    Math.max(1, Math.min(3, Number(format?.metaScale) || 1)),
        titleBold:    !!format?.titleBold,
        showDividers: format?.showDividers !== false,
        // 2026-07-27 "every text editable" batch — per-block bold + size
        // (see DEFAULT_LABEL_FORMAT). Defaults reproduce the old hardcoded
        // output exactly: blocks that always printed em=true default bold
        // ON (`!== false`), the rest OFF, all new scales 1. No italic —
        // the TM-L100's ePOS-Print XML has no italic attribute.
        dateBold:        format?.dateBold !== false,
        timeBold:        !!format?.timeBold,
        metaBold:        !!format?.metaBold,
        title2Bold:      !!format?.title2Bold,
        bandBold:        format?.bandBold !== false,
        allergensBold:   format?.allergensBold !== false,
        ingredientsBold: !!format?.ingredientsBold,
        notesBold:       !!format?.notesBold,
        footerBold:      format?.footerBold !== false,
        allergensScale:   Math.max(1, Math.min(3, Number(format?.allergensScale) || 1)),
        ingredientsScale: Math.max(1, Math.min(3, Number(format?.ingredientsScale) || 1)),
        notesScale:       Math.max(1, Math.min(3, Number(format?.notesScale) || 1)),
        footerScale:      Math.max(1, Math.min(3, Number(format?.footerScale) || 1)),
        // Per-kind layout (2026-07-26): 'nameFirst' prints the item name
        // as the top/huge element and shrinks the date to one small line
        // (sanitizer buckets etc.).
        layout:   format?.layout === 'nameFirst' ? 'nameFirst' : 'standard',
        // Name-first date line size ceiling (1 small … 2 default).
        dateLineScale: Math.max(1, Math.min(2, Number(format?.dateLineScale) || 2)),
        // Bug fix 2026-05-20: forward the preset's physical dims +
        // id from the format to the payload. printPrepLabel /
        // printFreeText / buildBrotherPrintDoc all read these off
        // the payload to size the Brother @page rule. Without this
        // forwarding the dims were dropped between applyLabelSize
        // Preset and the printer, so the Brother always printed at
        // the admin's saved printer-config dims regardless of which
        // Small/Medium/Large tab staff picked.
        _presetId:       format?._presetId       || null,
        _presetWidthMm:  format?._presetWidthMm  || null,
        _presetHeightMm: format?._presetHeightMm || null,
        // Left-margin nudge in printer dots (203 dpi → 8 dots/mm). Read by
        // renderPrepLabelBody to emit the ePOS GS L command. Clamped 0..160.
        _leftOffsetDots: Math.max(0, Math.min(160, Math.round((Number(leftOffsetMm) || 0) * 8))),
    };
}

// TM-L100 print columns (Font A, 12-dot chars) by linerless roll
// width. Print area ≈ roll − side margins at 203 dpi (8 dots/mm):
//   80 mm → 576 dots → 48 cols  (standard liner-free roll)
//   58 mm → 408 dots → 34 cols
//   40 mm → ~256 dots → 21 cols (narrow roll; needs TM-L100 Utility)
// Drives divider length + text-magnification clamps so a label laid
// out for 80 mm never overruns the right edge of a narrower roll
// (the "it prints but it's cut off" symptom). Andrew 2026-06-11 —
// fresh TM-L100 was on a 40 mm roll; the 80 mm-wide date + dividers
// overflowed. paperWidthMm (saved per printer) finally drives layout.
export function paperColumns(paperWidthMm) {
    const w = Number(paperWidthMm);
    if (w === 40) return 21;
    if (w === 58) return 34;
    return 48; // 80 mm default (also the safe fallback)
}

// Soft word-wrap so long names don't get truncated. We split by
// space, packing tokens into lines no longer than `width` chars.
function wrapWords(text, width) {
    const tokens = String(text || '').split(/\s+/).filter(Boolean);
    const lines = [];
    let cur = '';
    for (const t of tokens) {
        if (!cur) { cur = t; continue; }
        if ((cur + ' ' + t).length <= width) cur += ' ' + t;
        else { lines.push(cur); cur = t; }
    }
    if (cur) lines.push(cur);
    return lines.length ? lines : [''];
}

// ── ePOS-Print XML serialization ──────────────────────────────
// Build the SOAP-wrapped ePOS-Print document. Epson supports a
// rich tag set (text + barcode + image) — we keep this minimal:
// text-only with size + alignment markers. Fits the food-label
// use case and stays printer-firmware-agnostic.
//
// Whitespace in <text> tags is significant; newlines must be
// explicit (&#10; or a wrap in &#10; the API). We use \n as the
// line break — the printer normalizes it.
function escapeXml(s) {
    return String(s || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

// Per-printer "prints too far left" nudge. Emits an ePOS set-left-margin
// command (GS L nL nH — 1D 4C + a 2-byte little-endian dot count) as an
// <command> element. Shifts the WHOLE label right by `dots`, independent of
// each line's font scale (leading spaces would shift the big date 5× the
// small text). Returns '' for a 0 offset so the default emits nothing and the
// existing output is byte-for-byte unchanged. Clamped to 160 dots (~20 mm).
function eposLeftMarginCmd(dots) {
    const d = Math.max(0, Math.min(160, Math.round(Number(dots) || 0)));
    if (!d) return '';
    const hx = (n) => (n & 0xff).toString(16).padStart(2, '0');
    return `<command>1d4c${hx(d)}${hx(d >> 8)}</command>`;
}

// Build the inner ePOS body for ONE prep label. Layout (Andrew
// 2026-05-20 "lets also make the lable to be Date it was prep the
// top and largest this helps with FIFO"):
//
//   ┌────────────────────────────────┐
//   │       PREPPED 05/20/26         │  ← width=3 height=3, BOLD
//   │           2:15p                │  ← width=2 height=2
//   │ ============================== │
//   │     Lemongrass Chicken         │  ← width=2 height=2 (title)
//   │ ------------------------------ │
//   │ Use by: 5/25/26 (Wed)          │
//   │ By:     Andrew Shih            │
//   │ Loc:    Webster                │
//   │ ALLERGENS: gluten, soy         │  ← bold
//   │ ------------------------------ │
//   │             DD MAU             │
//   └────────────────────────────────┘
//
// Date goes top + huge so a cook scanning the walk-in for FIFO sees
// "what got made when" at a glance. Item name stays prominent below.
function renderPrepLabelBody(payload) {
    const lines = [];
    // Optional left-margin nudge (must come first, before any text).
    const lm = eposLeftMarginCmd(payload._leftOffsetDots);
    if (lm) lines.push(lm);
    // Dividers span the printable width of THIS roll. Hardcoded 30 was
    // an 80 mm assumption; on a 40 mm roll it wrapped to a second ragged
    // row. `cols` comes from paperColumns() via buildLabelPayload.
    const cols = Math.max(8, Math.min(64, Number(payload.cols) || 30));
    // Dividers admin-toggleable (2026-07-27 "more control"): when off,
    // the pushes below become no-ops via this helper.
    const showDiv = payload.showDividers !== false;
    const divEq = '='.repeat(cols);
    const divDash = '-'.repeat(cols);
    const pushDiv = (d) => { if (showDiv) lines.push(`<text>${d}&#10;</text>`); };

    // (90° rotation tried 2026-07-26 via `<text rotate>` — the TM-L100
    // ignored it on hardware, removed 2026-07-27. Tall width/height
    // scaling below is the supported way to make names bigger.)
    const titleScale = Math.max(1, Math.min(8, Number(payload.titleScale) || 2));
    // Height can exceed width (tall text) — how long names get BIG.
    const titleH = Math.max(titleScale, Math.min(8, Number(payload.titleHeightScale) || titleScale));
    // ── Brand band (2026-08-11, catering) ─────────────────────────
    // Black full-width bar with the brand in white at the very top.
    // ePOS `reverse` inverts exactly the printed characters, so we pad
    // the text with spaces to span the whole roll at this width scale.
    if (payload.brandBand) {
        const bw = 2;
        const bandCols = Math.max(4, Math.floor(cols / bw));
        const label = ` ${payload.brandBand} `.slice(0, bandCols);
        const pad = Math.max(0, bandCols - label.length);
        const left = Math.floor(pad / 2);
        const banded = ' '.repeat(left) + label + ' '.repeat(pad - left);
        lines.push(`<text align="center"/>`);
        lines.push(`<text reverse="true"/><text em="true"/>`);
        lines.push(`<text width="${bw}" height="${bw}"/>`);
        lines.push(`<text>${escapeXml(banded)}&#10;</text>`);
        lines.push(`<text reverse="false"/><text em="false"/><text width="1" height="1"/>`);
    }
    // ── Framed header (2026-08-11, bottles Look 2) ────────────────
    // Epson can't draw a box, so the frame degrades to "=" rules top +
    // bottom (the matching bottom rule is pushed before the cut below).
    // The header is the brand letterspaced ("D D   M A U") with an
    // ornament row — the Epson charset has no ◆, so it prints "* * *".
    if (payload.frame) lines.push(`<text>${divEq}&#10;</text>`);
    if (payload.headerText) {
        lines.push(`<text align="center"/><text em="true"/>`);
        lines.push(`<text>${escapeXml(payload.headerText.split('').join(' '))}&#10;</text>`);
        lines.push(`<text em="false"/>`);
        if (payload.headerOrnament) lines.push(`<text>* * *&#10;</text>`);
        lines.push(`<text align="left"/>`);
    }
    if (payload.layout === 'nameFirst') {
        // ── NAME-FIRST layout (per-kind override) ────────────────
        // Item name HUGE at the top (sanitizer buckets etc. — the name
        // matters more than the prep date), then one compact date+time
        // line. Everything after (meta, use-by band, allergens) is
        // shared with the standard layout below.
        lines.push(`<text align="center"/>`);
        lines.push(`<text em="true"/>`);
        if (payload.titleLines && payload.titleLines.length > 0) {
            lines.push(`<text width="${titleScale}" height="${titleH}"/>`);
            for (const t of payload.titleLines) {
                lines.push(`<text>${escapeXml(t)}&#10;</text>`);
            }
        }
        lines.push(`<text em="false"/>`);
        if (payload.titleLines2 && payload.titleLines2.length > 0) {
            const t2 = Math.max(1, Math.min(6, Number(payload.title2Scale) || 1));
            // 2026-07-27 "every text editable": translated line boldable.
            if (payload.title2Bold) lines.push(`<text em="true"/>`);
            lines.push(`<text width="${t2}" height="${t2}"/>`);
            for (const t of payload.titleLines2) lines.push(`<text>${escapeXml(t)}&#10;</text>`);
            if (payload.title2Bold) lines.push(`<text em="false"/>`);
        }
        lines.push(`<text width="1" height="1"/>`);
        pushDiv(divEq);
        const dateLine = [payload.prepDateLabel, payload.prepWeekday,
            payload.prepDateNumber || payload.prepDateBig,
            payload.prepTimeBig].filter(Boolean).join(' ');
        if (dateLine) {
            // (dateBold/timeBold intentionally NOT applied to this fused
            // compact date+time line — 2026-07-27: like dateNumberScale/
            // timeScale it keeps its own fixed styling, and defaulting
            // dateBold=true here would silently bold the date on every
            // already-saved nameFirst kind. Standard layout honors both.)
            // Compact — the kind's dateLineScale (default 2) when it fits
            // this roll, else 1.
            const dsMax = Math.max(1, Math.min(2, Number(payload.dateLineScale) || 2));
            const ds = dateLine.length * dsMax <= cols ? dsMax : 1;
            lines.push(`<text width="${ds}" height="${ds}"/>`);
            lines.push(`<text>${escapeXml(dateLine)}&#10;</text>`);
            lines.push(`<text width="1" height="1"/>`);
        }
        lines.push(`<text align="left"/>`);
        pushDiv(divDash);
    } else {
    // ── HUGE prep date at the top ────────────────────────────
    // 2026-05-20 — Andrew: "lets make the date at the very top in
    // bold and larger". Split into two lines so the date NUMBER
    // (e.g. "05/20/26") fits at width=5 height=5 without wrapping:
    //   PREPPED       ← width=2 height=2, bold
    //   05/20/26      ← width=5 height=5, bold (the HUGE date)
    //   2:15p         ← width=2 height=2
    lines.push(`<text align="center"/>`);
    // 2026-07-27 "every text editable": bold now admin-toggleable
    // (dateBold, default true — matches the old hardcoded em).
    if (payload.dateBold !== false) lines.push(`<text em="true"/>`);
    if (payload.prepDateLabel) {
        lines.push(`<text width="2" height="2"/>`);
        lines.push(`<text>${escapeXml(payload.prepDateLabel)}&#10;</text>`);
    }
    // Day of the week right above the date (2026-09-28). Same bold as
    // the date; own width-fit scale so long names never wrap.
    if (payload.prepWeekday) {
        const wd = Math.max(2, Math.min(8, Number(payload.weekdayScale) || Number(payload.dateNumberScale) || 5));
        const wh = Math.max(wd, Math.min(8, Number(payload.weekdayHeightScale) || wd));
        lines.push(`<text width="${wd}" height="${wh}"/>`);
        lines.push(`<text>${escapeXml(payload.prepWeekday)}&#10;</text>`);
    }
    if (payload.prepDateNumber) {
        // Dynamic scale from format config (default 5). Epson supports
        // 1..8 — we clamp to a safe range. Admin can dial up/down via
        // the Label Format editor.
        const dateScale = Math.max(2, Math.min(8, Number(payload.dateNumberScale) || 5));
        lines.push(`<text width="${dateScale}" height="${dateScale}"/>`);
        lines.push(`<text>${escapeXml(payload.prepDateNumber)}&#10;</text>`);
    } else if (payload.prepDateBig) {
        // Back-compat fallback if caller didn't set prepDateNumber.
        lines.push(`<text width="3" height="3"/>`);
        lines.push(`<text>${escapeXml(payload.prepDateBig)}&#10;</text>`);
    }
    if (payload.dateBold !== false) lines.push(`<text em="false"/>`);
    // Time line under the date — admin-scalable (timeScale 1..4,
    // width-fit to the roll) + boldable (timeBold, 2026-07-27; default
    // false — the time always printed plain).
    if (payload.prepTimeBig) {
        const tsCfg = Math.max(1, Math.min(4, Number(payload.timeScale) || 2));
        const tsFit = Math.max(1, Math.min(tsCfg,
            Math.floor(cols / Math.max(1, payload.prepTimeBig.length))));
        if (payload.timeBold) lines.push(`<text em="true"/>`);
        lines.push(`<text width="${tsFit}" height="${tsFit}"/>`);
        lines.push(`<text>${escapeXml(payload.prepTimeBig)}&#10;</text>`);
        if (payload.timeBold) lines.push(`<text em="false"/>`);
    }
    // Divider
    lines.push(`<text width="1" height="1"/>`);
    pushDiv(divEq);

    // ── Item title (admin-scalable) ──────────────────────────
    if (payload.titleLines && payload.titleLines.length > 0) {
        // Epson supports 1..8 (the buildLabelPayload fit logic already
        // shrank the WIDTH to what the roll + item name can hold; height
        // runs to the configured size so long names still read big).
        if (payload.titleBold) lines.push(`<text em="true"/>`);
        lines.push(`<text width="${titleScale}" height="${titleH}"/>`);
        for (const t of payload.titleLines) {
            lines.push(`<text>${escapeXml(t)}&#10;</text>`);
        }
        if (payload.titleBold) lines.push(`<text em="false"/>`);
        if (payload.titleLines2 && payload.titleLines2.length > 0) {
            const t2 = Math.max(1, Math.min(6, Number(payload.title2Scale) || 1));
            // 2026-07-27 "every text editable": translated line boldable.
            if (payload.title2Bold) lines.push(`<text em="true"/>`);
            lines.push(`<text width="${t2}" height="${t2}"/>`);
            for (const t of payload.titleLines2) lines.push(`<text>${escapeXml(t)}&#10;</text>`);
            if (payload.title2Bold) lines.push(`<text em="false"/>`);
        }
        lines.push(`<text width="1" height="1"/>`);
        lines.push(`<text align="left"/>`);
        pushDiv(divDash);
    } else {
        lines.push(`<text align="left"/>`);
    }
    }

    // ── Meta (use-by, by, location) — admin-scalable (metaScale
    // 1..3, per-line width-fit so a long line never hard-wraps). ──
    if (payload.metaLines && payload.metaLines.length > 0) {
        const msCfg = Math.max(1, Math.min(3, Number(payload.metaScale) || 1));
        // 2026-07-27 "every text editable": info lines boldable.
        if (payload.metaBold) lines.push(`<text em="true"/>`);
        for (const m of payload.metaLines) {
            const msFit = Math.max(1, Math.min(msCfg,
                Math.floor(cols / Math.max(1, m.length))));
            if (msFit > 1) lines.push(`<text width="${msFit}" height="${msFit}"/>`);
            lines.push(`<text>${escapeXml(m)}&#10;</text>`);
            if (msFit > 1) lines.push(`<text width="1" height="1"/>`);
        }
        if (payload.metaBold) lines.push(`<text em="false"/>`);
    }
    // ── Giant use-by band (2026-07-26 feature #3) ─────────────
    // Weekday ("THU") for day clocks, discard time ("2:30p") for hour
    // clocks — shelf-scannable without reading the small date line.
    // Scale clamped so the text always fits this roll's columns.
    if (payload.useByBig) {
        // Admin-set ceiling (useByBandScale, default 4); width still
        // auto-fits the roll, and like the title the HEIGHT runs to the
        // configured size so short bands can print truly big.
        const bandCfg = Math.max(2, Math.min(8, Number(payload.useByBandScale) || 4));
        const bandW = Math.max(2, Math.min(bandCfg,
            Math.floor(cols / Math.max(1, payload.useByBig.length))));
        const bandH = Math.max(bandW, bandCfg);
        lines.push(`<text align="center"/>`);
        // 2026-07-27 "every text editable": bandBold (default true —
        // matches the old hardcoded em).
        if (payload.bandBold !== false) lines.push(`<text em="true"/>`);
        lines.push(`<text width="${bandW}" height="${bandH}"/>`);
        lines.push(`<text>${escapeXml(payload.useByBig)}&#10;</text>`);
        if (payload.bandBold !== false) lines.push(`<text em="false"/>`);
        lines.push(`<text width="1" height="1"/>`);
        lines.push(`<text align="left"/>`);
    }
    // 2026-07-27 "every text editable": allergens / ingredients / notes /
    // footer get bold toggles + size scales (1..3). Each scaled line
    // width-auto-fits the roll exactly like the meta lines above, so a
    // long line at scale 3 can never hard-wrap mid-character. Defaults
    // (allergens/footer bold ON, all scales 1) emit byte-identical XML
    // to the old hardcoded output.
    if ((payload.allergens || []).length > 0) {
        pushDiv(divDash);
        const aLine = `ALLERGENS: ${payload.allergens.join(', ')}`;
        const aCfg = Math.max(1, Math.min(3, Number(payload.allergensScale) || 1));
        const aFit = Math.max(1, Math.min(aCfg,
            Math.floor(cols / Math.max(1, aLine.length))));
        if (payload.allergensBold !== false) lines.push(`<text em="true"/>`);
        if (aFit > 1) lines.push(`<text width="${aFit}" height="${aFit}"/>`);
        lines.push(`<text>${escapeXml(aLine)}&#10;</text>`);
        if (aFit > 1) lines.push(`<text width="1" height="1"/>`);
        if (payload.allergensBold !== false) lines.push(`<text em="false"/>`);
    }
    if ((payload.ingredients || []).length > 0) {
        pushDiv(divDash);
        const iCfg = Math.max(1, Math.min(3, Number(payload.ingredientsScale) || 1));
        if (payload.ingredientsBold) lines.push(`<text em="true"/>`);
        for (const ing of payload.ingredients) {
            const iLine = `- ${String(ing).slice(0, 30)}`;
            const iFit = Math.max(1, Math.min(iCfg,
                Math.floor(cols / Math.max(1, iLine.length))));
            if (iFit > 1) lines.push(`<text width="${iFit}" height="${iFit}"/>`);
            lines.push(`<text>${escapeXml(iLine)}&#10;</text>`);
            if (iFit > 1) lines.push(`<text width="1" height="1"/>`);
        }
        if (payload.ingredientsBold) lines.push(`<text em="false"/>`);
    }
    if (payload.notes) {
        pushDiv(divDash);
        const nCfg = Math.max(1, Math.min(3, Number(payload.notesScale) || 1));
        const nFit = Math.max(1, Math.min(nCfg,
            Math.floor(cols / Math.max(1, String(payload.notes).length))));
        if (payload.notesBold) lines.push(`<text em="true"/>`);
        if (nFit > 1) lines.push(`<text width="${nFit}" height="${nFit}"/>`);
        lines.push(`<text>${escapeXml(payload.notes)}&#10;</text>`);
        if (nFit > 1) lines.push(`<text width="1" height="1"/>`);
        if (payload.notesBold) lines.push(`<text em="false"/>`);
    }
    // ── Item description + store address (2026-08-11, bottles) ────
    // Rendered just above the footer: "— Sweet, tangy, garlic-chili
    // classic —" then the printing store's address, both centered.
    if (payload.itemDesc) {
        lines.push(`<text align="center"/>`);
        lines.push(`<text>${escapeXml(`- ${payload.itemDesc} -`)}&#10;</text>`);
        lines.push(`<text align="left"/>`);
    }
    if ((payload.addressLines || []).length > 0) {
        pushDiv(divDash);
        lines.push(`<text align="center"/><text em="true"/>`);
        for (const a of payload.addressLines) {
            lines.push(`<text>${escapeXml(a)}&#10;</text>`);
        }
        lines.push(`<text em="false"/><text align="left"/>`);
    }
    if (payload.footer) {
        pushDiv(divDash);
        lines.push(`<text align="center"/>`);
        const fCfg = Math.max(1, Math.min(3, Number(payload.footerScale) || 1));
        const fFit = Math.max(1, Math.min(fCfg,
            Math.floor(cols / Math.max(1, String(payload.footer).length))));
        if (payload.footerBold !== false) lines.push(`<text em="true"/>`);
        if (fFit > 1) lines.push(`<text width="${fFit}" height="${fFit}"/>`);
        lines.push(`<text>${escapeXml(payload.footer)}&#10;</text>`);
        if (fFit > 1) lines.push(`<text width="1" height="1"/>`);
        if (payload.footerBold !== false) lines.push(`<text em="false"/>`);
    }
    if (payload.frame) lines.push(`<text>${divEq}&#10;</text>`);
    lines.push(`<feed line="1"/>`);
    lines.push(`<cut type="feed"/>`);
    return lines.join('');
}

// Fake-print preview model (Andrew 2026-07-27: "print a fake preview that
// pops up a window so we can see what the print will look like").
// Mirrors renderPrepLabelBody EXACTLY — same blocks, same order, same
// scales — but returns render segments instead of ePOS XML so the
// LabelPrintPreviewModal can draw a to-scale mock label on screen.
// ⚠ KEEP IN SYNC with renderPrepLabelBody above: any block added/moved
// there must be added/moved here, or the preview lies.
export function buildLabelPreviewModel(payload) {
    const cols = Math.max(8, Math.min(64, Number(payload.cols) || 30));
    const divEq = '='.repeat(cols);
    const divDash = '-'.repeat(cols);
    const segs = [];
    const push = (text, { w = 1, h = 1, em = false, center = false, band = false } = {}) =>
        segs.push({ text: String(text), w, h, em, center, ...(band ? { band: true } : {}) });
    const showDiv = payload.showDividers !== false;
    const pushDiv = (d) => { if (showDiv) push(d); };
    const titleScale = Math.max(1, Math.min(8, Number(payload.titleScale) || 2));
    const titleH = Math.max(titleScale, Math.min(8, Number(payload.titleHeightScale) || titleScale));
    const t2 = Math.max(1, Math.min(6, Number(payload.title2Scale) || 1));
    // 2026-07-27 "every text editable" — per-block bold, mirroring the
    // renderer's defaults exactly (date/band/allergens/footer bold ON).
    const dateBold = payload.dateBold !== false;
    const pushTitle2 = () => {
        for (const t of (payload.titleLines2 || [])) {
            push(t, { w: t2, h: t2, em: !!payload.title2Bold, center: true });
        }
    };
    // Brand band — mirrors the renderer block above (KEEP IN SYNC).
    if (payload.brandBand) {
        const bandCols = Math.max(4, Math.floor(cols / 2));
        const label = ` ${payload.brandBand} `.slice(0, bandCols);
        const pad = Math.max(0, bandCols - label.length);
        const left = Math.floor(pad / 2);
        push(' '.repeat(left) + label + ' '.repeat(pad - left),
            { w: 2, h: 2, em: true, center: true, band: true });
    }
    // Framed header (bottles) — mirrors the renderer (KEEP IN SYNC).
    if (payload.frame) push(divEq);
    if (payload.headerText) {
        push(payload.headerText.split('').join(' '), { em: true, center: true });
        if (payload.headerOrnament) push('* * *', { center: true });
    }
    if (payload.layout === 'nameFirst') {
        for (const t of (payload.titleLines || [])) {
            push(t, { w: titleScale, h: titleH, em: true, center: true });
        }
        pushTitle2();
        pushDiv(divEq);
        const dateLine = [payload.prepDateLabel, payload.prepWeekday,
            payload.prepDateNumber || payload.prepDateBig,
            payload.prepTimeBig].filter(Boolean).join(' ');
        if (dateLine) {
            const dsMax = Math.max(1, Math.min(2, Number(payload.dateLineScale) || 2));
            const ds = dateLine.length * dsMax <= cols ? dsMax : 1;
            // No dateBold/timeBold here — matches the renderer (the fused
            // nameFirst date line keeps its fixed plain styling).
            push(dateLine, { w: ds, h: ds, center: true });
        }
        pushDiv(divDash);
    } else {
        if (payload.prepDateLabel) push(payload.prepDateLabel, { w: 2, h: 2, em: dateBold, center: true });
        if (payload.prepWeekday) {
            const wd = Math.max(2, Math.min(8, Number(payload.weekdayScale) || Number(payload.dateNumberScale) || 5));
            const wh = Math.max(wd, Math.min(8, Number(payload.weekdayHeightScale) || wd));
            push(payload.prepWeekday, { w: wd, h: wh, em: dateBold, center: true });
        }
        if (payload.prepDateNumber) {
            const dateScale = Math.max(2, Math.min(8, Number(payload.dateNumberScale) || 5));
            push(payload.prepDateNumber, { w: dateScale, h: dateScale, em: dateBold, center: true });
        } else if (payload.prepDateBig) {
            push(payload.prepDateBig, { w: 3, h: 3, em: dateBold, center: true });
        }
        if (payload.prepTimeBig) {
            const tsCfg = Math.max(1, Math.min(4, Number(payload.timeScale) || 2));
            const tsFit = Math.max(1, Math.min(tsCfg,
                Math.floor(cols / Math.max(1, payload.prepTimeBig.length))));
            push(payload.prepTimeBig, { w: tsFit, h: tsFit, em: !!payload.timeBold, center: true });
        }
        pushDiv(divEq);
        for (const t of (payload.titleLines || [])) {
            push(t, { w: titleScale, h: titleH, em: !!payload.titleBold, center: true });
        }
        pushTitle2();
        if ((payload.titleLines || []).length) pushDiv(divDash);
    }
    {
        const msCfg = Math.max(1, Math.min(3, Number(payload.metaScale) || 1));
        for (const m of (payload.metaLines || [])) {
            const msFit = Math.max(1, Math.min(msCfg,
                Math.floor(cols / Math.max(1, String(m).length))));
            push(m, { w: msFit, h: msFit, em: !!payload.metaBold });
        }
    }
    if (payload.useByBig) {
        const bandCfg = Math.max(2, Math.min(8, Number(payload.useByBandScale) || 4));
        const bandW = Math.max(2, Math.min(bandCfg,
            Math.floor(cols / Math.max(1, payload.useByBig.length))));
        push(payload.useByBig, { w: bandW, h: Math.max(bandW, bandCfg), em: payload.bandBold !== false, center: true });
    }
    // 2026-07-27 "every text editable" — same bold + width-fit scales as
    // the renderer for allergens / ingredients / notes / footer.
    if ((payload.allergens || []).length > 0) {
        pushDiv(divDash);
        const aLine = 'ALLERGENS: ' + payload.allergens.join(', ');
        const aCfg = Math.max(1, Math.min(3, Number(payload.allergensScale) || 1));
        const aFit = Math.max(1, Math.min(aCfg,
            Math.floor(cols / Math.max(1, aLine.length))));
        push(aLine, { w: aFit, h: aFit, em: payload.allergensBold !== false });
    }
    if ((payload.ingredients || []).length > 0) {
        pushDiv(divDash);
        const iCfg = Math.max(1, Math.min(3, Number(payload.ingredientsScale) || 1));
        for (const ing of payload.ingredients) {
            const iLine = '- ' + String(ing).slice(0, 30);
            const iFit = Math.max(1, Math.min(iCfg,
                Math.floor(cols / Math.max(1, iLine.length))));
            push(iLine, { w: iFit, h: iFit, em: !!payload.ingredientsBold });
        }
    }
    if (payload.notes) {
        pushDiv(divDash);
        const nCfg = Math.max(1, Math.min(3, Number(payload.notesScale) || 1));
        const nFit = Math.max(1, Math.min(nCfg,
            Math.floor(cols / Math.max(1, String(payload.notes).length))));
        push(payload.notes, { w: nFit, h: nFit, em: !!payload.notesBold });
    }
    // Item description + store address (bottles) — mirrors the renderer.
    if (payload.itemDesc) push(`- ${payload.itemDesc} -`, { center: true });
    if ((payload.addressLines || []).length > 0) {
        pushDiv(divDash);
        for (const a of payload.addressLines) push(a, { em: true, center: true });
    }
    if (payload.footer) {
        pushDiv(divDash);
        const fCfg = Math.max(1, Math.min(3, Number(payload.footerScale) || 1));
        const fFit = Math.max(1, Math.min(fCfg,
            Math.floor(cols / Math.max(1, String(payload.footer).length))));
        push(payload.footer, { w: fFit, h: fFit, em: payload.footerBold !== false, center: true });
    }
    if (payload.frame) push(divEq);
    return { cols, segs, frame: !!payload.frame };
}

// Public: render N copies of a prep label inside one SOAP envelope.
// Stitching copies inside a single envelope = one HTTP round-trip,
// printer handles N cuts. Same trick the free-text printer uses.
export function renderEposXml(payload, copies = 1) {
    const c = Math.max(1, Math.min(20, Math.floor(Number(copies) || 1)));
    const body = renderPrepLabelBody(payload);
    const stitched = Array.from({ length: c }, () => body).join('');
    return wrapSoapEnvelope(stitched);
}

// Wrap any ePOS-Print body fragment in the SOAP envelope expected by
// the printer's /cgi-bin/epos/service.cgi endpoint. Factored out so
// the prep-label renderer + free-text renderer share the wrapper.
function wrapSoapEnvelope(innerEposPrintBody) {
    return [
        `<?xml version="1.0" encoding="utf-8"?>`,
        `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/">`,
        `<s:Body>`,
        `<epos-print xmlns="http://www.epson-pos.com/schemas/2011/03/epos-print">`,
        innerEposPrintBody,
        `</epos-print>`,
        `</s:Body>`,
        `</s:Envelope>`,
    ].join('');
}

// ── Brother / AirPrint renderer ───────────────────────────────
// Linerless thermal is great for high-volume kitchen labels but
// can lose grip on freezer surfaces. Brother QL-820NWB with DK
// adhesive rolls fills that gap. Instead of speaking the Brother
// raster protocol (binary, browser-hostile, no CORS), we render
// the SAME payload shape as the Epson path into print-ready HTML
// and let the OS print dialog do the routing. The user picks the
// Brother via AirPrint discovery; the OS handles the binary
// translation. One extra tap per print, zero infrastructure.
function escapeHtml(s) {
    return String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

// One prep label as HTML body. Layout mirrors the Epson version
// (PREPPED date HUGE at top, item title, meta, allergens, etc.).
function renderPrepLabelHtmlBody(payload) {
    const allergens = (payload.allergens || []).join(', ');
    const metaHtml = (payload.metaLines || []).map(escapeHtml).join('<br>');
    const titleHtml = (payload.titleLines || []).map(escapeHtml).join('<br>');
    const ingredientsHtml = (payload.ingredients && payload.ingredients.length)
        ? payload.ingredients.map(i => '&bull; ' + escapeHtml(i)).join('<br>')
        : '';
    // 2026-05-20 — Andrew: "lets make the date at the very top in
    // bold and larger". Split into label + number; the date number
    // gets its own .prep-date-number style at much bigger font.
    const dateLabel = payload.prepDateLabel
        ? `<div class="prep-date-label">${escapeHtml(payload.prepDateLabel)}</div>`
        : '';
    const weekdayHtml = payload.prepWeekday
        ? `<div class="prep-weekday">${escapeHtml(payload.prepWeekday)}</div>`
        : '';
    const dateNumber = payload.prepDateNumber
        ? `<div class="prep-date-number">${escapeHtml(payload.prepDateNumber)}</div>`
        : (payload.prepDateBig
            ? `<div class="prep-date">${escapeHtml(payload.prepDateBig)}</div>`
            : '');
    return [
        '<div class="label">',
        dateLabel,
        weekdayHtml,
        dateNumber,
        payload.prepTimeBig ? `<div class="prep-time">${escapeHtml(payload.prepTimeBig)}</div>` : '',
        '<div class="divider"></div>',
        `<div class="title">${titleHtml}</div>`,
        '<div class="divider thin"></div>',
        `<div class="meta">${metaHtml}</div>`,
        allergens ? `<div class="allergens">ALLERGENS: ${escapeHtml(allergens)}</div>` : '',
        ingredientsHtml ? `<div class="ingredients">${ingredientsHtml}</div>` : '',
        payload.notes ? `<div class="notes">${escapeHtml(payload.notes)}</div>` : '',
        `<div class="footer">${escapeHtml(payload.footer || 'DD MAU')}</div>`,
        '</div>',
    ].join('');
}

// Shared "printed at" stamp for free-text labels — one format for the
// Epson XML, Brother HTML/PDF and Brother direct-IPP paths so the
// date toggle prints identically everywhere. e.g. "07/10/26 8:15a".
// Day of the week printed on its own line above the stamp (2026-09-28 —
// "any day stamp i want the day of the week").
export function freeTextWeekday(d = new Date()) {
    return WEEKDAYS_EN_FULL[d.getDay()];
}
export function freeTextDateStamp(d = new Date()) {
    const mo = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const yy = String(d.getFullYear()).slice(-2);
    let h = d.getHours(); const ampm = h >= 12 ? 'p' : 'a';
    h = h % 12 || 12;
    const mi = String(d.getMinutes()).padStart(2, '0');
    return `${mo}/${dd}/${yy} ${h}:${mi}${ampm}`;
}

// Size-key → Brother canvas scale. The UI sends small/normal/large/
// huge (PrintCenter sizeChips). The original map was keyed
// small/medium/large, so 'normal' AND 'huge' silently fell through to
// 1.0 — the size tabs looked dead on the direct-Brother path (Andrew
// 2026-07-10). Numeric sizes pass through for programmatic callers.
export function brotherFreeTextScale(size) {
    const map = { small: 0.7, normal: 1.0, medium: 1.0, large: 1.45, huge: 1.9 };
    if (map[size]) return map[size];
    const n = Number(size);
    return n > 0 ? n : 1.0;
}

// Footer for a free-text label on the direct-Brother path — the SAME rule
// the Epson renderer (renderFreeTextBody) applies: an explicit footer
// prints as given; otherwise "DD MAU" only anchors a label that carries a
// date/name stamp; a plain message gets no footer. 2026-09-23 review: the
// Brother branch passed `footer` through as undefined, so renderLabelCanvas's
// 'DD Mau' default stamped EVERY custom Brother print (and PrintCenter's
// preview, which follows the Epson rule, didn't show it). '' = no footer.
export function freeTextFooter({ footer, stampDate = false, stampSignature = false } = {}) {
    if (footer != null) return String(footer).slice(0, 30);
    return (stampDate || stampSignature) ? 'DD MAU' : '';
}

// One free-text label as HTML body. Honors size/bold/align/stamps
// the same way renderFreeTextBody does for Epson.
function renderFreeTextHtmlBody(freePayload) {
    const sizeClass = ['small', 'normal', 'large', 'huge'].includes(freePayload.size)
        ? freePayload.size : 'normal';
    const align = ['left', 'center', 'right'].includes(freePayload.align)
        ? freePayload.align : 'center';
    const boldClass = freePayload.bold ? ' bold' : '';
    const textLines = String(freePayload.text || '').split(/\r?\n/);
    const bodyLines = textLines.map(t => t
        ? `<div>${escapeHtml(t)}</div>`
        : '<div>&nbsp;</div>').join('');

    const footerLines = [];
    if (freePayload.stampDate) {
        footerLines.push(freeTextWeekday(), freeTextDateStamp());
    }
    if (freePayload.stampSignature && freePayload.signature) {
        footerLines.push(`— ${freePayload.signature}`);
    }
    if (freePayload.footer != null) {
        footerLines.push(String(freePayload.footer).slice(0, 30));
    } else if (footerLines.length > 0) {
        footerLines.push('DD MAU');
    }
    const footerHtml = footerLines.length > 0
        ? `<div class="freetext-footer">${footerLines.map(l => `<div>${escapeHtml(l)}</div>`).join('')}</div>`
        : '';
    return `<div class="freetext ${sizeClass}${boldClass}" style="text-align:${align}">${bodyLines}</div>${footerHtml}`;
}

// Wrap label HTML body(s) in a self-printing HTML document. @page
// size matches the configured DK roll dimensions; typography scales
// proportionally to label width so the layout reads on a 29mm
// address roll just as cleanly as a 102mm shipping roll.
function buildBrotherPrintDoc({ widthMm, heightMm, bodyHtml, copies = 1 }) {
    const w = Math.max(20, Math.min(200, Number(widthMm) || DEFAULT_BROTHER_LABEL_WIDTH_MM));
    const h = Math.max(20, Math.min(300, Number(heightMm) || DEFAULT_BROTHER_LABEL_HEIGHT_MM));
    const c = Math.max(1, Math.min(20, Math.floor(Number(copies) || 1)));
    // Andrew 2026-05-21: "small still doesnt have the staff name on
    // it fix it". Brother small (62 × 25mm) was overflowing once
    // we re-enabled by-name. The default `.prep-date-number` font
    // is 28% of WIDTH = 17mm on 62mm — eats most of a 25mm label
    // before title/meta/by-name even get a chance. Detect short
    // labels (h < 35mm) and emit a `.compact` class on the page
    // that re-scales the typography off label HEIGHT instead.
    const compact = h < 35;
    const pageClass = compact ? 'page compact' : 'page';
    const pages = Array.from({ length: c },
        () => `<section class="${pageClass}">${bodyHtml}</section>`).join('');
    const mm = (x) => `${(Math.max(0, x)).toFixed(2)}mm`;
    return `<!doctype html>
<html><head><meta charset="utf-8"><title>DD Mau Label</title>
<style>
@page { size: ${w}mm ${h}mm; margin: 0; }
* { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
html, body { margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif; color: #000; background: #fff; }
.page { width: ${w}mm; height: ${h}mm; padding: ${mm(Math.min(2, w * 0.04))}; page-break-after: always; overflow: hidden; }
.page.compact { padding: ${mm(Math.min(1.5, w * 0.02))}; }
.page:last-child { page-break-after: auto; }
.label { display: flex; flex-direction: column; height: 100%; gap: ${mm(w * 0.015)}; }
.page.compact .label { gap: ${mm(h * 0.02)}; }
/* 2026-05-20 — Andrew: date BIG at top. Label small ("PREPPED"),
   number HUGE (~28% of label width — covers ~8 chars on 62mm).
   2026-05-21 — short labels (h < 35mm) get .compact overrides
   that size the date + title off HEIGHT so 4 lines (date / title
   / use-by / by-name) all fit on a 25mm-tall Brother small. */
.prep-date-label { font-size: ${mm(w * 0.08)}; font-weight: 700; text-align: center; letter-spacing: 0.5px; text-transform: uppercase; line-height: 1; }
.prep-weekday { font-size: ${mm(w * 0.18)}; font-weight: 900; text-align: center; line-height: 1; white-space: nowrap; }
.prep-date-number { font-size: ${mm(w * 0.28)}; font-weight: 900; text-align: center; letter-spacing: -1px; line-height: 0.95; }
.page.compact .prep-date-number { font-size: ${mm(h * 0.36)}; line-height: 1; }
.prep-date { font-size: ${mm(w * 0.16)}; font-weight: 900; text-align: center; letter-spacing: -0.5px; line-height: 1.05; }
.prep-time { font-size: ${mm(w * 0.10)}; text-align: center; }
.divider { border-top: 1.5px dashed #000; margin: ${mm(w * 0.01)} 0; }
.divider.thin { border-top-style: solid; border-top-width: 0.5px; }
.page.compact .divider, .page.compact .divider.thin { margin: ${mm(h * 0.01)} 0; border-top-width: 0.5px; }
.title { font-size: ${mm(w * 0.09)}; font-weight: 700; text-align: center; line-height: 1.1; }
.page.compact .title { font-size: ${mm(h * 0.18)}; line-height: 1; }
.meta { font-size: ${mm(w * 0.055)}; line-height: 1.25; font-variant-numeric: tabular-nums; }
.page.compact .meta { font-size: ${mm(h * 0.10)}; line-height: 1.15; text-align: center; }
.allergens { font-size: ${mm(w * 0.055)}; font-weight: 700; }
.ingredients { font-size: ${mm(w * 0.05)}; }
.notes { font-size: ${mm(w * 0.05)}; font-style: italic; }
.footer { font-size: ${mm(w * 0.055)}; font-weight: 700; text-align: center; margin-top: auto; padding-top: ${mm(w * 0.01)}; }
/* Hide the trailing "DD MAU" footer on compact labels — every mm
   counts and the brand on the sticker is low-value next to date /
   item / use-by / staff name. */
.page.compact .footer { display: none; }
.freetext { white-space: pre-wrap; word-break: break-word; }
.freetext.small  { font-size: ${mm(w * 0.06)}; }
.freetext.normal { font-size: ${mm(w * 0.10)}; }
.freetext.large  { font-size: ${mm(w * 0.14)}; }
.freetext.huge   { font-size: ${mm(w * 0.18)}; }
.freetext.bold   { font-weight: 800; }
.freetext-footer { margin-top: ${mm(w * 0.02)}; padding-top: ${mm(w * 0.01)}; border-top: 0.5px solid #999; text-align: center; font-size: ${mm(w * 0.045)}; color: #333; }
@media print { html, body { background: #fff !important; } }
</style></head>
<body>${pages}
<script>
(function(){
  function go(){ try { window.focus(); window.print(); } catch(e){} }
  if (document.readyState === 'complete') setTimeout(go, 120);
  else window.addEventListener('load', function(){ setTimeout(go, 120); });
})();
</script></body></html>`;
}

// ── Brother PDF renderer ──────────────────────────────────────
// Andrew 2026-05-21: AirPrint on iOS was ignoring the HTML doc's
// `@page { size: 62mm Hmm; }` rule and defaulting to Letter (8.5×11)
// — the preview showed an 8.5×11 page with the label tiny in a
// corner. Switched the Brother path from "render HTML + window.
// print()" to "render a PDF with the page size baked into the PDF
// MediaBox + open in iframe + window.print()". PDF page size lives
// in the file header, not in CSS, so AirPrint can't reflow it.
//
// pdf-lib is already in deps (used by the onboarding fillable-PDF
// flow). Dynamic-import keeps it out of the main bundle.
async function buildBrotherPrintPdfBlob({ widthMm, heightMm, payload, copies = 1, kind = 'prep' }) {
    const { PDFDocument, StandardFonts } = await import('pdf-lib');
    const w = Math.max(20, Math.min(200, Number(widthMm) || DEFAULT_BROTHER_LABEL_WIDTH_MM));
    const h = Math.max(20, Math.min(300, Number(heightMm) || DEFAULT_BROTHER_LABEL_HEIGHT_MM));
    const c = Math.max(1, Math.min(20, Math.floor(Number(copies) || 1)));
    const mmToPt = (mm) => mm * (72 / 25.4);
    const pageWidth = mmToPt(w);
    const pageHeight = mmToPt(h);
    const compact = h < 35;

    const pdf = await PDFDocument.create();
    const fontBold = await pdf.embedFont(StandardFonts.HelveticaBold);
    const fontReg = await pdf.embedFont(StandardFonts.Helvetica);
    const fontItalic = await pdf.embedFont(StandardFonts.HelveticaOblique);

    for (let i = 0; i < c; i++) {
        const page = pdf.addPage([pageWidth, pageHeight]);
        if (kind === 'freetext') {
            renderFreeTextOnPdfPage(page, payload, { fontBold, fontReg }, w, h, compact);
        } else {
            renderPrepLabelOnPdfPage(page, payload, { fontBold, fontReg, fontItalic }, w, h, compact);
        }
    }

    const bytes = await pdf.save();
    return new Blob([bytes], { type: 'application/pdf' });
}

// Render a prep-label payload onto a single PDF page. Layout
// mirrors the HTML renderer (date HUGE, title, meta, allergens,
// ingredients, notes, footer) so what came out before still comes
// out — just with a properly-sized PDF page instead of an 8.5×11
// page with the label rendered in one corner.
//
// PDF coords are bottom-up (0,0 at bottom-left) — we track a
// "drawing cursor" `y` that starts at the top and decreases as we
// stack lines downward.
function renderPrepLabelOnPdfPage(page, payload, fonts, widthMm, heightMm, compact) {
    const { fontBold, fontReg, fontItalic } = fonts;
    const mmToPt = (mm) => mm * (72 / 25.4);
    const pageW = mmToPt(widthMm);
    const pageH = mmToPt(heightMm);
    const padding = mmToPt(Math.min(2, widthMm * 0.04));
    let y = pageH - padding;

    const drawCentered = (text, font, fontSize) => {
        const tw = font.widthOfTextAtSize(text, fontSize);
        page.drawText(text, {
            x: Math.max(padding, (pageW - tw) / 2),
            y: y - fontSize,
            size: fontSize,
            font,
        });
        y -= fontSize + mmToPt(0.6);
    };
    const drawLeft = (text, font, fontSize) => {
        page.drawText(text, {
            x: padding,
            y: y - fontSize,
            size: fontSize,
            font,
        });
        y -= fontSize + mmToPt(0.5);
    };

    // Date label (PREPPED) — small caps line above the big date.
    if (payload.prepDateLabel) {
        const size = compact ? mmToPt(heightMm * 0.07) : mmToPt(widthMm * 0.08);
        drawCentered(String(payload.prepDateLabel).toUpperCase(), fontBold, size);
    }
    // Day of the week (2026-09-28) — big, right above the date. Sized so
    // the longest name (WEDNESDAY / MIÉRCOLES) fits the label width.
    if (payload.prepWeekday) {
        // Big, but never wider than the label (WEDNESDAY / MIÉRCOLES).
        const want = compact ? mmToPt(heightMm * 0.2) : mmToPt(widthMm * 0.2);
        const fitW = (mmToPt(widthMm) - padding * 2) / Math.max(1, fontBold.widthOfTextAtSize(payload.prepWeekday, 1));
        drawCentered(payload.prepWeekday, fontBold, Math.min(want, fitW));
    }
    // Date number — the HUGE focal element.
    if (payload.prepDateNumber) {
        const size = compact ? mmToPt(heightMm * 0.30) : mmToPt(widthMm * 0.26);
        drawCentered(payload.prepDateNumber, fontBold, size);
    } else if (payload.prepDateBig) {
        const size = compact ? mmToPt(heightMm * 0.22) : mmToPt(widthMm * 0.16);
        drawCentered(payload.prepDateBig, fontBold, size);
    }
    if (payload.prepTimeBig) {
        const size = compact ? mmToPt(heightMm * 0.09) : mmToPt(widthMm * 0.09);
        drawCentered(payload.prepTimeBig, fontReg, size);
    }

    // Divider line — thin dashed-look (pdf-lib draws a solid line;
    // close enough to the HTML dashed style, this just visually
    // separates date from title).
    page.drawLine({
        start: { x: padding, y },
        end: { x: pageW - padding, y },
        thickness: 0.5,
    });
    y -= mmToPt(1.5);

    // Title — item name, centered + bold.
    if (Array.isArray(payload.titleLines) && payload.titleLines.length > 0) {
        const size = compact ? mmToPt(heightMm * 0.17) : mmToPt(widthMm * 0.09);
        for (const line of payload.titleLines) {
            if (!line) continue;
            drawCentered(String(line), fontBold, size);
        }
        y -= mmToPt(0.5);
    }

    // Meta lines — use-by, by, location.
    if (Array.isArray(payload.metaLines) && payload.metaLines.length > 0) {
        const size = compact ? mmToPt(heightMm * 0.09) : mmToPt(widthMm * 0.055);
        for (const line of payload.metaLines) {
            if (!line) continue;
            drawLeft(String(line), fontReg, size);
        }
    }
    // Giant use-by band — weekday ("SAT") for day clocks, discard time for
    // hour clocks. 2026-07-30: this block was missing entirely, so a label
    // printed through the PDF path (Brother / share sheet) came out with NO
    // discard band while the Epson + bridge paths both had one. Sits between
    // the meta lines and allergens, same slot as every other renderer;
    // shrink-to-fit so a long discard time can't run off the label.
    if (payload.useByBig) {
        const band = String(payload.useByBig);
        let size = compact ? mmToPt(heightMm * 0.18) : mmToPt(widthMm * 0.15);
        const maxW = pageW - padding * 2;
        while (size > 6 && fontBold.widthOfTextAtSize(band, size) > maxW) size -= 1;
        y -= mmToPt(0.6);
        drawCentered(band, fontBold, size);
        y -= mmToPt(0.6);
    }
    // Allergens — bold callout.
    if (Array.isArray(payload.allergens) && payload.allergens.length > 0) {
        const size = mmToPt(widthMm * 0.055);
        drawLeft(`ALLERGENS: ${payload.allergens.join(', ')}`, fontBold, size);
    }
    // Ingredients.
    if (Array.isArray(payload.ingredients) && payload.ingredients.length > 0) {
        const size = mmToPt(widthMm * 0.05);
        for (const ing of payload.ingredients) {
            if (!ing) continue;
            drawLeft('• ' + String(ing), fontReg, size);
        }
    }
    // Notes — italic.
    if (payload.notes) {
        const size = mmToPt(widthMm * 0.05);
        drawLeft(String(payload.notes), fontItalic, size);
    }
    // Footer — bottom-anchored, not part of the y cursor. Compact
    // labels hide the brand line to free up vertical space.
    if (!compact && payload.footer) {
        const size = mmToPt(widthMm * 0.055);
        const tw = fontBold.widthOfTextAtSize(payload.footer, size);
        page.drawText(payload.footer, {
            x: (pageW - tw) / 2,
            y: padding,
            size,
            font: fontBold,
        });
    }
}

// Render a free-text payload onto a single PDF page (PrintCenter
// custom prints). Mirrors renderFreeTextHtmlBody: size class
// (small/normal/large/huge), bold, alignment, optional date +
// signature footer.
function renderFreeTextOnPdfPage(page, payload, fonts, widthMm, heightMm /* , compact */) {
    const { fontBold, fontReg } = fonts;
    const mmToPt = (mm) => mm * (72 / 25.4);
    const pageW = mmToPt(widthMm);
    const pageH = mmToPt(heightMm);
    const padding = mmToPt(Math.min(2, widthMm * 0.04));
    let y = pageH - padding;

    const sizeMap = {
        small:  widthMm * 0.06,
        normal: widthMm * 0.10,
        large:  widthMm * 0.14,
        huge:   widthMm * 0.18,
    };
    const fontSize = mmToPt(sizeMap[payload.size] != null ? sizeMap[payload.size] : sizeMap.normal);
    const font = payload.bold ? fontBold : fontReg;
    const align = ['left', 'center', 'right'].includes(payload.align) ? payload.align : 'center';

    const lines = String(payload.text || '').split(/\r?\n/);
    for (const line of lines) {
        const text = line || ' ';
        const tw = font.widthOfTextAtSize(text, fontSize);
        let x = padding;
        if (align === 'center') x = Math.max(padding, (pageW - tw) / 2);
        else if (align === 'right') x = Math.max(padding, pageW - tw - padding);
        page.drawText(text, { x, y: y - fontSize, size: fontSize, font });
        y -= fontSize + mmToPt(0.6);
    }

    // Footer (date stamp / signature / brand) — mirrors the HTML
    // freetext-footer block.
    const footerLines = [];
    if (payload.stampDate) {
        const d = new Date();
        footerLines.push(freeTextWeekday(d));
        const mm = String(d.getMonth() + 1).padStart(2, '0');
        const dd = String(d.getDate()).padStart(2, '0');
        const yy = String(d.getFullYear()).slice(-2);
        let h = d.getHours(); const ampm = h >= 12 ? 'p' : 'a';
        h = h % 12 || 12;
        const mi = String(d.getMinutes()).padStart(2, '0');
        footerLines.push(`${mm}/${dd}/${yy} ${h}:${mi}${ampm}`);
    }
    if (payload.stampSignature && payload.signature) {
        footerLines.push(`— ${payload.signature}`);
    }
    if (payload.footer != null) {
        footerLines.push(String(payload.footer).slice(0, 30));
    } else if (footerLines.length > 0) {
        footerLines.push('DD MAU');
    }
    if (footerLines.length > 0) {
        const footerSize = mmToPt(widthMm * 0.045);
        let fy = padding + footerLines.length * (footerSize + mmToPt(0.5));
        for (const fl of footerLines) {
            const tw = fontReg.widthOfTextAtSize(fl, footerSize);
            page.drawText(fl, {
                x: Math.max(padding, (pageW - tw) / 2),
                y: fy - footerSize,
                size: footerSize,
                font: fontReg,
            });
            fy -= footerSize + mmToPt(0.5);
        }
    }
}

// Brother transport (PDF + iOS share sheet). Andrew 2026-05-21:
// "the proxy is off on the printer, can we just use the ip and
// bridge straight into the printer?" — direct-IP probe revealed
// the DD Mau app is served over HTTPS and the Brother only speaks
// HTTP, so Safari blocks ALL direct requests via mixed-content
// policy. AirPrint preview showed the label on a full Letter page
// because iOS was advertising Letter as the default paper.
//
// Solution: use the Web Share API to push the rendered PDF to the
// iOS share sheet. From the share sheet the user picks:
//   • Brother iPrint&Scan (best — Brother's native protocol,
//     correct paper sizes, no AirPrint involvement)
//   • Or the system Print action (falls back to AirPrint)
//
// One extra tap per print vs. window.print(), but reliable on
// both printers. Falls back to the legacy iframe-then-print path
// when navigator.share() isn't available (desktop browsers,
// older iOS, share-sheet rejected by the user, etc.).
async function sendBrotherPdfViaShareSheet(pdfBlob, fileNameHint = 'DD-Mau-Label.pdf') {
    if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
        try {
            const file = new File([pdfBlob], fileNameHint, { type: 'application/pdf' });
            // canShare check is important — calling share() with
            // unsupported MIME on some browsers throws synchronously.
            const canShareFiles = typeof navigator.canShare === 'function'
                ? navigator.canShare({ files: [file] })
                : true;
            if (canShareFiles) {
                await navigator.share({
                    files: [file],
                    title: 'DD Mau Label',
                });
                return { ok: true, status: 200, responseXml: 'web_share_dispatched' };
            }
        } catch (e) {
            // AbortError = user dismissed the share sheet. That's a
            // legit "no print this time" outcome — return ok:true
            // so the caller doesn't surface a scary toast. Other
            // errors fall through to the iframe fallback.
            if (e && e.name === 'AbortError') {
                // 2026-07-22 (audit M1): a DISMISSED share sheet means the
                // user printed NOTHING — reporting ok:true made the modal
                // toast "✓ Label printed" and close. Surface it as a
                // 'cancelled' failure; the print modal already handles
                // 'cancelled' silently (no scary error toast).
                return { ok: false, error: 'cancelled', responseXml: 'share_dismissed' };
            }
            console.warn('navigator.share failed, falling back to iframe:', e);
            // fall through to iframe fallback below
        }
    }
    // Fallback: legacy iframe-then-print path. Useful on desktop
    // browsers (which don't support Web Share API with files) and
    // as a safety net if share() is unavailable. Same code as the
    // previous PDF-iframe path.
    return sendBrotherPdfToBrowserPrintDialog(pdfBlob);
}

// Brother transport (PDF path). Same iframe-then-print pattern as
// the HTML path, but uses a blob: URL pointing at a PDF instead of
// writing HTML inline. The PDF carries explicit page dimensions in
// its MediaBox so iOS AirPrint can't reflow it to letter.
async function sendBrotherPdfToBrowserPrintDialog(pdfBlob) {
    if (typeof document === 'undefined') {
        return { ok: false, status: 0, responseXml: 'no_document' };
    }
    return new Promise((resolve) => {
        const url = URL.createObjectURL(pdfBlob);
        const iframe = document.createElement('iframe');
        iframe.setAttribute('aria-hidden', 'true');
        iframe.style.position = 'fixed';
        iframe.style.right = '0';
        iframe.style.bottom = '0';
        iframe.style.width = '0';
        iframe.style.height = '0';
        iframe.style.border = '0';
        iframe.style.opacity = '0';
        iframe.style.pointerEvents = 'none';
        document.body.appendChild(iframe);

        let resolved = false;
        const finish = (result) => {
            if (resolved) return;
            resolved = true;
            // Hold the iframe + blob URL for 90 s so the OS print
            // dialog has time to read the document. Print dialogs
            // are opaque to JS — we can't be told when they close.
            setTimeout(() => {
                try { iframe.remove(); } catch {}
                try { URL.revokeObjectURL(url); } catch {}
            }, 90_000);
            resolve(result);
        };

        iframe.onload = () => {
            // Give the embedded PDF viewer a moment to lay out
            // before triggering print. Mobile Safari especially
            // needs ~200-400ms here.
            setTimeout(() => {
                try {
                    iframe.contentWindow.focus();
                    iframe.contentWindow.print();
                    finish({ ok: true, status: 200, responseXml: 'browser_print_dialog_pdf' });
                } catch (e) {
                    console.warn('PDF iframe print failed:', e);
                    finish({ ok: false, status: 0, responseXml: 'pdf_print_failed' });
                }
            }, 350);
        };
        iframe.onerror = () => {
            finish({ ok: false, status: 0, responseXml: 'pdf_iframe_error' });
        };

        try {
            iframe.src = url;
        } catch (e) {
            console.warn('PDF iframe src failed:', e);
            finish({ ok: false, status: 0, responseXml: 'pdf_iframe_src_failed' });
        }

        // Hard-stop in case the iframe never fires onload (rare,
        // but happens if the browser can't decode the blob).
        setTimeout(() => {
            finish({ ok: false, status: 0, responseXml: 'pdf_iframe_timeout' });
        }, 30_000);
    });
}

// Brother transport. Render the label HTML inside a hidden iframe
// and trigger window.print(). User picks the Brother via AirPrint
// in the system dialog. We can't read the result (print dialog is
// opaque to JS) — we treat "iframe wrote successfully" as ok.
//
// Must be called from a user gesture (button click), because some
// browsers block window.print() outside of one. All our call sites
// are click-handlers so this is fine.
//
// Kept for non-Brother paths / future debugging; the live Brother
// path now uses sendBrotherPdfToBrowserPrintDialog above.
// eslint-disable-next-line no-unused-vars
async function sendToBrowserPrintDialog(htmlString) {
    if (typeof document === 'undefined') {
        return { ok: false, status: 0, responseXml: 'no_document' };
    }
    return new Promise((resolve) => {
        const iframe = document.createElement('iframe');
        iframe.setAttribute('aria-hidden', 'true');
        iframe.style.position = 'fixed';
        iframe.style.right = '0';
        iframe.style.bottom = '0';
        iframe.style.width = '0';
        iframe.style.height = '0';
        iframe.style.border = '0';
        iframe.style.opacity = '0';
        iframe.style.pointerEvents = 'none';
        document.body.appendChild(iframe);
        let resolved = false;
        const finish = (result) => {
            if (resolved) return;
            resolved = true;
            // Keep iframe around long enough for the OS print dialog
            // to grab the document, then clean up. 90s = plenty of
            // time for a user to pick a printer and confirm.
            setTimeout(() => { try { document.body.removeChild(iframe); } catch {} }, 90_000);
            resolve(result);
        };
        try {
            const innerDoc = iframe.contentWindow.document;
            innerDoc.open();
            innerDoc.write(htmlString);
            innerDoc.close();
            // The embedded <script> calls print() once the document
            // is loaded. Give it a moment to fire before we resolve.
            setTimeout(() => finish({ ok: true, status: 200, responseXml: 'browser_print_dialog' }), 350);
        } catch (e) {
            console.warn('browser print dialog failed:', e);
            try { document.body.removeChild(iframe); } catch {}
            finish({ ok: false, status: 0, responseXml: 'iframe_write_failed' });
        }
    });
}

// ── Free-text "Print Center" renderer ─────────────────────────
// Andrew 2026-05-20 — Word-style mini print app. Builds an ePOS-
// Print body for arbitrary multi-line text with optional global
// size / bold / alignment. Each call adds one cut, but the caller
// can stitch N copies into a single envelope via renderFreeTextXml
// with `copies > 1` to print multiple identical labels in one
// network round trip.
//
// freePayload shape:
//   { text:    string            — multi-line; \n delimits lines
//     size:    'small'|'normal'|'large'|'huge'
//     bold:    boolean
//     align:   'left'|'center'|'right'
//     copies:  number 1..20
//     stampDate: boolean         — appends MM/DD/YY footer line
//     stampSignature: boolean    — appends "— <name>" footer line
//     signature: string          — name to use if stampSignature
//     footer:  string?           — overrides the "DD MAU" stamp
//   }
const SIZE_DIM = Object.freeze({
    small:  { width: 1, height: 1 },
    normal: { width: 2, height: 2 },
    large:  { width: 3, height: 3 },
    huge:   { width: 4, height: 4 },
});
function sizeDim(size) {
    return SIZE_DIM[size] || SIZE_DIM.normal;
}

// Build the inner ePOS body for a SINGLE label (no envelope, no
// top-level cut sequencing). renderFreeTextXml wraps this N times.
function renderFreeTextBody(freePayload) {
    const lines = [];
    // Optional left-margin nudge (same per-printer offset as prep labels).
    const lm = eposLeftMarginCmd(freePayload._leftOffsetDots);
    if (lm) lines.push(lm);
    const dim = sizeDim(freePayload.size);
    const align = ['left', 'center', 'right'].includes(freePayload.align)
        ? freePayload.align : 'center';

    // Split user text on newlines + trim trailing whitespace. Empty
    // lines render as feed gaps — useful for spacing.
    const rawText = String(freePayload.text || '');
    const textLines = rawText.split(/\r?\n/).map(l => l.slice(0, 80));

    // Andrew 2026-06-25 — "the custom sticker font size isn't working." The old
    // code SHRANK the magnification until the longest whole LINE fit on one
    // line, so huge/large/normal all collapsed to the same fitted size for any
    // multi-word text — the size picker looked broken. Now we HONOR the chosen
    // size and WORD-WRAP long lines instead, only shrinking when a single WORD
    // is too wide to fit at that size (otherwise it would overflow / get cut).
    const cols = paperColumns(freePayload.paperWidthMm);
    const longestWord = textLines.reduce(
        (m, l) => Math.max(m, l.split(/\s+/).reduce((w, t) => Math.max(w, t.length), 0)), 1);
    let width = dim.width;
    while (width > 1 && longestWord * width > cols) width--;
    const height = Math.min(dim.height, width);
    // Max characters that fit on one line at the (possibly word-clamped) size,
    // then wrap each user line to that width so the font stays the chosen size.
    const maxChars = Math.max(1, Math.floor(cols / width));
    const wrapped = textLines.flatMap(l => (l ? wrapWords(l, maxChars) : ['']));

    lines.push(`<text align="${align}"/>`);
    lines.push(`<text width="${width}" height="${height}"/>`);
    if (freePayload.bold) lines.push(`<text em="true"/>`);
    for (const t of wrapped) {
        // Empty lines become a small feed so vertical spacing is
        // preserved without a blank `<text>` (which the printer
        // sometimes collapses).
        if (!t) {
            lines.push(`<feed line="1"/>`);
        } else {
            lines.push(`<text>${escapeXml(t)}&#10;</text>`);
        }
    }
    if (freePayload.bold) lines.push(`<text em="false"/>`);

    // Optional auto-footer block — small text below the body so it
    // doesn't dwarf the user's content.
    const footerLines = [];
    if (freePayload.stampDate) {
        footerLines.push(freeTextWeekday(), freeTextDateStamp());
    }
    if (freePayload.stampSignature && freePayload.signature) {
        footerLines.push(`— ${freePayload.signature}`);
    }
    if (freePayload.footer != null) {
        footerLines.push(String(freePayload.footer).slice(0, 30));
    } else if (footerLines.length > 0 || freePayload.stampDate || freePayload.stampSignature) {
        // Default footer if any stamp is present, just to anchor the label.
        footerLines.push('DD MAU');
    }
    if (footerLines.length > 0) {
        // Reset to small + center for the stamp block, regardless of
        // user formatting choices for the body.
        lines.push(`<text width="1" height="1"/>`);
        lines.push(`<text align="center"/>`);
        lines.push(`<feed line="1"/>`);
        for (const f of footerLines) {
            lines.push(`<text>${escapeXml(f)}&#10;</text>`);
        }
    }
    lines.push(`<feed line="1"/>`);
    lines.push(`<cut type="feed"/>`);
    return lines.join('');
}

// ── Recipe ingredients print ──────────────────────────────────
// Andrew 2026-06-12: "lets add feature were we can print the recipes.
// when we print a recipes i just want just the ingredients and it
// needs to reflect the multiplier. if they do x3, i only want to see
// 3 can oyster, 12 cup soy sauce."
// The caller (Recipes.jsx) passes ingredient lines ALREADY SCALED by
// the on-screen multiplier (same scaleIngredient the cook is looking
// at) — what prints is exactly what they see. Layout:
//
//   ┌──────────────────────────┐
//   │    STRING BEAN SAUCE     │  ← bold, 2× when it fits the roll
//   │        3x batch          │  ← only when multiplier ≠ 1
//   │ ------------------------ │
//   │ 3 can oyster sauce       │
//   │ 12 cup soy sauce         │
//   │ ------------------------ │
//   │   06/12/26 3:41p — Andy  │
//   └──────────────────────────┘
function renderRecipeIngredientsBody({ title, multLabel, lines, cols, byName }) {
    const out = [];
    const divDash = '-'.repeat(cols);
    const titleStr = String(title || 'Recipe').toUpperCase();
    // 2× title when every wrapped line fits the roll at that size.
    const tScale = titleStr.length * 2 <= cols * 2 && cols >= 16 ? 2 : 1;
    out.push(`<text align="center"/>`);
    out.push(`<text em="true"/>`);
    out.push(`<text width="${tScale}" height="${tScale}"/>`);
    for (const ln of wrapWords(titleStr, Math.max(6, Math.floor(cols / tScale)))) {
        out.push(`<text>${escapeXml(ln)}&#10;</text>`);
    }
    if (multLabel) {
        out.push(`<text width="2" height="2"/>`);
        out.push(`<text>${escapeXml(multLabel)}&#10;</text>`);
    }
    out.push(`<text em="false"/>`);
    out.push(`<text width="1" height="1"/>`);
    out.push(`<text align="left"/>`);
    out.push(`<text>${divDash}&#10;</text>`);
    for (const ing of lines) {
        for (const ln of wrapWords(ing, cols)) {
            out.push(`<text>${escapeXml(ln)}&#10;</text>`);
        }
    }
    out.push(`<text>${divDash}&#10;</text>`);
    // Small when/who stamp so a batch sheet on the counter is traceable.
    const d = new Date();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const yy = String(d.getFullYear()).slice(-2);
    let h = d.getHours(); const ampm = h >= 12 ? 'p' : 'a';
    h = h % 12 || 12;
    const mi = String(d.getMinutes()).padStart(2, '0');
    const stamp = `${mm}/${dd}/${yy} ${h}:${mi}${ampm}${byName ? ` — ${String(byName).slice(0, 20)}` : ''}`;
    out.push(`<text align="center"/>`);
    out.push(`<text>${escapeXml(stamp)}&#10;</text>`);
    out.push(`<feed line="1"/>`);
    out.push(`<cut type="feed"/>`);
    return out.join('');
}

export async function printRecipeIngredients({
    location, slot = DEFAULT_PRINTER_SLOT,
    title, lines = [], multiplier = 1, byName, copies = 1,
}) {
    if (TEST_MODE) return testModePrintSkipped();
    try {
        const printer = await getPrinterConfigFast(location, slot);
        if (!printer) return { ok: false, error: 'no_printer_configured' };
        const type = printer.type || DEFAULT_PRINTER_TYPE;
        if (type !== PRINTER_TYPES.BROTHER_QL && !printer.ip) {
            return { ok: false, error: 'no_printer_configured' };
        }
        if (printer.enabled === false) return { ok: false, error: 'printer_disabled' };
        const clean = (lines || []).map(l => String(l || '').trim()).filter(Boolean);
        if (clean.length === 0) return { ok: false, error: 'empty_text' };
        const c = Math.max(1, Math.min(20, Math.floor(Number(copies) || 1)));
        const multLabel = multiplier && multiplier !== 1 ? `${multiplier}x batch` : '';

        if (type === PRINTER_TYPES.BROTHER_QL) {
            // Brother slots ride the existing free-text path (bridge →
            // PDF/share-sheet fallback) with the same composed content.
            const text = [String(title || 'Recipe').toUpperCase(), multLabel, '', ...clean]
                .filter((s, i) => s !== '' || i === 2).join('\n');
            return await printFreeText({
                location, slot, text,
                size: 'small', bold: false, align: 'left',
                copies: c, stampDate: true,
                stampSignature: !!byName, signature: byName,
                byName,
            });
        }

        // Epson path — run through the same per-device serialization chain
        // every other Epson print uses (printFreeText / printPrepLabel), so
        // a fast second tap can't interleave envelopes and pendingPrintCount()
        // sees this job too (2026-08 audit P3: this path bypassed both). The
        // Brother branch above returns printFreeText, which serializes ITSELF
        // — wrapping this whole function instead would nest serializePrint
        // inside the running chain and deadlock it.
        return await serializePrint(async () => {
            const cols = paperColumns(printer.paperWidthMm);
            const body = renderRecipeIngredientsBody({ title, multLabel, lines: clean, cols, byName });
            const xml = wrapSoapEnvelope(Array.from({ length: c }, () => body).join(''));
            const res = await sendToPrinter(printer, xml, {
                kind: 'label', source: 'recipe_ingredients',
                title: String(title || 'Recipe').slice(0, 80), byName, copies: c,
            });
            recordAudit({
                action: 'print.recipe_ingredients',
                actorName: byName || 'unknown',
                targetType: 'recipe',
                targetId: String(title || 'unknown').slice(0, 80),
                details: { location, slot, multiplier, lineCount: clean.length, copies: c, printerOk: res.ok },
            });
            return res.ok ? { ok: true } : { ok: false, error: 'printer_rejected' };
        });
    } catch (e) {
        console.warn('printRecipeIngredients failed:', e);
        return { ok: false, error: e?.message || 'print_failed' };
    }
}

// ── Fried Rice Rice batch stickers (2026-11-03) ─────────────────────
// Rows come from riceSticker.js, not the Label Format. Follows the
// printRecipeIngredients path, with two differences that matter here:
//   • a left margin. Many rice lines are exactly 21 columns, so the store's
//     saved offset is capped to what the 40 mm roll has spare (about 3.5 mm)
//     or those lines would wrap.
//   • a timeout stays a timeout. A timed-out job often DID print, so the
//     screen has to say "check whether a sticker came out", not "check the
//     paper". Nothing here ever re-sends a job.
const RICE_40MM_SLACK_DOTS = 28;
export function riceStickerLeftDots(printer) {
    const dots = Math.max(0, Math.min(160, Math.round((Number(printer?.leftOffsetMm) || 0) * 8)));
    return paperColumns(printer?.paperWidthMm) <= 21 ? Math.min(dots, RICE_40MM_SLACK_DOTS) : dots;
}

function renderRiceStickerBody(rows, leftDots) {
    const out = [];
    const lm = eposLeftMarginCmd(leftDots);
    if (lm) out.push(lm);
    // Every row is already padded to its full width, so centering each one
    // keeps the block square on any roll wider than 40 mm.
    out.push(`<text align="center"/>`);
    for (const r of rows) {
        out.push(`<text reverse="${r.reverse ? 'true' : 'false'}"/><text em="${r.bold ? 'true' : 'false'}"/>`);
        out.push(`<text width="${r.width}" height="${r.height}"/>`);
        out.push(`<text>${escapeXml(r.text)}&#10;</text>`);
    }
    out.push(`<text reverse="false"/><text em="false"/><text width="1" height="1"/>`);
    out.push(`<feed line="1"/>`);
    out.push(`<cut type="feed"/>`);
    return out.join('');
}

export function renderRiceStickerXml(rows, { copies = 1, leftDots = 0 } = {}) {
    const body = renderRiceStickerBody(rows, leftDots);
    return wrapSoapEnvelope(Array.from({ length: copies }, () => body).join(''));
}

// iOS reports a job POST that ran out of time as its own native message, not
// as 'printer timeout'. Same meaning to the cook, so it gets the same code.
export function printErrorCode(e) {
    const msg = String(e?.message || e || '');
    if (e?.name === 'AbortError' || /time[d\s-]*out/i.test(msg)) return 'printer timeout';
    return msg || 'print_failed';
}

export async function printRiceLabel({
    location, slot = DEFAULT_PRINTER_SLOT, rows = [], copies = 1, byName, title = 'Fried Rice Rice',
}) {
    if (TEST_MODE) return testModePrintSkipped();
    try {
        if (!rows.length) return { ok: false, error: 'empty_text' };
        const printer = await getPrinterConfigFast(location, slot);
        if (!printer) return { ok: false, error: 'no_printer_configured' };
        if (printer.enabled === false) return { ok: false, error: 'printer_disabled' };
        const type = printer.type || DEFAULT_PRINTER_TYPE;
        const c = Math.max(1, Math.min(20, Math.floor(Number(copies) || 1)));
        const audit = (printerOk, transport) => recordAudit({
            action: 'print.rice_sticker',
            actorName: byName || 'unknown',
            targetType: 'rice_batch',
            targetId: String(title).slice(0, 80),
            details: { location, slot, copies: c, printerOk, transport },
        });

        // A store set up with a Brother and no Epson prints there: direct IPP
        // with the same rows, labeled, never padded. Each copy is its own job
        // and is sent once.
        if ((type === PRINTER_TYPES.BROTHER_QL || !printer.ip) && printer.brotherIp) {
            return await serializePrint(async () => {
                const startedAt = Date.now();
                const r = await printBrotherDirect({
                    ip: printer.brotherIp,
                    lines: riceStickerBrotherLines(rows),
                    // '' (not undefined) or the canvas prints its 'DD Mau' default.
                    footer: '',
                    copies: c,
                    rightShift: printer.brotherRightShift,
                    jobName: String(title).slice(0, 40),
                });
                const res = r.ok ? { ok: true, status: r.status || 200, via: 'brother_ipp' } : { ok: false, status: r.status || 0, error: r.error, detail: r.message };
                logBrotherDirectAttempt({
                    printer,
                    meta: { kind: 'label', source: 'ricelog', title: String(title).slice(0, 80), byName, copies: c, location, slot },
                    res, durationMs: Date.now() - startedAt,
                });
                audit(res.ok, 'brother_ipp_direct');
                if (res.ok) return { ok: true };
                return {
                    ok: false,
                    error: res.error === 'printer timeout' ? 'printer timeout' : (res.error || 'printer_rejected'),
                    // Each copy is its own job, so a later copy failing means
                    // the earlier ones came out.
                    ...(r.copyFailed > 1 ? { copyFailed: r.copyFailed } : {}),
                };
            });
        }
        // Legacy Brother slot with no IP: free-text path, which serializes
        // itself (wrapping it here would deadlock the chain).
        if (type === PRINTER_TYPES.BROTHER_QL) {
            return await printFreeText({
                location, slot,
                text: riceStickerBrotherLines(rows).map((l) => l.text).join('\n'),
                size: 'small', bold: false, align: 'center',
                copies: c, byName,
            });
        }
        if (!printer.ip) return { ok: false, error: 'no_printer_configured' };

        return await serializePrint(async () => {
            const xml = renderRiceStickerXml(rows, { copies: c, leftDots: riceStickerLeftDots(printer) });
            let res;
            try {
                res = await sendToPrinter(printer, xml, {
                    kind: 'label', source: 'ricelog', title: String(title).slice(0, 80), byName, copies: c,
                });
            } catch (e) {
                // In the app the probe has already passed by the time the job
                // POST can throw, so the job may have reached the printer ('The
                // network connection was lost.'). postIpp reads the Brother the
                // same way. A reply from the printer is still a real answer.
                if (Capacitor.isNativePlatform() && !/^printer responded/.test(String(e?.message))) {
                    audit(false, 'epson_epos');
                    return { ok: false, error: 'printer timeout' };
                }
                throw e;
            }
            audit(res.ok, 'epson_epos');
            if (res.ok) return { ok: true };
            // The printer can report its own timeout in a 200 reply. Nobody knows
            // whether that job printed, so the cook is told to check, not to
            // look at the paper. This path only: sendToPrinter stays as it is.
            return { ok: false, error: /\bcode\s*=\s*"[^"]*time\s*out[^"]*"/i.test(res.responseXml || '') ? 'printer timeout' : 'printer_rejected' };
        });
    } catch (e) {
        console.warn('printRiceLabel failed:', e);
        return { ok: false, error: printErrorCode(e) };
    }
}

export function renderFreeTextXml(freePayload) {
    const copies = Math.max(1, Math.min(20, Math.floor(Number(freePayload.copies) || 1)));
    // Stitch N copies inside the same envelope = one HTTP round-trip,
    // printer handles N cuts sequentially. Significantly faster than
    // POSTing N separate envelopes for a stack of identical labels.
    const oneBody = renderFreeTextBody(freePayload);
    const stitched = Array.from({ length: copies }, () => oneBody).join('');
    return wrapSoapEnvelope(stitched);
}

// ── Per-device print serialization (2026-07-23) ─────────────────────
// The print modals now hand jobs off OPTIMISTICALLY (they stop awaiting
// the printer's reply after ~450ms), so a fast second tap can arrive
// while the previous job is still printing. The Brother QL DROPS a job
// that lands mid-print, and interleaved Epson envelopes risk out-of-
// order labels — so every outbound print from THIS device runs through
// one chain: next job starts only after the previous one settles.
// (Cross-device concurrency is unchanged — the printers already handle
// one job per device at a time fine.)
let _printChain = Promise.resolve();
// Count of print jobs accepted but not yet settled (queued + in flight).
// The modal checks this before sending: a re-tap while a job is still
// working gets an explicit "still sending — print again too?" confirm
// instead of silently queuing a second batch that surprises the cook when
// the printer wakes (2026-07-26 audit finding 1). Read-only export — the
// queue itself must never drop or retry a job.
let _pendingPrints = 0;
export function pendingPrintCount() { return _pendingPrints; }
// App updates (deploy broadcast / OTA) check this global before reloading,
// so an update can never kill a sticker that's still waiting in line.
const _queueListeners = new Set();
const _queuedTitles = [];   // item names waiting in / going through this phone's line
function _publishPending() {
    try { globalThis.__ddmauPrintsPending = _pendingPrints; } catch { /* non-browser */ }
    for (const fn of _queueListeners) { try { fn(_pendingPrints); } catch { /* listener */ } }
}
// Live count of stickers still in this phone's print line (for the
// "🖨 Sending…" pill). Returns an unsubscribe.
export function subscribePrintQueue(fn) {
    _queueListeners.add(fn);
    try { fn(_pendingPrints); } catch { /* listener */ }
    return () => { _queueListeners.delete(fn); };
}
// Is a print of THIS item still in the line? (the modal only asks
// "print again?" for the same sticker — a different one just queues).
export function isItemPrintPending(title) {
    const k = String(title || '').trim().toLowerCase();
    return !!k && _queuedTitles.includes(k);
}
function _printTitle(kind, args) {
    return kind === 'label'
        ? String(args?.recipe?.titleEn || args?.recipe?.title || 'Sticker')
        : String(args?.text || 'Custom print').split('\n')[0];
}
function serializePrint(fn, outboxEntry = null, title = '') {
    _pendingPrints++;
    const titleKey = String(title || outboxEntry?.title || '').trim().toLowerCase();
    _queuedTitles.push(titleKey);
    _publishPending();
    if (outboxEntry) outboxAdd(outboxEntry);
    const start = () => {
        if (outboxEntry) outboxMark(outboxEntry.id, 'sending');
        return fn();
    };
    const run = _printChain.then(start, start).finally(() => {
        _pendingPrints = Math.max(0, _pendingPrints - 1);
        const qi = _queuedTitles.indexOf(titleKey);
        if (qi >= 0) _queuedTitles.splice(qi, 1);
        _publishPending();
        if (outboxEntry) outboxRemove(outboxEntry.id);
    });
    _printChain = run.then(() => {}, () => {});
    return run;
}

// ── Print outbox (2026-12-22) ───────────────────────────────────────
// Andrew: "is there a print line that cant be disturbed even if you close
// the app? once it sends its sent". Once a job reaches the printer it IS
// safe — the Epson holds the whole batch and prints it even if the phone
// walks away. The gap was jobs still WAITING in this phone's line (behind a
// slow 10-copy batch) when the app is closed, killed or updated: they
// vanished silently. Every queued job is now mirrored to localStorage and
// cleared when it settles. Anything left over from an earlier app session
// is offered back on the Stickers page ("didn't print — Print again?"),
// never re-sent automatically (it might have printed: double-print rule).
const OUTBOX_KEY = 'ddmau:printOutbox';
const OUTBOX_SESSION = Math.random().toString(36).slice(2, 10);
const OUTBOX_MAX_AGE_MS = 12 * 60 * 60 * 1000;
function _readOutbox() {
    try {
        const a = JSON.parse(localStorage.getItem(OUTBOX_KEY) || '[]');
        return Array.isArray(a) ? a.filter(e => e && typeof e === 'object') : [];
    } catch { return []; }
}
function _writeOutbox(a) {
    try { localStorage.setItem(OUTBOX_KEY, JSON.stringify(a.slice(-20))); } catch { /* quota / private mode */ }
}
function outboxAdd(entry) { _writeOutbox([..._readOutbox().filter(e => e.id !== entry.id), entry]); }
function outboxMark(id, state) { _writeOutbox(_readOutbox().map(e => (e.id === id ? { ...e, state } : e))); }
function outboxRemove(id) { _writeOutbox(_readOutbox().filter(e => e.id !== id)); }
// JSON round-trip drops functions (shouldAbort) and turns Dates into ISO
// strings; revived on reprint.
function _outboxEntry(kind, args) {
    let safe = null;
    try { safe = JSON.parse(JSON.stringify(args || {})); } catch { return null; }
    const title = _printTitle(kind, args);
    return {
        id: `${OUTBOX_SESSION}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        session: OUTBOX_SESSION, kind, title: title.slice(0, 60),
        copies: Math.max(1, Math.floor(Number(args?.copies) || 1)),
        at: Date.now(), state: 'queued', args: safe,
    };
}
// Jobs an EARLIER app session left unfinished (this session's live queue is
// never returned). Removes what it returns; drops anything older than 12h.
export function takeInterruptedPrints(now = Date.now()) {
    // 🧪 Test mode prints nothing — don't use up a real "didn't finish"
    // banner it can't reprint.
    if (TEST_MODE) return [];
    const all = _readOutbox();
    const mine = all.filter(e => e && e.session === OUTBOX_SESSION);
    const left = all.filter(e => e && e.session !== OUTBOX_SESSION && now - (Number(e.at) || 0) < OUTBOX_MAX_AGE_MS);
    if (left.length || mine.length !== all.length) _writeOutbox(mine);
    return left.map(({ id, kind, title, copies, at, state, args }) => ({ id, kind, title, copies, at, state, args }));
}
export function reprintInterrupted(entry) {
    const args = { ...(entry?.args || {}) };
    if (entry?.kind === 'label') {
        if (typeof args.prepDate === 'string') args.prepDate = new Date(args.prepDate);
        return printPrepLabel(args);
    }
    return printFreeText(args);
}

// Convenience wrapper — like printPrepLabel but for free-text. The
// audit row captures a preview of the text body (first 80 chars) so
// admins can see what was printed without full content (privacy +
// log volume).
export function printFreeText(args) {
    if (TEST_MODE) return Promise.resolve(testModePrintSkipped());
    return serializePrint(() => _printFreeTextImpl(args), _outboxEntry('free', args), _printTitle('free', args));
}
async function _printFreeTextImpl({
    location, slot = DEFAULT_PRINTER_SLOT,
    text, size, bold, align, copies = 1,
    stampDate = false, stampSignature = false, signature, footer,
    byName,
    presetId = DEFAULT_LABEL_SIZE_PRESET,
    // Per-print Brother toggle (same as printPrepLabel). Default off → Epson.
    useBrother = false,
}) {
    try {
        const printer = await getPrinterConfigFast(location, slot);
        if (!printer) return { ok: false, error: 'no_printer_configured' };
        const type = printer.type || DEFAULT_PRINTER_TYPE;
        // Epson needs a reachable IP. Brother goes through the OS
        // print dialog (AirPrint), so it works even with no IP.
        if (type !== PRINTER_TYPES.BROTHER_QL && !printer.ip) {
            return { ok: false, error: 'no_printer_configured' };
        }
        if (printer.enabled === false) {
            return { ok: false, error: 'printer_disabled' };
        }
        const trimmed = String(text || '').trim();
        if (!trimmed) return { ok: false, error: 'empty_text' };
        if (trimmed.length > 2000) {
            return { ok: false, error: 'text_too_long' };
        }
        const c = Math.max(1, Math.min(20, Math.floor(Number(copies) || 1)));
        const freePayload = {
            text: trimmed, size, bold, align,
            copies: c, stampDate, stampSignature, signature, footer,
            paperWidthMm: printer.paperWidthMm,
            _leftOffsetDots: Math.max(0, Math.min(160, Math.round((Number(printer.leftOffsetMm) || 0) * 8))),
        };
        // Resolve preset dimensions for Brother @page sizing. Free-
        // text printing doesn't go through buildLabelPayload so we
        // pull the preset directly here. Pick the right preset list
        // based on the printer's type so Epson gets 80mm dims and
        // Brother gets 62mm dims.
        const presetDims = getLabelSizePresets(type).find(p => p.id === presetId);

        let res;
        let transport = null;
        // Per-print Brother override — prints THIS custom sticker straight to the
        // Brother over Wi-Fi (direct IPP/Apple-Raster), independent of the slot
        // type. Epson + legacy-Brother branches below are unchanged.
        if (useBrother && printer.brotherIp) {
            const sizeScale = brotherFreeTextScale(size);
            const lines = trimmed.split(/\r?\n/).map((t) => ({ text: t, scale: sizeScale, bold: !!bold }));
            // Date/time + name stamps — same content as the Epson +
            // AirPrint paths. This branch shipped without them, so the
            // PrintCenter toggles printed nothing on the direct-Brother
            // path (Andrew 2026-07-10). Rendered smaller + non-bold so
            // they read as a footer, not part of the message.
            if (stampDate) {
                lines.push({ text: freeTextWeekday(), scale: 0.55, bold: true });
                lines.push({ text: freeTextDateStamp(), scale: 0.55, bold: false });
            }
            if (stampSignature && signature) {
                lines.push({ text: `— ${signature}`, scale: 0.55, bold: false });
            }
            const startedAt = Date.now();
            const r = await printBrotherDirect({
                ip: printer.brotherIp,
                lines,
                // Epson parity (see freeTextFooter) — never undefined, or
                // renderLabelCanvas falls back to its 'DD Mau' default.
                footer: freeTextFooter({ footer, stampDate, stampSignature }),
                copies: c,
                rightShift: printer.brotherRightShift,
                jobName: 'DD Mau Label',
            });
            res = r.ok ? { ok: true, status: r.status || 200, via: 'brother_ipp' } : { ok: false, status: r.status || 0, error: r.error, detail: r.message };
            transport = 'brother_ipp_direct';
            logBrotherDirectAttempt({
                printer,
                meta: {
                    kind: 'free_text', source: 'free_text',
                    title: trimmed.slice(0, 80),
                    byName, copies: c, location, slot,
                },
                res, durationMs: Date.now() - startedAt,
            });
        } else if (type === PRINTER_TYPES.BROTHER_QL) {
            // 1. Try the Pi print bridge first. Free-text goes through
            //    its own bridge endpoint (POST /print/free-text) so the
            //    Pi can render it tighter than the prep-label layout.
            const bridgeAttempt = await tryPrintViaBridge({
                copies: c,
                freeText: {
                    text: trimmed,
                    sizeMm: {
                        widthMm:  presetDims?.widthMm  || DEFAULT_BROTHER_LABEL_WIDTH_MM,
                        heightMm: presetDims?.heightMm || DEFAULT_BROTHER_LABEL_HEIGHT_MM,
                    },
                    copies: c,
                },
            });
            if (bridgeAttempt.ok) {
                res = { ok: true, status: 200, via: 'bridge' };
                transport = 'bridge';
            } else {
                if (!bridgeAttempt.fallback) {
                    return { ok: false, error: bridgeAttempt.reason || 'bridge_rejected' };
                }
                // 2. Fallback — PDF + iOS Share Sheet (existing path).
                const pdfBlob = await buildBrotherPrintPdfBlob({
                    widthMm:  presetDims?.widthMm  || printer.labelWidthMm  || DEFAULT_BROTHER_LABEL_WIDTH_MM,
                    heightMm: presetDims?.heightMm || printer.labelHeightMm || DEFAULT_BROTHER_LABEL_HEIGHT_MM,
                    payload: freePayload,
                    copies: c,
                    kind: 'freetext',
                });
                res = await sendBrotherPdfViaShareSheet(pdfBlob, `DD-Mau-FreeText.pdf`);
                transport = `pdf_share_sheet (bridge fallback: ${bridgeAttempt.reason})`;
            }
        } else {
            const xml = renderFreeTextXml(freePayload);
            res = await sendToPrinter(printer, xml, {
                kind: 'free_text', source: 'free_text',
                title: trimmed.slice(0, 80), byName, copies: c,
            });
            transport = 'epson_epos';
        }
        recordAudit({
            action: 'print.freetext',
            actorName: byName || 'unknown',
            targetType: 'printer',
            targetId: `${location}_${slot}`,
            details: {
                location,
                slot,
                type,
                preview: trimmed.slice(0, 80),
                size, bold, align, copies: c,
                printerOk: res.ok,
                printerStatus: res.status,
                transport, // 'bridge' | 'pdf_share_sheet (...)' | 'epson_epos'
            },
        });
        // Preserve a transport-timeout code so PrintCenter shows the friendly
        // "printer did not respond — powered on + same Wi-Fi?" guidance rather
        // than collapsing every failure to a generic "printer rejected".
        // 'cancelled' (share-sheet dismissed / Cancel between Brother copies)
        // passes through too — the callers' silent-cancel handling keys on it,
        // and collapsing it used to show a false "check paper/cover" error.
        if (!res.ok) {
            if (res.error === 'cancelled') return { ok: false, error: 'cancelled' };
            return { ok: false, error: res.error === 'printer timeout' ? 'printer timeout' : 'printer_rejected' };
        }
        return { ok: true };
    } catch (e) {
        console.warn('printFreeText failed:', e);
        return { ok: false, error: e?.message || 'print_failed' };
    }
}

// ── Print transport ───────────────────────────────────────────
// Sends the SOAP envelope to the printer. Returns { ok, status,
// responseXml }.
//
// IMPORTANT — the printer must be reachable on the local LAN. On
// native (iOS/Android) the request bypasses the WebView entirely;
// from a plain web browser it fails on HTTPS→HTTP mixed content
// (the TM-L100 has no CORS setting — that was never the blocker).
// Failure = network/fetch error, surfaced to the caller for a toast.
//
// Per-IP preflight-failure cache (2026-08 audit P2 perf): when the cold-wake
// probe fails, remember it so the next 10s of jobs to the same IP fail fast
// instead of each paying its own ~11.2s failed preflight through the
// serialized print chain. Cleared by any successful probe or print.
const PROBE_FAIL_TTL_MS = 10_000;
const _probeFailedAt = new Map();   // 'ip:port' → Date.now() of last failed preflight
// 2026-12-22 — a transport error that PROVES the job never left the phone:
// the TCP connect itself was refused or timed out. Android/OkHttp words it
// "failed to connect to /ip (port 80) … after Nms" or "Failed to connect to
// /ip:80"; iOS says "Could not connect to the server." Anything else — "The
// request timed out", "The network connection was lost" — is AMBIGUOUS (the
// job may be printing) and must never be re-sent (double-print rule).
export function isDefiniteConnectFailure(e) {
    const msg = String(e?.message || e || '');
    return /failed to connect to/i.test(msg) || /could not connect to the server/i.test(msg);
}
const EPSON_JOB_CONNECT_MS = 5_000;
const EPSON_CONNECT_RETRIES = 4;   // 5 tries ≈ 30s max on Android while another batch prints

export async function sendToPrinter(printer, eposXml, meta = {}) {
    if (TEST_MODE) return { ok: true, status: 200, testMode: true };
    // Capture the start time so the print job log records latency.
    // Useful when diagnosing "is the printer slow today?" — Pi bridges
    // on busy Wi-Fi can stretch from ~150ms to several seconds.
    const startedAt = Date.now();
    // Wrapper to capture every attempt's outcome to /print_jobs.
    // We log success AND failure so the Label Printing Center can
    // surface "why didn't my label print?" without admin having to
    // open DevTools. Logging is fire-and-forget; a failure to log
    // never blocks the actual print.
    let finalized = false;   // probe-failure throws inside the try → outer catch also finalizes; log once
    const finalize = (outcome) => {
        if (finalized) return;
        finalized = true;
        try {
            logPrintAttempt({
                printer,
                meta,
                outcome,
                durationMs: Date.now() - startedAt,
            });
        } catch { /* logging is best-effort */ }
    };

    if (!printer || !printer.ip) {
        finalize({ ok: false, error: 'not_configured' });
        throw new Error('printer not configured');
    }
    if (printer.enabled === false) {
        finalize({ ok: false, error: 'disabled' });
        throw new Error('printer disabled');
    }
    const port = printer.port || DEFAULT_PRINTER_PORT;
    const devId = printer.deviceId || DEFAULT_DEVICE_ID;
    // 2026-07-22 (sticker audit H2) — ePOS answers only after the whole job
    // prints, and the envelope stitches ALL copies into one request. The old
    // fixed 10s device timeout meant a 10-20 copy batch "failed" (and got
    // re-tapped → duplicate batch) while labels were still physically coming
    // out. Scale the device-side timeout with the copy count.
    const copyCount = Math.max(1, Math.floor(Number(meta?.copies) || 1));
    const deviceTimeoutMs = Math.min(DEFAULT_TIMEOUT_MS + 3_000 * (copyCount - 1), 60_000);
    const url = `http://${printer.ip}:${port}/cgi-bin/epos/service.cgi?devid=${encodeURIComponent(devId)}&timeout=${deviceTimeoutMs}`;
    const reachKey = `${printer.ip}:${port}`;

    // Transport split (2026-06-06):
    //   • Native (iOS/Android) → CapacitorHttp.post — the request goes through
    //     the OS network stack, NOT the WebView, so it bypasses the HTTPS→HTTP
    //     mixed-content block AND the printer's CORS allow-list. This is the
    //     no-Pi path: phone/tablet prints straight to the TM-L100 over Wi-Fi.
    //     Needs native cleartext + local-network permission (AndroidManifest
    //     usesCleartextTraffic + iOS NSAllowsLocalNetworking / usage string).
    //   • Web/PWA/desktop → plain fetch. NOTE: blocked by browser mixed-content
    //     when the app is HTTPS and the printer is HTTP, so direct printing
    //     from a browser won't work — use the native app (or the Pi bridge).
    //     Kept for localhost/dev and any future HTTPS-capable printer.
    // 2026-07-23 (double-print fix — supersedes the 2026-07-22 H1 elapsed-time
    // gate): iOS CapacitorHttp COLLAPSES connectTimeout/readTimeout into ONE
    // URLRequest.timeoutInterval (`connectTimeout ?? readTimeout` — see
    // @capacitor/ios HttpRequestHandler.swift). So the old "connect 5s / read
    // scaled" split actually sent the whole POST with a 5s TOTAL budget on
    // iPhone/iPad — and since ePOS only replies after the labels physically
    // print, any 2+-copy job (>5s of printing) "timed out" inside the connect
    // window, passed the cold-wake gate, and got RE-SENT: every multi-copy
    // batch printed exactly twice (Andrew 2026-07-23: "press 2 stickers, 4
    // print"). The job POST must therefore (a) carry the FULL window in BOTH
    // timeout fields and (b) NEVER be re-sent. Cold-wake handling moves to a
    // preflight GET probe — a GET cannot print, so retrying it is always safe.
    const CONNECT_TIMEOUT = 5_000;
    const READ_TIMEOUT = deviceTimeoutMs + 2_000;
    let httpStatus = 0;
    let body = '';
    try {
        if (Capacitor.isNativePlatform()) {
            // Cold-wake PREFLIGHT: the TM-L100 sleeps to save power and its
            // first connect after idle often times out mid-handshake while
            // the radio spins up. Probe with a GET on the ePOS SERVICE
            // endpoint — NOT the web root: `/` answers 301 → the printer's
            // HTTPS config page (self-signed cert), which iOS URLSession
            // follows and hangs on, so a root probe times out even with the
            // printer healthy (2026-07-23 outage: every print failed at
            // ~11.2s). GET service.cgi returns 200 in ~20ms and CANNOT
            // print (jobs require a POST body). One retry after 1.2s covers
            // cold-wake; printer truly off → fails here in ~11s without
            // ever risking a duplicate job.
            // Probe-failure fast path (2026-08 audit P2 perf): a failed
            // preflight costs ~11.2s (5s probe + 1.2s sleep + 5s retry),
            // and the serialized print chain made EVERY queued job to an
            // offline printer pay it back-to-back. If a preflight to this
            // IP failed within the last 10s, fail this job fast with the
            // same error — no probe at all. A later successful probe (or
            // print — every job POST is preceded by a probe) clears the
            // entry. Jobs are still sent at most once; nothing is retried.
            if (Date.now() - (_probeFailedAt.get(reachKey) || 0) < PROBE_FAIL_TTL_MS) {
                _epsonWarmAt.set(reachKey, Date.now());
                _epsonReachable.set(reachKey, false);
                if (printer.id && printer.slot) {
                    _setWarm(`${printer.id}_${printer.slot}`, 'offline');
                }
                finalize({ ok: false, error: 'timeout' });
                throw new Error('printer timeout');
            }
            let probeOk = false;
            for (let attempt = 0; attempt < 2; attempt++) {
                try {
                    // eslint-disable-next-line no-await-in-loop
                    const probe = await CapacitorHttp.get({
                        url,        // same service.cgi URL the job POSTs to
                        connectTimeout: CONNECT_TIMEOUT,
                        readTimeout: CONNECT_TIMEOUT,
                    });
                    if ((Number(probe?.status) || 0) > 0) { probeOk = true; break; }
                } catch { /* asleep or off — maybe cold-waking */ }
                // eslint-disable-next-line no-await-in-loop
                if (attempt === 0) await new Promise((r) => setTimeout(r, 1200));
            }
            if (probeOk) _probeFailedAt.delete(reachKey);
            else _probeFailedAt.set(reachKey, Date.now());
            // Either way, tell the warm-state machinery what the probe just
            // learned (2026-07-26 audit): a failed probe used to leave the
            // status strip GREEN (warm state was only ever written by the
            // keep-alive), so an asleep printer showed "ready", the ~11s
            // silent failure repeated on every re-tap, and the offline
            // confirm guard never engaged.
            _epsonWarmAt.set(reachKey, Date.now());
            _epsonReachable.set(reachKey, probeOk);
            if (printer.id && printer.slot) {
                _setWarm(`${printer.id}_${printer.slot}`, probeOk ? 'ready' : 'offline');
            }
            if (!probeOk) {
                finalize({ ok: false, error: 'timeout' });
                throw new Error('printer timeout');
            }
            // Send the job ONCE. Both timeout fields get the full window on
            // iOS (it reads connectTimeout as the total budget — see above).
            // 2026-12-22: the ONE safe re-send is a job that provably never
            // reached the printer — a refused/timed-out TCP CONNECT (no
            // byte of the job was sent, so it cannot have printed). The print
            // log showed ~50 Android jobs hanging 15–60s on "failed to connect"
            // while the TM-L100 was busy printing another tablet's batch, then
            // failing. Android honours a separate connect timeout, so it gets
            // a short one and a few quick retries; iOS keeps the single budget
            // and only retries its explicit "Could not connect" error.
            const isAndroid = Capacitor.getPlatform?.() === 'android';
            let native = null;
            for (let attempt = 0; ; attempt++) {
                try {
                    // eslint-disable-next-line no-await-in-loop
                    native = await CapacitorHttp.post({
                        url,
                        headers: { 'Content-Type': 'text/xml; charset=utf-8', 'SOAPAction': '""' },
                        data: eposXml,                 // already a string — sent as-is
                        responseType: 'text',          // ePOS replies with XML, not JSON
                        readTimeout: READ_TIMEOUT,
                        connectTimeout: isAndroid ? EPSON_JOB_CONNECT_MS : READ_TIMEOUT,
                    });
                    break;
                } catch (e) {
                    if (attempt >= EPSON_CONNECT_RETRIES || !isDefiniteConnectFailure(e)) throw e;
                    // eslint-disable-next-line no-await-in-loop
                    await new Promise((r) => setTimeout(r, 1500));
                    // Nothing was sent yet — Cancel still stops it cleanly.
                    if (typeof meta.shouldAbort === 'function' && meta.shouldAbort()) throw new Error('cancelled');
                }
            }
            httpStatus = native?.status || 0;
            body = typeof native?.data === 'string' ? native.data : String(native?.data ?? '');
        } else {
            // AbortController so the fetch doesn't hang forever if the
            // printer is off. Belt + suspenders alongside the printer's
            // own ?timeout= param.
            const controller = new AbortController();
            const killer = setTimeout(() => controller.abort(), READ_TIMEOUT);
            try {
                const resp = await fetch(url, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'text/xml; charset=utf-8',
                        'SOAPAction': '""',
                    },
                    body: eposXml,
                    signal: controller.signal,
                });
                httpStatus = resp.status;
                body = await resp.text();
            } finally {
                clearTimeout(killer);
            }
        }
    } catch (e) {
        if (e.name === 'AbortError') {
            finalize({ ok: false, error: 'timeout' });
            throw new Error('printer timeout');
        }
        finalize({ ok: false, error: e?.message || 'network_error' });
        throw e;
    }
    if (httpStatus >= 400) {
        finalize({ ok: false, error: `http_${httpStatus}` });
        throw new Error(`printer responded ${httpStatus}`);
    }
    // Epson returns SOAP with a <response success="true"/> tag on
    // success. Quick string sniff is enough — we don't need a full
    // XML parser for one boolean.
    // Some ePOS firmwares emit success="1"/"0" instead of "true"/"false"
    // (sticker audit L1) — accept both so a good print isn't reported as
    // rejected.
    const successMatch = /success\s*=\s*"(true|false|1|0)"/i.exec(body);
    const okToken = successMatch ? successMatch[1].toLowerCase() : '';
    const ok = okToken === 'true' || okToken === '1';
    if (ok) _probeFailedAt.delete(reachKey);   // a good print proves reachability
    finalize({
        ok,
        status: httpStatus,
        // If the printer reported success=false, surface the body
        // snippet so admin can see "media empty", "cover open",
        // "wrong tape", etc. in the Label Center.
        printerMessage: !ok ? body.slice(0, 200) : null,
    });
    return { ok, status: httpStatus, responseXml: body.slice(0, 500) };
}

// ── Print job log ──────────────────────────────────────────────
// Every sendToPrinter call writes one /print_jobs row with the
// outcome. The Label Printing Center reads this collection to
// surface a "recent jobs" feed with success/fail status, latency,
// and the printer error message when the device rejected the job.
// Bounded by the dashboard's `limit(50)` — we never expect to
// scan the full collection from the client.
async function logPrintAttempt({ printer, meta, outcome, durationMs }) {
    try {
        await addDoc(collection(db, 'print_jobs'), {
            // Printer context — keeps the log readable when admin
            // looks at "all printers' jobs" rather than per-device.
            // NOTE: getPrinterConfig/subscribePrinterConfig expose the
            // location as `id` (e.g. 'webster'/'maryland'), NOT a
            // `location` field — the saved printer doc has no such
            // field. Reading printer?.location always yielded null, so
            // every print_jobs row logged location:null and the Label
            // Printing Center's per-printer filter (j.location === loc)
            // matched zero rows. Use printer?.id.
            location: printer?.id || printer?.location || meta?.location || null,
            slot:     printer?.slot     || meta?.slot     || null,
            printerName: printer?.name || null,
            printerIp:   printer?.ip   || null,
            printerType: printer?.type || null,
            // Label content for the recent-jobs UI. Caller-provided
            // metadata so we don't have to parse XML to surface a
            // human label.
            kind:      meta?.kind     || 'label',   // 'label'|'date'|'free_text'|'test'
            title:     meta?.title    || null,      // e.g. "Pho Broth · 5 days"
            byName:    meta?.byName   || null,
            source:    meta?.source   || null,
            copies:    Number(meta?.copies || 1),
            // Outcome.
            ok:        outcome.ok === true,
            error:     outcome.error || null,
            printerMessage: outcome.printerMessage || null,
            durationMs: Number(durationMs || 0),
            // Server timestamp so the dashboard can sort + show
            // "Xm ago" relative times.
            createdAt: serverTimestamp(),
        });
    } catch (e) {
        console.warn('logPrintAttempt failed:', e);
    }
}

// 2026-08 audit P2 — Brother direct-IPP prints were invisible to the
// /print_jobs feed (logPrintAttempt only ran inside sendToPrinter, the
// Epson transport). Log the brother_ipp_direct transport with the same doc
// shape, ONCE per print call (not per copy). The PDF/share-sheet path stays
// unlogged on purpose — it's user-mediated, not a transport outcome.
function logBrotherDirectAttempt({ printer, meta, res, durationMs }) {
    try {
        logPrintAttempt({
            // Shape logPrintAttempt expects. The wire IP for this transport
            // is the Brother's, and the type tag says WHICH transport
            // carried the job (the slot's own type is usually 'epson').
            printer: {
                ...printer,
                ip: printer?.brotherIp || printer?.ip || null,
                type: 'brother_ipp_direct',
            },
            meta,
            outcome: {
                ok: res?.ok === true,
                error: res?.ok === true ? null : (res?.error || 'print_failed'),
                // IPP-level rejections (2026-09-23 M3) carry a readable
                // reason ("…not accepting jobs (IPP 0x0506)") — keep it in
                // the print log so "printer rejected" is diagnosable.
                ...(res?.ok !== true && res?.detail ? { printerMessage: String(res.detail).slice(0, 160) } : {}),
            },
            durationMs,
        });
    } catch { /* logging is best-effort */ }
}

// Live subscription for the Label Printing Center. Newest first,
// bounded at 50. The page also derives per-printer stats from
// this snapshot (recent failure rate, last successful print).
export function subscribePrintJobs(cb, max = 50) {
    const q = query(
        collection(db, 'print_jobs'),
        orderBy('createdAt', 'desc'),
        fsLimit(max),
    );
    const unsub = onSnapshot(q, (snap) => {
        const out = [];
        snap.forEach(d => out.push({ id: d.id, ...d.data() }));
        cb(out);
    }, (err) => {
        console.warn('print_jobs subscription failed:', err);
        cb([]);
    });
    return unsub;
}

// Convenience wrapper — build + send + audit in one call. Caller
// passes the raw inputs; we resolve the printer config and shelf
// life from the inputs.
//
// Returns { ok, error? }. Never throws — even network/CORS errors
// are caught and surfaced as { ok: false, error: '<message>' }
// so the UI can toast cleanly.
// Serialized per device — see serializePrint above.
export function printPrepLabel(args) {
    if (TEST_MODE) return Promise.resolve(testModePrintSkipped());
    return serializePrint(() => _printPrepLabelImpl(args), _outboxEntry('label', args), _printTitle('label', args));
}
async function _printPrepLabelImpl({
    location, slot = DEFAULT_PRINTER_SLOT,
    recipe, preppedBy, shelfLifeDays, language = 'en',
    // Hour-based shelf life + thaw state (2026-07-26 features #2/#6) —
    // when shelfLifeHours is set it overrides the day clock entirely.
    shelfLifeHours = null, thawState = null,
    // Passed straight to buildLabelPayload (rice batch stickers).
    extraMetaLines = [],
    notes, byName, copies = 1, source = 'recipe',
    // Andrew 2026-06-24: portioning a sauce made on an EARLIER date —
    // double-clicking the date in the print preview overrides it so the
    // label reflects the real made-date. Defaults to now when omitted.
    prepDate = new Date(),
    // Andrew 2026-06-11: "couple of time i canceled the print and then
    // it came out." Cancel used to only close the modal — the queued
    // job kept going and printed seconds later. Callers pass a
    // `shouldAbort` callback; we check it at the last moment before
    // handing the job to the transport. Once the bytes are on the
    // wire nothing can recall them, but everything before that point
    // now respects Cancel.
    shouldAbort = null,
    // Andrew 2026-06-27: per-print "Brother (permanent)" toggle. Default Epson;
    // when this is true (and a Brother IP is configured) THIS one label prints
    // straight to the Brother over Wi-Fi via direct IPP/URF — no Pi, no AirPrint
    // dialog — then the next print reverts to Epson. Leaves the Epson path
    // completely unchanged when off.
    useBrother = false,
}) {
    try {
        // Cached + parallel (was 2 sequential network reads per print).
        // Both formats are fetched in parallel with the printer because which
        // one applies isn't known until `printer.brotherIp` is in hand, and
        // serialising that would undo the "printing is kinda sticky" fix.
        // Each is a cached live mirror, so the second is free after warm-up.
        const [printer, epsonFormat, brotherFormat] = await Promise.all([
            getPrinterConfigFast(location, slot),
            getLabelFormatFast('epson'),
            getLabelFormatFast('brother'),
        ]);
        if (!printer) return { ok: false, error: 'no_printer_configured' };
        const type = printer.type || DEFAULT_PRINTER_TYPE;
        // Epson needs a reachable IP. Brother goes through the OS
        // print dialog (AirPrint), so it works even with no IP.
        if (type !== PRINTER_TYPES.BROTHER_QL && !printer.ip) {
            return { ok: false, error: 'no_printer_configured' };
        }
        if (printer.enabled === false) {
            return { ok: false, error: 'printer_disabled' };
        }
        // Size presets dropped (Andrew 2026-06-20: "drop the size tabs").
        // The admin Label Format is now the single source of truth for
        // every sticker — no per-print size tab silently overriding its
        // section toggles / font scales. So what the Label Format editor
        // previews is exactly what prints. Brother physical dims fall back
        // to the printer config below (payload._presetWidthMm is absent now).
        // Per-kind overrides (sanitizers etc.) — the sticker's kind rides
        // on the recipe object; matching /config/label_format.kindFormats
        // entries shallow-merge over the base format.
        // Andrew 2026-07-30: "2 different formats one for the epson printer
        // and one for the brother printer". Pick by where this label is
        // ACTUALLY going — the per-print Brother toggle only counts when a
        // Brother IP exists (otherwise the Epson branch below prints it), and
        // a legacy brother_ql slot is Brother output too.
        const useBrotherDirect = useBrother && !!printer.brotherIp;
        const brotherOutput = useBrotherDirect || type === PRINTER_TYPES.BROTHER_QL;
        const baseFormat = brotherOutput ? brotherFormat : epsonFormat;
        const format = resolveLabelFormatForKind(baseFormat, recipe?.kind, recipe);
        const days = Number.isFinite(shelfLifeDays) && shelfLifeDays > 0
            ? Math.floor(shelfLifeDays)
            : resolveShelfLifeDays(recipe, baseFormat?.defaultShelfLifeDays);
        const c = Math.max(1, Math.min(20, Math.floor(Number(copies) || 1)));

        const payload = buildLabelPayload({
            itemName: recipe?.titleEn || recipe?.title || 'Item',
            itemNameEs: recipe?.titleEs,
            prepDate,
            shelfLifeDays: days,
            shelfLifeHours,
            thawState,
            preppedBy: preppedBy || byName,
            location: locationLabel(location),
            allergens: recipe?.allergens || [],
            ingredients: pickIngredientsForLabel(recipe, language),
            language,
            notes,
            // Bottles: the sticker row's own short description rides the
            // recipe object (descEn) — only rendered when the kind's
            // format opts in (showItemDesc).
            desc: recipe?.descEn || recipe?.desc || '',
            extraMetaLines,
            format,
            paperWidthMm: printer.paperWidthMm,
            leftOffsetMm: printer.leftOffsetMm,
        });

        // Last exit before the job leaves the device.
        if (typeof shouldAbort === 'function' && shouldAbort()) {
            return { ok: false, error: 'cancelled' };
        }

        let res;
        // Tracks how the label got printed for the audit log — useful
        // when debugging "did it go via the bridge or fall back?"
        let transport = null;
        // Per-print Brother override (the toggle). Prints THIS label directly to
        // the Brother over Wi-Fi (IPP + Apple-Raster), independent of the slot's
        // configured type, so Epson stays the default and is never disabled. The
        // Epson + legacy-Brother branches below are untouched.
        if (useBrotherDirect) {
            const bf = payloadToBridgeFormat(payload, { copies: c });
            const startedAt = Date.now();
            const r = await printBrotherDirect({
                ip: printer.brotherIp,
                lines: bf.lines,
                footer: bf.footer,
                footerScale: bf.footerScale,
                footerBold: bf.footerBold,
                frame: bf.frame,       // bottles Look 2 double border
                copies: c,
                rightShift: printer.brotherRightShift,
                jobName: recipe?.titleEn || 'DD Mau Label',
                shouldAbort,      // honor Cancel between copies (audit M3)
            });
            res = r.ok ? { ok: true, status: r.status || 200, via: 'brother_ipp' } : { ok: false, status: r.status || 0, error: r.error, detail: r.message };
            transport = 'brother_ipp_direct';
            logBrotherDirectAttempt({
                printer,
                meta: {
                    kind: source === 'datestickers' ? 'date' : 'label',
                    source,
                    title: String(recipe?.titleEn || 'Label').slice(0, 80),
                    byName, copies: c, location, slot,
                },
                res, durationMs: Date.now() - startedAt,
            });
        } else if (type === PRINTER_TYPES.BROTHER_QL) {
            // 1. Try the Pi print bridge first (Andrew 2026-05-22).
            //    Fully automatic, prints to Brother in ~2s, correct
            //    label dimensions every time. The bridge probes /healthz
            //    first; if Pi or Brother is unreachable it cleanly
            //    returns { fallback: true } and we drop to the
            //    PDF/share-sheet path below — staff never see a hang.
            const bridgeAttempt = await tryPrintViaBridge({ payload, copies: c });
            if (bridgeAttempt.ok) {
                res = { ok: true, status: 200, via: 'bridge' };
                transport = 'bridge';
            } else {
                if (!bridgeAttempt.fallback) {
                    // Bridge said "no — and don't try the fallback either"
                    // (e.g. malformed payload). Bubble the error up rather
                    // than printing a broken label via share-sheet.
                    return { ok: false, error: bridgeAttempt.reason || 'bridge_rejected' };
                }
                // 2. Fallback — PDF + iOS Share Sheet. Pre-existing path
                //    from before the bridge existed. Manual taps but
                //    works offline-from-the-bridge.
                const pdfBlob = await buildBrotherPrintPdfBlob({
                    widthMm:  payload._presetWidthMm  || printer.labelWidthMm  || DEFAULT_BROTHER_LABEL_WIDTH_MM,
                    heightMm: payload._presetHeightMm || printer.labelHeightMm || DEFAULT_BROTHER_LABEL_HEIGHT_MM,
                    payload,
                    copies: c,
                    kind: 'prep',
                });
                // Use the printed item name in the share-sheet preview
                // so the user can see what they're about to print.
                const safeName = String(recipe?.titleEn || 'Label')
                    .replace(/[^A-Za-z0-9-]+/g, '-').slice(0, 40);
                res = await sendBrotherPdfViaShareSheet(pdfBlob, `DD-Mau-${safeName}.pdf`);
                transport = `pdf_share_sheet (bridge fallback: ${bridgeAttempt.reason})`;
            }
        } else {
            const xml = renderEposXml(payload, c);
            res = await sendToPrinter(printer, xml, {
                kind: source === 'datestickers' ? 'date' : 'label',
                source,
                title: String(recipe?.titleEn || 'Label').slice(0, 80),
                byName, copies: c,
                shouldAbort,      // honored between connect retries (never mid-job)
            });
            transport = 'epson_epos';
        }
        recordAudit({
            action: 'print.label',
            actorName: byName || 'unknown',
            targetType: source === 'datestickers' ? 'menu_component' : 'recipe',
            targetId: recipe?.id || recipe?.titleEn || 'unknown',
            details: {
                location,
                slot,
                type,
                itemName: recipe?.titleEn,
                shelfLifeDays: days,
                copies: c,
                source, // 'recipe' | 'datestickers' | 'operations'
                printerOk: res.ok,
                printerStatus: res.status,
                transport, // 'bridge' | 'pdf_share_sheet (...)' | 'epson_epos'
            },
        });
        if (!res.ok) {
            // Silent cancel (Cancel hit between Brother copies, or the
            // share-sheet dismissed) must reach the modal AS 'cancelled' —
            // PrintLabelModal handles that code with no toast at all;
            // collapsing it below used to show a false "check paper/cover"
            // error for a print the user deliberately stopped.
            if (res.error === 'cancelled') return { ok: false, error: 'cancelled' };
            // Keep a transport-timeout distinct from a genuine printer reject so
            // the modal shows "printer did not respond — powered on + Wi-Fi?"
            // (asleep / off / drifted IP) instead of "check paper/cover".
            return { ok: false, error: res.error === 'printer timeout' ? 'printer timeout' : 'printer_rejected' };
        }
        // Print log (2026-07-26 features #7/#8) — one row per successful
        // print, keyed on the use-by DAY so the "Expiring today" view and
        // the waste log can query it. Fire-and-forget; never blocks or
        // fails the print itself.
        try {
            const useByDate = new Date(payload.useByIso);
            addDoc(collection(db, 'sticker_prints'), {
                itemName: String(recipe?.titleEn || recipe?.title || 'Item').slice(0, 80),
                itemNameEs: String(recipe?.titleEs || '').slice(0, 80),
                qty: c,
                byName: byName || preppedBy || 'unknown',
                // Normalize 'both' (admin printing from Recipes/Operations
                // passes it raw) so the ExpiringPanel — which queries per
                // store — can actually surface the row.
                location: (location === 'both' ? 'webster' : location) || 'webster',
                prepAt: prepDate.toISOString(),
                useByAt: payload.useByIso,
                useByDay: `${useByDate.getFullYear()}-${String(useByDate.getMonth() + 1).padStart(2, '0')}-${String(useByDate.getDate()).padStart(2, '0')}`,
                hoursBased: !!payload.hoursBased,
                ...(thawState ? { thawState } : {}),
                // 2026-12-22: what was printed, for "most printed" and so the
                // Expiring list can skip plain date stickers (no food named).
                ...(recipe?.kind ? { kind: String(recipe.kind).slice(0, 30) } : {}),
                ...(recipe?.dateOnly ? { dateOnly: true } : {}),
                ...(recipe?.noUseBy ? { noUseBy: true } : {}),
                source,
                createdAt: serverTimestamp(),
            }).catch(() => {});
        } catch { /* logging is best-effort */ }
        return { ok: true };
    } catch (e) {
        console.warn('printPrepLabel failed:', e);
        return { ok: false, error: e?.message || 'print_failed' };
    }
}

// Helper — pick ingredient lines for the label, language-aware.
// Drop measurements when they bloat the line: most labels just
// need the ingredient identity, not "28 cups".
function pickIngredientsForLabel(recipe, language) {
    if (!recipe) return [];
    const list = language === 'es' && Array.isArray(recipe.ingredientsEs) && recipe.ingredientsEs.length
        ? recipe.ingredientsEs
        : (recipe.ingredientsEn || recipe.ingredients || []);
    // Strip leading "<qty> <unit>" — common pattern in master
    // recipes ("2 cups fish sauce" → "fish sauce"). Not exact but
    // good enough: drop the first 1-2 tokens if they look numeric.
    return list.slice(0, 4).map(line => {
        const m = String(line).match(/^(?:\d+\s*[/\-]?\s*\d*\s*\w{0,12}\s*)?(.*)$/);
        const stripped = (m && m[1]) ? m[1] : line;
        return stripped.trim() || String(line);
    });
}

function locationLabel(loc) {
    if (loc === 'webster') return 'Webster';
    if (loc === 'maryland') return 'MD Heights';
    if (loc === 'both') return 'Both';
    return String(loc || '');
}

// ── Test print ────────────────────────────────────────────────
// Simple fixed-content label so admin can verify a freshly-
// configured printer works before staff start hitting Print.
export async function testPrint({ location, slot = DEFAULT_PRINTER_SLOT, byName }) {
    if (TEST_MODE) return testModePrintSkipped();
    try {
        // Fast variants are live mirrors, so even a test print right
        // after the admin saves a new IP sees the fresh config.
        const [printer, format] = await Promise.all([
            getPrinterConfigFast(location, slot),
            getLabelFormatFast(),
        ]);
        if (!printer) return { ok: false, error: 'no_printer_configured' };
        const type = printer.type || DEFAULT_PRINTER_TYPE;
        if (type !== PRINTER_TYPES.BROTHER_QL && !printer.ip) {
            return { ok: false, error: 'no_printer_configured' };
        }
        const payload = buildLabelPayload({
            itemName: 'Printer Test',
            prepDate: new Date(),
            shelfLifeDays: 1,
            preppedBy: byName || 'admin',
            location: locationLabel(location),
            allergens: [],
            ingredients: ['if you see this, printing works'],
            language: 'en',
            notes: 'Test print from DD Mau app',
            format,
            paperWidthMm: printer.paperWidthMm,
            leftOffsetMm: printer.leftOffsetMm,
        });

        let res;
        if (type === PRINTER_TYPES.BROTHER_QL) {
            // PDF path (Andrew 2026-05-21) — same as the regular
            // print path so the test print exercises the same code.
            const pdfBlob = await buildBrotherPrintPdfBlob({
                widthMm:  payload._presetWidthMm  || printer.labelWidthMm  || DEFAULT_BROTHER_LABEL_WIDTH_MM,
                heightMm: payload._presetHeightMm || printer.labelHeightMm || DEFAULT_BROTHER_LABEL_HEIGHT_MM,
                payload,
                copies: 1,
                kind: 'prep',
            });
            res = await sendBrotherPdfViaShareSheet(pdfBlob, 'DD-Mau-Test.pdf');
        } else {
            const xml = renderEposXml(payload);
            res = await sendToPrinter(printer, xml, {
                kind: 'test', source: 'test_print', title: 'Test print', byName, copies: 1,
            });
        }
        // Stamp the printer doc (per slot) with the test result.
        try {
            const slotPath = printerDocPath(location, slot);
            await setDoc(doc(db, 'config', slotPath), {
                lastTestedAt: serverTimestamp(),
                lastTestOk: res.ok === true,
                lastTestBy: byName || null,
            }, { merge: true });
        } catch (e) {
            console.warn('test-print stamp failed:', e);
        }
        recordAudit({
            action: 'print.test',
            actorName: byName || 'admin',
            targetType: 'printer_config',
            targetId: `${location}_${slot}`,
            details: { location, slot, type, printerOk: res.ok, printerStatus: res.status },
        });
        return res.ok
            ? { ok: true }
            : { ok: false, error: 'printer_rejected' };
    } catch (e) {
        console.warn('testPrint failed:', e);
        return { ok: false, error: e?.message || 'test_failed' };
    }
}
