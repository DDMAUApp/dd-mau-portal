/** @vitest-environment jsdom */
// Whole hire form: right language, blank submit blocked + marked red, big
// buttons act as check-one, and a complete form gets past the check.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';

let docs = [];
vi.mock('../firebase', () => ({ db: {}, storage: {}, functions: {} }));
vi.mock('firebase/firestore', () => ({
    collection: vi.fn(), query: vi.fn(), where: vi.fn(), doc: vi.fn(), serverTimestamp: vi.fn(),
    addDoc: vi.fn(async () => ({})), updateDoc: vi.fn(async () => {}),
    onSnapshot: vi.fn((_q, cb) => { cb({ forEach: (f) => docs.forEach((d) => f({ id: d.id, data: () => d })) }); return () => {}; }),
}));
vi.mock('../data/firestoreRevive', () => ({ watchdogWrite: (p) => p }));
vi.mock('firebase/storage', () => ({ ref: vi.fn(), uploadBytes: vi.fn(), getDownloadURL: vi.fn(), getBytes: vi.fn(async () => new ArrayBuffer(8)) }));
vi.mock('pdfjs-dist', () => ({
    GlobalWorkerOptions: { workerSrc: 'x' },
    getDocument: () => ({ promise: Promise.resolve({ numPages: 1, getPage: async () => ({ getViewport: () => ({ width: 10, height: 10 }), render: () => ({ promise: Promise.resolve() }) }) }) }),
}));
const loadMock = vi.fn(async () => { throw new Error('reached pdf step'); });
vi.mock('pdf-lib', () => ({ PDFDocument: { load: (...a) => loadMock(...a) }, StandardFonts: {}, rgb: vi.fn(), PDFName: {} }));

import OnboardingFillablePdf from './OnboardingFillablePdf';

const box = (id, type, extra = {}) => ({ id, type, page: 0, x: 0.1, y: 0.1, w: 0.2, h: 0.02, label: id, ...extra });
const tpl = (id, language, updatedAt) => ({
    id, language, updatedAt, forDocId: 'w4_fed', mode: 'fillable', storagePath: id + '.pdf',
    fields: [box(id + '_name', 'text', { required: true }), box('s', 'checkbox'), box('m', 'checkbox')],
    rules: [{ id: 'filing', type: 'one', title: { en: 'Filing status', es: 'Estado civil' }, options: [{ id: 's', en: 'Single', es: 'Soltero' }, { id: 'm', en: 'Married', es: 'Casado' }] }],
});
beforeEach(() => {
    docs = [tpl('en', undefined, '2026-08-11'), tpl('es', 'es', '2026-07-31')];
    HTMLCanvasElement.prototype.getContext = () => ({});
    HTMLCanvasElement.prototype.toDataURL = () => 'data:image/jpeg;base64,x';
    loadMock.mockClear();
});
afterEach(() => cleanup());

const show = (isEs) => render(<OnboardingFillablePdf docDef={{ id: 'w4_fed', en: 'W-4' }} hire={{ name: 'T' }} hireId="h" isEs={isEs} onSubmitted={() => {}} onStart={() => {}} />);

describe('hire form submit', () => {
    it('Spanish hire gets the Spanish form even though English was edited later', async () => {
        show(true);
        expect(await screen.findByLabelText(/es_name|es name/i)).toBeTruthy();
        expect(screen.getByRole('radio', { name: /Soltero/ })).toBeTruthy();
    });
    it('blank is blocked and marked; filled goes through', async () => {
        const { container } = show(false);
        const name = await screen.findByLabelText(/en_name|en name/i);
        const submit = screen.getByRole('button', { name: /Submit signed form/ });
        fireEvent.click(submit);
        expect(screen.getByRole('alert').textContent).toMatch(/2 required items are still missing.*Filing status/);
        expect(container.querySelectorAll('[data-missing="1"]').length).toBe(2);
        expect(loadMock).not.toHaveBeenCalled();

        fireEvent.change(name, { target: { value: 'Rodrigo' } });
        fireEvent.click(screen.getByRole('radio', { name: /Single/ }));
        fireEvent.click(screen.getByRole('radio', { name: /Married/ }));
        expect(screen.getByRole('radio', { name: /Single/ }).getAttribute('aria-checked')).toBe('false');
        expect(screen.queryByRole('alert')).toBeNull();
        await act(async () => { fireEvent.click(submit); });
        await vi.waitFor(() => expect(loadMock).toHaveBeenCalled());
    });
});
