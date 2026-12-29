// Server PIN checks (sign-in step 1, stage B — 2026-12-09).
//
// Stage A copied every PIN into staff_secure/pins (staffPins.js). Stage B
// moves every PIN check in the app to the server so stage C can take PINs
// out of the public staff list:
//   pinCheck     — lock screen, Face ID re-check, Recipes re-PIN, owner
//                  prompt. Returns who it is + a signed "pass" (ticket).
//   ownerStaffPins — Admin (owners only, with a pass): every PIN, so the
//                  Admin PIN view / edit / import keep working in stage C.
//   pickFreePin  — Onboarding "Add to Staff" (onboarding access, with a
//                  pass): a PIN nobody holds, without revealing the others.
//
// Passes are HMAC-signed { sid, iat, exp } — not Firebase Auth. Signing the
// app into Firebase Auth would switch Firestore's offline write queue to a
// new user and strand saves made before sign-in, so that waits for the full
// sign-in build. A pass only proves "this device typed this person's PIN".
//
// Guessing limits: per device 5/10/15 wrong → 30s/5m/30m (same as today's
// lock screen, now enforced on the server). A device id can be faked, so
// there is also a store-wide cap: past GLOBAL_FAILS_PER_HOUR wrong PINs in
// an hour, devices that have never signed in are refused and the owners
// get one alert. Devices that have signed in before keep working.
//
// Never log or audit PIN values.

const crypto = require("crypto");
const { withPrivatePins, PINS_DOC } = require("./staffPins");

const OWNER_IDS = [40, 41];
const LOCK_TIERS = [
    { fails: 15, ms: 30 * 60_000 },
    { fails: 10, ms: 5 * 60_000 },
    { fails: 5, ms: 30_000 },
];
const MAX_TRIES = 15;
const GLOBAL_FAILS_PER_HOUR = 120;
const TICKET_DAYS = 14;
const TICKET_KEY_DOC = "staff_secure/ticket_key";

function normPin(p) { return String(p ?? "").trim(); }
function validPin(p) { return /^\d{4}$/.test(normPin(p)); }
function isOwnerId(id) { return OWNER_IDS.includes(Number(id)); }

// Same rule as src/data/staff.js canViewOnboarding.
function canViewOnboarding(s) {
    if (!s) return false;
    if (s.canViewOnboarding === true) return true;
    if (s.canViewOnboarding === false) return false;
    return isOwnerId(s.id);
}

function lockMsFor(fails) {
    const t = LOCK_TIERS.find((x) => fails >= x.fails);
    return t ? t.ms : 0;
}

function hashKey(s) {
    return crypto.createHash("sha256").update(String(s)).digest("hex").slice(0, 24);
}

function matchPin(list, pin) {
    const p = normPin(pin);
    if (!validPin(p)) return [];
    return (Array.isArray(list) ? list : []).filter((s) =>
        s && s.name && s.id != null && Number.isFinite(Number(s.id)) && normPin(s.pin) === p);
}

// ── passes ───────────────────────────────────────────────────────────
function b64u(buf) { return Buffer.from(buf).toString("base64url"); }
function signTicket(key, payload) {
    const body = b64u(JSON.stringify(payload));
    const mac = crypto.createHmac("sha256", key).update(body).digest("base64url");
    return `${body}.${mac}`;
}
function verifyTicket(key, ticket, now = Date.now()) {
    const t = String(ticket || "");
    if (t.length > 600) return null;
    const dot = t.indexOf(".");
    if (dot < 1) return null;
    const body = t.slice(0, dot), mac = t.slice(dot + 1);
    const want = crypto.createHmac("sha256", key).update(body).digest("base64url");
    const a = Buffer.from(mac), b = Buffer.from(want);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    let p;
    try { p = JSON.parse(Buffer.from(body, "base64url").toString("utf8")); } catch { return null; }
    if (!p || !Number.isFinite(Number(p.sid)) || !Number.isFinite(p.exp) || p.exp < now) return null;
    return p;
}

// Random unused PIN; keeps `preferred` when valid + unused.
function pickPin(usedSet, preferred, rand = Math.random) {
    const pref = normPin(preferred);
    if (validPin(pref) && !usedSet.has(pref)) return { pin: pref, changed: false };
    if (usedSet.size >= 9000) return null;
    let pin;
    do { pin = String(Math.floor(1000 + rand() * 9000)); } while (usedSet.has(pin));
    return { pin, changed: true };
}

