import { describe, it, expect } from 'vitest';
import * as client from './nameMatch.js';
import server from '../../functions/nameMatch.js';

// Real pairs from Toast vs config/staff, 2026-12-08.
const STAFF = ['Rodrigo Howard Quiroga Piñeros', 'Queinfanly lattus adenawer', 'Paige Irvin', 'Hunter', 'Piper',
    'Eduvijen Gomez', 'Moises Monroy', 'Rubisel Diaz', 'Diego', 'Laura Hurtado', 'Yulissa Hurtado', 'Kenya Gomez'];

for (const [label, lib] of [['client', client], ['server', server]]) {
    describe(`buildNameMatcher (${label})`, () => {
        const m = (toast, apps = STAFF) => lib.buildNameMatcher(toast, apps);
        it('Rodrigo Pineros = Rodrigo Howard Quiroga Piñeros (accents + middle names)', () => {
            expect(m(['Rodrigo Pineros']).get('Rodrigo Pineros')).toBe('Rodrigo Howard Quiroga Piñeros');
        });
        it('first + last name must both match; only middle names may differ', () => {
            const r = m(['Queinfanly Adenawer', 'Paige Irvine', 'Hunter Pilkinton', 'laura  HURTADO']);
            expect(r.get('Queinfanly Adenawer')).toBe('Queinfanly lattus adenawer');
            expect(r.has('Paige Irvine')).toBe(false);      // last name spelled differently
            expect(r.has('Hunter Pilkinton')).toBe(false);  // app has first name only
            expect(r.get('laura  HURTADO')).toBe('Laura Hurtado');
        });
        it('same last name, different first name = different people (Kenya ≠ Eduvijen)', () => {
            expect(m(['Kenya Gomez'], ['Eduvijen Gomez']).has('Kenya Gomez')).toBe(false);
            expect(m(['Eduvijen Gomez'], ['Kenya Gomez']).has('Eduvijen Gomez')).toBe(false);
            expect(m(['Kenya Maria Gomez'], ['Kenya Gomez']).get('Kenya Maria Gomez')).toBe('Kenya Gomez');
        });
        it('never guesses: different first names, or two Toast people for one app name', () => {
            const r = m(['Kenya Gomez', 'Gerardo Monroy', 'Daniel Diaz', 'Piper Piper', 'Piper Caesar']);
            expect(r.get('Kenya Gomez')).toBe('Kenya Gomez');   // exact, not Eduvijen
            expect(r.has('Gerardo Monroy')).toBe(false);
            expect(r.has('Daniel Diaz')).toBe(false);
            expect(r.has('Piper Piper')).toBe(false);
            expect(r.has('Piper Caesar')).toBe(false);
        });
        it('an exact match wins over a loose one, and blocks it from being reused', () => {
            const r = m(['Rodrigo Pineros', 'Rodrigo Howard Quiroga Piñeros']);
            expect(r.get('Rodrigo Howard Quiroga Piñeros')).toBe('Rodrigo Howard Quiroga Piñeros');
            expect(r.has('Rodrigo Pineros')).toBe(false);
        });
        it('two app people with the same first + last word → no match', () => {
            expect(m(['Maria Lopez'], ['Maria Ana Lopez', 'Maria Luz Lopez']).has('Maria Lopez')).toBe(false);
        });
        it('short last names do not prefix-match', () => {
            expect(m(['Ana Li'], ['Ana Lim']).has('Ana Li')).toBe(false);
        });
    });
}

describe('both copies are the same code', () => {
    it('client and server files match line for line', async () => {
        const fs = await import('node:fs');
        const body = (f, re) => fs.readFileSync(new URL(f, import.meta.url), 'utf8').split('\n')
            .filter(l => !/^(\/\/|module\.exports)/.test(l)).join('\n').replace(re, '').trim();
        const c = body('./nameMatch.js', /export /g);
        const s = body('../../functions/nameMatch.js', /^$/);
        expect(c.slice(c.indexOf('function foldName'))).toBe(s.slice(s.indexOf('function foldName')));
    });
});
