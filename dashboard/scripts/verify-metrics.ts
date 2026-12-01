// Independent cross-check of dashboard metrics against raw sums.
import { getDataset } from "../lib/data";
import { buildDashboard, applyFilters, summarize } from "../lib/metrics";
const ds = getDataset();
console.log(JSON.stringify(ds.dq, null, 1).slice(0, 2500));
const d = buildDashboard(ds.rows, {}, { a: "2026-07", b: "2026-08" });
console.log("TOTAL", d.totals.mailed, d.totals.net_pl, d.totals.net_pl_per_1k, d.totals.orders_per_1k);
console.log("monthly", d.monthly.map(m => [m.key.month, m.mailed, m.net_pl, m.net_pl_per_1k]));
console.log("listsrc", d.listSources.map(m => [m.label, m.mailed, m.net_pl, m.net_pl_per_1k, m.orders_per_1k]));
console.log("brands", d.brands.map(m => [m.label, m.mailed, m.net_pl, m.net_pl_per_1k]));
console.log("segs", d.segments.qualifying.length, d.segments.qualifying.map(g => [g.label, g.mailed, g.net_pl_per_1k]));
console.log("below", d.segments.belowThreshold, "blank", d.segments.blankSegment);
console.log("ACTIONS", JSON.stringify({ s: d.actions.scale?.rationale, ss: d.actions.scale?.title, p: d.actions.pause?.title, pr: d.actions.pause?.rationale, e: d.actions.evidence.map(e => e.title + " " + e.rationale) }, null, 1));
console.log("CMP", d.comparison!.segmentsA.qualifying.length, d.comparison!.segmentsB.qualifying.length, d.comparison!.segmentDeltas.length);
// sum of month mailed == total
console.log("month sum check", d.monthly.reduce((s, m) => s + m.mailed, 0) === d.totals.mailed);
// brand filter
const nb = buildDashboard(ds.rows, { brands: ["house of man"] });
console.log("HoM", nb.totals.mailed, nb.totals.net_pl_per_1k, nb.excludedByCatalogFilter);
const ext = summarize(applyFilters(ds.rows, { listSources: ["External"] }));
console.log("External", ext.mailed, ext.net_pl, ext.net_pl_per_1k);
