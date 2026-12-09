import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chatPushGrouping } = require('./pushGrouping.js');

describe('chatPushGrouping (Andrew 2026-12-09: every chat message its own banner)', () => {
    it('two messages in the same chat never share a collapse id', () => {
        const a = chatPushGrouping({ type: 'chat_message', chatId: 'foh', tag: 'chat:foh:Laura' }, 'n1');
        const b = chatPushGrouping({ type: 'chat_message', chatId: 'foh', tag: 'chat:foh:Laura' }, 'n2');
        expect(a.collapseId).not.toBe(b.collapseId);
        expect(a.threadId).toBe('chat:foh');
        expect(b.threadId).toBe('chat:foh');
    });
    it('mentions and replies too', () => {
        expect(chatPushGrouping({ type: 'chat_mention', chatId: 'x' }, 'n9')).toEqual({ collapseId: 'n9', threadId: 'chat:x' });
        expect(chatPushGrouping({ type: 'chat_reply' }, 'n8')).toEqual({ collapseId: 'n8' });
    });
    it('non-chat pushes keep the old tag behavior', () => {
        expect(chatPushGrouping({ type: 'sauce_urgent', tag: 't' }, 'n1')).toEqual({});
        expect(chatPushGrouping(null, 'n1')).toEqual({});
    });
});
