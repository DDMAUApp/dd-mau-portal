import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { matchPin, roleFor, claimsFor, lockMsFor, validEmail, passwordProblem, maskEmail, uidFor } = require('./staffAuth.js');

const roster = [
    { id: 40, name: 'Owner A', pin: '1111' },
    { id: 7, name: 'Cook B', pin: 2222, role: 'Line Cook' },
    { id: 8, name: 'Lead C', pin: ' 3333 ', role: 'Kitchen Manager' },
    { id: 9, name: 'Dup D', pin: '4444' },
    { id: 10, name: 'Dup E', pin: '4444' },
    { id: 11, name: 'No pin' },
    { name: 'No id', pin: '5555' },
];

describe('matchPin', () => {
    it('matches the same way the lock screen does (string/number/whitespace)', () => {
        expect(matchPin(roster, '2222').map((s) => s.id)).toEqual([7]);
        expect(matchPin(roster, '3333').map((s) => s.id)).toEqual([8]);
    });
    it('returns every person on a shared PIN', () => {
        expect(matchPin(roster, '4444').map((s) => s.id)).toEqual([9, 10]);
    });
    it('never matches empty, short or non-digit PINs, or entries without an id', () => {
        for (const p of ['', '   ', '123', '12345', 'abcd', null, undefined, '5555']) expect(matchPin(roster, p)).toEqual([]);
    });
});

describe('roles and claims', () => {
    it('owners by id, managers by title, everyone else staff', () => {
        expect(roleFor(roster[0])).toBe('owner');
        expect(roleFor(roster[2])).toBe('manager');
        expect(roleFor(roster[1])).toBe('staff');
    });
    it('claims carry staffId, tenant and role; uid is staff_<id>', () => {
        expect(claimsFor(roster[1])).toEqual({ staffId: 7, tenant: 'ddmau', role: 'staff' });
        expect(uidFor(7)).toBe('staff_7');
    });
});

describe('lockout tiers', () => {
    it('matches the lock screen: 5→30s, 10→5min, 15→30min', () => {
        expect(lockMsFor(4)).toBe(0);
        expect(lockMsFor(5)).toBe(30_000);
        expect(lockMsFor(10)).toBe(300_000);
        expect(lockMsFor(16)).toBe(1_800_000);
    });
});

describe('email + password checks', () => {
    it('emails', () => {
        expect(validEmail(' Maria.G@Gmail.com ')).toBe(true);
        for (const e of ['', 'a@b', 'no-at.com', 'two words@x.com', 'x@y.c']) expect(validEmail(e)).toBe(false);
    });
    it('passwords need 8+ with a letter and a number', () => {
        expect(passwordProblem('pho2026!')).toBe(null);
        expect(passwordProblem('short1')).toBe('short');
        expect(passwordProblem('allletters')).toBe('weak');
        expect(passwordProblem('12345678')).toBe('weak');
    });
    it('masks email for display', () => {
        expect(maskEmail('maria@gmail.com')).toBe('ma•••@gmail.com');
        expect(maskEmail('jo@x.com')).toBe('j••@x.com');
    });
});
