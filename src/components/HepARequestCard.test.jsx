import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { HepARequestCard } from './ChatThread';

const msg = (hepA) => ({ id: 'm1', type: 'hepa_request', senderName: 'Andrew Shih', text: 'x', hepA });

describe('HepARequestCard', () => {
    it('recipient: pick a date sends it; upload button opens the Health page', async () => {
        const onAnswer = vi.fn().mockResolvedValue(true);
        const nav = vi.fn();
        window.addEventListener('ddmau:navigate', (e) => nav(e.detail.tab));
        render(<HepARequestCard message={msg({ kind: 'none', firstName: 'Ana', forStaff: 'Ana Medieta' })} isEs={false} staffName="Ana Medieta" onAnswer={onAnswer} />);
        expect(screen.getByText(/don't have a Hep A vaccine on file/)).toBeTruthy();
        fireEvent.click(screen.getByText('✅ I already have it — upload it'));
        expect(nav).toHaveBeenCalledWith('healthdept');
        expect(screen.getByText('📅 Pick a date')).toBeTruthy();
        const input = document.querySelector('input[type="date"]');
        fireEvent.change(input, { target: { value: '2030-01-15' } });
        expect(screen.getByText(/tap to change/)).toBeTruthy();
        fireEvent.click(screen.getByText('Send this date'));
        await waitFor(() => expect(onAnswer).toHaveBeenCalledWith('2030-01-15'));
    });
    it('sender sees the answer, no buttons; Spanish + due wording', () => {
        render(<HepARequestCard message={msg({ kind: 'due', firstName: 'Asmita', forStaff: 'Asmita Khatri', shot1: '2026-03-16', dueOn: '2026-09-16', answer: { date: '2030-01-15' } })} isEs staffName="Andrew Shih" onAnswer={vi.fn()} />);
        expect(screen.getByText(/2.ª dosis/)).toBeTruthy();
        expect(screen.getByText(/Planea ponérsela el/)).toBeTruthy();
        expect(screen.queryByText(/Elegir fecha/)).toBeNull();
    });
});
