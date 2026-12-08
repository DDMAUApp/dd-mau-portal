// Rodrigo 2026-12-08: Toast "Rodrigo Pineros", schedule "Rodrigo Howard Quiroga Piñeros".
import { describe, it, expect, beforeEach } from 'vitest';

const writes = [];
let shifts = [], att = [], cards = [], live = { webster: [], maryland: [] };
const snap = (rows) => ({ size: rows.length, forEach: (f) => rows.forEach((r, i) => f({ id: r.id || 's' + i, data: () => r })), docs: rows.map((r, i) => ({ id: r.id || 's' + i, data: () => r })) });
const q = (name) => ({
    where() { return this; },
    get: async () => snap(name === 'shifts' ? shifts : name === 'attendance' ? att : cards),
    doc: (id) => ({ id, get: async () => ({ exists: !!live[id?.replace('clocked_in_', '')], data: () => ({ entries: live[id.replace('clocked_in_', '')] }) }) }),
});
// attendance.js is CommonJS, so vi.mock can't reach its require(); put the
// fake straight into Node's require cache instead.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const fake = {
    FieldValue: { serverTimestamp: () => 'ts' },
    getFirestore: () => ({
        collection: (n) => q(n),
        batch: () => ({ set: (ref, data) => writes.push(data), commit: async () => {} }),
        getAll: async () => [],
    }),
};
require.cache[require.resolve('firebase-admin/firestore')] = { id: 'fake', loaded: true, exports: fake };
delete require.cache[require.resolve('./attendance.js')];
const { markNoShows } = require('./attendance.js');
beforeEach(() => { writes.length = 0; att = []; cards = []; live = { webster: [], maryland: [] }; });

describe('markNoShows name matching', () => {
    it('Rodrigo worked under his short Toast name → not a no-show', async () => {
        shifts = [{ id: 'a', staffName: 'Rodrigo Howard Quiroga Piñeros', date: '2026-12-08', startTime: '10:00', location: 'maryland', published: true }];
        cards = [{ staffKey: 'rodrigo pineros', employeeName: 'Rodrigo Pineros', sessions: [{ clockIn: 'x' }] }];
        expect(await markNoShows('2026-12-08')).toBe(0);
    });
    it('someone else with a different first name is still a no-show', async () => {
        shifts = [{ id: 'a', staffName: 'Rodrigo Howard Quiroga Piñeros', date: '2026-12-08', startTime: '10:00', location: 'maryland', published: true }];
        cards = [{ staffKey: 'daniel pineros', employeeName: 'Daniel Pineros', sessions: [{ clockIn: 'x' }] }];
        expect(await markNoShows('2026-12-08')).toBe(1);
        expect(writes[0].status).toBe('no_show');
    });
});
