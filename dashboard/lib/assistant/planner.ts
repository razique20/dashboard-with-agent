// Single-call planner: decides which read-only tools to run for a question WITHOUT asking the model, so each
// question costs exactly one Groq call (the model only writes the answer from the results).
// It reads labels straight from the data (list sources, brands, categories, segments, months), carries filters
// forward from the previous question, and turns what-if wording ("pause Coops and move its volume to Internal",
// "add 30 per 1,000 in postage") into simulate_scenario inputs.
import "server-only";
import { getDataset } from "../data";
import { applyFilters, groupBy, SEGMENT_MIN_MAILED, type Dimension, type Filters } from "../metrics";

export interface PlannedCall { name: string; input: Record<string, unknown> }
export interface Plan { calls: PlannedCall[]; filters: Filters; notes: string[] }

type LabelKey = "listSources" | "brands" | "categories" | "segments";
const KEY_DIM: Record<LabelKey, Dimension> = { listSources: "list_source", brands: "brand", categories: "category", segments: "segment" };

interface Label { key: LabelKey; value: string; re: RegExp; len: number }

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const wordRe = (s: string) => new RegExp(`(^|[^a-z0-9])${esc(s.toLowerCase())}(?=[^a-z0-9]|$)`, "i");

let cache: { stamp: string; labels: Label[]; months: string[] } | null = null;

/** All filterable labels in the data, longest first (so "Health Spark" wins over "HEALTH"). */
function vocabulary() {
  const ds = getDataset();
  if (cache?.stamp === ds.loadedAt) return cache;
  const uniq = (f: (r: (typeof ds.rows)[number]) => string | null) => [...new Set(ds.rows.map(f).filter((x): x is string => !!x))];
  const labels: Label[] = [];
  const add = (key: LabelKey, values: string[]) => {
    for (const v of values) {
      labels.push({ key, value: v, re: wordRe(v), len: v.length });
      // "coop" for "Coops", "external lists" already matches "External"
      if (key === "listSources" && /s$/i.test(v) && v.length > 4 && !/^multis$/i.test(v)) labels.push({ key, value: v, re: wordRe(v.slice(0, -1)), len: v.length - 1 });
    }
  };
  add("segments", uniq((r) => r.segment));
  add("brands", uniq((r) => r.brand));
  add("categories", uniq((r) => r.category));
  add("listSources", uniq((r) => r.list_source));
  labels.sort((a, b) => b.len - a.len);
  cache = { stamp: ds.loadedAt, labels, months: uniq((r) => r.month).sort() };
  return cache;
}

const MONTH_NAMES = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

/** Month mentions -> YYYY-MM values present in the data ("May" only when it clearly means the month). */
function findMonths(q: string, dataMonths: string[]): string[] {
  const out = new Set<string>();
  for (const m of q.match(/\b20\d\d-(0[1-9]|1[0-2])\b/g) ?? []) out.add(m);
  MONTH_NAMES.forEach((name, i) => {
    const mm = String(i + 1).padStart(2, "0");
    const re = name === "may"
      ? /\b(in|of|for|during|vs|versus|and|to|from)\s+may\b|\bmay\s+(20\d\d|vs|versus|and|to)\b|\b(april|june)\s*[-–]\s*may\b|\bmay\s*[-–]\s*(june|april)\b/i
      : new RegExp(`\\b(${name}|${name.slice(0, 3)})\\b`, "i");
    if (re.test(q)) for (const dm of dataMonths) if (dm.endsWith(`-${mm}`)) out.add(dm);
  });
  if (/\b(last|latest|most recent) month\b/i.test(q) && dataMonths.length) out.add(dataMonths[dataMonths.length - 1]);
  return [...out].sort();
}

