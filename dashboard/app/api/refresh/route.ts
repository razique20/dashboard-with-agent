// Manual "check for new data": re-reads the workbooks only if their bytes changed, and reports what changed.
// POST -> { changed, from, to, updatedAt, checkedAt, filesChanged, summary }
import { refreshDataset } from "@/lib/data";
import { diffSnapshots, recordSnapshot } from "@/lib/snapshots";

let last = 0;
let lastBody: unknown = null;
const MIN_GAP_MS = 3000; // a double click shouldn't hash the workbooks twice - it gets the previous answer

export async function POST() {
  const now = Date.now();
  if (now - last < MIN_GAP_MS && lastBody) return Response.json(lastBody, { headers: { "Cache-Control": "no-store" } });
  last = now;
  try {
    const { before, after, changed } = refreshDataset();
    const to = recordSnapshot(after);
    const from = before ? recordSnapshot(before) : null;
    const diff = changed && from ? diffSnapshots(from, to) : null;
    const t = diff?.totals.delta;
    lastBody = {
        changed,
        from: from?.id ?? null,
        to: to.id,
        updatedAt: after.updatedAt,
        checkedAt: after.checkedAt,
        records: after.dq.results.loadedRows,
        filesChanged: diff?.filesChanged ?? [],
        summary: t
          ? { records: t.records, mailed: t.mailed, net_pl: t.net_pl, net_pl_per_1k: t.net_pl_per_1k }
          : null,
    };
    return Response.json(lastBody, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    // e.g. a workbook is mid-save or missing: keep serving the previous data
    return Response.json({ error: `Could not read the workbooks: ${(e as Error).message}. The previous data is still in use.` }, { status: 500 });
  }
}
