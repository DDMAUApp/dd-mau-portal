// ESM copy of functions/nameMatch.js — KEEP IN SYNC (nameMatch.test.js checks both).
export function foldName(s) {
    return String(s || '')
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .toLowerCase().replace(/[^a-z0-9\s'-]/g, ' ').replace(/[-']/g, ' ')
        .trim().replace(/\s+/g, ' ');
}

// Andrew 2026-12-08: a loose match needs the SAME first name AND the SAME
// last name — only middle names may differ. No last-name-only, no
// first-name-only, no spelling-variant guesses.
function looseRule(toastWords, appWords) {
    if (toastWords.length < 2 || appWords.length < 2) return 0;
    const tf = toastWords[0], tl = toastWords[toastWords.length - 1];
    const af = appWords[0], al = appWords[appWords.length - 1];
    return tf === af && tl === al ? 2 : 0;
}

// Returns Map(toastName → appName) for every Toast name that pairs up.
// `manual` (optional, Admin → POS match, 2026-12-11): Map or object of
// foldName(toastName) → appName (an owner's link — always wins, even to
// someone not in appNames) or null ("not this person / not staff" — never
// matched, not even exactly). Manual links are decided before any rule runs.
export function buildNameMatcher(toastNames, appNames, manual = null) {
    const apps = [];
    const seenApp = new Set();
    for (const n of appNames || []) {
        const f = foldName(n);
        if (!f || seenApp.has(f)) continue;
        seenApp.add(f);
        apps.push({ name: n, fold: f, words: f.split(' ') });
    }
    const exact = new Map(apps.map(a => [a.fold, a.name]));
    const out = new Map();
    const pending = [];
    const claimed = new Set();
    const man = manual instanceof Map ? manual : new Map(Object.entries(manual || {}));
    // A manually linked app person is taken: no loose rule may hand them a
    // second Toast name.
    for (const v of man.values()) if (v) claimed.add(v);
    for (const t of new Set(toastNames || [])) {
        const f = foldName(t);
        if (!f) continue;
        if (man.has(f)) { const v = man.get(f); if (v) out.set(t, v); continue; }
        if (exact.has(f)) { out.set(t, exact.get(f)); claimed.add(exact.get(f)); continue; }
        pending.push({ name: t, words: f.split(' ') });
    }
    const proposals = new Map(); // appName → [toastName]
    const pick = new Map();
    for (const p of pending) {
        let best = 0, hits = [];
        for (const a of apps) {
            if (claimed.has(a.name)) continue;
            const r = looseRule(p.words, a.words);
            if (!r) continue;
            if (!best || r < best) { best = r; hits = [a.name]; }
            else if (r === best) hits.push(a.name);
        }
        if (hits.length !== 1) continue;
        pick.set(p.name, hits[0]);
        if (!proposals.has(hits[0])) proposals.set(hits[0], []);
        proposals.get(hits[0]).push(p.name);
    }
    for (const [t, a] of pick) if (proposals.get(a).length === 1) out.set(t, a);
    return out;
}

