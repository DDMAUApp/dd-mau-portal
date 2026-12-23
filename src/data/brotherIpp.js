// brotherIpp.js — print to a Brother QL-820NWB DIRECTLY over Wi-Fi, from the
// app, with NO Pi and NO AirPrint dialog. We build an Apple-Raster (image/urf)
// job and POST it over IPP to the printer's :631 endpoint, exactly like the
// Epson talks ePOS over HTTP. The byte format here is HARDWARE-VALIDATED against
// the real QL-820NWB (a captured known-good CUPS/AirPrint job was reverse-
// engineered; see memory project_brother_direct_ipp). The critical pieces a
// naive job was missing — and that this includes — are the `media-col` page
// geometry + `print-color-mode` + `print-quality`; without them the printer
// jams ("spool-area-full") and needs a power cycle.
//
// Transport: native CapacitorHttp with `dataType:'file'` (base64 → raw bytes),
// which sends the binary body over the OS network stack and bypasses the
// WebView's mixed-content block — the same reason the Epson path uses
// CapacitorHttp. This is LAN-only (the printing device must be on the store
// Wi-Fi with the printer) and native-only (web can't reach plain-http LAN).
//
// This module is self-contained and is NOT wired into the Epson path — the
// caller chooses it explicitly (a per-print "Brother" toggle). Epson is
// untouched.

import { Capacitor, CapacitorHttp } from '@capacitor/core';
import { TEST_MODE } from './testMode';

export const BROTHER_DPI = 300;
export const BROTHER_PORT = 631;
// 62mm continuous tape. CUPS/AirPrint render the imageable area as 664 px wide
// (62mm minus the printer's 3.03mm left+right margins) — match it exactly.
export const BROTHER_IMAGEABLE_W = 664;
export const BROTHER_MARGIN_HMM = 303;      // hundredths-mm (3.03mm) all sides
export const BROTHER_TAPE_W_HMM = 6200;     // 62.00mm tape width
const MM_PER_PX = 25.4 / BROTHER_DPI;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Apple Raster (URF) encoder ───────────────────────────────────────────
// Modified-PackBits, whole-pixel, validated against Apple's raster-stream.c
// reader. `rows` = array of Uint8Array (one 8-bit-gray byte per pixel;
// 0x00 = black ink, 0xFF = white).
function encodeLine(out, row, w) {
    const pend = w, plast = pend - 1;
    let p = 0;
    while (p < pend) {
        const s = p; p += 1;
        if (p === pend) {                                   // last single pixel
            out.push(0, row[s]);
        } else if (row[s] === row[p]) {                     // repeat run
            let c = 2;
            while (c < 128 && p < plast && row[p] === row[p + 1]) { c++; p++; }
            out.push(c - 1, row[p]); p++;
        } else {                                            // literal run
            let c = 1;
            while (c < 128 && p < plast && row[p] !== row[p + 1]) { c++; p++; }
            if (p >= plast && c < 128) { c++; p++; }
            out.push((257 - c) & 0xFF);
            for (let k = 0; k < c; k++) out.push(row[s + k]);
        }
    }
}

// rows: array of Uint8Array(width) grayscale. Returns Uint8Array of URF bytes.
export function rowsToUrf(rows, width, height, dpi = BROTHER_DPI) {
    const out = [];
    [0x55, 0x4E, 0x49, 0x52, 0x41, 0x53, 0x54, 0x00].forEach((b) => out.push(b)); // UNIRAST\0
    pushU32(out, 1);                                  // page count
    const hdr = new Array(32).fill(0);
    hdr[0] = 8;                                       // bitsPerPixel
    hdr[1] = 0;                                       // colorSpace 0 = 8-bit gray (SW)
    hdr[2] = 1;                                       // simplex
    hdr[3] = 0;                                       // quality byte (matches capture)
    setU32(hdr, 12, width);
    setU32(hdr, 16, height);
    setU32(hdr, 20, dpi);
    out.push(...hdr);
    let i = 0;
    while (i < rows.length) {
        let j = i + 1;
        while (j < rows.length && eqRow(rows[j], rows[i]) && (j - i) < 256) j++;
        out.push((j - i) - 1);                        // line-repeat byte
        encodeLine(out, rows[i], width);
        i = j;
    }
    return Uint8Array.from(out);
}

