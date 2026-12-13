import { describe, it, expect } from 'vitest';
import { rolledSauceRequests, planSauceRollover } from './sauces';

describe('sauce daily rollover', () => {
    const reqs = {
        a: { status: 'pending', urgency: 'tomorrow' },
        b: { status: 'made', urgency: 'today' },
        c: { status: 'pending', urgency: 'next' },
    };
    it('reads as-is on the same day (same object)', () => {
        expect(rolledSauceRequests(reqs, '2026-12-12', '2026-12-12')).toBe(reqs);
    });
    it('next day: made dropped, tomorrow → today, others kept', () => {
        const r = rolledSauceRequests(reqs, '2026-12-11', '2026-12-12');
        expect(Object.keys(r).sort()).toEqual(['a', 'c']);
        expect(r.a.urgency).toBe('today');
        expect(r.c.urgency).toBe('next');
    });
    it('plan lists drops/promotes, null when already today', () => {
        expect(planSauceRollover(reqs, '2026-12-11', '2026-12-12')).toEqual({ drop: ['b'], promote: ['a'] });
        expect(planSauceRollover(reqs, '2026-12-12', '2026-12-12')).toBeNull();
    });
});
