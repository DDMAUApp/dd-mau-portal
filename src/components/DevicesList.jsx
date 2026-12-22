// Phones and iPads (2026-12-22, notifications deep dive). Every phone/iPad
// that opened the app in the last 30 days (/devices, see
// data/deviceRegistry.js): who uses it, whose alerts it gets, and why it
// isn't connected. Store iPads can be switched on/off from here; the iPad
// picks it up the next time it's opened or someone signs in.
import { useEffect, useMemo, useState } from 'react';
import { collection, doc, onSnapshot, query, setDoc, where } from 'firebase/firestore';
import { db } from '../firebase';
import { DEVICES, recentUsers } from '../data/deviceRegistry';
import { toast } from '../toast';

const MONTH = 30 * 86400000;

// Pure: how to group one device. 'store' | 'maybe_store' | 'personal'
export function deviceGroup(d, now = Date.now()) {
    if (d.shared) return 'store';
    if (d.form !== 'phone' && recentUsers(d.users, now).length >= 3) return 'maybe_store';
    return 'personal';
}

// Pure: why this device isn't connected for alerts, in plain words.
export function reasonText(d, es) {
    const tx = (a, b) => (es ? b : a);
    const r = d?.push?.reason;
    if (d.shared) return tx('Store iPad: no personal alerts', 'iPad de tienda: sin avisos personales');
    if (d.perm === 'denied') return tx('Alerts are turned off in the phone’s Settings', 'Avisos apagados en los Ajustes del teléfono');
    switch (r) {
        case 'connected': return '';
        case 'owned-by-other': return tx(`Borrowed: alerts stay with ${d.push.owner || 'the owner'}`, `Prestado: los avisos siguen con ${d.push.owner || 'el dueño'}`);
        case 'not-asked-yet': return tx('Hasn’t tapped Allow yet', 'Aún no ha tocado Permitir');
        case 'permission-denied': return tx('Alerts were not allowed', 'No se permitieron los avisos');
        case 'permission-timeout':
        case 'permission-check-timeout': return tx('The phone didn’t answer the alerts check', 'El teléfono no respondió la revisión de avisos');
        case 'native-plugin-missing':
        case 'native-threw': return tx('App needs an update from the App Store', 'La app necesita actualizarse en la App Store');
        case 'register-failed':
        case 'no-token': return tx('Apple/Google didn’t connect it. Try signing out and in.', 'Apple/Google no lo conectó. Cierra sesión y entra otra vez.');
        case 'shared-device-mode': return tx('Was in store-iPad mode', 'Estaba en modo iPad de tienda');
        case undefined:
        case null: return d.user ? tx('Not checked yet', 'Sin revisar') : '';
        default: return r;
    }
}

