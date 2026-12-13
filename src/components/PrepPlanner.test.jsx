// PrepPlanner — real component over an in-memory Firestore doc. updateDoc
// applies the FieldPath pairs exactly like Firestore would and re-fires the
// snapshot, so these tests prove the field-level writes (team editing) land.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act, within } from '@testing-library/react';

const h = vi.hoisted(() => ({ docs: {}, listeners: {}, updates: [] }));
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
        doc: (_db, ...segs) => ({ path: segs.join('/') }),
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
            let pending = null;
            await fn({ get: async (ref) => ({ exists: () => !!h.docs[ref.path] }), set: (ref, data) => { pending = [ref, data]; } });
            if (pending) { h.docs[pending[0].path] = structuredClone(pending[1]); fire(pending[0].path); }
        },
        serverTimestamp: () => 'TS',
        deleteField: () => DEL,
    };
});
vi.mock('../data/firestoreRevive', () => ({ watchdogWrite: (p) => p, watchdogTransaction: (p) => p }));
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

    it('tap = highlight with name + time, written as ONE field (picks.<id>) — tap again removes it', async () => {
        await mount();
        await act(async () => { fireEvent.click(rowBtn('Fried Shrimp Rolls')); });
        expect(h.updates.at(-1)[0]).toBe(`picks.${ROLLS}`);
        expect(h.docs[PATH].picks[ROLLS]).toMatchObject({ by: 'Cook One', need: null, days: {}, done: {} });
        expect(rowBtn('Fried Shrimp Rolls').getAttribute('aria-pressed')).toBe('true');
        expect(screen.getByText(/✓ Cook One · /)).toBeTruthy();

        // need-by chip → only picks.<id>.need changes
        await act(async () => { fireEvent.click(screen.getAllByLabelText(/^Need by /)[0]); });
        expect(h.updates.at(-1)[0]).toBe(`picks.${ROLLS}.need`);
        expect(h.docs[PATH].picks[ROLLS].need).toBe(firstOpen());

        await act(async () => { fireEvent.click(rowBtn('Fried Shrimp Rolls')); });
        expect(h.docs[PATH].picks[ROLLS]).toBeUndefined();
    });

    it('two teammates editing different fields both land', async () => {
        await mount();
        await act(async () => { fireEvent.click(rowBtn('Fried Shrimp Rolls')); fireEvent.click(rowBtn('Crab Rangoons')); });
        // Someone else (another device) sets a note on rolls directly.
        h.docs[PATH].picks[ROLLS].note = 'from iPad';
        await act(async () => { fireEvent.click(screen.getAllByLabelText(/^Need by /)[7]); }); // first chip on rangoons (7 per row)
        expect(h.docs[PATH].picks[ROLLS].note).toBe('from iPad');
        expect(h.docs[PATH].picks[slugId('Crab Rangoons')].need).toBe(firstOpen());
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
