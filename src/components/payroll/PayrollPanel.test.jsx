/** @vitest-environment jsdom */
// Render smoke test for the payroll wizard. Confirms the component tree mounts
// without crashing and the owner-gate logic branches correctly — WITHOUT any
// Firestore network/writes (the store is mocked). The money correctness is
// covered by engine.test.js + the local parity harness; this guards the UI shell.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';

vi.mock('../../data/payroll/payrollStore.js', () => ({
    loadPayrollMeta: vi.fn().mockResolvedValue(null),
    loadRoster: vi.fn().mockResolvedValue({ version: 1, WG: { people: {}, salary: [] }, MH: { people: {}, salary: [] } }),
    setPayrollPassword: vi.fn().mockResolvedValue(undefined),
    verifyPayrollPassword: vi.fn().mockResolvedValue(false),
    nameAliasesFromMeta: () => ({}),
    saveRoster: vi.fn().mockResolvedValue(undefined),
    saveRun: vi.fn().mockResolvedValue(undefined),
    loadLatestRunSummary: vi.fn().mockResolvedValue(null),
    loadRunHistory: vi.fn().mockResolvedValue([]),
}));
// capacitor-bridge pulls @capacitor/core; stub it so the import graph is clean in jsdom.
vi.mock('../../capacitor-bridge', () => ({
    downloadFile: vi.fn().mockResolvedValue({ ok: true }),
    pushBackHandler: () => () => {},
    popBackHandler: () => {},
}));
vi.mock('../../toast', () => ({ toast: vi.fn() }));

import PayrollPanel from './PayrollPanel';
import { loadPayrollMeta, verifyPayrollPassword } from '../../data/payroll/payrollStore.js';