// Threshold an RGBA buffer to 1-bit ink and encode. <128 luma = black.
export function imageDataToUrf(rgba, width, height, dpi = BROTHER_DPI) {
    const rows = [];
    for (let y = 0; y < height; y++) {
        const row = new Uint8Array(width);
        for (let x = 0; x < width; x++) {
            const o = (y * width + x) * 4;
            const luma = rgba[o] * 0.299 + rgba[o + 1] * 0.587 + rgba[o + 2] * 0.114;
            row[x] = luma < 128 ? 0x00 : 0xFF;
        }
        rows.push(row);
    }
    return rowsToUrf(rows, width, height, dpi);
}

// ── IPP Print-Job builder (RFC 8010) ─────────────────────────────────────
function u16(n) { return [(n >>> 8) & 0xFF, n & 0xFF]; }
function pushU32(a, n) { a.push((n >>> 24) & 0xFF, (n >>> 16) & 0xFF, (n >>> 8) & 0xFF, n & 0xFF); }
function setU32(a, o, n) { a[o] = (n >>> 24) & 0xFF; a[o + 1] = (n >>> 16) & 0xFF; a[o + 2] = (n >>> 8) & 0xFF; a[o + 3] = n & 0xFF; }
function eqRow(a, b) { if (a.length !== b.length) return false; for (let k = 0; k < a.length; k++) if (a[k] !== b[k]) return false; return true; }

const TE = new TextEncoder();
function attr(out, tag, name, valueBytes) {
    const nb = TE.encode(name);
    out.push(tag, ...u16(nb.length), ...nb, ...u16(valueBytes.length), ...valueBytes);
}
function attrStr(out, tag, name, s) { attr(out, tag, name, Array.from(TE.encode(s))); }
function attrEnum(out, name, n) { attr(out, 0x23, name, [(n >>> 24) & 0xFF, (n >>> 16) & 0xFF, (n >>> 8) & 0xFF, n & 0xFF]); }
function memberName(out, s) { const vb = TE.encode(s); out.push(0x4a, ...u16(0), ...u16(vb.length), ...vb); }
function memberInt(out, n) { out.push(0x21, ...u16(0), ...u16(4), (n >>> 24) & 0xFF, (n >>> 16) & 0xFF, (n >>> 8) & 0xFF, n & 0xFF); }
function begColl(out, name) { const nb = TE.encode(name); out.push(0x34, ...u16(nb.length), ...nb, ...u16(0)); }
function endColl(out) { out.push(0x37, ...u16(0), ...u16(0)); }

function mediaCol(out, xHmm, yHmm, margin = BROTHER_MARGIN_HMM) {
    begColl(out, 'media-col');
    memberName(out, 'media-size'); begColl(out, '');
    memberName(out, 'x-dimension'); memberInt(out, xHmm);
    memberName(out, 'y-dimension'); memberInt(out, yHmm);
    endColl(out);
    memberName(out, 'media-top-margin'); memberInt(out, margin);
    memberName(out, 'media-left-margin'); memberInt(out, margin);
    memberName(out, 'media-right-margin'); memberInt(out, margin);
    memberName(out, 'media-bottom-margin'); memberInt(out, margin);
    endColl(out);
}

// Build the full IPP Print-Job request (header + attributes + URF document).
export function buildIppPrintJob({ host, port = BROTHER_PORT, urf, heightPx, jobName = 'DD Mau Label', user = 'ddmau', requestId = 1 }) {
    const yHmm = Math.round(heightPx * MM_PER_PX * 100);
    const uri = `ipp://${host}:${port}/ipp/print`;
    const out = [];
    out.push(0x02, 0x00, ...u16(0x0002));                 // version 2.0, Print-Job
    pushU32(out, requestId);
    out.push(0x01);                                       // operation-attributes
    attrStr(out, 0x47, 'attributes-charset', 'utf-8');
    attrStr(out, 0x48, 'attributes-natural-language', 'en-us');
    attrStr(out, 0x45, 'printer-uri', uri);
    attrStr(out, 0x42, 'requesting-user-name', user);
    attrStr(out, 0x42, 'job-name', jobName);
    attrStr(out, 0x49, 'document-format', 'image/urf');
    out.push(0x02);                                       // job-attributes
    mediaCol(out, BROTHER_TAPE_W_HMM, yHmm);
    attrStr(out, 0x44, 'print-color-mode', 'auto-monochrome');
    attrEnum(out, 'print-quality', 4);
    out.push(0x03);                                       // end-of-attributes
    const head = Uint8Array.from(out);
    const full = new Uint8Array(head.length + urf.length);
    full.set(head, 0); full.set(urf, head.length);
    return full;
}

