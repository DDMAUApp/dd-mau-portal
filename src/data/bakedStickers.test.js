import { describe, it, expect, vi } from 'vitest';
vi.mock('../firebase', () => ({ db: {} }));
vi.mock('firebase/firestore', () => ({ doc: vi.fn(), setDoc: vi.fn(), onSnapshot: vi.fn(), serverTimestamp: vi.fn(), runTransaction: vi.fn(), deleteField: vi.fn() }));
vi.mock('./audit', () => ({ recordAudit: vi.fn() }));
import { STICKER_SECTIONS, resolveSections, getStampedDefaults, cleanRows } from './stickerListsOverride';
import { COMPONENT_KIND_TONE } from './itemBuild';

describe('🧁 Baked sticker tab (2026-12-22)', () => {
    it('is a built-in section with its own dessert kind + tone', () => {
        const s = STICKER_SECTIONS.find(x => x.key === 'baked');
        expect(s).toBeTruthy();
        expect(s.kind).toBe('dessert');
        expect(s.titleEn).toBe('🧁 Baked');
        expect(COMPONENT_KIND_TONE.dessert.icon).toBe('🧁');
        expect(STICKER_SECTIONS.some(x => x.key === 'sweets')).toBe(false);
    });
    it("ships Andrew's list (cakes first) with conservative use-by days; fry items stay in Fry", () => {
        const rows = getStampedDefaults('baked');
        const names = rows.map(r => r.nameEn);
        expect(names.slice(0, 6)).toEqual(['Vegan Chocolate Cake', 'Tres Leches Cake', 'Viet Coffee Tres Leches Cake', 'Vegan Iced Oatmeal Cookies', 'Flan', 'Seasonal Mousse']);
        for (const n of ['Churros', 'Sesame Balls']) expect(names).not.toContain(n);
        for (const r of rows) expect(r.shelfLifeDays).toBeLessThanOrEqual(6);
        expect(new Set(rows.map(r => r.id)).size).toBe(rows.length);
        expect(cleanRows('baked', rows).find(r => r.nameEn === 'Flan').shelfLifeDays).toBe(5);
    });
    it("the live doc's 'other' kind (written before this build) shows as dessert", () => {
        const live = { sectionsOverride: [{ key: 'snacks', kind: 'side', titleEn: '🍪 Fry' }, { key: 'baked', kind: 'other', titleEn: '🧁 Baked' }] };
        const out = resolveSections(live);
        expect(out.find(s => s.key === 'baked').kind).toBe('dessert');
        expect(out.findIndex(s => s.key === 'baked')).toBe(1);   // stays right after Fry
    });
    it('appears for a doc whose saved order predates it', () => {
        const out = resolveSections({ sectionsOverride: [{ key: 'other', kind: 'other', titleEn: '📦 Other' }] });
        expect(out.some(s => s.key === 'baked')).toBe(true);
    });
});
