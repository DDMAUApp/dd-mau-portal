// Smoke test — does the Date Stickers page RENDER? (2026-07-26 incident:
// "date stickers can't load"). Mounts the real component + real
// stickerListsOverride/itemBuild logic with Firebase I/O mocked, then
// feeds a live-shaped sticker_lists snapshot (including the new
// shelfLifeHours/thawedDays fields and extra row fields like
// nameEsIsAuto) through the subscription.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act, fireEvent } from '@testing-library/react';

// ── Firebase mocks ────────────────────────────────────────────────
let listsSnapshotCb = null;
vi.mock('../firebase', () => ({ db: {}, storage: {} }));
vi.mock('firebase/firestore', () => ({
    doc: vi.fn(() => ({ path: 'mock' })),
    collection: vi.fn(() => ({ path: 'mock' })),
    onSnapshot: vi.fn((ref, cb) => { listsSnapshotCb = cb; return () => {}; }),
    setDoc: vi.fn(async () => {}),
    getDoc: vi.fn(async () => ({ exists: () => false, data: () => ({}) })),
    addDoc: vi.fn(async () => ({ id: 'x' })),
    updateDoc: vi.fn(async () => {}),
    runTransaction: vi.fn(async () => {}),
    deleteField: vi.fn(() => ({})),
    serverTimestamp: vi.fn(() => ({})),
    query: vi.fn((...a) => a),
    where: vi.fn(),
    orderBy: vi.fn(),
    limit: vi.fn(),
    FieldPath: class FieldPath {},
}));
vi.mock('../data/aiSearch', () => ({
    useAiSearch: () => ({ loading: false, matchingIds: null, error: null }),
}));
const lp = vi.hoisted(() => ({ printPrepLabel: null, interrupted: [] }));
vi.mock('../data/labelPrinting', () => ({
    warmPrintConfigs: vi.fn(),
    printPrepLabel: (...a) => lp.printPrepLabel(...a),
    resolveShelfLifeDays: (r) => (r?.category === 'Prep' ? 4 : 5),
    subscribePrintQueue: (cb) => { cb(0); return () => {}; },
    takeInterruptedPrints: () => { const l = lp.interrupted; lp.interrupted = []; return l; },
    reprintInterrupted: vi.fn(async () => ({ ok: true })),
    isItemPrintPending: () => false,
}));
vi.mock('../toast', () => ({ toast: vi.fn() }));
vi.mock('../data/buildOverrides', () => ({
    subscribeAllBuildOverrides: (cb) => { cb(new Map()); return () => {}; },
    applyBuildOverride: (b) => b,
}));
vi.mock('../data/customItems', () => ({
    subscribeAllCustomItems: (cb) => { cb([]); return () => {}; },
}));
vi.mock('./PrintLabelModal', () => ({ default: () => null }));
vi.mock('./ShelfLifeMatrix', () => ({ default: () => null }));
vi.mock('./ExpiringPanel', () => ({ default: () => null }));

import DateStickerPrinter from './DateStickerPrinter';

// Live-shaped doc: defaults-style rows + the new fields the v327 features
// added + stray extra fields real rows carry.
const LIVE_DOC = {
    proteins: [
        { id: 'p1', nameEn: 'Chicken', nameEs: 'Pollo', shelfLifeDays: 3, thawedDays: 2 },
        { id: 'p2', nameEn: 'Shrimp', nameEs: 'Camarón' },
    ],
    chemicals: [
        { id: 'c1', nameEn: 'Sanitizer', nameEs: 'Desinfectante', shelfLifeHours: 4 },
    ],
    statusLabels: [
        { id: 's1', nameEn: 'RECEIVED', nameEs: 'RECIBIDO', nameEsIsAuto: false },
        { id: 's2', nameEn: 'COOLING', nameEs: 'ENFRIANDO', shelfLifeHours: 6 },
    ],
    other: [],
    updatedAt: {}, updatedBy: 'test',
};

