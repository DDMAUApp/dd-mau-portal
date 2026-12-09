// Restaurant setup — the first screen a new restaurant sees (2026-12-09).
// Separate app (saas/), separate build (npm run build:saas). See setupModel.js
// for the rules and api.js for how it reaches the (future) SaaS server.
import { useEffect, useMemo, useRef, useState } from 'react';
import {
    SETUP_STEPS, TIMEZONES, POS_PROVIDERS, STAFF_SIDES, STAFF_ACCESS,
    emptyDraft, newId, validateStep, parseStaffPaste, mergeStaff,
    draftForStorage, buildSubmission,
} from './setupModel';
import { PREVIEW_MODE, testPosConnection, importPosStaff, submitSetup } from './api';

const DRAFT_KEY = 'tm:setupDraft:v1';
const COLOR_PRESETS = ['#2F6B4F', '#B4432F', '#1F4E8C', '#7A3E9D', '#C7791B', '#1C2430'];

const ERR = {
    required: ['Required', 'Obligatorio'],
    email: ['Enter a valid email', 'Correo no válido'],
    phone: ['Enter a 10-digit phone number', 'Teléfono de 10 dígitos'],
    guid: ['Looks like 8-4-4-4-12 letters/numbers', 'Formato 8-4-4-4-12'],
    duplicate: ['Already listed', 'Ya está en la lista'],
    color: ['Pick a color', 'Elige un color'],
    atLeastOne: ['Add at least one location', 'Agrega al menos una sucursal'],
};

function loadDraft() {
    try {
        const raw = localStorage.getItem(DRAFT_KEY);
        if (!raw) return emptyDraft();
        return { ...emptyDraft(), ...JSON.parse(raw), posSecrets: {} };
    } catch { return emptyDraft(); }
}

// Shrink an uploaded logo to ≤512px PNG so the draft stays small.
function fileToLogo(file) {
    return new Promise((resolve, reject) => {
        if (!file || !/^image\//.test(file.type)) { reject(new Error('type')); return; }
        if (file.size > 8 * 1024 * 1024) { reject(new Error('size')); return; }
        const url = URL.createObjectURL(file);
        const img = new Image();
        img.onload = () => {
            const max = 512;
            const k = Math.min(1, max / Math.max(img.width, img.height));
            const c = document.createElement('canvas');
            c.width = Math.round(img.width * k);
            c.height = Math.round(img.height * k);
            c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
            URL.revokeObjectURL(url);
            resolve(c.toDataURL('image/png'));
        };
        img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('read')); };
        img.src = url;
    });
}

