import { describe, it, expect, beforeEach } from 'vitest';
import { stickerKey, getRememberedCopies, rememberCopies, recordStickerUse, topStickerKeys } from './stickerPrefs';

beforeEach(() => localStorage.clear());

describe('stickerPrefs', () => {
    it('keys on kind + name, case-insensitive; blank name → no key', () => {
        expect(stickerKey('veg', ' Lettuce ')).toBe('veg|lettuce');
        expect(stickerKey('veg', '')).toBe('');
    });
    it('remembers copies 1–20 per sticker, ignores junk', () => {
        rememberCopies('veg|lettuce', 5);
        rememberCopies('veg|cucumber', 0);
        rememberCopies('veg|cabbage', 99);
        expect(getRememberedCopies('veg|lettuce')).toBe(5);
        expect(getRememberedCopies('veg|cucumber')).toBeNull();
        expect(getRememberedCopies('veg|cabbage')).toBeNull();
        expect(getRememberedCopies('')).toBeNull();
    });
    it('top stickers: printed 2+ times, most first, stale ones fade out', () => {
        const now = Date.UTC(2026, 11, 22);
        for (let i = 0; i < 5; i++) recordStickerUse('veg|lettuce', now);
        for (let i = 0; i < 3; i++) recordStickerUse('sauce|ranch', now);
        recordStickerUse('veg|once', now);
        for (let i = 0; i < 9; i++) recordStickerUse('veg|old', now - 70 * 86400000);
        expect(topStickerKeys(8, now)).toEqual(['veg|lettuce', 'sauce|ranch']);
    });
    it('survives corrupt storage', () => {
        localStorage.setItem('ddmau:stickerCopies', '{oops');
        expect(getRememberedCopies('veg|lettuce')).toBeNull();
        rememberCopies('veg|lettuce', 3);
        expect(getRememberedCopies('veg|lettuce')).toBe(3);
    });
});
