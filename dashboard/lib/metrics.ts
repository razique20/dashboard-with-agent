// Metric definitions + read-only query layer.
// The dashboard and the (Part 2) assistant both call ONLY these functions,
// so every number is defined once.
import type { Row } from "./data";

export const SEGMENT_MIN_MAILED = 10_000;

/* ----------------------------- Filters ----------------------------- */

export interface Filters {
  months?: string[]; // YYYY-MM, month of mail_date
  brands?: string[]; // catalog brand (case-insensitive)
  categories?: string[]; // catalog category (case-insensitive)
  listSources?: string[]; // EXACT list_source label (e.g. "External")
  segments?: string[]; // trimmed segment label (exact)
  campaignGroups?: string[];
  mailingCodes?: string[];
  sourceCodes?: string[];
  offerCodes?: string[];
  productFamilies?: string[];
}

export const FILTER_KEYS = [
  "months", "brands", "categories", "listSources", "segments",
  "campaignGroups", "mailingCodes", "sourceCodes", "offerCodes", "productFamilies",
] as const satisfies readonly (keyof Filters)[];

const lc = (s: string) => s.toLowerCase();

export function applyFilters(rows: Row[], f: Filters): Row[] {
  const set = (a?: string[], fn: (s: string) => string = (s) => s) =>
    a && a.length ? new Set(a.map(fn)) : null;
  const months = set(f.months);
  const brands = set(f.brands, lc);
  const cats = set(f.categories, lc);
  const ls = set(f.listSources);
  const segs = set(f.segments);
  const cg = set(f.campaignGroups);
  const mc = set(f.mailingCodes);
  const sc = set(f.sourceCodes);
  const oc = set(f.offerCodes, (s) => s.toUpperCase());
  const pf = set(f.productFamilies, lc);
  return rows.filter(
    (r) =>
      (!months || months.has(r.month)) &&
      (!brands || (r.brand !== null && brands.has(lc(r.brand)))) &&
      (!cats || (r.category !== null && cats.has(lc(r.category)))) &&
      (!ls || ls.has(r.list_source)) &&
      (!segs || (r.segment !== null && segs.has(r.segment))) &&
      (!cg || cg.has(r.campaign_group)) &&
      (!mc || mc.has(r.mailing_code)) &&
      (!sc || sc.has(r.source_code)) &&
      (!oc || oc.has(r.offer_code.toUpperCase())) &&
      (!pf || (r.product_family !== null && pf.has(lc(r.product_family)))),
  );
}

export function describeFilters(f: Filters): string {
  const parts = FILTER_KEYS.filter((k) => f[k]?.length).map((k) => `${k}=${f[k]!.join("|")}`);
  return parts.length ? parts.join("; ") : "none (all rows)";
}

/* ----------------------------- Summary ----------------------------- */

export interface Summary {
  records: number;
  mailed: number;
  net_pl: number; // actual reported net P/L (source units)
  net_pl_per_1k: number | null; // net_pl / mailed * 1000
  gross_orders: number;
  net_orders: number;
  refund_orders: number;
  orders_per_1k: number | null; // gross_orders / mailed * 1000 (response rate)
  net_sales: number;
  net_sales_per_1k: number | null;
  refund_rate: number | null; // refund_orders / gross_orders
  avg_net_order_value: number | null; // net_sales / net_orders
  channels: { mail: number; phone: number; web: number; unknown: number; total: number };
  response_coverage: number; // share of records with a response row
  catalog_matched_mailed_share: number; // share of mailed with a catalog match
  positive_records: number;
}

const r2 = (n: number) => Math.round(n * 100) / 100;
const per1k = (v: number, mailed: number) => (mailed > 0 ? r2((v / mailed) * 1000) : null);

