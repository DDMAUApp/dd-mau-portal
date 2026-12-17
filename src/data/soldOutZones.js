// SOLD OUT zones on menu-board TV images, linked to POS items.
//
// A hit zone (tv_configs/{id}.imageHitZones[]) is a rectangle on the menu
// picture. Older zones carry only `itemName` and are matched loosely against
// the 86 list by name. Zones made from the menu file carry `soldOutWhen`,
// which says exactly which POS items/options make that row sold out:
//
//   soldOutWhen: [ { all: ['Viet Cajun Salmon'] }, { all: ['Vermicelli Bowl', 'Salad Bowl', 'Rice Bowl'] } ]
//
// Read it as OR of ANDs: the zone is sold out when ANY group has ALL of its
// refs 86'd. (Groups are objects, not bare arrays: Firestore can't store an
// array directly inside an array.) A ref is a POS name (string) or { name, guid } — the guid is
// used when present (exact), the name otherwise. Names are compared after
// canonName(), so "*NEW* Pho" and "Pho" match. POS-agnostic: any POS adapter
// that fills ops/86_{location} with { name, guid, status } works.

// Lowercase, strip accents/punctuation, collapse spaces.
export function normalizeName(s) {
    return String(s || '')
        .normalize('NFD')
        .replace(/[̀-ͯ]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9 ]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

// normalizeName + drop the word "new" ("*NEW* Shrimp Po'Boy",
// "(NEW) Pumpkin Cheesecake Mousse") so a POS rename that only adds or
// removes a NEW tag keeps matching.
export function canonName(s) {
    return normalizeName(s).split(' ').filter(w => w && w !== 'new').join(' ');
}

const GUID_PREFIX = 'guid:';

// The set stored by the TV (and cached in localStorage) from an 86 doc's
// items. Holds legacy normalized names, canonical names and guid: keys, so
// old and new zones both work off one Set of strings.
export function soldOutKeys(items) {
    const keys = new Set();
    for (const i of Array.isArray(items) ? items : []) {
        if (i?.status !== 'OUT_OF_STOCK' || !i?.name) continue;
        keys.add(normalizeName(i.name));
        const c = canonName(i.name);
        if (c) keys.add(c);
        if (i.guid) keys.add(GUID_PREFIX + String(i.guid));
    }
    return keys;
}

function refIsOut(ref, sixed) {
    if (!ref) return false;
    if (typeof ref === 'string') {
        const c = canonName(ref);
        return !!c && sixed.has(c);
    }
    if (ref.guid && sixed.has(GUID_PREFIX + String(ref.guid))) return true;
    const c = canonName(ref.name);
    return !!c && sixed.has(c);
}

// True when this zone should show SOLD OUT.
export function zoneIsSoldOut(zone, sixed) {
    if (!zone || !sixed || sixed.size === 0) return false;
    const groups = zone.soldOutWhen;
    if (Array.isArray(groups)) {
        return groups.some(g => {
            const refs = Array.isArray(g?.all) ? g.all : null;
            return !!refs && refs.length > 0 && refs.every(ref => refIsOut(ref, sixed));
        });
    }
    // Legacy zone: loose name match on the item name (+ category).
    if (!zone.itemName) return false;
    const candidates = [
        zone.itemName,
        `${zone.itemName} ${zone.category || ''}`,
        `${zone.category || ''} ${zone.itemName}`,
    ].map(normalizeName);
    return candidates.some(n => n && sixed.has(n));
}

// How many items are 86'd, for the "N sold out today" label. The key set
// holds several keys per item; every POS item carries a guid, so count those
// (older cached sets have names only — count those as-is).
export function soldOutCount(sixed) {
    if (!sixed || sixed.size === 0) return 0;
    let guids = 0;
    for (const k of sixed) if (k.startsWith(GUID_PREFIX)) guids += 1;
    return guids || sixed.size;
}

// ── POS item list for the TV sold-out picker (2026-12-17) ──────────────
// Andrew: "if i add a new item make sure it shows on the list to match".
// The scraper publishes each store's full POS item list to
// ops/pos_items_{loc} ({items:[{guid,name}]}). Merge the stores into one
// picker list keyed by canonName, remembering which stores carry each name.
// Linking a zone by NAME (not guid) makes the same zone work at both stores:
// each TV checks its own store's 86 list.
export function mergePosItems(byStore) {
    const out = new Map();
    for (const [store, doc] of Object.entries(byStore || {})) {
        for (const it of (Array.isArray(doc?.items) ? doc.items : [])) {
            const name = String(it?.name || '').trim();
            const key = canonName(name);
            if (!key) continue;
            const cur = out.get(key) || { name, stores: [], guids: [], numbers: {}, refs: [] };
            if (!cur.stores.includes(store)) cur.stores.push(store);
            if (it.guid && !cur.guids.includes(String(it.guid))) {
                cur.guids.push(String(it.guid));
                cur.refs.push({ guid: String(it.guid), ...(it.number ? { number: String(it.number) } : {}), store });
            }
            // POS item number (Toast's "Number"), per store — shown in the
            // matcher so a new item can be found by the number on the POS.
            if (it.number) {
                const list = cur.numbers[store] || (cur.numbers[store] = []);
                if (!list.includes(String(it.number))) list.push(String(it.number));
            }
            out.set(key, cur);
        }
    }
    return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}

// For the matcher's list: which POS items (per store, with numbers) a
// zone's SOLD OUT rule points at. Returns [{name, store, number, found}].
export function zonePosLinks(zone, posItems) {
    const byKey = new Map((Array.isArray(posItems) ? posItems : []).map(p => [canonName(p.name), p]));
    const out = [];
    for (const g of (Array.isArray(zone?.soldOutWhen) ? zone.soldOutWhen : [])) {
        for (const ref of (Array.isArray(g?.all) ? g.all : [])) {
            const name = typeof ref === 'string' ? ref : ref?.name;
            const p = byKey.get(canonName(name));
            out.push({
                name,
                found: !!p,
                stores: p ? p.stores : [],
                numbers: p ? p.numbers || {} : {},
            });
        }
    }
    return out;
}

// The zone a POS pick produces: SOLD OUT when that exact POS item is 86'd.
// Andrew: "would it be easier to match the number" — each store's POS item
// id (guid) is stored with the name, one group per store. refIsOut matches
// the guid first, so a later rename in the POS keeps working; the name is
// the fallback (e.g. an item deleted and re-created with a new id).
// `guids` entries may be plain guid strings or {guid, number} (the POS
// item number is kept on the ref for display / other POS systems; matching
// still uses guid, then name).
export function zoneFromPosPick(zone, name, guids = []) {
    const ids = (Array.isArray(guids) ? guids : [])
        .map(g => (g && typeof g === 'object') ? g : { guid: g })
        .filter(g => g && g.guid);
    const soldOutWhen = ids.length
        ? ids.map(g => ({ all: [{ name, guid: String(g.guid), ...(g.number ? { number: String(g.number) } : {}) }] }))
        : [{ all: [name] }];
    return { ...zone, itemName: name, category: 'POS', soldOutWhen };
}
