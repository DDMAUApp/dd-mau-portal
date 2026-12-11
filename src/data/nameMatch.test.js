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

for (const [label, lib] of [['client', client], ['server', server]]) {
    describe(`buildNameMatcher manual links (${label})`, () => {
        it('a manual link wins: Paige Irvine → Paige Irvin', () => {
            const r = lib.buildNameMatcher(['Paige Irvine'], ['Paige Irvin'], { 'paige irvine': 'Paige Irvin' });
            expect(r.get('Paige Irvine')).toBe('Paige Irvin');
        });
        it('a manual link works with a Map and with accents folded keys', () => {
            const r = lib.buildNameMatcher(['Liseth Ordoñez'], ['Liz O'], new Map([['liseth ordonez', 'Liz O']]));
            expect(r.get('Liseth Ordoñez')).toBe('Liz O');
        });
        it('a manual "not this person" blocks even an exact or first+last match', () => {
            const r = lib.buildNameMatcher(['Kenya Gomez', 'Jacinto Esteban'], ['Kenya Gomez', 'Jacinto morales esteban'],
                { 'kenya gomez': null, 'jacinto esteban': null });
            expect(r.has('Kenya Gomez')).toBe(false);
            expect(r.has('Jacinto Esteban')).toBe(false);
        });
        it('a manually linked person is not also given a loose match', () => {
            const r = lib.buildNameMatcher(['Rodrigo Pineros', 'Rod Q'], ['Rodrigo Howard Quiroga Piñeros'], { 'rod q': 'Rodrigo Howard Quiroga Piñeros' });
            expect(r.get('Rod Q')).toBe('Rodrigo Howard Quiroga Piñeros');
            expect(r.has('Rodrigo Pineros')).toBe(false);
        });
        it('no manual = same as before', () => {
            expect(lib.buildNameMatcher(['Jacinto Esteban'], ['Jacinto morales esteban']).get('Jacinto Esteban')).toBe('Jacinto morales esteban');
        });
    });
}
