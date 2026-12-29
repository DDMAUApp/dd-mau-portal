// Payroll notes & reminders (2026-08-29, Andrew: "i want to remind myself
// that edith needs to be paid vacation pay … my name and time stamp … a done
// box to check or uncheck that puts a line through the reminder").
//
// Saved by the server (functions/payrollService.js) in payroll_notes, which
// stamps who and when.
//
// Doc shape: { text, byName, createdAt, done:boolean, doneBy, doneAt }
// Done is a TOGGLE (uncheck clears doneBy/doneAt) — the note itself is never
// altered, so the author + original timestamp always stand.

import { payrollCall, fromWire } from './payrollApi.js';

const MAX_TEXT = 2000;
const subs = new Set();
let last = null;       // newest list we have, shared by the tab and the popup
let turn = 0;          // only the newest reply may update the screen

function show(list) { last = list; subs.forEach((cb) => cb(list)); }
async function run(op, args) {
    const mine = ++turn;
    const r = await payrollCall(op, args);
    if (!Array.isArray(r.notes)) throw new Error('bad reply');
    if (mine === turn) show(fromWire(r.notes));
}

/** Newest first. cb(list) — or cb(null) when they couldn't be loaded, so the
 *  UI can show a retry. Refreshes on open and after every change. */
export function subscribePayrollNotes(cb) {
    subs.add(cb);
    if (last) cb(last);
    run('notes.list').catch(() => { if (subs.has(cb) && !last) cb(null); });
    return () => { subs.delete(cb); if (!subs.size) last = null; };
}

async function change(op, args) {
    try { await run(op, args); return { ok: true, id: args.id }; }
    catch (e) { return { ok: false, error: e?.message || 'failed' }; }
}

// A note keeps its id until it saves, so pressing Add again after a lost reply
// can't make a second copy.
let pendingAdd = null;
export async function addPayrollNote({ text }) {
    const body = String(text || '').trim().slice(0, MAX_TEXT);
    if (!body) return { ok: false, error: 'empty' };
    if (pendingAdd?.body !== body) {
        const b = crypto.getRandomValues(new Uint8Array(12));
        pendingAdd = { body, id: 'n' + Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('') };
    }
    const res = await change('notes.add', { id: pendingAdd.id, text: body });
    if (res.ok) pendingAdd = null;
    return res;
}
export const setPayrollNoteDone = (id, done) => change('notes.done', { id, done: !!done });
export const deletePayrollNote = (id) => change('notes.delete', { id });
