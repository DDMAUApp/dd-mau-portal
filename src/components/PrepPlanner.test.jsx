// PrepPlanner — real component over an in-memory Firestore doc. updateDoc
// applies the FieldPath pairs exactly like Firestore would and re-fires the
// snapshot, so these tests prove the field-level writes (team editing) land.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act, within } from '@testing-library/react';

const h = vi.hoisted(() => ({ docs: {}, listeners: {}, updates: [], autoId: 0 }));
vi.mock('../firebase', () => ({ db: {} }));
vi.mock('firebase/firestore', () => {
    const DEL = { __del: true };
    class FieldPath { constructor(...s) { this.segs = s; } }
    const fire = (path) => { for (const cb of h.listeners[path] || []) cb({ exists: () => !!h.docs[path], data: () => structuredClone(h.docs[path]) }); };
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
        getDocs: async (col) => ({ docs: Object.entries(h.docs).filter(([k]) => k.startsWith(col.path + '/'))
            .sort((a, b) => String(b[1].savedAt).localeCompare(String(a[1].savedAt)))
            .map(([k, v]) => ({ id: k.split('/').pop(), data: () => structuredClone(v) })) }),
        onSnapshot: (ref, cb) => { (h.listeners[ref.path] ||= []).push(cb); setTimeout(() => cb({ exists: () => !!h.docs[ref.path], data: () => structuredClone(h.docs[ref.path]) }), 0); return () => {}; },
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
    };
});
vi.mock('../data/firestoreRevive', () => ({ watchdogWrite: (p) => p, watchdogTransaction: (p) => p, resilientSnapshot: (_l, attach) => attach(() => {}, () => {}) }));
vi.mock('../toast', () => ({ toast: vi.fn() }));
vi.mock('../capacitor-bridge', () => ({ printViaNative: vi.fn(), pushBackHandler: () => () => {} }));

