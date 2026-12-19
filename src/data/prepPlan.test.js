import { describe, it, expect } from 'vitest';
import {
    buildSeedItems, slugId, normalizeItems, normalizePicks, groupBySection, matchesSearch,
    addDays, weekStart, weekDays, dayLabel, relDayLabel, chiDayKey,
    pickStatus, suggestPrepDay, sortPicked, buildWeekCalendar,
    buildFullListHtml, buildPickedHtml, buildCalendarHtml, PREP_SECTIONS,
} from './prepPlan';

const pick = (o = {}) => ({ by: 'Andrew', atISO: '2026-12-12T21:45:00Z', need: null, qty: '', note: '', days: [], done: {}, ...o });

describe('seed catalog', () => {
    const seed = buildSeedItems();
    it('has unique, field-path-safe ids and every section is a known one', () => {
        const ids = Object.keys(seed);
        expect(ids.length).toBeGreaterThan(80);
        for (const id of ids) expect(id).toMatch(/^s-[a-z0-9-]+$/);
        const secs = new Set(PREP_SECTIONS.map(s => s.key));
        for (const it of Object.values(seed)) { expect(secs.has(it.sec)).toBe(true); expect(it.en).toBeTruthy(); expect(it.es).toBeTruthy(); }
    });
    it('includes the items Andrew named, in the Freezer', () => {
        expect(seed[slugId('Fried Shrimp Rolls')].sec).toBe('freezer');
        expect(seed[slugId('Crab Rangoons')].sec).toBe('freezer');
    });
    it('slugId strips accents and punctuation', () => {
        expect(slugId('Bánh Mì Meat (traditional)')).toBe('s-banh-mi-meat-traditional');
    });
});

describe('dates (Chicago calendar days)', () => {
    it('addDays crosses months and DST without drifting', () => {
        expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
        expect(addDays('2026-03-07', 1)).toBe('2026-03-08');
        expect(addDays('2026-03-08', 1)).toBe('2026-03-09');
        expect(addDays('2026-11-01', -1)).toBe('2026-10-31');
    });
    it('weeks start Monday; Sunday belongs to the week before', () => {
        expect(weekStart('2026-12-12')).toBe('2026-12-07'); // Sat
        expect(weekStart('2026-12-13')).toBe('2026-12-07'); // Sun
        expect(weekStart('2026-12-14')).toBe('2026-12-14'); // Mon
        expect(weekDays('2026-12-07')).toEqual(['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11', '2026-12-12']); // Mon–Sat, closed Sun
    });
    it('labels', () => {
        expect(dayLabel('2026-12-18', false)).toBe('Fri 12/18');
        expect(dayLabel('2026-12-18', true)).toBe('Vie 12/18');
        expect(relDayLabel('2026-12-12', '2026-12-12', false)).toBe('Today');
        expect(relDayLabel('2026-12-13', '2026-12-12', false)).toBe('Tomorrow');
    });
    it('today is the Chicago date, not UTC', () => {
        // 2026-12-13 03:00 UTC is still Dec 12 in Chicago (UTC-6).
        expect(chiDayKey(new Date('2026-12-13T03:00:00Z'))).toBe('2026-12-12');
    });
});

describe('normalizing Firestore data', () => {
    it('drops junk, defaults the section, sorts days', () => {
        const items = normalizeItems({ a: { en: 'X', sec: 'nope' }, b: { en: '' }, c: null, d: { en: 'Y', sec: 'freezer', es: '' } });
        expect(items.map(i => [i.id, i.sec, i.es])).toEqual([['a', 'other', 'X'], ['d', 'freezer', 'Y']]);
        const picks = normalizePicks({ a: { by: 'A', days: { '2026-12-15': true, '2026-12-14': true, junk: true, '2026-12-16': false }, done: { '2026-12-14': { by: 'B' } }, need: 'bad' } });
        expect(picks.a.days).toEqual(['2026-12-14', '2026-12-15']);
        expect(picks.a.done['2026-12-14'].by).toBe('B');
        expect(picks.a.need).toBeNull();
    });
    it('groups in walk order and searches EN/ES without accents', () => {
        const items = normalizeItems({ a: { en: 'Sweet Chili', es: 'Chile Dulce', sec: 'sauces' }, b: { en: 'Crab Rangoons', es: 'Rangoon de Cangrejo', sec: 'freezer' } });
        expect(groupBySection(items).map(g => g.section.key)).toEqual(['freezer', 'sauces']);
        expect(matchesSearch(items[0], 'dulce')).toBe(true);
        expect(matchesSearch({ en: 'Jalapeños', es: 'Jalapeños' }, 'jalapenos')).toBe(true);
    });
});