function bytesToBase64(bytes) {
    let bin = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
}

// ── IPP response status (2026-09-23 review M3) ───────────────────────────
// An IPP printer reports job errors INSIDE an HTTP 200 body: bytes 0-1 are
// the IPP version, bytes 2-3 the status-code, bytes 4-7 the request-id
// (RFC 8010 §3.1.1). 0x0000-0x00FF = successful-*; anything above is a
// client/server error (not accepting jobs, busy, bad document…). We used to
// read only the HTTP status, so a rejected job looked printed.
//
// CapacitorHttp with responseType 'arraybuffer' hands back the body as a
// BASE64 STRING on both native platforms (iOS base64EncodedString; Android
// Base64.DEFAULT, which wraps lines — hence the whitespace strip). Returns
// null whenever the body isn't clearly an IPP response, so callers fall back
// to the old HTTP-status-only behavior instead of inventing a failure.
export function ippResponseBytes(data) {
    if (data == null) return null;
    if (data instanceof Uint8Array) return data;
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    if (typeof data !== 'string') return null;
    const s = data.replace(/\s+/g, '');
    if (!s || s.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(s)) return null;
    try {
        const bin = atob(s);
        const out = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
        return out;
    } catch {
        return null;
    }
}

// { version, statusCode, requestId } or null when `data` isn't a
// recognizable IPP response (wrong version bytes, wrong request-id, no
// attribute-group delimiter where one must be).
export function parseIppResponseStatus(data, expectedRequestId = null) {
    const b = ippResponseBytes(data);
    if (!b || b.length < 9) return null;
    const major = b[0], minor = b[1];
    if ((major !== 1 && major !== 2) || minor > 2) return null;
    const requestId = ((b[4] << 24) | (b[5] << 16) | (b[6] << 8) | b[7]) >>> 0;
    if (expectedRequestId != null && requestId !== (expectedRequestId >>> 0)) return null;
    // Byte 8 must be a delimiter tag (operation-attributes 0x01 … or the
    // end-of-attributes 0x03) — a cheap guard against a non-IPP body that
    // happens to start with plausible version bytes.
    if (b[8] < 0x01 || b[8] > 0x0F) return null;
    return { version: `${major}.${minor}`, statusCode: (b[2] << 8) | b[3], requestId };
}

export function ippStatusIsError(code) {
    return Number(code) > 0x00FF;
}

const IPP_STATUS_NAMES = Object.freeze({
    0x0400: 'bad request', 0x0401: 'forbidden', 0x0402: 'not authenticated',
    0x0403: 'not authorized', 0x0404: 'not possible', 0x0405: 'timeout',
    0x0406: 'not found', 0x0407: 'gone', 0x0408: 'request too large',
    0x0409: 'request value too long', 0x040A: 'document format not supported',
    0x040B: 'attributes or values not supported', 0x040C: 'URI scheme not supported',
    0x040D: 'charset not supported', 0x040E: 'conflicting attributes',
    0x040F: 'compression not supported', 0x0410: 'compression error',
    0x0411: 'document format error', 0x0412: 'document access error',
    0x0500: 'internal error', 0x0501: 'operation not supported',
    0x0502: 'service unavailable', 0x0503: 'IPP version not supported',
    0x0504: 'device error', 0x0505: 'temporary error', 0x0506: 'not accepting jobs',
    0x0507: 'busy', 0x0508: 'job canceled', 0x0509: 'multiple-document jobs not supported',
});

// Human-readable reason for the print log / debugging (English only — the
// staff-facing toast is the bilingual 'printer_rejected' mapping).
export function ippStatusMessage(code) {
    const n = Number(code) || 0;
    const hex = `0x${n.toString(16).padStart(4, '0')}`;
    const name = IPP_STATUS_NAMES[n]
        || (n >= 0x0500 ? 'server error' : n >= 0x0400 ? 'client error' : 'error');
    return `Printer rejected the job: ${name} (IPP ${hex})`;
}

