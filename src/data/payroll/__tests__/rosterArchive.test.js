import { describe, it, expect } from 'vitest';
import { normalizeRoster, archivePerson, restorePerson, archivedList, syncWithToast, asRateData, buildRosterView } from '../roster';

const make = () => normalizeRoster({
    WG: { people: {
        rosadiaz: { first: 'Rosa', last: 'Diaz', section: 'BOH', direct_deposit: true, rate_override: 17, legal_name: 'Diaz, Rosa M', last_rate: 16 },
        samlee: { first: 'Sam', last: 'Lee', section: 'FOH', last_rate: 12 },
    }, salary: [] },
    MH: { people: { rosadiaz: { first: 'Rosa', last: 'Diaz', section: 'FOH', last_rate: 15 } }, salary: [] },
});
const emp = (first, last, h) => ({ toast_name: `${last}, ${first}`, first, last, reg_hours: h, ot_hours: 0, toast_rate: 16, lines: [] });

describe('payroll archive', () => {
    it('takes a person off one store only, out of the engine and the view', () => {
        const r = make();
        expect(archivePerson(r, 'WG', 'rosadiaz', { by: 'Owner', at: '2026-12-19T18:00:00.000Z' })).toBe(true);
        expect(asRateData(r, 'WG', {}).employees.map((e) => e.key)).toEqual(['samlee']);
        expect(buildRosterView(r, { WG: {}, MH: {} }).WG.people.map((p) => p.key)).toEqual(['samlee']);
        expect(r.MH.people.rosadiaz).toBeTruthy();
        expect(archivedList(r, 'WG')).toMatchObject([{ key: 'rosadiaz', archived_by: 'Owner' }]);
        expect(archivePerson(r, 'WG', 'nobody')).toBe(false);
    });
    it('survives a save + reload, and put back restores the exact record', () => {
        const r = make();
        const before = JSON.parse(JSON.stringify(r.WG.people.rosadiaz));
        archivePerson(r, 'WG', 'rosadiaz', { by: 'Owner', at: 'x' });
        const again = normalizeRoster(JSON.parse(JSON.stringify(r)));
        expect(restorePerson(again, 'WG', 'rosadiaz')).toBe(true);
        expect(again.WG.people.rosadiaz).toEqual(before);
        expect(again.WG.archived).toEqual({});
        expect(restorePerson(again, 'WG', 'rosadiaz')).toBe(false);
    });
    it('someone with Toast hours comes back with their settings, flagged for that period only', () => {
        const r = make();
        archivePerson(r, 'WG', 'rosadiaz', {});
        const emps = { rosadiaz: emp('Rosa', 'Diaz', 20) };
        expect(syncWithToast(r, 'WG', emps, 'P1', {})).toEqual([]);
        expect(r.WG.people.rosadiaz).toMatchObject({ direct_deposit: true, rate_override: 17, section: 'BOH' });
        expect(r.WG.archived).toEqual({});
        const flag = () => buildRosterView(r, { WG: emps, MH: {} }).WG.people.find((p) => p.key === 'rosadiaz').back_from_archive;
        expect(flag()).toBe(true);
        syncWithToast(r, 'WG', emps, 'P2', {});
        expect(flag()).toBe(false);
    });
    it('an import without them leaves them archived', () => {
        const r = make();
        archivePerson(r, 'WG', 'rosadiaz', {});
        syncWithToast(r, 'WG', { samlee: emp('Sam', 'Lee', 5) }, 'P1', {});
        expect(Object.keys(r.WG.people)).toEqual(['samlee']);
        expect(Object.keys(r.WG.archived)).toEqual(['rosadiaz']);
    });
    it('a live record wins over an archived copy of the same person', () => {
        const r = make();
        archivePerson(r, 'WG', 'rosadiaz', {});
        r.WG.people.rosadiaz = { first: 'Rosa', last: 'Diaz', section: 'FOH' };
        restorePerson(r, 'WG', 'rosadiaz');
        expect(r.WG.people.rosadiaz.section).toBe('FOH');
        expect(r.WG.archived).toEqual({});
    });
});
