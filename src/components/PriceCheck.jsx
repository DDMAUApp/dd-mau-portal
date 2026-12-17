// Admin → Price check. Read the prices printed on a menu (the one on the TVs, or an
// uploaded PDF/photo) and compare them with what the POS charges, store by store.
//
// Andrew 2026-12-14: "make this a tab in the admin page so next time we can just
// upload and you pull … prepared for SAAS multitenant and the different pos".
// The POS side comes from src/data/pos (Toast today). Matching never guesses: rows
// show exactly which POS item they were compared with, unsure ones say "check", and
// the owner's own matches are remembered per store.
import { useEffect, useMemo, useState } from 'react';
import { POS_LOCATIONS, loadCatalog, posLabel } from '../data/pos';
import { comparePrices, summarize, defaultMenus, lineKey, rowDelta, tokens } from '../data/priceCheck';
import {
    uploadMenuFiles, tvMenuImages, uploadTvImages, readMenuPrices, saveCheck, updateCheckReads,
    watchHistory, watchMatches, saveMatch, MAX_MENU_FILES,
} from '../data/priceCheckStore';
import { toast } from '../toast';

const money = (v) => (v === null || v === undefined ? '—' : `$${Number(v).toFixed(2).replace(/\.00$/, '')}`);
const when = (iso) => (iso ? new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'America/Chicago' }) : '');

const STATUS = {
    different: { en: 'Different', es: 'Diferente', tone: 'bg-red-100 text-red-800 border-red-300' },
    unmatched: { en: 'Not matched', es: 'Sin pareja', tone: 'bg-amber-100 text-amber-800 border-amber-300' },
    same: { en: 'Same', es: 'Igual', tone: 'bg-green-100 text-green-800 border-green-300' },
    skipped: { en: 'Skipped', es: 'Omitido', tone: 'bg-gray-100 text-gray-600 border-gray-300' },
};

