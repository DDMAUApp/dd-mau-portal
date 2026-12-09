// Server adapter for the setup page. The SaaS backend (a NEW Firebase
// project — never DD Mau's live one) isn't created yet, so until
// VITE_SAAS_API is set this runs in PREVIEW mode: entries stay on this
// device and the server-only buttons explain what they'll do.
//
// When the project exists, VITE_SAAS_API = its functions base URL, e.g.
// https://us-central1-<project>.cloudfunctions.net — and these call the
// callables saasTestPos / saasImportPosStaff / saasSubmitSetup.

const BASE = (import.meta.env?.VITE_SAAS_API || '').replace(/\/+$/, '');
export const PREVIEW_MODE = !BASE;

async function call(name, data) {
    if (PREVIEW_MODE) throw Object.assign(new Error('preview'), { code: 'preview' });
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 30000);
    try {
        const r = await fetch(`${BASE}/${name}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ data }),
            signal: ctrl.signal,
        });
        const j = await r.json().catch(() => ({}));
        if (!r.ok || j.error) throw Object.assign(new Error(j.error?.message || `HTTP ${r.status}`), { code: j.error?.status || 'failed' });
        return j.result;
    } finally { clearTimeout(t); }
}

// → { ok, locations: [{ locationId, name }] }  (nothing is stored)
export const testPosConnection = (pos, locations, secrets) => call('saasTestPos', { pos, locations, secrets });
// → { staff: [{ firstName, lastName, role, email, phone, posEmployeeId, locationId }] }
export const importPosStaff = (pos, locations, secrets) => call('saasImportPosStaff', { pos, locations, secrets });
// → { tenantId }
export const submitSetup = (payload) => call('saasSubmitSetup', payload);
