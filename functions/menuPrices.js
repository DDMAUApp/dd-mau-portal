// Price check: read every printed price off a menu (PDF or image) with Claude.
// Pure helpers for the aiReadMenuPrices callable (index.js) so the prompt, the
// output schema and the cleanup can be tested without the network.
//
// Built for any restaurant (SaaS-ready): nothing here knows DD Mau's menu. The result
// is one line per printed price; matching those lines to POS items happens in the
// app (src/data/priceCheck.js), where an owner confirms anything it can't match.
"use strict";

const MODEL = "claude-opus-5-5";
const MAX_FILES = 6;
const MAX_PDF_BYTES = 20 * 1024 * 1024;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

// Only this project's Storage, and only the two folders the price check reads from.
function priceFileUrlAllowed(raw) {
    let u;
    try { u = new URL(raw); } catch { return false; }
    if (u.protocol !== "https:") return false;
    const host = u.hostname.toLowerCase();
    const bucket = "dd-mau-staff-app(?:\\.firebasestorage\\.app|\\.appspot\\.com)?";
    const folder = "(?:menu_imports|tv_images)";
    if (host === "firebasestorage.googleapis.com") {
        return new RegExp(`^/v0/b/${bucket}/o/${folder}%2F[^/]+$`).test(u.pathname);
    }
    if (host === "storage.googleapis.com") {
        return new RegExp(`^/${bucket}/${folder}/[^/]+$`).test(u.pathname);
    }
    return false;
}

const SYSTEM = [
    "You read restaurant menus and list every price printed on them, exactly as printed.",
    "",
    "Return one line per printed price:",
    "- section: the heading of the box or area the price is in (e.g. \"Bowls\", \"Drinks\"). Empty if none.",
    "- item: the dish or drink. When a box lists choices (proteins, sizes, flavors, styles) each with its own price, item is the dish/box name (e.g. \"Bowls\") and option is the row label (e.g. \"Combo\").",
    "- option: the choice for that price, or \"\" when the price is for the whole item.",
    "- price: the price in dollars as a number. Small raised or smaller digits right after a whole-dollar price are cents in tenths: \"$17\" followed by a small \"5\" is 17.50, \"$12\" with a small \"5\" is 12.50. A written \".50\" is 0.50.",
    "- kind: \"addon\" for add-ons, substitutions and upcharges (\"+$1\", \"sub brown rice $2.50\", \"add flavor +$1\"); otherwise \"item\".",
    "- unsure: true when you cannot read a digit or a name with confidence.",
    "- page: which file/page it came from, counting from 1.",
    "",
    "Rules:",
    "- Copy names as printed. Don't fix spelling, translate, or merge similar items.",
    "- Keep counts and sizes in the name, e.g. \"Crab Rangoons (3)\". When one row shows two prices for two sizes or counts, make two lines.",
    "- The same item in two places gets two lines.",
    "- Skip anything that isn't a menu price: phone numbers, dates, addresses, calories, notes like \"prices are subject to change\".",
    "- Don't invent anything. If a price is not printed, leave that item out.",
].join("\n");

const OUTPUT_SCHEMA = {
    type: "object",
    additionalProperties: false,
    required: ["lines"],
    properties: {
        lines: {
            type: "array",
            items: {
                type: "object",
                additionalProperties: false,
                required: ["section", "item", "option", "price", "kind", "unsure", "page"],
                properties: {
                    section: { type: "string" },
                    item: { type: "string" },
                    option: { type: "string" },
                    price: { type: "number" },
                    kind: { type: "string", enum: ["item", "addon"] },
                    unsure: { type: "boolean" },
                    page: { type: "integer" },
                },
            },
        },
    },
};

// files: [{ mediaType, base64 }]
function buildRequest(files, { effort = "high" } = {}) {
    const content = files.map((f) => (f.mediaType === "application/pdf"
        ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: f.base64 } }
        : { type: "image", source: { type: "base64", media_type: f.mediaType, data: f.base64 } }));
    content.push({ type: "text", text: `List every price printed on ${files.length === 1 ? "this menu" : `these ${files.length} menu files (page numbers follow this order)`}.` });
    return {
        model: MODEL,
        max_tokens: 32000,
        system: SYSTEM,
        output_config: { effort, format: { type: "json_schema", schema: OUTPUT_SCHEMA } },
        fallbacks: "default",
        messages: [{ role: "user", content }],
    };
}

const clip = (v, n) => String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, n);

// Model output → clean lines. Drops anything malformed instead of passing it on.
function cleanLines(parsed) {
    const rows = Array.isArray(parsed && parsed.lines) ? parsed.lines : [];
    const out = [];
    for (const r of rows) {
        if (!r || typeof r !== "object") continue;
        const price = Number(r.price);
        if (!Number.isFinite(price) || price < 0 || price > 10000) continue;
        const item = clip(r.item, 120);
        if (!item) continue;
        out.push({
            section: clip(r.section, 80),
            item,
            option: clip(r.option, 80),
            price: Math.round(price * 100) / 100,
            kind: r.kind === "addon" ? "addon" : "item",
            unsure: r.unsure === true,
            page: Number.isInteger(r.page) && r.page > 0 ? r.page : 1,
        });
        if (out.length >= 1000) break;
    }
    return out;
}

// Anthropic response body → { lines } or throws a short, user-safe message.
function parseResponse(body) {
    if (!body || typeof body !== "object") throw new Error("empty response");
    if (body.stop_reason === "refusal") throw new Error("the menu reader declined this file");
    if (body.stop_reason === "max_tokens") throw new Error("menu too long to read in one go — try fewer pages at a time");
    const text = (Array.isArray(body.content) ? body.content : []).filter((c) => c && c.type === "text").map((c) => c.text).join("");
    let parsed;
    try { parsed = JSON.parse(text); } catch { throw new Error("could not read the menu reader's answer"); }
    return { lines: cleanLines(parsed) };
}

module.exports = {
    MODEL, MAX_FILES, MAX_PDF_BYTES, MAX_IMAGE_BYTES, SYSTEM, OUTPUT_SCHEMA,
    priceFileUrlAllowed, buildRequest, cleanLines, parseResponse,
};
