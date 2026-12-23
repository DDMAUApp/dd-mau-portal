// 2026-12-22 — Epson: a job whose TCP CONNECT provably failed never left the
// phone, so it may be re-sent; anything ambiguous is still sent exactly once.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), platform: 'android' }));
vi.mock('../firebase', () => ({ db: {} }));
vi.mock('@capacitor/core', () => ({
    Capacitor: { isNativePlatform: () => true, getPlatform: () => h.platform },
    CapacitorHttp: { get: h.get, post: h.post },
}));
vi.mock('firebase/firestore', () => ({
    doc: vi.fn(), collection: vi.fn(), getDoc: vi.fn(), setDoc: vi.fn(),
    addDoc: vi.fn(() => Promise.resolve()), onSnapshot: vi.fn(), serverTimestamp: vi.fn(),
    query: vi.fn(), orderBy: vi.fn(), limit: vi.fn(), deleteField: vi.fn(),
}));
vi.mock('./audit', () => ({ recordAudit: vi.fn() }));
vi.mock('./labelFormat', () => ({ getLabelFormat: vi.fn(), getLabelFormatFast: vi.fn() }));
vi.mock('./printBridge', () => ({ tryPrintViaBridge: vi.fn(), payloadToBridgeFormat: vi.fn(), warmPrintBridge: vi.fn() }));
vi.mock('./brotherIpp', () => ({ printBrotherDirect: vi.fn() }));

import { sendToPrinter, isDefiniteConnectFailure } from './labelPrinting';

const OK = { status: 200, data: '<response success="true" code=""/>' };
let n = 0;
const printer = () => ({ ip: `10.9.0.${++n}`, port: 80 });   // fresh IP: no probe-fail cache carry-over

beforeEach(() => {
    vi.useFakeTimers();
    h.get.mockReset().mockResolvedValue({ status: 200 });
    h.post.mockReset();
    h.platform = 'android';
});

describe('isDefiniteConnectFailure', () => {
    it('only provable never-sent errors qualify', () => {
        expect(isDefiniteConnectFailure(new Error('failed to connect to /192.168.1.33 (port 80) from /192.168.1.37 (port 55754) after 15000ms'))).toBe(true);
        expect(isDefiniteConnectFailure(new Error('Failed to connect to /192.168.1.36:80'))).toBe(true);
        expect(isDefiniteConnectFailure(new Error('Could not connect to the server.'))).toBe(true);
        expect(isDefiniteConnectFailure(new Error('The request timed out.'))).toBe(false);
        expect(isDefiniteConnectFailure(new Error('The network connection was lost.'))).toBe(false);
        expect(isDefiniteConnectFailure(new Error('Load failed (192.168.1.33)'))).toBe(false);
    });
});

describe('sendToPrinter connect retry', () => {
    it('connect refused while another tablet prints → retried, printed once', async () => {
        h.post.mockRejectedValueOnce(new Error('Failed to connect to /10.9.0.1:80')).mockResolvedValueOnce(OK);
        const p = sendToPrinter(printer(), '<x/>', { copies: 5 });
        await vi.advanceTimersByTimeAsync(5000);
        const r = await p;
        expect(r.ok).toBe(true);
        expect(h.post).toHaveBeenCalledTimes(2);
        // Android: short connect window, full read window
        expect(h.post.mock.calls[0][0].connectTimeout).toBe(5000);
        expect(h.post.mock.calls[0][0].readTimeout).toBeGreaterThan(20000);
    });
    it('ambiguous timeout → NEVER re-sent (double-print rule)', async () => {
        h.post.mockRejectedValue(new Error('The request timed out.'));
        const p = sendToPrinter(printer(), '<x/>', { copies: 3 }).catch((e) => e);
        await vi.advanceTimersByTimeAsync(10000);
        expect(String((await p).message)).toMatch(/timed out/);
        expect(h.post).toHaveBeenCalledTimes(1);
    });
    it('gives up after 5 connect attempts', async () => {
        h.post.mockRejectedValue(new Error('Failed to connect to /10.9.0.3:80'));
        const p = sendToPrinter(printer(), '<x/>', {}).catch((e) => e);
        await vi.advanceTimersByTimeAsync(20000);
        expect(String((await p).message)).toMatch(/Failed to connect/);
        expect(h.post).toHaveBeenCalledTimes(5);
    });
    it('Cancel between connect retries stops it — nothing was ever sent', async () => {
        let cancel = false;
        h.post.mockImplementation(async () => { cancel = true; throw new Error('Failed to connect to /10.9.0.4:80'); });
        const p = sendToPrinter(printer(), '<x/>', { shouldAbort: () => cancel }).catch((e) => e);
        await vi.advanceTimersByTimeAsync(10000);
        expect(String((await p).message)).toBe('cancelled');
        expect(h.post).toHaveBeenCalledTimes(1);
    });
    it('iOS keeps ONE collapsed timeout budget (connect = read)', async () => {
        h.platform = 'ios';
        h.post.mockResolvedValueOnce(OK);
        const p = sendToPrinter(printer(), '<x/>', { copies: 2 });
        await vi.advanceTimersByTimeAsync(100);
        await p;
        const c = h.post.mock.calls[0][0];
        expect(c.connectTimeout).toBe(c.readTimeout);
    });
});