/** Labels mentioned in the question, with where they appear; matched text is masked so labels don't nest. */
function findLabels(q: string, labels: Label[]) {
  let text = q.toLowerCase();
  const found: { key: LabelKey; value: string; at: number; end: number }[] = [];
  for (const l of labels) {
    const m = l.re.exec(text);
    if (!m) continue;
    const at = m.index + m[1].length, end = at + l.len;
    if (found.some((f) => f.key === l.key && f.value === l.value)) continue;
    found.push({ key: l.key, value: l.value, at, end });
    text = text.slice(0, at) + " ".repeat(end - at) + text.slice(end);
  }
  return found.sort((a, b) => a.at - b.at);
}

const pctNear = (s: string) => { const m = s.match(/([+-]?\d+(?:\.\d+)?)\s*%/); return m ? Number(m[1]) : null; };

/** What-if: volume change for one target from the words around it. */
function changeFor(q: string, at: number, end: number): number | null {
  const before = q.slice(Math.max(0, at - 45), at).toLowerCase(), after = q.slice(end, end + 30).toLowerCase();
  const pct = pctNear(after) ?? pctNear(before);
  if (/(pause|stop|drop|kill|remove|turn off|cut out|switch off|stop mailing)\W+(\w+\W+){0,3}$/.test(before)) return -100;
  if (/double\W+(\w+\W+){0,2}$/.test(before)) return 100;
  if (/triple\W+(\w+\W+){0,2}$/.test(before)) return 200;
  if (/(halve|half)\W+(\w+\W+){0,2}$/.test(before)) return -50;
  if (/(scale|increase|grow|boost|expand|raise)( up)?\W+(\w+\W+){0,3}$/.test(before)) return pct !== null ? Math.abs(pct) : 50;
  if (/cut\W+(\w+\W+){0,3}$/.test(before)) return pct !== null ? -Math.abs(pct) : -100; // "cut it" = stop mailing it
  if (/(reduce|decrease|lower|trim|shrink)\W+(\w+\W+){0,3}$/.test(before)) return pct !== null ? -Math.abs(pct) : -50;
  return null;
}

const COST = {
  per1k: /(\d+(?:\.\d+)?)\s*(?:per|\/|a|every)\s*(?:1,?000|thousand|1k|m\b)/i,
  perOrder: /(\d+(?:\.\d+)?)\s*(?:per|\/|a|each|every)\s*order/i,
  pctSales: /(\d+(?:\.\d+)?)\s*%\s*(?:of\s*)?(?:net\s*|gross\s*)?(?:sales|revenue)/i,
  words: /postage|print|fulfil|cost|price|margin|break.?even|absorb|stress/i,
};

const INTENT = {
  versions: /what (has )?changed|changes? (in|to) the data|refresh|new data|data version|since the last|what'?s different|replacement workbook|updated (data|workbook)/i,
  quality: /quality|unmatched|missing|coverage|duplicate|reconcil|data issue|trust (the|this) data|clean|catalog match/i,
  whatIf: /what if|what-if|\bif we\b|would happen|happens if|impact of|effect of|scenario|reallocat|move (its|their|the)? ?volume|shift (its|their|the)? ?volume|break.?even|stress|absorb|flip/i,
  test: /\btest\b|holdout|a\/b|\bprove\b|real or|is (it|this|that) real|luck|significan|confiden|sample size|how (big|long|many pieces)|detect (a )?\d|\d+\s*% lift/i,
  compare: /\bvs\.?\b|versus|compare[ds]?\b.*month|month.over.month|trend|over time|what moved|month to month|between (the )?months/i,
  rank: /\brank|best|worst|top\b|bottom|winners?|losers?|segments?\b/i,
  actions: /should we|what should|recommend|action|first|priorit|next step|what to do|deserves attention|scale|pause/i,
};

const DIM_WORDS: [RegExp, Dimension][] = [
  [/list.?sources?|by source|per source|each source|sources\b/i, "list_source"],
  [/\bbrands?\b/i, "brand"],
  [/\bcategor(y|ies)\b/i, "category"],
  [/\bmonths?\b|monthly|by month|per month/i, "month"],
  [/product famil/i, "product_family"],
  [/campaign group/i, "campaign_group"],
  [/\bby segments?\b|per segment|each segment/i, "segment"],
];

