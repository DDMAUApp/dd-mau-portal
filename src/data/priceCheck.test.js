import { describe, test, expect } from 'vitest';
import { comparePrices, summarize, defaultMenus, lineKey, rowDelta, tokens } from './priceCheck';
import { normalizeToastSnapshot } from './pos/toast';
import { exportRows } from './priceCheckExport';

// Synthetic Toast snapshot in the scraper's shape (ops/pos_prices_{loc}). Made-up ids.
const opt = (n, p = 0) => ({ n, p, s: false });
const snapshot = {
    lastUpdated: '2026-12-17T15:00:00Z',
    items: [
        { id: 'i-verm', n: 'Vermicelli Bowl', m: 'EATERY', g: 'Bowls', p: 16, mg: ['g-bowl', 'g-xtr'] },
        { id: 'i-rice', n: 'Rice Bowl', m: 'EATERY', g: 'Bowls', p: 16, mg: ['g-bowl'] },
        { id: 'i-kids', n: 'Kids Bowls', m: 'EATERY', g: 'Kids', p: 8, mg: ['g-kidbowl'] },
        { id: 'i-fr', n: 'Fried Rice', m: 'EATERY', g: 'Fried Rice', p: 12.5, mg: ['g-fr'] },
        { id: 'i-fr3', n: 'Fried Rice', m: 'EATERY (3PD)', g: 'Fried Rice', p: 14.5, mg: ['g-fr'] },
        { id: 'i-tres', n: 'Tres Leches Cake', m: 'EATERY', g: 'Sweets', p: 8, mg: [] },
        { id: 'i-thai', n: 'Thai Tea', m: 'BEVERAGES', g: 'Tea', p: 6, mg: [] },
        { id: 'i-hot1', n: 'Hot Tea Jasmine', m: 'BEVERAGES', g: 'Tea', p: 6, mg: [] },
        { id: 'i-hot2', n: 'Hot Tea Oolong', m: 'BEVERAGES', g: 'Tea', p: 6, mg: [] },
    ],
    groups: {
        'g-bowl': { n: 'Bowl Protein', o: [opt('STEAK', 1), opt('CHICKEN'), opt('VIET CAJUN SALMON', 5), opt('COCONUT SHRIMP', 5)] },
        'g-xtr': { n: 'Bowl Extra Protein', o: [opt('XTR Steak', 4)] },
        'g-kidbowl': { n: 'Kids Protein', o: [opt('Steak'), opt('Chicken')] },
        'g-fr': { n: 'Fried Rice Protein', o: [opt('STEAK', 1), opt('CHICKEN'), opt('VEGAN CHIKN', 1.5)] },
    },
};
const catalog = normalizeToastSnapshot(snapshot);
const L = (item, option, price, extra = {}) => ({ section: '', item, option, price, kind: 'item', unsure: false, page: 1, ...extra });

describe('Toast snapshot → catalog', () => {
    test('keeps items, menus and option prices', () => {
        expect(catalog.provider).toBe('toast');
        expect(catalog.items).toHaveLength(9);
        const v = catalog.items.find((i) => i.id === 'i-verm');
        expect(v.optionGroups[0]).toMatchObject({ name: 'Bowl Protein' });
        expect(v.optionGroups[0].options[0]).toEqual({ name: 'STEAK', price: 1 });
        expect(catalog.menus).toEqual(expect.arrayContaining(['EATERY', 'EATERY (3PD)', 'BEVERAGES']));
    });
    test('delivery-app menus are left out by default', () => {
        expect(defaultMenus(catalog)).not.toContain('EATERY (3PD)');
        expect(defaultMenus(catalog)).toContain('EATERY');
    });
});

