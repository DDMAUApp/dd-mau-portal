// PrintLabelModal — preview + print a date-code prep label.
//
// Andrew 2026-05-20 — first surface for the Epson TM-L100 label
// printer rollout. Reusable so we can wire the same modal into
// Recipes, Operations inventory, Catering, etc. without rebuilding
// the preview each time.
//
// Props:
//   recipe       — recipe-shaped object (titleEn, titleEs, allergens,
//                  ingredientsEn). Used for the label content.
//   location     — 'webster' | 'maryland'. Picks the printer.
//   staffName    — viewer name, stamped onto "By: ..."
//   language     — 'en' | 'es' for the bilingual label content.
//   onClose      — close callback.
//
// State:
//   shelfLifeDays — adjustable in 1-day increments (1..60). Defaults
//                   from the recipe via resolveShelfLifeDays().
//   notes         — short free-text added below the ingredients
//                   ("batch #3", "double the chili", etc.).
//
// Print flow:
//   1. User taps "Print label" → calls printPrepLabel().
//   2. Toast on success ("Printed!") or failure ("No printer / offline /
//      CORS / etc." — we surface the underlying error so misconfig is
//      diagnosable from the staff side without devtools).

import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from '../toast';
import ModalPortal from './ModalPortal';
import { ALLERGEN_ORDER, allergenLabel } from '../data/allergens';
import {
    buildLabelPayload,
    resolveShelfLifeDays,
    subscribePrinterConfig,
    printPrepLabel,
    warmPrintConfigs,
    subscribePrinterWarmState,
    prefetchPdfLib,
    getCachedPrinterConfig,
    pendingPrintCount,
    isItemPrintPending,
    resolveLabelFormatForKind,
    prepDateFromPick,
    prepDateWithTime,
} from '../data/labelPrinting';
import { subscribeLabelFormat, getCachedLabelFormat, DEFAULT_LABEL_FORMAT } from '../data/labelFormat';
import { stickerKey, getRememberedCopies, rememberCopies } from '../data/stickerPrefs';
import { printErrorToHuman } from '../data/printErrors';

// MM/DD/YY — the plain date sticker's name (same format the Stickers page
// button shows). Follows the prep date, so changing the date never prints
// two different dates on one sticker (2026-12-22).
function fmtStickerDate(d) {
    const x = d instanceof Date && !isNaN(d) ? d : new Date();
    return `${String(x.getMonth() + 1).padStart(2, '0')}/${String(x.getDate()).padStart(2, '0')}/${String(x.getFullYear()).slice(-2)}`;
}

