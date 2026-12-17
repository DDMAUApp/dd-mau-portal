// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

const store = vi.hoisted(() => ({
    history: [],
    matches: {},
    saveMatch: vi.fn(() => Promise.resolve()),
    readMenuPrices: vi.fn(),
    tvMenuImages: vi.fn(),
    uploadTvImages: vi.fn(),
    saveCheck: vi.fn(() => Promise.resolve('new-check')),
}));

vi.mock('../data/priceCheckStore', () => ({
    MAX_MENU_FILES: 6,
    uploadMenuFiles: vi.fn(),
    tvMenuImages: store.tvMenuImages,
    uploadTvImages: store.uploadTvImages,
    readMenuPrices: store.readMenuPrices,
    saveCheck: store.saveCheck,
    updateCheckReads: vi.fn(() => Promise.resolve()),
    watchHistory: (cb) => { cb(store.history); return () => {}; },
    watchMatches: (id, cb) => { cb(store.matches); return () => {}; },
    saveMatch: store.saveMatch,
}));

const catalog = {
    provider: 'toast', fetchedAt: '2026-12-17T15:00:00Z', menus: ['EATERY'],
    items: [
        { id: 'i-fr', name: 'Fried Rice', menu: 'EATERY', group: 'Fried Rice', price: 12.5, optionGroups: [{ id: 'g', name: 'Fried Rice Protein', options: [{ name: 'CHICKEN', price: 0 }] }] },
        { id: 'i-thai', name: 'Thai Tea', menu: 'EATERY', group: 'Drinks', price: 6, optionGroups: [] },
    ],
};
vi.mock('../data/pos', () => ({
    TENANT_ID: 'test',
    POS_LOCATIONS: [{ id: 'webster', label: 'Webster Groves', pos: { provider: 'toast', ref: 'webster' } }],
    posLabel: () => 'Toast',
    loadCatalog: () => Promise.resolve(catalog),
}));
vi.mock('../toast', () => ({ toast: vi.fn() }));

import PriceCheck from './PriceCheck';

const line = (item, option, price) => ({ section: '', item, option, price, kind: 'item', unsure: false, page: 1 });
const check = {
    id: 'c1', source: 'tv', createdAtIso: '2026-12-17T20:00:00Z', createdBy: 'Owner',
    reads: [{ key: 'tv_webster', label: 'Webster Groves TVs', stores: ['webster'], urls: [], lines: [
        line('Fried Rice', 'chicken', 13), line('Thai Tea', '', 6), line('Boba Teas', '', 6.5),
    ] }],
};

beforeEach(() => {
    cleanup();
    store.history = [check];
    store.matches = {};
    vi.clearAllMocks();
});

describe('PriceCheck', () => {
    it('shows the start screen and earlier checks', () => {
        render(<PriceCheck staffName="Owner" />);
        expect(screen.getByText('Read the menu and compare')).toBeTruthy();
        expect(screen.getByText(/Webster Groves TVs/)).toBeTruthy();
    });

    it('opens a check: what needs a look first, with the POS item it was compared to', async () => {
        render(<PriceCheck staffName="Owner" />);
        fireEvent.click(screen.getByText(/Webster Groves TVs/));
        await waitFor(() => screen.getByText('Needs a look 2'));
        expect(screen.getByText(/Fried Rice · chicken/)).toBeTruthy();
        expect(screen.getByText('Boba Teas')).toBeTruthy();
        expect(screen.queryByText('Thai Tea')).toBeNull();
        fireEvent.click(screen.getByText('Same 1'));
        expect(screen.getByText('Thai Tea')).toBeTruthy();
    });

    it('remembers a confirmed match and a skip', async () => {
        render(<PriceCheck staffName="Owner" />);
        fireEvent.click(screen.getByText(/Webster Groves TVs/));
        await waitFor(() => screen.getByText(/Fried Rice · chicken/));
        fireEvent.click(screen.getByText(/Fried Rice · chicken/));
        expect(screen.getByText(/#i-fr/)).toBeTruthy();
        fireEvent.click(screen.getByText('Right match, remember it'));
        expect(store.saveMatch).toHaveBeenCalledWith('webster', 'fried rice|chicken', { targets: [{ itemId: 'i-fr', optionName: 'CHICKEN' }] }, 'Owner');
        fireEvent.click(screen.getByText('Boba Teas'));
        fireEvent.click(screen.getByText('Skip this line'));
        expect(store.saveMatch).toHaveBeenLastCalledWith('webster', 'boba teas|', { skip: true }, 'Owner');
    });

    it('reads the TV menu and saves the run', async () => {
        store.tvMenuImages.mockResolvedValue([{ screen: 'TV 1', url: 'https://x/tv1.png' }]);
        store.uploadTvImages.mockResolvedValue([{ path: 'menu_imports/p.png', url: 'https://x/p.png' }]);
        store.readMenuPrices.mockResolvedValue([line('Thai Tea', '', 6)]);
        render(<PriceCheck staffName="Owner" />);
        fireEvent.click(screen.getByText('Read the menu and compare'));
        await waitFor(() => expect(store.saveCheck).toHaveBeenCalled());
        expect(store.readMenuPrices).toHaveBeenCalledWith(['https://x/p.png']);
        expect(store.saveCheck.mock.calls[0][0].reads[0]).toMatchObject({ stores: ['webster'], urls: ['menu_imports/p.png'] });
        await waitFor(() => screen.getByText(/Every matched price is the same in Toast/));
    });

    it('says so when a store has no menu on its TVs', async () => {
        store.tvMenuImages.mockResolvedValue([]);
        render(<PriceCheck staffName="Owner" />);
        fireEvent.click(screen.getByText('Read the menu and compare'));
        await waitFor(() => screen.getByRole('alert'));
        expect(screen.getByRole('alert').textContent).toMatch(/No menu images/);
        expect(store.readMenuPrices).not.toHaveBeenCalled();
    });
});
