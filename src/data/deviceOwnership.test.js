// 2026-12-22 notifications deep dive: borrowed phones/iPads stay with their
// owner, store-iPad switches from Admin, and the "didn't reach" summary.
import { describe, expect, it, vi } from 'vitest';
import { deviceOwner, planTokenBinding, DEVICE_OWNER_ACTIVE_MS } from './noChangeSaves';
import { remoteSwitch, recentUsers } from './deviceRegistry';
import { summarizeMisses, lastDays } from '../components/PushMissesCard';
import { deviceGroup, reasonText } from '../components/DevicesList';
import { shouldTellOwner } from '../components/DeviceOwnerBanner';

vi.mock('../firebase', () => ({ db: {}, default: {}, functions: {} }));

const NOW = 1_800_000_000_000;
const IPAD = 'ipad-laura';
const app = (token, deviceId, extra = {}) => ({ token, deviceId, lastSeen: NOW - 1000, platform: 'ios', tokenKind: 'apns_raw', owned: true, ...extra });
const person = (name, fcmTokens = [], extra = {}) => ({ name, id: name, fcmTokens, lastSignInAt: NOW - 1000, ...extra });
const bind = (list, name, token, deviceId, opts) => planTokenBinding(list, name, token, deviceId, 'ios', 'apns_raw', NOW, opts);

describe('deviceOwner', () => {
    it('someone else’s active iPad: they own it', () => {
        const list = [person('Laura', [app('T-ipad', IPAD)]), person('Jillian')];
        expect(deviceOwner(list, 'Jillian', 'T-ipad', IPAD, 'ios', NOW)).toBe('Laura');
    });
    it('my own device: no other owner', () => {
        const list = [person('Laura', [app('T-ipad', IPAD)])];
        expect(deviceOwner(list, 'Laura', 'T-ipad', IPAD, 'ios', NOW)).toBe(null);
    });
    it('browsers keep last-sign-in-wins', () => {
        const list = [person('Laura', [{ token: 'W', deviceId: 'web-1', lastSeen: NOW }]), person('Bo')];
        expect(deviceOwner(list, 'Bo', 'W', 'web-1', undefined, NOW)).toBe(null);
    });
    it('owner gone 30+ days, archived, or inactive: no owner', () => {
        const old = NOW - DEVICE_OWNER_ACTIVE_MS - 1;
        expect(deviceOwner([person('Old', [app('T', IPAD, { lastSeen: old })], { lastSignInAt: old }), person('Bo')], 'Bo', 'T', IPAD, 'ios', NOW)).toBe(null);
        expect(deviceOwner([person('Gone', [app('T', IPAD)], { archived: true }), person('Bo')], 'Bo', 'T', IPAD, 'ios', NOW)).toBe(null);
        expect(deviceOwner([person('Off', [app('T', IPAD)], { active: false }), person('Bo')], 'Bo', 'T', IPAD, 'ios', NOW)).toBe(null);
    });
    it('on two other people already: nobody clearly owns it', () => {
        const list = [person('A', [app('T', IPAD)]), person('B', [app('T', IPAD)]), person('C')];
        expect(deviceOwner(list, 'C', 'T', IPAD, 'ios', NOW)).toBe(null);
    });
    it('a Firestore timestamp for lastSeen still counts', () => {
        const ts = { toMillis: () => NOW - 5000 };
        const list = [person('Laura', [app('T', IPAD, { lastSeen: ts })], { lastSignInAt: 0 }), person('Bo')];
        expect(deviceOwner(list, 'Bo', 'T', IPAD, 'ios', NOW)).toBe('Laura');
    });
});

describe('planTokenBinding with an owner', () => {
    const list = [person('Laura', [app('T-ipad', IPAD), app('T-phone', 'phone-laura')]), person('Jillian', [app('T-j', 'phone-j')])];
    it('borrower: nothing written, owner keeps the iPad', () => {
        const r = bind(list, 'Jillian', 'T-ipad', IPAD);
        expect(r.ownedBy).toBe('Laura');
        expect(r.nextList).toBe(null);
        expect(r.alreadyBound).toBe(false);
    });
    it('"it’s mine now": moves it like before', () => {
        const r = bind(list, 'Jillian', 'T-ipad', IPAD, { claim: true });
        expect(r.ownedBy).toBeUndefined();
        const laura = r.nextList.find((s) => s.name === 'Laura');
        const jill = r.nextList.find((s) => s.name === 'Jillian');
        expect(laura.fcmTokens.map((t) => t.token)).toEqual(['T-phone']);
        expect(jill.fcmTokens[0].token).toBe('T-ipad');
    });
    it('owner signing back in: already bound, nothing to sweep', () => {
        expect(bind(list, 'Laura', 'T-ipad', IPAD).alreadyBound).toBe(true);
    });
});

