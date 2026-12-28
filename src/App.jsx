import { useState, useEffect, useRef, useMemo, useCallback, lazy, memo, Suspense, Component } from 'react';
import { db } from './firebase';
import { doc, getDoc, setDoc, collection, getDocs, query, limit, writeBatch } from 'firebase/firestore';
import { onSnapshot } from 'firebase/firestore';
import { t } from './data/translations';
import { isAdmin, isAdminId, DEFAULT_STAFF, LOCATION_LABELS, canSeePage, canViewOnboarding, isManagerRoleTitle, canCountMoney, canViewPosHelp, HIDEABLE_PAGES } from './data/staff';
import { TEST_MODE, isTestModeStaff, enterTestMode, exitTestMode } from './data/testMode';
import { startTestActivityLog, recordTestPage } from './data/testActivity';
import { noteStaffSnapshot, nextStaffRev, latestStaffData } from './data/staffDoc';
import { deviceTokenMissing, SELF_HEAL_MIN_GAP_MS } from './data/pushSelfHeal';
import { DEVICE_ID_KEY } from './data/deviceId';
import { resetAlertsScreen } from './data/pushStatus';
import { rosterGateOpen, signInStampedRecently, markSignInStamped, SKIP_NO_CHANGE_FLAG, deviceOwner } from './data/noChangeSaves';
import { getReliabilityFlag } from './data/reliabilityFlags';
import { toast } from './toast';
import { enableFcmPush, disableFcmPush, onForegroundMessage, onPushTapNavigate, isSharedDevice, isSharedDeviceModeEnabled, LAST_PUSH_TOKEN_KEY } from './messaging';
import { playKitchenBell } from './data/bell';
// Components — eagerly loaded (needed immediately)
import HomePage from './components/HomePage';
import InstallAppButton from './components/InstallAppButton';
import AppVersion from './components/AppVersion';
import { showLocalNotification } from './data/localNotification';
import { installFirestoreRevive, resilientSnapshot, isInputBusy } from './data/firestoreRevive';
import { canSeeFoodSafety } from './data/foodSafetyVisibility';
import { canSeeDocuments } from './data/documentsVisibility';
import { flushParkedReports, logDeviceSeenOncePerDay } from './data/reportFlush';
import { noteTab, pageAgeMs, setReportWho } from './data/reportContext';
import { effectiveStaffRecord, listWithEffectiveRecord, readLastKnownAccess, saveLastKnownAccess } from './data/lastKnownAccess';
import { PLACE_REFRESH_MS, readInventoryPlace, readMainTab, saveMainTab } from './data/placeMemory';
import ConnectingScreen from './components/ConnectingScreen';
import SyncPill from './components/SyncPill';
import { installVersionFloor } from './data/versionFloor';
import { parseChatDeepLink, setPendingChatOpen } from './data/chatDeepLink';
import { parseTrainingDeepLink, setPendingTrainingOpen } from './data/trainingDeepLink';
// AppToast is mounted at root in main.jsx (not here) so it renders
// across every code path including the lock screen and the public
// onboarding/apply routes that bypass App's main shell.
// Eager-loaded — the off-site prompt has to fire as soon as the staff
// signs in so we don't gate it behind a tab-chunk download. The
// component is tiny (~3KB gzipped) and unrendered (returns null) when
// the staff has no pending/active off-site shift.
import OffsiteClockPrompt from './components/OffsiteClockPrompt';
// v2 design preview — gated by ?v2=1 query param.
// 2026-07-27: memo-wrapped like every other lazy route below — these four
// re-render on every App render (roster lastSeen ticks etc.) otherwise,
// and the shell + home are the two ALWAYS-mounted heavy subtrees. Their
// callback props are useCallback-stabilized in App so shallow compare
// can actually catch the no-op renders.
const AppShellV2 = lazy(() => import('./v2/AppShellV2').then(m => ({ default: memo(m.default) })));
const DownloadAppGate = lazy(() => import('./components/DownloadAppGate').then(m => ({ default: memo(m.default) })));
const HomeV2 = lazy(() => import('./v2/HomeV2').then(m => ({ default: memo(m.default) })));
const MobileHome = lazy(() => import('./v2/MobileHome').then(m => ({ default: memo(m.default) })));
import useIsMobile from './v2/useIsMobile';
import useGeofence from './components/hooks/useGeofence';
import usePullToRefresh, { forceRefresh } from './components/hooks/usePullToRefresh';
import { RefreshCw } from 'lucide-react';
// Components — lazy loaded (only when tab is active)
const TrainingHub = lazy(() => import('./components/TrainingHub').then(m => ({ default: memo(m.default) })));
// memo-wrap the heaviest routes — Andrew 2026-05-21: "the site is
// still very glitchy". When a staff member's lastSeen ticks (which
// fires the /config/staff onSnapshot), App.jsx re-renders. Without
// memo each heavy route's function body would run again on every
// such tick — its 12-16 hooks each iterating deps, even though
// nothing the route cares about changed. memo here uses the default
// shallow prop compare; the access-gate useMemo block further down
// stabilizes the boolean props so shallow compare actually catches
// the no-op cases.
// Andrew 2026-05-21 perf pass 3: extend the memo wrap to every lazy
// route. Each one's body re-runs on every parent re-render (e.g.
// staffList tick from a lastSeen update) unless memo skips it. The
// access-gate useMemo block below stabilizes the boolean props so
// memo's shallow compare can actually catch the no-op renders.
const Operations = lazy(() => import('./components/Operations').then(m => ({ default: memo(m.default) })));
// Staff-facing personal task list — what's been assigned to me by managers
// via Operations → Assign Tasks. Visible to every signed-in staff member.
const MyTasksPanel = lazy(() => import('./components/MyTasksPanel').then(m => ({ default: memo(m.default) })));
const MenuReference = lazy(() => import('./components/MenuReference').then(m => ({ default: memo(m.default) })));
const DateStickerPrinter = lazy(() => import('./components/DateStickerPrinter').then(m => ({ default: memo(m.default) })));
const Schedule = lazy(() => import('./components/Schedule').then(m => ({ default: memo(m.default) })));
const Recipes = lazy(() => import('./components/Recipes').then(m => ({ default: memo(m.default) })));
const LaborDashboard = lazy(() => import('./components/LaborDashboard').then(m => ({ default: memo(m.default) })));
const Eighty6Dashboard = lazy(() => import('./components/Eighty6Dashboard').then(m => ({ default: memo(m.default) })));
const MoneyCount = lazy(() => import('./components/MoneyCount').then(m => ({ default: memo(m.default) })));
const ToastHelp = lazy(() => import('./components/ToastHelp').then(m => ({ default: memo(m.default) })));
const HealthDepartment = lazy(() => import('./components/HealthDepartment').then(m => ({ default: memo(m.default) })));
const RiceLogTab = lazy(() => import('./components/RiceLogTab').then(m => ({ default: memo(m.default) })));
const DocumentsPage = lazy(() => import('./components/DocumentsPage').then(m => ({ default: memo(m.default) })));
const FoodSafetyPage = lazy(() => import('./components/FoodSafetyPage').then(m => ({ default: memo(m.default) })));
// 2026-06-01 — Needs Board. Admin/manager-only board for one-off
// supply requests that don't belong in inventory (brooms, pans,
// stickers, etc.). Each entry has urgency + timestamp + staff name.
// See src/components/NeedsBoard.jsx for schema details.
const NeedsBoard = lazy(() => import('./components/NeedsBoard').then(m => ({ default: memo(m.default) })));
const CateringOrder = lazy(() => import('./components/CateringOrder').then(m => ({ default: memo(m.default) })));
const MyHoursPage = lazy(() => import('./components/MyHoursPage').then(m => ({ default: memo(m.default) })));
const MaintenanceRequest = lazy(() => import('./components/MaintenanceRequest').then(m => ({ default: memo(m.default) })));
const AdminPanel = lazy(() => import('./components/AdminPanel').then(m => ({ default: memo(m.default) })));
// 2026-05-24 — per-staff push opt-out matrix (admin only). See
// src/data/notificationTypes.js for the type registry.
const NotificationsAdmin = lazy(() => import('./components/NotificationsAdmin'));
// 📧 Inbox triage — owner-only admin tab (Andrew 2026-05-26). Reads
// /email_intel written by the pollGmail Cloud Function. Lazy because
// non-owners never load it.
const InboxTriage = lazy(() => import('./components/InboxTriage'));
const InsuranceEnrollment = lazy(() => import('./components/InsuranceEnrollment').then(m => ({ default: memo(m.default) })));
const AiAssistant = lazy(() => import('./components/AiAssistant').then(m => ({ default: memo(m.default) })));
const TardinessTracker = lazy(() => import('./components/TardinessTracker').then(m => ({ default: memo(m.default) })));
const ShiftHandoff = lazy(() => import('./components/ShiftHandoff').then(m => ({ default: memo(m.default) })));
const Onboarding = lazy(() => import('./components/Onboarding').then(m => ({ default: memo(m.default) })));
const ChatCenter = lazy(() => import('./components/ChatCenter').then(m => ({ default: memo(m.default) })));
// Menu Screens dashboard — admin-only TV signage management page,
// promoted out of AdminPanel on 2026-05-23 so it has room to grow
// into a Yodeck / OptiSigns / Raydiant-style dashboard.
const MenuScreensPage = lazy(() => import('./components/MenuScreensPage').then(m => ({ default: memo(m.default) })));
// Admin Health — read-only system status page (Firestore liveness,
// TVs, backups, recent audit). Surfaces "is this broken or is it
// me?" data in one place so admins stop hunting across 4 tabs.
const AdminHealthPage = lazy(() => import('./components/AdminHealthPage').then(m => ({ default: memo(m.default) })));
// Error Report — owner-only triage view for /error_logs + /bug_reports
// + AI failures. Andrew 2026-05-27: "lets not put errors in the
// notifications. make a spot where i can say look at the error report
// and we both can see all the errors." This is that spot. Sections
// moved out of AdminHealthPage so Health stays focused on systems
// status and ErrorReport is a single-purpose tab.
const ErrorReportPage = lazy(() => import('./components/ErrorReportPage').then(m => ({ default: memo(m.default) })));
// Label Printing Center — admin-only label-printer dashboard. Test
// prints, per-printer status, and a live feed of recent print jobs
// (success / fail / error message) sourced from /print_jobs.
const LabelPrintingCenter = lazy(() => import('./components/LabelPrintingCenter').then(m => ({ default: memo(m.default) })));
// Per-page error boundary. Wraps the high-risk routes (Schedule,
// Operations, ChatCenter, AdminPanel) so a sync render crash in
// one tab leaves the rest of the app usable + offers Try Again /
// Refresh recovery instead of falling through to the global
// stale-chunk handler. Eager import — class component is ~2KB and
// always needed at render time, no point lazy-loading it.
import PageErrorBoundary from './components/PageErrorBoundary';
// Bug-logging system (Andrew 2026-05-26). Eager imports — the global
// handlers install at module init, and the floating bug-report button
// is mounted on every signed-in screen so it has to be available
// without a lazy chunk fetch. Both are tiny.
//   • installGlobalHandlers — wires window.onerror + unhandledrejection
//     into /error_logs (non-chunk errors only; chunk errors keep the
//     existing auto-reload path above).
//   • setIdentity — pushes the signed-in staff's id/role/location to
//     window globals so every log row carries who-was-it metadata.
//   • logError — used directly here by the global ErrorBoundary on
//     non-chunk crashes.
// 2026-05-27 — ReportProblemButton + import removed (Andrew: "lets
// delete the staff enter bug program"). Cloud Function +
// /bug_reports rules left intact for historical data; staff just
// can't file new reports through the UI anymore.
import { installGlobalHandlers, setIdentity, logError } from './data/logger';
const OnboardingPortal = lazy(() => import('./components/OnboardingPortal'));
const OnboardingApply = lazy(() => import('./components/OnboardingApply'));
const InstallSplash = lazy(() => import('./components/InstallSplash'));
const RequiredTaskFlow = lazy(() => import('./components/RequiredTaskFlow'));
// 2026-10-17 — "new lesson" pop-up after sign-in for assigned training.
const TrainingAssignmentPopup = lazy(() => import('./components/TrainingAssignmentPopup'));
const AlertsOffScreen = lazy(() => import('./components/AlertsOffScreen'));
const DeviceOwnerBanner = lazy(() => import('./components/DeviceOwnerBanner'));
// 2026-11-17 — copies saves stuck on this device to /rescued_writes (pendingRescue.js).
import { startPendingRescue } from './data/pendingRescue';
const MenuDisplay = lazy(() => import('./components/MenuDisplay'));
// Pi-side pairing screen — full-screen 6-digit code entry. Lazy
// because only a TV that's deliberately hitting /?pair=1 ever needs
// this chunk, and the rest of the app should never carry the cost.
const PairDevicePage = lazy(() => import('./components/PairDevicePage'));
// Wall-mount kitchen task display. Public URL (?display=walltasks&...)
// bypasses the PIN, mirrors the ?tv= MenuDisplay pattern. Andrew 5/21:
// "small monitor that i can hang up that we can put today task on".
const TaskDisplay = lazy(() => import('./components/TaskDisplay'));

// Pre-warmed chunk fetchers. React.lazy() above only fetches a chunk
// when the component first renders. Calling these import() URLs
// earlier (e.g. after Home settles) lets the browser cache the chunk
// in the background; the next tap on Schedule / Operations / Recipes
// then resolves instantly instead of waiting on a network round-trip.
//
// We don't capture the result — Vite's HMR + Rollup's chunk graph
// dedupe so the lazy() promise hits the same cached chunk. The
// .catch() swallows transient network errors; the lazy() call will
// retry on real render with normal error handling.
// 2026-07-31 (Andrew: "the schedule is loading a little slow"). These used
// to all fire at once. Measured gzip: Schedule 95 kB, Operations 87 kB,
// ChatThread 29 kB, Recipes 11 kB, ChatCenter 10 kB, Eighty6 7 kB,
// MyHours 4 kB, MenuReference 2 kB — ~246 kB competing for one phone's
// bandwidth the moment a PIN lands. The two heavyweights are 74% of that
// and throttled each other, so the page most likely to be tapped first
// finished LAST.
//
// Now: Schedule alone first (biggest chunk, and a manager's daily
// destination), then everything else once it's cached. Still pure
// prefetch — no eager execution, no behavior change, just ordering.
// `.finally` releases the second wave whether the first succeeds or
// fails, so a dead network can't strand the rest.

const prewarmChunks = () => {
    import('./components/Schedule')
        .catch(() => {})
        .finally(() => {
            import('./components/Operations').catch(() => {});
            import('./components/Recipes').catch(() => {});
            import('./components/MenuReference').catch(() => {});
            import('./components/Eighty6Dashboard').catch(() => {});
            // Chat is a primary tile on MobileHome and a daily destination for
            // every staff member — pre-warming it removes the brief spinner the
            // first time someone taps the chat tile after sign-in.
            import('./components/ChatCenter').catch(() => {});
            // Pull in the ChatThread + commonly-mounted lazy children of
            // ChatCenter at the same time so a tap into a specific chat
            // doesn't restart the chunk-fetch dance.
            import('./components/ChatThread').catch(() => {});
            // My Hours — staff check their timecards daily (Andrew 2026-07-27:
            // "the my hours loads slow"); without prewarm the first tap paid a
            // chunk fetch before the page could even start its query.
            import('./components/MyHoursPage').catch(() => {})
                // Training — third wave, after My Hours settles. The lesson
                // catalog (training.js) is a 55 kB-gzip data chunk on top of the
                // 10 kB page chunk; new hires open it repeatedly in their first
                // weeks and Andrew reported the tab "loading kinda slow"
                // (2026-08-17). Warming it here means the first tap only waits
                // on the progress snapshot, not a 65 kB fetch over store Wi-Fi.
                .finally(() => { import('./components/TrainingHub').catch(() => {}); });
        });
};

// 2026-06-13 perf (login speed) — the home path is gated behind TWO lazy
// chunks: AppShellV2 (the shell) and MobileHome/HomeV2 (the landing page).
// Before, neither was prewarmed, so the moment the PIN was accepted the
// WebView had to fetch BOTH chunks serially behind Suspense before any home
// pixel could paint — the exact "login feels slow" gap. Staff stare at the
// PIN pad for several seconds; we use that idle time to fetch the shell +
// both home variants so they're cached the instant the PIN lands. Pure
// prefetch — no behavior change, no eager execution.
const prewarmShellChunks = () => {
    import('./v2/AppShellV2').catch(() => {});
    import('./v2/MobileHome').catch(() => {});
    import('./v2/HomeV2').catch(() => {});
    // The required-task gate runs the instant a PIN is accepted and blocks the
    // home behind a spinner until it resolves — warming its module here (while
    // the user is still on the PIN pad) removes that cold dynamic-import from the
    // exact moment of login. Andrew 2026-06-17 speed audit.
    import('./data/requiredTasks').catch(() => {});
};

// Error boundary — catches render errors in child components.
//
// The recurring "Something went wrong → refresh fixes it" pattern Andrew
// reported (2026-05-14) is almost always a stale-chunk error: a phone has
// the old index.html in cache, clicks a lazy-loaded route, and the import
// tries to fetch a hash that no longer exists on the server. The browser
// throws `ChunkLoadError` / "Failed to fetch dynamically imported module"
// / "Importing a module script failed", which lands here.
//
// Two behavior changes:
//   1. Detect chunk-load errors and AUTO-RELOAD the whole app once. The
//      `triedReload` localStorage flag prevents a reload loop if the
//      reload itself fails for some other reason.
//   2. Show the real error message in dev so we can debug what's actually
//      breaking. Production still shows a friendly message but now
//      includes the error name (e.g. "ChunkLoadError") so support can
//      diagnose at a glance.
const CHUNK_ERR_PATTERN = /Loading chunk|Failed to fetch dynamically imported module|Importing a module script failed|ChunkLoadError|dynamically imported module|Failed to load module/i;
const RELOAD_FLAG_KEY = "ddmau:errorBoundaryReloaded";

