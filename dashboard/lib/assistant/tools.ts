// Read-only tools the assistant can call. Every tool is a thin wrapper over lib/metrics.ts
// (the same functions the dashboard renders), so the assistant and the dashboard share one
// set of metric definitions. Nothing here writes data.
import "server-only";
import { getDataset, type Dataset, type Row } from "../data";
import {
  applyFilters, compareMonths, describeFilters, DIMENSIONS, FILTER_KEYS, groupBy, recommendActions,
  segmentRanking, SEGMENT_MIN_MAILED, summarize, type Dimension, type Filters, type GroupRow, type Summary,
} from "../metrics";
import { diffSnapshots, getSnapshot, listSnapshots, recordSnapshot } from "../snapshots";

/* ----------------------------- Schemas ----------------------------- */

// Keys (months, brands, categories, productFamilies, listSources, segments) are spelled out once in the system
// prompt rather than in all nine schemas - it saves ~700 tokens per call; parseFilters rejects unknown keys.
const FILTERS_SCHEMA = { type: "object", additionalProperties: { type: "array", items: { type: "string" } } } as const;

const DIMENSION_NAMES = Object.keys(DIMENSIONS) as Dimension[];

export interface ToolDef { name: string; description: string; input_schema: Record<string, unknown> }

export const TOOLS: ToolDef[] = [
  {
    name: "get_catalog",
    description: "Valid filter values (months, brands, categories, list sources, segments with mailed volume) and data version. Call when unsure of a label.",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "query_summary",
    description: "Totals for the filtered records: mailed, Net P/L, Net P/L per 1k, gross/net/refund orders, orders per 1k, net sales, order channels.",
    input_schema: { type: "object", properties: { filters: FILTERS_SCHEMA }, additionalProperties: false },
  },
  {
    name: "query_breakdown",
    description: "query_summary metrics per group of up to 3 dimensions (e.g. ['list_source'], ['segment','month']), with share_of_mailed. min_mailed/sort/limit to rank.",
    input_schema: {
      type: "object",
      properties: {
        filters: FILTERS_SCHEMA,
        group_by: { type: "array", items: { type: "string", enum: DIMENSION_NAMES }, minItems: 1, maxItems: 3 },
        min_mailed: { type: "integer", minimum: 0, },
        sort: { type: "string", enum: ["mailed", "net_pl", "net_pl_per_1k", "orders_per_1k", "gross_orders"], description: "Default mailed." },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Default 25." },
      },
      required: ["group_by"],
      additionalProperties: false,
    },
  },
  {
    name: "rank_segments",
    description: `Segment ranking by Net P/L per 1k: named segments with >=${SEGMENT_MIN_MAILED.toLocaleString("en-US")} mailed after filters, plus what is below the threshold.`,
    input_schema: { type: "object", properties: { filters: FILTERS_SCHEMA }, additionalProperties: false },
  },
  {
    name: "compare_months",
    description: "Two mail months under the same filters (months filter ignored): totals, qualifying segments per month (10k threshold per month), deltas, list sources.",
    input_schema: {
      type: "object",
      properties: {
        filters: FILTERS_SCHEMA,
        month_a: { type: "string", pattern: "^\\d{4}-\\d{2}$" },
        month_b: { type: "string", pattern: "^\\d{4}-\\d{2}$" },
      },
      required: ["month_a", "month_b"],
      additionalProperties: false,
    },
  },
  {
    name: "get_recommended_actions",
    description: "Dashboard recommendations for the filtered view: segment to scale, to pause, and up to 3 to gather evidence on, with rates, volume, monthly consistency, caveats.",
    input_schema: { type: "object", properties: { filters: FILTERS_SCHEMA }, additionalProperties: false },
  },
  {
    name: "simulate_scenario",
    description: "What-if: change volume per group (pause=-100, scale=+50 %; per-1k rates held) and/or add costs (per 1k mailed, per order, % of sales). Returns baseline vs scenario, per-group effect, flips to loss, break-even extra cost per 1k.",
    input_schema: {
      type: "object",
      properties: {
        filters: FILTERS_SCHEMA,
        group_by: { type: "string", enum: ["segment", "list_source", "brand", "category", "month"], description: "Default segment." },
        changes: {
          type: "array",
          items: {
            type: "object",
            properties: { label: { type: "string" }, volume_change_pct: { type: "number", minimum: -100, maximum: 500 } },
            required: ["label", "volume_change_pct"],
            additionalProperties: false,
          },
        },
        extra_cost_per_1k_mailed: { type: "number", },
        extra_cost_per_order: { type: "number", },
        extra_cost_pct_of_sales: { type: "number", minimum: 0, maximum: 100, },
      },
      additionalProperties: false,
    },
  },
  {
    name: "design_test",
    description: "Size an A/B or holdout test on the filtered population from its response rate: pieces per arm for a relative lift, and months of current volume needed.",
    input_schema: {
      type: "object",
      properties: {
        filters: FILTERS_SCHEMA,
        min_detectable_lift_pct: { type: "number", minimum: 1, maximum: 200, description: "Default 15." },
        confidence: { type: "number", enum: [0.9, 0.95, 0.99], },
        power: { type: "number", enum: [0.8, 0.9], },
        holdout_share_pct: { type: "number", minimum: 5, maximum: 50, description: "Default 50." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_data_quality",
    description: "Data-quality report: duplicates, dropped rows, blank segments, catalog key issues, unmatched offers, response join coverage, channel reconciliation.",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "compare_data_versions",
    description: "What changed between two data versions (default previous -> current): files, totals, month/segment/list-source/brand deltas, threshold crossings, action and data-quality changes.",
    input_schema: {
      type: "object",
      properties: {
        from_version: { type: "string", },
        to_version: { type: "string", },
      },
      additionalProperties: false,
    },
  },
];

/* ----------------------------- Helpers ----------------------------- */

class InputError extends Error {}

function parseFilters(raw: unknown): Filters {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw new InputError("filters must be an object");
  const f: Filters = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!(FILTER_KEYS as readonly string[]).includes(k)) throw new InputError(`unknown filter "${k}"; valid: ${FILTER_KEYS.join(", ")}`);
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw new InputError(`filter ${k} must be an array of strings`);
    const vals = (v as string[]).map((x) => x.trim()).filter(Boolean);
    if (vals.length) f[k as keyof Filters] = vals;
  }
  return f;
}

const obj = (raw: unknown): Record<string, unknown> => {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw new InputError("input must be an object");
  return raw as Record<string, unknown>;
};

/** Compact metric row - every rate comes with its mailed volume. */
function slim(s: Summary) {
  return {
    records: s.records,
    mailed: s.mailed,
    net_pl: s.net_pl,
    net_pl_per_1k: s.net_pl_per_1k,
    gross_orders: s.gross_orders,
    net_orders: s.net_orders,
    refund_orders: s.refund_orders,
    orders_per_1k: s.orders_per_1k,
    net_sales: s.net_sales,
    refund_rate: s.refund_rate,
    channels: s.channels,
    channel_share: s.channels.total
      ? Object.fromEntries((["mail", "phone", "web", "unknown"] as const).map((c) => [c, Math.round((s.channels[c] / s.channels.total) * 1000) / 1000]))
      : null,
  };
}
const slimGroup = (g: GroupRow) => ({ label: g.label, key: g.key, ...slim(g) });

function options(rows: Row[]) {
  const uniq = (xs: (string | null)[]) => [...new Set(xs.filter((x): x is string => !!x))].sort();
  return {
    months: uniq(rows.map((r) => r.month)),
    brands: uniq(rows.map((r) => r.brand)),
    categories: uniq(rows.map((r) => r.category)),
    productFamilies: uniq(rows.map((r) => r.product_family)),
    listSources: uniq(rows.map((r) => r.list_source)),
    segments: uniq(rows.map((r) => r.segment)),
  };
}

/**
 * Coverage notes: anything that makes the answer partial or unreliable.
 * The assistant is told to surface these rather than answer around them.
 */
function coverage(ds: Dataset, filters: Filters, rows: Row[]): string[] {
  const notes: string[] = [];
  const o = options(ds.rows);
  const check = (key: keyof Filters, valid: string[], ci: boolean) => {
    for (const v of filters[key] ?? []) {
      const ok = ci ? valid.some((x) => x.toLowerCase() === v.toLowerCase()) : valid.includes(v);
      if (!ok) {
        const near = valid.filter((x) => x.toLowerCase().includes(v.toLowerCase()) || v.toLowerCase().includes(x.toLowerCase())).slice(0, 5);
        notes.push(`${key} value "${v}" does not exist in the data${near.length ? ` (did you mean: ${near.join(", ")}?)` : ""} - it matches 0 rows.`);
      }
    }
  };
  check("months", o.months, false);
  check("brands", o.brands, true);
  check("categories", o.categories, true);
  check("productFamilies", o.productFamilies, true);
  check("listSources", o.listSources, false);
  check("segments", o.segments, false);

  if (rows.length === 0) notes.push("No records match these filters - there is no data to answer from.");
  if (filters.brands?.length || filters.categories?.length || filters.productFamilies?.length) {
    const noCat = applyFilters(ds.rows, { ...filters, brands: undefined, categories: undefined, productFamilies: undefined })
      .filter((r) => r.catalog_status !== "matched");
    if (noCat.length)
      notes.push(`Catalog filter excludes ${noCat.length} record(s) / ${noCat.reduce((s, r) => s + r.mailed, 0).toLocaleString("en-US")} mailed with no usable catalog match (offer codes not in the catalog).`);
  }
  const noResp = rows.filter((r) => !r.has_response);
  if (noResp.length)
    notes.push(`${noResp.length} of ${rows.length} record(s) (${noResp.reduce((s, r) => s + r.mailed, 0).toLocaleString("en-US")} mailed) have no response row - order and channel counts are understated for them.`);
  const chanOff = rows.filter((r) => r.has_response && r.mail_orders + r.phone_orders + r.web_orders + r.unknown_orders !== r.gross_orders);
  if (chanOff.length)
    notes.push(`${chanOff.length} record(s) have channel counts that do not sum to gross_orders - channel shares use the channel counts as reported.`);
  const mailed = rows.reduce((s, r) => s + r.mailed, 0);
  if (rows.length && mailed < SEGMENT_MIN_MAILED)
    notes.push(`Only ${mailed.toLocaleString("en-US")} mailed in this selection - below the ${SEGMENT_MIN_MAILED.toLocaleString("en-US")} threshold used for rankings; treat rates as directional.`);
  return notes;
}

/** The equivalent read-only HTTP query, so any answer can be reproduced outside the chat. */
function queryUrl(view: string, filters: Filters, extra: Record<string, string | string[] | number | undefined> = {}) {
  const p = new URLSearchParams({ view });
  for (const k of FILTER_KEYS) for (const v of filters[k] ?? []) p.append(k, v);
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) continue;
    for (const x of Array.isArray(v) ? v : [v]) p.append(k, String(x));
  }
  return `/api/metrics?${p.toString()}`;
}

