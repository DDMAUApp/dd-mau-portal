// POS layer for the Price check (and anything else that needs menu prices).
//
// SaaS / multi-POS: each store names a POS provider and a ref the provider
// understands. A provider only has to return the normalized catalog:
//   { provider, fetchedAt, menus: [name], items: [{ id, name, menu, group, price,
//     optionGroups: [{ id, name, options: [{ name, price }] }] }] }
// To add Square, Clover, etc.: write an adapter with the same load(ref) shape and
// register it below. Nothing else in the Price check knows which POS it is.
import { loadToastCatalog } from './toast';

export const POS_PROVIDERS = {
    toast: { id: 'toast', label: 'Toast', load: loadToastCatalog },
};

// Today's tenant and its stores. When tenants arrive (SAAS-PLAN.md) this comes from
// the tenant's own settings instead of a constant.
export const TENANT_ID = 'ddmau';
export const POS_LOCATIONS = [
    { id: 'webster', label: 'Webster Groves', pos: { provider: 'toast', ref: 'webster' } },
    { id: 'maryland', label: 'Maryland Heights', pos: { provider: 'toast', ref: 'maryland' } },
];

export function posLabel(location) {
    return POS_PROVIDERS[location?.pos?.provider]?.label || 'POS';
}

export async function loadCatalog(location) {
    const p = POS_PROVIDERS[location?.pos?.provider];
    if (!p) throw new Error(`No POS connected for ${location?.label || 'this store'}.`);
    return p.load(location.pos.ref);
}
