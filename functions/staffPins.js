// Private PIN copy (sign-in plan step 1, stage A — 2026-12-09).
//
// Today every PIN sits in the public staff list (config/staff), and the lock
// screen checks it on the phone. The new server sign-in must NOT trust a list
// anyone can read, so the server keeps its own copy in staff_secure/pins
// (rules: no app access at all). Stages:
//   A (this file) — mirror PINs from config/staff into the private copy on
//     every roster write. Nothing in the app changes.
//   B — the app asks the server to check PINs (lock screen, Admin, Recipes,
//     owner prompt) and Admin PIN edits write the private copy.
//   C — once every device runs B, PINs are removed from config/staff. The
//     mirror below already handles that: an entry with no PIN in the list
//     KEEPS its private PIN; only people removed from the roster are dropped.
//
// Never log PIN values.

const MAX_DROP_PER_WRITE = 5;

function normPin(p) { return String(p ?? "").trim(); }
function validPin(p) { return /^\d{4}$/.test(normPin(p)); }

// list: config/staff list. existing: current private map { "<id>": "1234" }.
// Returns { pins, changed, stats } — stats are counts only (safe to log).
function mirrorPins(list, existing) {
    const prev = existing && typeof existing === "object" ? existing : {};
    const pins = {};
    let fromList = 0, kept = 0;
    for (const s of Array.isArray(list) ? list : []) {
        if (!s || s.id == null || !Number.isFinite(Number(s.id))) continue;
        const id = String(Number(s.id));
        if (validPin(s.pin)) { pins[id] = normPin(s.pin); fromList++; }
        else if (validPin(prev[id])) { pins[id] = normPin(prev[id]); kept++; }
    }
    const prevKeys = Object.keys(prev).filter((k) => validPin(prev[k]));
    const goneKeys = prevKeys.filter((k) => !(k in pins));
    // People leave one at a time. A write that drops many at once is a
    // truncated/broken list — keep their PINs rather than lose them.
    let held = 0;
    if (goneKeys.length > MAX_DROP_PER_WRITE) {
        for (const k of goneKeys) pins[k] = normPin(prev[k]);
        held = goneKeys.length;
    }
    const dropped = goneKeys.length - held;
    const keys = Object.keys(pins);
    const changed = keys.length !== prevKeys.length || keys.some((k) => pins[k] !== normPin(prev[k]));
    return { pins, changed, stats: { total: keys.length, fromList, kept, dropped, held } };
}

// Roster entries with a usable PIN. A PIN in the list itself is always the
// newest write (the private copy is mirrored FROM it a second or two later),
// so it wins; the private copy fills in wherever the list has none (stage C).
// (Review 2026-12-09: private-first made a just-changed PIN fail until the
// mirror caught up.)
function withPrivatePins(list, privatePins) {
    const map = privatePins && typeof privatePins === "object" ? privatePins : {};
    return (Array.isArray(list) ? list : []).map((s) => {
        if (!s || s.id == null) return s;
        if (validPin(s.pin)) return { ...s, pin: normPin(s.pin) };
        const p = map[String(Number(s.id))];
        return validPin(p) ? { ...s, pin: normPin(p) } : s;
    });
}

const PINS_DOC = "staff_secure/pins";

function makeMirrorStaffPins({ onDocumentWritten, db, FieldValue, logger }) {
    return onDocumentWritten({ document: "config/staff", region: "us-central1", maxInstances: 1 }, async (event) => {
        const after = event.data?.after;
        if (!after || !after.exists) return; // roster doc deleted — keep the private copy
        const list = (after.data() || {}).list;
        if (!Array.isArray(list) || list.length === 0) return; // never wipe from an empty/broken write
        const ref = db.doc(PINS_DOC);
        const stats = await db.runTransaction(async (tx) => {
            const cur = await tx.get(ref);
            const { pins, changed, stats } = mirrorPins(list, cur.exists ? (cur.data() || {}).pins : {});
            if (!changed) return null;
            tx.set(ref, { pins, updatedAt: FieldValue.serverTimestamp() });
            return stats;
        });
        if (stats && stats.held) logger.warn("staff pins mirrored — many people missing from the roster write, PINs held", stats);
        else if (stats) logger.info("staff pins mirrored", stats);
    });
}

module.exports = { mirrorPins, withPrivatePins, makeMirrorStaffPins, PINS_DOC };
