import { describe, it, expect } from 'vitest';
import { canonName, soldOutKeys, zoneIsSoldOut, normalizeName, soldOutCount, mergePosItems as mergePosItemsTop, zoneFromPosPick as zoneFromPosPickTop, zonePosLinks } from './soldOutZones';

const out = (name, guid) => ({ name, guid, status: 'OUT_OF_STOCK' });

describe('canonName', () => {
    it('drops NEW tags and punctuation', () => {
        expect(canonName('*NEW* Peruvian Chicken Banh Mi')).toBe('peruvian chicken banh mi');
        expect(canonName('(NEW) Pumpkin Cheesecake Mousse')).toBe('pumpkin cheesecake mousse');
        expect(canonName("NEW * Shrimp Po'Boy")).toBe('shrimp po boy');
        expect(canonName('Sesame Balls (5)')).toBe('sesame balls 5');
    });
    it('keeps words that only contain "new"', () => {
        expect(canonName('Newport Fries')).toBe('newport fries');
    });
});

describe('soldOutKeys', () => {
    it('only counts OUT_OF_STOCK, keeps guid keys', () => {
        const k = soldOutKeys([out('Sub Brown Rice', 'g1'), { name: 'Add Pumpkin Foam', guid: 'g2', status: 'QUANTITY' }]);
        expect(k.has('sub brown rice')).toBe(true);
        expect(k.has('guid:g1')).toBe(true);
        expect(k.has('add pumpkin foam')).toBe(false);
        expect(k.has('guid:g2')).toBe(false);
    });
    it('survives bad input', () => {
        expect(soldOutKeys(null).size).toBe(0);
        expect(soldOutKeys([null, {}]).size).toBe(0);
    });
});

describe('zoneIsSoldOut — linked zones (OR of ANDs)', () => {
    const salmonBowl = { itemName: 'salmon', category: 'Bowls', soldOutWhen: [{ all: ['Viet Cajun Salmon'] }] };
    const brownRice = { itemName: 'sub brown rice', soldOutWhen: [{ all: ['Sub Brown Rice'] }, { all: ['Brown Rice'] }] };
    const bowlsBox = { itemName: 'Bowls', soldOutWhen: [{ all: ['Vermicelli Bowl', 'Salad Bowl', 'Rice Bowl'] }] };

    it('single option out → that row', () => {
        const s = soldOutKeys([out('Viet Cajun Salmon')]);
        expect(zoneIsSoldOut(salmonBowl, s)).toBe(true);
        expect(zoneIsSoldOut(brownRice, s)).toBe(false);
    });
    it('any group is enough', () => {
        expect(zoneIsSoldOut(brownRice, soldOutKeys([out('Brown Rice')]))).toBe(true);
        expect(zoneIsSoldOut(brownRice, soldOutKeys([out('Sub Brown Rice')]))).toBe(true);
    });
    it('a group needs ALL of its items', () => {
        expect(zoneIsSoldOut(bowlsBox, soldOutKeys([out('Rice Bowl')]))).toBe(false);
        expect(zoneIsSoldOut(bowlsBox, soldOutKeys([out('Rice Bowl'), out('Salad Bowl'), out('Vermicelli Bowl')]))).toBe(true);
    });
    it('NEW tag on the POS side still matches', () => {
        const z = { itemName: 'seasonal mousse', soldOutWhen: [{ all: ['(NEW) Pumpkin Cheesecake Mousse'] }] };
        expect(zoneIsSoldOut(z, soldOutKeys([out('Pumpkin Cheesecake Mousse')]))).toBe(true);
    });
    it('guid refs match by guid, falling back to name', () => {
        const z = { itemName: 'flan', soldOutWhen: [{ all: [{ name: 'Flan', guid: 'abc' }] }] };
        expect(zoneIsSoldOut(z, soldOutKeys([out('Flan (renamed)', 'abc')]))).toBe(true);
        expect(zoneIsSoldOut(z, soldOutKeys([out('Flan', 'other')]))).toBe(true);
        expect(zoneIsSoldOut(z, soldOutKeys([out('Churros', 'zzz')]))).toBe(false);
    });
    it('linked zones never fall back to loose itemName matching', () => {
        const z = { itemName: 'chicken', soldOutWhen: [{ all: ['Lo Mein'] }] };
        expect(zoneIsSoldOut(z, soldOutKeys([out('Chicken')]))).toBe(false);
    });
    it('empty / malformed groups and empty set are not sold out', () => {
        expect(zoneIsSoldOut({ itemName: 'x', soldOutWhen: [['x']] }, soldOutKeys([out('x')]))).toBe(false);
        expect(zoneIsSoldOut({ itemName: 'x', soldOutWhen: [null, {}] }, soldOutKeys([out('x')]))).toBe(false);
        expect(zoneIsSoldOut({ itemName: 'x', soldOutWhen: [{ all: [] }] }, soldOutKeys([out('x')]))).toBe(false);
        expect(zoneIsSoldOut(salmonBowl, new Set())).toBe(false);
    });
});

