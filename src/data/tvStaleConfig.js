// tvStaleConfig.js — is the menu TV showing an OLD config?
//
// 2026-09-28 (Andrew: "i just updated the image tv at webster and its not
// showing up"): the Webster photo TV (ddmau-pi5, browser up 83 days) kept
// writing its heartbeat every minute but its tv_configs onSnapshot had
// silently stopped delivering — it showed the old 17-photo slideshow while
// version 48 (2 photos) was published. Writes alive + listener dead = the
// heartbeat can't see it. MenuDisplay now asks the SERVER directly every few
// minutes and compares with what's on screen.

const ms = (ts) => {
    if (!ts) return 0;
    if (typeof ts === 'string') { const t = Date.parse(ts); return Number.isFinite(t) ? t : 0; }
    if (typeof ts.toMillis === 'function') return Math.floor(ts.toMillis());
    if (typeof ts.seconds === 'number') return ts.seconds * 1000;
    return 0;
};

// True when the server has a strictly NEWER published config than the one
// on screen. publishedVersion (integer, bumped on every Publish) is the
// primary signal; publishedAt / updatedAt (ISO strings) cover docs that
// predate versioning. Never true for an equal or older server copy.
export function tvConfigIsStale(current, server) {
    if (!server) return false;
    if (!current) return true;
    const sv = Number(server.publishedVersion), cv = Number(current.publishedVersion);
    if (Number.isFinite(sv) && Number.isFinite(cv)) return sv > cv;
    const s = Math.max(ms(server.publishedAt), ms(server.updatedAt));
    const c = Math.max(ms(current.publishedAt), ms(current.updatedAt));
    return s > 0 && s > c;
}

// One stale-listener reload per 20 min per tab, so a TV whose fresh page
// still can't listen keeps showing (polled) content instead of looping.
export const STALE_RELOAD_GAP_MS = 20 * 60 * 1000;
export function mayReloadForStale(lastReloadAt, now = Date.now()) {
    const last = Number(lastReloadAt) || 0;
    return !last || (now - last) >= STALE_RELOAD_GAP_MS;
}

// ── Outage recovery (2026-12-17) ────────────────────────────────────────
// Andrew: "how can we refresh when there is an outage? i pressed reload tv
// and it didnt do it". After a store internet outage a TV's live listeners
// can die while its heartbeat writes keep working — it then misses the
// Reload TV button (reloadRequestedAt rides the dead config listener) AND
// new SOLD OUT items (the 86 listener). The 3-minute server check now also
// compares those two things.

// reloadRequestedAt → whole-second ms (same rounding as the live handler,
// so cached vs live stamps never look different).
export function reloadStampMs(ts) {
    if (!ts) return 0;
    if (typeof ts.toMillis === 'function') return Math.floor(ts.toMillis() / 1000) * 1000;
    if (typeof ts.seconds === 'number') return Math.floor(ts.seconds) * 1000;
    return 0;
}

// True when the server carries a Reload TV press newer than the one this
// page has already seen (baseline undefined = page hasn't baselined yet →
// never reload on that).
export function serverWantsReload(seenMs, serverTs) {
    if (seenMs === undefined || seenMs === null) return false;
    return reloadStampMs(serverTs) > Number(seenMs || 0);
}

// Do two sold-out key Sets differ?
export function sixedDiffers(a, b) {
    const A = a instanceof Set ? a : new Set();
    const B = b instanceof Set ? b : new Set();
    if (A.size !== B.size) return true;
    for (const k of A) if (!B.has(k)) return true;
    return false;
}

// ── Auto-refresh after an internet outage (2026-12-17) ─────────────────
// Andrew: "when internet is out and then it detects internet again ... an
// automatic program that will refresh it". The TV probes the app server
// every 30 s. After an outage (≥ OUTAGE_MIN_FAILS failed probes in a row)
// the first successful probe asks for a reload, so every live connection
// is rebuilt fresh. One reload per OUTAGE_RELOAD_GAP_MS keeps a flapping
// connection from blinking the screen over and over.
export const OUTAGE_MIN_FAILS = 2;
export const OUTAGE_RELOAD_GAP_MS = 5 * 60 * 1000;

// state: { fails, lastReloadAt } → returns { state, reload }
export function outageProbeStep(state, ok, now = Date.now()) {
    const fails = Number(state?.fails) || 0;
    const lastReloadAt = Number(state?.lastReloadAt) || 0;
    if (!ok) return { state: { fails: fails + 1, lastReloadAt }, reload: false };
    const wasOut = fails >= OUTAGE_MIN_FAILS;
    const allowed = !lastReloadAt || (now - lastReloadAt) >= OUTAGE_RELOAD_GAP_MS;
    if (wasOut && allowed) return { state: { fails: 0, lastReloadAt: now }, reload: true };
    return { state: { fails: 0, lastReloadAt }, reload: false };
}
