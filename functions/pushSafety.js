// Push payload safety (2026-12-09 lockdown). Until real sign-in exists,
// anyone can create a /notifications doc, so the server must not trust
// its link/title/body. Every link the app itself writes is an in-app
// path ("/", "/?tab=chat", ...), so outside URLs are dropped to "/".
"use strict";

function safePushLink(link) {
    if (typeof link !== "string") return "/";
    const s = link.trim();
    // In-app path only: starts with exactly one "/", no "//" (protocol-
    // relative), no backslash tricks, no control characters.
    if (!/^\/(?![/\\])/.test(s)) return "/";
    if (/[\\\u0000-\u001f]/.test(s)) return "/";
    return s.slice(0, 500);
}

function clampText(value, max, fallback = "") {
    const s = typeof value === "string" ? value : (value == null ? "" : String(value));
    const t = s || fallback;
    return t.length > max ? t.slice(0, max - 1) + "…" : t;
}

module.exports = { safePushLink, clampText };
