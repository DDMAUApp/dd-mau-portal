import { describe, it, expect } from 'vitest';
import {
    emptyDraft, validateStep, parseStaffPaste, mergeStaff, buildSubmission,
    draftForStorage, firstInvalidStep, guessSide,
} from './setupModel';

function filled() {
    const d = emptyDraft();
    d.restaurant = { ...d.restaurant, name: 'Pho Real', ownerName: 'Ana Lee', ownerEmail: 'ana@example.com', ownerPhone: '(314) 555-0100' };
    d.locations = [{ id: 'L1', name: 'Downtown', address: '1 Main St', phone: '' }];
    d.pos = { provider: 'toast', fields: { clientId: 'abc' }, perLocation: { L1: { restaurantGuid: '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0' } } };
    d.posSecrets = { clientSecret: 'shh' };
    d.staff = [{ id: 's1', firstName: 'Bo', lastName: 'Tran', access: 'staff' }];
    d.acceptedTerms = true;
    return d;
}

describe('validateStep', () => {
    it('a fully filled draft passes every step', () => {
        expect(firstInvalidStep(filled())).toBeNull();
    });
    it('restaurant needs name, owner and a real email', () => {
        const d = emptyDraft();
        const e = validateStep('restaurant', d);
        expect(e['restaurant.name']).toBe('required');
        expect(e['restaurant.ownerEmail']).toBe('email');
    });
    it('Toast needs the secret and a GUID per location', () => {
        const d = filled();
        d.posSecrets = {};
        d.pos.perLocation.L1.restaurantGuid = 'not-a-guid';
        const e = validateStep('pos', d);
        expect(e['pos.clientSecret']).toBe('required');
        expect(e['pos.L1.restaurantGuid']).toBe('guid');
    });
    it('duplicate location names and duplicate staff are caught', () => {
        const d = filled();
        d.locations.push({ id: 'L2', name: 'downtown', address: 'x' });
        expect(validateStep('locations', d)['locations.L2.name']).toBe('duplicate');
        d.staff.push({ id: 's2', firstName: 'bo', lastName: 'tran' });
        expect(validateStep('staff', d)['staff.s2.firstName']).toBe('duplicate');
    });
    it('"No POS yet" needs nothing else', () => {
        const d = filled();
        d.pos = { provider: 'none', fields: {}, perLocation: {} };
        expect(validateStep('pos', d)).toEqual({});
    });
});

describe('parseStaffPaste', () => {
    const locs = [{ id: 'L1', name: 'Downtown' }, { id: 'L2', name: 'Westport' }];
    it('spreadsheet copy with a header row', () => {
        const rows = parseStaffPaste('First Name\tLast Name\tPosition\tLocation\tEmail\nMaria\tGomez\tLine Cook\tWestport\tm@x.com\nJoe\tSmith\tServer\tdowntown\t', locs);
        expect(rows).toHaveLength(2);
        expect(rows[0]).toMatchObject({ firstName: 'Maria', lastName: 'Gomez', role: 'Line Cook', side: 'BOH', locationId: 'L2', email: 'm@x.com' });
        expect(rows[1]).toMatchObject({ firstName: 'Joe', side: 'FOH', locationId: 'L1' });
    });
    it('one full name per line', () => {
        const rows = parseStaffPaste('Kenya Maria Gomez\nTilden Suchland', [{ id: 'L1', name: 'Only' }]);
        expect(rows.map((r) => [r.firstName, r.lastName])).toEqual([['Kenya', 'Maria Gomez'], ['Tilden', 'Suchland']]);
        expect(rows[0].locationId).toBe('L1');   // single location → auto
    });
    it('CSV with quotes; managers recognized', () => {
        const rows = parseStaffPaste('name,role\n"Lee, Ana",General Manager\nBo Tran,Dishwasher', locs);
        expect(rows[0]).toMatchObject({ firstName: 'Ana', lastName: 'Lee', access: 'manager' });
        expect(rows[1]).toMatchObject({ firstName: 'Bo', lastName: 'Tran', side: 'BOH', access: 'staff' });
    });
    it('a bare "A, B" line is read as first, last (ambiguous — the review table lets them fix it)', () => {
        expect(parseStaffPaste('Maria, Gomez')[0]).toMatchObject({ firstName: 'Maria', lastName: 'Gomez' });
    });
    it('blank input → nothing', () => expect(parseStaffPaste('  \n ')).toEqual([]));
    it('guessSide', () => {
        expect(guessSide('Prep cook')).toBe('BOH');
        expect(guessSide('Host')).toBe('FOH');
        expect(guessSide('Owner')).toBe('');
    });
});

describe('mergeStaff', () => {
    it('re-importing never duplicates', () => {
        const a = [{ firstName: 'Bo', lastName: 'Tran' }];
        const r = mergeStaff(a, [{ firstName: 'bo', lastName: 'TRAN' }, { firstName: 'Ana', lastName: 'Lee' }]);
        expect(r.added).toBe(1);
        expect(r.skipped).toBe(1);
        expect(r.list).toHaveLength(2);
    });
});

describe('secrets never leak into storage', () => {
    it('draftForStorage drops POS secrets', () => {
        const s = JSON.stringify(draftForStorage(filled()));
        expect(s).not.toContain('shh');
    });
    it('buildSubmission keeps secrets only in posSecrets', () => {
        const sub = buildSubmission(filled());
        expect(sub.posSecrets).toEqual({ clientSecret: 'shh' });
        expect(JSON.stringify({ ...sub, posSecrets: null })).not.toContain('shh');
        expect(sub.locations[0].pos.restaurantGuid).toBe('0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0');
        expect(sub.pos.fields).toEqual({ clientId: 'abc', apiHost: '' });
    });
});
