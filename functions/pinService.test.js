import { describe, it, expect } from "vitest";
import { createRequire } from "module";
const require = createRequire(import.meta.url);
const { signTicket, verifyTicket, pickPin, matchPin, lockMsFor, canViewOnboarding } = require("./pinService.js");

const KEY = Buffer.alloc(32, 7);

describe("passes", () => {
    it("round-trips a valid pass", () => {
        const t = signTicket(KEY, { sid: 40, iat: 1, exp: Date.now() + 1000 });
        expect(verifyTicket(KEY, t).sid).toBe(40);
    });
    it("rejects expired, tampered, wrong-key and junk passes", () => {
        const t = signTicket(KEY, { sid: 12, iat: 1, exp: Date.now() + 1000 });
        expect(verifyTicket(KEY, signTicket(KEY, { sid: 12, iat: 1, exp: Date.now() - 1 }))).toBeNull();
        const [body, mac] = t.split(".");
        const forged = Buffer.from(JSON.stringify({ sid: 40, iat: 1, exp: Date.now() + 1000 })).toString("base64url");
        expect(verifyTicket(KEY, `${forged}.${mac}`)).toBeNull();
        expect(verifyTicket(Buffer.alloc(32, 8), t)).toBeNull();
        for (const junk of [null, "", "abc", ".", `${body}.`, "x".repeat(700)]) expect(verifyTicket(KEY, junk)).toBeNull();
    });
});

describe("pickPin", () => {
    it("keeps a free preferred PIN, replaces a taken or invalid one", () => {
        const used = new Set(["1234", "5555"]);
        expect(pickPin(used, "4321")).toEqual({ pin: "4321", changed: false });
        const r = pickPin(used, "1234");
        expect(r.changed).toBe(true);
        expect(used.has(r.pin)).toBe(false);
        expect(/^\d{4}$/.test(r.pin)).toBe(true);
        expect(pickPin(used, "12a4").changed).toBe(true);
    });
    it("never returns a used PIN even with an unlucky random source", () => {
        let i = 0; const seq = [0, 0, 0.5]; // 1000, 1000, 5500
        const r = pickPin(new Set(["1000"]), null, () => seq[i++]);
        expect(r.pin).toBe("5500");
    });
});

describe("matchPin / lockMsFor / canViewOnboarding", () => {
    const list = [{ id: 1, name: "A", pin: "1111" }, { id: 2, name: "B", pin: " 1111 " }, { id: 3, name: "C", pin: 2222 }, { id: "x", name: "D", pin: "3333" }];
    it("matches normalized PINs and skips bad ids", () => {
        expect(matchPin(list, "1111").map((s) => s.id)).toEqual([1, 2]);
        expect(matchPin(list, "2222").map((s) => s.id)).toEqual([3]);
        expect(matchPin(list, "3333")).toEqual([]);
        expect(matchPin(list, "111")).toEqual([]);
    });
    it("lock tiers", () => {
        expect(lockMsFor(4)).toBe(0); expect(lockMsFor(5)).toBe(30000);
        expect(lockMsFor(10)).toBe(300000); expect(lockMsFor(16)).toBe(1800000);
    });
    it("onboarding access mirrors the app rule", () => {
        expect(canViewOnboarding({ id: 40 })).toBe(true);
        expect(canViewOnboarding({ id: 40, canViewOnboarding: false })).toBe(false);
        expect(canViewOnboarding({ id: 7, canViewOnboarding: true })).toBe(true);
        expect(canViewOnboarding({ id: 7 })).toBe(false);
    });
});
