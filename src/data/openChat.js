// Which chat thread is on screen right now (2026-12-10). The in-app
// notification banner skips messages for the thread you're already reading.
let _openChatId = null;
export function setOpenChatId(id) { _openChatId = id ? String(id) : null; }
export function getOpenChatId() { return _openChatId; }
