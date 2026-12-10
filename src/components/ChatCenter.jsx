// ChatCenter — top-level chat tab.
//
// Two-pane layout:
//   ┌──────────────┬──────────────────────────┐
//   │ Chat list    │ Active chat thread       │
//   │ (~320px)     │ (flex-1)                 │
//   │  - search    │  - header (name, gear)   │
//   │  - + new     │  - messages              │
//   │  - channels  │  - input bar             │
//   │  - DMs/grps  │                          │
//   └──────────────┴──────────────────────────┘
//
// Mobile collapses to a single-pane SPA: list view ↔ thread view, with
// a back arrow to return.
//
// Subscribes to /chats where members contains-any [viewerName]. That
// includes channels (where members is recomputed each time staffList
// changes), DMs, and groups.
//
// Auto-channel sync runs on mount + on staffList change: it upserts
// the three /chats/channel_{key} docs so they always exist with
// up-to-date membership. Cheap (3 writes + only when membership drifts).

import { useState, useEffect, useMemo, useRef, useCallback, memo, lazy, Suspense, useDeferredValue } from 'react';
import { db } from '../firebase';
import {
    collection, doc, query, where, onSnapshot,
    serverTimestamp, orderBy, limit, deleteField, arrayUnion,
    addDoc as _fsAddDoc,
    setDoc as _fsSetDoc,
    updateDoc as _fsUpdateDoc,
    getDoc as _fsGetDoc,
    getDocs as _fsGetDocs,
    getDocsFromServer as _fsGetDocsFromServer,
    getDocFromServer as _fsGetDocFromServer,
} from 'firebase/firestore';
// 2026-08-11 (chat forensics C1) — shadow-the-primitives watchdog coverage,
// same pattern as ChatThread.jsx / Schedule.jsx / AdminPanel.jsx. Chat had
// zero coverage against the wedged-transport disease. writeBatch commits
// are wrapped per-site below (the batch object itself is inert until
// .commit()).
import { watchdogWrite, watchdogRead } from '../data/firestoreRevive';
const addDoc = (...a) => watchdogWrite(_fsAddDoc(...a));
const setDoc = (...a) => watchdogWrite(_fsSetDoc(...a));
const updateDoc = (...a) => watchdogWrite(_fsUpdateDoc(...a));
const getDoc = (...a) => watchdogRead(_fsGetDoc(...a));
const getDocs = (...a) => watchdogRead(_fsGetDocs(...a));
import {
    AUTO_CHANNELS, channelDocId, channelMembersFor, dmDocId,
    tierOf, canEditChat, previewOf, isChatUnread, formatChatTime,
    matchesAudienceFilter, audienceMembersFor, AUDIENCE_AUTO_KEYS, audienceAutoLabel,
} from '../data/chat';
import { canPostAnnouncements, canDeleteChat } from '../data/chatPermissions';
import { findLiveDmId } from '../data/chatDm';
import { consumePendingChatOpen } from '../data/chatDeepLink';
import { isAdminId } from '../data/staff';
// 2026-05-27 — breadcrumb every chat-open + chat-back so the Sentry
// timeline panel shows what the user did before any chat-related
// error. Tiny, in-memory ring buffer; attached to the next error_logs
// row and to every Sentry event. See src/data/logger.js for the ring.
import { breadcrumb } from '../data/logger';
import { ChatAvatar, chatDisplayName } from './ChatShared';
import { chatDocEqual, chatDocEqualExceptOwnTyping } from './chatThreadHelpers';
import { recordAudit } from '../data/audit';
import { toast } from '../toast';
import ModalPortal from './ModalPortal';
// 2026-06-02 — Capacitor status-bar bridge. The chat surface is the
// only DARK page in the app, so the iOS status bar needs LIGHT icons
// while chat is mounted (and we flip back to DARK icons on unmount
// so home/schedule/ops keep dark text on the light background).
// pushBackHandler wires the Android hardware-back gesture into the
// chat's "leave thread / leave chat" flow — see the back-handler
// useEffect below.
import { setStatusBarStyle, pushBackHandler } from '../capacitor-bridge';
import { setOpenChatId } from '../data/openChat';

// Lazy children. Andrew 2026-05-23: use the explicit `.then(m =>
// ({ default: m.default }))` form instead of bare `lazy(() =>
// import(...))`. The bare form is what Safari was TDZ-erroring on
// ("Cannot access 'C' before initialization") — Vite was bundling it
// as `import('./X.js').then(t => t.C)` where `C` is a generated
// namespace-wrapper export. Some interaction with ChatThread's
// chunk (which ALSO re-exports TranslatableText as `T`, so the chunk
// has two namespace-wrapper exports `C` and `T`) made Safari throw
// TDZ on the `C` access when the lazy fired. App.jsx already uses
// the explicit `.then(m => ({default: m.default}))` form for every
// other route and none of those crash — adopting it here forces Vite
// to access `m.default` directly, sidestepping the wrapper entirely.
// Don't revert to the bare form without re-running the Safari crash
// repro.
const ChatThread = lazy(() => import('./ChatThread').then(m => ({ default: m.default })));
const ChatSettingsModal = lazy(() => import('./ChatSettingsModal').then(m => ({ default: m.default })));
const ChatAnnouncementComposer = lazy(() => import('./ChatAnnouncementComposer').then(m => ({ default: m.default })));
// 2026-08-18 — assign a training module (with due date) from the chat "+"
// menu; sends one 📚 DM per person. Same audience as Announcement.
const TrainingAssignForm = lazy(() => import('./TrainingAssignForm'));
// (2026-09-25 — ChatCoverageRequestModal's lazy import + state + render were
// removed: nothing could open it since the M7 menu-row removal. The file
// stays; coverage lives in the Schedule tab.)
const ChatPhotoIssueModal = lazy(() => import('./ChatPhotoIssueModal').then(m => ({ default: m.default })));
const ChatSearchPanel = lazy(() => import('./ChatSearchPanel').then(m => ({ default: m.default })));
const ChatNotifSettings = lazy(() => import('./ChatNotifSettings').then(m => ({ default: m.default })));

// ── Chat-list warm cache (2026-08-13, Andrew: "chat pages are still
// taking a long time to load but not always") ────────────────────────
// The list renders a spinner until the FIRST chats snapshot arrives.
// Usually that's instant (Firestore serves IndexedDB cache), but after
// iOS backgrounds the app the stream can take 6-15s to re-establish —
// the intermittent "long time to load." Same medicine ChatThread's
// _msgCache applies to messages: mirror the last list to localStorage
// (slimmed to exactly what a list row renders) and PAINT IT SYNCHRONOUSLY
// on mount; the live snapshot replaces it the moment it lands. The
// loading/error screens already yield to a non-empty list, so a warm
// device never sees the spinner or the Retry screen again.
// Timestamps serialize as {seconds} — every consumer (isChatUnread,
// formatChatTime, the sort) reads `.toMillis?.() ?? .seconds*1000`.
const CHAT_LIST_CACHE_MAX_AGE_MS = 7 * 86_400_000;
const chatListCacheKey = (name) => `ddmau:chatListCache:${name}`;
const _slimTs = (ts) => {
    const ms = ts?.toMillis ? ts.toMillis() : (ts?.seconds ? ts.seconds * 1000 : 0);
    return ms ? { seconds: Math.floor(ms / 1000) } : null;
};
function saveChatListCache(staffName, list) {
    try {
        const slim = list.slice(0, 100).map((c) => ({
            id: c.id,
            type: c.type || 'group',
            name: c.name || '',
            kind: c.kind || null,
            // 2026-09-25 chat review #19 — the avatar renders the group /
            // channel emoji; without it every cached group row painted the
            // 👥 fallback and flickered to its real emoji on the live list.
            ...(c.emoji ? { emoji: String(c.emoji) } : {}),
            // members only for DMs (display name + avatar need the other
            // person); channel member arrays would bloat the cache.
            ...(c.type === 'dm' ? { members: c.members || [] } : {}),
            lastMessage: c.lastMessage ? {
                text: String(c.lastMessage.text || '').slice(0, 140),
                sender: c.lastMessage.sender || '',
                type: c.lastMessage.type || 'text',
                ts: _slimTs(c.lastMessage.ts),
                // 2026-09-23 (M5) — deleted-newest-message preview.
                ...(c.lastMessage.deleted ? { deleted: true } : {}),
            } : null,
            lastActivityAt: _slimTs(c.lastActivityAt),
            createdAt: _slimTs(c.createdAt),
            // Only the viewer's own read marker — that's all unread badges need.
            lastReadByName: { [staffName]: _slimTs(c.lastReadByName?.[staffName]) },
        }));
        localStorage.setItem(chatListCacheKey(staffName), JSON.stringify({ at: Date.now(), chats: slim }));
    } catch { /* quota/private mode — cache is best-effort */ }
}
function loadChatListCache(staffName) {
    try {
        const raw = localStorage.getItem(chatListCacheKey(staffName));
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        if (!parsed || !Array.isArray(parsed.chats)) return [];
        if (Date.now() - (parsed.at || 0) > CHAT_LIST_CACHE_MAX_AGE_MS) return [];
        // 2026-09-23 chat audit C1 — TAG every warm-cache row. They are slim
        // (no members for groups, no admins / editTier / createdBy /
        // readOnly / autoAudience …), fine for painting a list row but NOT
        // for any gate or write: the leave/save paths computed whole-array
        // members/admins from them and canEditChat granted edit rights on
        // the missing editTier. activeChat refuses a _cached row, so the
        // thread + settings only ever see the live doc.
        return parsed.chats
            .filter(c => c && c.id)
            .map(c => ({ ...c, _cached: true }));
    } catch { return []; }
}