export function summarize(rows: Row[]): Summary {
  let mailed = 0, net_pl = 0, go = 0, no = 0, ro = 0, ns = 0, m = 0, p = 0, w = 0, u = 0, resp = 0, matched = 0, pos = 0;
  for (const r of rows) {
    mailed += r.mailed; net_pl += r.net_pl;
    go += r.gross_orders; no += r.net_orders; ro += r.refund_orders; ns += r.net_sales;
    m += r.mail_orders; p += r.phone_orders; w += r.web_orders; u += r.unknown_orders;
    if (r.has_response) resp++;
    if (r.catalog_status === "matched") matched += r.mailed;
    if (r.net_pl > 0) pos++;
  }
  return {
    records: rows.length,
    mailed,
    net_pl: r2(net_pl),
    net_pl_per_1k: per1k(net_pl, mailed),
    gross_orders: go,
    net_orders: no,
    refund_orders: ro,
    orders_per_1k: per1k(go, mailed),
    net_sales: r2(ns),
    net_sales_per_1k: per1k(ns, mailed),
    refund_rate: go > 0 ? Math.round((ro / go) * 10000) / 10000 : null,
    avg_net_order_value: no > 0 ? r2(ns / no) : null,
    channels: { mail: m, phone: p, web: w, unknown: u, total: m + p + w + u },
    response_coverage: rows.length ? resp / rows.length : 0,
    catalog_matched_mailed_share: mailed ? matched / mailed : 0,
    positive_records: pos,
  };
}

/* ----------------------------- Group-by ----------------------------- */

export const DIMENSIONS = {
  month: (r: Row) => r.month,
  segment: (r: Row) => r.segment ?? "(blank segment)",
  list_source: (r: Row) => r.list_source,
  brand: (r: Row) => r.brand ?? (r.catalog_status === "ambiguous" ? "(ambiguous catalog key)" : "(no catalog match)"),
  category: (r: Row) => r.category ?? (r.catalog_status === "ambiguous" ? "(ambiguous catalog key)" : "(no catalog match)"),
  product_family: (r: Row) => r.product_family ?? "(no catalog match)",
  campaign_group: (r: Row) => r.campaign_group,
  mailing_code: (r: Row) => r.mailing_code,
  source_code: (r: Row) => r.source_code,
  offer_code: (r: Row) => r.offer_code,
} as const;
export type Dimension = keyof typeof DIMENSIONS;

export interface GroupRow extends Summary {
  key: Record<string, string>;
  label: string;
}

export function groupBy(rows: Row[], dims: Dimension[]): GroupRow[] {
  const buckets = new Map<string, { key: Record<string, string>; rows: Row[] }>();
  for (const r of rows) {
    const key: Record<string, string> = {};
    for (const d of dims) key[d] = DIMENSIONS[d](r);
    const k = JSON.stringify(key);
    const b = buckets.get(k) ?? { key, rows: [] };
    b.rows.push(r);
    buckets.set(k, b);
  }
  return [...buckets.values()].map((b) => ({
    key: b.key,
    label: dims.map((d) => b.key[d]).join(" · "),
    ...summarize(b.rows),
  }));
}

/* ----------------------------- Segment ranking ----------------------------- */

export interface SegmentRanking {
  threshold: number;
  qualifying: GroupRow[]; // named segments with mailed >= threshold, sorted by net_pl_per_1k desc
  belowThreshold: { segments: number; mailed: number; net_pl: number };
  blankSegment: { records: number; mailed: number; net_pl: number };
  totalMailed: number;
  qualifyingMailedShare: number;
}

/** Named segments (trimmed label, non-blank) with >= threshold mailed AFTER the given rows were filtered. */
export function segmentRanking(rows: Row[], threshold = SEGMENT_MIN_MAILED): SegmentRanking {
  const named = rows.filter((r) => r.segment !== null);
  const blank = rows.filter((r) => r.segment === null);
  const groups = groupBy(named, ["segment"]);
  const qualifying = groups.filter((g) => g.mailed >= threshold)
    .sort((a, b) => (b.net_pl_per_1k ?? 0) - (a.net_pl_per_1k ?? 0));
  const below = groups.filter((g) => g.mailed < threshold);
  const totalMailed = rows.reduce((s, r) => s + r.mailed, 0);
  const qm = qualifying.reduce((s, g) => s + g.mailed, 0);
  return {
    threshold,
    qualifying,
    belowThreshold: {
      segments: below.length,
      mailed: below.reduce((s, g) => s + g.mailed, 0),
      net_pl: r2(below.reduce((s, g) => s + g.net_pl, 0)),
    },
    blankSegment: {
      records: blank.length,
      mailed: blank.reduce((s, r) => s + r.mailed, 0),
      net_pl: r2(blank.reduce((s, r) => s + r.net_pl, 0)),
    },
    totalMailed,
    qualifyingMailedShare: totalMailed ? qm / totalMailed : 0,
  };
}

