// This device's notification setting as React state. Works in the phone app
// too (see getPushPermission). `key`: re-read when it changes.
// In the phone app only phones count: a store iPad must not nag everyone.
import { useEffect, useState } from 'react';
import { getPushPermission } from '../messaging';
import { deviceForm } from './pushStatus';

const native = () => { try { return !!window.Capacitor?.isNativePlatform?.(); } catch { return false; } };

export function usePushPermission(key) {
    const [permission, setPermission] = useState(() => (
        native() || typeof Notification === 'undefined' ? 'unsupported' : Notification.permission));
    useEffect(() => {
        let gone = false;
        const read = async () => {
            if (native() && deviceForm() !== 'phone') return;
            const p = await getPushPermission();
            if (!gone) setPermission(p);
        };
        read();
        const onVis = () => { if (document.visibilityState === 'visible') read(); };
        window.addEventListener('ddmau:resume', read);
        document.addEventListener('visibilitychange', onVis);
        return () => { gone = true; window.removeEventListener('ddmau:resume', read); document.removeEventListener('visibilitychange', onVis); };
    }, [key]);
    return [permission, setPermission];
}
