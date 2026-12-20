// Login message + on/off list (2026-12-19 chat reach audit).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, fireEvent, cleanup, within } from '@testing-library/react';

const h = vi.hoisted(() => ({ perm: 'denied', shared: false, status: null, roster: [], enable: null, settings: null, setDoc: null, subs: [] }));
vi.mock('../firebase', () => ({ db: {} }));
vi.mock('firebase/firestore', () => {
    h.setDoc = vi.fn(async () => {});
    return {
        getDoc: async () => ({ data: () => h.status }),
        doc: (_d, ...p) => ({ path: p.join('/') }), collection: (_d, ...p) => ({ path: p.join('/') }),
        setDoc: h.setDoc, serverTimestamp: () => 'ts',
        onSnapshot: (ref, cb) => { h.subs.push([ref.path, cb]); return () => {}; },
    };
});
vi.mock('../messaging', () => {
    h.enable = vi.fn(async () => ({ ok: true })); h.settings = vi.fn(() => true);
    return { enableFcmPush: h.enable, openPhoneSettings: h.settings, getPushPermission: async () => h.perm, isSharedDeviceModeEnabled: () => h.shared };
});
vi.mock('../data/staffDoc', () => ({ latestStaffData: () => ({ list: h.roster }) }));
vi.mock('./ModalPortal', () => ({ default: ({ children }) => children }));
vi.mock('./InstallAppButton', () => ({ IOS_APP_URL: 'https://ios', ANDROID_APP_URL: 'https://android' }));
vi.mock('../toast', () => ({ toast: vi.fn() }));
vi.mock('../data/chatDm', () => { h.dm = vi.fn(async ({ toName }) => ({ ok: toName !== 'Broken' })); return { sendDirectMessage: h.dm }; });
vi.mock('qrcode', () => ({ default: { toDataURL: async () => 'data:,' } }));

import AlertsOffScreen from './AlertsOffScreen';
import AlertsStatusList from './AlertsStatusList';
import { alertsFor, androidCantTell, deviceForm, loginAlertScreen, resetAlertsScreen } from '../data/pushStatus';

const setUa = (ua) => Object.defineProperty(navigator, 'userAgent', { value: ua, configurable: true });
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)';
const IPAD = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)';
const native = (p) => { window.Capacitor = { isNativePlatform: () => true, getPlatform: () => p }; };
const tick = async () => { await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); }); };

beforeEach(() => { localStorage.clear(); sessionStorage.clear(); h.status = null; h.perm = 'denied'; h.shared = false; h.subs.length = 0; h.roster = [{ name: 'Ruby' }]; h.enable.mockClear(); h.settings.mockClear(); h.setDoc.mockClear(); native('ios'); setUa(IPHONE); });
afterEach(() => { cleanup(); vi.useRealTimers(); delete window.Capacitor; });