import PrepPlanner from './PrepPlanner';
import { slugId, chiDayKey, openDaysFrom } from '../data/prepPlan';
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
        expect(h.docs[PATH].picks).toEqual({});
        expect(screen.getAllByText('Freezer').length).toBeGreaterThan(0);
        expect(screen.getByText('Fried Shrimp Rolls')).toBeTruthy();
    });

    it('tap = highlight with name + time, written as stamp fields only — tap again removes it', async () => {
        await mount();
        await act(async () => { fireEvent.click(rowBtn('Fried Shrimp Rolls')); });
        expect(h.updates.at(-1).slice(0, 2)).toEqual([`picks.${ROLLS}.by`, `picks.${ROLLS}.atISO`]);
        expect(h.docs[PATH].picks[ROLLS]).toMatchObject({ by: 'Cook One' });
        expect(rowBtn('Fried Shrimp Rolls').getAttribute('aria-pressed')).toBe('true');
        expect(screen.getByText(/✓ Cook One · /)).toBeTruthy();

        // need-by dropdown in the row → only picks.<id>.need changes
        const sel = screen.getByLabelText(/^Need by — Fried Shrimp Rolls/);
        await act(async () => { fireEvent.change(sel, { target: { value: firstOpen() } }); });
        expect(h.updates.at(-1)[0]).toBe(`picks.${ROLLS}.need`);
        expect(h.docs[PATH].picks[ROLLS].need).toBe(firstOpen());

        await act(async () => { fireEvent.click(rowBtn('Fried Shrimp Rolls')); });
        expect(h.docs[PATH].picks[ROLLS]).toBeUndefined();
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
        h.docs[PATH].picks[ROLLS].note = 'from iPad';
        h.docs[PATH].picks[ROLLS].days = { '2026-12-19': true };
        await act(async () => { fireEvent.change(screen.getByLabelText(/^Need by — Crab Rangoons/), { target: { value: firstOpen() } }); });
        expect(h.docs[PATH].picks[ROLLS].note).toBe('from iPad');
        expect(h.docs[PATH].picks[slugId('Crab Rangoons')].need).toBe(firstOpen());
    });

    it('tapping in and out of a text box does not save an old value over a teammate', async () => {
        await mount();
        await act(async () => { fireEvent.click(rowBtn('Fried Shrimp Rolls')); });
        await act(async () => { fireEvent.click(screen.getByRole('tab', { name: /To prep/ })); });
        const amount = screen.getByLabelText('Amount');
        fireEvent.focus(amount);
        // teammate saves "4 pans" while this box is focused
        const { updateDoc } = await import('firebase/firestore');
        await act(async () => { await updateDoc({ path: PATH }, `picks.${ROLLS}.qty`, '4 pans'); });
        const n = h.updates.length;
        fireEvent.blur(amount);
        expect(h.updates.length).toBe(n);
        expect(h.docs[PATH].picks[ROLLS].qty).toBe('4 pans');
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
        expect(field.startsWith(`picks.${ROLLS}.days.`)).toBe(true);
        const day = field.split('.').pop();
        expect(new Date(day + 'T12:00:00Z').getUTCDay()).toBe(6);
        expect(h.docs[PATH].picks[ROLLS].days[day]).toBe(true);

        // Calendar chip → done stamp
        const chip = screen.getAllByRole('button', { name: /☐ Fried Shrimp Rolls/ })[0];
        await act(async () => { fireEvent.click(chip); });
        expect(h.docs[PATH].picks[ROLLS].done[day]).toMatchObject({ by: 'Cook One' });
        expect(screen.getAllByText('Made ✓').length).toBe(1);

        // Clear made
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        await act(async () => { fireEvent.click(screen.getByText(/Clear 1 made/)); });
        expect(h.docs[PATH].picks[ROLLS]).toBeUndefined();
    });

    it('anyone can add a missing item from search; it is added AND marked to prep', async () => {
        await mount();
        fireEvent.change(screen.getByLabelText('Search prep'), { target: { value: 'Pickled Daikon' } });
        await act(async () => { fireEvent.click(screen.getByText(/Add "Pickled Daikon" and mark it to prep/)); });
        await act(async () => { fireEvent.click(screen.getByText('Add', { selector: 'button' })); });
        const [id, it] = Object.entries(h.docs[PATH].items).find(([, v]) => v.en === 'Pickled Daikon');
        expect(it).toMatchObject({ sec: 'other', by: 'Cook One' });
        expect(h.docs[PATH].picks[id]).toMatchObject({ by: 'Cook One' });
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
        const list = [...staffList, { id: 9, name: 'Server One', role: 'Server', scheduleSide: 'foh' }];
        render(<PrepPlanner language="en" staffName="Server One" storeLocation="webster" staffList={list} />);
        await act(async () => { await new Promise(res => setTimeout(res, 5)); });
        expect(screen.getByText(/Front of house: add your sauces/)).toBeTruthy();
        fireEvent.change(screen.getByLabelText('Search prep'), { target: { value: 'Peanut sauce cups' } });
        await act(async () => { fireEvent.click(screen.getByText(/Add "Peanut sauce cups"/)); });
        const dialog = screen.getByRole('dialog');
        const chip = within(dialog).getAllByRole('button', { pressed: false }).find(b => /Tmrw|\w{3} \d+\/\d+/.test(b.textContent));
        await act(async () => { fireEvent.click(chip); });
        await act(async () => { fireEvent.click(within(dialog).getByText('Add', { selector: 'button' })); });
        const [id, it] = Object.entries(h.docs[PATH].items).find(([, v]) => v.en === 'Peanut sauce cups');
        expect(it.sec).toBe('foh');
        expect(h.docs[PATH].picks[id].need).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(new Date(h.docs[PATH].picks[id].need + 'T12:00:00Z').getUTCDay()).not.toBe(0);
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
        expect(h.docs[PATH].picks[id]).toBeUndefined();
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
        expect(d.seedVersion).toBe(2);
        expect(d.items['s-thai-basil']).toMatchObject({ en: 'Thai Basil', sec: 'veggies' });
        expect(d.items['s-simple-syrup'].sec).toBe('drinks');
        expect(d.items[ROLLS]).toBeUndefined();              // not resurrected
        expect(d.items['s-crab-rangoons'].en).toBe('Crab Rangoon (ours)');
        expect(d.items['s-mint']).toBeUndefined();           // no duplicate of their Mint
        expect(d.picks['s-crab-rangoons'].qty).toBe('2');
        const n = Object.keys(d.items).length;
        // a second device/open does nothing more
        await mount();
        expect(Object.keys(h.docs[PATH].items).length).toBe(n);
    });
});

