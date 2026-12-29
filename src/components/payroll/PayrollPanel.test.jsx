/** @vitest-environment jsdom */
// Render smoke test for the payroll wizard. Confirms the component tree mounts
// without crashing and the owner-gate logic branches correctly — WITHOUT any
// Firestore network/writes (the store is mocked). The money correctness is
// covered by engine.test.js + the local parity harness; this guards the UI shell.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, act } from '@testing-library/react';

vi.mock('../../data/payroll/payrollStore.js', () => ({
    loadPayroll: vi.fn(async () => ({ roster: { version: 1, WG: { people: {}, salary: [] }, MH: { people: {}, salary: [] } }, meta: null })),
    nameAliasesFromMeta: () => ({}),
    saveRoster: vi.fn().mockResolvedValue(undefined),
    saveRun: vi.fn().mockResolvedValue(undefined),
    loadLatestRunSummary: vi.fn().mockResolvedValue(null),
    loadRunHistory: vi.fn().mockResolvedValue([]),
    loadRuns: vi.fn().mockResolvedValue([]),
}));
const gate = vi.hoisted(() => ({ locked: null }));
vi.mock('../../data/payroll/payrollApi.js', () => ({
    checkPayrollGate: vi.fn(async () => ({ ok: false, reason: 'need_password' })),
    unlockPayroll: vi.fn(async (id, pw) => (pw === 'test-pw' ? { ok: true } : { ok: false, reason: 'wrong_password' })),
    setPayrollPassword: vi.fn(async () => ({ ok: true })),
    lockPayroll: vi.fn(),
    onPayrollLocked: (cb) => { gate.locked = cb; return () => {}; },
    payrollCall: vi.fn(async () => ({ items: [] })),
    payrollSave: vi.fn(async () => ({ ok: true })),
}));
vi.mock('../../data/pinAuth', () => ({ serverPinCheck: vi.fn(async (pin) => (pin === '9999' ? { ok: true } : { ok: false, reason: 'wrong_pin' })) }));
// capacitor-bridge pulls @capacitor/core; stub it so the import graph is clean in jsdom.
vi.mock('../../capacitor-bridge', () => ({
    downloadFile: vi.fn().mockResolvedValue({ ok: true }),
    pushBackHandler: () => () => {},
    popBackHandler: () => {},
}));
vi.mock('../../toast', () => ({ toast: vi.fn() }));

import PayrollPanel from './PayrollPanel';
import { checkPayrollGate, unlockPayroll, lockPayroll, setPayrollPassword, payrollCall } from '../../data/payroll/payrollApi.js';

