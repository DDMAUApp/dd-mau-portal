// Renders the two new Admin cards with sample data (no database).
import { describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const NOW = Date.now();
const devices = [
    { id: 'd1', deviceId: 'd1', form: 'tablet', platform: 'ios', shared: false, user: 'Yency', lastAt: NOW - 60000,
        users: { Yency: NOW - 60000, Marcos: NOW - 3600000, Danna: NOW - 7200000, Rubisel: NOW - 9000000 }, push: { reason: 'connected' }, appVersion: '1.0.573 · abc', nativeVersion: '1.0 (12)' },
    { id: 'd2', deviceId: 'd2', form: 'tablet', platform: 'ios', shared: true, label: 'Webster front iPad', lastAt: NOW - 120000, users: {} },
    { id: 'd3', deviceId: 'd3', form: 'phone', platform: 'ios', shared: false, user: 'Jillian', lastAt: NOW - 30000,
        users: { Jillian: NOW - 30000 }, push: { reason: 'owned-by-other', owner: 'Laura' } },
];
const roster = [{ name: 'Yency', fcmTokens: [{ token: 't', deviceId: 'd1', platform: 'ios' }] }, { name: 'Laura', fcmTokens: [{ token: 'u', deviceId: 'd3', platform: 'ios' }] }];
const missDocs = { '0': { byStaff: { Laura: { count: 3, types: { chat_message: 2, shift_deleted: 1 } } }, items: [{ name: 'Laura', type: 'shift_deleted', status: 'no_device', at: NOW - 1000, id: 'n1', label: 'Your shift was removed' }] } };
const setDoc = vi.fn(() => Promise.resolve());

vi.mock('../firebase', () => ({ db: {}, default: {}, functions: {} }));
vi.mock('../toast', () => ({ toast: vi.fn() }));
vi.mock('firebase/firestore', () => ({
    collection: (_db, name) => ({ name }),
    doc: (_db, a, b) => ({ path: `${a}/${b}` }),
    query: (c) => c,
    where: () => null,
    setDoc: (...a) => setDoc(...a),
    serverTimestamp: () => 'ts',
    getDoc: (ref) => {
        const first = ref.path.startsWith('push_misses/') && !globalThis.__missServed;
        if (first) globalThis.__missServed = true;
        return Promise.resolve(first ? { exists: () => true, data: () => missDocs['0'] } : { exists: () => false, data: () => null });
    },
    onSnapshot: (ref, cb) => {
        if (ref.name === 'devices') cb({ docs: devices.map((d) => ({ id: d.id, data: () => d })) });
        else cb({ data: () => ({ list: roster }) });
        return () => {};
    },
}));
vi.mock('../messaging', () => ({
    getPushPermission: async () => 'granted', isPhoneApp: () => false, isSharedDeviceModeEnabled: () => false,
    purgeDeviceTokensAllStaff: async () => {}, readLastPushResult: () => null, setSharedDeviceMode: async () => ({ ok: true }),
}));

import DevicesList from './DevicesList';
import PushMissesCard from './PushMissesCard';

describe('DevicesList', () => {
    it('flags the busy iPad, lists store iPads and explains the borrowed phone', () => {
        render(<DevicesList startOpen staffName="Andrew" />);
        expect(screen.getByText(/Looks like a store iPad \(1\)/)).toBeTruthy();
        expect(screen.getByText(/Store iPads \(1\)/)).toBeTruthy();
        expect(screen.getByText('Webster front iPad')).toBeTruthy();
        expect(screen.getByText(/Alerts for Yency/)).toBeTruthy();
        expect(screen.getByText(/Borrowed: alerts stay with Laura/)).toBeTruthy();
        expect(screen.getByText(/1 need a look/)).toBeTruthy();
    });
    it('Make store iPad asks first, then saves the switch for the iPad to pick up', async () => {
        const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
        render(<DevicesList startOpen staffName="Andrew" />);
        fireEvent.click(screen.getAllByText('Make store iPad')[0]);
        expect(confirm).toHaveBeenCalled();
        await waitFor(() => expect(setDoc).toHaveBeenCalled());
        const [ref, data, opts] = setDoc.mock.calls[0];
        expect(ref.path).toBe('devices/d1');
        expect(data).toMatchObject({ wantShared: true, wantSharedBy: 'Andrew' });
        expect(opts).toEqual({ merge: true });
        confirm.mockRestore();
    });
});

describe('PushMissesCard', () => {
    it('shows who was missed and the schedule change they never got', async () => {
        render(<PushMissesCard startOpen />);
        await waitFor(() => expect(screen.getByText(/3 alerts · 1 people/)).toBeTruthy());
        expect(screen.getAllByText('Laura').length).toBeGreaterThan(0);
        expect(screen.getByText(/no phone connected/)).toBeTruthy();
    });
});