export default function SetupWizard() {
    const [lang, setLang] = useState(() => (navigator.language || '').startsWith('es') ? 'es' : 'en');
    const t = (en, es) => (lang === 'es' ? es : en);
    const [d, setD] = useState(loadDraft);
    const [step, setStep] = useState(0);
    const [showErrors, setShowErrors] = useState(false);
    const [done, setDone] = useState(null);
    const [busy, setBusy] = useState('');
    const [notice, setNotice] = useState(null);

    // Save the draft on this device (never the POS secrets).
    useEffect(() => {
        const h = setTimeout(() => {
            try { localStorage.setItem(DRAFT_KEY, JSON.stringify(draftForStorage(d))); } catch { /* full/private */ }
        }, 400);
        return () => clearTimeout(h);
    }, [d]);

    const stepId = SETUP_STEPS[step].id;
    const errors = useMemo(() => validateStep(stepId, d), [stepId, d]);
    const errFor = (k) => (showErrors && errors[k] ? (ERR[errors[k]] || ERR.required)[lang === 'es' ? 1 : 0] : '');
    const set = (path, value) => setD((prev) => {
        const next = structuredClone(prev);
        const keys = path.split('.');
        let o = next;
        for (let i = 0; i < keys.length - 1; i++) { o[keys[i]] = o[keys[i]] ?? {}; o = o[keys[i]]; }
        o[keys[keys.length - 1]] = value;
        if (path.startsWith('pos.') || path.startsWith('posSecrets.') || path === 'locations') next.pos.tested = null;
        return next;
    });

    const go = (i) => { setShowErrors(false); setNotice(null); setStep(i); window.scrollTo({ top: 0, behavior: 'smooth' }); };
    const next = () => {
        if (Object.keys(errors).length) { setShowErrors(true); return; }
        go(Math.min(step + 1, SETUP_STEPS.length - 1));
    };

    const canJumpTo = (i) => i <= step || SETUP_STEPS.slice(0, i).every((s) => !Object.keys(validateStep(s.id, d)).length);

    async function onSubmit() {
        if (Object.keys(errors).length) { setShowErrors(true); return; }
        const bad = SETUP_STEPS.findIndex((s) => Object.keys(validateStep(s.id, d)).length);
        if (bad >= 0) { go(bad); setShowErrors(true); return; }
        setBusy('submit');
        try {
            const r = await submitSetup(buildSubmission(d));
            setDone({ tenantId: r?.tenantId || '' });
            try { localStorage.removeItem(DRAFT_KEY); } catch { /* ignore */ }
        } catch (e) {
            setNotice(e.code === 'preview'
                ? { kind: 'info', text: t('Preview mode: the server for new restaurants isn\'t switched on yet, so nothing was sent. Your answers are saved on this device.', 'Modo de vista previa: el servidor aún no está activo, así que no se envió nada. Tus respuestas están guardadas en este dispositivo.') }
                : { kind: 'error', text: t(`Couldn't send: ${e.message}. Your answers are still saved here — try again.`, `No se pudo enviar: ${e.message}. Tus respuestas siguen guardadas — intenta de nuevo.`) });
        } finally { setBusy(''); }
    }

    if (done) {
        return (
            <div className="tm-shell">
                <main className="tm-done">
                    <div className="tm-done-mark" aria-hidden="true">✓</div>
                    <h1>{t(`${d.restaurant.name} is set up`, `${d.restaurant.name} está listo`)}</h1>
                    <p>{t(`We sent a sign-in link to ${d.restaurant.ownerEmail}. Your staff get their invites once you review the list.`, `Enviamos un enlace a ${d.restaurant.ownerEmail}. Tu personal recibirá su invitación cuando revises la lista.`)}</p>
                </main>
            </div>
        );
    }

    return (
        <div className="tm-shell" style={{ '--tm-brand': d.brand.color || '#2F6B4F' }}>
            <header className="tm-top">
                <div className="tm-wordmark">{t('Restaurant setup', 'Configuración del restaurante')}</div>
                <button type="button" className="tm-lang" onClick={() => setLang(lang === 'es' ? 'en' : 'es')}>{lang === 'es' ? 'English' : 'Español'}</button>
            </header>
            {PREVIEW_MODE && (
                <div className="tm-preview" role="note">
                    {t('Preview — not connected to a server yet. Everything you enter stays on this device.', 'Vista previa — aún sin servidor. Todo lo que escribas se queda en este dispositivo.')}
                </div>
            )}
            <div className="tm-layout">
                <nav className="tm-steps" aria-label={t('Setup steps', 'Pasos')}>
                    <ol>
                        {SETUP_STEPS.map((s, i) => {
                            const ok = i < step && !Object.keys(validateStep(s.id, d)).length;
                            return (
                                <li key={s.id}>
                                    <button type="button" disabled={!canJumpTo(i)} aria-current={i === step ? 'step' : undefined}
                                        className={`tm-step ${i === step ? 'is-current' : ''} ${ok ? 'is-done' : ''}`} onClick={() => go(i)}>
                                        <span className="tm-step-dot" aria-hidden="true">{ok ? '✓' : i + 1}</span>
                                        <span>{lang === 'es' ? s.es : s.en}</span>
                                    </button>
                                </li>
                            );
                        })}
                    </ol>
                    <div className="tm-progress" aria-hidden="true"><div style={{ width: `${((step + 1) / SETUP_STEPS.length) * 100}%` }} /></div>
                </nav>

                <main className="tm-panel">
                    {stepId === 'restaurant' && <RestaurantStep d={d} set={set} t={t} errFor={errFor} />}
                    {stepId === 'brand' && <BrandStep d={d} set={set} t={t} errFor={errFor} setNotice={setNotice} />}
                    {stepId === 'locations' && <LocationsStep d={d} setD={setD} t={t} errFor={errFor} />}
                    {stepId === 'pos' && <PosStep d={d} set={set} setD={setD} t={t} lang={lang} errFor={errFor} errors={errors} busy={busy} setBusy={setBusy} setNotice={setNotice} />}
                    {stepId === 'staff' && <StaffStep d={d} setD={setD} t={t} errFor={errFor} busy={busy} setBusy={setBusy} setNotice={setNotice} />}
                    {stepId === 'review' && <ReviewStep d={d} set={set} t={t} lang={lang} errFor={errFor} go={go} />}

                    {notice && <div className={`tm-notice is-${notice.kind}`} role="status">{notice.text}</div>}

                    <div className="tm-actions">
                        {step > 0 && <button type="button" className="tm-btn is-quiet" onClick={() => go(step - 1)}>{t('Back', 'Atrás')}</button>}
                        <span className="tm-spacer" />
                        {stepId !== 'review'
                            ? <button type="button" className="tm-btn is-primary" onClick={next}>{t('Continue', 'Continuar')}</button>
                            : <button type="button" className="tm-btn is-primary" onClick={onSubmit} disabled={busy === 'submit'}>
                                {busy === 'submit' ? t('Setting up…', 'Configurando…') : t('Create my restaurant', 'Crear mi restaurante')}
                            </button>}
                    </div>
                </main>
            </div>
        </div>
    );
}

