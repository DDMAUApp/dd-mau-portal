// inventoryReconcile.js — reconcile a server counts snapshot against
// still-in-flight optimistic +/- bumps so a stale snapshot can't visibly
// undo a count the user just changed.
//
// Background (2026-06-30). The inventory page applies count taps optimistically
// (local state bumps instantly) and writes to Firestore. A realtime snapshot can
// arrive that is STALE for an item the user just bumped — e.g. a server read that
// hasn't yet applied every increment from a rapid burst. Naively doing
// `setInventory(snapshot.counts)` then makes the count flicker back down ("the
// item disappears and comes back a few seconds later"). Two earlier attempts tried
// to DETECT-and-SKIP the bad snapshot, which is brittle. This makes the merge
// TOLERANT instead: for any item with an outstanding optimistic bump, keep showing
// the value we wrote until the server confirms it (or a timeout elapses).
//
// `pending` shape: { [itemId]: { expected:number, ts:number(ms), mode:'inc'|'abs' } }
//   'inc'  — the + button, written via FieldValue.increment. Release as soon as the
//            server value is >= expected: a concurrent device can only push the count
//            higher than our own contribution, never below it.
//   'dec'  — a window of +/− taps that went DOWN overall, written as a negative
//            increment (2026-12-12). Release once the server is <= expected.
//   'abs'  — typed entry (or counted down to 0), written as a clamped absolute.
//            Release only on an exact server match.
// Both modes also release after RELEASE_TIMEOUT_MS as a safety valve so a genuinely
// failed or conflicting write can never pin a wrong value forever.

export const RELEASE_TIMEOUT_MS = 12000;

/**
 * @param {Object<string,number>} serverCounts  counts from the Firestore snapshot
 * @param {Object<string,{expected:number,ts:number,mode:'inc'|'abs'}>} pending
 *        in-flight optimistic bumps. MUTATED IN PLACE: confirmed/expired entries
 *        are deleted so they release on the next snapshot.
 * @param {number} now  epoch ms (pass Date.now()); injectable for tests
 * @returns {Object<string,number>} the counts map to actually display
 */
export function reconcileCounts(serverCounts, pending, now) {
    const src = serverCounts || {};
    const ids = pending ? Object.keys(pending) : [];
    if (ids.length === 0) return src;
    const merged = { ...src };
    for (const id of ids) {
        const p = pending[id];
        const s = Number(src[id] || 0);
        const expired = now - p.ts > RELEASE_TIMEOUT_MS;
        const confirmed = p.mode === 'inc' ? s >= p.expected : p.mode === 'dec' ? s <= p.expected : s === p.expected;
        if (expired || confirmed) {
            delete pending[id]; // server caught up (or we gave up) — let the server value win
        } else {
            merged[id] = p.expected; // hold the user's value; this snapshot is stale for this item
        }
    }
    return merged;
}

/**
 * Same merge, but also reports which ids were RELEASED by the safety valve
 * without the server ever confirming them — a tap that never landed. The
 * caller flips those rows to a sticky 'error' dot instead of silently
 * showing the lower server value (2026-09-09).
 * @returns {{ counts: Object<string,number>, expiredIds: string[], confirmedIds: string[] }}
 */
export function reconcileCountsDetailed(serverCounts, pending, now) {
    const src = serverCounts || {};
    const ids = pending ? Object.keys(pending) : [];
    if (ids.length === 0) return { counts: src, expiredIds: [], confirmedIds: [] };
    const expiredIds = [];
    const confirmedIds = [];
    for (const id of ids) {
        const p = pending[id];
        const s = Number(src[id] || 0);
        const confirmed = p.mode === 'inc' ? s >= p.expected : p.mode === 'dec' ? s <= p.expected : s === p.expected;
        if (confirmed) confirmedIds.push(id);
        else if (now - p.ts > RELEASE_TIMEOUT_MS) expiredIds.push(id);
    }
    return { counts: reconcileCounts(serverCounts, pending, now), expiredIds, confirmedIds };
}

/**
 * Release B: the server has answered with no pending writes, so every + tap whose
 * window has closed is already in that answer. Pure. Returns the 'inc' holds among
 * `candidates` to drop, and those still waiting on an open window.
 */
export function settleIncHolds(pending, candidates, openWindowIds) {
    const open = new Set(openWindowIds || []);
    const dropped = [];
    const waiting = [];
    for (const id of candidates || []) {
        if (pending?.[id]?.mode !== 'inc') continue;
        (open.has(id) ? waiting : dropped).push(id);
    }
    return { dropped, waiting };
}

/**
 * Release B: what to do with each hold when a clean server answer opens the sheet. Pure.
 *   dropped:  + taps made on a saved copy this session. They're in the answer, so they
 *             go quietly, since their held number came from the old copy.
 *   waiting:  + taps still in their window. Not sent yet, so not in the answer.
 *   restored: everything else came through a reload. With nothing pending, one the
 *             server doesn't show may really be lost, and the person needs to know.
 */
export function planHoldsOnOpen(pending, { openWindowIds, tappedOnCopy, restoredIds } = {}) {
    const open = new Set(openWindowIds || []);
    const tapped = new Set(tappedOnCopy || []);
    const fromReload = new Set(restoredIds || []);
    const plan = { dropped: [], waiting: [], restored: [] };
    for (const id of Object.keys(pending || {})) {
        if (pending[id]?.mode === 'inc' && open.has(id)) plan.waiting.push(id);
        else if (pending[id]?.mode === 'inc' && tapped.has(id) && !fromReload.has(id)) plan.dropped.push(id);
        else plan.restored.push(id);
    }
    return plan;
}

/** Negative stored counts (racing − increments) read as 0. Same object back when none. */
export function clampCounts(counts) {
    const src = counts || {};
    let out = null;
    for (const [id, v] of Object.entries(src)) {
        if (typeof v === 'number' && v < 0) { if (!out) out = { ...src }; out[id] = 0; }
    }
    return out || src;
}

/**
 * next, but with prev's object for every key whose value is deep-equal, and
 * prev itself back when nothing changed at all. For per-item maps (countMeta)
 * so unchanged rows keep their identity across snapshots.
 */
export function reuseUnchanged(prev, next) {
    const p = prev || {};
    const n = next || {};
    const out = {};
    let same = Object.keys(p).length === Object.keys(n).length;
    for (const [k, v] of Object.entries(n)) {
        const old = p[k];
        if (old !== undefined && (old === v || JSON.stringify(old) === JSON.stringify(v))) out[k] = old;
        else { out[k] = v; same = false; }
    }
    return same ? p : out;
}
