import { describe, it, expect, vi, beforeEach } from 'vitest';
const h = vi.hoisted(() => ({ call: null, cleared: 0 }));
vi.mock('../../pinAuth', () => ({ callWithCap: (n, d) => h.call(n, d), getPass: (id) => (id === 40 ? 'signin' : null), clearPass: () => { h.cleared += 1; } }));
import * as api from '../payrollApi';
import { loadPayroll, saveRoster } from '../payrollStore';
import { loadQueuedAdds } from '../queuedAdds';

const err = (code) => Object.assign(new Error(code), { code: `functions/${code}` });
const open = async () => { h.call = async () => ({ data: { ok: true, pass: 'P' } }); await api.unlockPayroll(40, 'pw'); };
beforeEach(() => { api.lockPayroll(); vi.spyOn(console, 'warn').mockImplementation(() => {}); });

describe('payroll door', () => {
    it('needs a sign-in pass, and maps refusals', async () => {
        expect(await api.unlockPayroll(41, 'pw')).toEqual({ ok: false, reason: 'need_pin' });
        for (const [code, reason] of [['unauthenticated', 'need_pin'], ['permission-denied', 'denied'], ['internal', 'offline'], ['test-mode', 'test_mode']]) {
            h.call = async () => { throw err(code); };
            expect((await api.unlockPayroll(40, 'pw')).reason).toBe(reason);
        }
        expect(api.isPayrollOpen()).toBe(false);
    });
    it('a failed read is an error, never an empty roster or list', async () => {
        await open(); h.call = async () => { throw err('unavailable'); };
        expect((await loadPayroll()).roster).toEqual({ __error: true });
        expect((await loadQueuedAdds()).__error).toBe(true);
        h.call = async () => ({ data: {} });
        expect((await loadPayroll()).roster).toEqual({ __error: true });
    });
    it('tells the panel when the server ends the pass', async () => {
        await open(); const cb = vi.fn(); const off = api.onPayrollLocked(cb);
        h.call = async () => { throw err('unauthenticated'); };
        await expect(api.payrollCall('roster.get')).rejects.toThrow(/password again/);
        expect(cb).toHaveBeenCalledTimes(1); expect(api.isPayrollOpen()).toBe(false); off();
    });
    it('saves go one at a time, in order, as they were when made, even after closing', async () => {
        await open();
        const sent = []; const gates = [];
        h.call = (n, d) => { sent.push(d); return new Promise((ok) => gates.push(() => ok({ data: { ok: true } }))); };
        const roster = { WG: { people: { a: { key: 'a', rate: 1 } } }, MH: { people: {} } };
        const one = saveRoster(roster); roster.WG.people.a.rate = 2; const two = saveRoster(roster); roster.WG.people.a.rate = 3;
        api.lockPayroll();
        await new Promise((r) => setTimeout(r, 0)); expect(sent).toHaveLength(1);
        gates[0](); await one; await new Promise((r) => setTimeout(r, 0)); gates[1](); await two;
        expect(sent.map((d) => d.roster.WG.people.a.rate)).toEqual([1, 2]);
        expect(sent.every((d) => d.pass === 'P' && !('key' in d.roster.WG.people.a))).toBe(true);
        expect(sent[1].seq).toBeGreaterThan(sent[0].seq);
    });
});
