import { test, expect } from "vitest";
import { createRequire } from "module";
const require = createRequire(import.meta.url);
const { mirrorPins, withPrivatePins, stripListPins, makeMirrorStaffPins } = require("./staffPins.js");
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

test("stripListPins removes only PINs the private copy holds exactly", () => {
    const list = [{ id: 1, name: "A", pin: "1111", role: "FOH" }, { id: 2, name: "B", pin: "2222" }, { id: 3, name: "C" }, { id: 4, name: "D", pin: "" }];
    const { list: out, stripped } = stripListPins(list, { 1: "1111", 2: "9999", 3: "3333" });
    assert.strictEqual(stripped, 1);
    assert.deepStrictEqual(out[0], { id: 1, name: "A", role: "FOH" });
    assert.strictEqual(out[1].pin, "2222"); // private copy differs → keep
    assert.deepStrictEqual(out[2], { id: 3, name: "C" });
    assert.strictEqual(out[3].pin, "");
});

// Minimal Firestore fake for the trigger.
function fakeDb(docs) {
    const writes = [];
    const db = {
        doc: (path) => ({ path }),
        runTransaction: async (fn) => fn({
            get: async (ref) => ({ exists: ref.path in docs, data: () => docs[ref.path] }),
            set: (ref, val) => { writes.push([ref.path, val]); docs[ref.path] = val; },
        }),
    };
    return { db, writes, docs };
}
const runTrigger = async (docs) => {
    const f = fakeDb(docs);
    const logger = { info() {}, warn() {} };
    let handler;
    makeMirrorStaffPins({ onDocumentWritten: (_o, h) => { handler = h; return h; }, db: f.db, FieldValue: { serverTimestamp: () => "ts" }, logger });
    await handler({ data: { after: { exists: true, data: () => docs["config/staff"] } } });
    return f;
};

test("trigger, switch off: mirrors, never touches the roster", async () => {
    const { writes, docs } = await runTrigger({ "config/staff": { list: roster(3), rev: 7 } });
    assert.deepStrictEqual(writes.map((w) => w[0]), ["staff_secure/pins"]);
    assert.strictEqual(docs["config/staff"].list[0].pin, "1000");
});

test("trigger, switch on: copies then strips, bumps rev; second run is a no-op", async () => {
    const start = { "config/staff": { list: roster(3), rev: 7 }, "staff_secure/pin_settings": { stripList: true } };
    const f = await runTrigger(start);
    assert.deepStrictEqual(f.writes.map((w) => w[0]), ["staff_secure/pins", "config/staff"]);
    assert.deepStrictEqual(f.docs["staff_secure/pins"].pins, { 1: "1000", 2: "1001", 3: "1002" });
    assert.strictEqual(f.docs["config/staff"].rev, 8);
    assert.strictEqual(f.docs["config/staff"].list.some((s) => "pin" in s), false);
    // the strip write fires the trigger again → nothing left to do
    const again = await runTrigger(f.docs);
    assert.strictEqual(again.writes.length, 0);
});

test("trigger, switch on: a PIN changed in Admin is copied, then stripped", async () => {
    const list = roster(3).map((s) => (s.id === 2 ? { ...s, pin: "5555" } : { id: s.id, name: s.name }));
    const f = await runTrigger({ "config/staff": { list, rev: 9 }, "staff_secure/pins": { pins: { 1: "1000", 2: "1001", 3: "1002" } }, "staff_secure/pin_settings": { stripList: true } });
    assert.deepStrictEqual(f.docs["staff_secure/pins"].pins, { 1: "1000", 2: "5555", 3: "1002" });
    assert.strictEqual(f.docs["config/staff"].list.some((s) => "pin" in s), false);
});

test("trigger: empty roster does nothing", async () => {
    const f = await runTrigger({ "config/staff": { list: [], rev: 1 }, "staff_secure/pins": { pins: { 1: "1000" } }, "staff_secure/pin_settings": { stripList: true } });
    assert.strictEqual(f.writes.length, 0);
});
