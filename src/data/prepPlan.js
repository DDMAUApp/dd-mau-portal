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
//   items: { [id]: { en, es, sec, unit, order, by, atISO, side? } }  the catalog
//     side: 'foh' | 'boh' — only stored when someone flipped the item away
//     from its section's normal side (see placeItem).
//   weeks: { [Monday 'YYYY-MM-DD']: { [id]: { by, atISO, need, qty, note,
//                    days: { 'YYYY-MM-DD': true },
//                    done: { 'YYYY-MM-DD': { by, atISO } } } } }
//   seedVersion, createdAt, updatedAt, updatedBy
// Andrew 2026-12-18: "select what week the list is going to be for … move
// [the] list to [a] different week" — every week has its OWN list, so next
// week's can be built while this week's is still being worked. A prep day may
// fall outside the list's week (the Saturday before a Monday need).
//   picks: {…}  the pre-2026-12-18 single list. Phones on an older app version
//   still write here; weeksWithLegacy() folds it into the right week.
// Every change is a FIELD-LEVEL update (weeks.<wk>.<id>.days.<date> etc.), so two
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

// v2 (2026-12-12): + house-made items from the sticker lists. Seed rows
// carry the version they arrived in (4th field); existing store docs get
// only the newer rows added, once (see seedUpgradeItems).
// v3 (2026-12-19): + the front-of-house "Portion …" sauces, and the sauces
// front of house makes are flipped to that side.
export const SEED_VERSION = 3;

// Where the finished prep lives — the order you'd walk the store in.
export const PREP_SECTIONS = [
    { key: 'freezer', en: 'Freezer', es: 'Congelador', short: ['Freezer', 'Congelador'], icon: '🧊' },
    { key: 'proteins', en: 'Walk-in · Proteins', es: 'Refri · Proteínas', short: ['Proteins', 'Proteínas'], icon: '🥩' },
    { key: 'veggies', en: 'Walk-in · Veggies', es: 'Refri · Vegetales', short: ['Veggies', 'Vegetales'], icon: '🥬' },
    { key: 'pho', en: 'Pho & Soups', es: 'Pho y Sopas', short: ['Pho', 'Pho'], icon: '🍜' },
    { key: 'sauces', en: 'Sauces & Seasonings', es: 'Salsas y Sazones', short: ['Sauces', 'Salsas'], icon: '🥫' },
    { key: 'rice', en: 'Rice & Noodles', es: 'Arroz y Fideos', short: ['Rice', 'Arroz'], icon: '🍚' },
    { key: 'foh', en: 'Front of House', es: 'Frente', short: ['Front', 'Frente'], icon: '🛎️', alwaysShow: true },
    { key: 'drinks', en: 'Drinks', es: 'Bebidas', short: ['Drinks', 'Bebidas'], icon: '🧋' },
    { key: 'sweets', en: 'Sweets', es: 'Postres', short: ['Sweets', 'Postres'], icon: '🍮' },
    { key: 'other', en: 'Other', es: 'Otro', short: ['Other', 'Otro'], icon: '📦' },
];
const SECTION_KEYS = new Set(PREP_SECTIONS.map(s => s.key));
export const sectionOf = (key) => PREP_SECTIONS.find(s => s.key === key) || PREP_SECTIONS[PREP_SECTIONS.length - 1];

// ── Front of house / back of house ────────────────────────────────────
// Andrew 2026-12-19: "the drinks and cakes are just front of house … give it a
// toggle so we can move it back and forth just in case we get any item wrong."
// The side comes from the section; `side` on an item overrides it. Nothing is
// ever re-filed: flipping an item only writes/clears `side`, so flipping back
// puts it exactly where it was (and an older app version still reads it fine).
export const FOH_SECTIONS = new Set(['foh', 'drinks', 'sweets']);
export const SIDES = ['boh', 'foh'];
export const sideOfSection = (sec) => (FOH_SECTIONS.has(sec) ? 'foh' : 'boh');
/** Where an item shows: { sec, side, home }. `home` is its stored section. A
 *  front-of-house item from a kitchen section shows under Front of House; a
 *  kitchen item stored under Front of House shows under Other. */
