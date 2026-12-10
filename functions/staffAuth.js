// Staff sign-in (Phase 2, started 2026-12-09). Andrew's plan:
//   • Current staff: type their PIN as today → the server checks it and hands
//     back a real Firebase sign-in → a one-time "set up your login" screen
//     (email twice, password twice, confirm-email message). After that they
//     stay signed in; Face ID/fingerprint unlocks; forgot password = email.
//   • New staff: invited by email from Admin (7shifts style) — later step.
//   • Shared iPads: PIN keeps working there (registered by an admin) — later.
//
// One Firebase Auth user per staff member, uid `staff_<id>`. The PIN sign-in
// (custom token) and the email/password sign-in land on the SAME uid, so
// every later rule can say "request.auth.token.staffId == …".
//
// Nothing here changes what staff see until the app starts calling it.
// staff_auth/* and auth_fails/* are server-only (rules deny all client access).

const crypto = require("crypto");
const { withPrivatePins, PINS_DOC } = require("./staffPins");

const TENANT = "ddmau";
const OWNER_IDS = [40, 41];
const MANAGER_ROLE_TITLES = ["manager", "asst manager", "kitchen manager", "asst kitchen manager"];

// Same tiers the lock screen uses today (HomePage.jsx LOCK_TIERS), now
// enforced on the server where they can't be skipped by clearing storage.
const LOCK_TIERS = [
    { fails: 15, ms: 30 * 60_000 },
    { fails: 10, ms: 5 * 60_000 },
    { fails: 5, ms: 30_000 },
];
// A whole store shares one Wi-Fi address, so the per-address cap is generous;
// it only stops someone guessing every PIN from one place.
const IP_FAILS_PER_HOUR = 40;

function uidFor(staffId) { return `staff_${staffId}`; }

function normPin(p) { return String(p ?? "").trim(); }

// Every roster entry whose PIN matches (more than one = PIN collision, the
// person picks who they are — same as the lock screen today).
function matchPin(list, pin) {
    const p = normPin(pin);
    if (!/^\d{4}$/.test(p)) return [];
    return (Array.isArray(list) ? list : []).filter((s) =>
        s && s.name && s.id != null && Number.isFinite(Number(s.id)) && normPin(s.pin) === p);
}

function roleFor(s) {
    if (!s) return "staff";
    const id = Number(s.id);
    if (OWNER_IDS.includes(id)) return "owner";
    if (MANAGER_ROLE_TITLES.includes(String(s.role || "").trim().toLowerCase())) return "manager";
    return "staff";
}

function claimsFor(s) {
    return { staffId: Number(s.id), tenant: TENANT, role: roleFor(s) };
}

function lockMsFor(fails) {
    const t = LOCK_TIERS.find((x) => fails >= x.fails);
    return t ? t.ms : 0;
}

function normEmail(e) { return String(e ?? "").trim().toLowerCase(); }

function validEmail(e) {
    const s = normEmail(e);
    return s.length >= 6 && s.length <= 200 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s);
}

// 8+ characters, at least one letter and one number. Kept simple on purpose:
// kitchen staff type this on a phone.
function passwordProblem(pw) {
    const s = String(pw ?? "");
    if (s.length < 8) return "short";
    if (s.length > 128) return "long";
    if (!/[A-Za-z]/.test(s) || !/\d/.test(s)) return "weak";
    return null;
}

function hashKey(s) {
    return crypto.createHash("sha256").update(String(s)).digest("hex").slice(0, 24);
}

function clientIp(request) {
    return request.rawRequest?.ip
        || request.rawRequest?.headers?.["x-forwarded-for"]?.split(",")[0]
        || null;
}

