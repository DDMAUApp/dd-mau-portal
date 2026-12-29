import { describe, it, expect } from 'vitest';
import { buildChangeSummary, earlierRuns } from '../changeSummary';
import { newPeople, syncWithToast, normalizeRoster, upsertPerson, claimNewDdMarks } from '../roster';

const P0 = '11.30.26-12.13.26', P1 = '12.14.26-12.27.26', P2 = '12.28.26-1.10.27';
const row = (key, first, last, rate, dd, extra = {}) => ({ key, first, last, display_first: first, display_last: last, rate, direct_deposit: dd, total_hours: 20, comp_cents: 100, ...extra });
const res = (foh = [], boh = [], extra = {}) => ({ sections: { FOH: { rows: foh }, BOH: { rows: boh } }, review: [], salary: [], ...extra });
const past = (period, WG = {}, MH = {}) => ({ period, locations: { WG: { people: WG }, MH: { people: MH } } });
const r0 = () => ({ WG: { people: {}, archived: {} }, MH: { people: {}, archived: {} } });
const make = (o) => buildChangeSummary({ period: P2, roster: r0(), runs: [], newKeys: new Set(), ...o });

describe('change summary', () => {
    it('lists new staff, DD and raises under the right store', () => {
        const roster = r0();
        roster.WG.people = { cy: { dd_new: P2, direct_deposit: true, first: 'Cy', last: 'C' } };
        const { text, warnings } = make({
            roster, newKeys: new Set(['WG|al']),
            runs: [past(P1, { bo: { rate: 16, direct_deposit: false }, cy: { rate: 15, direct_deposit: true } }, { di: { rate: 14, direct_deposit: true } })],
            results: { WG: res([row('al', 'Al', 'A', 12, false)], [row('bo', 'Bo', 'B', 17.5, true), row('cy', 'Cy', 'C', 15, true)]), MH: res([row('di', 'Di', 'D', 14, true)]) },
        });
        expect(warnings).toEqual([]);
        expect(text).toBe([
            `DD Mau payroll ${P2}`, `Changes since ${P1}`, '',
            'WEBSTER GROVES', 'New staff', '- Al A: FOH, $12.00/hr, paper check',
            'Direct deposit', '- Bo B: added direct deposit (was paper check)', '- Cy C: NEW direct deposit account',
            'Raises', '- Bo B: $16.00 to $17.50 per hour', '',
            'MARYLAND HEIGHTS', 'No changes',
        ].join('\n'));
    });
    it('compares with the last payroll they were in, across the new year, never a later one', () => {
        expect(earlierRuns([past(P0), past(P2), past(P1)], P2).map((r) => r.period)).toEqual([P1, P0]);
        expect(earlierRuns([past(P0), past(P2), past(P1)], P1).map((r) => r.period)).toEqual([P0]);
        const { text } = make({ runs: [past(P1), past(P0, { bo: { rate: 16, direct_deposit: true } })], results: { WG: res([row('bo', 'Bo', 'B', 15, false)]) } });
        expect(text).toContain('stopped direct deposit, now paper check');
        expect(text).toContain('Lower pay rate\n- Bo B: $16.00 to $15.00 per hour');
    });
    it('never calls a different mix of two jobs a raise; compares job by job once saved', () => {
        const jobs = (rate) => ({ multi_rate: true, job_pay: { lines: [{ job: 'Lead', key: 'lead', rate, reg_hours: 10, ot_hours: 0 }, { job: 'Cook', key: 'cook', rate: 15, reg_hours: 10, ot_hours: 0 }] } });
        const a = make({ runs: [past(P1, { bo: { rate: 16, direct_deposit: true } })], results: { WG: res([row('bo', 'Bo', 'B', 17, true, jobs(19))]) } });
        expect(a.text).not.toContain('Raises');
        expect(a.warnings.join()).toContain('Bo B worked two jobs');
        const b = make({ runs: [past(P1, { bo: { rate: 16, direct_deposit: true, job_rates: { lead: { label: 'Lead', rate: 18 }, cook: { label: 'Cook', rate: 15 } } } })], results: { WG: res([row('bo', 'Bo', 'B', 17, true, jobs(19))]) } });
        expect(b.text).toContain('- Bo B (Lead): $18.00 to $19.00 per hour');
        expect(b.text).not.toContain('(Cook)');
    });
    it('covers second store, returning, removed, salary, no-hours New DD and setup', () => {
        const roster = r0();
        roster.WG.people = { al: { first_seen: P2 }, bo: { first_seen: 'migrated' }, no: { first: 'No', last: 'Hours', dd_new: P2, direct_deposit: true } };
        roster.WG.archived = { ex: { first: 'Ex', last: 'Gone' }, old: { first: 'Long', last: 'Gone' } };
        roster.MH.people = { al: { first_seen: P0 } };
        const run = past(P1, { ex: { rate: 1 } }); run.locations.WG.salary = [{ name: 'Sal Ary', amount_cents: 100000 }];
        const { text, warnings } = make({ roster, runs: [run], results: { WG: res([row('al', 'Al', 'A', 12, true), row('bo', 'Bo', 'B', 12, true)], [], { salary: [{ first: 'Sal', last: 'Ary', amount_cents: 120000 }], review: [{}] }) } });
        expect(text).toContain('New staff\n- Al A: FOH, $12.00/hr, direct deposit (already works at the other store)');
        expect(text).toContain('Back on payroll\n- Bo B: FOH, $12.00/hr, direct deposit');
        expect(text).toContain('No Hours: NEW direct deposit account (no hours this payroll)');
        expect(text).toContain('Taken off payroll\n- Ex Gone');
        expect(text).not.toContain('Long Gone');
        expect(text).toContain('Sal Ary: salary $1,000.00 to $1,200.00 per payroll');
        expect(warnings.join()).toContain('1 person still needs setup');
    });
    it('says so when there is nothing to compare with', () => {
        const { text, warnings } = make({ results: { WG: res([row('bo', 'Bo', 'B', 12, true)]) } });
        expect(text).toContain('No changes');
        expect(warnings[0]).toContain('no earlier payroll');
    });
});

