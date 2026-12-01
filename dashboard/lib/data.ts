// Data loading + cleaning layer (server-only, read-only).
// Reads the three workbooks from DATA_DIR, applies documented cleaning rules,
// joins them, and reports data-quality findings. Re-reads automatically when
// any workbook's modification time changes (this is the "refresh" workflow:
// replace the workbook file, the next request picks it up).
import "server-only";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import * as XLSX from "xlsx";
import { recordSnapshot } from "./snapshots";

export const FILES = {
  results: "Campaign Results.xlsx",
  catalog: "Offer Catalog.xlsx",
  response: "Campaign Response.xlsx",
} as const;

export type CatalogStatus = "matched" | "unmatched" | "ambiguous";

export interface Row {
  record_id: number;
  mail_date: string; // YYYY-MM-DD
  month: string; // YYYY-MM (month of mail_date)
  campaign_group: string;
  mailing_code: string;
  offer_code: string;
  source_code: string;
  segment: string | null; // trimmed; null when blank
  list_source: string; // exact source label
  mailed: number;
  net_pl: number;
  predicted_pl: number | null;
  brand: string | null;
  category: string | null;
  product_family: string | null;
  catalog_status: CatalogStatus;
  has_response: boolean;
  mail_orders: number;
  phone_orders: number;
  web_orders: number;
  unknown_orders: number;
  gross_orders: number;
  net_orders: number;
  refund_orders: number;
  gross_sales: number;
  refund_amount: number;
  net_sales: number;
}

export interface DataQuality {
  results: {
    sourceRows: number;
    loadedRows: number;
    exactDuplicateRowsDropped: number;
    conflictingDuplicateIds: number[];
    rowsDroppedInvalid: { record_id: unknown; reason: string }[];
    blankSegmentRows: number;
    blankSegmentMailed: number;
    predictedPlBlank: number;
    monthRange: string[];
  };
  catalog: {
    sourceRows: number;
    duplicateKeysIdentical: string[];
    duplicateKeysConflicting: string[];
    brandVariantsMerged: { canonical: string; variants: string[] }[];
    categoryVariantsMerged: { canonical: string; variants: string[] }[];
    unmatchedOffers: {
      offer_code: string;
      rows: number;
      mailed: number;
      net_pl: number;
      closestCatalogCode: string | null;
    }[];
    matchedMailedShare: number;
  };
  response: {
    sourceRows: number;
    resultsWithoutResponse: number;
    responseWithoutResults: number;
    duplicateIds: number[];
    channelSumNotEqualGross: number;
    channelSumAboveGross: number;
    netPlusRefundNotEqualGross: number;
    salesNotReconciling: number;
  };
}

export interface Dataset {
  rows: Row[];
  dq: DataQuality;
  loadedAt: string;
  dataDir: string;
  fileStamps: Record<string, string>;
  version: string; // changes whenever any workbook changes
  contentHash: string; // sha1 of the workbook bytes - catches edits that keep the same mtime/size
  stampsKey: string; // mtime:size of each workbook - the cheap per-request change check
  updatedAt: string; // newest workbook modification time = when the data itself last changed
  fileUpdatedAt: Record<string, string>;
  checkedAt: string; // last time anyone checked the workbooks for changes (manual refresh)
}

export function dataDir(): string {
  return process.env.DATA_DIR
    ? path.resolve(process.env.DATA_DIR)
    : path.resolve(process.cwd(), "data");
}

type Raw = Record<string, unknown>;

function readSheet(file: string): Raw[] {
  const wb = XLSX.read(fs.readFileSync(file));
  const ws = wb.Sheets[wb.SheetNames[0]];
  return XLSX.utils.sheet_to_json<Raw>(ws, { defval: null, raw: true });
}

const str = (v: unknown): string | null => {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s === "" ? null : s;
};

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  const n = Number(String(v).replace(/[,\s]/g, ""));
  return Number.isFinite(n) ? n : null;
};

// Excel serial or string -> YYYY-MM-DD, using UTC so the month never shifts with timezone.
function toISODate(v: unknown): string | null {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "number") {
    const d = new Date(Math.round((Math.floor(v) - 25569) * 86400000));
    return isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
  }
  if (v instanceof Date) return isNaN(v.getTime()) ? null : v.toISOString().slice(0, 10);
  const s = String(v).trim();
  const iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) return `${iso[1]}-${iso[2].padStart(2, "0")}-${iso[3].padStart(2, "0")}`;
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

