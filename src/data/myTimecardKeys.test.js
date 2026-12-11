import { describe, it, expect } from 'vitest';
import { myTimecardKeys } from './timecards';

const roster = (...names) => names.map((name, i) => ({ id: i + 1, name }));

describe('myTimecardKeys (Toast first + last name)', () => {
    it('finds a shorter Toast name with the same first and last name', () => {
        expect(myTimecardKeys('Jacinto morales esteban', roster('Jacinto morales esteban', 'Danna Morales')))
            .toEqual(['jacinto morales esteban', 'jacinto esteban']);
    });
    it('ignores accents both ways', () => {
        const k = myTimecardKeys('Rodrigo Howard Quiroga Piñeros', roster('Rodrigo Howard Quiroga Piñeros'));
        expect(k[0]).toBe('rodrigo howard quiroga piñeros');
        expect(k).toContain('rodrigo piñeros');
        expect(k).toContain('rodrigo pineros');
    });
    it('a plain two-word name only reads its own key', () => {
        expect(myTimecardKeys('Danna Morales', roster('Danna Morales'))).toEqual(['danna morales']);
    });
    it('never takes a name that belongs to someone else on the roster', () => {
        expect(myTimecardKeys('Jacinto morales esteban', roster('Jacinto morales esteban', 'Jacinto Esteban')))
            .toEqual(['jacinto morales esteban']);
    });
    it('two app people with the same first + last name → exact only', () => {
        expect(myTimecardKeys('Maria Lopez Garcia', roster('Maria Lopez Garcia', 'Maria Elena Garcia')))
            .toEqual(['maria lopez garcia']);
    });
    it('first name only (no last) or empty → exact only / nothing', () => {
        expect(myTimecardKeys('Hunter', roster('Hunter'))).toEqual(['hunter']);
        expect(myTimecardKeys('', roster('A B'))).toEqual([]);
    });
    it('does not do last-name-only or first-name-only', () => {
        const k = myTimecardKeys('Queinfanly lattus adenawer', roster('Queinfanly lattus adenawer'));
        expect(k).toEqual(['queinfanly lattus adenawer', 'queinfanly adenawer']);
        expect(k).not.toContain('adenawer');
        expect(k).not.toContain('queinfanly');
    });
});

describe('myTimecardKeys with POS links (Admin → POS match)', () => {
    const list = [{ id: 7, name: 'Paige Irvin' }, { id: 8, name: 'Jacinto morales esteban' }];
    it('an owner link to me adds that Toast name', () => {
        expect(myTimecardKeys('Paige Irvin', list, { 'paige irvine': { toastName: 'Paige Irvine', staffId: 7 } }))
            .toEqual(['paige irvin', 'paige irvine']);
    });
    it('a link of my short name to someone else, or "not staff", removes the guess', () => {
        expect(myTimecardKeys('Jacinto morales esteban', list, { 'jacinto esteban': { toastName: 'Jacinto Esteban', staffId: 7 } }))
            .toEqual(['jacinto morales esteban']);
        expect(myTimecardKeys('Jacinto morales esteban', list, { 'jacinto esteban': { toastName: 'Jacinto Esteban', staffId: null } }))
            .toEqual(['jacinto morales esteban']);
    });
    it('a link to me by string id still counts; links to others never add keys', () => {
        expect(myTimecardKeys('Paige Irvin', list, { 'p i': { toastName: 'P I', staffId: '7' }, 'x y': { toastName: 'X Y', staffId: 8 } }))
            .toEqual(['paige irvin', 'p i']);
    });
});
