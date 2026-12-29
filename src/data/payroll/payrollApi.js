// The app's one door to payroll (2026-12-29): every payroll read and save goes
// through the server (functions/payrollService.js), which checks the owner's
// sign-in pass and the payroll password. Nothing here is kept on the device:
// the payroll pass lives in memory and is dropped when the panel closes.

import { callWithCap, getPass, clearPass } from '../pinAuth';

let _pass = null;
let _seq = 0;
const _tails = new Map();          // save slot → last save, so saves land in order
const _lockSubs = new Set();

/** Told when the server says the payroll pass is no longer good. */
export function onPayrollLocked(cb) { _lockSubs.add(cb); return () => _lockSubs.delete(cb); }
export function lockPayroll() { _pass = null; }
export function isPayrollOpen() { return !!_pass; }

const codeOf = (e) => String(e?.code || '').replace(/^functions\//, '');
function friendly(e) {
    const c = codeOf(e);
    if (c === 'unauthenticated') return new Error('Payroll locked. Type the payroll password again.');
    if (c === 'test-mode') return new Error('Payroll is off in test mode.');
    if (c === 'failed-precondition') return new Error('Stopped: that save would have removed most of the payroll list. Close and reopen payroll.');
    if (c === 'invalid-argument') return new Error('The server did not accept that. Close and reopen payroll.');
    return new Error('No connection to payroll. Check your internet and try again.');
}

// ── opening ───────────────────────────────────────────────────────────────
// → { ok:true } | { ok:false, reason, lockedMs? }
// reason: need_pin | need_password | not_set | wrong_password | locked |
//         denied | too_short | test_mode | offline
async function passCall(name, staffId, args) {
    const ticket = getPass(staffId);
    if (!ticket) return { ok: false, reason: 'need_pin' };
    try {
        const res = (await callWithCap(name, { ticket, ...args }))?.data || {};
        if (res.ok && res.pass) { _pass = res.pass; return { ok: true }; }
        return { ok: false, reason: res.reason || 'offline', lockedMs: res.lockedMs };
    } catch (e) {
        const c = codeOf(e);
        if (c === 'unauthenticated') { clearPass(); return { ok: false, reason: 'need_pin' }; }
        if (c === 'permission-denied') return { ok: false, reason: 'denied' };
        if (c === 'invalid-argument') return { ok: false, reason: 'too_short' };
        if (c === 'test-mode') return { ok: false, reason: 'test_mode' };
        return { ok: false, reason: 'offline' };
    }
}
/** Without a password: only asks whether one is needed or still has to be set. */
export const checkPayrollGate = (staffId) => passCall('payrollUnlock', staffId, {});
export const unlockPayroll = (staffId, password) => passCall('payrollUnlock', staffId, { password });
export const setPayrollPassword = (staffId, newPassword, currentPassword) =>
    passCall('payrollSetPassword', staffId, { newPassword, ...(currentPassword ? { currentPassword } : {}) });

// ── reads and saves ───────────────────────────────────────────────────────
async function send(pass, op, args) {
    if (!pass) throw friendly({ code: 'unauthenticated' });
    try {
        return (await callWithCap('payrollData', { pass, op, ...args }))?.data || {};
    } catch (e) {
        if (codeOf(e) === 'unauthenticated' && _pass === pass) {
            _pass = null;
            _lockSubs.forEach((cb) => cb());
        }
        console.warn('[payroll]', op, 'failed:', codeOf(e) || e?.message);
        throw friendly(e);
    }
}
export function payrollCall(op, args = {}) { return send(_pass, op, args); }

/**
 * Save a whole document. What to save and the pass are taken NOW, so later
 * edits (or closing the panel) can't change a save already on its way, and
 * saves to the same slot are sent one at a time in the order they were made.
 */
export function payrollSave(op, args) {
    const pass = _pass;
    const frozen = { ...JSON.parse(JSON.stringify(args)), seq: ++_seq };
    const run = () => send(pass, op, frozen);
    const next = (_tails.get(op) || Promise.resolve()).then(run, run);
    _tails.set(op, next.catch(() => {}));
    return next;
}

/** Server times arrive as { __ms }; give them back the bits the screens use. */
export function fromWire(v) {
    if (v === null || typeof v !== 'object') return v;
    if (typeof v.__ms === 'number') {
        const ms = v.__ms;
        return { seconds: Math.floor(ms / 1000), toMillis: () => ms, toDate: () => new Date(ms) };
    }
    if (Array.isArray(v)) return v.map(fromWire);
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fromWire(x)]));
}