class ErrorBoundary extends Component {
    constructor(props) {
        super(props);
        this.state = { hasError: false, error: null };
    }
    static getDerivedStateFromError(error) {
        return { hasError: true, error };
    }
    componentDidCatch(error, errorInfo) {
        console.error("ErrorBoundary caught:", error, errorInfo);
        // Stale-chunk recovery: hard-reload once. If reload happens to be
        // racing some other failure we'd loop forever, so guard with a
        // localStorage flag set right before reload and cleared on the
        // next successful render (see useEffect in App below).
        try {
            const msg = (error && (error.message || error.toString())) || "";
            const name = error?.name || "";
            const isChunkErr = CHUNK_ERR_PATTERN.test(msg) || name === "ChunkLoadError";
            const alreadyTried = (() => {
                try { return sessionStorage.getItem(RELOAD_FLAG_KEY); } catch { return null; }
            })();
            if (isChunkErr && !alreadyTried) {
                try { sessionStorage.setItem(RELOAD_FLAG_KEY, String(Date.now())); } catch {}
                // Cache-busting forceRefresh, NOT a plain reload (2026-08-29,
                // Julie mid-deploy: "page was flashing and wanted a reload"):
                // a plain reload can serve the SAME stale cached index.html,
                // hit the same dead chunk, and land on the button screen —
                // forceRefresh clears the SW + caches so one attempt converges
                // on the fresh build. Deferred so React paints the fallback
                // first in case the reload is blocked.
                setTimeout(() => { Promise.resolve(forceRefresh()).catch(() => window.location.reload()); }, 50);
            } else if (!isChunkErr) {
                // Non-chunk crash that fell all the way to the global
                // boundary — almost always a top-level render bug (e.g.
                // App.jsx itself threw, before any PageErrorBoundary could
                // catch it). Drop a row in /error_logs at severity=critical
                // so it pages the owners via the onCriticalError CF.
                // Fire-and-forget; the boundary's render() still paints
                // its friendly fallback below.
                try {
                    Promise.resolve(logError({
                        error,
                        severity: 'critical',
                        feature: 'app-shell',
                        meta: { componentStack: errorInfo?.componentStack?.slice(0, 4000) },
                    })).catch(() => {});
                } catch {}
            }
        } catch (_) { /* swallow — fallback UI still rendered */ }
    }
    render() {
        if (this.state.hasError) {
            const isEs = this.props.language === "es";
            const errName = this.state.error?.name || "Error";
            const isChunk = CHUNK_ERR_PATTERN.test(this.state.error?.message || "") || errName === "ChunkLoadError";
            return (
                <div style={{padding: "32px 16px", textAlign: "center"}}>
                    <p style={{fontSize: "40px", marginBottom: "12px"}}>⚠️</p>
                    <p style={{fontSize: "18px", fontWeight: 700, color: "#dc2626", marginBottom: "8px"}}>
                        {isEs ? "Algo salió mal" : "Something went wrong"}
                    </p>
                    <p style={{fontSize: "14px", color: "#6b7280", marginBottom: "8px"}}>
                        {isChunk
                            ? (isEs ? "Actualizando la app… espera un momento." : "Updating the app — one moment.")
                            : (isEs ? "Esta sección tuvo un error. Intenta recargar." : "This section had an error. Try reloading.")}
                    </p>
                    {/* Show error type for diagnosis (not the full stack — keeps it user-friendly). */}
                    <p style={{fontSize: "11px", color: "#9ca3af", marginBottom: "16px", fontFamily: "monospace"}}>
                        {errName}
                    </p>
                    <button onClick={() => { this.setState({ hasError: false, error: null }); try { sessionStorage.removeItem(RELOAD_FLAG_KEY); } catch {} }}
                        style={{padding: "10px 24px", background: "#059669", color: "white", border: "none", borderRadius: "8px", fontWeight: 700, fontSize: "14px", cursor: "pointer", marginRight: "8px"}}>
                        {isEs ? "Reintentar" : "Try Again"}
                    </button>
                    <button onClick={() => { try { sessionStorage.removeItem(RELOAD_FLAG_KEY); } catch {} Promise.resolve(forceRefresh()).catch(() => window.location.reload()); }}
                        style={{padding: "10px 24px", background: "#fff", color: "#374151", border: "1px solid #d1d5db", borderRadius: "8px", fontWeight: 700, fontSize: "14px", cursor: "pointer"}}>
                        {isEs ? "Recargar" : "Reload"}
                    </button>
                </div>
            );
        }
        return this.props.children;
    }
}

// Clears the reload-flag on first successful render so the next chunk
// error gets one fresh auto-reload attempt. Lives outside the boundary
// because the boundary itself only mounts when something throws.
function ChunkReloadFlagReset() {
    useEffect(() => {
        try { sessionStorage.removeItem(RELOAD_FLAG_KEY); } catch {}
    }, []);
    return null;
}

// Catch chunk-load errors that slip past the React boundary (e.g. when a
// lazy import is triggered from inside an async callback after the
// boundary has unmounted, or from outside a React tree). Same one-shot
// auto-reload behavior as the boundary.
if (typeof window !== "undefined") {
    const maybeReload = (msg, name) => {
        try {
            const isChunk = CHUNK_ERR_PATTERN.test(msg || "") || name === "ChunkLoadError";
            if (!isChunk) return;
            const alreadyTried = sessionStorage.getItem(RELOAD_FLAG_KEY);
            if (alreadyTried) return;
            sessionStorage.setItem(RELOAD_FLAG_KEY, String(Date.now()));
            setTimeout(() => { window.location.reload(); }, 50);
        } catch {}
    };
    window.addEventListener("error", (e) => {
        maybeReload(e?.message, e?.error?.name);
    });
    window.addEventListener("unhandledrejection", (e) => {
        const r = e?.reason;
        maybeReload(r?.message || String(r || ""), r?.name);
    });
}

// Bug-logging system — install the /error_logs handlers alongside the
// chunk-reload listeners above. Both run; the chunk listener has its
// own ChunkLoadError filter to dedupe. installGlobalHandlers() is
// idempotent (self-guards via window.__ddmau_loggerInstalled) so HMR
// double-mounting in dev won't double-bind.
try { installGlobalHandlers(); } catch {}

// Firestore connection watchdog (2026-08-08) — after a long background
// suspend the SDK's transport can stay dead while it thinks it's online:
// writes queue forever (shift add/delete "times out", money counter
// hangs) and listeners freeze until an app refresh. This cycles
// disableNetwork→enableNetwork on stale resume so the app recovers
// itself. See src/data/firestoreRevive.js for the full story.
try { installFirestoreRevive(); } catch {}

// Fleet version floor (Phase 2, SCHEDULING-FORENSICS.md §13 R2) — when
// /config/minVersion.min is above this build, block input and drive the
// existing OTA/reload machinery; a device that can't update shows an
// "update required" screen instead of silently writing with stale logic.
// Fail-open: no doc / bad value / listener error = gate idle.
try { installVersionFloor(); } catch {}

// Loading spinner for lazy-loaded components.
//
// Andrew 2026-05-31: was a plain gray ring + "Loading..." text. On
// mobile during cold-boot or tab switch on a slow connection, the
// staff member saw an empty page for several seconds with nothing
// fun to look at. Now: bouncing pho bowl + a rotating bilingual
// kitchen prep message + tri-color pulsing dots. Same purpose
// (visible feedback while a lazy chunk loads), but on-brand and
// less stressful — feels like the app is making your food, not
// hanging.
//
// Messages rotate every 1.8s. Random start index so two staff on
// the same page do not see the SAME message at the same beat. All
// CSS animations are GPU-composited so no main-thread cost while
// the actual chunk download is happening in parallel.
const LOADING_MESSAGES = [
    { en: 'Warming the broth...',       es: 'Calentando el caldo...' },
    { en: 'Chopping the cilantro...',   es: 'Picando el cilantro...' },
    { en: 'Steeping the tea...',        es: 'Reposando el té...' },
    { en: 'Plating your bowl...',       es: 'Sirviendo tu bowl...' },
    { en: 'Wrapping the bánh mì...',    es: 'Armando el bánh mì...' },
    { en: 'Squeezing the lime...',      es: 'Exprimiendo la lima...' },
    { en: 'Toasting the baguette...',   es: 'Tostando el baguette...' },
    { en: 'Stirring the pho...',        es: 'Removiendo el pho...' },
    { en: 'Slicing the steak...',       es: 'Rebanando el bistec...' },
    { en: 'Brewing the coffee...',      es: 'Preparando el café...' },
];
function TabLoading({ language }) {
    const isEs = language === 'es';
    const [idx, setIdx] = useState(() => Math.floor(Math.random() * LOADING_MESSAGES.length));
    useEffect(() => {
        const id = setInterval(() => setIdx(i => (i + 1) % LOADING_MESSAGES.length), 1800);
        return () => clearInterval(id);
    }, []);
    const msg = LOADING_MESSAGES[idx];
    return (
        <div className="flex flex-col items-center justify-center min-h-[50vh] gap-4 px-6 text-center">
            <div className="text-6xl select-none" style={{ animation: 'ddLoadBounce 1.2s ease-in-out infinite' }}>🍜</div>
            <p className="text-sm font-bold text-dd-text transition-opacity duration-300" key={idx}>
                {isEs ? msg.es : msg.en}
            </p>
            <div className="flex gap-1.5" aria-hidden="true">
                <span className="w-2 h-2 rounded-full bg-dd-green" style={{ animation: 'ddLoadDot 1.2s ease-in-out 0s infinite' }} />
                <span className="w-2 h-2 rounded-full bg-dd-green/70" style={{ animation: 'ddLoadDot 1.2s ease-in-out 0.15s infinite' }} />
                <span className="w-2 h-2 rounded-full bg-dd-green/40" style={{ animation: 'ddLoadDot 1.2s ease-in-out 0.3s infinite' }} />
            </div>
            <style>{`
                @keyframes ddLoadBounce {
                    0%, 100% { transform: translateY(0) rotate(-3deg); }
                    50%      { transform: translateY(-12px) rotate(3deg); }
                }
                @keyframes ddLoadDot {
                    0%, 80%, 100% { opacity: 0.3; transform: scale(0.85); }
                    40%           { opacity: 1;   transform: scale(1.2); }
                }
            `}</style>
        </div>
    );
}

// (useVersionCheck removed 2026-07-27 — its return value was never read
// anywhere, so the /version.json poll every 2 min was pure waste. Update
// handling lives in pwa.js + the forceRefresh broadcast + Capgo autoUpdate.)

// (One-time *_webster migration removed 2026-12-09 — the May-2026 copy of
// the old un-suffixed docs finished long ago; it only re-read dead paths.)

// Session persistence — pulls down/refreshing the page should keep the user
// signed in on the same tab instead of bouncing them to the staff picker.
// All saved keys live under "ddmau:*". Logout clears them.
const PLACE_FLUSH_MAX_WAIT_MS = 4000;
const SS = {
    get: (k, d = null) => { try { return localStorage.getItem("ddmau:" + k) ?? d; } catch { return d; } },
    set: (k, v) => { try { v == null ? localStorage.removeItem("ddmau:" + k) : localStorage.setItem("ddmau:" + k, v); } catch {} },
};

// ── Lock on app close (PWA + tab) ──────────────────────────────────────
//
// Andrew's request: closing the app on his iPhone should require a PIN on
// reopen. localStorage alone keeps the user signed in across closes (the
// browser persists it forever). To get "stays signed in on refresh, locks
// on close" we add two layers:
//
//   1. Cold-launch detection via sessionStorage: this storage SURVIVES a
//      page refresh (same tab/PWA) but is CLEARED when the tab is fully
//      closed or the iOS PWA is swiped away. We set a marker on every
//      page load; if the marker wasn't already there, this is a fresh
//      launch — clear staffName so the lock screen shows. Runs at module
//      load, BEFORE any React state initializes.
//
//   2. Idle-timeout (below, inside App): if the page is left in the
//      background for more than IDLE_LOCK_MS, lock on return-to-visible.
//      Backstop for the "I left my phone unlocked on the counter" case.
//
// Manual logout still works via setStaffName(null) which clears the
// localStorage key directly — no special handling needed.
const IDLE_LOCK_MS = 5 * 60 * 1000;   // 5 minutes of being hidden = relock

// Shared-iPad override (2026-07-12): the secret lock-screen settings
// sheet lets Andrew pick how long a designated shared iPad stays signed
// in before returning to the login screen (ddmau:sharedIdleMinutes).
// Read at CHECK time (not module load) so a settings change applies
// without a reload. Personal devices keep the 5-minute default.
function idleLockMs() {
    try {
        if (localStorage.getItem('ddmau:sharedDeviceMode') === '1') {
            const m = parseInt(localStorage.getItem('ddmau:sharedIdleMinutes'), 10);
            if (Number.isFinite(m) && m >= 1 && m <= 60) return m * 60 * 1000;
        }
    } catch { /* storage unavailable → default */ }
    return IDLE_LOCK_MS;
}

// PullToRefreshIndicator — visible feedback during the pull-down
// gesture. The hook (usePullToRefresh) was already wired and force-
// reloading correctly, but its return values were going nowhere on
// screen — so the user pulled and saw no feedback until the page
// reloaded itself. Andrew 2026-05-28 asked for "that refresh button
// spinning" while pulling.
//
// Behavior matches native iOS Mail / Twitter:
//   • Hidden when idle (no pull, no refresh in flight).
//   • Visible bubble translates DOWN with the finger as the user
//     pulls; rotation tracks pull-progress 0..360deg so the icon
//     winds up like a tension spring.
//   • When the user has held past threshold long enough (armed=true,
//     500ms dwell) the bubble pulses scale + turns brand-green to
//     telegraph "let go and I'll refresh."
//   • Once refresh fires (refreshing=true) the bubble snaps to a
//     fixed top offset and switches to a continuous spin animation
//     for the brief moment before the page reload.
//
// Mobile only (md:hidden); desktop has its own refresh affordances
// (Cmd-R, sidebar refresh button) and doesn't need this overlay.
function PullToRefreshIndicator({ pullDistance, progress, refreshing, armed }) {
    if (pullDistance === 0 && !refreshing) return null;
    // Dampen the visual translation so the bubble settles around 60-80px
    // even on aggressive pulls — the hook already rubber-bands the raw
    // distance past 200, this scales that for the indicator separately.
    const translateY = refreshing
        ? 28
        : Math.min(pullDistance * 0.45, 80);
    const rotationDeg = refreshing ? 0 : Math.round(progress * 360);
    return (
        <div
            aria-hidden="true"
            className="md:hidden fixed top-0 left-1/2 z-50 pointer-events-none"
            style={{
                transform: `translate(-50%, ${translateY}px)`,
                transition: refreshing ? 'transform 220ms cubic-bezier(0.2, 0.8, 0.2, 1)' : 'none',
            }}
        >
            <div
                className={`w-11 h-11 rounded-full bg-white/90 backdrop-blur-sm shadow-lg border border-dd-line/40 flex items-center justify-center transition-transform duration-200 ease-out ${
                    armed && !refreshing ? 'scale-110' : 'scale-100'
                }`}
            >
                <RefreshCw
                    size={20}
                    strokeWidth={2.5}
                    className={
                        refreshing
                            ? 'animate-spin text-dd-green'
                            : armed
                                ? 'text-dd-green'
                                : 'text-dd-text-2'
                    }
                    style={refreshing ? undefined : { transform: `rotate(${rotationDeg}deg)` }}
                    aria-hidden="true"
                />
            </div>
        </div>
    );
}

// PullToRefreshOverlay — owns the usePullToRefresh() hook so its
// per-touchmove setPullDistance state churn stays inside this tiny
// leaf. 2026-07-27: the hook used to live at the top of App, which
// meant every pixel of pull re-rendered the ENTIRE app tree even
// though only the indicator below reads the hook's return values.
function PullToRefreshOverlay() {
    const pull = usePullToRefresh();
    return (
        <PullToRefreshIndicator
            pullDistance={pull.pullDistance}
            progress={pull.progress}
            refreshing={pull.refreshing}
            armed={pull.armed}
        />
    );
}
// Module-scope stable empty array used as a default for the
// hiddenPages memo (Audit #13). Defined once at module load so
// every render returns the SAME reference — lets memo-wrapped
// child components skip re-rendering when nothing meaningful
// changed. Don't push into this; treat as frozen.
const EMPTY_ARRAY = Object.freeze([]);
try {
    if (typeof window !== 'undefined') {
        const alive = sessionStorage.getItem('ddmau:sessionAlive');
        if (!alive) {
            // Cold launch — wipe the persisted auth state so the PIN screen
            // is the first thing the user sees.
            const priorStaff = localStorage.getItem('ddmau:staffName');
            localStorage.removeItem('ddmau:staffName');
            // Stage B (2026-12-09): the PIN pass belongs to whoever signed in.
            localStorage.removeItem('ddmau:pinPass');
            // 2026-05-24 audit fix: also tell FCM to invalidate this
            // device's token + clear the prior staff's fcmTokens entry.
            // Otherwise: shared-iPad-at-restaurant goes cold overnight,
            // the morning's first PIN-locked device is still receiving
            // push notifications for last night's staffer (which show
            // on the OS lockscreen). Fire-and-forget — never block UI on
            // FCM cleanup. Dynamic import so this doesn't get baked into
            // the cold-launch critical path.
            if (priorStaff) {
                import('./messaging').then(m => {
                    // 2026-07-09 — personal phones KEEP their push token
                    // across a relock (see isSharedDevice in messaging.js);
                    // only shared devices (iPads/web) drop it here so the
                    // counter iPad never pushes last night's staffer.
                    try { if (m.isSharedDevice()) m.disableFcmPush(priorStaff); } catch {}
                }).catch(() => {});
            }
            // We deliberately don't clear activeTab/language/etc — those
            // are preferences, not credentials, and the user will want
            // them restored after they unlock.
        }
        sessionStorage.setItem('ddmau:sessionAlive', '1');
    }
} catch {}

// v2 design is the ONLY shell now (2026-05-10). The legacy v1 sidebar,
// bottom nav, and main rendering have been removed entirely. Previously
// v1 lived at the bottom of this file as a fallback when ?v2=0 was set;
// after several days of v2 being the default with no regressions, the
// fallback became dead weight and was deleted along with the useV2Flag
// hook, the onExitV2 prop chain, and the ddmau:v2_optout localStorage key.
//
// If a user lands on a stale URL like ?v2=0, it has no effect — the URL
// param is ignored, v2 always renders. One-time cleanup of the legacy
// localStorage opt-out key happens at module load below.
try { if (typeof localStorage !== 'undefined') localStorage.removeItem('ddmau:v2_optout'); } catch {}

// Detect digital-signage TV mode at mount. URL form:
//   ?tv=<tvId>
// Where tvId is either a reserved default ('webster' / 'maryland')
// or any admin-defined slug from /tv_configs (e.g. 'webster-foh',
// 'webster-drivethru', 'maryland-bar'). MenuDisplay subscribes to
// the config doc and renders accordingly; if the slug doesn't
// exist and isn't a reserved default, MenuDisplay shows a friendly
// "no config for this TV" message.
//
// Bypasses the PIN entirely (it's a public-facing menu, not staff
// data). Set on the Fire TV Stick / kiosk browser as the start URL.
// Andrew 2026-05-20.
function readTvMode() {
    if (typeof window === 'undefined') return null;
    try {
        const params = new URLSearchParams(window.location.search);
        const raw = String(params.get('tv') || '').toLowerCase().trim();
        // URL-safe slug: keep [a-z0-9-]. Reject empty/garbage so the
        // PWA's normal lock screen still loads if someone hits a bare
        // ?tv=.
        const tvId = raw.replace(/[^a-z0-9-]+/g, '').slice(0, 48);
        if (tvId) return { tvId };
    } catch {}
    return null;
}

// ?display=walltasks&side=FOH|BOH&location=webster|maryland — kiosk
// view for the wall-mounted kitchen task tablet. Public, no PII;
// scoped to one (side, location) pair via URL so the wall is locked
// to its assigned data. Garbage / partial params → null → fall
// through to normal PIN flow.
// ?pair=1 — Pi-side TV pairing entry. Bypasses the PIN (it's a
// public-facing kiosk page like ?tv= and ?apply=). Surfaces the
// 6-digit code entry form that completes the loop with the admin's
// PairDeviceModal in Menu Screens. See src/data/devicePairing.js
// for the full flow rationale.
function readPairMode() {
    if (typeof window === 'undefined') return false;
    try {
        const params = new URLSearchParams(window.location.search);
        return params.get('pair') === '1' || params.get('pair') === 'true';
    } catch { return false; }
}

function readTaskDisplayMode() {
    if (typeof window === 'undefined') return null;
    try {
        const params = new URLSearchParams(window.location.search);
        if ((params.get('display') || '').toLowerCase() !== 'walltasks') return null;
        const side = (params.get('side') || '').toUpperCase();
        const location = (params.get('location') || '').toLowerCase();
        if (side !== 'FOH' && side !== 'BOH') return null;
        if (location !== 'webster' && location !== 'maryland') return null;
        return { side, location };
    } catch {}
    return null;
}