// Case-insensitive label grouping: canonical = most frequent variant.
function canonicalizer(values: string[]) {
  const groups = new Map<string, Map<string, number>>();
  for (const v of values) {
    const k = v.toLowerCase();
    const g = groups.get(k) ?? new Map<string, number>();
    g.set(v, (g.get(v) ?? 0) + 1);
    groups.set(k, g);
  }
  const canon = new Map<string, string>();
  const merged: { canonical: string; variants: string[] }[] = [];
  for (const [k, g] of groups) {
    const sorted = [...g].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    canon.set(k, sorted[0][0]);
    if (g.size > 1) merged.push({ canonical: sorted[0][0], variants: sorted.map((x) => x[0]) });
  }
  return { get: (v: string) => canon.get(v.toLowerCase()) ?? v, merged };
}

function editDistance(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return dp[a.length][b.length];
}

const sameRecord = (a: Raw, b: Raw) => JSON.stringify(a) === JSON.stringify(b);

function build(dir: string): Omit<Dataset, "loadedAt" | "fileStamps" | "version" | "contentHash" | "stampsKey" | "updatedAt" | "fileUpdatedAt" | "checkedAt"> {
  const R = readSheet(path.join(dir, FILES.results));
  const C = readSheet(path.join(dir, FILES.catalog));
  const P = readSheet(path.join(dir, FILES.response));

  // ---- Catalog: key check (normalised key = trimmed, upper-case) ----
  const brandCanon = canonicalizer(C.map((c) => str(c.brand)).filter((x): x is string => !!x));
  const catCanon = canonicalizer(C.map((c) => str(c.category)).filter((x): x is string => !!x));
  const catByKey = new Map<string, Raw[]>();
  for (const c of C) {
    const k = str(c.offer_code)?.toUpperCase();
    if (!k) continue;
    catByKey.set(k, [...(catByKey.get(k) ?? []), c]);
  }
  const dupIdentical: string[] = [];
  const dupConflicting: string[] = [];
  const catalog = new Map<string, { brand: string | null; category: string | null; product_family: string | null } | "ambiguous">();
  for (const [k, list] of catByKey) {
    const norm = list.map((c) => ({
      brand: str(c.brand) ? brandCanon.get(str(c.brand)!) : null,
      category: str(c.category) ? catCanon.get(str(c.category)!) : null,
      product_family: str(c.product_family),
    }));
    const distinct = new Set(norm.map((n) => JSON.stringify(n)));
    if (list.length > 1) (distinct.size > 1 ? dupConflicting : dupIdentical).push(k);
    catalog.set(k, distinct.size > 1 ? "ambiguous" : norm[0]);
  }

  // ---- Response: index by record_id ----
  const respById = new Map<number, Raw[]>();
  for (const p of P) {
    const id = num(p.record_id);
    if (id === null) continue;
    respById.set(id, [...(respById.get(id) ?? []), p]);
  }
  const respDupIds: number[] = [];
  for (const [id, list] of respById) {
    if (list.length > 1 && !list.every((x) => sameRecord(x, list[0]))) respDupIds.push(id);
  }

  // ---- Results: dedupe exact duplicates, flag conflicting record_ids ----
  const seen = new Map<number, Raw>();
  let exactDupes = 0;
  const conflicting = new Set<number>();
  const invalid: { record_id: unknown; reason: string }[] = [];
  const rows: Row[] = [];
  const resultIds = new Set<number>();
  let chanMismatch = 0, chanAbove = 0, netRefMismatch = 0, salesMismatch = 0, noResp = 0;

  for (const r of R) {
    const id = num(r.record_id);
    if (id === null) { invalid.push({ record_id: r.record_id, reason: "missing record_id" }); continue; }
    const prev = seen.get(id);
    if (prev) {
      if (sameRecord(prev, r)) { exactDupes++; continue; }
      conflicting.add(id); // kept, but surfaced in DQ
    } else seen.set(id, r);

    const date = toISODate(r.mail_date);
    const mailed = num(r.mailed);
    const net_pl = num(r.net_pl);
    if (!date) { invalid.push({ record_id: id, reason: `invalid mail_date ${String(r.mail_date)}` }); continue; }
    if (mailed === null) { invalid.push({ record_id: id, reason: "mailed not numeric" }); continue; }
    if (net_pl === null) { invalid.push({ record_id: id, reason: "net_pl not numeric" }); continue; }
    resultIds.add(id);

    const offer = str(r.offer_code) ?? "";
    const cat = catalog.get(offer.toUpperCase());
    const status: CatalogStatus = cat === undefined ? "unmatched" : cat === "ambiguous" ? "ambiguous" : "matched";
    const enrich = cat && cat !== "ambiguous" ? cat : null;

    const respList = respById.get(id);
    const resp = respList && !respDupIds.includes(id) ? respList[0] : null;
    if (!resp) noResp++;
    const g = (k: string) => (resp ? num(resp[k]) ?? 0 : 0);

    const row: Row = {
      record_id: id,
      mail_date: date,
      month: date.slice(0, 7),
      campaign_group: str(r.campaign_group) ?? "",
      mailing_code: str(r.mailing_code) ?? "",
      offer_code: offer,
      source_code: str(r.source_code) ?? "",
      segment: str(r.segment),
      list_source: r.list_source == null ? "" : String(r.list_source),
      mailed,
      net_pl,
      predicted_pl: num(r.predicted_pl),
      brand: enrich?.brand ?? null,
      category: enrich?.category ?? null,
      product_family: enrich?.product_family ?? null,
      catalog_status: status,
      has_response: !!resp,
      mail_orders: g("mail_orders"),
      phone_orders: g("phone_orders"),
      web_orders: g("web_orders"),
      unknown_orders: g("unknown_orders"),
      gross_orders: g("gross_orders"),
      net_orders: g("net_orders"),
      refund_orders: g("refund_orders"),
      gross_sales: g("gross_sales"),
      refund_amount: g("refund_amount"),
      net_sales: g("net_sales"),
    };
    if (resp) {
      const ch = row.mail_orders + row.phone_orders + row.web_orders + row.unknown_orders;
      if (ch !== row.gross_orders) chanMismatch++;
      if (ch > row.gross_orders) chanAbove++;
      if (row.net_orders + row.refund_orders !== row.gross_orders) netRefMismatch++;
      if (Math.abs(row.gross_sales - row.refund_amount - row.net_sales) > 0.02) salesMismatch++;
    }
    rows.push(row);
  }

  // ---- Unmatched offers summary with nearest catalog code (hint only, never auto-applied) ----
  const um = new Map<string, { rows: number; mailed: number; net_pl: number }>();
  for (const r of rows) {
    if (r.catalog_status !== "unmatched") continue;
    const u = um.get(r.offer_code) ?? { rows: 0, mailed: 0, net_pl: 0 };
    u.rows++; u.mailed += r.mailed; u.net_pl += r.net_pl;
    um.set(r.offer_code, u);
  }
  const catKeys = [...catByKey.keys()];
  const unmatchedOffers = [...um].map(([code, u]) => {
    let best: string | null = null, bestD = Infinity;
    for (const k of catKeys) {
      const d = editDistance(code.toUpperCase(), k);
      if (d < bestD) { bestD = d; best = k; }
    }
    return { offer_code: code, ...u, net_pl: round2(u.net_pl), closestCatalogCode: bestD <= 2 ? best : null };
  }).sort((a, b) => b.mailed - a.mailed);

  const totalMailed = rows.reduce((s, r) => s + r.mailed, 0);
  const matchedMailed = rows.filter((r) => r.catalog_status === "matched").reduce((s, r) => s + r.mailed, 0);
  const blank = rows.filter((r) => !r.segment);

  return {
    rows,
    dataDir: dir,
    dq: {
      results: {
        sourceRows: R.length,
        loadedRows: rows.length,
        exactDuplicateRowsDropped: exactDupes,
        conflictingDuplicateIds: [...conflicting],
        rowsDroppedInvalid: invalid,
        blankSegmentRows: blank.length,
        blankSegmentMailed: blank.reduce((s, r) => s + r.mailed, 0),
        predictedPlBlank: rows.filter((r) => r.predicted_pl === null).length,
        monthRange: [...new Set(rows.map((r) => r.month))].sort(),
      },
      catalog: {
        sourceRows: C.length,
        duplicateKeysIdentical: dupIdentical,
        duplicateKeysConflicting: dupConflicting,
        brandVariantsMerged: brandCanon.merged,
        categoryVariantsMerged: catCanon.merged,
        unmatchedOffers,
        matchedMailedShare: totalMailed ? matchedMailed / totalMailed : 0,
      },
      response: {
        sourceRows: P.length,
        resultsWithoutResponse: noResp,
        responseWithoutResults: [...respById.keys()].filter((id) => !resultIds.has(id)).length,
        duplicateIds: respDupIds,
        channelSumNotEqualGross: chanMismatch,
        channelSumAboveGross: chanAbove,
        netPlusRefundNotEqualGross: netRefMismatch,
        salesNotReconciling: salesMismatch,
      },
    },
  };
}