export default function ChatCenter({
    language = 'en',
    staffName = '',
    staffList = [],
    // App's "roster loaded from Firestore" flag. Until it's true, staffList is
    // the built-in default list (former staff included) — never sync from it.
    rosterReady = false,
    setStaffList,
    isAdmin = false,
    isManager = false,
    storeLocation = 'webster',
}) {
    const isEs = language === 'es';
    const tx = (en, es) => (isEs ? es : en);

    const viewer = useMemo(
        () => (staffList || []).find(s => s.name === staffName) || null,
        [staffList, staffName]
    );
    const viewerTier = useMemo(
        () => tierOf(viewer, isAdmin),
        [viewer, isAdmin]
    );

    // ── Native status-bar style flip ─────────────────────────────
    // 2026-06-02 — Chat is the only dark surface in the app. The
    // iOS status bar starts in DARK style (dark icons on light bg)
    // for home/schedule/ops; mounting chat flips it to LIGHT (light
    // icons on dark bg) so the status bar text is readable against
    // the chat's near-black background. Unmount flips back.
    //
    // setStatusBarStyle() is a no-op on the web build (the bridge
    // guards on Capacitor.isNativePlatform()), so this useEffect is
    // safe to run unconditionally — no extra isNative branch needed
    // in the component itself.
    useEffect(() => {
        setStatusBarStyle('light');
        return () => { setStatusBarStyle('dark'); };
    }, []);

    // 2026-07-21 (chat audit) — prefetch the (large, lazy) ChatThread chunk
    // while the list is idle, so tapping a chat doesn't block on the download
    // + parse. Biggest win on the first open of a session and right after an
    // OTA/deploy when the cache is cold. Fire-and-forget; ignore failures.
    useEffect(() => {
        const warm = () => { import('./ChatThread').catch(() => {}); };
        const id = (typeof window !== 'undefined' && window.requestIdleCallback)
            ? window.requestIdleCallback(warm, { timeout: 2500 })
            : setTimeout(warm, 800);
        return () => {
            try {
                if (typeof window !== 'undefined' && window.cancelIdleCallback) window.cancelIdleCallback(id);
                else clearTimeout(id);
            } catch { /* ignore */ }
        };
    }, []);

    // ── Native hardware-back integration (stub) ──────────────────
    // 2026-06-02 — When ChatCenter mounts, push a handler onto the
    // shared back-stack so the Android hardware back button can
    // navigate within chat (leave open thread → leave chat list).
    // The handler is popped on unmount via the returned cleanup.
    //
    // This wire-up is the canonical example for modals: any modal
    // (ModalPortal, ChatSettingsModal, etc.) can do the same thing
    // to participate in the back-stack — push on mount, return the
    // popper from the useEffect cleanup, and the bridge will route
    // the back gesture LIFO without any DOM event plumbing.
    //
    // Example for a modal:
    //   useEffect(() => pushBackHandler(() => onClose()), []);
    //
    // The exact "leave thread vs. leave chat list" decision lives
    // in the component that owns the `activeChatId` state. The stub
    // below is intentionally minimal — wire it up to the real
    // setActiveChatId / setMobileView setters when the back-stack
    // refactor lands.
    // useEffect(() => {
    //     const pop = pushBackHandler(() => {
    //         if (activeChatId) { setActiveChatId(null); return; }
    //         // No thread open — let the next handler (or the
    //         // bridge's default "navigate to home") take over.
    //         pop();
    //     });
    //     return pop;
    // }, [activeChatId]);

    // ── Chat list ─────────────────────────────────────────────────
    // Two queries: members array-contains me (groups + DMs the user is
    // in) UNION channels which the auto-sync below keeps me in. Single
    // listener per query; result lists are merged + deduped by id.
    // Warm-paint from the localStorage mirror (see saveChatListCache above)
    // so re-opening chat NEVER waits on the first snapshot. The live
    // subscription below replaces this within its first tick.
    const [chats, setChats] = useState(() => loadChatListCache(staffName));
    // 2026-05-27 — load/error UX state. Andrew: "about half the time
    // the separate chats do not load the first time." Root cause of
    // the chat LIST half of that bug: the onSnapshot error handler was
    // a silent console.warn. A transient permission-denied / network
    // error killed the subscription and left the user with an empty
    // chat list with no indication anything went wrong. Now we surface
    // load state + error state so the user can retry without a refresh.
    const [chatsLoading, setChatsLoading] = useState(true);
    const [chatsError, setChatsError] = useState(null);
    const [chatsSubGen, setChatsSubGen] = useState(0);
    // 2026-05-28 audit fix (Audit #1): one-way staffListReady gate.
    // Before this, the chats query fired as soon as `staffName` was
    // restored from sessionStorage — even if the live `/config/staff`
    // snapshot hadn't landed yet. On weak Wi-Fi that gap can run
    // 1–3s. If the staff member was renamed/deactivated since their
    // last session, the query ran with a stale identity and returned
    // empty, presenting as "my chats didn't load." Waiting on a
    // non-empty staffList ensures the chats query runs only after
    // the roster is confirmed.
    //
    // staffListReady is intentionally a one-way edge (length > 0)
    // included in the dep array, NOT staffList itself. Tracking the
    // full array would cause re-subscription on every roster snapshot
    // (~once per minute of normal admin activity), creating WebSocket
    // churn for no benefit. We only need to re-fire when the gate
    // flips false → true.
    const staffListReady = Array.isArray(staffList) && staffList.length > 0;
    // 2026-07-27 audit C4 — previous chat objects by id. The snapshot
    // handler used to rebuild EVERY chat object fresh per fan-out, so a
    // typing heartbeat in ANY chat re-rendered all ~100 memoized
    // ChatListItem rows. Reusing the prior reference when the doc is
    // value-equal (chatDocEqual, Timestamp-aware) lets unchanged rows
    // bail in React.memo. Same trick as the activeChat stabilization below.
    const chatObjsRef = useRef(new Map());
    // Debounce timer for the localStorage chat-list mirror (see below).
    const cacheWriteTimerRef = useRef(null);
    useEffect(() => {
        if (!staffName) return;
        if (!staffListReady) return;
        // Firestore can't do "array-contains-any with OR another filter"
        // in one query, but we don't need it — channels are kept in the
        // members array by the sync logic below. So one query covers it.
        // Audit 2026-05-22 fix: cap at 100 chats. Was unbounded.
        // The ideal would be orderBy(lastActivityAt desc) + limit(100)
        // 2026-05-24 audit fix: previously `limit(100)` alone — meant
        // Firestore returned WHATEVER 100 chats the query plan picked,
        // NOT the most-recent 100. A user in 105+ chats would silently
        // miss 5 with no UI indication. Now adds `orderBy(lastActivityAt, desc)`
        // so the cap consistently keeps the freshest chats. Composite
        // index defined in firestore.indexes.json (members + lastActivityAt).
        setChatsLoading(true);
        setChatsError(null);
        const timeoutId = setTimeout(() => {
            // 2026-06-14 — bumped 6s → 15s. Andrew: "sometimes when I go
            // into the chat it loads then says retry." On iOS WKWebView the
            // Firestore stream goes stale after the app is backgrounded, so
            // the first snapshot on reopen can take >6s while the SDK
            // re-establishes its connection — the old 6s floor tripped the
            // Retry UI even though the data was about to arrive. 15s gives
            // the cold/stale connection room; the visibilitychange auto-retry
            // below covers the genuinely-dead-stream case without a tap.
            setChatsError((prev) => prev || 'timeout');
            setChatsLoading(false);
        }, 15000);
        const q = query(
            collection(db, 'chats'),
            where('members', 'array-contains', staffName),
            orderBy('lastActivityAt', 'desc'),
            limit(100),
        );
        // 2026-12-09 — the chat list had the same stale-cache hole the
        // thread had (Myia): the phone's cached copy paints first and clears
        // the timeout, and on a stale connection the server never answers —
        // yesterday's order, no unread dots, a new DM missing, and no error.
        // Track server confirmation; if it doesn't come within 3s (again at
        // 12s) or after the app returns to the foreground, read the list
        // straight from the server.
        let alive = true;
        let gotFirst = false;
        let serverConfirmed = false;
        let serverEmits = 0;
        let refreshBusy = false;
        const apply = (snap) => {
            const list = [];
            // 2026-07-27 audit C4 — keep the previous object reference for
            // docs whose data didn't actually change (see chatObjsRef above).
            const prevById = chatObjsRef.current;
            const nextById = new Map();
            snap.forEach(d => {
                // 2026-09-25 chat review #9 — 'estimate': this device's own
                // pending serverTimestamp writes (the thread's read marker)
                // read as a local time estimate instead of NULL, so opening
                // an already-read chat no longer flashes it unread (and
                // re-sorts it to the top) until the server ack.
                const fresh = { id: d.id, ...d.data({ serverTimestamps: 'estimate' }) };
                const prev = prevById.get(d.id);
                const chatObj = (prev && chatDocEqual(prev, fresh)) ? prev : fresh;
                nextById.set(d.id, chatObj);
                list.push(chatObj);
            });
            chatObjsRef.current = nextById;
            // Sort: unread first (within unread, newest first),
            // then read by lastActivityAt desc.
            const ms = (ts) => ts?.toMillis ? ts.toMillis()
                : (ts?.seconds ? ts.seconds * 1000 : 0);
            list.sort((a, b) => {
                const ua = isChatUnread(a, staffName) ? 1 : 0;
                const ub = isChatUnread(b, staffName) ? 1 : 0;
                if (ua !== ub) return ub - ua;
                // 2026-07-26 audit — fall back to createdAt so a doc missing
                // lastActivityAt sorts by its age instead of pinning to an
                // arbitrary spot (ms() returns 0 for missing).
                return (ms(b.lastActivityAt) || ms(b.createdAt))
                     - (ms(a.lastActivityAt) || ms(a.createdAt));
            });
            setChats(list);
            setChatsLoading(false);
            setChatsError(null);
            // Keep the warm-paint mirror fresh (best-effort, ~20KB).
            // 2026-08-25: debounced 3s trailing — this handler fires on
            // every typing heartbeat (~2s) in ANY of ~100 chats, and the
            // synchronous stringify+setItem on each fan-out was a steady
            // main-thread tax. The mirror only needs to be *eventually*
            // fresh (it seeds the next cold open).
            clearTimeout(cacheWriteTimerRef.current);
            cacheWriteTimerRef.current = setTimeout(() => saveChatListCache(staffName, list), 3000);
        };
        const unsub = onSnapshot(q, { includeMetadataChanges: true }, (snap) => {
            if (!alive) return;
            clearTimeout(timeoutId);
            const fromServer = !snap.metadata.fromCache;
            if (fromServer) { serverEmits += 1; serverConfirmed = true; }
            // Metadata-only emits (cache→server confirm, pending-write acks)
            // change no chat — skip the rebuild.
            if (gotFirst && snap.docChanges().length === 0) return;
            gotFirst = true;
            apply(snap);
        }, (err) => {
            if (!alive) return;
            clearTimeout(timeoutId);
            console.warn('chats snapshot failed:', err);
            setChatsError(err?.code || err?.message || 'load-failed');
            setChatsLoading(false);
        });
        const serverRefresh = async (onlyIfUnconfirmed) => {
            if (!alive || refreshBusy) return;
            if (onlyIfUnconfirmed && serverConfirmed) return;
            refreshBusy = true;
            const emitsAtStart = serverEmits;
            try {
                const snap = await watchdogRead(_fsGetDocsFromServer(q));
                if (!alive || serverEmits !== emitsAtStart) return;   // the live listener is newer
                if (onlyIfUnconfirmed && serverConfirmed) return;
                serverConfirmed = true;
                clearTimeout(timeoutId);
                apply(snap);
            } catch { /* the read watchdog revives a wedged link */ }
            finally { refreshBusy = false; }
        };
        const rescue1 = setTimeout(() => { serverRefresh(true); }, 3000);
        const rescue2 = setTimeout(() => { serverRefresh(true); }, 12000);
        let resumeTimer = null;
        const onResume = (e) => {
            if ((e?.detail?.hiddenMs || 0) < 5000) return;
            clearTimeout(resumeTimer);
            resumeTimer = setTimeout(() => { serverRefresh(false); }, 1500);
        };
        window.addEventListener('ddmau:resume', onResume);
        return () => {
            alive = false;
            clearTimeout(timeoutId);
            clearTimeout(rescue1);
            clearTimeout(rescue2);
            clearTimeout(resumeTimer);
            window.removeEventListener('ddmau:resume', onResume);
            clearTimeout(cacheWriteTimerRef.current);
            unsub();
        };
    }, [staffName, chatsSubGen, staffListReady]);

    // ── Legacy-chat backfill ─────────────────────────────────────
    // 2026-07-26 audit — the main listener orders by lastActivityAt, and
    // Firestore's orderBy implicitly filters to docs that HAVE the field.
    // Chats created before lastActivityAt existed (or whose stamp write was
    // lost) silently vanished from the list with no error. One-shot getDocs
    // (no orderBy, so nothing is filtered out) picks up any members-of-mine
    // chat the listener missed; they merge in at the bottom of the list via
    // the allChats memo below. One-shot is enough: the first new message in
    // such a chat stamps lastActivityAt and promotes it into the live query.
    const [legacyChats, setLegacyChats] = useState([]);
    useEffect(() => {
        if (!staffName || !staffListReady) return;
        let cancelled = false;
        (async () => {
            try {
                const snap = await getDocs(query(
                    collection(db, 'chats'),
                    where('members', 'array-contains', staffName),
                    limit(100),
                ));
                if (cancelled) return;
                const list = [];
                snap.forEach(d => {
                    const data = d.data();
                    if (!data.lastActivityAt) list.push({ id: d.id, ...data });
                });
                setLegacyChats(list);
            } catch (e) {
                console.warn('legacy chats backfill failed:', e);
            }
        })();
        return () => { cancelled = true; };
    }, [staffName, staffListReady, chatsSubGen]);

    // Live (ordered) chats + any legacy stragglers, deduped. Legacy rows go
    // to the bottom, newest-created first.
    const allChats = useMemo(() => {
        if (legacyChats.length === 0) return chats;
        const seen = new Set(chats.map(c => c.id));
        const ms = (ts) => ts?.toMillis ? ts.toMillis()
            : (ts?.seconds ? ts.seconds * 1000 : 0);
        const extras = legacyChats
            .filter(c => !seen.has(c.id) && !c.deletedAt)
            .sort((a, b) => ms(b.createdAt) - ms(a.createdAt));
        if (extras.length === 0) return chats;
        return [...chats, ...extras];
    }, [chats, legacyChats]);

    // Retry handler — bumps chatsSubGen to re-fire the subscription
    // effect with a fresh listener. The error-state UI's Retry button
    // calls this. Most chat-snapshot failures are transient (network
    // hiccup, Firestore re-establishing its WebSocket); a retry tap
    // recovers cleanly.
    const retryChatsLoad = useCallback(() => {
        setChatsError(null);
        setChatsLoading(true);
        setChatsSubGen(g => g + 1);
    }, []);

    // 2026-06-14 — auto-recover on foreground. Andrew: chat sometimes shows
    // "retry." The usual trigger is backgrounding the app (iOS WKWebView lets
    // the Firestore stream go stale), then reopening chat onto a dead listener
    // that never delivers a first snapshot → timeout → Retry. When the app/tab
    // becomes visible again, if we're currently in an error state, re-fire the
    // subscription automatically so it heals before the user has to tap. Cheap
    // (one listener; only acts when errored) and works on web + both WebViews.
    useEffect(() => {
        const onVisible = () => {
            if (document.visibilityState !== 'visible') return;
            if (chatsError) retryChatsLoad();
        };
        document.addEventListener('visibilitychange', onVisible);
        return () => document.removeEventListener('visibilitychange', onVisible);
    }, [chatsError, retryChatsLoad]);

    // ── Auto-channel sync ─────────────────────────────────────────
    // On first mount + whenever staffList changes, make sure the
    // canonical channels exist and that their members[] reflects the
    // current roster.
    //
    // 2026-05-16 — Andrew deleted a channel and it kept coming back.
    // Two delete states the sync now respects so a delete sticks:
    //   1. SOFT-DELETED chat doc (deletedAt is set) — leave it alone;
    //      do NOT repopulate the members array.
    //   2. HARD-DELETED — the chat doc is gone. We check a tombstone
    //      collection (/chats_purged/{channelKey}). If a tombstone
    //      exists, do NOT recreate the chat doc.
    // Both delete sites (settings modal + chat-list action sheet) now
    // write the tombstone on hard-delete and skip-on-soft naturally
    // works because deletedAt is set.
    //
    // To bring a system channel back, an admin can delete its
    // tombstone in /chats_purged via Firestore console (or via a
    // "Restore channel" UI — out of v1 scope).
    //
    // 2026-05-28 Audit #5 follow-up — the bug audit flagged this
    // effect as missing a mounted/staffListReady guard. Verified:
    //   • staffList.length > 0 gate already present
    //   • cancelled flag + per-iteration cancel checks already
    //     present (so an in-flight setDoc can't outlive unmount)
    //   • AUTO_CHANNELS is currently [] (channels were purged in
    //     the 2026-05-16 cleanup), so this loop is a no-op until
    //     someone explicitly re-adds an entry
    // Added a loop-top cancellation check so a future repopulation
    // of AUTO_CHANNELS still aborts cleanly mid-loop instead of
    // running through all remaining channels after unmount.
    useEffect(() => {
        if (!Array.isArray(staffList) || staffList.length === 0) return;
        let cancelled = false;
        (async () => {
            for (const ch of AUTO_CHANNELS) {
                if (cancelled) return;
                const id = channelDocId(ch.key);
                const ref = doc(db, 'chats', id);
                const tombRef = doc(db, 'chats_purged', id);
                try {
                    // Tombstone check first — if hard-deleted, never recreate.
                    const tombSnap = await getDoc(tombRef);
                    if (cancelled) return;
                    if (tombSnap.exists()) continue;

                    const snap = await getDoc(ref);
                    const wantMembers = channelMembersFor(ch.key, staffList);
                    if (cancelled) return;
                    if (!snap.exists()) {
                        await setDoc(ref, {
                            type: 'channel',
                            channelKey: ch.key,
                            name: ch.name,
                            emoji: ch.emoji,
                            members: wantMembers,
                            admins: [],
                            createdBy: 'system',
                            createdByTier: 'admin',
                            editTier: 'admin',
                            createdAt: serverTimestamp(),
                            lastActivityAt: serverTimestamp(),
                        });
                    } else {
                        const data = snap.data();
                        // Soft-deleted — leave it alone. Repopulating
                        // would resurrect the channel for everyone.
                        if (data.deletedAt) continue;
                        const cur = data.members || [];
                        const same = cur.length === wantMembers.length
                            && cur.every(m => wantMembers.includes(m));
                        if (!same) {
                            await updateDoc(ref, { members: wantMembers });
                        }
                    }
                } catch (e) {
                    console.warn(`channel sync failed (${ch.key}):`, e);
                }
            }
        })();
        return () => { cancelled = true; };
    }, [staffList]);

    // ── Group auto-audience sync (Andrew 2026-09-01) ─────────────────
    // Groups carrying autoAudience (stamped by the New-chat audience
    // chips, or set in group settings) automatically GAIN any staff who
    // matches — a new FOH hire lands in the FOH group without anyone
    // touching membership. ADD-only: the sync never removes anyone.
    // Note the flip side: hand-removing someone who still matches the
    // audience won't stick — the sync re-adds them. To keep a matching
    // person out, set the group's auto-add to Off in its settings first.
    // Runs for managers/admins only (their devices are always around) so
    // dozens of staff phones don't race the same writes.
    // 2026-12-09 chat audit — waits for the REAL roster (rosterReady, App's loaded-from-Firestore flag).
    // Before it loads, staffList is the built-in default list (former staff
    // included), and a manager opening straight into Chat could add those
    // ghost names ("Fuijun Mok", "Miguel Mejia") to FOH/store groups. The
    // server (syncChatAudiences, on every roster change) is now the main
    // keeper of these groups; this stays as an add-only backup.
    useEffect(() => {
        if (!rosterReady) return;
        if (!Array.isArray(staffList) || staffList.length === 0) return;
        const isMgr = isAdmin || /manager|owner/i.test(viewer?.role || '');
        if (!isMgr) return;
        let cancelled = false;
        (async () => {
            try {
                const snap = await getDocs(query(
                    collection(db, 'chats'),
                    where('autoAudience', 'in', AUDIENCE_AUTO_KEYS),
                ));
                for (const d of snap.docs) {
                    if (cancelled) return;
                    const data = d.data();
                    if (data.type !== 'group' || data.deletedAt) continue;
                    const want = audienceMembersFor(data.autoAudience, staffList);
                    const cur = Array.isArray(data.members) ? data.members : [];
                    const missing = want.filter(n => !cur.includes(n));
                    if (missing.length > 0) {
                        await updateDoc(doc(db, 'chats', d.id), { members: arrayUnion(...missing) });
                    }
                }
            } catch (e) {
                console.warn('group auto-audience sync failed:', e);
            }
        })();
        return () => { cancelled = true; };
    }, [staffList, isAdmin, viewer, rosterReady]);

    // ── (REMOVED 2026-09-02) One-shot purge of auto-created channels ──
    // The May-2026 migration that soft-deleted the system channels lived
    // here, gated only by a PER-DEVICE localStorage flag — so any admin
    // device with fresh storage re-ran it and nuked EVERY type='channel'
    // doc, including the 📣 Announcements channel created months later
    // (caught 2026-09-02 when a test session wiped it). The migration's
    // work is long done (legacy channels tombstoned in /chats_purged);
    // the code is gone so it can never fire again.

    // ── Mark chat notifications read on entering this tab ───────
    // The /notifications docs of type chat_message + chat_mention
    // + chat_reply drive the unread badge on the Chat tile +
    // sidebar entry. We mark them all read when the user enters
    // ChatCenter — the per-chat unread indicators below
    // (lastReadByName) still drive the WITHIN-list unread dots, so
    // the user can still see which CONVERSATIONS are unread even
    // after entering the tab.
    //
    // 2026-06-02 — Andrew home-screen badge fix. The badge counter
    // in AppDataContext now also includes chat_reply, so this
    // mark-read sweep has to match — otherwise reply notifications
    // would never clear and the Chat tile badge would stick after
    // opening chat.
    // 2026-09-23 chat audit M2 — the sweep body moved to notify.js
    // (markChatNotificationsRead: bounded 1,500 read, ≤450-op chunks, type
    // filtered server-side with equality/`in` only — no composite index,
    // quiet watchdogRead posture; all unchanged). It now ALSO re-runs on
    // unmount: notifications for messages that arrived while the user sat
    // in the Chat tab were never cleared (the badge counted up), and leaving
    // the tab is the natural "I've seen chat" moment. The unmount run is
    // fire-and-forget (no state to set) and never cancelled. ChatThread
    // additionally clears the open conversation's notifications as it marks
    // the thread read.
    // 2026-12-09 — REMOVED the tab-wide sweep. Opening (or leaving) the Chat
    // tab cleared EVERY chat badge, even when the list was stale and showed
    // nothing new — the staffer's only signal that a message was waiting was
    // gone and they never saw it. Each conversation's notifications now clear
    // only when that conversation is opened (ChatThread's per-chat sweep), so
    // the Chat badge counts unread conversations like a phone's Messages app.

    // ── UI state ─────────────────────────────────────────────────
    const [activeChatId, setActiveChatId] = useState(null);
    // Ref mirror so stable callbacks (handleThreadBack) can read the current
    // id without depending on it (which would recreate the callback and
    // defeat ChatThread's memo — audit N4).
    const activeChatIdRef = useRef(null);
    useEffect(() => { activeChatIdRef.current = activeChatId; }, [activeChatId]);
    // In-app banner skips the thread that's on screen (2026-12-10).
    useEffect(() => { setOpenChatId(activeChatId); return () => setOpenChatId(null); }, [activeChatId]);
    // When the user lands here from the cross-chat search, we pass this
    // through to ChatThread which scrolls + highlights the message. The
    // id is one-shot — ChatThread clears the highlight after a brief
    // flash, but the prop stays until they navigate to a different chat
    // (cheap; the effect inside ChatThread is keyed on the id so it
    // won't re-fire spuriously).
    const [jumpToMessageId, setJumpToMessageId] = useState(null);
    const [search, setSearch] = useState('');
    // Andrew 2026-05-21 perf: useDeferredValue keeps the search input
    // typing-snappy while the chat-list filter (100+ chats) runs as
    // low-priority work. React commits the input change immediately
    // and schedules the filtered list re-render when the main thread
    // has time.
    const deferredSearch = useDeferredValue(search);
    const [showNewChat, setShowNewChat] = useState(false);
    // 2026-09-25 chat review #22 — false, or the id of the chat the settings
    // modal was opened FOR. A boolean let a deep-link / search jump switch the
    // active chat underneath an open modal, which then showed (and could
    // save) the previous chat's form state against the new chat.
    const [showSettings, setShowSettings] = useState(false);
    const [showAnnouncement, setShowAnnouncement] = useState(false);
    const [showAssignTraining, setShowAssignTraining] = useState(false);
    const [assignTrainingBusy, setAssignTrainingBusy] = useState(false);
    const [showIssue, setShowIssue] = useState(false);
    const [showSearchPanel, setShowSearchPanel] = useState(false);
    const [showNotifSettings, setShowNotifSettings] = useState(false);
    const [showActionMenu, setShowActionMenu] = useState(false);  // FAB expand
    const [longPressedChat, setLongPressedChat] = useState(null); // chat-list long-press action sheet
    // 2026-09-25 chat review #20 — ONE list-wide minute tick so the rows'
    // relative times ("now" / "5m" / "3h") advance; memoized rows only
    // re-rendered on a data change, so they froze. Passed as a prop purely
    // to invalidate the row memo (formatChatTime reads Date.now()). Skipped
    // while hidden; bumps on return to the foreground.
    const [minuteTick, setMinuteTick] = useState(0);
    useEffect(() => {
        if (typeof document === 'undefined') return undefined;
        const bump = () => { if (document.visibilityState === 'visible') setMinuteTick(t => t + 1); };
        const id = setInterval(bump, 60_000);
        document.addEventListener('visibilitychange', bump);
        return () => { clearInterval(id); document.removeEventListener('visibilitychange', bump); };
    }, []);
    // #22 — close the settings modal when the active chat changes to a
    // different one (the long-press "Manage members" path sets both in the
    // same batch, so its own open survives).
    useEffect(() => {
        setShowSettings(prev => (prev && prev !== activeChatId ? false : prev));
    }, [activeChatId]);

    const canAnnounce = canPostAnnouncements(viewer, isAdmin, isManager);
    // (2026-09-23 chat audit M7 — the "Request coverage" menu row is hidden:
    // it posts into the purged system channels and always errored. Coverage
    // lives in the Schedule tab. 2026-09-25: the unreachable modal state +
    // render were removed from this file too.)

    // 2026-07-21 (chat audit follow-up) — stabilize the open thread's `chat`
    // prop reference. The chats onSnapshot returns a NEW array on every
    // fan-out (a typing heartbeat or read-marker in ANY chat), so a plain
    // `.find()` produced a fresh `activeChat` object each time and forced the
    // whole open <ChatThread> to reconcile even when its OWN doc was
    // unchanged. Keep the previous reference when the found chat is
    // value-equal (Timestamp-aware) so the thread only re-renders when its
    // own data actually moved. See chatDocEqual in chatThreadHelpers.js.
    const activeChatStableRef = useRef(null);
    const activeChat = useMemo(() => {
        const row = allChats.find(c => c.id === activeChatId) || null;
        // 2026-09-23 chat audit C1 — a warm-cache row is NOT a chat doc
        // (see loadChatListCache): never hand it to the thread / settings /
        // leave gates. Resolve to null until the live snapshot replaces it;
        // the pane shows a brief "Opening…" state meanwhile.
        const found = row && !row._cached ? row : null;
        const prev = activeChatStableRef.current;
        // 2026-09-25 — ignore the viewer's OWN typing heartbeat (written
        // every ~2s while composing): the thread never shows it, and it was
        // re-rendering the whole open thread while the viewer typed.
        if (prev && found && prev.id === found.id && chatDocEqualExceptOwnTyping(prev, found, staffName)) {
            return prev;
        }
        activeChatStableRef.current = found;
        return found;
    }, [allChats, activeChatId, staffName]);

    // A chat is selected but only its warm-cache row exists so far — the
    // live list hasn't landed. Drives the pane's "Opening…" state.
    const activeChatAwaitingLive = !!activeChatId && !activeChat
        && allChats.some(c => c.id === activeChatId && c._cached);

    // Mobile list-vs-thread switcher: if mobile + a chat is active, hide
    // the list. Desktop shows both panes always.
    const [mobileShowList, setMobileShowList] = useState(true);
    useEffect(() => {
        if (activeChatId) setMobileShowList(false);
    }, [activeChatId]);

    // 2026-08-25 — remote delete/removal recovery. If the open chat is
    // soft-deleted by someone else or the viewer is removed from members[],
    // the doc drops out of the array-contains query and activeChat becomes
    // null while activeChatId stays set: on mobile that stranded the user on
    // a dead pane (list hidden, bottom nav hidden, no back affordance on
    // iOS). Clear the id and return to the list. Two guards: !chatsLoading
    // (initial empty snapshot can't bounce an open) and present→gone edge
    // only (we clear only a chat we actually SAW in the list this session,
    // so a just-created chat racing its first snapshot can't be bounced).
    const seenActiveChatRef = useRef(null);
    useEffect(() => {
        if (activeChat) seenActiveChatRef.current = activeChat.id;
    }, [activeChat]);
    useEffect(() => {
        if (!activeChatId || chatsLoading || activeChat) return;
        // Still only a warm-cache row (live list errored/timed out) — the
        // pane's Opening/Retry state owns that; don't bounce.
        if (activeChatAwaitingLive) return;
        if (seenActiveChatRef.current === activeChatId) {
            seenActiveChatRef.current = null;
            setActiveChatId(null);
            setMobileShowList(true);
            setShowSettings(false);
        }
    }, [activeChatId, activeChat, chatsLoading, activeChatAwaitingLive]);

    // ── Conversation-level push deep link (2026-08-11, chat forensics C4) ──
    // A chat push tap parks its chatId in the chatDeepLink store (it can
    // land before this component mounts — cold launch / PIN lock). Consume
    // it on mount; if the user is already here when a tap lands, the
    // ddmau:open-chat event delivers it live. We wait for the chat to
    // actually be IN the loaded list before opening (a stale push for a
    // chat the user was removed from must not strand mobile on an empty
    // thread pane), with a 15s give-up so a mismatch can't linger.
    const [pendingOpenChatId, setPendingOpenChatId] = useState(() => {
        const parked = consumePendingChatOpen();
        if (parked) return parked;   // a real push deep link always wins
        // Reload recovery (2026-08-29, Andrew: text erased around the
        // "Saving…/Reconnecting…" pill): a watchdog/deploy reload used to
        // land back on the chat LIST, so the stashed draft sat unrestored.
        // The stamp below survives ONLY page death (every normal exit
        // clears it), so consuming it here reopens exactly the thread the
        // reload interrupted — and the draft restore fires with it.
        try {
            const raw = sessionStorage.getItem('ddmau:lastOpenChat');
            if (raw) {
                const d = JSON.parse(raw);
                if (d && d.id && d.staffName === staffName
                    && Number.isFinite(d.ts) && Date.now() - d.ts < 10 * 60 * 1000) {
                    return String(d.id);
                }
            }
        } catch { /* corrupt/blocked storage — just land on the list */ }
        return null;
    });
    // Stamp the open thread while it's open. Cleared on every NORMAL exit —
    // back button, tab-switch unmount, strand recovery — so it can only be
    // seen by a mount that follows an unclean page death (reload).
    useEffect(() => {
        try {
            if (activeChatId) sessionStorage.setItem('ddmau:lastOpenChat', JSON.stringify({ id: activeChatId, staffName, ts: Date.now() }));
            else sessionStorage.removeItem('ddmau:lastOpenChat');
        } catch { /* private mode */ }
        return () => { try { sessionStorage.removeItem('ddmau:lastOpenChat'); } catch { /* ignore */ } };
    }, [activeChatId, staffName]);
    useEffect(() => {
        const onOpen = (e) => {
            const id = e?.detail?.chatId;
            // The live event supersedes the parked copy — clear the park so a
            // later remount doesn't re-open this conversation a second time
            // (setPendingChatOpen parks AND dispatches; without this the park
            // lingered its full 10-min expiry after we already handled it).
            consumePendingChatOpen();
            if (id) setPendingOpenChatId(String(id));
        };
        window.addEventListener('ddmau:open-chat', onOpen);
        return () => window.removeEventListener('ddmau:open-chat', onOpen);
    }, []);
    useEffect(() => {
        if (!pendingOpenChatId) return;
        const found = allChats.find(c => c.id === pendingOpenChatId);
        if (!found) return; // list still loading (or not a member) — wait for the timeout below
        // 2026-09-23 chat audit C1 — a warm-cache row proves nothing (the
        // user may have been removed since it was cached, and it can't feed
        // the thread anyway). Keep the open pending until the live row lands.
        if (found._cached) return;
        breadcrumb('chat.open.deeplink', found.id, { type: found.type || 'unknown' });
        setJumpToMessageId(null);
        setActiveChatId(found.id);
        setMobileShowList(false);
        setPendingOpenChatId(null);
    }, [pendingOpenChatId, allChats]);
    useEffect(() => {
        if (!pendingOpenChatId) return;
        // The 15s give-up clock starts once the live list has answered (the
        // open now waits for the LIVE row, and a post-suspend stream can take
        // 6-15s to deliver it). The list's own 15s timeout flips chatsLoading
        // false, so this still always ends.
        if (chatsLoading) return;
        // 2026-12-09 chat audit — a push tap for a chat the list doesn't have
        // yet (a brand-new DM, or a stale list) used to give up silently and
        // leave the person on the list. After 4s, read that one chat straight
        // from the server; if they're a member, add it so the open goes
        // through. If they're not (removed), say so instead of doing nothing.
        const id = pendingOpenChatId;
        let cancelled = false;
        const fetchT = setTimeout(async () => {
            try {
                const snap = await watchdogRead(_fsGetDocFromServer(doc(db, 'chats', id)));
                if (cancelled) return;
                const data = snap.exists() ? snap.data() : null;
                if (data && !data.deletedAt && Array.isArray(data.members) && data.members.includes(staffName)) {
                    setLegacyChats(prev => (prev.some(c => c.id === id) ? prev : [...prev, { id, ...data }]));
                } else {
                    setPendingOpenChatId(null);
                    toast(language === 'es' ? 'Ya no estás en ese chat.' : "You're no longer in that chat.");
                }
            } catch { /* offline — the 15s give-up below still ends it */ }
        }, 4000);
        const t = setTimeout(() => setPendingOpenChatId(null), 15000);
        return () => { cancelled = true; clearTimeout(fetchT); clearTimeout(t); };
    }, [pendingOpenChatId, chatsLoading, staffName, language]);

    // Android hardware-Back inside an open thread → go back to the chat LIST,
    // not all the way to the Home tab. Only claim Back while a thread is open
    // (registered on open, popped on close), so on the list view Back still
    // falls through to the bridge's normal "go home". (Replaces the old
    // commented-out stub above.)
    useEffect(() => {
        if (!activeChatId) return undefined;
        const pop = pushBackHandler(() => { setActiveChatId(null); setMobileShowList(true); });
        return pop;
    }, [activeChatId]);

    // Stable per-row handlers so the memoized <ChatListItem> rows don't ALL
    // re-render on every keystroke / chat-list snapshot (the row passes its own
    // `chat` back). Pairs with switching ChatListItemInner → ChatListItem below.
    const handleSelectChat = useCallback((c) => {
        breadcrumb('chat.open', c.id, {
            type: c.type || 'unknown',
            memberCount: Array.isArray(c.members) ? c.members.length : 0,
        });
        // 2026-07-22 (audit N2): clear any leftover search-jump target. It was
        // only set by search results, but never cleared on a normal open — so
        // reopening the SAME chat later in the session scrolled back to the
        // old search hit (+ highlight) instead of the newest message.
        setJumpToMessageId(null);
        // A tap on a warm-cache row (live list not in yet): mark it "seen"
        // so, if the live list lands WITHOUT this chat (removed while the
        // app was closed), the strand recovery returns to the list instead
        // of leaving an empty pane.
        if (c._cached) seenActiveChatRef.current = c.id;
        setActiveChatId(c.id);
        setMobileShowList(false);
    }, []);
    const handleLongPressChat = useCallback((c) => setLongPressedChat(c), []);

    // 2026-07-22 (audit N4) — stable handler refs for the memoized ChatThread.
    // Inline arrows defeated the memo: every ChatCenter re-render (any chat's
    // typing heartbeat ~every 2s) handed the thread new function props and
    // re-ran the whole 5k-line render, undoing the v1.0.304 activeChat
    // stabilization.
    const handleThreadBack = useCallback(() => {
        breadcrumb('chat.back', activeChatIdRef.current || 'unknown');
        setActiveChatId(null);
        setMobileShowList(true);
        // A settings request made while the chat was still "Opening…" (long-
        // press → Manage members) must not pop up on the NEXT chat opened.
        setShowSettings(false);
    }, []);
    // #22 — opened FOR the current chat (ref: stays a stable callback).
    const handleOpenSettings = useCallback(() => setShowSettings(activeChatIdRef.current || false), []);

    // 2026-05-27 — Andrew: "when in a chat room the bottom navigation
    // bar at the bottom can disappear." Toggle a body data attribute
    // when a chat thread is active so the AppShellV2's MobileBottomNav
    // hides itself (CSS rule in index.css). Reverts on chat-close OR
    // unmount, so navigating away from Chat tab automatically restores
    // the nav even without an explicit clean-up sequence.
    //
    // We gate on activeChatId only — desktop is fine showing both
    // panes AND the chat thread, but desktop doesn't render the
    // mobile bottom nav anyway (`md:hidden`), so the body class is
    // effectively a no-op on desktop. Cheaper than computing isMobile.
    useEffect(() => {
        if (typeof document === 'undefined') return;
        if (activeChatId) {
            document.body.dataset.chatThreadOpen = 'true';
        } else {
            delete document.body.dataset.chatThreadOpen;
        }
        return () => {
            // Defensive cleanup on Chat tab unmount: if the user
            // navigates away (e.g. back to Home) while a chat was
            // open, clear the flag so the next tab's bottom nav
            // shows normally.
            delete document.body.dataset.chatThreadOpen;
        };
    }, [activeChatId]);

    // 2026-05-27 — Andrew: "the very bottom nav bar can be deleted for
    // this page only its redundent since you press back and takes back
    // to home screen." `data-chat-page-open` is the ChatCenter-mounted
    // sibling to data-chat-thread-open: it's true the moment the user
    // enters the Chat tab and stays true regardless of whether a thread
    // is open. CSS uses it to:
    //   - hide the mobile bottom nav across the whole tab
    //   - black-out the v2 app header so the chat tab feels like one
    //     coherent surface from the iPhone notch down
    //   - propagate #0a0a0a to body / #root / .bg-dd-sage so safe-area
    //     strips inherit the chat background rather than sage
    useEffect(() => {
        if (typeof document === 'undefined') return;
        document.body.dataset.chatPageOpen = 'true';
        return () => { delete document.body.dataset.chatPageOpen; };
    }, []);

    // ── Filtered list ─────────────────────────────────────────────
    const filteredChats = useMemo(() => {
        const term = deferredSearch.trim().toLowerCase();
        if (!term) return allChats;
        return allChats.filter(c => {
            if (chatDisplayName(c, staffName).toLowerCase().includes(term)) return true;
            // Match against the viewer's-language preview so Spanish staff
            // searching "foto" hits "📷 Foto" rows.
            const preview = previewOf(c.lastMessage, isEs ? 'es' : 'en').toLowerCase();
            return preview.includes(term);
        });
    }, [allChats, deferredSearch, staffName, isEs]);

    // Container height uses dynamic viewport units (dvh) instead of vh
    // — iOS Safari treats vh as the INITIAL viewport (address bar
    // visible) and never shrinks when the keyboard slides up. With vh,
    // tapping the composer pushed it below the keyboard and forced the
    // user to scroll the whole page to reach the input. dvh recomputes
    // as the visible viewport changes, so the composer stays anchored
    // at the bottom of whatever's actually visible. (Andrew 2026-05-17.)
    //
    // Mobile height math (Andrew 2026-05-17 follow-up): the previous
    // `100dvh - 160px` left the composer behind the bottom nav on
    // iPhones with a notch because it didn't subtract env(safe-area-
    // inset-top) — header is h-14 (56px) PLUS the notch (44–50px on
    // iPhone X+), and the bottom nav is ~60px PLUS the home-indicator
    // safe area (~34px). The new calc:
    //
    //   100dvh  − 146px  − env(top)  − env(bottom)
    //
    // = (header 56) + (bottom nav 60) + (30px breathing room)
    //   + variable notch / home-indicator
    //
    // gives ~30px of empty space above the bottom nav on every device,
    // notch or no notch. The vh fallback uses a static 220px (worst-
    // case iPhone) so older browsers that don't grok dvh still keep
    // the composer above the nav — just with slightly more empty space
    // on devices without a notch (acceptable trade).
    //
    // dvh: Safari 15.4+ / Chrome 108+ / Firefox 101+. The vh class is
    // listed FIRST so older browsers parsing the dvh declaration as
    // invalid fall back to the previous vh value — keeps the old
    // pre-fix behavior intact rather than collapsing to auto-height.
    return (
        /* 2026-05-27 — `ddmau-chat-shell` hook lets CSS expand this
           container to the full viewport on mobile when a chat thread
           is open (the v2 app header + bottom nav get hidden so the
           calc above leaves a 116px void up top). Also drives the
           dark-theme color overrides for mobile chat. See index.css. */
        <div className="ddmau-chat-shell flex h-[calc(100vh-220px)] h-[calc(100dvh_-_146px_-_env(safe-area-inset-top)_-_env(safe-area-inset-bottom))] md:h-[calc(100vh-130px)] md:h-[calc(100dvh-130px)] -mx-4 sm:-mx-6 lg:-mx-8 -mt-3 md:-my-6 bg-white md:rounded-xl overflow-hidden">
            {/* ── LEFT PANE: chat list ──────────────────────────── */}
            <aside className={`${mobileShowList ? 'flex' : 'hidden'} md:flex flex-col w-full md:w-[340px] md:border-r border-dd-line bg-white shrink-0`}>
                {/* Header — desktop only.
                    Andrew 2026-05-27 round 2: "put the search emoji next
                    to the search chats bar and move everything up. the
                    report bug tab at the bottom can go too. at the bottom
                    there is a white line across the bottom above the +."
                    Mobile drops this row entirely; the search pill below
                    becomes the topmost element under the v2 header so
                    everything moves up. The previous mobile-only 🔍 icon
                    button is folded into the search pill as a prefix. */}
                <div className="hidden md:flex px-4 py-3 md:border-b border-dd-line items-center justify-between bg-white shrink-0 gap-2">
                    <h1 className="text-[18px] font-black text-dd-text tracking-tight">
                        💬 {tx('Chat', 'Chat')}
                    </h1>
                    <div className="flex items-center gap-1 md:ml-auto">
                        <button
                            onClick={() => setShowSearchPanel(true)}
                            className="w-9 h-9 rounded-full hover:bg-dd-bg flex items-center justify-center text-lg"
                            aria-label={tx('Search', 'Buscar')}
                            title={tx('Search', 'Buscar')}
                        >
                            🔍
                        </button>
                        <button
                            onClick={() => setShowNotifSettings(true)}
                            className="w-9 h-9 rounded-full hover:bg-dd-bg items-center justify-center text-lg flex"
                            aria-label={tx('Notifications', 'Notificaciones')}
                            title={tx('Notifications', 'Notificaciones')}
                        >
                            🔔
                        </button>
                        <button
                            onClick={() => setShowActionMenu(true)}
                            className="w-9 h-9 rounded-full bg-dd-green text-white text-lg font-black items-center justify-center shadow-sm hover:bg-dd-green-700 active:scale-95 transition flex"
                            aria-label={tx('New', 'Nuevo')}
                        >
                            +
                        </button>
                    </div>
                </div>

                {/* Search — single pill with inline 🔍 icon prefix.
                    iOS / iMessage / WhatsApp pattern: one rounded
                    container with the icon and input combined, no
                    separate row above. The wrapping div carries the pill
                    chrome via `ddmau-chat-search-pill`; the icon and the
                    input are flush inside it. The border-b that was
                    here previously is gone (Andrew: "white line across
                    the bottom") — separator collapses into the bg
                    contrast between the search pill (#1c1c1e) and the
                    chat surface (#0a0a0a). */}
                <div className="px-3 pt-2 pb-1 shrink-0">
                    <label className="ddmau-chat-search-pill flex items-center gap-2 px-3 rounded-full bg-dd-bg border border-dd-line focus-within:ring-2 focus-within:ring-dd-green/30 focus-within:border-dd-green transition">
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true" className="shrink-0 opacity-60">
                            <circle cx="11" cy="11" r="7" stroke="currentColor" strokeWidth="2" />
                            <path d="M20 20l-3.5-3.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                        </svg>
                        <input
                            type="search"
                            value={search}
                            onChange={(e) => setSearch(e.target.value)}
                            placeholder={tx('Search chats', 'Buscar chats')}
                            className="w-full py-2 bg-transparent text-sm text-dd-text placeholder:text-dd-text-2 focus:outline-none"
                        />
                    </label>
                </div>

                {/* Chat list.
                    2026-05-27 — gate the empty-state copy behind
                    chatsLoading + chatsError so a slow first-fetch
                    doesn't briefly tell the user "No chats yet" and
                    a transient snapshot error gets a Retry button
                    instead of silently showing the same empty state.
                    Order matters: loading wins, then error, then
                    empty, then the actual rendered list. */}
                <div className="flex-1 overflow-y-auto">
                    {chatsLoading && allChats.length === 0 ? (
                        <div className="p-8 text-center text-sm text-dd-text-2">
                            <div className="inline-block w-6 h-6 border-2 border-dd-line border-t-dd-green rounded-full animate-spin mb-3" />
                            <div>{tx('Loading chats…', 'Cargando chats…')}</div>
                        </div>
                    ) : chatsError && allChats.length === 0 ? (
                        <div className="p-6 text-center">
                            <div className="text-3xl mb-2">⚠️</div>
                            <div className="text-sm font-bold text-dd-text mb-1">
                                {chatsError === 'failed-precondition'
                                    ? tx('Updating chat indexes', 'Actualizando índices del chat')
                                    : chatsError === 'unavailable'
                                    ? tx('Offline', 'Sin conexión')
                                    : chatsError === 'permission-denied'
                                    ? tx('Access denied', 'Acceso denegado')
                                    : tx("Couldn't load chats", 'No se pudo cargar')}
                            </div>
                            {/* 2026-05-28 Audit #4 — distinguish Firestore
                                error codes so the user sees actionable
                                guidance instead of "tap retry" for every
                                failure mode. failed-precondition almost
                                always means a composite index is still
                                building after a deploy (~1 min). */}
                            <div className="text-[12px] text-dd-text-2 mb-3 max-w-xs mx-auto">
                                {chatsError === 'timeout'
                                    ? tx(
                                        'Network is slow — try again in a moment.',
                                        'Red lenta — intenta de nuevo.',
                                    )
                                    : chatsError === 'failed-precondition'
                                    ? tx(
                                        'Just deployed — try again in about a minute.',
                                        'Recién actualizado — intenta en un minuto.',
                                    )
                                    : chatsError === 'unavailable'
                                    ? tx(
                                        'Reconnecting to Firestore…',
                                        'Reconectando a Firestore…',
                                    )
                                    : chatsError === 'permission-denied'
                                    ? tx(
                                        'Your access to this chat changed. Tell Andrew.',
                                        'Tu acceso a este chat cambió. Avísale a Andrew.',
                                    )
                                    : tx(
                                        'Tap retry. If it keeps happening, check Wi-Fi or tell Andrew.',
                                        'Toca reintentar. Si sigue, revisa Wi-Fi o avísale a Andrew.',
                                    )}
                            </div>
                            <button
                                onClick={retryChatsLoad}
                                className="px-4 py-2 rounded-lg bg-dd-green text-white text-sm font-bold hover:bg-dd-green-700 active:scale-95 transition shadow-sm"
                            >
                                ↻ {tx('Retry', 'Reintentar')}
                            </button>
                            <div className="text-[10px] text-dd-text-2/70 mt-2 font-mono break-all">
                                {String(chatsError).slice(0, 80)}
                            </div>
                        </div>
                    ) : filteredChats.length === 0 ? (
                        <div className="p-8 text-center text-sm text-dd-text-2">
                            {search
                                ? tx('No matches', 'Sin resultados')
                                : tx('No chats yet. Start one →', 'Aún no hay chats. Inicia uno →')}
                        </div>
                    ) : (
                        filteredChats.map(c => (
                            <ChatListItem
                                key={c.id}
                                chat={c}
                                viewerName={staffName}
                                active={c.id === activeChatId}
                                onClick={handleSelectChat}
                                onLongPress={handleLongPressChat}
                                isEs={isEs}
                                minuteTick={minuteTick}
                            />
                        ))
                    )}
                </div>
            </aside>

            {/* ── RIGHT PANE: active thread ─────────────────────── */}
            <section className={`${mobileShowList ? 'hidden' : 'flex'} md:flex flex-col flex-1 bg-dd-bg min-w-0`}>
                {activeChat ? (
                    <Suspense fallback={<div className="p-8 text-center text-sm text-dd-text-2">{tx('Loading…', 'Cargando…')}</div>}>
                        <ChatThread
                            key={activeChat.id}
                            chat={activeChat}
                            language={language}
                            staffName={staffName}
                            staffList={staffList}
                            isAdmin={isAdmin}
                            isManager={isManager}
                            viewer={viewer}
                            viewerTier={viewerTier}
                            jumpToMessageId={jumpToMessageId}
                            onBack={handleThreadBack}
                            onOpenSettings={handleOpenSettings}
                        />
                    </Suspense>
                ) : activeChatAwaitingLive ? (
                    <OpeningChatState
                        isEs={isEs}
                        failed={!chatsLoading && !!chatsError}
                        onRetry={retryChatsLoad}
                        onBack={handleThreadBack}
                    />
                ) : (
                    <EmptyState isEs={isEs} onStart={() => setShowNewChat(true)} />
                )}
            </section>

            {/* ── Floating "+" FAB (mobile chat-list only) ────────────
                2026-05-27 — Andrew: "put the + at the very bottom
                instead of more button at the very bottom." The mobile
                bottom nav is hidden on the chat tab (data-chat-page-
                open CSS rule), and the old top-right "+" was removed
                in the same pass — so this FAB is the sole new-chat
                affordance on mobile. Positioned with bottom-nav-safe
                so it sits above the iPhone home indicator.
                Hidden when the user is inside a thread (the composer
                is the new-content entry point there) and on desktop
                (the two-pane layout keeps its inline + button). */}
            {mobileShowList && !activeChatId && (
                <button
                    onClick={() => setShowActionMenu(true)}
                    aria-label={tx('New chat', 'Nuevo chat')}
                    title={tx('New chat', 'Nuevo chat')}
                    className="md:hidden ddmau-chat-fab fixed right-5 z-40 w-14 h-14 rounded-full bg-dd-green text-white flex items-center justify-center text-3xl font-black shadow-[0_8px_24px_-4px_rgba(0,0,0,0.6)] active:scale-95 hover:bg-dd-green-700 transition"
                    style={{ bottom: 'calc(env(safe-area-inset-bottom) + 1.25rem)' }}
                >
                    +
                </button>
            )}

            {/* ── New chat modal ─────────────────────────────── */}
            {showNewChat && (
                <NewChatModal
                    isEs={isEs}
                    staffName={staffName}
                    staffList={staffList}
                    viewer={viewer}
                    viewerTier={viewerTier}
                    isAdmin={isAdmin}
                    existingChats={allChats}
                    onClose={() => setShowNewChat(false)}
                    onCreated={(chatId) => {
                        setShowNewChat(false);
                        setActiveChatId(chatId);
                        setMobileShowList(false);
                    }}
                />
            )}

            {/* ── Action menu (expanded "+" FAB) ───────────── */}
            {showActionMenu && (
                <ModalPortal>
                <div className="fixed inset-0 z-50 bg-black/50 flex items-end md:items-center justify-center" onClick={() => setShowActionMenu(false)}>
                    <div className="bg-white w-full md:max-w-sm md:rounded-2xl rounded-t-2xl p-2 shadow-xl" onClick={(e) => e.stopPropagation()}>
                        <div className="md:hidden flex justify-center pt-1 pb-2">
                            <div className="w-10 h-1 bg-dd-line rounded-full" />
                        </div>
                        <button
                            onClick={() => { setShowActionMenu(false); setShowNewChat(true); }}
                            className="w-full flex items-center gap-3 px-4 py-3 rounded-xl hover:bg-dd-bg text-left"
                        >
                            <span className="text-2xl">💬</span>
                            <div className="flex-1">
                                <div className="font-black text-dd-text">{tx('New chat', 'Nuevo chat')}</div>
                                <div className="text-xs text-dd-text-2">{tx('Message a teammate or group', 'Mensaje a compañero o grupo')}</div>
                            </div>
                        </button>
                        {canAnnounce && (
                            <button
                                onClick={() => { setShowActionMenu(false); setShowAnnouncement(true); }}
                                className="w-full flex items-center gap-3 px-4 py-3 rounded-xl hover:bg-dd-bg text-left"
                            >
                                <span className="text-2xl">📣</span>
                                <div className="flex-1">
                                    <div className="font-black text-dd-text">{tx('Announcement', 'Anuncio')}</div>
                                    <div className="text-xs text-dd-text-2">{tx('Broadcast, optional ack', 'Difundir, acuse opcional')}</div>
                                </div>
                            </button>
                        )}
                        {(isAdmin || isManager) && (
                            <button
                                onClick={() => { setShowActionMenu(false); setShowAssignTraining(true); }}
                                className="w-full flex items-center gap-3 px-4 py-3 rounded-xl hover:bg-dd-bg text-left"
                            >
                                <span className="text-2xl">📚</span>
                                <div className="flex-1">
                                    <div className="font-black text-dd-text">{tx('Assign training', 'Asignar capacitación')}</div>
                                    <div className="text-xs text-dd-text-2">{tx('Send a lesson + quiz with a due date; track who finishes', 'Envía una lección + examen con fecha límite; rastrea quién termina')}</div>
                                </div>
                            </button>
                        )}
                        {/* 2026-09-23 chat audit M7 — "Request coverage" row
                            removed: it targeted the purged system channels and
                            always errored. (ChatCoverageRequestModal is left in
                            place, unreferenced from this menu.) */}
                        <button
                            onClick={() => { setShowActionMenu(false); setShowIssue(true); }}
                            className="w-full flex items-center gap-3 px-4 py-3 rounded-xl hover:bg-dd-bg text-left"
                        >
                            <span className="text-2xl">📸</span>
                            <div className="flex-1">
                                <div className="font-black text-dd-text">{tx('Report issue', 'Reportar problema')}</div>
                                <div className="text-xs text-dd-text-2">{tx('Broken equipment, supplies, safety', 'Equipo, suministros, seguridad')}</div>
                            </div>
                        </button>
                        {/* 2026-09-23 chat audit M3 — on phones the header's
                            🔍 / 🔔 buttons are hidden (desktop-only row), so
                            message search + notification settings were
                            unreachable. Mobile-only rows here; desktop keeps
                            the header buttons. */}
                        <button
                            onClick={() => { setShowActionMenu(false); setShowSearchPanel(true); }}
                            className="md:hidden w-full flex items-center gap-3 px-4 py-3 rounded-xl hover:bg-dd-bg text-left"
                        >
                            <span className="text-2xl">🔍</span>
                            <div className="flex-1">
                                <div className="font-black text-dd-text">{tx('Search messages', 'Buscar mensajes')}</div>
                                <div className="text-xs text-dd-text-2">{tx('Find a message in any of your chats', 'Encuentra un mensaje en cualquiera de tus chats')}</div>
                            </div>
                        </button>
                        <button
                            onClick={() => { setShowActionMenu(false); setShowNotifSettings(true); }}
                            className="md:hidden w-full flex items-center gap-3 px-4 py-3 rounded-xl hover:bg-dd-bg text-left"
                        >
                            <span className="text-2xl">🔔</span>
                            <div className="flex-1">
                                <div className="font-black text-dd-text">{tx('Notification settings', 'Configuración de notificaciones')}</div>
                                <div className="text-xs text-dd-text-2">{tx('Push, quiet hours, translation', 'Push, horas de silencio, traducción')}</div>
                            </div>
                        </button>
                    </div>
                </div>
                </ModalPortal>
            )}

            {/* ── Feature modals (all lazy) ──────────────────── */}
            {showAnnouncement && (
                <Suspense fallback={null}>
                    <ChatAnnouncementComposer
                        language={language}
                        staffName={staffName}
                        staffList={staffList}
                        viewer={viewer}
                        isAdmin={isAdmin}
                        isManager={isManager}
                        onClose={() => setShowAnnouncement(false)}
                        onPosted={() => setShowAnnouncement(false)}
                    />
                </Suspense>
            )}
            {showAssignTraining && (
                <Suspense fallback={null}>
                    <ModalPortal>
                        <div className="fixed inset-0 z-50 bg-black/50 flex items-end sm:items-center justify-center" onClick={() => { if (!assignTrainingBusy) setShowAssignTraining(false); }}>
                            <div className="bg-white w-full sm:max-w-lg sm:rounded-2xl rounded-t-2xl shadow-xl max-h-[92vh] flex flex-col overflow-hidden" onClick={(e) => e.stopPropagation()}>
                                <div className="px-4 py-3 border-b border-dd-line flex items-center justify-between flex-shrink-0">
                                    <div className="font-black text-dd-text">📚 {tx('Assign training', 'Asignar capacitación')}</div>
                                    {!assignTrainingBusy && <button onClick={() => setShowAssignTraining(false)} aria-label="Close" className="w-8 h-8 rounded-full bg-dd-bg text-dd-text font-black">✕</button>}
                                </div>
                                <div className="overflow-y-auto">
                                    <TrainingAssignForm
                                        staffList={staffList}
                                        language={language}
                                        staffName={staffName}
                                        staffId={viewer?.id ?? null}
                                        isAdminUser={isAdmin}
                                        compact
                                        onBusyChange={setAssignTrainingBusy}
                                        onSent={() => setShowAssignTraining(false)}
                                    />
                                </div>
                                <div className="px-4 py-2 border-t border-dd-line text-[11px] text-dd-text-2 flex-shrink-0">
                                    {tx('Progress (opened · lessons · quiz · completed) shows in Admin → Training.', 'El progreso (abrió · lecciones · examen · completado) se ve en Admin → Capacitación.')}
                                </div>
                            </div>
                        </div>
                    </ModalPortal>
                </Suspense>
            )}
            {showIssue && (
                <Suspense fallback={null}>
                    <ChatPhotoIssueModal
                        language={language}
                        staffName={staffName}
                        staffList={staffList}
                        viewer={viewer}
                        storeLocation={storeLocation}
                        onClose={() => setShowIssue(false)}
                        onPosted={() => setShowIssue(false)}
                    />
                </Suspense>
            )}
            {showSearchPanel && (
                <Suspense fallback={null}>
                    <ChatSearchPanel
                        chats={allChats}
                        language={language}
                        staffName={staffName}
                        viewer={viewer}
                        onClose={() => setShowSearchPanel(false)}
                        onJump={({ chatId, messageId }) => {
                            setShowSearchPanel(false);
                            setActiveChatId(chatId);
                            setJumpToMessageId(messageId || null);
                            setMobileShowList(false);
                        }}
                    />
                </Suspense>
            )}
            {showNotifSettings && (
                <Suspense fallback={null}>
                    <ChatNotifSettings
                        chats={allChats}
                        language={language}
                        staffName={staffName}
                        staffList={staffList}
                        setStaffList={setStaffList}
                        viewer={viewer}
                        onClose={() => setShowNotifSettings(false)}
                    />
                </Suspense>
            )}

            {/* ── Chat-list long-press action sheet ───────────── */}
            {longPressedChat && (
                <ChatListActionSheet
                    chat={longPressedChat}
                    viewer={viewer}
                    isAdmin={isAdmin}
                    staffName={staffName}
                    isEs={isEs}
                    onClose={() => setLongPressedChat(null)}
                    onDeleted={() => {
                        if (activeChatId === longPressedChat.id) setActiveChatId(null);
                        setLongPressedChat(null);
                    }}
                    onOpenSettings={() => {
                        // Same strand guard as handleSelectChat for a warm-cache row.
                        if (longPressedChat._cached) seenActiveChatRef.current = longPressedChat.id;
                        setActiveChatId(longPressedChat.id);
                        setShowSettings(longPressedChat.id);
                        setLongPressedChat(null);
                    }}
                />
            )}

            {/* ── Group settings modal ─────────────────────────── */}
            {showSettings && activeChat && showSettings === activeChat.id && (
                <Suspense fallback={null}>
                    <ChatSettingsModal
                        // #22 — keyed so its form state can never carry over
                        // from another chat.
                        key={activeChat.id}
                        chat={activeChat}
                        language={language}
                        staffName={staffName}
                        staffList={staffList}
                        isAdmin={isAdmin}
                        viewer={viewer}
                        onClose={() => setShowSettings(false)}
                        onDeleted={() => {
                            setShowSettings(false);
                            setActiveChatId(null);
                            setMobileShowList(true);
                        }}
                    />
                </Suspense>
            )}
        </div>
    );
}

