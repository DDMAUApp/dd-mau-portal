/** @vitest-environment jsdom */
// Hire-portal form fields (Andrew 2026-12-02): an EMPTY field must not draw a
// box or placeholder text over the printed form word ("Name") — just a thin
// blue line + a small blue ✎ bubble. Filled fields drop the bubble.

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';

vi.mock('../firebase', () => ({ db: {}, storage: {}, functions: {} }));
vi.mock('firebase/firestore', () => ({}));
vi.mock('firebase/storage', () => ({ ref: vi.fn(), uploadBytes: vi.fn(), getDownloadURL: vi.fn(), getBytes: vi.fn(), getBlob: vi.fn() }));

import { FieldInput } from './OnboardingFillablePdf';

const field = { id: 'f1', type: 'text', x: 0.1, y: 0.2, w: 0.4, h: 0.05, label: 'First name', fontSize: 10 };
afterEach(() => cleanup());

describe('FieldInput look', () => {
    it('empty: no placeholder text over the form, blue line, small blue bubble', () => {
        const { container, getByTestId } = render(<FieldInput field={field} value="" onChange={() => {}} isEs />);
        const input = container.querySelector('input');
        expect(input.getAttribute('placeholder')).toBeNull();
        expect(input.className).toMatch(/border-b-2 border-blue-500/);
        expect(input.className).not.toMatch(/amber/);
        expect(input.getAttribute('aria-label')).toBeTruthy();
        expect(getByTestId('fill-bubble').className).toMatch(/bg-blue-600/);
    });

    it('filled: green border, no bubble', () => {
        const { container, queryByTestId } = render(<FieldInput field={field} value="Rodrigo" onChange={() => {}} isEs />);
        expect(container.querySelector('input').className).toMatch(/border-green-500/);
        expect(queryByTestId('fill-bubble')).toBeNull();
    });
});