export const round2 = (n: number) => Math.round(n * 100) / 100;

let cache: Dataset | null = null;

function stamps(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of Object.values(FILES)) {
    const st = fs.statSync(path.join(dir, f));
    out[f] = `${st.mtimeMs}:${st.size}`;
  }
  return out;
}

function contentHash(dir: string): string {
  const h = crypto.createHash("sha1");
  for (const f of Object.values(FILES)) h.update(f).update(fs.readFileSync(path.join(dir, f)));
  return h.digest("hex");
}

function fileTimes(dir: string) {
  const fileUpdatedAt: Record<string, string> = {};
  for (const f of Object.values(FILES)) fileUpdatedAt[f] = fs.statSync(path.join(dir, f)).mtime.toISOString();
  const updatedAt = Object.values(fileUpdatedAt).sort().at(-1)!;
  return { fileUpdatedAt, updatedAt };
}

function load(dir: string, s: Record<string, string>, hash: string): Dataset {
  const stampsKey = JSON.stringify(s);
  const built = build(dir); // throws on a missing/half-written workbook - the previous cache stays in place
  const now = new Date().toISOString();
  // Same stamps as a version we already know but different bytes (copied/synced file kept its mtime): suffix the hash.
  const version = cache && cache.stampsKey === stampsKey && cache.contentHash !== hash ? `${stampsKey}#${hash.slice(0, 12)}` : stampsKey;
  return { ...built, loadedAt: now, checkedAt: now, fileStamps: s, version, contentHash: hash, stampsKey, ...fileTimes(dir) };
}

