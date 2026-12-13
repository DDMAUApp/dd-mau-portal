// PrepPlanner.jsx — Operations → Prep (Andrew 2026-12-12). Replaces the
// 2-column PrepBoard on the tab; PrepBoard.jsx + its ops/prepBoard_* docs are
// left untouched so it's a one-line revert in Operations.jsx.
//
//   All prep  — every prep item, always visible, grouped by where it lives
//               (Freezer, Walk-in…). Walk the list like inventory; tap what's
//               getting low → it highlights with your name + time. Quick
//               "need by" chips on a highlighted row.
//   To prep   — only the highlighted items. Each line: need-by, amount, note
//               and Mon–Sun bubbles for the day(s) it gets prepped. A weekly
//               calendar sits at the bottom; tap an item there when it's made.
//   Print     — whole list · to-prep list · week calendar (stamped with the
//               store, date/time and who printed it).
//
// Saves live, field-by-field (see src/data/prepPlan.js), so the whole team can
// work the same list at once — like the inventory count.
import { useState, useEffect, useMemo, useRef, useCallback, useDeferredValue, memo } from 'react';
import { db } from '../firebase';
import { doc, collection, query, orderBy, limit, getDocs, onSnapshot, updateDoc, runTransaction, serverTimestamp, deleteField, FieldPath } from 'firebase/firestore';
import { watchdogWrite, watchdogTransaction, resilientSnapshot } from '../data/firestoreRevive';
import { LOCATION_LABELS } from '../data/staff';
import { toast } from '../toast';
import { printViaNative } from '../capacitor-bridge';
import ModalPortal from './ModalPortal';
import {
    snapshotPicks, planRestore, weekChipKeys, plannedCountByWeek, archivedMadeRows,
    unitLabel, PREP_SECTIONS, SEED_VERSION, buildSeedItems, seedUpgradeItems, newItemId, sectionOf,
    chiDayKey, addDays, weekDays, planWeekStart, openDaysFrom, weekdayShort, monthDay, dayLabel, relDayLabel, weekRangeLabel,
    stampLine, normalizeItems, normalizePick, normalizePicks, groupBySection, matchesSearch,
    pickStatus, suggestPrepDay, stableSortPicked, buildWeekCalendar,
    buildFullListHtml, buildPickedHtml, buildCalendarHtml,
} from '../data/prepPlan';

const SEED_ITEMS = buildSeedItems();
const FP = (...parts) => new FieldPath(...parts);

function useToday() {
    const [today, setToday] = useState(() => chiDayKey());
    useEffect(() => {
        const t = setInterval(() => setToday(chiDayKey()), 60 * 1000);
        return () => clearInterval(t);
    }, []);
    return today;
}

