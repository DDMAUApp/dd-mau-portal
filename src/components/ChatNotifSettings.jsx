// ChatNotifSettings — per-user notification policy editor.
//
// Stored at /chat_prefs/{staffName} as a single doc. The notification
// dispatch path will read this to honor quiet hours + channel mute.
// (Full Cloud Function enforcement is a follow-up; for v1 the doc is
// written + the client respects mutes on its own bell badge.)
//
// TODO multi-tenant: move to orgs/{orgId}/members/{userId}.notifPolicy.

import { useState, useEffect } from 'react';
import { db } from '../firebase';
import {
    doc, serverTimestamp,
    getDoc as _fsGetDoc,
    getDocFromServer as _fsGetDocFromServer,
    setDoc as _fsSetDoc,
} from 'firebase/firestore';
// 2026-09-23 chat audit m1 — watchdog shadows (see firestoreRevive.js).
// Load = read posture (revive on hang, no pill); Save = write posture.
import { watchdogWrite, watchdogRead } from '../data/firestoreRevive';
const getDoc = (...a) => watchdogRead(_fsGetDoc(...a));
const getDocFromServer = (...a) => watchdogRead(_fsGetDocFromServer(...a));
const setDoc = (...a) => watchdogWrite(_fsSetDoc(...a));
import { DEFAULT_NOTIF_POLICY } from '../data/chat';
import { recordAudit } from '../data/audit';
import { toast } from '../toast';
import EnableNotificationsBanner from './EnableNotificationsBanner';
import ModalPortal from './ModalPortal';
import AlertsStatusList from './AlertsStatusList';
import PushMissesCard from './PushMissesCard';
import { canPostAnnouncements } from '../data/chatPermissions';
import { isAdminId, isManagerRoleTitle } from '../data/staff';

