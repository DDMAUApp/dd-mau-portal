// 2026-12-19 chat reach audit — a message a manager marked Important gets ONE
// second alert, after a few hours, to the people who still haven't read it.
// Pure rules; index.js does the reads and writes.
const REMIND_AFTER_MS = 3 * 60 * 60 * 1000;
const GIVE_UP_MS = 3 * 24 * 60 * 60 * 1000;
const OPEN_HOUR = 9;    // Central. Nobody's phone buzzes overnight:
const CLOSE_HOUR = 21;  // a message due at 11 PM reminds at 9 AM.

const ms = (t) => (t && typeof t.toMillis === "function" ? t.toMillis() : 0);

function centralHour(now) {
    return Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", hour: "numeric", hourCycle: "h23" }).format(now));
}
const inReminderHours = (now) => { const h = centralHour(now); return h >= OPEN_HOUR && h < CLOSE_HOUR; };

// 'wait' | 'send' | 'expire'
function reminderStep(job, now) {
    const at = ms(job.messageAt);
    if (!at || now.getTime() - at > GIVE_UP_MS) return "expire";
    if (now.getTime() - at < REMIND_AFTER_MS) return "wait";
    return inReminderHours(now) ? "send" : "wait";
}

// Members who haven't opened the chat since the message, still on the roster.
function whoHasNotRead({ chat, msg, roster }) {
    const at = ms(msg.createdAt);
    const active = new Set((roster || []).filter((s) => s && s.name && s.active !== false).map((s) => s.name));
    const read = chat.lastReadByName || {};
    return [...new Set(chat.members || [])].filter((n) => n && n !== msg.senderName && active.has(n) && ms(read[n]) < at);
}

module.exports = { REMIND_AFTER_MS, GIVE_UP_MS, reminderStep, inReminderHours, whoHasNotRead };