export default function PrepPlanner({ language, staffName, storeLocation, staffList }) {
    const es = language === 'es';
    const tx = useCallback((en, esT) => (es ? esT : en), [es]);
    const loc = storeLocation === 'both' ? 'webster' : (storeLocation || '');
    const storeLabel = LOCATION_LABELS?.[loc] || loc;
    const today = useToday();

    // Andrew 2026-12-12: "everyone that has access to the operations page can
    // change it" — so FOH can add their own sauces + need-by days. The page
    // only renders inside Operations, so reaching it IS the access check.
    const canEdit = true;
    // FOH staff adding something new default to the Front of House section.
    const mySide = (staffList || []).find(x => x.name === staffName)?.scheduleSide;
    const defaultSec = mySide === 'foh' ? 'foh' : 'other';

    const ref = useMemo(() => (loc ? doc(db, 'ops', `prepPlan_${loc}`) : null), [loc]);
    const [rawItems, setRawItems] = useState({});
    const [rawPicks, setRawPicks] = useState({});
    const [loaded, setLoaded] = useState(false);
    const seededRef = useRef(new Set());

    // ── Live sync + one-time seed ───────────────────────────────────
    useEffect(() => {
        if (!ref) return undefined;
        setRawItems({}); setRawPicks({}); setLoaded(false);
        // resilientSnapshot: an errored listener is dead forever otherwise —
        // the page would silently stop updating (and taps would act on
        // stale marks).
        const stop = resilientSnapshot('prepPlan', (onHealthy, onError) => onSnapshot(ref, (snap) => {
            onHealthy();
            if (snap.exists()) {
                const d = snap.data() || {};
                setRawItems(d.items && typeof d.items === 'object' ? d.items : {});
                setRawPicks(d.picks && typeof d.picks === 'object' ? d.picks : {});
                setLoaded(true);
                // One-time catalog upgrade: add seed rows newer than this
                // doc's seedVersion, field by field (never touches the team's
                // items or marks). A transaction so two devices can't both do it.
                if ((Number(d.seedVersion) || 1) < SEED_VERSION && !seededRef.current.has('up:' + ref.path)) {
                    seededRef.current.add('up:' + ref.path);
                    watchdogTransaction(runTransaction(db, async (t) => {
                        const s = await t.get(ref);
                        if (!s.exists()) return;
                        const cur = s.data() || {};
                        if ((Number(cur.seedVersion) || 1) >= SEED_VERSION) return;
                        const add = seedUpgradeItems(cur.items, cur.seedVersion);
                        const pairs = [];
                        for (const [id, it] of Object.entries(add)) pairs.push(new FieldPath('items', id), it);
                        t.update(ref, ...pairs, 'seedVersion', SEED_VERSION);
                    }), undefined, { label: 'prepPlan:seedUpgrade' }).catch(e => {
                        console.warn('[prepPlan] seed upgrade failed:', e?.message);
                        seededRef.current.delete('up:' + ref.path);
                    });
                }
                return;
            }
            // No doc yet. Keep showing "Loading…" (taps would fail with
            // not-found) until the seed lands. Never seed from an offline
            // cache miss — only when the SERVER says it doesn't exist.
            if (snap.metadata?.fromCache) return;
            if (seededRef.current.has(ref.path)) return;
            seededRef.current.add(ref.path);
            watchdogTransaction(runTransaction(db, async (t) => {
                const s = await t.get(ref);
                if (s.exists()) return; // someone else seeded first
                t.set(ref, { items: SEED_ITEMS, picks: {}, seedVersion: SEED_VERSION, location: loc, createdAt: serverTimestamp(), updatedAt: serverTimestamp(), updatedBy: staffName || 'system' });
            }), undefined, { label: 'prepPlan:seed' }).catch(e => {
                console.warn('[prepPlan] seed failed:', e?.message);
                seededRef.current.delete(ref.path);   // let the next snapshot try again
            });
        }, onError));
        return () => stop();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [ref]);

    // Reuse the previous object for anything that didn't change, so the
    // memo'd rows/cards only re-render for the item that actually moved
    // (every snapshot otherwise builds ~140 fresh objects → whole list redraw).
    const itemCache = useRef(new Map());
    const pickCache = useRef(new Map());
    const items = useMemo(() => normalizeItems(rawItems).map(it => {
        const key = JSON.stringify(it); const prev = itemCache.current.get(it.id);
        if (prev && prev.key === key) return prev.v;
        itemCache.current.set(it.id, { key, v: it }); return it;
    }), [rawItems]);
    const picks = useMemo(() => {
        const out = {};
        for (const [id, p] of Object.entries(normalizePicks(rawPicks))) {
            const key = JSON.stringify(p); const prev = pickCache.current.get(id);
            if (prev && prev.key === key) out[id] = prev.v;
            else { pickCache.current.set(id, { key, v: p }); out[id] = p; }
        }
        return out;
    }, [rawPicks]);
    const itemById = useMemo(() => new Map(items.map(i => [i.id, i])), [items]);
    const pickedRows = useMemo(
        () => Object.entries(picks).filter(([id]) => itemById.has(id)).map(([id, pick]) => ({ id, item: itemById.get(id), pick })),
        [picks, itemById]
    );

    // ── Writes — field-level, so teammates never overwrite each other ──
    const write = useCallback((label, ...pairs) => {
        if (!ref || pairs.length < 2) return Promise.resolve();
        const p = updateDoc(ref, ...pairs, 'updatedAt', serverTimestamp(), 'updatedBy', staffName || '');
        return watchdogWrite(p, undefined, { label: 'prepPlan:' + label }).catch((e) => {
            console.warn('[prepPlan] write failed:', label, e?.message);
            toast(tx('Could not save — check the connection and try again', 'No se pudo guardar — revisa la conexión'), { kind: 'error' });
        });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [ref, staffName, es]);

    // Latest data for the stable handlers below (memo'd rows keep the same
    // function identity, so a tap on one row doesn't redraw the other 135).
    const live = useRef({});
    live.current = { picks, rawPicks, itemById, items };
    const nowISO = () => new Date().toISOString();
    // A pick writes only its own stamp fields (+ need if given) — never the
    // whole object — so a queued offline tap can't wipe a plan a teammate set
    // on the same item meanwhile. A cleared pick is deleted whole, so a fresh
    // pick still starts empty.
    const pickItem = useCallback((id, extra = {}) => {
        const pairs = [FP('picks', id, 'by'), staffName || '', FP('picks', id, 'atISO'), nowISO()];
        if (extra.need) pairs.push(FP('picks', id, 'need'), extra.need);
        return write('pick', ...pairs);
    }, [write, staffName]);
    const unpickItem = useCallback((id) => {
        const prev = live.current.rawPicks[id];
        const it = live.current.itemById.get(id);
        write('unpick', FP('picks', id), deleteField());
        if (prev) {
            toast(`${tx('Removed', 'Quitado')}: ${it ? (es ? it.es : it.en) : ''}`, {
                actionLabel: tx('Undo', 'Deshacer'),
                // Only restore if nobody re-marked it meanwhile (else we'd
                // overwrite their fresh mark with the old copy).
                onAction: () => { if (!live.current.rawPicks[id]) write('undo-unpick', FP('picks', id), prev); },
                duration: 5000,
            });
        }
    }, [write, tx, es]);
    const togglePick = useCallback((id) => (live.current.picks[id] ? unpickItem(id) : pickItem(id)), [unpickItem, pickItem]);
    const setNeed = useCallback((id, key) => { if (live.current.picks[id]) write('need', FP('picks', id, 'need'), key || null); }, [write]);
    const toggleDay = useCallback((id, key) => {
        const p = live.current.picks[id]; if (!p) return;
        // A day already marked MADE: tapping it un-makes it (same as the
        // calendar) instead of silently erasing who made it.
        if (p.done[key]) { write('undone', FP('picks', id, 'done', key), deleteField()); return; }
        if (p.days.includes(key)) write('day-off', FP('picks', id, 'days', key), deleteField(), FP('picks', id, 'done', key), deleteField());
        else write('day-on', FP('picks', id, 'days', key), true);
    }, [write]);
    const toggleDone = useCallback((id, key) => {
        const p = live.current.picks[id]; if (!p) return;
        if (p.done[key]) write('undone', FP('picks', id, 'done', key), deleteField());
        else write('done', FP('picks', id, 'done', key), { by: staffName || '', atISO: nowISO() }, FP('picks', id, 'days', key), true);
    }, [write, staffName]);
    const setText = useCallback((id, field, value) => {
        const p = live.current.picks[id]; if (!p) return;
        const v = String(value || '').slice(0, 200);
        if ((p[field] || '') === v) return;
        write(field, FP('picks', id, field), v);
    }, [write]);
    const addItem = ({ en, es: esName, sec, unit, need }, alsoPickIn) => {
        const alsoPick = alsoPickIn || !!need;   // a need-by day means "we need this" → mark it
        const name = String(en || '').trim();
        if (!name) return null;
        const dupe = items.find(i => i.en.toLowerCase() === name.toLowerCase());
        if (dupe) {
            toast(tx(`"${dupe.en}" is already on the list`, `"${dupe.es}" ya está en la lista`));
            if (alsoPick && !picks[dupe.id]) pickItem(dupe.id, need ? { need } : {});
            else if (need && picks[dupe.id]) setNeed(dupe.id, need);
            return dupe.id;
        }
        const id = newItemId();
        const order = Math.max(-1, ...items.filter(i => i.sec === sec).map(i => i.order)) + 1;
        const item = { en: name, es: String(esName || '').trim() || name, sec: sec || 'other', unit: String(unit || '').trim(), order, by: staffName || '', atISO: nowISO() };
        const pairs = [FP('items', id), item];
        if (alsoPick) pairs.push(FP('picks', id), { by: staffName || '', atISO: nowISO(), need: need || null });
        write('add-item', ...pairs);
        toast(tx(`Added "${name}"`, `Agregado "${item.es}"`));
        return id;
    };
    const saveItem = (id, patch) => {
        if (!live.current.itemById.has(id)) { toast(tx('That item was just deleted by someone else', 'Alguien acaba de borrar ese artículo')); return; }
        const pairs = [];
        for (const k of ['en', 'es', 'unit', 'sec']) if (patch[k] != null) pairs.push(FP('items', id, k), String(patch[k]).trim());
        if (pairs.length) write('edit-item', ...pairs);
    };
    const deleteItem = (id) => write('delete-item', FP('items', id), deleteField(), FP('picks', id), deleteField());

    // ── History: Save / Save & clear / Clear made / Put back ────────
    // One transaction each, reading the LIVE doc, so what's archived is
    // exactly what's cleared (a teammate's mark made a second earlier is
    // in the history, never silently lost).
    const histCol = useMemo(() => (loc ? collection(db, `prepHistory_${loc}`) : null), [loc]);
    const saveToHistory = useCallback(async ({ kind, clear = false, onlyIds = null, weekKey: wk = null }) => {
        if (!ref || !histCol) return null;
        const hRef = doc(histCol);
        try {
            return await watchdogTransaction(runTransaction(db, async (t) => {
                const s = await t.get(ref);
                if (!s.exists()) return null;
                const d = s.data() || {};
                const snap = snapshotPicks(d.picks, d.items, onlyIds);
                if (!snap.count) return null;
                t.set(hRef, { ...snap, kind, weekKey: wk, location: loc, savedBy: staffName || '', savedAt: new Date().toISOString(), createdAt: serverTimestamp() });
                if (clear) {
                    const pairs = [];
                    for (const id of Object.keys(snap.picks)) pairs.push(new FieldPath('picks', id), deleteField());
                    t.update(ref, ...pairs, 'updatedAt', serverTimestamp(), 'updatedBy', staffName || '');
                }
                return { id: hRef.id, snap };
            }), undefined, { label: 'prepPlan:history-' + kind });
        } catch (e) {
            console.warn('[prepPlan] history save failed:', e?.message);
            toast(tx('Could not save — check the connection and try again', 'No se pudo guardar — revisa la conexión'), { kind: 'error' });
            return null;
        }
    }, [ref, histCol, loc, staffName, tx]);
    const restoreSnapshot = useCallback(async (snap) => {
        if (!ref) return 0;
        try {
            const n = await watchdogTransaction(runTransaction(db, async (t) => {
                const s = await t.get(ref);
                if (!s.exists()) return 0;
                const d = s.data() || {};
                const plan = planRestore(snap, d.items, d.picks);
                const pairs = [];
                for (const [id, it] of Object.entries(plan.items)) pairs.push(new FieldPath('items', id), it);
                for (const [id, p] of Object.entries(plan.picks)) pairs.push(new FieldPath('picks', id), p);
                if (!pairs.length) return 0;
                t.update(ref, ...pairs, 'updatedAt', serverTimestamp(), 'updatedBy', staffName || '');
                return Object.keys(plan.picks).length;
            }), undefined, { label: 'prepPlan:restore' });
            toast(n ? tx(`Put back ${n} item(s)`, `${n} regresado(s)`) : tx('Nothing to put back — those items are already marked', 'Nada que regresar — ya están marcados'));
            return n;
        } catch (e) {
            console.warn('[prepPlan] restore failed:', e?.message);
            toast(tx('Could not put it back — check the connection', 'No se pudo regresar — revisa la conexión'), { kind: 'error' });
            return 0;
        }
    }, [ref, staffName, tx]);
    const clearMade = async (ids, wk) => {
        if (!ids.length) return;
        if (!window.confirm(tx(`Take the ${ids.length} finished item(s) off To prep? (They go to history.)`, `¿Quitar ${ids.length} terminado(s) de Por hacer? (Van al historial.)`))) return;
        const res = await saveToHistory({ kind: 'made', clear: true, onlyIds: ids, weekKey: wk });
        if (res) setArchived(a => [{ id: res.id, kind: 'made', ...res.snap }, ...(a || [])]);
        if (res) toast(tx(`Cleared ${res.snap.count} made`, `${res.snap.count} quitados`), {
            actionLabel: tx('Undo', 'Deshacer'), onAction: () => restoreSnapshot(res.snap), duration: 6000,
        });
    };
    const [historyOpen, setHistoryOpen] = useState(false);

    // ── View state ──────────────────────────────────────────────────
    const VIEW_KEY = 'ddmau:prepPlanner:view';
    const [view, setView] = useState(() => { try { return localStorage.getItem(VIEW_KEY) === 'plan' ? 'plan' : 'list'; } catch { return 'list'; } });
    useEffect(() => { try { localStorage.setItem(VIEW_KEY, view); } catch { /* ignore */ } }, [view]);
    const [search, setSearch] = useState('');
    const searchQ = useDeferredValue(search);   // typing stays instant; the list filters right after
    const [folded, setFolded] = useState({});
    const [editMode, setEditMode] = useState(false);
    const [editing, setEditing] = useState(null);       // item being edited
    const [adding, setAdding] = useState(null);         // { sec, en, alsoPick }
    const [printOpen, setPrintOpen] = useState(false);
    // Plan week = Mon–Sat (closed Sundays; on a Sunday it shows next week).
    // ‹ › page by a week; when the day rolls over it follows along if it was
    // on the current week.
    const [weekKey, setWeekKey] = useState(() => planWeekStart(chiDayKey()));
    useEffect(() => { setWeekKey(k => (k === planWeekStart(addDays(today, -1)) ? planWeekStart(today) : k)); }, [today]);
    const weekKeys = useMemo(() => weekDays(weekKey), [weekKey]);

    const filtered = useMemo(() => items.filter(i => matchesSearch(i, searchQ)), [items, searchQ]);
    const groups = useMemo(() => groupBySection(filtered, { showEmpty: !searchQ.trim() }), [filtered, searchQ]);

    // Made-and-cleared items from History, so past weeks on the calendar
    // still show what got made (scroll back = history). Loaded once per
    // store when To prep opens; Clear made adds to it locally.
    const [archived, setArchived] = useState(null);
    useEffect(() => { setArchived(null); }, [histCol]);
    useEffect(() => {
        if (view !== 'plan' || !histCol || archived !== null) return;
        let alive = true;
        getDocs(query(histCol, orderBy('savedAt', 'desc'), limit(60)))
            .then(snap => { if (alive) setArchived(snap.docs.map(d => ({ id: d.id, ...d.data() }))); })
            .catch(e => { console.warn('[prepPlan] made-history load failed:', e?.message); if (alive) setArchived([]); });
        return () => { alive = false; };
    }, [view, histCol, archived]);
    const archivedRows = useMemo(() => archivedMadeRows(archived || [], pickedRows), [archived, pickedRows]);

    // ── Print ───────────────────────────────────────────────────────
    const doPrint = (html, name) => {
        setPrintOpen(false);
        if (window?.Capacitor?.isNativePlatform?.()) { printViaNative(html, name); return; }
        const w = window.open('', '_blank');
        if (!w) { toast(tx('Please allow pop-ups to print.', 'Permita ventanas emergentes para imprimir.')); return; }
        w.document.write(html); w.document.close();
        setTimeout(() => { try { w.focus(); w.print(); } catch { /* ignore */ } }, 300);
    };
    const printArgs = { es, storeLabel, staffName, today };
    const printFull = () => doPrint(buildFullListHtml({ items, picks, ...printArgs }), 'DD Mau Prep List');
    const printPicked = () => {
        if (!pickedRows.length) { toast(tx('Nothing picked to prep yet.', 'No hay nada marcado.')); return; }
        doPrint(buildPickedHtml({ rows: pickedRows, ...printArgs }), 'DD Mau To Prep');
    };
    const printWeek = () => doPrint(buildCalendarHtml({ rows: pickedRows, weekKeys, ...printArgs, portraitGrid: !!window?.Capacitor?.isNativePlatform?.() }), 'DD Mau Prep Week');

    if (!loc) return <div className="text-sm text-dd-text-2 p-4">{tx('Pick a store first.', 'Elige una tienda primero.')}</div>;

    const nPicked = pickedRows.length;

    return (
        <div className="pb-2">
            {/* Header — view switch + print */}
            <div className="flex items-center gap-2 mb-2 flex-wrap">
                <div className="inline-flex rounded-xl border border-dd-line overflow-hidden text-[13px] font-black" role="tablist">
                    <button type="button" role="tab" aria-selected={view === 'list'} onClick={() => setView('list')}
                        className={`px-3 py-2 ${view === 'list' ? 'bg-dd-green text-white' : 'bg-white text-dd-text-2'}`}>
                        📋 {tx('All prep', 'Todo')} <span className="opacity-80 font-bold tabular-nums">{items.length}</span>
                    </button>
                    <button type="button" role="tab" aria-selected={view === 'plan'} onClick={() => setView('plan')}
                        className={`px-3 py-2 border-l border-dd-line ${view === 'plan' ? 'bg-dd-green text-white' : 'bg-white text-dd-text-2'}`}>
                        ✅ {tx('To prep', 'Por hacer')} <span className={`ml-0.5 px-1.5 rounded-full tabular-nums ${nPicked ? (view === 'plan' ? 'bg-white/25' : 'bg-amber-200 text-amber-900') : ''}`}>{nPicked}</span>
                    </button>
                </div>
                <div className="flex-1" />
                <button type="button" onClick={() => setHistoryOpen(true)} className="glass-button-apple !px-3 !py-2 !text-xs">🕘 {tx('History', 'Historial')}</button>
                <div className="relative">
                    <button type="button" onClick={() => setPrintOpen(o => !o)} className="glass-button-apple !px-3 !py-2 !text-xs" aria-haspopup="menu" aria-expanded={printOpen}>
                        🖨 {tx('Print', 'Imprimir')} ▾
                    </button>
                    {printOpen && (
                        <>
                            <div className="fixed inset-0 z-30" onClick={() => setPrintOpen(false)} />
                            <div role="menu" className="absolute right-0 mt-1 z-40 w-56 rounded-xl bg-white shadow-xl ring-1 ring-black/10 p-1">
                                <button role="menuitem" type="button" onClick={printFull} className="w-full text-left px-3 py-2 rounded-lg hover:bg-dd-bg text-sm font-semibold">📋 {tx('Whole prep list', 'Toda la lista')}</button>
                                <button role="menuitem" type="button" onClick={printPicked} className="w-full text-left px-3 py-2 rounded-lg hover:bg-dd-bg text-sm font-semibold">✅ {tx('To-prep list', 'Lista por hacer')} ({nPicked})</button>
                                <button role="menuitem" type="button" onClick={printWeek} className="w-full text-left px-3 py-2 rounded-lg hover:bg-dd-bg text-sm font-semibold">📅 {tx('Week calendar', 'Calendario')} · {weekRangeLabel(weekKey, es)}</button>
                            </div>
                        </>
                    )}
                </div>
            </div>

            {!loaded ? (
                <div className="rounded-xl border border-dd-line bg-white p-6 text-center text-sm text-dd-text-2">{tx('Loading the prep list…', 'Cargando la lista…')}</div>
            ) : view === 'list' ? (
                <ListView {...{ es, tx, groups, picks, today, folded, setFolded, search, setSearch, editMode, setEditMode, canEdit,
                    togglePick, setNeed, setEditing, setAdding, nPicked, defaultSec, goPlan: () => setView('plan') }} />
            ) : (
                <PlanView {...{ es, tx, rows: pickedRows, today, weekKey, setWeekKey, weekKeys, toggleDay, toggleDone, setNeed, setText,
                    unpickItem, write, setAdding, defaultSec, goList: () => setView('list'), clearMade, archivedRows }} />
            )}

            {historyOpen && (
                <HistoryModal {...{ es, tx, histCol, today, onClose: () => setHistoryOpen(false), onRestore: restoreSnapshot,
                    onPrint: (rows, when) => doPrint(buildPickedHtml({ rows, ...printArgs, title: when }), 'DD Mau Prep History') }} />
            )}
            {adding && (
                <AddItemModal es={es} tx={tx} today={today} initial={adding} onClose={() => setAdding(null)}
                    onAdd={(data) => { addItem(data, adding.alsoPick); setAdding(null); }} />
            )}
            {editing && (
                <EditItemModal es={es} tx={tx} item={itemById.get(editing)} onClose={() => setEditing(null)}
                    onSave={(patch) => { saveItem(editing, patch); setEditing(null); }}
                    onDelete={() => { deleteItem(editing); setEditing(null); }} />
            )}
        </div>
    );
}

// ── All prep — the walk-the-store list ───────────────────────────────
function ListView({ es, tx, groups, picks, today, folded, setFolded, search, setSearch, editMode, setEditMode, canEdit,
    togglePick, setNeed, setEditing, setAdding, nPicked, defaultSec, goPlan }) {
    const searching = !!search.trim();
    const jump = (key) => {
        setFolded(f => ({ ...f, [key]: false }));
        const go = () => {
            const el = document.querySelector(`[data-prep-sec="${key}"]`);
            if (!el) return;
            const header = document.querySelector('.ddmau-app-header');
            const bar = document.querySelector('.ddmau-prep-jumpbar');
            const off = (header ? header.getBoundingClientRect().height : 56) + (bar ? bar.getBoundingClientRect().height : 0) + 6;
            window.scrollTo({ top: Math.max(0, el.getBoundingClientRect().top + window.scrollY - off), behavior: 'auto' });
        };
        go(); setTimeout(go, 120);
    };
    const total = groups.reduce((a, g) => a + g.items.length, 0);
    return (
        <div className="space-y-2">
            <div className="flex items-center gap-2 flex-wrap text-[11px] text-dd-text-2 font-semibold">
                <span className="flex-1 min-w-[180px]">{tx('Walk the list — tap anything getting low. It highlights with your name and the time.', 'Recorre la lista — toca lo que se está acabando. Se marca con tu nombre y la hora.')}</span>
                {canEdit && (
                    <button type="button" onClick={() => setEditMode(m => !m)}
                        className={`text-[12px] font-bold px-3 py-1.5 rounded-lg border ${editMode ? 'bg-dd-green text-white border-dd-green' : 'bg-white border-dd-line text-dd-text'}`}>
                        {editMode ? `✓ ${tx('Done editing', 'Listo')}` : `✎ ${tx('Edit list', 'Editar lista')}`}
                    </button>
                )}
            </div>

            {!searching && groups.length > 1 && (
                <div className="ddmau-inv-jumpbar ddmau-prep-jumpbar sticky z-10 -mx-1 px-1 pt-1.5 pb-2 bg-dd-bg/95 backdrop-blur-sm rounded-b-xl">
                    <div className="flex flex-wrap gap-1">
                        {groups.map(g => {
                            const n = g.items.filter(i => picks[i.id]).length;
                            return (
                                <button key={g.section.key} type="button" onClick={() => jump(g.section.key)}
                                    className={`px-2.5 py-[3px] rounded-full text-[11.5px] font-bold border-2 whitespace-nowrap active:scale-95 ${n ? 'bg-amber-50 text-amber-900 border-amber-300' : 'bg-white text-mint-800 border-mint-200'}`}>
                                    {g.section.icon} {g.section.short[es ? 1 : 0]}
                                    <span className="ml-1 font-semibold tabular-nums text-dd-text-2">{n ? `${n}/${g.items.length}` : g.items.length}</span>
                                </button>
                            );
                        })}
                    </div>
                </div>
            )}

            {groups.map(g => {
                const key = g.section.key;
                const isFolded = !searching && folded[key];
                const n = g.items.filter(i => picks[i.id]).length;
                return (
                    <section key={key} data-prep-sec={key} className="rounded-xl border border-dd-line bg-dd-surface overflow-hidden">
                        <button type="button" onClick={() => setFolded(f => ({ ...f, [key]: !f[key] }))}
                            className="w-full flex items-center gap-2 px-3 py-2 bg-dd-bg/50 border-b border-dd-line text-left">
                            <span className="text-base">{g.section.icon}</span>
                            <span className="font-black text-[14px] text-dd-text flex-1">{es ? g.section.es : g.section.en}</span>
                            {n > 0 && <span className="text-[11px] font-bold px-2 py-0.5 rounded-full bg-amber-200 text-amber-900">{n} {tx('to prep', 'por hacer')}</span>}
                            <span className="text-[11px] font-bold text-dd-text-2 tabular-nums">{g.items.length}</span>
                            <span className="text-dd-text-2 text-xs">{isFolded ? '▸' : '▾'}</span>
                        </button>
                        {!isFolded && (
                            <div className="divide-y divide-dd-line/60">
                                {g.items.length === 0 && (
                                    <div className="px-3 py-2.5 text-[12px] text-dd-text-2">{key === 'foh'
                                        ? tx('Front of house: add your sauces and other prep here, with the day you need them by.', 'Frente: agrega tus salsas y otro prep aquí, con el día que las necesitas.')
                                        : tx('Nothing here yet.', 'Nada aquí todavía.')}</div>
                                )}
                                {g.items.map(it => (
                                    <PrepRow key={it.id} {...{ es, tx, it, pick: picks[it.id], today, editMode, togglePick, setNeed, setEditing }} />
                                ))}
                                <button type="button" onClick={() => setAdding({ sec: key, en: '', alsoPick: false })}
                                    className="w-full text-left px-3 py-2 text-[12px] font-bold text-dd-green hover:bg-dd-bg/50">
                                    ＋ {tx('Add a prep item here', 'Agregar prep aquí')}
                                </button>
                            </div>
                        )}
                    </section>
                );
            })}

            {searching && total === 0 && (
                <div className="rounded-xl border border-dashed border-dd-line bg-white p-4 text-center">
                    <div className="text-sm text-dd-text-2 mb-2">{tx('Not on the list.', 'No está en la lista.')}</div>
                    <button type="button" onClick={() => setAdding({ sec: defaultSec, en: search.trim(), alsoPick: true })}
                        className="text-sm font-bold px-4 py-2 rounded-lg bg-dd-green text-white">＋ {tx(`Add "${search.trim()}" and mark it to prep`, `Agregar "${search.trim()}" y marcar`)}</button>
                </div>
            )}

            {/* Floating search dock (same spot as inventory's) */}
            <div className="ddmau-inv-searchdock sticky z-20">
                <div className="rounded-2xl bg-white/85 backdrop-blur-xl ring-1 ring-black/10 shadow-[0_10px_30px_-12px_rgba(0,0,0,0.45)] p-1.5 flex items-center gap-2">
                    <div className="relative flex-1 min-w-0">
                        <input type="text" value={search} onChange={e => setSearch(e.target.value)} aria-label={tx('Search prep', 'Buscar prep')}
                            placeholder={`🔍 ${tx('Search prep…', 'Buscar prep…')}`}
                            className={`w-full px-4 py-2.5 border-2 border-gray-200 rounded-xl text-base sm:text-sm focus:outline-none focus:border-mint-700 bg-white ${search ? 'pr-12' : ''}`} />
                        {search && (
                            <button type="button" aria-label={tx('Clear search', 'Borrar')} onClick={() => setSearch('')}
                                className="absolute right-2 top-1/2 -translate-y-1/2 w-8 h-8 flex items-center justify-center rounded-full bg-gray-200 text-gray-600 font-bold">✕</button>
                        )}
                    </div>
                    {nPicked > 0 && (
                        <button type="button" onClick={goPlan} className="shrink-0 px-3 py-2.5 rounded-xl bg-amber-400 text-amber-950 font-black text-sm">
                            ✅ {nPicked} →
                        </button>
                    )}
                </div>
            </div>
        </div>
    );
}

// One row = always the SAME height, marked or not (stamp sits in the second
// line where the unit is; need-by is a compact dropdown in a fixed slot) —
// so walking the list and tapping never shifts the next row under a finger,
// even when a teammate marks something above you. memo: a tap on one row
// (or a teammate's edit) redraws only that row.
const PrepRow = memo(function PrepRow({ es, tx, it, pick, today, editMode, togglePick, setNeed, setEditing }) {
    const on = !!pick;
    const name = es ? it.es : it.en;
    const unit = unitLabel(it.unit, es);
    const opts = useMemo(() => {
        if (!on) return [];
        const o = openDaysFrom(today, 12);
        if (pick.need && !o.includes(pick.need)) o.unshift(pick.need);
        return o;
    }, [on, today, pick?.need]);
    return (
        <div className={`flex items-stretch transition-colors ${on ? 'bg-amber-50' : 'bg-white'}`}>
            <button type="button" onClick={() => togglePick(it.id)} aria-pressed={on}
                className="flex-1 min-w-0 flex items-center gap-3 px-3 py-2 text-left active:bg-amber-100">
                <span className={`w-6 h-6 rounded-md border-2 flex items-center justify-center text-sm font-black shrink-0 ${on ? 'bg-amber-400 border-amber-500 text-amber-950' : 'border-gray-300 text-transparent'}`}>✓</span>
                <span className="flex-1 min-w-0">
                    <span className={`block text-[14px] leading-tight break-words ${on ? 'font-black text-amber-950' : 'font-semibold text-dd-text'}`}>{name}</span>
                    <span className={`block text-[11px] leading-tight mt-0.5 truncate ${on ? 'text-amber-800' : 'text-dd-text-2'}`}>
                        {on ? `✓ ${stampLine(pick.by, pick.atISO)}${unit ? ` · ${unit}` : ''}` : (unit || '\u00a0')}
                    </span>
                </span>
            </button>
            <div className="w-[92px] shrink-0 flex items-center pr-2">
                {on && (
                    <select value={pick.need || ''} onChange={e => setNeed(it.id, e.target.value || null)}
                        aria-label={`${tx('Need by', 'Para')} — ${name}`}
                        className={`w-full text-[12px] font-bold rounded-lg border px-1 py-1 ${pick.need ? 'border-amber-500 bg-amber-400 text-amber-950' : 'border-amber-200 bg-white text-amber-900'}`}>
                        <option value="">{tx('Need by…', 'Para…')}</option>
                        {opts.map(k => <option key={k} value={k}>{k === today ? tx('Today', 'Hoy') : k === addDays(today, 1) ? tx('Tmrw', 'Mañana') : `${weekdayShort(k, es)} ${monthDay(k)}`}</option>)}
                    </select>
                )}
            </div>
            {editMode && (
                <button type="button" aria-label={tx('Edit', 'Editar')} onClick={() => setEditing(it.id)}
                    className="px-3 text-sm text-dd-text-2 border-l border-dd-line/60 hover:bg-dd-bg">✎</button>
            )}
        </div>
    );
});

// ── To prep — plan each line + week calendar ─────────────────────────
const STATUS_UI = {
    none: { en: 'No prep day yet', es: 'Sin día de prep', cls: 'bg-amber-100 text-amber-900' },
    late: { en: 'Prep day is after it’s needed', es: 'El día de prep es después de cuando se necesita', cls: 'bg-red-100 text-red-800' },
    overdue: { en: 'Missed a prep day', es: 'Se pasó un día de prep', cls: 'bg-red-100 text-red-800' },
    done: { en: 'Made ✓', es: 'Hecho ✓', cls: 'bg-green-100 text-green-800' },
};

function PlanView({ es, tx, rows, today, weekKey, setWeekKey, weekKeys, toggleDay, toggleDone, setNeed, setText, unpickItem, write, setAdding, defaultSec, goList, clearMade, archivedRows }) {
    const sorted = useMemo(() => stableSortPicked(rows), [rows]);
    const attention = useMemo(() => {
        const c = { none: 0, late: 0, overdue: 0 };
        for (const r of rows) { const st = pickStatus(r.pick, today); if (st in c) c[st] += 1; }
        return c;
    }, [rows, today]);
    const cal = useMemo(() => buildWeekCalendar(rows, weekKeys), [rows, weekKeys]);
    const calArch = useMemo(() => buildWeekCalendar(archivedRows || [], weekKeys), [archivedRows, weekKeys]);
    const fillable = rows.filter(r => r.pick.need && !r.pick.days.length);
    const finished = rows.filter(r => pickStatus(r.pick, today) === 'done');
    const thisWeek = planWeekStart(today);

    const fillDays = () => {
        const pairs = [];
        for (const r of fillable) pairs.push(new FieldPath('picks', r.id, 'days', suggestPrepDay(r.pick.need, today)), true);
        write('fill-days', ...pairs);
        toast(tx(`Set a prep day on ${fillable.length} — the day before each is needed`, `Día de prep puesto en ${fillable.length} — un día antes de cuando se necesita`));
    };
    const clearFinished = () => clearMade(finished.map(r => r.id), weekKey);
    // Week strip (like the Schedule's week bar): a few weeks back, several
    // ahead, each with how many items have a prep day that week.
    const chips = useMemo(() => weekChipKeys(today, 2, 8, weekKey), [today, weekKey]);
    const perWeek = useMemo(() => plannedCountByWeek([...rows, ...(archivedRows || [])]), [rows, archivedRows]);
    const stripRef = useRef(null);
    useEffect(() => {
        const el = stripRef.current?.querySelector(`[data-week="${weekKey}"]`);
        if (el && el.scrollIntoView) el.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
    }, [weekKey]);
    // Swipe the calendar left/right to change weeks.
    const swipe = useRef(null);
    const onTouchStart = (e) => { const t = e.touches[0]; swipe.current = { x: t.clientX, y: t.clientY }; };
    const onTouchEnd = (e) => {
        const s0 = swipe.current; swipe.current = null;
        if (!s0) return;
        const t = e.changedTouches[0];
        const dx = t.clientX - s0.x, dy = t.clientY - s0.y;
        if (Math.abs(dx) > 70 && Math.abs(dy) < 45) setWeekKey(addDays(weekKey, dx < 0 ? 7 : -7));
    };
    const chipLabel = (k) => k === thisWeek ? tx('This week', 'Esta semana') : k === addDays(thisWeek, 7) ? tx('Next week', 'Próxima') : k === addDays(thisWeek, -7) ? tx('Last week', 'Pasada') : monthDay(k);

    return (
        <div className="space-y-3">
            {/* Week bar — same feel as the Schedule's: ‹ range › + jump back. */}
            <div className="flex items-center justify-between bg-white rounded-lg p-2 border border-dd-line">
                <button type="button" aria-label={tx('Previous week', 'Semana anterior')} onClick={() => setWeekKey(addDays(weekKey, -7))}
                    className="w-10 h-10 rounded-lg bg-dd-bg text-dd-text font-bold hover:bg-dd-sage-50">‹</button>
                <div className="text-center">
                    <div className="text-base font-bold text-dd-text leading-tight">{weekRangeLabel(weekKey, es)}</div>
                    {weekKey === thisWeek ? (
                        <div className="text-[10px] text-dd-green-700 font-bold uppercase tracking-wider mt-0.5">● {tx('This week · closed Sun', 'Esta semana · cerrado dom')}</div>
                    ) : (
                        <button type="button" onClick={() => setWeekKey(thisWeek)} className="text-[11px] text-dd-text-2 hover:text-dd-green-700 font-semibold mt-0.5">↺ {tx('Jump to this week', 'Ir a esta semana')}</button>
                    )}
                </div>
                <button type="button" aria-label={tx('Next week', 'Semana siguiente')} onClick={() => setWeekKey(addDays(weekKey, 7))}
                    className="w-10 h-10 rounded-lg bg-dd-bg text-dd-text font-bold hover:bg-dd-sage-50">›</button>
            </div>
            {/* Scroll through weeks to plan ahead */}
            <div ref={stripRef} className="flex gap-1.5 overflow-x-auto no-scrollbar snap-x -mx-1 px-1 pb-0.5" role="tablist" aria-label={tx('Weeks', 'Semanas')}>
                {chips.map(k => {
                    const on = k === weekKey;
                    const n = perWeek[k] || 0;
                    return (
                        <button key={k} type="button" data-week={k} role="tab" aria-selected={on} onClick={() => setWeekKey(k)}
                            className={`snap-start shrink-0 px-3 py-1.5 rounded-full text-[12px] font-bold border whitespace-nowrap ${on ? 'bg-dd-green text-white border-dd-green' : k < thisWeek ? 'bg-white text-dd-text-2 border-dd-line opacity-70' : 'bg-white text-dd-text border-dd-line'}`}>
                            {chipLabel(k)}{n > 0 && <span className={`ml-1 px-1.5 rounded-full tabular-nums ${on ? 'bg-white/25' : 'bg-amber-100 text-amber-900'}`}>{n}</span>}
                        </button>
                    );
                })}
            </div>
            {/* Tools — always the same buttons (dimmed when there's nothing to do), so nothing jumps. */}
            <div className="flex items-center gap-1.5 flex-wrap">
                <button type="button" onClick={fillDays} disabled={!fillable.length}
                    title={tx('Give every item that has a need-by day a prep day (the day before)', 'Pone día de prep (un día antes) a todo lo que tiene fecha')}
                    className="text-[12px] font-bold px-3 py-1.5 rounded-lg bg-amber-400 text-amber-950 disabled:opacity-40">⚡ {tx(`Plan ${fillable.length} by need-by`, `Planear ${fillable.length}`)}</button>
                <button type="button" onClick={clearFinished} disabled={!finished.length}
                    className="text-[12px] font-bold px-3 py-1.5 rounded-lg bg-white border border-dd-line disabled:opacity-40">✓ {tx(`Clear ${finished.length} made`, `Quitar ${finished.length} hechos`)}</button>
                <button type="button" onClick={() => setAdding({ sec: defaultSec, en: '', alsoPick: true })} className="text-[12px] font-bold px-3 py-1.5 rounded-lg bg-dd-green text-white">＋ {tx('Add item', 'Agregar')}</button>
            </div>

            {/* Always rendered (fixed height) so it never shifts the cards under a finger. */}
            {sorted.length > 0 && (
                <div className="flex gap-1.5 text-[11px] font-bold h-[22px] overflow-x-auto no-scrollbar whitespace-nowrap">
                    {(attention.none + attention.late + attention.overdue) === 0 && <span className="px-2 py-0.5 rounded-full bg-green-100 text-green-800">✓ {tx('Every item has a prep day', 'Todo tiene día de prep')}</span>}
                    {attention.overdue > 0 && <span className="px-2 py-0.5 rounded-full bg-red-100 text-red-800">{attention.overdue} {tx('missed a prep day', 'se pasaron')}</span>}
                    {attention.late > 0 && <span className="px-2 py-0.5 rounded-full bg-red-100 text-red-800">{attention.late} {tx('prepped after it’s needed', 'después de cuando se necesita')}</span>}
                    {attention.none > 0 && <span className="px-2 py-0.5 rounded-full bg-amber-100 text-amber-900">{attention.none} {tx('with no prep day', 'sin día de prep')}</span>}
                </div>
            )}

            {sorted.length === 0 ? (
                <div className="rounded-xl border border-dashed border-dd-line bg-white p-6 text-center">
                    <div className="text-sm text-dd-text-2 mb-3">{tx('Nothing to prep yet. Walk the list and tap what’s getting low.', 'Nada por hacer. Recorre la lista y toca lo que se acaba.')}</div>
                    <button type="button" onClick={goList} className="text-sm font-bold px-4 py-2 rounded-lg bg-dd-green text-white">📋 {tx('Go to All prep', 'Ir a Todo')}</button>
                </div>
            ) : (
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-2">
                    {sorted.map(r => (
                        <PlanLine key={r.id} {...{ es, tx, id: r.id, item: r.item, pick: r.pick, today, weekKeys, toggleDay, setNeed, setText, unpickItem }} />
                    ))}
                </div>
            )}

            {/* Week calendar */}
            <div className="pt-1">
                <div className="flex items-center gap-2 mb-1.5">
                    <h3 className="font-black text-[15px] text-dd-text">📅 {tx('Week calendar', 'Calendario')} <span className="text-[12px] font-bold text-dd-text-2">{weekRangeLabel(weekKey, es)}</span></h3>
                    <span className="text-[11px] text-dd-text-2 font-semibold">{tx('Tap an item when it’s made.', 'Toca cuando esté hecho.')}</span>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6 gap-2" onTouchStart={onTouchStart} onTouchEnd={onTouchEnd}>
                    {weekKeys.map(k => {
                        const c = cal[k];
                        const isToday = k === today;
                        const arch = calArch[k].prep;
                        const made = c.prep.filter(r => r.pick.done[k]).length + arch.length;
                        const total = c.prep.length + arch.length;
                        return (
                            <div key={k} className={`rounded-xl border bg-white overflow-hidden ${isToday ? 'border-amber-400 ring-2 ring-amber-300' : 'border-dd-line'} ${k < today ? 'opacity-75' : ''}`}>
                                <div className={`px-2.5 py-1.5 flex items-center justify-between ${isToday ? 'bg-amber-100' : 'bg-dd-bg/50'} border-b border-dd-line`}>
                                    <span className="font-black text-[13px] text-dd-text">{weekdayShort(k, es)} <span className="font-bold text-dd-text-2">{monthDay(k)}</span>{isToday && <span className="ml-1 text-[10px] text-amber-800">· {tx('today', 'hoy')}</span>}</span>
                                    <span className="text-[10px] font-bold text-dd-text-2 tabular-nums">{total ? `${made}/${total}` : ''}</span>
                                </div>
                                <div className="p-1.5 space-y-1 min-h-[2.75rem]">
                                    {total === 0 && <div className="text-[11px] text-dd-text-2 text-center py-2">—</div>}
                                    {c.prep.map(r => {
                                        const d = r.pick.done[k];
                                        return (
                                            <button key={r.id} type="button" onClick={() => toggleDone(r.id, k)} aria-pressed={!!d}
                                                className={`w-full text-left rounded-lg px-2 py-1.5 border text-[12px] leading-tight ${d ? 'bg-green-50 border-green-300 text-green-900' : 'bg-white border-dd-line text-dd-text'}`}>
                                                <span className={`font-bold ${d ? 'line-through' : ''}`}>{d ? '✓ ' : '☐ '}{es ? r.item.es : r.item.en}</span>
                                                {r.pick.qty && <span className="text-dd-text-2"> · {r.pick.qty}</span>}
                                                {d && <span className="block text-[10px] text-green-800">{stampLine(d.by, d.atISO)}</span>}
                                            </button>
                                        );
                                    })}
                                    {arch.map(r => {
                                        const d = r.pick.done[k];
                                        return (
                                            <div key={r.id} title={tx('Made — already cleared off To prep (in History)', 'Hecho — ya quitado de Por hacer (en el historial)')}
                                                className="w-full rounded-lg px-2 py-1.5 border text-[12px] leading-tight bg-green-50/60 border-green-200 text-green-900/80">
                                                <span className="font-bold line-through">✓ {es ? r.item.es : r.item.en}</span>
                                                {r.pick.qty && <span className="text-dd-text-2"> · {r.pick.qty}</span>}
                                                {d && <span className="block text-[10px] text-green-800">{stampLine(d.by, d.atISO)}</span>}
                                            </div>
                                        );
                                    })}
                                    {c.due.length > 0 && (
                                        <div className="text-[10.5px] font-semibold text-amber-800 px-1 pt-0.5">⏰ {tx('Needed', 'Se necesita')}: {c.due.map(r => (es ? r.item.es : r.item.en)).join(', ')}</div>
                                    )}
                                </div>
                            </div>
                        );
                    })}
                </div>
            </div>
        </div>
    );
}

const PlanLine = memo(function PlanLine({ es, tx, id, item, pick, today, weekKeys, toggleDay, setNeed, setText, unpickItem }) {
    const st = pickStatus(pick, today);
    const ui = STATUS_UI[st];
    const outside = pick.days.filter(d => !weekKeys.includes(d));
    const needOpts = useMemo(() => {
        const opts = openDaysFrom(today, 18);
        if (pick.need && !opts.includes(pick.need)) opts.unshift(pick.need);
        return opts;
    }, [today, pick.need]);
    return (
        <div className={`rounded-xl border bg-white p-2.5 ${st === 'late' || st === 'overdue' ? 'border-red-300' : st === 'done' ? 'border-green-300' : 'border-dd-line'}`}>
            <div className="flex items-start gap-2">
                <div className="flex-1 min-w-0">
                    <div className="font-black text-[14px] text-dd-text leading-tight break-words">{es ? item.es : item.en}</div>
                    <div className="text-[10.5px] text-dd-text-2 mt-0.5">✓ {stampLine(pick.by, pick.atISO)}</div>
                </div>
                {ui && <span className={`shrink-0 text-[10.5px] font-bold px-2 py-0.5 rounded-full ${ui.cls}`}>{es ? ui.es : ui.en}</span>}
                <button type="button" aria-label={tx('Remove from To prep', 'Quitar')} onClick={() => unpickItem(id)} className="shrink-0 w-7 h-7 rounded-full bg-dd-bg text-dd-text-2 font-black text-xs">✕</button>
            </div>

            <div className="flex items-center gap-2 mt-2 flex-wrap">
                <label className="flex items-center gap-1 text-[11px] font-bold text-dd-text-2">
                    {tx('Need by', 'Para')}
                    <select value={pick.need || ''} onChange={e => setNeed(id, e.target.value || null)}
                        className={`text-[13px] font-bold rounded-lg border px-1.5 py-1 ${pick.need ? 'border-amber-400 bg-amber-50 text-amber-950' : 'border-dd-line bg-white text-dd-text'}`}>
                        <option value="">—</option>
                        {needOpts.map(k => <option key={k} value={k}>{relDayLabel(k, today, es)}{k !== today && k !== addDays(today, 1) ? '' : ` (${monthDay(k)})`}</option>)}
                    </select>
                </label>
                <BlurInput value={pick.qty} onCommit={v => setText(id, 'qty', v)} placeholder={item.unit ? tx(`How much (${item.unit})`, `Cuánto (${unitLabel(item.unit, true)})`) : tx('How much', 'Cuánto')}
                    className="flex-1 min-w-[120px] text-base sm:text-[13px] rounded-lg border border-dd-line px-2 py-1" label={tx('Amount', 'Cantidad')} />
            </div>

            <div className="mt-2">
                <div className="text-[10.5px] font-bold text-dd-text-2 mb-1">{tx('Prep day(s)', 'Día(s) de prep')}</div>
                <div className="grid grid-cols-6 gap-1">
                    {weekKeys.map(k => {
                        const on = pick.days.includes(k);
                        const done = !!pick.done[k];
                        const isNeed = pick.need === k;
                        return (
                            <button key={k} type="button" onClick={() => toggleDay(id, k)} aria-pressed={on}
                                aria-label={`${dayLabel(k, es)}${on ? (done ? ' ✓' : ' ●') : ''}`}
                                className={`rounded-lg py-1 border text-center leading-tight ${done ? 'bg-green-600 text-white border-green-700' : on ? 'bg-dd-green text-white border-dd-green' : 'bg-white text-dd-text border-dd-line'} ${k === today ? 'ring-2 ring-amber-300' : ''} ${k < today && !on ? 'opacity-50' : ''}`}>
                                <span className="block text-[11px] font-black">{weekdayShort(k, es)}</span>
                                <span className={`block text-[10px] ${on ? 'text-white/85' : 'text-dd-text-2'}`}>{done ? '✓' : monthDay(k)}</span>
                                {isNeed && <span className={`block text-[9px] font-black ${on ? 'text-amber-200' : 'text-amber-700'}`}>⏰</span>}
                            </button>
                        );
                    })}
                </div>
                {outside.length > 0 && (
                    <div className="text-[10.5px] text-dd-text-2 mt-1">{tx('Also', 'También')}: {outside.map(d => dayLabel(d, es) + (pick.done[d] ? ' ✓' : '')).join(', ')}</div>
                )}
            </div>

            <BlurInput value={pick.note} onCommit={v => setText(id, 'note', v)} placeholder={tx('Note (optional)', 'Nota (opcional)')}
                className="mt-2 w-full text-base sm:text-[12px] rounded-lg border border-dd-line px-2 py-1" label={tx('Note', 'Nota')} />
        </div>
    );
});

// Text field that saves on blur / Enter — one write per edit, not per key.
// Follows the live value until the user starts typing in it.
function BlurInput({ value, onCommit, placeholder, className, label }) {
    const [v, setV] = useState(value || '');
    const focused = useRef(false);
    const dirty = useRef(false);   // only save what THIS person typed — tapping in/out must not write back an old value over a teammate's edit
    useEffect(() => { if (!focused.current) setV(value || ''); }, [value]);
    return (
        <input type="text" value={v} aria-label={label} placeholder={placeholder} className={className} maxLength={200}
            onFocus={() => { focused.current = true; dirty.current = false; }}
            onChange={e => { dirty.current = true; setV(e.target.value); }}
            onBlur={() => { focused.current = false; if (dirty.current) onCommit(v.trim()); else setV(value || ''); dirty.current = false; }}
            onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }} />
    );
}