/* ----------------------------- Month comparison ----------------------------- */

export interface SegmentDelta {
  segment: string;
  a: { mailed: number; net_pl: number; net_pl_per_1k: number | null };
  b: { mailed: number; net_pl: number; net_pl_per_1k: number | null };
  delta_per_1k: number | null;
}

export interface MonthComparison {
  monthA: string;
  monthB: string;
  a: Summary;
  b: Summary;
  segmentsA: SegmentRanking;
  segmentsB: SegmentRanking;
  segmentDeltas: SegmentDelta[]; // segments qualifying in BOTH months (threshold applied separately)
  listSourceA: GroupRow[];
  listSourceB: GroupRow[];
}

export function compareMonths(rows: Row[], filters: Filters, monthA: string, monthB: string): MonthComparison {
  const base = applyFilters(rows, { ...filters, months: undefined });
  const ra = base.filter((r) => r.month === monthA);
  const rb = base.filter((r) => r.month === monthB);
  const segmentsA = segmentRanking(ra);
  const segmentsB = segmentRanking(rb);
  const bMap = new Map(segmentsB.qualifying.map((g) => [g.key.segment, g]));
  const segmentDeltas = segmentsA.qualifying
    .filter((g) => bMap.has(g.key.segment))
    .map((ga) => {
      const gb = bMap.get(ga.key.segment)!;
      return {
        segment: ga.key.segment,
        a: { mailed: ga.mailed, net_pl: ga.net_pl, net_pl_per_1k: ga.net_pl_per_1k },
        b: { mailed: gb.mailed, net_pl: gb.net_pl, net_pl_per_1k: gb.net_pl_per_1k },
        delta_per_1k: ga.net_pl_per_1k !== null && gb.net_pl_per_1k !== null ? r2(gb.net_pl_per_1k - ga.net_pl_per_1k) : null,
      };
    })
    .sort((x, y) => (x.delta_per_1k ?? 0) - (y.delta_per_1k ?? 0));
  const byLs = (rs: Row[]) => groupBy(rs, ["list_source"]).sort((x, y) => y.mailed - x.mailed);
  return {
    monthA, monthB,
    a: summarize(ra), b: summarize(rb),
    segmentsA, segmentsB, segmentDeltas,
    listSourceA: byLs(ra), listSourceB: byLs(rb),
  };
}

/* ----------------------------- Recommended actions ----------------------------- */

export interface Action {
  kind: "scale" | "pause" | "evidence";
  title: string;
  segment: string;
  mailed: number;
  net_pl: number;
  net_pl_per_1k: number | null;
  orders_per_1k: number | null;
  monthsQualifying: number;
  monthsPositive: number;
  monthly: { month: string; mailed: number; net_pl_per_1k: number | null }[];
  rationale: string;
  caveat: string;
}

export interface Actions {
  scale: Action | null;
  pause: Action | null;
  evidence: Action[];
  basis: string;
}

const fmtInt = (n: number) => Math.round(n).toLocaleString("en-US");
const fmtRate = (n: number | null) => (n === null ? "n/a" : `${n >= 0 ? "+" : ""}${n.toFixed(2)}`);

function monthlyFor(rows: Row[], segment: string) {
  const segRows = rows.filter((r) => r.segment === segment);
  return groupBy(segRows, ["month"])
    .sort((a, b) => a.key.month.localeCompare(b.key.month))
    .map((g) => ({ month: g.key.month, mailed: g.mailed, net_pl_per_1k: g.net_pl_per_1k }));
}

/**
 * Actions are derived from the CURRENT filtered view:
 *  - scale: qualifying segment (>= 10k mailed) with the highest positive Net P/L per 1k
 *  - pause: qualifying segment with the lowest negative Net P/L per 1k
 *  - evidence: named segments under 10k mailed with positive Net P/L per 1k (promising but thin)
 * Consistency is checked per month (threshold applied separately in each month).
 */
