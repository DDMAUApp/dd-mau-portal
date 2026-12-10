// Stage B/C (2026-12-09): PINs leave the public list. Roster writes must
// keep working with no PINs in the list, still refuse to wipe a PIN the
// live list has, and still catch duplicate PINs using the PINs owners
// loaded from the server (setKnownPins).
import { describe, it, expect, afterEach } from 'vitest';
import { applyRosterMutation, setKnownPins, assignPin } from '../staffDoc';

const p = (id, name, pin, extra = {}) => ({ id, name, ...(pin != null ? { pin } : {}), ...extra });
const STAGE_C = { rev: 3, list: [p(40, 'Andrew', null), p(2, 'Emma', null), p(3, 'Julio', null)] };

afterEach(() => setKnownPins({}));

describe('roster writes with PINs off the list', () => {
    it('a staff self-edit works when nobody has a PIN in the list', () => {
        const r = applyRosterMutation(STAGE_C, l => l.map(s => s.id === 2 ? { ...s, birthday: '01-02' } : s));
        expect(r.changed).toHaveLength(1);
    });
    it('still refuses to wipe a PIN the live list has (stage B)', () => {
        const B = { rev: 1, list: [p(1, 'A', '1111'), p(2, 'B', '2222')] };
        expect(() => applyRosterMutation(B, l => l.map(s => s.id === 2 ? { ...s, pin: '' } : s))).toThrowError(/invalid_pin/);
        expect(() => applyRosterMutation(B, l => l.map(s => { if (s.id !== 2) return s; const { pin, ...rest } = s; return rest; }))).toThrowError(/invalid_pin/);
    });
    it('a new person must still come with a PIN', () => {
        expect(() => applyRosterMutation(STAGE_C, l => [...l, p(9, 'New', null)])).toThrowError(/invalid_pin/);
        expect(applyRosterMutation(STAGE_C, l => [...l, p(9, 'New', '4444')]).changed).toHaveLength(1);
    });
    it('a malformed PIN is still refused', () => {
        expect(() => applyRosterMutation(STAGE_C, l => l.map(s => s.id === 2 ? { ...s, pin: '12a4' } : s))).toThrowError(/invalid_pin/);
    });
    it('catches a duplicate against server-known PINs', () => {
        setKnownPins({ 40: '1234', 2: '5555', 3: '7777' });
        expect(() => applyRosterMutation(STAGE_C, l => l.map(s => s.id === 3 ? { ...s, pin: '1234' } : s))).toThrowError(/dup_pin/);
        const ok = applyRosterMutation(STAGE_C, l => l.map(s => s.id === 3 ? { ...s, pin: '4321' } : s));
        expect(ok.changed[0].after.pin).toBe('4321');
    });
    it("changing your own PIN doesn't collide with your old one", () => {
        setKnownPins({ 40: '1234', 2: '5555' });
        // new list pin overrides the known one for that same person
        expect(() => applyRosterMutation(STAGE_C, l => l.map(s => s.id === 2 ? { ...s, pin: '1234' } : s))).toThrowError(/dup_pin/);
        expect(applyRosterMutation(STAGE_C, l => l.map(s => s.id === 2 ? { ...s, pin: '5555' } : s)).changed).toHaveLength(1);
    });
    it('assignPin avoids server-known PINs', () => {
        setKnownPins({ 40: '1234' });
        expect(assignPin(STAGE_C.list, '1234').changed).toBe(true);
        expect(assignPin(STAGE_C.list, '4321')).toEqual({ pin: '4321', changed: false });
    });
});
