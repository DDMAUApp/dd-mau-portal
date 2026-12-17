// Documents tab safety net (2026-12-17, Andrew: "as soon as a document page loses its
// staff it lets us know right away. never guess").
//
// A staff member sees their onboarding papers only through a match an owner approved:
// onboarding_hires.documentsLink { staffId, staffName }. The match holds only while
// that staff id still carries that name (ids get reused). This module decides, from a
// roster change, which matches just stopped holding and why. Nothing here re-matches
// anyone: a broken match stays broken until an owner approves it again.
"use strict";

// Same rule as src/data/staffDocuments.js normName/linkHolds — keep them in step.
const normName = (v) => String(v || "")
    .normalize("NFD").replace(/[̀-ͯ]/g, "")
    .toLowerCase().replace(/\s+/g, " ").trim();

function holdsIn(link, list) {
    if (!link || link.staffId === undefined || link.staffId === null) return false;
    const s = (Array.isArray(list) ? list : []).find((p) => p && String(p.id) === String(link.staffId));
    return !!s && !!normName(s.name) && normName(s.name) === normName(link.staffName);
}

// Cheap pre-check so pushes/sign-in stamps on the roster don't trigger any reads.
function idNameSignature(list) {
    return (Array.isArray(list) ? list : [])
        .filter((p) => p && p.id !== undefined && p.id !== null)
        .map((p) => `${p.id}=${normName(p.name)}`)
        .sort()
        .join("|");
}

// Matches that held on the old roster and don't on the new one.
// reason: 'renamed' — that staff id now carries a different name (a rename, or the id
//                     was reused for someone new; either way an owner must look)
//         'removed' — the id is gone from the roster
function brokenLinks(hires, beforeList, afterList) {
    const out = [];
    for (const h of Array.isArray(hires) ? hires : []) {
        const link = h && h.documentsLink;
        if (!link) continue;
        if (!holdsIn(link, beforeList) || holdsIn(link, afterList)) continue;
        const now = (Array.isArray(afterList) ? afterList : []).find((p) => p && String(p.id) === String(link.staffId));
        out.push({
            hireId: h.id,
            staffId: link.staffId,
            staffName: String(link.staffName || ""),
            nowName: now ? String(now.name || "") : null,
            reason: now ? "renamed" : "removed",
        });
    }
    return out;
}

function alertText(b, es) {
    const who = b.staffName || (es ? "Alguien" : "Someone");
    if (b.reason === "renamed") {
        return es
            ? { title: "📁 Documentos: confirmar de nuevo", body: `${who} ahora aparece como ${b.nowName}. Sus documentos están ocultos hasta que apruebes la pareja otra vez en Documentos → Emparejar personal.` }
            : { title: "📁 Documents match needs your OK", body: `${who} now shows as ${b.nowName}. Their documents are hidden until you approve the match again in Documents → Match staff.` };
    }
    return es
        ? { title: "📁 Documentos: personal eliminado", body: `${who} ya no está en el personal. Nadie puede ver sus documentos. Revisa Documentos → Emparejar personal.` }
        : { title: "📁 Documents lost their staff member", body: `${who} is no longer on staff, so nobody can see their documents. Check Documents → Match staff.` };
}

module.exports = { normName, holdsIn, idNameSignature, brokenLinks, alertText };
