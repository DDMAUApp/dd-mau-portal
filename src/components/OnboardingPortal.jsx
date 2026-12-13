// New-hire public portal — opened via /?onboard=TOKEN.
//
// Mobile-first. No auth, no PIN — the URL token IS the credential, which
// is why links expire (INVITE_TTL_DAYS = 30) and uploads happen straight
// to Storage with content-type + size validation.
//
// Flow when the page loads:
//   1. Pull /onboarding_invites/{token} — verify exists + not expired
//   2. Pull /onboarding_hires/{hireId} from the invite
//   3. Mark invite as opened (used = true, openedAt = now). Marking it
//      "used" doesn't disable it — the hire can return to the same URL
//      to keep filling in docs. "Used" just means "first opened".
//   4. Render the checklist. Hire fills forms / uploads files. Each
//      successful upload flips that doc's status to 'submitted' so the
//      admin sees progress live.
//
// Files go to:
//   onboarding/{hireId}/{docId}/{timestamp}_{filename}
//
// On final submit the hire taps "All done" and the parent hire record
// switches to AWAITING_REVIEW (derived) — admin reviews + approves.

import { useState, useEffect, useRef } from 'react';
import { db, storage, functions } from '../firebase';
import {
    doc, increment, collection, query, where, onSnapshot, runTransaction,
    getDoc as _fsGetDoc,
    updateDoc as _fsUpdateDoc,
} from 'firebase/firestore';
// 2026-08-11 — watchdog shadows (same pattern as Schedule/AdminPanel/chat).
// ROOT CAUSE of the "new hire's create-password link doesn't work" incident
// (Andres, 8 resets / 25 link opens): his iPhone's Firestore transport was
// wedged, so the create-password updateDoc HUNG silently for 3+ hours and
// then flushed late, clobbering every admin reset in between. The revive
// machinery (installFirestoreRevive) already runs in portal mode — but a
// write only triggers it when routed through watchdogWrite. Now every
// portal write self-heals instead of hanging forever.
import { watchdogWrite, watchdogRead } from '../data/firestoreRevive';
const getDoc = (...a) => watchdogRead(_fsGetDoc(...a));
const updateDoc = (...a) => watchdogWrite(_fsUpdateDoc(...a));
import { httpsCallable } from 'firebase/functions';
import { ref as sref, uploadBytes, getDownloadURL, listAll, getBytes } from 'firebase/storage';
import {
    DOC_STATUS, DOC_STATUS_META, ONBOARDING_DOCS,
    docsForHire, isHireMinor, hireProgressCounts,
    ID_DOC_TYPES, docDeadlineState, effectiveDocDescription,
    effectiveDaysFromHire, skipDocStatusWrite,
} from '../data/onboarding';
import { notifyAdmins } from '../data/notify';
import { hashPortalPassword, verifyPortalPassword, portalUnlockKey } from '../data/onboardingAuth';
import { logError } from '../data/logger';
import { lazy as reactLazy, Suspense as ReactSuspense } from 'react';
const OnboardingFillablePdf = reactLazy(() => import('./OnboardingFillablePdf'));
const OnboardingOfferLetter = reactLazy(() => import('./OnboardingOfferLetter'));
const OnboardingAcknowledgment = reactLazy(() => import('./OnboardingAcknowledgment'));
const OnboardingDirectDeposit = reactLazy(() => import('./OnboardingDirectDeposit'));

const INSTALL_NOTE_KEY = 'ddmau:onboardInstallSeen';

