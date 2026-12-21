// ChatEmojiPicker — compact emoji picker for the chat composer.
//
// Why a custom picker vs. native OS emoji keyboard:
//   • OS keyboard requires the staff to know about it (long-press
//     globe icon on iOS, etc.) — discoverability is bad.
//   • A visible 😀 button next to send is unmissable.
//   • We can bias the catalog toward restaurant-relevant emojis
//     (food, kitchen, service) instead of the generic 1,800-emoji
//     iOS firehose.
//   • Recent-emoji row lets repeat use be one tap instead of
//     scrolling.
//
// Shape: bottom-sheet on mobile (slides up from the composer),
// inline popover on md+. Tapping an emoji fires onPick(emoji) — the
// parent inserts at the textarea's cursor position and (depending on
// keepOpen) closes the picker or leaves it open for multi-pick.
//
// Recent-emoji storage: localStorage key 'ddmau:chat:emoji:recent'
// — a JSON array, most-recent-first, capped at 16. We dedupe on
// insert and trim to the cap.

import { useEffect, useMemo, useRef, useState } from 'react';

const STORAGE_KEY = 'ddmau:chat:emoji:recent';
const RECENT_CAP = 16;

// Curated restaurant-relevant emoji set. Each category is a flat
// array; we lay them out in a wrapping grid. Order = visual priority
// (most common first in each category). NOT exhaustive — the goal is
// "you can find what you need in 2 seconds", not "every emoji ever".
const CATEGORIES = [
    {
        key: 'reactions',
        en: '😊 Reactions',
        es: '😊 Reacciones',
        emojis: [
            '👍', '👎', '❤️', '🙏', '👏', '🙌', '✅', '❌',
            '😂', '😅', '😊', '😍', '😎', '🥺', '😢', '😡',
            '😮', '🤔', '💯', '🔥', '✨', '🎉', '🥳', '💪',
            '👋', '🤝', '🫶', '✊', '🤞', '✌️', '🤘', '👌',
        ],
    },
    {
        key: 'food',
        en: '🍜 Food & drink',
        es: '🍜 Comida y bebida',
        emojis: [
            '🍜', '🍲', '🍛', '🍚', '🥢', '🍴', '🥄', '🍽️',
            '🍗', '🍖', '🥩', '🍤', '🦐', '🐟', '🦀', '🥟',
            '🥬', '🍅', '🧅', '🧄', '🥕', '🌶️', '🍋', '🍎',
            '🥚', '🧀', '🥛', '🍞', '🍳', '🥗', '🍝', '🌮',
            '☕', '🍵', '🥤', '🧃', '🍺', '🍷', '🍹', '🧊',
        ],
    },
    {
        key: 'kitchen',
        en: '🔪 Kitchen & service',
        es: '🔪 Cocina y servicio',
        emojis: [
            '🔪', '🔥', '🌡️', '⏲️', '⏰', '🧂', '🥡', '📦',
            '🧊', '🧽', '🧼', '🧴', '🧤', '🥽', '🪣', '🧹',
            '👨‍🍳', '👩‍🍳', '🧑‍🍳', '💁', '🛎️', '📋', '📝', '📞',
            '🏪', '🏬', '🚪', '🚽', '🚰', '💡', '🪑', '🛒',
        ],
    },
    {
        key: 'ops',
        en: '🚨 Ops & alerts',
        es: '🚨 Operaciones',
        emojis: [
            '🚨', '🛑', '⚠️', '🔧', '🔨', '⚙️', '🔌', '💧',
            '📅', '🗓️', '⏰', '⏱️', '⏳', '🆘', '🔔', '🔕',
            '📣', '📢', '📊', '📈', '📉', '💰', '💵', '🧾',
            '🤒', '🤕', '🤧', '😷', '💊', '🩹', '🚑', '🏥',
        ],
    },
    {
        key: 'symbols',
        en: '✅ Symbols',
        es: '✅ Símbolos',
        emojis: [
            '✅', '❎', '❌', '➕', '➖', '✖️', '➗', '🟰',
            '❓', '❗', '⁉️', '‼️', '💯', '🔢', '#️⃣', '*️⃣',
            '⬆️', '⬇️', '⬅️', '➡️', '↗️', '↘️', '↖️', '↙️',
            '🔵', '🟢', '🟡', '🟠', '🔴', '🟣', '⚫', '⚪',
        ],
    },
    {
        key: 'faces',
        en: '😀 Faces',
        es: '😀 Caras',
        emojis: [
            '😀', '😃', '😄', '😁', '😆', '🤣', '🙂', '🙃',
            '😉', '😇', '🥰', '😘', '😋', '😛', '😜', '🤪',
            '🤗', '🤭', '🤫', '🤐', '😐', '😑', '😶', '😏',
            '😒', '🙄', '😬', '😌', '😔', '😪', '😴', '🥱',
            '🤯', '🥵', '🥶', '😵', '😕', '😟', '🙁', '😯',
            '😳', '😨', '😰', '😥', '😭', '😱', '😖', '😩',
            '😤', '😠', '🤬', '😈', '💀', '🤡', '👻', '🤖',
        ],
    },
    {
        key: 'people',
        en: '🙋 People & hands',
        es: '🙋 Personas y manos',
        emojis: [
            '🙋', '🙆', '🙅', '🤷', '🤦', '🙇', '💆', '🏃',
            '🚶', '🧍', '🕺', '💃', '👯', '🧑‍🤝‍🧑', '👪', '👶',
            '👆', '👇', '👈', '👉', '☝️', '✋', '🤚', '🖐️',
            '🖖', '🤙', '💅', '✍️', '🤳', '👀', '👂', '🧠',
        ],
    },
    {
        key: 'hearts',
        en: '❤️ Hearts & fun',
        es: '❤️ Corazones',
        emojis: [
            '❤️', '🧡', '💛', '💚', '💙', '💜', '🖤', '🤍',
            '💕', '💖', '💗', '💓', '💔', '❣️', '💘', '💝',
            '🎂', '🍰', '🧁', '🎁', '🎈', '🎊', '🏆', '🥇',
            '⭐', '🌟', '💫', '☀️', '🌈', '❄️', '⛄', '🎄',
        ],
    },
    {
        key: 'animals',
        en: '🐶 Animals & nature',
        es: '🐶 Animales',
        emojis: [
            '🐶', '🐱', '🐭', '🐰', '🦊', '🐻', '🐼', '🐨',
            '🐯', '🦁', '🐮', '🐷', '🐸', '🐵', '🐔', '🐧',
            '🐝', '🦋', '🐢', '🐍', '🐙', '🐬', '🐳', '🦄',
            '🌸', '🌹', '🌻', '🌴', '🌵', '🍀', '🍁', '🌙',
        ],
    },
    {
        key: 'things',
        en: '🚗 Travel & things',
        es: '🚗 Viajes y cosas',
        emojis: [
            '🚗', '🚕', '🚙', '🚚', '🚲', '✈️', '🏠', '🏢',
            '📱', '💻', '🖨️', '📷', '🎵', '🎧', '📺', '🔋',
            '🔑', '🔒', '🔓', '✂️', '📎', '📌', '🗑️', '💬',
            '⚽', '🏀', '🏈', '⚾', '🎮', '🎲', '🎯', '🏖️',
        ],
    },
];

