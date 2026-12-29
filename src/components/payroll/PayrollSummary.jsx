// ✉️ Summary tab (2026-12-29, Andrew): this payroll's changes by store, ready to
// paste into the accountant email. The text can be edited before copying.

import { useEffect, useMemo, useRef, useState } from 'react';
import { loadRuns } from '../../data/payroll/payrollStore.js';
import { buildChangeSummary } from '../../data/payroll/changeSummary.js';
import { toast } from '../../toast';

export default function PayrollSummary({ period, results, roster, rosterRev, newKeys }) {
    const [runs, setRuns] = useState(undefined);     // undefined=loading, null=failed
    const [gen, setGen] = useState(0);
    const [edited, setEdited] = useState(null);
    const boxRef = useRef(null);
    useEffect(() => {
        let alive = true;
        setRuns(undefined);
        loadRuns(30).then((r) => { if (alive) setRuns(r); }, () => { if (alive) setRuns(null); });
        return () => { alive = false; };
    }, [gen]);
    const made = useMemo(
        () => (runs ? buildChangeSummary({ period, results, roster, runs, newKeys }) : null),
        // roster is changed in place; rosterRev moves whenever it is.
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [runs, period, results, rosterRev],
    );
    const text = edited ?? made?.text ?? '';

    const copy = async () => {
        try {
            await navigator.clipboard.writeText(text);
            toast('Copied. Paste it into your email.');
        } catch {
            const el = boxRef.current;
            el?.focus(); el?.select();
            let ok = false;
            try { ok = document.execCommand('copy'); } catch { /* old way not there */ }
            toast(ok ? 'Copied. Paste it into your email.' : 'The text is selected. Copy it yourself.');
        }
    };

    return (
        <div className="rounded-xl border border-dd-line bg-white p-4">
            <h4 className="font-bold text-dd-text mb-1">Summary for the accountant</h4>
            {!period && <p className="text-sm text-red-700 mb-2">Fill in the pay period on the Import step first.</p>}
            {runs === undefined && <p className="text-sm text-dd-text-2">Loading past payrolls…</p>}
            {runs === null && (
                <p className="text-sm text-red-700">Couldn't load past payrolls to compare with.{' '}
                    <button type="button" className="underline font-bold" onClick={() => setGen((g) => g + 1)}>Try again</button></p>
            )}
            {made && (
                <>
                    <p className="text-xs text-dd-text-2 mb-2">Compared with each person's last payroll. You can edit the text before you copy it.</p>
                    {made.warnings.map((w) => <div key={w} className="text-[11px] rounded px-2 py-1 mb-1 bg-amber-50 text-amber-800">{w}</div>)}
                    <textarea ref={boxRef} aria-label="Summary text" value={text} onChange={(e) => setEdited(e.target.value)}
                        rows={Math.min(28, Math.max(12, text.split('\n').length + 1))}
                        className="w-full text-sm border border-dd-line rounded-lg px-3 py-2 bg-white" />
                    <div className="flex items-center gap-3 mt-2">
                        <button type="button" onClick={copy} className="px-4 py-2 rounded-lg bg-dd-green text-white font-bold">Copy</button>
                        {edited !== null && <button type="button" onClick={() => setEdited(null)} className="text-xs font-bold underline text-dd-text-2">Undo my edits</button>}
                    </div>
                </>
            )}
        </div>
    );
}
