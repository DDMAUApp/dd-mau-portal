// Schedule → Excel export (Andrew 2026-12-17: "with the schedule add a export
// to excel option").
//
// planScheduleExport() is pure (tested in scheduleExport.test.js): it turns the
// same data the printable week uses — the shifts the viewer can see, the staff
// rows, time off and closed days — into two tables:
//   • grid  — one row per person, one column per day (like the live grid)
//   • list  — one row per shift (easy to sort/filter/sum in Excel)
// writeScheduleXlsx() turns the plan into an .xlsx with exceljs (dynamic
// import, so the library only loads when someone exports).
//
// Drafts are included only if the caller passes them in (visibleShifts already
// hides drafts from non-editors), and are marked DRAFT, same as the printout.

import { formatTime12h, hoursBetween, dayPaidHours } from './scheduleCore.js';

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// days: [{ date: 'YYYY-MM-DD', label: 'Mon 12/15' }] (7 entries, in order)
// staffRows: [{ name, role, shiftLead }] in display order
// shifts: shift docs ({ staffName, date, startTime, endTime, isDouble, isShiftLead, published, notes, offerStatus })
// isOff(name, date) → bool, isClosed(date) → bool
export function planScheduleExport({ days, staffRows, shifts, isOff = () => false, isClosed = () => false, personFilter = null }) {
    const dates = days.map((d) => d.date);
    const inWeek = new Set(dates);
    const mine = (shifts || []).filter((s) => s && s.staffName && inWeek.has(s.date)
        && (!personFilter || s.staffName === personFilter));
    const byCell = new Map();
    for (const s of mine) {
        const k = `${s.staffName}|${s.date}`;
        if (!byCell.has(k)) byCell.set(k, []);
        byCell.get(k).push(s);
    }
    for (const arr of byCell.values()) arr.sort((a, b) => (a.startTime || '').localeCompare(b.startTime || ''));

    const shiftLine = (s) => {
        let t = `${formatTime12h(s.startTime)} – ${formatTime12h(s.endTime)}`;
        if (s.published === false) t += ' (DRAFT)';
        if (s.isShiftLead) t += ' · Lead';
        if (s.notes) t += ` · ${String(s.notes).trim()}`;
        return t;
    };

    const people = (staffRows || []).filter((r) => (!personFilter || r.name === personFilter)
        && dates.some((d) => byCell.has(`${r.name}|${d}`)));
    // Someone with shifts but no staff row (shouldn't happen — visibleShifts
    // drops orphans) still gets a row so no shift silently disappears.
    const known = new Set(people.map((p) => p.name));
    for (const s of mine) {
        if (!known.has(s.staffName) && (!personFilter || s.staffName === personFilter)) {
            known.add(s.staffName);
            people.push({ name: s.staffName, role: '', shiftLead: false });
        }
    }

    const grid = people.map((p) => {
        let total = 0;
        let hasDraft = false;
        const cells = dates.map((d) => {
            const list = byCell.get(`${p.name}|${d}`) || [];
            if (!list.length) {
                if (isClosed(d)) return 'CLOSED';
                if (isOff(p.name, d)) return 'Time off';
                return '';
            }
            total += dayPaidHours(list);
            if (list.some((s) => s.published === false)) hasDraft = true;
            const lines = list.map(shiftLine);
            if (list.length >= 2) lines.push('Double (1h break)');
            return lines.join('\n');
        });
        return { name: p.name, role: p.role || '', lead: !!p.shiftLead, cells, hours: round2(total), hasDraft };
    });

    const order = new Map(people.map((p, i) => [p.name, i]));
    const list = mine.slice().sort((a, b) => (a.date || '').localeCompare(b.date || '')
        || (a.startTime || '').localeCompare(b.startTime || '')
        || (order.get(a.staffName) ?? 999) - (order.get(b.staffName) ?? 999)).map((s) => {
        const sameDay = byCell.get(`${s.staffName}|${s.date}`) || [];
        // Each shift's own length; the 1h double-day break is shown on the
        // grid's daily total, not split across the two shifts.
        const hrs = sameDay.length >= 2 ? hoursBetween(s.startTime, s.endTime, false) : hoursBetween(s.startTime, s.endTime, !!s.isDouble);
        const row = (staffRows || []).find((r) => r.name === s.staffName) || {};
        return {
            date: s.date,
            day: (days.find((d) => d.date === s.date) || {}).label || s.date,
            name: s.staffName,
            role: row.role || '',
            start: formatTime12h(s.startTime),
            end: formatTime12h(s.endTime),
            hours: round2(hrs),
            status: s.published === false ? 'Draft' : 'Published',
            lead: s.isShiftLead ? 'Yes' : '',
            double: sameDay.length >= 2 || s.isDouble ? 'Yes' : '',
            notes: s.notes ? String(s.notes).trim() : '',
        };
    });

    return { days, grid, list, totalHours: round2(grid.reduce((a, r) => a + r.hours, 0)) };
}