export default function ChatEmojiPicker({
    language = 'en', onPick, onClose, keepOpen = true,
}) {
    const isEs = language === 'es';
    const tx = (en, es) => (isEs ? es : en);

    const [recent, setRecent] = useState(() => loadRecent());
    // Recent is fixed for the life of the picker: re-sorting it on every
    // tap would shift the list under the user's finger. Picks still save
    // to disk right away and show next time the picker opens.
    const [shownRecent] = useState(() => loadRecent());
    const [tab, setTab] = useState(shownRecent.length > 0 ? 'recent' : 'reactions');
    const scrollRef = useRef(null);
    const sectionRefs = useRef({});
    const tabRefs = useRef({});

    // Persist recent on every change. The mutation happens in handlePick
    // — this just mirrors it to disk.
    useEffect(() => {
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(recent));
        } catch {}
    }, [recent]);

    function handlePick(emoji) {
        onPick?.(emoji);
        // Move emoji to the front of recent, dedupe, trim.
        setRecent(prev => {
            const filtered = prev.filter(e => e !== emoji);
            const next = [emoji, ...filtered].slice(0, RECENT_CAP);
            return next;
        });
        if (!keepOpen) onClose?.();
    }

    // Every group in one list that scrolls (Andrew 2026-12-21: "the
    // emojis are not scrollable"). Before, a tab showed one group that
    // always fit in the box, so there was nothing to scroll.
    const sections = useMemo(() => {
        const list = CATEGORIES.map(c => ({ key: c.key, label: isEs ? c.es : c.en, emojis: c.emojis }));
        if (shownRecent.length > 0) list.unshift({ key: 'recent', label: tx('🕐 Recent', '🕐 Reciente'), emojis: shownRecent });
        return list;
    }, [isEs, shownRecent]); // eslint-disable-line react-hooks/exhaustive-deps

    // Tap a group name → scroll the list to that group.
    function jumpTo(key) {
        const box = scrollRef.current, sec = sectionRefs.current[key];
        setTab(key);
        if (box && sec) box.scrollTo({ top: sec.offsetTop, behavior: 'smooth' });
    }

    // While scrolling, light up the group you're looking at.
    function onScroll() {
        const box = scrollRef.current;
        if (!box) return;
        let cur = sections[0]?.key;
        for (const sec of sections) {
            const el = sectionRefs.current[sec.key];
            if (el && el.offsetTop <= box.scrollTop + 8) cur = sec.key;
        }
        if (box.scrollTop + box.clientHeight >= box.scrollHeight - 2) cur = sections[sections.length - 1]?.key;
        if (cur && cur !== tab) setTab(cur);
    }

    // Keep the lit-up group name visible in the sideways tab row.
    useEffect(() => {
        const t = tabRefs.current[tab];
        const row = t?.parentElement;
        if (!t || !row) return;
        const left = t.offsetLeft - row.offsetLeft, right = left + t.offsetWidth;
        if (left < row.scrollLeft) row.scrollTo({ left: Math.max(0, left - 8), behavior: 'smooth' });
        else if (right > row.scrollLeft + row.clientWidth) row.scrollTo({ left: right - row.clientWidth + 8, behavior: 'smooth' });
    }, [tab]);

    return (
        <>
            {/* Backdrop for click-outside-to-close. Transparent — we
                don't want to obscure the chat thread while picking. */}
            <div className="fixed inset-0 z-40" onClick={onClose} />
            {/* Picker panel. Anchored above the composer on mobile,
                full-width up to 480px. On md+, a popover (fixed
                bottom-right). Both share the same internal layout. */}
            <div className="fixed inset-x-0 bottom-0 z-50 bg-white border-t border-dd-line shadow-2xl md:inset-x-auto md:right-4 md:bottom-20 md:w-[420px] md:rounded-2xl md:border md:border-dd-line"
                style={{ paddingBottom: 'env(safe-area-inset-bottom)' }}>
                {/* Header: category tabs (scrollable) + close */}
                <div className="flex items-center gap-1 px-2 py-2 border-b border-dd-line overflow-x-auto scrollbar-thin">
                    {sections.map(sec => (
                        <TabButton
                            key={sec.key}
                            buttonRef={(el) => { tabRefs.current[sec.key] = el; }}
                            label={sec.label}
                            active={tab === sec.key}
                            onClick={() => jumpTo(sec.key)}
                        />
                    ))}
                    <div className="flex-1" />
                    <button
                        onClick={onClose}
                        className="w-8 h-8 rounded-full hover:bg-dd-bg flex items-center justify-center text-dd-text-2 shrink-0"
                        aria-label={tx('Close', 'Cerrar')}
                    >
                        ✕
                    </button>
                </div>
                {/* Emoji list — every group, one after another, scrolls up
                    and down with a finger. Large tap targets (8 across).
                    Height is capped so the chat stays visible above it. */}
                <div ref={scrollRef} onScroll={onScroll}
                     className="relative px-2 pb-2 overflow-y-auto"
                     style={{ maxHeight: 'min(320px, 45vh)', overscrollBehavior: 'contain', touchAction: 'pan-y', WebkitOverflowScrolling: 'touch' }}
                     data-testid="emoji-scroll">
                    {sections.map(sec => (
                        <section key={sec.key} ref={(el) => { sectionRefs.current[sec.key] = el; }} aria-label={sec.label}>
                            <h3 className="sticky top-0 z-[1] bg-white pt-2 pb-1 text-[11px] font-bold text-dd-text-2">{sec.label}</h3>
                            <div className="grid grid-cols-8 gap-1">
                                {sec.emojis.map((e, i) => (
                                    <button
                                        key={`${sec.key}_${e}_${i}`}
                                        onClick={() => handlePick(e)}
                                        className="aspect-square flex items-center justify-center text-2xl rounded-lg hover:bg-dd-bg active:scale-110 transition"
                                        aria-label={e}
                                    >
                                        {e}
                                    </button>
                                ))}
                            </div>
                        </section>
                    ))}
                </div>
            </div>
        </>
    );
}

function TabButton({ label, active, onClick, buttonRef }) {
    return (
        <button
            ref={buttonRef}
            onClick={onClick}
            className={`px-2.5 py-1 rounded-full text-[11px] font-bold shrink-0 transition ${active
                ? 'bg-dd-green text-white'
                : 'bg-dd-bg text-dd-text-2 hover:bg-dd-line/40'}`}
        >
            {label}
        </button>
    );
}

function loadRecent() {
    try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (!raw) return [];
        const arr = JSON.parse(raw);
        return Array.isArray(arr) ? arr.slice(0, RECENT_CAP) : [];
    } catch {
        return [];
    }
}