// ── Components below this line — keep ChatCenter tight, push detail
// renderers down. ──────────────────────────────────────────────────

// One row in the chat list. Avatar disc on the left (initials for DMs,
// emoji for channels/groups), name + preview in the middle, time +
// unread dot on the right.
// Andrew 2026-05-21 perf: memo-wrapped so the chat list (often
// 50-100 chats) doesn't re-render every row when the user types in
// the search box. The shallow compare on (chat, viewerName, active,
// isEs) skips unchanged rows — only the row whose `active` flipped
// (from search-result open) re-renders. onClick / onLongPress
// handlers come from the parent — if they're new refs each render
// the memo only partially lands; future pass can useCallback them.
// Inner component as a function declaration so it's HOISTED to the
// top of the module. The memo() wrapper below is a const and lives
// in TDZ until module evaluation reaches it. Pre-fix this was one
// `const ChatListItem = memo(function ChatListItem(...) {...})`
// at line 656 — but the JSX at line 407 inside the default-export
// ChatCenter function references ChatListItem. In some bundle
// orderings / PWA stale-chunk situations, that triggered
// "Cannot access 'C' before initialization" the moment the chat
// tab mounted. Splitting it (hoisted function for the body, const
// memo wrapper at the bottom) makes the body always available
// even before the memo wrapper has been built. Andrew 2026-05-22.
// `minuteTick` (2026-09-25 #20) is intentionally not destructured: it only
// exists to invalidate the memo once a minute so `time` below recomputes.
function ChatListItemInner({ chat, viewerName, active, onClick, onLongPress, isEs }) {
    const name = chatDisplayName(chat, viewerName);
    const subtitle = previewOf(chat.lastMessage, isEs ? 'es' : 'en', { viewerName, isDm: chat.type === 'dm' }) || subtitleFor(chat, isEs);
    const unread = isChatUnread(chat, viewerName);
    const time = formatChatTime(chat.lastActivityAt);

    // Long-press timer for the row's action sheet. 500ms feels right —
    // shorter fires on sloppy taps, longer leaves the user wondering.
    //
    // Pattern: let onClick handle the tap (browser synthesizes it after
    // touchend). When long-press fires we set longPressFired.current so
    // the upcoming synthetic click is suppressed. Scroll cancels via
    // touchmove. Desktop right-click → onContextMenu also fires long-press.
    const pressTimer = useRef(null);
    const longPressFired = useRef(false);
    function pressStart() {
        longPressFired.current = false;
        pressTimer.current = setTimeout(() => {
            pressTimer.current = null;
            longPressFired.current = true;
            onLongPress?.(chat);
        }, 500);
    }
    function pressCancel() {
        if (pressTimer.current) clearTimeout(pressTimer.current);
        pressTimer.current = null;
    }

    return (
        <button
            onClick={(e) => {
                if (longPressFired.current) {
                    // Synthetic click after a long-press — swallow it
                    // so we don't open the chat AND show the sheet.
                    longPressFired.current = false;
                    e.preventDefault();
                    return;
                }
                onClick?.(chat);
            }}
            onTouchStart={pressStart}
            onTouchEnd={pressCancel}
            onTouchMove={pressCancel}
            onTouchCancel={pressCancel}
            onContextMenu={(e) => { e.preventDefault(); onLongPress?.(chat); }}
            className={`w-full flex items-start gap-3 px-3 py-3 border-b border-dd-line/60 text-left transition ${active ? 'bg-dd-sage-50' : 'hover:bg-dd-bg active:bg-dd-bg'}`}
        >
            <ChatAvatar chat={chat} viewerName={viewerName} size={44} />
            <div className="min-w-0 flex-1">
                <div className="flex items-baseline justify-between gap-2">
                    <span className={`truncate text-[14px] ${unread ? 'font-black text-dd-text' : 'font-bold text-dd-text'}`}>
                        {name}
                    </span>
                    <span className={`text-[11px] shrink-0 ${unread ? 'text-dd-green font-bold' : 'text-dd-text-2'}`}>
                        {time}
                    </span>
                </div>
                <div className="flex items-center justify-between gap-2 mt-0.5">
                    <span className={`truncate text-[12.5px] ${unread ? 'text-dd-text font-semibold' : 'text-dd-text-2'}`}>
                        {subtitle}
                    </span>
                    {unread && (
                        <span className="shrink-0 w-2.5 h-2.5 rounded-full bg-dd-green" />
                    )}
                </div>
            </div>
        </button>
    );
}
const ChatListItem = memo(ChatListItemInner);