export default function OnboardingPortal({ token, language = 'en' }) {
    // Hire-record preferredLanguage can override the URL/parent language
    // — set during application→hire conversion when the applicant filled
    // their app in Spanish. We resolve it AFTER the hire record loads
    // (default is English on first paint; flips to ES once we see
    // preferredLanguage === 'es' on the hire doc).
    //
    // 2026-07-30 (Andrew: "i have alot of spanish speaking staff that try to
    // do the onboarding but since its in english its hard for them"). Until
    // now that hire-record value was the ONLY thing that could ever set the
    // language — this component renders BARE from App.jsx (no shell, no
    // header, auth bypassed), so there was no toggle anywhere on screen. A
    // hire who landed in English was stuck in English permanently.
    //
    // The measured damage: 19 of 20 real hire records had no
    // preferredLanguage at all and exactly zero had 'es', because only the
    // application→hire conversion ever wrote it and only one hire was ever
    // created that way. The entire Spanish translation of this portal — the
    // handbook, the wage/tip notice, the minor work rules — had effectively
    // never been displayed to anyone.
    //
    // `manualLang` is the hire's own choice and OUTRANKS the hire record, so
    // an admin who picks the wrong language at invite time can't trap them.
    // Persisted per-token so it survives the reloads this flow does after
    // each document submit.
    const langKey = `ddmau:onboardLang:${token || 'anon'}`;
    const [manualLang, setManualLang] = useState(() => {
        try {
            const v = localStorage.getItem(langKey);
            return v === 'es' || v === 'en' ? v : null;
        } catch { return null; }
    });
    const [resolvedLang, setResolvedLang] = useState(language);
    const chooseLang = (next) => {
        setManualLang(next);
        try { localStorage.setItem(langKey, next); } catch { /* private mode */ }
    };
    const activeLang = manualLang || resolvedLang;
    const isEs = activeLang === 'es';
    const tx = (en, es) => (isEs ? es : en);

    const [status, setStatus] = useState('loading');  // loading | ready | error | submitted
    const [errorMsg, setErrorMsg] = useState('');
    // 2026-12-09: links expire after 1 week — an expired link gets its own
    // screen with a "Send me a new link" button instead of a dead end.
    const [linkExpired, setLinkExpired] = useState(false);
    // 2026-12-12: removed from the staff list → link turned off (server
    // refuses it; an already-open page flips to this via the live sync).
    const [linkRevoked, setLinkRevoked] = useState(false);
    const [hire, setHire] = useState(null);
    const [hireId, setHireId] = useState(null);
    // Password gate: portal stays locked until the hire creates (first visit)
    // or enters their portal password. Session-scoped unlock so a reload in the
    // same session doesn't re-prompt.
    const [unlocked, setUnlocked] = useState(false);
    // Global doc-text overrides — admins can rewrite any ONBOARDING_DOCS
    // description from the "Doc text" admin tab. Map shape is
    // { [docId]: { en, es } }. Best-effort read; if the doc doesn't
    // exist (no overrides yet) we just fall back to the hardcoded
    // defaults in ONBOARDING_DOCS. One-shot getDoc — overrides change
    // rarely and a stale value for the duration of a single portal
    // session is fine. (No onSnapshot — would be a wasted realtime
    // subscription on the hire portal, which only lives for a few
    // minutes.)
    const [docOverrides, setDocOverrides] = useState({});
    useEffect(() => {
        let alive = true;
        (async () => {
            try {
                const snap = await getDoc(doc(db, 'config', 'onboarding_doc_text'));
                if (alive && snap.exists()) {
                    const data = snap.data() || {};
                    if (data.overrides && typeof data.overrides === 'object') {
                        setDocOverrides(data.overrides);
                    }
                }
            } catch (e) {
                // Non-fatal — hires just see the default descriptions.
                console.warn('doc-text overrides read failed', e);
            }
        })();
        return () => { alive = false; };
    }, []);

    useEffect(() => {
        let alive = true;
        (async () => {
            try {
                if (!token || token.length < 8) throw new Error('Invalid invite link.');

                // Two-path validation:
                //
                // PREFERRED — server-side via the `validateOnboardingInvite`
                // Cloud Function (AUDIT SEC-004 Phase A). Rate-limited per
                // IP, writes audit log, validates expiresAt server-side.
                //
                // FALLBACK — direct Firestore reads of /onboarding_invites
                // + /onboarding_hires. Same shape as the pre-SEC-004
                // implementation. Triggered when the Cloud Function call
                // fails with a "not-found / unavailable" error code,
                // which is what `httpsCallable` throws when the function
                // isn't deployed yet OR is mid-redeploy. This keeps
                // existing invite links working even if the function
                // deploy step hasn't been run (Andrew 2026-05-17 —
                // "i resent a onboarding link and when they clicked
                // on it doesnt work"). Direct reads stay open under the
                // current Firestore rules; closing them is Phase B.
                //
                // When the function returns a USER-FACING error
                // ("invalid or expired" — HttpsError code 'not-found'
                // from inv.expiresAt validation), we surface it
                // as-is — don't fall back, because the token really is
                // bad and the fallback would re-validate it the same way
                // and reach the same conclusion.
                let gotHireId = null;
                let hireData = null;

                async function tryCloudFunction() {
                    const callable = httpsCallable(functions, 'validateOnboardingInvite');
                    const res = await callable({ token });
                    return res?.data || {};
                }

                async function tryDirectReads() {
                    // Read the invite doc by token id.
                    const invSnap = await getDoc(doc(db, 'onboarding_invites', token));
                    if (!invSnap.exists()) {
                        throw new Error('This invite link is invalid or has expired.');
                    }
                    const inv = invSnap.data() || {};
                    if (inv.expiresAt && new Date(inv.expiresAt).getTime() < Date.now()) {
                        const err = new Error('This invite has expired. Ask your manager for a new link.');
                        err.expired = true;
                        throw err;
                    }
                    if (!inv.hireId) {
                        throw new Error('Invite is missing hire reference.');
                    }
                    const hireSnap = await getDoc(doc(db, 'onboarding_hires', inv.hireId));
                    if (!hireSnap.exists()) {
                        throw new Error('Hire record missing. Ask your manager.');
                    }
                    const hire = { id: hireSnap.id, ...hireSnap.data() };
                    if (hire.accessRevoked === true) {
                        const err = new Error('This onboarding link has been turned off. Ask your manager if you think this is a mistake.');
                        err.revoked = true;
                        throw err;
                    }
                    // Best-effort mark invite as opened (non-blocking).
                    if (!inv.used) {
                        updateDoc(doc(db, 'onboarding_invites', token), {
                            used: true,
                            openedAt: new Date().toISOString(),
                        }).catch(() => {});
                    }
                    return { hireId: inv.hireId, hire };
                }

                try {
                    const out = await tryCloudFunction();
                    gotHireId = out.hireId;
                    hireData = out.hire;
                } catch (cfErr) {
                    // Distinguish "function isn't deployed / unreachable"
                    // (fall back is safe) from "function ran and said this
                    // token is bad" (don't fall back — same answer).
                    //
                    // httpsCallable wraps errors as FunctionsError with a
                    // .code string. Codes that mean "service issue, try
                    // direct reads": internal, unavailable, deadline-
                    // exceeded, unauthenticated, cancelled. The code
                    // "functions/not-found" specifically means the
                    // server function doesn't exist (httpsCallable returns
                    // 404 when the function isn't deployed) — also a
                    // fallback case.
                    const code = String(cfErr?.code || '').toLowerCase();
                    const msg  = String(cfErr?.message || '').toLowerCase();
                    const isDeployIssue =
                        code.endsWith('not-found') && /function|service|deployed/.test(msg)
                        || code.endsWith('internal')
                        || code.endsWith('unavailable')
                        || code.endsWith('deadline-exceeded')
                        || code.endsWith('unauthenticated')
                        || code.endsWith('cancelled')
                        // httpsCallable surfaces 404 from a missing function
                        // as just "internal" with status 404. Also catch the
                        // generic "Could not reach" string.
                        || /404|not found|cors|network/.test(msg);
                    if (isDeployIssue) {
                        console.warn('validateOnboardingInvite unreachable — falling back to direct reads:', cfErr);
                        const out = await tryDirectReads();
                        gotHireId = out.hireId;
                        hireData = out.hire;
                    } else {
                        // Real token failure — rethrow so the outer
                        // catch surfaces the user-friendly message.
                        throw cfErr;
                    }
                }

                if (!gotHireId || !hireData) {
                    throw new Error('This invite link is invalid or has expired.');
                }
                if (!alive) return;
                setHire(hireData);
                setHireId(gotHireId);
                // Flip the portal to ES if the hire was converted from a
                // Spanish-filled application. URL/parent ?lang= still
                // overrides this if explicitly set.
                if (hireData.preferredLanguage && language === 'en') {
                    setResolvedLang(hireData.preferredLanguage);
                }
                setStatus('ready');

                // 2026-05-30 — Andrew: track when the hire opens their
                // onboarding link so the admin Onboarding tab can show
                // "Opened 5 min ago" / "Never opened" per row. Fields
                // are written to the hire doc (not the invite doc) so
                // the admin tab can render them directly from the
                // already-subscribed onboarding_hires snapshot — no
                // extra cross-doc lookup.
                //
                //   firstOpenedAt — ISO, set on first open only
                //   lastOpenedAt  — ISO, set on every open
                //   openCount     — incremented on every open
                //
                // Fire-and-forget: failure here must NOT block the
                // portal from rendering. Firestore rule allows this
                // (onboarding_hires update is wide open per the
                // current rules at firestore.rules:271).
                try {
                    const nowIso = new Date().toISOString();
                    const updates = {
                        lastOpenedAt: nowIso,
                        openCount: increment(1),
                    };
                    if (!hireData.firstOpenedAt) {
                        updates.firstOpenedAt = nowIso;
                    }
                    updateDoc(doc(db, 'onboarding_hires', gotHireId), updates)
                        .catch((e) => console.warn('open-tracking write failed:', e));
                } catch (e) { /* swallow — never block portal render */ }
            } catch (e) {
                if (!alive) return;
                setLinkExpired(!!(e?.expired || e?.details?.expired));
                setLinkRevoked(!!(e?.revoked || e?.details?.revoked));
                setStatus('error');
                // HttpsError messages come back as `e.message` already
                // user-friendly ("This invite has expired…" etc.).
                // Falls back to a generic message if something went
                // wrong unexpectedly.
                const msg = e?.message
                    || (typeof e === 'string' ? e : '')
                    || 'Could not load your invite. Please try again or ask your manager.';
                setErrorMsg(msg);
            }
        })();
        return () => { alive = false; };
    }, [token]);

    // Restore a same-session unlock so a reload doesn't re-prompt for the password.
    useEffect(() => {
        if (!hireId) return;
        try { if (sessionStorage.getItem(portalUnlockKey(hireId)) === '1') setUnlocked(true); } catch { /* ignore */ }
    }, [hireId]);

    // Live-sync the lock-relevant fields so an admin "Move to Complete" / "Move
    // back to active" (or an offer-letter edit) reflects instantly without the
    // hire reloading. Scoped to a few fields so it can't clobber the optimistic
    // checklist updates the child forms make.
    useEffect(() => {
        if (!hireId) return;
        const unsub = onSnapshot(doc(db, 'onboarding_hires', hireId), (snap) => {
            if (!snap.exists()) return;
            const d = snap.data();
            if (d.accessRevoked === true) { setLinkRevoked(true); setStatus('error'); return; }
            setHire((prev) => (prev ? { ...prev, status: d.status, offerLetterBody: d.offerLetterBody, portalAuth: d.portalAuth } : prev));
        }, () => { /* permission/transient — ignore */ });
        return () => unsub();
    }, [hireId]);

    // Bump a single doc's status. Called by child form/upload components.
    //
    // Fires an admin notification ONLY on the transition INTO SUBMITTED
    // status (and only the first time — repeated SUBMITTED writes for
    // the same doc are no-ops on the notification side because the tag
    // is `hire_doc_submitted:{hireId}:{docId}` and the OS dedupes by
    // tag).
    const setDocStatus = async (docId, next, extra = {}) => {
        if (!hireId) return;
        const prevStatus = (hire.checklist && hire.checklist[docId] && hire.checklist[docId].status) || DOC_STATUS.NEEDED;
        if (skipDocStatusWrite(prevStatus, next)) return;
        // A (re-)submission INVALIDATES any admin-side employer completion
        // (I-9 Section 2): the employer-completed PDF was drawn on top of the
        // PREVIOUS filled version (and the submit path already pruned it from
        // Storage), so the admin must redo the section against the new
        // submission. This write replaces the whole checklist.{docId} map, so
        // dropping the keys here deletes them in Firestore — which flips the
        // admin row back to the purple "Fill employer section" button.
        const prevEntry = { ...(hire.checklist?.[docId] || {}) };
        if (next === DOC_STATUS.SUBMITTED) {
            delete prevEntry.employerCompletedAt;
            delete prevEntry.employerCompletedBy;
            delete prevEntry.employerPdfHash;
            delete prevEntry.employerPdfPath;
        }
        const newChecklist = {
            ...(hire.checklist || {}),
            [docId]: { ...prevEntry, status: next, ...extra },
        };
        setHire({ ...hire, checklist: newChecklist });
        try {
            await updateDoc(doc(db, 'onboarding_hires', hireId), {
                [`checklist.${docId}`]: { ...prevEntry, status: next, ...extra },
                lastUpdate: new Date().toISOString(),
            });
        } catch (e) { console.warn('setDocStatus failed', e); }
        // Andrew 2026-05-21: "enzo only had 2 direct deposit doc to
        // turn in" yet got 6 pushes — 2 docs × 3 of Andrew's devices
        // (iPad/iPhone/Mac). The hire-level tag (set earlier today)
        // already collapses visible stacking down to one active
        // notification per device, but each device still rings once
        // per event = 6 dings.
        //
        // Decision: stop pushing for incremental doc submissions.
        // Admins get pushes for the bookends only — new application
        // (onboarding_application) and final certification
        // (onboarding_certified). Mid-stream progress is visible on
        // the Onboarding page (every hire's checklist + counts) so
        // there's no information loss; it just lives in-app instead
        // of on the lockscreen.
        //
        // If we ever want a "bell-drawer entry without a push" path,
        // see the silentPush flag approach: keep the /notifications
        // doc create, add silentPush:true, have dispatchNotification
        // skip FCM. For now nothing is created at all for incremental
        // submissions — keeps the change client-only (no Cloud
        // Function redeploy).
    };

    // Save a form-kind doc (personal info / emergency contact). Stores
    // the structured payload on the hire record itself + flips status.
    const saveForm = async (docId, payload) => {
        if (!hireId) return;
        const prevStatus = (hire.checklist && hire.checklist[docId] && hire.checklist[docId].status) || DOC_STATUS.NEEDED;
        const patch = {
            [`checklist.${docId}`]: {
                ...(hire.checklist?.[docId] || {}),
                status: DOC_STATUS.SUBMITTED,
                submittedAt: new Date().toISOString(),
            },
            lastUpdate: new Date().toISOString(),
        };
        if (docId === 'personal_info') patch.personal = payload;
        if (docId === 'emergency_contact') patch.emergencyContact = payload;
        setHire({
            ...hire,
            ...(docId === 'personal_info' ? { personal: payload } : {}),
            ...(docId === 'emergency_contact' ? { emergencyContact: payload } : {}),
            checklist: { ...(hire.checklist || {}), [docId]: { ...(hire.checklist?.[docId] || {}), status: DOC_STATUS.SUBMITTED, submittedAt: new Date().toISOString() } },
        });
        try { await updateDoc(doc(db, 'onboarding_hires', hireId), patch); }
        catch (e) { console.warn('saveForm failed', e); }
        // Andrew 2026-05-21: same decision as setDocStatus above —
        // no push for incremental doc submissions. Bookends only
        // (application + certification). See setDocStatus's comment
        // for the full reasoning.
    };

    // Fixed-position so it rides above every screen this component can
    // render — including the password gate, which is the FIRST thing a hire
    // sees. A switch that only appeared after unlock would still leave a
    // Spanish speaker staring at an English wall.
    //
    // Labels are deliberately NOT translated: "English" reads as English and
    // "Español" reads as Spanish to the person who needs each one. Someone
    // stuck in the wrong language must be able to recognize their way out.
    // An ELEMENT, not a component defined in render. Declaring
    // `const LangSwitch = () => …` here gives React a brand-new component
    // TYPE on every render, so it unmounts and remounts the whole button row
    // each time a Firestore snapshot lands — and a tap that arrives during a
    // remount is simply dropped. That's an intermittent failure for exactly
    // the person this control exists for: someone stuck in the wrong language
    // trying to tap their way out. As a plain element React reconciles it as
    // the same <div> and it never remounts.
    const langSwitch = (
        <div
            className="fixed right-2 z-50 flex gap-0.5 rounded-full bg-white/95 backdrop-blur border border-gray-300 shadow-md p-0.5"
            style={{ top: 'max(0.5rem, env(safe-area-inset-top))' }}
        >
            {[['en', '🇺🇸 English'], ['es', '🇲🇽 Español']].map(([code, label]) => (
                <button
                    key={code}
                    type="button"
                    onClick={() => chooseLang(code)}
                    aria-pressed={activeLang === code}
                    lang={code}
                    className={`px-2.5 py-1.5 rounded-full text-[11px] font-bold transition ${
                        activeLang === code
                            ? 'bg-dd-text text-white'
                            : 'text-gray-600 hover:bg-gray-100 active:scale-95'
                    }`}
                >
                    {label}
                </button>
            ))}
        </div>
    );

    if (status === 'loading') {
        return <CenterCard>
            {langSwitch}
            <p className="text-lg font-bold mb-1">{tx('Loading your onboarding…', 'Cargando tu onboarding…')}</p>
            <p className="text-xs text-gray-500">{tx('One sec.', 'Un segundo.')}</p>
        </CenterCard>;
    }
    if (status === 'error' && linkRevoked) {
        return <CenterCard>
            {langSwitch}
            <p className="text-4xl mb-2">🔒</p>
            <p className="text-lg font-bold text-gray-800 mb-1">{tx('This link has been turned off', 'Este enlace fue desactivado')}</p>
            <p className="text-sm text-gray-600">{tx('Ask your manager if you think this is a mistake.', 'Pregúntale a tu gerente si crees que es un error.')}</p>
        </CenterCard>;
    }
    if (status === 'error' && linkExpired) {
        return <CenterCard>
            {langSwitch}
            <ExpiredLinkPanel token={token} tx={tx} />
        </CenterCard>;
    }
    if (status === 'error') {
        return <CenterCard>
            {langSwitch}
            <p className="text-4xl mb-2">⚠️</p>
            <p className="text-lg font-bold text-red-700 mb-1">{tx('Link not valid', 'Enlace no válido')}</p>
            {/* errorMsg is the server's HttpsError text and only exists in
                English, so a Spanish speaker got an untranslated dead end here
                (caught while browser-testing the language switch). We can't
                translate arbitrary server text client-side — but the ACTION is
                always the same, so state that in their language underneath. */}
            <p className="text-sm text-gray-600">{errorMsg}</p>
            <p className="text-sm font-bold text-gray-700 mt-3">
                {tx('Ask your manager to send you a new link.',
                    'Pídele a tu gerente que te envíe un enlace nuevo.')}
            </p>
        </CenterCard>;
    }
    if (!hire) return null;
    // Password gate — the invite link alone isn't enough. First visit: the hire
    // creates a password; later visits require it. A forwarded/leaked link hits
    // this prompt instead of someone's tax forms.
    if (!unlocked) {
        return (
            <>
                {langSwitch}
                <OnboardingPasswordGate
                    hire={hire}
                    hireId={hireId}
                    isEs={isEs}
                    onUnlock={() => {
                        try { sessionStorage.setItem(portalUnlockKey(hireId), '1'); } catch { /* ignore */ }
                        setUnlocked(true);
                    }}
                />
            </>
        );
    }
    const docs = docsForHire(hire);
    const counts = hireProgressCounts(hire);
    const allDone = counts.total > 0 && counts.needed === 0 && counts.started === 0;
    // Locked = admin clicked "Move to Complete" in the dashboard. The
    // portal becomes read-only: every doc card hides its edit / upload /
    // submit affordances, file uploads still SHOW (so the hire can see
    // what they sent), and a banner up top explains the next step. Admin
    // toggles via "Move back to active" when the hire needs to redo
    // something (e.g. direct deposit bank change).
    const isLocked = hire.status === 'complete';

    // Andrew 2026-05-20 — "when new hire is done filling out the docs
    // the page says its all done but there is no done button that
    // appears so they can exit that page. there is sensitive data that
    // should be closed and a new window should something."
    //
    // Once the hire has signed the final certification, replace the
    // whole portal with a clean "you're done" exit screen. The doc
    // cards (which contain SSN-less but still sensitive PII — DOB,
    // address, signature copies, etc.) are hidden so a hire who hands
    // their phone to a manager or leaves the tab open isn't exposing
    // anything. A clear Done button tries window.close() first
    // (works when the tab was opened by JS like Apply → portal),
    // falls back to a hard navigation to '/' which hits the PIN lock
    // screen and clears any cached state.
    if (allDone && hire?.finalCertification?.signedAt) {
        return (
            <>
                {langSwitch}
                <CompletedExitCard
                    isEs={isEs}
                    hireName={hire.name?.split(' ')[0] || ''}
                    signedAt={hire.finalCertification.signedAt}
                    typedSignature={hire.finalCertification.typedSignature}
                />
            </>
        );
    }

    return (
        <div className="min-h-screen bg-dd-sage">
            {langSwitch}
            {/* Mobile-first column (max-w-lg = 512px) is right for the
                phones most hires use. On desktop (Andrew reviewing a
                hire's invite link from his laptop, or anyone opening
                the portal in a browser tab) the narrow column squeezed
                the embedded PDF previews down to mobile width and
                they were unreadable. md/lg breakpoints bump the
                container to ~896px so the US Letter PDFs render at
                their natural 1.4x rasterized size (~856 px) with a
                little gutter. PDFs stay scrollable inside their card,
                so the page doesn't grow unmanageably tall. */}
            <div className="max-w-lg md:max-w-4xl mx-auto p-3 sm:p-6 safe-top safe-bottom [--safe-top-base:0.75rem] [--safe-bottom-base:0.75rem] space-y-4">
                {/* Header */}
                <header className="text-center pt-4">
                    <p className="text-3xl mb-1">🍜</p>
                    <h1 className="text-2xl font-black text-dd-green-700">DD Mau</h1>
                    <p className="text-sm text-gray-700 mt-1">
                        {tx(`Welcome ${hire.name?.split(' ')[0] || ''}!`, `¡Bienvenido ${hire.name?.split(' ')[0] || ''}!`)}
                    </p>
                    <p className="text-xs text-gray-500 mt-0.5">
                        {tx('Finish your new-hire paperwork below. You can save and come back any time.',
                            'Termina tu papeleo de nueva contratación. Puedes guardar y volver luego.')}
                    </p>
                </header>

                {/* Locked banner — replaces the editable-flow message when
                    admin has marked this hire Complete. Hire can still
                    open each doc card to view their submissions but every
                    edit / upload / submit affordance is hidden. */}
                {isLocked && (
                    <div className="bg-green-50 border-2 border-green-300 rounded-2xl p-4 text-center">
                        <p className="text-3xl mb-1">🔒</p>
                        <p className="font-black text-green-800 text-sm">
                            {tx('Onboarding complete', 'Onboarding completo')}
                        </p>
                        <p className="text-[11px] text-green-700 mt-1">
                            {tx(
                                'Your paperwork is locked. You can still review what you submitted below. Need to update something (like direct deposit)? Ask your manager to unlock your portal.',
                                'Tu papeleo está bloqueado. Puedes revisar lo que enviaste abajo. ¿Necesitas actualizar algo (como depósito directo)? Pídele a tu gerente que desbloquee tu portal.',
                            )}
                        </p>
                    </div>
                )}

                {/* Progress strip */}
                <div className="bg-white rounded-2xl p-3 border border-gray-200 shadow-sm">
                    <div className="flex items-center justify-between mb-1">
                        <span className="text-xs font-bold text-gray-600 uppercase">{tx('Progress', 'Progreso')}</span>
                        <span className="text-xs font-bold text-dd-green-700">
                            {counts.approved + counts.submitted}/{counts.total} {tx('submitted', 'enviado')}
                        </span>
                    </div>
                    <div className="h-2 bg-gray-100 rounded-full overflow-hidden">
                        <div className="h-full bg-dd-green transition-all"
                             style={{ width: counts.total ? `${Math.round((counts.approved + counts.submitted) / counts.total * 100)}%` : '0%' }} />
                    </div>
                </div>

                {/* Doc cards */}
                <div className="space-y-2">
                    {docs.map(d => (
                        <DocCard key={d.id}
                            doc={d}
                            hire={hire}
                            hireId={hireId}
                            isEs={isEs}
                            isLocked={isLocked}
                            docOverrides={docOverrides}
                            onSaveForm={saveForm}
                            onSetStatus={setDocStatus}
                        />
                    ))}
                </div>

                {/* Final certification — appears once every required doc is
                    submitted/approved. Lets the hire formally attest that
                    everything they sent is accurate. Without this, the
                    portal just shows a green "🎉 done" banner; with it, we
                    capture a signed timestamp + ip-hash for the audit
                    record. Locked hires see only the celebration banner.
                    */}
                {allDone && !isLocked && (
                    <FinalCertification
                        hire={hire}
                        hireId={hireId}
                        isEs={isEs}
                        // Bubble the signed certification up so the parent's
                        // `hire` state reflects it immediately. The portal
                        // reads the hire with a one-shot getDoc (no snapshot
                        // listener), so without this the hire would sign the
                        // final certification and see NOTHING change — the
                        // CompletedExitCard (which hides their PII) only
                        // rendered after a manual page reload. Setting
                        // finalCertification here flips `allDone &&
                        // hire.finalCertification.signedAt` true on the next
                        // render and shows the Done/exit screen right away.
                        onCertified={(cert) => setHire(h => ({ ...h, finalCertification: cert }))}
                    />
                )}
                {allDone && isLocked && (
                    <div className="bg-green-50 border-2 border-green-200 rounded-2xl p-4 text-center">
                        <p className="text-3xl mb-1">🎉</p>
                        <p className="font-black text-green-800">{tx('Paperwork complete!', '¡Papeleo completo!')}</p>
                        <p className="text-xs text-green-700 mt-1">
                            {tx('Locked by your manager. Reach out if anything needs to change.',
                                'Bloqueado por tu gerente. Avísanos si algo necesita cambiar.')}
                        </p>
                    </div>
                )}

                {/* Privacy note */}
                <p className="text-[10px] text-center text-gray-400 px-3 pb-6">
                    {tx(
                        '🔒 Your info is encrypted in transit. Only DD Mau owners can see it.',
                        '🔒 Tu información viaja encriptada. Solo los dueños de DD Mau pueden verla.',
                    )}
                </p>
            </div>
        </div>
    );
}