describe('planning', () => {
    const today = '2026-12-12';
    it('status: none / ok / late / overdue / done', () => {
        expect(pickStatus(pick(), today)).toBe('none');
        expect(pickStatus(pick({ days: ['2026-12-14'], need: '2026-12-17' }), today)).toBe('ok');
        expect(pickStatus(pick({ days: ['2026-12-18'], need: '2026-12-17' }), today)).toBe('late');
        expect(pickStatus(pick({ days: ['2026-12-10'] }), today)).toBe('overdue');
        expect(pickStatus(pick({ days: ['2026-12-10'], done: { '2026-12-10': { by: 'A' } } }), today)).toBe('done');
    });
    it('suggests the day before it is needed, never before today', () => {
        expect(suggestPrepDay('2026-12-17', today)).toBe('2026-12-16');
        expect(suggestPrepDay('2026-12-13', today)).toBe('2026-12-12');
        expect(suggestPrepDay('2026-12-12', today)).toBe('2026-12-12');
        expect(suggestPrepDay('2026-12-01', today)).toBe('2026-12-12');
        // Needed Monday 12/14 → day before is Sunday (closed) → Saturday 12/12
        expect(suggestPrepDay('2026-12-14', today)).toBe('2026-12-12');
        // Asked on a Sunday for Monday → Monday itself (Saturday is past, Sunday closed)
        expect(suggestPrepDay('2026-12-14', '2026-12-13')).toBe('2026-12-14');
    });
    it('sorts needs-attention first, then soonest', () => {
        const row = (en, p) => ({ id: en, item: { en }, pick: pick(p) });
        const out = sortPicked([
            row('ok later', { days: ['2026-12-16'] }), row('no day', {}), row('ok soon', { days: ['2026-12-13'] }),
            row('missed', { days: ['2026-12-11'] }), row('made', { days: ['2026-12-12'], done: { '2026-12-12': { by: 'A' } } }),
        ], today);
        expect(out.map(r => r.id)).toEqual(['missed', 'no day', 'ok soon', 'ok later', 'made']);
    });
    it('calendar puts each line on its prep days and its due day', () => {
        const wk = weekDays('2026-12-07');
        const rows = [{ id: 'a', item: { en: 'Rolls' }, pick: pick({ days: ['2026-12-08', '2026-12-10', '2026-12-15'], need: '2026-12-11' }) }];
        const cal = buildWeekCalendar(rows, wk);
        expect(cal['2026-12-08'].prep).toHaveLength(1);
        expect(cal['2026-12-10'].prep).toHaveLength(1);
        expect(cal['2026-12-11'].due).toHaveLength(1);
        expect(Object.values(cal).reduce((a, c) => a + c.prep.length, 0)).toBe(2); // 12/15 is next week
    });
});

