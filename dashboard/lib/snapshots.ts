// Data-version snapshots: a compact, metric-level picture of every workbook version the
// app has loaded, so the assistant can explain "what changed" after a workbook is replaced.
// Snapshots are written to .data-snapshots/ so they survive a dev-server restart.
import "server-only";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Dataset } from "./data";
import { groupBy, recommendActions, segmentRanking, summarize, SEGMENT_MIN_MAILED, type GroupRow, type Summary } from "./metrics";

export interface Metric {
  records: number;
  mailed: number;
  net_pl: number;
  net_pl_per_1k: number | null;
  gross_orders: number;
  orders_per_1k: number | null;
}

export interface Snapshot {
  id: string;
  loadedAt: string;
  files: Record<string, string>; // file -> "mtimeMs:size"
  totals: Metric & { channels: Summary["channels"]; response_coverage: number; catalog_matched_mailed_share: number };
  months: Record<string, Metric>;
  segments: Record<string, Metric>; // named segments, all months pooled
  listSources: Record<string, Metric>;
  brands: Record<string, Metric>;
  qualifyingSegments: string[]; // >= 10k mailed, all months pooled
  actions: { scale: string | null; pause: string | null; evidence: string[] };
  dq: Record<string, number>;
}

const metric = (s: Summary): Metric => ({
  records: s.records, mailed: s.mailed, net_pl: s.net_pl, net_pl_per_1k: s.net_pl_per_1k,
  gross_orders: s.gross_orders, orders_per_1k: s.orders_per_1k,
});
const byKey = (groups: GroupRow[]) => Object.fromEntries(groups.map((g) => [g.label, metric(g)]));

export const versionId = (version: string) => crypto.createHash("sha1").update(version).digest("hex").slice(0, 8);

const dir = () => path.resolve(process.cwd(), ".data-snapshots");
const mem = new Map<string, Snapshot>();
let diskLoaded = false;

function loadDisk() {
  if (diskLoaded) return;
  diskLoaded = true;
  try {
    for (const f of fs.readdirSync(dir())) {
      if (!f.endsWith(".json")) continue;
      const s = JSON.parse(fs.readFileSync(path.join(dir(), f), "utf8")) as Snapshot;
      if (!mem.has(s.id)) mem.set(s.id, s);
    }
  } catch {
    /* no snapshot dir yet */
  }
}

function build(ds: Dataset): Snapshot {
  const rows = ds.rows;
  const t = summarize(rows);
  const actions = recommendActions(rows, "all rows");
  const { results: r, catalog: c, response: p } = ds.dq;
  return {
    id: versionId(ds.version),
    loadedAt: ds.loadedAt,
    files: ds.fileStamps,
    totals: { ...metric(t), channels: t.channels, response_coverage: t.response_coverage, catalog_matched_mailed_share: t.catalog_matched_mailed_share },
    months: byKey(groupBy(rows, ["month"])),
    segments: byKey(groupBy(rows.filter((x) => x.segment !== null), ["segment"])),
    listSources: byKey(groupBy(rows, ["list_source"])),
    brands: byKey(groupBy(rows, ["brand"])),
    qualifyingSegments: segmentRanking(rows).qualifying.map((g) => g.label),
    actions: { scale: actions.scale?.segment ?? null, pause: actions.pause?.segment ?? null, evidence: actions.evidence.map((e) => e.segment) },
    dq: {
      results_source_rows: r.sourceRows,
      results_loaded_rows: r.loadedRows,
      exact_duplicate_rows_dropped: r.exactDuplicateRowsDropped,
      conflicting_duplicate_ids: r.conflictingDuplicateIds.length,
      invalid_rows_dropped: r.rowsDroppedInvalid.length,
      blank_segment_rows: r.blankSegmentRows,
      blank_segment_mailed: r.blankSegmentMailed,
      catalog_source_rows: c.sourceRows,
      catalog_conflicting_keys: c.duplicateKeysConflicting.length,
      unmatched_offer_codes: c.unmatchedOffers.length,
      unmatched_offer_mailed: c.unmatchedOffers.reduce((s, o) => s + o.mailed, 0),
      response_source_rows: p.sourceRows,
      results_without_response: p.resultsWithoutResponse,
      response_without_results: p.responseWithoutResults,
      response_duplicate_ids: p.duplicateIds.length,
      channel_sum_not_equal_gross: p.channelSumNotEqualGross,
    },
  };
}

