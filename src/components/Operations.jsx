import { useState, useEffect, useRef, useMemo, useCallback, useDeferredValue, lazy, Suspense, memo } from 'react';
import { db, storage } from '../firebase';
import { TEST_MODE } from '../data/testMode';
import {
    doc, onSnapshot, query, collection, orderBy, limit, where, serverTimestamp,
    deleteField, arrayUnion, arrayRemove, runTransaction as _fsRunTransaction, increment, FieldPath,
    setDoc as _fsSetDoc,
    getDoc as _fsGetDoc,
    getDocs as _fsGetDocs,
    getDocsFromServer as _fsGetDocsFromServer,
    updateDoc as _fsUpdateDoc,
    addDoc as _fsAddDoc,
    writeBatch, waitForPendingWrites,
} from 'firebase/firestore';
// 2026-08-11 (full-app audit) — shadow-the-primitives watchdog coverage,
// same pattern as Schedule.jsx / ChatThread.jsx / AdminPanel.jsx. Operations
// is the HIGHEST-traffic page (shared line iPads that background-suspend all
// day — the exact wedged-transport trigger) and had 51 raw write sites with
// zero revive coverage: a wedged SDK left count bumps / checklist taps /
// cart saves hanging forever with no pill and no recovery. Module-level
// shadows give every existing call site watchdog coverage without touching
// them. Writes → watchdogWrite (revive + SyncPill + escalation), reads →
// watchdogRead (revive on hang only).
import { watchdogWrite, watchdogRead, watchdogTransaction } from '../data/firestoreRevive';
import { taskDueOnDay, recurrenceLabelFor, assigneesOnDay } from '../data/checklistRecurrence';
// 2026-08-25 audit — per-task transactional checklist writers (see the
// block comment above mutateOpsChecklistTask in taskPlan.js). The nine
// Tasks-tab writers below use these instead of whole-array
// writeChecklistPatch({ customTasks }) rewrites, which were last-writer-
// wins races between devices.
import { mutateOpsChecklistTask, appendOpsChecklistTask, swapOpsChecklistTasks } from '../data/taskPlan';
const setDoc = (...a) => watchdogWrite(_fsSetDoc(...a));
const updateDoc = (...a) => watchdogWrite(_fsUpdateDoc(...a));
const addDoc = (...a) => watchdogWrite(_fsAddDoc(...a));
const getDoc = (...a) => watchdogRead(_fsGetDoc(...a));
const getDocs = (...a) => watchdogRead(_fsGetDocs(...a));
// 2026-09-25 (Andrew: "trying to add items to the inventory list but its not
// working") — transactions were the one UNshadowed primitive here. A
// transaction must read the live doc from the SERVER first; on a wedged
// transport (after the phone sleeps) that read hung forever with no revive,
// no pill, no error — every catalog add/edit/move/delete silently never
// happened. Same shadow Schedule.jsx uses.
const runTransaction = (...a) => watchdogTransaction(_fsRunTransaction(...a));
// ⚠ EMPTY-FROM-CACHE LIE (2026-08-12, Andrew: "recent orders not showing
// up" mid-order): a slow default-source getDocs (>8s on store Wi-Fi)
// trips watchdogRead's revive network-cycle, and Firestore resolves the
// PENDING read from CACHE while the network is disabled — an empty cache
// "succeeds" with zero docs, so one-shot loaders honestly rendered "No
// past orders yet" over 73 real orders. Any one-shot getDocs whose empty
// result drives an empty-state MUST re-ask the server before believing
// an empty cached snapshot:
//   let snap = await getDocs(q);
//   if (snap.metadata.fromCache && snap.empty) snap = await getDocsFromServer(q);
const getDocsFromServer = (...a) => watchdogRead(_fsGetDocsFromServer(...a));
import { ref, getDownloadURL, uploadBytes, deleteObject } from 'firebase/storage';
import { t, autoTranslateItem } from '../data/translations';
import { isAdmin, isAdminId, LOCATION_LABELS, canViewLabor } from '../data/staff';
import { getLaborStatus, getLaborStatusHint } from '../data/labor';
import { INVENTORY_CATEGORIES, INVENTORY_LOCATIONS, INVENTORY_VENDORS, normalizeVendor, locationLabel, isDuplicateInventoryName, isDuplicateInCategory } from '../data/inventory';
import { formatCountStampLines, setCountStampLanguage, contributionWrites } from '../data/inventoryStamp';
import { planHoldsOnOpen, reconcileCountsDetailed, RELEASE_TIMEOUT_MS, settleIncHolds } from '../data/inventoryReconcile';
import { createTapCoalescer, DEFAULT_MAX_WAIT_MS } from '../data/inventoryTapCoalescer';
import { getReliabilityFlag } from '../data/reliabilityFlags';
import { createPlaceSaver, PLACE_REFRESH_MS, readInventoryPlace, saveInventoryPlace } from '../data/placeMemory';
import { nextSheetState, sheetText, sheetView } from '../data/sheetGate';
import { ADD_DEADLINE_MS, addFailedText, parkInventoryAddRow } from '../data/inventoryAddReport';
import SheetLoadingPanel from './SheetLoadingPanel';
import { registerReloadStash, peekReloadStash, peekReloadStashMeta, clearReloadStash, planStashRehydrate, resolveLostHolds } from '../data/reloadStash';
import { InventoryLocationJumpBar, InventoryMoreMenu, locationGroupKey, locationTitle, UNASSIGNED_LOCATION, keepLocationFolds } from './InventoryLayoutParts';
import { stableJson, hasAnyCount, isRemoteClearAdvanced, shouldIgnoreInventorySnapshot, shouldApplyInventorySnapshot, isServerConfirmedSnapshot } from '../data/inventoryStability';
// 2026-09-23 inventory bug batch — the catalog load-merge + every catalog
// edit (edit / move / delete / reorder / new ids) as pure, tested planners.
import { mergeSavedInventory, isListOverride, findItemById, nextCatalogItemId, planIdRemapWrites, planItemPatch, planItemMove, planItemDelete, planItemSwap } from '../data/inventoryCatalog';
import { centralToday, centralTomorrow, shouldAutoEmpty, deliveredDocId, buildHistoryDoc, formatDeliveryLabel } from '../data/inventoryDelivery';
// Trusted item-pricing engine (inventory pricing redesign). resolveTrustedPrice
// returns the priority-ranked price (manual > receipt > … > legacy scraped).
import { subscribeItemPrices, resolveTrustedPrice, PRICE_SOURCE_LABEL, cheapestVendor as pickCheapestVendor, lastOrdered as pickLastOrdered, orderQtyStats as pickOrderQty } from '../data/itemPricing';
import ItemPriceModal from './ItemPriceModal';
import PricingWorkspace from './PricingWorkspace';
import { subscribeActiveList } from '../data/inventoryLists';
import { useAiSearch } from '../data/aiSearch';
import { printViaNative, openExternalUrl } from '../capacitor-bridge';
const OrderMode = lazy(() => import('./OrderMode'));
// 2026-05-20 — date-code label printing on Epson TM-L100. Lazy so the
// ePOS-Print XML helper + preview only enter the Operations chunk
// when a staffer actually opens the quick-label modal.
const PrintLabelModal = lazy(() => import('./PrintLabelModal'));
// Print Center — free-form Word-style printing for ad-hoc kitchen
// notes / equipment status / single-batch markers. Lazy for the
// same reason.
const PrintCenter = lazy(() => import('./PrintCenter'));
import { escapeHtml as escH } from '../data/htmlEscape';
// Lazy-loaded sub-views — these are 500-1000+ line components that only
// render when their specific sub-tab is active. Eager-importing them
// added ~70KB gzip to the Operations chunk that wasn't needed for the
// initial Tasks view. With React.lazy + Vite, each becomes its own
// chunk loaded on first navigation to its tab.
const InventoryHistory   = lazy(() => import('./InventoryHistory'));
const PrepList           = lazy(() => import('./PrepList'));
// 2026-06-08 — Prep tab now renders the weekly PrepBoard (2-col planner).
// PrepList kept imported for easy one-line revert; its ops/prepList_ data is
// untouched.
const PrepBoard          = lazy(() => import('./PrepBoard'));
// 2026-12-12 — Prep tab now renders PrepPlanner (whole list → To prep → week
// calendar, live team editing). PrepBoard + its ops/prepBoard_* docs stay
// intact: swap the component below back to revert.
const PrepPlanner        = lazy(() => import('./PrepPlanner'));
const SauceLog           = lazy(() => import('./SauceLog'));
// SauceLogBohBanner stays eager — it's small (128 lines) and renders
// inline as a banner above the Tasks list, not behind a sub-tab.
import SauceLogBohBanner from './SauceLogBohBanner';
import { rolledSauceRequests } from '../data/sauces';
import { clampCounts, reuseUnchanged } from '../data/inventoryReconcile';
// CartPlanView — focused vendor-assignment workflow inside the cart
// modal. Eager (small file, opened only when Plan is tapped but
// shouldn't show a loading flash when the manager hits the button
// mid-ordering).
import CartPlanView from './CartPlanView';
import { toast, undoToast } from '../toast';
import { fileToScaledBlob } from '../data/parseReceipt';
import { useAppData } from '../v2/AppDataContext';
// CSV importer — lazy so the parser doesn't bloat the Operations chunk
// for the common case where nobody clicks Import.
const VendorCsvImportModal = lazy(() => import('./VendorCsvImportModal'));
// Assign Tasks sub-tab — manager-side task assignment with a growing,
// searchable library of past tasks. Lazy because most ops sessions are
// inventory / checklist work; only managers using the Assign view pull
// in this chunk.
const AssignTasksPanel = lazy(() => import('./AssignTasksPanel'));
// Wall Tasks admin sub-tab — edits the short list shown on the
// kitchen wall tablet (TaskDisplay rendered at ?display=walltasks).
// Lazy: only managers using the wall pull in this chunk.
const WallTasksAdmin = lazy(() => import('./WallTasksAdmin'));
// 2026-05-24 — per-task assignee picker (bottom sheet, multi-select).
// Lazy so the modal chunk doesn't enter the graph unless admin opens
// it; the modal is admin/manager-only.
const AssigneePickerModal = lazy(() => import('./AssigneePickerModal'));
import ModalPortal from './ModalPortal';

// Constants
// Time-period concept (morning/afternoon/night) was tried and abandoned — only
// "all" remains. We keep the single-period TIME_PERIODS array so the data
// shape stays compatible (customTasks[side]["all"]) and the foreach loops
// that walk it stay correct. Hoisted out of the component so React doesn't
// re-allocate them on every render.
const TIME_PERIODS = [{ id: "all", nameEn: "All Tasks", nameEs: "Todas las Tareas" }];
const PERIOD_KEY = "all"; // the only period that ever exists
const DEFAULT_CHECKLIST_TASKS = { FOH: { all: [] }, BOH: { all: [] } };
const DEFAULT_LISTS = { FOH: [{ id: "FOH_0", assignee: "" }], BOH: [{ id: "BOH_0", assignee: "" }] };
const FOH_ROLES_LIST = ["FOH", "Manager", "Owner", "Shift Lead", "Marketing"];
const CHECKLIST_VERSION = 2;
const BUSINESS_TZ = "America/Chicago";

// Task categories — restaurant-specific. Each task gets one. Drives:
//   - color border / chip on each task card
//   - filter chips at the top of the task list
//   - audit grouping in history (Phase 2)
// Order matters — it's the display order in the filter row.
const TASK_CATEGORIES = [
    { id: "cleaning",   emoji: "🧽", labelEn: "Cleaning",      labelEs: "Limpieza",          color: "bg-blue-100 text-blue-800 border-blue-300" },
    { id: "foodsafety", emoji: "🛡️", labelEn: "Food Safety",   labelEs: "Seguridad",         color: "bg-red-100 text-red-800 border-red-300" },
    { id: "cash",       emoji: "💵", labelEn: "Cash",           labelEs: "Efectivo",          color: "bg-green-100 text-green-800 border-green-300" },
    { id: "inventory",  emoji: "📦", labelEn: "Inventory",      labelEs: "Inventario",        color: "bg-purple-100 text-purple-800 border-purple-300" },
    { id: "prep",       emoji: "🔪", labelEn: "Prep",           labelEs: "Preparación",       color: "bg-amber-100 text-amber-800 border-amber-300" },
    { id: "drinks",     emoji: "🧋", labelEn: "Drinks/Bar",     labelEs: "Bebidas/Bar",       color: "bg-pink-100 text-pink-800 border-pink-300" },
    { id: "other",      emoji: "📋", labelEn: "Other",          labelEs: "Otro",              color: "bg-gray-100 text-gray-700 border-gray-300" },
];
const TASK_CATEGORY_BY_ID = Object.fromEntries(TASK_CATEGORIES.map(c => [c.id, c]));
const getCategoryFor = (task) => TASK_CATEGORY_BY_ID[task?.category] || TASK_CATEGORY_BY_ID.other;

// Day-of-week ANCHORED TO CHICAGO (BUSINESS_TZ), not the device's local zone.
// Without this, a phone in HKT after Chicago-Sunday-11pm shows Monday's tasks
// to a user whose business day is still Sunday.
const _dowFmtChicago = new Intl.DateTimeFormat("en-US", { timeZone: BUSINESS_TZ, weekday: "short" });
const _DOW_MAP = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const getBusinessDow = (d = new Date()) => _DOW_MAP[_dowFmtChicago.format(d)] ?? d.getDay();

// Recurrence options for tasks. Tasks with a recurrence pattern only show on
// matching days. Default "daily" (or unset = daily) means show every day.
// Matchers receive a Date and use the Chicago day-of-week.
const TASK_RECURRENCE = [
    { id: "daily",     labelEn: "Every day",       labelEs: "Cada día",         match: () => true },
    { id: "weekday",   labelEn: "Weekdays",        labelEs: "Lunes-Viernes",    match: (d) => { const w = getBusinessDow(d); return w >= 1 && w <= 5; } },
    { id: "weekend",   labelEn: "Weekends",        labelEs: "Fines de semana",  match: (d) => { const w = getBusinessDow(d); return w === 0 || w === 6; } },
    { id: "monday",    labelEn: "Mondays",         labelEs: "Lunes",            match: (d) => getBusinessDow(d) === 1 },
    { id: "tuesday",   labelEn: "Tuesdays",        labelEs: "Martes",           match: (d) => getBusinessDow(d) === 2 },
    { id: "wednesday", labelEn: "Wednesdays",      labelEs: "Miércoles",        match: (d) => getBusinessDow(d) === 3 },
    { id: "thursday",  labelEn: "Thursdays",       labelEs: "Jueves",           match: (d) => getBusinessDow(d) === 4 },
    { id: "friday",    labelEn: "Fridays",         labelEs: "Viernes",          match: (d) => getBusinessDow(d) === 5 },
    { id: "saturday",  labelEn: "Saturdays",       labelEs: "Sábados",          match: (d) => getBusinessDow(d) === 6 },
    { id: "sunday",    labelEn: "Sundays",         labelEs: "Domingos",         match: (d) => getBusinessDow(d) === 0 },
];
const TASK_RECURRENCE_BY_ID = Object.fromEntries(TASK_RECURRENCE.map(r => [r.id, r]));
// 2026-08-19 — shared matcher (src/data/checklistRecurrence.js) so the
// Planner's new "certain weekdays" ('days' + recurDays) and "certain
// calendar days" ('dates' + recurDates) show here on exactly the right
// days. Presets behave as before.
const _dateKeyChicago = new Intl.DateTimeFormat("en-CA", { timeZone: BUSINESS_TZ, year: "numeric", month: "2-digit", day: "2-digit" });
const taskShowsToday = (task, date = new Date()) =>
    taskDueOnDay(task, getBusinessDow(date), _dateKeyChicago.format(date));

// Current Chicago wall-clock minutes-since-midnight. Used by overdue/urgency
// checks so a "2:30 PM" deadline triggers correctly regardless of the device's
// local zone or DST state.
const _chiTimeFmt = new Intl.DateTimeFormat("en-US", {
    timeZone: BUSINESS_TZ, hour12: false, hour: "2-digit", minute: "2-digit",
});
const getBusinessMinutesNow = (now = new Date()) => {
    let hh = 0, mm = 0;
    for (const p of _chiTimeFmt.formatToParts(now)) {
        if (p.type === "hour") hh = Number(p.value);
        if (p.type === "minute") mm = Number(p.value);
    }
    return (hh % 24) * 60 + mm;
};
const isPastTimeOfDay = (completeBy, now = new Date()) => {
    if (!completeBy) return false;
    const [hh, mm] = completeBy.split(":").map(Number);
    if (!Number.isFinite(hh) || !Number.isFinite(mm)) return false;
    return getBusinessMinutesNow(now) > (hh * 60 + mm);
};

// Skip-with-reason options. Picker (not free text) so we can analyze later.
const SKIP_REASONS = [
    { id: "out_of_stock",     emoji: "🚫", labelEn: "Out of stock",       labelEs: "Sin existencia" },
    { id: "equipment_broken", emoji: "🔧", labelEn: "Equipment broken",   labelEs: "Equipo dañado" },
    { id: "no_time",          emoji: "⏰", labelEn: "Ran out of time",    labelEs: "Sin tiempo" },
    { id: "not_needed",       emoji: "✋", labelEn: "Not needed today",   labelEs: "No se necesita hoy" },
    { id: "other",            emoji: "❓", labelEn: "Other (note)",       labelEs: "Otro (nota)" },
];
const SKIP_REASON_BY_ID = Object.fromEntries(SKIP_REASONS.map(r => [r.id, r]));

// ── Vendor → inventory match seed data ───────────────────────────────────────
// These were originally hardcoded inside the component (SYSCO_OVERRIDES,
// SYSCO_ITEM_CATEGORIES). They now seed Firestore on first run; after that the
// authoritative source is config/vendor_matches and config/vendor_categories.
// The Match Audit UI in the Pricing tab edits those Firestore docs live.
const HARDCODED_SYSCO_MATCH_SEED = {
    "5106402": "0-26", "7952468": "0-27", "7411241": "0-28",
    "7950306": "0-25", "2398519": "0-32", "7350788": "1-19",
    "7078475": "1-12", "1008010": "1-5", "1491810": "1-4",
    "1821529": "1-21", "4390807": "9-9", "0937631": "9-2",
    "4671434": "4-12", "7257721": "3-54", "7011275": "3-54",
    "7385215": "7-4", "6977799": "7-65", "2102038": "7-54",
    "9904133": "7-74", "9903882": "7-74", "9904135": "7-74",
    "9904127": "7-74", "9904138": "7-74", "0616526": "8-3",
    "7670021": "8-4", "7260143": "8-1", "9901417": "8-2",
    "5287489": "8-12", "5256670": "8-18", "8265625": "8-5",
    "5061239": "8-13", "4278760": "8-8",
};
const HARDCODED_SYSCO_CATEGORY_SEED = {
    // Proteins & Seafood
    "6034780": "Proteins & Seafood", "7246665": "Proteins & Seafood",
    "2398519": "Proteins & Seafood", "5636997": "Proteins & Seafood",
    "7411241": "Proteins & Seafood", "5351494": "Proteins & Seafood",
    // Produce
    "5818259": "Produce", "1675859": "Produce", "1491810": "Produce",
    "1008010": "Produce", "7078475": "Produce", "5179760": "Produce",
    "5430934": "Produce", "1908318": "Produce", "5852689": "Produce",
    "7759566": "Produce", "5893973": "Produce", "4678555": "Produce",
    "7350788": "Produce", "5131753": "Produce", "1821529": "Produce",
    // Dairy & Eggs
    "4906361": "Dairy & Eggs", "6680073": "Dairy & Eggs", "3051695": "Dairy & Eggs",
    // Beverages
    "6236614": "Beverages", "4306627": "Beverages", "7101689": "Beverages",
    // Supplies & Packaging
    "7701311": "Supplies & Packaging", "7213296": "Supplies & Packaging",
    "6155841": "Supplies & Packaging", "6138219": "Supplies & Packaging",
    "3438292": "Supplies & Packaging", "4681957": "Supplies & Packaging",
    "7385215": "Supplies & Packaging", "6669499": "Supplies & Packaging",
    "6541129": "Supplies & Packaging", "9904133": "Supplies & Packaging",
    "9903882": "Supplies & Packaging", "9904135": "Supplies & Packaging",
    "9904127": "Supplies & Packaging", "9904138": "Supplies & Packaging",
    "2102038": "Supplies & Packaging", "6855423": "Supplies & Packaging",
    "6298877": "Supplies & Packaging", "5597443": "Supplies & Packaging",
    // Cleaning & Chemicals
    "9792611": "Cleaning & Chemicals", "7260143": "Cleaning & Chemicals",
    "1293212": "Cleaning & Chemicals", "0616526": "Cleaning & Chemicals",
    "4278760": "Cleaning & Chemicals", "6350461": "Cleaning & Chemicals",
    "7670021": "Cleaning & Chemicals",
    // Sauces & Condiments
    "4136768": "Sauces & Condiments", "7257721": "Sauces & Condiments",
    "7011275": "Sauces & Condiments", "4485085": "Sauces & Condiments",
    // Other Food
    "0937631": "Other Food", "4390807": "Other Food",
};

// Business-day date key (YYYY-MM-DD) anchored to America/Chicago, not the device's local zone.
// All checklists, history docs, and break plans key off the business day, so a staff phone
// in a different zone (or a UTC server) would otherwise roll over at the wrong wall-clock time
// and could overwrite the prior day's history doc.
const _todayKeyFmt = new Intl.DateTimeFormat("en-CA", { timeZone: BUSINESS_TZ, year: "numeric", month: "2-digit", day: "2-digit" });
const getTodayKey = (d = new Date()) => _todayKeyFmt.format(d); // en-CA emits YYYY-MM-DD
// Daily checklist rollover, done ONCE and safely (2026-12-12 review): a
// transaction reads the LIVE server doc and only archives + resets when its
// date is still not today. Both rollover paths (the midnight tick and the
// first server snapshot of the day) go through here, so a device waking up
// hours late — or two devices rolling at the same moment — can no longer
// write checks:{} over checkmarks staff already made today.
const _hasRealChecks = (c) => Object.keys(c || {}).some(k => !k.includes("_by") && !k.includes("_at") && !k.includes("_photo") && !k.includes("_followUp") && c[k] === true);
async function rollChecklistDay(loc, todayKey) {
    const liveRef = doc(db, "ops", "checklists2_" + loc);
    return runTransaction(db, async (t) => {
        const s = await t.get(liveRef);
        if (!s.exists()) return false;
        const d = s.data() || {};
        if (!d.date || d.date === todayKey) return false;          // already rolled (by us or another device)
        const prev = d.checks || {};
        if (_hasRealChecks(prev)) {
            t.set(doc(db, "checklistHistory_" + loc, d.date), {
                checks: prev, customTasks: d.customTasks || {}, assignments: d.assignments || {}, lists: d.lists || {},
                date: d.updatedAt || new Date().toISOString(), version: CHECKLIST_VERSION,
            });
        }
        t.update(liveRef, { checks: {}, date: todayKey, updatedAt: new Date().toISOString() });
        return true;
    });
}
const addDaysKey = (key, n) => {
    // key is YYYY-MM-DD; anchor at noon UTC to avoid DST/zone edges, then add n days.
    const [y, m, day] = key.split("-").map(Number);
    const t = new Date(Date.UTC(y, m - 1, day, 12, 0, 0));
    t.setUTCDate(t.getUTCDate() + n);
    return t.toISOString().slice(0, 10);
};

// Inventory search matcher. Narrow on purpose: only the English + Spanish item name.
// Wider fields (vendor, brand, subcat, pack, IDs) cause flood matches — e.g. typing "garlic"
// would surface every item in a "Garlic & Onions" subcategory, or every item from a vendor
// whose name happens to contain the query. The vendor/pricing tabs already group by those
// dimensions, so users who want vendor- or brand-scoped browsing use those tabs.
const itemMatchesSearch = (item, searchLower) => {
    if (!searchLower) return true;
    if (item.name && String(item.name).toLowerCase().includes(searchLower)) return true;
    if (item.nameEs && String(item.nameEs).toLowerCase().includes(searchLower)) return true;
    return false;
};

// Vendor-color helper — pure, module-scope so it can be passed
// into React.memo'd children without breaking shallow-equality
// (function identity stays stable for the lifetime of the bundle).
function vendorColorFor(v) {
    return v === "Sysco" ? "blue" : v === "US Foods" ? "orange" : "gray";
}

// InventoryCountInput — quantity input that commits on blur / Enter
// instead of on every keystroke. Andrew 2026-05-30 audit fix.
//
// Why: the previous in-place input fired updateInventoryCount (which
// wraps a Firestore runTransaction + an audit-log addDoc) on every
// keystroke. Typing "100" produced THREE transactions back-to-back,
// each retrying on conflict if another phone touched the same item.
// Under heavy use this serialized into noticeable lag.
//
// Now: local typed value while the field is focused, single commit
// when the staffer tabs away / presses Enter / taps elsewhere. If
// nothing actually changed (typed same number that was already there)
// we no-op so we don't churn the audit log either. The +/- buttons
// still call updateInventoryCount directly — those are intentional
// single-tap commits.
const InventoryCountInput = memo(function InventoryCountInput({ value, onCommit, language, className, disabled = false }) {
    const [local, setLocal] = useState(String(value || 0));
    const [editing, setEditing] = useState(false);
    // `dirty` = the user actually TYPED in this field (vs merely focused/tapped into
    // it). 2026-06-30 data-loss fix: previously the field latched `editing` on FOCUS
    // and only re-synced from `value` on blur. So if you tapped into the field, then
    // tapped the +/- buttons (which bump `value`), the field kept showing the OLD
    // number — and on blur it wrote that stale number back as an ABSOLUTE count,
    // silently erasing every increment. Now: a bare focus is NOT dirty, so external
    // +/- value changes still flow into the display, and blur only commits if the
    // user actually typed. A focus-then-button-then-blur (no typing) is a no-op.
    const [dirty, setDirty] = useState(false);
    // Mirror the external value into the input unless the user is mid-TYPE (dirty),
    // so a sync from Firestore / a +/- tap updates the display without snapping a
    // half-typed entry back.
    useEffect(() => {
        if (!editing || !dirty) setLocal(String(value || 0));
    }, [value, editing, dirty]);
    const commit = (raw) => {
        const n = parseInt(raw || '0', 10);
        const safe = Number.isFinite(n) && n >= 0 ? n : 0;
        if (safe !== (Number.isFinite(value) ? value : 0)) {
            onCommit(safe);
        }
    };
    // 2026-06-20 (QA audit O6) — flush a half-typed count on unmount. The input
    // commits only on blur/Enter; on touch devices, navigating away (bottom-nav
    // tap, app background, idle relock) unmounts the field before a clean blur,
    // silently losing a typed bulk entry like "48". Only flush an ACTUALLY-TYPED
    // (dirty) value so an un-typed focus can't clobber a +/- on unmount.
    const flushRef = useRef({ dirty: false, local: '', commit });
    flushRef.current = { dirty, local, commit };
    useEffect(() => () => {
        const f = flushRef.current;
        if (f.dirty) f.commit(f.local);
    }, []);
    const numericLocal = parseInt(local || '0', 10) || 0;
    const inputClass = className || `w-12 h-9 text-center font-bold text-lg rounded-lg border-2 ${numericLocal > 0 ? "text-green-700 border-green-200 bg-white" : "text-gray-300 border-gray-200 bg-white"} focus:border-mint-700 focus:outline-none tabular-nums`;
    return (
        <input
            disabled={disabled}
            type="text"
            inputMode="numeric"
            pattern="[0-9]*"
            value={local}
            onChange={(e) => {
                setEditing(true);
                setDirty(true);
                const raw = e.target.value.replace(/[^0-9]/g, '');
                setLocal(raw);
            }}
            onFocus={(e) => {
                setEditing(true);  // focused, but NOT dirty — a bare focus must never commit
                e.target.select();
            }}
            onBlur={(e) => {
                setEditing(false);
                if (dirty) commit(e.target.value);
                setDirty(false);
            }}
            onKeyDown={(e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    e.currentTarget.blur();
                }
            }}
            aria-label={language === "es" ? "Cantidad" : "Quantity"}
            className={disabled ? `${inputClass} opacity-50 cursor-not-allowed` : inputClass}
        />
    );
});

// CartRow — one `<tr>` of the cart comparison table. Memoized so
// typing a count, toggling a vendor override, or any unrelated
// Operations re-render does NOT re-render the other 199 rows.
//
// Andrew 2026-05-29 perf batch D #2. The cart's comparison table
// can hold 200+ items × 8 vendor columns = 1600+ cells. Before
// memoization, ANY parent re-render reconciled every cell.
//
// Props are all stable primitives or stable references:
//   r            — row object identity is stable because cartData
//                  is memoized at the parent (same array, same
//                  object refs across unrelated re-renders).
//   vendorList   — stable for the same reason.
//   myEffVendor  — string or empty string; only changes for THIS
//                  row when this row's override changes.
//   isOverridden — boolean; same story.
// React.memo's default shallow compare is sufficient.
const CartRow = memo(function CartRow({ r, vendorList, myEffVendor, isOverridden, itemPrices, isEn }) {
    const cheapestVendor = r.vendorPrices.find(p => p.price != null)?.vendor;
    const isVendorOnly = r.kind === "vendor-only";
    // Trusted "where's it cheapest + last ordered" from the new item_prices
    // engine (manual / receipt), independent of the scraped vendor columns.
    const tp = (itemPrices && r.id) ? itemPrices[r.id] : null;
    const tCheap = tp ? pickCheapestVendor(tp) : null;
    const tLast = tp ? pickLastOrdered(tp) : null;
    const tQty = tp ? pickOrderQty(tp) : null;
    const fmtQty = (n) => (n == null ? '' : (Number.isInteger(n) ? String(n) : n.toFixed(1)));
    return (
        <tr
            className={`border-t border-gray-300 transition ${
                isVendorOnly ? "bg-orange-50/40" : "hover:bg-gray-50"
            }`}
            style={isOverridden ? { boxShadow: 'inset 3px 0 0 0 #b45309' } : undefined}
        >
            <td className="px-3 py-2">
                <div className="font-medium text-gray-800 flex items-center gap-1 flex-wrap">
                    {isVendorOnly && (
                        <span className={`text-[9px] font-bold px-1 py-0.5 rounded border bg-${vendorColorFor(r.vendorOnlyOrigin)}-100 text-${vendorColorFor(r.vendorOnlyOrigin)}-700 border-${vendorColorFor(r.vendorOnlyOrigin)}-300`}>
                            {r.vendorOnlyOrigin}
                        </span>
                    )}
                    {r.addedFromVendor && (
                        <span className={`w-1.5 h-1.5 rounded-full bg-${vendorColorFor(r.addedFromVendor)}-500`} title={`Added from ${r.addedFromVendor}`} />
                    )}
                    <span>{r.name}</span>
                    {myEffVendor && (
                        <span className={`text-[9px] font-bold px-1.5 py-0.5 rounded ${
                            isOverridden
                                ? 'bg-amber-100 text-amber-700 border border-amber-300'
                                : 'bg-gray-100 text-gray-500 border border-gray-200'
                        }`}>
                            {isOverridden ? '📌 ' : ''}{myEffVendor}
                        </span>
                    )}
                </div>
                <div className="text-[10px] text-gray-400">{r.category}{r.pack ? ` · ${r.pack}` : ""}</div>
                {(tCheap || tLast || tQty) && (
                    <div className="mt-0.5 flex flex-col gap-0.5 text-[10px] leading-tight">
                        {tCheap && tCheap.vendor && (
                            <span className="text-emerald-700 font-semibold">
                                🏆 {isEn ? 'Best' : 'Mejor'}: ${tCheap.perUnit != null ? `${tCheap.perUnit.toFixed(2)}/${tCheap.unit}` : Number(tCheap.price).toFixed(2)} · {tCheap.vendor}
                            </span>
                        )}
                        {tLast && (
                            <span className="text-gray-500">
                                ↩ {isEn ? 'Last' : 'Última'}: ${Number(tLast.price).toFixed(2)} · {tLast.vendor}{tLast.at ? ` (${String(tLast.at).slice(0, 10)})` : ''}
                            </span>
                        )}
                        {tQty && (
                            <span className="text-amber-700">
                                📦 {isEn ? 'Order qty' : 'Cantidad'}: {isEn ? 'last' : 'última'} {fmtQty(tQty.lastQty)}{tQty.count > 1 ? ` · ${isEn ? 'avg' : 'prom'} ${fmtQty(tQty.avgQty)}` : ''}
                            </span>
                        )}
                    </div>
                )}
            </td>
            <td className="text-center px-2 py-2 font-bold text-mint-700">{r.qty}</td>
            {vendorList.map(v => {
                const p = r.vendorPrices.find(vp => vp.vendor === v);
                if (!p || p.price == null) return <td key={v} className="text-right px-2 py-2 text-gray-300 text-xs">—</td>;
                const isCheapest = v === cheapestVendor && r.vendorPrices.filter(vp => vp.price != null).length > 1;
                const lineTotal = r.qty * p.price;
                return (
                    <td key={v} className={`text-right px-2 py-2 ${isCheapest ? "bg-green-50" : ""}`}>
                        <div className={`text-sm ${isCheapest ? "font-bold text-green-700" : "text-gray-700"}`}>
                            {isCheapest && "🏆 "}${p.price.toFixed(2)}
                        </div>
                        <div className="text-[10px] text-gray-500">= ${lineTotal.toFixed(2)}{p.pack ? ` · ${p.pack}` : ""}</div>
                    </td>
                );
            })}
        </tr>
    );
});

// InventorySyncBadge — the per-row save state, shared by every inventory view
// (2026-09-09; the Location view never showed one and the category view had
// no 'conflict'). saving = amber pulse; saved = emerald (auto-clears 2 s);
// error = sticky red "tap again"; conflict = sticky orange "changed elsewhere".
const InventorySyncBadge = memo(function InventorySyncBadge({ status, language, size = 10 }) {
    if (!status) return null;
    const es = language === "es";
    const cls = `text-[${size}px] inline-flex items-center gap-1 leading-tight`;
    // Saving / Saved are TRANSIENT (every tap, ~3 s): they hang in a
    // zero-height slot so the row never grows and shrinks under the next
    // tap (rows below used to jump ~18px per tap — 2026-12-12 review).
    // The sticky error/conflict states below stay in the flow on purpose.
    if (status === 'saving') return (
        <span className="relative block h-0 w-full" aria-live="polite"><span className={`${cls} text-amber-700 absolute right-0 top-0 whitespace-nowrap`}><span className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse" />{es ? "Guardando…" : "Saving…"}</span></span>
    );
    if (status === 'saved') return (
        <span className="relative block h-0 w-full" aria-live="polite"><span className={`${cls} text-emerald-700 absolute right-0 top-0 whitespace-nowrap`}><span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />{es ? "Guardado" : "Saved"}</span></span>
    );
    if (status === 'error') return (
        <p className={`${cls} text-red-700 font-bold`}><span className="w-1.5 h-1.5 rounded-full bg-red-500" />{es ? "Error al guardar — toca de nuevo" : "Save failed — tap again"}</p>
    );
    if (status === 'conflict') return (
        <p className={`${cls} text-orange-700 font-bold`}><span className="w-1.5 h-1.5 rounded-full bg-orange-500" />{es ? "Cambió en otro dispositivo — revisa" : "Changed elsewhere — check the count"}</p>
    );
    return null;
});

// LocationItemRow — one row of the Location view's count list. Memoized so
// changing the count on one item only repaints THAT row instead of all 300.
//
// Andrew 2026-05-29 perf batch D continuation. The Location view flattens
// every counted item across categories into one big list (potentially
// 300+ rows). Without memoization, every quantity tweak rerendered the
// entire list. The handler `onUpdate` MUST be stable (parent should pass
// the parent's updateInventoryCount directly — it's already a closure-
// bound method that's stable across renders within Operations).
//
// Props are all stable primitives or stable references:
//   id       — string, stable per item
//   name     — string
//   catName  — string (the originating category, shown as a tiny badge)
//   subcat   — string
//   pack     — string
//   count    — number; changes when this specific row's count changes
//   language — string
//   onUpdate — function ref (parent's updateInventoryCount)
// `stamp` is a pre-formatted STRING, not the countMeta object: this row is
// memo'd, and an object prop would be a fresh identity on every parent render,
// defeating the memo across the whole (long) location list.
const LocationItemRow = memo(function LocationItemRow({
    id, name, catName, subcat, pack, count, language, onUpdate, stamp,
    // Per-row save state (2026-09-09): the default Location view never showed
    // it — only the category/vendor views had the dots — so an unconfirmed
    // hold after a forced reload (or a plain failed save) was invisible here.
    syncStatus,
    // Release B: a saved copy is on screen, so − and typed entry wait for the server.
    countLocked = false,
}) {
    return (
        <div className={`ddmau-inv-cv flex items-center justify-between gap-2 px-3 py-2 ${count > 0 ? 'bg-green-50/50' : ''}`}>
            <div className="flex-1 min-w-0 pr-2">
                <p className={`text-sm font-semibold truncate ${count > 0 ? 'text-green-800' : 'text-gray-800'}`}>
                    {name}
                </p>
                <div className="text-[10px] text-gray-400 truncate">
                    {catName}
                    {subcat && ` · ${subcat}`}
                    {pack && ` · ${pack}`}
                </div>
            </div>
            {/* 2026-05-30 audit fix — bumped counter buttons from 36px (w-9 h-9)
                to 44px (w-11 h-11) to hit Apple HIG minimum tap target, and
                widened the gap so an oily-finger rush count doesn't mis-tap
                +/-. Input grew proportionally (w-14 h-11). */}
            {/* Column, not a row: the who/when stamp sits UNDER the −/count/+
                cluster (Andrew 2026-07-31). items-end keeps it right-aligned
                with the + button. */}
            <div className="flex flex-col items-end gap-1 flex-shrink-0">
            <div className="flex items-center gap-2">
                <button onClick={() => onUpdate(id, Math.max(0, count - 1), -1)} disabled={countLocked}
                    className={`w-11 h-11 rounded-lg font-bold text-lg flex items-center justify-center transition disabled:opacity-40 disabled:cursor-not-allowed ${count > 0 ? 'bg-red-100 text-red-700 hover:bg-red-200' : 'bg-gray-100 text-gray-400'}`}>{"\u{2212}"}</button>
                {/* 2026-06-13 perf — was a raw onChange input that wrote to
                    Firestore on EVERY keystroke (typing "100" = 3 audit docs +
                    3 inventory updates). The location view is the DEFAULT
                    counting view, so this was the heaviest write path. Now uses
                    the same commit-on-blur InventoryCountInput the category
                    view already uses: one write per finished entry. The +/-
                    buttons still write per tap (single write each, fine). */}
                <InventoryCountInput
                    value={count}
                    onCommit={(n) => onUpdate(id, n)}
                    language={language}
                    disabled={countLocked}
                    className="w-14 h-11 text-center text-base font-bold rounded-lg border-2 border-gray-200 bg-white text-gray-800 focus:border-mint-500 focus:outline-none tabular-nums" />
                <button onClick={() => onUpdate(id, count + 1, 1)}
                    className="w-11 h-11 rounded-lg bg-mint-100 text-mint-700 hover:bg-mint-200 font-bold text-lg flex items-center justify-center transition">{"+"}</button>
            </div>
                {stamp && count > 0 && (
                    <p className="text-[10px] text-mint-700 leading-tight text-right whitespace-pre-line">
                        {"\u{2713}"} {stamp}
                    </p>
                )}
                {/* Always-present slot so the column's gap never appears/disappears with the badge. */}
                <div className="w-full flex justify-end min-h-0"><InventorySyncBadge status={syncStatus} language={language} size={10} /></div>
            </div>
        </div>
    );
});

// Header row + labor bubble, split out of Operations (2026-12-12 review):
// useAppData() re-renders its caller on EVERY app-wide change (each
// notification, mark-read, shift edit, 86 doc…). Operations only needed
// `labor` from it, but subscribing there re-rendered the whole ~11k-line
// page dozens–hundreds of times an hour. Now only this small header does.
const OpsLaborHeader = memo(function OpsLaborHeader({ language, canView }) {
    const { labor: laborData } = useAppData();
    const [showLaborDetails, setShowLaborDetails] = useState(false);
    return (
        <>
                    <div className="flex items-center justify-between gap-3 mb-4">
                        <h2 className="text-2xl font-black text-dd-text tracking-tight shrink-0">📋 {t("dailyOps", language)}</h2>
                        {canView && laborData && laborData.laborPercent !== undefined && (() => {
                            // 2026-05-26 — route through getLaborStatus() so a
                            // failed Toast scraper (laborCost: 0 with real
                            // netSales) shows a red "—" pill with the
                            // "Toast scraper offline" hint instead of a
                            // deceptive green "0.0%". Outage context in
                            // src/data/labor.js.
                            const laborStatus = getLaborStatus(laborData);
                            const pct = laborStatus.laborPercent;
                            const updatedAt = laborStatus.updatedAt;
                            const minutesAgo = laborStatus.minutesAgo;
                            const isStale = laborStatus.isStale;
                            const isBroken = laborStatus.isBroken;
                            const color = isBroken
                                ? { bg: "bg-red-50",     border: "border-red-300",     text: "text-red-700",     emoji: "\u{26A0}\u{FE0F}" }
                                : pct == null ? { bg: "bg-gray-50", border: "border-gray-300", text: "text-gray-500", emoji: "\u{1F4CA}" }
                                : pct <= 22 ? { bg: "bg-emerald-50", border: "border-emerald-300", text: "text-emerald-700", emoji: "\u{2705}" }
                                : pct <= 27 ? { bg: "bg-amber-50",   border: "border-amber-300",   text: "text-amber-700",   emoji: "\u{26A0}\u{FE0F}" }
                                :             { bg: "bg-red-50",     border: "border-red-300",     text: "text-red-700",     emoji: "\u{1F534}" };
                            const updatedLabel = updatedAt
                                ? updatedAt.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
                                : "--";
                            const agoLabel = minutesAgo === null ? ""
                                : minutesAgo === 0 ? (language === "es" ? "ahora" : "just now")
                                : `${minutesAgo} min`;
                            const titleHint = isBroken
                                ? getLaborStatusHint(laborStatus, language)
                                : `${t("laborPercent", language)} · ${updatedLabel}${agoLabel ? ` (${agoLabel})` : ""}`;
                            return (
                                <button
                                    type="button"
                                    onClick={() => setShowLaborDetails(v => !v)}
                                    title={titleHint}
                                    className={`shrink-0 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-sm font-black tabular-nums shadow-sm transition active:scale-95 ${color.bg} ${color.border} ${color.text}`}
                                >
                                    <span className="text-base leading-none">{color.emoji}</span>
                                    <span>{pct != null ? pct.toFixed(1) + "%" : "—"}</span>
                                    {isStale && !isBroken && <span className="text-[10px] opacity-70">⏱</span>}
                                </button>
                            );
                        })()}
                    </div>

                    {/* Expanded labor details — pops out under the header
                        when the bubble is tapped. Carries the original
                        information that used to live in the full-width card
                        (last updated time, minutes-ago, progress bar with
                        the 25% target marker) for managers who actually
                        want the breakdown, without forcing it on every
                        page load. Renders null when collapsed OR when the
                        viewer can't see labor at all. */}
                    {showLaborDetails && canView && laborData && laborData.laborPercent !== undefined && (() => {
                        const laborStatus = getLaborStatus(laborData);
                        const pct = laborStatus.laborPercent;
                        const updatedAt = laborStatus.updatedAt;
                        const minutesAgo = laborStatus.minutesAgo;
                        const isStale = laborStatus.isStale;
                        const isBroken = laborStatus.isBroken;
                        return (
                            <div className="bg-white border border-dd-line rounded-xl p-3 mb-4 shadow-sm">
                                <div className="flex items-baseline justify-between text-xs mb-2">
                                    <span className="font-semibold text-gray-500 uppercase tracking-wider">{t("laborPercent", language)}</span>
                                    <span className={(isStale || isBroken) ? "text-red-500 font-bold" : "text-gray-400"}>
                                        {(isStale || isBroken) ? "⚠️ " : ""}
                                        {updatedAt ? updatedAt.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "--"}
                                        {minutesAgo !== null && (
                                            <> · {minutesAgo === 0 ? (language === "es" ? "ahora" : "just now") : `${minutesAgo} min`}</>
                                        )}
                                    </span>
                                </div>
                                {/* When the scraper is broken (laborCost: 0 with real
                                    netSales), drop the progress bar — its 0%-width
                                    rendering looks like "great labor cost!" which is
                                    the opposite of what's happening. Show a copy
                                    line pointing at the actual fix instead. */}
                                {isBroken ? (
                                    <p className="text-[11px] text-red-600 font-semibold">
                                        {language === "es"
                                            ? "Toast no devolvió costo de mano de obra — revisa el scraper en Railway."
                                            : "Toast returned $0 labor cost — check the scraper on Railway."}
                                    </p>
                                ) : (
                                    <div className="relative">
                                        <div className="w-full h-2 bg-gray-200 rounded-full overflow-hidden">
                                            <div className="h-full rounded-full transition-all duration-500"
                                                style={{
                                                    width: Math.min(pct / 37.5 * 100, 100) + "%",
                                                    backgroundColor: pct <= 22 ? "#10b981" : pct <= 27 ? "#f59e0b" : "#ef4444"
                                                }} />
                                        </div>
                                        <div className="absolute top-0 h-2 border-r-2 border-gray-600" style={{ left: (25 / 37.5 * 100) + "%" }}>
                                            <div className="absolute -top-4 -translate-x-1/2 text-[9px] font-bold text-gray-500">25%</div>
                                        </div>
                                    </div>
                                )}
                            </div>
                        );
                    })()}

        </>
    );
});

// Live "N min left / overdue" for a deadline alert, with its own 30 s tick
// so the countdown never re-renders the whole Operations page. Bilingual.
const AlertMinutes = memo(function AlertMinutes({ type, deadline, fallback, es }) {
    const [nowMin, setNowMin] = useState(() => getBusinessMinutesNow());
    useEffect(() => {
        const t = setInterval(() => setNowMin(getBusinessMinutesNow()), 30000);
        return () => clearInterval(t);
    }, []);
    if (!Number.isFinite(deadline)) return <>{fallback}</>;
    if (type === "overdue") {
        const over = Math.max(0, nowMin - deadline);
        return <>{over === 0 ? (es ? "Vence AHORA" : "Due NOW") : (es ? `${over} min vencida` : `${over} min overdue`)}</>;
    }
    const left = Math.max(0, deadline - nowMin);
    return <>{es ? `${left} min restantes` : `${left} min left`}</>;
});

export default function Operations({ language, staffList, staffName, storeLocation, onGoHome }) {
            // Count stamps' month names follow the viewer's language (idempotent).
            setCountStampLanguage(language);
            // ── Keep the place + sheet gate (Release B, flag placeRestore) ────
            // Both declared FIRST, above every hook that reads them (TDZ rule, see
            // the vendorCounts note below). savedPlace is read once per mount and
            // seeds the useState calls below, so the right sub-tab paints first
            // with no Tasks flash. Flag off: null, and every seed is today's default.
            const savedPlaceRef = useRef(undefined);
            if (savedPlaceRef.current === undefined) {
                savedPlaceRef.current = (staffName && getReliabilityFlag('placeRestore'))
                    ? readInventoryPlace(staffName, storeLocation)
                    : null;
            }
            const savedPlace = savedPlaceRef.current;
            // The search effect's mount run mustn't undo folds just restored, and
            // neither must its run after a store switch brings another store's in.
            const keepRestoredFoldsRef = useRef(!!savedPlace);
            // The store on screen now, for work that finishes after a toggle.
            const storeNowRef = useRef(storeLocation);
            storeNowRef.current = storeLocation;
            // + holds still waiting on an open tap window when the sheet opened.
            const copyHoldsRef = useRef(new Set());
            // + taps made on a saved copy this session, and holds a reload brought back.
            const copyTapIdsRef = useRef(new Set());
            const restoredHoldIdsRef = useRef(new Set());
            // 'loading' until a snapshot lands, 'stash' after a reload stash paint,
            // 'cached' after a cached copy with counts, 'live' after a server
            // snapshot. Tracked with the flag off too, so turning
            // it on mid-session doesn't lock a sheet that's already loaded. Nothing
            // reads it unless the flag is on.
            const [sheetState, setSheetState] = useState('loading');
            const sheetStateRef = useRef('loading');
            const markSheetState = (next) => {
                if (sheetStateRef.current === next) return;
                sheetStateRef.current = next;
                setSheetState(next);
            };
            const sheet = sheetView(sheetState, getReliabilityFlag('placeRestore'));
            // Handlers' last line of defense behind the hidden and disabled controls.
            const sheetBlocks = (needs) => {
                const v = sheetView(sheetStateRef.current, getReliabilityFlag('placeRestore'));
                if (v[needs]) return false;
                const text = sheetText(language);
                toast(v.showRows ? text.cached : text.loading, { kind: 'info' });
                return true;
            };

            // (Removed 2026-05-09) passwordEntered / password / handlePasswordSubmit
            // — leftover from the shared-password Operations gate. Replaced by the
            // hasOpsAccess opt-in toggle (admin or per-staff opsAccess === true).
            // Nothing references these any more; commit history preserves them.

            // ── Checklist location clamp (2026-08-29, TG2) ────────────────
            // 'Both' admin mode: EVERY checklist doc ref (checklists2_* live
            // doc + checklistHistory_* archive + the taskPlan per-task
            // transactions) uses this clamped value, mirroring the sauceLog
            // clamp below. Before, writes went to a phantom
            // ops/checklists2_both doc neither store reads, and the rollover
            // ARCHIVED into checklistHistory_both. Accepted semantics: an
            // admin viewing 'Both' sees AND edits WEBSTER's checklist (same
            // as the sauce log). Inventory refs are intentionally NOT
            // clamped — that surface's model is the M16 write-block instead.
            const checklistLoc = storeLocation === 'both' ? 'webster' : storeLocation;
            const [inventory, setInventory] = useState({});
            const [invCountMeta, setInvCountMeta] = useState({}); // { itemId: { by, at } }
            // Counts for vendor-only items that aren't matched to a master inventory item.
            // Keyed as `${vendor}:${vendorId}` (e.g. "sysco:5106402") so it can't collide with
            // master inventory ids. Stored under inventory_<location>.vendorCounts in Firestore.
            // NOTE: declared HERE (beside inventory/invCountMeta), NOT lower down — the
            // delivery-cart `deliveryItemCount` useMemo below reads vendorCounts in its
            // body + dep array, so a lower declaration hits a temporal-dead-zone crash
            // ("Cannot access 'vendorCounts' before initialization"). Keep it above.
            const [vendorCounts, setVendorCounts] = useState({});
            // Live mirrors of the two count maps so the Firestore snapshot handler
            // (a stable closure) can read the CURRENT on-screen cart without a
            // stale closure. Plus a timestamp of the last EXPLICIT clear (Save &
            // Reset / Clear). Used by the "don't let an empty snapshot wipe the
            // cart" stability guard in the inventory listener (2026-07-14, Andrew:
            // "it keeps deleting the list they make but then it comes back — make
            // it stable"). A transient empty/stale snapshot (cold cache, a
            // post-crash IndexedDB heal, a mid-sync cache read) must never blank
            // out a non-empty cart the staff are building.
            const inventoryRef = useRef(inventory);
            const vendorCountsRef = useRef(vendorCounts);
            const manualInvClearRef = useRef(0);
            // Server-side clear marker. `manualInvClearRef` only knows about a
            // clear pressed on THIS device — so a Save & Reset / Clear on ANOTHER
            // iPad produced an empty snapshot that this device's stability guard
            // ignored, leaving a stale cart until this device itself wrote or
            // reloaded (correctness audit P1, 2026-07-14). Fix: the clear writes
            // stamp `clearedAt` on the ops doc; here we remember the last one we
            // applied. When an incoming empty snapshot carries a NEWER clearedAt
            // than we've seen, it's a real remote clear → we accept the empty.
            // A transient/flicker empty snapshot carries the SAME (or no) clearedAt
            // → still ignored, so the anti-flicker guarantee is preserved.
            const lastAppliedClearedAtRef = useRef(null);
            useEffect(() => { inventoryRef.current = inventory; }, [inventory]);
            useEffect(() => { vendorCountsRef.current = vendorCounts; }, [vendorCounts]);
            // countMeta mirror + the tap coalescer (2026-09-09). Declared HERE,
            // above every hook that reads them — same temporal-dead-zone rule
            // as the vendorCounts note above. The coalescer is created once;
            // its flush delegates to flushWriteRef (assigned every render next
            // to updateInventoryCount) so it always runs the latest closure.
            const invCountMetaRef = useRef(invCountMeta);
            useEffect(() => { invCountMetaRef.current = invCountMeta; }, [invCountMeta]);
            // Last server counts map seen by the listener — lets the post-reload
            // expiry pass below re-run the reconcile without a new snapshot.
            const lastServerCountsRef = useRef(null);
            const flushWriteRef = useRef(null);
            const tapCoalescerRef = useRef(null);
            if (!tapCoalescerRef.current) {
                tapCoalescerRef.current = createTapCoalescer({ flush: (id, info) => flushWriteRef.current?.(id, info) });
            }
            // ── Dated delivery cart (2026-06-30) ─────────────────────────────
            // The cart is an order FOR a specific delivery day. When the first
            // item lands in an empty cart we ask which day; the cart persists +
            // is archived to history, and on the delivery date at 12am Central it
            // auto-empties. `deliveryDate` mirrors ops/inventory_{loc}.deliveryDate.
            const [deliveryDate, setDeliveryDate] = useState(null);   // 'YYYY-MM-DD' | null
            const [showDeliveryModal, setShowDeliveryModal] = useState(false);
            // Tracks the distinct-counted-item count so we prompt only when a NEW
            // item is added (not on +/- qty of an existing one). A dismiss re-prompts
            // on the next new item; resets to 0 when the cart empties.
            const lastDeliveryPromptCountRef = useRef(0);
            // Guards the client-backup auto-empty so it fires once per delivered
            // date even across rapid snapshots (the CF is the primary; this is the
            // safety net for when nobody/no-cron ran at midnight).
            const autoEmptyingRef = useRef(false);
            // ── Optimistic-count reconciliation (2026-06-30, the real fix for
            // "tap +/- → count reverts/disappears then comes back a few seconds
            // later") ──────────────────────────────────────────────────────────
            // Two prior attempts tried to DETECT-and-SKIP the stale snapshot that
            // clobbers a just-bumped count. That's brittle: it depends on guessing
            // the exact Firestore SDK metadata timing during a rapid burst, and a
            // single mis-guess re-introduces the visible revert. This instead makes
            // the merge TOLERANT: for any item the user just changed, we remember
            // the value we wrote and refuse to let an incoming snapshot lower/replace
            // it until the server actually confirms that value (or 12s elapses as a
            // safety valve so a genuinely failed/concurrent write can't stick forever).
            // Shape: { [itemId]: { expected:number, ts:number, mode:'inc'|'abs' } }.
            //   'inc'  (the + button, written via FieldValue.increment) — release as
            //          soon as server >= expected (a concurrent device can only push
            //          it higher, never below our own contribution).
            //   'abs'  (text entry and the − button, written as a clamped absolute) —
            //          release only on an exact server match.
            // A ref (not state) so recording a pending bump never triggers a render.
            const pendingCountsRef = useRef({});
            // Holds a crash-heal WIPE could not carry over ({ id: {expected, mode} }):
            // resolved against the first server snapshot (see the listener).
            const lostHoldsRef = useRef(null);
            // Reconcile a server counts map against still-in-flight optimistic bumps.
            // Mutates pendingCountsRef (releasing confirmed/expired items) and returns
            // the map to actually display.
            const reconcileServerCounts = useCallback(
                (serverCounts) => {
                    const { counts, expiredIds = [], confirmedIds = [] } = reconcileCountsDetailed(serverCounts, pendingCountsRef.current, Date.now());
                    if (expiredIds.length || confirmedIds.length) {
                        setInventorySyncStatus(prev => {
                            const next = { ...prev };
                            // Confirmed by the server: a rehydrated (or ack-beaten)
                            // 'saving' dot resolves to 'saved'; a real failure's
                            // sticky 'error' is never overwritten.
                            for (const id of confirmedIds) if (next[id] === 'saving') next[id] = 'saved';
                            // Held value the server never reached in 12 s: usually
                            // another device changed it meanwhile, sometimes a lost
                            // write — flag it as "changed elsewhere", not as a
                            // failed save (that copy invited a duplicate re-tap).
                            for (const id of expiredIds) if (next[id] !== 'error') next[id] = 'conflict';
                            return next;
                        });
                        if (confirmedIds.length) {
                            setTimeout(() => setInventorySyncStatus(prev => {
                                let changed = false; const next = { ...prev };
                                for (const id of confirmedIds) if (next[id] === 'saved') { delete next[id]; changed = true; }
                                return changed ? next : prev;
                            }), 2000);
                        }
                    }
                    return counts;
                },
                [],
            );

            // Persist the delivery date the staffer picked (or edited) for the
            // current cart. Writes ops/inventory_{loc}.deliveryDate + audit.
            const setDeliveryForCart = useCallback(async (dateStr) => {
                // 'both' admin mode has no real inventory doc — a write would
                // land in phantom ops/inventory_both that neither store reads
                // (2026-07-22 audit M16).
                if (!storeLocation || storeLocation === 'both' || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr || '')) return;
                setDeliveryDate(dateStr);                 // optimistic
                try {
                    await updateDoc(doc(db, 'ops', 'inventory_' + storeLocation), {
                        deliveryDate: dateStr,
                        deliverySetAt: new Date().toISOString(),
                        deliverySetBy: staffName || 'Unknown',
                    });
                } catch (e) {
                    console.warn('setDeliveryForCart failed:', e);
                }
            }, [storeLocation, staffName]);

            // ⛔ AUTO-EMPTY REMOVED (2026-07-14, Andrew: "the inventory list they
            // were just working on disappeared … remove anything that auto clears
            // it"). This used to archive + ZERO the whole cart the moment
            // `deliveryDate <= today` — which fired on EVERY Operations open, so a
            // list dated for today (or one that rolled past its delivery date)
            // vanished out from under staff who were still building it. The
            // inventory list must now ONLY ever be cleared by an explicit human
            // action (Save & Reset, or Clear). This function is kept as a
            // guaranteed NO-OP so the call site stays valid but can never wipe the
            // cart again. (The 12am Cloud Function that did the same has also been
            // disabled — see functions/index.js emptyDeliveredInventoryCarts.)
            const archiveAndClearIfDelivered = useCallback(async (_data) => {
                // Intentionally does nothing. Do NOT re-introduce any auto-clear here.
                return;
            }, []);

            // Distinct counted items across master + vendor-only maps.
            const deliveryItemCount = useMemo(() => (
                Object.values(inventory).filter((v) => Number(v) > 0).length +
                Object.values(vendorCounts).filter((v) => Number(v) > 0).length
            ), [inventory, vendorCounts]);
            // ⛔ FORCED DELIVERY-DATE PROMPT REMOVED (2026-07-14). The auto-open
            // "What day is this delivery for?" modal existed ONLY to drive the
            // (now-removed) auto-empty. With auto-empty gone it was pure friction —
            // staff had to pick a date on every new list for no functional reason.
            // A delivery date can still be set manually via the ✎ on the cart bar
            // if anyone wants to label an order; it no longer clears anything.
            // (lastDeliveryPromptCountRef retained above; harmless.)
            // "Last ordered" per item — computed from inventoryHistory_{loc}.
            // For each item, finds the most recent saved snapshot where the
            // item had a count > 0. That date + qty is the "last time you
            // ordered this item." Stable until the next snapshot is saved.
            //
            // Andrew's mental model (2026-05-16): the inventory list IS the
            // order list. Counts entered = quantities being ordered. The
            // badge surfaces what was put on last week's list so this week
            // they have a reference point.
            //
            // Map shape: { itemId: { date: 'Mon May 12', qty: 3, dateIso: '2026-05-12T...' } }
            const [lastEnteredByItem, setLastEnteredByItem] = useState({});
            // Suggested order qty per item — average of the last N
            // non-zero qty entries from inventoryHistory snapshots,
            // computed inside the same walk as lastEnteredByItem.
            // Audit follow-up 2026-05-23: managers were guessing how
            // much to order each cycle. A historical average gives
            // them a baseline. Shape: { [itemId]: { avg, n } } where
            // n is how many data points contributed (we hide the
            // hint when n < 2 to avoid suggesting "12" from a
            // single one-off order).
            const [suggestedByItem, setSuggestedByItem] = useState({});
            // Per-vendor latest import timestamp — populated from the
            // same inventoryHistory walk as lastEnteredByItem. Keyed by
            // the vendor slug the CSV / PDF importer stamps onto each
            // snapshot (importedFrom: 'sysco' | 'usfoods' | 'costco' |
            // 'other'). Drives the "Prices freshness" banner at the
            // top of the Pricing view so admin can see at a glance
            // which vendor data is current vs stale per location.
            //
            // Shape: { sysco: { dateIso, dateLabel, fileName }, ... }
            // DC-2, 2026-05-30: removed lastVendorImport state — was set
            // once (per-vendor CSV import time) but never read anywhere.
            // The "last imported" label rendering it powered was removed
            // in an earlier refactor; the setter was left behind.
            // CSV-import modal — replaces the broken Sysco/USF live scraper
            // for any week where the scraper is down. Admin exports the
            // order guide from the vendor portal (one click) and uploads
            // here. Parser writes the rows as a new inventoryHistory
            // snapshot so the "Last ordered" badge updates downstream.
            const [showCsvImport, setShowCsvImport] = useState(false);
            // (vendorCounts state moved up beside inventory/invCountMeta to avoid a
            // temporal-dead-zone crash in the delivery-cart useMemo — see note there.)
            const [activeTab, setActiveTab] = useState(() => savedPlace?.subTab || "checklist");
            // The Breaks tab's live feeds (plan, skills, stations) start the first
            // time the tab is opened, not for every Operations visit. 2026-12-12.
            const [breaksOpened, setBreaksOpened] = useState(() => activeTab === "breaks");
            useEffect(() => { if (activeTab === "breaks") setBreaksOpened(true); }, [activeTab]);
            // PERF (2026-07-14, Andrew: "tap the tasks tab, it doesn't load right
            // away — takes too long"). The Tasks (checklist) tab mounts a heavy
            // subtree — ~51 tasks each rendered as a large row, PLUS per-assignee
            // columns for admins — in one synchronous pass, which blocks the tap.
            // We keep `activeTab` synchronous so the TAPPED tab-bar button
            // highlights INSTANTLY, but drive the heavy tab BODY off a deferred
            // copy: React renders the new tab concurrently (interruptibly) instead
            // of freezing the thread, so the tap is acknowledged immediately and a
            // "Loading…" hint shows while the list paints. useDeferredValue returns
            // the initial value on first mount, so the very first render is
            // unchanged — only tab SWITCHES become non-blocking.
            const deferredActiveTab = useDeferredValue(activeTab);
            const tabSwitching = activeTab !== deferredActiveTab;
            // DC-2, 2026-05-30: removed lastUpdated state — set 4× from
            // snapshot handlers but never rendered (the "last updated X"
            // ribbon was removed in an earlier UI cleanup). Setter calls
            // below are dropped too.
            const [editMode, setEditMode] = useState(false);
            const [editingIdx, setEditingIdx] = useState(null);
            // Per-task messaging composer state. When non-null = open for that
            // task ID. Holds text + delivery mode the admin is composing.
            const [openMsgTask, setOpenMsgTask] = useState(null);
            const [msgDraft, setMsgDraft] = useState("");
            const [msgDeliverWhen, setMsgDeliverWhen] = useState("now"); // 'now' | 'on_complete'
            const [editTask, setEditTask] = useState("");
            const [editCategory, setEditCategory] = useState("other");
            const [editRecurrence, setEditRecurrence] = useState("daily");
            const [editRequirePhoto, setEditRequirePhoto] = useState(false);
            const [editSubtasks, setEditSubtasks] = useState([]);
            const [editCompleteBy, setEditCompleteBy] = useState("");
            const [editAssignTo, setEditAssignTo] = useState("");
            // 2026-05-24 — AssigneePickerModal state. Holds the index of
            // the task whose picker is currently open (null = closed).
            // Decoupled from edit mode so admin can assign without
            // having to enter the multi-step edit form.
            const [assigningTaskIdx, setAssigningTaskIdx] = useState(null);
            const [editFollowUp, setEditFollowUp] = useState(null); // { type: "dropdown"|"text", question: "", options: [] }
            const [showAddForm, setShowAddForm] = useState(false);
            const [newTask, setNewTask] = useState("");
            const [newCategory, setNewCategory] = useState("other");
            const [newRecurrence, setNewRecurrence] = useState("daily");
            const [newRequirePhoto, setNewRequirePhoto] = useState(false);
            // Category filter for the task list view (also used by quick-add to default the new task's category)
            const [categoryFilter, setCategoryFilter] = useState("all");
            // DC-2, 2026-05-30: removed skipPickerFor state — set once
            // to null after the modal closed but never read; the modal
            // it gated was migrated to a different pattern.
            // Quick-add inline input state (single field on top of task list)
            const [quickAddText, setQuickAddText] = useState("");
            // Per-task comments — which task's thread is open + draft text
            const [openCommentTask, setOpenCommentTask] = useState(null);
            const [commentDraft, setCommentDraft] = useState("");
            const [newSubtasks, setNewSubtasks] = useState([]);
            const [newCompleteBy, setNewCompleteBy] = useState("");
            const [newAssignTo, setNewAssignTo] = useState("");
            const [newFollowUp, setNewFollowUp] = useState(null); // { type: "dropdown"|"text", question: "", options: [] }
            // Follow-up answers state (keyed by task id)
            const [followUpAnswers, setFollowUpAnswers] = useState({});
            const [showFollowUpFor, setShowFollowUpFor] = useState(null); // task id to show follow-up prompt
            const [capturingPhoto, setCapturingPhoto] = useState(null); // task id being photographed
            // Re-entry guard for the actual upload (not the file-picker open).
            // Using a ref because state updates are async — the previous
            // setCapturingPhoto-in-button-onClick approach made `capturingPhoto`
            // ALWAYS truthy by the time the input's onChange fired, so the
            // "if (capturingPhoto) return" guard inside handlePhotoCapture
            // early-returned and the upload never ran. A ref bypasses that
            // race because we set + check it synchronously.
            const photoUploadInProgressRef = useRef(false);

            // Determine current user's role early
            const currentIsAdmin = isAdmin(staffName, staffList);
            // Manager check (mirrors App.jsx's isManager): admin or
            // role text contains "manager". Used to gate the new
            // "Mgr Tasks" sub-tab so only managers see the manager-
            // filtered kanban — Andrew 2026-05-28: "the current tasks
            // in the task tab is just for managers."
            const currentStaffRecord_op = (staffList || []).find(s => s.name === staffName);
            const currentIsManagerOp = currentIsAdmin
                || /manager/i.test(String(currentStaffRecord_op?.role || ''));

            // New checklist system {"\u{2014}"} FOH/BOH with multiple lists per side.
            //
            // 2026-05-24 — Andrew: "everyone except admin should auto-route
            // to their own side." We now prefer the EXPLICIT scheduleSide
            // field set in AdminPanel ('foh' / 'boh' / 'both') over the
            // legacy role-based inference. Falls back to role inference
            // when scheduleSide is missing (legacy records pre-flag).
            // Tab strip below is hidden for single-side non-admin viewers
            // (showSideTabs gate).
            const staffRole = (staffList || []).find(s => s.name === staffName);
            const staffIsFOH = staffRole ? ["FOH", "Manager", "Owner", "Shift Lead"].includes(staffRole.role) : true;
            const explicitSide = staffRole?.scheduleSide;                         // 'foh' | 'boh' | 'both' | undefined
            const viewerIsBothSide = explicitSide === 'both';
            const viewerHasFixedSide = explicitSide === 'foh' || explicitSide === 'boh';
            const staffSide = viewerHasFixedSide
                ? explicitSide.toUpperCase()                                      // 'FOH' | 'BOH'
                : (staffIsFOH ? "FOH" : "BOH");
            const showSideTabs = currentIsAdmin || viewerIsBothSide;
            const [checklistSide, setChecklistSide] = useState(staffSide);
            // Sauce-requests banner collapsed state (BOH only). Andrew
            // 2026-05-28: "lets also make the sauces window
            // collapsible." Default open; the toggle persists per
            // device.
            const [sauceCollapsed, setSauceCollapsed] = useState(() => {
                try { return localStorage.getItem('ddmau:tasks:sauceCollapsed') === '1'; }
                catch { return false; }
            });
            useEffect(() => {
                try { localStorage.setItem('ddmau:tasks:sauceCollapsed', sauceCollapsed ? '1' : '0'); }
                catch {}
            }, [sauceCollapsed]);
            // Sauce-counts ticker — Andrew 2026-05-28: "since the sauce
            // bar is collapsible have a little ticker or counter for
            // urgent and tomorrow." Subscribes to the same doc the
            // SauceLogBohBanner uses so we can show pending counts in
            // the collapsed header. Cheap doc-level read; runs only
            // when BOH side is shown (gated below before mount).
            const [sauceCounts, setSauceCounts] = useState({ today: 0, tomorrow: 0, later: 0, total: 0 });
            useEffect(() => {
                if (checklistSide !== 'BOH') {
                    setSauceCounts({ today: 0, tomorrow: 0, later: 0, total: 0 });
                    return;
                }
                let alive = true;
                // 2026-07-27 (audit) — both → webster, matching SauceLog.jsx /
                // Eighty6Dashboard: "Both" admins were reading a phantom
                // sauceLog_both doc nobody writes.
                const unsub = onSnapshot(doc(db, 'ops', 'sauceLog_' + (storeLocation === 'both' ? 'webster' : storeLocation)), (snap) => {
                    if (!alive) return;
                    if (!snap.exists()) {
                        setSauceCounts({ today: 0, tomorrow: 0, later: 0, total: 0 });
                        return;
                    }
                    const d = snap.data() || {};
                    const sauceIds = new Set((d.sauces || []).map(s => s.id));
                    // Read as today (yesterday's "tomorrow" = today's) — the
                    // stored doc only rolls when a device rolls it.
                    const reqs = Object.entries(rolledSauceRequests(d.requests, d.date))
                        .filter(([id, r]) => r && r.status === 'pending' && sauceIds.has(id));
                    let today = 0, tomorrow = 0, later = 0;
                    for (const [, r] of reqs) {
                        if (r.urgency === 'today') today++;
                        else if (r.urgency === 'tomorrow') tomorrow++;
                        else later++;
                    }
                    // Same counts → keep the same object (no full-page re-render
                    // on every sauce-doc edit). 2026-12-12 review.
                    setSauceCounts(prev => (prev.today === today && prev.tomorrow === tomorrow && prev.later === later && prev.total === reqs.length)
                        ? prev : { today, tomorrow, later, total: reqs.length });
                }, (e) => console.warn('sauce counts subscribe:', e));
                return () => { alive = false; unsub(); };
            }, [checklistSide, storeLocation]);
            // (Removed 2026-05-09) PERIOD_KEY state — was always "all", setter
            // was never called. Direct usages below replaced with PERIOD_KEY.
            const [checks, setChecksRaw] = useState({});
            const checksRef = useRef(checks);
            const setChecks = (val) => { checksRef.current = val; setChecksRaw(val); };
            const [customTasks, setCustomTasksRaw] = useState(JSON.parse(JSON.stringify(DEFAULT_CHECKLIST_TASKS)));
            const customTasksRef = useRef(customTasks);
            const setCustomTasks = (val) => { customTasksRef.current = val; setCustomTasksRaw(val); };
            const [checklistDate, setChecklistDateRaw] = useState("");
            const checklistDateRef = useRef("");
            const setChecklistDate = (val) => { checklistDateRef.current = val; setChecklistDateRaw(val); };
            // Assignments: { "FOH_morning": "Emma Liliana", "BOH_afternoon": "Jose Mendoza", ... }
            const [checklistAssignments, setChecklistAssignmentsRaw] = useState({});
            const checklistAssignmentsRef = useRef({});
            const setChecklistAssignments = (val) => { checklistAssignmentsRef.current = val; setChecklistAssignmentsRaw(val); };
            // Multi-list: { FOH: [{id:"FOH_0", assignee:""}], BOH: [{id:"BOH_0", assignee:""}] }
            // DEFAULT_LISTS now lives at module scope (top of file) to avoid
            // re-allocating the literal on every render.
            const [checklistLists, setChecklistListsRaw] = useState(DEFAULT_LISTS);
            const checklistListsRef = useRef(checklistLists);
            const setChecklistLists = (val) => { checklistListsRef.current = val; setChecklistListsRaw(val); };
            const [activeListIdx, setActiveListIdx] = useState(0);
            // Staff filter for master task list view (admin picks a name, or "" for all)
            const [taskFilter, setTaskFilter] = useState("");
            // Helper: get prefix for check keys based on list index (list 0 has no prefix for backward compat)
            const getCheckPrefix = (side, listIdx) => listIdx === 0 ? "" : side + "_L" + listIdx + "_";
            const currentPrefix = getCheckPrefix(checklistSide, activeListIdx);
            const [invEditMode, setInvEditMode] = useState(false);
            const [invEditingIdx, setInvEditingIdx] = useState(null);
            const [invEditName, setInvEditName] = useState("");
            const [invEditNameEs, setInvEditNameEs] = useState("");
            const [invEditSupplier, setInvEditSupplier] = useState("");
            const [invEditOrderDay, setInvEditOrderDay] = useState("Fri");
            // Per-item low-stock threshold — when set, the inventory grid
            // flags this item in red when the live count drops to or below
            // it. Audit follow-up 2026-05-23: managers were running out of
            // staples mid-shift because the order list only flagged items
            // already at zero. Setting a min of 2 on a key item surfaces
            // "we're getting low" BEFORE the kitchen actually runs out.
            // Stored as a number; null/empty means "no threshold set".
            const [invEditMin, setInvEditMin] = useState("");
            // 2026-05-29 — Andrew: "when we did a category audit a while
            // back to put items in locations. i dont see the toggle to
            // move the items to the locations". Edit form already had
            // category + subcat pickers but never carried the storage-
            // location field through — the location-mapper script set
            // it server-side once, but staff had no way to fix mistakes
            // in-app. This state + the picker added in the edit JSX
            // restore in-app editability.
            const [invEditLocation, setInvEditLocation] = useState("");
            // 2026-05-17 — let edit form recategorize an item. invEditTargetCatIdx
            // is the destination category index (move cross-category) and
            // invEditSubcat is the subcategory within that destination. Both
            // pre-populated from the item's current placement when the Edit
            // form opens. Andrew: "the edit is able to re categorize items".
            const [invEditTargetCatIdx, setInvEditTargetCatIdx] = useState(null);
            const [invEditSubcat, setInvEditSubcat] = useState("");
            // In-flight guard for saveInvEdit (a double-tapped Save would run a
            // second move against an id the first one already replaced).
            const invEditSavingRef = useRef(false);
            // 2026-05-17 — "move mode" for fast recategorization. The
            // Edit form (above) is precise but slow when you have a
            // bunch of items to relocate. Tap the 🔀 button on an item
            // → enters move mode (movingItem = { id, name, fromCatIdx,
            // fromSubcat }) → every subcategory header on the page
            // becomes a tap-target → tap one to drop the item there.
            // Tap Cancel or 🔀 again to exit. Andrew: "maybe make it
            // a drag to move between sub categorys".
            const [movingItem, setMovingItem] = useState(null);
            // 2026-05-17 — inventory density toggle. Compact mode hides
            // the metadata row (alternate-language name, vendor, pack,
            // price, Edit/Move buttons, Last-ordered badge) so the
            // master list is just NAME + QUANTITY. Faster scanning
            // during count nights. Detailed mode = the original rich
            // layout. Persisted to localStorage so the choice survives
            // reloads. Andrew: "make a toggle that makes the master
            // list just the items name and quantity or what it looks
            // like now".
            const [invCompactView, setInvCompactView] = useState(() => {
                try { return localStorage.getItem('ddmau:invCompactView') === '1'; }
                catch { return false; }
            });
            useEffect(() => {
                try { localStorage.setItem('ddmau:invCompactView', invCompactView ? '1' : '0'); }
                catch { /* storage full or disabled */ }
            }, [invCompactView]);
            const [invShowAddForm, setInvShowAddForm] = useState(null);
            const [invNewName, setInvNewName] = useState(() => savedPlace?.invNewName ?? "");
            // Which add box is saving right now ('cat:N' | 'loc:X' | 'form:N'), 2026-09-25.
            const [invAddingKey, setInvAddingKey] = useState(null);
            // The add attempt under way, for mutateInventory to pick up (Release B).
            const addAttemptRef = useRef(null);
            const [invNewNameEs, setInvNewNameEs] = useState(() => savedPlace?.invNewNameEs ?? "");
            const [invNewSupplier, setInvNewSupplier] = useState("");
            const [invNewOrderDay, setInvNewOrderDay] = useState("Fri");
            const [customInventory, setCustomInventory] = useState(INVENTORY_CATEGORIES.map(c => ({...c, items: [...c.items]})));
            // Active inventory-list override. When admin has activated a
            // named list via Admin → Inventory lists, its categories
            // replace whatever the legacy customInventory merge produced.
            // null = no active list (default — fall back to master + ops
            // doc merge as before).
            const [activeList, setActiveList] = useState(null);
            // Ref mirror so the inventory-snapshot handler can check the
            // current active-list state without taking it as a dep
            // (the snapshot subscription is set up once on mount).
            const activeListRef = useRef(null);
            useEffect(() => { activeListRef.current = activeList; }, [activeList]);
            // Catalog-merge memo for the inventory listener (2026-09-23, M1).
            // Was a `let` inside the listener effect, so deactivating an
            // active list couldn't re-run the merge: the hash still matched
            // and the list's items stayed on screen. Hoisted to refs so the
            // active-list callback can reset it and re-merge from the LAST
            // ops snapshot's catalog ({ customInventory, deletedMasterIds }).
            const lastCustomInvHashRef = useRef('');
            const lastOpsCatalogRef = useRef(null);
            const [livePrices, setLivePrices] = useState({}); // { sysco: { prices: { itemId: { price, pack, ... } }, lastScraped } }
            // (Scraper trigger/status state removed 2026-06-15 — the Sysco/USFoods
            // scrapers were deleted, so these were write-only dead state.)
            const [pricingVendor, setPricingVendor] = useState("sysco"); // "sysco" or "usfoods"
            const [showSaveConfirm, setShowSaveConfirm] = useState(false);
            const [inventorySaving, setInventorySaving] = useState(false);
            // Mirror for the tap handler: counts are locked while Save & Reset runs
            // (a tap landing after the reset would re-add the item). 2026-12-12.
            const inventorySavingRef = useRef(false);
            const negCountsRef = useRef(new Set());   // ids saved below 0 — see the inventory snapshot
            useEffect(() => { inventorySavingRef.current = inventorySaving; }, [inventorySaving]);
            // Per-item sync state map: { [itemId]: 'saving' | 'saved' | 'error' }.
            // Drives the small dot rendered next to each inventory item's
            // count chip so users get instant feedback that their tap
            // actually wrote to Firestore. 'saving' shows on every
            // updateInventoryCount call; 'saved' is set on Firestore
            // ack and auto-clears 2s later; 'error' is sticky until the
            // next successful save for that item. Map (not array) so
            // O(1) lookup in the render loop.
            const [inventorySyncStatus, setInventorySyncStatus] = useState({});
            // Recent inventory audits — subscribed below per location, drives
            // the "Recent changes" expander at the bottom of the inventory page.
            const [inventoryAudits, setInventoryAudits] = useState([]);
            const [showInventoryAudits, setShowInventoryAudits] = useState(false);
            const [invSearch, setInvSearch] = useState(() => savedPlace?.invSearch ?? "");
            // 2026-05-29 perf: defer the search value used by the
            // expensive filter pass so typing stays buttery on the
            // 300+ item master list. The input itself reads invSearch
            // (instant feedback); the row-level filter reads
            // invSearchDeferred, which React updates at a lower
            // priority — so a keystroke never blocks paint. No
            // setTimeout / debounce machinery to maintain.
            const invSearchDeferred = useDeferredValue(invSearch);
            // AI semantic search toggle for the inventory tab. ON sends
            // queries to the aiSearch Cloud Function (~$0.001 each)
            // alongside the local substring matcher; results are
            // UNIONed. OFF falls back to substring only.
            const [invAiOn, setInvAiOn] = useState(true);
            const [writeInValues, setWriteInValues] = useState(() => savedPlace?.writeInValues ?? {});
            // Per-row write-in destination — { [catIdx]: { catIdx, location } }.
            // Defaults: targetCatIdx = the section the user is typing in,
            // location = '' (will prompt). Andrew 2026-05-22: "keep the
            // write in item, and once that is in we keep it on the list
            // but let it pick what category and location when writing it
            // in." Inline expansion below the write-in input lets the
            // user override both before pressing Add.
            const [writeInDest, setWriteInDest] = useState(() => savedPlace?.writeInDest ?? {});
            // Andrew 2026-07-30: "in the operations page the inventory list by
            // location make it so under each section you can add items and
            // that stays on forever." The By-Location view had NO add control
            // at all — its empty state literally told managers to go to Master
            // List — so a shift lead who spotted a missing item mid-count had
            // to switch views and re-pick the location by hand. These drive an
            // add row under each location section; the location is implied by
            // the section, so only a name (and optionally a category) is
            // needed. Adds go through mutateInventory ⇒ they land in the
            // permanent customInventory catalog, not just this count.
            const [locWriteIn, setLocWriteIn] = useState(() => savedPlace?.locWriteIn ?? {});      // { [location]: text }
            const [locWriteInCat, setLocWriteInCat] = useState(() => savedPlace?.locWriteInCat ?? {}); // { [location]: catIdx }
            // 2026-05-31 - Andrew: "lets let the locations tab be the default
            // page to load instead of the master list. we will use that more."
            // Was "category" (master list grouped by category). Now defaults
            // to "location" (items grouped by walk-in / dry storage / etc.) -
            // matches how staff actually count during a shift.
            const [invViewMode, setInvViewMode] = useState(() => savedPlace?.invViewMode || "location"); // "category" | "location" | "vendor" | "split" | "pricing"
            // 2026-06-20 (QA audit O7) — discard any in-progress edit/move when the
            // view mode or location changes. invEditingIdx is positional
            // {catIdx,itemIdx}; after a switch those indices point at a DIFFERENT
            // item (the Vendor view also re-sorts), so a leftover edit form could
            // re-arm on — and then save onto — the wrong row. Closing the form
            // (invEditingIdx=null) is the safe behavior; opening a new edit
            // re-initializes every field, so nothing stale leaks. A movingItem is
            // also stranded across views (drop targets only exist in category view),
            // so clear it too. Runs once on mount as a harmless no-op.
            useEffect(() => {
                setInvEditingIdx(null);
                setMovingItem(null);
            }, [invViewMode, storeLocation]);
            // 2026-06-13 perf — the 7 vendor_prices listeners (sysco/usfoods/
            // costco + trigger/status docs) only feed the Pricing sub-tab,
            // which most opens never touch. Gate them behind the first time
            // Pricing is opened so a normal Operations open doesn't pay 7 doc
            // reads + 7 live listeners up front. Once opened they persist.
            const [pricingEverOpened, setPricingEverOpened] = useState(false);
            // ── Trusted item prices (inventory pricing redesign) ──
            // Live map { itemId: priceDoc } from item_prices_{location}. The
            // collection starts EMPTY (0 reads) and grows only as admins set
            // prices / receipts are matched, so this is cheap. Drives the
            // trusted-price chip in renderLivePriceBadge + the admin editor.
            const [itemPrices, setItemPrices] = useState({});
            const [priceEditItem, setPriceEditItem] = useState(null); // admin price-editor target item
            useEffect(() => subscribeItemPrices(storeLocation, setItemPrices), [storeLocation]);
            useEffect(() => {
                if (invViewMode === "pricing") setPricingEverOpened(true);
            }, [invViewMode]);
            const [collapsedCats, setCollapsedCats] = useState(() => savedPlace?.collapsedCats ?? {});
            const [invShowOnlyCounted, setInvShowOnlyCounted] = useState(() => savedPlace?.invShowOnlyCounted ?? false);
            // Filter to ONLY items currently flagged low-stock
            // (count > 0 && count <= min). Mirrors the "Counted Only"
            // toggle pattern so the rest of the page filtering logic
            // composes naturally. Useful when admin is scanning
            // "what do I need to put on the order list this week?"
            // without scrolling through every other item.
            const [invShowOnlyLow, setInvShowOnlyLow] = useState(() => savedPlace?.invShowOnlyLow ?? false);
            // ── Saving the place (Release B). Below every field it reads. At most
            // every 500 ms, on pagehide and on leaving, and for scroll only once
            // scrolling stops. Nothing here writes with the flag off.
            const placeFieldsRef = useRef(null);
            const placeScrollRef = useRef(savedPlace?.scrollY ?? 0);
            const placeSaverRef = useRef(null);
            if (!placeSaverRef.current) {
                placeSaverRef.current = createPlaceSaver(() => {
                    const f = placeFieldsRef.current;
                    if (!f || !getReliabilityFlag('placeRestore')) return;
                    saveInventoryPlace(f.staffName, f.store, { ...f.place, scrollY: placeScrollRef.current });
                });
            }
            const placeStoreRef = useRef(storeLocation);
            useEffect(() => {
                const storeChanged = placeStoreRef.current !== storeLocation;
                placeStoreRef.current = storeLocation;
                if (!staffName || !getReliabilityFlag('placeRestore')) return;
                let place = {
                    subTab: activeTab, invViewMode, invSearch, invShowOnlyCounted, invShowOnlyLow, collapsedCats,
                    writeInValues, writeInDest, locWriteIn, locWriteInCat, invNewName, invNewNameEs,
                };
                if (storeChanged) {
                    // What's in these fields belongs to the store just left, and is
                    // already saved under it. Saving it now would put one store's
                    // typed text and filters in the other's record, so read this
                    // store's instead. The person stays on the same sub-tab.
                    const saved = readInventoryPlace(staffName, storeLocation) || {};
                    place = {
                        subTab: activeTab,
                        invViewMode: saved.invViewMode || invViewMode,
                        invSearch: saved.invSearch ?? "",
                        invShowOnlyCounted: saved.invShowOnlyCounted ?? false,
                        invShowOnlyLow: saved.invShowOnlyLow ?? false,
                        collapsedCats: saved.collapsedCats ?? {},
                        writeInValues: saved.writeInValues ?? {},
                        writeInDest: saved.writeInDest ?? {},
                        locWriteIn: saved.locWriteIn ?? {},
                        locWriteInCat: saved.locWriteInCat ?? {},
                        invNewName: saved.invNewName ?? "",
                        invNewNameEs: saved.invNewNameEs ?? "",
                    };
                    if (place.invSearch !== invSearch) keepRestoredFoldsRef.current = true;
                    setInvViewMode(place.invViewMode);
                    setInvSearch(place.invSearch);
                    setInvShowOnlyCounted(place.invShowOnlyCounted);
                    setInvShowOnlyLow(place.invShowOnlyLow);
                    setCollapsedCats(place.collapsedCats);
                    setWriteInValues(place.writeInValues);
                    setWriteInDest(place.writeInDest);
                    setLocWriteIn(place.locWriteIn);
                    setLocWriteInCat(place.locWriteInCat);
                    setInvNewName(place.invNewName);
                    setInvNewNameEs(place.invNewNameEs);
                    placeScrollRef.current = saved.scrollY ?? 0;
                }
                placeFieldsRef.current = { staffName, store: storeLocation, place };
                placeSaverRef.current.schedule();
            }, [staffName, storeLocation, activeTab, invViewMode, invSearch, invShowOnlyCounted, invShowOnlyLow, collapsedCats,
                writeInValues, writeInDest, locWriteIn, locWriteInCat, invNewName, invNewNameEs]);
            // Leaving this store or page: what's waiting goes under the store it belongs to.
            useEffect(() => () => { placeSaverRef.current.flush(); }, [storeLocation]);
            // Scroll goes back once, after the first paint with items. Until then a
            // scroll event says nothing about where the person was.
            const placeScrollDoneRef = useRef(!(savedPlace?.subTab === 'inventory' && savedPlace?.scrollY > 0));
            useEffect(() => {
                if (!getReliabilityFlag('placeRestore')) return undefined;
                let timer = null;
                const note = () => {
                    if (!placeScrollDoneRef.current) return;
                    if (placeFieldsRef.current?.place?.subTab !== 'inventory') return;
                    placeScrollRef.current = window.scrollY || 0;
                    placeSaverRef.current.schedule();
                };
                const onScroll = () => {
                    if (timer) clearTimeout(timer);
                    timer = setTimeout(note, 200);
                };
                const onPageHide = () => { note(); placeSaverRef.current.flush(); };
                // The 30 minutes run from when the person was last here, so sitting
                // on a page with nothing changing mustn't age the record out.
                const refresh = () => placeSaverRef.current.schedule();
                const onVisibility = () => { note(); refresh(); placeSaverRef.current.flush(); };
                const refreshId = setInterval(refresh, PLACE_REFRESH_MS);
                window.addEventListener('scroll', onScroll, { passive: true });
                window.addEventListener('pagehide', onPageHide);
                document.addEventListener('visibilitychange', onVisibility);
                return () => {
                    if (timer) clearTimeout(timer);
                    clearInterval(refreshId);
                    window.removeEventListener('scroll', onScroll);
                    window.removeEventListener('pagehide', onPageHide);
                    document.removeEventListener('visibilitychange', onVisibility);
                };
            }, []);
            useEffect(() => {
                if (placeScrollDoneRef.current) return undefined;
                if (deferredActiveTab !== 'inventory' || sheetState === 'loading') return undefined;
                if (!customInventory.some(c => c?.items?.length)) return undefined;
                placeScrollDoneRef.current = true;
                const y = placeScrollRef.current;
                const id = requestAnimationFrame(() => { try { window.scrollTo(0, y); } catch { /* stays at the top */ } });
                return () => cancelAnimationFrame(id);
            }, [deferredActiveTab, sheetState, customInventory]);
            // ── By-person filter (2026-08-12, Andrew: "view lists by name so
            // i can only see the items andrew added and print that") ────────
            // Every count write already stamps countMeta[itemId] = { by, at,
            // who: {key: {n, q, t}} } — `by` is the LAST person who touched
            // the count, `who` is the per-person contribution map. An item
            // counts as "X's item" when X is EITHER of those, so an item two
            // people bumped shows under both names. null = everyone (off).
            const [invPersonFilter, setInvPersonFilter] = useState(null);
            // Deferred copy for the FILTERING (2026-08-12, Andrew: "the person
            // toggle is laggy"): the select repaints at urgent priority while
            // the ~250-row list re-filter runs at deferred priority — same
            // split the search box uses (invSearchDeferred). Print keeps the
            // live value (equal by the time anyone taps Print).
            const invPersonFilterDeferred = useDeferredValue(invPersonFilter);
            // Rows tapped while Low only / Counted only / a person filter is on
            // stay on screen until the filter changes — otherwise a + that
            // pushes an item past its min made the row vanish and the next tap
            // hit the item below. 2026-12-12 review.
            const [invKeepIds, setInvKeepIds] = useState(() => new Set());
            useEffect(() => { setInvKeepIds(prev => (prev.size ? new Set() : prev)); },
                [invShowOnlyCounted, invShowOnlyLow, invPersonFilter, invSearch, invViewMode, storeLocation]);
            const invPersonMatches = useCallback((itemId) => {
                if (!invPersonFilterDeferred) return true;
                const m = invCountMeta[itemId];
                if (!m) return false;
                if (m.by === invPersonFilterDeferred) return true;
                return Object.values(m.who || {}).some(w => (w?.n || '') === invPersonFilterDeferred);
            }, [invPersonFilterDeferred, invCountMeta]);
            // Names offered in the dropdown — everyone who touched an item
            // that currently has a count. Recomputes live as people count.
            const invPersonNames = useMemo(() => {
                const names = new Set();
                for (const [id, m] of Object.entries(invCountMeta)) {
                    if (!((Number(inventory[id]) || 0) > 0)) continue;
                    if (m?.by) names.add(m.by);
                    for (const w of Object.values(m?.who || {})) if (w?.n) names.add(w.n);
                }
                return [...names].sort();
            }, [invCountMeta, inventory]);
            const [vendorChangeLog, setVendorChangeLog] = useState([]);
            const [showVendorLog, setShowVendorLog] = useState(false);
            const [showCart, setShowCart] = useState(false);
            // Order-history modal — lifted to PAGE level (2026-06-30) so it can be
            // opened from BOTH the recent-orders bar AND from inside the cart modal
            // (layered above it), letting a manager reference a past order while
            // building a new cart without losing the cart.
            const [orderHistoryOpen, setOrderHistoryOpen] = useState(false);
            // Which order to auto-expand when the history popup opens (clicking a
            // recent-order chip opens the popup focused on that order to VIEW it).
            const [orderHistoryFocusId, setOrderHistoryFocusId] = useState(null);
            const openOrderHistory = useCallback((focusId = null) => {
                setOrderHistoryFocusId(focusId || null);
                setOrderHistoryOpen(true);
            }, []);
            // id → display name, for showing a past order's items by name in history.
            const itemNameById = useMemo(() => {
                const m = {};
                for (const cat of (customInventory || [])) {
                    for (const it of (cat.items || [])) {
                        if (it && it.id) m[it.id] = (language === 'es' && it.nameEs) ? it.nameEs : (it.name || it.id);
                    }
                }
                return m;
            }, [customInventory, language]);
            // Cart vendor-assignment state — Andrew 2026-05-22.
            // Live override of each item's vendor for the current cart
            // session. Default: each item uses its item.preferredVendor.
            // When the manager arms a vendor pill at the top of the
            // cart modal, clicking a row assigns that row to the armed
            // vendor (overriding the default). Persisted into the
            // inventory snapshot on Save so the saved order is grouped
            // by manager's choices, not auto-detected vendor.
            const [cartArmedVendor, setCartArmedVendor] = useState(null);
            const [cartVendorOverride, setCartVendorOverride] = useState({}); // { itemId: vendorName }
            // 2026-05-26 — Plan mode replaces the previous in-row
            // "Assign to" pill bar. Toggle on from the cart footer; the
            // cart body swaps to a focused vendor-pick-then-tap-items
            // assignment view. Stays inside the cart modal so closing
            // the modal also exits Plan; we don't persist this — every
            // cart open starts in normal view.
            const [cartPlanMode, setCartPlanMode] = useState(false);
            // Saved Lists section at the bottom of the inventory tab is
            // collapsed by default (Andrew 2026-05-22). It mounts the
            // heavy InventoryHistory lazy chunk, so leaving it closed
            // until the user explicitly opens it also makes the
            // inventory page noticeably snappier on first load.
            const [showSavedLists, setShowSavedLists] = useState(false);
            // 2026-05-20 — Quick date-code label printing. Opens an
            // editable PrintLabelModal so the receiver / cook can stick
            // a date label on ANY container without needing a recipe.
            // Closes on print / cancel.
            const [showQuickLabel, setShowQuickLabel] = useState(false);
            // Word-style free-form printer — multi-line text, font
            // size + bold + alignment, copies, optional date /
            // signature stamps. For ad-hoc notes ("BROKEN FRYER"),
            // single-batch markers, custom date tags, etc.
            const [showPrintCenter, setShowPrintCenter] = useState(false);
            // Order Mode — full-screen workflow for placing real vendor
            // orders (Andrew 2026-05-19). Triggered from inside the cart
            // modal via a "📞 Place order" button. Snapshots the current
            // cart rows into an /order_sessions doc and walks the manager
            // through ordering each item, vendor by vendor.
            const [orderModeRows, setOrderModeRows] = useState(null);
            // Stable close handler for the OrderMode modal. Without
            // useCallback this was a fresh arrow ref on every Operations
            // re-render (which fires on every inventory tap / labor
            // snapshot), so the OrderMode prop diff always reported
            // changed → memo benefits inside OrderMode got partially
            // defeated. Setter is already stable, so [] deps is fine.
            const closeOrderMode = useCallback(() => setOrderModeRows(null), []);
            // (echo from local writes is now suppressed via snapshot.metadata.hasPendingWrites in the inventory listener)
            // Split list state: overrides move items between people, writeIns are custom items per person
            const [splitOverrides, setSplitOverrides] = useState({}); // {itemId: personName}
            const [splitWriteIns, setSplitWriteIns] = useState({}); // {personName: [{id, name, count}]}
            // The newest lists, for saves. A setter's updater can run after the handler
            // has moved on, so it can't be where the handler gets what it saves.
            const splitWriteInsRef = useRef(splitWriteIns);
            splitWriteInsRef.current = splitWriteIns;
            // Release B: has the server answered for this store's split config? Write-in
            // saves replace a person's whole list, so they wait. Nothing reads it unless
            // the flag is on.
            const [splitConfigSeen, setSplitConfigSeen] = useState(false);
            const splitLocked = getReliabilityFlag('placeRestore') && !splitConfigSeen;
            const [splitWriteInValues, setSplitWriteInValues] = useState({}); // {personName: "text"}
            const [splitMovingItem, setSplitMovingItem] = useState(null); // {itemId, fromPerson}

            // Break Planner state
            // ── BOH defaults (kitchen stations) — original list ──────────
            const DEFAULT_BOH_STATIONS = [
                { id: "fry", nameEn: "Fry", nameEs: "Freidora", emoji: "\u{1F35F}" },
                { id: "pho", nameEn: "Pho", nameEs: "Pho", emoji: "\u{1F372}" },
                { id: "grill", nameEn: "Grill", nameEs: "Parrilla", emoji: "\u{1F525}" },
                { id: "bao", nameEn: "Bao", nameEs: "Bao", emoji: "\u{1F95F}" },
                { id: "springroll", nameEn: "Spring Roll", nameEs: "Rollito", emoji: "\u{1F32F}" },
                { id: "wok", nameEn: "Wok", nameEs: "Wok", emoji: "\u{1F958}" },
                { id: "bowls", nameEn: "Bowls", nameEs: "Bowls", emoji: "\u{1F957}" },
                { id: "friedrice1", nameEn: "Fried Rice 1", nameEs: "Arroz Frito 1", emoji: "\u{1F373}" },
                { id: "friedrice2", nameEn: "Fried Rice 2", nameEs: "Arroz Frito 2", emoji: "\u{1F373}" },
                { id: "dish", nameEn: "Dish", nameEs: "Platos", emoji: "\u{1F9FD}" },
                { id: "manager", nameEn: "Manager", nameEs: "Gerente", emoji: "\u{1F454}" },
                { id: "prep1", nameEn: "Prep 1", nameEs: "Prep 1", emoji: "\u{1F52A}" },
                { id: "prep2", nameEn: "Prep 2", nameEs: "Prep 2", emoji: "\u{1F52A}" },
                { id: "prep3", nameEn: "Prep 3", nameEs: "Prep 3", emoji: "\u{1F52A}" },
                { id: "prep4", nameEn: "Prep 4", nameEs: "Prep 4", emoji: "\u{1F52A}" }
            ];
            // ── FOH defaults (front-of-house positions) — Andrew 2026-05-25:
            //   "breaks need to have a FOH version". Defaults are starting
            //   points; admin can rename/add via the existing edit-stations
            //   UI (Cashier 1 / Cashier 2 / Drinks / Expo / Service / Manager
            //   matches a small-to-medium FOH lineup). The 'manager' id is
            //   special-cased downstream to filter to leadership roles.
            const DEFAULT_FOH_STATIONS = [
                { id: "cashier1", nameEn: "Cashier 1", nameEs: "Cajero 1", emoji: "\u{1F4B0}" },
                { id: "cashier2", nameEn: "Cashier 2", nameEs: "Cajero 2", emoji: "\u{1F4B0}" },
                { id: "drinks",   nameEn: "Drinks",    nameEs: "Bebidas",  emoji: "\u{1F9CB}" },
                { id: "expo",     nameEn: "Expo",      nameEs: "Expo",     emoji: "\u{1F514}" },
                { id: "service",  nameEn: "Service",   nameEs: "Servicio", emoji: "\u{1F91D}" },
                { id: "manager",  nameEn: "Manager",   nameEs: "Gerente",  emoji: "\u{1F454}" }
            ];
            const DEFAULT_BREAK_WAVES = [
                { id: "wave1", time: "13:30" },
                { id: "wave2", time: "14:30" }
            ];
            // Skill stations for the matrix (unique skills, not position slots).
            // Per-side — BOH skills are kitchen-only, FOH skills are front.
            const BOH_SKILL_STATIONS = [
                { id: "fry", nameEn: "Fry", nameEs: "Freidora", emoji: "\u{1F35F}" },
                { id: "pho", nameEn: "Pho", nameEs: "Pho", emoji: "\u{1F372}" },
                { id: "grill", nameEn: "Grill", nameEs: "Parrilla", emoji: "\u{1F525}" },
                { id: "bao", nameEn: "Bao", nameEs: "Bao", emoji: "\u{1F95F}" },
                { id: "springroll", nameEn: "Spring Roll", nameEs: "Rollo Primavera", emoji: "\u{1F32F}" },
                { id: "wok", nameEn: "Wok", nameEs: "Wok", emoji: "\u{1F958}" },
                { id: "bowls", nameEn: "Bowls", nameEs: "Tazones", emoji: "\u{1F957}" },
                { id: "friedrice", nameEn: "Fried Rice", nameEs: "Arroz Frito", emoji: "\u{1F373}" },
                { id: "dish", nameEn: "Dish", nameEs: "Lavaplatos", emoji: "\u{1F9FD}" },
                { id: "prep", nameEn: "Prep", nameEs: "Prep", emoji: "\u{1F52A}" }
            ];
            const FOH_SKILL_STATIONS = [
                { id: "cashier", nameEn: "Cashier", nameEs: "Caja", emoji: "\u{1F4B0}" },
                { id: "drinks",  nameEn: "Drinks",  nameEs: "Bebidas", emoji: "\u{1F9CB}" },
                { id: "expo",    nameEn: "Expo",    nameEs: "Expo", emoji: "\u{1F514}" },
                { id: "service", nameEn: "Service", nameEs: "Servicio", emoji: "\u{1F91D}" }
            ];
            // Map position IDs to skill IDs. cashier1/2 → cashier and
            // prep1-4 → prep collapse multi-slot positions to one skill.
            const positionToSkill = (posId) => {
                if (posId.startsWith("friedrice")) return "friedrice";
                if (posId.startsWith("prep")) return "prep";
                if (posId.startsWith("cashier")) return "cashier";
                return posId;
            };

            // ── Side toggle for the Break Planner ──────────────────────
            // Default to BOH (the only side that existed before). Persists
            // per device — most managers run breaks for one side at a time.
            const [breakSide, setBreakSide] = useState(() => {
                try { return localStorage.getItem('ddmau:breakSide') === 'FOH' ? 'FOH' : 'BOH'; }
                catch { return 'BOH'; }
            });
            useEffect(() => {
                try { localStorage.setItem('ddmau:breakSide', breakSide); }
                catch { /* private-mode safari — no-op */ }
            }, [breakSide]);

            // Per-side custom stations. Storing as a {FOH, BOH} map keeps
            // the toggle instant — no re-fetch round-trip on switch.
            const [customStationsBySide, setCustomStationsBySide] = useState(() => ({
                FOH: JSON.parse(JSON.stringify(DEFAULT_FOH_STATIONS)),
                BOH: JSON.parse(JSON.stringify(DEFAULT_BOH_STATIONS)),
            }));
            const customStations = customStationsBySide[breakSide];
            const stationRenameDirtyRef = useRef(false);   // see renameStation
            const setCustomStations = (next) => setCustomStationsBySide((prev) => {
                const value = typeof next === 'function' ? next(prev[breakSide]) : next;
                return { ...prev, [breakSide]: value };
            });
            // Currently-active skill stations + default stations follow the
            // side toggle. Used by the matrix + the "reset" affordance.
            const SKILL_STATIONS = breakSide === 'FOH' ? FOH_SKILL_STATIONS : BOH_SKILL_STATIONS;
            const DEFAULT_STATIONS = breakSide === 'FOH' ? DEFAULT_FOH_STATIONS : DEFAULT_BOH_STATIONS;

            const [editingStations, setEditingStations] = useState(false);
            const [newStationName, setNewStationName] = useState("");
            const [newStationEmoji, setNewStationEmoji] = useState("\u{1F4CD}");
            const ALL_POSITIONS = customStations;

            const [breakPlan, setBreakPlan] = useState({ stations: {}, waves: {} });
            const [breakPlanSaved, setBreakPlanSaved] = useState(false);
            const [breakPlanLoaded, setBreakPlanLoaded] = useState(false);
            const [breakWaveTimes, setBreakWaveTimes] = useState(DEFAULT_BREAK_WAVES.map(w => w.time));
            const [breakDate, setBreakDate] = useState(() => getTodayKey());

            // Build BREAK_WAVES dynamically from editable times
            const formatTime12 = (t24) => {
                if (!t24) return "";
                const [h, m] = t24.split(":").map(Number);
                const ampm = h >= 12 ? "PM" : "AM";
                const h12 = h === 0 ? 12 : h > 12 ? h - 12 : h;
                return h12 + ":" + String(m).padStart(2, "0") + " " + ampm;
            };
            const BREAK_WAVES = DEFAULT_BREAK_WAVES.map((w, i) => {
                const t = breakWaveTimes[i] || w.time;
                const display = formatTime12(t);
                return { id: w.id, time: t, displayTime: display, nameEn: `Wave ${i+1} \u{2014} ${display}`, nameEs: `Grupo ${i+1} \u{2014} ${display}` };
            });
            const [skillsMatrix, setSkillsMatrix] = useState({});
            // Release B: has the matrix really been seen? Nothing reads it unless
            // the flag is on.
            const [skillsMatrixSeen, setSkillsMatrixSeen] = useState(false);
            const [showMatrix, setShowMatrix] = useState(false);

            // Labor percentage state (admin-only, from Toast scraper).
            //
            // 2026-06-02 consolidation: previously held its own
            // onSnapshot on ops/labor_{loc}, redundant with the listener
            // in AppDataContext (which the home tiles already used).
            // Sourcing from context dedups the listener AND fixes a
            // latent bug — the direct subscription queried
            // `ops/labor_<storeLocation>`, which in 'both' admin mode
            // pointed at the non-existent doc `ops/labor_both`. The
            // context's resolveLocDoc maps 'both' → webster.
            // labor: read inside <OpsLaborHeader> (see there) — not here.
            // Toggle for the expanded labor breakdown panel. The corner
            // bubble shows the % at a glance; tapping it pops the time +
            // progress bar + 25% target marker out underneath. Default
            // collapsed so a fresh page load doesn't dedicate a whole
            // row to labor info every time.
            // FOH_ROLES_LIST hoisted to module scope so the useMemo dep
            // array doesn't churn on every render.
            //
            // 2026-05-25: fohStaff brought back to power the FOH side of
            // the Break Planner. breakStaff is the side-conditional list
            // the planner actually uses; everything outside the planner
            // keeps using bohStaff (kitchen-skills-matrix elsewhere etc).
            const bohStaff = useMemo(
                () => (staffList || []).filter(s => s.role && !FOH_ROLES_LIST.includes(s.role) && (s.location === checklistLoc || s.location === "both")),
                [staffList, storeLocation]
            );
            const fohStaff = useMemo(
                () => (staffList || []).filter(s => s.role && FOH_ROLES_LIST.includes(s.role) && (s.location === checklistLoc || s.location === "both")),
                [staffList, storeLocation]
            );
            const breakStaff = breakSide === 'FOH' ? fohStaff : bohStaff;

            // ── Memoized inventory lookup + Sysco price matching ──
            // Vendor match overrides + categories (Firestore-backed, see useEffect below).
            // Shape: vendorMatches = { sysco: {<vendorId>: <invId>}, usfoods: {...}, ... }
            //        vendorCategories = { sysco: {<vendorId>: <category>}, usfoods: {...}, ... }
            // An entry value of "" means "explicitly unmatched — do NOT auto-match"; absence
            // means "fall through to autoMatch()".
            const [vendorMatches, setVendorMatches] = useState(null);
            const [vendorCategories, setVendorCategories] = useState(null);
            const [matchEditor, setMatchEditor] = useState(null); // {vendor, vendorId, vendorName, currentInvId}
            const [matchSearchQuery, setMatchSearchQuery] = useState("");
            const [matchAuditFilter, setMatchAuditFilter] = useState("all"); // all | review | confirmed | unmatched
            // "Add as new master item" form state — shown inside the match editor modal.
            // When the vendor item has no good master match, the user can create a new master
            // item from this form (with their own naming) and the vendor item gets linked to it.
            const [addingToMaster, setAddingToMaster] = useState(false);
            const [newMasterName, setNewMasterName] = useState("");
            const [newMasterNameEs, setNewMasterNameEs] = useState("");
            const [newMasterCatIdx, setNewMasterCatIdx] = useState(0);
            const [newMasterSaving, setNewMasterSaving] = useState(false);
            // Merge-items state. When the user picks a source item via the merge ↔ button in
            // the master list edit mode, we open a target-picker modal (similar shape to the
            // match editor). Picking a target executes the merge: vendor matches pointing at
            // the source get redirected to the target, counts/meta are combined, and the source
            // item is removed from customInventory.
            const [mergeSource, setMergeSource] = useState(null); // { catIdx, itemIdx, item }
            const [mergeSearchQuery, setMergeSearchQuery] = useState("");
            const [mergeSaving, setMergeSaving] = useState(false);
            const [mergeError, setMergeError] = useState(null);
            const [matchAuditMode, setMatchAuditMode] = useState(false); // toggles the edit pencils per item

            // Convenience aliases used by the rest of the component (replaces the old hardcoded
            // useMemo objects). When Firestore hasn't loaded yet we fall back to the seed data
            // so the Pricing view still renders something on cold start.
            const SYSCO_OVERRIDES = (vendorMatches && vendorMatches.sysco) || HARDCODED_SYSCO_MATCH_SEED;
            const USFOODS_OVERRIDES = (vendorMatches && vendorMatches.usfoods) || {};
            const SYSCO_ITEM_CATEGORIES = (vendorCategories && vendorCategories.sysco) || HARDCODED_SYSCO_CATEGORY_SEED;

            const SYSCO_CATEGORY_ORDER = ["Proteins & Seafood", "Produce", "Dairy & Eggs", "Beverages", "Sauces & Condiments", "Other Food", "Supplies & Packaging", "Cleaning & Chemicals", "Uncategorized"];
            const SYSCO_CATEGORY_EMOJI = { "Proteins & Seafood": "\u{1F969}", "Produce": "\u{1F966}", "Dairy & Eggs": "\u{1F95A}", "Beverages": "\u{2615}", "Supplies & Packaging": "\u{1F4E6}", "Cleaning & Chemicals": "\u{1F9F9}", "Sauces & Condiments": "\u{1F336}\u{FE0F}", "Other Food": "\u{1F372}", "Uncategorized": "\u{2753}" };

            const invByName = useMemo(() => {
                const result = [];
                customInventory.forEach(cat => cat.items.forEach(item => {
                    const nameLower = (item.name || "").toLowerCase();
                    const keywords = nameLower.replace(/[^a-z0-9\s]/g, '').split(/\s+/).filter(w => w.length > 1);
                    result.push({ id: item.id, name: item.name, nameLower, keywords });
                }));
                return result;
            }, [customInventory]);

            const invLookup = useMemo(() => {
                const lookup = {};
                customInventory.forEach(cat => cat.items.forEach(item => {
                    lookup[item.id] = item;
                }));
                return lookup;
            }, [customInventory]);

            // Detects ID collisions in customInventory. When two items share an ID,
            // invLookup[id] silently returns the last one seen — the audit list then
            // shows the wrong name under a vendor item even though the saved match is correct.
            const invIdCollisions = useMemo(() => {
                const seen = {};
                const dupes = [];
                customInventory.forEach((cat, cIdx) => cat.items.forEach((item, iIdx) => {
                    if (seen[item.id]) {
                        dupes.push({ id: item.id, name: item.name, prevName: seen[item.id].name, cat: cat.name, cIdx, iIdx });
                    } else {
                        seen[item.id] = { name: item.name, cat: cat.name, cIdx, iIdx };
                    }
                }));
                if (dupes.length > 0) console.warn("[invIdCollisions]", dupes);
                return dupes;
            }, [customInventory]);

            const autoMatch = useCallback((syscoName) => {
                if (!syscoName) return null;
                const sLower = syscoName.toLowerCase();
                const sKeywords = sLower.replace(/[^a-z0-9\s]/g, '').split(/\s+/).filter(w => w.length > 2);
                if (sKeywords.length === 0) return null;
                let bestId = null, bestScore = 0;
                for (const inv of invByName) {
                    if (inv.nameLower.includes(sLower) || sLower.includes(inv.nameLower)) {
                        const score = Math.min(inv.nameLower.length, sLower.length) + 100;
                        if (score > bestScore) { bestScore = score; bestId = inv.id; }
                        continue;
                    }
                    let overlap = 0;
                    for (const kw of sKeywords) {
                        if (inv.keywords.some(ik => ik === kw || (kw.length > 3 && ik.includes(kw)) || (ik.length > 3 && kw.includes(ik)))) overlap++;
                    }
                    const score = overlap / Math.max(sKeywords.length, 1) * 50;
                    if (score > bestScore && overlap >= 1) { bestScore = score; bestId = inv.id; }
                }
                return bestScore >= 15 ? bestId : null;
            }, [invByName]);

            const syscoPricingData = useMemo(() => {
                const syscoData = livePrices.sysco || {};
                const prices = syscoData.prices || {};
                const allEntries = Object.entries(prices).map(([syscoId, data]) => {
                    // Three states for the override:
                    //   - undefined / null  → no admin decision yet, fall through to autoMatch
                    //   - "" (empty)        → admin explicitly cleared / locked-unmatched
                    //   - "<invId>"         → admin-confirmed match
                    const overrideRaw = SYSCO_OVERRIDES[syscoId];
                    const hasOverride = overrideRaw !== undefined && overrideRaw !== null;
                    const lockedUnmatched = hasOverride && overrideRaw === "";
                    const overrideInvId = hasOverride && !lockedUnmatched ? overrideRaw : null;
                    const autoInvId = !hasOverride ? autoMatch(data.name) : null;
                    const invId = overrideInvId || autoInvId;
                    const category = SYSCO_ITEM_CATEGORIES[syscoId] || "Uncategorized";
                    return [syscoId, {
                        ...data,
                        name: data.name || `Sysco Item ${syscoId}`,
                        invId,
                        matchType: overrideInvId ? "confirmed" : autoInvId ? "auto" : lockedUnmatched ? "locked" : null,
                        category,
                    }];
                });
                const sorted = [...allEntries].sort((a, b) => {
                    const aCatIdx = SYSCO_CATEGORY_ORDER.indexOf(a[1].category);
                    const bCatIdx = SYSCO_CATEGORY_ORDER.indexOf(b[1].category);
                    if (aCatIdx !== bCatIdx) return aCatIdx - bCatIdx;
                    return (a[1].name || "").localeCompare(b[1].name || "");
                });
                // Group by category
                const byCategory = {};
                for (const entry of sorted) {
                    const cat = entry[1].category;
                    if (!byCategory[cat]) byCategory[cat] = [];
                    byCategory[cat].push(entry);
                }
                return {
                    syscoData,
                    sorted,
                    byCategory,
                    matchedCount: sorted.filter(([,d]) => d.invId).length,
                    withPriceCount: sorted.filter(([,d]) => d.price != null).length,
                };
            }, [livePrices.sysco, SYSCO_OVERRIDES, SYSCO_ITEM_CATEGORIES, autoMatch]);

            // US Foods pricing data (same pattern as Sysco — Firestore overrides + autoMatch fallback)
            const usfoodsPricingData = useMemo(() => {
                const ufData = livePrices.usfoods || {};
                const prices = ufData.prices || {};
                const allEntries = Object.entries(prices).map(([ufId, data]) => {
                    const overrideRaw = USFOODS_OVERRIDES[ufId];
                    const hasOverride = overrideRaw !== undefined && overrideRaw !== null;
                    const lockedUnmatched = hasOverride && overrideRaw === "";
                    const overrideInvId = hasOverride && !lockedUnmatched ? overrideRaw : null;
                    const autoInvId = !hasOverride ? autoMatch(data.name) : null;
                    const invId = overrideInvId || autoInvId;
                    return [ufId, {
                        ...data,
                        name: data.name || `US Foods Item ${ufId}`,
                        invId,
                        matchType: overrideInvId ? "confirmed" : autoInvId ? "auto" : lockedUnmatched ? "locked" : null,
                    }];
                });
                const sorted = [...allEntries].sort((a, b) => {
                    const aRank = a[1].invId ? 0 : 1;
                    const bRank = b[1].invId ? 0 : 1;
                    if (aRank !== bRank) return aRank - bRank;
                    return (a[1].name || "").localeCompare(b[1].name || "");
                });
                return {
                    ufData,
                    sorted,
                    matchedCount: sorted.filter(([,d]) => d.invId).length,
                    withPriceCount: sorted.filter(([,d]) => d.price != null).length,
                };
            }, [livePrices.usfoods, USFOODS_OVERRIDES, autoMatch]);

            // Costco — populated only by VendorCsvImportModal (no scraper).
            // Each item write from the importer already carries its
            // master-inventory invId (it does the SKU-match work). We
            // surface those directly here; fuzzy auto-match is skipped
            // because the importer's own picker is the canonical place
            // to resolve unmatched Costco SKUs.
            const costcoPricingData = useMemo(() => {
                const cData = livePrices.costco || {};
                const prices = cData.prices || {};
                const allEntries = Object.entries(prices).map(([costcoId, data]) => {
                    const overrideRaw = (vendorMatches?.costco || {})[costcoId];
                    const invId = data.invId || overrideRaw || null;
                    return [costcoId, {
                        ...data,
                        name: data.name || `Costco Item ${costcoId}`,
                        invId,
                        matchType: invId ? (data.invId ? 'auto' : 'confirmed') : null,
                    }];
                });
                const sorted = [...allEntries].sort((a, b) => {
                    const aRank = a[1].invId ? 0 : 1;
                    const bRank = b[1].invId ? 0 : 1;
                    if (aRank !== bRank) return aRank - bRank;
                    return (a[1].name || '').localeCompare(b[1].name || '');
                });
                return {
                    costcoData: cData,
                    sorted,
                    matchedCount: sorted.filter(([,d]) => d.invId).length,
                    withPriceCount: sorted.filter(([,d]) => d.price != null).length,
                };
            }, [livePrices.costco, vendorMatches]);

            // Reverse lookup: inventory item ID → ALL vendor prices for that item.
            // Returns { <invId>: [{vendor, vendorId, price, pack, brand, ...}, ...] }
            // sorted by price ascending (so [0] is the cheapest). The single-best lookup
            // and the cart's multi-vendor comparison both consume this.
            const invToVendorPrices = useMemo(() => {
                const map = {};
                const push = (vendor, key, data) => {
                    if (!data.invId || data.price == null) return;
                    if (!map[data.invId]) map[data.invId] = [];
                    map[data.invId].push({
                        vendor,
                        vendorId: key,
                        price: data.price,
                        originalPrice: data.originalPrice,
                        pack: data.pack,
                        brand: data.brand,
                        unit: data.unit,
                        name: data.name,
                        lastOrdered: data.lastOrdered,
                    });
                };
                if (syscoPricingData && syscoPricingData.sorted) {
                    for (const [key, data] of syscoPricingData.sorted) push("Sysco", key, data);
                }
                if (usfoodsPricingData && usfoodsPricingData.sorted) {
                    for (const [key, data] of usfoodsPricingData.sorted) push("US Foods", key, data);
                }
                // Sort each invId's list by price ascending — cheapest first
                for (const id in map) map[id].sort((a, b) => (a.price ?? Infinity) - (b.price ?? Infinity));
                return map;
            }, [syscoPricingData, usfoodsPricingData]);

            // Back-compat: existing call sites use invToSyscoPrice expecting the single
            // cheapest entry. Provide it as a derived view of the multi-vendor map.
            const invToSyscoPrice = useMemo(() => {
                const map = {};
                for (const id in invToVendorPrices) {
                    const list = invToVendorPrices[id];
                    if (list && list.length > 0) map[id] = list[0];
                }
                return map;
            }, [invToVendorPrices]);

            // Vendor items that are NOT matched to any master inventory item — these get
            // shown at the bottom of the Master List view in a distinct section so the user
            // can either match them in place (via the existing audit modal) or order them
            // as standalone vendor items.
            const unmatchedVendorItems = useMemo(() => {
                const out = [];
                if (syscoPricingData && syscoPricingData.sorted) {
                    for (const [key, data] of syscoPricingData.sorted) {
                        if (!data.invId && data.matchType !== "locked" && data.price != null) {
                            out.push({ vendor: "Sysco", vendorId: key, ...data });
                        }
                    }
                }
                if (usfoodsPricingData && usfoodsPricingData.sorted) {
                    for (const [key, data] of usfoodsPricingData.sorted) {
                        if (!data.invId && data.matchType !== "locked" && data.price != null) {
                            out.push({ vendor: "US Foods", vendorId: key, ...data });
                        }
                    }
                }
                // Sort: by vendor, then category (sysco only), then name
                out.sort((a, b) => {
                    if (a.vendor !== b.vendor) return a.vendor.localeCompare(b.vendor);
                    const ac = a.category || "ZZZ";
                    const bc = b.category || "ZZZ";
                    if (ac !== bc) return ac.localeCompare(bc);
                    return (a.name || "").localeCompare(b.name || "");
                });
                return out;
            }, [syscoPricingData, usfoodsPricingData]);

            // Expand all categories when searching, collapse back when cleared.
            // 2026-09-23: keep the Location view's folded sections (`loc::` keys)
            // — clearing a search used to un-fold every location.
            useEffect(() => {
                // Declared at the top: restored folds stay (Release B).
                if (keepRestoredFoldsRef.current) { keepRestoredFoldsRef.current = false; return; }
                if (!invSearch) { setCollapsedCats(keepLocationFolds); }
            }, [invSearch]);

            // ── AI semantic search wiring ─────────────────────────────
            // Flat items array from customInventory — fed to the
            // aiSearch Cloud Function. Memoized so the cache key
            // inside aiSearch stays stable across renders.
            const aiInvItems = useMemo(() => {
                const out = [];
                for (const cat of customInventory) {
                    for (const it of (cat.items || [])) {
                        out.push({
                            id: it.id,
                            name: it.name,
                            category: cat.name,
                            subcat: it.subcat || '',
                        });
                    }
                }
                return out;
            }, [customInventory]);
            const {
                loading: invAiLoading,
                matchingIds: invAiIds,
                error: invAiError,
            } = useAiSearch({
                query: invSearch,
                items: aiInvItems,
                enabled: invAiOn && invSearch.trim().length > 0,
            });
            const invAiIdSet = useMemo(
                () => (invAiIds ? new Set(invAiIds) : null),
                [invAiIds],
            );
            // Substring OR AI-id membership. Falls back to substring-
            // only when AI is off / loading / errored. Used at every
            // customInventory render site (category / vendor / split
            // views). Pricing views keep plain substring because
            // their data isn't in customInventory and wouldn't have
            // any AI ids in scope.
            const itemMatchesSearchAi = useCallback((item, searchLower) => {
                if (itemMatchesSearch(item, searchLower)) return true;
                if (invAiIdSet && invAiIdSet.has(item.id)) return true;
                return false;
            }, [invAiIdSet]);

            // Search/filter happens inline in each view (category, vendor, split, pricing) — same
            // pattern across all four. We previously had a memo here for the category view but it
            // diverged from how the other tabs work, made the category list "stick" on stale data
            // when search was cleared, and obscured the simple flow. Inline filtering at render
            // time is fast enough for the inventory size and matches the rest of the file.

            // Load skills matrix from Firestore
            useEffect(() => {
                if (!breaksOpened) return undefined;
                const unsubMatrix = onSnapshot(doc(db, "config", "skillsMatrix"), (docSnap) => {
                    if (docSnap.exists() && docSnap.data().matrix) {
                        setSkillsMatrix(docSnap.data().matrix);
                    }
                    // A cache with no copy answers "no document" on a stuck line.
                    if (docSnap.exists() || !docSnap.metadata?.fromCache) setSkillsMatrixSeen(true);
                }, (err) => console.warn('skillsMatrix snapshot error:', err));
                return () => unsubMatrix();
            }, [breaksOpened]);

            // Load custom stations from Firestore — one doc per side.
            //
            // 2026-05-25: split per-side for the new FOH break planner.
            // BOH has a backward-compat fallback to the legacy
            // /config/stations doc (BOH-only before the FOH side existed),
            // so existing custom BOH stations survive the migration without
            // an explicit data move. FOH is a fresh namespace.
            useEffect(() => {
                if (!breaksOpened) return undefined;
                const unsubBOH = onSnapshot(doc(db, "config", "stations_BOH"), (snap) => {
                    if (snap.exists() && Array.isArray(snap.data().stations) && snap.data().stations.length > 0) {
                        setCustomStationsBySide((prev) => ({ ...prev, BOH: snap.data().stations }));
                    } else {
                        // BOH-side fallback to the legacy doc.
                        getDoc(doc(db, "config", "stations")).then((legacy) => {
                            if (legacy.exists() && Array.isArray(legacy.data().stations) && legacy.data().stations.length > 0) {
                                setCustomStationsBySide((prev) => ({ ...prev, BOH: legacy.data().stations }));
                            }
                        }).catch((err) => console.warn('legacy stations read failed:', err));
                    }
                }, (err) => console.warn('stations_BOH snapshot error:', err));
                const unsubFOH = onSnapshot(doc(db, "config", "stations_FOH"), (snap) => {
                    if (snap.exists() && Array.isArray(snap.data().stations) && snap.data().stations.length > 0) {
                        setCustomStationsBySide((prev) => ({ ...prev, FOH: snap.data().stations }));
                    }
                }, (err) => console.warn('stations_FOH snapshot error:', err));
                return () => { unsubBOH(); unsubFOH(); };
            }, [breaksOpened]);

            // ── Vendor match overrides + categories (Firestore-backed) ──
            // First-run migration: if the doc doesn't exist yet, seed it with the
            // hardcoded values that used to live inline in this component. After
            // that, the doc is the only source of truth — admins edit it via the
            // Match Audit UI in the Pricing tab.
            useEffect(() => {
                const matchesRef = doc(db, "config", "vendor_matches");
                const unsub = onSnapshot(matchesRef, (snap) => {
                    if (snap.exists()) {
                        setVendorMatches(snap.data());
                    } else {
                        const initial = { sysco: HARDCODED_SYSCO_MATCH_SEED, usfoods: {} };
                        // Server-confirmed missing only + create-only (an offline
                        // empty cache also says "missing"; the queued overwrite
                        // reset every admin match edit). 2026-12-12 review.
                        if (!snap.metadata?.fromCache) {
                            runTransaction(db, async (t) => {
                                const cur = await t.get(matchesRef);
                                if (!cur.exists()) t.set(matchesRef, initial);
                            }).catch(err => console.error("vendor_matches seed error:", err));
                        }
                        setVendorMatches(initial);
                    }
                }, (err) => console.error("vendor_matches listener:", err));
                return () => unsub();
            }, []);

            useEffect(() => {
                const catsRef = doc(db, "config", "vendor_categories");
                const unsub = onSnapshot(catsRef, (snap) => {
                    if (snap.exists()) {
                        setVendorCategories(snap.data());
                    } else {
                        const initial = { sysco: HARDCODED_SYSCO_CATEGORY_SEED, usfoods: {} };
                        // Server-confirmed missing only + create-only (an offline
                        // empty cache also says "missing"; the queued overwrite
                        // reset every admin match edit). 2026-12-12 review.
                        if (!snap.metadata?.fromCache) {
                            runTransaction(db, async (t) => {
                                const cur = await t.get(catsRef);
                                if (!cur.exists()) t.set(catsRef, initial);
                            }).catch(err => console.error("vendor_categories seed error:", err));
                        }
                        setVendorCategories(initial);
                    }
                }, (err) => console.error("vendor_categories listener:", err));
                return () => unsub();
            }, []);

            // ── Vendor match mutators ────────────────────────────────────────
            // Uses updateDoc with dotted paths for ALL writes — this is the canonical way to
            // set a single nested field in Firestore. setDoc with merge:true was unreliable
            // for deeply-nested maps in some SDK versions (the previous bug where edits seemed
            // to revert to the auto-match value).
            // If the doc doesn't exist yet, falls back to setDoc with the full structure.
            const [matchSaveError, setMatchSaveError] = useState(null);
            // Returns true on success, false on failure. Callers use the return value
            // to decide whether to close the modal — silent failures (e.g. Firestore
            // rule denials) used to make the audit list look like the save reverted.
            const _writeMatch = async (vendor, vendorId, value) => {
                const ref = doc(db, "config", "vendor_matches");
                try {
                    await updateDoc(ref, { [`${vendor}.${vendorId}`]: value });
                    setMatchSaveError(null);
                    return true;
                } catch (err) {
                    if (err?.code === "not-found") {
                        try {
                            await setDoc(ref, { [vendor]: { [vendorId]: value } }, { merge: true });
                            setMatchSaveError(null);
                            return true;
                        } catch (e2) {
                            console.error("vendor match create error:", e2);
                            setMatchSaveError(`[${vendor} #${vendorId}] ${e2.code || ""} ${e2.message || String(e2)}`);
                            return false;
                        }
                    }
                    console.error("vendor match write error:", err);
                    setMatchSaveError(`[${vendor} #${vendorId}] ${err.code || ""} ${err.message || String(err)}`);
                    return false;
                }
            };
            const saveVendorMatch = (vendor, vendorId, invId) => _writeMatch(vendor, vendorId, invId);
            const lockVendorUnmatched = (vendor, vendorId) => _writeMatch(vendor, vendorId, "");
            const clearVendorMatch = async (vendor, vendorId) => {
                try {
                    await updateDoc(doc(db, "config", "vendor_matches"), {
                        [`${vendor}.${vendorId}`]: deleteField(),
                    });
                    setMatchSaveError(null);
                    return true;
                } catch (err) {
                    console.error("clearVendorMatch error:", err);
                    setMatchSaveError(`[${vendor} #${vendorId}] ${err.code || ""} ${err.message || String(err)}`);
                    return false;
                }
            };
            const saveVendorCategory = async (vendor, vendorId, category) => {
                try {
                    await updateDoc(doc(db, "config", "vendor_categories"), {
                        [`${vendor}.${vendorId}`]: category,
                    });
                } catch (err) {
                    if (err?.code === "not-found") {
                        await setDoc(doc(db, "config", "vendor_categories"), { [vendor]: { [vendorId]: category } }, { merge: true });
                    } else {
                        console.error("saveVendorCategory error:", err);
                    }
                }
            };

            // ── Merge two master items into one ──────────────────────────────
            // Used to clean up duplicates in the master list. Operations performed:
            //   1. Redirect every vendor_matches entry (Sysco/USFoods SKU links) that
            //      points at sourceId → targetId.
            //   2. Merge per-item vendor data into target: vendorOptions are union'd by
            //      vendor name (target wins on price conflict), and the supplier /
            //      preferredVendor / vendor / pack / addedFromVendor fields are inherited
            //      from source whenever target's is empty.
            //   3. Combine inventory counts (target += source) and clear source.
            //   4. Remove the source item from customInventory.
            // The inventory-doc writes run in a single runTransaction (re-reading the
            // live doc) so partial failures can't leave us in a half-merged state and a
            // concurrent edit on another tablet isn't clobbered. Updates target by ID,
            // not index, so source removal in the same category doesn't break the lookup.
            // 2026-12-12 review: in "Both" view, list edits wrote to the phantom
            // ops/inventory_both doc (toast said "added", but no store saw it).
            // Counting already refuses in Both; list edits now do too.
            const blockBothListEdit = () => {
                if (storeLocation !== 'both') return false;
                toast(language === 'es'
                    ? 'Elige Webster o Maryland (arriba) para editar la lista'
                    : 'Pick Webster or Maryland (top toggle) to edit the list', { kind: 'error' });
                return true;
            };
            const mergeMasterItems = async (sourceCatIdx, sourceItemIdx, targetCatIdx, targetItemIdx) => {
                if (blockBothListEdit()) return false;
                const sourceCat = customInventory[sourceCatIdx];
                const targetCat = customInventory[targetCatIdx];
                if (!sourceCat || !targetCat) {
                    setMergeError("Invalid source or target category");
                    return false;
                }
                const sourceItem = sourceCat.items[sourceItemIdx];
                const targetItem = targetCat.items[targetItemIdx];
                if (!sourceItem || !targetItem) {
                    setMergeError("Invalid source or target item");
                    return false;
                }
                if (sourceItem.id === targetItem.id) {
                    setMergeError(language === "es" ? "No se puede fusionar un artículo consigo mismo" : "Can't merge an item into itself");
                    return false;
                }

                setMergeSaving(true);
                setMergeError(null);
                try {
                    const sourceId = sourceItem.id;
                    const targetId = targetItem.id;

                    // 1. Redirect any vendor matches pointing at the source.
                    const vendorUpdates = {};
                    for (const vendor of Object.keys(vendorMatches || {})) {
                        for (const [vendorId, invId] of Object.entries(vendorMatches[vendor] || {})) {
                            if (invId === sourceId) {
                                vendorUpdates[`${vendor}.${vendorId}`] = targetId;
                            }
                        }
                    }
                    if (Object.keys(vendorUpdates).length > 0) {
                        await updateDoc(doc(db, "config", "vendor_matches"), vendorUpdates);
                    }

                    // 2-4. One TRANSACTION against the inventory doc.
                    //
                    // CONCURRENCY FIX (audit 2026-07-26): was — build
                    // updatedCustomInv from LOCAL customInventory state and
                    // write the WHOLE array in one updateDoc. Any item another
                    // tablet added/edited after this tab's last snapshot was
                    // silently erased by the stale full-array write. Now the
                    // merge re-reads the live doc inside runTransaction (same
                    // race-safe pattern as mutateInventory below), locates
                    // source/target by ID in the LIVE list, and derives the
                    // combined counts/meta from the LIVE counts map.
                    const ref = doc(db, "ops", "inventory_" + storeLocation);
                    const sourceIsMaster = INVENTORY_CATEGORIES.some(cat => cat.items.some(it => it.id === sourceId));
                    const txnResult = await runTransaction(db, async (txn) => {
                        const snap = await txn.get(ref);
                        const data = snap.exists() ? (snap.data() || {}) : {};
                        const liveInv = Array.isArray(data.customInventory) ? data.customInventory : customInventory;
                        // Locate the LIVE source item by ID — the modal's indices
                        // may be stale if another device moved/reordered items
                        // since it opened.
                        let liveSource = null;
                        let targetFound = false;
                        for (const cat of liveInv) {
                            for (const it of (cat.items || [])) {
                                if (it.id === sourceId) liveSource = it;
                                else if (it.id === targetId) targetFound = true;
                            }
                        }
                        if (!liveSource || !targetFound) {
                            throw new Error(language === "es"
                                ? "El artículo cambió en otro dispositivo. Recarga e intenta de nuevo."
                                : "Item changed on another device. Reload and try again.");
                        }
                        // Build new customInventory: update target by ID, then filter
                        // source out. Updating by ID (not index) so source removal in
                        // the same category can't shift the target's position out
                        // from under us.
                        const updatedCustomInv = liveInv.map((cat) => {
                            let items = cat.items || [];
                            if (items.some(it => it.id === targetId)) {
                                items = items.map(it => {
                                    if (it.id !== targetId) return it;
                                    const merged = { ...it };
                                    // Union vendorOptions by vendor name. Target wins on
                                    // price/pack conflicts; source contributes vendors
                                    // target didn't have. Empty-vendor entries are dropped.
                                    const targetOpts = Array.isArray(it.vendorOptions) ? it.vendorOptions : [];
                                    const sourceOpts = Array.isArray(liveSource.vendorOptions) ? liveSource.vendorOptions : [];
                                    const seen = new Map();
                                    for (const opt of targetOpts) {
                                        if (!opt || !opt.vendor) continue;
                                        seen.set(opt.vendor, { ...opt });
                                    }
                                    for (const opt of sourceOpts) {
                                        if (!opt || !opt.vendor) continue;
                                        if (seen.has(opt.vendor)) {
                                            // Backfill missing fields on target's entry.
                                            const t = seen.get(opt.vendor);
                                            if (t.price == null && opt.price != null) t.price = opt.price;
                                            if (!t.pack && opt.pack) t.pack = opt.pack;
                                        } else {
                                            seen.set(opt.vendor, { ...opt });
                                        }
                                    }
                                    if (seen.size > 0) merged.vendorOptions = Array.from(seen.values());

                                    // Inherit scalar vendor fields from source whenever
                                    // target's is empty/missing.
                                    const inherit = ["preferredVendor", "vendor", "supplier", "pack", "addedFromVendor"];
                                    for (const k of inherit) {
                                        if ((merged[k] == null || merged[k] === "") && liveSource[k]) {
                                            merged[k] = liveSource[k];
                                        }
                                    }
                                    // If target has no price but source does, take source's.
                                    if ((merged.price == null) && liveSource.price != null) {
                                        merged.price = liveSource.price;
                                    }
                                    return merged;
                                });
                            }
                            if (items.some(it => it.id === sourceId)) {
                                items = items.filter(it => it.id !== sourceId);
                            }
                            return { ...cat, items };
                        });

                        // Combine counts + meta from the LIVE doc (not local state,
                        // which may lag a concurrent count on another tablet).
                        const liveCounts = data.counts || {};
                        const liveMeta = data.countMeta || {};
                        const sourceCount = Number(liveCounts[sourceId]) || 0;
                        const targetCount = Number(liveCounts[targetId]) || 0;
                        const mergedCount = sourceCount + targetCount;
                        // Prefer target's meta if it had a count (likely more recent
                        // context), fall back to source's meta otherwise.
                        const mergedMeta = targetCount > 0 ? liveMeta[targetId] : liveMeta[sourceId];

                        // If sourceId came from inventory.js (the static master list),
                        // tombstone it so the load merge doesn't reintroduce it.
                        const update = {
                            customInventory: updatedCustomInv,
                            [`counts.${sourceId}`]: deleteField(),
                            [`countMeta.${sourceId}`]: deleteField(),
                            date: new Date().toISOString(),
                        };
                        if (mergedCount > 0) {
                            update[`counts.${targetId}`] = mergedCount;
                            if (mergedMeta) update[`countMeta.${targetId}`] = mergedMeta;
                        }
                        if (sourceIsMaster) {
                            update.deletedMasterIds = arrayUnion(sourceId);
                        }
                        if (snap.exists()) {
                            txn.update(ref, update);
                        } else {
                            // No live doc yet — seed with the merged list (no counts
                            // to delete on a doc that doesn't exist).
                            txn.set(ref, { customInventory: updatedCustomInv, date: update.date }, { merge: true });
                        }
                        return { updatedCustomInv, mergedCount, mergedMeta };
                    });
                    const { updatedCustomInv, mergedCount, mergedMeta } = txnResult;

                    // 5. Mirror to local state (otherwise UI lags one tick behind Firestore).
                    setCustomInventory(updatedCustomInv);
                    setInventory(prev => {
                        const next = { ...prev };
                        delete next[sourceId];
                        if (mergedCount > 0) next[targetId] = mergedCount;
                        else delete next[targetId];
                        return next;
                    });
                    setInvCountMeta(prev => {
                        const next = { ...prev };
                        delete next[sourceId];
                        if (mergedMeta && mergedCount > 0) next[targetId] = mergedMeta;
                        else if (mergedCount === 0) delete next[targetId];
                        return next;
                    });

                    setMergeSaving(false);
                    setMergeSource(null);
                    setMergeSearchQuery("");
                    return true;
                } catch (err) {
                    console.error("Merge error:", err);
                    setMergeError(err.message || String(err));
                    setMergeSaving(false);
                    return false;
                }
            };

            // Move an item up or down within its category (direction = -1 for up, +1 for down).
            // Reorders by swapping in customInventory.items, then persists. The order is what
            // the master list (and the daily count view) renders, so this lets admin curate
            // the on-screen layout without touching inventory.js.
            const moveItem = async (catIdx, itemIdx, direction) => {
                if (blockBothListEdit()) return;
                const cat = customInventory[catIdx];
                if (!cat) return;
                const targetIdx = itemIdx + direction;
                if (targetIdx < 0 || targetIdx >= cat.items.length) return;
                // 2026-06-20 (QA audit O8) — route through the race-safe transaction
                // instead of legacy saveInventory, which setDoc-clobbered the WHOLE
                // customInventory array from local state (silently overwriting a
                // concurrent edit from another tablet). mutateInventory re-reads the
                // live list inside the txn and sets local state on success.
                // 2026-09-23 (M3): swap by ID — the item and the neighbor the user
                // saw — not by position in the live array (its order/length can
                // differ from the on-screen list, which swapped the wrong items).
                const id = cat.items[itemIdx]?.id;
                const neighborId = cat.items[targetIdx]?.id;
                if (id == null) return;
                let missing = false;
                await mutateInventory((live, data) => {
                    const r = planItemSwap({ list: live || customInventory, id, neighborId, direction }, catalogCtx(data));
                    if (r.error) { missing = true; return live; }
                    return r.customInventory;
                });
                if (missing) catalogMissingToast();
            };

            // 2026-06-02 — labor subscription removed. `laborData` now
            // comes from useAppData() above (one listener serves Home
            // tiles + Operations + LaborDashboard). Prior local
            // onSnapshot duplicated AppDataContext's listener AND
            // returned null in 'both' admin mode because it queried
            // the literal doc `ops/labor_both`. The context's
            // resolveLocDoc maps 'both' → webster, so the corner
            // bubble now stays populated when an admin toggles to
            // 'both'. Old comment block (preserving the
            // error-callback-as-debug rationale from 2026-05-20) lives
            // on in src/v2/AppDataContext.jsx alongside the
            // consolidated listener.

            const saveStations = async (stations) => {
                try {
                    // 2026-05-25: per-side persistence. Writes always go to
                    // the side-suffixed doc; the legacy /config/stations
                    // doc is read-only (fallback for BOH on first load) and
                    // becomes orphaned once the user saves once.
                    await setDoc(doc(db, "config", "stations_" + breakSide), { stations, side: breakSide, updatedAt: new Date().toISOString() });
                } catch (err) {
                    console.error("Error saving stations:", err);
                    toast(language === 'es'
                        ? '⚠ No se pudo guardar las estaciones.'
                        : '⚠ Could not save stations.',
                        { kind: 'error' });
                }
            };

            const addStation = () => {
                const name = newStationName.trim();
                if (!name) return;
                const id = name.toLowerCase().replace(/[^a-z0-9]/g, "") + "_" + Date.now();
                const station = { id, nameEn: name, nameEs: name, emoji: newStationEmoji || "\u{1F4CD}" };
                const updated = [...customStations, station];
                setCustomStations(updated);
                saveStations(updated);
                setNewStationName("");
                setNewStationEmoji("\u{1F4CD}");
            };

            const removeStation = (stationId) => {
                if (!confirm(language === "es" ? "¿Eliminar esta estación?" : "Remove this station?")) return;
                const updated = customStations.filter(s => s.id !== stationId);
                setCustomStations(updated);
                saveStations(updated);
            };

            const renameStation = (stationId, newName) => {
                // Keep a real Spanish name (only follow along if it was never translated). 2026-12-12 review.
                // Screen only while typing; saved once on blur (it used to write
                // the whole stations doc on every keystroke). 2026-12-12 review.
                const updated = customStations.map(s => s.id === stationId ? { ...s, nameEn: newName, nameEs: (!s.nameEs || s.nameEs === s.nameEn) ? newName : s.nameEs } : s);
                setCustomStations(updated);
                stationRenameDirtyRef.current = true;
            };
            const commitStationRename = () => {
                if (!stationRenameDirtyRef.current) return;
                stationRenameDirtyRef.current = false;
                saveStations(customStations);
            };

            const updateStationEmoji = (stationId, newEmoji) => {
                const updated = customStations.map(s => s.id === stationId ? { ...s, emoji: newEmoji } : s);
                setCustomStations(updated);
                saveStations(updated);
            };

            const moveStation = (stationId, direction) => {
                const idx = customStations.findIndex(s => s.id === stationId);
                if (idx < 0) return;
                const newIdx = idx + direction;
                if (newIdx < 0 || newIdx >= customStations.length) return;
                const updated = [...customStations];
                [updated[idx], updated[newIdx]] = [updated[newIdx], updated[idx]];
                setCustomStations(updated);
                saveStations(updated);
            };

            const resetStationsToDefault = () => {
                if (!confirm(language === "es" ? "¿Restaurar estaciones predeterminadas?" : "Reset stations to defaults?")) return;
                const fresh = JSON.parse(JSON.stringify(DEFAULT_STATIONS));
                setCustomStations(fresh);
                saveStations(fresh);
            };

            // Release B: until the matrix has been seen, the map here is empty, and
            // today's write replaces the whole document with it.
            const skillsLocked = getReliabilityFlag('placeRestore') && !skillsMatrixSeen;
            const toggleSkill = async (staffName, skillId) => {
                if (skillsLocked) return;
                const key = staffName + "_" + skillId;
                const newMatrix = { ...skillsMatrix, [key]: !skillsMatrix[key] };
                setSkillsMatrix(newMatrix);
                try {
                    if (getReliabilityFlag('placeRestore')) {
                        // Only this one box, so a cached matrix can't undo other
                        // people's boxes. A map key here is literal, so a dot in a
                        // name stays part of the name.
                        await setDoc(doc(db, "config", "skillsMatrix"), { matrix: { [key]: newMatrix[key] }, updatedAt: new Date().toISOString() }, { merge: true });
                    } else {
                        await setDoc(doc(db, "config", "skillsMatrix"), { matrix: newMatrix, updatedAt: new Date().toISOString() });
                    }
                } catch (err) {
                    console.error("Error saving skills matrix:", err);
                    toast(language === 'es'
                        ? '⚠ No se pudo guardar la matriz de habilidades.'
                        : '⚠ Could not save skills matrix.',
                        { kind: 'error' });
                }
            };

            // Check if a person can work a position (based on skill matrix)
            const canWorkPosition = (personName, posId) => {
                const skillId = positionToSkill(posId);
                if (skillId === "manager") return true; // managers handled separately
                return !!skillsMatrix[personName + "_" + skillId];
            };

            // Get qualified covers for a position from available people
            const getQualifiedCovers = (posId, availablePeople, waveId) => {
                const skillId = positionToSkill(posId);
                const needCover = getPositionsNeedingCover(waveId);
                // Count how many stations each available person is already covering in this wave
                const coverLoad = {};
                needCover.forEach(nc => {
                    const c = nc.cover;
                    if (c) coverLoad[c] = (coverLoad[c] || 0) + 1;
                });
                // Filter to qualified, sort by: fewest current covers first
                return availablePeople
                    .filter(name => canWorkPosition(name, posId))
                    .sort((a, b) => (coverLoad[a] || 0) - (coverLoad[b] || 0));
            };

            // Load break plan from Firestore — keyed by selected date +
            // location + side. 2026-05-25: side suffix added for the FOH
            // break planner. Pre-existing docs were BOH-only and stored at
            // breakPlan_{loc}_{date}; on BOH we transparently fall back to
            // that legacy key if the new key is empty so existing data
            // keeps showing without a write migration.
            useEffect(() => {
                if (!breaksOpened) return undefined;
                // Reset plan while loading new date/location/side
                setBreakPlan({ stations: {}, waves: {} });
                setBreakWaveTimes(DEFAULT_BREAK_WAVES.map(w => w.time));
                setBreakPlanLoaded(false);
                let cancelled = false;
                const docId = "breakPlan_" + checklistLoc + "_" + breakSide + "_" + breakDate;
                const unsubBreakPlan = onSnapshot(doc(db, "ops", docId), (docSnap) => {
                    if (cancelled) return;
                    if (!docSnap.metadata.fromCache) setBreakPlanLoaded(true);
                    if (docSnap.exists()) {
                        setBreakPlan(docSnap.data().plan || { stations: {}, waves: {} });
                        if (docSnap.data().waveTimes) setBreakWaveTimes(docSnap.data().waveTimes);
                    } else if (breakSide === 'BOH') {
                        // BOH only: fall back to the pre-side-split key
                        // (breakPlan_{loc}_{date}) so existing data shows
                        // up. First save to the new key supersedes it.
                        const legacyId = "breakPlan_" + checklistLoc + "_" + breakDate;
                        getDoc(doc(db, "ops", legacyId)).then((legacy) => {
                            if (cancelled) return;
                            if (legacy.exists() && legacy.data()?.plan) {
                                setBreakPlan(legacy.data().plan);
                                if (Array.isArray(legacy.data().waveTimes)) setBreakWaveTimes(legacy.data().waveTimes);
                            }
                        }).catch((err) => console.warn('legacy breakPlan read failed:', err));
                    }
                }, (err) => console.warn('breakPlan snapshot error:', err));
                // Migration of the OLDEST key (breakPlan_{date}, no loc),
                // BOH-only, kept for parity with the pre-2026-05-25 behavior.
                if (breakSide === 'BOH' && breakDate === getTodayKey()) {
                    const oldDocId = "breakPlan_" + breakDate;
                    getDoc(doc(db, "ops", oldDocId)).then(oldDocSnap => {
                        if (cancelled) return;
                        if (oldDocSnap.exists() && oldDocSnap.data().date === breakDate && oldDocSnap.data().plan) {
                            getDoc(doc(db, "ops", docId)).then(newDocSnap => {
                                if (cancelled) return;
                                if (!newDocSnap.exists()) {
                                    setDoc(doc(db, "ops", docId), oldDocSnap.data()).catch(err => console.error("Migration error:", err));
                                }
                            }).catch(err => console.error("Migration check error:", err));
                        }
                    }).catch(err => console.error("Migration read error:", err));
                }
                return () => { cancelled = true; unsubBreakPlan(); };
            }, [breakDate, storeLocation, breakSide, breaksOpened]);

            const breakPlanDocRef = () => doc(db, "ops", "breakPlan_" + checklistLoc + "_" + breakSide + "_" + breakDate);
            // Race-safe break-plan mutator. Pass (livePlan, liveTimes) => { plan, times }.
            // Two shift leads adjusting different stations / wave breakers concurrently
            // used to clobber each other (full-doc setDoc). Now both edits land.
            const mutateBreakPlan = async (transformer) => {
                // Show the change NOW (2026-12-12 review): the screen used to wait
                // for the server round trip, so chips/dropdowns/time boxes snapped
                // back and a quick second tap toggled twice. The transaction below
                // still applies it to the LIVE plan; on failure we put it back.
                const prevPlan = breakPlan, prevTimes = breakWaveTimes;
                try {
                    const opt = transformer(breakPlan, breakWaveTimes) || {};
                    if (opt.plan != null) setBreakPlan(opt.plan);
                    if (opt.times != null) setBreakWaveTimes(opt.times);
                } catch { /* optimistic preview only */ }
                try {
                    const next = await runTransaction(db, async (txn) => {
                        const snap = await txn.get(breakPlanDocRef());
                        const livePlan = (snap.exists() && snap.data()?.plan)
                            ? snap.data().plan
                            : breakPlan;
                        const liveTimes = (snap.exists() && Array.isArray(snap.data()?.waveTimes))
                            ? snap.data().waveTimes
                            : breakWaveTimes;
                        const out = transformer(livePlan, liveTimes) || {};
                        const newPlan = out.plan != null ? out.plan : livePlan;
                        const newTimes = out.times != null ? out.times : liveTimes;
                        txn.set(breakPlanDocRef(), {
                            plan: newPlan, date: breakDate, waveTimes: newTimes,
                            updatedAt: new Date().toISOString(), storeBranch: storeLocation,
                        });
                        return { plan: newPlan, times: newTimes };
                    });
                    setBreakPlan(next.plan);
                    setBreakWaveTimes(next.times);
                    setBreakPlanSaved(true);
                    setTimeout(() => setBreakPlanSaved(false), 2000);
                    return next;
                } catch (err) {
                    console.error("Error saving break plan:", err);
                    setBreakPlan(prevPlan);
                    setBreakWaveTimes(prevTimes);
                    toast(language === "es" ? "Error al guardar plan de breaks" : "Break plan save failed", { kind: 'error' });
                    return null;
                }
            };
            // Backward-compat shim. Prefer mutateBreakPlan for race safety.
            const saveBreakPlan = async (plan, times) => {
                const saveTimes = times || breakWaveTimes;
                try {
                    await setDoc(breakPlanDocRef(), { plan, date: breakDate, waveTimes: saveTimes, updatedAt: new Date().toISOString(), storeBranch: storeLocation });
                    setBreakPlanSaved(true);
                    setTimeout(() => setBreakPlanSaved(false), 2000);
                } catch (err) { console.error("Error saving break plan (legacy):", err); }
            };

            const updateWaveTime = (idx, newTime) => {
                mutateBreakPlan((_livePlan, liveTimes) => {
                    const next = [...liveTimes];
                    next[idx] = newTime;
                    return { times: next };
                });
            };

            const updateStationAssignment = (posId, name) => {
                mutateBreakPlan((livePlan) => ({
                    plan: { ...livePlan, stations: { ...(livePlan.stations || {}), [posId]: name } },
                }));
            };

            const clearBreakPlan = () => {
                if (!confirm(language === "es" ? "¿Borrar todo el plan de breaks?" : "Clear entire break plan?")) return;
                mutateBreakPlan(() => ({ plan: { stations: {}, waves: {} } }));
            };

            // Build a map: person -> position(s) they're assigned to
            const getStaffPositionMap = () => {
                const map = {};
                Object.entries(breakPlan.stations || {}).forEach(([posId, name]) => {
                    if (!name) return;
                    if (!map[name]) map[name] = [];
                    const pos = ALL_POSITIONS.find(p => p.id === posId);
                    if (pos) map[name].push(pos);
                });
                return map;
            };

            // Get who's on break in a wave (array of names)
            const getWaveBreakers = (waveId) => {
                return breakPlan.waves?.[waveId + "_breakers"] || [];
            };

            // Toggle a person on/off break for a wave. Race-safe: applies the
            // toggle against the LIVE breakers list inside a transaction so
            // two shift leads tapping different people in the same wave both
            // land instead of clobbering each other.
            const toggleBreaker = (waveId, personName) => {
                // Decide on/off from what the person SAW when they tapped, then
                // apply that (idempotently) to the live list — a blind flip of
                // the live value could undo itself on a slow double tap.
                const wantOn = !getWaveBreakers(waveId).includes(personName);
                mutateBreakPlan((livePlan) => {
                    const liveBreakers = (livePlan.waves || {})[waveId + "_breakers"] || [];
                    const next = liveBreakers.filter(n => n !== personName);
                    if (wantOn) next.push(personName);
                    return { plan: { ...livePlan, waves: { ...(livePlan.waves || {}), [waveId + "_breakers"]: next } } };
                });
            };

            // Get/set who covers a specific position during a wave
            const getWaveCover = (waveId, posId) => breakPlan.waves?.[waveId + "_cover_" + posId] || "";
            const setWaveCover = (waveId, posId, coverName) => {
                mutateBreakPlan((livePlan) => ({
                    plan: { ...livePlan, waves: { ...(livePlan.waves || {}), [waveId + "_cover_" + posId]: coverName } },
                }));
            };

            // Get all assigned people
            const getAssignedStaff = () => {
                const assigned = new Set();
                Object.values(breakPlan.stations || {}).forEach(n => { if (n) assigned.add(n); });
                return [...assigned].sort();
            };

            // For a wave, get people NOT on break (available to cover)
            const getAvailableCovers = (waveId) => {
                const breakers = getWaveBreakers(waveId);
                return getAssignedStaff().filter(n => !breakers.includes(n));
            };

            // Get positions that need coverage in a wave (their assigned person is on break)
            const getPositionsNeedingCover = (waveId) => {
                const breakers = getWaveBreakers(waveId);
                const positions = [];
                Object.entries(breakPlan.stations || {}).forEach(([posId, name]) => {
                    if (name && breakers.includes(name)) {
                        const pos = ALL_POSITIONS.find(p => p.id === posId);
                        if (pos) positions.push({ pos, person: name, cover: getWaveCover(waveId, posId) });
                    }
                });
                return positions;
            };

            // ── Location-toggle state reset (2026-08-29, TG1) ─────────────
            // Admins toggling Webster ↔ Maryland kept the OLD store's counts
            // and checks on screen until the new store's first snapshot
            // arrived — and worse, the inventory stability guard below
            // compared the NEW store's (possibly empty) first snapshot
            // against the OLD store's ref-mirrored cart and IGNORED it,
            // leaving cross-store counts stuck on screen where one stray tap
            // could seed them into the new store's doc. Wipe the
            // per-location state AND the ref mirrors synchronously on
            // toggle: with the refs cleared, localHasAny is false and the
            // guard structurally cannot ignore the new store's snapshot (no
            // guard-bypass flag needed — the hasPendingWrites/fromCache
            // checks in the listener stay untouched). Declared ABOVE the
            // subscription effect below (declaration order = run order) so
            // the wipe lands before the new location's listeners attach.
            // Deliberately NOT reset: customInventory / customTasks /
            // checklistLists / checklistAssignments / splitOverrides — the
            // first snapshot repaints them anyway, and blanking them
            // flashes the whole tab empty.
            // Accepted residuals (verified 2026-08-29): (1) the not-found
            // fallback in updateInventoryCount seeds counts from the
            // now-cleared ref, so a tap racing the toggle on a MISSING
            // old-store doc seeds {} — one lost tap, better than
            // cross-store seeding; (2) saveAndResetInventory's post-await
            // local setStates can clobber the new store's paint if the
            // toggle lands mid-save (its server writes still target the
            // correct old-store doc).
            const locResetMountedRef = useRef(false);
            useEffect(() => {
                // Skip the mount run — resetting freshly-initialized state
                // is harmless but pointless.
                if (!locResetMountedRef.current) { locResetMountedRef.current = true; return; }
                setInventory({});
                setVendorCounts({});
                setInvCountMeta({});
                setChecks({}); // wrapper — syncs checksRef synchronously
                setDeliveryDate(null);
                setInventorySyncStatus({});
                setCartVendorOverride({});   // one store's vendor plan must not carry into the other's order
                // Ref mirrors must clear NOW, not via their mirror effects
                // (those only run after the next commit) — the stability
                // guard and the pending-count reconciler read them the
                // moment the new location's first snapshot arrives.
                inventoryRef.current = {};
                vendorCountsRef.current = {};
                pendingCountsRef.current = {};
                lastAppliedClearedAtRef.current = null;
                lastDeliveryPromptCountRef.current = 0;
            }, [storeLocation]);

            useEffect(() => {
                // Load checklist data (new system).
                // FIX (2026-05-14): subscribe with includeMetadataChanges +
                // hasPendingWrites guard, same pattern as the inventory
                // listener below. Without it, two devices editing
                // checklist state in the same tick could echo each
                // other's local writes back as if they were remote
                // updates and stomp the other side's input.
                const unsubChecklist = onSnapshot(doc(db, "ops", "checklists2_" + checklistLoc), { includeMetadataChanges: true }, async (docSnap) => {
                    // Test mode never acks a write, so every snapshot after the
                    // first tap is "pending" — skipping them blanked the list.
                    if (docSnap.metadata.hasPendingWrites && !TEST_MODE) return;
                    if (docSnap.exists()) {
                        const data = docSnap.data();
                        const todayKey = getTodayKey();
                        // Version bump — bump the version field IN PLACE and
                        // preserve everything else.
                        //
                        // ⚠ DATA-LOSS LANDMINE removed (2026-07-14, Andrew: "all
                        // the tasks are gone"). The old code, on ANY version
                        // mismatch, did a full setDoc that overwrote customTasks
                        // with DEFAULT_CHECKLIST_TASKS — which is EMPTY
                        // ({FOH:{all:[]},BOH:{all:[]}}) — and also dropped `lists`
                        // and `assignments`. So the instant the app's
                        // CHECKLIST_VERSION ever moved ahead of the stored value
                        // (a new deploy), or the `version` field was momentarily
                        // absent mid-write, EVERY task the store had built (51 on
                        // Webster) was deleted store-wide, with zero upside (the
                        // "defaults" are empty). Never overwrite real task data
                        // with an empty scaffold. Just bump the version and fall
                        // through to the normal load below, which reads the
                        // existing customTasks/lists/assignments from `data`.
                        if (!data.version || data.version < CHECKLIST_VERSION) {
                            try {
                                await updateDoc(doc(db, "ops", "checklists2_" + checklistLoc), {
                                    version: CHECKLIST_VERSION, updatedAt: new Date().toISOString(),
                                });
                            } catch (err) { console.error("Error bumping checklist version:", err); }
                            // Intentionally NO early return — fall through so the
                            // block below hydrates state from the preserved data.
                        }
                        // Auto-reset: if stored date != today, save previous day's final state then reset.
                        //
                        // ⚠ CRITICAL fromCache guard (2026-07-22 audit C2): the FIRST
                        // snapshot on a tablet that was off overnight is served from
                        // the local CACHE and still carries YESTERDAY's doc. Running
                        // the rollover on that cached snapshot (a) archived the stale
                        // cached checks over the real history row and (b) wrote
                        // checks:{} server-side — wiping every checkmark other
                        // tablets had recorded TODAY. Only roll over on a
                        // server-confirmed snapshot; the cached one just paints
                        // (else-branch below), and the server snapshot that follows
                        // seconds later does the rollover if it's genuinely stale.
                        if (data.date && data.date !== todayKey && !docSnap.metadata.fromCache) {
                            // Archive + reset in ONE transaction that re-checks
                            // the live date (see rollChecklistDay). Paint empty
                            // now; the next snapshot carries the real state.
                            setChecks({});
                            setChecklistDate(todayKey);
                            try { await rollChecklistDay(checklistLoc, todayKey); }
                            catch (err) { console.error("Error rolling checklist to the new day:", err); }
                        } else {
                            // PERF (2026-07-27 audit): with includeMetadataChanges
                            // this handler fired on our own write echoes and
                            // fromCache flips, and every unconditional setState
                            // re-rendered the entire ~10k-line component (felt as
                            // tap-jank while rapid-checking a list). The *Ref
                            // mirrors always hold current state (incl. optimistic
                            // toggles), so skip identical payloads.
                            const same = (a, b) => { try { return JSON.stringify(a) === JSON.stringify(b); } catch { return false; } };
                            const nextChecks = data.checks || {};
                            if (!same(nextChecks, checksRef.current || {})) setChecks(nextChecks);
                            setChecklistDate(data.date || todayKey);
                        }
                        const sameDoc = (a, b) => { try { return JSON.stringify(a) === JSON.stringify(b); } catch { return false; } };
                        if (data.customTasks) {
                            // Migrate morning/afternoon {"\u{2192}"} single "all" period
                            const migrated = {};
                            ["FOH", "BOH"].forEach(side => {
                                const s = data.customTasks[side] || {};
                                if (s.all) { migrated[side] = s; }
                                else {
                                    migrated[side] = { all: [...(s.morning || []), ...(s.afternoon || [])] };
                                }
                            });
                            if (!sameDoc(migrated, customTasksRef.current || {})) setCustomTasks(migrated);
                        }
                        // Load checklist assignments
                        if (data.assignments && !sameDoc(data.assignments, checklistAssignmentsRef.current || {})) setChecklistAssignments(data.assignments);
                        // Load multi-list data
                        if (data.lists) {
                            // Same-data skip like its siblings — every own-write
                            // echo otherwise re-rendered the whole page.
                            if (!sameDoc(data.lists, checklistListsRef.current)) setChecklistLists(data.lists);
                        } else {
                            // Migrate from old single-list: build lists from assignments
                            const migLists = { FOH: [{ id: "FOH_0", assignee: (data.assignments || {})["FOH_all"] || "" }], BOH: [{ id: "BOH_0", assignee: (data.assignments || {})["BOH_all"] || "" }] };
                            setChecklistLists(migLists);
                        }
                    }
                }, (err) => console.warn('checklists2 snapshot subscribe failed', err));

                // Active inventory-list subscription. Lives at /inventory_lists
                // where status='active'. If/when one is found, its categories
                // override the legacy customInventory shape — the inventory
                // tab renders from the active list. If no list is active,
                // the legacy ops/inventory_{loc}.customInventory path below
                // is the source of truth (existing behavior).
                // Fresh per store (was a `let` in this effect before M1).
                lastCustomInvHashRef.current = '';
                lastOpsCatalogRef.current = null;
                // Apply the ops doc's catalog through the shared load merge
                // (src/data/inventoryCatalog.js — extracted verbatim, tested).
                // Short-circuits when neither the saved list nor the
                // tombstones changed (the common count-only snapshot). The
                // tombstones are part of the key since 2026-09-23: deleting a
                // built-in the saved list never stored only adds a tombstone.
                const applyOpsCatalog = (catalog) => {
                    const nextHash = JSON.stringify(catalog.customInventory) + '|' + JSON.stringify(catalog.deletedMasterIds || []);
                    if (nextHash === lastCustomInvHashRef.current) return;
                    lastCustomInvHashRef.current = nextHash;
                    const { merged, idMigration } = mergeSavedInventory(INVENTORY_CATEGORIES, catalog.customInventory, catalog.deletedMasterIds);
                    setCustomInventory(merged);
                    // The merge had to renumber ids → persist the fix. The
                    // migration re-merges the LIVE doc inside a transaction and
                    // writes only the remapped ids, so when several devices
                    // open at once only the first does any work.
                    if (Object.keys(idMigration).length > 0) {
                        migrateInventoryIds().catch(err => {
                            console.error("[idMigration] failed:", err);
                        });
                    }
                };
                const unsubActiveList = subscribeActiveList((next) => {
                    const wasOverriding = isListOverride(activeListRef.current);
                    // Sync the ref NOW (the mirror effect only runs after the
                    // next commit) so the ops listener agrees immediately.
                    activeListRef.current = next;
                    setActiveList(next);
                    if (isListOverride(next)) {
                        // Replace customInventory immediately — counts stay
                        // keyed by item.id, so the inventory tab re-renders
                        // with the list's items but the same counts.
                        // 2026-07-27 (audit O6) — guard c.items: a malformed
                        // category (missing items) crashed the whole page here.
                        setCustomInventory(next.categories.map(c => ({ ...c, items: [...(c.items || [])] })));
                    } else if (wasOverriding) {
                        // M1 (2026-09-23): the list was DEACTIVATED — put the
                        // normal catalog back. Nothing did before: the ops
                        // listener's hash still matched, so the list's items
                        // stayed on screen until the catalog itself changed.
                        lastCustomInvHashRef.current = '';
                        if (lastOpsCatalogRef.current) applyOpsCatalog(lastOpsCatalogRef.current);
                        else setCustomInventory(INVENTORY_CATEGORIES.map(c => ({ ...c, items: [...c.items] })));
                    }
                });

                // A new store's sheet hasn't been seen yet (Release B).
                markSheetState('loading');
                copyHoldsRef.current = new Set();
                copyTapIdsRef.current = new Set();
                restoredHoldIdsRef.current = new Set();
                setSplitConfigSeen(false);
                // Release B: a clean server answer already has every + tap whose window
                // has closed, so a tap made on a saved copy goes quietly and the server's
                // number shows. Its held number came from that copy, and the server may
                // never reach it. A hold a reload brought back is different: if the server
                // doesn't show it, the tap may be lost, so its timer runs out now and the
                // reconcile below shows the server's number and flags the row. A tap still
                // in its window isn't in the answer yet, so its numbers move onto the
                // server's. Whatever's left when the sheet opens gets the same timer as a
                // stash's, since a quiet line may send no further snapshot to release it.
                const settleSavedCopyHolds = (opening, serverCounts) => {
                    const pending = pendingCountsRef.current;
                    const coalescer = tapCoalescerRef.current;
                    const openIds = coalescer?.pendingIds();
                    const plan = opening
                        ? planHoldsOnOpen(pending, { openWindowIds: openIds, tappedOnCopy: copyTapIdsRef.current, restoredIds: restoredHoldIdsRef.current })
                        : settleIncHolds(pending, [...copyHoldsRef.current], openIds);
                    const { dropped, waiting, restored = [] } = plan;
                    copyHoldsRef.current = new Set(waiting);
                    for (const id of restored) pending[id] = { ...pending[id], ts: 0 };
                    if (opening) {
                        for (const id of waiting) {
                            const next = coalescer?.rebase(id, Number(serverCounts?.[id]) || 0);
                            if (next == null) continue;
                            pending[id] = { ...pending[id], expected: next };
                            inventoryRef.current = { ...inventoryRef.current, [id]: next };
                        }
                        copyTapIdsRef.current = new Set();
                        restoredHoldIdsRef.current = new Set();
                    }
                    for (const id of dropped) delete pending[id];
                    if (dropped.length) {
                        setInventorySyncStatus(prev => {
                            let changed = false; const next = { ...prev };
                            for (const id of dropped) if (next[id] === 'saving') { delete next[id]; changed = true; }
                            return changed ? next : prev;
                        });
                    }
                    if (opening && Object.keys(pending).length) {
                        setTimeout(() => {
                            if (!Object.keys(pendingCountsRef.current).length || !lastServerCountsRef.current) return;
                            setInventory(reconcileServerCounts(lastServerCountsRef.current));
                        }, RELEASE_TIMEOUT_MS + DEFAULT_MAX_WAIT_MS + 1000);
                    }
                };
                // Rehydrate from a reload stash (2026-09-09): a forced reload
                // (revive watchdog, crash heal, deploy broadcast) parked the
                // sheet — counts, meta, in-flight taps, sub-tab. Paint it back
                // BEFORE the listener attaches so the page never shows zeros
                // while the persisted mutation queue drains.
                try {
                    const st = peekReloadStash('inventory');
                    const stMeta = st ? peekReloadStashMeta('inventory') : null;
                    if (st && st.loc !== storeLocation) {
                        // A stash for the OTHER store must not linger and repaint a
                        // minutes-old sheet on a later toggle — it's consumed here.
                        clearReloadStash('inventory');
                    } else if (st && st.loc === storeLocation) {
                        clearReloadStash('inventory');
                        // After a crash heal that WIPED the SDK cache the queued
                        // taps are gone for good: the planner drops those phantom
                        // values (the server's numbers paint instead) and reports
                        // them as lostIds → sticky "Save failed — tap again".
                        const plan = planStashRehydrate(st, {
                            loc: storeLocation,
                            now: Date.now(),
                            wiped: !!(stMeta && stMeta.reason === 'fs-heal-wiped'),
                            staffName: getReliabilityFlag('placeRestore') ? staffName : null,
                        });
                        if (plan) {
                            markSheetState('stash');
                            restoredHoldIdsRef.current = new Set(plan.savingIds);
                            // Seed the remote-clear marker FIRST: the doc's stored
                            // clearedAt would otherwise read as "advanced" vs null on
                            // the first snapshot and wipe the holds we just restored.
                            lastAppliedClearedAtRef.current = plan.clearedAt;
                            inventoryRef.current = plan.counts;
                            invCountMetaRef.current = plan.countMeta;
                            pendingCountsRef.current = plan.pending;
                            if (st.vendorCounts && typeof st.vendorCounts === 'object') {
                                vendorCountsRef.current = { ...st.vendorCounts };
                                setVendorCounts({ ...st.vendorCounts });
                            }
                            console.info('[inventory] rehydrated from reload stash', { held: plan.savingIds.length, subTab: plan.subTab });
                            // The 12 s release valve only runs when a snapshot arrives.
                            // After a quiet reload nothing may arrive, so a hold the
                            // server never confirms would sit on screen forever —
                            // re-run the reconcile once the valve is due.
                            if (plan.savingIds.length) {
                                setTimeout(() => {
                                    if (!Object.keys(pendingCountsRef.current).length) return;
                                    if (!lastServerCountsRef.current) return;
                                    setInventory(reconcileServerCounts(lastServerCountsRef.current));
                                }, RELEASE_TIMEOUT_MS + 1000);
                            }
                            setInventory(plan.counts);
                            setInvCountMeta(plan.countMeta);
                            if (plan.savingIds.length) {
                                setInventorySyncStatus(prev => ({ ...prev, ...Object.fromEntries(plan.savingIds.map(id => [id, 'saving'])) }));
                            }
                            if (plan.lostIds && plan.lostIds.length) {
                                // Not "Save failed" yet: a hold can outlive its own
                                // ack during a burst, so the first SERVER snapshot
                                // decides (landed → Saved, else the sticky error).
                                lostHoldsRef.current = plan.lost && Object.keys(plan.lost).length ? plan.lost : null;
                                console.warn('[inventory] crash heal wiped the queue — verifying taps against the server', plan.lostIds);
                                setInventorySyncStatus(prev => ({ ...prev, ...Object.fromEntries(plan.lostIds.map(id => [id, 'saving'])) }));
                            }
                            if (plan.subTab) setActiveTab(plan.subTab);
                        }
                    }
                } catch { /* best-effort */ }

                const inventoryDocRef = doc(db, "ops", "inventory_" + storeLocation);
                // (The customInventory hash that short-circuits the merge on
                // count-only snapshots now lives in lastCustomInvHashRef.)
                // True once we've applied at least one server-confirmed snapshot.
                // Used to let the FIRST (cache) snapshot paint counts for a warm/
                // offline cold-start, while skipping the LATER stale cache echoes
                // that arrive mid-burst and would clobber optimistic counts.
                let invServerSynced = false;
                const unsubInventorySnapshot = onSnapshot(inventoryDocRef, { includeMetadataChanges: true }, (docSnap) => {
                    // Snapshot admission (2026-09-09) — decided by the pure
                    // shouldApplyInventorySnapshot (inventoryStability.js, tested):
                    //   • our own pending-write echoes are skipped on a WARM sheet
                    //     (the 2026-06-30 mid-burst Counted/Low filter flicker guard)
                    //   • stale cache echoes after first sync are skipped
                    //   • a COLD sheet takes its first paint from whatever the cache
                    //     holds — pending overlay included. That is the device's true
                    //     state; the old unconditional hasPendingWrites skip ran BEFORE
                    //     the cold-start allowance, so after a forced reload with a
                    //     persisted mutation queue the sheet painted as zeros until
                    //     the whole backlog acked ("i lose what ive clicked").
                    const admit = shouldApplyInventorySnapshot({
                        hasPendingWrites: docSnap.metadata.hasPendingWrites,
                        fromCache: docSnap.metadata.fromCache,
                        serverSynced: invServerSynced,
                        localHasAny: hasAnyCount(inventoryRef.current, vendorCountsRef.current),
                    });
                    if (!admit.apply) return;
                    // Whether a server snapshot had been applied BEFORE this
                    // one (M2 — see the stability guard below).
                    const syncedBefore = invServerSynced;
                    if (admit.markSynced) invServerSynced = true;
                    if (docSnap.exists()) {
                        const data = docSnap.data();
                        // ── STABILITY GUARD (2026-07-14, Andrew: "it keeps deleting
                        // the list they make but then it comes back — make it
                        // stable") ────────────────────────────────────────────────
                        // Never let an EMPTY (or all-zero) snapshot blow away a
                        // non-empty cart that's on screen. A transient empty snapshot
                        // arrives from several harmless sources — a cold IndexedDB
                        // cache, the post-Firestore-crash cache heal, a mid-sync
                        // cache read, or a brief server lag — and painting it wipes
                        // the whole list for a second until the real server snapshot
                        // restores it (the exact "disappears then comes back" flicker).
                        // The ONLY legitimate ways the cart empties are the explicit
                        // Save & Reset / Clear buttons, which stamp manualInvClearRef;
                        // within 15s of that we DO accept an empty snapshot. Any other
                        // empty snapshot over a non-empty cart is ignored — the cart
                        // stays exactly as the staff left it.
                        // Stability decision extracted to src/data/inventoryStability.js
                        // (pure + unit-tested) so this exact "never wipe the active
                        // list on a glitchy snapshot" behavior can't silently regress.
                        // ± taps are written as increment() (two iPads counting the
                        // same item both land); increment has no floor, so a stored
                        // negative (two −'s racing at 1) reads as 0. 2026-12-12.
                        // Items whose SAVED count went below 0 (two − taps from two
                        // iPads at 0). The screen shows 0; the next tap on one of
                        // them writes an exact number to repair it, since +1 on −1
                        // would still show 0.
                        {
                            const neg = new Set();
                            for (const [k, v] of Object.entries(data.counts || {})) if (Number(v) < 0) neg.add(k);
                            negCountsRef.current = neg;
                        }
                        const inCounts = clampCounts(data.counts || {});
                        const inVendor = data.vendorCounts || {};
                        const incomingHasAny = hasAnyCount(inCounts, inVendor);
                        const localHasAny = hasAnyCount(inventoryRef.current, vendorCountsRef.current);
                        const recentlyCleared = Date.now() - manualInvClearRef.current < 15000;
                        const incomingClearedAt = data.clearedAt || null;
                        const remoteClearAdvanced = isRemoteClearAdvanced(incomingClearedAt, lastAppliedClearedAtRef.current);
                        // M2 (2026-09-23): a SERVER snapshot (no pending writes)
                        // after this sheet already synced once IS the doc's real
                        // state — e.g. another device emptied the cart with "−"
                        // taps, which never stamps clearedAt. Empty cache echoes
                        // and the first server snapshot after a load stay guarded.
                        // Release B: the first server snapshot counts too. A stash or a
                        // cached copy may be painted by then, and the server's "empty"
                        // has to replace those numbers.
                        const serverConfirmed = isServerConfirmedSnapshot({
                            fromCache: docSnap.metadata.fromCache,
                            hasPendingWrites: docSnap.metadata.hasPendingWrites,
                            syncedBefore: syncedBefore || getReliabilityFlag('placeRestore'),
                        });
                        if (shouldIgnoreInventorySnapshot({ incomingHasAny, localHasAny, recentlyCleared, remoteClearAdvanced, serverConfirmed })) {
                            console.warn('[inventory] ignored an empty/stale snapshot that would have wiped the active cart — keeping current counts.');
                            // The server has answered even though its empty counts were
                            // ignored. Only reachable with the flag off, where nothing reads
                            // this, but a flag arriving later mustn't find a + only sheet.
                            if (!docSnap.metadata.fromCache && !docSnap.metadata.hasPendingWrites) markSheetState('live');
                            return;
                        }
                        if (getReliabilityFlag('placeRestore') && !docSnap.metadata.fromCache && !docSnap.metadata.hasPendingWrites) {
                            settleSavedCopyHolds(sheetStateRef.current !== 'live', inCounts);
                        }
                        markSheetState(nextSheetState(sheetStateRef.current, {
                            exists: true, fromCache: docSnap.metadata.fromCache, hasCounts: incomingHasAny,
                        }));
                        // Remember the clear marker we're about to honor so the
                        // same one never re-triggers.
                        if (incomingClearedAt) lastAppliedClearedAtRef.current = incomingClearedAt;
                        // 2026-07-22 (audit B3): when we HONOR a remote clear
                        // (another device pressed Save/Clear), drop our in-flight
                        // optimistic bumps too — otherwise reconcileServerCounts
                        // holds a just-tapped item at its pre-clear value for up
                        // to 12s and it "reappears" over the cleared cart.
                        if (remoteClearAdvanced) {
                            // …and release their "Saving…" dots too: nothing will
                            // ever confirm or expire a hold that no longer exists
                            // (r3: a rehydrated dot pulsed forever over a 0).
                            const dropped = Object.keys(pendingCountsRef.current).concat(lostHoldsRef.current ? Object.keys(lostHoldsRef.current) : []);
                            pendingCountsRef.current = {};
                            lostHoldsRef.current = null;
                            if (dropped.length) {
                                setInventorySyncStatus(prev => {
                                    let changed = false; const next = { ...prev };
                                    for (const id of dropped) if (next[id] === 'saving') { delete next[id]; changed = true; }
                                    return changed ? next : prev;
                                });
                            }
                        }
                        // Reconcile instead of overwrite: if this snapshot is stale
                        // for an item the user JUST bumped (e.g. a mid-burst server
                        // read that hasn't applied all of our increments yet), hold
                        // the optimistic value so the count never visibly reverts.
                        lastServerCountsRef.current = inCounts;
                        if (lostHoldsRef.current && !docSnap.metadata.fromCache) {
                            const { landedIds, lostIds } = resolveLostHolds(lostHoldsRef.current, inCounts);
                            lostHoldsRef.current = null;
                            if (lostIds.length) console.warn('[inventory] crash heal wiped unacked taps', lostIds);
                            if (landedIds.length || lostIds.length) {
                                setInventorySyncStatus(prev => {
                                    const next = { ...prev };
                                    for (const id of landedIds) if (next[id] === 'saving') next[id] = 'saved';
                                    for (const id of lostIds) next[id] = 'error';
                                    return next;
                                });
                                if (landedIds.length) {
                                    setTimeout(() => setInventorySyncStatus(prev => {
                                        let changed = false; const next = { ...prev };
                                        for (const id of landedIds) if (next[id] === 'saved') { delete next[id]; changed = true; }
                                        return changed ? next : prev;
                                    }), 2000);
                                }
                            }
                        }
                        setInventory(reconcileServerCounts(inCounts));
                        // Keep the previous meta object for every item whose meta
                        // didn't change, so memo'd rows + the per-object stamp
                        // cache survive (was: every snapshot re-formatted every
                        // counted row's dates). 2026-12-12 review.
                        setInvCountMeta(prev => reuseUnchanged(prev, data.countMeta || {}));
                        setVendorCounts(inVendor);
                        // Dated delivery cart: mirror the delivery date, and if we've
                        // reached/passed its midnight, archive + empty (client backup
                        // for the 12am Cloud Function). archiveAndClearIfDelivered is
                        // idempotent (deterministic history id + clears deliveryDate).
                        setDeliveryDate(data.deliveryDate || null);
                        archiveAndClearIfDelivered(data);
                        // Remember the catalog even while a list overrides it, so
                        // deactivating the list can re-merge it at once (M1).
                        if (Array.isArray(data.customInventory)) {
                            lastOpsCatalogRef.current = { customInventory: data.customInventory, deletedMasterIds: data.deletedMasterIds || [] };
                        }
                        // If an admin-activated list is in play, IT owns the
                        // categories structure — skip the legacy merge from
                        // the ops doc. Counts/meta still come from the ops
                        // doc (per-location, orthogonal to the list).
                        if (isListOverride(activeListRef.current)) {
                            return;
                        }
                        // 2026-07-27 (audit O6) — Array.isArray, not truthy: a
                        // malformed doc (customInventory saved as an object /
                        // string) crashed the page on EVERY snapshot before.
                        if (Array.isArray(data.customInventory)) {
                            // Merge Firestore custom items into the master
                            // INVENTORY_CATEGORIES so new items from inventory.js
                            // always appear (tombstoned built-ins excluded).
                            // Perf-fix 2026-05-22: short-circuits inside when the
                            // catalog bytes haven't changed (count-only snapshot).
                            applyOpsCatalog(lastOpsCatalogRef.current);
                        }
                    } else {
                        // The server says there's no document, so the sheet really is
                        // empty, and any stash or cached numbers on screen go (Release B).
                        if (getReliabilityFlag('placeRestore') && !docSnap.metadata.fromCache && !docSnap.metadata.hasPendingWrites) {
                            lastServerCountsRef.current = {};
                            setInventory(reconcileServerCounts({}));
                            setInvCountMeta({});
                            setVendorCounts({});
                        }
                        markSheetState(nextSheetState(sheetStateRef.current, {
                            exists: false, fromCache: docSnap.metadata.fromCache, hasCounts: false,
                        }));
                    }
                }, (err) => console.warn('inventory snapshot subscribe failed', err));

                // Load vendor change log
                const unsubVendorLog = onSnapshot(doc(db, "ops", "vendorLog_" + storeLocation), (docSnap) => {
                    if (docSnap.exists()) {
                        setVendorChangeLog(docSnap.data().log || []);
                    }
                }, (err) => console.warn('vendorLog snapshot subscribe failed', err));

                // Load split list config (overrides + write-ins)
                // Metadata changes are on so a server copy matching the cache still says
                // so (Release B needs that to unlock write-ins). Those events carry no new
                // data, and applying them could clobber a rapid follow-up tap, so only an
                // event whose data changed reaches the setters, as it did without the option.
                let lastSplitData;
                let splitApplied = false;
                const unsubSplit = onSnapshot(doc(db, "ops", "splitConfig_" + storeLocation), { includeMetadataChanges: true }, (docSnap) => {
                    const splitData = stableJson(docSnap.exists() ? docSnap.data() : null);
                    const metadataOnly = splitData === lastSplitData;
                    lastSplitData = splitData;
                    // 2026-07-22 (audit B2): skip the local-echo snapshot — the
                    // mutators already updated state optimistically, and the echo
                    // could clobber a rapid follow-up tap with the older map.
                    if (docSnap.metadata.hasPendingWrites && !TEST_MODE) return;
                    // The first event may have been a skipped echo, so the same data
                    // arriving next is not "already applied". Apply it once regardless.
                    if (docSnap.exists() && (!metadataOnly || !splitApplied)) {
                        const data = docSnap.data();
                        if (data.overrides) setSplitOverrides(data.overrides);
                        if (data.writeIns) setSplitWriteIns(data.writeIns);
                        splitApplied = true;
                    }
                    if (!docSnap.metadata.fromCache) {
                        setSplitConfigSeen(true);
                        // These aren't reset on a store switch, so without this the
                        // last store's write-ins could be saved into this store's doc.
                        if (getReliabilityFlag('placeRestore')) {
                            const data = docSnap.exists() ? docSnap.data() : {};
                            if (!data.overrides) setSplitOverrides({});
                            if (!data.writeIns) setSplitWriteIns({});
                        }
                    }
                }, (err) => console.warn('splitConfig snapshot subscribe failed', err));

                return () => {
                    unsubChecklist(); unsubInventorySnapshot(); unsubVendorLog(); unsubSplit(); unsubActiveList();
                    // A store switch / unmount must not strand a half-window of
                    // taps in memory — push them into the SDK queue now (the
                    // flush writes to the store captured when the window opened).
                    try { tapCoalescerRef.current?.flushNow(); } catch { /* best-effort */ }
                };
            }, [storeLocation]);

            // Inventory audit log — last 50 changes for this location, driving
            // the expandable "Recent changes" panel. 2026-09-09: attached ONLY
            // while that panel is open — as an always-on listener its snapshot
            // (own-write echo + serverTimestamp resolution) re-rendered the
            // whole page twice per tap.
            useEffect(() => {
                if (!showInventoryAudits || !storeLocation || storeLocation === 'both') {
                    setInventoryAudits([]);
                    return undefined;
                }
                const auditQ = query(
                    collection(db, "inventory_audits_" + storeLocation),
                    orderBy("at", "desc"),
                    limit(50),
                );
                const unsub = onSnapshot(auditQ, (snap) => {
                    // Read-only panel: cached / pending rows are fine to show.
                    const rows = [];
                    snap.forEach(d => rows.push({ id: d.id, ...d.data() }));
                    setInventoryAudits(rows);
                }, (err) => console.warn('inventory audits subscribe failed', err));
                return () => unsub();
            }, [storeLocation, showInventoryAudits]);

            // Reload stash (2026-09-09): the revive watchdog reload, the crash
            // heal and forceRefresh (deploy broadcast / version poll / chunk
            // reload) call runReloadStashes() first; the rehydrate at the top of
            // the inventory listener paints this back. Flush the coalescer so the
            // stash and the SDK queue agree.
            useEffect(() => registerReloadStash('inventory', () => {
                try { tapCoalescerRef.current?.flushNow(); } catch { /* best-effort */ }
                // Zeros on a sheet that never loaded aren't a sheet. Stashing them
                // would let the next boot treat them as counts (Release B).
                if (sheetStateRef.current === 'loading' && getReliabilityFlag('placeRestore')) return null;
                return {
                    staffName,
                    loc: storeLocation,
                    counts: inventoryRef.current,
                    countMeta: invCountMetaRef.current,
                    vendorCounts: vendorCountsRef.current,
                    pendingCounts: pendingCountsRef.current,
                    subTab: activeTab,
                    clearedAt: lastAppliedClearedAtRef.current,
                };
            }), [storeLocation, activeTab, staffName]);
            // Backgrounding / tab switch: hand any open tap window to the SDK
            // queue (IndexedDB) right away rather than holding it in memory.
            useEffect(() => {
                const onHide = () => {
                    if (typeof document !== 'undefined' && document.visibilityState !== 'hidden') return;
                    try { tapCoalescerRef.current?.flushNow(); } catch { /* best-effort */ }
                };
                const onPageHide = () => { try { tapCoalescerRef.current?.flushNow(); } catch { /* best-effort */ } };
                window.addEventListener('pagehide', onPageHide);
                document.addEventListener('visibilitychange', onHide);
                return () => {
                    window.removeEventListener('pagehide', onPageHide);
                    document.removeEventListener('visibilitychange', onHide);
                };
            }, []);

            // ── Vendor-price subscriptions (GLOBAL, not per-location) ──
            // FIX (review 2026-05-14, perf): these 6 subscriptions used to live
            // inside the location-keyed useEffect above. The docs at
            // `vendor_prices/*` are the same regardless of which store the
            // admin is currently viewing — but the old code tore them down +
            // remounted them on every Webster ↔ Maryland toggle. Splitting
            // them into their own `[]`-deps effect means a location switch
            // only churns the 5 listeners that actually need to change.
            //
            // 2026-07-27 (audit O1) — vendor-only cart rows (vendorCounts keys
            // like "sysco:12345") can only resolve their name/price once these
            // vendor_prices docs load. With the pricingEverOpened-only gate, a
            // persisted cart holding vendor rows counted them in the cart bar
            // but the order/print builders SILENTLY DROPPED them until someone
            // happened to open Pricing. Also attach whenever the cart actually
            // holds vendor rows (boolean only flips at empty↔non-empty, same
            // gated-dep spirit as vendorViewData's `invShowOnlyCounted ?
            // inventory : null` below — no per-tap listener churn).
            const hasVendorOnlyCartRows = Object.values(vendorCounts || {}).some(q => Number(q) > 0);
            useEffect(() => {
                // 2026-06-13 perf — don't attach the 7 vendor_prices listeners
                // until the Pricing tab has been opened at least once. Saves 7
                // doc reads + 7 live listeners on every Operations open for the
                // common case (Pricing rarely viewed). Once opened they stay.
                if (!pricingEverOpened && !hasVendorOnlyCartRows) return;
                // Vendor-price subscriptions — log subscription errors
                // instead of swallowing silently. A perm-denied / offline
                // blip would leave the price block empty without any
                // signal otherwise; the SDK auto-retries, but a log line
                // makes diagnosis a non-event when staff ask why "live
                // prices" is empty.
                // NOTE (2026-06-15): the Sysco/USFoods *_trigger and *_status
                // listeners + their stale-timeout machinery were removed — the
                // scrapers were deleted, so those docs never update and their
                // state was write-only. Only the three price docs remain, and
                // they feed the cart's legacy badge until item_prices fully
                // replaces them (Phase 3).
                const onVpErr = (tag) => (err) => console.warn(`vendor_prices/${tag} snapshot error:`, err);
                const unsubSyscoPrices = onSnapshot(doc(db, "vendor_prices", "sysco"), (docSnap) => {
                    if (docSnap.exists()) setLivePrices(prev => ({ ...prev, sysco: docSnap.data() }));
                }, onVpErr('sysco'));
                const unsubUsfoodsPrices = onSnapshot(doc(db, "vendor_prices", "usfoods"), (docSnap) => {
                    if (docSnap.exists()) setLivePrices(prev => ({ ...prev, usfoods: docSnap.data() }));
                }, onVpErr('usfoods'));
                // Costco — populated only by manual CSV/PDF imports
                // (no scraper). Same vendor_prices doc shape.
                const unsubCostcoPrices = onSnapshot(doc(db, "vendor_prices", "costco"), (docSnap) => {
                    if (docSnap.exists()) setLivePrices(prev => ({ ...prev, costco: docSnap.data() }));
                }, onVpErr('costco'));

                return () => {
                    unsubSyscoPrices();
                    unsubUsfoodsPrices();
                    unsubCostcoPrices();
                };
            }, [pricingEverOpened, hasVendorOnlyCartRows]);

            // Midnight auto-reset: check every 60s if the business-day date has changed.
            // All mutable state read here goes through refs so the interval is installed once
            // per location and isn't torn down/recreated on every checklist edit (which would
            // risk missing the rollover if recreation happened to land at exactly 11:59:xx).
            useEffect(() => {
                let lastKnownDate = getTodayKey();
                const midnightInterval = setInterval(async () => {
                    const now = getTodayKey();
                    if (now === lastKnownDate) return;
                    // A Breaks screen left open overnight on "today" follows to
                    // the new day (was stuck editing yesterday's plan).
                    const prevDay = lastKnownDate;
                    setBreakDate(d => (d === prevDay ? now : d));
                    lastKnownDate = now;
                    // ⚠ CRITICAL sleep-wake guard (2026-07-27 audit). A device
                    // suspended on this tab overnight fires this tick once on
                    // resume (possibly at 2 PM). By then another device — or our
                    // own snapshot handler — has already rolled the doc to today
                    // and staff have recorded checks. The blind reset below
                    // would archive our STALE cached checks and write checks:{}
                    // over everyone's real progress. checklistDateRef mirrors
                    // the live doc's date: if it already says today, the
                    // rollover happened — skip entirely.
                    if (checklistDateRef.current === now) return;
                    // Transaction re-reads the live doc: if any device (or our
                    // snapshot handler) already rolled to today, it does
                    // nothing — never a blind checks:{} over today's work.
                    // The resulting snapshot updates this screen.
                    try { await rollChecklistDay(checklistLoc, now); }
                    catch (err) { console.error("Midnight rollover error:", err); }
                }, 60000);
                return () => clearInterval(midnightInterval);
            }, [storeLocation]);

            // {"\u{2500}"}{"\u{2500}"} PUSH NOTIFICATION SYSTEM {"\u{2500}"}{"\u{2500}"}
            // {"\u{2500}"}{"\u{2500}"} NOTIFICATION SYSTEM {"\u{2500}"}{"\u{2500}"}
            const [activeAlerts, setActiveAlerts] = useState([]);
            // clockTick state was previously bumped every 30s solely to
            // force re-renders, but nothing in render actually reads it.
            // checkDeadlines() does its own setActiveAlerts when there's
            // new work to surface, so we don't need a heartbeat. Removed
            // 2026-05-14 — saves a forced full Operations re-render every
            // 30 seconds.
            const dismissedAlertsRef = useRef(new Set());
            // 2026-07-27 audit: the FCM/bell push for a still-open task used to
            // re-setDoc the SAME notification doc (read:false, new body) every
            // 30s tick until the local banner was dismissed — the assignee's
            // bell resurrected as unread all day (same class as the chat DM
            // resurrect bug). Send each (task, phase, day) push exactly once.
            const pushedRemindersRef = useRef(new Set());

            const checkDeadlines = () => {
                const now = new Date();
                // Use Chicago wall-clock minutes — a phone in another zone or
                // a DST transition would otherwise mark tasks overdue too
                // early or too late.
                const currentMinutes = getBusinessMinutesNow(now);
                const tasks = customTasksRef.current;
                const ch = checksRef.current;
                const lists = checklistListsRef.current;
                const todayKey = getTodayKey();
                // MEMORY (2026-07-14): every dismissed/notified key embeds the
                // day (…_<todayKey>), and this ref is never otherwise cleared —
                // on an always-on iPad left running for days it grows one key per
                // task per day forever. Prune anything not from today at the top
                // of each 30s tick. (Deleting while iterating a Set is safe.)
                if (dismissedAlertsRef.current.size > 0) {
                    for (const k of dismissedAlertsRef.current) {
                        if (!k.includes(todayKey)) dismissedAlertsRef.current.delete(k);
                    }
                }
                if (pushedRemindersRef.current.size > 0) {
                    for (const k of pushedRemindersRef.current) {
                        if (!k.includes(todayKey)) pushedRemindersRef.current.delete(k);
                    }
                }
                const alerts = [];
                ["FOH", "BOH"].forEach(side => {
                    TIME_PERIODS.forEach(p => {
                        const periodTasks = (tasks[side] && tasks[side][p.id]) || [];
                        periodTasks.forEach(item => {
                            if (!item.completeBy || !item.assignTo) return;
                            // 2026-07-27 audit: a task not due today (e.g. a
                            // Saturdays-only recurrence) used to warn/OVERDUE-push
                            // every day — for a row that isn't even rendered.
                            if (!taskShowsToday(item, now)) return;
                            const itemAssignees = assigneesOnDay(item, getBusinessDow(now), getTodayKey(now));
                            if (!itemAssignees.includes(staffName)) return;
                            // Check all lists for this side to find where task might be checked
                            let done = false;
                            const sideListCount = (lists[side] && lists[side].length) || 1;
                            for (let listIdx = 0; listIdx < sideListCount; listIdx++) {
                                const prefix = getCheckPrefix(side, listIdx);
                                // A skipped task ("equipment broken") is resolved —
                                // it must not keep alarming (2026-07-27 audit).
                                if (ch[prefix + item.id + "_skipped"]) { done = true; break; }
                                if (item.subtasks && item.subtasks.length > 0) {
                                    if (item.subtasks.every(s => ch[prefix + s.id])) { done = true; break; }
                                } else {
                                    if (ch[prefix + item.id]) { done = true; break; }
                                }
                            }
                            if (done) return;
                            const [h, m] = item.completeBy.split(":").map(Number);
                            const deadlineMinutes = h * 60 + m;
                            const taskName = (item.task || "").includes("\n") ? item.task.split("\n")[0] : item.task;
                            const timeStr = item.completeBy.replace(/^0/, "");
                            // 30-minute warning
                            const warn30Key = item.id + "_30_" + todayKey;
                            if (currentMinutes >= deadlineMinutes - 30 && currentMinutes < deadlineMinutes && !dismissedAlertsRef.current.has(warn30Key)) {
                                const minsLeft = deadlineMinutes - currentMinutes;
                                alerts.push({ key: warn30Key, type: "warning", taskName, timeStr, deadline: deadlineMinutes, message: `${minsLeft} min left` });
                                // Push to all assignees (idempotent doc IDs so multiple
                                // devices firing this don't duplicate the FCM trigger).
                                if (!pushedRemindersRef.current.has(warn30Key)) {
                                    pushedRemindersRef.current.add(warn30Key);
                                for (const a of itemAssignees) {
                                    const docId = `taskremind_${item.id}_${todayKey}_30_${a.replace(/\W/g, '_')}`;
                                    taskNotify(a, 'task_due_soon',
                                        { en: `⏰ ${taskName} due in ${minsLeft} min`, es: `⏰ ${taskName} vence en ${minsLeft} min` },
                                        { en: `Due at ${timeStr}.`, es: `Vence a las ${timeStr}.` },
                                        null, { docId, allowSelf: true });
                                }
                                }
                            }
                            // At deadline or overdue
                            const dueKey = item.id + "_due_" + todayKey;
                            if (currentMinutes >= deadlineMinutes && !dismissedAlertsRef.current.has(dueKey)) {
                                const overBy = currentMinutes - deadlineMinutes;
                                alerts.push({ key: dueKey, type: "overdue", taskName, timeStr, deadline: deadlineMinutes, message: overBy === 0 ? "Due NOW" : `${overBy} min overdue` });
                                if (!pushedRemindersRef.current.has(dueKey)) {
                                    pushedRemindersRef.current.add(dueKey);
                                for (const a of itemAssignees) {
                                    const docId = `taskremind_${item.id}_${todayKey}_due_${a.replace(/\W/g, '_')}`;
                                    taskNotify(a, 'task_overdue',
                                        { en: `🚨 ${taskName} OVERDUE`, es: `🚨 ${taskName} VENCIDA` },
                                        { en: overBy === 0 ? `Due now (${timeStr}).` : `${overBy} min overdue (was due ${timeStr}).`,
                                          es: overBy === 0 ? `Vence ahora (${timeStr}).` : `${overBy} min vencida (debía a las ${timeStr}).` },
                                        null, { docId, allowSelf: true });
                                }
                                }
                            }
                        });
                    });
                });
                // PERF (2026-07-14): this fires every 30s. Building a fresh
                // array and calling setActiveAlerts unconditionally re-rendered
                // the entire ~10k-line Operations component (and its 252
                // inventory rows) every 30s even when nothing changed — a manager
                // just idling on the inventory screen paid a full reconcile twice
                // a minute. Only update state when the alert set actually changed
                // By KEY only (2026-12-12 review): the minute countdown now
                // lives in <AlertMinutes> with its own timer — comparing the
                // message text re-rendered the whole page every minute while
                // any alert was up.
                setActiveAlerts(prev => {
                    if (prev.length === alerts.length &&
                        prev.every((a, i) => a.key === alerts[i].key)) {
                        return prev; // unchanged — no re-render
                    }
                    return alerts;
                });
                // Also try browser notification for new alerts
                if ("Notification" in window && Notification.permission === "granted") {
                    alerts.forEach(a => {
                        const nKey = "notif_" + a.key;
                        if (!dismissedAlertsRef.current.has(nKey)) {
                            dismissedAlertsRef.current.add(nKey);
                            const nTitle = a.type === "overdue" ? "DD Mau - Task Due!" : "DD Mau - Reminder";
                            const nOpts = { body: `"${a.taskName}" \u{2014} ${a.message}`, tag: nKey };
                            // ⚠ Android Chrome/WebView throws "Illegal constructor"
                            // on page-context `new Notification()` — and this runs
                            // synchronously in the mount effect, so the throw took
                            // down the ENTIRE Operations tab (2026-07-22 audit H8,
                            // wild-proven). try/catch + service-worker fallback;
                            // the in-app alert banner above still shows regardless.
                            try {
                                new Notification(nTitle, nOpts);
                            } catch {
                                try {
                                    navigator.serviceWorker?.ready
                                        ?.then(reg => reg?.showNotification?.(nTitle, nOpts))
                                        ?.catch(() => {});
                                } catch { /* best-effort */ }
                            }
                        }
                    });
                }
            };

            useEffect(() => {
                if ("Notification" in window && Notification.permission === "default") {
                    Notification.requestPermission();
                }
                checkDeadlines(); // run immediately
                const interval = setInterval(() => { checkDeadlines(); }, 30000);
                return () => clearInterval(interval);
            }, [staffName]);

            const dismissAlert = (key) => {
                dismissedAlertsRef.current.add(key);
                setActiveAlerts(prev => prev.filter(a => a.key !== key));
            };

            // Strip undefined values from nested objects before Firestore save
            const cleanForFirestore = (obj) => {
                if (Array.isArray(obj)) return obj.map(cleanForFirestore);
                if (obj && typeof obj === "object") {
                    const clean = {};
                    Object.keys(obj).forEach(k => {
                        if (obj[k] !== undefined) clean[k] = cleanForFirestore(obj[k]);
                    });
                    return clean;
                }
                return obj;
            };

            // ── writeChecklistPatch — partial-write helper ────────────────
            // 2026-05-24 audit fix: legacy saveChecklistState (below) wrote
            // ALL 4 top-level fields (checks / customTasks / assignments /
            // lists) on every call. That meant an admin editing assignments
            // while a cook was checking items would clobber the cook's
            // check-marks back to whatever the admin had snapshotted when
            // they opened the form. writeChecklistPatch writes ONLY the
            // fields you explicitly name — pass undefined or omit to skip.
            // Use updateDoc so unwritten top-level fields are never touched
            // by this call, even if the doc grows new fields later.
            //
            // For high-frequency check-mark writes, keep using writeCheckPatch
            // (dotted paths into checks.*) — this helper still replaces the
            // entire `checks` map when called with a `checks:` arg, which is
            // what bulk-reset / list-deletion paths need. For removing only
            // a few check keys (e.g. a single task got deleted), prefer
            // writeCheckPatch({key: undefined}) — that uses deleteField().
            const writeChecklistPatch = async ({ checks, customTasks, assignments, assignmentsPatch, lists, listsSide } = {}) => {
                const todayKey = getTodayKey();
                const now = new Date().toISOString();
                // Two shapes: `patch` for updateDoc (can carry a dotted field
                // path), `seed` for the setDoc-merge fallback (nested only — a
                // literal dotted field name would NOT merge as a path).
                // Only stamp `date` once this screen is on today: a tap made
                // while yesterday's cached doc is showing must not mark the doc
                // as "today" (that skipped the daily reset → yesterday's
                // checkmarks stayed up all day). 2026-12-12 review.
                const onToday = checklistDateRef.current === todayKey;
                const patch = { updatedAt: now, version: CHECKLIST_VERSION, ...(onToday ? { date: todayKey } : {}) };
                const seed  = { updatedAt: now, date: todayKey, version: CHECKLIST_VERSION };
                if (checks !== undefined)      { patch.checks = cleanForFirestore(checks); seed.checks = patch.checks; }
                if (assignments !== undefined) { patch.assignments = cleanForFirestore(assignments); seed.assignments = patch.assignments; }
                // CONCURRENCY FIX (audit 2026-07-26): assignment saves used to
                // read-modify-write the WHOLE assignments map, so two managers
                // assigning different lists at the same moment clobbered each
                // other. `assignmentsPatch` writes ONLY the named keys via
                // dotted paths (value undefined → deleteField). Keys are built
                // from fixed tokens (side, "L"+idx, periodId) — never staff
                // names — so they can't contain dots and are safe as paths.
                if (assignmentsPatch !== undefined) {
                    const seedAssign = {};
                    for (const k in assignmentsPatch) {
                        const v = assignmentsPatch[k];
                        patch[`assignments.${k}`] = v === undefined ? deleteField() : v;
                        if (v !== undefined) seedAssign[k] = v;
                    }
                    seed.assignments = seedAssign;
                }
                if (lists !== undefined) {
                    // Same side-scoped narrowing as customTasks below: when the
                    // caller only touched one side's lists, write lists.<side>
                    // so the other side's lists can't be clobbered by a stale
                    // full-map write.
                    if (listsSide && Array.isArray(lists?.[listsSide])) {
                        patch[`lists.${listsSide}`] = cleanForFirestore(lists[listsSide]);
                        seed.lists = cleanForFirestore(lists); // full nested for a first-time seed
                    } else {
                        patch.lists = cleanForFirestore(lists);
                        seed.lists = patch.lists;
                    }
                }
                if (customTasks !== undefined) {
                    // CONCURRENCY FIX (correctness audit P2, 2026-07-14): every
                    // task add/edit/delete/move/assign modifies ONLY the active
                    // side's array (customTasks[checklistSide].all). The old code
                    // wrote the ENTIRE customTasks map (both FOH + BOH) from a
                    // full-clone RMW, so two managers editing opposite sides in
                    // the same snapshot window clobbered each other → one side's
                    // task silently vanished. Write ONLY the touched side via a
                    // dotted path so the other side is never overwritten.
                    const sideArr = customTasks?.[checklistSide]?.all;
                    if (Array.isArray(sideArr)) {
                        patch[`customTasks.${checklistSide}.all`] = cleanForFirestore(sideArr);
                        seed.customTasks = cleanForFirestore(customTasks); // full nested for a first-time seed
                    } else {
                        patch.customTasks = cleanForFirestore(customTasks);
                        seed.customTasks = patch.customTasks;
                    }
                }
                // Nothing to write — no-op rather than wasting a round-trip.
                if (Object.keys(patch).length <= 3) return;

                const liveRef = doc(db, "ops", "checklists2_" + checklistLoc);
                const histRef = doc(db, "checklistHistory_" + checklistLoc, todayKey);
                try { await updateDoc(liveRef, patch); }
                catch (e) {
                    // Doc may not exist yet — seed it with merge (nested shape).
                    try { await setDoc(liveRef, seed, { merge: true }); }
                    catch (e2) { console.error("Error saving checklist (live):", e2); }
                }
                try { await updateDoc(histRef, patch); }
                catch (e) {
                    try { await setDoc(histRef, seed, { merge: true }); }
                    catch (e2) { console.error("Error saving checklist (history):", e2); }
                }
            };

            // Legacy shim — only used by very old call sites that still
            // pass full state. NEW callers should use writeChecklistPatch
            // with only the fields they actually changed.
            const saveChecklistState = async (newChecks, newTasks, newAssignments, newLists) => {
                await writeChecklistPatch({
                    checks:      newChecks,
                    customTasks: newTasks,
                    assignments: newAssignments,
                    lists:       newLists,
                });
            };

            // ── Granular check-key writers ────────────────────────────────
            // The high-frequency operations (toggle complete, add comment,
            // skip, etc.) only touch one or two keys inside `checks`. The
            // legacy saveChecklistState writes the WHOLE doc, which means
            // two cooks finishing tasks at the same moment race-clobber
            // each other's check-marks. Use updateDoc with dotted paths
            // here so each writer only mutates the keys they touched.
            //
            // patch = { "FOH_taskId": true, "FOH_taskId_by": "Maria", ... }
            // value of `undefined` → deleteField() removes the key.
            const writeCheckPatch = async (patch) => {
                const todayKey = getTodayKey();
                const dotted = { updatedAt: new Date().toISOString(), ...(checklistDateRef.current === todayKey ? { date: todayKey } : {}) };
                for (const k in patch) {
                    const v = patch[k];
                    dotted[`checks.${k}`] = v === undefined ? deleteField() : v;
                }
                const liveRef = doc(db, "ops", "checklists2_" + checklistLoc);
                const histRef = doc(db, "checklistHistory_" + checklistLoc, todayKey);
                try {
                    await updateDoc(liveRef, dotted);
                } catch (e) {
                    // Doc may not exist yet — seed it with merge.
                    const seed = {};
                    for (const k in patch) if (patch[k] !== undefined) seed[k] = patch[k];
                    await setDoc(liveRef, { checks: seed, date: todayKey, version: CHECKLIST_VERSION }, { merge: true });
                }
                try {
                    await updateDoc(histRef, dotted);
                } catch (e) {
                    // History doc for today doesn't exist yet — seed it.
                    const seed = {};
                    for (const k in patch) if (patch[k] !== undefined) seed[k] = patch[k];
                    await setDoc(histRef, { checks: seed, date: new Date().toISOString(), version: CHECKLIST_VERSION }, { merge: true });
                }
            };

            // Append to a comment array atomically. arrayUnion is what makes
            // concurrent comments safe — two cooks adding notes at the same
            // moment both land instead of one overwriting the other.
            const appendCheckArrayValue = async (pKey, value) => {
                const todayKey = getTodayKey();
                const dotted = {
                    [`checks.${pKey}`]: arrayUnion(value),
                    updatedAt: new Date().toISOString(),
                    ...(checklistDateRef.current === todayKey ? { date: todayKey } : {}),
                };
                const liveRef = doc(db, "ops", "checklists2_" + checklistLoc);
                const histRef = doc(db, "checklistHistory_" + checklistLoc, todayKey);
                try { await updateDoc(liveRef, dotted); }
                catch (e) {
                    await setDoc(liveRef, { checks: { [pKey]: [value] }, date: todayKey, version: CHECKLIST_VERSION }, { merge: true });
                }
                try { await updateDoc(histRef, dotted); }
                catch (e) {
                    await setDoc(histRef, { checks: { [pKey]: [value] }, date: new Date().toISOString(), version: CHECKLIST_VERSION }, { merge: true });
                }
            };

            const assignChecklist = async (side, periodId, staffMemberName, listIdx) => {
                const li = listIdx !== undefined ? listIdx : activeListIdx;
                const key = li === 0 ? side + "_" + periodId : side + "_L" + li + "_" + periodId;
                const updated = { ...checklistAssignments, [key]: staffMemberName };
                // Also update the lists data
                const updatedLists = JSON.parse(JSON.stringify(checklistListsRef.current));
                if (updatedLists[side] && updatedLists[side][li]) {
                    updatedLists[side][li].assignee = staffMemberName;
                }
                setChecklistAssignments(updated);
                setChecklistLists(updatedLists);
                // Only THIS assignment key + this side's lists changed — per-key
                // dotted write so a concurrent assignment on another device survives.
                await writeChecklistPatch({ assignmentsPatch: { [key]: staffMemberName }, lists: updatedLists, listsSide: side });
            };

            // Drop assignDays entries for people no longer in assignTo —
            // otherwise a stale per-person day schedule silently reactivates
            // when that person is re-added later (2026-08-25 audit P2; same
            // rule as saveChecklistEdit and taskPlan's normalizeAssignDays).
            // Mutates taskObj in place.
            const pruneAssignDaysFor = (taskObj, assignArr) => {
                if (!taskObj.assignDays) return;
                const keep = {};
                for (const [n, sc] of Object.entries(taskObj.assignDays)) {
                    if (assignArr.includes(n)) keep[n] = sc;
                }
                if (Object.keys(keep).length > 0) taskObj.assignDays = keep;
                else delete taskObj.assignDays;
            };

            // Per-task assignment: toggle a staff member on/off a task's assignTo array.
            // 2026-08-25 audit: was a whole-array writeChecklistPatch (last-
            // writer-wins clobber against the other 8 checklist writers).
            // Now: capture the task ID at call time (array indexes go stale
            // under concurrent reorders), optimistic local update first (house
            // pattern — runTransaction has no latency compensation), then a
            // per-task transaction that toggles on the LIVE task. The sameDoc-
            // guarded listener reconciles after commit.
            const toggleTaskAssignee = async (taskIdx, staffMemberName) => {
                const preSideArr = (customTasksRef.current?.[checklistSide]?.[PERIOD_KEY]) || [];
                const liveTaskId = preSideArr[taskIdx]?.id;
                if (!liveTaskId) return; // guard: a remote snapshot may have removed this task while the picker was open (correctness audit P3)
                const toggleName = (taskObj) => {
                    const t = { ...taskObj };
                    let current = [];
                    if (t.assignTo) {
                        current = Array.isArray(t.assignTo) ? [...t.assignTo] : [t.assignTo];
                    }
                    const i = current.indexOf(staffMemberName);
                    if (i >= 0) { current.splice(i, 1); } else { current.push(staffMemberName); }
                    if (current.length > 0) { t.assignTo = current; } else { delete t.assignTo; }
                    pruneAssignDaysFor(t, current);
                    return t;
                };
                const updated = JSON.parse(JSON.stringify(customTasksRef.current));
                const item = updated[checklistSide][PERIOD_KEY][taskIdx];
                if (!item) return;
                updated[checklistSide][PERIOD_KEY][taskIdx] = toggleName(item);
                const before = customTasksRef.current;
                setCustomTasks(updated);
                try {
                    await mutateOpsChecklistTask(checklistLoc, checklistSide, liveTaskId, toggleName, { fallbackSideArr: preSideArr });
                } catch (e) { taskWriteFailed(before, e, 'toggleTaskAssignee'); }
            };

            // 2026-05-24 — Andrew: "make it easier to assign a staff to
            // the tasks." Bulk-assign helper used by the AssigneePicker
            // bottom sheet: writes the FULL new assignTo array for one
            // task in a single Firestore round-trip (vs the per-name
            // toggleTaskAssignee above which writes once per click).
            // 2026-08-25 audit: per-task transaction, ID captured at call
            // time — a concurrent reorder between tap and commit can no
            // longer redirect the assignment onto the wrong task.
            const setTaskAssignees = async (taskIdx, names) => {
                const preSideArr = (customTasksRef.current?.[checklistSide]?.[PERIOD_KEY]) || [];
                const liveTaskId = preSideArr[taskIdx]?.id;
                if (!liveTaskId) return;
                const cleaned = Array.isArray(names) ? names.filter(Boolean) : [];
                const applyNames = (taskObj) => {
                    const t = { ...taskObj };
                    if (cleaned.length > 0) t.assignTo = cleaned;
                    else delete t.assignTo;
                    pruneAssignDaysFor(t, cleaned);
                    return t;
                };
                const updated = JSON.parse(JSON.stringify(customTasksRef.current));
                const item = updated[checklistSide][PERIOD_KEY][taskIdx];
                if (!item) return;
                updated[checklistSide][PERIOD_KEY][taskIdx] = applyNames(item);
                const before = customTasksRef.current;
                setCustomTasks(updated);
                try {
                    await mutateOpsChecklistTask(checklistLoc, checklistSide, liveTaskId, applyNames, { fallbackSideArr: preSideArr });
                } catch (e) { taskWriteFailed(before, e, 'setTaskAssignees'); }
            };

            const addChecklistList = async (side) => {
                const updatedLists = JSON.parse(JSON.stringify(checklistListsRef.current));
                const newIdx = updatedLists[side].length;
                updatedLists[side].push({ id: side + "_" + newIdx, assignee: "" });
                setChecklistLists(updatedLists);
                setActiveListIdx(newIdx);
                // Only this side's lists changed.
                await writeChecklistPatch({ lists: updatedLists, listsSide: side });
            };

            const removeChecklistList = async (side, listIdx) => {
                if (listIdx === 0) return; // Can't remove the first list
                const updatedLists = JSON.parse(JSON.stringify(checklistListsRef.current));
                updatedLists[side].splice(listIdx, 1);
                // Clean up checks for that list — collect deletions so we
                // can use writeCheckPatch (atomic dotted-path deleteField)
                // instead of overwriting the entire `checks` map.
                const prefix = getCheckPrefix(side, listIdx);
                const newChecks = { ...checksRef.current };
                const checkDeletions = {};
                if (prefix) {
                    Object.keys(newChecks).forEach(k => {
                        if (k.startsWith(prefix)) {
                            delete newChecks[k];
                            checkDeletions[k] = undefined; // writeCheckPatch → deleteField()
                        }
                    });
                }
                // Clean up assignment
                const newAssignments = { ...checklistAssignments };
                const assignKey = side + "_L" + listIdx + "_all";
                delete newAssignments[assignKey];
                setChecklistLists(updatedLists);
                setChecks(newChecks);
                setChecklistAssignments(newAssignments);
                setActiveListIdx(Math.min(activeListIdx, updatedLists[side].length - 1));
                // 1) Atomically delete only the affected check keys
                if (Object.keys(checkDeletions).length > 0) {
                    await writeCheckPatch(checkDeletions);
                }
                // 2) Atomically delete only the removed list's assignment key +
                //    write this side's lists (no whole-assignments-map rewrite)
                await writeChecklistPatch({ assignmentsPatch: { [assignKey]: undefined }, lists: updatedLists, listsSide: side });
            };

            // ── Per-task comments ──
            // Stored in the same `checks` doc under key `${prefix}${taskId}_comments`
            // as an array of {by, at, text}. arrayUnion makes concurrent
            // comments safe — two cooks adding notes at the same moment
            // both land instead of one clobbering the other.
            //
            // 2026-05-16 — comments now fire PUSH NOTIFICATIONS to the
            // task's stakeholders so a manager note ("don't forget the
            // walk-in") reaches the assignee even when they're not on
            // this screen. Recipients = assignee(s) + previous commenters
            // + whoever completed the task, minus the commenter. Same-
            // task notifications dedupe via a stable docId so a chatty
            // thread doesn't spam the bell — only the latest comment is
            // surfaced per recipient until they read it.
            //
            // taskObj: optional. When provided, we use task.assignTo +
            // task.task (the title) directly. Otherwise we fall back to
            // checklistAssignments[taskId] and a generic title.
            const addTaskComment = async (taskId, text, taskObj = null) => {
                if (!text || !text.trim()) return;
                const pKey = currentPrefix + taskId + "_comments";
                const now = new Date();
                const timeStr = now.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
                const comment = { by: staffName, at: timeStr, text: text.trim(), ts: now.toISOString() };
                const cur = checksRef.current;
                const existing = Array.isArray(cur[pKey]) ? cur[pKey] : [];
                // Optimistic local update so UI shows comment instantly.
                setChecks({ ...cur, [pKey]: [...existing, comment] });
                await appendCheckArrayValue(pKey, comment);

                // ── Notification fan-out ────────────────────────
                try {
                    const recipients = new Set();
                    // Task-level assignee(s) from the task definition
                    if (taskObj?.assignTo) {
                        if (Array.isArray(taskObj.assignTo)) {
                            taskObj.assignTo.forEach(n => n && recipients.add(n));
                        } else {
                            recipients.add(taskObj.assignTo);
                        }
                    }
                    // Per-task dynamic assignment (manager dragged a task
                    // to a specific person today)
                    const dynamicAssignee = checklistAssignmentsRef.current?.[taskId];
                    if (dynamicAssignee) recipients.add(dynamicAssignee);
                    // Whoever completed the task today gets the note too
                    const completedBy = cur[currentPrefix + taskId + '_by'];
                    if (completedBy) recipients.add(completedBy);
                    // Previous commenters on this task (so a back-and-forth
                    // keeps everyone in the loop)
                    for (const c of existing) {
                        if (c?.by) recipients.add(c.by);
                    }
                    recipients.delete(staffName); // never notify self
                    if (recipients.size === 0) return;

                    const rawName = taskObj?.task || taskObj?.label || 'Task';
                    const taskName = String(rawName).split('\n')[0].slice(0, 80);
                    const body = comment.text.length > 140
                        ? comment.text.slice(0, 137) + '…'
                        : comment.text;
                    for (const recipient of recipients) {
                        // Dedup docId per (task, recipient): each new
                        // comment overwrites the prior one in the bell
                        // until the recipient reads it.
                        const safeId = String(taskId).replace(/[^a-zA-Z0-9_-]/g, '_');
                        const safeName = String(recipient).replace(/[^a-zA-Z0-9_-]/g, '_');
                        await taskNotify(
                            recipient,
                            'task_comment',
                            { en: `💬 Task note: ${taskName}`, es: `💬 Nota de tarea: ${taskName}` },
                            { en: `${staffName}: ${body}`, es: `${staffName}: ${body}` },
                            null,
                            { docId: `task_comment_${safeId}_${safeName}` }
                        );
                    }
                } catch (e) {
                    console.warn('task-comment notify failed (non-fatal):', e);
                }
            };

            const removeTaskComment = async (taskId, idx) => {
                const cur = checksRef.current;
                const pKey = currentPrefix + taskId + "_comments";
                const existing = Array.isArray(cur[pKey]) ? cur[pKey] : [];
                if (idx < 0 || idx >= existing.length) return;
                const newArr = existing.filter((_, i) => i !== idx);
                // Optimistic local update.
                const newChecks = { ...cur };
                if (newArr.length > 0) newChecks[pKey] = newArr; else delete newChecks[pKey];
                setChecks(newChecks);
                // arrayRemove of the exact stored note (2026-12-12 review):
                // rewriting the whole array from this screen's copy erased a
                // note another device had just added, and a stale index
                // could delete the wrong one.
                await writeCheckPatch({ [pKey]: arrayRemove(existing[idx]) });
            };

            // ── Push notifications for tasks ──────────────────────────────
            // Same pipeline the schedule uses: writes a doc to /notifications,
            // Cloud Function dispatchNotification fires FCM to that staff's
            // tokens. resolveText() picks the right language from the staff
            // record's preferredLanguage; falls back to English.
            const taskNotifyResolve = (val, recipient) => {
                if (val == null) return '';
                if (typeof val === 'string') return val;
                if (typeof val === 'object') {
                    const lang = recipient?.preferredLanguage || 'en';
                    return val[lang] || val.en || val.es || '';
                }
                return String(val);
            };
            const taskNotify = async (forStaff, type, title, body, link = null, opts = {}) => {
                if (!forStaff) return;
                if (forStaff === staffName && !opts.allowSelf) return;
                const recipient = (staffList || []).find(s => s.name === forStaff);
                try {
                    // Routes the bell tap back to the right tab. Task-
                    // notification types all deep-link to Operations
                    // unless an explicit opts.deepLink overrides.
                    const deepLink = opts.deepLink
                        || (type === 'task_comment' || type === 'task_message' || type === 'task_completed' || type === 'task_reminder'
                            ? 'operations' : null);
                    if (opts.docId) {
                        // Idempotent path — used for time-based reminders so multiple
                        // devices firing checkDeadlines don't write duplicates. Fixed
                        // doc ID + setDoc means second writer just overwrites the first
                        // with same content (no second Cloud Function trigger).
                        await setDoc(doc(db, 'notifications', opts.docId), {
                            forStaff, type,
                            title: taskNotifyResolve(title, recipient),
                            body: taskNotifyResolve(body, recipient),
                            link,
                            ...(deepLink ? { deepLink } : {}),
                            createdAt: serverTimestamp(), read: false, createdBy: staffName,
                        });
                    } else {
                        await addDoc(collection(db, 'notifications'), {
                            forStaff, type,
                            title: taskNotifyResolve(title, recipient),
                            body: taskNotifyResolve(body, recipient),
                            link,
                            ...(deepLink ? { deepLink } : {}),
                            createdAt: serverTimestamp(), read: false, createdBy: staffName,
                        });
                    }
                } catch (e) {
                    console.warn('task notify failed (non-fatal):', e);
                }
            };

            // Send a per-task message to all assignees of `task` immediately.
            // Used by the messaging composer's "Send now" button and by the
            // on-complete delivery path inside toggleCheckItem.
            const dispatchTaskMessage = async (task, message, kind /* 'now'|'on_complete' */) => {
                if (!task || !message?.text) return;
                const assignees = assigneesOnDay(task, getBusinessDow(), getTodayKey());
                const taskName = (task.task || '').split('\n')[0];
                const titleEn = kind === 'on_complete' ? `✅ Task done: ${taskName}` : `📨 Task message: ${taskName}`;
                const titleEs = kind === 'on_complete' ? `✅ Tarea hecha: ${taskName}` : `📨 Mensaje de tarea: ${taskName}`;
                const body = (typeof message.text === 'object')
                    ? { en: message.text.en || message.text.es || '', es: message.text.es || message.text.en || '' }
                    : message.text;
                for (const name of assignees) {
                    await taskNotify(name, kind === 'on_complete' ? 'task_completed' : 'task_message',
                        { en: titleEn, es: titleEs }, body, null, { allowSelf: true });
                }
            };

            const toggleCheckItem = async (taskId, parentTask) => {
                const cur = checksRef.current;
                const pKey = currentPrefix + taskId;
                const newVal = !cur[pKey];
                const newChecks = { ...cur, [pKey]: newVal };
                const patch = { [pKey]: newVal };
                if (newVal) {
                    const now = new Date();
                    const timeStr = now.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
                    newChecks[pKey + "_by"] = staffName;
                    newChecks[pKey + "_at"] = timeStr;
                    patch[pKey + "_by"] = staffName;
                    patch[pKey + "_at"] = timeStr;
                } else {
                    delete newChecks[pKey + "_by"];
                    delete newChecks[pKey + "_at"];
                    patch[pKey + "_by"] = undefined;  // → deleteField
                    patch[pKey + "_at"] = undefined;
                }
                // Optimistic local + granular dotted-path write so concurrent
                // toggles by other users don't clobber each other.
                setChecks(newChecks);
                await writeCheckPatch(patch);
                // If checking ON and the parent task has a follow-up, check if task is now complete
                if (newVal && parentTask && parentTask.followUp && parentTask.followUp.question) {
                    const allDone = parentTask.subtasks && parentTask.subtasks.length > 0
                        ? parentTask.subtasks.every(s => (currentPrefix + s.id) === pKey ? newVal : newChecks[currentPrefix + s.id])
                        : true;
                    if (allDone) setShowFollowUpFor(parentTask.id);
                }
                // Task-completed push: if the task carries any deferred messages
                // (deliverWhen === 'on_complete'), dispatch them now to all
                // assignees. Only fires when we just turned the task ON, and
                // only when ALL subtasks are done (or no subtasks).
                if (newVal) await afterTaskCompleted(taskId, parentTask, newChecks);
            };

            // On-complete side effects (deferred task messages), shared by the
            // single-checker tap and the shared-task (per-person) path.
            const afterTaskCompleted = async (taskId, parentTask, newChecks) => {
                    const taskObj = parentTask || (() => {
                        // top-level task — find it in customTasks
                        const list = (customTasksRef.current[checklistSide] && customTasksRef.current[checklistSide][PERIOD_KEY]) || [];
                        return list.find(t => t.id === taskId);
                    })();
                    if (taskObj) {
                        const allSubDone = taskObj.subtasks && taskObj.subtasks.length > 0
                            ? taskObj.subtasks.every(s => newChecks[currentPrefix + s.id])
                            : true;
                        if (allSubDone) {
                            const queued = (taskObj.messages || []).filter(m => m.deliverWhen === 'on_complete' && !m.delivered);
                            for (const m of queued) {
                                await dispatchTaskMessage(taskObj, m, 'on_complete');
                            }
                            // Mark these messages as delivered so re-checking the
                            // task tomorrow doesn't re-fire them.
                            if (queued.length > 0) {
                                const deliveredAtIso = new Date().toISOString();
                                const markDelivered = (t) => ({
                                    ...t,
                                    messages: (t.messages || []).map(m =>
                                        m.deliverWhen === 'on_complete' && !m.delivered ? { ...m, delivered: true, deliveredAt: deliveredAtIso } : m
                                    ),
                                });
                                const preSideArr = (customTasksRef.current?.[checklistSide]?.[PERIOD_KEY]) || [];
                                const updated = JSON.parse(JSON.stringify(customTasksRef.current));
                                const list = updated[checklistSide][PERIOD_KEY] || [];
                                const tIdx = list.findIndex(t => t.id === taskObj.id);
                                if (tIdx >= 0) {
                                    list[tIdx] = markDelivered(list[tIdx]);
                                    setCustomTasks(updated);
                                    // checks were already written by writeCheckPatch in the parent
                                    // toggleCheckItem path — only this task's messages[] delivered
                                    // flags need persisting, via the per-task transaction (the old
                                    // whole-array write raced every other checklist writer).
                                    try {
                                        await mutateOpsChecklistTask(checklistLoc, checklistSide, taskObj.id, markDelivered, { fallbackSideArr: preSideArr });
                                    } catch (e) { console.error('mark task messages delivered failed:', e); }
                                }
                            }
                        }
                    }
                };

            // Save a follow-up answer
            const saveFollowUpAnswer = async (taskId, answer) => {
                const pKey = currentPrefix + taskId;
                const newChecks = { ...checksRef.current, [pKey + "_followUp"]: answer };
                setChecks(newChecks);
                setFollowUpAnswers(prev => ({ ...prev, [taskId]: answer }));
                setShowFollowUpFor(null);
                await writeCheckPatch({ [pKey + "_followUp"]: answer });
            };

            // ── Skip-with-reason ──
            // Marks a task (or sub-task item) as "skipped" rather than "done".
            // Stored as parallel keys on the same `checks` object so we don't
            // need a schema migration: pKey + "_skipped" → reason id, plus the
            // existing _by / _at fields, plus _skipNote for "other".
            // History view (and stats) can then distinguish skipped from forgotten.
            const skipTask = async (taskId, reasonId, note) => {
                const cur = checksRef.current;
                const pKey = currentPrefix + taskId;
                const now = new Date();
                const timeStr = now.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
                const newChecks = {
                    ...cur,
                    [pKey]: false,
                    [pKey + "_skipped"]: reasonId,
                    [pKey + "_by"]: staffName,
                    [pKey + "_at"]: timeStr,
                };
                const patch = {
                    [pKey]: false,
                    [pKey + "_skipped"]: reasonId,
                    [pKey + "_by"]: staffName,
                    [pKey + "_at"]: timeStr,
                };
                if (note) { newChecks[pKey + "_skipNote"] = note; patch[pKey + "_skipNote"] = note; }
                else { delete newChecks[pKey + "_skipNote"]; patch[pKey + "_skipNote"] = undefined; }
                setChecks(newChecks);
                await writeCheckPatch(patch);
            };

            const unskipTask = async (taskId) => {
                const cur = checksRef.current;
                const pKey = currentPrefix + taskId;
                const newChecks = { ...cur };
                delete newChecks[pKey + "_skipped"];
                delete newChecks[pKey + "_skipNote"];
                delete newChecks[pKey + "_by"];
                delete newChecks[pKey + "_at"];
                setChecks(newChecks);
                await writeCheckPatch({
                    [pKey + "_skipped"]: undefined,
                    [pKey + "_skipNote"]: undefined,
                    [pKey + "_by"]: undefined,
                    [pKey + "_at"]: undefined,
                });
            };

            // Quick-add — one-shot task creation from a single input.
            // Syntax: "Wipe register ; spray ; wipe ; dry"  →  task "Wipe register"
            //         with subtasks ["spray", "wipe", "dry"]. The first segment
            //         is the title, all subsequent `; foo` segments become subtasks.
            // Inherits the category from `categoryFilter` if it's not "all", else "other".
            // Stable, collision-resistant ID. Date.now() alone collides if two
            // admins click "Add" in the same millisecond, AND it's not stable
            // when subtask order changes. Append a short random suffix.
            const newTaskId = (sidePrefix) => sidePrefix + "_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
            const newSubtaskId = () => "s_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

            // Preserve existing subtask IDs when editing — only mint a new ID
            // for genuinely new subtasks. Stops "edit reorders subtasks → all
            // checks visually un-complete" from happening because the keys in
            // the `checks` map are anchored to ids, not array index.
            const reconcileSubtasks = (cleanSubs) => cleanSubs.map((s) => ({
                id: s.id || newSubtaskId(),
                task: s.task.trim(),
            }));

            // A task edit that didn't save: say so and put the screen back to
            // how it was (it used to look saved, then silently revert on the
            // next snapshot). 2026-12-12 review.
            const taskWriteFailed = (prevTasks, e, what) => {
                console.error(what + ' failed:', e);
                if (prevTasks) setCustomTasks(prevTasks);
                toast(language === 'es' ? 'No se guardó — revisa la conexión e intenta de nuevo' : "Didn't save — check the connection and try again", { kind: 'error' });
            };

            const quickAddTask = async () => {
                const text = quickAddText.trim();
                if (!text) return;
                const parts = text.split(/\s*;\s*/).filter(p => p.length > 0);
                if (parts.length === 0) return;
                const item = {
                    id: newTaskId(checklistSide),
                    task: parts[0],
                };
                const cat = categoryFilter !== "all" ? categoryFilter : "other";
                if (cat !== "other") item.category = cat;
                if (parts.length > 1) {
                    item.subtasks = parts.slice(1).map((p) => ({ id: newSubtaskId(), task: p }));
                }
                const updated = JSON.parse(JSON.stringify(customTasksRef.current));
                if (!updated[checklistSide]) updated[checklistSide] = {};
                if (!updated[checklistSide][PERIOD_KEY]) updated[checklistSide][PERIOD_KEY] = [];
                updated[checklistSide][PERIOD_KEY].push(item);
                setCustomTasks(updated);
                // Transactional append (2026-08-25 audit): reads the LIVE
                // array and appends, so a concurrent add/edit on another
                // device survives (the old whole-array write clobbered it).
                setQuickAddText("");
                try {
                    await appendOpsChecklistTask(checklistLoc, checklistSide, item);
                } catch (e) {
                    console.error('quickAddTask append failed:', e);
                    // Say so + give the text back (it used to vanish while the
                    // task silently disappeared on the next snapshot).
                    setQuickAddText(text);
                    toast(language === 'es' ? 'No se pudo agregar la tarea — revisa la conexión' : 'Could not add the task — check the connection', { kind: 'error' });
                }
            };

            const addChecklistTask = async () => {
                if (!newTask.trim()) return;
                const item = { id: newTaskId(checklistSide), task: newTask.trim() };
                if (newCategory && newCategory !== "other") item.category = newCategory;
                if (newRecurrence && newRecurrence !== "daily") item.recurrence = newRecurrence;
                if (newRequirePhoto) item.requirePhoto = true;
                if (newCompleteBy) item.completeBy = newCompleteBy;
                const newAssignArr = Array.isArray(newAssignTo) ? newAssignTo : newAssignTo ? [newAssignTo] : [];
                if (newAssignArr.length > 0) item.assignTo = newAssignArr;
                if (newFollowUp && newFollowUp.question.trim()) {
                    item.followUp = { type: newFollowUp.type, question: newFollowUp.question.trim() };
                    if (newFollowUp.type === "dropdown" && newFollowUp.options.length > 0) {
                        item.followUp.options = newFollowUp.options.filter(o => o.trim());
                    }
                }
                const cleanSubs = newSubtasks.filter(s => s.task.trim());
                if (cleanSubs.length > 0) item.subtasks = reconcileSubtasks(cleanSubs);
                const updated = JSON.parse(JSON.stringify(customTasksRef.current));
                if (!updated[checklistSide]) updated[checklistSide] = {};
                if (!updated[checklistSide][PERIOD_KEY]) updated[checklistSide][PERIOD_KEY] = [];
                updated[checklistSide][PERIOD_KEY].push(item);
                const before = customTasksRef.current;
                setCustomTasks(updated);
                // Transactional append (2026-08-25 audit) — see quickAddTask.
                try {
                    await appendOpsChecklistTask(checklistLoc, checklistSide, item);
                } catch (e) { taskWriteFailed(before, e, 'addChecklistTask'); return; }   // keep the form filled in
                setNewTask(""); setNewCategory("other"); setNewRecurrence("daily"); setNewRequirePhoto(false); setNewSubtasks([]); setNewCompleteBy(""); setNewAssignTo([]); setNewFollowUp(null); setShowAddForm(false);
            };

            const saveChecklistEdit = async (idx) => {
                if (!editTask.trim()) return;
                // 2026-08-25 audit: per-task transaction; the ID is captured at
                // call time so a concurrent reorder can't redirect the edit.
                const preSideArr = (customTasksRef.current?.[checklistSide]?.[PERIOD_KEY]) || [];
                const liveTaskId = preSideArr[idx]?.id;
                if (!liveTaskId) return; // guard: a remote snapshot may have removed this task while the inline editor was open (correctness audit P3)
                // Mint/reconcile subtask ids ONCE, outside the mutate fn — the
                // transaction can retry, and the optimistic row below must end
                // up with the SAME ids the server commits (check keys anchor
                // to subtask ids).
                const cleanSubs = editSubtasks.filter(s => s.task.trim());
                const nextSubs = cleanSubs.length > 0 ? reconcileSubtasks(cleanSubs) : null;
                const assignArr = Array.isArray(editAssignTo) ? editAssignTo : editAssignTo ? [editAssignTo] : [];
                // MERGE: spread the LIVE task first and overwrite only the
                // editor-owned fields (with explicit deletes where the editor
                // cleared one) — a plain replacement would still clobber
                // concurrent non-editor changes on the same task (queued
                // messages[], delivered flags).
                const applyEdit = (taskObj) => {
                    const item = { ...taskObj };
                    item.task = editTask.trim();
                    if (editCategory && editCategory !== "other") { item.category = editCategory; } else { delete item.category; }
                    if (editRecurrence && editRecurrence !== "daily") { item.recurrence = editRecurrence; } else { delete item.recurrence; }
                    // Planner-authored custom sets ride along only with their own id.
                    if (item.recurrence !== 'days') delete item.recurDays;
                    if (item.recurrence !== 'dates') delete item.recurDates;
                    item.requirePhoto = editRequirePhoto;
                    if (editCompleteBy) { item.completeBy = editCompleteBy; } else { delete item.completeBy; }
                    if (assignArr.length > 0) { item.assignTo = assignArr; } else { delete item.assignTo; }
                    // Per-person day schedules only make sense for current assignees.
                    pruneAssignDaysFor(item, assignArr);
                    if (editFollowUp && editFollowUp.question.trim()) {
                        item.followUp = { type: editFollowUp.type, question: editFollowUp.question.trim() };
                        if (editFollowUp.type === "dropdown" && editFollowUp.options.length > 0) {
                            item.followUp.options = editFollowUp.options.filter(o => o.trim());
                        }
                    } else { delete item.followUp; }
                    if (nextSubs) { item.subtasks = nextSubs; } else { delete item.subtasks; }
                    return item;
                };
                const updated = JSON.parse(JSON.stringify(customTasksRef.current));
                const item = updated[checklistSide][PERIOD_KEY][idx];
                if (!item) return;
                updated[checklistSide][PERIOD_KEY][idx] = applyEdit(item);
                const before = customTasksRef.current;
                setCustomTasks(updated);
                try {
                    await mutateOpsChecklistTask(checklistLoc, checklistSide, liveTaskId, applyEdit, { fallbackSideArr: preSideArr });
                } catch (e) { taskWriteFailed(before, e, 'saveChecklistEdit'); return; }   // keep the editor open with their text
                setEditingIdx(null); setEditTask(""); setEditCategory("other"); setEditRecurrence("daily"); setEditRequirePhoto(false); setEditSubtasks([]); setEditCompleteBy(""); setEditAssignTo([]); setEditFollowUp(null);
            };

            // Photo capture and upload
            const handlePhotoCapture = async (e, taskId) => {
                let file = e.target.files?.[0];
                // Reset the input so the same file can be reselected after a failed upload.
                if (e.target) e.target.value = "";
                if (!file) return;
                // 2026-09-01 camera-crash sweep: downscale before upload
                // (receipts/health recipe) — a proof photo doesn't need
                // 48MP, and the scaled ~300KB JPEG uploads in the fragile
                // post-camera window instead of crawling. Also un-bricks
                // iPhones whose full-res shots exceeded the old 10MB gate.
                try {
                    file = await fileToScaledBlob(file, 2000, 0.85);
                } catch {
                    // Non-decodable — keep the original behind the
                    // 2026-05-30 gate (storage rule caps at 10 MB; a 50MB
                    // upload would spin for minutes on cellular first).
                    if (file.size > 10 * 1024 * 1024) {
                        toast(language === 'es'
                            ? 'La foto es muy grande (máx 10 MB)'
                            : 'Photo is too large (max 10 MB)',
                            { kind: 'error' });
                        return;
                    }
                }
                // Re-entry guard: a rapid second tap (mobile Safari double-fire) must not start a parallel upload.
                // FIX (2026-05-14): ref instead of state — see comment on photoUploadInProgressRef.
                if (photoUploadInProgressRef.current) return;
                photoUploadInProgressRef.current = true;
                setCapturingPhoto(taskId);
                const todayKey = getTodayKey();
                const photoRef = ref(storage, "checklist-photos/" + todayKey + "/" + taskId + "_" + Date.now() + ".jpg");
                let uploaded = false;
                try {
                    await uploadBytes(photoRef, file);
                    uploaded = true;
                    const url = await getDownloadURL(photoRef);
                    const pKey = currentPrefix + taskId;
                    const photoTime = new Date().toISOString();
                    // Optimistic local + granular dotted-path write.
                    setChecks({
                        ...checksRef.current,
                        [pKey + "_photo"]: url,
                        [pKey + "_photoTime"]: photoTime,
                    });
                    await writeCheckPatch({
                        [pKey + "_photo"]: url,
                        [pKey + "_photoTime"]: photoTime,
                    });
                } catch (err) {
                    console.error("Error uploading photo:", err);
                    // 2026-05-30 audit — surface to staff. Photo uploads
                    // are the highest-stakes silent failure: the staffer
                    // already took the photo, tapped Upload, and would
                    // walk away assuming it was attached. Now they know.
                    toast(language === 'es'
                        ? '⚠ No se pudo subir la foto. Intenta de nuevo.'
                        : '⚠ Could not upload the photo. Please try again.',
                        { kind: 'error' });
                    // If we successfully uploaded the file but the Firestore
                    // write failed, the storage object is orphaned (no DB
                    // reference). Delete it so we don't accumulate dead bytes.
                    if (uploaded) {
                        try { await deleteObject(photoRef); }
                        catch (cleanupErr) { console.warn("Photo orphan cleanup failed:", cleanupErr); }
                    }
                    // 2026-05-30 audit fix — removed second toast call here
                    // (was "Error al subir foto" / "Error uploading photo"),
                    // duplicate of the bilingual toast already fired above.
                }
                setCapturingPhoto(null);
                photoUploadInProgressRef.current = false;
            };

            // Reorder a task within its period array. fromIdx / toIdx are
            // both indices into the ORIGINAL customTasks[side][period] array
            // (i.e. `_origIdx` values from the rendered list). Swaps them
            // and persists. Used by the up/down arrow buttons that show on
            // each task card in edit mode — even though tasks have times,
            // Andrew wants control over the visual order for setup/grouping.
            const moveChecklistTask = async (fromIdx, toIdx) => {
                const tasks = customTasksRef.current;
                if (!tasks?.[checklistSide]?.[PERIOD_KEY]) return;
                const updated = JSON.parse(JSON.stringify(tasks));
                const arr = updated[checklistSide][PERIOD_KEY];
                if (fromIdx < 0 || toIdx < 0 || fromIdx >= arr.length || toIdx >= arr.length) return;
                // 2026-08-25 audit: capture BOTH task ids at tap time and swap
                // them by id inside a transaction — the old whole-array write
                // clobbered every concurrent edit elsewhere in the list.
                const idA = arr[fromIdx]?.id;
                const idB = arr[toIdx]?.id;
                if (!idA || !idB || idA === idB) return;
                [arr[fromIdx], arr[toIdx]] = [arr[toIdx], arr[fromIdx]];
                const before = customTasksRef.current;
                setCustomTasks(updated);
                try {
                    await swapOpsChecklistTasks(checklistLoc, idA, idB);
                } catch (e) { taskWriteFailed(before, e, 'moveChecklistTask'); }
            };

            // Andrew 2026-05-21: "the arrow button when pressed the
            // task moves up and not in range of the mouse arrow. make
            // it so when uparrow is clicked it the whole list moves
            // down and the item and where the mouse click is in the
            // same spot". Wraps moveChecklistTask: captures the moved
            // task's screen-Y before the swap, then after React
            // commits the new DOM, scrolls the window by the delta so
            // the task ends up at the same screen position. Net
            // result: rapid up-arrow clicks all land on the same
            // button without the user chasing it up the page.
            const moveChecklistTaskWithScroll = (fromIdx, toIdx, taskId) => {
                if (typeof document === 'undefined') {
                    moveChecklistTask(fromIdx, toIdx);
                    return;
                }
                const card = document.querySelector(`[data-task-id="${CSS.escape(taskId)}"]`);
                const beforeTop = card ? card.getBoundingClientRect().top : null;
                moveChecklistTask(fromIdx, toIdx);
                if (beforeTop == null) return;
                // Two rAFs: first to wait for React commit, second to
                // wait for the browser to lay out post-commit. After
                // that, getBoundingClientRect reflects the new
                // position.
                requestAnimationFrame(() => {
                    requestAnimationFrame(() => {
                        const after = document.querySelector(`[data-task-id="${CSS.escape(taskId)}"]`);
                        if (!after) return;
                        const afterTop = after.getBoundingClientRect().top;
                        const delta = afterTop - beforeTop;
                        // Skip if the move happened in a scroll
                        // container we can't predict, or if the delta
                        // is essentially zero (item didn't visibly move
                        // — happens at the list edges).
                        if (Math.abs(delta) < 1) return;
                        // Scroll the WINDOW by the delta. If the task
                        // moved up (afterTop < beforeTop), delta is
                        // negative, scrollBy with negative scrolls UP,
                        // which moves content DOWN on screen — exactly
                        // what we need to bring the task back to the
                        // cursor's original Y.
                        window.scrollBy({ top: delta, behavior: 'auto' });
                    });
                });
            };

            const deleteChecklistTask = async (idx) => {
                const tasks = customTasksRef.current;
                const removed = tasks?.[checklistSide]?.[PERIOD_KEY]?.[idx];
                // 2026-07-27 audit: this was the only destructive tap in the
                // Tasks area with NO confirm — and it permanently deletes the
                // task's photos too. The 🗑 sits right under the ▼ reorder
                // arrow, so a mis-tap was one pixel away.
                if (removed && !window.confirm(language === "es"
                    ? `¿Eliminar "${(removed.task || '').split('\n')[0]}" y sus fotos?`
                    : `Delete "${(removed.task || '').split('\n')[0]}" and its photos?`)) return;
                const updated = JSON.parse(JSON.stringify(tasks));
                updated[checklistSide][PERIOD_KEY].splice(idx, 1);
                setCustomTasks(updated);

                // Also strip orphaned check entries (and any subtask entries +
                // photo metadata + comments). Otherwise the manager dashboard
                // keeps counting completions for deleted tasks, and storage
                // photos linger.
                if (removed) {
                    const orphanIds = new Set();
                    orphanIds.add(removed.id);
                    if (Array.isArray(removed.subtasks)) {
                        for (const s of removed.subtasks) orphanIds.add(s.id);
                    }
                    const cur = checksRef.current;
                    const newChecks = { ...cur };
                    const photoKeysToDelete = [];
                    // 2026-05-24 audit fix: track deletions for atomic
                    // dot-path removal instead of overwriting the whole
                    // checks map (which would clobber any concurrent
                    // check-mark a cook is making elsewhere).
                    const checkDeletions = {};
                    for (const key of Object.keys(cur)) {
                        // Match `${currentPrefix}${taskId}` and any `_by`/`_at`/`_photo`/etc. variants.
                        for (const tid of orphanIds) {
                            if (key === currentPrefix + tid || key.startsWith(currentPrefix + tid + "_")) {
                                if (key.endsWith("_photo")) photoKeysToDelete.push(cur[key]);
                                delete newChecks[key];
                                checkDeletions[key] = undefined;   // writeCheckPatch → deleteField()
                                break;
                            }
                        }
                    }
                    setChecks(newChecks);
                    // Clean up Firebase Storage photo objects too.
                    for (const url of photoKeysToDelete) {
                        try {
                            const photoRef = ref(storage, url);
                            await deleteObject(photoRef);
                        } catch (e) {
                            // URL might be expired or the storage rule denies; log & continue.
                            console.warn("Photo cleanup failed for", url, e);
                        }
                    }
                    if (Object.keys(checkDeletions).length > 0) {
                        await writeCheckPatch(checkDeletions);
                    }
                    // 2026-08-25 audit: per-task transactional delete (mutateFn
                    // → null removes the task from the LIVE array) instead of
                    // the whole-array write, which raced every other writer.
                    // The check-key cleanup above already dual-wrote live +
                    // history via writeCheckPatch's dotted deleteField paths.
                    try {
                        await mutateOpsChecklistTask(checklistLoc, checklistSide, removed.id, () => null, {
                            // Pre-splice local array — the create-branch seed
                            // must still contain the task being deleted.
                            fallbackSideArr: tasks?.[checklistSide]?.[PERIOD_KEY],
                        });
                    } catch (e) { taskWriteFailed(tasks, e, 'deleteChecklistTask'); }
                }
                // No `removed` (index raced out of range): the optimistic
                // splice was a no-op and there is nothing to delete server-
                // side — the old whole-array write here was an effective no-op.
            };

            const resetAllChecklists = async () => {
                if (!confirm(language === "es" ? "¿Guardar y reiniciar todas las tareas?" : "Save & reset all checklists?")) return;
                const todayKey = getTodayKey();
                const now = new Date().toISOString();
                try {
                    await setDoc(doc(db, "checklistHistory_" + checklistLoc, todayKey + "_saved"), {
                        checks: cleanForFirestore(checksRef.current), customTasks: cleanForFirestore(customTasksRef.current), assignments: cleanForFirestore(checklistAssignments), lists: cleanForFirestore(checklistListsRef.current), date: now, savedBy: staffName
                    });
                } catch (err) { console.error("Error saving history:", err); }
                setChecks({});
                // 2026-05-24 audit fix: was using saveChecklistState({}, customTasksRef.current)
                // which clobbered ALL 4 top-level fields. Reset only needs to
                // wipe `checks` — leave customTasks / assignments / lists intact.
                await writeChecklistPatch({ checks: {} });
            };

            // The history row for a Save & Reset — built from the counts it is
            // given (the LIVE doc's, inside the transaction below).
            const buildInventoryHistoryDoc = (counts, metaMap, vendorMap, items, now) => {
                // Only save items that have a count > 0 (shopping cart style)
                const cleanCounts = {};
                Object.entries(counts || {}).forEach(([k, v]) => { if (v && v > 0) cleanCounts[k] = v; });
                // Filter categories to only include items with counts
                const filteredItems = items.map(cat => ({
                    category: cat.category || cat.name || "",
                    items: cat.items.filter(i => cleanCounts[i.id]).map(i => ({ id: i.id, name: i.name, nameEs: i.nameEs || "", vendor: i.vendor || i.supplier || "", supplier: i.vendor || i.supplier || "", orderDay: i.orderDay || "", pack: i.pack || "", price: i.price || null }))
                })).filter(cat => cat.items.length > 0);
                const cleanMeta = {};
                Object.entries(metaMap || {}).forEach(([k, v]) => { if (cleanCounts[k]) cleanMeta[k] = v; });
                // 2026-07-22 (audit B1): vendor-only counts are archived too —
                // Save & Reset wipes them right after.
                const cleanVendor = {};
                Object.entries(vendorMap || {}).forEach(([k, v]) => { if (v && v > 0) cleanVendor[k] = v; });
                return {
                    counts: cleanCounts,
                    items: filteredItems,
                    countMeta: cleanMeta,
                    vendorCounts: cleanVendor,
                    date: now.toISOString(),
                    listName: "",
                    ordered: {}
                };
            };

            // updateInventoryCount(itemId, newCount, delta?)
            //
            // newCount: the post-update absolute value (used by the
            //   text-input onChange — typing "24" jumps the count to
            //   24 outright). Ignored when `delta` is ±1.
            // delta: optional. If +1 / -1 is passed, we write via
            //   FieldValue.increment so two simultaneous +1 taps from
            //   different devices BOTH land (AUDIT OPS-004 fix), AND
            //   we compute the next local count from the latest state
            //   via a functional setInventory — see race-fix below.
            //
            // Race-fix history:
            //
            // 2026-05-17 — every call wrote `counts.${itemId} = newCount`
            // as an absolute value. If two staff +1'd the same item
            // between snapshot ticks, both read prev=5 from local state,
            // both wrote 6 → one +1 lost. Fixed with FieldValue.increment.
            //
            // 2026-05-22 — Andrew: "glitchy adding items to the cart,
            // sometimes its slower." Same-device rapid-tap race that the
            // 5-17 increment fix didn't cover. The +/- buttons compute
            // `count` from render-time closure (`const count = inventory
            // [item.id] || 0`) and pass `count + 1` in. If the user
            // tapped + twice before React committed the next render,
            // BOTH click handlers saw the same `count` and called
            // updateInventoryCount with the same `newCount`. Inside,
            // `const prevCount = inventory[itemId]` ALSO read stale
            // closure state, and `setInventory({ ...inventory, [id]:
            // count })` spread stale state with an absolute value. So
            // local stayed at 1 across two fast taps while Firestore
            // (correctly, via increment) ticked to 2. The snapshot
            // listener then jumped local from 1 → 2 a beat late =
            // visible "glitch."
            //
            // Fix: use functional setInventory + setInvCountMeta so the
            // setter callback gets the LATEST committed state, then
            // recompute next from prev when a delta is supplied. The
            // absolute-set path (text input) is unaffected. Also
            // fire-and-forget the audit doc write so rapid taps don't
            // pile up awaiting two writes per click (audit is best-
            // effort by design — the comment below already noted that).
            // Push notification fan-out when an item crosses its
            // low-stock threshold. Andrew 2026-05-23 audit follow-up.
            // Argument shape mirrors the call site: { itemId,
            // prevCount, nextCount, delta }. We resolve the item's
            // `min` field from customInventory (the same source of
            // truth the per-item indicator reads), then check the
            // SPECIFIC crossing condition:
            //
            //   prevCount > min && nextCount <= min && nextCount > 0
            //
            // The `> 0` clause excludes "ran out completely" because
            // the 86 board flow already handles that path. We focus
            // on the "we're getting low — order more" case.
            //
            // Recipients: managers of this location + admins. Same
            // fan-out pattern as the up-for-grabs broadcast — one
            // /notifications doc per recipient, dispatchNotification
            // CF handles FCM delivery.
            const notifyLowStockIfCrossed = async ({ itemId, prevCount, nextCount, delta }) => {
                if (!itemId) return;
                if (!(delta < 0)) return;            // only on decrements
                if (nextCount <= 0) return;          // out, not low — different alert class
                // Find the item to read its min + display name.
                let item = null;
                for (const cat of customInventory || []) {
                    const f = (cat.items || []).find(it => it.id === itemId);
                    if (f) { item = f; break; }
                }
                if (!item) return;
                const min = Number(item.min);
                if (!Number.isFinite(min) || min <= 0) return;
                if (!(prevCount > min && nextCount <= min)) return;
                // Eligible recipients — admins (ID 40/41) + managers
                // at this location. Skip the staffer who triggered
                // the save so they don't get pinged about their own
                // count change.
                const targets = (staffList || []).filter(s => {
                    if (!s?.name) return false;
                    if (s.name === staffName) return false;
                    if (isAdminId(s.id)) return true;
                    if (s.role && /manager/i.test(s.role)) {
                        return !s.location || s.location === storeLocation || s.location === 'both';
                    }
                    return false;
                });
                if (targets.length === 0) return;
                const itemName = item.name || item.nameEn || itemId;
                const locLabel = storeLocation === 'maryland' ? 'MD Heights' : 'Webster';
                for (const t of targets) {
                    try {
                        await addDoc(collection(db, 'notifications'), {
                            forStaff: t.name,
                            type: 'inventory_low_stock',
                            title: {
                                en: `📉 ${itemName} is low (${nextCount} left, min ${min})`,
                                es: `📉 ${itemName} bajo (quedan ${nextCount}, mín ${min})`,
                            },
                            body: {
                                en: `${locLabel} inventory — time to add to the next order.`,
                                es: `Inventario ${locLabel} — agrega al próximo pedido.`,
                            },
                            createdAt: serverTimestamp(),
                            read: false,
                            location: storeLocation,
                            itemId,
                            itemName,
                            nextCount,
                            min,
                        });
                    } catch (e) {
                        console.warn('low-stock notify failed for', t.name, e);
                    }
                }
            };

            const updateInventoryCount = async (itemId, newCount, delta = null) => {
                // + is an increment. − and typed entry write absolutes from the number
                // on screen, which on a saved copy may be old (Release B).
                if (sheetBlocks(delta === 1 ? 'canPlus' : 'canSetCount')) return;
                if (inventorySavingRef.current) {
                    toast(language === 'es' ? 'Guardando el inventario… un momento' : 'Saving the inventory… one moment');
                    return;
                }
                if (delta === 1 && sheetStateRef.current !== 'live' && getReliabilityFlag('placeRestore')) copyTapIdsRef.current.add(itemId);
                // 2026-07-22 (audit M16): in 'both' admin mode there is no real
                // inventory doc — writes went to phantom ops/inventory_both that
                // NEITHER store reads, so the admin's counts silently vanished.
                // Block the write and tell them to pick a store.
                if (storeLocation === 'both') {
                    toast(language === 'es'
                        ? 'Elige Webster o Maryland (arriba) para contar inventario'
                        : 'Pick Webster or Maryland (top toggle) to count inventory', { kind: 'error' });
                    return;
                }
                const count = parseInt(newCount) || 0;
                const isDelta = delta === 1 || delta === -1;
                const now = new Date();
                const timeStr = now.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
                const nowIso = now.toISOString();

                // Per-item sync indicator — Andrew 2026-05-23 audit
                // follow-up. Counts were optimistic-updated locally but
                // the Firestore round-trip was invisible to the user, so
                // a save that silently failed left them looking at a
                // wrong count thinking it was saved. Now: flip the item
                // to "saving" the moment a tap fires, "saved" on
                // success, "error" on failure. The badge in the
                // inventory grid reads this map and shows a tiny dot.
                // Auto-clears the "saved" state 2s later so the grid
                // doesn't stay decorated forever.
                // (2026-07-27 audit O5: the 'saving' flip moved BELOW the
                // decrement-at-zero skip guard — see note there.)

                // ── prev/next come from the REF, not the setState updater ──
                // (2026-08-25 audit P1.) The old code assigned prevCount /
                // nextCount / skipped INSIDE the setInventory functional
                // updater and assumed they were "populated synchronously".
                // React 18 defers functional updaters while other updates are
                // pending — the 2026-08-01 crab-meat tally bug (comment below)
                // was production proof — so every consumer downstream could
                // read prevCount=0: low-stock pushes silently skipped (delta
                // computed from 0) and audit rows recorded previous:0.
                // inventoryRef is the last COMMITTED state (synced by the
                // useEffect([inventory]) beside its declaration), advanced
                // synchronously below so rapid taps in one commit window see
                // each other.
                const prevCount = Number(inventoryRef.current?.[itemId]) || 0;
                const nextCount = isDelta ? prevCount + delta : count;
                // Decrement guard: a "−" tap on a 0-count item is a no-op.
                // Checked BEFORE the ref is advanced so a skip never moves it.
                const skipped = delta === -1 && prevCount <= 0;
                if (skipped) return;
                // Advance the ref synchronously IN THE HANDLER — never inside
                // the updater (updaters must stay pure; StrictMode double-
                // invokes them). Committed state stays authoritative: the
                // functional updater below recomputes from its own prev with
                // the same clamp, and the useEffect([inventory]) re-syncs the
                // ref on every commit (snapshot reconciles + clear paths
                // included), so any drift self-heals.
                inventoryRef.current = { ...inventoryRef.current, [itemId]: nextCount };
                if (invShowOnlyCounted || invShowOnlyLow || invPersonFilter) {
                    setInvKeepIds(prev => (prev.has(itemId) ? prev : new Set(prev).add(itemId)));
                }
                setInventory(prev => {
                    const p = prev[itemId] || 0;
                    if (delta === -1 && p <= 0) return prev;
                    return { ...prev, [itemId]: isDelta ? p + delta : count };
                });

                // 2026-07-27 (audit O5) — set 'saving' only AFTER the skip
                // guard. It used to fire before it, so a "−" tap on a 0-count
                // item returned early and left a permanent amber "Saving…"
                // badge no write would ever clear.
                setInventorySyncStatus(prev => ({ ...prev, [itemId]: 'saving' }));

                // Remember the value we're about to write so a stale snapshot can't
                // visibly undo it before the server confirms (see pendingCountsRef).
                // +1 is written via atomic increment → 'inc' (release when server >=);
                // text entry and −1 are written as a clamped absolute → 'abs' (exact).
                pendingCountsRef.current[itemId] = {
                    expected: nextCount,
                    ts: Date.now(),
                    mode: !isDelta ? 'abs' : delta > 0 ? 'inc' : 'dec',
                };

                // ── Contribution accounting inputs ────────────────────────
                // Historical note (Andrew 2026-08-01): these used to be a
                // SEPARATE ref-derived pair (contribPrev/contribNext) because
                // prevCount/nextCount came from the deferred setState updater
                // and read 0 mid-burst — crab meat sat at a count of 1 while
                // his personal tally climbed to 4, one per tap in either
                // direction. prevCount/nextCount are now ref-derived
                // themselves (captured above, BEFORE the ref advance), so the
                // contribution math simply reuses them — contributionWrites
                // (src/data/inventoryStamp.js) needs their difference plus
                // the pre-tap value for the legacy seed, which they satisfy.

                setInvCountMeta(prev => {
                    if (nextCount === 0) {
                        const next = { ...prev };
                        delete next[itemId];
                        return next;
                    }
                    // atISO (2026-07-31) rides alongside the human `at` string so
                    // the stamp can carry a real date rather than a bare time —
                    // carts build across days. See src/data/inventoryStamp.js.
                    //
                    // Mirror the SAME per-person accumulation the Firestore
                    // write does below, so the row updates on the spot instead
                    // of waiting a round-trip. The snapshot overwrites this
                    // with the server's authoritative tally moments later.
                    const priorMeta = prev[itemId] || {};
                    const priorWho = priorMeta.who || {};
                    const nextWho = { ...priorWho };
                    for (const w of contributionWrites(priorMeta, {
                        staffName, prevCount, nextCount, nowIso,
                    })) {
                        const priorQty = Number(priorWho[w.key]?.q) || 0;
                        nextWho[w.key] = {
                            n: w.name,
                            q: w.delta != null ? priorQty + w.delta : w.absolute,
                            ...(w.iso ? { t: w.iso } : {}),
                            ...(w.atText ? { at: w.atText } : {}),
                        };
                    }
                    return {
                        ...prev,
                        [itemId]: { by: staffName, at: timeStr, atISO: nowIso, who: nextWho },
                    };
                });

                // Coalesced write (2026-09-09, Andrew: "it keeps reconnecting
                // and reloading the page"): the audit row + the ops-doc patch
                // for this item are batched by tapCoalescerRef — ONE Firestore
                // write per burst window instead of two per tap (see
                // inventoryTapCoalescer.js for why that matters to the stuck-
                // write watchdog). Everything above — optimistic state, the
                // pending hold, meta, the 'saving' dot — is unchanged, per tap.
                tapCoalescerRef.current.tap(itemId, {
                    prevCount, nextCount,
                    kind: !isDelta ? 'abs' : delta > 0 ? 'inc' : 'dec',
                    priorMeta: invCountMetaRef.current[itemId],
                    ctx: { loc: storeLocation, staffName },
                });
            };

            // The flush behind the coalescer — assigned EVERY render so it closes
            // over current state; the coalescer always calls the latest one.
            // Writes one batch: the audit row + the ops-doc patch. `ctx` is the
            // store/staff captured when the window OPENED, so a flush that lands
            // after a Webster→Maryland switch still hits the original doc.
            flushWriteRef.current = async (itemId, { prevCount, nextCount, tapDelta, mode, priorMeta, ctx }) => {
                // tapDelta = this device's own signed taps in the window. The
                // 'inc' write and the personal tally use IT — never
                // nextCount − prevCount, which another device's snapshot can
                // shift mid-window (review 2026-09-09: over-count).
                const ownDelta = Number.isFinite(tapDelta) ? tapDelta : (nextCount - prevCount);
                const loc = ctx?.loc || storeLocation;
                const who = ctx?.staffName || staffName;
                if (!loc || loc === 'both') return;
                const now = new Date();
                const timeStr = now.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
                const nowIso = now.toISOString();
                // The pending hold follows the WINDOW: latest value, and 'abs'
                // once any −/typed tap occurred (increment() has no floor, so
                // the write is a clamped absolute in that case).
                // A saved count below 0 is repaired with an exact write (see negCountsRef).
                if (mode === 'inc' && negCountsRef.current.has(itemId)) mode = 'abs';
                if (pendingCountsRef.current[itemId]) {
                    pendingCountsRef.current[itemId] = { expected: nextCount, ts: Date.now(), mode: (mode === 'inc' && ownDelta < 0) ? 'dec' : mode };
                }
                const ref = doc(db, "ops", "inventory_" + loc);
                // Targeted update via dotted paths so concurrent edits on other
                // items aren't clobbered. 'inc' = atomic increment of the window's
                // delta so two devices adding both land; 'abs' = clamped absolute.
                const update = {
                    [`counts.${itemId}`]: mode === 'inc' ? increment(ownDelta) : Math.max(0, nextCount),
                    date: nowIso,
                };
                // Count meta. Zeroing an item clears the whole record — Firestore
                // forbids deleting a field AND writing its children in one update.
                if (nextCount === 0) {
                    update[`countMeta.${itemId}`] = deleteField();
                } else {
                    update[`countMeta.${itemId}.by`] = who;
                    update[`countMeta.${itemId}.at`] = timeStr;
                    update[`countMeta.${itemId}.atISO`] = nowIso;
                    // Per-person tally (Andrew 2026-07-31) — contributionWrites
                    // diffs against the meta as of the window start; slug keys,
                    // never raw names (a dotted name would shatter the map).
                    for (const w of contributionWrites(priorMeta, { staffName: who, prevCount, nextCount: prevCount + ownDelta, nowIso })) {
                        update[`countMeta.${itemId}.who.${w.key}.n`] = w.name;
                        update[`countMeta.${itemId}.who.${w.key}.q`] = w.delta != null ? increment(w.delta) : w.absolute;
                        if (w.iso) update[`countMeta.${itemId}.who.${w.key}.t`] = w.iso;
                        if (w.atText) update[`countMeta.${itemId}.who.${w.key}.at`] = w.atText;
                    }
                }
                // Item ids are shared across stores: a save that lands after a
                // Webster→Maryland switch must not paint "Saved"/"Save failed" on
                // the Maryland row (or alert under the wrong store). 2026-12-12.
                const stillHere = () => storeNowRef.current === loc;
                const markSaved = () => {
                    if (!stillHere()) return;
                    setInventorySyncStatus(prev => ({ ...prev, [itemId]: 'saved' }));
                    setTimeout(() => {
                        setInventorySyncStatus(prev => {
                            if (prev[itemId] !== 'saved') return prev;
                            const next = { ...prev };
                            delete next[itemId];
                            return next;
                        });
                    }, 2000);
                };
                // Audit trail — one immutable row per burst (was per tap).
                // Andrew's use case ("why weren't eggs ordered") still holds:
                // previous → next per person per window.
                const f = invLookup[itemId];
                const auditRow = (ownDelta !== 0 || prevCount !== nextCount) ? {
                    itemId,
                    itemName: (f && (f.nameEn || f.name)) || itemId,
                    previous: prevCount,
                    next: nextCount,
                    delta: nextCount - prevCount,   // what the sheet showed (panel renders prev → next (delta))
                    ownDelta,                       // this device's own taps in the window
                    byStaff: who,
                    at: serverTimestamp(),
                    atLocal: timeStr,
                    dateKey: nowIso.slice(0, 10),
                } : null;
                try {
                    const batch = writeBatch(db);
                    if (auditRow) batch.set(doc(collection(db, 'inventory_audits_' + loc)), auditRow);
                    batch.update(ref, update);
                    await watchdogWrite(batch.commit(), undefined, { label: 'inv-tap' });
                    markSaved();
                    // Low-stock threshold-cross push (negative direction only;
                    // fire-and-forget).
                    if (stillHere()) notifyLowStockIfCrossed({ itemId, prevCount, nextCount, delta: nextCount - prevCount }).catch(() => {});
                } catch (err) {
                    if (err?.code === "not-found") {
                        // Doc may not exist yet on first write to a fresh location —
                        // seed it from the ref mirrors (they already carry this tap).
                        try {
                            // Seed ONLY this item: other items' still-open tap
                            // windows will land their own increment() next (a
                            // full-map seed would pre-apply them → double count).
                            await setDoc(ref, {
                                counts: { [itemId]: Math.max(0, nextCount) },
                                countMeta: invCountMetaRef.current[itemId] ? { [itemId]: invCountMetaRef.current[itemId] } : {},
                                customInventory,
                                date: new Date().toISOString(),
                            }, { merge: true }); // two items seeding at once must not overwrite each other
                            markSaved();
                            // The batch was atomic, so its audit row died with the
                            // not-found — re-issue it (fire-and-forget) so a fresh
                            // location's first tap is still in "Recent changes".
                            if (auditRow) setDoc(doc(collection(db, 'inventory_audits_' + loc)), auditRow).catch(() => {});
                        } catch (e) {
                            console.error("Error creating inventory:", e);
                            if (stillHere()) setInventorySyncStatus(prev => ({ ...prev, [itemId]: 'error' }));
                        }
                    } else {
                        console.error("Error updating inventory:", err);
                        // Sticky error state — visible until a successful retry.
                        if (stillHere()) setInventorySyncStatus(prev => ({ ...prev, [itemId]: 'error' }));
                    }
                }
            };

            // Stable-identity wrapper for the inventory rows. updateInventoryCount
            // is recreated every Operations render (it closes over staffName /
            // storeLocation / customInventory), which silently defeated the
            // React.memo on the ~250 LocationItemRow rows — every count tap
            // re-rendered ALL rows. A ref holds the latest fn; this wrapper's
            // identity never changes, so memo'd rows only re-render when THEIR
            // own props change. Behavior is identical (it calls the latest
            // closure). Audit 2026-06-09.
            const updateInventoryCountRef = useRef(null);
            updateInventoryCountRef.current = updateInventoryCount;
            const stableUpdateInventoryCount = useCallback((itemId, newCount, delta = null) => {
                return updateInventoryCountRef.current?.(itemId, newCount, delta);
            }, []);

            // Load + recompute the "last ordered per item" summary from
            // the inventoryHistory collection. Walks every snapshot
            // newest-first; for each itemId records the FIRST non-zero
            // count it sees (i.e. the most recent date that item was
            // entered with qty > 0). Capped at the most recent 30
            // snapshots for performance — same window InventoryHistory.jsx
            // uses for its date picker.
            //
            // Called on mount + after every saveInventorySnapshot so a
            // fresh save updates the per-item badge right away.
            const reloadLastEnteredByItem = useCallback(async () => {
                if (!storeLocation) return;
                try {
                    // Perf-fix 2026-05-22: query-side limit + orderBy so we
                    // only download the 30 most-recent snapshots, not the
                    // entire history collection. Originally used
                    // orderBy('__name__', 'desc') but Firestore auto-indexes
                    // __name__ ASCENDING only — desc requires a manual
                    // composite index. Andrew hit the missing-index error on
                    // 2026-05-23 in RecentOrdersBar (same pattern). Swapping
                    // to orderBy('date', 'desc'): single-field indexes
                    // auto-create both directions, no manual setup. The
                    // `date` field is set as an ISO string on every save
                    // (see saveInventorySnapshot) and sorts lexicographically
                    // the same as chronologically.
                    const colRef = collection(db, "inventoryHistory_" + storeLocation);
                    const histQ = query(colRef, orderBy('date', 'desc'), limit(30));
                    let snap = await getDocs(histQ);
                    // Empty-from-cache lie (2026-08-12) — same guard as
                    // RecentOrdersBar: an empty cached answer would silently
                    // wipe every "Last ordered" badge + order suggestion.
                    if (snap.metadata.fromCache && snap.empty) {
                        snap = await getDocsFromServer(histQ);
                    }
                    const slice = snap.docs.map(d => ({ id: d.id, ...d.data() }));
                    const summary = {};
                    const vendorImports = {};
                    // Per-item rolling history of non-zero qtys for
                    // the smart-order average. We collect up to 6
                    // most-recent data points per item (walking
                    // newest-first via the limit(30) snapshot scan),
                    // then average them in the post-loop pass below.
                    const qtyHistory = {};
                    const SUGGEST_SAMPLE_SIZE = 6;
                    for (const d of slice) {
                        const counts = d.counts || {};
                        const iso = d.date || (d.id ? d.id.slice(0, 10) : null);
                        const dt = iso ? new Date(iso) : null;
                        const dateLabel = (dt && !isNaN(dt))
                            ? dt.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: '2-digit' })
                            : (d.id || '');
                        for (const [itemId, qty] of Object.entries(counts)) {
                            const n = Number(qty);
                            if (n > 0) {
                                if (!summary[itemId]) {
                                    summary[itemId] = { date: dateLabel, qty: n, dateIso: iso };
                                }
                                // Append to the rolling sample, cap
                                // at SUGGEST_SAMPLE_SIZE. We're walking
                                // newest-first so the first N we see
                                // are the freshest.
                                if (!qtyHistory[itemId]) qtyHistory[itemId] = [];
                                if (qtyHistory[itemId].length < SUGGEST_SAMPLE_SIZE) {
                                    qtyHistory[itemId].push(n);
                                }
                            }
                        }
                        // Track the most recent import per vendor.
                        const fromVendor = d.importedFrom;
                        if (fromVendor && !vendorImports[fromVendor]) {
                            vendorImports[fromVendor] = {
                                dateIso: iso,
                                dateLabel,
                                fileName: typeof d.listName === 'string' ? d.listName : null,
                            };
                        }
                    }
                    // Average pass — round to nearest int (managers
                    // think in whole units, not decimals). Hide the
                    // suggestion when n < 2 to avoid a one-off order
                    // setting a fake baseline.
                    const suggestions = {};
                    for (const [itemId, qtys] of Object.entries(qtyHistory)) {
                        if (qtys.length < 2) continue;
                        const sum = qtys.reduce((s, x) => s + x, 0);
                        suggestions[itemId] = {
                            avg: Math.max(1, Math.round(sum / qtys.length)),
                            n: qtys.length,
                        };
                    }
                    setLastEnteredByItem(summary);
                    setSuggestedByItem(suggestions);
                } catch (err) {
                    console.warn('reloadLastEnteredByItem failed:', err);
                }
            }, [storeLocation]);

            // Load once when the location is known + whenever it changes.
            useEffect(() => { reloadLastEnteredByItem(); }, [reloadLastEnteredByItem]);

            // Count tracker for vendor-only items (those not matched to a master inventory item).
            // Same dotted-path pattern as updateInventoryCount so concurrent edits on
            // other items aren't clobbered.
            const updateVendorCount = async (vendor, vendorId, newCount) => {
                if (sheetBlocks('canSetCount')) return;
                // 'both' mode writes go to a phantom doc — see updateInventoryCount (M16).
                if (storeLocation === 'both') {
                    toast(language === 'es'
                        ? 'Elige Webster o Maryland (arriba) para contar inventario'
                        : 'Pick Webster or Maryland (top toggle) to count inventory', { kind: 'error' });
                    return;
                }
                // 2026-06-20 (QA audit O3) — clamp to a non-negative integer.
                // `min="0"` on a type=number only governs the spinner, not typed/
                // pasted text, so "-5"/"3.7"/22-digit overflow used to persist
                // straight to Firestore (and a negative flowed into order math).
                // Mirror InventoryCountInput's digits-only, >=0 clamp.
                const count = Math.max(0, parseInt(newCount, 10) || 0);
                const key = `${vendor}:${vendorId}`;
                // 2026-06-16 (#21): functional setState (parity with
                // updateInventoryCount) so a concurrent edit on another vendor
                // key — or the onSnapshot reconcile — can't clobber this one in
                // local state from a stale closure. `next` is captured for the
                // not-found setDoc fallback below (the updater runs
                // synchronously inside this event handler).
                let next;
                setVendorCounts(prev => {
                    next = { ...prev };
                    if (count === 0) delete next[key];
                    else next[key] = count;
                    return next;
                });
                const ref = doc(db, "ops", "inventory_" + storeLocation);
                try {
                    await updateDoc(ref, {
                        [`vendorCounts.${key}`]: count === 0 ? deleteField() : count,
                        date: new Date().toISOString(),
                    });
                } catch (err) {
                    if (err?.code === "not-found") {
                        try {
                            await setDoc(ref, { vendorCounts: next, customInventory, date: new Date().toISOString() }, { merge: true });
                        } catch (e) {
                            console.error("Error creating inventory (vendorCounts):", e);
                            // 2026-05-30 audit — surface to staff so they
                            // don't think a cart add worked when it didn't.
                            toast(language === 'es'
                                ? '⚠ No se pudo guardar el conteo del proveedor.'
                                : '⚠ Could not save vendor count.',
                                { kind: 'error' });
                        }
                    } else {
                        console.error("Error updating vendor count:", err);
                        toast(language === 'es'
                            ? '⚠ No se pudo actualizar el conteo del proveedor.'
                            : '⚠ Could not update vendor count.',
                            { kind: 'error' });
                    }
                }
            };

            const saveAndResetInventory = async () => {
                if (sheetBlocks('canBulk')) return;
                // Land any open tap window FIRST so its increment is queued ahead
                // of the reset write (review 2026-09-09: an open window used to
                // re-add the item after the reset).
                try { tapCoalescerRef.current?.flushNow(); } catch { /* best-effort */ }
                // 'both' mode has no real inventory doc — see updateInventoryCount (M16).
                if (storeLocation === 'both') {
                    toast(language === 'es'
                        ? 'Elige Webster o Maryland (arriba) para guardar inventario'
                        : 'Pick Webster or Maryland (top toggle) to save inventory', { kind: 'error' });
                    return;
                }
                setInventorySaving(true);
                inventorySavingRef.current = true;
                const loc = storeLocation;
                const ref = doc(db, "ops", "inventory_" + loc);
                const resetCounts = {};
                customInventory.forEach(cat => {
                    cat.items.forEach(item => { resetCounts[item.id] = 0; });
                });
                const resetClearedAt = new Date().toISOString();
                let savedN = 0;
                try {
                    // Let every queued tap (ours) reach the server first, so the
                    // transaction below archives exactly what's live.
                    await Promise.race([waitForPendingWrites(db), new Promise(r => setTimeout(r, 8000))]);
                    // ONE transaction (2026-12-12 review): read the LIVE doc, write
                    // history from ITS counts, then reset. Another iPad's taps that
                    // land during the save are either in the history or retry the
                    // transaction — never zeroed without a record. A failed history
                    // write means nothing is reset.
                    const now = new Date();
                    const key = now.toISOString().split("T")[0] + "_" + now.toTimeString().split(" ")[0].replace(/:/g, "");
                    await runTransaction(db, async (t) => {
                        const snap = await t.get(ref);
                        const d = snap.exists() ? (snap.data() || {}) : {};
                        const hist = buildInventoryHistoryDoc(d.counts || inventoryRef.current, d.countMeta || invCountMetaRef.current, d.vendorCounts || vendorCountsRef.current, customInventory, now);
                        savedN = Object.keys(hist.counts).length + Object.keys(hist.vendorCounts).length;
                        t.set(doc(db, "inventoryHistory_" + loc, key), hist);
                        if (snap.exists()) {
                            t.update(ref, { counts: resetCounts, countMeta: {}, vendorCounts: {}, deliveryDate: deleteField(), clearedAt: resetClearedAt, date: new Date().toISOString() });
                        } else {
                            t.set(ref, { counts: resetCounts, countMeta: {}, vendorCounts: {}, customInventory, clearedAt: resetClearedAt, date: new Date().toISOString() });
                        }
                    });
                } catch (err) {
                    console.error("Error saving/resetting inventory:", err);
                    toast(language === 'es'
                        ? '⚠ No se pudo guardar — no se borró nada. Revisa la conexión e intenta de nuevo.'
                        : "⚠ Couldn't save — nothing was cleared. Check the connection and try again.",
                        { kind: 'error' });
                    setInventorySaving(false);
                    return;   // confirm stays open → tap again
                }
                // Landed: zero the screen to match.
                pendingCountsRef.current = {}; // drop in-flight bumps so reconcile can't resurrect a cleared count
                manualInvClearRef.current = Date.now(); // explicit clear — allow the resulting empty snapshot through the stability guard
                // Our OWN clear marker: its echo isn't another device's clear.
                lastAppliedClearedAtRef.current = resetClearedAt;
                if (storeNowRef.current === loc) {
                    setInventory(resetCounts);
                    setInvCountMeta({});
                    setVendorCounts({});
                    setInventorySyncStatus({});
                    setDeliveryDate(null);
                }
                reloadLastEnteredByItem().catch(() => {});
                toast(language === 'es'
                    ? `✓ Inventario guardado (${savedN}) y reiniciado`
                    : `✓ Inventory saved (${savedN}) + reset`,
                    { kind: 'success' });
                setInventorySaving(false);
                setShowSaveConfirm(false);
            };

            // Clear ALL live counts (master inventory + vendor-only) without saving
            // a snapshot — the "Clear" twin of the Save button. Mirrors the cart's
            // Empty action but wipes vendorCounts too so it's a true clean slate.
            // Confirm-gated; persists counts:{} + vendorCounts:{} to the canonical
            // doc (updateDoc preserves customInventory + schema).
            const clearAllInventoryCounts = async () => {
                if (sheetBlocks('canBulk')) return;
                // Same ordering rule as saveAndResetInventory: open windows land
                // before the clear, even if the confirm below is cancelled.
                try { tapCoalescerRef.current?.flushNow(); } catch { /* best-effort */ }
                // 'both' mode has no real inventory doc — see updateInventoryCount (M16).
                if (storeLocation === 'both') {
                    toast(language === 'es'
                        ? 'Elige Webster o Maryland (arriba) para limpiar el conteo'
                        : 'Pick Webster or Maryland (top toggle) to clear counts', { kind: 'error' });
                    return;
                }
                const masterN = Object.values(inventory).filter(v => v > 0).length;
                const vendorN = Object.values(vendorCounts).filter(v => v > 0).length;
                const total = masterN + vendorN;
                if (total === 0) {
                    toast(language === 'es' ? 'El conteo ya está vacío' : 'Counts are already empty');
                    return;
                }
                // Andrew 2026-07-23: "when you clear a list give a prompt to
                // save the list — I don't see enough saved lists." Clear used
                // to skip history entirely, so lists staff built all week
                // vanished unsaved. Bias toward saving: first offer
                // save-then-clear (identical to the Save button, so it lands
                // in Recent Orders like any other save); declining asks once
                // more before a destructive no-save clear.
                const wantSave = window.confirm(language === 'es'
                    ? `¿Guardar esta lista (${total} artículos) en el historial antes de limpiar?\n\nOK = guardar y limpiar. Cancelar = limpiar sin guardar.`
                    : `Save this list (${total} items) to history before clearing?\n\nOK = save & clear. Cancel = clear without saving.`);
                if (wantSave) {
                    await saveAndResetInventory();
                    return;
                }
                const ok = window.confirm(language === 'es'
                    ? `¿Limpiar SIN guardar (${total} artículos)? La lista se perderá — esto no se puede deshacer.`
                    : `Clear WITHOUT saving (${total} items)? The list will be lost — this cannot be undone.`);
                if (!ok) return;
                pendingCountsRef.current = {}; // drop in-flight bumps so reconcile can't resurrect a cleared count
                manualInvClearRef.current = Date.now(); // explicit clear — allow the resulting empty snapshot through the stability guard
                setInventory({});
                setInvCountMeta({});
                setVendorCounts({});
                setDeliveryDate(null);
                setInventorySyncStatus({}); // no stale badges on zeroed rows
                // Own clear marker = already applied (its echo is not a remote clear).
                const clearClearedAt = new Date().toISOString();
                lastAppliedClearedAtRef.current = clearClearedAt;
                try {
                    await updateDoc(doc(db, "ops", "inventory_" + storeLocation), {
                        counts: {}, countMeta: {}, vendorCounts: {}, deliveryDate: deleteField(), clearedAt: clearClearedAt, date: new Date().toISOString(),
                    });
                    toast(language === 'es' ? '✓ Conteo limpiado' : '✓ Counts cleared', { kind: 'success' });
                } catch (e) {
                    console.warn('clear counts persist failed:', e);
                    toast(language === 'es' ? 'Error al limpiar' : 'Could not clear', { kind: 'error' });
                }
            };

            // One-shot data healer: when the load merge had to rewrite ids (because a
            // category was renamed or moved between releases), persist the corrected
            // shape — customInventory with new ids, counts/countMeta keyed off the new
            // ids, and vendor_matches that pointed at the old ids redirected.
            // The fact that idMigration was non-empty in the load means duplicates were
            // forming on every render; saving is what actually breaks the cycle.
            //
            // 2026-09-23 (C1): was a plain updateDoc that REPLACED the whole
            // counts / countMeta maps from this device's snapshot — and it ran on
            // every open device at once, so taps landing meanwhile were wiped.
            // Now: a transaction that re-runs the merge on the LIVE doc (another
            // device may already have fixed it → nothing to do, no write) and
            // moves only the remapped ids' counts/meta with dotted paths.
            const migrateInventoryIds = async () => {
                if (!storeLocation) return;
                const ref = doc(db, "ops", "inventory_" + storeLocation);
                const idMigration = await runTransaction(db, async (txn) => {
                    const snap = await txn.get(ref);
                    if (!snap.exists()) return null;
                    const data = snap.data() || {};
                    if (!Array.isArray(data.customInventory)) return null;
                    const { merged, idMigration: liveMigration } = mergeSavedInventory(INVENTORY_CATEGORIES, data.customInventory, data.deletedMasterIds);
                    if (Object.keys(liveMigration).length === 0) return null;
                    txn.update(ref, {
                        customInventory: merged,
                        ...planIdRemapWrites(liveMigration, data.counts || {}, data.countMeta || {}, deleteField()),
                        date: new Date().toISOString(),
                    });
                    return liveMigration;
                });
                if (!idMigration) return;
                await redirectVendorMatches(idMigration);
                // MED-5, 2026-05-30: removed [idMigration] console.log left
                // in production after the one-shot heal migration shipped.
            };
            // Redirect any vendor matches (Sysco/USFoods SKU links) whose value
            // points at an old id. Shared by the id migration and by a
            // cross-category move, which now re-ids the item itself (C1) — the
            // same end state the post-move migration used to produce.
            const redirectVendorMatches = async (idMigration) => {
                if (!idMigration || !Object.keys(idMigration).length) return;
                const vmRef = doc(db, "config", "vendor_matches");
                const vmSnap = await getDoc(vmRef);
                if (vmSnap.exists()) {
                    const vm = vmSnap.data();
                    const updates = {};
                    for (const vendor of Object.keys(vm)) {
                        for (const [vendorId, invId] of Object.entries(vm[vendor] || {})) {
                            if (idMigration[invId]) {
                                updates[`${vendor}.${vendorId}`] = idMigration[invId];
                            }
                        }
                    }
                    if (Object.keys(updates).length > 0) {
                        await updateDoc(vmRef, updates);
                    }
                }
            };

            const inventoryDocRef = () => doc(db, "ops", "inventory_" + storeLocation);
            // Race-safe inventory mutator. Pass a transformer (currentList) => newList
            // and the transaction reads the LIVE customInventory, applies the change,
            // and writes back atomically. If another tablet wrote between our read and
            // our write, Firestore retries the transformer against the fresh data —
            // no more silent overwrites when two managers edit at once.
            // The transformer also gets the live doc's data (2nd arg) so new ids can
            // skip tombstones + leftover count keys (see nextItemId).
            //
            // Local mirror (2026-09-23): the SAVED list is run through the same
            // load merge before it's shown (it used to be shown raw — built-ins
            // the saved doc lacks vanished until the next snapshot), and it is
            // NOT shown at all while an admin-activated list owns the screen
            // (M1: the list view used to be swapped for the raw ops list).
            // One add in flight at a time per box; the typed name stays put
            // until the save really lands (2026-09-25). After 10s tell the
            // user it's the connection, not them.
            const withAddProgress = async (key, run) => {
                // Release B: read here, so "off" takes effect on the next tap.
                const guarded = getReliabilityFlag('placeRestore');
                if (guarded) {
                    if (sheetBlocks('canBulk')) return null;
                    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
                        toast(addFailedText(language), { kind: 'error' });
                        parkInventoryAddRow({ outcome: 'offline', box: key });
                        return null;
                    }
                }
                setInvAddingKey(key);
                const slow = setTimeout(() => {
                    toast(language === 'es'
                        ? 'Conexión lenta — todavía agregando…'
                        : 'Slow connection — still adding…', { kind: 'info', duration: 5000 });
                }, 10000);
                let deadline = null;
                try {
                    if (!guarded) return await run();
                    const attempt = { key, startedAt: Date.now(), deadlinePassed: false };
                    addAttemptRef.current = attempt;
                    const running = run();
                    addAttemptRef.current = null;
                    // Past the deadline the person gets their box back and may retry.
                    // The first try can still land: mutateInventory mirrors it into the
                    // catalog, and the check inside the transaction stops a second copy.
                    const passed = new Promise((resolve) => {
                        deadline = setTimeout(() => {
                            attempt.deadlinePassed = true;
                            toast(addFailedText(language), { kind: 'error' });
                            parkInventoryAddRow({ outcome: 'deadline', ageMs: Date.now() - attempt.startedAt, box: key });
                            resolve(null);
                        }, ADD_DEADLINE_MS);
                    });
                    return await Promise.race([running, passed]);
                } finally { clearTimeout(slow); clearTimeout(deadline); setInvAddingKey(null); }
            };
            // The audit row that dates a new item (Release B). No count changed, so
            // there's no before and after. Panels show it as "New".
            const addAuditRow = (item, who = staffName) => {
                const now = new Date();
                return {
                    kind: 'add',
                    itemId: item.id,
                    itemName: item.name || item.id,
                    delta: 0,
                    byStaff: who,
                    at: serverTimestamp(),
                    atLocal: now.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }),
                    dateKey: now.toISOString().slice(0, 10),
                };
            };
            // opts.audit() runs after the transformer, so it sees this try's result.
            const mutateInventory = async (transformer, opts = null) => {
                if (blockBothListEdit()) return null;   // null = "not saved", same as a failed write
                const attempt = addAttemptRef.current;
                const ageMs = () => (attempt ? Date.now() - attempt.startedAt : 0);
                try {
                    const out = await watchdogTransaction(_fsRunTransaction(db, async (txn) => {
                        const snap = await txn.get(inventoryDocRef());
                        const data = snap.exists() ? (snap.data() || {}) : {};
                        const live = (snap.exists() && Array.isArray(snap.data()?.customInventory))
                            ? snap.data().customInventory
                            : customInventory;
                        const updated = transformer(live, data);
                        txn.set(inventoryDocRef(), {
                            customInventory: updated,
                            date: new Date().toISOString(),
                        }, { merge: true });
                        // 'both' has no audit collection, and the rules would refuse the whole add.
                        const auditRow = (opts?.audit && storeLocation !== 'both') ? opts.audit() : null;
                        if (auditRow) txn.set(doc(collection(db, 'inventory_audits_' + storeLocation)), auditRow);
                        return { updated, tombstones: data.deletedMasterIds || [] };
                    }), undefined, { label: 'inv-add' });
                    const next = out.updated;
                    mirrorSavedCatalog(next, out.tombstones);
                    if (attempt?.deadlinePassed) parkInventoryAddRow({ outcome: 'late-success', ageMs: ageMs(), box: attempt.key });
                    return next;
                } catch (err) {
                    console.error("Error updating inventory:", err);
                    if (attempt) parkInventoryAddRow({ outcome: attempt.deadlinePassed ? 'late-rejected' : 'rejected', ageMs: ageMs(), box: attempt.key });
                    // After the deadline they've been told, and may have moved on.
                    if (!attempt?.deadlinePassed) {
                        toast(language === "es" ? "Error al guardar inventario" : "Inventory save failed", { kind: 'error' });
                    }
                    return null;
                }
            };
            // Show a just-written SAVED list the way the listener will (merged),
            // unless an active inventory list owns the screen (M1).
            const mirrorSavedCatalog = (savedList, tombstones) => {
                if (isListOverride(activeListRef.current)) return;
                // `storeLocation` here is the store this save started from, since the
                // save and this function come from the same render. If the person has
                // toggled since, this list is the other store's. Painting it would stick,
                // because the listener skips a catalog it thinks it already applied.
                if (getReliabilityFlag('placeRestore') && storeNowRef.current !== storeLocation) return;
                try {
                    setCustomInventory(mergeSavedInventory(INVENTORY_CATEGORIES, savedList, tombstones).merged);
                } catch (e) {
                    console.warn('[inventory] local catalog mirror failed — the snapshot will repaint', e);
                }
            };

            // Catalog edits that must ALSO touch counts / countMeta / tombstones
            // atomically (edit, cross-category move, delete — 2026-09-23 C1/C2/M3).
            // plan(live, data) returns a planner result from inventoryCatalog.js:
            //   { customInventory, idMigration?, tombstones?, clearCountIds? }
            //   or { error: 'missing' } → nothing is written.
            // Counts/meta follow a renamed id and cleared ids are deleted with
            // DOTTED paths computed from the LIVE maps — never whole-map writes.
            // Resolves { ok: true, plan } | { ok: false, reason: 'missing'|'error' }.
            const commitInventoryCatalog = async (plan) => {
                if (blockBothListEdit()) return { ok: false, reason: 'blocked' };
                const ref = inventoryDocRef();
                try {
                    const out = await runTransaction(db, async (txn) => {
                        const snap = await txn.get(ref);
                        const data = snap.exists() ? (snap.data() || {}) : {};
                        const live = Array.isArray(data.customInventory) ? data.customInventory : customInventory;
                        const result = plan(live, data);
                        if (!result || result.error) return { result: result || { error: 'missing' } };
                        const tombstones = (result.tombstones || []).filter(Boolean);
                        const date = new Date().toISOString();
                        if (snap.exists()) {
                            const update = {
                                customInventory: result.customInventory,
                                ...planIdRemapWrites(result.idMigration || {}, data.counts || {}, data.countMeta || {}, deleteField()),
                                date,
                            };
                            for (const id of (result.clearCountIds || [])) {
                                if (data.counts && Object.prototype.hasOwnProperty.call(data.counts, id)) update[`counts.${id}`] = deleteField();
                                if (data.countMeta && Object.prototype.hasOwnProperty.call(data.countMeta, id)) update[`countMeta.${id}`] = deleteField();
                            }
                            if (tombstones.length) update.deletedMasterIds = arrayUnion(...tombstones);
                            txn.update(ref, update);
                        } else {
                            // No doc yet → nothing to re-key; seed the catalog.
                            txn.set(ref, {
                                customInventory: result.customInventory,
                                ...(tombstones.length ? { deletedMasterIds: tombstones } : {}),
                                date,
                            }, { merge: true });
                        }
                        return { result, tombstonesAll: [...(data.deletedMasterIds || []), ...tombstones] };
                    });
                    if (out.result.error) return { ok: false, reason: out.result.error };
                    mirrorSavedCatalog(out.result.customInventory, out.tombstonesAll);
                    return { ok: true, plan: out.result };
                } catch (err) {
                    console.error("Error updating inventory:", err);
                    toast(language === "es" ? "Error al guardar inventario" : "Inventory save failed", { kind: 'error' });
                    return { ok: false, reason: 'error' };
                }
            };
            // After a move re-ids an item (C1): local counts / meta / holds follow
            // the new id right away (the snapshot confirms) so the moved item
            // never flashes 0, and its vendor SKU links are redirected.
            const followRenamedIds = (idMigration) => {
                const pairs = Object.entries(idMigration || {}).filter(([a, b]) => a && b && a !== b);
                if (!pairs.length) return;
                // SKU links follow the item too (best-effort, never blocks).
                redirectVendorMatches(Object.fromEntries(pairs)).catch(err => console.warn('[inventory] vendor-match redirect after move failed', err));
                const remap = (prev) => {
                    let changed = false;
                    const next = { ...prev };
                    for (const [a, b] of pairs) {
                        if (Object.prototype.hasOwnProperty.call(next, a)) { next[b] = next[a]; delete next[a]; changed = true; }
                    }
                    return changed ? next : prev;
                };
                setInventory(remap);
                setInvCountMeta(remap);
                pendingCountsRef.current = remap(pendingCountsRef.current);
                setInventorySyncStatus(prev => {
                    let changed = false; const next = { ...prev };
                    for (const [a] of pairs) if (a in next) { delete next[a]; changed = true; }
                    return changed ? next : prev;
                });
            };
            const catalogMissingToast = () => toast(language === 'es'
                ? 'Ese artículo cambió o se eliminó en otro dispositivo. Revisa la lista e inténtalo de nuevo.'
                : 'That item was changed or removed on another device. Check the list and try again.', { kind: 'error' });

            // Backward-compat shim — legacy callers that pre-computed `items`.
            // New code should use mutateInventory(transformer) for race safety.
            const saveInventory = async (_counts, items) => {
                try {
                    await setDoc(inventoryDocRef(), {
                        customInventory: items, date: new Date().toISOString()
                    }, { merge: true });
                } catch (err) { console.error("Error updating inventory (legacy):", err); }
            };

            // (insertNearSameSubcat — keeps a moved item inside its subcategory
            // bucket — now lives in src/data/inventoryCatalog.js.)

            // Build a fresh ID for a new item in working[idx] (the LIVE saved list,
            // possibly with the category just appended). 2026-09-23 (C2): the id
            // prefix is the category's MERGED index (the saved array's position
            // can differ → the load merge renumbered the new item on every device)
            // and it skips every built-in id (a deleted built-in's id was being
            // re-issued, and the merge then back-filled the new item from it),
            // tombstones, ids the merge presents, and leftover count keys.
            const nextItemId = (working, idx, data) => nextCatalogItemId(working, working[idx]?.name, {
                masterCategories: INVENTORY_CATEGORIES,
                deletedMasterIds: data?.deletedMasterIds || [],
                counts: data?.counts || {},
                countMeta: data?.countMeta || {},
            });

            // Quick write-in add (from the blank line at bottom of each
            // category). The destination is the writeInDest entry for the
            // typing row — by default that's the section the user is in
            // with no location set; the inline expansion below the input
            // lets them override both before pressing Add.
            //
            // Andrew 2026-05-22: location is now a required field at
            // write-in time. The new item carries `location` so the
            // location-bubble filter bar (incoming) can show it.
            //
            // Uses mutateInventory so two managers adding to the same
            // category simultaneously don't clobber each other.
            const quickAddItem = async (sourceCatIdx) => {
                const input = (writeInValues[sourceCatIdx] || "").trim();
                if (!input) return;
                if (blockBothListEdit()) return;
                const dest = writeInDest[sourceCatIdx] || {};
                const targetCatIdx = Number.isFinite(dest.catIdx) ? dest.catIdx : sourceCatIdx;
                const location = (dest.location || '').trim();
                if (!location) {
                    toast(language === 'es'
                        ? 'Elige una ubicación antes de añadir'
                        : 'Pick a location before adding',
                        { kind: 'error' });
                    return;
                }
                const translated = autoTranslateItem(input);
                const targetName = customInventory[targetCatIdx]?.name;
                if (invAddingKey) return;
                // Release B: an earlier try may still land after its deadline, so a
                // retry checks the live list inside the transaction.
                const guarded = getReliabilityFlag('placeRestore');
                let raceDupe = false;
                let added = null;
                const result = await withAddProgress(`cat:${sourceCatIdx}`, () => mutateInventory((live, data) => {
                    added = null;
                    raceDupe = guarded && isDuplicateInventoryName(live, { location, name: translated.name, nameEs: translated.nameEs });
                    if (raceDupe) return live;
                    // Locate the category in the LIVE doc by NAME, not by index: the saved
                    // array can be shorter / a different order than the rendered (merged)
                    // list, so live[targetCatIdx] could hit the wrong category — or none
                    // (e.g. a store whose saved doc has fewer categories), silently dropping
                    // the add. Create the category if the saved doc doesn't have it yet.
                    let idx = live.findIndex(c => c && c.name === targetName);
                    let working = live;
                    if (idx === -1) {
                        if (!targetName) return live;
                        working = [...live, { name: targetName, items: [] }];
                        idx = working.length - 1;
                    }
                    const newItem = {
                        id: nextItemId(working, idx, data),
                        name: translated.name, nameEs: translated.nameEs,
                        vendor: "", supplier: "", orderDay: "", pack: "", price: null,
                        location,
                    };
                    added = newItem;
                    return working.map((cat, i) => i === idx ? { ...cat, items: [...cat.items, newItem] } : cat);
                }, guarded ? { audit: () => (added ? addAuditRow(added) : null) } : null));
                if (raceDupe) {
                    toast(language === 'es'
                        ? `"${input}" ya está en esta ubicación`
                        : `"${input}" is already in this location`, { kind: 'error' });
                    return;
                }
                if (!result) return;   // mutateInventory toasted; the typed text stays
                setWriteInValues(prev => ({ ...prev, [sourceCatIdx]: "" }));
                setWriteInDest(prev => ({ ...prev, [sourceCatIdx]: { catIdx: sourceCatIdx, location: '' } }));
                toast(language === 'es' ? `✓ ${translated.name} agregado` : `✓ ${translated.name} added`, { kind: 'success' });
            };

            // By-Location quick add (Andrew 2026-07-30). Same durable write as
            // quickAddItem — the item is appended to the permanent
            // customInventory catalog — but the LOCATION comes from the
            // section the manager is standing in, so there's nothing to pick
            // but the name. Category defaults to whatever that location
            // already mostly holds, overridable inline.
            const quickAddItemAtLocation = async (loc, defaultCatIdx) => {
                const input = (locWriteIn[loc] || '').trim();
                if (!input) return;
                if (blockBothListEdit()) return;
                const catIdx = Number.isFinite(locWriteInCat[loc]) ? locWriteInCat[loc] : defaultCatIdx;
                const targetName = customInventory[catIdx]?.name;
                if (!targetName) {
                    toast(language === 'es' ? 'Elige una categoría' : 'Pick a category', { kind: 'error' });
                    return;
                }
                // Don't let the same item pile up in one location — this list
                // is permanent, so a duplicate is forever until someone hunts
                // it down in Master List. Shared + unit-tested helper: the
                // empty-Spanish-name case is subtle enough that an inline
                // version of this check shipped a bug (see inventory.js).
                if (isDuplicateInventoryName(customInventory, { location: loc, name: input })) {
                    toast(language === 'es'
                        ? `"${input}" ya está en esta ubicación`
                        : `"${input}" is already in this location`, { kind: 'error' });
                    return;
                }
                const translated = autoTranslateItem(input);
                if (invAddingKey) return;
                // The check above reads LOCAL state, which two managers adding
                // the same item at the same moment would both pass — and this
                // list is permanent, so the duplicate sticks. Re-check inside
                // the transaction against the LIVE doc, where only one writer
                // can win.
                const guarded = getReliabilityFlag('placeRestore');
                let added = null;
                let raceDupe = false;
                const result = await withAddProgress(`loc:${loc}`, () => mutateInventory((live, data) => {
                    added = null;
                    raceDupe = isDuplicateInventoryName(live, {
                        location: loc, name: translated.name, nameEs: translated.nameEs,
                    });
                    if (raceDupe) return live;   // no-op — someone else just added it
                    // Locate the category in the LIVE doc by NAME, never by
                    // index — same reasoning as quickAddItem: the saved array
                    // can be a different length/order than the rendered one.
                    let idx = live.findIndex(c => c && c.name === targetName);
                    let working = live;
                    if (idx === -1) {
                        working = [...live, { name: targetName, items: [] }];
                        idx = working.length - 1;
                    }
                    const newItem = {
                        id: nextItemId(working, idx, data),
                        name: translated.name, nameEs: translated.nameEs,
                        vendor: '', supplier: '', orderDay: '', pack: '', price: null,
                        location: loc,
                    };
                    added = newItem;
                    return working.map((c, i) => i === idx ? { ...c, items: [...c.items, newItem] } : c);
                }, guarded ? { audit: () => (added ? addAuditRow(added) : null) } : null));
                if (raceDupe) {
                    // Lost the race. Put their text back so the typing isn't
                    // thrown away, and say what actually happened rather than
                    // claiming a success that didn't occur.
                    setLocWriteIn(prev => ({ ...prev, [loc]: input }));
                    toast(language === 'es'
                        ? `"${input}" ya está en esta ubicación`
                        : `"${input}" is already in this location`, { kind: 'error' });
                    return;
                }
                if (result) {
                    setLocWriteIn(prev => ({ ...prev, [loc]: '' }));
                    // Confirm explicitly: an active search/filter can hide the
                    // row that was just created, which otherwise reads as "the
                    // Add button did nothing".
                    toast(language === 'es'
                        ? `✓ ${translated.name} agregado a ${locationLabel(loc, true)}`
                        : `✓ ${translated.name} added to ${locationLabel(loc, false)}`, { kind: 'success' });
                } else {
                    // mutateInventory already toasted the failure; restore the
                    // text so a transient save error doesn't eat their input.
                    setLocWriteIn(prev => ({ ...prev, [loc]: input }));
                }
            };

            const addInvItem = async (catIdx) => {
                if (!invNewName.trim()) return;
                if (blockBothListEdit()) return;
                const captured = {
                    name: invNewName.trim(), nameEs: invNewNameEs.trim(),
                    supplier: invNewSupplier.trim(), orderDay: invNewOrderDay,
                };
                const targetName = customInventory[catIdx]?.name;
                if (invAddingKey) return;
                const guarded = getReliabilityFlag('placeRestore');
                let raceDupe = false;
                let added = null;
                const result = await withAddProgress(`form:${catIdx}`, () => mutateInventory((live, data) => {
                    added = null;
                    // No location on this form, so the check is within the category.
                    raceDupe = guarded && isDuplicateInCategory(live.find(c => c && c.name === targetName), captured);
                    if (raceDupe) return live;
                    // Find the category in the LIVE doc by NAME (saved order/length can
                    // differ from the rendered list) so the add never lands on the wrong
                    // category or silently no-ops. Create it if the saved doc lacks it.
                    let idx = live.findIndex(c => c && c.name === targetName);
                    let working = live;
                    if (idx === -1) {
                        if (!targetName) return live;
                        working = [...live, { name: targetName, items: [] }];
                        idx = working.length - 1;
                    }
                    const newItem = {
                        id: nextItemId(working, idx, data),
                        name: captured.name, nameEs: captured.nameEs,
                        vendor: captured.supplier, supplier: captured.supplier,
                        orderDay: captured.orderDay, pack: "", price: null, subcat: "",
                    };
                    added = newItem;
                    return working.map((cat, i) => i === idx ? { ...cat, items: [...cat.items, newItem] } : cat);
                }, guarded ? { audit: () => (added ? addAuditRow(added) : null) } : null));
                if (raceDupe) {
                    toast(language === 'es'
                        ? `"${captured.name}" ya está en esta categoría`
                        : `"${captured.name}" is already in this category`, { kind: 'error' });
                    return;
                }
                if (!result) return;   // form (and typing) stays open on failure
                setInvNewName(""); setInvNewNameEs(""); setInvNewSupplier(""); setInvNewOrderDay("Fri"); setInvShowAddForm(null);
                toast(language === 'es' ? `✓ ${captured.name} agregado` : `✓ ${captured.name} added`, { kind: 'success' });
            };

            // Planner context from the LIVE doc (inside a transaction).
            const catalogCtx = (data) => ({
                masterCategories: INVENTORY_CATEGORIES,
                deletedMasterIds: (data && data.deletedMasterIds) || [],
                counts: (data && data.counts) || {},
                countMeta: (data && data.countMeta) || {},
            });

            // ONE opener for every Edit button (Category / Vendor / Split views).
            // 2026-09-23 (C3): the Vendor opener never loaded min, the Split one
            // loaded neither min nor location, and their Cancel didn't reset the
            // form — so saving from those views wrote a blank/stale min (and
            // location) over the item. This loads EVERY field saveInvEdit writes.
            // M3: it also captures the item's id + category name, so the save
            // targets THIS item even if the list shifts while the form is open.
            const openInvEdit = (item, catIdx, itemIdx) => {
                if (!item) return;
                setInvEditingIdx({
                    catIdx, itemIdx,
                    id: item.id,
                    catName: customInventory[catIdx]?.name ?? null,
                    openedVendor: item.vendor || item.supplier || "",
                });
                setInvEditName(item.name || "");
                setInvEditNameEs(item.nameEs || "");
                setInvEditSupplier(item.vendor || item.supplier || "");
                setInvEditOrderDay(item.orderDay || "");
                setInvEditMin(item.min != null ? String(item.min) : "");
                setInvEditTargetCatIdx(catIdx);
                setInvEditSubcat(item.subcat || "");
                setInvEditLocation(item.location || "");
            };
            // Close + reset every edit field (Save, Cancel, Delete — all views).
            const closeInvEdit = () => {
                setInvEditingIdx(null);
                setInvEditName(""); setInvEditNameEs(""); setInvEditSupplier(""); setInvEditOrderDay("Fri"); setInvEditMin("");
                setInvEditTargetCatIdx(null); setInvEditSubcat(""); setInvEditLocation("");
            };

            const saveInvEdit = async () => {
                if (!invEditName.trim()) return;
                const editing = invEditingIdx;
                if (!editing) return;
                if (invEditSavingRef.current) return;   // double-tapped Save
                // M3 (2026-09-23): the id captured when the form OPENED. It used
                // to be re-read from the on-screen position at save time, so a
                // list that shifted meanwhile saved the edit onto another item.
                const targetId = editing.id != null
                    ? editing.id
                    : customInventory[editing.catIdx]?.items[editing.itemIdx]?.id;
                if (!targetId) return;
                const here = findItemById(customInventory, targetId, editing.catName);
                if (!here) { catalogMissingToast(); closeInvEdit(); return; }
                const editedItem = here.item;
                const sourceCatName = customInventory[here.catIdx]?.name;
                const openedVendor = editing.openedVendor != null
                    ? editing.openedVendor
                    : (editedItem.vendor || editedItem.supplier || '');
                const patch = {
                    name: invEditName.trim(), nameEs: invEditNameEs.trim(),
                    vendor: invEditSupplier.trim(), supplier: invEditSupplier.trim(),
                    // 2026-08-31 hygiene fix: editing "Vendor" here used to touch
                    // only the legacy field — a previously-set preferredVendor kept
                    // silently overriding it everywhere else. Editing the vendor now
                    // moves preferredVendor with it (only when actually changed, so
                    // pack-only edits can't clobber a dropdown-set vendor).
                    ...(invEditSupplier.trim() !== openedVendor
                        ? { preferredVendor: invEditSupplier.trim() } : {}),
                    orderDay: invEditOrderDay,
                    subcat: (invEditSubcat || '').trim(),
                    // 2026-05-29 — storage location ('Walk-in Freezer',
                    // 'Pantry', etc). Empty string is preserved as ''
                    // (not deleted) so a previously-set location can be
                    // explicitly cleared back to "(none)".
                    location: (invEditLocation || '').trim(),
                };
                // Persist the low-stock threshold. Empty / 0 / NaN clears
                // the field so the indicator turns off. Stored as number
                // so the count comparison in render is straightforward.
                const minParsed = parseInt(String(invEditMin || '').trim(), 10);
                patch.min = Number.isFinite(minParsed) && minParsed > 0 ? minParsed : null;
                // Cross-category move when the "Move to" picker names another
                // category. Resolved by NAME against the live doc (the saved
                // array's order can differ from the merged on-screen list).
                const destCatIdx = (invEditTargetCatIdx == null || invEditTargetCatIdx === '')
                    ? here.catIdx
                    : Number(invEditTargetCatIdx);
                const destCatName = customInventory[destCatIdx]?.name ?? sourceCatName;
                const isMove = destCatName !== sourceCatName;
                // C1 (2026-09-23): a move gives the item a NEW id in the
                // destination (the old id kept its old category prefix, so the
                // load merge renumbered it on every device AND re-added a built-in
                // in its old category), moves its count/who-counted with it and
                // tombstones a built-in source — all in one transaction (see
                // planItemMove). Land any open tap window first so it isn't
                // written to the old id afterwards.
                if (isMove) { try { tapCoalescerRef.current?.flushNow(); } catch { /* best-effort */ } }
                invEditSavingRef.current = true;
                let res;
                try {
                    // Cross-category moves insert *adjacent to* existing items with
                    // the same subcat (e.g. "chicken bone" → Proteins ▸ Chicken lands
                    // beside the other Chicken items, not at the end of Proteins).
                    res = await commitInventoryCatalog((live, data) => isMove
                        ? planItemMove({ list: live, id: targetId, destCatName, patch }, catalogCtx(data))
                        : planItemPatch({ list: live, id: targetId, patch }, catalogCtx(data)));
                } finally {
                    invEditSavingRef.current = false;
                }
                if (!res.ok) {
                    // Gone on the live doc → say so (nothing was written). A
                    // failed save already toasted — keep the form so the typing
                    // isn't lost and Save can be tapped again.
                    if (res.reason === 'missing') { catalogMissingToast(); closeInvEdit(); }
                    return;
                }
                if (res.plan.idMigration) followRenamedIds(res.plan.idMigration);
                closeInvEdit();
            };

            // Drop the currently-grabbed item into a target bucket. Same
            // cross-category-or-not logic as saveInvEdit but without the
            // form fields — just the relocation. Used by tap-to-drop on
            // subcategory headers when movingItem is set.
            const dropMovingItem = async (destCatIdx, destSubcat) => {
                if (!movingItem) return;
                const { id } = movingItem;
                if (id == null) { setMovingItem(null); return; }
                const norm = (destSubcat || '').trim();
                const here = findItemById(customInventory, id, movingItem.fromCatName);
                const destCatName = customInventory[destCatIdx]?.name;
                if (!here || !destCatName) { if (!here) catalogMissingToast(); setMovingItem(null); return; }
                const sourceCatName = customInventory[here.catIdx]?.name;
                // No-op if dropping into the exact same bucket.
                if (sourceCatName === destCatName && (here.item.subcat || '') === norm) {
                    setMovingItem(null);
                    return;
                }
                const isMove = sourceCatName !== destCatName;
                if (isMove) { try { tapCoalescerRef.current?.flushNow(); } catch { /* best-effort */ } }
                // Same-category: just patch subcat in place. Cross-category: new
                // id in the destination + counts follow + built-in tombstoned
                // (C1 — see saveInvEdit), inserted beside same-subcat items.
                const res = await commitInventoryCatalog((live, data) => isMove
                    ? planItemMove({ list: live, id, destCatName, patch: { subcat: norm } }, catalogCtx(data))
                    : planItemPatch({ list: live, id, patch: { subcat: norm } }, catalogCtx(data)));
                if (res.ok && res.plan.idMigration) followRenamedIds(res.plan.idMigration);
                if (!res.ok && res.reason === 'missing') catalogMissingToast();
                setMovingItem(null);
            };

            // target = { id, name } — captured from the row that was tapped (by
            // the on-screen ID, never by position).
            const deleteInvItem = async (target) => {
                const targetId = target?.id;
                if (!targetId) return;
                const itemName = target.name || 'item';
                // Wrap in 5-second undo toast — restaurant managers WILL fat-finger
                // delete on a phone with wet hands. The audit specifically flagged
                // this as a no-undo destructive action that needed soft-delete.
                undoToast(
                    language === 'es' ? `🗑 Eliminado: ${itemName}` : `🗑 Deleted: ${itemName}`,
                    async () => {
                        try { tapCoalescerRef.current?.flushNow(); } catch { /* best-effort */ }
                        // ONE transaction (2026-09-23, C2): remove the item (by ID),
                        // clear its leftover count + count-meta (so a future id reuse
                        // can't inherit it), and TOMBSTONE a built-in item — without
                        // the tombstone the load merge re-added it on the next load.
                        const res = await commitInventoryCatalog((live, data) =>
                            planItemDelete({ list: live, id: targetId }, catalogCtx(data)));
                        if (!res.ok) return;
                        const drop = (prev) => {
                            if (!prev || !Object.prototype.hasOwnProperty.call(prev, targetId)) return prev;
                            const next = { ...prev }; delete next[targetId]; return next;
                        };
                        setInventory(drop);
                        setInvCountMeta(drop);
                        pendingCountsRef.current = drop(pendingCountsRef.current);
                        setInventorySyncStatus(drop);
                    },
                    { delayMs: 5000, undoLabel: language === 'es' ? 'Deshacer' : 'Undo', kind: 'warn' }
                );
            };

            // Split list helpers.
            // Writes ONLY the changed top-level field (`overrides` or `writeIns`)
            // via a dotted-free updateDoc, so a per-count write-in edit no longer
            // rewrites the whole doc AND a concurrent editor on the OTHER field
            // (e.g. someone moving an item while you bump a count) isn't clobbered.
            // First-ever write (doc missing) falls back to a merge setDoc; the
            // other field defaults to {} in the consumers until its first edit.
            // 2026-07-22 (audit B2) — split-config writes were whole-map
            // last-writer-wins from render-closure state: two tablets editing
            // write-ins concurrently silently dropped each other's changes,
            // and rapid +/- taps on a write-in reused stale closure state
            // (same bug class fixed in updateInventoryCount 2026-05-22).
            // Now: ONE field per write (FieldPath handles names containing
            // dots) + functional setState so local math never reads stale.
            const saveSplitField = async (section, key, value) => {
                const ref = doc(db, "ops", "splitConfig_" + storeLocation);
                try {
                    await updateDoc(ref, new FieldPath(section, key), value, 'date', new Date().toISOString());
                } catch (err) {
                    if (err?.code === "not-found") {
                        // setDoc(merge) deep-merges nested maps, so this can't
                        // clobber another person's write-ins either.
                        try {
                            await setDoc(ref, { [section]: { [key]: value }, date: new Date().toISOString() }, { merge: true });
                        } catch (e) { console.error("Error creating split config:", e); }
                    } else { console.error("Error saving split config:", err); }
                }
            };

            const moveSplitItem = async (itemId, toPerson) => {
                setSplitOverrides(prev => ({ ...prev, [itemId]: toPerson }));
                setSplitMovingItem(null);
                await saveSplitField('overrides', itemId, toPerson);
            };

            // Works out one person's new list, shows it, and returns it to save.
            const changeSplitWriteIns = (personName, change) => {
                const nextForPerson = change(splitWriteInsRef.current[personName] || []);
                splitWriteInsRef.current = { ...splitWriteInsRef.current, [personName]: nextForPerson };
                setSplitWriteIns(prev => ({ ...prev, [personName]: nextForPerson }));
                return nextForPerson;
            };

            const addSplitWriteIn = async (personName) => {
                if (splitLocked) return;
                const input = (splitWriteInValues[personName] || "").trim();
                if (!input) return;
                const newId = "sw-" + personName + "-" + Date.now();
                const nextForPerson = changeSplitWriteIns(personName, list => [...list, { id: newId, name: input, count: 0 }]);
                setSplitWriteInValues(prev => ({ ...prev, [personName]: "" }));
                await saveSplitField('writeIns', personName, nextForPerson);
            };

            const removeSplitWriteIn = async (personName, itemId) => {
                if (splitLocked) return;
                const nextForPerson = changeSplitWriteIns(personName, list => list.filter(i => i.id !== itemId));
                await saveSplitField('writeIns', personName, nextForPerson);
            };

            const updateSplitWriteInCount = async (personName, itemId, newCount) => {
                if (splitLocked) return;
                const nextForPerson = changeSplitWriteIns(personName, list => list.map(i => i.id === itemId ? { ...i, count: newCount } : i));
                await saveSplitField('writeIns', personName, nextForPerson);
            };

            const toggleCatCollapse = (key) => {
                setCollapsedCats(prev => ({ ...prev, [key]: !prev[key] }));
            };

            // Parse pack string to total units for price-per-unit comparison
            const parsePackToUnits = (pack) => {
                if (!pack) return null;
                const p = pack.trim().toUpperCase();
                let m;
                // Direct weight: '50lb', '30 LB'
                m = p.match(/^(\d+\.?\d*)\s*(LB|LBS?)$/); if (m) return { total: parseFloat(m[1]), unit: "lb" };
                if (p === "LB") return { total: 1, unit: "lb" };
                if (p === "EA") return { total: 1, unit: "ea" };
                // Multiplied lb packs: '4/19 LBA', '3/17#AVG', '5/10#UP', '2/5 LB'
                m = p.match(/^(\d+)[/xX](\d+\.?\d*)\s*(LB|LBA|LBS?|#AVG|#UP|#)/); if (m) return { total: parseFloat(m[1]) * parseFloat(m[2]), unit: "lb" };
                // '5x5lb', '6/5lb'
                m = p.match(/^(\d+)[/xX](\d+\.?\d*)\s*LBS?$/); if (m) return { total: parseFloat(m[1]) * parseFloat(m[2]), unit: "lb" };
                // Gallons: '4/1 GA', '5 GA', '9/0.5GAL', '5gal'
                m = p.match(/^(\d+)[/xX](\d+\.?\d*)\s*GA[L]?$/); if (m) return { total: parseFloat(m[1]) * parseFloat(m[2]), unit: "gal" };
                m = p.match(/^(\d+\.?\d*)\s*GA[L]?$/); if (m) return { total: parseFloat(m[1]), unit: "gal" };
                // Liters: '5 LT'
                m = p.match(/^(\d+\.?\d*)\s*LT$/); if (m) return { total: parseFloat(m[1]), unit: "lt" };
                // Ounce packs to lb: '120/1.5 OZ', '48/3 OZ'
                m = p.match(/^(\d+)[/xX](\d+\.?\d*)\s*OZ$/); if (m) return { total: parseFloat(m[1]) * parseFloat(m[2]) / 16, unit: "lb" };
                // Count packs: '12/500 CT', '200 EA', '12/100 EA'
                m = p.match(/^(\d+)[/xX](\d+)\s*(CT|EA)$/); if (m) return { total: parseFloat(m[1]) * parseFloat(m[2]), unit: "ct" };
                m = p.match(/^(\d+)\s*(CT|EA)$/); if (m) return { total: parseFloat(m[1]), unit: "ct" };
                // Simple count: '1000', '400pc', '500pk', '2500p'
                m = p.match(/^(\d+)\s*(PC|PK|P|SET)?$/); if (m) return { total: parseFloat(m[1]), unit: "ct" };
                // Multiplied without unit: '10/25', '4x125'
                m = p.match(/^(\d+)[/xX](\d+)$/); if (m) return { total: parseFloat(m[1]) * parseFloat(m[2]), unit: "ct" };
                // '80/550CT', '1/500CT'
                m = p.match(/^(\d+)[/xX](\d+)\s*CT$/); if (m) return { total: parseFloat(m[1]) * parseFloat(m[2]), unit: "ct" };
                // Quarts: '12/1 QT'
                m = p.match(/^(\d+)[/xX](\d+\.?\d*)\s*QT$/); if (m) return { total: parseFloat(m[1]) * parseFloat(m[2]) * 0.25, unit: "gal" };
                // Rolls: '6 RL'
                m = p.match(/^(\d+)\s*RL$/); if (m) return { total: parseFloat(m[1]), unit: "rl" };
                // Feet: '3/1150FT'
                m = p.match(/^(\d+)[/xX](\d+)\s*FT$/); if (m) return { total: parseFloat(m[1]) * parseFloat(m[2]), unit: "ft" };
                // '1/40 LB'
                m = p.match(/^(\d+)[/xX](\d+\.?\d*)\s*LB$/); if (m) return { total: parseFloat(m[1]) * parseFloat(m[2]), unit: "lb" };
                return null;
            };

            // Get live scraped price for an inventory item (uses reverse lookup from Sysco matching)
            const getLivePrice = (itemId) => {
                const data = invToSyscoPrice[itemId];
                if (!data || !data.price) return null;
                return data;
            };

            // Get vendor option label with live price if available
            const getVendorOptionLabel = (vo, itemId) => {
                const live = getLivePrice(itemId);
                if (live && live.price) return `${vo.vendor} ($${live.price.toFixed(2)} LIVE)`;
                if (vo.price != null) return `${vo.vendor} ($${vo.price.toFixed(2)})`;
                return vo.vendor;
            };

            // Strip Sysco and US Foods out of the per-item vendorOptions list — those
            // entries carried hardcoded prices from inventory.js that can drift out of
            // sync with what the scrapers pull in. The live-price chips below already
            // show the right Sysco/US Foods prices, so the dropdown only needs to
            // surface the non-scraped vendors (Restaurant Depot, STL Wholesale, Pan
            // Asia, Jays, etc.) that the user actually has to pick between.
            const nonScrapedVendorOptions = (vendorOptions) => {
                if (!Array.isArray(vendorOptions)) return [];
                return vendorOptions.filter(vo => {
                    const v = (vo?.vendor || "").toLowerCase().replace(/\s+/g, "");
                    return v !== "sysco" && v !== "usfoods";
                });
            };

            // Render live price badge for an item — now shows ALL matched vendors so the
            // person placing the order can compare prices at a glance. The cheapest vendor
            // is highlighted; ties or matched-but-pricier vendors render dimmer.
            const renderLivePriceBadge = (itemId, item) => {
                const list = invToVendorPrices[itemId];
                const hasScraped = list && list.length > 0;
                // Trusted price from the new item_prices engine (manual / receipt / …).
                const priceDoc = itemPrices[itemId];
                // Pin to the item's USUAL vendor (Andrew 2026-08-31): a one-off
                // purchase elsewhere no longer flips the shown price.
                const usualVendor = item?.preferredVendor || item?.vendor || item?.supplier || null;
                const trusted = priceDoc ? resolveTrustedPrice(priceDoc, { preferredVendor: usualVendor }) : null;
                const esLang = language === 'es';
                // Unchanged behavior for non-admins with no prices at all.
                if (!trusted && !hasScraped && !currentIsAdmin) return null;
                const srcLabel = trusted ? ((PRICE_SOURCE_LABEL[trusted.source] || {})[esLang ? 'es' : 'en'] || trusted.source) : '';
                const trustedCls = trusted && (trusted.source === 'manual' || trusted.source === 'invoice')
                    ? 'bg-emerald-100 text-emerald-800 border border-emerald-300'
                    : trusted && trusted.source === 'legacy_scraped'
                    ? 'bg-amber-50 text-amber-800 border border-amber-200'
                    : 'bg-gray-100 text-gray-700 border border-gray-200';
                return (
                    <span className="inline-flex items-center gap-1 flex-wrap">
                        {/* Trusted price chip (new pricing system) */}
                        {trusted && (
                            <span className={`text-xs px-1.5 py-0.5 rounded font-bold ${trustedCls}`}
                                title={`${srcLabel}${trusted.vendor ? ' · ' + trusted.vendor : ''}`}>
                                💲${Number(trusted.price).toFixed(2)}
                                {trusted.perUnit != null && <span className="opacity-80 ml-0.5">/{trusted.unit}</span>}
                                <span className="opacity-70 ml-1 font-normal">{srcLabel}</span>
                                {/* Off-vendor price (usual vendor has none yet) — say WHOSE
                                    price this is, visibly, not just in the hover tooltip. */}
                                {trusted.fromUsualVendor === false && trusted.vendor && (
                                    <span className="ml-1 font-normal text-indigo-700">· {trusted.vendor}</span>
                                )}
                                {trusted.stale && <span className="ml-1 text-amber-700">⚠</span>}
                            </span>
                        )}
                        {/* Admin-only: set / edit the trusted price */}
                        {currentIsAdmin && (
                            <button type="button" onClick={() => {
                                // M16 class (2026-09-02 whole-app audit): in
                                // 'both' mode a saved price went to phantom
                                // item_prices_both that no store reads.
                                if (storeLocation === 'both') {
                                    toast(language === 'es'
                                        ? 'Elige Webster o Maryland (arriba) para editar precios'
                                        : 'Pick Webster or Maryland (top toggle) to edit prices', { kind: 'error' });
                                    return;
                                }
                                setPriceEditItem(item);
                            }}
                                className="text-xs px-1.5 py-0.5 rounded border border-dashed border-gray-300 text-gray-500 hover:bg-gray-50"
                                title={esLang ? 'Fijar precio confiable' : 'Set trusted price'}>
                                {trusted ? '✎' : (esLang ? '💲 Fijar' : '💲 Set price')}
                            </button>
                        )}
                        {/* Legacy scraped vendor badges — DEPRECATED (frozen scraper data).
                            Kept for continuity; Phase 3 removes them once receipts/manual
                            prices cover the items. */}
                        {hasScraped && list.map((p, i) => {
                            const isCheapest = i === 0 && list.length > 1;
                            const isOnly = list.length === 1;
                            const hasSalePrice = p.originalPrice && p.originalPrice !== p.price;
                            const cls = isCheapest ? "bg-green-200 text-green-900 border border-green-400 font-bold"
                                       : isOnly ? "bg-green-100 text-green-700 font-bold"
                                       : "bg-gray-100 text-gray-600";
                            return (
                                <span key={p.vendor + p.vendorId} className={`text-xs px-1.5 py-0.5 rounded ${cls}`}
                                    title={`${p.vendor}: ${p.name || ""} | Pack: ${p.pack || "?"} | #${p.vendorId}`}>
                                    {isCheapest && "🏆 "}{p.vendor}
                                    {hasSalePrice && <span className="line-through text-gray-400 ml-1">${p.originalPrice.toFixed(2)}</span>}
                                    <span className="ml-1">${p.price.toFixed(2)}</span>
                                    {p.pack && <span className="opacity-75 ml-1">/{p.pack}</span>}
                                </span>
                            );
                        })}
                    </span>
                );
            };

            // Find cheapest vendor by price per unit (not just raw price)
            const findCheapest = (item) => {
                if (!item.vendorOptions || item.vendorOptions.length < 2) return null;
                const withPrices = item.vendorOptions.filter(vo => vo.price && vo.price > 0);
                if (withPrices.length < 2) return null;
                // Calculate price per unit for each vendor
                const rated = withPrices.map(vo => {
                    const parsed = parsePackToUnits(vo.pack);
                    const perUnit = parsed && parsed.total > 0 ? vo.price / parsed.total : null;
                    return { ...vo, perUnit, unitType: parsed ? parsed.unit : null };
                });
                // Only compare vendors with the same unit type, or fallback to raw price
                const prefVendor = item.preferredVendor || item.vendor || "";
                const prefOption = rated.find(r => r.vendor === prefVendor);
                if (!prefOption) return null;
                // Find cheapest per-unit among same-unit vendors
                let cheapest = null;
                if (prefOption.perUnit !== null) {
                    const sameUnit = rated.filter(r => r.unitType === prefOption.unitType && r.perUnit !== null);
                    if (sameUnit.length > 1) {
                        sameUnit.sort((a, b) => a.perUnit - b.perUnit);
                        if (sameUnit[0].vendor !== prefVendor && sameUnit[0].perUnit < prefOption.perUnit * 0.95) {
                            cheapest = sameUnit[0];
                        }
                    }
                } else {
                    // No pack info — compare raw prices
                    const others = rated.filter(r => r.vendor !== prefVendor);
                    others.sort((a, b) => a.price - b.price);
                    if (others.length > 0 && others[0].price < (prefOption.price || Infinity) * 0.95) {
                        cheapest = others[0];
                    }
                }
                return cheapest;
            };

            // Vendor-grouped print — Andrew 2026-05-22. Sister of
            // printInventory below. Instead of one comparison table
            // with all vendor columns side-by-side, this prints ONE
            // section per vendor, listing only the items the manager
            // assigned to that vendor in the cart's vendor-toggle
            // bar. Items without an explicit cartVendorOverride fall
            // back to their item.preferredVendor. Items with no vendor
            // at all go into an "Unassigned" section at the end so
            // they're not silently dropped.
            const printOrderByVendor = () => {
                // Local HTML escape — same as the one in printInventory below.
                const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","'":"&#39;"}[c]));
                const findVendorEntry = (vendor, vendorId) => {
                    const src = vendor === "sysco"
                        ? (syscoPricingData?.sorted || [])
                        : (usfoodsPricingData?.sorted || []);
                    const found = src.find(([k]) => k === vendorId);
                    return found ? found[1] : null;
                };
                // Build rows with effective vendor (override > preferred).
                const rows = [];
                const itemLookup = new Map();
                for (const cat of INVENTORY_CATEGORIES) {
                    for (const item of (cat.items || [])) {
                        itemLookup.set(item.id, { item, categoryName: cat.name });
                    }
                }
                for (const cat of customInventory) {
                    for (const item of (cat.items || [])) {
                        itemLookup.set(item.id, { item, categoryName: cat.name });
                    }
                }
                Object.entries(inventory).forEach(([id, rawQty]) => {
                    const qty = Number(rawQty) || 0;
                    if (qty <= 0) return;
                    const lookup = itemLookup.get(id);
                    if (!lookup) return;
                    const { item, categoryName } = lookup;
                    // Effective vendor — override wins, else normalize the
                    // item's preferredVendor onto the canonical 8-vendor list.
                    const vendor = cartVendorOverride[id]
                        || normalizeVendor(item.preferredVendor || item.vendor || '');
                    rows.push({
                        id,
                        name: language === "es" && item.nameEs ? item.nameEs : item.name,
                        category: categoryName,
                        qty,
                        pack: item.pack || '',
                        vendor,
                    });
                });
                Object.entries(vendorCounts).forEach(([key, qty]) => {
                    if (qty <= 0) return;
                    const [v, vendorId] = key.split(":");
                    const data = findVendorEntry(v, vendorId);
                    const vendorName = v === "sysco" ? "Sysco" : "US Foods";
                    // 2026-07-27 (audit O1) — no vendor_prices data yet? Print a
                    // placeholder row instead of silently omitting an item the
                    // cart bar counted (the vendor + item # still identify it).
                    rows.push({
                        id: key,
                        name: data ? (data.name || `${vendorName} #${vendorId}`) : `${vendorName} #${vendorId} (?)`,
                        category: (data && data.category) || 'Other',
                        qty,
                        pack: (data && data.pack) || '',
                        vendor: cartVendorOverride[key] || vendorName,
                    });
                });
                if (rows.length === 0) {
                    toast(language === "es" ? "El carrito está vacío." : "Cart is empty.");
                    return;
                }
                // Group by vendor.
                const groups = new Map();
                for (const r of rows) {
                    const v = r.vendor || (language === 'es' ? 'Sin asignar' : 'Unassigned');
                    if (!groups.has(v)) groups.set(v, []);
                    groups.get(v).push(r);
                }
                // Sort vendors by canonical-list position; anything not
                // on the list ("Unassigned" string from above) goes last.
                const canonicalOrder = INVENTORY_VENDORS.reduce((m, v, i) => { m[v] = i; return m; }, {});
                const vendorOrder = [...groups.keys()].sort((a, b) => {
                    const ai = canonicalOrder[a] ?? 999;
                    const bi = canonicalOrder[b] ?? 999;
                    if (ai !== bi) return ai - bi;
                    return a.localeCompare(b);
                });
                const dateLabel = new Date().toLocaleString();
                const titleName = language === 'es' ? 'Pedido Por Proveedor' : 'Order By Vendor';
                let html = `<!DOCTYPE html><html><head><title>DD Mau — ${esc(titleName)}</title>
                <style>
                    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; padding: 20px; color: #222; max-width: 800px; margin: 0 auto; }
                    h1 { font-size: 20px; margin-bottom: 4px; color: #2a5d31; }
                    .subtitle { font-size: 12px; color: #666; margin-bottom: 16px; }
                    .vendor-header { background: #2a5d31; color: white; padding: 10px 14px; font-weight: bold; font-size: 16px; margin-top: 22px; border-radius: 8px 8px 0 0; display: flex; justify-content: space-between; align-items: center; }
                    table { width: 100%; border-collapse: collapse; margin-bottom: 12px; }
                    th { background: #e5ecdf; text-align: left; padding: 7px 11px; font-size: 11px; color: #2a5d31; border: 1px solid #c4cfb9; }
                    td { padding: 6px 11px; font-size: 13px; border: 1px solid #ddd; }
                    tr:nth-child(even) { background: #fafaf6; }
                    .qty { text-align: center; font-weight: bold; font-size: 15px; width: 56px; }
                    .pack { color: #666; font-size: 11px; }
                    .cat-label { color: #999; font-size: 10px; }
                    .check { width: 30px; text-align: center; color: #ccc; font-weight: bold; font-size: 16px; }
                    .no-print { position: sticky; top: 0; z-index: 1000; background: #2a5d31; padding: 10px; text-align: center; box-shadow: 0 2px 8px rgba(0,0,0,.3) }
                    .no-print button { padding: 12px 24px; font-size: 16px; font-weight: bold; border: none; border-radius: 8px; cursor: pointer; margin: 0 6px; }
                    .btn-print { background: white; color: #2a5d31; } .btn-close { background: #ff4444; color: white; }
                    @media print { body { padding: 10px; } h1 { font-size: 16px; } .no-print { display: none !important; } .vendor-header { page-break-before: auto; } }
                </style></head><body>`;
                html += `<div class="no-print"><button class="btn-close" onclick="try{window.close()}catch(e){}">✕ ${language === "es" ? "Cerrar" : "Close"}</button><button class="btn-print" onclick="window.print()">🖨️ ${language === "es" ? "Imprimir" : "Print"}</button></div>`;
                html += `<h1>🍜 DD Mau — ${esc(titleName)}</h1>`;
                html += `<div class="subtitle">${esc(dateLabel)} · ${rows.length} ${language === 'es' ? 'artículos en' : 'items across'} ${vendorOrder.length} ${language === 'es' ? 'proveedores' : 'vendors'}</div>`;
                for (const v of vendorOrder) {
                    const items = groups.get(v).sort((a, b) => a.name.localeCompare(b.name));
                    const totalQty = items.reduce((s, r) => s + r.qty, 0);
                    html += `<div class="vendor-header"><span>📞 ${esc(v)}</span><span style="font-size:13px;font-weight:600;opacity:0.85">${items.length} ${language === 'es' ? 'artículos' : 'items'} · ${totalQty} ${language === 'es' ? 'total' : 'total'}</span></div>`;
                    html += `<table><thead><tr><th>${language === 'es' ? 'Artículo' : 'Item'}</th><th style="width:56px">${language === 'es' ? 'Cant.' : 'Qty'}</th><th>${language === 'es' ? 'Pack' : 'Pack'}</th><th style="width:30px">✓</th></tr></thead><tbody>`;
                    for (const r of items) {
                        html += `<tr><td>${esc(r.name)} <span class="cat-label">${esc(r.category || '')}</span></td><td class="qty">${r.qty}</td><td class="pack">${esc(r.pack || '')}</td><td class="check">☐</td></tr>`;
                    }
                    html += `</tbody></table>`;
                }
                html += `</body></html>`;
                if (window?.Capacitor?.isNativePlatform?.()) { printViaNative(html, 'DD Mau Order Guide'); return; }
                const win = window.open('', '_blank');
                if (!win) { toast(language === 'es' ? "Permitir ventanas emergentes." : "Allow pop-ups to print."); return; }
                win.document.write(html);
                win.document.close();
                win.focus();
                setTimeout(() => win.print(), 300);
            };

            const printInventory = () => {
                // 2026-12-12 review: the whole sheet was English-only.
                const pes = language === "es";
                const pt = (en, es) => (pes ? es : en);
                // Build the same row structure the cart modal uses, then print it as a
                // single comparison table with all vendor prices side-by-side. Matches
                // what the user sees on screen so the printed sheet is unambiguous.
                const findVendorEntry = (vendor, vendorId) => {
                    const src = vendor === "sysco"
                        ? (syscoPricingData?.sorted || [])
                        : (usfoodsPricingData?.sorted || []);
                    const found = src.find(([k]) => k === vendorId);
                    return found ? found[1] : null;
                };
                // 2026-05-20 — Mirror the cart-modal build so the print
                // sheet shows everything the cart shows. Walk every counted
                // id, not just the active list.
                const rows = [];
                const itemLookup = new Map();
                for (const cat of INVENTORY_CATEGORIES) {
                    for (const item of (cat.items || [])) {
                        itemLookup.set(item.id, { item, categoryName: (pes && cat.nameEs) ? cat.nameEs : cat.name });
                    }
                }
                for (const cat of customInventory) {
                    for (const item of (cat.items || [])) {
                        itemLookup.set(item.id, { item, categoryName: (pes && cat.nameEs) ? cat.nameEs : cat.name });
                    }
                }
                Object.entries(inventory).forEach(([id, rawQty]) => {
                    const qty = Number(rawQty) || 0;
                    if (qty <= 0) return;
                    // By-person filter (2026-08-12): the printed sheet matches
                    // the on-screen selection — pick a person, print ONLY
                    // their items. (Vendor-only rows below carry no count
                    // stamps, so they're skipped entirely under a person
                    // filter rather than misattributed.)
                    if (invPersonFilter && !invPersonMatches(id)) return;
                    const lookup = itemLookup.get(id);
                    if (!lookup) return;
                    const { item, categoryName } = lookup;
                    rows.push({
                        kind: "master",
                        name: (pes && item.nameEs) ? item.nameEs : item.name,
                        category: categoryName,
                        qty,
                        vendorPrices: invToVendorPrices[item.id] || [],
                        pack: item.pack,
                        // Who counted it and when — Andrew 2026-07-31 wanted the
                        // stamp on the printed sheet too, not just on screen, so
                        // whoever places the order can see who to ask about a
                        // line. Vendor-only rows below have no countMeta.
                        stamp: formatCountStampLines(invCountMeta[item.id]),
                    });
                });
                Object.entries(vendorCounts).forEach(([key, qty]) => {
                    if (qty <= 0) return;
                    // Vendor-only rows carry no count stamps — under a person
                    // filter they can't be attributed, so leave them off that
                    // person's sheet (2026-08-12).
                    if (invPersonFilter) return;
                    const [vendor, vendorId] = key.split(":");
                    const data = findVendorEntry(vendor, vendorId);
                    const vendorName = vendor === "sysco" ? "Sysco" : "US Foods";
                    // 2026-07-27 (audit O1) — no vendor_prices data yet? Print a
                    // placeholder row (null price renders as "—") instead of
                    // silently omitting an item the cart bar counted.
                    rows.push({
                        kind: "vendor-only",
                        name: data ? (data.name || `${vendorName} #${vendorId}`) : `${vendorName} #${vendorId} (?)`,
                        category: (data && data.category) || pt("Other", "Otro"),
                        qty,
                        vendorPrices: [{ vendor: vendorName, vendorId, price: data ? data.price : null, pack: data ? data.pack : null }],
                        pack: data ? data.pack : null,
                        vendorOnlyOrigin: vendorName,
                    });
                });
                rows.sort((a, b) =>
                    (a.category || "").localeCompare(b.category || "") ||
                    (a.name || "").localeCompare(b.name || ""));

                if (rows.length === 0) {
                    toast(language === "es" ? "El carrito está vacío." : "Cart is empty.");
                    return;
                }

                // Distinct vendors with at least one price across all rows
                const vendorSet = new Set();
                rows.forEach(r => r.vendorPrices.forEach(p => p.price != null && vendorSet.add(p.vendor)));
                const vendorList = Array.from(vendorSet).sort();

                // Per-vendor totals (if all bought from this vendor)
                const vendorTotals = {};
                vendorList.forEach(v => vendorTotals[v] = { lineTotal: 0, items: 0, missing: 0 });
                rows.forEach(r => {
                    vendorList.forEach(v => {
                        const p = r.vendorPrices.find(vp => vp.vendor === v);
                        if (p && p.price) {
                            vendorTotals[v].lineTotal += r.qty * p.price;
                            vendorTotals[v].items += 1;
                        } else {
                            vendorTotals[v].missing += 1;
                        }
                    });
                });

                // Best mix: pick cheapest available vendor per row
                let bestMixSum = 0;
                let uncovered = 0;
                const bestMixByVendor = {};
                vendorList.forEach(v => bestMixByVendor[v] = { lineTotal: 0, items: 0 });
                rows.forEach(r => {
                    const cheapest = r.vendorPrices.find(p => p.price != null);
                    if (cheapest) {
                        bestMixSum += r.qty * cheapest.price;
                        if (!bestMixByVendor[cheapest.vendor]) bestMixByVendor[cheapest.vendor] = { lineTotal: 0, items: 0 };
                        bestMixByVendor[cheapest.vendor].lineTotal += r.qty * cheapest.price;
                        bestMixByVendor[cheapest.vendor].items += 1;
                    } else {
                        uncovered += 1;
                    }
                });

                const totalQty = rows.reduce((s, r) => s + r.qty, 0);
                const now = new Date();
                const dateStr = now.toLocaleDateString(pes ? "es-MX" : "en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric" });
                const timeStr = now.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
                const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","'":"&#39;"}[c]));

                let html = `<html lang="${pes ? 'es' : 'en'}"><head><meta charset="utf-8"><title>${pt('DD Mau Order', 'Pedido DD Mau')} - ${dateStr}</title><style>
                    body{font-family:Arial,sans-serif;max-width:1100px;margin:0 auto;padding:20px;color:#333}
                    h1{font-size:20px;color:#2F5496;margin-bottom:4px}
                    .meta{font-size:12px;color:#888;margin-bottom:16px}
                    table{width:100%;border-collapse:collapse;margin-bottom:16px}
                    th{background:#D6E4F0;padding:6px 8px;text-align:left;font-size:11px;color:#2F5496;border:1px solid #999}
                    th.num{text-align:right} th.qty{text-align:center}
                    td{padding:6px 8px;font-size:12px;border:1px solid #ddd;vertical-align:top}
                    td.qty{text-align:center;font-weight:bold;font-size:14px}
                    td.num{text-align:right}
                    td.cheap{background:#dcfce7;font-weight:bold;color:#15803d}
                    td.miss{color:#bbb;text-align:right}
                    .vendor-only{background:#fff7ed}
                    .badge{display:inline-block;font-size:9px;font-weight:bold;padding:1px 4px;border-radius:3px;margin-right:4px;border:1px solid}
                    .badge.sysco{background:#dbeafe;color:#1d4ed8;border-color:#93c5fd}
                    .badge.usfoods{background:#fed7aa;color:#9a3412;border-color:#fdba74}
                    .cat{font-size:9px;color:#888;display:block}
                    .stamp{font-size:9px;color:#15803d;display:block;margin-top:1px}
                    .totals-block{border:2px solid #2F5496;border-radius:6px;padding:12px;margin-top:16px;page-break-inside:avoid}
                    .totals-title{font-size:11px;font-weight:bold;text-transform:uppercase;color:#666;margin-bottom:6px;letter-spacing:0.5px}
                    .totals-row{display:flex;justify-content:space-between;padding:3px 0;font-size:13px}
                    .totals-grand{border-top:2px solid #2F5496;margin-top:8px;padding-top:8px;font-size:16px;font-weight:bold;color:#15803d}
                    .savings{color:#15803d;font-size:11px;margin-top:6px}
                    .uncov{color:#a16207;font-size:11px;margin-top:6px}
                    .no-print{position:sticky;top:0;z-index:1000;background:#2F5496;padding:10px;text-align:center;box-shadow:0 2px 8px rgba(0,0,0,.3)}
                    .no-print button{padding:12px 24px;font-size:16px;font-weight:bold;border:none;border-radius:8px;cursor:pointer;margin:0 6px}
                    .btn-print{background:white;color:#2F5496} .btn-close{background:#ff4444;color:white}
                    @media print{body{padding:10px}h1{font-size:16px}.no-print{display:none !important}}
                </style></head><body>`;
                html += `<div class="no-print"><button class="btn-close" onclick="try{window.close()}catch(e){} setTimeout(function(){if(!window.closed){window.location.href='https://app.ddmaustl.com/'}},300)">✕ ${pt('Close', 'Cerrar')}</button><button class="btn-print" onclick="window.print()">🖨️ ${pt('Print', 'Imprimir')}</button></div>`;
                html += `<h1>${pt('DD Mau Order Sheet', 'Hoja de Pedido DD Mau')}</h1>`;
                html += `<div class="meta">${esc(dateStr)} ${pt('at', 'a las')} ${esc(timeStr)} &mdash; ${esc(storeLocation)} &mdash; ${rows.length} ${pt('items', 'artículos')}, ${totalQty} ${pt('total', 'en total')}${invPersonFilter ? ` &mdash; ${pt('items added by', 'agregados por')} ${esc(invPersonFilter)}` : ''}</div>`;

                // Comparison table
                html += `<table><thead><tr>`;
                html += `<th>${pt('Item', 'Artículo')}</th><th class="qty" style="width:50px">${pt('Qty', 'Cant.')}</th>`;
                vendorList.forEach(v => {
                    html += `<th class="num" style="width:120px">${esc(v)}</th>`;
                });
                html += `<th class="qty" style="width:30px">✓</th></tr></thead><tbody>`;

                rows.forEach(r => {
                    const cheapestVendor = r.vendorPrices.find(p => p.price != null)?.vendor;
                    const isVO = r.kind === "vendor-only";
                    const trClass = isVO ? ' class="vendor-only"' : "";
                    html += `<tr${trClass}><td>`;
                    if (isVO && r.vendorOnlyOrigin) {
                        const cls = r.vendorOnlyOrigin === "Sysco" ? "sysco" : "usfoods";
                        html += `<span class="badge ${cls}">${esc(r.vendorOnlyOrigin)}</span>`;
                    }
                    html += esc(r.name);
                    html += `<span class="cat">${esc(r.category)}${r.pack ? " · " + esc(r.pack) : ""}</span>`;
                    // Who counted it + when (Andrew 2026-07-31). Its own line so
                    // it survives the column squeeze when several vendors are
                    // priced, and prints in gray so it reads as provenance
                    // rather than part of the order.
                    if (r.stamp) {
                        // One line per person — the stamp is newline-separated.
                        for (const line of String(r.stamp).split("\n")) {
                            if (line) html += `<span class="stamp">${"✓"} ${esc(line)}</span>`;
                        }
                    }
                    html += `</td><td class="qty">${r.qty}</td>`;
                    vendorList.forEach(v => {
                        const p = r.vendorPrices.find(vp => vp.vendor === v);
                        if (!p || p.price == null) {
                            html += `<td class="miss">—</td>`;
                        } else {
                            const isCheapest = v === cheapestVendor && r.vendorPrices.filter(vp => vp.price != null).length > 1;
                            const cls = isCheapest ? "cheap" : "num";
                            const lineTotal = r.qty * p.price;
                            html += `<td class="${cls}">$${p.price.toFixed(2)}<br><span style="font-size:10px;color:#666">= $${lineTotal.toFixed(2)}${p.pack ? " · " + esc(p.pack) : ""}</span></td>`;
                        }
                    });
                    html += `<td></td></tr>`;
                });
                html += `</tbody></table>`;

                // Totals block
                html += `<div class="totals-block">`;
                html += `<div class="totals-title">${pt('If you order all from one vendor', 'Si pides todo a un proveedor')}</div>`;
                vendorList.forEach(v => {
                    html += `<div class="totals-row"><span><strong>${esc(v)}</strong></span><span><strong>$${vendorTotals[v].lineTotal.toFixed(2)}</strong> &middot; ${vendorTotals[v].items} ${pt('items', 'artículos')}${vendorTotals[v].missing > 0 ? ` &middot; ${vendorTotals[v].missing} ${pt('missing', 'sin precio')}` : ""}</span></div>`;
                });
                html += `<div class="totals-title" style="margin-top:14px">${pt('Best mix (cheapest per item)', 'Mejor combinación (lo más barato por artículo)')}</div>`;
                Object.keys(bestMixByVendor).filter(v => bestMixByVendor[v].items > 0).forEach(v => {
                    html += `<div class="totals-row"><span><strong>${esc(v)}</strong></span><span><strong>$${bestMixByVendor[v].lineTotal.toFixed(2)}</strong> &middot; ${bestMixByVendor[v].items} ${pt('items', 'artículos')}</span></div>`;
                });
                html += `<div class="totals-row totals-grand"><span>${pt('Total', 'Total')}</span><span>$${bestMixSum.toFixed(2)}</span></div>`;
                if (uncovered > 0) {
                    html += `<div class="uncov">⚠ ${uncovered} ${pt('item(s) have no live vendor price', 'artículo(s) sin precio del proveedor')}</div>`;
                }
                const cheapestSingle = vendorList.reduce((min, v) => {
                    if (vendorTotals[v].missing > 0) return min;
                    if (min === null) return v;
                    return vendorTotals[v].lineTotal < vendorTotals[min].lineTotal ? v : min;
                }, null);
                if (cheapestSingle && bestMixSum < vendorTotals[cheapestSingle].lineTotal) {
                    const saved = vendorTotals[cheapestSingle].lineTotal - bestMixSum;
                    html += `<div class="savings">💰 ${pt(`Saves $${saved.toFixed(2)} by splitting between vendors (vs all-${esc(cheapestSingle)})`, `Ahorra $${saved.toFixed(2)} dividiendo entre proveedores (vs todo en ${esc(cheapestSingle)})`)}</div>`;
                }
                html += `</div>`;

                html += `</body></html>`;
                if (window?.Capacitor?.isNativePlatform?.()) { printViaNative(html, 'DD Mau Inventory'); return; }
                const w = window.open("", "_blank");
                if (!w) {
                    toast(language === "es" ? "Por favor permita ventanas emergentes para imprimir." : "Please allow pop-ups to print.");
                    return;
                }
                w.document.write(html);
                w.document.close();
                w.print();
            };

            const changePreferredVendor = async (catIdx, itemIdx, newVendor) => {
                const item = customInventory[catIdx]?.items[itemIdx];
                if (!item) return;
                const oldVendor = item.preferredVendor || item.vendor || "";
                if (newVendor === oldVendor) return;
                const now = new Date();
                const logEntry = {
                    itemName: item.name,
                    itemId: item.id,
                    from: oldVendor,
                    to: newVendor,
                    changedBy: staffName,
                    date: now.toISOString(),
                    dateStr: now.toLocaleDateString("en-US", { month: "short", day: "numeric" }) + " " + now.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
                };
                const targetId = item.id;
                // Race-safe inventory update — target by ID against the live list
                // (2026-09-23: the category too — it was matched by position).
                await mutateInventory((live, data) => {
                    const r = planItemPatch({ list: live, id: targetId, patch: { preferredVendor: newVendor } }, catalogCtx(data));
                    return r.error ? live : r.customInventory;
                });
                // Race-safe log append. The previous code did
                //   newLog = [entry, ...localLog].slice(0,50)
                //   setDoc({ log: newLog })
                // — which lost simultaneous writes from the other tablet (last
                // writer wins, the first entry vanishes). Now we transactionally
                // read the live log, prepend our entry, cap to 50, write back.
                try {
                    const logRef = doc(db, "ops", "vendorLog_" + storeLocation);
                    await runTransaction(db, async (txn) => {
                        const snap = await txn.get(logRef);
                        const liveLog = (snap.exists() && Array.isArray(snap.data()?.log)) ? snap.data().log : [];
                        const merged = [logEntry, ...liveLog].slice(0, 50);
                        txn.set(logRef, { log: merged }, { merge: true });
                    });
                } catch (err) {
                    console.error("Error saving vendor log:", err);
                }
            };

            // Get tasks for current side + period
            // 2026-08-19: assignees are DAY-AWARE — a task can be assigned to
            // several people with each person on their own days (assignDays,
            // set in Admin → Planner). These helpers answer for TODAY, which
            // is what the whole board / columns / alarms are about. The edit
            // modal still reads item.assignTo raw (everyone on the task).
            const isAssignedTo = (task, name) =>
                assigneesOnDay(task, getBusinessDow(), getTodayKey()).includes(name);
            // Helper: get TODAY's assignees as array
            const getAssignees = (task) => {
                return assigneesOnDay(task, getBusinessDow(), getTodayKey());
            };

            // ── PER-ASSIGNEE COMPLETION ─────────────────────────────────
            // Andrew 2026-05-28: "the tasks that has 2 staff connected to
            // it they both have to be able to click... master say 1/2
            // complete or 0/2 or 2/2 and the task one each staff member
            // turns green on there own list when complete not until
            // they do it. and not when the other staff does it."
            //
            // Key format: `${prefix}${taskId}__doneBy__${name}` stores
            // the localized time string when assignee marks the task
            // complete. Absent key = not done by that assignee. The
            // legacy `${prefix}${taskId}` boolean is kept in sync as
            // "all assignees done" so existing isTaskComplete + stats
            // continue to work without changes.
            // Sanitize the assignee name into a safe Firestore field
            // segment — Firestore field paths split on `.` and choke
            // on spaces / dots / brackets when written via the dotted-
            // path syntax in updateDoc(). Andrew 2026-05-29: "the tasks
            // they the staff finished isnt turning green on there own
            // list." Root cause: keys like `__doneBy__Yuly Guerrero`
            // had a space, the optimistic local update succeeded but
            // the Firestore write rejected the path, so the snapshot
            // round-trip reverted the row. Replacing non-alnum chars
            // with underscore guarantees the field name is a valid
            // path segment.
            const sanitizeForKey = (s) => String(s || '').replace(/[^a-zA-Z0-9_]/g, '_');
            const assigneeDoneKey = (taskId, name) =>
                `${currentPrefix}${taskId}__doneBy__${sanitizeForKey(name)}`;
            const isDoneForAssignee = (task, name) =>
                !!checks[assigneeDoneKey(task.id, name)];
            // `precomputedAssignees` (optional): renderChecklist builds a
            // per-render Map(taskId → today's assignees) so per-row calls
            // don't re-run the Intl-heavy assigneesOnDay matcher (2026-08-25
            // perf audit). Behavior is identical when omitted.
            const getAssigneeProgress = (task, precomputedAssignees) => {
                const list = precomputedAssignees || getAssignees(task);
                if (list.length === 0) return { done: 0, total: 0 };
                const done = list.filter(n => !!checks[assigneeDoneKey(task.id, n)]).length;
                return { done, total: list.length };
            };
            // Toggle one assignee's done state. Recomputes the legacy
            // task-done boolean so old code paths keep working.
            const togglePerAssigneeCheck = async (taskId, assigneeName, parentTask) => {
                const cur = checksRef.current;
                const k = assigneeDoneKey(taskId, assigneeName);
                const wasOn = !!cur[k];
                const newChecks = { ...cur };
                const patch = {};
                if (wasOn) {
                    delete newChecks[k];
                    patch[k] = undefined;
                } else {
                    const timeStr = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
                    newChecks[k] = timeStr;
                    patch[k] = timeStr;
                }
                // Reconcile the legacy task-complete boolean: true iff
                // every assignee is now done. Drives stats + master row
                // "complete" styling without changing existing readers.
                const assignees = getAssignees(parentTask);
                const legacyKey = currentPrefix + taskId;
                if (assignees.length > 0) {
                    const allDone = assignees.every(n => {
                        if (n === assigneeName) return !wasOn;
                        return !!cur[assigneeDoneKey(taskId, n)];
                    });
                    if (allDone) {
                        const ts = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
                        newChecks[legacyKey] = true;
                        newChecks[legacyKey + '_by'] = staffName;
                        newChecks[legacyKey + '_at'] = ts;
                        patch[legacyKey] = true;
                        patch[legacyKey + '_by'] = staffName;
                        patch[legacyKey + '_at'] = ts;
                    } else if (cur[legacyKey]) {
                        // Was previously fully-done, but someone just
                        // unchecked their slot — back to in-progress.
                        delete newChecks[legacyKey];
                        delete newChecks[legacyKey + '_by'];
                        delete newChecks[legacyKey + '_at'];
                        patch[legacyKey] = undefined;
                        patch[legacyKey + '_by'] = undefined;
                        patch[legacyKey + '_at'] = undefined;
                    }
                }
                setChecks(newChecks);
                await writeCheckPatch(patch);
                if (patch[legacyKey] === true) await afterTaskCompleted(taskId, parentTask, newChecks);
                // Two people ticking at the same moment each saw the other as
                // not done, so nobody set the overall "done" (2/2 but still
                // OVERDUE). Re-read the live doc after our write and fix the
                // overall key to match everyone's per-person keys.
                try {
                    if (assignees.length < 2) return;
                    const live = await getDoc(doc(db, "ops", "checklists2_" + checklistLoc));
                    const lc = (live.exists() && live.data()?.checks) || {};
                    const allLive = assignees.every(n => !!lc[assigneeDoneKey(taskId, n)]);
                    if (allLive && !lc[legacyKey]) {
                        const ts = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
                        await writeCheckPatch({ [legacyKey]: true, [legacyKey + '_by']: staffName, [legacyKey + '_at']: ts });
                    } else if (!allLive && lc[legacyKey]) {
                        await writeCheckPatch({ [legacyKey]: undefined, [legacyKey + '_by']: undefined, [legacyKey + '_at']: undefined });
                    }
                } catch (e) { console.warn('shared task re-check failed:', e); }
            };

            // A tap on a task row. Shared task (2+ people) and you're one of
            // them → it ticks YOUR part (the overall check turns on when
            // everyone's done) instead of finishing it for everybody.
            // 2026-12-12 review.
            const tapTask = (item) => {
                const asg = getAssignees(item);
                if (asg.length >= 2 && asg.includes(staffName)) return togglePerAssigneeCheck(item.id, staffName, item);
                return toggleCheckItem(item.id, item);
            };
            const myTaskBox = (item) => {
                const asg = getAssignees(item);
                if (asg.length >= 2 && asg.includes(staffName)) return !!checks[assigneeDoneKey(item.id, staffName)] || !!checks[currentPrefix + item.id];
                return !!checks[currentPrefix + item.id];
            };

            const getCurrentTasks = () => {
                const all = (customTasks[checklistSide] && customTasks[checklistSide][PERIOD_KEY]) || [];
                const hasNoAssign = (t) => !t.assignTo || (Array.isArray(t.assignTo) && t.assignTo.length === 0);
                // Tag each task with its original index so edit/delete still works after filtering
                let tagged = all.map((t, i) => ({...t, _origIdx: i}));
                // Recurrence filter — only show tasks matching today's day-of-week.
                // In edit mode, show all so admins can set recurrence on any task.
                if (!editMode) {
                    const today = new Date();
                    tagged = tagged.filter(t => taskShowsToday(t, today));
                }
                // Category filter — applied to both staff and admin views
                if (categoryFilter && categoryFilter !== "all") {
                    tagged = tagged.filter(t => (t.category || "other") === categoryFilter);
                }
                // Andrew 2026-05-29 round 2: "in safari im currently
                // signed in as yuly its too confusing just show yulys
                // own list when signed in so her list looks like the
                // master list. when me or julie sign in we see all
                // the lists." Restored the non-admin auto-filter so
                // a logged-in staff member sees only their assigned
                // tasks + unassigned, all rendered with the full
                // master-row UI (name chips, edit, photo, notes).
                // Per-staff columns + personal column removed for
                // non-admin viewers (see returns below).
                if (!currentIsAdmin) {
                    return tagged.filter(t => hasNoAssign(t) || isAssignedTo(t, staffName));
                }
                // Admin with filter active: show only tasks for that
                // person (+ unassigned).
                if (taskFilter) {
                    return tagged.filter(t => hasNoAssign(t) || isAssignedTo(t, taskFilter));
                }
                return tagged;
            };

            // Per-category counts for the filter chip badges
            const getCategoryCounts = () => {
                const all = (customTasks[checklistSide] && customTasks[checklistSide][PERIOD_KEY]) || [];
                const counts = { all: all.length };
                for (const c of TASK_CATEGORIES) counts[c.id] = 0;
                for (const t of all) counts[t.category || "other"] = (counts[t.category || "other"] || 0) + 1;
                return counts;
            };
            // Get all tasks without filtering (for stats)
            const getAllTasks = () => {
                return (customTasks[checklistSide] && customTasks[checklistSide][PERIOD_KEY]) || [];
            };

            // Count all checkable items (tasks + subtasks) for completion stats
            const countTaskItems = (task, prefix) => {
                const p = prefix || currentPrefix;
                let total = 0, done = 0;
                if (task.subtasks && task.subtasks.length > 0) {
                    total += task.subtasks.length;
                    done += task.subtasks.filter(s => checks[p + s.id]).length;
                } else {
                    total += 1;
                    done += checks[p + task.id] ? 1 : 0;
                }
                if (task.requirePhoto) {
                    total += 1;
                    done += checks[p + task.id + "_photo"] ? 1 : 0;
                }
                return { total, done };
            };

            const getCompletionStats = (side, listIdx) => {
                const li = listIdx !== undefined ? listIdx : activeListIdx;
                const prefix = getCheckPrefix(side, li);
                let total = 0, done = 0;
                TIME_PERIODS.forEach(p => {
                    const tasks = (customTasks[side] && customTasks[side][p.id]) || [];
                    tasks.forEach(t => { const c = countTaskItems(t, prefix); total += c.total; done += c.done; });
                });
                return { total, done };
            };

            const getPeriodStats = (side, periodId, listIdx) => {
                const li = listIdx !== undefined ? listIdx : activeListIdx;
                const prefix = getCheckPrefix(side, li);
                const tasks = (customTasks[side] && customTasks[side][periodId]) || [];
                let total = 0, done = 0;
                tasks.forEach(t => { const c = countTaskItems(t, prefix); total += c.total; done += c.done; });
                return { total, done };
            };

            // Check if a task is fully complete (all subtasks + photo if required)
            const isTaskComplete = (task) => {
                const p = currentPrefix;
                if (task.subtasks && task.subtasks.length > 0) {
                    if (!task.subtasks.every(s => checks[p + s.id])) return false;
                } else {
                    if (!checks[p + task.id]) return false;
                }
                if (task.requirePhoto && !checks[p + task.id + "_photo"]) return false;
                return true;
            };

            // Check if current staff member has opsAccess permission.
            // Policy: ONLY admins or staff with opsAccess === true can enter.
            // The shared-password backdoor was removed per the audit (any staff
            // who knew the password could enter regardless of toggle, which
            // defeated the whole point of the toggle).
            const currentStaffRecord = (staffList || []).find(s => s.name === staffName);
            const hasOpsAccess = currentIsAdmin || (currentStaffRecord && currentStaffRecord.opsAccess === true);

            // NOTE (2026-07-26 platform audit H2): the !hasOpsAccess early
            // return used to live HERE — above the cartData/vendorViewData
            // useMemos — so an access flip while the tab was mounted changed
            // the hook count between renders (React #300 crash). The denied
            // screen now returns after the last hook, just before the main
            // return.

            // Pre-shift printout — opens a clean HTML page in a new window with
            // today's tasks for the current side, optionally scoped to one staff
            // member. Hand to the shift lead or the assignee at start of shift.
            const handlePrintTasks = () => {
                const escape = (s) => String(s || '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
                const todayDate = new Date();
                const today = todayDate.toLocaleDateString(language === "es" ? "es-US" : "en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric" });
                const tasks = getCurrentTasks();
                // 2026-07-27 audit: the printout handed to a Spanish-speaking
                // shift lead was English-only despite the es date locale.
                const esP = language === "es";
                const sideLabel = checklistSide === "FOH"
                    ? (esP ? "Frente de Casa" : "Front of House")
                    : (esP ? "Cocina" : "Back of House");
                const filterLabel = taskFilter ? ` · ${taskFilter}` : "";
                const groupedByCat = {};
                for (const t of tasks) {
                    const cat = (t.category || "other");
                    if (!groupedByCat[cat]) groupedByCat[cat] = [];
                    groupedByCat[cat].push(t);
                }
                const orderedCats = TASK_CATEGORIES.filter(c => groupedByCat[c.id]);
                const taskHtml = orderedCats.map(cat => {
                    const items = groupedByCat[cat.id];
                    return `<div class="cat">
                        <h3>${escape(cat.emoji)} ${escape(language === "es" ? cat.labelEs : cat.labelEn)}</h3>
                        <ul>${items.map(t => {
                            const subs = (t.subtasks || []).map(s => `<li class="sub">☐ ${escape(s.task)}</li>`).join("");
                            const photo = t.requirePhoto ? `<span class="badge">📸 ${esP ? 'foto' : 'photo'}</span>` : '';
                            const completeBy = t.completeBy ? `<span class="badge">⏰ ${esP ? 'antes de' : 'by'} ${escape(t.completeBy)}</span>` : '';
                            const assignees = (t.assignTo ? (Array.isArray(t.assignTo) ? t.assignTo : [t.assignTo]) : []).map(a => `<span class="badge person">👤 ${escape(a)}</span>`).join('');
                            return `<li class="main">☐ ${escape(t.task)} ${photo} ${completeBy} ${assignees}${subs ? `<ul>${subs}</ul>` : ''}</li>`;
                        }).join("")}</ul>
                    </div>`;
                }).join("");
                const html = `<!DOCTYPE html><html><head>
<meta charset="utf-8">
<title>${escape(`${esP ? 'Tareas pre-turno' : 'Pre-shift Tasks'} · ${sideLabel} · ${today}`)}</title>
<style>
    @page { size: letter portrait; margin: 0.5in; }
    body { font-family: -apple-system, BlinkMacSystemFont, sans-serif; margin: 0; padding: 0; color: #1f2937; }
    .header { padding-bottom: 8px; margin-bottom: 12px; border-bottom: 2px solid #255a37; }
    h1 { font-size: 20px; margin: 0; color: #255a37; }
    .sub { font-size: 12px; color: #6b7280; }
    .cat { margin-top: 14px; page-break-inside: avoid; }
    h3 { font-size: 13px; color: #1f2937; margin: 0 0 6px; padding-bottom: 4px; border-bottom: 1px solid #e5e7eb; }
    ul { list-style: none; padding: 0; margin: 0; }
    li.main { font-size: 12px; padding: 6px 0; border-bottom: 1px dashed #e5e7eb; }
    li.sub { font-size: 11px; padding: 2px 0 2px 24px; color: #4b5563; }
    .badge { display: inline-block; font-size: 9px; padding: 1px 6px; background: #f3f4f6; border-radius: 8px; margin-left: 4px; color: #374151; }
    .badge.person { background: #dbeafe; color: #1e40af; }
    .footer { margin-top: 18px; font-size: 9px; color: #9ca3af; text-align: center; }
</style>
</head><body>
<div class="header">
    <h1>📋 ${escape(sideLabel)} — ${esP ? 'Tareas Pre-Turno' : 'Pre-Shift Tasks'}${escape(filterLabel)}</h1>
    <div class="sub">${escape(today)} · ${escape(LOCATION_LABELS[storeLocation] || storeLocation)} · ${tasks.length} ${esP ? 'tareas' : 'tasks'}</div>
</div>
${taskHtml || `<p style="text-align:center;color:#9ca3af;padding:40px">${esP ? 'No hay tareas para hoy.' : 'No tasks for today.'}</p>`}
<div class="footer">${esP ? 'Impreso' : 'Printed'} ${new Date().toLocaleString(esP ? 'es-US' : 'en-US')} · DD Mau</div>
<script>setTimeout(() => window.print(), 300);</script>
</body></html>`;
                if (window?.Capacitor?.isNativePlatform?.()) { printViaNative(html, 'DD Mau Tasks'); return; }
                const w = window.open("", "_blank", "width=800,height=1000");
                if (!w) { toast(language === "es" ? "Ventana bloqueada." : "Pop-up blocked."); return; }
                w.document.open(); w.document.write(html); w.document.close();
            };

            const renderChecklist = () => {
                const tasks = getCurrentTasks();
                const allTasks = getAllTasks();

                // PERF (2026-08-25 audit): the day-matchers (taskShowsToday /
                // assigneesOnDay, both Intl-formatter-backed) and
                // getBusinessMinutesNow (Intl formatToParts) used to run
                // several times PER ROW per render. Compute each ONCE per
                // invocation; per-row code reads these locals/maps instead.
                // Same inputs, same outputs — behavior is identical.
                const minutesNow = getBusinessMinutesNow();
                const todayDowNow = getBusinessDow();
                const todayKeyNow = getTodayKey();
                const assigneesTodayById = new Map();
                const dueTodayById = new Map();
                for (const t of allTasks) {
                    assigneesTodayById.set(t.id, assigneesOnDay(t, todayDowNow, todayKeyNow));
                    dueTodayById.set(t.id, taskShowsToday(t));
                }

                // Per-assignee columns — Andrew 2026-05-28: "the
                // current list ... is the master list ... when i
                // assign a staff ... right next to it it starts a new
                // list ... [staff name] at the top and the task ..."
                // Group every task in the master by its assignees so
                // each assignee gets a column on the right. Multiple
                // assignees on one task = task appears in multiple
                // columns. Done state is shared (single check key per
                // task), so checking off in any column flips master.
                const assigneeColumns = (() => {
                    const map = new Map();
                    // 2026-07-27 audit: columns used the UNFILTERED task list, so
                    // a Mondays-only task sat in its assignee's column all week
                    // (and flashed overdue on days it wasn't even due). Match the
                    // master list's recurrence filtering.
                    for (const t of allTasks) {
                        if (!dueTodayById.get(t.id)) continue;
                        const names = assigneesTodayById.get(t.id) || [];
                        for (const n of names) {
                            if (!n) continue;
                            if (!map.has(n)) map.set(n, []);
                            map.get(n).push(t);
                        }
                    }
                    return [...map.entries()].sort(([a], [b]) => a.localeCompare(b));
                })();

                return (
                    // Horizontal scroller — master list on the LEFT,
                    // per-assignee columns to the RIGHT for ADMINS
                    // only. Non-admin viewers see ONLY the master
                    // (filtered to their tasks by getCurrentTasks);
                    // the per-staff columns are hidden so their page
                    // is a single focused list with all the same
                    // features the admin master list has (name chips,
                    // edit, photo, notes, etc.). Andrew 2026-05-29:
                    // "just show yulys own list when signed in so her
                    // list looks like the master list. when me or
                    // julie sign in we see all the lists."
                    <div className="flex gap-3 overflow-x-auto -mx-4 px-4 pb-3 scrollbar-thin">
                    <div className="space-y-3 w-[88vw] sm:w-auto sm:flex-1 sm:min-w-[420px] sm:max-w-3xl shrink-0">
                        {/* FOH / BOH side selector — v2 segmented control (matches Schedule).
                            Emojis dropped — 🪑 + 🍳 don't render reliably across systems
                            (showed as fallback tofu on some browsers). Side codes alone
                            are universally read by restaurant staff.
                            2026-05-24 — Andrew: hidden for single-side non-admin staff.
                            They already landed on their side at mount; the toggle
                            would only let them peek at the other side, which adds
                            confusion + invites them to tick the wrong checkmarks. */}
                        {showSideTabs && (
                            <div className="flex gap-1 mb-1 bg-white border border-dd-line rounded-lg p-1 shadow-card">
                                {["FOH", "BOH"].map(side => {
                                    const isActive = checklistSide === side;
                                    const activeBg = side === "FOH" ? "bg-dd-green text-white shadow-sm" : "bg-orange-600 text-white shadow-sm";
                                    return (
                                        <button key={side} onClick={() => { setChecklistSide(side); setActiveListIdx(0); setEditMode(false); setEditingIdx(null); setShowAddForm(false); setTaskFilter(""); }}
                                            className={`flex-1 py-2 px-2 rounded-md font-bold text-sm transition active:scale-95 ${isActive ? activeBg : "text-dd-text-2 hover:bg-dd-bg"}`}>
                                            {side}
                                        </button>
                                    );
                                })}
                            </div>
                        )}

                        {/* BOH-only: pending sauce requests from FOH.
                            Collapsible — Andrew 2026-05-28: "lets also
                            make the sauces window collapsible." Toggle
                            stays at the top so the banner can be hidden
                            without losing the affordance to reopen it. */}
                        {checklistSide === "BOH" && (
                            <div className={`rounded-xl overflow-hidden border ${
                                sauceCounts.today > 0 ? 'bg-red-50 border-red-300'
                                : sauceCounts.tomorrow > 0 ? 'bg-yellow-50 border-yellow-300'
                                : 'bg-amber-50 border-amber-200'
                            }`}>
                                <button
                                    onClick={() => setSauceCollapsed(v => !v)}
                                    className="w-full px-3 py-2 flex items-center gap-2 text-left text-xs font-bold text-amber-900 hover:bg-amber-100/60 transition">
                                    <span className="text-base leading-none">{sauceCollapsed ? '▸' : '▾'}</span>
                                    <span className="flex-1 flex items-center gap-1.5 flex-wrap">
                                        🥢 {language === "es" ? "Pedidos de salsa" : "Sauce requests"}
                                        {/* Counter pills — only render when
                                            there is something to show. Today
                                            is red, tomorrow is yellow. Andrew
                                            2026-05-28: "have a little ticker
                                            or counter for urgent and tomorrow." */}
                                        {sauceCounts.today > 0 && (
                                            <span className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full bg-red-600 text-white text-[10px] font-bold ${sauceCollapsed ? 'animate-pulse' : ''}`}>
                                                🚨 {sauceCounts.today} {language === "es" ? "hoy" : "today"}
                                            </span>
                                        )}
                                        {sauceCounts.tomorrow > 0 && (
                                            <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full bg-yellow-400 text-yellow-900 text-[10px] font-bold">
                                                ⏰ {sauceCounts.tomorrow} {language === "es" ? "mañana" : "tomorrow"}
                                            </span>
                                        )}
                                        {sauceCounts.later > 0 && sauceCounts.today === 0 && sauceCounts.tomorrow === 0 && (
                                            <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full bg-green-100 text-green-700 border border-green-300 text-[10px] font-bold">
                                                {sauceCounts.later} {language === "es" ? "después" : "later"}
                                            </span>
                                        )}
                                    </span>
                                    <span className="text-[10px] text-amber-700 font-normal flex-shrink-0">
                                        {sauceCollapsed
                                            ? (language === "es" ? "Mostrar" : "Show")
                                            : (language === "es" ? "Ocultar" : "Hide")}
                                    </span>
                                </button>
                                {!sauceCollapsed && (
                                    <SauceLogBohBanner
                                        language={language}
                                        staffName={staffName}
                                        staffList={staffList}
                                        storeLocation={storeLocation}
                                        onOpenSauceLog={() => setActiveTab("saucelog")}
                                    />
                                )}
                            </div>
                        )}

                        {/* Admin: filter by staff member */}
                        {currentIsAdmin && (
                            <div className="flex items-center gap-2 mb-2 bg-gray-50 rounded-lg p-2">
                                <span className="text-xs font-bold text-gray-500">{String.fromCodePoint(0x1F441)} {language === "es" ? "Ver" : "View"}:</span>
                                <select
                                    value={taskFilter}
                                    onChange={e => setTaskFilter(e.target.value)}
                                    className="flex-1 border border-gray-200 rounded-lg px-2 py-1.5 text-xs font-bold bg-white">
                                    <option value="">{language === "es" ? "\u{2014} Todos \u{2014}" : "\u{2014} All Staff \u{2014}"}</option>
                                    {(staffList || []).filter(s => s.location === checklistLoc || s.location === "both").map(s => (
                                        <option key={s.id} value={s.name}>{s.name}</option>
                                    ))}
                                </select>
                                {taskFilter && (
                                    <button onClick={() => setTaskFilter("")} className="text-xs text-red-500 font-bold px-1">{String.fromCodePoint(0x2715)}</button>
                                )}
                            </div>
                        )}

                        {/* Non-admin hint — single focused list view.
                            Andrew 2026-05-29: "just show yulys own
                            list when signed in." */}
                        {!currentIsAdmin && (
                            <div className="text-center text-xs font-bold py-1.5 rounded-lg mb-2 bg-green-50 text-green-700 border border-green-200">
                                {language === "es" ? "Mostrando tus tareas asignadas" : "Showing your assigned tasks"}
                            </div>
                        )}

                        {/* "Today's snapshot" manager dashboard removed
                            2026-05-25 — Andrew: "we can take off the
                            today's snap shop in tasks no need." The card
                            showed FOH/BOH completion %, overdue count,
                            and a top-5 scoreboard. Per-task completion
                            still lives inline on each task row; the
                            scoreboard / overdue / per-side % were
                            redundant with what staff see on their list. */}

                        {/* Print + Edit buttons */}
                        <div className="flex justify-end items-center gap-2 mt-1 print:hidden">
                            <button onClick={handlePrintTasks}
                                title={language === "es" ? "Imprimir tareas para el turno" : "Print pre-shift task list"}
                                className="px-3 py-1.5 rounded-lg text-xs font-bold bg-gray-100 text-gray-700 hover:bg-gray-200">
                                🖨 {language === "es" ? "Imprimir" : "Print"}
                            </button>
                            {currentIsAdmin && (
                                <button onClick={() => { setEditMode(!editMode); setEditingIdx(null); setShowAddForm(false); }}
                                    className={"px-3 py-1.5 rounded-lg text-xs font-bold transition " + (editMode ? "bg-mint-100 text-mint-700 border border-mint-200" : "bg-gray-100 text-gray-600 hover:bg-gray-200")}>
                                    {editMode ? (language === "es" ? "Listo" : "Done") : "\u{270F}\u{FE0F} " + (language === "es" ? "Editar" : "Edit")}
                                </button>
                            )}
                        </div>

                        {/* Category filter chips — restaurant-task-app convention. Tap a chip to scope. */}
                        {(() => {
                            const counts = getCategoryCounts();
                            return (
                                <div className="flex gap-1.5 overflow-x-auto pb-1 -mx-1 px-1 mb-1" style={{ scrollbarWidth: "thin" }}>
                                    <button onClick={() => setCategoryFilter("all")}
                                        className={`flex-shrink-0 px-2.5 py-1 rounded-full text-xs font-bold border transition ${categoryFilter === "all" ? "bg-gray-800 text-white border-gray-800" : "bg-white text-gray-700 border-gray-300 hover:bg-gray-50"}`}>
                                        {language === "es" ? "Todas" : "All"} <span className="opacity-70">({counts.all})</span>
                                    </button>
                                    {TASK_CATEGORIES.map(c => (
                                        counts[c.id] > 0 || categoryFilter === c.id ? (
                                            <button key={c.id} onClick={() => setCategoryFilter(c.id)}
                                                className={`flex-shrink-0 px-2.5 py-1 rounded-full text-xs font-bold border transition ${categoryFilter === c.id ? c.color.replace("bg-", "bg-").replace("text-", "text-") + " ring-2 ring-offset-1 ring-gray-700" : c.color + " hover:opacity-80"}`}>
                                                {c.emoji} {language === "es" ? c.labelEs : c.labelEn} <span className="opacity-70">({counts[c.id]})</span>
                                            </button>
                                        ) : null
                                    ))}
                                </div>
                            );
                        })()}

                        {/* Quick-add — single input, syntax: "Title ; sub1 ; sub2 ; sub3" */}
                        {currentIsAdmin && (
                            <div className="flex gap-1 mb-2">
                                <input type="text" value={quickAddText}
                                    onChange={e => setQuickAddText(e.target.value)}
                                    onKeyDown={e => { if (e.key === "Enter") quickAddTask(); }}
                                    placeholder={language === "es" ? "+ Tarea rápida — usa ' ; ' para subtareas" : "+ Quick add — use ' ; ' for subtasks"}
                                    className="flex-1 px-3 py-2 border border-gray-200 rounded-lg text-sm bg-white" />
                                <button onClick={quickAddTask}
                                    disabled={!quickAddText.trim()}
                                    className={`px-3 py-2 rounded-lg text-sm font-bold ${quickAddText.trim() ? "bg-mint-700 text-white hover:bg-mint-800" : "bg-gray-200 text-gray-400"}`}>
                                    +
                                </button>
                            </div>
                        )}

                        {/* Task list */}
                        {tasks.length === 0 && !editMode && (
                            <div className="text-center py-6 text-gray-400 text-sm">
                                {language === "es" ? "No hay tareas para este período" : "No tasks for this period"}
                            </div>
                        )}

                        {tasks.map((item, idx) => {
                            const origIdx = item._origIdx !== undefined ? item._origIdx : idx;
                            const hasSubtasks = item.subtasks && item.subtasks.length > 0;
                            const taskComplete = isTaskComplete(item);
                            const photoUrl = checks[currentPrefix + item.id + "_photo"];
                            const photoNeeded = item.requirePhoto && !photoUrl;
                            const assignees = assigneesTodayById.get(item.id) || [];

                            // Compute urgency for flashing: "warning" (30 min before), "overdue" (past time)
                            // Anchored to Chicago wall-clock (BUSINESS_TZ).
                            let taskUrgency = null;
                            if (item.completeBy && !taskComplete) {
                                const curMin = minutesNow;
                                const [dh, dm] = item.completeBy.split(":").map(Number);
                                const deadMin = dh * 60 + dm;
                                if (curMin >= deadMin) taskUrgency = "overdue";
                                else if (curMin >= deadMin - 30) taskUrgency = "warning";
                            }

                            if (editingIdx === origIdx) {
                                return (
                                    <div key={item.id} className="p-3 rounded-lg border-2 border-blue-300 bg-blue-50">
                                        <input type="text" value={editTask} onChange={e => setEditTask(e.target.value)}
                                            className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm mb-2 focus:outline-none focus:border-blue-400" autoFocus />
                                        {/* Category picker */}
                                        <div className="mb-2">
                                            <label className="text-xs font-bold text-gray-600 block mb-1">{language === "es" ? "Categoría" : "Category"}</label>
                                            <div className="flex flex-wrap gap-1">
                                                {TASK_CATEGORIES.map(c => (
                                                    <button key={c.id} onClick={() => setEditCategory(c.id)}
                                                        className={`px-2 py-1 rounded-full text-[11px] font-bold border transition ${editCategory === c.id ? c.color + " ring-2 ring-offset-1 ring-gray-700" : "bg-white text-gray-500 border-gray-300 hover:bg-gray-50"}`}>
                                                        {c.emoji} {language === "es" ? c.labelEs : c.labelEn}
                                                    </button>
                                                ))}
                                            </div>
                                        </div>
                                        {/* Recurrence picker */}
                                        <div className="mb-2">
                                            <label className="text-xs font-bold text-gray-600 block mb-1">🔁 {language === "es" ? "Recurrencia" : "Recurrence"}</label>
                                            <select value={editRecurrence} onChange={e => setEditRecurrence(e.target.value)}
                                                className="w-full border border-gray-200 rounded px-2 py-1 text-xs">
                                                {TASK_RECURRENCE.map(r => (
                                                    <option key={r.id} value={r.id}>{language === "es" ? r.labelEs : r.labelEn}</option>
                                                ))}
                                                {/* Custom sets are authored in Admin → Planner; keep them selectable
                                                    here so Save doesn't silently reset them to daily. */}
                                                {(editRecurrence === 'days' || editRecurrence === 'dates') && (
                                                    <option value={editRecurrence}>
                                                        {language === "es" ? "Días personalizados (Planificador): " : "Custom days (Planner): "}
                                                        {recurrenceLabelFor(customTasks?.[checklistSide]?.[PERIOD_KEY]?.[editingIdx] || {}, language)}
                                                    </option>
                                                )}
                                            </select>
                                        </div>
                                        {/* Complete by time */}
                                        <div className="flex items-center gap-2 mb-2">
                                            <label className="text-xs font-bold text-gray-600">{"\u{23F0}"} {language === "es" ? "Completar antes de:" : "Complete by:"}</label>
                                            <input type="time" value={editCompleteBy} onChange={e => setEditCompleteBy(e.target.value)}
                                                className="border border-gray-200 rounded px-2 py-1 text-xs" />
                                            {editCompleteBy && <button onClick={() => setEditCompleteBy("")} className="text-red-400 text-xs">{"\u{2715}"}</button>}
                                        </div>
                                        {/* Assign to (always visible) */}
                                        <div className="flex items-center gap-2 mb-2">
                                            <label className="text-xs font-bold text-gray-600">{String.fromCodePoint(0x1F464)} {language === "es" ? "Asignar a:" : "Assign to:"}</label>
                                            <select value="" onChange={e => { if (e.target.value) { const cur = editAssignTo ? (Array.isArray(editAssignTo) ? editAssignTo : [editAssignTo]) : []; if (!cur.includes(e.target.value)) setEditAssignTo([...cur, e.target.value]); } }}
                                                className="border border-gray-200 rounded px-2 py-1 text-xs flex-1">
                                                <option value="">{language === "es" ? "\u{2014} Agregar persona \u{2014}" : "\u{2014} Add person \u{2014}"}</option>
                                                {(staffList || []).filter(s => s.location === checklistLoc || s.location === "both").filter(s => !(Array.isArray(editAssignTo) ? editAssignTo : editAssignTo ? [editAssignTo] : []).includes(s.name)).map(s => (
                                                    <option key={s.id} value={s.name}>{s.name}</option>
                                                ))}
                                            </select>
                                        </div>
                                        {(Array.isArray(editAssignTo) ? editAssignTo : editAssignTo ? [editAssignTo] : []).length > 0 && (
                                            <div className="flex flex-wrap gap-1 mb-2">
                                                {(Array.isArray(editAssignTo) ? editAssignTo : [editAssignTo]).map(name => (
                                                    <span key={name} className="inline-flex items-center gap-1 px-2 py-0.5 bg-blue-100 text-blue-700 rounded-full text-xs font-bold">
                                                        {name.split(" ")[0]}
                                                        <button onClick={() => { const cur = Array.isArray(editAssignTo) ? editAssignTo : [editAssignTo]; setEditAssignTo(cur.filter(n => n !== name)); }}
                                                            className="text-blue-400 hover:text-red-500">{String.fromCodePoint(0x2715)}</button>
                                                    </span>
                                                ))}
                                            </div>
                                        )}
                                        {/* Photo toggle */}
                                        <label className="flex items-center gap-2 mb-2 text-xs cursor-pointer">
                                            <input type="checkbox" checked={editRequirePhoto} onChange={e => setEditRequirePhoto(e.target.checked)} className="w-4 h-4" />
                                            <span className="font-bold text-gray-600">{"\u{1F4F8}"} {language === "es" ? "Requiere foto" : "Require photo"}</span>
                                        </label>
                                        {/* Subtasks editor */}
                                        <div className="mb-2">
                                            <p className="text-xs font-bold text-gray-500 mb-1">{language === "es" ? "Subtareas" : "Subtasks"}</p>
                                            {editSubtasks.map((sub, si) => (
                                                <div key={si} className="flex gap-1 mb-1">
                                                    <input className="flex-1 border border-gray-200 rounded px-2 py-1 text-xs" value={sub.task}
                                                        onChange={e => { const u = [...editSubtasks]; u[si] = {...u[si], task: e.target.value}; setEditSubtasks(u); }}
                                                        placeholder={(language === "es" ? "Subtarea " : "Subtask ") + (si+1)} />
                                                    <button onClick={() => setEditSubtasks(editSubtasks.filter((_,i) => i !== si))} className="text-red-400 text-xs px-1">{"\u{2715}"}</button>
                                                </div>
                                            ))}
                                            <button onClick={() => setEditSubtasks([...editSubtasks, {id: "", task: ""}])}
                                                className="text-xs text-mint-700 font-bold">+ {language === "es" ? "Agregar subtarea" : "Add subtask"}</button>
                                        </div>
                                        {/* Follow-up question editor */}
                                        <div className="mb-2 border-t border-gray-200 pt-2">
                                            <div className="flex items-center justify-between mb-1">
                                                <p className="text-xs font-bold text-gray-500">{"\u{2753}"} {language === "es" ? "Pregunta al completar" : "Follow-up question"}</p>
                                                {!editFollowUp ? (
                                                    <button onClick={() => setEditFollowUp({ type: "dropdown", question: "", options: [""] })}
                                                        className="text-xs text-blue-600 font-bold">+ {language === "es" ? "Agregar" : "Add"}</button>
                                                ) : (
                                                    <button onClick={() => setEditFollowUp(null)} className="text-red-400 text-xs">{"\u{2715}"} {language === "es" ? "Quitar" : "Remove"}</button>
                                                )}
                                            </div>
                                            {editFollowUp && (
                                                <div className="space-y-2 bg-blue-50 p-2 rounded border border-blue-200">
                                                    <input type="text" value={editFollowUp.question} onChange={e => setEditFollowUp({...editFollowUp, question: e.target.value})}
                                                        placeholder={language === "es" ? "Escribe la pregunta..." : "Type your question..."}
                                                        className="w-full px-2 py-1.5 border border-gray-200 rounded text-xs focus:outline-none focus:border-blue-400" />
                                                    <div className="flex gap-2">
                                                        <button onClick={() => setEditFollowUp({...editFollowUp, type: "dropdown", options: editFollowUp.options?.length ? editFollowUp.options : [""]})}
                                                            className={`flex-1 py-1 rounded text-xs font-bold ${editFollowUp.type === "dropdown" ? "bg-blue-600 text-white" : "bg-white text-gray-600 border"}`}>
                                                            {language === "es" ? "Opciones" : "Choices"}
                                                        </button>
                                                        <button onClick={() => setEditFollowUp({...editFollowUp, type: "text"})}
                                                            className={`flex-1 py-1 rounded text-xs font-bold ${editFollowUp.type === "text" ? "bg-blue-600 text-white" : "bg-white text-gray-600 border"}`}>
                                                            {language === "es" ? "Texto libre" : "Text input"}
                                                        </button>
                                                    </div>
                                                    {editFollowUp.type === "dropdown" && (
                                                        <div className="space-y-1">
                                                            {(editFollowUp.options || []).map((opt, oi) => (
                                                                <div key={oi} className="flex gap-1">
                                                                    <input className="flex-1 border border-gray-200 rounded px-2 py-1 text-xs" value={opt}
                                                                        onChange={e => { const u = [...editFollowUp.options]; u[oi] = e.target.value; setEditFollowUp({...editFollowUp, options: u}); }}
                                                                        placeholder={(language === "es" ? "Opción " : "Option ") + (oi+1)} />
                                                                    <button onClick={() => { const u = editFollowUp.options.filter((_,i) => i !== oi); setEditFollowUp({...editFollowUp, options: u}); }}
                                                                        className="text-red-400 text-xs px-1">{"\u{2715}"}</button>
                                                                </div>
                                                            ))}
                                                            <button onClick={() => setEditFollowUp({...editFollowUp, options: [...(editFollowUp.options || []), ""]})}
                                                                className="text-xs text-blue-600 font-bold">+ {language === "es" ? "Agregar opción" : "Add option"}</button>
                                                        </div>
                                                    )}
                                                </div>
                                            )}
                                        </div>
                                        <div className="flex items-center gap-2">
                                            <button onClick={() => saveChecklistEdit(origIdx)}
                                                className="px-3 py-1.5 bg-blue-600 text-white text-xs font-bold rounded-lg">{language === "es" ? "Guardar" : "Save"}</button>
                                            <button onClick={() => { setEditingIdx(null); setEditCategory("other"); setEditSubtasks([]); setEditCompleteBy(""); setEditAssignTo([]); setEditFollowUp(null); }}
                                                className="px-3 py-1.5 bg-gray-100 text-gray-600 text-xs font-bold rounded-lg">{language === "es" ? "Cancelar" : "Cancel"}</button>
                                        </div>
                                    </div>
                                );
                            }

                            return (
                                <div key={item.id}
                                    data-task-id={item.id}
                                    className={"ddmau-task-cv rounded-lg border-2 transition overflow-hidden " +
                                    (taskComplete ? "border-green-300 bg-green-50"
                                        : taskUrgency === "overdue" ? "task-flash-red"
                                        : taskUrgency === "warning" ? "task-flash-yellow"
                                        : "border-gray-200 bg-white")}>
                                    <div className="flex items-center gap-1">
                                        {/* 2026-07-27 audit: the row advertised cursor-pointer but only
                                            the 20px checkbox toggled — phone taps on the task TEXT did
                                            nothing. Whole-row tap now toggles; interactive children
                                            (assign/message/note buttons, photo, links) are excluded. */}
                                        <div className={"flex-1 flex items-start p-3 " + (!editMode && !hasSubtasks ? "cursor-pointer" : "")}
                                            onClick={(!editMode && !hasSubtasks) ? ((e) => {
                                                // [data-no-toggle]: taps inside an open note / message
                                                // panel must not complete the task (and fire its
                                                // on-complete pushes). 2026-12-12 review.
                                                if (e.target.closest('button,a,input,textarea,select,label,img,[data-no-toggle]')) return;
                                                tapTask(item);
                                            }) : undefined}>
                                            {!editMode && !hasSubtasks && (
                                                <input type="checkbox" checked={myTaskBox(item)}
                                                    onChange={() => tapTask(item)}
                                                    className="w-5 h-5 text-mint-700 rounded focus:ring-2 focus:ring-mint-700 mt-0.5" />
                                            )}
                                            <div className={"flex-1 " + (!editMode && !hasSubtasks ? "ml-3" : "")}>
                                                <div className="flex items-center gap-1.5 flex-wrap">
                                                    <p className={"font-bold text-gray-800 " + (taskComplete ? "line-through text-green-700" : "")}>
                                                        {(item.task || "").includes("\n") ? item.task.split("\n").map((line, li) => (
                                                            <span key={li}>{li === 0 ? line : <><br/><span className="font-normal text-xs text-gray-500">{line}</span></>}</span>
                                                        )) : item.task}
                                                    </p>
                                                    {(() => {
                                                        const cat = getCategoryFor(item);
                                                        if (cat.id === "other") return null;
                                                        return (
                                                            <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded-full border ${cat.color}`}>
                                                                {cat.emoji} {language === "es" ? cat.labelEs : cat.labelEn}
                                                            </span>
                                                        );
                                                    })()}
                                                    {item.recurrence && item.recurrence !== "daily" && (
                                                        <span className="text-[10px] font-bold px-1.5 py-0.5 rounded-full bg-cyan-100 text-cyan-800 border border-cyan-300">
                                                            🔁 {recurrenceLabelFor(item, language)}
                                                        </span>
                                                    )}
                                                    {item.requirePhoto && <span className="text-xs">{"\u{1F4F8}"}</span>}
                                                    {item.completeBy && (
                                                        <span className={`text-xs font-bold px-1.5 py-0.5 rounded-full whitespace-nowrap ${
                                                            taskComplete ? "bg-green-100 text-green-600"
                                                            : taskUrgency === "overdue" ? "bg-red-600 text-white"
                                                            : taskUrgency === "warning" ? "bg-yellow-400 text-yellow-900"
                                                            : "bg-orange-100 text-orange-600"
                                                        }`}>
                                                            {taskUrgency === "overdue" ? "\u{1F6A8}" : "\u{23F0}"} {item.completeBy.replace(/^0/, "")}
                                                        </span>
                                                    )}
                                                    {/* Per-assignee progress chip — Andrew 2026-05-28:
                                                        "the master say 1/2 complete or 0/2 or 2/2."
                                                        Only renders when 2+ assignees so single-assignee
                                                        tasks keep the simple checkbox UX. */}
                                                    {assignees.length > 1 && (() => {
                                                        const prog = getAssigneeProgress(item, assignees);
                                                        const full = prog.done >= prog.total;
                                                        return (
                                                            <span className={`text-xs font-bold px-1.5 py-0.5 rounded-full whitespace-nowrap ${
                                                                full ? 'bg-green-100 text-green-700 border border-green-300'
                                                                : prog.done > 0 ? 'bg-amber-100 text-amber-700 border border-amber-300'
                                                                : 'bg-gray-100 text-gray-700 border border-gray-300'
                                                            }`}>
                                                                {prog.done}/{prog.total} {language === 'es' ? 'hecho' : 'done'}
                                                            </span>
                                                        );
                                                    })()}
                                                </div>
                                                {/* Assignee chips — each chip gets a ✓ when its
                                                    assignee has marked the task done. Master can
                                                    see at a glance who has and who has not. */}
                                                {assignees.length > 0 && (
                                                    <div className="flex flex-wrap gap-1 mt-1">
                                                        {assignees.map(asName => {
                                                            const asDone = isDoneForAssignee(item, asName);
                                                            return (
                                                                <span key={asName} className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full text-[10px] font-bold ${
                                                                    asDone ? 'bg-green-100 text-green-700' : 'bg-blue-100 text-blue-700'
                                                                }`}>
                                                                    {asDone ? '✓' : String.fromCodePoint(0x1F464)} {asName.split(" ")[0]}
                                                                    {currentIsAdmin && editMode && (
                                                                        <button onClick={(e) => { e.stopPropagation(); toggleTaskAssignee(origIdx, asName); }}
                                                                            className={`ml-0.5 ${asDone ? 'text-green-500 hover:text-red-500' : 'text-blue-400 hover:text-red-500'}`}>{String.fromCodePoint(0x2715)}</button>
                                                                    )}
                                                                </span>
                                                            );
                                                        })}
                                                    </div>
                                                )}
                                                {/* 2026-05-24 — Assign button (admin/manager, always visible
                                                    no edit-mode required). Replaces the buried tiny <select>
                                                    with a bottom-sheet multi-select picker (AssigneePickerModal).
                                                    Andrew: "make it easier to assign a staff to the tasks." */}
                                                {(currentIsAdmin || /manager/i.test(staffRole?.role || '')) && (
                                                    <div className="mt-1.5">
                                                        <button
                                                            type="button"
                                                            onClick={(e) => { e.stopPropagation(); setAssigningTaskIdx(origIdx); }}
                                                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-white border border-dd-line hover:bg-dd-bg text-[11px] font-bold text-dd-text-2 active:scale-95 transition"
                                                            title={language === "es" ? "Asignar personal" : "Assign staff"}
                                                        >
                                                            👤 {assignees.length === 0
                                                                ? `+ ${language === "es" ? "Asignar" : "Assign"}`
                                                                : `${language === "es" ? "Editar asignados" : "Edit assignees"}`}
                                                        </button>
                                                    </div>
                                                )}
                                                {/* Completed by info {"\u{2014}"} for tasks without subtasks */}
                                                {!hasSubtasks && checks[currentPrefix + item.id] && checks[currentPrefix + item.id + "_by"] && (
                                                    <p className="text-xs text-green-600 mt-0.5">
                                                        {String.fromCodePoint(0x2713)} {checks[currentPrefix + item.id + "_by"]} {String.fromCodePoint(0x2014)} {checks[currentPrefix + item.id + "_at"]}
                                                    </p>
                                                )}
                                                {/* 📨 Push messaging — admin/manager only. Sends a message
                                                    to the task's assignees as a real push notification.
                                                    Either right now ("Send now") or queued to fire when the
                                                    task is checked complete ("Send when complete"). Each
                                                    on-complete message fires once and is marked delivered.
                                                    Recipient sees it in their preferred language. */}
                                                {currentIsAdmin && (() => {
                                                    const isOpen = openMsgTask === item.id;
                                                    const queued = (item.messages || []).filter(m => m.deliverWhen === 'on_complete' && !m.delivered);
                                                    return (
                                                        <div className="mt-1">
                                                            <button onClick={() => { setOpenMsgTask(isOpen ? null : item.id); setMsgDraft(""); setMsgDeliverWhen("now"); }}
                                                                className={`text-[11px] font-bold underline ${queued.length > 0 ? 'text-purple-700' : 'text-gray-500'}`}>
                                                                📨 {queued.length > 0
                                                                    ? `${queued.length} ${language === 'es' ? 'mensaje(s) en cola' : 'queued msg(s)'}`
                                                                    : (language === 'es' ? 'Enviar mensaje' : 'Send message')}
                                                            </button>
                                                            {isOpen && (
                                                                <div data-no-toggle className="mt-1 bg-purple-50 border border-purple-200 rounded p-2 space-y-2">
                                                                    <div className="text-[10px] text-purple-900">
                                                                        {language === 'es'
                                                                            ? `Se enviará a: ${assignees.join(', ') || '(sin asignados)'}`
                                                                            : `Will send to: ${assignees.join(', ') || '(no assignees)'}`}
                                                                    </div>
                                                                    {queued.length > 0 && (
                                                                        <div className="text-[10px] text-purple-700 bg-white border border-purple-100 rounded p-1">
                                                                            <div className="font-bold mb-0.5">{language === 'es' ? 'En cola para entrega al completar:' : 'Queued for completion delivery:'}</div>
                                                                            {queued.map((m, mi) => (
                                                                                <div key={mi} className="flex items-start justify-between gap-2">
                                                                                    <span>"{typeof m.text === 'object' ? (m.text.en || m.text.es) : m.text}"</span>
                                                                                    <button onClick={async () => {
                                                                                        // 2026-08-25 audit: per-task transaction, not a whole-array write.
                                                                                        const dropQueued = (t) => ({
                                                                                            ...t,
                                                                                            messages: (t.messages || []).filter(x => !(x.deliverWhen === m.deliverWhen && x.text === m.text && !x.delivered)),
                                                                                        });
                                                                                        const preSideArr = (customTasksRef.current?.[checklistSide]?.[PERIOD_KEY]) || [];
                                                                                        const updated = JSON.parse(JSON.stringify(customTasksRef.current));
                                                                                        const list = updated[checklistSide][PERIOD_KEY] || [];
                                                                                        const tIdx = list.findIndex(t => t.id === item.id);
                                                                                        if (tIdx >= 0) {
                                                                                            list[tIdx] = dropQueued(list[tIdx]);
                                                                                            setCustomTasks(updated);
                                                                                            try {
                                                                                                await mutateOpsChecklistTask(checklistLoc, checklistSide, item.id, dropQueued, { fallbackSideArr: preSideArr });
                                                                                            } catch (e) { console.error('unqueue task message failed:', e); }
                                                                                        }
                                                                                    }} className="text-red-500 text-xs">×</button>
                                                                                </div>
                                                                            ))}
                                                                        </div>
                                                                    )}
                                                                    <textarea value={msgDraft} onChange={e => setMsgDraft(e.target.value)}
                                                                        placeholder={language === 'es' ? 'Mensaje al equipo asignado...' : 'Message to assigned staff...'}
                                                                        rows={2}
                                                                        className="w-full px-2 py-1 border border-purple-200 rounded text-[11px]" />
                                                                    <div className="flex gap-1 text-[10px]">
                                                                        <button onClick={() => setMsgDeliverWhen('now')}
                                                                            className={`flex-1 py-1 rounded font-bold ${msgDeliverWhen === 'now' ? 'bg-purple-600 text-white' : 'bg-white border border-purple-200 text-purple-700'}`}>
                                                                            {language === 'es' ? 'Ahora' : 'Send now'}
                                                                        </button>
                                                                        <button onClick={() => setMsgDeliverWhen('on_complete')}
                                                                            className={`flex-1 py-1 rounded font-bold ${msgDeliverWhen === 'on_complete' ? 'bg-purple-600 text-white' : 'bg-white border border-purple-200 text-purple-700'}`}>
                                                                            {language === 'es' ? 'Al completar' : 'When complete'}
                                                                        </button>
                                                                    </div>
                                                                    <button onClick={async () => {
                                                                        const text = msgDraft.trim();
                                                                        if (!text) return;
                                                                        if (msgDeliverWhen === 'now') {
                                                                            await dispatchTaskMessage(item, { text }, 'now');
                                                                            toast(language === 'es' ? '✓ Mensaje enviado' : '✓ Message sent');
                                                                        } else {
                                                                            // Queue on the task itself for later delivery — via the
                                                                            // per-task transaction (2026-08-25 audit: the old whole-
                                                                            // array write raced every other checklist writer).
                                                                            const msgObj = { text, deliverWhen: 'on_complete', queuedBy: staffName, queuedAt: new Date().toISOString(), delivered: false };
                                                                            const addQueued = (t) => ({ ...t, messages: [...(t.messages || []), msgObj] });
                                                                            const preSideArr = (customTasksRef.current?.[checklistSide]?.[PERIOD_KEY]) || [];
                                                                            const updated = JSON.parse(JSON.stringify(customTasksRef.current));
                                                                            const list = updated[checklistSide][PERIOD_KEY] || [];
                                                                            const tIdx = list.findIndex(t => t.id === item.id);
                                                                            if (tIdx >= 0) {
                                                                                list[tIdx] = addQueued(list[tIdx]);
                                                                                setCustomTasks(updated);
                                                                                try {
                                                                                    await mutateOpsChecklistTask(checklistLoc, checklistSide, item.id, addQueued, { fallbackSideArr: preSideArr });
                                                                                    toast(language === 'es' ? '✓ Mensaje en cola para entrega al completar' : '✓ Queued for completion delivery');
                                                                                } catch (e) { console.error('queue task message failed:', e); }
                                                                            }
                                                                        }
                                                                        setMsgDraft(""); setOpenMsgTask(null);
                                                                    }}
                                                                        disabled={!msgDraft.trim()}
                                                                        className={`w-full py-1 rounded text-[11px] font-bold ${msgDraft.trim() ? 'bg-purple-700 text-white' : 'bg-gray-200 text-gray-400'}`}>
                                                                        📨 {msgDeliverWhen === 'now'
                                                                            ? (language === 'es' ? 'Enviar ahora' : 'Send now')
                                                                            : (language === 'es' ? 'Poner en cola' : 'Queue for completion')}
                                                                    </button>
                                                                </div>
                                                            )}
                                                        </div>
                                                    );
                                                })()}

                                                {/* Comment thread — collapsed badge on the card,
                                                    expand to see + add. Always-visible 💬 toggle below the title. */}
                                                {(() => {
                                                    const ck = currentPrefix + item.id + "_comments";
                                                    const comments = Array.isArray(checks[ck]) ? checks[ck] : [];
                                                    const isOpen = openCommentTask === item.id;
                                                    return (
                                                        <div className="mt-1">
                                                            <button onClick={() => { setOpenCommentTask(isOpen ? null : item.id); setCommentDraft(""); }}
                                                                className={`text-[11px] font-bold underline ${comments.length > 0 ? "text-blue-700" : "text-gray-500"}`}>
                                                                💬 {comments.length > 0 ? `${comments.length} ${language === "es" ? "nota(s)" : "note(s)"}` : (language === "es" ? "Agregar nota" : "Add note")}
                                                            </button>
                                                            {isOpen && (
                                                                <div data-no-toggle className="mt-1 bg-blue-50 border border-blue-200 rounded p-2 space-y-1">
                                                                    {comments.length === 0 && (
                                                                        <p className="text-[10px] text-gray-500 italic">{language === "es" ? "Aún no hay notas" : "No notes yet"}</p>
                                                                    )}
                                                                    {comments.map((c, ci) => (
                                                                        <div key={ci} className="flex items-start justify-between gap-2 bg-white rounded p-1.5 border border-blue-100">
                                                                            <div className="text-[11px] flex-1 min-w-0">
                                                                                <span className="font-bold text-blue-800">{c.by}</span>
                                                                                <span className="text-gray-400 ml-1">{c.at}</span>
                                                                                <div className="text-gray-700 mt-0.5">{c.text}</div>
                                                                            </div>
                                                                            <button onClick={() => removeTaskComment(item.id, ci)}
                                                                                className="text-red-400 hover:text-red-600 text-xs">×</button>
                                                                        </div>
                                                                    ))}
                                                                    <div className="flex gap-1">
                                                                        <input type="text" value={commentDraft}
                                                                            onChange={e => setCommentDraft(e.target.value)}
                                                                            onKeyDown={e => { if (e.key === "Enter" && commentDraft.trim()) { addTaskComment(item.id, commentDraft, item); setCommentDraft(""); } }}
                                                                            placeholder={language === "es" ? "Anota algo..." : "Type a note..."}
                                                                            className="flex-1 px-2 py-1 border border-blue-200 rounded text-[11px]" />
                                                                        <button onClick={() => { if (commentDraft.trim()) { addTaskComment(item.id, commentDraft, item); setCommentDraft(""); } }}
                                                                            disabled={!commentDraft.trim()}
                                                                            className={`px-2 py-1 rounded text-[11px] font-bold ${commentDraft.trim() ? "bg-blue-600 text-white" : "bg-gray-200 text-gray-400"}`}>
                                                                            ✓
                                                                        </button>
                                                                    </div>
                                                                </div>
                                                            )}
                                                        </div>
                                                    );
                                                })()}
                                            </div>
                                        </div>
                                        {editMode && (
                                            <div className="flex flex-col gap-1 pr-2">
                                                {/* Up / Down arrows reorder this task in the
                                                    period array. Swap with the VISIBLE neighbor
                                                    (using their _origIdx) so the order works as
                                                    the admin sees it on screen, even with a
                                                    category filter active. */}
                                                <button onClick={() => moveChecklistTaskWithScroll(origIdx, idx > 0 ? tasks[idx - 1]._origIdx : origIdx, item.id)}
                                                    disabled={idx === 0}
                                                    title={language === "es" ? "Mover arriba" : "Move up"}
                                                    className={`px-1.5 py-0.5 rounded-lg text-gray-600 text-xs leading-none ${idx === 0 ? 'opacity-30 cursor-not-allowed' : 'bg-gray-100 hover:bg-gray-200'}`}>
                                                    ▲
                                                </button>
                                                <button onClick={() => moveChecklistTaskWithScroll(origIdx, idx < tasks.length - 1 ? tasks[idx + 1]._origIdx : origIdx, item.id)}
                                                    disabled={idx === tasks.length - 1}
                                                    title={language === "es" ? "Mover abajo" : "Move down"}
                                                    className={`px-1.5 py-0.5 rounded-lg text-gray-600 text-xs leading-none ${idx === tasks.length - 1 ? 'opacity-30 cursor-not-allowed' : 'bg-gray-100 hover:bg-gray-200'}`}>
                                                    ▼
                                                </button>
                                                <button onClick={() => { setEditingIdx(origIdx); setEditTask(item.task); setEditCategory(item.category || "other"); setEditRecurrence(item.recurrence || "daily"); setEditRequirePhoto(!!item.requirePhoto); setEditCompleteBy(item.completeBy || ""); setEditAssignTo(item.assignTo ? (Array.isArray(item.assignTo) ? [...item.assignTo] : [item.assignTo]) : []); setEditFollowUp(item.followUp ? {...item.followUp, options: item.followUp.options ? [...item.followUp.options] : []} : null); setEditSubtasks(item.subtasks ? item.subtasks.map(s => ({...s})) : []); setShowAddForm(false); }}
                                                    className="p-1.5 rounded-lg bg-blue-50 text-blue-600 hover:bg-blue-100">{String.fromCodePoint(0x270F, 0xFE0F)}</button>
                                                <button onClick={() => deleteChecklistTask(origIdx)}
                                                    className="p-1.5 rounded-lg bg-red-50 text-red-600 hover:bg-red-100">{"\u{1F5D1}"}{"\u{FE0F}"}</button>
                                            </div>
                                        )}
                                    </div>

                                    {/* Subtasks */}
                                    {hasSubtasks && !editMode && (
                                        <div className="px-3 pb-2 space-y-1 ml-4 border-t border-gray-100 pt-2">
                                            {item.subtasks.map(sub => (
                                                <div key={sub.id}>
                                                    <label className="flex items-center gap-2 cursor-pointer">
                                                        <input type="checkbox" checked={checks[currentPrefix + sub.id] || false}
                                                            onChange={() => toggleCheckItem(sub.id, item)}
                                                            className="w-4 h-4 text-mint-600 rounded" />
                                                        <span className={"text-sm " + (checks[currentPrefix + sub.id] ? "line-through text-green-600" : "text-gray-700")}>{sub.task}</span>
                                                    </label>
                                                    {checks[currentPrefix + sub.id] && checks[currentPrefix + sub.id + "_by"] && (
                                                        <p className="text-xs text-green-600 ml-6">
                                                            {"\u{2713}"} {checks[currentPrefix + sub.id + "_by"]} {"\u{2014}"} {checks[currentPrefix + sub.id + "_at"]}
                                                        </p>
                                                    )}
                                                </div>
                                            ))}
                                        </div>
                                    )}

                                    {/* Photo capture */}
                                    {item.requirePhoto && !editMode && (
                                        <div className="px-3 pb-3 border-t border-gray-100 pt-2">
                                            {photoUrl ? (
                                                <div>
                                                    <div className="flex items-center gap-2 mb-1">
                                                        <span className="text-xs text-green-600 font-bold">{"\u{2713}"} {language === "es" ? "Foto tomada" : "Photo taken"}</span>
                                                        <span className="text-xs text-gray-400">{checks[currentPrefix + item.id + "_photoTime"] ? new Date(checks[currentPrefix + item.id + "_photoTime"]).toLocaleTimeString() : ""}</span>
                                                    </div>
                                                    <img src={photoUrl} alt={language === 'es' ? 'Foto de tarea' : 'Task photo'} loading="lazy" decoding="async" className="rounded-lg border border-gray-200 max-w-full cursor-pointer" style={{ maxHeight: "150px" }}
                                                        onClick={() => {
                                                            openExternalUrl(photoUrl);
                                                        }} />
                                                </div>
                                            ) : (
                                                <div>
                                                    <input type="file" accept="image/*" capture="environment"
                                                        onChange={e => handlePhotoCapture(e, item.id)}
                                                        className="hidden" id={"photo-" + item.id} />
                                                    {/* FIX (2026-05-14): don't pre-set capturingPhoto on click — that
                                                        was racing the file picker and breaking the upload guard.
                                                        handlePhotoCapture sets it when an upload actually starts. */}
                                                    <button onClick={() => { document.getElementById("photo-" + item.id)?.click(); }}
                                                        disabled={capturingPhoto === item.id}
                                                        className="flex items-center gap-1.5 px-3 py-1.5 bg-blue-50 border border-blue-200 rounded-lg text-xs font-bold text-blue-700 hover:bg-blue-100 transition">
                                                        {capturingPhoto === item.id
                                                            ? (language === "es" ? "\u{23F3} Subiendo..." : "\u{23F3} Uploading...")
                                                            : (language === "es" ? "\u{1F4F8} Tomar foto" : "\u{1F4F8} Take photo")}
                                                    </button>
                                                </div>
                                            )}
                                        </div>
                                    )}
                                    {/* Follow-up question prompt {"\u{2014}"} shows when task is completed */}
                                    {item.followUp && item.followUp.question && (showFollowUpFor === item.id || (taskComplete && !checks[currentPrefix + item.id + "_followUp"])) && (
                                        <div className="mx-3 mb-3 p-3 bg-blue-50 border-2 border-blue-300 rounded-xl">
                                            <p className="text-sm font-bold text-blue-800 mb-2">{"\u{2753}"} {item.followUp.question}</p>
                                            {item.followUp.type === "dropdown" && item.followUp.options ? (
                                                <div className="space-y-1.5">
                                                    {item.followUp.options.map((opt, oi) => (
                                                        <button key={oi} onClick={() => saveFollowUpAnswer(item.id, opt)}
                                                            className="w-full text-left px-3 py-2 bg-white border border-blue-200 rounded-lg text-sm font-medium hover:bg-blue-100 hover:border-blue-400 transition">
                                                            {opt}
                                                        </button>
                                                    ))}
                                                </div>
                                            ) : (
                                                <div className="flex gap-2">
                                                    <input type="text" value={followUpAnswers[item.id] || ""}
                                                        onChange={e => setFollowUpAnswers(prev => ({...prev, [item.id]: e.target.value}))}
                                                        placeholder={language === "es" ? "Escribe tu respuesta..." : "Type your answer..."}
                                                        className="flex-1 px-3 py-2 border border-blue-200 rounded-lg text-sm focus:outline-none focus:border-blue-500"
                                                        onKeyDown={e => { if (e.key === "Enter" && followUpAnswers[item.id]?.trim()) saveFollowUpAnswer(item.id, followUpAnswers[item.id].trim()); }} />
                                                    <button onClick={() => { if (followUpAnswers[item.id]?.trim()) saveFollowUpAnswer(item.id, followUpAnswers[item.id].trim()); }}
                                                        className="px-3 py-2 bg-blue-600 text-white rounded-lg text-xs font-bold hover:bg-blue-700">
                                                        {"\u{2713}"}
                                                    </button>
                                                </div>
                                            )}
                                        </div>
                                    )}
                                    {/* Show saved answer */}
                                    {item.followUp && checks[currentPrefix + item.id + "_followUp"] && showFollowUpFor !== item.id && (
                                        <div className="mx-3 mb-2 px-3 py-1.5 bg-gray-50 rounded-lg border border-gray-200">
                                            <p className="text-xs text-gray-500">{"\u{2753}"} {item.followUp.question}</p>
                                            <p className="text-sm font-bold text-gray-700">{"\u{1F4AC}"} {checks[currentPrefix + item.id + "_followUp"]}</p>
                                        </div>
                                    )}
                                </div>
                            );
                        })}

                        {editMode && !showAddForm && (
                            <button onClick={() => { setShowAddForm(true); setEditingIdx(null); }}
                                className="w-full mt-2 p-3 rounded-lg border-2 border-dashed border-gray-300 text-gray-500 text-sm font-bold hover:border-mint-300 hover:text-mint-600 hover:bg-mint-50 transition flex items-center justify-center gap-2">
                                + {language === "es" ? "Agregar tarea" : "Add task"}
                            </button>
                        )}

                        {editMode && showAddForm && (
                            <div className="mt-2 p-3 rounded-lg border-2 border-green-300 bg-green-50">
                                <input type="text" value={newTask} onChange={e => setNewTask(e.target.value)}
                                    placeholder={language === "es" ? "Nueva tarea..." : "New task..."}
                                    className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm mb-2 focus:outline-none focus:border-green-400" autoFocus />
                                {/* Category picker */}
                                <div className="mb-2">
                                    <label className="text-xs font-bold text-gray-600 block mb-1">{language === "es" ? "Categoría" : "Category"}</label>
                                    <div className="flex flex-wrap gap-1">
                                        {TASK_CATEGORIES.map(c => (
                                            <button key={c.id} onClick={() => setNewCategory(c.id)}
                                                className={`px-2 py-1 rounded-full text-[11px] font-bold border transition ${newCategory === c.id ? c.color + " ring-2 ring-offset-1 ring-gray-700" : "bg-white text-gray-500 border-gray-300 hover:bg-gray-50"}`}>
                                                {c.emoji} {language === "es" ? c.labelEs : c.labelEn}
                                            </button>
                                        ))}
                                    </div>
                                </div>
                                {/* Recurrence picker */}
                                <div className="mb-2">
                                    <label className="text-xs font-bold text-gray-600 block mb-1">🔁 {language === "es" ? "Recurrencia" : "Recurrence"}</label>
                                    <select value={newRecurrence} onChange={e => setNewRecurrence(e.target.value)}
                                        className="w-full border border-gray-200 rounded px-2 py-1 text-xs">
                                        {TASK_RECURRENCE.map(r => (
                                            <option key={r.id} value={r.id}>{language === "es" ? r.labelEs : r.labelEn}</option>
                                        ))}
                                    </select>
                                </div>
                                {/* Complete by time */}
                                <div className="flex items-center gap-2 mb-2">
                                    <label className="text-xs font-bold text-gray-600">{"\u{23F0}"} {language === "es" ? "Completar antes de:" : "Complete by:"}</label>
                                    <input type="time" value={newCompleteBy} onChange={e => setNewCompleteBy(e.target.value)}
                                        className="border border-gray-200 rounded px-2 py-1 text-xs" />
                                    {newCompleteBy && <button onClick={() => setNewCompleteBy("")} className="text-red-400 text-xs">{"\u{2715}"}</button>}
                                </div>
                                {/* Assign to (always visible, multi-select) */}
                                <div className="flex items-center gap-2 mb-2">
                                    <label className="text-xs font-bold text-gray-600">{String.fromCodePoint(0x1F464)} {language === "es" ? "Asignar a:" : "Assign to:"}</label>
                                    <select value="" onChange={e => { if (e.target.value) { const cur = newAssignTo ? (Array.isArray(newAssignTo) ? newAssignTo : [newAssignTo]) : []; if (!cur.includes(e.target.value)) setNewAssignTo([...cur, e.target.value]); } }}
                                        className="border border-gray-200 rounded px-2 py-1 text-xs flex-1">
                                        <option value="">{language === "es" ? "\u{2014} Agregar persona \u{2014}" : "\u{2014} Add person \u{2014}"}</option>
                                        {(staffList || []).filter(s => s.location === checklistLoc || s.location === "both").filter(s => !(Array.isArray(newAssignTo) ? newAssignTo : newAssignTo ? [newAssignTo] : []).includes(s.name)).map(s => (
                                            <option key={s.id} value={s.name}>{s.name}</option>
                                        ))}
                                    </select>
                                </div>
                                {(Array.isArray(newAssignTo) ? newAssignTo : newAssignTo ? [newAssignTo] : []).length > 0 && (
                                    <div className="flex flex-wrap gap-1 mb-2">
                                        {(Array.isArray(newAssignTo) ? newAssignTo : [newAssignTo]).map(name => (
                                            <span key={name} className="inline-flex items-center gap-1 px-2 py-0.5 bg-blue-100 text-blue-700 rounded-full text-xs font-bold">
                                                {name.split(" ")[0]}
                                                <button onClick={() => { const cur = Array.isArray(newAssignTo) ? newAssignTo : [newAssignTo]; setNewAssignTo(cur.filter(n => n !== name)); }}
                                                    className="text-blue-400 hover:text-red-500">{String.fromCodePoint(0x2715)}</button>
                                            </span>
                                        ))}
                                    </div>
                                )}
                                {/* Photo toggle */}
                                <label className="flex items-center gap-2 mb-2 text-xs cursor-pointer">
                                    <input type="checkbox" checked={newRequirePhoto} onChange={e => setNewRequirePhoto(e.target.checked)} className="w-4 h-4" />
                                    <span className="font-bold text-gray-600">{"\u{1F4F8}"} {language === "es" ? "Requiere foto" : "Require photo"}</span>
                                </label>
                                {/* Subtasks editor */}
                                <div className="mb-2">
                                    <p className="text-xs font-bold text-gray-500 mb-1">{language === "es" ? "Subtareas" : "Subtasks"}</p>
                                    {newSubtasks.map((sub, si) => (
                                        <div key={si} className="flex gap-1 mb-1">
                                            <input className="flex-1 border border-gray-200 rounded px-2 py-1 text-xs" value={sub.task}
                                                onChange={e => { const u = [...newSubtasks]; u[si] = {...u[si], task: e.target.value}; setNewSubtasks(u); }}
                                                placeholder={(language === "es" ? "Subtarea " : "Subtask ") + (si+1)} />
                                            <button onClick={() => setNewSubtasks(newSubtasks.filter((_,i) => i !== si))} className="text-red-400 text-xs px-1">{"\u{2715}"}</button>
                                        </div>
                                    ))}
                                    <button onClick={() => setNewSubtasks([...newSubtasks, {id: "", task: ""}])}
                                        className="text-xs text-mint-700 font-bold">+ {language === "es" ? "Agregar subtarea" : "Add subtask"}</button>
                                </div>
                                {/* Follow-up question editor */}
                                <div className="mb-2 border-t border-gray-200 pt-2">
                                    <div className="flex items-center justify-between mb-1">
                                        <p className="text-xs font-bold text-gray-500">{"\u{2753}"} {language === "es" ? "Pregunta al completar" : "Follow-up question"}</p>
                                        {!newFollowUp ? (
                                            <button onClick={() => setNewFollowUp({ type: "dropdown", question: "", options: [""] })}
                                                className="text-xs text-blue-600 font-bold">+ {language === "es" ? "Agregar" : "Add"}</button>
                                        ) : (
                                            <button onClick={() => setNewFollowUp(null)} className="text-red-400 text-xs">{"\u{2715}"} {language === "es" ? "Quitar" : "Remove"}</button>
                                        )}
                                    </div>
                                    {newFollowUp && (
                                        <div className="space-y-2 bg-blue-50 p-2 rounded border border-blue-200">
                                            <input type="text" value={newFollowUp.question} onChange={e => setNewFollowUp({...newFollowUp, question: e.target.value})}
                                                placeholder={language === "es" ? "Escribe la pregunta..." : "Type your question..."}
                                                className="w-full px-2 py-1.5 border border-gray-200 rounded text-xs focus:outline-none focus:border-blue-400" />
                                            <div className="flex gap-2">
                                                <button onClick={() => setNewFollowUp({...newFollowUp, type: "dropdown", options: newFollowUp.options?.length ? newFollowUp.options : [""]})}
                                                    className={`flex-1 py-1 rounded text-xs font-bold ${newFollowUp.type === "dropdown" ? "bg-blue-600 text-white" : "bg-white text-gray-600 border"}`}>
                                                    {language === "es" ? "Opciones" : "Choices"}
                                                </button>
                                                <button onClick={() => setNewFollowUp({...newFollowUp, type: "text"})}
                                                    className={`flex-1 py-1 rounded text-xs font-bold ${newFollowUp.type === "text" ? "bg-blue-600 text-white" : "bg-white text-gray-600 border"}`}>
                                                    {language === "es" ? "Texto libre" : "Text input"}
                                                </button>
                                            </div>
                                            {newFollowUp.type === "dropdown" && (
                                                <div className="space-y-1">
                                                    {(newFollowUp.options || []).map((opt, oi) => (
                                                        <div key={oi} className="flex gap-1">
                                                            <input className="flex-1 border border-gray-200 rounded px-2 py-1 text-xs" value={opt}
                                                                onChange={e => { const u = [...newFollowUp.options]; u[oi] = e.target.value; setNewFollowUp({...newFollowUp, options: u}); }}
                                                                placeholder={(language === "es" ? "Opción " : "Option ") + (oi+1)} />
                                                            <button onClick={() => { const u = newFollowUp.options.filter((_,i) => i !== oi); setNewFollowUp({...newFollowUp, options: u}); }}
                                                                className="text-red-400 text-xs px-1">{"\u{2715}"}</button>
                                                        </div>
                                                    ))}
                                                    <button onClick={() => setNewFollowUp({...newFollowUp, options: [...(newFollowUp.options || []), ""]})}
                                                        className="text-xs text-blue-600 font-bold">+ {language === "es" ? "Agregar opción" : "Add option"}</button>
                                                </div>
                                            )}
                                        </div>
                                    )}
                                </div>
                                <div className="flex items-center gap-2">
                                    <button onClick={addChecklistTask}
                                        className="px-3 py-1.5 bg-green-600 text-white text-xs font-bold rounded-lg">{language === "es" ? "Agregar" : "Add"}</button>
                                    <button onClick={() => { setShowAddForm(false); setNewTask(""); setNewRequirePhoto(false); setNewSubtasks([]); setNewCompleteBy(""); setNewAssignTo(""); setNewFollowUp(null); }}
                                        className="px-3 py-1.5 bg-gray-100 text-gray-600 text-xs font-bold rounded-lg">{language === "es" ? "Cancelar" : "Cancel"}</button>
                                </div>
                            </div>
                        )}

                        {/* Reset button {"\u{2014}"} admin only */}
                        {currentIsAdmin && (
                            <button onClick={resetAllChecklists}
                                className="w-full mt-4 py-3 rounded-xl font-bold text-sm bg-red-50 text-red-600 border-2 border-red-200 hover:bg-red-100 transition">
                                {language === "es" ? "\u{1F4BE} Guardar y Reiniciar Checklists" : "\u{1F4BE} Save & Reset Checklists"}
                            </button>
                        )}

                    </div>
                    {/* ─── Per-assignee columns next to master list ───
                        ADMIN ONLY. Andrew 2026-05-29: non-admin staff
                        see just the master (already filtered to their
                        own tasks); the right-side columns would be
                        redundant noise on their phone. */}
                    {currentIsAdmin && assigneeColumns.map(([name, list]) => {
                        const initials = name.split(' ').map(p => p[0]).join('').slice(0, 2).toUpperCase();
                        return (
                            <div key={name}
                                className="w-[82vw] sm:w-[260px] shrink-0 bg-white border border-dd-line rounded-xl p-3 flex flex-col">
                                <div className="flex items-center gap-2 mb-2 pb-2 border-b border-dd-line/60">
                                    <span className="inline-flex items-center justify-center w-9 h-9 rounded-full bg-dd-sage-50 text-dd-green-700 font-bold text-xs shrink-0">
                                        {initials}
                                    </span>
                                    <div className="min-w-0 flex-1">
                                        <div className="text-sm font-bold text-dd-text truncate leading-tight">{name}</div>
                                        <div className="text-[10px] text-dd-text-2">
                                            {list.length} {language === 'es'
                                                ? (list.length === 1 ? 'tarea' : 'tareas')
                                                : (list.length === 1 ? 'task' : 'tasks')}
                                        </div>
                                    </div>
                                </div>
                                <div className="space-y-1.5 -mx-1 px-1">
                                    {list.map((t) => {
                                        // Per-assignee done state — `done`
                                        // means THIS column's staff checked
                                        // it. Other columns + master pull
                                        // their own slot. The column row
                                        // turns green only for assignees
                                        // who completed it.
                                        const done = isDoneForAssignee(t, name);
                                        const cat = getCategoryFor(t);
                                        const tAssignees = assigneesTodayById.get(t.id) || [];
                                        const hasSubs = t.subtasks && t.subtasks.length > 0;
                                        const subsTotal = hasSubs ? t.subtasks.length : 0;
                                        const subsDone = hasSubs ? t.subtasks.filter(s => checks[currentPrefix + s.id]).length : 0;
                                        const myDoneTime = checks[assigneeDoneKey(t.id, name)];
                                        const completedAt = myDoneTime;
                                        const photoUrl = checks[currentPrefix + t.id + "_photo"];
                                        const commentsKey = currentPrefix + t.id + "_comments";
                                        const tComments = Array.isArray(checks[commentsKey]) ? checks[commentsKey] : [];
                                        // Per-staff progress badge on the
                                        // assignee-chip strip so each col
                                        // shows how many other slots are
                                        // also done.
                                        const _prog = getAssigneeProgress(t, tAssignees);
                                        // Deadline urgency colors mirror master row.
                                        let tUrg = null;
                                        if (t.completeBy && !done) {
                                            const curMin = minutesNow;
                                            const [dh, dm] = t.completeBy.split(":").map(Number);
                                            const deadMin = dh * 60 + dm;
                                            if (curMin >= deadMin) tUrg = "overdue";
                                            else if (curMin >= deadMin - 30) tUrg = "warning";
                                        }
                                        return (
                                            <div key={t.id}
                                                className={`rounded-lg border-2 transition overflow-hidden ${
                                                    done ? 'border-green-300 bg-green-50'
                                                    : tUrg === 'overdue' ? 'task-flash-red'
                                                    : tUrg === 'warning' ? 'task-flash-yellow'
                                                    : 'border-gray-200 bg-white'
                                                }`}>
                                                <div className="flex items-start gap-2 p-2">
                                                    {!hasSubs && (
                                                        <input type="checkbox" checked={done}
                                                            onChange={() => togglePerAssigneeCheck(t.id, name, t)}
                                                            className="w-4 h-4 mt-0.5 text-mint-700 rounded focus:ring-2 focus:ring-mint-700 shrink-0" />
                                                    )}
                                                    <div className="flex-1 min-w-0">
                                                        {/* Title row with inline chips */}
                                                        <div className="flex items-center gap-1 flex-wrap">
                                                            <span className={`text-[12px] font-bold ${done ? 'line-through text-green-700' : 'text-gray-800'}`}>
                                                                {t.task}
                                                            </span>
                                                            {cat.id !== 'other' && (
                                                                <span className={`text-[9px] font-bold px-1 py-px rounded-full border ${cat.color}`}>
                                                                    {cat.emoji}
                                                                </span>
                                                            )}
                                                            {t.recurrence && t.recurrence !== 'daily' && (
                                                                <span className="text-[9px] font-bold px-1 py-px rounded-full bg-cyan-100 text-cyan-800 border border-cyan-300">
                                                                    🔁
                                                                </span>
                                                            )}
                                                            {t.requirePhoto && (
                                                                <span className={`text-[10px] ${photoUrl ? 'text-green-600' : 'text-gray-400'}`} title={photoUrl ? 'Photo on file' : 'Photo required'}>📸</span>
                                                            )}
                                                            {t.completeBy && (
                                                                <span className={`text-[9px] font-bold px-1 py-px rounded-full whitespace-nowrap ${
                                                                    done ? 'bg-green-100 text-green-600'
                                                                    : tUrg === 'overdue' ? 'bg-red-600 text-white'
                                                                    : tUrg === 'warning' ? 'bg-yellow-400 text-yellow-900'
                                                                    : 'bg-orange-100 text-orange-600'
                                                                }`}>
                                                                    ⏰{t.completeBy.replace(/^0/, '')}
                                                                </span>
                                                            )}
                                                        </div>
                                                        {/* Subtask progress (column shows count, not the list itself) */}
                                                        {hasSubs && (
                                                            <p className="text-[10px] text-gray-500 mt-0.5">
                                                                ☑ {subsDone}/{subsTotal} {language === 'es' ? 'subtareas' : 'subtasks'}
                                                            </p>
                                                        )}
                                                        {/* Assignee chips */}
                                                        {tAssignees.length > 0 && (
                                                            <div className="flex flex-wrap gap-0.5 mt-1">
                                                                {tAssignees.map(n => (
                                                                    <span key={n} className={`inline-flex items-center px-1 py-px rounded-full text-[9px] font-bold ${n === name ? 'bg-dd-green text-white' : 'bg-blue-100 text-blue-700'}`}>
                                                                        👤 {n.split(' ')[0]}
                                                                    </span>
                                                                ))}
                                                            </div>
                                                        )}
                                                        {/* +Assign button — admin/manager only, opens the
                                                            same picker the master row uses. */}
                                                        {(currentIsAdmin || /manager/i.test(staffRole?.role || '')) && (
                                                            <button onClick={(e) => { e.stopPropagation(); const origIdx = allTasks.findIndex(x => x.id === t.id); if (origIdx >= 0) setAssigningTaskIdx(origIdx); }}
                                                                className="mt-1 inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-white border border-dd-line hover:bg-dd-bg text-[10px] font-bold text-dd-text-2">
                                                                👤 {tAssignees.length === 0
                                                                    ? `+ ${language === 'es' ? 'Asignar' : 'Assign'}`
                                                                    : (language === 'es' ? 'Editar' : 'Edit')}
                                                            </button>
                                                        )}
                                                        {/* Completed-by stamp — this column's staff,
                                                            their own timestamp. Other assignees show
                                                            in their own columns / chips. */}
                                                        {!hasSubs && done && (
                                                            <p className="text-[10px] text-green-600 mt-0.5">
                                                                ✓ {name} {completedAt && `— ${completedAt}`}
                                                            </p>
                                                        )}
                                                        {/* Overall progress mini-badge when there is
                                                            more than 1 assignee on the task — so each
                                                            assignee can glance and see "I am 1/2" */}
                                                        {tAssignees.length > 1 && (
                                                            <p className="text-[10px] text-dd-text-2 mt-0.5">
                                                                {_prog.done}/{_prog.total} {language === 'es' ? 'completos' : 'done'}
                                                            </p>
                                                        )}
                                                        {/* Photo capture — same handler as master row.
                                                            Andrew 2026-05-28: "you put the emoji of the
                                                            photo required but not the functional button
                                                            that says take photo." Each column gets its
                                                            own hidden <input> with a column-scoped id so
                                                            the picker still works when the master row
                                                            for this task is offscreen/filtered out. */}
                                                        {t.requirePhoto && (
                                                            <div className="mt-1.5">
                                                                {photoUrl ? (
                                                                    <a href={photoUrl} target="_blank" rel="noopener noreferrer"
                                                                        className="inline-block">
                                                                        <img src={photoUrl} alt={language === 'es' ? 'Foto de tarea' : 'Task photo'}
                                                                            loading="lazy" decoding="async"
                                                                            className="rounded border border-gray-200 max-h-20" />
                                                                    </a>
                                                                ) : (
                                                                    <>
                                                                        <input type="file" accept="image/*" capture="environment"
                                                                            onChange={e => handlePhotoCapture(e, t.id)}
                                                                            className="hidden" id={`photo-col-${name}-${t.id}`} />
                                                                        <button
                                                                            onClick={(e) => { e.stopPropagation(); document.getElementById(`photo-col-${name}-${t.id}`)?.click(); }}
                                                                            disabled={capturingPhoto === t.id}
                                                                            className="inline-flex items-center gap-1 px-2 py-1 bg-blue-50 border border-blue-200 rounded text-[10px] font-bold text-blue-700 hover:bg-blue-100">
                                                                            {capturingPhoto === t.id
                                                                                ? (language === 'es' ? '⏳ Subiendo' : '⏳ Uploading')
                                                                                : (language === 'es' ? '📸 Tomar foto' : '📸 Take photo')}
                                                                        </button>
                                                                    </>
                                                                )}
                                                            </div>
                                                        )}
                                                        {/* Notes count + add note (mirrors master) */}
                                                        {(() => {
                                                            const isOpen = openCommentTask === t.id;
                                                            return (
                                                                <div className="mt-1">
                                                                    <button onClick={(e) => { e.stopPropagation(); setOpenCommentTask(isOpen ? null : t.id); setCommentDraft(""); }}
                                                                        className={`text-[10px] font-bold underline ${tComments.length > 0 ? 'text-blue-700' : 'text-gray-500'}`}>
                                                                        💬 {tComments.length > 0
                                                                            ? `${tComments.length} ${language === 'es' ? 'nota(s)' : 'note(s)'}`
                                                                            : (language === 'es' ? 'Nota' : 'Note')}
                                                                    </button>
                                                                    {isOpen && (
                                                                        <div className="mt-1 bg-blue-50 border border-blue-200 rounded p-1.5 space-y-1">
                                                                            {tComments.map((c, ci) => (
                                                                                <div key={ci} className="flex items-start justify-between gap-1 bg-white rounded p-1 border border-blue-100">
                                                                                    <div className="text-[10px] flex-1 min-w-0">
                                                                                        <span className="font-bold text-blue-800">{c.by}</span>
                                                                                        <div className="text-gray-700">{c.text}</div>
                                                                                    </div>
                                                                                    <button onClick={() => removeTaskComment(t.id, ci)} className="text-red-400 text-xs">×</button>
                                                                                </div>
                                                                            ))}
                                                                            <div className="flex gap-1">
                                                                                <input type="text" value={commentDraft}
                                                                                    onChange={e => setCommentDraft(e.target.value)}
                                                                                    onKeyDown={e => { if (e.key === 'Enter' && commentDraft.trim()) { addTaskComment(t.id, commentDraft, t); setCommentDraft(""); } }}
                                                                                    placeholder={language === 'es' ? 'Anota...' : 'Note...'}
                                                                                    className="flex-1 px-1.5 py-0.5 border border-blue-200 rounded text-[10px]" />
                                                                                <button onClick={() => { if (commentDraft.trim()) { addTaskComment(t.id, commentDraft, t); setCommentDraft(""); } }}
                                                                                    disabled={!commentDraft.trim()}
                                                                                    className={`px-1.5 rounded text-[10px] font-bold ${commentDraft.trim() ? 'bg-blue-600 text-white' : 'bg-gray-200 text-gray-400'}`}>
                                                                                    ✓
                                                                                </button>
                                                                            </div>
                                                                        </div>
                                                                    )}
                                                                </div>
                                                            );
                                                        })()}
                                                    </div>
                                                </div>
                                            </div>
                                        );
                                    })}
                                </div>
                            </div>
                        );
                    })}
                    </div>
                );
            };

            // ── Cart data memoization (Andrew 2026-05-29 perf batch D) ──
            //
            // The cart modal lives inside an IIFE deeper in the JSX
            // (`{showCart && (() => { ... })()}`). Before this memo,
            // every parent re-render — sauce updates, checklist ticks,
            // inventory snapshots, ANYTHING — re-ran 150 lines of
            // compute that walks every inventory item + every vendor
            // count + every vendor price source to derive cart rows,
            // sort them, build the vendor list, compute per-vendor
            // totals, and compute the best-mix totals. With 200+ cart
            // items × 8 vendors that's measurable work per render.
            //
            // The IIFE pattern blocks an in-place useMemo (hooks can't
            // live in IIFEs). So we hoist the pure-data derivation to
            // component scope here, gated on showCart so the work
            // skips entirely when the cart is closed. The IIFE just
            // reads the memoized fields.
            //
            // Closure-bound helpers (effectiveVendor, assignRow,
            // findVendorEntry, vendorColor) stay inside the IIFE —
            // they're cheap to construct and tie to setState callbacks
            // that change identity per render.
            // Ids the cart / prints / Place order can actually show — the cart
            // bar counts only these, so its number matches what gets ordered
            // (it used to count leftover ids no list has). 2026-12-12 review.
            const knownInvIds = useMemo(() => {
                const ids = new Set();
                for (const cat of INVENTORY_CATEGORIES) for (const item of (cat.items || [])) ids.add(item.id);
                for (const cat of customInventory) for (const item of (cat.items || [])) ids.add(item.id);
                return ids;
            }, [customInventory]);
            const cartData = useMemo(() => {
                if (!showCart) return null;
                const findVendorEntry = (vendor, vendorId) => {
                    const src = vendor === "sysco"
                        ? (syscoPricingData?.sorted || [])
                        : (usfoodsPricingData?.sorted || []);
                    const found = src.find(([k]) => k === vendorId);
                    return found ? found[1] : null;
                };
                const rows = [];
                const itemLookup = new Map();
                for (const cat of INVENTORY_CATEGORIES) {
                    for (const item of (cat.items || [])) {
                        itemLookup.set(item.id, { item, categoryName: cat.name });
                    }
                }
                for (const cat of customInventory) {
                    for (const item of (cat.items || [])) {
                        itemLookup.set(item.id, { item, categoryName: cat.name });
                    }
                }
                Object.entries(inventory).forEach(([id, rawQty]) => {
                    const qty = Number(rawQty) || 0;
                    if (qty <= 0) return;
                    const lookup = itemLookup.get(id);
                    if (!lookup) return;
                    const { item, categoryName } = lookup;
                    rows.push({
                        kind: "master",
                        id: item.id,
                        name: language === "es" && item.nameEs ? item.nameEs : item.name,
                        altName: item.name,
                        category: categoryName,
                        qty,
                        vendorPrices: invToVendorPrices[item.id] || [],
                        preferredVendor: item.preferredVendor || item.vendor || "",
                        pack: item.pack,
                        addedFromVendor: item.addedFromVendor,
                    });
                });
                Object.entries(vendorCounts).forEach(([key, qty]) => {
                    if (qty <= 0) return;
                    const [vendor, vendorId] = key.split(":");
                    const data = findVendorEntry(vendor, vendorId);
                    const vendorName = vendor === "sysco" ? "Sysco" : "US Foods";
                    if (!data) {
                        // 2026-07-27 (audit O1) — vendor_prices doc not loaded
                        // yet (or the item left the feed). NEVER drop the row:
                        // the cart bar already counts it, so the order must
                        // list it too. Priceless placeholder — name marks it
                        // as unresolved, price null renders as "—"/missing.
                        rows.push({
                            kind: "vendor-only",
                            id: key,
                            name: `${vendorName} #${vendorId} (?)`,
                            category: "Other",
                            qty,
                            vendorPrices: [{ vendor: vendorName, vendorId, price: null, pack: null }],
                            preferredVendor: vendorName,
                            pack: null,
                            vendorOnlyOrigin: vendorName,
                        });
                        return;
                    }
                    rows.push({
                        kind: "vendor-only",
                        id: key,
                        name: data.name || `${vendorName} #${vendorId}`,
                        category: data.category || "Other",
                        qty,
                        vendorPrices: [{
                            vendor: vendorName, vendorId,
                            price: data.price, pack: data.pack,
                            brand: data.brand, unit: data.unit,
                        }],
                        preferredVendor: vendorName,
                        pack: data.pack,
                        vendorOnlyOrigin: vendorName,
                    });
                });
                rows.sort((a, b) =>
                    (a.category || "").localeCompare(b.category || "") ||
                    (a.name || "").localeCompare(b.name || ""));
                const vendorSet = new Set();
                rows.forEach(r => r.vendorPrices.forEach(p => p.price != null && vendorSet.add(p.vendor)));
                const vendorList = Array.from(vendorSet).sort();
                const vendorTotals = {};
                vendorList.forEach(v => vendorTotals[v] = { lineTotal: 0, items: 0, missing: 0 });
                rows.forEach(r => {
                    vendorList.forEach(v => {
                        const p = r.vendorPrices.find(vp => vp.vendor === v);
                        if (p && p.price) {
                            vendorTotals[v].lineTotal += r.qty * p.price;
                            vendorTotals[v].items += 1;
                        } else {
                            vendorTotals[v].missing += 1;
                        }
                    });
                });
                let bestMixSum = 0;
                let uncovered = 0;
                const bestMixByVendor = {};
                vendorList.forEach(v => bestMixByVendor[v] = { lineTotal: 0, items: 0 });
                rows.forEach(r => {
                    const cheapest = r.vendorPrices.find(p => p.price != null);
                    if (cheapest) {
                        bestMixSum += r.qty * cheapest.price;
                        if (!bestMixByVendor[cheapest.vendor]) bestMixByVendor[cheapest.vendor] = { lineTotal: 0, items: 0 };
                        bestMixByVendor[cheapest.vendor].lineTotal += r.qty * cheapest.price;
                        bestMixByVendor[cheapest.vendor].items += 1;
                    } else {
                        uncovered += 1;
                    }
                });
                const totalItems = rows.length;
                const totalQty = rows.reduce((s, r) => s + r.qty, 0);
                return {
                    rows, vendorList, vendorTotals, bestMixSum, uncovered,
                    bestMixByVendor, totalItems, totalQty,
                };
            }, [
                showCart, inventory, vendorCounts, customInventory,
                syscoPricingData, usfoodsPricingData, invToVendorPrices,
                language,
            ]);

            // 2026-07-22 (audit perf) — hoisted vendor-view grouping. The
            // VENDOR VIEW IIFE below rebuilt + sorted vendorGroups over all
            // ~250 items on EVERY render (~4 renders per +/- tap). Same
            // hoist-out-of-the-IIFE pattern as cartData above. `inventory`
            // is only a real input when the Counted filter is ON, so the
            // dep is gated — plain count taps don't re-run the grouping.
            const vendorViewData = useMemo(() => {
                if (invViewMode !== "vendor") return null;
                const vendorGroups = {};
                const searchLower = (invSearchDeferred || "").toLowerCase().trim();
                customInventory.forEach((cat, catIdx) => {
                    cat.items.forEach((item, iIdx) => {
                        // 2026-08-31 hygiene fix: group by the SAME field precedence the
                // row labels / cart use — the dropdown-set preferredVendor first.
                // (Was legacy item.vendor only, so re-assigning a vendor moved the
                // label but not the grouping.)
                const v = item.preferredVendor || item.vendor || item.supplier || "Other";
                        if (!vendorGroups[v]) vendorGroups[v] = [];
                        const kept = invKeepIds.has(item.id);
                        const matchesCounted = kept || !invShowOnlyCounted || (inventory[item.id] || 0) > 0;
                        // 2026-07-27 (audit O4) — Vendor view ignored the "Low
                        // Only" toggle while category/location/split applied it.
                        // Same min-based low test as those views.
                        let matchesLow = true;
                        if (invShowOnlyLow && !kept) {
                            const min = Number(item?.min);
                            const c = Number(inventory[item.id] || 0);
                            matchesLow = Number.isFinite(min) && min > 0 && c > 0 && c <= min;
                        }
                        if (itemMatchesSearchAi(item, searchLower) && matchesCounted && matchesLow
                            && (kept || !invPersonFilterDeferred || invPersonMatches(item.id))) {
                            vendorGroups[v].push({ ...item, catIdx, itemIdx: iIdx, catName: cat.name, catNameEs: cat.nameEs });
                        }
                    });
                });
                Object.values(vendorGroups).forEach(list => list.sort((a, b) => a.name.localeCompare(b.name)));
                const vendorNames = Object.keys(vendorGroups)
                    .filter(v => vendorGroups[v].length > 0)
                    .sort((a, b) => vendorGroups[b].length - vendorGroups[a].length);
                return { vendorGroups, vendorNames };
            }, [
                invViewMode, customInventory, invSearchDeferred, invShowOnlyCounted, invShowOnlyLow, invKeepIds,
                // M4 (2026-09-23): invPersonMatches is rebuilt on every count-meta
                // change (every tap / snapshot) — it's only a real input while a
                // person filter is set, so gate it like `inventory` below; plain
                // taps no longer rebuild + re-sort the whole vendor grouping.
                invPersonFilterDeferred,
                // eslint-disable-next-line react-hooks/exhaustive-deps
                invPersonFilterDeferred ? invPersonMatches : null,
                // AI search hits (was read but missing from the deps, so AI
                // results only showed up after some other input changed).
                itemMatchesSearchAi,
                // eslint-disable-next-line react-hooks/exhaustive-deps
                (invShowOnlyCounted || invShowOnlyLow) ? inventory : null,
            ]);

            // Location view: flatten + filter + group by location, memoized
            // (2026-09-23) — was rebuilt inline on every render (~4 per tap).
            // Same gated deps as vendorViewData: `inventory` only matters with
            // the Counted/Low filters on, invPersonMatches only with a person
            // filter set. ⚠ Declared ABOVE every reader (TDZ — see the
            // vendorCounts note near the top).
            const locationViewData = useMemo(() => {
                if (invViewMode !== "location") return null;
                const searchLower = (invSearchDeferred || "").toLowerCase().trim();
                // Flatten every item across categories. Preserve a name-only
                // badge so the user can still see what kind of item it is.
                const allItems = [];
                for (const cat of customInventory) {
                    for (const it of (cat.items || [])) {
                        allItems.push({ it, catName: (language === 'es' && cat.nameEs) ? cat.nameEs : cat.name });
                    }
                }
                // Apply the same filters the Master List does.
                const filtered = allItems.filter(({ it }) => {
                    if (searchLower && !itemMatchesSearchAi(it, searchLower)) return false;
                    if (invKeepIds.has(it.id)) return true;
                    if (invShowOnlyCounted && !((inventory[it.id] || 0) > 0)) return false;
                    if (invShowOnlyLow) {
                        const min = Number(it?.min);
                        if (!Number.isFinite(min) || min <= 0) return false;
                        const c = Number(inventory[it.id] || 0);
                        if (!(c > 0 && c <= min)) return false;
                    }
                    if (invPersonFilterDeferred && !invPersonMatches(it.id)) return false;
                    return true;
                });
                // Group by location. Items without one go to a special bucket
                // that sorts last so they're easy to spot and fix.
                // Case/space-insensitive grouping (2026-09-23): "hallway" and
                // "Hallway" land in ONE section. Display only — the stored
                // item.location is never rewritten.
                const customByLower = new Map();
                const byLoc = new Map();
                for (const row of filtered) {
                    const key = locationGroupKey(row.it.location, customByLower);
                    if (!byLoc.has(key)) byLoc.set(key, []);
                    byLoc.get(key).push(row);
                }
                // Order: canonical INVENTORY_LOCATIONS first (in their declared
                // order), then any non-canonical custom locations
                // alphabetically, then UNASSIGNED at the bottom.
                const canonical = INVENTORY_LOCATIONS.filter(l => byLoc.has(l));
                const customLocs = [...byLoc.keys()]
                    .filter(l => l !== UNASSIGNED_LOCATION && !INVENTORY_LOCATIONS.includes(l))
                    .sort();
                const orderedLocs = [...canonical, ...customLocs];
                if (byLoc.has(UNASSIGNED_LOCATION)) orderedLocs.push(UNASSIGNED_LOCATION);
                return { byLoc, orderedLocs };
            }, [
                invViewMode, customInventory, invSearchDeferred, itemMatchesSearchAi, language,
                invShowOnlyCounted, invShowOnlyLow, invPersonFilterDeferred, invKeepIds,
                // eslint-disable-next-line react-hooks/exhaustive-deps
                invPersonFilterDeferred ? invPersonMatches : null,
                // eslint-disable-next-line react-hooks/exhaustive-deps
                (invShowOnlyCounted || invShowOnlyLow) ? inventory : null,
            ]);
            // Pinned location bubbles: sections + jump handler memoized so the
            // memo()'d InventoryLocationJumpBar only re-renders when a section's
            // total / counted number actually changes (not on every tap).
            const locationCountedSig = locationViewData
                ? locationViewData.orderedLocs.map(loc => (locationViewData.byLoc.get(loc) || []).reduce(
                    (n, { it }) => n + ((inventory[it.id] || 0) > 0 ? 1 : 0), 0)).join(',')
                : '';
            const locationJumpSections = useMemo(() => {
                if (!locationViewData) return [];
                const counted = locationCountedSig.split(',');
                return locationViewData.orderedLocs.map((loc, i) => ({
                    key: loc, total: (locationViewData.byLoc.get(loc) || []).length, counted: Number(counted[i]) || 0,
                }));
            }, [locationViewData, locationCountedSig]);
            const onLocationJump = useCallback((loc) => {
                setCollapsedCats(prev => (prev[`loc::${loc}`] ? { ...prev, [`loc::${loc}`]: false } : prev));
            }, []);

            // Access gate — AFTER every hook (see the audit-H2 note above)
            // so revoking opsAccess mid-session shows this screen instead
            // of crashing into the error boundary.
            if (!hasOpsAccess) {
                return (
                    <div className="flex flex-col items-center justify-center min-h-screen bg-gradient-to-b from-mint-50 to-white p-4">
                        <div className="bg-white rounded-lg border-2 border-mint-700 p-8 w-full max-w-sm text-center">
                            <h2 className="text-2xl font-bold text-mint-700 mb-2">{"\u{1F512}"} {t("dailyOps", language)}</h2>
                            <p className="text-gray-600">
                                {language === "es"
                                    ? "No tienes acceso a Operaciones. Pídele al gerente que te active el permiso."
                                    : "You don't have access to Operations. Ask a manager to enable it for you."}
                            </p>
                        </div>
                    </div>
                );
            }

            return (
                <div className="p-4 pb-bottom-nav">
                    {/* Page header row — title on the left, compact labor
                        bubble on the right when viewable. Andrew 2026-05-23:
                        was a full-width labor card (2xl emoji + 3xl number +
                        progress bar + 25% target marker + last-updated time
                        stamp) taking up the entire row above the sub-tabs.
                        Trimmed to a small color-coded pill in the corner —
                        the threshold colors (green ≤22, amber ≤27, red >27)
                        carry the at-a-glance signal, the progress bar and
                        timestamp moved off-screen. A subtle "⏱" appears
                        next to the % when the data is >10 min stale so
                        managers don't trust an outdated number; tap the
                        bubble for the full breakdown (time + delta). */}
                    <OpsLaborHeader language={language} canView={canViewLabor((staffList || []).find(s => s.name === staffName))} />

                    {/* Operations sub-tabs — underline style.
                        Andrew 2026-05-23: was a single filled-pill bar that
                        overflowed horizontally on phones ("one large line").
                        Replaced with the Linear / Notion / GitHub pattern —
                        text labels with a 2px dd-green underline on the
                        active tab, a single hairline below the whole row
                        as a separator. Reads as distinct sections, doesn't
                        compete with page content the way filled pills do.
                        Mechanics:
                          • parent has `border-b border-dd-line` for the
                            separator hairline.
                          • inner flex row has `-mb-px` so each button's
                            border-b-2 overlaps the parent border exactly,
                            making the active tab's green line "replace"
                            the gray separator at its column.
                          • buttons are `shrink-0` + `whitespace-nowrap` so
                            on a phone the row scrolls horizontally cleanly
                            instead of trying to squeeze 7 labels into 380px.
                            The scrollbar-thin pattern matches every other
                            horizontally-scrollable strip in the app
                            (ChatCenter sub-tabs, Schedule day strip). */}
                    {/* 2026-06-08 — Operations sub-nav. Andrew: on a phone the
                        7 tabs overflowed into a sideways scroll (had to swipe
                        right to reach Inventory/Prep). MOBILE now shows a 2-row
                        Apple-glass button grid (no horizontal scroll); DESKTOP
                        keeps the original underline tab strip, unchanged. One
                        shared tab list feeds both so they never drift. */}
                    {(() => {
                        const opsTabs = [
                            { id: 'checklist', en: 'Tasks',     es: 'Tareas',     icon: '✓' },
                            // Mgr Tasks sub-tab removed 2026-05-28 — the
                            // manager/shift-lead kanban now renders INSIDE the
                            // Tasks tab body (see renderChecklist).
                            { id: 'assign',    en: 'Assign',    es: 'Asignar',    icon: '🎯' },
                            { id: 'wall',      en: 'Wall',      es: 'Muro',       icon: '📺' },
                            { id: 'saucelog',  en: 'Sauce Log', es: 'Salsas',     icon: '🥢' },
                            { id: 'inventory', en: t('inventory', 'en'), es: t('inventory', 'es'), icon: '📦' },
                            { id: 'breaks',    en: 'Breaks',    es: 'Descansos',  icon: '☕' },
                            { id: 'prep',      en: 'Prep',      es: 'Prep',       icon: '🔪' },
                        ];
                        // Identical behavior to before — switch tab + reset the
                        // edit/add affordances so a half-open form doesn't bleed
                        // across tabs.
                        const pick = (id) => { setActiveTab(id); setEditMode(false); setEditingIdx?.(null); setShowAddForm?.(false); };
                        return (
                            <>
                                {/* MOBILE + TABLET (<lg) — Apple-glass button grid, no sideways scroll.
                                    Bumped sm:→lg: at ~640–750px the 7-tab desktop strip overflowed into a
                                    horizontal scroll (Andrew: "subs still in a scrolling line"), so the
                                    no-scroll grid now covers phones AND tablets. grid-cols-4 on phones
                                    (2 rows), md:grid-cols-7 makes it a single clean row once there's room. */}
                                <div className="lg:hidden grid grid-cols-4 md:grid-cols-7 gap-1.5 mb-4">
                                    {opsTabs.map(t2 => {
                                        const isActive = activeTab === t2.id;
                                        return (
                                            <button key={t2.id} type="button"
                                                aria-pressed={isActive}
                                                onClick={() => pick(t2.id)}
                                                className={`glass-button-apple !flex-col !gap-0.5 !px-1 !py-2 !text-[11px] rounded-2xl min-h-[3.4rem] font-bold text-center leading-tight ${
                                                    isActive ? '!text-dd-green ring-2 ring-dd-green/70' : '!text-dd-text-2'
                                                }`}>
                                                <span className="text-lg leading-none">{t2.icon}</span>
                                                <span className="break-words">{language === "es" ? t2.es : t2.en}</span>
                                            </button>
                                        );
                                    })}
                                </div>
                                {/* DESKTOP (≥lg) — original underline tab strip; at ≥1024px all 7 tabs
                                    fit without scrolling, so the strip is safe here. */}
                                <div className="hidden lg:block border-b border-dd-line mb-4">
                                    <div className="flex overflow-x-auto scrollbar-thin -mb-px">
                                        {opsTabs.map(t2 => {
                                            const isActive = activeTab === t2.id;
                                            return (
                                                <button key={t2.id}
                                                    onClick={() => pick(t2.id)}
                                                    className={`shrink-0 px-3 sm:px-4 py-2.5 text-sm font-bold whitespace-nowrap transition border-b-2 flex items-center gap-1.5 ${
                                                        isActive
                                                            ? 'text-dd-green border-dd-green'
                                                            : 'text-dd-text-2 border-transparent hover:text-dd-text hover:border-dd-line'
                                                    }`}>
                                                    <span className="opacity-90">{t2.icon}</span>
                                                    <span>{language === "es" ? t2.es : t2.en}</span>
                                                </button>
                                            );
                                        })}
                                    </div>
                                </div>
                            </>
                        );
                    })()}

                    {/* {"\u{2500}"}{"\u{2500}"} TASK DEADLINE ALERTS {"\u{2500}"}{"\u{2500}"} */}
                    {/* Floating (2026-12-12 review): the banners used to be inserted
                        ABOVE every tab at T-30, pushing the list down under a
                        finger. Now they float top-right, at most 3 shown. */}
                    {activeAlerts.length > 0 && (
                        <div className="fixed z-40 right-3 top-[calc(env(safe-area-inset-top,0px)+64px)] w-[min(92vw,380px)] space-y-2 pointer-events-none">
                            {activeAlerts.slice(0, 3).map(a => (
                                <div key={a.key} className={`pointer-events-auto flex items-center gap-2 px-3 py-2.5 rounded-xl border-2 shadow-lg ${
                                    a.type === "overdue" ? "bg-red-50 border-red-300" : "bg-yellow-50 border-yellow-300"
                                }`}>
                                    <span className="text-xl motion-safe:animate-pulse">{a.type === "overdue" ? "\u{1F6A8}" : "\u{23F0}"}</span>
                                    <div className="flex-1 min-w-0">
                                        <p className={`text-sm font-bold ${a.type === "overdue" ? "text-red-700" : "text-yellow-800"}`}>
                                            {a.taskName}
                                        </p>
                                        <p className={`text-xs ${a.type === "overdue" ? "text-red-500" : "text-yellow-600"}`}>
                                            {a.type === "overdue"
                                                ? (language === "es" ? `Venció a las ${a.timeStr} \u{2014} ` : `Due at ${a.timeStr} \u{2014} `)
                                                : (language === "es" ? `Vence a las ${a.timeStr} \u{2014} ` : `Due at ${a.timeStr} \u{2014} `)
                                            }
                                            <AlertMinutes type={a.type} deadline={a.deadline} fallback={a.message} es={language === "es"} />
                                        </p>
                                    </div>
                                    <button onClick={() => dismissAlert(a.key)}
                                        className={`text-xs font-bold px-2 py-1 rounded-lg ${a.type === "overdue" ? "bg-red-200 text-red-700" : "bg-yellow-200 text-yellow-700"}`}>
                                        {"\u{2715}"}
                                    </button>
                                </div>
                            ))}
                            {activeAlerts.length > 3 && (
                                <div className="pointer-events-auto text-right text-[11px] font-bold text-red-700 pr-1">
                                    +{activeAlerts.length - 3} {language === "es" ? "más" : "more"}
                                </div>
                            )}
                        </div>
                    )}

                    {/* Tasks tab — Andrew 2026-05-28 round 3: "lets
                        take the roll check out its not working / the
                        whole list is gone." The manager-vs-staff
                        branching was hiding his existing checklist
                        (the kanbans master list is a different
                        Firestore collection, so for managers it came
                        up empty). Reverted to a single render path:
                        everyone sees the existing checklist here, the
                        manager kanban stays in the dedicated Assign
                        sub-tab. */}
                    {/* Floats over the old content instead of being inserted above it. */}
                    {tabSwitching && (
                        <div className="fixed z-30 left-1/2 -translate-x-1/2 top-[calc(env(safe-area-inset-top,0px)+72px)] flex items-center gap-2 px-3 py-1.5 rounded-full bg-white shadow-md border border-dd-line text-dd-text-2 text-sm pointer-events-none">
                            <span className="inline-block w-4 h-4 border-2 border-dd-green/40 border-t-dd-green rounded-full animate-spin" />
                            {language === 'es' ? 'Cargando…' : 'Loading…'}
                        </div>
                    )}
                    {deferredActiveTab === "checklist" && renderChecklist()}

                    {deferredActiveTab === "assign" && (
                        <Suspense fallback={<div className="text-center py-10 text-dd-text-2 text-sm">{language === 'es' ? 'Cargando…' : 'Loading…'}</div>}>
                            <AssignTasksPanel
                                language={language}
                                staffName={staffName}
                                staffList={staffList}
                                isAdmin={currentIsAdmin}
                                isManager={currentIsManagerOp}
                                isShiftLead={!!(currentStaffRecord_op?.shiftLead || currentStaffRecord_op?.isShiftLead)}
                            />
                        </Suspense>
                    )}

                    {deferredActiveTab === "wall" && (
                        <Suspense fallback={<div className="text-center py-10 text-dd-text-2 text-sm">{language === 'es' ? 'Cargando…' : 'Loading…'}</div>}>
                            <WallTasksAdmin
                                language={language}
                                staffName={staffName}
                                staffList={staffList}
                                storeLocation={storeLocation}
                                isAdmin={currentIsAdmin}
                            />
                        </Suspense>
                    )}

                    {deferredActiveTab === "saucelog" && (
                        <Suspense fallback={<div className="h-32 bg-white rounded-xl border border-dd-line animate-pulse" />}>
                            <SauceLog
                                language={language}
                                staffName={staffName}
                                staffList={staffList}
                                storeLocation={storeLocation}
                            />
                        </Suspense>
                    )}

                    {/* ── Merge Items Modal — pick a target master item to merge the source into ── */}
                    {mergeSource && (() => {
                        const src = mergeSource.item;
                        const sourceCount = inventory[src.id] || 0;
                        // Count vendor matches that point at the source — surfaces the impact of the merge.
                        let pointingMatchCount = 0;
                        for (const v of Object.keys(vendorMatches || {})) {
                            for (const invId of Object.values(vendorMatches[v] || {})) {
                                if (invId === src.id) pointingMatchCount += 1;
                            }
                        }
                        const queryLower = (mergeSearchQuery || "").toLowerCase().trim();
                        const candidates = [];
                        customInventory.forEach((cat, cIdx) => {
                            const items = cat.items.filter(it => {
                                if (it.id === src.id) return false; // can't merge into self
                                if (!queryLower) return true;
                                const hay = (it.name || "") + " " + (it.nameEs || "") + " " + (it.id || "");
                                return hay.toLowerCase().includes(queryLower);
                            });
                            if (items.length > 0) {
                                candidates.push({ cIdx, catName: cat.name, catNameEs: cat.nameEs, items });
                            }
                        });
                        const closeMerge = () => {
                            setMergeSource(null);
                            setMergeSearchQuery("");
                            setMergeError(null);
                            setMergeSaving(false);
                        };
                        const handleMergeClick = async (targetCatIdx, targetItem) => {
                            const targetItemIdx = customInventory[targetCatIdx].items.findIndex(it => it.id === targetItem.id);
                            // Compute the full set of vendor data that will follow the source
                            // into the target — vendor_matches (Sysco/USFoods SKU links),
                            // vendorOptions entries the target doesn't already have, and any
                            // scalar vendor fields the target is missing. The plain count
                            // from pointingMatchCount alone undersells the impact.
                            const tOpts = Array.isArray(targetItem.vendorOptions) ? targetItem.vendorOptions : [];
                            const sOpts = Array.isArray(src.vendorOptions) ? src.vendorOptions : [];
                            const tVendors = new Set(tOpts.map(o => o && o.vendor).filter(Boolean));
                            const newVendorOpts = sOpts.filter(o => o && o.vendor && !tVendors.has(o.vendor)).map(o => o.vendor);
                            const inheritFields = [];
                            for (const k of ["preferredVendor", "vendor", "supplier"]) {
                                if ((!targetItem[k] || targetItem[k] === "") && src[k]) inheritFields.push(`${k}=${src[k]}`);
                            }
                            const lines = [
                                language === "es"
                                    ? `Fusionar "${src.name}" EN "${targetItem.name}"?`
                                    : `Merge "${src.name}" INTO "${targetItem.name}"?`,
                                "",
                                language === "es" ? "El destino heredará:" : "Target will inherit:",
                                pointingMatchCount > 0
                                    ? `  • ${pointingMatchCount} Sysco/US Foods ${language === "es" ? "coincidencia(s) SKU redirigida(s)" : "SKU match(es) redirected"}`
                                    : `  • ${language === "es" ? "0 coincidencias SKU directas a redirigir" : "0 direct SKU matches to redirect"}`,
                                newVendorOpts.length > 0
                                    ? `  • ${newVendorOpts.length} ${language === "es" ? "nueva(s) opción(es) de proveedor" : "new vendor option(s)"}: ${newVendorOpts.join(", ")}`
                                    : `  • ${language === "es" ? "Sin opciones de proveedor nuevas" : "No new vendor options"}`,
                                sourceCount > 0
                                    ? `  • ${language === "es" ? "Conteo combinado" : "Combined count"}: ${sourceCount} + ${(inventory[targetItem.id] || 0)}`
                                    : `  • ${language === "es" ? "Sin conteo de origen" : "No source count to combine"}`,
                                inheritFields.length > 0 ? `  • ${language === "es" ? "Campos heredados" : "Inherited fields"}: ${inheritFields.join(", ")}` : null,
                                "",
                                language === "es"
                                    ? `Luego "${src.name}" se eliminará. No se puede deshacer.`
                                    : `Then "${src.name}" will be deleted. Cannot be undone.`,
                            ].filter(Boolean);
                            const ok = window.confirm(lines.join("\n"));
                            if (!ok) return;
                            await mergeMasterItems(mergeSource.catIdx, mergeSource.itemIdx, targetCatIdx, targetItemIdx);
                        };
                        return (
                            <ModalPortal>
                            <div className="fixed inset-0 bg-black/50 z-50 flex items-end sm:items-center justify-center p-2">
                                <div className="bg-white rounded-2xl w-full sm:max-w-lg max-h-[90vh] flex flex-col overflow-hidden shadow-2xl border-2 border-purple-300">
                                    <div className="px-4 py-3 bg-purple-700 text-white flex items-start justify-between gap-2">
                                        <div className="flex-1 min-w-0">
                                            <div className="text-xs opacity-80 uppercase tracking-wide">{language === "es" ? "Fusionar artículo" : "Merge item"}</div>
                                            <div className="font-bold text-sm truncate">↔️ {src.name}</div>
                                            <div className="text-xs opacity-80 mt-0.5">
                                                {language === "es" ? "Fuente:" : "Source:"} #{src.id}
                                                {sourceCount > 0 && ` · ${language === "es" ? "Conteo" : "count"}: ${sourceCount}`}
                                                {pointingMatchCount > 0 && ` · ${pointingMatchCount} ${language === "es" ? "coincidencia(s)" : "match(es)"}`}
                                            </div>
                                        </div>
                                        <button onClick={closeMerge} className="text-white/80 hover:text-white text-xl leading-none px-1">✕</button>
                                    </div>
                                    <div className="p-3 border-b border-gray-200">
                                        <input type="text" autoFocus value={mergeSearchQuery} onChange={e => setMergeSearchQuery(e.target.value)}
                                            placeholder={language === "es" ? "🔍 Buscar artículo destino..." : "🔍 Search target item..."}
                                            className="w-full px-3 py-2 border-2 border-gray-200 rounded-lg text-sm focus:outline-none focus:border-purple-700" />
                                        <p className="text-[11px] text-gray-500 mt-1">
                                            {language === "es"
                                                ? `Toca un artículo para fusionar "${src.name}" EN él. La fuente se eliminará.`
                                                : `Tap an item to merge "${src.name}" INTO it. The source will be deleted.`}
                                        </p>
                                    </div>
                                    <div className="flex-1 overflow-y-auto p-2 space-y-2">
                                        {candidates.length === 0 ? (
                                            <p className="text-center text-gray-400 text-sm py-6">{language === "es" ? "No se encontraron artículos" : "No items found"}</p>
                                        ) : candidates.map(group => (
                                            <div key={group.cIdx}>
                                                <div className="text-[10px] font-bold uppercase text-gray-500 px-2 py-1 bg-gray-50 sticky top-0">{language === "es" ? group.catNameEs : group.catName}</div>
                                                {group.items.map(it => {
                                                    const tCount = inventory[it.id] || 0;
                                                    return (
                                                        <button key={it.id}
                                                            disabled={mergeSaving}
                                                            onClick={() => handleMergeClick(group.cIdx, it)}
                                                            className={`w-full text-left px-3 py-2 rounded-lg border mt-1 transition ${mergeSaving ? "opacity-50 cursor-wait" : "bg-white border-gray-200 hover:bg-purple-50 hover:border-purple-300"}`}>
                                                            <div className="text-sm font-medium text-gray-800">{language === "es" && it.nameEs ? it.nameEs : it.name}</div>
                                                            <div className="text-[11px] text-gray-500">
                                                                #{it.id}
                                                                {tCount > 0 && ` · ${language === "es" ? "Conteo" : "count"} ${tCount} → ${tCount + sourceCount}`}
                                                            </div>
                                                        </button>
                                                    );
                                                })}
                                            </div>
                                        ))}
                                    </div>
                                    {mergeError && (
                                        <div className="px-3 py-2 bg-red-100 border-t border-red-300 text-red-700 text-xs">
                                            ⚠️ {mergeError}
                                        </div>
                                    )}
                                    <div className="p-3 border-t border-gray-200 bg-gray-50">
                                        <button onClick={closeMerge} disabled={mergeSaving}
                                            className="w-full py-2 rounded-lg bg-mint-700 text-white text-xs font-bold hover:bg-mint-800 disabled:opacity-50">
                                            {language === "es" ? "Cancelar" : "Cancel"}
                                        </button>
                                    </div>
                                </div>
                            </div>
                            </ModalPortal>
                        );
                    })()}

                    {/* Global save-error toast — shows even after the match modal closes,
                        so silent Firestore-rule denials surface to the user. */}
                    {matchSaveError && (
                        <div className="fixed top-3 left-1/2 -translate-x-1/2 z-[60] max-w-md w-[95vw] rounded-xl border-2 border-red-400 bg-red-50 shadow-xl p-3 text-xs text-red-800 flex items-start gap-2">
                            <span className="text-base">⚠️</span>
                            <div className="flex-1 min-w-0">
                                <div className="font-bold mb-0.5">{language === "es" ? "Error al guardar coincidencia" : "Match save failed"}</div>
                                <div className="break-words">{matchSaveError}</div>
                            </div>
                            <button onClick={() => setMatchSaveError(null)} className="text-red-600 hover:text-red-800 text-lg leading-none">✕</button>
                        </div>
                    )}

                    {/* ── Match Editor Modal (admin-only, shared across all vendors) ── */}
                    {matchEditor && (() => {
                        const { vendor, vendorId, vendorName, currentInvId } = matchEditor;
                        const queryLower = (matchSearchQuery || "").toLowerCase().trim();
                        // Build a flat list of inventory items grouped by category, filtered by search.
                        const candidates = [];
                        customInventory.forEach((cat, cIdx) => {
                            const matchedItems = cat.items.filter(it => {
                                if (!queryLower) return true;
                                const hay = (it.name || "") + " " + (it.nameEs || "") + " " + (it.id || "");
                                return hay.toLowerCase().includes(queryLower);
                            });
                            if (matchedItems.length > 0) {
                                candidates.push({ catName: cat.name, catNameEs: cat.nameEs, catIdx: cIdx, items: matchedItems });
                            }
                        });
                        const closeEditor = () => {
                            setMatchEditor(null);
                            setMatchSearchQuery("");
                            setAddingToMaster(false);
                            setNewMasterName("");
                            setNewMasterNameEs("");
                            setNewMasterCatIdx(0);
                            setNewMasterSaving(false);
                        };
                        // Default the new-item name to a Title-Cased clean version of the vendor name
                        // (vendor names often arrive in ALL CAPS from the scraper). User can edit.
                        const cleanVendorName = (raw) => {
                            if (!raw) return "";
                            return raw.replace(/\s+/g, " ").trim()
                                .toLowerCase()
                                .replace(/\b\w/g, c => c.toUpperCase());
                        };
                        const handleCreateMasterItem = async () => {
                            const trimmed = (newMasterName || "").trim();
                            if (!trimmed) return;
                            setNewMasterSaving(true);
                            try {
                                // Was: build `updated` from local customInventory + legacy
                                // saveInventory() (a full-doc setDoc). That CLOBBERED the whole
                                // list from a possibly-stale local copy — so a second add could
                                // erase the item added just before it. Now goes through the
                                // transactional mutateInventory (reads the live doc, appends),
                                // locating the category by NAME so it's immune to saved-vs-merged
                                // ordering. newId is computed inside the txn against the live cat.
                                const targetName = customInventory[newMasterCatIdx]?.name;
                                let newId = null;
                                // Release B: same deadline and live check as the other boxes.
                                // A duplicate here links to the item already there, which is
                                // also what a retry needs when the first try landed late.
                                const guarded = getReliabilityFlag('placeRestore');
                                let added = null;
                                const save = () => mutateInventory((live, data) => {
                                    let idx = live.findIndex(c => c && c.name === targetName);
                                    let working = live;
                                    if (idx === -1) { working = [...live, { name: targetName, items: [] }]; idx = working.length - 1; }
                                    added = null;
                                    if (guarded && isDuplicateInCategory(working[idx], { name: trimmed, nameEs: (newMasterNameEs || "").trim() })) {
                                        const low = trimmed.toLowerCase();
                                        const lowEs = (newMasterNameEs || "").trim().toLowerCase();
                                        const same = working[idx].items.find(it => [it?.name, it?.nameEs].some(n => {
                                            const v = String(n || '').trim().toLowerCase();
                                            return v && (v === low || v === lowEs);
                                        }));
                                        newId = same?.id ?? null;
                                        return live;
                                    }
                                    newId = nextItemId(working, idx, data);
                                    const newItem = {
                                        id: newId,
                                        name: trimmed,
                                        nameEs: (newMasterNameEs || "").trim(),
                                        vendor: vendor === "sysco" ? "Sysco" : "US Foods",
                                        supplier: vendor === "sysco" ? "Sysco" : "US Foods",
                                        preferredVendor: vendor === "sysco" ? "Sysco" : "US Foods",
                                        orderDay: "",
                                        pack: "",
                                        price: null,
                                        subcat: "",
                                        addedFromVendor: vendor === "sysco" ? "Sysco" : "US Foods",
                                    };
                                    added = newItem;
                                    return working.map((c, i) => i === idx ? { ...c, items: [...c.items, newItem] } : c);
                                }, guarded ? { audit: () => (added ? addAuditRow(added) : null) } : null);
                                const result = guarded ? await withAddProgress('master', save) : await save();
                                if (!result || !newId) throw new Error("inventory save failed");
                                await saveVendorMatch(vendor, vendorId, newId);
                                closeEditor();
                            } catch (e) {
                                console.error("Create master item error:", e);
                                setMatchSaveError(e.message || String(e));
                                setNewMasterSaving(false);
                            }
                        };
                        return (
                            <ModalPortal>
                            <div className="fixed inset-0 bg-black/50 z-50 flex items-end sm:items-center justify-center p-2">
                                <div className="bg-white rounded-2xl w-full sm:max-w-lg max-h-[90vh] flex flex-col overflow-hidden shadow-2xl border-2 border-purple-300">
                                    {/* Header */}
                                    <div className="px-4 py-3 bg-purple-700 text-white flex items-start justify-between gap-2">
                                        <div className="flex-1 min-w-0">
                                            <div className="text-xs opacity-80 uppercase tracking-wide">{vendor === "sysco" ? "Sysco" : "US Foods"} #{vendorId}</div>
                                            <div className="font-bold text-sm truncate">{vendorName || `Item ${vendorId}`}</div>
                                            {currentInvId && (
                                                <div className="text-xs opacity-90 mt-0.5">{language === "es" ? "Coincidencia actual:" : "Current match:"} {invLookup[currentInvId]?.name || `(${currentInvId})`}</div>
                                            )}
                                        </div>
                                        <button onClick={closeEditor} className="text-white/80 hover:text-white text-xl leading-none px-1">✕</button>
                                    </div>
                                    {/* Search */}
                                    <div className="p-3 border-b border-gray-200">
                                        <input type="text" autoFocus value={matchSearchQuery} onChange={e => setMatchSearchQuery(e.target.value)}
                                            placeholder={language === "es" ? "🔍 Buscar artículo de inventario..." : "🔍 Search inventory item..."}
                                            className="w-full px-3 py-2 border-2 border-gray-200 rounded-lg text-sm focus:outline-none focus:border-purple-700" />
                                    </div>
                                    {/* Inventory list */}
                                    <div className="flex-1 overflow-y-auto p-2 space-y-2">
                                        {candidates.length === 0 ? (
                                            <p className="text-center text-gray-400 text-sm py-6">{language === "es" ? "No se encontraron artículos" : "No items found"}</p>
                                        ) : candidates.map(group => (
                                            <div key={group.catIdx}>
                                                <div className="text-[10px] font-bold uppercase text-gray-500 px-2 py-1 bg-gray-50 sticky top-0">{language === "es" ? group.catNameEs : group.catName}</div>
                                                {group.items.map(it => (
                                                    <button key={it.id}
                                                        onClick={async () => { const ok = await saveVendorMatch(vendor, vendorId, it.id); if (ok) closeEditor(); }}
                                                        className={`w-full text-left px-3 py-2 rounded-lg border mt-1 transition ${currentInvId === it.id ? "bg-green-50 border-green-300" : "bg-white border-gray-200 hover:bg-purple-50 hover:border-purple-300"}`}>
                                                        <div className="text-sm font-medium text-gray-800">{language === "es" && it.nameEs ? it.nameEs : it.name}</div>
                                                        <div className="text-[11px] text-gray-500">#{it.id}{it.vendor || it.supplier ? ` • ${it.vendor || it.supplier}` : ""}</div>
                                                    </button>
                                                ))}
                                            </div>
                                        ))}
                                    </div>
                                    {/* ── Add as new master item ── */}
                                    {!addingToMaster ? (
                                        <div className="px-3 py-2 border-t border-gray-200 bg-gray-50">
                                            <button onClick={() => {
                                                setAddingToMaster(true);
                                                setNewMasterName(cleanVendorName(vendorName));
                                                setNewMasterNameEs("");
                                                setNewMasterCatIdx(0);
                                            }}
                                                className="w-full py-2 rounded-lg bg-blue-50 border-2 border-dashed border-blue-300 text-blue-700 text-xs font-bold hover:bg-blue-100">
                                                + {language === "es" ? "Agregar como nuevo artículo maestro" : "Add as new master item"}
                                            </button>
                                        </div>
                                    ) : (
                                        <div className="px-3 py-3 border-t-2 border-blue-300 bg-blue-50 space-y-2">
                                            <div className="text-xs font-bold text-blue-800">
                                                {language === "es" ? "Nuevo artículo maestro" : "New master item"}
                                            </div>
                                            <input type="text" value={newMasterName}
                                                onChange={e => setNewMasterName(e.target.value)}
                                                placeholder={language === "es" ? "Nombre (en inglés)" : "Name (English)"}
                                                className="w-full px-3 py-2 border-2 border-blue-200 rounded-lg text-sm focus:outline-none focus:border-blue-500" />
                                            <input type="text" value={newMasterNameEs}
                                                onChange={e => setNewMasterNameEs(e.target.value)}
                                                placeholder={language === "es" ? "Nombre en español (opcional)" : "Spanish name (optional)"}
                                                className="w-full px-3 py-2 border-2 border-blue-200 rounded-lg text-sm focus:outline-none focus:border-blue-500" />
                                            <select value={newMasterCatIdx}
                                                onChange={e => setNewMasterCatIdx(parseInt(e.target.value))}
                                                className="w-full px-3 py-2 border-2 border-blue-200 rounded-lg text-sm focus:outline-none focus:border-blue-500 bg-white">
                                                {customInventory.map((c, i) => (
                                                    <option key={i} value={i}>{language === "es" ? c.nameEs : c.name}</option>
                                                ))}
                                            </select>
                                            <div className="text-[10px] text-blue-700 italic">
                                                {language === "es"
                                                    ? `Se vinculará automáticamente con ${vendor === "sysco" ? "Sysco" : "US Foods"} #${vendorId}.`
                                                    : `Will auto-link to ${vendor === "sysco" ? "Sysco" : "US Foods"} #${vendorId}.`}
                                            </div>
                                            <div className="flex gap-2">
                                                <button onClick={handleCreateMasterItem}
                                                    disabled={!newMasterName.trim() || newMasterSaving || !sheet.canBulk}
                                                    className={`flex-1 py-2 rounded-lg text-xs font-bold text-white transition ${!newMasterName.trim() || newMasterSaving || !sheet.canBulk ? "bg-gray-300 cursor-not-allowed" : "bg-blue-600 hover:bg-blue-700"}`}>
                                                    {newMasterSaving ? "…" : (language === "es" ? "Crear y vincular" : "Create + link")}
                                                </button>
                                                <button onClick={() => setAddingToMaster(false)}
                                                    className="flex-1 py-2 rounded-lg text-xs font-bold bg-white border border-gray-300 text-gray-700 hover:bg-gray-100">
                                                    {language === "es" ? "Cancelar" : "Cancel"}
                                                </button>
                                            </div>
                                        </div>
                                    )}
                                    {/* Save error (Firestore permission issues, network, etc. — visible feedback so we can debug) */}
                                    {matchSaveError && (
                                        <div className="px-3 py-2 bg-red-100 border-t border-red-300 text-red-700 text-xs">
                                            ⚠️ {language === "es" ? "Error al guardar:" : "Save error:"} {matchSaveError}
                                        </div>
                                    )}
                                    {/* Footer actions */}
                                    <div className="p-3 border-t border-gray-200 flex flex-wrap gap-2 bg-gray-50">
                                        <button onClick={async () => { const ok = await clearVendorMatch(vendor, vendorId); if (ok) closeEditor(); }}
                                            className="flex-1 py-2 rounded-lg bg-white border border-gray-300 text-gray-700 text-xs font-bold hover:bg-gray-100">
                                            {language === "es" ? "🔄 Borrar (auto)" : "🔄 Clear (auto-match)"}
                                        </button>
                                        <button onClick={async () => { const ok = await lockVendorUnmatched(vendor, vendorId); if (ok) closeEditor(); }}
                                            className="flex-1 py-2 rounded-lg bg-gray-700 text-white text-xs font-bold hover:bg-gray-800">
                                            {language === "es" ? "🔒 Bloquear sin coincidencia" : "🔒 Lock unmatched"}
                                        </button>
                                        <button onClick={closeEditor}
                                            className="flex-1 py-2 rounded-lg bg-mint-700 text-white text-xs font-bold hover:bg-mint-800">
                                            {language === "es" ? "Cerrar" : "Close"}
                                        </button>
                                    </div>
                                </div>
                            </div>
                            </ModalPortal>
                        );
                    })()}

                    {/* Vendor CSV importer — admin uploads a Sysco /
                        US Foods order-guide CSV; parser matches rows
                        against the master inventory and writes a fresh
                        inventoryHistory snapshot for the order date so
                        every matched item's "Last ordered" badge updates
                        downstream. Also persists newly-resolved SKU
                        mappings to /config/vendor_matches so the next
                        import auto-matches them. */}
                    {showCsvImport && (
                        <Suspense fallback={null}>
                            <VendorCsvImportModal
                                language={language}
                                storeLocation={storeLocation}
                                customInventory={customInventory}
                                vendorMatches={vendorMatches}
                                staffName={staffName}
                                viewer={(staffList || []).find(s => s.name === staffName)}
                                onClose={() => setShowCsvImport(false)}
                                onImported={() => {
                                    reloadLastEnteredByItem().catch(() => {});
                                }}
                            />
                        </Suspense>
                    )}

                    {/* 2026-05-24 — Per-task assignee picker bottom sheet.
                        Mounted-on-demand: only rendered when an admin/
                        manager has tapped the 👤 button on a task card.
                        eligibleStaff is filtered to (a) the current
                        location AND (b) the current checklist side via
                        resolveStaffSide, so a FOH cook never appears in
                        a BOH closing-task picker. */}
                    {assigningTaskIdx !== null && (() => {
                        const currentTasks = (customTasksRef.current[checklistSide] && customTasksRef.current[checklistSide][PERIOD_KEY]) || [];
                        const task = currentTasks[assigningTaskIdx] || null;
                        if (!task) return null;
                        const sideLower = (checklistSide || 'FOH').toLowerCase();   // 'foh' | 'boh'
                        const eligibleStaff = (staffList || [])
                            .filter(s => s && s.name)
                            .filter(s => s.active !== false)
                            .filter(s => s.location === storeLocation || s.location === 'both' || storeLocation === 'both')
                            .filter(s => {
                                const explicit = String(s.scheduleSide || '').toLowerCase();
                                if (explicit === 'foh' || explicit === 'boh') return explicit === sideLower;
                                if (explicit === 'both') return true;
                                // Role-based fallback for legacy records
                                const isFohByRole = ["FOH", "Manager", "Owner", "Shift Lead"].includes(s.role);
                                return isFohByRole ? sideLower === 'foh' : sideLower === 'boh';
                            });
                        const currentAssignees = Array.isArray(task.assignTo)
                            ? task.assignTo
                            : (task.assignTo ? [task.assignTo] : []);
                        const taskTitle = (task.task || '').split('\n')[0];
                        return (
                            <Suspense fallback={null}>
                                <AssigneePickerModal
                                    open={true}
                                    onClose={() => setAssigningTaskIdx(null)}
                                    onSave={async (names) => {
                                        await setTaskAssignees(assigningTaskIdx, names);
                                    }}
                                    taskTitle={taskTitle}
                                    eligibleStaff={eligibleStaff}
                                    assignedNames={currentAssignees}
                                    currentStaffName={staffName}
                                    language={language}
                                />
                            </Suspense>
                        );
                    })()}

                    {deferredActiveTab === "inventory" && !sheet.showRows && (
                        <SheetLoadingPanel language={language} onGoHome={onGoHome} />
                    )}
                    {deferredActiveTab === "inventory" && sheet.showRows && (
                        <div className="space-y-3">
                            {sheet.savedCopy && (
                                <p role="status" data-testid="sheet-saved-copy"
                                    className="px-3 py-2 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 text-sm font-semibold">
                                    {sheetText(language).cached}
                                </p>
                            )}
                            {/* ── Low-stock summary ──
                                Surfaces items where count > 0 AND
                                count <= item.min, ranked by "how
                                close to zero" so the most urgent
                                items lead the list. Hidden when
                                nothing is low so a fully-stocked
                                day shows no chrome. Click "Show
                                only low stock" to filter the rest
                                of the page down to just these items
                                (the existing invShowOnlyCounted
                                pattern already supports filter
                                state — we layer this on top). */}
                            {(() => {
                                // 2026-12-12 review: one fixed-height row that is ALWAYS
                                // there once any item has a minimum. It used to appear on
                                // the first + of an item with a min and grow a row of chips
                                // every few items, pushing the whole list down mid-count.
                                const lowItems = [];
                                let anyMin = false;
                                for (const cat of customInventory || []) {
                                    for (const it of cat.items || []) {
                                        const min = Number(it?.min);
                                        if (!Number.isFinite(min) || min <= 0) continue;
                                        anyMin = true;
                                        const c = Number(inventory[it.id] || 0);
                                        if (c > 0 && c <= min) {
                                            lowItems.push({ id: it.id, name: (language === 'es' && it.nameEs) ? it.nameEs : (it.name || it.nameEn || it.id), count: c, min });
                                        }
                                    }
                                }
                                if (!anyMin) return null;
                                lowItems.sort((a, b) => (a.count / a.min) - (b.count / b.min));
                                const es = language === 'es';
                                return (
                                    <div className={`h-10 rounded-xl px-3 flex items-center gap-2 overflow-hidden border ${lowItems.length ? 'bg-amber-50 border-amber-300' : 'bg-white border-dd-line'}`}>
                                        <span className="shrink-0 text-[13px] font-black whitespace-nowrap text-amber-900">
                                            📉 {lowItems.length ? `${lowItems.length} ${es ? 'bajo(s)' : 'low'}` : <span className="text-dd-text-2 font-bold">{es ? 'Nada bajo' : 'Nothing low'}</span>}
                                        </span>
                                        <div className="flex-1 min-w-0 flex gap-1.5 overflow-x-auto no-scrollbar whitespace-nowrap">
                                            {lowItems.map(li => (
                                                <span key={li.id} className="shrink-0 inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-white border border-amber-200 text-amber-900 text-[11px] font-bold">
                                                    <span className="tabular-nums">{li.count}/{li.min}</span>
                                                    <span className="opacity-80">·</span>
                                                    <span>{li.name}</span>
                                                </span>
                                            ))}
                                        </div>
                                    </div>
                                );
                            })()}

                            {/* ── TOP TOOLBAR ──
                                Layout: 2-row on mobile, 1-row on desktop.
                                Andrew (2026-05-17): "the line of buttons
                                that has master list, vender etc is too
                                long in mobile version. make it 2 lines
                                instead of one". Was a single `flex-row`
                                cramming 8 buttons (4 view tabs + 4
                                actions = Import CSV / Print / Compact /
                                Edit) onto one row, which overflowed on
                                iPhone widths. Now `flex-col` on mobile
                                gives each group its own row; `md:flex-row`
                                restores the original look on desktop. Both
                                groups also have `flex-wrap` so they still
                                degrade gracefully if a future button is
                                added or translation gets long. */}
                            {/* One wrap row: view buttons, then Done / ⋯ More right after
                                them (the inner groups are display: contents). */}
                            <div className="flex flex-wrap items-center gap-1.5">
                                <div className="contents">
                                    <button onClick={() => setInvViewMode("category")}
                                        className={`px-3 py-1.5 rounded-lg text-xs font-bold transition ${invViewMode === "category" ? "bg-mint-700 text-white" : "bg-gray-100 text-gray-600 hover:bg-gray-200"}`}>
                                        {language === "es" ? "📋 Lista Maestra" : "📋 Master List"}
                                    </button>
                                    {/* 📍 Location view — 2026-05-29 Andrew:
                                        "the locations drop down is to reorder
                                        the item on the inventory list so
                                        instead of protiens, veggies dairy.
                                        its to help us when we actully go
                                        throught he list and make our cart."
                                        Same items, regrouped by storage
                                        location instead of food category, so
                                        the counting walk through the kitchen
                                        matches the physical layout. */}
                                    <button onClick={() => setInvViewMode("location")}
                                        className={`px-3 py-1.5 rounded-lg text-xs font-bold transition ${invViewMode === "location" ? "bg-mint-700 text-white" : "bg-gray-100 text-gray-600 hover:bg-gray-200"}`}>
                                        {language === "es" ? "📍 Ubicación" : "📍 Location"}
                                    </button>
                                    <button onClick={() => setInvViewMode("vendor")}
                                        className={`px-3 py-1.5 rounded-lg text-xs font-bold transition ${invViewMode === "vendor" ? "bg-mint-700 text-white" : "bg-gray-100 text-gray-600 hover:bg-gray-200"}`}>
                                        {language === "es" ? "Proveedor" : "Vendor"}
                                    </button>
                                    <button onClick={() => setInvViewMode("split")}
                                        className={`px-3 py-1.5 rounded-lg text-xs font-bold transition ${invViewMode === "split" ? "bg-purple-700 text-white" : "bg-gray-100 text-gray-600 hover:bg-gray-200"}`}>
                                        {language === "es" ? "Dividir" : "Split"}
                                    </button>
                                    <button onClick={() => {
                                        if (storeLocation === 'both') {
                                            toast(language === 'es'
                                                ? 'Elige Webster o Maryland (arriba) para ver precios'
                                                : 'Pick Webster or Maryland (top toggle) for pricing', { kind: 'error' });
                                            return;
                                        }
                                        setInvViewMode("pricing");
                                    }}
                                        className={`px-3 py-1.5 rounded-lg text-xs font-bold transition ${invViewMode === "pricing" ? "bg-blue-700 text-white" : "bg-gray-100 text-gray-600 hover:bg-gray-200"}`}>
                                        {language === "es" ? "Precios" : "Pricing"}
                                    </button>
                                </div>
                                {/* Less-used actions live behind "⋯ More" (2026-09-23) so
                                    the view buttons fit on fewer rows and items start
                                    higher on a phone. Same handlers as before. Edit mode
                                    keeps a visible ✓ Done so it can't get lost. */}
                                <div className="contents">
                                    {invEditMode && (
                                        <button onClick={() => { setInvEditMode(false); setInvEditingIdx(null); setInvShowAddForm(null); }}
                                            className="px-3 py-1.5 rounded-lg text-xs font-bold transition bg-green-600 text-white">
                                            ✓ {language === "es" ? "Listo" : "Done"}
                                        </button>
                                    )}
                                    <InventoryMoreMenu language={language} items={[
                                        { key: 'csv', hidden: !currentIsAdmin, label: `📥 ${language === "es" ? "Importar CSV" : "Import CSV"}`, onClick: () => {
                                            if (storeLocation === 'both') {
                                                toast(language === 'es'
                                                    ? 'Elige Webster o Maryland (arriba) para importar CSV'
                                                    : 'Pick Webster or Maryland (top toggle) to import CSV', { kind: 'error' });
                                                return;
                                            }
                                            setShowCsvImport(true);
                                        } },
                                        { key: 'print', label: `🖨 ${language === "es" ? "Imprimir inventario" : "Print inventory"}`, onClick: printInventory },
                                        { key: 'density', label: invCompactView
                                            ? `≣ ${language === "es" ? "Vista detallada" : "Detailed rows"}`
                                            : `≡ ${language === "es" ? "Vista compacta" : "Compact rows"}`,
                                          onClick: () => setInvCompactView(v => !v) },
                                        { key: 'edit', hidden: invEditMode, label: `✏️ ${language === "es" ? "Editar lista" : "Edit list"}`,
                                          onClick: () => { setInvEditMode(true); setInvEditingIdx(null); setInvShowAddForm(null); } },
                                    ]} />
                                </div>
                            </div>

                            {/* Recent orders — replaced the Prices-freshness
                                banner here on 2026-05-23. Andrew: surfaces
                                the last 5 saved orders right above the cart
                                with a "Send to cart" button so admins can
                                re-use a past order as the starting point
                                for today's order (then edit/add as needed).
                                Replaces, not merges — see RecentOrdersBar
                                comment block for the why. */}
                            {sheet.canBulk && <RecentOrdersBar
                                storeLocation={storeLocation}
                                setInventory={setInventory}
                                currentInventory={inventory}
                                setVendorCounts={setVendorCounts}
                                currentVendorCounts={vendorCounts}
                                language={language}
                                onOpenHistory={openOrderHistory}
                            />}
                            {/* Page-level Order-history modal (z-[80], above the cart
                                modal) so it can be opened while building a cart. */}
                            {orderHistoryOpen && sheet.canBulk && (
                                <RecentOrdersHistoryModal
                                    storeLocation={storeLocation}
                                    setInventory={setInventory}
                                    currentInventory={inventory}
                                    setVendorCounts={setVendorCounts}
                                    currentVendorCounts={vendorCounts}
                                    language={language}
                                    itemNameById={itemNameById}
                                    initialExpandedId={orderHistoryFocusId}
                                    onClose={() => setOrderHistoryOpen(false)}
                                />
                            )}

                            {/* Move-mode banner — sticky strip that surfaces
                                the in-progress item + a Cancel. Subcategory
                                headers across every category turn amber
                                ("Drop here") while this is showing. */}
                            {/* ddmau-inv-jumpbar = the same top offset as the location
                                bubbles (just under the sticky app header; it used to pin
                                at top-0 and hide UNDER the header). z-[15]: above rows
                                and the bubble bar, below the search dock + modals. */}
                            {movingItem && (
                                <div className="ddmau-inv-jumpbar sticky z-[15] bg-amber-100 border-2 border-amber-300 rounded-xl px-3 py-2 shadow-sm flex items-center gap-2">
                                    <span className="text-lg shrink-0">{"\u{1F500}"}</span>
                                    <div className="flex-1 min-w-0">
                                        <div className="text-xs font-black text-amber-900 truncate">
                                            {language === "es" ? "Moviendo:" : "Moving:"} {movingItem.name}
                                        </div>
                                        <div className="text-[10px] text-amber-800 truncate">
                                            {language === "es"
                                                ? "Toca una sub-categoría para soltar aquí"
                                                : "Tap a subcategory to drop here"}
                                        </div>
                                    </div>
                                    <button
                                        onClick={() => setMovingItem(null)}
                                        className="shrink-0 px-3 py-1.5 rounded-lg bg-white text-amber-900 text-xs font-bold border border-amber-300 hover:bg-amber-50 active:scale-95 transition"
                                    >
                                        {language === "es" ? "Cancelar" : "Cancel"}
                                    </button>
                                </div>
                            )}

                            {/* ── SAVE / CLEAR ── (search moved to the floating dock at
                                the bottom of the page, 2026-09-23) */}
                            {!invEditMode && invViewMode !== "pricing" && (
                                <div className="flex items-center gap-2">
                                    {/* Quick Save + Clear — copies of the bottom "Save & Reset"
                                        and the cart "Empty", sized ~2× the AI button so you
                                        can save/clear the count without scrolling. Hidden in
                                        pricing view (counts don't apply there). Andrew
                                        2026-06-09. */}
                                    {invViewMode !== "pricing" && (
                                        <>
                                            <button disabled={inventorySaving || !sheet.canBulk}
                                                onClick={() => {
                                                    const ok = window.confirm(language === "es"
                                                        ? "¿Ya REVISASTE? Guardar y reiniciar los conteos."
                                                        : "Did you LOOK? Save & reset the counts.");
                                                    if (ok) saveAndResetInventory();
                                                }}
                                                title={language === "es" ? "Guardar y reiniciar el conteo" : "Save & reset the count"}
                                                className="flex-1 px-6 py-2.5 rounded-xl text-sm font-bold border-2 bg-mint-700 text-white border-mint-800 hover:bg-mint-800 active:scale-95 transition disabled:opacity-50">
                                                💾 {inventorySaving ? (language === "es" ? "Guardando…" : "Saving…") : (language === "es" ? "Guardar" : "Save")}
                                            </button>
                                            <button onClick={clearAllInventoryCounts} disabled={!sheet.canBulk}
                                                title={language === "es" ? "Limpiar todo el conteo" : "Clear all counts"}
                                                className="flex-1 px-6 py-2.5 rounded-xl text-sm font-bold border-2 bg-white text-red-700 border-red-200 hover:bg-red-50 active:scale-95 transition disabled:opacity-50 disabled:cursor-not-allowed">
                                                🗑 {language === "es" ? "Limpiar" : "Clear"}
                                            </button>
                                        </>
                                    )}
                                </div>
                            )}

                            {/* ── CART SUMMARY ── */}
                            {!invEditMode && (() => {
                                // Master items + vendor-only items (counts come from two separate maps)
                                let masterCount = 0, masterQty = 0;
                                for (const [id, v] of Object.entries(inventory)) {
                                    if (v > 0 && knownInvIds.has(id)) { masterCount += 1; masterQty += v; }
                                }
                                const vendorOnlyCount = Object.values(vendorCounts).filter(v => v > 0).length;
                                const vendorOnlyQty = Object.values(vendorCounts).reduce((sum, v) => sum + (v > 0 ? v : 0), 0);
                                const itemCount = masterCount + vendorOnlyCount;
                                const totalQty = masterQty + vendorOnlyQty;
                                // Always render this bar — even with an EMPTY cart — so the first
                                // counted item doesn't INSERT it and shove the whole list down a
                                // row. That ~40px layout jump on the first tap read as "lag."
                                // Andrew 2026-06-30. Empty state = a muted label of identical
                                // height; the Low/Counted filter chips stay put either way.
                                const cartEmpty = itemCount === 0;
                                return (
                                    <div className="bg-mint-50 border border-mint-200 rounded-xl px-3 py-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
                                        <div className="flex flex-col gap-0.5 min-w-0">
                                        {cartEmpty ? (
                                            <span className="text-sm font-bold text-mint-700/40 flex items-center gap-1 select-none">
                                                {"\u{1F6D2}"} {language === "es" ? "Carrito vacío" : "Cart empty"}
                                            </span>
                                        ) : (
                                        <button onClick={() => setShowCart(true)} className="text-sm font-bold text-mint-700 flex items-center gap-1 hover:text-mint-900 transition whitespace-nowrap">
                                            {"\u{1F6D2}"} {totalQty} {language === "es" ? "total" : "total"} ({itemCount} {language === "es" ? "artículos" : "items"})
                                            <span className="text-xs text-mint-500 ml-1">{language === "es" ? "ver ▸" : "view ▸"}</span>
                                        </button>
                                        )}
                                        {/* Delivery date for this cart — tap to set/change. Only shown
                                            once the cart has items (a dated purchase order); an empty
                                            cart keeps the line's height so the first count doesn't
                                            push the list down (2026-12-12 review). */}
                                        {cartEmpty && <span className="text-[11px] leading-[1.4] invisible select-none" aria-hidden="true">·</span>}
                                        {!cartEmpty && (
                                            deliveryDate ? (
                                                <button onClick={() => setShowDeliveryModal(true)}
                                                    className="text-[11px] text-mint-700/80 hover:text-mint-900 flex items-center gap-1 text-left">
                                                    📅 {language === "es" ? "para" : "for"} {formatDeliveryLabel(deliveryDate, language === "es")}
                                                    <span className="text-mint-500">✎</span>
                                                </button>
                                            ) : (
                                                <button onClick={() => setShowDeliveryModal(true)}
                                                    className="text-[11px] font-bold text-amber-700 hover:text-amber-900 flex items-center gap-1 text-left animate-pulse">
                                                    ⚠ {language === "es" ? "Fijar fecha de entrega" : "Set delivery date"}
                                                </button>
                                            )
                                        )}
                                        </div>
                                        <div className="flex flex-wrap items-center gap-1.5">
                                            <button onClick={() => setInvShowOnlyLow(v => !v)}
                                                className={`text-xs font-bold px-2 py-1 rounded-lg transition ${invShowOnlyLow ? "bg-amber-600 text-white" : "bg-amber-100 text-amber-800 hover:bg-amber-200"}`}>
                                                📉 {invShowOnlyLow ? (language === "es" ? "Mostrar Todo" : "Show All") : (language === "es" ? "Solo Bajos" : "Low Only")}
                                            </button>
                                            <button onClick={() => setInvShowOnlyCounted(!invShowOnlyCounted)}
                                                className={`text-xs font-bold px-2 py-1 rounded-lg transition ${invShowOnlyCounted ? "bg-mint-700 text-white" : "bg-mint-100 text-mint-700 hover:bg-mint-200"}`}>
                                                {invShowOnlyCounted ? (language === "es" ? "Ver Todo" : "Show All") : (language === "es" ? "Solo Contados" : "Counted Only")}
                                            </button>
                                            {/* By-person filter (2026-08-12, Andrew: "view lists by
                                                name so i can only see the items andrew added and
                                                print that"). Names come from the live count stamps;
                                                the 🖨 Print sheet honors the selection too. */}
                                            {/* Always there (dimmed with nobody counted yet) so the
                                                first count doesn't add it and re-wrap the bar. */}
                                            {(
                                                <select
                                                    value={invPersonFilter || ''}
                                                    disabled={invPersonNames.length === 0 && !invPersonFilter}
                                                    onChange={(e) => setInvPersonFilter(e.target.value || null)}
                                                    className={`text-xs font-bold px-2 py-1 rounded-lg transition border-0 disabled:opacity-40 ${invPersonFilter ? "bg-indigo-600 text-white" : "bg-indigo-100 text-indigo-800 hover:bg-indigo-200"}`}>
                                                    <option value=''>{language === "es" ? "👤 Todos" : "👤 Everyone"}</option>
                                                    {invPersonNames.map(n => (
                                                        <option key={n} value={n}>👤 {n}</option>
                                                    ))}
                                                </select>
                                            )}
                                        </div>
                                    </div>
                                );
                            })()}

                            {/* Delivery-date prompt (first item → "what day is this for?" +
                                the ✎ edit path). Sets ops/inventory_{loc}.deliveryDate. */}
                            {showDeliveryModal && (
                                <DeliveryDateModal
                                    current={deliveryDate}
                                    isEs={language === 'es'}
                                    onClose={() => setShowDeliveryModal(false)}
                                    onConfirm={(d) => { setDeliveryForCart(d); setShowDeliveryModal(false); }}
                                />
                            )}

                            {/* ── CART MODAL ── multi-vendor comparison view ──
                                One row per counted item with all vendor prices side-by-side.
                                Cheapest vendor highlighted (🏆). Per-vendor totals + best-mix
                                summary at the bottom so the orderer can decide if splitting
                                between vendors is worth it. */}
                            {showCart && cartData && (() => {
                                // 2026-05-29 perf — heavy derivations are
                                // computed once at component scope via the
                                // cartData useMemo above the return. The IIFE
                                // is now a thin renderer that destructures
                                // the memoized fields and constructs the
                                // closure-bound helpers (cheap, identity-
                                // changes-per-render is fine for handlers).
                                const {
                                    rows, vendorList, vendorTotals,
                                    bestMixSum, uncovered, bestMixByVendor,
                                    totalItems, totalQty,
                                } = cartData;
                                // vendorColor helper used to live here; now
                                // the rows render through the memoized
                                // <CartRow> at module scope which calls
                                // vendorColorFor() directly.

                                // Quick-assign pill bar uses the canonical 8-vendor
                                // list from inventory.js. Order is fixed (Andrew's
                                // spec 2026-05-22): Wholesale, Costco, Restaurant
                                // Depot, US Foods, Sysco, Jays, Pan Asia, Other.
                                // Items with messy historical vendor strings (Wing
                                // Hing, Special Order, etc.) get normalized to
                                // "Other" for grouping but their full name still
                                // shows in the item meta line.
                                const assignVendors = INVENTORY_VENDORS;

                                // Effective vendor per row: override (manager picked
                                // explicitly) wins; otherwise normalize the item's
                                // preferredVendor onto the canonical list.
                                const effectiveVendor = (r) =>
                                    cartVendorOverride[r.id] || normalizeVendor(r.preferredVendor) || '';

                                const assignRow = (id) => {
                                    if (!cartArmedVendor) return;
                                    setCartVendorOverride(prev => ({ ...prev, [id]: cartArmedVendor }));
                                };
                                const clearAssignments = () => {
                                    if (!confirm(language === 'es'
                                        ? '¿Borrar todas las asignaciones manuales? Los artículos volverán a su proveedor preferido.'
                                        : 'Clear all manual vendor assignments? Items revert to their preferred vendor.')) return;
                                    setCartVendorOverride({});
                                };

                                // Per-vendor totals, best-mix sums, totalItems,
                                // totalQty all destructured above from cartData
                                // (computed by the memoized derivation at
                                // component scope — see the useMemo block
                                // before this component's return).

                                return (
                                    // 2026-05-27 — Andrew: "in inventory the cart
                                    // i want the view to be bigger. on desktop
                                    // when pressed the view the cart window ends
                                    // up too low have the window open at the top
                                    // right inder the cart bar."
                                    //
                                    // Two positioning modes share one render tree:
                                    //   • Mobile (<sm): bottom sheet — items-end
                                    //     + justify-center + p-2. Slides up from
                                    //     the bottom edge so the user's tap
                                    //     gesture and the sheet's entry direction
                                    //     match. Unchanged from before.
                                    //   • Desktop (sm+): TOP-RIGHT anchored panel
                                    //     — items-start + justify-end. Padding
                                    //     pt-20 leaves room for the global app
                                    //     header (h-16 desktop + safe-area inset)
                                    //     so the cart panel sits visually UNDER
                                    //     the header bar. pr-6 keeps it off the
                                    //     viewport's right edge.
                                    //
                                    // Size bump: max-w-3xl (768px) → sm:max-w-5xl
                                    // (1024px) and max-h-[92vh] (mobile) →
                                    // sm:max-h-[calc(100vh-104px)] (desktop) so
                                    // the vendor-comparison table has room to
                                    // breathe and the bottom edge stays inside
                                    // the viewport. Heavier shadow on desktop
                                    // (shadow-2xl) signals "elevated panel" since
                                    // the modal is no longer centered on the
                                    // dimmed scrim — it visually floats off the
                                    // corner like a Settings popover.
                                    <ModalPortal>
                                    <div
                                        className="fixed inset-0 bg-black bg-opacity-50 z-50 flex items-end sm:items-start justify-center sm:justify-end p-2 sm:p-6 sm:pt-20"
                                        onClick={() => setShowCart(false)}
                                    >
                                        <div
                                            className="bg-white w-full max-w-3xl sm:max-w-5xl max-h-[92vh] sm:max-h-[calc(100vh-104px)] rounded-t-2xl sm:rounded-2xl overflow-hidden flex flex-col sm:shadow-2xl"
                                            onClick={e => e.stopPropagation()}
                                        >
                                            {/* Header */}
                                            <div className="bg-mint-700 text-white px-4 py-3 flex items-center justify-between flex-shrink-0">
                                                <h3 className="font-bold text-base sm:text-lg">{"\u{1F6D2}"} {language === "es" ? "Carrito" : "Cart"} — {totalItems} {language === "es" ? "artículos" : "items"} · {totalQty} {language === "es" ? "total" : "total"}</h3>
                                                <div className="flex items-center gap-2">
                                                    {/* Open order history WHILE the cart is open — layers above (z-[80]) so
                                                        you can reference a past order without losing your in-progress cart. */}
                                                    <button onClick={() => openOrderHistory()}
                                                        className="px-2.5 py-1 rounded-full bg-white/20 hover:bg-white/30 text-white text-xs font-bold transition flex items-center gap-1">
                                                        📋 {language === "es" ? "Historial" : "History"}
                                                    </button>
                                                    <button onClick={() => setShowCart(false)} className="w-8 h-8 rounded-full bg-white/20 flex items-center justify-center text-white font-bold hover:bg-white/30 transition">{"\u{2715}"}</button>
                                                </div>
                                            </div>
                                            {/* Old in-cart "Assign to" pill bar removed
                                                2026-05-26. The same mechanic now lives in a
                                                focused Plan view (toggled from the footer
                                                "Plan" button) — see CartPlanView further
                                                down. The cart body shows comparison data;
                                                Plan mode shows the assignment workflow. */}
                                            {/* Plan view — replaces the comparison table
                                                when Plan mode is on. Vendor pills at top,
                                                items list below with chips showing assigned
                                                vendor; armed vendor + tap-to-assign with
                                                silent reassign. */}
                                            {cartPlanMode ? (
                                                <CartPlanView
                                                    rows={rows}
                                                    language={language}
                                                    assignVendors={assignVendors}
                                                    cartArmedVendor={cartArmedVendor}
                                                    setCartArmedVendor={setCartArmedVendor}
                                                    cartVendorOverride={cartVendorOverride}
                                                    setCartVendorOverride={setCartVendorOverride}
                                                    effectiveVendor={effectiveVendor}
                                                    onDone={() => { setCartPlanMode(false); setCartArmedVendor(null); }}
                                                    onClearAll={clearAssignments}
                                                />
                                            ) : (
                                            /* Comparison table */
                                            <div className="flex-1 overflow-auto">
                                                {rows.length === 0 ? (
                                                    <div className="p-8 text-center text-gray-400">{language === "es" ? "El carrito está vacío" : "Cart is empty"}</div>
                                                ) : (
                                                    <table className="w-full text-sm">
                                                        <thead className="sticky top-0 bg-gray-100 z-10">
                                                            <tr>
                                                                <th className="text-left px-3 py-2 text-xs font-bold text-gray-600">{language === "es" ? "Artículo" : "Item"}</th>
                                                                <th className="text-center px-2 py-2 text-xs font-bold text-gray-600 w-14">{language === "es" ? "Cant." : "Qty"}</th>
                                                                {vendorList.map(v => (
                                                                    <th key={v} className={`text-right px-2 py-2 text-xs font-bold ${v === "Sysco" ? "text-blue-700 bg-blue-50" : v === "US Foods" ? "text-orange-700 bg-orange-50" : "text-gray-700"}`}>
                                                                        {v}
                                                                    </th>
                                                                ))}
                                                            </tr>
                                                        </thead>
                                                        <tbody>
                                                            {rows.map(r => (
                                                                <CartRow
                                                                    key={r.id}
                                                                    r={r}
                                                                    vendorList={vendorList}
                                                                    myEffVendor={effectiveVendor(r)}
                                                                    isOverridden={!!cartVendorOverride[r.id]}
                                                                    itemPrices={itemPrices}
                                                                    isEn={language !== 'es'}
                                                                />
                                                            ))}
                                                        </tbody>
                                                    </table>
                                                )}

                                                {/* Totals block */}
                                                {rows.length > 0 && vendorList.length > 0 && (
                                                    <div className="border-t-2 border-gray-300 bg-gray-50 p-3 space-y-3">
                                                        <div>
                                                            <div className="text-xs font-bold uppercase text-gray-500 mb-1">{language === "es" ? "Si pides todo de un proveedor" : "If you order all from one vendor"}</div>
                                                            {vendorList.map(v => (
                                                                <div key={v} className="flex items-center justify-between py-1 text-sm">
                                                                    <span className={`font-bold ${v === "Sysco" ? "text-blue-700" : v === "US Foods" ? "text-orange-700" : "text-gray-700"}`}>{v}</span>
                                                                    <span>
                                                                        <span className="font-bold text-gray-800">${vendorTotals[v].lineTotal.toFixed(2)}</span>
                                                                        <span className="text-gray-500 text-xs ml-2">{vendorTotals[v].items} {language === "es" ? "artículos" : "items"}{vendorTotals[v].missing > 0 ? ` · ${vendorTotals[v].missing} ${language === "es" ? "no disponible" : "missing"}` : ""}</span>
                                                                    </span>
                                                                </div>
                                                            ))}
                                                        </div>
                                                        <div className="border-t border-gray-300 pt-3">
                                                            <div className="text-xs font-bold uppercase text-gray-500 mb-1">{language === "es" ? "Mejor combinación (más barato por artículo)" : "Best mix (cheapest per item)"}</div>
                                                            {Object.keys(bestMixByVendor).filter(v => bestMixByVendor[v].items > 0).map(v => (
                                                                <div key={v} className="flex items-center justify-between py-1 text-sm">
                                                                    <span className={`font-bold ${v === "Sysco" ? "text-blue-700" : v === "US Foods" ? "text-orange-700" : "text-gray-700"}`}>{v}</span>
                                                                    <span>
                                                                        <span className="font-bold text-gray-800">${bestMixByVendor[v].lineTotal.toFixed(2)}</span>
                                                                        <span className="text-gray-500 text-xs ml-2">{bestMixByVendor[v].items} {language === "es" ? "artículos" : "items"}</span>
                                                                    </span>
                                                                </div>
                                                            ))}
                                                            <div className="flex items-center justify-between pt-2 mt-2 border-t border-gray-300 text-base font-bold">
                                                                <span>{language === "es" ? "Total" : "Total"}</span>
                                                                <span className="text-green-700">${bestMixSum.toFixed(2)}</span>
                                                            </div>
                                                            {uncovered > 0 && <div className="text-[11px] text-amber-700 mt-1">⚠️ {uncovered} {language === "es" ? "artículo(s) sin precio de proveedor" : "item(s) have no live vendor price"}</div>}
                                                            {(() => {
                                                                // Savings calculation
                                                                const cheapest = vendorList.reduce((min, v) => {
                                                                    if (vendorTotals[v].missing > 0) return min;
                                                                    if (min === null) return v;
                                                                    return vendorTotals[v].lineTotal < vendorTotals[min].lineTotal ? v : min;
                                                                }, null);
                                                                if (cheapest && bestMixSum < vendorTotals[cheapest].lineTotal) {
                                                                    const saved = vendorTotals[cheapest].lineTotal - bestMixSum;
                                                                    return <div className="text-[11px] text-green-700 mt-1 font-medium">💰 {language === "es" ? `Ahorras $${saved.toFixed(2)} dividiendo entre proveedores` : `Saves $${saved.toFixed(2)} by splitting between vendors`}</div>;
                                                                }
                                                                return null;
                                                            })()}
                                                        </div>
                                                    </div>
                                                )}
                                            </div>
                                            )}
                                            {/* Footer buttons */}
                                            <div className="border-t border-gray-200 p-3 flex gap-2 flex-shrink-0 bg-gray-50 flex-wrap">
                                                {/* 📋 Plan — opens the focused Plan view that
                                                    replaces the in-cart "Assign to" pill bar.
                                                    The badge counts how many items already
                                                    have a manual override so the manager can
                                                    see planning progress at a glance. */}
                                                {!cartPlanMode && rows.length > 0 && (
                                                    <button
                                                        onClick={() => { setCartPlanMode(true); setCartArmedVendor(null); }}
                                                        className="flex-1 min-w-[120px] py-3 bg-purple-600 text-white rounded-xl font-bold text-sm hover:bg-purple-700 active:scale-95 transition flex items-center justify-center gap-1.5">
                                                        📋 {language === "es" ? "Planear" : "Plan"}
                                                        {Object.keys(cartVendorOverride).length > 0 && (
                                                            <span className="bg-white/25 px-1.5 py-0.5 rounded-full text-[10px]">
                                                                {Object.keys(cartVendorOverride).length}/{rows.length}
                                                            </span>
                                                        )}
                                                    </button>
                                                )}
                                                <button onClick={printInventory} className="flex-1 min-w-[120px] py-3 bg-blue-600 text-white rounded-xl font-bold text-sm hover:bg-blue-700 active:scale-95 transition">
                                                    {"\u{1F5A8}\u{FE0F}"} {language === "es" ? "Imprimir" : "Print"}
                                                </button>
                                                {/* Print By Vendor — uses the manager's cart
                                                    assignments (cartVendorOverride > item.
                                                    preferredVendor) and emits one section per
                                                    vendor with a checkbox column. Andrew
                                                    2026-05-22 "i puts them in that order per
                                                    vender". */}
                                                <button onClick={printOrderByVendor} className="flex-1 min-w-[120px] py-3 bg-green-600 text-white rounded-xl font-bold text-sm hover:bg-green-700 active:scale-95 transition">
                                                    📋 {language === "es" ? "Por Proveedor" : "By Vendor"}
                                                </button>
                                                {/* Place order — opens OrderMode. Snapshot the
                                                    rows we just built so the order session has
                                                    the same items the admin is looking at, even
                                                    if inventory changes mid-session.
                                                    2026-05-26 bug fix: the vendor field used to
                                                    read r.preferredVendor and ignore the cart's
                                                    manual overrides, so the manager's Plan
                                                    never carried into OrderMode. Now uses
                                                    effectiveVendor(r) = override || preferred. */}
                                                <button disabled={!sheet.canBulk} onClick={() => {
                                                    if (sheetBlocks('canBulk')) return;
                                                    if (rows.length === 0) {
                                                        toast(language === "es" ? "El carrito está vacío." : "Cart is empty.");
                                                        return;
                                                    }
                                                    setOrderModeRows(rows.map(r => ({
                                                        id: r.id,
                                                        name: r.altName || r.name,
                                                        nameEs: r.name !== r.altName ? r.name : null,
                                                        qty: r.qty,
                                                        category: r.category,
                                                        subcat: r.subcat || '',
                                                        pack: r.pack,
                                                        vendor: effectiveVendor(r) || r.preferredVendor,
                                                        preferredVendor: r.preferredVendor,
                                                    })));
                                                    setShowCart(false);
                                                }} className="flex-1 py-3 bg-amber-600 text-white rounded-xl font-bold text-sm hover:bg-amber-700 active:scale-95 transition disabled:opacity-50 disabled:cursor-not-allowed">
                                                    📞 {language === "es" ? "Hacer pedido" : "Place order"}
                                                </button>
                                                {/* 2026-05-24 — Andrew: "how do you empty it? lets
                                                    also create a empty cart button." One-tap clear
                                                    with confirm (rows.length protects accidental
                                                    taps when cart is already empty). Sets the
                                                    inventory map to {} both locally (setInventory)
                                                    and on the canonical /ops/inventory_{loc}.counts
                                                    doc. updateDoc not setDoc — preserves other
                                                    fields like customInventory + lastModified.
                                                    Closes the cart modal on success (it's empty;
                                                    no reason to keep staring at it). */}
                                                {rows.length > 0 && (
                                                    <button disabled={!sheet.canBulk} onClick={async () => {
                                                        if (sheetBlocks('canBulk')) return;
                                                        // Open tap windows land before any reset (review 2026-09-09).
                                                        try { tapCoalescerRef.current?.flushNow(); } catch { /* best-effort */ }
                                                        // Same save-first bias as the main Clear button
                                                        // (Andrew 2026-07-23): offer to land the list in
                                                        // history before it's destroyed. Save path = the
                                                        // regular Save & Reset, so it shows up in Recent
                                                        // Orders like any other saved list.
                                                        const wantSave = window.confirm(language === "es"
                                                            ? `¿Guardar esta lista (${rows.length} items) en el historial antes de vaciar?\n\nOK = guardar y vaciar. Cancelar = vaciar sin guardar.`
                                                            : `Save this list (${rows.length} items) to history before emptying?\n\nOK = save & empty. Cancel = empty without saving.`);
                                                        if (wantSave) {
                                                            await saveAndResetInventory();
                                                            setShowCart(false);
                                                            return;
                                                        }
                                                        const ok = window.confirm(language === "es"
                                                            ? `¿Vaciar SIN guardar (${rows.length} items)? La lista se perderá — esto no se puede deshacer.`
                                                            : `Empty WITHOUT saving (${rows.length} items)? The list will be lost — this cannot be undone.`);
                                                        if (!ok) return;
                                                        // 2026-07-26 platform audit H3: this write must mirror
                                                        // clearAllInventoryCounts EXACTLY. The old bare
                                                        // {counts:{}} skipped clearedAt + the pending/manual-
                                                        // clear refs, so other iPads' stability guard ignored
                                                        // the empty snapshot ("deleted list comes back") and
                                                        // an in-flight optimistic bump could resurrect items.
                                                        pendingCountsRef.current = {};
                                                        manualInvClearRef.current = Date.now();
                                                        setInventory({});
                                                        setInvCountMeta({});
                                                        setVendorCounts({});
                                                        setDeliveryDate(null);
                                                        setInventorySyncStatus({}); // no stale badges on zeroed rows
                                                        // Own clear marker = already applied (its echo is not a remote clear).
                                                        const emptyClearedAt = new Date().toISOString();
                                                        lastAppliedClearedAtRef.current = emptyClearedAt;
                                                        try {
                                                            await updateDoc(doc(db, "ops", "inventory_" + storeLocation), {
                                                                counts: {}, countMeta: {}, vendorCounts: {},
                                                                deliveryDate: deleteField(),
                                                                clearedAt: emptyClearedAt,
                                                                date: new Date().toISOString(),
                                                            });
                                                            toast(language === "es" ? "✓ Carrito vaciado" : "✓ Cart emptied", { kind: 'success' });
                                                        } catch (e) {
                                                            console.warn('empty cart persist failed:', e);
                                                            toast(language === "es" ? "Error al vaciar" : "Could not empty", { kind: 'error' });
                                                        }
                                                        setShowCart(false);
                                                    }} className="flex-1 py-3 bg-red-50 border border-red-200 text-red-700 rounded-xl font-bold text-sm hover:bg-red-100 active:scale-95 transition disabled:opacity-50 disabled:cursor-not-allowed">
                                                        🗑 {language === "es" ? "Vaciar" : "Empty"}
                                                    </button>
                                                )}
                                                <button onClick={() => setShowCart(false)} className="flex-1 py-3 bg-gray-200 text-gray-700 rounded-xl font-bold text-sm hover:bg-gray-300 active:scale-95 transition">
                                                    {"\u{2715}"} {language === "es" ? "Cerrar" : "Close"}
                                                </button>
                                            </div>
                                        </div>
                                    </div>
                                    </ModalPortal>
                                );
                            })()}

                            {/* ── Order Mode modal ── */}
                            {orderModeRows && (
                                <Suspense fallback={<div className="fixed inset-0 bg-black/40 z-[55]" />}>
                                    <OrderMode
                                        language={language}
                                        storeLocation={storeLocation}
                                        staffName={staffName}
                                        customInventory={customInventory}
                                        cartItems={orderModeRows}
                                        onClose={closeOrderMode}
                                    />
                                </Suspense>
                            )}

                            {/* 🏷 Quick date-code label — opens the same
                                PrintLabelModal Recipes uses, but in
                                editable mode so the staffer types the
                                item name and toggles allergens by hand.
                                Used for inventory items, opened cases,
                                special prep — anything that doesn't
                                have a recipe entry. */}
                            {showQuickLabel && (
                                <Suspense fallback={<div className="fixed inset-0 bg-black/40 z-50" />}>
                                    <PrintLabelModal
                                        editable={true}
                                        recipe={{ titleEn: '', titleEs: '', allergens: [], ingredientsEn: [] }}
                                        location={storeLocation === 'both' ? 'webster' : (storeLocation || 'webster')}
                                        staffName={staffName}
                                        language={language}
                                        onClose={() => setShowQuickLabel(false)}
                                    />
                                </Suspense>
                            )}

                            {/* 🖨 Print Center — free-form printer. Stays
                                mounted as a modal so the staffer can come
                                back to it during their inventory session. */}
                            {showPrintCenter && (
                                <Suspense fallback={<div className="fixed inset-0 bg-black/40 z-50" />}>
                                    {/* 'both' (admin view) must normalize — printers_both_* docs
                                        don't exist and the lookup dead-ends (2026-08-25). Same
                                        webster fallback as DateStickerPrinter printLoc. */}
                                    <PrintCenter
                                        location={storeLocation === 'both' ? 'webster' : (storeLocation || 'webster')}
                                        staffName={staffName}
                                        language={language}
                                        isAdmin={currentIsAdmin}
                                        onClose={() => setShowPrintCenter(false)}
                                    />
                                </Suspense>
                            )}

                            {/* Admin trusted-price editor (inventory pricing redesign). */}
                            {priceEditItem && (
                                <ItemPriceModal
                                    key={priceEditItem.id}
                                    item={priceEditItem}
                                    location={storeLocation}
                                    staffName={staffName}
                                    language={language}
                                    priceDoc={itemPrices[priceEditItem.id]}
                                    onClose={() => setPriceEditItem(null)}
                                />
                            )}

                            {/* ── CATEGORY VIEW ── */}
                            {invViewMode === "category" && customInventory.map((category, catIdx) => {
                                // Same filter pattern used by vendor / split / pricing views.
                                const searchLower = (invSearchDeferred || "").toLowerCase().trim();
                                let filteredItems = searchLower
                                    ? category.items.filter(item => itemMatchesSearchAi(item, searchLower))
                                    : category.items;
                                if (invShowOnlyCounted) {
                                    filteredItems = filteredItems.filter(item => invKeepIds.has(item.id) || (inventory[item.id] || 0) > 0);
                                }
                                if (invShowOnlyLow) {
                                    filteredItems = filteredItems.filter(item => {
                                        if (invKeepIds.has(item.id)) return true;
                                        const min = Number(item?.min);
                                        if (!Number.isFinite(min) || min <= 0) return false;
                                        const c = Number(inventory[item.id] || 0);
                                        return c > 0 && c <= min;
                                    });
                                }
                                if (invPersonFilterDeferred) {
                                    filteredItems = filteredItems.filter(item => invKeepIds.has(item.id) || invPersonMatches(item.id));
                                }
                                // Hide the whole category card when a filter is active and nothing matches.
                                if ((searchLower || invShowOnlyCounted || invShowOnlyLow || invPersonFilterDeferred) && filteredItems.length === 0) return null;

                                const catKey = "cat-" + catIdx;
                                const isCollapsed = collapsedCats[catKey] && !searchLower;
                                const countedInCat = category.items.filter(i => (inventory[i.id] || 0) > 0).length;

                                // FIX (review 2026-05-14, perf): build an
                                // id→index map ONCE per category render so
                                // the inner subGroup.items.map can do an O(1)
                                // lookup instead of category.items.indexOf
                                // (which was O(n²) overall and ran on every
                                // 30s clockTick re-render).
                                const itemIdxByIdInCat = new Map();
                                for (let i = 0; i < category.items.length; i++) {
                                    itemIdxByIdInCat.set(category.items[i].id, i);
                                }

                                // Subcategories removed (Andrew 2026-05-22 —
                                // "lets remove the sub categories i dont think
                                // we need it"). The inventory page now renders
                                // items flat within each category — no
                                // subcategory headers, no per-subcat drop
                                // zones. We keep the subgroup data shape
                                // (Array<{ name, items }>) so the existing
                                // render code below still works; we just
                                // produce a single unnamed group per category.
                                // Items group by location instead, in the new
                                // location-bubble filter bar at the top of
                                // the page (separate change).
                                const subcats = [{ name: "", items: filteredItems }];

                                return (
                                <div key={catIdx} className="bg-white rounded-xl border border-gray-200 overflow-hidden shadow-sm">
                                    {/* Category header — tap to collapse */}
                                    <button onClick={() => toggleCatCollapse(catKey)}
                                        className="w-full p-3 bg-gradient-to-r from-mint-700 to-mint-600 flex justify-between items-center">
                                        <div className="flex items-center gap-2">
                                            <span className="text-white text-sm font-bold">{language === "es" ? category.nameEs : category.name}</span>
                                            <span className="bg-white/20 text-white text-xs px-2 py-0.5 rounded-full">{filteredItems.length}</span>
                                        </div>
                                        <div className="flex items-center gap-2">
                                            {countedInCat > 0 && <span className="bg-white text-mint-700 text-xs font-bold px-2 py-0.5 rounded-full">{countedInCat} {"\u{2713}"}</span>}
                                            <span className="text-white text-xs">{isCollapsed ? "\u{25B6}" : "\u{25BC}"}</span>
                                        </div>
                                    </button>

                                    {!isCollapsed && (
                                        <div className="divide-y divide-gray-100">
                                            {/* Category-level drop zone (post-subcat-removal
                                                2026-05-22 audit fix). Subcat headers no
                                                longer render — the per-subcat drop strips
                                                inside the subcats.map below now stay hidden
                                                because subGroup.name is always empty. Without
                                                this strip, tapping Move on an item left the
                                                user with no visible drop target anywhere on
                                                screen. Shows only while a move is in flight,
                                                shows "(source)" on the source category so
                                                tapping there cancels. */}
                                            {movingItem && (() => {
                                                const isSource = movingItem.fromCatIdx === catIdx;
                                                return (
                                                    <button
                                                        onClick={() => dropMovingItem(catIdx, "")}
                                                        className={`w-full px-3 py-2 border-b text-left transition active:scale-[0.98] ${
                                                            isSource
                                                                ? 'bg-gray-100 border-gray-300 text-gray-500 cursor-default'
                                                                : 'bg-amber-100 hover:bg-amber-200 border-amber-300 text-amber-900'
                                                        }`}
                                                        disabled={isSource}
                                                        aria-label={language === "es" ? `Mover aquí: ${category.name}` : `Drop here: ${category.name}`}
                                                    >
                                                        <span className="text-xs font-bold uppercase tracking-wide">
                                                            {isSource
                                                                ? `${category.name} ${language === "es" ? "(actual)" : "(source)"}`
                                                                : `${"\u{1F4E5}"} ${language === "es" ? "Mover aquí" : "Drop here"}: ${category.name}`}
                                                        </span>
                                                    </button>
                                                );
                                            })()}
                                            {subcats.map((subGroup, subIdx) => (
                                                // 2026-05-29 — Andrew: "lets put lines to
                                                // separate the items so its easier to follow".
                                                // The wrapping divide-y class lays a single
                                                // 1px gray line between every direct child,
                                                // i.e. the subcategory header AND every item
                                                // row. Compact view doesn't get extra padding
                                                // so the lines also serve as the row guide
                                                // when scanning quickly.
                                                <div key={subIdx} className="divide-y divide-gray-200">
                                                    {/* Subcategory header — also acts as a
                                                        TAP-TO-DROP zone when movingItem is
                                                        set. Highlighted amber while a move is
                                                        in progress so it's obvious which strips
                                                        are tappable. The header for the SOURCE
                                                        subcategory of the in-progress item
                                                        gets a "(source)" tag and dropping
                                                        there cancels the move (no-op). */}
                                                    {subGroup.name && (
                                                        (() => {
                                                            const isMoveActive = !!movingItem;
                                                            const isSource = isMoveActive
                                                                && movingItem.fromCatIdx === catIdx
                                                                && (movingItem.fromSubcat || '') === (subGroup.name || '');
                                                            if (!isMoveActive) {
                                                                return (
                                                                    <div className="px-3 py-1.5 bg-blue-50 border-b border-blue-100">
                                                                        <span className="text-xs font-bold text-blue-700 uppercase tracking-wide">{subGroup.name}</span>
                                                                    </div>
                                                                );
                                                            }
                                                            return (
                                                                <button
                                                                    onClick={() => dropMovingItem(catIdx, subGroup.name)}
                                                                    className={`w-full px-3 py-2 border-b text-left transition active:scale-[0.98] ${
                                                                        isSource
                                                                            ? 'bg-gray-100 border-gray-300 text-gray-500 cursor-default'
                                                                            : 'bg-amber-100 border-amber-300 text-amber-900 hover:bg-amber-200'
                                                                    }`}
                                                                    aria-label={language === "es" ? `Mover aquí: ${subGroup.name}` : `Drop here: ${subGroup.name}`}
                                                                >
                                                                    <span className="text-xs font-bold uppercase tracking-wide">
                                                                        {isSource
                                                                            ? `${subGroup.name} ${language === "es" ? "(actual)" : "(source)"}`
                                                                            : `${"\u{1F4E5}"} ${language === "es" ? "Mover aquí" : "Drop here"}: ${subGroup.name}`}
                                                                    </span>
                                                                </button>
                                                            );
                                                        })()
                                                    )}

                                                    {subGroup.items.map((item) => {
                                                        const itemIdx = itemIdxByIdInCat.get(item.id) ?? -1;
                                                        const count = inventory[item.id] || 0;
                                                        // PERF (2026-08-25 audit): the who/when stamp used to be
                                                        // formatted TWICE per row (guard + display). Once.
                                                        const stampLines = count > 0 ? formatCountStampLines(invCountMeta[item.id]) : null;
                                                        // Bug fix (Andrew 2026-05-17 — "edit button on every
                                                        // item isnt working"): previously this required
                                                        // `invEditMode && ...` which meant clicking the per-row
                                                        // Edit pencil button set invEditingIdx but the form
                                                        // never opened because the surrounding edit-mode
                                                        // toggle was off. Now isEditing is purely a function
                                                        // of which row was clicked — Edit just works without
                                                        // having to first flip the global edit-mode switch.
                                                        // By the id captured when the form opened (M3) —
                                                        // positions shift when another device edits the list.
                                                        const isEditing = !!invEditingIdx && invEditingIdx.id === item.id;
                                                        // Visual marker for items added via the "Add as new master item" flow
                                                        // in the match audit modal — colored left border based on origin vendor.
                                                        const fromVendor = item.addedFromVendor;
                                                        const fromVendorBorder = fromVendor === "Sysco" ? "border-l-4 border-blue-400"
                                                                                : fromVendor === "US Foods" ? "border-l-4 border-orange-400"
                                                                                : "";
                                                        return (
                                                            // ddmau-inv-cv (content-visibility) skips layout/paint for
                                                            // off-screen rows on iPad — but NOT while this row is being
                                                            // edited (the expanded editor's height varies, so leave it
                                                            // fully rendered).
                                                            <div key={item.id} className={`${isEditing ? "" : "ddmau-inv-cv"} px-3 py-2 ${count > 0 ? "bg-green-50/50" : ""} ${isEditing ? "bg-blue-50 border-l-4 border-blue-500" : fromVendorBorder}`}>
                                                                {isEditing ? (
                                                                    <div className="space-y-2">
                                                                        <input type="text" value={invEditName} onChange={(e) => setInvEditName(e.target.value)}
                                                                            placeholder="Item name" className="w-full px-2 py-1.5 border-2 border-gray-300 rounded-lg text-sm focus:border-mint-700 focus:outline-none" />
                                                                        <input type="text" value={invEditNameEs} onChange={(e) => setInvEditNameEs(e.target.value)}
                                                                            placeholder="Nombre en español" className="w-full px-2 py-1.5 border-2 border-gray-300 rounded-lg text-sm focus:border-mint-700 focus:outline-none" />
                                                                        <div className="flex gap-2">
                                                                            <input type="text" value={invEditSupplier} onChange={(e) => setInvEditSupplier(e.target.value)}
                                                                                placeholder={language === "es" ? "Proveedor" : "Vendor"} className="flex-1 px-2 py-1.5 border-2 border-gray-300 rounded-lg text-sm focus:border-mint-700 focus:outline-none" />
                                                                            <input type="text" value={invEditOrderDay} onChange={(e) => setInvEditOrderDay(e.target.value)}
                                                                                placeholder={language === "es" ? "Día" : "Order day"} className="w-24 px-2 py-1.5 border-2 border-gray-300 rounded-lg text-sm focus:border-mint-700 focus:outline-none" />
                                                                            {/* Low-stock threshold input. Keep it tight
                                                                                so the row doesn't grow taller for the
                                                                                common case (no min set). inputMode
                                                                                numeric brings up the iOS keypad. */}
                                                                            <input type="text" inputMode="numeric" pattern="[0-9]*"
                                                                                value={invEditMin}
                                                                                onChange={(e) => setInvEditMin(e.target.value.replace(/[^0-9]/g, ''))}
                                                                                placeholder={language === "es" ? "Mín" : "Min"}
                                                                                title={language === "es" ? "Alerta cuando el conteo está bajo o igual a este número" : "Alert when count drops to/below this number"}
                                                                                className="w-16 px-2 py-1.5 border-2 border-gray-300 rounded-lg text-sm focus:border-amber-500 focus:outline-none text-center tabular-nums" />
                                                                        </div>
                                                                        {/* "Move to" picker — flat list of every
                                                                            existing TopCategory > SubCategory leaf in
                                                                            the inventory. One dropdown, no way to
                                                                            accidentally pick a subcat in the wrong
                                                                            top-level. Andrew (2026-05-17): "edit and
                                                                            move the category to chicken… create its
                                                                            own chicken category. i need it to move
                                                                            to a chicken category already made up
                                                                            top". The old two-dropdown picker let you
                                                                            change subcat without realising the
                                                                            top-level was still wrong, so an item in
                                                                            Frozen with subcat="Chicken" looked like
                                                                            a brand-new "Chicken" group sitting
                                                                            under Frozen. The flat picker shows the
                                                                            FULL destination (e.g. "Proteins ▸
                                                                            Chicken") so you can't make that mistake.

                                                                            Below the picker, a free-text input lets
                                                                            you create a brand-new subcategory inside
                                                                            the currently-selected top-level — type
                                                                            a name that doesn't exist yet and Save. */}
                                                                        {(() => {
                                                                            // Flatten: every existing leaf as
                                                                            // {catIdx, subcat, label}. Includes a
                                                                            // "(uncategorized)" pseudo-leaf for
                                                                            // each top-level so items without a
                                                                            // subcat have a target.
                                                                            const leaves = [];
                                                                            for (let ci = 0; ci < customInventory.length; ci++) {
                                                                                const cat = customInventory[ci];
                                                                                const subs = new Set();
                                                                                for (const it of (cat.items || [])) {
                                                                                    if (it.subcat) subs.add(it.subcat);
                                                                                }
                                                                                const catLabel = language === "es" && cat.nameEs ? cat.nameEs : cat.name;
                                                                                // (uncategorized) entry first.
                                                                                leaves.push({
                                                                                    key: `${ci}|`,
                                                                                    catIdx: ci,
                                                                                    subcat: '',
                                                                                    label: `${catLabel} ${"▸"} ${language === "es" ? "(sin sub-categoría)" : "(no subcategory)"}`,
                                                                                });
                                                                                for (const s of Array.from(subs).sort()) {
                                                                                    leaves.push({
                                                                                        key: `${ci}|${s}`,
                                                                                        catIdx: ci,
                                                                                        subcat: s,
                                                                                        label: `${catLabel} ${"▸"} ${s}`,
                                                                                    });
                                                                                }
                                                                            }
                                                                            // Current selection key. Default to the
                                                                            // item's existing placement.
                                                                            const curCat = invEditTargetCatIdx == null ? catIdx : Number(invEditTargetCatIdx);
                                                                            const selectedKey = `${curCat}|${invEditSubcat || ''}`;
                                                                            return (
                                                                                <select
                                                                                    value={selectedKey}
                                                                                    onChange={(e) => {
                                                                                        const [ciStr, ...rest] = e.target.value.split('|');
                                                                                        const ci = Number(ciStr);
                                                                                        const sub = rest.join('|');
                                                                                        setInvEditTargetCatIdx(ci);
                                                                                        setInvEditSubcat(sub);
                                                                                    }}
                                                                                    className="w-full px-2 py-1.5 border-2 border-gray-300 rounded-lg text-sm focus:border-mint-700 focus:outline-none bg-white"
                                                                                    aria-label={language === "es" ? "Mover a" : "Move to"}
                                                                                >
                                                                                    {leaves.map(l => (
                                                                                        <option key={l.key} value={`${l.catIdx}|${l.subcat}`}>
                                                                                            {l.label}
                                                                                        </option>
                                                                                    ))}
                                                                                    {/* If the current subcat doesn't exist
                                                                                        in the destination yet (in-progress
                                                                                        free-text edit), surface it as a
                                                                                        selectable option so the dropdown
                                                                                        accurately reflects current state. */}
                                                                                    {invEditSubcat && !leaves.some(l => l.catIdx === curCat && l.subcat === invEditSubcat) && (
                                                                                        <option value={`${curCat}|${invEditSubcat}`}>
                                                                                            {(() => {
                                                                                                const cat = customInventory[curCat];
                                                                                                const catLabel = cat ? (language === "es" && cat.nameEs ? cat.nameEs : cat.name) : '?';
                                                                                                return `${catLabel} ${"▸"} ${invEditSubcat} ${language === "es" ? "(nuevo)" : "(new)"}`;
                                                                                            })()}
                                                                                        </option>
                                                                                    )}
                                                                                </select>
                                                                            );
                                                                        })()}
                                                                        {/* Free-text — create a brand-new
                                                                            subcategory inside the currently-selected
                                                                            top-level category. Typing here ONLY
                                                                            changes the subcat — the top-level stays
                                                                            whatever the picker above is set to, so
                                                                            you can't accidentally drop a new "Chicken"
                                                                            subcat in the wrong category. */}
                                                                        <input type="text"
                                                                            value={invEditSubcat}
                                                                            onChange={(e) => setInvEditSubcat(e.target.value)}
                                                                            placeholder={language === "es" ? "...o escribe nueva sub-categoría dentro de la categoría elegida" : "...or type a new subcategory inside the selected category"}
                                                                            className="w-full px-2 py-1.5 border-2 border-dashed border-gray-300 rounded-lg text-xs text-gray-600 focus:border-mint-700 focus:outline-none" />
                                                                        {/* 📍 Storage location picker. Restored
                                                                            2026-05-29 — the original location-
                                                                            mapper script ran server-side once and
                                                                            then had no in-app counterpart, so
                                                                            staff couldn't fix bad assignments.
                                                                            List = canonical INVENTORY_LOCATIONS
                                                                            union'd with any non-canonical values
                                                                            already in use so previously-set
                                                                            custom locations stay reachable. */}
                                                                        {(() => {
                                                                            const seenLocs = new Set(INVENTORY_LOCATIONS);
                                                                            for (const c of customInventory) for (const it of (c.items || [])) {
                                                                                if (it.location && !seenLocs.has(it.location)) seenLocs.add(it.location);
                                                                            }
                                                                            return (
                                                                                <label className="flex items-center gap-2 text-xs">
                                                                                    <span className="text-gray-500 font-bold whitespace-nowrap">📍 {language === "es" ? "Ubicación" : "Location"}:</span>
                                                                                    <select
                                                                                        value={invEditLocation || ''}
                                                                                        onChange={(e) => setInvEditLocation(e.target.value)}
                                                                                        className="flex-1 px-2 py-1.5 border-2 border-gray-300 rounded-lg text-sm focus:border-mint-700 focus:outline-none bg-white">
                                                                                        <option value="">{language === "es" ? "(sin ubicación)" : "(none)"}</option>
                                                                                        {[...seenLocs].map(l => (
                                                                                            <option key={l} value={l}>{locationLabel(l, language === 'es')}</option>
                                                                                        ))}
                                                                                    </select>
                                                                                </label>
                                                                            );
                                                                        })()}
                                                                        <div className="flex gap-2">
                                                                            <button onClick={() => saveInvEdit()} className="flex-1 bg-green-600 text-white py-1.5 rounded-lg text-sm font-bold hover:bg-green-700">{language === "es" ? "Guardar" : "Save"}</button>
                                                                            <button onClick={closeInvEdit} className="flex-1 bg-gray-400 text-white py-1.5 rounded-lg text-sm font-bold hover:bg-gray-500">{language === "es" ? "Cancelar" : "Cancel"}</button>
                                                                        </div>
                                                                        {/* 2026-06-07 — Andrew: delete an item from the edit
                                                                            view. Admin-only + 5s undo toast (deleteInvItem)
                                                                            so a fat-finger delete on a phone is recoverable;
                                                                            also clears the item's count/countMeta. Full-width
                                                                            red + separated from Save so it isn't mistapped. */}
                                                                        {currentIsAdmin && (
                                                                            <button
                                                                                onClick={() => { deleteInvItem({ id: item.id, name: item.name }); closeInvEdit(); }}
                                                                                className="w-full mt-2 bg-red-600 text-white py-1.5 rounded-lg text-sm font-bold hover:bg-red-700">
                                                                                {language === "es" ? "🗑 Eliminar artículo" : "🗑 Delete item"}
                                                                            </button>
                                                                        )}
                                                                    </div>
                                                                ) : (
                                                                    <div className="flex items-center justify-between">
                                                                        <div className="flex-1 min-w-0 pr-2">
                                                                            <p className={`text-sm font-semibold ${count > 0 ? "text-green-800" : "text-gray-800"} truncate`}>
                                                                                {language === "es" && item.nameEs ? item.nameEs : item.name}
                                                                            </p>
                                                                            {/* Compact mode: hide the alternate-language
                                                                                name + vendor/price metadata + Edit/Move
                                                                                buttons + Last-ordered badge. Just the
                                                                                primary name above + quantity controls
                                                                                on the right stay visible. Toggle is in
                                                                                the inventory toolbar (≣ Detailed / ≡
                                                                                Compact). Andrew 2026-05-17. */}
                                                                            {!invCompactView && (
                                                                            <>
                                                                            <div className="flex items-center gap-2 mt-0.5">
                                                                                {language === "es" && item.nameEs && <span className="text-xs text-gray-400 italic truncate">{item.name}</span>}
                                                                                {language !== "es" && item.nameEs && <span className="text-xs text-gray-400 italic truncate">{item.nameEs}</span>}
                                                                            </div>
                                                                            <div className="flex items-center gap-1.5 mt-0.5 flex-wrap">
                                                                                {/* Vendor preference: read-only label by default; the dropdown only
                                                                                    appears in inventory Edit mode (the ✏️ next to the print button).
                                                                                    Keeps the daily ordering view clean and prevents accidental changes. */}
                                                                                {(() => {
                                                                                    const opts = nonScrapedVendorOptions(item.vendorOptions);
                                                                                    if (opts.length > 1 && invEditMode) {
                                                                                        return (
                                                                                            <select
                                                                                                value={item.preferredVendor || item.vendor || ""}
                                                                                                onChange={(e) => changePreferredVendor(catIdx, itemIdx, e.target.value)}
                                                                                                className="text-xs bg-amber-50 border border-amber-300 rounded px-1 py-0.5 text-amber-800 font-medium focus:outline-none focus:border-amber-500 cursor-pointer"
                                                                                                title={language === "es" ? "Proveedor preferido" : "Preferred vendor"}>
                                                                                                {opts.map(vo => (
                                                                                                    <option key={vo.vendor} value={vo.vendor}>
                                                                                                        {getVendorOptionLabel(vo, item.id)}
                                                                                                    </option>
                                                                                                ))}
                                                                                            </select>
                                                                                        );
                                                                                    }
                                                                                    if (item.preferredVendor || item.vendor) {
                                                                                        return <span className="text-xs text-gray-500">{item.preferredVendor || item.vendor}</span>;
                                                                                    }
                                                                                    return null;
                                                                                })()}
                                                                                {renderLivePriceBadge(item.id, item)}
                                                                                {item.pack && <span className="text-xs text-gray-400">| {item.pack}</span>}
                                                                                {item.price != null && <span className="text-xs text-gray-400">| ${typeof item.price === 'number' ? item.price.toFixed(2) : item.price}</span>}
                                                                                <button onClick={() => openInvEdit(item, catIdx, itemIdx)} className="text-xs px-1.5 py-0.5 rounded bg-blue-50 text-blue-600 font-medium hover:bg-blue-100 transition">{"\u{270F}\u{FE0F}"} Edit</button>
                                                                                {/* Quick-move: tap to grab this item,
                                                                                    then tap any subcategory header on
                                                                                    the page to drop it there. Toggles
                                                                                    when tapped again on the same
                                                                                    item. Cancels any other in-progress
                                                                                    move automatically (one item at a
                                                                                    time). */}
                                                                                <button onClick={() => {
                                                                                    if (movingItem && movingItem.id === item.id) {
                                                                                        setMovingItem(null);
                                                                                    } else {
                                                                                        setMovingItem({
                                                                                            id: item.id,
                                                                                            name: item.name,
                                                                                            fromCatIdx: catIdx,
                                                                                            fromCatName: category.name,
                                                                                            fromSubcat: item.subcat || '',
                                                                                        });
                                                                                    }
                                                                                }} className={`text-xs px-1.5 py-0.5 rounded font-medium transition ${
                                                                                    movingItem && movingItem.id === item.id
                                                                                        ? 'bg-amber-500 text-white animate-pulse'
                                                                                        : 'bg-amber-50 text-amber-700 hover:bg-amber-100'
                                                                                }`}
                                                                                    title={language === "es" ? "Mover a otra sub-categoría" : "Move to another subcategory"}>
                                                                                    {movingItem && movingItem.id === item.id
                                                                                        ? (language === "es" ? "✕ Cancelar" : "✕ Cancel")
                                                                                        : `${"\u{1F500}"} ${language === "es" ? "Mover" : "Move"}`}
                                                                                </button>
                                                                                {invEditMode && (
                                                                                    <>
                                                                                        <button onClick={() => moveItem(catIdx, itemIdx, -1)}
                                                                                            disabled={itemIdx === 0}
                                                                                            className={`text-xs w-6 h-6 rounded font-bold transition flex items-center justify-center ${itemIdx === 0 ? "bg-gray-100 text-gray-300 cursor-not-allowed" : "bg-gray-100 text-gray-700 hover:bg-gray-200"}`}
                                                                                            title={language === "es" ? "Mover arriba" : "Move up"}>
                                                                                            ↑
                                                                                        </button>
                                                                                        <button onClick={() => moveItem(catIdx, itemIdx, 1)}
                                                                                            disabled={itemIdx === category.items.length - 1}
                                                                                            className={`text-xs w-6 h-6 rounded font-bold transition flex items-center justify-center ${itemIdx === category.items.length - 1 ? "bg-gray-100 text-gray-300 cursor-not-allowed" : "bg-gray-100 text-gray-700 hover:bg-gray-200"}`}
                                                                                            title={language === "es" ? "Mover abajo" : "Move down"}>
                                                                                            ↓
                                                                                        </button>
                                                                                        <button onClick={() => {
                                                                                            setMergeSource({ catIdx, itemIdx, item });
                                                                                            setMergeSearchQuery("");
                                                                                            setMergeError(null);
                                                                                        }} className="text-xs px-1.5 py-0.5 rounded bg-purple-50 text-purple-700 font-medium hover:bg-purple-100 transition"
                                                                                            title={language === "es" ? "Fusionar con otro artículo" : "Merge into another item"}>
                                                                                            ↔️ {language === "es" ? "Fusionar" : "Merge"}
                                                                                        </button>
                                                                                    </>
                                                                                )}
                                                                            </div>
                                                                            {stampLines && (
                                                                                <p className="text-xs text-mint-700 mt-0.5 whitespace-pre-line">{"\u{2713}"} {stampLines}</p>
                                                                            )}
                                                                            {/* Low-stock indicator. Renders when:
                                                                                  • item has a `min` threshold set
                                                                                  • current count > 0 (so we don't double-
                                                                                    flag with the existing "out" badge)
                                                                                  • current count <= min
                                                                                Amber border + a "📉 Low" label so the
                                                                                manager sees AT A GLANCE which lines to
                                                                                refill before they hit zero. */}
                                                                            {item.min != null && item.min > 0 && count > 0 && count <= item.min && (
                                                                                <p className="text-[11px] text-amber-700 mt-0.5 inline-flex items-center gap-1 font-bold">
                                                                                    <span className="w-1.5 h-1.5 rounded-full bg-amber-500" />
                                                                                    📉 {language === "es" ? `Bajo (mín ${item.min})` : `Low (min ${item.min})`}
                                                                                </p>
                                                                            )}
                                                                            {/* Per-item sync indicator — surfaces Firestore
                                                                                round-trip state so staff aren't guessing
                                                                                whether their tap stuck. Three states:
                                                                                  • saving (amber pulse) — currently writing
                                                                                  • saved  (green, 2s auto-clear) — confirmed
                                                                                  • error  (red, sticky) — Firestore rejected
                                                                                    or network failed; will stay visible
                                                                                    until the next successful save for
                                                                                    this item, so failed writes don't hide. */}
                                                                            <div className="mt-0.5"><InventorySyncBadge status={inventorySyncStatus[item.id]} language={language} size={11} /></div>
                                                                            {/* Last ordered badge — read-only, sourced from
                                                                                inventoryHistory snapshots. Most recent date
                                                                                this item had qty > 0 in a saved snapshot.
                                                                                Updates automatically when a new snapshot is
                                                                                saved. */}
                                                                            {lastEnteredByItem[item.id] && (
                                                                                <p className="text-[11px] text-mint-700 mt-0.5">
                                                                                    📦 {language === "es" ? "Último pedido" : "Last ordered"}: {lastEnteredByItem[item.id].date} · <span className="font-bold tabular-nums">{lastEnteredByItem[item.id].qty}</span>
                                                                                </p>
                                                                            )}
                                                                            {/* Smart-order suggestion. Mean of the last
                                                                                up-to-6 non-zero order qtys from
                                                                                inventoryHistory. Tap "Use" to fill
                                                                                the count input with the suggested
                                                                                value — only shown when the current
                                                                                count differs from the suggestion
                                                                                (no point suggesting what's already
                                                                                there). Hidden in edit mode (the
                                                                                inputs above own the row) and when
                                                                                only 1 data point exists. */}
                                                                            {!isEditing && suggestedByItem[item.id] && suggestedByItem[item.id].avg !== count && (
                                                                                <p className="text-[11px] text-blue-700 mt-0.5 inline-flex items-center gap-1.5">
                                                                                    <span>📊</span>
                                                                                    <span>
                                                                                        {language === "es" ? "Sugerido" : "Suggested"}: <span className="font-bold tabular-nums">{suggestedByItem[item.id].avg}</span>
                                                                                        <span className="opacity-60"> ({language === "es" ? "promedio de" : "avg of"} {suggestedByItem[item.id].n})</span>
                                                                                    </span>
                                                                                    <button
                                                                                        onClick={() => updateInventoryCount(item.id, suggestedByItem[item.id].avg)}
                                                                                        disabled={!sheet.canSetCount}
                                                                                        className="ml-0.5 px-1.5 py-0 rounded bg-blue-100 hover:bg-blue-200 text-blue-800 font-bold text-[10px] disabled:opacity-40 disabled:cursor-not-allowed">
                                                                                        {language === "es" ? "Usar" : "Use"}
                                                                                    </button>
                                                                                </p>
                                                                            )}
                                                                            </>
                                                                            )}
                                                                        </div>
                                                                        <div className="flex items-center gap-1 flex-shrink-0">
                                                                            <>
                                                                                <button onClick={() => updateInventoryCount(item.id, Math.max(0, count - 1), -1)} disabled={!sheet.canSetCount}
                                                                                    className={`w-9 h-9 rounded-lg font-bold text-lg flex items-center justify-center transition disabled:opacity-40 disabled:cursor-not-allowed ${count > 0 ? "bg-red-100 text-red-700 hover:bg-red-200" : "bg-gray-100 text-gray-400"}`}>{"\u{2212}"}</button>
                                                                                {/* Quantity input — tap-to-type. Andrew 2026-05-17
                                                                                    added inline numeric entry so staff can punch
                                                                                    in "24" instead of tapping + 24 times. Audit
                                                                                    2026-05-30 swapped the inline element for
                                                                                    <InventoryCountInput/> (module scope above)
                                                                                    so writes commit on blur / Enter instead of
                                                                                    on every keystroke — typing "100" used to
                                                                                    fire three Firestore transactions back-to-
                                                                                    back. The +/- buttons still commit on tap. */}
                                                                                <InventoryCountInput
                                                                                    value={count}
                                                                                    language={language}
                                                                                    onCommit={(n) => updateInventoryCount(item.id, n)}
                                                                                    disabled={!sheet.canSetCount}
                                                                                />
                                                                                <button onClick={() => updateInventoryCount(item.id, count + 1, +1)}
                                                                                    className="w-9 h-9 rounded-lg bg-green-100 text-green-700 font-bold text-lg flex items-center justify-center hover:bg-green-200 active:scale-95 transition">+</button>
                                                                            </>
                                                                        </div>
                                                                    </div>
                                                                )}
                                                            </div>
                                                        );
                                                    })}
                                                </div>
                                            ))}
                                            {/* Write-in — text in expands inline category +
                                                location pickers. Both must be set before
                                                Add is allowed; category defaults to this
                                                section, location must be picked. The
                                                location list comes from INVENTORY_LOCATIONS
                                                in inventory.js (union'd with any locations
                                                already present on items so previously-set
                                                custom locations stay reachable). */}
                                            {!invEditMode && (() => {
                                                const txt = writeInValues[catIdx] || "";
                                                const expanded = txt.trim().length > 0;
                                                const dest = writeInDest[catIdx] || { catIdx, location: '' };
                                                // Build location list = canonical + any non-canonical values
                                                // already in use across items.
                                                const seenLocs = new Set(INVENTORY_LOCATIONS);
                                                for (const c of customInventory) for (const it of (c.items || [])) {
                                                    if (it.location && !seenLocs.has(it.location)) seenLocs.add(it.location);
                                                }
                                                const locOpts = [...seenLocs];
                                                return (
                                                    <div className="px-3 py-2 bg-gray-50 space-y-2">
                                                        <div className="flex items-center gap-2">
                                                            <input type="text"
                                                                value={txt}
                                                                onChange={e => setWriteInValues(prev => ({ ...prev, [catIdx]: e.target.value }))}
                                                                onKeyDown={e => { if (e.key === "Enter") quickAddItem(catIdx); }}
                                                                placeholder={language === "es" ? "\u{270D}\u{FE0F} Escribir artículo..." : "\u{270D}\u{FE0F} Write in item..."}
                                                                className="flex-1 px-2 py-1.5 border border-gray-200 rounded-lg text-sm bg-white focus:outline-none focus:border-mint-500" />
                                                            {expanded && (
                                                                <button onClick={() => quickAddItem(catIdx)}
                                                                    disabled={!(dest.location || '').trim() || invAddingKey === `cat:${catIdx}` || !sheet.canBulk}
                                                                    title={!(dest.location || '').trim() ? (language === "es" ? "Elige una ubicación primero" : "Pick a location first") : ""}
                                                                    className="px-3 py-1.5 bg-mint-600 text-white rounded-lg text-xs font-bold hover:bg-mint-700 active:scale-95 transition disabled:opacity-40 disabled:cursor-not-allowed">
                                                                    {invAddingKey === `cat:${catIdx}` ? (language === "es" ? "Agregando…" : "Adding…") : (language === "es" ? "Agregar" : "Add")}
                                                                </button>
                                                            )}
                                                        </div>
                                                        {expanded && (
                                                            <div className="flex flex-wrap items-center gap-2 text-xs">
                                                                <label className="flex items-center gap-1.5">
                                                                    <span className="text-gray-500 font-bold">📂 {language === "es" ? "Categoría" : "Category"}:</span>
                                                                    <select
                                                                        value={Number.isFinite(dest.catIdx) ? dest.catIdx : catIdx}
                                                                        onChange={e => setWriteInDest(prev => ({ ...prev, [catIdx]: { ...(prev[catIdx] || {}), catIdx: Number(e.target.value) } }))}
                                                                        className="px-2 py-1 border border-gray-200 rounded-md bg-white text-xs focus:outline-none focus:border-mint-500">
                                                                        {customInventory.map((c, i) => (
                                                                            <option key={i} value={i}>{language === "es" ? (c.nameEs || c.name) : c.name}</option>
                                                                        ))}
                                                                    </select>
                                                                </label>
                                                                <label className="flex items-center gap-1.5">
                                                                    <span className="text-gray-500 font-bold">📍 {language === "es" ? "Ubicación" : "Location"}:</span>
                                                                    <select
                                                                        value={dest.location || ''}
                                                                        onChange={e => setWriteInDest(prev => ({ ...prev, [catIdx]: { ...(prev[catIdx] || {}), location: e.target.value } }))}
                                                                        className={`px-2 py-1 border rounded-md bg-white text-xs focus:outline-none focus:border-mint-500 ${(dest.location || '').trim() ? 'border-gray-200' : 'border-amber-400 bg-amber-50'}`}>
                                                                        <option value="">{language === "es" ? "(elige una)" : "(pick one)"}</option>
                                                                        {locOpts.map(l => (
                                                                            <option key={l} value={l}>{locationLabel(l, language === 'es')}</option>
                                                                        ))}
                                                                    </select>
                                                                </label>
                                                            </div>
                                                        )}
                                                    </div>
                                                );
                                            })()}
                                            {invEditMode && invShowAddForm === catIdx ? (
                                                <div className="p-3 bg-green-50 border-t-2 border-green-500 space-y-2">
                                                    <input type="text" value={invNewName} onChange={(e) => setInvNewName(e.target.value)}
                                                        placeholder={language === "es" ? "Nombre del artículo" : "New item name"} className="w-full px-2 py-1.5 border-2 border-gray-300 rounded-lg text-sm focus:border-mint-700 focus:outline-none" />
                                                    <input type="text" value={invNewNameEs} onChange={(e) => setInvNewNameEs(e.target.value)}
                                                        placeholder={language === "es" ? "Nombre en español" : "Name in Spanish"} className="w-full px-2 py-1.5 border-2 border-gray-300 rounded-lg text-sm focus:border-mint-700 focus:outline-none" />
                                                    <div className="flex gap-2">
                                                        <input type="text" value={invNewSupplier} onChange={(e) => setInvNewSupplier(e.target.value)}
                                                            placeholder={language === "es" ? "Proveedor" : "Vendor"} className="flex-1 px-2 py-1.5 border-2 border-gray-300 rounded-lg text-sm focus:border-mint-700 focus:outline-none" />
                                                        <input type="text" value={invNewOrderDay} onChange={(e) => setInvNewOrderDay(e.target.value)}
                                                            placeholder={language === "es" ? "Día" : "Order day"} className="w-24 px-2 py-1.5 border-2 border-gray-300 rounded-lg text-sm focus:border-mint-700 focus:outline-none" />
                                                    </div>
                                                    <div className="flex gap-2">
                                                        <button onClick={() => addInvItem(catIdx)} disabled={invAddingKey === `form:${catIdx}` || !sheet.canBulk} className="flex-1 bg-green-600 text-white py-1.5 rounded-lg text-sm font-bold hover:bg-green-700 disabled:opacity-50">{invAddingKey === `form:${catIdx}` ? (language === "es" ? "Agregando…" : "Adding…") : (language === "es" ? "Agregar" : "Add")}</button>
                                                        <button onClick={() => setInvShowAddForm(null)} className="flex-1 bg-gray-400 text-white py-1.5 rounded-lg text-sm font-bold hover:bg-gray-500">{language === "es" ? "Cancelar" : "Cancel"}</button>
                                                    </div>
                                                </div>
                                            ) : invEditMode && (
                                                <button onClick={() => setInvShowAddForm(catIdx)} className="w-full py-2 text-green-600 font-bold text-sm bg-green-50 hover:bg-green-100 border-t border-green-200 transition">
                                                    + {language === "es" ? "Agregar Artículo" : "Add Item"}
                                                </button>
                                            )}
                                        </div>
                                    )}
                                </div>
                            ); })}

                            {/* ── UNMATCHED VENDOR ITEMS — Master List view only ──
                                Shows Sysco/USFoods items that don't have a master inventory match
                                yet. Each row gets a quantity counter (lets you order without first
                                matching) and an inline "Match to master" pencil that opens the
                                existing audit modal. */}
                            {invViewMode === "category" && unmatchedVendorItems.length > 0 && !invEditMode && (() => {
                                const searchLower = (invSearchDeferred || "").toLowerCase().trim();
                                let visible = unmatchedVendorItems;
                                if (searchLower) {
                                    visible = visible.filter(it =>
                                        (it.name || "").toLowerCase().includes(searchLower) ||
                                        (it.brand || "").toLowerCase().includes(searchLower) ||
                                        (it.vendorId || "").toLowerCase().includes(searchLower));
                                }
                                if (invShowOnlyCounted) {
                                    visible = visible.filter(it => (vendorCounts[`${it.vendor === "Sysco" ? "sysco" : "usfoods"}:${it.vendorId}`] || 0) > 0);
                                }
                                if (visible.length === 0) return null;
                                const collapseKey = "unmatched_vendor_items";
                                const isCollapsed = collapsedCats[collapseKey] && !searchLower;
                                const countedHere = unmatchedVendorItems.filter(it => (vendorCounts[`${it.vendor === "Sysco" ? "sysco" : "usfoods"}:${it.vendorId}`] || 0) > 0).length;
                                return (
                                    <div className="bg-white rounded-xl border-2 border-orange-200 overflow-hidden shadow-sm">
                                        <button onClick={() => toggleCatCollapse(collapseKey)}
                                            className="w-full p-3 bg-gradient-to-r from-orange-500 to-orange-400 flex justify-between items-center">
                                            <div className="flex items-center gap-2">
                                                <span className="text-white text-sm font-bold">⚠️ {language === "es" ? "Artículos de proveedor sin coincidencia" : "Vendor items not in master list"}</span>
                                                <span className="bg-white/20 text-white text-xs px-2 py-0.5 rounded-full">{visible.length}</span>
                                            </div>
                                            <div className="flex items-center gap-2">
                                                {countedHere > 0 && <span className="bg-white text-orange-700 text-xs font-bold px-2 py-0.5 rounded-full">{countedHere} ✓</span>}
                                                <span className="text-white text-xs">{isCollapsed ? "▶" : "▼"}</span>
                                            </div>
                                        </button>
                                        {!isCollapsed && (
                                            <div className="divide-y divide-orange-100">
                                                {visible.map((it) => {
                                                    const vKey = `${it.vendor === "Sysco" ? "sysco" : "usfoods"}:${it.vendorId}`;
                                                    const count = vendorCounts[vKey] || 0;
                                                    const vendorBadgeClass = it.vendor === "Sysco" ? "bg-blue-100 text-blue-700 border-blue-300" : "bg-orange-100 text-orange-800 border-orange-300";
                                                    return (
                                                        <div key={vKey} className={`px-3 py-2 ${count > 0 ? "bg-orange-50/60" : "bg-orange-50/20"}`}>
                                                            <div className="flex items-center justify-between gap-2">
                                                                <div className="flex-1 min-w-0">
                                                                    <div className="flex items-center gap-1.5 flex-wrap">
                                                                        <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded border ${vendorBadgeClass}`}>{it.vendor}</span>
                                                                        <span className="text-sm font-semibold text-gray-800 truncate">{it.name}</span>
                                                                    </div>
                                                                    <div className="flex items-center gap-1.5 mt-0.5 flex-wrap">
                                                                        {it.price != null && <span className="text-xs font-bold text-gray-700">${typeof it.price === "number" ? it.price.toFixed(2) : it.price}{it.unit ? ` ${it.unit}` : ""}</span>}
                                                                        {it.pack && <span className="text-[11px] text-gray-500">{it.pack}</span>}
                                                                        {it.brand && <span className="text-[11px] text-gray-500 italic">{it.brand}</span>}
                                                                        <span className="text-[11px] text-gray-400">#{it.vendorId}</span>
                                                                    </div>
                                                                </div>
                                                                <div className="flex items-center gap-1.5 flex-shrink-0">
                                                                    {/* 2026-07-26 audit — was a raw onChange input that hit
                                                                        Firestore on EVERY keystroke (typing "12" = two dotted-path
                                                                        updateDocs racing the onSnapshot reconcile). Same fix as
                                                                        the location view (2026-06-13): commit-on-blur/Enter
                                                                        InventoryCountInput — one write per finished entry, and it
                                                                        flushes a half-typed value on unmount. */}
                                                                    <InventoryCountInput
                                                                        value={count}
                                                                        onCommit={(n) => updateVendorCount(it.vendor === "Sysco" ? "sysco" : "usfoods", it.vendorId, n)}
                                                                        disabled={!sheet.canSetCount}
                                                                        language={language}
                                                                        className="w-12 px-2 py-1 border border-orange-300 rounded text-center text-sm font-bold focus:outline-none focus:border-orange-500 tabular-nums" />
                                                                    {currentIsAdmin && (
                                                                        <button onClick={() => { setMatchEditor({ vendor: it.vendor === "Sysco" ? "sysco" : "usfoods", vendorId: it.vendorId, vendorName: it.name, currentInvId: null, matchType: it.matchType }); setMatchSearchQuery(""); }}
                                                                            className="px-2 py-1 rounded-md bg-purple-600 text-white text-[10px] font-bold hover:bg-purple-700"
                                                                            title={language === "es" ? "Vincular a artículo maestro" : "Match to master item"}>
                                                                            ✏️
                                                                        </button>
                                                                    )}
                                                                </div>
                                                            </div>
                                                        </div>
                                                    );
                                                })}
                                            </div>
                                        )}
                                    </div>
                                );
                            })()}

                            {/* ── LOCATION VIEW ──────────────────────────
                                Same items, regrouped by storage location.
                                Use case (Andrew 2026-05-29): counting walks
                                through the kitchen physically — walk-in,
                                pantry, expo, etc. — and category sorting
                                (proteins/veggies/dairy) doesn't help. This
                                view stacks every counted item under the
                                location header it lives in, so the staffer
                                can stand in front of the walk-in and count
                                everything there before moving on.

                                Streamlined cell content: name + count
                                input + chevron + / -. No edit, no vendor
                                selector, no price badge — those workflows
                                stay in Master List. */}
                            {invViewMode === "location" && locationViewData && (() => {
                                const searchLower = (invSearchDeferred || "").toLowerCase().trim();
                                // Flatten / filter / group: memoized above (locationViewData).
                                const UNASSIGNED = UNASSIGNED_LOCATION;
                                const { byLoc, orderedLocs } = locationViewData;
                                if (orderedLocs.length === 0) {
                                    return (
                                        <div className="p-8 text-center text-gray-400 text-sm italic bg-white border-2 border-dashed border-gray-200 rounded-xl">
                                            {language === "es"
                                                ? "Sin artículos para mostrar. Ajusta los filtros o agrega artículos en Lista Maestra."
                                                : "No items to show. Adjust filters or add items in Master List."}
                                        </div>
                                    );
                                }
                                const countedOf = (rows) => rows.reduce(
                                    (n, { it }) => n + ((inventory[it.id] || 0) > 0 ? 1 : 0), 0);
                                // Pinned bubbles (2026-09-23): tap to JUMP to a location;
                                // the one on screen lights up. Folding is per location.
                                // Sections + onJump are memoized above (locationJumpSections /
                                // onLocationJump) so the bar's memo() holds between taps.
                                // Wrapper div = the bubbles stay pinned only while you're in
                                // the location list, not over the saved-lists area below.
                                return (<div>
                                <InventoryLocationJumpBar
                                    sections={locationJumpSections}
                                    language={language}
                                    onJump={onLocationJump}
                                />
                                {orderedLocs.map(loc => {
                                    const rows = byLoc.get(loc) || [];
                                    const countedInLoc = countedOf(rows);
                                    const isUnassigned = loc === UNASSIGNED;
                                    const foldKey = `loc::${loc}`;
                                    const isFolded = !!collapsedCats[foldKey] && !searchLower;
                                    return (
                                        <div key={loc} data-inv-loc={loc} className="bg-white border-2 border-gray-200 rounded-xl overflow-hidden mb-3">
                                            <button type="button"
                                                onClick={() => setCollapsedCats(prev => ({ ...prev, [foldKey]: !prev[foldKey] }))}
                                                aria-expanded={!isFolded}
                                                className={`w-full text-left flex items-center justify-between gap-2 px-3 py-2 ${
                                                isUnassigned ? 'bg-amber-50' : 'bg-mint-50'
                                            } ${isFolded ? '' : (isUnassigned ? 'border-b-2 border-amber-200' : 'border-b-2 border-mint-200')}`}>
                                                <div className="flex items-center gap-2 min-w-0 flex-wrap">
                                                    <span className={`text-sm font-black uppercase tracking-wide ${
                                                        isUnassigned ? 'text-amber-800' : 'text-mint-800'
                                                    }`}>
                                                        {isUnassigned
                                                            ? (language === "es" ? '⚠ Sin ubicación' : '⚠ No location')
                                                            : `📍 ${locationTitle(loc, language === 'es')}`}
                                                    </span>
                                                    <span className="text-[10px] text-gray-500 font-bold">
                                                        {rows.length} {language === "es" ? "artíc." : "items"}
                                                        {countedInLoc > 0 && ` · ${countedInLoc} ${language === "es" ? "contados" : "counted"}`}
                                                    </span>
                                                    {isUnassigned && (
                                                        <span className="text-[10px] text-amber-700 italic">
                                                            {language === "es"
                                                                ? "Edita en Lista Maestra para asignar"
                                                                : "Edit in Master List to assign"}
                                                        </span>
                                                    )}
                                                </div>
                                                <span className={`shrink-0 text-xs font-bold ${isUnassigned ? 'text-amber-700' : 'text-mint-700'}`}>
                                                    {isFolded ? (language === "es" ? "▶ Abrir" : "▶ Open") : "▼"}
                                                </span>
                                            </button>
                                            {!isFolded && (<>
                                            <div className="divide-y divide-gray-200">
                                                {rows.map(({ it: item, catName }) => (
                                                    <LocationItemRow
                                                        key={item.id}
                                                        id={item.id}
                                                        name={language === "es" && item.nameEs ? item.nameEs : item.name}
                                                        catName={catName}
                                                        subcat={item.subcat || ''}
                                                        pack={item.pack || ''}
                                                        count={inventory[item.id] || 0}
                                                        language={language}
                                                        onUpdate={stableUpdateInventoryCount}
                                                        stamp={formatCountStampLines(invCountMeta[item.id])}
                                                        syncStatus={inventorySyncStatus[item.id]}
                                                        countLocked={!sheet.canSetCount}
                                                    />
                                                ))}
                                            </div>
                                            {/* Add-an-item row (Andrew 2026-07-30). Skipped for
                                                the "no location" bucket — adding there would
                                                create exactly the un-located item that bucket
                                                exists to flag. */}
                                            {!isUnassigned && !invEditMode && (() => {
                                                const txt = locWriteIn[loc] || '';
                                                const expanded = txt.trim().length > 0;
                                                // Default the category to whatever this location
                                                // already holds most of, so the common case is
                                                // type-name → Add with nothing else to choose.
                                                const tally = new Map();
                                                for (const { catName } of rows) tally.set(catName, (tally.get(catName) || 0) + 1);
                                                let topCat = null, topN = 0;
                                                for (const [n, c] of tally) if (c > topN) { topCat = n; topN = c; }
                                                const foundIdx = customInventory.findIndex(c => c.name === topCat);
                                                const defaultCatIdx = foundIdx >= 0 ? foundIdx : 0;
                                                const catIdx = Number.isFinite(locWriteInCat[loc]) ? locWriteInCat[loc] : defaultCatIdx;
                                                return (
                                                    <div className="px-3 py-2 bg-gray-50 border-t border-gray-200 space-y-2">
                                                        <div className="flex items-center gap-2">
                                                            <input type="text"
                                                                value={txt}
                                                                onChange={e => setLocWriteIn(prev => ({ ...prev, [loc]: e.target.value }))}
                                                                onKeyDown={e => { if (e.key === 'Enter') quickAddItemAtLocation(loc, defaultCatIdx); }}
                                                                placeholder={language === 'es'
                                                                    ? `\u{270D}\u{FE0F} Agregar a ${locationLabel(loc, true)}...`
                                                                    : `\u{270D}\u{FE0F} Add item to ${locationLabel(loc, false)}...`}
                                                                className="flex-1 px-2 py-1.5 border border-gray-200 rounded-lg text-base sm:text-sm bg-white focus:outline-none focus:border-mint-500" />
                                                            {expanded && (
                                                                <button onClick={() => quickAddItemAtLocation(loc, defaultCatIdx)}
                                                                    disabled={invAddingKey === `loc:${loc}` || !sheet.canBulk}
                                                                    className="px-3 py-1.5 bg-mint-600 text-white rounded-lg text-xs font-bold hover:bg-mint-700 active:scale-95 transition disabled:opacity-50">
                                                                    {invAddingKey === `loc:${loc}` ? (language === 'es' ? 'Agregando…' : 'Adding…') : (language === 'es' ? 'Agregar' : 'Add')}
                                                                </button>
                                                            )}
                                                        </div>
                                                        {expanded && (
                                                            <div className="flex flex-wrap items-center gap-2 text-xs">
                                                                <label className="flex items-center gap-1.5">
                                                                    <span className="text-gray-500 font-bold">📂 {language === 'es' ? 'Categoría' : 'Category'}:</span>
                                                                    <select
                                                                        value={catIdx}
                                                                        onChange={e => setLocWriteInCat(prev => ({ ...prev, [loc]: Number(e.target.value) }))}
                                                                        className="px-2 py-1 border border-gray-200 rounded-md bg-white text-xs focus:outline-none focus:border-mint-500">
                                                                        {customInventory.map((c, i) => (
                                                                            <option key={i} value={i}>{language === 'es' ? (c.nameEs || c.name) : c.name}</option>
                                                                        ))}
                                                                    </select>
                                                                </label>
                                                                <span className="text-gray-400 italic">
                                                                    {language === 'es'
                                                                        ? 'Se queda en la lista permanentemente'
                                                                        : 'Stays on the list permanently'}
                                                                </span>
                                                            </div>
                                                        )}
                                                    </div>
                                                );
                                            })()}
                                            </>)}
                                        </div>
                                    );
                                })}
                                </div>);
                            })()}

                            {/* ── VENDOR VIEW ── */}
                            {invViewMode === "vendor" && vendorViewData && (() => {
                                // Grouping + sorting hoisted to the
                                // vendorViewData useMemo above the return
                                // (2026-07-22 perf) — the IIFE just reads it.
                                const { vendorGroups, vendorNames } = vendorViewData;
                                return vendorNames.map(vendor => {
                                    const vItems = vendorGroups[vendor];
                                    const vKey = "ven-" + vendor;
                                    const isCollapsed = collapsedCats[vKey] && !invSearch;
                                    const countedInV = vItems.filter(i => (inventory[i.id] || 0) > 0).length;
                                    return (
                                        <div key={vendor} className="bg-white rounded-xl border border-gray-200 overflow-hidden shadow-sm">
                                            <button onClick={() => toggleCatCollapse(vKey)}
                                                className="w-full p-3 bg-gradient-to-r from-blue-700 to-blue-600 flex justify-between items-center">
                                                <div className="flex items-center gap-2">
                                                    <span className="text-white text-sm font-bold">{vendor}</span>
                                                    <span className="bg-white/20 text-white text-xs px-2 py-0.5 rounded-full">{vItems.length}</span>
                                                </div>
                                                <div className="flex items-center gap-2">
                                                    {countedInV > 0 && <span className="bg-white text-blue-700 text-xs font-bold px-2 py-0.5 rounded-full">{countedInV} {"\u{2713}"}</span>}
                                                    <span className="text-white text-xs">{isCollapsed ? "\u{25B6}" : "\u{25BC}"}</span>
                                                </div>
                                            </button>
                                            {!isCollapsed && (
                                                <div className="divide-y divide-gray-100">
                                                    {vItems.map(item => {
                                                        const count = inventory[item.id] || 0;
                                                        // PERF (2026-08-25 audit): format the who/when stamp once
                                                        // per row, not twice (guard + display).
                                                        const stampLines = count > 0 ? formatCountStampLines(invCountMeta[item.id]) : null;
                                                        const isEditing = !!invEditingIdx && invEditingIdx.id === item.id;
                                                        return (
                                                            <div key={item.id} className={`${isEditing ? "" : "ddmau-inv-cv"} px-3 py-2 ${count > 0 ? "bg-green-50/50" : ""} ${isEditing ? "bg-blue-50 border-l-4 border-blue-500" : ""}`}>
                                                                {isEditing ? (
                                                                    <div className="space-y-2">
                                                                        <input type="text" value={invEditName} onChange={(e) => setInvEditName(e.target.value)}
                                                                            placeholder="Item name" className="w-full px-2 py-1.5 border-2 border-gray-300 rounded-lg text-sm focus:border-mint-700 focus:outline-none" />
                                                                        <input type="text" value={invEditNameEs} onChange={(e) => setInvEditNameEs(e.target.value)}
                                                                            placeholder="Nombre en español" className="w-full px-2 py-1.5 border-2 border-gray-300 rounded-lg text-sm focus:border-mint-700 focus:outline-none" />
                                                                        <div className="flex gap-2">
                                                                            <input type="text" value={invEditSupplier} onChange={(e) => setInvEditSupplier(e.target.value)}
                                                                                placeholder={language === "es" ? "Proveedor" : "Vendor"} className="flex-1 px-2 py-1.5 border-2 border-gray-300 rounded-lg text-sm focus:border-mint-700 focus:outline-none" />
                                                                            <input type="text" value={invEditOrderDay} onChange={(e) => setInvEditOrderDay(e.target.value)}
                                                                                placeholder={language === "es" ? "Día" : "Order day"} className="w-24 px-2 py-1.5 border-2 border-gray-300 rounded-lg text-sm focus:border-mint-700 focus:outline-none" />
                                                                        </div>
                                                                        <div className="flex gap-2">
                                                                            <button onClick={() => saveInvEdit()} className="flex-1 bg-green-600 text-white py-1.5 rounded-lg text-sm font-bold hover:bg-green-700">{language === "es" ? "Guardar" : "Save"}</button>
                                                                            <button onClick={closeInvEdit} className="flex-1 bg-gray-400 text-white py-1.5 rounded-lg text-sm font-bold hover:bg-gray-500">{language === "es" ? "Cancelar" : "Cancel"}</button>
                                                                        </div>
                                                                    </div>
                                                                ) : (
                                                                <div className="flex items-center justify-between">
                                                                    <div className="flex-1 min-w-0 pr-2">
                                                                        <p className={`text-sm font-semibold ${count > 0 ? "text-green-800" : "text-gray-800"} truncate`}>
                                                                            {language === "es" && item.nameEs ? item.nameEs : item.name}
                                                                        </p>
                                                                        <div className="flex items-center gap-2 mt-0.5">
                                                                            {language === "es" && item.nameEs && <span className="text-xs text-gray-400 italic truncate">{item.name}</span>}
                                                                            {language !== "es" && item.nameEs && <span className="text-xs text-gray-400 italic truncate">{item.nameEs}</span>}
                                                                        </div>
                                                                        <div className="flex items-center gap-1.5 mt-0.5 flex-wrap">
                                                                            <span className="text-xs text-blue-600 font-medium">{language === "es" ? item.catNameEs : item.catName}</span>
                                                                            {(() => {
                                                                                const opts = nonScrapedVendorOptions(item.vendorOptions);
                                                                                if (opts.length > 1) {
                                                                                    return (
                                                                                        <select
                                                                                            value={item.preferredVendor || item.vendor || ""}
                                                                                            onChange={(e) => changePreferredVendor(item.catIdx, item.itemIdx, e.target.value)}
                                                                                            className="text-xs bg-amber-50 border border-amber-300 rounded px-1 py-0.5 text-amber-800 font-medium focus:outline-none focus:border-amber-500 cursor-pointer"
                                                                                            title={language === "es" ? "Proveedor preferido" : "Preferred vendor"}>
                                                                                            {opts.map(vo => (
                                                                                                <option key={vo.vendor} value={vo.vendor}>
                                                                                                    {getVendorOptionLabel(vo, item.id)}
                                                                                                </option>
                                                                                            ))}
                                                                                        </select>
                                                                                    );
                                                                                }
                                                                                if (item.preferredVendor || item.vendor) {
                                                                                    return <span className="text-xs text-gray-500">{item.preferredVendor || item.vendor}</span>;
                                                                                }
                                                                                return null;
                                                                            })()}
                                                                            {renderLivePriceBadge(item.id, item)}
                                                                            {item.pack && <span className="text-xs text-gray-400">| {item.pack}</span>}
                                                                            {item.price != null && <span className="text-xs text-gray-400">| ${typeof item.price === 'number' ? item.price.toFixed(2) : item.price}</span>}
                                                                            <button onClick={() => openInvEdit(item, item.catIdx, item.itemIdx)} className="text-xs px-1.5 py-0.5 rounded bg-blue-50 text-blue-600 font-medium hover:bg-blue-100 transition">{"\u{270F}\u{FE0F}"} Edit</button>
                                                                        </div>
                                                                    </div>
                                                                    {/* Column so the who/when stamp sits under −/count/+ */}
                                                                    <div className="flex flex-col items-end gap-1 flex-shrink-0">
                                                                        <div className="flex items-center gap-1">
                                                                            <button onClick={() => updateInventoryCount(item.id, Math.max(0, count - 1), -1)} disabled={!sheet.canSetCount}
                                                                                className={`w-9 h-9 rounded-lg font-bold text-lg flex items-center justify-center transition disabled:opacity-40 disabled:cursor-not-allowed ${count > 0 ? "bg-red-100 text-red-700 hover:bg-red-200" : "bg-gray-100 text-gray-400"}`}>{"\u{2212}"}</button>
                                                                            <span className={`w-10 text-center font-bold text-lg ${count > 0 ? "text-green-700" : "text-gray-300"}`}>{count}</span>
                                                                            <button onClick={() => updateInventoryCount(item.id, count + 1, +1)}
                                                                                className="w-9 h-9 rounded-lg bg-green-100 text-green-700 font-bold text-lg flex items-center justify-center hover:bg-green-200 active:scale-95 transition">+</button>
                                                                        </div>
                                                                        <InventorySyncBadge status={inventorySyncStatus[item.id]} language={language} size={10} />
                                                                        {stampLines && (
                                                                            <p className="text-[10px] text-mint-700 leading-tight text-right whitespace-pre-line">
                                                                                {"\u{2713}"} {stampLines}
                                                                            </p>
                                                                        )}
                                                                    </div>
                                                                </div>
                                                                )}
                                                            </div>
                                                        );
                                                    })}
                                                </div>
                                            )}
                                        </div>
                                    );
                                });
                            })()}

                            {/* ── SPLIT VIEW ── */}
                            {invViewMode === "split" && (() => {
                                const SPLIT_LISTS = [
                                    { name: "Lorena", nameEs: "Lorena", emoji: "\u{2744}\u{FE0F}", color: "from-cyan-700 to-cyan-600", label: language === "es" ? "Congelador y Refrigerador" : "Freezer & Cooler", categories: ["Proteins", "Produce", "Dairy & Eggs", "Frozen"] },
                                    { name: "Yuly", nameEs: "Yuly", emoji: "\u{1F4E6}", color: "from-amber-600 to-amber-500", label: language === "es" ? "Seco, Papel y Salsas" : "Dry, Paper & Sauces", categories: ["Sauces & Seasonings", "Rice & Noodles", "Oils & Cooking", "Paper & Supplies", "Cleaning"] },
                                    { name: "Brandon", nameEs: "Brandon", emoji: "\u{1F964}", color: "from-green-700 to-green-600", label: language === "es" ? "Bebidas" : "Beverages", categories: ["Beverages"] }
                                ];
                                const searchLower = invSearchDeferred.toLowerCase().trim();

                                // Build item assignments: default by category, then apply overrides
                                const getPersonForItem = (item, defaultPerson) => {
                                    if (splitOverrides[item.id]) return splitOverrides[item.id];
                                    return defaultPerson;
                                };

                                // Collect all items per person (including moved items from other people)
                                const personItems = {};
                                SPLIT_LISTS.forEach(p => { personItems[p.name] = []; });

                                customInventory.forEach((cat, cIdx) => {
                                    // Find the default person for this category
                                    const defaultPerson = SPLIT_LISTS.find(p => p.categories.includes(cat.name));
                                    if (!defaultPerson) return;
                                    cat.items.forEach((item, iIdx) => {
                                        const assignedTo = getPersonForItem(item, defaultPerson.name);
                                        if (personItems[assignedTo]) {
                                            personItems[assignedTo].push({ ...item, catName: cat.name, catNameEs: cat.nameEs, catIdx: cIdx, itemIdx: iIdx });
                                        } else {
                                            // If override points to non-existent person, keep with default
                                            personItems[defaultPerson.name].push({ ...item, catName: cat.name, catNameEs: cat.nameEs, catIdx: cIdx, itemIdx: iIdx });
                                        }
                                    });
                                });

                                return SPLIT_LISTS.map((person, pIdx) => {
                                    const allItems = personItems[person.name] || [];
                                    // Group items by category for display
                                    const catGroups = {};
                                    allItems.forEach(item => {
                                        const key = item.catName;
                                        if (!catGroups[key]) catGroups[key] = { name: item.catName, nameEs: item.catNameEs, items: [] };
                                        catGroups[key].items.push(item);
                                    });
                                    const catList = Object.values(catGroups);

                                    let totalCounted = 0;
                                    let totalItems = allItems.length;
                                    allItems.forEach(item => { if ((inventory[item.id] || 0) > 0) totalCounted++; });

                                    // Include write-ins in total
                                    const writeIns = splitWriteIns[person.name] || [];
                                    totalItems += writeIns.length;
                                    writeIns.forEach(wi => { if (wi.count > 0) totalCounted++; });

                                    const pKey = "split-" + pIdx;
                                    const isCollapsed = collapsedCats[pKey] && !searchLower;
                                    return (
                                        <div key={pIdx} className="bg-white rounded-xl border-2 border-gray-200 overflow-hidden shadow-sm">
                                            <button onClick={() => toggleCatCollapse(pKey)}
                                                className={`w-full p-3 bg-gradient-to-r ${person.color} flex justify-between items-center`}>
                                                <div className="flex items-center gap-2">
                                                    <span className="text-lg">{person.emoji}</span>
                                                    <div className="text-left">
                                                        <span className="text-white font-bold text-base">{person.name}</span>
                                                        <span className="text-white/70 text-xs ml-2">{person.label}</span>
                                                    </div>
                                                </div>
                                                <div className="flex items-center gap-2">
                                                    {totalCounted > 0 && <span className="bg-white text-gray-700 text-xs font-bold px-2 py-0.5 rounded-full">{totalCounted}/{totalItems}</span>}
                                                    <span className="text-white text-xs">{isCollapsed ? "\u{25B6}" : "\u{25BC}"}</span>
                                                </div>
                                            </button>
                                            {!isCollapsed && (<>
                                                {catList.map((category, catIdx) => {
                                                    let filteredItems = searchLower
                                                        ? category.items.filter(item => itemMatchesSearchAi(item, searchLower))
                                                        : category.items;
                                                    if (invShowOnlyCounted) filteredItems = filteredItems.filter(item => invKeepIds.has(item.id) || (inventory[item.id] || 0) > 0);
                                                    if (invPersonFilterDeferred) filteredItems = filteredItems.filter(item => invKeepIds.has(item.id) || invPersonMatches(item.id));
                                                    if (invShowOnlyLow) {
                                                        filteredItems = filteredItems.filter(item => {
                                                            if (invKeepIds.has(item.id)) return true;
                                                            const min = Number(item?.min);
                                                            if (!Number.isFinite(min) || min <= 0) return false;
                                                            const c = Number(inventory[item.id] || 0);
                                                            return c > 0 && c <= min;
                                                        });
                                                    }
                                                    if (filteredItems.length === 0) return null;
                                                    const countedInCat = category.items.filter(i => (inventory[i.id] || 0) > 0).length;
                                                    return (
                                                        <div key={catIdx}>
                                                            <div className="px-3 py-1.5 bg-gray-50 border-y border-gray-100 flex justify-between items-center">
                                                                <span className="text-xs font-bold text-gray-500 uppercase">{language === "es" ? category.nameEs : category.name}</span>
                                                                {countedInCat > 0 && <span className="text-xs text-mint-700 font-bold">{countedInCat} {"\u{2713}"}</span>}
                                                            </div>
                                                            <div className="divide-y divide-gray-200">
                                                                {filteredItems.map((item) => {
                                                                    const count = inventory[item.id] || 0;
                                                                    const isMoving = splitMovingItem && splitMovingItem.itemId === item.id;
                                                                    const wasMoved = !!splitOverrides[item.id];
                                                                    const isEditing = !!invEditingIdx && invEditingIdx.id === item.id;
                                                                    return (
                                                                        <div key={item.id} className={`${isEditing ? "" : "ddmau-inv-cv"} px-3 py-2 ${count > 0 ? "bg-green-50/50" : ""} ${isEditing ? "bg-blue-50 border-l-4 border-blue-500" : ""}`}>
                                                                            {isEditing ? (
                                                                                <div className="space-y-2">
                                                                                    <input type="text" value={invEditName} onChange={(e) => setInvEditName(e.target.value)}
                                                                                        placeholder="Item name" className="w-full px-2 py-1.5 border-2 border-gray-300 rounded-lg text-sm focus:border-mint-700 focus:outline-none" />
                                                                                    <input type="text" value={invEditNameEs} onChange={(e) => setInvEditNameEs(e.target.value)}
                                                                                        placeholder="Nombre en español" className="w-full px-2 py-1.5 border-2 border-gray-300 rounded-lg text-sm focus:border-mint-700 focus:outline-none" />
                                                                                    <div className="flex gap-2">
                                                                                        <input type="text" value={invEditSupplier} onChange={(e) => setInvEditSupplier(e.target.value)}
                                                                                            placeholder={language === "es" ? "Proveedor" : "Vendor"} className="flex-1 px-2 py-1.5 border-2 border-gray-300 rounded-lg text-sm focus:border-mint-700 focus:outline-none" />
                                                                                        <input type="text" value={invEditOrderDay} onChange={(e) => setInvEditOrderDay(e.target.value)}
                                                                                            placeholder={language === "es" ? "Día" : "Order day"} className="w-24 px-2 py-1.5 border-2 border-gray-300 rounded-lg text-sm focus:border-mint-700 focus:outline-none" />
                                                                                    </div>
                                                                                    <div className="flex gap-2">
                                                                                        <button onClick={() => saveInvEdit()} className="flex-1 bg-green-600 text-white py-1.5 rounded-lg text-sm font-bold hover:bg-green-700">{language === "es" ? "Guardar" : "Save"}</button>
                                                                                        <button onClick={closeInvEdit} className="flex-1 bg-gray-400 text-white py-1.5 rounded-lg text-sm font-bold hover:bg-gray-500">{language === "es" ? "Cancelar" : "Cancel"}</button>
                                                                                    </div>
                                                                                </div>
                                                                            ) : (
                                                                            <div className="flex items-center justify-between">
                                                                                <div className="flex-1 min-w-0 pr-2">
                                                                                    <div className="flex items-center gap-1">
                                                                                        <p className={`text-sm font-semibold ${count > 0 ? "text-green-800" : "text-gray-800"} truncate`}>
                                                                                            {language === "es" && item.nameEs ? item.nameEs : item.name}
                                                                                        </p>
                                                                                        {wasMoved && <span className="text-xs bg-purple-100 text-purple-600 px-1 rounded">{"\u{21C4}"}</span>}
                                                                                    </div>
                                                                                    <div className="flex items-center gap-1.5 mt-0.5 flex-wrap">
                                                                                        {(() => {
                                                                                            const opts = nonScrapedVendorOptions(item.vendorOptions);
                                                                                            if (opts.length > 1) {
                                                                                                return (
                                                                                                    <select
                                                                                                        value={item.preferredVendor || item.vendor || ""}
                                                                                                        onChange={(e) => changePreferredVendor(item.catIdx, item.itemIdx, e.target.value)}
                                                                                                        className="text-xs bg-amber-50 border border-amber-300 rounded px-1 py-0.5 text-amber-800 font-medium focus:outline-none focus:border-amber-500 cursor-pointer"
                                                                                                        title={language === "es" ? "Proveedor preferido" : "Preferred vendor"}>
                                                                                                        {opts.map(vo => (
                                                                                                            <option key={vo.vendor} value={vo.vendor}>
                                                                                                                {getVendorOptionLabel(vo, item.id)}
                                                                                                            </option>
                                                                                                        ))}
                                                                                                    </select>
                                                                                                );
                                                                                            }
                                                                                            if (item.preferredVendor || item.vendor) {
                                                                                                return <span className="text-xs text-blue-600 font-medium">{item.preferredVendor || item.vendor}</span>;
                                                                                            }
                                                                                            return null;
                                                                                        })()}
                                                                                        {renderLivePriceBadge(item.id, item)}
                                                                                        {item.pack && <span className="text-xs text-gray-400">| {item.pack}</span>}
                                                                                        {item.price != null && <span className="text-xs text-gray-400">| ${typeof item.price === 'number' ? item.price.toFixed(2) : item.price}</span>}
                                                                                        <button onClick={() => setSplitMovingItem(isMoving ? null : { itemId: item.id, fromPerson: person.name })}
                                                                                            className={`text-xs px-1.5 py-0.5 rounded font-medium transition ${isMoving ? "bg-purple-600 text-white" : "bg-gray-100 text-gray-500 hover:bg-gray-200"}`}>
                                                                                            {isMoving ? "\u{2715}" : "\u{21C4}"} {language === "es" ? "Mover" : "Move"}
                                                                                        </button>
                                                                                        <button onClick={() => openInvEdit(item, item.catIdx, item.itemIdx)} className="text-xs px-1.5 py-0.5 rounded bg-blue-50 text-blue-600 font-medium hover:bg-blue-100 transition">{"\u{270F}\u{FE0F}"} Edit</button>
                                                                                    </div>
                                                                                    {isMoving && (
                                                                                        <div className="flex gap-1 mt-1">
                                                                                            {SPLIT_LISTS.filter(p => p.name !== person.name).map(p => (
                                                                                                <button key={p.name} onClick={() => moveSplitItem(item.id, p.name)}
                                                                                                    className="text-xs px-2 py-1 bg-purple-100 text-purple-700 rounded-lg font-bold hover:bg-purple-200 active:scale-95 transition">
                                                                                                    {p.emoji} {p.name}
                                                                                                </button>
                                                                                            ))}
                                                                                            {wasMoved && (
                                                                                                <button onClick={() => { setSplitOverrides(prev => { const updated = { ...prev }; delete updated[item.id]; return updated; }); saveSplitField('overrides', item.id, deleteField()); setSplitMovingItem(null); }}
                                                                                                    className="text-xs px-2 py-1 bg-gray-100 text-gray-600 rounded-lg font-bold hover:bg-gray-200 active:scale-95 transition">
                                                                                                    {"\u{21A9}"} {language === "es" ? "Original" : "Reset"}
                                                                                                </button>
                                                                                            )}
                                                                                        </div>
                                                                                    )}
                                                                                </div>
                                                                                <div className="flex flex-col items-end gap-1 flex-shrink-0">
                                                                                <div className="flex items-center gap-1">
                                                                                    <button onClick={() => updateInventoryCount(item.id, Math.max(0, count - 1), -1)} disabled={!sheet.canSetCount}
                                                                                        className={`w-9 h-9 rounded-lg font-bold text-lg flex items-center justify-center transition disabled:opacity-40 disabled:cursor-not-allowed ${count > 0 ? "bg-red-100 text-red-700 hover:bg-red-200" : "bg-gray-100 text-gray-400"}`}>{"\u{2212}"}</button>
                                                                                    <span className={`w-10 text-center font-bold text-lg ${count > 0 ? "text-green-700" : "text-gray-300"}`}>{count}</span>
                                                                                    <button onClick={() => updateInventoryCount(item.id, count + 1, +1)}
                                                                                        className="w-9 h-9 rounded-lg bg-green-100 text-green-700 font-bold text-lg flex items-center justify-center hover:bg-green-200 active:scale-95 transition">+</button>
                                                                                </div>
                                                                                {/* Save state (2026-09-09) — this view had none, so a
                                                                                    failed or conflicted save was invisible here. */}
                                                                                <InventorySyncBadge status={inventorySyncStatus[item.id]} language={language} size={10} />
                                                                                </div>
                                                                            </div>
                                                                            )}
                                                                        </div>
                                                                    );
                                                                })}
                                                            </div>
                                                        </div>
                                                    );
                                                })}
                                                {/* Write-in items for this person */}
                                                {writeIns.length > 0 && (
                                                    <div>
                                                        <div className="px-3 py-1.5 bg-yellow-50 border-y border-yellow-200 flex justify-between items-center">
                                                            <span className="text-xs font-bold text-yellow-700 uppercase">{"\u{270D}\u{FE0F}"} {language === "es" ? "Artículos Escritos" : "Write-In Items"}</span>
                                                        </div>
                                                        <div className="divide-y divide-gray-100">
                                                            {writeIns.map(wi => (
                                                                <div key={wi.id} className={`px-3 py-2 ${wi.count > 0 ? "bg-yellow-50/50" : ""}`}>
                                                                    <div className="flex items-center justify-between">
                                                                        <div className="flex-1 min-w-0 pr-2">
                                                                            <p className={`text-sm font-semibold ${wi.count > 0 ? "text-yellow-800" : "text-gray-800"}`}>{wi.name}</p>
                                                                        </div>
                                                                        <div className="flex items-center gap-1 flex-shrink-0">
                                                                            <button onClick={() => updateSplitWriteInCount(person.name, wi.id, Math.max(0, wi.count - 1))} disabled={splitLocked}
                                                                                className={`w-9 h-9 rounded-lg font-bold text-lg flex items-center justify-center transition disabled:opacity-40 disabled:cursor-not-allowed ${wi.count > 0 ? "bg-red-100 text-red-700 hover:bg-red-200" : "bg-gray-100 text-gray-400"}`}>{"\u{2212}"}</button>
                                                                            <span className={`w-10 text-center font-bold text-lg ${wi.count > 0 ? "text-yellow-700" : "text-gray-300"}`}>{wi.count}</span>
                                                                            <button onClick={() => updateSplitWriteInCount(person.name, wi.id, wi.count + 1)} disabled={splitLocked}
                                                                                className="w-9 h-9 rounded-lg bg-green-100 text-green-700 font-bold text-lg flex items-center justify-center hover:bg-green-200 active:scale-95 transition disabled:opacity-40 disabled:cursor-not-allowed">+</button>
                                                                            <button onClick={() => removeSplitWriteIn(person.name, wi.id)} disabled={splitLocked}
                                                                                className="w-7 h-7 rounded-lg bg-red-50 text-red-400 font-bold text-sm flex items-center justify-center hover:bg-red-100 ml-1 disabled:opacity-40 disabled:cursor-not-allowed">{"\u{2715}"}</button>
                                                                        </div>
                                                                    </div>
                                                                </div>
                                                            ))}
                                                        </div>
                                                    </div>
                                                )}
                                                {/* Write-in input */}
                                                <div className="px-3 py-2 bg-gray-50 border-t border-gray-200">
                                                    <div className="flex items-center gap-2">
                                                        <input type="text" disabled={splitLocked}
                                                            value={splitWriteInValues[person.name] || ""}
                                                            onChange={e => setSplitWriteInValues(prev => ({ ...prev, [person.name]: e.target.value }))}
                                                            onKeyDown={e => { if (e.key === "Enter") addSplitWriteIn(person.name); }}
                                                            placeholder={splitLocked
                                                                ? (language === "es" ? "Cargando. Todavía no se puede escribir." : "Loading. Can't write in yet.")
                                                                : (language === "es" ? `\u{270D}\u{FE0F} Escribir para ${person.name}...` : `\u{270D}\u{FE0F} Write in for ${person.name}...`)}
                                                            className="flex-1 px-2 py-1.5 border border-gray-200 rounded-lg text-sm bg-white focus:outline-none focus:border-mint-500 disabled:opacity-50 disabled:cursor-not-allowed" />
                                                        {(splitWriteInValues[person.name] || "").trim() && (
                                                            <button onClick={() => addSplitWriteIn(person.name)} disabled={splitLocked}
                                                                className="px-3 py-1.5 bg-mint-600 text-white rounded-lg text-xs font-bold hover:bg-mint-700 active:scale-95 transition disabled:opacity-40 disabled:cursor-not-allowed">
                                                                {language === "es" ? "Agregar" : "Add"}
                                                            </button>
                                                        )}
                                                    </div>
                                                </div>
                                            </>)}
                                        </div>
                                    );
                                });
                            })()}

                            {/* ── PRICING VIEW ── */}
                            {invViewMode === "pricing" && (
                                <PricingWorkspace
                                    language={language}
                                    isAdmin={currentIsAdmin}
                                    storeLocation={storeLocation}
                                    staffName={staffName}
                                    masterCategories={customInventory}
                                    itemPrices={itemPrices}
                                    onOpenImport={() => setShowCsvImport(true)}
                                />
                            )}

                            {/* ── SAVE & RESET ──
                                Moved off `sticky bottom-20` per Andrew (2026-05-12):
                                the sticky button was covering inventory items as
                                you scrolled, which was annoying mid-count. Now
                                it sits in-flow below the list — scroll to the
                                bottom to save. Still distinct visually (large
                                mint button, rounded). */}
                            {!invEditMode && invViewMode !== "pricing" && (
                                <div className="mt-6 pt-3">
                                    {showSaveConfirm ? (
                                        <div className="bg-white border-2 border-mint-700 rounded-xl p-4 shadow-xl">
                                            <p className="text-center text-lg font-bold text-gray-800 mb-4">
                                                {language === "es" ? "\u{00BF}Ya REVISASTE?" : "Did you LOOK?"}
                                            </p>
                                            <div className="flex gap-3">
                                                <button onClick={saveAndResetInventory} disabled={inventorySaving || !sheet.canBulk}
                                                    className="flex-1 py-3 rounded-xl font-bold text-lg bg-mint-700 text-white hover:bg-mint-800 active:scale-95 transition disabled:opacity-50 disabled:cursor-not-allowed">
                                                    {inventorySaving ? (language === "es" ? "Guardando..." : "Saving...") : (language === "es" ? "\u{2705} S\u{00ED}" : "\u{2705} Yes")}
                                                </button>
                                                <button onClick={() => setShowSaveConfirm(false)} disabled={inventorySaving}
                                                    className="flex-1 py-3 rounded-xl font-bold text-lg bg-gray-200 text-gray-700 hover:bg-gray-300 transition">
                                                    {language === "es" ? "Cancelar" : "Cancel"}
                                                </button>
                                            </div>
                                        </div>
                                    ) : (
                                        <button onClick={() => setShowSaveConfirm(true)} disabled={!sheet.canBulk}
                                            className="w-full py-4 rounded-xl font-bold text-lg shadow-lg bg-mint-700 text-white hover:bg-mint-800 active:scale-95 transition disabled:opacity-50 disabled:cursor-not-allowed">
                                            {language === "es" ? "\u{1F4BE} Guardar y Reiniciar Conteos" : "\u{1F4BE} Save & Reset Counts"}
                                        </button>
                                    )}
                                </div>
                            )}

                            {/* ── INVENTORY CHANGE AUDIT ──
                                Every +/- count change is recorded with who/when.
                                Use case Andrew flagged 2026-05-12: with many
                                hands on inventory, individual tweaks were hard
                                to reconstruct ("why weren't eggs ordered when
                                someone said it was on the list?"). This panel
                                shows the last 50 changes for this location.
                                Append-only at the rules level (see firestore.rules). */}
                            {!invEditMode && invViewMode !== "pricing" && (
                                <div className="mt-4">
                                    <button onClick={() => setShowInventoryAudits(!showInventoryAudits)}
                                        className="w-full flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-blue-50 border border-blue-200 hover:bg-blue-100 transition">
                                        <span className="flex items-center gap-2 text-sm font-bold text-blue-800">
                                            📜 {language === "es" ? "Cambios recientes" : "Recent changes"}
                                            {showInventoryAudits && <span className="text-xs font-bold text-blue-600">({inventoryAudits.length})</span>}
                                        </span>
                                        <span className="text-blue-700 text-xs">{showInventoryAudits ? "▼" : "▶"}</span>
                                    </button>
                                    {showInventoryAudits && (
                                        <div className="mt-2 bg-white border border-blue-200 rounded-xl overflow-hidden max-h-96 overflow-y-auto">
                                            {inventoryAudits.length === 0 ? (
                                                <p className="text-center text-gray-400 text-xs py-6">
                                                    {language === "es" ? "Sin cambios todavía." : "No changes yet."}
                                                </p>
                                            ) : (
                                                <table className="w-full text-xs">
                                                    <thead className="bg-blue-50 sticky top-0">
                                                        <tr className="text-left text-[10px] uppercase font-bold text-blue-900">
                                                            <th className="px-2 py-1.5">{language === "es" ? "Cuándo" : "When"}</th>
                                                            <th className="px-2 py-1.5">{language === "es" ? "Artículo" : "Item"}</th>
                                                            <th className="px-2 py-1.5 text-right">{language === "es" ? "Cambio" : "Change"}</th>
                                                            <th className="px-2 py-1.5">{language === "es" ? "Por" : "By"}</th>
                                                        </tr>
                                                    </thead>
                                                    <tbody>
                                                        {inventoryAudits.map(a => {
                                                            const at = a.at && typeof a.at.toDate === 'function' ? a.at.toDate() : null;
                                                            const whenStr = at
                                                                ? `${at.toLocaleDateString()} ${at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`
                                                                : (a.atLocal || '—');
                                                            const deltaSign = a.delta > 0 ? '+' : '';
                                                            const deltaCls = a.delta > 0 ? 'text-green-700 font-bold'
                                                                : a.delta < 0 ? 'text-red-700 font-bold'
                                                                : 'text-gray-500';
                                                            return (
                                                                <tr key={a.id} className="border-t border-blue-50 hover:bg-blue-50/50">
                                                                    <td className="px-2 py-1.5 text-gray-600 whitespace-nowrap">{whenStr}</td>
                                                                    <td className="px-2 py-1.5 text-gray-800 font-semibold">{a.itemName || a.itemId}</td>
                                                                    <td className={"px-2 py-1.5 text-right tabular-nums " + deltaCls}>
                                                                        {a.kind === 'add'
                                                                            ? (language === 'es' ? 'Nuevo' : 'New')
                                                                            : <>{a.previous} → {a.next} ({deltaSign}{a.delta})</>}
                                                                    </td>
                                                                    <td className="px-2 py-1.5 text-gray-700">{a.byStaff || '—'}</td>
                                                                </tr>
                                                            );
                                                        })}
                                                    </tbody>
                                                </table>
                                            )}
                                        </div>
                                    )}
                                </div>
                            )}

                            {/* ── VENDOR CHANGE LOG ── */}
                            {vendorChangeLog.length > 0 && (
                                <div className="mt-4">
                                    <button onClick={() => setShowVendorLog(!showVendorLog)}
                                        className="flex items-center gap-2 text-sm font-bold text-amber-700 hover:text-amber-800">
                                        <span>{"\u{1F4DD}"}</span>
                                        <span>{language === "es" ? "Cambios de Proveedor" : "Vendor Changes"} ({vendorChangeLog.length})</span>
                                        <span className="text-xs">{showVendorLog ? "\u{25BC}" : "\u{25B6}"}</span>
                                    </button>
                                    {showVendorLog && (
                                        <div className="mt-2 bg-amber-50 border border-amber-200 rounded-xl overflow-hidden">
                                            {vendorChangeLog.slice(0, 20).map((entry, i) => (
                                                <div key={i} className="px-3 py-2 border-b border-amber-100 last:border-0">
                                                    <p className="text-xs font-semibold text-gray-800">{entry.itemName}</p>
                                                    <p className="text-xs text-gray-600">
                                                        <span className="text-red-500 line-through">{entry.from}</span>
                                                        <span className="mx-1">{"\u{2192}"}</span>
                                                        <span className="text-green-700 font-bold">{entry.to}</span>
                                                    </p>
                                                    <p className="text-xs text-gray-400">{entry.changedBy} {"\u{2014}"} {entry.dateStr}</p>
                                                </div>
                                            ))}
                                        </div>
                                    )}
                                </div>
                            )}

                            {/* ── SAVED LISTS ── collapsed by default; tap
                                the header to expand. Keeps the heavy
                                InventoryHistory chunk off the first paint
                                of the inventory page. */}
                            <div className="mt-6 pt-4 border-t-2 border-gray-200">
                                <button
                                    type="button"
                                    onClick={() => setShowSavedLists(v => !v)}
                                    aria-expanded={showSavedLists}
                                    className="w-full flex items-center justify-between gap-2 text-left -mx-1 px-1 py-1 rounded-lg hover:bg-gray-50 transition"
                                >
                                    <div className="flex-1 min-w-0">
                                        <h3 className="text-lg font-bold text-mint-700">
                                            {"\u{1F4E6}"} {language === "es" ? "Listas Guardadas" : "Saved Lists"}
                                        </h3>
                                        {!showSavedLists && (
                                            <p className="text-xs text-gray-500 mt-0.5">
                                                {language === "es"
                                                    ? "Toca para ver conteos anteriores."
                                                    : "Tap to see past counts."}
                                            </p>
                                        )}
                                    </div>
                                    <span className="text-gray-400 text-lg leading-none flex-shrink-0" aria-hidden="true">
                                        {showSavedLists ? "\u{25BE}" : "\u{25B8}"}
                                    </span>
                                </button>
                                {showSavedLists && (
                                    <>
                                        <p className="text-xs text-gray-500 mb-3 mt-1">{language === "es"
                                            ? "Revisa conteos anteriores, marca lo que ya se pidió."
                                            : "Review past counts, check off what's been ordered."}</p>
                                        <Suspense fallback={<div className="h-32 bg-white rounded-xl border border-dd-line animate-pulse" />}>
                                            <InventoryHistory language={language} customInventory={customInventory} storeLocation={storeLocation} />
                                        </Suspense>
                                    </>
                                )}
                            </div>

                            {/* ── FLOATING SEARCH DOCK ── (2026-09-23, Andrew: "move the
                                search bar at the very bottom of the screen and let it
                                float like the menu bar does"). position: sticky at the end
                                of the inventory column, so it rides just above the phone
                                menu bar (near the bottom edge on iPad/desktop), follows the
                                column's width, and settles into place at the end of the list
                                instead of covering the last rows. Same input, same AI toggle,
                                same handlers as the old top search row. Hidden on Pricing
                                (2026-09-23) — that view has its own search and ignores this one. */}
                            {!invEditMode && invViewMode !== "pricing" && (
                                <div className="ddmau-inv-searchdock sticky z-20">
                                    <div className="rounded-2xl bg-white/85 backdrop-blur-xl backdrop-saturate-150 ring-1 ring-black/10 shadow-[0_10px_30px_-12px_rgba(0,0,0,0.45)] p-1.5">
                                        {invSearch.trim() && invAiOn && (
                                            <div className="text-[11px] px-2 pb-1">
                                                {invAiLoading && <span className="text-purple-700 font-bold">✨ {language === "es" ? "pensando…" : "thinking…"}</span>}
                                                {!invAiLoading && invAiError && <span className="text-amber-700">⚠ {language === "es" ? "IA no disponible" : "AI unavailable"}</span>}
                                                {!invAiLoading && !invAiError && invAiIds && invAiIds.length > 0 && (
                                                    <span className="text-purple-700">✨ {language === "es" ? `IA añadió ${invAiIds.length}` : `AI added ${invAiIds.length}`}</span>
                                                )}
                                            </div>
                                        )}
                                        <div className="flex items-center gap-2">
                                    <div className="relative flex-1 min-w-[160px]">
                                        <input type="text" value={invSearch} onChange={e => setInvSearch(e.target.value)}
                                            placeholder={invAiOn
                                                ? (language === "es" ? "\u{1F50D} Buscar cualquier cosa (\"seco\", \"verde\", \"vegano\")" : "\u{1F50D} Search anything (\"dry\", \"green\", \"vegan\")")
                                                : (language === "es" ? "\u{1F50D} Buscar artículo..." : "\u{1F50D} Search items...")}
                                            className={`w-full px-4 py-2.5 border-2 border-gray-200 rounded-xl text-base sm:text-sm focus:outline-none focus:border-mint-700 bg-white ${invSearch ? "pr-12" : ""}`} />
                                        {invSearch && (
                                            <button type="button" onClick={() => { setInvSearch(""); setCollapsedCats(keepLocationFolds); }}
                                                className="absolute right-2 top-1/2 -translate-y-1/2 w-8 h-8 flex items-center justify-center rounded-full bg-gray-200 text-gray-600 active:bg-gray-300 text-base font-bold">{"\u{2715}"}</button>
                                        )}
                                    </div>
                                    {/* AI semantic search toggle — ON sends queries
                                        to the aiSearch Cloud Function in parallel
                                        with the local substring matcher. ~$0.001
                                        per call. Toggle OFF if AI is slow or
                                        unwanted; substring keeps working. */}
                                    <button onClick={() => setInvAiOn(v => !v)}
                                        title={invAiOn
                                            ? (language === "es" ? "Búsqueda IA activada — clic para apagar" : "AI search ON — click to use plain search")
                                            : (language === "es" ? "Búsqueda básica — clic para activar IA" : "Plain search — click to enable AI")}
                                        className={`flex-shrink-0 px-3 py-2.5 rounded-xl text-sm font-bold border-2 transition ${invAiOn
                                            ? 'bg-purple-600 text-white border-purple-700'
                                            : 'bg-white text-gray-600 border-gray-200 hover:bg-gray-50'}`}>
                                        ✨ {language === "es" ? "IA" : "AI"}
                                    </button>
                                        </div>
                                    </div>
                                </div>
                            )}
                        </div>
                    )}

                    {deferredActiveTab === "breaks" && (
                        <div className="space-y-4">
                            {/* Side toggle — FOH vs. BOH break planning.
                                Each side has its own stations, plan doc,
                                and staff candidate pool. Defaults to BOH
                                (pre-2026-05-25 behavior). */}
                            <div className="flex gap-1 bg-gray-100 rounded-xl p-1">
                                <button
                                    onClick={() => setBreakSide('BOH')}
                                    className={`flex-1 py-2 rounded-lg text-sm font-bold transition ${breakSide === 'BOH'
                                        ? 'bg-orange-500 text-white shadow-sm'
                                        : 'text-gray-600 hover:bg-white'}`}>
                                    🍳 {language === 'es' ? 'Cocina (BOH)' : 'Kitchen (BOH)'}
                                </button>
                                <button
                                    onClick={() => setBreakSide('FOH')}
                                    className={`flex-1 py-2 rounded-lg text-sm font-bold transition ${breakSide === 'FOH'
                                        ? 'bg-dd-green text-white shadow-sm'
                                        : 'text-gray-600 hover:bg-white'}`}>
                                    🤝 {language === 'es' ? 'Frente (FOH)' : 'Front (FOH)'}
                                </button>
                            </div>

                            {/* Date picker */}
                            <div className="flex items-center gap-2">
                                <button onClick={() => setBreakDate(addDaysKey(breakDate, -1))}
                                    className="w-9 h-9 rounded-lg bg-gray-200 text-gray-600 font-bold text-lg flex items-center justify-center hover:bg-gray-300">{"\u{2190}"}</button>
                                <div className="flex-1 text-center">
                                    <input type="date" value={breakDate} onChange={e => setBreakDate(e.target.value)}
                                        className="bg-transparent text-center font-bold text-gray-800 border-none text-sm focus:outline-none" />
                                    <div className="text-xs text-gray-500">
                                        {(() => {
                                            const today = getTodayKey();
                                            if (breakDate === today) return language === "es" ? "\u{1F4C5} Hoy" : "\u{1F4C5} Today";
                                            if (breakDate === addDaysKey(today, 1)) return language === "es" ? "\u{1F4C5} Mañana" : "\u{1F4C5} Tomorrow";
                                            const d = new Date(breakDate + "T12:00:00");
                                            return d.toLocaleDateString(language === "es" ? "es-US" : "en-US", { weekday: "long" });
                                        })()}
                                    </div>
                                </div>
                                <button onClick={() => setBreakDate(addDaysKey(breakDate, 1))}
                                    className="w-9 h-9 rounded-lg bg-gray-200 text-gray-600 font-bold text-lg flex items-center justify-center hover:bg-gray-300">{"\u{2192}"}</button>
                                {breakDate !== getTodayKey() && (
                                    <button onClick={() => setBreakDate(getTodayKey())}
                                        className="text-xs font-bold text-mint-700 bg-mint-50 border border-mint-200 px-2 py-1 rounded-lg">
                                        {language === "es" ? "Hoy" : "Today"}
                                    </button>
                                )}
                            </div>

                            <div className="flex items-center justify-between">
                                <p className={`text-sm ${breakPlanSaved ? 'text-green-700 font-bold' : 'text-gray-600'}`}>
                                    {/* "Saved" shows in place of the subtitle (same line) — the
                                        old banner above the planner shifted every chip under a
                                        finger for 2 s after each tap. 2026-12-12 review. */}
                                    {breakPlanSaved
                                        ? (language === "es" ? "\u{2713} Guardado" : "\u{2713} Saved")
                                        : (language === "es" ? "Asigna estaciones y planifica los breaks" : "Assign stations & plan breaks")}
                                </p>
                                <div className="flex gap-2">
                                    <button onClick={() => setShowMatrix(!showMatrix)} className={`text-xs underline ${showMatrix ? "text-mint-700 font-bold" : "text-blue-500"}`}>
                                        {showMatrix ? (language === "es" ? "Ocultar matriz" : "Hide matrix") : (language === "es" ? "Matriz de habilidades" : "Skills matrix")}
                                    </button>
                                    <button onClick={clearBreakPlan} className="text-xs text-red-500 underline">
                                        {language === "es" ? "Borrar todo" : "Clear all"}
                                    </button>
                                </div>
                            </div>

                            {/* Copy from another day */}
                            {breakPlanLoaded && breakDate !== getTodayKey() && Object.keys(breakPlan.stations || {}).length === 0 && (
                                <button onClick={async () => {
                                    // Side-suffixed key (2026-05-25). For BOH, fall back to
                                    // the pre-side-split key if the new one is empty.
                                    let todayDocSnap = await getDoc(doc(db, "ops", "breakPlan_" + checklistLoc + "_" + breakSide + "_" + getTodayKey()));
                                    if (!todayDocSnap.exists() && breakSide === 'BOH') {
                                        todayDocSnap = await getDoc(doc(db, "ops", "breakPlan_" + checklistLoc + "_" + getTodayKey()));
                                    }
                                    if (todayDocSnap.exists() && todayDocSnap.data().plan) {
                                        const plan = todayDocSnap.data().plan;
                                        const times = todayDocSnap.data().waveTimes || DEFAULT_BREAK_WAVES.map(w => w.time);
                                        // Copy only into an EMPTY plan, checked against the
                                        // live doc in a transaction — a full overwrite used to
                                        // wipe a day whose plan just hadn't loaded yet.
                                        mutateBreakPlan((livePlan) => {
                                            const liveEmpty = Object.keys(livePlan?.stations || {}).length === 0 && Object.keys(livePlan?.waves || {}).length === 0;
                                            return liveEmpty ? { plan, times } : {};
                                        });
                                    } else {
                                        toast(language === "es" ? "No hay plan para hoy" : "No plan for today to copy");
                                    }
                                }}
                                    className="w-full py-2.5 rounded-xl font-bold text-sm bg-blue-50 text-blue-600 border-2 border-blue-200 hover:bg-blue-100 transition">
                                    {"\u{1F4CB}"} {language === "es" ? "Copiar plan de hoy" : "Copy today's plan"}
                                </button>
                            )}

                            {/* {"\u{2500}"}{"\u{2500}"} SKILLS MATRIX {"\u{2500}"}{"\u{2500}"} */}
                            {showMatrix && (
                                <div className="bg-white border-2 border-purple-200 rounded-xl overflow-hidden">
                                    <div className="bg-purple-600 text-white px-4 py-2.5">
                                        <h3 className="font-bold text-sm">{language === "es" ? "\u{1F9E0} Matriz de Habilidades" : "\u{1F9E0} Skills Matrix"}</h3>
                                        <p className="text-xs text-purple-200">{language === "es" ? "Marca qué estaciones puede trabajar cada persona" : "Check which stations each person can work"}</p>
                                        {skillsLocked && (
                                            <p role="status" data-testid="skills-loading" className="text-xs font-bold text-white mt-1">
                                                {language === "es" ? "Cargando la matriz. Todavía no se puede cambiar." : "Loading the matrix. It can't be changed yet."}
                                            </p>
                                        )}
                                    </div>
                                    <div className="overflow-x-auto">
                                        <table className="w-full text-xs">
                                            <thead>
                                                <tr className="bg-purple-50">
                                                    <th className="text-left px-3 py-2 font-bold text-gray-700 sticky left-0 bg-purple-50 z-10 min-w-[100px]">
                                                        {language === "es" ? "Nombre" : "Name"}
                                                    </th>
                                                    {SKILL_STATIONS.map(s => (
                                                        <th key={s.id} className="px-1 py-2 text-center font-bold text-gray-600 min-w-[40px]">
                                                            <div className="text-base">{s.emoji}</div>
                                                            <div className="text-[9px] leading-tight">{language === "es" ? (s.nameEs || s.nameEn) : s.nameEn}</div>
                                                        </th>
                                                    ))}
                                                </tr>
                                            </thead>
                                            <tbody>
                                                {breakStaff.map((staff, idx) => (
                                                    <tr key={staff.id} className={idx % 2 === 0 ? "bg-white" : "bg-gray-50"}>
                                                        <td className={`px-3 py-1.5 font-bold text-gray-800 sticky left-0 z-10 ${idx % 2 === 0 ? "bg-white" : "bg-gray-50"}`}>
                                                            {staff.name.split(" ")[0]}
                                                        </td>
                                                        {SKILL_STATIONS.map(s => {
                                                            const checked = !!skillsMatrix[staff.name + "_" + s.id];
                                                            return (
                                                                <td key={s.id} className="px-1 py-1.5 text-center">
                                                                    <button
                                                                        onClick={() => toggleSkill(staff.name, s.id)}
                                                                        disabled={skillsLocked}
                                                                        className={`w-7 h-7 rounded-md text-sm font-bold transition disabled:opacity-50 disabled:cursor-not-allowed ${
                                                                            checked
                                                                                ? "bg-mint-600 text-white"
                                                                                : "bg-gray-100 text-gray-300 hover:bg-gray-200"
                                                                        }`}
                                                                    >
                                                                        {checked ? "\u{2713}" : ""}
                                                                    </button>
                                                                </td>
                                                            );
                                                        })}
                                                    </tr>
                                                ))}
                                            </tbody>
                                        </table>
                                    </div>
                                    {/* Quick stats */}
                                    <div className="px-4 py-2 bg-purple-50 border-t border-purple-200 flex flex-wrap gap-3">
                                        {SKILL_STATIONS.map(s => {
                                            const count = breakStaff.filter(st => skillsMatrix[st.name + "_" + s.id]).length;
                                            return (
                                                <span key={s.id} className={`text-xs font-bold ${count === 0 ? "text-red-500" : count <= 2 ? "text-orange-500" : "text-gray-500"}`}>
                                                    {s.emoji} {count}
                                                </span>
                                            );
                                        })}
                                    </div>
                                </div>
                            )}

                            {/* {"\u{2500}"}{"\u{2500}"} STATION BOARD {"\u{2500}"}{"\u{2500}"} */}
                            <div className="bg-charcoal rounded-xl p-4">
                                <div className="flex items-center justify-between mb-3">
                                    <h3 className="text-white font-bold text-sm uppercase tracking-wider">
                                        {language === "es" ? "\u{1F4CB} Estaciones de Hoy" : "\u{1F4CB} Today's Stations"}
                                    </h3>
                                    {currentIsAdmin && (
                                        <button onClick={() => setEditingStations(!editingStations)}
                                            className={`text-xs px-2.5 py-1 rounded-full font-bold ${editingStations ? "bg-red-500 text-white" : "bg-white bg-opacity-20 text-white"}`}>
                                            {editingStations ? (language === "es" ? "\u{2715} Cerrar" : "\u{2715} Done") : (language === "es" ? "\u{270F}\u{FE0F} Editar" : "\u{270F}\u{FE0F} Edit")}
                                        </button>
                                    )}
                                </div>

                                {/* {"\u{2500}"}{"\u{2500}"} EDIT MODE {"\u{2500}"}{"\u{2500}"} */}
                                {editingStations && currentIsAdmin && (
                                    <div className="mb-3 space-y-2">
                                        {customStations.map((pos, idx) => (
                                            <div key={pos.id} className="bg-white bg-opacity-10 rounded-lg p-2 flex items-center gap-2">
                                                <div className="flex flex-col gap-0.5">
                                                    <button onClick={() => moveStation(pos.id, -1)} disabled={idx === 0}
                                                        className={`text-xs leading-none ${idx === 0 ? "text-gray-600" : "text-gray-300 hover:text-white"}`}>{"\u{25B2}"}</button>
                                                    <button onClick={() => moveStation(pos.id, 1)} disabled={idx === customStations.length - 1}
                                                        className={`text-xs leading-none ${idx === customStations.length - 1 ? "text-gray-600" : "text-gray-300 hover:text-white"}`}>{"\u{25BC}"}</button>
                                                </div>
                                                <input type="text" value={pos.emoji} onChange={e => updateStationEmoji(pos.id, e.target.value)}
                                                    className="w-10 text-center text-lg bg-white bg-opacity-10 rounded border border-gray-600 text-white" style={{padding: "2px"}} />
                                                <input type="text" value={pos.nameEn} onChange={e => renameStation(pos.id, e.target.value)}
                                                    onBlur={commitStationRename}
                                                    onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }}
                                                    className="flex-1 bg-white bg-opacity-10 rounded border border-gray-600 text-white text-xs px-2 py-1.5 font-bold" />
                                                <button onClick={() => removeStation(pos.id)}
                                                    className="text-red-400 hover:text-red-300 text-sm font-bold px-1">{"\u{2715}"}</button>
                                            </div>
                                        ))}
                                        {/* Add new station */}
                                        <div className="bg-white bg-opacity-5 rounded-lg p-2 flex items-center gap-2 border border-dashed border-gray-600">
                                            <input type="text" value={newStationEmoji} onChange={e => setNewStationEmoji(e.target.value)}
                                                className="w-10 text-center text-lg bg-white bg-opacity-10 rounded border border-gray-600 text-white" style={{padding: "2px"}}
                                                placeholder="\u{1F4CD}" />
                                            <input type="text" value={newStationName} onChange={e => setNewStationName(e.target.value)}
                                                className="flex-1 bg-white bg-opacity-10 rounded border border-gray-600 text-white text-xs px-2 py-1.5"
                                                placeholder={language === "es" ? "Nueva estación..." : "New station name..."}
                                                onKeyDown={e => { if (e.key === "Enter") addStation(); }} />
                                            <button onClick={addStation}
                                                className="bg-mint text-white text-xs font-bold px-3 py-1.5 rounded hover:opacity-90">+</button>
                                        </div>
                                        {/* Reset to defaults */}
                                        <button onClick={resetStationsToDefault}
                                            className="text-xs text-gray-400 hover:text-gray-200 underline mt-1">
                                            {language === "es" ? "Restaurar predeterminados" : "Reset to defaults"}
                                        </button>
                                    </div>
                                )}

                                {/* {"\u{2500}"}{"\u{2500}"} ASSIGNMENT GRID {"\u{2500}"}{"\u{2500}"} */}
                                <div className="grid grid-cols-2 gap-2">
                                    {ALL_POSITIONS.map(pos => {
                                        const person = breakPlan.stations?.[pos.id] || "";
                                        return (
                                            <div key={pos.id} className="bg-white rounded-lg p-2.5">
                                                <div className="flex items-center gap-1.5 mb-1.5">
                                                    <span className="text-lg">{pos.emoji}</span>
                                                    <span className="font-bold text-xs text-charcoal">{language === "es" ? pos.nameEs : pos.nameEn}</span>
                                                </div>
                                                <select
                                                    className="w-full border border-gray-200 rounded px-2 py-1.5 text-xs bg-gray-50"
                                                    value={person}
                                                    onChange={e => updateStationAssignment(pos.id, e.target.value)}
                                                >
                                                    <option value="">{"\u{2014}"}</option>
                                                    {(pos.id === "manager"
                                                        ? (staffList || []).filter(s => (
                                                            breakSide === 'FOH'
                                                                ? ["Manager", "Owner", "Shift Lead"].includes(s.role)
                                                                : ["Kitchen Manager", "Asst Kitchen Manager", "Manager", "Shift Lead"].includes(s.role)
                                                          ) && (s.location === checklistLoc || s.location === "both"))
                                                        : breakStaff
                                                      ).map(s => (
                                                        <option key={s.id} value={s.name}>{s.name}</option>
                                                    ))}
                                                </select>
                                            </div>
                                        );
                                    })}
                                </div>

                                {/* Who's working today summary */}
                                {(() => {
                                    const assigned = getAssignedStaff();
                                    if (assigned.length === 0) return null;
                                    return (
                                        <div className="mt-3 pt-3 border-t border-gray-600">
                                            <p className="text-xs text-gray-400 mb-1">{language === "es" ? "Trabajando hoy" : "Working today"}: <span className="text-white font-bold">{assigned.length}</span></p>
                                            <p className="text-xs text-gray-300">{assigned.map(n => n.split(" ")[0]).join(", ")}</p>
                                        </div>
                                    );
                                })()}
                            </div>

                            {/* {"\u{2500}"}{"\u{2500}"} BREAK WAVES {"\u{2500}"}{"\u{2500}"} */}
                            {BREAK_WAVES.map((wave, waveIdx) => {
                                const assignedStaff = getAssignedStaff();
                                const breakers = getWaveBreakers(wave.id);
                                const available = getAvailableCovers(wave.id);
                                const needCover = getPositionsNeedingCover(wave.id);
                                const staffMap = getStaffPositionMap();

                                // People who already went on break in earlier waves
                                const alreadyBroke = new Set();
                                BREAK_WAVES.slice(0, waveIdx).forEach(prev => {
                                    getWaveBreakers(prev.id).forEach(n => alreadyBroke.add(n));
                                });

                                // Build cover assignment counts for warnings
                                const coverCounts = {};
                                needCover.forEach(nc => {
                                    const c = nc.cover;
                                    if (c) {
                                        if (!coverCounts[c]) coverCounts[c] = [];
                                        coverCounts[c].push(language === "es" ? nc.pos.nameEs : nc.pos.nameEn);
                                    }
                                });
                                const doubles = Object.entries(coverCounts).filter(([_, s]) => s.length > 1);
                                const uncovered = needCover.filter(nc => !nc.cover);

                                return (
                                    <div key={wave.id} className="bg-white border-2 border-blue-200 rounded-xl overflow-hidden">
                                        <div className="bg-blue-600 text-white px-4 py-2.5 flex items-center justify-between">
                                            <div className="flex items-center gap-2">
                                                <h3 className="font-bold text-sm">{language === "es" ? `Grupo ${waveIdx+1}` : `Wave ${waveIdx+1}`} {"\u{2014}"}</h3>
                                                <input type="time" value={breakWaveTimes[waveIdx] || wave.time}
                                                    onChange={e => updateWaveTime(waveIdx, e.target.value)}
                                                    className="bg-blue-500 text-white border border-blue-400 rounded px-1.5 py-0.5 text-sm font-bold" style={{colorScheme:"dark"}} />
                                            </div>
                                            <span className="text-xs bg-blue-500 px-2 py-0.5 rounded-full">
                                                {breakers.length} {language === "es" ? "en break" : "on break"}
                                            </span>
                                        </div>

                                        <div className="p-3">
                                            {assignedStaff.length === 0 ? (
                                                <p className="text-center text-gray-400 text-sm py-4">
                                                    {language === "es" ? "Asigna estaciones primero" : "Assign stations first"}
                                                </p>
                                            ) : (
                                                <div>
                                                    {/* {"\u{2500}"} Who's going on break? \u{2500} */}
                                                    <p className="text-xs font-bold text-gray-500 uppercase tracking-wide mb-2">
                                                        {language === "es" ? "¿Quién sale a break?" : "Who's going on break?"}
                                                    </p>
                                                    <div className="flex flex-wrap gap-1.5 mb-3">
                                                        {assignedStaff.map(name => {
                                                            const onBreak = breakers.includes(name);
                                                            const alreadyWent = alreadyBroke.has(name);
                                                            const positions = (staffMap[name] || []).map(p => p.emoji).join("");
                                                            if (alreadyWent && !onBreak) {
                                                                // Already took break in earlier wave {"\u{2014}"} show grayed out
                                                                return (
                                                                    <span key={name}
                                                                        className="px-2.5 py-1.5 rounded-full text-xs font-bold border-2 bg-gray-100 text-gray-300 border-gray-100 line-through"
                                                                        title={language === "es" ? "Ya tomó break" : "Already took break"}
                                                                    >
                                                                        {positions} {name.split(" ")[0]}
                                                                    </span>
                                                                );
                                                            }
                                                            return (
                                                                <button key={name}
                                                                    onClick={() => toggleBreaker(wave.id, name)}
                                                                    className={`px-2.5 py-1.5 rounded-full text-xs font-bold transition border-2 ${
                                                                        onBreak
                                                                            ? "bg-orange-500 text-white border-orange-500"
                                                                            : "bg-white text-gray-700 border-gray-200 hover:border-orange-300"
                                                                    }`}
                                                                >
                                                                    {positions} {name.split(" ")[0]}
                                                                </button>
                                                            );
                                                        })}
                                                    </div>

                                                    {/* {"\u{2500}"} Coverage map {"\u{2500}"} */}
                                                    {needCover.length > 0 && (
                                                        <div>
                                                            <p className="text-xs font-bold text-mint-700 uppercase tracking-wide mb-2">
                                                                {language === "es" ? "Cobertura necesaria" : "Coverage needed"}
                                                            </p>
                                                            <div className="space-y-2">
                                                                {needCover.map(nc => (
                                                                    <div key={nc.pos.id} className="flex items-center gap-2 bg-orange-50 border border-orange-200 rounded-lg p-2">
                                                                        <span className="text-lg">{nc.pos.emoji}</span>
                                                                        <div className="flex-1 min-w-0">
                                                                            <div className="text-xs">
                                                                                <span className="font-bold text-gray-500">{language === "es" ? nc.pos.nameEs : nc.pos.nameEn}</span>
                                                                                <span className="text-orange-500 ml-1">({nc.person.split(" ")[0]} {language === "es" ? "en break" : "on break"})</span>
                                                                            </div>
                                                                            <select
                                                                                className={`w-full mt-1 border rounded px-2 py-1.5 text-xs font-bold ${nc.cover ? "border-mint-400 bg-mint-50 text-mint-800" : "border-red-300 bg-red-50 text-red-700"}`}
                                                                                value={nc.cover}
                                                                                onChange={e => setWaveCover(wave.id, nc.pos.id, e.target.value)}
                                                                            >
                                                                                <option value="">{language === "es" ? "\u{26A0}\u{FE0F} Seleccionar cobertura..." : "\u{26A0}\u{FE0F} Select cover..."}</option>
                                                                                {(() => {
                                                                                    const qualified = getQualifiedCovers(nc.pos.id, available, wave.id);
                                                                                    const unqualified = available.filter(n => !qualified.includes(n));
                                                                                    return [
                                                                                        ...qualified.map(n => (
                                                                                            <option key={n} value={n}>{"\u{2713}"} {n} {(staffMap[n] || []).map(p => p.emoji).join("")}</option>
                                                                                        )),
                                                                                        unqualified.length > 0 && qualified.length > 0 ? <option key="_sep" disabled>{"\u{2500}"}{"\u{2500}"}{"\u{2500}"}{"\u{2500}"}{"\u{2500}"}{"\u{2500}"}{"\u{2500}"}</option> : null,
                                                                                        ...unqualified.map(n => (
                                                                                            <option key={n} value={n} style={{color:"#999"}}>{n}</option>
                                                                                        ))
                                                                                    ];
                                                                                })()}
                                                                            </select>
                                                                        </div>
                                                                    </div>
                                                                ))}
                                                            </div>
                                                        </div>
                                                    )}

                                                    {/* {"\u{2500}"} Still working (not on break) {"\u{2500}"} */}
                                                    {breakers.length > 0 && available.length > 0 && (
                                                        <div className="mt-3 pt-2 border-t border-gray-200">
                                                            <p className="text-xs font-bold text-gray-400 mb-1">
                                                                {language === "es" ? "Trabajando" : "Still working"}: {available.map(n => {
                                                                    const positions = (staffMap[n] || []).map(p => p.emoji).join("");
                                                                    return positions + " " + n.split(" ")[0];
                                                                }).join(", ")}
                                                            </p>
                                                        </div>
                                                    )}

                                                    {/* {"\u{2500}"} Warnings {"\u{2500}"} */}
                                                    {(uncovered.length > 0 || doubles.length > 0) && (
                                                        <div className="mt-2 space-y-1">
                                                            {uncovered.length > 0 && (
                                                                <div className="text-xs text-red-600 font-bold bg-red-50 rounded px-2 py-1">
                                                                    {"\u{26A0}"}{"\u{FE0F}"} {language === "es" ? "Sin cubrir" : "Uncovered"}: {uncovered.map(nc => (language === "es" ? nc.pos.nameEs : nc.pos.nameEn)).join(", ")}
                                                                </div>
                                                            )}
                                                            {doubles.map(([name, stations]) => (
                                                                <div key={name} className="text-xs text-orange-700 bg-orange-50 rounded px-2 py-1">
                                                                    {"\u{26A0}"}{"\u{FE0F}"} <span className="font-bold">{name.split(" ")[0]}</span> {language === "es" ? "cubre" : "covers"} {stations.join(" + ")}
                                                                </div>
                                                            ))}
                                                        </div>
                                                    )}
                                                </div>
                                            )}
                                        </div>
                                    </div>
                                );
                            })}
                            {/* {"\u{2500}"}{"\u{2500}"} PRINT BUTTON {"\u{2500}"}{"\u{2500}"} */}
                            {(() => {
                                const assigned = getAssignedStaff();
                                if (assigned.length === 0) return null;
                                return (
                                    <button onClick={() => {
                                        // FIX (review 2026-05-14, real): escape staff/position names
                                        // before interpolating into the print HTML. `today` comes from
                                        // Date.toLocaleDateString so it's safe, but person names and
                                        // wave-cover names are admin-editable strings.
                                        // The PLAN's date (was today's — printing tomorrow's plan
                                        // showed today), plus store + side. 2026-12-12 review.
                                        const today = new Date(breakDate + "T12:00:00").toLocaleDateString(language === "es" ? "es-US" : "en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric" })
                                            + " · " + (LOCATION_LABELS[checklistLoc] || checklistLoc) + " · " + breakSide;
                                        const staffMap = getStaffPositionMap();
                                        let html = `<html><head><title>Break Plan - ${escH(today)}</title><style>
                                            * { margin: 0; padding: 0; box-sizing: border-box; }
                                            body { font-family: Arial, sans-serif; padding: 20px; max-width: 700px; margin: 0 auto; }
                                            h1 { font-size: 22px; text-align: center; margin-bottom: 2px; }
                                            .date { text-align: center; color: #666; font-size: 13px; margin-bottom: 16px; }
                                            .section { border: 2px solid #333; border-radius: 8px; margin-bottom: 14px; overflow: hidden; }
                                            .section-header { background: #333; color: white; padding: 6px 12px; font-weight: bold; font-size: 14px; }
                                            .station-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 0; }
                                            .station { padding: 6px 12px; border-bottom: 1px solid #ddd; border-right: 1px solid #ddd; font-size: 13px; }
                                            .station:nth-child(even) { border-right: none; }
                                            .station-name { font-weight: bold; color: #333; font-size: 11px; text-transform: uppercase; }
                                            .station-person { color: #000; font-size: 14px; margin-top: 1px; }
                                            .wave { margin-bottom: 12px; }
                                            .wave-header { background: #2563eb; color: white; padding: 6px 12px; font-weight: bold; font-size: 14px; }
                                            .wave-body { padding: 8px 12px; }
                                            .wave-row { display: flex; justify-content: space-between; align-items: center; padding: 4px 0; border-bottom: 1px solid #eee; font-size: 13px; }
                                            .wave-row:last-child { border-bottom: none; }
                                            .breakers { font-weight: bold; color: #ea580c; }
                                            .cover-label { color: #666; font-size: 11px; }
                                            .cover-name { font-weight: bold; color: #15803d; }
                                            .working { color: #666; font-size: 12px; margin-top: 6px; }
                                            .no-print { position:sticky;top:0;z-index:1000;background:#2563eb;padding:10px;text-align:center;box-shadow:0 2px 8px rgba(0,0,0,.3) }
                                            .no-print button { padding: 12px 24px; font-size: 16px; font-weight: bold; border: none; border-radius: 8px; cursor: pointer; margin: 0 6px; }
                                            .btn-print { background: white; color: #2563eb; } .btn-close { background: #ff4444; color: white; }
                                            @media print { body { padding: 10px; } .no-print { display: none !important; } }
                                        </style></head><body>`;
                                        html += `<div class="no-print"><button class="btn-close" onclick="try{window.close()}catch(e){} setTimeout(function(){if(!window.closed){window.location.href='https://app.ddmaustl.com/'}},300)">✕ Close</button><button class="btn-print" onclick="window.print()">🖨️ Print</button></div>`;
                                        html += `<h1>\u{1F35C} DD Mau Break Plan</h1><div class="date">${escH(today)}</div>`;

                                        // Stations
                                        html += `<div class="section"><div class="section-header">\u{1F4CB} Today's Stations</div><div class="station-grid">`;
                                        ALL_POSITIONS.forEach(pos => {
                                            const person = breakPlan.stations?.[pos.id] || "\u{2014}";
                                            html += `<div class="station"><div class="station-name">${pos.emoji} ${escH(pos.nameEn)}</div><div class="station-person">${escH(person)}</div></div>`;
                                        });
                                        html += `</div></div>`;

                                        // Break waves
                                        BREAK_WAVES.forEach((wave, waveIdx) => {
                                            const breakers = getWaveBreakers(wave.id);
                                            const available = getAvailableCovers(wave.id);
                                            const needCover = getPositionsNeedingCover(wave.id);
                                            html += `<div class="section"><div class="wave-header">${escH(wave.nameEn)}</div><div class="wave-body">`;
                                            if (breakers.length > 0) {
                                                html += `<div style="margin-bottom:6px"><span class="breakers">On break: ${escH(breakers.map(n => n.split(" ")[0]).join(", "))}</span></div>`;
                                                needCover.forEach(nc => {
                                                    const coverName = nc.cover ? nc.cover.split(" ")[0] : "\u{26A0}\u{FE0F} UNCOVERED";
                                                    html += `<div class="wave-row"><span>${nc.pos.emoji} ${escH(nc.pos.nameEn)} <span class="cover-label">(${escH(nc.person.split(" ")[0])} on break)</span></span><span class="cover-name">\u{2192} ${escH(coverName)}</span></div>`;
                                                });
                                                if (available.length > 0) {
                                                    html += `<div class="working">Still working: ${escH(available.map(n => { const positions = (staffMap[n] || []).map(p => p.emoji).join(""); return positions + " " + n.split(" ")[0]; }).join(", "))}</div>`;
                                                }
                                            } else {
                                                html += `<div style="color:#999;font-size:13px">No breaks assigned</div>`;
                                            }
                                            html += `</div></div>`;
                                        });

                                        html += `</body></html>`;
                                        if (window?.Capacitor?.isNativePlatform?.()) { printViaNative(html, 'DD Mau Break Plan'); return; }
                                        const printWindow = window.open("", "_blank");
                                        if (!printWindow) {
                                            toast(language === "es" ? "Por favor permita ventanas emergentes para imprimir." : "Please allow pop-ups to print.");
                                            return;
                                        }
                                        printWindow.document.write(html);
                                        printWindow.document.close();
                                        printWindow.focus();
                                        setTimeout(() => printWindow.print(), 300);
                                    }}
                                        className="w-full mt-4 py-3 rounded-xl font-bold text-sm bg-blue-600 text-white hover:bg-blue-700 active:scale-95 transition flex items-center justify-center gap-2">
                                        {"\u{1F5A8}"}{"\u{FE0F}"} {language === "es" ? "Imprimir Plan de Breaks" : "Print Break Plan"}
                                    </button>
                                );
                            })()}
                        </div>
                    )}

                    {deferredActiveTab === "prep" && (
                        <Suspense fallback={<div className="h-32 bg-white rounded-xl border border-dd-line animate-pulse" />}>
                            <PrepPlanner
                                language={language}
                                staffName={staffName}
                                storeLocation={storeLocation}
                                staffList={staffList}
                            />
                        </Suspense>
                    )}
                </div>
            );
        }

// Tiny helper for the "Other" skip-reason path — captures a free-text note.
function SkipOtherInput({ onSubmit, isEs }) {
    const [v, setV] = useState("");
    return (
        <div className="mt-1 p-2 bg-amber-50 rounded-lg border border-amber-200 flex gap-1">
            <input type="text" value={v} onChange={e => setV(e.target.value)}
                placeholder={isEs ? "Anota la razón..." : "Note the reason..."}
                className="flex-1 px-2 py-1 border border-amber-300 rounded text-xs" autoFocus />
            <button onClick={() => v.trim() && onSubmit(v.trim())}
                disabled={!v.trim()}
                className={`px-3 py-1 rounded text-xs font-bold ${v.trim() ? "bg-amber-600 text-white" : "bg-gray-200 text-gray-400"}`}>
                {isEs ? "Guardar" : "Save"}
            </button>
        </div>
    );
}

        // NOTE: MenuReference, Schedule, useGeofence, RecipeForm live in their own files
        // (imported by App.jsx). Duplicate definitions removed to save ~490 lines.

// ─────────────────────────────────────────────────────────────────
// RecentOrdersBar — sits where the old PricesFreshnessBanner did,
// at the top of the inventory cart view. Andrew 2026-05-23: the
// freshness banner wasn't getting much use; the real workflow ask
// was "show me my last few orders and let me re-add one to the
// cart so I can edit + resend."
//
// Each row shows ONE past order (from inventoryHistory_<location>):
//   May 22 · 14 items · qty 47    [↩ Send to cart]
//
// Clicking "Send to cart" copies that order's counts into the
// current cart (state + Firestore). If the cart already has items,
// asks for confirmation before overwriting. Manual additions on
// top of the restored order are encouraged — admin can adjust qtys
// or add brand-new items before sending the order back out.
//
// Why we REPLACE rather than additively merge: the typical use case
// is "make a copy of last week's order and tweak it," not "stack
// last week on top of what I already have." Merging summed-qty
// items would be confusing (e.g., 10 + 10 → 20 isn't always what
// you want); REPLACING gives a clean baseline to edit from.
// ─────────────────────────────────────────────────────────────────
// Shared restore helper used by both RecentOrdersBar (recent 5) and
// RecentOrdersHistoryModal (full history view). Persists the restored
// cart to Firestore so a refresh keeps it. Returns true on success.
//
// 2026-05-24 — Andrew: "if there is items in cart it will stop you
// from sending back to cart. say empty cart first." Two flow changes
// from the previous behavior:
//   1. Always-confirm before restoring (even into an empty cart) so a
//      stray tap on a date chip can't silently dump items.
//   2. NO MORE overwrite-confirm. If the cart already has items, the
//      restore is REFUSED entirely with a "Empty cart first" alert.
//      Forces the user to make the destructive step (empty) and the
//      additive step (restore) explicit, separate operations.
async function restoreOrderEntryToCart({ entry, storeLocation, setInventory, currentInventory, setVendorCounts, currentVendorCounts, isEs }) {
    const restored = {};
    for (const [id, qty] of Object.entries(entry?.counts || {})) {
        const n = Number(qty);
        if (n > 0) restored[id] = n;
    }
    // 2026-07-26 audit — history snapshots also archive vendor-only counts
    // (`vendorCounts`, added 2026-07-22 audit B1) but restore silently
    // DROPPED them: master counts came back while every vendor-view item on
    // the order stayed empty. Restore them alongside counts (local state +
    // the dotted-path persist below).
    const restoredVendor = {};
    for (const [key, qty] of Object.entries(entry?.vendorCounts || {})) {
        const n = Number(qty);
        if (n > 0) restoredVendor[key] = n;
    }
    const restoredCount = Object.keys(restored).length + Object.keys(restoredVendor).length;
    if (restoredCount === 0) {
        window.alert(isEs ? 'Este pedido no tiene items.' : 'This order is empty.');
        return false;
    }
    // "Cart already has items" gate counts vendor-only items too — restoring
    // on top of leftover vendor counts would produce a mixed cart that
    // matches neither the old cart nor the restored order.
    const currentCount = Object.values(currentInventory || {})
        .filter(q => Number(q) > 0).length
        + Object.values(currentVendorCounts || {})
        .filter(q => Number(q) > 0).length;
    if (currentCount > 0) {
        window.alert(isEs
            ? `El carrito ya tiene ${currentCount} items. Vacía el carrito primero, luego envía este pedido.`
            : `Cart already has ${currentCount} items. Empty the cart first, then send this order.`);
        return false;
    }
    // Cart is empty — confirm the restore explicitly so a stray tap
    // doesn't dump 14 items in without warning.
    const dateLabel = (() => {
        const iso = entry?.date || (entry?.id ? entry.id.slice(0, 10) : null);
        if (!iso) return '';
        const d = new Date(iso);
        return !isNaN(d.getTime())
            ? d.toLocaleDateString(isEs ? 'es' : 'en', { month: 'short', day: 'numeric' })
            : '';
    })();
    const confirmed = window.confirm(isEs
        ? `Enviar este pedido al carrito${dateLabel ? ` (${dateLabel})` : ''}? Son ${restoredCount} items.`
        : `Send this order to cart${dateLabel ? ` (${dateLabel})` : ''}? It has ${restoredCount} items.`);
    if (!confirmed) return false;
    setInventory(restored);
    // The cart was verified empty above, so replacing the (empty) local
    // vendorCounts map with the snapshot's is safe.
    if (setVendorCounts) setVendorCounts(restoredVendor);
    try {
        // 2026-07-22 (audit B4): per-item dotted writes instead of replacing
        // the whole counts map. The empty-cart check above is read-then-write;
        // a count another tablet lands between the check and this write used
        // to be silently erased by `counts: restored`. Dotted paths only touch
        // the restored ids, so a concurrent tap on a different item survives.
        const patch = { date: new Date().toISOString() };
        for (const [id, qty] of Object.entries(restored)) {
            patch[`counts.${id}`] = qty;
        }
        // Vendor keys are "sysco:<id>" / "usfoods:<id>" — colon-joined, never
        // dotted — so they're safe as dotted paths (same as updateVendorCount).
        for (const [key, qty] of Object.entries(restoredVendor)) {
            patch[`vendorCounts.${key}`] = qty;
        }
        await updateDoc(doc(db, "ops", "inventory_" + storeLocation), patch);
    } catch (e) {
        console.warn('restoreOrderEntryToCart persist failed:', e);
        // Non-fatal — local state already updated.
    }
    return true;
}

function RecentOrdersBar({ storeLocation, setInventory, currentInventory, setVendorCounts, currentVendorCounts, language, onOpenHistory }) {
    const isEs = language === 'es';
    const [history, setHistory] = useState([]);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState(null);
    const [restoringId, setRestoringId] = useState(null);
    // Bumped to force a reload from the Retry button (changes the effect dep).
    const [retryNonce, setRetryNonce] = useState(0);

    // 2026-05-24 (round 2): Andrew "timed out — check your connection"
    // on Webster. The previous round used one-shot getDocs which doesn't
    // hit Firestore's offline cache — meaning every page-load was a full
    // network round-trip and a 10s budget is too tight on cellular /
    // restaurant Wi-Fi that's bouncing between APs.
    //
    // Hardening (cumulative across rounds):
    //   1. storeLocation === 'both' → render the switch-location prompt,
    //      skip the query entirely (no inventoryHistory_both collection).
    //   2. Switched getDocs → onSnapshot. onSnapshot serves CACHED docs
    //      synchronously on first render, then quietly upgrades when the
    //      live read arrives. Net: the bar paints recent orders in ~50ms
    //      on a warm device, even with no network. The previous getDocs
    //      had no cache hook at all.
    //   3. Timeout bumped 10s → 25s. The cache should serve immediately,
    //      so the timeout only matters for cold-install no-cache cases —
    //      25s gives cellular real headroom while still surfacing dead
    //      connections.
    //   4. orderBy('date', 'desc') stays — `date` is a scalar string and
    //      its desc index auto-creates per Firestore single-field rules.
    //   5. Switched unsub return so React cleans the listener on
    //      location change / unmount (otherwise we leak one listener per
    //      mount).
    //
    // 2026-06-02 audit revert (partial): switched back to getDocs.
    // inventoryHistory is append-only — past orders never mutate after
    // they're saved — so the live-update half of onSnapshot was paying
    // a long-lived listener cost (one per mount of the cart view) for
    // data that, by definition, never changes underneath us. getDocs
    // STILL hits the offline cache by default (Firestore's default
    // source is 'default' which checks cache first then network), so
    // we keep the warm-paint behavior the onSnapshot switch was put in
    // place for. We just stop holding the listener open for live data
    // we don't need. Refresh on storeLocation change / retry button
    // (retryNonce bump) covers the only real refresh paths.
    useEffect(() => {
        if (!storeLocation) return;
        if (storeLocation === 'both') {
            setLoading(false);
            setLoadError(null);
            setHistory([]);
            return;
        }
        let cancelled = false;
        setLoading(true);
        setLoadError(null);
        const colRef = collection(db, "inventoryHistory_" + storeLocation);
        const timeoutId = setTimeout(() => {
            if (cancelled) return;
            setLoadError(isEs
                ? 'Tiempo de espera agotado. Revisa tu conexión.'
                : 'Timed out. Check your connection.');
            setLoading(false);
        }, 25_000);
        const q = query(colRef, orderBy('date', 'desc'), limit(5));
        getDocs(q)
            .then(async (snap) => {
                // Empty-from-cache lie (2026-08-12 — see the shadow-block
                // comment at the top of this file): a revive network-cycle
                // can resolve this pending read from an EMPTY cache. Never
                // render "No past orders" off a cached empty — confirm
                // with the server first.
                if (snap.metadata.fromCache && snap.empty) {
                    snap = await getDocsFromServer(q);
                }
                if (cancelled) return;
                clearTimeout(timeoutId);
                setHistory(snap.docs.map((d) => ({ id: d.id, ...d.data() })));
                setLoadError(null);
                setLoading(false);
            })
            .catch((err) => {
                if (cancelled) return;
                clearTimeout(timeoutId);
                console.warn('RecentOrdersBar getDocs failed:', err);
                setLoadError(err?.message || (isEs ? 'Error al cargar' : 'Failed to load'));
                setLoading(false);
            });
        return () => {
            cancelled = true;
            clearTimeout(timeoutId);
        };
    }, [storeLocation, retryNonce, isEs]);

    async function handleRestore(entry) {
        setRestoringId(entry.id);
        try {
            await restoreOrderEntryToCart({
                entry, storeLocation, setInventory, currentInventory,
                setVendorCounts, currentVendorCounts, isEs,
            });
        } finally {
            setRestoringId(null);
        }
    }

    if (loading) {
        return (
            <div className="rounded-xl border border-gray-200 bg-white p-2">
                <div className="text-[10px] font-black uppercase tracking-widest text-gray-500 mb-1.5 px-1">
                    {isEs ? '📋 Pedidos recientes' : '📋 Recent orders'}
                </div>
                <div className="text-[11px] text-gray-400 italic px-2 py-3">
                    {isEs ? 'Cargando…' : 'Loading…'}
                </div>
            </div>
        );
    }
    // Load error → show message + Retry button (was previously console-only)
    if (loadError) {
        return (
            <div className="rounded-xl border border-red-200 bg-red-50 p-2">
                <div className="text-[10px] font-black uppercase tracking-widest text-red-700 mb-1.5 px-1">
                    {isEs ? '📋 Pedidos recientes' : '📋 Recent orders'}
                </div>
                <div className="flex items-start gap-2 px-2 py-2">
                    <div className="text-[11px] text-red-700 flex-1 min-w-0">
                        ⚠️ {loadError}
                    </div>
                    <button onClick={() => setRetryNonce(n => n + 1)}
                        className="shrink-0 px-2.5 py-1 rounded-md bg-red-600 text-white text-[11px] font-bold hover:bg-red-700">
                        {isEs ? '↻ Reintentar' : '↻ Retry'}
                    </button>
                </div>
            </div>
        );
    }
    // Admin toggled to "both" — orders are per-location, so nudge them
    // to pick one. (Skipping the prompt would show "No past orders" which
    // is misleading — they DO have orders, just not in this combined view.)
    if (storeLocation === 'both') {
        return (
            <div className="rounded-xl border border-amber-200 bg-amber-50 p-2">
                <div className="text-[10px] font-black uppercase tracking-widest text-amber-800 mb-1.5 px-1">
                    {isEs ? '📋 Pedidos recientes' : '📋 Recent orders'}
                </div>
                <div className="text-[11px] text-amber-900 px-2 py-2">
                    {isEs
                        ? 'Cambia a Webster o Maryland (tap la ubicación en la barra superior) para ver pedidos anteriores.'
                        : 'Switch to Webster or Maryland (tap the location in the top bar) to see past orders.'}
                </div>
            </div>
        );
    }
    // Filter to entries that actually have items
    const rows = history
        .map(h => {
            const filledItems = Object.entries(h.counts || {})
                .filter(([_, q]) => Number(q) > 0);
            return { h, itemCount: filledItems.length };
        })
        .filter(r => r.itemCount > 0);

    if (rows.length === 0) {
        return (
            <div className="rounded-xl border border-gray-200 bg-white p-2">
                <div className="text-[10px] font-black uppercase tracking-widest text-gray-500 mb-1.5 px-1">
                    {isEs ? '📋 Pedidos recientes' : '📋 Recent orders'}
                </div>
                <div className="text-[11px] text-gray-400 italic px-2 py-3">
                    {isEs
                        ? 'Sin pedidos anteriores aún. Guarda un pedido y aparecerá aquí.'
                        : 'No past orders yet. Save one and it\'ll appear here.'}
                </div>
            </div>
        );
    }

    // 2026-05-24 — Andrew: "make it one line bar and just show the
    // different days and once you click it, it opens send to cart."
    // Was a 5-row vertical block (~250px tall); now a single
    // horizontal chip strip (~50px tall). Tap a chip → restore
    // confirm dialog (same restoreOrderEntryToCart helper, same
    // overwrite-or-cancel prompt baked in). Vertical real estate
    // freed up for the actual cart rows below.
    return (
        <>
            <div className="rounded-xl border border-gray-200 bg-white p-2">
                <div className="flex items-center gap-2">
                    <span className="text-[10px] font-black uppercase tracking-widest text-gray-500 shrink-0 px-1">
                        {isEs ? '📋 Pedidos recientes' : '📋 Recent orders'}
                    </span>
                    {/* Horizontal scrollable strip — overflow-x-auto so a
                        7+ order history doesn't blow out the row width. */}
                    <div className="flex-1 min-w-0 flex items-center gap-1.5 overflow-x-auto scrollbar-thin">
                        {rows.map(({ h, itemCount }) => {
                            const iso = h.date || (h.id ? h.id.slice(0, 10) : null);
                            const d = iso ? new Date(iso) : null;
                            const dateLabel = (d && !isNaN(d.getTime()))
                                ? d.toLocaleDateString(isEs ? 'es' : 'en',
                                    { month: 'short', day: 'numeric' })
                                : (h.id || '—');
                            const isRestoring = restoringId === h.id;
                            return (
                                <button
                                    key={h.id}
                                    onClick={() => onOpenHistory(h.id)}
                                    disabled={isRestoring}
                                    title={isEs
                                        ? `Ver pedido del ${dateLabel} (${itemCount} items) — luego puedes enviarlo al carrito`
                                        : `View ${dateLabel} order (${itemCount} items) — then you can send it to the cart`}
                                    className="shrink-0 inline-flex items-center gap-1 px-2.5 py-1.5 rounded-full bg-orange-50 border border-orange-200 hover:bg-orange-100 active:scale-95 text-[12px] font-bold text-orange-800 disabled:opacity-50 disabled:cursor-wait transition"
                                >
                                    <span>{dateLabel}</span>
                                    <span className="text-[10px] text-orange-600 font-bold">· {itemCount}</span>
                                    {isRestoring && <span className="text-[10px]">⏳</span>}
                                </button>
                            );
                        })}
                    </div>
                    {/* 2026-07-27 (audit O7) — wrap: a bare handler passed the
                        click EVENT as the focusId arg to the history modal. */}
                    <button onClick={() => onOpenHistory()}
                        className="shrink-0 text-[10px] font-bold text-orange-700 hover:text-orange-900 underline px-1">
                        {isEs ? 'Todos →' : 'All →'}
                    </button>
                </div>
            </div>
        </>
    );
}

// ─────────────────────────────────────────────────────────────────
// RecentOrdersHistoryModal — full history view for re-using past
// orders. Opened from RecentOrdersBar's "View all" link. Loads up
// to 100 most-recent inventoryHistory snapshots (more than that
// the average user won't scroll through; we can paginate later if
// needed). Each row has a "Send to cart" button that runs the same
// shared restore helper as the bar. Click outside or X to close.
// ─────────────────────────────────────────────────────────────────
// DeliveryDateModal — asks "what day is this delivery for?" when the first item
// lands in an empty cart (and reopened via the ✎ in the cart bar to change it).
// Native date picker, prefilled to tomorrow (Central), min today. The cart then
// auto-empties at 12am on that day (Cloud Function + client backup).
function DeliveryDateModal({ current, onConfirm, onClose, isEs }) {
    // Earliest pick is TOMORROW: a cart is built BEFORE its delivery and empties
    // at 12am ON the delivery day, so "today" would empty the moment it's opened.
    const minDate = centralTomorrow();
    const [val, setVal] = useState(current || centralTomorrow());
    return (
        <ModalPortal onClose={onClose}>
            <div className="fixed inset-0 z-[80] bg-black/50 flex items-center justify-center p-4" onClick={onClose}>
                <div className="bg-white rounded-2xl p-5 w-full max-w-sm shadow-xl" onClick={(e) => e.stopPropagation()}>
                    <h3 className="text-base font-black text-gray-900 mb-1">
                        📦 {isEs ? '¿Para qué día es esta entrega?' : 'What day is this delivery for?'}
                    </h3>
                    <p className="text-xs text-gray-500 mb-3">
                        {isEs
                            ? 'Marca este pedido con su fecha de entrega. La lista NUNCA se borra sola — usa Guardar o Limpiar.'
                            : 'Labels this order with its delivery date. The list NEVER clears itself — use Save or Clear.'}
                    </p>
                    <input type="date" value={val} min={minDate}
                        onChange={(e) => setVal(e.target.value)}
                        className="w-full border-2 border-gray-200 rounded-xl px-3 py-3 text-base font-bold text-gray-800 focus:border-mint-500 focus:outline-none" />
                    <div className="flex gap-2 mt-4">
                        <button onClick={onClose}
                            className="flex-1 py-2.5 rounded-xl border-2 border-gray-200 text-gray-600 font-bold text-sm hover:bg-gray-50">
                            {isEs ? 'Ahora no' : 'Not now'}
                        </button>
                        <button onClick={() => { if (val) onConfirm(val); }} disabled={!val}
                            className="flex-1 py-2.5 rounded-xl bg-mint-700 text-white font-black text-sm active:scale-95 disabled:opacity-50">
                            {isEs ? 'Confirmar' : 'Confirm'}
                        </button>
                    </div>
                </div>
            </div>
        </ModalPortal>
    );
}

function RecentOrdersHistoryModal({ storeLocation, setInventory, currentInventory, setVendorCounts, currentVendorCounts, language, onClose, itemNameById = {}, initialExpandedId = null }) {
    const isEs = language === 'es';
    const [history, setHistory] = useState([]);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState(null);
    const [restoringId, setRestoringId] = useState(null);
    const [searchTerm, setSearchTerm] = useState('');
    const [retryNonce, setRetryNonce] = useState(0);
    // Which order's item list is expanded for read-only VIEWING. This is the key
    // to "look at history while building a cart": you can see exactly what was on a
    // past order without restoring it (restore is refused when the cart has items).
    // Seeded from initialExpandedId so clicking a recent-order chip opens the popup
    // already showing that order's items.
    const [expandedId, setExpandedId] = useState(initialExpandedId || null);

    // 2026-05-24 (round 2): same fix as RecentOrdersBar — switched
    // getDocs → onSnapshot for cache warmth, bumped timeout to 25s.
    // The modal opens cached docs synchronously and refreshes when
    // the live read arrives. Modal stays usable on bad cellular.
    //
    // 2026-06-02 audit revert (partial): same reasoning as the bar
    // (above) — inventoryHistory is append-only so the listener cost
    // is wasted on the live-update half. Switched back to getDocs,
    // which still serves from the offline cache by default. Modal-
    // local Retry button (retryNonce) covers the rare "I want the
    // freshest list NOW" case; reopening the modal also re-fetches.
    useEffect(() => {
        if (!storeLocation) return;
        if (storeLocation === 'both') {
            setLoading(false);
            setLoadError(null);
            setHistory([]);
            return;
        }
        let cancelled = false;
        setLoading(true);
        setLoadError(null);
        const colRef = collection(db, "inventoryHistory_" + storeLocation);
        const timeoutId = setTimeout(() => {
            if (cancelled) return;
            setLoadError(isEs
                ? 'Tiempo de espera agotado. Revisa tu conexión.'
                : 'Timed out. Check your connection.');
            setLoading(false);
        }, 25_000);
        const q = query(colRef, orderBy('date', 'desc'), limit(100));
        getDocs(q)
            .then((snap) => {
                if (cancelled) return;
                clearTimeout(timeoutId);
                setHistory(snap.docs.map((d) => ({ id: d.id, ...d.data() })));
                setLoadError(null);
                setLoading(false);
            })
            .catch((err) => {
                if (cancelled) return;
                clearTimeout(timeoutId);
                console.warn('RecentOrdersHistoryModal getDocs failed:', err);
                setLoadError(err?.message || (isEs ? 'Error al cargar' : 'Failed to load'));
                setLoading(false);
            });
        return () => {
            cancelled = true;
            clearTimeout(timeoutId);
        };
    }, [storeLocation, retryNonce, isEs]);

    async function handleRestoreInModal(entry) {
        setRestoringId(entry.id);
        try {
            const ok = await restoreOrderEntryToCart({
                entry, storeLocation, setInventory, currentInventory,
                setVendorCounts, currentVendorCounts, isEs,
            });
            // Close modal on successful restore so admin lands back at
            // the cart view ready to edit. Cancel/empty stays open so
            // they can pick a different order without re-clicking.
            if (ok) onClose();
        } finally {
            setRestoringId(null);
        }
    }

    // Filter by date string OR id. Search is case-insensitive substring
    // match — admins typing "may 1" or "05-01" both find that day.
    // Memoized — every keystroke re-renders via setSearchTerm; without this
    // the 100-row map/filter (Object.entries + new Date + toLocaleDateString
    // per row) re-ran on every render.
    const filteredRows = useMemo(() => history
        .map(h => {
            const filledItems = Object.entries(h.counts || {})
                .filter(([_, q]) => Number(q) > 0);
            return { h, itemCount: filledItems.length };
        })
        .filter(r => r.itemCount > 0)
        .filter(r => {
            if (!searchTerm.trim()) return true;
            const needle = searchTerm.trim().toLowerCase();
            const iso = r.h.date || (r.h.id ? r.h.id.slice(0, 10) : null);
            const d = iso ? new Date(iso) : null;
            const dateLabel = (d && !isNaN(d.getTime()))
                ? d.toLocaleDateString(isEs ? 'es' : 'en',
                    { month: 'short', day: 'numeric', year: '2-digit', weekday: 'short' })
                : '';
            return iso?.toLowerCase().includes(needle)
                || r.h.id?.toLowerCase().includes(needle)
                || dateLabel.toLowerCase().includes(needle);
        }), [history, searchTerm, isEs]);

    return (
        <ModalPortal onBackPress={onClose}>
        {/* z-[80]: above the cart modal (z-50) so it can be opened from inside the
            cart and you can reference a past order while building a new one. */}
        <div className="fixed inset-0 z-[80] bg-black/50 flex items-end md:items-center justify-center"
            onClick={onClose}>
            <div className="bg-white w-full md:max-w-lg md:rounded-2xl rounded-t-2xl flex flex-col max-h-[92vh] shadow-xl"
                onClick={(e) => e.stopPropagation()}
                style={{ paddingBottom: 'env(safe-area-inset-bottom)' }}>
                <div className="md:hidden flex justify-center pt-2 pb-1">
                    <div className="w-10 h-1 bg-gray-300 rounded-full" />
                </div>
                <div className="px-4 py-3 border-b border-gray-200 flex items-center justify-between bg-orange-50">
                    <div>
                        <h2 className="text-lg font-black text-orange-900">
                            📋 {isEs ? 'Historial de pedidos' : 'Order history'}
                        </h2>
                        <p className="text-[11px] text-orange-800">
                            {isEs
                                ? 'Toca un pedido para ver sus items · ↩ para enviarlo al carrito.'
                                : 'Tap an order to view its items · ↩ to send it to the cart.'}
                        </p>
                    </div>
                    <button onClick={onClose}
                        className="w-8 h-8 rounded-full hover:bg-white/60 flex items-center justify-center text-gray-700">
                        ✕
                    </button>
                </div>
                <div className="px-4 pt-3 pb-2 border-b border-gray-200">
                    <input type="text" value={searchTerm}
                        onChange={(e) => setSearchTerm(e.target.value)}
                        placeholder={isEs ? 'Buscar por fecha…' : 'Search by date…'}
                        className="w-full px-3 py-1.5 rounded-lg border border-gray-300 text-sm bg-white" />
                </div>
                <div className="flex-1 overflow-y-auto p-3 space-y-1.5"
                    style={{ overscrollBehavior: 'contain' }}>
                    {loading && (
                        <div className="text-[11px] text-gray-400 italic px-2 py-3">
                            {isEs ? 'Cargando…' : 'Loading…'}
                        </div>
                    )}
                    {!loading && loadError && (
                        <div className="flex items-start gap-2 px-3 py-3 rounded-lg bg-red-50 border border-red-200">
                            <div className="text-[12px] text-red-700 flex-1 min-w-0">
                                ⚠️ {loadError}
                            </div>
                            <button onClick={() => setRetryNonce(n => n + 1)}
                                className="shrink-0 px-3 py-1.5 rounded-md bg-red-600 text-white text-[12px] font-bold hover:bg-red-700">
                                {isEs ? '↻ Reintentar' : '↻ Retry'}
                            </button>
                        </div>
                    )}
                    {!loading && !loadError && storeLocation === 'both' && (
                        <div className="px-3 py-3 rounded-lg bg-amber-50 border border-amber-200 text-[12px] text-amber-900">
                            {isEs
                                ? 'Cambia a Webster o Maryland (tap la ubicación en la barra superior) para ver pedidos anteriores.'
                                : 'Switch to Webster or Maryland (tap the location in the top bar) to see past orders.'}
                        </div>
                    )}
                    {!loading && !loadError && storeLocation !== 'both' && filteredRows.length === 0 && (
                        <div className="text-[11px] text-gray-400 italic px-2 py-3">
                            {searchTerm
                                ? (isEs ? 'No hay coincidencias.' : 'No matches.')
                                : (isEs ? 'No hay pedidos guardados.' : 'No saved orders yet.')}
                        </div>
                    )}
                    {filteredRows.map(({ h, itemCount }) => {
                        const totalQty = Object.values(h.counts || {})
                            .reduce((s, q) => s + (Number(q) || 0), 0);
                        const iso = h.date || (h.id ? h.id.slice(0, 10) : null);
                        const d = iso ? new Date(iso) : null;
                        const dateLabel = (d && !isNaN(d.getTime()))
                            ? d.toLocaleDateString(isEs ? 'es' : 'en',
                                { weekday: 'short', month: 'short', day: 'numeric', year: '2-digit' })
                            : (h.id || '—');
                        const isRestoring = restoringId === h.id;
                        const isOpen = expandedId === h.id;
                        return (
                            <div key={h.id}
                                className="rounded-lg bg-gray-50 border border-gray-200 overflow-hidden">
                                <div className="flex items-center gap-2 px-3 py-2">
                                    {/* Tap the date area to VIEW this order's items (read-only) —
                                        works even while the cart has items. */}
                                    <button onClick={() => setExpandedId(isOpen ? null : h.id)}
                                        className="min-w-0 flex-1 text-left active:scale-[0.99] transition">
                                        <div className="text-[13px] font-black text-gray-900 truncate flex items-center gap-1">
                                            <span className="text-gray-400">{isOpen ? '▾' : '▸'}</span>
                                            {dateLabel}
                                        </div>
                                        <div className="text-[11px] text-gray-600 truncate">
                                            {itemCount} {isEs ? 'items' : 'items'} · {isEs ? 'cantidad' : 'qty'} {totalQty}
                                            <span className="text-gray-400"> · {isOpen ? (isEs ? 'ocultar' : 'hide') : (isEs ? 'toca para ver' : 'tap to view')}</span>
                                        </div>
                                    </button>
                                    <button onClick={() => handleRestoreInModal(h)}
                                        disabled={isRestoring}
                                        className="px-3 py-1.5 rounded-md bg-orange-600 text-white text-[12px] font-bold hover:bg-orange-700 shrink-0 disabled:opacity-50 disabled:cursor-wait">
                                        {isRestoring
                                            ? (isEs ? '…' : '…')
                                            : (isEs ? '↩ Al carrito' : '↩ Send to cart')}
                                    </button>
                                </div>
                                {isOpen && (
                                    <div className="px-3 pb-2 pt-1 border-t border-gray-200 bg-white">
                                        <ul className="text-[12px] text-gray-700">
                                            {Object.entries(h.counts || {})
                                                .filter(([, q]) => Number(q) > 0)
                                                .sort((a, b) => (itemNameById[a[0]] || a[0]).localeCompare(itemNameById[b[0]] || b[0]))
                                                .map(([id, q]) => (
                                                    <li key={id} className="flex items-center justify-between gap-2 py-1 border-b border-gray-100 last:border-0">
                                                        <span className="truncate">{itemNameById[id] || id}</span>
                                                        <span className="font-bold tabular-nums shrink-0">×{Number(q)}</span>
                                                    </li>
                                                ))}
                                        </ul>
                                    </div>
                                )}
                            </div>
                        );
                    })}
                </div>
                <div className="px-4 py-2 border-t border-gray-200 text-[10px] text-gray-500 text-center">
                    {isEs
                        ? `Mostrando hasta 100 pedidos más recientes.`
                        : `Showing up to 100 most-recent orders.`}
                </div>
            </div>
        </div>
        </ModalPortal>
    );
}