export function placeItem(sec, side) {
    const home = SECTION_KEYS.has(sec) ? sec : 'other';
    const s = side === 'foh' || side === 'boh' ? side : sideOfSection(home);
    let shown = home;
    if (s === 'foh' && !FOH_SECTIONS.has(home)) shown = 'foh';
    else if (s === 'boh' && home === 'foh') shown = 'other';
    return { sec: shown, side: s, home };
}
/** What to store in `side` to put an item on that side (null = its section's normal side). */
export const sideToStore = (home, side) => (side === sideOfSection(home) ? null : side);
export const sideLabel = (side, es) => side === 'foh' ? (es ? 'Frente' : 'Front of House') : side === 'boh' ? (es ? 'Cocina' : 'Back of House') : (es ? 'Todo' : 'All');
export const sideShort = (side, es) => side === 'foh' ? (es ? 'Frente' : 'FOH') : (es ? 'Cocina' : 'BOH');
/** Rows (anything with .item) on one side; 'all' = every row. */
export const onSide = (rows, side) => (side === 'foh' || side === 'boh' ? rows.filter(r => r.item.side === side) : rows);
/** Ids on one side, from the raw stored items. null = everything. */
export function idsOnSide(rawItems, side) {
    if (side !== 'foh' && side !== 'boh') return null;
    return Object.entries(rawItems || {}).filter(([, it]) => it && placeItem(it.sec, it.side).side === side).map(([id]) => id);
}
// Kitchen-section sauces that front of house makes.
const FOH_MADE = ['Sweet Chili', 'Creamy Sweet Chili', 'Lime Ranch', 'Chili Oil'];
// "Portion …" rows sort after the sauces front of house makes.
const SEC_BASE = { foh: 100 };

// Starting list, built from the menu, the recipe book titles, the old prep
// board (incl. the custom items the team wrote in), what the inventory
// stores where, and the sticker lists (2026-12-12 — everything staff print a
// date sticker for that's made in-house). [en, es, unit]. Everyone can add more; managers can edit.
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
        ['Egg Roll Filling (Pork)', 'Relleno de Rollitos (Cerdo)', 'tubs', 2],
        ['Egg Roll Filling (Veggie)', 'Relleno de Rollitos (Vegetales)', 'tubs', 2],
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
        ['Tendon', 'Tendón', 'pans', 2],
        ['Tripe', 'Callos', 'pans', 2],
        ['Fish Balls', 'Bolitas de Pescado', 'pans', 2],
        ['Calamari (Squid)', 'Calamar', 'pans', 2],
        ['Imitation Crab', 'Cangrejo de Imitación', 'pans', 2],
        ['Scallops', 'Vieiras', 'pans', 2],
        ['Peruvian Chicken', 'Pollo Peruano', 'pans', 2],
        ['Carne Asada', 'Carne Asada', 'pans', 2],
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
        ['Thai Basil', 'Albahaca Tailandesa', 'pans', 2],
        ['Bean Sprouts', 'Germinado de Soya', 'pans', 2],
        ['Lime Wedges', 'Gajos de Limón', 'pans', 2],
        ['Mint', 'Menta', 'pans', 2],
        ['Pho Plates (herbs & sprouts)', 'Platos de Pho (hierbas y germinado)', 'plates', 2],
        ['Spring Mix', 'Mezcla de Lechugas', 'pans', 2],
        ['Carrots', 'Zanahorias', 'pans', 2],
        ['Broccoli', 'Brócoli', 'pans', 2],
        ['King Oyster Mushroom', 'Hongo Ostra Rey', 'pans', 2],
        ['Oyster Mushroom', 'Hongo Ostra', 'pans', 2],
        ['Onion Mix', 'Mezcla de Cebolla', 'pans', 2],
        ['Fried Onions', 'Cebolla Frita', 'pans', 2],
        ['Minced Garlic', 'Ajo Picado', 'tubs', 2],
        ['Minced Ginger', 'Jengibre Picado', 'tubs', 2],
        ['Minced Lemongrass', 'Limoncillo Picado', 'tubs', 2],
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
        ['Chili Oil', 'Aceite de Chile', 'bottles', 2],
        ['Buffalo Sweet Chili', 'Buffalo Chile Dulce', 'pans', 2],
        ['Peruvian Chicken Marinade', 'Marinada de Pollo Peruano', 'buckets', 2],
        ['Ají Verde', 'Ají Verde', 'bottles', 2],
        ['Salsa Aguacate', 'Salsa de Aguacate', 'bottles', 2],
        ['Salsa Vegana', 'Salsa Vegana', 'bottles', 2],
    ],
    foh: [
        ['Portion Vietnamese Vinaigrette', 'Porcionar Vinagreta Vietnamita', 'cups', 3],
        ['Portion Vegan Vinaigrette', 'Porcionar Vinagreta Vegana', 'cups', 3],
        ['Portion Hoisin', 'Porcionar Hoisin', 'cups', 3],
        ['Portion Peanut Sauce', 'Porcionar Salsa de Cacahuate', 'cups', 3],
        ['Portion Spicy Peanut Sauce', 'Porcionar Salsa Picante de Cacahuate', 'cups', 3],
        ['Portion DD Dressing', 'Porcionar Aderezo DD', 'cups', 3],
        ['Portion Spicy DD', 'Porcionar DD Picante', 'cups', 3],
        ['Portion Sweet Chili', 'Porcionar Chile Dulce', 'cups', 3],
        ['Portion Creamy Sweet Chili', 'Porcionar Chile Dulce Cremoso', 'cups', 3],
        ['Portion Lime Ranch', 'Porcionar Ranch de Limón', 'cups', 3],
        ['Portion Chili Oil', 'Porcionar Aceite de Chile', 'cups', 3],
    ],
    rice: [
        ['Fried Rice (base)', 'Arroz Frito (base)', 'pans'],
        ['Salsa Fried Rice', 'Arroz Frito con Salsa', 'pans'],
        ['Vermicelli Noodles', 'Fideos de Arroz', 'tubs'],
        ['Lo Mein Noodles (portioned)', 'Fideos Lo Mein (porcionados)', 'pans'],
        ['Jasmine Rice', 'Arroz Jazmín', 'pans', 2],
        ['Brown Rice', 'Arroz Integral', 'pans', 2],
        ['Bao Buns (steamed)', 'Pan Bao (al vapor)', 'bags', 2],
    ],
    drinks: [
        ['Thai Tea', 'Té Tailandés', 'gallons'],
        ['Vietnamese Coffee', 'Café Vietnamita', 'gallons'],
        ['Lychee Limeade', 'Limonada de Lichi', 'gallons'],
        ['Matcha', 'Matcha', 'batches'],
        ['Masala Chai', 'Masala Chai', 'gallons'],
        ['Coconut Condensed Milk', 'Leche Condensada de Coco', 'bottles'],
        ['Boba (cooked)', 'Boba (cocida)', 'batches'],
        ['Brewed Tea', 'Té Preparado', 'gallons', 2],
        ['Assam Tea', 'Té Assam', 'gallons', 2],
        ['Simple Syrup', 'Jarabe Simple', 'bottles', 2],
        ['Brown Sugar Syrup', 'Jarabe de Azúcar Morena', 'bottles', 2],
        ['Pandan Foam', 'Espuma de Pandan', 'bottles', 2],
        ['Banana Foam', 'Espuma de Plátano', 'bottles', 2],
        ['Cheesecake Mousse', 'Mousse de Cheesecake', 'bottles', 2],
        ['Strawberry Purée', 'Puré de Fresa', 'bottles', 2],
        ['Blueberry Purée', 'Puré de Arándano', 'bottles', 2],
    ],
    sweets: [
        ['Flan', 'Flan', 'orders'],
        ['Tres Leches Cake', 'Pastel Tres Leches', 'pans'],
        ['Viet Coffee Tres Leches', 'Tres Leches de Café Vietnamita', 'pans'],
        ['Chocolate Cake (vegan)', 'Pastel de Chocolate (vegano)', 'cakes'],
        ['Churro Ganache', 'Ganache para Churros', 'bottles'],
        ['Cinnamon Sugar', 'Azúcar con Canela', 'tubs'],
        ['Iced Oatmeal Cookies', 'Galletas de Avena', 'trays'],
        ['Pumpkin Purée', 'Puré de Calabaza', 'tubs', 2],
        ['Pumpkin Caramel Sauce', 'Salsa de Caramelo de Calabaza', 'bottles', 2],
        ['Pumpkin Caramel Foam', 'Espuma de Caramelo de Calabaza', 'bottles', 2],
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
            if (!out[id]) out[id] = { en, es, sec, unit, order: (SEC_BASE[sec] || 0) + i, by: 'system', atISO: null };
        });
    }
    for (const en of FOH_MADE) out[slugId(en)].side = 'foh';
    return out;
}

