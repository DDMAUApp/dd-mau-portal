// pinAuth — stage B server PIN checks (2026-12-09).
import { describe, it, expect, vi, beforeEach } from 'vitest';

const callable = vi.fn();
vi.mock('../firebase', () => ({ functions: {} }));
vi.mock('firebase/functions', () => ({ httpsCallable: (_f, name) => (data) => callable(name, data) }));
vi.mock('./deviceId', () => ({ getOrCreateDeviceId: () => 'device-123456' }));

const B_LIST = [{ id: 40, name: 'Andrew', pin: '1111' }, { id: 7, name: 'Emma', pin: '2222' }];
const C_LIST = [{ id: 40, name: 'Andrew' }, { id: 7, name: 'Emma' }];
const offline = () => { const e = new Error('x'); e.code = 'functions/unavailable'; throw e; };

let pa;
beforeEach(async () => {
    callable.mockReset();
    localStorage.clear();
    pa = await import('./pinAuth');
});

describe('serverPinCheck', () => {
    it('sends the pin + device id and saves the pass on success', async () => {
        callable.mockResolvedValue({ data: { ok: true, staffId: 7, name: 'Emma', ticket: 'T7' } });
        const r = await pa.serverPinCheck('2222', { pickStaffId: 7 });
        expect(r.ok).toBe(true);
        expect(callable).toHaveBeenCalledWith('pinCheck', { pin: '2222', deviceId: 'device-123456', pickStaffId: 7 });
        expect(pa.getPass(7)).toBe('T7');
        expect(pa.getPass(40)).toBeNull();
    });
    it('an owner check never replaces the signed-in person\'s pass', async () => {
        pa.savePass(40, 'T40');
        callable.mockResolvedValue({ data: { ok: true, staffId: 41, name: 'Julie', ticket: 'T41' } });
        expect((await pa.serverPinCheck('2222', { expectOwner: true })).ok).toBe(true);
        expect(pa.getPass(40)).toBe('T40');
        expect(pa.getPass(null)).toBeNull();
    });
    it('a stalled call settles as offline (hard cap)', async () => {
        vi.useFakeTimers();
        callable.mockImplementation(() => new Promise(() => {}));
        const p = pa.serverPinCheck('2222');
        await vi.advanceTimersByTimeAsync(17_001);
        expect(await p).toEqual({ ok: false, reason: 'offline' });
        vi.useRealTimers();
    });
    it('reports offline / test mode instead of throwing', async () => {
        callable.mockImplementation(offline);
        expect(await pa.serverPinCheck('2222')).toEqual({ ok: false, reason: 'offline' });
        callable.mockImplementation(() => { const e = new Error('t'); e.code = 'functions/test-mode'; throw e; });
        expect(await pa.serverPinCheck('2222')).toEqual({ ok: false, reason: 'test_mode' });
    });
});

describe('verifyPin', () => {
    it('trusts the server answer', async () => {
        callable.mockResolvedValue({ data: { ok: false, reason: 'wrong_pin', triesLeft: 3 } });
        expect(await pa.verifyPin({ pin: '2222', staffId: 7, staffList: B_LIST })).toBe('wrong');
        callable.mockResolvedValue({ data: { ok: false, reason: 'locked', lockedMs: 1 } });
        expect(await pa.verifyPin({ pin: '2222', staffId: 7, staffList: B_LIST })).toBe('locked');
        callable.mockResolvedValue({ data: { ok: true, staffId: 7, ticket: 'x' } });
        expect(await pa.verifyPin({ pin: '2222', staffId: 7, staffList: B_LIST })).toBe('ok');
        expect(callable).toHaveBeenLastCalledWith('pinCheck', expect.objectContaining({ expectStaffId: 7 }));
    });
    it('offline in stage B falls back to the list PIN of THAT person only', async () => {
        callable.mockImplementation(offline);
        expect(await pa.verifyPin({ pin: '2222', staffId: 7, staffList: B_LIST })).toBe('ok');
        expect(await pa.verifyPin({ pin: '1111', staffId: 7, staffList: B_LIST })).toBe('wrong');
        expect(await pa.verifyPin({ pin: '1111', owner: true, staffList: B_LIST })).toBe('ok');
        expect(await pa.verifyPin({ pin: '2222', owner: true, staffList: B_LIST })).toBe('wrong');
    });
    it('offline in stage C has nothing to compare → offline (never lets in)', async () => {
        callable.mockImplementation(offline);
        expect(await pa.verifyPin({ pin: '2222', staffId: 7, staffList: C_LIST })).toBe('offline');
        expect(await pa.verifyPin({ pin: '1111', owner: true, staffList: C_LIST })).toBe('offline');
    });
});

describe('owner pins / free pin', () => {
    it('needs a pass, and drops a pass the server rejects', async () => {
        expect(await pa.fetchOwnerPins(40)).toEqual({ needPin: true });
        pa.savePass(40, 'T40');
        callable.mockResolvedValue({ data: { pins: { 40: '1111' } } });
        expect(await pa.fetchOwnerPins(40)).toEqual({ pins: { 40: '1111' } });
        expect(callable).toHaveBeenLastCalledWith('ownerStaffPins', { ticket: 'T40' });
        callable.mockImplementation(() => { const e = new Error('u'); e.code = 'functions/unauthenticated'; throw e; });
        expect(await pa.fetchOwnerPins(40)).toEqual({ needPin: true });
        expect(pa.getPass(40)).toBeNull();
    });
    it('pickFreePin passes the preferred PIN through', async () => {
        pa.savePass(40, 'T40');
        callable.mockResolvedValue({ data: { pin: '4321', changed: false } });
        expect(await pa.serverPickFreePin(40, '4321')).toEqual({ pin: '4321', changed: false });
        expect(callable).toHaveBeenLastCalledWith('pickFreePin', { ticket: 'T40', preferred: '4321' });
    });
    it('rosterHasPins tells stage B from stage C', () => {
        expect(pa.rosterHasPins(B_LIST)).toBe(true);
        expect(pa.rosterHasPins(C_LIST)).toBe(false);
    });
});
