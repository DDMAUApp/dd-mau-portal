// 2026-12-09 — Andrew: staff "have to log out and exit app" to get chat
// notifications back. The app registered a phone for push ONCE per app
// launch; if that phone's entry later went missing from the person's record
// (e.g. a coworker signed in on it, an admin reset), nothing put it back
// until the app was killed and reopened. App now re-checks on every roster
// update and every return to the app, and re-registers when this test says
// the signed-in person no longer holds this device.

// True only when we KNOW this device is missing: the roster loaded, the person
// is on it, this device has an id, and none of their entries carry it.
// 2026-12-09 — `currentToken` (optional): the newest token this phone got
// from Apple/Google. If the roster holds a DIFFERENT token for this device,
// pushes are going to a dead token → also "missing".
export function deviceTokenMissing(staffData, staffName, deviceId, currentToken = null) {
    if (!staffName || !deviceId) return false;
    const list = staffData && Array.isArray(staffData.list) ? staffData.list : null;
    if (!list) return false;
    const me = list.find((s) => s && s.name === staffName);
    if (!me) return false;
    const tokens = Array.isArray(me.fcmTokens) ? me.fcmTokens : [];
    const mine = tokens.filter((t) => t && t.token && t.deviceId === deviceId);
    if (mine.length === 0) return true;
    if (currentToken && !mine.some((t) => t.token === currentToken)) return true;
    return false;
}

// Spacing between automatic re-registers, so a failing one can't loop.
export const SELF_HEAL_MIN_GAP_MS = 60 * 1000;
