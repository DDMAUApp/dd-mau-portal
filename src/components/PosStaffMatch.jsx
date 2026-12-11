// PosStaffMatch.jsx — Admin → POS match (Andrew 2026-12-11: "make sure
// everyone is matched right"). Every name Toast (the POS) clocked in during
// the last 45 days, the staff member the app pairs it with, and why. The
// owner can link a name by hand or mark it "not staff"; those links live in
// config/pos_links (see data/posLinks.js) and win everywhere names are
// matched: My Hours, Who's Clocked In, arrivals/late and the no-show sweep.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { collection, getDocs, query, where } from 'firebase/firestore';
import { db } from '../firebase';
import { toast } from '../toast';
import { buildNameMatcher, foldName } from '../data/nameMatch';
import { subscribePosLinks, resolvePosLinks, setPosLink, clearPosLink } from '../data/posLinks';

export const POS_MATCH_DAYS = 45;
const NOT_STAFF = '__not_staff__';

function sinceStr(days, now = new Date()) {
    const d = new Date(now.getTime() - days * 86400000);
    return d.toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
}

/** Pure: one row per POS name, with the match and why. Exported for tests. */
export function buildPosRows(cards, staffList, links) {
    const byFold = new Map();
    for (const c of cards || []) {
        const name = String(c?.employeeName || '').trim();
        const f = foldName(name);
        if (!f) continue;
        const r = byFold.get(f) || { fold: f, toastName: name, stores: new Set(), days: new Set(), lastDate: '' };
        if (c.location) r.stores.add(c.location);
        if (c.date) { r.days.add(c.date); if (c.date > r.lastDate) { r.lastDate = c.date; r.toastName = name; } }
        byFold.set(f, r);
    }
    // A link set for a name that hasn't clocked in lately still shows.
    for (const [f, l] of Object.entries(links || {})) {
        if (!byFold.has(f) && l?.toastName) byFold.set(f, { fold: f, toastName: l.toastName, stores: new Set(), days: new Set(), lastDate: '' });
    }
    const appNames = (staffList || []).map((s) => s.name).filter(Boolean);
    const manual = resolvePosLinks(links, staffList);
    const rows = [...byFold.values()];
    const matched = buildNameMatcher(rows.map((r) => r.toastName), appNames, manual);
    const out = rows.map((r) => {
        const appName = matched.get(r.toastName) || null;
        let status;
        if (manual.has(r.fold)) status = manual.get(r.fold) ? 'manual' : 'notstaff';
        else if (!appName) status = 'none';
        else if (foldName(appName) === r.fold) status = 'exact';
        else status = 'auto';
        const staff = appName ? (staffList || []).find((s) => s.name === appName) : null;
        return { ...r, stores: [...r.stores].sort(), dayCount: r.days.size, appName, staffId: staff?.id ?? null, status, link: links?.[r.fold] || null };
    });
    const order = { none: 0, auto: 1, manual: 2, notstaff: 3, exact: 4 };
    out.sort((a, b) => order[a.status] - order[b.status] || a.toastName.localeCompare(b.toastName));
    const matchedNames = new Set(out.map((r) => r.appName).filter(Boolean));
    const staffNoPos = (staffList || []).filter((s) => s?.name && !matchedNames.has(s.name))
        .map((s) => s.name).sort((a, b) => a.localeCompare(b));
    return { rows: out, staffNoPos };
}

/** Pure: every staff member with the POS names that count as them. */
export function buildStaffView(rows, staffList) {
    return [...(staffList || [])].filter((s) => s?.name)
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((s) => ({ id: s.id, name: s.name, pos: (rows || []).filter((r) => r.appName === s.name) }));
}

const STATUS = {
    none:     { en: 'Needs a match',          es: 'Sin pareja',               cls: 'bg-red-100 text-red-800 border-red-300' },
    auto:     { en: 'Same first + last name', es: 'Mismo nombre y apellido',  cls: 'bg-amber-100 text-amber-900 border-amber-300' },
    manual:   { en: 'Matched by you',         es: 'Emparejado por ti',        cls: 'bg-blue-100 text-blue-800 border-blue-300' },
    notstaff: { en: 'Not staff',              es: 'No es personal',           cls: 'bg-gray-100 text-gray-700 border-gray-300' },
    exact:    { en: 'Same name',              es: 'Mismo nombre',             cls: 'bg-green-100 text-green-800 border-green-300' },
};

