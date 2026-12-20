// Who really gets phone alerts (Andrew 2026-12-19: "a list of people that
// have it turned on or off so we can talk to them in person"). Live. Shown on
// Admin → Notifications and, for managers, in Chat → notification settings.
import { useEffect, useMemo, useState } from 'react';
import { collection, doc, onSnapshot } from 'firebase/firestore';
import { db } from '../firebase';
import { PUSH_STATUS, pushStatusId, alertsFor, isTeamMember } from '../data/pushStatus';
import { sendDirectMessage } from '../data/chatDm';
import { IOS_APP_URL, ANDROID_APP_URL } from './InstallAppButton';

const WHY = [
    ['phone_off', 'Off on their phone', 'Apagadas en su teléfono',
        'They have the app. Have them sign in on their phone and tap Turn on notifications.',
        'Tienen la app. Pídeles que entren en su teléfono y toquen Activar notificaciones.'],
    ['signed_out', 'Signed out on their phone', 'Sesión cerrada en su teléfono',
        'Notifications are allowed, but they signed out. Have them sign in again on their phone.',
        'Las notificaciones están permitidas, pero cerraron sesión. Pídeles que entren otra vez en su teléfono.'],
    ['no_phone', 'No phone connected', 'Sin teléfono conectado',
        'They only use an iPad or computer. Help them install the app on their phone.',
        'Solo usan un iPad o computadora. Ayúdales a instalar la app en su teléfono.'],
    ['browser', 'Only in a web browser', 'Solo en un navegador',
        'Alerts go to a web browser, not their phone. Help them install the app.',
        'Los avisos llegan a un navegador, no a su teléfono. Ayúdales a instalar la app.'],
    ['inactive', 'Not using the app', 'No usan la app',
        'Never signed in, or not in the last 60 days. Do they still work here?',
        'Nunca han entrado, o no en los últimos 60 días. ¿Todavía trabajan aquí?'],
];

// Both languages: not everyone has a language set on their record.
export function turnOnMessage(why) {
    const en = 'DD Mau notifications are required for work so we can communicate with you.';
    const es = 'Las notificaciones de DD Mau son obligatorias para el trabajo, para poder comunicarnos contigo.';
    return why === 'phone_off' || why === 'signed_out'
        ? `${en} Please open the DD Mau app on your phone, sign in, and turn on notifications.\n\n${es} Abre la app DD Mau en tu teléfono, inicia sesión y activa las notificaciones.`
        : `${en} Please install the DD Mau app on your phone, sign in, and tap Allow.\n\n${es} Instala la app DD Mau en tu teléfono, inicia sesión y toca Permitir.\n\niPhone: ${IOS_APP_URL}\nAndroid: ${ANDROID_APP_URL}`;
}

