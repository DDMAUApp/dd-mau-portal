import { describe, it, expect } from 'vitest';
import { buildPosRows } from './PosStaffMatch';

const staff = [
    { id: 1, name: 'Jacinto morales esteban' }, { id: 2, name: 'Paige Irvin' },
    { id: 3, name: 'Kenya Gomez' }, { id: 4, name: 'Eduvijen Gomez' }, { id: 5, name: 'Julie Shih' },
];
const card = (employeeName, date, location = 'webster') => ({ employeeName, date, location });
const cards = [
    card('Jacinto Esteban', '2026-12-01'), card('Jacinto Esteban', '2026-12-02', 'maryland'),
    card('Paige Irvine', '2026-12-03'), card('Kenya Gomez', '2026-12-04'), card('Sarah Imul', '2026-12-05'),
];

describe('buildPosRows', () => {
    it('classifies exact, first + last, and no match; to-check rows first', () => {
        const { rows } = buildPosRows(cards, staff, {});
        const by = Object.fromEntries(rows.map((r) => [r.toastName, r]));
        expect(by['Jacinto Esteban']).toMatchObject({ status: 'auto', appName: 'Jacinto morales esteban', staffId: 1, dayCount: 2, stores: ['maryland', 'webster'] });
        expect(by['Kenya Gomez']).toMatchObject({ status: 'exact', appName: 'Kenya Gomez' });
        expect(by['Paige Irvine']).toMatchObject({ status: 'none', appName: null });
        expect(rows.map((r) => r.status)).toEqual(['none', 'none', 'auto', 'exact']);
    });
    it('an owner link wins, "not staff" blocks, and both show who', () => {
        const { rows } = buildPosRows(cards, staff, {
            'paige irvine': { toastName: 'Paige Irvine', staffId: 2, by: 'Andrew Shih', at: 1 },
            'jacinto esteban': { toastName: 'Jacinto Esteban', staffId: null, by: 'Andrew Shih', at: 1 },
        });
        const by = Object.fromEntries(rows.map((r) => [r.toastName, r]));
        expect(by['Paige Irvine']).toMatchObject({ status: 'manual', appName: 'Paige Irvin' });
        expect(by['Jacinto Esteban']).toMatchObject({ status: 'notstaff', appName: null });
    });
    it('lists staff with no Toast name, and keeps a linked name that has no recent clock-ins', () => {
        const { rows, staffNoPos } = buildPosRows(cards, staff, { 'old name': { toastName: 'Old Name', staffId: 5 } });
        expect(staffNoPos).toEqual(['Eduvijen Gomez', 'Paige Irvin']);
        expect(rows.find((r) => r.toastName === 'Old Name')).toMatchObject({ status: 'manual', appName: 'Julie Shih', dayCount: 0 });
    });
    it('a link to someone no longer on the roster falls back to the rules', () => {
        const { rows } = buildPosRows(cards, staff, { 'paige irvine': { toastName: 'Paige Irvine', staffId: 99 } });
        expect(rows.find((r) => r.toastName === 'Paige Irvine').status).toBe('none');
    });
});