describe('history: save, save & clear, put back', () => {
    it('Save & clear archives exactly the live marks, clears them; Undo puts them back', async () => {
        const { toast } = await import('../toast');
        await mount();
        await act(async () => { fireEvent.click(rowBtn('Fried Shrimp Rolls')); fireEvent.click(rowBtn('Crab Rangoons')); });
        await act(async () => { fireEvent.click(screen.getByRole('tab', { name: /To prep/ })); });
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        await act(async () => { fireEvent.click(screen.getByText(/Save & clear/)); });
        expect(h.docs[PATH].picks).toEqual({});
        const hist = Object.entries(h.docs).filter(([k]) => k.startsWith('prepHistory_webster/'));
        expect(hist).toHaveLength(1);
        expect(hist[0][1]).toMatchObject({ kind: 'clear', count: 2, savedBy: 'Cook One' });
        expect(hist[0][1].items[ROLLS].en).toBe('Fried Shrimp Rolls');
        // Undo from the toast
        const call = toast.mock.calls.findLast(c => c[1]?.actionLabel === 'Undo');
        await act(async () => { await call[1].onAction(); });
        expect(Object.keys(h.docs[PATH].picks).sort()).toEqual([slugId('Crab Rangoons'), ROLLS].sort());
    });

    it('Put back from History keeps anything marked now, and re-adds a deleted item', async () => {
        await mount();
        await act(async () => { fireEvent.click(rowBtn('Fried Shrimp Rolls')); fireEvent.click(rowBtn('Crab Rangoons')); });
        await act(async () => { fireEvent.click(screen.getByRole('tab', { name: /To prep/ })); });
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        await act(async () => { fireEvent.click(screen.getByText(/Save & clear/)); });
        // someone re-marks rangoons with a new amount; someone deletes rolls from the list
        const { updateDoc } = await import('firebase/firestore');
        await act(async () => { await updateDoc({ path: PATH }, `picks.${slugId('Crab Rangoons')}`, { by: 'Server One', atISO: 'x', qty: '9' }); });
        await act(async () => { await updateDoc({ path: PATH }, `items.${ROLLS}`, { __del: true }); });
        delete h.docs[PATH].items[ROLLS];
        await act(async () => { fireEvent.click(screen.getByText(/History/)); });
        await act(async () => { await new Promise(r => setTimeout(r, 5)); });
        const dialog = screen.getByRole('dialog');
        await act(async () => { fireEvent.click(within(dialog).getByText(/Saved & cleared/)); });
        await act(async () => { fireEvent.click(within(dialog).getByText(/Put back on To prep/)); });
        expect(h.docs[PATH].picks[slugId('Crab Rangoons')].qty).toBe('9');          // today's mark kept
        expect(h.docs[PATH].items[ROLLS].en).toBe('Fried Shrimp Rolls');              // re-added
        expect(h.docs[PATH].picks[ROLLS].by).toBe('Cook One');                        // its mark restored
    });

    it('week bar + strip: chips jump weeks; swipe changes week', async () => {
        await mount();
        await act(async () => { fireEvent.click(screen.getByRole('tab', { name: /To prep/ })); });
        const strip = screen.getByRole('tablist', { name: 'Weeks' });
        const chips = within(strip).getAllByRole('tab');
        expect(chips.length).toBeGreaterThanOrEqual(11);
        expect(chips.find(c => c.getAttribute('aria-selected') === 'true').textContent).toMatch(/This week/);
        await act(async () => { fireEvent.click(within(strip).getByText('Next week')); });
        expect(screen.getByText(/Jump to this week/)).toBeTruthy();
        await act(async () => { fireEvent.click(screen.getByText(/Jump to this week/)); });
        expect(within(strip).getAllByRole('tab').find(c => c.getAttribute('aria-selected') === 'true').textContent).toMatch(/This week/);
    });
});