// Props:
//   recipe       — recipe-shaped object (titleEn, titleEs, allergens,
//                  ingredientsEn). Used for the label content when
//                  editable=false.
//   editable     — when true, the title field becomes an editable
//                  input and allergens become checkboxes. Lets the
//                  same modal handle ad-hoc inventory labels ("opened
//                  case of lettuce") without needing a recipe upstream.
//                  Andrew 2026-05-20.
//   location     — 'webster' | 'maryland'. Picks the printer.
//   staffName    — viewer name, stamped onto "By: ..."
//   language     — 'en' | 'es' for the bilingual label content.
//   onClose      — close callback.
//   onPrinted    — optional; called with the exact print arguments once a
//                  print is sent (the Stickers page uses it for 🔁 Print again).
export default function PrintLabelModal({
    recipe,
    editable = false,
    location,
    staffName,
    language = 'en',
    source = 'recipe',  // 'recipe' | 'datestickers' | 'operations'
    onClose,
    onPrinted,
}) {
    const isEs = language === 'es';
    const tx = (en, es) => (isEs ? es : en);

    // Label formats — declared FIRST because the shelf-life default below
    // reads them (TDZ lesson: state must exist above any hook that reads
    // it). Seeded from the print path's live-mirror cache (2026-09-23 M5)
    // so the first frame already shows the SAVED format, not defaults.
    // 2026-07-30: each printer has its OWN saved format (subscriptions and
    // the Brother-toggle selection further down).
    const [epsonFormat, setEpsonFormat] = useState(() => getCachedLabelFormat('epson') || { ...DEFAULT_LABEL_FORMAT });
    const [brotherFormat, setBrotherFormat] = useState(() => getCachedLabelFormat('brother') || { ...DEFAULT_LABEL_FORMAT });

    // Shelf-life default: the item's own life → its category's → the Label
    // Format "Default shelf life (days)" (2026-09-23 M5 — that setting used
    // to be unreachable). Initial value uses the Epson format (the Brother
    // toggle starts OFF); `defaultDays` below follows the selected printer.
    // Items flagged thawedByDefault (always stickered on thaw day) open on
    // the thawed clock.
    const startThawed = !!recipe?.thawedByDefault && Number(recipe?.thawedDays) > 0;
    const [shelfLifeDays, setShelfLifeDays] = useState(
        () => (startThawed
            ? Math.floor(Number(recipe.thawedDays))
            : resolveShelfLifeDays(recipe, epsonFormat?.defaultShelfLifeDays)));
    // Once staff pick a day count themselves, a late-arriving format
    // snapshot must never overwrite it.
    const daysTouchedRef = useRef(false);
    const setShelfLifeDaysByUser = useCallback((v) => {
        daysTouchedRef.current = true;
        setShelfLifeDays(v);
    }, []);
    // Hour-based shelf life (2026-07-26 feature #2): items whose life is
    // set in HOURS (hot-hold, line sauces, sanitizer) default to the hours
    // unit; everything else stays on days. Staff can flip the unit per
    // print.
    const defaultHours = Number(recipe?.shelfLifeHours) > 0 ? Math.floor(Number(recipe.shelfLifeHours)) : 4;
    const [lifeUnit, setLifeUnit] = useState(Number(recipe?.shelfLifeHours) > 0 && !startThawed ? 'hours' : 'days');
    const [shelfLifeHours, setShelfLifeHours] = useState(defaultHours);
    // Thaw state (feature #6): items with a `thawedDays` shelf life get a
    // Fresh/Thawed toggle — Thawed switches the day clock to the shorter
    // thawed life and stamps ❄ THAWED on the label.
    const thawedDays = Number(recipe?.thawedDays) > 0 ? Math.floor(Number(recipe.thawedDays)) : 0;
    const [thawed, setThawed] = useState(startThawed);
    const [notes, setNotes] = useState('');
    // Andrew 2026-05-20 — "and then how many copies we want to print".
    // Prep labels can print N at once, stitched into one envelope so
    // the printer batches them as one job (no round-trips per copy).
    // 2026-12-22: opens on the copy count last used for THIS sticker on
    // this device (the thing that's always printed 5× opens on 5×).
    // The plain date sticker's name changes daily — one shared key for it.
    const copiesKey = recipe?.dateOnly ? stickerKey('base', '__date__') : stickerKey(recipe?.kind, recipe?.titleEn);
    const [copies, setCopies] = useState(() => getRememberedCopies(copiesKey) || 1);
    // Slot — HARDCODED to kitchen (2026-07-22 audit M6). The kitchen/office
    // selector was removed from the UI, but this state still seeded from the
    // old localStorage value — a device that ever picked 'office' silently
    // printed there forever with no visible way to see or change it (and the
    // keep-awake only warms 'kitchen'). Re-add the selector before making
    // this dynamic again.
    const [slot, setSlot] = useState('kitchen');
    const setSlotPersistent = (s) => {
        setSlot(s);
        try { localStorage.setItem('ddmau:printerSlot', s); } catch {}
    };
    // Printer config, seeded SYNCHRONOUSLY from the live-mirror cache
    // (2026-07-23): the old `useState(null)` meant every modal open flashed
    // "No printer set up — ask admin" for the first beat until the async
    // subscription fired — even though the config was already in memory.
    // undefined = still resolving (show "Connecting…"), null = definitively
    // no config for this location.
    const [printer, setPrinter] = useState(() => getCachedPrinterConfig(location, 'kitchen'));
    const configResolved = printer !== undefined;
    const [printing, setPrinting] = useState(false);
    // Live printer connection state: 'connecting' | 'ready' | 'offline' | 'idle'.
    const [warmState, setWarmState] = useState('connecting');
    // Per-print "Brother (permanent)" toggle. Default OFF → Epson self-stick
    // (the default printer). Only offered when a Brother direct IP is configured.
    const [printOnBrother, setPrintOnBrother] = useState(false);

    // ── Editable-mode state ─────────────────────────────────────
    // Only used when editable=true. We seed from the (possibly
    // empty) recipe object so a caller can pre-fill a name +
    // allergens and still let the user adjust before printing.
    const [editTitle, setEditTitle] = useState(recipe?.titleEn || '');
    const [editTitleEs, setEditTitleEs] = useState(recipe?.titleEs || '');
    const [editAllergens, setEditAllergens] = useState(
        Array.isArray(recipe?.allergens) ? recipe.allergens : []
    );
    // 2026-12-22: a sticker picked from the list already has its name —
    // the name/allergen editor folds behind "✏️ Edit" so the screen is
    // just use-by, copies, Print. Blank (custom) stickers open it.
    const [identityOpen, setIdentityOpen] = useState(!recipe?.titleEn);
    // useCallback — handed to the memo'd EditableIdentity section, so
    // a fresh arrow per render would defeat its bail-out.
    const toggleAllergen = useCallback((code) => {
        setEditAllergens(prev => prev.includes(code)
            ? prev.filter(c => c !== code)
            : [...prev, code]);
    }, []);

    // 2026-06-24 — prep-date override. When a sauce is portioned from an
    // EARLIER batch, the label needs to show the real made-date, not today.
    // Double-clicking the big date in the preview (or the 📅 chip) opens this.
    const [prepDate, setPrepDate] = useState(() => new Date());
    const [editingDate, setEditingDate] = useState(false);
    // Date <-> <input type="date"> (yyyy-mm-dd) and <input type="time">
    // (HH:MM). 2026-09-23 review (C4): a picked day used to be pinned to
    // 12:00 NOON — the label printed a made-up "12:00p" prep time and hour
    // clocks counted from it. Now: picking today = now; picking another day
    // keeps the time of day shown here (now, unless staff set one), never
    // later than now. Local-calendar construction keeps the picked DAY
    // exact (see prepDateFromPick); day-based use-by math is unchanged.
    const toInputDate = (d) => {
        const x = d instanceof Date && !isNaN(d) ? d : new Date();
        return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
    };
    const toInputTime = (d) => {
        const x = d instanceof Date && !isNaN(d) ? d : new Date();
        return `${String(x.getHours()).padStart(2, '0')}:${String(x.getMinutes()).padStart(2, '0')}`;
    };
    const onPickDate = (val) => {
        const next = prepDateFromPick(val, { now: new Date(), timeOf: prepDate });
        if (next) setPrepDate(next);
    };
    const onPickTime = (val) => {
        const next = prepDateWithTime(prepDate, val, new Date());
        if (next) setPrepDate(next);
    };
    const isToday = (() => {
        const n = new Date();
        return prepDate.getFullYear() === n.getFullYear() && prepDate.getMonth() === n.getMonth() && prepDate.getDate() === n.getDate();
    })();
    // Plain date sticker: its NAME is the date, so it follows the prep date.
    const isDateOnly = !!recipe?.dateOnly;
    const prepDay = fmtStickerDate(prepDate);
    useEffect(() => {
        if (!isDateOnly) return;
        setEditTitle(prepDay);
        setEditTitleEs(prepDay);
    }, [isDateOnly, prepDay]);

    // The recipe-shaped object we feed downstream. In editable mode
    // we synthesize it from local state so the preview + the final
    // print payload both reflect the user's edits. useMemo — as an
    // inline literal this got a NEW identity every render, busting the
    // previewPayload memo below, so every unrelated state change
    // (copies +/-, slot toggle) re-rendered the whole label preview.
    // Andrew 2026-06-12: "when you press + quantity it glitches".
    const effectiveRecipe = useMemo(() => (editable
        ? {
            titleEn: editTitle || (isEs ? 'Sin título' : 'Untitled'),
            titleEs: editTitleEs || editTitle || (isEs ? 'Sin título' : 'Untitled'),
            allergens: editAllergens,
            ingredientsEn: [],
            ingredientsEs: [],
            category: recipe?.category || 'Other',
            // kind MUST survive the editable rebuild — per-category label
            // formats key on it (2026-07-27: sanitizer override silently
            // no-opped because this rebuilt object dropped it).
            kind: recipe?.kind || null,
            // Same class of drop (2026-09-23 review M1): the bottle sticker's
            // printed description rides on descEn — without it neither the
            // preview nor the print ever showed it (showItemDesc kinds).
            ...(recipe?.descEn ? { descEn: recipe.descEn } : {}),
            ...(recipe?.descEs ? { descEs: recipe.descEs } : {}),
            ...(recipe?.dateOnly ? { dateOnly: true } : {}),
            ...(recipe?.noUseBy ? { noUseBy: true } : {}),
        }
        : recipe
    ), [editable, editTitle, editTitleEs, editAllergens, recipe, isEs]);

    // Live config so a fresh admin edit takes effect without reload.
    // Resubscribes when the slot toggles so the "Printer ready /
    // missing" strip reflects the chosen target.
    useEffect(() => {
        if (!location) return;
        // Pre-warm the print hot path's config cache AND the printer connection
        // (Tailscale tunnel + wake the Brother) the moment the modal opens — by
        // the time the user has picked size/copies and taps Print, printPrepLabel
        // resolves both configs in 0ms AND the bridge probe is already fresh, so
        // the print fires without a cold connect. ("sticky" print, Andrew
        // 2026-06-11; connection warm-up 2026-06-30.)
        warmPrintConfigs(location, slot);
        // Ignore terminal listener errors (info.error) — keep the last known
        // config instead of blanking to "no printer" on a network hiccup.
        const unsub = subscribePrinterConfig(location, (cfg, info) => {
            if (info?.error) return;
            setPrinter(cfg);
        }, slot);
        // Live connection state → drives the "Printer loading… / ready" strip.
        const unsubWarm = subscribePrinterWarmState(location, slot, setWarmState);
        // Keep the connection warm while the modal stays open so the Brother
        // can't re-sleep between opening the sticker and tapping Print.
        const keepAlive = setInterval(() => warmPrintConfigs(location, slot), 25000);
        return () => { clearInterval(keepAlive); unsub(); unsubWarm(); };
    }, [location, slot]);

    // Subscribe to the global label format so the preview reflects
    // admin's saved choices (section toggles, sizes, text overrides).
    // Andrew 2026-05-20 — "make a label edit button so i can go in
    // and edit all the labels format at once".
    // 2026-07-30: each printer has its OWN saved format, so the preview has to
    // follow the "Permanent sticker (Brother)" toggle — otherwise flipping it
    // previewed the Epson layout for a label that prints from the Brother doc.
    // (epsonFormat / brotherFormat state is declared at the top — the
    // shelf-life default reads it.)
    useEffect(() => subscribeLabelFormat((f) => setEpsonFormat(f), 'epson'), []);
    useEffect(() => subscribeLabelFormat((f) => setBrotherFormat(f), 'brother'), []);
    const labelFormat = (printOnBrother && printer?.brotherIp) ? brotherFormat : epsonFormat;

    // Shelf-life default for THIS print (M5) — same fallback chain the
    // print path uses for the printer the label is actually going to.
    const formatDefaultDays = labelFormat?.defaultShelfLifeDays;
    const defaultDays = useMemo(
        () => resolveShelfLifeDays(recipe, formatDefaultDays),
        [recipe, formatDefaultDays]);
    // Follow the default until staff touch the day count (a format snapshot
    // landing after open, or the Brother toggle switching formats). Never
    // while on the thawed clock.
    useEffect(() => {
        if (daysTouchedRef.current || thawed) return;
        setShelfLifeDays(defaultDays);
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [defaultDays]);
    const pickThawed = (on) => {
        setThawed(on);
        if (on && thawedDays) { setLifeUnit('days'); setShelfLifeDays(thawedDays); }
        if (!on) {
            // Back to the item's FRESH clock: its default days again, and —
            // 2026-09-23 review M6 — its hour clock when it has one (flipping
            // Thawed forced 'days' and Fresh never switched back, so a 4-hour
            // item printed a multi-DAY use-by after Thawed → Fresh).
            daysTouchedRef.current = false;
            setShelfLifeDays(defaultDays);
            if (Number(recipe?.shelfLifeHours) > 0) {
                setLifeUnit('hours');
                setShelfLifeHours(defaultHours);
            }
        }
    };

    // Printer type drives which preset list staff sees:
    //   • epson_linerless → 80mm-wide ("3-inch") presets
    //   • brother_ql      → 62mm-wide (2.4-inch DK-4205) presets
    // The default matches DEFAULT_PRINTER_TYPE so an unconfigured
    // printer still renders a sensible 3-tab UI.
    const printerType = printer?.type || 'epson_linerless';
    const isBrotherPrinter = printerType === 'brother_ql';
    // Brother's PDF fallback needs the pdf-lib chunk — prefetch it while the
    // user is still picking copies so the first fallback print doesn't pay
    // the download mid-print (2026-07-22 audit P2).
    useEffect(() => {
        if (isBrotherPrinter || printer?.brotherIp) prefetchPdfLib();
    }, [isBrotherPrinter, printer?.brotherIp]);

    // Size presets removed (Andrew 2026-06-20: "drop the size tabs").
    // The admin Label Format is now the single source of truth for every
    // sticker, so the print modal renders it directly — what the Label
    // Format editor previews is exactly what prints. Physical roll dims
    // (Brother @page) come from the printer config in printPrepLabel.

    // Build the preview payload — same builder the print path uses, so
    // what the user sees IS what prints. We feed the printer's real roll
    // width so a narrow (e.g. 40mm) Maryland roll previews at the same
    // clamped size it actually prints. In editable mode the content
    // pulls from local edit state via effectiveRecipe.
    const previewPayload = useMemo(() => buildLabelPayload({
        itemName: effectiveRecipe?.titleEn || effectiveRecipe?.title || 'Item',
        itemNameEs: effectiveRecipe?.titleEs,
        prepDate,
        shelfLifeDays,
        shelfLifeHours: lifeUnit === 'hours' ? shelfLifeHours : null,
        thawState: thawed ? 'thawed' : null,
        preppedBy: staffName,
        location: locationLabel(location),
        allergens: effectiveRecipe?.allergens || [],
        ingredients: pickIngredientsForLabel(effectiveRecipe, language),
        language,
        notes,
        // Bottles — per-item description (see buildLabelPayload desc).
        desc: effectiveRecipe?.descEn || effectiveRecipe?.desc || '',
        // Per-kind override (sanitizers etc.) — same resolution the print
        // path applies, so the preview stays WYSIWYG.
        format: resolveLabelFormatForKind(labelFormat, effectiveRecipe?.kind, effectiveRecipe),
        paperWidthMm: printer?.paperWidthMm,
        leftOffsetMm: printer?.leftOffsetMm,
    }), [effectiveRecipe, prepDate, shelfLifeDays, lifeUnit, shelfLifeHours, thawed, staffName, location, language, notes, labelFormat, printer?.paperWidthMm, printer?.leftOffsetMm]);
    // Defer the preview one beat behind input. Without this, every
    // keystroke / chip tap re-painted the preview in the SAME frame as
    // the input echo — on older iPads that dropped frames ("glitchy",
    // Andrew 2026-06-12). The urgent render updates just the control
    // the user touched; the preview catches up at idle priority.
    const deferredPayload = useDeferredValue(previewPayload);

    // "Ready" = enabled and (Brother [browser print dialog, no IP needed]
    // OR Epson with an IP filled in). printerType + isBrotherPrinter
    // are derived above (where the preset list is resolved).
    const printerReady = !!(printer
        && (isBrotherPrinter || printer.ip)
        && printer.enabled !== false);

    // Real cancel — Andrew 2026-06-11: "couple of time i canceled the
    // print and then it came out." Cancel/✕ used to just close the
    // modal while the queued job kept going. Now they flip this ref,
    // and printPrepLabel checks it at the last moment before handing
    // the job to the printer. (Once it's on the wire there's no recall
    // — but that window is now ~instant after the v1.0.48 speed-up.)
    const cancelledRef = useRef(false);
    const cancelAndClose = () => {
        cancelledRef.current = true;
        onClose?.();
    };

    const handlePrint = async () => {
        if (printing) return;
        if (!printerReady) {
            toast(tx(
                'No printer configured for this location yet. Set one up in Admin.',
                'No hay impresora configurada para esta ubicación. Configúrala en Admin.',
            ), { kind: 'error' });
            return;
        }
        if (editable && !editTitle.trim()) {
            toast(tx('Enter an item name first.', 'Ingresa un nombre primero.'), { kind: 'error' });
            return;
        }
        // 2026-07-22 (audit M4): the status strip already says "Printer not
        // responding", but the Print button stayed armed — a tap then hung
        // ~11s before failing. One explicit confirm turns a mystery wait
        // into an informed choice (the printer may just be waking up).
        if (warmState === 'offline') {
            const goAnyway = window.confirm(tx(
                'The printer is not responding. Try to print anyway?',
                'La impresora no responde. ¿Intentar imprimir de todos modos?',
            ));
            if (!goAnyway) return;
        }
        // 2026-07-26 audit: a job can still be working (or waiting on a
        // sleeping printer) after the modal's optimistic close. A second
        // tap used to queue silently behind it — when the printer woke,
        // BOTH batches came out and it looked like a double-print. Make
        // the second tap an informed choice; never auto-drop the queued
        // job (two batches on purpose is legitimate).
        // 2026-12-22: only ask when THIS sticker is still in the line (a
        // true accidental double-tap). A different sticker just lines up
        // behind — the phone sends one job at a time, in order.
        const waitingAhead = pendingPrintCount();
        if (waitingAhead > 0 && isItemPrintPending(effectiveRecipe?.titleEn)) {
            const printToo = window.confirm(tx(
                'This sticker is still printing. Print it again?',
                'Esta etiqueta todavía se está imprimiendo. ¿Imprimirla otra vez?',
            ));
            if (!printToo) return;
        }
        rememberCopies(copiesKey, copies);
        cancelledRef.current = false;
        setPrinting(true);
        const printArgs = {
            location,
            slot,
            recipe: effectiveRecipe,
            preppedBy: staffName,
            shelfLifeDays,
            shelfLifeHours: lifeUnit === 'hours' ? shelfLifeHours : null,
            thawState: thawed ? 'thawed' : null,
            language,
            notes,
            byName: staffName,
            copies,
            source,
            prepDate,
            useBrother: printOnBrother && !!printer?.brotherIp,
        };
        const printPromise = printPrepLabel({
            ...printArgs,
            shouldAbort: () => cancelledRef.current,
        }).catch((e) => ({ ok: false, error: e?.message || 'print_failed' }));
        // Bookkeeping ("Print again", "Printed most") only for prints that
        // actually went through — not cancelled / failed ones.
        printPromise.then((res) => {
            if (res?.ok) { try { onPrinted?.(printArgs); } catch { /* caller's bookkeeping only */ } }
        });
        // ── OPTIMISTIC HAND-OFF (2026-07-23) ───────────────────────────
        // Andrew: "it could have just printed and the next print still
        // takes some time." The wait wasn't warm-up — ePOS only REPLIES
        // after the label has physically printed, so every print held the
        // modal (and the staff member) for the full 2-4s round trip. Now:
        // give the job a short grace window to fail fast (bad config,
        // instant network refusal), and if it's still in flight after
        // that, assume it's printing, close the modal, and let staff move
        // on. The outcome still lands as a global toast: silence on
        // success (the label in their hand IS the confirmation), a clear
        // error toast if the printer rejects it. Every attempt is also in
        // the print_jobs log regardless.
        const GRACE_MS = 450;
        const first = await Promise.race([
            printPromise.then((res) => ({ pending: false, res })),
            new Promise((r) => setTimeout(() => r({ pending: true }), GRACE_MS)),
        ]);
        if (first.pending) {
            toast(waitingAhead > 0
                ? tx('🖨 In line — prints right after the one before', '🖨 En fila — se imprime después de la anterior')
                : tx('🖨 Printing…', '🖨 Imprimiendo…'), { kind: 'info' });
            onClose?.();   // plain close — NOT cancelAndClose; the job must keep going
            printPromise.then((res) => {
                if (res.ok || res.error === 'cancelled') return;
                toast(errorToHuman(res.error, isEs), { kind: 'error' });
            });
            return;
        }
        const res = first.res;
        setPrinting(false);
        if (res.ok) {
            toast(tx('✓ Label printed', '✓ Etiqueta impresa'), { kind: 'success' });
            onClose?.();
        } else if (res.error === 'cancelled') {
            // User hit Cancel mid-flight — job was stopped before it
            // reached the printer; the modal is already closing.
        } else {
            const errMsg = errorToHuman(res.error, isEs);
            toast(errMsg, { kind: 'error' });
        }
    };

    // ModalPortal lifts this modal out of any backdrop-filter ancestor
    // (glass-card etc) so position:fixed lands on the viewport rather
    // than on the nearest containing block. See ModalPortal.jsx for the
    // full rationale.
    return (
        <ModalPortal>
        <div className="fixed inset-0 z-50 bg-black/50 flex items-end sm:items-center justify-center p-0 sm:p-4">
            <div className="bg-white w-full sm:max-w-md sm:rounded-2xl rounded-t-2xl max-h-[95vh] sm:max-h-[90vh] flex flex-col">
                {/* Header */}
                <div className="px-4 py-3 border-b border-dd-line flex items-center justify-between safe-top flex-shrink-0">
                    <h2 className="text-lg font-black text-dd-text">
                        🏷 {tx('Print prep label', 'Imprimir etiqueta')}
                    </h2>
                    <button onClick={cancelAndClose}
                        className="w-8 h-8 rounded-full bg-dd-bg text-dd-text-2 text-lg hover:bg-dd-line">
                        ×
                    </button>
                </div>

                {/* Body */}
                <div className="flex-1 overflow-y-auto p-4 space-y-4">
                    {/* Editable item identity — only in quick-label mode.
                        Lets a receiver / cook print a date label for any
                        item without needing a recipe entry. Title becomes
                        an input; allergens become tappable chips. */}
                    {editable && !identityOpen && (
                        <div className="flex items-center gap-2 pb-3 border-b border-dd-line">
                            <div className="flex-1 min-w-0">
                                <div className="text-lg font-black text-dd-text leading-tight break-words">
                                    {isEs ? (editTitleEs || editTitle) : editTitle}
                                </div>
                                {editAllergens.length > 0 && (
                                    <div className="text-[11px] text-dd-text-2 mt-0.5">
                                        ⚠ {editAllergens.join(', ')}
                                    </div>
                                )}
                            </div>
                            {!isDateOnly && (
                                <button type="button" onClick={() => setIdentityOpen(true)}
                                    className="flex-shrink-0 px-2.5 py-1.5 rounded-lg bg-dd-bg border border-dd-line text-[12px] font-bold text-dd-text-2 hover:bg-dd-line">
                                    ✏️ {tx('Edit', 'Editar')}
                                </button>
                            )}
                        </div>
                    )}
                    {editable && identityOpen && (
                        <EditableIdentity
                            editTitle={editTitle}
                            editTitleEs={editTitleEs}
                            editAllergens={editAllergens}
                            setEditTitle={setEditTitle}
                            setEditTitleEs={setEditTitleEs}
                            toggleAllergen={toggleAllergen}
                            language={language}
                            isEs={isEs}
                            autoFocusTitle={!recipe?.titleEn}
                        />
                    )}

                    {/* Shelf life — quick chips + step buttons + days/hours unit.
                        Hidden for clockless status flags (USE FIRST…): they
                        print no use-by at all. */}
                    {!effectiveRecipe?.noUseBy && <ShelfLifeSection
                        shelfLifeDays={shelfLifeDays}
                        setShelfLifeDays={setShelfLifeDaysByUser}
                        defaultDays={defaultDays}
                        lifeUnit={lifeUnit}
                        setLifeUnit={setLifeUnit}
                        shelfLifeHours={shelfLifeHours}
                        setShelfLifeHours={setShelfLifeHours}
                        defaultHours={defaultHours}
                        thawedDays={thawedDays}
                        thawed={thawed}
                        pickThawed={pickThawed}
                        isEs={isEs}
                    />}

                    {/* Notes (optional) */}
                    <NotesField notes={notes} setNotes={setNotes} isEs={isEs} />

                    {/* Copies — Andrew 2026-05-20. One Print tap can
                        spit out N identical labels (one per container
                        in a batch). Batched into a single envelope so
                        the printer cuts in sequence. */}
                    <CopiesSection copies={copies} setCopies={setCopies} isEs={isEs} />

                    {/* Size tabs removed 2026-06-20 (Andrew "drop the size
                        tabs") — the Label Format editor in Admin is now the
                        single control for how every sticker looks. */}

                    {/* Preview — what the printer will produce */}
                    <div>
                        <div className="flex items-center justify-between mb-1.5">
                            <div className="text-[10px] font-bold uppercase tracking-wider text-dd-text-2">
                                {tx('Preview (what prints)', 'Vista previa')}
                            </div>
                            {/* 2026-06-24 — date override for sauces portioned
                                from an earlier batch. Chip turns green once a
                                non-today date is set so it's obvious. */}
                            <button type="button" onClick={() => setEditingDate(v => !v)}
                                className={`text-[11px] font-bold px-2.5 py-0.5 rounded-full border transition ${editingDate || !isToday ? 'bg-dd-green text-white border-dd-green' : 'bg-dd-bg text-dd-text-2 border-dd-line hover:bg-dd-sage-50'}`}>
                                📅 {isToday ? tx('Change date', 'Cambiar fecha') : tx('Date changed', 'Fecha cambiada')}
                            </button>
                        </div>
                        {editingDate && (
                            <div className="mb-1.5 bg-dd-sage-50 border border-dd-green/30 rounded-lg p-2">
                                <div className="flex flex-wrap items-center gap-2">
                                    <input type="date" value={toInputDate(prepDate)} max={toInputDate(new Date())}
                                        onChange={e => onPickDate(e.target.value)} autoFocus
                                        className="text-base flex-1 min-w-[9rem] bg-white border border-dd-line rounded px-2 py-1 text-dd-text" />
                                    {/* Time made (C4) — the label prints it, and an
                                        hour clock counts from it. Defaults to the
                                        current time of day; capped at now. */}
                                    <input type="time" value={toInputTime(prepDate)}
                                        onChange={e => onPickTime(e.target.value)}
                                        aria-label={tx('Time made', 'Hora de preparación')}
                                        className="text-base w-[7.5rem] bg-white border border-dd-line rounded px-2 py-1 text-dd-text" />
                                    {!isToday && (
                                        <button type="button" onClick={() => setPrepDate(new Date())}
                                            className="text-[11px] font-bold text-dd-text-2 px-2 py-1 rounded hover:bg-white">{tx('Today', 'Hoy')}</button>
                                    )}
                                    <button type="button" onClick={() => setEditingDate(false)}
                                        className="text-[11px] font-bold text-dd-green px-2 py-1 rounded hover:bg-white">{tx('Done', 'Listo')}</button>
                                </div>
                                {lifeUnit === 'hours' && (
                                    <div className="text-[10px] text-amber-800 mt-1.5">
                                        ⏱ {tx('Hour clock counts from this date + time — set the time it was made.',
                                            'El reloj de horas cuenta desde esta fecha y hora — pon la hora en que se hizo.')}
                                    </div>
                                )}
                            </div>
                        )}
                        <div className="bg-white border-2 border-dashed border-dd-line rounded-lg p-3 text-dd-text">
                            <LabelPreview payload={deferredPayload} onEditDate={() => setEditingDate(true)} />
                        </div>
                        <div className="text-[10px] text-dd-text-2 mt-1 text-center">
                            {tx('Made earlier? Double-tap the date to change it.', '¿Hecho antes? Toca dos veces la fecha para cambiarla.')}
                        </div>
                    </div>

                    {/* Slot selector REMOVED 2026-05-20 — Andrew: "the
                        label printers in the admin page i only need the
                        kitchen section for each location". Slot now
                        defaults to 'kitchen' for every print; office is
                        kept in the data layer for future re-enablement
                        but isn't surfaced to staff. setSlotPersistent
                        still exists in case admin re-enables office
                        later without a code change. */}

                    {/* Printer state strip. "Ready" now means the connection is
                        actually open, not just that the config loaded — while the
                        printer wakes we show "Printer loading…" so the button
                        doesn't look armed before the device answers (Andrew
                        2026-07-13). Colors: green ready, amber loading/not-set,
                        red offline. */}
                    {(() => {
                        // 2026-07-23 (Andrew: "always say loading or connected —
                        // not 'no printer, ask admin'"): three calm states.
                        //   • Connecting… — config still resolving OR first probe
                        //     in flight. This replaces the scary "No printer set
                        //     up" flash that showed for a beat on every open.
                        //   • Connected ✓ — probe answered.
                        //   • Reconnecting… — probe failed; the 25s keep-alive
                        //     keeps retrying, so this is an ACTIVE state, not a
                        //     dead end (the print-tap confirm still guards a
                        //     genuinely dead printer). The "ask admin" line now
                        //     appears ONLY when the config is definitively
                        //     absent — a real setup gap, not a loading beat.
                        const connecting = !configResolved || (printerReady && warmState === 'connecting');
                        const offline = printerReady && warmState === 'offline';
                        const noConfig = configResolved && !printerReady;
                        const tone = connecting || offline || noConfig
                            ? 'bg-amber-50 border border-amber-300 text-amber-800'
                            : 'bg-dd-sage-50 border border-dd-green/40 text-dd-green-700';
                        const Spinner = () => (
                            <span className="inline-block w-3 h-3 rounded-full border-2 border-amber-500 border-t-transparent animate-spin" aria-hidden="true" />
                        );
                        return (
                    <div className={`rounded-lg p-2.5 text-[11px] ${tone}`}>
                        {connecting ? (
                            <span className="font-bold inline-flex items-center gap-1.5">
                                <Spinner />
                                {tx('Connecting to printer…', 'Conectando a la impresora…')}
                            </span>
                        ) : noConfig ? (
                            <>⚠ {tx(
                                'Printer not set up for this location yet — an admin can add it in Admin → Label printers.',
                                'Impresora aún no configurada — un admin puede agregarla en Admin → Impresoras.',
                            )}</>
                        ) : offline ? (
                            <span className="font-bold inline-flex items-center gap-1.5">
                                <Spinner />
                                {tx('Reconnecting… (check the printer is on)', 'Reconectando… (verifica que esté encendida)')}
                            </span>
                        ) : (
                            <>
                                <span className="font-bold">🖨 {tx('Connected', 'Conectada')} — {printer.name || tx('Printer', 'Impresora')}</span>
                                {isBrotherPrinter ? (
                                    <span className="ml-1.5 opacity-70">({tx('Brother', 'Brother')})</span>
                                ) : (
                                    <span className="ml-1.5 opacity-70">({printer.ip})</span>
                                )}
                            </>
                        )}
                    </div>
                        );
                    })()}
                </div>

                {/* Per-print Brother toggle — only when a Brother direct IP is set.
                    Default Epson (self-stick); flip on for a permanent Brother sticker. */}
                {printer?.brotherIp && (
                    <div className="border-t border-dd-line px-3 pt-2.5 flex-shrink-0">
                        <button type="button" onClick={() => setPrintOnBrother((v) => !v)}
                            className="w-full flex items-center justify-between gap-3 py-1.5 text-left">
                            <span className="flex flex-col">
                                <span className="text-sm font-bold text-dd-text">{tx('Permanent sticker (Brother)', 'Pegatina permanente (Brother)')}</span>
                                <span className="text-[11px] text-dd-text-2">
                                    {printOnBrother
                                        ? tx('This one print goes to the Brother', 'Esta impresión va a la Brother')
                                        : tx('Off → default Epson self-stick', 'Apagado → Epson (autoadhesiva)')}
                                </span>
                            </span>
                            <span className={`relative w-11 h-6 rounded-full transition-colors flex-shrink-0 ${printOnBrother ? 'bg-dd-green' : 'bg-dd-line'}`}>
                                <span className={`absolute top-0.5 left-0.5 w-5 h-5 rounded-full bg-white shadow transition-transform ${printOnBrother ? 'translate-x-5' : ''}`} />
                            </span>
                        </button>
                    </div>
                )}

                {/* Footer */}
                <div className="border-t border-dd-line p-3 flex gap-2 flex-shrink-0 safe-bottom">
                    <button onClick={cancelAndClose}
                        className="px-3 py-2.5 rounded-lg bg-white border border-dd-line text-dd-text font-bold hover:bg-dd-bg">
                        {tx('Cancel', 'Cancelar')}
                    </button>
                    {/* Copies right beside Print (2026-12-22) — no scrolling
                        up to change the count. */}
                    <div className="flex items-center rounded-lg border border-dd-line bg-white flex-shrink-0" aria-label={tx('Copies', 'Copias')}>
                        <button type="button" onClick={() => setCopies(c => Math.max(1, c - 1))}
                            aria-label={tx('One fewer copy', 'Una copia menos')}
                            className="w-9 h-full text-lg font-black text-dd-text hover:bg-dd-bg rounded-l-lg active:scale-95">−</button>
                        <span className="min-w-[1.75rem] text-center text-base font-black text-dd-green tabular-nums">{copies}</span>
                        <button type="button" onClick={() => setCopies(c => Math.min(20, c + 1))}
                            aria-label={tx('One more copy', 'Una copia más')}
                            className="w-9 h-full text-lg font-black text-dd-text hover:bg-dd-bg rounded-r-lg active:scale-95">+</button>
                    </div>
                    <button
                        onClick={handlePrint}
                        disabled={!printerReady || printing}
                        className={`flex-1 py-2.5 rounded-lg font-bold text-white transition ${(!printerReady || printing)
                            ? 'bg-dd-text-2/40 cursor-not-allowed'
                            : 'bg-dd-green hover:bg-dd-green-700 active:scale-95 shadow-sm'}`}>
                        {/* 2026-07-21 — NotFoundError "Failed to execute 'removeChild'
                            on 'Node'" crash fix (Date Stickers → this shared print
                            modal, userRole FOH). Same root cause + fix as the Recipes
                            print button (PR #4, 2026-06-25): staff routinely run their
                            phone browser in Google Translate (auto-translate ES/EN).
                            Translate swaps React's text nodes for its own <font>
                            wrappers; when this button's children toggled between a BARE
                            STRING ("Printing…") and a MULTI-NODE FRAGMENT ("🏷 Print 2×
                            labels") on print-tap, React's reconciler called removeChild
                            on a text node Translate had already moved → it threw and the
                            whole tab crashed via the ErrorBoundary. Wrapping BOTH branches
                            in a single stable <span> means React only ever swaps one
                            element for another (it never touches the inner text nodes
                            Translate mutates), so reconciliation can't fail. Keep the
                            wrappers — do NOT collapse back to a bare string / fragment. */}
                        {printing
                            ? <span>{tx('Printing…', 'Imprimiendo…')}</span>
                            : <span>🏷 {tx(`Print ${copies > 1 ? copies + '× ' : ''}label${copies > 1 ? 's' : ''}`, `Imprimir ${copies > 1 ? copies + '× ' : ''}etiqueta${copies > 1 ? 's' : ''}`)}</span>}
                    </button>
                </div>
            </div>
        </div>
        </ModalPortal>
    );
}

// ── Memo'd body sections ────────────────────────────────────────────
// Andrew 2026-06-12: "the sticker page is still glitchy." The v1.0.51
// pass memoized the preview, but every keystroke / +tap still re-ran
// the ENTIRE modal body (allergen chips, size tabs, copies row, …).
// Each section is now its own memo component with stable props (the
// useState setters + useCallback handlers above), so a tap re-renders
// only the section it touched. Combined with the deferred preview,
// the urgent frame is just one small subtree.

// Editable item identity — only in quick-label mode. Lets a receiver /
// cook print a date label for any item without a recipe entry. Title
// becomes an input; allergens become tappable chips.
//
// autoFocusTitle: ONLY when the modal opened with an empty name (the
// blank quick-label path). Sticker rows arrive pre-filled — popping
// the iOS keyboard at the same instant the modal animates in was the
// single biggest "glitchy open" on the iPads, and staff rarely edit
// the pre-filled name anyway.
const EditableIdentity = memo(function EditableIdentity({
    editTitle, editTitleEs, editAllergens,
    setEditTitle, setEditTitleEs, toggleAllergen,
    language, isEs, autoFocusTitle,
}) {
    const tx = (en, es) => (isEs ? es : en);
    return (
        <div className="space-y-2 pb-3 border-b border-dd-line">
            <label className="block">
                {/* 2026-09-23 review (M7): each name field says which
                    LANGUAGE it edits, in both UI languages. This one is the
                    English name (titleEn — what English labels print). */}
                <span className="block text-[10px] font-bold uppercase tracking-wider text-dd-text-2 mb-1">
                    {tx('Item name (English)', 'Nombre en inglés')}
                </span>
                <input
                    type="text"
                    value={editTitle}
                    onChange={(e) => setEditTitle(e.target.value.slice(0, 60))}
                    placeholder={tx('e.g. "Romaine Lettuce", "Beef Stock"', 'ej. "Lechuga romana"')}
                    autoFocus={autoFocusTitle}
                    className="w-full px-3 py-2 rounded-lg border border-dd-line text-sm font-bold focus:outline-none focus:ring-2 focus:ring-dd-green/30 focus:border-dd-green"
                />
            </label>
            {isEs && (
                <label className="block">
                    {/* Bound to editTitleEs — the name SPANISH labels print
                        (falls back to the English name when blank). The old
                        label had the tx() args reversed AND named the wrong
                        language ("English name" on the Spanish field). */}
                    <span className="block text-[10px] font-bold uppercase tracking-wider text-dd-text-2 mb-1">
                        {tx('Spanish name (optional)', 'Nombre en español (opcional)')}
                    </span>
                    <input
                        type="text"
                        value={editTitleEs}
                        onChange={(e) => setEditTitleEs(e.target.value.slice(0, 60))}
                        className="w-full px-3 py-2 rounded-lg border border-dd-line text-sm focus:outline-none focus:ring-2 focus:ring-dd-green/30 focus:border-dd-green"
                    />
                </label>
            )}
            <div>
                <span className="block text-[10px] font-bold uppercase tracking-wider text-dd-text-2 mb-1">
                    {tx('Allergens (tap to toggle)', 'Alérgenos (tocar para alternar)')}
                </span>
                <div className="flex flex-wrap gap-1">
                    {ALLERGEN_ORDER.map(code => {
                        const on = editAllergens.includes(code);
                        return (
                            <button key={code}
                                onClick={() => toggleAllergen(code)}
                                className={`px-2 py-1 rounded-full text-[11px] font-bold border transition ${on
                                    ? 'bg-amber-100 border-amber-400 text-amber-900'
                                    : 'bg-white border-dd-line text-dd-text-2 hover:bg-dd-bg'}`}>
                                {allergenLabel(code, language)}
                            </button>
                        );
                    })}
                </div>
            </div>
        </div>
    );
});

const ShelfLifeSection = memo(function ShelfLifeSection({
    shelfLifeDays, setShelfLifeDays, defaultDays,
    lifeUnit = 'days', setLifeUnit, shelfLifeHours = 4, setShelfLifeHours, defaultHours = 4,
    thawedDays = 0, thawed = false, pickThawed,
    isEs,
}) {
    const tx = (en, es) => (isEs ? es : en);
    const isHours = lifeUnit === 'hours';
    const val = isHours ? shelfLifeHours : shelfLifeDays;
    const step = (delta) => {
        if (isHours) setShelfLifeHours?.(h => Math.max(1, Math.min(96, h + delta)));
        // 60 = the per-row / custom-item max (was 14: an item saved at 21
        // days jumped DOWN to 14 on "+").
        else setShelfLifeDays(d => Math.max(1, Math.min(60, d + delta)));
    };
    return (
        <div>
            <div className="flex items-center justify-between mb-1.5">
                <label className="block text-[10px] font-bold uppercase tracking-wider text-dd-text-2">
                    {tx('Shelf life', 'Vida útil')}
                </label>
                {/* Days ↔ hours unit (2026-07-26 feature #2) — line items
                    (hot-hold, cut herbs, sanitizer) discard in HOURS. */}
                <div className="flex rounded-full border border-dd-line overflow-hidden">
                    {['days', 'hours'].map(u => (
                        <button key={u} type="button"
                            onClick={() => setLifeUnit?.(u)}
                            className={`px-2.5 py-0.5 text-[11px] font-bold ${lifeUnit === u
                                ? 'bg-dd-green text-white'
                                : 'bg-white text-dd-text-2'}`}>
                            {u === 'days' ? tx('days', 'días') : tx('hours', 'horas')}
                        </button>
                    ))}
                </div>
            </div>
            <div className="flex items-center gap-2">
                <button
                    onClick={() => step(-1)}
                    className="w-10 h-10 rounded-lg bg-dd-bg text-dd-text font-black text-lg hover:bg-dd-line active:scale-95">
                    −
                </button>
                <div className="flex-1 text-center">
                    <div className="text-2xl font-black text-dd-green">{val}</div>
                    <div className="text-[10px] text-dd-text-2">
                        {isHours ? tx('hours', 'horas') : tx('days', 'días')}
                    </div>
                </div>
                <button
                    onClick={() => step(1)}
                    className="w-10 h-10 rounded-lg bg-dd-bg text-dd-text font-black text-lg hover:bg-dd-line active:scale-95">
                    +
                </button>
            </div>
            <div className="flex gap-1 mt-2 flex-wrap">
                {(isHours ? [2, 4, 6, 8, 12, 24] : [1, 3, 5, 7]).map(v => (
                    <button key={v}
                        onClick={() => (isHours ? setShelfLifeHours?.(v) : setShelfLifeDays(v))}
                        className={`px-3 py-1 rounded-full text-xs font-bold border transition ${val === v
                            ? 'bg-dd-green text-white border-dd-green'
                            : 'bg-white text-dd-text-2 border-dd-line hover:bg-dd-bg'}`}>
                        {v}{isHours ? 'h' : 'd'}
                    </button>
                ))}
                <span className="text-[10px] text-dd-text-2 italic self-center ml-1">
                    {isHours
                        ? tx(`default ${defaultHours}h`, `pred. ${defaultHours}h`)
                        : tx(`default ${defaultDays}d`, `pred. ${defaultDays}d`)}
                </span>
            </div>
            {/* Fresh / Thawed toggle (feature #6) — only for items with a
                thawed shelf life set in the Shelf life table. Thawed
                switches to the shorter day clock + stamps ❄ THAWED. */}
            {thawedDays > 0 && (
                <div className="flex gap-1 mt-2">
                    <button type="button" onClick={() => pickThawed?.(false)}
                        className={`flex-1 py-1.5 rounded-lg text-xs font-bold border transition ${!thawed
                            ? 'bg-dd-green text-white border-dd-green'
                            : 'bg-white text-dd-text-2 border-dd-line'}`}>
                        {tx('Fresh / Frozen', 'Fresco / Congelado')}
                    </button>
                    <button type="button" onClick={() => pickThawed?.(true)}
                        className={`flex-1 py-1.5 rounded-lg text-xs font-bold border transition ${thawed
                            ? 'bg-sky-600 text-white border-sky-700'
                            : 'bg-white text-dd-text-2 border-dd-line'}`}>
                        ❄ {tx(`Thawed (${thawedDays}d)`, `Descongelado (${thawedDays}d)`)}
                    </button>
                </div>
            )}
        </div>
    );
});

const NotesField = memo(function NotesField({ notes, setNotes, isEs }) {
    const tx = (en, es) => (isEs ? es : en);
    return (
        <div>
            <label className="block text-[10px] font-bold uppercase tracking-wider text-dd-text-2 mb-1">
                {tx('Notes (optional)', 'Notas (opcional)')}
            </label>
            <input
                type="text"
                value={notes}
                onChange={(e) => setNotes(e.target.value.slice(0, 120))}
                placeholder={tx('e.g. "batch #3", "extra chili"', 'ej. "lote #3"')}
                className="w-full px-3 py-2 rounded-lg border border-dd-line text-sm focus:outline-none focus:ring-2 focus:ring-dd-green/30 focus:border-dd-green"
            />
        </div>
    );
});

const CopiesSection = memo(function CopiesSection({ copies, setCopies, isEs }) {
    const tx = (en, es) => (isEs ? es : en);
    return (
        <div>
            <label className="block text-[10px] font-bold uppercase tracking-wider text-dd-text-2 mb-1">
                {tx('Copies', 'Copias')}
            </label>
            <div className="flex items-center gap-2">
                <button
                    onClick={() => setCopies(c => Math.max(1, c - 1))}
                    className="w-10 h-10 rounded-lg bg-dd-bg text-dd-text font-black text-lg hover:bg-dd-line active:scale-95">
                    −
                </button>
                <div className="w-14 text-center text-2xl font-black text-dd-green">
                    {copies}
                </div>
                <button
                    onClick={() => setCopies(c => Math.min(20, c + 1))}
                    className="w-10 h-10 rounded-lg bg-dd-bg text-dd-text font-black text-lg hover:bg-dd-line active:scale-95">
                    +
                </button>
                <div className="flex gap-1 ml-auto flex-wrap">
                    {[1, 2, 3, 4, 5, 6, 10].map(n => (
                        <button key={n} onClick={() => setCopies(n)}
                            className={`px-2.5 py-1 rounded text-[11px] font-bold border transition ${copies === n
                                ? 'bg-dd-green text-white border-dd-green'
                                : 'bg-white text-dd-text-2 border-dd-line hover:bg-dd-bg'}`}>
                            {n}×
                        </button>
                    ))}
                </div>
            </div>
        </div>
    );
});

// Label preview — JSX with REAL relative font sizes so admin sees
// how the date dominates the sticker at a glance. Mirrors the
// renderer in src/data/labelPrinting.js:
//   • prepDateLabel ("PREPPED")     — small, bold
//   • prepDateNumber ("05/20/26")   — HUGE, black, the focal point
//   • prepTimeBig ("2:15p")         — medium
//   • title                          — medium-bold
//   • meta / allergens / ingredients — small
//   • footer (DD MAU)                — small bold
// memo: with effectiveRecipe/previewPayload stable above, copies +/-
// and other unrelated taps now skip re-rendering the preview entirely
// — it only repaints when the label content actually changes.
const LabelPreview = memo(function LabelPreview({ payload, onEditDate }) {
    // The big date is double-click / double-tap to edit (Andrew 2026-06-24 —
    // portioning a sauce made on an earlier date).
    const editAttrs = onEditDate ? { onDoubleClick: onEditDate, title: 'Double-click to change the date' } : {};
    const editCls = onEditDate ? ' cursor-pointer' : '';
    const nameFirst = payload.layout === 'nameFirst';
    // Title font tracks the Epson HEIGHT scale (7px per unit); when the
    // width fit is narrower than the height (tall text — how long names
    // like SANITIZER get big), squeeze horizontally to preview the real
    // proportions.
    const tW = Number(payload.titleScale) || 2;
    const tH = Math.max(tW, Number(payload.titleHeightScale) || tW);
    // Per-LINE flex centering (2026-07-27 — same not-centered bug as the
    // print-preview modal): a line wider than the card pre-transform gets
    // clamped left by text-align before scaleX shrinks it. Flexbox
    // centers overflowing content correctly.
    // Bold only when the print bolds it (name-first is always bold;
    // standard layout only with the titleBold knob) — audit 2026-07-27 #4.
    // Brand band (catering) — black bar with white brand text at the top,
    // matching what both printers render.
    const brandBandBlock = payload.brandBand && (
        <div style={{
            background: '#000', color: '#fff', textAlign: 'center',
            fontWeight: 900, letterSpacing: '2px', fontSize: '13px',
            padding: '2px 0', margin: '-4px -4px 4px -4px',
        }}>
            {payload.brandBand}
        </div>
    );
    // Framed header (bottles Look 2) — letterspaced brand + ◆ ornament.
    const headerBlock = payload.headerText && (
        <div style={{ textAlign: 'center', marginBottom: '4px' }}>
            <div style={{ fontWeight: 800, letterSpacing: '5px', fontSize: '12px' }} className="text-dd-text">
                {payload.headerText}
            </div>
            {payload.headerOrnament && (
                <div style={{ fontSize: '10px', letterSpacing: '2px' }} className="text-dd-text">◆ ◆ ◆</div>
            )}
        </div>
    );
    // Item description + store address (bottles) — just above the footer.
    const descBlock = payload.itemDesc && (
        <div className="italic text-dd-text" style={{ fontSize: '11.5px', marginTop: '4px' }}>
            — {payload.itemDesc} —
        </div>
    );
    const addressBlock = (payload.addressLines || []).length > 0 && (
        <>
            <hr className="border-t border-dd-text/70 my-1.5 mx-6" />
            <div className="font-bold text-dd-text" style={{ fontSize: '10px', lineHeight: 1.5 }}>
                {payload.addressLines.map((a, i) => <div key={i}>{a}</div>)}
            </div>
        </>
    );
    const titleBlock = payload.titleLines && payload.titleLines.length > 0 && (
        <div className={`${(nameFirst || payload.titleBold) ? 'font-bold ' : ''}text-dd-text leading-tight`}>
            {payload.titleLines.map((t, i) => (
                <div key={i} style={{ display: 'flex', justifyContent: 'center', overflow: 'hidden' }}>
                    <span style={{
                        flex: 'none',
                        fontSize: `${Math.max(14, 7 * tH)}px`,
                        ...(tW < tH ? { transform: `scaleX(${(tW / tH).toFixed(2)})`, transformOrigin: 'center' } : {}),
                    }}>
                        {t}
                    </span>
                </div>
            ))}
            {/* Second-language name (showTitleTranslation) — smaller,
                mirrors the printed line (bold only with the title2Bold
                knob, 2026-07-27 "every text editable"). */}
            {payload.titleLines2 && payload.titleLines2.length > 0 && payload.titleLines2.map((t, i) => (
                <div key={`t2-${i}`} className={`${payload.title2Bold ? 'font-bold' : 'font-normal'} text-dd-text-2`}
                    style={{
                        display: 'flex', justifyContent: 'center', overflow: 'hidden',
                        fontSize: `${Math.max(11, 7 * Math.max(1, Math.min(2, Number(payload.title2Scale) || 1)))}px`,
                    }}>
                    <span style={{ flex: 'none' }}>{t}</span>
                </div>
            ))}
        </div>
    );
    // 2026-07-27 "every text editable": dateBold knob (default true —
    // the print's date block was always em). Off = normal weight.
    const dateBold = payload.dateBold !== false;
    const dateBlock = (
        <>
            {payload.prepDateLabel && (
                <div {...editAttrs} className={`text-[10px] ${dateBold ? 'font-bold' : 'font-normal'} uppercase tracking-widest text-dd-text-2${editCls}`}>
                    {payload.prepDateLabel}
                </div>
            )}
            {payload.prepWeekday && !nameFirst && (
                <div {...editAttrs}
                    className={`${dateBold ? 'font-black' : 'font-normal'} text-dd-text leading-none mb-0.5 whitespace-nowrap${editCls}`}
                    style={{ fontSize: `${8 * (Number(payload.weekdayHeightScale) || Number(payload.weekdayScale) || Number(payload.dateNumberScale) || 5)}px`, maxWidth: '100%', overflow: 'hidden' }}>
                    {payload.prepWeekday}
                </div>
            )}
            {payload.prepDateNumber ? (
                <div {...editAttrs}
                    className={`${dateBold ? 'font-black' : 'font-normal'} tabular-nums text-dd-text leading-none mb-0.5${editCls}`}
                    style={{
                        // 8px per Epson scale unit so admin's chosen
                        // size (2..8) maps to a meaningful preview
                        // size (16..64px). Default scale 5 → 40px.
                        // Name-first layout shrinks the date to one
                        // compact line (WYSIWYG with the print).
                        fontSize: nameFirst ? (Number(payload.dateLineScale) === 1 ? '11px' : '14px') : `${8 * (Number(payload.dateNumberScale) || 5)}px`,
                        letterSpacing: '-1px',
                    }}>
                    {nameFirst && payload.prepWeekday ? `${payload.prepWeekday} ` : ''}{payload.prepDateNumber}{nameFirst && payload.prepTimeBig ? ` ${payload.prepTimeBig}` : ''}
                </div>
            ) : payload.prepDateBig ? (
                <div {...editAttrs}
                    className={`${dateBold ? 'font-black' : 'font-normal'} tabular-nums text-dd-text leading-none mb-0.5${editCls}`}
                    style={{ fontSize: nameFirst ? '14px' : '24px' }}>
                    {payload.prepDateBig}
                </div>
            ) : null}
            {!nameFirst && payload.prepTimeBig && (() => {
                // Width-clamp like the print (a 40 mm roll shrinks it).
                const cols = Math.max(8, Math.min(64, Number(payload.cols) || 30));
                const cfg = Math.max(1, Math.min(4, Number(payload.timeScale) || 2));
                const fit = Math.max(1, Math.min(cfg, Math.floor(cols / Math.max(1, payload.prepTimeBig.length))));
                // timeBold (2026-07-27): the base style keeps its font-bold
                // look; the knob steps it up to font-black so ON is visible.
                return (
                    <div className={`${payload.timeBold ? 'font-black' : 'font-bold'} text-dd-text-2 tabular-nums mb-1`}
                        style={{ fontSize: `${7 * fit}px` }}>
                        {payload.prepTimeBig}
                    </div>
                );
            })()}
        </>
    );
    return (
        <div className="text-center font-sans"
            /* Frame (bottles Look 2): double border — thick outer + thin
               inner ring via box-shadow — mirroring the printed canvas. */
            style={payload.frame ? {
                border: '3px solid currentColor',
                boxShadow: 'inset 0 0 0 3px transparent, inset 0 0 0 5px currentColor',
                padding: '10px 6px 8px',
            } : undefined}>
            {brandBandBlock}
            {headerBlock}
            {nameFirst ? (
                <>
                    {titleBlock}
                    {payload.showDividers !== false && <hr className="border-t border-dashed border-dd-line my-1.5" />}
                    {dateBlock}
                </>
            ) : (
                <>
                    {dateBlock}
                    {payload.showDividers !== false && <hr className="border-t border-dashed border-dd-line my-1.5" />}
                    {titleBlock}
                </>
            )}
            {payload.showDividers !== false
                && (nameFirst || (payload.titleLines && payload.titleLines.length > 0))
                && <hr className="border-t border-dotted border-dd-line my-1.5" />}
            {(() => {
                // Meta size — width-clamped by the LONGEST line like the
                // print's per-line fit (a 40 mm roll drops it to 1).
                const cols = Math.max(8, Math.min(64, Number(payload.cols) || 30));
                const cfg = Math.max(1, Math.min(3, Number(payload.metaScale) || 1));
                const maxLen = Math.max(1, ...((payload.metaLines || []).map(m => String(m).length)));
                const fit = Math.max(1, Math.min(cfg, Math.floor(cols / maxLen)));
                // metaBold (2026-07-27 "every text editable").
                return (
                    <div className={`text-dd-text font-mono text-left leading-snug${payload.metaBold ? ' font-bold' : ''}`}
                        style={{ fontSize: `${11 * fit}px` }}>
                        {payload.metaLines && payload.metaLines.map((m, i) => (
                            <div key={i}>{m}</div>
                        ))}
                    </div>
                );
            })()}
            {/* Giant use-by band (2026-07-26 feature #3) — WYSIWYG with the
                printed label's huge weekday / discard-time line. Scale-aware
                (2026-07-27: admin useByBandScale slider); same flex-center +
                scaleX squeeze pattern as the title. */}
            {payload.useByBig && (() => {
                const cols = Math.max(8, Math.min(64, Number(payload.cols) || 30));
                const cfg = Math.max(2, Math.min(8, Number(payload.useByBandScale) || 4));
                const bW = Math.max(2, Math.min(cfg, Math.floor(cols / Math.max(1, payload.useByBig.length))));
                const bH = Math.max(bW, cfg);
                // bandBold (2026-07-27; default true = the old always-em).
                return (
                    <div className="my-0.5" style={{ display: 'flex', justifyContent: 'center', overflow: 'hidden' }}>
                        <span className={`${payload.bandBold !== false ? 'font-black' : 'font-normal'} tracking-widest text-dd-text`}
                            style={{
                                flex: 'none',
                                fontSize: `${7 * bH}px`,
                                lineHeight: 1.1,
                                ...(bW < bH ? { transform: `scaleX(${(bW / bH).toFixed(2)})`, transformOrigin: 'center' } : {}),
                            }}>
                            {payload.useByBig}
                        </span>
                    </div>
                );
            })()}
            {/* 2026-07-27 "every text editable": allergens / ingredients /
                notes / footer honor their new bold + size knobs. Size uses
                the same width-fit rule as the print (11px per scale unit,
                like the meta lines); bold defaults mirror the print
                (allergens + footer were always em → bold ON by default). */}
            {payload.allergens && payload.allergens.length > 0 && (() => {
                const cols = Math.max(8, Math.min(64, Number(payload.cols) || 30));
                const aLine = 'ALLERGENS: ' + payload.allergens.join(', ');
                const cfg = Math.max(1, Math.min(3, Number(payload.allergensScale) || 1));
                const fit = Math.max(1, Math.min(cfg, Math.floor(cols / Math.max(1, aLine.length))));
                return (
                    <>
                        {payload.showDividers !== false && <hr className="border-t border-dotted border-dd-line my-1.5" />}
                        <div className={`${payload.allergensBold !== false ? 'font-bold' : 'font-normal'} text-dd-text text-left`}
                            style={{ fontSize: `${11 * fit}px` }}>
                            {aLine}
                        </div>
                    </>
                );
            })()}
            {payload.ingredients && payload.ingredients.length > 0 && (() => {
                const cols = Math.max(8, Math.min(64, Number(payload.cols) || 30));
                const cfg = Math.max(1, Math.min(3, Number(payload.ingredientsScale) || 1));
                const maxLen = Math.max(1, ...payload.ingredients.map(ing => String(ing).slice(0, 30).length + 2));
                const fit = Math.max(1, Math.min(cfg, Math.floor(cols / maxLen)));
                return (
                    <>
                        {payload.showDividers !== false && <hr className="border-t border-dotted border-dd-line my-1.5" />}
                        <div className={`text-dd-text text-left${payload.ingredientsBold ? ' font-bold' : ''}`}
                            style={{ fontSize: `${11 * fit}px` }}>
                            {payload.ingredients.map((ing, i) => (
                                <div key={i}>• {String(ing).slice(0, 30)}</div>
                            ))}
                        </div>
                    </>
                );
            })()}
            {payload.notes && (() => {
                const cols = Math.max(8, Math.min(64, Number(payload.cols) || 30));
                const cfg = Math.max(1, Math.min(3, Number(payload.notesScale) || 1));
                const fit = Math.max(1, Math.min(cfg, Math.floor(cols / Math.max(1, String(payload.notes).length))));
                return (
                    <>
                        {payload.showDividers !== false && <hr className="border-t border-dotted border-dd-line my-1.5" />}
                        <div className={`italic text-dd-text-2 text-left${payload.notesBold ? ' font-bold' : ''}`}
                            style={{ fontSize: `${11 * fit}px` }}>
                            {payload.notes}
                        </div>
                    </>
                );
            })()}
            {descBlock}
            {addressBlock}
            {/* Footer only when the print has one (audit 2026-07-27 #1 —
                the old `|| 'DD MAU'` fallback previewed a footer the
                printer omits when the admin turned it off). */}
            {payload.footer && (() => {
                const cols = Math.max(8, Math.min(64, Number(payload.cols) || 30));
                const cfg = Math.max(1, Math.min(3, Number(payload.footerScale) || 1));
                const fit = Math.max(1, Math.min(cfg, Math.floor(cols / Math.max(1, String(payload.footer).length))));
                return (
                    <>
                        {payload.showDividers !== false && <hr className="border-t border-dashed border-dd-line my-1.5" />}
                        <div className={`${payload.footerBold !== false ? 'font-black' : 'font-normal'} tracking-wider text-dd-text`}
                            style={{ fontSize: `${11 * fit}px` }}>
                            {payload.footer}
                        </div>
                    </>
                );
            })()}
        </div>
    );
});

function pickIngredientsForLabel(recipe, language) {
    if (!recipe) return [];
    const list = language === 'es' && Array.isArray(recipe.ingredientsEs) && recipe.ingredientsEs.length
        ? recipe.ingredientsEs
        : (recipe.ingredientsEn || recipe.ingredients || []);
    return list.slice(0, 4).map(line => {
        const m = String(line).match(/^(?:\d+\s*[/\-]?\s*\d*\s*\w{0,12}\s*)?(.*)$/);
        const stripped = (m && m[1]) ? m[1] : line;
        return stripped.trim() || String(line);
    });
}

function locationLabel(loc) {
    if (loc === 'webster') return 'Webster';
    if (loc === 'maryland') return 'MD Heights';
    if (loc === 'both') return 'Both';
    return String(loc || '');
}

function errorToHuman(code, isEs) {
    return printErrorToHuman(code, isEs);
}