// Pure: CapacitorHttp response → { ok, status, error?, ippStatus?, message? }.
// Non-2xx HTTP keeps the old shape ({ ok:false, status }); a 2xx whose body
// is an IPP error becomes 'printer_rejected'; a 2xx with an unreadable body
// stays ok (old behavior — never invent a failure we can't see).
export function interpretIppHttpResponse(res, requestId = null) {
    const status = Number(res?.status) || 0;
    if (!(status >= 200 && status < 300)) return { ok: false, status };
    const ipp = parseIppResponseStatus(res?.data, requestId);
    if (ipp && ippStatusIsError(ipp.statusCode)) {
        return {
            ok: false, status, error: 'printer_rejected',
            ippStatus: ipp.statusCode, message: ippStatusMessage(ipp.statusCode),
        };
    }
    return ipp ? { ok: true, status, ippStatus: ipp.statusCode } : { ok: true, status };
}

// Wake/probe verdict (Get-Printer-Attributes). Any HTTP reply still means
// "awake" — EXCEPT a body that parses as an IPP error, which means the
// printer answered but isn't ready (booting / service unavailable). Pure.
export function probeAnsweredReady(res, requestId = 1) {
    if (!(Number(res?.status) > 0)) return false;
    const ipp = parseIppResponseStatus(res?.data, requestId);
    return !(ipp && ippStatusIsError(ipp.statusCode));
}

// 2026-12-22 — read `printer-state` (RFC 8011 enum: 3 idle, 4 processing,
// 5 stopped) out of a Get-Printer-Attributes reply. Returns the number, or
// null when the body isn't IPP / doesn't carry the attribute. Pure.
export const IPP_PRINTER_IDLE = 3;
export function parseIppPrinterState(data) {
    const b = ippResponseBytes(data);
    if (!b || b.length < 9 || !parseIppResponseStatus(b)) return null;
    let i = 8;
    while (i < b.length) {
        const tag = b[i++];
        if (tag === 0x03) break;              // end-of-attributes
        if (tag < 0x10) continue;             // group delimiter
        if (i + 2 > b.length) break;
        const nameLen = (b[i] << 8) | b[i + 1]; i += 2;
        let name = '';
        for (let k = 0; k < nameLen && i + k < b.length; k++) name += String.fromCharCode(b[i + k]);
        i += nameLen;
        if (i + 2 > b.length) break;
        const valLen = (b[i] << 8) | b[i + 1]; i += 2;
        if (name === 'printer-state' && tag === 0x23 && valLen === 4 && i + 4 <= b.length) {
            return ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
        }
        i += valLen;
    }
    return null;
}
// IPP server-error-busy: the printer REFUSED the job (it was never accepted),
// so sending it again after the printer goes idle cannot double-print.
export const IPP_STATUS_BUSY = 0x0507;

// POST one IPP job to the printer. Native only (CapacitorHttp binary body).
// Returns { ok, status, error } — NEVER throws. When the printer is asleep,
// off, or its DHCP IP has drifted, iOS's URLSession rejects the CapacitorHttp
// promise with a raw native string ("The request timed out" / "A server with
// the specified hostname could not be found" / "Could not connect to the
// server"). Before, that rejection propagated all the way to the print modal
// and was shown verbatim ("Print failed: The request timed out") instead of
// the actionable "Printer did not respond. Powered on + same Wi-Fi?" message.
// Catch it here and normalize to the same 'printer timeout' code the Epson
// path uses so both printers give staff the same clear guidance.
// 2026-07-23 — one `timeoutMs` for BOTH fields: iOS CapacitorHttp collapses
// connectTimeout/readTimeout into a single URLRequest.timeoutInterval
// (`connectTimeout ?? readTimeout`), so a smaller connect value silently
// became the TOTAL request budget on iPhone/iPad. See the matching Epson
// double-print fix in labelPrinting.js sendToPrinter.
// 2026-09-23 (M3): an HTTP 2xx is only a success when the IPP status-code
// in the body is too (see parseIppResponseStatus). An IPP-level rejection
// returns { ok:false, error:'printer_rejected', ippStatus, message } — the
// caller must NOT re-send (the printer answered; nothing timed out).
async function postIpp(ip, ippBytes, timeoutMs = 15000, requestId = null) {
    if (!Capacitor.isNativePlatform()) {
        return { ok: false, status: 0, error: 'web_unsupported' };
    }
    try {
        const res = await CapacitorHttp.post({
            url: `http://${ip}:${BROTHER_PORT}/ipp/print`,
            headers: { 'Content-Type': 'application/ipp' },
            data: bytesToBase64(ippBytes),
            dataType: 'file',                 // base64 → raw binary request body
            responseType: 'arraybuffer',
            connectTimeout: timeoutMs,
            readTimeout: timeoutMs,
        });
        return interpretIppHttpResponse(res, requestId);
    } catch (e) {
        // Unreachable printer — surface a clean, mappable code (never the raw
        // iOS string). 'printer timeout' is what errorToHuman in the print
        // modals already maps to the friendly Wi-Fi guidance.
        return { ok: false, status: 0, error: 'printer timeout', detail: e?.message || 'unreachable' };
    }
}