describe('print sheets', () => {
    const items = normalizeItems({ a: { en: 'Fried Shrimp Rolls', es: 'Rollos', sec: 'freezer', unit: 'trays' }, b: { en: '<b>Mayo</b>', sec: 'sauces' } });
    const picks = { a: pick({ need: '2026-12-17', days: ['2026-12-16'], qty: '2 trays' }) };
    const now = new Date('2026-12-12T21:45:00Z');
    const base = { es: false, storeLabel: 'Webster', staffName: 'Andrew Shih', today: '2026-12-12', now };
    it('whole list: header stamp, every item, picked shaded, HTML escaped', () => {
        const html = buildFullListHtml({ items, picks, ...base });
        expect(html).toContain('Prep List — Webster');
        expect(html).toContain('Printed Sat, Dec 12, 2026, 3:45 PM · by Andrew Shih');
        expect(html).toContain('<tr class="on"><td class="box">■</td><td>Fried Shrimp Rolls <b>· 2 trays</b>');
        expect(html).toContain('Andrew · Dec 12, 3:45 PM');
        expect(html).toContain('&lt;b&gt;Mayo&lt;/b&gt;');
        expect(html).not.toContain('<b>Mayo</b>');
    });
    it('to-prep list and calendar', () => {
        const rows = [{ id: 'a', item: items[0], pick: picks.a }];
        const p = buildPickedHtml({ rows, ...base });
        expect(p).toContain('Wed 12/16');
        expect(p).toContain('Thu 12/17');
        const c = buildCalendarHtml({ rows, weekKeys: weekDays('2026-12-14'), ...base });
        expect(c).toContain('size:landscape');
        expect(c).toContain('Wednesday 12/16');
        expect(c).toContain('☐ Fried Shrimp Rolls · 2 trays');
        expect(c).toContain('Needed</'.slice(0, 6));
    });
});

describe('stable on-screen order', () => {
    it('ignores status/days so a tap never moves the card', async () => {
        const { stableSortPicked } = await import('./prepPlan');
        const row = (en, sec, order, p) => ({ id: en, item: { en, sec, order }, pick: pick(p) });
        const a = [row('Mayo', 'sauces', 13, {}), row('Rolls', 'freezer', 0, { days: ['2026-12-20'] }), row('Rangoons', 'freezer', 1, {})];
        const before = stableSortPicked(a).map(r => r.id);
        a[2].pick.days = ['2026-12-01']; // now "overdue"
        expect(stableSortPicked(a).map(r => r.id)).toEqual(before);
        expect(before).toEqual(['Rolls', 'Rangoons', 'Mayo']);
    });
});

describe('closed Sundays', () => {
    it('plan week, open days', async () => {
        const { planWeekStart, openDaysFrom } = await import('./prepPlan');
        expect(planWeekStart('2026-12-12')).toBe('2026-12-07'); // Sat → this week
        expect(planWeekStart('2026-12-13')).toBe('2026-12-14'); // Sun → next week
        expect(openDaysFrom('2026-12-12', 3)).toEqual(['2026-12-12', '2026-12-14', '2026-12-15']);
    });
    it('Front of House section shows even when empty (not while searching)', () => {
        expect(groupBySection([], { showEmpty: true }).map(g => g.section.key)).toEqual(['foh']);
        expect(groupBySection([])).toEqual([]);
    });
});

describe('seedUpgradeItems', () => {
    it('only newer rows, slotted after their neighbor, nothing for an up-to-date list', async () => {
        const { seedUpgradeItems, buildSeedItems, SEED_VERSION } = await import('./prepPlan');
        const all = buildSeedItems();
        expect(Object.keys(all).length).toBeGreaterThan(130);
        expect(seedUpgradeItems(all, 1)).toEqual({});
        const old = { ...all }; delete old['s-thai-basil'];
        const add = seedUpgradeItems(old, 1);
        expect(Object.keys(add)).toEqual(['s-thai-basil']);
        expect(seedUpgradeItems(old, SEED_VERSION)).toEqual({});
        expect(Number.isFinite(add['s-thai-basil'].order)).toBe(true);
    });
});

describe('history helpers', () => {
    it('snapshot skips stray picks and gone items; restore keeps current marks and matches by name', async () => {
        const { snapshotPicks, planRestore, plannedCountByWeek, weekChipKeys } = await import('./prepPlan');
        const items = { a: { en: 'Peanut Sauce', sec: 'sauces', unit: 'tubs' }, b: { en: 'Hoisin', sec: 'sauces' } };
        const picks = { a: { by: 'X', atISO: 't', days: { '2026-12-14': true } }, b: { days: { '2026-12-15': true } }, z: { by: 'X', atISO: 't' } };
        const snap = snapshotPicks(picks, items);
        expect(snap.count).toBe(1);
        expect(Object.keys(snap.picks)).toEqual(['a']);
        // restore when 'a' was deleted but re-added under a new id with the same name
        const r = planRestore(snap, { c9: { en: 'peanut sauce' } }, {});
        expect(Object.keys(r.picks)).toEqual(['c9']);
        expect(r.items).toEqual({});
        expect(planRestore(snap, { a: items.a }, { a: { by: 'Y', atISO: 'u' } }).picks).toEqual({});
        expect(plannedCountByWeek([{ wk: '2026-12-14' }, { wk: '2026-12-14' }, { wk: '2026-12-21' }])).toEqual({ '2026-12-14': 2, '2026-12-21': 1 });
        expect(weekChipKeys('2026-12-12', 2, 8)).toHaveLength(11);
    });
});

