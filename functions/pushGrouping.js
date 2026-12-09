// 2026-12-09 — how an iOS push is collapsed / grouped on the phone.
// Chat pushes: collapse only with a retry of the SAME notification doc (so
// every message keeps its own banner, like a text message) and group by
// conversation. Everything else keeps the old behavior (collapse by tag).
const CHAT_TYPES = new Set(["chat_message", "chat_mention", "chat_reply"]);

function chatPushGrouping(notif, notifId) {
    if (!notif || !CHAT_TYPES.has(notif.type) || !notifId) return {};
    const out = { collapseId: String(notifId) };
    if (notif.chatId) out.threadId = `chat:${notif.chatId}`;
    return out;
}

module.exports = { chatPushGrouping, CHAT_TYPES };
