import { describe, it, expect } from 'vitest';
import { mergeServerMessages } from './chatThreadHelpers';

describe('mergeServerMessages (Myia 2026-12-09: stale cached thread)', () => {
    it('server list replaces the stale cached copy', () => {
        const cached = [{ id: 'a' }, { id: 'b' }];
        const server = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }];
        expect(mergeServerMessages(server, cached).map((m) => m.id)).toEqual(['a', 'b', 'c', 'd']);
    });
    it('keeps a message still sending from this phone', () => {
        const cur = [{ id: 'a' }, { id: 'mine', _pending: true }];
        expect(mergeServerMessages([{ id: 'a' }, { id: 'x' }], cur).map((m) => m.id)).toEqual(['a', 'x', 'mine']);
    });
    it('a sent message the server already has is not doubled', () => {
        const cur = [{ id: 'mine', _pending: true }];
        expect(mergeServerMessages([{ id: 'mine' }], cur)).toEqual([{ id: 'mine' }]);
    });
});

import { firstUnreadMessageId, countNewAfter } from './chatThreadHelpers';
describe('New messages line + ↓ N new (2026-12-09)', () => {
    const t = (s) => ({ seconds: s });
    const msgs = [
        { id: 'a', senderName: 'Laura', createdAt: t(100) },
        { id: 'b', senderName: 'Me', createdAt: t(200) },
        { id: 'c', senderName: 'Myia', createdAt: t(300) },
        { id: 'd', senderName: 'Laura', createdAt: t(400) },
    ];
    it('line goes above the first message from someone else after my read marker', () => {
        expect(firstUnreadMessageId(msgs, 150 * 1000, 'Me')).toBe('c');
        expect(firstUnreadMessageId(msgs, 400 * 1000, 'Me')).toBeNull();
        expect(firstUnreadMessageId(msgs, 0, 'Me')).toBeNull();
    });
    it('my own messages never start the line', () => {
        expect(firstUnreadMessageId([{ id: 'x', senderName: 'Me', createdAt: t(999) }], 1000, 'Me')).toBeNull();
    });
    it('counts others\' messages below where I scrolled up', () => {
        expect(countNewAfter(msgs, 'a', 'Me')).toBe(2);
        expect(countNewAfter(msgs, 'd', 'Me')).toBe(0);
        expect(countNewAfter(msgs, null, 'Me')).toBe(0);
        expect(countNewAfter(msgs, 'gone', 'Me')).toBe(3);
    });
});