export function recommendActions(rows: Row[], basis: string): Actions {
  const ranking = segmentRanking(rows);
  const mk = (g: GroupRow, kind: Action["kind"]): Action => {
    const seg = g.key.segment;
    const monthly = monthlyFor(rows, seg);
    const qualMonths = monthly.filter((m) => m.mailed >= SEGMENT_MIN_MAILED);
    const monthsPositive = qualMonths.filter((m) => (m.net_pl_per_1k ?? 0) > 0).length;
    const consistency = `${monthsPositive}/${qualMonths.length} months with ≥${fmtInt(SEGMENT_MIN_MAILED)} mailed were profitable`;
    const base = {
      kind, segment: seg, mailed: g.mailed, net_pl: g.net_pl, net_pl_per_1k: g.net_pl_per_1k,
      orders_per_1k: g.orders_per_1k, monthsQualifying: qualMonths.length, monthsPositive, monthly,
    };
    if (kind === "scale")
      return {
        ...base,
        title: `Scale "${seg}"`,
        rationale: `${fmtRate(g.net_pl_per_1k)} Net P/L per 1,000 on ${fmtInt(g.mailed)} mailed (Net P/L ${fmtInt(g.net_pl)}); ${consistency}.`,
        caveat: qualMonths.length < 2
          ? "Only one month reaches 10k mailed - test a controlled volume increase before a full roll-out."
          : "Scale in steps and watch whether the per-1k rate holds as volume grows.",
      };
    if (kind === "pause")
      return {
        ...base,
        title: `Pause "${seg}"`,
        rationale: `${fmtRate(g.net_pl_per_1k)} Net P/L per 1,000 on ${fmtInt(g.mailed)} mailed (Net P/L ${fmtInt(g.net_pl)}); ${consistency}.`,
        caveat: "Check whether losses come from specific offers or list sources before cutting the whole segment.",
      };
    return {
      ...base,
      title: `Gather evidence on "${seg}"`,
      rationale: `${fmtRate(g.net_pl_per_1k)} Net P/L per 1,000 but only ${fmtInt(g.mailed)} mailed (below the ${fmtInt(SEGMENT_MIN_MAILED)} threshold).`,
      caveat: "Promising but thin - run a larger test cell before ranking it.",
    };
  };
  // Consistency gate: look at each month separately (threshold applied per month).
  const monthStats = (seg: string) => {
    const q = monthlyFor(rows, seg).filter((m) => m.mailed >= SEGMENT_MIN_MAILED);
    return { n: q.length, pos: q.filter((m) => (m.net_pl_per_1k ?? 0) > 0).length };
  };
  const pos = ranking.qualifying.filter((g) => (g.net_pl_per_1k ?? 0) > 0);
  const neg = ranking.qualifying.filter((g) => (g.net_pl_per_1k ?? 0) < 0).reverse(); // worst first
  const multiMonth = new Set(rows.map((r) => r.month)).size > 1;
  // scale: profitable in every qualifying month; prefer >=2 qualifying months when the view spans several months
  const scaleTiers = [
    (g: GroupRow) => { const s = monthStats(g.key.segment); return s.n >= (multiMonth ? 2 : 1) && s.pos === s.n; },
    (g: GroupRow) => { const s = monthStats(g.key.segment); return s.n >= 1 && s.pos === s.n; },
    () => true,
  ];
  const scaleG = scaleTiers.map((t) => pos.find(t)).find(Boolean) ?? null;
  // pause: loss-making in every month where it reached the threshold
  const pauseG =
    neg.find((g) => { const s = monthStats(g.key.segment); return s.n >= 1 && s.pos === 0; }) ?? neg[0] ?? null;

  // evidence: high-rate segments we can't yet trust - below threshold, or above it only when months are pooled
  const named = groupBy(rows.filter((r) => r.segment !== null), ["segment"]);
  const thin = pos.filter((g) => g !== scaleG && monthStats(g.key.segment).n === 0 && multiMonth);
  const below = named.filter((g) => g.mailed < SEGMENT_MIN_MAILED && g.mailed >= 2_000 && (g.net_pl_per_1k ?? 0) > 0);
  const evidence = [...thin, ...below]
    .filter((g) => (g.net_pl_per_1k ?? 0) > (scaleG?.net_pl_per_1k ?? 0))
    .sort((a, b) => (b.net_pl_per_1k ?? 0) - (a.net_pl_per_1k ?? 0))
    .slice(0, 3)
    .map((g) => {
      const a = mk(g, "evidence");
      if (g.mailed >= SEGMENT_MIN_MAILED)
        a.rationale = `${fmtRate(g.net_pl_per_1k)} Net P/L per 1,000 on ${fmtInt(g.mailed)} mailed, but no single month reaches ${fmtInt(SEGMENT_MIN_MAILED)} mailed.`;
      return a;
    });
  return {
    scale: scaleG ? mk(scaleG, "scale") : null,
    pause: pauseG ? mk(pauseG, "pause") : null,
    evidence,
    basis,
  };
}

