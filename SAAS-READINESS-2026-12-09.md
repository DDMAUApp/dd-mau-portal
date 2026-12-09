# SaaS readiness — what has to change (audit 2026-12-09)

Three read-only audits of the whole app (data + security rules, backend +
integrations, frontend + identity). Companion to SAAS-PLAN.md. Effort: S ≈
days, M ≈ 1–2 weeks, L ≈ 2–4 weeks.

## How we build without touching the live app

- **New Firebase project** (database, functions, storage, logins) for the SaaS
  side. The live DD Mau project is never written to by SaaS code.
- **New domain**: app.teammanage.io. app.ddmaustl.com never moves.
- **Same repo, separate app**: `saas/` folder, `npm run dev:saas` /
  `npm run build:saas` → `dist-saas/`. The live build (`npm run build`,
  deploy.sh) never reads `saas/` or `vite.saas.config.js`.
- DD Mau moves in **last**, as restaurant #1, after isolation is proven.

## Fix now (true today, SaaS or not)

| Item | Where | Effort |
|---|---|---|
| Hire tax/bank PDFs (SSNs, account numbers) are publicly readable by URL | storage.rules final `/{allPaths=**}` read | M |
| Every staff PIN, phone, email, push token is world-readable | `config/staff` `read: if true`; PIN checked on the phone (HomePage.jsx:163) | M |
| `pin_audits` stores plaintext PINs | HomePage.jsx:246 | S |
| 71 real staff names ship inside the app bundle | `DEFAULT_STAFF` staff.js:291-332 | S |
| The full recipe book ships inside the app bundle | `masterRecipes.js` (mirror of config/recipes) | M |
| Two different store addresses in print code (8148 vs 8169 Big Bend; 63034 vs 63043) | ToastOrders.jsx:557, ToastInvoices.jsx:195 vs labelPrinting.js:1055 | S |
| Scraper copies Toast POS access codes into portal PINs as plain text | scraper `sync_pins.py` | S |

## BLOCKERS for a second restaurant

1. **Real sign-in (M).** No Firebase Auth anywhere. Personal phones: email +
   password → claims `{tenant_id, role, staff_id}`. Shared iPads: registered
   device account + server-checked, hashed, admin-set PIN.
2. **Owner hardcoded as staff ids 40/41 (S–M).** Client: `ADMIN_IDS`,
   `isOwnerPin`, `ADMIN_NAMES`, `OWNER_STAFF_IDS`. Server: functions/index.js
   592, 2034, 2845, 3090, 3286, 4270, sms.js:70, chatAudience.js:9, plus 3
   literal "Andrew Shih" checks. → `role: owner` claim.
3. **Tenant wall in the rules (L).** Add `tenants` to `isCarvedTop()` BEFORE
   the first tenant doc exists, then `tenants/{tid}/…` rules gated on
   `request.auth.token.tenant_id == tid`, plus emulator tests proving A ≠ B
   (none exist today), CI-gated.
4. **Split `config/staff` (L)** into one doc per person; PIN hashes and push
   tokens in server-only places.
5. **Callables check the caller (M).** 10 callables; only one reads
   `request.auth`. AI functions must only accept files from the caller's
   tenant folder.
6. **Credential vault + check-on-save (M)**, Toast first. Then the
   **scraper loops over tenants (L)**: per-tenant Toast client, vault creds,
   tenant paths, per-tenant timezone, one tenant's failure isolated.
7. **Per-store triggers become wildcard triggers (M):** recordAttendance*,
   realtime86*, freshness watch paths, attendance.js store reads.

## MUST (before launch)

- **Tenant prefix seam (S–M):** every `firebase/firestore` import already goes
  through `src/testmode/firestoreShim.js` (vite alias). Prefix
  `collection()/doc()` there with `tenants/{tid}/` unless the path is
  platform-global → the 780 call sites work unchanged. Codemod later.
- **Staff name → staffId as the join key (L):** shifts, time_off, swaps,
  notifications, chat members/read markers, DM ids, training_v2, chat_prefs.
- **N locations instead of exactly two (L):** 151 `=== 'both'` checks, paired
  Webster/Maryland listeners (AppDataContext 282-318, ClockedInPanel,
  Eighty6Dashboard), 26 literal `['webster','maryland']` arrays, 8+ copies of
  the location constants. One `useLocations()` hook first.
- **Tenant context + theming (M+S):** `TenantProvider` (name, logo, colors,
  locations) before App; `dd-*` Tailwind colors → CSS variables so one file
  themes the app.
- **Per-tenant timezone (M):** 44 cron jobs + scraper pinned to Chicago.
- **Twilio per tenant (M):** sub-accounts, inbound routed by `To` number,
  10DLC per brand.
- **Match clock-ins by Toast employee id, not name (M).**
- **AI usage limits per tenant (M).**
- **Namespace device storage by tenant (S):** `ddmau:` localStorage keys,
  IndexedDB caches, rescue queues.
- **Login-free pages need a tenant (M):** TV, pairing, apply, onboarding,
  kitchen tablet.

## LATER

- Brand text: "DD Mau" appears 688× in 100 files (handbook 157, training 56,
  SMS templates 46, labels, signing certificate, push titles, AI prompts).
- Generic store app (new bundle id, name, icons) — needs a store build.
- Food-safety rules as per-jurisdiction packs (today MO / St. Louis County).
- Toast partner program (tenants grant access instead of pasting a secret).
- Sysco / US Foods: don't offer at launch (disabled today).
- Delete dead data: inbox collections, `app_tour_progress`, unused
  `messages` collection-group index, old `TOAST_WEBSTER_*` secrets.

## Setup page (built 2026-12-09, preview only)

`saas/` — restaurant, logo & colors (live header preview), locations, POS
(Toast client id/secret + per-location GUID; Square/Clover/Other/None),
staff (paste from a spreadsheet, add by hand, Import from Toast), review.
Draft saved on the device WITHOUT the POS secret. Server calls
(`saasTestPos`, `saasImportPosStaff`, `saasSubmitSetup`) are stubbed until
the new Firebase project exists (`VITE_SAAS_API`). Logic + tests:
`saas/setupModel.js`.