describe('remoteSwitch (Admin store-iPad switch)', () => {
    const want = (on, at = 10) => ({ wantShared: on, wantSharedAt: at });
    it('nothing asked, or already applied', () => {
        expect(remoteSwitch(null, 0, { phone: false, sharedNow: false })).toBe(null);
        expect(remoteSwitch(want(true, 10), 10, { phone: false, sharedNow: false })).toBe(null);
    });
    it('new switch on an iPad applies', () => {
        expect(remoteSwitch(want(true), 0, { phone: false, sharedNow: false })).toEqual({ shared: true });
        expect(remoteSwitch(want(false), 0, { phone: false, sharedNow: true })).toEqual({ shared: false });
    });
    it('phones refuse store mode', () => {
        expect(remoteSwitch(want(true), 0, { phone: true, sharedNow: false })).toEqual({ refuse: 'phone' });
    });
    it('already in that mode: just acknowledged', () => {
        expect(remoteSwitch(want(true), 0, { phone: false, sharedNow: true })).toEqual({ shared: true, already: true });
    });
});

describe('recentUsers', () => {
    it('last 14 days, newest first', () => {
        const users = { A: NOW - 1000, B: NOW - 20 * 86400000, C: NOW - 10 };
        expect(recentUsers(users, NOW).map((u) => u.name)).toEqual(['C', 'A']);
    });
});

describe('summarizeMisses', () => {
    it('adds up days per person and lists items newest first', () => {
        const days = [
            { byStaff: { Laura: { count: 2, types: { chat_message: 2 }, lastAt: 5 } }, items: [{ name: 'Laura', at: 5, type: 'shift_deleted' }] },
            null,
            { byStaff: { Laura: { count: 1, types: { chat_message: 1 } }, Bo: { count: 4, types: { eighty_six_new: 4 } } }, items: [{ name: 'Bo', at: 9, type: 'chat_message', important: true }] },
        ];
        const s = summarizeMisses(days);
        expect(s.people.map((p) => [p.name, p.count])).toEqual([['Bo', 4], ['Laura', 3]]);
        expect(s.people[1].types.chat_message).toBe(3);
        expect(s.items.map((i) => i.name)).toEqual(['Bo', 'Laura']);
    });
    it('7 distinct days', () => {
        expect(lastDays(7, NOW)).toHaveLength(7);
    });
});

describe('DevicesList helpers', () => {
    it('groups store, looks-like-store and personal', () => {
        expect(deviceGroup({ shared: true }, NOW)).toBe('store');
        expect(deviceGroup({ form: 'tablet', users: { A: NOW, B: NOW, C: NOW } }, NOW)).toBe('maybe_store');
        expect(deviceGroup({ form: 'phone', users: { A: NOW, B: NOW, C: NOW } }, NOW)).toBe('personal');
        expect(deviceGroup({ form: 'tablet', users: { A: NOW } }, NOW)).toBe('personal');
    });
    it('explains why alerts aren’t connected', () => {
        expect(reasonText({ push: { reason: 'connected' } }, false)).toBe('');
        expect(reasonText({ push: { reason: 'owned-by-other', owner: 'Laura' } }, false)).toMatch(/Laura/);
        expect(reasonText({ perm: 'denied', push: { reason: 'connected' } }, false)).toMatch(/turned off/);
        expect(reasonText({ shared: true }, false)).toMatch(/Store iPad/);
    });
});

describe('shouldTellOwner', () => {
    it('once per owner and day on this device', () => {
        expect(shouldTellOwner(null, 'Laura', '2026-12-22')).toBe(true);
        expect(shouldTellOwner({ owner: 'Laura', staffName: 'Jill', day: '2026-12-22' }, 'Laura', '2026-12-22')).toBe(false);
        expect(shouldTellOwner({ owner: 'Laura', staffName: 'Bo', day: '2026-12-22' }, 'Laura', '2026-12-22')).toBe(false);
        expect(shouldTellOwner({ owner: 'Laura', staffName: 'Jill', day: '2026-12-21' }, 'Laura', '2026-12-22')).toBe(true);
    });
});