export default function ChatNotifSettings({
    chats, language = 'en', staffName, staffList = [], setStaffList, viewer, onClose,
}) {
    const isEs = language === 'es';
    const tx = (en, es) => isEs ? es : en;

    const [policy, setPolicy] = useState(DEFAULT_NOTIF_POLICY);
    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState(false);

    useEffect(() => {
        if (!staffName) return;
        (async () => {
            try {
                const ref = doc(db, 'chat_prefs', staffName);
                let snap = await getDoc(ref);
                // EMPTY-FROM-CACHE guard (house rule, 2026-08-12): after a
                // revive a pending getDoc can resolve from an empty cache —
                // the form would show DEFAULTS and Save (merge of the whole
                // policy) would overwrite the real prefs. Confirm with the
                // server before trusting "doesn't exist".
                if (!snap.exists() && snap.metadata?.fromCache) {
                    try { snap = await getDocFromServer(ref); } catch { /* offline — keep defaults */ }
                }
                if (snap.exists()) {
                    setPolicy({ ...DEFAULT_NOTIF_POLICY, ...snap.data() });
                }
            } catch (e) {
                console.warn('load notif policy:', e);
            } finally {
                setLoading(false);
            }
        })();
    }, [staffName]);

    async function handleSave() {
        if (busy) return;
        setBusy(true);
        try {
            await setDoc(doc(db, 'chat_prefs', staffName), {
                ...policy,
                staffName,
                updatedAt: serverTimestamp(),
            }, { merge: true });
            recordAudit({
                action: 'chat.notif_policy.update',
                actorName: staffName,
                actorId: viewer?.id,
                targetType: 'chat_prefs',
                targetId: staffName,
                details: { quietHours: !!policy.quietHours, digestMode: policy.digestMode },
            });
            onClose();
        } catch (e) {
            console.error('save notif policy:', e);
            toast(tx('Save failed', 'Error al guardar'), { kind: 'error' });
        } finally {
            setBusy(false);
        }
    }

    function updateChannelPref(chatId, value) {
        setPolicy(p => ({
            ...p,
            channelPrefs: { ...p.channelPrefs, [chatId]: value },
        }));
    }

    if (loading) {
        return (
            <ModalPortal>
            <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center" onClick={onClose}>
                <div className="text-white text-sm">{tx('Loading…', 'Cargando…')}</div>
            </div>
            </ModalPortal>
        );
    }

    return (
        <ModalPortal>
        <div className="fixed inset-0 z-50 bg-black/50 flex items-end md:items-center justify-center" onClick={onClose}>
            <div className="bg-white w-full md:max-w-md md:rounded-2xl rounded-t-2xl flex flex-col max-h-[90vh] shadow-xl" onClick={(e) => e.stopPropagation()}>
                <div className="md:hidden flex justify-center pt-2 pb-1">
                    <div className="w-10 h-1 bg-dd-line rounded-full" />
                </div>
                <div className="px-4 py-3 border-b border-dd-line flex items-center justify-between safe-top">
                    <h2 className="text-lg font-black text-dd-text">🔔 {tx('Notification settings', 'Notificaciones')}</h2>
                    <button onClick={onClose} className="w-8 h-8 rounded-full hover:bg-dd-bg flex items-center justify-center">✕</button>
                </div>

                <div className="flex-1 overflow-y-auto p-4 space-y-5">
                    {/* Enable-notifications affordance — renders null when
                        Notification.permission === 'granted'. Lets a user
                        who previously denied (or never accepted) the OS
                        prompt re-enable from inside the settings panel.
                        Same component used on the Home page banner, just
                        rendered inside the modal. Tap originates from the
                        user clicking inside this surface, so iOS Safari
                        treats it as a valid gesture for requestPermission. */}
                    <EnableNotificationsBanner
                        staffName={staffName}
                        staffList={staffList}
                        setStaffList={setStaffList}
                        language={language}
                    />

                    {canPostAnnouncements(viewer, isAdminId(viewer?.id), isManagerRoleTitle(viewer?.role)) && (
                        <>
                            <AlertsStatusList language={language} staffName={staffName} startOpen={false} />
                            <PushMissesCard language={language} />
                        </>
                    )}

                    {/* Master push toggle */}
                    <label className="flex items-center justify-between gap-3 p-3 rounded-lg bg-dd-bg cursor-pointer">
                        <div>
                            <div className="text-sm font-black text-dd-text">📲 {tx('Push notifications', 'Notificaciones push')}</div>
                            <div className="text-[11px] text-dd-text-2">{tx('Master switch for all phone alerts.', 'Maestro para todas las alertas.')}</div>
                        </div>
                        <input
                            type="checkbox"
                            checked={policy.pushEnabled !== false}
                            onChange={(e) => setPolicy(p => ({ ...p, pushEnabled: e.target.checked }))}
                            className="w-5 h-5"
                        />
                    </label>

                    {/* Quiet hours */}
                    <div className="p-3 rounded-lg border border-dd-line">
                        <label className="flex items-center justify-between gap-3 cursor-pointer">
                            <div>
                                <div className="text-sm font-black text-dd-text">🌙 {tx('Quiet hours', 'Horas silenciosas')}</div>
                                <div className="text-[11px] text-dd-text-2">{tx('Mute non-emergency pushes between these hours.', 'Silenciar pushes no urgentes en estas horas.')}</div>
                            </div>
                            <input
                                type="checkbox"
                                checked={!!policy.quietHours}
                                onChange={(e) => setPolicy(p => ({
                                    ...p,
                                    quietHours: e.target.checked ? { start: '22:00', end: '06:00' } : null,
                                }))}
                                className="w-5 h-5"
                            />
                        </label>
                        {policy.quietHours && (
                            <div className="mt-3 flex items-center gap-2 pl-1">
                                <label className="text-[11px] font-bold text-dd-text-2">{tx('From', 'Desde')}</label>
                                <input
                                    type="time"
                                    value={policy.quietHours.start}
                                    onChange={(e) => setPolicy(p => ({ ...p, quietHours: { ...p.quietHours, start: e.target.value } }))}
                                    className="px-2 py-1 rounded border border-dd-line text-sm"
                                />
                                <label className="text-[11px] font-bold text-dd-text-2">{tx('to', 'hasta')}</label>
                                <input
                                    type="time"
                                    value={policy.quietHours.end}
                                    onChange={(e) => setPolicy(p => ({ ...p, quietHours: { ...p.quietHours, end: e.target.value } }))}
                                    className="px-2 py-1 rounded border border-dd-line text-sm"
                                />
                            </div>
                        )}
                        <p className="mt-2 text-[10px] text-dd-text-2 italic">
                            {tx('Chat messages, emergency 86 alerts, and ack-required announcements still pierce quiet hours — the team needs to reach you in real time.',
                                'Los mensajes de chat, alertas 86 y anuncios con acuse aún suenan — el equipo necesita alcanzarte en tiempo real.')}
                        </p>
                    </div>

                    {/* Digest mode — REMOVED 2026-09-02 (chat audit): the
                        select wrote digestMode to chat_prefs but no
                        batcher exists server-side, so it was a dead
                        switch promising behavior that never happened.
                        Rebuild the UI alongside a real digest pump. */}

                    {/* Auto-translate */}
                    {/* Bilingual team — Andrew kept this for staff who
                        only read one language. ON = every foreign
                        message kicks the Cloud Function on view so the
                        translation appears as a chip without a tap.
                        OFF = the chip is still there per-message, the
                        viewer just has to tap it to call the API. The
                        per-message cache lives on the message doc so
                        every member only pays the translation cost
                        the first time it's requested. */}
                    <div className="p-3 rounded-lg border border-dd-line bg-dd-sage-50/50">
                        <label className="flex items-center justify-between gap-3 cursor-pointer">
                            <div className="flex-1 min-w-0">
                                <div className="text-sm font-black text-dd-text">🌐 {tx('Auto-translate messages', 'Traducir automáticamente')}</div>
                                <div className="text-[11px] text-dd-text-2 mt-0.5">
                                    {tx('Show every foreign-language message translated into your language. Tap the chip to see the original.',
                                        'Muestra cada mensaje en otro idioma traducido al tuyo. Toca el chip para ver el original.')}
                                </div>
                            </div>
                            <input
                                type="checkbox"
                                checked={!!policy.autoTranslate}
                                onChange={(e) => setPolicy(p => ({ ...p, autoTranslate: e.target.checked }))}
                                className="w-5 h-5"
                            />
                        </label>
                        <p className="mt-2 text-[10px] text-dd-text-2 italic">
                            {tx('Per-message manual "🌐 Translate" still works either way. This just removes the tap step.',
                                'El botón "🌐 Traducir" por mensaje sigue funcionando. Esto solo evita el toque.')}
                        </p>
                    </div>

                    {/* Per-channel prefs */}
                    <div>
                        <div className="text-sm font-black text-dd-text mb-1">📍 {tx('Per-channel', 'Por canal')}</div>
                        <p className="text-[11px] text-dd-text-2 mb-2 italic">
                            {tx('"Mute" silences the OS-level push but every chat message still lands in your bell drawer. Critical for ops.',
                                '"Silenciar" calla el push del sistema pero los mensajes siguen llegando a tu campana.')}
                        </p>
                        <div className="border border-dd-line rounded-lg divide-y divide-dd-line/60">
                            {(chats || []).filter(c => c.type !== 'dm').slice(0, 30).map(c => (
                                <div key={c.id} className="flex items-center gap-3 px-3 py-2">
                                    <span className="text-xl shrink-0">{c.emoji || (c.type === 'channel' ? '#' : '👥')}</span>
                                    <span className="flex-1 min-w-0 text-sm font-bold text-dd-text truncate">{c.name}</span>
                                    <select
                                        value={policy.channelPrefs?.[c.id] || 'all'}
                                        onChange={(e) => updateChannelPref(c.id, e.target.value)}
                                        className="px-2 py-1 rounded border border-dd-line bg-white text-xs font-bold"
                                    >
                                        <option value="all">{tx('All', 'Todo')}</option>
                                        <option value="mentions">@{tx('Mentions', 'Menciones')}</option>
                                        <option value="none">{tx('Mute', 'Silenciar')}</option>
                                    </select>
                                </div>
                            ))}
                        </div>
                    </div>
                </div>

                <div className="px-4 py-3 border-t border-dd-line flex items-center justify-end gap-3 shrink-0">
                    <button onClick={onClose} className="px-3 py-2 rounded-full text-sm font-bold text-dd-text-2 hover:bg-dd-bg">
                        {tx('Cancel', 'Cancelar')}
                    </button>
                    <button
                        onClick={handleSave}
                        disabled={busy}
                        className="px-4 py-2 rounded-full bg-dd-green text-white font-bold text-sm shadow-sm disabled:opacity-40 hover:bg-dd-green-700"
                    >
                        {busy ? tx('Saving…', 'Guardando…') : tx('Save', 'Guardar')}
                    </button>
                </div>
            </div>
        </div>
        </ModalPortal>
    );
}
