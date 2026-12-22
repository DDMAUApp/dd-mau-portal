// Frontend FCM helper.
//
// Two responsibilities:
//   1. Request notification permission AND fetch the FCM token (one device → one token)
//   2. Persist that token on the user's staff record so the Cloud Function can target it
//
// Tokens are stored as `fcmTokens: [{token, lastSeen}]` on each staff doc inside
// the `config/staff.list` array. Up to 5 tokens per staff (covers phone + tablet
// + laptop). Older tokens get rotated out.
//
// VAPID KEY: get the public key from Firebase Console → Project Settings →
// Cloud Messaging → Web Push certificates → Generate key pair, then paste the
// PUBLIC key string here. Without it, getToken() will fail.
// 2026-06-03 — firebase/messaging is LAZY-LOADED via dynamic import
// inside getMessagingSafely() instead of being at the top level.
// Reason: WKWebView (the Capacitor wrapper) hit a Temporal Dead Zone
// initialization error in the bundled firebase/messaging code that
// crashed the entire app on launch with the cryptic message
// "ReferenceError: Cannot access 'Dp' before initialization." at
// vendor-firebase-*.js. The eager top-level import was causing
// firebase/messaging's module evaluation to run before the rest of
// vendor-firebase had finished setting up its const declarations.
// Moving the import to a dynamic `await import(...)` inside the
// only function that uses it (getMessagingSafely on web) defers
// evaluation until after the rest of the vendor-firebase chunk has
// initialized, fixing the TDZ. Web behaviour is identical - the
// dynamic import resolves synchronously after the first call since
// the chunk is already loaded.
import { DEVICE_ID_KEY, getOrCreateDeviceId } from "./data/deviceId";
import { doc, setDoc, runTransaction, onSnapshot } from "firebase/firestore";
import { nextStaffRev, latestStaffData } from "./data/staffDoc";
import { getReliabilityFlag } from "./data/reliabilityFlags";
import { deviceForm } from "./data/pushStatus";
import { planTokenBinding, notePushOutcome, SKIP_NO_CHANGE_FLAG, deviceOwner } from "./data/noChangeSaves";
import app, { db } from "./firebase";
import { Capacitor } from "@capacitor/core";

// 2026-05-31 — Capacitor wrap. The Firebase web SDK uses a service
// worker for push delivery (firebase-messaging-sw.js). Service
// workers do NOT fire inside the iOS WKWebView or Android WebView
// that Capacitor uses, so on native we MUST switch to the native
// push plugin which talks to APNs (iOS) / native FCM (Android) and
// surfaces tokens that Firebase Admin (used by the dispatchNotification
// Cloud Function) can target without any backend changes.
//
// Web path stays IDENTICAL to before. Native path is added as a
// short-circuit at the top of each public function. Detection is
// safe to call on web — Capacitor.isNativePlatform() returns false
// when the @capacitor/core runtime is not running inside a native
// shell.
function isCapacitorNative() {
    try { return Capacitor.isNativePlatform(); }
    catch { return false; }
}

// Lazy-load the native push plugin so the web build doesn't pull
// in code it never executes. Dynamic import keeps the plugin off
// the web critical path.
//
// 2026-06-03 — v1.1 push wiring Step 1: @capacitor/push-notifications.
//
// The wrapped iOS/Android app uses Capacitor's official push plugin
// (already installed, survived the @capacitor-firebase/messaging
// uninstall). It returns:
//   • iOS: APNs RAW device token (hex, 64 chars), no Firebase needed
//   • Android: FCM registration token (long base64-ish)
//
// Cloud Function will route by platform tag (Step 4):
//   • platform='ios' → send via node-apn directly to APNs HTTP/2
//   • platform='android' or platform=undefined (legacy web) → existing
//     Firebase Admin getMessaging().sendEachForMulticast() path
//
// Step 1 (this commit) just CAPTURES the token and LOGS it. Persistence
// to Firestore is deliberately gated OFF until Step 4 ships - if we
// stored iOS APNs raw tokens before the Cloud Function knows how to
// route them, the existing FCM-only dispatch would try to deliver to
// them via FCM, get "Invalid registration token", and prune every
// iOS token on the next push. So capture-only for now; persistence
// gets enabled in Step 2 (immediately followed by backend Steps 3+4).
async function loadNativePushPlugin() {
    if (!isCapacitorNative()) return null;
    // 2026-06-04 — Android push RE-ENABLED. The 2026-06-03 guard that
    // skipped Android push was a safety net while google-services.json
    // was missing from android/app/. The file is now in place
    // (downloaded via `firebase apps:sdkconfig ANDROID` after registering
    // the Android app in the Firebase project). Verification:
    //   - android/app/google-services.json exists (gitignored, contains
    //     project_id=dd-mau-staff-app, package=com.ddmau.staff, real API key)
    //   - android/build.gradle has the google-services classpath
    //   - android/app/build.gradle conditionally applies the plugin when
    //     the file exists (it now does), so Firebase native SDK initializes
    //     at app start and PushNotifications.register() can safely call
    //     FirebaseMessaging.getInstance() without throwing
    //     IllegalStateException: Default FirebaseApp is not initialized.
    // If Android push starts crashing again, re-add the platform guard
    // and check for the file. Original crash trace was on the
    // CapacitorPlugins background thread — uncatchable from JS.
    try {
        const mod = await import("@capacitor/push-notifications");
        const p = mod.PushNotifications;
        if (!p) return null;
        // 2026-06-03 ROOT-CAUSE FIX: Capacitor's plugin Proxy intercepts
        // ALL property access including `.then`. If we return this Proxy
        // from an async function, JS's Promise.resolve() does a thenable
        // check by accessing `.then` on the Proxy — the Proxy treats it
        // as a method call and forwards to iOS, which throws
        //   "PushNotifications.then() is not implemented on ios"
        // → unhandled rejection → entire push chain dies silently.
        // Fix: bind the 3 methods we actually use into a plain object
        // that has no `.then`. The bound functions properly delegate to
        // the original Proxy for the actual native calls.
        return {
            requestPermissions: p.requestPermissions.bind(p),
            checkPermissions: p.checkPermissions ? p.checkPermissions.bind(p) : null,
            register: p.register.bind(p),
            addListener: p.addListener.bind(p),
            // 2026-06-08 — bind createChannel so we can ENSURE the Android
            // notification channel actually exists. AndroidManifest declares
            // dd_default_channel as the FCM default channel id, but declaring
            // ≠ creating: until the app creates the channel, Android routes
            // pushes to the auto-generated "Miscellaneous" fallback at DEFAULT
            // importance (shows in the shade, no heads-up pop) — and some OEM
            // builds drop a notification whose channelId doesn't exist. The
            // Cloud Function sends android.notification.channelId =
            // "dd_default_channel", so we create that exact channel at HIGH
            // importance below. createChannel is Android-only in the plugin.
            createChannel: p.createChannel ? p.createChannel.bind(p) : null,
            // 2026-12-09 — clear a chat's banners once it's been read.
            getDeliveredNotifications: p.getDeliveredNotifications ? p.getDeliveredNotifications.bind(p) : null,
            removeDeliveredNotifications: p.removeDeliveredNotifications ? p.removeDeliveredNotifications.bind(p) : null,
        };
    } catch (e) {
        console.warn("[push][native] @capacitor/push-notifications import failed:", e?.message);
        return null;
    }
}

