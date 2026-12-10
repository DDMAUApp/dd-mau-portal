import { test, expect } from "vitest";
import { createRequire } from "module";
const require = createRequire(import.meta.url);
const { mirrorPins, withPrivatePins } = require("./staffPins.js");
const assert = { deepStrictEqual: (a, b) => expect(a).toEqual(b), strictEqual: (a, b) => expect(a).toBe(b) };

const roster = (n) => Array.from({ length: n }, (_, i) => ({ id: i + 1, name: `P${i + 1}`, pin: String(1000 + i) }));

test("first mirror copies every valid PIN", () => {
    const r = mirrorPins([...roster(3), { id: 9, name: "NoPin", pin: "" }, { id: "x", pin: "1111" }, null], {});
    assert.deepStrictEqual(r.pins, { 1: "1000", 2: "1001", 3: "1002" });
    assert.strictEqual(r.changed, true);
});

test("unchanged roster is not a change", () => {
    const first = mirrorPins(roster(3), {}).pins;
    assert.strictEqual(mirrorPins(roster(3), first).changed, false);
});

test("PIN change is picked up; string/number/space PINs normalized", () => {
    const prev = mirrorPins(roster(2), {}).pins;
    const r = mirrorPins([{ id: 1, pin: 4321 }, { id: "2", pin: " 1001 " }], prev);
    assert.deepStrictEqual(r.pins, { 1: "4321", 2: "1001" });
    assert.strictEqual(r.changed, true);
});

test("stage C: PIN missing from list keeps the private one", () => {
    const prev = mirrorPins(roster(3), {}).pins;
    const r = mirrorPins(roster(3).map(({ pin, ...s }) => s), prev);
    assert.deepStrictEqual(r.pins, prev);
    assert.strictEqual(r.changed, false);
    assert.strictEqual(r.stats.kept, 3);
});

test("one person removed from roster is dropped", () => {
    const prev = mirrorPins(roster(4), {}).pins;
    const r = mirrorPins(roster(3), prev);
    assert.strictEqual(r.pins["4"], undefined);
    assert.strictEqual(r.stats.dropped, 1);
});

test("truncated list (many missing at once) holds their PINs", () => {
    const prev = mirrorPins(roster(20), {}).pins;
    const r = mirrorPins(roster(3), prev);
    assert.strictEqual(Object.keys(r.pins).length, 20);
    assert.strictEqual(r.stats.held, 17);
    assert.strictEqual(r.changed, false);
});

test("withPrivatePins: the list's own PIN wins (newest write); private fills gaps", () => {
    const out = withPrivatePins([{ id: 1, name: "A", pin: "1111" }, { id: 2, name: "B", pin: " 2222 " }, { id: 3, name: "C" }, { id: 4, name: "D", pin: "" }], { 1: "9999", 3: "3333", 4: "4444" });
    assert.deepStrictEqual(out.map((s) => s.pin), ["1111", "2222", "3333", "4444"]);
});