// ── Canvas label renderer ────────────────────────────────────────────────
// Draws the label "lines" (the bridge's clean {text,scale,bold} model) onto an
// offscreen canvas at the imageable width, returns the RGBA + dimensions. Fits
// within the page width by shrinking any line that would overflow. `rightShift`
// nudges all content right (Andrew: "center it to the right a little bit").
// `footerScale` / `footerBold` come from the Label Format editor (2026-07-30).
// They default to the values this renderer has ALWAYS hardcoded (1× and
// regular weight) so any caller that doesn't pass them — e.g. the free-text
// path, whose footer is user-typed and has no format doc — prints exactly as
// before.
export function renderLabelCanvas(lines, {
    width = BROTHER_IMAGEABLE_W, rightShift = 16, footer = 'DD Mau',
    footerScale = 1, footerBold = false,
    // 2026-08-11 (bottles Look 2) — draw a double border around the whole
    // label (thick outer rule + thin inner rule, apothecary style). Extra
    // padding keeps text clear of the rules.
    frame = false,
} = {}) {
    const PAD = frame ? 40 : 22;
    const GAP = 14;
    // Base font px (scale=1). 62mm tape (664px imageable) is wide — go big so
    // the label reads from across the kitchen. Lines auto-shrink only if a
    // single line would overflow the width.
    const BASE = 52;
    const innerW = width - PAD * 2 - rightShift;
    const cv = document.createElement('canvas');
    const ctx = cv.getContext('2d');
    const items = [];
    for (const ln of (lines || [])) {
        const text = String(ln?.text ?? '').trim();
        if (!text) continue;
        let px = Math.max(14, Math.round(BASE * (Number(ln.scale) || 1)));
        const weight = ln.bold ? '800' : '600';
        // HONOR the requested size and WORD-WRAP long lines; only
        // shrink when a single WORD can't fit at that size. The old
        // shrink-the-whole-line loop collapsed every size choice to
        // the same fitted px for any multi-word text — the size tabs
        // looked dead (same bug class as the 2026-06-25 Epson fix in
        // renderFreeTextBody).
        const words = text.split(/\s+/);
        const longestWord = words.reduce((m, w) => (w.length > m.length ? w : m), '');
        for (let guard = 0; guard < 40; guard++) {
            ctx.font = `${weight} ${px}px Arial, sans-serif`;
            if (ctx.measureText(longestWord).width <= innerW || px <= 14) break;
            px -= 2;
        }
        ctx.font = `${weight} ${px}px Arial, sans-serif`;
        const h = Math.round(px * 1.18);
        let cur = '';
        for (const w of words) {
            const cand = cur ? `${cur} ${w}` : w;
            if (ctx.measureText(cand).width <= innerW) {
                cur = cand;
            } else {
                if (cur) items.push({ text: cur, px, weight, h, band: !!ln.band });
                cur = w;
            }
        }
        if (cur) items.push({ text: cur, px, weight, h, band: !!ln.band });
    }
    // Footer metrics up front — the height reservation and the draw below MUST
    // use the same px, or a scaled-up footer gets clipped off the label.
    const footerPx = Math.max(14, Math.round(BASE * 0.7 * Math.max(1, Math.min(3, Number(footerScale) || 1))));
    const footerWeight = footerBold ? '800' : '600';
    let height = PAD;
    // Band rows reserve one bandPad of extra height (the bar extends past
    // the glyph box) — must match the draw loop below or the last line clips.
    for (const it of items) height += it.h + GAP + (it.band ? Math.round(it.px * 0.18) : 0);
    if (footer) height += footerPx + GAP;
    height += PAD;
    height = Math.max(height, 90);

    cv.width = width; cv.height = height;
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = '#000'; ctx.textAlign = 'center'; ctx.textBaseline = 'top';
    const cx = PAD + rightShift + innerW / 2;
    let y = PAD;
    for (const it of items) {
        ctx.font = `${it.weight} ${it.px}px Arial, sans-serif`;
        if (it.band) {
            // Brand band (2026-08-11, catering): full-width black bar with
            // the text knocked out in white. Bar spans edge to edge so the
            // label reads like packaging, not a receipt.
            const bandPad = Math.round(it.px * 0.18);
            ctx.fillStyle = '#000';
            ctx.fillRect(0, y - bandPad, width, it.h + bandPad * 2);
            ctx.fillStyle = '#fff';
            ctx.fillText(it.text, cx, y);
            ctx.fillStyle = '#000';
            y += it.h + bandPad + GAP;
        } else {
            ctx.fillText(it.text, cx, y);
            y += it.h + GAP;
        }
    }
    if (footer) {
        ctx.font = `${footerWeight} ${footerPx}px Arial, sans-serif`;
        ctx.fillText(String(footer), cx, y);
    }
    if (frame) {
        // Double border: 6px outer rule at the label edge, 2px inner rule
        // inset — drawn AFTER the text so the rules stay crisp. strokeRect
        // centers the stroke on the path, so inset by half the line width.
        ctx.strokeStyle = '#000';
        ctx.lineWidth = 6;
        ctx.strokeRect(3 + rightShift / 2, 3, width - 6 - rightShift / 2, height - 6);
        ctx.lineWidth = 2;
        ctx.strokeRect(14 + rightShift / 2, 14, width - 28 - rightShift / 2, height - 28);
    }
    const img = ctx.getImageData(0, 0, width, height);
    return { rgba: img.data, width, height };
}

