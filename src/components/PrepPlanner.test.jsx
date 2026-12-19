// PrepPlanner — real component over an in-memory Firestore doc. updateDoc
// applies the FieldPath pairs exactly like Firestore would and re-fires the
// snapshot, so these tests prove the field-level writes (team editing) land.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, within } from '@testing-library/react';

const h = vi.hoisted(() => ({ docs: {}, listeners: {}, updates: [], autoId: 0 }));
vi.mock('../firebase', () => ({ db: {} }));
vi.mock('firebase/firestore', () => {
    const DEL = { __del: true };
    class FieldPath { constructor(...s) { this.segs = s; } }
    const colDocs = (path) => ({ docs: Object.entries(h.docs).filter(([k]) => k.startsWith(path + '/'))
        .sort((a, b) => String(b[1].savedAt).localeCompare(String(a[1].savedAt)))
        .map(([k, v]) => ({ id: k.split('/').pop(), data: () => structuredClone(v) })) });
    const fire = (path) => { const col = path.split('/')[0]; if (path !== col) for (const cb of h.listeners[col] || []) cb(colDocs(col)); for (const cb of h.listeners[path] || []) cb({ exists: () => !!h.docs[path], data: () => structuredClone(h.docs[path]) }); };
    const setIn = (obj, segs, v) => {
        let o = obj;
        for (const s of segs.slice(0, -1)) { if (!o[s] || typeof o[s] !== 'object') o[s] = {}; o = o[s]; }
        const last = segs[segs.length - 1];
        if (v === DEL) delete o[last]; else o[last] = structuredClone(v);
    };
    return {
        FieldPath,
        doc: (a, ...segs) => (a && a.isCol && !segs.length)
            ? ({ path: `${a.path}/auto${++h.autoId}` })
            : ({ path: (a && a.isCol ? [a.path, ...segs] : segs).join('/') }),
        collection: (_db, name) => ({ path: name, isCol: true }),
        query: (col) => col, orderBy: () => null, limit: () => null,
        getDocs: async (col) => colDocs(col.path),
        onSnapshot: (ref, cb) => { (h.listeners[ref.path] ||= []).push(cb); setTimeout(() => cb(ref.isCol ? colDocs(ref.path) : { exists: () => !!h.docs[ref.path], data: () => structuredClone(h.docs[ref.path]) }), 0); return () => { h.listeners[ref.path] = h.listeners[ref.path].filter(f => f !== cb); }; },
        updateDoc: vi.fn(async (ref, ...args) => {
            if (!h.docs[ref.path]) throw new Error('not-found');
            const pairs = [];
            for (let i = 0; i < args.length; i += 2) {
                const f = args[i];
                const segs = f instanceof FieldPath ? f.segs : String(f).split('.');
                pairs.push(segs.join('.'));
                setIn(h.docs[ref.path], segs, args[i + 1]);
            }
            h.updates.push(pairs);
            fire(ref.path);
        }),
        runTransaction: async (_db, fn) => {
            const ops = [];
            const out = await fn({
                get: async (ref) => ({ exists: () => !!h.docs[ref.path], data: () => structuredClone(h.docs[ref.path]) }),
                set: (ref, data) => { ops.push(['set', ref, data]); },
                update: (ref, ...args) => { ops.push(['update', ref, args]); },
            });
            const touched = new Set();
            for (const [kind, ref, x] of ops) {
                if (kind === 'set') h.docs[ref.path] = structuredClone(x);
                else for (let i = 0; i < x.length; i += 2) setIn(h.docs[ref.path], x[i] instanceof FieldPath ? x[i].segs : String(x[i]).split('.'), x[i + 1]);
                touched.add(ref.path);
            }
            for (const p of touched) fire(p);
            return out;
        },
        serverTimestamp: () => 'TS',
        deleteField: () => DEL,
        waitForPendingWrites: async () => {},
    };
});
vi.mock('../data/firestoreRevive', () => ({ watchdogWrite: (p) => p, watchdogTransaction: (p) => p, resilientSnapshot: (_l, attach) => attach(() => {}, () => {}) }));
vi.mock('../toast', () => ({ toast: vi.fn() }));
vi.mock('../capacitor-bridge', () => ({ printViaNative: vi.fn(), pushBackHandler: () => () => {} }));

import PrepPlanner from './PrepPlanner';
import { slugId, chiDayKey, openDaysFrom, planWeekStart, addDays } from '../data/prepPlan';
const WK = planWeekStart(chiDayKey()), NEXT = addDays(WK, 7);
const list = (wk = WK) => h.docs[PATH].weeks?.[wk] || {};   // that week's marks
const firstOpen = () => openDaysFrom(chiDayKey(), 1)[0];   // today, or Monday on a (closed) Sunday

const PATH = 'ops/prepPlan_webster';
const staffList = [{ id: 40, name: 'Andrew Shih', role: 'Owner' }, { id: 7, name: 'Cook One', role: 'Line Cook' }];
const ROLLS = slugId('Fried Shrimp Rolls');

beforeEach(() => {
    for (const k of Object.keys(h.docs)) delete h.docs[k];
    for (const k of Object.keys(h.listeners)) delete h.listeners[k];
    h.updates.length = 0;
    localStorage.clear();
});

async function mount(props = {}) {
    const r = render(<PrepPlanner language="en" staffName="Cook One" storeLocation="webster" staffList={staffList} {...props} />);
    await act(async () => { await new Promise(res => setTimeout(res, 5)); });
    return r;
}
const rowBtn = (name) => screen.getByText(name, { selector: 'span' }).closest('button');

