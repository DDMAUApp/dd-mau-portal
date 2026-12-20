// Full-screen message at EVERY login while this person has no working phone
// alerts (Andrew 2026-12-19: "the message for when its off everytime they
// login … we can write that this is required for work so we can comunicate").
//
// It never blocks: "Not now" always closes it until the next login. Apple
// rule 4.5.4 forbids an app from requiring notifications, so DON'T remove
// that button or tie any feature to this.
//
// "Not now" lasts until the next login, through page refreshes and app updates
// (alertsScreenDone in data/pushStatus.js).
import { useCallback, useEffect, useRef, useState } from 'react';
import ModalPortal from './ModalPortal';
import { enableFcmPush, getPushPermission, isSharedDeviceModeEnabled, openPhoneSettings } from '../messaging';
import { getOrCreateDeviceId } from '../data/deviceId';
import { latestStaffData } from '../data/staffDoc';
import {
    alertsScreenDone, deviceForm, loginAlertScreen, markAlertsScreenDone, readPushStatus, reportPushStatus,
} from '../data/pushStatus';
import { IOS_APP_URL, ANDROID_APP_URL } from './InstallAppButton';
import { toast } from '../toast';

const platformOf = () => { try { return window.Capacitor?.isNativePlatform?.() ? window.Capacitor.getPlatform() : 'web'; } catch { return 'web'; } };

