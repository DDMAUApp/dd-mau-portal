// posLinks.js — owner-set POS (Toast) name ↔ staff links (Admin → POS match,
// Andrew 2026-12-11: "make sure everyone is matched right").
//
// Doc: config/pos_links { links: { [foldName(toastName)]: {
//         toastName, staffId (number|string) | null, by, at } }, updatedAt }
// staffId null = "not staff / don't match" (blocks even an exact match).
// Links point at the staff ID, not the name, so a rename keeps the link.
// Read by: nameMatch.buildNameMatcher (3rd arg), My Hours (myTimecardKeys),
// Who's Clocked In, and functions/attendance.js (arrivals + no-show sweep).
import { db } from '../firebase';
import { doc, onSnapshot, setDoc, updateDoc, deleteField, serverTimestamp, FieldPath } from 'firebase/firestore';
import { foldName } from './nameMatch';
import { watchdogWrite } from './firestoreRevive';

const ref = () => doc(db, 'config', 'pos_links');

/** cb(links object) — {} when none; null on a read error (keep what you had). */
export function subscribePosLinks(cb) {
    return onSnapshot(ref(),
        (s) => cb((s.exists() && s.data()?.links) || {}),
        (err) => { console.warn('pos_links read failed:', err); cb(null); });
}

/** Map(foldName(toastName) → current app name | null). Links to an ID no
 *  longer on the roster are dropped (fall back to the normal rules). */
export function resolvePosLinks(links, staffList) {
    const byId = new Map((staffList || []).map((s) => [String(s.id), s.name]));
    const out = new Map();
    for (const [fold, l] of Object.entries(links || {})) {
        if (!l || typeof l !== 'object') continue;
        if (l.staffId === null || l.staffId === undefined) { out.set(fold, null); continue; }
        const name = byId.get(String(l.staffId));
        if (name) out.set(fold, name);
    }
    return out;
}

export async function setPosLink(toastName, staffId, by) {
    const f = foldName(toastName);
    if (!f) throw new Error('empty POS name');
    await watchdogWrite(setDoc(ref(), {
        links: { [f]: { toastName: String(toastName), staffId: staffId ?? null, by: by || '', at: Date.now() } },
        updatedAt: serverTimestamp(),
    }, { merge: true }));
}

export async function clearPosLink(toastName) {
    const f = foldName(toastName);
    if (!f) return;
    await watchdogWrite(updateDoc(ref(), new FieldPath('links', f), deleteField(), 'updatedAt', serverTimestamp()));
}
