import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { matchesAudienceFilter, AUDIENCE_AUTO_KEYS as CLIENT_KEYS } from '../src/data/chat.js';
const require = createRequire(import.meta.url);
const { matchesAudience, planAudienceAdds, membershipSignature, AUDIENCE_AUTO_KEYS } = require('./chatAudience.js');

const roster = [
    { id: 40, name: 'Andrew Shih', role: 'Owner', location: 'both' },
    { id: 1, name: 'Fui jun Mok', role: 'FOH', location: 'webster', scheduleSide: 'foh' },
    { id: 2, name: 'New Hire', role: 'Server', location: 'maryland' },
    { id: 3, name: 'Cook A', role: 'Line Cook', location: 'webster' },
    { id: 4, name: 'Both Prep', role: 'Prep', location: 'both', scheduleSide: 'boh' },
    { id: 5, name: 'Gone', role: 'FOH', location: 'webster', active: false },
    { id: 6, name: 'Shift Mgr', role: 'Manager', location: 'maryland', scheduleSide: 'foh' },
];

describe('server audience rule = app rule', () => {
    it('same keys', () => expect(AUDIENCE_AUTO_KEYS).toEqual(CLIENT_KEYS));
    it('same answer for every person × key', () => {
        for (const s of roster) for (const k of CLIENT_KEYS) expect(matchesAudience(s, k)).toBe(matchesAudienceFilter(s, k));
    });
});

describe('planAudienceAdds', () => {
    const chats = [
        { id: 'web-foh', type: 'group', autoAudience: 'foh-webster', members: ['Andrew Shih'] },
        { id: 'md-foh', type: 'group', autoAudience: 'foh-maryland', members: ['New Hire', 'Shift Mgr'] },
        { id: 'channel_announcements', type: 'channel', channelKey: 'announcements', members: ['Andrew Shih'] },
        { id: 'deleted', type: 'group', autoAudience: 'all', members: [], deletedAt: 1 },
        { id: 'handpicked', type: 'group', members: [] },
        { id: 'dm', type: 'dm', members: ['a', 'b'] },
    ];
    const plan = Object.fromEntries(planAudienceAdds(chats, roster).map((p) => [p.id, p.add]));
    it('adds missing FOH Webster staff (never inactive people)', () => expect(plan['web-foh']).toEqual(['Fui jun Mok']));
    it('complete groups are left alone', () => expect(plan['md-foh']).toBeUndefined());
    it('Announcements gets everyone active', () => expect(plan.channel_announcements).toEqual(['Fui jun Mok', 'New Hire', 'Cook A', 'Both Prep', 'Shift Mgr']));
    it('deleted, hand-picked groups and DMs are untouched', () => {
        expect(plan.deleted).toBeUndefined(); expect(plan.handpicked).toBeUndefined(); expect(plan.dm).toBeUndefined();
    });
    it('sign-in stamps / tokens do not change the signature; a role change does', () => {
        const a = membershipSignature(roster);
        expect(membershipSignature(roster.map((s) => ({ ...s, lastSignInAt: 5, fcmTokens: [{ token: 'x' }] })))).toBe(a);
        expect(membershipSignature(roster.map((s) => (s.id === 3 ? { ...s, role: 'Server' } : s)))).not.toBe(a);
    });
});
