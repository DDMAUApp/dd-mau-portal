import { test, expect } from 'vitest';
import { createRequire } from 'node:module';
import { linkHolds } from '../src/data/staffDocuments.js';
const require = createRequire(import.meta.url);
const { brokenLinks, idNameSignature, holdsIn, alertText } = require('./documentsLinkWatch.js');

const before = [{ id: 7, name: "Ana Ruiz" }, { id: 8, name: "Bo Lee" }, { id: 9, name: "Cy Díaz" }];
const hires = [
    { id: "h1", documentsLink: { staffId: 7, staffName: "Ana Ruiz" } },
    { id: "h2", documentsLink: { staffId: 8, staffName: "Bo Lee" } },
    { id: "h3", documentsLink: { staffId: 9, staffName: "Cy Diaz" } },
    { id: "h4" },
];

test("nothing breaks when only other fields change", () => {
    const after = before.map((p) => ({ ...p, fcmTokens: ["x"] }));
    expect(idNameSignature(before)).toBe(idNameSignature(after));
    expect(brokenLinks(hires, before, after)).toEqual([]);
});

test("accents and spacing don't count as a change", () => {
    expect(holdsIn(hires[2].documentsLink, before)).toBe(true);
});

test("a rename breaks the match and says who it is now", () => {
    const after = [{ id: 7, name: "Ana Ruiz Soto" }, before[1], before[2]];
    expect(brokenLinks(hires, before, after)).toEqual([
        { hireId: "h1", staffId: 7, staffName: "Ana Ruiz", nowName: "Ana Ruiz Soto", reason: "renamed" },
    ]);
});

test("a removal breaks the match", () => {
    const after = [before[0], before[2]];
    expect(brokenLinks(hires, before, after)).toEqual([
        { hireId: "h2", staffId: 8, staffName: "Bo Lee", nowName: null, reason: "removed" },
    ]);
});

test("an id reused for someone new breaks the match", () => {
    const after = [before[0], before[2], { id: 8, name: "New Person" }];
    expect(brokenLinks(hires, before, after)[0]).toMatchObject({ hireId: "h2", reason: "renamed", nowName: "New Person" });
});

test("a match that was already broken doesn't alert again", () => {
    const after = [before[0], before[2]];
    expect(brokenLinks(hires, after, after)).toEqual([]);
});

test("alert text names the person in both languages", () => {
    const b = { staffName: "Bo Lee", nowName: null, reason: "removed" };
    expect(alertText(b, false).body).toContain("Bo Lee");
    expect(alertText(b, true).body).toContain("Bo Lee");
});

test("server and app agree on when a match holds", () => {
    const cases = [
        [{ staffId: 7, staffName: "Ana Ruiz" }, { id: 7, name: "ana  ruiz" }],
        [{ staffId: 7, staffName: "Ana Ruiz" }, { id: 7, name: "Ana Ruíz" }],
        [{ staffId: 7, staffName: "Ana Ruiz" }, { id: 8, name: "Ana Ruiz" }],
        [{ staffId: "7", staffName: "Ana Ruiz" }, { id: 7, name: "Ana Ruiz" }],
        [{ staffId: 7, staffName: "Ana Ruiz" }, { id: 7, name: "Ana" }],
    ];
    for (const [link, staff] of cases) {
        expect(holdsIn(link, [staff])).toBe(linkHolds({ documentsLink: link }, staff));
    }
});