// Opens the panel the way an owner does: through the password gate.
async function renderUnlocked() {
    loadPayrollMeta.mockResolvedValueOnce({ passwordHash: 'h', passwordSalt: 's' });
    verifyPayrollPassword.mockResolvedValueOnce(true);
    const view = render(<PayrollPanel language="en" staffName="Andrew" staffList={OWNER} />);
    fireEvent.change(await screen.findByPlaceholderText('Payroll password'), { target: { value: 'test-pw' } });
    fireEvent.click(screen.getByText('Unlock'));
    await screen.findByText(/Import this period's Toast files/i);
    return view;
}

const OWNER = [{ id: 40, name: 'Andrew' }, { id: 41, name: 'Julie' }];

beforeEach(() => { try { sessionStorage.clear(); } catch { /* ignore */ } });
afterEach(() => cleanup());

describe('PayrollPanel shell', () => {
    it('shows owner-only for a non-owner', () => {
        render(<PayrollPanel language="en" staffName="Bob Server" staffList={[{ id: 7, name: 'Bob Server' }]} />);
        expect(screen.getByText(/owner-only/i)).toBeTruthy();
    });

    it('shows the password gate (set-password mode) for an owner with no password yet', async () => {
        render(<PayrollPanel language="en" staffName="Andrew" staffList={OWNER} />);
        // Gate heading renders immediately; set-password copy appears after meta resolves to null.
        expect(await screen.findByText(/Set a payroll password/i)).toBeTruthy();
    });

    it('asks for the password again every time it is opened', async () => {
        const { unmount } = await renderUnlocked();
        expect(sessionStorage.getItem('ddmau:payrollUnlocked')).toBeNull();
        unmount();                                   // Close / sign out
        loadPayrollMeta.mockResolvedValueOnce({ passwordHash: 'h', passwordSalt: 's' });
        render(<PayrollPanel language="en" staffName="Andrew" staffList={OWNER} />);
        expect(await screen.findByPlaceholderText('Payroll password')).toBeTruthy();
        expect(screen.queryByText(/Import this period's Toast files/i)).toBeNull();
    });

    it('ignores and clears an unlock flag left by an older version', async () => {
        sessionStorage.setItem('ddmau:payrollUnlocked', '1');
        loadPayrollMeta.mockResolvedValueOnce({ passwordHash: 'h', passwordSalt: 's' });
        render(<PayrollPanel language="en" staffName="Andrew" staffList={OWNER} />);
        expect(await screen.findByPlaceholderText('Payroll password')).toBeTruthy();
        expect(sessionStorage.getItem('ddmau:payrollUnlocked')).toBeNull();
    });

    it('stays locked on a wrong password', async () => {
        loadPayrollMeta.mockResolvedValueOnce({ passwordHash: 'h', passwordSalt: 's' });
        render(<PayrollPanel language="en" staffName="Andrew" staffList={OWNER} />);
        fireEvent.change(await screen.findByPlaceholderText('Payroll password'), { target: { value: 'nope' } });
        fireEvent.click(screen.getByText('Unlock'));
        await waitFor(() => expect(verifyPayrollPassword).toHaveBeenCalled());
        expect(screen.queryByText(/Import this period's Toast files/i)).toBeNull();
    });
});

// ── 📝 Notes tab (2026-08-29) ────────────────────────────────────────────
vi.mock('../../data/payroll/payrollNotes.js', () => {
    let listeners = [];
    let notes = [];
    const emit = () => listeners.forEach((cb) => cb([...notes]));
    return {
        subscribePayrollNotes: vi.fn((cb) => { listeners.push(cb); cb([...notes]); return () => { listeners = listeners.filter((l) => l !== cb); }; }),
        addPayrollNote: vi.fn(async ({ text, byName }) => {
            notes.unshift({ id: `n${notes.length + 1}`, text, byName, createdAt: { toMillis: () => Date.now() }, done: false, doneBy: null, doneAt: null });
            emit();
            return { ok: true, id: notes[0].id };
        }),
        setPayrollNoteDone: vi.fn(async (id, done, byName) => {
            const n = notes.find((x) => x.id === id);
            if (n) { n.done = done; n.doneBy = done ? byName : null; n.doneAt = done ? { toMillis: () => Date.now() } : null; }
            emit();
            return { ok: true };
        }),
        deletePayrollNote: vi.fn(async (id) => { notes = notes.filter((x) => x.id !== id); emit(); return { ok: true }; }),
    };
});


describe('PayrollPanel notes tab', () => {
    it('adds a note with author + stamp, toggles done with strike-through', async () => {
        await renderUnlocked();
        // open the Notes tab
        const tab = await screen.findByText(/📝 Notes/);
        fireEvent.click(tab);
        // add a note
        const ta = await screen.findByPlaceholderText(/Write a note or reminder/i);
        fireEvent.change(ta, { target: { value: 'Edith needs to be paid vacation pay' } });
        fireEvent.click(screen.getByText('Add'));
        const noteText = await screen.findByText('Edith needs to be paid vacation pay');
        expect(noteText).toBeTruthy();
        // author stamp
        expect(screen.getByText(/— Andrew ·/)).toBeTruthy();
        expect(noteText.className).not.toMatch(/line-through/);
        // toggle done → strike-through + done stamp
        fireEvent.click(screen.getByLabelText('Mark done'));
        await waitFor(() => expect(screen.getByText('Edith needs to be paid vacation pay').className).toMatch(/line-through/));
        expect(screen.getByText(/done by Andrew/)).toBeTruthy();
        // uncheck → line comes back off
        fireEvent.click(screen.getByLabelText('Mark not done'));
        await waitFor(() => expect(screen.getByText('Edith needs to be paid vacation pay').className).not.toMatch(/line-through/));
    });
});

describe('PayrollPanel notes popup on People & DD', () => {
    it('pops open reminders when entering People & Direct Deposit, once per session', async () => {
        await renderUnlocked();
        // seed a note via the Notes tab
        fireEvent.click(await screen.findByText(/📝 Notes/));
        const ta = await screen.findByPlaceholderText(/Write a note or reminder/i);
        fireEvent.change(ta, { target: { value: 'Edith needs vacation pay' } });
        fireEvent.click(screen.getByText('Add'));
        await screen.findByText('Edith needs vacation pay');
        // enter People & DD → popup appears with the open note
        fireEvent.click(screen.getByText(/People & Direct Deposit/));
        expect(await screen.findByText(/Payroll reminders/)).toBeTruthy();
        expect(screen.getAllByText(/Edith needs vacation pay/).length).toBeGreaterThan(0);
        // close, leave, re-enter → does NOT pop again this session
        fireEvent.click(screen.getByText('Close'));
        await waitFor(() => expect(screen.queryByText(/Payroll reminders/)).toBeNull());
        fireEvent.click(screen.getByText(/📝 Notes/));
        fireEvent.click(screen.getByText(/People & Direct Deposit/));
        await new Promise((r) => setTimeout(r, 50));
        expect(screen.queryByText(/Payroll reminders/)).toBeNull();
    });
});

// ── Two jobs on the People & DD page (2026-09-22) ─────────────────────────
import * as store from '../../data/payroll/payrollStore.js';

describe('People & DD page shows both jobs’ pay', () => {
    it('one line per job with its rate; master lock on its own line; typing locks one job', async () => {
        store.loadRoster.mockResolvedValueOnce({
            version: 1,
            WG: { people: {}, salary: [] },
            MH: { people: { rosadiaz: {
                first: 'Rosa', last: 'Diaz', section: 'FOH', direct_deposit: true, rate_override: 17, last_rate: 16,
                last_jobs: [{ key: 'lead', label: 'Lead', toast_rate: null }, { key: 'cashier', label: 'Cashier', toast_rate: 12 }],
            } }, salary: [] },
        });
        await renderUnlocked();
        await screen.findByText(/Import this period's Toast files/i);
        fireEvent.click(screen.getAllByText(/People/i)[0]);
        const lead = await screen.findByLabelText('Lead pay rate');
        const cashier = screen.getByLabelText('Cashier pay rate');
        expect(screen.getByLabelText('Master pay rate').value).toBe('17');
        expect(lead.value).toBe('17');          // no job lock → master rate
        expect(cashier.value).toBe('17');
        expect(screen.getByText('$12.00')).toBeTruthy();   // Toast's Cashier rate column
        expect(screen.getByText('none')).toBeTruthy();     // Toast had no Lead rate
        fireEvent.change(cashier, { target: { value: '15' } });
        fireEvent.blur(cashier);
        expect(screen.getByLabelText('Cashier pay rate').value).toBe('15');
        expect(screen.getByLabelText('Lead pay rate').value).toBe('17');
        await waitFor(() => expect(store.saveRoster).toHaveBeenCalled());
        const saved = store.saveRoster.mock.calls.at(-1)[0];
        expect(saved.MH.people.rosadiaz.job_rates).toEqual({ cashier: 15 });
        expect(saved.MH.people.rosadiaz.rate_override).toBe(17);
    });
});

// ── Edit list: remove people with an are-you-sure (2026-12-19) ────────────
describe('People & DD edit list', () => {
    const two = () => ({
        version: 1,
        WG: { people: {
            rosadiaz: { first: 'Rosa', last: 'Diaz', section: 'BOH', direct_deposit: true, last_rate: 16 },
            samlee: { first: 'Sam', last: 'Lee', section: 'FOH', last_rate: 12 },
        }, salary: [] },
        MH: { people: {}, salary: [] },
    });
    const open = async () => {
        store.loadRoster.mockResolvedValueOnce(two());
        store.saveRoster.mockClear();
        await renderUnlocked();
        await screen.findByText(/Import this period's Toast files/i);
        fireEvent.click(screen.getAllByText(/People/i)[0]);
        fireEvent.click(await screen.findByText(/Edit list/));
    };
    it('asks first; Cancel changes nothing; Yes moves them to Removed people; Put back returns them', async () => {
        await open();
        expect(screen.getByText('Remove').disabled).toBe(true);
        fireEvent.click(screen.getByLabelText('Remove Rosa Diaz'));
        fireEvent.click(screen.getByText('Remove 1'));
        expect(await screen.findByText('Are you sure?')).toBeTruthy();
        fireEvent.click(screen.getByText('Cancel'));
        expect(store.saveRoster).not.toHaveBeenCalled();
        fireEvent.click(screen.getByText('Remove 1'));
        fireEvent.click(await screen.findByText('Yes, remove'));
        await screen.findByText('Removed people (1)');
        const saved = store.saveRoster.mock.calls.at(-1)[0];
        expect(Object.keys(saved.WG.people)).toEqual(['samlee']);
        expect(saved.WG.archived.rosadiaz).toMatchObject({ direct_deposit: true, archived_by: 'Andrew' });
        fireEvent.click(screen.getByText('Put back'));
        await waitFor(() => expect(screen.queryByText(/Removed people/)).toBeNull());
        expect(Object.keys(store.saveRoster.mock.calls.at(-1)[0].WG.people).sort()).toEqual(['rosadiaz', 'samlee']);
    });
    it('a failed save keeps the person on the list', async () => {
        await open();
        store.saveRoster.mockRejectedValueOnce(new Error('offline'));
        fireEvent.click(screen.getByLabelText('Remove Sam Lee'));
        fireEvent.click(screen.getByText('Remove 1'));
        fireEvent.click(await screen.findByText('Yes, remove'));
        await waitFor(() => expect(screen.queryByText('Are you sure?')).toBeNull());
        expect(screen.queryByText(/Removed people/)).toBeNull();
        expect(screen.getByLabelText('Remove Sam Lee')).toBeTruthy();
    });
});
