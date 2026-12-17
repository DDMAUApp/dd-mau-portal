// Toast adapter for the POS layer. The Railway scraper (dd-mau-labor-scraper,
// _publish_menu_prices) copies each store's PUBLISHED Toast menu into
// ops/pos_prices_{ref} whenever it changes:
//   { items: [{ id, n, m, g, p, s, mg: [groupId] }], groups: { id: { n, o: [{ n, p }] } }, lastUpdated }
// Unpublished Price Editor edits are not in it, on purpose: it is what the registers charge.
import { doc, getDoc } from 'firebase/firestore';
import { db } from '../../firebase';

const num = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

export function normalizeToastSnapshot(data) {
    const groups = data?.groups || {};
    const items = (Array.isArray(data?.items) ? data.items : []).map((it) => ({
        id: String(it.id || ''),
        name: String(it.n || '').trim(),
        menu: String(it.m || ''),
        group: String(it.g || ''),
        price: num(it.p),
        optionGroups: (Array.isArray(it.mg) ? it.mg : []).map((gid) => {
            const g = groups[gid] || {};
            return {
                id: String(gid),
                name: String(g.n || ''),
                options: (Array.isArray(g.o) ? g.o : []).map((o) => ({ name: String(o.n || '').trim(), price: num(o.p) })),
            };
        }).filter((g) => g.options.length),
    })).filter((it) => it.id && it.name);
    return {
        provider: 'toast',
        fetchedAt: data?.lastUpdated || data?.updatedAt || null,
        menus: [...new Set(items.map((it) => it.menu))].sort(),
        items,
    };
}

export async function loadToastCatalog(ref) {
    const snap = await getDoc(doc(db, 'ops', `pos_prices_${ref}`));
    if (!snap.exists()) throw new Error('No Toast prices for this store yet. The scraper publishes them within 30 minutes of a menu change.');
    return normalizeToastSnapshot(snap.data());
}
