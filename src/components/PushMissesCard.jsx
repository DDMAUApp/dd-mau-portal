// "Didn't reach" (2026-12-22, notifications deep dive). Who alerts couldn't
// reach in the last 7 days — no phone connected, or Apple/Google turned it
// down — so a manager can tell them in person. Important chats and schedule
// changes are listed one by one. Reads the server's daily tally
// (/push_misses/{YYYY-MM-DD}, functions/index.js recordPushMiss): 7 small docs.
import { useEffect, useMemo, useState } from 'react';
import { doc, getDoc } from 'firebase/firestore';
import { db } from '../firebase';
import { NOTIFICATION_TYPES } from '../data/notificationTypes';

const DAYS = 7;

export function lastDays(n = DAYS, now = Date.now()) {
    const out = [];
    for (let i = 0; i < n; i++) out.push(new Date(now - i * 86400000).toLocaleDateString('en-CA', { timeZone: 'America/Chicago' }));
    return [...new Set(out)];
}

// Pure: 7 day docs → { people: [{name, count, types:{}}], items: [] } newest first.
export function summarizeMisses(dayDocs) {
    const byName = {};
    const items = [];
    for (const d of dayDocs || []) {
        if (!d) continue;
        for (const [name, v] of Object.entries(d.byStaff || {})) {
            const p = byName[name] || (byName[name] = { name, count: 0, types: {}, lastAt: 0 });
            p.count += Number(v?.count) || 0;
            for (const [t, n] of Object.entries(v?.types || {})) p.types[t] = (p.types[t] || 0) + (Number(n) || 0);
            p.lastAt = Math.max(p.lastAt, Number(v?.lastAt) || 0);
        }
        for (const it of d.items || []) if (it && it.name) items.push(it);
    }
    return {
        people: Object.values(byName).filter((p) => p.count > 0).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
        items: items.sort((a, b) => (b.at || 0) - (a.at || 0)),
    };
}

// Types the server sends that aren't in the opt-out registry.
const EXTRA = {
    eighty_six_new: ['86: item out', '86: producto agotado'],
    eighty_six_back: ['86: back in stock', '86: disponible otra vez'],
    health_reminder: ['Health reminder', 'Recordatorio de salud'],
    cover_request: ['Cover request', 'Pedido de cobertura'],
    training_assigned: ['Training assigned', 'Capacitación asignada'],
};
const typeLabel = (id, es) => {
    const t = NOTIFICATION_TYPES.find((x) => x.id === id);
    if (t) return es ? t.es : t.en;
    if (EXTRA[id]) return EXTRA[id][es ? 1 : 0];
    return String(id || '').replace(/_/g, ' ');
};

