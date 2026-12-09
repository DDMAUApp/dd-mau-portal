import { describe, it, expect } from 'vitest';
import { buildInspectionHtml } from './healthInspectionPrint';

describe('buildInspectionHtml', () => {
    const rows = [{ name: 'José <b>García</b>', hired: 'Jan 2, 2026', hepA1: 'Exempt', hepA2: 'Exempt', illnessSigned: '—' }];
    it('is a standalone page with every row, escaped', () => {
        const h = buildInspectionHtml({ title: 'DD Mau — Employee Health Compliance Summary', generatedLine: 'Generated 12/9/2026 · 1/1 fully compliant', rows });
        expect(h.startsWith('<!DOCTYPE html>')).toBe(true);
        expect(h).toContain('José &lt;b&gt;García&lt;/b&gt;');
        expect(h).toContain('Illness policy signed');
        expect(h).not.toContain('<script>');            // native print sheet: no script
    });
    it('web copy prints itself and has a Print button', () => {
        const h = buildInspectionHtml({ title: 't', generatedLine: 'g', rows, autoPrint: true });
        expect(h).toContain('window.print()');
    });
});
