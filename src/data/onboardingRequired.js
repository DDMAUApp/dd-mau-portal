// Required-answer rules for the fillable onboarding PDFs (Andrew 2026-12-03).
//
// Per-field `required: true` lives on the template field (the editor toggle).
// Anything a single flag can't say lives on the template doc as `rules`:
//
//   { id, type: 'one',  title: {en,es}, options: [{ id, en, es }], unless? }
//       exactly one of these checkboxes must be checked (a single option means
//       "must check this box"). `unless` = fieldId that, when checked, makes
//       the rule optional (W-4 Exempt → filing status not asked for).
//   { id, type: 'when', when: fieldId, anyOf: [fieldId…], title: {en,es} }
//       if `when` is checked, at least one of `anyOf` must be filled.
//
// Template saves in the editor use merge:true, so `rules` survives them. A rule
// pointing at fields that no longer exist (PDF replaced + re-detected) is
// ignored — a stale rule must never trap a hire on a form they can't submit.

const isBlank = (v) => !v || (typeof v === 'string' && !v.trim());

// Does this field belong to the side that's filling the form right now?
function isInput(f, side) {
    if (!f || f.type === 'sig_stamp' || f.filledBy === 'static') return false;
    return side === 'employer' ? f.filledBy === 'employer' : f.filledBy !== 'employer';
}

// "Check one" groups whose boxes all still exist on this template.
export function activeOneRules(template, side = 'hire') {
    const inputs = new Set((template?.fields || [])
        .filter((f) => isInput(f, side) && f.type === 'checkbox').map((f) => f.id));
    return (template?.rules || []).filter((r) => r && r.type === 'one'
        && Array.isArray(r.options) && r.options.length > 0
        && r.options.every((o) => inputs.has(o.id)));
}

export function oneRuleSkipped(rule, values) {
    return !!(rule?.unless && values?.[rule.unless]);
}

// Set a checkbox. Inside a "check one" group, checking a box unchecks the rest.
export function applyCheck(template, values, fieldId, checked, side = 'hire') {
    const next = { ...values, [fieldId]: checked };
    if (!checked) return next;
    for (const r of activeOneRules(template, side)) {
        if (!r.options.some((o) => o.id === fieldId)) continue;
        for (const o of r.options) if (o.id !== fieldId) next[o.id] = false;
    }
    return next;
}

// What still blocks submit. Returns { fieldIds:Set, rules:[…], count }.
export function missingRequired(template, values, side = 'hire') {
    const fields = template?.fields || [];
    const byId = new Map(fields.filter((f) => isInput(f, side)).map((f) => [f.id, f]));
    const oneRules = activeOneRules(template, side);
    const grouped = new Set(oneRules.flatMap((r) => r.options.map((o) => o.id)));
    const fieldIds = new Set();
    const rules = [];
    let count = 0;

    for (const f of byId.values()) {
        // Boxes in a group are judged by the group, not one by one. Lone
        // checkboxes never block (same as always).
        if (f.required !== true || f.type === 'checkbox' || grouped.has(f.id)) continue;
        if (isBlank(values?.[f.id])) { fieldIds.add(f.id); count += 1; }
    }
    for (const r of oneRules) {
        if (oneRuleSkipped(r, values)) continue;
        const n = r.options.filter((o) => values?.[o.id]).length;
        if (n === 1) continue;
        r.options.forEach((o) => fieldIds.add(o.id));
        rules.push(r);
        count += 1;
    }
    for (const r of template?.rules || []) {
        if (!r || r.type !== 'when' || !byId.has(r.when) || !values?.[r.when]) continue;
        const targets = (r.anyOf || []).filter((id) => byId.has(id));
        if (!targets.length || targets.some((id) => !isBlank(values?.[id]))) continue;
        targets.forEach((id) => fieldIds.add(id));
        rules.push(r);
        count += 1;
    }
    return { fieldIds, rules, count };
}

// Which fillable template serves this doc.
//   lang       — the hire's language. Exact match > 'any'/unset; a template
//                tagged for the OTHER language is never served.
//   templateId — the exact template the hire filled (saved at submit). The
//                manager's part must use the same one or boxes land wrong.
//   submitted  — form already filled but no templateId saved (before
//                2026-12-03). Back then every hire was shown the untagged
//                template, so prefer that one.
export function pickFillableTemplate(templates, { docId, lang = 'en', templateId = '', submitted = false } = {}) {
    const list = (templates || []).filter((t) => t && (!docId || t.forDocId === docId)
        && (t.mode || 'fillable') === 'fillable');
    if (templateId) {
        const exact = list.find((t) => t.id === templateId);
        if (exact) return exact;
    }
    const rank = (t) => {
        const l = t.language || 'any';
        if (submitted && l === 'any') return 3;
        if (l === lang) return 2;
        return l === 'any' ? 1 : 0;
    };
    let best = null;
    for (const t of list) {
        if (rank(t) === 0) continue;
        if (!best || rank(t) > rank(best)
            || (rank(t) === rank(best) && (t.updatedAt || '') > (best.updatedAt || ''))) best = t;
    }
    return best;
}