const RESET_ALL = /\b(overall|all data|everything|in total|reset|no filters?|clear (the )?filters?|across all|whole (business|file))\b/i;
const RESET_MONTHS = /\b(all months|whole period|every month|full period|april (to|through|-) august)\b/i;

/** Plan the tool calls for one question. `prev` is the previous question's effective filters (carry-forward). */
export function planQuestion(q: string, prev: Filters, refreshedFrom: string | null): Plan {
  const { labels, months: dataMonths } = vocabulary();
  const notes: string[] = [];
  const found = findLabels(q, labels);
  const months = findMonths(q, dataMonths);

  // --- filters: what the question names, plus what carries forward from the previous question
  const named: Filters = {};
  for (const f of found) (named[f.key] ??= []).push(f.value);
  if (months.length) named.months = months;

  const VERB = /\b(pause|double|halve|scale|cut|reduce|increase|stop|drop|move|shift)\b/i;
  const whatIf = INTENT.whatIf.test(q) || COST.per1k.test(q) || COST.perOrder.test(q) || COST.pctSales.test(q) ||
    (VERB.test(q) && found.some((f) => f.key === "listSources" || f.key === "segments")) ||
    (VERB.test(q) && /loss.?making|unprofitable|losing|in the red/i.test(q));

  // in a what-if, named list sources / segments are what changes - not a filter on the data
  const targets = whatIf ? found.filter((f) => f.key === "listSources" || f.key === "segments") : [];
  const targetKeys = new Set(targets.map((t) => t.key));
  if (whatIf && !targets.length) {
    const t = found.filter((f) => f.key === "brands" || f.key === "categories");
    if (t.length && t.some((f) => changeFor(q, f.at, f.end) !== null)) { targets.push(...t); t.forEach((f) => targetKeys.add(f.key)); }
  }
  for (const k of targetKeys) delete named[k];

  const filters: Filters = {};
  const carried: string[] = [];
  if (!RESET_ALL.test(q)) {
    for (const [k, v] of Object.entries(prev) as [keyof Filters, string[]][]) {
      if (!v?.length || named[k]) continue;
      if (k === "months" && RESET_MONTHS.test(q)) continue;
      if (whatIf && (k === "listSources" || k === "segments")) continue; // the scenario decides these
      filters[k] = v;
      carried.push(`${k} ${v.join(", ")}`);
    }
  } else if (Object.keys(prev).length) notes.push("Filters reset - the question asks about the overall picture.");
  Object.assign(filters, named);
  if (carried.length) notes.push(`Carried forward from the previous question: ${carried.join("; ")}.`);

  const calls: PlannedCall[] = [];
  const push = (name: string, input: Record<string, unknown>) => { if (calls.length < 3) calls.push({ name, input }); };
  const withFilters = (extra: Record<string, unknown> = {}) => (Object.keys(filters).length ? { filters, ...extra } : { ...extra });

  // --- data refresh / versions
  if (refreshedFrom || INTENT.versions.test(q)) {
    push("compare_data_versions", refreshedFrom ? { from_version: refreshedFrom } : {});
    push("get_recommended_actions", withFilters());
  }
  if (INTENT.quality.test(q)) push("get_data_quality", {});

  // --- what-if simulation
  if (whatIf) {
    const sim = simulateInput(q, targets, filters, notes);
    if (sim) push("simulate_scenario", sim);
  }

  // --- test design
  if (INTENT.test.test(q)) {
    const lift = q.match(/(\d+(?:\.\d+)?)\s*%\s*(lift|increase|improv|uplift|better|higher)/i);
    const scope: Filters = { ...filters };
    for (const t of targets) (scope[t.key] ??= []).push(t.value); // "test External" sizes the test on External
    push("design_test", { ...(Object.keys(scope).length ? { filters: scope } : {}), ...(lift ? { min_detectable_lift_pct: Number(lift[1]) } : {}) });
  }

  // --- month comparison
  if (INTENT.compare.test(q) || months.length >= 2) {
    let a: string | undefined, b: string | undefined;
    if (months.length >= 2) [a, b] = [months[months.length - 2], months[months.length - 1]];
    else if (months.length === 1) { const i = dataMonths.indexOf(months[0]); [a, b] = i > 0 ? [dataMonths[i - 1], months[0]] : [months[0], dataMonths[i + 1]]; }
    else [a, b] = dataMonths.slice(-2);
    if (a && b) {
      const rest: Filters = { ...filters };
      delete rest.months; // compare_months ignores the months filter
      push("compare_months", { ...(Object.keys(rest).length ? { filters: rest } : {}), month_a: a, month_b: b });
    }
  }

  // --- ranking, actions, breakdowns
  const dims = DIM_WORDS.filter(([re]) => re.test(q)).map(([, d]) => d)
    .filter((d) => !(d === "month" && calls.some((c) => c.name === "compare_months" || c.name === "design_test")))
    .filter(() => !calls.some((c) => c.name === "simulate_scenario"));
  if (INTENT.rank.test(q) && !dims.length && !whatIf) push("rank_segments", withFilters());
  if (INTENT.actions.test(q) && (!whatIf || /should|recommend/i.test(q)) && !calls.some((c) => c.name === "get_recommended_actions")) push("get_recommended_actions", withFilters());
  if (dims.length) {
    const sort = /best|worst|top|bottom|rank|most profitable|least|loss/i.test(q) ? "net_pl_per_1k" : "mailed";
    push("query_breakdown", withFilters({ group_by: [...new Set(dims)].slice(0, 3), sort, ...(sort === "net_pl_per_1k" ? { min_mailed: 0 } : {}) }));
  }

  // --- nothing specific: totals for the current filters (+ a list-source view when unfiltered)
  if (!calls.length) {
    push("query_summary", withFilters());
    if (!Object.keys(filters).length) push("query_breakdown", { group_by: ["list_source"] }); // unfiltered overview
  } else if (/orders?|channels?|refund/i.test(q) && !calls.some((c) => ["query_breakdown", "query_summary", "simulate_scenario"].includes(c.name))) {
    push("query_summary", withFilters());
  }
  return { calls, filters, notes };
}

