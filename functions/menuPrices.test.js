import { test, expect } from 'vitest';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const m = require('./menuPrices.js');

test('only this project\'s menu folders can be read', () => {
    const ok = [
        'https://firebasestorage.googleapis.com/v0/b/dd-mau-staff-app.firebasestorage.app/o/menu_imports%2Fpricecheck_1_0.png?alt=media&token=x',
        'https://firebasestorage.googleapis.com/v0/b/dd-mau-staff-app.appspot.com/o/tv_images%2Fwebster_1.png?alt=media',
        'https://storage.googleapis.com/dd-mau-staff-app.appspot.com/menu_imports/a.pdf',
    ];
    const bad = [
        'http://firebasestorage.googleapis.com/v0/b/dd-mau-staff-app.appspot.com/o/menu_imports%2Fa.png',
        'https://firebasestorage.googleapis.com/v0/b/other-app.appspot.com/o/menu_imports%2Fa.png',
        'https://firebasestorage.googleapis.com/v0/b/dd-mau-staff-app.appspot.com/o/onboarding%2Fa.pdf',
        'https://firebasestorage.googleapis.com/v0/b/dd-mau-staff-app.appspot.com/o/menu_imports%2F..%2Fonboarding%2Fa.pdf/x',
        'https://evil.example.com/v0/b/dd-mau-staff-app.appspot.com/o/menu_imports%2Fa.png',
        'https://169.254.169.254/latest/meta-data',
        'not a url',
    ];
    ok.forEach((u) => expect(m.priceFileUrlAllowed(u), u).toBe(true));
    bad.forEach((u) => expect(m.priceFileUrlAllowed(u), u).toBe(false));
});

test('request: Opus with structured output, files first then the ask', () => {
    const req = m.buildRequest([{ mediaType: 'application/pdf', base64: 'AAA' }, { mediaType: 'image/png', base64: 'BBB' }]);
    expect(req.model).toBe('claude-opus-5-5');
    expect(req.output_config.effort).toBe('high');
    expect(req.output_config.format.type).toBe('json_schema');
    expect(req.fallbacks).toBe('default');
    expect(req.thinking).toBeUndefined();
    const content = req.messages[0].content;
    expect(content[0]).toMatchObject({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'AAA' } });
    expect(content[1]).toMatchObject({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'BBB' } });
    expect(content[content.length - 1].type).toBe('text');
});

test('answer cleanup drops junk and rounds prices', () => {
    const body = {
        stop_reason: 'end_turn',
        content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: JSON.stringify({ lines: [
            { section: 'Bowls', item: 'Bowls', option: 'Steak', price: 17, kind: 'item', unsure: false, page: 1 },
            { section: 'Sweets', item: 'Churro', option: '', price: '8.004', kind: 'addon', unsure: true, page: 2 },
            { section: 'x', item: '', option: '', price: 5, kind: 'item', unsure: false, page: 1 },
            { section: 'x', item: 'Bad price', option: '', price: 'free', kind: 'item', unsure: false, page: 1 },
            null,
        ] }) }],
    };
    const { lines } = m.parseResponse(body);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ item: 'Bowls', option: 'Steak', price: 17, kind: 'item' });
    expect(lines[1]).toMatchObject({ item: 'Churro', price: 8, kind: 'addon', unsure: true, page: 2 });
});

test('refusals and cut-off answers give a plain message', () => {
    expect(() => m.parseResponse({ stop_reason: 'refusal', content: [] })).toThrow(/declined/);
    expect(() => m.parseResponse({ stop_reason: 'max_tokens', content: [] })).toThrow(/fewer pages/);
    expect(() => m.parseResponse({ stop_reason: 'end_turn', content: [{ type: 'text', text: '{oops' }] })).toThrow(/could not read/);
});
