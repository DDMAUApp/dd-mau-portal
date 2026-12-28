// Toast Help — searchable manager how-to manual for the Toast POS terminals
// (Andrew 2026-12-28). Content + search live in src/data/toastManual.js.
// Access: canViewPosHelp (Admin → Staff toggle), gated in App.jsx.
import { useEffect, useMemo, useRef, useState } from 'react';
import { Search, X, ChevronLeft, ChevronRight, Lightbulb, AlertTriangle, LifeBuoy, MessageCircle } from 'lucide-react';
import {
    MANUAL_ARTICLES, MANUAL_CATEGORIES, QUICK_QUESTIONS, STARTER_NOTE, OWNER_LINE, MANUAL_EDITION,
    searchManual, getArticle, queryTokens,
} from '../data/toastManual';
import { useAiSearch } from '../data/aiSearch';
import { logMiss, loadMisses, clearMiss, missKey } from '../data/toastHelpMisses';

const CAT_BY_ID = Object.fromEntries(MANUAL_CATEGORIES.map(c => [c.id, c]));

// AI matching only when the plain search finds almost nothing.
const AI_BELOW = 2;
const AI_ITEMS = MANUAL_ARTICLES.map(a => ({
    id: a.id,
    name: a.title[0],
    category: CAT_BY_ID[a.cat]?.en || a.cat,
    subcat: a.keywords.slice(0, 5).join(' '),
}));

function ArticleRow({ a, L, onOpen }) {
    const cat = CAT_BY_ID[a.cat];
    return (
        <button type="button" onClick={() => onOpen(a.id)}
            className="w-full text-left flex items-center gap-3 px-3 py-3 bg-white hover:bg-dd-bg active:bg-dd-bg border-b border-dd-line last:border-b-0">
            <span className="text-xl shrink-0" aria-hidden>{cat?.icon || '📄'}</span>
            <span className="flex-1 min-w-0">
                <span className="block text-sm font-bold text-dd-text leading-snug">{L(a.title)}</span>
                <span className="block text-[11px] text-dd-text-2 truncate">{cat ? L([cat.en, cat.es]) : ''}</span>
            </span>
            <ChevronRight size={16} className="shrink-0 text-dd-text-2" />
        </button>
    );
}

function WarnBox({ text }) {
    return (
        <div className="mt-4 flex gap-2 rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-900">
            <AlertTriangle size={18} className="shrink-0 mt-0.5" />
            <span>{text}</span>
        </div>
    );
}

