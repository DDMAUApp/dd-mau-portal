// 2026-12-09 chat audit — keep "everyone who should be in this chat IS in
// it" on the SERVER. Before, new hires joined their FOH/BOH/store groups only
// when a manager happened to open the Chat tab (and that device could still
// be on the built-in default roster), and 📣 Announcements only gained people
// when someone posted. Runs on every roster change; ADD-only, like the app.
//
// matchesAudience MUST mirror src/data/chat.js matchesAudienceFilter — a test
// (functions/chatAudience.test.js) runs both on the same roster.
const ADMIN_IDS = new Set([40, 41]);
const AUDIENCE_AUTO_KEYS = [
    "foh", "boh", "managers", "webster", "maryland",
    "foh-webster", "foh-maryland", "boh-webster", "boh-maryland", "all",
];

function matchesAudience(s, key) {
    if (!s || !key || key === "all") return true;
    const role = s.role || "";
    const isFoh = s.scheduleSide === "foh" || s.side === "foh" || /foh|front|server|cashier|host|bartender/i.test(role);
    const isBoh = s.scheduleSide === "boh" || s.side === "boh" || /boh|kitchen|cook|prep|dish/i.test(role);
    const isMgr = ADMIN_IDS.has(s.id) || /manager|owner/i.test(role);
    const atLoc = (loc) => s.location === loc || s.location === "both";
    switch (key) {
        case "foh": return isFoh;
        case "boh": return isBoh;
        case "managers": return isMgr;
        case "webster": return atLoc("webster");
        case "maryland": return atLoc("maryland");
        case "foh-webster": return isFoh && atLoc("webster");
        case "foh-maryland": return isFoh && atLoc("maryland");
        case "boh-webster": return isBoh && atLoc("webster");
        case "boh-maryland": return isBoh && atLoc("maryland");
        default: return true;
    }
}

// Only the fields that decide membership — sign-in stamps / push tokens
// (most roster writes) change nothing here, so the trigger skips them.
function membershipSignature(list) {
    return JSON.stringify((Array.isArray(list) ? list : [])
        .filter((s) => s && s.name)
        .map((s) => [s.name, s.id, s.role || "", s.location || "", s.scheduleSide || "", s.side || "", s.active === false ? 0 : 1])
        .sort());
}

// chats: [{ id, type, autoAudience, channelKey, deletedAt, members }]
// Returns [{ id, add: [names] }] for chats missing someone.
function planAudienceAdds(chats, roster) {
    const people = (Array.isArray(roster) ? roster : []).filter((s) => s && s.name && s.active !== false);
    const out = [];
    for (const c of chats || []) {
        if (!c || c.deletedAt) continue;
        let want = null;
        if (c.type === "channel" && c.channelKey === "announcements") want = people.map((s) => s.name);
        else if (c.type === "group" && AUDIENCE_AUTO_KEYS.includes(c.autoAudience)) {
            want = people.filter((s) => matchesAudience(s, c.autoAudience)).map((s) => s.name);
        }
        if (!want) continue;
        const cur = new Set(Array.isArray(c.members) ? c.members : []);
        const add = [...new Set(want.filter((n) => !cur.has(n)))];
        if (add.length) out.push({ id: c.id, add });
    }
    return out;
}

module.exports = { matchesAudience, membershipSignature, planAudienceAdds, AUDIENCE_AUTO_KEYS };
