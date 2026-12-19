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
//   Week bar  — on BOTH views (Andrew 2026-12-18): every week has its own
//               list. Pick the week first, then mark. "Move week" sends a list
//               made for the wrong week to the right one; "Clear & save" puts
//               the whole list in History and empties that week.
//   Sides     — every item is front of house or back of house (from its
//               section; one tap flips it, Andrew 2026-12-19). To prep can show
//               All / Front / Back, and then Clear & save, Move week, Set prep
//               days and Clear made only touch the side you're looking at.
//   Print     — All / Front / Back (All unless picked): whole list · to-prep list · week calendar (stamped with the
//               store, date/time and who printed it).
//
// Saves live, field-by-field (see src/data/prepPlan.js), so the whole team can
// work the same list at once — like the inventory count.
import { useState, useEffect, useMemo, useRef, useCallback, useDeferredValue, memo } from 'react';
import { db } from '../firebase';
import { doc, collection, query, orderBy, limit, getDocs, onSnapshot, updateDoc, runTransaction, serverTimestamp, deleteField, waitForPendingWrites, FieldPath } from 'firebase/firestore';
import { watchdogWrite, watchdogTransaction, resilientSnapshot } from '../data/firestoreRevive';
import { LOCATION_LABELS } from '../data/staff';
import { toast } from '../toast';
import { printViaNative } from '../capacitor-bridge';
import ModalPortal from './ModalPortal';
import {
    snapshotPicks, planRestore, weekChipKeys, plannedCountByWeek, archivedMadeRows,
    weeksWithLegacy, planMove, planUndo, unfinishedIds, retargetSnapshot, isMade,
    unitLabel, PREP_SECTIONS, SEED_VERSION, buildSeedItems, seedUpgradeItems, seedUpgradeSides, newItemId, sectionOf,
    chiDayKey, addDays, weekDays, planWeekStart, openDaysFrom, weekdayShort, monthDay, dayLabel, relDayLabel, weekRangeLabel,
    stampLine, normalizeItems, normalizePick, normalizePicks, groupBySection, matchesSearch,
    pickStatus, suggestPrepDay, stableSortPicked, buildWeekCalendar,
    placeItem, sideToStore, sideOfSection, sideLabel, sideShort, onSide, idsOnSide, foldName, SIDES,
    buildFullListHtml, buildPickedHtml, buildCalendarHtml,
} from '../data/prepPlan';

const SEED_ITEMS = buildSeedItems();
const FP = (...parts) => new FieldPath(...parts);

function useToday() {
    const [today, setToday] = useState(() => chiDayKey());
    useEffect(() => {
        const tick = () => setToday(chiDayKey());
        const t = setInterval(tick, 60 * 1000);
        // Waking a sleeping iPad: be on the right day before the first tap.
        const onVis = () => { if (document.visibilityState === 'visible') tick(); };
        document.addEventListener('visibilitychange', onVis);
        return () => { clearInterval(t); document.removeEventListener('visibilitychange', onVis); };
    }, []);
    return today;
}

const WEEK_KEY = 'ddmau:prepPlanner:week';

// Remembered for 30 min since the last use, so leaving the tab mid-list comes
// back to the same week — but never longer, so nobody marks into a forgotten one.
const rememberWeek = (k) => { try { localStorage.setItem(WEEK_KEY, JSON.stringify({ k, t: Date.now() })); } catch { /* ignore */ } };
// Lists older than this are in History; they can be looked at, not marked.
const oldestWeek = () => addDays(planWeekStart(chiDayKey()), -14);
// Marks from an app version that still writes the old single list are left
// where that phone can see them for this long, then moved into their week.
const LEGACY_KEEP_MS = 3 * 86400000;
const legacyExpired = (p) => !(Date.now() - new Date(p?.atISO).getTime() < LEGACY_KEEP_MS);
// Transactions read the server, not taps still queued on this phone — let
// those land first (capped, so a dead connection still gets an answer).
const settleWrites = async () => {
    document.activeElement?.blur?.();   // an amount still being typed counts too
    try { await Promise.race([waitForPendingWrites(db), new Promise(r => setTimeout(r, 5000))]); } catch { /* the transaction reports it */ }
};

// keyed by store: switching stores starts clean, and anything half-typed is
// saved to the store it was typed for.
export default function PrepPlanner(props) {
    return <PrepPlannerStore key={props.storeLocation || ''} {...props} />;
}