function meta(ds: Dataset, filters: Filters, rows: Row[]) {
  const months = [...new Set(rows.map((r) => r.month))].sort();
  return {
    data_version: recordSnapshot(ds).id,
    data_loaded_at: ds.loadedAt,
    period: filters.months?.length ? filters.months.join(", ") : `all months (${months[0] ?? "-"} to ${months[months.length - 1] ?? "-"})`,
    filters: describeFilters(filters),
    records_matched: rows.length,
    total_mailed: rows.reduce((a, r) => a + r.mailed, 0), // denominator for any share-of-mail statement
  };
}

/** Group row plus its share of the selection's mailed volume, so the model never has to divide. */
const withShare = (total: number) => (g: GroupRow) => ({ ...slimGroup(g), share_of_mailed: total ? Math.round((g.mailed / total) * 1000) / 1000 : null });
const totalMailed = (rows: Row[]) => rows.reduce((a, r) => a + r.mailed, 0);

/* ----------------------------- Execution ----------------------------- */

export interface ToolOutput {
  result: unknown;
  query: string | null; // equivalent GET /api/metrics URL
  dataVersion: string;
}

export function executeTool(name: string, rawInput: unknown): ToolOutput {
  const ds = getDataset();
  const snap = recordSnapshot(ds);
  const input = obj(rawInput);
  const filters = parseFilters(input.filters);
  const rows = applyFilters(ds.rows, filters);
  const out = (result: unknown, query: string | null): ToolOutput => ({ result, query, dataVersion: snap.id });

  switch (name) {
    case "get_catalog": {
      const o = options(ds.rows);
      const segMailed = groupBy(ds.rows.filter((r) => r.segment !== null), ["segment"])
        .sort((a, b) => b.mailed - a.mailed)
        .map((g) => ({ segment: g.label, mailed: g.mailed }));
      return out({
        data_version: snap.id,
        data_loaded_at: ds.loadedAt,
        all_versions_seen: listSnapshots().slice(-3),
        months: o.months,
        brands: o.brands,
        categories: o.categories,
        product_families: o.productFamilies,
        list_sources: o.listSources,
        segments: segMailed,
        dimensions: DIMENSION_NAMES,
        definitions: DEFINITIONS,
      }, queryUrl("catalog", {}));
    }
    case "query_summary":
      return out({ meta: meta(ds, filters, rows), totals: slim(summarize(rows)), coverage: coverage(ds, filters, rows) }, queryUrl("summary", filters));
    case "query_breakdown": {
      const dims = input.group_by;
      if (!Array.isArray(dims) || !dims.length || dims.some((d) => !DIMENSION_NAMES.includes(d as Dimension)))
        throw new InputError(`group_by must be a non-empty array of: ${DIMENSION_NAMES.join(", ")}`);
      const minMailed = Math.max(0, num(input.min_mailed, 0));
      const SORTS = ["mailed", "net_pl", "net_pl_per_1k", "orders_per_1k", "gross_orders"] as const;
      const sort = (SORTS as readonly string[]).includes(String(input.sort)) ? (input.sort as (typeof SORTS)[number]) : "mailed";
      const askedLimit = num(input.limit, 25);
      const limit = clamp(Math.round(askedLimit), 1, 100);
      const all = groupBy(rows, dims as Dimension[]);
      const kept = all.filter((g) => g.mailed >= minMailed);
      const sorted = kept.sort((x, y) => ((y[sort] as number | null) ?? -Infinity) - ((x[sort] as number | null) ?? -Infinity));
      return out({
        meta: { ...meta(ds, filters, rows), group_by: dims, min_mailed: minMailed, sort, limit,
          ...(askedLimit !== limit ? { note: `limit ${askedLimit} was capped to ${limit} (allowed 1-100)` } : {}) },
        groups_total: all.length,
        groups_hidden_by_min_mailed: all.length - kept.length,
        rows: sorted.slice(0, limit).map(withShare(totalMailed(rows))),
        coverage: coverage(ds, filters, rows),
      }, queryUrl("group", filters, { groupBy: dims as string[], minMailed: minMailed || undefined, sort, limit }));
    }
    case "rank_segments": {
      const r = segmentRanking(rows);
      const notes = coverage(ds, filters, rows);
      if (!r.qualifying.length) notes.push(`No named segment reaches ${SEGMENT_MIN_MAILED.toLocaleString("en-US")} mailed under these filters - nothing can be ranked.`);
      return out({
        meta: meta(ds, filters, rows),
        threshold: r.threshold,
        qualifying: r.qualifying.map(withShare(totalMailed(rows))),
        below_threshold: r.belowThreshold,
        blank_segment: r.blankSegment,
        qualifying_mailed_share: Math.round(r.qualifyingMailedShare * 1000) / 1000,
        coverage: notes,
      }, queryUrl("segments", filters));
    }
    case "compare_months": {
      const a = String(input.month_a ?? ""), b = String(input.month_b ?? "");
      if (!/^\d{4}-\d{2}$/.test(a) || !/^\d{4}-\d{2}$/.test(b)) throw new InputError("month_a and month_b must be YYYY-MM");
      const f = { ...filters, months: undefined };
      const c = compareMonths(ds.rows, f, a, b);
      const notes = coverage(ds, { ...f, months: [a, b] }, applyFilters(ds.rows, { ...f, months: [a, b] }));
      for (const [m, s] of [[a, c.segmentsA], [b, c.segmentsB]] as const)
        if (!s.qualifying.length) notes.push(`No named segment reaches ${SEGMENT_MIN_MAILED.toLocaleString("en-US")} mailed in ${m} under these filters.`);
      return out({
        meta: { ...meta(ds, f, applyFilters(ds.rows, { ...f, months: [a, b] })), month_a: a, month_b: b, threshold_applied_per_month: SEGMENT_MIN_MAILED },
        totals: { [a]: slim(c.a), [b]: slim(c.b) },
        qualifying_segments: {
          [a]: c.segmentsA.qualifying.map((g) => ({ segment: g.label, mailed: g.mailed, net_pl: g.net_pl, net_pl_per_1k: g.net_pl_per_1k })),
          [b]: c.segmentsB.qualifying.map((g) => ({ segment: g.label, mailed: g.mailed, net_pl: g.net_pl, net_pl_per_1k: g.net_pl_per_1k })),
        },
        segment_deltas_qualifying_both: c.segmentDeltas,
        list_sources: { [a]: c.listSourceA.map(slimGroup), [b]: c.listSourceB.map(slimGroup) },
        coverage: notes,
      }, queryUrl("compare", f, { monthA: a, monthB: b }));
    }
    case "get_recommended_actions": {
      const m = meta(ds, filters, rows);
      const acts = recommendActions(rows, `${m.period}; filters: ${describeFilters({ ...filters, months: undefined })}`);
      return out({ meta: m, actions: acts, coverage: coverage(ds, filters, rows) }, queryUrl("actions", filters));
    }
    case "get_data_quality":
      return out({ data_version: snap.id, data_loaded_at: ds.loadedAt, files: ds.fileStamps, report: ds.dq }, queryUrl("dq", {}));
    case "compare_data_versions": {
      const versions = listSnapshots();
      const toId = typeof input.to_version === "string" && input.to_version ? input.to_version : snap.id;
      const toIdx = versions.findIndex((v) => v.id === toId);
      const fromId = typeof input.from_version === "string" && input.from_version
        ? input.from_version
        : toIdx > 0 ? versions[toIdx - 1].id : undefined;
      const from = fromId ? getSnapshot(fromId) : undefined;
      const to = getSnapshot(toId);
      if (!to) throw new InputError(`unknown to_version ${toId}; known: ${versions.map((v) => v.id).join(", ")}`);
      if (!from)
        return out({ versions, note: "Only one data version has been loaded so far - there is nothing to compare against." }, queryUrl("versions", {}));
      return out({ versions, diff: diffSnapshots(from, to) }, queryUrl("versions", {}, { from: from.id, to: to.id }));
    }
    case "simulate_scenario":
      return out(simulate(ds, filters, rows, input), queryUrl("group", filters, { groupBy: [String(input.group_by ?? "segment")] }));
    case "design_test":
      return out(designTest(ds, filters, rows, input), null);
    default:
      throw new InputError(`unknown tool ${name}`);
  }
}