// ── History — past saves, like the inventory history ────────────────
const KIND_UI = {
    save: { en: 'Saved', es: 'Guardado', cls: 'bg-blue-100 text-blue-800' },
    clear: { en: 'Saved & cleared', es: 'Guardado y limpiado', cls: 'bg-red-100 text-red-800' },
    made: { en: 'Made & cleared', es: 'Hecho y quitado', cls: 'bg-green-100 text-green-800' },
};
function HistoryModal({ es, tx, histCol, today, onClose, onRestore, onPrint }) {
    const [entries, setEntries] = useState(null);
    const [open, setOpen] = useState(null);
    const [busy, setBusy] = useState(null);
    useEffect(() => {
        let alive = true;
        getDocs(query(histCol, orderBy('savedAt', 'desc'), limit(60)))
            .then(snap => { if (alive) setEntries(snap.docs.map(d => ({ id: d.id, ...d.data() }))); })
            .catch(e => { console.warn('[prepPlan] history load failed:', e?.message); if (alive) setEntries([]); });
        return () => { alive = false; };
    }, [histCol]);
    const rowsOf = (e) => Object.entries(e.picks || {}).map(([id, p]) => {
        const it = e.items?.[id] || { en: id, es: id, sec: 'other', unit: '' };
        return { id, item: { id, ...it, order: 0 }, pick: normalizePick(p) };
    }).filter(r => r.pick).sort((a, b) => a.item.en.localeCompare(b.item.en));
    const whenLabel = (iso) => { try { return new Date(iso).toLocaleString(es ? 'es-US' : 'en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }); } catch { return iso; } };
    const putBack = async (e) => {
        if (!window.confirm(tx(`Put back the ${e.count || 0} item(s) from this save? Anything marked right now stays as it is.`, `¿Regresar los ${e.count || 0} de este guardado? Lo marcado ahora se queda igual.`))) return;
        setBusy(e.id);
        await onRestore({ picks: e.picks || {}, items: e.items || {} });
        setBusy(null);
    };
    return (
        <Sheet title={`🕘 ${tx('Prep history', 'Historial de prep')}`} onClose={onClose}>
            {entries === null ? (
                <div className="text-sm text-dd-text-2 py-6 text-center">{tx('Loading…', 'Cargando…')}</div>
            ) : entries.length === 0 ? (
                <div className="text-sm text-dd-text-2 py-6 text-center">{tx('Nothing here yet. When you tap ✓ Clear made on To prep, those items are kept here.', 'Nada aún. Cuando tocas ✓ Quitar hechos en Por hacer, se guardan aquí.')}</div>
            ) : (
                <div className="space-y-2 max-h-[65vh] overflow-y-auto -mx-1 px-1">
                    {entries.map(e => {
                        const k = KIND_UI[e.kind] || KIND_UI.save;
                        const isOpen = open === e.id;
                        const rows = isOpen ? rowsOf(e) : null;
                        return (
                            <div key={e.id} className="rounded-xl border border-dd-line bg-white overflow-hidden">
                                <button type="button" onClick={() => setOpen(isOpen ? null : e.id)} className="w-full text-left px-3 py-2 flex items-center gap-2">
                                    <div className="flex-1 min-w-0">
                                        <div className="text-[13px] font-black text-dd-text">{whenLabel(e.savedAt)}</div>
                                        <div className="text-[11px] text-dd-text-2">{e.savedBy || '—'} · {e.count || 0} {tx('items', 'artículos')}{e.weekKey ? ` · ${tx('week of', 'semana del')} ${monthDay(e.weekKey)}` : ''}</div>
                                    </div>
                                    <span className={`shrink-0 text-[10.5px] font-bold px-2 py-0.5 rounded-full ${k.cls}`}>{es ? k.es : k.en}</span>
                                    <span className="text-dd-text-2 text-xs">{isOpen ? '▾' : '▸'}</span>
                                </button>
                                {isOpen && (
                                    <div className="border-t border-dd-line px-3 py-2">
                                        <ul className="space-y-1 mb-2">
                                            {rows.map(r => (
                                                <li key={r.id} className="text-[12px] text-dd-text">
                                                    <span className="font-bold">{es ? r.item.es : r.item.en}</span>
                                                    {r.pick.qty && <span className="text-dd-text-2"> · {r.pick.qty}</span>}
                                                    {r.pick.need && <span className="text-amber-800"> · ⏰ {dayLabel(r.pick.need, es)}</span>}
                                                    {r.pick.days.length > 0 && <span className="text-dd-text-2"> · {r.pick.days.map(d => weekdayShort(d, es) + (r.pick.done[d] ? ' ✓' : '')).join(', ')}</span>}
                                                </li>
                                            ))}
                                        </ul>
                                        <div className="flex gap-2">
                                            <button type="button" disabled={busy === e.id} onClick={() => putBack(e)} className="text-[12px] font-bold px-3 py-1.5 rounded-lg bg-dd-green text-white disabled:opacity-50">↩ {tx('Put back on To prep', 'Regresar a Por hacer')}</button>
                                            <button type="button" onClick={() => onPrint(rows, whenLabel(e.savedAt))} className="text-[12px] font-bold px-3 py-1.5 rounded-lg bg-white border border-dd-line">🖨 {tx('Print', 'Imprimir')}</button>
                                        </div>
                                    </div>
                                )}
                            </div>
                        );
                    })}
                </div>
            )}
        </Sheet>
    );
}

// ── Modals ───────────────────────────────────────────────────────────
function Sheet({ title, onClose, children }) {
    // Portal to <body>: the Operations glass panels use backdrop-filter, which
    // would make `fixed` position against the panel (off-screen when scrolled).
    return (
        <ModalPortal onBackPress={onClose}>
        <div className="fixed inset-0 z-[60] flex items-end sm:items-center justify-center bg-black/40 p-0 sm:p-4" onClick={onClose}>
            <div role="dialog" aria-label={title} className="w-full sm:max-w-sm bg-white rounded-t-2xl sm:rounded-2xl p-4 max-h-[85vh] overflow-y-auto" onClick={e => e.stopPropagation()}
                style={{ paddingBottom: 'calc(1rem + env(safe-area-inset-bottom,0px))' }}>
                <h3 className="font-black text-base mb-3">{title}</h3>
                {children}
            </div>
        </div>
        </ModalPortal>
    );
}

function ItemFields({ es, tx, en, setEn, esName, setEsName, unit, setUnit, sec, setSec }) {
    const field = 'w-full text-base px-3 py-2 rounded-lg border border-dd-line';
    return (
        <div className="space-y-2">
            <label className="block"><span className="block text-xs font-bold text-dd-text-2 mb-0.5">{tx('Name (English)', 'Nombre')}</span>
                <input value={en} onChange={e => setEn(e.target.value)} className={field} autoFocus /></label>
            <label className="block"><span className="block text-xs font-bold text-dd-text-2 mb-0.5">{tx('Name (Spanish) — optional', 'Nombre en español — opcional (si el de arriba está en inglés)')}</span>
                <input value={esName} onChange={e => setEsName(e.target.value)} className={field} /></label>
            <div className="flex gap-2">
                <label className="block flex-1"><span className="block text-xs font-bold text-dd-text-2 mb-0.5">{tx('Where it goes', 'Dónde va')}</span>
                    <select value={sec} onChange={e => setSec(e.target.value)} className={field}>
                        {PREP_SECTIONS.map(s => <option key={s.key} value={s.key}>{s.icon} {es ? s.es : s.en}</option>)}
                    </select></label>
                <label className="block w-28"><span className="block text-xs font-bold text-dd-text-2 mb-0.5">{tx('Unit', 'Unidad')}</span>
                    <input value={unit} onChange={e => setUnit(e.target.value)} placeholder={tx('pans', 'bandejas')} className={field} /></label>
            </div>
        </div>
    );
}

function AddItemModal({ es, tx, today, initial, onClose, onAdd }) {
    const [en, setEn] = useState(initial.en || '');
    const [need, setNeedDay] = useState(null);
    const days = useMemo(() => openDaysFrom(today, 6), [today]);
    const [esName, setEsName] = useState('');
    const [unit, setUnit] = useState('');
    const [sec, setSec] = useState(initial.sec || 'other');
    return (
        <Sheet title={initial.alsoPick ? tx('Add item to prep', 'Agregar para preparar') : tx('Add a prep item', 'Agregar prep')} onClose={onClose}>
            <ItemFields {...{ es, tx, en, setEn, esName, setEsName, unit, setUnit, sec, setSec }} />
            <div className="mt-3">
                <div className="text-xs font-bold text-dd-text-2 mb-1">{tx('Need it by? (optional — marks it to prep)', '¿Para cuándo? (opcional — lo marca)')}</div>
                <div className="flex flex-wrap gap-1">
                    {days.map(k => (
                        <button key={k} type="button" onClick={() => setNeedDay(need === k ? null : k)} aria-pressed={need === k}
                            className={`px-2.5 py-1.5 rounded-full text-[12px] font-bold border ${need === k ? 'bg-amber-500 text-white border-amber-600' : 'bg-white text-amber-900 border-amber-200'}`}>
                            {k === today ? tx('Today', 'Hoy') : k === addDays(today, 1) ? tx('Tmrw', 'Mañana') : `${weekdayShort(k, es)} ${monthDay(k)}`}
                        </button>
                    ))}
                </div>
            </div>
            <div className="text-[11px] text-dd-text-2 mt-2">{tx('It stays on the list for next time.', 'Se queda en la lista para la próxima.')}</div>
            <div className="flex justify-end gap-2 mt-4">
                <button type="button" onClick={onClose} className="text-sm font-bold px-3 py-2 rounded-lg bg-dd-bg text-dd-text-2">{tx('Cancel', 'Cancelar')}</button>
                <button type="button" disabled={!en.trim()} onClick={() => onAdd({ en, es: esName, unit, sec, need })}
                    className="text-sm font-bold px-4 py-2 rounded-lg bg-dd-green text-white disabled:opacity-40">{tx('Add', 'Agregar')}</button>
            </div>
        </Sheet>
    );
}

function EditItemModal({ es, tx, item, onClose, onSave, onDelete }) {
    const [en, setEn] = useState(item?.en || '');
    const [esName, setEsName] = useState(item?.es || '');
    const [unit, setUnit] = useState(item?.unit || '');
    const [sec, setSec] = useState(item?.sec || 'other');
    useEffect(() => { if (!item) onClose(); }, [item, onClose]);
    if (!item) return null;
    return (
        <Sheet title={tx('Edit prep item', 'Editar prep')} onClose={onClose}>
            <ItemFields {...{ es, tx, en, setEn, esName, setEsName, unit, setUnit, sec, setSec }} />
            {item.by && item.by !== 'system' && <div className="text-[10.5px] text-dd-text-2 mt-2">{tx('Added by', 'Agregado por')} {stampLine(item.by, item.atISO)}</div>}
            <div className="flex items-center justify-between gap-2 mt-4">
                <button type="button" onClick={() => { if (window.confirm(tx(`Delete "${item.en}" from the prep list?`, `¿Eliminar "${item.es}" de la lista?`))) onDelete(); }}
                    className="text-sm font-bold text-red-600 px-1">🗑 {tx('Delete', 'Eliminar')}</button>
                <div className="flex gap-2">
                    <button type="button" onClick={onClose} className="text-sm font-bold px-3 py-2 rounded-lg bg-dd-bg text-dd-text-2">{tx('Cancel', 'Cancelar')}</button>
                    <button type="button" disabled={!en.trim()} onClick={() => onSave({ en: en.trim(), es: esName.trim() || en.trim(), unit, sec })}
                        className="text-sm font-bold px-4 py-2 rounded-lg bg-dd-green text-white disabled:opacity-40">{tx('Save', 'Guardar')}</button>
                </div>
            </div>
        </Sheet>
    );
}

export const __test = { SEED_ITEMS, sectionOf };