// ── Connection warm-up (2026-07-13, Andrew: "sticker print takes a long
// time to connect"). The QL-820NWB sleeps aggressively; the FIRST IPP
// connection after sleep pays the wake cost (radio + engine spin-up),
// which is the visible stall at Print time. So when a print surface OPENS
// we fire a cheap Get-Printer-Attributes (IPP operation 0x000B) — it wakes
// the printer WITHOUT printing anything — then the real print lands on an
// already-awake printer. Throttled per-IP so a mount + 25s keep-alive
// interval doesn't hammer it. Native + LAN only; silent no-op otherwise.
const _brotherWarmAt = new Map();       // ip -> last warm ms
const BROTHER_WARM_THROTTLE_MS = 8000;

function buildIppGetPrinterAttributes(host, port = BROTHER_PORT) {
    const uri = `ipp://${host}:${port}/ipp/print`;
    const out = [];
    out.push(0x02, 0x00, ...u16(0x000b));                 // version 2.0, Get-Printer-Attributes
    pushU32(out, 1);                                       // request-id
    out.push(0x01);                                       // operation-attributes
    attrStr(out, 0x47, 'attributes-charset', 'utf-8');
    attrStr(out, 0x48, 'attributes-natural-language', 'en-us');
    attrStr(out, 0x45, 'printer-uri', uri);
    attrStr(out, 0x44, 'requested-attributes', 'printer-state');
    out.push(0x03);                                       // end-of-attributes
    return Uint8Array.from(out);
}

// Wake the Brother ahead of a print. Returns true if the printer answered
// (reachable/awake), false otherwise. Never throws. A throttled call
// returns the last known reachability so the caller's UI stays stable.
const _brotherReachable = new Map();    // ip -> bool (last result)
export async function warmBrotherDirect(ip) {
    if (!ip || !Capacitor.isNativePlatform()) return false;
    const now = Date.now();
    const last = _brotherWarmAt.get(ip) || 0;
    if (now - last < BROTHER_WARM_THROTTLE_MS) {
        return _brotherReachable.get(ip) ?? true;         // recently warmed — trust it
    }
    _brotherWarmAt.set(ip, now);
    try {
        const res = await CapacitorHttp.post({
            url: `http://${ip}:${BROTHER_PORT}/ipp/print`,
            headers: { 'Content-Type': 'application/ipp' },
            data: bytesToBase64(buildIppGetPrinterAttributes(ip)),
            dataType: 'file',
            responseType: 'arraybuffer',
            connectTimeout: 4000,
            readTimeout: 4000,
        });
        // Any HTTP reply = printer is up — unless the body is an IPP error
        // (2026-09-23 M3: that's "answered but not ready", not ready).
        const ok = probeAnsweredReady(res, 1);
        _brotherReachable.set(ip, ok);
        return ok;
    } catch {
        _brotherReachable.set(ip, false);
        return false;                                     // best-effort — real print still tries
    }
}