// Detect onboarding URL params at mount time. Three apply-mode triggers
// (all equivalent — the canonical short URL is apply.ddmaustl.com which
// Squarespace 302-forwards to ?apply=1; we rewrite the URL bar to /apply
// after the React app boots so the path looks clean):
//   /apply          — clean path after history rewrite
//   ?apply=1        — legacy + post-redirect form from Squarespace
//   ?onboard=TOKEN  — a new hire opening their invite link
// All three bypass the PIN. Path detection trims any trailing slash and
// ignores the deploy base (currently '/').
function readOnboardingMode() {
    if (typeof window === 'undefined') return { mode: null };
    try {
        const params = new URLSearchParams(window.location.search);
        const token = params.get('onboard');
        if (token) return { mode: 'portal', token };
        if (params.get('apply') === '1' || params.get('apply') === 'true') {
            return { mode: 'apply' };
        }
        // Install splash — reached via NFC sticker scan
        // (?install=1 in the URL). Skipped automatically if the page
        // is already running standalone (display-mode media query OR
        // navigator.standalone), so an installed user who scans the
        // sticker just lands on the normal lock screen.
        if (params.get('install') === '1' || params.get('install') === 'true') {
            const standalone = window.matchMedia?.('(display-mode: standalone)')?.matches
                || window.navigator?.standalone === true;
            if (!standalone) return { mode: 'install' };
        }
        // Path-based detection: /apply (or /apply/ with trailing slash).
        const path = window.location.pathname.replace(/\/+$/, '');
        if (path === '/apply' || path.endsWith('/apply')) {
            return { mode: 'apply' };
        }
    } catch {}
    return { mode: null };
}

// Andrew 2026-05-21 perf: structural hash of the staff list that
// EXCLUDES the volatile bookkeeping fields (lastSeen, per-token
// lastSeen). The /config/staff doc re-emits all day long because
// every login bumps that staffer's lastSeen — without this hash
// the App re-renders the entire tree N times per shift for
// effectively zero new info. We hash the rest of the record and
// only call setStaffList when the result actually changed.
//
// Kept as a module-level function so the closure stays stable
// across re-renders. Defensive try/catch + slice to keep this
// fast even on huge staff docs (typical = ~50 entries).
function computeStaffListShapeHash(list) {
    try {
        return JSON.stringify((list || []).map((s) => {
            if (!s) return null;
            // Perf audit 2026-05-28 #4: drop `fcmTokens` AND
            // `fcmTokenCount` entirely. No UI component reads either
            // of these — messaging.js reads fcmTokens directly off
            // Firestore, not the React staffList. Keeping the count
            // was making every device register / token refresh fire
            // a setStaffList that cascaded through every memo'd
            // route. Also drop `lastSeen` (every app-open bumps it)
            // and `smsLastSentAt` (every SMS-status callback bumps
            // it) for the same reason.
            // 2026-08-25 perf audit: also drop the sign-in stamp fields.
            // The lastSignInAt effect writes six of these on every sign-in
            // (30-min debounce per staffer), and hashing them meant every
            // sign-in ANYWHERE fanned a full setStaffList → active-heavy-tab
            // re-render to every connected device, all day. StaffUsageAudit
            // (the only reader) now has its own /config/staff subscription.
            // NOTE: the boolean `pwaInstalled` stays HASHED on purpose — the
            // install_pwa required-task auto-complete relies on its one-time
            // false→true shape change reaching React state.
            const {
                lastSeen, fcmTokens, smsLastSentAt,
                lastSignInAt, lastSignInPlatform, lastSignInStandalone,
                lastSignInNative, lastSignInVersion, lastSignInShared,
                pwaInstalledAt, pwaInstalledMethod,
                ...rest
            } = s;
            return rest;
        }));
    } catch {
        // If JSON.stringify throws (circular ref etc.) fall through
        // to a always-update behavior — safer than dropping changes.
        return String(Math.random());
    }
}

