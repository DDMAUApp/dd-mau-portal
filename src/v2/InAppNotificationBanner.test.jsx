import { describe, it, expect } from 'vitest';
import { pickNewBanners, FRESH_MS } from './InAppNotificationBanner';

const now = 1_800_000_000_000;
const ts = (ms) => ({ toMillis: () => ms });

describe('pickNewBanners', () => {
    it('pops new unread fresh items; skips seen, read, old backlog and the open chat', () => {
        const list = [
            { id: 'a', type: 'chat_message', chatId: 'c1', createdAt: ts(now - 1000) },
            { id: 'b', type: 'chat_message', chatId: 'open', createdAt: ts(now - 1000) },
            { id: 'c', type: 'shift_published', createdAt: ts(now - FRESH_MS - 1) },
            { id: 'd', type: 'pto_approved', read: true, createdAt: ts(now) },
            { id: 'e', type: 'task_assigned', createdAt: null },
            { id: 'f', type: 'chat_message', createdAt: ts(now) },
        ];
        const out = pickNewBanners(list, new Set(['f']), now, 'open');
        expect(out.map((n) => n.id)).toEqual(['a', 'e']);
    });
});

import { render, screen, fireEvent, act } from '@testing-library/react';
import { vi } from 'vitest';
vi.mock('./AppDataContext', () => ({ useAppData: () => globalThis.__appData }));
vi.mock('../firebase', () => ({ db: {} }));
vi.mock('firebase/firestore', () => ({ doc: () => ({}), updateDoc: () => Promise.resolve() }));
vi.mock('../data/firestoreRevive', () => ({ watchdogWrite: (p) => Promise.resolve(p) }));
import InAppNotificationBanner from './InAppNotificationBanner';

describe('InAppNotificationBanner', () => {
    it('pops a new chat message; tap opens the chat; swipe up dismisses', async () => {
        vi.useFakeTimers();
        const onNavigate = vi.fn();
        globalThis.__appData = { notifications: [] };
        const { rerender } = render(<InAppNotificationBanner onNavigate={onNavigate} />);
        globalThis.__appData = { notifications: [{ id: 'n1', type: 'chat_message', chatId: 'c9', title: 'Julie', body: 'hi', createdAt: null }] };
        rerender(<InAppNotificationBanner onNavigate={onNavigate} />);
        expect(screen.getByText('hi')).toBeTruthy();
        fireEvent.click(screen.getByText('hi'));
        expect(onNavigate).toHaveBeenCalledWith('chat:c9');
        // second message → swipe up
        globalThis.__appData = { notifications: [{ id: 'n2', type: 'chat_message', chatId: 'c9', title: 'Julie', body: 'you there?', createdAt: null }, ...globalThis.__appData.notifications] };
        rerender(<InAppNotificationBanner onNavigate={onNavigate} />);
        const box = screen.getByRole('status');
        fireEvent.touchStart(box, { touches: [{ clientY: 100 }] });
        fireEvent.touchMove(box, { touches: [{ clientY: 40 }] });
        fireEvent.touchEnd(box);
        act(() => { vi.advanceTimersByTime(300); });
        expect(screen.queryByText('you there?')).toBeNull();
        expect(onNavigate).toHaveBeenCalledTimes(1);
        vi.useRealTimers();
    });
});