/* ----------------------------- Dashboard payload ----------------------------- */

export interface DashboardData {
  filters: Filters;
  filterText: string;
  period: string;
  totals: Summary; // filtered view
  unfilteredTotals: Summary; // every result row, incl. no catalog match
  excludedByCatalogFilter: { records: number; mailed: number } | null;
  monthly: GroupRow[];
  segments: SegmentRanking;
  listSources: GroupRow[];
  brands: GroupRow[];
  actions: Actions;
  comparison: MonthComparison | null;
  options: { months: string[]; brands: string[]; categories: string[]; listSources: string[] };
}

export function buildDashboard(all: Row[], filters: Filters, compare?: { a: string; b: string }): DashboardData {
  const rows = applyFilters(all, filters);
  const months = [...new Set(all.map((r) => r.month))].sort();
  const period = filters.months?.length ? filters.months.join(", ") : `${months[0]} to ${months[months.length - 1]}`;
  const catFilter = !!(filters.brands?.length || filters.categories?.length);
  const noCat = applyFilters(all, { ...filters, brands: undefined, categories: undefined })
    .filter((r) => r.catalog_status !== "matched");
  return {
    filters,
    filterText: describeFilters(filters),
    period,
    totals: summarize(rows),
    unfilteredTotals: summarize(all),
    excludedByCatalogFilter: catFilter ? { records: noCat.length, mailed: noCat.reduce((s, r) => s + r.mailed, 0) } : null,
    monthly: groupBy(applyFilters(all, { ...filters, months: undefined }), ["month"]).sort((a, b) => a.key.month.localeCompare(b.key.month)),
    segments: segmentRanking(rows),
    listSources: groupBy(rows, ["list_source"]).sort((a, b) => b.mailed - a.mailed),
    brands: groupBy(rows, ["brand"]).sort((a, b) => b.mailed - a.mailed),
    actions: recommendActions(rows, `${period}; filters: ${describeFilters({ ...filters, months: undefined })}`),
    comparison: compare && compare.a && compare.b ? compareMonths(all, filters, compare.a, compare.b) : null,
    options: {
      months,
      brands: [...new Set(all.map((r) => r.brand).filter((x): x is string => !!x))].sort(),
      categories: [...new Set(all.map((r) => r.category).filter((x): x is string => !!x))].sort(),
      listSources: [...new Set(all.map((r) => r.list_source))].sort(),
    },
  };
}

/* ----------------------------- URL <-> Filters ----------------------------- */

export function filtersFromParams(sp: Record<string, string | string[] | undefined> | URLSearchParams): Filters {
  const get = (k: string): string[] | undefined => {
    const v = sp instanceof URLSearchParams ? sp.getAll(k) : sp[k];
    // repeated params (?brands=A&brands=B); no comma-splitting because labels may contain commas
    const arr = (Array.isArray(v) ? v : v ? [v] : []).map((x) => x.trim()).filter(Boolean);
    return arr.length ? arr : undefined;
  };
  const f: Filters = {};
  for (const k of FILTER_KEYS) {
    const v = get(k);
    if (v) f[k] = v;
  }
  return f;
}