describe('matching', () => {
    test('a grid heading compares every dish it names, not kids or delivery versions', () => {
        const [r] = comparePrices([L('Bowls', 'steak', 17)], catalog);
        expect(r.status).toBe('same');
        expect(r.targets.map((t) => t.itemId).sort()).toEqual(['i-rice', 'i-verm']);
    });
    test('the dish that covers the heading wins (Fried Rice is not Rice Bowl)', () => {
        const [r] = comparePrices([L('Fried Rice', 'vegan chikn', 14)], catalog);
        expect(r.targets.map((t) => t.itemId)).toEqual(['i-fr']);
        expect(r.status).toBe('same');
    });
    test('a different price is flagged with the amount', () => {
        const [r] = comparePrices([L('Fried Rice', 'chicken', 13)], catalog);
        expect(r.status).toBe('different');
        expect(rowDelta(r)).toBe(0.5);
    });
    test('a longer option name matches only when it is the one candidate, and says check', () => {
        const [r] = comparePrices([L('Bowls', 'salmon', 21)], catalog);
        expect(r.status).toBe('same');
        expect(r.check).toBe(true);
        expect(r.targets[0].optionName).toBe('VIET CAJUN SALMON');
    });
    test('add-ons compare the option price only', () => {
        const [r] = comparePrices([L('Bowls', 'coconut shrimp', 5, { kind: 'addon' })], catalog);
        expect(r.status).toBe('same');
        expect(r.targets.every((t) => t.posPrice === 5)).toBe(true);
    });
    test('plain items: exact name, or one name inside the other (check)', () => {
        const rows = comparePrices([L('Thai Tea', '', 6), L('Tres Leches', '', 8)], catalog);
        expect(rows[0]).toMatchObject({ status: 'same', check: false });
        expect(rows[1]).toMatchObject({ status: 'same', check: true });
    });
    test('never guesses: two equally good items = not matched', () => {
        const [r] = comparePrices([L('Hot Tea', '', 6)], catalog);
        expect(r.status).toBe('unmatched');
        expect(r.targets).toEqual([]);
    });
    test('unknown dish = not matched', () => {
        expect(comparePrices([L('Boba Teas', '', 6.5)], catalog)[0].status).toBe('unmatched');
    });
});

describe('saved matches', () => {
    test('the owner\'s pick overrides the automatic one, including other menus', () => {
        const line = L('Hot Tea', '', 6);
        const saved = { [lineKey(line)]: { targets: [{ itemId: 'i-hot2', optionName: null }] } };
        const [r] = comparePrices([line], catalog, { saved });
        expect(r).toMatchObject({ status: 'same', source: 'saved' });
        expect(r.targets[0].itemId).toBe('i-hot2');
    });
    test('skip', () => {
        const line = L('Boba Teas', '', 6.5);
        const [r] = comparePrices([line], catalog, { saved: { [lineKey(line)]: { skip: true } } });
        expect(r.status).toBe('skipped');
        expect(summarize([r])).toMatchObject({ skipped: 1, check: 0 });
    });
    test('a saved option that no longer exists shows as missing, not as a price', () => {
        const line = L('Bowls', 'pork', 16);
        const saved = { [lineKey(line)]: { targets: [{ itemId: 'i-verm', optionName: 'PORK' }] } };
        const [r] = comparePrices([line], catalog, { saved });
        expect(r.status).toBe('unmatched');
        expect(r.targets[0]).toMatchObject({ missing: true, posPrice: null });
    });
    test('line keys ignore case and spacing', () => {
        expect(lineKey(L(' Fried  Rice', 'STEAK', 1))).toBe(lineKey(L('fried rice', 'steak', 2)));
    });
});

test('tokens: aliases and plurals', () => {
    expect(tokens('Veggies w/ Tofu')).toEqual(expect.arrayContaining(['veggie', 'tofu']));
    expect(tokens('Vegan Chikn')).toEqual(tokens('vegan chicken'));
});

test('summary + export order: differences first', () => {
    const rows = comparePrices([L('Thai Tea', '', 6), L('Fried Rice', 'chicken', 13), L('Boba Teas', '', 6.5)], catalog);
    expect(summarize(rows)).toMatchObject({ total: 3, same: 1, different: 1, unmatched: 1 });
    const out = exportRows(rows);
    expect(out.map((r) => r.status)).toEqual(['Different', 'Not matched', 'Same']);
    expect(out[0]).toMatchObject({ item: 'Fried Rice', menu: 13, pos: 12.5, change: 'Up', amount: 0.5, posId: 'i-fr' });
});