export default function AlertsOffScreen({ staffName, language = 'en' }) {
    const [es, setEs] = useState(language === 'es');
    const tx = (a, b) => (es ? b : a);
    const [screen, setScreen] = useState(null);
    const [permission, setPermission] = useState(null);
    const [closed, setClosed] = useState(false);
    const [busy, setBusy] = useState(false);
    const wasOff = useRef(false);
    const platform = platformOf();

    const statusRef = useRef(null);
    const doneRef = useRef(alertsScreenDone(staffName));
    const finish = useCallback(() => { doneRef.current = true; markAlertsScreenDone(staffName); }, [staffName]);

    const check = useCallback(async () => {
        const native = platform !== 'web';
        const form = deviceForm();
        const sharedMode = isSharedDeviceModeEnabled();
        const deviceId = getOrCreateDeviceId();
        const p = await getPushPermission();
        if (native && !sharedMode) {
            reportPushStatus({ staffName, deviceId, permission: p, platform, form })
                .catch((e) => console.warn('push status not saved:', e?.message));
        }
        // Decided once per login. After that this only closes the screen,
        // it never covers someone in the middle of their work.
        if (doneRef.current) return;
        const staff = (latestStaffData()?.list || []).find((s) => s && s.name === staffName) || null;
        if (!staff) return;   // roster not here yet: the roster event runs this again
        let status = null;
        if (!native || form !== 'phone' || sharedMode) {
            if (!statusRef.current) statusRef.current = readPushStatus(staffName);
            status = await statusRef.current;
            if (doneRef.current) return;
        }
        const next = loginAlertScreen({ native, form, sharedMode, permission: p, staff, status, deviceId });
        if (!next) finish();
        setPermission(p);
        setScreen(next);
    }, [platform, staffName, finish]);

    // Check at login and each time the app comes back (they may have just
    // switched it on in Settings); while the screen is up, every 2 seconds —
    // the phone's own "Allow?" box gives the app no signal.
    useEffect(() => {
        let gone = false;
        const run = () => { if (!gone) check().catch((e) => console.warn('alerts check failed:', e?.message)); };
        // Roster updates matter only until this login is decided/answered.
        const onRoster = () => { if (!doneRef.current) run(); };
        run();
        const onVis = () => { if (document.visibilityState === 'visible') run(); };
        window.addEventListener('ddmau:resume', run);
        window.addEventListener('ddmau:staffRosterServer', onRoster);
        document.addEventListener('visibilitychange', onVis);
        return () => {
            gone = true;
            window.removeEventListener('ddmau:resume', run);
            window.removeEventListener('ddmau:staffRosterServer', onRoster);
            document.removeEventListener('visibilitychange', onVis);
        };
    }, [check]);
    const polling = screen === 'turn_on' && !closed;
    useEffect(() => {
        if (!polling) return undefined;
        const t = setInterval(() => { check().catch(() => {}); }, 2000);
        return () => clearInterval(t);
    }, [polling, check]);

    // Off → on while we watched: connect this phone right away.
    useEffect(() => {
        if (screen === 'turn_on') { wasOff.current = true; return; }
        if (!wasOff.current || permission !== 'granted') return;
        wasOff.current = false;
        enableFcmPush(staffName).catch(() => {});
        toast(tx('🔔 Notifications are on. Thank you!', '🔔 Notificaciones activadas. ¡Gracias!'), { kind: 'success' });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [screen, permission, staffName]);

    if (closed || !screen) return null;

    async function turnOn() {
        if (busy) return;
        setBusy(true);
        try {
            // Asks the phone when it still can; once someone said no, only
            // the phone's Settings can change it.
            if (permission !== 'denied' || platform === 'android') await enableFcmPush(staffName);
            else openPhoneSettings();
            await check();
        } catch (e) {
            console.warn('turn on notifications failed:', e?.message);
        } finally {
            setBusy(false);
        }
    }

    const close = () => { finish(); setClosed(true); };
    const denied = permission === 'denied';
    return (
        <ModalPortal onBackPress={close}>
            <div className="fixed inset-0 z-[95] bg-white overflow-y-auto" role="dialog" aria-modal="true" aria-labelledby="alerts-off-title">
                <div className="min-h-full max-w-md mx-auto flex flex-col px-6"
                    style={{ paddingTop: 'calc(env(safe-area-inset-top) + 1rem)', paddingBottom: 'calc(env(safe-area-inset-bottom) + 1.25rem)' }}>
                    <button onClick={() => setEs((v) => !v)} className="self-end min-h-[44px] px-3 text-sm font-bold text-dd-green-700 underline underline-offset-2">
                        {es ? 'English' : 'Español'}
                    </button>
                    <div className="flex-1 flex flex-col justify-center text-center py-4">
                        <div className="text-6xl mb-4" aria-hidden="true">🔕</div>
                        <h1 id="alerts-off-title" className="text-2xl font-black text-dd-text leading-tight">
                            {screen === 'turn_on'
                                ? tx('Your notifications are off', 'Tus notificaciones están apagadas')
                                : tx('No phone is connected for you', 'No tienes un teléfono conectado')}
                        </h1>
                        <p className="mt-3 text-base text-dd-text leading-relaxed">
                            {tx('DD Mau notifications are required for work so we can communicate with you about your schedule, messages and important news.',
                                'Las notificaciones de DD Mau son obligatorias para el trabajo, para poder comunicarnos contigo sobre tu horario, mensajes y avisos importantes.')}
                        </p>

                        {screen === 'turn_on' && denied && (
                            <ol className="mt-5 text-left text-[15px] text-dd-text bg-dd-bg rounded-2xl p-4 space-y-2 list-decimal list-inside">
                                {platform === 'ios' ? (
                                    <>
                                        <li>{tx('Tap Open Settings below', 'Toca Abrir Ajustes abajo')}</li>
                                        <li>{tx('Tap Notifications (if you see a list of apps, tap DD Mau first)', 'Toca Notificaciones (si ves una lista de apps, toca DD Mau primero)')}</li>
                                        <li>{tx('Turn on Allow Notifications', 'Activa Permitir notificaciones')}</li>
                                    </>
                                ) : (
                                    <>
                                        <li>{tx('Open your phone’s Settings, then Apps', 'Abre Ajustes en tu teléfono y luego Aplicaciones')}</li>
                                        <li>{tx('Tap DD Mau, then Notifications', 'Toca DD Mau y luego Notificaciones')}</li>
                                        <li>{tx('Turn them on and come back here', 'Actívalas y vuelve aquí')}</li>
                                    </>
                                )}
                            </ol>
                        )}

                        {screen === 'no_phone' && (
                            <>
                                <p className="mt-5 text-[15px] font-bold text-dd-text">
                                    {tx('Scan with your phone to get the app. Sign in, then tap Allow.',
                                        'Escanea con tu teléfono para instalar la app. Inicia sesión y toca Permitir.')}
                                </p>
                                <div className="mt-4 flex justify-center gap-6">
                                    <Qr url={IOS_APP_URL} label="iPhone" />
                                    <Qr url={ANDROID_APP_URL} label="Android" />
                                </div>
                                {/* Android is still a closed test: Play refuses anyone
                                    not on the tester list. Drop the second sentence
                                    once the Play listing is public. */}
                                <p className="mt-3 text-[13px] text-dd-text-2 leading-snug">
                                    {tx('Need help? Ask a manager. On Android, if Google Play says “not available,” give them your Google email.',
                                        '¿Necesitas ayuda? Pregunta a un gerente. En Android, si Google Play dice “no disponible”, dale tu correo de Google.')}
                                </p>
                            </>
                        )}
                    </div>
                    <div className="space-y-2">
                        {screen === 'turn_on' && (
                            <button onClick={turnOn} disabled={busy}
                                className="w-full min-h-[52px] rounded-2xl bg-dd-green text-white font-black text-base active:scale-[0.99] disabled:opacity-60">
                                {denied && platform === 'ios'
                                    ? tx('Open Settings', 'Abrir Ajustes')
                                    : denied ? tx('Try again', 'Intentar de nuevo')
                                        : tx('Turn on notifications', 'Activar notificaciones')}
                            </button>
                        )}
                        <button onClick={close} className="w-full min-h-[48px] rounded-2xl text-dd-text-2 font-bold text-sm">
                            {tx('Not now', 'Ahora no')}
                        </button>
                    </div>
                </div>
            </div>
        </ModalPortal>
    );
}

function Qr({ url, label }) {
    const [src, setSrc] = useState(null);
    useEffect(() => {
        let gone = false;
        import('qrcode').then((m) => (m.default || m).toDataURL(url, { margin: 1, width: 260 }))
            .then((d) => { if (!gone) setSrc(d); })
            .catch((e) => console.warn('QR failed:', e?.message));
        return () => { gone = true; };
    }, [url]);
    return (
        <a href={url} target="_blank" rel="noopener noreferrer" className="text-center">
            <span className="block w-[130px] h-[130px] rounded-xl border border-dd-line bg-white overflow-hidden">
                {src && <img src={src} alt={`${label} QR`} className="w-full h-full" />}
            </span>
            <span className="block mt-1 text-sm font-bold text-dd-text">{label}</span>
        </a>
    );
}
