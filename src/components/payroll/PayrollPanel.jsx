// In-app payroll — the password-gated 6-step wizard that runs the JS payroll
// engine entirely in the browser (no server). Faithful to the standalone app's
// flow (Import → People & DD → Pay adds → Tips → Review → Create docs), with the
// cloud upgrades: shared roster, auto run history + comparison, prefill from the
// portal staff list. The math engine (src/data/payroll/*) is proven byte-for-byte
// against the standalone Python engine (see __local__/parity.mjs).
//
// Lazy-loaded from AdminPanel only when the section is expanded, so the engine +
// (dynamically imported) exceljs never cost anything for admins who don't run
// payroll.

import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import ModalPortal from '../ModalPortal';
import { toast } from '../../toast';
import PayrollNotes from './PayrollNotes';
import PayrollSummary from './PayrollSummary';
import { subscribePayrollNotes, setPayrollNoteDone } from '../../data/payroll/payrollNotes.js';
import { downloadFile } from '../../capacitor-bridge';
import { lockPullToRefresh } from '../hooks/usePullToRefresh';
import { isAdmin } from '../../data/staff';

import { loadInputs, compute } from '../../data/payroll/compute.js';
import { fileToBytes, parseToastFiles } from '../../data/payroll/toastParse.js';
import {
    buildRosterView, syncWithToast, upsertPerson, staffDefaultsByKey,
    archivePerson, restorePerson, archivedList, claimNewDdMarks,
} from '../../data/payroll/roster.js';
import { keyFromMaster } from '../../data/payroll/names.js';
import { validate as validateExtra } from '../../data/payroll/extras.js';
import { buildPayrollWorkbook, buildComparisonWorkbook } from '../../data/payroll/excelOut.js';
import {
    nameAliasesFromMeta, loadPayroll, saveRoster, saveRun, loadLatestRunSummary, loadRunHistory,
} from '../../data/payroll/payrollStore.js';
import {
    checkPayrollGate, unlockPayroll, setPayrollPassword, lockPayroll, onPayrollLocked,
} from '../../data/payroll/payrollApi.js';
import { serverPinCheck } from '../../data/pinAuth';
import {
    loadQueuedAdds, saveQueuedAdds, activeQueueItems, consumedQueueItems,
    seedAdjustmentsFromQueue, requeueItem, validateQueueItem,
} from '../../data/payroll/queuedAdds.js';
import { logError } from '../../data/logger.js';
import { db } from '../../firebase';
import { collection, query, where, getDocs, orderBy } from 'firebase/firestore';
import { cardHours } from '../../data/timecards';
import { computeCrossLocOt, applyCrossOt, normCardKey, parsePeriodRange, clockFetchRange } from '../../data/payroll/crossLocOt.js';
import { otMathText, otTotals } from '../../data/payroll/otMath.js';

const LOCS = ['WG', 'MH'];
const LOC_NAMES = { WG: 'Webster Groves', MH: 'Maryland Heights' };
const STEPS = ['Import', 'People & Direct Deposit', 'Pay adds', 'Tips', 'Review', 'Create docs', '✉️ Summary', '📝 Notes'];
// Notes tab (2026-08-29): reachable any day, no Toast import needed —
// reminders like "Edith needs vacation pay" live there with author + stamp.
const NOTES_STEP = STEPS.length - 1;
const SUMMARY_STEP = NOTES_STEP - 1;
const UNLOCK_KEY = 'ddmau:payrollUnlocked';

const money = (cents) => (cents < 0 ? '-' : '') + '$' + (Math.abs(cents) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const h2 = (x) => (x == null ? '' : Number(x).toFixed(2));

// Pay-add line-item types, in the order shown in the picker. `field` drives which
// input(s) the row renders. Labels are plain-English for non-accountants.
const ADJ_TYPES = [
    { type: 'bonus', label: 'Bonus', field: 'amount', help: 'Flat $ added' },
    { type: 'advance', label: 'Advance (deduct)', field: 'amount', help: 'Money already paid — DEDUCTED. Note required (check #).' },
    { type: 'vacation', label: 'Vacation hours', field: 'hours', help: 'Hours paid at their base rate' },
    { type: 'holiday', label: 'Holiday hours', field: 'hours+rate', help: 'Hours at base rate (or set a holiday rate)' },
    { type: 'backpay', label: 'Back pay', field: 'hours+perhour', help: 'Hours × $/hour' },
    { type: 'reg_hours', label: 'Add regular hours', field: 'hours', help: 'Missed regular hours @ base rate' },
    { type: 'ot_hours', label: 'Add OT hours', field: 'hours', help: 'Missed OT hours @ base rate ×1.5' },
    { type: 'other', label: 'Other $', field: 'amount', help: 'Any other flat add (note recommended)' },
];
const ADJ_BY_TYPE = Object.fromEntries(ADJ_TYPES.map((t) => [t.type, t]));

function guessPeriod(names) {
    for (const n of names) {
        const m = n.match(/(\d{4})_(\d{2})_(\d{2})-(\d{4})_(\d{2})_(\d{2})/);
        if (m) return `${+m[2]}.${+m[3]}.${m[1].slice(2)}-${+m[5]}.${+m[6]}.${m[4].slice(2)}`;
    }
    return '';
}

// Small slanted red "New" beside someone on payroll for the first time
// (2026-12-29, Andrew). Goes away by itself at the next payroll.
function NewTag() {
    return <span title="First time on payroll" className="inline-block ml-1 -rotate-12 align-super text-[9px] leading-none font-bold text-red-600">New</span>;
}

// ───────────────────── queued pay adds (standing list) ───────────────────
// (2026-08-10, Andrew: "update as we need before we run payroll so we dont
// forget".) Editable any time the panel is unlocked; every edit persists
// immediately. A NEW period import pulls these into the run's Pay Adds
// step and marks them used — used items keep a Requeue button in case a
// run gets scrapped. Row layout intentionally mirrors the run's Pay Adds
// editor so the two feel like the same thing.
function QueuedPayAdds({ queue, peopleByLoc, staffName, mintId, onChange, saveState = 'idle', onRetry, onReload }) {
    const [showUsed, setShowUsed] = useState(false);
    if (queue === null) return <div className="mt-3 text-[11px] text-dd-text-2">Loading queued pay adds…</div>;
    if (queue.__error) return <div className="mt-3 text-[11px] text-red-700">Couldn't load the queued pay adds. <button type="button" onClick={onReload} className="font-bold underline">Try again</button></div>;
    const items = queue.items || [];
    const active = activeQueueItems(items);
    const used = consumedQueueItems(items);
    const edit = (id, patch) => onChange(items.map((x) => (x.id === id ? { ...x, ...patch } : x)));
    const remove = (id) => onChange(items.filter((x) => x.id !== id));
    const add = (loc) => onChange([...items, {
        id: mintId(), loc, key: '', name: '', type: 'bonus',
        amount: '', hours: '', perHour: '', rate: '', note: '',
        addedBy: staffName || 'owner', addedAt: new Date().toISOString(), consumedIn: null,
    }]);
    return (
        <div className="mt-3 rounded-lg border border-dd-green/40 bg-dd-green/5 p-2">
            <div className="flex items-center justify-between gap-2 mb-1">
                <div className="text-[12px] font-bold text-dd-text">📌 Queued pay adds — loaded into the next payroll automatically</div>
                {/* Autosave status — the "save button" that needs no pressing. */}
                {saveState === 'saving' && <span className="text-[11px] text-dd-text-2 whitespace-nowrap">Saving…</span>}
                {saveState === 'saved' && <span className="text-[11px] text-dd-green font-bold whitespace-nowrap">✓ Saved</span>}
                {saveState === 'error' && (
                    <button onClick={onRetry} className="text-[11px] text-red-700 font-bold border border-red-300 bg-red-50 rounded px-2 py-0.5 whitespace-nowrap">
                        ⚠ Not saved — Retry
                    </button>
                )}
            </div>
            <p className="text-[11px] text-dd-text-2 mb-2">
                Write down advances, bonuses, back pay, etc. <b>the moment they happen</b> — they save instantly and
                pre-fill the Pay adds step when you import the next period, so nothing gets forgotten on payroll day.
            </p>
            {LOCS.map((loc) => {
                const locItems = active.filter((x) => x.loc === loc);
                const people = peopleByLoc[loc] || [];
                return (
                    <div key={loc} className="mb-2">
                        <div className="flex items-center justify-between mb-1">
                            <div className="font-bold text-dd-green text-[12px]">{LOC_NAMES[loc]}</div>
                            <button onClick={() => add(loc)} className="text-dd-green text-[12px] font-bold border border-dd-green/40 rounded px-2 py-0.5">+ Queue pay add</button>
                        </div>
                        {!locItems.length && <div className="text-[11px] text-dd-text-2">Nothing queued.</div>}
                        <div className="space-y-1.5">
                            {locItems.map((it) => {
                                const meta = ADJ_BY_TYPE[it.type] || ADJ_BY_TYPE.bonus;
                                const problem = validateQueueItem(it);
                                const numInput = (field, ph, w = 'w-20') => (
                                    <input type="number" step="0.01" min="0" value={it[field]} onChange={(e) => edit(it.id, { [field]: e.target.value })} placeholder={ph} className={`border border-dd-line rounded px-1 py-1 ${w} text-right text-[12px]`} />
                                );
                                return (
                                    <div key={it.id} className="rounded-lg border border-dd-line bg-white p-2 space-y-1">
                                        <div className="flex flex-wrap items-center gap-2">
                                            <select value={it.key} onChange={(e) => { const k = e.target.value; const p = people.find((x) => x.key === k); edit(it.id, { key: k, name: p ? `${p.first} ${p.last}` : '' }); }}
                                                className="border border-dd-line rounded px-1 py-1 text-[12px] min-w-[10rem]">
                                                <option value="">— pick person —</option>
                                                {people.map((p) => <option key={p.key} value={p.key}>{p.first} {p.last}</option>)}
                                            </select>
                                            <select value={it.type} onChange={(e) => edit(it.id, { type: e.target.value })}
                                                className="border border-dd-line rounded px-1 py-1 text-[12px]">
                                                {ADJ_TYPES.map((t) => <option key={t.type} value={t.type}>{t.label}</option>)}
                                            </select>
                                            {meta.field === 'amount' && (
                                                <span className="inline-flex items-center gap-0.5"><span className="text-dd-text-2">$</span>{numInput('amount', '0.00', 'w-24')}</span>
                                            )}
                                            {meta.field === 'hours' && (
                                                <span className="inline-flex items-center gap-1">{numInput('hours', 'hrs')}<span className="text-dd-text-2 text-[11px]">hrs</span></span>
                                            )}
                                            {meta.field === 'hours+rate' && (<>
                                                <span className="inline-flex items-center gap-1">{numInput('hours', 'hrs')}<span className="text-dd-text-2 text-[11px]">hrs</span></span>
                                                <span className="inline-flex items-center gap-0.5"><span className="text-dd-text-2 text-[11px]">@ $</span>{numInput('rate', 'base')}<span className="text-dd-text-2 text-[11px]">/hr</span></span>
                                            </>)}
                                            {meta.field === 'hours+perhour' && (<>
                                                <span className="inline-flex items-center gap-1">{numInput('hours', 'hrs')}<span className="text-dd-text-2 text-[11px]">hrs</span></span>
                                                <span className="inline-flex items-center gap-0.5"><span className="text-dd-text-2 text-[11px]">@ $</span>{numInput('perHour', '0.00')}<span className="text-dd-text-2 text-[11px]">/hr</span></span>
                                            </>)}
                                            <input value={it.note} onChange={(e) => edit(it.id, { note: e.target.value })}
                                                placeholder={it.type === 'advance' ? 'note — check # (required)' : 'note'}
                                                className={`border rounded px-1 py-1 text-[12px] flex-1 min-w-[8rem] ${it.type === 'advance' && !String(it.note).trim() ? 'border-red-400 bg-red-50' : 'border-dd-line'}`} />
                                            <button onClick={() => remove(it.id)} className="text-red-600 text-[13px] px-1" title="Remove">✕</button>
                                        </div>
                                        <div className="text-[11px] pl-1">
                                            {problem
                                                ? <span className="text-amber-700">⚠ {problem} — it will still queue, fix before payroll.</span>
                                                : <span className="text-dd-text-2">{meta.help}{it.addedAt ? ` · queued ${new Date(it.addedAt).toLocaleDateString()}` : ''}</span>}
                                        </div>
                                    </div>
                                );
                            })}
                        </div>
                    </div>
                );
            })}
            {!!used.length && (
                <div className="mt-1">
                    <button onClick={() => setShowUsed((v) => !v)} className="text-[11px] text-dd-text-2 underline">
                        {showUsed ? 'Hide' : 'Show'} used ({used.length})
                    </button>
                    {showUsed && (
                        <div className="mt-1 space-y-1">
                            {used.map((it) => (
                                <div key={it.id} className="flex items-center gap-2 text-[11px] text-dd-text-2 flex-wrap">
                                    <span>{it.name || '?'} · {(ADJ_BY_TYPE[it.type] || {}).label || it.type}{it.amount ? ` · $${it.amount}` : ''}{it.hours ? ` · ${it.hours}h` : ''} → used in <b>{it.consumedIn}</b></span>
                                    <button onClick={() => onChange(requeueItem(items, it.id))}
                                        className="text-dd-green font-bold border border-dd-green/40 rounded px-1.5 py-0">Requeue</button>
                                </div>
                            ))}
                        </div>
                    )}
                </div>
            )}
        </div>
    );
}

// ───────────────────────────── password gate ─────────────────────────────
// The server decides (functions/payrollService.js): an owner's sign-in pass plus
// the payroll password. Someone whose pass ran out types their PIN first.
const waitText = (ms) => (ms > 90_000 ? `${Math.ceil(ms / 60_000)} minutes` : `${Math.max(1, Math.ceil(ms / 1000))} seconds`);
const GATE_ERRORS = {
    offline: "Couldn't reach payroll. Check your connection and try again.",
    denied: 'Payroll is owner-only.',
    test_mode: 'Payroll is off in test mode.',
};
const MIN_PASSWORD = 8;            // same as the server
const inputCls = 'w-full mb-3 px-3 py-2 text-base border border-dd-line rounded-lg';

function PayrollGate({ onUnlock, onClose, staffId }) {
    // checking | need_pin | need_password | not_set | offline | denied | test_mode
    const [mode, setMode] = useState('checking');
    const [pin, setPin] = useState('');
    const [pw, setPw] = useState('');
    const [pw2, setPw2] = useState('');
    const [msg, setMsg] = useState('');
    const [busy, setBusy] = useState(false);
    const aliveRef = useRef(true);

    const check = async () => {
        setMode('checking'); setMsg('');
        const r = await checkPayrollGate(staffId);
        if (!aliveRef.current) return;
        // A lockout still shows the password box; the next try says how long.
        setMode(GATE_ERRORS[r.reason] || r.reason === 'need_pin' || r.reason === 'not_set' ? r.reason : 'need_password');
    };
    useEffect(() => {
        aliveRef.current = true;
        check();
        return () => { aliveRef.current = false; };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [staffId]);

    const submit = async () => {
        if (busy) return;
        setMsg('');
        if (mode === 'need_pin' && !/^\d{4}$/.test(pin)) { setMsg('Your PIN is 4 numbers.'); return; }
        if (mode === 'need_password' && !pw) { setMsg('Type the payroll password.'); return; }
        if (mode === 'not_set') {
            if (pw.length < MIN_PASSWORD) { setMsg(`Use at least ${MIN_PASSWORD} characters.`); return; }
            if (pw !== pw2) { setMsg("The passwords don't match."); return; }
        }
        setBusy(true);
        try {
            if (mode === 'need_pin') {
                const r = await serverPinCheck(pin, { expectStaffId: staffId });
                if (!aliveRef.current) return;
                setPin('');
                if (r.ok) { await check(); return; }
                setMsg(r.reason === 'locked' ? `Too many wrong tries. Wait ${waitText(r.lockedMs || 0)}.`
                    : r.reason === 'offline' ? GATE_ERRORS.offline
                        : r.reason === 'test_mode' ? GATE_ERRORS.test_mode : 'Wrong PIN.');
                return;
            }
            const r = mode === 'not_set' ? await setPayrollPassword(staffId, pw) : await unlockPayroll(staffId, pw);
            if (!aliveRef.current) { if (r.ok) lockPayroll(); return; }
            if (r.ok) { onUnlock(); return; }
            if (r.reason === 'wrong_password') { setPw(''); setMsg('Wrong payroll password.'); }
            else if (r.reason === 'locked') { setPw(''); setMsg(`Too many wrong tries. Wait ${waitText(r.lockedMs || 0)}.`); }
            else if (r.reason === 'need_pin' || r.reason === 'not_set') setMode(r.reason);
            else setMsg(GATE_ERRORS[r.reason] || GATE_ERRORS.offline);
        } finally { if (aliveRef.current) setBusy(false); }
    };
    const onEnter = (e) => { if (e.key === 'Enter') submit(); };
    const failed = !!GATE_ERRORS[mode];

    return (
        <ModalPortal onBackPress={() => {}}>
            <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4">
                <div className="w-full max-w-sm rounded-2xl bg-white shadow-xl border border-dd-line p-5">
                    <div className="flex items-center gap-2 mb-1">
                        <span className="text-2xl">🔒</span>
                        <h3 className="text-base font-bold text-dd-text flex-1">Payroll</h3>
                        {/* 2026-07-12 Andrew: "that window needs a close button" —
                            without it the gate trapped you until a correct password. */}
                        <button onClick={onClose} aria-label="Close"
                            className="w-8 h-8 rounded-lg bg-dd-bg text-dd-text-2 hover:bg-dd-sage-50 text-lg flex-shrink-0">×</button>
                    </div>
                    {mode === 'checking' && <p className="text-sm text-dd-text-2 py-4">Checking…</p>}
                    {failed && (
                        <>
                            <p className="text-sm text-red-700 mb-3">{GATE_ERRORS[mode]}</p>
                            {mode === 'offline' && <button onClick={check} className="w-full py-2.5 rounded-lg bg-dd-green text-white font-bold">Try again</button>}
                        </>
                    )}
                    {mode === 'need_pin' && (
                        <>
                            <p className="text-sm text-dd-text-2 mb-3">First type your own PIN, the one you sign in with.</p>
                            <input type="password" inputMode="numeric" autoComplete="off" autoFocus maxLength={4} value={pin} placeholder="Your PIN"
                                onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))} onKeyDown={onEnter} className={inputCls} />
                        </>
                    )}
                    {mode === 'not_set' && (
                        <>
                            <p className="text-sm text-dd-text-2 mb-3">
                                Set a payroll password. You and Julie will enter it every time you open payroll.
                            </p>
                            <input type="password" autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)}
                                placeholder="New payroll password" className={inputCls} />
                            <input type="password" autoComplete="new-password" value={pw2} onChange={(e) => setPw2(e.target.value)}
                                placeholder="Confirm password" onKeyDown={onEnter} className={inputCls} />
                        </>
                    )}
                    {mode === 'need_password' && (
                        <>
                            <p className="text-sm text-dd-text-2 mb-3">Enter the payroll password to continue.</p>
                            <input type="password" autoFocus value={pw} onChange={(e) => setPw(e.target.value)}
                                placeholder="Payroll password" onKeyDown={onEnter} className={inputCls} />
                        </>
                    )}
                    {msg && <p role="alert" className="text-sm text-red-700 mb-3">{msg}</p>}
                    {mode !== 'checking' && !failed && (
                        <button onClick={submit} disabled={busy}
                            className="w-full py-2.5 rounded-lg bg-dd-green text-white font-bold disabled:opacity-50">
                            {busy ? 'Checking…' : (mode === 'not_set' ? 'Set password & open' : mode === 'need_pin' ? 'Next' : 'Unlock')}
                        </button>
                    )}
                </div>
            </div>
        </ModalPortal>
    );
}

