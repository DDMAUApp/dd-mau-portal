// Who counted an inventory item, and when.
//
// Andrew 2026-07-31: "for all the inventory lists i want to have time stamps
// for all the items that gets added… i want my name and timestamp to show up
// under the - count window and +. also when we print i want it to show up
// there too."
//
// The data already existed: every count write stamps
// /ops/inventory_{loc}.countMeta[itemId] = { by, at }. It was only ever
// rendered in the Master List view, and nowhere on the printed order sheet.
//
// ⚠ WHY THIS ISN'T JUST `meta.at`: the stored `at` is TIME-ONLY ("3:45 PM"),
// written with toLocaleTimeString. An inventory cart is not a same-day thing —
// it builds across days until the delivery date empties it — so a count made
// on Tuesday renders as a bare "3:45 PM" on Thursday and reads as *today*.
// That's actively misleading on a sheet someone orders from. New writes also
// record `atISO`, which lets us date-qualify anything that isn't from today.
// Legacy rows have no `atISO` and degrade to the bare time, exactly as before.
//
// Everything is anchored to America/Chicago (both stores) rather than device
// local time — the same rule the checklist system uses — so an iPad left on
// the wrong timezone can't shift which day a count belongs to.

const CHI = 'America/Chicago';

// Formatters built ONCE (2026-09-09 perf): a fresh Intl.DateTimeFormat per
// call was the single most expensive thing in an inventory render — ~250 rows
// × several stamps × every tap. Output is byte-identical (node-verified by
// the pinned strings in inventoryStamp.test.js).
const _dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: CHI, year: 'numeric', month: '2-digit', day: '2-digit' });
let _timeFmt = new Intl.DateTimeFormat('en-US', { timeZone: CHI, hour: 'numeric', minute: '2-digit' });
let _monthDayFmt = new Intl.DateTimeFormat('en-US', { timeZone: CHI, month: 'short', day: 'numeric' });
let _stampLang = 'en';
/**
 * Month names in the stamp follow the viewer's language (2026-12-12 review:
 * always English before). Idempotent; call it with the app language before
 * rendering stamps. Switching rebuilds the formatters and drops the cache.
 */
export function setCountStampLanguage(lang) {
    const next = lang === 'es' ? 'es' : 'en';
    if (next === _stampLang) return;
    _stampLang = next;
    const loc = next === 'es' ? 'es-MX' : 'en-US';
    _timeFmt = new Intl.DateTimeFormat(loc, { timeZone: CHI, hour: 'numeric', minute: '2-digit' });
    _monthDayFmt = new Intl.DateTimeFormat(loc, { timeZone: CHI, month: 'short', day: 'numeric' });
    _linesMemo = new WeakMap();
}
const chiDay = (d) => _dayFmt.format(d);
const chiTime = (d) => _timeFmt.format(d);
const chiMonthDay = (d) => _monthDayFmt.format(d);

/**
 * "Jul 31, 3:45 PM" — the date is ALWAYS shown (Andrew 2026-07-31: "lets add
 * the date too"). It briefly only appeared on non-today counts; carrying it
 * every time means a printed sheet is unambiguous on its own, with no "was
 * this today?" inference left to the reader.
 *
 * Returns '' when there's nothing trustworthy to show.
 */
export function formatCountTime(meta, now = new Date()) {
    if (!meta) return '';
    const iso = meta.atISO;
    if (iso) {
        const d = new Date(iso);
        if (!Number.isNaN(d.getTime())) {
            return `${chiMonthDay(d)}, ${chiTime(d)}`;
        }
    }
    // Legacy row (or an unparseable ISO): only a bare time was ever stored, so
    // there is no date to show. Better an honest time-only stamp than a date
    // invented from when the row happened to be read.
    return String(meta.at || '').trim();
}

/**
 * The full "who — when" line, e.g. "Andrew — 3:45 PM".
 * Empty when the item was never counted by anyone.
 */
export function formatCountStamp(meta, now = new Date()) {
    if (!meta) return '';
    const who = String(meta.by || '').trim();
    const when = formatCountTime(meta, now);
    if (!who && !when) return '';
    if (!who) return when;
    if (!when) return who;
    return `${who} — ${when}`;
}

// ── Multiple counters on one item ──────────────────────────────────────
// Andrew 2026-07-31: "if multiple people add items make sure to also add that
// person too. maybe put the count next to the name too."
//
// `by`/`at` are LAST-WRITER-WINS, so on an item two people both touched they
// erase each other — the second person's tap made the first one vanish. The
// write path now also accumulates a per-person tally at
//   countMeta[itemId].who[key] = { n: displayName, q: netQty, t: iso }
// where `q` is that person's NET contribution (atomic increment, so two
// devices counting at once both land).
//
// Negative tallies are kept and shown: "Blanca −2" is exactly the evidence
// that answers Andrew's original question for the audit trail — "why weren't
// eggs ordered but it was on the list before". Only an exact zero is dropped,
// since a person who added and then removed the same amount says nothing.