export function isInputError(e: unknown): e is Error {
  return e instanceof InputError;
}

/* ----------------------------- Definitions ----------------------------- */

export const DEFINITIONS = {
  month: "Calendar month of mail_date (YYYY-MM).",
  volume_mailed: "Sum of mailed.",
  net_pl: "Actual Net P/L = sum of reported net_pl (source units). predicted_pl is never used.",
  net_pl_per_1k: "Net P/L per 1,000 mailed = sum(net_pl) / sum(mailed) x 1,000 (ratio of sums, not an average of rates).",
  orders_per_1k: "Gross orders per 1,000 mailed = sum(gross_orders) / sum(mailed) x 1,000.",
  channels: "Order counts by channel (mail, phone, web, unknown) from Campaign Response, joined on record_id. 'unknown' is a source bucket.",
  refund_rate: "refund_orders / gross_orders.",
  segment: "Supplied segment label trimmed of whitespace; blank labels are unnamed and never ranked.",
  segment_ranking: `Named segments with at least ${SEGMENT_MIN_MAILED.toLocaleString("en-US")} mailed after filters, ranked by Net P/L per 1,000. In month comparisons the threshold is applied separately to each month.`,
  list_source: "Exact source label. 'External' means exactly External, not other labels containing the word.",
  catalog_filters: "brand/category/product family come from Offer Catalog via offer_code. Filtering by them excludes rows with no catalog match; unfiltered totals keep every result row.",
  actions: "Scale = qualifying segment with the best positive per-1k that was profitable in every month it reached 10k. Pause = qualifying segment with the worst negative per-1k (loss-making in every qualifying month when possible). Gather evidence = promising segments that are below 10k or only qualify when months are pooled.",
};