// Expired-link screen (2026-12-09). The button asks the server to alert the
// owners/onboarding admins; a manager then resends a fresh link. Nothing about
// the hire is shown here — the expired token unlocks nothing.
function ExpiredLinkPanel({ token, tx }) {
    const [state, setState] = useState('idle'); // idle | sending | sent | error
    const ask = async () => {
        if (state === 'sending' || state === 'sent') return;
        setState('sending');
        try {
            await httpsCallable(functions, 'requestOnboardingLinkRenewal')({ token });
            setState('sent');
        } catch (e) {
            console.warn('renewal request failed', e);
            setState('error');
        }
    };
    return (
        <>
            <p className="text-4xl mb-2">⏰</p>
            <p className="text-lg font-bold text-amber-800 mb-1">{tx('This link has expired', 'Este enlace ha vencido')}</p>
            <p className="text-sm text-gray-600">
                {tx('Onboarding links work for 1 week. Your saved answers and documents are safe.',
                    'Los enlaces de onboarding funcionan por 1 semana. Tus respuestas y documentos guardados están seguros.')}
            </p>
            {state === 'sent' ? (
                <p className="text-sm font-bold text-green-700 mt-4">
                    {tx('✅ Your manager has been told. They will send you a new link soon.',
                        '✅ Le avisamos a tu gerente. Te enviará un enlace nuevo pronto.')}
                </p>
            ) : (
                <>
                    <button type="button" onClick={ask} disabled={state === 'sending'}
                        className="mt-4 w-full rounded-xl bg-green-700 text-white font-bold py-3 px-4 disabled:opacity-60">
                        {state === 'sending'
                            ? tx('Sending…', 'Enviando…')
                            : tx('Send me a new link', 'Envíenme un enlace nuevo')}
                    </button>
                    {state === 'error' && (
                        <p className="text-sm text-red-700 mt-2">
                            {tx('Could not send. Try again, or ask your manager for a new link.',
                                'No se pudo enviar. Intenta otra vez o pídele a tu gerente un enlace nuevo.')}
                        </p>
                    )}
                </>
            )}
        </>
    );
}

