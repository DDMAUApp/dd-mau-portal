// ChatThread — single-chat message view + composer.
//
// Subscribes to /chats/{id}/messages ordered by createdAt asc, capped at
// the last 200. (Older history scrollback is a TODO — for v1 the cap
// keeps Firestore reads bounded and a kitchen team won't usually scroll
// back past a few days.)
//
// On mount + on every new message, we update chat.lastReadByName[me] so
// the chat-list unread dot clears. Auto-scroll-to-bottom on new messages
// unless the user has scrolled up (we don't yank their position).
//
// Composer: text + emoji reactions on long-press + photo + video +
// voice (MediaRecorder API). Voice is a hold-to-record button when the
// text field is empty; the field hides while recording.
//
// Notifications: each text/media message fans out via notifyChatMembers
// → /notifications docs (already wired to FCM via dispatchNotification
// Cloud Function). DMs always notify the other person; groups/channels
// notify everyone except the sender, with @mentions getting a louder
// "you were mentioned" badge.

import { Component, memo, useState, useEffect, useLayoutEffect, useRef, useMemo, useCallback, lazy, Suspense } from 'react';
// 2026-05-27 — Andrew: "the mic emoji lets make it more modern." Swapped
// the 🎤 in both the composer voice-message button and the staged-audio
// preview pill icon for Lucide's `Mic` glyph. Same lucide-react chunk
// that vendor-react already pulls in (see vite.config.js manualChunks
// — lucide-react is co-located with React after the 2026-05-27 outage
// fix), so this is a zero-byte-add at the bundle level.
// 2026-05-27 — Andrew: "in chat the + button we need to make the
// photo, video, poll etc all look more professional and apple. fix
// the emopjis. make that window glass." Adding Lucide glyphs for
// the attach menu items + a Sparkles for the AI fix-grammar pill.
import {
    Mic, Camera, Video, BarChart3, Ban, Smile, Sparkles, Calendar,
    Paperclip, FileText, AlertCircle,
} from 'lucide-react';
// 2026-08-11 (C8 file attachments) — a tap on a file bubble opens the
// document via openExternalUrl (native → system browser sheet; web →
// window.open fallback, both handled inside the bridge).
import { openExternalUrl } from '../capacitor-bridge';
import { db, storage } from '../firebase';
import {
    collection, doc, query, orderBy, limit, onSnapshot,
    serverTimestamp, where,
    arrayUnion, arrayRemove, runTransaction,
    Timestamp, FieldPath,
    addDoc as _fsAddDoc,
    setDoc as _fsSetDoc,
    updateDoc as _fsUpdateDoc,
    deleteDoc as _fsDeleteDoc,
    getDoc as _fsGetDoc,
    getDocsFromServer as _fsGetDocsFromServer,
} from 'firebase/firestore';
// 2026-08-11 (chat forensics C1) — shadow-the-primitives watchdog coverage.
// Chat was the last major surface WITHOUT the wedged-transport watchdog
// (see firestoreRevive.js): a suspended-then-resumed WebView could leave
// every send/mark-read/reaction hanging forever with no revive, no
// SyncPill, and no error (Firestore queues, it doesn't reject). Same
// pattern as Schedule.jsx / AdminPanel.jsx: module-level shadows so every
// existing call site gets watchdog coverage without touching each one.
// Writes → watchdogWrite (revive + pill + escalation), reads →
// watchdogRead (revive on hang only — never shows "Saving…", never
// escalates to reload).
import { watchdogWrite, watchdogRead, watchdogTransaction } from '../data/firestoreRevive';
const addDoc = (...a) => watchdogWrite(_fsAddDoc(...a));
const setDoc = (...a) => watchdogWrite(_fsSetDoc(...a));
const updateDoc = (...a) => watchdogWrite(_fsUpdateDoc(...a));
const deleteDoc = (...a) => watchdogWrite(_fsDeleteDoc(...a));
// QUIET write posture for invisible housekeeping (2026-08-29, Andrew: the
// "Saving…/Reconnecting…" pill while just trying to type): the automatic
// read-marker fires 1.5s after opening a chat, so on store Wi-Fi it was
// showing the pill — and arming the reload escalation — for a write the
// user never asked for. Revive on hang like a read; never feed the pill,
// never escalate. Real errors still reach .catch(). Wedge escalation is
// owned by the idle-guarded liveness probe.
const quietUpdateDoc = (...a) => watchdogRead(_fsUpdateDoc(...a));
const getDoc = (...a) => watchdogRead(_fsGetDoc(...a));
const getDocsFromServer = (...a) => watchdogRead(_fsGetDocsFromServer(...a));
import { ref as sref, uploadBytesResumable, getDownloadURL, deleteObject } from 'firebase/storage';
import { ChatAvatar, chatDisplayName } from './ChatShared';
// Pure formatters lifted out 2026-05-23 — see chatThreadHelpers.js
// for the rationale on the incremental ChatThread split.
import { previewScheduledList, relativeTime, groupByDate, sortPinsForBanner, planNotifSweepDelay, nextNotifSweepStep, LATE_NOTIF_SWEEP_MS, isSameSenderRun, markReadNeeded, planScrollRestore, isNearBottom, mergeServerMessages, firstUnreadMessageId, countNewAfter, tsToMillis } from './chatThreadHelpers';
import { parseMentions, QUICK_REACTIONS, canEditChat, ISSUE_URGENCIES, ISSUE_CATEGORIES, formatChatName, canSeeReceiptsForMessage, getSeenByForMessage, pollTally, isPollOpen, canEditMessage, isMessageEditable, previewShowsMessage, lastMessagePatchFor } from '../data/chat';
// 2026-05-24 — Andrew: "make all messages in the chat push regardless
// if they are working or not." Removed the off-shift gate UI entirely.
// Server-side chat_message/chat_mention are already in
// ALWAYS_DELIVER_TYPES so they bypass the off-shift gate; we now also
// always send forceDeliver: true as a belt-and-suspenders so a future
// edit to ALWAYS_DELIVER_TYPES can't accidentally re-introduce silent
// chat suppression. `offShiftMembers` import deleted (no remaining
// callers in this file).
// PERF, 2026-05-30: removed `INVENTORY_CATEGORIES` import — it lived
// here only to forward into the lazy ChatEightySixModal, which means the
// 68KB inventory blob shipped with every chat first-paint. ChatEightySixModal
// now imports it directly inside its own lazy chunk; the prop fallback in
// that file does the work.
import { postEightySixToChat } from '../data/eightySixChat';
import { canPostAnnouncements, canPinMessages, canConvertToTask, canDeleteAnyMessage, canDeleteOwnMessage, canClaimCoverage, canApproveCoverage } from '../data/chatPermissions';
import { notifyStaff, composeChatNudgeSmsUrl, markChatNotificationsRead } from '../data/notify';
import { clearDeliveredChatNotifications } from '../messaging';
// 2026-05-27 — breadcrumb every send so the Sentry timeline shows
// "user sent a message of type=X to chat=Y" before any error that
// fires afterward. Single chokepoint at the bottom-of-file
// sendMessage(); covers text, image, video, voice, poll, 86 paths.
import { breadcrumb } from '../data/logger';
import { recordAudit } from '../data/audit';
import { claimCoverage, approveCoverage, denyCoverage, withdrawCoverage } from '../data/coverage';
import { toast } from '../toast';
import { fixText as aiFixText } from '../data/aiFixText';
import TranslatableText, { renderWithMentions } from './TranslatableText';
import { openTrainingModule } from '../data/trainingDeepLink';
import ModalPortal from './ModalPortal';
import { ChatPhoto, ChatVideoTile, normalizeVideoMime } from './ChatMedia';
import { fileToScaledBlobWithDims } from '../data/parseReceipt';
import { probeVideo } from '../data/videoProbe';

// Lazy-load the heavier modals — keeps the chat-thread chunk small for
// the common case where the user just scrolls + types.
// Use the explicit `.then(m => ({default: m.default}))` form — see
// the comment above the same pattern in ChatCenter.jsx. The bare
// `lazy(() => import('./X'))` form was crashing Safari with a TDZ
// "Cannot access 'C' before initialization" on the auto-generated
// namespace-wrapper export Vite emits for dynamically-imported chunks.
const ChatAckDashboard = lazy(() => import('./ChatAckDashboard').then(m => ({ default: m.default })));
const ChatPinsDrawer = lazy(() => import('./ChatPinsDrawer').then(m => ({ default: m.default })));
const ChatTaskFromMessageModal = lazy(() => import('./ChatTaskFromMessageModal').then(m => ({ default: m.default })));
const ChatPollModal = lazy(() => import('./ChatPollModal').then(m => ({ default: m.default })));
const ChatScheduleModal = lazy(() => import('./ChatScheduleModal').then(m => ({ default: m.default })));
const ChatEmojiPicker = lazy(() => import('./ChatEmojiPicker').then(m => ({ default: m.default })));
const ChatEightySixModal = lazy(() => import('./ChatEightySixModal').then(m => ({ default: m.default })));

const TYPING_TTL_MS = 5000;          // typing heartbeat valid for 5s
const MAX_IMAGE_DIM = 1600;          // resize images larger than this
const MAX_VIDEO_BYTES = 250 * 1024 * 1024;  // 250MB cap on video uploads (matches storage.rules chats/ cap)
// 2026-08-11 (C8) — document attachments. 25MB covers any real menu PDF /
// spreadsheet / invoice scan; the point of the cap is that "file" is for
// DOCUMENTS — videos have their own path with the big cap. The ext→MIME
// map is the single source of truth for what's attachable: we normalize
// the upload's contentType from the EXTENSION (browsers often report
// octet-stream for csv/docx), and storage.rules allowlists exactly these
// MIME types — so an unmapped extension is rejected here, client-side,
// with a clear toast instead of a cryptic storage error.
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const FILE_EXT_MIME = {
    pdf:  'application/pdf',
    doc:  'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xls:  'application/vnd.ms-excel',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ppt:  'application/vnd.ms-powerpoint',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    csv:  'text/csv',
    txt:  'text/plain',
};
// Human-readable size for the staged pill + file bubbles ("2.4 MB").
function formatBytes(n) {
    const b = Number(n) || 0;
    if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
    if (b >= 1024) return `${Math.round(b / 1024)} KB`;
    return `${b} B`;
}
// Voice messages auto-stop at 5 minutes. The MediaRecorder will happily
// run forever if the user forgets to hit stop; a runaway hold-to-record
// session can dump hundreds of MB into Storage and overrun the
// upload-byte budget assumed elsewhere. 5 minutes is the longest useful
// kitchen voice memo (a recipe walkthrough), past that they should
// type or call. Hard stop fires onStop so the upload pipeline runs
// normally — the user just sees the recorder snap closed.
const MAX_RECORD_MS = 5 * 60 * 1000;

// ─── Chat error boundary ─────────────────────────────────────────────
// Catches any synchronous render error inside the thread and shows
// a recoverable fallback ("Something went wrong loading this chat ·
// [Back to chats]") instead of letting the whole Chat tab crash to
// the global ErrorBoundary in App.jsx. The chat surface is the most
// complex tree in the app (3000+ lines, dozens of message types,
// lazy modals, MediaRecorder, mentions, polls, coverage) so a single
// bad message can poison a single conversation — we want that
// damage contained to one chat, not the whole chat experience.
//
// componentDidCatch only fires for sync render errors; async errors
// (failed image loads, Firestore rejections inside effects) are
// already handled at their call sites.
//
// onReset: when the user taps "Back to chats", we both unblock the
// boundary AND tell the parent ChatCenter to close this thread. The
// parent's onBack handler is threaded through props by ChatCenter.
class ChatThreadErrorBoundary extends Component {
    constructor(props) {
        super(props);
        this.state = { hasError: false, error: null };
    }
    static getDerivedStateFromError(error) {
        return { hasError: true, error };
    }
    componentDidCatch(error, info) {
        console.error('ChatThread render crashed:', error, info);
        // 2026-12-09 chat audit — the thread paints from this phone's saved
        // copy BEFORE its live listener starts, so one bad saved message
        // crashed this chat on this phone on every open, even after it was
        // fixed on the server. Drop the saved copy so the next open loads
        // fresh, and report the crash (it used to go only to the console).
        const id = this.props.chatId;
        if (id) {
            try { _msgCache.delete(id); } catch { /* ignore */ }
            try { localStorage.removeItem(msgCacheLsKey(id)); } catch { /* ignore */ }
        }
        try {
            import('../data/logger').then((m) => m.logError({
                error, feature: 'chat.thread.crash', meta: { chatId: id || null, stack: String(info?.componentStack || '').slice(0, 800) },
            })).catch(() => {});
        } catch { /* ignore */ }
    }
    render() {
        if (this.state.hasError) {
            // Bilingual fallback — language comes from the parent wrapper so
            // Spanish-language staff don't see the English-only crash screen.
            // Default to English if the prop is missing (defensive).
            const isEs = this.props.language === 'es';
            return (
                <div className="flex flex-col items-center justify-center h-full bg-dd-bg text-center px-6 py-12 gap-3">
                    <div className="text-5xl">💬</div>
                    <h3 className="text-base font-black text-dd-text">
                        {isEs
                            ? 'Algo salió mal al cargar este chat'
                            : 'Something went wrong loading this chat'}
                    </h3>
                    <p className="text-sm text-dd-text-2 max-w-md">
                        {isEs
                            ? 'Tus otros chats están bien. Toca volver a la lista de chats e intenta abrir este otra vez — si sigue fallando, un gerente puede revisar el registro.'
                            : 'The rest of your chats are fine. Tap back to the chat list and try opening this one again — if it keeps crashing, a manager can check the audit log.'}
                    </p>
                    <button
                        onClick={() => {
                            this.setState({ hasError: false, error: null });
                            this.props.onReset?.();
                        }}
                        className="mt-2 px-4 py-2 rounded-lg bg-dd-green text-white text-sm font-bold hover:bg-dd-green-700 active:scale-95 transition shadow-sm">
                        {isEs ? '← Volver a los chats' : '← Back to chats'}
                    </button>
                </div>
            );
        }
        return this.props.children;
    }
}

// 2026-07-21 (chat audit) — instant paint-from-cache. Firestore has
// persistentLocalCache, but the thread used to blank `messages` to [] and show
// a spinner on EVERY open, throwing away the last-known messages — so users
// always saw empty → spinner → content even for a chat they'd just viewed.
// This module-level map keeps the last-rendered message list per chatId so a
// re-open paints instantly while the onSnapshot revalidates in the background.
// Bounded to the most-recent ~25 chats to cap memory.
const _msgCache = new Map(); // chatId -> messages[]
// ── localStorage layer under the in-memory cache (2026-08-13, Andrew:
// "chat pages are still taking a long time to load but not always") ──
// The Map dies with the JS process, so every COLD app start (iOS kills
// the app overnight) opened threads against an empty cache and waited
// out the 6-15s post-suspend stream re-establish. Persist a slim copy
// (last 30 messages, timestamps flattened to {seconds} — every consumer
// duck-types toMillis/seconds) so the first open of the day paints
// instantly too. ~15 chats retained LRU; best-effort (quota/private
// mode failures are swallowed).
const MSG_CACHE_LS_INDEX = 'ddmau:msgCacheIndex';
const msgCacheLsKey = (chatId) => `ddmau:msgCache:${chatId}`;
const _lsTs = (ts) => {
    const ms = ts?.toMillis ? ts.toMillis() : (ts?.seconds ? ts.seconds * 1000 : 0);
    return ms ? { seconds: Math.floor(ms / 1000) } : null;
};
function _persistMessages(chatId, list) {
    try {
        const slim = list.slice(-30).map((m) => ({
            ...m,
            createdAt: _lsTs(m.createdAt),
            editedAt: _lsTs(m.editedAt),
        }));
        localStorage.setItem(msgCacheLsKey(chatId), JSON.stringify(slim));
        // LRU index — most-recent last; prune beyond 15 chats.
        const idx = (JSON.parse(localStorage.getItem(MSG_CACHE_LS_INDEX) || '[]') || [])
            .filter((id) => id !== chatId);
        idx.push(chatId);
        while (idx.length > 15) {
            const evict = idx.shift();
            localStorage.removeItem(msgCacheLsKey(evict));
        }
        localStorage.setItem(MSG_CACHE_LS_INDEX, JSON.stringify(idx));
    } catch { /* best-effort */ }
}
function _loadPersistedMessages(chatId) {
    try {
        const raw = localStorage.getItem(msgCacheLsKey(chatId));
        const list = raw ? JSON.parse(raw) : null;
        return Array.isArray(list) ? list : [];
    } catch { return []; }
}
// 2026-08-25: debounce the localStorage mirror 2s trailing. _cacheMessages
// runs on EVERY messages emission (new message, reaction, pending→ack flip,
// read-marker echo), and the synchronous stringify+setItem of 30 full docs
// per event was a steady main-thread tax while a busy thread is open. The
// in-memory cache stays instant; only the disk mirror trails.
const _persistTimers = new Map(); // chatId -> timer id
function _cacheMessages(chatId, list) {
    if (!chatId) return;
    _msgCache.delete(chatId);           // re-insert to mark most-recent (LRU)
    _msgCache.set(chatId, list);
    if (_msgCache.size > 25) _msgCache.delete(_msgCache.keys().next().value);
    clearTimeout(_persistTimers.get(chatId));
    _persistTimers.set(chatId, setTimeout(() => {
        _persistTimers.delete(chatId);
        _persistMessages(chatId, list);
    }, 2000));
}

