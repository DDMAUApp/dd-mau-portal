import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

const setPosLink = vi.fn(() => Promise.resolve());
const clearPosLink = vi.fn(() => Promise.resolve());
let linksNow = {};
vi.mock('../firebase', () => ({ db: {} }));
vi.mock('../toast', () => ({ toast: vi.fn() }));
vi.mock('firebase/firestore', () => ({
    collection: () => ({}), query: () => ({}), where: () => ({}),
    getDocs: () => Promise.resolve({ docs: [
        { data: () => ({ employeeName: 'Jacinto Esteban', date: '2026-12-01', location: 'webster' }) },
        { data: () => ({ employeeName: 'Paige Irvine', date: '2026-12-02', location: 'maryland' }) },
        { data: () => ({ employeeName: 'Kenya Gomez', date: '2026-12-03', location: 'webster' }) },
    ] }),
}));
vi.mock('../data/posLinks', async () => {
    const real = await vi.importActual('../data/posLinks');
    return { ...real, subscribePosLinks: (cb) => { cb(linksNow); return () => {}; }, setPosLink: (...a) => setPosLink(...a), clearPosLink: (...a) => clearPosLink(...a) };
});

import PosStaffMatch, { buildStaffView, buildPosRows } from './PosStaffMatch';

const staff = [{ id: 1, name: 'Jacinto morales esteban' }, { id: 2, name: 'Paige Irvin' }, { id: 3, name: 'Kenya Gomez' }];

beforeEach(() => { setPosLink.mockClear(); clearPosLink.mockClear(); linksNow = {}; });

describe('buildStaffView', () => {
    it('lists every staff member A–Z with the POS names that count as them', () => {
        const { rows } = buildPosRows([
            { employeeName: 'Jacinto Esteban', date: '2026-12-01' }, { employeeName: 'Kenya Gomez', date: '2026-12-03' },
        ], staff, {});
        const v = buildStaffView(rows, staff);
        expect(v.map((p) => p.name)).toEqual(['Jacinto morales esteban', 'Kenya Gomez', 'Paige Irvin']);
        expect(v[0].pos.map((r) => r.toastName)).toEqual(['Jacinto Esteban']);
        expect(v[2].pos).toEqual([]);
    });
});

describe('POS match — By staff', () => {
    it('shows every staff member, even exact matches, and can rematch a POS name', async () => {
        render(<PosStaffMatch language="en" staffList={staff} staffName="Andrew Shih" />);
        fireEvent.click(await screen.findByRole('tab', { name: /By staff \(3\)/ }));
        const kenya = screen.getByTestId('pos-staff-3');
        expect(within(kenya).getByText(/Kenya Gomez/, { selector: 'span' })).toBeTruthy();
        expect(within(kenya).getByText('Same name')).toBeTruthy();
        // A wrong exact pair can be moved to someone else.
        fireEvent.change(within(kenya).getByLabelText('Who is Kenya Gomez?'), { target: { value: '2' } });
        await waitFor(() => expect(setPosLink).toHaveBeenCalledWith('Kenya Gomez', 2, 'Andrew Shih'));
    });
    it('a person with no POS name says so, and can be given one', async () => {
        render(<PosStaffMatch language="en" staffList={staff} staffName="Andrew Shih" />);
        fireEvent.click(await screen.findByRole('tab', { name: /By staff/ }));
        const paige = screen.getByTestId('pos-staff-2');
        expect(within(paige).getByText('No Toast name counts as this person.')).toBeTruthy();
        const add = within(paige).getByLabelText('Add a Toast name for Paige Irvin');
        expect(within(add).getByRole('option', { name: 'Paige Irvine' })).toBeTruthy();
        expect(within(add).getByRole('option', { name: /Kenya Gomez \(now: Kenya Gomez\)/ })).toBeTruthy();
        fireEvent.change(add, { target: { value: 'paige irvine' } });
        await waitFor(() => expect(setPosLink).toHaveBeenCalledWith('Paige Irvine', 2, 'Andrew Shih'));
    });
    it('search narrows the list', async () => {
        render(<PosStaffMatch language="en" staffList={staff} staffName="Andrew Shih" />);
        fireEvent.click(await screen.findByRole('tab', { name: /By staff/ }));
        fireEvent.change(screen.getByLabelText('Search staff'), { target: { value: 'jacin' } });
        expect(screen.getByTestId('pos-staff-1')).toBeTruthy();
        expect(screen.queryByTestId('pos-staff-2')).toBeNull();
    });
    it('a manual link shows under its person and can go back to the name rules', async () => {
        linksNow = { 'paige irvine': { toastName: 'Paige Irvine', staffId: 2, by: 'Andrew Shih', at: 1 } };
        render(<PosStaffMatch language="en" staffList={staff} staffName="Andrew Shih" />);
        fireEvent.click(await screen.findByRole('tab', { name: /By staff/ }));
        const paige = screen.getByTestId('pos-staff-2');
        expect(within(paige).getByText('Matched by you')).toBeTruthy();
        fireEvent.change(within(paige).getByLabelText('Who is Paige Irvine?'), { target: { value: '' } });
        await waitFor(() => expect(clearPosLink).toHaveBeenCalledWith('Paige Irvine'));
    });
});
