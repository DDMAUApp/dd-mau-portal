// 2026-12-09 — Andrew: "the print button for the inspector view in the health
// department app is not working." It called window.print(), which does
// nothing inside the iOS/Android app (WebViews can't print themselves) and on
// the web printed the whole app screen. Same fix as every other print in the
// app: build a clean standalone page → native print sheet in the app, a new
// window on the web.

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// rows: [{ name, hired, hepA1, hepA2, illnessSigned }] — already formatted text.
export function buildInspectionHtml({ title, generatedLine, rows, autoPrint = false }) {
    const body = (rows || []).map((r) => `<tr><td class="n">${esc(r.name)}</td><td>${esc(r.hired)}</td><td>${esc(r.hepA1)}</td><td>${esc(r.hepA2)}</td><td>${esc(r.illnessSigned)}</td></tr>`).join('');
    return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(title)}</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
body{font-family:-apple-system,Helvetica,Arial,sans-serif;color:#111;margin:24px}
h1{font-size:18px;margin:0 0 4px}
p.meta{font-size:12px;color:#444;margin:0 0 14px}
table{width:100%;border-collapse:collapse;font-size:13px}
th{text-align:left;font-size:11px;text-transform:uppercase;letter-spacing:.03em;border-bottom:2px solid #111;padding:6px 8px 6px 0}
td{border-bottom:1px solid #ddd;padding:6px 8px 6px 0}
td.n{font-weight:600}
tr{page-break-inside:avoid}
.no-print{margin-bottom:14px}
.no-print button{font-size:15px;padding:8px 18px;border-radius:20px;border:1px solid #255a37;background:#255a37;color:#fff}
@media print{.no-print{display:none}body{margin:0}}
</style></head><body>
${autoPrint ? '<div class="no-print"><button onclick="window.print()">Print</button></div>' : ''}
<h1>${esc(title)}</h1>
<p class="meta">${esc(generatedLine)}</p>
<table><thead><tr><th>Employee</th><th>Hired</th><th>Hep A #1</th><th>Hep A #2</th><th>Illness policy signed</th></tr></thead>
<tbody>${body}</tbody></table>
${autoPrint ? '<script>window.addEventListener("load",function(){setTimeout(function(){window.print()},300)})</script>' : ''}
</body></html>`;
}