/* ----------------------------- Scenario & test design ----------------------------- */

const num = (v: unknown, d = 0) => {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v; // models sometimes quote numbers
  return typeof n === "number" && Number.isFinite(n) ? n : d;
};
// schema bounds are only hints to the model (see loosen() in the chat route), so every bound is enforced here
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
const nearest = (n: number, opts: number[]) => opts.reduce((a, b) => (Math.abs(b - n) < Math.abs(a - n) ? b : a));
const r2 = (n: number) => Math.round(n * 100) / 100;
const per1k = (pl: number, mailed: number) => (mailed ? r2((pl / mailed) * 1000) : null);

function simulate(ds: Dataset, filters: Filters, rows: Row[], input: Record<string, unknown>) {
  const SIM_DIMS: Dimension[] = ["segment", "list_source", "brand", "category", "month"];
  let dim = String(input.group_by ?? "segment") as Dimension;
  if (!SIM_DIMS.includes(dim)) throw new InputError("group_by must be segment, list_source, brand, category or month");
  // If the change labels don't belong to group_by (e.g. "Coops" with group_by segment), switch to the dimension that
  // contains all of them - saves the model a failed round trip and avoids a silent "label not found".
  const labels = (Array.isArray(input.changes) ? input.changes : []).map((c) => String((c as Record<string, unknown>)?.label ?? "").trim().toLowerCase()).filter(Boolean);
  let switched: string | null = null;
  if (labels.length) {
    const has = (d: Dimension) => { const set = new Set(rows.map((r) => DIMENSIONS[d](r).toLowerCase())); return labels.every((l) => set.has(l)); };
    if (!has(dim)) {
      const alt = SIM_DIMS.find((d) => d !== dim && has(d));
      if (alt) { switched = `group_by switched from ${dim} to ${alt}: the changed labels are ${alt} values.`; dim = alt; }
    }
  }
  const cMail = num(input.extra_cost_per_1k_mailed), cOrder = num(input.extra_cost_per_order), cPct = clamp(num(input.extra_cost_pct_of_sales), 0, 100) / 100;
  const groups = groupBy(rows, [dim]);
  const changes = new Map<string, number>();
  const unknown: string[] = [];
  for (const c of Array.isArray(input.changes) ? input.changes : []) {
    const label = String((c as Record<string, unknown>)?.label ?? "").trim();
    const pct = num((c as Record<string, unknown>)?.volume_change_pct, NaN);
    if (!label || !Number.isFinite(pct)) throw new InputError("each change needs label and volume_change_pct");
    const g = groups.find((x) => x.label.toLowerCase() === label.toLowerCase());
    if (!g) unknown.push(label);
    else changes.set(g.label, clamp(pct, -100, 500));
  }
  if (!changes.size && !cMail && !cOrder && !cPct) throw new InputError("give at least one change or one extra cost assumption");

  const cost = (g: { mailed: number; gross_orders: number; net_sales: number }) =>
    (g.mailed / 1000) * cMail + g.gross_orders * cOrder + g.net_sales * cPct;
  const per = groups.map((g) => {
    const f = 1 + (changes.get(g.label) ?? 0) / 100;
    const scen = { mailed: Math.round(g.mailed * f), gross_orders: g.gross_orders * f, net_sales: g.net_sales * f };
    const pl = g.net_pl * f - cost(scen);
    // extra cost per 1k mailed this group can absorb before its Net P/L hits zero (other assumptions applied)
    const otherCost = g.gross_orders * cOrder + g.net_sales * cPct;
    const breakEven = g.mailed ? r2(((g.net_pl - otherCost) / g.mailed) * 1000) : null;
    return {
      group: g.label,
      volume_change_pct: changes.get(g.label) ?? 0,
      baseline_mailed: g.mailed,
      scenario_mailed: scen.mailed,
      baseline_net_pl: r2(g.net_pl),
      scenario_net_pl: r2(pl),
      delta_net_pl: r2(pl - g.net_pl),
      baseline_per_1k: g.net_pl_per_1k === null ? null : r2(g.net_pl_per_1k),
      scenario_per_1k: per1k(pl, scen.mailed),
      breakeven_extra_cost_per_1k: breakEven,
    };
  });
  const tot = (k: "baseline_mailed" | "scenario_mailed" | "baseline_net_pl" | "scenario_net_pl") => per.reduce((a, x) => a + x[k], 0);
  const base = { mailed: tot("baseline_mailed"), net_pl: r2(tot("baseline_net_pl")) };
  const scen = { mailed: tot("scenario_mailed"), net_pl: r2(tot("scenario_net_pl")) };
  const shown = per
    .filter((x) => x.volume_change_pct !== 0 || cMail || cOrder || cPct)
    .sort((a, b) => Math.abs(b.delta_net_pl) - Math.abs(a.delta_net_pl))
    .slice(0, 25);
  return {
    meta: meta(ds, filters, rows),
    assumptions: {
      group_by: dim,
      volume_changes: Object.fromEntries(changes),
      extra_cost_per_1k_mailed: cMail || undefined,
      extra_cost_per_order: cOrder || undefined,
      extra_cost_pct_of_sales: cPct ? cPct * 100 : undefined,
      model: "Linear: a group's per-piece net P/L, orders and sales stay at their observed rates when volume changes. Diminishing returns, list capacity and fixed costs are NOT modelled. reported net_pl is taken as already net of existing costs; extra costs are added on top.",
    },
    baseline: { ...base, per_1k: per1k(base.net_pl, base.mailed) },
    scenario: { ...scen, per_1k: per1k(scen.net_pl, scen.mailed) },
    delta: { mailed: scen.mailed - base.mailed, net_pl: r2(scen.net_pl - base.net_pl) },
    groups: shown,
    flips_to_loss: per.filter((x) => x.baseline_net_pl > 0 && x.scenario_net_pl < 0).map((x) => x.group),
    flips_to_profit: per.filter((x) => x.baseline_net_pl < 0 && x.scenario_net_pl > 0).map((x) => x.group),
    coverage: [
      ...coverage(ds, filters, rows),
      ...(switched ? [switched] : []),
      ...(unknown.length ? [`Unknown ${dim} label(s) ignored: ${unknown.join(", ")} - NOT applied; say so rather than concluding the label is absent from the data.`] : []),
      ...per.filter((x) => x.volume_change_pct > 0 && x.baseline_mailed < SEGMENT_MIN_MAILED).map((x) => `${x.group} is scaled from only ${x.baseline_mailed} mailed - its rate is directional.`),
    ],
  };
}

