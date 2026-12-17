// Price check: storage, the menu reader call, history and saved matches.
//
// Firestore (tenant-scoped so the SaaS move is a path change, not a redesign):
//   price_checks/{id}                     one run: what was read and from where
//   price_check_matches/{tenant}__{store} the owner's own matches, reused every run
// Storage: menu_imports/pricecheck_* (the rule there allows images + PDFs).
import { collection, doc, addDoc, updateDoc, setDoc, getDocs, onSnapshot, query, where, orderBy, limit, serverTimestamp, deleteField } from 'firebase/firestore';
import { ref as sref, uploadBytes, getDownloadURL } from 'firebase/storage';
import { getFunctions, httpsCallable } from 'firebase/functions';
import { db, storage } from '../firebase';
import { TEST_MODE } from './testMode';
import { TENANT_ID } from './pos';
import { watchdogWrite } from './firestoreRevive';

// The menu reader sees images up to about 2576 px on the long edge; more is wasted
// upload. PDFs go as they are (the reader uses their text too).
const MAX_EDGE = 2576;
export const MAX_MENU_FILES = 6;

async function shrinkImage(blob) {
    const bmp = await createImageBitmap(blob);
    try {
        const scale = Math.min(1, MAX_EDGE / Math.max(bmp.width, bmp.height));
        if (scale === 1 && blob.size < 4.5 * 1024 * 1024 && /png|jpe?g/.test(blob.type)) return blob;
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(bmp.width * scale);
        canvas.height = Math.round(bmp.height * scale);
        canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
        const out = await new Promise((res) => canvas.toBlob(res, 'image/png'));
        canvas.width = 0; canvas.height = 0;
        if (out && out.size < 4.5 * 1024 * 1024) return out;
        return await new Promise((res) => {
            const c2 = document.createElement('canvas');
            c2.width = Math.round(bmp.width * scale); c2.height = Math.round(bmp.height * scale);
            c2.getContext('2d').drawImage(bmp, 0, 0, c2.width, c2.height);
            c2.toBlob((b) => { c2.width = 0; c2.height = 0; res(b); }, 'image/jpeg', 0.92);
        });
    } finally {
        bmp.close?.();
    }
}

async function uploadOne(blob, i) {
    const isPdf = blob.type === 'application/pdf';
    const ext = isPdf ? 'pdf' : blob.type === 'image/jpeg' ? 'jpg' : 'png';
    const path = `menu_imports/pricecheck_${Date.now()}_${i}.${ext}`;
    const r = sref(storage, path);
    await uploadBytes(r, blob, { contentType: isPdf ? 'application/pdf' : blob.type || 'image/png' });
    return { path, url: await getDownloadURL(r) };
}

// Files the owner picked (PDF / PNG / JPEG) → uploaded copies the reader can open.
export async function uploadMenuFiles(files) {
    const list = Array.from(files || []).slice(0, MAX_MENU_FILES);
    if (!list.length) throw new Error('Pick a menu file first.');
    const out = [];
    for (let i = 0; i < list.length; i++) {
        const f = list[i];
        if (f.type === 'application/pdf') {
            if (f.size > 20 * 1024 * 1024) throw new Error(`${f.name} is over 20 MB.`);
            out.push(await uploadOne(f, i));
        } else if (/^image\//.test(f.type)) {
            out.push(await uploadOne(await shrinkImage(f), i));
        } else {
            throw new Error(`${f.name}: use a PDF, PNG or JPEG.`);
        }
    }
    return out;
}

// The menu images currently on a store's TVs (Menu screens), one per screen.
export async function tvMenuImages(locationId) {
    const snap = await getDocs(query(collection(db, 'tv_configs'), where('location', '==', locationId)));
    const screens = snap.docs
        .map((d) => ({ id: d.id, ...d.data() }))
        .filter((c) => c.mode === 'image' && Array.isArray(c.imageUrls) && c.imageUrls[0])
        .sort((a, b) => String(a.id).localeCompare(String(b.id)));
    const seen = new Set();
    return screens.filter((c) => !seen.has(c.imageUrls[0]) && seen.add(c.imageUrls[0]))
        .map((c) => ({ screen: c.label || c.id, url: c.imageUrls[0] }));
}

// TV images are 4K; copy each at reader size so it stays under the image limit.
export async function uploadTvImages(screens) {
    const out = [];
    for (let i = 0; i < screens.length; i++) {
        const resp = await fetch(screens[i].url);
        if (!resp.ok) throw new Error(`Could not open the image on ${screens[i].screen}.`);
        out.push(await uploadOne(await shrinkImage(await resp.blob()), i));
    }
    return out;
}

let callable = null;
export async function readMenuPrices(urls) {
    if (TEST_MODE) throw new Error('Not available in test mode: the menu is read on the server.');
    if (!callable) callable = httpsCallable(getFunctions(undefined, 'us-central1'), 'aiReadMenuPrices', { timeout: 300_000 });
    const res = await callable({ urls });
    return Array.isArray(res?.data?.lines) ? res.data.lines : [];
}

// ── History ─────────────────────────────────────────────────────────────────
// reads: [{ key, label, stores: [storeId], urls, lines }] — one per menu read. An
// uploaded menu is one read for every store picked; "menu on the TVs" is one per store.
export async function saveCheck({ source, reads, by }) {
    const ref = await watchdogWrite(addDoc(collection(db, 'price_checks'), {
        tenantId: TENANT_ID, source, reads, createdBy: by || null,
        createdAt: serverTimestamp(), createdAtIso: new Date().toISOString(),
    }));
    return ref.id;
}

export function updateCheckReads(id, reads, by) {
    return watchdogWrite(updateDoc(doc(db, 'price_checks', id), { reads, editedBy: by || null, editedAt: new Date().toISOString() }));
}

export function watchHistory(cb) {
    return onSnapshot(
        // Single-field order (no composite index); tenant filtered here.
        query(collection(db, 'price_checks'), orderBy('createdAtIso', 'desc'), limit(20)),
        (snap) => cb(snap.docs.map((d) => ({ id: d.id, ...d.data() })).filter((c) => c.tenantId === TENANT_ID).slice(0, 10)),
        (e) => { console.warn('price check history failed', e?.code); cb([]); },
    );
}

// ── The owner's own matches ─────────────────────────────────────────────────
const matchDoc = (storeId) => doc(db, 'price_check_matches', `${TENANT_ID}__${storeId}`);

export function watchMatches(storeId, cb) {
    return onSnapshot(matchDoc(storeId),
        (snap) => cb((snap.exists() && snap.data().map) || {}),
        (e) => { console.warn('price check matches failed', e?.code); cb({}); });
}

// match: { skip: true } | { targets: [{ itemId, optionName }] } | null (forget it)
export function saveMatch(storeId, key, match, by) {
    return watchdogWrite(setDoc(matchDoc(storeId), {
        tenantId: TENANT_ID,
        store: storeId,
        map: { [key]: match ? { ...match, by: by || null, at: new Date().toISOString() } : deleteField() },
        updatedAt: serverTimestamp(),
    }, { merge: true }));
}