function Field({ label, error, hint, children }) {
    return (
        <label className={`tm-field ${error ? 'has-error' : ''}`}>
            <span className="tm-label">{label}</span>
            {children}
            {error ? <span className="tm-error">{error}</span> : hint ? <span className="tm-hint">{hint}</span> : null}
        </label>
    );
}

function StepHead({ title, lead }) {
    return (<div className="tm-head"><h1>{title}</h1>{lead && <p>{lead}</p>}</div>);
}

function RestaurantStep({ d, set, t, errFor }) {
    const r = d.restaurant;
    return (
        <>
            <StepHead title={t('Tell us about your restaurant', 'Cuéntanos de tu restaurante')}
                lead={t('This is what your staff will see in the app.', 'Esto es lo que verá tu personal en la app.')} />
            <div className="tm-grid">
                <Field label={t('Restaurant name', 'Nombre del restaurante')} error={errFor('restaurant.name')}>
                    <input value={r.name} onChange={(e) => set('restaurant.name', e.target.value)} autoComplete="organization" />
                </Field>
                <Field label={t('Legal business name (optional)', 'Razón social (opcional)')} hint={t('For tax forms and offer letters', 'Para formularios de impuestos')}>
                    <input value={r.legalName} onChange={(e) => set('restaurant.legalName', e.target.value)} />
                </Field>
                <Field label={t('Your name', 'Tu nombre')} error={errFor('restaurant.ownerName')}>
                    <input value={r.ownerName} onChange={(e) => set('restaurant.ownerName', e.target.value)} autoComplete="name" />
                </Field>
                <Field label={t('Your email', 'Tu correo')} error={errFor('restaurant.ownerEmail')} hint={t('You\'ll sign in with this', 'Iniciarás sesión con este correo')}>
                    <input type="email" value={r.ownerEmail} onChange={(e) => set('restaurant.ownerEmail', e.target.value)} autoComplete="email" />
                </Field>
                <Field label={t('Mobile phone (optional)', 'Celular (opcional)')} error={errFor('restaurant.ownerPhone')}>
                    <input type="tel" value={r.ownerPhone} onChange={(e) => set('restaurant.ownerPhone', e.target.value)} autoComplete="tel" />
                </Field>
                <Field label={t('Website (optional)', 'Sitio web (opcional)')}>
                    <input value={r.website} onChange={(e) => set('restaurant.website', e.target.value)} placeholder="example.com" />
                </Field>
                <Field label={t('Time zone', 'Zona horaria')} error={errFor('restaurant.timezone')}>
                    <select value={r.timezone} onChange={(e) => set('restaurant.timezone', e.target.value)}>
                        {TIMEZONES.map((z) => <option key={z} value={z}>{z.replace('America/', '').replace('Pacific/', '').replace('_', ' ')}</option>)}
                    </select>
                </Field>
            </div>
        </>
    );
}