function ArticleView({ a, L, isEn, onBack, onOpen }) {
    const cat = CAT_BY_ID[a.cat];
    const related = MANUAL_ARTICLES.filter(x => x.cat === a.cat && x.id !== a.id).slice(0, 4);
    return (
        <div>
            <button type="button" onClick={onBack}
                className="inline-flex items-center gap-1 text-sm font-bold text-dd-green-700 mb-3 py-1">
                <ChevronLeft size={16} /> {isEn ? 'Back' : 'Atrás'}
            </button>
            <div className="text-[11px] font-black uppercase tracking-wider text-dd-text-2">{cat?.icon} {cat ? L([cat.en, cat.es]) : ''}</div>
            <h2 className="text-xl font-black text-dd-text leading-tight mt-1">{L(a.title)}</h2>
            {a.source === 'manual' ? (
                <p className="mt-1 text-[11px] text-dd-text-2">
                    {isEn ? 'DD Mau manual' : 'Manual de DD Mau'}{a.page ? ` · ${isEn ? 'p.' : 'pág.'} ${a.page}` : ''}
                    {a.perm ? ` · ${isEn ? 'Toast permission' : 'Permiso de Toast'} ${a.perm}` : ''}
                </p>
            ) : (
                <p className="mt-2 text-[11px] text-dd-text-2 italic">{L(STARTER_NOTE)}</p>
            )}

            {a.path && (
                <div className="mt-3 rounded-xl bg-dd-green-50 border border-dd-line px-3 py-2">
                    <div className="text-[10px] font-black uppercase tracking-wider text-dd-green-700">{isEn ? 'Buttons' : 'Botones'}</div>
                    <div className="text-sm font-bold text-dd-text leading-snug">{L(a.path)}</div>
                </div>
            )}

            {a.warn && a.warnFirst && <WarnBox text={L(a.warn)} />}

            <ol className="mt-4 space-y-3">
                {a.steps.map((s, i) => (
                    <li key={i} className="flex gap-3">
                        <span className="shrink-0 w-7 h-7 rounded-full bg-dd-green text-white text-sm font-black flex items-center justify-center tabular-nums">{i + 1}</span>
                        <span className="text-[15px] text-dd-text leading-snug pt-0.5">{L(s)}</span>
                    </li>
                ))}
            </ol>

            {a.warn && !a.warnFirst && <WarnBox text={L(a.warn)} />}
            {a.say && (
                <div className="mt-3 flex gap-2 rounded-xl border border-sky-200 bg-sky-50 p-3 text-sm text-sky-900">
                    <MessageCircle size={16} className="shrink-0 mt-0.5" />
                    <span><span className="font-black">{isEn ? 'Say: ' : 'Di: '}</span>{L(a.say)}</span>
                </div>
            )}
            {a.tips?.length > 0 && (
                <div className="mt-3 rounded-xl border border-amber-200 bg-amber-50 p-3 space-y-1.5">
                    {a.tips.map((t, i) => (
                        <div key={i} className="flex gap-2 text-sm text-amber-900">
                            <Lightbulb size={16} className="shrink-0 mt-0.5" />
                            <span>{L(t)}</span>
                        </div>
                    ))}
                </div>
            )}

            {related.length > 0 && (
                <div className="mt-6">
                    <div className="text-[11px] font-black uppercase tracking-wider text-dd-text-2 mb-1">{isEn ? 'Related' : 'Relacionado'}</div>
                    <div className="rounded-2xl border border-dd-line overflow-hidden">
                        {related.map(r => <ArticleRow key={r.id} a={r} L={L} onOpen={onOpen} />)}
                    </div>
                </div>
            )}
        </div>
    );
}

// Owner-only: questions managers searched that found nothing.
function MissesList({ isEn }) {
    const [open, setOpen] = useState(false);
    const [rows, setRows] = useState(null);
    const [err, setErr] = useState(false);
    useEffect(() => {
        if (!open) return;
        let alive = true;
        setErr(false);
        loadMisses().then(r => { if (alive) setRows(r); }).catch(() => { if (alive) setErr(true); });
        return () => { alive = false; };
    }, [open]);
    const remove = async (id) => {
        setRows(r => (r || []).filter(x => x.id !== id));
        try { await clearMiss(id); } catch { /* reappears on next open */ }
    };
    const when = (ts) => {
        const d = ts?.toDate?.();
        return d ? d.toLocaleDateString(isEn ? 'en-US' : 'es-US', { month: 'short', day: 'numeric' }) : '';
    };
    return (
        <div className="mt-6 rounded-2xl border border-dashed border-dd-line bg-white overflow-hidden">
            <button type="button" onClick={() => setOpen(o => !o)} aria-expanded={open}
                className="w-full flex items-center gap-3 px-3 py-3 text-left">
                <span className="text-xl" aria-hidden>🔎</span>
                <span className="flex-1">
                    <span className="block text-sm font-black text-dd-text">{isEn ? 'Searches with no answer' : 'Búsquedas sin respuesta'}</span>
                    <span className="block text-[11px] text-dd-text-2">{isEn ? 'Owners only — what managers looked for and didn\'t find' : 'Solo dueños — lo que buscaron y no encontraron'}</span>
                </span>
                <ChevronRight size={16} className={`text-dd-text-2 transition-transform ${open ? 'rotate-90' : ''}`} />
            </button>
            {open && (
                <div className="border-t border-dd-line">
                    {err && <div className="px-3 py-3 text-sm text-red-700">{isEn ? 'Could not load. Try again.' : 'No se pudo cargar. Intenta otra vez.'}</div>}
                    {!err && rows === null && <div className="px-3 py-3 text-sm text-dd-text-2">{isEn ? 'Loading…' : 'Cargando…'}</div>}
                    {!err && rows && rows.length === 0 && <div className="px-3 py-3 text-sm text-dd-text-2">{isEn ? 'Nothing yet.' : 'Nada todavía.'}</div>}
                    {!err && rows && rows.map(r => (
                        <div key={r.id} className="flex items-center gap-2 px-3 py-2 border-b border-dd-line last:border-b-0">
                            <div className="flex-1 min-w-0">
                                <div className="text-sm font-bold text-dd-text break-words">“{r.q}”</div>
                                <div className="text-[11px] text-dd-text-2">
                                    {(r.count || 1)}× · {when(r.lastAt)}{r.lastBy ? ` · ${r.lastBy}` : ''}
                                </div>
                            </div>
                            <button type="button" onClick={() => remove(r.id)} aria-label={isEn ? 'Clear' : 'Borrar'}
                                className="p-2 text-dd-text-2 active:scale-95"><X size={16} /></button>
                        </div>
                    ))}
                </div>
            )}
        </div>
    );
}

