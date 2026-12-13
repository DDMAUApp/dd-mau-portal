// prepPlan.js — pure logic for the Prep Planner (Operations → Prep).
//
// Andrew 2026-12-12: "have every prep item in a list so its always visible
// like the inventory list … go down the list like inventory, freezer, what is
// getting low … click prep, the item get highlighted … a view that only shows
// the clicked items … plan the week with each item, a day of the week we are
// prepping on each line, then on the bottom a weekly calendar … print the
// picked view, the whole list, just the calendar … saves live so we can make
// and edit the list as a team."
//
// Firestore — ops/prepPlan_{location} (one doc per store, like inventory):
//   items: { [id]: { en, es, sec, unit, order, by, atISO } }     the catalog
//   picks: { [id]: { by, atISO, need, qty, note,
//                    days: { 'YYYY-MM-DD': true },
//                    done: { 'YYYY-MM-DD': { by, atISO } } } }
//   seedVersion, createdAt, updatedAt, updatedBy
// Every change is a FIELD-LEVEL update (picks.<id>.days.<date> etc.), so two
// people tapping different items — or different days of the same item — at
// the same moment both land. Nothing rewrites the whole doc after the seed.
//
// Dates are America/Chicago calendar days ('YYYY-MM-DD'), the same rule the
// inventory stamps and checklists use, so an iPad on the wrong timezone can't
// shift what "today" is.

