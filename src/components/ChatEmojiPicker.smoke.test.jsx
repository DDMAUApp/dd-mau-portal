// Smoke test — chat emoji picker is one scrolling list (Andrew 2026-12-21:
// "the emojis are not scrollable"). Every group renders in a single
// scroll box; tapping a group name scrolls that box; picking inserts.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import ChatEmojiPicker from './ChatEmojiPicker';

describe('ChatEmojiPicker', () => {
    beforeEach(() => localStorage.clear());

    it('shows every group in one scroll box', () => {
        render(<ChatEmojiPicker onPick={() => {}} onClose={() => {}} />);
        const box = screen.getByTestId('emoji-scroll');
        expect(box.style.overflowY || box.className).toMatch(/auto/);
        const heads = box.querySelectorAll('section h3');
        expect(heads.length).toBeGreaterThanOrEqual(9);
        expect(box.querySelectorAll('section button').length).toBeGreaterThan(300);
    });

    it('tapping a group name scrolls the list to it', () => {
        render(<ChatEmojiPicker onPick={() => {}} onClose={() => {}} />);
        const box = screen.getByTestId('emoji-scroll');
        box.scrollTo = vi.fn();
        fireEvent.click(screen.getByRole('button', { name: '🐶 Animals & nature' }));
        expect(box.scrollTo).toHaveBeenCalled();
    });

    it('picking an emoji calls onPick, saves it as recent, and stays open', () => {
        const onPick = vi.fn(), onClose = vi.fn();
        render(<ChatEmojiPicker onPick={onPick} onClose={onClose} />);
        fireEvent.click(screen.getAllByRole('button', { name: '🍜' })[0]);
        expect(onPick).toHaveBeenCalledWith('🍜');
        expect(onClose).not.toHaveBeenCalled();
        expect(JSON.parse(localStorage.getItem('ddmau:chat:emoji:recent'))).toEqual(['🍜']);
    });

    it('shows a Recent group first when there are recent picks', () => {
        localStorage.setItem('ddmau:chat:emoji:recent', JSON.stringify(['🔥']));
        render(<ChatEmojiPicker onPick={() => {}} onClose={() => {}} />);
        expect(screen.getByTestId('emoji-scroll').querySelector('section h3').textContent).toMatch(/Recent/);
    });
});
