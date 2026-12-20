// 2026-12-19 chat reach audit — phone alerts go out in each person's own
// language. Before, every push carried the sender's words: 24 staff use the
// app in Spanish and got English alerts (and the other way round).
//
// Pure helpers + one translate call. EVERY failure falls back to the
// original text: a late or broken translation must never cost someone the
// alert itself.

const URL_RE = /https?:\/\/\S+/g;

// Nothing to translate in "👍", "ok", a bare link or a bare @name.
function worthTranslating(text, names = []) {
    let s = String(text || "").replace(URL_RE, " ");
    for (const n of names) if (n) s = s.split(`@${n}`).join(" ");
    return (s.match(/\p{L}/gu) || []).length >= 3;
}

const escHtml = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const unescHtml = (s) => s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, "\"").replace(/&apos;/g, "'").replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

// Names, links and "DD Mau" are marked so they come back untouched
// ("@Blanca" must not turn into "@White").
function protect(text, names = []) {
    const keep = [...new Set([
        ...(String(text).match(URL_RE) || []),
        ...names.filter(Boolean).map((n) => `@${n}`),
        "DD Mau",
    ])].sort((a, b) => b.length - a.length);
    const rx = new RegExp(keep.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g");
    let out = "";
    let last = 0;
    for (const m of String(text).matchAll(rx)) {
        out += escHtml(text.slice(last, m.index)) + `<span class="notranslate">${escHtml(m[0])}</span>`;
        last = m.index + m[0].length;
    }
    return (out + escHtml(String(text).slice(last))).replace(/\r?\n/g, "<br>");
}

function unprotect(html) {
    return unescHtml(String(html || "")
        .replace(/\s*<br\s*\/?>\s*/gi, "\n")
        .replace(/<[^>]+>/g, "")).trim();
}

// null = no language on their record: they get the sender's own words, as
// before. Guessing English would translate Spanish away from Spanish speakers.
const langOf = (person) => {
    const l = person && person.preferredLanguage;
    return l === "es" || l === "en" ? l : null;
};
const base = (l) => String(l || "").toLowerCase().split("-")[0];

// → { source, byLang: { en?, es? } }. byLang only holds languages that really
// needed a translation; callers use `byLang[lang] || original`.
// translate(html, target) → { html, source }
async function translateFor({ text, langs, names = [], known = {}, knownSource = null, translate, timeoutMs = 6000 }) {
    const byLang = {};
    let source = knownSource ? base(knownSource) : null;
    if (!worthTranslating(text, names)) return { source, byLang };
    // Spanish first: most chat is English, so one call usually settles it.
    const want = ["es", "en"].filter((l) => langs.includes(l));
    const html = protect(text, names);
    const run = (async () => {
        for (const lang of want) {
            if (source === lang) continue;
            if (known[lang]) { byLang[lang] = known[lang]; continue; }
            const r = await translate(html, lang);
            if (r && r.source) source = base(r.source);
            if (source === lang) continue;
            const out = unprotect(r && r.html);
            if (out && out !== String(text).trim()) byLang[lang] = out;
        }
    })();
    let timer;
    const stop = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error("translate timeout")), timeoutMs); });
    try {
        await Promise.race([run, stop]);
    } catch (e) {
        run.catch(() => {});
        return { source, byLang: { ...byLang }, error: (e && e.message) || "failed" };
    } finally {
        clearTimeout(timer);
    }
    return { source, byLang };
}

// Google Cloud Translation v2, same service the Translate button uses.
function googleTranslator(GoogleAuth) {
    let session = null;
    return async (html, target) => {
        if (!session) {
            const auth = new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/cloud-translation"] });
            session = Promise.all([auth.getClient(), auth.getProjectId()]);
            session.catch(() => { session = null; });
        }
        const [client, projectId] = await session;
        const token = (await client.getAccessToken()).token;
        const resp = await fetch("https://translation.googleapis.com/language/translate/v2", {
            method: "POST",
            headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "x-goog-user-project": projectId },
            body: JSON.stringify({ q: html, target, format: "html" }),
        });
        if (!resp.ok) throw new Error(`translate API ${resp.status}`);
        const tr = (await resp.json())?.data?.translations?.[0] || {};
        return { html: tr.translatedText || "", source: tr.detectedSourceLanguage || null };
    };
}

// The words around a message, in the reader's language.
function previewFor(msg, lang, text) {
    const es = lang === "es";
    const d86 = msg.eightySixData || {};
    switch (msg.type || "text") {
        case "image": return es ? "📷 Foto" : "📷 Photo";
        case "video": return "🎬 Video";
        case "audio": return es ? "🎤 Nota de voz" : "🎤 Voice";
        case "file": return `📎 ${msg.filename || (es ? "Archivo" : "File")}`;
        case "poll": return `📊 ${text || (es ? "Encuesta" : "Poll")}`;
        case "eighty_six_alert": return `${d86.transition === "in"
            ? (es ? "✅ Disponible otra vez" : "✅ Back in stock") : "🚫 86"}: ${d86.itemName || (es ? "artículo" : "item")}`;
        default: return String(text || "");
    }
}

// The text of a message that can be translated (null = nothing to translate).
function translatableText(msg) {
    const type = msg.type || "text";
    if (type === "poll") return String((msg.poll && msg.poll.question) || "");
    if (["image", "video", "audio", "file", "eighty_six_alert"].includes(type)) return null;
    return String(msg.text || "");   // text, training_assignment, anything newer
}

module.exports = { worthTranslating, protect, unprotect, translateFor, googleTranslator, langOf, previewFor, translatableText };
