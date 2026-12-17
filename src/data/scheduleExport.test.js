import { describe, it, expect } from 'vitest';
import { planScheduleExport, scheduleExportFileName } from './scheduleExport';

const days = ['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19', '2026-12-20']
    .map((date, i) => ({ date, label: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'][i] }));
const staffRows = [
    { name: 'Ana', role: 'Server' },
    { name: 'Bo', role: 'Cook', shiftLead: true },
    { name: 'Cy', role: 'Server' },
];

describe('planScheduleExport', () => {
    it('one row per scheduled person, one cell per day, weekly paid hours', () => {
        const shifts = [
            { staffName: 'Ana', date: '2026-12-14', startTime: '10:00', endTime: '15:00' },
            { staffName: 'Ana', date: '2026-12-16', startTime: '16:00', endTime: '21:30', notes: 'close' },
            { staffName: 'Bo', date: '2026-12-15', startTime: '09:00', endTime: '17:00', isShiftLead: true },
        ];
        const p = planScheduleExport({ days, staffRows, shifts });
        expect(p.grid.map((r) => r.name)).toEqual(['Ana', 'Bo']); // Cy has no shifts → no row
        const ana = p.grid[0];
        expect(ana.cells[0]).toBe('10AM – 3PM');
        expect(ana.cells[2]).toBe('4PM – 9:30PM · close');
        expect(ana.cells[1]).toBe('');
        expect(ana.hours).toBe(10.5);
        expect(p.grid[1].cells[1]).toBe('9AM – 5PM · Lead');
        expect(p.grid[1].lead).toBe(true);
        expect(p.totalHours).toBe(18.5);
    });

    it('two shifts in a day = double: 1h break off the daily total, both lines shown', () => {
        const shifts = [
            { staffName: 'Ana', date: '2026-12-14', startTime: '16:00', endTime: '20:00' },
            { staffName: 'Ana', date: '2026-12-14', startTime: '10:00', endTime: '15:00' },
        ];
        const p = planScheduleExport({ days, staffRows, shifts });
        expect(p.grid[0].cells[0]).toBe('10AM – 3PM\n4PM – 8PM\nDouble (1h break)');
        expect(p.grid[0].hours).toBe(8);
        expect(p.list.map((s) => [s.start, s.hours, s.double])).toEqual([['10AM', 5, 'Yes'], ['4PM', 4, 'Yes']]);
    });

    it('marks drafts, shows time off and closed days on empty cells', () => {
        const shifts = [{ staffName: 'Ana', date: '2026-12-15', startTime: '10:00', endTime: '14:00', published: false }];
        const p = planScheduleExport({
            days, staffRows, shifts,
            isOff: (n, d) => n === 'Ana' && d === '2026-12-16',
            isClosed: (d) => d === '2026-12-20',
        });
        const ana = p.grid[0];
        expect(ana.cells[1]).toBe('10AM – 2PM (DRAFT)');
        expect(ana.hasDraft).toBe(true);
        expect(ana.cells[2]).toBe('Time off');
        expect(ana.cells[6]).toBe('CLOSED');
        expect(p.list[0].status).toBe('Draft');
    });

    it('ignores shifts outside the week and honors the person filter', () => {
        const shifts = [
            { staffName: 'Ana', date: '2026-12-13', startTime: '10:00', endTime: '15:00' },
            { staffName: 'Ana', date: '2026-12-14', startTime: '10:00', endTime: '15:00' },
            { staffName: 'Bo', date: '2026-12-14', startTime: '10:00', endTime: '15:00' },
        ];
        const p = planScheduleExport({ days, staffRows, shifts, personFilter: 'Bo' });
        expect(p.grid.map((r) => r.name)).toEqual(['Bo']);
        expect(p.list).toHaveLength(1);
        const all = planScheduleExport({ days, staffRows, shifts });
        expect(all.list).toHaveLength(2);
    });

    it('overnight shift counts the wrapped hours; list is sorted by date, start, staff order', () => {
        const shifts = [
            { staffName: 'Bo', date: '2026-12-14', startTime: '10:00', endTime: '15:00' },
            { staffName: 'Ana', date: '2026-12-14', startTime: '10:00', endTime: '15:00' },
            { staffName: 'Ana', date: '2026-12-13', startTime: '22:00', endTime: '02:00' },
            { staffName: 'Ana', date: '2026-12-15', startTime: '22:00', endTime: '02:00' },
        ];
        const p = planScheduleExport({ days, staffRows, shifts });
        expect(p.list.map((s) => `${s.date} ${s.name}`)).toEqual(['2026-12-14 Ana', '2026-12-14 Bo', '2026-12-15 Ana']);
        expect(p.list[2].hours).toBe(4);
    });

    it('a shift whose person has no staff row still gets a row', () => {
        const p = planScheduleExport({ days, staffRows, shifts: [{ staffName: 'Zed', date: '2026-12-14', startTime: '10:00', endTime: '12:00' }] });
        expect(p.grid.map((r) => r.name)).toEqual(['Zed']);
    });
});

describe('scheduleExportFileName', () => {
    it('builds a safe name', () => {
        expect(scheduleExportFileName({ locLabel: 'Webster', side: 'foh', weekStart: '2026-12-14' })).toBe('DD-Mau-Schedule-Webster-FOH-2026-12-14.xlsx');
        expect(scheduleExportFileName({ locLabel: 'Maryland Heights', side: 'boh', weekStart: '2026-12-14', personFilter: "José O'Neil" })).toBe('DD-Mau-Schedule-Maryland-Heights-BOH-Jos-O-Neil-2026-12-14.xlsx');
    });
});
