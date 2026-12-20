// 2026-12-19 chat reach audit (Andrew: "a list of people that have it turned
// on or off so we can talk to them in person" + a message at every login
// while it's off).
//
// The server can only tell that a phone is REGISTERED. Someone who switches
// notifications off in their phone's Settings stays registered, so Apple and
// Google accept every alert and nobody ever sees it. So each phone also
// reports its real setting here at login:
//   /push_status/{name} = { staffName, devices: { <deviceId>: { perm,
//       platform, form: 'phone'|'tablet', at } } }   perm: granted | denied |
//       default (never asked) | unknown (old Android can't say)
import { doc, getDoc, setDoc, serverTimestamp } from 'firebase/firestore';
import { db } from '../firebase';
import { TEST_MODE } from './testMode';

export const PUSH_STATUS = 'push_status';
export const pushStatusId = (name) => String(name || '').replace(/\//g, '_');

// iPads call themselves a Mac; Android tablets leave out "Mobile".
export function deviceForm(ua = (typeof navigator !== 'undefined' ? navigator.userAgent : '')) {
    if (/iPhone|iPod/i.test(ua)) return 'phone';
    if (/Android/i.test(ua)) return /Mobile/i.test(ua) ? 'phone' : 'tablet';
    return 'tablet';
}

const isApp = (t) => !!(t && t.token && (t.platform === 'ios' || t.platform === 'android'));

// Android 12 and older always answers "allowed", even when it's off.
export function androidCantTell(ua = (typeof navigator !== 'undefined' ? navigator.userAgent : '')) {
    const m = /Android (\d+)/.exec(ua);
    return !!m && Number(m[1]) < 13;
}

// What we know about one person. `status` = their /push_status doc (or null).
// → { on, why, confirmed, cantTell }
//   on:  true when at least one PHONE should show an alert (an iPad's alerts
//        may ring on a store counter, so it doesn't count)
//   why: 'phone_off'  the app is on their phone, notifications are off
//        'signed_out' allowed on their phone, but they signed out there
//        'no_phone'   only uses an iPad or a computer
//        'browser'    alerts go to a web browser, not a phone
//        'inactive'   never signed in, or not for 60+ days
//   confirmed: their phone itself told us (not just "registered")
//   cantTell:  old Android that can't report its real setting
const DAY = 86400000;
export function alertsFor(staff, status, now = Date.now()) {
    const devices = (status && status.devices) || {};
    const all = Object.values(devices).filter(Boolean);
    const phones = (staff.fcmTokens || []).filter((t) => isApp(t) && devices[t.deviceId]?.form !== 'tablet');
    const live = phones.filter((t) => { const d = devices[t.deviceId]; return !d || d.perm === 'granted' || d.perm === 'unknown'; });
    if (live.length) {
        const confirmed = live.some((t) => devices[t.deviceId]?.perm === 'granted');
        return { on: true, why: null, confirmed, cantTell: !confirmed && live.some((t) => devices[t.deviceId]?.perm === 'unknown') };
    }
    const off = (why) => ({ on: false, why, confirmed: true, cantTell: false });
    const last = Number(staff.lastSignInAt) || 0;
    if (!last || now - last > 60 * DAY) return off('inactive');
    if (phones.length) return off('phone_off');
    const phone = all.filter((d) => d.form === 'phone').sort((a, b) => (b.at || 0) - (a.at || 0))[0];
    if (phone) return off(phone.perm === 'granted' || phone.perm === 'unknown' ? 'signed_out' : 'phone_off');
    // Their phone hasn't reported yet. (iPads sign in as "Mac".)
    if (staff.lastSignInNative === true && (staff.lastSignInPlatform === 'iOS'
        || (staff.lastSignInPlatform === 'Android' && !all.some((d) => d.form === 'tablet')))) return off('phone_off');
    if ((staff.fcmTokens || []).some((t) => t && t.token && !isApp(t))) return off('browser');
    return off('no_phone');
}

// Which screen to show at login. null = none.
//   'turn_on'  a phone in the app with notifications off
//   'no_phone' signed in on an iPad/computer and no phone is connected
export function loginAlertScreen({ native, form, sharedMode, permission, staff, status = null, deviceId = null }) {
    if (!staff) return null;
    if (native && form === 'phone' && !sharedMode) {
        return permission === 'denied' || permission === 'default' ? 'turn_on' : null;
    }
    // This iPad/computer itself is not their phone.
    const others = { ...staff, fcmTokens: (staff.fcmTokens || []).filter((t) => t && (!deviceId || t.deviceId !== deviceId)) };
    return alertsFor(others, status).on ? null : 'no_phone';
}

// "Once per login": set when the screen was answered or wasn't needed, so a
// page refresh or an app update doesn't bring it back; App clears it whenever
// nobody is signed in.
const DONE_KEY = 'ddmau:alertsScreenDone';
export const alertsScreenDone = (name) => { try { return sessionStorage.getItem(DONE_KEY) === name; } catch { return false; } };
export const markAlertsScreenDone = (name) => { try { sessionStorage.setItem(DONE_KEY, name); } catch { /* private mode */ } };
export const resetAlertsScreen = () => { try { sessionStorage.removeItem(DONE_KEY); } catch { /* private mode */ } };

// Accounts that aren't a person on the team.
export const isTeamMember = (s) => !!(s && s.name && s.active !== false && !/^(test|app reviewer)$/i.test(s.name.trim()));

const SENT_KEY = 'ddmau:pushStatusSent';
const RESEND_MS = 12 * 3600 * 1000;
const inFlight = new Set();   // offline, a save waits: never queue it twice
// Save this phone's setting — only when it changed or is half a day old.
export async function reportPushStatus({ staffName, deviceId, permission, platform, form }) {
    if (TEST_MODE || !staffName || !deviceId || !['granted', 'denied', 'default'].includes(permission)) return false;
    const perm = permission === 'granted' && platform === 'android' && androidCantTell() ? 'unknown' : permission;
    const key = `${staffName}|${deviceId}|${perm}`;
    if (inFlight.has(key)) return false;
    try {
        const prev = JSON.parse(localStorage.getItem(SENT_KEY) || 'null');
        if (prev && prev.key === key && Date.now() - prev.at < RESEND_MS) return false;
    } catch { /* unreadable — send again */ }
    inFlight.add(key);
    try {
        await setDoc(doc(db, PUSH_STATUS, pushStatusId(staffName)), {
            staffName,
            devices: { [deviceId]: { perm, platform, form, at: Date.now() } },
            updatedAt: serverTimestamp(),
        }, { merge: true });
    } finally {
        inFlight.delete(key);
    }
    try { localStorage.setItem(SENT_KEY, JSON.stringify({ key, at: Date.now() })); } catch { /* private mode */ }
    return true;
}

export async function readPushStatus(staffName) {
    try { return (await getDoc(doc(db, PUSH_STATUS, pushStatusId(staffName)))).data() || null; } catch { return null; }
}
