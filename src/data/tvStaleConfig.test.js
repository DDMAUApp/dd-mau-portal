import { describe, it, expect } from 'vitest';
import { tvConfigIsStale, mayReloadForStale, STALE_RELOAD_GAP_MS } from './tvStaleConfig';

describe('tvConfigIsStale', () => {
    it('newer published version on the server = stale (the webster-photos v48 case)', () => {
        expect(tvConfigIsStale({ publishedVersion: 47 }, { publishedVersion: 48 })).toBe(true);
    });
    it('same or older version is never stale (no reload loops)', () => {
        expect(tvConfigIsStale({ publishedVersion: 48 }, { publishedVersion: 48 })).toBe(false);
        expect(tvConfigIsStale({ publishedVersion: 49 }, { publishedVersion: 48 })).toBe(false);
    });
    it('falls back to publish / update times for unversioned docs', () => {
        expect(tvConfigIsStale({ updatedAt: '2026-07-01T00:00:00Z' }, { updatedAt: '2026-09-28T00:00:00Z' })).toBe(true);
        expect(tvConfigIsStale({ updatedAt: '2026-09-28T00:00:00Z' }, { updatedAt: '2026-09-28T00:00:00Z' })).toBe(false);
        expect(tvConfigIsStale({ updatedAt: { seconds: 2000000000 } }, { updatedAt: '2026-09-28T00:00:00Z' })).toBe(false);
    });
    it('no server doc = nothing to do; nothing on screen yet = take the server copy', () => {
        expect(tvConfigIsStale({ publishedVersion: 3 }, null)).toBe(false);
        expect(tvConfigIsStale(null, { publishedVersion: 1 })).toBe(true);
    });
});

describe('mayReloadForStale', () => {
    it('allows one reload per 20 minutes', () => {
        const now = 1_000_000_000;
        expect(mayReloadForStale(null, now)).toBe(true);
        expect(mayReloadForStale(now - 60_000, now)).toBe(false);
        expect(mayReloadForStale(now - STALE_RELOAD_GAP_MS, now)).toBe(true);
    });
});

describe('outage recovery helpers', () => {
    it('serverWantsReload: only a newer press, never before baseline', async () => {
        const { serverWantsReload } = await import('./tvStaleConfig');
        const ts = (sec, ms = 0) => ({ toMillis: () => sec * 1000 + ms });
        expect(serverWantsReload(undefined, ts(100))).toBe(false);
        expect(serverWantsReload(100000, ts(100, 456))).toBe(false); // same second, fractional ms
        expect(serverWantsReload(100000, ts(101))).toBe(true);
        expect(serverWantsReload(0, null)).toBe(false);
        expect(serverWantsReload(0, { seconds: 5 })).toBe(true);
    });
    it('sixedDiffers', async () => {
        const { sixedDiffers } = await import('./tvStaleConfig');
        expect(sixedDiffers(new Set(['a', 'b']), new Set(['b', 'a']))).toBe(false);
        expect(sixedDiffers(new Set(['a']), new Set(['a', 'b']))).toBe(true);
        expect(sixedDiffers(null, new Set())).toBe(false);
        expect(sixedDiffers(null, new Set(['x']))).toBe(true);
    });
});

describe('outageProbeStep', () => {
    it('reloads once on the first good probe after an outage, rate-limited', async () => {
        const { outageProbeStep, OUTAGE_RELOAD_GAP_MS } = await import('./tvStaleConfig');
        let st = { fails: 0, lastReloadAt: 0 };
        let r = outageProbeStep(st, true, 1000); expect(r.reload).toBe(false); st = r.state;
        r = outageProbeStep(st, false, 2000); st = r.state;           // one blip
        r = outageProbeStep(st, true, 3000); expect(r.reload).toBe(false); st = r.state;
        r = outageProbeStep(st, false, 4000); st = r.state;
        r = outageProbeStep(st, false, 5000); st = r.state;           // real outage
        r = outageProbeStep(st, true, 6000); expect(r.reload).toBe(true); st = r.state;
        r = outageProbeStep(st, false, 7000); st = r.state;
        r = outageProbeStep(st, false, 8000); st = r.state;
        r = outageProbeStep(st, true, 9000); expect(r.reload).toBe(false); st = r.state; // too soon
        r = outageProbeStep(st, false, 10000); st = r.state;
        r = outageProbeStep(st, false, 11000); st = r.state;
        r = outageProbeStep(st, true, 6000 + OUTAGE_RELOAD_GAP_MS); expect(r.reload).toBe(true);
    });
});