const Z: Record<string, number> = { "0.9": 1.645, "0.95": 1.96, "0.99": 2.576, "p0.8": 0.8416, "p0.9": 1.2816 };

function designTest(ds: Dataset, filters: Filters, rows: Row[], input: Record<string, unknown>) {
  const s = summarize(rows);
  if (!s.mailed) throw new InputError("no mailed volume under these filters");
  const lift = clamp(num(input.min_detectable_lift_pct, 15), 1, 200) / 100;
  const frac = (v: number) => (v > 1 ? v / 100 : v); // 95 -> 0.95
  const conf = nearest(frac(num(input.confidence, 0.95)), [0.9, 0.95, 0.99]), pw = nearest(frac(num(input.power, 0.8)), [0.8, 0.9]);
  const share = clamp(num(input.holdout_share_pct, 50), 5, 50) / 100;
  const p1 = s.gross_orders / s.mailed;
  const p2 = p1 * (1 + lift);
  if (p1 <= 0) throw new InputError("no orders in this population - response rate is zero, so a test cannot be sized");
  const za = Z[String(conf)] ?? 1.96, zb = Z[`p${pw}`] ?? 0.8416;
  // unequal allocation: n_test = share * N, n_ctrl = (1-share) * N
  const varSum = p1 * (1 - p1) / (1 - share) + p2 * (1 - p2) / share;
  const total = Math.ceil(((za + zb) ** 2 * varSum) / (p2 - p1) ** 2);
  const months = [...new Set(rows.map((r) => r.month))].length || 1;
  const perMonth = s.mailed / months;
  return {
    meta: meta(ds, filters, rows),
    observed: { mailed: s.mailed, gross_orders: s.gross_orders, response_rate_pct: r2(p1 * 100), orders_per_1k: s.orders_per_1k, net_pl_per_1k: s.net_pl_per_1k, months_of_data: months },
    design: {
      detect_relative_lift_pct: lift * 100,
      target_response_rate_pct: r2(p2 * 100),
      confidence: conf,
      power: pw,
      test_arm_share_pct: share * 100,
      total_pieces_needed: total,
      test_arm_pieces: Math.ceil(total * share),
      control_arm_pieces: Math.ceil(total * (1 - share)),
      months_of_current_volume: r2(total / perMonth),
    },
    method: "Two-proportion z-test on response rate (gross orders per piece), normal approximation. Net P/L per piece is not tested directly because record-level variance is not available.",
    coverage: coverage(ds, filters, rows),
  };
}