/** Turn what-if wording into simulate_scenario input; null if there is nothing concrete to simulate. */
function simulateInput(q: string, targets: ReturnType<typeof findLabels>, filters: Filters, notes: string[]): Record<string, unknown> | null {
  const ds = getDataset();
  const changes: { label: string; volume_change_pct: number }[] = [];
  let dim: Dimension = targets[0] ? KEY_DIM[targets[0].key]
    : /list.?source|sources\b/i.test(q) ? "list_source" : /\bbrands?\b/i.test(q) ? "brand" : /categor/i.test(q) ? "category" : "segment";
  const rows = applyFilters(ds.rows, filters);

  // destinations: "move its volume to Internal", "shift into External"
  const isDest = (t: (typeof targets)[number]) => /\b(to|into|towards|onto)\s+(the\s+)?$/i.test(q.slice(Math.max(0, t.at - 12), t.at));
  const dests = targets.filter(isDest);
  for (const t of targets.filter((x) => !isDest(x))) {
    let pct = changeFor(q, t.at, t.end);
    if (pct === null && targets.length - dests.length === 1) pct = changeFor(q, q.search(/pause|stop|double|halve|scale|increase|reduce|cut/i) + 30, q.length) ?? (/pause|stop/i.test(q) ? -100 : null);
    if (pct !== null) changes.push({ label: t.value, volume_change_pct: pct });
  }

  // "cut every loss-making segment by 50%"
  if (!changes.length && /loss.?making|unprofitable|losing|negative|in the red/i.test(q)) {
    dim = /list.?source/i.test(q) ? "list_source" : /brand/i.test(q) ? "brand" : /categor/i.test(q) ? "category" : "segment";
    const pct = pctNear(q);
    const losers = groupBy(rows.filter((r) => dim !== "segment" || r.segment !== null), [dim])
      .filter((g) => g.net_pl < 0 && (dim !== "segment" || g.mailed >= SEGMENT_MIN_MAILED))
      .sort((a, b) => a.net_pl - b.net_pl).slice(0, 25);
    for (const g of losers) changes.push({ label: g.label, volume_change_pct: /pause|stop|drop/i.test(q) ? -100 : pct !== null ? -Math.abs(pct) : -50 });
    if (losers.length) notes.push(`Loss-making ${dim.replace("_", " ")}s changed: ${losers.length}${dim === "segment" ? ` (named, >=${SEGMENT_MIN_MAILED.toLocaleString("en-US")} mailed)` : ""}.`);
  }

  // destinations absorb the volume that was taken out
  if (dests.length && changes.length) {
    const groups = groupBy(rows, [dim]);
    const mailedOf = (l: string) => groups.find((g) => g.label.toLowerCase() === l.toLowerCase())?.mailed ?? 0;
    const moved = changes.filter((c) => c.volume_change_pct < 0).reduce((a, c) => a + (mailedOf(c.label) * -c.volume_change_pct) / 100, 0);
    for (const d of dests) {
      const base = mailedOf(d.value);
      if (!base || !moved) continue;
      const pct = Math.min(500, Math.round(((moved / dests.length) / base) * 1000) / 10);
      changes.push({ label: d.value, volume_change_pct: pct });
      notes.push(`${d.value} absorbs the moved volume: +${pct}% (${Math.round(moved / dests.length).toLocaleString("en-US")} pieces on a base of ${base.toLocaleString("en-US")}).`);
    }
  }

  const input: Record<string, unknown> = { group_by: dim };
  if (Object.keys(filters).length) input.filters = filters;
  if (changes.length) input.changes = changes;
  const c1k = q.match(COST.per1k), cOrd = q.match(COST.perOrder), cPct = q.match(COST.pctSales);
  if (c1k) input.extra_cost_per_1k_mailed = Number(c1k[1]);
  if (cOrd) input.extra_cost_per_order = Number(cOrd[1]);
  if (cPct) input.extra_cost_pct_of_sales = Number(cPct[1]);
  if (!c1k && !cOrd && !cPct && COST.words.test(q) && /add|rise|increase|higher|goes up|stress|absorb|break.?even/i.test(q)) {
    input.extra_cost_per_1k_mailed = 30;
    notes.push("No cost figure was given - an illustrative 30 per 1,000 mailed was used; quote the break-even cost too.");
  }
  if (!changes.length && !("extra_cost_per_1k_mailed" in input) && !("extra_cost_per_order" in input) && !("extra_cost_pct_of_sales" in input)) {
    notes.push("The question reads like a what-if, but no group or cost to change was recognised - ask the user to name the list source/segment and the change.");
    return null;
  }
  if (changes.length) {
    const shown = changes.slice(0, 6).map((c) => `${c.label} ${c.volume_change_pct > 0 ? "+" : ""}${c.volume_change_pct}%`).join(", ");
    notes.push(`Scenario: ${shown}${changes.length > 6 ? ` and ${changes.length - 6} more` : ""}.`);
  }
  return input;
}

/** Previous question's effective filters, stored in the history as a "[context]" system note. */
export const CONTEXT_PREFIX = "[context] ";
export function lastContext(history: { role: string; content?: unknown }[]): Filters {
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (m.role === "system" && typeof m.content === "string" && m.content.startsWith(CONTEXT_PREFIX)) {
      try { return (JSON.parse(m.content.slice(CONTEXT_PREFIX.length)) as { filters?: Filters }).filters ?? {}; } catch { return {}; }
    }
  }
  return {};
}