describe('message at login', () => {
    it('iPhone with notifications off: says required for work, opens Settings, can be skipped', async () => {
        render(<AlertsOffScreen staffName="Ruby" />); await tick();
        expect(screen.getByText(/required for work so we can communicate/)).toBeTruthy();
        fireEvent.click(screen.getByText('Open Settings')); await tick();
        expect(h.settings).toHaveBeenCalledTimes(1);
        fireEvent.click(screen.getByText('Not now'));
        expect(screen.queryByText(/required for work/)).toBeNull();
    });
    it('a page refresh does not bring it back; the next login does', async () => {
        render(<AlertsOffScreen staffName="Ruby" />); await tick();
        fireEvent.click(screen.getByText('Not now'));
        cleanup(); render(<AlertsOffScreen staffName="Ruby" />); await tick();
        expect(screen.queryByText(/required for work/)).toBeNull();
        cleanup(); resetAlertsScreen();   // App: nobody signed in
        render(<AlertsOffScreen staffName="Ruby" />); await tick();
        expect(screen.getByText(/required for work/)).toBeTruthy();
    });
    it('never covers someone mid-work: their phone signing out later changes nothing here', async () => {
        delete window.Capacitor; setUa(IPAD); h.roster = [{ name: 'Ruby', fcmTokens: [{ token: 't', platform: 'ios', deviceId: 'd' }] }];
        render(<AlertsOffScreen staffName="Ruby" />); await tick();
        h.roster = [{ name: 'Ruby', fcmTokens: [] }];
        await act(async () => { window.dispatchEvent(new Event('ddmau:staffRosterServer')); }); await tick();
        expect(screen.queryByText(/required for work/)).toBeNull();
    });
    it('roster arrives late: still shows', async () => {
        h.roster = []; render(<AlertsOffScreen staffName="Ruby" />); await tick();
        expect(screen.queryByText(/required for work/)).toBeNull();
        h.roster = [{ name: 'Ruby' }];
        await act(async () => { window.dispatchEvent(new Event('ddmau:staffRosterServer')); }); await tick();
        expect(screen.getByText(/required for work/)).toBeTruthy();
    });
    it('offline: waits on one save instead of queueing one every 2 seconds', async () => {
        vi.useFakeTimers(); h.setDoc.mockImplementation(() => new Promise(() => {}));
        render(<AlertsOffScreen staffName="Offline Person" />); h.roster = [{ name: 'Offline Person' }];
        await act(async () => { window.dispatchEvent(new Event('ddmau:staffRosterServer')); await vi.advanceTimersByTimeAsync(20000); });
        expect(screen.getByText(/required for work/)).toBeTruthy();
        expect(h.setDoc).toHaveBeenCalledTimes(1);
        h.setDoc.mockImplementation(async () => {});
    });
    it('an iPad is not their phone, even one that gets alerts', async () => {
        setUa(IPAD); h.perm = 'granted';
        h.roster = [{ name: 'Ruby', fcmTokens: [{ token: 't', platform: 'ios', deviceId: 'ipad2' }] }];
        h.status = { devices: { ipad2: { perm: 'granted', form: 'tablet' } } };
        render(<AlertsOffScreen staffName="Ruby" />); await tick();
        expect(screen.getByText('No phone is connected for you')).toBeTruthy();
    });
    it('never asked yet: the button asks the phone', async () => {
        h.perm = 'default'; render(<AlertsOffScreen staffName="Ruby" />); await tick();
        fireEvent.click(screen.getByText('Turn on notifications')); await tick();
        expect(h.enable).toHaveBeenCalledWith('Ruby'); expect(h.settings).not.toHaveBeenCalled();
    });
    it('switched on in Settings: closes by itself and connects the phone', async () => {
        vi.useFakeTimers();
        render(<AlertsOffScreen staffName="Ruby" />); await tick();
        h.perm = 'granted';
        await act(async () => { await vi.advanceTimersByTimeAsync(2100); });
        expect(screen.queryByText(/required for work/)).toBeNull();
        expect(h.enable).toHaveBeenCalledTimes(1);
    });
    it('notifications on: nothing shows, and the phone reports it once', async () => {
        h.perm = 'granted'; render(<AlertsOffScreen staffName="Ruby" />); await tick();
        expect(screen.queryByText(/required for work/)).toBeNull();
        expect(h.setDoc).toHaveBeenCalledTimes(1);
        expect(Object.values(h.setDoc.mock.calls[0][1].devices)[0]).toMatchObject({ perm: 'granted', form: 'phone', platform: 'ios' });
        cleanup(); render(<AlertsOffScreen staffName="Ruby" />); await tick();
        expect(h.setDoc).toHaveBeenCalledTimes(1);
    });
    it('store iPad: shows how to connect a phone only to people without one, and never reports the iPad', async () => {
        setUa(IPAD); h.shared = true;
        render(<AlertsOffScreen staffName="Ruby" language="es" />); await tick();
        expect(screen.getByText('No tienes un teléfono conectado')).toBeTruthy();
        expect(screen.getByText(/obligatorias para el trabajo/)).toBeTruthy();
        expect(screen.queryByText('Activar notificaciones')).toBeNull();
        cleanup(); h.roster = [{ name: 'Ruby', fcmTokens: [{ token: 't', platform: 'ios', deviceId: 'd' }] }];
        render(<AlertsOffScreen staffName="Ruby" />); await tick();
        expect(screen.queryByText(/required for work/)).toBeNull();
        expect(h.setDoc).not.toHaveBeenCalled();
    });
    it('roster not loaded or permission unreadable: stays quiet', () => {
        expect(loginAlertScreen({ native: true, form: 'phone', permission: 'denied', staff: null })).toBeNull();
        expect(loginAlertScreen({ native: true, form: 'phone', permission: 'unsupported', staff: {} })).toBeNull();
    });
    it('tells phones from tablets', () => {
        expect(deviceForm(IPHONE)).toBe('phone'); expect(deviceForm(IPAD)).toBe('tablet');
        expect(deviceForm('Android 14; Mobile')).toBe('phone'); expect(deviceForm('Android 14; SM-X200')).toBe('tablet');
    });
});

