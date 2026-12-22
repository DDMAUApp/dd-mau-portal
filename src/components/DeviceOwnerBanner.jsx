// Borrowed phone/iPad (2026-12-22, Laura's iPad). When someone signs in on a
// device that's connected to another person, the device stays theirs: the
// owner keeps getting alerts on it (see deviceOwner in noChangeSaves.js).
// This card tells the person signed in, lets them take the device over if it
// really is theirs now, and lets the owner know someone used it (once a day).
import { useEffect, useState } from 'react';
import { enableFcmPush, readLastPushResult } from '../messaging';
import { deviceForm } from '../data/pushStatus';
import { getOrCreateDeviceId } from '../data/deviceId';
import { notifyStaff } from '../data/notify';
import { toast } from '../toast';

const TOLD_KEY = 'ddmau:borrowTold';
const RECENT_MS = 10 * 60 * 1000;

// At most once a day per device and owner, so an owner isn't flooded when a
// busy iPad that should be a store iPad gets passed around.
export function shouldTellOwner(stored, owner, day) {
    return !(stored && stored.owner === owner && stored.day === day);
}

export default function DeviceOwnerBanner({ language = 'en', staffName }) {
    const es = language === 'es';
    const tx = (a, b) => (es ? b : a);
    const [owner, setOwner] = useState(null);
    const [hidden, setHidden] = useState(false);
    const [busy, setBusy] = useState(false);

    useEffect(() => {
        if (!staffName) return undefined;
        const take = (o) => { if (o && o !== staffName) setOwner(o); };
        // Registration may have finished before this card loaded.
        const last = readLastPushResult();
        if (last?.reason === 'owned-by-other' && last.staffName === staffName && Date.now() - (last.at || 0) < RECENT_MS) take(last.owner);
        const on = (e) => { if (e?.detail?.staffName === staffName) take(e.detail.owner); };
        const bound = (e) => { if (!e?.detail?.staffName || e.detail.staffName === staffName) setOwner(null); };
        window.addEventListener('ddmau:deviceOwnedByOther', on);
        window.addEventListener('ddmau:pushBound', bound);
        return () => { window.removeEventListener('ddmau:deviceOwnedByOther', on); window.removeEventListener('ddmau:pushBound', bound); };
    }, [staffName]);

    const tablet = deviceForm() !== 'phone';
    const thing = tablet ? 'iPad' : tx('phone', 'teléfono');

    // Let the owner know (their alerts still come here, so nothing is lost).
    useEffect(() => {
        if (!owner || !staffName) return;
        const day = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
        let stored = null;
        try { stored = JSON.parse(localStorage.getItem(TOLD_KEY) || 'null'); } catch { stored = null; }
        if (!shouldTellOwner(stored, owner, day)) return;
        try { localStorage.setItem(TOLD_KEY, JSON.stringify({ owner, staffName, day })); } catch { /* may tell twice */ }
        const dev = tablet ? 'iPad' : 'phone';
        const devEs = tablet ? 'iPad' : 'teléfono';
        notifyStaff({
            forStaff: owner,
            type: 'device_borrowed',
            title: { en: `${staffName} signed in on your ${dev}`, es: `${staffName} entró en tu ${devEs}` },
            body: {
                en: `Your alerts still go to your ${dev}. If that's wrong, ask a manager to check Admin → Notifications → Phones and iPads.`,
                es: `Tus avisos siguen llegando a tu ${devEs}. Si algo está mal, pide a un gerente que revise Admin → Notificaciones → Teléfonos y iPads.`,
            },
            deepLink: 'home',
            tag: `borrowed:${getOrCreateDeviceId()}`,
            forceDeliver: true,   // they're usually off shift when it happens
            createdBy: staffName,
        }).catch(() => {});
    }, [owner, staffName, tablet]);

    if (!owner || hidden) return null;

    async function claim() {
        if (busy) return;
        if (!window.confirm(tx(
            `Is this your ${thing} now?\n\nYour alerts will come here, and ${owner} will stop getting alerts on it.`,
            `¿Este ${thing} es tuyo ahora?\n\nTus avisos llegarán aquí y ${owner} dejará de recibir avisos en él.`))) return;
        setBusy(true);
        try {
            const r = await enableFcmPush(staffName, undefined, undefined, { claim: true });
            if (r?.ok && r.persisted !== false) {
                toast(tx(`🔔 This ${thing} now gets your alerts.`, `🔔 Este ${thing} ahora recibe tus avisos.`), { kind: 'success' });
                setOwner(null);
            } else {
                toast(tx('Could not switch it. Check notifications are allowed for DD Mau, then try again.', 'No se pudo cambiar. Revisa que las notificaciones de DD Mau estén permitidas y vuelve a intentar.'));
            }
        } catch {
            toast(tx('Could not switch it. Try again.', 'No se pudo cambiar. Intenta otra vez.'));
        } finally {
            setBusy(false);
        }
    }

    return (
        <div className="fixed inset-x-0 z-[90] px-3 pointer-events-none" style={{ bottom: 'calc(env(safe-area-inset-bottom) + 84px)' }}>
            <div role="status" className="pointer-events-auto max-w-md mx-auto bg-white border border-dd-line rounded-2xl shadow-lg p-4 space-y-3">
                <p className="text-[15px] text-dd-text">
                    <span className="font-black">{tx(`This ${thing} gets ${owner}'s alerts.`, `Este ${thing} recibe los avisos de ${owner}.`)}</span>{' '}
                    {tx('Yours go to your own phone.', 'Los tuyos llegan a tu propio teléfono.')}
                </p>
                <div className="flex gap-2">
                    <button onClick={() => setHidden(true)} className="flex-1 min-h-[44px] rounded-xl border border-dd-line bg-white text-sm font-bold text-dd-text">
                        {tx('OK', 'OK')}
                    </button>
                    <button onClick={claim} disabled={busy} className="flex-1 min-h-[44px] rounded-xl bg-dd-green text-white text-sm font-black disabled:opacity-50">
                        {busy ? tx('Switching…', 'Cambiando…') : tx(`It's my ${thing} now`, `Ahora es mi ${thing}`)}
                    </button>
                </div>
            </div>
        </div>
    );
}
