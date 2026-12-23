// ⚠️ USE FIRST / status stickers (Andrew 2026-12-22): the word big, the
// date + who printed it small — like store-bought rotation labels.
import { describe, it, expect } from 'vitest';
import { DEFAULT_LABEL_FORMAT, mergeWithDefaults, cleanKindFormats } from './labelFormat';
import { buildLabelPayload, renderEposXml, resolveLabelFormatForKind } from './labelPrinting';

const fmt = resolveLabelFormatForKind(mergeWithDefaults({}), 'status');
const p = buildLabelPayload({
    itemName: 'USE FIRST', itemNameEs: 'USAR PRIMERO', preppedBy: 'Ann',
    prepDate: new Date(2026, 11, 22, 14, 15), shelfLifeDays: 5, format: fmt, language: 'en',
});
const xml = renderEposXml(p);

describe('USE FIRST sticker format', () => {
    it('is seeded name-first with a small, weekday-free date line', () => {
        const f = DEFAULT_LABEL_FORMAT.kindFormats.status;
        expect(f).toMatchObject({ layout: 'nameFirst', titleScale: 6, dateLineScale: 1, showPrepWeekday: false });
    });
    it('prints the word big and bold, Spanish under it', () => {
        expect(p.layout).toBe('nameFirst');
        expect(p.titleScale).toBeGreaterThanOrEqual(4);
        const iTitle = xml.indexOf('FIRST');   // long words wrap one per line
        const iEs = xml.indexOf('PRIMERO');
        const iDate = xml.indexOf('12/22/26');
        expect(iTitle).toBeGreaterThan(-1);
        expect(iEs).toBeGreaterThan(iTitle);
        expect(iDate).toBeGreaterThan(iEs);       // date comes AFTER the word
    });
    it('date line is small (scale 1), no PREPPED, no weekday, no giant band', () => {
        expect(xml).toMatch(/<text width="1" height="1"\/><text>12\/22\/26 2:15p/);
        expect(xml).not.toMatch(/PREPPED/);
        expect(xml).not.toMatch(/MONDAY/);
        expect(p.useByBig).toBe('');
        expect(xml).toMatch(/By:\s+Ann/);         // who printed it, small
    });
    it('survives the admin save/clean round-trip', () => {
        expect(cleanKindFormats({ status: { dateLineScale: 1, showPrepWeekday: false } }).status)
            .toEqual({ dateLineScale: 1, showPrepWeekday: false });
    });
    it('other kinds keep their big date', () => {
        const std = renderEposXml(buildLabelPayload({ itemName: 'Pho broth', prepDate: new Date(2026, 11, 22), format: mergeWithDefaults({}) }));
        expect(std).toMatch(/<text width="[4-8]" height="[4-8]"\/><text>12\/22\/26/);
    });
    it('a clockless flag (noUseBy) prints no "Use by"; COOLING keeps its clock', () => {
        const recipe = { kind: 'status', noUseBy: true };
        const f2 = resolveLabelFormatForKind(mergeWithDefaults({}), 'status', recipe);
        const x2 = renderEposXml(buildLabelPayload({ itemName: 'USE FIRST', prepDate: new Date(2026, 11, 22), format: f2 }));
        expect(x2).not.toMatch(/Use by/);
        expect(xml).toMatch(/Use by/);   // no flag → line stays (COOLING 6h etc.)
    });
});