describe('on / off list', () => {
    const now = Date.now(); const day = 86400000;
    const tok = { token: 't', platform: 'ios', deviceId: 'd1' };
    const dev = (perm) => ({ devices: { d1: { perm, form: 'phone' } } });
    it('a registered phone that says "off" counts as off', () => {
        expect(alertsFor({ fcmTokens: [tok], lastSignInAt: now }, dev('denied'))).toMatchObject({ on: false, why: 'phone_off' });
        expect(alertsFor({ fcmTokens: [tok], lastSignInAt: now }, dev('granted'))).toEqual({ on: true, why: null, confirmed: true, cantTell: false });
        expect(alertsFor({ fcmTokens: [tok], lastSignInAt: now }, null)).toEqual({ on: true, why: null, confirmed: false, cantTell: false });
        expect(alertsFor({ fcmTokens: [tok], lastSignInAt: now }, dev('unknown'))).toMatchObject({ on: true, confirmed: false, cantTell: true });
    });
    it('gives the reason it is off', () => {
        expect(alertsFor({ lastSignInAt: now, lastSignInNative: true, lastSignInPlatform: 'iOS' }, null).why).toBe('phone_off');
        expect(alertsFor({ lastSignInAt: now, lastSignInNative: true, lastSignInPlatform: 'Mac' }, null).why).toBe('no_phone');
        expect(alertsFor({ lastSignInAt: now, fcmTokens: [{ token: 'web' }] }, null).why).toBe('browser');
        expect(alertsFor({ lastSignInAt: now - 61 * day }, null).why).toBe('inactive');
        expect(alertsFor({}, null).why).toBe('inactive');
        expect(alertsFor({ lastSignInAt: now }, dev('granted')).why).toBe('signed_out');
        expect(alertsFor({ lastSignInAt: now, fcmTokens: [tok] }, { devices: { d1: { perm: 'granted', form: 'tablet' } } }).why).toBe('no_phone');
        expect(alertsFor({ lastSignInAt: now, lastSignInNative: true, lastSignInPlatform: 'Android' }, { devices: { x: { perm: 'granted', form: 'tablet' } } }).why).toBe('no_phone');
        expect(androidCantTell('Android 12; Mobile')).toBe(true); expect(androidCantTell('Android 13; Mobile')).toBe(false); expect(androidCantTell(IPHONE)).toBe(false);
    });
    it('shows both groups and filters by store', async () => {
        render(<AlertsStatusList />);
        const send = (p, v) => act(() => { h.subs.find(([x]) => x === p)[1](v); });
        send('config/staff', { data: () => ({ list: [
            { name: 'Piper', location: 'webster', scheduleSide: 'foh', fcmTokens: [tok], lastSignInAt: now },
            { name: 'Sam', location: 'maryland', scheduleSide: 'foh', lastSignInAt: now, lastSignInPlatform: 'Mac' },
            { name: 'Test', location: 'both' }, { name: 'Gone', active: false }] }) });
        send('push_status', { docs: [{ id: 'Piper', data: () => dev('granted') }] });
        expect(screen.getByText('1 on · 1 off')).toBeTruthy();
        expect(within(screen.getByText(/No phone connected/).parentElement).getByText('Sam')).toBeTruthy();
        fireEvent.click(screen.getByText('Webster'));
        expect(screen.queryByText('Sam')).toBeNull(); expect(screen.getByText('Piper')).toBeTruthy();
    });
    const fill = (list) => {
        const send = (p, v) => act(() => { h.subs.find(([x]) => x === p)[1](v); });
        send('config/staff', { data: () => ({ list }) }); send('push_status', { docs: [] });
    };
    it('sends the message only to the people picked; a failed one stays picked', async () => {
        render(<AlertsStatusList staffName="Boss" />);
        fill(['Sam', 'Broken', 'Other', 'Boss'].map((name) => ({ name, lastSignInAt: now, lastSignInPlatform: 'Mac' })));
        expect(screen.queryByLabelText('Pick Boss')).toBeNull();
        fireEvent.click(screen.getByLabelText('Pick Sam')); fireEvent.click(screen.getByLabelText('Pick Broken'));
        expect(h.dm).not.toHaveBeenCalled();
        await act(async () => { fireEvent.click(screen.getByText('Send chat message (2)')); });
        expect(h.dm.mock.calls.map(([m]) => m.toName).sort()).toEqual(['Broken', 'Sam']);
        expect(h.dm.mock.calls[0][0].text).toMatch(/required for work[\s\S]*obligatorias para el trabajo/);
        expect(screen.getByLabelText('Pick Sam').checked).toBe(false);
        expect(screen.getByLabelText('Pick Broken').checked).toBe(true);
        expect(screen.getByText(/not sent, try again/)).toBeTruthy();
    });
    it('Text button is for admins only and needs a phone number', () => {
        const list = [{ name: 'Sam', lastSignInAt: now, lastSignInPlatform: 'Mac', phoneE164: '+15555550100' }, { name: 'Other', lastSignInAt: now, lastSignInPlatform: 'Mac' }];
        render(<AlertsStatusList staffName="Boss" />); fill(list);
        expect(screen.queryByLabelText('Text Sam')).toBeNull();
        cleanup(); h.subs.length = 0; render(<AlertsStatusList staffName="Boss" canText />); fill(list);
        expect(screen.getByLabelText('Text Sam').getAttribute('href')).toContain('sms:+15555550100?body=DD%20Mau');
        expect(screen.queryByLabelText('Text Other')).toBeNull();
    });
});