function BrandStep({ d, set, t, errFor, setNotice }) {
    const fileRef = useRef(null);
    const b = d.brand;
    const display = b.shortName || d.restaurant.name || t('Your restaurant', 'Tu restaurante');
    async function onFile(e) {
        const f = e.target.files?.[0];
        e.target.value = '';
        if (!f) return;
        try { set('brand.logoDataUrl', await fileToLogo(f)); setNotice(null); }
        catch (err) {
            setNotice({ kind: 'error', text: err.message === 'size' ? t('That file is over 8 MB — try a smaller one.', 'El archivo pesa más de 8 MB.') : t('That file isn\'t an image we can read (use PNG or JPG).', 'No pudimos leer esa imagen (usa PNG o JPG).') });
        }
    }
    return (
        <>
            <StepHead title={t('Logo & colors', 'Logo y colores')} lead={t('Shown on the sign-in screen, the app header and printed labels.', 'Se muestra al iniciar sesión, en el encabezado y en etiquetas impresas.')} />
            <div className="tm-brand">
                <div className="tm-brand-controls">
                    <div className="tm-field">
                        <span className="tm-label">{t('Logo', 'Logo')}</span>
                        <div className="tm-logo-row">
                            <button type="button" className="tm-logo-drop" onClick={() => fileRef.current?.click()}>
                                {b.logoDataUrl ? <img src={b.logoDataUrl} alt="" /> : <span>{t('Upload logo', 'Subir logo')}</span>}
                            </button>
                            {b.logoDataUrl && <button type="button" className="tm-btn is-quiet is-small" onClick={() => set('brand.logoDataUrl', '')}>{t('Remove', 'Quitar')}</button>}
                        </div>
                        <span className="tm-hint">{t('Square works best. PNG with a transparent background is ideal.', 'Mejor cuadrado. PNG con fondo transparente es ideal.')}</span>
                        <input ref={fileRef} type="file" accept="image/*" hidden onChange={onFile} />
                    </div>
                    <div className={`tm-field ${errFor('brand.color') ? 'has-error' : ''}`}>
                        <span className="tm-label">{t('Main color', 'Color principal')}</span>
                        <div className="tm-swatches">
                            {COLOR_PRESETS.map((c) => (
                                <button key={c} type="button" aria-label={c} aria-pressed={b.color === c} className="tm-swatch" style={{ background: c }} onClick={() => set('brand.color', c)} />
                            ))}
                            <input type="color" value={b.color} onChange={(e) => set('brand.color', e.target.value)} aria-label={t('Custom color', 'Color personalizado')} />
                        </div>
                    </div>
                    <Field label={t('Short name for the app (optional)', 'Nombre corto (opcional)')} hint={t('If your full name is long, e.g. "Pho Real"', 'Si el nombre es largo')}>
                        <input value={b.shortName} maxLength={20} onChange={(e) => set('brand.shortName', e.target.value)} />
                    </Field>
                </div>
                <figure className="tm-phone" aria-label={t('Preview', 'Vista previa')}>
                    <div className="tm-phone-bar" style={{ background: b.color }}>
                        {b.logoDataUrl ? <img src={b.logoDataUrl} alt="" /> : <span className="tm-phone-mono">{display.slice(0, 1).toUpperCase()}</span>}
                        <strong>{display}</strong>
                    </div>
                    <div className="tm-phone-body">
                        <div className="tm-phone-card"><span style={{ background: b.color }} />{t('Today\'s schedule', 'Horario de hoy')}</div>
                        <div className="tm-phone-card"><span style={{ background: b.color }} />{t('Team chat', 'Chat del equipo')}</div>
                        <div className="tm-phone-card"><span style={{ background: b.color }} />{t('Prep list', 'Lista de preparación')}</div>
                    </div>
                    <figcaption>{t('How the app header will look', 'Así se verá el encabezado')}</figcaption>
                </figure>
            </div>
        </>
    );
}

function LocationsStep({ d, setD, t, errFor }) {
    const update = (id, key, v) => setD((p) => ({ ...p, locations: p.locations.map((l) => (l.id === id ? { ...l, [key]: v } : l)), pos: { ...p.pos, tested: null } }));
    const add = () => setD((p) => ({ ...p, locations: [...p.locations, { id: newId(), name: '', address: '', phone: '' }] }));
    const remove = (id) => setD((p) => ({
        ...p,
        locations: p.locations.filter((l) => l.id !== id),
        staff: p.staff.map((s) => (s.locationId === id ? { ...s, locationId: '' } : s)),
        pos: { ...p.pos, tested: null },
    }));
    return (
        <>
            <StepHead title={t('Your locations', 'Tus sucursales')} lead={t('Add each store. Staff, schedules and inventory are kept per location.', 'Agrega cada tienda. Personal, horarios e inventario se manejan por sucursal.')} />
            {errFor('locations') && <div className="tm-notice is-error">{errFor('locations')}</div>}
            <div className="tm-list">
                {d.locations.map((l, i) => (
                    <section key={l.id} className="tm-card">
                        <div className="tm-card-head">
                            <h2>{l.name || t(`Location ${i + 1}`, `Sucursal ${i + 1}`)}</h2>
                            {d.locations.length > 1 && <button type="button" className="tm-btn is-quiet is-small" onClick={() => remove(l.id)}>{t('Remove', 'Quitar')}</button>}
                        </div>
                        <div className="tm-grid">
                            <Field label={t('Location name', 'Nombre')} error={errFor(`locations.${l.id}.name`)} hint={t('What staff call it, e.g. "Downtown"', 'Cómo le dice el personal, p. ej. "Centro"')}>
                                <input value={l.name} onChange={(e) => update(l.id, 'name', e.target.value)} />
                            </Field>
                            <Field label={t('Phone (optional)', 'Teléfono (opcional)')}>
                                <input type="tel" value={l.phone} onChange={(e) => update(l.id, 'phone', e.target.value)} />
                            </Field>
                            <Field label={t('Street address', 'Dirección')} error={errFor(`locations.${l.id}.address`)}>
                                <input value={l.address} onChange={(e) => update(l.id, 'address', e.target.value)} autoComplete="street-address" />
                            </Field>
                        </div>
                    </section>
                ))}
            </div>
            <button type="button" className="tm-btn is-outline" onClick={add}>+ {t('Add another location', 'Agregar otra sucursal')}</button>
        </>
    );
}