// @capacitor/push-notifications uses an EVENT-BASED registration flow,
// not a Promise. Wrap the register() + addListener('registration') dance
// into a Promise that resolves with the token or rejects on timeout/error.
//
//   APNs registration on iOS can take 1-3 seconds on first launch
//   because the OS has to round-trip to Apple. 15s timeout covers
//   slow networks while still giving up before the user notices.
// 2026-12-09 push audit — Android can hand the app a NEW token later (FCM
// rotates them); the wrapper below stops listening after the first one, so a
// rotation went unnoticed and pushes went to the dead token until it was
// pruned. One permanent listener remembers the newest token; the App's push
// self-heal compares it with what the roster holds and re-binds on mismatch.
export const LAST_PUSH_TOKEN_KEY = 'ddmau:lastPushToken';
let _tokenWatchInstalled = false;
function watchNativeTokenChanges(plugin) {
    if (_tokenWatchInstalled) return;
    _tokenWatchInstalled = true;
    try {
        plugin.addListener('registration', (t) => {
            const v = t?.value;
            if (!v) return;
            let prev = null;
            try { prev = localStorage.getItem(LAST_PUSH_TOKEN_KEY); localStorage.setItem(LAST_PUSH_TOKEN_KEY, v); } catch { /* private mode */ }
            if (prev && prev !== v) {
                try { window.dispatchEvent(new CustomEvent('ddmau:pushTokenChanged')); } catch { /* ignore */ }
            }
        }).catch(() => { _tokenWatchInstalled = false; });
    } catch { _tokenWatchInstalled = false; }
}

// 2026-12-09 — one banner per message now (v1.0.535), so a read
// conversation left a pile of banners in Notification Center. Opening a chat
// removes that chat's delivered banners (native app only; best-effort).
export async function clearDeliveredChatNotifications(chatId) {
    if (!chatId) return;
    try {
        if (!window.Capacitor?.isNativePlatform?.()) return;
        const plugin = await loadNativePushPlugin();
        if (!plugin?.getDeliveredNotifications || !plugin?.removeDeliveredNotifications) return;
        const res = await plugin.getDeliveredNotifications();
        const list = Array.isArray(res?.notifications) ? res.notifications : [];
        const mine = list.filter((n) => {
            const d = n?.data || {};
            const cid = d.chatId || d?.data?.chatId || d?.aps?.chatId;
            return cid && String(cid) === String(chatId);
        });
        if (mine.length) await plugin.removeDeliveredNotifications({ notifications: mine });
    } catch { /* older native build / no permission — harmless */ }
}

function registerForNativePush(plugin, timeoutMs = 15000) {
    watchNativeTokenChanges(plugin);
    return new Promise((resolve, reject) => {
        let settled = false;
        let regSub = null;
        let errSub = null;

        const cleanup = () => {
            try { regSub?.remove?.(); } catch {}
            try { errSub?.remove?.(); } catch {}
        };

        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(new Error(`registration timeout after ${timeoutMs}ms`));
        }, timeoutMs);

        // Attach the success + error listeners BEFORE calling register().
        // If register() fires synchronously the events might be missed
        // otherwise. The plugin returns a Promise for addListener that
        // resolves with a handle; we store the handle so cleanup can
        // remove it.
        plugin.addListener('registration', (token) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            cleanup();
            resolve(token?.value || null);
        }).then(h => { regSub = h; }).catch(() => {});

        plugin.addListener('registrationError', (error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            cleanup();
            reject(new Error(error?.error || 'registration error'));
        }).then(h => { errSub = h; }).catch(() => {});

        // Kick off APNs/FCM registration. plugin.register() returns
        // a Promise that resolves IMMEDIATELY after the call dispatches
        // to native - it does NOT wait for the token. The token arrives
        // via the listeners attached above.
        plugin.register().catch(e => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            cleanup();
            reject(e);
        });
    });
}

// ⚠️ REPLACE THIS PLACEHOLDER ⚠️
// Firebase Console → ⚙️ Project Settings → Cloud Messaging tab →
//   "Web configuration" section → Web Push certificates → "Generate key pair"
// Copy the PUBLIC key (starts with B...) and paste it below.
export const VAPID_KEY = "BH2Mtj6Dgfw2X_Mu7e9OzOTVOqx_l6KjgDgc6v98Cq_4ngWZnz3NPYP81mw88_zEY_4tOnKBW2XTScLOrFfNpoQ";

export { planTokenBinding };
// Moved to data/deviceId.js so reports can use it too. Same key, same IDs.

// Stable per-browser identifier. Generated once on first FCM registration
// and persisted to localStorage; used to deduplicate fcmTokens entries by
// PHYSICAL DEVICE (not just by token string). Without this, FCM token
// rotation + the same device appearing in multiple browser contexts (PWA
// install + tab + private window) would each get their own token and
// every push would fire N times on the device. With deviceId dedup, the
// staff record holds at most one token per browser.
// 2026-08-25 — tell the UI "this device's token is persisted for <staffName>".
// fcmTokens is deliberately EXCLUDED from App's staffList shape-hash (so token
// writes don't re-render every heavy tab), which meant the components that
// read me.fcmTokens off React state (EnableNotificationsHeaderButton pill,
// EnableNotificationsBanner) never saw a successful first-ever registration
// and kept showing "Refresh notifications" all session. They now listen for
// this event. Fired ONLY on confirmed persistence (transaction wrote, or the
// token was already in Firestore) — never on failure.
function notifyPushBound(staffName) {
    try {
        window.dispatchEvent(new CustomEvent('ddmau:pushBound', { detail: { staffName } }));
    } catch { /* non-browser env */ }
}


// ── Binding a token to a person ──────────────────────────────────────────────
// Reads the live doc and changes only fcmTokens. Never React state: at startup
// that's the seed list, and writing it back reset real PINs (2026-05-09).
// setOutcome tells the caller where the body got to: 'wrote' | 'already-bound' |
// 'skipped' (doc missing or person not on the roster). A transaction can succeed
// without saving anything, so callers must not treat that as bound (2026-08-25).
async function runTokenTransaction({ staffName, token, deviceId, platform, tokenKind, tag, claim }, setOutcome, isStale) {
    await runTransaction(db, async (tx) => {
        setOutcome('skipped'); // reset: retries re-run the body
        if (isStale?.()) return; // that person signed out or switched while this waited
        // Turned into a store iPad while this waited (Admin switch): never bind.
        if (isSharedDeviceModeEnabled()) return;
        const ref = doc(db, "config", "staff");
        const snap = await tx.get(ref);
        if (!snap.exists()) {
            console.warn(`${tag} config/staff doc missing, skipping write`);
            return;
        }
        const liveList = (snap.data() || {}).list || [];
        const plan = planTokenBinding(liveList, staffName, token, deviceId, platform, tokenKind, Date.now(), { claim: claim === true });
        if (!plan.found) {
            console.warn(`${tag} ${staffName} not found in live staff list, skipping write`);
            return;
        }
        // Someone else's phone/iPad: leave it with them (see deviceOwner).
        if (plan.ownedBy) {
            setOutcome('owned-by-other', plan.ownedBy);
            return;
        }
        // Nothing to write: no pointless snapshot fan-out to every listener. A
        // swept entry on someone else's record still counts as something to write.
        if (plan.alreadyBound) {
            setOutcome('already-bound');
            return;
        }
        if (plan.sweepCount > 0) {
            console.log(`${tag} swept ${plan.sweepCount} cross-staff token entries for device ${deviceId.slice(0, 8)}…`);
        }
        tx.set(ref, { list: plan.nextList, rev: nextStaffRev(snap.data()) });
        setOutcome('wrote');
    });
}