describe('PrepPlanner', () => {
    it('seeds the store list once, then shows every section', async () => {
        await mount();
        expect(h.docs[PATH].items[ROLLS].sec).toBe('freezer');
        expect(h.docs[PATH].weeks).toEqual({});
        expect(screen.getAllByText('Freezer').length).toBeGreaterThan(0);
        expect(screen.getByText('Fried Shrimp Rolls')).toBeTruthy();
    });

    it('tap = highlight with name + time, written as stamp fields only — tap again removes it', async () => {
        await mount();
        await act(async () => { fireEvent.click(rowBtn('Fried Shrimp Rolls')); });
        expect(h.updates.at(-1).slice(0, 2)).toEqual([`weeks.${WK}.${ROLLS}.by`, `weeks.${WK}.${ROLLS}.atISO`]);
        expect(list()[ROLLS]).toMatchObject({ by: 'Cook One' });
        expect(rowBtn('Fried Shrimp Rolls').getAttribute('aria-pressed')).toBe('true');
        expect(screen.getByText(/✓ Cook One · /)).toBeTruthy();

        // need-by dropdown in the row → only picks.<id>.need changes
        const sel = screen.getByLabelText(/^Need by — Fried Shrimp Rolls/);
        await act(async () => { fireEvent.change(sel, { target: { value: firstOpen() } }); });
        expect(h.updates.at(-1)[0]).toBe(`weeks.${WK}.${ROLLS}.need`);
        expect(list()[ROLLS].need).toBe(firstOpen());

        await act(async () => { fireEvent.click(rowBtn('Fried Shrimp Rolls')); });
        expect(list()[ROLLS]).toBeUndefined();
    });

    it('marked rows stay the same height (stamp replaces the unit line; no extra rows)', async () => {
        await mount();
        const row = () => rowBtn('Fried Shrimp Rolls').parentElement;
        const before = row().querySelectorAll('span').length;
        await act(async () => { fireEvent.click(rowBtn('Fried Shrimp Rolls')); });
        expect(row().querySelectorAll('span').length).toBe(before);
        expect(row().parentElement.children.length).toBeGreaterThan(1); // still a flat row in the section list
    });

    it('two teammates editing different fields both land; a queued re-mark never wipes their plan', async () => {
        await mount();
        await act(async () => { fireEvent.click(rowBtn('Fried Shrimp Rolls')); fireEvent.click(rowBtn('Crab Rangoons')); });
        // Someone else (another device) sets a note + a prep day on rolls directly.
        list()[ROLLS].note = 'from iPad';
        list()[ROLLS].days = { '2026-12-19': true };
        await act(async () => { fireEvent.change(screen.getByLabelText(/^Need by — Crab Rangoons/), { target: { value: firstOpen() } }); });
        expect(list()[ROLLS].note).toBe('from iPad');
        expect(list()[slugId('Crab Rangoons')].need).toBe(firstOpen());
    });

    it('tapping in and out of a text box does not save an old value over a teammate', async () => {
        await mount();
        await act(async () => { fireEvent.click(rowBtn('Fried Shrimp Rolls')); });
        await act(async () => { fireEvent.click(screen.getByRole('tab', { name: /To prep/ })); });
        const amount = screen.getByLabelText(/^Amount — Fried Shrimp Rolls/);
        fireEvent.focus(amount);
        // teammate saves "4 pans" while this box is focused
        const { updateDoc } = await import('firebase/firestore');
        await act(async () => { await updateDoc({ path: PATH }, `weeks.${WK}.${ROLLS}.qty`, '4 pans'); });
        const n = h.updates.length;
        fireEvent.blur(amount);
        expect(h.updates.length).toBe(n);
        expect(list()[ROLLS].qty).toBe('4 pans');
    });

    it('a stray write to a removed item does not bring it back', async () => {
        const { normalizePicks } = await import('../data/prepPlan');
        expect(normalizePicks({ x: { days: { '2026-12-14': true } } })).toEqual({});
    });

    it('To prep: day bubbles + calendar done, each as its own field', async () => {
        await mount();
        await act(async () => { fireEvent.click(rowBtn('Fried Shrimp Rolls')); });
        await act(async () => { fireEvent.click(screen.getByRole('tab', { name: /To prep/ })); });
        const line = screen.getByText('Fried Shrimp Rolls').closest('div.rounded-xl');
        expect(within(line).getByText('No prep day yet')).toBeTruthy();
        const bubbles = within(line).getAllByRole('button', { pressed: false }).filter(b => /\d+\/\d+/.test(b.getAttribute('aria-label') || ''));
        expect(bubbles).toHaveLength(6); // Mon–Sat, closed Sunday
        expect(bubbles.map(b => b.getAttribute('aria-label').slice(0, 3))).toEqual(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']);
        await act(async () => { fireEvent.click(bubbles[5]); });   // Saturday is never in the past for the shown week
        const field = h.updates.at(-1)[0];
        expect(field.startsWith(`weeks.${WK}.${ROLLS}.days.`)).toBe(true);
        const day = field.split('.').pop();
        expect(new Date(day + 'T12:00:00Z').getUTCDay()).toBe(6);
        expect(list()[ROLLS].days[day]).toBe(true);

        // Calendar chip → done stamp
        const chip = screen.getAllByRole('button', { name: /☐ Fried Shrimp Rolls/ })[0];
        await act(async () => { fireEvent.click(chip); });
        expect(list()[ROLLS].done[day]).toMatchObject({ by: 'Cook One' });
        expect(screen.getAllByText('Made ✓').length).toBe(1);

        // Clear made
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        await act(async () => { fireEvent.click(screen.getByText(/Clear 1 made/)); });
        expect(list()[ROLLS]).toBeUndefined();
    });

    it('anyone can add a missing item from search; it is added AND marked to prep', async () => {
        await mount();
        fireEvent.change(screen.getByLabelText('Search prep'), { target: { value: 'Pickled Daikon' } });
        await act(async () => { fireEvent.click(screen.getByText(/Add "Pickled Daikon" and mark it to prep/)); });
        await act(async () => { fireEvent.click(screen.getByText('Add', { selector: 'button' })); });
        const [id, it] = Object.entries(h.docs[PATH].items).find(([, v]) => v.en === 'Pickled Daikon');
        expect(it).toMatchObject({ sec: 'other', by: 'Cook One' });
        expect(list()[id]).toMatchObject({ by: 'Cook One' });
    });

    it('anyone on Operations can edit the list; edits write single fields', async () => {
        await mount();
        await act(async () => { fireEvent.click(screen.getAllByText(/Edit list/)[0]); });
        const edits = screen.getAllByLabelText('Edit');
        await act(async () => { fireEvent.click(edits[0]); });
        const dialog = screen.getByRole('dialog');
        const nameInput = within(dialog).getAllByRole('textbox')[0];
        fireEvent.change(nameInput, { target: { value: 'Shrimp Rolls (fried)' } });
        await act(async () => { fireEvent.click(within(dialog).getByText('Save')); });
        expect(Object.values(h.docs[PATH].items).some(i => i.en === 'Shrimp Rolls (fried)')).toBe(true);
    });

    it('both-store login reads the Webster list (never a phantom _both doc)', async () => {
        await mount({ storeLocation: 'both' });
        expect(h.docs['ops/prepPlan_webster']).toBeTruthy();
        expect(h.docs['ops/prepPlan_both']).toBeUndefined();
    });
});

describe('Front of House', () => {
    it('FOH staff add a sauce with a need-by day in one step; it lands in Front of House, marked', async () => {
        const staff2 = [...staffList, { id: 9, name: 'Server One', role: 'Server', scheduleSide: 'foh' }];
        render(<PrepPlanner language="en" staffName="Server One" storeLocation="webster" staffList={staff2} />);
        await act(async () => { await new Promise(res => setTimeout(res, 5)); });
        expect(screen.getByText('Portion Peanut Sauce')).toBeTruthy();   // front of house's own prep is listed
        fireEvent.change(screen.getByLabelText('Search prep'), { target: { value: 'Peanut sauce cups' } });
        await act(async () => { fireEvent.click(screen.getByText(/Add "Peanut sauce cups"/)); });
        const dialog = screen.getByRole('dialog');
        const chip = within(dialog).getAllByRole('button', { pressed: false }).find(b => /Tmrw|\w{3} \d+\/\d+/.test(b.textContent));
        await act(async () => { fireEvent.click(chip); });
        await act(async () => { fireEvent.click(within(dialog).getByText('Add', { selector: 'button' })); });
        const [id, it] = Object.entries(h.docs[PATH].items).find(([, v]) => v.en === 'Peanut sauce cups');
        expect(it.sec).toBe('foh');
        expect(list()[id].need).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(new Date(list()[id].need + 'T12:00:00Z').getUTCDay()).not.toBe(0);
    });
});

describe('added items stay on the list', () => {
    it('add → mark → made → clear made: the item is still in All prep (no re-adding)', async () => {
        await mount();
        fireEvent.change(screen.getByLabelText('Search prep'), { target: { value: 'Pickled Daikon' } });
        await act(async () => { fireEvent.click(screen.getByText(/Add "Pickled Daikon" and mark it to prep/)); });
        await act(async () => { fireEvent.click(screen.getByText('Add', { selector: 'button' })); });
        const [id] = Object.entries(h.docs[PATH].items).find(([, v]) => v.en === 'Pickled Daikon');
        // plan + make it, then clear made
        await act(async () => { fireEvent.click(screen.getByRole('tab', { name: /To prep/ })); });
        const line = screen.getByText('Pickled Daikon').closest('div.rounded-xl');
        const sat = within(line).getAllByRole('button').filter(b => /^(Mon|Tue|Wed|Thu|Fri|Sat) /.test(b.getAttribute('aria-label') || '')).pop();
        await act(async () => { fireEvent.click(sat); });
        await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: /☐ Pickled Daikon/ })[0]); });
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        await act(async () => { fireEvent.click(screen.getByText(/Clear 1 made/)); });
        expect(list()[id]).toBeUndefined();
        expect(h.docs[PATH].items[id].en).toBe('Pickled Daikon');           // still on the list
        await act(async () => { fireEvent.click(screen.getByRole('tab', { name: /All prep/ })); });
        fireEvent.change(screen.getByLabelText('Search prep'), { target: { value: 'pickled daikon' } });
        expect(screen.getByText('Pickled Daikon')).toBeTruthy();
        // adding the same name again re-marks it instead of duplicating
        fireEvent.change(screen.getByLabelText('Search prep'), { target: { value: '' } });
        await act(async () => { fireEvent.click(screen.getAllByText(/＋ Add a prep item here/)[0]); });
        fireEvent.change(within(screen.getByRole('dialog')).getAllByRole('textbox')[0], { target: { value: 'pickled daikon' } });
        await act(async () => { fireEvent.click(within(screen.getByRole('dialog')).getByText('Add', { selector: 'button' })); });
        expect(Object.values(h.docs[PATH].items).filter(v => v.en.toLowerCase() === 'pickled daikon')).toHaveLength(1);
    });
});