function ChangePassword({ staffId, onClose }) {
    const [cur, setCur] = useState('');
    const [pw, setPw] = useState('');
    const [pw2, setPw2] = useState('');
    const [msg, setMsg] = useState('');
    const [busy, setBusy] = useState(false);
    const save = async () => {
        if (busy) return;
        if (!cur) { setMsg('Type the current password.'); return; }
        if (pw.length < MIN_PASSWORD) { setMsg(`Use at least ${MIN_PASSWORD} characters.`); return; }
        if (pw !== pw2) { setMsg("The new passwords don't match."); return; }
        if (pw === cur) { setMsg('Pick a password that is different from the current one.'); return; }
        setBusy(true); setMsg('');
        const r = await setPayrollPassword(staffId, pw, cur);
        setBusy(false);
        if (r.ok) { toast('Payroll password changed. Tell the other owner.'); onClose(); return; }
        setMsg(r.reason === 'wrong_password' ? 'The current password is wrong.'
            : r.reason === 'locked' ? `Too many wrong tries. Wait ${waitText(r.lockedMs || 0)}.`
                : r.reason === 'need_pin' ? 'Close payroll, open it again, then change the password.'
                    : (GATE_ERRORS[r.reason] || GATE_ERRORS.offline));
    };
    return (
        <ModalPortal onBackPress={() => { if (!busy) onClose(); }}>
            <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4">
                <div role="dialog" aria-modal="true" className="w-full max-w-sm rounded-2xl bg-white shadow-xl border border-dd-line p-5">
                    <h3 className="text-base font-bold text-dd-text mb-3">Change payroll password</h3>
                    <input type="password" autoComplete="off" value={cur} onChange={(e) => setCur(e.target.value)} placeholder="Current password" className={inputCls} />
                    <input type="password" autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)} placeholder="New password" className={inputCls} />
                    <input type="password" autoComplete="new-password" value={pw2} onChange={(e) => setPw2(e.target.value)} placeholder="New password again"
                        onKeyDown={(e) => { if (e.key === 'Enter') save(); }} className={inputCls} />
                    {msg && <p role="alert" className="text-sm text-red-700 mb-3">{msg}</p>}
                    <div className="flex justify-end gap-2">
                        <button type="button" disabled={busy} onClick={onClose} className="px-4 py-2 rounded-lg border border-dd-line text-sm font-bold text-dd-text disabled:opacity-40">Cancel</button>
                        <button type="button" disabled={busy} onClick={save} className="px-4 py-2 rounded-lg bg-dd-green text-white text-sm font-bold disabled:opacity-50">{busy ? 'Saving…' : 'Change password'}</button>
                    </div>
                </div>
            </div>
        </ModalPortal>
    );
}

// Inline "add an hourly person" mini-form for the People step. Keyed the same
// way Toast rows are (keyFromMaster on first+last), so a person added here a
// week early merges with their Toast row on the next import instead of duping.
function AddPersonRow({ onAdd }) {
    const [first, setFirst] = useState('');
    const [last, setLast] = useState('');
    const add = () => {
        if (!first.trim() || !last.trim()) { toast('Enter first and last name.'); return; }
        onAdd(first.trim(), last.trim());
        setFirst(''); setLast('');
    };
    return (
        <div className="mt-1.5 flex items-center gap-1.5 text-[11px]">
            <input value={first} onChange={(e) => setFirst(e.target.value)} placeholder="First"
                className="border border-dd-line rounded px-1 py-0.5 w-24" />
            <input value={last} onChange={(e) => setLast(e.target.value)} placeholder="Last"
                onKeyDown={(e) => e.key === 'Enter' && add()}
                className="border border-dd-line rounded px-1 py-0.5 w-24" />
            <button onClick={add} className="text-dd-green font-bold">+ add hourly person</button>
        </div>
    );
}

// Bulk holiday pay (Andrew 2026-07-28: "if i have a holiday pay i want to
// pay staff … is there a bulk extra pay add?") — one tap seeds a 'holiday'
// Pay Add line for every hourly person at the location who doesn't already
// have one. The lines are ORDINARY adjustments after that: individually
// editable/deletable, validated by the same validateExtra path, and PH1's
// re-import keeps them. Blank rate = each person's own base rate.
function BulkHolidayAdd({ people, existingHolidayKeys, workedHours, onAdd }) {
    const [hours, setHours] = useState('8');
    const [rate, setRate] = useState('');
    // Eligibility rules (Andrew 2026-07-28: "lets give it rules we can
    // click, like how many hours they work. only to people on the current
    // payroll with hours worked") — the base rule is ALWAYS "worked this
    // period" (hours > 0 in the imported Toast files); the chips add a
    // minimum-hours threshold on top.
    const [minWorked, setMinWorked] = useState(0);
    const imported = workedHours.size > 0;
    const eligible = people.filter((p) => {
        const h = workedHours.get(p.key) || 0;
        return h > 0 && h >= minWorked;
    });
    const missing = eligible.filter((p) => !existingHolidayKeys.has(p.key));
    if (!people.length) return null;
    if (!imported) {
        return (
            <div className="rounded-lg border border-dashed border-dd-line bg-dd-bg/40 px-2 py-1.5 mb-2 text-[11px] text-dd-text-2">
                🎉 Bulk holiday unlocks after the Toast import — it only pays people with hours this period.
            </div>
        );
    }
    return (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-dashed border-dd-green/40 bg-dd-sage-50/40 px-2 py-1.5 mb-2 text-[12px]">
            <span className="font-bold text-dd-green">🎉 Bulk holiday:</span>
            <span className="inline-flex items-center gap-1">
                {[[0, 'Worked any'], [10, '10+ hrs'], [20, '20+ hrs'], [30, '30+ hrs']].map(([min, label]) => (
                    <button key={min} onClick={() => setMinWorked(min)}
                        className={`rounded-full px-2 py-0.5 text-[11px] font-bold border ${minWorked === min
                            ? 'bg-dd-green text-white border-dd-green'
                            : 'bg-white text-dd-text-2 border-dd-line'}`}>
                        {label}
                    </button>
                ))}
            </span>
            <span className="inline-flex items-center gap-1">
                <input type="number" step="0.25" min="0" value={hours} onChange={(e) => setHours(e.target.value)}
                    className="border border-dd-line rounded px-1 py-1 w-16 text-right" />
                <span className="text-dd-text-2 text-[11px]">hrs</span>
            </span>
            <span className="inline-flex items-center gap-0.5">
                <span className="text-dd-text-2 text-[11px]">@ $</span>
                <input type="number" step="0.01" min="0" value={rate} onChange={(e) => setRate(e.target.value)} placeholder="base"
                    className="border border-dd-line rounded px-1 py-1 w-20 text-right" />
                <span className="text-dd-text-2 text-[11px]">/hr</span>
            </span>
            <button onClick={() => onAdd(missing, hours, rate)} disabled={!missing.length || !(Number(hours) > 0)}
                className="text-dd-green font-bold border border-dd-green/40 rounded px-2 py-0.5 disabled:opacity-40">
                {missing.length ? `+ Add for all ${missing.length}` : '✓ Everyone added'}
            </button>
            <span className="text-[10px] text-dd-text-2 basis-full">
                {eligible.length} of {people.length} on the roster worked this period{minWorked > 0 ? ` and hit ${minWorked}+ hrs` : ''}.
                One editable holiday line each — delete anyone who doesn't qualify. Blank rate = their base rate.
            </span>
        </div>
    );
}