function makeStaffAuth({ onCall, HttpsError, db, admin, FieldValue, logger }) {
    const auth = admin.auth();

    // Roster with PINs from the PRIVATE copy (staff_secure/pins, staffPins.js),
    // never trusting the public list's PINs once the private copy has them.
    async function loadRoster() {
        const [snap, pinsSnap] = await Promise.all([db.doc("config/staff").get(), db.doc(PINS_DOC).get()]);
        const list = ((snap.data() || {}).list) || [];
        return withPrivatePins(list, pinsSnap.exists ? (pinsSnap.data() || {}).pins : {});
    }

    // Make sure the staff member's Auth user exists and carries current claims.
    async function ensureUser(s) {
        const uid = uidFor(s.id);
        const claims = claimsFor(s);
        let user;
        try {
            user = await auth.getUser(uid);
        } catch (e) {
            if (e?.code !== "auth/user-not-found") throw e;
            user = await auth.createUser({ uid, displayName: String(s.name).slice(0, 100) });
        }
        const cur = user.customClaims || {};
        if (cur.staffId !== claims.staffId || cur.tenant !== claims.tenant || cur.role !== claims.role) {
            await auth.setCustomUserClaims(uid, { ...cur, ...claims });
        }
        return { uid, user, claims };
    }

    async function loginStateFor(staffId, user) {
        const snap = await db.doc(`staff_auth/${staffId}`).get();
        const d = snap.exists ? snap.data() : {};
        const hasEmail = !!user?.email;
        return {
            hasLogin: hasEmail,
            emailVerified: !!user?.emailVerified,
            // Masked so a borrowed phone doesn't show someone's full address.
            emailHint: hasEmail ? maskEmail(user.email) : null,
            pinOnly: d.pinOnly === true,
            setupAt: d.setupAt || null,
        };
    }

    // Fail counters: per device (5/10/15 tiers) and per network address (hourly).
    async function checkLocks(deviceKey, ipKey) {
        const [dev, ip] = await Promise.all([
            db.doc(`auth_fails/dev_${deviceKey}`).get(),
            ipKey ? db.doc(`auth_fails/ip_${ipKey}_${Math.floor(Date.now() / 3_600_000)}`).get() : null,
        ]);
        const until = dev.exists ? (dev.data().lockedUntil || 0) : 0;
        if (until > Date.now()) return { lockedMs: until - Date.now() };
        if (ip && ip.exists && (ip.data().count || 0) >= IP_FAILS_PER_HOUR) return { lockedMs: 15 * 60_000 };
        return null;
    }
    async function recordFail(deviceKey, ipKey) {
        const ref = db.doc(`auth_fails/dev_${deviceKey}`);
        const fails = await db.runTransaction(async (tx) => {
            const s = await tx.get(ref);
            const n = (s.exists ? (s.data().fails || 0) : 0) + 1;
            const ms = lockMsFor(n);
            tx.set(ref, { fails: n, lockedUntil: ms ? Date.now() + ms : 0, at: FieldValue.serverTimestamp() }, { merge: true });
            return n;
        });
        if (ipKey) {
            await db.doc(`auth_fails/ip_${ipKey}_${Math.floor(Date.now() / 3_600_000)}`)
                .set({ count: FieldValue.increment(1), at: FieldValue.serverTimestamp() }, { merge: true });
        }
        return fails;
    }
    async function clearFails(deviceKey) {
        await db.doc(`auth_fails/dev_${deviceKey}`).set({ fails: 0, lockedUntil: 0 }, { merge: true });
    }

    function audit(kind, extra) {
        return db.collection("auth_events").add({ kind, ...extra, at: FieldValue.serverTimestamp() })
            .catch((e) => logger.warn("auth_events write failed", e?.message));
    }

    // ── pinSignIn ─────────────────────────────────────────────────────
    // In:  { pin, deviceId, pickStaffId? }
    // Out: { ok:true, token, staffId, name, login:{…} }
    //    | { ok:false, reason:'wrong_pin', triesLeft?, lockedMs? }
    //    | { ok:false, reason:'locked', lockedMs }
    //    | { ok:false, reason:'pick', choices:[{staffId,name}] }
    const pinSignIn = onCall({ region: "us-central1", cors: true, maxInstances: 20 }, async (request) => {
        const pin = normPin(request.data?.pin);
        const deviceId = String(request.data?.deviceId || "").slice(0, 100);
        if (!/^\d{4}$/.test(pin)) throw new HttpsError("invalid-argument", "PIN must be 4 digits.");
        const ip = clientIp(request);
        const ipKey = ip ? hashKey(ip) : null;
        const deviceKey = hashKey(deviceId || `ip:${ip || "none"}`);

        const lock = await checkLocks(deviceKey, ipKey);
        if (lock) return { ok: false, reason: "locked", lockedMs: lock.lockedMs };

        const roster = await loadRoster();
        let matches = matchPin(roster, pin);
        if (matches.length === 0) {
            const fails = await recordFail(deviceKey, ipKey);
            const ms = lockMsFor(fails);
            audit("pin_fail", { deviceKey, ipKey });
            return ms
                ? { ok: false, reason: "locked", lockedMs: ms }
                : { ok: false, reason: "wrong_pin", triesLeft: Math.max(0, 15 - fails) };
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
        await clearFails(deviceKey);
        const { uid, user } = await ensureUser(s);
        const token = await auth.createCustomToken(uid, claimsFor(s));
        const login = await loginStateFor(Number(s.id), user);
        audit("pin_ok", { staffId: Number(s.id), deviceKey, ipKey });
        return { ok: true, token, staffId: Number(s.id), name: s.name, login };
    });

    // ── createStaffLogin ──────────────────────────────────────────────
    // Signed in with the PIN token. Adds email + password to the SAME user.
    // The app then signs in with them and sends the confirm-email message.
    const createStaffLogin = onCall({ region: "us-central1", cors: true, maxInstances: 10 }, async (request) => {
        const staffId = Number(request.auth?.token?.staffId);
        const uid = request.auth?.uid;
        if (!uid || !Number.isFinite(staffId) || uid !== uidFor(staffId)) {
            throw new HttpsError("unauthenticated", "Sign in with your PIN first.");
        }
        const email = normEmail(request.data?.email);
        const password = String(request.data?.password ?? "");
        if (!validEmail(email)) throw new HttpsError("invalid-argument", "bad_email");
        const pwProblem = passwordProblem(password);
        if (pwProblem) throw new HttpsError("invalid-argument", `bad_password:${pwProblem}`);

        // Still on the roster?
        const roster = await loadRoster();
        const s = roster.find((x) => x && Number(x.id) === staffId);
        if (!s) throw new HttpsError("permission-denied", "not_on_roster");

        const user = await auth.getUser(uid);
        if (user.email && user.email !== email) {
            // Changing an existing login goes through the owner (later step),
            // so a borrowed phone + PIN can't take over someone's account.
            throw new HttpsError("failed-precondition", "already_has_login");
        }
        try {
            await auth.updateUser(uid, { email, password, emailVerified: false });
        } catch (e) {
            if (e?.code === "auth/email-already-exists") throw new HttpsError("already-exists", "email_in_use");
            if (e?.code === "auth/invalid-password") throw new HttpsError("invalid-argument", "bad_password:weak");
            throw e;
        }
        const nowIso = new Date().toISOString();
        await db.doc(`staff_auth/${staffId}`).set({
            uid, email, setupAt: nowIso, updatedAt: nowIso, name: String(s.name).slice(0, 100),
        }, { merge: true });
        audit("login_created", { staffId });
        return { ok: true };
    });

    return { pinSignIn, createStaffLogin };
}

function maskEmail(e) {
    const s = String(e || "");
    const at = s.indexOf("@");
    if (at < 1) return "";
    const user = s.slice(0, at);
    const shown = user.length <= 2 ? user[0] : user.slice(0, 2);
    return `${shown}${"•".repeat(Math.max(2, Math.min(6, user.length - shown.length)))}${s.slice(at)}`;
}

module.exports = {
    makeStaffAuth,
    // pure helpers (tested)
    matchPin, roleFor, claimsFor, lockMsFor, validEmail, passwordProblem, maskEmail, uidFor, normEmail,
};