describe('sticker items upgrade (seed v2)', () => {
    it('adds the new items once to an existing list without touching marks, renames, deletions or custom items', async () => {
        const { buildSeedItems } = await import('../data/prepPlan');
        const v1 = Object.fromEntries(Object.entries(buildSeedItems()).filter(([id]) => !['s-thai-basil','s-simple-syrup','s-tendon','s-jasmine-rice','s-mint','s-chili-oil'].includes(id) && !/^s-(egg-roll-filling|tripe|fish-balls|calamari|imitation|scallops|peruvian|carne|bean-sprouts|lime|pho-plates|spring-mix|carrots|broccoli|king|oyster|onion-mix|fried-onions|minced|buffalo|aji|salsa-a|salsa-v|brown-rice|bao-buns|brewed|assam|brown-sugar|pandan|banana|cheesecake|strawberry|blueberry|pumpkin)/.test(id)));
        delete v1[ROLLS];                                   // team deleted a v1 item
        v1['s-crab-rangoons'].en = 'Crab Rangoon (ours)';   // team renamed one
        v1.cX = { en: 'mint', es: 'menta', sec: 'veggies', unit: '', order: 3 }; // team added Mint themselves
        h.docs[PATH] = { items: v1, picks: { 's-crab-rangoons': { by: 'Cook One', atISO: 'x', need: null, qty: '2', note: '', days: {}, done: {} } }, seedVersion: 1 };
        await mount();
        const d = h.docs[PATH];
        expect(d.seedVersion).toBe(3);
        expect(d.items['s-thai-basil']).toMatchObject({ en: 'Thai Basil', sec: 'veggies' });
        expect(d.items['s-simple-syrup'].sec).toBe('drinks');
        expect(d.items[ROLLS]).toBeUndefined();              // not resurrected
        expect(d.items['s-crab-rangoons'].en).toBe('Crab Rangoon (ours)');
        expect(d.items['s-mint']).toBeUndefined();           // no duplicate of their Mint
        expect(d.weeks[WK]['s-crab-rangoons'].qty).toBe('2');   // old-style mark moved into its week
        expect(d.picks).toEqual({});
        const n = Object.keys(d.items).length;
        // a second device/open does nothing more
        await mount();
        expect(Object.keys(h.docs[PATH].items).length).toBe(n);
    });
});