describe('zoneIsSoldOut — legacy zones', () => {
    it('matches by item name like before', () => {
        const s = soldOutKeys([out('Thai Tea')]);
        expect(zoneIsSoldOut({ itemName: 'Thai Tea' }, s)).toBe(true);
        expect(zoneIsSoldOut({ itemName: 'Flan' }, s)).toBe(false);
        expect(zoneIsSoldOut({ itemName: '' }, s)).toBe(false);
    });
    it('legacy cached sets (normalized names only) still work', () => {
        const legacy = new Set([normalizeName('Thai Tea')]);
        expect(zoneIsSoldOut({ itemName: 'Thai Tea' }, legacy)).toBe(true);
        expect(zoneIsSoldOut({ itemName: 'x', soldOutWhen: [{ all: ['Thai Tea'] }] }, legacy)).toBe(true);
    });
});

describe('soldOutCount', () => {
    it('counts items, not keys', () => {
        expect(soldOutCount(soldOutKeys([out('*NEW* Pho', 'a'), out('Flan', 'b')]))).toBe(2);
        expect(soldOutCount(new Set(['thai tea', 'flan']))).toBe(2);
        expect(soldOutCount(new Set())).toBe(0);
    });
});

describe('mergePosItems / zoneFromPosPick', () => {
    it('merges both stores by name, keeps store tags, sorts', async () => {
        const { mergePosItems } = await import('./soldOutZones');
        const m = mergePosItems({
            webster: { items: [{ guid: 'a', name: 'Vegan Cheese Rolls (2)' }, { guid: 'b', name: 'Pho' }] },
            maryland: { items: [{ guid: 'c', name: '*NEW* Pho' }, { guid: 'd', name: 'Flan' }] },
            broken: null,
        });
        expect(m.map((x) => [x.name, x.stores.join(',')])).toEqual([
            ['Flan', 'maryland'], ['Pho', 'webster,maryland'], ['Vegan Cheese Rolls (2)', 'webster'],
        ]);
    });
    it('a POS pick goes SOLD OUT only when that item is on the 86 list', async () => {
        const { zoneFromPosPick, zoneIsSoldOut, soldOutKeys } = await import('./soldOutZones');
        const z = zoneFromPosPick({ x: 0.1, y: 0.1, width: 0.1, height: 0.1, page: 0 }, 'Vegan Cheese Rolls (2)');
        expect(z.category).toBe('POS');
        expect(zoneIsSoldOut(z, soldOutKeys([{ name: 'Vegan Cheese Rolls (2)', status: 'OUT_OF_STOCK' }]))).toBe(true);
        expect(zoneIsSoldOut(z, soldOutKeys([{ name: 'Veggie Egg Rolls (2)', status: 'OUT_OF_STOCK' }]))).toBe(false);
    });
    it('stores POS ids per store; a renamed item still matches by id', async () => {
        const { zoneFromPosPick, zoneIsSoldOut, soldOutKeys } = await import('./soldOutZones');
        const z = zoneFromPosPick({ page: 0 }, 'Vegan Cheese Rolls (2)', ['w-guid', 'm-guid']);
        expect(z.soldOutWhen).toEqual([
            { all: [{ name: 'Vegan Cheese Rolls (2)', guid: 'w-guid' }] },
            { all: [{ name: 'Vegan Cheese Rolls (2)', guid: 'm-guid' }] },
        ]);
        // Renamed in the POS: id still matches.
        expect(zoneIsSoldOut(z, soldOutKeys([{ name: 'Cheesy Vegan Rolls', guid: 'm-guid', status: 'OUT_OF_STOCK' }]))).toBe(true);
        // Unrelated item: no.
        expect(zoneIsSoldOut(z, soldOutKeys([{ name: 'Flan', guid: 'x', status: 'OUT_OF_STOCK' }]))).toBe(false);
    });
});

describe('POS item numbers (2026-12-17)', () => {
    it('mergePosItems keeps each store\'s item number and refs', () => {
        const m = mergePosItemsTop({
            webster: { items: [{ guid: 'g1', name: 'Vegan Cheese Rolls (2)', number: '600000001335329562' }] },
            maryland: { items: [{ guid: 'g2', name: 'Vegan Cheese Rolls (2)', number: '600000001739000001' }] },
        });
        expect(m).toHaveLength(1);
        expect(m[0].numbers).toEqual({ webster: ['600000001335329562'], maryland: ['600000001739000001'] });
        expect(m[0].refs.map(r => r.guid)).toEqual(['g1', 'g2']);
    });
    it('zoneFromPosPick accepts {guid, number} refs and keeps the number', () => {
        const z = zoneFromPosPickTop({ x: 0 }, 'Flan', [{ guid: 'g1', number: '123' }, 'g2']);
        expect(z.soldOutWhen).toEqual([
            { all: [{ name: 'Flan', guid: 'g1', number: '123' }] },
            { all: [{ name: 'Flan', guid: 'g2' }] },
        ]);
    });
    it('zonePosLinks flags names that are not in the POS', () => {
        const pos = mergePosItemsTop({ webster: { items: [{ guid: 'g1', name: 'Flan', number: '9' }] } });
        const links = zonePosLinks({ soldOutWhen: [{ all: ['Flan'] }, { all: [{ name: 'Old Mousse', guid: 'x' }] }] }, pos);
        expect(links.map(l => [l.name, l.found])).toEqual([['Flan', true], ['Old Mousse', false]]);
        expect(links[0].numbers).toEqual({ webster: ['9'] });
    });
});