// ChatAvatar + chatDisplayName moved to ./ChatShared.jsx (2026-05-22)
// to break a circular import that crashed Safari with a TDZ on a
// minified binding when the user clicked into a chat. See ChatShared
// header comment for the full story. Importing here for local use,
// re-exporting so any straggler `import { ChatAvatar } from
// './ChatCenter'` keeps working. The cycle is broken because the
// child modules (ChatThread, ChatSearchPanel, ChatSettingsModal)
// now import directly from ChatShared, not from ChatCenter.
export { ChatAvatar, chatDisplayName };

function subtitleFor(chat, isEs) {
    if (!chat) return '';
    if (chat.type === 'channel') return isEs ? 'Canal del equipo' : 'Team channel';
    if (chat.type === 'group') {
        const n = (chat.members || []).length;
        return isEs ? `${n} miembros` : `${n} members`;
    }
    return '';
}

// 2026-09-23 chat audit C1 — shown in the thread pane while a selected
// chat exists only as a warm-cache row (the live list hasn't landed). The
// thread needs the live doc for its gates, so we wait here instead of
// rendering on partial data. Back is always available (the mobile list is
// hidden while a chat is selected); Retry appears if the live list failed.
function OpeningChatState({ isEs, failed, onRetry, onBack }) {
    return (
        <div className="flex-1 flex flex-col items-center justify-center text-center px-6 gap-3">
            {failed ? (
                <>
                    <div className="text-3xl">⚠️</div>
                    <div className="text-sm font-bold text-dd-text">
                        {isEs ? 'No se pudo abrir el chat' : "Couldn't open this chat"}
                    </div>
                    <div className="text-[12px] text-dd-text-2 max-w-xs">
                        {isEs ? 'Red lenta — intenta de nuevo.' : 'Network is slow — try again in a moment.'}
                    </div>
                    <button
                        onClick={onRetry}
                        className="px-4 py-2 rounded-lg bg-dd-green text-white text-sm font-bold hover:bg-dd-green-700 active:scale-95 transition shadow-sm"
                    >
                        ↻ {isEs ? 'Reintentar' : 'Retry'}
                    </button>
                </>
            ) : (
                <>
                    <div className="inline-block w-6 h-6 border-2 border-dd-line border-t-dd-green rounded-full animate-spin" />
                    <div className="text-sm text-dd-text-2">{isEs ? 'Abriendo chat…' : 'Opening chat…'}</div>
                </>
            )}
            <button
                onClick={onBack}
                className="md:hidden mt-1 px-4 py-2 rounded-full text-sm font-bold text-dd-text-2 hover:bg-dd-bg"
            >
                ← {isEs ? 'Volver a los chats' : 'Back to chats'}
            </button>
        </div>
    );
}

