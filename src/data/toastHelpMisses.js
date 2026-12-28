// Toast Help "couldn't find it" list (2026-12-28, Andrew: idea 4).
// When a manager's search finds nothing — not even the AI fallback — the
// question is saved to /toast_help_misses/{key}, one doc per question
// (same wording = same doc, count goes up). The owner sees the list at the
// bottom of Toast Help and adds a how-to for the common ones.
// Collection is under the catch-all rule (no rules change needed).
import { doc, setDoc, getDocs, deleteDoc, collection, query, orderBy, limit, increment, serverTimestamp } from 'firebase/firestore';
import { db } from '../firebase';
import { normalizeText } from './toastManual';

export const MISSES_COLLECTION = 'toast_help_misses';

// Same question typed differently ("Printer jam?" / "printer jam") → same key.
// null = too short to be worth saving.
export function missKey(q) {
    const n = normalizeText(q).replace(/\s+/g, ' ').trim();
    if (n.replace(/\s/g, '').length < 4) return null;
    return n.slice(0, 120).replace(/ /g, '_');
}

export async function logMiss({ query: q, staffName, language }) {
    const key = missKey(q);
    if (!key) return false;
    await setDoc(doc(db, MISSES_COLLECTION, key), {
        q: String(q).trim().slice(0, 200),
        count: increment(1),
        lastAt: serverTimestamp(),
        lastBy: staffName || '',
        lang: language === 'es' ? 'es' : 'en',
    }, { merge: true });
    return true;
}

export async function loadMisses(max = 60) {
    const snap = await getDocs(query(collection(db, MISSES_COLLECTION), orderBy('lastAt', 'desc'), limit(max)));
    return snap.docs.map(d => ({ id: d.id, ...d.data() }));
}

export function clearMiss(id) {
    return deleteDoc(doc(db, MISSES_COLLECTION, id));
}