// Opens the panel the way an owner does: through the password gate.
async function renderUnlocked() {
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

    it('asks an owner to set a password when there is none, 8 characters or more', async () => {
        checkPayrollGate.mockResolvedValueOnce({ ok: false, reason: 'not_set' });
        render(<PayrollPanel language="en" staffName="Andrew" staffList={OWNER} />);
        expect(await screen.findByText(/Set a payroll password/i)).toBeTruthy();
        fireEvent.change(screen.getByPlaceholderText('New payroll password'), { target: { value: 'short' } });
        fireEvent.click(screen.getByText('Set password & open'));
        expect(await screen.findByText(/at least 8 characters/)).toBeTruthy();
        expect(setPayrollPassword).not.toHaveBeenCalled();
    });

    it('asks for the password again every time it is opened, and drops the pass on close', async () => {
        lockPayroll.mockClear();
        const { unmount } = await renderUnlocked();
        unmount();                                   // Close / sign out
        expect(lockPayroll).toHaveBeenCalled();
        render(<PayrollPanel language="en" staffName="Andrew" staffList={OWNER} />);
        expect(await screen.findByPlaceholderText('Payroll password')).toBeTruthy();
        expect(screen.queryByText(/Import this period's Toast files/i)).toBeNull();
    });

    it('ignores and clears an unlock flag left by an older version', async () => {
        sessionStorage.setItem('ddmau:payrollUnlocked', '1');
        render(<PayrollPanel language="en" staffName="Andrew" staffList={OWNER} />);
        expect(await screen.findByPlaceholderText('Payroll password')).toBeTruthy();
        expect(sessionStorage.getItem('ddmau:payrollUnlocked')).toBeNull();
    });

    it('stays locked on a wrong password and says how long a lockout lasts', async () => {
        render(<PayrollPanel language="en" staffName="Andrew" staffList={OWNER} />);
        const box = await screen.findByPlaceholderText('Payroll password');
        fireEvent.change(box, { target: { value: 'nope' } });
        fireEvent.click(screen.getByText('Unlock'));
        expect(await screen.findByText('Wrong payroll password.')).toBeTruthy();
        unlockPayroll.mockResolvedValueOnce({ ok: false, reason: 'locked', lockedMs: 300000 });
        fireEvent.change(box, { target: { value: 'nope' } });
        fireEvent.click(screen.getByText('Unlock'));
        expect(await screen.findByText(/Wait 5 minutes/)).toBeTruthy();
        expect(screen.queryByText(/Import this period's Toast files/i)).toBeNull();
    });

    it('asks for the PIN first when the sign-in pass ran out', async () => {
        checkPayrollGate.mockResolvedValueOnce({ ok: false, reason: 'need_pin' });
        render(<PayrollPanel language="en" staffName="Andrew" staffList={OWNER} />);
        fireEvent.change(await screen.findByPlaceholderText('Your PIN'), { target: { value: '9999' } });
        fireEvent.click(screen.getByText('Next'));
        expect(await screen.findByPlaceholderText('Payroll password')).toBeTruthy();
    });

    it('shows the gate again when the server ends the pass', async () => {
        await renderUnlocked();
        act(() => gate.locked());
        expect(await screen.findByPlaceholderText('Payroll password')).toBeTruthy();
    });

    it('a failed pay-add load offers Try again instead of an empty list', async () => {
        payrollCall.mockRejectedValueOnce(new Error('x'));
        await renderUnlocked();
        fireEvent.click(await screen.findByText('Try again'));
        await waitFor(() => expect(screen.queryByText(/Couldn't load the queued/)).toBeNull());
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
        store.loadPayroll.mockResolvedValueOnce({ meta: null, roster: {
            version: 1,
            WG: { people: {}, salary: [] },
            MH: { people: { rosadiaz: {
                first: 'Rosa', last: 'Diaz', section: 'FOH', direct_deposit: true, rate_override: 17, last_rate: 16,
                last_jobs: [{ key: 'lead', label: 'Lead', toast_rate: null }, { key: 'cashier', label: 'Cashier', toast_rate: 12 }],
            } }, salary: [] },
        } });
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
        store.loadPayroll.mockResolvedValueOnce({ roster: two(), meta: null });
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

// ── "New" tag and "New DD" (2026-12-29) ───────────────────────────────────
describe('People & DD: New tag and New DD', () => {
    it('tags only first-payroll people; New DD turns on DD, saves, and turns off again', async () => {
        store.loadPayroll.mockResolvedValueOnce({ meta: null, roster: { version: 1, MH: { people: {}, salary: [] }, WG: { salary: [], people: {
            ana: { first: 'Ana', last: 'Old', section: 'FOH', first_seen: '11.30.26-12.13.26', last_seen: '12.14.26-12.27.26' },
            bo: { first: 'Bo', last: 'Fresh', section: 'BOH', first_seen: '12.14.26-12.27.26', last_seen: '12.14.26-12.27.26' },
        } } } });
        store.saveRoster.mockClear();
        await renderUnlocked();
        fireEvent.click(screen.getAllByText(/People/i)[0]);
        expect(await screen.findAllByText('New')).toHaveLength(1);
        expect(screen.getByText('New').closest('td').textContent).toContain('Bo Fresh');
        const btn = screen.getByLabelText('Ana Old has a new direct deposit account');
        fireEvent.click(btn);
        expect(btn.getAttribute('aria-pressed')).toBe('true');
        expect(screen.getByLabelText('Ana Old direct deposit').checked).toBe(true);
        expect(store.saveRoster.mock.calls.at(-1)[0].WG.people.ana).toMatchObject({ dd_new: 'next', direct_deposit: true });
        fireEvent.click(btn);
        expect(store.saveRoster.mock.calls.at(-1)[0].WG.people.ana.dd_new).toBeUndefined();
    });
});