export default function ToastHelp({ language, staffName = '', isOwner = false }) {
    const isEn = language !== 'es';
    const L = (pair) => (Array.isArray(pair) ? (isEn ? pair[0] : (pair[1] || pair[0])) : pair);
    const [query, setQuery] = useState('');
    const [openId, setOpenId] = useState(null);
    const [openCat, setOpenCat] = useState(null);
    const topRef = useRef(null);

    const hasQuery = query.trim().length > 0;
    const results = useMemo(() => (hasQuery ? searchManual(query) : []), [query, hasQuery]);
    const wordCount = useMemo(() => queryTokens(query).length, [query]);
    const { loading: aiLoading, matchingIds } = useAiSearch({
        query, items: AI_ITEMS,
        enabled: hasQuery && results.length < AI_BELOW && wordCount >= 1,
        debounceMs: 600,
    });
    const aiResults = useMemo(() => {
        if (!Array.isArray(matchingIds)) return [];
        const have = new Set(results.map(r => r.article.id));
        return matchingIds.map(getArticle).filter(a => a && !have.has(a.id));
    }, [matchingIds, results]);

    // Save questions that found nothing (not even the AI), once the manager
    // stops typing — so the owner can add a how-to for them.
    const loggedRef = useRef(new Set());
    const noAnswer = hasQuery && results.length === 0 && aiResults.length === 0 && !aiLoading;
    useEffect(() => {
        if (!noAnswer) return;
        const key = missKey(query);
        if (!key || loggedRef.current.has(key)) return;
        const t = setTimeout(() => {
            loggedRef.current.add(key);
            logMiss({ query, staffName, language }).catch(() => { loggedRef.current.delete(key); });
        }, 2500);
        return () => clearTimeout(t);
    }, [noAnswer, query, staffName, language]);

    const article = openId ? getArticle(openId) : null;
    const open = (id) => setOpenId(id);
    useEffect(() => {
        topRef.current?.scrollIntoView?.({ block: 'start' });
    }, [openId]);

    return (
        <div className="max-w-2xl mx-auto px-3 pb-24" ref={topRef}>
            {article ? (
                <div className="pt-3">
                    <ArticleView a={article} L={L} isEn={isEn} onBack={() => setOpenId(null)} onOpen={open} />
                </div>
            ) : (
                <>
                    <div className="pt-3 flex items-center gap-2">
                        <LifeBuoy size={22} className="text-dd-green-700" />
                        <h1 className="text-xl font-black text-dd-text">{isEn ? 'Toast Help' : 'Ayuda de Toast'}</h1>
                    </div>
                    <p className="text-xs text-dd-text-2 mt-0.5">
                        {isEn ? 'How-tos for the Toast terminals (manager level).' : 'Cómo hacer cosas en las terminales de Toast (nivel gerente).'}
                    </p>

                    <div className="sticky top-0 z-10 pt-3 pb-2 bg-dd-bg">
                        <div className="relative">
                            <Search size={18} className="absolute left-3 top-1/2 -translate-y-1/2 text-dd-text-2" />
                            <input
                                type="search" value={query} onChange={(e) => setQuery(e.target.value)}
                                placeholder={isEn ? 'Ask a question — "how do I fix an offline printer"' : 'Haz una pregunta — "cómo arreglo una impresora"'}
                                aria-label={isEn ? 'Search Toast Help' : 'Buscar en Ayuda de Toast'}
                                className="w-full pl-10 pr-10 py-3 text-base rounded-xl border border-dd-line bg-white text-dd-text focus:border-dd-green focus:ring-1 focus:ring-dd-green-50 outline-none"
                            />
                            {hasQuery && (
                                <button type="button" onClick={() => setQuery('')} aria-label={isEn ? 'Clear' : 'Borrar'}
                                    className="absolute right-2 top-1/2 -translate-y-1/2 p-1.5 text-dd-text-2">
                                    <X size={18} />
                                </button>
                            )}
                        </div>
                    </div>

                    {hasQuery ? (
                        <div className="mt-1">
                            {results.length > 0 && (
                                <div className="rounded-2xl border border-dd-line overflow-hidden">
                                    {results.map(r => <ArticleRow key={r.article.id} a={r.article} L={L} onOpen={open} />)}
                                </div>
                            )}
                            {aiResults.length > 0 && (
                                <div className="mt-3">
                                    <div className="text-[11px] font-black uppercase tracking-wider text-dd-text-2 mb-1">{isEn ? 'Maybe one of these' : 'Tal vez uno de estos'}</div>
                                    <div className="rounded-2xl border border-dd-line overflow-hidden">
                                        {aiResults.map(a => <ArticleRow key={a.id} a={a} L={L} onOpen={open} />)}
                                    </div>
                                </div>
                            )}
                            {results.length === 0 && aiResults.length === 0 && (
                                <div className="mt-4 text-center text-sm text-dd-text-2">
                                    {aiLoading
                                        ? (isEn ? 'Looking…' : 'Buscando…')
                                        : (isEn ? 'No how-to for that yet. Try other words, or ask the owner.' : 'Todavía no hay guía para eso. Prueba otras palabras o pregúntale al dueño.')}
                                </div>
                            )}
                        </div>
                    ) : (
                        <>
                            <div className="mt-2 flex flex-wrap gap-2">
                                {QUICK_QUESTIONS.map(([en, es, id]) => (
                                    <button key={id} type="button" onClick={() => open(id)}
                                        className="px-3 py-2 rounded-full bg-white border border-dd-line text-sm font-bold text-dd-text active:scale-95">
                                        {isEn ? en : es}
                                    </button>
                                ))}
                            </div>
                            <div className="mt-5 space-y-2">
                                {MANUAL_CATEGORIES.map(c => {
                                    const list = MANUAL_ARTICLES.filter(a => a.cat === c.id);
                                    if (!list.length) return null;
                                    const isOpen = openCat === c.id;
                                    return (
                                        <div key={c.id} className="rounded-2xl border border-dd-line bg-white overflow-hidden">
                                            <button type="button" onClick={() => setOpenCat(isOpen ? null : c.id)}
                                                aria-expanded={isOpen}
                                                className="w-full flex items-center gap-3 px-3 py-3 text-left">
                                                <span className="text-xl" aria-hidden>{c.icon}</span>
                                                <span className="flex-1 text-sm font-black text-dd-text">{L([c.en, c.es])}</span>
                                                <span className="text-xs font-bold text-dd-text-2 tabular-nums">{list.length}</span>
                                                <ChevronRight size={16} className={`text-dd-text-2 transition-transform ${isOpen ? 'rotate-90' : ''}`} />
                                            </button>
                                            {isOpen && (
                                                <div className="border-t border-dd-line">
                                                    {list.map(a => <ArticleRow key={a.id} a={a} L={L} onOpen={open} />)}
                                                </div>
                                            )}
                                        </div>
                                    );
                                })}
                            </div>
                        </>
                    )}
                    {isOwner && !hasQuery && <MissesList isEn={isEn} />}
                    <p className="mt-6 text-[11px] text-dd-text-2 text-center">
                        {L(OWNER_LINE)}
                        <span className="block mt-1">{MANUAL_EDITION}</span>
                    </p>
                </>
            )}
        </div>
    );
}
