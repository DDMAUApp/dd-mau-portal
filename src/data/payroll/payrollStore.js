// Loading and saving payroll. Everything goes through the server
// (payrollApi.js → functions/payrollService.js):
//   • config/payroll_roster  — the shared cloud roster (replaces roster.json)
//   • payroll_runs/{autoId}  — one run summary per payroll, for history + the
//                              automatic period-over-period comparison

import { normalizeRoster, blankRoster } from './roster.js';
import { payrollCall, payrollSave, fromWire } from './payrollApi.js';
import { jobRatesOf } from './changeSummary.js';

// Seeded from the standalone app's config.json. Toast-spelling → roster-spelling.
export const DEFAULT_NAME_ALIASES = {
    'Cruz-Hernandez, Edgar': 'Cruz, Edgar',
    'Turcios, Julio': 'Turcio, Julio',
    'Cruz, Marcos': 'Cruz, Marco',
    'McGruder, Cash': 'Magruder, Cash',
    'Njeri, Aaliyah': 'Njeri, Aailyah',
    'Curiel, Anacecilia': 'Curiel, Ana',
    'Campos, Chris': 'Campos, Christopher',
    'Mendieta, Ana': 'Medieta, Ana',
    'Miguel, Edith': 'Medieta , Edith',
};

export function nameAliasesFromMeta(meta) {
    const a = meta && meta.nameAliases;
    return (a && typeof a === 'object' && Object.keys(a).length) ? a : DEFAULT_NAME_ALIASES;
}

// ── roster ────────────────────────────────────────────────────────────────
// → { roster, meta }, or { roster: { __error: true } } on a READ FAILURE. A
// failed read must never look like an empty roster: the next save would
// overwrite the real one (2026-07-26 audit). The panel blocks until it loads.
export async function loadPayroll() {
    try {
        const r = await payrollCall('roster.get');
        if (!('roster' in r)) return { roster: { __error: true }, meta: null };
        return {
            roster: r.roster ? normalizeRoster(r.roster) : blankRoster(),
            meta: { nameAliases: r.nameAliases || null },
        };
    } catch {
        return { roster: { __error: true }, meta: null };
    }
}

function stripRuntime(data) {
    const out = JSON.parse(JSON.stringify(data));
    for (const loc of ['WG', 'MH']) {
        const people = (out[loc] && out[loc].people) || {};
        for (const k of Object.keys(people)) delete people[k].key; // in-memory echo only
    }
    return out;
}

export async function saveRoster(data) {
    await payrollSave('roster.save', { roster: stripRuntime(data) });
}

// ── run history + comparison ────────────────────────────────────────────────
export function buildRunSummary(period, results, ranBy) {
    const locations = {};
    for (const loc of Object.keys(results)) {
        const res = results[loc];
        const people = {};
        for (const sec of ['FOH', 'BOH']) {
            for (const r of res.sections[sec].rows) {
                people[r.key] = {
                    name: `${r.first} ${r.last}`, section: sec, rate: r.rate,
                    reg_hours: r.reg_hours, ot_hours: r.ot_hours, total_hours: r.total_hours,
                    tip_cents: r.tip_cents, comp_cents: r.comp_cents, direct_deposit: r.direct_deposit,
                };
                // Two jobs at different rates: `rate` is an average, so keep the
                // real ones for the next payroll's change summary.
                const jobs = jobRatesOf(r);
                if (jobs) people[r.key].job_rates = jobs;
            }
        }
        locations[loc] = {
            people,
            tips: res.tips,
            totals: res.totals,
            review: res.review.map((r) => ({ toast_name: r.toast_name, total_hours: r.total_hours })),
            salary: (res.salary || []).map((s) => ({ name: `${s.first} ${s.last}`, amount_cents: s.amount_cents })),
        };
    }
    return { period, ranBy: ranBy || '', locations };
}

export async function saveRun(period, results, ranBy, draft) {
    const summary = buildRunSummary(period, results, ranBy);
    const payload = { period: summary.period, locations: summary.locations };
    // Working-inputs draft (Andrew 2026-07-28: "so i can exit out and come
    // back and make changes and recreate docs") — cash tips, FOH split and
    // every pay-add line ride along with the run so Resume can restore them.
    if (draft) payload.draft = draft;
    // One record per period: making the docs again REPLACES that period's run
    // (the server looks it up), so the comparison never sees duplicates. The
    // server stamps who and when.
    return payrollSave('runs.save', { run: payload });
}

/** Saved payrolls, newest first. Throws when they can't be loaded. */
export async function loadRuns(n) {
    const r = await payrollCall('runs.list', { limit: n });
    if (!Array.isArray(r.runs)) throw new Error('bad reply');
    return fromWire(r.runs);
}

/** Recent run history for the panel's "Past payrolls" list (newest first). */
export async function loadRunHistory(n = 12) {
    try {
        return await loadRuns(n);
    } catch {
        return [];
    }
}

/** Most recent saved run whose period differs from `excludePeriod` (for the comparison workbook). */
export async function loadLatestRunSummary(excludePeriod) {
    return (await loadRunHistory(8)).find((r) => r.period && r.period !== excludePeriod) || null;
}