// ───────────────────────────── main wizard ─────────────────────────────
export default function PayrollPanel({ language, staffName, staffList, onClose }) {
    const owner = isAdmin(staffName, staffList);
    const myId = (Array.isArray(staffList) ? staffList : []).find((x) => x && x.name === staffName)?.id ?? null;
    // In memory ONLY (2026-12-29, Andrew: "payroll just opened up without a
    // password"). This used to be remembered in sessionStorage, so one unlock
    // survived Close, sign-out and even a different person signing in, until
    // the tab/app was killed. Now every open of the panel asks again.
    const [unlocked, setUnlocked] = useState(false);
    useEffect(() => {
        // Clear the flag older versions left behind.
        try { sessionStorage.removeItem(UNLOCK_KEY); } catch { /* ignore */ }
        // The server ended this pass (password changed, or 12 hours passed):
        // ask again. The wizard's own work stays put underneath.
        return onPayrollLocked(() => setUnlocked(false));
    }, []);
    const [changePw, setChangePw] = useState(false);

    const [meta, setMeta] = useState(null);
    const [step, setStep] = useState(0);
    const [period, setPeriod] = useState('');
    const [pending, setPending] = useState([]);       // picked File objects (not yet imported)
    const [parsed, setParsed] = useState(null);        // parseToastFiles result
    const [cash, setCash] = useState({ WG: '', MH: '' });
    const [foh, setFoh] = useState({ WG: 50, MH: 50 });
    const [ack, setAck] = useState(false);
    const [busy, setBusy] = useState(false);
    const [generated, setGenerated] = useState(null);
    const [rev, setRev] = useState(0);                 // bump to re-render on ref mutation
    const [adjustments, setAdjustments] = useState([]); // pay-adds as discrete line items
    const bump = () => setRev((r) => r + 1);
    // People & DD "Edit list" (2026-12-19): tick people → Remove → are-you-sure.
    const [editList, setEditList] = useState(false);
    const [picked, setPicked] = useState(() => new Set());   // `${loc}|${key}`
    const [confirmRemove, setConfirmRemove] = useState(null); // {people:[…]} | {salary:{loc,i,name}}

    // ── Work-loss protection (2026-07-28, Andrew: "if i moved the page
    // down too much it reloaded the page and i lose all my work") ──────
    // The whole wizard lives in React state — any reload wipes it. Three
    // layers while the panel is mounted:
    //   1. lockPullToRefresh() — the app's own pull gesture is inert.
    //   2. body overscroll-behavior contain — Chrome/Android's built-in
    //      pull-to-refresh can't fire either.
    //   3. beforeunload guard — anything else that would navigate/reload
    //      (deploy auto-refresh broadcast, ⌘R, closing the tab) pops the
    //      browser's "Leave site?" confirm while real work is in flight.
    // Declared ABOVE its first read below (house TDZ rule — see the
    // Operations 2026-07-01 mount crash). Holds the latest unsaved queue
    // items; null = clean. The queue autosave block further down owns it.
    const queueDirtyRef = useRef(null);
    const queueSendingRef = useRef(0);      // queue saves on their way to the server
    const hasWorkRef = useRef(false);
    hasWorkRef.current = !!(parsed || pending.length || adjustments.length || generated
        // A queue save still debouncing counts as work — the pagehide flush
        // usually lands it, but the beforeunload confirm buys it time.
        || queueDirtyRef.current != null || queueSendingRef.current > 0);

    // ── Run history + resume (Andrew 2026-07-28: "once i create a payroll
    // doc can the payroll automatically save in a history tab … so i can
    // exit out and comeback and make changes and recreate docs") ────────
    // Every Generate already saves the run summary; it now also carries a
    // `draft` (cash, FOH split, every pay-add line). Resume restores that
    // draft; the owner re-imports the same Toast files and regenerates —
    // PH1's same-period import keeps the restored pay adds intact.
    const [runHistory, setRunHistory] = useState(null); // null = loading
    useEffect(() => {
        if (!unlocked) return;
        let alive = true;
        loadRunHistory().then((h) => { if (alive) setRunHistory(h); });
        return () => { alive = false; };
    }, [unlocked]);

    // ── Queued pay adds (2026-08-10, Andrew: "update as we need before we
    // run payroll so we dont forget") — a standing list, editable any time
    // the panel is unlocked, persisted immediately to Firestore. A NEW
    // period import pulls every queued item into that run's Pay Adds step.
    const [queue, setQueue] = useState(null);          // null = loading
    const queueIdRef = useRef(0);
    const applyQueueLoad = (q) => {
        // Keep the local id counter ahead of stored ids.
        for (const it of q.items) {
            const m = /^q_(\d+)$/.exec(it.id || '');
            if (m) queueIdRef.current = Math.max(queueIdRef.current, Number(m[1]) + 1);
        }
        // Keep a list we already have (2026-08-11 audit): doImport can fetch the
        // queue itself and persistQueue() the consumed markers BEFORE this load
        // resolves — letting the stale load land would clobber those markers and
        // re-offer items already in the run (double-add on tap). A FAILED load
        // shows Try again, never an empty list: adding to an empty list would
        // save over the real one.
        setQueue((prev) => (prev && !prev.__error ? prev : q));
    };
    useEffect(() => {
        if (!unlocked) return;
        let alive = true;
        loadQueuedAdds().then((q) => { if (alive) applyQueueLoad(q); });
        return () => { alive = false; };
    }, [unlocked]);
    // Autosave, no save button (2026-08-10, Andrew: "do we need a save
    // button?" — no: a button is one more thing to forget). Every change
    // shows "Saving…" immediately, writes are DEBOUNCED 600ms so typing a
    // note is one write instead of one per keystroke, and the pending
    // write is flushed on tab-hide/close/unmount so nothing typed can be
    // lost. Failures keep the dirty items and surface a retry chip.
    const [queueSaveState, setQueueSaveState] = useState('idle'); // idle|saving|saved|error
    const queueSaveTimer = useRef(null);
    // (queueDirtyRef is declared above hasWorkRef — TDZ rule.)
    const flushQueueSaveRef = useRef(() => {});
    flushQueueSaveRef.current = () => {
        clearTimeout(queueSaveTimer.current);
        if (queueDirtyRef.current == null) return;
        const items = queueDirtyRef.current;
        queueDirtyRef.current = null;
        setQueueSaveState('saving');
        queueSendingRef.current += 1;
        saveQueuedAdds(items)
            .finally(() => { queueSendingRef.current -= 1; })
            .then(() => { if (queueDirtyRef.current == null) setQueueSaveState('saved'); })
            .catch((e) => {
                // Keep the failed items dirty unless a newer edit superseded them.
                if (queueDirtyRef.current == null) queueDirtyRef.current = items;
                setQueueSaveState('error');
                toast('Queued pay adds did NOT save — tap Retry. ' + (e?.message || ''), { kind: 'error' });
            });
    };
    const persistQueue = (items) => {
        setQueue({ items });
        queueDirtyRef.current = items;
        setQueueSaveState('saving');
        clearTimeout(queueSaveTimer.current);
        queueSaveTimer.current = setTimeout(() => flushQueueSaveRef.current(), 600);
    };
    useEffect(() => {
        const onHide = () => { if (document.visibilityState === 'hidden') flushQueueSaveRef.current(); };
        document.addEventListener('visibilitychange', onHide);
        window.addEventListener('pagehide', onHide);
        return () => {
            document.removeEventListener('visibilitychange', onHide);
            window.removeEventListener('pagehide', onHide);
            flushQueueSaveRef.current();   // unmount (closing the panel) flushes too
            lockPayroll();                 // after the flush took its pass
        };
    }, []);
    const resumeRun = (run) => {
        setPeriod(run.period || '');
        const d = run.draft || {};
        if (d.cash) setCash({ WG: d.cash.WG ?? '', MH: d.cash.MH ?? '' });
        if (d.foh) setFoh({ WG: d.foh.WG ?? 50, MH: d.foh.MH ?? 50 });
        const adjs = Array.isArray(d.adjustments) ? d.adjustments : [];
        // Keep this session's id counter ahead of the restored ids so a new
        // "+ Add" can never collide with a resumed line.
        let maxN = adjIdRef.current;
        for (const a of adjs) {
            const m = /^adj_(\d+)$/.exec(a.id || '');
            if (m) maxN = Math.max(maxN, Number(m[1]) + 1);
        }
        adjIdRef.current = maxN;
        setAdjustments(adjs);
        setAck(false);
        toast(run.draft
            ? `Resumed ${run.period} — re-import the same Toast files, then adjust and regenerate.`
            : `${run.period} restored (older run — no saved inputs; re-enter tips/pay adds).`);
    };
    useEffect(() => {
        const unlock = lockPullToRefresh();
        const prevOverscroll = document.body.style.overscrollBehaviorY;
        document.body.style.overscrollBehaviorY = 'contain';
        const guard = (e) => {
            if (!hasWorkRef.current) return;
            e.preventDefault();
            e.returnValue = '';
        };
        window.addEventListener('beforeunload', guard);
        return () => {
            unlock();
            document.body.style.overscrollBehaviorY = prevOverscroll;
            window.removeEventListener('beforeunload', guard);
        };
    }, []);

    // STALE-ACK GUARD: the Review "I checked these numbers" acknowledgment unlocks
    // generation past WARN-level checks. If ANY input that feeds the computed
    // numbers changes after it's ticked (cash tips, FOH split, period, or any
    // roster/pay-add edit — every such edit calls bump() → rev++), the prior
    // acknowledgment is stale and must be re-given, so a payroll can never ship
    // under an acknowledgment that referred to different figures. (Fails always
    // hard-block regardless of ack.)
    // ── 📝 Notes reminder popup (2026-08-29, Andrew: "have a window that
    // pops up in the people and direct deposit tab") ────────────────────
    // When the owner lands on People & Direct Deposit with OPEN reminders,
    // pop them up once per payroll session so nothing is forgotten on
    // payroll day. Checkboxes work right in the popup; closing never
    // deletes anything.
    const [panelNotes, setPanelNotes] = useState(null);
    useEffect(() => {
        if (!unlocked) return undefined;
        return subscribePayrollNotes((list) => setPanelNotes(Array.isArray(list) ? list : null));
    }, [unlocked]);
    const openNotes = Array.isArray(panelNotes) ? panelNotes.filter((n) => !n.done) : [];
    const [showNotesPopup, setShowNotesPopup] = useState(false);
    const notesPopupShownRef = useRef(false);
    useEffect(() => {
        if (step === 1 && !notesPopupShownRef.current && openNotes.length > 0) {
            notesPopupShownRef.current = true;
            setShowNotesPopup(true);
        }
    }, [step, openNotes.length]);

    // ── Cross-location overtime clock data (2026-08-26) ─────────────────
    // For people on BOTH stores' exports, combined weekly hours come from
    // the /timecards feed. null = fetch in flight (computeCrossLocOt emits a
    // FAIL check, so a run can't generate while this is loading); {ready...}
    // once resolved. Keyed by staffKey (normName of the Toast name).
    const [crossCards, setCrossCards] = useState(null);
    useEffect(() => {
        if (!parsed) { setCrossCards(null); return undefined; }
        const emps = (parsed.exports && parsed.exports.employees) || {};
        const wg = emps.WG || {}; const mh = emps.MH || {};
        const bothKeys = Object.keys(wg).filter((k) => k in mh);
        if (bothKeys.length === 0) { setCrossCards({ ready: true, byKey: {}, sig: 'none' }); return undefined; }
        const range = parsePeriodRange(period);
        if (!range) { setCrossCards({ ready: true, byKey: {}, sig: 'noperiod' }); return undefined; }
        // MUST mirror crossLocOt's staffKeys derivation: /timecards keys are
        // "first last", the raw toast_name is "Last, First" — parsed
        // first+last is the primary key, raw names the fallback.
        const staffKeys = [...new Set(bothKeys.flatMap((k) => [
            normCardKey(`${wg[k].first || ''} ${wg[k].last || ''}`),
            normCardKey(`${mh[k].first || ''} ${mh[k].last || ''}`),
            normCardKey(wg[k].toast_name), normCardKey(mh[k].toast_name),
        ]).filter(Boolean))];
        let alive = true;
        setCrossCards(null);
        (async () => {
            try {
                const byKey = {};
                let rowCount = 0; let hourSum = 0;
                for (const sk of staffKeys) {
                    // orderBy desc rides the EXISTING (staffKey, date DESC)
                    // composite index (same one subscribeMyTimecards uses) —
                    // without it this range query needs a date-ASC composite
                    // that doesn't exist and FAILED_PRECONDITIONs (found in
                    // the 2026-08-26 dry run).
                    // clockFetchRange extends the window back to the Sunday
                    // starting the period's first week (Sun–Sat workweeks vs
                    // Monday-start pay periods — see crossLocOt.js).
                    const fr = clockFetchRange(range);
                    const snap = await getDocs(query(
                        collection(db, 'timecards'),
                        where('staffKey', '==', sk),
                        where('date', '>=', fr.start),
                        where('date', '<=', fr.end),
                        orderBy('date', 'desc'),
                    ));
                    byKey[sk] = snap.docs.map((d) => {
                        const data = d.data();
                        const hours = cardHours(data);
                        rowCount += 1; hourSum += hours;
                        // firstIn orders same-day two-store cards for the
                        // chronological OT attribution (crossLocOt.js).
                        const firstIn = (Array.isArray(data.sessions) && data.sessions[0] && data.sessions[0].clockIn) || data.openClockIn || '';
                        return { id: d.id, date: data.date, location: data.location, hours, firstIn };
                    });
                }
                if (alive) setCrossCards({ ready: true, byKey, sig: `${rowCount}:${Math.round(hourSum * 100)}` });
            } catch (e) {
                console.warn('cross-location clock fetch failed:', e);
                if (alive) setCrossCards({ ready: true, error: e?.message || 'load failed', byKey: {}, sig: 'error' });
            }
        })();
        return () => { alive = false; };
    }, [parsed, period]);

    // `xot:` — the cross-location OT clock data arrives async AFTER import;
    // its arrival can add pay, so it must stale any earlier acknowledgment.
    const ackSig = `${rev}|${JSON.stringify(cash)}|${JSON.stringify(foh)}|${period}|${JSON.stringify(adjustments)}|xot:${crossCards ? crossCards.sig : 'pending'}`;
    const ackSigRef = useRef(ackSig);
    useEffect(() => {
        if (ackSigRef.current !== ackSig) { ackSigRef.current = ackSig; setAck(false); }
    }, [ackSig]);

    // 2026-07-30 perf: BulkHolidayAdd's two derived inputs used to be built
    // INLINE in the step-2 JSX (a fresh `new Set(...)` plus an IIFE that
    // rebuilt a Map) — new objects on every render, and every keystroke in
    // the wizard re-renders it, so the roster got re-filtered twice per
    // location per character. Memoized here, above every use (house TDZ
    // rule). `live.inputs.exports` IS `parsed.exports` — loadInputs passes
    // it straight through — so `parsed` is the honest dependency.
    const holidayKeysByLoc = useMemo(() => {
        const out = {};
        for (const loc of LOCS) {
            out[loc] = new Set(adjustments
                .filter((x) => x.loc === loc && x.type === 'holiday')
                .map((x) => x.key));
        }
        return out;
    }, [adjustments]);
    const workedHoursByLoc = useMemo(() => {
        const out = {};
        for (const loc of LOCS) {
            // Worked hours this period from the imported Toast files
            // (reg + OT), keyed like the roster.
            const m = new Map();
            const emps = (parsed && parsed.exports && parsed.exports.employees
                && parsed.exports.employees[loc]) || {};
            for (const [k, e] of Object.entries(emps)) {
                m.set(k, (Number(e.reg_hours) || 0) + (Number(e.ot_hours) || 0));
            }
            out[loc] = m;
        }
        return out;
    }, [parsed]);

    const rosterRef = useRef(null);                    // cloud roster (mutated in place)
    const adjIdRef = useRef(0);                         // monotonic id for pay-add line items

    // Load roster + meta once unlocked.
    useEffect(() => {
        if (!unlocked) return;
        let alive = true;
        (async () => {
            const r = await loadPayroll();
            if (!alive) return;
            rosterRef.current = r.roster;
            setMeta(r.meta);
            bump();
        })();
        return () => { alive = false; };
    }, [unlocked]);

    if (!owner) return <p className="text-sm text-dd-text-2 px-1 py-2">Payroll is owner-only.</p>;
    if (!unlocked) return <PayrollGate staffId={myId} onUnlock={() => setUnlocked(true)} onClose={onClose} />;
    if (!rosterRef.current) return <p className="text-sm text-dd-text-2 px-1 py-2">Loading payroll…</p>;
    // Read FAILURE (offline/flaky) — block the wizard entirely (2026-07-26
    // audit): proceeding on a blank roster meant the next save silently
    // wiped config/payroll_roster. Close + reopen retries the load.
    if (rosterRef.current.__error) {
        return (
            <div className="px-1 py-3">
                <p className="text-sm font-bold text-red-700 mb-1">Couldn't load the payroll roster.</p>
                <p className="text-xs text-dd-text-2">Check your connection, then close and reopen Payroll. Nothing was changed.</p>
            </div>
        );
    }

    const roster = rosterRef.current;
    const imported = !!parsed;

    // Live compute (pure, cheap) — recomputed each render once files are in.
    let live = null;
    if (imported) {
        // (name aliases were already applied at parse time, in doImport)
        // First pass — pristine imports (masters/rates don't depend on hours).
        const inputs0 = loadInputs(parsed.exports, parsed.salesByLoc, parsed.salesConflicts, roster);
        // Pay-adds are discrete line items now (one row = one adjustment for one
        // person), not a sparse per-person grid. The engine (validateExtra) is
        // unchanged — it still computes the signed cents and enforces all-or-nothing
        // + the advance-needs-a-note rule. A row with no person picked yet is skipped
        // until completed; a row missing its amount/hours surfaces a blocking error.
        const periodExtras = [];
        const extrasErrors = [];
        const adjResults = {}; // per-line preview: { [id]: { amount_cents, error } }
        for (const adj of adjustments) {
            if (!adj.key) continue; // person not chosen yet
            const master = inputs0.masters[adj.loc];
            const byKey = master ? master.by_key : {};
            const fields = {};
            if (adj.type === 'bonus' || adj.type === 'advance' || adj.type === 'other') {
                fields.amount = adj.amount;
            } else if (adj.type === 'backpay') {
                fields.hours = adj.hours; fields.per_hour = adj.perHour;
            } else if (adj.type === 'holiday') {
                fields.hours = adj.hours;
                if (adj.rate !== '' && adj.rate != null) fields.rate = adj.rate;
            } else { // vacation, reg_hours, ot_hours → hours at base rate
                fields.hours = adj.hours;
            }
            const [x, err] = validateExtra({ type: adj.type, location: adj.loc, key: adj.key, name: adj.name, note: adj.note, ...fields }, byKey);
            if (err) { extrasErrors.push(err); adjResults[adj.id] = { error: err }; }
            else { periodExtras.push(x); adjResults[adj.id] = { amount_cents: x.amount_cents }; }
        }
        // PM2 — cash tips are physically-collected cash: never negative. Clamp to
        // >=0 so a mistyped/pasted negative can't flip the whole tip-pool sign.
        const cashNum = { WG: Math.max(0, Number(cash.WG) || 0), MH: Math.max(0, Number(cash.MH) || 0) };
        // Only default FOH% to 50 when the field is truly blank/invalid — NOT when
        // it's a deliberate 0 (a BOH-only day). `Number('0') || 50` would wrongly
        // turn 0% into 50/50 and misallocate the whole pool.
        // Blank/non-numeric → default 50; otherwise clamp to [0,100] so a stray 150
        // or −20 can't misallocate the pool (the engine also clamps defensively).
        const fohPctVal = (v) => (v === '' || v == null || Number.isNaN(Number(v)))
            ? 50 : Math.min(100, Math.max(0, Number(v)));
        const fohNum = { WG: fohPctVal(foh.WG), MH: fohPctVal(foh.MH) };
        // Cross-location overtime (2026-08-26): people on BOTH stores'
        // exports get their combined weekly hours checked against the clock
        // data; any missing OT premium is injected as a pay-add with the
        // full math in its note, and a warn check forces acknowledgment.
        // While the clock data is loading it emits a FAIL check instead, so
        // a payroll can never generate before the verification ran.
        const crossOt = computeCrossLocOt({
            period,
            employees: (parsed.exports && parsed.exports.employees) || {},
            masters: inputs0.masters,
            cards: crossCards,
        });
        // Preferred display (Andrew 2026-08-26): missing cross-store OT
        // moves REG → the dedicated CROSS OT column on the landing row.
        // applyCrossOt works on a CLONE — parsed state stays pristine, so
        // every render recomputes from scratch (no compounding). The EXTRA
        // PAY path remains only when neither check has the regular hours
        // to move (pathological).
        const inputs = crossOt.crossOps.length
            ? loadInputs(
                { ...parsed.exports, employees: applyCrossOt(parsed.exports.employees, crossOt.crossOps) },
                parsed.salesByLoc, parsed.salesConflicts, roster)
            : inputs0;
        const results = compute(inputs, period, cashNum, fohNum, [...periodExtras, ...crossOt.extras]);
        for (const loc of LOCS) {
            if (results[loc]) results[loc].checks.push(...(crossOt.checksByLoc[loc] || []));
        }
        live = { inputs, results, extrasErrors, adjResults, crossOt };
    }

    // People & Direct Deposit works WITHOUT a Toast import (Andrew 2026-07-23):
    // the cloud roster persists from the last payroll run, so the owner can add
    // a person, flip Direct Deposit, or pin a rate any day of the period — not
    // just on payroll day. With no import, Toast-derived columns (hours, Toast
    // rate, NEW flags) simply show "—"; the rate shown is the last known rate.
    const rosterView = buildRosterView(roster, imported ? parsed.exports.employees : { WG: {}, MH: {} });
    const newKeys = new Set(LOCS.flatMap((loc) => rosterView[loc].people.filter((p) => p.is_new).map((p) => `${loc}|${p.key}`)));

    // Effective "natural" rate = this period's Toast rate, else the last known
    // rate. An override is anything the owner types that differs from it.
    const naturalRate = (p) => (p.toast_rate != null ? p.toast_rate : (p.last_rate != null ? p.last_rate : 0));
    // A pinned master rate counts only if it's a real positive number. The ENGINE
    // (asRateData) treats a 0 override as "no override" and pays the Toast rate, so
    // the UI must NOT show 0 as a locked master — that would display $0 while paying
    // something else. Mirror the engine: 0 / non-numeric ⇒ not an override.
    const hasOverride = (p) => p.rate_override !== '' && p.rate_override != null
        && Number.isFinite(Number(p.rate_override)) && Number(p.rate_override) !== 0;
    const payRate = (p) => (hasOverride(p) ? Number(p.rate_override) : naturalRate(p));
    // True when this period's Pay Rate doesn't match what Toast reported (i.e. an
    // override that differs from Toast) — used to flag the row red so a mismatch
    // is impossible to miss before payroll runs.
    const rateMismatch = (p) => !p.job_pay && p.toast_rate != null && Math.abs(payRate(p) - p.toast_rate) > 0.0001;

    // Every active rate override, for the "changes" summary at the bottom of the
    // People step (so the owner can see exactly which rates are pinned over Toast).
    const rateOverrides = [];
    if (rosterView) {
        for (const loc of LOCS) {
            for (const p of rosterView[loc].people) {
                for (const j of (p.jobs || [])) {
                    const pin = Number((p.job_rates || {})[j.key]);
                    if (Number.isFinite(pin) && pin > 0) {
                        rateOverrides.push({ loc, name: `${p.first} ${p.last} — ${j.label}`, from: j.toast_rates[0] ?? null, to: pin });
                    }
                }
                if (hasOverride(p)) {
                    rateOverrides.push({
                        loc, name: `${p.first} ${p.last}`,
                        from: (p.toast_rate != null ? p.toast_rate : (p.last_rate != null ? p.last_rate : null)),
                        to: p.rate_override,
                    });
                }
            }
        }
    }

    // ── import ──
    const onPick = (fileList) => {
        const arr = [...fileList];
        setPending(arr);
        if (!period) setPeriod(guessPeriod(arr.map((f) => f.name)));
    };
    const doImport = async () => {
        if (!pending.length) { toast('Choose the 4 Toast files first.'); return; }
        setBusy(true);
        try {
            const files = await Promise.all(pending.map(fileToBytes));
            const p = await parseToastFiles(files, nameAliasesFromMeta(meta));
            // Re-derive the period from THIS import's filenames so a re-import of a
            // DIFFERENT period can't inherit the previous period's label — and so we
            // know whether to clear the previous period's per-period entries below.
            const guessed = guessPeriod(pending.map((f) => f.name));
            const isNewPeriod = !!guessed && guessed !== period;
            const per = guessed || period;
            // Queued pay adds must be in hand BEFORE a new period starts, or the
            // run would quietly go without them (2026-08-11: two were missed).
            let liveQueue = queue && !queue.__error ? queue : null;
            if (isNewPeriod && !liveQueue) {
                liveQueue = await loadQueuedAdds();
                if (liveQueue.__error) throw new Error('the queued pay adds could not be loaded. Check your internet and press Import again.');
                applyQueueLoad(liveQueue);
            }
            const defaults = staffDefaultsByKey(staffList);
            const cameBack = [];
            for (const loc of LOCS) {
                const emps = p.exports.employees[loc] || {};
                for (const a of archivedList(roster, loc)) if (emps[a.key]) cameBack.push(`${a.first} ${a.last}`);
                syncWithToast(roster, loc, emps, per, defaults);
            }
            claimNewDdMarks(roster, per);
            await saveRoster(roster);     // new names persist (section pre-filled or null)
            // Warm the heavy doc-generation chunks NOW, while THIS bundle is known
            // good, so "Create docs" later resolves exceljs/jszip from cache and
            // can't fail on a stale lazy import even if a deploy lands mid-session.
            import('exceljs').catch(() => {});
            import('jszip').catch(() => {});
            if (isNewPeriod) {
                // Cash tips, FOH split, pay-adds, and the acknowledgment are
                // PER-PERIOD — never carry them from the previous period into a new
                // one (silent stale tips/advances would misallocate or mis-deduct).
                // PH1: clear pay-adds ONLY here. A SAME-period re-import (fixing one
                // bad Toast file) now KEEPS the advances/bonuses the owner already
                // entered — clearing them unconditionally was a silent-data-loss bug
                // that could ship an over- or under-paid check.
                setPeriod(guessed);
                setCash({ WG: '', MH: '' });
                setFoh({ WG: 50, MH: 50 });
                // Queued pay adds (2026-08-10): a NEW period starts from the
                // standing queue instead of empty — every reminder written
                // down mid-period lands in this run's Pay Adds step and is
                // marked used (visible + requeue-able in the queue history).
                const seeded = seedAdjustmentsFromQueue(
                    liveQueue?.items || [], guessed || period,
                    () => `adj_${adjIdRef.current++}`);
                setAdjustments(seeded.adjustments);
                if (seeded.count > 0) {
                    persistQueue(seeded.items);
                    toast(`${seeded.count} queued pay add${seeded.count === 1 ? '' : 's'} loaded into this run — review them on the Pay adds step.`, { duration: 5000 });
                }
            }
            setAck(false);                // a fresh import always needs re-acknowledgment
            setParsed(p);
            setGenerated(null);
            bump();
            toast('Imported.');
            if (cameBack.length) toast(`Back on the payroll list because Toast has hours for them: ${cameBack.join(', ')}. Check their pay rate and DD.`, { duration: 8000 });
        } catch (e) {
            toast('Import failed: ' + (e?.message || e));
        } finally { setBusy(false); }
    };

    // ── people edits ──
    const editPerson = (loc, key, field, val) => {
        upsertPerson(roster, loc, key, { [field]: val });
        bump();
    };
    // "New DD": their bank account changed, so say so in the accountant summary
    // (2026-12-29, Andrew). Belongs to this period, or the next one imported.
    const ddMark = imported && period ? period : 'next';
    const toggleNewDd = (loc, p) => {
        const on = p.dd_new !== ddMark;
        upsertPerson(roster, loc, p.key, on ? { direct_deposit: true, dd_new: ddMark } : { dd_new: '' });
        bump();
        persistRosterQuiet();
    };
    // Editing the pay rate PINS a per-person master rate (rate_override) that wins
    // over Toast in the engine AND persists across every future period until it's
    // changed again — that's the whole point: a rate you set stays put even if
    // Toast later reports something different. Any number you type becomes the
    // master (even one that happens to equal today's Toast rate, so you can lock a
    // rate in place); only clearing the field reverts that person to the Toast rate.
    const editRate = (loc, p, val) => {
        const s = String(val).trim();
        if (s === '') { upsertPerson(roster, loc, p.key, { rate_override: '' }); setAck(false); bump(); return; }
        const n = Number(s);
        // Reject 0 and negatives: a pay rate must be positive, and pinning $0 would
        // be a no-op the engine ignores (paying the Toast rate) while the UI showed
        // it as a locked master — a display-vs-pay mismatch. Clearing the field is
        // the way to remove a pin.
        if (!Number.isFinite(n) || n <= 0) { bump(); return; }
        upsertPerson(roster, loc, p.key, { rate_override: n });
        setAck(false);
        bump();
    };
    // Per-JOB master rate (2026-09-22) for someone who works two positions at
    // different rates. Same sticky semantics as editRate, scoped to one job.
    const editJobRate = (loc, p, jobKey, val) => {
        const s = String(val).trim();
        if (s === '') { upsertPerson(roster, loc, p.key, { job_rates: { [jobKey]: '' } }); setAck(false); bump(); return; }
        const n = Number(s);
        if (!Number.isFinite(n) || n <= 0) { bump(); return; }
        upsertPerson(roster, loc, p.key, { job_rates: { [jobKey]: n } });
        setAck(false);
        bump();
    };
    const resetJobRate = (loc, p, jobKey) => { upsertPerson(roster, loc, p.key, { job_rates: { [jobKey]: '' } }); setAck(false); bump(); persistRosterQuiet(); };
    // Drop the master pin → this person falls back to the Toast rate again.
    const resetRate = (loc, p) => { upsertPerson(roster, loc, p.key, { rate_override: '' }); bump(); persistRosterQuiet(); };
    // Persist the roster in the background (no toast) so a pinned master rate is
    // saved the moment the owner moves off the field — they shouldn't have to
    // remember to press "Save" for a rate change to stick to the next period.
    const persistRosterQuiet = () => { saveRoster(roster).catch((e) => console.warn('[payroll] roster autosave failed:', e?.message)); };
    const addSalary = (loc) => { roster[loc].salary.push({ first: '', last: '', amount: '', direct_deposit: true, no_tip: true, legal_name: '' }); bump(); };
    const editSalary = (loc, i, field, val) => { roster[loc].salary[i][field] = val; bump(); };
    const delSalary = (loc, i) => { roster[loc].salary.splice(i, 1); bump(); };
    // ── take people off the list (archive) ──
    // Never someone this payroll still needs: hours on the imported files, or a
    // pay add (in this run or waiting in the queue) that would lose its person.
    const whyCantRemove = (loc, p) => {
        if (p.on_toast) return 'has hours this period';
        if (adjustments.some((a) => a.loc === loc && a.key === p.key)) return 'has a pay add in this run';
        if (activeQueueItems(queue?.items).some((a) => a.loc === loc && a.key === p.key)) return 'has a queued pay add';
        return '';
    };
    const pickedPeople = LOCS.flatMap((loc) => rosterView[loc].people
        .filter((p) => picked.has(`${loc}|${p.key}`) && !whyCantRemove(loc, p))
        .map((p) => ({ loc, key: p.key, name: `${p.first} ${p.last}`.trim() })));
    const togglePick = (loc, key) => setPicked((s) => {
        const n = new Set(s); const id = `${loc}|${key}`;
        if (n.has(id)) n.delete(id); else n.add(id);
        return n;
    });
    const closeEditList = () => { setEditList(false); setPicked(new Set()); };
    const doRemove = async () => {
        if (busy || !confirmRemove) return;
        if (confirmRemove.salary) {
            delSalary(confirmRemove.salary.loc, confirmRemove.salary.i);
            setAck(false);
            setConfirmRemove(null);
            toast('Removed. Press Save people to keep the change.');
            return;
        }
        const list = confirmRemove.people;
        const stamp = { by: staffName || '', at: new Date().toISOString() };
        setBusy(true);
        const moved = list.filter((x) => archivePerson(roster, x.loc, x.key, stamp));
        try {
            await saveRoster(roster);
            toast(`${moved.length} removed from the payroll list.`);
            closeEditList();
        } catch (e) {
            for (const x of moved) restorePerson(roster, x.loc, x.key);
            toast('Did NOT save, so nobody was removed. Try again. ' + (e?.message || ''), { kind: 'error' });
        } finally {
            setConfirmRemove(null); setAck(false); setBusy(false); bump();
        }
    };
    const putBack = async (loc, p) => {
        if (busy) return;
        const before = roster[loc].archived[p.key];
        setBusy(true);
        restorePerson(roster, loc, p.key);
        try {
            await saveRoster(roster);
            toast(`${p.first} ${p.last} is back on the list.`);
        } catch (e) {
            archivePerson(roster, loc, p.key, { by: before.archived_by, at: before.archived_at });
            toast('Did NOT save. Try again. ' + (e?.message || ''), { kind: 'error' });
        } finally { setAck(false); setBusy(false); bump(); }
    };
    const savePeople = async () => {
        setBusy(true);
        try { await saveRoster(roster); toast('Saved — carries to next payroll.'); }
        catch (e) { toast('Save failed: ' + (e?.message || e)); }
        finally { setBusy(false); }
    };

    // ── pay-adds (discrete line items) ──
    // One adjustment = one pay add for one person. Far less error-prone than a
    // sparse per-person grid, supports EVERY extra type (incl. holiday + back pay
    // the grid couldn't), and can target anyone on the roster — even someone who
    // didn't clock in this period (advance square-up / bonus / back pay).
    const addAdjustment = (loc) => {
        const id = `adj_${adjIdRef.current++}`;
        setAdjustments((a) => [...a, { id, loc, key: '', name: '', type: 'bonus', amount: '', hours: '', perHour: '', rate: '', note: '' }]);
        setAck(false);
    };
    const editAdjustment = (id, patch) => {
        setAdjustments((a) => a.map((x) => (x.id === id ? { ...x, ...patch } : x)));
        setAck(false);
    };
    // Bulk holiday (2026-07-28): append one holiday adjustment per person.
    // Same row shape as addAdjustment so every downstream path (edit,
    // delete, validateExtra, re-import keep) treats them identically.
    const bulkHolidayAdd = (loc) => (peopleToAdd, hours, rate) => {
        setAdjustments((a) => [...a,
            ...peopleToAdd.map((p) => ({
                id: `adj_${adjIdRef.current++}`,
                loc, key: p.key, name: `${p.first} ${p.last}`,
                type: 'holiday', amount: '', hours: String(hours), perHour: '',
                rate: rate === '' ? '' : String(rate), note: 'Holiday',
            }))]);
        setAck(false);
    };
    const removeAdjustment = (id) => {
        setAdjustments((a) => a.filter((x) => x.id !== id));
        setAck(false);
    };

    // ── generate ──
    const fails = live ? LOCS.flatMap((l) => (live.results[l]?.checks || []).filter((k) => k.level === 'fail').map((k) => k.title)) : [];
    const warns = live ? LOCS.reduce((n, l) => n + (live.results[l]?.checks || []).filter((k) => k.level === 'warn').length, 0) : 0;
    // PM1 — a blank period would name the files "WG_PAYROLL_.xlsx" and key the
    // saved run + comparison history on an empty string. Block generation until
    // it's set (it's normally auto-filled from the Toast filenames on import).
    const noPeriod = !String(period || '').trim();
    const blocked = noPeriod || fails.length > 0 || (live && live.extrasErrors.length > 0) || (warns && !ack);

    const generate = async () => {
        // busy too (2026-07-26 audit): a fast double-tap before React
        // disabled the button ran TWO full generations → duplicate
        // payroll_runs docs corrupting the next run's comparison.
        if (blocked || busy) return;
        setBusy(true);
        // Track which stage we're in so a failure tells us (and the owner) exactly
        // where it broke instead of an opaque "Generate failed".
        let stage = 'start';
        try {
            // Lock in the roster used for THIS payroll (incl. any master pay rates)
            // before cutting the run — so a rate you ran payroll at can never be lost
            // by next period, even if you skipped the "Save people" button. Tolerant:
            // a save hiccup shouldn't block handing the accountant their files.
            try { await saveRoster(roster); } catch (e) { console.warn('[payroll] roster save before generate failed:', e?.message); }

            stage = 'read history';
            const prev = await loadLatestRunSummary(period); // internally tolerant → null on failure

            stage = 'build documents';
            const { default: JSZip } = await import('jszip');
            const zip = new JSZip();
            const written = [];
            for (const loc of Object.keys(live.results)) {
                const wb = await buildPayrollWorkbook(live.results[loc]);
                const fileName = `${loc}_PAYROLL_${period}.xlsx`;
                zip.file(fileName, await wb.xlsx.writeBuffer());
                written.push(fileName);
            }
            const cmp = await buildComparisonWorkbook(period, live.results, prev);
            const cmpName = `COMPARISON_${period}.xlsx`;
            zip.file(cmpName, await cmp.xlsx.writeBuffer());
            written.push(cmpName);
            // ONE download (a zip). Browsers silently drop the 2nd/3rd back-to-back
            // programmatic download (Safari especially) — which would hand the
            // accountant a partial payroll. A single file is bulletproof on web +
            // native (one share sheet instead of three).
            const zipBlob = await zip.generateAsync({ type: 'blob' });
            const zipName = `DD_Mau_Payroll_${period}.zip`;

            stage = 'download';
            await downloadFile({ data: zipBlob, fileName: zipName, mimeType: 'application/zip' });

            // Files are in the owner's hands now. Saving the run to history is a
            // NICE-TO-HAVE (it powers next period's comparison) — if it fails, the
            // payroll is NOT a failure: report success with a soft note, don't throw
            // away the files the accountant needs.
            stage = 'save history';
            try {
                await saveRun(period, live.results, staffName, { cash, foh, adjustments });
                setGenerated({ written, zipName, previous_period: prev ? prev.period : null });
                toast('Payroll docs created.');
                // Refresh the Past payrolls list so this run (with its draft)
                // shows up immediately for a later Resume.
                loadRunHistory().then(setRunHistory).catch(() => {});
            } catch (e) {
                console.warn('[payroll] saveRun failed:', e?.message);
                logError({ error: e, severity: 'warning', feature: 'payroll', meta: { stage, period } }).catch(() => {});
                setGenerated({ written, zipName, previous_period: prev ? prev.period : null, historyWarn: true });
                toast('Payroll files downloaded ✓ — but run history didn\'t save (next period\'s comparison may be off).');
            }
        } catch (e) {
            const msg = e?.message || String(e);
            // A dynamic-import/chunk-load failure means the open tab is running an
            // OLD app bundle whose lazy chunks (exceljs/jszip) were replaced by a
            // newer deploy → a plain reload fixes it. Tell the owner that plainly
            // instead of a scary generic error.
            const isStaleBundle = /dynamically imported module|Importing a module script failed|Failed to fetch|ChunkLoadError|Loading chunk|error loading dynamically/i.test(msg);
            logError({ error: e, severity: 'error', feature: 'payroll', meta: { stage, period } }).catch(() => {});
            if (isStaleBundle) {
                toast('The app updated in the background — please refresh the page (or pull down to reload) and press Create docs again.');
            } else {
                toast(`Create docs failed while it tried to ${stage}: ${msg}`);
            }
        } finally { setBusy(false); }
    };


    // ───────────────────────── render ─────────────────────────
    const tx = (en, es) => (language === 'es' ? es : en);
    // People & DD (step 1) is reachable without an import; everything past it
    // needs this period's Toast files.
    const canAdvance = step === 2 ? imported : true;

    return (
        <div className="text-sm">
            {/* step chips */}
            <div className="flex flex-wrap gap-1.5 mb-3">
                {/* Steps 0-2 are always open: Import, the always-live People
                    & DD editor (v312), and Pay adds (2026-08-10 — without an
                    import it shows the standing QUEUE, so "Pay adds" is
                    clickable any day of the period). Tips onward need
                    imported Toast files. */}
                {STEPS.map((s, i) => (
                    <button key={s} onClick={() => { if (i <= 2 || i === NOTES_STEP || imported) setStep(i); else toast('Import the 4 files first.'); }}
                        className={`px-2.5 py-1 rounded-full text-xs font-bold border transition ${
                            i === step ? 'bg-dd-green text-white border-dd-green'
                                : i < step ? 'text-dd-green border-dd-green/40 bg-white'
                                    : 'text-dd-text-2 border-dd-line bg-white'}`}>
                        {i + 1}. {s}
                    </button>
                ))}
            </div>

            {step === 0 && (
                <div className="rounded-xl border border-dd-line bg-white p-4">
                    <h4 className="font-bold text-dd-text mb-1">Import this period's Toast files</h4>
                    <p className="text-xs text-dd-text-2 mb-3">
                        Pick the <b>4 files</b> from Toast: WG + MH payroll exports and WG + MH Sales Summaries.
                        Rates and names come from these files. Nothing leaves this device except the run you save.
                        {' '}<button type="button" onClick={() => setChangePw(true)} className="underline font-bold text-dd-text-2">Change password</button>
                    </p>
                    <div className="flex flex-wrap items-end gap-3">
                        <label className="block">
                            <span className="block text-xs font-bold text-dd-text-2 mb-1">Pay period (goes on the doc)</span>
                            <input value={period} onChange={(e) => setPeriod(e.target.value.trim())} placeholder="5.18.26-5.30.26"
                                className="px-3 py-2 text-base border border-dd-line rounded-lg" />
                        </label>
                        <label className="block">
                            <span className="block text-xs font-bold text-dd-text-2 mb-1">The 4 files</span>
                            <input type="file" multiple accept=".csv,.xlsx" onChange={(e) => onPick(e.target.files)}
                                className="text-xs" />
                        </label>
                        {/* placeholder — history card renders below the import row */}
                        <button onClick={doImport} disabled={busy || !pending.length}
                            className="px-4 py-2 rounded-lg bg-dd-green text-white font-bold disabled:opacity-50">
                            {busy ? '…' : 'Import'}
                        </button>
                    </div>
                    {!!pending.length && (
                        <div className="mt-2 flex flex-wrap gap-1.5">
                            {pending.map((f) => (
                                <span key={f.name} className="text-[11px] bg-dd-bg border border-dd-line rounded px-2 py-0.5">{f.name}</span>
                            ))}
                        </div>
                    )}
                    {/* 📂 Past payrolls — every Generate auto-saves here (with the
                        working inputs). Resume restores period + cash tips + FOH
                        split + every pay add; re-import the same files to continue. */}
                    {!!(runHistory && runHistory.length) && (
                        <div className="mt-3 rounded-lg border border-dd-line bg-dd-bg/30 p-2">
                            <div className="text-[12px] font-bold text-dd-text mb-1">📂 Past payrolls</div>
                            <div className="space-y-1">
                                {runHistory.slice(0, 6).map((r) => (
                                    <div key={r.id} className="flex items-center gap-2 text-[12px] flex-wrap">
                                        <span className="font-bold">{r.period}</span>
                                        <span className="text-dd-text-2">
                                            {r.ranBy || ''}{r.ranAt?.toDate ? ` · ${r.ranAt.toDate().toLocaleDateString()}` : ''}
                                            {Array.isArray(r.draft?.adjustments) && r.draft.adjustments.length > 0
                                                ? ` · ${r.draft.adjustments.length} pay add(s)` : ''}
                                        </span>
                                        <button onClick={() => resumeRun(r)}
                                            className="ml-auto text-dd-green font-bold border border-dd-green/40 rounded px-2 py-0.5">
                                            Resume
                                        </button>
                                    </div>
                                ))}
                            </div>
                            <p className="text-[10px] text-dd-text-2 mt-1.5">
                                Every generate saves here automatically. Resume restores the period, cash tips, FOH split and all pay adds —
                                then re-import the same Toast files, make your changes, and regenerate (it overwrites that period's history entry).
                            </p>
                        </div>
                    )}
                    <QueuedPayAdds
                        queue={queue}
                        staffName={staffName}
                        mintId={() => `q_${queueIdRef.current++}`}
                        onChange={(items) => persistQueue(items)}
                        saveState={queueSaveState}
                        onRetry={() => flushQueueSaveRef.current()}
                        onReload={() => loadQueuedAdds().then(applyQueueLoad)}
                        peopleByLoc={Object.fromEntries(LOCS.map((loc) => [loc,
                            (rosterView[loc].people || [])
                                .filter((p) => p.section === 'FOH' || p.section === 'BOH')
                                .slice()
                                .sort((a, b) => (`${a.last} ${a.first}`.toLowerCase() < `${b.last} ${b.first}`.toLowerCase() ? -1 : 1)),
                        ]))} />
                    {imported && (
                        <div className="mt-3 space-y-1.5">
                            {LOCS.map((l) => {
                                const hasPay = !!(parsed.exports.employees[l] && Object.keys(parsed.exports.employees[l]).length);
                                const hasSales = !!parsed.salesByLoc[l];
                                return (
                                    <div key={l} className="flex gap-2 text-[11px]">
                                        <span className={`px-2 py-0.5 rounded ${hasPay ? 'bg-dd-green-50 text-dd-green-700' : 'bg-red-50 text-red-700'}`}>{l} payroll {hasPay ? '✓' : '— missing'}</span>
                                        <span className={`px-2 py-0.5 rounded ${hasSales ? 'bg-dd-green-50 text-dd-green-700' : 'bg-red-50 text-red-700'}`}>{l} sales {hasSales ? '✓' : '— missing'}</span>
                                    </div>
                                );
                            })}
                            {(parsed.classified.unrecognized || []).map((f) => (
                                <div key={f} className="text-[11px] text-amber-700 bg-amber-50 rounded px-2 py-1">Ignored (not a payroll export or sales summary): {f}</div>
                            ))}
                            {(live?.inputs.problems || []).map((p, i) => (
                                <div key={i} className="text-[11px] text-red-700 bg-red-50 rounded px-2 py-1 font-semibold">{p}</div>
                            ))}
                            {!(live?.inputs.problems || []).length && (
                                <div className="text-[11px] text-dd-green-700 bg-dd-green-50 rounded px-2 py-1">Imported for <b>{period}</b>. Click Next.</div>
                            )}
                        </div>
                    )}
                </div>
            )}

            {step === 1 && (
                <div className="rounded-xl border border-dd-line bg-white p-4 space-y-4">
                    {!imported && (
                        <div className="text-[11px] text-dd-text bg-dd-bg border border-dd-line rounded px-2 py-1.5">
                            📋 <b>No Toast files imported</b> — this is the live roster carried from the last payroll run.
                            You can add people, change Direct Deposit, or set pay rates now; everything saves and is
                            already in place when you import the next period's files. Hours and Toast rates appear after an import.
                        </div>
                    )}
                    <div>
                        <div className="flex items-center justify-between gap-2 mb-1">
                            <h4 className="font-bold text-dd-text">People & Direct Deposit</h4>
                            {editList ? (
                                <button type="button" onClick={closeEditList} className="px-3 py-1.5 rounded-lg border border-dd-line text-xs font-bold text-dd-text">Done</button>
                            ) : (
                                <button type="button" onClick={() => setEditList(true)} className="px-3 py-1.5 rounded-lg border border-dd-line text-xs font-bold text-dd-text">✏️ Edit list</button>
                            )}
                        </div>
                        <p className="text-xs text-dd-text-2">This list is live — what you set carries to every future payroll. Set anyone marked <span className="text-red-600 font-bold">NEEDS SETUP</span> (FOH/BOH + Direct Deposit). Hours come from Toast; the <b>pay rate</b> defaults to Toast but you can change it here. <b>A rate you set becomes that person's master rate</b> — it stays at that price every period (even if Toast later reports something else) until you change it again or tap <b>↺</b> to go back to Toast. Rows where the master rate differs from the current Toast Rate are highlighted <span className="text-red-600 font-bold">red</span>.</p>
                    </div>
                    {editList && (
                        <div className="sticky top-0 z-10 flex items-center justify-between gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2">
                            <span className="text-xs text-dd-text">Tick the people to take off the list.</span>
                            <button type="button" disabled={!pickedPeople.length || busy} onClick={() => setConfirmRemove({ people: pickedPeople })}
                                className="shrink-0 px-3 py-1.5 rounded-lg bg-red-600 text-white text-xs font-bold disabled:opacity-40">Remove{pickedPeople.length ? ` ${pickedPeople.length}` : ''}</button>
                        </div>
                    )}
                    {LOCS.map((loc) => (
                        <div key={loc}>
                            <div className="font-bold text-dd-green mb-1">{LOC_NAMES[loc]}</div>
                            <div className="overflow-x-auto">
                                <table className="w-full text-[11px]">
                                    <thead><tr className="text-left text-dd-text-2">
                                        <th className="py-1 pr-2">Name (Toast)</th><th className="px-1 text-right">Hrs</th><th className="px-1 text-right">Pay Rate</th><th className="px-1 text-right">Toast Rate</th>
                                        <th className="px-1">Section</th><th className="px-1">DD</th><th className="px-1">New account</th><th className="px-1">In pool</th>
                                    </tr></thead>
                                    <tbody>
                                        {rosterView[loc].people.map((p) => (
                                            <Fragment key={p.key}>
                                            <tr className={rateMismatch(p) ? 'bg-red-100' : (p.needs_setup ? 'bg-red-50' : (p.job_pay ? 'bg-amber-50' : ''))}>
                                                <td className="py-1 pr-2">
                                                    {editList && !whyCantRemove(loc, p) ? (
                                                        <label className="inline-flex items-center align-middle gap-2 py-1 cursor-pointer">
                                                            <input type="checkbox" checked={picked.has(`${loc}|${p.key}`)} onChange={() => togglePick(loc, p.key)}
                                                                aria-label={`Remove ${p.first} ${p.last}`} className="w-5 h-5 accent-red-600 shrink-0" />
                                                            <span>{p.first} {p.last}</span>
                                                        </label>
                                                    ) : <>{p.first} {p.last}</>}
                                                    {p.is_new && <NewTag />}
                                                    {p.needs_setup && <span className="ml-1 text-red-600 font-bold">NEEDS SETUP</span>}
                                                    {p.back_from_archive && <span className="ml-1 text-amber-700 font-bold">BACK: check pay + DD</span>}
                                                    {editList && whyCantRemove(loc, p)
                                                        ? <span className="ml-1 text-dd-text-2">({whyCantRemove(loc, p)}, can't remove)</span>
                                                        : (!p.on_toast && !p.needs_setup && <span className="ml-1 text-dd-text-2">(no hours)</span>)}</td>
                                                <td className="px-1 text-right">{p.on_toast ? h2((p.reg_hours || 0) + (p.ot_hours || 0)) : '—'}</td>
                                                <td className="px-1 text-right align-top">
                                                    {p.jobs && p.jobs.length > 1 ? (
                                                        // Two+ jobs (2026-09-22, Andrew: "if one person has two jobs it shows
                                                        // both pays on the pay and DD page"): one line per job with the rate it
                                                        // is paid at. Typing locks that job's rate; a master lock (if any)
                                                        // stays editable on its own line and covers every job without one.
                                                        <div className="flex flex-col items-end gap-0.5">
                                                            {hasOverride(p) && (
                                                                <span className="inline-flex items-center gap-0.5" title="Master rate — used for every job that doesn't have its own locked rate">
                                                                    <span className="text-dd-text-2">All jobs $</span>
                                                                    <input type="number" step="0.01" min="0" aria-label="Master pay rate"
                                                                        value={p.rate_override}
                                                                        onChange={(e) => editRate(loc, p, e.target.value)}
                                                                        onBlur={persistRosterQuiet}
                                                                        className="w-16 text-right rounded px-1 py-0.5 border border-dd-green bg-dd-green-50 font-bold text-dd-green-700" />
                                                                    <button type="button" onClick={() => resetRate(loc, p)} title="Remove the master rate — each job uses its own rate"
                                                                        className="text-dd-text-2 hover:text-red-600 leading-none px-0.5">↺</button>
                                                                </span>
                                                            )}
                                                            {p.jobs.map((j) => {
                                                                const pin = Number((p.job_rates || {})[j.key]);
                                                                const pinned = Number.isFinite(pin) && pin > 0;
                                                                const toastR = j.toast_rates[0];
                                                                const shown = pinned ? pin : (hasOverride(p) ? Number(p.rate_override) : (toastR != null ? toastR : ''));
                                                                return (
                                                                    <span key={j.key} className="inline-flex items-center gap-0.5">
                                                                        <span className="text-dd-text-2 whitespace-nowrap">{j.label}{j.hours != null ? ` ${h2(j.hours)}h` : ''} $</span>
                                                                        <input type="number" step="0.01" min="0" aria-label={`${j.label} pay rate`}
                                                                            value={shown}
                                                                            onChange={(e) => editJobRate(loc, p, j.key, e.target.value)}
                                                                            onBlur={persistRosterQuiet}
                                                                            title={pinned ? `Locked at $${h2(pin)} for ${j.label}${toastR != null ? ` (Toast says $${h2(toastR)})` : ''}. Stays until you change it.` : (hasOverride(p) ? `Paid at the master rate — type to lock a different rate for ${j.label}` : `From Toast — type to lock a rate for ${j.label}`)}
                                                                            className={`w-16 text-right rounded px-1 py-0.5 border ${pinned ? 'border-dd-green bg-dd-green-50 font-bold text-dd-green-700' : 'border-dd-line'}`} />
                                                                        {pinned ? (
                                                                            <button type="button" onClick={() => resetJobRate(loc, p, j.key)} title={`Unlock ${j.label}`}
                                                                                className="text-dd-text-2 hover:text-red-600 leading-none px-0.5">↺</button>
                                                                        ) : <span className="w-3" />}
                                                                    </span>
                                                                );
                                                            })}
                                                        </div>
                                                    ) : (
                                                    <span className="inline-flex items-center gap-0.5 justify-end">
                                                        <span className="text-dd-text-2">$</span>
                                                        <input type="number" step="0.01" min="0"
                                                            value={hasOverride(p) ? p.rate_override : naturalRate(p)}
                                                            onChange={(e) => editRate(loc, p, e.target.value)}
                                                            onBlur={persistRosterQuiet}
                                                            title={hasOverride(p) ? `Master rate — locked at $${h2(p.rate_override)} (Toast says $${h2(naturalRate(p))}). Stays until you change it.` : 'From Toast — type to set a master rate that sticks'}
                                                            className={`w-16 text-right rounded px-1 py-0.5 border ${hasOverride(p) ? 'border-dd-green bg-dd-green-50 font-bold text-dd-green-700' : 'border-dd-line'}`} />
                                                        {hasOverride(p) && (
                                                            <button type="button" onClick={() => resetRate(loc, p)}
                                                                title={`Reset to Toast rate ($${h2(naturalRate(p))})`}
                                                                className="text-dd-text-2 hover:text-red-600 leading-none px-0.5">↺</button>
                                                        )}
                                                    </span>
                                                    )}
                                                </td>
                                                <td className="px-1 text-right text-dd-text-2 align-top">
                                                    {p.jobs && p.jobs.length > 1 ? (
                                                        <div className="flex flex-col items-end gap-0.5">
                                                            {hasOverride(p) && <span className="py-0.5">&nbsp;</span>}
                                                            {p.jobs.map((j) => (
                                                                <span key={j.key} className="py-0.5 whitespace-nowrap">{j.toast_rates.length ? j.toast_rates.map((x) => '$' + h2(x)).join(' / ') : 'none'}</span>
                                                            ))}
                                                        </div>
                                                    ) : (p.toast_rate != null ? '$' + h2(p.toast_rate) : '—')}
                                                </td>
                                                <td className="px-1">
                                                    <select value={p.section || ''} onChange={(e) => editPerson(loc, p.key, 'section', e.target.value)}
                                                        className="border border-dd-line rounded px-1 py-0.5 text-[11px]">
                                                        <option value="">— set —</option><option value="FOH">FOH</option><option value="BOH">BOH</option>
                                                    </select>
                                                </td>
                                                <td className="px-1 text-center"><input type="checkbox" checked={!!p.direct_deposit} onChange={(e) => editPerson(loc, p.key, 'direct_deposit', e.target.checked)} aria-label={`${p.first} ${p.last} direct deposit`} /></td>
                                                <td className="px-1 text-center">
                                                    <button type="button" aria-pressed={p.dd_new === ddMark} aria-label={`${p.first} ${p.last} has a new direct deposit account`}
                                                        onClick={() => toggleNewDd(loc, p)}
                                                        className={`whitespace-nowrap rounded border px-1.5 py-1 text-[10px] font-bold ${p.dd_new === ddMark ? 'border-red-600 bg-red-50 text-red-700' : 'border-dd-line text-dd-text-2'}`}>New DD</button>
                                                </td>
                                                <td className="px-1 text-center"><input type="checkbox" checked={!p.no_tip} onChange={(e) => editPerson(loc, p.key, 'no_tip', !e.target.checked)} /></td>
                                            </tr>
                                            </Fragment>
                                        ))}
                                        {!rosterView[loc].people.length && <tr><td colSpan={8} className="text-dd-text-2 py-1">no one yet</td></tr>}
                                    </tbody>
                                </table>
                            </div>
                            {/* Pre-add a new hire before they exist on Toast (Andrew
                                2026-07-23): set their section/DD/rate today; the next
                                import matches them by first+last name key and just
                                fills in the hours. */}
                            <AddPersonRow onAdd={(first, last) => {
                                const key = keyFromMaster(first, last);
                                if (!key) { toast('Enter a name.'); return; }
                                if (roster[loc].people[key]) { toast('That name is already on the roster.'); return; }
                                if (roster[loc].archived?.[key]) { toast('They are under Removed people below. Tap Put back.'); return; }
                                upsertPerson(roster, loc, key, { first, last });
                                bump();
                                persistRosterQuiet();
                            }} />
                            <div className="mt-2">
                                <div className="text-[11px] font-bold text-dd-text-2 mb-1">Salary (fixed each period, not on Toast)</div>
                                <table className="w-full text-[11px]">
                                    <tbody>
                                        {(roster[loc].salary || []).map((s, i) => (
                                            <tr key={i}>
                                                <td className="pr-1"><input value={s.first || ''} onChange={(e) => editSalary(loc, i, 'first', e.target.value)} placeholder="First" className="border border-dd-line rounded px-1 py-0.5 w-24" /></td>
                                                <td className="pr-1"><input value={s.last || ''} onChange={(e) => editSalary(loc, i, 'last', e.target.value)} placeholder="Last" className="border border-dd-line rounded px-1 py-0.5 w-24" /></td>
                                                <td className="pr-1"><input type="number" step="0.01" value={s.amount || ''} onChange={(e) => editSalary(loc, i, 'amount', e.target.value)} placeholder="$/period" className="border border-dd-line rounded px-1 py-0.5 w-24" /></td>
                                                <td className="pr-1 text-center"><label className="text-[10px]"><input type="checkbox" checked={s.direct_deposit !== false} onChange={(e) => editSalary(loc, i, 'direct_deposit', e.target.checked)} /> DD</label></td>
                                                <td><button onClick={() => { const name = `${s.first || ''} ${s.last || ''}`.trim(); if (name) setConfirmRemove({ salary: { loc, i, name } }); else delSalary(loc, i); }} className="text-red-600 text-[11px]">remove</button></td>
                                            </tr>
                                        ))}
                                        <tr><td colSpan={5}><button onClick={() => addSalary(loc)} className="text-dd-green text-[11px] font-bold">+ add salary person</button></td></tr>
                                    </tbody>
                                </table>
                            </div>
                            {archivedList(roster, loc).length > 0 && (
                                <details className="mt-2 rounded-lg border border-dd-line bg-dd-bg/40 px-2 py-1.5 text-[11px]">
                                    <summary className="cursor-pointer font-bold text-dd-text-2">Removed people ({archivedList(roster, loc).length})</summary>
                                    <div className="mt-1 divide-y divide-dd-line">
                                        {archivedList(roster, loc).map((p) => (
                                            <div key={p.key} className="flex items-center justify-between gap-2 py-1">
                                                <span className="text-dd-text">{p.first} {p.last}
                                                    {p.archived_at && <span className="text-dd-text-2"> · removed {new Date(p.archived_at).toLocaleDateString('en-US')}{p.archived_by ? ` by ${p.archived_by}` : ''}</span>}</span>
                                                <button type="button" disabled={busy} onClick={() => putBack(loc, p)} className="shrink-0 px-2 py-1 text-dd-green font-bold disabled:opacity-40">Put back</button>
                                            </div>
                                        ))}
                                    </div>
                                </details>
                            )}
                        </div>
                    ))}
                    {rateOverrides.length > 0 && (
                        <div className="rounded-lg border border-dd-green/40 bg-dd-green-50 p-2 text-[11px]">
                            <div className="font-bold text-dd-green-700 mb-1">Master pay rates — locked, carry to every period ({rateOverrides.length})</div>
                            {rateOverrides.map((r, i) => {
                                const differs = r.from != null && Math.abs(Number(r.to) - Number(r.from)) > 0.0001;
                                return (
                                    <div key={i} className="text-dd-text">
                                        {r.loc} · {r.name}: <b>${h2(r.to)}</b>
                                        {differs && <span className="text-dd-text-2"> (Toast says ${h2(r.from)})</span>}
                                    </div>
                                );
                            })}
                        </div>
                    )}
                    <button onClick={savePeople} disabled={busy} className="px-4 py-2 rounded-lg bg-dd-green text-white font-bold disabled:opacity-50">Save people & Direct Deposit</button>
                </div>
            )}

            {/* Pay adds WITHOUT an import = the standing queue (2026-08-10,
                Andrew: "pay adds is not opening when clicked"). Same editor
                as the landing-screen card; these seed the next new-period
                import automatically. */}
            {step === 2 && !imported && (
                <div className="rounded-xl border border-dd-line bg-white p-4">
                    <h4 className="font-bold text-dd-text mb-1">Pay adds</h4>
                    <p className="text-xs text-dd-text-2">
                        No period imported yet — anything you add here goes into the <b>standing queue</b> and
                        loads automatically when you import the next period's Toast files.
                    </p>
                    <QueuedPayAdds
                        queue={queue}
                        staffName={staffName}
                        mintId={() => `q_${queueIdRef.current++}`}
                        onChange={(items) => persistQueue(items)}
                        saveState={queueSaveState}
                        onRetry={() => flushQueueSaveRef.current()}
                        onReload={() => loadQueuedAdds().then(applyQueueLoad)}
                        peopleByLoc={Object.fromEntries(LOCS.map((loc) => [loc,
                            (rosterView[loc].people || [])
                                .filter((p) => p.section === 'FOH' || p.section === 'BOH')
                                .slice()
                                .sort((a, b) => (`${a.last} ${a.first}`.toLowerCase() < `${b.last} ${b.first}`.toLowerCase() ? -1 : 1)),
                        ]))} />
                </div>
            )}
            {step === 2 && imported && (
                <div className="rounded-xl border border-dd-line bg-white p-4 space-y-4">
                    <div>
                        <h4 className="font-bold text-dd-text mb-1">Pay adds</h4>
                        <p className="text-xs text-dd-text-2">Add one line per adjustment — pick the person, the type, and the amount. You can add one for <b>anyone on the roster</b>, even if they had no hours this period (e.g. a back-pay or advance square-up). <b>Advance</b> is money already paid and is <b>deducted</b> (note required — put the check #). Cash tips go on the next step.</p>
                    </div>
                    {/* 2026-08-11 — queued adds that are NOT in this run yet.
                        The old design only pulled the queue at NEW-period
                        import, so items added after the import (or missed by
                        the load race fixed above) sat in the queue invisibly
                        while the run calculated without them. This banner
                        makes the miss impossible to overlook: any unconsumed
                        queue item shows here with a one-tap pull-in, at any
                        point before the docs are created. */}
                    {activeQueueItems(queue?.items).length > 0 && (
                        <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 flex items-start gap-3">
                            <span className="text-xl">⚠️</span>
                            <div className="flex-1 min-w-0">
                                <div className="text-sm font-bold text-amber-900">
                                    {activeQueueItems(queue?.items).length} queued pay add{activeQueueItems(queue?.items).length === 1 ? ' is' : 's are'} NOT in this run
                                </div>
                                <div className="text-xs text-amber-800 truncate">
                                    {activeQueueItems(queue?.items).map(it =>
                                        `${it.name || '(no person)'} — ${it.type}${it.hours ? ` ${it.hours}h` : ''}${it.amount ? ` $${it.amount}` : ''}`
                                    ).join(' · ')}
                                </div>
                            </div>
                            <button
                                onClick={() => {
                                    const seeded = seedAdjustmentsFromQueue(
                                        queue?.items || [], period || 'current run',
                                        () => `adj_${adjIdRef.current++}`);
                                    if (!seeded.count) return;
                                    setAdjustments(prev => [...prev, ...seeded.adjustments]);
                                    persistQueue(seeded.items);
                                    toast(`${seeded.count} pay add${seeded.count === 1 ? '' : 's'} added to this run.`);
                                }}
                                className="shrink-0 px-3 py-1.5 rounded-lg bg-amber-600 text-white text-xs font-bold hover:bg-amber-700 active:scale-95"
                            >
                                Add to this run
                            </button>
                        </div>
                    )}
                    {LOCS.map((loc) => {
                        const people = (rosterView[loc].people || [])
                            .filter((p) => p.section === 'FOH' || p.section === 'BOH')
                            .slice()
                            .sort((a, b) => (`${a.last} ${a.first}`.toLowerCase() < `${b.last} ${b.first}`.toLowerCase() ? -1 : 1));
                        const locAdjs = adjustments.filter((x) => x.loc === loc);
                        return (
                            <div key={loc}>
                                <div className="flex items-center justify-between mb-1">
                                    <div className="font-bold text-dd-green">{LOC_NAMES[loc]}</div>
                                    <button onClick={() => addAdjustment(loc)} className="text-dd-green text-[12px] font-bold border border-dd-green/40 rounded px-2 py-0.5">+ Add pay adjustment</button>
                                </div>
                                <BulkHolidayAdd people={people}
                                    existingHolidayKeys={holidayKeysByLoc[loc]}
                                    workedHours={workedHoursByLoc[loc]}
                                    onAdd={bulkHolidayAdd(loc)} />
                                {!locAdjs.length && <div className="text-[11px] text-dd-text-2 mb-1">No pay adjustments for this location.</div>}
                                <div className="space-y-2">
                                    {locAdjs.map((adj) => {
                                        const meta = ADJ_BY_TYPE[adj.type] || ADJ_BY_TYPE.bonus;
                                        const r = (live && live.adjResults && live.adjResults[adj.id]) || null;
                                        const numInput = (field, ph, w = 'w-20') => (
                                            <input type="number" step="0.01" min="0" value={adj[field]} onChange={(e) => editAdjustment(adj.id, { [field]: e.target.value })} placeholder={ph} className={`border border-dd-line rounded px-1 py-1 ${w} text-right text-[12px]`} />
                                        );
                                        return (
                                            <div key={adj.id} className="rounded-lg border border-dd-line p-2 space-y-1">
                                                <div className="flex flex-wrap items-center gap-2">
                                                    <select value={adj.key} onChange={(e) => { const k = e.target.value; const p = people.find((x) => x.key === k); editAdjustment(adj.id, { key: k, name: p ? `${p.first} ${p.last}` : '' }); }}
                                                        className="border border-dd-line rounded px-1 py-1 text-[12px] min-w-[10rem]">
                                                        <option value="">— pick person —</option>
                                                        {people.map((p) => <option key={p.key} value={p.key}>{p.first} {p.last}</option>)}
                                                    </select>
                                                    <select value={adj.type} onChange={(e) => editAdjustment(adj.id, { type: e.target.value })}
                                                        className="border border-dd-line rounded px-1 py-1 text-[12px]">
                                                        {ADJ_TYPES.map((t) => <option key={t.type} value={t.type}>{t.label}</option>)}
                                                    </select>
                                                    {meta.field === 'amount' && (
                                                        <span className="inline-flex items-center gap-0.5"><span className="text-dd-text-2">$</span>{numInput('amount', '0.00', 'w-24')}</span>
                                                    )}
                                                    {meta.field === 'hours' && (
                                                        <span className="inline-flex items-center gap-1">{numInput('hours', 'hrs')}<span className="text-dd-text-2 text-[11px]">hrs</span></span>
                                                    )}
                                                    {meta.field === 'hours+rate' && (<>
                                                        <span className="inline-flex items-center gap-1">{numInput('hours', 'hrs')}<span className="text-dd-text-2 text-[11px]">hrs</span></span>
                                                        <span className="inline-flex items-center gap-0.5"><span className="text-dd-text-2 text-[11px]">@ $</span>{numInput('rate', 'base')}<span className="text-dd-text-2 text-[11px]">/hr</span></span>
                                                    </>)}
                                                    {meta.field === 'hours+perhour' && (<>
                                                        <span className="inline-flex items-center gap-1">{numInput('hours', 'hrs')}<span className="text-dd-text-2 text-[11px]">hrs</span></span>
                                                        <span className="inline-flex items-center gap-0.5"><span className="text-dd-text-2 text-[11px]">@ $</span>{numInput('perHour', '0.00')}<span className="text-dd-text-2 text-[11px]">/hr</span></span>
                                                    </>)}
                                                    <input value={adj.note} onChange={(e) => editAdjustment(adj.id, { note: e.target.value })}
                                                        placeholder={adj.type === 'advance' ? 'note — check # (required)' : 'note'}
                                                        className={`border rounded px-1 py-1 text-[12px] flex-1 min-w-[8rem] ${adj.type === 'advance' && !String(adj.note).trim() ? 'border-red-400 bg-red-50' : 'border-dd-line'}`} />
                                                    <button onClick={() => removeAdjustment(adj.id)} className="text-red-600 text-[13px] px-1" title="Remove">✕</button>
                                                </div>
                                                <div className="text-[11px] pl-1">
                                                    {!adj.key ? <span className="text-dd-text-2">Pick a person to apply this.</span>
                                                        : r && r.error ? <span className="text-red-700">{r.error}</span>
                                                            : r && r.amount_cents != null
                                                                ? <span className={r.amount_cents < 0 ? 'text-red-700 font-bold' : 'text-dd-green-700 font-bold'}>{r.amount_cents < 0 ? 'Deduct ' : 'Add '}{money(Math.abs(r.amount_cents))}</span>
                                                                : <span className="text-dd-text-2">{meta.help}</span>}
                                                </div>
                                            </div>
                                        );
                                    })}
                                </div>
                            </div>
                        );
                    })}
                    {!!(live && live.extrasErrors.length) && (
                        <div className="text-[11px] text-red-700 bg-red-50 rounded px-2 py-1">Fix before generating: {live.extrasErrors.join('; ')}</div>
                    )}
                </div>
            )}

            {step === 3 && live && (
                <div className="rounded-xl border border-dd-line bg-white p-4 space-y-4">
                    <div>
                        <h4 className="font-bold text-dd-text mb-1">Tips</h4>
                        <p className="text-xs text-dd-text-2">Card tips come from each Sales Summary. Enter cash tips. FOH/BOH split is 50/50 unless you change it.</p>
                    </div>
                    {LOCS.map((loc) => {
                        const res = live.results[loc];
                        if (!res) return null;
                        const t = res.tips;
                        return (
                            <div key={loc}>
                                <div className="font-bold text-dd-green mb-1">{LOC_NAMES[loc]}</div>
                                {res.checks.find((k) => k.id === 'sales') && (
                                    <div className="text-[11px] text-amber-700 bg-amber-50 rounded px-2 py-1 mb-1">{res.checks.find((k) => k.id === 'sales').detail}</div>
                                )}
                                <div className="flex flex-wrap items-end gap-3 mb-2">
                                    <label className="block"><span className="block text-[11px] text-dd-text-2 mb-0.5">Card tips</span>
                                        <input value={money(t.card_cents)} disabled className="px-2 py-1 border border-dd-line rounded bg-dd-bg w-28 text-right" /></label>
                                    <label className="block"><span className="block text-[11px] text-dd-text-2 mb-0.5">Cash tips $</span>
                                        <input type="number" step="0.01" min="0" value={cash[loc]} onChange={(e) => setCash((c) => ({ ...c, [loc]: e.target.value }))} placeholder="0" className="px-2 py-1 border border-dd-line rounded w-24" /></label>
                                    <label className="block"><span className="block text-[11px] text-dd-text-2 mb-0.5">FOH %</span>
                                        <input type="number" step="0.5" min="0" max="100" value={foh[loc]} onChange={(e) => setFoh((c) => ({ ...c, [loc]: e.target.value }))} className="px-2 py-1 border border-dd-line rounded w-20" /></label>
                                </div>
                                <table className="w-full text-[11px]">
                                    <thead><tr className="text-left text-dd-text-2"><th></th><th className="text-right px-1">Pool</th><th className="text-right px-1">Hours</th><th className="text-right px-1">$/hr</th></tr></thead>
                                    <tbody>
                                        <tr><td className="font-bold">FOH</td><td className="text-right px-1">{money(t.foh_pool_cents)}</td><td className="text-right px-1">{h2(res.sections.FOH.eligible_hours)}</td><td className="text-right px-1">${h2(res.sections.FOH.tips_per_hour)}</td></tr>
                                        <tr><td className="font-bold">BOH</td><td className="text-right px-1">{money(t.boh_pool_cents)}</td><td className="text-right px-1">{h2(res.sections.BOH.eligible_hours)}</td><td className="text-right px-1">${h2(res.sections.BOH.tips_per_hour)}</td></tr>
                                        <tr className="font-bold"><td>Total</td><td className="text-right px-1">{money(t.total_cents)}</td><td></td><td></td></tr>
                                    </tbody>
                                </table>
                            </div>
                        );
                    })}
                </div>
            )}

            {step === 4 && live && (
                <div className="space-y-3">
                    {LOCS.map((loc) => {
                        const res = live.results[loc];
                        if (!res) return null;
                        const order = { fail: 0, warn: 1, pass: 2, info: 3 };
                        const checks = [...res.checks].sort((a, b) => order[a.level] - order[b.level]);
                        return (
                            <div key={loc} className="rounded-xl border border-dd-line bg-white p-4">
                                <h4 className="font-bold text-dd-text mb-2">{LOC_NAMES[loc]} — review</h4>
                                <div className="space-y-1 mb-3">
                                    {checks.map((k, i) => (
                                        <div key={i} className={`text-[11px] rounded px-2 py-1 ${k.level === 'fail' ? 'bg-red-50 text-red-700' : k.level === 'warn' ? 'bg-amber-50 text-amber-800' : k.level === 'pass' ? 'bg-dd-green-50 text-dd-green-700' : 'bg-dd-bg text-dd-text-2'}`}>
                                            <b>{k.level.toUpperCase()}</b> {k.title}{k.detail ? ` — ${k.detail}` : ''}
                                        </div>
                                    ))}
                                </div>
                                {['FOH', 'BOH'].map((sec) => (
                                    <div key={sec} className="mb-2 overflow-x-auto">
                                        <div className="text-[11px] font-bold text-dd-green">{sec} — pool {money(res.sections[sec].pool_cents)}</div>
                                        <table className="w-full text-[11px]">
                                            <thead><tr className="text-left text-dd-text-2"><th className="pr-2">Person</th><th className="text-right px-1">Rate</th><th className="text-right px-1">Hrs</th><th className="text-right px-1">Tips</th><th className="text-right px-1">Reg</th><th className="text-right px-1" title="All overtime: this store's Toast OT plus any cross-store OT (over 40 hrs/week counting both stores) — math shown under the person">OT</th><th className="text-right px-1">Extra</th><th className="text-right px-1">TOTAL</th><th>DD</th></tr></thead>
                                            <tbody>
                                                {res.sections[sec].rows.map((r) => (
                                                    <Fragment key={r.key}>
                                                    <tr className={(!r.multi_rate && r.toast_rate != null && Math.abs(r.rate - r.toast_rate) > 0.005) ? 'bg-red-100' : (r.multi_line ? 'bg-amber-50' : '')}>
                                                        <td className="pr-2">{r.display_first} {r.display_last}{newKeys.has(`${loc}|${r.key}`) && <NewTag />}{r.no_tip ? <span className="text-dd-text-2"> (no tips)</span> : ''}</td>
                                                        <td className="text-right px-1" title={r.multi_rate ? 'Weighted average of their job rates — each job is paid at its own rate (lines below)' : undefined}>{r.multi_rate ? '~' : ''}${h2(r.rate)}</td>
                                                        <td className="text-right px-1">{h2(r.total_hours)}</td>
                                                        <td className="text-right px-1">{money(r.tip_cents)}</td>
                                                        <td className="text-right px-1">{money(r.reg_cents)}</td>
                                                        <td className={`text-right px-1 ${r.xot_hours ? 'text-amber-800 font-bold' : ''}`}>{r.xot_hours ? `${h2(otTotals(r).hours)}h · ${money(otTotals(r).cents)}` : money(r.ot_cents)}</td>
                                                        <td className={`text-right px-1 ${r.extra_cents < 0 ? 'text-red-600' : ''}`}>{r.extra_cents ? money(r.extra_cents) : ''}</td>
                                                        <td className="text-right px-1 font-bold">{money(r.comp_cents)}</td>
                                                        <td>{r.direct_deposit ? 'DD' : ''}</td>
                                                    </tr>
                                                    {r.xot_hours ? (
                                                        <tr className="bg-amber-50 text-amber-900">
                                                            <td colSpan={9} className="pl-3 pr-2 pb-1 italic" data-testid={`otmath-${r.key}`}>↳ OT math: {otMathText(r, loc)}</td>
                                                        </tr>
                                                    ) : null}
                                                    {r.multi_rate && r.job_pay && r.job_pay.lines.filter((l) => l.reg_hours + l.ot_hours > 0).map((l) => (
                                                        <tr key={`${r.key}:${l.key}:${l.rate}`} className="bg-amber-50 text-dd-text-2 italic">
                                                            <td className="pr-2 pl-3">↳ {l.job}</td>
                                                            <td className="text-right px-1">${h2(l.rate)}</td>
                                                            <td className="text-right px-1">{h2(l.reg_hours + l.ot_hours)}</td>
                                                            <td></td>
                                                            <td className="text-right px-1">{r.xot_hours ? '' : money(Math.round(l.rate * l.reg_hours * 100))}</td>
                                                            <td className="text-right px-1">{l.ot_hours ? `${h2(l.ot_hours)}h` : ''}</td>
                                                            <td colSpan={3}></td>
                                                        </tr>
                                                    ))}
                                                    </Fragment>
                                                ))}
                                                <tr className="font-bold border-t border-dd-line">
                                                    <td>TOTAL {sec}</td><td></td><td className="text-right px-1">{h2(res.sections[sec].totals.total_hours)}</td>
                                                    <td className="text-right px-1">{money(res.sections[sec].totals.tip_cents)}</td>
                                                    <td className="text-right px-1">{money(res.sections[sec].totals.reg_cents)}</td>
                                                    <td className="text-right px-1">{money(res.sections[sec].totals.ot_cents + (res.sections[sec].totals.xot_cents || 0))}</td>
                                                    <td className="text-right px-1">{money(res.sections[sec].totals.extra_cents)}</td>
                                                    <td className="text-right px-1">{money(res.sections[sec].totals.comp_cents)}</td><td></td>
                                                </tr>
                                            </tbody>
                                        </table>
                                    </div>
                                ))}
                                {!!res.review.length && (
                                    <div className="text-[11px] text-red-700 bg-red-50 rounded px-2 py-1">
                                        <b>NEW — not set up (in NO tip pool). Go to People & Direct Deposit:</b><br />
                                        {res.review.map((u) => `${u.toast_name} — ${h2(u.total_hours)}h`).join(' · ')}
                                    </div>
                                )}
                                {!!res.salary.length && (
                                    <div className="mt-1 text-[11px] text-dd-text-2">Salary: {res.salary.map((s) => `${s.first} ${s.last} ${money(s.amount_cents)}`).join(' · ')}</div>
                                )}
                            </div>
                        );
                    })}
                    <label className="flex items-center gap-2 text-sm rounded-xl border border-dd-line bg-white p-3">
                        <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} />
                        I checked the review items above — the numbers are right
                    </label>
                </div>
            )}

            {step === 5 && live && (
                <div className="rounded-xl border border-dd-line bg-white p-4">
                    <h4 className="font-bold text-dd-text mb-2">Create the payroll docs</h4>
                    {noPeriod && (
                        <div className="text-[11px] text-red-700 bg-red-50 rounded px-2 py-1 mb-2"><b>Set the pay period first</b> — go to the Import step and fill in "Pay period". It names the files and the saved run.</div>
                    )}
                    {fails.length > 0 && (
                        <div className="text-[11px] text-red-700 bg-red-50 rounded px-2 py-1 mb-2"><b>Can't create — fix these first:</b><br />{fails.join(' · ')}</div>
                    )}
                    {!!(live.extrasErrors.length) && (
                        <div className="text-[11px] text-red-700 bg-red-50 rounded px-2 py-1 mb-2"><b>Pay-adds problem:</b> {live.extrasErrors.join('; ')}</div>
                    )}
                    {warns > 0 && !ack && (
                        <div className="text-[11px] text-amber-800 bg-amber-50 rounded px-2 py-1 mb-2">There are {warns} review item(s) — tick the acknowledgment on the Review step.</div>
                    )}
                    <p className="text-xs text-dd-text-2 mb-3">
                        Downloads <b>WG_PAYROLL_{period}.xlsx</b>, <b>MH_PAYROLL_{period}.xlsx</b> and <b>COMPARISON_{period}.xlsx</b>.
                        Send the two PAYROLL files to the accountant. The run is saved to history for next period's comparison.
                    </p>
                    <button onClick={generate} disabled={busy || blocked}
                        className="px-5 py-3 rounded-lg bg-dd-green text-white font-bold disabled:opacity-50">
                        {busy ? 'Working…' : 'Create payroll docs'}
                    </button>
                    {generated && (
                        <div className="mt-3 text-[11px] text-dd-green-700 bg-dd-green-50 rounded px-2 py-2">
                            <b>Done.</b> Downloaded <b>{generated.zipName}</b> — contains {generated.written.join(', ')}. Unzip, then send the two PAYROLL files to the accountant.<br />
                            {generated.previous_period ? `Compared against ${generated.previous_period}.` : '(First run — next time you\'ll get a real comparison.)'}
                        </div>
                    )}
                </div>
            )}

            {showNotesPopup && (
                <ModalPortal onBackPress={() => setShowNotesPopup(false)}>
                    <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4" onClick={() => setShowNotesPopup(false)}>
                        <div className="bg-white rounded-2xl p-5 w-full max-w-md max-h-[80vh] overflow-y-auto shadow-xl" onClick={(e) => e.stopPropagation()}>
                            <h3 className="text-base font-black text-dd-text mb-1">📝 Payroll reminders</h3>
                            <p className="text-xs text-dd-text-2 mb-3">Open notes from the Notes tab — check off what's handled.</p>
                            <div className="space-y-2">
                                {openNotes.map((n) => (
                                    <label key={n.id} className="flex items-start gap-2.5 p-2.5 rounded-lg border border-dd-line bg-dd-bg/40 cursor-pointer">
                                        <input type="checkbox" checked={false}
                                            onChange={() => setPayrollNoteDone(n.id, true, staffName)}
                                            className="mt-0.5 w-5 h-5 accent-dd-green-700 shrink-0" />
                                        <span className="text-sm text-dd-text">
                                            {n.text}
                                            <span className="block text-[11px] text-dd-text-2 mt-0.5">— {n.byName || 'unknown'}</span>
                                        </span>
                                    </label>
                                ))}
                                {openNotes.length === 0 && (
                                    <p className="text-sm text-dd-green-700 font-bold">✓ All reminders handled.</p>
                                )}
                            </div>
                            <div className="flex justify-between mt-4">
                                <button onClick={() => { setShowNotesPopup(false); setStep(NOTES_STEP); }}
                                    className="px-3 py-2 rounded-lg border border-dd-line text-sm font-bold text-dd-text">Open Notes tab</button>
                                <button onClick={() => setShowNotesPopup(false)}
                                    className="px-4 py-2 rounded-lg bg-dd-green text-white text-sm font-bold">Close</button>
                            </div>
                        </div>
                    </div>
                </ModalPortal>
            )}

            {confirmRemove && (
                <ModalPortal onBackPress={() => { if (!busy) setConfirmRemove(null); }}>
                    <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4" onClick={() => { if (!busy) setConfirmRemove(null); }}>
                        <div role="dialog" aria-modal="true" className="bg-white rounded-2xl p-5 w-full max-w-md max-h-[80vh] overflow-y-auto shadow-xl" onClick={(e) => e.stopPropagation()}>
                            <h3 className="text-base font-black text-dd-text mb-2">Are you sure?</h3>
                            {confirmRemove.salary ? (
                                <p className="text-sm text-dd-text">Remove <b>{confirmRemove.salary.name}</b> from salary at {LOC_NAMES[confirmRemove.salary.loc]}? They won't be paid in the next payroll.</p>
                            ) : (
                                <>
                                    <p className="text-sm text-dd-text mb-2">Take {confirmRemove.people.length === 1 ? 'this person' : `these ${confirmRemove.people.length} people`} off the payroll list?</p>
                                    <ul className="text-sm text-dd-text font-bold mb-2 space-y-0.5">
                                        {confirmRemove.people.map((x) => <li key={`${x.loc}|${x.key}`}>{x.name} <span className="font-normal text-dd-text-2">· {LOC_NAMES[x.loc]}</span></li>)}
                                    </ul>
                                    <p className="text-xs text-dd-text-2">Past payrolls don't change. They move to "Removed people", where you can put them back.</p>
                                </>
                            )}
                            <div className="flex justify-end gap-2 mt-4">
                                <button type="button" disabled={busy} onClick={() => setConfirmRemove(null)} className="px-4 py-2 rounded-lg border border-dd-line text-sm font-bold text-dd-text disabled:opacity-40">Cancel</button>
                                <button type="button" disabled={busy} onClick={doRemove} className="px-4 py-2 rounded-lg bg-red-600 text-white text-sm font-bold disabled:opacity-50">{busy ? 'Saving…' : 'Yes, remove'}</button>
                            </div>
                        </div>
                    </div>
                </ModalPortal>
            )}

            {changePw && <ChangePassword staffId={myId} onClose={() => setChangePw(false)} />}

            {step === SUMMARY_STEP && live && (
                <PayrollSummary period={period} results={live.results} roster={roster} rosterRev={rev} newKeys={newKeys} />
            )}

            {step === NOTES_STEP && (
                <PayrollNotes staffName={staffName} />
            )}

            {/* nav */}
            <div className="flex justify-between mt-4">
                <button onClick={() => setStep((s) => Math.max(0, s - 1))} disabled={step === 0}
                    className="px-4 py-2 rounded-lg border border-dd-line text-dd-text font-bold disabled:opacity-40">← Back</button>
                {step < STEPS.length - 1 && (
                    <button onClick={() => { if (!canAdvance) { toast('Import the 4 files first.'); return; } setStep((s) => Math.min(STEPS.length - 1, s + 1)); }}
                        className="px-4 py-2 rounded-lg bg-dd-green text-white font-bold">Next →</button>
                )}
            </div>
        </div>
    );
}