// How long a boot check waits to hear the server before using the cached roster.
const ROSTER_CONFIRM_WAIT_MS = 3000;
// Our own token writes this page may not be in the latest snapshot yet: sign out
// and back in quickly and the roster still shows the entry just removed. So after
// any of them, every bind on this page runs the transaction.
let _tokensTouchedThisPage = false;
// A later bind or removal replaces an earlier bind's pending server check.
let _bindEpoch = 0;
// Listeners still open from a boot check. A sign-out closes them, since offline they
// would otherwise stay open for the life of the page.
const _openChecks = new Set();
function closeOpenChecks() { [..._openChecks].forEach((release) => release()); }

// True when the transaction can be skipped. Only for the boot path with the flag
// on. Any doubt returns false, and the transaction decides as it always did.
//
// Its own listener because App's has no includeMetadataChanges: when the roster
// hasn't changed since last session, the SDK never fires again after the cached
// event, so a server answer can't be seen there. It shares App's target, so it
// costs no extra reads, and a listener doesn't hold the write line.
//
// On the cached fallback the listener stays until the server answers. A skip the
// server disagrees with runs the transaction then, so a stale cache can only delay
// a binding, not lose it. The usual case is a token pruned while the app was closed.
function checkAlreadyBound(args, epoch) {
    const { staffName, token, deviceId, platform, tokenKind, tag, claim } = args;
    const isBound = (data) => planTokenBinding((data || {}).list, staffName, token, deviceId, platform, tokenKind, Date.now(), { claim: claim === true }).alreadyBound;
    return new Promise((resolve) => {
        let stop = null;
        let serverData = null;
        let heard = false;     // the server has answered, or the listener died
        let cachedData = null;
        let onHeard = null;    // set once a skip rests on the cached roster
        let timer = null;
        const release = () => { _openChecks.delete(release); try { stop?.(); } catch { /* already gone */ } stop = null; };
        _openChecks.add(release);
        const decide = () => {
            clearTimeout(timer);
            if (heard) {
                release();
                let bound = false;
                try { bound = !!serverData && isBound(serverData); } catch { bound = false; }
                if (bound) notePushOutcome('already-bound');
                resolve(bound);
                return;
            }
            let bound = false;
            try { bound = isBound(cachedData || latestStaffData()); } catch { bound = false; }
            if (!bound) { release(); resolve(false); return; }
            notePushOutcome('already-bound:cache');
            onHeard = verifyLater;
            resolve(true);
        };
        const verifyLater = async () => {
            release();
            if (epoch !== _bindEpoch) return;
            let bound = false;
            try { bound = !!serverData && isBound(serverData); } catch { bound = false; }
            if (bound) { notePushOutcome('cache-confirmed'); return; }
            let outcome = 'skipped';
            let owner = null;
            try {
                await runTokenTransaction(args, (o, extra) => { outcome = o; owner = o === 'owned-by-other' ? extra : null; }, () => epoch !== _bindEpoch);
                if (outcome === 'owned-by-other') {
                    recordPushResult({ ok: false, reason: 'owned-by-other', owner }, staffName);
                    try { window.dispatchEvent(new CustomEvent('ddmau:deviceOwnedByOther', { detail: { staffName, owner } })); } catch { /* non-browser */ }
                }
                if (outcome === 'wrote') _tokensTouchedThisPage = true;
                notePushOutcome(`late-rebind:${outcome}`);
                if (outcome !== 'skipped' && outcome !== 'owned-by-other') notifyPushBound(staffName);
            } catch (e) {
                notePushOutcome('late-rebind:error');
                console.warn(`${tag} rebind after server check failed:`, e?.message);
            }
        };
        const hear = (data) => {
            serverData = data;
            heard = true;
            if (onHeard) onHeard();
            else decide();
        };
        try {
            stop = onSnapshot(doc(db, "config", "staff"), { includeMetadataChanges: true }, (snap) => {
                if (heard) return;
                const exists = snap.exists();
                const m = snap.metadata;
                if (m && !m.fromCache && !m.hasPendingWrites) hear(exists ? snap.data() : null);
                else if (exists) cachedData = snap.data();
            }, () => { if (!heard) hear(null); });
            if (heard) { release(); return; }
        } catch {
            resolve(false);
            return;
        }
        timer = setTimeout(decide, ROSTER_CONFIRM_WAIT_MS);
    });
}

async function bindTokenToStaff(args, setOutcome, bootCheck) {
    const epoch = ++_bindEpoch;
    const counting = bootCheck === true && getReliabilityFlag(SKIP_NO_CHANGE_FLAG);
    if (counting && !_tokensTouchedThisPage) {
        let bound = false;
        try { bound = await checkAlreadyBound(args, epoch); } catch { bound = false; }
        // The check can wait up to 3 seconds. If someone signed out or switched
        // meanwhile, this bind is stale, and running it would take the token from
        // the person now on this device.
        if (epoch !== _bindEpoch) {
            setOutcome('skipped');
            return;
        }
        if (bound) {
            setOutcome('already-bound');
            return;
        }
    }
    let last = 'skipped';
    try {
        await runTokenTransaction(args, (o, extra) => { last = o; setOutcome(o, extra); });
        if (counting) notePushOutcome(`tx:${last}`);
    } catch (e) {
        if (counting) notePushOutcome('tx:error');
        throw e;
    } finally {
        // On a failed commit too: it may still have landed.
        if (last === 'wrote') _tokensTouchedThisPage = true;
    }
}

// Resolve with `fallback` if `promise` hasn't settled in `ms`.
const PERMISSION_CHECK_MS = 8000;
const PERMISSION_PROMPT_MS = 120000;   // a person may sit on the Allow box
function withTimeout(promise, ms, fallback) {
    let t;
    return Promise.race([promise, new Promise((r) => { t = setTimeout(() => r(fallback), ms); })]).finally(() => clearTimeout(t));
}

// 2026-12-19 — this device's REAL notification setting, without prompting:
// 'granted' | 'denied' | 'default' (never asked) | 'unsupported'.
// The phone app has no browser `Notification` object, so every reminder that
// read it saw "unsupported" and stayed hidden in the app.
export async function getPushPermission() {
    if (!isCapacitorNative()) return typeof Notification === 'undefined' ? 'unsupported' : Notification.permission;
    try {
        // 2026-12-22: capped. A check that never answered used to stall the
        // alerts screen, its status report AND sign-in registration for good.
        const r = await withTimeout((async () => {
            const plugin = await loadNativePushPlugin();
            if (!plugin?.checkPermissions) return 'unsupported';
            return (await plugin.checkPermissions())?.receive;
        })(), PERMISSION_CHECK_MS, 'timeout');
        if (r === 'unsupported' || r === 'timeout') return r;
        return r === 'granted' || r === 'denied' ? r : 'default';
    } catch (e) {
        console.warn('[push] checkPermissions failed:', e?.message);
        return 'unsupported';
    }
}

// iPhone only: opens DD Mau's page in the Settings app (Capacitor hands any
// non-app address to iOS). Android has no such address — we show the steps.
export function openPhoneSettings() {
    if (!isCapacitorNative() || Capacitor.getPlatform() !== 'ios') return false;
    window.location.href = 'app-settings:';
    return true;
}

