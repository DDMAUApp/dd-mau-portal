// Payroll through the server (2026-12-29).
//
// payrollUnlock      — an owner's sign-in pass (pinService.js) + the payroll
//                      password → a payroll pass the app keeps in memory only.
// payrollSetPassword — first password, or change it (needs the current one).
// payrollData        — every payroll read and save, with a payroll pass.
//
// Pay math stays in the app (src/data/payroll/*); this only guards and stores.
// Data stays in the same documents as before, same shapes.
//
// Never log or audit passwords, names on a payroll, rates or pay.

const crypto = require("crypto");
const { signTicket, verifyTicket, lockMsFor } = require("./pinService");

const OWNER_IDS = [40, 41];
const PASS_HOURS = 12;            // long enough to never expire mid-payroll
const MIN_NEW_PASSWORD = 8;
const AUTH_DOC = "staff_secure/payroll_auth";
const SYNC_DOC = "staff_secure/payroll_sync";
const META_DOC = "config/payroll_meta";
const ROSTER_DOC = "config/payroll_roster";
const QUEUE_DOC = "config/payroll_queued_adds";
const RUNS = "payroll_runs";
const NOTES = "payroll_notes";
const MAX_DOC_CHARS = 900_000;    // Firestore's limit is 1 MiB per document
const MAX_NOTE = 2000;

function safeEqual(a, b) {
    const x = Buffer.from(String(a)), y = Buffer.from(String(b));
    return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function scryptHash(password, salt) {
    return crypto.scryptSync(String(password), String(salt), 32).toString("hex");
}
// The password set in the app before this service: hex SHA-256 of "salt:password".
function legacyHash(password, salt) {
    return crypto.createHash("sha256").update(`${salt}:${password}`).digest("hex");
}
// Which password doc counts: the server's own once it exists, else the old one.
function readSecret(auth, meta) {
    if (auth && auth.hash && auth.salt) return { kind: "scrypt", hash: auth.hash, salt: auth.salt };
    if (meta && meta.passwordHash && meta.passwordSalt) return { kind: "legacy", hash: meta.passwordHash, salt: meta.passwordSalt };
    return null;
}
function checkPassword(secret, password) {
    const got = secret.kind === "scrypt" ? scryptHash(password, secret.salt) : legacyHash(password, secret.salt);
    return safeEqual(got, secret.hash);
}
// Goes in the payroll pass, so changing the password ends every open pass.
function secretVersion(secret) {
    return crypto.createHash("sha256").update(`v|${secret.hash}`).digest("hex").slice(0, 16);
}

// Firestore times → { __ms } so they survive the trip; the app turns them back.
function toWire(v) {
    if (v === null || typeof v !== "object") return v;
    if (typeof v.toMillis === "function") return { __ms: v.toMillis() };
    if (Array.isArray(v)) return v.map(toWire);
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, toWire(x)]));
}
const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
function rosterProblem(r) {
    if (!isObj(r)) return "not_an_object";
    for (const loc of ["WG", "MH"]) {
        if (!isObj(r[loc]) || !isObj(r[loc].people) || !Array.isArray(r[loc].salary)) return `bad_${loc}`;
    }
    return null;
}
function rosterCount(r) {
    return ["WG", "MH"].reduce((n, l) => n + Object.keys(r?.[l]?.people || {}).length + Object.keys(r?.[l]?.archived || {}).length, 0);
}