/** Returns the current dataset; reloads if any workbook changed on disk. */
export function getDataset(): Dataset {
  const dir = dataDir();
  const s = stamps(dir);
  const key = JSON.stringify(s);
  if (cache && cache.stampsKey === key && cache.dataDir === dir) return cache;
  const hash = contentHash(dir);
  // Timestamp changed but bytes didn't (touch, re-sync, re-save without edits): same data, same version.
  if (cache && cache.dataDir === dir && cache.contentHash === hash) return (cache = { ...cache, stampsKey: key, fileStamps: s });
  cache = load(dir, s, hash);
  recordSnapshot(cache); // keep a metric-level snapshot of every version for "what changed"
  return cache;
}

/**
 * Manual refresh: compares the workbook BYTES (not just mtime) with what is loaded and re-parses only if they differ.
 * Returns the dataset before and after; `changed` is false when the files are identical.
 */
export function refreshDataset(): { before: Dataset | null; after: Dataset; changed: boolean } {
  const dir = dataDir();
  if (!cache || cache.dataDir !== dir) getDataset(); // cold start: load first, so "before" is the data being served
  const before = cache;
  const s = stamps(dir);
  const hash = contentHash(dir);
  if (before && before.dataDir === dir && before.contentHash === hash) {
    cache = { ...before, stampsKey: JSON.stringify(s), fileStamps: s, checkedAt: new Date().toISOString() };
    return { before, after: cache, changed: false };
  }
  cache = load(dir, s, hash);
  recordSnapshot(cache);
  return { before, after: cache, changed: true };
}