export default function PosStaffMatch({ language, staffList, staffName }) {
    const isEs = language === 'es';
    const tx = (en, es) => (isEs ? es : en);
    const [cards, setCards] = useState(null);
    const [loadErr, setLoadErr] = useState(false);
    const [links, setLinks] = useState(null);
    const [filter, setFilter] = useState('todo');
    const [busy, setBusy] = useState(null);

    const load = useCallback(async () => {
        setLoadErr(false);
        try {
            const snap = await getDocs(query(collection(db, 'timecards'), where('date', '>=', sinceStr(POS_MATCH_DAYS))));
            setCards(snap.docs.map((d) => d.data()));
        } catch (e) {
            console.warn('POS match: timecards read failed', e);
            setLoadErr(true);
        }
    }, []);
    useEffect(() => { load(); }, [load]);
    useEffect(() => subscribePosLinks((l) => { if (l) setLinks(l); }), []);

    const { rows, staffNoPos } = useMemo(
        () => (cards && links ? buildPosRows(cards, staffList, links) : { rows: [], staffNoPos: [] }),
        [cards, links, staffList]);
    const counts = useMemo(() => rows.reduce((m, r) => { m[r.status] = (m[r.status] || 0) + 1; return m; }, {}), [rows]);
    const shown = rows.filter((r) => filter === 'all' || (filter === 'todo' ? (r.status === 'none' || r.status === 'auto') : false));
    const staffView = useMemo(() => buildStaffView(rows, staffList), [rows, staffList]);
    const [staffSearch, setStaffSearch] = useState('');
    const staffSorted = useMemo(() => [...(staffList || [])].filter((s) => s?.name).sort((a, b) => a.name.localeCompare(b.name)), [staffList]);

    const save = async (row, value) => {
        if (busy) return;
        setBusy(row.fold);
        try {
            if (value === '') await clearPosLink(row.toastName);
            else await setPosLink(row.toastName, value === NOT_STAFF ? null : (staffSorted.find((s) => String(s.id) === value)?.id ?? null), staffName);
            toast(tx('Saved', 'Guardado'));
        } catch (e) {
            console.warn('POS match save failed', e);
            toast(tx('Could not save — check the connection and try again', 'No se pudo guardar — revisa la conexión e intenta de nuevo'));
        } finally { setBusy(null); }
    };

    // "Who is this POS name?" — the same control in both views.
    const picker = (r) => {
        const value = r.link ? (r.link.staffId === null ? NOT_STAFF : String(r.link.staffId)) : '';
        return (
            <>
                <label className="sr-only" htmlFor={`pos-pick-${r.fold}`}>{tx(`Who is ${r.toastName}?`, `¿Quién es ${r.toastName}?`)}</label>
                <select id={`pos-pick-${r.fold}`} value={value} disabled={busy === r.fold}
                    onChange={(e) => save(r, e.target.value)}
                    className="min-h-[40px] flex-1 min-w-[12rem] rounded-lg border border-dd-line bg-white px-2 text-sm">
                    <option value="">{r.link ? tx('↩ Use the name rules again', '↩ Volver a las reglas de nombre') : tx('Pick who this is…', 'Elige quién es…')}</option>
                    <option value={NOT_STAFF}>{tx('🚫 Not staff / don’t match', '🚫 No es personal / no emparejar')}</option>
                    {staffSorted.map((s) => <option key={s.id} value={String(s.id)}>{s.name}</option>)}
                </select>
            </>
        );
    };
    // Link one more POS name to this staff member.
    const addPos = async (staff, fold) => {
        const r = rows.find((x) => x.fold === fold);
        if (r) await save(r, String(staff.id));
    };

    const fmtDate = (d) => (d ? new Date(`${d}T12:00:00`).toLocaleDateString(isEs ? 'es-US' : 'en-US', { month: 'short', day: 'numeric' }) : '');
    const storeLbl = (s) => (s === 'webster' ? 'Webster' : s === 'maryland' ? 'Maryland' : s);

    return (
        <div className="glass-card p-4 space-y-3">
            <div>
                <h2 className="text-lg font-black text-dd-text">{tx('POS ↔ Staff match', 'POS ↔ Personal')}</h2>
                <p className="text-xs text-dd-text-2">
                    {tx(`Every name that clocked in on Toast in the last ${POS_MATCH_DAYS} days and who it counts as in the app. This match feeds My Hours, Who's Clocked In, late arrivals and no-shows. Fix anything wrong by picking the right person.`,
                        `Cada nombre que marcó en Toast en los últimos ${POS_MATCH_DAYS} días y a quién corresponde en la app. Esto alimenta Mis Horas, Quién está trabajando, llegadas tarde y faltas. Corrige eligiendo a la persona correcta.`)}
                </p>
            </div>

            {loadErr && (
                <div className="rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-800 flex items-center justify-between gap-2">
                    <span>{tx("Couldn't load Toast names.", 'No se pudieron cargar los nombres de Toast.')}</span>
                    <button type="button" onClick={load} className="font-bold underline min-h-[36px]">{tx('Try again', 'Reintentar')}</button>
                </div>
            )}
            {!loadErr && (!cards || !links) && <p className="text-sm text-dd-text-2">{tx('Loading…', 'Cargando…')}</p>}

            {cards && links && (
                <>
                    <div className="flex flex-wrap gap-1.5 text-xs" role="tablist">
                        {[
                            ['todo', tx(`To check (${(counts.none || 0) + (counts.auto || 0)})`, `Por revisar (${(counts.none || 0) + (counts.auto || 0)})`)],
                            ['all', tx(`All (${rows.length})`, `Todos (${rows.length})`)],
                            ['staff', tx(`By staff (${staffView.length})`, `Por persona (${staffView.length})`)],
                        ].map(([id, label]) => (
                            <button key={id} type="button" role="tab" aria-selected={filter === id} onClick={() => setFilter(id)}
                                className={`min-h-[36px] px-3 rounded-full border font-bold ${filter === id ? 'bg-dd-green text-white border-dd-green' : 'bg-white text-dd-text border-dd-line'}`}>
                                {label}
                            </button>
                        ))}
                    </div>
                    <p className="text-[11px] text-dd-text-2">
                        {tx('"Same first + last name" was paired automatically (middle names ignored) — check it is the same person. "Needs a match" counts as nobody until you pick someone.',
                            '"Mismo nombre y apellido" se emparejó solo (sin segundos nombres) — revisa que sea la misma persona. "Sin pareja" no cuenta como nadie hasta que elijas.')}
                    </p>

                    {filter !== 'staff' && shown.length === 0 && (
                        <p className="text-sm text-green-800 bg-green-50 border border-green-200 rounded-lg p-3">
                            {tx('Everyone is matched. ✓', 'Todos están emparejados. ✓')}
                        </p>
                    )}

                    {filter === 'staff' && (
                        <div className="space-y-2">
                            <input type="search" value={staffSearch} onChange={(e) => setStaffSearch(e.target.value)}
                                placeholder={tx('Search staff…', 'Buscar personal…')} aria-label={tx('Search staff', 'Buscar personal')}
                                className="w-full min-h-[40px] rounded-lg border border-dd-line bg-white px-3 text-sm" />
                            <ul className="space-y-2">
                                {staffView.filter((p) => !staffSearch.trim() || foldName(p.name).includes(foldName(staffSearch))).map((p) => (
                                    <li key={p.id} data-testid={`pos-staff-${p.id}`} className="rounded-lg border border-dd-line bg-white p-3 space-y-2">
                                        <div className="font-black text-dd-text">👤 {p.name}</div>
                                        {p.pos.length === 0 && (
                                            <div className="text-xs text-red-800">{tx('No Toast name counts as this person.', 'Ningún nombre de Toast cuenta como esta persona.')}</div>
                                        )}
                                        {p.pos.map((r) => {
                                            const st = STATUS[r.status];
                                            return (
                                                <div key={r.fold} className="rounded-md bg-dd-bg/50 border border-dd-line p-2 space-y-1.5">
                                                    <div className="flex flex-wrap items-center justify-between gap-2">
                                                        <span className="text-sm font-bold">🧾 {r.toastName}
                                                            {r.lastDate && <span className="ml-1 text-[11px] font-normal text-dd-text-2">· {tx('last', 'último')} {fmtDate(r.lastDate)}</span>}
                                                        </span>
                                                        <span className={`text-[11px] font-bold px-2 py-0.5 rounded-full border ${st.cls}`}>{isEs ? st.es : st.en}</span>
                                                    </div>
                                                    <div className="flex flex-wrap items-center gap-2">{picker(r)}</div>
                                                </div>
                                            );
                                        })}
                                        <div>
                                            <label className="sr-only" htmlFor={`pos-add-${p.id}`}>{tx(`Add a Toast name for ${p.name}`, `Agregar nombre de Toast para ${p.name}`)}</label>
                                            <select id={`pos-add-${p.id}`} value="" disabled={!!busy}
                                                onChange={(e) => { if (e.target.value) addPos(p, e.target.value); }}
                                                className="w-full min-h-[40px] rounded-lg border border-dashed border-dd-line bg-white px-2 text-sm text-dd-text-2">
                                                <option value="">{tx('＋ This person is also / instead Toast name…', '＋ Esta persona también / en cambio es en Toast…')}</option>
                                                {rows.filter((r) => r.appName !== p.name).map((r) => (
                                                    <option key={r.fold} value={r.fold}>
                                                        {r.toastName}{r.appName ? ` (${tx('now', 'ahora')}: ${r.appName})` : r.status === 'notstaff' ? ` (${tx('not staff', 'no es personal')})` : ''}
                                                    </option>
                                                ))}
                                            </select>
                                        </div>
                                    </li>
                                ))}
                            </ul>
                        </div>
                    )}

                    <ul className="space-y-2">
                        {(filter === 'staff' ? [] : shown).map((r) => {
                            const st = STATUS[r.status];
                            return (
                                <li key={r.fold} data-testid={`pos-row-${r.fold}`} className="rounded-lg border border-dd-line bg-white p-3 space-y-2">
                                    <div className="flex flex-wrap items-center justify-between gap-2">
                                        <div className="min-w-0">
                                            <div className="font-black text-dd-text truncate">🧾 {r.toastName}</div>
                                            <div className="text-[11px] text-dd-text-2">
                                                {r.dayCount > 0
                                                    ? tx(`${r.dayCount} day${r.dayCount === 1 ? '' : 's'} · last ${fmtDate(r.lastDate)} · ${r.stores.map(storeLbl).join(', ')}`,
                                                        `${r.dayCount} día${r.dayCount === 1 ? '' : 's'} · último ${fmtDate(r.lastDate)} · ${r.stores.map(storeLbl).join(', ')}`)
                                                    : tx(`No clock-ins in ${POS_MATCH_DAYS} days`, `Sin marcas en ${POS_MATCH_DAYS} días`)}
                                            </div>
                                        </div>
                                        <span className={`text-[11px] font-bold px-2 py-0.5 rounded-full border ${st.cls}`}>{isEs ? st.es : st.en}</span>
                                    </div>
                                    <div className="text-sm">
                                        {r.appName
                                            ? <>→ <b>{r.appName}</b></>
                                            : <span className="text-dd-text-2">{r.status === 'notstaff' ? tx('→ not matched to anyone', '→ no se empareja con nadie') : tx('→ nobody in the app', '→ nadie en la app')}</span>}
                                    </div>
                                    <div className="flex flex-wrap items-center gap-2">
                                        {picker(r)}
                                        {r.status === 'auto' && (
                                            <button type="button" disabled={busy === r.fold} onClick={() => save(r, String(r.staffId))}
                                                className="min-h-[40px] px-3 rounded-lg bg-dd-green text-white text-sm font-bold">
                                                {tx('✓ Correct', '✓ Correcto')}
                                            </button>
                                        )}
                                    </div>
                                    {r.link && (
                                        <div className="text-[10px] text-dd-text-2">
                                            {tx(`Set by ${r.link.by || '—'}`, `Por ${r.link.by || '—'}`)}{r.link.at ? ` · ${new Date(r.link.at).toLocaleDateString(isEs ? 'es-US' : 'en-US')}` : ''}
                                        </div>
                                    )}
                                </li>
                            );
                        })}
                    </ul>

                    {filter !== 'staff' && <details className="rounded-lg border border-dd-line bg-white p-3">
                        <summary className="text-sm font-bold text-dd-text cursor-pointer min-h-[32px]">
                            {tx(`Staff with no Toast clock-in in ${POS_MATCH_DAYS} days (${staffNoPos.length})`, `Personal sin marcas en Toast en ${POS_MATCH_DAYS} días (${staffNoPos.length})`)}
                        </summary>
                        <p className="text-[11px] text-dd-text-2 mt-1">
                            {tx("New hires, owners and people on leave show here. If someone works and is listed, their Toast name is in \"Needs a match\" above — pick them there.",
                                'Aquí aparecen nuevos, dueños y personas de permiso. Si alguien trabaja y aparece aquí, su nombre de Toast está arriba en "Sin pareja" — elígelo ahí.')}
                        </p>
                        <ul className="mt-2 text-sm columns-2 gap-4">
                            {staffNoPos.map((n) => <li key={n}>{n}</li>)}
                        </ul>
                    </details>}
                </>
            )}
        </div>
    );
}
