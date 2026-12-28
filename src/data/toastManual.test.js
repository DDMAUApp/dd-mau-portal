import { describe, it, expect, vi } from 'vitest';
import { MANUAL_ARTICLES, MANUAL_CATEGORIES, QUICK_QUESTIONS, searchManual } from './toastManual';
import { canViewPosHelp } from './staff';

const top = (q) => searchManual(q)[0]?.article.id;

describe('Toast Help search', () => {
    it.each([
        ['how do i reprint a ticket', 'reprint-kitchen'],
        ['kitchen lost the ticket', 'reprint-kitchen'],
        ['how do i fix off line printers', 'printer-offline'],
        ['how do i refund a item of a closed account', 'refund-item'],
        ['add one item to a closed check', 'add-item-paid'],
        ['guest already paid wants a drink', 'add-item-paid'],
        ['just refund a amount', 'refund-amount'],
        ['partial refund', 'refund-amount'],
        ['refund the whole order', 'refund-entire'],
        ['refund cash', 'refund-cash'],
        ['86 an item', 'eighty-six'],
        ['out of stock', 'eighty-six'],
        ['internet is down', 'offline-mode'],
        ['customer charged twice', 'charged-twice'],
        ['cash instead of card', 'wrong-tender'],
        ['forgot to clock out', 'forgot-clockout'],
        ['split the bill', 'split-check'],
        ['wrong tip', 'tip-adjust'],
        ['terminal frozen', 'restart-terminal'],
        ['gift card balance', 'gift-balance'],
        ['printer paper jam', 'printer-hardware'],
        ['sticky labels not printing', 'sticky-labels'],
        ['open the drawer for change', 'no-sale'],
        ['we are slammed pause online orders', 'rush-delay'],
        ['where is the driver', 'where-driver'],
        ['phone order for pickup', 'phone-pickup'],
        ['cancel a doordash order', 'marketplace-cancel'],
        ['guest left without paying', 'guest-left-unpaid'],
        ['allergic reaction', 'allergy-safety'],
        ['customer complaint wrong order', 'complaint'],
        ['button is missing', 'missing-button'],
        ['tax exempt', 'tax-exempt'],
        ['como reembolso un platillo de una cuenta cerrada', 'refund-item'],
        ['la impresora no imprime', 'printer-offline'],
        ['sin internet', 'offline-mode'],
        ['reimprimir ticket de cocina', 'reprint-kitchen'],
        ['give a discount', 'discount'],
        ['catering order', 'catering-order'],
        ['change a catering order', 'catering-change'],
        ['scheduled order', 'find-scheduled'],
        ['order not showing up', 'find-scheduled'],
        ['order for tomorrow', 'find-scheduled'],
        ['party of 50', 'catering-order'],
        ['fix timecard', 'forgot-clockout'],
        ['olvide marcar salida', 'forgot-clockout'],
        ['add tip after', 'tip-adjust'],
        ['change order type', 'dining-option'],
        ['clock out employee', 'forgot-clockout'],
        ['price override', 'special-request'],
        ['marcar una orden', 'walk-in-order'],
        ['tap to pay not working', 'card-reader'],
        ['how do i call toast', 'call-toast'],
        ['change tip', 'tip-adjust'],
        ['card declined', 'card-declined'],
        ['driver never came', 'where-driver'],
        ['delivery address wrong', 'phone-delivery'],
        ['mark order ready', 'orders-hub'],
        ['refund doordash order', 'refund-marketplace'],
        ['forgot passcode', 'switch-user'],
        ['como anulo un platillo', 'void-item'],
        ['descuento de empleado', 'discount'],
        ['repartidor tarde', 'where-driver'],
    ])('"%s" → %s', (q, id) => {
        expect(top(q)).toBe(id);
    });
    it('empty / stop-word-only query returns nothing', () => {
        expect(searchManual('')).toEqual([]);
        expect(searchManual('how do i')).toEqual([]);
    });
});

describe('Toast Help content', () => {
    it('every article is complete in both languages with a known category', () => {
        const cats = new Set(MANUAL_CATEGORIES.map(c => c.id));
        const ids = new Set();
        for (const a of MANUAL_ARTICLES) {
            expect(ids.has(a.id)).toBe(false); ids.add(a.id);
            expect(cats.has(a.cat)).toBe(true);
            expect(a.title[0] && a.title[1]).toBeTruthy();
            expect(a.steps.length).toBeGreaterThan(0);
            for (const s of [...a.steps, ...(a.tips || []), ...(a.warn ? [a.warn] : []), ...(a.path ? [a.path] : []), ...(a.say ? [a.say] : [])]) {
                expect(s[0]?.trim() && s[1]?.trim()).toBeTruthy();
            }
        }
        for (const [, , id] of QUICK_QUESTIONS) expect(ids.has(id)).toBe(true);
    });
    it('keeps manual articles tied to a manual page', () => {
        for (const a of MANUAL_ARTICLES) {
            expect(['manual', 'starter']).toContain(a.source);
            if (a.source === 'manual') expect(a.page).toBeGreaterThan(0);
        }
    });
});

describe('canViewPosHelp', () => {
    it('is off unless turned on (owners on by default)', () => {
        expect(canViewPosHelp(null)).toBe(false);
        expect(canViewPosHelp({ id: 999, role: 'Manager' })).toBe(false);
        expect(canViewPosHelp({ id: 999, role: 'Manager', posHelpAccess: true })).toBe(true);
        expect(canViewPosHelp({ id: 40 })).toBe(true);
        expect(canViewPosHelp({ id: 40, posHelpAccess: false })).toBe(false);
    });
});

import { missKey } from './toastHelpMisses';
vi.mock('../firebase', () => ({ db: {} }));
describe('toast help misses key', () => {
    it('same question typed differently shares a key', () => {
        expect(missKey('Printer jam?')).toBe(missKey('  printer   JAM '));
        expect(missKey('printer jam')).toBe('printer_jam');
    });
    it('skips tiny searches and never makes a path', () => {
        expect(missKey('ab')).toBeNull();
        expect(missKey('a/b/c/d/e')).not.toMatch(/\//);
    });
});
