import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { safePushLink, clampText } = require('./pushSafety.js');

describe('safePushLink', () => {
    it('keeps every in-app path the app writes', () => {
        for (const l of ['/', '/?tab=chat', '/?tab=schedule&date=2026-12-09', '/chat/abc', '/#x']) expect(safePushLink(l)).toBe(l);
    });
    it('drops outside or tricky links to "/"', () => {
        for (const l of ['https://evil.example', 'http://x', '//evil.example', '/\\evil.example', 'javascript:alert(1)', ' https://x', '', null, undefined, 42, '/\u0000x']) expect(safePushLink(l)).toBe('/');
    });
});
describe('clampText', () => {
    it('falls back and caps length', () => {
        expect(clampText('', 10, 'DD Mau')).toBe('DD Mau');
        expect(clampText(undefined, 10, 'DD Mau')).toBe('DD Mau');
        expect(clampText('hello', 10)).toBe('hello');
        expect(clampText('x'.repeat(20), 10)).toHaveLength(10);
    });
});