function EmptyState({ isEs, onStart }) {
    return (
        <div className="flex-1 flex flex-col items-center justify-center text-center px-6">
            <div className="text-6xl mb-4">💬</div>
            <div className="text-lg font-black text-dd-text mb-1">
                {isEs ? 'Elige un chat' : 'Pick a chat'}
            </div>
            <div className="text-sm text-dd-text-2 max-w-[280px] mb-4">
                {isEs
                    ? 'Mensajea a un compañero, un canal del equipo o crea un grupo.'
                    : 'Message a teammate, a team channel, or start a group.'}
            </div>
            <button
                onClick={onStart}
                className="px-4 py-2 rounded-full bg-dd-green text-white font-bold text-sm shadow-sm hover:bg-dd-green-700 active:scale-95 transition"
            >
                {isEs ? '+ Nuevo chat' : '+ New chat'}
            </button>
        </div>
    );
}

// Audience-filter predicate — moved to chat.js (2026-09-01) so the
// group auto-add sync and ChatSettingsModal share the exact predicate
// the picker chips use. Imported above as matchesAudienceFilter.

// ── New chat modal ──────────────────────────────────────────────
// Three modes: DM (pick 1) / Group (pick 2+) / Cancel.
// Group mode reveals a name + emoji input AFTER picking members.
function NewChatModal({
    isEs, staffName, staffList, viewer, viewerTier, isAdmin,
    existingChats, onClose, onCreated,
}) {
    const tx = (en, es) => isEs ? es : en;
    const [picked, setPicked] = useState([]); // staff names
    const [groupName, setGroupName] = useState('');
    const [groupEmoji, setGroupEmoji] = useState('💬');
    const [filter, setFilter] = useState('');
    // Role / location quick-filter pills shown above the candidate
    // list. Default 'all' = no narrowing. Andrew asked for these so
    // building a group chat is one tap to "just FOH-Webster please".
    const [audienceFilter, setAudienceFilter] = useState('all');
    // 2026-09-02 chat audit — the auto-add stamp is now EXPLICIT consent,
    // not a side effect of whichever browse chip was active at Create
    // (that silently turned a filter tap into permanent membership
    // policy). Managers/admins only; defaults OFF.
    const [autoAdd, setAutoAdd] = useState(false);
    // Location-scope the bare foh/boh keys to the creator's store for
    // non-admins (their candidate list is location-filtered, so the
    // sync must not widen the group beyond what they could pick).
    const scopedAudienceKey = useMemo(() => {
        const k = audienceFilter;
        if (isAdmin || !viewer?.location || viewer.location === 'both') return k;
        if (k === 'foh' || k === 'boh') return `${k}-${viewer.location}`;
        return k;
    }, [audienceFilter, isAdmin, viewer]);
    const [busy, setBusy] = useState(false);

    const candidates = useMemo(() => {
        // Location separation (2026-05-16): non-admin staff at a single
        // location only see same-location peers + 'both'-location staff
        // (owners + floaters). Admin sees everyone — they're the only
        // role allowed to start cross-location chats.
        const term = filter.trim().toLowerCase();
        const myLoc = viewer?.location;
        const sameLocation = (s) => {
            if (isAdmin) return true;             // admin sees all locations
            if (!myLoc || myLoc === 'both') return true; // floaters/admins
            if (s.location === 'both') return true;     // 'both' staff visible to everyone
            return s.location === myLoc;
        };
        return (staffList || [])
            .filter(s => s.name && s.name !== staffName)
            .filter(sameLocation)
            .filter(s => matchesAudienceFilter(s, audienceFilter))
            .filter(s => !term || s.name.toLowerCase().includes(term))
            .sort((a, b) => a.name.localeCompare(b.name));
    }, [staffList, staffName, filter, viewer, isAdmin, audienceFilter]);

    // Filter pills available to this viewer. Cross-location pills only
    // surface for admins (or floaters with location 'both') since
    // non-admin Webster staff never see Maryland candidates and a
    // "Maryland" pill would render an empty list.
    const filterChips = useMemo(() => {
        const myLoc = viewer?.location;
        const showCross = isAdmin || myLoc === 'both' || !myLoc;
        const base = [
            { key: 'all',       label: tx('All', 'Todos'),       emoji: '👥' },
            { key: 'foh',       label: 'FOH',                    emoji: '🪑' },
            { key: 'boh',       label: 'BOH',                    emoji: '👩‍🍳' },
            { key: 'managers',  label: tx('Mgrs', 'Gerentes'),   emoji: '🧑‍💼' },
        ];
        const cross = [
            { key: 'webster',      label: 'Webster',      emoji: '🏠' },
            { key: 'maryland',     label: 'Maryland',     emoji: '🏠' },
            { key: 'foh-webster',  label: 'FOH · Webster',  emoji: '🪑' },
            { key: 'foh-maryland', label: 'FOH · Maryland', emoji: '🪑' },
            { key: 'boh-webster',  label: 'BOH · Webster',  emoji: '👩‍🍳' },
            { key: 'boh-maryland', label: 'BOH · Maryland', emoji: '👩‍🍳' },
        ];
        return showCross ? [...base, ...cross] : base;
    }, [isEs, isAdmin, viewer]);

    const mode = picked.length <= 1 ? 'dm' : 'group';

    function toggle(name) {
        setPicked(prev => prev.includes(name) ? prev.filter(n => n !== name) : [...prev, name]);
    }

    // Are all currently-visible candidates already picked?
    const allVisibleSelected = candidates.length > 0
        && candidates.every(c => picked.includes(c.name));

    // Select-all / Clear-all toggle — operates on the CURRENT filter
    // result so "Webster" + tap "Select all" adds every Webster
    // staff. Stays additive: pressing "Select all" on a narrower
    // filter doesn't drop already-picked people outside the filter.
    function toggleSelectAllVisible() {
        const visibleNames = candidates.map(c => c.name);
        if (allVisibleSelected) {
            // Drop visible ones; keep anyone picked from prior filters.
            setPicked(prev => prev.filter(n => !visibleNames.includes(n)));
        } else {
            // Union: add every visible that isn't already in picked.
            setPicked(prev => Array.from(new Set([...prev, ...visibleNames])));
        }
    }

    async function handleCreate() {
        if (picked.length === 0 || busy) return;
        setBusy(true);
        try {
            if (mode === 'dm') {
                // Deterministic DM id — but first reuse a live DM for this
                // pair under ANY id (2026-08-11 chat forensics C6). After a
                // staff rename the deterministic id changes (names are
                // embedded in it), so without this lookup "New chat → same
                // person" forked the pair into a second thread.
                const other = picked[0];
                const id = (await findLiveDmId(staffName, other)) || dmDocId(staffName, other);
                const ref = doc(db, 'chats', id);
                const snap = await getDoc(ref);
                // 2026-07-26 platform audit H4: a soft-deleted DM (members
                // wiped + deletedAt) still EXISTS at the deterministic id,
                // so the exists() check alone permanently bricked that pair
                // — "New chat → same person" opened a dead doc nobody was a
                // member of. Resurrect it instead.
                const dead = snap.exists() &&
                    (snap.data()?.deletedAt || !(snap.data()?.members || []).length);
                if (!snap.exists() || dead) {
                    await setDoc(ref, {
                        type: 'dm',
                        members: [staffName, other],
                        admins: [],
                        createdBy: staffName,
                        createdByTier: viewerTier,
                        editTier: 'admin', // DMs aren't editable; nominal floor
                        ...(snap.exists() ? {} : { createdAt: serverTimestamp() }),
                        deletedAt: deleteField(),
                        deletedBy: deleteField(),
                        lastActivityAt: serverTimestamp(),
                    }, { merge: true });
                }
                onCreated(id);
            } else {
                // Group create — fill in editTier from creator's role tier.
                const finalName = groupName.trim() || picked.slice(0, 3).join(', ');
                const ref = await addDoc(collection(db, 'chats'), {
                    type: 'group',
                    name: finalName,
                    emoji: groupEmoji,
                    members: [staffName, ...picked],
                    // Group built through an audience chip follows that
                    // audience ONLY when the creator ticked the ✨ auto-add
                    // box (2026-09-02 audit — the old unconditional stamp
                    // turned a browse-chip tap into permanent membership
                    // policy). Key is location-scoped for non-admins so a
                    // Webster manager's FOH group can't back-fill Maryland
                    // staff. Changeable later in the group's settings.
                    ...(autoAdd && audienceFilter !== 'all' && (viewerTier === 'admin' || viewerTier === 'manager')
                        ? { autoAudience: scopedAudienceKey } : {}),
                    admins: [], // creator is implicit admin via createdBy
                    createdBy: staffName,
                    createdByTier: viewerTier,
                    editTier: viewerTier,
                    createdAt: serverTimestamp(),
                    lastActivityAt: serverTimestamp(),
                });
                onCreated(ref.id);
            }
        } catch (e) {
            console.warn('NewChatModal create failed:', e);
            toast(isEs ? 'No se pudo crear el chat.' : 'Could not create chat.', { kind: 'error' });
        } finally {
            setBusy(false);
        }
    }

    return (
        <ModalPortal>
        <div className="fixed inset-0 z-50 bg-black/50 flex items-end md:items-center justify-center" onClick={onClose}>
            <div
                className="bg-white w-full md:max-w-md md:rounded-2xl rounded-t-2xl flex flex-col max-h-[88vh] md:max-h-[80vh] shadow-xl"
                onClick={(e) => e.stopPropagation()}
            >
                {/* Drag handle (mobile) */}
                <div className="md:hidden flex justify-center pt-2 pb-1">
                    <div className="w-10 h-1 bg-dd-line rounded-full" />
                </div>
                {/* Header */}
                <div className="px-4 py-3 border-b border-dd-line flex items-center justify-between">
                    <h2 className="text-lg font-black text-dd-text">
                        {isEs ? 'Nuevo chat' : 'New chat'}
                    </h2>
                    <button onClick={onClose} className="w-8 h-8 rounded-full hover:bg-dd-bg flex items-center justify-center text-dd-text-2">
                        ✕
                    </button>
                </div>

                {/* Picked chips */}
                {picked.length > 0 && (
                    <div className="px-3 py-2 border-b border-dd-line flex flex-wrap gap-1.5 shrink-0 max-h-28 md:max-h-52 overflow-y-auto overscroll-contain">
                        {picked.map(n => (
                            <button
                                key={n}
                                onClick={() => toggle(n)}
                                className="px-2 py-1 rounded-full bg-dd-sage-50 border border-dd-green/30 text-xs font-bold text-dd-green-700 flex items-center gap-1"
                            >
                                {n} <span className="text-dd-green-700/60">×</span>
                            </button>
                        ))}
                    </div>
                )}

                {/* Group name + emoji (only when ≥2 picked) */}
                {mode === 'group' && (
                    <div className="px-3 py-2 border-b border-dd-line space-y-2 bg-dd-bg/40">
                        <div className="flex items-center gap-2">
                            <EmojiPicker value={groupEmoji} onChange={setGroupEmoji} />
                            <input
                                type="text"
                                value={groupName}
                                onChange={(e) => setGroupName(e.target.value)}
                                placeholder={isEs ? 'Nombre del grupo' : 'Group name'}
                                className="flex-1 px-3 py-2 rounded-lg bg-white border border-dd-line text-sm focus:outline-none focus:ring-2 focus:ring-dd-green/30"
                                maxLength={40}
                            />
                        </div>
                        <div className="text-[11px] text-dd-text-2 px-1">
                            {isEs
                                ? `Solo ${viewerTier === 'admin' ? 'admins' : viewerTier === 'manager' ? 'managers y admins' : 'tú y los admins'} podrán editar este grupo.`
                                : `Only ${viewerTier === 'admin' ? 'admins' : viewerTier === 'manager' ? 'managers and admins' : 'you and admins'} can edit this group.`}
                        </div>
                        {audienceFilter !== 'all' && (viewerTier === 'admin' || viewerTier === 'manager') && (
                            <label className="flex items-center gap-2 px-1 py-1 cursor-pointer">
                                <input type="checkbox" checked={autoAdd}
                                    onChange={(e) => setAutoAdd(e.target.checked)}
                                    className="w-4 h-4" />
                                <span className="text-[12px] font-bold text-dd-text">
                                    ✨ {isEs
                                        ? `Auto-agregar personal nuevo de ${audienceAutoLabel(scopedAudienceKey, true)}`
                                        : `Auto-add new ${audienceAutoLabel(scopedAudienceKey, false)} staff`}
                                </span>
                            </label>
                        )}
                    </div>
                )}

                {/* Audience filter pills — horizontal scrollable strip
                    so "FOH Webster only" / "BOH Maryland only" / etc.
                    is one tap. Cross-location pills hidden for
                    non-admin staff at a single location. */}
                <div className="px-3 pt-2 pb-1 border-b border-dd-line/60 shrink-0 overflow-x-auto scrollbar-thin">
                    <div className="flex gap-1.5 w-max">
                        {filterChips.map(c => (
                            <button
                                key={c.key}
                                onClick={() => setAudienceFilter(c.key)}
                                className={`shrink-0 inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-bold border transition active:scale-95 ${audienceFilter === c.key
                                    ? 'bg-dd-green text-white border-dd-green shadow-sm'
                                    : 'bg-white text-dd-text-2 border-dd-line hover:bg-dd-bg'}`}
                            >
                                <span>{c.emoji}</span>
                                <span>{c.label}</span>
                            </button>
                        ))}
                    </div>
                </div>

                {/* Search */}
                <div className="px-3 py-2 border-b border-dd-line shrink-0">
                    <input
                        type="search"
                        value={filter}
                        onChange={(e) => setFilter(e.target.value)}
                        placeholder={isEs ? 'Buscar persona…' : 'Search staff…'}
                        className="w-full px-3 py-2 rounded-lg bg-dd-bg border border-dd-line text-sm focus:outline-none focus:ring-2 focus:ring-dd-green/30"
                    />
                </div>

                {/* Select-all bar — only appears when there's something
                    to bulk-pick. Always visible (not just when filtered)
                    so the affordance is consistent: count on the left,
                    toggle on the right. */}
                {candidates.length > 0 && (
                    <div className="px-3 py-1.5 border-b border-dd-line/60 bg-dd-bg/40 flex items-center justify-between shrink-0">
                        <span className="text-[11px] font-bold text-dd-text-2 tabular-nums">
                            {candidates.length} {candidates.length === 1
                                ? tx('person shown', 'persona')
                                : tx('people shown', 'personas')}
                        </span>
                        <button
                            onClick={toggleSelectAllVisible}
                            className={`px-2.5 py-1 rounded-full text-[11px] font-black border transition active:scale-95 ${allVisibleSelected
                                ? 'bg-white text-red-700 border-red-200 hover:bg-red-50'
                                : 'bg-dd-green text-white border-dd-green hover:bg-dd-green-700'}`}
                        >
                            {allVisibleSelected
                                ? `✕ ${tx('Clear all', 'Quitar todos')}`
                                : `✓ ${tx('Select all', 'Seleccionar todos')}`}
                        </button>
                    </div>
                )}

                {/* Candidate list */}
                <div className="flex-1 overflow-y-auto">
                    {candidates.map(s => {
                        const on = picked.includes(s.name);
                        return (
                            <button
                                key={s.name}
                                onClick={() => toggle(s.name)}
                                className="w-full flex items-center gap-3 px-3 py-2.5 border-b border-dd-line/60 hover:bg-dd-bg text-left"
                            >
                                <span className="inline-flex items-center justify-center w-10 h-10 rounded-full bg-dd-charcoal text-white text-sm font-black shrink-0">
                                    {(s.name.split(' ').map(p => p[0]).slice(0, 2).join('') || '?').toUpperCase()}
                                </span>
                                <span className="flex-1 min-w-0">
                                    <span className="block text-sm font-bold text-dd-text truncate">{s.name}</span>
                                    {s.role && (
                                        <span className="block text-[11px] text-dd-text-2 truncate">{s.role}</span>
                                    )}
                                </span>
                                <span className={`w-5 h-5 rounded border-2 flex items-center justify-center shrink-0 ${on ? 'bg-dd-green border-dd-green text-white' : 'border-dd-line'}`}>
                                    {on ? '✓' : ''}
                                </span>
                            </button>
                        );
                    })}
                    {candidates.length === 0 && (
                        <div className="px-4 py-8 text-center text-sm text-dd-text-2">
                            {isEs ? 'Sin resultados' : 'No matches'}
                        </div>
                    )}
                </div>

                {/* Footer */}
                <div className="px-3 py-3 border-t border-dd-line flex items-center justify-between gap-3 shrink-0">
                    <span className="text-xs text-dd-text-2">
                        {picked.length === 0
                            ? (isEs ? 'Elige al menos 1 persona' : 'Pick at least 1 person')
                            : (mode === 'dm'
                                ? (isEs ? 'Mensaje directo (1 a 1)' : 'Direct message (1-on-1)')
                                : `${isEs ? 'Grupo' : 'Group'} · ${picked.length + 1} ${isEs ? 'miembros' : 'members'}`)}
                    </span>
                    <button
                        onClick={handleCreate}
                        disabled={picked.length === 0 || busy}
                        className="px-4 py-2 rounded-full bg-dd-green text-white font-bold text-sm shadow-sm disabled:opacity-40 disabled:cursor-not-allowed hover:bg-dd-green-700"
                    >
                        {busy ? (isEs ? 'Creando…' : 'Creating…') : (isEs ? 'Crear' : 'Create')}
                    </button>
                </div>
            </div>
        </div>
        </ModalPortal>
    );
}

