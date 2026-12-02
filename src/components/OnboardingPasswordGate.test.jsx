/** @vitest-environment jsdom */
// New-hire portal password screen. Rodrigo 2026-12-02 (Spanish link): his
// first create-password save never reached the server, the screen just spun,
// and on the next visit "Ingresa tu contraseña" rejected the NEW password he
// typed. Guards: the save can't spin forever, a late save still lets the hire
// in, and the "enter" screen says to type the SAME password.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';

const txMock = vi.fn();
vi.mock('../firebase', () => ({ db: {}, storage: {}, functions: {} }));
vi.mock('firebase/firestore', () => ({
    doc: vi.fn(() => ({ path: 'onboarding_hires/h1' })),
    increment: vi.fn(), collection: vi.fn(), query: vi.fn(), where: vi.fn(), onSnapshot: vi.fn(() => () => {}),
    getDoc: vi.fn(), updateDoc: vi.fn(),
    runTransaction: (...a) => txMock(...a),
}));
vi.mock('firebase/functions', () => ({ httpsCallable: vi.fn() }));
vi.mock('firebase/storage', () => ({ ref: vi.fn(), uploadBytes: vi.fn(), getDownloadURL: vi.fn(), listAll: vi.fn(), getBytes: vi.fn() }));
vi.mock('../data/firestoreRevive', () => ({ watchdogWrite: (p) => p, watchdogRead: (p) => p }));
vi.mock('../data/notify', () => ({ notifyAdmins: vi.fn() }));
const logErrorMock = vi.fn(() => Promise.resolve());
vi.mock('../data/logger', () => ({ logError: (...a) => logErrorMock(...a) }));

import { OnboardingPasswordGate } from './OnboardingPortal';
import { hashPortalPassword } from '../data/onboardingAuth';

const typeCreate = (pw) => {
    const inputs = screen.getAllByPlaceholderText(/Contraseña|Confirma/);
    fireEvent.change(inputs[0], { target: { value: pw } });
    fireEvent.change(inputs[1], { target: { value: pw } });
    fireEvent.click(screen.getByRole('button', { name: /Crear y continuar/ }));
};

beforeEach(() => { txMock.mockReset(); logErrorMock.mockClear(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('OnboardingPasswordGate', () => {
    it('saves with a transaction (never a queued write) and unlocks', async () => {
        txMock.mockImplementation(async (_db, fn) => fn({ get: vi.fn(async () => ({})), update: vi.fn() }));
        const onUnlock = vi.fn();
        render(<OnboardingPasswordGate hire={{}} hireId="h1" isEs onUnlock={onUnlock} />);
        typeCreate('rodrigo1');
        await vi.waitFor(() => expect(onUnlock).toHaveBeenCalled());
        expect(txMock).toHaveBeenCalledTimes(1);
    });

    it('a save that never confirms stops spinning after 20 s with a clear Spanish message', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        txMock.mockImplementation(() => new Promise(() => {})); // hangs forever
        const onUnlock = vi.fn();
        render(<OnboardingPasswordGate hire={{}} hireId="h1" isEs onUnlock={onUnlock} />);
        typeCreate('rodrigo1');
        expect(await screen.findByRole('button', { name: /Espera/ })).toBeTruthy();
        // Hashing is async (Web Crypto) — the 20 s timer only starts once the
        // save does, so wait for that before moving the clock (CI is slower).
        await vi.waitFor(() => expect(txMock).toHaveBeenCalled());
        await act(async () => { vi.advanceTimersByTime(20500); });
        expect(await screen.findByText(/Tu conexión está muy lenta/)).toBeTruthy();
        expect(screen.getByRole('button', { name: /Crear y continuar/ }).disabled).toBe(false);
        expect(onUnlock).not.toHaveBeenCalled();
        expect(logErrorMock).toHaveBeenCalledWith(expect.objectContaining({ feature: 'onboarding-password' }));
    });

    it('if the slow save lands later, the hire is let straight in (no retyping)', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        txMock.mockImplementation(() => new Promise(() => {}));
        const onUnlock = vi.fn();
        const { rerender } = render(<OnboardingPasswordGate hire={{}} hireId="h1" isEs onUnlock={onUnlock} />);
        typeCreate('rodrigo1');
        // Hashing is async (Web Crypto) — the 20 s timer only starts once the
        // save does, so wait for that before moving the clock (CI is slower).
        await vi.waitFor(() => expect(txMock).toHaveBeenCalled());
        await act(async () => { vi.advanceTimersByTime(20500); });
        // Live listener now delivers the stored password (same one he typed).
        const landed = await hashPortalPassword('rodrigo1');
        rerender(<OnboardingPasswordGate hire={{ portalAuth: landed }} hireId="h1" isEs onUnlock={onUnlock} />);
        await vi.waitFor(() => expect(onUnlock).toHaveBeenCalled());
    });

    it('returning hire: says a password already exists and to type the SAME one', async () => {
        const auth = { ...(await hashPortalPassword('rodrigo1')), setAt: '2026-12-02T18:09:59.939Z' };
        const onUnlock = vi.fn();
        render(<OnboardingPasswordGate hire={{ portalAuth: auth }} hireId="h1" isEs onUnlock={onUnlock} />);
        expect(screen.getByText(/Ya creaste una contraseña el .*Escribe esa misma contraseña \(no una nueva\)/)).toBeTruthy();
        fireEvent.change(screen.getByPlaceholderText('Contraseña'), { target: { value: 'nueva123' } });
        fireEvent.click(screen.getByRole('button', { name: /Desbloquear/ }));
        expect(await screen.findByText(/Esa no es la contraseña que creaste/)).toBeTruthy();
        expect(onUnlock).not.toHaveBeenCalled();
        fireEvent.change(screen.getByPlaceholderText('Contraseña'), { target: { value: 'rodrigo1' } });
        fireEvent.click(screen.getByRole('button', { name: /Desbloquear/ }));
        await vi.waitFor(() => expect(onUnlock).toHaveBeenCalled());
    });
});
