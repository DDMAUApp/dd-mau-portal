// Device report + store-iPad switch (2026-12-22, notifications deep dive).
//
// Every phone/iPad in the app keeps one doc, /devices/{deviceId}, saying who
// uses it, whether it's a store iPad, its alert setting, why it isn't
// connected for alerts (if it isn't), and which app it runs. Admin →
// Notifications lists them ("Phones and iPads") and can turn store-iPad mode
// on or off from there: the device picks that up the next time it's opened
// or someone signs in.
//
//   /devices/{deviceId} = { deviceId, form, platform, screen, shared, user,
//       users: { name: ms }, lastAt, appVersion, nativeVersion, perm,
//       push: { reason, owner, at },
//       // written by Admin, read by the device:
//       label, wantShared, wantSharedAt, wantSharedBy,
//       // written back by the device:
//       appliedAt, refused }
//
// Never stores push tokens.
import { doc, getDoc, setDoc, serverTimestamp } from 'firebase/firestore';
import { Capacitor } from '@capacitor/core';
import { db } from '../firebase';
import { TEST_MODE } from './testMode';
import { getOrCreateDeviceId } from './deviceId';
import { deviceForm } from './pushStatus';
import {
    getPushPermission, isPhoneApp, isSharedDeviceModeEnabled, purgeDeviceTokensAllStaff,
    readLastPushResult, setSharedDeviceMode,
} from '../messaging';

export const DEVICES = 'devices';
const APP_VERSION = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : 'dev';
const SENT_KEY = 'ddmau:deviceReport';
const APPLIED_KEY = 'ddmau:remoteSharedApplied';
const RESEND_MS = 6 * 3600 * 1000;
const CHECK_MS = 2 * 60 * 1000;     // look for an Admin switch at most this often

const isNative = () => { try { return Capacitor.isNativePlatform(); } catch { return false; } };

let _native = null;
async function nativeVersion() {
    if (_native !== null) return _native;
    _native = '';
    try {
        const { App } = await import('@capacitor/app');
        const info = await Promise.race([App.getInfo(), new Promise((r) => setTimeout(() => r(null), 3000))]);
        if (info?.version) _native = info.build ? `${info.version} (${info.build})` : info.version;
    } catch { /* older binary */ }
    return _native;
}

// Pure: who used this device in the last `days` days, newest first.
export function recentUsers(users, now = Date.now(), days = 14) {
    return Object.entries(users && typeof users === 'object' ? users : {})
        .filter(([, at]) => now - Number(at) < days * 86400000)
        .sort((a, b) => b[1] - a[1])
        .map(([name, at]) => ({ name, at: Number(at) }));
}

// Pure: what to do with an Admin switch. → null | { shared: bool } | { refuse: 'phone' }
export function remoteSwitch(data, appliedAt, { phone, sharedNow }) {
    if (!data || typeof data.wantShared !== 'boolean' || !(Number(data.wantSharedAt) > 0)) return null;
    if (Number(data.wantSharedAt) <= (Number(appliedAt) || 0)) return null;
    if (data.wantShared && phone) return { refuse: 'phone' };
    if (data.wantShared === sharedNow) return { shared: sharedNow, already: true };
    return { shared: data.wantShared };
}

let _lastCheck = 0;
let _running = null;

// Call at sign-in, sign-out and when the app comes back. Cheap: one read at
// most every 2 minutes, one write when something changed (or every 6 hours).
export function reportDevice(staffName) {
    if (TEST_MODE || !isNative()) return Promise.resolve(false);
    if (_running) return _running;
    _running = run(staffName || null).catch((e) => { console.warn('[devices] report failed:', e?.message); return false; })
        .finally(() => { _running = null; });
    return _running;
}

async function run(staffName) {
    const now = Date.now();
    const deviceId = getOrCreateDeviceId();
    if (!deviceId) return false;
    let prevKey = null;
    let prevAt = 0;
    try { const p = JSON.parse(localStorage.getItem(SENT_KEY) || 'null'); prevKey = p?.key; prevAt = p?.at || 0; } catch { /* resend */ }

    const ref = doc(db, DEVICES, deviceId);
    let data = null;
    let extra = {};
    if (now - _lastCheck >= CHECK_MS) {
        _lastCheck = now;
        try { data = (await getDoc(ref)).data() || null; } catch { data = null; }
        let applied = 0;
        try { applied = Number(localStorage.getItem(APPLIED_KEY)) || 0; } catch { /* 0 */ }
        const sw = remoteSwitch(data, applied, { phone: isPhoneApp(), sharedNow: isSharedDeviceModeEnabled() });
        if (sw) {
            if (sw.refuse) {
                extra = { refused: sw.refuse, appliedAt: now };
            } else if (!sw.already) {
                await setSharedDeviceMode(sw.shared, staffName);
                if (sw.shared) { try { await purgeDeviceTokensAllStaff(); } catch { /* best-effort */ } }
                extra = { appliedAt: now, refused: null };
            } else {
                extra = { appliedAt: now, refused: null };
            }
            try { localStorage.setItem(APPLIED_KEY, String(data.wantSharedAt)); } catch { /* applies again next time: harmless */ }
        }
    }

    const shared = isSharedDeviceModeEnabled();
    const perm = await getPushPermission();
    const last = readLastPushResult();
    const key = JSON.stringify([staffName, shared, perm, last?.reason || null, last?.owner || null, APP_VERSION]);
    if (key === prevKey && now - prevAt < RESEND_MS && !Object.keys(extra).length) return false;

    let screen = null;
    try { screen = `${window.screen.width}x${window.screen.height}`; } catch { /* label only */ }
    let platform = 'web';
    try { platform = Capacitor.getPlatform(); } catch { /* web */ }
    await setDoc(ref, {
        deviceId,
        form: deviceForm(),
        platform,
        screen,
        shared,
        user: staffName,
        // merge:true merges maps key by key: this adds/updates one person.
        ...(staffName ? { users: { [staffName]: now } } : {}),
        lastAt: now,
        at: serverTimestamp(),
        appVersion: APP_VERSION,
        nativeVersion: await nativeVersion(),
        perm,
        push: last ? { reason: last.reason || null, owner: last.owner || null, at: last.at || null } : null,
        ...extra,
    }, { merge: true });
    try { localStorage.setItem(SENT_KEY, JSON.stringify({ key, at: now })); } catch { /* resend next time */ }
    return true;
}