function PosStep({ d, set, setD, t, lang, errFor, busy, setBusy, setNotice }) {
    const p = d.pos;
    const def = POS_PROVIDERS[p.provider];
    const sub = () => buildSubmission(d);
    async function onTest() {
        setBusy('test');
        try {
            const s = sub();
            const r = await testPosConnection(s.pos, s.locations, s.posSecrets);
            setD((prev) => ({ ...prev, pos: { ...prev.pos, tested: { at: new Date().toISOString(), locations: r.locations || [] } } }));
            setNotice({ kind: 'ok', text: t(`Connected — found ${(r.locations || []).map((x) => x.name).join(', ')}`, `Conectado — encontramos ${(r.locations || []).map((x) => x.name).join(', ')}`) });
        } catch (e) {
            setNotice(e.code === 'preview'
                ? { kind: 'info', text: t('Preview mode: once the server is on, this checks your keys with Toast right here and shows each location\'s name.', 'Modo de vista previa: con el servidor activo, esto verifica tus claves con Toast y muestra el nombre de cada sucursal.') }
                : { kind: 'error', text: t(`Toast said no: ${e.message}. Check the Client ID, Secret and GUIDs.`, `Toast rechazó la conexión: ${e.message}.`) });
        } finally { setBusy(''); }
    }
    return (
        <>
            <StepHead title={t('Connect your POS', 'Conecta tu POS')} lead={t('We pull clock-ins, hours, sales and 86\'d items from your POS so nobody types them twice.', 'Traemos entradas, horas, ventas y productos agotados de tu POS para no escribirlos dos veces.')} />
            <div className="tm-choices" role="radiogroup" aria-label="POS">
                {Object.entries(POS_PROVIDERS).map(([key, v]) => (
                    <button key={key} type="button" role="radio" aria-checked={p.provider === key}
                        className={`tm-choice ${p.provider === key ? 'is-on' : ''}`}
                        onClick={() => setD((prev) => ({ ...prev, pos: { provider: key, fields: {}, perLocation: {}, tested: null }, posSecrets: {} }))}>
                        {key === 'none' ? t('No POS yet', 'Sin POS') : key === 'other' ? t('Other', 'Otro') : v.name}
                    </button>
                ))}
            </div>
            {errFor('pos.provider') && <div className="tm-notice is-error">{t('Pick your POS (or "No POS yet")', 'Elige tu POS (o "Sin POS")')}</div>}
            {def && (
                <>
                    <p className="tm-help">{def.help[lang === 'es' ? 'es' : 'en']}</p>
                    {def.fields.length > 0 && (
                        <div className="tm-grid">
                            {def.fields.map((f) => (
                                <Field key={f.key} label={lang === 'es' ? f.es : f.en} error={errFor(`pos.${f.key}`)}
                                    hint={f.secret ? t('Encrypted on our server. Never shown again — not even to you.', 'Se cifra en nuestro servidor. No se vuelve a mostrar.') : f.advanced ? t('Leave blank unless Toast gave you a different one', 'Déjalo vacío salvo que Toast te dé otro') : ''}>
                                    {f.secret
                                        ? <input type="password" autoComplete="off" value={d.posSecrets[f.key] || ''} onChange={(e) => set(`posSecrets.${f.key}`, e.target.value)} />
                                        : <input value={p.fields[f.key] || ''} placeholder={f.placeholder || ''} onChange={(e) => set(`pos.fields.${f.key}`, e.target.value)} />}
                                </Field>
                            ))}
                        </div>
                    )}
                    {def.perLocation.length > 0 && (
                        <div className="tm-list">
                            {d.locations.map((l) => (
                                <section key={l.id} className="tm-card is-tight">
                                    <h2>{l.name || t('Location', 'Sucursal')}</h2>
                                    <div className="tm-grid">
                                        {def.perLocation.map((f) => (
                                            <Field key={f.key} label={lang === 'es' ? f.es : f.en} error={errFor(`pos.${l.id}.${f.key}`)}>
                                                <input value={p.perLocation?.[l.id]?.[f.key] || ''} spellCheck={false}
                                                    onChange={(e) => set(`pos.perLocation.${l.id}.${f.key}`, e.target.value)} />
                                            </Field>
                                        ))}
                                    </div>
                                    {p.tested?.locations?.find((x) => x.locationId === l.id) && (
                                        <p className="tm-ok">✓ {t('Toast calls this', 'Toast la llama')} “{p.tested.locations.find((x) => x.locationId === l.id).name}”</p>
                                    )}
                                </section>
                            ))}
                        </div>
                    )}
                    {def.canTest && (
                        <button type="button" className="tm-btn is-outline" onClick={onTest} disabled={busy === 'test'}>
                            {busy === 'test' ? t('Checking with Toast…', 'Verificando con Toast…') : t('Test connection', 'Probar conexión')}
                        </button>
                    )}
                </>
            )}
        </>
    );
}