// Tiny emoji popover for group icon. Not exhaustive — just the most
// useful "team" emoji so it's a single tap to pick something fitting.
function EmojiPicker({ value, onChange }) {
    const [open, setOpen] = useState(false);
    const opts = ['💬', '👥', '🍜', '🍣', '🥗', '🔥', '🧊', '🎉', '⭐', '📣', '🪑', '👩‍🍳', '🧹', '🚚', '💰', '🚨'];
    return (
        <div className="relative">
            <button
                type="button"
                onClick={() => setOpen(o => !o)}
                className="w-10 h-10 rounded-lg bg-white border border-dd-line text-xl flex items-center justify-center shrink-0 hover:bg-dd-bg"
            >
                {value}
            </button>
            {open && (
                <div className="absolute top-full left-0 mt-1 z-10 bg-white border border-dd-line rounded-xl shadow-lg p-2 grid grid-cols-8 gap-1 w-[280px]">
                    {opts.map(e => (
                        <button
                            key={e}
                            type="button"
                            onClick={() => { onChange(e); setOpen(false); }}
                            className="w-8 h-8 rounded hover:bg-dd-bg text-lg flex items-center justify-center"
                        >
                            {e}
                        </button>
                    ))}
                </div>
            )}
        </div>
    );
}

// ── Action sheet for chat-list long-press ───────────────────────
// Bottom-sheet on mobile, centered modal on desktop. Shows the chat
// title up top and a list of actions — currently Delete + Open
// settings (more later: mute, pin-to-top, mark-read).
//
// Delete here = soft delete (clear members + set deletedAt). The
// settings modal has the danger-zone for hard-delete and channel-
// reset cases.
function ChatListActionSheet({ chat, viewer, isAdmin, staffName, isEs, onClose, onDeleted, onOpenSettings }) {
    const tx = (en, es) => isEs ? es : en;
    const [busy, setBusy] = useState(false);
    const candelete = canDeleteChat(chat, viewer, isAdmin);
    const name = chatDisplayName(chat, staffName);

    async function handleDelete() {
        if (!candelete || busy) return;
        const typeLabel = chat.type === 'channel'
            ? tx('channel (will auto-recreate)', 'canal (se recreará)')
            : chat.type === 'dm'
            ? tx('DM', 'DM')
            : tx('chat', 'chat');
        if (!window.confirm(tx(
            `Delete this ${typeLabel}? Disappears for everyone. Messages stay in audit log.`,
            `¿Eliminar este ${typeLabel}? Desaparece para todos. Mensajes en log.`
        ))) return;
        setBusy(true);
        try {
            await updateDoc(doc(db, 'chats', chat.id), {
                members: [],
                deletedAt: serverTimestamp(),
                deletedBy: staffName,
            });
            recordAudit({
                action: 'chat.delete.soft',
                actorName: staffName,
                actorId: viewer?.id,
                targetType: 'chat',
                targetId: chat.id,
                details: {
                    chatType: chat.type,
                    chatName: chat.name || null,
                    channelKey: chat.channelKey || null,
                    via: 'long_press',
                },
            });
            onDeleted();
        } catch (e) {
            console.warn('chat delete failed:', e);
            toast(tx('Delete failed', 'Error al eliminar'), { kind: 'error' });
        } finally {
            setBusy(false);
        }
    }

    return (
        <ModalPortal>
        <div className="fixed inset-0 z-50 bg-black/50 flex items-end md:items-center justify-center" onClick={onClose}>
            <div className="bg-white w-full md:max-w-sm md:rounded-2xl rounded-t-2xl p-2 shadow-xl" onClick={(e) => e.stopPropagation()}>
                <div className="md:hidden flex justify-center pt-1 pb-2">
                    <div className="w-10 h-1 bg-dd-line rounded-full" />
                </div>
                <div className="px-3 py-2 border-b border-dd-line mb-1">
                    <div className="text-[11px] font-bold uppercase tracking-widest text-dd-text-2">{tx('Chat actions', 'Acciones')}</div>
                    <div className="text-sm font-black text-dd-text truncate">{name}</div>
                </div>
                <button
                    onClick={onOpenSettings}
                    className="w-full flex items-center gap-3 px-4 py-3 rounded-xl hover:bg-dd-bg text-left"
                >
                    <span className="text-xl">👥</span>
                    <span className="flex-1">
                        <span className="block font-bold text-dd-text">{tx('Manage members', 'Gestionar miembros')}</span>
                        <span className="block text-[11px] text-dd-text-2">{tx('Add or remove staff, rename, etc.', 'Añadir/quitar, renombrar, etc.')}</span>
                    </span>
                </button>
                {candelete && (
                    <button
                        onClick={handleDelete}
                        disabled={busy}
                        className="w-full flex items-center gap-3 px-4 py-3 rounded-xl hover:bg-red-50 text-left text-red-700 font-bold disabled:opacity-50"
                    >
                        <span className="text-xl">🗑</span>
                        <span>{busy ? tx('Deleting…', 'Eliminando…') : tx('Delete chat', 'Eliminar chat')}</span>
                    </button>
                )}
                <button
                    onClick={onClose}
                    className="w-full px-4 py-3 mt-1 text-sm font-bold text-dd-text-2 border-t border-dd-line"
                >
                    {tx('Cancel', 'Cancelar')}
                </button>
            </div>
        </div>
        </ModalPortal>
    );
}
