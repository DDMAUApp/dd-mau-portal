// SaaS restaurant setup — pure model (2026-12-09, Andrew: "add an
// integrations onboarding page where the new user enters all their POS info,
// staff info, logos, restaurant name — payment comes later").
//
// Everything here is UI-free and tested (setupModel.test.js). The page
// (SetupWizard.jsx) renders from these definitions; the server
// (functions/saasSetup.js) re-validates with the same rules.
//
// SECRETS RULE: POS passwords/keys live only in `draft.posSecrets`. They are
// never written to localStorage, never echoed back by the server, and are
// sent once (over HTTPS, to a callable) where they're encrypted before
// storage. See SAAS-PLAN.md Part 4 (credential vault).

export const SETUP_STEPS = [
    { id: 'restaurant', en: 'Restaurant', es: 'Restaurante' },
    { id: 'brand', en: 'Logo & colors', es: 'Logo y colores' },
    { id: 'locations', en: 'Locations', es: 'Sucursales' },
    { id: 'pos', en: 'POS', es: 'POS' },
    { id: 'staff', en: 'Staff', es: 'Personal' },
    { id: 'review', en: 'Review', es: 'Revisar' },
];

export const TIMEZONES = [
    'America/New_York', 'America/Chicago', 'America/Denver', 'America/Phoenix',
    'America/Los_Angeles', 'America/Anchorage', 'Pacific/Honolulu',
];

// One entry per POS. `fields` render the form; `secret: true` fields go to
// the vault only. `perLocation` fields are asked once per location.
export const POS_PROVIDERS = {
    toast: {
        name: 'Toast',
        canTest: true,
        canImportStaff: true,
        help: {
            en: 'In Toast Web: Integrations → Toast API access → Manage credentials. Create a "Standard API access" credential with read access to Restaurants, Labor and Orders, then copy the Client ID and Client Secret. Each location\'s Restaurant GUID is on the same page (or Toast Web → Restaurant info).',
            es: 'En Toast Web: Integrations → Toast API access → Manage credentials. Crea una credencial "Standard API access" con lectura de Restaurants, Labor y Orders, y copia el Client ID y el Client Secret. El Restaurant GUID de cada sucursal está en la misma página.',
        },
        fields: [
            { key: 'clientId', en: 'Client ID', es: 'Client ID', required: true },
            { key: 'clientSecret', en: 'Client Secret', es: 'Client Secret', required: true, secret: true },
            { key: 'apiHost', en: 'API host', es: 'Host de la API', placeholder: 'ws-api.toasttab.com', advanced: true },
        ],
        perLocation: [
            { key: 'restaurantGuid', en: 'Restaurant GUID', es: 'Restaurant GUID', required: true, pattern: 'guid' },
        ],
    },
    square: {
        name: 'Square',
        help: {
            en: 'We\'ll connect Square with a "Sign in with Square" button after setup. For now, tell us the email on your Square account.',
            es: 'Conectaremos Square con un botón "Iniciar sesión con Square" después. Por ahora, danos el correo de tu cuenta de Square.',
        },
        fields: [{ key: 'accountEmail', en: 'Square account email', es: 'Correo de la cuenta de Square', required: true, pattern: 'email' }],
        perLocation: [],
    },
    clover: {
        name: 'Clover',
        help: {
            en: 'We\'ll connect Clover after setup. Your Merchant ID is in the Clover dashboard → Account & Setup → Merchants.',
            es: 'Conectaremos Clover después. Tu Merchant ID está en el panel de Clover → Account & Setup → Merchants.',
        },
        fields: [],
        perLocation: [{ key: 'merchantId', en: 'Merchant ID', es: 'Merchant ID', required: true }],
    },
    other: {
        name: 'Other',
        help: { en: 'Tell us which POS you use and we\'ll reach out.', es: 'Dinos qué POS usas y te contactaremos.' },
        fields: [{ key: 'name', en: 'POS name', es: 'Nombre del POS', required: true }],
        perLocation: [],
    },
    none: {
        name: 'No POS yet',
        help: { en: 'You can connect one later from Settings.', es: 'Puedes conectar uno después en Ajustes.' },
        fields: [],
        perLocation: [],
    },
};