export default function DevicesList({ language = 'en', staffName = '', startOpen = false }) {
    const es = language === 'es';
    const tx = (a, b) => (es ? b : a);
    const [open, setOpen] = useState(startOpen);
    const [devices, setDevices] = useState(null);
    const [roster, setRoster] = useState(null);
    const [failed, setFailed] = useState(false);
    const [busy, setBusy] = useState(null);

    useEffect(() => {
        if (!open) return undefined;
        const bad = (e) => { console.warn('devices list failed:', e?.message); setFailed(true); };
        const a = onSnapshot(query(collection(db, DEVICES), where('lastAt', '>=', Date.now() - MONTH)),
            (s) => { setDevices(s.docs.map((d) => ({ id: d.id, ...d.data() }))); setFailed(false); }, bad);
        const b = onSnapshot(doc(db, 'config', 'staff'), (s) => { const l = (s.data() || {}).list; if (Array.isArray(l)) setRoster(l); }, bad);
        return () => { a(); b(); };
    }, [open]);

    // deviceId → whose record holds it (that's who it rings for).
    const alertsTo = useMemo(() => {
        const m = {};
        for (const s of roster || []) for (const t of s?.fcmTokens || []) if (t?.deviceId) (m[t.deviceId] ||= []).push(s.name);
        return m;
    }, [roster]);

    const now = Date.now();
    const groups = useMemo(() => {
        const g = { store: [], maybe_store: [], personal: [] };
        for (const d of devices || []) g[deviceGroup(d, now)].push(d);
        for (const k of Object.keys(g)) g[k].sort((x, y) => (y.lastAt || 0) - (x.lastAt || 0));
        return g;
    }, [devices]); // eslint-disable-line react-hooks/exhaustive-deps

    async function setStore(d, on) {
        if (busy) return;
        const name = d.label || (d.form === 'phone' ? tx('this phone', 'este teléfono') : 'iPad');
        if (!window.confirm(on
            ? tx(`Make ${name} a store iPad?\n\nNobody will get personal alerts on it, and it signs people out when idle. It switches the next time it's opened or someone signs in.`,
                `¿Hacer de ${name} un iPad de tienda?\n\nNadie recibirá avisos personales en él y cierra la sesión cuando no se usa. Cambia la próxima vez que se abra o alguien entre.`)
            : tx(`Make ${name} a personal iPad?\n\nThe next person who signs in on it will get their alerts there.`,
                `¿Hacer de ${name} un iPad personal?\n\nLa próxima persona que entre recibirá sus avisos ahí.`))) return;
        setBusy(d.id);
        try {
            await setDoc(doc(db, DEVICES, d.id), { wantShared: on, wantSharedAt: Date.now(), wantSharedBy: staffName || null }, { merge: true });
            toast(tx('Saved. It switches next time the iPad is opened.', 'Guardado. Cambia la próxima vez que se abra el iPad.'), { kind: 'success' });
        } catch (e) {
            toast(tx('Could not save. Check your connection.', 'No se pudo guardar. Revisa tu conexión.'));
        } finally {
            setBusy(null);
        }
    }

    async function rename(d) {
        const label = window.prompt(tx('Name this device (for example “Webster kitchen iPad”)', 'Nombre para este dispositivo (por ejemplo “iPad cocina Webster”)'), d.label || '');
        if (label === null) return;
        try { await setDoc(doc(db, DEVICES, d.id), { label: label.trim().slice(0, 40) }, { merge: true }); } catch { toast(tx('Could not save.', 'No se pudo guardar.')); }
    }

    const when = (ms) => {
        if (!ms) return '';
        const mins = Math.round((now - ms) / 60000);
        if (mins < 60) return tx(`${Math.max(1, mins)} min ago`, `hace ${Math.max(1, mins)} min`);
        const h = Math.round(mins / 60);
        if (h < 48) return tx(`${h} h ago`, `hace ${h} h`);
        return tx(`${Math.round(h / 24)} days ago`, `hace ${Math.round(h / 24)} días`);
    };

    const row = (d) => {
        const people = recentUsers(d.users, now);
        const rings = alertsTo[d.deviceId || d.id] || [];
        const why = reasonText(d, es);
        const pending = typeof d.wantShared === 'boolean' && (Number(d.wantSharedAt) || 0) > (Number(d.appliedAt) || 0) && d.wantShared !== !!d.shared;
        // What it is now, or what it's about to become.
        const storeNow = pending ? d.wantShared : !!d.shared;
        const title = d.label || `${d.form === 'phone' ? tx('Phone', 'Teléfono') : 'iPad'}${d.user ? ` · ${d.user}` : ''}`;
        return (
            <li key={d.id} className="py-3 space-y-1">
                <div className="flex items-start gap-2">
                    <span className="text-lg" aria-hidden="true">{d.form === 'phone' ? '📱' : '🖥️'}</span>
                    <span className="flex-1 min-w-0">
                        <span className="block text-[15px] font-bold text-dd-text">{title}</span>
                        <span className="block text-[12px] text-dd-text-2">
                            {[people.length ? tx(`Used by ${people.slice(0, 4).map((p) => p.name).join(', ')}${people.length > 4 ? ` +${people.length - 4}` : ''}`, `Usado por ${people.slice(0, 4).map((p) => p.name).join(', ')}${people.length > 4 ? ` +${people.length - 4}` : ''}`) : null,
                                when(d.lastAt)].filter(Boolean).join(' · ')}
                        </span>
                        <span className={`block text-[13px] ${rings.length ? 'text-dd-green-700' : 'text-dd-text-2'}`}>
                            {rings.length ? tx(`🔔 Alerts for ${rings.join(', ')}`, `🔔 Avisos de ${rings.join(', ')}`) : tx('🔕 No alerts', '🔕 Sin avisos')}
                            {why ? ` · ${why}` : ''}
                        </span>
                        {d.refused === 'phone' && <span className="block text-[12px] text-red-700">{tx('Phones can’t be store iPads.', 'Los teléfonos no pueden ser iPads de tienda.')}</span>}
                        {pending && <span className="block text-[12px] text-amber-700">{tx('Waiting for the iPad to be opened…', 'Esperando que se abra el iPad…')}</span>}
                        <span className="block text-[11px] text-dd-text-2">{[d.platform === 'ios' ? 'iOS' : d.platform === 'android' ? 'Android' : d.platform, d.appVersion && `app ${String(d.appVersion).split(' ')[0]}`, d.nativeVersion && `store ${d.nativeVersion}`].filter(Boolean).join(' · ')}</span>
                    </span>
                </div>
                <div className="flex flex-wrap gap-2 pl-7">
                    {d.form !== 'phone' && (
                        <button onClick={() => setStore(d, !storeNow)} disabled={busy === d.id}
                            className={`min-h-[40px] px-3 rounded-full text-[13px] font-bold border disabled:opacity-50 ${storeNow ? 'bg-white text-dd-text border-dd-line' : 'bg-dd-green text-white border-dd-green'}`}>
                            {storeNow ? tx('Make personal', 'Hacer personal') : tx('Make store iPad', 'Hacer iPad de tienda')}
                        </button>
                    )}
                    <button onClick={() => rename(d)} className="min-h-[40px] px-3 rounded-full text-[13px] font-bold border border-dd-line bg-white text-dd-text">
                        {tx('Name', 'Nombre')}
                    </button>
                </div>
            </li>
        );
    };

    const sections = [
        ['maybe_store', tx('Looks like a store iPad', 'Parece un iPad de tienda'), tx('Several people sign in on it, but it isn’t a store iPad, so it takes over the alerts of whoever signed in last. Make it a store iPad.', 'Varias personas entran en él, pero no es iPad de tienda, así que toma los avisos de quien entró último. Hazlo iPad de tienda.'), 'text-red-700'],
        ['store', tx('Store iPads', 'iPads de tienda'), tx('No personal alerts. Signs people out when idle.', 'Sin avisos personales. Cierra la sesión cuando no se usa.'), 'text-dd-text'],
        ['personal', tx('Phones and personal iPads', 'Teléfonos e iPads personales'), tx('Each one belongs to one person. If someone else signs in, the owner keeps their alerts.', 'Cada uno es de una persona. Si otra persona entra, el dueño sigue recibiendo sus avisos.'), 'text-dd-text'],
    ];

    return (
        <section className="bg-white border border-dd-line rounded-2xl overflow-hidden">
            <button onClick={() => setOpen((v) => !v)} aria-expanded={open} className="w-full min-h-[52px] px-4 py-3 flex items-center gap-3 text-left">
                <span className="flex-1 min-w-0">
                    <span className="block text-base font-black text-dd-text">{tx('Phones and iPads', 'Teléfonos y iPads')}</span>
                    <span className="block text-[13px] text-dd-text-2">
                        {devices ? tx(`${devices.length} used in the last 30 days${groups.maybe_store.length ? ` · ${groups.maybe_store.length} need a look` : ''}`, `${devices.length} usados en 30 días${groups.maybe_store.length ? ` · ${groups.maybe_store.length} por revisar` : ''}`) : tx('Store iPads, who uses what, and why alerts aren’t connected', 'iPads de tienda, quién usa qué y por qué no hay avisos')}
                    </span>
                </span>
                <span className="text-dd-text-2" aria-hidden="true">{open ? '▾' : '▸'}</span>
            </button>
            {open && (
                <div className="border-t border-dd-line px-4 py-3 space-y-4">
                    {!devices && <p className="text-sm text-dd-text-2">{failed ? tx('Could not load. Check your connection.', 'No se pudo cargar. Revisa tu conexión.') : tx('Loading…', 'Cargando…')}</p>}
                    {devices && devices.length === 0 && <p className="text-sm text-dd-text-2">{tx('Devices show up here after they open the updated app.', 'Los dispositivos aparecen aquí cuando abren la app actualizada.')}</p>}
                    {devices && sections.map(([k, title, help, color]) => groups[k].length > 0 && (
                        <div key={k}>
                            <h3 className={`text-sm font-black ${color}`}>{title} ({groups[k].length})</h3>
                            <p className="text-[12px] text-dd-text-2 mb-1">{help}</p>
                            <ul className="divide-y divide-dd-line/60">{groups[k].map(row)}</ul>
                        </div>
                    ))}
                </div>
            )}
        </section>
    );
}
