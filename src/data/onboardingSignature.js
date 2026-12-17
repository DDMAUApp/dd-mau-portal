// Typed signatures on onboarding forms must match the hire's full legal name.
//
// Hires sent only a few forms (e.g. just direct deposit + voided check) never
// fill in Personal Info, so the only name on file can be the invite name, often
// just a first name ("Bruce"). The signature then had to be "Bruce" exactly and
// the full name was refused, so the hire was stuck (Andrew 2026-12-17). Now, when
// the name on file isn't a full name, the form asks for it first.

const norm = (s) => String(s || '').normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();

export const cleanName = (s) => String(s || '').trim().replace(/\s+/g, ' ');

export const isFullName = (s) => norm(s).split(' ').filter(Boolean).length >= 2;

// The name on file: Personal Info's legal name, else the invite name.
export function nameOnFile(hire) {
    return cleanName(hire?.personal?.legalName || hire?.name || '');
}

// True when the form has to ask for the full legal name before signing.
export function needsLegalNameEntry(hire) {
    return !isFullName(nameOnFile(hire));
}

export function signatureMatches(typed, legalName) {
    const t = norm(typed);
    return t.length > 1 && isFullName(legalName) && t === norm(legalName);
}

// Firestore/Storage calls can hang with no error on a bad connection, which left
// the Submit button spinning forever. Give up after `ms` so the hire sees a
// message and can tap Submit again (a queued Firestore write still lands later).
export function withinTime(promise, ms, label = 'save') {
    let timer;
    return Promise.race([
        promise,
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms); }),
    ]).finally(() => clearTimeout(timer));
}
