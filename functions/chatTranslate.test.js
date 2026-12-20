import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const T = require('./chatTranslate.js');
const { reminderStep, whoHasNotRead, REMIND_AFTER_MS, GIVE_UP_MS } = require('./chatReminders.js');
const ts = (m) => ({ toMillis: () => m });

describe('alert translation', () => {
    it('keeps names, links and DD Mau untouched and survives odd characters', () => {
        const text = '@Blanca Salgado bring < 2 trays & "ice" to DD Mau\nsee https://x.co/a?b=1&c=2';
        const html = T.protect(text, ['Blanca', 'Blanca Salgado']);
        expect(html).toContain('<span class="notranslate">@Blanca Salgado</span>');
        expect(T.unprotect(html)).toBe(text);
        expect(T.unprotect('It&#39;s &quot;ok&quot;')).toBe('It\'s "ok"');
    });
    it('skips emoji, "ok", bare names and links', () => {
        for (const t of ['👍', 'ok', '@Blanca', 'https://x.co/abc', '']) expect(T.worthTranslating(t, ['Blanca'])).toBe(false);
        expect(T.worthTranslating('gracias')).toBe(true);
    });
    it('English message: one call, Spanish readers only', async () => {
        const translate = vi.fn(async () => ({ html: 'Cerramos temprano', source: 'en' }));
        const r = await T.translateFor({ text: 'We close early', langs: ['en', 'es'], translate });
        expect(r).toEqual({ source: 'en', byLang: { es: 'Cerramos temprano' } });
        expect(translate).toHaveBeenCalledTimes(1);
    });
    it('Spanish message: Spanish readers get the original, English readers a translation', async () => {
        const translate = vi.fn(async (h, l) => (l === 'es' ? { html: h, source: 'es' } : { html: 'We close early', source: 'es' }));
        const r = await T.translateFor({ text: 'Cerramos temprano', langs: ['en', 'es'], translate });
        expect(r.byLang).toEqual({ en: 'We close early' });
    });
    it('everyone reads the same language the message is in: no bad translation', async () => {
        const r = await T.translateFor({ text: 'We close early', langs: ['en'], translate: async (h) => ({ html: h, source: 'en' }) });
        expect(r.byLang).toEqual({});
    });
    it('a failed or slow translation never throws', async () => {
        const bad = await T.translateFor({ text: 'We close early', langs: ['es'], translate: async () => { throw new Error('503'); } });
        expect(bad.byLang).toEqual({}); expect(bad.error).toBe('503');
        const slow = await T.translateFor({ text: 'We close early', langs: ['es'], translate: () => new Promise(() => {}), timeoutMs: 10 });
        expect(slow.byLang).toEqual({}); expect(slow.error).toMatch(/timeout/);
    });
    it('a saved translation is reused', async () => {
        const translate = vi.fn();
        const r = await T.translateFor({ text: 'We close early', langs: ['es'], known: { es: 'X' }, knownSource: 'en', translate });
        expect(r.byLang.es).toBe('X'); expect(translate).not.toHaveBeenCalled();
    });
    it('photo, voice and 86 lines follow the reader', () => {
        expect(T.previewFor({ type: 'image' }, 'es')).toBe('📷 Foto');
        expect(T.previewFor({ type: 'image' }, 'en')).toBe('📷 Photo');
        expect(T.previewFor({ type: 'eighty_six_alert', eightySixData: { transition: 'in', itemName: 'Flan' } }, 'es')).toBe('✅ Disponible otra vez: Flan');
        expect(T.langOf({ preferredLanguage: 'es' })).toBe('es'); expect(T.langOf({ preferredLanguage: 'en' })).toBe('en');
        expect(T.langOf({})).toBeNull(); expect(T.langOf(undefined)).toBeNull();
    });
});

describe('what is in the alert', () => {
    it('a training reminder keeps its words', () => {
        const msg = { type: 'training_assignment', text: 'Finish your lesson by Friday' };
        expect(T.translatableText(msg)).toBe(msg.text);
        expect(T.previewFor(msg, null, T.translatableText(msg))).toBe(msg.text);
    });
    it('photos, voice, files and 86 have no words to translate', () => {
        for (const type of ['image', 'video', 'audio', 'file', 'eighty_six_alert']) expect(T.translatableText({ type, text: 'x' })).toBeNull();
    });
});

describe('second alert for Important messages', () => {
    const noon = Date.parse('2026-12-19T18:00:00Z');       // 12 PM Central
    it('waits 3 hours, then sends', () => {
        expect(reminderStep({ messageAt: ts(noon - REMIND_AFTER_MS + 1) }, new Date(noon))).toBe('wait');
        expect(reminderStep({ messageAt: ts(noon - REMIND_AFTER_MS) }, new Date(noon))).toBe('send');
    });
    it('never at night: 8 PM message waits for 9 AM', () => {
        const sent = Date.parse('2026-12-20T02:00:00Z');   // 8 PM Central
        expect(reminderStep({ messageAt: ts(sent) }, new Date('2026-12-20T05:30:00Z'))).toBe('wait');  // 11:30 PM
        expect(reminderStep({ messageAt: ts(sent) }, new Date('2026-12-20T06:15:00Z'))).toBe('wait');  // 12:15 AM
        expect(reminderStep({ messageAt: ts(sent) }, new Date('2026-12-20T15:00:00Z'))).toBe('send');  // 9 AM
    });
    it('gives up on anything older than 3 days', () => {
        expect(reminderStep({ messageAt: ts(noon - GIVE_UP_MS - 1) }, new Date(noon))).toBe('expire');
        expect(reminderStep({}, new Date(noon))).toBe('expire');
    });
    it('only people on the team who have not opened the chat since', () => {
        const chat = { members: ['Boss', 'Read', 'Old', 'Never', 'Left', 'Off'], lastReadByName: { Read: ts(200), Old: ts(50) } };
        const roster = [{ name: 'Boss' }, { name: 'Read' }, { name: 'Old' }, { name: 'Never' }, { name: 'Off', active: false }];
        expect(whoHasNotRead({ chat, msg: { senderName: 'Boss', createdAt: ts(100) }, roster })).toEqual(['Old', 'Never']);
    });
});
