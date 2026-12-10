// In-app notification banner (Andrew 2026-12-10): "when I'm inside the app
// and someone sends a chat or any notification, pop it up like the phone
// does, so it's not missed." Driven by the same /notifications stream as the
// bell (AppDataContext), so it works on every device whether or not push is
// set up there. Tap = same as tapping the row in the bell drawer.
import { useEffect, useRef, useState } from 'react';
import { db } from '../firebase';
import { doc, updateDoc } from 'firebase/firestore';
import { watchdogWrite } from '../data/firestoreRevive';
import { useAppData } from './AppDataContext';
import { metaForKind, deepLinkFor } from './NotificationsDrawer';
import { getOpenChatId } from '../data/openChat';

export const FRESH_MS = 2 * 60 * 1000; // older than this = backlog, never pops
const SHOW_MS = 6000;

function createdMs(n) {
    const c = n?.createdAt;
    if (c == null) return null; // pending server timestamp = just written
    if (typeof c.toMillis === 'function') return c.toMillis();
    if (typeof c.seconds === 'number') return c.seconds * 1000;
    const v = Number(c);
    return Number.isFinite(v) ? v : null;
}

// Pure (unit-tested): which notifications should pop now.
export function pickNewBanners(list, seen, nowMs, openChatId) {
    const out = [];
    for (const n of Array.isArray(list) ? list : []) {
        if (!n || !n.id || seen.has(n.id) || n.read) continue;
        const ms = createdMs(n);
        if (ms != null && nowMs - ms > FRESH_MS) continue;
        if (n.chatId && openChatId && String(n.chatId) === String(openChatId)) continue;
        out.push(n);
    }
    return out;
}

export default function InAppNotificationBanner({ language = 'en', onNavigate }) {
    const isEs = language === 'es';
    const { notifications } = useAppData();
    const seenRef = useRef(new Set());
    const [banner, setBanner] = useState(null); // { item, more }
    const timerRef = useRef(null);
    // iPhone-style motion: slides down in, swipe UP to dismiss.
    const [dy, setDy] = useState(0);          // finger drag (≤ 0)
    const [phase, setPhase] = useState('in'); // 'enter' | 'in' | 'leave'
    const dragRef = useRef(null);             // { y0, moved }
    const [dragging, setDragging] = useState(false);
    const showingRef = useRef(false);
    const startTimer = () => { clearTimeout(timerRef.current); timerRef.current = setTimeout(() => leave(), SHOW_MS); };
    const leave = () => {
        clearTimeout(timerRef.current);
        setPhase('leave');
        timerRef.current = setTimeout(() => { showingRef.current = false; setBanner(null); setDy(0); setPhase('in'); }, 220);
    };

    useEffect(() => {
        const fresh = pickNewBanners(notifications, seenRef.current, Date.now(), getOpenChatId());
        for (const n of notifications || []) if (n?.id) seenRef.current.add(n.id);
        if (fresh.length === 0) return;
        // The list is newest-first; show the newest, count the rest.
        if (!showingRef.current) {
            setPhase('enter');
            requestAnimationFrame(() => requestAnimationFrame(() => setPhase('in')));
        }
        showingRef.current = true;
        setBanner((b) => ({ item: fresh[0], more: (b ? b.more + 1 : 0) + fresh.length - 1 }));
        setDy(0);
        startTimer();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [notifications]);
    useEffect(() => () => clearTimeout(timerRef.current), []);

    if (!banner) return null;
    const n = banner.item;
    const title = (isEs ? (n.titleEs || n.title) : (n.titleEn || n.title)) || 'DD Mau';
    const body = (isEs ? (n.bodyEs || n.body) : (n.bodyEn || n.body)) || '';
    const meta = metaForKind(n.type || n.kind || '');
    const close = () => leave();
    const open = () => {
        if (dragRef.current?.moved) return; // that was a swipe, not a tap
        close();
        if (!n.read) watchdogWrite(updateDoc(doc(db, 'notifications', n.id), { read: true })).catch(() => {});
        let target = deepLinkFor(n);
        if (target === 'chat' && n.chatId) target = `chat:${n.chatId}`;
        if (target && onNavigate) onNavigate(target);
    };
    const onTouchStart = (e) => {
        dragRef.current = { y0: e.touches[0].clientY, moved: false };
        setDragging(true);
        clearTimeout(timerRef.current);
    };
    const onTouchMove = (e) => {
        const d = dragRef.current;
        if (!d) return;
        const delta = e.touches[0].clientY - d.y0;
        if (Math.abs(delta) > 8) d.moved = true;
        setDy(Math.min(0, delta)); // only follows the finger upward
    };
    const onTouchEnd = () => {
        const d = dragRef.current;
        setDragging(false);
        if (d && dy < -30) leave();
        else { setDy(0); startTimer(); }
        // keep `moved` until the click that follows this touch is ignored
        setTimeout(() => { dragRef.current = null; }, 50);
    };
    const offscreen = phase !== 'in';
    return (
        <div role="status" aria-live="polite"
            className="fixed z-[70] left-2 right-2 sm:left-auto sm:right-4 sm:w-[400px]"
            onTouchStart={onTouchStart} onTouchMove={onTouchMove} onTouchEnd={onTouchEnd} onTouchCancel={onTouchEnd}
            style={{
                top: 'calc(env(safe-area-inset-top) + 8px)',
                transform: offscreen ? 'translateY(calc(-100% - 24px))' : `translateY(${dy}px)`,
                transition: dragging ? 'none' : 'transform 220ms ease-out',
                touchAction: 'none',
            }}>
            <div className="flex items-start gap-3 rounded-2xl bg-white/95 backdrop-blur shadow-2xl border border-dd-line px-3 py-3">
                <button type="button" onClick={open} className="flex items-start gap-3 flex-1 min-w-0 text-left">
                    <span className={`shrink-0 w-9 h-9 rounded-xl flex items-center justify-center text-lg ${meta?.tone || 'bg-dd-bg'}`}>{meta?.icon || '🔔'}</span>
                    <span className="flex-1 min-w-0">
                        <span className="block text-sm font-black text-dd-text truncate">{title}</span>
                        {body ? <span className="block text-[13px] text-dd-text-2 line-clamp-2 break-words">{body}</span> : null}
                        {banner.more > 0 ? (
                            <span className="block text-[11px] font-bold text-dd-green-700 mt-0.5">
                                {isEs ? `+${banner.more} más en 🔔` : `+${banner.more} more in 🔔`}
                            </span>
                        ) : null}
                    </span>
                </button>
                {/* Mouse users can't swipe — × only where there's hover. */}
                <button type="button" onClick={close} aria-label={isEs ? 'Cerrar' : 'Close'}
                    className="hidden [@media(hover:hover)]:block shrink-0 w-7 h-7 rounded-full text-dd-text-2 hover:bg-dd-bg text-lg leading-none">×</button>
            </div>
        </div>
    );
}