export default function PriceCheck({ language = 'en', staffName }) {
    const isEs = language === 'es';
    const tx = (en, es) => (isEs ? es : en);
    const [stores, setStores] = useState(POS_LOCATIONS.map((l) => l.id));
    const [source, setSource] = useState('tv');
    const [files, setFiles] = useState([]);
    const [busy, setBusy] = useState('');
    const [error, setError] = useState('');
    const [history, setHistory] = useState(null);
    const [check, setCheck] = useState(null);

    useEffect(() => watchHistory(setHistory), []);

    const run = async () => {
        setError('');
        const picked = POS_LOCATIONS.filter((l) => stores.includes(l.id));
        if (!picked.length) { setError(tx('Pick at least one store.', 'Elige al menos una tienda.')); return; }
        try {
            let reads;
            if (source === 'upload') {
                if (!files.length) { setError(tx('Pick a menu file.', 'Elige un archivo del menú.')); return; }
                setBusy(tx('Uploading the menu…', 'Subiendo el menú…'));
                const up = await uploadMenuFiles(files);
                setBusy(tx('Reading every price on the menu. This takes about a minute…', 'Leyendo cada precio del menú. Tarda como un minuto…'));
                const lines = await readMenuPrices(up.map((u) => u.url));
                reads = [{ key: 'upload', label: files.map((f) => f.name).join(', ').slice(0, 120), stores: picked.map((l) => l.id), urls: up.map((u) => u.path), lines }];
            } else {
                setBusy(tx('Copying the menus on the TVs…', 'Copiando los menús de las TVs…'));
                const perStore = [];
                for (const l of picked) {
                    const screens = await tvMenuImages(l.id);
                    if (!screens.length) throw new Error(tx(`No menu images on the ${l.label} TVs.`, `No hay imágenes de menú en las TVs de ${l.label}.`));
                    perStore.push({ l, screens, up: await uploadTvImages(screens) });
                }
                setBusy(tx('Reading every price on the TV menus. This takes about a minute…', 'Leyendo cada precio de los menús de TV. Tarda como un minuto…'));
                reads = await Promise.all(perStore.map(async ({ l, screens, up }) => ({
                    key: `tv_${l.id}`,
                    label: tx(`${l.label} TVs (${screens.map((s) => s.screen).join(', ')})`, `TVs de ${l.label}`),
                    stores: [l.id],
                    urls: up.map((u) => u.path),
                    lines: await readMenuPrices(up.map((u) => u.url)),
                })));
            }
            if (!reads.some((r) => r.lines.length)) throw new Error(tx('No prices found on that menu.', 'No se encontraron precios en ese menú.'));
            setBusy(tx('Saving…', 'Guardando…'));
            const src = source === 'upload' ? 'upload' : 'tv';
            const id = await saveCheck({ source: src, reads, by: staffName });
            setCheck({ id, source: src, reads, createdAtIso: new Date().toISOString(), createdBy: staffName });
        } catch (e) {
            console.warn('price check failed', e);
            setError(e?.message || tx('Something went wrong. Try again.', 'Algo salió mal. Intenta de nuevo.'));
        } finally {
            setBusy('');
        }
    };

    if (check) return <Results check={check} setCheck={setCheck} isEs={isEs} staffName={staffName} onBack={() => setCheck(null)} />;

    return (
        <div className="glass-card p-4 space-y-4">
            <div>
                <h3 className="font-bold">💲 {tx('Price check', 'Revisar precios')}</h3>
                <p className="text-xs text-gray-600">{tx(
                    'Reads every price on a menu and compares it with what the registers charge. Nothing in the POS is changed.',
                    'Lee cada precio de un menú y lo compara con lo que cobran las cajas. No se cambia nada en el POS.',
                )}</p>
            </div>

            <fieldset className="space-y-1">
                <legend className="text-sm font-bold">{tx('Stores', 'Tiendas')}</legend>
                {POS_LOCATIONS.map((l) => (
                    <label key={l.id} className="flex items-center gap-2 text-sm">
                        <input type="checkbox" checked={stores.includes(l.id)} onChange={(e) => setStores((s) => (e.target.checked ? [...s, l.id] : s.filter((x) => x !== l.id)))} />
                        {l.label} <span className="text-xs text-gray-500">· {posLabel(l)}</span>
                    </label>
                ))}
            </fieldset>

            <fieldset className="space-y-2">
                <legend className="text-sm font-bold">{tx('Which menu', 'Qué menú')}</legend>
                <label className="flex items-start gap-2 text-sm">
                    <input type="radio" name="pc-src" checked={source === 'tv'} onChange={() => setSource('tv')} className="mt-1" />
                    <span>{tx('The menu on the TVs now', 'El menú en las TVs ahora')}<span className="block text-xs text-gray-500">{tx('Each store is checked against its own TVs.', 'Cada tienda se compara con sus propias TVs.')}</span></span>
                </label>
                <label className="flex items-start gap-2 text-sm">
                    <input type="radio" name="pc-src" checked={source === 'upload'} onChange={() => setSource('upload')} className="mt-1" />
                    <span>{tx('Upload a menu (PDF or photo)', 'Subir un menú (PDF o foto)')}<span className="block text-xs text-gray-500">{tx(`Up to ${MAX_MENU_FILES} files. A new menu before it goes up works too.`, `Hasta ${MAX_MENU_FILES} archivos. También sirve un menú nuevo antes de ponerlo.`)}</span></span>
                </label>
                {source === 'upload' && (
                    <input type="file" multiple accept="application/pdf,image/png,image/jpeg" aria-label={tx('Menu files', 'Archivos del menú')}
                        onChange={(e) => setFiles(Array.from(e.target.files || []).slice(0, MAX_MENU_FILES))} className="block text-sm" />
                )}
            </fieldset>

            {error && <p className="text-sm font-bold text-red-700" role="alert">{error}</p>}
            {busy
                ? <p className="text-sm font-bold text-dd-green" role="status">⏳ {busy}</p>
                : <button onClick={run} className="w-full py-3 rounded-lg bg-dd-green text-white font-bold">{tx('Read the menu and compare', 'Leer el menú y comparar')}</button>}

            <div className="space-y-1">
                <p className="text-sm font-bold">{tx('Earlier checks', 'Revisiones anteriores')}</p>
                {history === null && <p className="text-xs text-gray-500">{tx('Loading…', 'Cargando…')}</p>}
                {history?.length === 0 && <p className="text-xs text-gray-500">{tx('None yet.', 'Ninguna todavía.')}</p>}
                {history?.map((h) => (
                    <button key={h.id} onClick={() => setCheck(h)} className="w-full text-left p-2 rounded-lg border border-gray-200 bg-white text-sm">
                        <b>{when(h.createdAtIso)}</b> · {(h.reads || []).map((r) => r.label).join(' · ')}
                        <span className="block text-xs text-gray-500">{(h.reads || []).reduce((n, r) => n + (r.lines?.length || 0), 0)} {tx('prices read', 'precios leídos')}{h.createdBy ? ` · ${h.createdBy}` : ''}</span>
                    </button>
                ))}
            </div>
        </div>
    );
}