const CHI = 'America/Chicago';
const _dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: CHI, year: 'numeric', month: '2-digit', day: '2-digit' });
const _stampFmt = new Intl.DateTimeFormat('en-US', { timeZone: CHI, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const _printFmt = new Intl.DateTimeFormat('en-US', { timeZone: CHI, weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });

export const SEED_VERSION = 1;

// Where the finished prep lives — the order you'd walk the store in.
export const PREP_SECTIONS = [
    { key: 'freezer', en: 'Freezer', es: 'Congelador', short: ['Freezer', 'Congelador'], icon: '🧊' },
    { key: 'proteins', en: 'Walk-in · Proteins', es: 'Refri · Proteínas', short: ['Proteins', 'Proteínas'], icon: '🥩' },
    { key: 'veggies', en: 'Walk-in · Veggies', es: 'Refri · Vegetales', short: ['Veggies', 'Vegetales'], icon: '🥬' },
    { key: 'pho', en: 'Pho & Soups', es: 'Pho y Sopas', short: ['Pho', 'Pho'], icon: '🍜' },
    { key: 'sauces', en: 'Sauces & Seasonings', es: 'Salsas y Sazones', short: ['Sauces', 'Salsas'], icon: '🥫' },
    { key: 'foh', en: 'Front of House', es: 'Frente', short: ['Front', 'Frente'], icon: '🛎️', alwaysShow: true },
    { key: 'rice', en: 'Rice & Noodles', es: 'Arroz y Fideos', short: ['Rice', 'Arroz'], icon: '🍚' },
    { key: 'drinks', en: 'Drinks', es: 'Bebidas', short: ['Drinks', 'Bebidas'], icon: '🧋' },
    { key: 'sweets', en: 'Sweets', es: 'Postres', short: ['Sweets', 'Postres'], icon: '🍮' },
    { key: 'other', en: 'Other', es: 'Otro', short: ['Other', 'Otro'], icon: '📦' },
];
const SECTION_KEYS = new Set(PREP_SECTIONS.map(s => s.key));
export const sectionOf = (key) => PREP_SECTIONS.find(s => s.key === key) || PREP_SECTIONS[PREP_SECTIONS.length - 1];

// Starting list, built from the menu, the recipe book titles, the old prep
// board (incl. the custom items the team wrote in) and what the inventory
// stores where. [en, es, unit]. Everyone can add more; managers can edit.
const SEED = {
    freezer: [
        ['Fried Shrimp Rolls', 'Rollos de Camarón Frito', 'trays'],
        ['Crab Rangoons', 'Rangoon de Cangrejo', 'trays'],
        ['Vietnamese Egg Rolls', 'Rollitos Vietnamitas', 'trays'],
        ['Veggie Egg Rolls', 'Rollitos de Vegetales', 'trays'],
        ['Vegan Cheese Rolls', 'Rollitos de Queso Vegano', 'trays'],
        ['Coconut Shrimp', 'Camarón con Coco', 'trays'],
        ['Vegan Popcorn Shrimp', 'Camarón Popcorn Vegano', 'bags'],
        ['Chicken Wings', 'Alitas de Pollo', 'bags'],
        ['Fried Fish', 'Pescado Frito', 'bags'],
    ],
    proteins: [
        ['Lemongrass Chicken', 'Pollo con Limoncillo', 'pans'],
        ['Lemongrass Pork', 'Cerdo con Limoncillo', 'pans'],
        ['Lemongrass Beef (Steak)', 'Res con Limoncillo', 'pans'],
        ['Lemongrass Shrimp', 'Camarón con Limoncillo', 'pans'],
        ['Roast Pork', 'Cerdo Asado', 'pans'],
        ['Chicken Breast', 'Pechuga de Pollo', 'pans'],
        ['Fried Rice Chicken & Beef', 'Pollo y Res para Arroz Frito', 'pans'],
        ['Ham (diced)', 'Jamón (picado)', 'pans'],
        ['Cajun Salmon', 'Salmón Cajún', 'portions'],
        ['Seafood Mix', 'Mezcla de Mariscos', 'orders'],
        ['Tofu (marinated)', 'Tofu (marinado)', 'pans'],
        ['Tofu & Mushroom', 'Tofu y Champiñones', '32oz'],
        ['Vegan Beef', 'Res Vegana', 'pans'],
        ['Vegan Chikn', 'Pollo Vegano', 'pans'],
        ['Vegan Shrimp', 'Camarón Vegano', 'pans'],
        ['Bánh Mì Meat (traditional)', 'Carne para Bánh Mì', 'orders'],
        ['Pâté', 'Paté', '16oz'],
        ['Eggs (fried rice)', 'Huevos (arroz frito)', 'bottles'],
    ],
    veggies: [
        ['Pickled Medley', 'Mezcla Encurtida', 'pans'],
        ['Red Cabbage', 'Col Morada', 'pans'],
        ['Lettuce', 'Lechuga', 'pans'],
        ['Cucumber', 'Pepino', 'pans'],
        ['Cilantro', 'Cilantro', 'pans'],
        ['Jalapeños', 'Jalapeños', 'pans'],
        ['Green Onion', 'Cebolla Verde', 'pans'],
        ['White Onion (diced)', 'Cebolla Blanca (picada)', 'pans'],
        ['Pho Veggies (carrot, cabbage, broccoli)', 'Vegetales para Pho', 'pans'],
        ['Spring Roll Veggies', 'Vegetales para Rollos', 'pans'],
        ['Salsa Green Beans', 'Ejotes con Salsa', 'pans'],
        ['Green Onion Oil', 'Aceite de Cebolla Verde', 'pans'],
    ],
    pho: [
        ['Beef Pho Broth', 'Caldo de Pho de Res', 'buckets'],
        ['Chicken Pho Broth', 'Caldo de Pho de Pollo', 'buckets'],
        ['Vegan Pho Broth', 'Caldo de Pho Vegano', 'orders'],
        ['Spicy Lemongrass Soup', 'Sopa Picante de Limoncillo', 'orders'],
        ['Brisket (sliced)', 'Pecho de Res (rebanado)', 'pans'],
        ['Meatballs', 'Albóndigas', 'pans'],
        ['Rare Steak 1.5 oz', 'Bistec Crudo 1.5 oz', 'portions'],
        ['Rare Steak 3 oz', 'Bistec Crudo 3 oz', 'portions'],
        ['Portioned Pho Noodles', 'Fideos de Pho Porcionados', 'pans'],
    ],
    sauces: [
        ['Vietnamese Vinaigrette', 'Vinagreta Vietnamita', 'pans'],
        ['Vegan Vinaigrette', 'Vinagreta Vegana', 'pans'],
        ['Hoisin (house)', 'Hoisin (de la casa)', 'pans'],
        ['Peanut Sauce', 'Salsa de Cacahuate', 'pans'],
        ['Spicy Peanut Sauce', 'Salsa Picante de Cacahuate', 'pans'],
        ['DD Dressing', 'Aderezo DD', 'pans'],
        ['Spicy DD', 'DD Picante', 'pans'],
        ['Sweet Chili', 'Chile Dulce', 'pans'],
        ['Creamy Sweet Chili', 'Chile Dulce Cremoso', 'pans'],
        ['Lime Ranch', 'Ranch de Limón', 'pans'],
        ['Sweet Garlic Wings Sauce', 'Salsa de Ajo Dulce para Alitas', 'pans'],
        ['Lo Mein Sauce', 'Salsa para Lo Mein', 'bottles'],
        ['String Bean Sauce', 'Salsa para Ejotes', 'bottles'],
        ['Mayo', 'Mayonesa', 'pans'],
        ['Vegan Mayo', 'Mayonesa Vegana', 'pans'],
        ['Vegan Cream Cheese', 'Queso Crema Vegano', 'pans'],
        ['Glaze', 'Glaseado', 'gallons'],
        ['Lemongrass Marinade', 'Marinada de Limoncillo', 'buckets'],
        ['Fried Rice Seasoning', 'Sazón para Arroz Frito', 'bottles'],
        ['Soy Sauce for Fried Rice', 'Salsa de Soya para Arroz Frito', 'bottles'],
        ['Thai Chili Pepper Seasoning', 'Sazón de Chile Tailandés', 'bottles'],
        ['Cajun Salmon Seasoning', 'Sazón Cajún para Salmón', 'bottles'],
        ['Fried Shallots', 'Chalotes Fritos', 'pans'],
        ['Crushed Peanuts', 'Cacahuates Triturados', 'pans'],
    ],
    rice: [
        ['Fried Rice (base)', 'Arroz Frito (base)', 'pans'],
        ['Salsa Fried Rice', 'Arroz Frito con Salsa', 'pans'],
        ['Vermicelli Noodles', 'Fideos de Arroz', 'tubs'],
        ['Lo Mein Noodles (portioned)', 'Fideos Lo Mein (porcionados)', 'pans'],
    ],
    drinks: [
        ['Thai Tea', 'Té Tailandés', 'gallons'],
        ['Vietnamese Coffee', 'Café Vietnamita', 'gallons'],
        ['Lychee Limeade', 'Limonada de Lichi', 'gallons'],
        ['Matcha', 'Matcha', 'batches'],
        ['Masala Chai', 'Masala Chai', 'gallons'],
        ['Coconut Condensed Milk', 'Leche Condensada de Coco', 'bottles'],
        ['Boba (cooked)', 'Boba (cocida)', 'batches'],
    ],
    sweets: [
        ['Flan', 'Flan', 'orders'],
        ['Tres Leches Cake', 'Pastel Tres Leches', 'pans'],
        ['Viet Coffee Tres Leches', 'Tres Leches de Café Vietnamita', 'pans'],
        ['Chocolate Cake (vegan)', 'Pastel de Chocolate (vegano)', 'cakes'],
        ['Churro Ganache', 'Ganache para Churros', 'bottles'],
        ['Cinnamon Sugar', 'Azúcar con Canela', 'tubs'],
        ['Iced Oatmeal Cookies', 'Galletas de Avena', 'trays'],
    ],
};

export const slugId = (en) => 's-' + String(en || '').toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

/** The starting catalog: { [id]: item }. Stable ids, so a re-seed never duplicates. */
export function buildSeedItems() {
    const out = {};
    for (const [sec, rows] of Object.entries(SEED)) {
        rows.forEach(([en, es, unit], i) => {
            const id = slugId(en);
            if (!out[id]) out[id] = { en, es, sec, unit, order: i, by: 'system', atISO: null };
        });
    }
    return out;
}

export const newItemId = () => 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

// ── Dates (America/Chicago calendar days) ─────────────────────────────
export const chiDayKey = (d = new Date()) => _dayFmt.format(d);
// Noon UTC on that calendar day — safe to add whole days without DST drift.
const keyToDate = (key) => { const [y, m, d] = String(key).split('-').map(Number); return new Date(Date.UTC(y, m - 1, d, 12)); };
const dateToKey = (dt) => dt.toISOString().slice(0, 10);
export const isDayKey = (k) => typeof k === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(k);
export function addDays(key, n) { const d = keyToDate(key); d.setUTCDate(d.getUTCDate() + n); return dateToKey(d); }
export const weekdayOf = (key) => keyToDate(key).getUTCDay(); // 0 = Sun
/** Monday of the week containing `key`. */
export function weekStart(key) { const wd = weekdayOf(key); return addDays(key, wd === 0 ? -6 : 1 - wd); }
// The stores are CLOSED SUNDAY (Andrew 2026-12-12): plan weeks are Mon–Sat.
export const isClosedDay = (key) => weekdayOf(key) === 0;
export function weekDays(startKey) { return Array.from({ length: 6 }, (_, i) => addDays(startKey, i)); }
/** The plan week to show for `today`: this Mon–Sat, or next week's on a Sunday. */
export function planWeekStart(today) { return isClosedDay(today) ? addDays(today, 1) : weekStart(today); }
/** The next `n` open days (no Sundays), starting with today if it's open. */
export function openDaysFrom(today, n) {
    const out = [];
    for (let k = today; out.length < n; k = addDays(k, 1)) if (!isClosedDay(k)) out.push(k);
    return out;
}

const WD_EN = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const WD_ES = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];
const WDL_EN = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const WDL_ES = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
export const weekdayShort = (key, es) => (es ? WD_ES : WD_EN)[weekdayOf(key)];
export const weekdayLong = (key, es) => (es ? WDL_ES : WDL_EN)[weekdayOf(key)];
export const monthDay = (key) => { const [, m, d] = String(key).split('-').map(Number); return `${m}/${d}`; };
/** "Thu 12/18". */
export const dayLabel = (key, es) => `${weekdayShort(key, es)} ${monthDay(key)}`;
/** "Today" / "Tomorrow" / "Thu 12/18". */
export function relDayLabel(key, today, es) {
    if (key === today) return es ? 'Hoy' : 'Today';
    if (key === addDays(today, 1)) return es ? 'Mañana' : 'Tomorrow';
    if (key === addDays(today, -1)) return es ? 'Ayer' : 'Yesterday';
    return dayLabel(key, es);
}
/** "Dec 8 – 14" style range for a week header. */
export function weekRangeLabel(startKey, es) {
    const end = addDays(startKey, 6);
    const fmt = new Intl.DateTimeFormat(es ? 'es' : 'en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' });
    return `${fmt.format(keyToDate(startKey))} – ${fmt.format(keyToDate(end))}`;
}