let messagingInstance = null;
// Module-level flag for one-shot legacy SW cleanup (see enableFcmPush).
let _swCleanedUp = false;

// Native push registration. Mirrors the web enableFcmPush — request
// permission, fetch the device token, write it onto the staff record
// in the same `fcmTokens` array that web tokens go into. Firebase
// Admin in the dispatchNotification Cloud Function routes pushes to
// EITHER kind of token transparently (the SDK figures out APNs vs
// FCM per token), so no backend changes are needed.
//
// We tag each entry with `platform: 'ios' | 'android'` so admins
// can see at a glance which device is on which OS. Also stamps a
// `nativeWrap: true` so a future Capacitor migration can identify
// installs that came in via the native shell vs the browser.
// v1.1 push wiring Step 1 — CAPTURE-ONLY mode.
//
// This function runs on Capacitor native after sign-in. It:
//   1. Loads @capacitor/push-notifications dynamically
//   2. Requests notification permission (iOS shows the system prompt)
//   3. Calls register() and waits for the platform-native token via
//      the 'registration' event (APNs raw on iOS, FCM on Android)
//   4. Logs the token to console with [push][native] markers so we
//      can see it in Safari Web Inspector and Xcode console
//   5. DOES NOT persist to Firestore yet (see persistence-gate
//      comment below)
//
// Persistence-gate (why we don't write to Firestore here yet):
//   The Cloud Function dispatchNotification currently only knows
//   how to deliver via Firebase Admin getMessaging().sendEachForMulticast().
//   That call REJECTS APNs raw tokens with "Invalid registration token"
//   and the CF then prunes the token from the staff record. If we
//   stored iOS APNs tokens here NOW, every push attempt would prune
//   every iOS token immediately and we'd never get push working.
//
//   Steps 3+4 of the v1.1 plan add node-apn to the Cloud Function
//   and split tokens by platform tag before sending. Once those land,
//   Step 2 of this plan enables the runTransaction below to actually
//   write the token. Until then, capture+log only.
async function enableNativePush(staffName, staffList, setStaffList, opts = {}) {
    console.log('[push][native] step 1: loadNativePushPlugin');
    const plugin = await loadNativePushPlugin();
    console.log('[push][native] step 1 result:', plugin ? 'plugin loaded' : 'NULL');
    if (!plugin) return { ok: false, reason: "native-plugin-missing" };

    // 1) Permission. requestPermissions() shows the system prompt
    //    on first call; later calls return the current state. The
    //    permResult shape is { receive: 'granted' | 'denied' | 'prompt' }.
    let permResult;
    // 2026-12-19 (Andrew): our own "required for work" screen comes BEFORE
    // the phone's Allow box — iPhone shows that box once, ever, and its words
    // can't be changed. So the app's automatic calls pass noPrompt: on a
    // phone that was never asked they stop here, and AlertsOffScreen's button
    // asks. Tablets never see that screen, so they still ask right away.
    if (opts.noPrompt && deviceForm() === 'phone') {
        const before = await getPushPermission();
        if (before === 'default') return { ok: false, reason: 'not-asked-yet' };
        if (before === 'timeout') return { ok: false, reason: 'permission-check-timeout' };
    }
    try {
        console.log('[push][native] step 2: requestPermissions');
        permResult = await withTimeout(plugin.requestPermissions(), PERMISSION_PROMPT_MS, { receive: 'timeout' });
        console.log('[push][native] step 2 result:', JSON.stringify(permResult));
    } catch (e) {
        console.warn("[push][native] requestPermissions THREW:", e?.message, e?.stack);
        return { ok: false, reason: "permission-error" };
    }
    if (permResult?.receive === 'timeout') return { ok: false, reason: 'permission-timeout' };
    if (permResult?.receive !== "granted") {
        return { ok: false, reason: "permission-denied" };
    }

    // 1b) Ensure the Android notification channel EXISTS before any push
    //     can arrive. Root cause of "no Android notifications" (2026-06-08):
    //     the Cloud Function targets channelId "dd_default_channel" and the
    //     manifest declares it as the FCM default — but nothing ever created
    //     the channel, so on Android 13 pushes fell back to the unnamed
    //     "Miscellaneous" channel at DEFAULT importance (no heads-up banner),
    //     and could be suppressed outright on some OEM builds. Creating it
    //     here at HIGH importance makes pushes POP as banners under a "DD Mau
    //     Alerts" channel that matches the Cloud Function's channelId.
    //     Android-only; createChannel is null on iOS (guarded). Idempotent —
    //     creating an existing channel is a no-op, so re-running each sign-in
    //     is safe. Rides OTA (no native rebuild needed).
    if (Capacitor.getPlatform() === "android" && plugin.createChannel) {
        try {
            await plugin.createChannel({
                id: "dd_default_channel",
                name: "DD Mau Alerts",
                description: "Chat messages, schedule changes, and urgent alerts",
                importance: 4,   // IMPORTANCE_HIGH → heads-up banner + sound
                visibility: 1,   // VISIBILITY_PUBLIC → full content on lock screen
                sound: "default",
                vibration: true,
                lights: true,
            });
            console.log("[push][native] ensured dd_default_channel (importance=HIGH)");
        } catch (e) {
            console.warn("[push][native] createChannel failed (non-fatal):", e?.message);
        }
    }

    // 1c) Someone else's phone/iPad (see deviceOwner): stop before
    //     registering, so a borrowed device doesn't re-register and run a
    //     transaction on every roster change. Uses the roster on hand; the
    //     transaction below re-checks against the server when it does run.
    if (staffName && !opts.claim) {
        try {
            let cached = null;
            try { cached = localStorage.getItem(LAST_PUSH_TOKEN_KEY); } catch { cached = null; }
            const owner = deviceOwner((latestStaffData() || {}).list, staffName, cached, getOrCreateDeviceId(), Capacitor.getPlatform());
            if (owner) {
                try { window.dispatchEvent(new CustomEvent('ddmau:deviceOwnedByOther', { detail: { staffName, owner } })); } catch { /* non-browser */ }
                return { ok: false, reason: 'owned-by-other', owner };
            }
        } catch { /* unsure: register as before */ }
    }

    // 2) Register with APNs (iOS) or FCM (Android) and wait for
    //    the token via the event listener wrapped in a Promise.
    let token;
    try {
        console.log('[push][native] step 3: register + wait for token');
        token = await registerForNativePush(plugin);
        console.log('[push][native] step 3 result:', token
            ? `token captured len=${token.length} prefix=${token.slice(0, 32)}…`
            : 'NO TOKEN');
    } catch (e) {
        console.warn("[push][native] register THREW:", e?.message);
        return { ok: false, reason: "register-failed", error: e?.message };
    }
    if (!token) return { ok: false, reason: "no-token" };
    try { localStorage.setItem(LAST_PUSH_TOKEN_KEY, token); } catch { /* private mode */ }

    // 3) Persistence — Step 2 LIVE (2026-06-03).
    //    Backend (dispatchNotification + functions/apns.js) is now wired
    //    with the 3 APNs secrets attached. iOS tokens land in Firestore
    //    tagged with platform='ios' + tokenKind='apns_raw' so the
    //    dispatcher routes them to node-apn (HTTP/2) instead of FCM.
    //    Android tokens get platform='android' + tokenKind='fcm' and
    //    still go through Firebase Admin getMessaging().
    //
    //    SAME transactional pattern as the FCM enableFcmPush path
    //    below — read live staff doc, mutate ONLY this user's
    //    fcmTokens, cross-staff sweep on deviceId. Prevents the
    //    2026-05-09 PIN-corruption class of bug.
    const platform = Capacitor.getPlatform(); // 'ios' | 'android' | 'web'
    const tokenKind = platform === 'ios' ? 'apns_raw' : 'fcm';
    console.log('[push][native] step 4: persisting platform=' + platform +
        ' tokenKind=' + tokenKind + ' for staff=' + staffName);

    if (staffName) {
        const deviceId = getOrCreateDeviceId();
        // Outcome of the transaction body: 'wrote' | 'already-bound' |
        // 'skipped' (doc missing / staff not in roster). A transaction can
        // "succeed" without persisting anything — callers must not latch
        // those as bound (2026-08-25).
        let persistOutcome = 'skipped';
        let owner = null;
        try {
            await bindTokenToStaff({ staffName, token, deviceId, platform, tokenKind, tag: '[push][native]', claim: opts.claim === true },
                (o, extra) => { persistOutcome = o; owner = o === 'owned-by-other' ? extra : null; }, opts.bootCheck);
            if (persistOutcome === 'owned-by-other') {
                // Borrowed device: the owner keeps it. App shows "This iPad
                // gets <owner>'s alerts" with a "This is mine now" button.
                try { window.dispatchEvent(new CustomEvent('ddmau:deviceOwnedByOther', { detail: { staffName, owner } })); } catch { /* non-browser */ }
                return { ok: false, reason: 'owned-by-other', owner, platform };
            }
            // 2026-07-27: no post-commit setStaffList mirror here — App's
            // /config/staff onSnapshot delivers the committed write through
            // its shape-hash dedupe (fcmTokens excluded). UI that reads
            // fcmTokens (notification pill/banner) is told via the
            // ddmau:pushBound event instead (2026-08-25).
            if (persistOutcome === 'skipped') {
                console.warn('[push][native] persist transaction was a no-op (staff not found)');
                return { ok: true, token, platform, tokenKind, persisted: false, reason: 'staff-not-found' };
            }
            console.log('[push][native] persist OK (' + persistOutcome + ')');
            notifyPushBound(staffName);
            return { ok: true, token, platform, tokenKind, persisted: true };
        } catch (e) {
            console.warn("[push][native] persist (transactional) failed:", e?.message, e?.stack);
            return { ok: true, token, platform, tokenKind, persisted: false, persistError: e?.message };
        }
    }

    return { ok: true, token, platform, tokenKind, persisted: false, reason: 'no-staffName' };
}
// Cached firebase/messaging module ref. Loaded once via dynamic
// import then reused. The first call pays the dynamic-import cost
// (very small — the chunk is already in the vendor-firebase bundle
// fetched at app start), subsequent calls are instant.
let _fbMessagingMod = null;
async function loadFirebaseMessagingMod() {
    if (_fbMessagingMod) return _fbMessagingMod;
    try {
        // Dynamic import — defers firebase/messaging's module-init
        // code until first call. See top-of-file comment for the
        // TDZ bug this works around.
        _fbMessagingMod = await import("firebase/messaging");
        return _fbMessagingMod;
    } catch (e) {
        console.warn("firebase/messaging dynamic import failed:", e?.message);
        return null;
    }
}

