import { describe, it, expect } from 'vitest';
import { missingRequired, applyCheck, pickFillableTemplate, activeOneRules } from './onboardingRequired';

const w4 = {
    fields: [
        { id: 'name', type: 'text', required: true },
        { id: 'apt', type: 'text', required: false },
        { id: 'old', type: 'text' },
        { id: 's', type: 'checkbox' }, { id: 'm', type: 'checkbox' }, { id: 'h', type: 'checkbox' },
        { id: 'exempt', type: 'checkbox' },
        { id: 'sig', type: 'signature', required: true },
        { id: 'stamp', type: 'sig_stamp', required: true },
        { id: 'st', type: 'text', filledBy: 'static', required: true },
        { id: 'ein', type: 'text', filledBy: 'employer', required: true },
    ],
    rules: [{ id: 'filing', type: 'one', unless: 'exempt', title: { en: 'Filing status', es: 'x' }, options: [{ id: 's' }, { id: 'm' }, { id: 'h' }] }],
};
const full = { name: 'A', sig: 'data:image/png;base64,x', s: true };

describe('missingRequired', () => {
    it('blocks on blank required text + signature + unpicked group only', () => {
        const m = missingRequired(w4, { name: '  ' });
        expect(m.count).toBe(3);
        expect([...m.fieldIds].sort()).toEqual(['h', 'm', 'name', 's', 'sig']);
    });
    it('passes when complete', () => { expect(missingRequired(w4, full).count).toBe(0); });
    it('two boxes checked is not "exactly one"', () => {
        expect(missingRequired(w4, { ...full, m: true }).count).toBe(1);
    });
    it('Exempt makes filing status optional', () => {
        expect(missingRequired(w4, { ...full, s: false, exempt: true }).count).toBe(0);
    });
    it('employer side only sees employer fields, and hire rules do not leak in', () => {
        expect([...missingRequired(w4, {}, 'employer').fieldIds]).toEqual(['ein']);
    });
    it('a rule pointing at deleted boxes can never trap the hire', () => {
        const t = { ...w4, fields: w4.fields.filter((f) => f.id !== 'h') };
        expect(activeOneRules(t)).toEqual([]);
        expect(missingRequired(t, { name: 'A', sig: 'x' }).count).toBe(0);
    });
    it('single-option rule = must check this box', () => {
        const t = { fields: [{ id: 'all', type: 'checkbox' }], rules: [{ type: 'one', options: [{ id: 'all' }] }] };
        expect(missingRequired(t, {}).count).toBe(1);
        expect(missingRequired(t, { all: true }).count).toBe(0);
    });
    it('no rules (every old template) behaves exactly as before', () => {
        const t = { fields: [{ id: 'c', type: 'checkbox', required: true }, { id: 'n', type: 'text', required: true }] };
        expect([...missingRequired(t, {}).fieldIds]).toEqual(['n']);
    });
    it('I-9 box 3 / box 4 numbers', () => {
        const t = {
            fields: [{ id: 'b3', type: 'checkbox' }, { id: 'b4', type: 'checkbox' },
                ...['a3', 'a4', 'i94', 'pp'].map((id) => ({ id, type: 'text' }))],
            rules: [{ type: 'when', when: 'b3', anyOf: ['a3'] }, { type: 'when', when: 'b4', anyOf: ['a4', 'i94', 'pp'] }],
        };
        expect(missingRequired(t, {}).count).toBe(0);
        expect([...missingRequired(t, { b3: true }).fieldIds]).toEqual(['a3']);
        expect(missingRequired(t, { b3: true, a3: '1' }).count).toBe(0);
        expect(missingRequired(t, { b4: true }).count).toBe(1);
        expect(missingRequired(t, { b4: true, i94: '9' }).count).toBe(0);
    });
});

describe('applyCheck', () => {
    it('checking one unchecks the others; unchecking leaves the rest; loose boxes untouched', () => {
        expect(applyCheck(w4, { s: true, exempt: true }, 'm', true)).toEqual({ s: false, m: true, h: false, exempt: true });
        expect(applyCheck(w4, { m: true }, 'm', false)).toEqual({ m: false });
        expect(applyCheck(w4, { s: true }, 'exempt', true)).toEqual({ s: true, exempt: true });
    });
});

describe('pickFillableTemplate', () => {
    const en = { id: 'en', forDocId: 'w4', updatedAt: '2026-08-11' };
    const es = { id: 'es', forDocId: 'w4', language: 'es', updatedAt: '2026-07-31' };
    const pick = (o, l = [en, es]) => pickFillableTemplate(l, { docId: 'w4', ...o })?.id;
    it('Spanish hire gets Spanish even when English was edited later', () => {
        expect(pick({ lang: 'es' })).toBe('es');
        expect(pick({ lang: 'en' })).toBe('en');
    });
    it('English hire never gets Spanish even when Spanish was edited later', () => {
        expect(pick({ lang: 'en' }, [en, { ...es, updatedAt: '2027-01-01' }])).toBe('en');
        expect(pick({ lang: 'en' }, [es])).toBeUndefined();
    });
    it('manager part: exact template wins; forms filled before ids were saved use the untagged one', () => {
        expect(pick({ lang: 'es', submitted: true, templateId: 'es' })).toBe('es');
        expect(pick({ lang: 'es', submitted: true })).toBe('en');
        expect(pick({ lang: 'es', templateId: 'gone' })).toBe('es');
    });
    it('untagged-only docs (I-9, Missouri, direct deposit) serve both languages', () => {
        expect(pick({ lang: 'es' }, [en])).toBe('en');
    });
    it('reference-only templates are ignored', () => {
        expect(pick({}, [{ ...en, mode: 'reference' }])).toBeUndefined();
    });
});