describe('archivedMadeRows', () => {
    it('keeps only made days, skips days a live row shows, dedupes across entries', async () => {
        const { archivedMadeRows } = await import('./prepPlan');
        const e = { id: 'h1', kind: 'made', items: { a: { en: 'Peanut Sauce', sec: 'sauces' } },
            picks: { a: { by: 'X', atISO: 't', days: { '2026-12-07': true, '2026-12-08': true }, done: { '2026-12-07': { by: 'X', atISO: 't' } } } } };
        const rows = archivedMadeRows([e, { ...e, id: 'h2' }, { ...e, id: 'h3', kind: 'save' }], []);
        expect(rows).toHaveLength(1);
        expect(rows[0].pick.days).toEqual(['2026-12-07']);
        expect(archivedMadeRows([e], [{ id: 'a', pick: { days: ['2026-12-07'] } }])).toEqual([]);
    });
});

describe('one list per week', () => {
    const T = '2026-12-18'; // a Friday
    const mk = (x = {}) => ({ by: 'A', atISO: 't', need: null, qty: '', note: '', days: {}, done: {}, ...x });
    const D = (...k) => Object.fromEntries(k.map(d => [d, true]));
    it('weekOfPick: need-by week wins over the prep day; finished → week made; no dates → now', async () => {
        const { weekOfPick } = await import('./prepPlan');
        expect(weekOfPick(mk({ need: '2026-12-21', days: D('2026-12-19') }), T)).toBe('2026-12-21');
        expect(weekOfPick(mk({ days: D('2026-12-22') }), T)).toBe('2026-12-21');
        expect(weekOfPick(mk({ days: D('2026-12-08'), done: { '2026-12-08': { by: 'A' } } }), T)).toBe('2026-12-07');
        expect(weekOfPick(mk({ days: D('2026-12-08') }), T)).toBe('2026-12-14');   // missed → still on the current list
        expect(weekOfPick(mk(), T)).toBe('2026-12-14');
    });
    it('planMove: shifts by whole weeks, drops days already gone, keeps made days behind, merges', async () => {
        const { planMove } = await import('./prepPlan');
        const weeks = {
            '2026-12-14': {
                a: mk({ need: '2026-12-19', days: D('2026-12-15', '2026-12-18') }),
                b: mk({ days: D('2026-12-14'), done: { '2026-12-14': { by: 'A' } } }),
                c: mk({ days: D('2026-12-16', '2026-12-19'), done: { '2026-12-16': { by: 'A' } } }),
            },
            '2026-12-21': { a: mk({ by: 'B', qty: '4' }) },
        };
        const { ids, changes } = planMove(weeks, '2026-12-14', '2026-12-21', T);
        expect(ids).toEqual(['a', 'c']);
        const at = (wk, id) => changes.find(c => c.wk === wk && c.id === id).after;
        expect(at('2026-12-14', 'a')).toBeNull();
        expect(at('2026-12-21', 'a')).toMatchObject({ by: 'B', qty: '4', need: '2026-12-26', days: D('2026-12-22', '2026-12-25') });
        expect(at('2026-12-14', 'c').days).toEqual(D('2026-12-16'));
        expect(at('2026-12-21', 'c')).toMatchObject({ days: D('2026-12-26'), done: {} });
        // back a week: days that would already be over are dropped
        const back = planMove({ '2026-12-21': { a: mk({ days: D('2026-12-21', '2026-12-26') }) } }, '2026-12-21', '2026-12-14', T);
        expect(back.changes[1].after.days).toEqual(D('2026-12-19'));
        expect(planMove(weeks, '2026-12-14', '2026-12-14', T).ids).toEqual([]);
    });
    it('planMove leaves dates alone when the item is already dated for the target week', async () => {
        const { planMove } = await import('./prepPlan');
        const go = (p) => planMove({ '2026-12-14': { a: mk(p) } }, '2026-12-14', '2026-12-21', T).changes[1].after;
        expect(go({ need: '2026-12-21', days: D('2026-12-19') })).toMatchObject({ need: '2026-12-21', days: D('2026-12-19') });
        expect(go({ days: D('2026-12-22') }).days).toEqual(D('2026-12-22'));
        expect(go({ need: '2026-12-19', days: D('2026-12-19') })).toMatchObject({ need: '2026-12-26', days: D('2026-12-26') });
    });
    it('planUndo skips anything changed since the move', async () => {
        const { planMove, planUndo } = await import('./prepPlan');
        const before = { '2026-12-14': { a: mk(), b: mk() } };
        const { changes } = planMove(before, '2026-12-14', '2026-12-21', T);
        const after = { '2026-12-21': { a: changes.find(c => c.id === 'a' && c.after).after, b: { ...mk(), qty: 'teammate' } } };
        expect(new Set(planUndo(after, changes).map(c => c.id))).toEqual(new Set(['a']));
    });
    it('weeksWithLegacy folds old marks in without losing what the week list already says', async () => {
        const { weeksWithLegacy } = await import('./prepPlan');
        const r = weeksWithLegacy({ '2026-12-14': { a: mk({ qty: '2' }) }, junk: { z: mk() } }, { a: mk({ qty: '9', note: 'n' }), s: { days: D('2026-12-15') } }, T);
        expect(Object.keys(r.weeks)).toEqual(['2026-12-14']);
        expect(r.weeks['2026-12-14'].a).toMatchObject({ qty: '2', note: 'n' });
        expect(r.moved).toEqual([['2026-12-14', 'a']]);
    });
});