// canText: show the Text button (opens the admin's own Messages app, filled in).
export default function AlertsStatusList({ language = 'en', startOpen = true, staffName = '', canText = false }) {
    const isEs = language === 'es';
    const tx = (en, es) => (isEs ? es : en);
    const [open, setOpen] = useState(startOpen);
    const [roster, setRoster] = useState(null);
    const [status, setStatus] = useState(null);
    const [failed, setFailed] = useState(false);
    const [store, setStore] = useState('all');
    const [picked, setPicked] = useState({});     // name → true
    const [sent, setSent] = useState({});         // name → 'chat' | 'failed'
    const [sending, setSending] = useState(false);

    // Own listeners: the app-wide roster leaves out push and sign-in changes.
    useEffect(() => {
        if (!open) return undefined;
        const bad = (e) => { console.warn('alerts list failed:', e?.message); setFailed(true); };
        const a = onSnapshot(doc(db, 'config', 'staff'), (s) => { const l = (s.data() || {}).list; if (Array.isArray(l)) { setRoster(l); setFailed(false); } }, bad);
        const b = onSnapshot(collection(db, PUSH_STATUS), (s) => setStatus(Object.fromEntries(s.docs.map((d) => [d.id, d.data()]))), bad);
        return () => { a(); b(); };
    }, [open]);

    const people = useMemo(() => {
        if (!roster || !status) return null;
        return roster.filter(isTeamMember)
            .filter((s) => store === 'all' || s.location === store || s.location === 'both')
            .map((s) => ({ name: s.name, side: s.scheduleSide, location: s.location, phone: s.phoneE164 || '', ...alertsFor(s, status[pushStatusId(s.name)] || null) }))
            .sort((a, b) => a.name.localeCompare(b.name));
    }, [roster, status, store]);
    const on = people?.filter((p) => p.on) || [];
    const off = people?.filter((p) => !p.on) || [];
    const chosen = off.filter((p) => picked[p.name]);

    // They get no pushes, so this is a chat message they see on opening the app.
    async function sendChat() {
        if (sending || !chosen.length) return;
        setSending(true);
        for (const p of chosen) {
            let ok = false;
            try { ok = (await sendDirectMessage({ fromName: staffName, toName: p.name, text: turnOnMessage(p.why) })).ok === true; } catch { /* shown as failed */ }
            setSent((m) => ({ ...m, [p.name]: ok ? 'chat' : 'failed' }));
            if (ok) setPicked((m) => ({ ...m, [p.name]: false }));   // failed ones stay picked to retry
        }
        setSending(false);
    }

    const where = (p) => [p.side === 'boh' ? tx('Kitchen', 'Cocina') : p.side === 'foh' ? tx('Front', 'Frente') : null,
        p.location === 'both' ? tx('both stores', 'ambas tiendas') : p.location === 'maryland' ? 'Maryland Heights' : p.location === 'webster' ? 'Webster' : null].filter(Boolean).join(' · ');

    return (
        <section className="bg-white border border-dd-line rounded-2xl overflow-hidden">
            <button onClick={() => setOpen((v) => !v)} aria-expanded={open} className="w-full min-h-[52px] px-4 py-3 flex items-center gap-3 text-left">
                <span className="flex-1 min-w-0">
                    <span className="block text-base font-black text-dd-text">{tx('Who gets phone alerts', 'Quién recibe avisos en su teléfono')}</span>
                    {people && <span className="block text-[13px] text-dd-text-2">{tx(`${on.length} on · ${off.length} off`, `${on.length} sí · ${off.length} no`)}</span>}
                </span>
                <span className="text-dd-text-2" aria-hidden="true">{open ? '▾' : '▸'}</span>
            </button>
            {open && (
                <div className="border-t border-dd-line px-4 py-3 space-y-4">
                    <div className="flex gap-2" role="group" aria-label={tx('Store', 'Tienda')}>
                        {[['all', tx('All', 'Todos')], ['webster', 'Webster'], ['maryland', 'Maryland']].map(([k, l]) => (
                            <button key={k} onClick={() => setStore(k)} aria-pressed={store === k}
                                className={`min-h-[40px] px-3 rounded-full text-sm font-bold border ${store === k ? 'bg-dd-green text-white border-dd-green' : 'bg-white text-dd-text border-dd-line'}`}>{l}</button>
                        ))}
                    </div>
                    {!people && <p className="text-sm text-dd-text-2">{failed ? tx('Could not load. Check your connection.', 'No se pudo cargar. Revisa tu conexión.') : tx('Loading…', 'Cargando…')}</p>}
                    {people && WHY.map(([why, en, es, helpEn, helpEs]) => {
                        const list = off.filter((p) => p.why === why);
                        if (!list.length) return null;
                        return (
                            <div key={why}>
                                <h3 className="text-sm font-black text-red-700">🔕 {tx(en, es)} ({list.length})</h3>
                                <p className="text-[12px] text-dd-text-2 mb-1">{tx(helpEn, helpEs)}</p>
                                <Names list={list} where={where}
                                    pick={(p) => p.name !== staffName && (
                                        <input type="checkbox" checked={!!picked[p.name]} disabled={sending}
                                            onChange={() => setPicked((m) => ({ ...m, [p.name]: !m[p.name] }))}
                                            className="w-6 h-6 shrink-0 accent-dd-green" aria-label={tx(`Pick ${p.name}`, `Elegir a ${p.name}`)} />
                                    )}
                                    note={(p) => (sent[p.name] === 'chat' ? tx('chat sent ✓', 'chat enviado ✓') : sent[p.name] === 'failed' ? tx('not sent, try again', 'no enviado, intenta otra vez') : '')}
                                    action={(p) => canText && p.phone && p.name !== staffName && (
                                        <a href={`sms:${p.phone}?body=${encodeURIComponent(turnOnMessage(p.why))}`}
                                            className="shrink-0 min-h-[40px] px-3 inline-flex items-center rounded-full border border-dd-line text-[13px] font-bold text-dd-green-700"
                                            aria-label={tx(`Text ${p.name}`, `Enviar texto a ${p.name}`)}>{tx('Text', 'Texto')}</a>
                                    )} />
                            </div>
                        );
                    })}
                    {off.length > 0 && (
                        <div className="rounded-xl bg-dd-bg p-3 space-y-2">
                            <p className="text-[13px] text-dd-text">
                                {canText
                                    ? tx('Pick people above to send the “required for work” message in chat, or tap Text to send it from your own phone.', 'Elige personas arriba para enviarles el mensaje “obligatorio para el trabajo” por chat, o toca Texto para enviarlo desde tu teléfono.')
                                    : tx('Pick people above to send the “required for work” message in chat.', 'Elige personas arriba para enviarles el mensaje “obligatorio para el trabajo” por chat.')}
                            </p>
                            <div className="flex flex-wrap gap-2">
                                <button onClick={() => setPicked(chosen.length ? {} : Object.fromEntries(off.filter((p) => p.name !== staffName).map((p) => [p.name, true])))} disabled={sending}
                                    className="min-h-[44px] px-4 rounded-xl border border-dd-line bg-white text-sm font-bold text-dd-text disabled:opacity-50">
                                    {chosen.length ? tx('Clear', 'Quitar') : tx('Pick all', 'Elegir todos')}
                                </button>
                                <button onClick={sendChat} disabled={sending || !chosen.length}
                                    className="min-h-[44px] px-4 rounded-xl bg-dd-green text-white text-sm font-black disabled:opacity-50">
                                    {sending ? tx('Sending…', 'Enviando…') : tx(`Send chat message (${chosen.length})`, `Enviar mensaje de chat (${chosen.length})`)}
                                </button>
                            </div>
                        </div>
                    )}
                    {people && on.length > 0 && (
                        <div>
                            <h3 className="text-sm font-black text-dd-green-700">🔔 {tx('On', 'Activadas')} ({on.length})</h3>
                            {on.some((p) => !p.confirmed && !p.cantTell) && (
                                <p className="text-[12px] text-dd-text-2 mb-1">
                                    {tx('“Not checked yet” means their phone will confirm the next time they log in.', '“Sin confirmar” significa que su teléfono lo confirmará la próxima vez que entren.')}
                                </p>
                            )}
                            <Names list={on} where={where} note={(p) => (p.confirmed ? '' : p.cantTell ? tx('old Android, ask them to check', 'Android antiguo, pídele que revise') : tx('not checked yet', 'sin confirmar'))} />
                        </div>
                    )}
                </div>
            )}
        </section>
    );
}

function Names({ list, where, note = () => '', pick = () => null, action = () => null }) {
    return (
        <ul className="divide-y divide-dd-line/60">
            {list.map((p) => (
                <li key={p.name} className="py-2 flex items-center gap-3">
                    {pick(p)}
                    <span className="flex-1 min-w-0">
                        <span className="block text-[15px] font-bold text-dd-text">{p.name}</span>
                        <span className="block text-[12px] text-dd-text-2">{[where(p), note(p)].filter(Boolean).join(' · ')}</span>
                    </span>
                    {action(p)}
                </li>
            ))}
        </ul>
    );
}
