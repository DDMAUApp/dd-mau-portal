// 2026-12-22 — print outbox: jobs still waiting in the phone's line when the
// app closes are offered back (never auto-resent); settled jobs leave no trace.
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../firebase', () => ({ db: {} }));
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => false, getPlatform: () => 'web' }, CapacitorHttp: {} }));
vi.mock('firebase/firestore', () => ({
    doc: vi.fn(() => ({})), collection: vi.fn(), setDoc: vi.fn(),
    getDoc: vi.fn(async () => ({ exists: () => false, data: () => null })),
    addDoc: vi.fn(async () => ({})), onSnapshot: vi.fn(() => () => {}), serverTimestamp: vi.fn(),
    query: vi.fn(), orderBy: vi.fn(), limit: vi.fn(), deleteField: vi.fn(),
}));
vi.mock('./audit', () => ({ recordAudit: vi.fn() }));
vi.mock('./labelFormat', () => ({ getLabelFormat: vi.fn(async () => ({})), getLabelFormatFast: vi.fn(() => ({})) }));
vi.mock('./printBridge', () => ({ tryPrintViaBridge: vi.fn(), payloadToBridgeFormat: vi.fn(), warmPrintBridge: vi.fn() }));
vi.mock('./brotherIpp', () => ({ printBrotherDirect: vi.fn() }));

import { printPrepLabel, takeInterruptedPrints, pendingPrintCount, isItemPrintPending } from './labelPrinting';

const KEY = 'ddmau:printOutbox';
beforeEach(() => localStorage.clear());

describe('print outbox', () => {
    it('a settled job (even a failed one) leaves nothing behind, and the pending count is published', async () => {
        const p = printPrepLabel({ location: 'webster', recipe: { titleEn: 'Lettuce' }, copies: 4, shouldAbort: () => false });
        expect(globalThis.__ddmauPrintsPending).toBe(1);
        const stored = JSON.parse(localStorage.getItem(KEY));
        expect(stored).toHaveLength(1);
        expect(stored[0]).toMatchObject({ title: 'Lettuce', copies: 4, kind: 'label' });
        expect(stored[0].args.shouldAbort).toBeUndefined();   // functions never stored
        await p;
        expect(pendingPrintCount()).toBe(0);
        expect(globalThis.__ddmauPrintsPending).toBe(0);
        expect(JSON.parse(localStorage.getItem(KEY))).toEqual([]);
    });
    it('jobs left by an EARLIER session are returned once (with state), then cleared', () => {
        const now = Date.now();
        localStorage.setItem(KEY, JSON.stringify([
            { id: 'a', session: 'old', kind: 'label', title: 'Cucumber', copies: 2, at: now - 60_000, state: 'queued', args: { recipe: { titleEn: 'Cucumber' }, prepDate: new Date(now).toISOString() } },
            { id: 'b', session: 'old', kind: 'label', title: 'Lettuce', copies: 5, at: now - 60_000, state: 'sending', args: {} },
            { id: 'c', session: 'old', kind: 'label', title: 'Yesterday', copies: 1, at: now - 13 * 3600_000, state: 'queued', args: {} },
        ]));
        const left = takeInterruptedPrints(now);
        expect(left.map(e => [e.title, e.state])).toEqual([['Cucumber', 'queued'], ['Lettuce', 'sending']]);
        expect(takeInterruptedPrints(now)).toEqual([]);
    });
    it('a long item name still matches its own pending print (same-item question)', async () => {
        const long = 'Vietnamese Coffee Tres Leches Cake with Extra Condensed Milk Drizzle (Catering Pan)';
        const p = printPrepLabel({ location: 'webster', recipe: { titleEn: long }, shouldAbort: () => false });
        expect(isItemPrintPending(long)).toBe(true);
        expect(isItemPrintPending('Lettuce')).toBe(false);
        await p;
        expect(isItemPrintPending(long)).toBe(false);
    });
});
