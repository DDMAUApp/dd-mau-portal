import { useState, useEffect, useRef } from 'react';
import { db } from '../firebase';
import { collection, addDoc, serverTimestamp } from 'firebase/firestore';
import { notifyAdmins } from '../data/notify';
import { t } from '../data/translations';
import InstallAppButton from './InstallAppButton';
import { isSharedDeviceModeEnabled, setSharedDeviceMode, purgeDeviceTokensAllStaff, isPhoneApp } from '../messaging';
import useSecretHold from '../data/useSecretHold';
import { getReliabilityFlag } from '../data/reliabilityFlags';
import { serverPinCheck, rosterHasPins, localMatches, verifyPin } from '../data/pinAuth';
import {
    isBiometricAvailable, getEnrolledStaff, wasBiometricDeclined,
    enableBiometric, tryBiometricLogin, markBiometricDeclined, disableBiometric,
    isNativeBuildOutdated, nativeUpdateUrl,
} from '../data/biometrics';

// Rate-limit PIN attempts. Backs off exponentially:
//   after 5 fails → 30s lockout
//   after 10 fails → 5min lockout
//   after 15 fails → 30min lockout
// Stored in localStorage so a refresh doesn't reset the counter.
const ATTEMPTS_KEY = "ddmau:pinAttempts";
const LOCK_UNTIL_KEY = "ddmau:pinLockUntil";

const LOCK_TIERS = [
    { fails: 15, durationMs: 30 * 60 * 1000 },
    { fails: 10, durationMs: 5 * 60 * 1000 },
    { fails: 5,  durationMs: 30 * 1000 },
];

function readAttempts() {
    try { return parseInt(localStorage.getItem(ATTEMPTS_KEY) || "0", 10) || 0; } catch { return 0; }
}
function writeAttempts(n) {
    try {
        if (n <= 0) localStorage.removeItem(ATTEMPTS_KEY);
        else localStorage.setItem(ATTEMPTS_KEY, String(n));
    } catch {}
}
function readLockUntil() {
    try { return parseInt(localStorage.getItem(LOCK_UNTIL_KEY) || "0", 10) || 0; } catch { return 0; }
}
function writeLockUntil(ts) {
    try {
        if (ts <= 0) localStorage.removeItem(LOCK_UNTIL_KEY);
        else localStorage.setItem(LOCK_UNTIL_KEY, String(ts));
    } catch {}
}

// NOTE — the "👋 New hire? Apply here" CTA was removed from this screen on
// 2026-05-11. Reasoning: showing the apply entry point on the staff lock
// screen meant prospective applicants briefly saw the staff portal exists
// before clicking through. Per Andrew's security concern, the two paths
// are now completely separated:
//
//   • Staff URL  → app.ddmaustl.com (PIN screen only — what you see here)
//   • Apply URL  → apply.ddmaustl.com (Squarespace 302 forward to
//     app.ddmaustl.com/?apply=1 — job application form, no staff-portal
//     branding shown)
//
// Admins generate a dedicated "Hiring QR" in the Onboarding tab to share
// the apply URL on flyers, Indeed listings, window decals, etc. The
// onApplyClick prop is intentionally unused — left in the signature so
// older App.jsx paths still mount cleanly during the deploy transition.
export const PIN_CONNECTING_HINT_MS = 20000;

