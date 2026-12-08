/** @vitest-environment jsdom */
// Andrew 2026-12-08: on a phone/iPad the profile must open right under the
// tapped name, not below the whole list.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';

vi.mock('../firebase', () => ({ db: {}, storage: {}, functions: {} }));
vi.mock('firebase/firestore', () => ({}));
vi.mock('firebase/storage', () => ({}));
vi.mock('firebase/functions', () => ({}));

import { HireList } from './Onboarding';

const hires = ['Ana', 'Liseth', 'Zoe'].map((n) => ({ id: n, name: n, checklist: {} }));
afterEach(() => cleanup());

describe('HireList profile placement', () => {
    it('narrow screen: profile sits directly after the tapped name', () => {
        Element.prototype.scrollIntoView = vi.fn();
        const { container } = render(<HireList hires={hires} selectedId="Liseth" onSelect={() => {}} detailBelow={<p>PROFILE</p>} />);
        const order = [...container.firstChild.children].map((el) => el.textContent.includes('PROFILE') ? 'PROFILE' : el.textContent.match(/Ana|Liseth|Zoe/)[0]);
        expect(order).toEqual(['Ana', 'Liseth', 'PROFILE', 'Zoe']);
    });
    it('tapping the open name closes it; tapping another opens that one', () => {
        const onSelect = vi.fn();
        render(<HireList hires={hires} selectedId="Liseth" onSelect={onSelect} detailBelow={<p>PROFILE</p>} />);
        fireEvent.click(screen.getByText('Liseth'));
        expect(onSelect).toHaveBeenLastCalledWith(null);
        fireEvent.click(screen.getByText('Zoe'));
        expect(onSelect).toHaveBeenLastCalledWith('Zoe');
    });
    it('computer (side by side): nothing inline, tapping selects as before', () => {
        const onSelect = vi.fn();
        render(<HireList hires={hires} selectedId="Liseth" onSelect={onSelect} />);
        expect(screen.queryByText('PROFILE')).toBeNull();
        fireEvent.click(screen.getByText('Liseth'));
        expect(onSelect).toHaveBeenLastCalledWith('Liseth');
    });
});
