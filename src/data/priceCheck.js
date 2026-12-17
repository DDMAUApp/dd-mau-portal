// Price check: compare the prices printed on a menu against the POS.
//
// Input lines come from the aiReadMenuPrices Cloud Function (one line per printed
// price: section / item / option / price). The POS side is a normalized catalog from
// src/data/pos (Toast today; any POS that can produce the same shape plugs in).
//
// Matching never decides silently: every result row shows which POS item(s) it was
// compared with, loose name matches are flagged "check", and an owner's own matches
// (saved per store) always win over the automatic ones.

// ── Names ───────────────────────────────────────────────────────────────────
const ALIASES = {
    chikn: 'chicken', chiken: 'chicken', chix: 'chicken',
    veggies: 'veggie', vegetable: 'veggie', vegetables: 'veggie', vegie: 'veggie',
    rangoon: 'rangoon', churros: 'churro',
};
const STOP = new Set(['and', 'the', 'a', 'of', 'w', 'with', 'or', 'only', 'new']);

export function normText(v) {
    return String(v ?? '')
        .normalize('NFD').replace(/[̀-ͯ]/g, '')
        .toLowerCase()
        .replace(/&/g, ' and ')
        .replace(/[*"'’.$]/g, '')
        .replace(/[^a-z0-9()]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

const singular = (w) => (w.length > 3 && w.endsWith('ies') ? `${w.slice(0, -3)}y`
    : w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w);

export function tokens(v) {
    return normText(v).replace(/[()]/g, ' ').split(' ')
        .filter(Boolean)
        .map(w => ALIASES[w] || singular(w))
        .map(w => ALIASES[w] || w)
        .filter(w => !STOP.has(w));
}

const sameSet = (a, b) => a.length === b.length && a.every(t => b.includes(t)) && b.every(t => a.includes(t));
const overlap = (a, b) => a.filter(t => b.includes(t)).length;
const jaccard = (a, b) => {
    const u = new Set([...a, ...b]).size;
    return u ? overlap([...new Set(a)], [...new Set(b)]) / u : 0;
};

// The key an owner's saved match is stored under. Firestore-safe (no dots/slashes).
export function lineKey(line) {
    return `${normText(line?.item)}|${normText(line?.option)}`.slice(0, 300);
}

// ── POS catalog helpers ─────────────────────────────────────────────────────
// Menus that carry different prices on purpose (delivery apps, retail) are left out
// of the comparison unless the owner turns them on.
const SIDE_MENU_RE = /\b3pd\b|third.?party|online|delivery|doordash|uber|grubhub|postmates|retail|gift|catering/i;
export const defaultMenus = (catalog) => (catalog?.menus || []).filter(m => !SIDE_MENU_RE.test(m));

// Option groups that are the dish's main choice (protein, size), not extras.
const EXTRA_GROUP_RE = /\b(extra|add|adds|add.?on|side|sides|sauce|sauces|spice|spicy level|dressing|request|special|modif|xtra|no |remove|utensil|dining|substitut|sub )\b/i;

const priceOf = (item, opt, addon = false) => {
    if (opt && addon) return Number.isFinite(opt.price) ? opt.price : null;
    if (opt) {
        const base = Number.isFinite(item.price) ? item.price : 0;
        const add = Number.isFinite(opt.price) ? opt.price : 0;
        return (Number.isFinite(item.price) || Number.isFinite(opt.price)) ? Math.round((base + add) * 100) / 100 : null;
    }
    return Number.isFinite(item.price) ? item.price : null;
};

// The dish's main choice (protein, size) matching the menu's row text. Exact word
// match first. Otherwise one option may contain the menu's words plus more ("salmon"
// → "Viet Cajun Salmon"), but only if exactly one does: two candidates is a guess.
function findOption(item, optionText, { allowExtras = false } = {}) {
    const want = tokens(optionText);
    if (!want.length) return null;
    const wider = [];
    for (const g of item.optionGroups || []) {
        if (!allowExtras && EXTRA_GROUP_RE.test(` ${g.name} `)) continue;
        for (const o of g.options || []) {
            const have = tokens(o.name);
            if (sameSet(want, have)) return { group: g, option: o, loose: false };
            if (have.length > want.length && want.every(t => have.includes(t))) wider.push({ group: g, option: o, loose: true });
        }
    }
    return wider.length === 1 ? wider[0] : null;
}

// Kid/side/lunch versions share words with the real dish ("Kids Bowls", "Kids Pho").
// They're only candidates when the menu text says so too.
const VARIANT_WORDS = ['kid', 'child', 'children', 'lunch', 'side', 'family', 'party', 'tray', 'catering', 'half', 'mini', 'small', 'large', 'xtr', 'extra'];
const dropVariants = (cands, want, nameTokens) => {
    const plain = cands.filter(c => !nameTokens(c).some(t => VARIANT_WORDS.includes(t) && !want.includes(t)));
    return plain.length ? plain : cands;
};

// ── Matching one line ───────────────────────────────────────────────────────
function autoTargets(line, items) {
    const head = tokens(line.item);
    const opt = String(line.option || '').trim();
    const addon = line.kind === 'addon';
    if (opt) {
        // A grid row: the box heading names the dish(es), the row names the option.
        // "Bowls" → Vermicelli/Salad/Rice Bowl (all compared); "Fried Rice" → Fried Rice
        // only, not Rice Bowl (the dish that covers more of the heading wins).
        const scored = items.map(it => ({ it, cov: head.length ? overlap(head, tokens(it.name)) / head.length : 0 }));
        const top = Math.max(0, ...scored.map(x => x.cov));
        let dishes = top > 0 ? scored.filter(x => x.cov === top).map(x => x.it) : [];
        dishes = dropVariants(dishes, head, it => tokens(it.name));
        const hits = dishes.map(it => ({ it, found: findOption(it, opt, { allowExtras: addon }) })).filter(x => x.found);
        const exact = hits.filter(x => !x.found.loose);
        const use = exact.length ? exact : hits;
        if (use.length) return use.map(({ it, found }) => ({ item: it, option: found.option, loose: found.loose, addon }));
        // Some POS menus make each choice its own item ("Pork Banh Mi"): the item must
        // carry the row's words.
        const optWords = tokens(opt);
        const single = bestItem([...head, ...optWords], items.filter(it => optWords.every(t => tokens(it.name).includes(t))));
        return single ? [{ item: single.item, option: null, loose: single.loose }] : [];
    }
    const single = bestItem(head, items);
    return single ? [{ item: single.item, option: null, loose: single.loose }] : [];
}

// One POS item for a plain menu line. Exact words, or one name inside the other
// ("Tres Leches" / "Tres Leches Cake"). A tie for best is a guess, so no match.
function bestItem(want, items) {
    if (!want.length) return null;
    const exact = items.filter(it => sameSet(want, tokens(it.name)));
    if (exact.length) return { item: exact[0], loose: false };
    let cands = items.map(it => ({ it, have: tokens(it.name) }))
        .filter(({ have }) => have.length && (want.every(t => have.includes(t)) || have.every(t => want.includes(t))))
        .map(x => ({ ...x, score: jaccard(want, x.have) }))
        .filter(x => x.score >= 0.5);
    cands = dropVariants(cands, want, x => x.have);
    if (!cands.length) return null;
    const best = Math.max(...cands.map(x => x.score));
    const top = cands.filter(x => x.score === best);
    const ids = new Set(top.map(x => x.it.id));
    return ids.size === 1 ? { item: top[0].it, loose: true } : null;
}

// A saved match: { skip: true } or { targets: [{ itemId, optionName }] }.
function savedTargets(saved, byId) {
    return (saved.targets || []).map(t => {
        const item = byId.get(t.itemId);
        if (!item) return null;
        let option = null;
        if (t.optionName) {
            const found = findOption(item, t.optionName, { allowExtras: true });
            option = found && !found.loose ? found.option : null;
            if (!option) return { item, option: null, missingOption: t.optionName };
        }
        return { item, option, loose: false };
    }).filter(Boolean);
}

// ── The whole comparison ────────────────────────────────────────────────────
// lines:   [{ section, item, option, price, kind, unsure }]
// catalog: normalized POS catalog (src/data/pos)
// opts:    { menus: [...menu names to use], saved: { [lineKey]: match } }
export function comparePrices(lines, catalog, { menus, saved = {} } = {}) {
    const useMenus = new Set(menus || defaultMenus(catalog));
    const items = (catalog?.items || []).filter(it => useMenus.has(it.menu));
    const byId = new Map((catalog?.items || []).map(it => [it.id, it]));
    return (Array.isArray(lines) ? lines : []).map((line, index) => {
        const key = lineKey(line);
        const mine = saved[key];
        if (mine?.skip) return { index, key, line, status: 'skipped', targets: [], source: 'saved' };
        const raw = mine ? savedTargets(mine, byId) : autoTargets(line, items);
        const targets = raw.map(t => ({
            itemId: t.item.id,
            itemName: t.item.name,
            menu: t.item.menu,
            group: t.item.group,
            optionName: t.option ? t.option.name : (t.missingOption || null),
            posPrice: t.missingOption ? null : priceOf(t.item, t.option, line.kind === 'addon'),
            loose: !!t.loose,
            missing: !!t.missingOption,
        }));
        const priced = targets.filter(t => t.posPrice !== null);
        let status = 'unmatched';
        if (priced.length) {
            status = priced.every(t => Math.abs(t.posPrice - line.price) < 0.005) ? 'same' : 'different';
        }
        return { index, key, line, status, targets, source: mine ? 'saved' : 'auto', check: targets.some(t => t.loose) };
    });
}

export function summarize(rows) {
    const s = { total: 0, same: 0, different: 0, unmatched: 0, skipped: 0, check: 0 };
    for (const r of rows || []) {
        s.total++;
        s[r.status]++;
        if (r.check && r.status !== 'skipped') s.check++;
    }
    return s;
}

// Menu price minus POS price for a row, using the first POS target that differs
// (or the first priced one). Positive = the menu says more than the POS charges.
export function rowDelta(row) {
    const priced = (row?.targets || []).filter(t => t.posPrice !== null);
    if (!priced.length) return null;
    const pick = priced.find(t => Math.abs(t.posPrice - row.line.price) >= 0.005) || priced[0];
    return Math.round((row.line.price - pick.posPrice) * 100) / 100;
}