describe('who is New', () => {
    const base = () => normalizeRoster({ WG: { people: {
        a: { first_seen: 'migrated', last_seen: P1 }, b: { first_seen: P1, last_seen: P1 },
        c: { first_seen: 'manual', last_seen: 'manual' }, d: { first_seen: P0, last_seen: P0 },
    } }, MH: { people: { a: { first_seen: P1, last_seen: P1 }, b: { first_seen: P1, last_seen: P1 } } } });
    const emp = (first) => ({ first, last: 'X', toast_rate: 12 });
    it('first payroll or added by hand; not known at the other store', () => {
        expect([...newPeople(base())].sort()).toEqual(['MH|b', 'WG|b', 'WG|c']);
    });
    it('the tag moves on at the next payroll, and a hand-added person gets it on their first', () => {
        const r = base();
        syncWithToast(r, 'WG', { b: emp('B'), c: emp('C'), e: emp('E') }, P2, {});
        expect([...newPeople(r)].sort()).toEqual(['WG|c', 'WG|e']);
        syncWithToast(r, 'WG', { b: emp('B'), c: emp('C'), e: emp('E') }, P2, {});      // same files again
        expect([...newPeople(r)].sort()).toEqual(['WG|c', 'WG|e']);
    });
    it('someone removed earlier and re-added is not new', () => {
        const r = base(); r.WG.archived = { z: { first_seen: P0, last_seen: P0 } };
        syncWithToast(r, 'WG', { z: emp('Z') }, P2, {});
        expect(newPeople(r).has('WG|z')).toBe(false);
    });
    it('New DD marks: next → the imported period; turning DD off clears it', () => {
        const r = base();
        upsertPerson(r, 'WG', 'a', { direct_deposit: true, dd_new: 'next' });
        claimNewDdMarks(r, P2);
        expect(r.WG.people.a.dd_new).toBe(P2);
        upsertPerson(r, 'WG', 'a', { direct_deposit: false });
        expect(r.WG.people.a.dd_new).toBeUndefined();
    });
});
