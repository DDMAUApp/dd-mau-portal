import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

vi.mock('../data/aiSearch', () => ({ useAiSearch: () => ({ loading: false, matchingIds: null }) }));

import ToastHelp from './ToastHelp';

describe('ToastHelp page', () => {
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
});
