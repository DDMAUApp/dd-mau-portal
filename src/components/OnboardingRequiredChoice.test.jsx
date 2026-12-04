/** @vitest-environment jsdom */
// Required answers on hire forms (Andrew 2026-12-03): tiny printed checkboxes
// get big tap buttons, and missing fields turn red.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';

vi.mock('../firebase', () => ({ db: {}, storage: {}, functions: {} }));
vi.mock('firebase/firestore', () => ({}));
vi.mock('firebase/storage', () => ({ ref: vi.fn(), uploadBytes: vi.fn(), getDownloadURL: vi.fn(), getBytes: vi.fn(), getBlob: vi.fn() }));

import { FieldInput, RequiredChoice } from './OnboardingFillablePdf';

const rule = { id: 'filing', type: 'one', title: { en: 'Filing status', es: 'Estado civil' }, options: [{ id: 's', en: 'Single', es: 'Soltero' }, { id: 'm', en: 'Married', es: 'Casado' }] };
afterEach(() => cleanup());

describe('RequiredChoice', () => {
    it('shows Spanish labels and picks by tapping the row', () => {
        const onPick = vi.fn();
        render(<RequiredChoice rule={rule} values={{ s: true }} isEs onPick={onPick} />);
        expect(screen.getByRole('radio', { name: /Soltero/ }).getAttribute('aria-checked')).toBe('true');
        fireEvent.click(screen.getByRole('radio', { name: /Casado/ }));
        expect(onPick).toHaveBeenCalledWith('m', true);
    });
    it('marks itself missing so submit can jump to it', () => {
        const { container } = render(<RequiredChoice rule={rule} values={{}} missing onPick={() => {}} />);
        expect(container.querySelector('[data-missing="1"]')).toBeTruthy();
    });
    it('says it is not needed when Exempt is checked', () => {
        render(<RequiredChoice rule={rule} values={{}} skipped onPick={() => {}} />);
        expect(screen.getByText(/not needed/)).toBeTruthy();
    });
});

describe('FieldInput missing state', () => {
    const f = { id: 'f', type: 'text', x: 0.1, y: 0.1, w: 0.3, h: 0.02, label: 'Name' };
    it('red when missing, normal otherwise', () => {
        const { container, rerender } = render(<FieldInput field={f} value="" missing onChange={() => {}} />);
        expect(container.querySelector('input').className).toMatch(/border-red-600/);
        rerender(<FieldInput field={f} value="" onChange={() => {}} />);
        expect(container.querySelector('input').className).toMatch(/border-blue-500/);
    });
});