function PrepPlannerStore({ language, staffName, storeLocation, staffList }) {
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
    const [weeks, setWeeks] = useState({});      // { mondayKey: { itemId: raw mark } }
    const [legacy, setLegacy] = useState(() => new Set());   // 'week:item' marks still in the old `picks` list
    const [loaded, setLoaded] = useState(false);
    const [last, setLast] = useState(null);      // last change on the list, by anyone
    const seededRef = useRef(new Set());

    // Housekeeping, at most one transaction at a time:
    //  • marks left in the old single `picks` list for a few days (see
    //    LEGACY_KEEP_MS) move into their week. Until then they're shown
    //    merged in, and any edit moves that one item (writeMark);
    //  • lists more than two weeks old go to History on their own, so the doc
    //    stays small even if nobody ever taps "Clear & save".
    const tidyingRef = useRef(false);
    const tidy = (d0) => {
        const cutoff = oldestWeek();
        const needs = (d) => Object.values(d.picks || {}).some(legacyExpired) || Object.keys(d.weeks || {}).some(wk => wk < cutoff);
        if (tidyingRef.current || !needs(d0)) return;
        tidyingRef.current = true;
        watchdogTransaction(runTransaction(db, async (t) => {
            const s = await t.get(ref);
            if (!s.exists()) return;
            const d = s.data() || {};
            if (!needs(d)) return;
            const old = Object.fromEntries(Object.entries(d.picks || {}).filter(([, p]) => legacyExpired(p)));
            const { weeks: all, moved } = weeksWithLegacy(d.weeks, old, chiDayKey());
            const pairs = [];
            for (const id of Object.keys(old)) pairs.push(FP('picks', id), deleteField());
            for (const [wk, id] of moved) if (wk >= cutoff) pairs.push(FP('weeks', wk, id), all[wk][id]);
            for (const wk of Object.keys(all)) {
                if (wk >= cutoff) continue;
                const snap = snapshotPicks(all[wk], d.items);
                if (snap.count) t.set(doc(collection(db, `prepHistory_${loc}`)), { ...snap, kind: 'auto', weekKey: wk, location: loc, savedBy: '', savedAt: new Date().toISOString(), createdAt: serverTimestamp() });
            }
            for (const wk of Object.keys(d.weeks || {})) if (wk && wk < cutoff) pairs.push(FP('weeks', wk), deleteField());
            if (pairs.length) t.update(ref, ...pairs);
        }), undefined, { label: 'prepPlan:tidy' })
            .catch(e => console.warn('[prepPlan] tidy failed:', e?.message))   // next snapshot tries again
            .finally(() => { tidyingRef.current = false; });
    };

    // ── Live sync + one-time seed ───────────────────────────────────
    useEffect(() => {
        if (!ref) return undefined;
        setRawItems({}); setWeeks({}); setLoaded(false);
        // resilientSnapshot: an errored listener is dead forever otherwise —
        // the page would silently stop updating (and taps would act on
        // stale marks).
        const stop = resilientSnapshot('prepPlan', (onHealthy, onError) => onSnapshot(ref, (snap) => {
            onHealthy();
            if (snap.exists()) {
                const d = snap.data() || {};
                setRawItems(d.items && typeof d.items === 'object' ? d.items : {});
                const w = weeksWithLegacy(d.weeks, d.picks, chiDayKey());
                setWeeks(w.weeks);
                setLegacy(new Set(w.moved.map(m => m.join(':'))));
                setLoaded(true);
                // (A change still on its way up has no time yet — keep the line as it was.)
                if (d.updatedBy && typeof d.updatedAt?.toDate === 'function') setLast({ by: d.updatedBy, atISO: d.updatedAt.toDate().toISOString() });
                tidy(d);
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
                        for (const id of seedUpgradeSides(cur.items, cur.seedVersion)) pairs.push(new FieldPath('items', id, 'side'), 'foh');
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
                t.set(ref, { items: SEED_ITEMS, weeks: {}, picks: {}, seedVersion: SEED_VERSION, location: loc, createdAt: serverTimestamp(), updatedAt: serverTimestamp(), updatedBy: staffName || 'system' });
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
    const itemById = useMemo(() => new Map(items.map(i => [i.id, i])), [items]);

    // ── The week being worked on ────────────────────────────────────
    // Plan week = Mon–Sat (closed Sundays; on a Sunday it opens next week).
    const thisWeek = planWeekStart(today);
    const [weekKey, setWeekKeyRaw] = useState(() => {
        const cur = planWeekStart(chiDayKey());
        try {
            const m = JSON.parse(localStorage.getItem(WEEK_KEY) || 'null');
            if (m && m.k > cur && Date.now() - m.t < 30 * 60 * 1000) return m.k;
        } catch { /* ignore */ }
        return cur;
    });
    const setWeekKey = useCallback((k) => {
        setWeekKeyRaw(k);
        rememberWeek(k);
    }, []);
    // When the week rolls over, follow along if it was on the current week —
    // however long the device slept (an iPad asleep Friday → Monday).
    const prevThisWeek = useRef(thisWeek);
    useEffect(() => {
        const prev = prevThisWeek.current;
        prevThisWeek.current = thisWeek;
        if (prev !== thisWeek) setWeekKeyRaw(k => (k >= prev && k < thisWeek ? thisWeek : k));
    }, [thisWeek]);
    const weekKeys = useMemo(() => weekDays(weekKey), [weekKey]);
    const weekName = useCallback((k) => k === thisWeek ? tx('This week', 'Esta semana') : k === addDays(thisWeek, 7) ? tx('Next week', 'Próxima semana')
        : k === addDays(thisWeek, -7) ? tx('Last week', 'Semana pasada') : tx(`Week of ${monthDay(k)}`, `Semana del ${monthDay(k)}`), [thisWeek, tx]);

    // Every mark on every week's list. The calendar needs them all (next
    // week's list is often prepped this Saturday).
    const allRows = useMemo(() => {
        const out = [];
        for (const [wk, m] of Object.entries(weeks)) for (const [id, p] of Object.entries(normalizePicks(m))) {
            if (!itemById.has(id)) continue;
            const ck = wk + ':' + id, key = JSON.stringify(p), prev = pickCache.current.get(ck);
            let pick = p;
            if (prev && prev.key === key) pick = prev.v; else pickCache.current.set(ck, { key, v: p });
            out.push({ id, wk, item: itemById.get(id), pick });
        }
        return out;
    }, [weeks, itemById]);
    const pickedRows = useMemo(() => allRows.filter(r => r.wk === weekKey), [allRows, weekKey]);
    const picks = useMemo(() => Object.fromEntries(pickedRows.map(r => [r.id, r.pick])), [pickedRows]);
    const perWeek = useMemo(() => plannedCountByWeek(allRows), [allRows]);
    // Newest past week that still has something not made, for each side.
    const leftover = useMemo(() => Object.fromEntries(['all', ...SIDES].map(sd => {
        const has = (id) => itemById.has(id) && (sd === 'all' || itemById.get(id).side === sd);
        const wk = Object.keys(weeks).filter(k => k < thisWeek).sort().reverse().find(k => unfinishedIds(weeks[k], has).length);
        return [sd, wk ? { wk, ids: unfinishedIds(weeks[wk], has) } : null];
    })), [weeks, thisWeek, itemById]);

    // ── Writes — field-level, so teammates never overwrite each other ──
    const write = useCallback((label, ...pairs) => {
        if (!ref || pairs.length < 2) return Promise.resolve();
        rememberWeek(live.current.weekKey);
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
    live.current = { weeks, legacy, itemById, items, weekKey };
    const rawOf = (wk, id) => live.current.weeks[wk]?.[id];
    const pickOf = (wk, id) => normalizePick(rawOf(wk, id));
    const nowISO = () => new Date().toISOString();
    const P = (wk, id, ...rest) => FP('weeks', wk, id, ...rest);
    // Every handler takes the WEEK it was drawn for, so a late save (typing an
    // amount, then tapping another week) still lands on the right list.
    // Change fields of one mark: [[...path, value], …] (undefined = delete).
    // Field-level, so teammates on other fields never collide — except a mark
    // still in the old single list, which moves to its week whole, with the
    // change applied, in one write (else the old copy would show through).
    const writeMark = useCallback((label, wk, id, ...fields) => {
        if (!live.current.legacy.has(`${wk}:${id}`)) {
            return write(label, ...fields.flatMap(f => [P(wk, id, ...f.slice(0, -1)), f.at(-1) === undefined ? deleteField() : f.at(-1)]));
        }
        const m = JSON.parse(JSON.stringify(rawOf(wk, id) || {}));
        for (const f of fields) {
            const path = f.slice(0, -2), key = f.at(-2), v = f.at(-1);
            const o = path.reduce((a, k) => (a[k] ||= {}), m);
            if (v === undefined) delete o[key]; else o[key] = v;
        }
        return write(label, P(wk, id), m, FP('picks', id), deleteField());
    }, [write]);
    const removeMark = useCallback((label, wk, id) => write(label, P(wk, id), deleteField(),
        ...(live.current.legacy.has(`${wk}:${id}`) ? [FP('picks', id), deleteField()] : [])), [write]);
    const tooOld = (wk) => {
        if (wk >= oldestWeek()) return false;
        toast(tx('That week is over — its list is in History', 'Esa semana ya pasó — su lista está en el historial'));
        return true;
    };
    // A pick writes only its own stamp fields (+ need if given) — never the
    // whole object — so a queued offline tap can't wipe a plan a teammate set
    // on the same item meanwhile. A cleared pick is deleted whole, so a fresh
    // pick still starts empty — and if a teammate's late write left a nameless
    // scrap behind, the fresh mark replaces it instead of inheriting its days.
    const pickItem = useCallback((wk, id, extra = {}) => {
        if (tooOld(wk)) return null;
        const stamp = { by: staffName || '', atISO: nowISO(), ...(extra.need ? { need: extra.need } : {}) };
        if (rawOf(wk, id) && !pickOf(wk, id)) return write('pick', P(wk, id), stamp);
        return writeMark('pick', wk, id, ...Object.entries(stamp));
    }, [write, writeMark, staffName, tx]);
    const unpickItem = useCallback((wk, id) => {
        const prev = rawOf(wk, id);
        const it = live.current.itemById.get(id);
        // Somebody else put it on the list? Ask, so a stray tap while two
        // people work the list can't take off what they need.
        const who = pickOf(wk, id)?.by;
        if (who && who !== staffName && !window.confirm(tx(`${who} put ${it?.en} on the list. Take it off?`, `${who} puso ${it?.es} en la lista. ¿Quitarlo?`))) return;
        // Something already made on it? Keep that record in History.
        if (Object.keys(pickOf(wk, id)?.done || {}).length) { archiveRef.current(wk, id); return; }
        removeMark('unpick', wk, id);
        if (prev) {
            toast(`${tx('Removed', 'Quitado')}: ${it ? (es ? it.es : it.en) : ''}`, {
                actionLabel: tx('Undo', 'Deshacer'),
                // Only restore if nobody re-marked it meanwhile (else we'd
                // overwrite their fresh mark with the old copy).
                onAction: () => { if (!rawOf(wk, id)) write('undo-unpick', P(wk, id), prev); },
                duration: 5000,
            });
        }
    }, [write, removeMark, tx, es, staffName]);
    const togglePick = useCallback((wk, id) => {
        const p = pickOf(wk, id);
        if (!p) return pickItem(wk, id);
        if (isMade(p)) return againRef.current(wk, id);
        return unpickItem(wk, id);
    }, [unpickItem, pickItem]);
    const setNeed = useCallback((wk, id, key) => { if (pickOf(wk, id)) writeMark('need', wk, id, ['need', key || null]); }, [writeMark]);
    // Un-making what SOMEONE ELSE marked made asks first: when two people tap the
    // same item at once, the second tap would otherwise silently undo the first.
    const okToUnmake = (p, key) => {
        const who = p.done[key]?.by;
        return !who || who === staffName || window.confirm(tx(`${who} marked this made. Mark it NOT made?`, `${who} lo marcó como hecho. ¿Marcarlo como NO hecho?`));
    };
    const toggleDay = useCallback((wk, id, key) => {
        const p = pickOf(wk, id); if (!p) return;
        // A day already marked MADE: tapping it un-makes it (same as the
        // calendar) instead of silently erasing who made it.
        if (p.done[key]) { if (okToUnmake(p, key)) writeMark('undone', wk, id, ['done', key, undefined]); return; }
        if (p.days.includes(key)) writeMark('day-off', wk, id, ['days', key, undefined], ['done', key, undefined]);
        else writeMark('day-on', wk, id, ['days', key, true]);
    }, [writeMark, staffName, tx]);
    const toggleDone = useCallback((wk, id, key) => {
        const p = pickOf(wk, id); if (!p) return;
        if (p.done[key]) { if (okToUnmake(p, key)) writeMark('undone', wk, id, ['done', key, undefined]); }
        else writeMark('done', wk, id, ['done', key, { by: staffName || '', atISO: nowISO() }], ['days', key, true]);
    }, [writeMark, staffName, tx]);
    const setText = useCallback((wk, id, field, value) => {
        const p = pickOf(wk, id); if (!p) return;
        const v = String(value || '').slice(0, 200);
        if ((p[field] || '') === v) return;
        writeMark(field, wk, id, [field, v]);
    }, [writeMark]);
    const fillDays = useCallback((rows) => Promise.all(rows.map(r => writeMark('fill-days', r.wk, r.id, ['days', suggestPrepDay(r.pick.need, today), true]))), [writeMark, today]);
    const addItem = ({ en, es: esName, sec, side, unit, need }, alsoPickIn) => {
        if ((alsoPickIn || need) && tooOld(weekKey)) return null;
        const alsoPick = alsoPickIn || !!need;   // a need-by day means "we need this" → mark it
        const name = String(en || '').trim();
        if (!name) return null;
        const dupe = items.find(i => foldName(i.en) === foldName(name)) || items.find(i => foldName(i.es) === foldName(name));
        if (dupe) {
            toast(tx(`"${dupe.en}" is already on the list (${sideLabel(dupe.side)})`, `"${dupe.es}" ya está en la lista (${sideLabel(dupe.side, true)})`));
            if (alsoPick && !picks[dupe.id]) pickItem(weekKey, dupe.id, need ? { need } : {});
            else if (need && picks[dupe.id]) setNeed(weekKey, dupe.id, need);
            return dupe.id;
        }
        const id = newItemId();
        const order = Math.max(-1, ...items.filter(i => i.sec === placeItem(sec, side).sec).map(i => i.order)) + 1;
        const item = { en: name, es: String(esName || '').trim() || name, sec: sec || 'other', unit: String(unit || '').trim(), order, by: staffName || '', atISO: nowISO(), ...(side ? { side } : {}) };
        const pairs = [FP('items', id), item];
        if (alsoPick) pairs.push(P(weekKey, id), { by: staffName || '', atISO: nowISO(), need: need || null });
        write('add-item', ...pairs);
        toast(tx(`Added "${name}"`, `Agregado "${item.es}"`));
        return id;
    };
    const saveItem = (id, patch) => {
        if (!live.current.itemById.has(id)) { toast(tx('That item was just deleted by someone else', 'Alguien acaba de borrar ese artículo')); return; }
        const pairs = [];
        // Only what was really changed in the box — a teammate may have
        // edited the rest while it was open.
        for (const k of ['en', 'es', 'unit', 'sec']) if (patch[k] != null) pairs.push(FP('items', id, k), String(patch[k]).trim());
        if (patch.side !== undefined) pairs.push(FP('items', id, 'side'), patch.side || deleteField());
        if (pairs.length) write('edit-item', ...pairs);
    };
    // Flip an item between front and back of house. Writes one field; its
    // section, marks and history stay as they are, so flipping back undoes it.
    const setSide = useCallback((id, side) => {
        const it = live.current.itemById.get(id);
        if (!it || it.side === side) return;
        const put = (x) => write('side', FP('items', id, 'side'), sideToStore(it.home, x) || deleteField());
        put(side);
        toast(tx(`${it.en} is now ${sideLabel(side)}`, `${it.es} ahora es de ${sideLabel(side, true)}`), {
            actionLabel: tx('Undo', 'Deshacer'), duration: 6000,
            onAction: () => { if (live.current.itemById.get(id)?.side === side) put(it.side); },
        });
    }, [write, tx]);
    const deleteItem = (id) => {
        const pairs = [FP('items', id), deleteField()];
        for (const [wk, m] of Object.entries(live.current.weeks)) if (m[id]) pairs.push(P(wk, id), deleteField());
        if ([...live.current.legacy].some(k => k.endsWith(':' + id))) pairs.push(FP('picks', id), deleteField());
        return write('delete-item', ...pairs);
    };

    // ── History: Clear & save / Clear made / Put back ────────
    // One transaction each, reading the LIVE doc, so what's archived is
    // exactly what's cleared (a teammate's mark made a second earlier is
    // in the history, never silently lost).
    const histCol = useMemo(() => (loc ? collection(db, `prepHistory_${loc}`) : null), [loc]);
    const saveToHistory = useCallback(async ({ kind, clear = false, onlyIds: wanted = null, onlyMade = false, side = 'all', weekKey: wk }) => {
        if (!ref || !histCol) return null;
        const hRef = doc(histCol);
        await settleWrites();
        try {
            return await watchdogTransaction(runTransaction(db, async (t) => {
                const s = await t.get(ref);
                if (!s.exists()) return { empty: true };
                const d = s.data() || {};
                const { weeks: all, moved } = weeksWithLegacy(d.weeks, d.picks, chiDayKey());
                // One side only: worked out from the live items, so a mark a
                // teammate just made on this side is saved too and the other
                // side's list is never touched.
                const onlyIds = wanted || idsOnSide(d.items, side);
                // "Clear made": re-check here — a teammate may have un-made one
                // or added a day while the question was on screen.
                const ids = onlyMade ? onlyIds.filter(id => isMade(normalizePick(all[wk]?.[id]))) : onlyIds;
                const snap = snapshotPicks(all[wk], d.items, ids);
                if (!snap.count) return { empty: true };
                t.set(hRef, { ...snap, kind, side, weekKey: wk, location: loc, savedBy: staffName || '', savedAt: new Date().toISOString(), createdAt: serverTimestamp() });
                if (clear) {
                    const pairs = [];
                    if (!onlyIds) pairs.push(FP('weeks', wk), deleteField());
                    else for (const id of Object.keys(snap.picks)) pairs.push(P(wk, id), deleteField());
                    for (const [mw, id] of moved) if (mw === wk && (!onlyIds || snap.picks[id])) pairs.push(FP('picks', id), deleteField());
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
    const restoreSnapshot = useCallback(async (snap, wk) => {
        if (!ref || tooOld(wk)) return 0;
        await settleWrites();
        try {
            const n = await watchdogTransaction(runTransaction(db, async (t) => {
                const s = await t.get(ref);
                if (!s.exists()) return 0;
                const d = s.data() || {};
                const plan = planRestore(snap, d.items, weeksWithLegacy(d.weeks, d.picks, chiDayKey()).weeks[wk]);
                const pairs = [];
                for (const [id, it] of Object.entries(plan.items)) pairs.push(new FieldPath('items', id), it);
                for (const [id, p] of Object.entries(plan.picks)) pairs.push(P(wk, id), p);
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
    const saveAndClear = async ({ ids = null, wk, kind, ask, onlyMade = false, quiet = false, side = 'all' }) => {
        if (ask && !window.confirm(ask)) return false;
        const res = await saveToHistory({ kind, clear: true, onlyIds: ids, onlyMade, side, weekKey: wk });
        if (!res) return false;
        if (res.empty) { toast(tx('Nothing to clear — someone already did, or it changed', 'Nada que limpiar — alguien ya lo hizo, o cambió')); return false; }
        if (quiet) return true;
        toast(kind === 'made' ? tx(`Cleared ${res.snap.count} made`, `${res.snap.count} quitados`) : tx(`Saved ${res.snap.count} to History and cleared the list`, `${res.snap.count} guardado(s) en el historial y lista limpia`), {
            actionLabel: tx('Undo', 'Deshacer'), onAction: () => restoreSnapshot(res.snap, wk), duration: 8000,
        });
        return true;
    };
    // Taking off something with made days on it: History keeps who made it.
    const archiveRef = useRef(); archiveRef.current = (wk, id) => saveAndClear({ ids: [id], wk, kind: 'made' });
    // Tapping an item that's already made this week: it's low again.
    const againRef = useRef(); againRef.current = async (wk, id) => {
        const p = pickOf(wk, id), it = live.current.itemById.get(id), d = p.days[p.days.length - 1];
        if (!window.confirm(tx(`${it?.en} was made ${dayLabel(d)}. Put it on the list again?`, `${it?.es} se hizo el ${dayLabel(d, true)}. ¿Ponerlo otra vez en la lista?`))) return;
        if (await saveAndClear({ ids: [id], wk, kind: 'made', quiet: true })) write('pick-again', P(wk, id), { by: staffName || '', atISO: nowISO() });
    };
    const clearMade = (ids, wk) => ids.length && saveAndClear({ ids, wk, kind: 'made', onlyMade: true,
        ask: tx(`Take the ${ids.length} finished item(s) off To prep? (They go to history.)`, `¿Quitar ${ids.length} terminado(s) de Por hacer? (Van al historial.)`) });
    const clearList = (wk, side = 'all') => {
        const on = allRows.filter(r => r.wk === wk), f = onSide(on, 'foh').length, b = on.length - f;
        const n = side === 'foh' ? f : side === 'boh' ? b : on.length, other = side === 'foh' ? 'boh' : 'foh';
        const tail = side !== 'all' ? tx(` ${sideLabel(other)}’s list stays as it is.`, ` La lista de ${sideLabel(other, true)} se queda igual.`)
            : f && b ? tx(` That’s both sides: ${b} back of house and ${f} front of house.`, ` Son los dos lados: ${b} de cocina y ${f} del frente.`) : '';
        const whose = side === 'all' ? ['', ''] : [` ${sideLabel(side)}`, ` de ${sideLabel(side, true)}`];
        return saveAndClear({ wk, kind: 'clear', side,
            ask: tx(`Save ${weekName(wk)}'s${whose[0]} list (${weekRangeLabel(wk)}, ${n} items) to History and clear it?${tail}`, `¿Guardar la lista${whose[1]} de ${weekName(wk)} (${weekRangeLabel(wk, true)}, ${n}) en el historial y limpiarla?${tail}`) });
    };

    // ── Move a list (or one item) to another week ───────────────────
    const [moving, setMoving] = useState(null);   // { wk, ids: null | [id], side }
    const applyChanges = (label, plan) => settleWrites().then(() => watchdogTransaction(runTransaction(db, async (t) => {
        const s = await t.get(ref);
        if (!s.exists()) return null;
        const d = s.data() || {};
        const { weeks: all, moved } = weeksWithLegacy(d.weeks, d.picks, chiDayKey());
        const changes = plan(all, d.items);
        if (!changes.length) return [];
        const pairs = [], touched = new Set(changes.map(c => `${c.wk}:${c.id}`));
        for (const c of changes) pairs.push(P(c.wk, c.id), c.after == null ? deleteField() : c.after);
        for (const [mw, id] of moved) if (touched.has(`${mw}:${id}`)) pairs.push(FP('picks', id), deleteField());
        t.update(ref, ...pairs, 'updatedAt', serverTimestamp(), 'updatedBy', staffName || '');
        return changes;
    }), undefined, { label: 'prepPlan:' + label })).catch(e => {
        console.warn('[prepPlan] move failed:', e?.message);
        toast(tx('Could not move it — check the connection and try again', 'No se pudo mover — revisa la conexión'), { kind: 'error' });
        return null;
    });
    const moveList = async (from, to, ids = null, side = 'all') => {
        setMoving(null);
        const changes = await applyChanges('move', (w, its) => planMove(w, from, to, today, ids || idsOnSide(its, side)).changes);
        if (!changes) return;
        const n = changes.length / 2;
        if (!n) { toast(tx('Nothing to move', 'Nada que mover')); return; }
        if (!ids) setWeekKey(to);   // a list moved → go with it
        toast(tx(`Moved ${n} item(s) to ${weekName(to)}`, `${n} movido(s) a ${weekName(to)}`), {
            actionLabel: tx('Undo', 'Deshacer'), duration: 8000,
            onAction: async () => {
                const back = await applyChanges('undo-move', (w) => planUndo(w, changes));
                if (back && !ids) setWeekKey(from);
                if (back && back.length < changes.length) toast(tx('Some items changed since, so they stayed where they are', 'Algunos cambiaron después y se quedaron donde están'));
            },
        });
    };
    const [historyOpen, setHistoryOpen] = useState(false);

    // ── View state ──────────────────────────────────────────────────
    const VIEW_KEY = 'ddmau:prepPlanner:view';
    const [view, setView] = useState(() => { try { return localStorage.getItem(VIEW_KEY) === 'plan' ? 'plan' : 'list'; } catch { return 'list'; } });
    useEffect(() => { try { localStorage.setItem(VIEW_KEY, view); } catch { /* ignore */ } }, [view]);
    // To prep: All / Front / Back. Remembered for this person on this device —
    // the next person on a shared iPad starts on All, so nobody misses half
    // the list because of what someone else was looking at.
    const SIDE_KEY = 'ddmau:prepPlanner:side';
    const [side, setSideRaw] = useState(() => { try { const m = JSON.parse(localStorage.getItem(SIDE_KEY) || 'null'); return m && m.who === staffName && SIDES.includes(m.side) ? m.side : 'all'; } catch { return 'all'; } });
    const pickSideView = (x) => { setSideRaw(x); try { localStorage.setItem(SIDE_KEY, JSON.stringify({ who: staffName, side: x })); } catch { /* ignore */ } };
    const scope = view === 'plan' ? side : 'all';   // what the list actions act on
    const [search, setSearch] = useState('');
    const searchQ = useDeferredValue(search);   // typing stays instant; the list filters right after
    const [folded, setFolded] = useState({});
    const [editMode, setEditMode] = useState(false);
    const [editing, setEditing] = useState(null);       // item being edited
    const [adding, setAdding] = useState(null);         // { sec, en, alsoPick }
    const [printOpen, setPrintOpen] = useState(false);
    const filtered = useMemo(() => items.filter(i => matchesSearch(i, searchQ)), [items, searchQ]);
    const groups = useMemo(() => groupBySection(filtered, { showEmpty: !searchQ.trim() }), [filtered, searchQ]);

    // Made-and-cleared items from History, so past weeks on the calendar
    // still show what got made (scroll back = history). Live while To prep is
    // open: when a teammate clears made items, they stay on this calendar too.
    const [archived, setArchived] = useState(null);
    const wantArchived = view === 'plan' || printOpen;
    useEffect(() => {
        if (!wantArchived || !histCol) return undefined;
        return resilientSnapshot('prepHistory', (onHealthy, onError) => onSnapshot(query(histCol, orderBy('savedAt', 'desc'), limit(60)),
            (snap) => { onHealthy(); setArchived(snap.docs.map(d => ({ id: d.id, ...d.data() }))); }, onError));
    }, [wantArchived, histCol]);
    const archivedRows = useMemo(() => archivedMadeRows(archived || [], allRows), [archived, allRows]);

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
    const printWeekLabel = weekRangeLabel(weekKey, es);
    const sheetName = (n, sd) => n + (sd === 'all' ? '' : sd === 'foh' ? ' - Front of House' : ' - Back of House');
    const printFull = (sd) => doPrint(buildFullListHtml({ items, picks, ...printArgs, side: sd, weekLabel: printWeekLabel }), sheetName('DD Mau Prep List', sd));
    const printPicked = (sd) => {
        if (!onSide(pickedRows, sd).length) { toast(tx('Nothing picked to prep yet.', 'No hay nada marcado.')); return; }
        doPrint(buildPickedHtml({ rows: pickedRows, ...printArgs, side: sd, weekLabel: printWeekLabel }), sheetName('DD Mau To Prep', sd));
    };
    const printWeek = (sd) => doPrint(buildCalendarHtml({ rows: [...allRows, ...archivedRows], weekKeys: calendarDays(onSide(pickedRows, sd), weekKeys), ...printArgs, side: sd, portraitGrid: !!window?.Capacitor?.isNativePlatform?.() }), sheetName('DD Mau Prep Week', sd));

    const moveOne = useCallback((wk, id) => setMoving({ wk, ids: [id] }), []);

    if (!loc) return <div className="text-sm text-dd-text-2 p-4">{tx('Pick a store first.', 'Elige una tienda primero.')}</div>;

    const nPicked = pickedRows.length;
    const nSide = { all: nPicked, foh: onSide(pickedRows, 'foh').length, boh: onSide(pickedRows, 'boh').length };
    const nScope = nSide[scope];
    const addSec = view === 'plan' && side !== 'all' ? (side === 'foh' ? 'foh' : 'other') : defaultSec;
    const left = leftover[scope];

    return (
        <div className="pb-2">
            {/* View switch */}
            <div className="flex rounded-xl border border-dd-line overflow-hidden text-[14px] font-black mb-2 sm:max-w-md" role="tablist">
                <button type="button" role="tab" aria-selected={view === 'list'} onClick={() => setView('list')}
                    className={`flex-1 px-3 py-2.5 ${view === 'list' ? 'bg-dd-green text-white' : 'bg-white text-dd-text-2'}`}>
                    📋 {tx('All prep', 'Todo')} <span className="opacity-80 font-bold tabular-nums">{items.length}</span>
                </button>
                <button type="button" role="tab" aria-selected={view === 'plan'} onClick={() => setView('plan')}
                    className={`flex-1 px-3 py-2.5 border-l border-dd-line ${view === 'plan' ? 'bg-dd-green text-white' : 'bg-white text-dd-text-2'}`}>
                    ✅ {tx('To prep', 'Por hacer')} <span className={`ml-0.5 px-1.5 rounded-full tabular-nums ${nPicked ? (view === 'plan' ? 'bg-white/25' : 'bg-amber-200 text-amber-900') : ''}`}>{nPicked}</span>
                </button>
            </div>

            <WeekBar {...{ es, tx, today, thisWeek, weekKey, setWeekKey, weekName, perWeek }} />

            {view === 'plan' && (
                <SideSwitch {...{ es, side, counts: nSide, onPick: pickSideView }} className="mt-2" label={tx('Show', 'Mostrar')} />
            )}

            {/* Whole-list actions — same four on both views. On To prep they act on the side being shown. */}
            <div className="grid grid-cols-4 gap-1.5 my-2 sm:flex">
                <ListAction icon="💾" label={tx('Clear & save', 'Guardar y limpiar') + (scope === 'all' ? '' : ` · ${sideShort(scope, es)}`)} disabled={!nScope} onClick={() => clearList(weekKey, scope)} />
                <ListAction icon="⇄" label={tx('Move week', 'Cambiar semana') + (scope === 'all' ? '' : ` · ${sideShort(scope, es)}`)} disabled={!nScope} onClick={() => setMoving({ wk: weekKey, ids: null, side: scope })} />
                <ListAction icon="🕘" label={tx('History', 'Historial')} onClick={() => setHistoryOpen(true)} />
                <ListAction icon="🖨" label={tx('Print', 'Imprimir')} onClick={() => setPrintOpen(true)} />
            </div>

            {/* Everyone works this one list at the same time — say so, and who touched it last. */}
            <div className="text-[11px] font-semibold text-dd-text-2 mb-2 min-h-[1rem]">{tx('One list for everyone — changes show right away.', 'Una lista para todos — los cambios se ven al momento.')}{last && ` ${tx('Last change', 'Último cambio')}: ${stampLine(last.by, last.atISO)}`}</div>
            {loaded && weekKey < thisWeek && (
                <div className="mb-2 rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 flex items-center gap-2 text-[12.5px] font-bold text-amber-900">
                    <span className="flex-1">{tx('You’re looking at a past week.', 'Estás viendo una semana pasada.')}</span>
                    <button type="button" onClick={() => setWeekKey(thisWeek)} className="shrink-0 px-3 py-1.5 rounded-lg bg-amber-400 text-amber-950">{tx('Go to this week', 'Ir a esta semana')}</button>
                </div>
            )}
            {loaded && weekKey === thisWeek && left && (
                <div className="mb-2 rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 text-[12.5px] text-amber-950">
                    <div className="font-bold">{tx(`${left.ids.length}${scope === 'all' ? '' : ` ${sideLabel(scope)}`} item(s) not made from the week of ${monthDay(left.wk)}`, `${left.ids.length}${scope === 'all' ? '' : ` de ${sideLabel(scope, true)}`} sin hacer de la semana del ${monthDay(left.wk)}`)}</div>
                    <div className="flex flex-wrap gap-1.5 mt-1.5">
                        <button type="button" onClick={() => moveList(left.wk, thisWeek, null, scope)} className="px-3 py-1.5 rounded-lg bg-amber-400 font-black">{tx('Add to this week', 'Pasar a esta semana')}</button>
                        <button type="button" onClick={() => clearList(left.wk, scope)} className="px-3 py-1.5 rounded-lg bg-white border border-amber-300 font-bold">{tx('Not needed — save to History', 'No hace falta — guardar en historial')}</button>
                    </div>
                </div>
            )}

            {!loaded ? (
                <div className="rounded-xl border border-dd-line bg-white p-6 text-center text-sm text-dd-text-2">{tx('Loading the prep list…', 'Cargando la lista…')}</div>
            ) : view === 'list' ? (
                <ListView {...{ es, tx, groups, picks, today, weekKey, thisWeek, weekName, folded, setFolded, search, setSearch, editMode, setEditMode, canEdit,
                    togglePick, setNeed, setSide, setEditing, setAdding, nPicked, defaultSec, goPlan: () => setView('plan') }} />
            ) : (
                <PlanView {...{ es, tx, rows: pickedRows, allRows, side, setSideView: pickSideView, setSide, nSide, today, thisWeek, weekKey, setWeekKey, weekKeys, weekName, toggleDay, toggleDone, setNeed, setText,
                    unpickItem, fillDays, setAdding, defaultSec: addSec, goList: () => setView('list'), clearMade, archivedRows, onMove: moveOne }} />
            )}

            {historyOpen && (
                <HistoryModal {...{ es, tx, histCol, weekKey, weekName, onClose: () => setHistoryOpen(false),
                    onRestore: (e) => restoreSnapshot(retargetSnapshot({ picks: e.picks || {}, items: e.items || {} }, e.weekKey, weekKey, today, { by: staffName || '', atISO: nowISO() }), weekKey),
                    onPrint: (rows, when, wk) => doPrint(buildPickedHtml({ rows, ...printArgs, title: when, side: 'all', weekLabel: wk ? weekRangeLabel(wk, es) : '' }), 'DD Mau Prep History') }} />
            )}
            {printOpen && (
                <PrintSheet {...{ es, tx, nSide, title: `🖨 ${tx('Print', 'Imprimir')} · ${weekName(weekKey)} (${weekRangeLabel(weekKey, es)})`, onClose: () => setPrintOpen(false), printFull, printPicked, printWeek }} />
            )}
            {moving && (
                <MoveSheet {...{ es, tx, moving, thisWeek, weekName, perWeek, rows: allRows.filter(r => r.wk === moving.wk && (!moving.ids || moving.ids.includes(r.id)) && (moving.ids || moving.side === 'all' || r.item.side === moving.side)), today }}
                    onClose={() => setMoving(null)} onPick={(to) => moveList(moving.wk, to, moving.ids, moving.side)} />
            )}
            {adding && (
                <AddItemModal es={es} tx={tx} today={today} weekKey={weekKey} weekName={weekName} initial={adding} onClose={() => setAdding(null)}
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

// Days to choose from for a week's list: its open days still ahead, then on
// into the next week.
const daysForWeek = (weekKey, today, n) => openDaysFrom(weekKey > today ? weekKey : today, n);
// Mon–Sat, plus the Saturday before when something on the list is prepped then.
const calendarDays = (rows, weekKeys) => {
    const sat = addDays(weekKeys[0], -2);
    return rows.some(r => r.pick.days.includes(sat)) ? [sat, ...weekKeys] : weekKeys;
};

function ListAction({ icon, label, onClick, disabled }) {
    return (
        <button type="button" onClick={onClick} disabled={disabled}
            className="min-h-[48px] sm:min-h-0 rounded-xl border border-dd-line bg-white px-1 py-1.5 sm:px-3 sm:py-2 text-dd-text font-bold leading-tight active:scale-95 disabled:opacity-40 flex flex-col sm:flex-row items-center justify-center sm:gap-1.5">
            <span className="text-[15px] leading-none mb-0.5 sm:mb-0" aria-hidden="true">{icon}</span><span className="text-[11px] sm:text-[12.5px]">{label}</span>
        </button>
    );
}

// All / Front of House / Back of House.
function SideSwitch({ es, side, counts, onPick, label, className = '' }) {
    return (
        <div role="radiogroup" aria-label={label} className={`flex rounded-xl border border-dd-line overflow-hidden text-[13px] font-bold sm:max-w-md ${className}`}>
            {['all', 'foh', 'boh'].map((k, i) => {
                const on = side === k;
                return (
                    <button key={k} type="button" role="radio" aria-checked={on} onClick={() => onPick(k)}
                        className={`${k === 'all' ? 'flex-[0.6]' : 'flex-1'} min-h-[42px] px-1 leading-tight ${i ? 'border-l border-dd-line' : ''} ${on ? 'bg-dd-green text-white' : 'bg-white text-dd-text'}`}>
                        {sideLabel(k, es)} {counts && <span className={`tabular-nums ${on ? 'opacity-85' : 'text-dd-text-2'}`}>{counts[k]}</span>}
                    </button>
                );
            })}
        </div>
    );
}

// One tap flips an item between front and back of house.
function SideFlip({ es, tx, item, onFlip, className = '' }) {
    const to = item.side === 'foh' ? 'boh' : 'foh', name = es ? item.es : item.en;
    return (
        <button type="button" onClick={() => onFlip(item.id, to)} aria-label={tx(`${name} is ${sideLabel(item.side)} — switch to ${sideLabel(to)}`, `${name} es de ${sideLabel(item.side, true)} — cambiar a ${sideLabel(to, true)}`)}
            className={`rounded-full border font-black whitespace-nowrap ${item.side === 'foh' ? 'bg-blue-50 text-blue-800 border-blue-300' : 'bg-orange-50 text-orange-900 border-orange-300'} ${className}`}>
            {sideShort(item.side, es)} <span aria-hidden="true">⇄</span>
        </button>
    );
}

function PrintSheet({ es, tx, title, nSide, onClose, printFull, printPicked, printWeek }) {
    const [sd, setSd] = useState('all');   // always starts on All
    return (
        <Sheet title={title} onClose={onClose} tx={tx}>
            <SideSwitch {...{ es, side: sd, onPick: setSd }} className="mb-3" label={tx('Who is it for?', '¿Para quién?')} />
            <div className="space-y-2">
                <SheetChoice onClick={() => printFull(sd)} title={`📋 ${tx('Whole prep list', 'Toda la lista')}`} sub={tx('Every item, with the marked ones shaded', 'Todo, con lo marcado sombreado')} />
                <SheetChoice onClick={() => printPicked(sd)} disabled={!nSide[sd]} title={`✅ ${tx('To-prep list', 'Lista por hacer')} (${nSide[sd]})`} sub={tx('Only what’s marked for this list', 'Solo lo marcado en esta lista')} />
                <SheetChoice onClick={() => printWeek(sd)} title={`📅 ${tx('Week calendar', 'Calendario')}`} sub={tx('What gets prepped each day', 'Qué se prepara cada día')} />
            </div>
        </Sheet>
    );
}

// Week bar — the same on All prep and To prep: which week's list this is,
// ‹ › to step, and a strip to scroll ahead (number = items on that list).
function WeekBar({ es, tx, today, thisWeek, weekKey, setWeekKey, weekName, perWeek }) {
    const chips = useMemo(() => weekChipKeys(today, 2, 8, weekKey), [today, weekKey]);
    const stripRef = useRef(null);
    useEffect(() => {
        const box = stripRef.current, el = box?.querySelector(`[data-week="${weekKey}"]`);
        // Scroll only the strip — scrollIntoView would also move the page.
        if (el && box.scrollTo) box.scrollTo({ left: el.offsetLeft - box.offsetLeft - (box.clientWidth - el.clientWidth) / 2, behavior: 'smooth' });
    }, [weekKey]);
    const chipLabel = (k) => Math.abs(new Date(k) - new Date(thisWeek)) <= 7 * 86400000 ? weekName(k) : monthDay(k);
    return (
        <div className="ddmau-prep-weekbar space-y-2">
            <div className={`flex items-center justify-between rounded-xl p-1.5 border-2 ${weekKey === thisWeek ? 'bg-white border-dd-green' : 'bg-amber-50 border-amber-400'}`}>
                <button type="button" aria-label={tx('Previous week', 'Semana anterior')} onClick={() => setWeekKey(addDays(weekKey, -7))}
                    className="w-11 h-11 rounded-lg bg-dd-bg text-dd-text text-lg font-bold hover:bg-dd-sage-50">‹</button>
                <div className="text-center">
                    <div className="text-[12px] font-bold text-dd-text-2 leading-tight">{tx('Prep list for', 'Lista de prep para')}</div>
                    <div className="text-[16px] font-black text-dd-text leading-tight">{weekName(weekKey)}</div>
                    <div className="text-[12px] font-bold text-dd-text-2 leading-tight">{weekRangeLabel(weekKey, es)}</div>
                </div>
                <button type="button" aria-label={tx('Next week', 'Semana siguiente')} onClick={() => setWeekKey(addDays(weekKey, 7))}
                    className="w-11 h-11 rounded-lg bg-dd-bg text-dd-text text-lg font-bold hover:bg-dd-sage-50">›</button>
            </div>
            <div ref={stripRef} className="flex gap-1.5 overflow-x-auto no-scrollbar snap-x -mx-1 px-1 pb-0.5" role="tablist" aria-label={tx('Weeks', 'Semanas')}>
                {chips.map(k => {
                    const on = k === weekKey;
                    const n = perWeek[k] || 0;
                    return (
                        <button key={k} type="button" data-week={k} role="tab" aria-selected={on} onClick={() => setWeekKey(k)}
                            className={`snap-start shrink-0 px-3 py-2 rounded-full text-[12px] font-bold border whitespace-nowrap ${on ? 'bg-dd-green text-white border-dd-green' : k < thisWeek ? 'bg-white text-dd-text-2 border-dd-line opacity-70' : 'bg-white text-dd-text border-dd-line'}`}>
                            {chipLabel(k)}{n > 0 && <span className={`ml-1 px-1.5 rounded-full tabular-nums ${on ? 'bg-white/25' : 'bg-amber-100 text-amber-900'}`}>{n}</span>}
                        </button>
                    );
                })}
            </div>
        </div>
    );
}

// ── All prep — the walk-the-store list ───────────────────────────────
function ListView({ es, tx, groups, picks, today, weekKey, thisWeek, weekName, folded, setFolded, search, setSearch, editMode, setEditMode, canEdit,
    togglePick, setNeed, setSide, setEditing, setAdding, nPicked, defaultSec, goPlan }) {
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
                <span className="flex-1 min-w-[180px]">{editMode ? tx('Tap FOH / BOH to switch who preps it. Tap ✎ to rename or delete.', 'Toca Frente / Cocina para cambiar quién lo prepara. Toca ✎ para editar.') : tx('Tap anything getting low to put it on this list.', 'Toca lo que se está acabando para ponerlo en esta lista.')}</span>
                {canEdit && (
                    <button type="button" onClick={() => setEditMode(m => !m)}
                        className={`text-[12px] font-bold px-3 py-1.5 rounded-lg border ${editMode ? 'bg-dd-green text-white border-dd-green' : 'bg-white border-dd-line text-dd-text'}`}>
                        {editMode ? `✓ ${tx('Done editing', 'Listo')}` : `✎ ${tx('Edit list', 'Editar lista')}`}
                    </button>
                )}
            </div>

            {!searching && groups.length > 1 && (
                <div className="ddmau-inv-jumpbar ddmau-prep-jumpbar sticky z-10 -mx-1 px-1 pt-1.5 pb-2 bg-dd-bg/95 backdrop-blur-sm rounded-b-xl">
                    <div className="flex gap-1 overflow-x-auto no-scrollbar sm:flex-wrap">
                        {/* Which week you're marking — still visible when scrolled deep in the list. */}
                        <button type="button" onClick={() => window.scrollTo({ top: 0, behavior: 'smooth' })} aria-label={tx('Change week', 'Cambiar de semana')}
                            className={`shrink-0 px-2.5 py-[5px] rounded-full text-[12px] font-black whitespace-nowrap ${weekKey === thisWeek ? 'bg-dd-green text-white' : 'bg-amber-400 text-amber-950'}`}>🗓 {weekName(weekKey)}</button>
                        {groups.map(g => {
                            const n = g.items.filter(i => picks[i.id] && !isMade(picks[i.id])).length;
                            return (
                                <button key={g.section.key} type="button" onClick={() => jump(g.section.key)}
                                    className={`shrink-0 px-2.5 py-[3px] rounded-full text-[12px] font-bold border-2 whitespace-nowrap active:scale-95 ${n ? 'bg-amber-50 text-amber-900 border-amber-300' : 'bg-white text-mint-800 border-mint-200'}`}>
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
                const n = g.items.filter(i => picks[i.id] && !isMade(picks[i.id])).length;
                return (
                    <section key={key} data-prep-sec={key} className="rounded-xl border border-dd-line bg-dd-surface overflow-hidden">
                        <button type="button" onClick={() => setFolded(f => ({ ...f, [key]: !f[key] }))}
                            className="w-full flex items-center gap-2 px-3 py-2 bg-dd-bg/50 border-b border-dd-line text-left">
                            <span className="text-base">{g.section.icon}</span>
                            <span className="font-black text-[14px] text-dd-text flex-1">{es ? g.section.es : g.section.en}{key !== 'foh' && sideOfSection(key) === 'foh' && <span className="ml-1.5 text-[10px] font-bold px-1.5 py-0.5 rounded-full bg-blue-50 text-blue-800 align-middle">{sideLabel('foh', es)}</span>}</span>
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
                                    <PrepRow key={it.id} {...{ es, tx, it, pick: picks[it.id], wk: weekKey, today, editMode, togglePick, setNeed, setSide, setEditing }} />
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
const PrepRow = memo(function PrepRow({ es, tx, it, pick, wk, today, editMode, togglePick, setNeed, setSide, setEditing }) {
    const on = !!pick;
    const made = isMade(pick);
    const lastMade = made ? pick.done[pick.days[pick.days.length - 1]] : null;
    const name = es ? it.es : it.en;
    const unit = unitLabel(it.unit, es);
    const opts = useMemo(() => {
        if (!on) return [];
        const o = daysForWeek(wk, today, 12);
        if (pick.need && !o.includes(pick.need)) o.unshift(pick.need);
        return o;
    }, [on, wk, today, pick?.need]);
    return (
        <div className={`flex items-stretch transition-colors ${made ? 'bg-green-50' : on ? 'bg-amber-50' : 'bg-white'}`}>
            <button type="button" onClick={() => togglePick(wk, it.id)} aria-pressed={on}
                className="flex-1 min-w-0 flex items-center gap-3 px-3 py-2 text-left active:bg-amber-100">
                <span className={`w-6 h-6 rounded-md border-2 flex items-center justify-center text-sm font-black shrink-0 ${made ? 'bg-green-600 border-green-700 text-white' : on ? 'bg-amber-400 border-amber-500 text-amber-950' : 'border-gray-300 text-transparent'}`}>✓</span>
                <span className="flex-1 min-w-0">
                    <span className={`block text-[14px] leading-tight break-words ${made ? 'font-black text-green-900' : on ? 'font-black text-amber-950' : 'font-semibold text-dd-text'}`}>{name}{it.side !== sideOfSection(it.sec) && <span className="ml-1.5 text-[10px] font-bold text-dd-text-2">({sideLabel(it.side, es)})</span>}</span>
                    <span className={`block text-[11px] leading-tight mt-0.5 truncate ${made ? 'text-green-800' : on ? 'text-amber-800' : 'text-dd-text-2'}`}>
                        {made ? `${tx('Made', 'Hecho')} ✓ ${stampLine(lastMade.by, lastMade.atISO)}` : on ? `✓ ${stampLine(pick.by, pick.atISO)}${unit ? ` · ${unit}` : ''}` : (unit || '\u00a0')}
                    </span>
                </span>
            </button>
            <div className="w-[92px] shrink-0 flex items-center pr-2">
                {editMode ? <SideFlip {...{ es, tx, item: it, onFlip: setSide }} className="w-full text-[12px] py-1.5" /> : on && !made && (
                    <select value={pick.need || ''} onChange={e => setNeed(wk, it.id, e.target.value || null)}
                        aria-label={`${tx('Need by', 'Para')} — ${name}`}
                        className={`w-full text-[12px] font-bold rounded-lg border px-1 py-1 ${pick.need ? 'border-amber-500 bg-amber-400 text-amber-950' : 'border-amber-200 bg-white text-amber-900'}`}>
                        <option value="">{tx('Need by…', 'Para…')}</option>
                        {opts.map(k => <option key={k} value={k}>{k === today ? tx('Today', 'Hoy') : k === addDays(today, 1) ? tx('Tmrw', 'Mañana') : dayLabel(k, es)}</option>)}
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

function PlanView({ es, tx, rows: everyRow, allRows: everyAll, side, setSideView, setSide, nSide, today, thisWeek, weekKey, setWeekKey, weekKeys, weekName, toggleDay, toggleDone, setNeed, setText, unpickItem, fillDays, setAdding, defaultSec, goList, clearMade, archivedRows: everyArch, onMove }) {
    // Everything below — cards, counts, buttons, calendar — is the side picked up top.
    const rows = useMemo(() => onSide(everyRow, side), [everyRow, side]);
    const allRows = useMemo(() => onSide(everyAll, side), [everyAll, side]);
    const archivedRows = useMemo(() => onSide(everyArch, side), [everyArch, side]);
    const sorted = useMemo(() => stableSortPicked(rows), [rows]);
    const attention = useMemo(() => {
        const c = { none: 0, late: 0, overdue: 0 };
        for (const r of rows) { const st = pickStatus(r.pick, today); if (st in c) c[st] += 1; }
        return c;
    }, [rows, today]);
    const calKeys = useMemo(() => calendarDays(rows, weekKeys), [rows, weekKeys]);
    const cal = useMemo(() => buildWeekCalendar(allRows, calKeys), [allRows, calKeys]);
    const calArch = useMemo(() => buildWeekCalendar(archivedRows || [], calKeys), [archivedRows, calKeys]);
    const calRef = useRef(null);
    const goCalendar = () => {
        const el = calRef.current; if (!el) return;
        const head = document.querySelector('.ddmau-app-header')?.getBoundingClientRect().height || 56;
        window.scrollTo({ top: el.getBoundingClientRect().top + window.scrollY - head - 8, behavior: 'smooth' });
    };
    const fillable = rows.filter(r => r.pick.need && !r.pick.days.length);
    const finished = rows.filter(r => pickStatus(r.pick, today) === 'done');

    const fillAll = () => {
        fillDays(fillable);
        toast(tx(`Set a prep day on ${fillable.length} — the day before each is needed`, `Día de prep puesto en ${fillable.length} — un día antes de cuando se necesita`));
    };
    const clearFinished = () => clearMade(finished.map(r => r.id), weekKey);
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

    return (
        <div className="space-y-3">
            {/* Tools — always the same buttons (dimmed when there's nothing to do), so nothing jumps. */}
            <div className="flex items-center gap-1.5 flex-wrap">
                <button type="button" onClick={fillAll} disabled={!fillable.length}
                    title={tx('Give every item that has a need-by day a prep day (the day before)', 'Pone día de prep (un día antes) a todo lo que tiene fecha')}
                    className="text-[12px] font-bold px-3 py-1.5 rounded-lg bg-amber-400 text-amber-950 disabled:opacity-40">⚡ {tx('Set prep days', 'Poner días')} ({fillable.length})</button>
                <button type="button" onClick={clearFinished} disabled={!finished.length}
                    className="text-[12px] font-bold px-3 py-1.5 rounded-lg bg-white border border-dd-line disabled:opacity-40">✓ {tx(`Clear ${finished.length} made`, `Quitar ${finished.length} hechos`)}</button>
                <button type="button" onClick={() => setAdding({ sec: defaultSec, en: '', alsoPick: true })} className="text-[12px] font-bold px-3 py-1.5 rounded-lg bg-dd-green text-white">＋ {tx('Add item', 'Agregar')}</button>
                <button type="button" onClick={goCalendar} className="text-[12px] font-bold px-3 py-1.5 rounded-lg bg-white border border-dd-line">📅 {tx('Calendar', 'Calendario')} ↓</button>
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
                    {side !== 'all' && everyRow.length > 0 ? <>
                        <div className="text-sm text-dd-text-2 mb-3">{tx(`Nothing for ${sideLabel(side)} on this list. The other side has ${everyRow.length}.`, `Nada de ${sideLabel(side, true)} en esta lista. El otro lado tiene ${everyRow.length}.`)}</div>
                        <button type="button" onClick={() => setSideView('all')} className="text-sm font-bold px-4 py-2 rounded-lg bg-white border border-dd-line mr-2">{tx('Show All', 'Mostrar todo')}</button>
                    </> : <div className="text-sm text-dd-text-2 mb-3">{tx(`Nothing on ${weekName(weekKey).toLowerCase()}’s list yet. Open All prep and tap what’s getting low.`, `Nada en la lista de ${weekName(weekKey).toLowerCase()}. Abre Todo y toca lo que se acaba.`)}</div>}
                    <button type="button" onClick={goList} className="text-sm font-bold px-4 py-2 rounded-lg bg-dd-green text-white">📋 {tx('Go to All prep', 'Ir a Todo')}</button>
                </div>
            ) : (
                // On All: the kitchen's cards, then front of house's. Both
                // headings always show, so a teammate's first mark on one side
                // doesn't push the cards down under your finger.
                (side === 'all' ? SIDES : [side]).map(sd => {
                    const part = onSide(sorted, sd);
                    return (
                        <div key={sd} className="space-y-2">
                            {side === 'all' && <h3 className="font-black text-[14px] text-dd-text pt-1">{sideLabel(sd, es)} <span className="font-bold text-dd-text-2 tabular-nums">{part.length || tx('— nothing yet', '— nada aún')}</span></h3>}
                            <div className="grid grid-cols-1 lg:grid-cols-2 gap-2">
                                {part.map(r => (
                                    <PlanLine key={`${r.wk}:${r.id}`} {...{ es, tx, id: r.id, wk: r.wk, item: r.item, pick: r.pick, today, weekKeys, toggleDay, setNeed, setText, setSide, unpickItem, onMove }} />
                                ))}
                            </div>
                        </div>
                    );
                })
            )}

            {/* Week calendar */}
            <div className="pt-1" ref={calRef}>
                <div className="flex items-center gap-2 mb-1.5 flex-wrap">
                    <h3 className="font-black text-[15px] text-dd-text">📅 {tx('Week calendar', 'Calendario')} <span className="text-[12px] font-bold text-dd-text-2">{weekRangeLabel(weekKey, es)}{side !== 'all' && ` · ${sideLabel(side, es)}`}</span></h3>
                    <span className="text-[11px] text-dd-text-2 font-semibold">{tx('Tap an item when it’s made.', 'Toca cuando esté hecho.')}</span>
                </div>
                <div className={`grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 ${calKeys.length > 6 ? 'xl:grid-cols-7' : 'xl:grid-cols-6'} gap-2`} onTouchStart={onTouchStart} onTouchEnd={onTouchEnd}>
                    {calKeys.map(k => {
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
                                            <button key={`${r.wk}:${r.id}`} type="button" onClick={() => toggleDone(r.wk, r.id, k)} aria-pressed={!!d}
                                                className={`w-full text-left rounded-lg px-2 py-1.5 border text-[12px] leading-tight ${d ? 'bg-green-50 border-green-300 text-green-900' : 'bg-white border-dd-line text-dd-text'}`}>
                                                <span className={`font-bold ${d ? 'line-through' : ''}`}>{d ? '✓ ' : '☐ '}{es ? r.item.es : r.item.en}</span>
                                                {r.pick.qty && <span className="text-dd-text-2"> · {r.pick.qty}</span>}
                                                {side === 'all' && r.item.side === 'foh' && <span className="ml-1 text-[9.5px] font-black text-blue-800">{sideShort('foh', es)}</span>}
                                                {r.wk !== weekKey && <span className="block text-[10.5px] font-semibold text-dd-text-2">{tx('from', 'de')} {weekName(r.wk).toLowerCase()}{tx('’s list', '')}</span>}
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
                                                {side === 'all' && r.item.side === 'foh' && <span className="ml-1 text-[9.5px] font-black text-blue-800">{sideShort('foh', es)}</span>}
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

const PlanLine = memo(function PlanLine({ es, tx, id, wk, item, pick, today, weekKeys, toggleDay, setNeed, setText, setSide, unpickItem, onMove }) {
    const st = pickStatus(pick, today);
    const ui = STATUS_UI[st];
    // Saturday before + Mon–Sat: Monday's food is usually made that Saturday.
    // Only offered while it's still ahead (or already used).
    const satBefore = addDays(weekKeys[0], -2);
    const dayKeys = satBefore >= today || pick.days.includes(satBefore) ? [satBefore, ...weekKeys] : weekKeys;
    const outside = pick.days.filter(d => !dayKeys.includes(d));
    const [noteOpen, setNoteOpen] = useState(false);
    const needOpts = useMemo(() => {
        const opts = daysForWeek(wk, today, 12);
        if (pick.need && !opts.includes(pick.need)) opts.unshift(pick.need);
        return opts;
    }, [wk, today, pick.need]);
    return (
        <div className={`rounded-xl border bg-white p-2.5 ${st === 'late' || st === 'overdue' ? 'border-red-300' : st === 'done' ? 'border-green-300' : 'border-dd-line'}`}>
            <div className="flex items-start gap-2">
                <div className="flex-1 min-w-0">
                    <div className="font-black text-[14px] text-dd-text leading-tight break-words">{es ? item.es : item.en}</div>
                    <div className="text-[10.5px] text-dd-text-2 mt-0.5">✓ {stampLine(pick.by, pick.atISO)}</div>
                </div>
                {ui && <span className={`shrink-0 text-[10.5px] font-bold px-2 py-0.5 rounded-full ${ui.cls}`}>{es ? ui.es : ui.en}</span>}
                <button type="button" aria-label={`${tx('Remove from To prep', 'Quitar')} — ${es ? item.es : item.en}`} onClick={() => unpickItem(wk, id)} className="shrink-0 w-9 h-9 -my-1 rounded-full bg-dd-bg text-dd-text-2 font-black text-xs">✕</button>
            </div>

            <div className="flex items-center gap-2 mt-2 flex-wrap">
                <label className="flex items-center gap-1 text-[11px] font-bold text-dd-text-2">
                    {tx('Need by', 'Para')}
                    <select value={pick.need || ''} onChange={e => setNeed(wk, id, e.target.value || null)}
                        className={`text-[13px] font-bold rounded-lg border px-1.5 py-1 ${pick.need ? 'border-amber-400 bg-amber-50 text-amber-950' : 'border-dd-line bg-white text-dd-text'}`}>
                        <option value="">—</option>
                        {needOpts.map(k => <option key={k} value={k}>{relDayLabel(k, today, es)}{k !== today && k !== addDays(today, 1) ? '' : ` (${monthDay(k)})`}</option>)}
                    </select>
                </label>
                <BlurInput value={pick.qty} onCommit={v => setText(wk, id, 'qty', v)} placeholder={item.unit ? tx(`How much (${item.unit})`, `Cuánto (${unitLabel(item.unit, true)})`) : tx('How much', 'Cuánto')}
                    className="flex-1 min-w-[100px] text-base sm:text-[13px] rounded-lg border border-dd-line px-2 py-1" label={`${tx('Amount', 'Cantidad')} — ${es ? item.es : item.en}`} />
            </div>

            <div className="mt-2">
                <div className="text-[10.5px] font-bold text-dd-text-2 mb-1">{tx('Prep day(s)', 'Día(s) de prep')}</div>
                <div role="group" aria-label={`${tx('Prep days', 'Días de prep')} — ${es ? item.es : item.en}`} className={`grid gap-1 ${dayKeys.length > 6 ? 'grid-cols-7' : 'grid-cols-6'}`}>
                    {dayKeys.map((k) => {
                        const on = pick.days.includes(k);
                        const done = !!pick.done[k];
                        const isNeed = pick.need === k;
                        return (
                            <button key={k} type="button" onClick={() => toggleDay(wk, id, k)} aria-pressed={on}
                                aria-label={`${dayLabel(k, es)}${on ? (done ? ' ✓' : ' ●') : ''}`}
                                className={`rounded-lg py-1 border text-center leading-tight ${done ? 'bg-green-600 text-white border-green-700' : on ? 'bg-dd-green text-white border-dd-green' : 'bg-white text-dd-text border-dd-line'} ${k === today ? 'ring-2 ring-amber-300' : ''} ${k < today && !on ? 'opacity-50' : ''} ${k === satBefore && !on ? 'border-dashed bg-dd-bg/60' : ''}`}>
                                <span className="block text-[11px] font-black">{weekdayShort(k, es)}</span>
                                <span className={`block text-[10px] ${on ? 'text-white/85' : 'text-dd-text-2'}`}>{done ? '✓' : monthDay(k)}</span>
                                {isNeed && <span className={`block text-[9px] font-black ${on ? 'text-amber-200' : 'text-amber-700'}`}>⏰</span>}
                            </button>
                        );
                    })}
                </div>
                {outside.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1 text-[11px] text-dd-text-2 mt-1">{tx('Also', 'También')}: {outside.map(d => (
                        <button key={d} type="button" onClick={() => toggleDay(wk, id, d)} aria-label={`${dayLabel(d, es)} — ${tx('tap to remove', 'toca para quitar')}`}
                            className="px-2 py-0.5 rounded-full bg-dd-green text-white font-bold">{dayLabel(d, es)} {pick.done[d] ? '✓' : '✕'}</button>
                    ))}</div>
                )}
            </div>

            {pick.note || noteOpen ? (
                <BlurInput value={pick.note} onCommit={v => setText(wk, id, 'note', v)} placeholder={tx('Note (optional)', 'Nota (opcional)')} autoFocus={noteOpen && !pick.note}
                    className="mt-2 w-full text-base sm:text-[13px] rounded-lg border border-dd-line px-2 py-1" label={`${tx('Note', 'Nota')} — ${es ? item.es : item.en}`} />
            ) : null}
            <div className="flex items-center gap-4 mt-1">
                {!pick.note && !noteOpen && <button type="button" onClick={() => setNoteOpen(true)} className="text-[12px] font-bold text-dd-green py-1.5">＋ {tx('Note', 'Nota')}</button>}
                {st !== 'done' && <button type="button" onClick={() => onMove(wk, id)} className="text-[12px] font-bold text-dd-green py-1.5">🗓 {tx('Move to another week', 'Mover a otra semana')}</button>}
                <SideFlip {...{ es, tx, item, onFlip: setSide }} className="ml-auto text-[11px] px-2.5 py-1.5" />
            </div>
        </div>
    );
});

// Text field that saves on blur / Enter — one write per edit, not per key.
// Follows the live value until the user starts typing in it.
function BlurInput({ value, onCommit, placeholder, className, label, autoFocus = false }) {
    const [v, setV] = useState(value || '');
    const focused = useRef(false);
    const dirty = useRef(false);   // only save what THIS person typed — tapping in/out must not write back an old value over a teammate's edit
    const latest = useRef({}); latest.current = { v, onCommit };
    useEffect(() => { if (!focused.current) setV(value || ''); }, [value]);
    // iPhones don't blur a box when you tap a button, so changing the week
    // mid-typing can remove this box without a blur — save it on the way out.
    useEffect(() => () => { if (dirty.current) { dirty.current = false; latest.current.onCommit(latest.current.v.trim()); } }, []);
    return (
        <input type="text" value={v} aria-label={label} placeholder={placeholder} className={className} maxLength={200} autoFocus={autoFocus}
            onFocus={() => { focused.current = true; dirty.current = false; }}
            onChange={e => { dirty.current = true; setV(e.target.value); }}
            onBlur={() => { focused.current = false; if (dirty.current) onCommit(v.trim()); else setV(value || ''); dirty.current = false; }}
            onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }} />
    );
}

// ── Move to another week ─────────────────────────────────────────────
function MoveSheet({ es, tx, moving, rows, thisWeek, weekName, perWeek, today, onClose, onPick }) {
    const movable = rows.filter(r => pickStatus(r.pick, today) !== 'done');
    const targets = Array.from({ length: 6 }, (_, i) => addDays(thisWeek, i * 7)).filter(k => k !== moving.wk);
    const what = moving.ids ? (rows[0] ? (es ? rows[0].item.es : rows[0].item.en) : '') : tx(`${movable.length}${moving.side === 'all' ? '' : ` ${sideLabel(moving.side)}`} item(s) from ${weekName(moving.wk).toLowerCase()}`, `${movable.length}${moving.side === 'all' ? '' : ` de ${sideLabel(moving.side, true)}`} de ${weekName(moving.wk).toLowerCase()}`);
    return (
        <Sheet title={`⇄ ${tx('Move', 'Mover')} ${what}`} onClose={onClose} tx={tx}>
            <div className="text-[13px] text-dd-text-2 mb-3">{moving.wk < thisWeek
                ? tx('Which week is it for? The old dates are cleared so you can plan it again.', '¿Para qué semana es? Las fechas viejas se quitan para planear de nuevo.')
                : tx('Which week is it for? Prep days and need-by days move with it (days already past are dropped).', '¿Para qué semana es? Los días de prep y las fechas se mueven también (los días que ya pasaron se quitan).')}
                {!moving.ids && movable.length < rows.length && ` ${tx('Items already made stay put.', 'Lo que ya está hecho se queda.')}`}</div>
            <div className="space-y-2">
                {targets.map(k => (
                    <SheetChoice key={k} disabled={!movable.length} onClick={() => onPick(k)} title={weekName(k)}
                        sub={weekRangeLabel(k, es) + (perWeek[k] ? ` · ${tx(`${perWeek[k]} on it already — they’ll be combined`, `ya tiene ${perWeek[k]} — se juntan`)}` : '')} />
                ))}
            </div>
        </Sheet>
    );
}

// ── History — past saves, like the inventory history ────────────────
const KIND_UI = {
    save: { en: 'Saved', es: 'Guardado', cls: 'bg-blue-100 text-blue-800' },
    clear: { en: 'Saved & cleared', es: 'Guardado y limpiado', cls: 'bg-red-100 text-red-800' },
    auto: { en: 'Saved automatically', es: 'Guardado solo', cls: 'bg-gray-100 text-gray-700' },
    made: { en: 'Made & cleared', es: 'Hecho y quitado', cls: 'bg-green-100 text-green-800' },
};
function HistoryModal({ es, tx, histCol, weekKey, weekName, onClose, onRestore, onPrint }) {
    const [entries, setEntries] = useState(null);
    const [open, setOpen] = useState(null);
    const [busy, setBusy] = useState(null);
    useEffect(() => {
        let alive = true;
        getDocs(query(histCol, orderBy('savedAt', 'desc'), limit(60)))
            // Offline, an empty answer only means nothing is saved on this phone.
            .then(snap => { if (alive) setEntries(!snap.docs.length && snap.metadata?.fromCache ? 'error' : snap.docs.map(d => ({ id: d.id, ...d.data() }))); })
            .catch(e => { console.warn('[prepPlan] history load failed:', e?.message); if (alive) setEntries('error'); });
        return () => { alive = false; };
    }, [histCol]);
    const rowsOf = (e) => Object.entries(e.picks || {}).map(([id, p]) => {
        const it = e.items?.[id] || { en: id, es: id, sec: 'other', unit: '' };
        return { id, item: { id, ...it, ...placeItem(it.sec, it.side), order: 0 }, pick: normalizePick(p) };
    }).filter(r => r.pick).sort((a, b) => a.item.en.localeCompare(b.item.en));
    const whenLabel = (iso) => { try { return new Date(iso).toLocaleString(es ? 'es-US' : 'en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }); } catch { return iso; } };
    const putBack = async (e) => {
        const same = !e.weekKey || e.weekKey === weekKey;
        if (!window.confirm(same
            ? tx(`Put back the ${e.count || 0} item(s) from this save on ${weekName(weekKey)}? Anything marked right now stays as it is.`, `¿Regresar los ${e.count || 0} de este guardado a ${weekName(weekKey)}? Lo marcado ahora se queda igual.`)
            : tx(`Copy these ${e.count || 0} item(s) onto ${weekName(weekKey)}'s list? Same weekdays, nothing marked made. Anything already on that list stays as it is.`, `¿Copiar estos ${e.count || 0} a la lista de ${weekName(weekKey)}? Mismos días, nada marcado como hecho. Lo que ya está se queda igual.`))) return;
        setBusy(e.id);
        await onRestore(e);
        setBusy(null);
    };
    return (
        <Sheet title={`🕘 ${tx('Prep history', 'Historial de prep')}`} onClose={onClose} tx={tx}>
            {entries === null ? (
                <div className="text-sm text-dd-text-2 py-6 text-center">{tx('Loading…', 'Cargando…')}</div>
            ) : entries === 'error' ? (
                <div className="text-sm text-dd-text-2 py-6 text-center">{tx('Could not load History — check the connection and open it again.', 'No se pudo cargar — revisa la conexión y vuelve a abrir.')}</div>
            ) : entries.length === 0 ? (
                <div className="text-sm text-dd-text-2 py-6 text-center">{tx('Nothing here yet. Lists you clear are kept here.', 'Nada aún. Las listas que limpias se guardan aquí.')}</div>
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
                                        <div className="text-[11px] text-dd-text-2">{e.savedBy || '—'} · {e.count || 0} {tx('items', 'artículos')}{e.weekKey ? ` · ${tx('week of', 'semana del')} ${monthDay(e.weekKey)}` : ''}{SIDES.includes(e.side) ? ` · ${sideLabel(e.side, es)}` : ''}</div>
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
                                            <button type="button" disabled={busy === e.id} onClick={() => putBack(e)} className="text-[12px] font-bold px-3 py-1.5 rounded-lg bg-dd-green text-white disabled:opacity-50">↩ {!e.weekKey || e.weekKey === weekKey ? tx(`Put back on ${weekName(weekKey)}`, `Regresar a ${weekName(weekKey)}`) : tx(`Use for ${weekName(weekKey)}`, `Usar para ${weekName(weekKey)}`)}</button>
                                            <button type="button" onClick={() => onPrint(rows, whenLabel(e.savedAt), e.weekKey)} className="text-[12px] font-bold px-3 py-1.5 rounded-lg bg-white border border-dd-line">🖨 {tx('Print', 'Imprimir')}</button>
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
function Sheet({ title, onClose, children, tx }) {
    const closeRef = useRef(onClose); closeRef.current = onClose;
    useEffect(() => {
        const onKey = (e) => { if (e.key === 'Escape') closeRef.current(); };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
    }, []);
    // Portal to <body>: the Operations glass panels use backdrop-filter, which
    // would make `fixed` position against the panel (off-screen when scrolled).
    return (
        <ModalPortal onBackPress={onClose}>
        <div className="fixed inset-0 z-[60] flex items-end sm:items-center justify-center bg-black/40 p-0 sm:p-4" onClick={onClose}>
            <div role="dialog" aria-modal="true" aria-label={title} className="w-full sm:max-w-sm bg-white rounded-t-2xl sm:rounded-2xl p-4 max-h-[85vh] overflow-y-auto" onClick={e => e.stopPropagation()}
                style={{ paddingBottom: 'calc(1rem + env(safe-area-inset-bottom,0px))' }}>
                <div className="flex items-start gap-2 mb-3">
                    <h3 className="font-black text-base flex-1 min-w-0 pt-1">{title}</h3>
                    <button type="button" onClick={onClose} aria-label={tx('Close', 'Cerrar')} className="shrink-0 w-9 h-9 rounded-full bg-dd-bg text-dd-text-2 font-black text-sm">✕</button>
                </div>
                {children}
            </div>
        </div>
        </ModalPortal>
    );
}

function SheetChoice({ title, sub, onClick, disabled }) {
    return (
        <button type="button" onClick={onClick} disabled={disabled}
            className="w-full text-left rounded-xl border border-dd-line bg-white px-3 py-2.5 active:bg-dd-bg hover:border-dd-green disabled:opacity-40">
            <span className="block text-[15px] font-black text-dd-text">{title}</span>
            {sub && <span className="block text-[12px] text-dd-text-2">{sub}</span>}
        </button>
    );
}

function ItemFields({ es, tx, en, setEn, esName, setEsName, unit, setUnit, where, setWhere }) {
    const at = placeItem(where.home, where.side);
    const field = 'w-full text-base px-3 py-2 rounded-lg border border-dd-line';
    return (
        <div className="space-y-2">
            <label className="block"><span className="block text-xs font-bold text-dd-text-2 mb-0.5">{tx('Name (English)', 'Nombre')}</span>
                <input value={en} onChange={e => setEn(e.target.value)} className={field} autoFocus /></label>
            <label className="block"><span className="block text-xs font-bold text-dd-text-2 mb-0.5">{tx('Name (Spanish) — optional', 'Nombre en español — opcional (si el de arriba está en inglés)')}</span>
                <input value={esName} onChange={e => setEsName(e.target.value)} className={field} /></label>
            <div className="flex gap-2">
                <label className="block flex-1"><span className="block text-xs font-bold text-dd-text-2 mb-0.5">{tx('Where it goes', 'Dónde va')}</span>
                    <select value={at.sec} onChange={e => setWhere({ home: e.target.value, side: null })} className={field}>
                        {PREP_SECTIONS.map(s => <option key={s.key} value={s.key}>{s.icon} {es ? s.es : s.en}</option>)}
                    </select></label>
                <label className="block w-28"><span className="block text-xs font-bold text-dd-text-2 mb-0.5">{tx('Unit', 'Unidad')}</span>
                    <input value={unit} onChange={e => setUnit(e.target.value)} placeholder={tx('pans', 'bandejas')} className={field} /></label>
            </div>
            <div><span className="block text-xs font-bold text-dd-text-2 mb-0.5">{tx('Who preps it', 'Quién lo prepara')}</span>
                <div role="radiogroup" aria-label={tx('Who preps it', 'Quién lo prepara')} className="flex gap-2">
                    {['foh', 'boh'].map(x => (
                        <button key={x} type="button" role="radio" aria-checked={at.side === x} onClick={() => setWhere({ home: where.home, side: sideToStore(where.home, x) })}
                            className={`flex-1 rounded-lg border px-2 py-2 text-[13px] font-bold ${at.side === x ? 'bg-dd-green text-white border-dd-green' : 'bg-white text-dd-text border-dd-line'}`}>{sideLabel(x, es)}</button>
                    ))}
                </div></div>
        </div>
    );
}

function AddItemModal({ es, tx, today, weekKey, weekName, initial, onClose, onAdd }) {
    const [en, setEn] = useState(initial.en || '');
    const [need, setNeedDay] = useState(null);
    const days = useMemo(() => daysForWeek(weekKey, today, 6), [weekKey, today]);
    const [esName, setEsName] = useState('');
    const [unit, setUnit] = useState('');
    const [where, setWhere] = useState({ home: initial.sec || 'other', side: null });
    return (
        <Sheet title={initial.alsoPick ? `${tx('Add to', 'Agregar a')} ${weekName(weekKey).toLowerCase()}` : tx('Add a prep item', 'Agregar prep')} onClose={onClose} tx={tx}>
            <ItemFields {...{ es, tx, en, setEn, esName, setEsName, unit, setUnit, where, setWhere }} />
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
                <button type="button" disabled={!en.trim()} onClick={() => onAdd({ en, es: esName, unit, sec: where.home, side: where.side, need })}
                    className="text-sm font-bold px-4 py-2 rounded-lg bg-dd-green text-white disabled:opacity-40">{tx('Add', 'Agregar')}</button>
            </div>
        </Sheet>
    );
}

function EditItemModal({ es, tx, item, onClose, onSave, onDelete }) {
    const [en, setEn] = useState(item?.en || '');
    const [esName, setEsName] = useState(item?.es || '');
    const [unit, setUnit] = useState(item?.unit || '');
    const [first] = useState(item);   // as it was when the box opened
    const [where, setWhere] = useState({ home: item?.home || 'other', side: item ? sideToStore(item.home, item.side) : null });
    useEffect(() => { if (!item) onClose(); }, [item, onClose]);
    if (!item) return null;
    return (
        <Sheet title={tx('Edit prep item', 'Editar prep')} onClose={onClose} tx={tx}>
            <ItemFields {...{ es, tx, en, setEn, esName, setEsName, unit, setUnit, where, setWhere }} />
            {item.by && item.by !== 'system' && <div className="text-[10.5px] text-dd-text-2 mt-2">{tx('Added by', 'Agregado por')} {stampLine(item.by, item.atISO)}</div>}
            <div className="flex items-center justify-between gap-2 mt-4">
                <button type="button" onClick={() => { if (window.confirm(tx(`Delete "${item.en}" from the prep list?`, `¿Eliminar "${item.es}" de la lista?`))) onDelete(); }}
                    className="text-sm font-bold text-red-600 px-1">🗑 {tx('Delete', 'Eliminar')}</button>
                <div className="flex gap-2">
                    <button type="button" onClick={onClose} className="text-sm font-bold px-3 py-2 rounded-lg bg-dd-bg text-dd-text-2">{tx('Cancel', 'Cancelar')}</button>
                    <button type="button" disabled={!en.trim()} onClick={() => {
                        // Spanish was just a copy of the old English name? Keep it a copy of the new one.
                        const next = { en: en.trim(), es: esName.trim() && !(esName.trim() === first.es && first.es === first.en) ? esName.trim() : en.trim(), unit: unit.trim(), sec: where.home };
                        const was = { en: first.en, es: first.es, unit: first.unit, sec: first.home };
                        const patch = Object.fromEntries(Object.entries(next).filter(([k, v]) => v !== was[k]));
                        if (where.side !== sideToStore(first.home, first.side)) patch.side = where.side;
                        onSave(patch);
                    }}
                        className="text-sm font-bold px-4 py-2 rounded-lg bg-dd-green text-white disabled:opacity-40">{tx('Save', 'Guardar')}</button>
                </div>
            </div>
        </Sheet>
    );
}

export const __test = { SEED_ITEMS, sectionOf };