export const STAFF_SIDES = ['FOH', 'BOH', 'Both'];
export const STAFF_ACCESS = ['staff', 'manager', 'owner'];

export function newId() {
    return Math.random().toString(36).slice(2, 10);
}

export function emptyDraft() {
    return {
        restaurant: { name: '', legalName: '', ownerName: '', ownerEmail: '', ownerPhone: '', website: '', timezone: 'America/Chicago' },
        brand: { logoDataUrl: '', color: '#2F6B4F', shortName: '' },
        locations: [{ id: newId(), name: '', address: '', phone: '' }],
        pos: { provider: '', fields: {}, perLocation: {} },
        posSecrets: {},
        staff: [],
        acceptedTerms: false,
    };
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PHONE_DIGITS = (s) => String(s || '').replace(/\D/g, '');

export function isEmail(s) { return EMAIL_RE.test(String(s || '').trim()); }
export function isGuid(s) { return GUID_RE.test(String(s || '').trim()); }
function patternOk(pattern, v) {
    if (!v) return true;
    if (pattern === 'email') return isEmail(v);
    if (pattern === 'guid') return isGuid(v);
    return true;
}

// Returns { [fieldPath]: 'message key' } — empty object = step is OK.
export function validateStep(stepId, d) {
    const e = {};
    if (stepId === 'restaurant') {
        const r = d.restaurant || {};
        if (!String(r.name || '').trim()) e['restaurant.name'] = 'required';
        if (!String(r.ownerName || '').trim()) e['restaurant.ownerName'] = 'required';
        if (!isEmail(r.ownerEmail)) e['restaurant.ownerEmail'] = 'email';
        const ph = PHONE_DIGITS(r.ownerPhone);
        if (ph && (ph.length < 10 || ph.length > 11)) e['restaurant.ownerPhone'] = 'phone';
        if (!TIMEZONES.includes(r.timezone)) e['restaurant.timezone'] = 'required';
    } else if (stepId === 'brand') {
        const c = String(d.brand?.color || '');
        if (!/^#[0-9a-f]{6}$/i.test(c)) e['brand.color'] = 'color';
    } else if (stepId === 'locations') {
        const locs = Array.isArray(d.locations) ? d.locations : [];
        if (locs.length === 0) e.locations = 'atLeastOne';
        const seen = new Set();
        locs.forEach((l) => {
            const n = String(l.name || '').trim();
            if (!n) e[`locations.${l.id}.name`] = 'required';
            else if (seen.has(n.toLowerCase())) e[`locations.${l.id}.name`] = 'duplicate';
            seen.add(n.toLowerCase());
            if (!String(l.address || '').trim()) e[`locations.${l.id}.address`] = 'required';
        });
    } else if (stepId === 'pos') {
        const p = d.pos || {};
        const def = POS_PROVIDERS[p.provider];
        if (!def) { e['pos.provider'] = 'required'; return e; }
        for (const f of def.fields) {
            const v = f.secret ? d.posSecrets?.[f.key] : p.fields?.[f.key];
            if (f.required && !String(v || '').trim()) e[`pos.${f.key}`] = 'required';
            else if (!patternOk(f.pattern, String(v || '').trim())) e[`pos.${f.key}`] = f.pattern;
        }
        for (const l of d.locations || []) {
            for (const f of def.perLocation) {
                const v = String(p.perLocation?.[l.id]?.[f.key] || '').trim();
                if (f.required && !v) e[`pos.${l.id}.${f.key}`] = 'required';
                else if (!patternOk(f.pattern, v)) e[`pos.${l.id}.${f.key}`] = f.pattern;
            }
        }
    } else if (stepId === 'staff') {
        const staff = Array.isArray(d.staff) ? d.staff : [];
        const names = new Set();
        staff.forEach((s) => {
            const full = `${String(s.firstName || '').trim()} ${String(s.lastName || '').trim()}`.trim().toLowerCase();
            if (!String(s.firstName || '').trim()) e[`staff.${s.id}.firstName`] = 'required';
            if (!String(s.lastName || '').trim()) e[`staff.${s.id}.lastName`] = 'required';
            if (full && names.has(full)) e[`staff.${s.id}.firstName`] = 'duplicate';
            names.add(full);
            if (s.email && !isEmail(s.email)) e[`staff.${s.id}.email`] = 'email';
            const ph = PHONE_DIGITS(s.phone);
            if (ph && (ph.length < 10 || ph.length > 11)) e[`staff.${s.id}.phone`] = 'phone';
        });
    } else if (stepId === 'review') {
        if (!d.acceptedTerms) e.acceptedTerms = 'required';
    }
    return e;
}

export function firstInvalidStep(d) {
    for (const s of SETUP_STEPS) {
        if (Object.keys(validateStep(s.id, d)).length) return s.id;
    }
    return null;
}

// ── Staff paste/CSV import ────────────────────────────────────────────
// Accepts what people actually paste: a spreadsheet copy (tabs), a CSV, or
// one name per line. Header row optional — recognized by column names.
const HEADER_ALIASES = {
    firstName: ['first', 'first name', 'firstname', 'given name', 'nombre'],
    lastName: ['last', 'last name', 'lastname', 'surname', 'family name', 'apellido'],
    name: ['name', 'full name', 'employee', 'employee name', 'staff'],
    role: ['role', 'job', 'position', 'title', 'job title', 'puesto'],
    side: ['side', 'foh/boh', 'area', 'department', 'dept'],
    location: ['location', 'store', 'site', 'sucursal'],
    phone: ['phone', 'phone number', 'cell', 'mobile', 'telefono', 'teléfono'],
    email: ['email', 'e-mail', 'email address', 'correo'],
};

function splitRow(line, delim) {
    if (delim === '\t') return line.split('\t').map((c) => c.trim());
    // Minimal CSV: commas, double-quoted cells with "" escapes.
    const out = [];
    let cur = '';
    let q = false;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (q) {
            if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
            else if (ch === '"') q = false;
            else cur += ch;
        } else if (ch === '"') q = true;
        else if (ch === ',') { out.push(cur.trim()); cur = ''; }
        else cur += ch;
    }
    out.push(cur.trim());
    return out;
}

export function guessSide(role) {
    const r = String(role || '').toLowerCase();
    if (/cook|chef|kitchen|prep|dish|line|boh|cocin/.test(r)) return 'BOH';
    if (/server|host|cashier|bartend|barista|foh|front|runner|busser|mesero|cajer/.test(r)) return 'FOH';
    return '';
}

export function parseStaffPaste(text, locations = []) {
    const lines = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (!lines.length) return [];
    const delim = lines.some((l) => l.includes('\t')) ? '\t' : (lines.some((l) => l.includes(',')) ? ',' : null);
    const rows = lines.map((l) => (delim ? splitRow(l, delim) : [l]));
    // Header detection
    const cols = {};
    const head = rows[0].map((c) => c.toLowerCase().replace(/[*:]/g, '').trim());
    let hasHeader = false;
    head.forEach((h, i) => {
        for (const [key, aliases] of Object.entries(HEADER_ALIASES)) {
            if (aliases.includes(h) && cols[key] == null) { cols[key] = i; hasHeader = true; }
        }
    });
    if (!hasHeader) {
        // No header: col0 = full name (or first + col1 last when 2+ short cols)
        cols.name = 0;
        if (rows[0].length >= 2 && !/@/.test(rows[0][1]) && !/\d{3}/.test(rows[0][1]) && rows.every((r) => r.length >= 2 && r[0].split(/\s+/).length === 1)) {
            delete cols.name; cols.firstName = 0; cols.lastName = 1;
            if (rows[0].length >= 3) cols.role = 2;
        } else if (rows[0].length >= 2) {
            cols.role = 1;
        }
    }
    const body = hasHeader ? rows.slice(1) : rows;
    const locByName = new Map((locations || []).map((l) => [String(l.name || '').trim().toLowerCase(), l.id]));
    const out = [];
    for (const r of body) {
        const get = (k) => (cols[k] != null ? String(r[cols[k]] || '').trim() : '');
        let firstName = get('firstName');
        let lastName = get('lastName');
        if (!firstName && !lastName) {
            const full = get('name');
            if (!full) continue;
            // "Last, First" → First Last (a comma INSIDE the name cell — a
            // quoted CSV cell, or a whole line with no other columns).
            if (full.includes(',') && (delim !== ',' || r.length === 1 || cols.name != null)) {
                const [last, ...rest] = full.split(',').map((x) => x.trim());
                firstName = rest.join(' ').split(/\s+/)[0] || '';
                lastName = [...rest.join(' ').split(/\s+/).slice(1), last].filter(Boolean).join(' ');
            } else {
                const parts = full.split(/\s+/);
                firstName = parts[0] || '';
                lastName = parts.slice(1).join(' ');
            }
        }
        if (!firstName && !lastName) continue;
        const role = get('role');
        const sideRaw = get('side').toUpperCase();
        const side = STAFF_SIDES.includes(sideRaw) ? sideRaw : (sideRaw === 'BOTH' ? 'Both' : guessSide(role));
        const locName = get('location').toLowerCase();
        out.push({
            id: newId(),
            firstName,
            lastName,
            role,
            side,
            locationId: locByName.get(locName) || (locations.length === 1 ? locations[0].id : ''),
            phone: get('phone'),
            email: get('email'),
            access: /owner/i.test(role) ? 'owner' : (/manager|gm|supervisor|gerente/i.test(role) ? 'manager' : 'staff'),
            source: 'paste',
        });
    }
    return out;
}

// Merge imported rows into the list, skipping people already there (same
// first + last name, case-insensitive) — re-pasting or re-importing from the
// POS never duplicates anyone.
export function mergeStaff(existing, incoming) {
    const key = (s) => `${String(s.firstName || '').trim()} ${String(s.lastName || '').trim()}`.toLowerCase();
    const have = new Set((existing || []).map(key));
    const added = [];
    for (const s of incoming || []) {
        const k = key(s);
        if (!k.trim() || have.has(k)) continue;
        have.add(k);
        added.push(s);
    }
    return { list: [...(existing || []), ...added], added: added.length, skipped: (incoming || []).length - added.length };
}

// What may be saved on this device between visits: everything EXCEPT the
// POS secrets.
export function draftForStorage(d) {
    const { posSecrets, ...rest } = d || {};
    return rest;
}

// The one payload sent to the server. Secrets travel separately inside it
// and the server splits them off before anything is stored.
export function buildSubmission(d) {
    const def = POS_PROVIDERS[d.pos?.provider] || null;
    const secretKeys = new Set((def?.fields || []).filter((f) => f.secret).map((f) => f.key));
    const posFields = {};
    for (const f of def?.fields || []) {
        if (!secretKeys.has(f.key)) posFields[f.key] = String(d.pos?.fields?.[f.key] || '').trim();
    }
    const posSecrets = {};
    for (const k of secretKeys) posSecrets[k] = String(d.posSecrets?.[k] || '').trim();
    return {
        restaurant: { ...d.restaurant },
        brand: { color: d.brand?.color, shortName: String(d.brand?.shortName || '').trim() },
        logoDataUrl: d.brand?.logoDataUrl || '',
        locations: (d.locations || []).map((l) => ({
            id: l.id,
            name: String(l.name || '').trim(),
            address: String(l.address || '').trim(),
            phone: String(l.phone || '').trim(),
            pos: Object.fromEntries((def?.perLocation || []).map((f) => [f.key, String(d.pos?.perLocation?.[l.id]?.[f.key] || '').trim()])),
        })),
        pos: { provider: d.pos?.provider || 'none', fields: posFields, tested: d.pos?.tested || null },
        posSecrets,
        staff: (d.staff || []).map((s) => ({
            firstName: String(s.firstName || '').trim(),
            lastName: String(s.lastName || '').trim(),
            role: String(s.role || '').trim(),
            side: s.side || '',
            locationId: s.locationId || '',
            phone: String(s.phone || '').trim(),
            email: String(s.email || '').trim(),
            access: STAFF_ACCESS.includes(s.access) ? s.access : 'staff',
            posEmployeeId: s.posEmployeeId || '',
        })),
        acceptedTerms: !!d.acceptedTerms,
    };
}