export default function PushMissesCard({ language = 'en', startOpen = false }) {
    const es = language === 'es';
    const tx = (a, b) => (es ? b : a);
    const [open, setOpen] = useState(startOpen);
    const [docs, setDocs] = useState(null);
    const [failed, setFailed] = useState(false);

    useEffect(() => {
        if (!open) return undefined;
        let gone = false;
        Promise.all(lastDays().map((day) => getDoc(doc(db, 'push_misses', day)).then((s) => (s.exists() ? s.data() : null))))
            .then((d) => { if (!gone) { setDocs(d); setFailed(false); } })
            .catch((e) => { console.warn('push misses failed:', e?.message); if (!gone) setFailed(true); });
        return () => { gone = true; };
    }, [open]);

    const sum = useMemo(() => (docs ? summarizeMisses(docs) : null), [docs]);
    const total = sum ? sum.people.reduce((n, p) => n + p.count, 0) : 0;
    const when = (ms) => new Date(ms).toLocaleString(es ? 'es-US' : 'en-US', { timeZone: 'America/Chicago', weekday: 'short', hour: 'numeric', minute: '2-digit' });

    return (
        <section className="bg-white border border-dd-line rounded-2xl overflow-hidden">
            <button onClick={() => setOpen((v) => !v)} aria-expanded={open} className="w-full min-h-[52px] px-4 py-3 flex items-center gap-3 text-left">
                <span className="flex-1 min-w-0">
                    <span className="block text-base font-black text-dd-text">{tx('Alerts that didn’t reach anyone', 'Avisos que no llegaron')}</span>
                    <span className="block text-[13px] text-dd-text-2">
                        {sum ? tx(`Last 7 days · ${total} alerts · ${sum.people.length} people`, `Últimos 7 días · ${total} avisos · ${sum.people.length} personas`) : tx('Last 7 days', 'Últimos 7 días')}
                    </span>
                </span>
                <span className="text-dd-text-2" aria-hidden="true">{open ? '▾' : '▸'}</span>
            </button>
            {open && (
                <div className="border-t border-dd-line px-4 py-3 space-y-4">
                    {!sum && <p className="text-sm text-dd-text-2">{failed ? tx('Could not load. Check your connection.', 'No se pudo cargar. Revisa tu conexión.') : tx('Loading…', 'Cargando…')}</p>}
                    {sum && sum.people.length === 0 && <p className="text-sm text-dd-text-2">{tx('Every alert reached a device. 🎉', 'Todos los avisos llegaron a un dispositivo. 🎉')}</p>}
                    {sum && sum.items.length > 0 && (
                        <div>
                            <h3 className="text-sm font-black text-red-700">❗ {tx('Important messages and schedule changes', 'Mensajes importantes y cambios de horario')} ({sum.items.length})</h3>
                            <p className="text-[12px] text-dd-text-2 mb-1">{tx('These people never got the alert. Tell them in person.', 'Estas personas nunca recibieron el aviso. Díselo en persona.')}</p>
                            <ul className="divide-y divide-dd-line/60">
                                {sum.items.slice(0, 40).map((it, i) => (
                                    <li key={`${it.id}-${it.name}-${i}`} className="py-2">
                                        <span className="block text-[15px] font-bold text-dd-text">{it.name}</span>
                                        <span className="block text-[12px] text-dd-text-2">
                                            {[when(it.at),
                                                it.important ? tx(`Important message${it.label ? ` from ${it.label}` : ''}`, `Mensaje importante${it.label ? ` de ${it.label}` : ''}`) : typeLabel(it.type, es),
                                                !it.important && it.label ? it.label : null,
                                                it.status === 'failed' ? tx('phone turned it down', 'el teléfono lo rechazó') : tx('no phone connected', 'sin teléfono conectado'),
                                            ].filter(Boolean).join(' · ')}
                                        </span>
                                    </li>
                                ))}
                            </ul>
                        </div>
                    )}
                    {sum && sum.people.length > 0 && (
                        <div>
                            <h3 className="text-sm font-black text-dd-text">{tx('Everyone missed', 'Todos los que no recibieron')}</h3>
                            <p className="text-[12px] text-dd-text-2 mb-1">{tx('Fix their phone with the list above (Who gets phone alerts).', 'Arregla su teléfono con la lista de arriba (Quién recibe avisos).')}</p>
                            <ul className="divide-y divide-dd-line/60">
                                {sum.people.map((p) => (
                                    <li key={p.name} className="py-2 flex items-start gap-3">
                                        <span className="flex-1 min-w-0">
                                            <span className="block text-[15px] font-bold text-dd-text">{p.name}</span>
                                            <span className="block text-[12px] text-dd-text-2">
                                                {Object.entries(p.types).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([t, n]) => `${typeLabel(t, es)} ${n}`).join(' · ')}
                                            </span>
                                        </span>
                                        <span className="shrink-0 text-[15px] font-black text-red-700 tabular-nums">{p.count}</span>
                                    </li>
                                ))}
                            </ul>
                        </div>
                    )}
                </div>
            )}
        </section>
    );
}