/** "Andrew · Dec 12, 3:45 PM" — who picked/finished it and when. */
export function stampLine(by, atISO) {
    const who = String(by || '').trim();
    let when = '';
    if (atISO) { const d = new Date(atISO); if (!Number.isNaN(d.getTime())) when = _stampFmt.format(d); }
    return [who, when].filter(Boolean).join(' · ');
}
export const printStamp = (d = new Date()) => _printFmt.format(d);

// ── Normalizing what comes back from Firestore ────────────────────────
export function normalizeItems(raw) {
    const out = [];
    if (!raw || typeof raw !== 'object') return out;
    for (const [id, it] of Object.entries(raw)) {
        if (!it || typeof it !== 'object') continue;
        const en = String(it.en || '').trim();
        if (!en) continue;
        out.push({
            id, en,
            es: String(it.es || '').trim() || en,
            sec: SECTION_KEYS.has(it.sec) ? it.sec : 'other',
            unit: String(it.unit || '').trim(),
            order: Number.isFinite(it.order) ? it.order : 999,
            by: it.by || '', atISO: it.atISO || null,
        });
    }
    return out;
}
export function normalizePick(p) {
    if (!p || typeof p !== 'object') return null;
    const days = [];
    if (p.days && typeof p.days === 'object') for (const [k, v] of Object.entries(p.days)) if (v && isDayKey(k)) days.push(k);
    days.sort();
    const done = {};
    if (p.done && typeof p.done === 'object') for (const [k, v] of Object.entries(p.done)) if (v && isDayKey(k)) done[k] = { by: v.by || '', atISO: v.atISO || null };
    return {
        by: p.by || '', atISO: p.atISO || null,
        need: isDayKey(p.need) ? p.need : null,
        qty: typeof p.qty === 'string' ? p.qty : '',
        note: typeof p.note === 'string' ? p.note : '',
        days, done,
    };
}
export function normalizePicks(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object') return out;
    for (const [id, p] of Object.entries(raw)) { const n = normalizePick(p); if (n) out[id] = n; }
    return out;
}