describe('DateStickerPrinter smoke', () => {
    it('renders with defaults, then survives a live-shaped snapshot', async () => {
        render(
            <DateStickerPrinter
                language="en"
                staffName="Andrew Shih"
                storeLocation="webster"
                staffList={[{ id: 1, name: 'Andrew Shih', role: 'Owner' }]}
            />,
        );
        // First paint (stamped defaults).
        expect(screen.getByText('Date Stickers')).toBeInTheDocument();
        // Live snapshot arrives.
        await act(async () => {
            listsSnapshotCb({ exists: () => true, data: () => LIVE_DOC });
        });
        expect(screen.getByText('Date Stickers')).toBeInTheDocument();
        expect(screen.getByText('Sanitizer')).toBeInTheDocument();
        expect(screen.getByText('RECEIVED')).toBeInTheDocument();
    });

    it('a tap on the 🍚 Fried Rice Rice sticker opens the rice screen', async () => {
        render(
            <DateStickerPrinter
                language="en"
                staffName="Andrew Shih"
                storeLocation="webster"
                staffList={[{ id: 1, name: 'Andrew Shih', role: 'Owner' }]}
            />,
        );
        await act(async () => {
            screen.getByText('Fried Rice Rice').closest('button').click();
        });
        expect(await screen.findByRole('spinbutton', { name: /Rice temperature/ })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: /^For Today/ })).toBeInTheDocument();
    });

    it('the page\'s Rice log button opens the log, on the same screen as the tab', async () => {
        render(
            <DateStickerPrinter
                language="en"
                staffName="Andrew Shih"
                storeLocation="webster"
                staffList={[{ id: 1, name: 'Andrew Shih', role: 'Owner' }]}
            />,
        );
        await act(async () => {
            screen.getByText(/Rice log/).closest('button').click();
        });
        expect(await screen.findByTestId('rice-connection')).toBeInTheDocument();
        expect(screen.getByRole('heading', { name: 'Webster Groves' })).toBeInTheDocument();
        expect(screen.queryByRole('spinbutton')).toBe(null);
    });

    it('renders on "both" location (admin) without crashing', () => {
        render(
            <DateStickerPrinter
                language="es"
                staffName="Andrew Shih"
                storeLocation="both"
                staffList={[{ id: 1, name: 'Andrew Shih', role: 'Owner' }]}
            />,
        );
        expect(screen.getByText('Etiquetas de Fecha')).toBeInTheDocument();
    });
});

// 2026-12-22 — smoother Stickers page.
describe('DateStickerPrinter — one-tap date sticker, unfinished prints, All view', () => {
    const renderPage = () => render(
        <DateStickerPrinter language="en" staffName="Ann" storeLocation="webster"
            staffList={[{ id: 1, name: 'Ann', role: 'FOH' }]} />,
    );
    beforeEach(() => { localStorage.clear(); lp.printPrepLabel = vi.fn(async () => ({ ok: true })); lp.interrupted = []; });

    it('the date sticker prints straight away with its copy count (4-day Prep use-by, dateOnly)', async () => {
        renderPage();
        const plus = screen.getAllByRole('button', { name: 'One more copy' })[0];
        fireEvent.click(plus); fireEvent.click(plus);
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^🏷 Print$/ })); });
        expect(lp.printPrepLabel).toHaveBeenCalledTimes(1);
        const a = lp.printPrepLabel.mock.calls[0][0];
        expect(a.copies).toBe(3);
        expect(a.shelfLifeDays).toBe(4);
        expect(a.recipe).toMatchObject({ kind: 'base', dateOnly: true });
        expect(a.recipe.titleEn).toMatch(/^\d{2}\/\d{2}\/\d{2}$/);
        // …and offers 🔁 Print again
        expect(screen.getByRole('button', { name: /Print again/ })).toBeInTheDocument();
    });

    it('a double-tap on the one-tap date Print sends ONE batch', async () => {
        renderPage();
        const btn = screen.getByRole('button', { name: /^🏷 Print$/ });
        await act(async () => { fireEvent.click(btn); fireEvent.click(btn); });
        expect(lp.printPrepLabel).toHaveBeenCalledTimes(1);
    });

    it('lists stickers an earlier session never finished, and never resends on its own', async () => {
        lp.interrupted = [{ id: 'a', kind: 'label', title: 'Lettuce', copies: 5, state: 'sending', args: {} }];
        renderPage();
        expect(screen.getByText(/didn't finish/)).toBeInTheDocument();
        expect(screen.getByText(/may have printed/)).toBeInTheDocument();
        expect(lp.printPrepLabel).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
        expect(screen.queryByText(/didn't finish/)).toBeNull();
    });

    it('catering stickers stay behind their own button in the All view', () => {
        renderPage();
        expect(screen.getByText(/More stickers:/)).toBeInTheDocument();
    });
});
