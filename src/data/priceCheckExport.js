// Price check → Excel. One sheet per store, differences first, in the layout the
// owner used for the Dec 2026 audit: Menu (new) vs POS (current), Change, Amount.
import { rowDelta } from './priceCheck';

const STATUS = { different: 'Different', unmatched: 'Not matched', same: 'Same', skipped: 'Skipped' };
const ORDER = { different: 0, unmatched: 1, same: 2, skipped: 3 };

export function exportRows(rows) {
    return [...(rows || [])]
        .sort((a, b) => (ORDER[a.status] - ORDER[b.status]) || (a.index - b.index))
        .map((r) => {
            const priced = r.targets.filter((x) => x.posPrice !== null);
            const t = priced.find((x) => Math.abs(x.posPrice - r.line.price) >= 0.005) || priced[0] || r.targets[0] || null;
            const delta = rowDelta(r);
            const others = r.targets.filter((x) => x !== t);
            return {
                section: r.line.section || '',
                item: r.line.item,
                option: r.line.option || '',
                menu: r.line.price,
                pos: t ? t.posPrice : null,
                change: delta === null ? '' : delta > 0 ? 'Up' : delta < 0 ? 'Down' : 'Same',
                amount: delta,
                status: STATUS[r.status] || r.status,
                posItem: t ? t.itemName : '',
                posOption: t ? (t.optionName || '') : '',
                posMenu: t ? t.menu : '',
                posId: t ? t.itemId : '',
                also: others.map((x) => `${x.itemName}${x.optionName ? ` + ${x.optionName}` : ''} $${x.posPrice ?? '?'}`).join('; '),
            };
        });
}

const WIDTHS = [16, 28, 22, 11, 11, 8, 12, 12, 28, 24, 22, 38, 40];

// stores: [{ label, fetchedAt, rows }]
export async function buildWorkbook(stores, { posLabel = 'POS', title = 'Price check', readAt = '' } = {}) {
    const mod = await import('exceljs');
    const ExcelJS = mod.default || mod;
    const wb = new ExcelJS.Workbook();
    for (const s of stores) {
        const ws = wb.addWorksheet(String(s.label).slice(0, 31));
        ws.addRow([`${title}: ${s.label}`]).font = { bold: true, size: 14 };
        ws.addRow([`${posLabel} prices as of ${s.fetchedAt || 'unknown'}. Menu read ${readAt}.`]);
        ws.addRow([]);
        const head = ws.addRow(['Section', 'Item', 'Option', 'Menu price', `${posLabel} price`, 'Change', 'Amount (menu - POS)', 'Status',
            `${posLabel} item`, `${posLabel} option`, `${posLabel} menu`, `${posLabel} item id`, 'Also compared']);
        head.font = { bold: true };
        for (const r of exportRows(s.rows)) {
            const row = ws.addRow([r.section, r.item, r.option, r.menu, r.pos, r.change, r.amount, r.status,
                r.posItem, r.posOption, r.posMenu, r.posId, r.also]);
            [4, 5, 7].forEach((i) => { row.getCell(i).numFmt = '$#,##0.00;[Red]-$#,##0.00'; });
            if (r.status === 'Different') row.getCell(8).font = { bold: true, color: { argb: 'FFB00020' } };
            if (r.status === 'Not matched') row.getCell(8).font = { bold: true, color: { argb: 'FFB26A00' } };
        }
        ws.columns.forEach((c, i) => { c.width = WIDTHS[i] || 12; });
        ws.views = [{ state: 'frozen', ySplit: 4 }];
    }
    return wb;
}