// Ask the printer for its state. Returns 3/4/5 (idle/processing/stopped),
// or null when it can't tell (no answer / unparsable) — callers then fall
// back to a fixed wait. Get-Printer-Attributes can never print.
async function readBrotherState(ip) {
    try {
        const res = await CapacitorHttp.post({
            url: `http://${ip}:${BROTHER_PORT}/ipp/print`,
            headers: { 'Content-Type': 'application/ipp' },
            data: bytesToBase64(buildIppGetPrinterAttributes(ip)),
            dataType: 'file',
            responseType: 'arraybuffer',
            connectTimeout: 4000,
            readTimeout: 4000,
        });
        if (!(Number(res?.status) > 0)) return null;
        return parseIppPrinterState(res?.data);
    } catch {
        return null;
    }
}

// 2026-12-22 (Andrew: "when i print 5 of one sticker … i print the next and
// it fails or messes with the print"). The print log showed the cause: the
// copy loop slept a FIXED gap between copies and returned right after the
// LAST copy was handed over — while that label was still printing. The
// device's print line then released, the next sticker landed mid-print, and
// the QL refused it ("busy", IPP 0x0507) or dropped it. Now we wait until
// the printer itself reports idle. `minMs` always elapses first (the QL can
// report idle for a moment right after accepting a job); if the state can't
// be read we fall back to `fallbackMs` total, the old fixed behaviour.
export async function waitBrotherIdle(ip, { minMs = 0, maxMs = 20000, fallbackMs = 2500, readState = readBrotherState, pause = sleep } = {}) {
    const started = Date.now();
    if (minMs > 0) await pause(minMs);
    for (;;) {
        // eslint-disable-next-line no-await-in-loop
        const st = await readState(ip);
        if (st === IPP_PRINTER_IDLE) return 'idle';
        if (st == null) {
            const left = fallbackMs - (Date.now() - started);
            if (left > 0) await pause(left);
            return 'unknown';
        }
        if (Date.now() - started >= maxMs) return 'timeout';
        // eslint-disable-next-line no-await-in-loop
        await pause(700);
    }
}

