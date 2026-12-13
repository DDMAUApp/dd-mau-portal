// DD Mau Sauce Log — default sauce list.
//
// FOH refills these from BOH's prep. The Sauce Log is a daily "what do we
// need made" channel between front and back of house. Default list = the
// sauces on the menu caddy + a few sandwich sauces. Admin can add/remove
// from the Sauce Log tab itself.
//
// Each sauce has:
//   id          — stable string used as the request key
//   nameEn/Es   — bilingual display name
//   recipe      — optional cross-reference into the master recipe book
//                 (the sauce log shows a "recipe" link if set)
//   defaultBatches — optional default count when FOH first requests
//   notes       — optional one-line note shown under the name

export const DEFAULT_SAUCES = [
    { id: "viet-vinaigrette",  nameEn: "Vietnamese Vinaigrette",  nameEs: "Vinagreta Vietnamita",     recipe: "Vietnamese Vinaigrette" },
    { id: "vegan-vinaigrette", nameEn: "Vegan Vinaigrette",        nameEs: "Vinagreta Vegana",         recipe: "Vegan Vietnamese Vinaigrette" },
    { id: "hoisin",            nameEn: "Hoisin (house)",           nameEs: "Hoisin (casa)",            recipe: "Hoisin Sauce" },
    { id: "peanut",            nameEn: "Peanut Sauce",             nameEs: "Salsa de Cacahuate",       recipe: "Peanut Butter Sauce" },
    { id: "spicy-peanut",      nameEn: "Spicy Peanut Sauce",       nameEs: "Salsa Picante de Cacahuate", recipe: "Spicy Peanut Butter Sauce" },
    { id: "dd-dressing",       nameEn: "DD Dressing",              nameEs: "DD Dressing",              recipe: "DD Dressing" },
    { id: "spicy-dd",          nameEn: "Spicy DD",                 nameEs: "Spicy DD",                 recipe: "Spicy DD Dressing" },
    { id: "creamy-sweet-chili", nameEn: "Creamy Sweet Chili",      nameEs: "Creamy Sweet Chili" },
    { id: "lime-ranch",        nameEn: "Lime Ranch",               nameEs: "Lime Ranch",               recipe: "Ranch" },
    { id: "sweet-chili",       nameEn: "Sweet Chili",              nameEs: "Sweet Chili",              notes: "Commercial bottle — refill caddy" },
    { id: "sweet-garlic",      nameEn: "Sweet Garlic Wings Sauce", nameEs: "Salsa Dulce de Ajo",       recipe: "Sweet Garlic Wings Sauce" },
    { id: "lo-mein-sauce",     nameEn: "Lo Mein Sauce",            nameEs: "Salsa Lo Mein",            recipe: "Lo Mein Sauce" },
    { id: "pickled-medley",    nameEn: "Pickled Medley",           nameEs: "Pickled Medley",           recipe: "Pickled Medley" },
    { id: "mayo",              nameEn: "Mayo",                     nameEs: "Mayonesa",                 recipe: "Mayo" },
];

// Urgency tiers — FOH picks one when requesting. Drives sort order in BOH
// queue and the chip color.
export const SAUCE_URGENCY = [
    { id: "today",    rank: 0, emoji: "🔴", labelEn: "Today",    labelEs: "Hoy",      chipBg: "bg-red-100 text-red-800 border-red-300" },
    { id: "tomorrow", rank: 1, emoji: "🟡", labelEn: "Tomorrow", labelEs: "Mañana",   chipBg: "bg-yellow-100 text-yellow-800 border-yellow-300" },
    { id: "next",     rank: 2, emoji: "🟢", labelEn: "Next",     labelEs: "Después",  chipBg: "bg-green-100 text-green-800 border-green-300" },
];
export const SAUCE_URGENCY_BY_ID = Object.fromEntries(SAUCE_URGENCY.map(u => [u.id, u]));

// ── Daily rollover (2026-12-12 review) ────────────────────────────────
// The doc keeps a `date`. When it's older than today: yesterday's "made"
// entries go, and still-pending "tomorrow" requests become "today" (their
// day has come). Displays apply this right away (no waiting for the next
// FOH submit); the stored doc is rolled in one transaction.
const _sauceDayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' });
export const sauceDayKey = (d = new Date()) => _sauceDayFmt.format(d);

/** Requests as they should read today. Same object back when nothing changes. */
export function rolledSauceRequests(requests, docDate, todayKey = sauceDayKey()) {
    const reqs = requests || {};
    if (!docDate || docDate === todayKey) return reqs;
    const out = {};
    for (const [id, r] of Object.entries(reqs)) {
        if (!r || r.status !== 'pending') continue;
        out[id] = r.urgency === 'tomorrow' ? { ...r, urgency: 'today' } : r;
    }
    return out;
}

/** Which stored entries a rollover deletes / promotes. null = already today. */
export function planSauceRollover(requests, docDate, todayKey = sauceDayKey()) {
    if (docDate === todayKey) return null;
    const drop = [], promote = [];
    for (const [id, r] of Object.entries(requests || {})) {
        if (!r || r.status !== 'pending') drop.push(id);
        else if (r.urgency === 'tomorrow') promote.push(id);
    }
    return { drop, promote };
}
