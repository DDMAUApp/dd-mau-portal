// One overtime number per person (Andrew 2026-12-02: "yency has some overtime
// hours on the regular column and then the cross ot hours. its confusing lets
// make it all added together and have the math on the side").
//
// The engine still keeps Toast's per-store OT (ot_hours/ot_cents) and the
// cross-store OT (xot_hours/xot_cents, from crossLocOt.js) as separate fields —
// the money is computed exactly as before. This module only decides how they
// are SHOWN: one combined OT figure, plus a plain-English line with the math.

import { d, fmtG, money2, round2 } from './cents.js';

const STORE = { WG: 'Webster', MH: 'Maryland' };

const hrs = (h) => `${fmtG(round2(Number(h) || 0))}h`;

/** Combined OT hours / cents for a payroll row (Toast OT + cross-store OT). */
export function otTotals(row) {
    return {
        hours: round2((Number(row.ot_hours) || 0) + (Number(row.xot_hours) || 0)),
        cents: (Number(row.ot_cents) || 0) + (Number(row.xot_cents) || 0),
    };
}

/**
 * The math behind a combined OT figure, or null when the row has no
 * cross-store overtime (then the OT column is just Toast's, nothing to explain).
 * e.g. "7.43h Webster OT + 8.92h cross-store OT (over 40 hrs/week counting both
 *       stores) = 16.35h × $24.00 = $392.40"
 */
export function otMathText(row, loc) {
    if (!row || !row.xot_hours) return null;
    const { hours, cents } = otTotals(row);
    const parts = [];
    if (row.ot_hours) parts.push(`${hrs(row.ot_hours)} ${STORE[loc] || loc} OT`);
    parts.push(`${hrs(row.xot_hours)} cross-store OT (over 40 hrs/week counting both stores)`);
    const lhs = parts.length > 1 ? `${parts.join(' + ')} = ${hrs(hours)}` : parts[0];
    const otRate = Number(row.rate) * 1.5;
    const flat = Math.round(otRate * hours * 100);
    // A flat "hours × 1.5 × rate" only holds when every OT hour was at this
    // row's rate. Two jobs / two different store rates → give the dollars and
    // say so, so nobody re-multiplies and gets a different number.
    // (≤2¢ slack: Toast OT and the straight/premium halves of cross-store OT
    // are each rounded to the cent separately.)
    if (!row.multi_rate && Number.isFinite(otRate) && Math.abs(flat - cents) <= 2) {
        return `${lhs} × $${money2(otRate)} = $${money2(d(cents))}`;
    }
    return `${lhs} → $${money2(d(cents))} OT pay `
        + `($${money2(d(row.ot_cents || 0))} + $${money2(d(row.xot_cents || 0))} cross-store — `
        + 'hours were paid at different rates, so use this dollar amount, not hours × 1.5 × one rate)';
}