describe('front / back of house', () => {
    it('side comes from the section; a flip changes where it shows and never its stored section', async () => {
        const { placeItem, sideToStore } = await import('./prepPlan');
        expect(placeItem('drinks')).toEqual({ sec: 'drinks', side: 'foh', home: 'drinks' });
        expect(placeItem('sauces')).toEqual({ sec: 'sauces', side: 'boh', home: 'sauces' });
        expect(placeItem('sauces', 'foh')).toEqual({ sec: 'foh', side: 'foh', home: 'sauces' });
        expect(placeItem('sweets', 'boh')).toEqual({ sec: 'sweets', side: 'boh', home: 'sweets' });
        expect(placeItem('foh', 'boh')).toEqual({ sec: 'other', side: 'boh', home: 'foh' });
        expect(placeItem('nope', 'junk')).toEqual({ sec: 'other', side: 'boh', home: 'other' });
        expect([sideToStore('sauces', 'foh'), sideToStore('sauces', 'boh'), sideToStore('drinks', 'foh')]).toEqual(['foh', null, null]);
    });
    it('a saved and restored item keeps its side', async () => {
        const { snapshotPicks, planRestore } = await import('./prepPlan');
        const snap = snapshotPicks({ a: { by: 'X', atISO: 't' } }, { a: { en: 'Lime Ranch', sec: 'sauces', side: 'foh' } });
        expect(planRestore(snap, {}, {}).items.a).toMatchObject({ sec: 'sauces', side: 'foh' });
    });
    it('the week calendar names each team only when both are on it', () => {
        const items = normalizeItems({ a: { en: 'Flan', sec: 'sweets' }, b: { en: 'Tripe', sec: 'proteins' } });
        const rows = items.map(i => ({ id: i.id, item: i, pick: pick({ days: ['2026-12-21'] }) }));
        const base = { rows, weekKeys: weekDays('2026-12-21'), es: false, today: '2026-12-19' };
        expect(buildCalendarHtml(base)).toMatch(/Back of House<.*Tripe.*Front of House<.*Flan/s);
        expect(buildCalendarHtml({ ...base, side: 'foh' })).not.toContain('Tripe');
    });
});
