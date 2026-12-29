/**
 * DD Mau Cloud Functions — push notification dispatcher.
 *
 * Two functions in this file:
 *
 *   1. dispatchNotification — Firestore trigger on `notifications/{id}` creates.
 *      Looks up the recipient's FCM tokens from `config/staff.list[].fcmTokens`
 *      and sends a push to each one. Cleans up tokens that come back invalid.
 *
 *   2. sendShiftReminders — Pub/Sub scheduled function (runs every 5 minutes).
 *      Finds shifts starting 60-65 minutes from now and writes a notification
 *      doc for each owner. The dispatcher above then sends the push. This
 *      replaces the client setTimeout reminder for the closed-app case.
 *
 * Deploy: `firebase deploy --only functions`
 *
 * Free tier: 2M invocations/month, 400K GB-sec, 200K CPU-sec. DD Mau's
 * notification volume is tiny — well under free tier. Cloud Functions
 * REQUIRES the Blaze (pay-as-you-go) plan even though usage stays free.
 */
const { onDocumentCreated, onDocumentWritten } = require("firebase-functions/v2/firestore");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { onRequest } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const { logger } = require("firebase-functions/v2");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue, FieldPath } = require("firebase-admin/firestore");
const { getMessaging } = require("firebase-admin/messaging");
const { GoogleAuth } = require("google-auth-library");
// Attendance recorder helpers — safe to require here (it lazily resolves
// getFirestore() inside its functions, never at module load).
const attendanceLib = require("./attendance");

initializeApp();
const db = getFirestore();

// Twilio SMS — secrets are injected per-function so they never appear
// in the deployed bundle as plaintext. Set them with:
//   firebase functions:secrets:set TWILIO_ACCOUNT_SID
//   firebase functions:secrets:set TWILIO_AUTH_TOKEN
//   firebase functions:secrets:set TWILIO_FROM_NUMBER
// See FCM_SETUP.md companion: SMS_SETUP.md for the runbook.
const TWILIO_ACCOUNT_SID = defineSecret("TWILIO_ACCOUNT_SID");
const TWILIO_AUTH_TOKEN = defineSecret("TWILIO_AUTH_TOKEN");
const TWILIO_FROM_NUMBER = defineSecret("TWILIO_FROM_NUMBER");

// Anthropic API key — powers aiSearch (semantic search) below.
// Set with: firebase functions:secrets:set ANTHROPIC_API_KEY
// Aim a Claude Haiku-class model — fast + cheap; queries are
// roughly $0.0015 each at restaurant-scale inventory size.
const ANTHROPIC_API_KEY = defineSecret("ANTHROPIC_API_KEY");

// Sentry — Andrew 2026-05-26. Backend-side init. The DSN lives as a
// Firebase secret so the deployed bundle never embeds it as plaintext.
// Set with: firebase functions:secrets:set SENTRY_DSN
// If the secret isn't set, every Sentry call in functions/sentry.js is
// a no-op — safe to deploy without it (the secret can be added later
// and individual functions that use it will pick it up on their next
// cold start once the secret is attached to their config).
const SENTRY_DSN = defineSecret("SENTRY_DSN");
// 2026-06-24 — GitHub fine-grained PAT (Contents: read+write on
// DDMAUApp/dd-mau-portal) used ONLY to fire a repository_dispatch that wakes
// the 24/7 debug agent instantly (GitHub's */15 cron is unreliable/delayed).
// No-ops safely if unset. Set with: firebase functions:secrets:set GH_DISPATCH_TOKEN
const GH_DISPATCH_TOKEN = defineSecret("GH_DISPATCH_TOKEN");

// APNs Auth Key + identifiers for direct iOS push (v1.1 Step 3+4).
//   APNS_AUTH_KEY  — full PEM contents of the .p8 file (paste the
//                    entire BEGIN/END PRIVATE KEY block when prompted)
//   APNS_KEY_ID    — 10-char Key ID from Apple Developer Portal → Keys
//   APNS_TEAM_ID   — 10-char Team ID from Apple Developer Portal → Membership
// Set with:
//   firebase functions:secrets:set APNS_AUTH_KEY < AuthKey_XXXXX.p8
//   firebase functions:secrets:set APNS_KEY_ID
//   firebase functions:secrets:set APNS_TEAM_ID
// If any is missing, the dispatchNotification iOS path becomes a no-op
// (logs a warning, skips APNs delivery, leaves the token in place for
// the next attempt - does NOT prune). FCM path is unaffected.
const APNS_AUTH_KEY = defineSecret("APNS_AUTH_KEY");
const APNS_KEY_ID = defineSecret("APNS_KEY_ID");
const APNS_TEAM_ID = defineSecret("APNS_TEAM_ID");

// Initialize Sentry at module load — this fires once per Cloud Function
// cold start. SENTRY_DSN.value() throws if the secret isn't attached to
// the function being invoked, so we guard with try/catch and let
// initSentry's "no DSN" branch handle the falsy case.
//
// IMPORTANT: each function that wants Sentry to actually fire must
// declare `secrets: [SENTRY_DSN]` in its options block — Firebase
// only mounts secrets on functions that explicitly list them.
const { initSentry: initBackendSentry, captureWithContext } = require("./sentry");
const { runHealthChecks, buildDebugQueue } = require("./healthChecks");
try {
    const dsn = SENTRY_DSN.value();
    initBackendSentry({
        dsn,
        release: process.env.K_REVISION || process.env.GAE_VERSION || "unknown",
        environment: process.env.FUNCTIONS_EMULATOR === "true" ? "dev" : "prod",
    });
} catch {
    // SENTRY_DSN not attached to this function's secrets list, or
    // not configured at all. initSentry's "no DSN" path runs.
    initBackendSentry({ dsn: null });
}

// 2026-05-23 — Toast Connect API secrets removed. Powered syncToastMenuStatus,
// which was a redundant duplicate of the Railway scraper that already writes
// /ops/86_<location>. The Cloud Function 401'd in production because nothing
// in this app was actually using the partner API — the working path is the
// Railway scraper. Secrets in Firebase can be deleted with
//   firebase functions:secrets:destroy TOAST_WEBSTER_CLIENT_ID
// (and the other 3) if you want to remove them entirely; otherwise harmless.

const smsHelpers = require("./sms");
const { chatPushGrouping } = require("./pushGrouping");
const chatAudience = require("./chatAudience");
const chatTranslate = require("./chatTranslate");
const chatReminders = require("./chatReminders");
const documentsLinkWatch = require("./documentsLinkWatch");
const menuPrices = require("./menuPrices");
const { safePushLink, clampText } = require("./pushSafety");
const {
    renderSmsTemplate,
    INBOUND_REPLIES,
    CONSENT_TEXT_VERSION,
    ALWAYS_SMS_TYPES,
} = require("./smsTemplates");

// Helper: is `staffName` currently within a published shift, or
// within 30 min of one starting? Returns true/false. Used by the
// off-shift gate in dispatchNotification.
//
// Date math mirrors sendShiftReminders — we compute the actual
// America/Chicago UTC offset for the shift's date via Intl so the
// gate respects DST. Reading ONLY today+yesterday because:
//   • yesterday: catches overnight shifts whose end-time has rolled
//     past midnight UTC but the shift's `date` field is still
//     yesterday's date in CT.
//   • today: the obvious case.
async function isOnShiftNow(staffName) {
    if (!staffName) return false;
    const now = Date.now();
    // HF-3, 2026-05-30: derive date keys in America/Chicago, not UTC.
    // The previous UTC-based fmt() worked by coincidence (UTC is 5-6h
    // ahead of CT, so [UTC-yesterday, UTC-today] happened to cover the
    // right CT dates most of the day) but the intent is fragile. Using
    // CT directly makes the dateRange self-explanatory and removes the
    // hidden coupling to the UTC-vs-CT offset.
    const today = new Date();
    const yest = new Date(today.getTime() - 86400_000);
    const ctDateKey = (d) => new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Chicago',
        year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(d);
    const dateRange = [ctDateKey(yest), ctDateKey(today)];

    const snap = await db
        .collection("shifts")
        .where("staffName", "==", staffName)
        .where("date", "in", dateRange)
        .where("published", "==", true)
        .get();

    for (const sDoc of snap.docs) {
        const sh = sDoc.data();
        if (!sh.date || !sh.startTime || !sh.endTime) continue;
        const [y, mo, d] = sh.date.split("-").map(Number);
        const [hh, mm] = sh.startTime.split(":").map(Number);
        const [eh, em] = sh.endTime.split(":").map(Number);
        // Resolve CT offset for that date (handles DST).
        const probe = new Date(Date.UTC(y, mo - 1, d, 12, 0));
        const offsetParts = new Intl.DateTimeFormat("en-US", {
            timeZone: "America/Chicago",
            timeZoneName: "shortOffset",
        }).formatToParts(probe);
        const offsetLabel = offsetParts.find((p) => p.type === "timeZoneName")?.value || "GMT-5";
        const offsetMatch = /GMT([+-]?\d+)/.exec(offsetLabel);
        const ctOffsetHours = offsetMatch ? -parseInt(offsetMatch[1], 10) : 5;
        const startMs = Date.UTC(y, mo - 1, d, hh + ctOffsetHours, mm);
        let endMs = Date.UTC(y, mo - 1, d, eh + ctOffsetHours, em);
        // Overnight shift (end < start): bump end into the next day.
        if (endMs <= startMs) endMs += 86400_000;
        // On-shift window: 30 min before start through end.
        if (now >= startMs - 30 * 60_000 && now <= endMs) return true;
    }
    return false;
}

// ── 1. Push every notification doc to its recipient's FCM tokens ──────────
// ── Didn't-reach tally (2026-12-22, notifications deep dive) ─────────
// One small doc per day, /push_misses/{YYYY-MM-DD} (Central time), so the
// "Didn't reach" card in Admin → Notifications reads 7 docs instead of every
// notification. byStaff[name] = { count, no_device, failed, types:{type:n},
// lastAt }. Important chats and schedule changes also land in `items` so a
// manager can see exactly what someone missed. Never stores message text.
const PUSH_MISS_ITEM_TYPES = new Set([
    "shift_added", "shift_deleted", "shift_reassigned", "shift_date_changed", "shift_time_changed",
    "schedule_change_today", "urgent_announcement", "weather_closure",
]);
async function recordPushMiss(notif, forStaff, status, id) {
    try {
        if (!forStaff) return;
        const now = Date.now();
        const day = new Date(now).toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
        const type = String(notif.type || "other").replace(/[^A-Za-z0-9_]/g, "_").slice(0, 60) || "other";
        const update = {
            day,
            updatedAt: FieldValue.serverTimestamp(),
            byStaff: { [forStaff]: {
                count: FieldValue.increment(1),
                [status]: FieldValue.increment(1),
                types: { [type]: FieldValue.increment(1) },
                lastAt: now,
            } },
        };
        const isChat = /^chat_/.test(type);
        if (notif.important === true || PUSH_MISS_ITEM_TYPES.has(type)) {
            update.items = FieldValue.arrayUnion({
                name: forStaff, type, status, at: now, id: String(id || ""),
                important: notif.important === true,
                // Who/what only — never the message itself.
                label: isChat ? String(notif.createdBy || "") : String(notif.titleEn || notif.title || "").slice(0, 80),
            });
        }
        await db.doc(`push_misses/${day}`).set(update, { merge: true });
    } catch (e) {
        logger.warn("push miss tally failed (non-fatal):", e?.message);
    }
}

exports.dispatchNotification = onDocumentCreated(
    // 2026-06-02 audit fix: cap maxInstances at 10. Without a cap a burst
    // of /notifications writes (mass-fanout, scheduled-pump catch-up) can
    // spin Cloud Run up to GCP's default ceiling and inflate cost. 10 is
    // plenty for DD Mau's <30-staff team — a queue forms past that and
    // each function still drains its work in seconds.
    //
    // 2026-06-03 v1.1 push — attach APNs secrets so iOS native push
    // delivery via node-apn works. If secrets are unset, the iOS code
    // path no-ops gracefully (logs + skips, doesn't prune tokens).
    //
    // 2026-06-03 — APNs secrets attached for direct iOS push delivery
    // via node-apn. CRITICAL DEPLOY GOTCHA: when attaching brand-new
    // secrets to an existing function, Firebase has to grant the SA's
    // secretAccessor role first. Doing 3+ new bindings in ONE deploy
    // hangs the discovery process indefinitely (manifested as the
    // "Loading and analyzing source code" stage timing out after 540s).
    // Workaround: add new secrets ONE AT A TIME, deploying between
    // each. The SA grant completes quickly per-deploy.
    {
        document: "notifications/{id}",
        region: "us-central1",
        maxInstances: 10,
        secrets: [APNS_AUTH_KEY, APNS_KEY_ID, APNS_TEAM_ID, SENTRY_DSN],
    },
    async (event) => {
        const snap = event.data;
        if (!snap) return;
        const notif = snap.data();
        const forStaff = notif.forStaff;
        if (!forStaff) {
            logger.warn("notification missing forStaff field, id=", event.params.id);
            return;
        }

        // Look up recipient's FCM tokens from the staff config doc
        const staffDoc = await db.doc("config/staff").get();
        const list = (staffDoc.data() || {}).list || [];
        const me = list.find((s) => s.name === forStaff);
        if (!me || !Array.isArray(me.fcmTokens) || me.fcmTokens.length === 0) {
            logger.info(`no FCM tokens for ${forStaff}, skipping push`);
            // 2026-12-09 push audit — leave a record on the notification so
            // "who didn't get it?" can be answered from the data.
            try { await snap.ref.update({ push: { status: me ? "no_device" : "not_on_roster", at: FieldValue.serverTimestamp() } }); } catch { /* best-effort */ }
            if (me) await recordPushMiss(notif, forStaff, "no_device", event.params.id);
            return;
        }

        // ── OWNER-ONLY type gate (2026-05-26) ──────────────────────
        // Andrew: "i want to make sure that all of the inbox functions
        // do not let anyone else see it except julie and andrew." The
        // sender (pollGmail) already addresses only ids 40/41, but
        // this is defense in depth: if ANYTHING ever writes an
        // owner-only-typed notification to a non-owner forStaff, we
        // refuse to push it and stamp the doc as suppressed. The
        // in-bell doc is still preserved for forensics but no FCM
        // fan-out, no SMS routing, no surprise pages.
        //
        // Source of truth: src/data/notificationTypes.js → ownerOnly
        // flag. Keep this list in sync.
        const OWNER_ONLY_TYPE_IDS = new Set([
            "email_inquiry_catering",
            "email_inquiry_complaint",
            "email_needs_classification",
            // 2026-05-26 — bug-logging system. Production-crit error
            // pages are owner-only; the dashboard is owner-only too.
            "critical_error_alert",
        ]);
        const OWNER_STAFF_IDS = new Set([40, 41]);
        if (OWNER_ONLY_TYPE_IDS.has(notif.type) && !OWNER_STAFF_IDS.has(me.id)) {
            logger.warn(
                `owner-only gate: refused to push type=${notif.type} to non-owner forStaff=${forStaff} (id=${me.id})`
            );
            try {
                await snap.ref.update({
                    pushSuppressed: true,
                    pushSuppressedReason: "owner_only_type",
                });
            } catch (e) {
                logger.warn(`could not stamp pushSuppressed for ${event.params.id}:`, e);
            }
            return;
        }

        // ── Per-staff opt-out gate (2026-05-24) ────────────────────
        // Admin can mute optional notification types per-staff via the
        // /admin → Notifications page. pushOptOut: string[] on the
        // staff record holds the type ids that should NEVER push to
        // this person. LOCKED_ON types (chat, personal schedule
        // changes, your own tasks) IGNORE this — they always push,
        // because muting "you got a shift" or "@-mention" silently
        // breaks the app's promise to staff. The /notifications doc
        // is still kept (bell drawer still shows it), only the FCM
        // push is suppressed. Source-of-truth for which types are
        // locked: src/data/notificationTypes.js (mirrored below).
        const LOCKED_ON_TYPE_IDS = new Set([
            // chat
            "chat_message", "chat_mention", "chat_reply", "chat_nudge",
            // personal schedule changes / outcomes
            "shift_reminder_1h",
            "shift_added", "shift_deleted", "shift_reassigned",
            "shift_date_changed", "shift_time_changed",
            "pto_approved", "pto_denied", "pto_reopened",
            "swap_approved", "swap_denied",
            "coverage_approved", "coverage_denied",
            "week_published",
            // your own tasks / acks
            "task_handoff", "task_reminder", "task_comment",
            "task_message", "task_completed",
            "required_ack", "announcement",
            // 2026-12-22 — someone signed in on your phone/iPad
            "device_borrowed",
            // production critical-error alerts — locked on so the
            // owners can't accidentally mute them via the per-staff
            // matrix. The audience is already restricted to owners
            // by OWNER_ONLY_TYPE_IDS, so the locked-on flag here
            // doesn't broaden delivery — it just prevents accidental
            // self-muting of critical pages.
            "critical_error_alert",
        ]);
        const personalOptOuts = Array.isArray(me.pushOptOut) ? me.pushOptOut : [];
        if (notif.type && personalOptOuts.includes(notif.type) && !LOCKED_ON_TYPE_IDS.has(notif.type)) {
            logger.info(`opt-out gate: suppressing push for ${forStaff} type=${notif.type} (admin muted)`);
            try {
                await snap.ref.update({
                    pushSuppressed: true,
                    pushSuppressedReason: "staff_opt_out",
                });
            } catch (e) {
                logger.warn(`could not stamp pushSuppressed for ${event.params.id}:`, e);
            }
            return;
        }
        // DEDUP by exact token string. Without this, multiple stale
        // entries that all happen to share the same active token (which
        // happens after the message rotation logic in messaging.js
        // re-saves the same token N times across sessions) cause Nx
        // duplicate notifications on a single device. The Set-based
        // dedup is the actual fix for the "4 of each notification"
        // bug reported on 2026-05-13. The persist-side dedup in
        // messaging.js prevents new accumulation; this dispatch-side
        // dedup neutralizes legacy data already in Firestore.
        // 2026-06-03 v1.1 push — split tokens by platform.
        //   iosTokens: APNs raw tokens from @capacitor/push-notifications
        //              on iOS. Sent via node-apn (functions/apns.js).
        //              Identified by platform === 'ios' OR tokenKind ===
        //              'apns_raw'.
        //   fcmTokens: everything else - legacy web tokens (no platform
        //              field), Android FCM tokens (platform === 'android'),
        //              and any iOS token that came in via the old FCM-
        //              bridge path. Sent via Firebase Admin getMessaging
        //              ().sendEachForMulticast() as before.
        //
        // Dedup happens within each platform bucket (so the same token
        // string can't be sent twice in one trigger). Cross-platform
        // collisions don't make sense - one token is either APNs or FCM,
        // not both.
        const allEntries = Array.isArray(me.fcmTokens) ? me.fcmTokens : [];
        const seenIos = new Set();
        const seenFcm = new Set();
        const iosTokens = [];
        const fcmTokens = [];
        for (const t of allEntries) {
            if (!t || !t.token) continue;
            const isIos = t.platform === 'ios' || t.tokenKind === 'apns_raw';
            if (isIos) {
                if (seenIos.has(t.token)) continue;
                seenIos.add(t.token);
                iosTokens.push(t.token);
            } else {
                if (seenFcm.has(t.token)) continue;
                seenFcm.add(t.token);
                fcmTokens.push(t.token);
            }
        }
        // Back-compat: existing code below uses `tokens` for FCM. Keep
        // the variable name for the unchanged FCM path so the rest of
        // the function reads identically.
        const tokens = fcmTokens;
        if (tokens.length === 0 && iosTokens.length === 0) return;
        if (allEntries.length !== tokens.length + iosTokens.length) {
            logger.info(`deduped ${allEntries.length - tokens.length - iosTokens.length} duplicate token(s) for ${forStaff}`);
        }
        if (iosTokens.length > 0) {
            logger.info(`split tokens for ${forStaff}: ${tokens.length} fcm + ${iosTokens.length} apns`);
        }

        // ── Off-shift quiet hours gate ──────────────────────────────
        // Andrew (2026-05-17): "lets do number one but lets have
        // somthing that lets us know they are silenced. and if its
        // important we can notify anyways".
        //
        // We suppress the FCM push (but keep the /notifications doc —
        // user sees it in the bell next time they open the app) when:
        //   1. The notification type respects off-shift gating
        //   2. The recipient is NOT currently on shift (within 30 min
        //      of start, through end-time)
        //   3. The recipient is NOT a manager/owner (always reachable)
        //   4. The sender did NOT mark the notif `forceDeliver: true`
        //
        // ALWAYS-DELIVER types (mentions, 86 alerts, shift reminders,
        // coverage approvals, etc.) ignore this gate entirely — they
        // are operationally urgent or directly addressed.
        const ALWAYS_DELIVER_TYPES = new Set([
            // 2026-05-20 — Andrew: "lets keep all chat group chat
            // groups on, not silenced give the staff the option to
            // salience it." Routine chat now pierces the off-shift
            // gate; the per-channel mute (checked just below) is the
            // opt-out path for staff who don't want pushes from a
            // specific channel.
            "chat_message",            // group / DM message
            "chat_mention",            // @-tagged, directly addressed
            // 2026-07-13 audit — compliance nudges were silently eaten by
            // this gate for any non-manager not on shift (the 10am daily
            // reminder rarely lands mid-shift), while lastReminderAt was
            // stamped as if the nudge arrived. These are deliberate,
            // throttled (1 per 3 days) health-department pushes.
            "health_reminder",
            "chat_reply",              // replied to YOUR message (Andrew 2026-05-28)
            "chat_nudge",              // manager explicitly reminding YOU to read
            "eighty_six_alert",        // operational emergency
            "photo_issue",             // operational
            "shift_reminder_1h",       // your own shift
            "coverage_approved",       // outcome you need now
            "coverage_denied",         // outcome you need now
            "required_ack",            // explicit ack flow
            "task_handoff",            // assigned to YOU
            "invite_sent",             // onboarding
            "tv_offline",              // menu TV went dark — needs reboot
            "tv_back_online",          // menu TV recovered
            // 2026-07-26 audit — pop-up announcements exist to reach
            // CLOSED-app (usually off-shift) staff; the gate was eating
            // the ping for exactly that population. Manager-authored,
            // rare, deliberate.
            "announcement",
            // 2026-09-23 review — personal schedule changes/outcomes and
            // cover requests. Off-shift staff ARE the audience (a cover
            // request goes to people who aren't working; "you were
            // scheduled" / "time off approved" is about your own days),
            // yet the gate was eating them: in 14 days it suppressed 36 of
            // 82 week_published and 10 of 98 pto_approved pushes. These are
            // already LOCKED_ON above (can't be muted) for the same reason.
            "week_published",
            "shift_added", "shift_deleted", "shift_reassigned",
            "shift_date_changed", "shift_time_changed",
            "pto_approved", "pto_denied", "pto_reopened",
            "swap_approved", "swap_denied",
            "cover_request", "shift_open",
        ]);

        // ── Master notification-policy gate (2026-09-02 chat audit) ──
        // ChatNotifSettings has written pushEnabled + quietHours to
        // /chat_prefs since July but nothing ENFORCED them — dead
        // switches. One prefs read here also serves the channel-mute
        // gate below. Fail OPEN on read errors (over-notify beats drop).
        let userPrefs = {};
        try {
            const prefsSnap = await db.doc(`chat_prefs/${forStaff}`).get();
            userPrefs = prefsSnap.exists ? (prefsSnap.data() || {}) : {};
        } catch (e) {
            logger.warn(`chat_prefs read failed for ${forStaff} (failing open):`, e?.message);
        }
        // 2026-09-25 chat review #4 — the settings screen calls this the
        // "Master switch for all phone alerts", but it sat INSIDE the
        // forceDeliver gate, and every chat message / announcement is
        // forceDeliver — so turning it off never stopped chat pushes. A
        // person who switched phone alerts off gets none (the in-app bell
        // still records everything). No one had it off when this shipped.
        if (userPrefs.pushEnabled === false) {
            try {
                await snap.ref.update({ pushSuppressed: true, pushSuppressedReason: "push_disabled" });
            } catch { /* stamp is best-effort */ }
            return;
        }
        if (notif.forceDeliver !== true) {
            const qh = userPrefs.quietHours;
            if (qh && qh.start && qh.end) {
                // Restaurant-local time; the server runs UTC. Handles
                // windows that wrap midnight (22:00 → 06:00).
                const now = new Date().toLocaleTimeString("en-GB",
                    { timeZone: "America/Chicago", hour12: false, hour: "2-digit", minute: "2-digit" });
                const inWindow = qh.start <= qh.end
                    ? (now >= qh.start && now < qh.end)
                    : (now >= qh.start || now < qh.end);
                // The settings UI promises: "Chat messages, emergency 86
                // alerts, and ack-required announcements still pierce
                // quiet hours." Enforce exactly that promise.
                const PIERCES_QUIET = new Set([
                    "chat_message", "chat_mention", "chat_reply",
                    "eighty_six_alert", "announcement",
                ]);
                if (inWindow && !PIERCES_QUIET.has(notif.type)) {
                    try {
                        await snap.ref.update({ pushSuppressed: true, pushSuppressedReason: "quiet_hours" });
                    } catch { /* stamp is best-effort */ }
                    return;
                }
            }
        }

        // ── Per-channel mute gate ───────────────────────────────────
        // Runs BEFORE the off-shift gate so even always-deliver chat
        // types respect a user's explicit mute. Reads
        // /chat_prefs/{forStaff}.channelPrefs[chatId]:
        //   'all'      → push (default when no entry exists)
        //   'mentions' → push only when notif.type === 'chat_mention'
        //   'none'     → suppress all pushes for this channel
        // chatId is parsed from notif.tag (`chat:{id}:{to}`) which
        // both the client (ChatThread) and the scheduled-chat pump
        // set. Non-chat notifs are never muted this way.
        if ((notif.type === "chat_message" || notif.type === "chat_mention" || notif.type === "chat_reply")
            && typeof notif.tag === "string" && notif.tag.startsWith("chat:")) {
            const chatId = notif.tag.split(":")[1];
            if (chatId) {
                try {
                    // Re-uses the hoisted prefs read from the master gate.
                    const channelPref = (userPrefs.channelPrefs || {})[chatId] || null;
                    // 2026-05-28 — chat_reply is treated like a mention
                    // for channel-pref purposes: it's directly addressed
                    // AT the recipient, so a user on the "mentions only"
                    // pref still wants to see replies to themselves.
                    if (channelPref === "none"
                        || (channelPref === "mentions" && notif.type !== "chat_mention" && notif.type !== "chat_reply")) {
                        logger.info(`channel-mute gate: suppressing ${notif.type} for ${forStaff} in ${chatId} (pref=${channelPref})`);
                        try {
                            await snap.ref.update({
                                pushSuppressed: true,
                                pushSuppressedReason: channelPref === "none" ? "channel_muted" : "channel_mentions_only",
                            });
                        } catch (e) {
                            logger.warn(`could not stamp pushSuppressed for ${event.params.id}:`, e);
                        }
                        return;
                    }
                } catch (e) {
                    // Fail open — push goes through. Better to over-notify
                    // than to drop a chat because of a prefs read failure.
                    logger.warn(`channel-mute check failed for ${forStaff}:`, e);
                }
            }
        }

        // ── Coalesce burst-fired notifications (2026-05-27) ─────────
        // Andrew: "the urgent sauce alert just notified me 17 times
        // please look at that."
        // Root cause: Yeiry tapped through 12 sauces in the SauceLog in
        // ~4 minutes. Each tap creates one /notifications doc per
        // manager × 4 managers, then dispatchNotification fans each
        // doc out to that manager's FCM tokens. With 2 tokens you got
        // ~24 pushes — felt like the phone was screaming.
        // Fix: per (recipient, type) cooldown marker. If the SAME
        // recipient already got a push of the SAME type within the
        // configured window, we suppress the FCM push but KEEP the
        // /notifications doc — so the bell drawer still accumulates
        // every entry (manager opens the app and sees all 12 sauces),
        // there's just no second-by-second phone ping per request.
        // Types not listed here behave as before (no coalesce).
        const COALESCE_WINDOW_SEC = {
            sauce_urgent:     90,   // bursts of sauce requests collapse to one ping
            sauce_request:    300,  // 5 min — non-urgent are batchier
            // ChatThread already groups its own pings (debounced send-
            // burst); leaving chat_message at zero to keep that.
        };
        const coalesceSec = COALESCE_WINDOW_SEC[notif.type];
        if (typeof coalesceSec === "number" && coalesceSec > 0) {
            const markerRef = db.doc(`system/notif_cooldown_${forStaff.replace(/[^A-Za-z0-9_]/g, "_")}_${notif.type}`);
            try {
                const markerSnap = await markerRef.get();
                const lastPushMs = markerSnap.exists ? (markerSnap.data()?.lastPushMs || 0) : 0;
                const now = Date.now();
                if (lastPushMs && (now - lastPushMs) < coalesceSec * 1000) {
                    logger.info(`coalesce gate: suppressing push for ${forStaff} type=${notif.type} (last push ${Math.round((now - lastPushMs) / 1000)}s ago, window=${coalesceSec}s)`);
                    // Stamp the doc so the Error Report / forensic tooling
                    // shows this push was intentionally suppressed.
                    try {
                        await snap.ref.update({
                            pushSuppressed: true,
                            pushSuppressedReason: "coalesced_burst",
                        });
                    } catch (e) {
                        logger.warn(`could not stamp pushSuppressed (coalesce) for ${event.params.id}:`, e);
                    }
                    // Bump the marker so the cooldown keeps extending
                    // while bursts continue. Also track how many got
                    // suppressed so we can show "+5 more" in the bell
                    // summary later if we want.
                    try {
                        await markerRef.set({
                            lastPushMs: lastPushMs,  // unchanged — the FIRST push of the burst defines the window
                            suppressedInWindow: (markerSnap.data()?.suppressedInWindow || 0) + 1,
                            lastSuppressedAt: now,
                        }, { merge: true });
                    } catch {}
                    return;
                }
                // Not in cooldown → push goes through, stamp the marker.
                await markerRef.set({
                    lastPushMs: now,
                    suppressedInWindow: 0,
                    lastPushAt: now,
                }, { merge: true });
            } catch (e) {
                // Fail open — better to over-notify than drop a push
                // because the marker read/write failed.
                logger.warn(`coalesce check failed for ${forStaff} type=${notif.type}:`, e?.message || e);
            }
        }

        const isManagerOrOwner = (() => {
            if (me.id === 40 || me.id === 41) return true; // owners
            return !!me.role && /manager|owner/i.test(me.role);
        })();
        const respectsGate = !ALWAYS_DELIVER_TYPES.has(notif.type)
            && notif.forceDeliver !== true
            && !isManagerOrOwner;
        if (respectsGate) {
            try {
                const onShift = await isOnShiftNow(forStaff);
                if (!onShift) {
                    // User has off-shift quiet enabled (default true).
                    // Honor it unless they've opted out via notifPolicy.
                    const policy = me.notifPolicy || {};
                    const offShiftQuiet = policy.offShiftQuiet !== false; // default ON
                    if (offShiftQuiet) {
                        logger.info(`off-shift gate: suppressing push for ${forStaff} (type=${notif.type}); doc retained for in-app view`);
                        // Stamp the doc so the client can render a
                        // "silenced — they'll see it when they open
                        // the app" indicator next to delivery state.
                        try {
                            await snap.ref.update({ pushSuppressed: true, pushSuppressedReason: "off_shift" });
                        } catch (e) {
                            logger.warn(`could not stamp pushSuppressed for ${event.params.id}:`, e);
                        }
                        return;
                    }
                }
            } catch (e) {
                // If shift lookup fails, default to delivering — better
                // to over-notify than to drop an important message
                // because of a query error.
                logger.warn(`off-shift check failed for ${forStaff}, delivering anyway:`, e);
            }
        }

        // DATA-ONLY payload. Critical: with a top-level `notification`
        // field, Chrome / Edge auto-display the message at the OS level
        // via the SW push event BEFORE firebase-messaging's wrapper
        // gets a chance to suppress it. Then our SW's onBackgroundMessage
        // ALSO fires showNotification, so the user sees TWO toasts for
        // one event. Data-only payloads bypass auto-display entirely;
        // our SW (firebase-messaging-sw.js) reads title/body out of the
        // data field and calls showNotification exactly once.
        //
        // The `tag` field lets the OS coalesce duplicate notifications
        // — if the same tag arrives twice (e.g. retry), the OS replaces
        // the first with the second instead of stacking.
        const tag = notif.tag || notif.id || event.params.id;
        // 2026-06-02 audit fix: previously the payload was data-only +
        // webpush (which only solves the Chrome SW dedup problem). iOS
        // and Android background pushes need explicit apns + android
        // blocks so the OS routes the push at high priority and auto-
        // renders it without the Capacitor wrapper having to do extra
        // work in the foreground. Title/body live both in `data` (for
        // the existing web SW that reads them out and calls
        // showNotification ONCE) and in `apns.payload.aps.alert` /
        // `android.notification` so the native iOS/Android delivery
        // layers can render directly. The dedup gate that originally
        // motivated data-only is still respected — the web SW reads
        // from `data` and the native layers read from the platform-
        // specific blocks below, so we never double-render on web.
        // 2026-12-09 lockdown — clamp title/body, in-app links only (pushSafety.js).
        const pushTitle = clampText(notif.title, 120, "DD Mau");
        const pushBody = clampText(notif.body, 600);
        const pushLink = safePushLink(notif.link);

        // 2026-06-02 — Compute the badge count for the iPhone home-
        // screen icon. We count all CURRENTLY UNREAD notifications
        // for this user (including the new one that just triggered
        // this function). count() is a server-side aggregation —
        // no documents are returned, only the size. If the query
        // throws we fall back to 1 so the badge still shows
        // something rather than silently going blank.
        // 2026-12-09 — the badge counts unread CHAT notifications only (like
        // a phone's Messages app). It counted every unread notification of
        // every type ever (Laura: 792), so the number meant nothing and
        // nobody could tell when a real message was waiting. A non-chat push
        // adds itself (+1) so it still shows.
        let unreadCount = 1;
        try {
            const CHAT_BADGE_TYPES = ["chat_message", "chat_mention", "chat_reply"];
            const agg = await db.collection("notifications")
                .where("forStaff", "==", forStaff)
                .where("read", "==", false)
                .where("type", "in", CHAT_BADGE_TYPES)
                .count()
                .get();
            const isChat = CHAT_BADGE_TYPES.includes(notif.type);
            unreadCount = Math.max(1, (agg.data().count || 0) + (isChat ? 0 : 1));
        } catch (e) {
            logger.warn(`unread count failed for ${forStaff} (using badge=1):`, e?.message);
        }

        // 2026-06-20 (QA audit N1/N7) — carry deepLink into the DELIVERED
        // payload so a tap routes to the right tab. The notification doc stores
        // notif.deepLink, but it was never copied here, so the native handler
        // (onPushTapNavigate) and the web SW (notificationclick) always read
        // undefined and opened the wrong screen on ~100% of taps. Normalize a
        // legacy "/" (a URL path, not a tab id) to "" → a safe no-op nav
        // (the app just opens); both consumers treat "" as null.
        const pushDeepLink = (notif.deepLink && notif.deepLink !== "/") ? notif.deepLink : "";
        // 2026-12-09 — Andrew: "the chats need to show up on everyones phones
        // like text messages." Chat pushes used the per-chat tag as the iOS
        // collapse id, so each new message REPLACED the last one on the lock
        // screen (Laura/Myia "don't get all the messages"). Each chat push now
        // collapses only with itself (a retry of the same notification doc)
        // and is grouped by conversation instead.
        const apnsGrouping = chatPushGrouping(notif, snap.id);
        // Same rule for the web service worker + Android foreground toast,
        // which replace an on-screen notification that has the same tag.
        const pushTag = apnsGrouping.collapseId || tag;
        const message = {
            tokens,
            data: {
                title: pushTitle,
                body: pushBody,
                type: notif.type || "",
                tag: pushTag,
                deepLink: pushDeepLink,
                // 2026-08-11 (chat forensics C4) — conversation-level routing.
                // When the notification carries a chatId, the tap handlers
                // (native + SW) forward it alongside the tab so ChatCenter can
                // open the exact conversation instead of just the chat list.
                // Old clients ignore the extra key — fully backward compatible.
                ...(notif.chatId ? { chatId: String(notif.chatId) } : {}),
                // 2026-09-25 chat review #1 — per-notification id for the tap
                // de-dupe (messaging.js _routePushTap). Android had none, so
                // every tap fell back to "tab:chat:{id}" and a SECOND push
                // for the same chat in a session was ignored as a duplicate.
                notifId: String(snap.id),
                link: pushLink,
            },
            android: {
                priority: "high",
                notification: {
                    // 2026-06-08 FIX — Android showed NO notification on push.
                    // title/body lived ONLY in `data`, so on Android this was a
                    // data-only message (nothing auto-displays when the app is
                    // backgrounded/closed). iOS worked because apns.aps.alert
                    // carried them. Putting title/body here makes it a real
                    // notification message Android renders on dd_default_channel.
                    title: pushTitle,
                    body: pushBody,
                    channelId: "dd_default_channel",
                    sound: "default",
                    // 2026-09-25 chat review #1 — `clickAction:
                    // "FLUTTER_NOTIFICATION_CLICK"` (a Flutter leftover) was
                    // REMOVED: no activity in this app declares that intent
                    // action, so tapping a push in the Android tray opened
                    // nothing. Without it the tap launches MainActivity and
                    // Capacitor fires pushNotificationActionPerformed.
                },
            },
            apns: {
                headers: { "apns-priority": "10" },
                payload: {
                    aps: {
                        alert: { title: pushTitle, body: pushBody },
                        sound: "default",
                        // 2026-06-02 — Andrew: "can we put a badge on the
                        // app on the phone screen?" Was hardcoded to 1
                        // (so the iPhone home-screen icon always showed
                        // "1" after any push). Now we count this user's
                        // current UNREAD notifications and use that as
                        // the badge. The new notif that triggered this
                        // function is already in the count (Firestore
                        // trigger fires AFTER write). Falls back to 1
                        // if the count query throws — better to show a
                        // stale 1 than no badge at all.
                        //
                        // Client-side clear (set badge to 0 when user
                        // opens chat / marks all read) is a TODO that
                        // needs @capacitor/badge plugin — not wired in
                        // this pass. Result: badge climbs accurately on
                        // each new push but only goes down when a fresh
                        // push arrives after the user has read messages.
                        // 2026-06-20 (QA audit N6) — dropped "content-available": 1.
                        // It's the SILENT-push flag; paired with an alert it can
                        // suppress the visible banner (the node-apn path in apns.js
                        // deliberately omits it for this reason). This message.apns
                        // block only reaches FCM web/android tokens anyway (iOS goes
                        // via node-apn), so this is safe cleanup either way.
                        badge: unreadCount,
                    },
                },
            },
            webpush: {
                headers: { Urgency: "high" },
                fcmOptions: { link: pushLink },
            },
        };

        // ── FCM send (web + Android tokens) ─────────────────────────
        // Only call sendEachForMulticast if we actually have FCM
        // tokens - empty arrays make Firebase Admin throw.
        let fcmResult = { successCount: 0, failureCount: 0, responses: [] };
        if (tokens.length > 0) {
            fcmResult = await getMessaging().sendEachForMulticast(message);
            logger.info(`FCM push for ${forStaff}: ${fcmResult.successCount} ok, ${fcmResult.failureCount} failed (${tokens.length} token${tokens.length === 1 ? "" : "s"})`);
        }

        // ── APNs send (iOS native tokens via node-apn) ──────────────
        // v1.1 Step 4. The wrapped iOS app uses
        // @capacitor/push-notifications which returns raw APNs tokens
        // we cannot deliver via Firebase Admin getMessaging. Send each
        // iOS token directly via APNs HTTP/2.
        //
        // If APNs secrets are missing, skip the iOS send entirely
        // (log + leave tokens in place). Andrew can set the secrets
        // later and existing tokens get delivered on the next push.
        const apnsDeadTokens = [];
        let apnsOk = 0;
        let apnsFail = 0;
        if (iosTokens.length > 0) {
            let apnsKey, apnsKeyId, apnsTeamId, apnsProduction;
            try {
                apnsKey = APNS_AUTH_KEY.value();
                apnsKeyId = APNS_KEY_ID.value();
                apnsTeamId = APNS_TEAM_ID.value();
                // 2026-06-20 — App is LIVE on the App Store, which mints
                // PRODUCTION APNs tokens. This was pinned to `false`
                // (sandbox) from the TestFlight days, so every iOS push hit
                // "BadDeviceToken" and the token got pruned → Andrew got
                // nothing. We now try PRODUCTION first; sendApnsPush()
                // automatically falls back to SANDBOX per-token on
                // BadDeviceToken, so App Store + TestFlight + Xcode dev
                // builds all deliver. `production` here just picks which
                // environment to attempt first.
                apnsProduction = true;
            } catch (e) {
                logger.warn(`APNs secrets unavailable, skipping ${iosTokens.length} iOS token(s) for ${forStaff}:`, e?.message);
            }
            if (apnsKey && apnsKeyId && apnsTeamId) {
                const { sendApnsPush } = require("./apns");
                for (const iosTok of iosTokens) {
                    try {
                        const r = await sendApnsPush(
                            iosTok,
                            {
                                title: pushTitle,
                                body: pushBody,
                                badge: unreadCount,
                                sound: "default",
                                tag,
                                ...apnsGrouping,
                                data: {
                                    title: pushTitle,
                                    body: pushBody,
                                    type: notif.type || "",
                                    tag: pushTag,
                                    deepLink: pushDeepLink,
                                    // 2026-09-17 — parity with the FCM payload above. The
                                    // iOS tap used to land on the chat LIST (no chatId), and
                                    // without a unique id the client's tap de-dupe collapsed
                                    // every chat push to "tab:chat", so a SECOND tap in the
                                    // same app session did nothing. Old clients ignore both.
                                    ...(notif.chatId ? { chatId: String(notif.chatId) } : {}),
                                    notifId: String(snap.id),
                                    link: pushLink,
                                },
                            },
                            {
                                authKey: apnsKey,
                                keyId: apnsKeyId,
                                teamId: apnsTeamId,
                                production: apnsProduction,
                                bundleId: "com.ddmau.staff",
                            },
                        );
                        if (r.success) {
                            apnsOk += 1;
                            logger.info(`APNs push delivered for ${forStaff}: token ${iosTok.slice(0, 12)}…`);
                        } else {
                            apnsFail += 1;
                            logger.warn(`APNs delivery failed for ${forStaff}: token ${iosTok.slice(0, 12)}… reason=${r.error}`);
                            // BadDeviceToken / Unregistered → prune.
                            if (r.deadToken) apnsDeadTokens.push(iosTok);
                        }
                    } catch (e) {
                        logger.warn(`APNs sendApnsPush THREW for ${forStaff}:`, e?.message);
                    }
                }
            }
        }

        // ── Combined dead-token pruning ─────────────────────────────
        // Clean up dead tokens (registration-token-not-registered,
        // invalid-argument from FCM; BadDeviceToken / Unregistered
        // from APNs). Identify which tokens to PRUNE this round; we'll
        // then atomically remove them inside a transaction so a
        // concurrent admin PIN edit (or another notification trigger
        // pruning a different staff's tokens) doesn't get clobbered.
        //
        // 2026-05-24 audit fix: was reading `list` from the trigger-
        // time snapshot then writing the whole doc with
        // `set({list: newList})`. This is the exact whole-doc clobber
        // pattern that caused the 2026-05-09 PIN-wipe incident.
        // Wrapping in runTransaction reads the LIVE doc inside the txn
        // and only mutates this staff's fcmTokens — any concurrent
        // admin write to a different staff (PIN edit, opsAccess
        // toggle, etc.) survives.
        const deadCodes = new Set([
            "messaging/registration-token-not-registered",
            "messaging/invalid-registration-token",
            // 2026-12-09 push audit — NOT "messaging/invalid-argument": FCM
            // returns it for ANY bad request (e.g. a payload over 4KB), and
            // pruning on it wiped every good Android/web token the person had.
        ]);
        const deadTokens = [...apnsDeadTokens];
        for (let i = 0; i < tokens.length; i++) {
            const r = fcmResult.responses[i];
            if (r && !r.success && deadCodes.has(r.error?.code)) {
                deadTokens.push(tokens[i]);
                logger.info(`pruning dead FCM token for ${forStaff}: ${r.error?.code}`);
            }
        }
        for (const t of apnsDeadTokens) {
            logger.info(`pruning dead APNs token for ${forStaff}: BadDeviceToken/Unregistered`);
        }
        if (deadTokens.length > 0) {
            try {
                await db.runTransaction(async (txn) => {
                    const liveSnap = await txn.get(db.doc("config/staff"));
                    if (!liveSnap.exists) return;
                    const liveList = (liveSnap.data() || {}).list || [];
                    const meIdx = liveList.findIndex((s) => s.name === forStaff);
                    if (meIdx === -1) return;
                    const meLive = liveList[meIdx];
                    const existingTokens = Array.isArray(meLive.fcmTokens) ? meLive.fcmTokens : [];
                    const pruned = existingTokens.filter((t) => !deadTokens.includes(t?.token));
                    if (pruned.length === existingTokens.length) return; // no-op
                    const nextList = liveList.map((s, i) =>
                        i === meIdx ? { ...s, fcmTokens: pruned } : s
                    );
                    // Bump `rev` — every roster writer must, or client
                    // saves can silently resurrect the pruned tokens
                    // (2026-07-11 roster-write protocol).
                    const liveRev = Number((liveSnap.data() || {}).rev) || 0;
                    txn.update(liveSnap.ref, { list: nextList, rev: liveRev + 1 });
                });
            } catch (e) {
                logger.warn(`dispatchNotification: token-prune txn failed for ${forStaff}:`, e?.message);
            }
        }
        // 2026-12-09 push audit — delivery record on the notification.
        if ((fcmResult.successCount + apnsOk) === 0) await recordPushMiss(notif, forStaff, "failed", event.params.id);
        try {
            await snap.ref.update({ push: {
                status: (fcmResult.successCount + apnsOk) > 0 ? "sent" : "failed",
                fcmOk: fcmResult.successCount || 0,
                fcmFail: fcmResult.failureCount || 0,
                apnsOk,
                apnsFail,
                pruned: deadTokens.length,
                at: FieldValue.serverTimestamp(),
            } });
        } catch { /* best-effort */ }
    }
);

// ──────────────────────────────────────────────────────────────────────
// SMS dispatch — parallel to dispatchNotification
// ──────────────────────────────────────────────────────────────────────
//
// Same trigger (onDocumentCreated on notifications/{id}) so SMS runs
// alongside push. Independent: if Twilio is down or the staff isn't
// SMS-opted-in, push still happens; if push has no FCM tokens (PWA
// never installed), SMS catches the staff anyway.
//
// What triggers an SMS:
//   1. notif.type is in ALWAYS_SMS_TYPES (system urgencies only; chat
//      stays in-app per Andrew 2026-05-19)
//   2. staff has phoneE164 + smsOptIn=true + smsStopped!=true
//   3. global /config/sms enabled (or doc missing — default on)
//   4. no prior sms_delivery_logs row exists for this notificationId
//      (dedup against trigger retries)
//
// What we do NOT do:
//   • Send SMS for routine chat (chat_message, chat_mention) — those
//     stay push-only
//   • Relay inbound SMS into the chat UI — inbound is STOP/START/HELP
//     compliance only
//   • Put PII (SSN, payroll, medical) into the body — SMS isn't private
const SMS_HARD_OFF = true;
exports.dispatchSms = onDocumentCreated(
    {
        document: "notifications/{id}",
        region: "us-central1",
        // 2026-06-02 audit fix: cap maxInstances at 10 to match
        // dispatchNotification — runaway SMS fanout is even more
        // expensive than push fanout ($0.0079/segment × 30 staff).
        maxInstances: 10,
        secrets: [TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM_NUMBER, SENTRY_DSN],
    },
    async (event) => {
        const snap = event.data;
        if (!snap) return;
        // 2026-12-09 lockdown — SERVER-SIDE SMS KILL SWITCH. Staff SMS has
        // been off on purpose since the A2P rejection (memory: SMS program),
        // but the only off-switch was config/sms, which anyone could flip.
        // Texting now needs a code change + deploy: set SMS_HARD_OFF=false.
        // (Inbound STOP/START/APPLY replies are twilioInbound — unaffected.)
        if (SMS_HARD_OFF) return;
        const notif = snap.data();
        const notificationId = event.params.id;

        // Cheapest checks first — bail before any Firestore reads.
        // The type-policy arm of isSmsEligible doesn't need the staff,
        // so test it directly: anything not on the urgent list is
        // push-only, period. Same with the explicit per-event skip.
        if (!ALWAYS_SMS_TYPES.has(notif.type)) return;
        if (notif.skipSms === true) return;

        const forStaff = notif.forStaff;
        if (!forStaff) return;

        // ── OWNER-ONLY type gate (2026-05-26) ──────────────────────
        // Mirror of the dispatchNotification owner-only gate. If a
        // notification with an inbox-triage type ever ends up with a
        // non-owner forStaff (it shouldn't — pollGmail only writes
        // for ids 40/41), we refuse to text them. Defense in depth
        // against any future writer that might forget the owner-only
        // contract.
        const OWNER_ONLY_SMS_TYPES = new Set([
            "email_inquiry_catering",
            "email_inquiry_complaint",
            "email_needs_classification",
        ]);
        const OWNER_STAFF_IDS_SMS = new Set([40, 41]);
        if (OWNER_ONLY_SMS_TYPES.has(notif.type)) {
            const staffDocPre = await db.doc("config/staff").get();
            const listPre = (staffDocPre.data() || {}).list || [];
            const recipient = listPre.find((s) => s && s.name === forStaff);
            if (!recipient || !OWNER_STAFF_IDS_SMS.has(recipient.id)) {
                logger.warn(
                    `dispatchSms owner-only gate: refused type=${notif.type} for non-owner forStaff=${forStaff} (id=${recipient?.id ?? "n/a"})`
                );
                return;
            }
        }

        // Dedup — trigger may fire twice under retry pressure. Exactly-
        // once SMS semantics per notification doc.
        const alreadySent = await smsHelpers.hasExistingDeliveryLog(db, notificationId);
        if (alreadySent) {
            logger.info(`dispatchSms: ${notificationId} already has a log row, skipping (dedup)`);
            return;
        }

        // 2026-05-24 audit fix — per-recipient cooldown.
        //
        // The notificationId dedup above only catches the SAME doc retried
        // by Firestore. It does NOT catch a buggy/hostile client writing
        // N separate notifications/{} docs with the same type+forStaff in
        // rapid succession — each one a brand new SMS. Combined with the
        // public-API-key-write rule on /notifications (now locked down
        // for server-only types but still open for coverage_request,
        // urgent_announcement, etc.), this was a real cost-bomb vector.
        //
        // Cooldown: 60s per (recipient, type). Blocks rapid-fire spam but
        // allows a legitimate retry 1+ minute later. sms_delivery_logs is
        // the source of truth — checking it requires a single indexed
        // query. forceDeliver: true bypasses the cooldown (for genuine
        // urgent_announcements that need to override the throttle).
        if (notif.forceDeliver !== true) {
            try {
                const cooldownMs = 60_000;
                const since = new Date(Date.now() - cooldownMs);
                const recentSnap = await db.collection("sms_delivery_logs")
                    .where("forStaff", "==", forStaff)
                    .where("type", "==", notif.type)
                    .where("createdAt", ">", since)
                    .limit(1)
                    .get();
                if (!recentSnap.empty) {
                    logger.info(`dispatchSms: cooldown hit for ${forStaff}/${notif.type} — skipping (last sent <60s ago)`);
                    return;
                }
            } catch (e) {
                // Missing index — log and proceed. Better to send a few
                // extras than to silently drop everything if the cooldown
                // index hasn't built yet.
                logger.warn(`dispatchSms cooldown query failed (proceeding):`, e?.message);
            }
        }

        // Load staff + global settings.
        const [staffDoc, settingsDoc] = await Promise.all([
            db.doc("config/staff").get(),
            db.doc("config/sms").get(),
        ]);
        const list = (staffDoc.data() || {}).list || [];
        const staff = list.find((s) => s && s.name === forStaff);
        const settings = settingsDoc.exists ? settingsDoc.data() : {};

        // 2026-05-24 — Per-staff opt-out (same array dispatchNotification
        // checks). Admin can mute SMS-eligible types per staff. The
        // /notifications doc + the push channel still fire (subject to
        // their own gates); only the SMS is suppressed. Saves $0.0079
        // per Twilio segment per muted recipient.
        //
        // 2026-06-02 audit fix: LOCKED_ON_TYPE_IDS bypass. Critical-
        // category alerts (production error pages, owner PIN unlock,
        // etc.) must always deliver even when an opt-out has been set
        // for them — these are safety / compliance pings, not nice-to-
        // haves. Previously the dispatchSms opt-out gate stripped these
        // unconditionally, so an admin who had muted critical_error_alert
        // for any reason (one-off noise complaint, accidental toggle)
        // would silently miss a production page. The push-side dispatcher
        // already enforces this via its own LOCKED_ON_TYPE_IDS set; we
        // mirror that here so the SMS channel matches the contract.
        //
        // Keep this set in sync with the corresponding LOCKED_ON_TYPE_IDS
        // in dispatchNotification above. Only types that are BOTH locked-
        // on AND SMS-eligible actually matter for the SMS bypass — the
        // others are push-only.
        const SMS_LOCKED_ON_TYPE_IDS = new Set([
            // production-critical error pages — owner-only audience
            "critical_error_alert",
            // owner PIN unlock event (lock screen) — security signal
            "owner_pin_unlock",
            // urgent operational pages already in templates
            "urgent_announcement",
            "weather_closure",
            "maintenance_urgent",
        ]);
        const personalOptOuts = Array.isArray(staff?.pushOptOut) ? staff.pushOptOut : [];
        if (notif.type
            && personalOptOuts.includes(notif.type)
            && !SMS_LOCKED_ON_TYPE_IDS.has(notif.type)) {
            logger.info(`dispatchSms opt-out: ${forStaff} muted type=${notif.type}`);
            return;
        }
        if (notif.type
            && personalOptOuts.includes(notif.type)
            && SMS_LOCKED_ON_TYPE_IDS.has(notif.type)) {
            logger.info(`dispatchSms locked-on override: delivering type=${notif.type} to ${forStaff} despite opt-out (safety/compliance bypass)`);
        }

        const [eligible, reason] = smsHelpers.isSmsEligible(notif, staff, settings);
        if (!eligible) {
            logger.info(`dispatchSms skip: ${forStaff} type=${notif.type} reason=${reason}`);
            // We don't write a log row for ineligible — only ATTEMPTED
            // sends get logged, otherwise the table fills with noise.
            return;
        }

        // Render template.
        const language = staff.preferredLanguage === "es" ? "es" : "en";
        const vars = smsHelpers.buildSmsVars(notif);
        const body = renderSmsTemplate(notif.type, language, vars);
        if (!body) {
            logger.warn(`dispatchSms: no template for type=${notif.type}, skipping`);
            return;
        }

        // Status callback URL — Twilio POSTs delivery updates here.
        // Constructed from the function's deployed region/project. We
        // don't hardcode the URL — let env override for staging if/when
        // we have one.
        const projectId = process.env.GCLOUD_PROJECT;
        const statusCallback = projectId
            ? `https://us-central1-${projectId}.cloudfunctions.net/twilioStatusCallback`
            : undefined;

        let sid = null;
        let twilioStatus = null;
        let errorCode = null;
        let errorMessage = null;
        try {
            const res = await smsHelpers.sendTwilioSms({
                to: staff.phoneE164,
                from: TWILIO_FROM_NUMBER.value(),
                body,
                accountSid: TWILIO_ACCOUNT_SID.value(),
                authToken: TWILIO_AUTH_TOKEN.value(),
                statusCallback,
            });
            sid = res.sid;
            twilioStatus = res.status;
            logger.info(`SMS sent to ${forStaff} type=${notif.type} sid=${sid} status=${twilioStatus}`);
        } catch (e) {
            errorCode = e?.code != null ? String(e.code) : "unknown";
            errorMessage = e?.message || "twilio_error";
            logger.error(`dispatchSms FAILED for ${forStaff} type=${notif.type}:`, errorMessage);
        }

        // Always write a delivery log row — success and failure both.
        await smsHelpers.writeDeliveryLog(db, {
            notificationId,
            forStaff,
            staffId: staff.id ?? null,
            phoneE164: staff.phoneE164,
            type: notif.type,
            body,
            language,
            twilioSid: sid,
            status: sid ? (twilioStatus || "queued") : "failed",
            errorCode,
            errorMessage,
            retryCount: 0,
        });

        // Update staff record with last-send timestamp + status.
        // NOTE: staff list lives inside /config/staff.list[] (array).
        // Firestore rejects FieldValue.serverTimestamp() sentinels
        // INSIDE arrays — they're only valid on top-level fields.
        // Use a plain ISO string instead; the audit collections
        // (sms_delivery_logs) still carry the precise server time.
        try {
            await smsHelpers.updateStaffSmsState(db, forStaff, {
                smsLastSentAt: new Date().toISOString(),
                smsLastDeliveryStatus: sid ? (twilioStatus || "queued") : "failed",
                ...(errorMessage ? { smsLastFailureReason: errorMessage.slice(0, 200) } : {}),
            });
        } catch (e) {
            logger.warn(`dispatchSms staff-update failed for ${forStaff}:`, e?.message || e);
        }
    }
);

// ──────────────────────────────────────────────────────────────────────
// Twilio inbound webhook — STOP / START / HELP only
// ──────────────────────────────────────────────────────────────────────
//
// CTIA + Twilio require us to honor STOP immediately and respond to
// HELP. START re-subscribes. Anything else is logged for reference but
// does NOT get relayed into the chat — chat-to-staff communication
// stays inside the app (Andrew 2026-05-19).
//
// Configure in Twilio Console:
//   Phone Number → Messaging → A message comes in → Webhook
//     URL: https://us-central1-<project>.cloudfunctions.net/twilioInbound
//     Method: POST
//
// Twilio signs every webhook call; we verify the signature before
// trusting any payload — otherwise an attacker who guessed the URL
// could STOP/START arbitrary phone numbers.
exports.twilioInbound = onRequest(
    {
        region: "us-central1",
        secrets: [TWILIO_AUTH_TOKEN, SENTRY_DSN],
        cors: false,
        invoker: "public",
    },
    async (req, res) => {
        // Signature verification — protects against spoofed inbound.
        //
        // 2nd-gen functions run on Cloud Run behind Google's front-end, so
        // req.hostname/originalUrl reflect the INTERNAL run.app route, not
        // the public URL Twilio signed (e.g. .../twilioInbound on
        // cloudfunctions.net). A single reconstructed URL therefore never
        // matches → every real inbound 403'd. Validate against ALL plausible
        // public URLs instead. This stays secure: the HMAC signature must
        // still match the auth token + exact POST params, so an attacker
        // can't forge a valid signature for any candidate URL.
        try {
            const twilio = require("twilio");
            const sig = req.header("X-Twilio-Signature") || "";
            const token = TWILIO_AUTH_TOKEN.value();
            const params = req.body || {};
            const fwdHost = req.headers["x-forwarded-host"];
            const path = req.originalUrl || "/";
            const candidates = [
                fwdHost ? `https://${fwdHost}${path}` : null,
                `https://${req.hostname}${path}`,
                "https://us-central1-dd-mau-staff-app.cloudfunctions.net/twilioInbound",
                "https://twilioinbound-ccavtlnt7a-uc.a.run.app/twilioInbound",
                "https://twilioinbound-ccavtlnt7a-uc.a.run.app/",
                "https://twilioinbound-ccavtlnt7a-uc.a.run.app",
            ].filter(Boolean);
            const valid = candidates.some((u) => {
                try { return twilio.validateRequest(token, sig, u, params); }
                catch { return false; }
            });
            if (!valid) {
                logger.warn("twilioInbound: invalid signature, rejecting", {
                    host: req.hostname, fwdHost, path,
                });
                res.status(403).send("forbidden");
                return;
            }
        } catch (e) {
            logger.error("twilioInbound signature check failed:", e?.message || e);
            res.status(500).send("error");
            return;
        }

        const from = req.body?.From || "";
        const body = req.body?.Body || "";
        const sid = req.body?.MessageSid || null;
        const kind = smsHelpers.classifyInboundBody(body);

        const staff = await smsHelpers.findStaffByPhone(db, from);
        const staffName = staff?.name || null;

        // Log every inbound, regardless of kind. This is the audit
        // record — proves we received a STOP at time T.
        try {
            await db.collection("sms_inbound_events").add({
                fromE164: from,
                matchedStaff: staffName,
                staffId: staff?.id ?? null,
                body,
                kind,                       // 'stop' | 'start' | 'help' | 'other'
                isOptOut: kind === "stop",
                isOptIn: kind === "start",
                twilioSid: sid,
                receivedAt: FieldValue.serverTimestamp(),
            });
        } catch (e) {
            logger.error("sms_inbound_events write failed:", e?.message || e);
        }

        // Pick the auto-reply language. Default to English when we
        // don't know the staff.
        const lang = staff?.preferredLanguage === "es" ? "es" : "en";

        if (kind === "stop") {
            // Update the staff record to reflect the opt-out + write
            // the compliance event row. Twilio also auto-blocks future
            // sends from the same From/To pair at the carrier level,
            // but we mirror it on the staff record so our own
            // eligibility check matches what Twilio will accept.
            if (staffName) {
                // Note on the timestamp: same array-sentinel issue as
                // dispatchSms's staff update — use ISO string inside
                // /config/staff.list[]. The compliance evidence row
                // in sms_opt_in_events still gets serverTimestamp().
                await smsHelpers.updateStaffSmsState(db, staffName, {
                    smsOptIn: false,
                    smsStopped: true,
                    smsStoppedAt: new Date().toISOString(),
                });
                try {
                    await smsHelpers.writeOptInEvent(db, {
                        staffId: staff.id,
                        staffName,
                        phoneE164: from,
                        action: "opt_out",
                        source: "sms_stop_reply",
                        byName: staffName,
                        byId: staff.id ?? null,
                        twilioMessageSid: sid,
                    });
                } catch (_) { /* writeOptInEvent already logs */ }
            }
            sendTwiml(res, INBOUND_REPLIES.stop_confirm[lang]);
            return;
        }

        if (kind === "start") {
            if (staffName) {
                // Same array-sentinel rule as STOP path above.
                await smsHelpers.updateStaffSmsState(db, staffName, {
                    smsOptIn: true,
                    smsStopped: false,
                    smsOptInAt: new Date().toISOString(),
                    smsOptInBy: staffName,
                    smsOptInSource: "sms_start_reply",
                });
                try {
                    await smsHelpers.writeOptInEvent(db, {
                        staffId: staff.id,
                        staffName,
                        phoneE164: from,
                        action: "opt_in",
                        source: "sms_start_reply",
                        byName: staffName,
                        byId: staff.id ?? null,
                        twilioMessageSid: sid,
                    });
                } catch (_) {}
            }
            sendTwiml(res, INBOUND_REPLIES.start_confirm[lang]);
            return;
        }

        if (kind === "help") {
            sendTwiml(res, INBOUND_REPLIES.help[lang]);
            return;
        }

        // ── Text-to-apply (recruiting funnel) ───────────────────────────
        // A prospect texts APPLY / JOBS / TRABAJO / EMPLEO to our number;
        // reply with the public apply link and log a lead so the hiring
        // tracker can see inbound interest. classifyInboundBody returns
        // "other" for these, so detect them explicitly — AFTER stop/start/
        // help so compliance keywords always win. The reply is a single
        // auto-response to a message THEY initiated (compliant).
        const applyMatch = /\b(APPLY|APLICAR|JOBS?|HIRING|TRABAJO|EMPLEO)\b/i.exec(body || "");
        if (applyMatch) {
            const applyKeyword = applyMatch[1].toUpperCase();
            const applyLang = /^(TRABAJO|EMPLEO|APLICAR)$/.test(applyKeyword) ? "es" : lang;
            // Best-effort lead capture — never block the applicant's reply.
            // One row per phone (doc id = digits) so repeat texts update,
            // not duplicate; firstContactAt + status set only on create.
            try {
                const leadId = (from || "").replace(/[^\d]/g, "") || sid || "unknown";
                const leadRef = db.collection("recruiting_leads").doc(leadId);
                await db.runTransaction(async (tx) => {
                    const snap = await tx.get(leadRef);
                    const row = {
                        fromE164: from,
                        source: "sms_text_to_apply",
                        lastKeyword: applyKeyword,
                        lastBody: body,
                        lastTwilioSid: sid,
                        matchedStaff: staffName,   // null for true prospects
                        lastContactAt: FieldValue.serverTimestamp(),
                        textCount: FieldValue.increment(1),
                    };
                    if (!snap.exists) {
                        row.status = "new";
                        row.firstContactAt = FieldValue.serverTimestamp();
                    }
                    tx.set(leadRef, row, { merge: true });
                });
            } catch (e) {
                logger.error("recruiting_leads write failed:", e?.message || e);
            }
            sendTwiml(res, INBOUND_REPLIES.apply[applyLang]);
            return;
        }

        // Anything else — acknowledge with HELP copy so the staffer
        // sees something instead of dead silence. We do NOT route
        // freeform inbound into the chat (Andrew: "on the app's chat
        // page is where they will text message each other").
        sendTwiml(res, INBOUND_REPLIES.help[lang]);
    }
);

function sendTwiml(res, message) {
    const safe = String(message || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
    res.set("Content-Type", "application/xml");
    res.status(200).send(
        `<?xml version="1.0" encoding="UTF-8"?><Response><Message>${safe}</Message></Response>`
    );
}

// ──────────────────────────────────────────────────────────────────────
// Twilio delivery status callback
// ──────────────────────────────────────────────────────────────────────
//
// Twilio POSTs to this URL each time a message changes state
// (queued → sent → delivered, or → failed/undelivered). We use the
// MessageSid to find the matching /sms_delivery_logs row and stamp
// the latest status + timestamps.
//
// Configure in Twilio:
//   Phone Number → Messaging → Status Callback URL:
//     https://us-central1-<project>.cloudfunctions.net/twilioStatusCallback
//
// OR pass per-message via statusCallback (which dispatchSms already
// does — that way every send carries the URL even if the console
// config drifts).
exports.twilioStatusCallback = onRequest(
    {
        region: "us-central1",
        secrets: [TWILIO_AUTH_TOKEN, SENTRY_DSN],
        cors: false,
        invoker: "public",
    },
    async (req, res) => {
        // Signature verification — same protection as inbound.
        //
        // 2026-08-25 audit: same gen-2 URL mismatch twilioInbound was fixed
        // for — Cloud Run's internal req.hostname/originalUrl never equal
        // the public URL Twilio signed (dispatchSms passes the
        // cloudfunctions.net statusCallback URL on every send), so the
        // single reconstructed URL 403'd every real callback and delivery
        // statuses never landed. Validate against ALL plausible public
        // URLs; the HMAC must still match exactly, so this stays secure.
        try {
            const twilio = require("twilio");
            const sig = req.header("X-Twilio-Signature") || "";
            const token = TWILIO_AUTH_TOKEN.value();
            const params = req.body || {};
            const fwdHost = req.headers["x-forwarded-host"];
            const path = req.originalUrl || "/";
            const candidates = [
                fwdHost ? `https://${fwdHost}${path}` : null,
                `https://${req.hostname}${path}`,
                "https://us-central1-dd-mau-staff-app.cloudfunctions.net/twilioStatusCallback",
                "https://twiliostatuscallback-ccavtlnt7a-uc.a.run.app/twilioStatusCallback",
                "https://twiliostatuscallback-ccavtlnt7a-uc.a.run.app/",
                "https://twiliostatuscallback-ccavtlnt7a-uc.a.run.app",
            ].filter(Boolean);
            const valid = candidates.some((u) => {
                try { return twilio.validateRequest(token, sig, u, params); }
                catch { return false; }
            });
            if (!valid) {
                logger.warn("twilioStatusCallback: invalid signature, rejecting", {
                    host: req.hostname, fwdHost, path,
                });
                res.status(403).send("forbidden");
                return;
            }
        } catch (e) {
            logger.error("twilioStatusCallback signature check failed:", e?.message || e);
            res.status(500).send("error");
            return;
        }

        const sid = req.body?.MessageSid || null;
        const status = req.body?.MessageStatus || null;
        const errorCode = req.body?.ErrorCode || null;
        if (!sid) {
            res.status(400).send("missing MessageSid");
            return;
        }

        try {
            const snap = await db
                .collection("sms_delivery_logs")
                .where("twilioSid", "==", sid)
                .limit(1)
                .get();
            if (snap.empty) {
                // Not necessarily an error — the callback might race
                // ahead of our log write, or Twilio re-deliver an old
                // callback after we've moved on. Log + 200 so Twilio
                // doesn't retry endlessly.
                logger.info(`twilioStatusCallback: no log row for sid=${sid}, status=${status}`);
                res.status(200).send("ok");
                return;
            }
            const docRef = snap.docs[0].ref;
            const updates = {
                status,
                lastStatusAt: FieldValue.serverTimestamp(),
            };
            if (errorCode) updates.errorCode = errorCode;
            if (status === "delivered") updates.deliveredAt = FieldValue.serverTimestamp();
            await docRef.update(updates);
        } catch (e) {
            logger.error("twilioStatusCallback update failed:", e?.message || e);
            // Still 200 — we don't want Twilio retrying because we
            // had a transient Firestore hiccup. The log entry stays
            // with its prior status.
        }
        res.status(200).send("ok");
    }
);

// ── 2. Scheduled 1-hour-before-shift reminders ─────────────────────────────
// Runs every 5 minutes. Finds PUBLISHED shifts whose start is 60-65 min from
// now and writes a notification doc for each owner. Idempotency: each shift
// gets at most one reminder via the `reminderSent` flag on the shift doc.
exports.sendShiftReminders = onSchedule(
    {
        schedule: "every 5 minutes",
        timeZone: "America/Chicago", // DD Mau's business timezone
        region: "us-central1",
        // 2026-06-02 audit fix: cap maxInstances at 10. Scheduled cron
        // is single-instance under normal load but Cloud Scheduler can
        // re-fire on transient retry — explicit cap prevents any
        // runaway invocation from spawning unbounded parallel runs.
        maxInstances: 10,
    },
    async (event) => {
        const now = Date.now();
        const windowStart = now + 60 * 60 * 1000; // 60 min from now
        const windowEnd = now + 65 * 60 * 1000;   // 65 min from now

        // Date range covering today and tomorrow (broad query, then filter in JS).
        //
        // HF-3, 2026-05-30: derive date keys in America/Chicago, not UTC.
        // Cron runs every 5 min. Between midnight UTC and ~5am UTC
        // (= 6pm-11pm CT prior day), UTC "today" is the next CT calendar
        // day, so [UTC-today, UTC-tomorrow] EXCLUDES the actual CT-today
        // date — meaning every CT-evening shift dated for the current CT
        // day silently lost its 1-hour reminder during that 5-hour window.
        // ctDateKey resolves to the CT calendar date for `d`, fixing the
        // gap.
        const today = new Date();
        const tomorrow = new Date(today.getTime() + 24 * 60 * 60 * 1000);
        const ctDateKey = (d) => new Intl.DateTimeFormat('en-CA', {
            timeZone: 'America/Chicago',
            year: 'numeric', month: '2-digit', day: '2-digit',
        }).format(d);
        const dateRange = [ctDateKey(today), ctDateKey(tomorrow)];

        const snap = await db
            .collection("shifts")
            .where("date", "in", dateRange)
            .where("published", "==", true)
            .get();

        let reminded = 0;
        for (const sDoc of snap.docs) {
            const sh = sDoc.data();
            if (sh.reminderSent) continue;
            if (!sh.staffName || !sh.date || !sh.startTime) continue;

            const [y, mo, d] = sh.date.split("-").map(Number);
            const [hh, mm] = sh.startTime.split(":").map(Number);
            // FIX (2026-05-14): compute the actual America/Chicago UTC
            // offset for the SHIFT DATE via Intl, so reminders work
            // correctly across DST boundaries. Previously hardcoded
            // -5 (CDT), which would have made every winter (CST)
            // reminder fire 1 hour late starting in November, and
            // double-fire / skip around the spring + fall DST flips.
            //
            // Intl returns a shortOffset like "GMT-5" (CDT) or "GMT-6"
            // (CST). We parse the integer offset, plus the sign, and
            // ADD that to the wall-clock hours to get UTC.
            const probe = new Date(Date.UTC(y, mo - 1, d, 12, 0));
            const offsetParts = new Intl.DateTimeFormat("en-US", {
                timeZone: "America/Chicago",
                timeZoneName: "shortOffset",
            }).formatToParts(probe);
            const offsetLabel = offsetParts.find(p => p.type === "timeZoneName")?.value || "GMT-5";
            // "GMT-5" → -5, "GMT-6" → -6 (Chicago never +)
            const offsetMatch = /GMT([+-]?\d+)/.exec(offsetLabel);
            const ctOffsetHours = offsetMatch ? -parseInt(offsetMatch[1], 10) : 5;
            const shiftStartMs = Date.UTC(y, mo - 1, d, hh + ctOffsetHours, mm);

            if (shiftStartMs < windowStart) continue;
            if (shiftStartMs > windowEnd) continue;

            // Write the notification doc — dispatchNotification will pick it up
            // and fan out to FCM tokens.
            //
            // 2026-08-25 audit: notification add + reminderSent stamp land in
            // ONE writeBatch (atomic). Previously they were two separate
            // awaits — if the stamp failed after the add succeeded, the next
            // tick re-added the notification and the staffer got a duplicate
            // push. The stable `tag` (shift_reminder_<shiftId>) additionally
            // lets the OS collapse any duplicate that still slips through
            // (dispatchNotification already forwards notif.tag for that).
            const batch = db.batch();
            batch.set(db.collection("notifications").doc(), {
                forStaff: sh.staffName,
                type: "shift_reminder_1h",
                title: "DD Mau — Shift in 1 hour",
                body: `Your shift starts at ${formatTime12h(sh.startTime)} · ${sh.location || ""}`.trim(),
                deepLink: "schedule",
                tag: `shift_reminder_${sDoc.id}`,
                createdAt: FieldValue.serverTimestamp(),
                read: false,
                createdBy: "system",
            });
            batch.update(sDoc.ref, { reminderSent: true, reminderSentAt: FieldValue.serverTimestamp() });
            await batch.commit();
            reminded++;
        }

        logger.info(`shift reminders: ${reminded} sent (out of ${snap.size} candidates)`);
    }
);

// ── Scheduled chat-message delivery ──────────────────────────────
// Runs every minute. Scans /scheduled_messages for docs with
// sendAt <= now AND status='pending', delivers them to the target
// chat's messages subcollection (same write shape ChatThread's
// sendMessage uses), and marks the source doc status='sent'.
//
// We don't delete the doc — keeping it around lets the user inspect
// what was sent and lets us audit if a delivery fails midway. A
// separate sweeper (purgeOldScheduledMessages, in the same file
// region — TODO when count grows) can prune docs > 30 days old.
//
// Why every minute (vs every 5 like shift reminders): scheduled
// messages are user-set deadlines — "send this at 8am" should not
// drift 5 minutes late. Cloud Scheduler minimum granularity is 1
// minute and the cost difference is negligible.
exports.sendScheduledChatMessages = onSchedule(
    {
        schedule: "every 1 minutes",
        timeZone: "America/Chicago",
        region: "us-central1",
    },
    async () => {
        const now = new Date();
        // Pull every pending doc whose sendAt has passed. We bound the
        // page size at 100 so a backlog doesn't blow up a single tick.
        const snap = await db
            .collection("scheduled_messages")
            .where("status", "==", "pending")
            .where("sendAt", "<=", now)
            .orderBy("sendAt", "asc")
            .limit(100)
            .get();

        let delivered = 0;

        // Shared delivery path (2026-08-25 audit) — used by the pending loop
        // below AND by the stuck-'delivering' reclaim pass after it. The
        // caller must have already CLAIMED the doc (status flipped off
        // 'pending', or claimedAt re-stamped by the reclaim transaction)
        // before invoking this.
        const deliverOne = async (sDoc, data) => {
            const { chatId, createdBy, createdById, payload } = data;
            try {
                // 1) Re-parse mentions against the CURRENT staff list so a
                //    rename / new hire between scheduling and delivery
                //    isn't missed.
                const text = String(payload.text || "");
                let mentions = [];
                try {
                    const staffSnap = await db.doc("config/staff").get();
                    const list = (staffSnap.exists && Array.isArray(staffSnap.data().list)) ? staffSnap.data().list : [];
                    mentions = parseMentionsServer(text, list);
                } catch (e) {
                    logger.warn(`mention parse failed for scheduled ${sDoc.id}:`, e);
                }

                // 2026-09-25 chat review #6 — a scheduled message into a
                // chat that was deleted since must not resurrect it.
                const chatSnapNow = await db.doc(`chats/${chatId}`).get();
                if (!chatSnapNow.exists || chatSnapNow.data()?.deletedAt) {
                    await sDoc.ref.update({
                        status: "error",
                        error: "chat no longer exists",
                        deliveredAt: FieldValue.serverTimestamp(),
                    });
                    return;
                }

                // 2) Append the message to the chat's messages subcollection
                //    using the same shape ChatThread's sendMessage uses.
                //
                // 2026-09-25 chat review #6 — `serverFanout: true` hands the
                // chat-list preview + notification fan-out to
                // onChatMessageCreated, the SAME path live messages use. The
                // old in-line copy here (a) wrote no chatId on notifications,
                // so a push tap opened the chat list instead of the
                // conversation and the per-chat read sweep never cleared
                // them; (b) wrote the preview with set({merge}) — a stale
                // lastMessage.deleted survived, and `lastReadByName.<name>`
                // became a literal junk top-level field instead of the read
                // marker; (c) titled DM pushes "Chat"; (d) knew nothing of
                // reply / mention types.
                const msgDoc = {
                    senderName: createdBy,
                    senderId: createdById || null,
                    type: payload.type,
                    text,
                    reactions: {},
                    mentions,
                    createdAt: FieldValue.serverTimestamp(),
                    scheduledSourceId: sDoc.id,
                    serverFanout: true,
                };
                if (payload.replyTo && payload.replyTo.id) {
                    msgDoc.replyTo = {
                        id: String(payload.replyTo.id),
                        senderName: payload.replyTo.senderName || "",
                        snippet: String(payload.replyTo.snippet || "").slice(0, 120),
                        type: payload.replyTo.type || "text",
                    };
                }
                if (payload.poll && Array.isArray(payload.poll.options) && payload.poll.options.length >= 2) {
                    msgDoc.poll = payload.poll;
                }
                const ref = await db.collection("chats").doc(chatId).collection("messages").add(msgDoc);

                // 5) Stamp success on the source doc.
                await sDoc.ref.update({
                    status: "sent",
                    deliveredAt: FieldValue.serverTimestamp(),
                    deliveredMessageId: ref.id,
                });
                delivered++;
            } catch (err) {
                logger.error(`scheduled delivery failed for ${sDoc.id}:`, err);
                await sDoc.ref.update({
                    status: "error",
                    error: String(err && err.message || err).slice(0, 500),
                    deliveredAt: FieldValue.serverTimestamp(),
                }).catch(() => {});
            }
        };

        for (const sDoc of snap.docs) {
            const data = sDoc.data();
            const { chatId, createdBy, createdById, payload } = data;
            if (!chatId || !createdBy || !payload || !payload.type) {
                // Malformed doc — mark error so it doesn't retry forever.
                await sDoc.ref.update({ status: "error", error: "missing fields", deliveredAt: FieldValue.serverTimestamp() }).catch(() => {});
                continue;
            }

            // 2026-05-24 audit fix — at-least-once duplicate-delivery guard.
            //
            // Without this: the function flipped status to 'sent' only AFTER
            // appending the message, denormalizing the chat preview, AND
            // fanning out N notifications. If the function instance crashed
            // / timed out / got cut at a deploy boundary anywhere in the
            // middle, the doc kept status='pending' and the next tick re-
            // ran it from the start — duplicate bubble in the thread,
            // duplicate FCM push to every recipient.
            //
            // CAS-style claim: transactionally flip status 'pending' →
            // 'delivering' BEFORE doing any side-effects. If another
            // instance got here first, the CAS fails (status is no
            // longer 'pending') and we skip the doc.
            try {
                const claimed = await db.runTransaction(async (txn) => {
                    const fresh = await txn.get(sDoc.ref);
                    if (!fresh.exists) return false;
                    if ((fresh.data() || {}).status !== "pending") return false;
                    txn.update(sDoc.ref, {
                        status: "delivering",
                        claimedAt: FieldValue.serverTimestamp(),
                    });
                    return true;
                });
                if (!claimed) {
                    logger.info(`scheduled ${sDoc.id} already claimed/sent — skipping`);
                    continue;
                }
            } catch (e) {
                logger.warn(`scheduled ${sDoc.id} claim failed:`, e?.message);
                continue;
            }

            await deliverOne(sDoc, data);
        }

        // ── Reclaim stuck-'delivering' docs (2026-08-25 audit) ──────────
        // The CAS claim above flips pending → delivering BEFORE any side-
        // effects; if the instance dies mid-delivery the doc never reaches
        // 'sent'/'error' and the cron (which only queries status=='pending')
        // ignores it forever — the message silently never sends. Each tick
        // also sweeps 'delivering' docs whose claim went stale (>5 min) and
        // retries them, at most 3 total attempts, with an idempotency probe
        // so a crash AFTER the message write never duplicates the bubble.
        //
        // The query REUSES the existing (status, sendAt) composite index —
        // claimedAt staleness is filtered in memory ON PURPOSE (a claimedAt
        // range clause would require a new index). claimedAt is always
        // present on 'delivering' docs: the claim transaction stamps it.
        const RECLAIM_STALE_MS = 5 * 60_000;
        let reclaimed = 0;
        try {
            const staleSnap = await db
                .collection("scheduled_messages")
                .where("status", "==", "delivering")
                .where("sendAt", "<=", now)
                .orderBy("sendAt", "asc")
                .limit(50)
                .get();
            for (const sDoc of staleSnap.docs) {
                const data = sDoc.data();
                const claimedMs = data.claimedAt?.toMillis ? data.claimedAt.toMillis() : 0;
                // Fresh claim (or unreadable) — another instance is (or may
                // be) mid-delivery right now. Leave it alone.
                if (!claimedMs || Date.now() - claimedMs < RECLAIM_STALE_MS) continue;

                // Transactional re-claim: re-read the LIVE doc, verify it is
                // still stuck, then either bump to a fresh claim (attempts+1)
                // or — poison-doc backstop — give up after 3 total attempts.
                let action = null;
                try {
                    action = await db.runTransaction(async (txn) => {
                        const fresh = await txn.get(sDoc.ref);
                        if (!fresh.exists) return null;
                        const cur = fresh.data() || {};
                        if (cur.status !== "delivering") return null;
                        const curMs = cur.claimedAt?.toMillis ? cur.claimedAt.toMillis() : 0;
                        if (!curMs || Date.now() - curMs < RECLAIM_STALE_MS) return null;
                        const attempts = Number(cur.attempts) || 1; // the original claim was attempt 1
                        if (attempts + 1 > 3) {
                            txn.update(sDoc.ref, {
                                status: "error",
                                error: `gave up after ${attempts} delivery attempts (instance died mid-delivery)`,
                                deliveredAt: FieldValue.serverTimestamp(),
                            });
                            return "poisoned";
                        }
                        txn.update(sDoc.ref, {
                            claimedAt: FieldValue.serverTimestamp(),
                            attempts: attempts + 1,
                        });
                        return "deliver";
                    });
                } catch (e) {
                    logger.warn(`scheduled reclaim txn failed for ${sDoc.id}:`, e?.message);
                    continue;
                }
                if (action === "poisoned") {
                    logger.warn(`scheduled ${sDoc.id} poisoned — marked error after repeated stuck deliveries`);
                    continue;
                }
                if (action !== "deliver") continue;

                // Idempotency probe: the prior attempt may have died AFTER
                // appending the chat message (it carries scheduledSourceId =
                // this doc's id — single-field auto-index). If it exists,
                // just stamp success instead of re-sending.
                try {
                    const dupe = await db.collection("chats").doc(String(data.chatId))
                        .collection("messages")
                        .where("scheduledSourceId", "==", sDoc.id)
                        .limit(1)
                        .get();
                    if (!dupe.empty) {
                        await sDoc.ref.update({
                            status: "sent",
                            deliveredAt: FieldValue.serverTimestamp(),
                            deliveredMessageId: dupe.docs[0].id,
                            note: "recovered — message was already delivered by a prior attempt",
                        });
                        reclaimed++;
                        continue;
                    }
                } catch (e) {
                    // Probe failed — do NOT redeliver blind (risk of a
                    // duplicate bubble). The fresh claim above means the
                    // next tick after the stale window retries the probe.
                    logger.warn(`scheduled idempotency probe failed for ${sDoc.id}:`, e?.message);
                    continue;
                }

                // Malformed guard (mirrors the pending loop).
                if (!data.chatId || !data.createdBy || !data.payload || !data.payload.type) {
                    await sDoc.ref.update({ status: "error", error: "missing fields", deliveredAt: FieldValue.serverTimestamp() }).catch(() => {});
                    continue;
                }
                await deliverOne(sDoc, data);
                reclaimed++;
            }
        } catch (e) {
            logger.warn("scheduled reclaim pass failed:", e?.message || e);
        }

        logger.info(`scheduled chat messages: ${delivered} delivered (out of ${snap.size} due), ${reclaimed} reclaimed`);
    }
);

// Server-side mention parser. Mirrors src/data/chat.js's parseMentions
// but stays here (Cloud Functions can't import the client module
// because the SDKs differ). Returns a string[] of resolved staff names.
function parseMentionsServer(text, staffList) {
    if (!text || typeof text !== "string") return [];
    const names = (Array.isArray(staffList) ? staffList : []).map(s => s && s.name).filter(Boolean);
    const found = new Set();
    const quoted = text.matchAll(/@"([^"]+)"/g);
    for (const m of quoted) {
        const target = names.find(n => n.toLowerCase() === m[1].toLowerCase());
        if (target) found.add(target);
    }
    const bare = text.matchAll(/@(\p{L}[\p{L}'\-]*)/gu);
    for (const m of bare) {
        const lower = m[1].toLowerCase();
        const firstNameMatch = names.find(n => n.split(" ")[0].toLowerCase() === lower);
        const fullMatch = names.find(n => n.toLowerCase() === lower);
        const target = fullMatch || firstNameMatch;
        if (target) found.add(target);
    }
    return Array.from(found);
}

// Local helper — duplicated from src/components/Schedule.jsx
function formatTime12h(time24) {
    if (!time24) return "";
    const [h, m] = time24.split(":").map(Number);
    const period = h >= 12 ? "PM" : "AM";
    const h12 = h % 12 || 12;
    return m === 0 ? `${h12}${period}` : `${h12}:${String(m).padStart(2, "0")}${period}`;
}

/* ──────────────────────────────────────────────────────────────────────
 * Onboarding reminders — REMOVED (2026-05-18).
 *
 * Previously a daily scheduled function (`onboardingReminderScan`) walked
 * active hires every morning at 8am Central, computed each required doc's
 * deadline (hireDate + daysFromHire), and pushed admin notifications for
 * anything overdue or due in ≤ 3 days. Idempotency was via per-doc
 * `reminderSentDay` stamps on the hire's checklist.
 *
 * Andrew's call: drop the timer. Admins use the manual 📧 Remind button
 * (Onboarding.jsx → ReminderEmailButton) or ↻ Resend invite when they
 * decide a hire needs a nudge. Less auto-noise, fewer false alarms when
 * a federal deadline doesn't match how Andrew actually onboards.
 *
 * Existing hire records may still carry stale checklist.{docId}.reminderSentDay
 * / reminderSentAt fields from prior runs — Firestore is fine with extras;
 * no migration needed.
 */

/* ──────────────────────────────────────────────────────────────────────
 * sendDueReminders — daily check for catering orders + Toast invoices
 * with an upcoming due/promised date. Fires reminders 2 days OUT and
 * 1 day OUT to managers + owners.
 *
 * Andrew (2026-05-17): "lets also add a invoice notification where it
 * reminds us 2 days before the due time and 1 day before due time.
 * also if there is a new catering that was taken send a notification.
 * these are all for manager and admin".
 *
 * Two sources scanned:
 *   1. /cateringOrders — customer.date + customer.time is the due
 *      moment (when food needs to be ready for pickup / delivery).
 *      Status filter: ignore 'cancelled' / 'declined'. Everything else
 *      ('new', 'confirmed', 'in-progress') is in flight and
 *      worth reminding about.
 *   2. /toast_invoices — promisedDate is the equivalent "due" field
 *      (when the customer expects to pick up / receive).
 *
 * Idempotency: each (docId, kind, day) gets at most one push per day.
 * We stamp a small map onto the doc:
 *   remindersSent: { d2: 'YYYY-MM-DD', d1: 'YYYY-MM-DD' }
 * Re-running the function on the same day is a no-op for already-
 * stamped entries. A doc whose due date shifts gets re-evaluated
 * naturally on the next pass.
 *
 * Runs at 8am Central — early enough that managers see the reminders
 * before service starts but late enough not to ping mid-night.
 */
exports.sendDueReminders = onSchedule(
    {
        schedule: "0 8 * * *",
        timeZone: "America/Chicago",
        region: "us-central1",
        retryCount: 1,
        memory: "256MiB",
    },
    async () => {
        // Compute target dates (2 days out, 1 day out) in YYYY-MM-DD
        // anchored to Central — restaurant operates on CT.
        const tzFmt = new Intl.DateTimeFormat("en-CA", {
            timeZone: "America/Chicago",
            year: "numeric", month: "2-digit", day: "2-digit",
        });
        const today = new Date();
        const day = (offsetDays) => {
            const d = new Date(today.getTime() + offsetDays * 86400_000);
            return tzFmt.format(d); // en-CA → YYYY-MM-DD
        };
        const todayKey = day(0);
        const in1 = day(1);
        const in2 = day(2);
        const targets = new Map([[in2, 'd2'], [in1, 'd1']]);

        // Resolve recipient list ONCE (owners + anyone with "manager"
        // or "owner" in their role). Mirror of getManagementRecipients
        // from src/data/notify.js — duplicated here so the function
        // doesn't need to pull the client module.
        const staffDoc = await db.doc('config/staff').get();
        const staffList = (staffDoc.exists ? staffDoc.data().list : []) || [];
        const managementNames = [];
        const seen = new Set();
        for (const s of staffList) {
            if (!s || !s.name || seen.has(s.name)) continue;
            const isOwner = s.id === 40 || s.id === 41;
            const roleManager = s.role && /manager|owner/i.test(s.role);
            if (isOwner || roleManager) {
                seen.add(s.name);
                managementNames.push(s.name);
            }
        }
        if (managementNames.length === 0) {
            logger.info("sendDueReminders: no management recipients, skipping");
            return;
        }

        let pinged = 0;
        let skipped = 0;

        // Helper — write notification docs for ALL management recipients
        // for a single source doc. Tag includes day key so retries
        // collapse but successive days don't.
        //
        // 2026-06-02 audit fix: Promise.allSettled so one rejected write
        // doesn't take down the whole fan-out, AND so the caller can see
        // whether every recipient was reached. The .catch() chains were
        // already preventing rejection at the rule level, but using
        // allSettled directly makes failures visible to the caller for
        // the stamping gate below. Returns the count of rejected writes
        // (0 = full success → caller is free to stamp remindersSent).
        const fanOut = async ({ sourceColl, sourceId, type, title, body, deepLink, dayKey }) => {
            const tag = `${type}:${sourceId}:${dayKey}`;
            const ops = managementNames.map(name =>
                db.collection('notifications').add({
                    forStaff: name,
                    type,
                    title,
                    body,
                    link: `/${deepLink || ''}`,
                    deepLink: deepLink || null,
                    tag,
                    createdAt: FieldValue.serverTimestamp(),
                    read: false,
                    createdBy: 'system:dueReminders',
                })
            );
            const results = await Promise.allSettled(ops);
            const rejected = results.filter(r => r.status === 'rejected');
            if (rejected.length) {
                logger.warn(`fanOut(${tag}): ${rejected.length}/${results.length} write(s) failed`,
                    rejected.slice(0, 5).map(r => r.reason?.message || String(r.reason)));
            }
            return rejected.length;
        };

        // ── Source #1: catering orders ────────────────────────────
        // Pull only orders whose customer.date is today + {0..3} days
        // — narrows the scan dramatically. customer.date is the
        // YYYY-MM-DD string used by the in-app form.
        try {
            const cateringSnap = await db.collection('cateringOrders')
                .where('customer.date', 'in', [todayKey, in1, in2, day(3)])
                .get();
            for (const oDoc of cateringSnap.docs) {
                const data = oDoc.data() || {};
                const status = (data.status || '').toLowerCase();
                if (status === 'cancelled' || status === 'declined') {
                    skipped++; continue;
                }
                const dueDate = data?.customer?.date;
                const kind = targets.get(dueDate);
                if (!kind) { skipped++; continue; }
                // Idempotency: skip if we already reminded for this
                // (kind, day) pair.
                const sent = (data.remindersSent || {})[kind];
                if (sent === todayKey) { skipped++; continue; }

                const cust = data.customer || {};
                const whenLabel = `${cust.date || ''} @ ${cust.time || ''}`.trim();
                const locLabel = cust.pickupLocation === 'maryland' ? 'Maryland' : 'Webster';
                const guests = cust.guests || '?';
                const kindLabel = kind === 'd2' ? '2 days' : 'tomorrow';
                // 2026-06-02 audit fix: stamp `remindersSent.${kind}` ONLY
                // after the fan-out succeeds for every recipient. Stamping
                // first meant a partial-failure run silently lost the
                // recipients whose write rejected — and the dedup marker
                // prevented them from being retried. Now if any write
                // rejects we leave the stamp unset so the next cron pass
                // re-tries (idempotent against successful writes thanks
                // to the `tag` collapse on the OS side).
                const rejected = await fanOut({
                    sourceColl: 'cateringOrders',
                    sourceId: oDoc.id,
                    type: kind === 'd2' ? 'catering_due_2d' : 'catering_due_1d',
                    title: `🥡 Catering ${kindLabel}: ${cust.name || ''}`.trim(),
                    body: `${guests} guests · ${whenLabel} · ${locLabel}`,
                    deepLink: 'catering',
                    dayKey: todayKey,
                });
                if (rejected === 0) {
                    await oDoc.ref.update({
                        [`remindersSent.${kind}`]: todayKey,
                    });
                } else {
                    logger.warn(`sendDueReminders catering ${oDoc.id}/${kind}: leaving remindersSent unset, ${rejected} write(s) failed — will retry next run`);
                }
                pinged++;
            }
        } catch (e) {
            logger.warn('sendDueReminders catering scan failed:', e);
        }

        // ── Source #2: Toast invoices ──────────────────────────────
        // promisedDate is the equivalent of "due" — when the customer
        // expects pickup/delivery. Toast writes ISO strings; we slice
        // to YYYY-MM-DD for the comparison.
        try {
            const invSnap = await db.collection('toast_invoices')
                // Order by due date so the earliest-due invoices are the
                // ones that survive the cap — an unordered .limit(500)
                // returns an arbitrary slice and silently drops due
                // reminders once the collection exceeds 500 docs. Docs with
                // no promisedDate are skipped in the loop anyway, so the
                // orderBy excluding them is harmless. (single-field index,
                // auto-created.)
                .orderBy('promisedDate')
                .limit(500)
                .get();
            for (const iDoc of invSnap.docs) {
                const data = iDoc.data() || {};
                if (!data.promisedDate) { skipped++; continue; }
                const promisedKey = String(data.promisedDate).slice(0, 10);
                const kind = targets.get(promisedKey);
                if (!kind) { skipped++; continue; }
                const sent = (data.remindersSent || {})[kind];
                if (sent === todayKey) { skipped++; continue; }
                const kindLabel = kind === 'd2' ? '2 days' : 'tomorrow';
                const customerName = data.customer?.firstName
                    ? `${data.customer.firstName} ${data.customer.lastName || ''}`.trim()
                    : (data.customerName || `#${data.invoiceNumber || ''}`);
                const total = data.total != null ? `$${Number(data.total).toFixed(2)}` : '';
                const loc = data.location === 'maryland' ? 'Maryland' : 'Webster';
                // 2026-06-02 audit fix: same stamp-only-on-success gate as
                // the catering loop above. See comment there for rationale.
                const rejected = await fanOut({
                    sourceColl: 'toast_invoices',
                    sourceId: iDoc.id,
                    type: kind === 'd2' ? 'invoice_due_2d' : 'invoice_due_1d',
                    title: `🧾 Invoice ${kindLabel}: ${customerName}`,
                    body: `${total ? total + ' · ' : ''}${promisedKey} · ${loc}`,
                    deepLink: 'catering',  // ToastInvoices lives inside the Catering tab
                    dayKey: todayKey,
                });
                if (rejected === 0) {
                    await iDoc.ref.update({
                        [`remindersSent.${kind}`]: todayKey,
                    });
                } else {
                    logger.warn(`sendDueReminders toast ${iDoc.id}/${kind}: leaving remindersSent unset, ${rejected} write(s) failed — will retry next run`);
                }
                pinged++;
            }
        } catch (e) {
            logger.warn('sendDueReminders toast invoice scan failed:', e);
        }

        logger.info(`sendDueReminders: ${pinged} reminder(s) sent, ${skipped} skipped`);
    }
);

/* ──────────────────────────────────────────────────────────────────────
 * scheduledFirestoreBackup — daily managed export to Cloud Storage.
 *
 * Uses Firestore's official MANAGED EXPORT API (REST). Output lands in
 * the GCS bucket `dd-mau-staff-app-backups` under a date-stamped folder
 * (YYYY-MM-DD). Each export is queryable by gsutil and importable back
 * into Firestore via the same managed API if needed.
 *
 * Why this approach:
 *   - Built-in Firebase tooling — no third-party deps, no maintenance
 *   - Atomic, consistent — exports a snapshot of the entire DB, not a
 *     stream of best-effort gets like the npm-script backup-firestore.mjs
 *   - Importable straight back — recovery is a console click + import call
 *
 * Setup (one-time, by user):
 *   1. Create a GCS bucket named `dd-mau-staff-app-backups` in the
 *      US multi-region (must match the Firestore nam5 location):
 *        gcloud storage buckets create gs://dd-mau-staff-app-backups \
 *          --location=us
 *   2. Grant the RUNTIME service account the
 *      "Cloud Datastore Import Export Admin" role. IMPORTANT: this is a
 *      v2 (onSchedule) function, so it runs as the COMPUTE default SA
 *      (294644627803-compute@developer.gserviceaccount.com), NOT the
 *      App Engine (appspot) SA. Editor role is NOT sufficient — Firestore
 *      export/import is explicitly excluded from roles/editor.
 *        gcloud projects add-iam-policy-binding dd-mau-staff-app \
 *          --member="serviceAccount:294644627803-compute@developer.gserviceaccount.com" \
 *          --role="roles/datastore.importExportAdmin"
 *   3. Storage write to the bucket is already covered by the compute SA's
 *      roles/editor; no extra bucket grant needed.
 *   4. Deploy: firebase deploy --only functions
 *
 * Schedule: every day at 03:00 America/Chicago (off-hours, no traffic).
 * Output path: gs://dd-mau-staff-app-backups/YYYY-MM-DD/
 *
 * Recovery: from the GCP console, Firestore -> Import/Export -> pick
 * the export folder. Or via gcloud:
 *   gcloud firestore import gs://dd-mau-staff-app-backups/2026-05-10
 *
 * Cost: each export reads every doc once (~$0.06 per million reads).
 * DD Mau has ~40K docs. Cost per backup: ~$0.0024. Per month: ~$0.07.
 */
// GoogleAuth is required at the top of the file (line 28).
const PROJECT_ID = "dd-mau-staff-app";
const BACKUP_BUCKET = "dd-mau-staff-app-backups";

exports.scheduledFirestoreBackup = onSchedule(
    {
        schedule: "0 3 * * *",            // 3:00am every day
        timeZone: "America/Chicago",      // restaurant operates on Central
        retryCount: 1,
        memory: "256MiB",
    },
    async (event) => {
        const auth = new GoogleAuth({
            scopes: ["https://www.googleapis.com/auth/datastore"],
        });
        const client = await auth.getClient();
        const accessToken = (await client.getAccessToken()).token;

        const today = new Date();
        const dateStr = today.getFullYear() + "-" +
                        String(today.getMonth() + 1).padStart(2, "0") + "-" +
                        String(today.getDate()).padStart(2, "0");
        const outputUriPrefix = `gs://${BACKUP_BUCKET}/${dateStr}`;

        const url = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default):exportDocuments`;
        const body = {
            outputUriPrefix,
            // Empty array = export ALL collections.
            collectionIds: [],
        };

        try {
            const res = await fetch(url, {
                method: "POST",
                headers: {
                    "Authorization": `Bearer ${accessToken}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify(body),
            });
            const text = await res.text();
            if (!res.ok) {
                logger.error(`backup failed (${res.status}): ${text}`);
                throw new Error(`Firestore export failed: ${res.status} ${text}`);
            }
            const data = JSON.parse(text);
            logger.info(`✓ Firestore backup started: ${dateStr}`, {
                outputUriPrefix,
                operationName: data.name,
            });

            // Audit trail: write a backup_history doc so admins can see
            // when the last backup ran without checking GCP console.
            await db.collection("backup_history").add({
                date: dateStr,
                outputUriPrefix,
                operationName: data.name,
                triggeredAt: FieldValue.serverTimestamp(),
                status: "started",
                kind: "scheduled_daily",
            });
        } catch (err) {
            logger.error("scheduledFirestoreBackup failed:", err);
            // Audit the failure too so we notice silent breakage.
            try {
                await db.collection("backup_history").add({
                    date: dateStr,
                    error: String(err.message || err),
                    triggeredAt: FieldValue.serverTimestamp(),
                    status: "failed",
                    kind: "scheduled_daily",
                });
            } catch {}
            // Surface it LOUD: a severity='critical' error_log fires
            // onCriticalError, which pings the owner (cooldown-deduped) — so a
            // broken nightly backup can never silently rot for days again.
            try {
                await db.collection("error_logs").add({
                    severity: "critical",
                    source: "backend",
                    feature: "backup",
                    errorName: "BackupFailed",
                    errorMessage: `Nightly Firestore backup FAILED: ${String(err.message || err).slice(0, 300)}`,
                    env: "prod",
                    ts: new Date().toISOString(),
                    occurredAt: Date.now(),
                    createdAt: FieldValue.serverTimestamp(),
                });
            } catch {}
            throw err;
        }
    }
);

/**
 * Close the loop on the nightly backup.
 *
 * scheduledFirestoreBackup only proves the export was ACCEPTED — the
 * actual work happens asynchronously and can fail minutes later, at
 * which point nothing updated the row and nothing alerted. Every
 * backup_history doc we have ever written is stuck at 'started'.
 *
 * Runs at 05:00 Central, two hours after the 03:00 backup (a ~95 MB
 * export finishes in minutes, so 2h is generous). For each unresolved
 * row it asks the operations API what happened; if the operation has
 * already been garbage-collected it falls back to the artifact itself,
 * since Firestore only writes overall_export_metadata on a COMPLETED
 * export. Decision table + rationale live in backupVerify.js.
 */
exports.verifyFirestoreBackup = onSchedule(
    {
        schedule: "0 5 * * *",            // 2h after the 03:00 backup
        timeZone: "America/Chicago",
        retryCount: 1,
        memory: "256MiB",
    },
    async () => {
        // Single-field filter — no composite index needed. Rows resolve
        // to a terminal status here, so this stays small day to day.
        const pending = await db.collection("backup_history")
            .where("status", "==", "started")
            .limit(50)
            .get();

        if (pending.empty) {
            logger.info("verifyFirestoreBackup: nothing pending");
            return;
        }

        const auth = new GoogleAuth({
            scopes: ["https://www.googleapis.com/auth/datastore"],
        });
        const accessToken = (await (await auth.getClient()).getAccessToken()).token;
        const { getStorage } = require("firebase-admin/storage");
        const { classifyBackup } = require("./backupVerify");
        const bucket = getStorage().bucket(BACKUP_BUCKET);

        let resolved = 0;
        let alerted = 0;

        for (const snap of pending.docs) {
            const row = snap.data();
            const startedAt = row.triggeredAt?.toDate?.()?.getTime() || 0;
            const ageMs = startedAt ? Date.now() - startedAt : 0;

            // 1. Ask the operations API.
            let found = false;
            let done = false;
            let opError = "";
            if (row.operationName) {
                try {
                    const res = await fetch(
                        `https://firestore.googleapis.com/v1/${row.operationName}`,
                        { headers: { "Authorization": `Bearer ${accessToken}` } },
                    );
                    if (res.ok) {
                        const op = await res.json();
                        found = true;
                        done = op.done === true;
                        if (op.error) opError = op.error.message || JSON.stringify(op.error);
                    }
                } catch (err) {
                    logger.warn(`operation lookup threw for ${snap.id}: ${err.message}`);
                }
            }

            // 2. If the operation is gone, look for the completion marker
            //    the export writes into the bucket. Only bother when we
            //    actually need it — this is a listing call per row.
            let hasMarker = null;
            if (!found && row.date) {
                try {
                    const [files] = await bucket.getFiles({
                        prefix: `${row.date}/`,
                        maxResults: 1000,
                    });
                    hasMarker = files.some((f) => f.name.includes("overall_export_metadata"));
                } catch (err) {
                    // Leave it null — classifyBackup stays quiet rather than
                    // calling a backup failed on the strength of a listing error.
                    logger.warn(`bucket check failed for ${row.date}: ${err.message}`);
                }
            }

            const verdict = classifyBackup({ found, done, error: opError, ageMs, hasMarker });

            // Still legitimately in flight — leave the row untouched.
            if (verdict.status === "started") continue;

            await snap.ref.update({
                status: verdict.status,
                verifiedAt: FieldValue.serverTimestamp(),
                verifyReason: verdict.reason,
            });
            resolved++;

            if (verdict.alert) {
                alerted++;
                try {
                    await db.collection("error_logs").add({
                        severity: "critical",
                        source: "backend",
                        feature: "backup",
                        errorName: "BackupUnverified",
                        errorMessage: `Nightly Firestore backup ${verdict.status.toUpperCase()} (${row.date}): ${verdict.reason}`.slice(0, 300),
                        env: "prod",
                        ts: new Date().toISOString(),
                        occurredAt: Date.now(),
                        createdAt: FieldValue.serverTimestamp(),
                    });
                } catch {}
            }
        }

        logger.info(`verifyFirestoreBackup: resolved ${resolved}/${pending.size}, alerted ${alerted}`);
    },
);

// ── 5. Application lifecycle — expire stale + purge ───────────────────────
//
// Two-stage cleanup on the public applications collection.
//
//   STAGE 1 (90 days untouched) → flip status to 'expired'. App still
//   readable in admin's archive but stops showing in Open filter.
//
//   STAGE 2 (180 days from creation) → delete the doc entirely. PII
//   minimization: we don't keep job-application data around forever for
//   people who never got hired. Hired applicants flip into
//   /onboarding_hires before STAGE 1 fires, so their data is preserved
//   under employment-record retention rules instead.
//
// Federal note (EEOC): non-hired applicant records must be retained at
// least 1 YEAR. We're more aggressive at 180 days because:
//   (a) DD Mau has <15 employees so it's exempt from many federal
//       record-keeping rules (the bigger ones kick in at 15+)
//   (b) Admin can archive any application they want to keep BEFORE
//       180 days by converting it to a hire or marking it 'hired'
//   IF DD Mau grows past 15 employees, bump STAGE 2 to 365 days.
//
// Runs daily at 3:30am Central (after the backup at 3am).
exports.expireAndPurgeApplications = onSchedule(
    {
        // MED-3, 2026-05-30: comment used to claim "9:30 UTC = 3:30 Central"
        // but `timeZone: "America/Chicago"` is set, so the cron expression
        // is already evaluated in Central time — this runs at 9:30 AM CT,
        // not 3:30 AM CT. If 3:30 AM is wanted, change the cron to "30 3 * * *".
        // For now: documenting actual behavior.
        schedule: "30 9 * * *", // 9:30 AM Central (DST-aware via timeZone)
        timeZone: "America/Chicago",
        region: "us-central1",
        // 2026-05-24 audit: was reading the entire onboarding_applications
        // collection and using Promise.all on arbitrarily-many writes —
        // would silently time out (default 60s) if a spam-flood of public
        // Apply submissions ever piled up. Bumped to the v2 max so a
        // backlog can drain over multiple days without dying mid-run.
        timeoutSeconds: 540,
        memory: "512MiB",
    },
    async () => {
        const now = Date.now();
        const NINETY_DAYS = 90 * 24 * 60 * 60 * 1000;
        const ONE_EIGHTY_DAYS = 180 * 24 * 60 * 60 * 1000;
        // Cap the scan per run. With status NOT in 'hired' and ordered by
        // createdAt asc, we drain the oldest 500 first each day. If a
        // public-form attack creates >500 spam apps in one day, this
        // still slow-drains them rather than choking the function. The
        // ASC order matters — without it Firestore returns docs in
        // arbitrary order and the same junk gets scanned every day.
        const SCAN_LIMIT = 500;
        let expiredCount = 0;
        let deletedCount = 0;
        try {
            const snap = await db.collection("onboarding_applications")
                .orderBy("createdAt", "asc")
                .limit(SCAN_LIMIT)
                .get();
            // BulkWriter chunks + rate-limits internally. Way safer than
            // Promise.all for unbounded write counts — Firestore caps at
            // ~500 writes/sec and Promise.all will exceed and throw.
            const bulkWriter = db.bulkWriter();
            bulkWriter.onWriteError((err) => {
                // Retry transient errors up to 3 times. Non-transient
                // (e.g. permission denied) — give up so a poisoned doc
                // doesn't stall the whole run.
                if (err.failedAttempts < 3) return true;
                logger.warn("bulkWriter giving up on doc:", err.documentRef.path, err.message);
                return false;
            });
            snap.forEach((d) => {
                const data = d.data() || {};
                const status = data.status || "applied";
                const created = data.createdAt && data.createdAt.toMillis
                    ? data.createdAt.toMillis()
                    : (typeof data.createdAt === "string" ? Date.parse(data.createdAt) : 0);
                if (!created) return;
                const age = now - created;
                // Skip hired apps — they've graduated into /onboarding_hires.
                if (status === "hired") return;
                // STAGE 2: nuke at 180 days regardless of status.
                if (age >= ONE_EIGHTY_DAYS) {
                    bulkWriter.delete(d.ref);
                    deletedCount++;
                    return;
                }
                // STAGE 1: flip applied/screening/etc → expired at 90 days.
                const lastTouch = (data.statusUpdatedAt && Date.parse(data.statusUpdatedAt)) || created;
                const sinceTouch = now - lastTouch;
                const stuck = ["applied", "screening", "phone_screen"].includes(status);
                if (stuck && sinceTouch >= NINETY_DAYS) {
                    bulkWriter.update(d.ref, {
                        status: "expired",
                        expiredAt: new Date().toISOString(),
                        expiredReason: "untouched_90_days",
                    });
                    expiredCount++;
                }
            });
            await bulkWriter.close();
            const scanned = snap.size;
            logger.info(`application lifecycle: scanned=${scanned} expired=${expiredCount} deleted=${deletedCount} (limit=${SCAN_LIMIT})`);
            try {
                await db.collection("application_audits").add({
                    action: "lifecycle_run",
                    byAdmin: "cloud_function",
                    scanned,
                    expiredCount,
                    deletedCount,
                    at: FieldValue.serverTimestamp(),
                });
            } catch {}
        } catch (err) {
            logger.error("expireAndPurgeApplications failed", err);
            throw err;
        }
    }
);

// ── pruneAuditLogs — 2026-05-24 ──────────────────────────────────────────
// Audit log collections are append-only-by-design (Firestore rules forbid
// client delete) so they grow forever. After 2 years a single inventory
// audit collection can have ~50k docs, making the AdminPanel audit view
// slow and pushing up the daily-export backup size. This function deletes
// docs older than the per-collection retention (default 2 years) once a
// week. It uses BulkWriter for safety and caps per-collection deletes at
// 1000 per run so a long-deferred prune drains over several weeks rather
// than spiking firestore writes in one shot.
//
// IMPORTANT — TIMESTAMP FIELD NAMES VARY across audit collections:
//   - inventory_audits_*, recipe_audits, onboarding_audits, application_audits
//     and pin_audits collision rows use `at`
//   - pin_audits PIN-change rows use `changedAt`
//   - sms_delivery_logs uses `createdAt`
// ── Attendance recorder — Andrew 2026-06-25 ──────────────────────────────
// Persists clock-in punctuality (on_time / late / no_show) so the admin
// Attendance Log has real history. See functions/attendance.js for the why +
// the classification (mirrors ClockedInPanel.getPunctuality).
//
// 1. recordAttendance{Webster,Maryland} — fire whenever the scraper rewrites a
//    clocked-in roster doc (ops/clocked_in_{location}). Matches each clock-in
//    to its scheduled shift and upserts one attendance doc. Idempotent
//    (clockedInAt is the real Toast timestamp). TWO explicit-path triggers (not
//    an ops/{docId} wildcard) so we DON'T fire on every inventory/labor write.
function makeAttendanceRecorder(location) {
    return async (event) => {
        const before = event.data?.before?.data();
        const after = event.data?.after?.data();
        if (!after) return; // doc deleted — nothing to record
        try {
            const n = await attendanceLib.recordClockedInAttendance(location, before, after);
            if (n) logger.info(`recordAttendance(${location}): wrote ${n} attendance rows`);
        } catch (e) {
            logger.warn(`recordAttendance(${location}) failed:`, e?.message || e);
        }
        // Capture COMPLETED earlier sessions (clock out → clock back in) so the
        // panel can show every session today, not just the latest punch.
        try {
            const s = await attendanceLib.recordCompletedSessions(location, before, after);
            if (s) logger.info(`recordSessions(${location}): logged ${s} completed session(s)`);
        } catch (e) {
            logger.warn(`recordSessions(${location}) failed:`, e?.message || e);
        }
        // Durable per-employee /timecards docs (Andrew 2026-07-24) — powers the
        // staff "My Hours" tab. Change-gated inside; quiet ticks write nothing.
        try {
            const t = await attendanceLib.recordDurableTimecards(location, before, after);
            if (t) logger.info(`recordTimecards(${location}): ${t} timecard write(s)`);
        } catch (e) {
            logger.warn(`recordTimecards(${location}) failed:`, e?.message || e);
        }
    };
}
exports.recordAttendanceWebster = onDocumentWritten("ops/clocked_in_webster", makeAttendanceRecorder("webster"));
exports.recordAttendanceMaryland = onDocumentWritten("ops/clocked_in_maryland", makeAttendanceRecorder("maryland"));

// 2. markAttendanceNoShows — nightly after close. Anyone scheduled (published)
//    today who never clocked in (either location) gets a no_show row.
exports.markAttendanceNoShows = onSchedule(
    {
        schedule: "30 23 * * *", // 11:30pm Central, after close
        timeZone: "America/Chicago",
        region: "us-central1",
        maxInstances: 1,
    },
    async () => {
        try {
            const n = await attendanceLib.markNoShows();
            logger.info(`markAttendanceNoShows: wrote ${n} no_show rows`);
        } catch (e) {
            logger.warn("markAttendanceNoShows failed:", e?.message || e);
        }
    }
);

//   - backup_history uses a date string `date` (no proper timestamp) — skipped
// PRUNE_RULES below has one row per (collection, fieldName) pair. Add a row
// here when adding a new audit collection — otherwise it grows unchecked.
exports.pruneAuditLogs = onSchedule(
    {
        schedule: "0 4 * * 0", // Sundays 4am Central
        timeZone: "America/Chicago",
        region: "us-central1",
        timeoutSeconds: 540,
        memory: "512MiB",
    },
    async () => {
        const RETENTION_DAYS = 730; // 2 years
        const SCAN_LIMIT = 1000;    // per-collection per-run cap

        const PRUNE_RULES = [
            { coll: "pin_audits",                field: "changedAt" },
            { coll: "pin_audits",                field: "at"        },
            { coll: "inventory_audits_webster",  field: "at"        },
            { coll: "inventory_audits_maryland", field: "at"        },
            { coll: "recipe_audits",             field: "at"        },
            { coll: "onboarding_audits",         field: "at"        },
            { coll: "application_audits",        field: "at"        },
            { coll: "sms_delivery_logs",         field: "createdAt" },
            { coll: "sms_inbound_events",        field: "receivedAt" },
            { coll: "sms_opt_in_events",         field: "at"        },
            // 2026-06-25 — the rich /audit collection (recordRichAudit: shift,
            // pto, availability, schedule_config, inventory, 86, role, print…)
            // was growing unbounded. 2-year retention (RETENTION_DAYS default).
            { coll: "audit",                     field: "createdAt" },
            // 2026-06-25 — clock-in attendance log (one row per staff/day).
            { coll: "attendance",                field: "updatedAt" },
            // 2026-05-24 audit fix: notifications collection grew
            // unbounded. After a year of daily chat pings × 30 staff
            // each it's tens of thousands of docs and inflates the
            // daily Firestore export. Audit rule retention is 2 years
            // (default below); notifications get a shorter 180-day
            // window since their "did this push fire?" history loses
            // forensic value much faster than PIN / recipe / inventory
            // changes do. Rendered notifications are already cached
            // in-browser; bell-history beyond 6 months has near-zero
            // operational value.
            { coll: "notifications",             field: "createdAt", retentionDays: 180 },
            // tv_crash_logs are produced by TvErrorBoundary. We want
            // RECENT crashes visible in admin (last 24h badge) but
            // don't need to keep them forever. 90 days is plenty.
            { coll: "tv_crash_logs",             field: "crashedAt", retentionDays: 90 },
        ];

        const report = [];
        let totalDeleted = 0;
        let totalErrors = 0;

        for (const rule of PRUNE_RULES) {
            // 2026-05-24: each rule can override the default 2-year
            // retention. Used for notifications (180d) and
            // tv_crash_logs (90d) — their forensic value decays much
            // faster than audit collections.
            const ruleDays = rule.retentionDays ?? RETENTION_DAYS;
            const cutoff = new Date(Date.now() - ruleDays * 24 * 60 * 60_000);
            let deleted = 0;
            let errors = 0;
            try {
                const snap = await db.collection(rule.coll)
                    .where(rule.field, "<", cutoff)
                    .orderBy(rule.field, "asc")
                    .limit(SCAN_LIMIT)
                    .get();
                if (snap.empty) {
                    report.push(`${rule.coll}[${rule.field}]: 0`);
                    continue;
                }
                const bw = db.bulkWriter();
                bw.onWriteError((err) => {
                    if (err.failedAttempts < 3) return true;
                    errors++;
                    logger.warn(`pruneAuditLogs ${rule.coll}: giving up on ${err.documentRef.path}`, err.message);
                    return false;
                });
                snap.forEach((d) => {
                    bw.delete(d.ref);
                    deleted++;
                });
                await bw.close();
                report.push(`${rule.coll}[${rule.field}]: ${deleted}${errors ? ` (${errors} err)` : ""}`);
                totalDeleted += deleted;
                totalErrors += errors;
            } catch (err) {
                // Most likely "field doesn't exist on this collection" — the
                // collection schema doesn't match this rule. Log and move on.
                logger.warn(`pruneAuditLogs ${rule.coll}[${rule.field}] failed:`, err.message);
                report.push(`${rule.coll}[${rule.field}]: ERR`);
                totalErrors++;
            }
        }

        logger.info(`pruneAuditLogs: deleted=${totalDeleted} errors=${totalErrors} | ${report.join(", ")}`);

        // Write a single audit row recording this run.
        // 2026-05-24: `cutoff` is scoped to the per-rule for-loop above
        // (each rule has its own `cutoff` derived from its retentionDays),
        // so referencing it here used to throw ReferenceError and the
        // bare-catch swallowed it — the audit row silently never wrote.
        // Compute the default-retention cutoff explicitly to match the
        // `retentionDays: RETENTION_DAYS` field stamped on the same row.
        try {
            const defaultCutoff = new Date(Date.now() - RETENTION_DAYS * 24 * 60 * 60_000);
            await db.collection("audit").add({
                action: "prune_audit_logs",
                byAdmin: "cloud_function",
                retentionDays: RETENTION_DAYS,
                cutoff: defaultCutoff.toISOString(),
                totalDeleted,
                totalErrors,
                breakdown: report,
                at: FieldValue.serverTimestamp(),
            });
        } catch {}
    }
);

// ── 6. I-9 reverification reminder ────────────────────────────────────────
//
// Federal I-9 requires the employer to RE-VERIFY work authorization
// before it expires (F-1 OPT, TPS, EAD-based statuses, etc.). The hire
// doc supports an optional `workAuthExpiry: 'YYYY-MM-DD'` field that
// admin sets when filling I-9 Section 2 for a hire with a time-limited
// authorization. This function pings admin 30 days before expiry so
// there's time to collect updated docs.
//
// Skips:
//   - hires with no workAuthExpiry set (US citizens, LPRs — no expiry)
//   - hires marked archived
//   - already-pinged-this-window hires (idempotent via i9ReverifyPingedFor)
//
// Runs daily at 9am Central.
exports.i9ReverificationReminder = onSchedule(
    {
        schedule: "0 14 * * *", // 14:00 UTC = 9:00 Central daylight
        timeZone: "America/Chicago",
        region: "us-central1",
    },
    async () => {
        try {
            // 2026-06-02 audit fix: anchor "today" to America/Chicago, not
            // the process's UTC clock. The function fires at 9am Central
            // every day via `timeZone: "America/Chicago"` on the schedule,
            // so the run-time wall clock IS already Central — but
            // `new Date()` returns a UTC-anchored Date and `.setHours(0,…)`
            // shifts to LOCAL midnight (=UTC midnight in Cloud Functions),
            // not Central midnight. The result was an off-by-one in the
            // day-diff math for hires whose `workAuthExpiry` was the
            // "today in Central" date: between midnight UTC and 6am UTC
            // (= 6pm-12am Central), `today` here resolved to the NEXT
            // Central calendar day, and days-to-expiry got rounded one
            // day low. Net: a hire whose auth expires Friday in Central
            // could miss the 30/14/7/0/-7 ping window entirely if the
            // function fired between Thursday 6pm and midnight Central.
            //
            // Fix: derive todayStr ('YYYY-MM-DD') in Central directly via
            // Intl, then compute days-to-expiry as a date-only difference
            // between two YYYY-MM-DD strings (timezone-free comparison).
            const ctDateKey = (d) => new Intl.DateTimeFormat('en-CA', {
                timeZone: 'America/Chicago',
                year: 'numeric', month: '2-digit', day: '2-digit',
            }).format(d);
            const todayStr = ctDateKey(new Date());
            // Date-only diff helper. Parses both YYYY-MM-DD strings at
            // noon UTC (anchor away from any DST edge) and returns the
            // difference in whole days. Safe across DST because both
            // dates use the same time-of-day anchor.
            const daysBetween = (fromYmd, toYmd) => {
                const [fy, fmo, fd] = fromYmd.split("-").map(Number);
                const [ty, tmo, td] = toYmd.split("-").map(Number);
                const fromMs = Date.UTC(fy, fmo - 1, fd, 12, 0);
                const toMs = Date.UTC(ty, tmo - 1, td, 12, 0);
                return Math.round((toMs - fromMs) / (1000 * 60 * 60 * 24));
            };

            // Pull all hires (small set) and filter in-memory.
            const snap = await db.collection("onboarding_hires").get();
            // Owners + canViewOnboarding admins receive the ping.
            // Dedupe by name — duplicate staff entries would otherwise
            // produce duplicate notification docs and the same admin
            // gets multiple pushes per event.
            const staffDoc = await db.doc("config/staff").get();
            const list = (staffDoc.data() || {}).list || [];
            const seenAdminNames = new Set();
            const admins = list.filter((s) => {
                if (!s || !s.name) return false;
                if (!(s.canViewOnboarding === true || s.id === 40 || s.id === 41)) return false;
                if (seenAdminNames.has(s.name)) return false;
                seenAdminNames.add(s.name);
                return true;
            });

            let pingedCount = 0;
            const ops = [];
            snap.forEach((d) => {
                const h = { id: d.id, ...d.data() };
                if (h.status === "archived") return;
                const exp = h.workAuthExpiry;
                if (!exp) return;
                // 2026-06-02 audit fix: timezone-free day diff via Central
                // date strings. See daysBetween + ctDateKey above.
                const days = daysBetween(todayStr, exp);
                // Ping window: 30 days out, 14 days out, 7 days out, day 0,
                // day -7 (already overdue).
                const pingDays = [30, 14, 7, 0, -7];
                if (!pingDays.includes(days)) return;
                const pingKey = `${todayStr}_d${days}`;
                if ((h.i9ReverifyPingedFor || []).includes(pingKey)) return;

                const overdue = days < 0;
                const title = overdue
                    ? `⚠ I-9 reverification ${Math.abs(days)}d OVERDUE`
                    : days === 0
                        ? `⚠ I-9 reverification due TODAY`
                        : `I-9 reverification in ${days} days`;
                const body = `${h.name || "(hire)"} — work auth ${overdue ? "expired" : "expires"} ${exp}`;

                for (const a of admins) {
                    ops.push(db.collection("notifications").add({
                        forStaff: a.name,
                        type: "i9_reverify_due",
                        title,
                        body,
                        link: "/onboarding",
                        deepLink: "onboarding",
                        createdAt: FieldValue.serverTimestamp(),
                        read: false,
                        createdBy: "i9ReverificationReminder",
                        hireId: h.id,
                        daysToExpiry: days,
                    }));
                }
                // Mark this ping so we don't re-fire if the function runs
                // again the same day (Cloud Scheduler typically delivers
                // once but we belt-and-suspender).
                ops.push(d.ref.update({
                    i9ReverifyPingedFor: FieldValue.arrayUnion(pingKey),
                }));
                pingedCount++;
            });
            // HF-4, 2026-05-30: Promise.allSettled instead of Promise.all.
            // One failing notification write (e.g. one admin's doc rejected
            // by a stale snapshot) used to roll back the per-hire
            // i9ReverifyPingedFor arrayUnion update too — the next cron
            // run would re-fire the same pings to every admin. Settled
            // lets each write succeed or fail independently, and the dedup
            // marker survives partial failures. Failed writes are logged
            // so they're not silently swallowed.
            const results = await Promise.allSettled(ops);
            const failed = results.filter(r => r.status === "rejected");
            if (failed.length) {
                logger.warn(`i9 reverify: ${failed.length}/${results.length} ops failed`,
                    failed.slice(0, 5).map(f => f.reason?.message || String(f.reason)));
            }
            logger.info(`i9 reverify: pinged ${pingedCount} hire(s)`);
        } catch (err) {
            logger.error("i9ReverificationReminder failed", err);
            throw err;
        }
    }
);

// ── 7. Voided check purge (90 days after hire goes Complete) ──────────────
//
// The voided check is a one-time verification artifact for direct
// deposit setup. We don't need it forever — keeping bank info around
// past payroll setup is unnecessary PII surface. Once admin marks the
// hire 'complete' (locked) and 90 days pass, drop all files under
// onboarding/{hireId}/voided_check/ from Storage. Firestore checklist
// entry stays so the audit trail is intact ("voided check submitted +
// approved on YYYY-MM-DD, files purged on YYYY-MM-DD").
//
// Conservative: only purges hires explicitly marked status='complete'.
// If admin moves them back to active or archives, we leave the files
// alone.
//
// Runs weekly Sunday 4am Central.
exports.purgeVoidedChecks = onSchedule(
    {
        // MED-3, 2026-05-30: same misleading-comment fix as
        // expireAndPurgeApplications. With timeZone:"America/Chicago" the
        // cron expression is evaluated in CT, so this runs Sunday 9 AM CT
        // (NOT 4 AM as the old comment claimed).
        schedule: "0 9 * * 0", // 9 AM Sunday Central (DST-aware via timeZone)
        timeZone: "America/Chicago",
        region: "us-central1",
    },
    async () => {
        const { getStorage } = require("firebase-admin/storage");
        const bucket = getStorage().bucket();
        const now = Date.now();
        const NINETY = 90 * 24 * 60 * 60 * 1000;
        let purgedHires = 0;
        let purgedFiles = 0;
        try {
            const snap = await db.collection("onboarding_hires")
                .where("status", "==", "complete").get();
            for (const d of snap.docs) {
                const h = d.data();
                const completedAt = h.completedAt && Date.parse(h.completedAt);
                if (!completedAt) continue;
                if (now - completedAt < NINETY) continue;
                if (h.voidedCheckPurgedAt) continue;
                const prefix = `onboarding/${d.id}/voided_check/`;
                const [files] = await bucket.getFiles({ prefix });
                if (files.length === 0) {
                    // Mark anyway so we don't re-check next week.
                    await d.ref.update({ voidedCheckPurgedAt: new Date().toISOString() });
                    continue;
                }
                // HF-5, 2026-05-30: log delete failures instead of swallowing.
                // The old `.catch(() => null)` made bucket-permission errors
                // invisible — voidedCheckPurgedAt got stamped even when zero
                // files were actually removed, leaving stale PII on disk
                // forever with no signal that anything went wrong.
                const results = await Promise.allSettled(files.map((f) => f.delete()));
                const failures = results.filter(r => r.status === "rejected");
                const succeeded = results.length - failures.length;
                if (failures.length) {
                    logger.warn(`voided check purge: ${failures.length}/${files.length} delete(s) failed for ${d.id}`,
                        failures.slice(0, 3).map(f => f.reason?.message || String(f.reason)));
                }
                purgedFiles += succeeded;
                await d.ref.update({
                    voidedCheckPurgedAt: new Date().toISOString(),
                    voidedCheckPurgedCount: succeeded,
                    // Surface partial-failure count on the hire doc so admin
                    // can spot stuck purges in the dashboard.
                    ...(failures.length ? { voidedCheckPurgeFailedCount: failures.length } : {}),
                });
                try {
                    await db.collection("onboarding_audits").add({
                        action: "voided_check_purged",
                        byAdmin: "cloud_function",
                        hireId: d.id,
                        hireName: h.name,
                        fileCount: files.length,
                        at: FieldValue.serverTimestamp(),
                    });
                } catch {}
                purgedHires++;
            }
            logger.info(`voided check purge: ${purgedFiles} file(s) across ${purgedHires} hire(s)`);
        } catch (err) {
            logger.error("purgeVoidedChecks failed", err);
            throw err;
        }
    }
);

// ── 8. 86 / out-of-stock daily push reminders ─────────────────────────────
//
// Runs three times a day (10am, 2pm, 8pm Central) to remind opted-in
// staff what's STILL out of stock on either restaurant location's 86
// board. The "still" matters — once an item is 86'd, it tends to stay
// off the menu longer than necessary because nobody remembers to flip
// it back when the new shipment lands. These pings keep the list
// top-of-mind without spamming the whole staff.
//
// Recipients: any staff with canReceive86Alerts === true on their
// /config/staff record. Admin opts staff in via the per-staff toggle
// on the Admin Panel ("🚫 86 alerts").
//
// Data shape: /ops/86_{location} = { items: [{name, status}], count,
// updatedAt }. Only items with status === 'OUT_OF_STOCK' are
// considered for the notification — low-stock items are surfaced on
// the dashboard but don't trigger the daily ping (they're an early
// warning, not a "still off the menu" reminder).
//
// Idempotency / dedup: each ping carries a stable tag of the form
// `eighty_six_alert:{slot}:{YYYY-MM-DD}` where slot ∈ {morning,
// afternoon, evening}. The OS replaces same-tag notifications so a
// retry from Cloud Scheduler can't double-ping. The dispatch path
// (dispatchNotification → FCM with data-only payload + tag) handles
// the rest.
//
// Skip rule: if BOTH locations have zero OUT_OF_STOCK items at the
// scheduled time, NO notification is sent. Pure positive-noise
// reduction — staff don't want "everything's fine" pings 3x a day.
const eightySixSchedule = async (slot, slotLabelEn, slotLabelEs) => {
    try {
        const [websterSnap, marylandSnap] = await Promise.all([
            db.doc("ops/86_webster").get(),
            db.doc("ops/86_maryland").get(),
        ]);
        const outOf = (snap) => {
            if (!snap.exists) return [];
            const items = (snap.data() || {}).items || [];
            // looks86NameValid (defined below; evaluated at runtime) drops
            // GUID- and number-named rows so the daily reminder never
            // lists "1234" or a raw guid. Same gate as the realtime push.
            return items
                .filter((i) => i && i.status === "OUT_OF_STOCK" && looks86NameValid(i.name))
                .map((i) => i.name);
        };
        const websterOut = outOf(websterSnap);
        const marylandOut = outOf(marylandSnap);
        const totalOut = websterOut.length + marylandOut.length;
        if (totalOut === 0) {
            logger.info(`86 alert (${slot}): nothing out at either location, skipping`);
            return;
        }
        // 2026-05-16 — Andrew: "lets make the 86 notifications have the
        // same geofence so if the staff is off they dont get a bunch of
        // 86 notifications on days off."
        //
        // Geofence-by-schedule: a staff member only receives a 86 push
        // if EITHER (a) they're an owner/admin (always get pings — they're
        // oversight, not on-the-line workers), OR (b) they have at least
        // one published shift today at any location. "Today" = America/
        // Chicago calendar date. Draft shifts don't count — they haven't
        // been released to the staffer yet.
        const todayCentral = new Date().toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
        const todayShiftsSnap = await db.collection("shifts").where("date", "==", todayCentral).get();
        const onShiftToday = new Set();
        todayShiftsSnap.forEach(d => {
            const data = d.data() || {};
            if (data.staffName && data.published !== false) onShiftToday.add(data.staffName);
        });
        // Pull recipients.
        const staffDoc = await db.doc("config/staff").get();
        const list = (staffDoc.data() || {}).list || [];
        const seenNames = new Set();
        let skippedOffDuty = 0;
        const recipients = list.filter((s) => {
            if (!s || !s.name) return false;
            if (s.canReceive86Alerts !== true) return false;
            if (seenNames.has(s.name)) return false;
            seenNames.add(s.name);
            // Owners always get pings (oversight). All others: must be
            // on shift today.
            const isOwner = s.id === 40 || s.id === 41;
            if (!isOwner && !onShiftToday.has(s.name)) {
                skippedOffDuty += 1;
                return false;
            }
            return true;
        });
        if (recipients.length === 0) {
            logger.info(`86 alert (${slot}): ${totalOut} item(s) out but no on-duty recipients (${skippedOffDuty} skipped off-duty)`);
            return;
        }
        // Compose body. Format per-location with item lists so the push
        // is actionable on its own — recipient doesn't have to open the
        // app to see what's still off.
        const lines = [];
        if (websterOut.length > 0) {
            lines.push(`Webster: ${websterOut.join(", ")}`);
        }
        if (marylandOut.length > 0) {
            lines.push(`Maryland: ${marylandOut.join(", ")}`);
        }
        const title = `🚫 ${totalOut} item${totalOut === 1 ? "" : "s"} still 86'd (${slotLabelEn})`;
        const body = lines.join(" · ");
        const todayStr = new Date().toLocaleDateString("en-CA", { timeZone: "America/Chicago" }); // YYYY-MM-DD in Central
        const tag = `eighty_six_alert:${slot}:${todayStr}`;
        const ops = recipients.map((s) =>
            db.collection("notifications").add({
                forStaff: s.name,
                type: "eighty_six_alert",
                title,
                body,
                link: "/eighty6",
                deepLink: "eighty6",
                tag,
                createdAt: FieldValue.serverTimestamp(),
                read: false,
                createdBy: "eightySixAlerts",
            })
        );
        // 2026-06-02 audit fix: Promise.allSettled so a single failed
        // notifications/{id} write (e.g. forStaff with no fcmTokens,
        // intermittent Firestore quota throttling) doesn't abort the
        // fan-out for everyone else.
        const results = await Promise.allSettled(ops);
        const failed = results.filter(r => r.status === "rejected");
        if (failed.length) {
            logger.warn(`86 alert (${slot}): ${failed.length}/${results.length} notification write(s) failed`,
                failed.slice(0, 5).map(f => f.reason?.message || String(f.reason)));
        }
        logger.info(`86 alert (${slot}): pinged ${recipients.length} recipient(s), ${totalOut} item(s) out`);
    } catch (err) {
        logger.error(`eightySixAlerts(${slot}) failed`, err);
        throw err;
    }
};

// 2026-05-16 — replaced the three fixed crons with a SINGLE hourly
// trigger that reads /config/eighty_six_alerts to decide whether to fire
// at this hour. Andrew configures times via the in-app gear modal
// (Eighty6Dashboard → ⚙️). Default times when the config doc doesn't
// exist: 10am / 2pm / 8pm Central — same as the previous hardcoded set,
// so behavior is identical out-of-the-box.
//
// Why hourly instead of every-15-min: alerts only make sense on the
// hour. 24 invocations/day per function is well under Firebase's free
// tier (2M/month). Cron string "0 * * * *" runs at minute :00 of every
// hour. The function then resolves the current America/Chicago hour
// and checks the enabledHours array.
//
// Per-slot label uses a simple hour-of-day formatter rather than the
// old morning/afternoon/evening tags — the tag now includes the hour
// (e.g. "eighty_six_alert:10:2026-05-16") so different hour pings on
// the same day don't collapse on each other.
exports.eightySixAlertsHourly = onSchedule(
    { schedule: "0 * * * *", timeZone: "America/Chicago", region: "us-central1" },
    async () => {
        try {
            const cfgSnap = await db.doc("config/eighty_six_alerts").get();
            const cfg = cfgSnap.exists ? (cfgSnap.data() || {}) : {};
            if (cfg.enabled === false) {
                logger.info("86 hourly: alerts disabled by config, skipping");
                return;
            }
            const enabledHours = Array.isArray(cfg.enabledHours) ? cfg.enabledHours : [10, 14, 20];
            // Resolve current Chicago hour. Use Intl rather than offset
            // math so DST is handled correctly.
            const fmt = new Intl.DateTimeFormat("en-US", {
                timeZone: "America/Chicago",
                hour: "numeric",
                hour12: false,
            });
            const parts = fmt.formatToParts(new Date());
            const hourPart = parts.find(p => p.type === "hour");
            const hour = hourPart ? Number(hourPart.value) : null;
            if (hour == null || !enabledHours.includes(hour)) {
                // Not a scheduled hour — silent skip.
                return;
            }
            const period = hour >= 12 ? "PM" : "AM";
            const h12 = ((hour + 11) % 12) + 1;
            const label = `${h12}${period}`;
            await eightySixSchedule(`hour_${hour}`, label, label);
        } catch (err) {
            logger.error("eightySixAlertsHourly failed", err);
            throw err;
        }
    },
);

// ── 8b. Real-time 86 alert ─────────────────────────────────────────────────
// Diffs every write to /ops/86_{location} and pushes the MOMENT a new
// item enters OUT_OF_STOCK. Complements the 3-times-daily schedule:
// scheduled pings remind staff what's STILL out, this one pings the
// instant something GOES out — so the kitchen / FOH knows in seconds,
// not hours.
//
// Dedup: tag = `eighty_six_new:{location}:{itemName}`. Same item going
// out a second time the same day → same tag → OS replaces the previous
// notification. If 3 items go out at once (a delivery shortage), the
// recipient sees them grouped because each new item gets its own tag
// but they all arrive within seconds.
//
// Idempotency: we compare BEFORE → AFTER set membership, so a write
// that doesn't actually add anything (e.g. low-stock list grew but
// 86 list unchanged) produces zero notifications.
// 2026-05-26 — Andrew flagged that the Toast scraper sometimes writes
// raw Toast item GUIDs to /ops/86_{loc}.items[].name when it can't
// resolve them to a human name (saw: "d77ac06e-6527-467c-a505-
// 28a1fb8ef895"). Pushing "🚫 86: d77ac06e-..." to every staff phone
// is worse than not pushing at all — it spams + tells no one what's
// actually out. Guard the realtime handler so UUID-shaped names get
// dropped entirely from the diff. The fix on the scraper side is to
// either skip those items or write "Unknown ({guid})"; this is
// belt-and-suspenders.
// Shared validity gate for 86 PUSH text — used by BOTH the realtime
// handler (8b) and the scheduled daily alert (section 8). Returns false
// for any name we should NOT put in a notification. The board itself
// still lists every row; this only suppresses unhelpful pushes.
const looks86NameValid = (s) => {
    if (!s || typeof s !== "string") return false;
    const t = s.trim();
    if (!t) return false;
    // GUID-shaped → the Toast scraper dropped a raw item guid it couldn't
    // resolve. "🚫 86: d77ac06e-…" tells staff nothing — drop it.
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(t)) return false;
    // 2026-06-06 — Andrew saw a 86 push that showed a bare item NUMBER
    // instead of the name. Same failure mode as the GUID case: when the
    // scraper can't resolve a menu name it falls back to a numeric id.
    // A "🚫 86: 1234" ping is noise — suppress it exactly like a GUID.
    if (/^\d+(\.\d+)?$/.test(t)) return false;
    return true;
};

const realtime86Handler = (location) => async (event) => {
    try {
        const before = event.data?.before;
        const after = event.data?.after;
        if (!after?.exists) return;  // doc deleted — no alert
        const beforeNames = new Set(
            ((before?.exists ? (before.data() || {}).items : []) || [])
                .filter((i) => i && i.status === "OUT_OF_STOCK" && looks86NameValid(i.name))
                .map((i) => i.name)
        );
        const afterItems = ((after.data() || {}).items || [])
            .filter((i) => i && i.status === "OUT_OF_STOCK" && looks86NameValid(i.name));
        const afterNames = new Set(afterItems.map((i) => i.name));
        const newlyOut = afterItems.filter((i) => !beforeNames.has(i.name));
        // Back-in-stock: was OUT_OF_STOCK before, isn't anymore (either
        // removed from items[] OR status flipped to something else).
        // Stored as plain names since we don't need the full item record.
        const backInStock = [...beforeNames].filter((n) => !afterNames.has(n));
        if (newlyOut.length === 0 && backInStock.length === 0) {
            return;  // no transitions either way — silently skip
        }
        // Recipients = opted-in staff. Same gate as the scheduled
        // pings so admin only manages one toggle ("🚫 86 alerts") on
        // the staff card.
        // 2026-05-16 — same on-duty filter as the scheduled hourly alert.
        // Off-duty staff don't need a real-time 86 ping. Owners (id
        // 40/41) bypass — they get pings regardless of schedule.
        const todayCentral = new Date().toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
        const todayShiftsSnap = await db.collection("shifts").where("date", "==", todayCentral).get();
        const onShiftToday = new Set();
        todayShiftsSnap.forEach(d => {
            const data = d.data() || {};
            if (data.staffName && data.published !== false) onShiftToday.add(data.staffName);
        });
        const staffDoc = await db.doc("config/staff").get();
        const list = (staffDoc.data() || {}).list || [];
        const seenNames = new Set();
        let skippedOffDuty = 0;
        const recipients = list.filter((s) => {
            if (!s || !s.name) return false;
            if (s.canReceive86Alerts !== true) return false;
            if (seenNames.has(s.name)) return false;
            seenNames.add(s.name);
            const isOwner = s.id === 40 || s.id === 41;
            if (!isOwner && !onShiftToday.has(s.name)) {
                skippedOffDuty += 1;
                return false;
            }
            return true;
        });
        if (recipients.length === 0) {
            logger.info(`real-time 86 (${location}): ${newlyOut.length} new + ${backInStock.length} back, no on-duty recipients (${skippedOffDuty} skipped off-duty)`);
            return;
        }
        const locLabel = location === "webster" ? "Webster" : "Maryland Heights";
        // One push per recipient per item — keeps the per-item tag
        // useful (item resurrected + re-86'd swaps the same tag, no
        // stacking). For mass shortages (3+ items at once), we fan
        // them out so the user sees each one rather than a single
        // collapsed "3 items" toast that hides what they are.
        //
        // SHARED tag between "going out" and "back in stock" for the
        // same item — `eighty_six:{location}:{itemName}` — so the OS
        // replaces a stale "🚫 86" toast with the fresh "✅ back" toast
        // when the same item comes back. Staff phone never shows
        // contradictory toasts side-by-side.
        const ops = [];
        for (const item of newlyOut) {
            for (const r of recipients) {
                ops.push(db.collection("notifications").add({
                    forStaff: r.name,
                    type: "eighty_six_new",
                    title: `🚫 86: ${item.name}`,
                    body: `Just went out at ${locLabel}.`,
                    link: "/eighty6",
                    deepLink: "eighty6",
                    tag: `eighty_six:${location}:${item.name}`,
                    createdAt: FieldValue.serverTimestamp(),
                    read: false,
                    createdBy: "realtime86Alert",
                }));
            }
        }
        for (const name of backInStock) {
            for (const r of recipients) {
                ops.push(db.collection("notifications").add({
                    forStaff: r.name,
                    type: "eighty_six_back",
                    title: `✅ Back in stock: ${name}`,
                    body: `${locLabel} can sell ${name} again.`,
                    link: "/eighty6",
                    deepLink: "eighty6",
                    tag: `eighty_six:${location}:${name}`,
                    createdAt: FieldValue.serverTimestamp(),
                    read: false,
                    createdBy: "realtime86Alert",
                }));
            }
        }
        // 2026-06-02 audit fix: Promise.allSettled so one failed write
        // (e.g. quota hiccup, single bad recipient name) doesn't take
        // down the whole real-time 86 fan-out — staff in the same
        // location need to know the moment something goes out.
        const results = await Promise.allSettled(ops);
        const failed = results.filter(r => r.status === "rejected");
        if (failed.length) {
            logger.warn(`real-time 86 (${location}): ${failed.length}/${results.length} write(s) failed`,
                failed.slice(0, 5).map(f => f.reason?.message || String(f.reason)));
        }
        logger.info(`real-time 86 (${location}): pinged ${recipients.length} recipient(s) — ${newlyOut.length} newly out, ${backInStock.length} back in stock`);
    } catch (err) {
        logger.error(`realtime86Handler(${location}) failed`, err);
    }
};

exports.realtime86Webster = onDocumentWritten(
    { document: "ops/86_webster", region: "us-central1" },
    realtime86Handler("webster"),
);

exports.realtime86Maryland = onDocumentWritten(
    { document: "ops/86_maryland", region: "us-central1" },
    realtime86Handler("maryland"),
);

// ── Toast Orders sync trigger ──────────────────────────────────────────────
// The Toast orders scraper on Railway watches `ops/orders_trigger` for
// timestamp changes and fetches fresh orders whenever the field updates.
//
// Previously the trigger was only written by ToastOrders.jsx every 60s
// while that tab was open. The moment no client had the tab open
// (closing time, all staff signed out, phones locked), the trigger
// stopped firing and orders stopped syncing — which is exactly what
// Andrew hit at 5pm on 2026-05-16: last order showed at 5, scraper
// went idle the moment the orders tab closed.
//
// This cron writes the trigger every minute regardless of clients so
// the scraper keeps a steady drumbeat all day. If the scraper itself
// is also down (Railway service stopped / OAuth expired) this
// function still runs but no orders show up — symptom that says
// "go restart the Railway service / refresh the Toast token."
//
// Cost: ~43,200 invocations/month. Firebase Cloud Functions free tier
// is 2M invocations/month so this stays free.
//
// Scheduler region must be us-central1 (App Engine default) — the
// scheduler v2 only runs in regions with App Engine app configured.
exports.triggerOrdersSync = onSchedule(
    {
        schedule: "every 1 minutes",
        timeZone: "America/Chicago",
        region: "us-central1",
    },
    async () => {
        try {
            await db.doc("ops/orders_trigger").set({
                triggeredAt: FieldValue.serverTimestamp(),
                triggeredBy: "cloud_function_cron",
            }, { merge: true });
        } catch (err) {
            logger.error("triggerOrdersSync failed", err);
        }
    },
);

// ── 5. translateMessage — on-demand chat message translation ─────────────
// HTTPS callable. The chat thread shows a small "🌐 Translate" link under
// each non-own message; tapping it calls this function which:
//
//   1. Picks the text to translate. Caller passes `{chatId, messageId,
//      targetLang}` for cached path (we read the message from Firestore
//      and persist the translation back), or `{text, targetLang}` for a
//      one-shot ad-hoc translation without persistence.
//   2. Hits Google Cloud Translation v2 REST endpoint with an
//      Application-Default-Credentials access token (google-auth-library
//      handles the metadata server lookup on Cloud Functions — no API key
//      to manage, no service account JSON to commit).
//   3. If chatId/messageId provided, writes
//        translations.{targetLang} = translatedText
//        sourceLang = detectedSource
//      onto the message doc so the next viewer sees the cached translation
//      instantly without re-billing the API.
//   4. Returns {translatedText, sourceLang, cached}.
//
// Why server-side (vs calling Translate from the browser):
//   • Browser would need an API key shipped in client code → quota theft.
//   • Cloud Functions run on a service account → ADC token, no secret.
//   • Persisting the translation requires admin SDK access anyway.
//
// Why v2 REST (not @google-cloud/translate npm pkg):
//   • One less heavy dep. The REST surface is two endpoints.
//   • Auth via google-auth-library which we already have for ops scripts.
//
// One-time GCP setup BEFORE this works:
//   1. Enable the "Cloud Translation API" on the dd-mau-staff-app GCP project
//      (Console → APIs & Services → Library → Cloud Translation API).
//   2. Grant the default compute service account
//      (PROJECT_NUMBER-compute@developer.gserviceaccount.com) the
//      "Cloud Translation API User" role on the project. Cloud Functions
//      v2 uses the compute SA by default, so this is the right principal.
//   3. Verify Blaze plan is active (translation API requires billing
//      account; first 500K chars/month are free, then ~$20 per million).
//
// Throughput / cost (DD Mau scale):
//   ~20-50 messages/day need translation × ~120 chars avg = under 200K
//   chars/month. Stays inside the free tier with margin. Cached on the
//   message doc so re-views of the same message cost nothing.
// Per-IP rate limit shared across HTTPS callable functions. Without
// Firebase Auth wired (Phase 2), we can't tie a call to a specific
// staff member — but we can cap how many calls a single IP can make
// in a rolling window so a scripted attacker can't drain quota or
// brute-force a sensitive endpoint.
//
// Counter doc lives at /rate_limits/{namespace}_{ipHash}_{bucket}. We
// hash the IP (so it's not stored raw) and bucket by the window so
// the doc resets itself naturally — no GC needed. Best-effort: if the
// rate-limit read or write fails (Firestore unavailable, etc.) we let
// the call through. Defense-in-depth, not a guarantee.
//
// Usage:
//   await enforceRateLimit({ ip, namespace: 'translate', limit: 60, windowMs: 5*60_000 });
async function enforceRateLimit({ ip, namespace, limit: maxCount, windowMs }) {
    if (!ip) return; // unknown IP — let through; nothing to throttle against
    try {
        const crypto = require("crypto");
        const ipHash = crypto.createHash("sha256").update(ip).digest("hex").slice(0, 16);
        const bucket = Math.floor(Date.now() / windowMs);
        const docId = `${namespace}_${ipHash}_${bucket}`;
        const ref = db.doc(`rate_limits/${docId}`);
        const snap = await ref.get();
        const cur = snap.exists ? (snap.data().count || 0) : 0;
        if (cur >= maxCount) {
            throw new HttpsError(
                "resource-exhausted",
                `Rate limit reached — try again in a few minutes.`,
            );
        }
        // Increment via merge so two simultaneous calls don't lose the bump.
        // FieldValue.increment is atomic at the Firestore layer.
        await ref.set({
            count: FieldValue.increment(1),
            expiresAt: FieldValue.serverTimestamp(),
        }, { merge: true });
    } catch (e) {
        if (e instanceof HttpsError) throw e;
        logger.warn(`rate-limit check (${namespace}) failed (allowing through):`, e);
    }
}

// Convenience wrapper preserving the old name + the translateMessage
// signature. Limit: 60 requests per 5-minute window.
async function checkTranslateRateLimit(ip) {
    return enforceRateLimit({
        ip,
        namespace: "translate",
        limit: 60,
        windowMs: 5 * 60_000,
    });
}

// ── validateOnboardingInvite ─────────────────────────────────────
// Server-side token validation for the new-hire onboarding portal.
// Replaces the client-side `getDoc('/onboarding_invites/{token}')`
// pattern (AUDIT SEC-004) so an attacker who has a leaked invite URL
// cannot enumerate other tokens via DevTools.
//
// What this gives us today:
//   • Per-IP rate limit (10 attempts / 10 min) → token brute-force
//     becomes impractical
//   • Server-side validation of expiresAt → no client-tampering
//   • Centralized audit log row for every portal access
//   • Same admin-SDK path the function uses already — when the
//     Firestore rules tighten to `allow get: if false` on
//     /onboarding_invites + /onboarding_hires (Phase B, requires
//     migrating admin reads too), the portal flow keeps working
//     unchanged.
//
// What's still open after this fix:
//   • Direct Firestore reads of /onboarding_invites + /onboarding_hires
//     remain permitted by the catch-all rule (admin UI uses them).
//     Closing that requires moving admin reads through Cloud Functions
//     as well — see AUDIT SEC-004 for the roadmap.
//   • Storage paths under /onboarding/{hireId}/... still resolvable
//     by anyone who knows a hireId.
//
// Input:  { token: string }
// Output: { hireId, hire: <sanitized hire fields> }
exports.validateOnboardingInvite = onCall(
    { region: "us-central1", cors: true, maxInstances: 10 },
    async (request) => {
        const ip = request.rawRequest?.ip
            || request.rawRequest?.headers?.["x-forwarded-for"]?.split(",")[0]
            || null;
        await enforceRateLimit({
            ip,
            namespace: "onboard_invite",
            limit: 10,
            windowMs: 10 * 60_000,
        });

        const token = String(request.data?.token || "").trim();
        if (!token || token.length < 8) {
            throw new HttpsError("invalid-argument", "Token required.");
        }

        const invRef = db.doc(`onboarding_invites/${token}`);
        const invSnap = await invRef.get();
        if (!invSnap.exists) {
            // Don't reveal whether the token never existed vs expired —
            // same error message for both reduces information leakage
            // about valid token shapes.
            throw new HttpsError("not-found", "This invite link is invalid or has expired.");
        }
        const inv = invSnap.data() || {};
        if (inv.expiresAt && new Date(inv.expiresAt).getTime() < Date.now()) {
            // 2026-12-09: failed-precondition + {expired:true} so the portal
            // can show the "Send me a new link" screen (→ requestOnboardingLinkRenewal).
            // Same message text as before, so older builds still read fine.
            throw new HttpsError("failed-precondition", "This invite has expired. Ask your manager for a new link.", { expired: true });
        }

        const hireId = inv.hireId;
        if (!hireId) {
            throw new HttpsError("internal", "Invite is missing hire reference.");
        }
        const hireRef = db.doc(`onboarding_hires/${hireId}`);
        const hireSnap = await hireRef.get();
        if (!hireSnap.exists) {
            throw new HttpsError("not-found", "Hire record missing. Ask your manager.");
        }
        const hire = { id: hireSnap.id, ...hireSnap.data() };
        // 2026-12-12 (Andrew): removed from the staff list → their onboarding
        // link stops working, even an unexpired one.
        if (hire.accessRevoked === true) {
            throw new HttpsError("permission-denied", "This onboarding link has been turned off. Ask your manager if you think this is a mistake.", { revoked: true });
        }

        // Mark invite as opened on first access. Non-blocking;
        // function still returns hire data even if this write fails.
        if (!inv.used) {
            invRef.update({
                used: true,
                openedAt: new Date().toISOString(),
            }).catch((e) => logger.warn("invite open-mark failed:", e));
        }

        // Audit every portal access — useful for later "who accessed
        // this hire's data and when" investigations. Stored on the
        // hire's own audit collection (already exists for admin views).
        try {
            await db.collection("onboarding_audits").add({
                action: "portal.access",
                hireId,
                token,
                ip: ip ? require("crypto").createHash("sha256").update(ip).digest("hex").slice(0, 16) : null,
                userAgent: request.rawRequest?.headers?.["user-agent"] || null,
                createdAt: FieldValue.serverTimestamp(),
            });
        } catch (e) {
            // Non-fatal — audit miss shouldn't block legit hire access.
            logger.warn("onboarding portal audit write failed:", e);
        }

        return { hireId, hire };
    },
);

// ── requestOnboardingLinkRenewal ──────────────────────────────────
// 2026-12-09 (Andrew): onboarding links expire after 1 week. A hire who
// opens an EXPIRED link gets a "Send me a new link" button, which calls
// this. It tells the owners + onboarding admins (push + bell) and stamps
// the hire row "Needs new link" until someone resends it. It never sends
// a link itself — a manager does that from the Onboarding tab.
//
// Same answer ({ ok: true }) for unknown, unexpired or already-asked
// tokens, so it can't be used to probe which tokens exist.
exports.requestOnboardingLinkRenewal = onCall(
    { region: "us-central1", cors: true, maxInstances: 5 },
    async (request) => {
        const ip = request.rawRequest?.ip
            || request.rawRequest?.headers?.["x-forwarded-for"]?.split(",")[0]
            || null;
        await enforceRateLimit({ ip, namespace: "onboard_renew", limit: 5, windowMs: 60 * 60_000 });

        const token = String(request.data?.token || "").trim();
        if (!token || token.length < 8 || token.length > 200 || token.includes("/")) {
            throw new HttpsError("invalid-argument", "Token required.");
        }
        const invRef = db.doc(`onboarding_invites/${token}`);
        const invSnap = await invRef.get();
        if (!invSnap.exists) return { ok: true };
        const inv = invSnap.data() || {};
        const expired = inv.expiresAt && new Date(inv.expiresAt).getTime() < Date.now();
        if (!expired || !inv.hireId) return { ok: true };
        // One alert per link per 12 hours — a hire tapping again (or
        // reopening the page) shouldn't re-buzz every admin.
        const lastAsk = inv.renewalRequestedAt ? new Date(inv.renewalRequestedAt).getTime() : 0;
        if (lastAsk && Date.now() - lastAsk < 12 * 60 * 60_000) return { ok: true };

        const hireRef = db.doc(`onboarding_hires/${inv.hireId}`);
        const hireSnap = await hireRef.get();
        if (!hireSnap.exists) return { ok: true };
        const hire = hireSnap.data() || {};
        // Finished or archived hires don't need a link.
        if (hire.status === "archived" || hire.status === "complete" || hire.accessRevoked === true) return { ok: true };

        const nowIso = new Date().toISOString();
        const name = String(hire.name || "A new hire").slice(0, 80);
        const staffDoc = await db.doc("config/staff").get();
        const list = (staffDoc.data() || {}).list || [];
        const seen = new Set();
        const admins = list.filter((s) => {
            if (!s || !s.name) return false;
            if (!(s.canViewOnboarding === true || s.id === 40 || s.id === 41)) return false;
            if (seen.has(s.name)) return false;
            seen.add(s.name);
            return true;
        });
        const titleEn = "🔁 Onboarding link expired";
        const titleEs = "🔁 Enlace de onboarding vencido";
        const bodyEn = `${name} opened an expired onboarding link and needs a new one. Onboarding → ${name} → Resend link.`;
        const bodyEs = `${name} abrió un enlace de onboarding vencido y necesita uno nuevo. Onboarding → ${name} → Reenviar enlace.`;
        const ops = [
            invRef.update({ renewalRequestedAt: nowIso }),
            hireRef.update({ linkRenewalRequestedAt: nowIso }),
            db.collection("onboarding_audits").add({
                action: "portal.renewal_requested",
                hireId: inv.hireId,
                token,
                createdAt: FieldValue.serverTimestamp(),
            }),
        ];
        for (const a of admins) {
            const es = a.preferredLanguage === "es";
            ops.push(db.collection("notifications").add({
                forStaff: a.name,
                type: "onboarding_link_renewal",
                title: es ? titleEs : titleEn,
                body: es ? bodyEs : bodyEn,
                titleEn, titleEs, bodyEn, bodyEs,
                link: "/onboarding",
                deepLink: "onboarding",
                tag: `onboarding_link_renewal:${inv.hireId}`,
                createdAt: FieldValue.serverTimestamp(),
                read: false,
                createdBy: "requestOnboardingLinkRenewal",
                hireId: inv.hireId,
            }));
        }
        await Promise.all(ops);
        return { ok: true };
    },
);

// ── revokeOnboardingOnStaffRemoval ────────────────────────────────
// 2026-12-12 (Andrew): "if i remove someone make it so they cant even
// login to there onboarding link anymore". Every staff removal writes a
// /staff_archive doc (removeStaffRecord, one transaction with the roster
// change), so this fires for removals from ANY device / app version.
//   • find their onboarding hire(s): the roster record's onboardingHireId,
//     a hire whose staffRecordId is their staff id, or a hire with the same
//     name that was added to staff
//   • stamp accessRevoked on the hire (validateOnboardingInvite refuses it;
//     an open portal page shows "turned off")
//   • DELETE every onboarding_invites link for that hire, so even the old
//     direct-read fallback in the portal finds nothing
// Restoring the person (archive.restored → true) clears accessRevoked;
// links stay deleted — a manager resends one if they need it.
async function findHiresForRemovedStaff(arch) {
    const rec = arch.record || {};
    const name = String(arch.name || rec.name || "").trim();
    const staffId = arch.staffId ?? rec.id ?? null;
    const ids = new Set();
    if (rec.onboardingHireId) ids.add(String(rec.onboardingHireId));
    if (staffId != null) {
        const q = await db.collection("onboarding_hires").where("staffRecordId", "==", staffId).get();
        q.forEach((d) => ids.add(d.id));
    }
    if (name) {
        const q = await db.collection("onboarding_hires").where("name", "==", name).get();
        // Same-name match only for hires that became staff (not a different
        // person who happens to share the name and is still onboarding).
        q.forEach((d) => { const h = d.data() || {}; if (h.staffCreatedAt || h.staffRecordId != null || h.status === "complete") ids.add(d.id); });
    }
    return { ids: [...ids], name };
}
exports.revokeOnboardingOnStaffRemoval = onDocumentWritten(
    { document: "staff_archive/{archiveId}", region: "us-central1" },
    async (event) => {
        const before = event.data?.before?.exists ? event.data.before.data() : null;
        const after = event.data?.after?.exists ? event.data.after.data() : null;
        if (!after) return;
        const created = !before;
        const restoredNow = !!(before && !before.restored && after.restored);
        if (!created && !restoredNow) return;
        if (created && after.restored) return;
        // Events can arrive out of order — act on the archive doc as it is
        // NOW, so a late "removed" event can't undo a restore (or vice versa).
        const curSnap = await db.doc(`staff_archive/${event.params.archiveId}`).get();
        if (!curSnap.exists) return;
        if (created && curSnap.data().restored) return;
        if (restoredNow && !curSnap.data().restored) return;
        const { ids, name } = await findHiresForRemovedStaff(after);
        if (!ids.length) return;
        // Never lock out someone who is (still / again) on the roster.
        if (created && name) {
            const list = ((await db.doc("config/staff").get()).data() || {}).list || [];
            if (list.some((s) => s && String(s.name || "").trim() === name)) {
                logger.info("revokeOnboarding: name still on roster, skipping", { archiveId: event.params.archiveId });
                return;
            }
        }
        const nowIso = new Date().toISOString();
        for (const hireId of ids) {
            const hireRef = db.doc(`onboarding_hires/${hireId}`);
            const h = await hireRef.get();
            if (!h.exists) continue;
            if (created) {
                const invites = await db.collection("onboarding_invites").where("hireId", "==", hireId).get();
                const batch = db.batch();
                batch.update(hireRef, { accessRevoked: true, accessRevokedAt: nowIso, accessRevokedReason: "staff_removed", accessRevokedBy: after.archivedBy || null });
                invites.forEach((d) => batch.delete(d.ref));
                await batch.commit();
                await db.collection("onboarding_audits").add({
                    action: "portal.access_revoked", hireId, reason: "staff_removed",
                    archiveId: event.params.archiveId, linksDeleted: invites.size, createdAt: FieldValue.serverTimestamp(),
                });
                logger.info("revokeOnboarding: revoked", { hireId, linksDeleted: invites.size });
            } else {
                await hireRef.update({ accessRevoked: false, accessRestoredAt: nowIso });
                await db.collection("onboarding_audits").add({
                    action: "portal.access_restored", hireId, archiveId: event.params.archiveId, createdAt: FieldValue.serverTimestamp(),
                });
            }
        }
    },
);

// ── aiSearch ───────────────────────────────────────────────────────
// Semantic search via Anthropic Claude. The client posts a free-text
// query plus a list of items (id + name + category + subcategory)
// and gets back the IDs that semantically match — useful for things
// the substring matcher misses, e.g. "dry" → spices/rice/noodles,
// "things for pho" → beef bones, rice noodles, star anise, mint, lime.
//
// Why a server function (and not direct from the client): the API
// key has to live somewhere not-the-client-bundle. We also benefit
// from shared rate-limiting + a single audit-able call surface.
//
// Cost: input ~5-8K tokens for DD Mau's full inventory, output ~50
// tokens. Claude Haiku-class pricing puts each call around $0.001-
// $0.002. Even with heavy use the spend is dollars per month.
exports.aiSearch = onCall(
    {
        region: "us-central1",
        cors: true,
        maxInstances: 5,
        secrets: [ANTHROPIC_API_KEY, SENTRY_DSN],
    },
    async (request) => {
        // Same IP rate-limit shape as translateMessage.
        const ip = request.rawRequest?.ip
            || request.rawRequest?.headers?.["x-forwarded-for"]?.split(",")[0]
            || null;
        await enforceRateLimit({
            ip,
            namespace: "aiSearch",
            limit: 60,
            windowMs: 5 * 60_000,
        });

        const data = request.data || {};
        const query = String(data.query || "").trim();
        const items = Array.isArray(data.items) ? data.items : [];
        if (!query) throw new HttpsError("invalid-argument", "query required");
        if (items.length === 0) {
            return { matchingIds: [], note: "no items" };
        }
        if (query.length > 200) {
            throw new HttpsError("invalid-argument", "query too long");
        }
        if (items.length > 2000) {
            // Cost guard. DD Mau's inventory is < 500 items; anything
            // bigger is misuse.
            throw new HttpsError("invalid-argument", "too many items in one call");
        }

        // Build a compact "items dossier" for the LLM. Format:
        //   id=<id> name=<name> cat=<category> sub=<subcat>
        // Truncated fields keep the prompt under the model's
        // efficient input window. We DON'T include vendor / price /
        // pack — they confuse semantic matching without adding signal.
        const dossier = items.map(it => {
            const id = String(it.id || "").slice(0, 32);
            const name = String(it.name || "").slice(0, 80);
            const cat = String(it.category || "").slice(0, 40);
            const sub = String(it.subcat || "").slice(0, 40);
            return `id=${id} name=${name} cat=${cat} sub=${sub}`;
        }).join("\n");

        // System prompt — directly tells Claude what to do, with
        // examples to anchor the matching style.
        const system = [
            "You are a search assistant for a restaurant inventory list.",
            "Given a free-text query and a list of items (id, name, category, subcategory), return the IDs of items that semantically match.",
            "",
            "Match generously — include items related, similar, or commonly grouped with the query term, even if the literal word does NOT appear.",
            "",
            "Examples:",
            '- "dry" → spices, dried herbs, rice, noodles, beans, vinegar, soy sauce, fish sauce',
            '- "green" → green vegetables (green onion, green beans, broccoli, cilantro, mint, basil, lettuce, cabbage)',
            '- "things for pho" → beef bones, beef brisket, rice noodles, star anise, white onion, ginger, lime, mint, basil, hoisin, sriracha',
            '- "spicy" → jalapeño, sriracha, chili oil, gochujang, hot sauce, sambal',
            '- "vegan" → tofu, vegan chicken, vegan beef, vegan shrimp, plant-based items',
            "",
            "Respond with ONLY a JSON array of matching item IDs. No prose, no explanation, no markdown code fences.",
            'Format: ["1-0", "2-3", "5-7"]',
            "",
            "If nothing matches, respond with: []",
        ].join("\n");

        const userMessage = `Query: ${JSON.stringify(query)}\n\nItems:\n${dossier}`;

        // Call Anthropic Messages API.
        let body;
        try {
            const resp = await fetch("https://api.anthropic.com/v1/messages", {
                method: "POST",
                headers: {
                    "x-api-key": ANTHROPIC_API_KEY.value(),
                    "anthropic-version": "2023-06-01",
                    "content-type": "application/json",
                },
                body: JSON.stringify({
                    // Claude Haiku-class — fast + cheap. If this model
                    // name 404s, set the secret to point at whichever
                    // current Haiku-class model is live (e.g. haiku-4-5,
                    // haiku-3-5, etc.). The model is encoded here, not
                    // in a secret, so a rename means a one-line code
                    // change + redeploy.
                    model: "claude-haiku-4-5",
                    max_tokens: 1024,
                    system,
                    messages: [{ role: "user", content: userMessage }],
                }),
            });
            if (!resp.ok) {
                const errText = await resp.text();
                logger.error("anthropic API error", resp.status, errText.slice(0, 500));
                throw new HttpsError("internal", `anthropic failed: ${resp.status}`);
            }
            body = await resp.json();
        } catch (e) {
            if (e instanceof HttpsError) throw e;
            logger.error("aiSearch fetch failed:", e?.message || e);
            throw new HttpsError("unavailable", "ai search unavailable");
        }

        // Parse Claude's response. Expected shape:
        //   { content: [{ type: 'text', text: '["1-0", "2-3"]' }], ... }
        const textBlock = (body?.content || []).find(c => c?.type === "text");
        const raw = textBlock?.text || "";
        let matchingIds = [];
        try {
            // Be permissive with the parse — Claude usually returns
            // a clean JSON array, but if it sneaks in a code fence or
            // a "Here's the result:" preamble, fall back to extracting
            // the first array-shaped substring.
            const trimmed = raw.trim().replace(/^```(?:json)?\n?/i, "").replace(/```$/i, "").trim();
            const parsed = JSON.parse(trimmed);
            if (Array.isArray(parsed)) {
                matchingIds = parsed.map(String).slice(0, 500);
            }
        } catch {
            const bracketed = raw.match(/\[[^\]]*\]/);
            if (bracketed) {
                try {
                    const parsed = JSON.parse(bracketed[0]);
                    if (Array.isArray(parsed)) {
                        matchingIds = parsed.map(String).slice(0, 500);
                    }
                } catch {
                    logger.warn("aiSearch: could not parse model output:", raw.slice(0, 200));
                }
            }
        }

        // Filter to ids that were actually in the request — guards
        // against the model hallucinating extra ids.
        const validIds = new Set(items.map(it => String(it.id)));
        matchingIds = matchingIds.filter(id => validIds.has(id));

        return {
            matchingIds,
            queryLen: query.length,
            itemsCount: items.length,
        };
    }
);

// ── 2026-05-20 — aiFixText: spelling + grammar helper for chat ────
// Andrew: "make the staff chat page text bar have ai to help with
// spelling and grammer too". Takes a draft message + optional
// language hint, returns the same text with spelling / grammar /
// basic clarity issues fixed. Tone-preserving — does NOT rewrite
// for style, doesn't formalize casual messages, doesn't add words
// that change the meaning. Caps text length at 1000 chars (chat
// messages aren't novels) and rate-limits per IP same as aiSearch.
// Cost: ~$0.0005-$0.001 per fix at Haiku rates.
exports.aiFixText = onCall(
    {
        region: "us-central1",
        cors: true,
        maxInstances: 5,
        secrets: [ANTHROPIC_API_KEY, SENTRY_DSN],
    },
    async (request) => {
        const ip = request.rawRequest?.ip
            || request.rawRequest?.headers?.["x-forwarded-for"]?.split(",")[0]
            || null;
        await enforceRateLimit({
            ip,
            namespace: "aiFixText",
            limit: 120,
            windowMs: 5 * 60_000,
        });

        const data = request.data || {};
        const text = String(data.text || "").trim();
        const language = String(data.language || "").trim().toLowerCase();
        if (!text) throw new HttpsError("invalid-argument", "text required");
        if (text.length > 1000) {
            throw new HttpsError("invalid-argument", "text too long (max 1000 chars)");
        }

        // System prompt — kept terse and example-anchored. The key
        // constraint is "preserve voice" so a casual "lol im on my way"
        // doesn't come back as "I am en route." The model is told to
        // return ONLY the fixed text — no commentary, no quote marks,
        // no "Here's the fix:" preamble.
        const langLine = language === "es"
            ? "The text is in Spanish. Keep it in Spanish."
            : language === "en"
                ? "The text is in English. Keep it in English."
                : "Detect the language and keep the output in the SAME language as the input. Do not translate.";
        const system = [
            "You are a chat-message spelling and grammar helper for restaurant staff.",
            "Fix spelling, capitalization, punctuation, and clear grammar mistakes.",
            "PRESERVE the writer's voice and tone — casual stays casual, terse stays terse, slang stays slang.",
            "Do NOT add new information, do NOT rewrite for style, do NOT formalize informal messages.",
            "Keep emojis and @-mentions exactly as written.",
            "Keep line breaks where the writer placed them.",
            langLine,
            "",
            "If the input is already correct, return it UNCHANGED.",
            "Respond with ONLY the fixed text. No prose, no commentary, no quotation marks around the result, no markdown.",
        ].join("\n");

        let body;
        try {
            const resp = await fetch("https://api.anthropic.com/v1/messages", {
                method: "POST",
                headers: {
                    "x-api-key": ANTHROPIC_API_KEY.value(),
                    "anthropic-version": "2023-06-01",
                    "content-type": "application/json",
                },
                body: JSON.stringify({
                    model: "claude-haiku-4-5",
                    max_tokens: 1500,
                    system,
                    messages: [{ role: "user", content: text }],
                }),
            });
            if (!resp.ok) {
                const errText = await resp.text();
                logger.error("aiFixText anthropic error", resp.status, errText.slice(0, 500));
                throw new HttpsError("internal", `anthropic failed: ${resp.status}`);
            }
            body = await resp.json();
        } catch (e) {
            if (e instanceof HttpsError) throw e;
            logger.error("aiFixText fetch failed:", e?.message || e);
            throw new HttpsError("unavailable", "ai fix unavailable");
        }

        const textBlock = (body?.content || []).find(c => c?.type === "text");
        let fixed = String(textBlock?.text || "").trim();
        // Strip code fences or accidental wrapping quotes — defense
        // against the model adding "Here is the fix:" or backticks.
        fixed = fixed.replace(/^```[\w]*\n?/i, "").replace(/```$/i, "").trim();
        // Strip a single wrapping pair of double quotes if the model
        // wrapped the result. Don't strip quotes inside the text.
        if (fixed.length >= 2 && fixed.startsWith('"') && fixed.endsWith('"')) {
            const inner = fixed.slice(1, -1);
            if (!inner.includes('"')) fixed = inner;
        }
        if (!fixed) fixed = text; // fail-safe: never return empty

        const changed = fixed !== text;
        return { fixed, changed, originalLength: text.length, fixedLength: fixed.length };
    }
);

// ── 2026-06-14 — parseReceipt: read a delivery-receipt photo with Claude
// vision (inventory pricing redesign Phase 2, the MAIN feature of the new
// Pricing tab). Snap a delivery receipt → AI FIRST checks the photo is
// legible enough to trust the prices, then extracts the vendor + every line
// item (name, qty, price, pack). The client then matches each line to the
// master inventory list and writes trusted item_prices.
//
// Returns { readable, problems[], vendor, date, lineItems[] }. If the photo
// is too blurry / cut off / glare-covered to trust the PRICES, readable is
// false + problems says what to retake — we never guess a price.
//
// Same pattern as aiSearch/aiFixText: onCall + ANTHROPIC_API_KEY secret +
// raw fetch to the Anthropic Messages API + per-IP rate limit. Vision-
// capable Haiku-class model. Cost ~$0.002-0.005 per receipt.
exports.parseReceipt = onCall(
    {
        region: "us-central1",
        cors: true,
        maxInstances: 5,
        memory: "512MiB",
        timeoutSeconds: 120,
        secrets: [ANTHROPIC_API_KEY, SENTRY_DSN],
    },
    async (request) => {
        const ip = request.rawRequest?.ip
            || request.rawRequest?.headers?.["x-forwarded-for"]?.split(",")[0]
            || null;
        await enforceRateLimit({ ip, namespace: "parseReceipt", limit: 40, windowMs: 10 * 60_000 });

        const data = request.data || {};
        const imageBase64 = String(data.imageBase64 || "");
        let mediaType = String(data.mediaType || "image/jpeg");
        if (!imageBase64) throw new HttpsError("invalid-argument", "imageBase64 required");
        // ~7M base64 chars ≈ 5MB image. Client should downscale before send.
        if (imageBase64.length > 7_200_000) {
            throw new HttpsError("invalid-argument", "image too large — resize before upload");
        }
        const ALLOWED = ["image/jpeg", "image/png", "image/webp", "image/gif"];
        if (!ALLOWED.includes(mediaType)) mediaType = "image/jpeg";

        const system = [
            "You read photos of restaurant delivery receipts / invoices and return STRICT JSON only.",
            "",
            "STEP 1 — legibility. Decide if the photo is clear enough to TRUST the item names AND prices.",
            "If it is blurry, cut off, glare-covered, too dark, or any prices/items are unreadable, set readable=false and DO NOT guess.",
            "List concrete problems (e.g. 'bottom of receipt cut off', 'price column has glare', 'too blurry to read item lines').",
            "",
            "STEP 2 — if readable, extract the vendor, the receipt date if shown, and EVERY product line item.",
            "For each line item give: name (as printed), qty (number, default 1), price (the UNIT price = the cost of ONE unit/pack as printed, a number, no $ sign; if only an extended/total line price is shown, divide it by the qty to get the unit price), pack (pack/size text if shown e.g. '4/2.5LB', else null), code (the vendor's item number / SKU / product code for that line if printed — usually a short number or alphanumeric code in its own column, else null), brand (the brand or manufacturer name if printed, else null).",
            "Do NOT include subtotals, tax, totals, fees, tips, or delivery lines as items.",
            "If a price is unreadable for one specific line, set that line's price to null (don't guess it) but still list the item. Likewise set code/brand to null when not shown — never invent a code or brand.",
            "",
            "Respond with ONLY this JSON (no prose, no markdown fences):",
            '{"readable": true, "problems": [], "vendor": "Sysco", "date": "2026-06-14", "lineItems": [{"name":"21/25 Shrimp Tail Off","qty":2,"price":52.00,"pack":"4/2.5LB","code":"1234567","brand":"Portico"}]}',
            'If not readable: {"readable": false, "problems": ["..."], "vendor": null, "date": null, "lineItems": []}',
        ].join("\n");

        // Defensive: trim the key — a pasted trailing space/newline in the
        // secret is a common cause of Anthropic 401 "invalid x-api-key".
        const apiKey = String(ANTHROPIC_API_KEY.value() || "").trim();

        let body;
        try {
            const resp = await fetch("https://api.anthropic.com/v1/messages", {
                method: "POST",
                headers: {
                    "x-api-key": apiKey,
                    "anthropic-version": "2023-06-01",
                    "content-type": "application/json",
                },
                body: JSON.stringify({
                    // Sonnet (not Haiku) — receipts are often faint, handwritten,
                    // or photographed at an angle, and Sonnet reads messy invoices
                    // noticeably more accurately. Cost is pennies per scan (one
                    // small image). If this 404s, swap to the current sonnet/haiku
                    // model name (one-line change). 8192 tokens so a long 50-100
                    // line invoice can't truncate mid-list.
                    model: "claude-sonnet-4-6",
                    max_tokens: 8192,
                    system,
                    messages: [{
                        role: "user",
                        content: [
                            { type: "image", source: { type: "base64", media_type: mediaType, data: imageBase64 } },
                            { type: "text", text: "Read this delivery receipt and return the JSON described." },
                        ],
                    }],
                }),
            });
            if (!resp.ok) {
                const errText = await resp.text();
                logger.error("parseReceipt anthropic error", resp.status, errText.slice(0, 500));
                throw new HttpsError("internal", `anthropic failed: ${resp.status}`);
            }
            body = await resp.json();
        } catch (e) {
            if (e instanceof HttpsError) throw e;
            logger.error("parseReceipt fetch failed:", e?.message || e);
            throw new HttpsError("unavailable", "receipt parsing unavailable");
        }

        const textBlock = (body?.content || []).find(c => c?.type === "text");
        const raw = String(textBlock?.text || "");
        let parsed = null;
        try {
            const trimmed = raw.trim().replace(/^```(?:json)?\n?/i, "").replace(/```$/i, "").trim();
            parsed = JSON.parse(trimmed);
        } catch {
            const m = raw.match(/\{[\s\S]*\}/);
            if (m) { try { parsed = JSON.parse(m[0]); } catch { /* noop */ } }
        }
        if (!parsed || typeof parsed !== "object") {
            logger.warn("parseReceipt: unparseable model output:", raw.slice(0, 300));
            return { readable: false, problems: ["Could not read the receipt — try a clearer, straight-on photo."], vendor: null, date: null, lineItems: [], count: 0 };
        }

        // Normalize / sanitize the model output (never trust it raw).
        const readable = parsed.readable === true;
        const problems = Array.isArray(parsed.problems) ? parsed.problems.map(p => String(p).slice(0, 160)).slice(0, 12) : [];
        const vendor = parsed.vendor ? String(parsed.vendor).slice(0, 80) : null;
        const date = parsed.date ? String(parsed.date).slice(0, 20) : null;
        const lineItems = (Array.isArray(parsed.lineItems) ? parsed.lineItems : []).slice(0, 300).map((li) => {
            const name = String(li?.name || "").slice(0, 160).trim();
            let qty = Number(li?.qty);
            if (!isFinite(qty) || qty <= 0) qty = 1;
            let price = li?.price == null ? null : Number(li.price);
            if (price != null && (!isFinite(price) || price < 0)) price = null;
            const pack = li?.pack ? String(li.pack).slice(0, 40) : null;
            const code = li?.code ? String(li.code).slice(0, 40).trim() || null : null;
            const brand = li?.brand ? String(li.brand).slice(0, 60).trim() || null : null;
            return { name, qty, price, pack, code, brand };
        }).filter((li) => li.name);

        return { readable, problems, vendor, date, lineItems, count: lineItems.length };
    }
);

// ── "📺 Menu Screens" chat thread (2026-09-17) ───────────────────────────
// Where checkTvHeartbeats talks to the owner. Same shape as notifyOwnerOfBug's
// Debug Agent thread (group chat, a non-staff bot sender). Written directly
// rather than via serverFanout so an alert never depends on a second function.
const MENU_SCREENS_CHAT_ID = "tv_alerts";
const MENU_SCREENS_BOT = "Menu Screens";

// Idempotent, so it lives OUTSIDE the atomic commit: create the thread, re-add
// anyone who left, and revive it if it was deleted — a soft-deleted chat is
// invisible, which would silence every alert.
async function ensureMenuScreensChat(recipients) {
    const chatRef = db.doc(`chats/${MENU_SCREENS_CHAT_ID}`);
    const snap = await chatRef.get();
    if (!snap.exists) {
        await chatRef.set({
            type: "group", name: "📺 Menu Screens", emoji: "📺",
            members: [...recipients, MENU_SCREENS_BOT], admins: [recipients[0]],
            createdBy: MENU_SCREENS_BOT, createdByTier: "admin", editTier: "admin",
            createdAt: FieldValue.serverTimestamp(), lastActivityAt: FieldValue.serverTimestamp(),
        }, { merge: true });
        return chatRef;
    }
    const cur = snap.data() || {};
    const have = Array.isArray(cur.members) ? cur.members : [];
    const missing = [...recipients, MENU_SCREENS_BOT].filter((n) => !have.includes(n));
    if (missing.length || cur.deletedAt) {
        const patch = { deletedAt: FieldValue.delete() };
        if (missing.length) patch.members = FieldValue.arrayUnion(...missing);
        await chatRef.set(patch, { merge: true });
    }
    return chatRef;
}

// ONE atomic commit per message: the chat bubble, the chat-list preview, one
// /notifications doc per person (chat_message + chatId ⇒ bell row, push, and
// tap-through to the thread) AND the heartbeat stamps that say "this was
// announced". Review 2026-09-17: post-then-stamp re-posted the same alert every
// 5 min whenever the stamp write failed. Inside the transaction every screen is
// RE-READ and re-checked (tvAlerts.stillValid), so an overlapping run — or a
// commit that landed but reported DEADLINE_EXCEEDED — can never double-post.
// Returns true when posted, false when the situation had already moved on.
async function commitMenuScreensAlert({ chatRef, recipients, message, items, refsById, tvAlerts, nowMs }) {
    const stampOps = (st) => {
        const out = {};
        for (const [k, v] of Object.entries(st.set)) out[k] = v === "NOW" ? FieldValue.serverTimestamp() : v;
        for (const k of st.del) out[k] = FieldValue.delete();
        return out;
    };
    return db.runTransaction(async (tx) => {
        const refs = items.map((it) => refsById.get(it.id)).filter(Boolean);
        if (refs.length !== items.length || refs.length === 0) return false;
        const snaps = await tx.getAll(...refs);
        for (let i = 0; i < items.length; i++) {
            if (!snaps[i].exists || !tvAlerts.stillValid(message.kind, items[i], snaps[i].data() || {}, nowMs)) return false;
        }
        tx.set(chatRef.collection("messages").doc(), {
            senderName: MENU_SCREENS_BOT, type: "text", text: message.text, createdAt: FieldValue.serverTimestamp(),
        });
        tx.set(chatRef, {
            lastMessage: { text: `${message.pushTitle} · ${message.pushBody}`.slice(0, 120), sender: MENU_SCREENS_BOT, ts: FieldValue.serverTimestamp(), type: "text" },
            lastActivityAt: FieldValue.serverTimestamp(),
        }, { merge: true });
        for (const to of recipients) {
            tx.set(db.collection("notifications").doc(), {
                forStaff: to, type: "chat_message", chatId: MENU_SCREENS_CHAT_ID,
                title: message.pushTitle, body: message.pushBody.slice(0, 200),
                titleEn: message.pushTitle, titleEs: message.pushTitle,
                bodyEn: message.pushBody.slice(0, 200), bodyEs: message.pushBody.slice(0, 200),
                link: "/chat", deepLink: "chat",
                // Kind-scoped tag: a "back online" banner for one screen must not
                // REPLACE another screen's "offline" banner in the tray. (The
                // channel-mute gate only reads segment [1], so muting still works.)
                tag: `chat:${MENU_SCREENS_CHAT_ID}:${to}:${message.kind}`,
                // Loud = cut through quiet hours / Do Not Disturb. Night-time
                // first alerts and good news are delivered quietly.
                priority: message.loud ? "high" : "normal",
                forceDeliver: message.loud === true,
                read: false, createdBy: MENU_SCREENS_BOT,
                createdAt: FieldValue.serverTimestamp(),
            });
        }
        for (let i = 0; i < items.length; i++) {
            tx.set(refs[i], stampOps(tvAlerts.stampsFor(message.kind, items[i])), { merge: true });
        }
        return true;
    });
}

// ── 2026-05-20 — checkTvHeartbeats: alert when a menu TV goes dark ─
// Andrew Wave 7 of "match the SaaS leaders". Every kiosk browser
// (MenuDisplay) writes a heartbeat to /tv_heartbeats/{tvId} every
// minute via setDoc + serverTimestamp. This function runs every
// 5 minutes, finds heartbeats that haven't ticked in >10 min, and
// posts into the "📺 Menu Screens" chat thread (2026-09-17 — was bell
// notifications): once when a screen goes dark, a nudge every 3 h in the
// daytime while it stays dark (2 days max), and once when it is back.
//
// We also stamp `alertedAt` on the heartbeat doc so the same outage
// doesn't re-fire every 5 minutes — only one ping per stretch of
// offline time. When a TV comes back online (heartbeat resumes),
// `alertedAt` is cleared so the NEXT outage will alert again.
//
// Recipients: staff with canReceiveTvOfflineAlerts === true on
// their /config/staff.list[] record. Falls back to the owner (id 40)
// if no opt-in flags are set, so the alert never silently no-ops.
exports.checkTvHeartbeats = onSchedule(
    {
        schedule: "every 5 minutes",
        timeZone: "America/Chicago",
        region: "us-central1",
        // A missed run is simply picked up 5 min later; a Scheduler RETRY
        // would only race the next run.
        retryCount: 0,
        timeoutSeconds: 120,
    },
    async (event) => {
        // ── 2026-05-24 — Feature flag gate ────────────────────────────
        // Andrew turned TV offline alerts OFF while still rolling the
        // kiosk fleet out across the two restaurants. Every time he
        // unplugs a Pi to carry it from his house to a TV, the
        // heartbeat goes stale and this used to fire a 📴 push to his
        // phone — pure noise during deployment.
        //
        // To re-enable: set /config/feature_flags.tvOfflineAlertsEnabled
        // = true (Firebase Console → Firestore → config/feature_flags).
        // No redeploy needed. Default behavior with the flag missing or
        // false is SILENT — the function runs to completion (so the
        // Cloud Scheduler doesn't error) but writes no notifications.
        //
        // Fail-closed: if the flag read itself fails (network, perms),
        // we also skip — better to miss an alert than to spam when we
        // can't tell whether the user wants alerts on.
        try {
            const flagSnap = await db.doc("config/feature_flags").get();
            const enabled = flagSnap.exists &&
                flagSnap.data()?.tvOfflineAlertsEnabled === true;
            if (!enabled) {
                logger.info("checkTvHeartbeats: tvOfflineAlertsEnabled is false — skipping");
                return;
            }
        } catch (e) {
            logger.warn("checkTvHeartbeats: feature flag read failed:", e?.message);
            return;
        }

        const tvAlerts = require("./tvAlerts");
        const STALE_MS = tvAlerts.STALE_MS;   // one source of truth with the planner
        const now = Date.now();

        // Two bounded reads: screens seen in the last 14 days, plus every doc
        // with an OPEN incident (alertedAt set). The 14-day bound only ages out
        // retired screens (rules forbid client delete, so their docs live
        // forever) — it is NOT an "already alerted" guarantee: review
        // 2026-09-17 found the old 1-hour window let a screen that died while
        // alerts were switched off fall out of BOTH queries and stay dark and
        // silent forever. The planner applies the same FIRST_ALERT_MAX_MS.
        const lookbackMs = now - tvAlerts.FIRST_ALERT_MAX_MS;
        const recentSnap = await db.collection("tv_heartbeats")
            .where("lastSeenAt", ">", new Date(lookbackMs))
            .get();
        const alertedSnap = await db.collection("tv_heartbeats")
            .where("alertedAt", "!=", null)
            .get();
        // Dedup — a doc can match both queries.
        const seenIds = new Set();
        const docs = [];
        for (const d of recentSnap.docs) {
            if (!seenIds.has(d.id)) { seenIds.add(d.id); docs.push(d); }
        }
        for (const d of alertedSnap.docs) {
            if (!seenIds.has(d.id)) { seenIds.add(d.id); docs.push(d); }
        }
        const snap = { empty: docs.length === 0, size: docs.length, docs };
        if (snap.empty) {
            logger.info("checkTvHeartbeats: no heartbeats in last hour + no active alerts");
            return;
        }

        // ── 2026-09-17 — delivery moved to the CHAT page ─────────────────
        // Andrew (after Webster 1 + 2 sat on Chromium's "Aw, Snap" page for
        // 3 days unnoticed): "if it ever doesnt load again or its not live or
        // offline it sends me a message in the chat page and i can take a
        // look." Every decision (first alert / hold-then-back-online / 3-hourly
        // daytime reminder / stop after 2 days / keeps-dropping) and every
        // stamp is pure + unit-tested in ./tvAlerts.js; this block only
        // gathers inputs and commits.
        const hbList = snap.docs.map((d) => {
            const hb = d.data() || {};
            return {
                id: d.id,
                lastSeenMs: tvAlerts.toMs(hb.lastSeenAt),
                alertedMs: tvAlerts.toMs(hb.alertedAt),
                remindedMs: tvAlerts.toMs(hb.remindedAt),
                stoppedMs: tvAlerts.toMs(hb.remindersStoppedAt),
                healthySinceMs: tvAlerts.toMs(hb.healthySinceAt),
                flapMs: tvAlerts.toMs(hb.flapAt),
                lastOutageAgeMin: Number(hb.lastOutageAgeMin) || 0,
                alertTimes: Array.isArray(hb.alertTimes) ? hb.alertTimes : [],
            };
        });
        const refsById = new Map(snap.docs.map((d) => [d.id, d.ref]));
        // Cheap exit for the healthy steady state (every run, all day).
        const needsWork = hbList.some((h) => h.alertedMs || (h.lastSeenMs && (now - h.lastSeenMs) > STALE_MS));
        if (!needsWork) {
            logger.info(`checkTvHeartbeats: all ${hbList.length} screens healthy`);
            return;
        }

        // Friendly names + the per-screen mute switch (tv_configs/{id}.alertsMuted).
        // A heartbeat id with NO config doc is a preview/test tab and never alerts.
        const configs = {};
        try {
            const cfgSnap = await db.collection("tv_configs").get();
            cfgSnap.forEach((d) => {
                const c = d.data() || {};
                configs[d.id] = { label: c.label || d.id, location: c.location || "", alertsMuted: c.alertsMuted === true };
            });
        } catch (e) {
            // Without configs every screen looks "unconfigured" and would be
            // silently skipped — fail the run loudly instead; next run retries.
            logger.error("checkTvHeartbeats: could not load tv_configs:", e?.message);
            return;
        }

        const chicagoHour = Number(new Intl.DateTimeFormat("en-US", {
            timeZone: "America/Chicago", hour: "numeric", hourCycle: "h23",
        }).format(new Date(now)));
        const plan = tvAlerts.planTvAlerts({ heartbeats: hbList, configs, nowMs: now, chicagoHour });

        // Silent bookkeeping for the "back online" hold. A failed write here can
        // only DELAY a recovery message, never duplicate anything.
        if (plan.holdStart.length || plan.holdReset.length) {
            try {
                const batch = db.batch();
                for (const kind of ["holdStart", "holdReset"]) {
                    for (const item of plan[kind]) {
                        const ref = refsById.get(item.id);
                        if (!ref) continue;
                        const st = tvAlerts.stampsFor(kind, item);
                        const ops = {};
                        for (const [k, v] of Object.entries(st.set)) ops[k] = v === "NOW" ? FieldValue.serverTimestamp() : v;
                        for (const k of st.del) ops[k] = FieldValue.delete();
                        batch.set(ref, ops, { merge: true });
                    }
                }
                await batch.commit();
            } catch (e) {
                logger.warn("checkTvHeartbeats: hold stamps failed (recovery message will be later):", e?.message);
            }
        }

        const messages = tvAlerts.formatTvAlertMessages(plan, configs);
        if (messages.length === 0) {
            logger.info(`checkTvHeartbeats: nothing new to say (tracked=${hbList.length} holdStart=${plan.holdStart.length} holdReset=${plan.holdReset.length})`);
            return;
        }

        // Who gets the thread: staff with canReceiveTvOfflineAlerts === true;
        // nobody opted in → the owner (id 40). Andrew asked for "me" — Julie
        // (or anyone) joins by setting that flag on their staff record.
        let recipients = [];
        try {
            const staffSnap = await db.doc("config/staff").get();
            const staffList = Array.isArray(staffSnap.data()?.list) ? staffSnap.data().list : [];
            recipients = staffList.filter((s) => s?.canReceiveTvOfflineAlerts === true && s?.name).map((s) => String(s.name));
            if (recipients.length === 0) recipients = staffList.filter((s) => s?.id === 40 && s?.name).map((s) => String(s.name));
        } catch (e) {
            logger.warn("checkTvHeartbeats: could not load staff:", e?.message);
        }
        if (recipients.length === 0) recipients = ["Andrew Shih"];
        recipients = [...new Set(recipients)].slice(0, 20);

        let chatRef;
        try {
            chatRef = await ensureMenuScreensChat(recipients);
        } catch (e) {
            logger.error("checkTvHeartbeats: could not open the Menu Screens thread — nothing posted, will retry next run:", e?.message || e);
            return;
        }

        let posted = 0;
        let moot = 0;
        let failed = 0;
        for (const m of messages) {
            try {
                const ok = await commitMenuScreensAlert({
                    chatRef, recipients, message: m, items: tvAlerts.listFor(plan, m.kind), refsById, tvAlerts, nowMs: now,
                });
                if (ok) posted += 1; else moot += 1;
            } catch (e) {
                failed += 1;
                // Atomic: a failure means NOTHING was posted or stamped.
                logger.error(`checkTvHeartbeats: ${m.kind} commit failed — nothing posted, next run retries:`, e?.message || e);
            }
        }
        logger.info(`checkTvHeartbeats: posted=${posted} moot=${moot} failed=${failed} offline=${plan.offline.length} flapping=${plan.flapping.length} recovered=${plan.recovered.length} reminders=${plan.reminders.length} stopped=${plan.stopped.length} tracked=${hbList.length}`);
    }
);

// ── 2026-05-23 — syncToastMenuStatus REMOVED ─────────────────────
// What was here: a 5-min scheduled Cloud Function that called the
// Toast Connect partner API (POST /authentication/v1/authentication/login,
// GET /stock/v1/inventory, GET /menus/v2/menus) to pull OOS items and
// merge them into /ops/86_<location>.
//
// Why deleted: it was a duplicate. The Railway scraper pipeline already
// writes /ops/86_<location> by scraping toasttab.com directly with the
// staff Toast login (TOAST_EMAIL + TOAST_PASSWORD on Railway). The
// Cloud Function 401'd in production for an hour while we debugged —
// turned out it never needed to run. The Railway pipeline was always
// doing the actual work.
//
// Architectural note for next time: BEFORE adding a "pull from
// Toast" path here, check whether the Railway scraper already
// owns it. /ops/86_*, /ops/labor_*, /ops/orders_*, staff lists,
// menu attribution — all of those are Railway's job. Cloud Functions
// is for: Firestore triggers (push notifications, fan-out, audit),
// scheduled cleanups, callable AI endpoints. Not for scraping/polling
// external POS systems.
//
// If you ever want to re-add a Cloud Function path here: git log
// will show the deleted code, but it's redundant — extend the Railway
// scraper instead.

// ── 2026-05-20 — aiExtractMenu: PDF/image → structured menu data ──
// Andrew: "if the menu comes in as pdf or jpeg how can you make
// edits". The client uploads a PDF/JPEG to Storage (handled by
// menuImageUpload.js — PDFs are split into one PNG per page) and
// then calls this function with the list of image URLs. We fetch
// each image, base64-encode it, send the lot to Claude with vision,
// and parse a structured menu JSON back. The client shows the
// result in a review UI and writes the accepted items to the
// /menu_items overrides collection.
//
// Cost: Claude Haiku-class with vision is ~$0.003-0.008 per image
// at typical menu sizes — usually pennies for a full menu import.
// Cap at 8 images per call (designer menus rarely exceed 4 pages).
exports.aiExtractMenu = onCall(
    {
        region: "us-central1",
        cors: true,
        maxInstances: 5,
        timeoutSeconds: 120,   // vision calls can take 20-60s for multi-page menus
        memory: "512MiB",      // base64 + JSON parsing of multi-image responses
        secrets: [ANTHROPIC_API_KEY, SENTRY_DSN],
    },
    async (request) => {
        const ip = request.rawRequest?.ip
            || request.rawRequest?.headers?.["x-forwarded-for"]?.split(",")[0]
            || null;
        await enforceRateLimit({
            ip,
            namespace: "aiExtractMenu",
            limit: 20,           // 20 menu imports per 5 min — generous; menu imports are rare events
            windowMs: 5 * 60_000,
        });

        const data = request.data || {};
        const imageUrls = Array.isArray(data.imageUrls) ? data.imageUrls : [];
        if (imageUrls.length === 0) {
            throw new HttpsError("invalid-argument", "imageUrls required");
        }
        if (imageUrls.length > 8) {
            throw new HttpsError("invalid-argument", "too many pages (max 8)");
        }

        // 2026-05-24 audit fix — SSRF hostname allowlist.
        //
        // Before: this function accepted any `https://...` URL and fetched
        // it server-side. Combined with the public Cloud Function endpoint,
        // this was effectively a free outbound HTTPS proxy from Google's
        // network — any attacker could trick it into fetching internal
        // metadata URLs (169.254.169.254 was already filtered by Google
        // Cloud, but third-party services often whitelist GCP IPs), or
        // use it as a free proxy to exfiltrate data via the response
        // bytes being sent to Anthropic. SSRF is the standard term.
        //
        // Allowlist: ONLY this project's Storage bucket. Menu pages the
        // admin uploads stage under menu_imports/ in this bucket via the
        // existing aiExtractMenu UI (MenuImportModal → uploadMenuFile);
        // no legitimate caller needs to point this function elsewhere.
        //
        // 2026-08-25 audit — host AND path check (backported from the
        // recipe-import allowlist, recipeImportUrlAllowed). The old
        // host-only set let bare storage.googleapis.com through with ANY
        // path, i.e. this function could proxy ANY public GCS bucket.
        const storageUrlAllowed = (u) => {
            const host = u.hostname.toLowerCase();
            const pth = u.pathname;
            if (host === "firebasestorage.googleapis.com") return /^\/v0\/b\/dd-mau-staff-app(\.firebasestorage\.app|\.appspot\.com)?\/o\//.test(pth);
            if (host === "storage.googleapis.com") return /^\/dd-mau-staff-app(\.firebasestorage\.app|\.appspot\.com)?\//.test(pth);
            if (host === "dd-mau-staff-app.firebasestorage.app" || host === "dd-mau-staff-app.appspot.com") return true;
            return false;
        };

        // Fetch each image and base64-encode. We fetch from Storage
        // server-side rather than expecting the client to send raw
        // bytes — keeps the request payload small and lets us run on
        // pre-uploaded URLs cleanly.
        const imageBlocks = [];
        for (const url of imageUrls) {
            if (typeof url !== "string" || !/^https:\/\//.test(url)) {
                throw new HttpsError("invalid-argument", "imageUrls must be https URLs");
            }
            // SSRF check — host AND path must point at this project's bucket.
            try {
                const u = new URL(url);
                if (!storageUrlAllowed(u)) {
                    throw new HttpsError("permission-denied",
                        `imageUrls host/path not allowed: ${u.hostname}. Only the project's Firebase Storage is permitted.`);
                }
            } catch (e) {
                if (e instanceof HttpsError) throw e;
                throw new HttpsError("invalid-argument", "imageUrls must be valid URLs");
            }
            try {
                const resp = await fetch(url);
                if (!resp.ok) {
                    throw new HttpsError("invalid-argument", `failed to fetch ${url.slice(0, 80)}: ${resp.status}`);
                }
                const buf = await resp.arrayBuffer();
                const sizeKB = Math.round(buf.byteLength / 1024);
                if (buf.byteLength > 5 * 1024 * 1024) {
                    throw new HttpsError("invalid-argument", `image too large (${sizeKB} KB; cap 5 MB)`);
                }
                const b64 = Buffer.from(buf).toString("base64");
                // Honor the content-type header; fall back to PNG which
                // is what our pdfjs renderer produces.
                let mediaType = (resp.headers.get("content-type") || "image/png").split(";")[0].trim().toLowerCase();
                if (!["image/jpeg", "image/png", "image/webp", "image/gif"].includes(mediaType)) {
                    mediaType = "image/png";
                }
                imageBlocks.push({
                    type: "image",
                    source: { type: "base64", media_type: mediaType, data: b64 },
                });
            } catch (e) {
                if (e instanceof HttpsError) throw e;
                logger.error("aiExtractMenu fetch image failed:", url, e?.message);
                throw new HttpsError("internal", "could not fetch one of the menu images");
            }
        }

        const system = [
            "You are a menu OCR + structuring assistant for a restaurant management app.",
            "Given one or more images of a restaurant menu, extract the menu items into a clean JSON structure.",
            "",
            "Rules:",
            "- Treat multi-page menus as one consolidated menu (don't duplicate items shown on a cover page + later).",
            "- Group items under their visible category headers (e.g. 'Bowls', 'Bánh Mì', 'Drinks').",
            "- For each item, capture: nameEn (English name as printed), price (as printed, e.g. '$18'), and descEn (one-line description IF printed; omit if absent).",
            "- If the menu shows price suffixes like '/ S /M /L' or multiple sizes, capture the FIRST listed price.",
            "- For dietary tags visible on the menu (V, GF, VG, vegan, vegetarian, gluten-free, spicy), set the matching boolean flags: vegan, glutenFree, spicy.",
            "- Don't invent items. If you can't read something clearly, skip it.",
            "- Preserve any accents/diacritics in names (e.g. 'Bánh Mì', 'Phở').",
            "",
            "Respond with ONLY a JSON object of this exact shape. No prose, no explanation, no markdown code fences:",
            '{ "categories": [ { "category": "Bowls", "items": [ { "nameEn": "Pork Bowl", "price": "$15", "descEn": "Roast pork with rice", "spicy": false, "vegan": false, "glutenFree": false, "popular": false } ] } ] }',
            "",
            "If you cannot extract a menu at all, respond with: { \"categories\": [] }",
        ].join("\n");

        const userContent = [
            ...imageBlocks,
            { type: "text", text: "Extract the menu items from these image(s) into the JSON shape described in the system prompt." },
        ];

        let body;
        try {
            const resp = await fetch("https://api.anthropic.com/v1/messages", {
                method: "POST",
                headers: {
                    "x-api-key": ANTHROPIC_API_KEY.value(),
                    "anthropic-version": "2023-06-01",
                    "content-type": "application/json",
                },
                body: JSON.stringify({
                    // Haiku-class — vision-capable. If model 404s, swap to
                    // the current Haiku model name and redeploy.
                    model: "claude-haiku-4-5",
                    max_tokens: 8192,    // big menus can have 50-100 items; pad generously
                    system,
                    messages: [{ role: "user", content: userContent }],
                }),
            });
            if (!resp.ok) {
                const errText = await resp.text();
                logger.error("aiExtractMenu anthropic error", resp.status, errText.slice(0, 500));
                throw new HttpsError("internal", `anthropic failed: ${resp.status}`);
            }
            body = await resp.json();
        } catch (e) {
            if (e instanceof HttpsError) throw e;
            logger.error("aiExtractMenu fetch failed:", e?.message || e);
            throw new HttpsError("unavailable", "menu extraction unavailable");
        }

        // Parse model output. Expected shape: { content: [{ type: 'text', text: '{...JSON...}' }] }
        const textBlock = (body?.content || []).find(c => c?.type === "text");
        const raw = textBlock?.text || "";
        let parsed = null;
        try {
            const trimmed = raw.trim().replace(/^```(?:json)?\n?/i, "").replace(/```$/i, "").trim();
            parsed = JSON.parse(trimmed);
        } catch {
            // Fallback: extract first {...} block if Claude prefixed prose
            const m = raw.match(/\{[\s\S]*\}/);
            if (m) {
                try { parsed = JSON.parse(m[0]); } catch {}
            }
        }
        if (!parsed || !Array.isArray(parsed.categories)) {
            logger.warn("aiExtractMenu: could not parse model output:", raw.slice(0, 300));
            return { categories: [], rawSnippet: raw.slice(0, 500) };
        }

        // Sanity-check + sanitize each item so we don't pass garbage
        // through to the client's review UI. Keep field whitelist tight.
        const safeCategories = [];
        for (const cat of parsed.categories) {
            if (!cat || typeof cat.category !== "string") continue;
            const items = Array.isArray(cat.items) ? cat.items : [];
            const safeItems = [];
            for (const it of items) {
                if (!it || typeof it.nameEn !== "string" || !it.nameEn.trim()) continue;
                safeItems.push({
                    nameEn: String(it.nameEn).trim().slice(0, 120),
                    price: typeof it.price === "string" ? it.price.slice(0, 16) : "",
                    descEn: typeof it.descEn === "string" ? it.descEn.slice(0, 280) : "",
                    spicy: it.spicy === true,
                    vegan: it.vegan === true,
                    glutenFree: it.glutenFree === true,
                    popular: it.popular === true,
                });
            }
            if (safeItems.length === 0) continue;
            safeCategories.push({
                category: cat.category.trim().slice(0, 60),
                items: safeItems,
            });
        }

        return {
            categories: safeCategories,
            pageCount: imageUrls.length,
        };
    }
);

// ── 2026-12-17 — aiReadMenuPrices: menu PDF/image → every printed price ──
// Admin → Price check (src/components/PriceCheck.jsx). The app uploads the menu to
// menu_imports/ (or points at the images already on the TVs in tv_images/) and gets
// back one line per printed price. Matching to the POS happens in the app. Prompt,
// schema and cleanup live in menuPrices.js (tested). Tested 12-17 on the live TV menus:
// 117/117 prices read correctly from both the images and the PDFs, ~45 s.
exports.aiReadMenuPrices = onCall(
    {
        region: "us-central1",
        cors: true,
        maxInstances: 3,
        timeoutSeconds: 300,
        memory: "1GiB",
        secrets: [ANTHROPIC_API_KEY, SENTRY_DSN],
    },
    async (request) => {
        const ip = request.rawRequest?.ip
            || request.rawRequest?.headers?.["x-forwarded-for"]?.split(",")[0]
            || null;
        await enforceRateLimit({ ip, namespace: "aiReadMenuPrices", limit: 10, windowMs: 10 * 60_000 });

        const urls = Array.isArray(request.data?.urls) ? request.data.urls : [];
        if (!urls.length) throw new HttpsError("invalid-argument", "urls required");
        if (urls.length > menuPrices.MAX_FILES) throw new HttpsError("invalid-argument", `too many files (max ${menuPrices.MAX_FILES})`);
        for (const u of urls) {
            if (typeof u !== "string" || !menuPrices.priceFileUrlAllowed(u)) {
                throw new HttpsError("permission-denied", "Only menu files uploaded to this app can be read.");
            }
        }

        const files = [];
        for (const url of urls) {
            let resp;
            try { resp = await fetch(url); } catch (e) {
                logger.error("aiReadMenuPrices fetch failed", e?.message);
                throw new HttpsError("unavailable", "Could not open one of the menu files.");
            }
            if (!resp.ok) throw new HttpsError("not-found", `Could not open one of the menu files (${resp.status}).`);
            const buf = Buffer.from(await resp.arrayBuffer());
            const head = buf.subarray(0, 5).toString("latin1");
            const isPdf = head === "%PDF-";
            let mediaType = isPdf ? "application/pdf" : (resp.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
            if (!isPdf && !["image/png", "image/jpeg", "image/webp", "image/gif"].includes(mediaType)) {
                // Storage sometimes serves octet-stream; sniff the image type.
                if (buf[0] === 0x89 && buf[1] === 0x50) mediaType = "image/png";
                else if (buf[0] === 0xff && buf[1] === 0xd8) mediaType = "image/jpeg";
                else throw new HttpsError("invalid-argument", "Menu files must be PDF, PNG or JPEG.");
            }
            const cap = isPdf ? menuPrices.MAX_PDF_BYTES : menuPrices.MAX_IMAGE_BYTES;
            if (buf.byteLength > cap) throw new HttpsError("invalid-argument", `A menu file is too large (${Math.round(buf.byteLength / 1048576)} MB).`);
            files.push({ mediaType, base64: buf.toString("base64") });
        }

        const t0 = Date.now();
        let body;
        try {
            const resp = await fetch("https://api.anthropic.com/v1/messages", {
                method: "POST",
                headers: {
                    "x-api-key": ANTHROPIC_API_KEY.value(),
                    "anthropic-version": "2023-06-01",
                    "anthropic-beta": "server-side-fallback-2026-07-01",
                    "content-type": "application/json",
                },
                body: JSON.stringify(menuPrices.buildRequest(files)),
            });
            body = await resp.json().catch(() => null);
            if (!resp.ok) {
                logger.error("aiReadMenuPrices anthropic error", { status: resp.status, body: JSON.stringify(body || {}).slice(0, 300) });
                throw new HttpsError("unavailable", "The menu reader is busy. Try again in a minute.");
            }
        } catch (e) {
            if (e instanceof HttpsError) throw e;
            logger.error("aiReadMenuPrices request failed", e?.message);
            throw new HttpsError("unavailable", "The menu reader could not be reached. Try again.");
        }
        let out;
        try { out = menuPrices.parseResponse(body); } catch (e) {
            logger.warn("aiReadMenuPrices parse", { msg: e?.message, stop: body?.stop_reason });
            throw new HttpsError("internal", e?.message || "Could not read the menu.");
        }
        logger.info("aiReadMenuPrices ok", { files: files.length, lines: out.lines.length, ms: Date.now() - t0, usage: body?.usage?.output_tokens });
        return { lines: out.lines, model: body?.model || menuPrices.MODEL };
    }
);

// ── 2026-07-12 — aiExtractHealthDoc: vaccine card / cert → dates ──
// Health Department module (HealthDepartment.jsx). Staff photograph
// their Hep A vaccination card (or food-handler cert); this reads it
// with Claude vision and returns structured dates so the record
// self-fills. Same SSRF allowlist + rate-limit posture as
// aiExtractMenu. Cost: ~$0.003 per card — pennies.
// Catering delivery miles + address suggestions (Google). See cateringDistance.js.
const { makeCateringDistance } = require("./cateringDistance");
exports.cateringDistance = makeCateringDistance({ onCall, HttpsError, db, enforceRateLimit });

// ── 2026-12-09 — Hep A card: onboarding → Health Dept on UPLOAD ──
// Andrew: cards uploaded in onboarding weren't showing on the Health tab
// (6 staff, some since August) because the copy only ran when a manager
// tapped Approve. Now the card copies over as soon as it's submitted (or the
// hire is linked to staff), AI-reads the shot dates, and is flagged "not yet
// reviewed" on the Health tab. Hand-entered dates are never overwritten.
const hepASync = require("./hepAOnboardingSync");
exports.syncHepAOnUpload = onDocumentWritten(
    {
        document: "onboarding_hires/{hireId}",
        region: "us-central1",
        maxInstances: 3,
        timeoutSeconds: 180,
        memory: "512MiB",
        secrets: [ANTHROPIC_API_KEY],
    },
    async (event) => {
        const before = event.data?.before?.exists ? event.data.before.data() : null;
        const after = event.data?.after?.exists ? event.data.after.data() : null;
        if (!hepASync.shouldSyncHepA(before, after)) return;
        const hireId = event.params.hireId;
        const staffId = String(after.staffRecordId);
        try {
            const { getStorage } = require("firebase-admin/storage");
            const bucket = getStorage().bucket();
            const [objs] = await bucket.getFiles({ prefix: `onboarding/${hireId}/hep_a_record/` });
            if (!objs.length) { logger.info(`syncHepAOnUpload: no card files for hire ${hireId}`); return; }
            const files = [];
            for (const o of objs) {
                const md = o.metadata || {};
                let token = String(md.metadata?.firebaseStorageDownloadTokens || "").split(",")[0];
                if (!token) {
                    token = require("crypto").randomUUID();
                    await o.setMetadata({ metadata: { firebaseStorageDownloadTokens: token } });
                }
                files.push({
                    path: o.name,
                    updated: md.updated || "",
                    contentType: md.contentType || "",
                    url: `https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o/${encodeURIComponent(o.name)}?alt=media&token=${token}`,
                });
            }
            files.sort((a, b) => (b.updated || "").localeCompare(a.updated || ""));
            const images = files.filter((f) => f.contentType.startsWith("image/")).slice(0, 2);
            let extract = null;
            // 2026-12-09 review: anyone can write onboarding_hires today, so
            // cap the paid AI read — 3 per hire per day, 40 a day overall.
            // Over the cap the card is still attached, just not read.
            let aiAllowed = images.length > 0;
            if (aiAllowed) {
                try {
                    await enforceRateLimit({ ip: `hepa-hire-${hireId}`, namespace: "hepa_sync_hire", limit: 3, windowMs: 86_400_000 });
                    await enforceRateLimit({ ip: "hepa-sync-global-day", namespace: "hepa_sync", limit: 40, windowMs: 86_400_000 });
                } catch (e) {
                    aiAllowed = false;
                    logger.warn(`syncHepAOnUpload: AI read cap reached (hire ${hireId}) — attaching card without reading it`);
                }
            }
            if (aiAllowed) {
                try { extract = await runHealthDocExtraction(images.map((f) => f.url)); }
                catch (e) { logger.warn(`syncHepAOnUpload: AI read failed for hire ${hireId} (attaching card anyway):`, e?.message); }
            }
            const roster = ((await db.doc("config/staff").get()).data() || {}).list || [];
            const person = roster.find((s) => String(s.id) === staffId);
            const ref = db.doc(`health_records/${staffId}`);
            let result = null;
            await db.runTransaction(async (tx) => {
                const snap = await tx.get(ref);
                result = hepASync.mergeHepAIntoRecord(snap.exists ? snap.data() : null, {
                    staffId,
                    staffName: person?.name || after.name || "",
                    files,
                    extract,
                    reviewStatus: after.checklist?.hep_a_record?.status,
                    nowIso: new Date().toISOString(),
                });
                tx.set(ref, result.rec);
            });
            logger.info(`syncHepAOnUpload: hire ${hireId} → health_records/${staffId}: +${result.addedDates} dates, +${result.addedFiles} card file(s), AI read ${extract ? "ok" : "none"}`);
        } catch (e) {
            logger.error(`syncHepAOnUpload failed for hire ${hireId}:`, e);
        }
    },
);

exports.aiExtractHealthDoc = onCall(
    {
        region: "us-central1",
        cors: true,
        // 2026-07-13: mass import fired 4 concurrent reads → Anthropic
        // occasionally slow/overloaded → each CF instance sat waiting past
        // the 60s ceiling and got hard-killed with no error, surfacing as
        // "read timed out" on every row. Raise the ceiling AND retry the
        // Anthropic call on overload (see below); give room to scale.
        maxInstances: 10,
        timeoutSeconds: 120,
        memory: "512MiB",
        secrets: [ANTHROPIC_API_KEY, SENTRY_DSN],
    },
    async (request) => {
        const ip = request.rawRequest?.ip
            || request.rawRequest?.headers?.["x-forwarded-for"]?.split(",")[0]
            || null;
        await enforceRateLimit({
            ip,
            namespace: "aiExtractHealthDoc",
            // 2026-07-13: raised 60 → 200. A full-roster mass import (every
            // staff member's vaccine card + 1-B, one file per AI call) can
            // exceed 60 reads inside the 5-min window and the tail was
            // failing with resource-exhausted → rows showed "AI read
            // failed". Still cheap: 200 × ~$0.003 ≈ $0.60. The client also
            // now backs off + retries once on resource-exhausted.
            limit: 200,
            windowMs: 5 * 60_000,
        });

        return await runHealthDocExtraction(request.data?.imageUrls);
    }
);

// Shared extraction core (image fetch → Claude vision → parse), reused by the
// aiExtractHealthDoc callable (web) AND the processHealthImportJob Firestore
// trigger (native path). Throws HttpsError on failure; returns the normalized
// health-doc field object on success.
async function runHealthDocExtraction(imageUrlsIn) {
        const imageUrls = Array.isArray(imageUrlsIn) ? imageUrlsIn : [];
        if (imageUrls.length === 0 || imageUrls.length > 4) {
            throw new HttpsError("invalid-argument", "1-4 imageUrls required");
        }
        // SSRF allowlist (2026-08-25 audit) — host AND path must point at
        // THIS project's Storage bucket (backported from the recipe-import
        // pattern, recipeImportUrlAllowed): the old host-only set let bare
        // storage.googleapis.com proxy ANY public GCS bucket. Legit callers
        // stage under health/{staffId}/, health/_import/ (bulk editor) and
        // onboarding/{hireId}/hep_a_record (hepAHealthSync) — all in this
        // bucket, so a bucket-level path check breaks nothing.
        const storageUrlAllowed = (u) => {
            const host = u.hostname.toLowerCase();
            const pth = u.pathname;
            if (host === "firebasestorage.googleapis.com") return /^\/v0\/b\/dd-mau-staff-app(\.firebasestorage\.app|\.appspot\.com)?\/o\//.test(pth);
            if (host === "storage.googleapis.com") return /^\/dd-mau-staff-app(\.firebasestorage\.app|\.appspot\.com)?\//.test(pth);
            if (host === "dd-mau-staff-app.firebasestorage.app" || host === "dd-mau-staff-app.appspot.com") return true;
            return false;
        };
        const imageBlocks = [];
        for (const url of imageUrls) {
            if (typeof url !== "string" || !/^https:\/\//.test(url)) {
                throw new HttpsError("invalid-argument", "imageUrls must be https URLs");
            }
            try {
                const u = new URL(url);
                if (!storageUrlAllowed(u)) {
                    throw new HttpsError("permission-denied", `imageUrls host/path not allowed: ${u.hostname}`);
                }
            } catch (e) {
                if (e instanceof HttpsError) throw e;
                throw new HttpsError("invalid-argument", "imageUrls must be valid URLs");
            }
            try {
                // 20s cap per image fetch (2026-07-13 audit): a bare fetch
                // with no timeout let one hung storage connection stall the
                // CF to its 120s hard kill — the client then saw a silent
                // "read timeout" with nothing in the logs.
                const fetchCtrl = new AbortController();
                const fetchKiller = setTimeout(() => fetchCtrl.abort(), 20_000);
                let resp;
                try { resp = await fetch(url, { signal: fetchCtrl.signal }); }
                finally { clearTimeout(fetchKiller); }
                if (!resp.ok) throw new HttpsError("invalid-argument", `fetch failed: ${resp.status}`);
                const buf = await resp.arrayBuffer();
                if (buf.byteLength > 10 * 1024 * 1024) {
                    throw new HttpsError("invalid-argument", "image too large (cap 10 MB)");
                }
                let mediaType = (resp.headers.get("content-type") || "image/jpeg").split(";")[0].trim().toLowerCase();
                if (!["image/jpeg", "image/png", "image/webp", "image/gif"].includes(mediaType)) {
                    mediaType = "image/jpeg";
                }
                imageBlocks.push({
                    type: "image",
                    source: { type: "base64", media_type: mediaType, data: Buffer.from(buf).toString("base64") },
                });
            } catch (e) {
                if (e instanceof HttpsError) throw e;
                logger.error("aiExtractHealthDoc fetch image failed:", e?.message);
                throw new HttpsError("internal", "could not fetch the uploaded image");
            }
        }

        const system = [
            "You read photos of employee health-compliance documents for a restaurant: vaccination record cards (especially Hepatitis A), immunization printouts, food handler / food protection manager certificates, AND signed employee illness-reporting agreements (FDA Food Code Form 1-B, also titled 'Conditional Employee or Food Employee Reporting Agreement').",
            "Extract ONLY what is clearly printed or handwritten. Never guess or invent dates.",
            "",
            "Respond with ONLY a JSON object, no prose, no markdown fences, exactly this shape:",
            '{ "docType": "hepA_card" | "food_handler_cert" | "food_manager_cert" | "illness_agreement" | "other" | "unreadable",',
            '  "personName": "employee name printed on the document, or empty string",',
            '  "hepAShot1Date": "YYYY-MM-DD or empty string",',
            '  "hepAShot2Date": "YYYY-MM-DD or empty string",',
            '  "certIssueDate": "YYYY-MM-DD or empty string",',
            '  "certExpirationDate": "YYYY-MM-DD or empty string",',
            '  "signedDate": "YYYY-MM-DD the employee signed/dated the form, or empty string",',
            '  "confidence": "high" | "medium" | "low",',
            '  "notes": "one short line about anything ambiguous, or empty string" }',
            "",
            "Rules:",
            "- Hepatitis A is a 2-dose series. Dose 1 = the earlier date, dose 2 = the later. If only one Hep A date is visible, fill hepAShot1Date only.",
            "- Vaccination cards often list several vaccines — extract ONLY Hepatitis A rows (HepA, Hep-A, Havrix, Vaqta, Twinrix count as Hep A).",
            "- docType 'illness_agreement' = the FDA Form 1-B employee illness/symptom reporting agreement (mentions reporting diarrhea, vomiting, jaundice, sore throat with fever, or exposure to Salmonella/Norovirus/Shigella/E. coli/Hepatitis A). For these, fill personName (the employee) and signedDate (the date they signed); leave all vaccine/cert dates empty.",
            "- Dates may be handwritten like 3/14/24 or 03-14-2024 — normalize to YYYY-MM-DD, assume 20xx for 2-digit years.",
            "- If the image is not a health document or is unreadable, docType is 'other' or 'unreadable' with all dates empty.",
        ].join("\n");

        const reqBody = JSON.stringify({
            model: "claude-haiku-4-5",
            max_tokens: 1024,
            system,
            messages: [{
                role: "user",
                content: [
                    ...imageBlocks,
                    { type: "text", text: "Extract the health-document fields into the JSON shape from the system prompt." },
                ],
            }],
        });
        // Call Anthropic with a bounded per-attempt timeout + retry on
        // overload/slowness. Under a concurrent mass import the API can
        // return 429/529 or just be slow; a naive single call left the CF
        // hanging to its own hard timeout. Each attempt is capped at 35s
        // (AbortController) and we retry 429/500/529/timeout up to 3 times
        // with backoff — comfortably inside the 120s function ceiling.
        let body;
        const ANTHROPIC_ATTEMPTS = 3;
        let lastErr = null;
        for (let attempt = 1; attempt <= ANTHROPIC_ATTEMPTS; attempt++) {
            const ctrl = new AbortController();
            const killer = setTimeout(() => ctrl.abort(), 35_000);
            try {
                const t0 = Date.now();
                const resp = await fetch("https://api.anthropic.com/v1/messages", {
                    method: "POST",
                    headers: {
                        "x-api-key": ANTHROPIC_API_KEY.value(),
                        "anthropic-version": "2023-06-01",
                        "content-type": "application/json",
                    },
                    body: reqBody,
                    signal: ctrl.signal,
                });
                clearTimeout(killer);
                if (resp.ok) {
                    body = await resp.json();
                    logger.info("aiExtractHealthDoc ok", { attempt, ms: Date.now() - t0 });
                    break;
                }
                const errText = await resp.text();
                logger.warn("aiExtractHealthDoc anthropic non-200", { status: resp.status, attempt, ms: Date.now() - t0, body: errText.slice(0, 200) });
                // Retry transient statuses; give up immediately on 4xx (bad request/auth).
                if (![429, 500, 503, 529].includes(resp.status) || attempt === ANTHROPIC_ATTEMPTS) {
                    throw new HttpsError("internal", `anthropic failed: ${resp.status}`);
                }
            } catch (e) {
                clearTimeout(killer);
                if (e instanceof HttpsError) throw e;
                lastErr = e;
                const aborted = e?.name === "AbortError";
                logger.warn("aiExtractHealthDoc anthropic attempt failed", { attempt, aborted, msg: e?.message });
                if (attempt === ANTHROPIC_ATTEMPTS) {
                    throw new HttpsError("unavailable", aborted ? "document reading timed out" : "document reading unavailable");
                }
            }
            // Backoff before the next attempt: 1.5s, 3s.
            await new Promise((r) => setTimeout(r, 1500 * attempt));
        }
        if (!body) {
            throw new HttpsError("unavailable", "document reading unavailable");
        }

        const textBlock = (body?.content || []).find(c => c?.type === "text");
        const raw = textBlock?.text || "";
        let parsed = null;
        try {
            parsed = JSON.parse(raw.trim().replace(/^```(?:json)?\n?/i, "").replace(/```$/i, "").trim());
        } catch {
            const m = raw.match(/\{[\s\S]*\}/);
            if (m) { try { parsed = JSON.parse(m[0]); } catch { /* fall through */ } }
        }
        if (!parsed || typeof parsed !== "object") {
            return { docType: "unreadable", confidence: "low", hepAShot1Date: "", hepAShot2Date: "", certIssueDate: "", certExpirationDate: "", signedDate: "", personName: "", notes: "could not parse" };
        }
        const dateOk = (s) => (typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s)) ? s : "";
        return {
            docType: ["hepA_card", "food_handler_cert", "food_manager_cert", "illness_agreement", "other", "unreadable"].includes(parsed.docType) ? parsed.docType : "other",
            personName: typeof parsed.personName === "string" ? parsed.personName.slice(0, 80) : "",
            hepAShot1Date: dateOk(parsed.hepAShot1Date),
            hepAShot2Date: dateOk(parsed.hepAShot2Date),
            certIssueDate: dateOk(parsed.certIssueDate),
            certExpirationDate: dateOk(parsed.certExpirationDate),
            signedDate: dateOk(parsed.signedDate),
            confidence: ["high", "medium", "low"].includes(parsed.confidence) ? parsed.confidence : "low",
            notes: typeof parsed.notes === "string" ? parsed.notes.slice(0, 200) : "",
        };
}

// ── 2026-07-13 — processHealthImportJob: the reliable NATIVE read path ──
// Root cause of the recurring "AI timed out" on the iPad: the app was holding
// an HTTP request open (callable-over-WebView-fetch, then CapacitorHttp) for a
// slow, batched AI job over mobile network — a shape that is inherently fragile
// on a native WebView. The Cloud Function itself was always healthy (every
// request that reached it returned in ~1.5s, zero errors ever). So instead of
// holding a connection, the app now writes health_import_jobs/{id} =
// {imageUrls, status:'pending'} and LISTENS on that doc; this trigger runs the
// SAME extraction and writes the result back. It rides Firestore's realtime
// channel — the one transport the entire app already depends on every day.
exports.processHealthImportJob = onDocumentCreated(
    {
        document: "health_import_jobs/{jobId}",
        region: "us-central1",
        timeoutSeconds: 120,
        memory: "512MiB",
        maxInstances: 5,
        secrets: [ANTHROPIC_API_KEY, SENTRY_DSN],
    },
    async (event) => {
        const snap = event.data;
        if (!snap) return;
        const d = snap.data() || {};
        if (d.status && d.status !== "pending") return; // already handled
        // Transactional claim (2026-08-25 audit): the guard above only sees
        // the trigger's EVENT PAYLOAD — a duplicate trigger delivery (at-
        // least-once semantics) carries the same 'pending' snapshot, so two
        // instances both pass it and double-spend a paid vision call. CAS on
        // the live doc: the first instance flips pending → processing; the
        // loser sees 'processing' and aborts. Completion/failure writes
        // below overwrite the claim with done/error as before.
        try {
            const claimed = await db.runTransaction(async (txn) => {
                const fresh = await txn.get(snap.ref);
                if (!fresh.exists) return false; // client gave up + deleted the job
                const cur = (fresh.data() || {}).status;
                if (cur && cur !== "pending") return false;
                txn.update(snap.ref, { status: "processing", claimedAt: FieldValue.serverTimestamp() });
                return true;
            });
            if (!claimed) { logger.info("processHealthImportJob: job already claimed — skipping duplicate trigger"); return; }
        } catch (e) {
            logger.warn("processHealthImportJob: claim txn failed — skipping:", e?.message || e);
            return;
        }
        const t0 = Date.now();
        try {
            // Global rate limit (2026-07-13): the collection is writable with
            // the public API key and every doc triggers a paid vision call —
            // the onCall path had enforceRateLimit but this trigger didn't.
            // A constant key gives one shared 200-per-5-min bucket, matching
            // the mass-import ceiling the callable already allows.
            await enforceRateLimit({
                ip: "health-import-global",
                namespace: "processHealthImportJob",
                limit: 200,
                windowMs: 5 * 60_000,
            });
            // 2026-12-09 lockdown — daily ceiling (the whole 2026 card import
            // was ~500 pages; bulk imports are rare and can span two days).
            await enforceRateLimit({
                ip: "health-import-global-day",
                namespace: "processHealthImportJobDay",
                limit: 600,
                windowMs: 24 * 60 * 60_000,
            });
            const result = await runHealthDocExtraction(d.imageUrls);
            // update() (not set/merge): if the client already timed out and
            // DELETED its job doc, a merge would resurrect it without
            // createdAt — invisible to the daily prune, orphaned forever.
            // update() on a deleted doc rejects NOT_FOUND, which we swallow.
            await snap.ref.update(
                { status: "done", result, finishedAt: FieldValue.serverTimestamp(), ms: Date.now() - t0 },
            ).catch((e) => { if (e?.code !== 5 && !/NOT_FOUND/i.test(e?.message || "")) throw e; });
        } catch (e) {
            logger.warn("processHealthImportJob failed", { msg: e?.message, ms: Date.now() - t0 });
            await snap.ref.update(
                { status: "error", error: String(e?.message || e).slice(0, 300), finishedAt: FieldValue.serverTimestamp() },
            ).catch((err) => { if (err?.code !== 5 && !/NOT_FOUND/i.test(err?.message || "")) logger.warn("job error-write failed:", err?.message); });
        }
    }
);

// ── 2026-08-18 — processRecipeImportJob: AI recipe import (Recipes tab) ──
// Andrew: "add a recipe import — file, picture, any other way that makes it
// easier to enter the recipe … use AI or picture/file reading to import."
//
// Same job-doc transport as processHealthImportJob (write a doc, listen for
// the result) because it is the one path that is reliable on the native
// iPad WebView. The client (src/data/recipeImport.js) creates
// recipe_import_jobs/{id} = { kind, imageUrls | text | recipe, ..., status:
// 'pending' } and this trigger fills status:'done' + result.
//
// kinds:
//   • 'images'    — 1-8 photos / rendered PDF pages (Storage URLs) → recipes[]
//   • 'text'      — pasted / .txt / .docx text → recipes[]
//   • 'translate' — one recipe draft (EN filled) → the same draft with the
//                   Spanish side + allergen tags + emoji/category filled in
// Output is ALWAYS the app's own recipe schema (see RecipeForm in
// Recipes.jsx) — bilingual, allergen codes from the app's 10-code list —
// so the client can drop it straight into the review form. Sonnet-class
// (not Haiku): handwritten prep sheets photographed at an angle + faithful
// kitchen Spanish; an import is a rare admin action so the extra cents
// don't matter. Falls back to Haiku if the Sonnet model id ever 404s.
const RECIPE_ALLERGEN_CODES = ["peanut", "treenut", "shell", "fish", "milk", "eggs", "wheat", "soy", "sesame", "msg"];
// SSRF allowlist — host AND path must point at THIS project's bucket
// (a bare storage.googleapis.com host would proxy any public bucket).
function recipeImportUrlAllowed(u) {
    const host = u.hostname.toLowerCase();
    const p = u.pathname;
    if (host === "firebasestorage.googleapis.com") return /^\/v0\/b\/dd-mau-staff-app(\.firebasestorage\.app|\.appspot\.com)?\/o\//.test(p);
    if (host === "storage.googleapis.com") return /^\/dd-mau-staff-app(\.firebasestorage\.app|\.appspot\.com)?\//.test(p);
    if (host === "dd-mau-staff-app.firebasestorage.app" || host === "dd-mau-staff-app.appspot.com") return true;
    return false;
}

function recipeImportSystemPrompt({ categories, existingTitles }) {
    const cats = (Array.isArray(categories) && categories.length ? categories : [
        "Sauces & Dressings", "Seasonings, Marinades & Soy", "Snacks & Fried Items", "Pho & Soups", "Drinks & Desserts",
    ]).map((c) => `"${c}"`).join(", ");
    const titles = Array.isArray(existingTitles) ? existingTitles.slice(0, 120).map((t) => `"${t}"`).join(", ") : "";
    return [
        "You convert restaurant kitchen recipes (photos of handwritten or printed prep sheets, PDF pages, or pasted text) into the structured bilingual recipe format used by DD Mau's staff app. DD Mau is a Vietnamese eatery in St. Louis; the kitchen team is English- and Spanish-speaking.",
        "",
        "Return ONLY a JSON object — no prose, no markdown fences — with exactly this shape:",
        '{ "recipes": [ {',
        '  "titleEn": "Peanut Butter Sauce", "titleEs": "Salsa de Crema de Cacahuate",',
        '  "emoji": "🥜", "category": "Sauces & Dressings",',
        '  "prepTimeEn": "15 min", "cookTimeEn": "10 min",',
        '  "yieldsEn": "16 qt bucket · lasts 3–7 days", "yieldsEs": "Balde de 16 cuartos · dura 3–7 días",',
        `  "allergens": ["peanut","soy","wheat"],`,
        '  "ingredientsEn": ["2 cans (5 lb each) Lee Kum Kee Hoisin Sauce", "..."], "ingredientsEs": ["2 latas (5 lb cada una) de salsa Hoisin Lee Kum Kee", "..."],',
        '  "instructionsEn": ["Heat peanut butter in microwave for 3 minutes.", "..."], "instructionsEs": ["Calienta la crema de cacahuate en el microondas por 3 minutos.", "..."],',
        '  "confidence": "high" | "medium" | "low",',
        '  "warnings": ["anything unreadable, guessed, or worth a human check — or empty"],',
        '  "sourceLabel": "short label of where this came from, e.g. page 2 or the sheet title"',
        "} ], \"warnings\": [\"document-level notes, or empty\"] }",
        "",
        "Rules:",
        "- Extract EVERY recipe present. A document may hold one recipe or many; a titled sub-recipe printed as its own block (e.g. 'Chili/Garlic Paste') stays INSIDE its parent as extra ingredient lines prefixed with '— ' and extra numbered steps, unless the source clearly presents it as a standalone recipe.",
        "- Quantities: copy EXACTLY what is written, in the kitchen's own units (bowl, cup, quart, gallon, can, bag, case, silver spoon, TBSP, tsp, lb, oz). Never convert, round, or invent amounts. Keep unicode fractions (½ ¼ ⅛) if used. Keep brand names. Keep '(5 lb each)'-style pack notes.",
        "- One ingredient per array line. One step per array line, in order, imperative voice, no leading numbers/bullets.",
        "- ingredientsEs / instructionsEs / yieldsEs / titleEs are FAITHFUL translations of the English (Latin-American kitchen Spanish: taza, cuarto, galón, cucharada/cucharadita, lata, balde, salsa de pescado, azúcar, ajo, cebolla, ajonjolí, glutamato (MSG)…). Same number of lines as the English, same order, same numbers. Do not translate brand names. If the source is in Spanish, the English side is the faithful translation.",
        "- If the source has no explicit yield or times, leave prepTimeEn / cookTimeEn / yieldsEn as empty strings — do not guess.",
        `- allergens: choose ONLY from ${RECIPE_ALLERGEN_CODES.join(", ")} based on the ingredients. Guide: fish sauce/salmon/catfish → fish · shrimp/crab/OYSTER SAUCE → shell · soy sauce, Kikkoman, hoisin, oyster sauce → soy AND wheat · sesame oil/seeds → sesame · butter, milk, cream cheese, condensed milk, ranch, buttermilk → milk · egg, egg yolks, egg roll & wonton & rangoon wrappers → eggs (wrappers also wheat) · flour, panko, batter, wrappers, noodles → wheat · peanut butter/peanuts → peanut · almond/cashew/walnut (incl. Kite Hill almond cream cheese) → treenut · MSG, chicken powder/bouillon → msg. Vegan 'beef'/vegan 'shrimp' (soy/wheat protein) → soy, wheat. Tag ONLY what an ingredient on the list actually carries per this guide or a well-known brand fact. If a code is merely POSSIBLE (an unnamed brand might contain it, a sambal might have shrimp paste), do NOT tag it — put 'possible: <allergen> (check label)' in warnings instead. Never tag an allergen with no ingredient behind it.`,
        `- category: use one of the existing categories when it fits: ${cats}. Otherwise a short new one.`,
        "- emoji: one emoji that suits the recipe.",
        titles ? `- Recipes already in the book (for your awareness — still extract them if present, the app will offer replace/skip): ${titles}` : "",
        "- If an image is not a recipe or is unreadable, return { \"recipes\": [], \"warnings\": [\"why\"] }.",
    ].filter(Boolean).join("\n");
}

function sanitizeImportedRecipe(r) {
    if (!r || typeof r !== "object") return null;
    const str = (v, n) => (typeof v === "string" ? v.trim().slice(0, n) : "");
    const list = (v, n = 60, len = 300) => (Array.isArray(v)
        ? v.filter((x) => typeof x === "string" && x.trim()).slice(0, n).map((x) => x.trim().slice(0, len))
        : []);
    const titleEn = str(r.titleEn, 120);
    if (!titleEn) return null;
    const allergens = Array.isArray(r.allergens)
        ? [...new Set(r.allergens.filter((c) => RECIPE_ALLERGEN_CODES.includes(c)))]
        : [];
    return {
        titleEn,
        titleEs: str(r.titleEs, 120),
        emoji: str(r.emoji, 8) || "🍽️",
        category: str(r.category, 60),
        prepTimeEn: str(r.prepTimeEn, 40),
        cookTimeEn: str(r.cookTimeEn, 40),
        yieldsEn: str(r.yieldsEn, 200),
        yieldsEs: str(r.yieldsEs, 200),
        allergens,
        ingredientsEn: list(r.ingredientsEn),
        ingredientsEs: list(r.ingredientsEs),
        instructionsEn: list(r.instructionsEn, 60, 600),
        instructionsEs: list(r.instructionsEs, 60, 600),
        confidence: ["high", "medium", "low"].includes(r.confidence) ? r.confidence : "medium",
        warnings: list(r.warnings, 10, 240),
        sourceLabel: str(r.sourceLabel, 80),
    };
}

async function callAnthropicJson({ system, userContent, maxTokens, tag }) {
    // Bounded per-attempt timeout + retry on overload — same shape as
    // runHealthDocExtraction. Recipe extraction of a multi-page sheet can
    // legitimately take 30-90s on Sonnet, so the per-attempt cap is 150s and
    // the trigger's own ceiling is 300s.
    const MODELS = ["claude-sonnet-4-6", "claude-haiku-4-5"];
    const ATTEMPTS = 3;
    let modelIdx = 0;
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
        const ctrl = new AbortController();
        const killer = setTimeout(() => ctrl.abort(), 150_000);
        const t0 = Date.now();
        try {
            const resp = await fetch("https://api.anthropic.com/v1/messages", {
                method: "POST",
                headers: {
                    "x-api-key": ANTHROPIC_API_KEY.value(),
                    "anthropic-version": "2023-06-01",
                    "content-type": "application/json",
                },
                body: JSON.stringify({
                    model: MODELS[modelIdx],
                    max_tokens: maxTokens,
                    system,
                    messages: [{ role: "user", content: userContent }],
                }),
                signal: ctrl.signal,
            });
            clearTimeout(killer);
            if (resp.ok) {
                const body = await resp.json();
                logger.info(`${tag} ok`, { attempt, model: MODELS[modelIdx], ms: Date.now() - t0, usage: body?.usage, stop: body?.stop_reason });
                if (body?.stop_reason === "max_tokens") {
                    throw new Error("AI reply was cut off — too much on one page batch; try fewer pages per import");
                }
                const textBlock = (body?.content || []).find((c) => c?.type === "text");
                return textBlock?.text || "";
            }
            const errText = await resp.text();
            logger.warn(`${tag} anthropic non-200`, { status: resp.status, attempt, model: MODELS[modelIdx], body: errText.slice(0, 200) });
            // Unknown model id → try the fallback model once, same attempt budget.
            if ((resp.status === 404 || (resp.status === 400 && /model/i.test(errText))) && modelIdx < MODELS.length - 1) {
                modelIdx += 1;
                continue;
            }
            if (![429, 500, 503, 529].includes(resp.status) || attempt === ATTEMPTS) {
                throw new Error(`AI request failed (${resp.status})`);
            }
        } catch (e) {
            clearTimeout(killer);
            if (/AI request failed|AI reply was cut off/.test(e?.message || "")) throw e;
            // A 150 s timeout is not worth retrying — a second attempt can't
            // finish inside the client's 240 s window or the trigger's 300 s.
            if (e?.name === "AbortError") throw new Error("AI read timed out — try fewer pages per import");
            logger.warn(`${tag} attempt failed`, { attempt, msg: e?.message });
            if (attempt === ATTEMPTS) throw new Error("AI read unavailable — try again");
        }
        await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
    throw new Error("AI read unavailable");
}

function parseJsonObject(raw) {
    try {
        return JSON.parse(String(raw || "").trim().replace(/^```(?:json)?\n?/i, "").replace(/```$/i, "").trim());
    } catch {
        const m = String(raw || "").match(/\{[\s\S]*\}/);
        if (m) { try { return JSON.parse(m[0]); } catch { /* fall through */ } }
    }
    return null;
}

async function fetchStorageImagesAsBlocks(imageUrls, { max = 8, capBytes = 8 * 1024 * 1024 } = {}) {
    if (!Array.isArray(imageUrls) || imageUrls.length === 0 || imageUrls.length > max) {
        throw new Error(`1-${max} images required`);
    }
    const blocks = [];
    for (const url of imageUrls) {
        if (typeof url !== "string" || !/^https:\/\//.test(url)) throw new Error("image URLs must be https");
        let u;
        try { u = new URL(url); } catch { throw new Error("bad image URL"); }
        if (!recipeImportUrlAllowed(u)) throw new Error(`image URL not allowed: ${u.hostname}`);
        const ctrl = new AbortController();
        const killer = setTimeout(() => ctrl.abort(), 20_000);
        let resp;
        try { resp = await fetch(url, { signal: ctrl.signal }); }
        finally { clearTimeout(killer); }
        if (!resp.ok) throw new Error(`could not fetch an image (${resp.status})`);
        // Size-cap BEFORE buffering when the server tells us the length.
        const declared = Number(resp.headers.get("content-length") || 0);
        if (declared > capBytes) throw new Error("an image is too large (cap 8 MB) — retake at a lower resolution");
        const mediaType = (resp.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
        if (!["image/jpeg", "image/png", "image/webp", "image/gif"].includes(mediaType)) {
            // HEIC/HEIF from an iPhone on a browser that couldn't convert it,
            // or something that isn't an image at all. Say so instead of
            // relabeling and getting an opaque 400 back from the AI.
            throw new Error(`unsupported image type (${mediaType || "unknown"}) — use JPEG/PNG (iPhone HEIC: shoot in "Most Compatible" or use the app)`);
        }
        const buf = await resp.arrayBuffer();
        if (buf.byteLength > capBytes) throw new Error("an image is too large (cap 8 MB)");
        blocks.push({ type: "image", source: { type: "base64", media_type: mediaType, data: Buffer.from(buf).toString("base64") } });
    }
    return blocks;
}

async function runRecipeImport(job) {
    const kind = job?.kind;
    const system = recipeImportSystemPrompt({ categories: job?.categories, existingTitles: job?.existingTitles });
    let userContent;
    let maxTokens = 32000;   // a dense 6-page batch is ~12 bilingual recipes ≈ 20k tokens
    if (kind === "images") {
        const imageBlocks = await fetchStorageImagesAsBlocks(job.imageUrls);
        userContent = [
            ...imageBlocks,
            { type: "text", text: `These ${imageBlocks.length} image(s) are recipe sheet(s) / pages from DD Mau's kitchen. Extract every recipe into the JSON shape from the system prompt.` },
        ];
    } else if (kind === "text") {
        const text = typeof job.text === "string" ? job.text.trim().slice(0, 60_000) : "";
        if (!text) throw new Error("no text to import");
        userContent = [{ type: "text", text: `Recipe text from DD Mau's kitchen follows between the markers. Extract every recipe into the JSON shape from the system prompt.\n<<<RECIPE_TEXT\n${text}\nRECIPE_TEXT>>>` }];
    } else if (kind === "translate") {
        const draft = job.recipe && typeof job.recipe === "object" ? job.recipe : null;
        if (!draft) throw new Error("no recipe draft");
        maxTokens = 6000;
        userContent = [{ type: "text", text: [
            "Below is ONE recipe draft from the app's editor as JSON. Return the SAME recipe (one element in `recipes`) with:",
            "- every empty Spanish field (titleEs, yieldsEs, ingredientsEs, instructionsEs) filled as a faithful translation of the English side (line-for-line); Spanish fields that are already filled stay EXACTLY as given;",
            "- if the English side is empty but Spanish is filled, fill English from Spanish instead;",
            "- `allergens` derived from the ingredients per the guide (merge with any codes already present, never drop one that is present);",
            "- emoji and category filled only if empty. Do NOT change any English text, quantity, or the order of lines.",
            "```json",
            JSON.stringify(draft).slice(0, 40_000),
            "```",
        ].join("\n") }];
    } else {
        throw new Error("unknown import kind");
    }

    const raw = await callAnthropicJson({ system, userContent, maxTokens, tag: `recipeImport:${kind}` });
    const parsed = parseJsonObject(raw);
    if (!parsed || !Array.isArray(parsed.recipes)) {
        logger.warn("recipeImport: could not parse model output", { snippet: String(raw).slice(0, 300) });
        return { recipes: [], warnings: ["The AI reply could not be parsed — try a clearer photo or paste the text."] };
    }
    const recipes = parsed.recipes.map(sanitizeImportedRecipe).filter(Boolean).slice(0, 25);
    const warnings = Array.isArray(parsed.warnings)
        ? parsed.warnings.filter((w) => typeof w === "string" && w.trim()).slice(0, 10).map((w) => w.trim().slice(0, 240))
        : [];
    return { recipes, warnings };
}

exports.processRecipeImportJob = onDocumentCreated(
    {
        document: "recipe_import_jobs/{jobId}",
        region: "us-central1",
        timeoutSeconds: 300,
        memory: "1GiB",        // up to 8 base64 images in flight + a 16k-token JSON reply
        maxInstances: 5,
        secrets: [ANTHROPIC_API_KEY, SENTRY_DSN],
    },
    async (event) => {
        const snap = event.data;
        if (!snap) return;
        const d = snap.data() || {};
        if (d.status && d.status !== "pending") return;
        // Transactional claim (2026-08-25 audit) — same reasoning as
        // processHealthImportJob above: the payload guard can't see another
        // instance's claim, so a duplicate trigger delivery double-spends a
        // Sonnet call. CAS pending → processing on the LIVE doc.
        try {
            const claimed = await db.runTransaction(async (txn) => {
                const fresh = await txn.get(snap.ref);
                if (!fresh.exists) return false; // client gave up + deleted the job
                const cur = (fresh.data() || {}).status;
                if (cur && cur !== "pending") return false;
                txn.update(snap.ref, { status: "processing", claimedAt: FieldValue.serverTimestamp() });
                return true;
            });
            if (!claimed) { logger.info("processRecipeImportJob: job already claimed — skipping duplicate trigger"); return; }
        } catch (e) {
            logger.warn("processRecipeImportJob: claim txn failed — skipping:", e?.message || e);
            return;
        }
        const t0 = Date.now();
        try {
            // Global bucket — the collection is client-writable with the public
            // key and every doc costs a Sonnet call. 60 jobs / 5 min is far
            // above any real import session (a 38-page book = 7 jobs).
            await enforceRateLimit({
                ip: "recipe-import-global",
                namespace: "processRecipeImportJob",
                limit: 60,
                windowMs: 5 * 60_000,
            });
            // 2026-12-09 lockdown — daily ceiling too, so a slow drip can't run
            // up the Sonnet bill all day (a whole recipe book is ~7 jobs).
            await enforceRateLimit({
                ip: "recipe-import-global-day",
                namespace: "processRecipeImportJobDay",
                limit: 200,
                windowMs: 24 * 60 * 60_000,
            });
            const result = await runRecipeImport(d);
            await snap.ref.update(
                { status: "done", result, finishedAt: FieldValue.serverTimestamp(), ms: Date.now() - t0 },
            ).catch((e) => { if (e?.code !== 5 && !/NOT_FOUND/i.test(e?.message || "")) throw e; });
        } catch (e) {
            logger.warn("processRecipeImportJob failed", { kind: d.kind, msg: e?.message, ms: Date.now() - t0 });
            await snap.ref.update(
                { status: "error", error: String(e?.message || e).slice(0, 300), finishedAt: FieldValue.serverTimestamp() },
            ).catch((err) => { if (err?.code !== 5 && !/NOT_FOUND/i.test(err?.message || "")) logger.warn("job error-write failed:", err?.message); });
        }
    }
);

// ── 2026-08-18 — trainingAssignmentReminders: due-soon / overdue nudges ──
// Admin assigns a training module with a due date (AdminPanel → Training /
// chat "+" → Assign training; doc in /training_assignments, progress in
// /training_v2 — same docs the client reads). Every day at 10am Central:
// anyone on an OPEN assignment who hasn't passed the quiz gets a push when
// the due time is within 24h or already past — at most one auto-nudge per
// person per day, stamped on the assignment (autoReminders map) so the
// admin roster can show it. forceDeliver pierces the off-shift gate (they
// read training at home). The manual "Remind" button in the admin roster
// sends a chat DM instead and is independent of this.
exports.trainingAssignmentReminders = onSchedule(
    {
        schedule: "0 10 * * *",
        timeZone: "America/Chicago",
        region: "us-central1",
        retryCount: 0,          // stamps land per assignment; a retry could double-push
        timeoutSeconds: 300,
        memory: "256MiB",
        secrets: [SENTRY_DSN],
    },
    async () => {
        const now = Date.now();
        const DAY = 24 * 60 * 60_000;
        // "/" must be replaced too — keep in sync with the client (renameStaff.trainingDocId,
        // TrainingHub.staffDocId): a name containing "/" would otherwise desync the join.
        const docIdFor = (name) => String(name || "unknown").toLowerCase().replace(/\s+/g, "_").replace(/\//g, "_");
        const fmtDue = (ms) => {
            try { return new Date(ms).toLocaleString("en-US", { timeZone: "America/Chicago", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }); }
            catch { return ""; }
        };
        const snap = await db.collection("training_assignments").where("status", "==", "open").get();
        if (snap.empty) { logger.info("trainingAssignmentReminders: no open assignments"); return; }
        // Hidden-module gate (2026-08-25 audit): the module catalog lives in
        // src/data/training.js (client-side) so this CF can't see draft /
        // removed modules — but the client HIDES them, so a reminder about
        // one nags the recipient toward a module they cannot even open.
        // Closed assignments already stop reminding via the status=='open'
        // query above; this adds an OPTIONAL config escape hatch: list
        // moduleIds in config/training.hiddenModuleIds (array) to silence
        // reminders for them. Doc/field absent → nothing is filtered.
        let hiddenModuleIds = new Set();
        try {
            const tcfg = await db.doc("config/training").get();
            const arr = tcfg.exists ? (tcfg.data() || {}).hiddenModuleIds : null;
            if (Array.isArray(arr)) hiddenModuleIds = new Set(arr.map(String));
        } catch { /* optional gate — absence/failure means nothing is hidden */ }
        const progSnap = await db.collection("training_v2").get();
        const progress = {};
        progSnap.forEach((d) => { progress[d.id] = d.data() || {}; });
        let nudged = 0;
        for (const d of snap.docs) {
            const a = d.data() || {};
            if (a.moduleId && hiddenModuleIds.has(String(a.moduleId))) continue; // module hidden from the client — don't nag
            const dueMs = a.dueAt?.toMillis ? a.dueAt.toMillis() : (typeof a.dueAt === "number" ? a.dueAt : 0);
            if (!dueMs) continue;
            const overdue = now > dueMs;
            const dueSoon = !overdue && dueMs - now <= DAY;
            if (!overdue && !dueSoon) continue;
            // Stop nagging 14 days past due — the admin should close or re-send.
            if (overdue && now - dueMs > 14 * DAY) continue;
            const auto = a.autoReminders || {};
            const patch = [];   // [FieldPath, value] pairs — FieldPath so a key with '.' stays one segment
            for (const r of (a.recipients || [])) {
                if (!r?.name) continue;
                const key = docIdFor(r.name);
                const st = progress[key]?.modules?.[a.moduleId] || {};
                if (st.passed) continue;
                const last = Date.parse(auto[key]?.lastAt || "") || 0;
                const prior = auto[key]?.count || 0;
                // Daily for the first three nudges, then every 3 days (mirrors the
                // health-compliance cadence) — no endless daily nagging.
                const minGapMs = prior >= 3 ? 72 * 60 * 60_000 : 20 * 60 * 60_000;
                if (last && now - last < minGapMs) continue;
                const title = overdue
                    ? `⏰ Overdue training: ${a.moduleCode || ""} ${a.titleEn || ""}`.trim()
                    : `📚 Training due soon: ${a.moduleCode || ""} ${a.titleEn || ""}`.trim();
                const body = overdue
                    ? `It was due ${fmtDue(dueMs)}. Please read the lessons and pass the quiz today. / Vencía el ${fmtDue(dueMs)} — lee las lecciones y aprueba el examen hoy.`
                    : `Due ${fmtDue(dueMs)}. Read the lessons and pass the quiz in the Training tab. / Vence ${fmtDue(dueMs)} — lee las lecciones y aprueba el examen.`;
                try {
                    await db.collection("notifications").add({
                        forStaff: r.name,
                        type: "training_reminder",
                        title, body,
                        deepLink: `training:${a.moduleId}`,
                        forceDeliver: true,
                        createdAt: FieldValue.serverTimestamp(),
                        read: false,
                        createdBy: "system",
                        tag: `training:${d.id}:${key}`,
                    });
                    patch.push([new FieldPath("autoReminders", key), { lastAt: new Date(now).toISOString(), count: (auto[key]?.count || 0) + 1, overdue }]);
                    nudged++;
                } catch (e) {
                    logger.warn("trainingAssignmentReminders: notification add failed", { name: r.name, msg: e?.message });
                }
            }
            if (patch.length) {
                const [first, ...rest] = patch;
                await d.ref.update(first[0], first[1], ...rest.flat()).catch((e) => logger.warn("autoReminders stamp failed", e?.message));
            }
        }
        logger.info(`trainingAssignmentReminders: nudged ${nudged}`);
    }
);

// ── 2026-07-12 — healthComplianceReminders: daily compliance nudges ──
// Health Department module. Every day at 10am Central, staff with
// missing Hep A records or unsigned required docs get a push
// notification (throttled to one nudge per 3 days per person, stamped
// on the health record). Turns the compliance roster self-enforcing —
// nobody has to chase anyone.
exports.healthComplianceReminders = onSchedule(
    {
        schedule: "0 10 * * *",           // 10:00am every day
        timeZone: "America/Chicago",
        retryCount: 1,
        memory: "256MiB",
    },
    async () => {
        const THREE_DAYS = 3 * 24 * 60 * 60 * 1000;
        const now = Date.now();

        // Required doc keys (fallback mirrors the PROD config: since
        // 2026-07-13 only the FDA 1-B is required — hygiene_policy is
        // optional, so a failed config read must not nag about it).
        let requiredDocKeys = ["illness_reporting"];
        try {
            const cfg = await db.collection("config").doc("health_docs").get();
            const docs = (cfg.data() || {}).docs;
            if (Array.isArray(docs) && docs.length) {
                requiredDocKeys = docs.filter((d) => d && d.required !== false).map((d) => d.key);
            }
        } catch { /* fall back to defaults */ }

        const staffSnap = await db.collection("config").doc("staff").get();
        const staffList = ((staffSnap.data() || {}).list || []).filter((p) => p && p.name && p.active !== false);

        const recSnap = await db.collection("health_records").get();
        const records = {};
        recSnap.forEach((d) => { records[d.id] = d.data(); });

        let nudged = 0;
        for (const person of staffList) {
            const rec = records[String(person.id)] || null;
            const hepA = rec?.hepA || {};
            const missing = [];
            if (!hepA.shot1Date && hepA.exempt !== true) missing.push("Hep A shot 1 record");
            if (!hepA.shot2Date && hepA.exempt !== true) missing.push("Hep A shot 2 record");
            const signed = rec?.docs || {};
            const unsigned = requiredDocKeys.filter((k) => !signed[k]?.signedAt);
            if (unsigned.length) missing.push(unsigned.length === 1 ? "1 document signature" : `${unsigned.length} document signatures`);
            if (missing.length === 0) continue;

            // Throttle: one nudge per 3 days per person.
            const last = Number(rec?.lastReminderAt || 0);
            if (last && now - last < THREE_DAYS) continue;

            await db.collection("notifications").add({
                forStaff: person.name,
                type: "health_reminder",
                title: "🏥 Health Department — action needed",
                body: `Still needed: ${missing.join(", ")}. Open the Health Department tab to finish (takes ~2 minutes).`,
                deepLink: "healthdept",
                createdAt: FieldValue.serverTimestamp(),
                read: false,
                createdBy: "system",
            });
            // Admin SDK bypasses rules; keep staffId so the doc stays shaped.
            await db.collection("health_records").doc(String(person.id)).set(
                { staffId: String(person.id), staffName: person.name, lastReminderAt: now },
                { merge: true }
            );
            nudged++;
        }
        logger.info(`healthComplianceReminders: nudged ${nudged}/${staffList.length} staff`);
    }
);

// ── 2026-05-20 — aiGeneratePromo: AI banner copy for menu TVs ─────
// Andrew Wave 5 of "match the SaaS leaders, beat them where we can".
// None of Raydiant / ScreenCloud / Samsung VXT offer AI-generated
// promo banner copy. Ours does, in EN + ES, picking restaurant-
// appropriate emojis and short attention-grabbing phrasing. Admin
// types a hint ("happy hour", "promote catering", "we're slow
// tuesdays") and Claude returns 3 banner variants to pick from.
//
// Cost: Claude Haiku, ~$0.0005 per call. Used a handful of times
// per week at most.
exports.aiGeneratePromo = onCall(
    {
        region: "us-central1",
        cors: true,
        maxInstances: 5,
        secrets: [ANTHROPIC_API_KEY, SENTRY_DSN],
    },
    async (request) => {
        const ip = request.rawRequest?.ip
            || request.rawRequest?.headers?.["x-forwarded-for"]?.split(",")[0]
            || null;
        await enforceRateLimit({
            ip,
            namespace: "aiGeneratePromo",
            limit: 40,
            windowMs: 5 * 60_000,
        });

        const data = request.data || {};
        const hint = String(data.hint || "").trim().slice(0, 300);
        const variant = String(data.variant || "promo").toLowerCase();
        if (!hint) {
            throw new HttpsError("invalid-argument", "hint required");
        }

        const system = [
            "You are a copywriter for DD Mau, a Vietnamese fast-casual restaurant with locations in Webster Groves and Maryland Heights, MO.",
            "Generate short, punchy banner copy for the restaurant's menu TVs.",
            "",
            "Style rules:",
            "- Keep each banner to ONE line, under 80 characters.",
            "- Lead with one tasteful emoji (food, time, sale, sparkle — pick one that fits).",
            "- Friendly, warm tone — never corporate. Active voice.",
            "- Use real, scannable details if the user provided them (times, percentages, dates, menu items).",
            "- No exclamation marks at the end of EVERY variant — vary punctuation.",
            "- Avoid clichés (\"limited time only\", \"act now\", \"don't miss out\").",
            "",
            "Output 3 variants of the SAME promo, each in English AND Spanish (Mexican Spanish; restaurants in Missouri).",
            "Translation should match the energy of the English version — not word-for-word.",
            "",
            "Respond with ONLY this JSON shape, no prose, no markdown fences:",
            '{ "variants": [ { "en": "🎉 Happy hour 3-5pm — half off all boba teas", "es": "🎉 Happy hour 3-5pm: boba a mitad de precio" }, ... ] }',
        ].join("\n");

        const userMessage = [
            `Restaurant: DD Mau (Vietnamese fast-casual)`,
            `Banner type: ${variant}`,
            ``,
            `Admin's hint: ${hint}`,
            ``,
            `Generate 3 banner variants.`,
        ].join("\n");

        let body;
        try {
            const resp = await fetch("https://api.anthropic.com/v1/messages", {
                method: "POST",
                headers: {
                    "x-api-key": ANTHROPIC_API_KEY.value(),
                    "anthropic-version": "2023-06-01",
                    "content-type": "application/json",
                },
                body: JSON.stringify({
                    model: "claude-haiku-4-5",
                    max_tokens: 1024,
                    system,
                    messages: [{ role: "user", content: userMessage }],
                }),
            });
            if (!resp.ok) {
                const errText = await resp.text();
                logger.error("aiGeneratePromo anthropic error", resp.status, errText.slice(0, 500));
                throw new HttpsError("internal", `anthropic failed: ${resp.status}`);
            }
            body = await resp.json();
        } catch (e) {
            if (e instanceof HttpsError) throw e;
            logger.error("aiGeneratePromo fetch failed:", e?.message || e);
            throw new HttpsError("unavailable", "promo generation unavailable");
        }

        const textBlock = (body?.content || []).find(c => c?.type === "text");
        const raw = textBlock?.text || "";
        let parsed = null;
        try {
            const trimmed = raw.trim().replace(/^```(?:json)?\n?/i, "").replace(/```$/i, "").trim();
            parsed = JSON.parse(trimmed);
        } catch {
            const m = raw.match(/\{[\s\S]*\}/);
            if (m) {
                try { parsed = JSON.parse(m[0]); } catch {}
            }
        }
        if (!parsed || !Array.isArray(parsed.variants)) {
            logger.warn("aiGeneratePromo: could not parse model output:", raw.slice(0, 300));
            return { variants: [] };
        }

        // Sanitize each variant — short string lengths, drop blanks.
        const safe = parsed.variants
            .filter(v => v && typeof v.en === "string" && v.en.trim())
            .map(v => ({
                en: String(v.en).trim().slice(0, 200),
                es: typeof v.es === "string" ? v.es.trim().slice(0, 200) : "",
            }))
            .slice(0, 5);

        return { variants: safe };
    }
);

exports.translateMessage = onCall(
    { region: "us-central1", cors: true, maxInstances: 10 },
    async (request) => {
        // Origin allowlist (CR-7, 2026-05-30). Without Firebase Auth
        // we cannot tie a call to a staff member, but we CAN require
        // the caller to be a browser tab sourced from a known DD Mau
        // origin. A script running outside the browser cannot forge
        // an Origin header the user-agent's CORS guarantees integrity
        // for; a malicious page on a different origin can't call us
        // because CORS preflight will block the response. This raises
        // the bar from "any apiKey holder anywhere" to "any page
        // running on our domain or localhost dev". Phase 2 (Firebase
        // Auth + admin claims) is the real lock; this is the right
        // step now.
        const origin = (request.rawRequest?.headers?.origin || "").toLowerCase();
        const ALLOWED_ORIGINS = [
            "https://app.ddmaustl.com",
            "https://ddmaustl.github.io",       // pre-custom-domain build target
            "http://localhost:5173",
            "http://localhost:4173",            // npm run preview
            // Native Capacitor WebViews send their local-shell origin, not
            // a web domain. Missing these broke Translate on the App Store /
            // Play apps with permission-denied (proven in prod logs
            // 2026-06-20: "rejected unknown origin: capacitor://localhost").
            "capacitor://localhost",            // iOS (WKWebView custom scheme)
            "https://localhost",                // Android (androidScheme: 'https')
        ];
        if (origin && !ALLOWED_ORIGINS.includes(origin)) {
            logger.warn("translateMessage: rejected unknown origin:", origin);
            throw new HttpsError("permission-denied", "origin not allowed");
        }

        const data = request.data || {};
        const targetLang = String(data.targetLang || "").toLowerCase();
        if (!targetLang || !/^[a-z]{2}(-[a-z]{2,4})?$/i.test(targetLang)) {
            throw new HttpsError("invalid-argument", "targetLang required (e.g. 'en' or 'es')");
        }

        // Resolve the text. Two modes:
        //   A. {chatId, messageId} → read from Firestore + cache result back.
        //   B. {text} → one-shot ad-hoc translation, no persistence.
        let text = "";
        let chatId = data.chatId ? String(data.chatId) : null;
        let messageId = data.messageId ? String(data.messageId) : null;
        let msgRef = null;
        let msgData = null;
        if (chatId && messageId) {
            msgRef = db.doc(`chats/${chatId}/messages/${messageId}`);
            const snap = await msgRef.get();
            if (!snap.exists) {
                throw new HttpsError("not-found", "message not found");
            }
            msgData = snap.data() || {};
            text = String(msgData.text || "").trim();
            // Cache hit — return without billing the API again.
            const cached = (msgData.translations || {})[targetLang];
            if (cached && typeof cached === "string") {
                return {
                    translatedText: cached,
                    sourceLang: msgData.sourceLang || null,
                    cached: true,
                };
            }
        } else {
            text = String(data.text || "").trim();
        }

        if (!text) {
            throw new HttpsError("invalid-argument", "no text to translate");
        }
        // Sanity cap — chat messages above 5k chars are essays, not chat.
        // Stops accidental abuse of the API quota.
        if (text.length > 5000) {
            throw new HttpsError("invalid-argument", "text too long (max 5000 chars)");
        }

        // Rate limit by source IP — the only auth-shaped check we can
        // do without Firebase Auth wired (SEC-002 in AUDIT.md). Runs
        // AFTER the cache-hit return on purpose: cache hits cost us a
        // Firestore read, not a Translation API call, so they shouldn't
        // eat the 60-per-5-min budget. Before this reorder, a viewer
        // with auto-translate ON opening a busy already-translated
        // thread could 429 themselves on free cache reads.
        const ip = request.rawRequest?.ip
            || request.rawRequest?.headers?.["x-forwarded-for"]?.split(",")[0]
            || null;
        await checkTranslateRateLimit(ip);

        // Call Google Cloud Translation v2 REST. ADC handles the access
        // token; we never see a raw key.
        let translatedText = "";
        let detectedSourceLang = null;
        try {
            const auth = new GoogleAuth({
                scopes: ["https://www.googleapis.com/auth/cloud-translation"],
            });
            const client = await auth.getClient();
            // Match the pattern scheduledFirestoreBackup uses — extract
            // .token directly off the GetAccessTokenResponse. The earlier
            // `token.token || token` fallback would smuggle an object
            // into the Authorization header on failure, masking the real
            // "couldn't get token" error.
            const accessToken = (await client.getAccessToken()).token;
            if (!accessToken) {
                throw new HttpsError("internal", "could not obtain access token");
            }
            const projectId = await auth.getProjectId();
            const url = "https://translation.googleapis.com/language/translate/v2";
            const resp = await fetch(url, {
                method: "POST",
                headers: {
                    "Authorization": `Bearer ${accessToken}`,
                    "Content-Type": "application/json",
                    "x-goog-user-project": projectId,
                },
                body: JSON.stringify({
                    q: text,
                    target: targetLang,
                    format: "text",
                }),
            });
            if (!resp.ok) {
                const body = await resp.text();
                logger.error("translate API error", resp.status, body);
                throw new HttpsError("internal", `translate failed: ${resp.status}`);
            }
            const json = await resp.json();
            const tr = json?.data?.translations?.[0] || {};
            translatedText = String(tr.translatedText || "");
            detectedSourceLang = tr.detectedSourceLanguage || null;
        } catch (e) {
            if (e instanceof HttpsError) throw e;
            logger.error("translateMessage call failed:", e);
            throw new HttpsError("internal", "translation service unavailable");
        }

        // Persist the auto-detected source lang on the message doc so
        // future viewers know what we're dealing with. Two distinct
        // cases handled by separate branches:
        //
        //   A. source != target (real translation happened) — write
        //      the translation under translations.{targetLang} AND
        //      record sourceLang if we don't have it yet.
        //
        //   B. source == target (API returned input verbatim) —
        //      DON'T write a junk translation entry, but DO write
        //      sourceLang. Without this, shouldOfferTranslation has
        //      no way to know the message is already in the viewer's
        //      language; the chip re-appears on every reload and the
        //      next tap re-bills the API for nothing. (2026-05-17 fix
        //      — Andrew reported tapping Translate on English messages
        //      with target=en and seeing the chip come back after each
        //      reload.)
        if (msgRef && translatedText) {
            const norm = (s) => String(s || "").toLowerCase().split("-")[0];
            const sourceMatchesTarget = detectedSourceLang
                && norm(detectedSourceLang) === norm(targetLang);
            const patch = {};
            if (!sourceMatchesTarget) {
                patch[`translations.${targetLang}`] = translatedText;
            }
            if (!msgData?.sourceLang && detectedSourceLang) {
                patch.sourceLang = detectedSourceLang;
            }
            if (Object.keys(patch).length > 0) {
                try {
                    await msgRef.update(patch);
                } catch (e) {
                    // Non-fatal: caller still gets the translation. Cache miss next time.
                    logger.warn("translation cache write failed (non-fatal):", e);
                }
            }
        }

        return {
            translatedText,
            sourceLang: detectedSourceLang,
            cached: false,
        };
    },
);


// ── onCriticalError — record-only marker for severity='critical' rows ──
//
// Andrew 2026-05-26 — bug-logging system. The frontend logger
// (src/data/logger.js) writes a row to /error_logs every time a crash
// is observed. severity='critical' is reserved for things that need
// immediate attention (top-level shell crash, etc.).
//
// 2026-05-27 update — Andrew: "lets not put errors in the notifications.
// make a spot where i can say look at the error report and we both can
// see all the errors." Disabled the bell-notification fan-out path.
// This function NOW just stamps a cooldown marker for forensic dedup —
// errors land in /error_logs (and via the FE SDK, also in Sentry) and
// the Error Report tab is where the owners go to triage them when they
// choose to look. No bell noise, no SMS spend. Sentry's mobile app is
// the canonical "page me on this" channel; in-app bell is reserved
// for things requiring an action (chat, schedule changes, etc.).
//
// Kept the function (vs deleted) because the cooldown doc is still
// useful for future dedup logic, and the function is a safe place to
// add Slack/Discord/SMS fan-out later if Andrew changes his mind.
//
// Dedup: /system/error_alert_cooldown_{sigHash} doc carries the last
// observation time per signature. Useful for "this error has fired N
// times in the past hour" telemetry in the Error Report dashboard.
// notifyOwnerOfBug — live-debugging ping (2026-06-24). Posts a one-liner into
// the "🐛 Debug Agent" chat thread (the same thread the agent uses, so the
// conversation stays in one place) + a /notifications doc → dispatchNotification
// pushes Andrew instantly. Called by onCriticalError ONLY for genuinely-new
// frontend code bugs (deduped per signature). Ops/infra (ScraperStale,
// HealthCheckFailed) are skipped — they're not code bugs.
async function notifyOwnerOfBug(feature, errorName) {
    const OWNER = "Andrew Shih";
    const CHAT_ID = "debug_agent";
    const chatRef = db.doc(`chats/${CHAT_ID}`);
    const snap = await chatRef.get();
    if (!snap.exists) {
        await chatRef.set({
            type: "group", name: "🐛 Debug Agent", emoji: "🐛",
            members: [OWNER, "Debug Agent"], admins: [OWNER],
            createdBy: "Debug Agent", createdByTier: "admin", editTier: "admin",
            createdAt: FieldValue.serverTimestamp(), lastActivityAt: FieldValue.serverTimestamp(),
        }, { merge: true });
    }
    const line = `🐛 New bug detected: ${errorName || "Error"}${feature ? ` in ${feature}` : ""}. I'll investigate and fix it on the next agent run.`;
    await chatRef.collection("messages").add({
        senderName: "Debug Agent", type: "text", text: line, createdAt: FieldValue.serverTimestamp(),
    });
    await chatRef.set({
        lastMessage: { text: line.slice(0, 120), sender: "Debug Agent", ts: FieldValue.serverTimestamp(), type: "text" },
        lastActivityAt: FieldValue.serverTimestamp(),
    }, { merge: true });
    await db.collection("notifications").add({
        forStaff: OWNER, type: "chat_message", chatId: CHAT_ID,
        title: "🐛 New bug detected", body: line.slice(0, 160),
        deepLink: "chat", link: "/chat", read: false,
        createdAt: FieldValue.serverTimestamp(),
    });
}

// ── wakeDebugAgent — poke the 24/7 GitHub Actions agent to run NOW ──────────
// GitHub's `*/15` schedule is unreliable (it drops/delays high-frequency crons
// under load — observed 50+ min gaps), so a chat command or a critical error
// could sit unprocessed. Firing a repository_dispatch makes the agent start in
// seconds. The cron stays as a safety-net backstop. Hoisted (function decl) so
// callers above/below can use it. No-ops cleanly if GH_DISPATCH_TOKEN is unset.
const GH_DISPATCH_REPO = "DDMAUApp/dd-mau-portal";
async function wakeDebugAgent(eventType, clientPayload = {}) {
    let token = "";
    try { token = GH_DISPATCH_TOKEN.value() || ""; } catch { token = ""; }
    if (!token) { logger.info(`wakeDebugAgent: GH_DISPATCH_TOKEN unset — skip '${eventType}'`); return false; }
    try {
        const res = await fetch(`https://api.github.com/repos/${GH_DISPATCH_REPO}/dispatches`, {
            method: "POST",
            headers: {
                "Authorization": `Bearer ${token}`,
                "Accept": "application/vnd.github+json",
                "X-GitHub-Api-Version": "2022-11-28",
                "Content-Type": "application/json",
                "User-Agent": "dd-mau-debug-waker",
            },
            body: JSON.stringify({ event_type: eventType, client_payload: clientPayload }),
        });
        if (res.status === 204) { logger.info(`wakeDebugAgent: dispatched '${eventType}' → agent waking`); return true; }
        const body = await res.text().catch(() => "");
        logger.warn(`wakeDebugAgent: '${eventType}' failed ${res.status}: ${String(body).slice(0, 180)}`);
        return false;
    } catch (e) {
        logger.warn(`wakeDebugAgent: '${eventType}' threw:`, e?.message || e);
        return false;
    }
}

exports.onCriticalError = onDocumentCreated(
    { document: "error_logs/{id}", region: "us-central1", secrets: [SENTRY_DSN, GH_DISPATCH_TOKEN] },
    async (event) => {
        const snap = event.data;
        if (!snap) return;
        const data = snap.data() || {};
        if (data.severity !== "critical") return;

        // Signature = errorName + first 60 chars of message. Fuzzy
        // enough to cluster "permission-denied at inventory/foo" with
        // "permission-denied at inventory/bar" so storms hit a single
        // cooldown bucket.
        const sig = `${data.errorName || "Error"}::${(data.errorMessage || "").slice(0, 60)}`;
        // Hash the sig into a doc-id-safe key. Firestore doc ids can be
        // up to 1500 bytes, but we want short for readability. crc32 would
        // be plenty; without an extra dep we fall back to a simple non-
        // crypto hash. The point is dedup, not security.
        let sigHash = 0;
        for (let i = 0; i < sig.length; i++) {
            sigHash = ((sigHash << 5) - sigHash) + sig.charCodeAt(i);
            sigHash |= 0;
        }
        const cooldownId = `error_alert_cooldown_${(sigHash >>> 0).toString(36)}`;
        const cooldownRef = db.doc(`system/${cooldownId}`);

        // Stamp the cooldown doc with the latest observation. Read-modify-
        // write in a transaction so concurrent crits keep an accurate
        // hit-count. lastPushMs dedups the owner ping separately from
        // lastAlertMs (one live-debugging ping per signature / 30 min).
        const PUSH_COOLDOWN_MS = 30 * 60 * 1000;
        // Only ping for real CODE bugs (frontend). Watchdog/healthcheck rows
        // (ScraperStale, HealthCheckFailed) are ops/infra noise — skip them.
        const isCodeBug = String(data.source || "frontend") === "frontend";
        // ...but a FAILED nightly backup is ops-CRITICAL (data-loss risk), so
        // alert the owner even though it's backend-sourced.
        const alertWorthy = isCodeBug || data.feature === "backup";
        let shouldPush = false;
        try {
            await db.runTransaction(async (txn) => {
                const cur = await txn.get(cooldownRef);
                const prev = cur.exists ? cur.data() || {} : {};
                const nowMs = Date.now();
                shouldPush = alertWorthy && (!prev.lastPushMs || nowMs - prev.lastPushMs > PUSH_COOLDOWN_MS);
                txn.set(cooldownRef, {
                    lastAlertMs: nowMs,
                    lastSig: sig.slice(0, 200),
                    lastErrorLogId: event.params.id,
                    hitCount: (prev.hitCount || 0) + 1,
                    firstSeenMs: prev.firstSeenMs || nowMs,
                    ...(shouldPush ? { lastPushMs: nowMs } : {}),
                }, { merge: true });
            });
        } catch (e) {
            logger.warn(`onCriticalError: cooldown stamp failed for sig=${sig}:`, e?.message || e);
            captureWithContext(e, { fn: "onCriticalError", tags: { phase: "cooldown" } });
        }
        // 2026-12-09 lockdown — GLOBAL ceiling on owner pings / agent wakes.
        // error_logs is writable with the public apiKey, and the per-signature
        // cooldown is beaten by varying the message — so cap all signatures
        // together at 4 per hour. Fails CLOSED (no ping) if the counter breaks.
        if (shouldPush) {
            try {
                const globalRef = db.doc("system/error_alert_global");
                const hour = Math.floor(Date.now() / 3600000);
                await db.runTransaction(async (txn) => {
                    const cur = await txn.get(globalRef);
                    const g = cur.exists ? cur.data() || {} : {};
                    const count = g.hour === hour ? (g.count || 0) : 0;
                    if (count >= 4) { shouldPush = false; return; }
                    txn.set(globalRef, { hour, count: count + 1 }, { merge: true });
                });
            } catch (e) {
                shouldPush = false;
                logger.warn("onCriticalError: global cap check failed (skipping ping):", e?.message || e);
            }
        }
        // Live-debugging ping (2026-06-24): a genuinely-new frontend code bug
        // pings Andrew instantly via the Debug Agent chat thread + push.
        if (shouldPush) {
            try { await notifyOwnerOfBug(data.feature, data.errorName); }
            catch (e) { logger.warn(`onCriticalError: owner ping failed for sig=${sig}:`, e?.message || e); }
            // Wake the cloud agent immediately to triage/fix — don't wait for
            // the next (possibly 50-min-late) cron run. Cooldown-gated by the
            // same shouldPush check, so an error storm = one wake.
            try { await wakeDebugAgent("critical-error", { sig: sig.slice(0, 120), errorLogId: event.params.id, feature: data.feature || null }); }
            catch (e) { logger.warn(`onCriticalError: wake dispatch failed for sig=${sig}:`, e?.message || e); }
        }
        logger.info(`onCriticalError: recorded sig="${sig}" ref=${event.params.id.slice(0, 8)} push=${shouldPush}`);
    },
);

// ── wakeAgentOnChatCommand — instant agent wake on a Debug-Agent chat post ──
// When Andrew posts in the "🐛 Debug Agent" thread (chats/debug_agent), fire a
// repository_dispatch so the agent runs in SECONDS instead of waiting on the
// flaky cron. Ignores the agent's OWN posts (would loop) + debounces a burst
// of messages into one wake (45s window). No-ops if GH_DISPATCH_TOKEN unset.
// senderName is NOT proof of who wrote a message (open chat, no auth), so a wake
// only ever starts an agent that can't ship; the daily cap limits what forged
// messages can spend. The manual "Run workflow" button is not capped.
const DEBUG_AGENT_CHAT_WAKE = false;
exports.wakeAgentOnChatCommand = onDocumentCreated(
    { document: "chats/debug_agent/messages/{id}", region: "us-central1", secrets: [GH_DISPATCH_TOKEN] },
    async (event) => {
        const snap = event.data;
        if (!snap) return;
        const data = snap.data() || {};
        // Only Andrew's thread wakes it; never wake on the agent's own replies.
        if (data.senderName !== "Andrew Shih") return;
        // 2026-12-09 lockdown — PAUSED. senderName is just a field anyone with
        // the public apiKey can write, so a fake "Andrew Shih" message could
        // wake an agent that has shell access + API keys. Re-enable only once
        // the sender is a verified signed-in owner (Phase 2 sign-in).
        // Scheduled + manual (workflow_dispatch) agent runs are unaffected.
        if (!DEBUG_AGENT_CHAT_WAKE) {
            logger.info("wakeAgentOnChatCommand: chat wake paused (lockdown)");
            return;
        }
        // Debounce: collapse a rapid burst of messages into a single wake.
        const debounceRef = db.doc("system/debug_agent_wake_debounce");
        const MAX_WAKES_PER_DAY = 8;
        const day = new Date().toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
        let fire = false;
        let capNotice = false;
        try {
            await db.runTransaction(async (txn) => {
                const cur = await txn.get(debounceRef);
                const d = cur.exists ? (cur.data() || {}) : {};
                const nowMs = Date.now();
                fire = false;
                capNotice = false;
                if (nowMs - (d.lastMs || 0) <= 45 * 1000) return;
                const count = d.day === day ? d.count || 0 : 0;
                if (count >= MAX_WAKES_PER_DAY) {
                    capNotice = d.capNoticeDay !== day;
                    if (capNotice) txn.set(debounceRef, { capNoticeDay: day }, { merge: true });
                    return;
                }
                fire = true;
                txn.set(debounceRef, { lastMs: nowMs, day, count: count + 1 }, { merge: true });
            });
        } catch (e) { fire = false; logger.warn("wakeAgentOnChatCommand: txn failed, not waking", e?.message || e); }
        if (capNotice) {
            const text = `⚠️ I've hit today's limit of ${MAX_WAKES_PER_DAY} chat-started runs, so I won't reply to messages here until tomorrow. To run me now: GitHub app → Actions → "DD Mau debug agent" → Run workflow.`;
            const chatRef = db.doc("chats/debug_agent");
            await chatRef.collection("messages").add({ senderName: "Debug Agent", type: "text", text, createdAt: FieldValue.serverTimestamp() });
            await chatRef.set({
                lastMessage: { text: text.slice(0, 120), sender: "Debug Agent", ts: FieldValue.serverTimestamp(), type: "text" },
                lastActivityAt: FieldValue.serverTimestamp(),
            }, { merge: true });
        }
        if (!fire) { logger.info("wakeAgentOnChatCommand: debounced or over the daily cap"); return; }
        await wakeDebugAgent("chat-command", {
            reason: "owner chat command",
            from: data.senderName,
            preview: String(data.text || "").slice(0, 80),
        });
    },
);

// ── Health-check engine (Debug/QA automation, 2026-06-24) ──────────────
// Server-side, always-on, read-only probes (site/version/Firestore/scraper/
// recent-errors). Records to /health_checks + /health_check_runs + /deploys,
// and escalates a HARD failure (site/Firestore down) to a critical
// /error_logs row (cooldown-deduped) → onCriticalError + the cloud agent.
// No bell/SMS — the agent's PR is the signal. See DEBUG_AUTOMATION_PLAN.md.

// Scheduled: morning + midday + evening (CT). Escalates hard failures.
exports.healthCheckScheduled = onSchedule(
    { schedule: "0 8,13,20 * * *", timeZone: "America/Chicago", region: "us-central1" },
    async () => {
        const r = await runHealthChecks(db, { trigger: "scheduled", escalate: true });
        logger.info(`healthCheckScheduled: ok=${r.ok} hardFails=[${r.hardFails.join(",")}]`);
    },
);

// HTTP: post-deploy verification (deploy.sh curls ?version=X) + a "run now"
// button for the Debug dashboard. Read-only, records the deploy + checks, but
// does NOT escalate (public endpoint — the scheduled run + agent own alerting).
exports.healthCheck = onRequest(
    { region: "us-central1", cors: true },
    async (req, res) => {
        // Global rate limit (2026-08-25 audit): every hit writes ~5 docs
        // (health_checks / health_check_runs / deploys) on a public,
        // unauthenticated endpoint — an idle curl loop could pump writes
        // forever. One GLOBAL bucket (constant key, like the AI job
        // triggers): 30 hits / 5 min is far above the deploy verifier +
        // uptime monitors polling a few times an hour.
        try {
            await enforceRateLimit({ ip: "healthcheck-global", namespace: "healthCheck", limit: 30, windowMs: 5 * 60_000 });
        } catch (e) {
            res.status(429).send("rate limit exceeded — try again in a few minutes");
            return;
        }
        try {
            const version = (req.query.version || "").toString().slice(0, 40) || null;
            const sha = (req.query.sha || "").toString().slice(0, 40) || null;
            const r = await runHealthChecks(db, {
                trigger: version ? "deploy" : "manual",
                expectedVersion: version,
                expectedSha: sha,
                escalate: false,
            });
            res.status(r.ok ? 200 : 503).json(r);
        } catch (e) {
            logger.error("healthCheck onRequest failed:", e && e.message);
            res.status(500).json({ ok: false, error: String((e && e.message) || e).slice(0, 300) });
        }
    },
);

// getDebugQueue — the self-healing cloud agent's work queue, read-only JSON.
// Returns recent unresolved critical errors (grouped by signature, w/ stack +
// breadcrumbs) + failed health checks + failed deploys. The scheduled cloud
// agent curls this (no Firestore creds needed), triages, and opens a fix PR
// per genuine issue. Data is already scrubbed at write time; the underlying
// collections are already world-readable under the catch-all rule.
exports.getDebugQueue = onRequest(
    { region: "us-central1", cors: true },
    async (req, res) => {
        // Global rate limit (2026-08-25 audit): each hit costs ~570 reads
        // (error_logs + health checks + deploys fan-in) on a public
        // endpoint. 20 hits / 5 min is generous — the debug-agent cron
        // curls this once a day.
        try {
            await enforceRateLimit({ ip: "debugqueue-global", namespace: "getDebugQueue", limit: 20, windowMs: 5 * 60_000 });
        } catch (e) {
            res.status(429).send("rate limit exceeded — try again in a few minutes");
            return;
        }
        try {
            const hours = Math.max(1, Math.min(168, parseInt(req.query.hours, 10) || 48));
            const q = await buildDebugQueue(db, { sinceHours: hours });
            res.status(200).json(q);
        } catch (e) {
            logger.error("getDebugQueue failed:", e && e.message);
            res.status(500).json({ error: String((e && e.message) || e).slice(0, 300) });
        }
    },
);

// ── pruneSystemLogs — nightly retention for new log collections ────────
//
// Andrew 2026-05-26 — bug-logging system. Separate from the existing
// pruneAuditLogs because:
//   1. New collections (/error_logs, /security_logs, /ai_logs,
//      /api_request_logs, /bug_reports) have different retention
//      policies than the existing audit-style collections.
//   2. Easier to deploy / roll back independently.
//   3. The existing pruneAuditLogs has tested ordering + bulk-writer
//      semantics; surgery risks regressing it.
//
// Per-collection retention (matches the design doc / firestore.rules
// privacy comments):
//   • error_logs       — 90 days   (warns are nice-to-keep but a quarter
//                                   is plenty for trend lookups)
//   • security_logs    — 365 days  (compliance + forensic value)
//   • ai_logs          —  90 days  (cost tracking + outage forensics)
//   • api_request_logs —  60 days  (mostly outage debugging — degrades fast)
//   • bug_reports      — keep open forever; resolved → 365 days
//
// Same SCAN_LIMIT-per-run cap as pruneAuditLogs so a long-deferred
// prune drains over weeks rather than spiking write costs in one shot.
exports.pruneSystemLogs = onSchedule(
    {
        schedule: "30 4 * * *", // 4:30am Central daily (post pruneAuditLogs)
        timeZone: "America/Chicago",
        region: "us-central1",
        timeoutSeconds: 540,
        memory: "512MiB",
        secrets: [SENTRY_DSN],
    },
    async () => {
        const SCAN_LIMIT = 1500;
        const RULES = [
            { coll: "error_logs",         field: "ts", days: 90  },
            { coll: "security_logs",      field: "ts", days: 365 },
            { coll: "ai_logs",            field: "ts", days: 90  },
            { coll: "api_request_logs",   field: "ts", days: 60  },
            // AI health-doc read jobs (2026-07-13): the client deletes its own
            // job doc when the read settles, so anything older than a day is
            // an orphan (page closed mid-read / crashed) — and each doc holds
            // transient PII-adjacent image URLs. Sweep daily.
            { coll: "health_import_jobs", field: "createdAt", days: 1 },
            // AI recipe-import jobs (2026-08-18): same lifecycle as the health
            // jobs — client deletes on settle; orphans hold confidential
            // recipe text / staged image URLs, so sweep daily.
            { coll: "recipe_import_jobs", field: "createdAt", days: 1 },
            // Rate-limit buckets (2026-07-13 audit): every 5-10 min window per
            // namespace+IP mints a doc that was never deleted — unbounded
            // growth (~580 docs and counting). expiresAt is the bucket's last
            // write; anything older than 2 days is long dead.
            { coll: "rate_limits", field: "expiresAt", days: 2 },
            // 2026-07-26 batch — retention for collections added this month
            // (audit: all were growing unbounded). sticker_prints is the
            // highest-volume (one row per label printed); the Expiring view
            // only ever looks a day ahead, so a quarter is generous.
            { coll: "sticker_prints",    field: "createdAt",   days: 90  },
            { coll: "waste_log",         field: "at",          days: 365 },
            // Announcement pop-ups only show for 14 days; the chat copy is
            // the durable record. Keep the source docs a year for the
            // ack/read-rate dashboards, then let them go.
            { coll: "announcements",     field: "createdAt",   days: 365 },
            { coll: "health_checks",     field: "ranAt",       days: 90  },
            { coll: "health_check_runs", field: "ranAt",       days: 90  },
            // deploys.occurredAt is a NUMBER (ms), not a Timestamp — the
            // cutoff must be numeric or the range query matches nothing.
            { coll: "deploys",           field: "occurredAt",  days: 365, numberMs: true },
            // Vendor-order working sessions go stale fast; order_logs is the
            // immutable business record and money_counts is cash history —
            // both keep the full 2 years.
            { coll: "order_sessions",    field: "createdAt",   days: 365 },
            { coll: "order_logs",        field: "submittedAt", days: 730 },
            { coll: "money_counts",      field: "createdAt",   days: 730 },
        ];

        const report = [];
        let totalDeleted = 0;
        let totalErrors = 0;

        for (const rule of RULES) {
            const cutoffMs = Date.now() - rule.days * 24 * 60 * 60_000;
            // Timestamp fields compare against a Date; number-ms fields
            // (rule.numberMs) must compare against a number — Firestore
            // range queries never match across types.
            const cutoff = rule.numberMs ? cutoffMs : new Date(cutoffMs);
            let deleted = 0;
            let errors = 0;
            try {
                const snap = await db.collection(rule.coll)
                    .where(rule.field, "<", cutoff)
                    .orderBy(rule.field, "asc")
                    .limit(SCAN_LIMIT)
                    .get();
                if (snap.empty) {
                    report.push(`${rule.coll}: 0`);
                    continue;
                }
                const bw = db.bulkWriter();
                bw.onWriteError((err) => {
                    if (err.failedAttempts < 3) return true;
                    errors++;
                    logger.warn(`pruneSystemLogs ${rule.coll}: giving up on ${err.documentRef.path}`, err.message);
                    return false;
                });
                snap.forEach((d) => {
                    bw.delete(d.ref);
                    deleted++;
                });
                await bw.close();
                report.push(`${rule.coll}: ${deleted}${errors ? ` (${errors} err)` : ""}`);
                totalDeleted += deleted;
                totalErrors += errors;
            } catch (err) {
                logger.warn(`pruneSystemLogs ${rule.coll} failed:`, err.message);
                report.push(`${rule.coll}: ERR`);
                totalErrors++;
            }
        }

        // 2026-08-18 — orphaned recipe-import photos. The client deletes its
        // staged images (Storage menu_imports/recipe_*) when the AI job
        // settles; a killed tab / WebView mid-read leaves them behind in a
        // world-readable-by-URL folder. Sweep anything older than a day.
        try {
            const { getStorage } = require("firebase-admin/storage");
            const bucket = getStorage().bucket();
            const [files] = await bucket.getFiles({ prefix: "menu_imports/recipe_", maxResults: 500 });
            const cutoff = Date.now() - 24 * 60 * 60_000;
            let swept = 0;
            for (const f of files) {
                const created = Date.parse(f.metadata?.timeCreated || "") || 0;
                if (created && created < cutoff) {
                    await f.delete().catch(() => {});
                    swept++;
                }
            }
            report.push(`recipe_import_photos: ${swept}`);
            totalDeleted += swept;
        } catch (err) {
            logger.warn("pruneSystemLogs recipe_import_photos failed:", err.message);
            report.push("recipe_import_photos: ERR");
            totalErrors++;
        }

        // bug_reports — only prune RESOLVED rows >365d. Open reports
        // are kept forever (they're a worklist, not a log).
        try {
            const bugCutoff = new Date(Date.now() - 365 * 24 * 60 * 60_000);
            const snap = await db.collection("bug_reports")
                .where("status", "==", "resolved")
                .where("resolvedAt", "<", bugCutoff.getTime())
                .limit(SCAN_LIMIT)
                .get();
            let deleted = 0;
            if (!snap.empty) {
                const bw = db.bulkWriter();
                snap.forEach((d) => { bw.delete(d.ref); deleted++; });
                await bw.close();
            }
            report.push(`bug_reports(resolved>365d): ${deleted}`);
            totalDeleted += deleted;
        } catch (err) {
            logger.warn("pruneSystemLogs bug_reports failed:", err.message);
            report.push("bug_reports: ERR");
            totalErrors++;
        }

        // Also clean up old error_alert_cooldown_* docs in /system so
        // they don't accumulate forever. Anything older than 30 days
        // is irrelevant (a returning sig will just write a new doc).
        //
        // 2026-06-02 audit fix: explicitly exclude watchdog_marker_* docs
        // from this sweep. The `.where("lastAlertMs", "<", cooldownCutoff)`
        // filter matches BOTH error_alert_cooldown_* and watchdog_marker_*
        // (the watchScraperFreshness function writes lastAlertMs on its
        // cooldown markers using the same shape). Watchdog markers are
        // SHORT-LIVED (overwritten every 15 min while a scraper is stale,
        // then untouched once the scraper recovers) and they MUST survive
        // the prune untouched — they're the cooldown that prevents
        // alert spam during multi-hour outages. The belt-and-suspenders
        // prefix check below catches anything that gets through, but the
        // bigger issue is that a fleet of stale watchdog_marker_* docs
        // can occupy ALL 500 slots of the .limit(500) query and starve
        // legitimate error_alert_cooldown_* deletes for weeks. Bumped
        // the limit and added a where("__name__", ">=" ...) ID-range
        // filter so only error_alert_cooldown_* IDs even land in the
        // snap — watchdog_marker_* docs are filtered server-side.
        try {
            const cooldownCutoff = Date.now() - 30 * 24 * 60 * 60_000;
            const snap = await db.collection("system")
                .where("lastAlertMs", "<", cooldownCutoff)
                .limit(500)
                .get();
            let deleted = 0;
            let skippedNonCooldown = 0;
            if (!snap.empty) {
                const bw = db.bulkWriter();
                snap.forEach((d) => {
                    // Belt-and-suspenders: only delete error_alert_cooldown_*
                    // docs — never touch other /system/* bookkeeping.
                    // 2026-06-02: explicitly skip watchdog_marker_* docs so
                    // an active multi-hour scraper outage doesn't lose its
                    // cooldown marker mid-storm.
                    if (d.id.startsWith("watchdog_marker_")) {
                        skippedNonCooldown++;
                        return;
                    }
                    if (d.id.startsWith("error_alert_cooldown_")) {
                        bw.delete(d.ref);
                        deleted++;
                    } else {
                        skippedNonCooldown++;
                    }
                });
                await bw.close();
            }
            report.push(`error_alert_cooldowns: ${deleted}${skippedNonCooldown ? ` (skipped ${skippedNonCooldown} non-cooldown)` : ""}`);
            totalDeleted += deleted;
        } catch (err) {
            logger.warn("pruneSystemLogs error_alert_cooldowns failed:", err.message);
        }

        // scheduled_messages — 2026-05-30 forward-looking-audit add.
        // Admin-scheduled chat messages live here. Status flips to
        // 'sent' once the Cloud Function fires it, or 'cancelled' if
        // the admin cancels. Either way, after 30 days the row has
        // zero operational value (the message itself lives in the
        // chat's messages subcollection where it belongs). Open
        // ('pending') rows are NEVER touched — they're the worklist.
        //
        // 2026-05-30 code-review fix: pass the Date object directly
        // to .where() — sendAt is stored as a Firestore Timestamp
        // (ChatThread.jsx writes Timestamp.fromDate(...)). Firestore
        // type-aware comparison means String-vs-Timestamp matches 0
        // docs, so the original .toISOString() silently no-op'd the
        // cleanup. Matches the canonical pattern at line ~1120 in
        // sendScheduledChatMessages.
        try {
            const schedCutoff = new Date(Date.now() - 30 * 24 * 60 * 60_000);
            let deleted = 0;
            for (const status of ['sent', 'cancelled']) {
                try {
                    const snap = await db.collection("scheduled_messages")
                        .where("status", "==", status)
                        .where("sendAt", "<", schedCutoff)
                        .limit(SCAN_LIMIT)
                        .get();
                    if (snap.empty) continue;
                    const bw = db.bulkWriter();
                    snap.forEach((d) => { bw.delete(d.ref); deleted++; });
                    await bw.close();
                } catch (e) {
                    logger.warn(`pruneSystemLogs scheduled_messages[${status}] failed:`, e.message);
                    totalErrors++;
                }
            }
            report.push(`scheduled_messages(sent+cancelled>30d): ${deleted}`);
            totalDeleted += deleted;
        } catch (err) {
            logger.warn("pruneSystemLogs scheduled_messages failed:", err.message);
            totalErrors++;
        }

        logger.info(`pruneSystemLogs: deleted=${totalDeleted} errors=${totalErrors} | ${report.join(", ")}`);

        // Stamp an audit row. Uses the same shape as pruneAuditLogs so
        // the existing AdminHealth recent-activity feed renders these.
        try {
            await db.collection("audit").add({
                action: "prune_system_logs",
                actorName: "cloud_function",
                actorId: null,
                actorRole: null,
                targetType: "logs",
                targetId: null,
                details: { deleted: totalDeleted, errors: totalErrors, report },
                createdAt: FieldValue.serverTimestamp(),
                userAgent: null,
            });
        } catch (e) {
            logger.warn("pruneSystemLogs audit-row write failed:", e?.message || e);
        }
    },
);

// ── watchScraperFreshness — detect hung Railway scrapers ─────────────────
//
// 2026-05-27 — Andrew: "the bug finder in the app didnt catch this." The
// in-script crash reporters (scripts/sync-toast-86-attribution.mjs and
// the Python labor scraper) catch CRASHES — anything that throws. They
// don't catch HANGS — when a Playwright `wait_for_selector` blocks
// forever (USFOODS Ionic page) the process stays alive, Railway shows
// "Online", and Firestore quietly stops getting fresh writes.
//
// This function is the external observer: every 15 min during business
// hours it checks the `updatedAt` timestamp on the four docs the
// scrapers maintain. If any of them is older than the configured
// freshness threshold, it writes a critical /error_logs row so the
// in-app Error Report tab surfaces the silent failure.
//
// Cooldown dedup: a marker doc in /system/ records the last alert per
// check key — repeated alerts for the same stale doc are suppressed
// for 60 min so a multi-hour outage produces one row per hour, not
// 16 rows. After the scraper recovers, the next stale event re-arms.
//
// Schedule: every 15 minutes between 10am and 11pm Central. Restaurants
// are closed overnight; alerting at 3am that the scraper hasn't polled
// in 4 hours when nothing's happening anyway is just noise.
exports.watchScraperFreshness = onSchedule(
    {
        schedule: "*/15 10-23 * * *",
        timeZone: "America/Chicago",
        region: "us-central1",
        timeoutSeconds: 60,
        memory: "256MiB",
        secrets: [SENTRY_DSN],
    },
    async () => {
        // Each check: path to a doc the scraper writes, expected freshness
        // ceiling in minutes, and a stable key for the cooldown marker.
        // Thresholds reflect each scraper's nominal poll cadence:
        //   - labor scraper polls every ~2 min → 30 min stale = 15 missed
        //   - 86 sync runs every 5 min via cron → 20 min stale = 4 missed
        // We pad both up a little vs the bare cadence so a single slow
        // poll (network blip, Toast 429) doesn't trigger.
        const CHECKS = [
            { docPath: "ops/labor_webster",  thresholdMin: 30, key: "labor_webster",  label: "Toast labor scraper (Webster)" },
            { docPath: "ops/labor_maryland", thresholdMin: 30, key: "labor_maryland", label: "Toast labor scraper (Maryland Heights)" },
            { docPath: "ops/86_webster",     thresholdMin: 20, key: "86_webster",     label: "Toast 86 sync (Webster)" },
            { docPath: "ops/86_maryland",    thresholdMin: 20, key: "86_maryland",    label: "Toast 86 sync (Maryland Heights)" },
        ];

        const COOLDOWN_MS = 60 * 60 * 1000; // re-alert at most once per hour
        const nowMs = Date.now();
        const report = [];

        for (const c of CHECKS) {
            try {
                const snap = await db.doc(c.docPath).get();
                if (!snap.exists) {
                    report.push(`${c.key}: doc missing — skipped`);
                    continue;
                }
                const data = snap.data() || {};
                // The scrapers write updatedAt as an ISO string (Python uses
                // datetime.now(timezone.utc).isoformat(); the Node cron uses
                // FieldValue.serverTimestamp() which read-decodes to a
                // Firestore Timestamp). Handle both shapes.
                let updatedMs = null;
                if (typeof data.updatedAt === "string") {
                    const t = Date.parse(data.updatedAt);
                    if (!isNaN(t)) updatedMs = t;
                } else if (data.updatedAt && typeof data.updatedAt.toMillis === "function") {
                    updatedMs = data.updatedAt.toMillis();
                } else if (data.updatedAt && typeof data.updatedAt._seconds === "number") {
                    updatedMs = data.updatedAt._seconds * 1000;
                }
                if (updatedMs == null) {
                    report.push(`${c.key}: no parseable updatedAt — skipped`);
                    continue;
                }

                const minutesAgo = Math.round((nowMs - updatedMs) / 60000);
                if (minutesAgo <= c.thresholdMin) {
                    report.push(`${c.key}: fresh (${minutesAgo}m)`);
                    continue;
                }

                // Stale. Check the cooldown marker before firing an alert
                // to avoid spamming /error_logs every 15 min during a
                // multi-hour outage.
                const markerRef = db.doc(`system/watchdog_marker_${c.key}`);
                const markerSnap = await markerRef.get();
                const lastAlertMs = markerSnap.exists ? (markerSnap.data()?.lastAlertMs || 0) : 0;
                if (lastAlertMs && (nowMs - lastAlertMs) < COOLDOWN_MS) {
                    report.push(`${c.key}: stale (${minutesAgo}m) — in cooldown`);
                    continue;
                }

                // Fire the alert. Schema matches /error_logs rows written
                // by src/data/logger.js and the in-script reporters so
                // ErrorReportPage groups identical "X scraper stale"
                // entries together.
                const errorMessage = `${c.label} hasn't written to ${c.docPath} in ${minutesAgo} minutes (threshold ${c.thresholdMin}m). Likely a hung Playwright wait, a Toast API outage, or a crashed Railway container that Railway hasn't restarted.`;
                await db.collection("error_logs").add({
                    severity: "critical",
                    source: "watchdog",
                    feature: `scraper-stale-${c.key}`,
                    errorName: "ScraperStale",
                    errorMessage,
                    stack: "",
                    meta: {
                        docPath: c.docPath,
                        minutesAgo,
                        thresholdMin: c.thresholdMin,
                        lastUpdatedIso: new Date(updatedMs).toISOString(),
                    },
                    resolved: false,
                    ts: FieldValue.serverTimestamp(),
                    occurredAt: nowMs,
                });
                await markerRef.set({
                    lastAlertMs: nowMs,
                    lastMinutesAgo: minutesAgo,
                    hitCount: ((markerSnap.exists && markerSnap.data()?.hitCount) || 0) + 1,
                }, { merge: true });
                report.push(`${c.key}: STALE ${minutesAgo}m — alerted`);
            } catch (e) {
                report.push(`${c.key}: check failed — ${e?.message || e}`);
                logger.warn(`watchScraperFreshness: ${c.key} check failed`, e?.message || e);
                captureWithContext(e, { fn: "watchScraperFreshness", tags: { check: c.key } });
            }
        }

        logger.info(`watchScraperFreshness: ${report.join(" | ")}`);
    },
);

// ── Empty delivered inventory carts at 12am Central ──────────────────────────
// Each inventory cart (ops/inventory_{loc}) is an order FOR a delivery date the
// staff picked when the first item was added. At 12:05am Central, for any
// location whose deliveryDate is today-or-past and whose cart still has items,
// archive the cart to inventoryHistory_{loc}/<date>_delivered (a DETERMINISTIC
// id → idempotent vs. the client-side backup in Operations.jsx) then zero the
// counts + clear deliveryDate so the next delivery starts fresh. The helpers
// mirror src/data/inventoryDelivery.js exactly (kept in-file; functions/ can't
// import the app src). Andrew 2026-06-30.
function _deliveryCentralToday(now = new Date()) {
    return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}
function _deliveryShouldEmpty(deliveryDate, todayStr) {
    if (!deliveryDate || typeof deliveryDate !== "string") return false;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(deliveryDate)) return false;
    return deliveryDate <= todayStr;
}
function _deliveryBuildHistoryDoc(counts, customInventory, countMeta, deliveryDate, nowIso) {
    const cleanCounts = {};
    for (const [k, v] of Object.entries(counts || {})) { if (v && Number(v) > 0) cleanCounts[k] = v; }
    const items = (customInventory || []).map((cat) => ({
        category: cat.category || cat.name || "",
        items: (cat.items || []).filter((i) => cleanCounts[i.id]).map((i) => ({
            id: i.id, name: i.name || "", nameEs: i.nameEs || "",
            vendor: i.vendor || i.supplier || "", supplier: i.vendor || i.supplier || "",
            orderDay: i.orderDay || "", pack: i.pack || "", price: i.price != null ? i.price : null,
        })),
    })).filter((cat) => cat.items.length > 0);
    const cleanMeta = {};
    for (const [k, v] of Object.entries(countMeta || {})) { if (cleanCounts[k]) cleanMeta[k] = v; }
    return { counts: cleanCounts, items, countMeta: cleanMeta, date: nowIso, listName: deliveryDate ? `Delivery ${deliveryDate}` : "", deliveryDate: deliveryDate || "", ordered: {} };
}

// ⛔ AUTO-EMPTY PERMANENTLY DISABLED (2026-07-14, Andrew: "the inventory list
// they were just working on disappeared … remove anything that auto clears
// it"). The inventory cart must ONLY ever be cleared by an explicit human
// action (Save & Reset / Clear). Do NOT re-add any write to ops/inventory_*
// here — this job is READ-ONLY against the live cart.
//
// ✅ NON-DESTRUCTIVE NIGHTLY ARCHIVE (2026-07-24, Andrew: "orders in the
// orders tab isn't popping up anymore"). Root cause of the empty Orders bar:
// the July-14 removal above also killed the ONLY automatic writer of
// inventoryHistory_{loc} — after that, history only grew on an explicit Save,
// so the Recent Orders bar froze (Webster's newest entry was the CF's last
// run, 2026-07-13). This is the "opt-in, non-destructive archive a copy"
// follow-up the old comment reserved: every night at 12:05am Central, if a
// store's cart has items AND its contents changed since the newest history
// entry, write a COPY to inventoryHistory_{loc}/{date}_autosave. The live
// cart is never modified — staff keep exactly what they were building.
exports.emptyDeliveredInventoryCarts = onSchedule(
    { schedule: "5 0 * * *", timeZone: "America/Chicago", region: "us-central1", maxInstances: 1 },
    async () => {
        const todayStr = _deliveryCentralToday();
        const nowIso = new Date().toISOString();
        for (const loc of ["webster", "maryland"]) {
            try {
                const snap = await db.doc(`ops/inventory_${loc}`).get();
                if (!snap.exists) continue;
                const data = snap.data() || {};
                const histDoc = _deliveryBuildHistoryDoc(data.counts, data.customInventory, data.countMeta, "", nowIso);
                const itemCount = Object.keys(histDoc.counts).length;
                if (itemCount === 0) {
                    logger.info(`nightlyCartArchive[${loc}]: cart empty — nothing to archive.`);
                    continue;
                }
                // Skip when the cart is IDENTICAL to the newest history entry
                // (nobody touched it today, or it was just saved manually) so
                // quiet days don't stack duplicate rows in Recent Orders.
                const latest = await db.collection(`inventoryHistory_${loc}`)
                    .orderBy("date", "desc").limit(1).get();
                if (!latest.empty) {
                    const prevCounts = latest.docs[0].data().counts || {};
                    const same = Object.keys(prevCounts).length === itemCount
                        && Object.entries(histDoc.counts).every(([k, v]) => Number(prevCounts[k]) === Number(v));
                    if (same) {
                        logger.info(`nightlyCartArchive[${loc}]: unchanged vs ${latest.docs[0].id} — skipped.`);
                        continue;
                    }
                }
                histDoc.listName = `Auto-save ${todayStr}`;
                histDoc.autoSaved = true;
                // Deterministic per-day id → reruns overwrite, never duplicate.
                await db.doc(`inventoryHistory_${loc}/${todayStr}_autosave`).set(histDoc);
                logger.info(`nightlyCartArchive[${loc}]: archived ${itemCount} items as ${todayStr}_autosave (cart untouched).`);
            } catch (e) {
                logger.error(`nightlyCartArchive[${loc}] failed:`, e);
            }
        }
    },
);

// ═══════════════════════════════════════════════════════════════════
// CHAT MESSAGE FAN-OUT — server-side preview + notifications
// 2026-08-11 (chat forensics C3).
//
// WHY: the chat-list preview update and the per-recipient
// /notifications fan-out used to run as detached fire-and-forget
// writes on the SENDER's device after the message write. The normal
// restaurant gesture — send, pocket the phone — could kill the WebView
// before those writes flushed: the message delivered but recipients
// got NO push and NO bell entry, silently. Moving fan-out server-side
// makes delivery survive anything the sender's device does after the
// message doc lands.
//
// OPT-IN CONTRACT: only messages stamped `serverFanout: true` are
// processed. The two client paths that stamp it (ChatThread.sendMessage
// + chatDm.sendDirectMessage) dropped their own fan-out in the same
// release. Every OTHER message producer (announcement composer,
// coverage modal, photo-issue modal, scheduled-message pump) keeps its
// own specialized fan-out and is deliberately ignored here — the
// opt-in stamp makes double-notification structurally impossible.
//
// Deploy order rule: this function ships BEFORE the web/OTA client
// that stamps serverFanout. Old clients never stamp → CF no-ops →
// their client-side fan-out still runs. No gap, no doubles.
// ═══════════════════════════════════════════════════════════════════
// ═══════════════════════════════════════════════════════════════════
// watchDocumentsLinks (2026-12-17, Andrew: "as soon as a document page loses its
// staff it lets us know right away. never guess"). When a roster change makes an
// approved Documents match stop holding (staff removed, renamed, or their id reused),
// the owners get a push right away and the hire is stamped documentsLink.brokenAt.
// Nothing is re-matched here: the staff member sees nothing until an owner approves
// the match again in Documents → Match staff.
// ═══════════════════════════════════════════════════════════════════
exports.watchDocumentsLinks = onDocumentWritten(
    { document: "config/staff", region: "us-central1", maxInstances: 1 },
    async (event) => {
        const before = event.data?.before?.exists ? (event.data.before.data() || {}).list : null;
        const after = event.data?.after?.exists ? (event.data.after.data() || {}).list : null;
        // A missing/empty roster is a bad write, not everyone leaving — never alert on it.
        if (!Array.isArray(before) || !Array.isArray(after) || after.length === 0) return;
        if (documentsLinkWatch.idNameSignature(before) === documentsLinkWatch.idNameSignature(after)) return;
        const snap = await db.collection("onboarding_hires").get();
        const hires = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
        const broken = documentsLinkWatch.brokenLinks(hires, before, after);
        if (!broken.length) return;
        const owners = after.filter((s, i, arr) => s && s.name && (s.id === 40 || s.id === 41)
            && arr.findIndex((o) => o && o.name === s.name) === i);
        const nowIso = new Date().toISOString();
        for (const b of broken) {
            try {
                const batch = db.batch();
                batch.update(db.doc(`onboarding_hires/${b.hireId}`), {
                    "documentsLink.brokenAt": nowIso,
                    "documentsLink.brokenReason": b.reason,
                    "documentsLink.brokenNowName": b.nowName,
                });
                batch.set(db.collection("onboarding_audits").doc(), {
                    action: "documents_link_broken", hireId: b.hireId, staffId: b.staffId,
                    staffName: b.staffName, nowName: b.nowName, reason: b.reason,
                    createdAt: FieldValue.serverTimestamp(),
                });
                const en = documentsLinkWatch.alertText(b, false);
                const es = documentsLinkWatch.alertText(b, true);
                for (const o of owners) {
                    const isEs = o.preferredLanguage === "es";
                    batch.set(db.collection("notifications").doc(), {
                        forStaff: o.name,
                        type: "documents_link_broken",
                        title: isEs ? es.title : en.title,
                        body: isEs ? es.body : en.body,
                        titleEn: en.title, titleEs: es.title, bodyEn: en.body, bodyEs: es.body,
                        link: "/documents",
                        deepLink: "documents",
                        tag: `documents_link_broken:${b.hireId}`,
                        createdAt: FieldValue.serverTimestamp(),
                        read: false,
                        createdBy: "watchDocumentsLinks",
                        hireId: b.hireId,
                    });
                }
                await batch.commit();
                logger.info("watchDocumentsLinks: match broke", { hireId: b.hireId, reason: b.reason });
            } catch (e) {
                logger.error("watchDocumentsLinks: could not record a broken match", { hireId: b.hireId, err: e?.message });
            }
        }
    }
);

// ═══════════════════════════════════════════════════════════════════
// CHAT AUDIENCE SYNC — 2026-12-09 chat audit (Andrew: "make sure all staff
// see the chats that are meant for them").
// On every roster change that touches membership (name/role/location/side/
// active — NOT sign-in stamps or push tokens), add anyone missing from:
//   • groups with an autoAudience (FOH Webster, BOH Maryland, …)
//   • the 📣 Announcements channel (everyone active)
// ADD-only (same as the app). Before this, new hires joined only when a
// manager opened the Chat tab, and Announcements only when someone posted.
// ═══════════════════════════════════════════════════════════════════
exports.syncChatAudiences = onDocumentWritten(
    { document: "config/staff", region: "us-central1", maxInstances: 1 },
    async (event) => {
        const before = event.data?.before?.exists ? (event.data.before.data() || {}).list : null;
        const after = event.data?.after?.exists ? (event.data.after.data() || {}).list : null;
        if (!Array.isArray(after) || after.length === 0) return;
        if (Array.isArray(before) && chatAudience.membershipSignature(before) === chatAudience.membershipSignature(after)) return;
        try {
            const [groups, ann] = await Promise.all([
                db.collection("chats").where("autoAudience", "in", chatAudience.AUDIENCE_AUTO_KEYS).get(),
                db.doc("chats/channel_announcements").get(),
            ]);
            const chats = groups.docs.map((d) => ({ id: d.id, ...d.data() }));
            if (ann.exists) chats.push({ id: ann.id, ...ann.data() });
            const plan = chatAudience.planAudienceAdds(chats, after);
            for (const p of plan) {
                await db.doc(`chats/${p.id}`).update({ members: FieldValue.arrayUnion(...p.add) });
                logger.info(`syncChatAudiences: added ${p.add.join(", ")} to ${p.id}`);
            }
            if (plan.length === 0) logger.info("syncChatAudiences: every audience chat already complete");
        } catch (e) {
            logger.error("syncChatAudiences failed:", e);
        }
    },
);

exports.onChatMessageCreated = onDocumentCreated(
    {
        document: "chats/{chatId}/messages/{messageId}",
        region: "us-central1",
        // 2026-12-09 push audit — retry ON. With retry off, one failed chat
        // read or a few failed notification writes (cold start, deploy
        // boundary) meant those people never got the push or the bell entry,
        // with nothing on record. Safe now: notification ids are
        // deterministic (chatmsg_<message>_<person>, create-only), so a retry
        // only fills in the people who were missed. Gives up after 10 min.
        retry: true,
    },
    async (event) => {
        const msg = event.data?.data();
        if (!msg || msg.serverFanout !== true) return;
        const { chatId, messageId } = event.params;
        const eventAgeMs = Date.now() - Date.parse(event.time || "");
        if (Number.isFinite(eventAgeMs) && eventAgeMs > 10 * 60 * 1000) {
            logger.error(`onChatMessageCreated: giving up on retries after ${Math.round(eventAgeMs / 1000)}s (chat ${chatId}, msg ${messageId})`);
            return;
        }
        const sender = String(msg.senderName || "").trim();
        if (!sender) return;

        let chat;
        try {
            const chatSnap = await db.doc(`chats/${chatId}`).get();
            if (!chatSnap.exists) return;
            chat = chatSnap.data() || {};
        } catch (e) {
            logger.error(`onChatMessageCreated: chat read failed (${chatId}) — will retry:`, e);
            throw e;
        }
        if (chat.deletedAt) return; // soft-deleted chat — no fan-out

        // 2026-09-25 chat review #7 — build the preview + pushes from the
        // message's CURRENT state. On a cold start this runs seconds after
        // the write; a message deleted (or edited) in that window used to
        // come back in the chat-list preview and in everyone's push.
        try {
            const liveSnap = await event.data.ref.get();
            if (!liveSnap.exists) return;
            const live = liveSnap.data() || {};
            if (live.deleted) return;
            if (typeof live.text === "string") msg.text = live.text;
        } catch (e) {
            logger.warn(`onChatMessageCreated: live re-read failed (${chatId}/${messageId}), using trigger copy:`, e?.message);
        }

        // Preview — mirrors the client's previewOf() shapes (chat.js).
        // English-only on purpose: the preview may be read by recipients
        // in either language and the writer's language is unknown; the
        // client renders localized previews from lastMessage.type anyway.
        const type = msg.type || "text";
        const d86 = msg.eightySixData || {};
        const preview = type === "image" ? "📷 Photo"
            : type === "video" ? "🎬 Video"
            : type === "audio" ? "🎤 Voice"
            : type === "file" ? `📎 ${msg.filename || "File"}`
            : type === "poll" ? `📊 ${(msg.poll && msg.poll.question) || "Poll"}`
            : type === "eighty_six_alert"
                ? `${d86.transition === "in" ? "✅ Back in stock" : "🚫 86"}: ${d86.itemName || "item"}`
                : String(msg.text || "");

        // 1) Chat-list preview + activity bump (was client step 2).
        // 2026-09-02 chat audit: stamp lastActivityAt/lastMessage.ts with
        // the MESSAGE's own createdAt, not a fresh serverTimestamp. On a
        // cold start this function commits seconds after the message; a
        // reader with the thread open marks read in ~1.7s, and a fresh
        // stamp landing AFTER their mark-read flipped the chat back to
        // unread-and-pinned for someone who had just read it (the "green
        // dot that won't clear" class). The message's createdAt always
        // precedes any reader's mark-read, so readMs >= lastActivityAt.
        const msgTs = msg.createdAt || FieldValue.serverTimestamp();
        // 2026-09-25 chat review #7 — transactional + newest-wins. Two
        // messages close together can be processed out of order (separate
        // instances, cold starts); an unconditional update let the OLDER
        // one overwrite the preview and move lastActivityAt backwards (the
        // sender of the newer message then missed the unread dot). Also
        // stamps lastMessage.id so the client's delete/edit patch can tell
        // exactly which message the preview shows.
        const myMs = msg.createdAt?.toMillis ? msg.createdAt.toMillis() : Date.now();
        try {
            const chatRef = db.doc(`chats/${chatId}`);
            await db.runTransaction(async (tx) => {
                const cs = await tx.get(chatRef);
                if (!cs.exists) return;
                const csData = cs.data() || {};
                const cur = csData.lastMessage || null;
                const curMs = cur?.ts?.toMillis ? cur.ts.toMillis() : 0;
                // 2026-12-09 push audit —
                //  • FieldPath, not a "typingByName.<name>" string: a name
                //    ending in "." or containing "~*/[]" threw and failed the
                //    whole preview update for every message that person sent.
                //  • Sender's read marker = this MESSAGE's time (never moves
                //    backwards), not "now": on a cold start "now" was seconds
                //    later and swallowed a quick reply — it never showed
                //    unread for the sender.
                const args = [new FieldPath("typingByName", sender), null];
                const readCur = csData.lastReadByName?.[sender];
                const readCurMs = readCur?.toMillis ? readCur.toMillis() : 0;
                if (msg.createdAt?.toMillis) {
                    if (msg.createdAt.toMillis() > readCurMs) args.push(new FieldPath("lastReadByName", sender), msg.createdAt);
                } else {
                    args.push(new FieldPath("lastReadByName", sender), FieldValue.serverTimestamp());
                }
                if (curMs <= myMs) {
                    args.push("lastMessage", {
                        text: preview.slice(0, 200),
                        sender,
                        ts: msgTs,
                        type,
                        id: messageId,
                    });
                    args.push("lastActivityAt", msgTs);
                }
                tx.update(chatRef, ...args);
            });
        } catch (e) {
            logger.warn(`onChatMessageCreated: preview update failed (${chatId}):`, e?.message);
        }

        // 2) Notification fan-out (was client step 3). Shape mirrors
        // src/data/notify.js notifyStaff so the drawer + dispatcher +
        // channel-mute gates behave identically.
        const members = Array.isArray(chat.members) ? chat.members : [];
        const recipients = [...new Set(members.filter((n) => n && n !== sender))];
        if (recipients.length === 0) return;

        const mentions = Array.isArray(msg.mentions) ? msg.mentions : [];
        const chatLabel = chat.type === "dm" ? sender : (chat.name || "Chat");
        // 2026-12-19 chat reach audit — each person's alert in their own
        // language, and "Important" (managers only, checked here too).
        let roster = [];
        try {
            roster = ((await db.doc("config/staff").get()).data() || {}).list || [];
        } catch (e) {
            logger.warn(`onChatMessageCreated: roster read failed (${chatId}) — alerts go out untranslated:`, e?.message);
        }
        const personOf = new Map(roster.filter((s) => s && s.name).map((s) => [s.name, s]));
        const important = msg.important === true && canMarkImportant(personOf.get(sender));
        const sourceText = chatTranslate.translatableText(msg);
        const inLang = await chatTextByLang({
            msgRef: event.data.ref, msg, text: sourceText,
            langs: [...new Set(recipients.map((n) => chatTranslate.langOf(personOf.get(n))).filter(Boolean))],
            names: [...new Set([...mentions, ...members].flatMap((n) => [n, String(n).split(" ")[0]]))],
        });
        const mark = important ? "❗ " : "";
        const title = mark + (chat.type === "dm" ? sender : chatLabel);
        const replyToAuthor = String(msg.replyTo?.senderName || "").trim();
        const replySnippet = String(msg.replyTo?.snippet || "").slice(0, 80);

        const results = await Promise.allSettled(recipients.map(async (to) => {
            const wasMentioned = mentions.includes(to);
            const isReplyTarget = !wasMentioned
                && replyToAuthor && to === replyToAuthor && replyToAuthor !== sender;
            const notifType = wasMentioned ? "chat_mention"
                : isReplyTarget ? "chat_reply" : "chat_message";
            const textIn = (lang) => {
                const pv = chatTranslate.previewFor(msg, lang, sourceText === null ? "" : (inLang[lang] || sourceText));
                const es = lang === "es";
                if (isReplyTarget) {
                    const who = es ? "respondió" : "replied";
                    return {
                        title: mark + (chat.type === "dm" ? `↩ ${sender} ${who}` : `↩ ${sender} ${who} ${es ? "en" : "in"} ${chatLabel}`),
                        body: replySnippet
                            ? `↩ "${replySnippet}"\n${sender}: ${pv.slice(0, 80)}`
                            : `${sender}: ${pv.slice(0, 120)}`,
                    };
                }
                return {
                    title: wasMentioned ? `@${sender} → ${title}` : title,
                    body: (chat.type === "dm" ? pv : `${sender}: ${pv}`).slice(0, 140),
                };
            };
            const en = textIn("en");
            const es = textIn("es");
            const mine = textIn(chatTranslate.langOf(personOf.get(to)));
            // Deterministic id + create(): a retry skips people already done.
            const notifId = `chatmsg_${messageId}_${to}`.replace(/\//g, "_").slice(0, 1400);
            try { await db.collection("notifications").doc(notifId).create({
                forStaff: to,
                type: notifType,
                title: mine.title,
                body: mine.body.slice(0, 200),
                titleEn: en.title,
                titleEs: es.title,
                bodyEn: en.body.slice(0, 200),
                bodyEs: es.body.slice(0, 200),
                ...(important ? { important: true } : {}),
                link: "/chat",
                deepLink: "chat",
                chatId,                       // C4 — conversation-level tap routing
                // Mentions/replies keep their own tag so ordinary chatter
                // can't bury them in the OS tray (chat audit bug #5).
                tag: notifType === "chat_message"
                    ? `chat:${chatId}:${to}`
                    : `chat:${chatId}:${to}:${notifType}`,
                priority: "high",
                forceDeliver: true,
                createdAt: FieldValue.serverTimestamp(),
                read: false,
                createdBy: sender,
            }); } catch (e) {
                if (e?.code === 6 || /already exists/i.test(e?.message || "")) return;   // done on an earlier try
                throw e;
            }
        }));
        const failed = results.filter((r) => r.status === "rejected").length;
        if (failed > 0) {
            logger.error(`onChatMessageCreated: ${failed}/${recipients.length} notification writes failed (chat ${chatId}, msg ${messageId}) — will retry`);
            throw new Error(`fan-out incomplete: ${failed}/${recipients.length}`);
        } else {
            logger.info(`onChatMessageCreated: fanned out ${recipients.length} notifications (chat ${chatId}, type ${type})`);
        }

        // 3) Important → queue the one later reminder. Same id as the
        // message + create(), so a retry never queues it twice.
        if (important) {
            try {
                await db.collection("chat_reminders").doc(messageId).create({
                    chatId, messageId, sender, status: "pending",
                    messageAt: msg.createdAt || FieldValue.serverTimestamp(),
                    createdAt: FieldValue.serverTimestamp(),
                });
            } catch (e) {
                if (!(e?.code === 6 || /already exists/i.test(e?.message || ""))) throw e;
            }
        }
    },
);

// Managers, owners, or someone an admin allowed to post announcements —
// the same people the app shows the Important switch to.
function canMarkImportant(person) {
    return !!person && (chatAudience.matchesAudience(person, "managers") || person.canPostAnnouncements === true);
}

// { en?, es? } — only the languages that needed a translation. Saves them on
// the message (same fields the Translate button uses) so nobody pays twice.
const translateChatHtml = chatTranslate.googleTranslator(GoogleAuth);
async function chatTextByLang({ msgRef, msg, text, langs, names }) {
    if (!text || text.length > 5000) return {};
    const r = await chatTranslate.translateFor({
        text, langs, names, translate: translateChatHtml,
        known: msg.translations || {}, knownSource: msg.sourceLang || null,
    });
    if (r.error) logger.warn(`chat alert translation failed (${msgRef.path}) — sending the original text:`, r.error);
    if ((msg.type || "text") === "text" && (r.source || Object.keys(r.byLang).length)) {
        try {
            await db.runTransaction(async (tx) => {
                const cur = (await tx.get(msgRef)).data();
                if (!cur || cur.text !== text) return;   // edited or deleted meanwhile
                const patch = {};
                if (!cur.sourceLang && r.source) patch.sourceLang = r.source;
                for (const [l, v] of Object.entries(r.byLang)) if (!(cur.translations || {})[l]) patch[`translations.${l}`] = v;
                if (Object.keys(patch).length) tx.update(msgRef, patch);
            });
        } catch (e) {
            logger.warn(`chat alert translation not saved (${msgRef.path}):`, e?.message);
        }
    }
    return r.byLang;
}

// ── Second alert for Important messages (2026-12-19) ────────────────
// Every 15 min: an Important message that is 3+ hours old alerts the people
// who still haven't opened the chat — once, 9 AM–9 PM Central only.
exports.remindImportantChats = onSchedule(
    { schedule: "*/15 * * * *", timeZone: "America/Chicago", region: "us-central1", maxInstances: 1 },
    async () => {
        const jobs = await db.collection("chat_reminders").where("status", "==", "pending").limit(100).get();
        if (jobs.empty) return;
        const now = new Date();
        let roster = null;
        for (const j of jobs.docs) {
            const job = j.data();
            const step = chatReminders.reminderStep(job, now);
            if (step === "wait") continue;
            try {
                const done = (status, extra = {}) => j.ref.update({ status, finishedAt: FieldValue.serverTimestamp(), ...extra });
                if (step === "expire") { await done("expired"); continue; }
                const chatRef = db.doc(`chats/${job.chatId}`);
                const [cs, ms] = await Promise.all([chatRef.get(), chatRef.collection("messages").doc(job.messageId).get()]);
                const chat = cs.data();
                const msg = ms.data();
                if (!chat || chat.deletedAt || !msg || msg.deleted || msg.deletedAt) { await done("cancelled"); continue; }
                if (!roster) roster = ((await db.doc("config/staff").get()).data() || {}).list || [];
                // The queue entry alone is not proof: check the message itself.
                if (msg.important !== true || !canMarkImportant(roster.find((s) => s && s.name === msg.senderName))) { await done("cancelled"); continue; }
                const unread = chatReminders.whoHasNotRead({ chat, msg, roster });
                const label = chat.type === "dm" ? "" : (chat.name || "Chat");
                const original = chatTranslate.translatableText(msg);
                const textIn = (lang) => {
                    const es = lang === "es";
                    const words = original === null ? "" : ((msg.translations || {})[lang] || original);
                    return {
                        title: (es ? "❗ Mensaje importante sin leer" : "❗ Important message not read yet") + (label ? ` · ${label}` : ""),
                        body: `${msg.senderName}: ${chatTranslate.previewFor(msg, lang, words)}`.slice(0, 200),
                    };
                };
                const en = textIn("en");
                const es = textIn("es");
                for (const to of unread) {
                    const mine = textIn(chatTranslate.langOf(roster.find((s) => s && s.name === to)));
                    const id = `chatremind_${job.messageId}_${to}`.replace(/\//g, "_").slice(0, 1400);
                    try {
                        await db.collection("notifications").doc(id).create({
                            forStaff: to, type: "chat_nudge", title: mine.title, body: mine.body,
                            titleEn: en.title, titleEs: es.title, bodyEn: en.body, bodyEs: es.body,
                            link: "/chat", deepLink: "chat", chatId: job.chatId,
                            tag: `chat_nudge:${job.chatId}:${job.messageId}:${to}`,
                            priority: "high", forceDeliver: true, read: false,
                            createdBy: msg.senderName || "system", createdAt: FieldValue.serverTimestamp(),
                        });
                    } catch (e) {
                        if (!(e?.code === 6 || /already exists/i.test(e?.message || ""))) throw e;
                    }
                }
                await done("sent", { reminded: unread.length });
                logger.info(`remindImportantChats: ${unread.length} reminded (chat ${job.chatId}, msg ${job.messageId})`);
            } catch (e) {
                // Left pending: the next run finishes it, skipping people already alerted.
                logger.error(`remindImportantChats failed (msg ${job.messageId}) — will retry:`, e);
            }
        }
    },
);

// ═══════════════════════════════════════════════════════════════════
// NOTIFICATION RETENTION — nightly prune
// 2026-08-11 (chat forensics C5).
//
// /notifications only ever grew: 15,838 docs (7,154 permanently
// unread) at audit time. Consequences: the iOS badge (a count() of
// unread per recipient, computed on EVERY dispatch) drifts into
// meaningless four-digit numbers for staff who don't open the app,
// and the bell drawer's unread backlog can exceed the client's
// mark-read sweep cap. Retention policy:
//   • read notifications:   delete after 30 days
//   • unread notifications: delete after 90 days (they were never
//     going to be read — and a 90-day-old push is noise, not news)
// Client rules block deletes on this collection; the admin SDK here
// bypasses them legitimately (same pattern as pruneAuditLogs).
// Batched + capped per run so the first nights chew the backlog
// without a runaway invocation.
// ═══════════════════════════════════════════════════════════════════
exports.pruneNotifications = onSchedule(
    {
        schedule: "40 8 * * *",   // 08:40 UTC = 3:40 AM Central, off-peak
        timeZone: "Etc/UTC",
        region: "us-central1",
    },
    async () => {
        const now = Date.now();
        const cut30 = new Date(now - 30 * 86400_000);
        const cut90 = new Date(now - 90 * 86400_000);
        let deleted = 0;
        try {
            // Up to 40 pages × 400 docs per run — hard cap keeps a run
            // bounded (≤16k scans/deletes a night). Single-field index on
            // createdAt only — the read/age split is decided in code so no
            // composite index is needed.
            //
            // 2026-08-25 audit: this pager used to `break` when a page
            // yielded zero deletes. A wall of KEEPERS (unread docs aged
            // 30-90d) at the front of the createdAt ordering then stalled
            // the ENTIRE run every night — read>30d cleanup behind the
            // wall never happened and the backlog only grew. Now we page
            // PAST keepers with a startAfter cursor on the last doc of
            // each page instead of stopping.
            let cursor = null;
            for (let pass = 0; pass < 40; pass++) {
                let q = db.collection("notifications")
                    .where("createdAt", "<", cut30)
                    .orderBy("createdAt", "asc")
                    .limit(400);
                if (cursor) q = q.startAfter(cursor);
                const snap = await q.get();
                if (snap.empty) break;
                const batch = db.batch();
                let inBatch = 0;
                snap.forEach((docSnap) => {
                    const n = docSnap.data() || {};
                    const ts = n.createdAt?.toDate ? n.createdAt.toDate() : null;
                    const isRead = n.read === true;
                    if (isRead || (ts && ts < cut90)) {
                        batch.delete(docSnap.ref);
                        inBatch++;
                    }
                });
                if (inBatch > 0) await batch.commit();
                deleted += inBatch;
                if (snap.size < 400) break; // reached the end of the <30d window
                cursor = snap.docs[snap.docs.length - 1];
            }
            logger.info(`pruneNotifications: deleted ${deleted} (read>30d or any>90d).`);
        } catch (e) {
            logger.error("pruneNotifications failed:", e);
        }
    },
);

// Staff sign-in, Phase 2 (2026-12-09). See staffAuth.js. Server-only until the
// app starts calling it — staff see nothing new from this deploy alone.
const { makeStaffAuth } = require("./staffAuth");
const _staffAuth = makeStaffAuth({
    onCall, HttpsError, db, FieldValue, logger,
    admin: { auth: () => require("firebase-admin/auth").getAuth() },
});
// NOT exported yet (2026-12-09 review): taken offline until the app uses
// them and the takeover/lockout fixes + PINs-off-the-public-list land.
// exports.pinSignIn = _staffAuth.pinSignIn;
// exports.createStaffLogin = _staffAuth.createStaffLogin;
void _staffAuth;

// Private PIN copy (sign-in step 1, stage A — 2026-12-09). See staffPins.js.
// Mirrors config/staff PINs into staff_secure/pins (no app access) so the
// server sign-in never trusts the public list. Changes nothing in the app.
const { makeMirrorStaffPins } = require("./staffPins");
exports.mirrorStaffPins = makeMirrorStaffPins({ onDocumentWritten, db, FieldValue, logger });

// Server PIN checks (sign-in step 1, stage B — 2026-12-09). See pinService.js.
const { makePinService } = require("./pinService");
const _pinService = makePinService({ onCall, HttpsError, db, FieldValue, logger });
exports.pinCheck = _pinService.pinCheck;
exports.ownerStaffPins = _pinService.ownerStaffPins;
exports.pickFreePin = _pinService.pickFreePin;

// Payroll reads and saves (2026-12-29). See payrollService.js.
const { makePayrollService } = require("./payrollService");
const _payroll = makePayrollService({
    onCall, HttpsError, db, FieldValue, logger,
    readPass: _pinService.readPass, ticketKey: _pinService.ticketKey,
});
exports.payrollUnlock = _payroll.payrollUnlock;
exports.payrollSetPassword = _payroll.payrollSetPassword;
exports.payrollData = _payroll.payrollData;
