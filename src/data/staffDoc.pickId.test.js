import { describe, it, expect } from 'vitest';
import { pickStaffId } from './staffDoc';

const L = (...ids) => ids.map((id) => ({ id, name: 'p' + id }));

describe('pickStaffId', () => {
    it('goes above the current roster', () => {
        expect(pickStaffId(L(1, 2, 40, 1029), 0)).toBe(1030);
    });
    it('never reuses the id of a removed top-id person (high-water)', () => {
        // 1030 was handed out then deleted: roster max is back to 1029.
        expect(pickStaffId(L(1, 1029), 1030)).toBe(1031);
    });
    it('restore keeps the original id when nobody holds it', () => {
        expect(pickStaffId(L(1, 1029), 1030, 1015)).toBe(1015);
    });
    it('restore gets a fresh id when the original is taken', () => {
        expect(pickStaffId(L(1, 1015, 1029), 1030, 1015)).toBe(1031);
    });
    it('ignores junk preferred ids and missing high-water', () => {
        expect(pickStaffId(L(5), undefined, 'x')).toBe(6);
        expect(pickStaffId(L(5), null, 0)).toBe(6);
        expect(pickStaffId([], 0)).toBe(1);
    });
});

import { highWaterAfter } from './staffDoc.js';
describe('highWaterAfter', () => {
    it('keeps the stored mark when the roster is lower (someone removed)', () => {
        expect(highWaterAfter([{ id: 5 }, { id: 7 }], 1029)).toBe(1029);
    });
    it('rises to the highest roster id', () => {
        expect(highWaterAfter([{ id: 5 }, { id: 1030 }], 1029)).toBe(1030);
    });
    it('ignores missing/odd ids and a missing mark', () => {
        expect(highWaterAfter([{ id: 'x' }, {}, null, { id: '12' }], undefined)).toBe(12);
    });
});