async function getMessagingSafely() {
    if (messagingInstance) return messagingInstance;
    try {
        const mod = await loadFirebaseMessagingMod();
        if (!mod) return null;
        if (!(await mod.isSupported())) return null;
        messagingInstance = mod.getMessaging(app);
        return messagingInstance;
    } catch (e) {
        console.warn("FCM not available in this environment:", e);
        return null;
    }
}

/**
 * Request permission AND fetch the FCM token. Persists the token on the user's
 * staff record. Safe to call multiple times — duplicate tokens are de-duped,
 * and the lastSeen timestamp gets refreshed on each call.
 *
 * @param {string} staffName — current staff member's display name
 * @param {Array} staffList — full staff list (current state)
 * @param {Function} setStaffList — UNUSED since 2026-07-27 (kept so the 6+
 *   call sites don't all need touching): the post-commit roster mirror was
 *   removed — App's /config/staff onSnapshot delivers the committed write
 *   through its shape-hash dedupe, and no UI reads fcmTokens off React state.
 * @param {{bootCheck?: boolean}} [opts] — bootCheck: App's automatic call after a
 *   boot. With flag skipNoChangeTx on, it may skip the transaction when the token
 *   is already bound. A person tapping a button never passes it: they're asking
 *   for the save, often because pushes stopped.
 * @param {boolean} [opts.noPrompt] — automatic calls: never open the phone's
 *   Allow box on a phone that hasn't been asked (AlertsOffScreen does that).
 * @returns {Promise<{ok: boolean, reason?: string, token?: string}>}
 */