// ── Results for one check ───────────────────────────────────────────────────
function Results({ check, setCheck, isEs, staffName, onBack }) {
    const tx = (en, es) => (isEs ? es : en);
    const storeIds = [...new Set((check.reads || []).flatMap((r) => r.stores || []))];
    const storeList = POS_LOCATIONS.filter((l) => storeIds.includes(l.id));
    const [storeId, setStoreId] = useState(storeList[0]?.id);
    const [catalogs, setCatalogs] = useState({});
    const [matches, setMatches] = useState({});
    const [menus, setMenus] = useState({});
    const [filter, setFilter] = useState('attention');
    const [open, setOpen] = useState(null);
    const [exporting, setExporting] = useState(false);

    useEffect(() => {
        let alive = true;
        storeList.forEach((l) => {
            loadCatalog(l)
                .then((c) => alive && setCatalogs((m) => ({ ...m, [l.id]: c })))
                .catch((e) => alive && setCatalogs((m) => ({ ...m, [l.id]: { error: e?.message || 'Could not load POS prices.' } })));
        });
        const offs = storeList.map((l) => watchMatches(l.id, (map) => setMatches((m) => ({ ...m, [l.id]: map }))));
        return () => { alive = false; offs.forEach((f) => f()); };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [check.id]);

    const rowsFor = (id) => {
        const cat = catalogs[id];
        const read = (check.reads || []).find((r) => (r.stores || []).includes(id));
        if (!cat || cat.error || !read) return null;
        return comparePrices(read.lines, cat, { menus: menus[id] || defaultMenus(cat), saved: matches[id] || {} });
    };
    const store = storeList.find((l) => l.id === storeId);
    const cat = catalogs[storeId];
    const rows = useMemo(() => rowsFor(storeId), [storeId, catalogs, matches, menus, check]); // eslint-disable-line react-hooks/exhaustive-deps
    const sum = summarize(rows || []);
    const shown = (rows || []).filter((r) => (filter === 'all' ? true
        : filter === 'attention' ? (r.status === 'different' || r.status === 'unmatched' || (r.check && r.status !== 'skipped'))
            : r.status === filter));

    const editLine = async (row, patch) => {
        const reads = check.reads.map((r) => ((r.stores || []).includes(storeId)
            ? { ...r, lines: r.lines.map((ln, i) => (i === row.index ? { ...ln, ...patch } : ln)) } : r));
        setCheck({ ...check, reads });
        try { await updateCheckReads(check.id, reads, staffName); } catch { toast(tx('Could not save. Try again.', 'No se pudo guardar.'), { kind: 'error' }); }
    };
    const remember = async (row, match) => {
        try { await saveMatch(storeId, row.key, match, staffName); } catch { toast(tx('Could not save. Try again.', 'No se pudo guardar.'), { kind: 'error' }); }
    };

    const exportXlsx = async () => {
        setExporting(true);
        try {
            const { buildWorkbook } = await import('../data/priceCheckExport');
            const { downloadFile } = await import('../capacitor-bridge');
            const data = storeList.map((l) => ({ label: l.label, fetchedAt: catalogs[l.id]?.fetchedAt ? when(catalogs[l.id].fetchedAt) : '', rows: rowsFor(l.id) || [] }));
            const wb = await buildWorkbook(data, { posLabel: posLabel(storeList[0]), readAt: when(check.createdAtIso) });
            const buf = await wb.xlsx.writeBuffer();
            await downloadFile({ data: buf, fileName: `price-check-${(check.createdAtIso || '').slice(0, 10)}.xlsx`, mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
        } catch (e) {
            console.warn('price check export failed', e);
            toast(tx('Could not make the spreadsheet.', 'No se pudo crear la hoja.'), { kind: 'error' });
        } finally { setExporting(false); }
    };

    const chips = [
        ['attention', tx('Needs a look', 'Revisar'), sum.different + sum.unmatched + sum.check],
        ['different', STATUS.different[isEs ? 'es' : 'en'], sum.different],
        ['unmatched', STATUS.unmatched[isEs ? 'es' : 'en'], sum.unmatched],
        ['same', STATUS.same[isEs ? 'es' : 'en'], sum.same],
        ['skipped', STATUS.skipped[isEs ? 'es' : 'en'], sum.skipped],
        ['all', tx('All', 'Todo'), sum.total],
    ];

    return (
        <div className="glass-card p-4 space-y-3">
            <div className="flex items-center gap-2">
                <button onClick={onBack} className="px-3 py-2 rounded-lg bg-gray-200 text-sm font-bold">← {tx('Back', 'Atrás')}</button>
                <h3 className="flex-1 font-bold">💲 {tx('Price check', 'Revisar precios')} · {when(check.createdAtIso)}</h3>
                <button onClick={exportXlsx} disabled={exporting || !rows} className="px-3 py-2 rounded-lg bg-dd-green text-white text-sm font-bold disabled:opacity-40">{exporting ? '…' : tx('Excel', 'Excel')}</button>
            </div>

            {storeList.length > 1 && (
                <div className="flex gap-2">
                    {storeList.map((l) => (
                        <button key={l.id} onClick={() => { setStoreId(l.id); setOpen(null); }} aria-pressed={storeId === l.id}
                            className={`px-3 py-2 rounded-lg text-sm font-bold ${storeId === l.id ? 'bg-dd-green text-white' : 'bg-gray-200'}`}>{l.label}</button>
                    ))}
                </div>
            )}

            {!cat && <p className="text-sm text-gray-500">{tx(`Loading ${posLabel(store)} prices…`, `Cargando precios de ${posLabel(store)}…`)}</p>}
            {cat?.error && <p className="text-sm font-bold text-red-700" role="alert">{cat.error}</p>}
            {cat && !cat.error && (
                <>
                    <p className="text-xs text-gray-600">
                        {tx(`${posLabel(store)} prices published ${when(cat.fetchedAt)}. Menu: ${(check.reads.find((r) => r.stores.includes(storeId)) || {}).label || ''}.`,
                            `Precios de ${posLabel(store)} publicados ${when(cat.fetchedAt)}.`)}
                    </p>
                    <details className="text-xs">
                        <summary className="cursor-pointer text-gray-600">{tx(`Compared ${posLabel(store)} menus`, 'Menús comparados')}: {(menus[storeId] || defaultMenus(cat)).join(', ')}</summary>
                        <div className="mt-1 space-y-1">
                            {cat.menus.map((m) => {
                                const on = (menus[storeId] || defaultMenus(cat)).includes(m);
                                return (
                                    <label key={m} className="flex items-center gap-2">
                                        <input type="checkbox" checked={on} onChange={(e) => {
                                            const cur = menus[storeId] || defaultMenus(cat);
                                            setMenus((x) => ({ ...x, [storeId]: e.target.checked ? [...cur, m] : cur.filter((y) => y !== m) }));
                                        }} />{m}
                                    </label>
                                );
                            })}
                        </div>
                    </details>
                    <div className="flex flex-wrap gap-1.5">
                        {chips.map(([k, label, n]) => (
                            <button key={k} onClick={() => setFilter(k)} aria-pressed={filter === k}
                                className={`px-2.5 py-1.5 rounded-full text-xs font-bold border ${filter === k ? 'bg-gray-800 text-white border-gray-800' : 'bg-white border-gray-300'}`}>{label} {n}</button>
                        ))}
                    </div>
                    {sum.different === 0 && sum.unmatched === 0 && <p className="text-sm font-bold text-green-800">✓ {tx(`Every matched price is the same in ${posLabel(store)}.`, `Cada precio emparejado es igual en ${posLabel(store)}.`)}</p>}
                    <div className="space-y-1">
                        {shown.length === 0 && <p className="text-xs text-gray-500">{tx('Nothing here.', 'Nada aquí.')}</p>}
                        {shown.map((r) => (
                            <Row key={`${storeId}:${r.index}`} row={r} isEs={isEs} open={open === r.index} onToggle={() => setOpen(open === r.index ? null : r.index)}
                                catalog={cat} store={store} onEdit={(p) => editLine(r, p)} onRemember={(m) => remember(r, m)} />
                        ))}
                    </div>
                </>
            )}
        </div>
    );
}

function Row({ row, isEs, open, onToggle, catalog, store, onEdit, onRemember }) {
    const tx = (en, es) => (isEs ? es : en);
    const st = STATUS[row.status];
    const delta = rowDelta(row);
    const [picking, setPicking] = useState(false);
    const [price, setPrice] = useState(String(row.line.price));
    useEffect(() => { setPrice(String(row.line.price)); }, [row.line.price]);
    const name = `${row.line.item}${row.line.option ? ` · ${row.line.option}` : ''}`;
    const pos = posLabel(store);
    return (
        <div className="bg-white rounded-xl border border-gray-200 overflow-hidden">
            <button onClick={onToggle} aria-expanded={open} className="w-full p-2.5 flex items-center gap-2 text-left">
                <span className="flex-1 min-w-0">
                    <span className="block text-sm font-bold truncate">{name}{row.line.kind === 'addon' ? <span className="text-xs font-normal text-gray-500"> ({tx('add-on', 'extra')})</span> : null}</span>
                    <span className="block text-xs text-gray-500 truncate">{row.line.section}</span>
                </span>
                <span className="text-right text-xs tabular-nums">
                    <span className="block">{tx('Menu', 'Menú')} <b>{money(row.line.price)}</b></span>
                    <span className="block">{pos} <b>{row.targets.length ? row.targets.map((t) => money(t.posPrice)).filter((v, i, a) => a.indexOf(v) === i).join(' / ') : '—'}</b></span>
                </span>
                <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded border ${st.tone}`}>
                    {st[isEs ? 'es' : 'en']}{delta ? ` ${delta > 0 ? '+' : ''}${delta.toFixed(2)}` : ''}{row.check && row.status !== 'skipped' ? ` · ${tx('check', 'revisar')}` : ''}
                </span>
            </button>
            {open && (
                <div className="p-3 border-t border-gray-100 space-y-2 text-sm">
                    {row.line.unsure && <p className="text-xs font-bold text-amber-700">{tx('The reader was unsure about this line. Check the price on the menu.', 'El lector no estaba seguro de esta línea. Revisa el precio en el menú.')}</p>}
                    <div>
                        <p className="text-xs font-bold text-gray-600">{tx(`Compared with in ${pos}`, `Comparado en ${pos}`)}{row.source === 'saved' ? tx(' (your match)', ' (tu pareja)') : ''}:</p>
                        {row.status === 'skipped' && <p className="text-xs text-gray-600">{tx('You chose to skip this line.', 'Elegiste omitir esta línea.')}</p>}
                        {row.status !== 'skipped' && row.targets.length === 0 && <p className="text-xs text-gray-600">{tx(`No ${pos} item found. Pick one below, or skip the line.`, `No se encontró en ${pos}. Elige uno abajo u omite la línea.`)}</p>}
                        {row.targets.map((t, i) => (
                            <p key={i} className="text-xs">
                                <b>{t.itemName}</b>{t.optionName ? ` + ${t.optionName}` : ''} · {money(t.posPrice)}
                                <span className="text-gray-500"> · {t.menu}{t.group ? ` / ${t.group}` : ''} · #{String(t.itemId).slice(-8)}</span>
                                {t.loose ? <span className="text-amber-700 font-bold"> · {tx('close name, check', 'nombre parecido, revisa')}</span> : null}
                                {t.missing ? <span className="text-red-700 font-bold"> · {tx('option no longer there', 'opción ya no existe')}</span> : null}
                            </p>
                        ))}
                    </div>
                    <div className="flex flex-wrap gap-2">
                        {row.targets.length > 0 && row.source !== 'saved' && (
                            <button onClick={() => onRemember({ targets: row.targets.map((t) => ({ itemId: t.itemId, optionName: t.optionName || null })) })}
                                className="px-3 py-1.5 rounded-lg bg-dd-green text-white text-xs font-bold">{tx('Right match, remember it', 'Pareja correcta, recordar')}</button>
                        )}
                        <button onClick={() => setPicking((p) => !p)} className="px-3 py-1.5 rounded-lg bg-gray-200 text-xs font-bold">{tx(`Pick the ${pos} item`, `Elegir en ${pos}`)}</button>
                        {row.status !== 'skipped' && <button onClick={() => onRemember({ skip: true })} className="px-3 py-1.5 rounded-lg bg-gray-200 text-xs font-bold">{tx('Skip this line', 'Omitir línea')}</button>}
                        {row.source === 'saved' && <button onClick={() => onRemember(null)} className="px-3 py-1.5 rounded-lg bg-gray-200 text-xs font-bold">{tx('Forget my match', 'Olvidar mi pareja')}</button>}
                    </div>
                    <div className="flex items-center gap-2 text-xs">
                        <label htmlFor={`pc-price-${row.index}`} className="text-gray-600">{tx('Menu price read wrong? Fix it:', '¿Precio mal leído? Corrígelo:')}</label>
                        <input id={`pc-price-${row.index}`} type="number" inputMode="decimal" step="0.01" value={price} onChange={(e) => setPrice(e.target.value)} className="w-20 px-2 py-1 border border-gray-300 rounded" />
                        {Number(price) !== row.line.price && Number.isFinite(Number(price)) && price !== '' && (
                            <button onClick={() => onEdit({ price: Math.round(Number(price) * 100) / 100, unsure: false })} className="px-2 py-1 rounded bg-dd-green text-white font-bold">{tx('Save', 'Guardar')}</button>
                        )}
                    </div>
                    {picking && <Picker catalog={catalog} isEs={isEs} pos={pos} line={row.line} onDone={(targets) => { setPicking(false); if (targets.length) onRemember({ targets }); }} />}
                </div>
            )}
        </div>
    );
}

// Search every POS item (all menus) and pick the item, and the option if the price
// comes from one. Several picks = compare against each (e.g. the same price on three bowls).
function Picker({ catalog, isEs, pos, line, onDone }) {
    const tx = (en, es) => (isEs ? es : en);
    const [q, setQ] = useState(line.item);
    const [item, setItem] = useState(null);
    const [picks, setPicks] = useState([]);
    const found = useMemo(() => {
        const want = tokens(q);
        if (!want.length) return [];
        return catalog.items
            .map((it) => ({ it, n: want.filter((t) => tokens(`${it.name} ${it.group}`).some((h) => h.startsWith(t))).length }))
            .filter((x) => x.n > 0)
            .sort((a, b) => b.n - a.n || a.it.name.localeCompare(b.it.name))
            .slice(0, 30)
            .map((x) => x.it);
    }, [q, catalog]);
    const add = (it, opt) => { setPicks((p) => [...p, { itemId: it.id, optionName: opt, label: `${it.name}${opt ? ` + ${opt}` : ''}` }]); setItem(null); };
    return (
        <div className="rounded-lg border border-gray-300 p-2 space-y-2 bg-gray-50">
            <input type="search" value={q} onChange={(e) => { setQ(e.target.value); setItem(null); }} aria-label={tx(`Search ${pos} items`, `Buscar en ${pos}`)} className="w-full px-2 py-2 border border-gray-300 rounded text-sm" />
            {picks.length > 0 && <p className="text-xs"><b>{tx('Picked', 'Elegido')}:</b> {picks.map((p) => p.label).join('; ')}</p>}
            {!item && (
                <div className="max-h-64 overflow-y-auto space-y-1">
                    {found.length === 0 && <p className="text-xs text-gray-500">{tx('No items found.', 'Sin resultados.')}</p>}
                    {found.map((it) => (
                        <button key={it.id} onClick={() => (it.optionGroups.length ? setItem(it) : add(it, null))} className="w-full text-left px-2 py-1.5 rounded bg-white border border-gray-200 text-xs">
                            <b>{it.name}</b> · {money(it.price)} <span className="text-gray-500">· {it.menu} / {it.group} · #{String(it.id).slice(-8)}</span>
                        </button>
                    ))}
                </div>
            )}
            {item && (
                <div className="space-y-1">
                    <p className="text-xs font-bold">{item.name} · {money(item.price)} — {tx('which choice is this price?', '¿qué opción es este precio?')}</p>
                    <button onClick={() => add(item, null)} className="w-full text-left px-2 py-1.5 rounded bg-white border border-gray-200 text-xs">{tx('The item itself (no choice)', 'El artículo (sin opción)')}</button>
                    <div className="max-h-64 overflow-y-auto space-y-1">
                        {item.optionGroups.map((g) => (
                            <div key={g.id}>
                                <p className="text-[11px] text-gray-500 mt-1">{g.name}</p>
                                {g.options.map((o, i) => (
                                    <button key={i} onClick={() => add(item, o.name)} className="w-full text-left px-2 py-1 rounded bg-white border border-gray-200 text-xs">
                                        {o.name} · {line.kind === 'addon' ? money(o.price) : `${money((item.price || 0) + (o.price || 0))}`}
                                    </button>
                                ))}
                            </div>
                        ))}
                    </div>
                    <button onClick={() => setItem(null)} className="text-xs underline">{tx('Back to the list', 'Volver a la lista')}</button>
                </div>
            )}
            <div className="flex gap-2">
                <button disabled={!picks.length} onClick={() => onDone(picks.map(({ itemId, optionName }) => ({ itemId, optionName })))} className="px-3 py-1.5 rounded-lg bg-dd-green text-white text-xs font-bold disabled:opacity-40">{tx('Save match', 'Guardar pareja')}</button>
                <button onClick={() => onDone([])} className="px-3 py-1.5 rounded-lg bg-gray-200 text-xs font-bold">{tx('Cancel', 'Cancelar')}</button>
            </div>
        </div>
    );
}

export { lineKey };
