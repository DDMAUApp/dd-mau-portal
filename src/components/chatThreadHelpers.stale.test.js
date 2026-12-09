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
