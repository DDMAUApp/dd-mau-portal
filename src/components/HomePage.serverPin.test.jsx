// Lock screen asks the server for the PIN (stage B, 2026-12-09).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, fireEvent } from '@testing-library/react';

vi.mock('../firebase', () => ({ db: {}, storage: {}, functions: {} }));
vi.mock('firebase/firestore', () => ({ collection: vi.fn(), addDoc: vi.fn(() => Promise.resolve()), serverTimestamp: vi.fn(), doc: vi.fn(), getDoc: vi.fn(() => new Promise(() => {})), setDoc: vi.fn(), updateDoc: vi.fn(), onSnapshot: vi.fn(() => () => {}), query: vi.fn(), where: vi.fn(), getDocs: vi.fn(() => new Promise(() => {})), limit: vi.fn(), orderBy: vi.fn() }));
vi.mock('../messaging', () => ({ isSharedDeviceModeEnabled: () => false, setSharedDeviceMode: vi.fn(), purgeDeviceTokensAllStaff: vi.fn() }));
const callable = vi.fn();
vi.mock('firebase/functions', () => ({ httpsCallable: (_f, name) => (data) => callable(name, data) }));
vi.mock('../data/deviceId', () => ({ getOrCreateDeviceId: () => 'device-123456' }));

import HomePage from './HomePage';

const B_LIST = [{ id: 40, name: 'Andrew Shih', pin: '1111' }, { id: 7, name: 'Emma', pin: '2222' }, { id: 8, name: 'Eva', pin: '2222' }];
const C_LIST = B_LIST.map(({ pin, ...s }) => s);
const offline = () => { const e = new Error('x'); e.code = 'functions/unavailable'; throw e; };

async function typePin(digits) {
    for (const d of digits) fireEvent.keyDown(window, { key: d });
    await act(async () => { await new Promise(r => setTimeout(r, 200)); });
}
const show = async (list, onSelectStaff) => {
    await act(async () => { render(<HomePage onSelectStaff={onSelectStaff} language="en" staffList={list} staffListReady />); });
};

beforeEach(() => { window.matchMedia = window.matchMedia || ((q) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })); localStorage.clear(); callable.mockReset(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('lock screen → server PIN check', () => {
    it('right PIN: signs in as the server says, keeps the pass', async () => {
        callable.mockResolvedValue({ data: { ok: true, staffId: 40, name: 'Andrew Shih', ticket: 'T40' } });
        const onSelect = vi.fn();
        await show(B_LIST, onSelect);
        await typePin('1111');
        expect(callable).toHaveBeenCalledWith('pinCheck', expect.objectContaining({ pin: '1111', deviceId: 'device-123456' }));
        expect(onSelect).toHaveBeenCalledWith('Andrew Shih');
        expect(JSON.parse(localStorage.getItem('ddmau:pinPass')).ticket).toBe('T40');
    });
    it('wrong PIN: server tries-left message, not signed in', async () => {
        callable.mockResolvedValue({ data: { ok: false, reason: 'wrong_pin', triesLeft: 13 } });
        const onSelect = vi.fn();
        await show(B_LIST, onSelect);
        await typePin('9999');
        expect(onSelect).not.toHaveBeenCalled();
        // 2 misses so far → 3 more before the first (5-miss) lock
        expect(screen.getByText('Incorrect PIN. 3 tries before lockout.')).toBeTruthy();
    });
    it('server lockout shows the lock', async () => {
        callable.mockResolvedValue({ data: { ok: false, reason: 'locked', lockedMs: 30_000 } });
        await show(B_LIST, vi.fn());
        await typePin('9999');
        expect(Number(localStorage.getItem('ddmau:pinLockUntil'))).toBeGreaterThan(Date.now());
    });
    it('shared PIN: picker from the server, pick asks again with that person', async () => {
        callable.mockResolvedValueOnce({ data: { ok: false, reason: 'pick', choices: [{ staffId: 7, name: 'Emma' }, { staffId: 8, name: 'Eva' }] } })
            .mockResolvedValueOnce({ data: { ok: true, staffId: 8, name: 'Eva', ticket: 'T8' } });
        const onSelect = vi.fn();
        await show(B_LIST, onSelect);
        await typePin('2222');
        await act(async () => { fireEvent.click(screen.getByText('Eva')); });
        expect(callable).toHaveBeenLastCalledWith('pinCheck', expect.objectContaining({ pin: '2222', pickStaffId: 8 }));
        expect(onSelect).toHaveBeenCalledWith('Eva');
    });
    it('no connection, stage B: the on-phone check still works', async () => {
        callable.mockImplementation(offline);
        const onSelect = vi.fn();
        await show(B_LIST, onSelect);
        await typePin('1111');
        expect(onSelect).toHaveBeenCalledWith('Andrew Shih');
    });
    it('no connection, stage B, PIN not on the list: "No connection", no attempt counted', async () => {
        callable.mockImplementation(offline);
        const onSelect = vi.fn();
        await show(B_LIST, onSelect);
        await typePin('9999');
        expect(onSelect).not.toHaveBeenCalled();
        expect(screen.getByText('No connection. Check Wi-Fi and try again.')).toBeTruthy();
        expect(localStorage.getItem('ddmau:pinAttempts')).toBeNull();
    });
    it('stage C list with a stray PIN: offline correct PIN is never counted as wrong', async () => {
        callable.mockImplementation(offline);
        const onSelect = vi.fn();
        await show([{ id: 40, name: 'Andrew Shih', pin: '1111' }, { id: 7, name: 'Emma' }], onSelect);
        await typePin('2222'); // Emma's real PIN, only on the server
        expect(onSelect).not.toHaveBeenCalled();
        expect(screen.getByText('No connection. Check Wi-Fi and try again.')).toBeTruthy();
        expect(localStorage.getItem('ddmau:pinAttempts')).toBeNull();
    });
    it('no connection, stage C: says so, never signs in, no attempt burned', async () => {
        callable.mockImplementation(offline);
        const onSelect = vi.fn();
        await show(C_LIST, onSelect);
        await typePin('1111');
        expect(onSelect).not.toHaveBeenCalled();
        expect(screen.getByText('No connection. Check Wi-Fi and try again.')).toBeTruthy();
        expect(localStorage.getItem('ddmau:pinAttempts')).toBeNull();
    });
});