// File name like "DD-Mau-Schedule-Webster-FOH-2026-12-15.xlsx"
export function scheduleExportFileName({ locLabel, side, weekStart, personFilter }) {
    const clean = (s) => String(s || '').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    const parts = ['DD-Mau-Schedule', clean(locLabel), side === 'boh' ? 'BOH' : 'FOH'];
    if (personFilter) parts.push(clean(personFilter));
    parts.push(weekStart);
    return `${parts.filter(Boolean).join('-')}.xlsx`;
}

const FILL = (rgb) => ({ type: 'pattern', pattern: 'solid', fgColor: { argb: `FF${rgb}` } });
const THIN = { style: 'thin', color: { argb: 'FFC8CEC8' } };
const BORDER = { top: THIN, left: THIN, bottom: THIN, right: THIN };

export async function writeScheduleXlsx(plan, { title, subtitle }) {
    const ExcelJS = (await import('exceljs')).default;
    const wb = new ExcelJS.Workbook();
    wb.creator = 'DD Mau';
    wb.created = new Date();

    // ── Week grid ──
    const ws = wb.addWorksheet('Week', { views: [{ state: 'frozen', xSplit: 1, ySplit: 3 }] });
    const nCols = 2 + plan.days.length + 1;
    ws.getCell(1, 1).value = title;
    ws.getCell(1, 1).font = { bold: true, size: 14 };
    ws.getCell(2, 1).value = subtitle;
    ws.getCell(2, 1).font = { italic: true, size: 9, color: { argb: 'FF6B7280' } };
    const head = ['Staff', 'Role', ...plan.days.map((d) => d.label), 'Hours'];
    head.forEach((h, i) => {
        const c = ws.getCell(3, i + 1);
        c.value = h;
        c.font = { bold: true, color: { argb: 'FFFFFFFF' } };
        c.fill = FILL('2F5D3A');
        c.alignment = { vertical: 'middle', horizontal: i >= 2 ? 'center' : 'left' };
        c.border = BORDER;
    });
    plan.grid.forEach((r, ri) => {
        const row = ws.getRow(4 + ri);
        const vals = [r.name + (r.lead ? ' (Lead)' : ''), r.role, ...r.cells, r.hours];
        vals.forEach((v, i) => {
            const c = row.getCell(i + 1);
            c.value = v;
            c.border = BORDER;
            c.alignment = { wrapText: true, vertical: 'top', horizontal: i === vals.length - 1 ? 'right' : 'left' };
            if (i >= 2 && i < vals.length - 1) {
                if (v === 'CLOSED') c.font = { bold: true, color: { argb: 'FF9C0006' } };
                else if (v === 'Time off') c.font = { italic: true, color: { argb: 'FF2563EB' } };
                else if (String(v).includes('(DRAFT)')) { c.font = { italic: true, color: { argb: 'FF92400E' } }; c.fill = FILL('FFF7E0'); }
            }
        });
        row.getCell(vals.length).numFmt = '0.##';
        if (ri % 2 === 1) for (let i = 1; i <= nCols; i++) { const c = row.getCell(i); if (!c.fill || c.fill.type !== 'pattern') c.fill = FILL('F4F7F3'); }
    });
    const tr = ws.getRow(4 + plan.grid.length);
    tr.getCell(1).value = 'Total';
    tr.getCell(1).font = { bold: true };
    tr.getCell(nCols).value = plan.totalHours;
    tr.getCell(nCols).font = { bold: true };
    tr.getCell(nCols).numFmt = '0.##';
    ws.getColumn(1).width = 24;
    ws.getColumn(2).width = 14;
    for (let i = 0; i < plan.days.length; i++) ws.getColumn(3 + i).width = 22;
    ws.getColumn(nCols).width = 9;
    ws.pageSetup = { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0, paperSize: 1 };

    // ── Flat shift list ──
    const ls = wb.addWorksheet('Shifts', { views: [{ state: 'frozen', ySplit: 1 }] });
    const cols = [
        ['Date', 'date', 12], ['Day', 'day', 12], ['Staff', 'name', 24], ['Role', 'role', 14],
        ['Start', 'start', 10], ['End', 'end', 10], ['Hours', 'hours', 8], ['Status', 'status', 11],
        ['Lead', 'lead', 7], ['Double', 'double', 8], ['Notes', 'notes', 40],
    ];
    cols.forEach(([h, , w], i) => {
        const c = ls.getCell(1, i + 1);
        c.value = h;
        c.font = { bold: true, color: { argb: 'FFFFFFFF' } };
        c.fill = FILL('2F5D3A');
        ls.getColumn(i + 1).width = w;
    });
    plan.list.forEach((s, ri) => {
        cols.forEach(([, k], i) => {
            const c = ls.getCell(2 + ri, i + 1);
            c.value = s[k];
            if (k === 'hours') c.numFmt = '0.##';
            if (s.status === 'Draft') c.font = { italic: true, color: { argb: 'FF92400E' } };
        });
    });
    if (plan.list.length) ls.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1 + plan.list.length, column: cols.length } };

    const buf = await wb.xlsx.writeBuffer();
    return new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
}