// 2026-12-22: the last result is kept on the device so the device report
// (deviceRegistry.js) can say WHY a phone isn't connected.
export const LAST_PUSH_RESULT_KEY = 'ddmau:lastPushResult';
export function readLastPushResult() {
    try { return JSON.parse(localStorage.getItem(LAST_PUSH_RESULT_KEY) || 'null'); } catch { return null; }
}
export async function enableFcmPush(staffName, staffList, setStaffList, opts = {}) {
    let r;
    try {
        r = await enableFcmPushInner(staffName, staffList, setStaffList, opts);
    } catch (e) {
        r = { ok: false, reason: 'threw', error: e?.message };
        recordPushResult(r, staffName);
        throw e;
    }
    recordPushResult(r, staffName);
    return r;
}
function recordPushResult(r, staffName) {
    try {
        const reason = r?.ok ? (r.persisted === false ? (r.reason || 'not-saved') : 'connected') : (r?.reason || 'unknown');
        localStorage.setItem(LAST_PUSH_RESULT_KEY, JSON.stringify({ reason, owner: r?.owner || null, staffName: staffName || null, at: Date.now() }));
    } catch { /* private mode */ }
}
async function enableFcmPushInner(staffName, staffList, setStaffList, opts = {}) {
    // Explicit shared-iPad mode (see setSharedDeviceMode): this device
    // must NEVER hold a push token — the counter iPad chiming with one
    // staffer's personal notifications is the whole problem. Checked
    // before any plugin/permission work so the OS permission prompt
    // never even appears on a shared device.
    if (isSharedDeviceModeEnabled()) {
        return { ok: false, reason: 'shared-device-mode' };
    }
    // Native short-circuit. On iOS / Android via Capacitor we use the
    // native push plugin instead of the web FCM SDK + service worker.
    // The plugin emits an FCM token (Android) or APNs token (iOS) that
    // Firebase Admin can target server-side without any backend code
    // changes — dispatchNotification's existing fan-out works as-is.
    // We tag the stored token with `platform` so admins can tell a
    // phone install apart from a browser install when triaging
    // delivery issues.
    // 2026-06-03 — v1.1 push wiring Step 1: native registration enabled
    // in CAPTURE-ONLY mode. The plugin (@capacitor/push-notifications)
    // requests permission, registers with APNs/FCM, captures the
    // token, and logs it. It does NOT persist to Firestore yet —
    // the Cloud Function can't route iOS APNs raw tokens until
    // Step 4 lands.
    //
    // Outer try/catch protects React's render cycle from a
    // synchronous throw inside the plugin path. If anything goes
    // wrong, we log + return ok:false; the rest of the app loads
    // normally as if push were disabled.
    if (isCapacitorNative()) {
        console.log('[push][native] === entering enableNativePush (Step 1 capture-only) ===');
        try {
            const r = await enableNativePush(staffName, staffList, setStaffList, opts);
            console.log('[push][native] enableNativePush returned:', JSON.stringify(r));
            return r;
        } catch (e) {
            console.warn('[push][native] enableNativePush THREW (caught at gate):', e?.message, e?.stack);
            return { ok: false, reason: 'native-threw', error: e?.message };
        }
    }
    if (typeof Notification === "undefined") {
        return { ok: false, reason: "no-notification-api" };
    }
    if (Notification.permission === "denied") {
        return { ok: false, reason: "permission-denied" };
    }
    if (!VAPID_KEY || VAPID_KEY === "REPLACE_WITH_VAPID_PUBLIC_KEY") {
        console.warn("VAPID key not configured — FCM disabled. See src/messaging.js.");
        return { ok: false, reason: "no-vapid-key" };
    }

    // Permission first
    if (Notification.permission !== "granted") {
        const result = await Notification.requestPermission();
        if (result !== "granted") return { ok: false, reason: "permission-denied" };
    }

    const messaging = await getMessagingSafely();
    if (!messaging) return { ok: false, reason: "messaging-unsupported" };

    // Register the FCM service worker on its DEDICATED scope. CRITICAL:
    // the PWA SW (src/pwa.js → /sw.js) registers at scope "/" for offline
    // caching. A browser allows only ONE active SW per scope — registering
    // FCM at scope "/" too means the two SWs stomp on each other on every
    // page load, and whichever registers SECOND invalidates the first's
    // push subscription. That kills the FCM token within seconds of being
    // issued (observed 2026-05-14 in Cloud Function logs: token works for
    // ~50s of pushes, then `registration-token-not-registered`).
    //
    // Firebase's canonical scope for messaging is
    // `/firebase-cloud-messaging-push-scope` — a dedicated namespace that
    // doesn't conflict with the PWA SW's scope "/". Push events arrive at
    // the SW regardless of scope (they come over the push subscription,
    // not fetch interception), so narrowing scope here has no functional
    // downside.
    //
    // BASE_URL is "/" in production (custom domain at apex) and "/" in dev,
    // so the resulting scope is "/firebase-cloud-messaging-push-scope".
    const swUrl = (import.meta.env.BASE_URL || "/") + "firebase-messaging-sw.js";
    const swScope = (import.meta.env.BASE_URL || "/") + "firebase-cloud-messaging-push-scope";
    let swRegistration = null;
    if ("serviceWorker" in navigator) {
        try {
            // Legacy cleanup: devices that registered before the
            // dedicated-scope fix have a firebase-messaging-sw.js
            // registration at scope "/" colliding with the PWA SW.
            // Find and unregister it before installing the new one at
            // the dedicated scope — otherwise the orphaned registration
            // sits there indefinitely.
            //
            // FIX (review 2026-05-14, perf): idempotent — only walk
            // registrations the FIRST time we successfully complete this
            // step in a session. enableFcmPush gets re-fired on every
            // staffList length change (App.jsx FCM init effect), and
            // re-walking every SW registration each time was real cost
            // on devices that haven't had a legacy registration since
            // their last cold-launch wipe.
            if (!_swCleanedUp) {
                try {
                    const all = await navigator.serviceWorker.getRegistrations();
                    for (const r of all) {
                        const sw = r.active || r.installing || r.waiting;
                        if (!sw || !sw.scriptURL) continue;
                        if (!sw.scriptURL.includes("firebase-messaging-sw.js")) continue;
                        if (r.scope === swScope) continue;  // keep the correct one
                        await r.unregister();
                        console.log("[FCM] unregistered legacy SW at scope", r.scope);
                    }
                    _swCleanedUp = true;
                } catch (e) {
                    console.warn("FCM legacy SW cleanup failed (non-fatal):", e);
                    // Don't set _swCleanedUp — we'll retry on the next call.
                }
            }
            swRegistration = await navigator.serviceWorker.register(swUrl, { scope: swScope });
        } catch (e) {
            console.warn("FCM service worker register failed:", e, "url=", swUrl, "scope=", swScope);
            return { ok: false, reason: "sw-register-failed" };
        }
    }

    let token = null;
    try {
        const mod = await loadFirebaseMessagingMod();
        if (!mod) return { ok: false, reason: "fb-messaging-load-failed" };
        token = await mod.getToken(messaging, {
            vapidKey: VAPID_KEY,
            serviceWorkerRegistration: swRegistration,
        });
    } catch (e) {
        console.warn("FCM getToken failed:", e);
        return { ok: false, reason: "get-token-failed" };
    }
    if (!token) return { ok: false, reason: "no-token" };

    // Persist token on staff record. CRITICAL: read the LIVE Firestore staff
    // doc inside a transaction and modify only ONE field (this user's
    // fcmTokens). Do NOT use React state as the base — on app startup
    // staffList is still DEFAULT_STAFF (the seed) before the Firestore
    // snapshot arrives, and writing that back wiped real PINs to seed
    // values. This was the 2026-05-09 PIN-corruption root cause.
    if (staffName) {
        const deviceId = getOrCreateDeviceId();
        // Mirror the native path's outcome tracking (2026-08-25): a
        // transaction can "succeed" without persisting (staff missing), and
        // the old code returned a bare {ok:true} even when the CATCH ran —
        // App latched that as bound and never retried.
        let persistOutcome = 'skipped';
        let persistError = null;
        try {
            await bindTokenToStaff({ staffName, token, deviceId, tag: '[FCM]' },
                (o) => { persistOutcome = o; }, opts.bootCheck);
            // 2026-07-27: no post-commit setStaffList mirror here — App's
            // /config/staff onSnapshot delivers the committed write through
            // its shape-hash dedupe (fcmTokens excluded). UI that reads
            // fcmTokens (notification pill/banner) is told via the
            // ddmau:pushBound event instead (2026-08-25).
        } catch (e) {
            console.warn("FCM token persist (transactional) failed:", e);
            persistError = e?.message || String(e);
        }
        if (persistOutcome === 'wrote' || persistOutcome === 'already-bound') {
            notifyPushBound(staffName);
            return { ok: true, token, persisted: true };
        }
        return { ok: true, token, persisted: false, ...(persistError ? { persistError } : { reason: 'staff-not-found' }) };
    }

    return { ok: true, token, persisted: false, reason: 'no-staffName' };
}

/**
 * Subscribe to foreground messages — when the app is open, FCM delivers via
 * onMessage instead of the SW. Returns an unsubscribe function.
 */
export async function onForegroundMessage(handler) {
    // Native short-circuit. On iOS / Android the native push plugin
    // emits a `pushNotificationReceived` event when the app is in the
    // foreground (background pushes are surfaced by the OS itself and
    // don't enter the JS bridge unless tapped). We adapt the event
    // shape to match the FCM web SDK so the in-app handler doesn't
    // need to branch.
    if (isCapacitorNative()) {
        // v1.1 Step 1: wire foreground listener for native pushes.
        // @capacitor/push-notifications fires 'pushNotificationReceived'
        // when the app is in foreground. (When backgrounded, the OS
        // shows the push and the JS bridge only gets called if the
        // user taps it — that fires 'pushNotificationActionPerformed',
        // which we wire later in Step 2 for deep-link routing.)
        let plugin;
        try {
            plugin = await loadNativePushPlugin();
        } catch {
            return () => {};
        }
        if (!plugin) return () => {};
        try {
            const sub = await plugin.addListener('pushNotificationReceived', (notification) => {
                console.log('[push][native] foreground notif:', notification?.title);
                handler({
                    notification: {
                        title: notification?.title,
                        body: notification?.body,
                    },
                    data: notification?.data || {},
                });
            });
            return () => { try { sub?.remove?.(); } catch {} };
        } catch (e) {
            console.warn('[push][native] addListener pushNotificationReceived THREW:', e?.message);
            return () => {};
        }
    }
    const messaging = await getMessagingSafely();
    if (!messaging) return () => {};
    const mod = await loadFirebaseMessagingMod();
    if (!mod) return () => {};
    return mod.onMessage(messaging, handler);
}