function StaffStep({ d, setD, t, errFor, busy, setBusy, setNotice }) {
    const [pasteOpen, setPasteOpen] = useState(false);
    const [paste, setPaste] = useState('');
    const preview = useMemo(() => parseStaffPaste(paste, d.locations), [paste, d.locations]);
    const update = (id, key, v) => setD((p) => ({ ...p, staff: p.staff.map((s) => (s.id === id ? { ...s, [key]: v } : s)) }));
    const remove = (id) => setD((p) => ({ ...p, staff: p.staff.filter((s) => s.id !== id) }));
    const add = () => setD((p) => ({ ...p, staff: [...p.staff, { id: newId(), firstName: '', lastName: '', role: '', side: '', locationId: p.locations.length === 1 ? p.locations[0].id : '', phone: '', email: '', access: 'staff', source: 'manual' }] }));
    function addPasted() {
        const r = mergeStaff(d.staff, preview);
        setD((p) => ({ ...p, staff: r.list }));
        setNotice({ kind: 'ok', text: t(`Added ${r.added} ${r.added === 1 ? 'person' : 'people'}${r.skipped ? ` (${r.skipped} already listed)` : ''}.`, `Agregamos ${r.added}${r.skipped ? ` (${r.skipped} ya estaban)` : ''}.`) });
        setPaste(''); setPasteOpen(false);
    }
    async function fromPos() {
        setBusy('import');
        try {
            const s = buildSubmission(d);
            const r = await importPosStaff(s.pos, s.locations, s.posSecrets);
            const incoming = (r.staff || []).map((x) => ({ id: newId(), side: '', access: 'staff', source: 'pos', ...x }));
            const m = mergeStaff(d.staff, incoming);
            setD((p) => ({ ...p, staff: m.list }));
            setNotice({ kind: 'ok', text: t(`Imported ${m.added} from Toast${m.skipped ? ` (${m.skipped} already listed)` : ''}. Check FOH/BOH and who's a manager.`, `Importamos ${m.added} de Toast. Revisa FOH/BOH y gerentes.`) });
        } catch (e) {
            setNotice(e.code === 'preview'
                ? { kind: 'info', text: t('Preview mode: once the server is on, this fills the list from your Toast employees (names, jobs, emails).', 'Modo de vista previa: con el servidor activo, esto llena la lista con tus empleados de Toast.') }
                : { kind: 'error', text: t(`Couldn't import: ${e.message}`, `No se pudo importar: ${e.message}`) });
        } finally { setBusy(''); }
    }
    const toast = d.pos.provider === 'toast';
    return (
        <>
            <StepHead title={t('Your team', 'Tu equipo')} lead={t('Everyone you add gets an invite to download the app and sign in. You can add more later.', 'Todos los que agregues reciben una invitación para descargar la app. Puedes agregar más después.')} />
            <div className="tm-toolbar">
                {toast && <button type="button" className="tm-btn is-outline" onClick={fromPos} disabled={busy === 'import'}>{busy === 'import' ? t('Importing…', 'Importando…') : t('Import from Toast', 'Importar de Toast')}</button>}
                <button type="button" className="tm-btn is-outline" onClick={() => setPasteOpen((v) => !v)}>{t('Paste from a spreadsheet', 'Pegar desde una hoja de cálculo')}</button>
                <button type="button" className="tm-btn is-outline" onClick={add}>+ {t('Add one person', 'Agregar una persona')}</button>
            </div>
            {pasteOpen && (
                <section className="tm-card">
                    <Field label={t('Copy the rows from Excel / Google Sheets and paste here', 'Copia las filas de Excel / Google Sheets y pégalas aquí')}
                        hint={t('Columns we understand: First, Last (or Name), Position, Location, Phone, Email. One name per line works too.', 'Columnas: Nombre, Apellido, Puesto, Sucursal, Teléfono, Correo. También un nombre por línea.')}>
                        <textarea rows={6} value={paste} onChange={(e) => setPaste(e.target.value)} spellCheck={false} />
                    </Field>
                    <div className="tm-actions is-inline">
                        <span className="tm-hint">{preview.length ? t(`${preview.length} ${preview.length === 1 ? 'person' : 'people'} found`, `${preview.length} encontrados`) : ''}</span>
                        <span className="tm-spacer" />
                        <button type="button" className="tm-btn is-primary is-small" disabled={!preview.length} onClick={addPasted}>{t('Add to list', 'Agregar a la lista')}</button>
                    </div>
                </section>
            )}
            {d.staff.length === 0 ? (
                <p className="tm-empty">{t('No one added yet. You can also skip this and add staff after setup.', 'Aún no hay nadie. También puedes saltar esto y agregar personal después.')}</p>
            ) : (
                <div className="tm-table-wrap">
                    <table className="tm-table">
                        <thead>
                            <tr>
                                <th>{t('First name', 'Nombre')}</th><th>{t('Last name', 'Apellido')}</th><th>{t('Position', 'Puesto')}</th>
                                <th>FOH/BOH</th><th>{t('Location', 'Sucursal')}</th><th>{t('Phone', 'Teléfono')}</th><th>{t('Email', 'Correo')}</th>
                                <th>{t('Access', 'Acceso')}</th><th><span className="tm-sr">{t('Remove', 'Quitar')}</span></th>
                            </tr>
                        </thead>
                        <tbody>
                            {d.staff.map((s) => (
                                <tr key={s.id}>
                                    <td data-label={t('First name', 'Nombre')}><input className={errFor(`staff.${s.id}.firstName`) ? 'is-bad' : ''} title={errFor(`staff.${s.id}.firstName`)} value={s.firstName} onChange={(e) => update(s.id, 'firstName', e.target.value)} /></td>
                                    <td data-label={t('Last name', 'Apellido')}><input className={errFor(`staff.${s.id}.lastName`) ? 'is-bad' : ''} title={errFor(`staff.${s.id}.lastName`)} value={s.lastName} onChange={(e) => update(s.id, 'lastName', e.target.value)} /></td>
                                    <td data-label={t('Position', 'Puesto')}><input value={s.role} onChange={(e) => update(s.id, 'role', e.target.value)} /></td>
                                    <td data-label="FOH/BOH">
                                        <select value={s.side} onChange={(e) => update(s.id, 'side', e.target.value)}>
                                            <option value="">—</option>
                                            {STAFF_SIDES.map((x) => <option key={x} value={x}>{x === 'Both' ? t('Both', 'Ambos') : x}</option>)}
                                        </select>
                                    </td>
                                    <td data-label={t('Location', 'Sucursal')}>
                                        <select value={s.locationId} onChange={(e) => update(s.id, 'locationId', e.target.value)}>
                                            <option value="">{d.locations.length > 1 ? t('All', 'Todas') : '—'}</option>
                                            {d.locations.map((l) => <option key={l.id} value={l.id}>{l.name || '…'}</option>)}
                                        </select>
                                    </td>
                                    <td data-label={t('Phone', 'Teléfono')}><input type="tel" className={errFor(`staff.${s.id}.phone`) ? 'is-bad' : ''} title={errFor(`staff.${s.id}.phone`)} value={s.phone} onChange={(e) => update(s.id, 'phone', e.target.value)} /></td>
                                    <td data-label={t('Email', 'Correo')}><input type="email" className={errFor(`staff.${s.id}.email`) ? 'is-bad' : ''} title={errFor(`staff.${s.id}.email`)} value={s.email} onChange={(e) => update(s.id, 'email', e.target.value)} /></td>
                                    <td data-label={t('Access', 'Acceso')}>
                                        <select value={s.access} onChange={(e) => update(s.id, 'access', e.target.value)}>
                                            {STAFF_ACCESS.map((x) => <option key={x} value={x}>{x === 'staff' ? t('Staff', 'Personal') : x === 'manager' ? t('Manager', 'Gerente') : t('Owner', 'Dueño')}</option>)}
                                        </select>
                                    </td>
                                    <td><button type="button" className="tm-x" aria-label={t('Remove', 'Quitar')} onClick={() => remove(s.id)}>×</button></td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            )}
            {d.staff.length > 0 && <p className="tm-hint">{t(`${d.staff.length} on the list. Without an email or phone, a manager hands that person their invite in person.`, `${d.staff.length} en la lista. Sin correo ni teléfono, un gerente le da la invitación en persona.`)}</p>}
        </>
    );
}

function ReviewStep({ d, set, t, lang, errFor, go }) {
    const def = POS_PROVIDERS[d.pos.provider];
    const locName = (id) => d.locations.find((l) => l.id === id)?.name || t('All locations', 'Todas');
    const counts = d.staff.reduce((a, s) => { a[s.access] = (a[s.access] || 0) + 1; return a; }, {});
    const Row = ({ label, children, stepIdx }) => (
        <div className="tm-review-row">
            <dt>{label}</dt><dd>{children}</dd>
            <button type="button" className="tm-link" onClick={() => go(stepIdx)}>{t('Edit', 'Editar')}</button>
        </div>
    );
    return (
        <>
            <StepHead title={t('Check everything', 'Revisa todo')} lead={t('You can change all of this later in Settings.', 'Puedes cambiar todo esto después en Ajustes.')} />
            <dl className="tm-review">
                <Row label={t('Restaurant', 'Restaurante')} stepIdx={0}>{d.restaurant.name}<br /><span className="tm-muted">{d.restaurant.ownerName} · {d.restaurant.ownerEmail}</span></Row>
                <Row label={t('Brand', 'Marca')} stepIdx={1}>
                    <span className="tm-review-brand">
                        {d.brand.logoDataUrl ? <img src={d.brand.logoDataUrl} alt="" /> : <span className="tm-muted">{t('No logo', 'Sin logo')}</span>}
                        <span className="tm-review-color" style={{ background: d.brand.color }} />{d.brand.color}
                    </span>
                </Row>
                <Row label={t('Locations', 'Sucursales')} stepIdx={2}>{d.locations.map((l) => l.name).join(', ')}</Row>
                <Row label="POS" stepIdx={3}>
                    {def ? (d.pos.provider === 'none' ? t('None yet', 'Ninguno') : d.pos.provider === 'other' ? d.pos.fields.name : def.name) : '—'}
                    {d.pos.tested && <span className="tm-ok"> · ✓ {t('connected', 'conectado')}</span>}
                    {d.pos.provider === 'toast' && !d.pos.tested && <span className="tm-muted"> · {t('not tested yet', 'sin probar')}</span>}
                </Row>
                <Row label={t('Team', 'Equipo')} stepIdx={4}>
                    {d.staff.length
                        ? t(`${d.staff.length} ${d.staff.length === 1 ? 'person' : 'people'} · ${counts.manager || 0} ${counts.manager === 1 ? 'manager' : 'managers'} · ${counts.owner || 0} ${counts.owner === 1 ? 'owner' : 'owners'}`, `${d.staff.length} personas · ${counts.manager || 0} gerentes · ${counts.owner || 0} dueños`)
                        : t('Add later', 'Agregar después')}
                    {d.staff.length > 0 && <span className="tm-muted"><br />{[...new Set(d.staff.map((s) => locName(s.locationId)))].join(' · ')}</span>}
                </Row>
            </dl>
            <label className={`tm-check ${errFor('acceptedTerms') ? 'has-error' : ''}`}>
                <input type="checkbox" checked={d.acceptedTerms} onChange={(e) => set('acceptedTerms', e.target.checked)} />
                <span>{t('I\'m authorized to set this up for the restaurant and to share our POS access.', 'Estoy autorizado para configurar esto para el restaurante y compartir el acceso a nuestro POS.')}</span>
            </label>
            {errFor('acceptedTerms') && <span className="tm-error">{t('Please confirm to continue', 'Confirma para continuar')}</span>}
            <p className="tm-hint">{lang === 'es' ? 'El pago se configura después.' : 'Billing comes later — nothing is charged now.'}</p>
        </>
    );
}