describe('history: Clear made → History, past weeks still show it, put back', () => {
    const madeRolls = async () => {
        const { planWeekStart } = await import('../data/prepPlan');
        const mon = planWeekStart(chiDayKey());
        const { updateDoc } = await import('firebase/firestore');
        await act(async () => { await updateDoc({ path: PATH }, `weeks.${WK}.${ROLLS}`, { by: 'Cook One', atISO: '2026-12-07T15:00:00Z', days: { [mon]: true }, done: { [mon]: { by: 'Cook One', atISO: '2026-12-07T16:00:00Z' } } }); });
        return mon;
    };
    it('Clear made archives, calendar still shows it, Undo puts it back', async () => {
        const { toast } = await import('../toast');
        await mount();
        await madeRolls();
        await act(async () => { fireEvent.click(screen.getByRole('tab', { name: /To prep/ })); });
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        await act(async () => { fireEvent.click(screen.getByText(/Clear 1 made/)); });
        expect(list()).toEqual({});
        const hist = Object.entries(h.docs).filter(([k]) => k.startsWith('prepHistory_webster/'));
        expect(hist).toHaveLength(1);
        expect(hist[0][1]).toMatchObject({ kind: 'made', count: 1, savedBy: 'Cook One' });
        // the week calendar still shows it as made (from History)
        const archived = screen.getByTitle(/already cleared off To prep/);
        expect(archived.textContent).toMatch(/Fried Shrimp Rolls/);
        const call = toast.mock.calls.findLast(c => c[1]?.actionLabel === 'Undo');
        await act(async () => { await call[1].onAction(); });
        expect(Object.keys(list())).toEqual([ROLLS]);
    });

    it('Put back from History keeps anything marked now, and re-adds a deleted item', async () => {
        await mount();
        await madeRolls();
        await act(async () => { fireEvent.click(screen.getByRole('tab', { name: /To prep/ })); });
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        await act(async () => { fireEvent.click(screen.getByText(/Clear 1 made/)); });
        delete h.docs[PATH].items[ROLLS];   // someone deleted it from the list since
        await act(async () => { fireEvent.click(screen.getByText(/History/)); });
        await act(async () => { await new Promise(r => setTimeout(r, 5)); });
        const dialog = screen.getByRole('dialog');
        await act(async () => { fireEvent.click(within(dialog).getByText(/Made & cleared/)); });
        await act(async () => { fireEvent.click(within(dialog).getByText(/Put back on This week/)); });
        expect(h.docs[PATH].items[ROLLS].en).toBe('Fried Shrimp Rolls');
        expect(list()[ROLLS].by).toBe('Cook One');
    });

    it('week bar + strip: chips jump weeks; swipe changes week', async () => {
        await mount();
        await act(async () => { fireEvent.click(screen.getByRole('tab', { name: /To prep/ })); });
        const strip = screen.getByRole('tablist', { name: 'Weeks' });
        const chips = within(strip).getAllByRole('tab');
        expect(chips.length).toBeGreaterThanOrEqual(11);
        expect(chips.find(c => c.getAttribute('aria-selected') === 'true').textContent).toMatch(/This week/);
        const back = () => { const b = screen.getByLabelText('Previous week'); fireEvent.click(b); };
        await act(async () => { fireEvent.click(within(strip).getByText('Next week')); });
        expect(screen.getByText(/Nothing on next week’s list yet/)).toBeTruthy();
        await act(async () => { back(); });
        expect(within(strip).getAllByRole('tab').find(c => c.getAttribute('aria-selected') === 'true').textContent).toMatch(/This week/);
    });
});