function ChatThreadInner({
    chat, language, staffName, staffList, isAdmin, isManager,
    viewer, viewerTier, onBack, onOpenSettings,
    jumpToMessageId,   // optional id to scroll-into-view + highlight on mount
}) {
    const isEs = language === 'es';
    const tx = (en, es) => (isEs ? es : en);
    const canEdit = canEditChat(chat, viewer, isAdmin);
    // 2026-07-27 audit C1 — chat.readOnly (📣 Announcements channel) was
    // never enforced here: the Composer rendered unconditionally, so any
    // staffer could reply and fan out priority-high pushes company-wide.
    // Same manager gate ChatCenter's canAnnounce uses (canPostAnnouncements);
    // managers keep the composer, everyone else gets a static bar.
    // 2026-09-23 chat audit C1 — defensive: a slim warm-cache chat-list row
    // (no readOnly / members / editTier) must never unlock the composer.
    // ChatCenter already refuses to hand one over; this is the backstop.
    const composerLocked = (chat?.readOnly === true
        && !canPostAnnouncements(viewer, isAdmin, isManager))
        || chat?._cached === true;

    // ── Subscribe to messages ─────────────────────────────────────
    // Fetches the newest N messages and reverses them so display
    // stays oldest-first / newest-at-bottom.
    //
    // PREVIOUSLY THIS WAS A BUG: orderBy('createdAt','asc') + limit(200)
    // returns the OLDEST 200 messages. For any chat with >200 total
    // messages, viewers would see ancient history and never the
    // recent stuff. The autoscroll-to-bottom hid the bug for chats
    // ≤200 (those rendered fine), but the moment a chat crossed 200
    // messages, new messages would never load.
    //
    // Also: limit was 200, which felt slow on first paint because we
    // were waiting for 200 docs over the wire before showing anything.
    // Most chat sessions don't scroll back further than ~30 messages,
    // so the new default is 50, with a "Load older" button for older
    // scrollback. (AUDIT CHAT-008.)
    // Memory cache first (same session), then the localStorage layer
    // (cold start) — see _persistMessages above.
    const [messages, setMessages] = useState(() =>
        _msgCache.get(chat?.id) || _loadPersistedMessages(chat?.id));
    const [messageLimit, setMessageLimit] = useState(50);
    const [hasMore, setHasMore] = useState(true);
    // 2026-05-27 — load/error UX state. Andrew: "about half the time
    // the separate chats do not load the first time." Root cause:
    // ChatThread had ZERO loading state — between mount and first
    // snapshot arrival (200–2000ms on slow restaurant Wi-Fi), users
    // saw a blank chat with no signal that anything was loading.
    // Worse: switching from chat A to chat B kept rendering chat A's
    // messages until chat B's first snapshot landed, because we never
    // reset the `messages` array on chat change.
    //
    //   loading   → true while we're waiting on the FIRST snapshot
    //                for this chat. Flips false once we hear back
    //                (success or empty). Used to render the spinner
    //                + suppress the "no messages yet" empty state
    //                during the initial fetch.
    //   loadError → set when onSnapshot's error callback fires. The
    //                old behavior was console.warn only → silent
    //                failure → user assumes "it didn't load" and
    //                refreshes. Now the UI surfaces a Retry button
    //                that bumps subscriptionGen to force a re-sub.
    //   subscriptionGen → manual reset key. Bumped by Retry to force
    //                a fresh subscription without changing chat.id.
    // 2026-09-25 chat review #3 — derived from the INITIAL paint (memory
    // cache OR the localStorage layer), not the memory cache alone: a cold
    // start that painted persisted messages is not "loading".
    const [loading, setLoading] = useState(() => messages.length === 0);
    const [loadError, setLoadError] = useState(null);
    const [subscriptionGen, setSubscriptionGen] = useState(0);
    // 2026-12-09 — the live messages effect's server read, for the
    // "list says there's a newer message than this thread shows" check.
    const serverRefreshRef = useRef(null);
    // 2026-09-23 chat audit M1 — STATE mirror of serverConfirmedRef (the ref,
    // declared further down, stays the fire-time source of truth). The
    // mark-read effect lists this in its deps so the moment server-confirmed
    // data lands — including a metadata-only cache→server flip — a pending
    // mark-read re-arms instead of waiting for the next NEW message.
    const [serverConfirmed, setServerConfirmed] = useState(false);
    // m5 — page visibility. Mark-read is skipped while the app/tab is hidden
    // (a backgrounded phone with the thread open was stamping "Seen by" for
    // messages nobody looked at) and re-fires when it becomes visible.
    const [pageVisible, setPageVisible] = useState(() =>
        typeof document === 'undefined' || document.visibilityState === 'visible');
    useEffect(() => {
        if (typeof document === 'undefined') return undefined;
        const onVis = () => setPageVisible(document.visibilityState === 'visible');
        document.addEventListener('visibilitychange', onVis);
        return () => document.removeEventListener('visibilitychange', onVis);
    }, []);

    // 2026-09-25 chat review #3 — the chat this instance last reset for. The
    // thread is keyed per chat (ChatCenter key + the error boundary key), so
    // on MOUNT the initial state above already painted memory → localStorage
    // cache; re-running the reset there did `setMessages(_msgCache.get(id) ||
    // [])`, which WIPED the cold-start localStorage paint (the memory map is
    // empty after a cold start) back to the spinner. Only a real in-place
    // chat switch resets now, and it uses the same two-layer cache.
    const resetForChatRef = useRef(chat?.id);
    useEffect(() => {
        if (!chat?.id) return;
        if (resetForChatRef.current === chat.id) return;   // mount — initial state covers it
        resetForChatRef.current = chat.id;
        // Reset pagination AND messages AND loading state on chat
        // switch. Resetting messages is the key fix for the "shows
        // previous chat's content briefly" symptom. Resetting loading
        // back to true tells the UI to show a spinner until the new
        // chat's first snapshot lands.
        setMessageLimit(50);
        setHasMore(true);
        serverConfirmedRef.current = false;   // mark-read honesty gate
        setServerConfirmed(false);
        // Paint this chat's last-known messages instantly from the module cache
        // (only fall back to the spinner when we have nothing to show). The
        // onSnapshot below revalidates within ms.
        const cached = _msgCache.get(chat.id) || _loadPersistedMessages(chat.id);
        setMessages(cached);
        setLoading(!cached.length);
        setLoadError(null);
    }, [chat?.id]);

    useEffect(() => {
        if (!chat?.id) return;
        // The mount-to-first-snapshot fallback. If 8 seconds pass and
        // the snapshot still hasn't arrived (slow Wi-Fi, Firestore
        // sync hiccup), surface an error state with Retry instead of
        // leaving the spinner spinning forever.
        const timeoutId = setTimeout(() => {
            // 2026-06-14 — bumped 8s → 15s (matches the chat list). On iOS
            // WKWebView the Firestore stream goes stale after backgrounding,
            // so the first message snapshot on reopen can take >8s while the
            // SDK reconnects — the old floor tripped Retry prematurely. The
            // visibilitychange auto-retry below heals a truly-dead stream
            // without a tap.
            setLoadError((prev) => prev || 'timeout');
            setLoading(false);
        }, 15000);

        const q = query(
            collection(db, 'chats', chat.id, 'messages'),
            orderBy('createdAt', 'desc'),
            limit(messageLimit)
        );
        // Unmount guard — perf audit 2026-05-28 #2: snapshot can
        // fire AFTER the user navigates to another chat, leaving us
        // calling setState on an unmounted/superseded effect. The
        // alive flag short-circuits all the state writes in that
        // window so React stops logging warnings and we stop
        // overwriting fresh state from the new effect.
        let alive = true;
        let gotSnapshot = false;
        // Starved-listener rescue (2026-09-01, Andrew: "click on a chat
        // group im in and its not loading"). A wedged transport gives the
        // listener NO emit and NO error — the only exits were the 15s
        // Retry screen and the 3-min probe. At 6s with nothing painted,
        // force a SERVER read of the same query: on a slow-but-alive link
        // it paints the thread now; on a wedged one it HANGS → the read
        // watchdog revives the transport at 8s and both the read and the
        // listener come back. The live snapshot supersedes when it lands.
        // 2026-12-09 — Myia: the thread showed only OLD messages until she
        // closed and reopened the app. The phone's cache paints instantly
        // (that counts as "got a snapshot"), so the rescue above never fired
        // and the 15s timeout was cleared — a stale connection left the
        // cached copy on screen forever with no error. The test is now "no
        // SERVER-confirmed data yet", and the same server read runs again
        // whenever the app comes back to the foreground.
        let serverEmits = 0;   // live-listener server emits — a newer truth than any read in flight
        let refreshBusy = false;
        const serverRefresh = async (onlyIfUnconfirmed) => {
            if (!alive || refreshBusy) return;
            if (onlyIfUnconfirmed && serverConfirmedRef.current) return;
            refreshBusy = true;
            const emitsAtStart = serverEmits;
            try {
                const snap = await getDocsFromServer(q);
                if (!alive) return;
                // The listener delivered server data meanwhile — it's newer.
                if (serverEmits !== emitsAtStart) return;
                if (onlyIfUnconfirmed && serverConfirmedRef.current) return;
                serverConfirmedRef.current = true;   // server truth
                setServerConfirmed(true);
                const list = [];
                snap.forEach(d => list.push({ id: d.id, ...d.data() }));
                list.reverse();
                _cacheMessages(chat.id, list.slice(-50));
                setMessages(prev => mergeServerMessages(list, prev));
                setLoading(false);
                setLoadError(null);
                clearTimeout(timeoutId);
            } catch { /* the read watchdog revives a wedged link; the listener resumes */ }
            finally { refreshBusy = false; }
        };
        const rescueId = setTimeout(() => { serverRefresh(true); }, 3000);
        // A second try in case the first read hit the link mid-revive.
        const rescueId2 = setTimeout(() => { serverRefresh(true); }, 12000);
        let resumeId = null;
        const onThreadResume = (e) => {
            if ((e?.detail?.hiddenMs || 0) < 5000) return;
            // Away long enough for the link to go stale: hold mark-read until
            // fresh server data is back (a stale screen must not stamp
            // "read" over messages it isn't showing), then fetch it.
            serverConfirmedRef.current = false;
            setServerConfirmed(false);
            clearTimeout(resumeId);
            resumeId = setTimeout(() => { serverRefresh(false); }, 1500);
        };
        window.addEventListener('ddmau:resume', onThreadResume);
        serverRefreshRef.current = serverRefresh;
        // 2026-09-23 chat audit M1 — includeMetadataChanges. When this
        // thread's messages are already in the SDK cache, the first emit is
        // fromCache and the server's confirmation is METADATA-ONLY (no doc
        // changed) — without this option that emit never arrived, so the
        // mark-read honesty gate below never opened: the unread dot stuck and
        // "Seen by" was never written. It also delivers the pending→acked
        // flip for writes that don't change data on ack (e.g. a reaction's
        // arrayUnion), which used to leave "Sending…" up.
        // Metadata-only emits whose pending set didn't change are dropped
        // right after the gate update, so no list rebuild / re-render.
        let lastPendingSig = null;
        const unsub = onSnapshot(q, { includeMetadataChanges: true }, (snap) => {
            if (!alive) return;
            const firstEmit = !gotSnapshot;
            gotSnapshot = true;
            if (!snap.metadata.fromCache) serverEmits += 1;
            if (!snap.metadata.fromCache && !serverConfirmedRef.current) {
                serverConfirmedRef.current = true;
                setServerConfirmed(true);
            }
            clearTimeout(timeoutId);
            // 2026-09-25 chat review #10 — "pending" means the MESSAGE itself
            // isn't server-acked yet (createdAt serverTimestamp still null),
            // not "this doc has any local write": a reaction / pin / vote on an
            // old message set hasPendingWrites and flashed "🕓 Sending…" on it.
            const isUnsent = (d) => d.metadata.hasPendingWrites && d.get('createdAt') == null;
            let pendingSig = '';
            snap.forEach(d => { if (isUnsent(d)) pendingSig += d.id + ','; });
            if (!firstEmit && pendingSig === lastPendingSig && snap.docChanges().length === 0) {
                // Metadata-only (cache→server confirm, sync-state flip).
                // Only the history-exhausted decision can depend on it.
                if (snap.size < messageLimit && !snap.metadata.fromCache) setHasMore(false);
                return;
            }
            lastPendingSig = pendingSig;
            const list = [];
            // 2026-08-11 (chat forensics C2) — stamp `_pending` from snapshot
            // metadata. hasPendingWrites is true while the write is queued
            // locally (offline / slow Wi-Fi) and flips false when the server
            // acks — the ack resolves the serverTimestamp (a data change), so
            // the listener re-fires and the flag clears without needing
            // includeMetadataChanges. The bubble footer renders "Sending…"
            // instead of a timestamp while pending, so the user gets honest
            // per-message state instead of a locked composer.
            snap.forEach(d => list.push({
                id: d.id,
                ...d.data(),
                ...(isUnsent(d) ? { _pending: true } : {}),
            }));
            // Snapshot is newest-first because of the desc order; reverse
            // so render order stays oldest-first / newest-at-bottom.
            list.reverse();
            // Keep for instant re-open paint. Cap at the base window (50):
            // after Load-older grew the list, re-opening painted 100+ cached
            // messages and then the fresh 50-limit snapshot truncated it a
            // beat later — a visible yank if the user scrolled up quickly
            // (2026-07-22 audit N6).
            // Strip the ephemeral _pending flag from the cache — a re-open
            // paints from here before the live snapshot lands, and a stale
            // "Sending…" on an already-delivered message would lie.
            _cacheMessages(chat.id, list.slice(-50).map(m => {
                if (!m._pending) return m;
                const { _pending, ...rest } = m;
                return rest;
            }));
            setMessages(list);
            setLoading(false);
            setLoadError(null);
            // If we got fewer than we asked for, there's no older to load.
            // ⚠ CRITICAL fromCache guard (2026-07-22 audit H4): with the
            // persistent local cache, the FIRST snapshot is often the cached
            // partial (e.g. 23 cached msgs < 50, or the old 50 right after
            // Load-older bumps the limit to 100). Deciding "no more history"
            // off that cached partial permanently hid the Load-older button
            // for the rest of the session. Only trust a server-confirmed
            // snapshot — and restore the button whenever a full window
            // arrives (the limit was satisfied, so older may exist).
            if (snap.size >= messageLimit) {
                setHasMore(true);
            } else if (!snap.metadata.fromCache) {
                setHasMore(false);
            }
        }, (err) => {
            // Was just console.warn — silent failure mode. Now we
            // surface the error in the UI so the user knows to retry
            // (or knows something is wrong with their network/perms)
            // instead of seeing a blank chat forever. Permission-denied
            // is the most likely real cause (rules tightened a chat
            // someone was previously in); network errors auto-recover
            // when Firestore re-establishes its WebSocket so a Retry
            // tap will usually succeed.
            if (!alive) return;
            clearTimeout(timeoutId);
            console.warn('messages snapshot failed:', err);
            setLoadError(err?.code || err?.message || 'load-failed');
            setLoading(false);
        });
        return () => {
            alive = false;
            clearTimeout(timeoutId);
            clearTimeout(rescueId);
            clearTimeout(rescueId2);
            clearTimeout(resumeId);
            window.removeEventListener('ddmau:resume', onThreadResume);
            if (serverRefreshRef.current === serverRefresh) serverRefreshRef.current = null;
            unsub();
        };
    }, [chat?.id, messageLimit, subscriptionGen]);

    // Retry handler — bumps subscriptionGen to force the message
    // subscription effect to re-run with a fresh listener. Called by
    // the error-state "Retry" button below.
    const retryMessageLoad = useCallback(() => {
        setLoadError(null);
        setLoading(true);
        setSubscriptionGen(g => g + 1);
    }, []);

    // 2026-06-14 — auto-recover on foreground (mirrors ChatCenter). If the app
    // was backgrounded and the iOS WKWebView Firestore stream went stale, the
    // open thread can land on a dead listener and show Retry. When the app/tab
    // becomes visible again and we're in an error state, re-fire the message
    // subscription automatically so it heals without a tap.
    useEffect(() => {
        const onVisible = () => {
            if (document.visibilityState !== 'visible') return;
            if (loadError) retryMessageLoad();
        };
        document.addEventListener('visibilitychange', onVisible);
        return () => document.removeEventListener('visibilitychange', onVisible);
    }, [loadError, retryMessageLoad]);

    // 2026-12-09 — the chat list (a separate listener) knows the newest
    // message id. If this open thread doesn't have it 5s later, the thread's
    // own stream went stale while on screen (an iPad left open) — fetch from
    // the server. Once per newest-message id, so it can't loop.
    const lastMsgId = chat?.lastMessage?.id || null;
    const messagesRef = useRef(messages);
    messagesRef.current = messages;
    const staleCheckedRef = useRef(null);
    useEffect(() => {
        if (!lastMsgId || staleCheckedRef.current === lastMsgId) return undefined;
        if (messages.some(m => m && m.id === lastMsgId)) return undefined;
        const t = setTimeout(() => {
            if (messagesRef.current.some(m => m && m.id === lastMsgId)) return;
            staleCheckedRef.current = lastMsgId;
            serverRefreshRef.current?.(false);
        }, 5000);
        return () => clearTimeout(t);
    }, [lastMsgId, messages]);

    // 2026-12-09 — reading a chat clears its banners from the lock screen /
    // Notification Center (once fresh data is on screen and the app is open).
    useEffect(() => {
        if (!chat?.id || !serverConfirmed || !pageVisible) return;
        clearDeliveredChatNotifications(chat.id);
    }, [chat?.id, serverConfirmed, pageVisible, lastMsgId]);

    // Load-older handler — bumps the limit by another 50. Re-runs the
    // subscription effect above against the new limit, which re-fetches
    // (Firestore can't extend a snapshot's limit incrementally).
    //
    // 2026-05-28 Audit #7 — flagged this as potentially overlapping
    // subscriptions on slow networks. Verified: useEffect cleanup is
    // synchronous, so the OLD onSnapshot's unsub() always fires before
    // the NEW one opens — no overlap. The remaining cost is bandwidth
    // (50 → 100 → 150 messages each re-sent through the WebSocket on
    // every Load Older tap, not incremental), which in practice is
    // bounded by the fact that staff almost never scroll back past the
    // initial 50. A snapshot-pagination refactor (startAfter cursor +
    // separate subscriptions for the older slice) would fix the
    // re-fetch but is medium-risk for negligible production impact.
    // MAX_MESSAGE_LIMIT below caps runaway growth from accidental
    // long-press / rapid-tap.
    const MAX_MESSAGE_LIMIT = 2000;
    // 2026-07-22 (audit N5) — scroll-position restore. Older messages are
    // PREPENDED when the bigger snapshot lands, and the message list has
    // `overflow-anchor: none` (needed for the bottom-pin behavior), so the
    // viewport used to jump deep into history. Capture the scroll metrics at
    // tap time; the layout effect below compensates scrollTop by exactly the
    // prepended height before the browser paints.
    const scrollRestoreRef = useRef(null);
    function loadOlderMessages() {
        const el = scrollRef.current;
        if (el) {
            // #11 — `at` + `firstId` let planScrollRestore tell a real
            // prepend from bottom growth and expire a restore that never ran.
            scrollRestoreRef.current = {
                height: el.scrollHeight, top: el.scrollTop,
                firstId: messages[0]?.id || null, at: Date.now(),
            };
        }
        setMessageLimit(n => Math.min(n + 50, MAX_MESSAGE_LIMIT));
    }

    // ── Per-conversation notification sweep (2026-09-23 chat audit M2) ──
    // The onChatMessageCreated CF writes a chat_message/mention/reply
    // notification per recipient per message, and only ChatCenter's tab-entry
    // sweep cleared them — so the Chat badge counted UP while the user sat
    // reading inside the thread. Each time this thread marks itself read we
    // queue a sweep of THIS chat's unread chat notifications (equality/`in`
    // filters only, quiet posture — see markChatNotificationsRead).
    // Throttled: first sweep ≥4s after the request (the CF writes the
    // notification a beat after the message lands), then at most one per 15s
    // while messages stream in, with a follow-up if a request arrived inside
    // the settle window of the sweep that just ran. A queued sweep is NOT
    // cancelled on unmount — it's a fire-and-forget write with no setState.
    const notifSweepTimerRef = useRef(null);
    const lastNotifSweepAtRef = useRef(0);
    const lastNotifSweepReqAtRef = useRef(0);
    // 2026-09-25 chat review #14 — plus ONE bounded late sweep ~15s after a
    // sweep that had no follow-up: a cold-started CF can write the last
    // message's notification after the settle window, which left the badge
    // stuck until the next message / tab exit (see nextNotifSweepStep). A
    // new message's mark-read re-requests as before, so the late one only
    // matters for the last message of a burst.
    const requestNotifSweep = useCallback(() => {
        if (!staffName || !chat?.id) return;
        lastNotifSweepReqAtRef.current = Date.now();
        if (notifSweepTimerRef.current) return; // the queued sweep covers it
        const who = staffName;
        const cid = chat.id;
        const arm = (isLate = false) => {
            const delay = isLate
                ? LATE_NOTIF_SWEEP_MS
                : planNotifSweepDelay({ now: Date.now(), lastSweepAt: lastNotifSweepAtRef.current });
            notifSweepTimerRef.current = setTimeout(() => {
                const firedAt = Date.now();
                lastNotifSweepAtRef.current = firedAt;
                markChatNotificationsRead(who, { chatId: cid, max: 200 }).finally(() => {
                    notifSweepTimerRef.current = null;
                    const step = nextNotifSweepStep({ firedAt, lastRequestAt: lastNotifSweepReqAtRef.current, wasLate: isLate });
                    if (step === 'followup') arm(false);
                    else if (step === 'late') arm(true);
                });
            }, delay);
        };
        arm(false);
    }, [staffName, chat?.id]);

    // 2026-09-25 chat review #9 / #23 — the one read-marker writer both
    // mark-read effects use (fire-time checks stay in the effects).
    //  • #9: skip the write when this viewer's marker already covers every
    //    loaded message from someone else (and the list's lastActivityAt) —
    //    the no-op write's pending serverTimestamp is what flashed an
    //    already-read chat as unread in the list. Reads the LIVE chat /
    //    messages (latestThreadRef, declared below; set during render).
    //  • #23: FieldPath varargs, not a template dot-path — staff names are
    //    free text and a "." in one wrote a nested map instead of the key
    //    (same house rule as announcements.js / handleAck).
    // The per-chat notification sweep is still requested either way.
    const writeReadMarker = () => {
        if (!chat?.id || !staffName) return;
        const live = latestThreadRef.current;
        requestNotifSweep();
        if (!markReadNeeded(live?.chat || chat, live?.messages || messages, staffName)) return;
        quietUpdateDoc(doc(db, 'chats', chat.id), new FieldPath('lastReadByName', staffName), serverTimestamp())
            .catch(e => console.warn('markRead failed:', e));
    };

    // ── Mark read on view + on each new message ────────────────────
    // We write a single lastReadByName.{name} timestamp on the chat doc.
    // Dot-notation update preserves other members' read markers.
    //
    // Debounced 1.5s (AUDIT CHAT-002). Previous version fired a write
    // on EVERY messages.length change — so 10 messages streaming in
    // via snapshot triggered 10 writes back to Firestore just to
    // mark-read. With ~30 staff × ~50 chats × ~200 messages/day, that
    // adds up to ~75K wasted writes/day. Debouncing collapses each
    // burst of arrivals into one write while the user is reading.
    useEffect(() => {
        if (!chat?.id || !staffName) return;
        // 2026-07-22 (audit M12 residual): don't mark read before any
        // messages have actually rendered. On a slow/failed first load the
        // 1.5s timer used to fire on the EMPTY thread and write a read
        // marker — a false "Seen by" for messages the viewer never saw.
        if (!messages.length) return;
        // 2026-09-23 (M1/m5): nothing to arm until this device holds
        // server-confirmed data, or while the app/tab is hidden. Both are
        // deps below, so the effect re-arms the moment either flips.
        if (!serverConfirmed || !pageVisible) return;
        const t = setTimeout(() => {
            // 2026-06-14 — only mark fully-read when the viewer is actually at
            // the bottom (i.e. has seen the newest messages). Before, any
            // messages.length change — including new messages streaming in
            // while the user was scrolled UP reading history — wrote a
            // read-marker and silently cleared the unread badge for messages
            // they never saw. atBottomRef is the same flag the auto-scroll
            // uses; reading .current at fire-time is safe (it's initialized by
            // the time this delayed callback runs). Opening a chat starts at
            // bottom (atBottom defaults true), so the normal "open = read"
            // case is unchanged.
            if (!atBottomRef.current) return;
            if (!serverConfirmedRef.current) return;   // cache paint — not seen yet
            if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
            writeReadMarker();
        }, 1500);
        return () => clearTimeout(t);
        // CORRECTNESS FIX (audit P2, 2026-07-14): key on the NEWEST message's
        // identity, not messages.length. Messages are capped at `limit` (50), so
        // once a busy channel hits the cap, length stays 50 as new messages
        // stream in — the old dep never changed, so the read-marker stopped
        // updating and the viewer kept showing an unread dot (and never appeared
        // in others' "seen by") while staring right at the thread.
    }, [chat?.id, staffName, messages[messages.length - 1]?.id, serverConfirmed, pageVisible, requestNotifSweep]);

    // ── Auto-scroll-to-bottom on new messages ──────────────────────
    // Skip auto-scroll if the user has scrolled up >100px from bottom —
    // they're probably reading older messages, don't yank them.
    //
    // Andrew 2026-05-31: switched useEffect → useLayoutEffect. The
    // previous version ran AFTER paint, so on chat-open the user saw
    // ~1 frame of messages anchored to the TOP, then a visible
    // "snap" down to the bottom on the next frame. Felt laggy /
    // jumpy. useLayoutEffect runs synchronously between commit and
    // paint, so the scroll position is correct in the first painted
    // frame — the user lands at the newest message instantly with no
    // flash. Trade-off is a tiny pre-paint block to set scrollTop;
    // for the chat thread length we render, this is sub-ms and not
    // noticeable.
    const scrollRef = useRef(null);
    const innerRef = useRef(null);
    const atBottomRef = useRef(true);
    const scrollRafRef = useRef(0);
    const [atBottom, setAtBottom] = useState(true);
    useLayoutEffect(() => { atBottomRef.current = atBottom; }, [atBottom]);
    // 2026-12-09 — "New messages" line + "↓ N new" button (like other staff
    // chat apps). The read marker is captured ONCE when the thread opens, so
    // the line stays where the person left off while they read.
    const [readAtOpenMs] = useState(() => tsToMillis(chat?.lastReadByName?.[staffName]));
    const firstUnreadId = useMemo(
        () => firstUnreadMessageId(messages, readAtOpenMs, staffName),
        [messages, readAtOpenMs, staffName],
    );
    const [leftBottomAnchor, setLeftBottomAnchor] = useState(null);
    useEffect(() => {
        if (atBottom) { setLeftBottomAnchor(null); return; }
        setLeftBottomAnchor(prev => prev || (messagesRef.current[messagesRef.current.length - 1]?.id || null));
    }, [atBottom]);
    const newBelowCount = useMemo(
        () => (atBottom ? 0 : countNewAfter(messages, leftBottomAnchor, staffName)),
        [atBottom, messages, leftBottomAnchor, staffName],
    );
    // Lots unread on open → start at the line, not the bottom (a long
    // backlog skimmed past from the bottom is how messages get missed).
    // Once per open, only in the first 20s and only if they haven't scrolled.
    const unreadJumpDoneRef = useRef(false);
    const openedAtRef = useRef(Date.now());
    useLayoutEffect(() => {
        if (unreadJumpDoneRef.current || !firstUnreadId) return;
        if (Date.now() - openedAtRef.current > 20000 || !atBottomRef.current) { unreadJumpDoneRef.current = true; return; }
        const el = scrollRef.current;
        const line = el && el.querySelector('[data-unread-line]');
        if (!el || !line) return;
        unreadJumpDoneRef.current = true;
        const top = line.getBoundingClientRect().top - el.getBoundingClientRect().top;
        if (top >= 0) return;   // the line is already on screen — stay at the bottom
        atBottomRef.current = false;
        setAtBottom(false);
        el.scrollTop = Math.max(0, el.scrollTop + top - 8);
    }, [firstUnreadId]);
    useEffect(() => () => { if (scrollRafRef.current) cancelAnimationFrame(scrollRafRef.current); }, []);
    useLayoutEffect(() => {
        if (!atBottom) return;
        const el = scrollRef.current;
        if (el) el.scrollTop = el.scrollHeight;
        // 2026-07-21 (chat audit) — key on the NEWEST message's id, not
        // messages.length. Messages are capped at `limit` (50); on a busy
        // channel length stays pinned at 50 as new messages stream in, so the
        // length dep never changed and new arrivals at the bottom stopped
        // auto-scrolling into view. Same cap bug the mark-read effect above
        // already fixed. (ResizeObserver only masked it when heights differed.)
    }, [messages[messages.length - 1]?.id, atBottom]);

    // 2026-07-22 (audit N5) — apply the Load-older scroll restore (see
    // loadOlderMessages). Runs before paint; only fires while a restore is
    // pending, and only once real growth is observed (the cache may re-fire
    // the OLD window first with no new content — skip that one).
    // 2026-09-25 chat review #11 — the record is now timestamped + tagged
    // with the first message id at tap time (planScrollRestore): a load that
    // prepended nothing left it armed forever and the next arrival at the
    // BOTTOM threw the view back up. Applies only once older rows really
    // prepended; dropped when stale with no bigger window in flight, or when
    // the viewer is pinned to the bottom.
    useLayoutEffect(() => {
        const pending = scrollRestoreRef.current;
        if (!pending) return;
        const el = scrollRef.current;
        if (!el) return;
        const plan = planScrollRestore(pending, {
            now: Date.now(),
            firstId: messages[0]?.id || null,
            atBottom: atBottomRef.current,
            scrollHeight: el.scrollHeight,
            inFlight: hasMore && messages.length < messageLimit,
        });
        if (plan.action === 'apply') {
            el.scrollTop = plan.top;
            scrollRestoreRef.current = null;
        } else if (plan.action === 'drop') {
            scrollRestoreRef.current = null;
        }
    }, [messages[0]?.id, messages.length, hasMore, messageLimit]);

    // 2026-07-21 (chat audit, bug #1) — mark-read when you scroll back DOWN to
    // the bottom. The main mark-read effect only re-runs on a NEW message id;
    // if a message arrived while you were scrolled up (so it bailed on
    // !atBottom) and you then scrolled down to read it, nothing re-fired and
    // the unread dot stuck / you never showed in others' "Seen by". Firing on
    // the atBottom→true transition closes that gap. Idempotent updateDoc.
    // 2026-07-22 (audit N3): only fire on the false→true TRANSITION of
    // atBottom. With plain deps this effect also re-ran on every message
    // arrival while already at bottom — duplicating the main mark-read
    // effect's write (2× write volume + chats-snapshot echo per burst).
    const prevAtBottomForReadRef = useRef(true);
    useEffect(() => {
        const wasAtBottom = prevAtBottomForReadRef.current;
        prevAtBottomForReadRef.current = atBottom;
        if (!chat?.id || !staffName || !atBottom || wasAtBottom || !messages.length) return;
        const t = setTimeout(() => {
            if (!atBottomRef.current) return;
            if (!serverConfirmedRef.current) return;   // cache paint — not seen yet
            if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
            writeReadMarker();   // #9/#23 — skips the no-op write, FieldPath-safe
        }, 1500);
        return () => clearTimeout(t);
    }, [chat?.id, staffName, atBottom, messages.length]);
    // ── ResizeObserver — handles the "bottom → jump up → bottom" jitter
    //
    // Andrew 2026-05-31: opening a chat showed a visible jump-up-then-
    // back-down. Root cause is the iMessage-style `justify-end
    // min-h-full` trick on the inner wrapper. When total content
    // height < viewport, justify-end pushes messages to the bottom of
    // the scroll container. When an image (or async-loaded element)
    // finishes loading and pushes total height > viewport, the flex
    // collapses out of justify-end mode and the content reflows to
    // top-anchored — the user sees their bottom-pinned view jump
    // UP by the image height. The previous img-load listener fired
    // post-paint, so the jump was visible before the snap-back.
    //
    // ResizeObserver fires synchronously after layout but BEFORE
    // paint. We re-snap to bottom there, so the user only ever sees
    // the final corrected position — no jitter. Catches everything:
    // image loads, font swaps, async-rendered reply previews, date
    // dividers, you name it.
    //
    // Also pairs well with overflow-anchor: none on the scroll
    // container (set on the parent JSX below) to stop the browser's
    // automatic scroll-anchoring heuristic from competing with us.
    useEffect(() => {
        const el = scrollRef.current;
        const inner = innerRef.current;
        if (!el || !inner) return;
        if (typeof ResizeObserver === 'undefined') return; // very old browsers
        let lastH = inner.getBoundingClientRect().height;
        // 2026-09-25 chat review #13 — also watch the SCROLL CONTAINER's own
        // height. When the composer grows (multi-line draft, reply pill,
        // staged attachment) the list viewport shrinks while scrollTop stays
        // put, so the newest message slid below the fold. Re-pin when the
        // viewport shrinks while pinned to the bottom.
        let lastViewH = el.clientHeight;
        const ro = new ResizeObserver(() => {
            const h = inner.getBoundingClientRect().height;
            const viewH = el.clientHeight;
            const contentChanged = h !== lastH;
            const viewShrank = viewH < lastViewH;
            lastH = h;
            lastViewH = viewH;
            if (!contentChanged && !viewShrank) return;
            // Only re-anchor if the user was already pinned to bottom.
            // If they've scrolled up to read older messages, leave them.
            if (!atBottomRef.current) return;
            el.scrollTop = el.scrollHeight;
        });
        ro.observe(inner);
        ro.observe(el);
        return () => ro.disconnect();
    }, []);
    // 2026-09-25 chat review (improvement) — the viewer's own send always
    // lands in view: re-pin to the bottom even when they had scrolled up to
    // read history (their new bubble used to appear off-screen). The auto-
    // scroll effect then follows the new message in (atBottom dep).
    function pinToBottom() {
        atBottomRef.current = true;
        setAtBottom(true);
        const el = scrollRef.current;
        if (el) el.scrollTop = el.scrollHeight;
    }
    function handleScroll() {
        // 2026-06-25 perf — the scroll-freeze fix. Previously this read
        // scrollHeight (forces layout) and called setAtBottom on EVERY scroll
        // tick; on a long thread that re-rendered the whole ChatThread mid-
        // gesture (re-running groupByDate + the per-bubble comparator) and the
        // list locked under the finger. Now: measure at most once per frame,
        // and only setState when the boolean actually flips.
        if (scrollRafRef.current) return;
        scrollRafRef.current = requestAnimationFrame(() => {
            scrollRafRef.current = 0;
            const el = scrollRef.current;
            if (!el) return;
            const next = (el.scrollHeight - el.scrollTop - el.clientHeight) < 100;
            if (next !== atBottomRef.current) {
                atBottomRef.current = next;
                setAtBottom(next);
            }
        });
    }
    // 2026-05-24 audit fix: iOS soft keyboard opens → viewport shrinks
    // by ~270px → the still-running scroll handler reads "gap > 100"
    // and flips atBottom to false → subsequent incoming messages no
    // longer auto-scroll to the new bottom. Caused users to think
    // their messages went off-screen. visualViewport.resize fires
    // when the keyboard slides in/out on iOS; on resize, re-evaluate
    // and if we WERE at bottom, snap the list back to bottom.
    useEffect(() => {
        const vv = typeof window !== 'undefined' ? window.visualViewport : null;
        if (!vv) return;
        const onViewport = () => {
            const el = scrollRef.current;
            if (!el) return;
            // If we were at bottom pre-resize, re-anchor after the
            // layout settles. requestAnimationFrame so the new
            // viewport dimensions are committed before we measure.
            if (atBottom) {
                requestAnimationFrame(() => {
                    if (el) el.scrollTop = el.scrollHeight;
                });
            }
        };
        vv.addEventListener('resize', onViewport);
        return () => vv.removeEventListener('resize', onViewport);
    }, [atBottom]);

    // ── Composer state ────────────────────────────────────────────
    // 2026-08-25 perf — the draft text now lives INSIDE <Composer> (every
    // keystroke used to re-render this whole component). The parent reaches
    // it through this bridge: getDraft() for reads in send/schedule/caption
    // handlers, setDraft(valueOrFn) for clears/recovers. The bridge is
    // registered by Composer on mount; before that (or when the composer is
    // locked) get returns '' and set is a no-op — both are safe because all
    // callers are user-initiated from the composer itself.
    const draftApiRef = useRef(null);
    const getDraft = () => draftApiRef.current?.get?.() ?? '';
    const setDraft = (v) => { draftApiRef.current?.set?.(v); };

    // ── ST5 (2026-08-29) — draft survival across forced reloads ───
    // Deploy broadcasts (forceRefresh reloads web clients ≤60s after a
    // deploy, mid-typing or not — ~8 of those on 08-26 alone), the
    // versionFloor gate, the Firestore-revive escalation, pull-to-refresh
    // and manual reloads all kill the page and took the composer draft
    // with it. On pagehide (the iOS-reliable unload signal — same
    // precedent as toast.js:98 / OnboardingApply.jsx; beforeunload kept
    // as a desktop backup) we stash the draft in sessionStorage; the
    // mount effect below restores it exactly once. sessionStorage scopes
    // recovery to the same tab — a reload comes back, a closed tab
    // doesn't leak drafts to other devices/tabs.
    // TEXT-ONLY recovery: a staged attachment and the replyTarget can't
    // survive a reload anyway (object URLs die with the page), and
    // chat-SWITCH draft loss is pre-existing behavior, untouched here.
    // composerLocked case: the bridge is null → getDraft() returns '' →
    // the stash handler stores nothing, and restore's setDraft no-ops.
    useEffect(() => {
        if (!chat?.id) return undefined;
        const stash = (e) => {
            // bfcache entry (persisted) — the page stays alive with its
            // state intact; stashing would double-restore later. Skip.
            if (e && e.persisted === true) return;
            try {
                // Refresh ChatCenter's reopen stamp (ddmau:lastOpenChat)
                // with a fresh ts: its 10-min TTL is otherwise measured
                // from thread-OPEN, so a long compose session would not
                // auto-reopen after the reload this pagehide precedes.
                sessionStorage.setItem('ddmau:lastOpenChat', JSON.stringify({ id: chat.id, staffName, ts: Date.now() }));
                const text = getDraft();
                if (!text.trim()) return;
                sessionStorage.setItem(`chatDraft:${chat.id}`, JSON.stringify({
                    chatId: chat.id,
                    staffName,
                    text: text.slice(0, 16384),
                    ts: Date.now(),
                }));
            } catch { /* storage blocked/full — draft loss, not a crash */ }
        };
        window.addEventListener('pagehide', stash);
        window.addEventListener('beforeunload', stash);
        return () => {
            window.removeEventListener('pagehide', stash);
            window.removeEventListener('beforeunload', stash);
        };
    }, [chat?.id, staffName]);

    // Restore leg. NON-DESTRUCTIVE read (2026-08-29 — was read-AND-delete,
    // which destroyed the stash even when a guard failed): the entry is
    // deleted only when it's garbage, expired, or successfully restored.
    // A different user's draft (shared iPad) stays put for THAT user's
    // return; no resurrection loop is possible because a successful
    // restore deletes, and the send paths clear. Composer registers the
    // draft bridge in ITS mount effect, which runs BEFORE this parent
    // effect in the same commit (child effects flush first), so
    // setDraft is live here.
    useEffect(() => {
        if (!chat?.id) return;
        const key = `chatDraft:${chat.id}`;
        const drop = () => { try { sessionStorage.removeItem(key); } catch { /* ignore */ } };
        let stored = null;
        try {
            const raw = sessionStorage.getItem(key);
            if (!raw) return;
            stored = JSON.parse(raw);
        } catch { drop(); return; }   // corrupt entry — clean it up
        if (!stored || stored.chatId !== chat.id || !stored.text || typeof stored.text !== 'string') { drop(); return; }
        // 15-minute TTL (missing/garbage ts fails the check) — expired = delete.
        if (!Number.isFinite(stored.ts) || Date.now() - stored.ts >= 15 * 60 * 1000) { drop(); return; }
        // Shared-iPad guard: a draft stashed by a different signed-in
        // user must never surface for the next one — but stays stored.
        if (stored.staffName !== staffName) return;
        if (getDraft()) return;  // never clobber text already typed — keep the stash
        setDraft(stored.text);
        drop();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [chat?.id]);

    // Unmount stash (2026-08-29): pagehide only covers page-death. The
    // SILENT draft erasers — idle relock, tab switch, remote-strand
    // recovery closing the thread, readOnly flip, error boundary — all
    // unmount the Composer with no pagehide event and the text just
    // vanished. Composer calls this from its own unmount cleanup (the
    // parent's cleanup runs AFTER the bridge is nulled, so it must be
    // the child's). Same store + guards as the pagehide stash; the
    // restore leg above brings it back when THIS chat reopens.
    const stashDraftOnUnmount = (text) => {
        try {
            const t = String(text || '');
            if (!chat?.id || !t.trim()) return;
            sessionStorage.setItem(`chatDraft:${chat.id}`, JSON.stringify({
                chatId: chat.id,
                staffName,
                text: t.slice(0, 16384),
                ts: Date.now(),
            }));
        } catch { /* storage blocked/full — draft loss, not a crash */ }
    };

    // Belt-and-suspenders for the send paths: pagehide normally means
    // the page is gone, but a beforeunload-initiated navigation CAN be
    // canceled — leaving a stale stash behind that would resurrect an
    // already-sent draft on the next reload. Send paths clear it.
    const clearDraftStash = () => {
        try { if (chat?.id) sessionStorage.removeItem(`chatDraft:${chat.id}`); } catch { /* ignore */ }
    };

    const [sending, setSending] = useState(false);
    const [recording, setRecording] = useState(false);
    const [uploadProgress, setUploadProgress] = useState(null); // { kind, pct }
    const uploadTaskRef = useRef(null); // in-flight resumable upload (for cancel — audit M10)
    const [typingNames, setTypingNames] = useState([]);
    // ── Pending media attachment (Andrew 2026-05-27) ────────────────
    // When the user picks a photo/video or finishes a voice memo, we
    // now STAGE it as a preview in the composer instead of uploading
    // + sending immediately. The user can add an optional text
    // caption, keep typing, swap to a different attachment, or
    // cancel — and the actual upload + send only happens when they
    // tap the send arrow.
    // Single slot (matches the per-message schema: one mediaUrl per
    // msg). Shape:
    //   {
    //     kind:       'image' | 'video' | 'audio',
    //     uploadFile: Blob | File,   // the blob to actually upload
    //                                //   (resized for images; raw
    //                                //   for video/audio)
    //     previewUrl: string,        // local object URL — MUST be
    //                                //   revoked on clear/unmount
    //                                //   (see cleanup useEffect)
    //     mimeType:   string,
    //     width?:     number,
    //     height?:    number,
    //     duration?:  number,
    //     filename?:  string,
    //   }
    const [pendingAttachment, setPendingAttachment] = useState(null);

    // ── Feature drawers / modals ──────────────────────────────────
    const [showPinsDrawer, setShowPinsDrawer] = useState(false);
    const [ackDashboardMsg, setAckDashboardMsg] = useState(null);
    const [taskModalMsg, setTaskModalMsg] = useState(null);
    const [contextMenuMsg, setContextMenuMsg] = useState(null);  // {message, anchorRect}
    const [highlightMsgId, setHighlightMsgId] = useState(null);  // scroll-target after jump-to
    // ── Reply target ────────────────────────────────────────────────
    // When the user picks "Reply" from a message's action menu we stash
    // a snapshot of the target here ({ id, senderName, snippet, type })
    // — NOT a live message reference, because the target could get
    // edited / deleted between pick and send. The Composer renders the
    // snippet as a pill above the textarea with an ✕ to clear; the
    // sendMessage path stamps it onto the new message's `replyTo`
    // field. Bubble renderer reads `message.replyTo` and draws the
    // quoted preview on top of the bubble (tap → scroll to original).
    const [replyTarget, setReplyTarget] = useState(null);
    const [showPollModal, setShowPollModal] = useState(false);
    const [pollSubmitting, setPollSubmitting] = useState(false);
    const [showScheduleModal, setShowScheduleModal] = useState(false);
    const [show86Modal, setShow86Modal] = useState(false);
    const [posting86, setPosting86] = useState(false);
    // Same-tick double-tap guards for the 86 post/resolve paths (2026-07-22
    // audit M13) — state-based guards only bite after a re-render.
    const posting86Ref = useRef(false);
    const pollSubmittingRef = useRef(false);
    // 2026-09-02 chat audit — mark-read honesty gate: a thread painted
    // from the module cache (or the SDK's local cache) shows STALE
    // messages; stamping lastRead then claimed the viewer saw messages
    // that hadn't even loaded (false Seen-by, wrongly-cleared unread).
    // Mark-read waits until this device has server-confirmed data for
    // THIS chat: set by a !fromCache snapshot or a successful rescue
    // fetch, reset on every chat switch.
    const serverConfirmedRef = useRef(false);
    const resolving86Ref = useRef(false);
    // ── Inline edit state ───────────────────────────────────────────
    // editingMessageId: which bubble is currently in the "swap text
    //   for textarea" mode. Only one message can be edited at a time;
    //   tapping Edit on another implicitly cancels the first.
    // We don't store the draft text here — the inline editor manages
    // its own local input state. We just track WHICH bubble.
    const [editingMessageId, setEditingMessageId] = useState(null);
    // 2026-05-24 — `notifyAnyway` state removed (chat always pushes).
    // See the import-block comment up top.
    // ── Scheduled messages in this chat (for the banner above composer)
    // Light subscription — we just need the count + a quick list to show
    // the "📅 3 scheduled · view" link. Detailed cancel/edit lives in
    // ChatScheduledDrawer (lazy-mounted on tap).
    const [scheduledMessages, setScheduledMessages] = useState([]);
    const [showScheduledDrawer, setShowScheduledDrawer] = useState(false);

    // ── Translation preferences ──────────────────────────────────
    // Viewer's target language for translations. Chat-side preference
    // (in /chat_prefs/{me}) wins; falls back to the staff-record
    // preferredLanguage; defaults to the current UI language. Auto-
    // translate fires the Cloud Function for every foreign message
    // when ON — when OFF, the user has to tap the "🌐 Translate"
    // chip per message.
    const [autoTranslate, setAutoTranslate] = useState(false);
    const targetLang = useMemo(() => {
        return viewer?.preferredLanguage || (isEs ? 'es' : 'en');
    }, [viewer?.preferredLanguage, isEs]);
    useEffect(() => {
        if (!staffName) return;
        let cancelled = false;
        (async () => {
            try {
                const snap = await getDoc(doc(db, 'chat_prefs', staffName));
                if (cancelled) return;
                if (snap.exists()) {
                    setAutoTranslate(!!snap.data()?.autoTranslate);
                }
            } catch (e) {
                console.warn('autoTranslate pref load failed:', e);
            }
        })();
        return () => { cancelled = true; };
    }, [staffName]);

    // ── Jump-to-message from chat search ─────────────────────────
    // ChatCenter passes jumpToMessageId from the search panel; we
    // scroll the element into view + flash the highlight ring. The
    // effect only fires when the id changes AND messages contain it,
    // so the initial load doesn't trigger before subscriptions land.
    const lastJumpedRef = useRef(null);
    // 2026-09-23 chat audit M4 — in-thread jump requests (the pins drawer)
    // ride the SAME path as the search jump prop, including the auto-grow
    // below, so a pin older than the loaded window is fetched instead of
    // the tap doing nothing. `n` makes a repeat tap on the same pin a new
    // request. A new search target from ChatCenter supersedes it.
    const [localJump, setLocalJump] = useState(null); // { id, n }
    useEffect(() => { setLocalJump(null); }, [jumpToMessageId]);
    const jumpTargetId = localJump ? localJump.id : jumpToMessageId;
    const jumpKey = localJump ? `local:${localJump.id}:${localJump.n}` : jumpToMessageId;
    const requestJumpToMessage = useCallback((id) => {
        if (!id) return;
        setLocalJump(prev => ({ id, n: (prev?.n || 0) + 1 }));
    }, []);
    // 2026-09-25 chat review #2 — jump timers live in a ref, cleared only by
    // the NEXT jump or unmount. They used to be the jump effect's cleanup, so
    // any listener update right after the jump (the effect depends on
    // `messages`) killed the 160ms scroll + the 2.8s highlight clear while the
    // re-run bailed on lastJumpedRef — and the forced setAtBottom(false) had
    // already run, so auto-scroll + mark-read stayed OFF. After the smooth
    // scroll settles (~650ms) we re-measure the real position instead of
    // trusting the forced false (a target already near the bottom scrolls
    // nothing and fires no scroll event to correct it).
    const jumpTimersRef = useRef([]);
    const clearJumpTimers = () => {
        jumpTimersRef.current.forEach(clearTimeout);
        jumpTimersRef.current = [];
    };
    useEffect(() => () => clearJumpTimers(), []);
    function performJump(targetId) {
        if (!targetId) return;
        clearJumpTimers();
        setHighlightMsgId(targetId);
        // Off BEFORE scrolling so the bottom auto-pin / ResizeObserver don't
        // fight scrollIntoView (ref too — they read it synchronously).
        atBottomRef.current = false;
        setAtBottom(false);
        // 160ms (was 60): the progressive first paint (P1-1) fills the older
        // rows in ≤120ms, and the target may be one of them.
        jumpTimersRef.current.push(setTimeout(() => {
            const el = document.getElementById(`msg-${targetId}`);
            el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
            jumpTimersRef.current.push(setTimeout(() => {
                const sc = scrollRef.current;
                if (!sc) return;
                const next = isNearBottom(sc);
                if (next !== atBottomRef.current) {
                    atBottomRef.current = next;
                    setAtBottom(next);
                }
            }, 650));
        }, 160));
        jumpTimersRef.current.push(setTimeout(() => setHighlightMsgId(null), 2800));
    }
    useEffect(() => {
        if (!jumpTargetId) return;
        if (!messages.some(m => m.id === jumpTargetId)) return;
        // Fire once per target. `messages` gets a fresh array ref on every
        // snapshot (incoming msg, reaction, ~1.5s mark-read write), and
        // jumpToMessageId stays set until a different chat opens — without
        // this guard every snapshot re-yanks scroll back to the jumped-to
        // message and re-arms the highlight timer.
        if (lastJumpedRef.current === jumpKey) return;
        lastJumpedRef.current = jumpKey;
        performJump(jumpTargetId);
        // No cleanup on purpose — see jumpTimersRef.
    }, [jumpKey, jumpTargetId, messages]);

    // 2026-07-26 audit — the effect above is a silent no-op when the search
    // hit is OLDER than the loaded window (the search panel reads up to 200
    // messages per chat; the thread loads 50). Tapping such a result opened
    // the chat scrolled to the bottom with no highlight and no explanation.
    // Auto-grow the window (same re-subscribe mechanism as Load-older) until
    // the target is in range, bounded at 500 messages; past the bound — or
    // when server-confirmed history is exhausted (message deleted) — fall
    // back to an honest toast instead of doing nothing.
    const JUMP_AUTO_LOAD_LIMIT = 500;
    useEffect(() => {
        if (!jumpTargetId) return;
        if (lastJumpedRef.current === jumpKey) return; // already handled
        if (loading) return;                 // wait for the current window to land
        if (!messages.length) return;        // first snapshot not in yet
        if (messages.some(m => m.id === jumpTargetId)) return; // main effect handles it
        // Only act once the CURRENT window has actually filled — after a limit
        // bump the effect re-fires on cached echoes of the old (smaller)
        // window, and without this gate those echoes would race the limit
        // straight to the cap (and toast) before any new data arrived.
        const windowSettled = messages.length >= messageLimit;
        if (hasMore && windowSettled && messageLimit < JUMP_AUTO_LOAD_LIMIT) {
            setMessageLimit(n => Math.min(n + 100, JUMP_AUTO_LOAD_LIMIT));
            return;
        }
        if (!hasMore || (windowSettled && messageLimit >= JUMP_AUTO_LOAD_LIMIT)) {
            // Give up honestly — mark handled so the toast fires once per target.
            lastJumpedRef.current = jumpKey;
            toast(
                hasMore
                    ? tx('Older message — tap "Load older messages" to reach it.',
                         'Mensaje antiguo — toca "Cargar mensajes antiguos" para verlo.')
                    : tx('Message not found — it may have been deleted.',
                         'Mensaje no encontrado — puede haber sido eliminado.'),
                { kind: 'warn' }
            );
        }
        // Otherwise a bigger window is in flight — wait for its snapshot.
    }, [jumpKey, jumpTargetId, messages, loading, hasMore, messageLimit]);

    // ── My personal ack set for this chat (so I can show "✓ Read") ──
    // Subscribe to /chats/{id}/acks where userName == me. Small per-user
    // set; renderer checks if (msg.id in myAcks) to flip the announcement
    // card to its "acknowledged" state.
    const [myAcks, setMyAcks] = useState(new Set());
    useEffect(() => {
        if (!chat?.id || !staffName) return;
        // Bounded (correctness/leak audit, 2026-07-14): one ack doc is created
        // per message this user acknowledges, so on a busy channel this set
        // grows with volume and streamed unbounded into memory for the whole
        // time the thread was open. The visible messages are capped at 50, so we
        // never need more than a couple hundred acks to flip the "✓ Read" state
        // on what's on screen. Newest-first + cap keeps it small on iPad.
        // 2026-07-22 (audit N7): the comment above says "newest-first" but
        // there was NO orderBy — default doc-id order is effectively random,
        // so past 200 acks in one chat, RECENT acks could drop from the set
        // and acknowledged announcements re-showed "Mark as read". Composite
        // index (acks: userName ASC, ackedAt DESC) added to
        // firestore.indexes.json in the same release.
        const q = query(
            collection(db, 'chats', chat.id, 'acks'),
            where('userName', '==', staffName),
            orderBy('ackedAt', 'desc'),
            limit(200)
        );
        let alive = true;
        const unsub = onSnapshot(q, (snap) => {
            if (!alive) return;
            const set = new Set();
            snap.forEach(d => {
                const data = d.data();
                if (data.messageId) set.add(data.messageId);
            });
            setMyAcks(set);
        }, () => {});
        return () => { alive = false; unsub(); };
    }, [chat?.id, staffName]);

    // Pinned-message count for the top-of-thread banner.
    // 2026-09-23 chat audit M4 — driven by a small server query of THIS
    // chat's pinned messages instead of the 50-message window: in a busy
    // chat an older pin fell out of the window, so the banner vanished, the
    // 5-pin cap under-counted (a 6th pin got through) and the drawer's jump
    // did nothing. Equality-only (pinned == true) + limit → no composite
    // index needed; ordering + deleted-filtering happen client-side in
    // sortPinsForBanner. The windowed list stays as the fallback until the
    // first pins snapshot lands (or if the listener errors). Local pin/unpin
    // writes echo into this query immediately (latency compensation).
    const windowPinnedMessages = useMemo(
        () => messages.filter(m => m.pinned === true && !m.deleted),
        [messages]
    );
    const [serverPins, setServerPins] = useState(null); // null = not loaded
    useEffect(() => {
        if (!chat?.id) return undefined;
        setServerPins(null);
        let alive = true;
        const q = query(
            collection(db, 'chats', chat.id, 'messages'),
            where('pinned', '==', true),
            limit(50),
        );
        const unsub = onSnapshot(q, (snap) => {
            if (!alive) return;
            const list = [];
            snap.forEach(d => list.push({ id: d.id, ...d.data() }));
            setServerPins(sortPinsForBanner(list));
        }, (err) => {
            // Keep the windowed fallback — never blank the banner on error.
            console.warn('pinned-messages snapshot failed:', err);
        });
        return () => { alive = false; unsub(); };
    }, [chat?.id]);
    const pinnedMessages = serverPins || windowPinnedMessages;
    // Latest-value mirror for action handlers. The memoized MessageBubble
    // deliberately ignores handler identity, so a bubble can hold a
    // handleX closure from an OLDER render — whose `chat` / `messages` /
    // pin count are stale. The 2026-09-23 fixes that decide from those
    // values (pin cap, "is this the previewed message?") read them here.
    // Stamped during render (idempotent; read only from event handlers).
    const latestThreadRef = useRef(null);
    latestThreadRef.current = { chat, messages, pinnedCount: pinnedMessages.length };

    // 2026-05-24 — off-shift detection subscription + memo deleted.
    // The Cloud Function still has its off-shift gate, but chat_message
    // / chat_mention are in ALWAYS_DELIVER_TYPES so they bypass it.
    // Per Andrew's "all chat pushes regardless of shift", we additionally
    // always send forceDeliver: true from this file. The "today's shifts"
    // snapshot that fed this is gone — saves an unnecessary subscription
    // per chat thread.

    // Subscribe to MY pending scheduled messages in this chat. The
    // Cloud Function flips status='sent' (or deletes) when delivered;
    // we only render `status==='pending'`. Capped to 20 — the realistic
    // number a person schedules is single digits.
    useEffect(() => {
        if (!chat?.id || !staffName) return;
        const q = query(
            collection(db, 'scheduled_messages'),
            where('chatId', '==', chat.id),
            where('createdBy', '==', staffName),
            where('status', '==', 'pending'),
            orderBy('sendAt', 'asc'),
            limit(20),
        );
        let alive = true;
        const unsub = onSnapshot(q, (snap) => {
            if (!alive) return;
            const list = [];
            snap.forEach(d => list.push({ id: d.id, ...d.data() }));
            setScheduledMessages(list);
        }, (err) => console.warn('scheduled snapshot failed:', err));
        return () => { alive = false; unsub(); };
    }, [chat?.id, staffName]);

    // ── Typing indicator ──────────────────────────────────────────
    // We heartbeat into chat.typingByName[me] = serverTimestamp() on
    // each keypress; consumers filter stale entries client-side. The
    // doc fan-out is cheap because typingByName is small per chat.
    const lastTypingRef = useRef(0);
    function maybeSendTyping() {
        const now = Date.now();
        if (now - lastTypingRef.current < 2000) return; // throttle to 2s
        lastTypingRef.current = now;
        // RAW primitive on purpose (C1 exception): the typing heartbeat fires
        // every 2s while composing, and routing it through watchdogWrite would
        // flash the "Saving…" pill on slow-but-healthy Wi-Fi for a write
        // nobody cares about. Ephemeral, best-effort, self-expiring (5s TTL)
        // — a wedged transport still gets revived by the real send/read
        // traffic, which IS watchdogged.
        // 2026-09-25 chat review #23 — FieldPath varargs: a "." in a staff
        // name made the template dot-path write a nested map.
        _fsUpdateDoc(doc(db, 'chats', chat.id),
            new FieldPath('typingByName', staffName), serverTimestamp(),
        ).catch(() => {});
    }
    useEffect(() => {
        // Filter the chat.typingByName map for fresh entries (<5s old),
        // excluding the viewer themselves. We pull from chat (passed in
        // from parent's snapshot) so this updates live.
        //
        // 2026-07-26 audit — sticky-indicator fix. This effect only re-ran on
        // a NEW snapshot; if the typer's clear write was lost (app killed /
        // offline mid-type), no further snapshot ever arrived and the last
        // computed "X is typing…" stuck on screen FOREVER. Re-run the same
        // staleness filter on a timer at the earliest entry's expiry so the
        // indicator always clears client-side — no new writes needed.
        const map = chat?.typingByName || {};
        let timer = null;
        const recompute = () => {
            const now = Date.now();
            const entries = Object.entries(map)
                .filter(([name]) => name !== staffName)
                .map(([name, ts]) => [
                    name,
                    ts?.toMillis ? ts.toMillis() : (ts?.seconds ? ts.seconds * 1000 : 0),
                ])
                .filter(([, ms]) => ms && (now - ms) < TYPING_TTL_MS);
            const fresh = entries.map(([name]) => name);
            // 2026-07-21 (chat audit, perf) — the parent re-fires this on every
            // chats snapshot (typing heartbeats fire ~every 2s per typer). Bail out
            // when the computed list is unchanged so we don't trigger a needless
            // re-render of the whole thread each heartbeat.
            setTypingNames(prev =>
                (prev.length === fresh.length && prev.every((n, i) => n === fresh[i]))
                    ? prev : fresh);
            if (entries.length > 0) {
                const nextExpiry = Math.min(...entries.map(([, ms]) => ms + TYPING_TTL_MS));
                timer = setTimeout(recompute, Math.max(nextExpiry - now, 250));
            }
        };
        recompute();
        return () => { if (timer) clearTimeout(timer); };
    }, [chat?.typingByName, staffName]);

    // Pick a target to reply to. Snapshots the relevant fields so the
    // reply survives later edits/deletes of the original. We only carry
    // a 120-char snippet — enough to identify the message at a glance
    // without bloating the new message doc.
    function handleReply(message) {
        if (!message?.id) return;
        // Snippet is stored in Firestore with the sender's language at write time —
        // a future polish would store message.type instead and translate at read
        // time so the recipient sees their own language. For now Spanish staff
        // at least get Spanish labels for THEIR replies.
        const snippet = (message.text || '').replace(/\s+/g, ' ').trim().slice(0, 120)
            || (message.type === 'image' ? tx('📷 Photo', '📷 Foto')
                : message.type === 'video' ? tx('🎬 Video', '🎬 Video')
                : message.type === 'audio' ? tx('🎤 Voice', '🎤 Voz')
                : '');
        setReplyTarget({
            id: message.id,
            senderName: message.senderName,
            snippet,
            type: message.type,
        });
    }

    // ── Send a text message ───────────────────────────────────────
    //
    // Re-entry guard via a ref (production audit 2026-05-22). The
    // existing `sending` state was checked but it's a React state
    // setter — React batches setState across handlers in the same
    // tick, so on a fast Enter-then-click (or two finger-taps from
    // a fast mobile keyboard) BOTH calls could pass `if (sending)`
    // before either setSending(true) committed, landing two
    // messages in Firestore. sendingRef updates synchronously.
    const sendingRef = useRef(false);
    // 2026-12-19 — managers can mark the next message Important: the server
    // sends a second alert after 3 hours to whoever hasn't read it.
    const canMarkImportant = canPostAnnouncements(viewer, isAdmin, isManager);
    const [important, setImportant] = useState(false);
    useEffect(() => { setImportant(false); }, [chat?.id]);
    const schedulingRef = useRef(false);   // re-entry guard for handleScheduleSend (chat audit bug #3)

    // ── Failed-send queue ──────────────────────────────────────────
    // Audit follow-up 2026-05-23: previously a failed send just
    // popped a toast and DROPPED the user's text — they'd retype
    // from scratch with no idea what they'd written. Now: on any
    // sendMessage rejection, we capture the body + replyTo on this
    // queue and render a small "Failed to send · Retry" banner
    // above the composer. The retry handler re-runs sendMessage
    // with the captured payload; on success the entry leaves the
    // queue. Per-chat (cleared on chat switch). Bounded to 5
    // entries so a chronic-failure loop doesn't grow forever.
    const [failedSends, setFailedSends] = useState([]);
    useEffect(() => { setFailedSends([]); }, [chat?.id]);

    async function handleSendText() {
        const body = getDraft().trim();
        if (!body) return;
        if (sendingRef.current) return;
        sendingRef.current = true;
        // Capture the payload before we mutate composer state — if
        // the send fails we want to recover the EXACT body the
        // user typed, even if they've started typing the next one.
        const capturedReply = replyTarget;
        // 2026-05-24 — chat always force-delivers. See top-of-file comment.
        const capturedNotify = true;
        // 2026-08-11 (chat forensics C2) — NON-BLOCKING text send. The old
        // flow awaited the server ack (`await sendMessage`) with the whole
        // composer disabled — on slow/offline restaurant Wi-Fi the ack can
        // take seconds-to-minutes (Firestore queues, it doesn't reject), so
        // the composer sat locked on "sending" while the message was already
        // visible in the thread. Now: clear the composer immediately (the
        // bubble renders instantly via latency compensation, footer shows
        // "Sending…" until the ack — see the _pending stamp above) and let
        // the user keep typing. The failed-send queue still catches real
        // REJECTIONS (permission/invalid) below.
        //
        // sendingRef guards the same-tick double-fire (Enter + click before
        // React flushes the cleared draft); it's released on the next tick —
        // by then the draft state is '' so a second Enter is a no-op.
        const capturedImportant = canMarkImportant && important;
        setDraft('');
        setReplyTarget(null);
        setImportant(false);
        clearDraftStash();  // ST5 — a sent draft must never resurrect
        setTimeout(() => { sendingRef.current = false; }, 0);
        pinToBottom();      // own send always lands in view (2026-09-25)
        try {
            await sendMessage({
                chat, staffName, viewer, staffList,
                type: 'text',
                text: body,
                replyTo: capturedReply,
                forceDeliver: capturedNotify,
                important: capturedImportant,
            });
        } catch (e) {
            console.warn('send text failed:', e);
            setFailedSends(prev => {
                // Drop oldest if we'd exceed the cap. 5 is enough
                // headroom for a brief outage; chronic failures
                // signal a bigger problem the user should see fast.
                const next = [...prev, {
                    id: `f${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                    body,
                    replyTo: capturedReply,
                    forceDeliver: capturedNotify,
                    important: capturedImportant,
                    failedAt: Date.now(),
                }];
                return next.slice(-5);
            });
            toast(tx('Send failed — saved for retry', 'Error al enviar — guardado'), { kind: 'error' });
        }
    }

    // Retry a previously-failed text send. Drops from the queue on
    // success; leaves it in place on failure so the user can keep
    // trying. Uses the same sendingRef guard so a retry can't
    // collide with an in-flight new send.
    async function retryFailedSend(id) {
        const item = failedSends.find(f => f.id === id);
        if (!item) return;
        if (sendingRef.current) return;
        sendingRef.current = true;
        // C2 — remove from the queue OPTIMISTICALLY before re-sending. The
        // retried message renders as a pending bubble immediately; if we left
        // the "Failed · Retry" banner up while a queued (offline) retry never
        // resolved, a second tap would post the message twice. On a real
        // rejection the catch re-adds it.
        setFailedSends(prev => prev.filter(f => f.id !== id));
        setTimeout(() => { sendingRef.current = false; }, 0);
        try {
            await sendMessage({
                chat, staffName, viewer, staffList,
                type: 'text',
                text: item.body,
                replyTo: item.replyTo,
                forceDeliver: item.forceDeliver,
                important: item.important === true,
            });
        } catch (e) {
            console.warn('retry send failed:', e);
            setFailedSends(prev => [...prev.filter(f => f.id !== id), item].slice(-5));
            toast(tx('Still failing — check your connection', 'Aún falla — revisa tu conexión'), { kind: 'error' });
        }
    }

    // Drop a failed send the user has given up on. Also exposed
    // as "Edit instead" via copying the body back to the composer.
    function discardFailedSend(id) {
        setFailedSends(prev => prev.filter(f => f.id !== id));
    }
    function recoverFailedSendToDraft(id) {
        const item = failedSends.find(f => f.id === id);
        if (!item) return;
        // Append to existing draft if one's in progress, otherwise
        // replace. Either way the user can edit before retrying.
        setDraft(prev => (prev.trim() ? `${prev} ${item.body}` : item.body));
        setFailedSends(prev => prev.filter(f => f.id !== id));
    }

    // ── Stage media (photo / video) ────────────────────────────────
    // 2026-05-27 — Andrew: "when we add a photo or video or voice
    // memo i want it to load in the message input board and then i
    // send it when we want." Previously this function uploaded to
    // Firebase Storage and called sendMessage() inline; now it just
    // resizes/probes the file and parks it in `pendingAttachment`
    // so the composer can render a preview. The real upload+send
    // is deferred to `sendStagedAttachment()`, fired when the user
    // taps the send arrow (which is now also wired to fire whenever
    // a staged attachment is present, regardless of caption text).
    async function handleMediaPick(e, kind) {
        const file = e.target.files?.[0];
        e.target.value = ''; // reset so re-picking same file fires change
        if (!file) return;
        if (kind === 'video' && file.size > MAX_VIDEO_BYTES) {
            toast(tx('Video too large (250MB max).', 'Video muy grande (250MB máx).'), { kind: 'warn' });
            return;
        }
        // 2026-08-11 (C8) — document attachments. No resize/probe; validate
        // by EXTENSION against the FILE_EXT_MIME allowlist (browsers report
        // unreliable MIME types for docs) and normalize the contentType from
        // it so storage.rules' allowlist always matches. Stage and return —
        // the shared sendStagedAttachment path does the upload + send.
        if (kind === 'file') {
            const ext = (file.name?.split('.').pop() || '').toLowerCase();
            const mime = FILE_EXT_MIME[ext];
            if (!mime) {
                toast(tx(
                    'That file type isn’t supported. Use PDF, Word, Excel, PowerPoint, CSV, or TXT.',
                    'Tipo de archivo no soportado. Usa PDF, Word, Excel, PowerPoint, CSV o TXT.',
                ), { kind: 'warn' });
                return;
            }
            if (file.size > MAX_FILE_BYTES) {
                toast(tx('File too large (25MB max).', 'Archivo muy grande (25MB máx).'), { kind: 'warn' });
                return;
            }
            setPendingAttachment({
                kind: 'file',
                uploadFile: file,
                previewUrl: null,    // no visual preview for documents
                mimeType: mime,      // normalized from extension, not the browser's guess
                filename: file.name || `file.${ext}`,
                size: file.size,
            });
            return;
        }
        // Briefly disable the composer while we resize/probe — these
        // are fast (sub-second) but blocking. Not an upload, so we
        // don't show an upload-progress bar.
        setSending(true);
        try {
            let uploadFile = file;
            let width, height, duration;
            let posterBlob = null;
            // The upload's real type: a resized photo is ALWAYS a JPEG (it was
            // stored as .heic/.png with the original type before 2026-09-25).
            let mimeType = file.type;
            if (kind === 'image') {
                const resized = await resizeImage(file, MAX_IMAGE_DIM);
                uploadFile = resized.blob;
                width = resized.width;
                height = resized.height;
                mimeType = 'image/jpeg';
            } else if (kind === 'video') {
                const meta = await probeVideo(file);
                duration = meta.duration;
                width = meta.width;
                height = meta.height;
                posterBlob = meta.posterBlob || null;
                mimeType = normalizeVideoMime(file.type, file.name);
            }
            // Build a local preview URL the composer can render. Note:
            // the useEffect cleanup above revokes the PREVIOUS value's
            // URL automatically when setPendingAttachment fires, so
            // back-to-back picks don't leak.
            const previewUrl = URL.createObjectURL(uploadFile);
            setPendingAttachment({
                kind,
                uploadFile,
                previewUrl,
                mimeType,
                width, height, duration,
                posterBlob,
                posterPreviewUrl: posterBlob ? URL.createObjectURL(posterBlob) : null,
                // Photos upload as .jpg (the resize output), whatever the
                // camera named them.
                filename: kind === 'image'
                    ? `${(file.name || 'photo').replace(/\.[^.]+$/, '')}.jpg`
                    : (file.name || ''),
            });
        } catch (err) {
            console.warn(`${kind} stage failed:`, err);
            toast(tx('Could not load file', 'No se pudo cargar el archivo'), { kind: 'error' });
        } finally {
            setSending(false);
        }
    }

    // ── Send a staged attachment (photo / video / voice memo) ─────
    // Mirrors the upload+send flow that handleMediaPick / uploadVoice
    // USED to do inline; now it's deferred to the moment the user
    // taps the send arrow so they can add captions, cancel, or swap
    // files before committing. The draft text becomes the caption.
    // On failure we KEEP the staged attachment so the user can
    // retry without re-picking.
    async function sendStagedAttachment() {
        if (!pendingAttachment) return;
        if (sendingRef.current) return;
        const att = pendingAttachment;
        // 2026-09-02 chat audit: capture the caption NOW. It used to be
        // read AFTER the upload awaited — leaving the thread mid-upload
        // unmounted the composer and the media message silently sent
        // without its caption.
        const caption = getDraft().trim();
        sendingRef.current = true;
        setSending(true);
        setUploadProgress({ kind: att.kind, pct: 0 });
        try {
            // Extension picking:
            //   • voice: mime decides m4a vs webm
            //   • photo/video: original filename suffix
            let ext;
            if (att.kind === 'audio') {
                ext = att.mimeType?.includes('mp4') ? 'm4a' : 'webm';
            } else {
                ext = (att.filename?.split('.').pop() || 'bin').toLowerCase();
            }
            // 2026-07-22 (audit M11) — STABLE storage path per staged
            // attachment. The old code minted a fresh path on every attempt,
            // so each failed-then-retried send orphaned the previous upload
            // in Storage forever. Stamping the id on the staged object means
            // a retry OVERWRITES the same object instead.
            if (!att.storageId) {
                att.storageId = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
            }
            const path = `chats/${chat.id}/${att.storageId}.${ext}`;
            const r = sref(storage, path);
            // 2026-07-22 (audit M10) — resumable upload with live progress +
            // cancel. uploadBytes gave a frozen "Uploading…" for the whole
            // transfer (3-30 min for a 250MB video on kitchen Wi-Fi) with no
            // way out. uploadBytesResumable streams progress events; the
            // cancel button calls task.cancel(), which rejects the promise
            // with storage/canceled (handled silently below — the staged
            // attachment is kept so the user can retry or discard it).
            const task = uploadBytesResumable(r, att.uploadFile, { contentType: att.mimeType });
            uploadTaskRef.current = task;
            await new Promise((resolve, reject) => {
                task.on('state_changed', (snap) => {
                    const pct = snap.totalBytes > 0
                        ? Math.round((snap.bytesTransferred / snap.totalBytes) * 100)
                        : 0;
                    // Only setState when the rounded pct actually moved —
                    // resumable uploads fire per chunk, and a 250MB video
                    // was re-rendering the whole thread ~1,000×.
                    setUploadProgress((prev) => (prev && prev.pct === pct && prev.kind === att.kind) ? prev : { kind: att.kind, pct });
                }, reject, resolve);
            });
            uploadTaskRef.current = null;
            const url = await getDownloadURL(r);
            // Video poster (captured on this phone at pick time): tiny JPEG,
            // so the bubble shows a frame immediately for everyone. Best-
            // effort — the server makes one too if this fails.
            let thumbnailUrl = null;
            let thumbnailPath = null;
            if (att.kind === 'video' && att.posterBlob) {
                try {
                    thumbnailPath = `chats/${chat.id}/${att.storageId}_thumb.jpg`;
                    const tr = sref(storage, thumbnailPath);
                    await uploadBytesResumable(tr, att.posterBlob, { contentType: 'image/jpeg' });
                    thumbnailUrl = await getDownloadURL(tr);
                } catch (e) {
                    console.warn('video poster upload failed (non-fatal):', e);
                    thumbnailUrl = null; thumbnailPath = null;
                }
            }
            await sendMessage({
                chat, staffName, viewer, staffList,
                type: att.kind,
                text: caption,            // optional caption (photos/videos);
                                     //   voice memos pre-2026-05-27 always
                                     //   sent text:'' — we now allow a
                                     //   caption on voice too, since the
                                     //   composer textarea is right there
                                     //   and the message schema supports it.
                mediaUrl: url,
                mediaPath: path,
                mediaType: att.mimeType,
                width: att.width,
                height: att.height,
                duration: att.duration,
                ...(thumbnailUrl ? { thumbnailUrl, thumbnailPath } : {}),
                // C8 — document bubbles render name + size and need them on
                // the message doc (the Storage URL is opaque).
                ...(att.kind === 'file' ? { filename: att.filename, size: att.size } : {}),
                replyTo: replyTarget,
                forceDeliver: true,
                important: canMarkImportant && important,
            });
            setDraft('');
            setReplyTarget(null);
            setImportant(false);
            clearDraftStash();  // ST5 — a sent caption must never resurrect
            setPendingAttachment(null);  // effect cleanup revokes URL
        } catch (err) {
            uploadTaskRef.current = null;
            if (err?.code === 'storage/canceled') {
                // User tapped Cancel — not an error. Staged attachment is
                // kept so they can re-send or discard it themselves.
                toast(tx('Upload cancelled', 'Subida cancelada'), { kind: 'info' });
            } else {
                console.warn(`${att.kind} send failed:`, err);
                toast(tx('Upload failed', 'Error al subir'), { kind: 'error' });
                // 2026-07-22 (audit M11) — if the UPLOAD succeeded but the
                // message write failed, delete the uploaded object so it
                // doesn't orphan in Storage (best-effort; a retry re-uploads
                // to the same stable path anyway).
                if (att.storageId) {
                    try {
                        let ext;
                        if (att.kind === 'audio') ext = att.mimeType?.includes('mp4') ? 'm4a' : 'webm';
                        else ext = (att.filename?.split('.').pop() || 'bin').toLowerCase();
                        deleteObject(sref(storage, `chats/${chat.id}/${att.storageId}.${ext}`)).catch(() => {});
                    } catch { /* best-effort */ }
                }
            }
        } finally {
            sendingRef.current = false;
            setSending(false);
            setUploadProgress(null);
        }
    }

    // Cancel an in-flight attachment upload (audit M10). Safe no-op when
    // nothing is uploading.
    function cancelUpload() {
        try { uploadTaskRef.current?.cancel(); } catch { /* already settled */ }
    }

    // Dispatcher wired to the composer's send arrow + Enter-to-send.
    // Routes to staged-attachment send when one is present (caption
    // is optional in that case), otherwise falls through to the
    // text-only send path — preserving today's behavior for
    // text-only messages.
    async function handleSend() {
        if (pendingAttachment) {
            // Own send lands in view (2026-09-25) — pinned here, in the
            // dispatcher, so the attachment upload path stays untouched.
            pinToBottom();
            await sendStagedAttachment();
        } else {
            await handleSendText();
        }
    }

    // ── Voice recording ───────────────────────────────────────────
    // MediaRecorder API. iOS Safari 14.5+ supports audio/mp4 (m4a);
    // Chrome/Android prefers audio/webm. We let the browser pick.
    const recorderRef = useRef(null);
    const recordChunks = useRef([]);
    const recordStartRef = useRef(0);
    const recordTimerRef = useRef(null);
    // 2026-09-23 chat audit m6 — in-flight guard. getUserMedia is async (and
    // shows the permission sheet on first use); a second tap/hold before it
    // resolved started a SECOND recorder whose stream was never stopped (mic
    // light stuck on, orphaned onstop staging a phantom memo).
    const startingRecordingRef = useRef(false);
    async function startRecording() {
        if (startingRecordingRef.current || recorderRef.current) return;
        startingRecordingRef.current = true;
        try {
            const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
            const mime = MediaRecorder.isTypeSupported('audio/webm')
                ? 'audio/webm'
                : (MediaRecorder.isTypeSupported('audio/mp4') ? 'audio/mp4' : '');
            const rec = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
            recordChunks.current = [];
            rec.ondataavailable = (e) => { if (e.data?.size > 0) recordChunks.current.push(e.data); };
            rec.onstop = async () => {
                const stoppedAt = Date.now();
                const duration = Math.max(1, Math.round((stoppedAt - recordStartRef.current) / 1000));
                const blob = new Blob(recordChunks.current, { type: rec.mimeType || 'audio/webm' });
                stream.getTracks().forEach(t => t.stop());
                if (blob.size < 1000) return; // too short = accidental tap; drop
                await uploadVoice(blob, duration);
            };
            rec.start();
            recorderRef.current = rec;
            recordStartRef.current = Date.now();
            // Auto-stop at MAX_RECORD_MS so a forgotten hold-to-record
            // doesn't fill Storage. Browsers don't auto-cap MediaRecorder
            // sessions on their own.
            if (recordTimerRef.current) clearTimeout(recordTimerRef.current);
            recordTimerRef.current = setTimeout(() => {
                if (recorderRef.current) stopRecording(false);
            }, MAX_RECORD_MS);
            setRecording(true);
        } catch (e) {
            console.warn('mic access failed:', e);
            // Actionable copy (2026-08-15): the bare "Mic access denied" read
            // like a broken app. Tell them it's a phone permission + where
            // to flip it, and that typing still works.
            toast(tx(
                'Voice memos need microphone permission — allow it in Settings → DD Mau → Microphone. Typing works as usual.',
                'Los memos de voz necesitan permiso de micrófono — actívalo en Ajustes → DD Mau → Micrófono. Escribir funciona igual.',
            ), { kind: 'error', duration: 6000 });
        } finally {
            startingRecordingRef.current = false;
        }
    }
    function stopRecording(cancel = false) {
        const rec = recorderRef.current;
        if (recordTimerRef.current) {
            clearTimeout(recordTimerRef.current);
            recordTimerRef.current = null;
        }
        if (!rec) return;
        try {
            if (cancel) {
                rec.ondataavailable = null;
                rec.onstop = () => rec.stream.getTracks().forEach(t => t.stop());
            }
            rec.stop();
        } catch {}
        recorderRef.current = null;
        setRecording(false);
    }

    // Unmount cleanup — production-audit 2026-05-22. If the user
    // navigates away mid-recording (switches chats, closes the tab,
    // hits the back button on mobile), the previous code left the
    // MediaRecorder + getUserMedia stream alive: the mic light on
    // iOS stayed on until the entire tab closed, and the auto-stop
    // timeout fired later against a stale ref. Cancel any in-flight
    // recording on unmount.
    useEffect(() => {
        return () => {
            if (recordTimerRef.current) {
                clearTimeout(recordTimerRef.current);
                recordTimerRef.current = null;
            }
            const rec = recorderRef.current;
            if (rec) {
                try {
                    rec.ondataavailable = null;
                    rec.onstop = null;
                    try { rec.stream?.getTracks?.().forEach(t => t.stop()); } catch {}
                    rec.stop();
                } catch {}
                recorderRef.current = null;
            }
        };
    }, []);

    // Pending-attachment object-URL cleanup. Every staged photo /
    // video / voice memo creates a `URL.createObjectURL()` blob URL
    // that the <img>/<video>/<audio> preview tags consume. Without
    // explicit `URL.revokeObjectURL()` the browser pins each blob
    // in memory until the tab closes — so back-to-back staging
    // (pick photo A → swap to photo B → swap to photo C) would
    // leak every prior blob.
    //
    // This effect's cleanup fires whenever `pendingAttachment`
    // changes (revoking the PREVIOUS value's URL) and on unmount
    // (revoking the FINAL value's URL — covers chat switches via
    // the parent's `key={chatId}` remount and tab navigation).
    useEffect(() => {
        return () => {
            if (pendingAttachment?.previewUrl) {
                try { URL.revokeObjectURL(pendingAttachment.previewUrl); } catch {}
            }
            if (pendingAttachment?.posterPreviewUrl) {
                try { URL.revokeObjectURL(pendingAttachment.posterPreviewUrl); } catch {}
            }
        };
    }, [pendingAttachment]);

    function clearPendingAttachment() {
        // The effect above handles URL.revokeObjectURL on the state
        // transition — we just null the slot here.
        setPendingAttachment(null);
    }
    // 2026-05-27 — function name is now misleading: it no longer
    // uploads anything. It just stages the voice blob into
    // pendingAttachment so the composer can render an <audio>
    // preview. The real Storage upload + sendMessage now lives in
    // sendStagedAttachment() (single choke-point with photo/video).
    // Kept the name `uploadVoice` only to minimize churn at the
    // single call site (rec.onstop above); semantically it's
    // "stagePendingVoice".
    async function uploadVoice(blob, duration) {
        try {
            const previewUrl = URL.createObjectURL(blob);
            setPendingAttachment({
                kind: 'audio',
                uploadFile: blob,
                previewUrl,
                mimeType: blob.type,
                duration,
                filename: `voice.${blob.type.includes('mp4') ? 'm4a' : 'webm'}`,
            });
        } catch (e) {
            console.warn('voice stage failed:', e);
            toast(tx('Voice capture failed', 'Error al grabar voz'), { kind: 'error' });
        }
    }

    // ── Action handlers (context-menu targets) ───────────────────
    // Acknowledge an announcement / ack-required message. Idempotent —
    // re-tapping does nothing because the doc id is deterministic.
    async function handleAck(message) {
        if (!message || !staffName) return;
        // 2026-07-22 (audit, ack-id collision): the slug alone collapsed
        // names that differ only in punctuation ("Maria B" vs "Maria-B" →
        // both "Maria_B"), so the second user's ack OVERWROTE the first's
        // (merge:true rewrote userName — the first user's ack vanished from
        // their own query). Append a tiny hash of the RAW name so distinct
        // names always get distinct doc ids. Reads are by the userName
        // FIELD, so pre-existing acks under old ids still count.
        const nameHash = (() => {
            let h = 0;
            const s = String(staffName);
            for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
            return (h >>> 0).toString(36);
        })();
        const ackId = `${message.id}_${staffName.replace(/[^a-zA-Z0-9]/g, '_')}_${nameHash}`;
        try {
            await setDoc(doc(db, 'chats', chat.id, 'acks', ackId), {
                messageId: message.id,
                userName: staffName,
                userId: viewer?.id || null,
                ackedAt: serverTimestamp(),
            }, { merge: true });
            // 2026-07-27 audit C2 — ack split-brain: this wrote only the
            // chat-side ack, but the AnnouncementPopup keys off
            // /announcements.{id}.acks, so it kept nagging after "Mark as
            // read" in the thread. Mirror the ack onto the announcement doc.
            // Varargs FieldPath form (house rule): a FieldPath can't be a
            // computed object key, and names are free text (dots corrupt a
            // template-string dot-path). Best-effort — the chat ack is the
            // primary write above.
            if (message.announcementGroupId) {
                updateDoc(doc(db, 'announcements', message.announcementGroupId),
                    new FieldPath('acks', staffName), new Date().toISOString(),
                ).catch(() => {});
            }
            recordAudit({
                action: 'chat.ack.complete',
                actorName: staffName,
                actorId: viewer?.id,
                targetType: 'message',
                targetId: message.id,
                details: { chatId: chat.id },
            });
        } catch (e) {
            // 2026-07-26 audit — was console.warn only: an offline/failed
            // write looked like success (the card never flipped to "✓ Read"
            // and the user had no idea why). Same fix on the pin / delete /
            // react / vote / close-poll handlers below.
            console.warn('ack failed:', e);
            toast(tx('Mark-as-read failed — check connection.', 'Error al marcar leído — revisa la conexión.'), { kind: 'error' });
        }
    }

    // Pin/unpin a message. Capacity check at 5 pins per channel —
    // managers see a prompt to unpin one first.
    async function handleTogglePin(message) {
        if (!message?.id) return;
        const isPinned = message.pinned === true;
        if (!isPinned && (latestThreadRef.current?.pinnedCount ?? pinnedMessages.length) >= 5) {
            toast(tx('Up to 5 messages can be pinned. Unpin one first.',
                     'Hasta 5 mensajes pueden estar fijados. Quita uno primero.'),
                  { kind: 'warn' });
            return;
        }
        try {
            await updateDoc(doc(db, 'chats', chat.id, 'messages', message.id), {
                pinned: !isPinned,
                pinnedBy: !isPinned ? staffName : null,
                pinnedAt: !isPinned ? serverTimestamp() : null,
            });
            recordAudit({
                action: isPinned ? 'chat.message.unpin' : 'chat.message.pin',
                actorName: staffName,
                actorId: viewer?.id,
                targetType: 'message',
                targetId: message.id,
                details: { chatId: chat.id },
            });
        } catch (e) {
            console.warn('pin toggle failed:', e);
            toast(
                isPinned
                    ? tx('Unpin failed — check connection.', 'Error al quitar fijado — revisa la conexión.')
                    : tx('Pin failed — check connection.', 'Error al fijar — revisa la conexión.'),
                { kind: 'error' }
            );
        }
    }

    // 2026-09-25 chat review #7 — patch chat.lastMessage only while it still
    // shows THIS message. Runs after the awaited message write: a cheap
    // prefilter on the latest chat doc this thread rendered (no read when it
    // clearly isn't the preview), then a re-check inside a transaction on the
    // server copy, so a message that landed in between never gets ITS preview
    // blanked/overwritten. Strict match — lastMessage.id, or lastMessage.ts ===
    // the message's createdAt (previewShowsMessage). Fire-and-forget.
    function patchPreviewIfShowing(message, patch, kind) {
        if (!patch || !message?.id || !chat?.id) return;
        const liveChat = latestThreadRef.current?.chat || chat;
        if (!previewShowsMessage(liveChat, message)) return;
        const chatRef = doc(db, 'chats', chat.id);
        watchdogTransaction(runTransaction(db, async (txn) => {
            const snap = await txn.get(chatRef);
            if (!snap.exists() || !previewShowsMessage(snap.data(), message)) return;
            txn.update(chatRef, patch);
        })).catch(e => console.warn(`lastMessage (${kind}) patch failed:`, e));
    }

    // Delete (soft) a message. Author can always; managers can delete
    // any in their channel. Audit log records the actor + content for
    // dispute resolution.
    async function handleDelete(message) {
        if (!message?.id) return;
        const canOwn = canDeleteOwnMessage(message, viewer);
        const canAny = canDeleteAnyMessage(chat, viewer, isAdmin, isManager);
        if (!canOwn && !canAny) return;
        const ok = window.confirm(tx('Delete this message?', '¿Eliminar este mensaje?'));
        if (!ok) return;
        try {
            await updateDoc(doc(db, 'chats', chat.id, 'messages', message.id), {
                deleted: true,
                deletedBy: staffName,
                deletedAt: serverTimestamp(),
            });
            // 2026-09-23 chat audit M5 — if the chat-list preview quotes this
            // message, it must stop quoting it for everyone. 2026-09-25 chat
            // review #7 — decided AFTER the write, against the latest chat doc
            // (see patchPreviewIfShowing), not before it.
            // Best-effort + not awaited: the delete itself already landed;
            // a failed preview patch must not report the delete failed.
            patchPreviewIfShowing(message, lastMessagePatchFor('delete', message), 'delete');
            recordAudit({
                action: 'chat.message.delete',
                actorName: staffName,
                actorId: viewer?.id,
                targetType: 'message',
                targetId: message.id,
                details: {
                    chatId: chat.id,
                    deletedByOther: !canOwn,
                    originalSender: message.senderName,
                    originalSnippet: (message.text || '').slice(0, 200),
                },
            });
        } catch (e) {
            console.warn('delete failed:', e);
            toast(tx('Delete failed — check connection.', 'Error al eliminar — revisa la conexión.'), { kind: 'error' });
        }
    }

    function handleCopyText(message) {
        const text = message?.text || '';
        if (!text) return;
        // The old bare try/catch could not catch the async rejection (it leaked
        // an unhandled promise rejection) and gave the user zero feedback.
        // Handle both branches and confirm the copy.
        if (!navigator.clipboard?.writeText) {
            toast(tx('Copy not supported here', 'Copiar no disponible aquí'), { kind: 'error' });
            return;
        }
        navigator.clipboard.writeText(text)
            .then(() => toast(tx('Copied', 'Copiado'), { kind: 'success' }))
            .catch(() => toast(tx('Copy failed', 'No se pudo copiar'), { kind: 'error' }));
    }

    // ── Edit a previously-sent message (own + within window) ─────
    // Patches the message doc with the new text + edited:true +
    // editedAt + editedBy. Wipes any cached translations because
    // the text changed — TranslatableText will refire on next view
    // if the auto-translate pref is on. Audit log captures the
    // original snippet + edit so disputes are resolvable.
    //
    // Note: notifications were already fired when the message was
    // sent. We don't re-notify on edit (a silent typo fix shouldn't
    // ping the whole channel). If someone needs to announce the
    // change, they should send a follow-up.
    async function handleEditMessage(message, newText) {
        if (!message?.id) return;
        if (!canEditMessage(message, viewer)) {
            // 2026-09-23 chat audit m4 — the 15-minute window can lapse while
            // the editor is open; Save used to silently do nothing and leave
            // the editor up. Say why and close it (the typed text is lost on
            // purpose — the message can no longer change).
            if (message.senderName === viewer?.name && isMessageEditable(message)) {
                toast(tx('Edit window closed — messages can only be edited for 15 minutes.',
                         'Se cerró el tiempo para editar — los mensajes solo se pueden editar por 15 minutos.'),
                      { kind: 'warn' });
            }
            setEditingMessageId(null);
            return;
        }
        const trimmed = String(newText || '').trim();
        if (!trimmed) return; // empty edit = no-op (use delete instead)
        if (trimmed === (message.text || '').trim()) {
            // No textual change — close the editor without writing
            // anything (avoids a noisy "edited" suffix from a fat-
            // finger Save with no actual edit).
            setEditingMessageId(null);
            return;
        }
        try {
            // 2026-05-24 audit fix: edit was leaving the stale `mentions[]`
            // array on the doc — if a user edited "hey team" → "hey @Andrea",
            // the bubble's "mentioned you" highlight never appeared, and any
            // filter on "your mentions" missed the edit. Conversely, removing
            // an @-name left the stale highlight on. Re-parse mentions and
            // patch alongside text. Intentional: we do NOT re-fire push
            // notifications for new mentions in an edit (CLAUDE.md policy —
            // avoid users gaming edits to re-ping people).
            const { mentions: nextMentions } = parseMentions(trimmed, staffList);
            await updateDoc(doc(db, 'chats', chat.id, 'messages', message.id), {
                text: trimmed,
                edited: true,
                editedAt: serverTimestamp(),
                editedBy: staffName,
                mentions: nextMentions,
                // Drop stale translations + auto-detected sourceLang
                // so the next viewer (or the auto-translate pref) re-
                // translates from the current text rather than serving
                // a stale Spanish version of the original.
                translations: {},
                sourceLang: null,
            });
            // 2026-09-23 chat audit M5 — keep the chat-list preview in step
            // with an edit of the previewed (newest) text message. Best-effort.
            // (#7 — matched after the write, by id / ts; see below.)
            patchPreviewIfShowing(message, lastMessagePatchFor('edit', message, trimmed), 'edit');
            recordAudit({
                action: 'chat.message.edit',
                actorName: staffName,
                actorId: viewer?.id,
                targetType: 'message',
                targetId: message.id,
                details: {
                    chatId: chat.id,
                    originalSnippet: (message.text || '').slice(0, 200),
                    editedSnippet: trimmed.slice(0, 200),
                },
            });
            setEditingMessageId(null);
        } catch (e) {
            console.warn('edit failed:', e);
            toast(tx('Edit failed', 'Error al editar'), { kind: 'error' });
        }
    }

    // ── Coverage-request actions (called by CoverageCard) ────────
    async function handleClaimCoverage(message) {
        try {
            await claimCoverage({
                chatId: chat.id, messageId: message.id,
                claimerName: staffName, claimerId: viewer?.id,
            });
        } catch (e) {
            const msg = String(e.message || e);
            if (msg === 'coverage_not_open') toast(tx('Already claimed.', 'Ya reclamado.'), { kind: 'warn' });
            else toast(tx('Claim failed.', 'Error al reclamar.'), { kind: 'error' });
        }
    }
    async function handleApproveCoverage(message) {
        try {
            await approveCoverage({
                chatId: chat.id, messageId: message.id,
                managerName: staffName, managerId: viewer?.id,
            });
        } catch (e) {
            toast(tx('Approve failed.', 'Error al aprobar.'), { kind: 'error' });
        }
    }
    async function handleDenyCoverage(message) {
        try {
            await denyCoverage({
                chatId: chat.id, messageId: message.id,
                managerName: staffName, managerId: viewer?.id,
            });
        } catch (e) {
            toast(tx('Deny failed.', 'Error al negar.'), { kind: 'error' });
        }
    }
    async function handleWithdrawCoverage(message) {
        try {
            await withdrawCoverage({
                chatId: chat.id, messageId: message.id,
                requesterName: staffName, requesterId: viewer?.id,
            });
        } catch (e) {
            toast(tx('Withdraw failed.', 'Error al retirar.'), { kind: 'error' });
        }
    }

    // ── Reaction toggle ──────────────────────────────────────────
    // We use dot-path arrayUnion / arrayRemove so two simultaneous
    // reactors don't overwrite each other. The previous "read map,
    // mutate, write whole map" pattern lost reactions whenever two
    // users tapped within the same Firestore tick — second writer
    // saw a stale `reactions` snapshot and clobbered the first.
    // arrayUnion is the canonical fix and Firestore guarantees it's
    // atomic against concurrent writers.
    //
    // Note: we never actually `delete reactions[emoji]` anymore when
    // the list goes empty. An empty array renders as zero chips in
    // the bubble (the filter on Object.entries drops zero-length
    // entries already), so the doc just carries a dangling `[]` key.
    // Acceptable — keeps the write atomic without a transaction.
    async function handleReact(message, emoji) {
        const ref = doc(db, 'chats', chat.id, 'messages', message.id);
        const cur = Array.isArray(message.reactions?.[emoji]) ? message.reactions[emoji] : [];
        const hasIt = cur.includes(staffName);
        try {
            await updateDoc(ref, {
                [`reactions.${emoji}`]: hasIt ? arrayRemove(staffName) : arrayUnion(staffName),
            });
        } catch (e) {
            console.warn('react failed:', e);
            toast(tx('Reaction failed — check connection.', 'Error al reaccionar — revisa la conexión.'), { kind: 'error' });
        }
    }

    // ── Polls ─────────────────────────────────────────────────────
    // Create a poll message. Picks up payload from ChatPollModal; the
    // poll content is stored inline on the message (poll.question +
    // options + votes map). We set text = the question so search,
    // chat-preview, and the notification body all surface something
    // useful — the renderer hides the bubble text since the PollCard
    // shows it more prominently.
    async function handleCreatePoll(payload) {
        // Same-tick double-tap guard (2026-09-02 chat audit): the state
        // flag re-renders too late to stop a fast double-tap, which
        // posted the poll twice and double-pushed the whole channel.
        // Ref mirrors the posting86Ref pattern.
        if (!payload || pollSubmitting || pollSubmittingRef.current) return;
        pollSubmittingRef.current = true;
        setPollSubmitting(true);
        pinToBottom();      // own send always lands in view (2026-09-25)
        try {
            await sendMessage({
                chat, staffName, viewer, staffList,
                type: 'poll',
                text: '📊 ' + payload.question,
                poll: payload,
                replyTo: replyTarget,
                forceDeliver: true,   // 2026-05-24 — always push chat (was: notifyAnyway)
            });
            setReplyTarget(null);
            // notifyAnyway removed 2026-05-24 — chat always pushes.
            setShowPollModal(false);
        } catch (e) {
            console.warn('poll create failed:', e);
            toast(tx('Could not post poll', 'No se pudo publicar'), { kind: 'error' });
        } finally {
            pollSubmittingRef.current = false;
            setPollSubmitting(false);
        }
    }

    // Toggle a vote on a poll option. Same atomic-write pattern as
    // reactions: dot-path arrayUnion / arrayRemove keeps simultaneous
    // voters from clobbering each other. For multiSelect=false, we
    // remove the voter from every OTHER option first so they end up
    // with exactly one vote (this single dot-path-list write is
    // atomic; a transaction would be overkill).
    // Hep A request card (2026-12-10): the staffer picks a date → the card
    // shows it and a normal reply lands in the thread (so the sender gets
    // the push). Card answer first; the reply is best-effort.
    async function handleHepAAnswer(message, dateStr) {
        if (!message?.id || !/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || ''))) return false;
        const label = hepADateLabel(dateStr, isEs);
        try {
            await updateDoc(doc(db, 'chats', chat.id, 'messages', message.id), {
                'hepA.answer': { date: dateStr, atMs: Date.now(), by: staffName },
            });
        } catch (e) {
            console.warn('hep A answer failed:', e);
            toast(tx('Could not save — check connection.', 'No se pudo guardar — revisa la conexión.'), { kind: 'error' });
            return false;
        }
        try {
            await sendMessage({
                chat, staffName, viewer, staffList,
                type: 'text',
                text: tx(`📅 I can get my Hep A shot on ${label}.`, `📅 Puedo ponerme la vacuna de Hepatitis A el ${label}.`),
                replyTo: { id: message.id, senderName: message.senderName || '', snippet: tx('Hep A vaccine', 'Vacuna de Hepatitis A'), type: 'hepa_request' },
                forceDeliver: true,
            });
        } catch (e) { console.warn('hep A reply failed:', e); }
        return true;
    }

    async function handleVote(message, optionId) {
        if (!message?.id || !optionId) return;
        const poll = message.poll;
        if (!poll) return;
        if (!isPollOpen(poll)) {
            // 2026-09-25 chat review #17 — the card only re-evaluates `open`
            // on re-render, so after closesAt passes the options still look
            // tappable; the tap used to silently do nothing.
            toast(tx('Poll closed', 'Encuesta cerrada'), { kind: 'info' });
            return;
        }
        const ref = doc(db, 'chats', chat.id, 'messages', message.id);
        const currentArr = Array.isArray(poll.votes?.[optionId]) ? poll.votes[optionId] : [];
        const alreadyVoted = currentArr.includes(staffName);
        const updates = {};
        if (alreadyVoted) {
            updates[`poll.votes.${optionId}`] = arrayRemove(staffName);
        } else {
            updates[`poll.votes.${optionId}`] = arrayUnion(staffName);
            if (!poll.multiSelect) {
                // Strip from every other option in the same write batch.
                for (const o of (poll.options || [])) {
                    if (o.id === optionId) continue;
                    updates[`poll.votes.${o.id}`] = arrayRemove(staffName);
                }
            }
        }
        try {
            await updateDoc(ref, updates);
        } catch (e) {
            console.warn('poll vote failed:', e);
            toast(tx('Vote failed — check connection.', 'Error al votar — revisa la conexión.'), { kind: 'error' });
        }
    }

    // ── Nudge (manager → unread reader) ───────────────────────────
    // Manager taps "Nudge" on a row in the SeenBySheet's "Not yet
    // seen" list. We fire a fresh chat_nudge notification at that
    // staff member with forceDeliver=true so the off-shift gate is
    // bypassed (the act of nudging IS the explicit override — the
    // manager has made a deliberate call to reach this person now).
    //
    // The push body names the manager + the chat so the receiver
    // knows who's waiting on them ("Andrew is waiting on your read in
    // #foh-webster"). Tap deep-links into the chat, jumps to the
    // specific message via jumpToMessageId.
    //
    // Audit row per nudge for accountability.
    // Returns true on success, false on failure / not allowed. `quiet`
    // suppresses the per-person failure toast (Nudge-all reports once).
    async function handleNudge(message, targetName, { quiet = false } = {}) {
        if (!message?.id || !targetName) return false;
        // Permission check — manager / admin / chat co-admin only.
        if (!isAdmin && !isManager
            && !(Array.isArray(chat?.admins) && chat.admins.includes(staffName))) {
            return false;
        }
        if (targetName === staffName) return false; // no self-nudge

        const chatLabel = chat?.type === 'dm' ? staffName : (chat?.name || 'Chat');
        try {
            // 2026-09-23 chat audit m11 — notifyStaff never throws; it
            // resolves null when the write failed. The old try/catch could
            // never fire, so a failed nudge looked sent. Check the result.
            // chatId rides along so the push / bell tap opens THIS chat.
            const notifId = await notifyStaff({
                forStaff: targetName,
                type: 'chat_nudge',
                title: '⏰ ' + tx('Reminder', 'Recordatorio'),
                body: tx(
                    `${staffName} is waiting on your read in ${chatLabel}`,
                    `${staffName} espera tu lectura en ${chatLabel}`,
                ),
                deepLink: 'chat',
                link: '/chat',
                // tag includes the message id so multiple nudges on
                // DIFFERENT messages don't collapse, but RE-nudging
                // the same message replaces the previous OS toast.
                tag: `chat_nudge:${chat.id}:${message.id}:${targetName}`,
                priority: 'high',
                forceDeliver: true,
                createdBy: staffName,
                chatId: chat.id,
            });
            if (!notifId) throw new Error('notify_failed');
            recordAudit({
                action: 'chat.nudge.send',
                actorName: staffName,
                actorId: viewer?.id,
                targetType: 'staff',
                targetId: targetName,
                details: {
                    chatId: chat.id,
                    messageId: message.id,
                    chatLabel,
                },
            });
            return true;
        } catch (e) {
            console.warn(`nudge failed for ${targetName}:`, e);
            if (!quiet) {
                toast(tx(`Nudge to ${targetName} failed — check connection.`,
                         `No se pudo recordar a ${targetName} — revisa la conexión.`), { kind: 'error' });
            }
            return false;
        }
    }

    // ── SMS nudge (manual — admin's OWN phone) ─────────────────────
    // 2026-07-08: the Twilio A2P campaign was rejected (carrier
    // reviewer can't get past the PIN lock to verify consent), so the
    // Text button opens the tapping admin's own Messages app
    // pre-filled via an sms: URL (composeChatNudgeSmsUrl) — the same
    // proven pattern as onboarding invites. Andrew texts from his
    // number, Julie from hers, automatically. This handler only
    // records the audit trail; the actual send happens in the
    // admin's Messages app and can't be observed. The Twilio path
    // (chat_nudge_sms template + dispatchSms) stays dormant for a
    // future campaign approval.
    // Andrew 2026-07-07: "only admin can sent sms" — admin-only,
    // unlike the free push nudge (managers + chat co-admins).
    function handleSmsNudge(message, targetName) {
        if (!message?.id || !targetName) return;
        if (!isAdmin) return;
        if (targetName === staffName) return; // no self-text
        const chatLabel = chat?.type === 'dm' ? staffName : (chat?.name || 'Chat');
        recordAudit({
            action: 'chat.smsNudge.send',
            actorName: staffName,
            actorId: viewer?.id,
            targetType: 'staff',
            targetId: targetName,
            details: { chatId: chat.id, messageId: message.id, chatLabel, via: 'personal-phone' },
        });
    }

    // Bulk-nudge every unread reader. Used by "Nudge all" in the
    // SeenBySheet header. 2026-09-25 chat review #15 — in PARALLEL with
    // allSettled (was sequential: N round-trips before any feedback), and it
    // RETURNS the names that failed so the sheet can un-mark those rows
    // instead of showing "✓ Nudged" for a push that never went out.
    async function handleNudgeAll(message, targetNames) {
        if (!message?.id || !Array.isArray(targetNames) || targetNames.length === 0) return [];
        const results = await Promise.allSettled(
            targetNames.map(name => handleNudge(message, name, { quiet: true })));
        const failedNames = targetNames.filter((_, i) =>
            !(results[i].status === 'fulfilled' && results[i].value === true));
        const ok = targetNames.length - failedNames.length;
        // m11 — report what actually went out (was always "Nudged N").
        const failed = failedNames.length;
        if (failed === 0) {
            toast(tx(`Nudged ${ok}`, `${ok} recordados`), { kind: 'success' });
        } else if (ok === 0) {
            toast(tx('Nudge failed — check connection.', 'Error al recordar — revisa la conexión.'), { kind: 'error' });
        } else {
            toast(tx(`Nudged ${ok} of ${targetNames.length} — ${failed} failed.`,
                     `${ok} de ${targetNames.length} recordados — ${failed} fallaron.`), { kind: 'warn' });
        }
        return failedNames;
    }

    // Close a poll. Only the creator or admin can close.
    async function handleClosePoll(message) {
        if (!message?.id) return;
        if (!isAdmin && message.senderName !== staffName) return;
        try {
            // 2026-09-25 chat review #17 — Timestamp.now(), not
            // serverTimestamp(): a pending serverTimestamp reads back as NULL
            // until the ack, so isPollOpen stayed true and the card kept its
            // vote buttons (offline: indefinitely). Client time is fine for a
            // manual close stamp.
            await updateDoc(doc(db, 'chats', chat.id, 'messages', message.id), {
                'poll.closedAt': Timestamp.now(),
            });
        } catch (e) {
            console.warn('poll close failed:', e);
            toast(tx('Could not close poll — check connection.', 'No se pudo cerrar la encuesta — revisa la conexión.'), { kind: 'error' });
        }
    }

    // ── 86 alerts (compose + resolve) ────────────────────────────
    // Post an `eighty_six_alert` message into the current chat AND
    // sync to the live 86 list at /ops/86_{location}. That doc is
    // already subscribed everywhere (Home tile, sidebar pip,
    // Eighty6Dashboard) so a single write surfaces the item in every
    // 86 view. Audit + FCM fan-out flow through postEightySixToChat
    // (its name is misleading — it doesn't write a chat doc anymore,
    // just audit + push to on-duty FOH staff).
    async function handlePost86({ itemName, location, note }) {
        // 2026-07-22 (audit M13) — ref guard alongside the state guard.
        // `posting86` only protects after a re-render; a same-tick double-tap
        // posted two 86 cards and double-pushed the whole channel. Same
        // pattern as sendingRef on the text-send path.
        if (!itemName || !location || posting86 || posting86Ref.current) return;
        // Location-permission gate. A staff record carries `location`
        // = 'webster' | 'maryland' | 'both' (or undefined for legacy).
        // We only refuse when there's an EXPLICIT mismatch — undefined
        // location means "no restriction recorded", which we treat as
        // permissive to avoid breaking older accounts. Owners/admins
        // can always post anywhere (their role bypasses the gate).
        if (!isAdmin && viewer?.location
            && viewer.location !== 'both'
            && viewer.location !== location) {
            toast(
                tx(`You can only 86 items at your location (${viewer.location}).`,
                   `Solo puedes marcar 86 en tu ubicación (${viewer.location}).`),
                { kind: 'warn' }
            );
            return;
        }
        posting86Ref.current = true;   // set AFTER the permission gate so an early return can't wedge it
        setPosting86(true);
        try {
            // 1. Send the chat message — the EightySixCard renders
            //    from message.eightySixData so we pack everything
            //    needed into that field.
            await sendMessage({
                chat, staffName, viewer, staffList,
                type: 'eighty_six_alert',
                text: `🚫 86: ${itemName}${note ? ` — ${note}` : ''}`,
                eightySixData: {
                    itemName,
                    location,
                    note: note || '',
                    transition: 'out',
                    addedBy: staffName,
                    resolved: false,
                },
            });

            // 2. Update /ops/86_{location} — append to the items
            //    array if not already present. Wrapped in a
            //    runTransaction so two cooks 86'ing the same item in
            //    the same second don't read identical "exists: false"
            //    snapshots + both write a duplicate row. Firestore
            //    will retry the transaction body if the doc changed
            //    between read and commit, so the dedup check stays
            //    correct under contention.
            try {
                const ref = doc(db, 'ops', `86_${location}`);
                await watchdogTransaction(runTransaction(db, async (txn) => {
                    const snap = await txn.get(ref);
                    const cur = snap.exists() ? (snap.data().items || []) : [];
                    // 2026-05-24 audit fix: dedup was case-folded + trimmed
                    // only — "Chicken Wings " (trailing space) and
                    // "chicken-wings" went through as distinct. Strip all
                    // non-alphanumerics for the comparison key so spelling
                    // variants collapse to the same row. Display name is
                    // unchanged.
                    const slugify = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
                    const norm = slugify(itemName);
                    const exists = cur.some(it => slugify(it?.name) === norm);
                    if (exists) return; // already on the list — no-op
                    // 2026-05-23 — also persist the optional note + the
                    // staffer's ID. The note already rides on the chat
                    // message (eightySixData.note); duplicating it onto
                    // the items[] entry lets the Eighty6Dashboard show
                    // context like "Marked by Sarah at 4:23pm — running
                    // low for service" without having to cross-reference
                    // back to the chat doc. addedById is captured for
                    // future "tap to message the 86er" UX; it's harmless
                    // to record even if we never read it.
                    const nextItems = [
                        ...cur,
                        {
                            name: itemName,
                            status: 'OUT_OF_STOCK',
                            addedBy: staffName,
                            addedById: viewer?.id || null,
                            addedAt: new Date().toISOString(),
                            note: (note || '').trim() || null,
                            source: 'chat',
                        },
                    ];
                    txn.set(ref, { items: nextItems, updatedAt: serverTimestamp() }, { merge: true });
                }));
            } catch (e) {
                // Non-fatal — the chat message + push already went
                // out. Surface a warn so the dashboard sync issue is
                // visible without aborting the alert.
                console.warn('86 list sync failed:', e);
            }

            // 3. FCM fan-out + audit. notifyRecipients is the chat's
            //    member list minus the sender — matches the existing
            //    Eighty6Dashboard fan-out behavior at a smaller
            //    scope. (Dashboard fan-out is location-wide; chat
            //    fan-out is chat-wide. Caller's choice.)
            // 2026-06-20 (QA audit C1) — DON'T fan out a second push here. The 86
            // card was already posted as a chat message above, which pushed every
            // chat member a chat_message (deep-linking to the chat where the card
            // lives). postEightySixToChat's own fan-out duplicated that with a
            // separate eighty_six push (different tag → the OS won't collapse it),
            // double-buzzing the whole team on every 86. Keep the audit row +
            // /ops/86 dashboard sync; just drop the duplicate notify.
            // Own try/catch (audit M13c): this is just the audit row + 86-board
            // sync — the chat card and pushes above already succeeded. A
            // failure here used to trip the outer catch and toast a false
            // "Could not post 86", prompting a re-tap that duplicated the card.
            try {
                await postEightySixToChat({
                    location,
                    itemName,
                    transition: 'out',
                    actorName: staffName,
                    actorId: viewer?.id,
                    notifyRecipients: [],
                });
            } catch (e) {
                console.warn('86 audit/board sync failed (card already posted):', e);
            }

            setShow86Modal(false);
            toast(tx('86 posted', '86 publicado'), { kind: 'success' });
        } catch (e) {
            console.warn('86 post failed:', e);
            toast(tx('Could not post 86', 'No se pudo publicar 86'), { kind: 'error' });
        } finally {
            posting86Ref.current = false;
            setPosting86(false);
        }
    }

    // Mark a previously-86'd item back in stock. Manager + the
    // original poster can resolve; the button only renders for
    // those viewers (see EightySixCard render). We:
    //   1. Patch the source message: eightySixData.resolved = true
    //      + resolvedBy/resolvedAt (so the card flips to its muted
    //      "Back in Stock" treatment)
    //   2. Remove the item from /ops/86_{location}.items
    //   3. Post a new eighty_six_alert with transition='in' so the
    //      team sees a fresh "back in stock" bubble
    async function handleResolve86(message) {
        if (!message?.id) return;
        // 2026-07-22 (audit M13b): this path had NO re-entry guard at all —
        // double-tapping "Mark back in stock" posted two "✅ Back in stock"
        // bubbles and double-pushed every member.
        if (resolving86Ref.current) return;
        const data = message.eightySixData || {};
        const itemName = data.itemName;
        const location = data.location;
        if (!itemName || !location) return;
        // Permission check: manager OR original poster
        if (!isAdmin && !isManager && message.senderName !== staffName) return;

        resolving86Ref.current = true;
        try {
            // 1. Patch the source 86 message
            await updateDoc(doc(db, 'chats', chat.id, 'messages', message.id), {
                'eightySixData.resolved': true,
                'eightySixData.resolvedBy': staffName,
                'eightySixData.resolvedAt': serverTimestamp(),
            });

            // 2. Update the live 86 list — drop the item via the
            //    same runTransaction pattern as the post path. Two
            //    managers tapping "back in stock" simultaneously
            //    would otherwise both read the item present + both
            //    write a filtered-out items array, which is fine for
            //    THIS item but could clobber a DIFFERENT 86 added
            //    between the two reads.
            try {
                const ref = doc(db, 'ops', `86_${location}`);
                await watchdogTransaction(runTransaction(db, async (txn) => {
                    const snap = await txn.get(ref);
                    if (!snap.exists()) return;
                    const cur = snap.data().items || [];
                    // 2026-06-16 (#20): match the SAME normalization the 86-add
                    // path dedups with (strip all non-alphanumerics), so an item
                    // stored as "Chicken Wings" still clears when resolved from a
                    // "chicken-wings"/extra-space variant. Otherwise the row
                    // lingers on the 86 board after it's marked back in stock.
                    const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
                    const norm = slug(itemName);
                    const next = cur.filter(it => slug(it?.name) !== norm);
                    if (next.length === cur.length) return; // nothing to remove
                    txn.set(ref, { items: next, updatedAt: serverTimestamp() }, { merge: true });
                }));
            } catch (e) {
                console.warn('86 list resolve sync failed:', e);
            }

            // 3. Post a fresh "back in stock" message
            await sendMessage({
                chat, staffName, viewer, staffList,
                type: 'eighty_six_alert',
                text: `✅ Back in stock: ${itemName}`,
                eightySixData: {
                    itemName,
                    location,
                    transition: 'in',
                    addedBy: staffName,
                },
            });

            // Own try/catch (audit M13c) — see the post path: only the audit
            // row rides here; a failure must not toast a false "Could not
            // resolve" after the message + board sync already succeeded.
            try {
                await postEightySixToChat({
                    location,
                    itemName,
                    transition: 'in',
                    actorName: staffName,
                    actorId: viewer?.id,
                    // C1 (resolve path): the "back in stock" chat message above
                    // already pushed every member a chat_message — don't fan out a
                    // second eighty_six push to the same people (double-buzz). The
                    // audit row + /ops/86 sync still run; only the notify is dropped.
                    notifyRecipients: [],
                });
            } catch (e) {
                console.warn('86 resolve audit sync failed (message already posted):', e);
            }
        } catch (e) {
            console.warn('86 resolve failed:', e);
            toast(tx('Could not resolve', 'No se pudo resolver'), { kind: 'error' });
        } finally {
            resolving86Ref.current = false;
        }
    }

    // ── Scheduled send ────────────────────────────────────────────
    // Stash the draft (+ any reply target / poll) into /scheduled_messages
    // with a future sendAt. A Cloud Function (sendScheduledChatMessages)
    // scans every minute, delivers due messages, and marks the doc
    // status='sent'. We never write to chats/{id}/messages directly here.
    //
    // Why a separate collection vs. a `scheduledFor` field on the
    // message doc: scheduled messages aren't VISIBLE in the thread —
    // they shouldn't show up in the normal messages subscription. A
    // separate collection keeps the read path simple. The Cloud
    // Function does the actual delivery so closing the app doesn't
    // strand the message.
    async function handleScheduleSend(sendAt) {
        // 2026-09-25 chat review #16 — scheduled messages are text-only (the
        // CF delivers payload.text); with a staged photo/video/file/voice memo
        // this used to schedule just the caption and silently drop the
        // attachment. The composer hides the option too; this is the backstop.
        if (pendingAttachment) {
            toast(tx('Scheduled messages can’t include attachments — send it now, or remove the attachment first.',
                     'Los mensajes programados no pueden llevar adjuntos — envíalo ahora o quita el adjunto.'),
                  { kind: 'warn' });
            return;
        }
        const body = getDraft().trim();
        if (!body) return;
        // 2026-07-21 (chat audit, bug #3) — re-entry guard. Unlike the live-send
        // path (sendingRef), this had none, so a double-tap of the schedule
        // picker created two identical pending docs → the Cloud Function
        // delivered the message twice.
        if (schedulingRef.current) return;
        schedulingRef.current = true;
        try {
            await addDoc(collection(db, 'scheduled_messages'), {
                chatId: chat.id,
                createdBy: staffName,
                createdById: viewer?.id || null,
                createdAt: serverTimestamp(),
                sendAt: Timestamp.fromDate(sendAt),
                status: 'pending',
                payload: {
                    type: 'text',
                    text: body,
                    // mentions are re-parsed at delivery time so they
                    // match the live staff list (someone might be added
                    // or renamed between scheduling and sending).
                    ...(replyTarget && replyTarget.id ? { replyTo: replyTarget } : {}),
                    // 2026-05-24 — chat always pushes. Stamp forceDeliver
                    // on the scheduled doc so the Cloud Function honors
                    // the same always-deliver intent at fire time.
                    forceDeliver: true,
                },
            });
            setDraft('');
            setReplyTarget(null);
            clearDraftStash();  // ST5 — a scheduled draft must never resurrect
            // notifyAnyway removed 2026-05-24 — chat always pushes.
            setShowScheduleModal(false);
            toast(tx('Scheduled', 'Programado'), { kind: 'success' });
        } catch (e) {
            console.warn('schedule failed:', e);
            toast(tx('Schedule failed', 'Error al programar'), { kind: 'error' });
        } finally {
            schedulingRef.current = false;
        }
    }

    // Cancel a pending scheduled message before delivery. Realtime
    // subscription removes it from the banner immediately.
    async function handleCancelScheduled(id) {
        try {
            await deleteDoc(doc(db, 'scheduled_messages', id));
        } catch (e) {
            console.warn('cancel scheduled failed:', e);
            toast(tx('Cancel failed', 'Error al cancelar'), { kind: 'error' });
        }
    }

    // 2026-08-15 (chat perf forensics P1-1) — progressive first paint.
    // Mounting the full 50-message window was a single ~200 ms React commit
    // on an M-series Mac (prod build; ~2-3× that on a phone) — the biggest
    // remaining stall on chat-open once the Firestore emit tax was gone.
    // The viewport only ever shows the newest handful of messages on open
    // (we're pinned to the bottom), so paint the last FIRST_PAINT_COUNT
    // first, then fill in the rest one frame later. Users see the same
    // pixels; the first commit is ~2.5× cheaper. The ResizeObserver above
    // re-pins scrollTop before paint when the older rows land, so there is
    // no visual jump. Timer fallback covers hidden tabs where rAF is paused.
    const FIRST_PAINT_COUNT = 20;
    const [paintAll, setPaintAll] = useState(false);
    useEffect(() => {
        setPaintAll(false);
        let raf1 = 0, raf2 = 0;
        const done = () => setPaintAll(true);
        raf1 = requestAnimationFrame(() => { raf2 = requestAnimationFrame(done); });
        const t = setTimeout(done, 120);
        return () => { cancelAnimationFrame(raf1); cancelAnimationFrame(raf2); clearTimeout(t); };
    }, [chat?.id]);
    const paintMessages = useMemo(
        () => (paintAll || messages.length <= FIRST_PAINT_COUNT) ? messages : messages.slice(-FIRST_PAINT_COUNT),
        [messages, paintAll],
    );
    // Group messages by date for date separators ("Today", "Yesterday", date)
    const grouped = useMemo(() => groupByDate(paintMessages, isEs), [paintMessages, isEs]);
    // 2026-06-25 — chat scroll perf. The MessageBubble comparator used to
    // JSON.stringify chat.lastReadByName + chat.members PER BUBBLE on every
    // re-render — and a re-render fires every time anyone's "seen" timestamp
    // updates, which happens constantly while you scroll an active thread. On a
    // long thread (e.g. the Debug Agent chat) that's dozens of large stringifies
    // per frame → the scroll freezes. Stringify them ONCE here; the comparator
    // then does a cheap string compare per bubble.
    const lastReadSig = useMemo(() => JSON.stringify(chat?.lastReadByName || null), [chat?.lastReadByName]);
    // 2026-07-27 audit C10 — fold seenByVisibility + admins into the sig:
    // the bubble comparator only checks lastReadSig/membersSig, so a
    // settings change to who may SEE receipts (seenByVisibility, gated by
    // admins membership) didn't re-render bubbles until something else did.
    const membersSig = useMemo(
        () => JSON.stringify([chat?.members || null, chat?.seenByVisibility || null, chat?.admins || null]),
        [chat?.members, chat?.seenByVisibility, chat?.admins],
    );

    return (
        <div className="flex flex-col h-full bg-dd-bg">
            {/* ── Header ──────────────────────────────────────── */}
            {/* The whole avatar+name+subtitle block is tappable so
                opening "members + settings" is unmissable. The trailing
                Members chip is an extra-obvious entry point for the
                manage-membership flow Andrew kept missing.
                2026-05-27 — added `safe-top` so the header clears the
                iPhone notch when the chat thread takes the full
                viewport (after the bottom-nav-hide change). Without
                this padding, the back button sits BEHIND the notch on
                PWA installs and can't be tapped. */}
            {/* 2026-05-27 — Andrew: "make it look like this. look how
                the top and bottom looks." Restructured the header into
                three floating elements (Zenzap / iMessage / Slack iOS
                pattern):
                  [○ back]  [🍴 Maryland FOH — 12 members ]  [○ ⚙]
                Back arrow and settings are small circular "pucks"; the
                title is a rounded pill chip carrying avatar + name +
                subtitle. No bottom border, no full-width bg — the chip
                bg + the chat shell bg create depth via elevation, not
                a divider line. ddmau-header-back-puck /
                ddmau-header-chip / ddmau-header-action-puck are the
                CSS hooks for the layered dark fills (see index.css). */}
            <header className="safe-top [--safe-top-base:0.625rem] px-3 pt-2.5 pb-2 bg-white flex items-center gap-2 shrink-0">
                <button
                    onClick={onBack}
                    className="ddmau-header-back-puck md:hidden w-10 h-10 rounded-full flex items-center justify-center shrink-0 active:scale-95 transition"
                    aria-label={tx('Back to chats', 'Volver a chats')}
                >
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                        <path d="M15 18l-6-6 6-6" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                </button>
                <button
                    onClick={onOpenSettings}
                    className="ddmau-header-chip flex items-center gap-2.5 min-w-0 flex-1 px-2.5 py-1.5 rounded-2xl active:scale-[0.98] transition text-left"
                    title={tx('Open chat info', 'Abrir info del chat')}
                >
                    <ChatAvatar chat={chat} viewerName={staffName} size={32} />
                    <div className="min-w-0 flex-1">
                        <div className="text-[15px] font-black text-dd-text leading-tight truncate">
                            {chatDisplayName(chat, staffName)}
                        </div>
                        <div className="text-[11px] text-dd-text-2 truncate">
                            {chat.type === 'dm'
                                ? (typingNames.length > 0
                                    ? tx('typing…', 'escribiendo…')
                                    : tx('Direct message', 'Mensaje directo'))
                                : (typingNames.length > 0
                                    ? `${formatChatName(typingNames[0])} ${tx('is typing…', 'está escribiendo…')}`
                                    : `${(chat.members || []).length} ${tx('members', 'miembros')}`)}
                        </div>
                    </div>
                </button>
                <button
                    onClick={onOpenSettings}
                    className="ddmau-header-action-puck w-10 h-10 rounded-full flex items-center justify-center text-base shrink-0 active:scale-95 transition"
                    aria-label={tx('Settings', 'Configuración')}
                    title={canEdit ? tx('Edit', 'Editar') : tx('Info', 'Info')}
                >
                    {canEdit ? '⚙️' : 'ⓘ'}
                </button>
            </header>

            {/* ── Pin banner — only when ≥1 pinned message ──────────── */}
            {pinnedMessages.length > 0 && (
                <button
                    onClick={() => setShowPinsDrawer(true)}
                    className="w-full flex items-center gap-2 px-3 py-1.5 bg-amber-50 border-b border-amber-200 hover:bg-amber-100 text-left shrink-0"
                >
                    <span className="text-amber-700">📌</span>
                    <span className="flex-1 text-xs text-amber-900 truncate">
                        {/* Preview the NEWEST pin, not the oldest (2026-07-22 audit) —
                            the array is oldest-first, so [0] showed a stale pin. */}
                        <b>{pinnedMessages.length}</b> {tx('pinned', 'fijado')}{pinnedMessages.length !== 1 ? (isEs ? 's' : '') : ''}: <i>{(() => { const p = pinnedMessages[pinnedMessages.length - 1]; return <>{p.text ? p.text.slice(0, 60) : (p.type === 'image' ? '📷' : '—')}{p.text?.length > 60 ? '…' : ''}</>; })()}</i>
                    </span>
                    <span className="text-xs text-amber-700 font-bold">{tx('View →', 'Ver →')}</span>
                </button>
            )}

            {/* ── Message list ────────────────────────────────── */}
            {/* CLASSIC FLEXBOX FIX (Andrew 2026-05-17): the messages list
                MUST have `min-h-0` — without it, a flex item with
                `flex-1 overflow-y-auto` defaults to min-height: auto,
                which means the item grows to its content size and
                pushes the parent flex container to expand beyond its
                bounds. Result: the header + composer get dragged
                off-screen as you scroll because the whole ChatThread
                is taller than its parent. min-h-0 forces the item to
                honor the parent's height constraint, so overflow-y-auto
                actually scrolls INSIDE the bounded box. min-w-0 is the
                same gotcha on the horizontal axis (kept defensively
                for long inline content like raw URLs). */}
            {/* Andrew 2026-05-20 — "if i pull up again it brings the
                text window up off of the bottom and stays up even when
                i scroll back down". iOS over-scroll on the message list
                was propagating the bounce up to the parent, which
                detached the sticky composer at the bottom. overscroll-
                behavior: contain stops the bounce from bubbling up so
                the composer stays anchored regardless of how hard the
                user pulls. WebkitOverflowScrolling keeps the momentum
                scroll feeling on iOS. */}
            <div
                ref={scrollRef}
                onScroll={handleScroll}
                className="flex-1 min-h-0 min-w-0 overflow-y-auto overscroll-contain px-3 py-2"
                style={{
                    WebkitOverflowScrolling: 'touch',
                    // Andrew 2026-05-31: disable the browser's scroll-
                    // anchoring heuristic. With it ON, when content
                    // height changes (image loads, fonts swap), the
                    // browser shifts scrollTop to "keep the visual
                    // position stable" — but that competes with our
                    // ResizeObserver re-snap and produces visible
                    // jitter. With it OFF, the ResizeObserver is the
                    // single source of truth for "where should the
                    // scroll be" and the result is one clean snap.
                    overflowAnchor: 'none',
                }}
            >
                {/* 2026-05-27 — Andrew: "the chats and how its not stuch
                    to the bottom." iMessage / Zenzap pin messages to the
                    BOTTOM of the visible area when the thread is short,
                    not float them in the middle. Trick: wrap the message
                    list in a flex column with `min-h-full justify-end`
                    inside the overflow-y-auto scroller. Short threads
                    sit at the bottom (justify-end pushes them down to
                    fill the min-height); long threads grow past min-h
                    and scroll normally with oldest at the top, newest
                    at the bottom — same UX.

                    innerRef (Andrew 2026-05-31): a ResizeObserver above
                    watches this wrapper's height so any async expansion
                    (image load, font swap, etc.) re-snaps to bottom
                    pre-paint and the user never sees the jump-up. */}
                <div ref={innerRef} className="flex flex-col justify-end min-h-full space-y-1">
                {/* Load-older button — only when we haven't reached the
                    bottom of the message history yet. Bumps the limit
                    by 50 and re-runs the subscription. */}
                {hasMore && messages.length > 0 && (
                    <div className="text-center py-2">
                        <button
                            onClick={loadOlderMessages}
                            className="text-[11px] font-bold text-dd-green hover:text-dd-green-700 px-3 py-1.5 rounded-full bg-dd-sage-50 border border-dd-green/30 hover:bg-dd-green/10 active:scale-95 transition"
                        >
                            ↑ {tx('Load older messages', 'Cargar mensajes antiguos')}
                        </button>
                    </div>
                )}
                {/* 2026-07-27 audit C8 — key by group.key (stable
                    yyyy-mm-dd from groupByDate), not group.label: the
                    label is year-less (collides across years) and the
                    "Today"→date relabel at midnight remounted the whole
                    group. */}
                {grouped.map((group) => (
                    <div key={group.key}>
                        <div className="ddmau-chat-divider text-center text-[11px] font-bold text-dd-text-2 uppercase tracking-widest py-3">
                            {group.label}
                        </div>
                        {group.messages.map((msg, i) => {
                            const prev = group.messages[i - 1];
                            const unreadLine = msg.id === firstUnreadId ? (
                                <div key={`unread-${msg.id}`} data-unread-line="1" className="flex items-center gap-2 py-2" role="separator">
                                    <div className="flex-1 h-px bg-red-400/70" />
                                    <span className="text-[11px] font-black uppercase tracking-wider text-red-500">{tx('New messages', 'Mensajes nuevos')}</span>
                                    <div className="flex-1 h-px bg-red-400/70" />
                                </div>
                            ) : null;
                            // 2026-09-25 chat review #21 — Timestamp OR the
                            // cold-cache {seconds} shape (was toMillis-only,
                            // so a cache paint repeated name + avatar on
                            // every bubble until the live snapshot landed).
                            const sameSender = isSameSenderRun(prev, msg);
                            return (
                                // PERF-1, 2026-05-30: was rendering
                                // `MessageBubbleInner` directly, which silently
                                // bypassed the `memo()` wrapper + custom equality
                                // comparator defined ~360 lines below as
                                // `MessageBubble`. Every keystroke in the composer
                                // and every snapshot fan-out re-rendered every
                                // visible bubble. Switching to `MessageBubble`
                                // re-engages the comparator and limits re-renders
                                // to the bubbles whose data actually changed.
                                <div key={msg.id} className="ddmau-msg-cv">
                                {unreadLine}
                                <MessageBubble
                                    message={msg}
                                    chat={chat}
                                    // 2026-09-25 chat review #5 — only bubbles
                                    // whose receipts this viewer can SEE depend on
                                    // lastReadByName; for the rest the sig is ''
                                    // so a member's read receipt no longer
                                    // re-renders every bubble (the common case —
                                    // default visibility is admins-only).
                                    lastReadSig={canSeeReceiptsForMessage(chat, msg, viewer, isAdmin) ? lastReadSig : ''}
                                    membersSig={membersSig}
                                    isMine={msg.senderName === staffName}
                                    showSender={!sameSender && chat.type !== 'dm'}
                                    showAvatar={!sameSender}
                                    isEs={isEs}
                                    staffName={staffName}
                                    viewer={viewer}
                                    isAdmin={isAdmin}
                                    isManager={isManager}
                                    myAcks={myAcks}
                                    highlighted={msg.id === highlightMsgId}
                                    targetLang={targetLang}
                                    autoTranslate={autoTranslate}
                                    onReact={(emoji) => handleReact(msg, emoji)}
                                    onReply={() => handleReply(msg)}
                                    onAck={() => handleAck(msg)}
                                    onOpenAckDashboard={() => setAckDashboardMsg(msg)}
                                    onTogglePin={() => handleTogglePin(msg)}
                                    onMakeTask={() => setTaskModalMsg(msg)}
                                    onDelete={() => handleDelete(msg)}
                                    onCopy={() => handleCopyText(msg)}
                                    onClaimCoverage={() => handleClaimCoverage(msg)}
                                    onApproveCoverage={() => handleApproveCoverage(msg)}
                                    onDenyCoverage={() => handleDenyCoverage(msg)}
                                    onWithdrawCoverage={() => handleWithdrawCoverage(msg)}
                                    onVote={(optionId) => handleVote(msg, optionId)}
                                    onHepAAnswer={(dateStr) => handleHepAAnswer(msg, dateStr)}
                                    onClosePoll={() => handleClosePoll(msg)}
                                    onResolve86={() => handleResolve86(msg)}
                                    onNudge={(targetName) => handleNudge(msg, targetName)}
                                    onNudgeAll={(targetNames) => handleNudgeAll(msg, targetNames)}
                                    onSmsNudge={(targetName) => handleSmsNudge(msg, targetName)}
                                    staffList={staffList}
                                    editing={editingMessageId === msg.id}
                                    onStartEdit={() => setEditingMessageId(msg.id)}
                                    onCancelEdit={() => setEditingMessageId(null)}
                                    onSaveEdit={(newText) => handleEditMessage(msg, newText)}
                                    // 2026-09-25 chat review #2 — quote taps ride
                                    // the shared jump path: loads older messages
                                    // when the original is outside the window, and
                                    // re-measures atBottom afterwards (the old
                                    // inline version left it stuck false).
                                    onJumpToReply={requestJumpToMessage}
                                />
                                </div>
                            );
                        })}
                    </div>
                ))}
                {/* 2026-05-27 — three distinct states instead of the
                    previous "always show 'Be the first to say hi'":
                      - loading  → spinner with explanatory text
                      - loadError → red banner + Retry button
                      - empty     → the original empty-chat message
                    Order matters: loading wins over error wins over empty
                    so a stalled first-load doesn't briefly flash the
                    empty-state copy. */}
                {messages.length === 0 && loading && (
                    <div className="py-12 text-center text-sm text-dd-text-2">
                        <div className="inline-block w-6 h-6 border-2 border-dd-line border-t-dd-green rounded-full animate-spin mb-3" />
                        <div>{tx('Loading messages…', 'Cargando mensajes…')}</div>
                    </div>
                )}
                {messages.length === 0 && !loading && loadError && (
                    <div className="py-10 px-4 text-center">
                        <div className="text-4xl mb-2">⚠️</div>
                        <div className="text-sm font-bold text-dd-text mb-1">
                            {loadError === 'failed-precondition'
                                ? tx('Updating chat indexes', 'Actualizando índices')
                                : loadError === 'unavailable'
                                ? tx('Offline', 'Sin conexión')
                                : loadError === 'permission-denied'
                                ? tx('Access denied', 'Acceso denegado')
                                : tx("Couldn't load this chat", 'No se pudo cargar este chat')}
                        </div>
                        {/* 2026-05-28 Audit #4 — same error-code split as
                            ChatCenter so the user gets specific guidance
                            for the most common failure modes (index
                            building after deploy, transient offline,
                            permission rule change). */}
                        <div className="text-[12px] text-dd-text-2 mb-3 max-w-xs mx-auto">
                            {loadError === 'timeout'
                                ? tx(
                                    'Network is slow — give it another try in a second.',
                                    'La red está lenta — intenta de nuevo en un momento.',
                                )
                                : loadError === 'failed-precondition'
                                ? tx(
                                    'Just deployed — try again in about a minute.',
                                    'Recién actualizado — intenta en un minuto.',
                                )
                                : loadError === 'unavailable'
                                ? tx(
                                    'Reconnecting to Firestore…',
                                    'Reconectando a Firestore…',
                                )
                                : loadError === 'permission-denied'
                                ? tx(
                                    'Your access to this chat changed. Tell Andrew.',
                                    'Tu acceso a este chat cambió. Avísale a Andrew.',
                                )
                                : tx(
                                    'Tap retry. If it keeps happening, check your Wi-Fi or tell Andrew.',
                                    'Toca reintentar. Si sigue pasando, revisa tu Wi-Fi o avísale a Andrew.',
                                )}
                        </div>
                        <button
                            onClick={retryMessageLoad}
                            className="px-4 py-2 rounded-lg bg-dd-green text-white text-sm font-bold hover:bg-dd-green-700 active:scale-95 transition shadow-sm"
                        >
                            ↻ {tx('Retry', 'Reintentar')}
                        </button>
                        <div className="text-[10px] text-dd-text-2/70 mt-2 font-mono">
                            {String(loadError).slice(0, 80)}
                        </div>
                    </div>
                )}
                {messages.length === 0 && !loading && !loadError && (
                    <div className="py-12 text-center text-sm text-dd-text-2">
                        {tx('Be the first to say hi 👋', '¡Sé el primero en saludar 👋!')}
                    </div>
                )}
                </div>
                {/* 2026-12-09 — "↓ N new" button while scrolled up (sticky,
                    zero-height so it never changes the list's height). */}
                {!atBottom && newBelowCount > 0 && (
                    <div className="sticky bottom-0 h-0 flex justify-center pointer-events-none z-10">
                        <button
                            type="button"
                            onClick={pinToBottom}
                            className="pointer-events-auto absolute bottom-3 px-3.5 py-1.5 rounded-full bg-dd-green text-white text-xs font-black shadow-lg active:scale-95 transition"
                        >
                            ↓ {newBelowCount === 1 ? tx('1 new message', '1 mensaje nuevo') : tx(`${newBelowCount} new messages`, `${newBelowCount} mensajes nuevos`)}
                        </button>
                    </div>
                )}
            </div>

            {/* ── Upload progress — live % + cancel (audit M10) ── */}
            {uploadProgress && (
                <div className="px-4 py-2 border-t border-dd-line bg-white flex items-center gap-3">
                    <div className="flex-1 min-w-0">
                        <div className="text-xs text-dd-text-2 mb-1">
                            {tx(`Uploading ${uploadProgress.kind}… ${uploadProgress.pct}%`,
                                `Subiendo ${uploadProgress.kind}… ${uploadProgress.pct}%`)}
                        </div>
                        <div className="h-1.5 rounded-full bg-dd-line overflow-hidden">
                            <div
                                className="h-full bg-dd-green rounded-full transition-[width] duration-300"
                                style={{ width: `${uploadProgress.pct}%` }}
                            />
                        </div>
                    </div>
                    <button
                        onClick={cancelUpload}
                        className="shrink-0 text-xs font-bold text-red-600 border border-red-200 rounded-full px-3 py-1.5 hover:bg-red-50 active:scale-95"
                    >
                        {tx('Cancel', 'Cancelar')}
                    </button>
                </div>
            )}

            {/* ── Feature drawers / modals ────────────────────── */}
            {showPinsDrawer && (
                <Suspense fallback={null}>
                    <ChatPinsDrawer
                        chat={chat}
                        language={language}
                        staffName={staffName}
                        targetLang={targetLang}
                        autoTranslate={autoTranslate}
                        onClose={() => setShowPinsDrawer(false)}
                        // 2026-09-23 chat audit M4 — route through the shared
                        // jump path (scroll + highlight, and auto-grow the
                        // window when the pin is older than what's loaded).
                        onJumpToMessage={requestJumpToMessage}
                        pins={serverPins}
                    />
                </Suspense>
            )}
            {ackDashboardMsg && (
                <Suspense fallback={null}>
                    <ChatAckDashboard
                        chat={chat}
                        message={ackDashboardMsg}
                        language={language}
                        staffName={staffName}
                        viewer={viewer}
                        onClose={() => setAckDashboardMsg(null)}
                    />
                </Suspense>
            )}
            {taskModalMsg && (
                <Suspense fallback={null}>
                    <ChatTaskFromMessageModal
                        chat={chat}
                        message={taskModalMsg}
                        language={language}
                        staffName={staffName}
                        staffList={staffList}
                        viewer={viewer}
                        onClose={() => setTaskModalMsg(null)}
                        onCreated={() => setTaskModalMsg(null)}
                    />
                </Suspense>
            )}

            {/* ── Scheduled-message banner ─────────────────── */}
            {scheduledMessages.length > 0 && (
                <button
                    onClick={() => setShowScheduledDrawer(true)}
                    className="w-full flex items-center gap-2 px-3 py-1.5 bg-dd-sage-50 border-t border-dd-green/30 hover:bg-dd-green/10 text-left shrink-0"
                >
                    <span className="text-dd-green-700">📅</span>
                    <span className="flex-1 text-xs text-dd-green-700 truncate">
                        <b>{scheduledMessages.length}</b> {tx(
                            scheduledMessages.length === 1 ? 'scheduled' : 'scheduled',
                            scheduledMessages.length === 1 ? 'programado' : 'programados'
                        )} · <i>{previewScheduledList(scheduledMessages, isEs)}</i>
                    </span>
                    <span className="text-xs text-dd-green-700 font-bold">{tx('View →', 'Ver →')}</span>
                </button>
            )}

            {/* ── Failed sends queue ──────────────────────────────
                Visible just above the composer so the user notices
                immediately on the next render. Per-entry actions:
                  • Retry  → resend; on success leaves the queue
                  • Edit   → copy body back to draft, drop from queue
                  • Dismiss→ drop from queue without sending
                Hidden when there's nothing to retry — no chrome cost
                during normal operation. */}
            {failedSends.length > 0 && (
                <div className="shrink-0 border-t border-red-200 bg-red-50 px-3 py-2 space-y-1.5">
                    <div className="text-[11px] font-black text-red-700 uppercase tracking-wider">
                        {tx(`${failedSends.length} message${failedSends.length === 1 ? '' : 's'} failed to send`,
                            `${failedSends.length} mensaje${failedSends.length === 1 ? '' : 's'} no enviado${failedSends.length === 1 ? '' : 's'}`)}
                    </div>
                    {failedSends.map(item => (
                        <div key={item.id} className="flex items-start gap-2 bg-white border border-red-200 rounded-lg px-2.5 py-1.5">
                            <div className="flex-1 min-w-0">
                                <div className="text-[13px] text-dd-text leading-snug truncate">
                                    {item.body}
                                </div>
                                <div className="text-[10px] text-red-600 mt-0.5">
                                    {tx('Tap retry, or edit and resend', 'Toca reintentar o edita y reenvía')}
                                </div>
                            </div>
                            <div className="flex items-center gap-1 shrink-0">
                                <button onClick={() => retryFailedSend(item.id)}
                                    className="px-2 py-1 rounded-md bg-red-600 text-white text-[11px] font-bold hover:bg-red-700 active:scale-95 transition">
                                    ↻ {tx('Retry', 'Reintentar')}
                                </button>
                                <button onClick={() => recoverFailedSendToDraft(item.id)}
                                    className="px-2 py-1 rounded-md bg-white border border-red-200 text-red-700 text-[11px] font-bold hover:bg-red-100 transition">
                                    ✎ {tx('Edit', 'Editar')}
                                </button>
                                <button onClick={() => discardFailedSend(item.id)}
                                    title={tx('Discard', 'Descartar')}
                                    className="px-1.5 py-1 rounded-md text-red-500 text-[12px] font-bold hover:bg-red-100 transition">
                                    ✕
                                </button>
                            </div>
                        </div>
                    ))}
                </div>
            )}

            {/* ── Composer ────────────────────────────────────── */}
            {/* 2026-07-27 audit C1 — read-only channels (📣 Announcements)
                show a static bar to non-managers instead of the composer. */}
            {composerLocked ? (
                <div className="shrink-0 px-3 py-3 border-t border-dd-line bg-white text-center text-sm font-bold text-dd-text-2">
                    📣 {tx('Only managers post here', 'Solo los gerentes publican aquí')}
                </div>
            ) : (
            <Composer
                isEs={isEs}
                draftApiRef={draftApiRef}
                onUnmountStash={stashDraftOnUnmount}
                onTyping={maybeSendTyping}
                sending={sending}
                recording={recording}
                replyTarget={replyTarget}
                onClearReply={() => setReplyTarget(null)}
                // 2026-05-27 — `onSendText` is now a dispatcher that
                // routes to the staged-attachment send path when a
                // pending photo/video/voice memo is parked in the
                // composer. Text-only sends still hit handleSendText
                // through the dispatcher (handleSend).
                onSendText={handleSend}
                onPickImage={(e) => handleMediaPick(e, 'image')}
                onPickVideo={(e) => handleMediaPick(e, 'video')}
                onPickFile={(e) => handleMediaPick(e, 'file')}
                onStartRecording={startRecording}
                onStopRecording={() => stopRecording(false)}
                onCancelRecording={() => stopRecording(true)}
                onOpenPoll={() => setShowPollModal(true)}
                onOpenSchedule={() => setShowScheduleModal(true)}
                onOpen86={() => setShow86Modal(true)}
                important={important}
                onSetImportant={canMarkImportant ? setImportant : null}
                recordStartMs={recordStartRef.current}
                // Staged attachment + cancel handle. Composer renders
                // the preview pill + flips the send/mic toggle.
                pendingAttachment={pendingAttachment}
                onClearAttachment={clearPendingAttachment}
            />
            )}

            {/* ── Poll modal ──────────────────────────────────── */}
            {showPollModal && (
                <Suspense fallback={null}>
                    <ChatPollModal
                        language={language}
                        chat={chat}
                        busy={pollSubmitting}
                        onClose={() => setShowPollModal(false)}
                        onCreate={handleCreatePoll}
                    />
                </Suspense>
            )}

            {/* ── Schedule modal ─────────────────────────────── */}
            {showScheduleModal && (
                <Suspense fallback={null}>
                    <ChatScheduleModal
                        language={language}
                        onClose={() => setShowScheduleModal(false)}
                        onPick={handleScheduleSend}
                    />
                </Suspense>
            )}

            {/* ── 86 modal ────────────────────────────────────── */}
            {show86Modal && (
                <Suspense fallback={null}>
                    <ChatEightySixModal
                        language={language}
                        viewer={viewer}
                        busy={posting86}
                        onClose={() => setShow86Modal(false)}
                        onPost={handlePost86}
                    />
                </Suspense>
            )}

            {/* ── Scheduled-list drawer ──────────────────────── */}
            {showScheduledDrawer && (
                <ScheduledListDrawer
                    items={scheduledMessages}
                    isEs={isEs}
                    onCancel={handleCancelScheduled}
                    onClose={() => setShowScheduledDrawer(false)}
                />
            )}
        </div>
    );
}

// Default export — wraps the thread in an error boundary so a render
// crash in one chat doesn't kill the whole Chat tab. Re-keys the
// inner component on chat.id so React tears down + remounts when
// the user switches chats; without the key, error-boundary state
// would persist across chats ("this chat is broken" sticking even
// after navigating to a different chat). Added 2026-05-23 after the
// audit flagged chat as the highest-risk surface.
// 2026-07-22 (audit N4): memoized. ChatCenter re-renders on EVERY chats
// snapshot (any chat's typing heartbeat, ~2s cadence per typer); without
// memo the whole 5k-line thread re-rendered each time even though its own
// props were unchanged — the v1.0.304 activeChat reference stabilization
// only pays off if this component actually bails on equal props. All props
// are stable refs/primitives now (onBack/onOpenSettings are useCallbacks in
// ChatCenter), so the default shallow compare is correct.
function ChatThreadOuter(props) {
    const chatId = props?.chat?.id || 'no-chat';
    return (
        <ChatThreadErrorBoundary key={chatId} chatId={chatId} onReset={props?.onBack} language={props?.language}>
            <ChatThreadInner {...props} />
        </ChatThreadErrorBoundary>
    );
}
const ChatThread = memo(ChatThreadOuter);
export default ChatThread;

// ── MessageBubble ───────────────────────────────────────────────
//
// Inner component — exported as memoized MessageBubble below.
// Memoization is critical here: Firestore re-deserializes the
// `messages` array on every snapshot tick (reactions, read receipts,
// new messages), giving every bubble a NEW message-object ref even
// when nothing about that bubble changed. With 50–200 messages on
// screen and per-bubble subtrees (AnnouncementCard, PollCard,
// EightySixCard, audio player, translation), an un-memoized
// re-render of the whole list is the dominant frame cost on iOS
// Safari. The custom comparator below ignores function-ref identity
// (the inline `(emoji) => handleReact(msg, emoji)` closures at the
// call site capture `msg` which we already compare field-by-field,
// so the OLD closure works on the OLD msg correctly) and compares
// the message + chat.lastReadByName + iAcked + the primitive props.
function MessageBubbleInner({
    message, chat, isMine, showSender, showAvatar, isEs, staffName,
    viewer, isAdmin, isManager, myAcks, highlighted,
    targetLang, autoTranslate,
    onReact, onReply, onAck, onOpenAckDashboard, onTogglePin, onMakeTask, onDelete, onCopy,
    onClaimCoverage, onApproveCoverage, onDenyCoverage, onWithdrawCoverage,
    onVote, onClosePoll, onResolve86, onNudge, onNudgeAll, onSmsNudge, staffList,
    editing, onStartEdit, onCancelEdit, onSaveEdit,
    onJumpToReply, onHepAAnswer,
}) {
    const tx = (en, es) => (isEs ? es : en);
    const [showActions, setShowActions] = useState(false);  // long-press menu
    const [showSeenBy, setShowSeenBy] = useState(false);    // seen-by sheet
    const reactionEntries = Object.entries(message.reactions || {})
        .filter(([, names]) => Array.isArray(names) && names.length > 0);
    // Shared reaction-chips row. Andrew 2026-05-28: "in chat when i
    // double click a message and put the thumbs up it doesnt show up."
    // Bug was that the chips were only inlined in the catch-all bubble
    // branch (text/image/video/audio). The 6 specialty bubble types
    // (announcement, coverage_request, eighty_six_alert, photo_issue,
    // task_handoff, poll) all wire up the MessageActionMenu correctly
    // so the Firestore write happens, but they never rendered chips —
    // so the user picked 👍 and nothing visible came back. Now every
    // branch injects this fragment after its specialty card, so the
    // chips appear no matter which bubble type was reacted to. Layout
    // mirrors the catch-all original: row of pills aligned to the
    // sender's side (right for "mine", left for theirs); click toggles
    // own reaction off.
    const reactionsRow = reactionEntries.length > 0 ? (
        <div className={`flex gap-1 mt-1 px-1 ${isMine ? 'justify-end' : 'justify-start'}`}>
            {reactionEntries.map(([emoji, names]) => {
                const youReacted = names.includes(staffName);
                return (
                    <button
                        key={emoji}
                        onClick={() => onReact(emoji)}
                        className={`px-1.5 py-0.5 rounded-full text-[12px] font-bold flex items-center gap-1 transition ${youReacted
                            ? 'bg-dd-green/20 border border-dd-green/40 text-dd-green-700'
                            : 'bg-white border border-dd-line text-dd-text-2 hover:bg-dd-bg'}`}
                    >
                        <span>{emoji}</span>
                        <span className="tabular-nums">{names.length}</span>
                    </button>
                );
            })}
        </div>
    ) : null;
    // Read-receipts gating + readers list. Computed every render — both
    // helpers are cheap and need to reflect the live `lastReadByName`
    // map on the chat doc (which updates ~1.5s after each viewer scrolls
    // a new message into view).
    const canSeeReceipts = canSeeReceiptsForMessage(chat, message, viewer, isAdmin);
    const seenBy = canSeeReceipts ? getSeenByForMessage(chat, message) : [];
    const mentioned = Array.isArray(message.mentions) && message.mentions.includes(staffName);
    const time = useMemo(() => {
        const ts = message.createdAt;
        const ms = ts?.toMillis ? ts.toMillis()
            : (ts?.seconds ? ts.seconds * 1000 : 0);
        if (!ms) return '';
        const d = new Date(ms);
        return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    }, [message.createdAt]);

    // Long-press → action menu (reactions + pin + task + delete).
    // 2026-07-10 — Andrew: "when I read chats and move the page up, that
    // action pulls up the emoji + reply window." Cause: we started the
    // long-press timer on touchstart but only cancelled it on touchend/
    // touchcancel — a SCROLL (finger drag) never cleared it, so reading
    // older messages tripped the action menu at the 400ms mark. Fix: track
    // the start point and cancel the pending timer once the finger travels
    // past a small threshold (a scroll), so only a stationary hold opens
    // the menu.
    const longPressTimer = useRef(null);
    const longPressStart = useRef(null);
    function startLongPress(e) {
        const t = e.touches?.[0];
        longPressStart.current = t ? { x: t.clientX, y: t.clientY } : null;
        longPressTimer.current = setTimeout(() => setShowActions(true), 400);
    }
    function moveLongPress(e) {
        if (!longPressTimer.current || !longPressStart.current) return;
        const t = e.touches?.[0];
        if (!t) return;
        if (Math.abs(t.clientX - longPressStart.current.x) > 10
            || Math.abs(t.clientY - longPressStart.current.y) > 10) endLongPress();
    }
    function endLongPress() {
        if (longPressTimer.current) { clearTimeout(longPressTimer.current); longPressTimer.current = null; }
    }

    // ── Soft-deleted: render a placeholder ────────────────────
    // 2026-09-25 chat review #2 — the placeholder (and system rows) carry the
    // `msg-` id too, so a jump to a deleted message (a reply quote, a pin)
    // lands on it instead of silently doing nothing.
    if (message.deleted) {
        return (
            <div id={`msg-${message.id}`} className={`text-center text-[11px] text-dd-text-2 italic py-1 transition ${highlighted ? 'bg-amber-100/50 rounded-xl' : ''}`}>
                {isEs ? '(mensaje eliminado)' : '(message deleted)'}
            </div>
        );
    }

    // ── System events: minimal centered text ──────────────────
    if (message.type === 'system' || message.type === 'system_event') {
        return (
            <div id={`msg-${message.id}`} className={`text-center text-[11px] text-dd-text-2 italic py-1 transition ${highlighted ? 'bg-amber-100/50 rounded-xl' : ''}`}>
                {message.text}
            </div>
        );
    }

    // ── Specialty cards: full-width, type-specific UI ─────────
    // These bypass the bubble shell entirely — they ARE the card.
    if (message.type === 'announcement') {
        return (
            <div id={`msg-${message.id}`} className={`relative my-2 transition ${highlighted ? 'ring-2 ring-amber-400 rounded-2xl' : ''}`}>
                <AnnouncementCard
                    message={message}
                    chat={chat}
                    isMine={isMine}
                    isEs={isEs}
                    staffName={staffName}
                    viewer={viewer}
                    isAdmin={isAdmin}
                    isManager={isManager}
                    targetLang={targetLang}
                    autoTranslate={autoTranslate}
                    iAcked={myAcks?.has(message.id)}
                    onAck={onAck}
                    onOpenAckDashboard={onOpenAckDashboard}
                    onLongPress={() => setShowActions(true)}
                />
                {reactionsRow}
                {showActions && (
                    <MessageActionMenu
                        message={message} chat={chat} isMine={isMine} viewer={viewer}
                        isAdmin={isAdmin} isManager={isManager} isEs={isEs}
                        onClose={() => setShowActions(false)}
                        onReact={onReact} onReply={onReply} onTogglePin={onTogglePin}
                        onMakeTask={onMakeTask} onDelete={onDelete} onCopy={onCopy}
                        onStartEdit={onStartEdit}
                    />
                )}
            </div>
        );
    }
    if (message.type === 'coverage_request') {
        return (
            <div id={`msg-${message.id}`} className={`relative my-2 transition ${highlighted ? 'ring-2 ring-amber-400 rounded-2xl' : ''}`}>
                <CoverageCard
                    message={message}
                    chat={chat}
                    isMine={isMine}
                    isEs={isEs}
                    staffName={staffName}
                    viewer={viewer}
                    isAdmin={isAdmin}
                    isManager={isManager}
                    targetLang={targetLang}
                    autoTranslate={autoTranslate}
                    onClaim={onClaimCoverage}
                    onApprove={onApproveCoverage}
                    onDeny={onDenyCoverage}
                    onWithdraw={onWithdrawCoverage}
                    onLongPress={() => setShowActions(true)}
                />
                {reactionsRow}
                {showActions && (
                    <MessageActionMenu
                        message={message} chat={chat} isMine={isMine} viewer={viewer}
                        isAdmin={isAdmin} isManager={isManager} isEs={isEs}
                        onClose={() => setShowActions(false)}
                        onReact={onReact} onReply={onReply} onTogglePin={onTogglePin}
                        onMakeTask={onMakeTask} onDelete={onDelete} onCopy={onCopy}
                        onStartEdit={onStartEdit}
                    />
                )}
            </div>
        );
    }
    if (message.type === 'eighty_six_alert') {
        return (
            <div id={`msg-${message.id}`} className={`relative my-2 transition ${highlighted ? 'ring-2 ring-amber-400 rounded-2xl' : ''}`}>
                <EightySixCard
                    message={message}
                    isEs={isEs}
                    staffName={staffName}
                    isAdmin={isAdmin}
                    isManager={isManager}
                    onResolve={onResolve86}
                    onLongPress={() => setShowActions(true)}
                />
                {reactionsRow}
                {showActions && (
                    <MessageActionMenu
                        message={message} chat={chat} isMine={isMine} viewer={viewer}
                        isAdmin={isAdmin} isManager={isManager} isEs={isEs}
                        onClose={() => setShowActions(false)}
                        onReact={onReact} onReply={onReply} onTogglePin={onTogglePin}
                        onMakeTask={onMakeTask} onDelete={onDelete} onCopy={onCopy}
                        onStartEdit={onStartEdit}
                    />
                )}
            </div>
        );
    }
    if (message.type === 'photo_issue') {
        return (
            <div id={`msg-${message.id}`} className={`relative my-2 transition ${highlighted ? 'ring-2 ring-amber-400 rounded-2xl' : ''}`}>
                <PhotoIssueCard
                    message={message}
                    chat={chat}
                    isEs={isEs}
                    isManager={isManager}
                    staffName={staffName}
                    viewer={viewer}
                    targetLang={targetLang}
                    autoTranslate={autoTranslate}
                    onLongPress={() => setShowActions(true)}
                />
                {reactionsRow}
                {showActions && (
                    <MessageActionMenu
                        message={message} chat={chat} isMine={isMine} viewer={viewer}
                        isAdmin={isAdmin} isManager={isManager} isEs={isEs}
                        onClose={() => setShowActions(false)}
                        onReact={onReact} onReply={onReply} onTogglePin={onTogglePin}
                        onMakeTask={onMakeTask} onDelete={onDelete} onCopy={onCopy}
                        onStartEdit={onStartEdit}
                    />
                )}
            </div>
        );
    }
    if (message.type === 'hepa_request') {
        return (
            <div id={`msg-${message.id}`} className={`relative my-2 transition ${highlighted ? 'ring-2 ring-amber-400 rounded-2xl' : ''}`}>
                <HepARequestCard message={message} isEs={isEs} staffName={staffName} onAnswer={onHepAAnswer} />
                {reactionsRow}
            </div>
        );
    }
    if (message.type === 'training_assignment') {
        return (
            <div id={`msg-${message.id}`} className={`relative my-2 transition ${highlighted ? 'ring-2 ring-amber-400 rounded-2xl' : ''}`}>
                <TrainingAssignmentCard message={message} isEs={isEs} />
                {reactionsRow}
            </div>
        );
    }
    if (message.type === 'task_handoff') {
        return (
            <div id={`msg-${message.id}`} className={`relative my-2 transition ${highlighted ? 'ring-2 ring-amber-400 rounded-2xl' : ''}`}>
                <TaskHandoffCard
                    message={message}
                    chat={chat}
                    isEs={isEs}
                    staffName={staffName}
                    targetLang={targetLang}
                    autoTranslate={autoTranslate}
                />
                {reactionsRow}
            </div>
        );
    }
    if (message.type === 'poll') {
        return (
            <div id={`msg-${message.id}`} className={`relative my-2 transition ${highlighted ? 'ring-2 ring-amber-400 rounded-2xl' : ''}`}>
                <PollCard
                    message={message}
                    isMine={isMine}
                    isEs={isEs}
                    staffName={staffName}
                    viewer={viewer}
                    isAdmin={isAdmin}
                    onVote={onVote}
                    onClose={onClosePoll}
                    onLongPress={() => setShowActions(true)}
                />
                {reactionsRow}
                {showActions && (
                    <MessageActionMenu
                        message={message} chat={chat} isMine={isMine} viewer={viewer}
                        isAdmin={isAdmin} isManager={isManager} isEs={isEs}
                        onClose={() => setShowActions(false)}
                        onReact={onReact} onReply={onReply} onTogglePin={onTogglePin}
                        onMakeTask={onMakeTask} onDelete={onDelete} onCopy={onCopy}
                        onStartEdit={onStartEdit}
                    />
                )}
            </div>
        );
    }

    return (
        <div
            id={`msg-${message.id}`}
            // `group` — the desktop ☺︎ react button below reveals on
            // group-hover; without the class it never appeared (2026-09-25).
            className={`group flex gap-2 items-end ${isMine ? 'justify-end' : 'justify-start'} mb-0.5 transition ${highlighted ? 'bg-amber-100/50 rounded-xl' : ''}`}
            onContextMenu={(e) => { e.preventDefault(); setShowActions(true); }}
        >
            {!isMine && (
                <div className="w-7 shrink-0">
                    {showAvatar && (
                        <span className="inline-flex items-center justify-center w-7 h-7 rounded-full bg-dd-charcoal text-white text-[10px] font-black">
                            {(message.senderName || '?').split(' ').map(p => p[0]).slice(0, 2).join('').toUpperCase()}
                        </span>
                    )}
                </div>
            )}
            <div className={`max-w-[78%] sm:max-w-[60%] min-w-0 ${isMine ? 'items-end' : 'items-start'} flex flex-col`}>
                {showSender && !isMine && (
                    <span className="text-[11px] font-bold text-dd-text-2 mb-0.5 px-2">
                        {formatChatName(message.senderName)}
                    </span>
                )}
                <div className="relative">
                    <div
                        onTouchStart={startLongPress}
                        onTouchMove={moveLongPress}
                        onTouchEnd={endLongPress}
                        onTouchCancel={endLongPress}
                        // 2026-05-28 — Andrew requested iMessage-style
                        // double-click on a bubble to open the reactions +
                        // reply menu. Long-press handled this on mobile;
                        // right-click handled it on desktop; now double-
                        // click does too. preventDefault stops the
                        // browser's text-selection from triggering on the
                        // bubble body — the user is asking for an action,
                        // not a copy. Right-click + long-press still work.
                        onDoubleClick={(e) => { e.preventDefault(); setShowActions(true); }}
                        className={`relative rounded-2xl px-3 py-2 break-words ${isMine
                            ? 'bg-dd-green text-white rounded-br-md'
                            : (mentioned
                                ? 'bg-amber-50 text-dd-text border border-amber-300 rounded-bl-md'
                                /* `ddmau-bubble-other` flips this to a
                                   dark surface on mobile via index.css —
                                   keeps the white bubble on desktop. */
                                : 'ddmau-bubble-other bg-white text-dd-text border border-dd-line rounded-bl-md')}`}
                    >
                        {message.important === true && (
                            <div className={`text-[11px] font-black mb-1 ${isMine ? 'text-amber-200' : 'text-amber-700'}`}>
                                ❗ {tx('Important', 'Importante')}
                            </div>
                        )}
                        {/* Quoted reply preview — rendered ABOVE the bubble's
                            own content so the thread context reads top-down
                            (quote → reply body). Tap = scroll to the original
                            (or just flash if it's outside the loaded window).
                            Color treatment: a softer panel on top of the
                            bubble background — slightly off-tinted for both
                            "my" (green bubble → white-tint quote) and "their"
                            (white bubble → grey quote) so the quote always
                            reads as a NESTED block, not just bold text.
                            The author is bold; the snippet is regular weight
                            line-clamped to 2 so a long quote can't overrun
                            the bubble. Andrew (2026-05-17) — added with the
                            Zenzap-feature-parity batch. */}
                        {message.replyTo && (
                            <button
                                onClick={(e) => { e.stopPropagation(); onJumpToReply?.(message.replyTo?.id); }}
                                className={`block w-full text-left mb-1 -mx-1 px-2 py-1.5 rounded-lg border-l-2 ${isMine
                                    ? 'bg-white/15 border-white/60 hover:bg-white/25'
                                    : 'bg-dd-bg border-dd-green/60 hover:bg-dd-bg/70'} transition`}
                                aria-label={isEs ? 'Saltar al mensaje original' : 'Jump to original message'}
                            >
                                <div className={`text-[10.5px] font-black uppercase tracking-wider ${isMine ? 'text-white/90' : 'text-dd-green-700'}`}>
                                    ↩ {message.replyTo.senderName || (isEs ? 'Mensaje' : 'Message')}
                                </div>
                                <div className={`text-[11.5px] line-clamp-2 ${isMine ? 'text-white/85' : 'text-dd-text-2'}`}>
                                    {message.replyTo.snippet || (isEs ? '(sin texto)' : '(no text)')}
                                </div>
                            </button>
                        )}
                        {message.type === 'image' && (
                            // 2026-09-25 — real aspect (portrait photos were
                            // cropped to 4:3) + full-screen viewer with
                            // pinch/double-tap zoom (ChatMedia.jsx).
                            <ChatPhoto url={message.mediaUrl} width={message.width} height={message.height} alt="Photo" isEs={isEs} />
                        )}
                        {message.type === 'video' && (
                            // 2026-09-25 — poster tile; tap opens the in-app
                            // full-screen player (Android's WebView blocks
                            // native full-screen) playing the server's 720p
                            // H.264 copy → plays on every phone. Loads
                            // nothing until tapped (was a blank inline box).
                            <ChatVideoTile message={message} isEs={isEs} />
                        )}
                        {message.type === 'audio' && (
                            // 2026-09-25 — Android memos are WebM/Opus; the server adds an AAC
                            // .m4a copy (playbackUrl) that every iPhone plays.
                            <AudioPlayer src={message.playbackUrl || message.mediaUrl} duration={message.duration} isMine={isMine} />
                        )}
                        {message.type === 'file' && (
                            /* C8 — document card. Tap opens the file via the
                               capacitor bridge (native → system browser sheet,
                               web → new tab). Name + size on the card since
                               the Storage URL is opaque. */
                            <button
                                type="button"
                                onClick={() => { if (message.mediaUrl) openExternalUrl(message.mediaUrl); }}
                                className={`flex items-center gap-2.5 rounded-lg px-3 py-2.5 text-left w-full max-w-[280px] transition active:scale-[0.98] ${isMine
                                    ? 'bg-white/15 hover:bg-white/25'
                                    : 'bg-dd-bg hover:bg-dd-line/40 border border-dd-line/60'}`}
                            >
                                <span className={`w-9 h-9 rounded-md flex items-center justify-center shrink-0 ${isMine ? 'bg-white/20 text-white' : 'bg-dd-green/15 text-dd-green-700'}`}>
                                    <FileText size={20} strokeWidth={2.25} aria-hidden="true" />
                                </span>
                                <span className="min-w-0 flex-1">
                                    <span className={`block text-[13px] font-bold truncate ${isMine ? 'text-white' : 'text-dd-text'}`}>
                                        {message.filename || tx('File', 'Archivo')}
                                    </span>
                                    <span className={`block text-[11px] ${isMine ? 'text-white/70' : 'text-dd-text-2'}`}>
                                        {message.size != null ? formatBytes(message.size) : tx('Tap to open', 'Toca para abrir')}
                                    </span>
                                </span>
                            </button>
                        )}
                        {(message.text || message.type === 'text') && (
                            editing ? (
                                <InlineEditor
                                    initialText={message.text || ''}
                                    isMine={isMine}
                                    isEs={isEs}
                                    onSave={(v) => onSaveEdit?.(v)}
                                    onCancel={() => onCancelEdit?.()}
                                />
                            ) : (
                                <TranslatableText
                                    message={message}
                                    targetLang={targetLang}
                                    autoTranslate={autoTranslate}
                                    staffName={staffName}
                                    chatId={chat.id}
                                    isMine={isMine}
                                    isEs={isEs}
                                    blockMode={message.type !== 'text'}
                                />
                            )
                        )}
                        <div className={`text-[10px] mt-1 text-right ${isMine ? 'text-white/70' : 'text-dd-text-2'}`}>
                            {/* C2 — while the write is queued (offline / slow
                                Wi-Fi) show an honest per-message state instead
                                of a blank timestamp. Clears on server ack. */}
                            {message._pending
                                ? <span className="opacity-80">🕓 {tx('Sending…', 'Enviando…')}</span>
                                : time}
                            {message.edited && (
                                <span title={message.editedAt?.toMillis
                                    ? new Date(message.editedAt.toMillis()).toLocaleString()
                                    : ''}> · {tx('edited', 'editado')}</span>
                            )}
                        </div>
                    </div>
                    {/* Reactions row — shared `reactionsRow` JSX defined
                        at the top of MessageBubbleInner so the chips
                        render on every bubble type, not just the
                        catch-all. */}
                    {reactionsRow}
                    {/* Action menu — reactions + reply + pin + task + delete.
                        2026-05-28 fix: this catch-all menu (rendered when
                        the bubble type wasn't one of the type-specific
                        cases above) was missing onReply + onStartEdit, so
                        replying via the menu silently did nothing for
                        bubble types that landed here. Now matches the
                        type-specific menus' prop set. */}
                    {showActions && (
                        <MessageActionMenu
                            message={message} chat={chat} isMine={isMine} viewer={viewer}
                            isAdmin={isAdmin} isManager={isManager} isEs={isEs}
                            onClose={() => setShowActions(false)}
                            onReact={onReact} onReply={onReply} onTogglePin={onTogglePin}
                            onMakeTask={onMakeTask} onDelete={onDelete} onCopy={onCopy}
                            onStartEdit={onStartEdit}
                        />
                    )}
                    {/* Pin chip overlay */}
                    {message.pinned === true && (
                        <span className={`absolute -top-2 ${isMine ? 'left-2' : 'right-2'} text-[10px] bg-amber-200 text-amber-900 px-1.5 py-0.5 rounded-full font-black shadow-sm`}>
                            📌
                        </span>
                    )}
                    {/* Linked task chip */}
                    {message.linkedTaskId && (
                        <div className={`mt-1 flex ${isMine ? 'justify-end' : 'justify-start'}`}>
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-purple-50 border border-purple-200 text-[11px] font-bold text-purple-700">
                                📋 {isEs ? 'Tarea creada' : 'Task created'}
                            </span>
                        </div>
                    )}
                    {/* Seen-by pill — small "Seen by N" link below the
                        bubble. Only renders when the viewer is allowed
                        to see receipts under chat.seenByVisibility AND
                        at least one other member has read past this
                        message. Tap → bottom-sheet with the readers
                        list + timestamps. */}
                    {canSeeReceipts && seenBy.length > 0 && (
                        <div className={`mt-1 flex ${isMine ? 'justify-end' : 'justify-start'}`}>
                            <button
                                onClick={() => setShowSeenBy(true)}
                                className="text-[10px] text-dd-text-2 hover:text-dd-text px-1.5 py-0.5 rounded-full hover:bg-dd-bg transition flex items-center gap-1"
                                aria-label={tx('Show who has seen this', 'Mostrar quién lo ha visto')}
                                title={tx('Show readers', 'Mostrar lectores')}
                            >
                                <span>✓✓</span>
                                <span>
                                    {chat.type === 'dm'
                                        ? tx('Seen', 'Visto')
                                        : tx(`Seen by ${seenBy.length}`, `Visto por ${seenBy.length}`)}
                                </span>
                            </button>
                        </div>
                    )}
                </div>
            </div>
            {showSeenBy && (
                <SeenBySheet
                    seenBy={seenBy}
                    chat={chat}
                    message={message}
                    viewer={viewer}
                    isAdmin={isAdmin}
                    isManager={isManager}
                    isEs={isEs}
                    onNudge={onNudge}
                    onNudgeAll={onNudgeAll}
                    onSmsNudge={onSmsNudge}
                    staffList={staffList}
                    onClose={() => setShowSeenBy(false)}
                />
            )}
            {/* Double-tap-to-react affordance on desktop: small ➕ button
                shown on hover. Mobile uses long-press above. */}
            {!showActions && (
                <button
                    onClick={() => setShowActions(true)}
                    className={`hidden md:flex w-7 h-7 rounded-full hover:bg-dd-bg items-center justify-center text-dd-text-2 opacity-0 group-hover:opacity-100 transition ${isMine ? 'order-first' : ''}`}
                    aria-label="React"
                    title="React"
                >
                    ☺︎
                </button>
            )}
        </div>
    );
}

// Memo wrapper for MessageBubble. The comparator returns true (skip
// re-render) when no visible field has changed. Firestore Timestamps
// are compared via .toMillis() since the SDK rebuilds Timestamp
// objects on every snapshot. chat.lastReadByName is compared with a
// JSON hash because it's the input to canSeeReceiptsForMessage /
// getSeenByForMessage — when readers scroll a new msg into view,
// only the bubbles whose seen-by-count changed need to re-render
// (not all of them). Function-ref identity (onReact, onReply, etc.)
// is INTENTIONALLY ignored: the parent's inline arrow closures
// `(emoji) => handleReact(msg, emoji)` capture `msg` from the
// render scope; when we skip a re-render, the OLD closure stays
// bound to the OLD msg, but msg.id is what every handler ultimately
// uses to identify the target, and msg.id is stable for a given
// bubble. Safe in this codebase.
// Cheap deep-equal for optional message payloads: when both sides are
// nullish (most messages have no reactions/poll/attachments/etc.) treat
// them equal without serializing; only JSON.stringify when at least one
// side has a value. Keeps the hot comparator off the stringify path for the
// typical bubble. 2026-06-25 perf.
const jsonEq = (x, y) => (x == null && y == null) || JSON.stringify(x || null) === JSON.stringify(y || null);
function msgFieldsEqual(a, b) {
    if (a === b) return true;
    if (!a || !b) return false;
    if (a.id !== b.id) return false;
    // C2 — the Sending→sent footer flip must re-render the bubble.
    if (!!a._pending !== !!b._pending) return false;
    if (a.text !== b.text) return false;
    if (a.edited !== b.edited) return false;
    if (a.deleted !== b.deleted) return false;
    if (a.pinned !== b.pinned) return false;
    // 2026-09-23 chat audit m3 — the "📋 Task created" chip renders from
    // linkedTaskId; without this the memo kept the chip hidden after
    // "Make task" until some other field changed.
    if ((a.linkedTaskId || '') !== (b.linkedTaskId || '')) return false;
    // Hep A card: the picked date lands as an update on the message.
    if ((a.hepA?.answer?.date || '') !== (b.hepA?.answer?.date || '')) return false;
    // 2026-09-25 — media fields. The server's video transcode (and the
    // poster) land as an UPDATE on the message; without these the bubble
    // kept its blank/old tile until some unrelated field changed.
    if ((a.mediaUrl || '') !== (b.mediaUrl || '')) return false;
    if ((a.thumbnailUrl || '') !== (b.thumbnailUrl || '')) return false;
    if ((a.posterUrl || '') !== (b.posterUrl || '')) return false;
    if ((a.playbackUrl || '') !== (b.playbackUrl || '')) return false;
    if ((a.width || 0) !== (b.width || 0) || (a.height || 0) !== (b.height || 0)) return false;
    if ((a.playbackWidth || 0) !== (b.playbackWidth || 0) || (a.playbackHeight || 0) !== (b.playbackHeight || 0)) return false;
    if (!!a.transcodeFailedAt !== !!b.transcodeFailedAt) return false;
    if ((a.coverageStatus || '') !== (b.coverageStatus || '')) return false;
    // 2026-09-25 — was `coverageClaimedBy`, a field nothing ever writes;
    // coverage.js writes (and CoverageCard reads) `claimedBy`.
    if ((a.claimedBy || '') !== (b.claimedBy || '')) return false;
    // Timestamps must compare by value — Firestore rebuilds Timestamp
    // instances per snapshot, so identity compare would fail every emission
    // and permanently defeat the bubble memo (scroll-freeze class).
    const arMs = a.resolvedAt?.toMillis?.() ?? a.resolvedAt?.seconds ?? a.resolvedAt ?? null;
    const brMs = b.resolvedAt?.toMillis?.() ?? b.resolvedAt?.seconds ?? b.resolvedAt ?? null;
    if (arMs !== brMs) return false;
    // Reactions, mentions, poll, eightySixData are objects/arrays —
    // a JSON compare catches value changes without false positives
    // from Firestore ref churn. jsonEq short-circuits when BOTH sides are
    // nullish (the common case — most messages carry none of these), so the
    // hot comparator skips the stringify entirely on the typical bubble.
    if (!jsonEq(a.reactions, b.reactions)) return false;
    if (!jsonEq(a.mentions, b.mentions)) return false;
    if (!jsonEq(a.poll, b.poll)) return false;
    if (!jsonEq(a.eightySixData, b.eightySixData)) return false;
    if (!jsonEq(a.attachments, b.attachments)) return false;
    if (!jsonEq(a.replyTo, b.replyTo)) return false;
    // createdAt only changes when the bubble first lands (server
    // resolves the timestamp), then never again.
    const amMs = a.createdAt?.toMillis?.() ?? a.createdAt?.seconds ?? 0;
    const bmMs = b.createdAt?.toMillis?.() ?? b.createdAt?.seconds ?? 0;
    if (amMs !== bmMs) return false;
    return true;
}
// Comparator is wrapped in a try/catch so any unexpected
// JSON.stringify failure (circular refs, weird Firestore values)
// falls through to "re-render anyway" instead of throwing into the
// ErrorBoundary and crashing the whole chat tab. The audit catches
// the rare case; the comparator never throws into React.
const MessageBubble = memo(MessageBubbleInner, (prev, next) => {
    try {
        if (prev.isMine !== next.isMine) return false;
        if (prev.showSender !== next.showSender) return false;
        if (prev.showAvatar !== next.showAvatar) return false;
        if (prev.isEs !== next.isEs) return false;
        if (prev.staffName !== next.staffName) return false;
        if (prev.isAdmin !== next.isAdmin) return false;
        if (prev.isManager !== next.isManager) return false;
        if (prev.highlighted !== next.highlighted) return false;
        if (prev.targetLang !== next.targetLang) return false;
        if (prev.autoTranslate !== next.autoTranslate) return false;
        if (prev.editing !== next.editing) return false;
        // iAcked — the only myAcks state the bubble actually reads is
        // whether THIS message is in the set. Compare by membership,
        // not Set identity.
        const prevAcked = !!prev.myAcks?.has?.(prev.message?.id);
        const nextAcked = !!next.myAcks?.has?.(next.message?.id);
        if (prevAcked !== nextAcked) return false;
        // chat.lastReadByName drives the seen-by render; chat.members affects
        // mentions + seen-by gating. Both are CHAT-level (identical across every
        // bubble), so the parent stringifies them ONCE into lastReadSig/
        // membersSig and we just compare those strings here — no per-bubble
        // JSON.stringify (the old scroll-freeze cause). 2026-06-25.
        if (prev.lastReadSig !== next.lastReadSig) return false;
        if (prev.membersSig !== next.membersSig) return false;
        if (!msgFieldsEqual(prev.message, next.message)) return false;
        // Function refs intentionally not compared — see comment block.
        return true;
    } catch (e) {
        console.warn('MessageBubble comparator threw — falling back to re-render', e);
        return false;
    }
});

// Inline editor for a message bubble — swaps the rendered text for
// an editable textarea + Save/Cancel buttons. Lives inside the same
// bubble shell so the surrounding context (reactions, seen-by, etc.)
// stays put and the edit feels in-place. Local state owns the draft;
// onSave fires with the trimmed value, parent decides whether to
// write or no-op.
//
// Layout: textarea sized to the bubble width, neutral background on
// "my" bubbles so the green-on-green doesn't bleed legibility. Cmd/
// Ctrl + Enter = Save. Esc = Cancel.
function InlineEditor({ initialText, isMine, isEs, onSave, onCancel }) {
    const tx = (en, es) => isEs ? es : en;
    const [draft, setDraft] = useState(initialText || '');
    const ref = useRef(null);
    useEffect(() => {
        // Auto-focus + select-all on mount so the user can either
        // start typing (replacing) or arrow to a spot (preserving).
        const t = ref.current;
        if (!t) return;
        t.focus();
        try { t.setSelectionRange(0, t.value.length); } catch {}
    }, []);
    function handleKey(e) {
        if (e.key === 'Escape') {
            e.preventDefault();
            onCancel?.();
        } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            onSave?.(draft);
        }
    }
    return (
        <div className={`block w-full ${isMine ? 'text-white' : 'text-dd-text'}`}>
            <textarea
                ref={ref}
                rows={Math.min(8, Math.max(2, draft.split('\n').length))}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={handleKey}
                className={`w-full min-w-[200px] px-2 py-1.5 rounded-lg text-[14.5px] leading-snug resize-none focus:outline-none ${isMine
                    ? 'bg-white/15 text-white placeholder-white/60 border border-white/30'
                    : 'bg-dd-bg text-dd-text border border-dd-line'}`}
            />
            <div className="flex items-center justify-end gap-1.5 mt-1">
                <button
                    onClick={onCancel}
                    className={`px-2 py-1 rounded-full text-[11px] font-bold transition ${isMine
                        ? 'bg-white/15 text-white/90 hover:bg-white/25'
                        : 'bg-dd-bg text-dd-text-2 hover:bg-dd-line/40'}`}
                >
                    {tx('Cancel', 'Cancelar')}
                </button>
                <button
                    onClick={() => onSave?.(draft)}
                    disabled={!draft.trim()}
                    className={`px-3 py-1 rounded-full text-[11px] font-black transition disabled:opacity-40 ${isMine
                        ? 'bg-white text-dd-green hover:bg-white/90'
                        : 'bg-dd-green text-white hover:bg-dd-green-700'}`}
                >
                    {tx('Save', 'Guardar')}
                </button>
            </div>
        </div>
    );
}

// Image bubble with lightbox-on-tap. Lazy-loads via the browser.
// Audio player — pill with play/pause + duration. Native <audio>
// controls are inconsistent across mobile browsers; we wrap our own.
function AudioPlayer({ src, duration, isMine }) {
    const audioRef = useRef(null);
    const [playing, setPlaying] = useState(false);
    const [t, setT] = useState(0);
    useEffect(() => {
        const a = audioRef.current;
        if (!a) return;
        const onTime = () => setT(a.currentTime);
        const onEnd = () => { setPlaying(false); setT(0); };
        // 2026-09-23 chat audit m7 — playback paused by anything other than
        // our button (OS audio interruption, a call, the browser pausing a
        // background tab) left the pill showing ❚❚ forever.
        const onPause = () => setPlaying(false);
        a.addEventListener('timeupdate', onTime);
        a.addEventListener('ended', onEnd);
        a.addEventListener('pause', onPause);
        return () => {
            a.removeEventListener('timeupdate', onTime);
            a.removeEventListener('ended', onEnd);
            a.removeEventListener('pause', onPause);
        };
    }, []);
    function toggle() {
        const a = audioRef.current;
        if (!a) return;
        if (playing) { a.pause(); setPlaying(false); }
        else {
            setPlaying(true);
            // m7 — play() returns a promise that REJECTS on a load/decode
            // failure or a blocked autoplay; unhandled, the pill stuck on ❚❚
            // (and logged an unhandled rejection). Reset instead.
            let p;
            try { p = a.play(); } catch (e) { p = Promise.reject(e); }
            if (p && typeof p.catch === 'function') {
                p.catch((e) => {
                    console.warn('voice playback failed:', e);
                    setPlaying(false);
                });
            }
        }
    }
    const total = duration || 0;
    const pct = total > 0 ? Math.min(100, (t / total) * 100) : 0;
    const fmt = (s) => {
        const m = Math.floor(s / 60);
        const r = Math.floor(s % 60);
        return `${m}:${String(r).padStart(2, '0')}`;
    };
    return (
        <div className="flex items-center gap-2 min-w-[180px]">
            {/* preload="none" so 200 visible voice messages don't each
                fire a HEAD request on chat open (200-GET storm noted
                in the 2026-05-22 production audit). The duration label
                shows the stored msg.duration field; metadata is fetched
                lazily when the user actually taps Play. */}
            <audio ref={audioRef} src={src} preload="none" />
            <button
                onClick={toggle}
                className={`w-8 h-8 rounded-full flex items-center justify-center shrink-0 text-sm ${isMine ? 'bg-white/20 text-white' : 'bg-dd-green text-white'}`}
            >
                {playing ? '▌▌' : '▶'}
            </button>
            <div className={`flex-1 h-1.5 rounded-full ${isMine ? 'bg-white/30' : 'bg-dd-line'}`}>
                <div
                    className={`h-full rounded-full ${isMine ? 'bg-white' : 'bg-dd-green'}`}
                    style={{ width: `${pct}%` }}
                />
            </div>
            <span className={`text-[11px] tabular-nums shrink-0 ${isMine ? 'text-white/80' : 'text-dd-text-2'}`}>
                {fmt(playing || t > 0 ? t : total)}
            </span>
        </div>
    );
}


// ── Composer ─────────────────────────────────────────────────────
// 2026-08-25 perf — draft state moved INSIDE the composer. It used to live
// in ChatThreadInner, so EVERY keystroke re-rendered the whole ~5.7k-line
// thread tree (all bubbles' memo comparators, ~1,000 fresh handler
// closures). The parent now reaches the draft through `draftApiRef`
// ({ get, set } registered here) and gets typing signals via `onTyping`.
function Composer({
    isEs, draftApiRef, onUnmountStash, onTyping, sending, recording,
    replyTarget, onClearReply,
    onSendText, onPickImage, onPickVideo, onPickFile,
    onStartRecording, onStopRecording, onCancelRecording,
    onOpenPoll, onOpenSchedule, onOpen86,
    important = false, onSetImportant = null,
    recordStartMs,
    // 2026-05-27 — Staged-attachment props. When the user picks a
    // photo/video or finishes a voice memo, the parent parks it in
    // `pendingAttachment` (shape: { kind, previewUrl, mimeType,
    // duration?, filename?, ... }). The composer renders a preview
    // pill + flips the trailing button from mic to send so the user
    // can dispatch the upload with an optional caption. `onClearAttachment`
    // discards the staged file (parent revokes its object URL).
    pendingAttachment, onClearAttachment,
}) {
    // Draft state lives HERE (2026-08-25 — see component comment). The
    // parent reads/writes through draftApiRef. `_liveDraftRef` mirrors the
    // committed-or-pending value synchronously so a parent handler firing
    // in the same tick as a keystroke reads the fresh text.
    const [draft, _setDraft] = useState('');
    const _liveDraftRef = useRef('');
    const setDraft = useCallback((v) => {
        _setDraft((prev) => {
            const next = typeof v === 'function' ? v(prev) : String(v ?? '');
            _liveDraftRef.current = next; // idempotent — safe under StrictMode double-invoke
            return next;
        });
    }, []);
    useEffect(() => {
        if (!draftApiRef) return undefined;
        draftApiRef.current = {
            get: () => _liveDraftRef.current,
            set: setDraft,
        };
        return () => { if (draftApiRef.current?.set === setDraft) draftApiRef.current = null; };
    }, [draftApiRef, setDraft]);
    // Unmount stash (2026-08-29): silent unmounts (idle relock, tab
    // switch, strand recovery, readOnly flip, error boundary) fire no
    // pagehide — the ONLY chance to save the text is this cleanup. Ref
    // indirection keeps the effect mount-once (the handler prop has a
    // fresh identity every render). Empty drafts write nothing.
    const onUnmountStashRef = useRef(onUnmountStash);
    onUnmountStashRef.current = onUnmountStash;
    useEffect(() => () => {
        try { onUnmountStashRef.current?.(_liveDraftRef.current); } catch { /* never break unmount */ }
    }, []);
    const imageInputRef = useRef(null);
    const videoInputRef = useRef(null);
    const fileInputRef = useRef(null);   // C8 — document attachments
    // Textarea ref — needed so the emoji picker can insert at the
    // user's current cursor position (not blindly at the end). We
    // keep the cursor in a state slot too so re-renders don't lose
    // our place between key + emoji input.
    const textareaRef = useRef(null);
    // 2026-06-07 (round 4) — single send chokepoint. Earlier rounds tried
    // onMouseDown / onPointerDown + preventDefault to keep the soft keyboard
    // up on tap; on iOS WKWebView that SUPPRESSED the click (preventDefault
    // on a down-event cancels the synthetic click) so the arrow never fired.
    // All preventDefault gymnastics are gone now: the button is a plain
    // onClick (reliable everywhere) and the native soft keyboard's Enter key
    // also sends (see onKeyDown). Overlapping / rapid sends are already
    // guarded by sendingRef inside handleSendText, so no dedupe is needed.
    const fireSend = () => { onSendText(); };
    // ── Send→mic ghost-tap guard (2026-08-15, Andrew: "Julie: can't send,
    // says cannot access mic") ────────────────────────────────────────
    // Send fires on pointerUP and clears the draft; React then swaps the
    // send arrow for the MIC button in the same spot. iOS still delivers
    // the DERIVED click of that same touch ~50-100ms later — and it lands
    // on the mic, which calls getUserMedia and toasts "Mic access denied"
    // for anyone who never granted the permission. The message DID send;
    // the toast made it look like it failed. `preventDefault` on pointerup
    // was meant to swallow that click but WKWebView doesn't honor it
    // reliably. Belt-and-suspenders: stamp the send moment and have the
    // mic ignore any activation within 600ms of it — no real human lifts
    // off send and taps record that fast.
    const lastSendAtRef = useRef(0);
    const fireSendGuarded = () => { lastSendAtRef.current = Date.now(); fireSend(); };
    // Live-audit finding (2026-08-15): anchoring the guard to the SEND
    // moment isn't enough — on a slow render the draft-clear can take
    // ~1s, so the mic mounts (and the ghost click lands) well after the
    // 600ms window closed. Anchor to the MIC'S OWN MOUNT instead: the
    // derived click always lands within a few hundred ms of the swap,
    // whatever the render speed. Both windows apply.
    const micMountedAtRef = useRef(0);
    const micWasShowingRef = useRef(false);
    // Mirrors `!canSend` (declared below) from the raw props so this stays
    // above the TDZ line. Stamped DURING RENDER (not in an effect): an
    // effect commits after paint, and the ghost click can land in that
    // gap — the live audit caught exactly that (button in DOM, ref still
    // 0). A ref write in render is safe here: it's idempotent per
    // transition and read only from event handlers.
    const micShowing = !draft.trim() && !pendingAttachment;
    if (micShowing && !micWasShowingRef.current) micMountedAtRef.current = Date.now();
    micWasShowingRef.current = micShowing;
    const startRecordingGuarded = () => {
        const now = Date.now();
        if (now - lastSendAtRef.current < 600) return;
        if (now - micMountedAtRef.current < 400) return;
        onStartRecording();
    };
    const [showEmojiPicker, setShowEmojiPicker] = useState(false);
    // Mobile-only attach drawer. On mobile the composer collapses to
    // [+] [textarea] [send] (standard messenger pattern); tapping +
    // reveals a tray with photo / video / poll / 86 / emoji / fix-
    // grammar / schedule. On md+ the inline icon row is preserved and
    // this state is unused. Andrew (2026-05-24).
    const [showAttachMenu, setShowAttachMenu] = useState(false);
    const [elapsed, setElapsed] = useState(0);
    // 2026-05-20 — Andrew: "make the staff chat page text bar have ai
    // to help with spelling and grammer too." One-tap ✨ button calls
    // the aiFixText Cloud Function (Claude Haiku) and replaces the
    // draft in place. Original is buffered for the Undo button on the
    // success toast so an unwanted "fix" is one tap away from revert.
    const [fixing, setFixing] = useState(false);
    const handleFixGrammar = async () => {
        const original = draft;
        const text = original.trim();
        if (!text || fixing || sending) return;
        if (text.length > 1000) {
            toast(isEs ? 'Mensaje muy largo para corregir.' : 'Message too long to fix.', { kind: 'warn' });
            return;
        }
        setFixing(true);
        try {
            const { fixed, changed } = await aiFixText({
                text,
                language: isEs ? 'es' : 'en',
            });
            if (!changed) {
                toast(isEs ? '✓ Ya está bien' : '✓ Looks good', { kind: 'success' });
            } else if (_liveDraftRef.current !== original) {
                // 2026-09-25 chat review #12 — the user kept typing (or sent)
                // while the AI call was in flight; applying the result would
                // wipe what they typed (or resurrect a sent message).
                toast(isEs ? 'El mensaje cambió — corrección omitida' : 'Message changed — fix skipped', { kind: 'info' });
            } else {
                // Functional updates re-check at apply time (same-tick typing).
                setDraft(prev => (prev === original ? fixed : prev));
                toast(isEs ? '✨ Corregido' : '✨ Fixed', {
                    kind: 'success',
                    actionLabel: isEs ? 'Deshacer' : 'Undo',
                    // Undo only while the draft is still exactly the fix —
                    // never clobber text typed (or a send) after it.
                    onAction: () => setDraft(prev => (prev === fixed ? original : prev)),
                    duration: 6000,
                });
            }
        } catch (e) {
            console.warn('aiFixText failed:', e);
            toast(isEs ? 'IA no disponible' : 'AI unavailable', { kind: 'error' });
        } finally {
            setFixing(false);
        }
    };

    // Insert an emoji at the textarea's current cursor position.
    // Falls back to "append at end" if the textarea isn't mounted
    // (e.g. on first render right after the picker mounts but the
    // ref hasn't latched yet — rare but possible).
    //
    // After insert we re-focus the textarea and place the caret AFTER
    // the inserted emoji so the user can keep typing without tapping
    // the field again.
    function insertEmoji(emoji) {
        const ta = textareaRef.current;
        if (!ta) {
            setDraft((draft || '') + emoji);
            return;
        }
        const start = ta.selectionStart ?? draft.length;
        const end = ta.selectionEnd ?? draft.length;
        const next = draft.slice(0, start) + emoji + draft.slice(end);
        setDraft(next);
        // Defer the cursor reposition until React has applied the
        // value update. Without rAF the caret jumps to 0 because the
        // <textarea> re-renders with the new value before our
        // setSelectionRange call lands.
        requestAnimationFrame(() => {
            const tx = textareaRef.current;
            if (!tx) return;
            tx.focus();
            const caret = start + emoji.length;
            try { tx.setSelectionRange(caret, caret); } catch {}
        });
    }
    useEffect(() => {
        if (!recording) { setElapsed(0); return; }
        const t = setInterval(() => setElapsed(Math.round((Date.now() - recordStartMs) / 1000)), 250);
        return () => clearInterval(t);
    }, [recording, recordStartMs]);

    // 2026-06-07 — Andrew: "the return key is still sending, make it stop."
    // We temporarily made Enter send on the native app as a workaround while
    // the on-screen arrow was untappable with the keyboard open. That arrow
    // bug is now fixed (scroll-lock revert — see capacitor.config / index.css),
    // so the arrow is the send button on every platform and Return goes back
    // to inserting a newline like a normal multi-line textarea. Only
    // Cmd / Ctrl + Enter still sends (a desktop power-user affordance that no
    // phone soft keyboard can trigger, so it doesn't affect mobile).
    function onKeyDown(e) {
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            fireSend();
        }
    }

    // 2026-05-24 — Andrew: "if the message gets larger than 2 lines let
    // the message input bar grow with the messages until you think we
    // shouldnt get any bigger."
    //
    // Native <textarea rows={1}> stays at one row even when the content
    // wraps to 5 — the user sees only the last line. To make it grow,
    // we reset height to 'auto' (so the browser can recompute the
    // natural content height), read scrollHeight, then write that back
    // capped at maxPx. The cap = MAX_COMPOSER_PX (≈6-7 lines at
    // text-base + line-height 1.4) so it never eats more than ~30% of
    // a typical phone screen — past that the message list above gets
    // squashed and the user loses context of what they're replying to.
    // CSS overflow-y on the textarea kicks in past the cap so a 100-
    // line paste scrolls inside the box instead of pushing the
    // composer up to consume the whole viewport.
    const MIN_COMPOSER_PX = 44;
    const MAX_COMPOSER_PX = 160;
    useEffect(() => {
        const ta = textareaRef.current;
        if (!ta) return;
        ta.style.height = 'auto';
        const next = Math.min(Math.max(ta.scrollHeight, MIN_COMPOSER_PX), MAX_COMPOSER_PX);
        ta.style.height = next + 'px';
        // overflow toggle: hide scrollbar until we hit the cap. Without
        // this, browsers paint a thin scrollbar on every keystroke as the
        // height transitions, which flickers on iOS.
        ta.style.overflowY = ta.scrollHeight > MAX_COMPOSER_PX ? 'auto' : 'hidden';
    }, [draft]);

    if (recording) {
        return (
            <div className="px-3 py-3 border-t border-dd-line bg-white flex items-center gap-3">
                <button
                    onClick={onCancelRecording}
                    className="w-10 h-10 rounded-full bg-dd-bg flex items-center justify-center text-dd-text-2"
                    aria-label={isEs ? 'Cancelar' : 'Cancel'}
                >
                    ✕
                </button>
                <div className="flex-1 flex items-center gap-2 px-3 py-2 rounded-full bg-red-50 border border-red-200">
                    <span className="w-2.5 h-2.5 rounded-full bg-red-500 animate-pulse" />
                    <span className="text-sm font-bold text-red-700">
                        {isEs ? 'Grabando' : 'Recording'} · {Math.floor(elapsed / 60)}:{String(elapsed % 60).padStart(2, '0')}
                    </span>
                </div>
                <button
                    onClick={onStopRecording}
                    className="w-10 h-10 rounded-full bg-dd-green text-white flex items-center justify-center font-black"
                    // 2026-05-27 — was "Send voice" when this button
                    // sent immediately. Now it stops recording and
                    // stages the voice memo in the composer for
                    // review; the user taps the regular send arrow
                    // (on the staged-attachment preview) to actually
                    // dispatch. WhatsApp / iMessage two-step pattern.
                    aria-label={isEs ? 'Terminar grabación' : 'Finish recording'}
                    title={isEs ? 'Terminar grabación' : 'Finish recording'}
                >
                    ✓
                </button>
            </div>
        );
    }

    // `empty` retains its original meaning — there's no DRAFT TEXT —
    // and is still the gate for the Fix-spelling / Schedule-send
    // menu items (which operate on text). The send/mic toggle below
    // now uses `canSend`, which also accounts for staged attachments:
    // the send arrow lights up when there's a photo/video/voice
    // memo to dispatch even if the caption is blank.
    const empty = !draft.trim();
    const hasAttachment = !!pendingAttachment;
    const canSend = !empty || hasAttachment;
    return (
        // 2026-05-24 — Andrew: "make sure the message input bar is stuck
        // to the bottom bar i doesnt need to move."
        //
        // Belt-and-suspenders to keep this row PINNED to the bottom of
        // its scrolling container regardless of:
        //   • how tall the messages list grows
        //   • whether the parent uses 100vh / 100dvh / static height
        //   • iOS keyboard opening (visualViewport changes don't budge
        //     this row — only the messages list above scrolls)
        //
        // sticky bottom-0 wins inside a flex column WHEN the parent has
        // overflow-y other than visible (ChatThread parent does — it
        // uses overflow-hidden). z-10 keeps it ABOVE the messages list
        // backdrop if any message has lingering transform animations.
        // shrink-0 already ensures flex doesn't squeeze it. translateZ(0)
        // forces a GPU layer so iOS scrollKit doesn't reflow it during
        // momentum scroll.
        <div
            // 2026-05-27 — Andrew: "look at safari the app message input
            // bar is still high and its the same in mobile."
            //
            // The chat-shell CSS rule used to subtract BOTH safe-area
            // insets (top + bottom) from 100dvh, which left the
            // composer sitting ~34px above the iPhone home-indicator
            // strip. iOS-standard fix: the bottom safe-area subtraction
            // is gone (see index.css ddmau-chat-shell rule), and the
            // composer extends its WHITE BACKGROUND into the safe-area
            // zone via `padding-bottom: env(safe-area-inset-bottom)`.
            // The inner buttons/textarea row still sits above the home
            // indicator (the padding pushes content up), but the
            // composer's surface flows all the way to the screen
            // bottom — no more sage strip below it.
            // 2026-06-07 — was `sticky bottom-0`. On iOS WKWebView, a
            // `position: sticky` bar under the fixed-body scroll-lock has a
            // touch hit-region that diverges from where it's painted while
            // the soft keyboard is open — so the small send arrow at the
            // right edge couldn't be tapped (keyboard up = dead, keyboard
            // down = fine; the textarea, being large, absorbed the offset).
            // The sticky was redundant anyway: this bar is the last
            // `shrink-0` child of a full-height flex column, so flex already
            // pins it to the bottom. `relative z-10` keeps it stacked above
            // the message list without the sticky hit-test bug.
            className="relative z-10 px-2 pt-2 pb-2 border-t border-dd-line bg-white shrink-0"
            style={{
                // 2026-06-07 — REMOVED `transform: translateZ(0)`. On iOS
                // WKWebView, `position: sticky` + a `transform` on the SAME
                // element breaks hit-testing: the painted position and the
                // actual touch target diverge by a few px, so the large
                // textarea still gets tapped but the small 44px send arrow
                // at the right edge falls outside the shifted touch region
                // and never fires. Confirmed empirically: a bare onClick
                // with no preventDefault STILL didn't send on iOS, while the
                // keyboard Return key (which never touches the button) sends
                // fine. The translateZ was only an anti-flicker GPU-layer
                // hint for momentum scroll — and iOS runs scrollEnabled:false
                // (no WKWebView momentum scroll), so it bought nothing there.
                // The composer stays pinned as the last child of the full-
                // height flex column.
                paddingBottom: 'calc(0.5rem + env(safe-area-inset-bottom))',
            }}
        >
            {/* 2026-05-24 — off-shift "Notify anyway" banner removed.
                Chat now always pushes regardless of recipient shift
                status (forceDeliver: true on every chat send). The
                banner was a noisy confusing UI surface anyway: users
                read "won't get push" and assumed the message wouldn't
                fan out, even though chat_message + chat_mention were
                ALREADY in the Cloud Function's ALWAYS_DELIVER_TYPES
                set and therefore always pushed. Belt-and-suspenders
                forceDeliver makes the server-side guarantee explicit
                from the client. */}
            {/* Reply preview pill — shown above the input row when the
                user has tapped Reply on a message. The ✕ clears the
                target; tapping the body does nothing (intentionally —
                we don't want a stray tap to navigate away mid-type). */}
            {replyTarget && (
                <div className="flex items-stretch gap-2 mb-1 px-2 py-1.5 rounded-lg bg-dd-sage-50 border border-dd-green/30">
                    <div className="w-1 rounded-full bg-dd-green shrink-0" />
                    <div className="flex-1 min-w-0">
                        <div className="text-[10.5px] font-black uppercase tracking-wider text-dd-green-700">
                            ↩ {isEs ? 'Respondiendo a' : 'Replying to'} {replyTarget.senderName || ''}
                        </div>
                        <div className="text-[12px] text-dd-text-2 truncate">
                            {replyTarget.snippet || (isEs ? '(sin texto)' : '(no text)')}
                        </div>
                    </div>
                    <button
                        onClick={onClearReply}
                        className="w-7 h-7 rounded-full hover:bg-white text-dd-text-2 flex items-center justify-center shrink-0"
                        aria-label={isEs ? 'Cancelar respuesta' : 'Cancel reply'}
                        title={isEs ? 'Cancelar' : 'Cancel'}
                    >
                        ✕
                    </button>
                </div>
            )}
            {/* 2026-05-27 — Pending attachment preview pill. When the
                user picks a photo/video or finishes a voice memo, it
                lands HERE as a preview before the actual upload+send
                happens. Optional caption can be typed in the textarea
                below; tap the send arrow to commit, or ✕ to discard.
                Mirrors the WhatsApp / iMessage staging pattern. Same
                visual treatment as the reply pill above so the two
                stack cleanly when the user is both replying AND
                attaching media. */}
            {pendingAttachment && (
                <div className="flex items-center gap-2 mb-1 px-2 py-1.5 rounded-lg bg-dd-sage-50 border border-dd-green/30">
                    {pendingAttachment.kind === 'image' && (
                        <img
                            src={pendingAttachment.previewUrl}
                            alt=""
                            className="w-14 h-14 rounded-md object-cover shrink-0 bg-black/5"
                            draggable={false}
                        />
                    )}
                    {pendingAttachment.kind === 'video' && pendingAttachment.posterPreviewUrl && (
                        <img
                            src={pendingAttachment.posterPreviewUrl}
                            alt=""
                            className="w-14 h-14 rounded-md object-cover shrink-0 bg-black"
                            draggable={false}
                        />
                    )}
                    {pendingAttachment.kind === 'video' && !pendingAttachment.posterPreviewUrl && (
                        <video
                            src={pendingAttachment.previewUrl}
                            muted
                            playsInline
                            // Showing the first frame as a poster-style
                            // preview. `preload="metadata"` is enough on
                            // most browsers to paint frame 0 without
                            // starting playback.
                            preload="metadata"
                            className="w-14 h-14 rounded-md object-cover shrink-0 bg-black"
                        />
                    )}
                    {pendingAttachment.kind === 'audio' && (
                        <div className="w-14 h-14 rounded-md bg-dd-green/15 text-dd-green-700 flex items-center justify-center shrink-0">
                            <Mic size={26} strokeWidth={2.25} aria-hidden="true" />
                        </div>
                    )}
                    {pendingAttachment.kind === 'file' && (
                        <div className="w-14 h-14 rounded-md bg-dd-green/15 text-dd-green-700 flex items-center justify-center shrink-0">
                            <FileText size={26} strokeWidth={2.25} aria-hidden="true" />
                        </div>
                    )}
                    <div className="flex-1 min-w-0">
                        <div className="text-[10.5px] font-black uppercase tracking-wider text-dd-green-700">
                            {pendingAttachment.kind === 'image'
                                ? (isEs ? '📎 Foto lista' : '📎 Photo ready')
                                : pendingAttachment.kind === 'video'
                                ? (isEs ? '📎 Video listo' : '📎 Video ready')
                                : pendingAttachment.kind === 'file'
                                ? (isEs
                                    ? `📎 Archivo listo · ${formatBytes(pendingAttachment.size)}`
                                    : `📎 File ready · ${formatBytes(pendingAttachment.size)}`)
                                : (isEs ? '📎 Memo de voz listo' : '📎 Voice memo ready')}
                        </div>
                        {pendingAttachment.kind === 'audio' ? (
                            // Inline <audio controls> lets the user
                            // play back the recording before sending —
                            // a "did I sound OK?" sanity check. Tiny
                            // height (~28px) so the preview row stays
                            // compact even with the player visible.
                            <audio
                                src={pendingAttachment.previewUrl}
                                controls
                                className="mt-1 h-7 w-full"
                                style={{ maxWidth: '100%' }}
                            />
                        ) : (
                            <div className="text-[12px] text-dd-text-2 truncate">
                                {pendingAttachment.filename || (isEs ? 'Sin nombre' : 'Untitled')}
                                {pendingAttachment.duration
                                    ? ` · ${Math.round(pendingAttachment.duration)}s`
                                    : ''}
                            </div>
                        )}
                    </div>
                    <button
                        onClick={onClearAttachment}
                        disabled={sending}
                        className="w-7 h-7 rounded-full hover:bg-white text-dd-text-2 flex items-center justify-center shrink-0 disabled:opacity-40"
                        aria-label={isEs ? 'Cancelar adjunto' : 'Cancel attachment'}
                        title={isEs ? 'Cancelar' : 'Cancel'}
                    >
                        ✕
                    </button>
                </div>
            )}
            {/* 2026-05-24 — unified attach drawer. Was previously a
                mobile-only collapsed menu PLUS an inline icon strip on
                desktop. Andrew: "put all the bubbles in a + on the
                left and a Send arrow on the right and thats it."
                Same drawer + cleaner [ + | textarea | send ] layout
                on ALL screen sizes. Reduces composer clutter and
                matches WhatsApp / iMessage / Slack muscle memory.
                All 7 actions live here — photo, video, poll, 86,
                emoji, fix-grammar, schedule. Auto-closes after pick.
                Hidden file inputs sit OUTSIDE the drawer block so a
                hide/show transition doesn't unmount the inputs (which
                would drop the in-flight file selection on iOS). */}
            {/* 2026-07-12 — Andrew: "there's no way to add from the
                phone's photo/video library." We previously set
                capture="environment" on the photo input, which on iOS
                Safari + Android Chrome forces the CAMERA to open
                directly and REMOVES the "Photo Library" / "Choose File"
                options from the native chooser. Dropping `capture` lets
                the OS show its full action sheet (Take Photo, Photo
                Library, Browse) so staff can attach an existing photo
                *or* shoot a new one. The video input intentionally has
                no capture for the same reason — keep them symmetric. */}
            <input
                ref={imageInputRef}
                type="file"
                accept="image/*"
                onChange={onPickImage}
                className="hidden"
            />
            <input
                ref={videoInputRef}
                type="file"
                accept="video/*"
                onChange={onPickVideo}
                className="hidden"
            />
            {/* C8 — document picker. Extension allowlist mirrors
                FILE_EXT_MIME (the validating source of truth in
                handleMediaPick); `accept` is just the OS chooser hint. */}
            <input
                ref={fileInputRef}
                type="file"
                accept=".pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.csv,.txt"
                onChange={onPickFile}
                className="hidden"
            />
            {/* 2026-05-27 — Andrew: rebuild + menu as a floating
                translucent bubble popup (Zenzap / iMessage style)
                instead of a horizontal bar that pushes the composer
                up. Two layout wins:
                  1. The popup is `absolute bottom-full` so it floats
                     above the composer row WITHOUT pushing it. The
                     composer stays put — no layout shift on open.
                  2. Vertical list with icon + label, anchored to the
                     bottom-left near the + button. Translucent dark
                     bg + backdrop-blur = the bubble effect from the
                     reference screenshots.
                Transparent backdrop fills the viewport so tapping
                outside the bubble dismisses it (handles iOS soft-
                keyboard-with-no-blur edge case). z-30 on the bubble
                + z-20 on the backdrop sit ABOVE the composer's z-10. */}
            {showAttachMenu && (
                <>
                    {/* Click-outside-to-dismiss backdrop — invisible,
                        full-viewport, just catches taps. Tapping
                        inside the bubble doesn't bubble up because
                        the bubble stops propagation via its onClick. */}
                    <button
                        type="button"
                        aria-label={isEs ? 'Cerrar menú' : 'Close menu'}
                        onClick={() => setShowAttachMenu(false)}
                        className="fixed inset-0 z-20 bg-transparent cursor-default"
                    />
                    {/* 2026-05-27 — Andrew: "in chat the + button we need
                        to make the photo, video, poll etc all look more
                        professional and apple. fix the emopjis. make
                        that window glass." Bubble redesigned from a
                        dark zinc-900 frosted panel + emoji icons to a
                        light Apple-glass surface (rgba white + heavy
                        backdrop-blur + hairline border + layered
                        shadow) with Lucide glyphs in sage-tinted icon
                        discs. Each row reads like the home-tile family
                        — same icon disc treatment + body text scale. */}
                    <div
                        role="menu"
                        className="absolute bottom-full left-2 mb-3 z-30 min-w-[220px] max-w-[260px] p-1.5 rounded-glass-xl overflow-hidden animate-fade-in-up"
                        style={{
                            backgroundColor: 'rgba(255, 255, 255, 0.85)',
                            backdropFilter: 'blur(28px) saturate(180%)',
                            WebkitBackdropFilter: 'blur(28px) saturate(180%)',
                            border: '1px solid rgba(15, 23, 42, 0.08)',
                            boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.85), 0 12px 36px -8px rgba(15, 23, 42, 0.22), 0 4px 10px rgba(15, 23, 42, 0.10)',
                        }}
                    >
                        <AttachMenuItem
                            Icon={Camera}
                            label={isEs ? 'Foto' : 'Photo'}
                            onClick={() => { imageInputRef.current?.click(); setShowAttachMenu(false); }}
                            disabled={sending}
                        />
                        <AttachMenuItem
                            Icon={Video}
                            label={isEs ? 'Video' : 'Video'}
                            onClick={() => { videoInputRef.current?.click(); setShowAttachMenu(false); }}
                            disabled={sending}
                        />
                        {/* C8 — Andrew 2026-08-11: "can we also add a way to
                            add a file to a message?" PDF/Word/Excel/
                            PowerPoint/CSV/TXT, 25MB cap. */}
                        <AttachMenuItem
                            Icon={Paperclip}
                            label={isEs ? 'Archivo' : 'File'}
                            onClick={() => { fileInputRef.current?.click(); setShowAttachMenu(false); }}
                            disabled={sending}
                        />
                        {onOpenPoll && (
                            <AttachMenuItem
                                Icon={BarChart3}
                                label={isEs ? 'Encuesta' : 'Poll'}
                                onClick={() => { onOpenPoll(); setShowAttachMenu(false); }}
                                disabled={sending}
                            />
                        )}
                        {onOpen86 && (
                            <AttachMenuItem
                                Icon={Ban}
                                label={isEs ? 'Marcar 86' : 'Post 86'}
                                onClick={() => { onOpen86(); setShowAttachMenu(false); }}
                                disabled={sending}
                                tone="danger"
                            />
                        )}
                        {onSetImportant && (
                            <AttachMenuItem
                                Icon={AlertCircle}
                                label={isEs ? 'Importante' : 'Important'}
                                onClick={() => { onSetImportant(!important); setShowAttachMenu(false); }}
                                disabled={sending}
                                active={important}
                            />
                        )}
                        <AttachMenuItem
                            Icon={Smile}
                            label={isEs ? 'Emoji' : 'Emoji'}
                            onClick={() => { setShowEmojiPicker(v => !v); setShowAttachMenu(false); }}
                            disabled={sending}
                            active={showEmojiPicker}
                        />
                        {!empty && (
                            <AttachMenuItem
                                Icon={Sparkles}
                                label={isEs ? 'Corregir texto' : 'Fix spelling'}
                                onClick={() => { handleFixGrammar(); setShowAttachMenu(false); }}
                                disabled={sending || fixing}
                                loading={fixing}
                                tone="purple"
                            />
                        )}
                        {/* #16 (2026-09-25) — hidden while an attachment is
                            staged: scheduling is text-only. */}
                        {!empty && onOpenSchedule && !hasAttachment && !important && (
                            <AttachMenuItem
                                Icon={Calendar}
                                label={isEs ? 'Programar envío' : 'Schedule send'}
                                onClick={() => { onOpenSchedule(); setShowAttachMenu(false); }}
                                disabled={sending}
                            />
                        )}
                    </div>
                </>
            )}
            {important && (
                <div className="mb-2 flex items-center gap-2 rounded-xl bg-amber-50 border border-amber-300 pl-3 pr-1 py-1 text-[12px] text-amber-900">
                    <span className="flex-1 min-w-0 leading-snug">
                        <b>❗ {isEs ? 'Importante' : 'Important'}</b>{' · '}
                        {isEs ? 'Quien no lo lea recibe otro aviso en 3 horas.' : "Anyone who hasn't read it gets a second alert after 3 hours."}
                    </span>
                    <button type="button" onClick={() => onSetImportant?.(false)}
                        className="w-9 h-9 shrink-0 rounded-full font-black"
                        aria-label={isEs ? 'Quitar importante' : 'Remove important'}>✕</button>
                </div>
            )}
            {/* Composer row — same layout EVERYWHERE now:
                  [ + ] [ textarea ] [ 🎤 voice OR ➤ send ]
                Bigger textarea (min-h-44, text-base) — also stops iOS
                Safari from zooming into the field on focus (font-size
                ≥ 16px is the documented threshold). */}
            {/* 2026-05-27 — Composer styled to match the Zenzap reference
                photo: circular dark-fill buttons flanking a pill-shaped
                input, no top divider, flush black bar. The `ddmau-composer-
                btn` class hook lets index.css apply the dark circular fill
                on mobile while keeping the existing light styling on
                desktop (which still uses the two-pane white layout). */}
            <div className="flex items-end gap-2">
                <button
                    onClick={() => setShowAttachMenu(v => !v)}
                    disabled={sending}
                    className={`ddmau-composer-btn w-11 h-11 rounded-full flex items-center justify-center text-2xl shrink-0 disabled:opacity-40 transition-transform duration-200 ${showAttachMenu ? 'bg-dd-sage-50 text-dd-green-700' : 'hover:bg-dd-bg text-dd-text-2'}`}
                    style={{ transform: showAttachMenu ? 'rotate(45deg)' : 'rotate(0deg)' }}
                    aria-label={isEs ? 'Más opciones' : 'More options'}
                    title={isEs ? 'Más opciones' : 'More options'}
                >
                    +
                </button>
                <textarea
                    ref={textareaRef}
                    rows={1}
                    value={draft}
                    onChange={(e) => {
                        setDraft(e.target.value);
                        // Typing heartbeat — the parent used to wrap
                        // setDraft to send this; the wrapper died with the
                        // state lift-down (2026-08-25).
                        if (e.target.value) onTyping?.();
                    }}
                    onKeyDown={onKeyDown}
                    onFocus={() => setShowAttachMenu(false)}
                    // Placeholder swaps to "Add a caption…" when a
                    // staged attachment is parked above — makes the
                    // optional-caption affordance discoverable.
                    placeholder={hasAttachment
                        ? (isEs ? 'Añade un comentario…' : 'Add a caption…')
                        : (isEs ? 'Mensaje…' : 'Message…')}
                    disabled={sending}
                    // min-h / max-h are the same constants the auto-grow
                    // useEffect above uses — keep them in sync. resize-none
                    // disables the browser's drag-handle (we drive height
                    // from JS instead). Initial inline height ensures the
                    // first paint is exactly MIN_COMPOSER_PX even before
                    // the effect runs.
                    // 2026-06-20 (Andrew) — was rounded-full. On a SINGLE line
                    // that's a clean pill, but rounded-full clamps the radius to
                    // half the box height, so once the textarea auto-grows to
                    // multi-line (up to 160px) the corners balloon into ~80px
                    // semicircles: the input looks "too circular", text near the
                    // ends gets visually crowded/cut, and — worst on iOS WKWebView
                    // — the giant corner arc becomes a touch dead-zone so you
                    // can't tap the caret to the END of a long message. rounded-2xl
                    // (a fixed 16px radius) keeps a friendly rounded box at every
                    // height: squarer when tall, and the full text region stays
                    // hit-testable to the last character.
                    className="flex-1 min-w-0 px-4 py-2.5 rounded-2xl bg-dd-bg border border-dd-line text-base text-dd-text resize-none focus:outline-none focus:ring-2 focus:ring-dd-green/30 focus:border-dd-green"
                    style={{ lineHeight: 1.4, minHeight: '44px', maxHeight: '160px', height: '44px' }}
                />
                {canSend ? (
                    // Send arrow — shown when there's text OR a staged
                    // attachment to dispatch. `onSendText` is wired in the
                    // parent to a dispatcher (handleSend) that routes to
                    // sendStagedAttachment() when an attachment is parked,
                    // otherwise to handleSendText().
                    //
                    // 2026-06-07 (round 4) — plain onClick, no preventDefault.
                    // Previous rounds preventDefault'd a down-event to keep the
                    // soft keyboard up; on iOS WKWebView that cancels the click
                    // so the arrow never fired. A bare onClick is the reliable
                    // path on every engine. (Tapping send may dismiss the soft
                    // keyboard — acceptable; Enter-to-send in onKeyDown is the
                    // primary path on phones now.) type="button" guards against
                    // a future <form> wrapper auto-submitting.
                    <button
                        type="button"
                        // 2026-06-07 — candidate fix: fire on pointerDOWN (no
                        // preventDefault) in addition to click. pointerdown lands
                        // at the very start of the touch — before iOS can divert
                        // the gesture to dismiss the keyboard — which is the
                        // suspected reason the arrow does nothing while the
                        // keyboard is open. sendingRef in handleSendText swallows
                        // the duplicate so a single tap still sends exactly once.
                        // 2026-06-20 (Andrew, iOS) — send-button saga, final form:
                        //  • preventDefault on pointerDOWN: tapping a button while the
                        //    textarea is focused defaults to blurring it, and iOS eats
                        //    that first tap for the blur — so send did nothing until you
                        //    tapped OUT first. preventDefault keeps the field focused
                        //    (keyboard up) so the tap reaches us.
                        //  • fire send on pointerUP, NOT pointerdown: firing on DOWN
                        //    auto-sent on any incidental touch / scroll-start over the
                        //    button. pointerup = a deliberate finger-lift over the
                        //    button (drag off before lifting = no send). preventDefault
                        //    on pointerup suppresses the derived click so the send→mic
                        //    swap underneath can't catch a stray tap.
                        //  • onClick stays ONLY for keyboard (Enter/Space) activation,
                        //    which fires no pointer events; sendingRef dedupes regardless.
                        onPointerDown={(e) => { e.preventDefault(); }}
                        onPointerUp={(e) => { e.preventDefault(); fireSendGuarded(); }}
                        onClick={fireSendGuarded}
                        disabled={sending}
                        // `ddmau-composer-btn-send` keeps the brand green on
                        // dark mobile (overrides the generic composer-btn
                        // dark-fill rule) so the send arrow stays bold and
                        // unmissable, the way iMessage's blue send button
                        // anchors the right edge.
                        className="ddmau-composer-btn ddmau-composer-btn-send w-11 h-11 rounded-full bg-dd-green text-white flex items-center justify-center font-black shrink-0 disabled:opacity-40 hover:bg-dd-green-700 active:scale-95 transition"
                        aria-label={isEs ? 'Enviar' : 'Send'}
                    >
                        ➤
                    </button>
                ) : (
                    <button
                        onClick={startRecordingGuarded}
                        disabled={sending}
                        className="ddmau-composer-btn w-11 h-11 rounded-full hover:bg-dd-bg flex items-center justify-center shrink-0 disabled:opacity-40 text-dd-text-2"
                        aria-label={isEs ? 'Mensaje de voz' : 'Voice message'}
                        title={isEs ? 'Voz' : 'Voice'}
                    >
                        {/* Lucide Mic — strokeWidth 2.25 matches the
                            other composer-area glyphs (send arrow,
                            attach +) at this size. Inherits the
                            button's text color via stroke=currentColor. */}
                        <Mic size={20} strokeWidth={2.25} aria-hidden="true" />
                    </button>
                )}
            </div>
            {/* Emoji picker — bottom sheet on mobile, popover on
                md+. Inserts at the textarea's cursor position. Lazy-
                loaded so the chat chunk doesn't pay for the emoji
                catalog up front. */}
            {showEmojiPicker && (
                <Suspense fallback={null}>
                    <ChatEmojiPicker
                        language={isEs ? 'es' : 'en'}
                        onPick={insertEmoji}
                        onClose={() => setShowEmojiPicker(false)}
                        keepOpen={true}
                    />
                </Suspense>
            )}
        </div>
    );
}

// ── sendMessage core ─────────────────────────────────────────────
// One choke-point so every send path (text/image/video/audio) goes
// through the same fan-out + notification + chat-doc denormalization
// flow. Keeps the write semantics consistent and lets us add features
// (mention parsing, reply target, etc.) in one place.
async function sendMessage({
    chat, staffName, viewer, staffList,
    type, text = '', mediaUrl, mediaPath, mediaType,
    duration, width, height, thumbnailUrl, thumbnailPath,
    filename, size,                       // C8 — type 'file' document metadata
    replyTo, poll, eightySixData, forceDeliver = false, important = false,
}) {
    if (!chat?.id) return;
    // Breadcrumb every send for Sentry forensics — single chokepoint
    // catches all message paths (text/image/video/voice/poll/86).
    // We capture type + a short tag for chat id + whether there was
    // attached media. Body text deliberately omitted (might contain
    // PII, scrubbed by redactor anyway, but skip to be tidy).
    try {
        breadcrumb('chat.send', `${type || 'unknown'}@${chat.id.slice(0, 10)}`, {
            hasMedia: !!mediaUrl,
            hasPoll: !!poll,
            hasReplyTo: !!(replyTo && replyTo.id),
            textLen: typeof text === 'string' ? text.length : 0,
        });
    } catch {}
    const { mentions } = parseMentions(text, staffList);
    // Sanitize the reply target. We carry only the four fields the
    // bubble renderer + jump-to-message handler actually use, so the
    // doc stays small and we don't accidentally embed unrelated
    // message state into a reply.
    const replyToField = (replyTo && replyTo.id) ? {
        replyTo: {
            id: String(replyTo.id),
            senderName: replyTo.senderName || '',
            snippet: String(replyTo.snippet || '').slice(0, 120),
            type: replyTo.type || 'text',
        },
    } : {};
    // Poll: stamp the payload as-is. The closesAt field is a JS Date
    // from the modal; Firestore will store it as a Timestamp via the
    // SDK's automatic Date→Timestamp coercion.
    const pollField = (poll && Array.isArray(poll.options) && poll.options.length >= 2) ? { poll } : {};
    const eightySixField = (eightySixData && typeof eightySixData === 'object') ? { eightySixData } : {};
    const msgDoc = {
        senderName: staffName,
        senderId: viewer?.id || null,
        type,
        text,
        ...(mediaUrl ? { mediaUrl, mediaPath, mediaType } : {}),
        ...(duration != null ? { duration } : {}),
        ...(width != null ? { width } : {}),
        ...(height != null ? { height } : {}),
        ...(thumbnailUrl ? { thumbnailUrl } : {}),
        ...(thumbnailPath ? { thumbnailPath } : {}),
        ...(filename ? { filename } : {}),
        ...(size != null ? { size } : {}),
        ...replyToField,
        ...pollField,
        ...eightySixField,
        ...(important ? { important: true } : {}),
        reactions: {},
        mentions,
        createdAt: serverTimestamp(),
        // 2026-08-11 (chat forensics C3) — opt into SERVER-SIDE fan-out.
        // The onChatMessageCreated Cloud Function now owns the chat-list
        // preview update + the per-recipient /notifications fan-out for
        // messages carrying this stamp. The old client-side detached
        // fan-out (fire-and-forget after addDoc) died whenever the sender
        // locked their phone within ~2s of sending — message delivered,
        // pushes silently dropped. Server-side fan-out survives anything
        // this device does after the message write lands.
        // DEPLOY COUPLING: the CF ships before this client. Don't remove
        // the stamp without restoring a client-side fan-out.
        serverFanout: true,
    };
    // Append the message — the only write this device is responsible for.
    // Preview + notifications happen server-side (see serverFanout above).
    const ref = await addDoc(collection(db, 'chats', chat.id, 'messages'), msgDoc);

    return ref.id;
}

// ── Image resize (2026-09-01 camera-crash sweep) ─────────────────
// Cuts upload size + bandwidth dramatically. Phone cameras shoot
// 4000px+ images; we don't need anything above ~1600px for a chat.
// Delegates to parseReceipt's memory-lean downsample: the old local
// version decoded the FULL bitmap first (createImageBitmap with no
// resize options ≈ 190MB RGBA for a 48MP shot) in the fragile
// just-back-from-the-camera window — the class that crashed the
// receipt and Hep A flows.
async function resizeImage(file, maxDim) {
    return fileToScaledBlobWithDims(file, maxDim, 0.85);
}




// ─────────────────────────────────────────────────────────────────
// SPECIALTY MESSAGE CARDS
// Each renderer takes a message + viewer context and returns the
// type-specific UI. They live inline here because they share so much
// state with MessageBubble; splitting would require duplicating the
// time-format / mention parsing / etc.
// ─────────────────────────────────────────────────────────────────

// Shared long-press handlers for the specialty cards (2026-07-22 audit N1).
// Announcement/Coverage/PhotoIssue cards used a bare
// `onTouchStart={() => onLongPress?.()}` — the action menu popped INSTANTLY
// on ANY touch, so scrolling with a finger that landed on one of these cards
// opened the reaction sheet (the exact "moving the page pulls up the emoji
// window" complaint, fixed 2026-07-10 for normal bubbles + EightySixCard but
// missed here). Same 400ms timer + 10px move-cancel as everywhere else.
function useCardLongPress(onLongPress) {
    const timerRef = useRef(null);
    const startRef = useRef(null);
    const end = () => {
        if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null; }
    };
    return {
        onTouchStart: (e) => {
            const t = e.touches?.[0];
            startRef.current = t ? { x: t.clientX, y: t.clientY } : null;
            timerRef.current = setTimeout(() => onLongPress?.(), 400);
        },
        onTouchMove: (e) => {
            if (!timerRef.current || !startRef.current) return;
            const t = e.touches?.[0];
            if (!t) return;
            if (Math.abs(t.clientX - startRef.current.x) > 10
                || Math.abs(t.clientY - startRef.current.y) > 10) end();
        },
        onTouchEnd: end,
        onTouchCancel: end,
        onContextMenu: (e) => { e.preventDefault(); onLongPress?.(); },
    };
}

function AnnouncementCard({
    message, chat, isMine, isEs, staffName, viewer, isAdmin, isManager,
    targetLang, autoTranslate,
    iAcked, onAck, onOpenAckDashboard, onLongPress,
}) {
    const tx = (en, es) => isEs ? es : en;
    const deadlineMs = message?.ackDeadline ? Date.parse(message.ackDeadline) : null;
    const overdue = deadlineMs && Date.now() > deadlineMs;
    const isAuthorOrManager = isMine || isManager || isAdmin;
    const longPressHandlers = useCardLongPress(onLongPress);
    return (
        <div
            className="rounded-xl overflow-hidden border-2 border-amber-300 bg-gradient-to-br from-amber-50 to-amber-100/40 shadow-card"
            {...longPressHandlers}
        >
            <div className="px-4 py-2.5 bg-amber-200/60 border-b border-amber-300 flex items-center gap-2 flex-wrap">
                <span className="text-base">📣</span>
                <span className="text-[11px] font-black uppercase tracking-widest text-amber-900 flex-1">
                    {tx('Announcement', 'Anuncio')}
                </span>
                {/* Reviewed-translation provenance pill. Surfaces when
                    the message was posted with a human-reviewed
                    translation (translationStatus === 'reviewed').
                    Tells bilingual staff they're reading a manager-
                    approved Spanish version, not an auto-translate
                    that might fumble allergen / safety vocabulary. */}
                {message.translationStatus === 'reviewed' && (
                    <span
                        className="text-[10px] font-black uppercase tracking-wider text-dd-green-700 bg-white/70 border border-dd-green/40 rounded-full px-1.5 py-0.5"
                        title={message.translationReviewedBy
                            ? tx(`Translation reviewed by ${message.translationReviewedBy}`,
                                 `Traducción revisada por ${message.translationReviewedBy}`)
                            : tx('Translation reviewed by a manager', 'Traducción revisada por un gerente')}
                    >
                        🌐 {tx('Reviewed', 'Revisada')}
                    </span>
                )}
                <span className="text-[11px] font-bold text-amber-800">
                    {formatChatName(message.senderName)}
                </span>
            </div>
            <div className="px-4 py-3">
                {message.mediaUrl && (
                    <img src={message.mediaUrl} alt="" loading="lazy" decoding="async" className="w-full max-h-[280px] object-cover rounded-lg mb-3" />
                )}
                <div className="text-[15px] text-dd-text leading-snug">
                    <TranslatableText
                        message={message}
                        chatId={chat?.id}
                        targetLang={targetLang}
                        autoTranslate={autoTranslate}
                        staffName={staffName}
                        isMine={false}
                        isEs={isEs}
                        blockMode={false}
                    />
                </div>
                {message.ackRequired && (
                    <div className="mt-3">
                        {iAcked ? (
                            <div className="flex items-center gap-2 px-3 py-2 rounded-lg bg-dd-green/15 text-dd-green-700 text-sm font-bold">
                                ✓ {tx('Acknowledged', 'Confirmado')}
                            </div>
                        ) : (
                            <button
                                onClick={onAck}
                                className={`w-full px-4 py-3 rounded-lg font-black text-sm shadow-sm active:scale-[0.99] transition ${overdue
                                    ? 'bg-red-600 text-white'
                                    : 'bg-dd-green text-white hover:bg-dd-green-700'}`}
                            >
                                {overdue
                                    ? '🚨 ' + tx('OVERDUE — Mark as read', 'VENCIDO — Marcar leído')
                                    : '✅ ' + tx('Mark as read', 'Marcar leído')}
                            </button>
                        )}
                        {deadlineMs && (
                            <p className={`mt-1.5 text-[11px] text-center font-bold ${overdue ? 'text-red-700' : 'text-dd-text-2'}`}>
                                ⏰ {tx('Deadline:', 'Plazo:')} {new Date(deadlineMs).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}
                            </p>
                        )}
                    </div>
                )}
                {isAuthorOrManager && message.ackRequired && (
                    <button
                        onClick={onOpenAckDashboard}
                        className="mt-3 w-full text-xs font-bold text-amber-800 hover:underline px-2 py-1.5 rounded bg-white/60"
                    >
                        📊 {tx('View read-rate dashboard', 'Ver panel de seguimiento')}
                    </button>
                )}
            </div>
        </div>
    );
}

function CoverageCard({
    message, chat, isMine, isEs, staffName, viewer, isAdmin, isManager,
    targetLang, autoTranslate,
    onClaim, onApprove, onDeny, onWithdraw, onLongPress,
}) {
    const tx = (en, es) => isEs ? es : en;
    const status = message.coverageStatus || 'open';
    const shift = message.shiftSnapshot || {};
    const iAmRequester = message.requesterId === staffName;
    const iAmClaimer = message.claimedBy === staffName;
    const canManage = canApproveCoverage(viewer, isAdmin, isManager);
    const claimable = canClaimCoverage(message, viewer) && !iAmRequester;

    const statusBadge = {
        open:      { label: tx('OPEN', 'ABIERTO'),       cls: 'bg-amber-100 text-amber-900 border-amber-300' },
        claimed:   { label: tx('CLAIMED', 'RECLAMADO'),  cls: 'bg-blue-100 text-blue-900 border-blue-300' },
        approved:  { label: tx('COVERED ✓', 'CUBIERTO ✓'),cls: 'bg-dd-green/20 text-dd-green-700 border-dd-green/40' },
        withdrawn: { label: tx('WITHDRAWN', 'RETIRADO'), cls: 'bg-dd-bg text-dd-text-2 border-dd-line' },
        expired:   { label: tx('EXPIRED', 'EXPIRADO'),   cls: 'bg-dd-bg text-dd-text-2 border-dd-line' },
    }[status] || { label: status, cls: 'bg-dd-bg' };

    const longPressHandlers = useCardLongPress(onLongPress);
    return (
        <div className="rounded-xl overflow-hidden border-2 border-blue-300 bg-white shadow-card"
             {...longPressHandlers}>
            <div className="px-4 py-2.5 bg-blue-100 border-b border-blue-300 flex items-center gap-2">
                <span className="text-base">🙋</span>
                <span className="text-[11px] font-black uppercase tracking-widest text-blue-900 flex-1">
                    {tx('Coverage Request', 'Petición de Cobertura')}
                </span>
                <span className={`text-[10px] font-black uppercase px-2 py-0.5 rounded-full border ${statusBadge.cls}`}>
                    {statusBadge.label}
                </span>
            </div>
            <div className="px-4 py-3">
                <div className="text-sm font-bold text-dd-text">
                    {formatChatName(message.senderName)} — {shift.date && new Date(shift.date + 'T00:00:00').toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' })}
                </div>
                <div className="text-xs text-dd-text-2 mt-0.5">
                    {shift.startTime}–{shift.endTime} · {(shift.side || '').toUpperCase()} · {shift.location === 'maryland' ? 'Maryland' : shift.location === 'webster' ? 'Webster' : shift.location}
                </div>
                {message.text && (
                    <div className="mt-2 text-sm text-dd-text-2 italic">
                        "<TranslatableText
                            message={message}
                            chatId={chat?.id}
                            targetLang={targetLang}
                            autoTranslate={autoTranslate}
                            staffName={staffName}
                            isMine={false}
                            isEs={isEs}
                            blockMode={false}
                        />"
                    </div>
                )}
                {message.claimedBy && (
                    <div className="mt-2 text-xs text-blue-700 font-bold">
                        ✋ {tx('Claimed by', 'Reclamado por')} <b>{formatChatName(message.claimedBy)}</b>
                    </div>
                )}
                {message.approvedBy && (
                    <div className="mt-1 text-xs text-dd-green-700 font-bold">
                        ✓ {tx('Approved by', 'Aprobado por')} <b>{formatChatName(message.approvedBy)}</b>
                    </div>
                )}

                {/* Actions */}
                <div className="mt-3 flex flex-wrap gap-2">
                    {status === 'open' && claimable && (
                        <button onClick={onClaim} className="flex-1 px-3 py-2 rounded-lg bg-dd-green text-white text-sm font-black shadow-sm hover:bg-dd-green-700 active:scale-[0.98]">
                            ✋ {tx("I'll take it", 'Yo lo tomo')}
                        </button>
                    )}
                    {status === 'open' && iAmRequester && (
                        <button onClick={onWithdraw} className="flex-1 px-3 py-2 rounded-lg bg-dd-bg text-dd-text-2 text-sm font-bold border border-dd-line hover:bg-dd-line/30">
                            {tx('Withdraw', 'Retirar')}
                        </button>
                    )}
                    {status === 'claimed' && canManage && (
                        <>
                            <button onClick={onApprove} className="flex-1 px-3 py-2 rounded-lg bg-dd-green text-white text-sm font-black shadow-sm hover:bg-dd-green-700">
                                ✓ {tx('Approve', 'Aprobar')}
                            </button>
                            <button onClick={onDeny} className="flex-1 px-3 py-2 rounded-lg bg-white text-red-700 text-sm font-bold border-2 border-red-300 hover:bg-red-50">
                                ✕ {tx('Deny', 'Negar')}
                            </button>
                        </>
                    )}
                    {status === 'claimed' && iAmClaimer && (
                        <div className="flex-1 px-3 py-2 rounded-lg bg-blue-50 text-blue-900 text-sm font-bold text-center border border-blue-200">
                            {tx('Waiting on manager approval', 'Esperando aprobación')}
                        </div>
                    )}
                    {status === 'open' && !claimable && !iAmRequester && (
                        <div className="flex-1 px-3 py-2 rounded-lg bg-dd-bg text-dd-text-2 text-xs italic text-center">
                            {tx('Not eligible to claim this shift', 'No elegible para este turno')}
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
}

function EightySixCard({ message, isEs, staffName, isAdmin, isManager, onResolve, onLongPress }) {
    const tx = (en, es) => isEs ? es : en;
    const data = message.eightySixData || {};
    const isOut = data.transition === 'out';
    // A previously-86'd item has been brought back in stock —
    // visually demote the card so the active 86s stand apart from
    // the historical "resolved" ones in the thread.
    const isResolved = data.resolved === true || data.transition === 'in';

    // Manager / admin / the original poster can flip an 86 back to
    // "in stock". Resolve button shows only on an UNRESOLVED OUT
    // alert — once resolved or once it's a transition='in' bubble,
    // we never need to flip it again.
    const canResolve = isOut && !isResolved
        && (isAdmin || isManager || message.senderName === staffName);

    // Long-press → action menu (react/reply/pin/copy/delete).
    // Scroll-cancel guard — see the message-bubble long-press above
    // (Andrew 2026-07-10): a finger drag to scroll must not trip the menu.
    const longPressTimer = useRef(null);
    const longPressStart = useRef(null);
    function startLongPress(e) {
        const t = e.touches?.[0];
        longPressStart.current = t ? { x: t.clientX, y: t.clientY } : null;
        longPressTimer.current = setTimeout(() => onLongPress?.(), 400);
    }
    function moveLongPress(e) {
        if (!longPressTimer.current || !longPressStart.current) return;
        const t = e.touches?.[0];
        if (!t) return;
        if (Math.abs(t.clientX - longPressStart.current.x) > 10
            || Math.abs(t.clientY - longPressStart.current.y) > 10) endLongPress();
    }
    function endLongPress() {
        if (longPressTimer.current) { clearTimeout(longPressTimer.current); longPressTimer.current = null; }
    }

    const resolvedAtMs = data.resolvedAt?.toMillis ? data.resolvedAt.toMillis()
        : (data.resolvedAt?.seconds ? data.resolvedAt.seconds * 1000 : 0);
    const resolvedWhen = resolvedAtMs ? new Date(resolvedAtMs).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : '';

    return (
        <div
            onTouchStart={startLongPress}
            onTouchMove={moveLongPress}
            onTouchEnd={endLongPress}
            onTouchCancel={endLongPress}
            onContextMenu={(e) => { e.preventDefault(); onLongPress?.(); }}
            className={`rounded-xl overflow-hidden border-2 shadow-card transition ${isResolved
                ? 'border-dd-line bg-dd-bg/70 opacity-80'
                : (isOut
                    ? 'border-red-300 bg-red-50'
                    : 'border-dd-green/40 bg-dd-sage-50')}`}
        >
            <div className={`px-4 py-2 flex items-center gap-2 border-b ${isResolved
                ? 'bg-dd-line/40 border-dd-line'
                : (isOut
                    ? 'bg-red-200 border-red-300'
                    : 'bg-dd-green/15 border-dd-green/40')}`}>
                <span className="text-base">{isResolved ? '✅' : (isOut ? '🚫' : '✅')}</span>
                <span className={`text-[11px] font-black uppercase tracking-widest flex-1 ${isResolved
                    ? 'text-dd-text-2 line-through'
                    : (isOut ? 'text-red-900' : 'text-dd-green-700')}`}>
                    {isOut ? tx('86 Alert', 'Alerta 86') : tx('Back in Stock', 'En existencia')}
                </span>
                {isResolved && (
                    <span className="text-[10px] font-bold text-dd-green-700 px-1.5 py-0.5 rounded-full bg-dd-sage-50">
                        ✓ {tx('resolved', 'resuelto')}
                    </span>
                )}
            </div>
            <div className="px-4 py-3">
                <div className={`text-base font-black ${isResolved ? 'text-dd-text-2 line-through' : 'text-dd-text'}`}>
                    {data.itemName}
                </div>
                <div className="text-xs text-dd-text-2 mt-0.5">
                    {data.location === 'maryland' ? 'Maryland Heights' : 'Webster'}
                    {data.attributedTo && (
                        <span> · {tx('last by', 'último por')} {data.attributedTo}</span>
                    )}
                </div>
                {data.note && !isResolved && (
                    <div className="text-xs text-dd-text-2 mt-1 italic">"{data.note}"</div>
                )}
                {isOut && !isResolved && (
                    <p className="mt-2 text-xs text-red-700 font-bold">
                        {tx('Stop ringing it up — let guests know.', 'Dejen de cobrarlo — avisen a los huéspedes.')}
                    </p>
                )}
                {isResolved && (
                    <p className="mt-2 text-[11px] text-dd-text-2">
                        {tx('Marked back in stock', 'Marcado de vuelta')}
                        {data.resolvedBy && ` ${tx('by', 'por')} ${data.resolvedBy}`}
                        {resolvedWhen && ` · ${resolvedWhen}`}
                    </p>
                )}
                {canResolve && (
                    <button
                        onClick={onResolve}
                        className="mt-3 w-full px-3 py-2 rounded-lg bg-dd-green text-white font-bold text-sm hover:bg-dd-green-700 active:scale-[0.98] transition"
                    >
                        ✅ {tx('Mark back in stock', 'Marcar de vuelta')}
                    </button>
                )}
            </div>
        </div>
    );
}

function PhotoIssueCard({ message, chat, isEs, isManager, staffName, viewer, targetLang, autoTranslate, onLongPress }) {
    const tx = (en, es) => isEs ? es : en;
    const data = message.issueData || {};
    const cat = ISSUE_CATEGORIES.find(c => c.key === data.category);
    const urg = ISSUE_URGENCIES.find(u => u.key === data.urgency);
    const longPressHandlers = useCardLongPress(onLongPress);
    // 2026-07-26 audit — emergency issues rendered identically to a "Low"
    // supply note (same orange card; the only difference was the small
    // urgency chip's tint). A flooding dish pit should not look like a
    // low-priority note in the scroll. Unresolved emergencies get the full
    // red treatment + 🚨 so managers can't miss them.
    const isEmergency = data.urgency === 'emergency' && data.status !== 'resolved';
    return (
        <div className={`rounded-xl overflow-hidden border-2 bg-white shadow-card ${isEmergency ? 'border-red-400' : 'border-orange-300'}`}
             {...longPressHandlers}>
            <div className={`px-4 py-2 border-b flex items-center gap-2 ${isEmergency ? 'bg-red-100 border-red-300' : 'bg-orange-100 border-orange-300'}`}>
                <span className="text-base">{isEmergency ? '🚨' : (cat?.emoji || '📸')}</span>
                <span className={`text-[11px] font-black uppercase tracking-widest flex-1 ${isEmergency ? 'text-red-900' : 'text-orange-900'}`}>
                    {isEmergency ? tx('Emergency', 'Emergencia') + ' · ' : ''}{tx('Issue', 'Problema')} · {cat ? (isEs ? cat.es : cat.en) : data.category}
                </span>
                {urg && (
                    <span className={`text-[10px] font-black uppercase px-2 py-0.5 rounded-full border ${urg.color}`}>
                        {isEs ? urg.es : urg.en}
                    </span>
                )}
            </div>
            {message.mediaUrl && (
                <img src={message.mediaUrl} alt="" loading="lazy" decoding="async" className="w-full max-h-[300px] object-cover" />
            )}
            <div className="px-4 py-3">
                <div className="text-xs font-bold text-dd-text-2 mb-1">
                    {formatChatName(message.senderName)} · {data.location === 'maryland' ? 'Maryland' : 'Webster'}
                </div>
                {/* Render the full message text (category + urgency
                    + the user's note as one string). Translatable —
                    cached on the doc so subsequent viewers see the
                    translation instantly. */}
                {message.text && (
                    <div className="text-sm text-dd-text mt-1">
                        <TranslatableText
                            message={message}
                            chatId={chat?.id}
                            targetLang={targetLang}
                            autoTranslate={autoTranslate}
                            staffName={staffName}
                            isMine={false}
                            isEs={isEs}
                            blockMode={false}
                        />
                    </div>
                )}
                <div className="mt-2 flex items-center gap-2">
                    <span className="text-[10px] font-black uppercase px-2 py-0.5 rounded-full bg-dd-bg text-dd-text-2 border border-dd-line">
                        {data.status === 'resolved' ? '✓ ' + tx('Resolved', 'Resuelto')
                            : data.status === 'in_progress' ? '⚙️ ' + tx('In progress', 'En curso')
                            : '🆕 ' + tx('Open', 'Abierto')}
                    </span>
                    {data.ticketId && (
                        <span className="text-[10px] text-dd-text-2">
                            🎫 {tx('Ticket', 'Ticket')} #{data.ticketId.slice(-6)}
                        </span>
                    )}
                </div>
            </div>
        </div>
    );
}

// 2026-08-18 — training assignment card. Admin assigned a module with a due
// date (AdminPanel → Training assignments); tapping "Open lesson" parks the
// module id + navigates to the Training tab (trainingDeepLink.js). The
// message also carries `text` so older clients render a plain bubble.
function hepADateLabel(dateStr, isEs) {
    try {
        return new Date(String(dateStr) + 'T12:00:00').toLocaleDateString(isEs ? 'es' : 'en', { weekday: 'short', month: 'short', day: 'numeric' });
    } catch { return String(dateStr || ''); }
}

// "When can you get your Hep A shot?" (2026-12-10). Recipient (hepA.forStaff)
// gets Pick a date + "I already have it" (→ Health page upload); everyone
// else sees the question and the answer once picked.
export function HepARequestCard({ message, isEs, staffName, onAnswer }) {
    const tx = (en, es) => isEs ? es : en;
    const h = message.hepA || {};
    const first = String(h.firstName || '').trim();
    const isRecipient = !!staffName && staffName === h.forStaff;
    const answer = h.answer && /^\d{4}-\d{2}-\d{2}$/.test(String(h.answer.date || '')) ? h.answer : null;
    const [date, setDate] = useState('');
    const [busy, setBusy] = useState(false);
    const busyRef = useRef(false);
    const today = (() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; })();
    const due = h.kind === 'due';
    const send = async () => {
        if (busyRef.current || !date || !onAnswer) return;
        busyRef.current = true; setBusy(true);
        try { if (await onAnswer(date)) setDate(''); }
        finally { busyRef.current = false; setBusy(false); }
    };
    const openHealth = () => {
        try { window.dispatchEvent(new CustomEvent('ddmau:navigate', { detail: { tab: 'healthdept' } })); } catch { /* noop */ }
    };
    return (
        <div className="rounded-xl overflow-hidden border-2 border-sky-300 bg-sky-50/50 shadow-card">
            <div className="px-4 py-2 border-b flex items-center gap-2 bg-sky-200/50 border-sky-300">
                <span className="text-base">💉</span>
                <span className="text-[11px] font-black uppercase tracking-widest flex-1 text-sky-900">
                    {tx('Hep A vaccine', 'Vacuna de Hepatitis A')}
                </span>
            </div>
            <div className="px-4 py-3">
                <div className="text-sm text-dd-text">
                    {tx(`Hi${first ? ' ' + first : ''}! 👋 `, `¡Hola${first ? ' ' + first : ''}! 👋 `)}
                    {due
                        ? tx(`Your 2nd Hep A shot was due ${hepADateLabel(h.dueOn, false)} (6 months after your first one on ${hepADateLabel(h.shot1, false)}).`,
                            `Tu 2.ª dosis de Hepatitis A vencía el ${hepADateLabel(h.dueOn, true)} (6 meses después de la primera, el ${hepADateLabel(h.shot1, true)}).`)
                        : tx("We don't have a Hep A vaccine on file for you yet. The health department requires it for everyone who works with food.",
                            'Todavía no tenemos registrada tu vacuna de Hepatitis A. El departamento de salud la exige para todos los que trabajan con comida.')}
                </div>
                <div className="text-sm font-black text-dd-text mt-2">
                    {due ? tx('When can you get it?', '¿Cuándo puedes ponértela?') : tx('When can you get your shot?', '¿Cuándo puedes ponerte la vacuna?')}
                </div>
                {answer && !date && (
                    <div className="mt-3 rounded-lg bg-emerald-100 border border-emerald-300 px-3 py-2 text-sm font-bold text-emerald-900">
                        📅 {isRecipient ? tx('You said: ', 'Dijiste: ') : tx('Plans to get it on ', 'Planea ponérsela el ')}{hepADateLabel(answer.date, isEs)}
                    </div>
                )}
                {!isRecipient && !answer && (
                    <div className="mt-2 text-xs text-dd-text-2">{tx('Waiting for an answer.', 'Esperando respuesta.')}</div>
                )}
                {isRecipient && (
                    <div className="mt-3 flex flex-col gap-2">
                        {/* The button IS the date field (transparent on top), so a
                            tap opens the phone's own date wheel. An empty
                            <input type=date> on iOS renders blank — the old
                            reveal-a-field step looked like the button vanished
                            (Andrew 2026-12-10). */}
                        <label className="relative block w-full py-2.5 rounded-xl bg-sky-700 text-white text-sm font-black text-center hover:bg-sky-800 cursor-pointer">
                            {date
                                ? `📅 ${hepADateLabel(date, isEs)} — ${tx('tap to change', 'toca para cambiar')}`
                                : (answer ? tx('📅 Change date', '📅 Cambiar fecha') : tx('📅 Pick a date', '📅 Elegir fecha'))}
                            <input type="date" min={today} value={date}
                                aria-label={tx('Pick a date', 'Elegir fecha')}
                                onChange={(e) => setDate(e.target.value)}
                                onClick={(e) => { try { e.currentTarget.showPicker?.(); } catch { /* iOS opens it natively */ } }}
                                className="absolute inset-0 w-full h-full opacity-0 cursor-pointer" />
                        </label>
                        {date && (
                            <button type="button" onClick={send} disabled={busy}
                                className={`w-full py-2.5 rounded-xl text-sm font-black text-white ${busy ? 'bg-gray-300' : 'bg-emerald-700 hover:bg-emerald-800'}`}>
                                {busy ? '…' : tx('Send this date', 'Enviar esta fecha')}
                            </button>
                        )}
                        <button type="button" onClick={openHealth}
                            className="w-full py-2.5 rounded-xl bg-white border-2 border-emerald-600 text-emerald-800 text-sm font-black hover:bg-emerald-50 active:scale-[0.99] transition">
                            {due ? tx('✅ I already got it — upload it', '✅ Ya me la puse — subirla') : tx('✅ I already have it — upload it', '✅ Ya la tengo — subirla')}
                        </button>
                    </div>
                )}
            </div>
        </div>
    );
}

function TrainingAssignmentCard({ message, isEs }) {
    const tx = (en, es) => isEs ? es : en;
    const tr = message.training || {};
    const title = isEs ? (tr.titleEs || tr.titleEn) : (tr.titleEn || tr.titleEs);
    const dueMs = Number(tr.dueAtMs || 0);
    const overdue = dueMs > 0 && Date.now() > dueMs;
    let dueLabel = '';
    try {
        if (dueMs > 0) dueLabel = new Date(dueMs).toLocaleString(isEs ? 'es' : 'en', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    } catch { /* noop */ }
    return (
        <div className={`rounded-xl overflow-hidden border-2 shadow-card ${overdue ? 'border-red-300 bg-red-50/40' : 'border-emerald-300 bg-emerald-50/40'}`}>
            <div className={`px-4 py-2 border-b flex items-center gap-2 ${overdue ? 'bg-red-200/50 border-red-300' : 'bg-emerald-200/50 border-emerald-300'}`}>
                <span className="text-base">📚</span>
                <span className={`text-[11px] font-black uppercase tracking-widest flex-1 ${overdue ? 'text-red-900' : 'text-emerald-900'}`}>
                    {tr.reminder ? tx('Training reminder', 'Recordatorio de capacitación') : tx('Required training', 'Capacitación requerida')}
                </span>
            </div>
            <div className="px-4 py-3">
                <div className="text-sm font-black text-dd-text">{tr.moduleCode ? `${tr.moduleCode} · ` : ''}{title}</div>
                {dueLabel && (
                    <div className={`text-xs mt-1 font-bold ${overdue ? 'text-red-700' : 'text-dd-text-2'}`}>
                        {overdue ? tx('⏰ Was due ', '⏰ Vencía el ') : tx('Due by ', 'Fecha límite: ')}{dueLabel}
                    </div>
                )}
                <div className="text-xs text-dd-text-2 mt-1">
                    {tx('Read the lessons, then pass the quiz. Your progress is tracked.', 'Lee las lecciones y aprueba el examen. Tu progreso queda registrado.')}
                </div>
                {tr.note ? <div className="text-xs text-dd-text mt-2 italic">“{tr.note}”</div> : null}
                {tr.moduleId && (
                    <button
                        type="button"
                        onClick={() => openTrainingModule(tr.moduleId)}
                        className="mt-3 w-full py-2.5 rounded-xl bg-mint-700 text-white text-sm font-black hover:bg-mint-800 active:scale-[0.99] transition">
                        {tx('Open lesson →', 'Abrir lección →')}
                    </button>
                )}
            </div>
        </div>
    );
}

function TaskHandoffCard({ message, chat, isEs, staffName, targetLang, autoTranslate }) {
    const tx = (en, es) => isEs ? es : en;
    return (
        <div className="rounded-xl overflow-hidden border-2 border-purple-300 bg-purple-50/40 shadow-card">
            <div className="px-4 py-2 bg-purple-200/50 border-b border-purple-300 flex items-center gap-2">
                <span className="text-base">📋</span>
                <span className="text-[11px] font-black uppercase tracking-widest text-purple-900 flex-1">
                    {tx('Task', 'Tarea')}
                </span>
            </div>
            <div className="px-4 py-3">
                <div className="text-sm text-dd-text">
                    <TranslatableText
                        message={message}
                        chatId={chat?.id}
                        targetLang={targetLang}
                        autoTranslate={autoTranslate}
                        staffName={staffName}
                        isMine={false}
                        isEs={isEs}
                        blockMode={false}
                    />
                </div>
            </div>
        </div>
    );
}

// Long-press / right-click menu. Shows quick-reactions on top + a list
// of message actions: pin, copy, make task, delete.
function MessageActionMenu({
    message, chat, isMine, viewer, isAdmin, isManager, isEs,
    onClose, onReact, onReply, onTogglePin, onMakeTask, onDelete, onCopy, onStartEdit,
}) {
    const tx = (en, es) => isEs ? es : en;
    const pinnable = canPinMessages(chat, viewer, isAdmin, isManager);
    const taskable = canConvertToTask(viewer, isAdmin, isManager);
    const canOwn = canDeleteOwnMessage(message, viewer);
    const canAny = canDeleteAnyMessage(chat, viewer, isAdmin, isManager);
    const deletable = canOwn || canAny;
    const editable = canEditMessage(message, viewer);
    // Reply is available on any non-deleted message — even your own.
    // Quoting your own message threading-style is legitimate ("see my
    // earlier point about X").
    const replyable = !message.deleted && message.type !== 'system' && message.type !== 'system_event';
    return (
        // 2026-06-25 — render through ModalPortal (escapes to <body>). The old
        // `absolute -top-2 translate-y-[-100%]` opened the menu ABOVE the bubble,
        // where it got clipped by the scroll container AND by the bubble's
        // `content-visibility:auto` (contain:paint) wrapper → "too high, can't
        // scroll to the items." A portaled, viewport-centered panel with its own
        // max-height + scroll is always fully visible + reachable.
        <ModalPortal onBackPress={onClose}>
            <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/30" onClick={onClose}>
                <div
                    className="w-full max-w-md bg-white rounded-t-3xl shadow-2xl border-t border-dd-line overflow-y-auto overscroll-contain animate-fade-in-up"
                    style={{ maxHeight: '75vh', paddingBottom: 'max(0.75rem, env(safe-area-inset-bottom))' }}
                    onClick={(e) => e.stopPropagation()}
                >
                    {/* grab handle — reads as a bottom sheet */}
                    <div className="flex justify-center pt-2 pb-1"><div className="w-10 h-1 rounded-full bg-dd-line" /></div>
                {/* Reaction row */}
                <div className="flex justify-around px-2 py-2 border-b border-dd-line/60 bg-dd-bg/30">
                    {QUICK_REACTIONS.map(e => (
                        <button
                            key={e}
                            onClick={() => { onReact?.(e); onClose(); }}
                            className="w-9 h-9 rounded-full hover:bg-white text-lg flex items-center justify-center transition active:scale-110"
                        >
                            {e}
                        </button>
                    ))}
                </div>
                {/* Actions */}
                <div className="flex flex-col">
                    {replyable && (
                        <button onClick={() => { onReply?.(); onClose(); }} className="flex items-center gap-2 px-4 py-2.5 hover:bg-dd-bg text-left text-sm">
                            ↩️ {tx('Reply', 'Responder')}
                        </button>
                    )}
                    {editable && onStartEdit && (
                        <button onClick={() => { onStartEdit?.(); onClose(); }} className="flex items-center gap-2 px-4 py-2.5 hover:bg-dd-bg text-left text-sm">
                            ✏️ {tx('Edit', 'Editar')}
                        </button>
                    )}
                    {pinnable && (
                        <button onClick={() => { onTogglePin?.(); onClose(); }} className="flex items-center gap-2 px-4 py-2.5 hover:bg-dd-bg text-left text-sm">
                            📌 {message.pinned ? tx('Unpin message', 'Quitar fijado') : tx('Pin message', 'Fijar mensaje')}
                        </button>
                    )}
                    {taskable && (
                        <button onClick={() => { onMakeTask?.(); onClose(); }} className="flex items-center gap-2 px-4 py-2.5 hover:bg-dd-bg text-left text-sm">
                            📋 {tx('Make this a task', 'Convertir en tarea')}
                        </button>
                    )}
                    {(message.text || '').length > 0 && (
                        <button onClick={() => { onCopy?.(); onClose(); }} className="flex items-center gap-2 px-4 py-2.5 hover:bg-dd-bg text-left text-sm">
                            📋 {tx('Copy text', 'Copiar texto')}
                        </button>
                    )}
                    {deletable && (
                        <button onClick={() => { onDelete?.(); onClose(); }} className="flex items-center gap-2 px-4 py-2.5 hover:bg-red-50 text-left text-sm text-red-700 font-bold">
                            🗑 {tx('Delete', 'Eliminar')}
                        </button>
                    )}
                </div>
                </div>
            </div>
        </ModalPortal>
    );
}

// ── PollCard ─────────────────────────────────────────────────────
// Full-width card renderer for messages of type 'poll'. Lives in its
// own bubble shell (not the white/green default) so the poll looks
// distinct in the thread — easier to scan past, and visually obvious
// that it's interactive.
//
// Two display states:
//   • OPEN — vote buttons; tapping toggles your vote (or single-
//            selects for non-multiSelect polls).
//   • CLOSED — buttons disabled, %s + bars only.
//
// Anonymous polls hide voter names everywhere (counts only). Non-
// anonymous polls show a thin "voted by" line under each option with
// up to 3 names + "+ N more".
//
// onLongPress lets the user open the standard action menu (react,
// reply, pin, delete) — same pattern as AnnouncementCard.
function PollCard({ message, isMine, isEs, staffName, viewer, isAdmin, onVote, onClose, onLongPress }) {
    const tx = (en, es) => isEs ? es : en;
    const poll = message.poll || {};
    const { counts, total } = pollTally(poll);
    const open = isPollOpen(poll);
    const myVotes = useMemo(() => {
        const set = new Set();
        for (const [optId, names] of Object.entries(poll.votes || {})) {
            if (Array.isArray(names) && names.includes(staffName)) set.add(optId);
        }
        return set;
    }, [poll.votes, staffName]);
    const canClose = open && (isAdmin || message.senderName === staffName);

    // Long-press → action menu.
    // Scroll-cancel guard — see the message-bubble long-press above
    // (Andrew 2026-07-10): a finger drag to scroll must not trip the menu.
    const longPressTimer = useRef(null);
    const longPressStart = useRef(null);
    function startLongPress(e) {
        const t = e.touches?.[0];
        longPressStart.current = t ? { x: t.clientX, y: t.clientY } : null;
        longPressTimer.current = setTimeout(() => onLongPress?.(), 400);
    }
    function moveLongPress(e) {
        if (!longPressTimer.current || !longPressStart.current) return;
        const t = e.touches?.[0];
        if (!t) return;
        if (Math.abs(t.clientX - longPressStart.current.x) > 10
            || Math.abs(t.clientY - longPressStart.current.y) > 10) endLongPress();
    }
    function endLongPress() {
        if (longPressTimer.current) { clearTimeout(longPressTimer.current); longPressTimer.current = null; }
    }

    const closesAtMs = poll.closesAt?.toMillis ? poll.closesAt.toMillis()
        : (poll.closesAt?.seconds ? poll.closesAt.seconds * 1000 : 0);
    const closedAtMs = poll.closedAt?.toMillis ? poll.closedAt.toMillis()
        : (poll.closedAt?.seconds ? poll.closedAt.seconds * 1000 : 0);
    const subtitle = open
        ? (closesAtMs
            ? `${tx('Closes', 'Cierra')} ${relativeTime(closesAtMs, isEs)}`
            : tx('Open · multi-select ' + (poll.multiSelect ? 'on' : 'off'),
                 'Abierto · múltiples ' + (poll.multiSelect ? 'sí' : 'no')))
        : tx('Closed', 'Cerrado') + (closedAtMs ? ` · ${relativeTime(closedAtMs, isEs)}` : '');

    return (
        <div
            onTouchStart={startLongPress}
            onTouchMove={moveLongPress}
            onTouchEnd={endLongPress}
            onTouchCancel={endLongPress}
            onContextMenu={(e) => { e.preventDefault(); onLongPress?.(); }}
            className="bg-white border border-dd-line rounded-2xl shadow-sm overflow-hidden"
        >
            {/* Header */}
            <div className="px-3 py-2 border-b border-dd-line/60 bg-dd-sage-50/40 flex items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                    <div className="text-[10px] font-black uppercase tracking-widest text-dd-green-700">
                        📊 {tx('Poll', 'Encuesta')} · {message.senderName}
                    </div>
                    <div className="text-[15px] font-black text-dd-text mt-0.5 leading-snug break-words">
                        {poll.question || tx('Untitled poll', 'Encuesta sin título')}
                    </div>
                    <div className="text-[11px] text-dd-text-2 mt-0.5">
                        {subtitle} · {total} {tx(total === 1 ? 'vote' : 'votes', total === 1 ? 'voto' : 'votos')}
                    </div>
                </div>
                {canClose && (
                    <button
                        onClick={onClose}
                        className="text-[11px] font-bold px-2 py-1 rounded-full bg-white border border-dd-line text-dd-text-2 hover:bg-dd-bg shrink-0"
                        aria-label={tx('Close poll', 'Cerrar encuesta')}
                    >
                        {tx('Close', 'Cerrar')}
                    </button>
                )}
            </div>
            {/* Options */}
            <div className="p-2 space-y-1.5">
                {(poll.options || []).map(opt => {
                    const c = counts[opt.id] || 0;
                    const pct = total > 0 ? Math.round((c / total) * 100) : 0;
                    const youVoted = myVotes.has(opt.id);
                    const voters = Array.isArray(poll.votes?.[opt.id]) ? poll.votes[opt.id] : [];
                    return (
                        <button
                            key={opt.id}
                            disabled={!open}
                            onClick={() => onVote?.(opt.id)}
                            className={`relative w-full text-left rounded-lg border-2 transition active:scale-[0.99] ${youVoted
                                ? 'border-dd-green bg-dd-sage-50'
                                : 'border-dd-line bg-white hover:bg-dd-bg'} ${!open ? 'opacity-90 cursor-default' : ''}`}
                        >
                            {/* Progress fill */}
                            <div
                                className={`absolute inset-y-0 left-0 ${youVoted ? 'bg-dd-green/15' : 'bg-dd-bg'} transition-all`}
                                style={{ width: `${pct}%` }}
                            />
                            {/* Content */}
                            <div className="relative px-3 py-2 flex items-center gap-2">
                                <span className={`w-5 h-5 rounded-full border-2 flex items-center justify-center text-[11px] font-black shrink-0 ${youVoted
                                    ? 'border-dd-green bg-dd-green text-white'
                                    : 'border-dd-line text-dd-text-2'}`}>
                                    {youVoted ? '✓' : ''}
                                </span>
                                <span className="flex-1 min-w-0 text-sm font-bold text-dd-text break-words">{opt.label}</span>
                                <span className="text-[11px] tabular-nums font-bold text-dd-text-2 shrink-0">
                                    {pct}% · {c}
                                </span>
                            </div>
                            {/* Voter list (if not anonymous) */}
                            {!poll.anonymous && voters.length > 0 && (
                                <div className="relative px-3 pb-1.5 -mt-0.5 text-[10.5px] text-dd-text-2 truncate">
                                    {voters.slice(0, 3).map(formatChatName).join(', ')}
                                    {voters.length > 3 && ` +${voters.length - 3}`}
                                </div>
                            )}
                        </button>
                    );
                })}
            </div>
            {!open && (
                <div className="px-3 py-1.5 border-t border-dd-line/60 bg-dd-bg/40 text-[11px] font-bold text-dd-text-2 text-center">
                    🔒 {tx('Voting closed', 'Votación cerrada')}
                </div>
            )}
        </div>
    );
}

// One-line preview for the scheduled-messages banner. Uses the FIRST
// scheduled message's text + its sendAt time. Keeps the banner concise.
// previewScheduledList moved to chatThreadHelpers.js (2026-05-23).

// Bottom-sheet listing pending scheduled messages with a cancel button
// per row. Tapping cancel deletes the scheduled_messages doc; the
// realtime subscription on the parent updates the banner instantly.
function ScheduledListDrawer({ items, isEs, onCancel, onClose }) {
    const tx = (en, es) => isEs ? es : en;
    return (
        <ModalPortal>
        <>
            <div className="fixed inset-0 bg-black/40 z-50" onClick={onClose} />
            <div className="fixed inset-x-0 bottom-0 sm:bottom-auto sm:top-1/2 sm:left-1/2 sm:-translate-x-1/2 sm:-translate-y-1/2 sm:w-[460px] sm:max-w-[92vw] z-50 bg-white shadow-2xl rounded-t-2xl sm:rounded-2xl max-h-[85vh] flex flex-col"
                style={{ paddingBottom: 'env(safe-area-inset-bottom)' }}>
                <header className="px-4 py-3 border-b border-dd-line flex items-center justify-between">
                    <div>
                        <h2 className="text-base font-bold text-dd-text">📅 {tx('Scheduled messages', 'Mensajes programados')}</h2>
                        <p className="text-[11px] text-dd-text-2">
                            {items.length} {tx(items.length === 1 ? 'pending' : 'pending', items.length === 1 ? 'pendiente' : 'pendientes')}
                        </p>
                    </div>
                    <button onClick={onClose}
                        className="w-9 h-9 rounded-lg flex items-center justify-center text-dd-text-2 hover:bg-dd-bg text-lg">×</button>
                </header>
                <div className="flex-1 overflow-y-auto" style={{ overscrollBehavior: 'contain' }}>
                    {items.length === 0 ? (
                        <div className="p-8 text-center text-sm text-dd-text-2">
                            {tx('No scheduled messages.', 'Sin mensajes programados.')}
                        </div>
                    ) : (
                        <ul className="divide-y divide-dd-line">
                            {items.map(it => {
                                const ms = it.sendAt?.toMillis ? it.sendAt.toMillis()
                                    : (it.sendAt?.seconds ? it.sendAt.seconds * 1000 : 0);
                                const when = ms ? new Date(ms).toLocaleString(isEs ? 'es' : 'en', {
                                    weekday: 'short', month: 'short', day: 'numeric',
                                    hour: 'numeric', minute: '2-digit',
                                }) : '';
                                const text = it.payload?.text || '';
                                return (
                                    <li key={it.id} className="px-4 py-3">
                                        <div className="text-[11px] font-bold text-dd-green-700 mb-1">
                                            📅 {when}
                                        </div>
                                        <div className="text-sm text-dd-text whitespace-pre-wrap break-words mb-2">
                                            {text}
                                        </div>
                                        <button
                                            onClick={() => onCancel?.(it.id)}
                                            className="text-[11px] font-bold text-red-700 hover:bg-red-50 px-2 py-1 rounded-full transition"
                                        >
                                            🗑 {tx('Cancel', 'Cancelar')}
                                        </button>
                                    </li>
                                );
                            })}
                        </ul>
                    )}
                </div>
            </div>
        </>
        </ModalPortal>
    );
}

// relativeTime moved to chatThreadHelpers.js (2026-05-23).

// Seen-by bottom sheet — shows who's read this message + when.
// Sender excluded server-side (in getSeenByForMessage). On a DM with
// only the other person listed, this renders "Seen at HH:MM" — on a
// group, a scrollable list of readers, most-recent last.
//
// Manager affordance: a "Nudge" button on each unread row + a
// "Nudge all" header button. Nudging fires a chat_nudge notification
// at the target staff member (forceDeliver=true, bypasses off-shift
// gate — the manager has made an explicit call). Per-row state
// tracks who was just nudged so the button flips to "✓ Nudged" for
// 30 seconds and disables, preventing accidental spam-tapping.
function SeenBySheet({
    seenBy, chat, message, viewer, isAdmin, isManager, isEs,
    onNudge, onNudgeAll, onSmsNudge, staffList, onClose,
}) {
    const tx = (en, es) => (isEs ? es : en);

    // Who can nudge? Manager / app admin / chat co-admin. Staff
    // shouldn't be able to send arbitrary pushes at coworkers.
    // (handleNudge in ChatThread also enforces this server-write
    // side — belt-and-suspenders, since the audit log captures every
    // nudge by actor.)
    const nudgeAllowed = isAdmin || isManager
        || (Array.isArray(chat?.admins) && viewer?.name && chat.admins.includes(viewer.name));

    // Per-row recently-nudged state. After tapping, the row's button
    // flips to "✓ Nudged" + disables for 30s to prevent spam taps.
    // Tracking is a Set in state — single re-render per add/remove.
    const [recentlyNudged, setRecentlyNudged] = useState(() => new Set());
    function markNudged(name) {
        setRecentlyNudged(prev => {
            const next = new Set(prev);
            next.add(name);
            return next;
        });
        setTimeout(() => {
            setRecentlyNudged(prev => {
                if (!prev.has(name)) return prev;
                const next = new Set(prev);
                next.delete(name);
                return next;
            });
        }, 30_000);
    }

    // 2026-09-25 chat review #15 — the row flips to "✓ Nudged" optimistically
    // (instant feedback + blocks a double tap), then UN-marks when the push
    // write actually failed (handleNudge resolves false; notifyStaff returns
    // null on failure — it never throws). handleNudge already toasted.
    function unmarkNudged(names) {
        const drop = new Set(names);
        if (drop.size === 0) return;
        setRecentlyNudged(prev => {
            if (![...drop].some(n => prev.has(n))) return prev;
            const next = new Set(prev);
            drop.forEach(n => next.delete(n));
            return next;
        });
    }
    function nudgeOne(name) {
        if (!nudgeAllowed) return;
        if (recentlyNudged.has(name)) return;
        markNudged(name);
        Promise.resolve(onNudge?.(name))
            .then(ok => { if (ok === false) unmarkNudged([name]); })
            .catch(() => unmarkNudged([name]));
    }
    function nudgeAll(names) {
        names.forEach(markNudged);
        Promise.resolve(onNudgeAll?.(names))
            .then(failed => { if (Array.isArray(failed)) unmarkNudged(failed); })
            .catch(() => unmarkNudged(names));
    }

    // ── SMS escalation ("Text") — manual, admin's own phone ────────
    // 2026-07-08: sends via an sms: URL that opens the tapping
    // admin's own Messages app pre-filled (Twilio A2P was rejected;
    // personal P2P texting needs no registration). Only requirement
    // is a phone on file — opt-in/STOP are Twilio-number concepts and
    // don't apply to a personal text, same posture as the usage
    // panel's manual link and onboarding invites.
    const staffByName = useMemo(() => {
        const m = new Map();
        (Array.isArray(staffList) ? staffList : []).forEach(s => {
            if (s?.name) m.set(s.name, s);
        });
        return m;
    }, [staffList]);

    const [recentlyTexted, setRecentlyTexted] = useState(() => new Set());
    function markTexted(name) {
        setRecentlyTexted(prev => {
            const next = new Set(prev);
            next.add(name);
            return next;
        });
        setTimeout(() => {
            setRecentlyTexted(prev => {
                if (!prev.has(name)) return prev;
                const next = new Set(prev);
                next.delete(name);
                return next;
            });
        }, 60_000);
    }

    // SMS is ADMIN-only (Andrew 2026-07-07: "only admin can sent sms")
    // — narrower than nudgeAllowed, which also covers managers and
    // chat co-admins. The text goes from the tapping admin's own
    // phone (sms: URL); pushes are free and stay open to managers.
    const smsAllowed = !!isAdmin;

    // Andrew 2026-07-08: "we can have toggles to if we want to send
    // sms so most time we can just notify them through notifications
    // and when that doesnt work we can then send sms." SMS buttons
    // are HIDDEN by default — the sheet opens showing only the free
    // push Nudge. Flipping the 💬 SMS chip in the header reveals the
    // per-row Text links for the escalation case. Resets per open.
    const [showSms, setShowSms] = useState(false);

    function textOne(name) {
        if (!smsAllowed) return;
        if (recentlyTexted.has(name)) return;
        onSmsNudge?.(name);
        markTexted(name);
    }

    const fmtTime = (ms) => {
        if (!ms) return '';
        const d = new Date(ms);
        const today = new Date();
        const sameDay = d.toDateString() === today.toDateString();
        if (sameDay) return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
        const yest = new Date(today.getTime() - 86400_000);
        if (d.toDateString() === yest.toDateString()) {
            return tx('Yesterday', 'Ayer') + ' ' + d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
        }
        return d.toLocaleDateString(isEs ? 'es' : 'en', { month: 'short', day: 'numeric' }) + ' ' +
               d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    };
    const members = Array.isArray(chat.members) ? chat.members : [];
    const senderName = message.senderName;
    // Compute "not yet seen" — members who exist but haven't read past
    // this message's timestamp. Excluded: sender (implicit read) and
    // anyone already in `seenBy`.
    const seenNames = new Set(seenBy.map(r => r.name));
    // 2026-07-21 (chat audit, bug #4) — exclude the viewing manager themselves.
    // Their own read-marker is debounced, so they often appear in their own
    // "not yet seen" list → inflated header count + wrong "Nudge N" total
    // (handleNudge already no-ops self, so the toast over-counted).
    const notSeen = members.filter(n => n !== senderName && n !== viewer?.name && !seenNames.has(n));

    // "Nudge all" target list — everyone in not-yet-seen that we
    // haven't already nudged in the last 30s. The button is hidden
    // when this list is empty (nothing left to nudge).
    const nudgeAllTargets = notSeen.filter(n => !recentlyNudged.has(n));

    return (
        <ModalPortal>
        <>
            <div className="fixed inset-0 bg-black/40 z-50" onClick={onClose} />
            <div className="fixed inset-x-0 bottom-0 sm:bottom-auto sm:top-1/2 sm:left-1/2 sm:-translate-x-1/2 sm:-translate-y-1/2 sm:w-[460px] sm:max-w-[92vw] z-50 bg-white shadow-2xl rounded-t-2xl sm:rounded-2xl max-h-[80vh] flex flex-col"
                style={{ paddingBottom: 'env(safe-area-inset-bottom)' }}>
                <header className="px-4 py-3 border-b border-dd-line flex items-start justify-between gap-2">
                    <div className="flex-1 min-w-0">
                        <h2 className="text-base font-bold text-dd-text">
                            {tx('Seen by', 'Visto por')}
                        </h2>
                        <p className="text-[11px] text-dd-text-2">
                            {seenBy.length} {tx('read', 'leído(s)')}
                            {notSeen.length > 0 && ` · ${notSeen.length} ${tx('not yet', 'pendiente(s)')}`}
                        </p>
                    </div>
                    {/* Nudge-all button — visible to managers only when
                        there's at least one un-nudged unread person.
                        Sends a fresh chat_nudge push at every name in
                        the unread list with a 30s recently-nudged
                        cooldown per name to prevent spam. */}
                    {nudgeAllowed && nudgeAllTargets.length > 0 && (
                        <button
                            onClick={() => nudgeAll(nudgeAllTargets)}
                            className="px-2.5 py-1.5 rounded-full bg-dd-green text-white text-[11px] font-black shadow-sm hover:bg-dd-green-700 active:scale-95 transition shrink-0"
                            title={tx('Send a reminder push to everyone who hasn\'t read this',
                                       'Enviar recordatorio a quienes no han leído')}
                        >
                            ⏰ {tx(`Nudge ${nudgeAllTargets.length}`, `Recordar ${nudgeAllTargets.length}`)}
                        </button>
                    )}
                    {/* SMS mode toggle — admin-only. OFF by default so
                        the everyday flow is push-only; flip it when
                        pushes aren't landing and you want to text from
                        your own phone. */}
                    {smsAllowed && notSeen.length > 0 && (
                        <button
                            onClick={() => setShowSms(v => !v)}
                            aria-pressed={showSms}
                            className={`px-2.5 py-1.5 rounded-full text-[11px] font-black shadow-sm active:scale-95 transition shrink-0 ${showSms
                                ? 'bg-blue-600 text-white'
                                : 'bg-dd-bg text-dd-text-2 border border-dd-line hover:bg-blue-50'}`}
                            title={tx('Show Text buttons — texts send from YOUR phone via your Messages app',
                                      'Mostrar botones de SMS — se envían desde TU teléfono')}
                        >
                            💬 {tx('SMS', 'SMS')}
                        </button>
                    )}
                    <button onClick={onClose}
                        className="w-9 h-9 rounded-lg flex items-center justify-center text-dd-text-2 hover:bg-dd-bg active:scale-95 text-lg transition shrink-0"
                        aria-label={tx('Close', 'Cerrar')}>
                        ×
                    </button>
                </header>
                <div className="flex-1 overflow-y-auto"
                    style={{ overscrollBehavior: 'contain', touchAction: 'pan-y' }}>
                    {seenBy.length === 0 && notSeen.length === 0 ? (
                        <div className="py-8 px-4 text-center text-sm text-dd-text-2">
                            {tx('Nobody to track yet.', 'Aún no hay nadie.')}
                        </div>
                    ) : (
                        <ul className="divide-y divide-dd-line">
                            {seenBy.map((r) => (
                                <li key={r.name} className="px-4 py-2.5 flex items-center gap-3">
                                    <span className="inline-flex items-center justify-center w-8 h-8 rounded-full bg-dd-green text-white text-[11px] font-black shrink-0">
                                        {(r.name || '?').split(' ').map(p => p[0]).slice(0, 2).join('').toUpperCase()}
                                    </span>
                                    <div className="flex-1 min-w-0">
                                        <div className="text-sm font-bold text-dd-text truncate">{r.name}</div>
                                        <div className="text-[11px] text-dd-text-2">{fmtTime(r.readAtMs)}</div>
                                    </div>
                                    <span className="text-dd-green text-base">✓</span>
                                </li>
                            ))}
                            {notSeen.length > 0 && (
                                <li className="px-4 py-2 text-[10px] font-bold uppercase tracking-widest text-dd-text-2 bg-dd-bg">
                                    {tx('Not yet seen', 'Aún no visto')}
                                </li>
                            )}
                            {notSeen.map((name) => {
                                const wasNudged = recentlyNudged.has(name);
                                const wasTexted = recentlyTexted.has(name);
                                return (
                                    <li key={`ns-${name}`} className="px-4 py-2.5 flex items-center gap-3">
                                        <span className="inline-flex items-center justify-center w-8 h-8 rounded-full bg-dd-bg text-dd-text-2 text-[11px] font-black shrink-0 border border-dd-line">
                                            {(name || '?').split(' ').map(p => p[0]).slice(0, 2).join('').toUpperCase()}
                                        </span>
                                        <div className="flex-1 min-w-0">
                                            <div className="text-sm font-bold text-dd-text truncate">{name}</div>
                                            <div className="text-[11px] text-dd-text-2">
                                                {wasTexted
                                                    ? tx('Text sent just now', 'SMS enviado ahora')
                                                    : wasNudged
                                                        ? tx('Nudged just now', 'Recordado ahora')
                                                        : tx('Not yet', 'Pendiente')}
                                            </div>
                                        </div>
                                        {nudgeAllowed && (
                                            <button
                                                onClick={() => nudgeOne(name)}
                                                disabled={wasNudged}
                                                className={`shrink-0 px-2.5 py-1 rounded-full text-[11px] font-bold transition ${wasNudged
                                                    ? 'bg-dd-sage-50 text-dd-green-700 cursor-default'
                                                    : 'bg-dd-bg text-dd-text-2 border border-dd-line hover:bg-dd-green hover:text-white hover:border-dd-green active:scale-95'}`}
                                                title={tx('Send a reminder push to this person',
                                                          'Enviar un recordatorio a esta persona')}
                                            >
                                                {wasNudged ? '✓ ' + tx('Nudged', 'Recordado') : '⏰ ' + tx('Nudge', 'Recordar')}
                                            </button>
                                        )}
                                        {/* SMS escalation — ADMIN-only, staff with a
                                            phone on file. Opens the tapping admin's
                                            OWN Messages app pre-filled (sms: URL) in
                                            the recipient's language; the admin
                                            reviews and hits Send from their phone.
                                            Tap is recorded in the audit log. */}
                                        {smsAllowed && showSms && (() => {
                                            const target = staffByName.get(name);
                                            // No phone on file → say so instead of
                                            // rendering nothing. Without this the
                                            // SMS toggle looked completely dead when
                                            // the unread staff had no numbers
                                            // (Andrew 2026-07-09: "when i press it
                                            // it does nothing"). Numbers get added
                                            // in Admin → Staff Usage / staff editor.
                                            if (!target?.phoneE164) {
                                                return (
                                                    <span className="shrink-0 px-2.5 py-1 rounded-full text-[11px] font-bold bg-dd-bg text-dd-text-2/50 border border-dd-line"
                                                        title={tx('No phone number on file — add one in Admin → Staff Usage',
                                                                  'Sin número de teléfono — agrégalo en Admin → Uso del personal')}>
                                                        {tx('No #', 'Sin #')}
                                                    </span>
                                                );
                                            }
                                            const chatLabel = chat?.type === 'dm'
                                                ? (viewer?.name || 'DD Mau')
                                                : (chat?.name || null);
                                            const { url: smsUrl } = composeChatNudgeSmsUrl(target, chatLabel);
                                            if (!smsUrl) return null;
                                            return (
                                                <a
                                                    href={smsUrl}
                                                    onClick={(e) => {
                                                        textOne(name);
                                                        // Native WKWebView: drive the sms:
                                                        // launch explicitly via location.href
                                                        // — anchor default navigation from
                                                        // inside a portal'd sheet proved
                                                        // unreliable on the iOS app (Andrew
                                                        // 2026-07-09). Same OS delegate path;
                                                        // preventDefault avoids a double-fire.
                                                        // Web keeps plain anchor behavior.
                                                        try {
                                                            if (window?.Capacitor?.isNativePlatform?.()) {
                                                                e.preventDefault();
                                                                window.location.href = smsUrl;
                                                            }
                                                        } catch {}
                                                    }}
                                                    className={`shrink-0 px-2.5 py-1 rounded-full text-[11px] font-bold transition ${wasTexted
                                                        ? 'bg-dd-sage-50 text-dd-green-700'
                                                        : 'bg-dd-bg text-dd-text-2 border border-dd-line hover:bg-blue-600 hover:text-white hover:border-blue-600 active:scale-95'}`}
                                                    title={tx('Opens your Messages app pre-filled — you review and send the text from your phone',
                                                              'Abre tu app de Mensajes con el texto listo — revisas y envías desde tu teléfono')}
                                                >
                                                    {wasTexted ? '✓ ' + tx('Texted', 'SMS ✓') : '💬 ' + tx('Text', 'SMS')}
                                                </a>
                                            );
                                        })()}
                                    </li>
                                );
                            })}
                        </ul>
                    )}
                </div>
            </div>
        </>
        </ModalPortal>
    );
}

// groupByDate moved to chatThreadHelpers.js (2026-05-23).

// AttachMenuItem — one row in the floating bubble popup. Andrew
// 2026-05-27: match the Zenzap / iMessage popup style — icon on the
// left, label on the right, full-width tap target, subtle hover.
// Three optional tones:
//   • default — neutral light-on-dark
//   • danger  — red (used for the 86/post-out-of-stock action)
//   • purple  — used for the AI grammar-fix action
// `active` highlights the row when the corresponding feature is
// already toggled (emoji picker). `loading` shows a small spinner in
// place of the icon (grammar-fix is the in-flight case).
// 2026-05-27 — redesigned for the Apple-glass attach menu.
// Each item: icon disc on left (sage/danger/purple-tinted by `tone`),
// label on right with HIG body-md type. Selected state (`active`)
// fills the row with a sage wash. Loading swaps the glyph for a
// small spinner inside the same disc.
function AttachMenuItem({ Icon, label, onClick, disabled, active, loading, tone }) {
    // Icon-disc tint per tone — matches the page-header iconTint
    // palette so the family reads as cohesive across the app.
    const discClasses = tone === 'danger'
        ? 'bg-red-50 text-red-700'
        : tone === 'purple'
        ? 'bg-purple-50 text-purple-700'
        : 'bg-dd-sage-50 text-dd-green-700';
    // Row chrome — active state gets a soft sage wash so the user
    // sees which option is currently engaged (e.g. emoji picker on).
    const rowClasses = active
        ? 'bg-dd-sage-50/70 text-dd-text'
        : 'text-dd-text hover:bg-white/70 active:bg-white/85';
    return (
        <button
            type="button"
            role="menuitem"
            onClick={onClick}
            disabled={disabled}
            className={`w-full flex items-center gap-3 px-2 py-2 rounded-glass-md text-left text-body-md font-medium transition-colors duration-glass-fast ease-glass-out disabled:opacity-40 disabled:cursor-not-allowed ${rowClasses}`}
        >
            <span className={`shrink-0 w-9 h-9 rounded-lg flex items-center justify-center ${discClasses}`}>
                {loading
                    ? <span className="inline-block w-4 h-4 border-2 border-current border-t-transparent rounded-full animate-spin" aria-hidden="true" />
                    : (Icon ? <Icon size={18} strokeWidth={2.25} aria-hidden="true" /> : null)}
            </span>
            <span className="flex-1 truncate">{label}</span>
        </button>
    );
}