export default function HomePage({ onSelectStaff, language, staffList, staffListReady = true, onApplyClick }) {
    const [pin, setPin] = useState("");
    // ── Shared-iPad settings (2026-07-12, Andrew) ─────────────────────
    // Secret: hold the LOGO 10s → settings sheet with the mode toggle +
    // "return to login after" idle time. Device-local, survives restarts.
    const [sharedSheetOpen, setSharedSheetOpen] = useState(false);
    const [sharedOn, setSharedOn] = useState(() => isSharedDeviceModeEnabled());
    const [idleMinutes, setIdleMinutes] = useState(() => {
        try { return parseInt(localStorage.getItem('ddmau:sharedIdleMinutes'), 10) || 5; } catch { return 5; }
    });
    const logoHold = useSecretHold(() => {
        try { navigator.vibrate?.(200); } catch { /* no haptics on iOS web */ }
        setSharedSheetOpen(true);
    }, 10000);
    const toggleSharedMode = () => {
        const next = !isSharedDeviceModeEnabled();
        // 2026-12-22: phones can't be store iPads.
        if (next && isPhoneApp()) {
            setError(language === 'es' ? 'El modo iPad de tienda es solo para iPads de la tienda, no teléfonos.' : 'Store iPad mode is only for store iPads, not phones.');
            setSharedSheetOpen(false);
            return;
        }
        setSharedDeviceMode(next);
        setSharedOn(next);
        // Turning ON from the lock screen: sweep EVERY staff's tokens for
        // this device — past users' tokens must stop ringing the counter
        // iPad immediately, not at their next relock.
        if (next) purgeDeviceTokensAllStaff();
    };
    const pickIdleMinutes = (m) => {
        setIdleMinutes(m);
        try { localStorage.setItem('ddmau:sharedIdleMinutes', String(m)); } catch { /* non-fatal */ }
    };
    const [error, setError] = useState("");
    const [collisionMatches, setCollisionMatches] = useState([]); // multi-staff PIN collision
    // Server PIN check in flight (stage B, 2026-12-09). The ref blocks a
    // second submit (auto-submit + Enter/OK) while the first is answering.
    const [checking, setChecking] = useState(false);
    const checkingRef = useRef(false);
    // True when the collision picker came from the server (pick → ask the
    // server again with the chosen person) vs. the offline local fallback.
    const collisionFromServerRef = useRef(false);
    const [lockedUntil, setLockedUntil] = useState(() => readLockUntil());
    const [now, setNow] = useState(() => Date.now());
    // Invite-recovery modal — for new hires who lost the /?onboard=TOKEN
    // link they were originally sent. They type the email they applied
    // with; we write a doc the resendOnboardingInvite Cloud Function
    // (NOT YET BUILT — see blockingForOwner from the audit that shipped
    // this) picks up and uses to email a fresh link. No staff-portal
    // PII is exposed here: the public catch-all already permits
    // /onboarding_invite_recovery_requests writes, and we DO NOT
    // confirm whether the email matched a hire (so a casual attacker
    // can't probe whether an address is on file).
    const [showRecover, setShowRecover] = useState(false);
    // Biometric quick-login (inert unless the native plugin is present — see
    // biometrics.js). `bio.available` is false on web + the current store binary,
    // so every biometric branch below is a no-op until the new build ships.
    const [bio, setBio] = useState({ available: false, type: 'Biometrics' });
    const [enrolledFor, setEnrolledFor] = useState(null);   // staffName this device unlocks
    const [bioDeclined, setBioDeclined] = useState(false);
    const [enablePrompt, setEnablePrompt] = useState(null); // { name, pin } — "Enable Face ID?" after a PIN login
    const [bioBusy, setBioBusy] = useState(false);
    const isEs = language === "es";
    // "Connecting…" never ends on a stuck line, so after a while say what to do.
    const [connectingLong, setConnectingLong] = useState(false);
    useEffect(() => {
        if (staffListReady) { setConnectingLong(false); return undefined; }
        const id = setTimeout(() => setConnectingLong(true), PIN_CONNECTING_HINT_MS);
        return () => clearTimeout(id);
    }, [staffListReady]);

    // Tick once a second while locked so the countdown updates.
    // MED-1, 2026-05-30: `now` was previously in the dep array, which
    // tore down + recreated the interval EVERY tick. Removing it lets
    // a single interval run for the full lock window. The early-return
    // still self-stops once the lock clears (when the next state change
    // re-evaluates the effect).
    useEffect(() => {
        if (!lockedUntil) return;
        if (lockedUntil <= Date.now()) return;
        const id = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(id);
    }, [lockedUntil]);

    // Auto-submit when the 4th digit lands. Saves a tap — most staff
    // were typing four digits and then having to scan down to the OK
    // button. We wait one frame after the 4th digit before resolving
    // so the user sees all 4 dots fill in before the screen changes;
    // without the delay the screen flips on the LAST keypress and the
    // user never sees the completed PIN dot row.
    useEffect(() => {
        if (pin.length !== 4) return;
        if (lockedUntil > now) return;
        // Don't auto-submit against the placeholder DEFAULT_STAFF while
        // /config/staff is still loading — every placeholder pin is "" so
        // a real PIN would "fail" and burn a lockout attempt on a slow
        // cold start. handlePinSubmit guards this too; bailing here keeps
        // the 4th-digit auto-fire from looping while we connect.
        if (!staffListReady) return;
        const id = setTimeout(() => { handlePinSubmit(); }, 120);
        return () => clearTimeout(id);
    // handlePinSubmit is stable enough (reads from the current pin state)
    // that we only retrigger on actual pin changes. staffListReady is in
    // the deps so a PIN typed before staff loaded auto-fires once ready.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [pin, staffListReady]);

    const isLocked = lockedUntil > now;
    const lockSecondsLeft = isLocked ? Math.ceil((lockedUntil - now) / 1000) : 0;

    const lockFor = (ms) => {
        const until = Date.now() + ms;
        writeLockUntil(until);
        setLockedUntil(until);
        const secs = Math.max(1, Math.round(ms / 1000));
        const lockLabel = secs >= 60 ? `${Math.round(secs / 60)} min` : `${secs}s`;
        setError(isEs ? `Demasiados intentos. Bloqueado por ${lockLabel}.` : `Too many attempts. Locked for ${lockLabel}.`);
    };

    // Stage B (2026-12-09): the server checks the PIN (functions/pinService.js)
    // and keeps the lockout. No connection → today's on-phone check while the
    // list still has PINs, else "No connection" (no attempt burned).
    const handlePinSubmit = async () => {
        if (isLocked || checkingRef.current) return;
        if (!staffListReady) {
            setError(isEs ? "Conectando… intenta de nuevo en un momento." : "Connecting… try again in a moment.");
            setPin("");
            return;
        }
        const typed = pin;
        if (!/^\d{4}$/.test(typed)) return;
        checkingRef.current = true;
        setChecking(true);
        setError("");
        let res;
        try {
            res = await serverPinCheck(typed);
        } finally {
            checkingRef.current = false;
            setChecking(false);
        }
        if (res.ok) {
            writeAttempts(0);
            writeLockUntil(0);
            const rec = (staffList || []).find(s => Number(s?.id) === Number(res.staffId));
            completeLogin(rec?.name || res.name, typed);
            return;
        }
        if (res.reason === 'pick' && Array.isArray(res.choices) && res.choices.length > 1) {
            collisionFromServerRef.current = true;
            setCollisionMatches(res.choices.map(c =>
                (staffList || []).find(s => Number(s?.id) === Number(c.staffId)) || { id: c.staffId, name: c.name }));
            return;
        }
        if (res.reason === 'locked') {
            lockFor(Number(res.lockedMs) || 30_000);
            setPin("");
            return;
        }
        if (res.reason === 'wrong_pin') {
            // Server says tries left before the LAST tier (15); show tries
            // before the NEXT lock (5 / 10 / 15), like the old screen did.
            const fails = Math.max(0, 15 - (Number(res.triesLeft) || 0));
            const nextTier = [5, 10, 15].find(t => t > fails) || 15;
            const remaining = Math.max(0, nextTier - fails);
            setError(isEs
                ? `PIN incorrecto. ${remaining} ${remaining === 1 ? 'intento' : 'intentos'} antes del bloqueo.`
                : `Incorrect PIN. ${remaining} ${remaining === 1 ? 'try' : 'tries'} before lockout.`);
            setPin("");
            return;
        }
        // offline / test mode: the on-phone check only when the typed PIN is
        // on the list — never count a miss we can't actually judge (stage C
        // lists may hold only a few PINs; review 2026-12-09).
        if (rosterHasPins(staffList) && localMatches(staffList, typed).length > 0) { localPinSubmit(); return; }
        setError(isEs ? "Sin conexión. Revisa el Wi-Fi e intenta de nuevo." : "No connection. Check Wi-Fi and try again.");
        setPin("");
    };

    // Today's on-phone check — now only the no-connection fallback, and only
    // while the public list still carries PINs (stage B).
    const localPinSubmit = () => {
        if (isLocked) return;
        // 2026-06-05 — Android login fix (part 2 of 2). The staff list
        // loads from /config/staff via onSnapshot; until it lands,
        // staffList is the DEFAULT_STAFF placeholder where EVERY pin is
        // "". Submitting a real PIN against that set returns zero matches
        // → "Incorrect PIN" AND increments the lockout counter, so a staff
        // member who taps their correct code during the cold-start /
        // slow-network window can get locked out for nothing. (The
        // firebase.js long-polling change shortens that window on the
        // Android WebView; this makes the lock screen honest during it.)
        // Bail with a neutral "Connecting…" note and DO NOT burn an
        // attempt. staffListReady defaults true, so if a caller ever omits
        // the prop we fail open to the old behavior — never wrongly locked.
        if (!staffListReady) {
            setError(isEs ? "Conectando… intenta de nuevo en un momento." : "Connecting… try again in a moment.");
            setPin("");
            return;
        }
        // Find ALL staff with this PIN — guard against silent collisions.
        // 2026-06-16 (#26): normalize the stored PIN (String + trim) so a PIN
        // that drifted to a number or gained whitespace via a migration / manual
        // Firestore edit still matches — otherwise that staffer is silently
        // locked out with no explanation.
        const matches = localMatches(staffList, pin);

        if (matches.length === 0) {
            // Wrong PIN. Increment attempt counter and maybe lock.
            const newAttempts = readAttempts() + 1;
            writeAttempts(newAttempts);
            const tier = LOCK_TIERS.find(t => newAttempts >= t.fails);
            if (tier) {
                const until = Date.now() + tier.durationMs;
                writeLockUntil(until);
                setLockedUntil(until);
                // 2026-06-25 — fix the lockout-message duration. The old
                // `Math.round(ms/60000) || Math.round(ms/1000)+'s'` showed the
                // 30s tier as "Locked for 1" (Math.round(0.5)===1, truthy) and
                // dropped the unit on the minute tiers ("Locked for 5"). Format
                // with an explicit unit instead. (The live countdown badge was
                // always correct; this is the one-shot flash message.)
                const secs = Math.round(tier.durationMs / 1000);
                const lockLabel = secs >= 60
                    ? `${Math.round(secs / 60)} ${isEs ? 'min' : 'min'}`
                    : `${secs}s`;
                setError(isEs
                    ? `Demasiados intentos. Bloqueado por ${lockLabel}.`
                    : `Too many attempts. Locked for ${lockLabel}.`);
            } else {
                const remaining = (LOCK_TIERS[LOCK_TIERS.length - 1].fails) - newAttempts;
                setError(isEs
                    ? `PIN incorrecto. ${remaining} ${remaining === 1 ? 'intento' : 'intentos'} antes del bloqueo.`
                    : `Incorrect PIN. ${remaining} ${remaining === 1 ? 'try' : 'tries'} before lockout.`);
            }
            setPin("");
            return;
        }

        if (matches.length > 1) {
            // PIN collision — make the user pick which person they are.
            // Don't burn an attempt for this; it's a UI step, not a fail.
            collisionFromServerRef.current = false;
            setCollisionMatches(matches);
            setError("");
            return;
        }

        // Success: clear attempt counter + lockout, log the user in.
        writeAttempts(0);
        writeLockUntil(0);
        setError("");
        completeLogin(matches[0].name, pin);
    };

    const handleCollisionPick = async (staff) => {
        if (collisionFromServerRef.current) {
            if (checkingRef.current) return;
            checkingRef.current = true;
            setChecking(true);
            let res;
            try { res = await serverPinCheck(pin, { pickStaffId: staff.id }); }
            finally { checkingRef.current = false; setChecking(false); }
            if (!res.ok) {
                setCollisionMatches([]);
                setPin("");
                setError(res.reason === 'offline'
                    ? (isEs ? "Sin conexión. Revisa el Wi-Fi e intenta de nuevo." : "No connection. Check Wi-Fi and try again.")
                    : (isEs ? "Intenta de nuevo." : "Please try again."));
                return;
            }
        }
        writeAttempts(0);
        writeLockUntil(0);
        setError("");
        setCollisionMatches([]);
        // Audit: which person claimed a shared PIN at what time. Helps a
        // manager investigate "who made that schedule edit?" when two staff
        // share a PIN (which they shouldn't, but it happens). Append-only
        // collection — clients can write but can't update or delete.
        try {
            addDoc(collection(db, 'pin_audits'), {
                kind: 'collision_pick',
                pickedStaff: staff.name,
                pickedStaffId: staff.id || null,
                candidateNames: collisionMatches.map(s => s.name),
                at: serverTimestamp(),
            }).catch(() => {});
        } catch {}
        completeLogin(staff.name, pin);
    };

    const handleClear = () => {
        setPin("");
        setError("");
    };

    // ── Biometric quick-login ───────────────────────────────────────────
    // Run a biometric unlock → log in as the enrolled staff. Any failure /
    // cancel / unavailable is silent → the PIN keypad stays as the fallback.
    //
    // 2026-07-09 first-run audit: on a COLD launch Face ID resolves in ~1s,
    // usually BEFORE the live /config/staff snapshot lands — so the
    // "still on the staff list?" guard used to run against the stale
    // baked-in default list and silently DISCARD a successful Face ID
    // login (keypad just sat there). Refs read the CURRENT list/ready
    // state (the mount-effect closure is stale by then), and a resolved
    // name that arrives too early is parked until the list is ready.
    const staffListRef = useRef(staffList);
    staffListRef.current = staffList;
    const staffListReadyRef = useRef(staffListReady);
    staffListReadyRef.current = staffListReady;
    const pendingBioNameRef = useRef(null);
    const runBiometric = async () => {
        if (bioBusy) return;
        setBioBusy(true);
        try {
            const res = await tryBiometricLogin();
            if (res?.staffName) {
                if (!staffListReadyRef.current) {
                    // Staff list still loading — park the win; the effect
                    // below completes login the moment the list arrives.
                    pendingBioNameRef.current = { name: res.staffName, pin: res.pin };
                    return;
                }
                await finishBiometric(res.staffName, res.pin, staffListRef.current);
            }
        } catch { /* silent → PIN fallback */ }
        finally { setBioBusy(false); }
    };
    // First sign-in wins (review 2026-12-09): a Face ID check that answers
    // after a PIN sign-in (or the reverse) must not switch people. Re-arms
    // after a few seconds in case the app turned the sign-in down and this
    // screen is still up.
    const signedInRef = useRef(false);
    const selectOnce = (name) => {
        if (signedInRef.current) return;
        signedInRef.current = true;
        setTimeout(() => { signedInRef.current = false; }, 5000);
        onSelectStaff(name);
    };
    // Guard: the enrolled person must still be on the staff list (could've
    // been removed). Stage B (2026-12-09): the PIN saved with Face ID is also
    // checked by the server — that gives this device its pass, and a PIN an
    // admin has since changed turns Face ID off (use the new PIN once).
    // No connection → let them in as before (Face ID already matched).
    const finishBiometric = async (name, savedPin, list) => {
        const rec = (list || []).find(s => s.name === name);
        if (!rec) return;
        if (!/^\d{4}$/.test(String(savedPin ?? ''))) { selectOnce(name); return; }
        const v = await verifyPin({ pin: savedPin, staffId: rec.id, staffList: list });
        if (v === 'wrong') {
            try { await disableBiometric(); } catch { /* ignore */ }
            setEnrolledFor(null);
            setError(isEs
                ? "Tu PIN cambió. Ingresa tu PIN nuevo para volver a activar Face ID / huella."
                : "Your PIN changed. Enter your new PIN to turn Face ID / fingerprint back on.");
            return;
        }
        if (v === 'locked') {
            setError(isEs ? "Demasiados intentos. Intenta más tarde." : "Too many attempts. Try again later.");
            return;
        }
        selectOnce(name);
    };
    useEffect(() => {
        if (!staffListReady || !pendingBioNameRef.current) return;
        const { name, pin: savedPin } = pendingBioNameRef.current;
        pendingBioNameRef.current = null;
        setBioBusy(true);
        finishBiometric(name, savedPin, staffList).finally(() => setBioBusy(false));
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [staffListReady, staffList]);

    // After a correct PIN, offer to enable biometrics (once) BEFORE finishing
    // login — because logging in unmounts this screen. On the live binary
    // bio.available is false, so this always just logs in (today's behavior).
    const completeLogin = (name, pinValue) => {
        if (bio.available && !enrolledFor && !bioDeclined && pinValue) {
            setEnablePrompt({ name, pin: pinValue });
        } else {
            selectOnce(name);
        }
    };
    const confirmEnableBio = async () => {
        if (!enablePrompt) return;
        const { name, pin: p } = enablePrompt;
        setEnablePrompt(null);
        await enableBiometric({ staffName: name, pin: p });
        selectOnce(name);
    };
    const skipEnableBio = async () => {
        const name = enablePrompt?.name;
        setEnablePrompt(null);
        await markBiometricDeclined();
        if (name) selectOnce(name);
    };

    // On mount: detect biometrics, who this device is enrolled for, and if a
    // returning user IS enrolled, offer the biometric prompt immediately.
    useEffect(() => {
        let alive = true;
        (async () => {
            const [avail, enrolled, declined] = await Promise.all([
                isBiometricAvailable(), getEnrolledStaff(), wasBiometricDeclined(),
            ]);
            if (!alive) return;
            setBio(avail);
            setEnrolledFor(enrolled);
            setBioDeclined(declined);
            if (avail.available && enrolled) runBiometric();
        })();
        return () => { alive = false; };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // 2026-06-24 — GEOMETRY-BASED keypress (the real fix for "tap 1, get 4").
    // iOS WKWebView can route a tap to the WRONG element: its hit-test layer
    // sits offset from the painted keys (the same "shifted touch hit-targets"
    // class the app's own capacitor.config documents for the chat arrow). So
    // per-key onPointerDown fired whatever key iOS *routed* to, not the one
    // under the finger. Fix: stop trusting the routed target. One handler on
    // the lock-screen ROOT catches every tap (pointerdown bubbles up no matter
    // which element iOS mis-routed it to), reads the touch COORDINATES
    // (e.clientX/Y track the real finger position), and maps them to whichever
    // key's PAINTED rect (getBoundingClientRect = current layout) actually
    // contains the point. Geometry can't be fooled by a stale hit-test layer.
    // Taps not over a key fall through, so the recover link / install button
    // keep working normally.
    const handleKeypadPointerDown = (e) => {
        // 2026-07-09 first-run audit: the keypad keys stay MOUNTED under
        // the recover-link / enable-Face-ID overlays, and this geometry
        // hit-tester runs on the lock-screen ROOT — so taps on modal
        // controls that happen to overlap a key's rect were silently
        // typing PIN digits behind the modal. Modals open → keypad off.
        if (showRecover || enablePrompt) return;
        const root = e.currentTarget;
        const x = e.clientX, y = e.clientY;
        if (x == null || y == null) return;
        let target = null;
        for (const b of root.querySelectorAll('button[data-key]')) {
            const r = b.getBoundingClientRect();
            if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) { target = b; break; }
        }
        if (!target) return;                       // not over a key — let it flow
        const key = target.getAttribute('data-key');
        // Light up the CORRECT key (don't rely on iOS :active, which lands on
        // the mis-routed element). Pure DOM toggle → no React re-render.
        target.classList.add('is-keypress');
        setTimeout(() => { try { target.classList.remove('is-keypress'); } catch {} }, 150);
        if (isLocked) return;
        if (/^[0-9]$/.test(key)) { setError(""); setPin(p => p.length < 4 ? p + key : p); }
        else if (key === 'clear') { handleClear(); }
        else if (key === 'ok') { if (pin.length === 4 && staffListReady) handlePinSubmit(); }
    };

    // Physical keyboard (2026-09-26, Andrew: "trying to log into the web
    // version and my pin wont work") — on a laptop people TYPE the PIN, and
    // the keypad only listened for taps/clicks, so typed digits did nothing.
    // Digits (top row or numpad) add, Backspace deletes, Esc clears, Enter
    // submits. Ignored while typing in a real text box (invite-recovery
    // form) and while the "which person are you?" picker is up.
    useEffect(() => {
        const onKey = (e) => {
            if (e.metaKey || e.ctrlKey || e.altKey) return;
            const t = e.target;
            if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
            if (collisionMatches.length > 1) return;
            if (isLocked) return;
            if (/^[0-9]$/.test(e.key)) {
                e.preventDefault();
                setError("");
                setPin(p => p.length < 4 ? p + e.key : p);
            } else if (e.key === 'Backspace') {
                e.preventDefault();
                setPin(p => p.slice(0, -1));
            } else if (e.key === 'Escape') {
                handleClear();
            } else if (e.key === 'Enter') {
                if (pin.length === 4 && staffListReady) { e.preventDefault(); handlePinSubmit(); }
            }
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isLocked, pin, staffListReady, collisionMatches.length]);

    return (
        // 2026-05-27 — lock screen Liquid-Glass refresh.
        // Andrew: "lets make the lock screen with the logo instead of
        // the dd mau. and make the key pad with circle glass buttons."
        // Background switched from mint-50→white to the same soft sage
        // gradient AppShellV2 uses, so the lock screen feels like the
        // entry-point to the same product — not a separate splash.
        // 2026-05-27 Batch G — inline gradient swapped for the shared
        // .ddmau-app-backdrop class so the lock screen matches the rest
        // of the app's backdrop (refined 3-stop gradient + soft radial
        // top-light from Batch A). One source of truth for the canvas.
        // iOS keypad HIT-TARGET fix (2026-06-24, v1.0.131). Andrew: after the
        // first login, every key hits the one BELOW it (press 1 → registers 4).
        // That's a uniform vertical offset between where the keys PAINT and
        // where iOS HIT-TESTS them — the SAME family as the documented
        // chat-send-arrow shift (see capacitor.config.ts ios.scrollEnabled
        // history: "shifted iOS WKWebView touch hit-targets"). Root cause: the
        // lock screen lived in the NATIVE SCROLL LAYER, so WKWebView's
        // scrollView contentInset/offset (ios.contentInset:'always' + a prior
        // keyboard resize from elsewhere in the app) shifted the touch grid off
        // the paint. A JS reload can't reset a NATIVE inset — which is exactly
        // why the earlier OTA fixes (dvh, safe-center, reload-on-logout) didn't
        // make it stick. FIX: take the lock screen OUT of the scroll layer
        // entirely — `position:fixed; inset:0` pins it to the viewport (immune
        // to contentInset/contentOffset/scroll), plain `justify-center` (drop
        // the exotic `safe` keyword WKWebView can paint/hit differently),
        // `overflow-hidden` (nothing scrolls), safe-area padding top+bottom for
        // the notch + home indicator. Paint == hit, every time. The nav already
        // uses position:fixed successfully in this WebView, so it's proven.
        <div className="ddmau-app-backdrop flex flex-col items-center justify-center overflow-hidden p-4"
            onPointerDown={handleKeypadPointerDown}
            style={{ position: 'fixed', inset: 0, paddingTop: 'max(1rem, env(safe-area-inset-top))', paddingBottom: 'max(1rem, env(safe-area-inset-bottom))' }}>
            <div className="text-center mb-4">
                {/* DD Mau logo — the actual brand mark (scooter + lotus
                    over the DD MAU wordmark + VIETNAMESE EATERY tagline).
                    Replaces the previous 🍜 emoji + "DD Mau" text. If
                    the asset 404s the alt text reads as a quiet text
                    fallback. */}
                {/* 2026-05-30 perf — explicit width + height + aspectRatio
                    so the browser reserves the logo slot BEFORE the PNG
                    downloads. Without these, the layout below (PIN keypad)
                    jumps on first paint when the image bytes land. The
                    intrinsic 1:1 ratio matches the source asset; h-28
                    (112px) class still rules the final rendered size. */}
                {/* 2026-06-03 — Andrew: "logo needs to be bigger". Bumped
                    from h-28 (112px) → h-44 (176px) for stronger brand
                    presence on the lock screen. Width/height attrs also
                    bumped so layout reservation matches the rendered size
                    (the perf intent of the explicit dims still holds). */}
                {/* Holding the logo 10s opens the shared-iPad settings
                    sheet (pointer-events restored for that; the keypad
                    hit-tester on the container ignores this area). */}
                <img
                    {...logoHold}
                    src={(import.meta.env.BASE_URL || '/') + 'dd-mau-logo.png'}
                    alt="DD Mau Vietnamese Eatery"
                    width="128"
                    height="128"
                    style={{ ...logoHold.style, aspectRatio: '1 / 1' }}
                    className="mx-auto h-32 w-32 object-contain mb-2 select-none"
                    draggable={false}
                />
                <p className="text-headline text-dd-text-2">{t("staffPortal", language)}</p>
                {sharedOn && (
                    <span className="inline-flex items-center gap-1 mt-1 text-[11px] font-semibold px-2 py-0.5 rounded-full bg-white/70 border border-dd-line text-dd-text-2">
                        🖥️ {language === 'es' ? 'iPad compartido · sin notificaciones' : 'Shared iPad · notifications off'}
                    </span>
                )}
            </div>

            {/* Shared-iPad settings sheet — reached ONLY by the secret
                10s logo hold. Device-level settings, no login needed. */}
            {sharedSheetOpen && (
                <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
                    onClick={() => setSharedSheetOpen(false)} role="dialog" aria-modal="true"
                    onPointerDown={(e) => e.stopPropagation()}>
                    <div className="glass-sheet w-full max-w-xs rounded-2xl p-5 shadow-2xl bg-white" onClick={(e) => e.stopPropagation()}>
                        <h3 className="text-base font-bold text-dd-text mb-1">
                            🖥️ {language === 'es' ? 'iPad compartido' : 'Shared iPad'}
                        </h3>
                        <p className="text-xs text-dd-text-2 mb-4">
                            {language === 'es'
                                ? 'Este dispositivo no recibirá notificaciones y volverá a la pantalla de inicio de sesión tras inactividad.'
                                : 'This device gets no notifications and returns to the login screen after sitting idle.'}
                        </p>
                        <button onClick={toggleSharedMode}
                            className={`w-full px-4 py-3 rounded-xl font-bold text-sm mb-3 border transition ${sharedOn
                                ? 'bg-dd-green text-white border-dd-green'
                                : 'bg-white text-dd-text border-dd-line'}`}>
                            {sharedOn
                                ? (language === 'es' ? 'Modo compartido: ACTIVADO' : 'Shared mode: ON')
                                : (language === 'es' ? 'Modo compartido: desactivado' : 'Shared mode: off')}
                        </button>
                        {sharedOn && (
                            <div className="mb-3">
                                <p className="text-xs font-semibold text-dd-text-2 mb-2">
                                    {language === 'es' ? 'Volver al inicio de sesión tras' : 'Return to login after'}
                                </p>
                                <div className="flex gap-2">
                                    {[1, 2, 5, 10].map((m) => (
                                        <button key={m} onClick={() => pickIdleMinutes(m)}
                                            className={`flex-1 px-2 py-2 rounded-lg text-sm font-bold border transition ${idleMinutes === m
                                                ? 'bg-dd-green text-white border-dd-green'
                                                : 'bg-white text-dd-text-2 border-dd-line'}`}>
                                            {m} min
                                        </button>
                                    ))}
                                </div>
                            </div>
                        )}
                        <button onClick={() => setSharedSheetOpen(false)}
                            className="w-full px-4 py-2.5 rounded-xl text-sm font-semibold bg-dd-bg text-dd-text-2 border border-dd-line">
                            {language === 'es' ? 'Cerrar' : 'Done'}
                        </button>
                    </div>
                </div>
            )}

            {/* Old-native-build banner — 2026-07-08, Andrew: "some staff
                dont have the face id prompt". Face ID lives in the NATIVE
                binary (iOS 1.0.3+ / current Play build); OTA can't deliver
                it, so phones on the old binary get this store-link nudge.
                Non-blocking: PIN login below keeps working. Disappears on
                its own once the phone updates (plugin becomes available). */}
            {isNativeBuildOutdated() && (
                <a
                    href={nativeUpdateUrl()}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="block w-full max-w-sm mb-3 px-4 py-3 rounded-glass-md bg-amber-500 text-white text-center shadow-md active:scale-95 transition"
                >
                    <span className="font-black text-sm">
                        📲 {isEs ? 'Actualización de la app disponible' : 'App update available'}
                    </span>
                    <span className="block text-[12px] font-semibold opacity-95 mt-0.5">
                        {isEs
                            ? 'Toca aquí para actualizar y activar el inicio con Face ID / huella.'
                            : 'Tap here to update and turn on Face ID / fingerprint sign-in.'}
                    </span>
                </a>
            )}

            {collisionMatches.length > 1 ? (
                // Collision picker — two or more staff share this PIN. Force the
                // user to pick which person they are. This protects against the
                // silent identity-mixup that the original code had.
                <div className="w-full max-w-sm">
                    <p className="text-center text-amber-700 font-bold text-sm mb-2">
                        ⚠ {isEs ? `Este PIN lo usan ${collisionMatches.length} personas. ¿Cuál eres tú?` : `This PIN is used by ${collisionMatches.length} people. Which one are you?`}
                    </p>
                    <p className="text-center text-xs text-gray-500 mb-3">
                        {isEs ? "Pídele al gerente que cambie tu PIN para que no se repita." : "Ask a manager to change your PIN so it's not shared."}
                    </p>
                    <div className="space-y-2">
                        {collisionMatches.map(s => (
                            <button key={s.id || s.name} onClick={() => handleCollisionPick(s)}
                                className="glass-keypad-button w-full p-3 rounded-glass-md text-left">
                                <div className="font-bold text-dd-text">{s.name}</div>
                                <div className="text-xs text-dd-text-2">{s.role || ''}{s.location ? ` · ${s.location}` : ''}</div>
                            </button>
                        ))}
                    </div>
                    <button onClick={() => { setCollisionMatches([]); setPin(""); }}
                        className="glass-keypad-button-secondary w-full mt-3 py-2 rounded-glass-md text-dd-text-2 font-bold text-sm">
                        {isEs ? "Cancelar" : "Cancel"}
                    </button>
                </div>
            ) : (
                <>
                    <p className="text-callout-md text-dd-text-2 mb-4">{isEs ? "Ingresa tu PIN" : "Enter your PIN"}</p>

                    {/* Biometric quick-login button — only when this device is
                        enrolled + biometrics available (never on web / current binary). */}
                    {bio.available && enrolledFor && (
                        <button onClick={runBiometric} disabled={bioBusy}
                            className="mb-5 inline-flex items-center gap-2 px-5 py-2.5 rounded-full bg-dd-green text-white font-bold text-sm shadow-sm active:scale-95 disabled:opacity-60">
                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M4 8V6a2 2 0 0 1 2-2h2"/><path d="M4 16v2a2 2 0 0 0 2 2h2"/><path d="M16 4h2a2 2 0 0 1 2 2v2"/><path d="M16 20h2a2 2 0 0 0 2-2v-2"/><path d="M9 10h.01"/><path d="M15 10h.01"/><path d="M9.5 14.5a3.5 3.5 0 0 0 5 0"/></svg>
                            {bioBusy ? (isEs ? "Verificando…" : "Checking…") : (isEs ? `Usar ${bio.type}` : `Use ${bio.type}`)}
                        </button>
                    )}

                    {/* "Enable Face ID?" prompt — shown once after a correct PIN. */}
                    {enablePrompt && (
                        <div className="fixed inset-0 z-[90] bg-black/50 flex items-center justify-center p-5" role="dialog" aria-modal="true">
                            <div className="bg-white rounded-2xl shadow-2xl max-w-xs w-full p-5 text-center">
                                <div className="w-12 h-12 mx-auto mb-3 rounded-full bg-dd-green-50 text-dd-green-700 flex items-center justify-center">
                                    <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M4 8V6a2 2 0 0 1 2-2h2"/><path d="M4 16v2a2 2 0 0 0 2 2h2"/><path d="M16 4h2a2 2 0 0 1 2 2v2"/><path d="M16 20h2a2 2 0 0 0 2-2v-2"/><path d="M9 10h.01"/><path d="M15 10h.01"/><path d="M9.5 14.5a3.5 3.5 0 0 0 5 0"/></svg>
                                </div>
                                <h3 className="text-base font-black text-dd-text">{isEs ? `¿Activar ${bio.type}?` : `Enable ${bio.type}?`}</h3>
                                <p className="text-[13px] text-dd-text-2 mt-1 mb-4">{isEs ? "Inicia sesión más rápido la próxima vez. Tu PIN sigue funcionando." : "Sign in faster next time. Your PIN still works as a backup."}</p>
                                <div className="flex flex-col gap-2">
                                    <button onClick={confirmEnableBio} className="w-full py-2.5 rounded-xl bg-dd-green text-white font-black active:scale-95">{isEs ? `Activar ${bio.type}` : `Enable ${bio.type}`}</button>
                                    <button onClick={skipEnableBio} className="w-full py-2.5 rounded-xl bg-dd-bg text-dd-text-2 font-bold active:scale-95">{isEs ? "Ahora no" : "Not now"}</button>
                                </div>
                            </div>
                        </div>
                    )}
                    {/* PIN dot display — filled green when entered, empty
                        glass circle when waiting. Matches the keypad's
                        circular glass aesthetic. */}
                    <div className="flex gap-3 mb-4">
                        {[0,1,2,3].map(i => (
                            <div key={i}
                                className={`w-3.5 h-3.5 rounded-full transition-all duration-200 ease-out ${
                                    pin.length > i
                                        ? 'bg-dd-green shadow-[0_0_0_2px_rgba(31,122,77,0.18)] scale-110'
                                        : 'bg-white/40 ring-1 ring-inset ring-black/10'
                                }`}
                            />
                        ))}
                    </div>
                    {isLocked && (
                        <div className="mb-3 px-3 py-1.5 rounded-full bg-red-100 border border-red-300 text-red-800 text-xs font-bold">
                            {isEs ? `Bloqueado ${lockSecondsLeft}s` : `Locked ${lockSecondsLeft}s`}
                        </div>
                    )}
                    {/* Connecting indicator — staff list still loading from
                        Firestore. Shown instead of letting a tapped PIN
                        fail/lock during the cold-start window (see the
                        guard in handlePinSubmit). Auto-clears the instant
                        staff load. */}
                    {!staffListReady && !isLocked && (
                        <div className="mb-3 px-3 py-1.5 rounded-full bg-amber-50 border border-amber-200 text-amber-700 text-xs font-bold inline-flex items-center gap-1.5">
                            <span className="inline-block w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse" />
                            {isEs ? "Conectando…" : "Connecting…"}
                        </div>
                    )}
                    {connectingLong && !staffListReady && !isLocked && navigator.onLine !== false && getReliabilityFlag('placeRestore') && (
                        <p data-testid="pin-connecting-hint" className="mb-3 text-xs font-semibold text-dd-text-2 text-center">
                            {isEs ? "Si no cambia, cierra la app y ábrela de nuevo." : "If this stays, close the app and reopen it."}
                        </p>
                    )}
                    {checking && !error && <p className="text-dd-text-2 text-xs mb-2">{isEs ? "Verificando…" : "Checking…"}</p>}
                    {error && !isLocked && <p className="text-red-500 text-xs mb-2">{error}</p>}
                    {/* Apple-Liquid-Glass keypad. Each disc uses
                        .glass-keypad-button (frosted white) /
                        -secondary (Clear, quieter) / -primary (OK,
                        brand green) so the lock screen reads as the
                        same glass family as the rest of the app's
                        chrome. 64×64 hits both Apple HIG (44pt) and
                        Material (48dp) touch targets with room.
                        Andrew 2026-05-28 — "make the buttons more
                        glass like like the apple glass." */}
                    {/* 2026-06-24 — the keys carry NO tap handlers + NO disabled
                        attr. A single geometry-based handler on the lock-screen
                        root (handleKeypadPointerDown) resolves WHICH key was hit
                        from the touch coordinates vs each key's painted rect, so
                        it's immune to iOS routing a tap to the wrong element.
                        `data-key` is how that handler identifies each key; the
                        locked/pin-length rules live in the handler (no `disabled`
                        so a key always receives the geometry hit-test). */}
                    <div className="grid grid-cols-3 gap-4 mt-2">
                        {[1,2,3,4,5,6,7,8,9].map(n => (
                            <button key={n} data-key={n} type="button"
                                className={`glass-keypad-button w-16 h-16 rounded-full text-2xl font-semibold text-dd-text ${isLocked ? 'opacity-40' : ''}`}>
                                {n}
                            </button>
                        ))}
                        <button data-key="clear" type="button"
                            className={`glass-keypad-button-secondary w-16 h-16 rounded-full text-xs font-bold uppercase tracking-wider text-dd-text-2 ${isLocked ? 'opacity-40' : ''}`}>
                            {isEs ? "Borrar" : "Clear"}
                        </button>
                        <button data-key="0" type="button"
                            className={`glass-keypad-button w-16 h-16 rounded-full text-2xl font-semibold text-dd-text ${isLocked ? 'opacity-40' : ''}`}>
                            0
                        </button>
                        {/* OK — brand-green Apple-glass disc once a 4-digit PIN
                            is in. Pre-fill state stays neutral so layout doesn't
                            jump. (Auto-submit also fires on the 4th digit.) */}
                        <button data-key="ok" type="button"
                            className={`w-16 h-16 rounded-full text-sm font-bold ${
                                pin.length === 4 && !isLocked
                                    ? 'glass-keypad-button-primary'
                                    : 'glass-keypad-button-secondary text-dd-text-2/50'
                            }`}>
                            OK
                        </button>
                    </div>
                </>
            )}
            {/* Invite-recovery — quiet, low-emphasis text link under the
                keypad. New hires who closed their onboarding email or lost
                the SMS would otherwise have no self-serve path; today they
                have to text the manager and wait for a manual resend.
                Hidden when the collision picker is up — same reason the
                bottom chrome already hides extra controls there. */}
            {collisionMatches.length <= 1 && (
                <button
                    type="button"
                    onClick={() => setShowRecover(true)}
                    className="mt-4 text-[11px] text-dd-text-2 underline underline-offset-2 hover:text-dd-text active:scale-95">
                    {isEs
                        ? "¿Perdiste tu enlace de onboarding? Tócame para reenviar"
                        : "Lost your onboarding link? Tap to resend"}
                </button>
            )}
            <div className="mt-3">
                <InstallAppButton language={language} compact />
            </div>
            {showRecover && (
                <RecoverInviteModal language={language} onClose={() => setShowRecover(false)} />
            )}
        </div>
    );
}

// ── RecoverInviteModal ──────────────────────────────────────────────────────
// Hire-side invite-recovery flow. Hire types the email address they used
// on their application; we drop a doc into
// /onboarding_invite_recovery_requests/{auto}. The resendOnboardingInvite
// Cloud Function (NOT YET DEPLOYED — see blockingForOwner from this
// audit) listens onCreate, looks up the matching hire by email, mints a
// fresh /onboarding_invites/{token} (or reuses an unexpired one), and
// emails the new link to the address on file. The function must NOT
// echo back whether the email matched — we always show the same
// "request received" UI so the lock screen can't be used as an email-
// enumeration oracle.
//
// Client-side cooldown (60s, same pattern as OnboardingApply) keeps a
// casual attacker from spamming the queue. The localStorage key is
// distinct from the apply form's so the two flows don't trample each
// other.
function RecoverInviteModal({ language, onClose }) {
    const isEs = language === "es";
    const tx = (en, es) => (isEs ? es : en);
    const COOLDOWN_KEY = "ddmau:recoverInviteLastSubmit";
    const COOLDOWN_MS = 60 * 1000;
    const [email, setEmail] = useState("");
    const [submitting, setSubmitting] = useState(false);
    const [done, setDone] = useState(false);
    const [err, setErr] = useState("");

    // Same email regex as src/data/applyForm.js#isValidEmail. Duplicated
    // locally to keep the lock screen bundle from pulling in the apply-
    // form module (which drags in storage SDKs).
    const isValidEmail = (raw) => {
        if (!raw) return false;
        return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(raw).trim());
    };

    const submit = async () => {
        if (submitting) return;
        const normalized = email.trim().toLowerCase();
        if (!isValidEmail(normalized)) {
            setErr(tx("Enter a valid email.", "Escribe un correo válido."));
            return;
        }
        // Cooldown — one recovery request per minute per device. Same
        // pattern as OnboardingApply.jsx so a panicked hire mashing the
        // button doesn't fan out into N duplicate Cloud Function runs.
        try {
            const last = parseInt(localStorage.getItem(COOLDOWN_KEY) || "0", 10) || 0;
            if (Date.now() - last < COOLDOWN_MS) {
                setErr(tx(
                    "You just sent one — wait a moment before sending another.",
                    "Acabas de enviar una — espera un momento antes de enviar otra.",
                ));
                return;
            }
        } catch {}
        setSubmitting(true);
        setErr("");
        try {
            await addDoc(collection(db, "onboarding_invite_recovery_requests"), {
                email: normalized,
                status: "pending",
                requestedAt: serverTimestamp(),
                // Lightweight audit trail — same shape as the apply form's
                // ipHash / userAgent so admin can correlate a request with
                // an existing application in the rare case of abuse.
                userAgent: (typeof navigator !== "undefined" && navigator.userAgent) || "",
                source: "lock_screen",
                language: isEs ? "es" : "en",
            });
            // 2026-07-09 first-run audit: the resendOnboardingInvite Cloud
            // Function referenced above was NEVER BUILT — this queue had no
            // consumer, so hires were promised an email that provably never
            // arrived. Until the CF exists, ping the admins so a HUMAN
            // resends the link (Onboarding → the hire's Invite sheet).
            // Best-effort: the request doc above is the source of truth.
            try {
                await notifyAdmins({
                    type: 'onboarding_recovery',
                    title: { en: '🔑 Onboarding link requested', es: '🔑 Enlace de onboarding solicitado' },
                    body: {
                        en: `${normalized} asked for a fresh onboarding link from the lock screen. Resend it from the Onboarding tab.`,
                        es: `${normalized} pidió un nuevo enlace de onboarding desde la pantalla de bloqueo. Reenvíalo desde Onboarding.`,
                    },
                    link: '/onboarding',
                    createdBy: 'lock_screen_recovery',
                });
            } catch { /* non-fatal — the request doc still exists for review */ }
            try { localStorage.setItem(COOLDOWN_KEY, String(Date.now())); } catch {}
            setDone(true);
        } catch (e) {
            console.error("recovery request failed", e);
            setErr(tx("Could not send. Try again.", "No se pudo enviar. Intenta de nuevo."));
        } finally {
            setSubmitting(false);
        }
    };

    return (
        <div
            onClick={onClose}
            className="fixed inset-0 z-50 bg-black/40 backdrop-blur-sm flex items-center justify-center p-4">
            <div
                onClick={(e) => e.stopPropagation()}
                className="w-full max-w-sm bg-white rounded-2xl border border-gray-200 shadow-xl p-5 space-y-3">
                {done ? (
                    <>
                        <p className="text-4xl text-center">📬</p>
                        <h2 className="text-lg font-black text-dd-green-700 text-center">
                            {tx("Request received", "Solicitud recibida")}
                        </h2>
                        <p className="text-xs text-gray-600 text-center leading-snug">
                            {tx(
                                "Request received — a manager has been notified and will send you a fresh onboarding link soon (usually by text or email).",
                                "Solicitud recibida — un gerente ha sido notificado y te enviará un enlace nuevo pronto (normalmente por mensaje de texto o correo).",
                            )}
                        </p>
                        <button
                            type="button"
                            onClick={onClose}
                            className="w-full py-2.5 rounded-xl bg-dd-green text-white font-bold text-sm active:scale-95">
                            {tx("Close", "Cerrar")}
                        </button>
                    </>
                ) : (
                    <>
                        <h2 className="text-lg font-black text-gray-900 text-center">
                            {tx("Resend onboarding link", "Reenviar enlace de onboarding")}
                        </h2>
                        <p className="text-xs text-gray-600 text-center leading-snug">
                            {tx(
                                "Type the email you used on your job application. We'll email a fresh onboarding link to that address.",
                                "Escribe el correo que usaste en tu solicitud. Enviaremos un enlace nuevo a esa dirección.",
                            )}
                        </p>
                        {/* text-base (16px) prevents iOS Safari zoom-on-focus —
                            same convention as OnboardingApply.jsx#TextInput. */}
                        <input
                            type="email"
                            inputMode="email"
                            autoComplete="email"
                            value={email}
                            onChange={(e) => { setEmail(e.target.value); if (err) setErr(""); }}
                            onKeyDown={(e) => { if (e.key === "Enter") submit(); }}
                            placeholder={tx("you@example.com", "tu@ejemplo.com")}
                            disabled={submitting}
                            className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-base focus:border-dd-green focus:outline-none focus:ring-2 focus:ring-dd-green/30 disabled:opacity-60" />
                        {err && (
                            <p className="text-[11px] text-red-600 text-center">{err}</p>
                        )}
                        <div className="flex gap-2 pt-1">
                            <button
                                type="button"
                                onClick={onClose}
                                disabled={submitting}
                                className="flex-1 py-2.5 rounded-xl bg-white border-2 border-gray-300 text-gray-700 font-bold text-sm active:scale-95 disabled:opacity-60">
                                {tx("Cancel", "Cancelar")}
                            </button>
                            <button
                                type="button"
                                onClick={submit}
                                disabled={submitting}
                                className="flex-[2] py-2.5 rounded-xl bg-dd-green text-white font-bold text-sm shadow-md active:scale-95 disabled:opacity-60">
                                {submitting
                                    ? tx("Sending…", "Enviando…")
                                    : tx("Send link", "Enviar enlace")}
                            </button>
                        </div>
                        <p className="text-[10px] text-gray-400 text-center leading-snug">
                            {tx(
                                "For privacy we don't confirm whether an email is on file. If yours is, the link will arrive.",
                                "Por privacidad no confirmamos si un correo está registrado. Si lo está, el enlace llegará.",
                            )}
                        </p>
                    </>
                )}
            </div>
        </div>
    );
}
