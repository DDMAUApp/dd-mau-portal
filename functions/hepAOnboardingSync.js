// 2026-12-09 (Andrew: "make the change") — a Hep A card uploaded during
// onboarding goes to the Health Department tab RIGHT AWAY, marked "not yet
// reviewed", instead of waiting for a manager to tap Approve. Six staff had
// cards sitting in onboarding (some since August) that never reached the
// Health tab because nobody approved the document.
//
// Pure helpers (tested in hepAOnboardingSync.test.js); the trigger lives in
// index.js (syncHepAOnUpload).

const ACTIVE = new Set(["submitted", "approved"]);

// Should this onboarding_hires write sync the Hep A card?
//  • the hep_a_record doc just became submitted/approved, or
//  • the hire just got linked to a staff record while it's submitted/approved, or
//  • someone asked for a re-sync (checklist.hep_a_record.healthSyncRequestedAt changed)
function shouldSyncHepA(before, after) {
    if (!after) return false;
    const a = after.checklist?.hep_a_record || {};
    const b = (before && before.checklist?.hep_a_record) || {};
    if (!ACTIVE.has(a.status)) return false;
    if (after.staffRecordId == null || after.staffRecordId === "") return false;
    if (!before) return true;
    if (a.status !== b.status && !ACTIVE.has(b.status)) return true;
    if (String(before.staffRecordId ?? "") !== String(after.staffRecordId ?? "")) return true;
    if ((a.healthSyncRequestedAt || "") !== (b.healthSyncRequestedAt || "")) return true;
    // A new card file replaced the old one (re-upload) → status/updatedAt bump.
    if ((a.submittedAt || "") !== (b.submittedAt || "") && a.submittedAt) return true;
    return false;
}

// Merge the card into a health record. Dates NEVER overwrite ones already
// on file; files dedupe by storage path. Returns { rec, addedDates, addedFiles }.
function mergeHepAIntoRecord(base, { staffId, staffName, files, extract, reviewStatus, nowIso }) {
    const rec = base ? { ...base } : {
        staffId: String(staffId),
        hepA: { shot1Date: "", shot2Date: "", exempt: false, verifiedBy: "", verifiedAt: "" },
        docs: {},
        files: [],
    };
    rec.hepA = { ...(rec.hepA || {}) };
    let addedDates = 0;
    if (extract?.hepAShot1Date && !rec.hepA.shot1Date) { rec.hepA.shot1Date = extract.hepAShot1Date; addedDates++; }
    if (extract?.hepAShot2Date && !rec.hepA.shot2Date) { rec.hepA.shot2Date = extract.hepAShot2Date; addedDates++; }
    const list = Array.isArray(rec.files) ? [...rec.files] : [];
    const have = new Set(list.map((f) => f && f.path));
    let addedFiles = 0;
    for (const f of files || []) {
        if (!f || !f.path || have.has(f.path)) continue;
        list.push({
            url: f.url,
            path: f.path,
            kind: "hepA_card",
            label: "Hep A card (from onboarding)",
            uploadedAt: nowIso,
            uploadedBy: "onboarding",
        });
        addedFiles++;
    }
    rec.files = list;
    // Review flag the Health tab shows until a manager approves the card in
    // Onboarding or hits "Save & mark verified" on the Health tab.
    if (reviewStatus === "approved") {
        rec.hepA.onboardingCard = { status: "approved", at: nowIso };
    } else if (!rec.hepA.verifiedBy && rec.hepA.onboardingCard?.status !== "approved") {
        rec.hepA.onboardingCard = { status: "pending_review", at: nowIso };
    }
    rec.staffId = String(staffId);
    rec.staffName = staffName || rec.staffName || "";
    rec.updatedAt = nowIso;
    rec.updatedBy = "onboarding (auto)";
    return { rec, addedDates, addedFiles };
}

module.exports = { shouldSyncHepA, mergeHepAIntoRecord };
