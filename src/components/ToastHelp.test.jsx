import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';

vi.mock('../data/aiSearch', () => ({ useAiSearch: () => ({ loading: false, matchingIds: null }) }));
const logMiss = vi.fn(() => Promise.resolve(true));
const loadMisses = vi.fn(() => Promise.resolve([{ id: 'printer_on_fire', q: 'printer on fire', count: 3, lastBy: 'Pat' }]));
vi.mock('../data/toastHelpMisses', async () => {
    const real = await vi.importActual('../data/toastHelpMisses');
    return { missKey: real.missKey, logMiss: (...a) => logMiss(...a), loadMisses: (...a) => loadMisses(...a), clearMiss: vi.fn(() => Promise.resolve()) };
});
vi.mock('../firebase', () => ({ db: {} }));

import ToastHelp from './ToastHelp';

describe('ToastHelp page', () => {
    beforeEach(() => { logMiss.mockClear(); loadMisses.mockClear(); });
    afterEach(() => { vi.useRealTimers(); });

    it('searches and opens a step-by-step article', () => {
        render(<ToastHelp language="en" />);
        fireEvent.change(screen.getByLabelText('Search Toast Help'), { target: { value: 'how do i reprint a ticket' } });
        fireEvent.click(screen.getByText('Reprint a kitchen ticket (kitchen lost the ticket)'));
        expect(screen.getByText(/All checks › select check › Update › ••• › Reprint kitchen tickets/)).toBeTruthy();
        expect(screen.getAllByRole('listitem').length).toBeGreaterThanOrEqual(4);
        expect(screen.getByText(/Never ring the food again/)).toBeTruthy();
        fireEvent.click(screen.getByText('Back'));
        expect(screen.getByLabelText('Search Toast Help')).toBeTruthy();
    });
    it('shows Spanish and the allergy warning first', () => {
        render(<ToastHelp language="es" />);
        fireEvent.change(screen.getByLabelText('Buscar en Ayuda de Toast'), { target: { value: 'reaccion alergica' } });
        fireEvent.click(screen.getByText(/Alergia o problema de seguridad/));
        expect(screen.getByText(/LLAMA AL 911/)).toBeTruthy();
    });
    it('saves a search that found nothing, once, after typing stops', () => {
        vi.useFakeTimers();
        render(<ToastHelp language="en" staffName="Pat" />);
        fireEvent.change(screen.getByLabelText('Search Toast Help'), { target: { value: 'zxqv blorp' } });
        expect(screen.getByText(/No how-to for that yet/)).toBeTruthy();
        act(() => { vi.advanceTimersByTime(1000); });
        expect(logMiss).not.toHaveBeenCalled();
        act(() => { vi.advanceTimersByTime(2000); });
        expect(logMiss).toHaveBeenCalledTimes(1);
        expect(logMiss.mock.calls[0][0]).toMatchObject({ query: 'zxqv blorp', staffName: 'Pat', language: 'en' });
        fireEvent.change(screen.getByLabelText('Search Toast Help'), { target: { value: 'zxqv blorp ' } });
        act(() => { vi.advanceTimersByTime(3000); });
        expect(logMiss).toHaveBeenCalledTimes(1);
    });
    it('does not save a search that found an answer', () => {
        vi.useFakeTimers();
        render(<ToastHelp language="en" />);
        fireEvent.change(screen.getByLabelText('Search Toast Help'), { target: { value: 'catering order' } });
        act(() => { vi.advanceTimersByTime(3000); });
        expect(logMiss).not.toHaveBeenCalled();
    });
    it('shows the no-answer list to owners only', async () => {
        const { unmount } = render(<ToastHelp language="en" />);
        expect(screen.queryByText('Searches with no answer')).toBeNull();
        unmount();
        render(<ToastHelp language="en" isOwner />);
        fireEvent.click(screen.getByText('Searches with no answer'));
        expect(await screen.findByText('“printer on fire”')).toBeTruthy();
        expect(screen.getByText(/3× .* Pat/)).toBeTruthy();
    });
});