/**
 * Native push TAP routing (#1, 2026-06-16). When a user taps a closed/
 * background push on iOS/Android, the plugin fires
 * 'pushNotificationActionPerformed'. We read the data.deepLink the Cloud
 * Function set and hand the target tab to the caller (App.jsx dispatches the
 * 'ddmau:navigate' window event). No-op on web — web taps are handled by the
 * FCM service worker's notificationclick (postMessage / ?deepLink=). Returns
 * an unsubscribe function.
 */
// ── Cold-launch-safe push-tap routing (2026-07-14) ───────────────────────────
// PROBLEM: tapping a push while the app is FULLY CLOSED cold-launches it, and
// the native `pushNotificationActionPerformed` event can fire BEFORE React
// mounts and attaches its handler — so the deep-link was dropped and the app
// opened to Home instead of the tapped chat/task/shift. (The web cold-open path
// already handled this via ?deepLink=; native had no equivalent.)
//
// FIX: register the native listener ONCE, as early as possible (initEarly-
// PushTapCapture, called from main.jsx before first paint). It routes the tap
// to the live handler if App has attached one, else STASHES it; onPushTap-
// Navigate then drains the stash the moment App attaches. Exactly ONE native
// listener exists (no double-fire), and taps are de-duped by notification id so
// a Capacitor event replay can't navigate twice.
let _pushTapHandler = null;       // App's live navigate handler, or null
let _pendingTapDeepLink = null;   // a tap captured before the handler attached
let _earlyTapWired = false;       // native listener registered exactly once
const _seenTapIds = new Set();    // de-dupe replayed tap events

function _routePushTap(data) {
    let tab = data?.deepLink || data?.tab || null;
    if (!tab) return;
    // 2026-08-11 (chat forensics C4) — compose the conversation id into the
    // tab string so the whole existing handler chain (pending buffer,
    // dedupe, App.jsx go()) carries it without a signature change. App.jsx
    // splits it back out via parseChatDeepLink. Old payloads without
    // chatId route exactly as before.
    if (tab === 'chat' && data?.chatId) tab = `chat:${data.chatId}`;
    // De-dupe: a replayed/duplicate tap for the same notification must not
    // navigate twice. Fall back to the tab string when no id is present.
    const id = String(data?.notifId || data?.id || data?.['gcm.message_id'] || data?.google?.['message_id'] || data?._nativeId || `tab:${tab}`);
    if (_seenTapIds.has(id)) return;
    _seenTapIds.add(id);
    if (_seenTapIds.size > 50) { _seenTapIds.clear(); _seenTapIds.add(id); } // cap the set
    if (typeof _pushTapHandler === 'function') _pushTapHandler(String(tab));
    else _pendingTapDeepLink = String(tab);
}

/**
 * Register the native tap listener ONCE, as early as possible so a cold-launch
 * tap is captured even before React mounts. Safe to call multiple times (guarded)
 * and on web (no-op). Call from main.jsx during boot.
 */
export async function initEarlyPushTapCapture() {
    if (_earlyTapWired || !isCapacitorNative()) return;
    _earlyTapWired = true;
    try {
        const plugin = await loadNativePushPlugin();
        if (!plugin) { _earlyTapWired = false; return; } // allow a later retry
        await plugin.addListener('pushNotificationActionPerformed', (event) => {
            // 2026-09-25 chat review #1 — Android puts the message id on
            // notification.id, not in data; pass it so the de-dupe keys on
            // the notification instead of the tab.
            try { _routePushTap({ ...(event?.notification?.data || {}), _nativeId: event?.notification?.id }); }
            catch (e) { console.warn('[push][native] tap route failed:', e?.message); }
        });
    } catch (e) {
        _earlyTapWired = false; // let onPushTapNavigate retry
        console.warn('[push][native] early tap capture failed:', e?.message);
    }
}

/**
 * App wires its 'ddmau:navigate' dispatcher here. Sets the live handler and
 * DRAINS any tap captured before mount. No-op on web (web taps come via the SW
 * / ?deepLink=). Returns an unsubscribe that detaches the handler.
 */
export async function onPushTapNavigate(handler) {
    if (!isCapacitorNative()) return () => {};
    _pushTapHandler = typeof handler === 'function' ? handler : null;
    // Ensure the single native listener exists (in case initEarly… hasn't run
    // yet or failed) — this never adds a second listener (guarded).
    try { await initEarlyPushTapCapture(); } catch { /* best-effort */ }
    // Deliver a tap that arrived before we were ready.
    if (_pendingTapDeepLink && typeof _pushTapHandler === 'function') {
        const dl = _pendingTapDeepLink;
        _pendingTapDeepLink = null;
        try { _pushTapHandler(dl); } catch { /* ignore */ }
    }
    return () => { if (_pushTapHandler === handler) _pushTapHandler = null; };
}

/**
 * 2026-05-24 audit fix — disableFcmPush.
 *
 * Reverses what enableFcmPush did for this device. Used by:
 *   - Manual logout (App.jsx onLogout)
 *   - Idle re-lock (App.jsx idle timer)
 *   - Cold-launch wipe (App.jsx module-load handler)
 *
 * Why this exists: WITHOUT it, the device's FCM token stays bound to the
 * previously-signed-in staff member in /config/staff. Pushes addressed to
 * that staff (chat messages, shift offers, urgent alerts) keep ringing on
 * THIS device's lockscreen even though the device is now PIN-locked and
 * available to a different physical user. That's an information leak on
 * shared iPads (Webster front-of-house tablet, Maryland prep iPad), and
 * potentially a privacy issue on personal phones that get handed off.
 *
 * What it does:
 *   1. deleteToken() — tells FCM to invalidate this device's token so the
 *      server stops trying to push to it (also rotates the SW push
 *      subscription so a new sign-in gets a fresh binding).
 *   2. Removes the matching entry (by deviceId OR by token string) from
 *      the prior staff's fcmTokens array. Transactional so it doesn't
 *      clobber concurrent edits to the same /config/staff doc.
 *
 * Safe to call multiple times and safe to call when not signed in
 * (no-ops cleanly).
 */

