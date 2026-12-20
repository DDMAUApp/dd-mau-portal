// Two pop-ups at once: the page must scroll again after both close, in any order.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
vi.mock('../capacitor-bridge', () => ({ pushBackHandler: () => () => {} }));
import ModalPortal from './ModalPortal';

afterEach(() => { cleanup(); document.body.style.overflow = ''; });
const open = () => render(<ModalPortal><div /></ModalPortal>);

describe('page scroll lock', () => {
    it.each([['oldest first', (a, b) => [a, b]], ['newest first', (a, b) => [b, a]]])('two pop-ups closed %s', (_l, order) => {
        const [first, second] = order(open(), open());
        expect(document.body.style.overflow).toBe('hidden');
        first.unmount(); expect(document.body.style.overflow).toBe('hidden');
        second.unmount(); expect(document.body.style.overflow).toBe('');
    });
    it('puts back what was there before', () => {
        document.body.style.overflow = 'clip';
        open().unmount(); expect(document.body.style.overflow).toBe('clip');
    });
});