/**
 * Seed rows newer than `fromVersion` that this store's list doesn't have yet.
 * Never re-adds an older row the team deleted, and skips a name the team
 * already added themselves (accent/case-insensitive). Each new row is slotted
 * right after the nearest earlier seed row that's still on the list.
 * Returns { id: item }.
 */
export function seedUpgradeItems(existing, fromVersion) {
    const have = existing && typeof existing === 'object' ? existing : {};
    const fold = (x) => String(x || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim();
    const names = new Set(Object.values(have).map(it => fold(it?.en)));
    const from = Number(fromVersion) || 1;
    const out = {};
    for (const [sec, rows] of Object.entries(SEED)) {
        let prevOrder = (SEC_BASE[sec] || 0) - 1, step = 0;
        for (const [en, es, unit, since = 1] of rows) {
            const id = slugId(en);
            const cur = have[id] || out[id];
            if (cur) { if (Number.isFinite(cur.order) && cur.sec === sec) { prevOrder = cur.order; step = 0; } continue; }
            if (since <= from || names.has(fold(en))) continue;
            step += 1;
            out[id] = { en, es, sec, unit, order: prevOrder + step / 100, by: 'system', atISO: null };
            names.add(fold(en));
        }
    }
    return out;
}
/** v3: the sauces front of house makes, if this store still has them where
 *  they started and nobody picked a side. Returns the ids to flip. */
export function seedUpgradeSides(existing, fromVersion) {
    if ((Number(fromVersion) || 1) >= 3) return [];
    return FOH_MADE.map(slugId).filter(id => { const it = existing?.[id]; return it && it.en && it.sec === 'sauces' && !it.side; });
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
// Units are typed in English; show them in Spanish for Spanish readers.
const UNIT_ES = { pan: 'bandeja', pans: 'bandejas', tray: 'charola', trays: 'charolas', tub: 'bote', tubs: 'botes',
    bottle: 'botella', bottles: 'botellas', bucket: 'cubeta', buckets: 'cubetas', bag: 'bolsa', bags: 'bolsas',
    gallon: 'galón', gallons: 'galones', batch: 'tanda', batches: 'tandas', quart: 'cuarto', quarts: 'cuartos',
    plate: 'plato', plates: 'platos', piece: 'pieza', pieces: 'piezas', case: 'caja', cases: 'cajas',
    cup: 'vasito', cups: 'vasitos', container: 'recipiente', containers: 'recipientes', lb: 'lb', lbs: 'lbs', each: 'c/u', jar: 'frasco', jars: 'frascos', rolls: 'rollos' };
export function unitLabel(unit, es) {
    const u = String(unit || '').trim();
    if (!es || !u) return u;
    return UNIT_ES[u.toLowerCase()] || u;
}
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
    const end = addDays(startKey, 5);   // Mon–Sat (closed Sundays)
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
            ...placeItem(it.sec, it.side),   // sec (where it shows), side, home
            unit: String(it.unit || '').trim(),
            order: Number.isFinite(it.order) ? it.order : 999,
            by: it.by || '', atISO: it.atISO || null,
        });
    }
    return out;
}
export function normalizePick(p) {
    if (!p || typeof p !== 'object') return null;
    // A real mark always has its stamp. A pick with only stray fields (a
    // day/need write that raced a teammate's ✕) is ignored, not resurrected.
    if (!p.atISO && !p.by) return null;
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

// ── One list per week ─────────────────────────────────────────────────
const _isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
/** JSON with sorted keys — Firestore doesn't keep key order. */
export function stableKey(v) {
    if (!_isObj(v)) return Array.isArray(v) ? `[${v.map(stableKey).join(',')}]` : JSON.stringify(v ?? null);
    return `{${Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + stableKey(v[k])).join(',')}}`;
}
/** Which week an old single-list mark belongs to: the week it's needed, else
 *  the week it's being prepped, else (finished) the week it was made, else now. */
export function weekOfPick(raw, today) {
    const cur = planWeekStart(today);
    const p = normalizePick(raw);
    if (!p) return cur;
    if (p.need && p.need >= cur) return planWeekStart(p.need);
    const open = p.days.filter(d => !p.done[d]);
    const next = open.find(d => d >= today);
    if (next) return planWeekStart(next);
    if (!open.length && p.days.length) return planWeekStart(p.days[p.days.length - 1]);
    return cur;
}
/** `keep` wins; anything it left blank is filled from `add`; days/done are joined. */
export function mergePick(keep, add) {
    const a = _isObj(keep) ? keep : {}, b = _isObj(add) ? add : {};
    const out = { ...b, ...a };
    for (const k of ['by', 'atISO', 'need', 'qty', 'note']) if (!a[k] && b[k]) out[k] = b[k];
    out.days = { ...(b.days || {}), ...(a.days || {}) };
    out.done = { ...(b.done || {}), ...(a.done || {}) };
    return out;
}
/** The doc's weeks with any old-style `picks` folded in. Pure — returns
 *  { weeks, moved: [[wk, id]] }; `moved` is what a migration has to write. */
export function weeksWithLegacy(rawWeeks, legacyPicks, today) {
    const weeks = {}, moved = [];
    if (_isObj(rawWeeks)) for (const [wk, m] of Object.entries(rawWeeks)) if (isDayKey(wk) && _isObj(m)) weeks[wk] = m;
    for (const [id, p] of Object.entries(_isObj(legacyPicks) ? legacyPicks : {})) {
        if (!normalizePick(p)) continue;
        const wk = weekOfPick(p, today);
        weeks[wk] = { ...(weeks[wk] || {}), [id]: mergePick(weeks[wk]?.[id], p) };
        moved.push([wk, id]);
    }
    return { weeks, moved };
}
export const weeksBetween = (from, to) => Math.round((keyToDate(to) - keyToDate(from)) / (7 * 86400000));
/** A fresh copy of a mark for another week: same weekdays, nothing made yet.
 *  Days that would land before today are dropped. */
export function shiftPick(raw, nWeeks, today, { onlyOpen = false } = {}) {
    const p = normalizePick(raw);
    if (!p) return null;
    const days = {};
    for (const d of p.days) {
        if (onlyOpen && p.done[d]) continue;
        const k = addDays(d, nWeeks * 7);
        if (k >= today && !isClosedDay(k)) days[k] = true;
    }
    const need = p.need ? addDays(p.need, nWeeks * 7) : null;
    return { by: p.by, atISO: p.atISO, need: need && need >= today ? need : null, qty: p.qty, note: p.note, days, done: {} };
}
/** Every prep day on it is marked made. */
export const isMade = (p) => !!p && p.days.length > 0 && p.days.every(d => p.done[d]);
/**
 * Move a list (or just `onlyIds`) from one week to another. Made items stay
 * where they were made; a half-made one leaves its made days behind. Days
 * move along by whole weeks — except an item already dated for the target
 * week (kept as is), or out of a week that's over, where the old dates mean
 * nothing and only days still ahead are kept.
 * An item already on the target list keeps what that list says.
 * Returns { ids, changes: [{ wk, id, before, after }] } (after null = delete).
 */
export function planMove(weeks, from, to, today, onlyIds = null) {
    const src = weeks?.[from] || {}, dst = weeks?.[to] || {};
    const only = onlyIds ? new Set(onlyIds) : null;
    const shift = from < planWeekStart(today) ? 0 : weeksBetween(from, to);
    const inTarget = (d) => !!d && d >= to && d <= addDays(to, 5);
    // Marked on this week's list but already dated for the week it's moving
    // to (needed Monday, prepped this Saturday)? Then its dates are right.
    const fits = (p) => (p.need ? inTarget(p.need) : inTarget(p.days.find(d => !p.done[d])));
    const ids = [], changes = [];
    if (from === to) return { ids, changes };
    for (const [id, raw] of Object.entries(src)) {
        if (only && !only.has(id)) continue;
        const p = normalizePick(raw);
        if (!p || isMade(p)) continue;
        const add = shiftPick(raw, fits(p) ? 0 : shift, today, { onlyOpen: true });
        const doneDays = p.days.filter(d => p.done[d]);
        const left = doneDays.length ? { ...raw, days: Object.fromEntries(doneDays.map(d => [d, true])) } : null;
        ids.push(id);
        changes.push({ wk: from, id, before: raw, after: left });
        changes.push({ wk: to, id, before: dst[id] ?? null, after: mergePick(dst[id], add) });
    }
    return { ids, changes };
}
/** Undo a move — only for items nobody has touched since. */
export function planUndo(weeks, changes) {
    const bad = new Set(changes.filter(c => stableKey(weeks?.[c.wk]?.[c.id]) !== stableKey(c.after)).map(c => c.id));
    return changes.filter(c => !bad.has(c.id)).map(c => ({ wk: c.wk, id: c.id, before: c.after, after: c.before }));
}
/** Not finished on a week's list (for the "left over from last week" bar). */
export function unfinishedIds(weekPicks, hasItem = () => true) {
    return Object.entries(weekPicks || {}).filter(([id, raw]) => { const p = normalizePick(raw); return p && hasItem(id) && !isMade(p); }).map(([id]) => id);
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

export const foldName = (x) => String(x || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim();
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
const bySideThenName = (a, b) => (a.item.side === 'foh' ? 1 : 0) - (b.item.side === 'foh' ? 1 : 0) || a.item.en.localeCompare(b.item.en);
export function buildWeekCalendar(rows, weekKeys) {
    const set = new Set(weekKeys);
    const cal = Object.fromEntries(weekKeys.map(k => [k, { prep: [], due: [] }]));
    for (const r of rows) {
        for (const d of r.pick.days) if (set.has(d)) cal[d].prep.push(r);
        if (r.pick.need && set.has(r.pick.need)) cal[r.pick.need].due.push(r);
    }
    for (const k of weekKeys) {
        cal[k].prep.sort(bySideThenName);
        cal[k].due.sort(bySideThenName);
    }
    return cal;
}

// ── Printing ──────────────────────────────────────────────────────────
export const escapeHtml = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const esc = escapeHtml;

function printShell(title, body, { landscape = false, es = false, portraitGrid = false, cols = 6 } = {}) {
    return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>
        *{box-sizing:border-box} body{font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;margin:0;padding:16px;color:#111}
        h1{font-size:19px;margin:0 0 2px} .wk{font-size:15px;font-weight:700;color:#255a37;white-space:nowrap} .meta{font-size:11px;color:#555;margin-bottom:12px}
        h2{font-size:13px;margin:14px 0 4px;padding:4px 8px;background:#e8f1ea;border-left:4px solid #255a37;-webkit-print-color-adjust:exact;print-color-adjust:exact}
        table{width:100%;border-collapse:collapse} table.fx{table-layout:fixed} td{overflow-wrap:anywhere} th{font-size:10px;text-align:left;color:#555;border-bottom:1.5px solid #333;padding:3px 6px;text-transform:uppercase;letter-spacing:.03em}
        td{font-size:12px;padding:4px 6px;border-bottom:1px solid #ddd;vertical-align:top}
        td.box{width:22px;font-size:15px;line-height:1} td.s{font-size:10px;color:#555} td.w{white-space:nowrap}
        tr.on td{background:#fff7d6;-webkit-print-color-adjust:exact;print-color-adjust:exact} tr{break-inside:avoid}
        .note{font-size:10px;color:#555;font-style:italic}
        ${portraitGrid ? '.cal{display:grid;grid-template-columns:repeat(3,1fr);gap:6px} .day{min-height:' + (cols > 6 ? 270 : 420) + 'px!important}' : '.cal{display:grid;grid-template-columns:repeat(' + cols + ',1fr);gap:6px}'}
        .day{border:1px solid #999;border-radius:6px;min-height:300px;break-inside:avoid;overflow:hidden}
        .day h3{margin:0;font-size:11px;background:#255a37;color:#fff;padding:4px 6px;-webkit-print-color-adjust:exact;print-color-adjust:exact}
        .day.today h3{background:#b45309}
        .day ul{list-style:none;margin:0;padding:4px 6px} .day li{font-size:10.5px;padding:2px 0;border-bottom:1px dotted #ccc}
        .sb{font-size:15px;font-weight:800;color:#fff;background:#255a37;padding:5px 9px;margin:16px 0 6px;border-radius:4px;break-after:avoid;-webkit-print-color-adjust:exact;print-color-adjust:exact} .sb span{font-weight:500}
        .day li.sd{font-size:9px;font-weight:800;color:#255a37;text-transform:uppercase;border:0;padding:4px 0 1px}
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
function header(title, { storeLabel, staffName, now, extra, es, weekLabel, side }) {
    return `<h1>${esc(title)}${side === 'foh' || side === 'boh' ? ' · ' + esc(sideLabel(side, es)) : ''}${storeLabel ? ' — ' + esc(storeLabel) : ''}${weekLabel ? ` <span class="wk">${es ? 'Semana' : 'Week of'} ${esc(weekLabel)}</span>` : ''}</h1>
        <div class="meta">${es ? 'Impreso' : 'Printed'} ${esc(printStamp(now))}${staffName ? ` · ${es ? 'por' : 'by'} ` + esc(staffName) : ''}${extra ? ' · ' + esc(extra) : ''}</div>`;
}
const sideBar = (x, es, n) => `<div class="sb">${esc(sideLabel(x, es))} <span>(${n})</span></div>`;
const nm = (it, es) => (es ? (it.es || it.en) : it.en);
const daysText = (pick, es) => pick.days.map(d => dayLabel(d, es) + (pick.done[d] ? ' ✓' : '')).join(', ');

// Every sheet takes side: 'all' (default) | 'foh' | 'boh'.
/** Whole list — every item by section, a ☐ to tick, picked ones shaded. */
export function buildFullListHtml({ items: all, picks, es, storeLabel, staffName, weekLabel = '', now = new Date(), side = 'all' }) {
    const items = side === 'all' ? all : all.filter(i => i.side === side);
    const nPicked = items.filter(i => picks[i.id]).length;
    let body = header(es ? 'Lista de Prep' : 'Prep List', { es, side, storeLabel, staffName, now, weekLabel, extra: `${items.length} ${es ? 'artículos' : 'items'} · ${nPicked} ${es ? 'para preparar' : 'to prep'}` });
    // Kitchen's sections first, then front of house's — each side under its own bar.
    for (const x of SIDES) {
      const mine = items.filter(i => i.side === x);
      if (!mine.length) continue;
      if (side === 'all') body += sideBar(x, es, mine.length);
      for (const g of groupBySection(mine)) {
        body += `<h2>${esc(g.section.icon)} ${esc(es ? g.section.es : g.section.en)}</h2><table class="fx"><colgroup><col style="width:24px"><col style="width:34%"><col style="width:9%"><col style="width:22%"><col style="width:11%"><col></colgroup><tr><th></th><th>${es ? 'Artículo' : 'Item'}</th><th>${es ? 'Unidad' : 'Unit'}</th><th>${es ? 'Marcado por' : 'Picked by'}</th><th>${es ? 'Para' : 'Need by'}</th><th>${es ? 'Días de prep' : 'Prep days'}</th></tr>`;
        for (const it of g.items) {
            const p = picks[it.id];
            body += `<tr class="${p ? 'on' : ''}"><td class="box">${p ? '■' : '☐'}</td><td>${esc(nm(it, es))}${p && p.qty ? ` <b>· ${esc(p.qty)}</b>` : ''}</td><td class="s">${esc(unitLabel(it.unit, es))}</td><td class="s">${p ? esc(stampLine(p.by, p.atISO)) : ''}</td><td class="s w">${p && p.need ? esc(dayLabel(p.need, es)) : ''}</td><td class="s">${p ? esc(daysText(p, es)) : ''}</td></tr>`;
        }
        body += `</table>`;
      }
    }
    return printShell(es ? 'DD Mau Lista de Prep' : 'DD Mau Prep List', body, { es });
}

/** The To-prep list — only the picked lines, with their plan. With both sides
 *  on it, the kitchen's lines come first, then front of house's. */
export function buildPickedHtml({ rows: all, es, storeLabel, staffName, today, weekLabel = '', now = new Date(), title = '', side = 'all' }) {
    const rows = onSide(all, side);
    // title: set when printing a History entry (when it was saved).
    let body = header(title ? `${es ? 'Historial' : 'History'} · ${title}` : (es ? 'Para Preparar' : 'To Prep'), { es, side, storeLabel, staffName, now, weekLabel, extra: `${rows.length} ${es ? 'artículos' : 'items'}` });
    const parts = SIDES.map(x => [x, onSide(rows, x)]).filter(([, r]) => r.length);
    for (const [x, part] of parts.length > 1 ? parts : [[null, rows]]) {
        if (x) body += sideBar(x, es, part.length);
        body += `<table class="fx"><colgroup><col style="width:24px"><col style="width:30%"><col style="width:12%"><col style="width:11%"><col style="width:18%"><col></colgroup><tr><th></th><th>${es ? 'Artículo' : 'Item'}</th><th>${es ? 'Cantidad' : 'Amount'}</th><th>${es ? 'Para' : 'Need by'}</th><th>${es ? 'Días de prep' : 'Prep days'}</th><th>${es ? 'Marcado por' : 'Picked by'}</th></tr>`;
        for (const r of sortPicked(part, today)) {
            const p = r.pick;
            const st = pickStatus(p, today);
            body += `<tr><td class="box">${st === 'done' ? '☑' : '☐'}</td><td>${esc(nm(r.item, es))}${p.note ? `<div class="note">${esc(p.note)}</div>` : ''}</td><td>${esc(p.qty || unitLabel(r.item.unit, es) || '')}</td><td class="w">${p.need ? esc(dayLabel(p.need, es)) : '—'}</td><td>${p.days.length ? esc(daysText(p, es)) : (es ? '— sin día —' : '— no day —')}</td><td class="s">${esc(stampLine(p.by, p.atISO))}</td></tr>`;
        }
        body += `</table>`;
    }
    return printShell(es ? 'DD Mau Para Preparar' : 'DD Mau To Prep', body, { es });
}

/** Week calendar, landscape. weekKeys = Mon–Sat, or 7 days with the Saturday
 *  before in front when some of the list is prepped early. */
// portraitGrid: the iOS/Android app printer ignores @page landscape, so the
// app prints the week as 3 days × 2 rows on a portrait page instead.
export function buildCalendarHtml({ rows: all, weekKeys, es, storeLabel, staffName, today, now = new Date(), portraitGrid = false, side = 'all' }) {
    const rows = onSide(all, side);
    const cal = buildWeekCalendar(rows, weekKeys);
    const split = side === 'all' && SIDES.every(x => weekKeys.some(k => cal[k].prep.some(r => r.item.side === x)));   // both teams on it → name each
    let body = header(es ? 'Calendario de Prep' : 'Prep Week', { es, side, storeLabel, staffName, now, extra: weekRangeLabel(weekKeys[weekKeys.length - 6], es) });
    body += `<div class="cal">`;
    for (const k of weekKeys) {
        const c = cal[k];
        body += `<div class="day${k === today ? ' today' : ''}"><h3>${esc(weekdayLong(k, es))} ${esc(monthDay(k))}</h3><ul>`;
        if (!c.prep.length) body += `<li style="color:#aaa;border:0">—</li>`;
        let at = null;
        for (const r of c.prep) {
            const d = r.pick.done[k];
            if (split && r.item.side !== at) { at = r.item.side; body += `<li class="sd">${esc(sideLabel(at, es))}</li>`; }
            body += `<li class="${d ? 'd' : ''}">${d ? '✓' : '☐'} ${esc(nm(r.item, es))}${r.pick.qty ? ` · ${esc(r.pick.qty)}` : ''}</li>`;
        }
        body += `</ul>`;
        if (c.due.length) body += `<div class="due">⏰ ${es ? 'Se necesita' : 'Needed'}: ${c.due.map(r => esc(nm(r.item, es))).join(', ')}</div>`;
        body += `</div>`;
    }
    body += `</div>`;
    return printShell(es ? 'DD Mau Calendario de Prep' : 'DD Mau Prep Week', body, { landscape: !portraitGrid, es, portraitGrid, cols: weekKeys.length });
}

// ── History (Clear & save / Clear made / Put back) ───────────────────────────
// A history entry is a frozen copy of the marks at that moment plus the
// names of those items (so it still reads right after an item is renamed
// or deleted). Stored at prepHistory_{loc}/{autoId}.
export function snapshotPicks(rawPicks, rawItems, onlyIds = null) {
    const picks = {}, items = {};
    const only = onlyIds ? new Set(onlyIds) : null;
    for (const [id, p] of Object.entries(rawPicks || {})) {
        if (only && !only.has(id)) continue;
        if (!normalizePick(p)) continue;                 // stray / half-written pick
        const it = rawItems?.[id];
        if (!it || !String(it.en || '').trim()) continue; // item gone — nothing readable to keep
        picks[id] = JSON.parse(JSON.stringify(p));
        items[id] = { en: String(it.en), es: String(it.es || it.en), sec: SECTION_KEYS.has(it.sec) ? it.sec : 'other', unit: String(it.unit || ''), ...(it.side ? { side: it.side } : {}) };
    }
    return { picks, items, count: Object.keys(picks).length };
}

/**
 * What "Put back" writes: every saved mark that ISN'T marked right now
 * (current marks always win), re-adding an item to the list if it was
 * deleted since (matched by name first, so no duplicates).
 * Returns { items: {id: item}, picks: {id: pick} }.
 */
export function planRestore(snap, curItems, curPicks) {
    const fold = (x) => String(x || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim();
    const cur = curItems || {};
    const byName = new Map(Object.entries(cur).filter(([, it]) => it && it.en).map(([id, it]) => [fold(it.en), id]));
    const outItems = {}, outPicks = {};
    for (const [id, p] of Object.entries(snap?.picks || {})) {
        const saved = snap.items?.[id];
        let target = cur[id] && cur[id].en ? id : byName.get(fold(saved?.en));
        if (!target) {
            if (!saved) continue;
            target = id;
            outItems[id] = { en: saved.en, es: saved.es || saved.en, sec: saved.sec || 'other', unit: saved.unit || '', order: 999, by: 'restore', atISO: null, ...(saved.side ? { side: saved.side } : {}) };
            byName.set(fold(saved.en), id);
        }
        if (normalizePick(curPicks?.[target]) || outPicks[target]) continue;  // marked now → keep today's
        outPicks[target] = p;
    }
    return { items: outItems, picks: outPicks };
}

/**
 * A saved list, ready to put back on week `to`. Same week → exactly as it was
 * saved. Another week → a fresh copy (same weekdays, nothing made yet), so an
 * old list can be reused.
 */
export function retargetSnapshot(snap, from, to, today, { by = '', atISO = null } = {}) {
    if (!isDayKey(from)) {   // a save from before lists had a week: go by its dates
        const ds = Object.values(snap?.picks || {}).map(normalizePick).filter(Boolean).flatMap(p => [...p.days, p.need]).filter(Boolean).sort();
        if (!ds.length) return snap;
        from = planWeekStart(ds[ds.length - 1]);
    }
    if (from === to) return snap;
    const n = weeksBetween(from, to), picks = {};
    for (const [id, p] of Object.entries(snap?.picks || {})) {
        const x = shiftPick(p, n, today);
        if (x) picks[id] = { ...x, by: by || x.by, atISO: atISO || x.atISO };
    }
    return { ...snap, picks };
}

/** Week starts for the week-chip strip: a couple back, several ahead. */
export function weekChipKeys(today, back = 2, ahead = 8, include = null) {
    const base = planWeekStart(today);
    const out = [];
    for (let i = -back; i <= ahead; i++) out.push(addDays(base, i * 7));
    if (include && !out.includes(include)) { out.push(include); out.sort(); }
    return out;
}

/** { weekStartKey: how many items are on that week's list }. */
export function plannedCountByWeek(rows) {
    const out = {};
    for (const r of rows || []) out[r.wk] = (out[r.wk] || 0) + 1;
    return out;
}

/**
 * Rows for items that were made and then cleared off To prep (kept in
 * History), so scrolling back to a past week still shows what got made.
 * Only "made" days are kept. Skips a day a live row already shows.
 */
export function archivedMadeRows(entries, liveRows) {
    const liveDays = new Set();
    for (const r of liveRows || []) for (const d of r.pick?.days || []) liveDays.add(`${r.id}|${d}`);
    const seen = new Set();
    const out = [];
    for (const e of entries || []) {
        if (e.kind !== 'made' && e.kind !== 'clear' && e.kind !== 'auto') continue;
        for (const [id, p] of Object.entries(e.picks || {})) {
            const pick = normalizePick(p);
            const it = e.items?.[id];
            if (!pick || !it) continue;
            const days = pick.days.filter(d => pick.done[d] && !liveDays.has(`${id}|${d}`) && !seen.has(`${id}|${d}`));
            if (!days.length) continue;
            days.forEach(d => seen.add(`${id}|${d}`));
            out.push({ id: `${e.id}:${id}`, archived: true, item: { id, en: it.en, es: it.es || it.en, ...placeItem(it.sec, it.side), unit: it.unit, order: 0 }, pick: { ...pick, days, need: null } });
        }
    }
    return out;
}