describe('one list per week (2026-12-18)', () => {
    const tap = async (el) => { await act(async () => { fireEvent.click(el); }); };
    const pickWeek = (name) => tap(within(screen.getByRole('tablist', { name: 'Weeks' })).getByText(name));
    const putOn = async (wk, id, pick = {}) => {
        const { updateDoc, FieldPath } = await import('firebase/firestore');
        await act(async () => { await updateDoc({ path: PATH }, new FieldPath('weeks', wk, id), { by: 'Cook One', atISO: '2026-12-01T15:00:00Z', need: null, qty: '', note: '', days: {}, done: {}, ...pick }); });
    };
    const lastUndo = async () => { const { toast } = await import('../toast'); await act(async () => { await toast.mock.calls.findLast(c => c[1]?.actionLabel === 'Undo')[1].onAction(); }); };
    beforeEach(() => { vi.spyOn(window, 'confirm').mockReturnValue(true); });

    it('marks land on the week you picked; the same item can be on two weeks', async () => {
        await mount();
        await tap(rowBtn('Fried Shrimp Rolls'));
        await pickWeek('Next week');
        expect(rowBtn('Fried Shrimp Rolls').getAttribute('aria-pressed')).toBe('false');
        await tap(rowBtn('Fried Shrimp Rolls'));
        expect(Object.keys(list(WK))).toEqual([ROLLS]);
        expect(Object.keys(list(NEXT))).toEqual([ROLLS]);
        await tap(rowBtn('Fried Shrimp Rolls'));                     // off next week only
        expect(list(NEXT)).toEqual({});
        expect(Object.keys(list(WK))).toEqual([ROLLS]);
    });

    it('Clear & save: whole list goes to History, only that week is cleared, Undo restores it', async () => {
        await mount();
        await putOn(WK, ROLLS, { qty: '3 trays' });
        await putOn(WK, slugId('Crab Rangoons'));
        await putOn(NEXT, ROLLS);
        await tap(screen.getByText('Clear & save'));
        expect(list(WK)).toEqual({});
        expect(Object.keys(list(NEXT))).toEqual([ROLLS]);
        const hist = Object.entries(h.docs).filter(([k]) => k.startsWith('prepHistory_webster/'));
        expect(hist).toHaveLength(1);
        expect(hist[0][1]).toMatchObject({ kind: 'clear', count: 2, weekKey: WK });
        await lastUndo();
        expect(Object.keys(list(WK)).sort()).toEqual([slugId('Crab Rangoons'), ROLLS].sort());
        expect(list(WK)[ROLLS].qty).toBe('3 trays');
    });

    it('Clear & save says no when you cancel', async () => {
        window.confirm.mockReturnValue(false);
        await mount();
        await putOn(WK, ROLLS);
        await tap(screen.getByText('Clear & save'));
        expect(Object.keys(list(WK))).toEqual([ROLLS]);
    });

    it('Move week: the list, its prep days and need-by go to the other week; Undo brings it back', async () => {
        await mount();
        const sat = addDays(WK, 5);
        await putOn(WK, ROLLS, { need: sat, days: { [sat]: true }, qty: '3 trays' });
        await tap(screen.getByText('Move week'));
        await tap(within(screen.getByRole('dialog')).getByText('Next week'));
        expect(list(WK)).toEqual({});
        expect(list(NEXT)[ROLLS]).toMatchObject({ qty: '3 trays', need: addDays(sat, 7), days: { [addDays(sat, 7)]: true } });
        expect(screen.getByLabelText(/Need by — Fried Shrimp Rolls/)).toBeTruthy();   // now showing next week
        await lastUndo();
        expect(list(NEXT)).toEqual({});
        expect(list(WK)[ROLLS]).toMatchObject({ need: sat, days: { [sat]: true } });
    });

    it('one item can be moved from its To prep card', async () => {
        await mount();
        await putOn(WK, ROLLS); await putOn(WK, slugId('Crab Rangoons'));
        await tap(screen.getByRole('tab', { name: /To prep/ }));
        await tap(within(screen.getByText('Fried Shrimp Rolls').closest('div.rounded-xl')).getByText(/Move to another week/));
        await tap(within(screen.getByRole('dialog')).getByText('Next week'));
        expect(Object.keys(list(WK))).toEqual([slugId('Crab Rangoons')]);
        expect(Object.keys(list(NEXT))).toEqual([ROLLS]);
    });

    it('left over from last week: offers to add it to this week', async () => {
        await mount();
        const last = addDays(WK, -7);
        await putOn(last, ROLLS, { days: { [last]: true }, need: last, qty: '2' });
        await putOn(last, slugId('Crab Rangoons'), { days: { [last]: true }, done: { [last]: { by: 'Cook One', atISO: 'x' } } });
        expect(screen.getByText(/1 item\(s\) not made from the week of/)).toBeTruthy();
        await tap(screen.getByText('Add to this week'));
        expect(list(WK)[ROLLS]).toMatchObject({ qty: '2', need: null, days: {} });
        expect(Object.keys(list(last))).toEqual([slugId('Crab Rangoons')]);   // made stays where it was made
        expect(screen.queryByText(/not made from the week of/)).toBeNull();
    });

    it('next week’s list can be prepped this Saturday — one tap, and it shows on both calendars', async () => {
        await mount();
        await putOn(NEXT, ROLLS, { need: NEXT });
        await tap(screen.getByRole('tab', { name: /To prep/ }));
        await pickWeek('Next week');
        const sat = addDays(NEXT, -2);
        if (sat < chiDayKey()) return;   // run on a Sunday: that Saturday is gone
        await tap(screen.getByText('Set prep days (1)', { exact: false }));
        expect(list(NEXT)[ROLLS].days).toEqual({ [sat]: true });
        expect(screen.getAllByRole('button', { name: /☐ Fried Shrimp Rolls/ })).toHaveLength(1);
        await pickWeek('This week');
        await tap(screen.getByRole('button', { name: /☐ Fried Shrimp Rolls.*from next week/ }));
        expect(list(NEXT)[ROLLS].done[sat]).toMatchObject({ by: 'Cook One' });
    });

    it('a saved list can be reused for another week, with nothing marked made', async () => {
        await mount();
        const sat = addDays(WK, 5);
        await putOn(WK, ROLLS, { qty: '3', days: { [sat]: true }, done: { [sat]: { by: 'Cook One', atISO: 'x' } } });
        await tap(screen.getByText('Clear & save'));
        await pickWeek('Next week');
        await tap(screen.getByText('History'));
        await act(async () => { await new Promise(r => setTimeout(r, 5)); });
        const dialog = screen.getByRole('dialog');
        await tap(within(dialog).getByText(/Saved & cleared/));
        await tap(within(dialog).getByText(/Use for Next week/));
        expect(list(NEXT)[ROLLS]).toMatchObject({ qty: '3', days: { [addDays(sat, 7)]: true }, done: {} });
    });

    it('an older app version’s marks move into their week; very old lists go to History by themselves', async () => {
        await mount();
        const { updateDoc } = await import('firebase/firestore');
        const old = addDays(WK, -28), mon = addDays(NEXT, 0), sat = addDays(WK, 5);
        await putOn(old, slugId('Crab Rangoons'));
        await act(async () => { await updateDoc({ path: PATH }, `picks.${ROLLS}`, { by: 'Old Phone', atISO: 'x', need: mon, days: { [sat]: true } }); });
        await act(async () => { await new Promise(r => setTimeout(r, 5)); });
        expect(h.docs[PATH].picks).toEqual({});
        expect(list(NEXT)[ROLLS]).toMatchObject({ by: 'Old Phone', need: mon, days: { [sat]: true } });   // needed Monday → next week's list
        expect(h.docs[PATH].weeks[old]).toBeUndefined();
        expect(Object.entries(h.docs).find(([k]) => k.startsWith('prepHistory_webster/'))[1]).toMatchObject({ kind: 'auto', weekKey: old, count: 1 });
    });

    it('Print opens a sheet on the page body, not a menu that can hang off the screen', async () => {
        await mount();
        await tap(screen.getByText('Print'));
        const dialog = screen.getByRole('dialog');
        expect(dialog.closest('[translate="no"]').parentElement).toBe(document.body);
        expect(within(dialog).getByText(/Week calendar/)).toBeTruthy();
    });

    it('typing an amount and changing week without a blur (iPhone) still saves to the right list', async () => {
        await mount();
        await putOn(WK, ROLLS); await putOn(NEXT, ROLLS);
        await tap(screen.getByRole('tab', { name: /To prep/ }));
        const amount = screen.getByLabelText(/^Amount — Fried Shrimp Rolls/);
        fireEvent.focus(amount); fireEvent.change(amount, { target: { value: '5 trays' } });
        await pickWeek('Next week');
        expect(list(WK)[ROLLS].qty).toBe('5 trays');
        expect(list(NEXT)[ROLLS].qty).toBe('');
    });
});