/** Items grouped into sections (walk order), each sorted by order then name. */
export function groupBySection(items, opts = {}) {
    const bySec = new Map(PREP_SECTIONS.map(s => [s.key, []]));
    for (const it of items) bySec.get(it.sec)?.push(it);
    const out = [];
    for (const s of PREP_SECTIONS) {
        const list = bySec.get(s.key);
        if (!list.length && !(opts.showEmpty && s.alwaysShow)) continue;
        list.sort((a, b) => (a.order - b.order) || a.en.localeCompare(b.en));
        out.push({ section: s, items: list });
    }
    return out;
}

export function matchesSearch(it, q) {
    const s = String(q || '').trim().toLowerCase();
    if (!s) return true;
    const fold = (x) => String(x || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
    const f = fold(s);
    return fold(it.en).includes(f) || fold(it.es).includes(f);
}

// ── Planning status for one pick ──────────────────────────────────────
/**
 * What needs attention on a picked line:
 *   'none'    — no prep day yet
 *   'late'    — every remaining prep day falls after the need-by day
 *   'overdue' — a prep day before today was never marked done
 *   'done'    — every prep day is marked done
 *   'ok'
 */
export function pickStatus(pick, today) {
    if (!pick) return 'none';
    if (!pick.days.length) return 'none';
    const open = pick.days.filter(d => !pick.done[d]);
    if (!open.length) return 'done';
    if (open.some(d => d < today)) return 'overdue';
    if (pick.need && open.every(d => d > pick.need)) return 'late';
    return 'ok';
}

/** The day to suggest for a pick with a need-by and no prep day: the day
 *  before it's needed, but never earlier than today. */
export function suggestPrepDay(need, today) {
    if (!isDayKey(need)) return today;
    let d = addDays(need, -1);
    while (isClosedDay(d)) d = addDays(d, -1);   // closed Sunday → Saturday
    if (d < today) d = today;
    while (isClosedDay(d) && d < need) d = addDays(d, 1);
    return d;
}

/** Sort key for the To-prep list: needs-attention first, then soonest. */
const STATUS_RANK = { overdue: 0, none: 1, late: 2, ok: 3, done: 4 };
export function sortPicked(rows, today) {
    return [...rows].sort((a, b) => {
        const ra = STATUS_RANK[pickStatus(a.pick, today)], rb = STATUS_RANK[pickStatus(b.pick, today)];
        if (ra !== rb) return ra - rb;
        const sa = firstOpenDay(a.pick) || a.pick.need || '9999', sb = firstOpenDay(b.pick) || b.pick.need || '9999';
        if (sa !== sb) return sa < sb ? -1 : 1;
        return a.item.en.localeCompare(b.item.en);
    });
}
/** On-screen order for the To-prep cards: the same walk order as the list
 *  (section, then list order, then name). It must NOT depend on anything a
 *  tap changes — a card that jumps when you tap a day sends the next tap
 *  (yours, or a teammate's live edit landing) onto the wrong item. */
const SECTION_RANK = Object.fromEntries(PREP_SECTIONS.map((s, i) => [s.key, i]));
export function stableSortPicked(rows) {
    return [...rows].sort((a, b) =>
        ((SECTION_RANK[a.item.sec] ?? 99) - (SECTION_RANK[b.item.sec] ?? 99))
        || ((a.item.order ?? 999) - (b.item.order ?? 999))
        || a.item.en.localeCompare(b.item.en));
}
export function firstOpenDay(pick) { return (pick?.days || []).find(d => !pick.done[d]) || null; }

/** Calendar: for each day of the week, the lines prepping that day plus the
 *  lines due that day. */
export function buildWeekCalendar(rows, weekKeys) {
    const set = new Set(weekKeys);
    const cal = Object.fromEntries(weekKeys.map(k => [k, { prep: [], due: [] }]));
    for (const r of rows) {
        for (const d of r.pick.days) if (set.has(d)) cal[d].prep.push(r);
        if (r.pick.need && set.has(r.pick.need)) cal[r.pick.need].due.push(r);
    }
    for (const k of weekKeys) {
        cal[k].prep.sort((a, b) => a.item.en.localeCompare(b.item.en));
        cal[k].due.sort((a, b) => a.item.en.localeCompare(b.item.en));
    }
    return cal;
}

// ── Printing ──────────────────────────────────────────────────────────
export const escapeHtml = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const esc = escapeHtml;

function printShell(title, body, { landscape = false, es = false } = {}) {
    return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>
        *{box-sizing:border-box} body{font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;margin:0;padding:16px;color:#111}
        h1{font-size:19px;margin:0 0 2px} .meta{font-size:11px;color:#555;margin-bottom:12px}
        h2{font-size:13px;margin:14px 0 4px;padding:4px 8px;background:#e8f1ea;border-left:4px solid #255a37;-webkit-print-color-adjust:exact;print-color-adjust:exact}
        table{width:100%;border-collapse:collapse} table.fx{table-layout:fixed} td{overflow-wrap:anywhere} th{font-size:10px;text-align:left;color:#555;border-bottom:1.5px solid #333;padding:3px 6px;text-transform:uppercase;letter-spacing:.03em}
        td{font-size:12px;padding:4px 6px;border-bottom:1px solid #ddd;vertical-align:top}
        td.box{width:22px;font-size:15px;line-height:1} td.s{font-size:10px;color:#555} td.w{white-space:nowrap}
        tr.on td{background:#fff7d6;-webkit-print-color-adjust:exact;print-color-adjust:exact} tr{break-inside:avoid}
        .note{font-size:10px;color:#555;font-style:italic}
        .cal{display:grid;grid-template-columns:repeat(6,1fr);gap:6px}
        .day{border:1px solid #999;border-radius:6px;min-height:300px;break-inside:avoid;overflow:hidden}
        .day h3{margin:0;font-size:11px;background:#255a37;color:#fff;padding:4px 6px;-webkit-print-color-adjust:exact;print-color-adjust:exact}
        .day.today h3{background:#b45309}
        .day ul{list-style:none;margin:0;padding:4px 6px} .day li{font-size:10.5px;padding:2px 0;border-bottom:1px dotted #ccc}
        .day li.d{text-decoration:line-through;color:#777} .day .due{font-size:9.5px;color:#b45309;padding:2px 6px 4px}
        .no-print{position:sticky;top:0;background:#255a37;padding:10px;text-align:center;margin:-16px -16px 12px}
        .no-print button{padding:10px 20px;font-size:15px;font-weight:bold;border:none;border-radius:8px;margin:0 6px;cursor:pointer}
        .bp{background:#fff;color:#255a37} .bc{background:#ef4444;color:#fff}
        @page{size:${landscape ? 'landscape' : 'portrait'};margin:10mm}
        @media print{.no-print{display:none!important} body{padding:0}}
    </style></head><body>
    <div class="no-print"><button class="bc" onclick="try{window.close()}catch(e){} setTimeout(function(){if(!window.closed){history.back()}},300)">✕ ${esc(es ? 'Cerrar' : 'Close')}</button><button class="bp" onclick="window.print()">🖨️ ${esc(es ? 'Imprimir' : 'Print')}</button></div>
    ${body}</body></html>`;
}
function header(title, { storeLabel, staffName, now, extra, es }) {
    return `<h1>${esc(title)}${storeLabel ? ' — ' + esc(storeLabel) : ''}</h1>
        <div class="meta">${es ? 'Impreso' : 'Printed'} ${esc(printStamp(now))}${staffName ? ` · ${es ? 'por' : 'by'} ` + esc(staffName) : ''}${extra ? ' · ' + esc(extra) : ''}</div>`;
}
const nm = (it, es) => (es ? (it.es || it.en) : it.en);
const daysText = (pick, es) => pick.days.map(d => dayLabel(d, es) + (pick.done[d] ? ' ✓' : '')).join(', ');

/** Whole list — every item by section, a ☐ to tick, picked ones shaded. */
export function buildFullListHtml({ items, picks, es, storeLabel, staffName, now = new Date() }) {
    const groups = groupBySection(items);
    const nPicked = items.filter(i => picks[i.id]).length;
    let body = header(es ? 'Lista de Prep' : 'Prep List', { es, storeLabel, staffName, now, extra: `${items.length} ${es ? 'artículos' : 'items'} · ${nPicked} ${es ? 'para preparar' : 'to prep'}` });
    for (const g of groups) {
        body += `<h2>${esc(g.section.icon)} ${esc(es ? g.section.es : g.section.en)}</h2><table class="fx"><colgroup><col style="width:24px"><col style="width:34%"><col style="width:9%"><col style="width:22%"><col style="width:11%"><col></colgroup><tr><th></th><th>${es ? 'Artículo' : 'Item'}</th><th>${es ? 'Unidad' : 'Unit'}</th><th>${es ? 'Marcado por' : 'Picked by'}</th><th>${es ? 'Para' : 'Need by'}</th><th>${es ? 'Días de prep' : 'Prep days'}</th></tr>`;
        for (const it of g.items) {
            const p = picks[it.id];
            body += `<tr class="${p ? 'on' : ''}"><td class="box">${p ? '■' : '☐'}</td><td>${esc(nm(it, es))}${p && p.qty ? ` <b>· ${esc(p.qty)}</b>` : ''}</td><td class="s">${esc(it.unit)}</td><td class="s">${p ? esc(stampLine(p.by, p.atISO)) : ''}</td><td class="s w">${p && p.need ? esc(dayLabel(p.need, es)) : ''}</td><td class="s">${p ? esc(daysText(p, es)) : ''}</td></tr>`;
        }
        body += `</table>`;
    }
    return printShell(es ? 'DD Mau Lista de Prep' : 'DD Mau Prep List', body, { es });
}

/** The To-prep list — only the picked lines, with their plan. */
export function buildPickedHtml({ rows, es, storeLabel, staffName, today, now = new Date() }) {
    let body = header(es ? 'Para Preparar' : 'To Prep', { es, storeLabel, staffName, now, extra: `${rows.length} ${es ? 'artículos' : 'items'}` });
    body += `<table><tr><th></th><th>${es ? 'Artículo' : 'Item'}</th><th>${es ? 'Cantidad' : 'Amount'}</th><th>${es ? 'Para' : 'Need by'}</th><th>${es ? 'Días de prep' : 'Prep days'}</th><th>${es ? 'Marcado por' : 'Picked by'}</th></tr>`;
    for (const r of sortPicked(rows, today)) {
        const p = r.pick;
        const st = pickStatus(p, today);
        body += `<tr><td class="box">${st === 'done' ? '☑' : '☐'}</td><td>${esc(nm(r.item, es))}${p.note ? `<div class="note">${esc(p.note)}</div>` : ''}</td><td>${esc(p.qty || r.item.unit || '')}</td><td class="w">${p.need ? esc(dayLabel(p.need, es)) : '—'}</td><td>${p.days.length ? esc(daysText(p, es)) : (es ? '— sin día —' : '— no day —')}</td><td class="s">${esc(stampLine(p.by, p.atISO))}</td></tr>`;
    }
    body += `</table>`;
    return printShell(es ? 'DD Mau Para Preparar' : 'DD Mau To Prep', body, { es });
}

/** Week calendar — 7 columns, landscape. */
export function buildCalendarHtml({ rows, weekKeys, es, storeLabel, staffName, today, now = new Date() }) {
    const cal = buildWeekCalendar(rows, weekKeys);
    let body = header(es ? 'Calendario de Prep' : 'Prep Week', { es, storeLabel, staffName, now, extra: weekRangeLabel(weekKeys[0], es) });
    body += `<div class="cal">`;
    for (const k of weekKeys) {
        const c = cal[k];
        body += `<div class="day${k === today ? ' today' : ''}"><h3>${esc(weekdayLong(k, es))} ${esc(monthDay(k))}</h3><ul>`;
        if (!c.prep.length) body += `<li style="color:#aaa;border:0">—</li>`;
        for (const r of c.prep) {
            const d = r.pick.done[k];
            body += `<li class="${d ? 'd' : ''}">${d ? '✓' : '☐'} ${esc(nm(r.item, es))}${r.pick.qty ? ` · ${esc(r.pick.qty)}` : ''}</li>`;
        }
        body += `</ul>`;
        if (c.due.length) body += `<div class="due">⏰ ${es ? 'Para hoy' : 'Needed'}: ${c.due.map(r => esc(nm(r.item, es))).join(', ')}</div>`;
        body += `</div>`;
    }
    body += `</div>`;
    return printShell(es ? 'DD Mau Calendario de Prep' : 'DD Mau Prep Week', body, { landscape: true, es });
}