// ── Shared-device vs personal-phone policy (2026-07-09) ─────────────
// Andrew: personal iPhones were losing push because the idle-relock
// token drop (a privacy guard built for the SHARED STORE IPADS — so
// last night's staffer doesn't get pushes on the counter iPad) fired
// on phones too, and a personal phone is locked most of the day.
// Andrew asked "how do you know what's a shared iPad?" — this is the
// rule, by form factor:
//   • iPhone / Android PHONE → personal → KEEP the token through
//     lock/idle; it drops only on a real logout.
//   • iPad, Android tablet, or any web browser (kiosks, desktops)
//     → shared posture → keep today's drop-on-relock guard.
// No native plugin needed (@capacitor/device would force a store
// build): the user agent distinguishes these reliably in WKWebView /
// Android WebView. Anything ambiguous defaults to SHARED — the safe
// side is dropping a token too eagerly, never leaking one.
// ── Explicit shared-iPad mode (2026-07-12) ──────────────────────────
// Andrew: "in the home screen there is a secret button that when held
// for 10 secs it activates shared iPad mode and stays there every
// reopen of the app." A device-local flag that OVERRIDES the form-
// factor heuristic below. While on: enableFcmPush refuses to register
// (no token, no OS permission prompt), any existing token for the
// signed-in staff is purged at activation, and the relock token-drop
// guard applies. Persisted in localStorage — survives app close,
// relaunch, and reboot on both WKWebView and Android WebView; cleared
// only by holding the same secret button again (or app reinstall).
const SHARED_MODE_KEY = 'ddmau:sharedDeviceMode';

// 2026-12-22 (Laura's iPhone): shared mode is for STORE iPads only. On a
// phone it can't be turned on, and a phone that already has it (the old
// hidden 10-second hold worked anywhere) gets it switched off here, so the
// phone connects for alerts again at the next sign-in.
export function isPhoneApp() {
    try { return isCapacitorNative() && deviceForm() === 'phone'; } catch { return false; }
}
export function isSharedDeviceModeEnabled() {
    try {
        if (localStorage.getItem(SHARED_MODE_KEY) !== '1') return false;
        if (isPhoneApp()) {
            localStorage.removeItem(SHARED_MODE_KEY);
            console.warn('[shared] shared mode was on for a phone; turned off');
            return false;
        }
        return true;
    } catch { return false; }
}

// Toggle the mode. On enable, purge this device's push token for the
// currently signed-in staff so notifications stop immediately (not
// just at the next relock).
export async function setSharedDeviceMode(on, staffName) {
    if (on && isPhoneApp()) return { ok: false, reason: 'phone' };
    try {
        if (on) localStorage.setItem(SHARED_MODE_KEY, '1');
        else localStorage.removeItem(SHARED_MODE_KEY);
    } catch { /* private-mode storage failure — mode just won't stick */ }
    // 2026-07-22 (sticker audit M7): let live effects react to the toggle.
    // App.jsx's printer keep-awake cadence + screen wake-lock read this mode
    // once when their effects ran, so flipping shared mode mid-session did
    // nothing (no wake lock, wrong cadence) until an app relaunch.
    try { window.dispatchEvent(new CustomEvent('ddmau:sharedModeChanged', { detail: { on } })); } catch { /* SSR */ }
    if (on && staffName) {
        try { await disableFcmPush(staffName); } catch { /* best-effort purge */ }
    }
    return { ok: true };
}

export function isSharedDevice() {
    try {
        if (isSharedDeviceModeEnabled()) return true; // explicit mode wins
        if (!Capacitor.isNativePlatform()) return true; // web/PWA/kiosk
        // 2026-07-12 (Andrew: "some staff have their own iPad they do the
        // schedule on — I only want to designate iPads I want to"): the
        // old form-factor rule treated EVERY native iPad / Android tablet
        // as shared, which dropped personal iPads' push tokens on each
        // relock. Native devices are now PERSONAL unless the explicit
        // shared-iPad mode above is turned on (secret 10s hold on the
        // login-screen logo or the home greeting).
        return false;
    } catch {
        return true; // unsure → shared (fail toward privacy)
    }
}

// Remove THIS device's push-token entries from EVERY staff record.
// Used when shared-iPad mode is turned on from the LOGIN screen (nobody
// signed in): the iPad may hold tokens for several past users — a
// per-staff disableFcmPush can't reach them all. Same transaction + rev
// protocol as disableFcmPush.
export async function purgeDeviceTokensAllStaff() {
    _tokensTouchedThisPage = true;
    _bindEpoch += 1;
    closeOpenChecks();
    const deviceId = (() => {
        try { return localStorage.getItem(DEVICE_ID_KEY); } catch { return null; }
    })();
    if (!deviceId) return;
    try {
        const messaging = await getMessagingSafely();
        if (messaging) {
            const mod = await loadFirebaseMessagingMod();
            if (mod) await mod.deleteToken(messaging);
        }
    } catch { /* best-effort SW-side delete */ }
    try {
        await runTransaction(db, async (tx) => {
            const ref = doc(db, "config", "staff");
            const snap = await tx.get(ref);
            if (!snap.exists()) return;
            const list = (snap.data() || {}).list || [];
            let changed = false;
            const nextList = list.map((s) => {
                const existing = Array.isArray(s?.fcmTokens) ? s.fcmTokens : null;
                if (!existing || existing.length === 0) return s;
                const filtered = existing.filter((t) => !(t?.deviceId && t.deviceId === deviceId));
                if (filtered.length === existing.length) return s;
                changed = true;
                return { ...s, fcmTokens: filtered };
            });
            if (!changed) return;
            tx.set(ref, { list: nextList, rev: nextStaffRev(snap.data()) });
        });
    } catch (e) {
        console.warn("[FCM] purgeDeviceTokensAllStaff failed (non-fatal):", e?.message);
    }
}

export async function disableFcmPush(prevStaffName) {
    _tokensTouchedThisPage = true;
    _bindEpoch += 1;
    closeOpenChecks();
    const deviceId = (() => {
        try { return localStorage.getItem(DEVICE_ID_KEY); }
        catch { return null; }
    })();
    // Tell FCM to drop this token on the SW side. Best-effort — we still
    // try to clean the Firestore entry even if this fails.
    try {
        const messaging = await getMessagingSafely();
        if (messaging) {
            const mod = await loadFirebaseMessagingMod();
            if (mod) await mod.deleteToken(messaging);
        }
    } catch (e) {
        console.warn("[FCM] deleteToken failed (non-fatal):", e?.message);
    }
    // 2026-05-24 audit fix: clear the cached messaging singleton + SW
    // cleanup flag so a subsequent enableFcmPush (e.g. the NEXT staff
    // signing in on this shared iPad) gets a fresh Messaging instance
    // and re-runs the legacy SW unregister walk. Without this, the
    // module-level cache retained a reference to the now-deleted
    // token's instance, and getToken would briefly serve a cached
    // stale token under the new staff's record before re-minting.
    messagingInstance = null;
    _swCleanedUp = false;
    if (!prevStaffName) return;
    if (!deviceId) return; // nothing to clean up — we never registered
    try {
        await runTransaction(db, async (tx) => {
            const ref = doc(db, "config", "staff");
            const snap = await tx.get(ref);
            if (!snap.exists()) return;
            const list = (snap.data() || {}).list || [];
            const idx = list.findIndex((s) => s.name === prevStaffName);
            if (idx === -1) return;
            const meRec = list[idx];
            const existing = Array.isArray(meRec.fcmTokens) ? meRec.fcmTokens : [];
            const filtered = existing.filter((t) => {
                if (!t || !t.token) return false;
                if (t.deviceId && t.deviceId === deviceId) return false;
                return true;
            });
            if (filtered.length === existing.length) return; // no-op
            const nextList = list.map((s, i) =>
                i === idx ? { ...s, fcmTokens: filtered } : s
            );
            tx.set(ref, { list: nextList, rev: nextStaffRev(snap.data()) });
        });
    } catch (e) {
        console.warn("[FCM] disableFcmPush write failed (non-fatal):", e?.message);
    }
}