// ── Top-level: render + send one label (copies = repeat the job; the
// QL-820NWB does NOT support the IPP `copies` attribute, so we loop). ──
export async function printBrotherDirect({ ip, lines, footer, footerScale, footerBold, frame = false, copies = 1, rightShift, jobName, shouldAbort }) {
    if (TEST_MODE) return { ok: true, status: 200, testMode: true };
    if (!ip) return { ok: false, error: 'no_brother_ip' };
    if (!Capacitor.isNativePlatform()) return { ok: false, error: 'web_unsupported' };
    const { rgba, width, height } = renderLabelCanvas(lines, { footer, footerScale, footerBold, frame, rightShift });
    const urf = imageDataToUrf(rgba, width, height);
    const n = Math.max(1, Math.min(20, Math.floor(Number(copies) || 1)));
    // The QL-820NWB DROPS a second job that lands while it's still printing the
    // first (Copies=F → no IPP copies attr, so each copy is its own job). Wait
    // for one label to physically finish + cut before sending the next, scaled
    // to the label length so longer labels get more time.
    const gapMs = Math.max(2500, Math.round(height * 6));
    // Cold-wake PREFLIGHT (2026-07-23 — replaces the in-loop job re-send):
    // the QL-820NWB sleeps aggressively and its first connect after sleep
    // often times out mid-handshake. The old fix re-sent the PRINT job when
    // the failure looked like a connect timeout, but on iOS the transport
    // can't tell connect from read timeouts (single collapsed budget — see
    // postIpp), so a slow job acceptance could be re-sent → duplicate label.
    // Probe with Get-Printer-Attributes instead: it CANNOT print, so
    // retrying it is always safe. Any HTTP reply = printer awake.
    // 2026-09-23 (M3): a probe answered with an IPP ERROR body (e.g. service
    // unavailable while the printer boots) no longer counts as ready — it is
    // re-probed like a no-answer (safe: Get-Printer-Attributes can't print)
    // and the status strip goes not-ready. If it still answers-with-error the
    // job is sent ONCE anyway: its own IPP status (checked below) is the
    // authority, and a probe verdict alone must never block a printer that
    // would have accepted the job.
    let awake = false;   // printer answered at all (any HTTP reply)
    let ready = false;   // …and not with an IPP error
    for (let attempt = 0; attempt < 2; attempt++) {
        // eslint-disable-next-line no-await-in-loop
        const probe = await postIpp(ip, buildIppGetPrinterAttributes(ip), 5000, 1);
        if ((Number(probe?.status) || 0) > 0) {
            awake = true;
            if (probe.error !== 'printer_rejected') { ready = true; break; }
        }
        // eslint-disable-next-line no-await-in-loop
        if (attempt === 0) await sleep(1200);
    }
    // Record what the probe learned so the status strip and the offline
    // confirm guard react immediately (2026-07-26 audit: a failed probe
    // left the last keep-alive verdict — often 'ready' — in place).
    _brotherWarmAt.set(ip, Date.now());
    _brotherReachable.set(ip, ready);
    if (!awake) return { ok: false, status: 0, error: 'printer timeout' };
    let last = { ok: false, status: 0 };
    // Another phone may be mid-print on this printer — let it finish first
    // instead of landing a job on top of it (no fixed wait when idle/unknown).
    await waitBrotherIdle(ip, { maxMs: 20000, fallbackMs: 0 });
    for (let i = 0; i < n; i++) {
        // 2026-07-22 (audit M3) — a 10-copy job runs ~30s; honor Cancel
        // between copies instead of printing the rest after the modal closed.
        if (typeof shouldAbort === 'function' && shouldAbort()) {
            return { ok: false, error: 'cancelled', copiesPrinted: i };
        }
        const ipp = buildIppPrintJob({ host: ip, urf, heightPx: height, jobName: jobName || 'DD Mau Label', requestId: i + 1 });
        // Send each copy ONCE — never re-send a print job (duplicate risk).
        // The ONE exception is IPP "busy" (0x0507): the printer refused the
        // job outright, so nothing printed — wait for idle and try again
        // (max 3 tries). Any other answer/timeout is final: stop, report it.
        // eslint-disable-next-line no-await-in-loop
        last = await postIpp(ip, ipp, 15000, i + 1);
        for (let busyTry = 0; busyTry < 2 && !last.ok && last.ippStatus === IPP_STATUS_BUSY; busyTry++) {
            // eslint-disable-next-line no-await-in-loop
            await waitBrotherIdle(ip, { minMs: 800, maxMs: 20000, fallbackMs: gapMs });
            // The refused copy never printed — Cancel during the wait stops it.
            if (typeof shouldAbort === 'function' && shouldAbort()) {
                return { ok: false, error: 'cancelled', copiesPrinted: i };
            }
            // eslint-disable-next-line no-await-in-loop
            last = await postIpp(ip, ipp, 15000, i + 1);
        }
        if (!last.ok) {
            // Preserve the transport code ('printer timeout' → friendly Wi-Fi
            // guidance) so the modal doesn't collapse every failure to a vague
            // "printer rejected the job / check paper".
            const err = last.error === 'printer timeout' ? 'printer timeout' : 'printer_rejected';
            return {
                ok: false, status: last.status, error: err, copyFailed: i + 1,
                ...(last.ippStatus != null ? { ippStatus: last.ippStatus } : {}),
                ...(last.message ? { message: last.message } : {}),
            };
        }
        // Wait for THIS label to physically finish — after the last copy
        // too, so the device's print line only moves on once the printer is
        // really free (the next sticker can't land mid-print).
        // eslint-disable-next-line no-await-in-loop
        await waitBrotherIdle(ip, { minMs: 1200, maxMs: gapMs * 4, fallbackMs: gapMs });
    }
    return { ok: true, status: last.status, via: 'brother_ipp', copies: n };
}
