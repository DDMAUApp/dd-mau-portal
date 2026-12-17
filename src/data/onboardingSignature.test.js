import { describe, it, expect } from 'vitest';
import { isFullName, nameOnFile, needsLegalNameEntry, signatureMatches, withinTime } from './onboardingSignature';

describe('onboarding signature name', () => {
    it('first-name-only invite asks for the full legal name (Bruce 2026-12-17)', () => {
        const hire = { name: 'Bruce', personal: {} };
        expect(needsLegalNameEntry(hire)).toBe(true);
        expect(signatureMatches('Bruce', 'Bruce')).toBe(false);
        expect(signatureMatches('bruce  liou ', 'Bruce Liou')).toBe(true);
    });
    it('uses Personal Info legal name when present', () => {
        const hire = { name: 'Bruce', personal: { legalName: 'Bruce Liou' } };
        expect(needsLegalNameEntry(hire)).toBe(false);
        expect(nameOnFile(hire)).toBe('Bruce Liou');
    });
    it('full invite name needs no extra step', () => {
        expect(needsLegalNameEntry({ name: 'Maria  Lopez' })).toBe(false);
        expect(nameOnFile({ name: ' Maria  Lopez ' })).toBe('Maria Lopez');
    });
    it('signature must match the full name', () => {
        expect(isFullName('Bruce')).toBe(false);
        expect(signatureMatches('Bruce', 'Bruce Liou')).toBe(false);
        expect(signatureMatches('Bruce Liou', '')).toBe(false);
    });
    it('withinTime rejects a hung save', async () => {
        await expect(withinTime(new Promise(() => {}), 10, 'save')).rejects.toThrow('save timed out');
        await expect(withinTime(Promise.resolve(5), 1000)).resolves.toBe(5);
    });
});