/** Records (once) and returns the snapshot of the given dataset version. */
export function recordSnapshot(ds: Dataset): Snapshot {
  loadDisk();
  const id = versionId(ds.version);
  const hit = mem.get(id);
  if (hit) return hit;
  const s = build(ds);
  mem.set(id, s);
  try {
    fs.mkdirSync(dir(), { recursive: true });
    fs.writeFileSync(path.join(dir(), `${s.loadedAt.replace(/[:.]/g, "-")}_${id}.json`), JSON.stringify(s));
  } catch {
    /* read-only FS: keep in memory only */
  }
  return s;
}

export function listSnapshots(): { id: string; loadedAt: string }[] {
  loadDisk();
  return [...mem.values()].sort((a, b) => a.loadedAt.localeCompare(b.loadedAt)).map((s) => ({ id: s.id, loadedAt: s.loadedAt }));
}

export function getSnapshot(id: string): Snapshot | undefined {
  loadDisk();
  return mem.get(id);
}

/* ----------------------------- Diff ----------------------------- */

const r2 = (n: number) => Math.round(n * 100) / 100;
const d = (a: number | null | undefined, b: number | null | undefined) =>
  a === null || a === undefined || b === null || b === undefined ? null : r2(b - a);

function metricDelta(a: Metric | undefined, b: Metric | undefined) {
  return {
    from: a ?? null,
    to: b ?? null,
    delta: {
      records: d(a?.records ?? 0, b?.records ?? 0),
      mailed: d(a?.mailed ?? 0, b?.mailed ?? 0),
      net_pl: d(a?.net_pl ?? 0, b?.net_pl ?? 0),
      net_pl_per_1k: d(a?.net_pl_per_1k, b?.net_pl_per_1k),
      gross_orders: d(a?.gross_orders ?? 0, b?.gross_orders ?? 0),
      orders_per_1k: d(a?.orders_per_1k, b?.orders_per_1k),
    },
  };
}

const changed = (x: ReturnType<typeof metricDelta>) =>
  Object.values(x.delta).some((v) => v !== null && v !== 0) || (!x.from) !== (!x.to);

function dimDiff(a: Record<string, Metric>, b: Record<string, Metric>, top: number) {
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])];
  const all = keys.map((k) => ({ key: k, ...metricDelta(a[k], b[k]) })).filter(changed);
  all.sort((x, y) => Math.abs(y.delta.net_pl ?? 0) - Math.abs(x.delta.net_pl ?? 0));
  return {
    added: keys.filter((k) => !a[k] && b[k]),
    removed: keys.filter((k) => a[k] && !b[k]),
    changedCount: all.length,
    unchangedCount: keys.length - all.length,
    largestChanges: all.slice(0, top),
  };
}

export function diffSnapshots(a: Snapshot, b: Snapshot) {
  const filesChanged = Object.keys({ ...a.files, ...b.files }).filter((f) => a.files[f] !== b.files[f]);
  const dq = Object.keys({ ...a.dq, ...b.dq })
    .filter((k) => a.dq[k] !== b.dq[k])
    .map((k) => ({ check: k, from: a.dq[k] ?? null, to: b.dq[k] ?? null }));
  const qa = new Set(a.qualifyingSegments), qb = new Set(b.qualifyingSegments);
  return {
    from: { id: a.id, loadedAt: a.loadedAt },
    to: { id: b.id, loadedAt: b.loadedAt },
    identical: a.id === b.id,
    filesChanged,
    totals: {
      ...metricDelta(a.totals, b.totals),
      channels: { from: a.totals.channels, to: b.totals.channels },
      response_coverage: { from: a.totals.response_coverage, to: b.totals.response_coverage },
      catalog_matched_mailed_share: { from: a.totals.catalog_matched_mailed_share, to: b.totals.catalog_matched_mailed_share },
    },
    months: dimDiff(a.months, b.months, 12),
    segments: dimDiff(a.segments, b.segments, 10),
    listSources: dimDiff(a.listSources, b.listSources, 10),
    brands: dimDiff(a.brands, b.brands, 10),
    segmentThreshold: {
      threshold: SEGMENT_MIN_MAILED,
      nowQualifying: [...qb].filter((s) => !qa.has(s)),
      noLongerQualifying: [...qa].filter((s) => !qb.has(s)),
    },
    actions: { from: a.actions, to: b.actions, changed: JSON.stringify(a.actions) !== JSON.stringify(b.actions) },
    dataQualityChanges: dq,
  };
}