describe('bug sweep 2026-12-18', () => {
    const tap = async (el) => { await act(async () => { fireEvent.click(el); }); };
    const set = async (path, v) => { const { updateDoc } = await import('firebase/firestore'); await act(async () => { await updateDoc({ path: PATH }, path, v); }); };
    const mark = (x = {}) => ({ by: 'Cook One', atISO: new Date().toISOString(), need: null, qty: '', note: '', days: {}, done: {}, ...x });
    const selected = () => within(screen.getByRole('tablist', { name: 'Weeks' })).getAllByRole('tab').find(c => c.getAttribute('aria-selected') === 'true').dataset.week;
    beforeEach(() => { vi.spyOn(window, 'confirm').mockReturnValue(true); });
    afterEach(() => { vi.useRealTimers(); });

    it.each([['2026-12-19T20:00:00Z', '2026-12-21T14:00:00Z'], ['2026-12-18T20:00:00Z', '2026-12-22T14:00:00Z'], ['2026-12-18T20:00:00Z', '2027-01-05T14:00:00Z']])(
        'iPad asleep from %s to %s wakes up on the new week', async (sleep, wake) => {
            vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(sleep));
            await mount();
            expect(selected()).toBe('2026-12-14');
            vi.setSystemTime(new Date(wake));
            await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
            expect(selected()).toBe(planWeekStart(chiDayKey()));
            expect(screen.queryByText(/looking at a past week/)).toBeNull();
        });

    it('a phone on the old app version keeps its marks; an edit here moves just that one, with the edit', async () => {
        await mount();
        const CR = slugId('Crab Rangoons');
        await set(`picks.${ROLLS}`, mark({ by: 'Old Phone', need: addDays(WK, 5), qty: '3' }));
        await set(`picks.${CR}`, mark({ by: 'Old Phone' }));
        await act(async () => { await new Promise(r => setTimeout(r, 5)); });
        expect(Object.keys(h.docs[PATH].picks).sort()).toEqual([CR, ROLLS].sort());   // still there for the old phone
        expect(rowBtn('Fried Shrimp Rolls').getAttribute('aria-pressed')).toBe('true'); // and shown here
        await act(async () => { fireEvent.change(screen.getByLabelText(/^Need by — Fried Shrimp Rolls/), { target: { value: '' } }); });
        expect(h.docs[PATH].picks[ROLLS]).toBeUndefined();
        expect(list()[ROLLS]).toMatchObject({ by: 'Old Phone', need: null, qty: '3' });   // the cleared date did not come back
        await tap(rowBtn('Crab Rangoons'));
        expect(h.docs[PATH].picks).toEqual({});
        expect(rowBtn('Crab Rangoons').getAttribute('aria-pressed')).toBe('false');
    });

    it('Clear & save and Move also take marks still in the old list', async () => {
        await mount();
        await set(`picks.${ROLLS}`, mark());
        await tap(screen.getByText('Move week'));
        await tap(within(screen.getByRole('dialog')).getByText('Next week'));
        expect(h.docs[PATH].picks).toEqual({});
        expect(Object.keys(list(NEXT))).toEqual([ROLLS]);
        await set(`picks.${slugId('Crab Rangoons')}`, mark({ need: NEXT }));
        await tap(screen.getByText('Clear & save'));
        expect(h.docs[PATH].picks).toEqual({});
        expect(list(NEXT)).toEqual({});
    });

    it('a nameless scrap left by a race is replaced, not inherited as "Made"', async () => {
        await mount();
        await set(`weeks.${WK}.${ROLLS}`, { days: { [WK]: true }, done: { [WK]: { by: 'B', atISO: 'x' } } });
        expect(rowBtn('Fried Shrimp Rolls').getAttribute('aria-pressed')).toBe('false');
        await tap(rowBtn('Fried Shrimp Rolls'));
        expect(list()[ROLLS].done).toBeUndefined();
        expect(list()[ROLLS].by).toBe('Cook One');
    });

    it('All prep shows Made; tapping it again keeps the record in History and starts a fresh mark', async () => {
        await mount();
        await set(`weeks.${WK}.${ROLLS}`, mark({ days: { [WK]: true }, done: { [WK]: { by: 'Cook One', atISO: '2026-12-14T16:00:00Z' } } }));
        expect(screen.getByText(/^Made ✓ Cook One/)).toBeTruthy();
        await tap(rowBtn('Fried Shrimp Rolls'));
        expect(list()[ROLLS]).toEqual({ by: 'Cook One', atISO: expect.any(String) });
        const hist = Object.entries(h.docs).filter(([k]) => k.startsWith('prepHistory_webster/'));
        expect(hist).toHaveLength(1);
        expect(hist[0][1].picks[ROLLS].done[WK].by).toBe('Cook One');
    });

    it('Clear made leaves an item a teammate un-made while the question was up', async () => {
        await mount();
        await set(`weeks.${WK}.${ROLLS}`, mark({ days: { [WK]: true }, done: { [WK]: { by: 'Cook One', atISO: 'x' } } }));
        await tap(screen.getByRole('tab', { name: /To prep/ }));
        window.confirm.mockImplementation(() => { h.docs[PATH].weeks[WK][ROLLS].done = {}; return true; });
        await tap(screen.getByText(/Clear 1 made/));
        expect(list()[ROLLS]).toBeTruthy();
    });

    it('a week that is long over can be looked at but not marked', async () => {
        await mount();
        for (let i = 0; i < 3; i++) await tap(screen.getByLabelText('Previous week'));
        await tap(rowBtn('Fried Shrimp Rolls'));
        expect(h.docs[PATH].weeks).toEqual({});
    });

    it('an amount half-typed when the store is switched saves to the store it was typed for', async () => {
        const r = await mount();
        await set(`weeks.${WK}.${ROLLS}`, mark());
        await tap(screen.getByRole('tab', { name: /To prep/ }));
        const amount = screen.getByLabelText(/^Amount — Fried Shrimp Rolls/);
        fireEvent.focus(amount); fireEvent.change(amount, { target: { value: '5 trays' } });
        // Wait OUTSIDE act(): effects (the new store's listener) only run once it ends.
        await act(async () => { r.rerender(<PrepPlanner language="en" staffName="Cook One" storeLocation="maryland" staffList={staffList} />); });
        await act(async () => { await vi.waitFor(() => expect(h.docs['ops/prepPlan_maryland']).toBeTruthy()); });
        expect(list()[ROLLS].qty).toBe('5 trays');
        expect(h.docs['ops/prepPlan_maryland'].weeks).toEqual({});
    });
});

