import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { shouldSyncHepA, mergeHepAIntoRecord } = require('./hepAOnboardingSync.js');

const hire = (status, extra = {}) => ({ staffRecordId: 1018, checklist: { hep_a_record: { status, ...extra } } });

describe('shouldSyncHepA', () => {
    it('syncs when the card is uploaded (→ submitted), not waiting for approval', () => {
        expect(shouldSyncHepA(hire('pending'), hire('submitted'))).toBe(true);
    });
    it('does not re-sync on unrelated edits', () => {
        expect(shouldSyncHepA(hire('submitted'), { ...hire('submitted'), phone: 'x' })).toBe(false);
        expect(shouldSyncHepA(hire('submitted'), hire('approved'))).toBe(false);
    });
    it('syncs when the hire is linked to staff later', () => {
        expect(shouldSyncHepA({ ...hire('submitted'), staffRecordId: null }, hire('submitted'))).toBe(true);
    });
    it('needs a staff link and an uploaded card', () => {
        expect(shouldSyncHepA(hire('pending'), { ...hire('submitted'), staffRecordId: null })).toBe(false);
        expect(shouldSyncHepA(null, hire('pending'))).toBe(false);
    });
    it('re-sync request and re-upload trigger it', () => {
        expect(shouldSyncHepA(hire('submitted'), hire('submitted', { healthSyncRequestedAt: 't' }))).toBe(true);
        expect(shouldSyncHepA(hire('submitted', { submittedAt: 'a' }), hire('submitted', { submittedAt: 'b' }))).toBe(true);
    });
});

describe('mergeHepAIntoRecord', () => {
    const files = [{ path: 'onboarding/h/hep_a_record/card.jpg', url: 'u' }];
    it('new record: dates read off the card + card attached + flagged for review', () => {
        const { rec, addedDates, addedFiles } = mergeHepAIntoRecord(null, { staffId: 1018, staffName: 'Tiara Brooks', files, extract: { hepAShot1Date: '2020-01-02', hepAShot2Date: '2020-08-01' }, reviewStatus: 'submitted', nowIso: 'T' });
        expect(rec.hepA.shot1Date).toBe('2020-01-02');
        expect(rec.hepA.shot2Date).toBe('2020-08-01');
        expect(addedDates).toBe(2); expect(addedFiles).toBe(1);
        expect(rec.hepA.onboardingCard.status).toBe('pending_review');
        expect(rec.staffId).toBe('1018');
    });
    it('never overwrites hand-entered dates; never attaches the same card twice', () => {
        const base = { staffId: '1015', hepA: { shot1Date: '2023-08-14', shot2Date: '' }, files: [{ path: files[0].path }] };
        const { rec, addedDates, addedFiles } = mergeHepAIntoRecord(base, { staffId: 1015, files, extract: { hepAShot1Date: '1999-01-01', hepAShot2Date: '2024-01-01' }, nowIso: 'T' });
        expect(rec.hepA.shot1Date).toBe('2023-08-14');
        expect(rec.hepA.shot2Date).toBe('2024-01-01');
        expect(addedDates).toBe(1); expect(addedFiles).toBe(0);
    });
    it('already verified on the Health tab → no review flag', () => {
        const { rec } = mergeHepAIntoRecord({ hepA: { verifiedBy: 'Andrew' }, files: [] }, { staffId: 1, files, nowIso: 'T' });
        expect(rec.hepA.onboardingCard).toBeUndefined();
    });
});