/**
 * What to write to `who` for one count change.
 *
 * ⚠ THE MIGRATION BUG THIS EXISTS TO FIX (Andrew 2026-07-31: "if someone's
 * name is on the count already and i add to it it only says my name"):
 * an item counted BEFORE per-person tracking has its counter recorded only in
 * the legacy `by` field. The first person to touch it afterwards created a
 * `who` map containing nobody but themselves — and since a non-empty `who`
 * wins over the legacy stamp, the original counter's name silently vanished
 * along with their quantity.
 *
 * So the first time an item gains a `who` map we CREDIT the previous counter
 * with the count that was already there. After that everything is a plain
 * delta.
 *
 * Returns entries of `{ key, name, iso }` plus exactly one of:
 *   • `delta`    — apply as an atomic increment (safe under concurrent taps)
 *   • `absolute` — a one-time seed; there is no prior value to increment
 */
export function contributionWrites(priorMeta, { staffName, prevCount, nextCount, nowIso }) {
    const name = String(staffName || '').trim();
    const myKey = staffKey(name);
    const delta = Number(nextCount) - Number(prevCount);
    const meta = priorMeta || {};
    const who = meta.who;
    const hasWho = who && typeof who === 'object' && Object.keys(who).length > 0;

    const mine = (name && delta !== 0)
        ? [{ key: myKey, name, iso: nowIso, delta }]
        : [];

    if (hasWho) return mine;              // already migrated — normal path

    const legacyName = String(meta.by || '').trim();
    if (!(Number(prevCount) > 0) || !legacyName) return mine;

    const legacyKey = staffKey(legacyName);
    if (legacyKey === myKey) {
        // Same person counted before and is counting again: their tally is
        // simply the new total. Absolute, because incrementing a field that
        // doesn't exist yet would lose the count already on the item.
        return name ? [{ key: myKey, name, iso: nowIso, absolute: Number(nextCount) }] : [];
    }
    return [
        {
            key: legacyKey,
            name: legacyName,
            // ⚠ NOT `|| nowIso`. Counts recorded before atISO existed have ONLY
            // the human time string, so falling back to "now" stamped the
            // previous counter with the CURRENT time — Andrew 2026-07-31: "the
            // first add's time stamp changes to current time not when that
            // person added". We know their clock time, just not the date, so
            // carry the original string through and show that instead of
            // inventing a timestamp.
            iso: meta.atISO || null,
            atText: String(meta.at || '').trim(),
            absolute: Number(prevCount),
        },
        ...mine,
    ];
}

/** Firestore map keys can't carry dots (they'd nest); names can. */
export function staffKey(name) {
    return String(name || '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '') || 'unknown';
}

/**
 * [{ name, qty, when }] oldest-first — reads like a log of who touched it.
 * Falls back to the single legacy by/at stamp (with qty null) when an item
 * predates per-person tracking.
 */
export function listContributors(meta, now = new Date()) {
    if (!meta) return [];
    const who = meta.who;
    if (who && typeof who === 'object') {
        const rows = Object.values(who)
            .filter(v => v && typeof v === 'object')
            .map(v => ({
                name: String(v.n || '').trim(),
                qty: Number(v.q),
                iso: v.t,
                // Fallback display time for a counter migrated from the
                // pre-atISO format — see contributionWrites.
                atText: v.at,
            }))
            .filter(r => r.name && Number.isFinite(r.qty) && r.qty !== 0)
            .sort((a, b) => String(a.iso || '').localeCompare(String(b.iso || '')))
            .map(r => ({
                name: r.name,
                qty: r.qty,
                when: formatCountTime({ atISO: r.iso, at: r.atText }, now),
            }));
        if (rows.length) return rows;
    }
    // Legacy item: one name, no per-person quantity.
    const name = String(meta.by || '').trim();
    const when = formatCountTime(meta, now);
    if (!name && !when) return [];
    return [{ name, qty: null, when }];
}

/** Signed tally shown beside a name: "2", "−2". */
function fmtQty(q) {
    if (q == null) return '';
    return q < 0 ? `\u{2212}${Math.abs(q)}` : String(q);
}

/**
 * One line per person, newline-separated:
 *   "Andrew 2 — Jul 31, 3:45 PM\nBlanca 1 — Jul 31, 4:10 PM"
 *
 * Returned as a STRING (not an array) on purpose: the row components that
 * render it are memo'd, and a fresh array identity every render would defeat
 * the memo across a long list. Strings compare by value.
 */
// Memo keyed by the meta OBJECT (2026-09-09 perf): snapshot-delivered
// countMeta[id] objects keep their identity across the several non-snapshot
// renders between taps, and the output does not depend on `now` (the date is
// always shown — see formatCountTime), so a per-object cache is exact. Only
// the default-`now` call path is memoized; an explicit `now` bypasses it.
let _linesMemo = new WeakMap();
export function formatCountStampLines(meta, now) {
    const useMemo = now === undefined && meta && typeof meta === 'object';
    if (useMemo && _linesMemo.has(meta)) return _linesMemo.get(meta);
    const out = listContributors(meta, now === undefined ? new Date() : now)
        .map(({ name, qty, when }) => {
            const head = qty == null ? name : `${name} ${fmtQty(qty)}`;
            return when ? `${head} — ${when}` : head;
        })
        .join('\n');
    if (useMemo) _linesMemo.set(meta, out);
    return out;
}
