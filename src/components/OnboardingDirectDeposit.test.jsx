// Bruce 2026-12-17: forms-only invite with just a first name — the hire must be
// able to enter and sign with the full legal name.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';

vi.mock('../firebase', () => ({ db: {}, storage: {} }));
vi.mock('firebase/firestore', () => ({ doc: vi.fn(), updateDoc: vi.fn() }));
vi.mock('firebase/storage', () => ({ ref: vi.fn(), uploadBytes: vi.fn() }));

import OnboardingDirectDeposit from './OnboardingDirectDeposit';

afterEach(cleanup);

const docDef = { id: 'direct_deposit' };

describe('direct deposit signature', () => {
    it('asks for the full legal name when only a first name is on file', () => {
        render(<OnboardingDirectDeposit docDef={docDef} hire={{ name: 'Bruce', checklist: { direct_deposit: { status: 'rejected' } } }} hireId="h1" isEs={false} isLocked={false} />);
        expect(screen.getByText(/Your full legal name \(first and last\)/)).toBeTruthy();
        const sig = screen.getByPlaceholderText('Bruce');
        fireEvent.change(sig, { target: { value: 'Bruce Liou' } });
        // Name field still says "Bruce" → signature can't match yet
        expect(screen.getByText(/Must match your legal name exactly/)).toBeTruthy();
        const nameInput = screen.getByDisplayValue('Bruce');
        fireEvent.change(nameInput, { target: { value: 'Bruce Liou' } });
        expect(screen.queryByText(/Must match your legal name exactly/)).toBeNull();
    });

    it('no extra name field when the legal name is on file', () => {
        render(<OnboardingDirectDeposit docDef={docDef} hire={{ name: 'Bruce', personal: { legalName: 'Bruce Liou' } }} hireId="h1" isEs={false} isLocked={false} />);
        expect(screen.queryByText(/Your full legal name \(first and last\)/)).toBeNull();
        expect(screen.getByPlaceholderText('Bruce Liou')).toBeTruthy();
    });
});