describe('front of house / back of house (2026-12-19)', () => {
    const id = slugId;
    const marks = (names) => Object.fromEntries(names.map(n => [id(n), { by: 'Cook One', atISO: '2026-12-19T16:00:00Z', days: {}, done: {} }]));
    const seedWith = async (names) => {
        const { buildSeedItems, SEED_VERSION } = await import('../data/prepPlan');
        h.docs[PATH] = { items: buildSeedItems(), weeks: { [WK]: marks(names) }, picks: {}, seedVersion: SEED_VERSION };
    };
    const openPlan = () => act(async () => { fireEvent.click(screen.getByRole('tab', { name: /To prep/ })); });
    const show = (name) => act(async () => { fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Show' })).getByRole('radio', { name })); });
    const card = (n) => screen.queryByRole('group', { name: `Prep days — ${n}` });

    it('the list update only ADDS: every item, mark and date already there is untouched', async () => {
        const { buildSeedItems } = await import('../data/prepPlan');
        const items = buildSeedItems();
        for (const k of Object.keys(items)) { if (items[k].sec === 'foh') delete items[k]; else delete items[k].side; }
        delete items[id('Lime Ranch')];   // this store deleted one of the four
        items.cX = { en: 'Flank Steak', es: 'Flank Steak', sec: 'proteins', unit: '', order: 40, by: 'Cook One', atISO: 'x' };
        const weeks = { [NEXT]: { ...marks(['Sweet Chili', 'Brisket (sliced)']), cX: { by: 'A', atISO: 'x', need: addDays(NEXT, 2), days: { [NEXT]: true } } } };
        h.docs[PATH] = structuredClone({ items, weeks, picks: {}, seedVersion: 2 });
        await mount();
        const d = h.docs[PATH];
        expect(d.seedVersion).toBe(3);
        expect(d.weeks).toEqual(weeks);
        for (const [k, it] of Object.entries(items)) {
            const { side, ...rest } = d.items[k];
            expect(rest).toEqual(it);
            expect(side).toBe(['s-sweet-chili', 's-creamy-sweet-chili', 's-chili-oil'].includes(k) ? 'foh' : undefined);
        }
        expect(d.items[id('Lime Ranch')]).toBeUndefined();
        const added = Object.keys(d.items).filter(k => !items[k]);
        expect(added).toHaveLength(11);
        expect(added.every(k => k.startsWith('s-portion-') && d.items[k].sec === 'foh')).toBe(true);
        // Front of House section: what they make first, then the portioning.
        const foh = document.querySelector('[data-prep-sec="foh"]').textContent;
        expect(foh.indexOf('Sweet Chili')).toBeLessThan(foh.indexOf('Portion Vietnamese'));
    });

    it('To prep shows All, Front or Back; the next person on a shared iPad starts on All', async () => {
        await seedWith(['Thai Tea', 'Flan', 'Sweet Chili', 'Brisket (sliced)']);
        const r = await mount();
        await openPlan();
        expect(['Thai Tea', 'Flan', 'Sweet Chili', 'Brisket (sliced)'].every(card)).toBe(true);
        await show(/Front of House 3/);
        expect(card('Thai Tea') && card('Flan') && card('Sweet Chili')).toBeTruthy();
        expect(card('Brisket (sliced)')).toBeNull();
        await show(/Back of House 1/);
        expect(card('Brisket (sliced)')).toBeTruthy();
        expect(card('Thai Tea')).toBeNull();
        r.unmount();
        const same = await mount();
        expect(card('Thai Tea')).toBeNull();          // remembered for the same person
        same.unmount();
        await mount({ staffName: 'Andrew Shih' });
        expect(card('Thai Tea')).toBeTruthy();
    });

    it('Clear & save and Move on one side never touch the other side', async () => {
        await seedWith(['Thai Tea', 'Flan', 'Brisket (sliced)']);
        await mount();
        await openPlan();
        await show(/Front of House/);
        const ask = vi.spyOn(window, 'confirm').mockReturnValue(true);
        await act(async () => { fireEvent.click(screen.getByText('Clear & save · FOH')); });
        expect(ask.mock.calls.at(-1)[0]).toMatch(/Front of House list .*2 items.*Back of House’s list stays as it is/);
        expect(Object.keys(list())).toEqual([id('Brisket (sliced)')]);
        const saved = Object.entries(h.docs).find(([k]) => k.startsWith('prepHistory_webster/'))[1];
        expect(saved).toMatchObject({ side: 'foh', count: 2 });

        await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Show All' })); });
        await act(async () => { fireEvent.click(screen.getByRole('tab', { name: /All prep/ })); });
        await act(async () => { fireEvent.click(rowBtn('Thai Tea')); });
        await openPlan();
        await show(/Back of House/);
        await act(async () => { fireEvent.click(screen.getByText('Move week · BOH')); });
        await act(async () => { fireEvent.click(within(screen.getByRole('dialog')).getByText('Next week')); });
        expect(Object.keys(list())).toEqual([id('Thai Tea')]);
        expect(Object.keys(list(NEXT))).toEqual([id('Brisket (sliced)')]);
    });

    it('one tap flips an item to the other side and back — one field, marks kept', async () => {
        await seedWith(['Lime Wedges']);
        await mount();
        await openPlan();
        const before = structuredClone(h.docs[PATH].items[id('Lime Wedges')]), mark = structuredClone(list());
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Lime Wedges is Back of House — switch to Front/ })); });
        expect(h.updates.at(-1)[0]).toBe(`items.${id('Lime Wedges')}.side`);
        expect(h.docs[PATH].items[id('Lime Wedges')]).toEqual({ ...before, side: 'foh' });
        expect(list()).toEqual(mark);
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Lime Wedges is Front of House — switch to Back/ })); });
        expect(h.docs[PATH].items[id('Lime Wedges')]).toEqual(before);
        // …and from All prep → Edit list; it moves under Front of House there.
        await act(async () => { fireEvent.click(screen.getByRole('tab', { name: /All prep/ })); });
        await act(async () => { fireEvent.click(screen.getByText(/Edit list/)); });
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Lime Wedges is Back/ })); });
        expect(document.querySelector('[data-prep-sec="foh"]').textContent).toContain('Lime Wedges');
        expect(document.querySelector('[data-prep-sec="veggies"]').textContent).not.toContain('Lime Wedges');
    });

    it('Print: All unless picked; a side prints only its own items', async () => {
        await seedWith(['Thai Tea', 'Brisket (sliced)']);
        const write = vi.fn();
        vi.spyOn(window, 'open').mockReturnValue({ document: { write, close: () => {} }, focus: () => {}, print: () => {} });
        await mount();
        const print = async (side, what) => {
            await act(async () => { fireEvent.click(screen.getByText('Print')); });
            const dlg = within(screen.getByRole('dialog'));
            expect(dlg.getByRole('radio', { name: /^All/ }).getAttribute('aria-checked')).toBe('true');
            if (side) await act(async () => { fireEvent.click(dlg.getByRole('radio', { name: side })); });
            await act(async () => { fireEvent.click(dlg.getByText(what)); });
            return write.mock.calls.at(-1)[0];
        };
        const all = await print(null, /To-prep list/);
        expect(all).toContain('Thai Tea'); expect(all).toContain('Brisket');
        expect(all.indexOf('Back of House')).toBeLessThan(all.indexOf('Front of House'));
        const foh = await print(/Front/, /To-prep list/);
        expect(foh).toContain('To Prep · Front of House'); expect(foh).toContain('Thai Tea'); expect(foh).not.toContain('Brisket');
        const boh = await print(/Back/, /Whole prep list/);
        expect(boh).toContain('Prep List · Back of House'); expect(boh).toContain('Brisket'); expect(boh).not.toContain('Thai Tea');
    });

    it('taking off what someone else marked asks first', async () => {
        await seedWith(['Thai Tea']);
        await mount({ staffName: 'Andrew Shih' });
        const ask = vi.spyOn(window, 'confirm').mockReturnValue(false);
        await act(async () => { fireEvent.click(rowBtn('Thai Tea')); });
        expect(ask.mock.calls.at(-1)[0]).toMatch(/Cook One put Thai Tea on the list/);
        expect(list()[id('Thai Tea')]).toBeTruthy();
        ask.mockReturnValue(true);
        await act(async () => { fireEvent.click(rowBtn('Thai Tea')); });
        expect(list()[id('Thai Tea')]).toBeUndefined();
    });

    it('two people tapping “made” on the same item: the second tap asks instead of undoing it', async () => {
        await seedWith(['Thai Tea']);
        const day = addDays(WK, 5);
        h.docs[PATH].weeks[WK][id('Thai Tea')] = { by: 'Cook One', atISO: 'x', days: { [day]: true }, done: { [day]: { by: 'Cook One', atISO: '2026-12-19T17:00:00Z' } } };
        await mount({ staffName: 'Andrew Shih' });
        await openPlan();
        const ask = vi.spyOn(window, 'confirm').mockReturnValue(false);
        const made = () => screen.getAllByRole('button', { pressed: true }).find(b => /✓ Thai Tea/.test(b.textContent));
        await act(async () => { fireEvent.click(made()); });
        expect(ask.mock.calls.at(-1)[0]).toMatch(/Cook One marked this made/);
        expect(list()[id('Thai Tea')].done[day].by).toBe('Cook One');
        ask.mockReturnValue(true);
        await act(async () => { fireEvent.click(made()); });
        expect(list()[id('Thai Tea')].done).toEqual({});
    });

    it('editing an item saves only what was changed, not over a teammate’s edit', async () => {
        await seedWith([]);
        await mount();
        await act(async () => { fireEvent.click(screen.getByText(/Edit list/)); });
        await act(async () => { fireEvent.click(within(rowBtn('Flan').parentElement).getByLabelText('Edit')); });
        const dlg = within(screen.getByRole('dialog'));
        const { updateDoc } = await import('firebase/firestore');
        await act(async () => { await updateDoc({ path: PATH }, `items.${id('Flan')}.en`, 'Coconut Flan'); });
        fireEvent.change(dlg.getByLabelText('Unit'), { target: { value: 'trays' } });
        await act(async () => { fireEvent.click(dlg.getByText('Save')); });
        expect(h.docs[PATH].items[id('Flan')]).toMatchObject({ en: 'Coconut Flan', unit: 'trays', sec: 'sweets' });
    });
});
