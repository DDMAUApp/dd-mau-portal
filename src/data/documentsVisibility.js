// Kept apart from staffDocuments.js because the home screen and menu need it on every
// load, and the rest of the Documents code shouldn't load until someone opens the tab.
// Open to all staff since 2026-12-17 (owner said "give it to everyone").
export const DOCUMENTS_OPEN_TO_ALL = true;

export function canSeeDocuments(isAdminUser) {
    return DOCUMENTS_OPEN_TO_ALL || isAdminUser === true;
}