export default function App() {
    const isMobile = useIsMobile();
    // Onboarding URL routing — if the user landed here via an invite link or
    // the in-store Apply QR, skip the lock screen entirely. Computed once at
    // mount; if the user dismisses Apply, we clear the flag and fall through
    // to the normal PIN flow.
    const [onboardingMode, setOnboardingMode] = useState(() => readOnboardingMode());
    // TV / digital-signage mode — Fire TV Stick or any browser hitting
    // /?tv=<location>. Read once at mount; the kiosk browser is a
    // long-lived tab that never navigates away.
    const [tvMode] = useState(() => readTvMode());
    // Pi-side pairing entry. Bypasses the PIN like ?tv= and ?apply=.
    // Once paired, PairDevicePage navigates away to ?tv=<assignedId>.
    const [pairMode] = useState(() => readPairMode());
    // Wall-mount kitchen task display mode — locked to one (side, location)
    // via URL. PIN bypassed, no nav chrome. Public read+write to the
    // wall_tasks doc (small list, low value). Same precedent as tvMode.
    const [taskDisplayMode] = useState(() => readTaskDisplayMode());
    // Clean up the URL on apply-mode entry — applicants landed via the
    // Squarespace 302 forward from apply.ddmaustl.com which leaves them
    // at app.ddmaustl.com/?apply=1. We can't change the hostname (browser
    // security) but we CAN replace the ugly query string with a clean
    // path. After this runs, the URL bar reads "app.ddmaustl.com/apply"
    // instead of "app.ddmaustl.com/?apply=1". history.replaceState
    // doesn't trigger a reload so React state stays put.
    useEffect(() => {
        if (onboardingMode.mode !== 'apply') return;
        try {
            const path = window.location.pathname.replace(/\/+$/, '');
            const hasQuery = window.location.search.includes('apply=');
            if (hasQuery || !(path === '/apply' || path.endsWith('/apply'))) {
                window.history.replaceState({}, '', '/apply');
            }
        } catch {}
    }, [onboardingMode.mode]);
    // Lazy-init from localStorage so the user stays on the same screen across reloads.
    // Test mode: the identity comes from the test-mode flag (this tab only),
    // never from the shared ddmau:staffName.
    const [staffName, setStaffName] = useState(() => (TEST_MODE ? TEST_MODE.name : SS.get("staffName")));
    // Stuck-save rescue (pendingRescue.js): runs on every device, sends a
    // copy only when something is stuck. Reads the signed-in name via a ref.
    const rescueNameRef = useRef(staffName);
    rescueNameRef.current = staffName;
    useEffect(() => startPendingRescue(() => rescueNameRef.current), []);
    const [staffLocation, setStaffLocation] = useState(() => SS.get("staffLocation", "webster"));
    const [activeLocation, setActiveLocation] = useState(() => SS.get("activeLocation", "webster"));
    const [language, setLanguage] = useState(() => SS.get("language", "en"));
    const [activeTab, setActiveTab] = useState(() => SS.get("activeTab", "home"));
    // Test login only: the owner's record of which pages were opened (testActivity.js).
    const testTabRef = useRef(activeTab);
    testTabRef.current = activeTab;
    useEffect(() => {
        if (!TEST_MODE) return;
        startTestActivityLog({ appVersion: typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : 'dev', getTab: () => testTabRef.current });
    }, []);
    useEffect(() => { if (TEST_MODE) recordTestPage(activeTab); }, [activeTab]);
    const [staffList, setStaffList] = useState(DEFAULT_STAFF);
    // 2026-05-27 — Bug #3 from the audit dossier. `staffList` starts
    // as DEFAULT_STAFF (a hardcoded array of 71 names baked into
    // staff.js) so the PIN lock screen can render instantly on cold
    // launch. The hardcoded list is good UX for that case, but it's
    // a STALE source of truth — any staff hired after the hardcoded
    // list was written isn't in it. If our staff-name-validation
    // effect (below) runs against the stale list, it can:
    //   • briefly log out a freshly-hired staff member because they
    //     "don't exist" in DEFAULT_STAFF
    //   • briefly flip access flags (isAdmin/isManager/hasOpsAccess)
    //     to the wrong value for a few hundred ms
    // staffListReady flips true on the first real /config/staff
    // snapshot. Effects that should wait for real data gate on it.
    // The PIN screen still gets the instant cold-launch render
    // because it reads `staffList` directly, not `staffListReady`.
    const [staffListReady, setStaffListReady] = useState(false);
    // Never Home, keep the place (Release B). Read on every render, not once at
    // boot, so turning it off works without a reload. Test mode always reads off.
    const placeOn = getReliabilityFlag('placeRestore');
    // Phone-browser download gate kill switch (2026-07-13, Andrew) —
    // config/app_flags.phoneWebGate. Currently false (gate PAUSED) while
    // the Play Store transfer makes the Android install link unreliable;
    // flip the Firestore flag back to true when the app is publicly
    // searchable — no deploy needed. Missing doc/field or a failed read
    // defaults to true (the gate's original always-on behavior).
    const [phoneWebGateEnabled, setPhoneWebGateEnabled] = useState(true);
    useEffect(() => {
        getDoc(doc(db, 'config', 'app_flags'))
            .then(snap => setPhoneWebGateEnabled(snap.data()?.phoneWebGate !== false))
            .catch(() => { /* keep default true */ });
    }, []);
    // Persist session-level state on every change. Logout (setStaffName(null))
    // also clears the stored value via SS.set's null branch.
    useEffect(() => { if (!TEST_MODE) SS.set("staffName", staffName); }, [staffName]);
    // Stage B (2026-12-09): any sign-out (logout, idle relock, a lock screen
    // on boot) drops the PIN pass — it belongs to whoever typed the PIN.
    useEffect(() => {
        if (staffName || TEST_MODE) return;
        try { localStorage.removeItem('ddmau:pinPass'); } catch { /* ignore */ }
    }, [staffName]);
    // Test mode guards (src/data/testMode.js):
    //  • In test mode, being logged out (logout, idle relock, a lock screen
    //    on boot) ends test mode — restore the device, reload to the real app.
    //  • In the normal app, a signed-in staffer whose record has test mode
    //    ON (restored session, or an admin just flipped the switch) is moved
    //    into test mode immediately.
    useEffect(() => {
        if (TEST_MODE) {
            if (!staffName || staffName !== TEST_MODE.name) exitTestMode();
            return;
        }
        if (!staffName) return;
        const me = staffList.find(s => s.name === staffName);
        if (isTestModeStaff(me) && !isAdminId(me?.id)) enterTestMode(me);
    }, [staffName, staffList]);
    useEffect(() => { SS.set("staffLocation", staffLocation); }, [staffLocation]);
    useEffect(() => { SS.set("activeLocation", activeLocation); }, [activeLocation]);
    useEffect(() => { SS.set("language", language); }, [language]);
    useEffect(() => {
        SS.set("activeTab", activeTab);
        noteTab(activeTab);
        // Only with a name: a relock sets the name to null and the tab to 'home'
        // in one render, and that 'home' must not replace where the person was.
        if (staffName && getReliabilityFlag('placeRestore')) saveMainTab(staffName, activeTab);
    }, [activeTab]); // eslint-disable-line react-hooks/exhaustive-deps
    // The saved tab's 30 minutes run from when the person was last here, not from
    // when they opened it, or a long stay on one page would come back as Home.
    const placeNowRef = useRef({});
    useEffect(() => {
        const touch = () => {
            const { staffName: name, activeTab: tab } = placeNowRef.current;
            if (name && getReliabilityFlag('placeRestore')) saveMainTab(name, tab);
        };
        const onVisibility = () => { if (document.visibilityState === 'hidden') touch(); };
        const id = setInterval(touch, PLACE_REFRESH_MS);
        window.addEventListener('pagehide', touch);
        document.addEventListener('visibilitychange', onVisibility);
        return () => {
            clearInterval(id);
            window.removeEventListener('pagehide', touch);
            document.removeEventListener('visibilitychange', onVisibility);
        };
    }, []);

    // 2026-05-31 — Capacitor hardware back button bridge. The native
    // bridge in src/capacitor-bridge.js fires a DOM CustomEvent on
    // back press; we react by changing tab. Web users are unaffected
    // because Capacitor.isNativePlatform() is false in browsers, so
    // the bridge never dispatches these events on web.
    useEffect(() => {
        const goHome = () => setActiveTab('home');
        const hint = () => toast(language === 'es' ? 'Toca atrás otra vez para salir' : 'Press back again to exit', { kind: 'info' });
        document.addEventListener('cap:back:to-home', goHome);
        document.addEventListener('cap:back:exit-hint', hint);
        return () => {
            document.removeEventListener('cap:back:to-home', goHome);
            document.removeEventListener('cap:back:exit-hint', hint);
        };
    }, [language]);

    // ── Silent-denial toast (audit 2026-05-30) ─────────────────────────
    // When a user navigates to a tab they don't have access to,
    // renderV2Body's fall-through bounces them home. Without feedback
    // that felt like a broken link. We flag the denial during render
    // (deniedTabRef set inside renderV2Body) and fire a one-shot toast
    // here in a post-commit useEffect.
    //
    // CRITICAL: this ref + effect MUST live up here alongside the
    // other unconditional hooks, NOT next to renderV2Body. The
    // component has 4 early-return branches between this line and
    // renderV2Body (onboarding, !staffName, blocking-check null,
    // pendingBlockingCount > 0). Putting hooks AFTER an early return
    // violates rules-of-hooks (hook count changes between renders,
    // React white-screens). Learned the hard way 2026-05-30 — a
    // user signed in and got a white page because the hook count
    // jumped from N (lock screen) to N+2 (signed in).
    const deniedTabRef = useRef(null);
    useEffect(() => {
        if (deniedTabRef.current === activeTab) {
            toast(language === 'es'
                ? 'No tienes acceso a esa página'
                : "You don't have access to that page");
            // 2026-07-27: without this, activeTab stays on the denied id —
            // the user sits on the fall-through home render while the nav
            // still highlights a tab they can't open (and a re-tap of the
            // same tab wouldn't even re-toast). Land them on home for real.
            setActiveTab('home');
        }
    }, [activeTab, language]);

    // ── Force-refresh broadcast ──────────────────────────────────────
    // Subscribes to /config/forceRefresh. The deploy script flips this
    // doc automatically after every ship (2026-07-11, Andrew: "no more
    // manually pressing refresh") — the Danger Zone button writes the
    // same doc as a manual backup. Every OPEN client updates itself
    // within seconds; closed devices still pick the build up on next
    // open (service worker on web, Capgo autoUpdate on native).
    //
    //   • Native: pull + apply the freshly-uploaded Capgo bundle
    //     in-session (applyNativeOtaWhenReady polls until the CDN
    //     serves it, then swaps the WebView onto it).
    //   • Web / PWA / TVs: verify version.json actually serves a NEW
    //     build first (GitHub Pages takes ~1-2 min to propagate — a
    //     blind reload would land on the old build and stay there),
    //     then cache-bust reload.
    //   • Both paths wait (max 60s) if the user is mid-typing so a
    //     draft never vanishes under their thumbs.
    //
    // Baseline-stamp pattern prevents an infinite loop: the FIRST time
    // we see a value (page load), we just remember it. Only LATER
    // changes trigger the refresh.
    useEffect(() => {
        const ref = doc(db, 'config', 'forceRefresh');
        let baseline = null;
        let cancelled = false;
        const sleep = (ms) => new Promise(r => setTimeout(r, ms));
        // Shared idle predicate (2026-09-09): typing AND tapping both count as
        // busy now — the deploy reload used to fire out from under someone
        // tapping inventory +/- buttons. Cancellation stays local.
        const waitInputIdle = async () => {
            const cap = Date.now() + 60_000;
            while (!cancelled && Date.now() < cap) {
                if (!isInputBusy()) return;
                await sleep(1000);
            }
        };
        const handleBroadcast = async (targetVersion) => {
            if (typeof window !== 'undefined' && window.Capacitor?.isNativePlatform?.() === true) {
                try {
                    const { applyNativeOtaWhenReady } = await import('./capacitor-bridge');
                    await applyNativeOtaWhenReady(targetVersion);
                } catch (e) { console.warn('native ota-when-ready failed:', e?.message); }
                return;
            }
            // Web/TV: wait until the server actually serves a build that
            // differs from the one we're running (max 4 min), then reload.
            const local = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : null;
            const deadline = Date.now() + 4 * 60 * 1000;
            while (!cancelled && Date.now() < deadline) {
                try {
                    const resp = await fetch((import.meta.env.BASE_URL || '/') + 'version.json?t=' + Date.now(), { cache: 'no-store' });
                    const served = resp.ok ? (await resp.json())?.v : null;
                    if (served && (!local || served !== local)) break;
                } catch { /* offline blip — keep polling */ }
                await sleep(5000);
            }
            if (cancelled) return;
            await waitInputIdle();
            if (!cancelled) forceRefresh();
        };
        // resilientSnapshot (2026-08-29, ST3): an errored onSnapshot is DEAD
        // — the SDK never re-fires it, so one transport blip used to mean
        // this device silently missed every future deploy broadcast until a
        // manual refresh. The wrapper re-attaches with backoff INSIDE this
        // same closure, so `baseline` persists across re-attaches — a
        // broadcast that landed during the dead window still reads as
        // ms > baseline on the fresh listener's first snapshot and fires.
        const stopBroadcast = resilientSnapshot('forceRefresh', (onHealthy, onError) => onSnapshot(ref, (snap) => {
            onHealthy();
            const data = snap.exists() ? snap.data() : null;
            const ts = data?.triggeredAt;
            const ms = ts && typeof ts.toMillis === 'function' ? ts.toMillis() : 0;
            if (baseline === null) {
                baseline = ms; // first snapshot — remember and bail
                return;
            }
            if (ms > baseline) {
                baseline = ms;
                console.warn('System refresh broadcast received — updating to', data?.version || 'latest');
                handleBroadcast(data?.version || null);
            }
        }, onError));
        // ── Hourly version poll (2026-08-29, ST4 — web/TV backstop) ─────
        // The broadcast above only reaches a device whose listener is ALIVE
        // at deploy time. A web tab or wall TV that slept through the
        // broadcast (or whose listener died and re-attached after the
        // triggeredAt baseline… which resilientSnapshot now covers, but a
        // laptop lid-closed for a week still misses everything) could run a
        // stale build for days. Poll version.json hourly and refresh when
        // the server demonstrably serves a DIFFERENT build. Deliberately
        // NOT handleBroadcast: its 4-min "wait for propagation" loop
        // assumes a deploy just happened — here the new build is already
        // live, and reusing it would re-arm a reload every hour if the
        // fetch raced a CDN edge. Native devices have their own OTA
        // triggers (12s/foreground/4h — see below); dev servers have no
        // meaningful version.json.
        let versionPollTimer = null;
        const isNativePoll = (() => { try { return window.Capacitor?.isNativePlatform?.() === true; } catch { return false; } })();
        const localVersion = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : null;
        if (!isNativePoll && !import.meta.env.DEV && localVersion) {
            versionPollTimer = setInterval(async () => {
                try {
                    const resp = await fetch((import.meta.env.BASE_URL || '/') + 'version.json?t=' + Date.now(), { cache: 'no-store' });
                    if (!resp.ok) return;
                    const served = (await resp.json())?.v;
                    if (!served || served === localVersion) return;
                    await waitInputIdle();
                    if (!cancelled) forceRefresh();
                } catch { /* offline blip — try again next hour */ }
            }, 60 * 60 * 1000);
        }
        return () => {
            cancelled = true;
            stopBroadcast();
            if (versionPollTimer) clearInterval(versionPollTimer);
        };
    }, []);

    // ── Apply OTA updates only at the LOGIN screen (2026-07-14, Andrew: "make
    // the updates run once the iPad or phones hit the login screen so if someone
    // is working on a project it doesn't lose data, and if they log out it
    // updates the app") ───────────────────────────────────────────────────────
    // New bundles still DOWNLOAD in the background any time (see the
    // self-updating-OTA effect below), but the bridge only APPLIES (reloads onto)
    // them while nobody is logged in. `!staffName` === at the lock/login screen.
    // Flipping the gate true on logout/relock makes the bridge apply anything it
    // already downloaded — so a device updates the instant a shift ends, never
    // mid-task. On web this import resolves to a harmless no-op.
    useEffect(() => {
        let isNative = false;
        try { isNative = window?.Capacitor?.isNativePlatform?.() === true; } catch {}
        if (!isNative) return;
        const atLoginScreen = !staffName;
        let cancelled = false;
        (async () => {
            try {
                const { setOtaApplyAllowed } = await import('./capacitor-bridge');
                if (!cancelled) setOtaApplyAllowed(atLoginScreen);
            } catch (e) { console.warn('setOtaApplyAllowed failed:', e?.message); }
        })();
        return () => { cancelled = true; };
    }, [staffName]);

    // ── Self-updating OTA (native only) ──────────────────────────────
    // 2026-07-13/14 — devices lagged behind the latest build: Capgo's
    // native autoUpdate only APPLIES a downloaded bundle on a cold start,
    // and the forceRefresh broadcast only reaches devices that happened to
    // be OPEN at deploy time — so "I opened the app, it isn't the newest"
    // kept happening. Three triggers now keep every device current:
    //   • ~12s after boot — a fast pass (no-op if already current), so a
    //     fresh open lands on the latest within seconds.
    //   • on every FOREGROUND (throttled ≤1/90s) — opening a backgrounded
    //     app checks + applies the newest build right then. This is the
    //     one that makes "open → newest" reliable.
    //   • every 4h — backstop for the always-on store kiosks that never
    //     background or cold-restart (the June-freeze class).
    // checkNativeOtaOnce is a no-op when already current, waits out active
    // typing before reloading, and runs on the lock screen too. No-op on web.
    useEffect(() => {
        let isNative = false;
        try { isNative = window?.Capacitor?.isNativePlatform?.() === true; } catch {}
        if (!isNative) return;
        let disposed = false;
        let lastCheckMs = 0;
        let cleanupResume = null;
        const check = async (minGapMs = 0) => {
            if (disposed) return;
            if (minGapMs && Date.now() - lastCheckMs < minGapMs) return; // throttle resume bursts
            lastCheckMs = Date.now();
            try {
                const { checkNativeOtaOnce } = await import('./capacitor-bridge');
                await checkNativeOtaOnce();
            } catch (e) { console.warn('OTA check failed:', e?.message); }
        };
        const first = setTimeout(() => check(), 12 * 1000);
        const every = setInterval(() => check(), 4 * 60 * 60 * 1000);
        (async () => {
            try {
                const { App: CapApp } = await import('@capacitor/app');
                const h = await CapApp.addListener('appStateChange', ({ isActive }) => {
                    if (isActive) check(90 * 1000);
                });
                if (disposed) { try { h.remove(); } catch { /* noop */ } }
                else cleanupResume = () => { try { h.remove(); } catch { /* noop */ } };
            } catch { /* @capacitor/app unavailable → the timers still cover it */ }
        })();
        return () => { disposed = true; clearTimeout(first); clearInterval(every); if (cleanupResume) cleanupResume(); };
    }, []);

    // ── Money Count keep-alive (2026-07-14, Andrew: "give staff time to
    //    count the drawer — take off any timers") ──────────────────────
    // Counting a cash drawer is several minutes of handling bills with
    // ZERO screen taps, so every idle-relock path below (return-to-visible
    // relock AND the shared-iPad foreground poll) read it as "idle" and
    // logged the counter out mid-count = the "money count keeps timing
    // out" report. While the Money Count tab is open we treat it as
    // continuous activity: refresh the shared lastActive heartbeat every
    // 20s (well under even the 1-minute shared-iPad minimum) so no relock
    // fires. The moment they leave the tab, normal auto-lock resumes — no
    // security change anywhere else in the app.
    useEffect(() => {
        if (!staffName || activeTab !== 'moneycount') return;
        const bump = () => { try { localStorage.setItem('ddmau:lastActive', String(Date.now())); } catch { /* private mode */ } };
        bump();
        const id = setInterval(bump, 20 * 1000);
        return () => clearInterval(id);
    }, [staffName, activeTab]);

    // ── Idle-timeout relock ──────────────────────────────────────────
    // When the app is sent to the background (tab hidden / iPhone home
    // button), mark the timestamp. When the user returns and the gap
    // exceeds IDLE_LOCK_MS, log them out so the PIN screen shows.
    //
    // This is the "I left the app open then walked away" case. The
    // cold-launch handler at module load handles the "I closed the
    // PWA and reopened it" case. Both together give the strict lock
    // behavior Andrew expects.
    useEffect(() => {
        if (!staffName) return;
        // Anchor lastActive on first render so an immediate visibility
        // event doesn't immediately log out a user who just signed in.
        try { localStorage.setItem('ddmau:lastActive', String(Date.now())); } catch {}

        // 2026-05-28 Audit #3 — interaction-based activity bump.
        // Before this, the idle timer was ONLY refreshed on
        // visibilitychange — meaning a manager who stayed focused
        // on a long form (Onboarding, Schedule editor, Maintenance
        // request, Operations checklist) for >5 minutes without
        // tabbing away would be force-logged-out mid-entry. Unsaved
        // form data was lost.
        //
        // resetActive bumps lastActive on every keydown/touch/click,
        // but throttled to ≤1 localStorage write per 5 seconds. Without
        // the throttle, fast typing would trigger hundreds of sync
        // writes per minute, jamming the main thread.
        let lastInteractionBump = Date.now();
        const resetActive = () => {
            const now = Date.now();
            if (now - lastInteractionBump < 5000) return; // 5s throttle
            lastInteractionBump = now;
            try { localStorage.setItem('ddmau:lastActive', String(now)); } catch {}
        };

        const onVisibility = () => {
            if (typeof document === 'undefined') return;
            if (document.visibilityState === 'hidden') {
                try { localStorage.setItem('ddmau:lastActive', String(Date.now())); } catch {}
                return;
            }
            // visibilityState === 'visible' — coming back. Compare gap.
            let lastActive = 0;
            try { lastActive = parseInt(localStorage.getItem('ddmau:lastActive') || '0', 10) || 0; } catch {}
            if (lastActive && Date.now() - lastActive > idleLockMs()) {
                // 2026-05-24 audit fix: FCM cleanup on relock — drop this
                // device's token so push for the prior staff doesn't keep
                // firing on the locked screen. 2026-07-09: SHARED devices
                // only — a personal phone is locked most of the day and
                // was going push-dead; it keeps its token until logout.
                try { if (isSharedDevice()) disableFcmPush(staffName); } catch {}
                setStaffName(null);
                setActiveTab('home');
            } else {
                try { localStorage.setItem('ddmau:lastActive', String(Date.now())); } catch {}
                lastInteractionBump = Date.now();
            }
        };
        document.addEventListener('visibilitychange', onVisibility);
        // Passive listeners — never call preventDefault; this is just
        // a heartbeat. Passive = browser knows scrolling/input is safe
        // to commit immediately and doesn't wait for our handler.
        document.addEventListener('keydown',    resetActive, { passive: true });
        document.addEventListener('touchstart', resetActive, { passive: true });
        document.addEventListener('mousedown',  resetActive, { passive: true });
        // 2026-06-16 (#22): passive reading. Scrolling/swiping a long screen
        // fires touchmove/scroll — NOT touchstart/mousedown — so a reader who
        // doesn't tap for 5 min could age out and get force-logged-out on the
        // next resume (losing an in-progress form, worst on desktop wheel-
        // scroll). Count scroll + touchmove as activity. Capture phase catches
        // nested scroll containers (scroll doesn't bubble). The 5s throttle
        // keeps these cheap.
        document.addEventListener('touchmove',  resetActive, { passive: true });
        window.addEventListener('scroll',       resetActive, { passive: true, capture: true });

        // ── Shared-iPad foreground relock (2026-07-12, Andrew) ─────────
        // A counter iPad sits VISIBLE all day, so the visibility/appState
        // handlers above never fire and the configured "return to login
        // after N minutes" would never happen. Poll every 30s; armed ONLY
        // in shared-iPad mode so personal devices keep today's behavior
        // (relock only on hide → return).
        const fgRelockInterval = setInterval(() => {
            if (!isSharedDeviceModeEnabled()) return;
            let lastActive = 0;
            try { lastActive = parseInt(localStorage.getItem('ddmau:lastActive') || '0', 10) || 0; } catch { /* default 0 */ }
            const lastSeen = Math.max(lastActive, lastInteractionBump);
            if (lastSeen && Date.now() - lastSeen > idleLockMs()) {
                try { disableFcmPush(staffName); } catch { /* best-effort */ }
                setStaffName(null);
                setActiveTab('home');
            }
        }, 30 * 1000);

        // 2026-06-02 — Capacitor appStateChange listener.
        // The browser-tab visibilitychange handler above doesn't fire
        // in the iOS suspend-resume case: when iOS suspends the WebView
        // (user swipes to home screen / locks phone), `document` is
        // never marked hidden because the JS runtime itself is paused.
        // On resume we'd compare lastActive against an instant in the
        // past and fail to relock. The Capacitor @capacitor/app
        // `appStateChange` event IS fired through the native side and
        // captures suspend/resume reliably.
        //
        // Strategy: start a 5-minute background timer when isActive
        // flips false; cancel it on isActive=true and check whether
        // the gap exceeded IDLE_LOCK_MS. If the timer's already fired
        // (rare — Cap delivers resume events synchronously to JS) or
        // the gap is over the threshold, force the same logout path
        // as the visibility handler.
        let capAppCleanup = null;
        let bridgeCancelled = false;
        let bgTimerId = null;
        let bgStartedAt = 0;
        (async () => {
            try {
                // Lazy-load @capacitor/core so the web build doesn't
                // pull native runtime into the main chunk. The dynamic
                // import resolves on web too (the package ships a
                // browser shim), so the isNativePlatform() gate is the
                // real off-switch for web users.
                const { Capacitor } = await import('@capacitor/core');
                if (!Capacitor.isNativePlatform?.()) return;
                const { App: CapApp } = await import('@capacitor/app');
                const handle = await CapApp.addListener('appStateChange', ({ isActive }) => {
                    if (!isActive) {
                        bgStartedAt = Date.now();
                        try { localStorage.setItem('ddmau:lastActive', String(bgStartedAt)); } catch {}
                        // Defensive timer — if the resume event ever
                        // fires very late we'd still relock cleanly.
                        if (bgTimerId) clearTimeout(bgTimerId);
                        bgTimerId = setTimeout(() => { bgTimerId = null; }, idleLockMs());
                        return;
                    }
                    // isActive === true — coming back to the foreground.
                    const expired = bgStartedAt > 0 && Date.now() - bgStartedAt > idleLockMs();
                    if (bgTimerId) { clearTimeout(bgTimerId); bgTimerId = null; }
                    if (expired) {
                        // 2026-07-09: shared devices only — personal phones
                        // keep their push token across the background relock
                        // (see isSharedDevice in messaging.js).
                        try { if (isSharedDevice()) disableFcmPush(staffName); } catch {}
                        setStaffName(null);
                        setActiveTab('home');
                    } else {
                        try { localStorage.setItem('ddmau:lastActive', String(Date.now())); } catch {}
                        lastInteractionBump = Date.now();
                    }
                    bgStartedAt = 0;
                });
                // If the effect already cleaned up while these awaits were
                // resolving (fast logout→login / idle relock), remove the
                // listener immediately so it can't leak and relock later with
                // a stale staffName closure across login cycles.
                if (bridgeCancelled) { try { handle.remove?.(); } catch {} return; }
                capAppCleanup = () => { try { handle.remove?.(); } catch {} };
            } catch {
                // Not on native or plugin missing — silent, web path
                // is already handled by visibilitychange above.
            }
        })();

        return () => {
            document.removeEventListener('visibilitychange', onVisibility);
            document.removeEventListener('keydown',    resetActive);
            document.removeEventListener('touchstart', resetActive);
            document.removeEventListener('mousedown',  resetActive);
            document.removeEventListener('touchmove',  resetActive);
            window.removeEventListener('scroll',       resetActive, { capture: true });
            clearInterval(fgRelockInterval);
            if (bgTimerId) clearTimeout(bgTimerId);
            bridgeCancelled = true;
            if (capAppCleanup) capAppCleanup();
        };
    }, [staffName]);

    // 2026-08-25: gate the GPS watch — it used to run high-accuracy
    // watchPosition unconditionally on the LOCKED screen all day, and on
    // public ?tv=/?pair=/task-display kiosks (hooks run before those early
    // returns). Consumers (Recipes gate + login location auto-start) only
    // need it while someone is signed in. staffName persists in localStorage,
    // so a kiosk URL on a once-logged-in device still needs the kiosk checks.
    const geofenceEnabled = !!staffName && !tvMode && !pairMode && !taskDisplayMode;
    const { isAtDDMau, nearestLocation: geoNearestLocation, checking: geoChecking, error: geoError, retry: geoRetry, permState: geoPermState } = useGeofence(geofenceEnabled);
    // Mobile pull-down-to-refresh lives in <PullToRefreshOverlay> (module
    // scope above) — NOT here. 2026-07-27: the hook's setPullDistance fires
    // per touchmove frame, so hosting it in App re-rendered the whole app
    // per pixel of pull; only the indicator consumes its return values.
    // Pre-warm the most-likely-next chunks once the user signs in. Schedule,
    // Operations, Recipes etc. are lazy-loaded, which means tapping them
    // fires a network request mid-tap. We can fetch those chunks in the
    // background AFTER first paint so the tap-to-render transition is
    // instant. requestIdleCallback (or a 500ms fallback) ensures the
    // pre-warm doesn't compete with the main-thread work of initial
    // render.
    useEffect(() => {
        if (!staffName) return;
        const idle = window.requestIdleCallback
            ? window.requestIdleCallback(() => prewarmChunks(), { timeout: 2000 })
            : setTimeout(prewarmChunks, 500);
        return () => {
            if (window.cancelIdleCallback && typeof idle === 'number') window.cancelIdleCallback(idle);
            else clearTimeout(idle);
        };
    }, [staffName]);

    // 2026-06-13 perf (login speed) — while the user is on the PIN screen
    // (logged out), prefetch the shell + home chunks during idle so the
    // PIN-accepted → home-painted transition isn't waiting on two serial
    // chunk downloads. Runs only when logged out; cancels if they sign in
    // before idle fires (the post-login effect above + Suspense cover that).
    useEffect(() => {
        if (staffName) return;
        const idle = window.requestIdleCallback
            ? window.requestIdleCallback(() => prewarmShellChunks(), { timeout: 3000 })
            : setTimeout(prewarmShellChunks, 800);
        return () => {
            if (window.cancelIdleCallback && typeof idle === 'number') window.cancelIdleCallback(idle);
            else clearTimeout(idle);
        };
    }, [staffName]);

    // FCM push init — wire AFTER staff is logged in AND staffList is loaded.
    // The runbook says push is deployed; before this, enableFcmPush was
    // exported from messaging.js but never called, so tokens were never saved
    // and Cloud Function reminders never reached devices.
    // Foreground message handler shows an in-app toast/console log.
    // Register native/web push ONCE per signed-in user. staffList re-emits as
    // it settles on launch (length 0→N→M) used to re-fire enableFcmPush —
    // requestPermissions + register + a Firestore token write — 2-3x per launch
    // (visible in the device console). The ref caps it to one; the foreground
    // listener below is still (re)attached on every run so it stays alive.
    const pushRegisteredForRef = useRef(null);
    // 2026-12-09 push audit — "the launch registration has FINISHED for this
    // person" (any result). The self-heal waits on this, not on success: when
    // the first registration failed (bad Wi-Fi, Apple timeout) the heal was
    // switched off for the whole session — exactly when it was needed.
    const pushAttemptedForRef = useRef(null);
    // Flag skipNoChangeTx: boot saves wait for the real roster. Always true with the flag off.
    const rosterGate = rosterGateOpen(staffListReady);
    // Turned on AFTER the launch registration ended (AlertsOffScreen's button,
    // self-heal): run the effect below again so the in-app bell works now, not
    // only after the next launch.
    const [lateBind, setLateBind] = useState(0);
    useEffect(() => {
        const onBound = (e) => {
            if (!staffName || e?.detail?.staffName !== staffName) return;
            if (pushAttemptedForRef.current !== staffName || pushRegisteredForRef.current === staffName) return;
            pushRegisteredForRef.current = staffName;
            setLateBind((n) => n + 1);
        };
        window.addEventListener('ddmau:pushBound', onBound);
        return () => window.removeEventListener('ddmau:pushBound', onBound);
    }, [staffName]);
    useEffect(() => {
        if (!rosterGate) return;
        if (!staffName || !Array.isArray(staffList) || staffList.length === 0) return;
        let unsubForeground = null;
        let cancelled = false;
        (async () => {
            try {
                let registered = pushRegisteredForRef.current === staffName;
                if (!registered) {
                    const result = await enableFcmPush(staffName, staffList, setStaffList, { bootCheck: true, noPrompt: true });
                    if (cancelled) return;
                    // 2026-07-09 regression sweep: only latch the once-per-
                    // user guard when the token BINDING actually persisted
                    // to Firestore. enableFcmPush returns ok:true with
                    // persisted:false on a transient write failure — and
                    // since personal phones now KEEP their token across
                    // relocks, a failed rebind during a user switch would
                    // otherwise leave the PREVIOUS user's binding live for
                    // the whole session (their pushes on this phone).
                    // Not latching means the effect retries on the next
                    // staffList emit until the rebind sticks.
                    pushAttemptedForRef.current = staffName;
                    if (result.ok && result.persisted !== false) {
                        pushRegisteredForRef.current = staffName; registered = true;
                    } else if (result.ok) {
                        console.warn("[FCM] token acquired but persist failed — will retry:", result.persistError || result.reason);
                        registered = true; // foreground listener still useful this session
                    } else {
                        console.log("[FCM] not enabled:", result.reason);
                    }
                }
                if (registered && !cancelled) {
                    unsubForeground = await onForegroundMessage((payload) => {
                        // Read from EITHER `data` or `notification` field
                        // — same defense-in-depth as the SW. Lets the
                        // foreground display path work regardless of which
                        // payload format the Cloud Function is sending
                        // (during a deploy or with legacy senders).
                        const data = payload?.data || {};
                        const notif = payload?.notification || {};
                        const title = data.title || notif.title || "DD Mau";
                        const body  = data.body  || notif.body  || "";
                        const tag   = data.tag   || `ddmau-${Date.now()}`;
                        console.log("[FCM foreground]", title, body, payload);
                        // Kitchen-bell ding — fires whenever a push lands
                        // while the app is open. Closed-app pushes use the
                        // OS default sound (SW can't play audio).
                        playKitchenBell();
                        // 2026-12-10: while the app is on screen the in-app
                        // banner (InAppNotificationBanner) shows it — an OS
                        // notification on top would be a duplicate.
                        if (typeof document === 'undefined' || document.visibilityState !== 'visible') {
                            // showLocalNotification handles the permission gate
                            // AND falls back to the service worker: on Android
                            // the page-context constructor throws, and the old
                            // bare catch meant foreground pushes silently never
                            // appeared there (2026-08-01 bug run).
                            showLocalNotification(title, {
                                    body,
                                    // 2026-05-24 audit fix: /icon-192.png
                                    // doesnt exist in public/. Was rendering
                                    // a broken icon on the OS notification.
                                    // Use the inline SVG that the FCM SW
                                    // already serves to keep them visually
                                    // consistent.
                                    icon: "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><rect width='100' height='100' rx='20' fill='%23255a37'/><text y='70' x='50' text-anchor='middle' font-size='60'>🍜</text></svg>",
                                    tag,
                                    renotify: false,
                                    silent: true,
                                });
                        }
                    });
                }
            } catch (e) {
                console.warn("[FCM] init failed:", e);
            }
        })();
        return () => {
            cancelled = true;
            if (typeof unsubForeground === "function") unsubForeground();
        };
        // 2026-08-25: dep is the staffList IDENTITY, not its length. With
        // `?.length` the persist-failure retry was dead code — a roster emit
        // almost never changes the count, so after a transient token-bind
        // failure during a user switch the PREVIOUS user's push binding
        // stayed live all session. Every shape-hash-passing emit now retries;
        // pushRegisteredForRef keeps the happy path to one registration.
    }, [staffName, staffList, rosterGate, lateBind]);

    // ── Push self-heal (2026-12-09) ─────────────────────────────────────
    // Andrew: staff "have to log out and exit app" to get chat notifications
    // back. The effect above registers a phone once per app launch; when the
    // phone's entry later vanished from the person's record (a coworker
    // signed in on it, an admin reset) nothing restored it until the app was
    // killed. Now: every server roster update and every return to the app
    // re-checks, and re-registers this phone for whoever is signed in on it.
    // Phones/tablets in the native app only — never shared-iPad mode, never
    // web — and at most once a minute.
    useEffect(() => {
        if (!staffName) {
            // Signed out (logout or idle relock): the next sign-in, even by
            // the same person, re-checks the binding instead of trusting
            // this launch's first registration.
            pushRegisteredForRef.current = null;
            pushAttemptedForRef.current = null;
            resetAlertsScreen();   // the next login is asked again
            return;
        }
        let stopped = false;
        let busy = false;
        let lastTry = 0;
        let visTimer = null;
        const heal = async () => {
            if (stopped || busy) return;
            // The launch registration above hasn't finished for this person.
            if (pushAttemptedForRef.current !== staffName && pushRegisteredForRef.current !== staffName) return;
            if (isSharedDeviceModeEnabled()) return;
            let native = false;
            try { native = !!window.Capacitor?.isNativePlatform?.(); } catch { native = false; }
            if (!native) return;
            let deviceId = null;
            try { deviceId = localStorage.getItem(DEVICE_ID_KEY); } catch { deviceId = null; }
            let currentToken = null;
            try { currentToken = localStorage.getItem(LAST_PUSH_TOKEN_KEY); } catch { currentToken = null; }
            // Launch registration failed → the roster may still look fine
            // (an old entry) but this session never confirmed it: retry too.
            const unconfirmed = pushRegisteredForRef.current !== staffName;
            if (!unconfirmed && !deviceTokenMissing(latestStaffData(), staffName, deviceId, currentToken)) return;
            // 2026-12-22: borrowing someone else's phone/iPad — it stays theirs,
            // nothing to re-register (DeviceOwnerBanner offers "it's mine now").
            try {
                let plat = 'web';
                try { plat = window.Capacitor?.getPlatform?.() || 'web'; } catch { plat = 'web'; }
                if (deviceOwner((latestStaffData() || {}).list, staffName, currentToken, deviceId, plat)) return;
            } catch { /* unsure: try as before */ }
            if (Date.now() - lastTry < SELF_HEAL_MIN_GAP_MS) return;
            lastTry = Date.now();
            busy = true;
            try {
                const r = await enableFcmPush(staffName, undefined, undefined, { noPrompt: true });
                if (!stopped && r?.ok && r.persisted !== false) pushRegisteredForRef.current = staffName;
                console.log('[push] self-heal re-register:', r?.ok ? (r.persisted === false ? 'not saved' : 'ok') : r?.reason);
            } catch (e) {
                console.warn('[push] self-heal failed:', e?.message);
            } finally {
                busy = false;
            }
        };
        const onRoster = () => { heal(); };
        const onVis = () => {
            if (document.visibilityState !== 'visible') return;
            // Let an idle relock on resume sign the person out first.
            clearTimeout(visTimer);
            visTimer = setTimeout(heal, 2000);
        };
        // iOS often skips visibilitychange on resume — also take the app-wide
        // resume signal (fired from Capacitor's appStateChange too).
        const onResume = () => { clearTimeout(visTimer); visTimer = setTimeout(heal, 2000); };
        window.addEventListener('ddmau:staffRosterServer', onRoster);
        window.addEventListener('ddmau:pushTokenChanged', onRoster);
        window.addEventListener('ddmau:resume', onResume);
        document.addEventListener('visibilitychange', onVis);
        return () => {
            stopped = true;
            clearTimeout(visTimer);
            window.removeEventListener('ddmau:staffRosterServer', onRoster);
            window.removeEventListener('ddmau:pushTokenChanged', onRoster);
            window.removeEventListener('ddmau:resume', onResume);
            document.removeEventListener('visibilitychange', onVis);
        };
    }, [staffName]);
    // 2026-12-22 — device report for Admin → Notifications → Phones and iPads,
    // and where an Admin store-iPad switch gets picked up. Runs on the login
    // screen too (store iPads sit there). Throttled inside reportDevice.
    useEffect(() => {
        let stopped = false;
        let t = null;
        const go = (ms) => { clearTimeout(t); t = setTimeout(() => { if (!stopped) import('./data/deviceRegistry').then((m) => m.reportDevice(staffName)).catch(() => {}); }, ms); };
        go(staffName ? 15000 : 4000);   // after sign-in registration has had its go
        const onVis = () => { if (document.visibilityState === 'visible') go(3000); };
        const onPush = () => go(1500);
        document.addEventListener('visibilitychange', onVis);
        window.addEventListener('ddmau:resume', onVis);
        window.addEventListener('ddmau:pushBound', onPush);
        window.addEventListener('ddmau:deviceOwnedByOther', onPush);
        return () => {
            stopped = true;
            clearTimeout(t);
            document.removeEventListener('visibilitychange', onVis);
            window.removeEventListener('ddmau:resume', onVis);
            window.removeEventListener('ddmau:pushBound', onPush);
            window.removeEventListener('ddmau:deviceOwnedByOther', onPush);
        };
    }, [staffName]);
    // Load staff list from Firestore.
    //
    // ⚠ DISABLED 2026-05-09: legacy migration block was silently rewriting
    // every staff member's record using DEFAULT_STAFF as the base whenever
    // ANY single record was missing a `location` field — and using
    // `pin: fsMatch.pin || ds.pin` meant any record whose live pin had
    // become falsy/empty got reset to the placeholder PIN in the source
    // file. That's how Andrew's PIN reverted to 0000 and Lorena's reverted
    // to 2537 (the seed values). We removed the migration entirely and
    // now ONLY mirror the live Firestore list into local state. If a
    // schema migration is ever needed again, do it as a one-shot script
    // run from a desktop with admin credentials, NOT in the page-load path.
    useEffect(() => {
        // Andrew 2026-05-21 perf: dedup snapshot updates that only
        // bumped `lastSeen` or rotated `fcmTokens`. The /config/staff
        // doc re-emits on every staff member's app open (their
        // lastSeen ticks) and every FCM token refresh — neither
        // changes anything the UI actually reads, but each one was
        // forcing a full React tree re-render via setStaffList. The
        // shape-hash compare below skips no-op updates entirely so
        // downstream effects + memo'd routes only react to real
        // changes (name / role / access flags / availability /
        // scheduleSide / etc.).
        let prevShapeHash = '';
        // resilientSnapshot (2026-08-29, ST3): an errored roster listener
        // used to be permanently dead (see the corrected note in the error
        // handler below) — renames/access changes then never reached this
        // device until a manual refresh. prevShapeHash lives OUTSIDE the
        // attach closure so the dedup survives re-attaches.
        const stopStaff = resilientSnapshot('config/staff', (onHealthy, onError) => onSnapshot(doc(db, "config", "staff"), (docSnap) => {
            onHealthy();
            if (!docSnap.exists()) {
                // The doc not existing is still a valid "we've heard
                // back from Firestore" signal — flip ready so gated
                // effects can stop waiting. Without this, a fresh
                // project with no /config/staff doc would hang the
                // validation effect forever.
                setStaffListReady(true);
                return;
            }
            // Track the roster doc revision BEFORE the shape-hash
            // short-circuit — stamps bump `rev` without changing the
            // shape, and the admin save guard needs the latest rev.
            noteStaffSnapshot(docSnap.data());
            // Push self-heal listens for server-confirmed rosters (2026-12-09).
            if (!docSnap.metadata?.fromCache) {
                try { window.dispatchEvent(new CustomEvent('ddmau:staffRosterServer')); } catch { /* non-browser */ }
            }
            const list = docSnap.data().list;
            if (!Array.isArray(list)) {
                setStaffListReady(true);
                return;
            }
            const hash = computeStaffListShapeHash(list);
            if (hash === prevShapeHash) {
                // Same shape — still flip ready (first snapshot might
                // hash-match the placeholder).
                setStaffListReady(true);
                return;
            }
            prevShapeHash = hash;
            setStaffList(list);
            setStaffListReady(true);
        }, (err) => {
            // Error path: DON'T flip ready, so gated effects keep waiting
            // for real data rather than running against the stale
            // placeholder. NOTE (2026-08-29): the old comment here claimed
            // "the subscription will re-fire when Firestore reconnects" —
            // WRONG. An errored onSnapshot is dead forever; only
            // resilientSnapshot's re-attach brings the roster back.
            onError(err);
        }));
        return () => stopStaff();
    }, []);
    // Validate the persisted staffName against the live staffList. If admin
    // deleted the staff member while their device still had the localStorage
    // entry, force a clean logout instead of silently leaving them "signed
    // in" as a name that no longer exists (no shifts, no permissions, no
    // way to detect the orphan from the UI).
    //
    // 2026-05-27 — Bug #3 from the audit dossier. Previously this ran on
    // every staffList change INCLUDING the initial DEFAULT_STAFF
    // placeholder. A staff member added AFTER the hardcoded list was
    // written (e.g. a new hire) would not be in DEFAULT_STAFF, the
    // validation would fail on cold launch, and they'd get auto-logged
    // out before the real /config/staff snapshot landed. The
    // staffListReady gate (set when the real Firestore snapshot
    // arrives — see the staff subscription effect above) makes the
    // validation wait for real data.
    useEffect(() => {
        if (!staffName) return;
        if (!staffListReady) return;
        if (!Array.isArray(staffList) || staffList.length === 0) return;
        const exists = staffList.some(s => s.name === staffName);
        if (!exists) {
            console.warn(`[session] staffName "${staffName}" not in staffList — forcing logout`);
            setStaffName(null);
            setActiveTab("home");
        }
    }, [staffName, staffList, staffListReady]);
    // Andrew 2026-05-21: "the site is still very glitchy". Wrapped each
    // access-gate derivation in useMemo so the BOOLEAN results stabilize
    // across staffList re-emits (lastSeen ticks etc.). The useMemo body
    // still re-runs every staffList change (object reference differs),
    // but when the resulting boolean is the same React's Object.is
    // dependency check on downstream useEffect/useMemo skips them. Cuts
    // a large cascade of "no-op" effects that fired on every login/
    // sweep update.
    //
    // CRITICAL: the `isManager` const MUST stay declared BEFORE the
    // useEffect below that references it in its dep array. TDZ
    // ("Cannot access 'isManager' before initialization") broke the
    // whole app in May 2026 — leave the ordering as-is.
    const staffIsAdmin = useMemo(
        () => isAdmin(staffName, staffList),
        [staffName, staffList],
    );
    // Until the roster answers, saved access stands in for the placeholder's
    // (Release B), which fixes every gate and tile at this one point. The bounce
    // effect below rechecks real access as soon as the roster lands.
    const currentStaffRecord = useMemo(
        () => effectiveStaffRecord({
            staffList,
            staffName,
            staffListReady,
            saved: placeOn && !staffListReady ? readLastKnownAccess(staffName) : null,
        }),
        [staffList, staffName, staffListReady, placeOn],
    );
    // Operations looks the person up in the list it's given, for its access gate,
    // manager check, checklist side and labor bubble. So until the roster answers it
    // needs the same record the gates here used. Flag off: the same list as always.
    const operationsStaffList = useMemo(
        () => (placeOn && !staffListReady
            ? listWithEffectiveRecord(staffList, staffName, currentStaffRecord)
            : staffList),
        [placeOn, staffListReady, staffList, staffName, currentStaffRecord],
    );
    useEffect(() => {
        if (!placeOn || !staffName || !staffListReady) return;
        const me = (staffList || []).find(s => s.name === staffName);
        if (me) saveLastKnownAccess(me);
    }, [placeOn, staffName, staffListReady, staffList]);
    // Reports name who was signed in when the app got stuck (labels only).
    useEffect(() => {
        setReportWho(staffName ? {
            name: staffName,
            role: currentStaffRecord?.role || null,
            canViewClockedIn: currentStaffRecord?.canViewClockedIn === true,
        } : null);
    }, [staffName, currentStaffRecord]);
    // Mirror staff identity to the logger globals so every /error_logs,
    // /security_logs, and /bug_reports row carries who-was-it metadata.
    // Runs whenever the staff record changes (PIN unlock, admin rename,
    // logout). On logout (currentStaffRecord null + staffName null) we
    // clear the globals so anonymous error rows don't leak the last
    // signed-in person's name.
    useEffect(() => {
        try {
            setIdentity({
                staffId:   currentStaffRecord?.id ?? null,
                staffName: staffName ?? null,
                role:      currentStaffRecord?.role ?? (staffName ? 'staff' : 'anonymous'),
                location:  currentStaffRecord?.location ?? null,
            });
        } catch {}
    }, [staffName, currentStaffRecord]);

    // Reload reports (2026-09-09, list form 2026-11-03): a forced reload parks
    // its report because the transport that caused it is suspect. It lands in
    // error_logs once the SDK is rebuilt AND identity is set (the effect above
    // runs first), so the row says who kept reloading. It leaves the list only
    // when the write resolves, and a fixed ID keeps it to one row per reload.
    //
    // With placeRestore on, the message says whether the person is back where they
    // were, so it waits for the tab area's first paint. The required-task check can
    // hold that up on a stuck line, so the wait is capped and reports still go.
    const renderedBodyRef = useRef(null);
    const placeFlushWaitingRef = useRef(false);
    const runPlaceFlush = () => {
        if (!placeFlushWaitingRef.current) return;
        placeFlushWaitingRef.current = false;
        const now = placeNowRef.current;
        flushParkedReports({
            language: now.language,
            place: {
                tab: now.activeTab,
                subTab: now.activeTab === 'operations' ? (readInventoryPlace(now.staffName, now.store)?.subTab ?? null) : null,
                body: renderedBodyRef.current,
                msSinceBoot: pageAgeMs(),
            },
        });
    };
    useEffect(() => {
        if (!staffName) {
            renderedBodyRef.current = null;
            placeFlushWaitingRef.current = false;
            return undefined;
        }
        if (!getReliabilityFlag('placeRestore')) {
            flushParkedReports({ language });
            logDeviceSeenOncePerDay({ staffName });
            return undefined;
        }
        logDeviceSeenOncePerDay({ staffName });
        placeFlushWaitingRef.current = true;
        const id = setTimeout(runPlaceFlush, PLACE_FLUSH_MAX_WAIT_MS);
        return () => clearTimeout(id);
    }, [staffName]); // eslint-disable-line react-hooks/exhaustive-deps
    useEffect(() => {
        if (placeFlushWaitingRef.current && renderedBodyRef.current) runPlaceFlush();
    });

    // Recipes access — opt-OUT model. Default: every staff has access.
    // Admin can flip recipesAccess to FALSE to revoke a specific person.
    const hasRecipesAccess = useMemo(
        () => staffIsAdmin || !currentStaffRecord || currentStaffRecord.recipesAccess !== false,
        [staffIsAdmin, currentStaffRecord],
    );
    // Operations access — opt-IN model. Default: NO access.
    const hasOpsAccess = useMemo(
        () => staffIsAdmin || (currentStaffRecord && currentStaffRecord.opsAccess === true),
        [staffIsAdmin, currentStaffRecord],
    );
    // Manager-or-admin gate for HR-style features (tardiness, shift
    // handoff). Catches Manager / Asst Manager / Kitchen Manager / Asst
    // Kitchen Manager via role title. Shift Lead is intentionally NOT
    // included — tardy authority sits with managers.
    const isManager = useMemo(
        () => staffIsAdmin || (currentStaffRecord && isManagerRoleTitle(currentStaffRecord.role)),
        [staffIsAdmin, currentStaffRecord],
    );
    // Money-count tab access — admins + manager titles + shift leads by default,
    // overridable per-record via the Admin Panel toggle (canCountMoney).
    const canMoney = useMemo(
        () => canCountMoney(currentStaffRecord),
        [currentStaffRecord],
    );
    // Toast Help (POS how-to manual) — per-person toggle in Admin → Staff.
    const canPosHelp = useMemo(
        () => canViewPosHelp(currentStaffRecord),
        [currentStaffRecord],
    );
    // Onboarding access — tighter than isAdmin. Holds PII (SSN, W4, DL).
    // Defaults true for owners (id 40/41); everyone else needs the
    // explicit canViewOnboarding=true flag.
    const hasOnboardingAccess = useMemo(
        () => canViewOnboarding(currentStaffRecord),
        [currentStaffRecord],
    );
    // 2026-05-28 Audit #13 — memoize hiddenPages so memo-wrapped lazy
    // routes can actually skip re-renders. Before, this was computed
    // inline twice in renderV2Body() (MobileHome + AppShellV2 calls)
    // — `(currentStaffRecord && Array.isArray(...)) ? ... : []` —
    // which produced a fresh `[]` reference on every render when the
    // staff had no hidden pages. React.memo's shallow compare saw a
    // changed prop and re-rendered the whole route subtree.
    // 2026-07-27: prevHiddenPagesRef declared ABOVE the memo that reads it
    // (TDZ house rule) — .filter() mints a NEW array identity on every
    // roster tick (currentStaffRecord changes on any lastSeen update), so
    // for staff who DO have hidden pages the memo still defeated every
    // child memo downstream. Returning the previous array when contents
    // are join-equal keeps the reference stable.
    const prevHiddenPagesRef = useRef(EMPTY_ARRAY);
    const hiddenPages = useMemo(
        () => {
            if (!currentStaffRecord || !Array.isArray(currentStaffRecord.hiddenPages)) return EMPTY_ARRAY;
            // Whitelist against HIDEABLE_PAGES (2026-07-26 audit L2): the
            // AdminPanel only offers those ids, but a hand-edited/imported
            // record with e.g. 'schedule' or 'home' in the array would
            // remove the tab from every nav with no route guard noticing.
            const ok = new Set(HIDEABLE_PAGES.map(p => p.id));
            const clean = currentStaffRecord.hiddenPages.filter(id => ok.has(id));
            const next = clean.length ? clean : EMPTY_ARRAY;
            const prev = prevHiddenPagesRef.current;
            if (prev !== next && prev.length === next.length && prev.every((id, i) => id === next[i])) {
                return prev;
            }
            prevHiddenPagesRef.current = next;
            return next;
        },
        [currentStaffRecord],
    );
    // Guard: if a non-admin restored a session that landed on admin/labor,
    // bounce them back to Home. Otherwise the tab gate hides the content
    // and they see a blank screen + a sidebar item highlighted that they
    // don't have permission for.
    useEffect(() => {
        if (!staffName) return;
        // 2026-09-02 whole-app audit: NEVER evaluate access against the
        // DEFAULT_STAFF placeholder. On every reload (incl. deploy
        // broadcasts) this effect ran before the live /config/staff
        // snapshot, saw no opsAccess/canCountMoney/etc. on the seed data,
        // and silently bounced kitchen iPads off Operations to Home —
        // fleet-wide, on every deploy. Same gate as the Bug #3 fix below;
        // the effect re-runs with real flags once staffListReady flips.
        if (!staffListReady) return;
        if ((activeTab === "admin" || activeTab === "labor" || activeTab === "menuscreens" || activeTab === "health" || activeTab === "errorreport" || activeTab === "labels") && !staffIsAdmin) {
            setActiveTab("home");
        }
        // money count is manager/shift-lead/admin (canCountMoney) — bounce others.
        if (activeTab === "moneycount" && !canMoney) {
            setActiveTab("home");
        }
        if (activeTab === "toasthelp" && !canPosHelp) {
            setActiveTab("home");
        }
        // tardies + handoff are manager-or-admin only — same defensive bounce.
        if ((activeTab === "tardies" || activeTab === "handoff") && !isManager) {
            setActiveTab("home");
        }
        // operations + recipes are toggle-gated — bounce if access was revoked
        // mid-session (admin flipped a toggle while the staff member was on
        // that tab).
        if (activeTab === "operations" && !hasOpsAccess) setActiveTab("home");
        if (activeTab === "recipes" && !hasRecipesAccess) setActiveTab("home");
        // Onboarding holds PII — same defensive bounce if access removed.
        if (activeTab === "onboarding" && !hasOnboardingAccess) setActiveTab("home");
    }, [staffName, staffListReady, staffIsAdmin, isManager, canMoney, canPosHelp, hasOpsAccess, hasRecipesAccess, hasOnboardingAccess, activeTab]);
    // 2026-08-25 (Yulissa) — staff ASSIGNED to both stores (staff record
    // location 'both') get the same header toggle admins have, limited to
    // webster ↔ maryland (never the 'both' view: page after page treats
    // 'both' as "fall back to webster", which silently pointed her sticker
    // prints at the WEBSTER printer while she stood in Maryland). Their
    // effective location is the toggled one, clamped to a real store.
    // Live-sync the assigned location: if an admin edits a staffer's
    // location while they're signed in (single store → 'both' or back),
    // pick it up from the live staff record instead of waiting for the
    // next login (staffLocation is otherwise only set in handleSelectStaff).
    const liveAssignedLocation = currentStaffRecord?.location;
    useEffect(() => {
        if (!liveAssignedLocation || liveAssignedLocation === staffLocation) return;
        setStaffLocation(liveAssignedLocation);
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [liveAssignedLocation]);
    const staffWorksBoth = !staffIsAdmin && staffLocation === 'both';
    const canToggleLocation = staffIsAdmin || staffWorksBoth;
    const effectiveLocation = staffIsAdmin
        ? activeLocation
        : staffWorksBoth
            ? (activeLocation === 'maryland' ? 'maryland' : 'webster')
            : staffLocation;
    placeNowRef.current = { staffName, activeTab, language, store: effectiveLocation };

    // ── Auto-start at the physical location (2026-07-15, Andrew: "whoever has
    // both locations available … start at the location it's at. the recipe tab
    // has a geo fence you can use.") ────────────────────────────────────────
    // For toggle users (admins, who can flip webster/maryland/both), when a
    // store-level GPS fix lands right after login — and before they've manually
    // picked a location this session — jump the active location to the store
    // they're standing in, instead of the hardcoded 'webster' default. Runs
    // ONCE per login; a manual toggle or being off-site leaves their choice
    // alone. Bonus: this points the printer keep-awake at the right store
    // automatically (a device parked on 'both' warms nothing).
    const geoStartAppliedRef = useRef(false);
    const manualLocationRef = useRef(false);
    useEffect(() => {
        if (!staffName || !canToggleLocation) return;
        if (geoStartAppliedRef.current || manualLocationRef.current) return;
        if (geoNearestLocation !== 'webster' && geoNearestLocation !== 'maryland') return;
        geoStartAppliedRef.current = true;
        setActiveLocation(prev => (prev === geoNearestLocation ? prev : geoNearestLocation));
    }, [staffName, canToggleLocation, geoNearestLocation]);

    // ── Printer keep-awake (2026-07-14, Andrew: "build a keep awake during
    // 10am–8pm") ──────────────────────────────────────────────────────────────
    // The Brother QL-820NWB (and Epson) auto-sleep; the FIRST sticker after an
    // idle gap pays a multi-second wake. Measured on the store LAN: awake connect
    // ≈130–300ms, so keeping the printer awake makes every print instant. During
    // business hours (10:00–20:00 Central), while this STORE device is
    // foregrounded, ping the kitchen printer(s) every 90s with the existing
    // READ-ONLY wake (warmPrintConfigs → IPP Get-Printer-Attributes / HTTP GET —
    // it never submits a print job). Bounded + cheap. No-op on web (can't reach a
    // LAN printer), off-hours, backgrounded, or when no single store is selected
    // (e.g. an admin viewing "both").
    // Resolve WHICH store's printer to keep warm — and keep it warm even when
    // logged out or viewing 'both'. 2026-07-15, Andrew: "when i login and
    // connect the printer (~30s) then logout and relogin i have to wait again."
    // Cause: the keep-awake used effectiveLocation, which falls back to
    // staffLocation on the login screen — and if that's 'both' the keep-awake
    // stopped, so the printer slept in the logged-out gap and the next login
    // paid the full wake again. Fix: fall back to the geofenced store, then the
    // last-used store (persisted), so a store device keeps its printer awake
    // across logout/login regardless of who is (or isn't) signed in.
    const warmLocation =
        (effectiveLocation === 'webster' || effectiveLocation === 'maryland') ? effectiveLocation
        : (geoNearestLocation === 'webster' || geoNearestLocation === 'maryland') ? geoNearestLocation
        : (activeLocation === 'webster' || activeLocation === 'maryland') ? activeLocation
        : (staffLocation === 'webster' || staffLocation === 'maryland') ? staffLocation
        : null;
    // 2026-07-22 (sticker audit M7) — react to the shared-iPad toggle LIVE.
    // Both effects below read isSharedDeviceModeEnabled() when they run;
    // without this generation counter, flipping the toggle mid-session left
    // the old cadence and NO wake lock until the app was relaunched. The
    // setSharedDeviceMode() in messaging.js fires this event.
    const [sharedModeGen, setSharedModeGen] = useState(0);
    useEffect(() => {
        const onChange = () => setSharedModeGen(g => g + 1);
        window.addEventListener('ddmau:sharedModeChanged', onChange);
        return () => window.removeEventListener('ddmau:sharedModeChanged', onChange);
    }, []);

    useEffect(() => {
        let isNative = false;
        try { isNative = window?.Capacitor?.isNativePlatform?.() === true; } catch { /* ignore */ }
        const loc = warmLocation;
        if (!isNative || (loc !== 'webster' && loc !== 'maryland')) return;
        const inBusinessHours = () => {
            try {
                const h = Number(new Intl.DateTimeFormat('en-US', {
                    timeZone: 'America/Chicago', hour: '2-digit', hourCycle: 'h23',
                }).format(new Date()));
                return h >= 10 && h < 20; // 10:00–19:59 Central
            } catch { return true; }
        };
        let cancelled = false;
        const ping = async () => {
            if (cancelled) return;
            try { if (document.visibilityState !== 'visible') return; } catch { /* ignore */ }
            if (!inBusinessHours()) return;
            try {
                const { warmPrintConfigs } = await import('./data/labelPrinting');
                warmPrintConfigs(loc); // read-only wake of the kitchen Epson + Brother
            } catch (e) { console.warn('printer keep-awake failed:', e?.message); }
        };
        ping(); // wake right away if we're already in the window
        // 2026-07-15 — Andrew: "printer still takes a while to load." Root
        // cause: this ran every 90s, but the printers' network sleep is
        // shorter than that, so they napped BETWEEN pings and were asleep
        // whenever someone opened a print modal — paying the multi-second
        // wake every time. Drop to 25s (matches the in-modal keep-alive) so
        // during business hours the printer genuinely never sleeps while the
        // app is foregrounded. Pings are read-only (IPP attrs / HTTP GET),
        // tiny, and throttled per-IP. A designated SHARED iPad is the always-
        // on LAN device (Andrew: "use that ipad to keep the printer working
        // so when phones try to print it's fast too") — it's plugged in and
        // stays put, so it warms a touch harder (15s) and holds a screen wake
        // lock (below) so it never backgrounds. Every phone/tablet printing
        // on the same store Wi-Fi lands on the printer the iPad kept awake.
        const intervalMs = isSharedDeviceModeEnabled() ? 15 * 1000 : 25 * 1000;
        const id = setInterval(ping, intervalMs);
        const onVis = () => { try { if (document.visibilityState === 'visible') ping(); } catch { /* ignore */ } };
        try { document.addEventListener('visibilitychange', onVis); } catch { /* ignore */ }
        return () => {
            cancelled = true;
            clearInterval(id);
            try { document.removeEventListener('visibilitychange', onVis); } catch { /* ignore */ }
        };
    }, [warmLocation, sharedModeGen]);

    // ── Shared-iPad screen wake lock (2026-07-15) ───────────────────────────
    // The printer keep-awake above can only ping while the app is foregrounded
    // — iOS suspends JS timers the moment the iPad locks or the app backgrounds.
    // On a DESIGNATED shared iPad (the always-on store device) we hold a screen
    // Wake Lock during business hours so the screen never dims/locks, the app
    // stays foregrounded, and the keep-awake keeps running all day. That turns
    // the shared iPad into a reliable printer heartbeat for the whole LAN, so a
    // phone printing over the same Wi-Fi hits an already-warm printer. Web
    // standard (navigator.wakeLock) — NO native plugin, so it ships over OTA.
    // Only on shared iPads (a personal iPhone must be free to sleep normally).
    useEffect(() => {
        if (!isSharedDeviceModeEnabled()) return;
        if (warmLocation !== 'webster' && warmLocation !== 'maryland') return;
        if (!('wakeLock' in navigator)) return;
        let sentinel = null;
        let cancelled = false;
        const inHours = () => {
            try {
                const h = Number(new Intl.DateTimeFormat('en-US', {
                    timeZone: 'America/Chicago', hour: '2-digit', hourCycle: 'h23',
                }).format(new Date()));
                return h >= 10 && h < 20;
            } catch { return true; }
        };
        const acquire = async () => {
            if (cancelled) return;
            try {
                if (document.visibilityState !== 'visible' || !inHours()) return;
                if (sentinel) return; // already held
                sentinel = await navigator.wakeLock.request('screen');
                sentinel.addEventListener('release', () => { sentinel = null; });
            } catch { /* denied / off-gesture — harmless, printer keep-awake still runs */ }
        };
        const release = async () => {
            try { if (sentinel) { const s = sentinel; sentinel = null; await s.release(); } } catch { /* ignore */ }
        };
        acquire();
        // iOS releases the lock whenever the page hides — re-acquire on return.
        const onVis = () => { if (document.visibilityState === 'visible') acquire(); };
        try { document.addEventListener('visibilitychange', onVis); } catch { /* ignore */ }
        // Re-check every 5 min so the lock is dropped after 8pm and re-taken at 10am.
        const tick = setInterval(() => { inHours() ? acquire() : release(); }, 5 * 60 * 1000);
        return () => {
            cancelled = true;
            clearInterval(tick);
            try { document.removeEventListener('visibilitychange', onVis); } catch { /* ignore */ }
            release();
        };
    }, [warmLocation, sharedModeGen]);

    const handleSelectStaff = (name) => {
        const staff = staffList.find(s => s.name === name);
        // Test-mode staff never get a real session: back up the device and
        // reload into test mode before anything stamps or saves.
        if (!TEST_MODE && isTestModeStaff(staff) && !isAdminId(staff?.id)) {
            enterTestMode(staff);
            return;
        }
        // Read before anything changes. A different person has their own record.
        const savedTab = getReliabilityFlag('placeRestore') ? readMainTab(name) : null;
        setStaffName(name);
        const loc = staff?.location || "webster";
        setStaffLocation(loc);
        setActiveLocation(loc === "both" ? "webster" : loc);
        // New login → let the geofence auto-start re-apply (and clear any
        // prior manual-toggle latch). If GPS puts them at a store, the
        // auto-start effect overrides the default above within a few seconds.
        geoStartAppliedRef.current = false;
        manualLocationRef.current = false;
        // A push-notification deep link that arrived while locked wins over
        // homeView — the whole point of tapping "New chat message" is to
        // land in Chat, not on Home (2026-07-26 platform audit H1).
        const parked = pendingDeepLinkRef.current;
        pendingDeepLinkRef.current = null;
        if (parked) {
            setActiveTab(parked);
            return;
        }
        if (savedTab) {
            setActiveTab(savedTab);
            return;
        }
        // Per-staff Home view override: if admin set this person's homeView
        // to a specific tab (e.g. 'schedule', 'recipes'), land them on that
        // tab. Empty / 'auto' / 'home' → default Home behavior. Admins can
        // change a staff member's home view from Admin → Edit staff or from
        // the Bulk Tag modal.
        const tab = (staff?.homeView && staff.homeView !== 'auto' && staff.homeView !== 'home')
            ? staff.homeView
            : "home";
        setActiveTab(tab);
    };
    // 2026-06-02 — Andrew: "if i add a default tab in the bulk edit it
    // doesnt let you leave that tab."
    //
    // Root cause of the "stuck" feeling: the previous version of this
    // effect re-fired any time activeTab became 'home' AND any time the
    // currentStaffRecord identity changed (which happens on every
    // /config/staff snapshot — i.e. whenever any other admin edited
    // anything on the staff list, like a bulk tag sweep). The comment
    // claimed the redirect was "one-shot" but it wasn't: tapping the
    // Home tab always snapped you back to homeView, and an unrelated
    // staff-list update while you sat on the Home page could yank you
    // off Home into homeView with no user input.
    //
    // The bulk-edit sweep made this very visible: admin sets "Schedule
    // home" for a batch of staff, the snapshot pushes to every connected
    // device, and whichever staff happened to be ON the Home tab at
    // that moment got yanked to Schedule with no chance to tap their
    // way out (the next render fired the effect again the moment they
    // tried to navigate back).
    //
    // Fix: removed the in-session Home redirect entirely. handleSelectStaff
    // (line ~1264) still lands the staff on their homeView at SIGN-IN —
    // that's the genuine "preferred landing" use case. After sign-in,
    // Home tab means Home; the user is free to navigate anywhere; and
    // a bulk-edit snapshot can no longer yank them mid-task. If the
    // owner ever wants a per-staff "always redirect Home → X" mode
    // back, do it as an opt-in setting separate from homeView and
    // pair it with a one-shot ref so it does not fire on snapshot
    // refresh.

    // ── Required-task interceptor ───────────────────────────────────────
    // After PIN unlock, check if the current staffer has any BLOCKING
    // required tasks in /required_tasks. If so, the v2 shell is replaced
    // by the full-screen RequiredTaskFlow until each task is completed
    // or skipped (where allowed).
    //
    // Two effect responsibilities:
    //   1. Auto-resolve tasks whose autoComplete predicate passes against
    //      the current staff record. This catches the case where a staffer
    //      sets availability via the Schedule tab AFTER the task was
    //      pushed but before they hit the gate — the task closes itself
    //      so we don't make them stare at "set your availability" when
    //      they already did.
    //   2. Fetch the remaining pending+blocking tasks and stash the
    //      count + a re-fetch trigger so the conditional render below
    //      knows whether to show the flow.
    //
    // We refetch on staffName change and on every staffList update so
    // that admin actions (push a new campaign, cancel a pending task)
    // propagate without requiring the staffer to re-sign-in.
    const [requiredTaskTick, setRequiredTaskTick] = useState(0);
    const [pendingBlockingCount, setPendingBlockingCount] = useState(null); // null = unchecked
    // gateBypassed: temporary pass-through when a task component fires
    // a navigate event with { fromRequiredTask: true }. Lets the user
    // reach the destination tab (e.g. Schedule for availability) to
    // actually do the work that satisfies the task. Bypass is per-
    // session — resets every staffName change (sign-in/out), so the
    // gate re-evaluates fresh on the next login. (Bug 2026-05-20 —
    // before this, tapping "Open availability editor" did nothing
    // because the gate kept rendering over Schedule.)
    const [gateBypassed, setGateBypassed] = useState(false);
    useEffect(() => { setGateBypassed(false); }, [staffName]);
    // ── Optimistic gate seed (2026-07-14 login-speed audit) ──────────
    // The blocking-task check below is a Firestore round-trip that USED to
    // hold the whole home behind a spinner on EVERY login — the single
    // biggest PIN→home delay — even though required_tasks is empty for
    // ~everyone. We remember, per staffer, whether their LAST check was
    // clear: if so, paint home instantly and re-verify in the background
    // (if a new blocking task turns up, the flow still slams down). New
    // staff and anyone previously blocked keep the hard spinner block, so
    // required onboarding/policy tasks are never skippable on first login.
    const RT_CLEAR_KEY = (n) => 'ddmau:rtclear:' + n;
    useEffect(() => {
        if (!staffName) { setPendingBlockingCount(null); return; }
        let clear = false;
        try { clear = localStorage.getItem(RT_CLEAR_KEY(staffName)) === '1'; } catch { /* private mode */ }
        setPendingBlockingCount(clear ? 0 : null);
    }, [staffName]);
    useEffect(() => {
        if (!staffName) return;
        let cancelled = false;
        (async () => {
            try {
                // Import scoped inside the effect so the requiredTasks
                // module is only loaded when we actually need it (post-PIN).
                // 2026-07-09 startup audit W2: ONE fetch, shared with the
                // auto-resolver. This effect gates the whole home render
                // (TabLoading until it settles) and used to run the same
                // server query twice serially — a full extra round trip
                // on every unlock, the single biggest PIN→home cost.
                const mod = await import('./data/requiredTasks');
                if (cancelled) return;
                const pending = await mod.fetchPendingTasksFor(staffName);
                if (cancelled) return;
                let resolvedIds = [];
                if (currentStaffRecord && pending.length > 0) {
                    resolvedIds = await mod.autoResolveTasksFor(currentStaffRecord, pending);
                }
                if (cancelled) return;
                const blocking = pending.filter(
                    t => t.blockApp === true && !resolvedIds.includes(t.id)
                ).length;
                setPendingBlockingCount(blocking);
                // Remember whether this staffer is clear so the NEXT login
                // can paint home instantly (see the optimistic seed above).
                try { localStorage.setItem(RT_CLEAR_KEY(staffName), blocking > 0 ? '0' : '1'); } catch { /* private mode */ }
            } catch (e) {
                console.warn('required-task check failed:', e);
                // Fail-open, but never override an optimistic home already
                // painted (which would flash a spinner over a live screen).
                setPendingBlockingCount(prev => (prev === null ? 0 : prev));
            }
        })();
        return () => { cancelled = true; };
    }, [staffName, currentStaffRecord, requiredTaskTick]);

    // Listen for in-app navigation events from task components.
    // RequiredTaskAvailability dispatches one when the user taps
    // "Open availability editor" — we switch the active tab and
    // close out of the flow.
    // 2026-07-26 platform audit H1: a push tap that lands while the app is
    // LOCKED (cold launch, or idle-relocked — i.e. most taps) used to be
    // clobbered: setActiveTab ran, but handleSelectStaff then overwrote it
    // with homeView/'home' on unlock, so "New chat message" taps dumped
    // staff on Home. Park the routed tab here; unlock consumes it in
    // preference to homeView. Read through a ref because the listener
    // below mounts once with empty deps.
    const pendingDeepLinkRef = useRef(null);
    const staffNameForNavRef = useRef(staffName);
    useEffect(() => { staffNameForNavRef.current = staffName; }, [staffName]);
    useEffect(() => {
        const handler = (ev) => {
            const tab = ev?.detail?.tab;
            if (tab) {
                setActiveTab(tab);
                // Not logged in yet → remember the target for the unlock.
                if (!staffNameForNavRef.current) pendingDeepLinkRef.current = String(tab);
            }
            // Required-task escape hatch: when a task component asks
            // us to navigate to do the work elsewhere, drop the gate
            // for the rest of this session so the user can complete
            // the task in context (e.g. fill availability in Schedule).
            if (ev?.detail?.fromRequiredTask) setGateBypassed(true);
        };
        window.addEventListener('ddmau:navigate', handler);
        return () => window.removeEventListener('ddmau:navigate', handler);
    }, []);

    // 2026-06-16 (#1): route notification TAPS to the right tab. Three paths,
    // all funneled into the 'ddmau:navigate' window event above (→ setActiveTab):
    //   • native (iOS/Android): pushNotificationActionPerformed → data.deepLink
    //   • web/PWA already open:  the FCM service worker postMessages
    //                            { type:'ddmau:navigate', tab }
    //   • web/PWA cold open:     the SW opens /?deepLink=<tab>; parse at boot
    // We deliberately DON'T set fromRequiredTask, so a push can't bypass the
    // required-task gate. Setting activeTab pre-login is harmless — the lock
    // screen renders regardless and the tab shows once they unlock.
    useEffect(() => {
        const go = (rawTab) => {
            if (!rawTab) return;
            // 2026-08-11 (chat forensics C4) — a chat push may arrive as the
            // composite 'chat:{chatId}'. Split it: the conversation id parks
            // in the chatDeepLink store (ChatCenter consumes it on mount, or
            // live via the ddmau:open-chat event), and the navigate event
            // carries the plain 'chat' tab so the required-task gate + tab
            // router see exactly what they always saw.
            // 2026-08-18 — 'training:{moduleId}' (assignment DMs / reminder
            // pushes) parks the module the same way; TrainingHub consumes it.
            const tr = parseTrainingDeepLink(rawTab);
            if (tr.moduleId) setPendingTrainingOpen(tr.moduleId);
            const { tab, chatId } = parseChatDeepLink(tr.moduleId ? tr.tab : rawTab);
            if (chatId) setPendingChatOpen(chatId);
            if (tab) window.dispatchEvent(new CustomEvent('ddmau:navigate', { detail: { tab: String(tab) } }));
        };
        let unsubNative = () => {};
        onPushTapNavigate(go).then((fn) => { unsubNative = fn || (() => {}); }).catch(() => {});
        const onSwMessage = (e) => {
            if (e?.data?.type === 'ddmau:navigate' && e.data.tab) go(e.data.tab);
        };
        try { navigator.serviceWorker?.addEventListener?.('message', onSwMessage); } catch {}
        try {
            const dl = new URLSearchParams(window.location.search).get('deepLink');
            if (dl) {
                // Defer one tick so the 'ddmau:navigate' listener (effect above)
                // is attached before we dispatch the cold-open target.
                setTimeout(() => go(dl), 0);
                const url = new URL(window.location.href);
                url.searchParams.delete('deepLink');
                window.history.replaceState({}, '', url.pathname + url.search + url.hash);
            }
        } catch {}
        return () => {
            try { unsubNative(); } catch {}
            try { navigator.serviceWorker?.removeEventListener?.('message', onSwMessage); } catch {}
        };
    }, []);

    // ── PWA install auto-detection ─────────────────────────────────────
    // When the app boots in standalone display mode (i.e. opened from
    // a home-screen icon, not a browser tab), stamp pwaInstalled=true
    // on the current staffer's record. The required-task framework's
    // install_pwa autoComplete predicate reads this flag, so any
    // staffer who has the app on their home screen on ANY device gets
    // the install gate to close itself automatically.
    //
    // Why this matters: on iPhone, web push notifications ONLY fire
    // when the PWA is installed to the home screen. The gate forces
    // that install; this effect closes the gate as soon as it has
    // happened, so staff don't see "install the app" after they
    // already did.
    //
    // Idempotent: writes only on the false→true transition. Subsequent
    // standalone-mode launches are no-ops (no Firestore write).
    useEffect(() => {
        if (!rosterGate) return;
        if (!staffName || !currentStaffRecord) return;
        if (currentStaffRecord.pwaInstalled === true) return;
        const isStandalone = (
            (typeof window !== 'undefined') && (
                (window.matchMedia?.('(display-mode: standalone)')?.matches === true)
                || (window.navigator?.standalone === true)
                // Native iOS/Android app shell: display-mode is never
                // 'standalone' inside the WebView, so without this the
                // install_pwa gate is UNSATISFIABLE for native-app users and
                // would lock them out. Treat the native app as installed.
                || (window.Capacitor?.isNativePlatform?.() === true)
            )
        );
        if (!isStandalone) return;
        let cancelled = false;
        // 2026-07-09 startup audit W4: defer 5s — same reasoning as the
        // lastSignInAt stamp below. This is a one-time audit flag; it
        // must not contend with the unlock-gating queries.
        const timer = setTimeout(() => { (async () => {
            try {
                // TRANSACTION, not getDoc→setDoc. The plain read-modify-
                // write here (v1.0.227) raced admin roster edits: a phone
                // that read the list moments before a rename and wrote it
                // back moments after silently REVERTED the rename — this
                // reverted a dozen renames on install day (2026-07-11).
                // The txn re-reads on the server and patches one record.
                const { runTransaction } = await import('firebase/firestore');
                await runTransaction(db, async (tx) => {
                    const ref = doc(db, 'config', 'staff');
                    const snap = await tx.get(ref);
                    if (!snap.exists()) return;
                    const data = snap.data() || {};
                    const list = data.list || [];
                    const next = list.map(s => s && s.name === staffName
                        ? { ...s, pwaInstalled: true, pwaInstalledAt: new Date().toISOString(), pwaInstalledMethod: 'auto' }
                        : s);
                    tx.set(ref, { list: next, rev: nextStaffRev(data) });
                });
            } catch (e) {
                console.warn('pwa install auto-detect write failed:', e);
            }
        })(); }, 5000);
        return () => { cancelled = true; clearTimeout(timer); };
    }, [staffName, currentStaffRecord?.pwaInstalled, rosterGate]);

    // ── Last-sign-in stamp (Andrew 2026-05-27) ─────────────────────────
    // The StaffUsageAudit panel was reading fcmTokens[].lastSeen as a
    // "last seen" signal, but that field only ticks when enableFcmPush()
    // SUCCEEDS at acquiring a token — so a staffer who signs in on
    // desktop, declines push, opens an iOS Safari tab instead of the
    // installed PWA, etc. ends up showing a stale timestamp (or none
    // at all). Symptom: "Brandon logged in today but it says 5 days
    // ago" — exactly that case.
    //
    // Fix: stamp a true lastSignInAt on the staff doc whenever a
    // staffName binds in this session, independent of push state. This
    // is the canonical "we saw this person open the app" timestamp.
    // Debounced via an in-doc check (skip if < 30 min old) so multiple
    // mounts inside a single session don't cause repeat writes.
    // Also stamps lastSignInPlatform / lastSignInStandalone so admins
    // can tell at a glance whether the staffer is opening the PWA or a
    // browser tab.
    useEffect(() => {
        if (!rosterGate) return;
        if (!staffName || !currentStaffRecord) return;
        let cancelled = false;
        // 2026-07-09 startup audit W4: wait 5s before this stamp. It does
        // a full read-modify-write of the (large) config/staff doc at the
        // exact moment the required-task gate queries are racing to
        // unblock the home render; nothing about an audit timestamp is
        // urgent, and the 30-min debounce already tolerates delay.
        const timer = setTimeout(() => { (async () => {
            try {
                // Skip if we've stamped within the last 30 min — keeps
                // writes to roughly one per real session.
                const prev = currentStaffRecord.lastSignInAt;
                if (prev) {
                    const ms = typeof prev === 'number' ? prev : Date.parse(prev);
                    if (Number.isFinite(ms) && Date.now() - ms < 30 * 60 * 1000) return;
                }
                // React's record never holds this stamp, so after a reload the
                // check above always passes. This device's own record does.
                const skipNoChange = getReliabilityFlag(SKIP_NO_CHANGE_FLAG);
                if (skipNoChange && signInStampedRecently(staffName)) return;
                // TRUE only inside the downloaded native app (Capacitor iOS/
                // Android wrapper). standalone below stays broader (also true
                // for a home-screen PWA) for backward compat — the admin usage
                // audit uses lastSignInNative to tell "downloaded the app" apart
                // from "web / PWA in a browser".
                const isNative = (window.Capacitor?.isNativePlatform?.() === true);
                const standalone = (
                    (window.matchMedia?.('(display-mode: standalone)')?.matches === true)
                    || (window.navigator?.standalone === true)
                    || isNative
                );
                const ua = window.navigator?.userAgent || '';
                // Coarse platform tag — keeps the admin audit's
                // "where did they sign in from?" column readable.
                const platform = /iPhone|iPad|iPod/i.test(ua) ? 'iOS'
                    : /Android/i.test(ua) ? 'Android'
                    : /Mac OS X|Macintosh/i.test(ua) ? 'Mac'
                    : /Windows/i.test(ua) ? 'Windows'
                    : 'other';
                // TRANSACTION, not getDoc→setDoc — same rename-revert
                // race as the pwaInstalled stamp above (this stamp runs
                // on EVERY sign-in, so it was the main clobber vector).
                const { runTransaction } = await import('firebase/firestore');
                let stampedAt = null;
                await runTransaction(db, async (tx) => {
                    stampedAt = null;
                    const ref = doc(db, 'config', 'staff');
                    const snap = await tx.get(ref);
                    if (!snap.exists()) return;
                    const data = snap.data() || {};
                    const list = data.list || [];
                    // 2026-08-25: re-check the 30-min debounce against the
                    // SERVER record. The pre-check above reads React state,
                    // but lastSignIn* is now excluded from the staffList
                    // shape-hash, so this client never sees its own stamp —
                    // a shared-iPad sign-out/sign-in within one session
                    // would otherwise double-write this large doc.
                    const meLive = list.find(s => s && s.name === staffName);
                    const livePrev = meLive?.lastSignInAt;
                    if (livePrev) {
                        const liveMs = typeof livePrev === 'number' ? livePrev : Date.parse(livePrev);
                        if (Number.isFinite(liveMs) && Date.now() - liveMs < 30 * 60 * 1000) {
                            stampedAt = liveMs;
                            return;
                        }
                    }
                    if (meLive) stampedAt = Date.now();
                    const next = list.map(s => s && s.name === staffName
                        ? {
                            ...s,
                            lastSignInAt: Date.now(),
                            lastSignInPlatform: platform,
                            lastSignInStandalone: standalone,
                            lastSignInNative: isNative,
                            // Bundle version at sign-in — on native this is the OTA
                            // bundle actually running, so the usage audit can spot
                            // devices stuck on old versions.
                            lastSignInVersion: typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '',
                            // Explicit shared-iPad mode flag (secret 10s hold on the
                            // home greeting) — lets the usage audit identify sign-ins
                            // from the counter iPads.
                            lastSignInShared: isSharedDeviceModeEnabled(),
                        }
                        : s);
                    tx.set(ref, { list: next, rev: nextStaffRev(data) });
                });
                if (skipNoChange && stampedAt) markSignInStamped(staffName, stampedAt);
            } catch (e) {
                console.warn('lastSignInAt write failed (non-fatal):', e);
            }
        })(); }, 5000);
        return () => { cancelled = true; clearTimeout(timer); };
    }, [staffName, currentStaffRecord?.id, rosterGate]);

    // ── Stable handler identities (2026-07-27) ──────────────────────────
    // AppShellV2 / MobileHome / HomeV2 / DownloadAppGate are memo-wrapped;
    // a fresh inline arrow per render would defeat their shallow compare
    // on every App re-render (roster lastSeen ticks). These MUST stay up
    // here with the unconditional hooks — early-return branches start
    // right below (tvMode etc.), and hooks after an early return break
    // rules-of-hooks. Setter-only bodies use functional updates so the
    // dep arrays stay empty (identity never churns).
    // 2026-08-19 — the in-app bell drawer hands us the raw deepLink string
    // ('training:m18', 'chat:abc'); split it the same way push taps do
    // (see go() above) so a composite link never becomes a bogus tab.
    const handleNavigate = useCallback((raw) => {
        const tr = parseTrainingDeepLink(raw);
        if (tr.moduleId) setPendingTrainingOpen(tr.moduleId);
        const { tab, chatId } = parseChatDeepLink(tr.moduleId ? tr.tab : raw);
        if (chatId) setPendingChatOpen(chatId);
        if (tab) setActiveTab(tab);
    }, []);
    const handleBellClick = useCallback(() => setActiveTab('schedule'), []);
    const handleForceRefresh = useCallback(() => forceRefresh(), []);
    const handleLanguageToggle = useCallback(
        () => setLanguage(l => (l === 'en' ? 'es' : 'en')),
        [],
    );
    // staffName in deps: logout must drop the CURRENT staff's FCM token,
    // not a stale closure's.
    const handleLogout = useCallback(() => {
        // 2026-05-24 audit fix: same FCM cleanup as onSignOut.
        try { disableFcmPush(staffName); } catch {}
        // 2026-08-25 — the Recipes first-paint cache held the ENTIRE
        // confidential recipe book in plaintext localStorage after logout
        // (readable via devtools with no PIN). Clear it on sign-out; the
        // next signed-in open re-seeds it from the live doc.
        try { localStorage.removeItem('ddmau:recipes:v1'); } catch {}
        // Stage B (2026-12-09): the PIN pass belongs to whoever signed in.
        try { localStorage.removeItem('ddmau:pinPass'); } catch {}
        setStaffName(null);
        setActiveTab('home');
        // (2026-06-24: reload-on-logout workaround removed — the
        // geometry keypad hit-tests correctly on every mount, so
        // login is instant again. See onSignOut above.)
    }, [staffName]);
    // Location cycle — admins can flip between webster / maryland / both;
    // staff are pinned to their assigned location (no-op when not admin).
    // Functional update reads the CURRENT location so activeLocation can
    // stay out of the deps.
    const handleLocationChange = useCallback(() => {
        if (!canToggleLocation) return;
        // A deliberate toggle wins over the geofence auto-start
        // for the rest of this session.
        manualLocationRef.current = true;
        // Admins can also view 'both'; both-store STAFF flip between the two
        // real stores only (every page + the printers need a concrete store).
        setActiveLocation(prev => {
            if (staffIsAdmin) {
                const cycle = ['webster', 'maryland', 'both'];
                const idx = cycle.indexOf(prev);
                return cycle[(idx + 1) % cycle.length];
            }
            // Non-admin (TG3, 2026-08-29): cycle from the CLAMPED base. A
            // stale 'both' (or any unknown) left over from an admin session
            // clamps to webster — the store the UI is already showing — so
            // the FIRST tap lands on maryland instead of a "did nothing"
            // hop from 'both' to the webster they were already looking at.
            const base = (prev === 'maryland') ? 'maryland' : 'webster';
            return base === 'webster' ? 'maryland' : 'webster';
        });
    }, [canToggleLocation, staffIsAdmin]);

    // TV / kiosk deep link (handled before auth):
    //   /?tv=webster   → Webster menu board (digital signage)
    //   /?tv=maryland  → MD Heights menu board
    // The Fire TV Stick at each restaurant points its kiosk browser
    // here. No PIN, no staff context — just a read-only public menu
    // with live 86 status. Andrew 2026-05-20.
    if (tvMode) {
        // 2026-06-16 (#28): chunk-aware boundary so a stale-cache 404 of the
        // MenuDisplay chunk auto-reloads instead of leaving an unattended wall
        // TV stuck (this early return is above the inner per-tab boundary).
        return (
            <ErrorBoundary>
                <Suspense fallback={<div className="fixed inset-0 bg-white" />}>
                    <MenuDisplay tvId={tvMode.tvId} />
                </Suspense>
            </ErrorBoundary>
        );
    }

    // TV pairing flow — Pi-side entry. ?pair=1 lands here, also PIN-
    // free since the Pi is a public kiosk. Lazy chunk so the page
    // doesn't enter the bundle graph for normal staff sessions.
    if (pairMode) {
        return (
            <ErrorBoundary>
                <Suspense fallback={<div className="fixed inset-0 bg-dd-charcoal text-white flex items-center justify-center font-bold">Loading…</div>}>
                    <PairDevicePage />
                </Suspense>
            </ErrorBoundary>
        );
    }

    // Wall-mount kitchen task tablet. Bypasses the PIN, full-screen
    // dark kiosk view. URL: ?display=walltasks&side=FOH|BOH
    // &location=webster|maryland. Andrew 2026-05-21.
    if (taskDisplayMode) {
        return (
            <ErrorBoundary>
                <Suspense fallback={<div className="fixed inset-0 bg-[#111315]" />}>
                    <TaskDisplay side={taskDisplayMode.side} location={taskDisplayMode.location} />
                </Suspense>
            </ErrorBoundary>
        );
    }

    // Onboarding deep links (handled before auth):
    //   /?onboard=TOKEN → token-gated public new-hire portal
    //   /?apply=1       → public job-application form
    // These bypass the PIN entirely. Hires don't have a DD Mau account;
    // their token IS the credential.
    if (onboardingMode.mode === 'portal') {
        return (
            <Suspense fallback={<TabLoading language={language} />}>
                <OnboardingPortal token={onboardingMode.token} language={language} />
            </Suspense>
        );
    }
    if (onboardingMode.mode === 'install') {
        // NFC-sticker install splash. Clears ?install=1 from the URL
        // when the user taps "Skip" so a refresh doesn't keep showing
        // the splash. Replace history entry so the splash isn't
        // navigable-back-to.
        return (
            <Suspense fallback={<TabLoading language={language} />}>
                <InstallSplash
                    language={language}
                    onSkip={() => {
                        try {
                            const u = new URL(window.location.href);
                            u.searchParams.delete('install');
                            window.history.replaceState({}, '', u.pathname + (u.search ? u.search : ''));
                        } catch {}
                        setOnboardingMode({ mode: null });
                    }}
                />
            </Suspense>
        );
    }
    if (onboardingMode.mode === 'apply') {
        return (
            <Suspense fallback={<TabLoading language={language} />}>
                <OnboardingApply
                    language={language}
                    onClose={() => {
                        // Drop the apply flag from the URL and fall through to the PIN screen.
                        try {
                            const u = new URL(window.location.href);
                            u.searchParams.delete('apply');
                            window.history.replaceState({}, '', u.toString());
                        } catch {}
                        setOnboardingMode({ mode: null });
                    }}
                />
            </Suspense>
        );
    }
    if (!staffName) {
        // No onApplyClick: the staff lock screen no longer surfaces the
        // job-application entry. Applicants reach the apply form via a
        // dedicated QR / link (generated by admin in the Onboarding tab)
        // that lands them directly on /?apply=1 — they never see the PIN
        // pad. Direct deep links like /?apply=1 still work as before.
        return <HomePage
            onSelectStaff={handleSelectStaff}
            language={language}
            staffList={staffList}
            staffListReady={staffListReady}
        />;
    }

    // ── Phone-browser gate (2026-07-12, Andrew) ─────────────────────────
    // Staff who log in from a PHONE browser get the app download page
    // instead of the app — phones must use the native app (push, OTA,
    // no stale-web issues). Desktop/laptop browsers pass through
    // untouched, TVs never log in (MenuDisplay renders on ?tv= before
    // this), the public apply/onboarding links return earlier, and the
    // native app returns false for isNativePlatform-less checks below.
    // iPads deliberately NOT gated (report desktop-class UAs; store
    // iPads run the native app anyway).
    // 2026-07-13 (Andrew): PAUSED while the Play Store transfer is in
    // flight — the Android install link is unreliable mid-transfer, so
    // gating phone browsers would strand Android staff with no way in.
    // Controlled by config/app_flags.phoneWebGate (no deploy to flip):
    // currently FALSE; set it back to true once the app is public and
    // searchable on the Play Store.
    if (phoneWebGateEnabled
        && !window.Capacitor?.isNativePlatform?.()
        && (/iPhone|iPod/.test(navigator.userAgent)
            || (/Android/.test(navigator.userAgent) && /Mobile/.test(navigator.userAgent)))) {
        return (
            <Suspense fallback={<TabLoading language={language} />}>
                <DownloadAppGate
                    language={language}
                    staffName={staffName}
                    onSignOut={handleLogout}
                />
            </Suspense>
        );
    }

    // ── Required-task gate ──────────────────────────────────────────────
    // pendingBlockingCount === null means we haven't finished the first
    // check yet — render a neutral placeholder so we don't flash the
    // normal app + a flow for the same frame. pendingBlockingCount > 0
    // means hard-gate: replace the v2 shell entirely with the flow.
    if (pendingBlockingCount === null) {
        // 2026-06-13 perf (login speed) — was a blank dd-bg div, which read as
        // a dead/frozen screen during the post-PIN required-task check (a lazy
        // chunk import + 1-2 Firestore reads). Show the same TabLoading spinner
        // used everywhere else so the PIN-accepted → home gap has motion
        // instead of a blank flash. Same neutral-frame guarantee, friendlier.
        return <TabLoading language={language} />;
    }
    if (pendingBlockingCount > 0 && !gateBypassed) {
        return (
            <Suspense fallback={<TabLoading language={language} />}>
                <RequiredTaskFlow
                    staffName={staffName}
                    staff={currentStaffRecord}
                    staffList={staffList}
                    setStaffList={setStaffList}
                    language={language}
                    onAllDone={() => setRequiredTaskTick(t => t + 1)}
                    onSignOut={() => {
                        // 2026-05-24 audit fix: drop this device's FCM
                        // token + push subscription so push notifications
                        // for the prior signed-in staff don't keep firing
                        // on this lock-screened device. Fire-and-forget;
                        // never block sign-out on FCM cleanup.
                        try { disableFcmPush(staffName); } catch {}
                        setStaffName(null);
                        setActiveTab('home');
                        // (2026-06-24: removed the reload-on-logout workaround.
                        // The geometry-based keypad now hit-tests correctly on
                        // EVERY mount, so logout no longer needs a slow full
                        // reload to "reset" the WebView — login is instant again.)
                    }}
                />
            </Suspense>
        );
    }

    // ── v2 shell (the only shell) ────────────────────────────────────────
    // Renders the active tab's component inside the v2 shell. Same data
    // paths, same gates, same race fixes as the deleted v1 — just a
    // different frame. Per-tab access checks happen here (Operations
    // requires opsAccess, Recipes requires recipesAccess, etc.).
    //
    // Silent-denial feedback: deniedTabRef + the matching useEffect live
    // at the TOP of the App component (search for "Silent-denial toast")
    // — they have to, because they're hooks and there are early-return
    // branches between here and the top. We just *read/write* the ref
    // below; the effect they pair with fires the toast after commit.
    const renderV2Body = () => {
            // Reset the deny flag at the top of every render. If we hit
            // the fall-through, we'll set it again before returning.
            deniedTabRef.current = null;
            renderedBodyRef.current = activeTab === 'home' ? 'home' : 'tab';
            if (activeTab === 'home') {
                // Mobile gets a launcher (clean tile grid of every destination
                // — staff open the app for a specific reason, not to browse a
                // dashboard). Desktop gets the data-rich HomeV2 dashboard.
                return isMobile ? (
                    <MobileHome
                        language={language}
                        staffName={staffName}
                        storeLocation={effectiveLocation}
                        staffList={staffList}
                        setStaffList={setStaffList}
                        onNavigate={handleNavigate}
                        hasOpsAccess={hasOpsAccess}
                        hasRecipesAccess={hasRecipesAccess}
                        hasOnboardingAccess={hasOnboardingAccess}
                        isAdmin={staffIsAdmin}
                        isManager={isManager}
                        canMoney={canMoney}
                        canPosHelp={canPosHelp}
                        hiddenPages={hiddenPages}
                    />
                ) : (
                    <HomeV2
                        language={language}
                        staffName={staffName}
                        storeLocation={effectiveLocation}
                        staffList={staffList}
                        setStaffList={setStaffList}
                        onNavigate={handleNavigate} />
                );
            }
            // For everything else, render the legacy component as-is. They
            // sit on the sage page background; cards inside them stay white.
            // We negate the top-level dark backgrounds some legacy components
            // ship with via a CSS reset class that the tab itself defines.
            if (activeTab === 'chat') return <PageErrorBoundary tabName="Chat" language={language}><ChatCenter language={language} staffName={staffName} staffList={staffList} rosterReady={staffListReady} setStaffList={setStaffList} isAdmin={staffIsAdmin} isManager={isManager} storeLocation={effectiveLocation} /></PageErrorBoundary>;
            if (activeTab === 'training' && canSeePage(currentStaffRecord, 'training')) return <PageErrorBoundary tabName="Training" language={language}><TrainingHub staffName={staffName} language={language} staffList={staffList} isManager={isManager} /></PageErrorBoundary>;
            if (activeTab === 'operations' && hasOpsAccess) return <PageErrorBoundary tabName="Operations" language={language}><Operations language={language} staffList={operationsStaffList} staffName={staffName} storeLocation={effectiveLocation} onGoHome={() => setActiveTab('home')} /></PageErrorBoundary>;
            if (activeTab === 'mytasks') return <PageErrorBoundary tabName="My Tasks" language={language}><MyTasksPanel language={language} staffName={staffName} staffList={staffList} isAdmin={staffIsAdmin} isManager={isManager} /></PageErrorBoundary>;
            if (activeTab === 'menu' && canSeePage(currentStaffRecord, 'menu')) return <PageErrorBoundary tabName="Menu" language={language}><MenuReference language={language} /></PageErrorBoundary>;
            if (activeTab === 'datestickers') return <PageErrorBoundary tabName="Date Stickers" language={language}><DateStickerPrinter language={language} staffName={staffName} storeLocation={effectiveLocation} staffList={staffList} /></PageErrorBoundary>;
            if (activeTab === 'schedule') return <PageErrorBoundary tabName="Schedule" language={language}><Schedule staffName={staffName} language={language} storeLocation={effectiveLocation} staffList={staffList} setStaffList={setStaffList} /></PageErrorBoundary>;
            if (activeTab === 'recipes' && hasRecipesAccess) return <PageErrorBoundary tabName="Recipes" language={language}><Recipes language={language} staffName={staffName} staffList={staffList} storeLocation={effectiveLocation} isAtDDMau={isAtDDMau} geoChecking={geoChecking} geoError={geoError} geoRetry={geoRetry} geoPermState={geoPermState} /></PageErrorBoundary>;
            if (activeTab === 'labor' && staffIsAdmin) return <PageErrorBoundary tabName="Labor" language={language}><LaborDashboard language={language} storeLocation={effectiveLocation} /></PageErrorBoundary>;
            if (activeTab === 'eighty6' && canSeePage(currentStaffRecord, 'eighty6')) return <PageErrorBoundary tabName="86 Board" language={language}><Eighty6Dashboard language={language} storeLocation={effectiveLocation} staffName={staffName} staffList={staffList} isAdmin={staffIsAdmin} /></PageErrorBoundary>;
            if (activeTab === 'toasthelp' && canPosHelp) return <PageErrorBoundary tabName="Toast Help" language={language}><ToastHelp language={language} staffName={staffName} isOwner={staffIsAdmin} /></PageErrorBoundary>;
            if (activeTab === 'moneycount' && canMoney) return <PageErrorBoundary tabName="Money Count" language={language}><MoneyCount language={language} storeLocation={effectiveLocation} staffName={staffName} staffList={staffList} staffId={currentStaffRecord?.id} /></PageErrorBoundary>;
            if (activeTab === 'healthdept') return <PageErrorBoundary tabName="Health Department" language={language}><HealthDepartment language={language} staffName={staffName} staffList={staffList} /></PageErrorBoundary>;
            // Food Safety (2026-11-04): all staff once the owner has read the rules, admins until then.
            if (activeTab === 'foodsafety' && canSeeFoodSafety(staffIsAdmin)) return <PageErrorBoundary tabName="Food Safety" language={language}><FoodSafetyPage language={language} onOpenTraining={canSeePage(currentStaffRecord, 'training') ? () => setActiveTab('training') : undefined} /></PageErrorBoundary>;
            if (activeTab === 'documents' && canSeeDocuments(staffIsAdmin)) return <PageErrorBoundary tabName="Documents" language={language}><DocumentsPage key={String(currentStaffRecord?.id)} language={language} staffRecord={currentStaffRecord} staffList={staffList} isAdmin={staffIsAdmin} /></PageErrorBoundary>;
            // Rice Log (2026-11-03) — all staff. Any store device can pull up any day.
            if (activeTab === 'ricelog') return <PageErrorBoundary tabName="Rice Log" language={language}><RiceLogTab language={language} staffName={staffName} staffList={staffList} location={effectiveLocation} /></PageErrorBoundary>;
            // 2026-06-01 — Needs Board. Admin + manager only. Same pool that
            // sees Operations + AdminPanel — staff cannot reach this tab.
            if (activeTab === 'needs' && (staffIsAdmin || isManager)) return <PageErrorBoundary tabName="Needs Board" language={language}><NeedsBoard language={language} staffName={staffName} storeLocation={effectiveLocation} /></PageErrorBoundary>;
            if (activeTab === 'catering' && canSeePage(currentStaffRecord, 'catering')) return <PageErrorBoundary tabName="Catering" language={language}><CateringOrder language={language} staffName={staffName} storeLocation={effectiveLocation} /></PageErrorBoundary>;
            // My Hours — ALL staff, strictly self-scoped: the page queries only
            // the signed-in name's own timecards (myTimecardKeys: exact name, or
            // the same first + last name when nobody else on the roster shares it);
            // there is no prop or UI path to another person's cards.
            if (activeTab === 'myhours') return <PageErrorBoundary tabName="My Hours" language={language}><MyHoursPage language={language} staffName={staffName} staffList={staffList} /></PageErrorBoundary>;
            if (activeTab === 'maintenance' && canSeePage(currentStaffRecord, 'maintenance')) return <PageErrorBoundary tabName="Maintenance" language={language}><MaintenanceRequest language={language} staffName={staffName} storeLocation={effectiveLocation} /></PageErrorBoundary>;
            if (activeTab === 'insurance' && canSeePage(currentStaffRecord, 'insurance')) return <PageErrorBoundary tabName="Insurance" language={language}><InsuranceEnrollment language={language} staffName={staffName} staffList={staffList} /></PageErrorBoundary>;
            if (activeTab === 'ai' && canSeePage(currentStaffRecord, 'ai')) return <PageErrorBoundary tabName="AI Assistant" language={language}><AiAssistant language={language} staffName={staffName} storeLocation={effectiveLocation} /></PageErrorBoundary>;
            if (activeTab === 'tardies' && isManager) return <PageErrorBoundary tabName="Tardies" language={language}><TardinessTracker language={language} staffName={staffName} staffList={staffList} storeLocation={effectiveLocation} /></PageErrorBoundary>;
            if (activeTab === 'handoff' && isManager) return <PageErrorBoundary tabName="Shift Handoff" language={language}><ShiftHandoff language={language} staffName={staffName} staffList={staffList} storeLocation={effectiveLocation} /></PageErrorBoundary>;
            if (activeTab === 'menuscreens' && staffIsAdmin) return <PageErrorBoundary tabName="Menu Screens" language={language}><MenuScreensPage language={language} staffName={staffName} storeLocation={effectiveLocation} /></PageErrorBoundary>;
            if (activeTab === 'health' && staffIsAdmin) return <PageErrorBoundary tabName="System Health" language={language}><AdminHealthPage language={language} staffName={staffName} /></PageErrorBoundary>;
            if (activeTab === 'errorreport' && staffIsAdmin) return <PageErrorBoundary tabName="Error Report" language={language}><ErrorReportPage language={language} staffName={staffName} /></PageErrorBoundary>;
            if (activeTab === 'labels' && staffIsAdmin) return <PageErrorBoundary tabName="Label Printing" language={language}><LabelPrintingCenter language={language} staffName={staffName} /></PageErrorBoundary>;
            if (activeTab === 'admin' && staffIsAdmin) return <PageErrorBoundary tabName="Admin" language={language}><AdminPanel language={language} staffName={staffName} staffList={staffList} setStaffList={setStaffList} storeLocation={effectiveLocation} onNavigate={(tab) => setActiveTab(tab)} hasOnboardingAccess={hasOnboardingAccess} onSelfRenamed={(newName) => setStaffName(newName)} /></PageErrorBoundary>;
            if (activeTab === 'notifications' && staffIsAdmin) return <PageErrorBoundary tabName="Notifications" language={language}><NotificationsAdmin language={language} staffName={staffName} staffList={staffList} setStaffList={setStaffList} /></PageErrorBoundary>;
            // 📧 Inbox triage — owner-only (ids 40/41 via staffIsAdmin).
            if (activeTab === 'inbox' && staffIsAdmin) return <PageErrorBoundary tabName="Inbox" language={language}><InboxTriage language={language} staffName={staffName} staffList={staffList} /></PageErrorBoundary>;
            if (activeTab === 'onboarding' && hasOnboardingAccess) return <PageErrorBoundary tabName="Onboarding" language={language}><Onboarding language={language} staffName={staffName} staffList={staffList} storeLocation={effectiveLocation} onBack={() => setActiveTab('admin')} /></PageErrorBoundary>;
            // Tab not accessible — flag for one-shot toast (see useEffect
            // above) and bounce home (uses same mobile/desktop split).
            // 2026-09-02 audit: only flag a REAL denial — while the staff
            // list is still the DEFAULT_STAFF placeholder the flags are
            // stale, and a navigation in that window fired a false
            // "no access" toast (the render self-heals once real data
            // lands, so staying quiet is correct).
            // Release B: while the roster hasn't answered, "no access" can't be told
            // from "don't know yet". Falling through to Home here is the kick-out.
            if (placeOn && !staffListReady && activeTab !== 'home') {
                renderedBodyRef.current = 'connecting';
                return <ConnectingScreen language={language} onGoHome={() => setActiveTab('home')} />;
            }
            renderedBodyRef.current = 'denied';
            if (staffListReady) deniedTabRef.current = activeTab;
            // 2026-07-27: this fall-through MUST pass the SAME props as the
            // primary home render above — it used to omit canMoney /
            // hasOnboardingAccess / hiddenPages / setStaffList, so during
            // the one denied frame the Money + Onboarding tiles vanished
            // and admin-hidden pages reappeared.
            return isMobile ? (
                <MobileHome
                    language={language}
                    staffName={staffName}
                    storeLocation={effectiveLocation}
                    staffList={staffList}
                    setStaffList={setStaffList}
                    onNavigate={handleNavigate}
                    hasOpsAccess={hasOpsAccess}
                    hasRecipesAccess={hasRecipesAccess}
                    hasOnboardingAccess={hasOnboardingAccess}
                    isAdmin={staffIsAdmin}
                    isManager={isManager}
                    canMoney={canMoney}
                    canPosHelp={canPosHelp}
                    hiddenPages={hiddenPages}
                />
            ) : (
                <HomeV2
                    language={language}
                    staffName={staffName}
                    storeLocation={effectiveLocation}
                    staffList={staffList}
                    setStaffList={setStaffList}
                    onNavigate={handleNavigate} />
            );
        };
        // Wrap legacy tabs in a white card so they lift cleanly off the
        // sage page background and match v2's card vocabulary. HomeV2
        // already paints its own white cards on the sage canvas, so it
        // gets no wrapper.
        const isHome = activeTab === 'home';
        return (
            // Outer Suspense covers the AppShellV2 lazy() chunk (shell +
            // sidebar + header). On cold load it was flashing a plain
            // sage rectangle — TabLoading shows the same spinner the
            // inner per-tab Suspense uses so the loading state is
            // visually consistent. (Inner Suspense still catches per-tab
            // chunks once the shell is mounted.)
            <Suspense fallback={<TabLoading language={language} />}>
                <ChunkReloadFlagReset />
                {/* 2026-05-28 — Pull-to-refresh visual indicator. The
                    usePullToRefresh hook returns pullDistance/progress/
                    armed/refreshing; rendering them here is what makes
                    the gesture FEEL connected (was working silently
                    until the page reloaded). Mobile only. 2026-07-27:
                    hook + indicator now live inside the overlay leaf so
                    the per-frame pull state can't re-render App. */}
                <PullToRefreshOverlay />
                {/* Global "Saving… / Reconnecting…" pill for watchdogged
                    Firestore writes (stabilization Phase E) — renders null
                    unless a write has been in flight ~1s, so a wedged
                    transport shows recovery-in-progress instead of a
                    dead button. */}
                <SyncPill language={language} />
                <AppShellV2
                    language={language}
                    staffName={staffName}
                    storeLocation={effectiveLocation}
                    canToggleLocation={canToggleLocation}
                    activeTab={activeTab}
                    onNavigate={handleNavigate}
                    hasOpsAccess={hasOpsAccess}
                    hasRecipesAccess={hasRecipesAccess}
                    hasOnboardingAccess={hasOnboardingAccess}
                    isAdmin={staffIsAdmin}
                    isManager={isManager}
                    canMoney={canMoney}
                    canPosHelp={canPosHelp}
                    hiddenPages={hiddenPages}
                    // Passed through to Header → EnableNotificationsHeaderButton
                    // so the header-bell-adjacent fix pill can write the
                    // FCM token to the right staff record.
                    staffList={staffList}
                    setStaffList={setStaffList}
                    // 2026-05-28 Audit #2 — plumb staffListReady through so
                    // AppDataProvider can gate its staff-identity-dependent
                    // subscriptions (notifications, 86 auto-post) until the
                    // live /config/staff snapshot lands. Without this, those
                    // subscriptions fire with whatever staffName was
                    // restored from sessionStorage and can return wrong
                    // results during the 1-3s gap before staffList arrives.
                    staffListReady={staffListReady}
                    // Logout returns the app to the lock screen by clearing
                    // the active staffName. The render branches at the top
                    // of App() route to <HomePage /> when staffName is null.
                    // 2026-07-27: these handlers are useCallback-hoisted (see
                    // "Stable handler identities" above the tvMode return) —
                    // AppShellV2 is memo-wrapped, so fresh inline arrows here
                    // would defeat its shallow compare on every App render.
                    onLogout={handleLogout}
                    // Same forceRefresh used by pull-to-refresh + the legacy
                    // sidebar's refresh button. Clears all caches and reloads.
                    onForceRefresh={handleForceRefresh}
                    onLanguageToggle={handleLanguageToggle}
                    // Bell click — jumps to Schedule, where the per-user
                    // notification drawer lives (shift offers, swap approvals,
                    // PTO updates). When a real cross-app notifications
                    // panel ships, point this at it instead.
                    onBellClick={handleBellClick}
                    // Location cycle — admins can flip between webster /
                    // maryland / both; staff are pinned to their assigned
                    // location (no-op when not admin).
                    onLocationChange={handleLocationChange}
                >
                    <Suspense fallback={<TabLoading language={language} />}>
                        <ErrorBoundary language={language} key={activeTab}>
                            {isHome ? renderV2Body() : (
                                <div className="bg-dd-surface rounded-xl border border-dd-line shadow-card -mx-4 sm:mx-0">
                                    {renderV2Body()}
                                </div>
                            )}
                        </ErrorBoundary>
                    </Suspense>
                </AppShellV2>
                {/* Off-site clock prompt — top-level overlay so it fires
                    regardless of active tab. Renders null when there's
                    nothing pending/active for this staff member, so the
                    cost of mounting it everywhere is zero. */}
                <OffsiteClockPrompt
                    language={language}
                    staffName={staffName}
                    viewer={currentStaffRecord}
                />
                <Suspense fallback={null}>
                    <TrainingAssignmentPopup language={language} staffName={staffName} />
                    {staffListReady && !TEST_MODE && <AlertsOffScreen key={staffName} language={language} staffName={staffName} />}
                    {staffListReady && !TEST_MODE && <DeviceOwnerBanner key={`own-${staffName}`} language={language} staffName={staffName} />}
                </Suspense>
                {/* 2026-05-27 — Andrew: "the bug report at the bottom
                    right of the home page need to be deleted. lets
                    delete the staff enter bug program." The
                    <ReportProblemButton> FAB + its component file are
                    gone. PageErrorBoundary's "Report this" button is
                    also removed (it dispatched ddmau:open-bug-report
                    which only this listener picked up). The admin-side
                    ErrorReportPage that views historical reports is
                    kept — old /bug_reports docs are still readable
                    from there, just no new ones can be written. */}
            </Suspense>
        );
}