function makePinService({ onCall, HttpsError, db, FieldValue, logger }) {
    let keyCache = null;
    async function ticketKey() {
        if (keyCache) return keyCache;
        const ref = db.doc(TICKET_KEY_DOC);
        const key = await db.runTransaction(async (tx) => {
            const s = await tx.get(ref);
            if (s.exists && s.data().key) return s.data().key;
            const k = crypto.randomBytes(32).toString("base64");
            tx.set(ref, { key: k, createdAt: FieldValue.serverTimestamp() });
            return k;
        });
        keyCache = Buffer.from(key, "base64");
        return keyCache;
    }

    async function loadRoster() {
        const [snap, pinsSnap] = await Promise.all([db.doc("config/staff").get(), db.doc(PINS_DOC).get()]);
        const list = ((snap.data() || {}).list) || [];
        const pins = pinsSnap.exists ? ((pinsSnap.data() || {}).pins || {}) : {};
        return { list: withPrivatePins(list, pins), pins };
    }

    function audit(kind, extra) {
        return db.collection("auth_events").add({ kind, ...extra, at: FieldValue.serverTimestamp() })
            .catch((e) => logger.warn("auth_events write failed", e?.message));
    }

    function hourKey() { return Math.floor(Date.now() / 3_600_000); }

    async function lockState(deviceKey) {
        const [dev, glob] = await Promise.all([
            db.doc(`auth_fails/dev_${deviceKey}`).get(),
            db.doc(`auth_fails/global_${hourKey()}`).get(),
        ]);
        const d = dev.exists ? dev.data() : {};
        const known = !!d.okAt;
        const until = d.lockedUntil || 0;
        if (until > Date.now()) return { lockedMs: until - Date.now(), known };
        const g = glob.exists ? (glob.data().count || 0) : 0;
        if (!known && g >= GLOBAL_FAILS_PER_HOUR) return { lockedMs: 15 * 60_000, known, global: true };
        return { lockedMs: 0, known };
    }

    async function recordFail(deviceKey) {
        const ref = db.doc(`auth_fails/dev_${deviceKey}`);
        const fails = await db.runTransaction(async (tx) => {
            const s = await tx.get(ref);
            const n = (s.exists ? (s.data().fails || 0) : 0) + 1;
            const ms = lockMsFor(n);
            tx.set(ref, { fails: n, lockedUntil: ms ? Date.now() + ms : 0, at: FieldValue.serverTimestamp() }, { merge: true });
            return n;
        });
        const gref = db.doc(`auth_fails/global_${hourKey()}`);
        const crossed = await db.runTransaction(async (tx) => {
            const s = await tx.get(gref);
            const n = (s.exists ? (s.data().count || 0) : 0) + 1;
            const alerted = s.exists && s.data().alerted === true;
            const cross = n >= GLOBAL_FAILS_PER_HOUR && !alerted;
            tx.set(gref, { count: n, at: FieldValue.serverTimestamp(), ...(cross ? { alerted: true } : {}) }, { merge: true });
            return cross;
        });
        if (crossed) await alertOwners();
        return fails;
    }

    async function alertOwners() {
        try {
            const { list } = await loadRoster();
            const owners = list.filter((s) => s && isOwnerId(s.id));
            const titleEn = "⚠️ Many wrong PINs", titleEs = "⚠️ Muchos PIN incorrectos";
            const bodyEn = `More than ${GLOBAL_FAILS_PER_HOUR} wrong PINs in the last hour. New devices are blocked for now; staff phones that signed in before still work.`;
            const bodyEs = `Más de ${GLOBAL_FAILS_PER_HOUR} PIN incorrectos en la última hora. Los dispositivos nuevos están bloqueados por ahora; los teléfonos del personal que ya iniciaron sesión siguen funcionando.`;
            await Promise.all(owners.map((o) => {
                const es = o.preferredLanguage === "es";
                return db.collection("notifications").add({
                    forStaff: o.name, type: "security_alert",
                    title: es ? titleEs : titleEn, body: es ? bodyEs : bodyEn,
                    titleEn, titleEs, bodyEn, bodyEs,
                    tag: `pin_guessing:${hourKey()}`,
                    createdAt: FieldValue.serverTimestamp(), read: false, createdBy: "pinCheck",
                });
            }));
            logger.warn("pinCheck: store-wide wrong-PIN cap reached, owners alerted");
        } catch (e) {
            logger.error("pinCheck owner alert failed", e?.message);
        }
    }

    async function markOk(deviceKey) {
        await db.doc(`auth_fails/dev_${deviceKey}`).set(
            { fails: 0, lockedUntil: 0, okAt: FieldValue.serverTimestamp() }, { merge: true });
    }

    async function readPass(request) {
        const p = verifyTicket(await ticketKey(), request.data?.ticket);
        if (!p) throw new HttpsError("unauthenticated", "no_pass");
        const { list, pins } = await loadRoster();
        const me = list.find((s) => s && Number(s.id) === Number(p.sid));
        if (!me) throw new HttpsError("permission-denied", "not_on_roster");
        return { me, list, pins };
    }

    // ── pinCheck ──────────────────────────────────────────────────────
    // In:  { pin, deviceId, pickStaffId?, expectStaffId?, expectOwner? }
    // Out: { ok:true, staffId, name, ticket }
    //    | { ok:false, reason:'wrong_pin', triesLeft } | { ok:false, reason:'locked', lockedMs }
    //    | { ok:false, reason:'pick', choices:[{staffId,name}] }
    // expectStaffId / expectOwner: "is this PIN that person's / an owner's?"
    // (Face ID re-check, Recipes, owner prompt) — a PIN that is right but for
    // someone else counts as wrong there.
    const pinCheck = onCall({ region: "us-central1", cors: true, maxInstances: 20 }, async (request) => {
        const pin = normPin(request.data?.pin);
        if (!validPin(pin)) throw new HttpsError("invalid-argument", "PIN must be 4 digits.");
        const deviceId = String(request.data?.deviceId || "").slice(0, 120);
        if (deviceId.length < 8) throw new HttpsError("invalid-argument", "deviceId required");
        const deviceKey = hashKey(deviceId);
        const expectStaffId = request.data?.expectStaffId != null ? Number(request.data.expectStaffId) : null;
        const expectOwner = request.data?.expectOwner === true;

        const lock = await lockState(deviceKey);
        if (lock.lockedMs > 0) {
            if (lock.global) audit("pin_blocked_global", { deviceKey });
            return { ok: false, reason: "locked", lockedMs: lock.lockedMs };
        }

        const { list } = await loadRoster();
        let matches = matchPin(list, pin);
        if (expectStaffId != null) matches = matches.filter((s) => Number(s.id) === expectStaffId);
        if (expectOwner) matches = matches.filter((s) => isOwnerId(s.id));
        if (matches.length === 0) {
            const fails = await recordFail(deviceKey);
            audit("pin_fail", { deviceKey, purpose: expectOwner ? "owner" : expectStaffId != null ? "verify" : "login" });
            const ms = lockMsFor(fails);
            return ms
                ? { ok: false, reason: "locked", lockedMs: ms }
                : { ok: false, reason: "wrong_pin", triesLeft: Math.max(0, MAX_TRIES - fails) };
        }
        if (matches.length > 1) {
            const pick = Number(request.data?.pickStaffId);
            const chosen = matches.find((s) => Number(s.id) === pick);
            if (!chosen) {
                return { ok: false, reason: "pick", choices: matches.map((s) => ({ staffId: Number(s.id), name: s.name })) };
            }
            matches = [chosen];
        }
        const s = matches[0];
        await markOk(deviceKey);
        const now = Date.now();
        const ticket = signTicket(await ticketKey(), { sid: Number(s.id), iat: now, exp: now + TICKET_DAYS * 86_400_000, v: 1 });
        audit("pin_ok", { staffId: Number(s.id), deviceKey, purpose: expectOwner ? "owner" : expectStaffId != null ? "verify" : "login" });
        return { ok: true, staffId: Number(s.id), name: s.name, ticket };
    });

    // ── ownerStaffPins ────────────────────────────────────────────────
    // Owners only. { ticket } → { pins: { "<id>": "1234" } } for people on
    // the roster.
    const ownerStaffPins = onCall({ region: "us-central1", cors: true, maxInstances: 5 }, async (request) => {
        const { me, list } = await readPass(request);
        if (!isOwnerId(me.id)) throw new HttpsError("permission-denied", "owners_only");
        const out = {};
        for (const s of list) if (s && s.id != null && validPin(s.pin)) out[String(Number(s.id))] = normPin(s.pin);
        audit("pins_viewed", { staffId: Number(me.id) });
        return { pins: out };
    });

    // ── pickFreePin ───────────────────────────────────────────────────
    // Onboarding access. { ticket, preferred? } → { pin, changed }.
    const pickFreePin = onCall({ region: "us-central1", cors: true, maxInstances: 5 }, async (request) => {
        const { me, list, pins } = await readPass(request);
        if (!canViewOnboarding(me)) throw new HttpsError("permission-denied", "no_access");
        const used = new Set();
        for (const s of list) if (s && validPin(s.pin)) used.add(normPin(s.pin));
        for (const k of Object.keys(pins)) if (validPin(pins[k])) used.add(normPin(pins[k]));
        const r = pickPin(used, request.data?.preferred);
        if (!r) throw new HttpsError("resource-exhausted", "no_free_pin");
        return r;
    });

    // readPass + ticketKey: shared with payrollService.js, not functions.
    return { pinCheck, ownerStaffPins, pickFreePin, readPass, ticketKey };
}

module.exports = {
    makePinService,
    // pure helpers (tested)
    signTicket, verifyTicket, pickPin, matchPin, lockMsFor, canViewOnboarding,
    GLOBAL_FAILS_PER_HOUR,
};
