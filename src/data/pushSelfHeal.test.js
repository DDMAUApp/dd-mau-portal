import { describe, it, expect } from 'vitest';
import { deviceTokenMissing } from './pushSelfHeal';

const roster = (tokens) => ({ list: [{ name: 'Elvis Reyes', fcmTokens: tokens }, { name: 'Katy', fcmTokens: [] }] });

describe('deviceTokenMissing', () => {
    it('missing when the person has no entry for this device (coworker took it)', () => {
        expect(deviceTokenMissing(roster([]), 'Elvis Reyes', 'dev1')).toBe(true);
        expect(deviceTokenMissing(roster([{ token: 'a', deviceId: 'other' }]), 'Elvis Reyes', 'dev1')).toBe(true);
    });
    it('not missing when this device is on their record', () => {
        expect(deviceTokenMissing(roster([{ token: 'a', deviceId: 'dev1' }]), 'Elvis Reyes', 'dev1')).toBe(false);
    });
    it('never guesses when unsure', () => {
        expect(deviceTokenMissing(null, 'Elvis Reyes', 'dev1')).toBe(false);          // roster not loaded
        expect(deviceTokenMissing(roster([]), 'Nobody', 'dev1')).toBe(false);          // not on roster
        expect(deviceTokenMissing(roster([]), 'Elvis Reyes', null)).toBe(false);       // never registered here
        expect(deviceTokenMissing(roster([]), null, 'dev1')).toBe(false);              // signed out
    });
});

describe('token rotation (2026-12-09 push audit)', () => {
    const data = { list: [{ name: 'Myia', fcmTokens: [{ token: 'old', deviceId: 'd1' }] }] };
    it('same device but a NEW token from Google/Apple → missing (re-bind)', () => {
        expect(deviceTokenMissing(data, 'Myia', 'd1', 'new')).toBe(true);
    });
    it('same token → fine', () => {
        expect(deviceTokenMissing(data, 'Myia', 'd1', 'old')).toBe(false);
        expect(deviceTokenMissing(data, 'Myia', 'd1', null)).toBe(false);
    });
});
