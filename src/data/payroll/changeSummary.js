// "What changed this payroll", by store, as plain text for the accountant email
// (2026-12-29, Andrew: "a summary page that i can copy and paste … what staff
// had changes, if they added direct deposit or if they have a new direct
// deposit account or who has raises. what new staff there is").
//
// Compares this run with each person's most recent EARLIER payroll at that
// store, so someone who skipped a period still shows their raise. PURE.

import { parsePeriodRange } from './crossLocOt.js';

const LOCS = ['WG', 'MH'];
const NAMES = { WG: 'Webster Groves', MH: 'Maryland Heights' };
const usd = (n) => '$' + Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const differ = (a, b) => Number.isFinite(a) && Number.isFinite(b) && a > 0 && b > 0 && Math.abs(a - b) > 0.004;
const endOf = (period) => parsePeriodRange(period)?.end || '';
const pay = (dd) => (dd ? 'direct deposit' : 'paper check');

/** { jobKey: { label, rate } } for the jobs someone worked at different rates. */
export function jobRatesOf(row) {
    if (!row.multi_rate || !row.job_pay) return null;
    const out = {};
    for (const l of row.job_pay.lines) if (l.reg_hours + l.ot_hours > 0 && l.key) out[l.key] = { label: l.job, rate: l.rate };
    return Object.keys(out).length ? out : null;
}

/** Runs from before `period`, newest first. */
export function earlierRuns(runs, period) {
    const end = endOf(period);
    return (runs || [])
        .filter((r) => r && r.period && r.period !== period && r.locations && (!end || !endOf(r.period) || endOf(r.period) < end))
        .sort((a, b) => (endOf(a.period) < endOf(b.period) ? 1 : endOf(a.period) > endOf(b.period) ? -1 : 0));
}

/**
 * @param period   this payroll's label
 * @param results  compute() results per store
 * @param roster   the live roster (New DD marks, removed people)
 * @param runs     saved payrolls (any order)
 * @param newKeys  Set of `${loc}|${key}` — on payroll for the first time
 * → { text, warnings[] }  warnings are for the screen, never in the email.
 */
export function buildChangeSummary({ period, results, roster, runs, newKeys }) {
    const before = earlierRuns(runs, period);
    const warnings = [];
    if (!before.length) warnings.push('There is no earlier payroll saved, so raises and direct deposit changes can\'t be compared.');
    const out = [`DD Mau payroll ${period}`, before.length ? `Changes since ${before[0].period}` : 'Changes'];

    const atOther = (loc, key) => LOCS.some((l) => {
        const p = l !== loc && (roster?.[l]?.people?.[key] || roster?.[l]?.archived?.[key]);
        return p && p.first_seen !== period;
    });
    for (const loc of LOCS) {
        const res = results[loc];
        if (!res) continue;
        const people = roster?.[loc]?.people || {};
        const fresh = [], back = [], dd = [], raises = [], lower = [], gone = [];
        const rows = ['FOH', 'BOH'].flatMap((sec) => res.sections[sec].rows.map((r) => ({ ...r, sec })))
            .filter((r) => r.total_hours > 0 || r.comp_cents)
            .sort((a, b) => `${a.display_last} ${a.display_first}`.localeCompare(`${b.display_last} ${b.display_first}`));

        for (const r of rows) {
            const name = `${r.display_first} ${r.display_last}`.trim();
            const newAccount = people[r.key]?.dd_new === period && r.direct_deposit;
            const jobs = jobRatesOf(r);
            const rateText = jobs ? Object.values(jobs).map((j) => `${j.label} ${usd(j.rate)}/hr`).join(', ') : `${usd(r.rate)}/hr`;
            const prev = before.map((b) => b.locations?.[loc]?.people?.[r.key]).find(Boolean);
            if (newKeys.has(`${loc}|${r.key}`)) { fresh.push(`${name}: ${r.sec}, ${rateText}, ${pay(r.direct_deposit)}`); continue; }
            if (!prev) {
                if (before.length) {
                    const about = `${r.sec}, ${rateText}, ${pay(r.direct_deposit)}`;
                    if (people[r.key]?.first_seen !== period) back.push(`${name}: ${about}${newAccount ? ', NEW direct deposit account' : ''}`);
                    else fresh.push(`${name}: ${about}${atOther(loc, r.key) ? ' (already works at the other store)' : ''}`);
                } else if (newAccount) dd.push(`${name}: NEW direct deposit account`);
                continue;
            }
            if (r.direct_deposit && !prev.direct_deposit) dd.push(`${name}: added direct deposit (was paper check)`);
            else if (!r.direct_deposit && prev.direct_deposit) dd.push(`${name}: stopped direct deposit, now paper check`);
            else if (newAccount) dd.push(`${name}: NEW direct deposit account`);

            const change = (label, a, b) => { if (differ(a, b)) (b > a ? raises : lower).push(`${name}${label}: ${usd(a)} to ${usd(b)} per hour`); };
            if (!jobs && !prev.job_rates) change('', prev.rate, r.rate);
            else if (jobs && prev.job_rates) {
                for (const [k, j] of Object.entries(jobs)) if (prev.job_rates[k]) change(` (${j.label})`, prev.job_rates[k].rate, j.rate);
            } else if (differ(prev.rate, r.rate)) {
                // One of the two rates is an average of two jobs, so the gap may
                // only be a different mix of hours. Never call that a raise.
                warnings.push(`${NAMES[loc]}: ${name} worked two jobs at different rates. Check their rate yourself.`);
            }
        }

        // Marked New DD but no hours this time: the accountant still needs it.
        const worked = new Set(rows.map((r) => r.key));
        for (const [key, p] of Object.entries(people)) {
            if (p.dd_new === period && p.direct_deposit && !worked.has(key)) dd.push(`${p.first} ${p.last}: NEW direct deposit account (no hours this payroll)`);
        }
        const last = before.find((b) => b.locations?.[loc]);
        for (const [key, p] of Object.entries(roster?.[loc]?.archived || {})) {
            if (last?.locations[loc].people?.[key] && !worked.has(key)) gone.push(`${p.first} ${p.last}`);
        }
        // Salary: only when the earlier run saved it (from 2026-12-29 on).
        const pastSalary = before.map((b) => b.locations?.[loc]?.salary).find(Array.isArray);
        for (const s of res.salary || []) {
            const was = pastSalary?.find((x) => x.name === `${s.first} ${s.last}`);
            if (!was) continue;
            const name = `${s.first} ${s.last}`;
            if (was.amount_cents !== s.amount_cents) (s.amount_cents > was.amount_cents ? raises : lower).push(`${name}: salary ${usd(was.amount_cents / 100)} to ${usd(s.amount_cents / 100)} per payroll`);
        }
        if (res.review?.length) warnings.push(`${NAMES[loc]}: ${res.review.length} ${res.review.length === 1 ? 'person still needs' : 'people still need'} setup on the People tab, so they are not in this summary.`);

        out.push('', NAMES[loc].toUpperCase());
        const block = (title, list) => { if (list.length) out.push(title, ...list.map((x) => `- ${x}`)); };
        block('New staff', fresh);
        block('Back on payroll', back);
        block('Direct deposit', dd);
        block('Raises', raises);
        block('Lower pay rate', lower);
        block('Taken off payroll', gone);
        if (![fresh, back, dd, raises, lower, gone].some((l) => l.length)) out.push('No changes');
    }
    return { text: out.join('\n'), warnings };
}