function makePayrollService({ onCall, HttpsError, db, FieldValue, logger, readPass, ticketKey }) {
    const bad = (m) => new HttpsError("invalid-argument", m);

    function audit(kind, extra) {
        return db.collection("auth_events").add({ kind, ...extra, at: FieldValue.serverTimestamp() })
            .catch((e) => logger.warn("auth_events write failed", e?.message));
    }
    async function secretNow() {
        const [a, m] = await Promise.all([db.doc(AUTH_DOC).get(), db.doc(META_DOC).get()]);
        return readSecret(a.exists ? a.data() : null, m.exists ? m.data() : null);
    }
    async function owner(request) {
        const { me } = await readPass(request);     // throws unauthenticated / no_pass
        if (!OWNER_IDS.includes(Number(me.id))) throw new HttpsError("permission-denied", "owners_only");
        return { sid: Number(me.id), name: String(me.name || "") };
    }
    // Counts the try BEFORE checking it, in a transaction, so many guesses sent
    // at once can't slip past the limit. A right password clears the count.
    async function takeTry(sid) {
        const ref = db.doc(`auth_fails/payroll_${sid}`);
        return db.runTransaction(async (tx) => {
            const s = await tx.get(ref);
            const d = s.exists ? s.data() : {};
            const until = d.lockedUntil || 0;
            if (until > Date.now()) return { lockedMs: until - Date.now() };
            const fails = (d.fails || 0) + 1;
            const ms = lockMsFor(fails);
            tx.set(ref, { fails, lockedUntil: ms ? Date.now() + ms : 0, at: FieldValue.serverTimestamp() }, { merge: true });
            return { lockedMs: 0, nextLockMs: ms };
        });
    }
    const clearTries = (sid) => db.doc(`auth_fails/payroll_${sid}`)
        .set({ fails: 0, lockedUntil: 0, at: FieldValue.serverTimestamp() }, { merge: true });

    async function tryPassword(who, secret, password) {
        const t = await takeTry(who.sid);
        if (t.lockedMs > 0) return { ok: false, reason: "locked", lockedMs: t.lockedMs };
        if (!checkPassword(secret, password)) {
            audit("payroll_fail", { staffId: who.sid });
            return t.nextLockMs
                ? { ok: false, reason: "locked", lockedMs: t.nextLockMs }
                : { ok: false, reason: "wrong_password" };
        }
        await clearTries(who.sid);
        return { ok: true };
    }
    async function makePass(who, secret) {
        const now = Date.now();
        return signTicket(await ticketKey(), {
            sid: who.sid, n: who.name.slice(0, 80), scope: "payroll", pv: secretVersion(secret),
            jti: crypto.randomBytes(6).toString("hex"), iat: now, exp: now + PASS_HOURS * 3_600_000,
        });
    }
    function passwordArg(v) {
        if (typeof v !== "string" || !v || v.length > 200) throw bad("password");
        return v;
    }

    // In: { ticket, password? }  No password = just "is one set?".
    const unlock = async (request) => {
        const who = await owner(request);
        const secret = await secretNow();
        if (!secret) return { ok: false, reason: "not_set" };
        if (request.data?.password == null) return { ok: false, reason: "need_password" };
        const r = await tryPassword(who, secret, passwordArg(request.data.password));
        if (!r.ok) return r;
        audit("payroll_open", { staffId: who.sid });
        return { ok: true, pass: await makePass(who, secret) };
    };

    // In: { ticket, newPassword, currentPassword? }
    const setPassword = async (request) => {
        const who = await owner(request);
        const next = passwordArg(request.data?.newPassword);
        if (next.length < MIN_NEW_PASSWORD) throw bad("too_short");
        const secret = await secretNow();
        if (secret) {
            const r = await tryPassword(who, secret, passwordArg(request.data?.currentPassword));
            if (!r.ok) return r;
        }
        const salt = crypto.randomBytes(16).toString("hex");
        const rec = { hash: scryptHash(next, salt), salt };
        await db.doc(AUTH_DOC).set({ ...rec, updatedAt: FieldValue.serverTimestamp(), updatedBy: who.sid });
        audit("payroll_password_set", { staffId: who.sid, first: !secret });
        return { ok: true, pass: await makePass(who, { kind: "scrypt", ...rec }) };
    };

    async function readPayrollPass(request) {
        const p = verifyTicket(await ticketKey(), request.data?.pass);
        if (!p || p.scope !== "payroll" || !OWNER_IDS.includes(Number(p.sid))) throw new HttpsError("unauthenticated", "payroll_locked");
        const secret = await secretNow();
        if (!secret || !safeEqual(secretVersion(secret), p.pv)) throw new HttpsError("unauthenticated", "payroll_locked");
        return p;
    }

    // Whole-document saves carry the app's save number. If a slow older save
    // arrives after a newer one from the same open payroll, it is ignored.
    async function saveWhole(path, slot, p, seq, build) {
        const n = Number(seq);
        if (!Number.isInteger(n) || n < 1) throw bad("seq");
        return db.runTransaction(async (tx) => {
            const ref = db.doc(path), sref = db.doc(SYNC_DOC);
            const [cur, sync] = await Promise.all([tx.get(ref), tx.get(sref)]);
            const last = (sync.exists ? sync.data() : {})[slot];
            if (last && last.jti === p.jti && last.seq >= n) return { ok: true, stale: true };
            tx.set(ref, build(cur.exists ? cur.data() : null));
            tx.set(sref, { [slot]: { jti: p.jti, seq: n } }, { merge: true });
            return { ok: true };
        });
    }
    const fits = (v) => { if (JSON.stringify(v).length > MAX_DOC_CHARS) throw bad("too_big"); return v; };
    async function listNotes() {
        const s = await db.collection(NOTES).orderBy("createdAt", "desc").limit(200).get();
        return { notes: s.docs.map((d) => ({ id: d.id, ...toWire(d.data()) })) };
    }
    function noteRef(id) {
        if (typeof id !== "string" || !/^[A-Za-z0-9_-]{4,60}$/.test(id)) throw bad("note id");
        return db.collection(NOTES).doc(id);
    }

    const OPS = {
        "roster.get": async () => {
            const [r, m] = await Promise.all([db.doc(ROSTER_DOC).get(), db.doc(META_DOC).get()]);
            const a = m.exists ? m.data().nameAliases : null;
            return { roster: r.exists ? toWire(r.data()) : null, nameAliases: isObj(a) ? a : null };
        },
        "roster.save": async (d, p) => {
            const why = rosterProblem(d.roster);
            if (why) throw bad(`roster ${why}`);
            fits(d.roster);
            return saveWhole(ROSTER_DOC, "roster", p, d.seq, (cur) => {
                // People only ever leave by moving to `archived`, so a save that
                // loses more than half the list is a bug, never a real edit.
                const had = rosterCount(cur), has = rosterCount(d.roster);
                if (had >= 10 && has < had / 2) throw new HttpsError("failed-precondition", "roster_would_lose_people");
                return d.roster;
            });
        },
        "queue.get": async () => {
            const s = await db.doc(QUEUE_DOC).get();
            const items = s.exists ? s.data().items : [];
            return { items: Array.isArray(items) ? toWire(items) : [] };
        },
        "queue.save": async (d, p) => {
            if (!Array.isArray(d.items) || d.items.length > 500 || !d.items.every(isObj)) throw bad("items");
            fits(d.items);
            return saveWhole(QUEUE_DOC, "queue", p, d.seq, () => ({
                items: d.items, updatedAt: FieldValue.serverTimestamp(), updatedBy: p.n || "owner",
            }));
        },
        "runs.list": async (d) => {
            const n = Math.min(Math.max(Number(d.limit) || 12, 1), 30);
            const s = await db.collection(RUNS).orderBy("ranAt", "desc").limit(n).get();
            return { runs: s.docs.map((x) => ({ id: x.id, ...toWire(x.data()) })) };
        },
        // One record per pay period: making the docs again replaces that period's.
        "runs.save": async (d, p) => {
            const run = d.run;
            if (!isObj(run) || typeof run.period !== "string" || !run.period.trim() || run.period.length > 60 || !isObj(run.locations)) throw bad("run");
            const body = fits({ period: run.period, locations: run.locations, ...(isObj(run.draft) ? { draft: run.draft } : {}) });
            return db.runTransaction(async (tx) => {
                const same = await tx.get(db.collection(RUNS).where("period", "==", run.period).limit(1));
                const ref = same.empty ? db.collection(RUNS).doc() : same.docs[0].ref;
                tx.set(ref, { ...body, ranBy: p.n || "", ranAt: FieldValue.serverTimestamp() });
                return { ok: true, id: ref.id };
            });
        },
        "notes.list": listNotes,
        "notes.add": async (d, p) => {
            const text = String(d.text || "").trim().slice(0, MAX_NOTE);
            if (!text) throw bad("empty");
            // The app picks the id, so a retry after a lost reply can't add it twice.
            const ref = noteRef(d.id);
            await db.runTransaction(async (tx) => {
                if ((await tx.get(ref)).exists) return;
                tx.set(ref, { text, byName: p.n || "unknown", createdAt: FieldValue.serverTimestamp(), done: false, doneBy: null, doneAt: null });
            });
            return listNotes();
        },
        "notes.done": async (d, p) => {
            const done = d.done === true;
            await noteRef(d.id).update({ done, doneBy: done ? (p.n || "unknown") : null, doneAt: done ? FieldValue.serverTimestamp() : null });
            return listNotes();
        },
        "notes.delete": async (d) => { await noteRef(d.id).delete(); return listNotes(); },
    };
    const SAVES = new Set(["roster.save", "queue.save", "runs.save", "notes.add", "notes.done", "notes.delete"]);

    // In: { pass, op, ...args }
    const data = async (request) => {
        const p = await readPayrollPass(request);
        const op = String(request.data?.op || "");
        if (!Object.prototype.hasOwnProperty.call(OPS, op)) throw bad("op");
        const out = await OPS[op](request.data, p);
        if (SAVES.has(op)) await audit("payroll_save", { staffId: Number(p.sid), op, ...(out && out.stale ? { stale: true } : {}) });
        return out;
    };

    const opts = { region: "us-central1", cors: true, maxInstances: 5 };
    return {
        payrollUnlock: onCall(opts, unlock),
        payrollSetPassword: onCall(opts, setPassword),
        payrollData: onCall(opts, data),
    };
}

module.exports = { makePayrollService, scryptHash, legacyHash, readSecret, checkPassword, toWire, rosterProblem };
