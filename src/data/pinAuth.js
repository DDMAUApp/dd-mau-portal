// Server PIN checks (sign-in step 1, stage B — 2026-12-09).
//
// Every PIN check in the app goes through the server (functions/pinService.js)
// so PINs can later leave the public staff list (stage C). The server answers
// with who it is plus a signed 14-day "pass" kept on this device; Admin uses
// the pass to load PINs for owners, Onboarding to get an unused PIN.
//
// No connection: while the staff list still carries PINs (stage B) the old
// on-phone check is used as a fallback, so nobody is locked out by bad Wi-Fi.
// Once PINs are gone from the list (stage C) that fallback has nothing to
// compare against and the screen says "No connection" instead.
//
// Never log PIN values.
import { functions } from '../firebase';
import { httpsCallable } from 'firebase/functions';
import { getOrCreateDeviceId } from './deviceId';

const PASS_KEY = 'ddmau:pinPass';
const TIMEOUT_MS = 15_000;
// The SDK's timeout only covers the request itself — on web it first waits
// for a push token, which can stall. This hard cap means a check always
// settles (review 2026-12-09: a stalled check left "Checking…" forever).
const HARD_TIMEOUT_MS = 17_000;

export function callWithCap(name, data) {
    let timer;
    const cap = new Promise((_, reject) => {
        timer = setTimeout(() => { const e = new Error('timeout'); e.code = 'functions/deadline-exceeded'; reject(e); }, HARD_TIMEOUT_MS);
    });
    return Promise.race([httpsCallable(functions, name, { timeout: TIMEOUT_MS })(data), cap])
        .finally(() => clearTimeout(timer));
}

function ls() {
    try { return typeof localStorage !== 'undefined' ? localStorage : null; } catch { return null; }
}

export function normPin(p) { return String(p ?? '').trim(); }

// True while the public list still carries PINs (stage B). After stage C
// nothing on the phone can check a PIN.
export function rosterHasPins(list) {
    return Array.isArray(list) && list.some(s => /^\d{4}$/.test(normPin(s?.pin)));
}

// Local fallback — today's behavior. Only meaningful while rosterHasPins.
export function localMatches(list, pin) {
    const p = normPin(pin);
    if (!/^\d{4}$/.test(p) || !Array.isArray(list)) return [];
    return list.filter(s => s && normPin(s.pin) === p);
}

// ── pass ──────────────────────────────────────────────────────────────
export function savePass(staffId, ticket) {
    const store = ls();
    if (!store || !ticket) return;
    try { store.setItem(PASS_KEY, JSON.stringify({ staffId: Number(staffId), ticket, savedAt: Date.now() })); } catch { /* full */ }
}
export function getPass(staffId) {
    const store = ls();
    if (!store) return null;
    try {
        const p = JSON.parse(store.getItem(PASS_KEY) || 'null');
        if (!p || !p.ticket) return null;
        if (staffId == null || Number(p.staffId) !== Number(staffId)) return null;
        return p.ticket;
    } catch { return null; }
}
export function clearPass() {
    const store = ls();
    try { store?.removeItem(PASS_KEY); } catch { /* ignore */ }
}

// ── calls ─────────────────────────────────────────────────────────────
function isNetworkish(e) {
    const c = String(e?.code || '');
    return c === 'functions/unavailable' || c === 'functions/deadline-exceeded'
        || c === 'functions/internal' || c === 'functions/unknown' || c === 'functions/test-mode'
        || (typeof navigator !== 'undefined' && navigator.onLine === false);
}

// Ask the server. Resolves to the server's answer, or
//   { ok:false, reason:'offline' } when it couldn't be reached,
//   { ok:false, reason:'test_mode' } in test mode (callables are blocked).
// opts: { pickStaffId, expectStaffId, expectOwner }
// The pass is kept for sign-in and "is this MY PIN" checks only — an owner
// typing their PIN into someone else's session (expectOwner) must not
// replace that session's pass.
export async function serverPinCheck(pin, opts = {}) {
    const data = { pin: normPin(pin), deviceId: getOrCreateDeviceId() };
    if (opts.pickStaffId != null) data.pickStaffId = Number(opts.pickStaffId);
    if (opts.expectStaffId != null) data.expectStaffId = Number(opts.expectStaffId);
    if (opts.expectOwner) data.expectOwner = true;
    try {
        const r = await callWithCap('pinCheck', data);
        const res = r?.data || {};
        if (res.ok && res.ticket && !opts.expectOwner) savePass(res.staffId, res.ticket);
        return res;
    } catch (e) {
        if (String(e?.code) === 'functions/test-mode') return { ok: false, reason: 'test_mode' };
        if (isNetworkish(e)) return { ok: false, reason: 'offline' };
        console.warn('pinCheck failed:', e?.code || e?.message);
        return { ok: false, reason: 'offline' };
    }
}

// Owners: every PIN by staff id. Resolves { pins } | { needPin:true } |
// { error:'offline' | 'denied' }.
export async function fetchOwnerPins(myStaffId) {
    const ticket = getPass(myStaffId);
    if (!ticket) return { needPin: true };
    try {
        const r = await callWithCap('ownerStaffPins', { ticket });
        return { pins: r?.data?.pins || {} };
    } catch (e) {
        const c = String(e?.code || '');
        if (c === 'functions/unauthenticated') { clearPass(); return { needPin: true }; }
        if (c === 'functions/permission-denied') return { error: 'denied' };
        return { error: 'offline' };
    }
}

// Onboarding / Admin add: a PIN nobody holds (keeps `preferred` if free).
// Resolves { pin, changed } | { needPin:true } | { error }.
export async function serverPickFreePin(myStaffId, preferred) {
    const ticket = getPass(myStaffId);
    if (!ticket) return { needPin: true };
    try {
        const r = await callWithCap('pickFreePin', { ticket, preferred: preferred ?? null });
        return r?.data || { error: 'bad_reply' };
    } catch (e) {
        const c = String(e?.code || '');
        if (c === 'functions/unauthenticated') { clearPass(); return { needPin: true }; }
        if (c === 'functions/permission-denied') return { error: 'denied' };
        return { error: 'offline' };
    }
}

// Shared "is this PIN this person's?" check (Recipes re-PIN, Face ID,
// owner prompt). Returns 'ok' | 'wrong' | 'locked' | 'offline' | 'test_mode'.
// While the list still has PINs, an unreachable server falls back to it.
export async function verifyPin({ pin, staffId, owner = false, staffList }) {
    const res = await serverPinCheck(pin, owner ? { expectOwner: true } : { expectStaffId: staffId });
    if (res.ok) return 'ok';
    if (res.reason === 'wrong_pin' || res.reason === 'pick') return 'wrong';
    if (res.reason === 'locked') return 'locked';
    if (res.reason === 'offline' || res.reason === 'test_mode') {
        const who = (Array.isArray(staffList) ? staffList : []).filter(s => s && (owner ? [40, 41].includes(Number(s.id)) : Number(s.id) === Number(staffId)));
        const theirPins = who.map(s => normPin(s.pin)).filter(p => /^\d{4}$/.test(p));
        if (theirPins.length) return theirPins.includes(normPin(pin)) ? 'ok' : 'wrong';
        // Test mode can't reach the server and saves nothing — don't block it.
        if (res.reason === 'test_mode') return 'ok';
        return 'offline';
    }
    return 'wrong';
}