function CenterCard({ children }) {
    return (
        <div className="min-h-screen flex items-center justify-center bg-dd-sage p-4">
            <div className="max-w-sm w-full bg-white rounded-2xl border border-gray-200 shadow-sm p-6 text-center">
                {children}
            </div>
        </div>
    );
}

// OnboardingPasswordGate — first visit: the hire creates a password; later
// visits require it. Protects the portal from a forwarded/leaked invite link.
// Stored as a salted SHA-256 hash on the hire doc (never plaintext). If the hire
// forgets it, a manager resets it from the admin Onboarding tab.
export function OnboardingPasswordGate({ hire, hireId, isEs, onUnlock }) {
    const tx = (en, es) => (isEs ? es : en);
    const mode = hire?.portalAuth?.hash ? 'enter' : 'create';
    const [pw, setPw] = useState('');
    const [pw2, setPw2] = useState('');
    const [err, setErr] = useState('');
    const [busy, setBusy] = useState(false);
    // The password this visit tried to CREATE. Rodrigo 2026-12-02: on a weak
    // phone connection the save never confirmed, so the hire was stuck on
    // "Espera…" (or tried again with a NEW password). If the save lands
    // late, the live hire listener flips this screen to "enter" — when the
    // stored password is the one typed here, let them straight in.
    const createdPwRef = useRef(null);
    useEffect(() => {
        if (mode !== 'enter' || !createdPwRef.current) return;
        let alive = true;
        verifyPortalPassword(createdPwRef.current, hire.portalAuth).then((ok) => { if (ok && alive) onUnlock(); });
        return () => { alive = false; };
    }, [mode, hire?.portalAuth?.hash]); // eslint-disable-line react-hooks/exhaustive-deps

    const submit = async () => {
        setErr('');
        if (mode === 'create') {
            if (pw.length < 6) { setErr(tx('Use at least 6 characters.', 'Usa al menos 6 caracteres.')); return; }
            if (pw !== pw2) { setErr(tx('Passwords don\'t match.', 'Las contraseñas no coinciden.')); return; }
            setBusy(true);
            createdPwRef.current = pw;
            try {
                const portalAuth = await hashPortalPassword(pw);
                // A TRANSACTION, not a plain update: a plain write on a stuck
                // phone sits in the offline queue and can land HOURS later,
                // replacing a newer password or a manager's reset (Andres
                // 2026-08-11). A transaction never queues — it either saves
                // now or fails. Never leave the hire on "Please wait…"
                // forever: give it 20 s, then say what to do. If it commits
                // a little later the effect above still lets them in.
                const ref = doc(db, 'onboarding_hires', hireId);
                await Promise.race([
                    watchdogWrite(runTransaction(db, async (t) => { await t.get(ref); t.update(ref, { portalAuth }); })),
                    new Promise((_, rej) => setTimeout(() => rej(new Error('password save timed out (20s)')), 20000)),
                ]);
                onUnlock();
            } catch (e) {
                const slow = /timed out/.test(e?.message || '');
                setErr(slow
                    ? tx('Your connection is too slow to save right now. Check your Wi-Fi or mobile data, then tap the button again.',
                        'Tu conexión está muy lenta para guardar. Revisa tu Wi-Fi o datos móviles y vuelve a tocar el botón.')
                    : tx('Could not save. Check your connection and try again.', 'No se pudo guardar. Revisa tu conexión e intenta de nuevo.'));
                setBusy(false);
                logError({ error: e, severity: 'warning', feature: 'onboarding-password', meta: { hireId, step: 'create' } }).catch(() => {});
            }
        } else {
            setBusy(true);
            const ok = await verifyPortalPassword(pw, hire.portalAuth);
            if (ok) { onUnlock(); }
            else {
                setErr(tx('That isn\'t the password you created. Type the same one you made the first time — or ask your manager to reset it.',
                    'Esa no es la contraseña que creaste. Escribe la misma que hiciste la primera vez, o pídele a tu gerente que la reinicie.'));
                setBusy(false);
            }
        }
    };
    // When the password was made — so a returning hire knows this screen wants
    // the SAME password, not a new one.
    const madeAt = (() => {
        const t = hire?.portalAuth?.setAt ? new Date(hire.portalAuth.setAt) : null;
        if (!t || Number.isNaN(t.getTime())) return '';
        return t.toLocaleString(isEs ? 'es-US' : 'en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    })();

    return (
        <CenterCard>
            <div className="text-4xl mb-2">🔐</div>
            <h2 className="font-black text-dd-text text-lg mb-1">
                {mode === 'create'
                    ? tx('Create a password', 'Crea una contraseña')
                    : tx('Enter your password', 'Ingresa tu contraseña')}
            </h2>
            <p className="text-[12px] text-gray-500 mb-4">
                {mode === 'create'
                    ? tx('This protects your onboarding so only you can open it. You\'ll use it each time you come back.',
                        'Esto protege tu proceso para que solo tú puedas abrirlo. La usarás cada vez que regreses.')
                    : (madeAt
                        ? tx(`You already created a password on ${madeAt}. Type that same password (not a new one).`,
                            `Ya creaste una contraseña el ${madeAt}. Escribe esa misma contraseña (no una nueva).`)
                        : tx('Enter the password you created to continue.', 'Ingresa la contraseña que creaste para continuar.'))}
            </p>
            <input
                type="password"
                value={pw}
                onChange={(e) => setPw(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter' && mode === 'enter') submit(); }}
                autoComplete={mode === 'create' ? 'new-password' : 'current-password'}
                placeholder={tx('Password', 'Contraseña')}
                className="w-full text-base px-3 py-2.5 rounded-xl border-2 border-gray-200 focus:border-mint-500 outline-none mb-2"
            />
            {mode === 'create' && (
                <input
                    type="password"
                    value={pw2}
                    onChange={(e) => setPw2(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter') submit(); }}
                    autoComplete="new-password"
                    placeholder={tx('Confirm password', 'Confirma la contraseña')}
                    className="w-full text-base px-3 py-2.5 rounded-xl border-2 border-gray-200 focus:border-mint-500 outline-none mb-2"
                />
            )}
            {err && <p className="text-xs text-red-600 mb-2">{err}</p>}
            <button
                onClick={submit}
                disabled={busy || !pw}
                className="w-full py-3 rounded-xl bg-mint-700 text-white font-bold text-sm active:scale-95 disabled:opacity-50">
                {busy ? tx('Please wait…', 'Espera…')
                    : mode === 'create' ? tx('Create & continue', 'Crear y continuar')
                        : tx('Unlock', 'Desbloquear')}
            </button>
            {mode === 'enter' && (
                <p className="text-[11px] text-gray-400 mt-3">
                    {tx('Forgot it? Ask your manager to reset your onboarding password.',
                        '¿La olvidaste? Pídele a tu gerente que reinicie tu contraseña.')}
                </p>
            )}
        </CenterCard>
    );
}

// CompletedExitCard — shown to a hire AFTER they sign final cert.
// Hides all doc data + provides an explicit Done button. The button
// tries window.close() (works when the portal was opened from a JS
// window.open, e.g. Apply → portal handoff) and otherwise navigates
// to '/' which lands on the PIN lock screen and clears the visible
// sensitive data. Either way the hire isn't left staring at their
// own paperwork.
function CompletedExitCard({ isEs, hireName, signedAt, typedSignature }) {
    const tx = (en, es) => (isEs ? es : en);
    const handleDone = () => {
        // window.close() is a no-op on tabs not opened by JS — modern
        // browsers block it for security. We still attempt it (covers
        // tabs that WERE opened by JS), then immediately fall back to
        // a hard navigation. Using location.replace() so the back
        // button can't return to the sensitive paperwork view.
        try { window.close(); } catch {}
        try { window.location.replace('/'); } catch { window.location.href = '/'; }
    };
    return (
        <div className="min-h-screen flex items-center justify-center bg-dd-sage p-4 safe-top safe-bottom [--safe-top-base:1rem] [--safe-bottom-base:1rem]">
            <div className="max-w-md w-full bg-white rounded-3xl border-2 border-dd-green shadow-xl p-6 sm:p-8 text-center space-y-4">
                <p className="text-6xl">🎉</p>
                <h1 className="text-2xl font-black text-dd-green-700">
                    {tx(`Thanks ${hireName || ''}!`, `¡Gracias ${hireName || ''}!`).trim()}
                </h1>
                <p className="text-base font-bold text-dd-text">
                    {tx('Your onboarding is complete.', '¡Tu onboarding está completo!')}
                </p>
                <p className="text-sm text-gray-700">
                    {tx(
                        'Everything you signed has been sent to DD Mau. Your manager will reach out about your start date.',
                        'Todo lo que firmaste se envió a DD Mau. Tu gerente te contactará sobre tu fecha de inicio.',
                    )}
                </p>
                <div className="bg-amber-50 border border-amber-200 rounded-xl p-3 text-left">
                    <p className="text-[11px] text-amber-800 font-bold">
                        🔒 {tx('Why this page is now hidden', 'Por qué esta página ya no se ve')}
                    </p>
                    <p className="text-[11px] text-amber-700 mt-0.5 leading-snug">
                        {tx(
                            "Your personal info (W-4, I-9, ID, bank info) is no longer visible here. If you leave your phone behind or hand it to someone, your paperwork stays private.",
                            "Tu información personal (W-4, I-9, ID, banco) ya no se muestra aquí. Si dejas el teléfono o se lo das a alguien, tu papeleo se queda privado.",
                        )}
                    </p>
                </div>
                <button
                    onClick={handleDone}
                    className="w-full py-3.5 rounded-xl bg-dd-green text-white font-black text-base hover:bg-dd-green-700 active:scale-95 transition shadow-sm">
                    ✓ {tx('Done — close this page', 'Listo — cerrar esta página')}
                </button>
                <p className="text-[10px] text-gray-400 italic">
                    {tx('Signed', 'Firmado')} {signedAt?.slice(0, 10)} · {typedSignature}
                </p>
            </div>
        </div>
    );
}

// ── DocCard ───────────────────────────────────────────────────────────────
export function DocCard({ doc, hire, hireId, isEs, isLocked, docOverrides, onSaveForm, onSetStatus, hideExistingFiles = false }) {
    const tx = (en, es) => (isEs ? es : en);
    const state = (hire.checklist && hire.checklist[doc.id]) || {};
    const status = state.status || DOC_STATUS.NEEDED;
    const meta = DOC_STATUS_META[status];
    const [expanded, setExpanded] = useState(status === DOC_STATUS.NEEDED || status === DOC_STATUS.REJECTED);

    const isDone = status === DOC_STATUS.SUBMITTED || status === DOC_STATUS.APPROVED;
    // Deadline pill — "Due in N days" / "Due today" / "Overdue Nd",
    // computed from hire.hireDate + the effective days (per-hire
    // override → global override → hardcoded daysFromHire). Hidden
    // once the file's in (status submitted/approved) so it doesn't
    // nag the hire after the work is done.
    const effectiveDays = effectiveDaysFromHire(doc, {
        hireChecklistEntry: state,
        globalOverrides: docOverrides,
    });
    const deadline = isDone
        ? { kind: 'none' }
        : docDeadlineState({ ...doc, daysFromHire: effectiveDays }, hire?.hireDate);
    // Effective description — per-hire override → global override →
    // hardcoded default. Lets the admin tailor wording per hire
    // (one-off notes) and also globally (universal rules like "30
    // days from hire" on Hep A) without code changes.
    const description = effectiveDocDescription(doc, {
        hireChecklistEntry: state,
        globalOverrides: docOverrides,
        language: isEs ? 'es' : 'en',
    });

    // Look up BOTH kinds of admin-uploaded templates for this doc:
    //
    //   • mode='fillable' — admin placed fields on the PDF; hire fills
    //     them in-browser. If one exists, it OVERRIDES the built-in
    //     handler for this doc.kind. Admin upload always wins so that
    //     a custom Direct Deposit (or anything else) PDF the admin
    //     uploaded is what the hire actually sees — not the generic
    //     built-in form. (Andrew 2026-05-19 — "I added a Direct
    //     Deposit form and when I send out the onboarding it's just
    //     a fill out for not my actual doc. the template edit is
    //     not working.")
    //
    //   • mode='reference' — admin uploads a PDF for the hire to
    //     download/print/fill offline + upload back. Independent of
    //     kind; renders as a download chip above whatever input the
    //     hire normally uses.
    const [refTemplate, setRefTemplate] = useState(null);
    const [fillableTemplate, setFillableTemplate] = useState(null);
    useEffect(() => {
        // LIVE subscription (was a one-shot getDocs). Andrew 2026-07-09:
        // "any time i update a template it should be a live update where
        // the docs the new hire already ha[s] should be updated as well."
        // An already-open portal now reflects a template save immediately —
        // no re-invite, no reload. Deleting a template also reverts the doc
        // to its built-in handler live (bestFill/bestRef go null).
        let alive = true;
        const unsub = onSnapshot(
            query(
                collection(db, 'onboarding_templates'),
                where('forDocId', '==', doc.id),
            ),
            (snap) => {
                // Pick the best template per mode. "Best" = language match
                // first, then most-recently-updated.
                //
                // 2026-07-30 — templates gained a `language` field so an
                // official Spanish edition of a form (e.g. IRS Formulario
                // W-4(SP)) can be served only to Spanish-language hires.
                // Ranking, highest first:
                //   2  language exactly matches this hire
                //   1  'any' / missing — a universal template. EVERY template
                //      uploaded before this field existed lands here, so
                //      nothing about the current setup changes.
                //   0  tagged for the OTHER language — never served. Handing
                //      an English hire a Spanish tax form is worse than
                //      falling through to the built-in handler, so these are
                //      dropped rather than used as a last resort.
                const wantLang = isEs ? 'es' : 'en';
                const rank = (t) => {
                    const l = t.language || 'any';
                    if (l === wantLang) return 2;
                    if (l === 'any') return 1;
                    return 0;
                };
                const beats = (cand, cur) => {
                    if (!cur) return true;
                    const rc = rank(cand), rr = rank(cur);
                    if (rc !== rr) return rc > rr;
                    return (cur.updatedAt || '') < (cand.updatedAt || '');
                };
                let bestRef = null;
                let bestFill = null;
                snap.forEach(d => {
                    const data = { id: d.id, ...d.data() };
                    if (rank(data) === 0) return;   // wrong language — skip
                    if (data.mode === 'reference') {
                        if (beats(data, bestRef)) bestRef = data;
                    } else if (data.mode === 'fillable' || !data.mode) {
                        // Default to 'fillable' if mode is missing — templates
                        // created before the mode field existed.
                        if (beats(data, bestFill)) bestFill = data;
                    }
                });
                // No URL fetch for fillable — OnboardingFillablePdf opens the
                // storage path itself via getBytes (its existing pattern).
                setFillableTemplate(bestFill);
                if (bestRef) {
                    getDownloadURL(sref(storage, bestRef.storagePath))
                        .then((url) => { if (alive) setRefTemplate({ ...bestRef, url }); })
                        .catch(() => {});
                } else {
                    setRefTemplate(null);
                }
            },
            () => { /* permission/transient — same silent behavior as before */ },
        );
        return () => { alive = false; unsub(); };
        // isEs is a real dependency now — flipping the language switch has to
        // re-pick the template, or a hire who switches to Spanish would keep
        // whatever edition was chosen on first render.
    }, [doc.id, isEs]);

    return (
        <div className={`bg-white rounded-2xl border ${
            status === DOC_STATUS.REJECTED ? 'border-red-300' :
            isDone ? 'border-green-200' : 'border-gray-200'
        } shadow-sm overflow-hidden`}>
            <button onClick={() => setExpanded(!expanded)}
                className="w-full p-3 flex items-center gap-3 text-left active:bg-gray-50">
                <span className="text-2xl flex-shrink-0">{doc.emoji}</span>
                <div className="flex-1 min-w-0">
                    <div className="font-bold text-sm text-gray-900 flex items-center gap-2 flex-wrap">
                        {isEs ? doc.es : doc.en}
                        {doc.required && (
                            <span className="text-[9px] font-bold px-1.5 py-0.5 rounded bg-red-50 text-red-700 border border-red-200">
                                {tx('REQUIRED', 'REQUERIDO')}
                            </span>
                        )}
                        {deadline.kind !== 'none' && (
                            <span className={`text-[9px] font-bold px-1.5 py-0.5 rounded border ${deadline.tone}`}>
                                ⏱ {isEs ? deadline.labelEs : deadline.label}
                            </span>
                        )}
                    </div>
                    <div className="flex items-center gap-1.5 mt-0.5 flex-wrap">
                        <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded border ${meta.tone}`}>
                            {meta.emoji} {isEs ? meta.es : meta.en}
                        </span>
                    </div>
                </div>
                <span className="text-gray-400">{expanded ? '▴' : '▾'}</span>
            </button>
            {expanded && (
                <div className="p-3 border-t border-gray-100 bg-gray-50/50">
                    <p className="text-xs text-gray-600 mb-3 whitespace-pre-wrap">{description}</p>
                    {refTemplate && (
                        <div className="mb-3 p-2 rounded bg-amber-50 border border-amber-200 flex items-center gap-2">
                            <span className="text-lg flex-shrink-0">📎</span>
                            <div className="flex-1 min-w-0">
                                <p className="text-[11px] font-bold text-amber-900 truncate">
                                    {tx('Reference from manager', 'Referencia del gerente')}
                                </p>
                                <p className="text-[10px] text-amber-800 truncate">{refTemplate.name}</p>
                            </div>
                            <a href={refTemplate.url} target="_blank" rel="noopener noreferrer"
                                className="text-[10px] px-2 py-1 rounded bg-amber-600 text-white font-bold hover:bg-amber-700 flex-shrink-0">
                                {tx('View / Download', 'Ver / Descargar')}
                            </a>
                        </div>
                    )}
                    {state.note && status === DOC_STATUS.REJECTED && (
                        <div className="mb-2 p-2 rounded bg-red-50 border border-red-200">
                            <p className="text-[11px] font-bold text-red-800">
                                {tx('Manager note:', 'Nota del gerente:')}
                            </p>
                            <p className="text-[11px] text-red-700">{state.note}</p>
                        </div>
                    )}
                    {/* Admin-uploaded fillable template ALWAYS overrides
                        the kind-specific built-in handler. If an admin
                        uploaded a custom PDF for this doc with field
                        positions, that's what the hire sees — not the
                        generic form / DirectDeposit / Acknowledgment
                        component the doc.kind would otherwise route to. */}
                    {fillableTemplate ? (
                        <ReactSuspense fallback={<p className="text-xs text-gray-500 italic">Loading template…</p>}>
                            <OnboardingFillablePdf
                                docDef={doc}
                                hire={hire}
                                hireId={hireId}
                                isEs={isEs}
                                isLocked={isLocked}
                                onSubmitted={(extra) => onSetStatus(doc.id, DOC_STATUS.SUBMITTED, { submittedAt: new Date().toISOString(), ...(extra || {}) })}
                                onStart={() => onSetStatus(doc.id, DOC_STATUS.STARTED)} />
                        </ReactSuspense>
                    ) : doc.kind === 'form' ? (
                        <FormInputs
                            docId={doc.id}
                            initial={
                                doc.id === 'personal_info' ? (hire.personal || {}) :
                                doc.id === 'emergency_contact' ? (hire.emergencyContact || {}) : {}
                            }
                            isEs={isEs}
                            isLocked={isLocked}
                            onSave={(payload) => onSaveForm(doc.id, payload)}
                        />
                    ) : doc.kind === 'offer_letter' ? (
                        <ReactSuspense fallback={<p className="text-xs text-gray-500 italic">Loading letter…</p>}>
                            <OnboardingOfferLetter
                                hire={hire}
                                hireId={hireId}
                                isEs={isEs}
                                isLocked={isLocked}
                                onSubmitted={() => onSetStatus(doc.id, DOC_STATUS.SUBMITTED, { submittedAt: new Date().toISOString() })}
                                onStart={() => onSetStatus(doc.id, DOC_STATUS.STARTED)} />
                        </ReactSuspense>
                    ) : doc.kind === 'template' ? (
                        <ReactSuspense fallback={<p className="text-xs text-gray-500 italic">Loading template…</p>}>
                            <OnboardingFillablePdf
                                docDef={doc}
                                hire={hire}
                                hireId={hireId}
                                isEs={isEs}
                                isLocked={isLocked}
                                onSubmitted={(extra) => onSetStatus(doc.id, DOC_STATUS.SUBMITTED, { submittedAt: new Date().toISOString(), ...(extra || {}) })}
                                onStart={() => onSetStatus(doc.id, DOC_STATUS.STARTED)} />
                        </ReactSuspense>
                    ) : doc.kind === 'acknowledgment' ? (
                        <ReactSuspense fallback={<p className="text-xs text-gray-500 italic">Loading policy…</p>}>
                            <OnboardingAcknowledgment
                                docDef={doc}
                                hire={hire}
                                hireId={hireId}
                                isEs={isEs}
                                isLocked={isLocked}
                                onSubmitted={() => onSetStatus(doc.id, DOC_STATUS.SUBMITTED, { submittedAt: new Date().toISOString() })}
                                onStart={() => onSetStatus(doc.id, DOC_STATUS.STARTED)} />
                        </ReactSuspense>
                    ) : doc.kind === 'direct_deposit' ? (
                        <ReactSuspense fallback={<p className="text-xs text-gray-500 italic">Loading…</p>}>
                            <OnboardingDirectDeposit
                                docDef={doc}
                                hire={hire}
                                hireId={hireId}
                                isEs={isEs}
                                isLocked={isLocked}
                                onSubmitted={() => onSetStatus(doc.id, DOC_STATUS.SUBMITTED, { submittedAt: new Date().toISOString() })}
                                onStart={() => onSetStatus(doc.id, DOC_STATUS.STARTED)} />
                        </ReactSuspense>
                    ) : doc.kind === 'id' ? (
                        <IdDocUpload
                            doc={doc}
                            hireId={hireId}
                            isEs={isEs}
                            isLocked={isLocked}
                            currentLabel={(hire.checklist?.[doc.id]?.idType) || ''}
                            hideExistingFiles={hideExistingFiles}
                            onUploaded={(idType) => onSetStatus(doc.id, DOC_STATUS.SUBMITTED, { submittedAt: new Date().toISOString(), idType })}
                            onStart={() => onSetStatus(doc.id, DOC_STATUS.STARTED)}
                        />
                    ) : (
                        <FileUpload
                            doc={doc}
                            hideExistingFiles={hideExistingFiles}
                            hireId={hireId}
                            isEs={isEs}
                            isLocked={isLocked}
                            onUploaded={() => onSetStatus(doc.id, DOC_STATUS.SUBMITTED, { submittedAt: new Date().toISOString() })}
                            onStart={() => onSetStatus(doc.id, DOC_STATUS.STARTED)}
                        />
                    )}
                </div>
            )}
        </div>
    );
}

// ── FormInputs ────────────────────────────────────────────────────────────
// Personal info + Emergency contact use this. Schema is hardcoded per docId.
function FormInputs({ docId, initial, isEs, isLocked, onSave }) {
    const tx = (en, es) => (isEs ? es : en);
    // NOTE — SSN is intentionally NOT collected here. It would otherwise
    // sit in Firestore as plaintext (the doc is server-readable since we
    // don't have per-user Firebase Auth yet). The hire types SSN directly
    // into the W-4 form fields, where it ends up only inside the resulting
    // PDF in Storage (path-obscured, not enumerable). Phase 2: per-user
    // Auth + custom claims will let us hold SSN in Firestore safely.
    const fields = docId === 'personal_info' ? [
        { id: 'legalName',   en: 'Legal name',           es: 'Nombre legal',           type: 'text', required: true },
        { id: 'dob',         en: 'Date of birth',         es: 'Fecha de nacimiento',    type: 'date', required: true },
        { id: 'phone',       en: 'Phone',                 es: 'Teléfono',               type: 'tel',  required: true },
        { id: 'email',       en: 'Email',                 es: 'Correo',                 type: 'email' },
        { id: 'addressLine', en: 'Address',               es: 'Dirección',              type: 'text', required: true },
        { id: 'city',        en: 'City',                  es: 'Ciudad',                 type: 'text', required: true },
        { id: 'state',       en: 'State',                 es: 'Estado',                 type: 'text', required: true },
        { id: 'zip',         en: 'ZIP',                   es: 'Código postal',          type: 'text', required: true },
    ] : [
        { id: 'name',        en: 'Contact name',          es: 'Nombre del contacto',    type: 'text', required: true },
        { id: 'relation',    en: 'Relationship',          es: 'Parentesco',             type: 'text', required: true },
        { id: 'phone',       en: 'Phone',                 es: 'Teléfono',               type: 'tel',  required: true },
        { id: 'altPhone',    en: 'Alternate phone',       es: 'Teléfono alternativo',   type: 'tel' },
    ];
    const [values, setValues] = useState(() => {
        const v = {};
        fields.forEach(f => { v[f.id] = initial[f.id] || ''; });
        return v;
    });
    const [saving, setSaving] = useState(false);
    const ok = fields.every(f => !f.required || (values[f.id] || '').trim().length > 0);
    const submit = async (e) => {
        e.preventDefault();
        if (!ok) return;
        setSaving(true);
        try { await onSave(values); }
        finally { setSaving(false); }
    };
    return (
        <form onSubmit={submit} className="space-y-2">
            {fields.map(f => (
                <label key={f.id} className="block">
                    <span className="text-[11px] font-bold uppercase text-gray-500">
                        {isEs ? f.es : f.en}{f.required ? ' *' : ''}
                    </span>
                    <input
                        type={f.type}
                        value={values[f.id]}
                        onChange={(e) => setValues({ ...values, [f.id]: e.target.value })}
                        required={f.required}
                        disabled={isLocked}
                        readOnly={isLocked}
                        className={`mt-0.5 w-full border rounded-lg px-3 py-2 text-sm ${
                            isLocked ? 'border-gray-200 bg-gray-50 text-gray-600' : 'border-gray-300'
                        }`} />
                </label>
            ))}
            {/* Locked = hire was moved to the Complete folder by admin.
                Hide Save entirely; values are read-only just above. */}
            {!isLocked && (
                <button type="submit" disabled={!ok || saving}
                    className="w-full mt-2 py-2.5 rounded-lg bg-dd-green text-white font-bold disabled:opacity-50">
                    {saving ? tx('Saving…', 'Guardando…') : tx('Save', 'Guardar')}
                </button>
            )}
        </form>
    );
}

// ── UploadedFilesList ─────────────────────────────────────────────────────
// Shared helper used by FileUpload and IdDocUpload (and could power any
// other Storage-backed doc kind). Lists what's currently in
// `onboarding/{hireId}/{docId}/` so the hire can SEE what they already
// uploaded — fixes the "upload doesn't show as uploaded" complaint where
// the button just reverted to its idle label with no confirmation.
//
// Re-runs whenever `refreshKey` changes (parent bumps after each upload)
// so a fresh photo appears in the list immediately.
function UploadedFilesList({ hireId, docId, refreshKey, isEs }) {
    const tx = (en, es) => (isEs ? es : en);
    const [files, setFiles] = useState([]);
    const [loading, setLoading] = useState(true);
    useEffect(() => {
        let alive = true;
        (async () => {
            setLoading(true);
            try {
                const folderRef = sref(storage, `onboarding/${hireId}/${docId}`);
                const list = await listAll(folderRef);
                // Resolve download URLs in parallel. <img src=URL> bypasses
                // CORS (image element loads aren't preflighted), so this
                // works from the public token-gated portal.
                const resolved = await Promise.all(list.items.map(async (item) => {
                    try {
                        const url = await getDownloadURL(item);
                        return { name: item.name, fullPath: item.fullPath, url };
                    } catch { return null; }
                }));
                if (!alive) return;
                // Sort newest first — filenames start with timestamp so
                // lexicographic descending == reverse-chronological.
                setFiles(resolved.filter(Boolean).sort((a, b) => b.name.localeCompare(a.name)));
            } catch (e) {
                console.warn('list uploaded files failed', e);
                if (alive) setFiles([]);
            } finally {
                if (alive) setLoading(false);
            }
        })();
        return () => { alive = false; };
    }, [hireId, docId, refreshKey]);

    if (loading) return <p className="text-[11px] text-gray-500 italic py-1">{tx('Checking uploads…', 'Revisando subidas…')}</p>;
    if (files.length === 0) return null;
    return (
        <div className="p-2 rounded-lg bg-green-50 border-2 border-green-300">
            <p className="text-[11px] font-bold text-green-800 mb-1">
                ✓ {files.length} {tx(`file${files.length === 1 ? '' : 's'} uploaded`, `archivo${files.length === 1 ? '' : 's'} subido${files.length === 1 ? '' : 's'}`)}
            </p>
            <div className="grid grid-cols-3 gap-1.5">
                {files.map(f => {
                    const isPdf = /\.pdf$/i.test(f.name);
                    return (
                        <a key={f.fullPath} href={f.url} target="_blank" rel="noopener noreferrer"
                            className="block bg-white rounded border border-green-200 overflow-hidden aspect-square relative hover:border-green-500 active:scale-95">
                            {isPdf ? (
                                <div className="w-full h-full flex flex-col items-center justify-center bg-red-50 text-red-700">
                                    <span className="text-2xl">📄</span>
                                    <span className="text-[9px] font-bold">PDF</span>
                                </div>
                            ) : (
                                <img src={f.url} alt={f.name} className="w-full h-full object-cover" />
                            )}
                        </a>
                    );
                })}
            </div>
            <p className="text-[10px] text-green-700 italic mt-1">
                {tx('Tap a thumbnail to view. Add more below if needed.',
                    'Toca una miniatura para ver. Agrega más abajo si necesitas.')}
            </p>
        </div>
    );
}

// ── FileUpload ────────────────────────────────────────────────────────────
function FileUpload({ doc, hireId, isEs, isLocked, onUploaded, onStart, hideExistingFiles = false }) {
    const tx = (en, es) => (isEs ? es : en);
    const inputRef = useRef(null);
    const [uploading, setUploading] = useState(false);
    const [progress, setProgress] = useState(0);
    const [err, setErr] = useState('');
    // Bump every time a new upload finishes — drives UploadedFilesList to
    // re-list the Storage folder so the just-added file shows immediately
    // instead of waiting for a page reload.
    const [refreshKey, setRefreshKey] = useState(0);

    const handleFiles = async (filesList) => {
        const files = Array.from(filesList || []);
        if (files.length === 0) return;
        setErr('');
        setUploading(true);
        setProgress(0);
        onStart?.();
        try {
            for (let i = 0; i < files.length; i++) {
                const f = files[i];
                if (f.size > 10 * 1024 * 1024) {
                    throw new Error(tx('File too large (max 10 MB): ', 'Archivo muy grande (máx 10 MB): ') + f.name);
                }
                if (!/^image\/|^application\/pdf$/.test(f.type)) {
                    throw new Error(tx('Only photos or PDFs allowed: ', 'Solo fotos o PDFs: ') + f.name);
                }
                const safeName = `${Date.now()}_${i}_${f.name.replace(/[^a-z0-9._-]+/gi, '_')}`;
                const path = `onboarding/${hireId}/${doc.id}/${safeName}`;
                await uploadBytes(sref(storage, path), f, { contentType: f.type });
                setProgress(Math.round(((i + 1) / files.length) * 100));
            }
            onUploaded?.();
            setRefreshKey(k => k + 1);
        } catch (e) {
            console.error('upload failed', e);
            setErr(e.message || String(e));
        } finally {
            setUploading(false);
        }
    };

    return (
        <div className="space-y-2">
            {!hideExistingFiles && <UploadedFilesList hireId={hireId} docId={doc.id} refreshKey={refreshKey} isEs={isEs} />}
            {!isLocked && (
                <>
                    <input ref={inputRef} type="file"
                        accept="image/*,application/pdf"
                        multiple
                        onChange={(e) => handleFiles(e.target.files)}
                        disabled={uploading}
                        className="hidden" />
                    <button
                        type="button"
                        onClick={() => inputRef.current?.click()}
                        disabled={uploading}
                        className="w-full py-4 rounded-xl border-2 border-dashed border-dd-green/40 bg-white text-dd-green-700 font-bold text-sm hover:bg-dd-sage-50 active:scale-95 disabled:opacity-60 disabled:cursor-not-allowed">
                        {uploading ? (
                            <span>{tx(`Uploading ${progress}%…`, `Subiendo ${progress}%…`)}</span>
                        ) : (
                            <span>📸 {tx('Take photo / upload', 'Tomar foto / subir')}</span>
                        )}
                    </button>
                    <p className="text-[10px] text-gray-500 text-center">
                        {tx('Photos (JPG/PNG/HEIC) or PDF. Max 10 MB each. You can pick multiple.',
                            'Fotos (JPG/PNG/HEIC) o PDF. Máx 10 MB cada uno. Puedes elegir varios.')}
                    </p>
                    {err && <p className="text-[11px] text-red-600">{err}</p>}
                </>
            )}
        </div>
    );
}

// ── IdDocUpload ───────────────────────────────────────────────────────────
// Generic "any acceptable ID" slot. Hire labels the doc (driver's license,
// passport, etc.) and uploads a photo. Two of these slots cover the
// I-9 "List A" or "List B + C" requirement without forcing a hardcoded
// type per slot.
function IdDocUpload({ doc, hireId, isEs, isLocked, currentLabel, onUploaded, onStart, hideExistingFiles = false }) {
    const tx = (en, es) => (isEs ? es : en);
    const [idType, setIdType] = useState(currentLabel || '');
    const [otherText, setOtherText] = useState('');
    const inputRef = useRef(null);
    const [uploading, setUploading] = useState(false);
    const [err, setErr] = useState('');
    const [refreshKey, setRefreshKey] = useState(0);

    const handleFiles = async (filesList) => {
        const files = Array.from(filesList || []);
        if (files.length === 0) return;
        if (!idType) {
            setErr(tx('Pick the ID type first.', 'Elige el tipo de identificación primero.'));
            return;
        }
        setErr('');
        setUploading(true);
        onStart?.();
        try {
            const finalLabel = idType === 'other' && otherText.trim() ? `other:${otherText.trim()}` : idType;
            for (let i = 0; i < files.length; i++) {
                const f = files[i];
                if (f.size > 10 * 1024 * 1024) {
                    throw new Error(tx('File too large (max 10 MB).', 'Archivo muy grande (máx 10 MB).'));
                }
                if (!/^image\/|^application\/pdf$/.test(f.type)) {
                    throw new Error(tx('Photos or PDFs only.', 'Solo fotos o PDFs.'));
                }
                const safeName = `${finalLabel.replace(/[^a-z0-9_-]+/gi, '_')}_${Date.now()}_${i}_${f.name.replace(/[^a-z0-9._-]+/gi, '_')}`;
                const path = `onboarding/${hireId}/${doc.id}/${safeName}`;
                await uploadBytes(sref(storage, path), f, { contentType: f.type });
            }
            onUploaded?.(finalLabel);
            setRefreshKey(k => k + 1);
        } catch (e) {
            console.error(e);
            setErr(e.message || String(e));
        } finally {
            setUploading(false);
        }
    };

    return (
        <div className="space-y-2">
            {!hideExistingFiles && <UploadedFilesList hireId={hireId} docId={doc.id} refreshKey={refreshKey} isEs={isEs} />}
            {!isLocked && (
                <>
                    <label className="block">
                        <span className="text-[11px] font-bold uppercase text-gray-500">
                            {tx('Which type of ID is this?', '¿Qué tipo de identificación es?')}
                        </span>
                        <select value={idType} onChange={e => setIdType(e.target.value)}
                            className="mt-0.5 w-full border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white">
                            <option value="">{tx('Pick one…', 'Elige uno…')}</option>
                            {ID_DOC_TYPES.map(t => (
                                <option key={t.id} value={t.id}>{isEs ? t.es : t.en}</option>
                            ))}
                        </select>
                    </label>
                    {idType === 'other' && (
                        <input value={otherText} onChange={e => setOtherText(e.target.value)}
                            placeholder={tx('Describe the document', 'Describe el documento')}
                            className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm" />
                    )}
                    <input ref={inputRef} type="file" accept="image/*,application/pdf" multiple
                        onChange={e => handleFiles(e.target.files)} disabled={uploading} className="hidden" />
                    <button type="button" onClick={() => inputRef.current?.click()} disabled={uploading || !idType}
                        className="w-full py-4 rounded-xl border-2 border-dashed border-dd-green/40 bg-white text-dd-green-700 font-bold text-sm hover:bg-dd-sage-50 active:scale-95 disabled:opacity-60 disabled:cursor-not-allowed">
                        {uploading ? tx('Uploading…', 'Subiendo…') : tx('📸 Take photo / upload', '📸 Tomar foto / subir')}
                    </button>
                    <p className="text-[10px] text-gray-500 text-center">
                        {tx('Front and back if it\'s a card. Multiple files OK.',
                            'Frente y reverso si es tarjeta. Varios archivos OK.')}
                    </p>
                    {err && <p className="text-[11px] text-red-600">{err}</p>}
                </>
            )}
        </div>
    );
}

// ── FinalCertification ────────────────────────────────────────────────────
// Closes the loop after the hire's submitted every required doc. They
// attest in one place that everything they sent is true and complete,
// we capture an audit-defensible signature record (timestamp, user-
// agent, ip-hash), and the hire record gets `finalCertification` so the
// admin's Move-to-Complete button has positive confirmation that the
// hire reviewed their full submission.
function FinalCertification({ hire, hireId, isEs, onCertified }) {
    const tx = (en, es) => (isEs ? es : en);
    const [agree1, setAgree1] = useState(false);
    const [agree2, setAgree2] = useState(false);
    const [typedSignature, setTypedSignature] = useState('');
    const [submitting, setSubmitting] = useState(false);
    const [err, setErr] = useState('');
    const legalName = hire?.personal?.legalName || hire?.name || '';
    const cert = hire?.finalCertification;
    const alreadyCertified = !!(cert && cert.signedAt);

    const sigOk = typedSignature.trim().length > 1 &&
                  typedSignature.trim().toLowerCase() === legalName.trim().toLowerCase();
    const canSubmit = agree1 && agree2 && sigOk && !submitting;

    const submit = async () => {
        if (!canSubmit) return;
        setSubmitting(true);
        setErr('');
        try {
            // SHA-256 hash of UA+timestamp for audit defensibility. Never
            // store raw IP; only the hash. Matches the pattern used by
            // the apply form + acknowledgment docs.
            let ipHash = '';
            try {
                const bytes = new TextEncoder().encode(navigator.userAgent + '|' + Date.now());
                const buf = await crypto.subtle.digest('SHA-256', bytes);
                ipHash = Array.from(new Uint8Array(buf))
                    .map(b => b.toString(16).padStart(2, '0')).join('');
            } catch {}
            const certPayload = {
                typedSignature: typedSignature.trim(),
                signedAt: new Date().toISOString(),
                userAgent: (navigator.userAgent || '').slice(0, 200),
                ipHash,
            };
            await updateDoc(doc(db, 'onboarding_hires', hireId), {
                finalCertification: certPayload,
            });
            // Tell the portal the hire just certified so it can render the
            // CompletedExitCard immediately (one-shot getDoc means there's
            // no snapshot to pick this up otherwise). See the onCertified
            // prop comment at the FinalCertification call site.
            onCertified?.(certPayload);
            // Tell admins the hire is ready for final review + lock.
            // Stable tag = exactly one notification per hire even on
            // re-certification (which the hire probably can't trigger
            // anyway, but defense-in-depth).
            try {
                const firstName = (hire?.name || '').split(' ')[0] || hire?.name || 'A hire';
                await notifyAdmins({
                    type: 'onboarding_certified',
                    title: `✅ ${firstName} completed onboarding`,
                    body: `${firstName} signed the final certification. Review + Move to Complete when ready.`,
                    link: '/onboarding',
                    tag: `hire_certified:${hireId}`,
                    createdBy: 'onboarding_portal',
                });
            } catch (e) { console.warn('admin notify failed:', e); }
        } catch (e) {
            console.error('final cert failed', e);
            setErr(tx('Submit failed: ', 'Falló: ') + (e.message || e));
        } finally {
            setSubmitting(false);
        }
    };

    if (alreadyCertified) {
        return (
            <div className="bg-green-50 border-2 border-green-300 rounded-2xl p-4 text-center">
                <p className="text-3xl mb-1">✅</p>
                <p className="font-black text-green-800">{tx('All done — certified!', '¡Todo listo — certificado!')}</p>
                <p className="text-[11px] text-green-700 mt-1">
                    {tx(`Signed by ${cert.typedSignature}`, `Firmado por ${cert.typedSignature}`)}
                </p>
                <p className="text-[10px] text-green-600 mt-1 italic">
                    {tx('Your manager will review everything and finalize your hire.',
                        'Tu gerente revisará todo y finalizará tu contratación.')}
                </p>
            </div>
        );
    }

    return (
        <div className="bg-white border-2 border-dd-green rounded-2xl p-4 space-y-3 shadow-md">
            <div className="text-center">
                <p className="text-3xl mb-1">🎉</p>
                <p className="font-black text-dd-green-700 text-base">
                    {tx('Last step — certify & finish', 'Último paso — certificar y terminar')}
                </p>
                <p className="text-[11px] text-gray-600 mt-1">
                    {tx('Read both lines, then type your name. We use this to confirm the file is yours.',
                        'Lee ambas líneas y escribe tu nombre. Esto confirma que el archivo es tuyo.')}
                </p>
            </div>

            <label className="flex items-start gap-2 cursor-pointer p-2 hover:bg-gray-50 rounded-lg">
                <input type="checkbox" checked={agree1}
                    onChange={e => setAgree1(e.target.checked)}
                    className="mt-0.5 w-5 h-5 accent-dd-green flex-shrink-0" />
                <span className="text-[12px] text-gray-700 leading-snug">
                    {tx(
                        'I certify that every form, document, and answer I\'ve submitted is true and complete to the best of my knowledge.',
                        'Certifico que cada formulario, documento y respuesta que envié es verdadero y completo hasta donde sé.',
                    )}
                </span>
            </label>

            <label className="flex items-start gap-2 cursor-pointer p-2 hover:bg-gray-50 rounded-lg">
                <input type="checkbox" checked={agree2}
                    onChange={e => setAgree2(e.target.checked)}
                    className="mt-0.5 w-5 h-5 accent-dd-green flex-shrink-0" />
                <span className="text-[12px] text-gray-700 leading-snug">
                    {tx(
                        'I understand that false or misleading information may be grounds for not hiring me or, if hired, for ending my employment.',
                        'Entiendo que información falsa o engañosa puede ser causa de no contratación o despido.',
                    )}
                </span>
            </label>

            <div>
                <label className="block text-[11px] font-bold uppercase text-gray-600 mb-1">
                    {tx('Type your full legal name to sign', 'Escribe tu nombre legal completo para firmar')}
                </label>
                <input value={typedSignature} onChange={e => setTypedSignature(e.target.value)}
                    placeholder={legalName || tx('Your legal name', 'Tu nombre legal')}
                    maxLength={80} autoComplete="off"
                    className={`w-full border-2 rounded-lg px-3 py-3 text-sm font-bold italic ${
                        sigOk ? 'border-green-500 bg-green-50' :
                        typedSignature ? 'border-amber-500 bg-amber-50' :
                        'border-gray-300'
                    }`} />
                {typedSignature && !sigOk && (
                    <p className="text-[11px] text-amber-700 mt-1">
                        {tx('Must match your legal name exactly:', 'Debe coincidir exactamente:')} {legalName}
                    </p>
                )}
            </div>

            {err && <p className="text-xs text-red-600">{err}</p>}
            <button onClick={submit} disabled={!canSubmit}
                className="w-full py-3 rounded-xl bg-dd-green text-white font-bold text-sm disabled:opacity-50 active:scale-95 shadow-md">
                {submitting
                    ? tx('Submitting…', 'Enviando…')
                    : tx('✓ Sign & finish onboarding', '✓ Firmar y terminar onboarding')}
            </button>
        </div>
    );
}
