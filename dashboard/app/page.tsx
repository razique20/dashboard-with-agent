import { Suspense } from "react";
import { getDataset, type DataQuality } from "@/lib/data";
import {
  buildDashboard, describeFilters, filtersFromParams, SEGMENT_MIN_MAILED,
  type Action, type DashboardData, type GroupRow, type MonthComparison, type SegmentRanking, type Summary,
} from "@/lib/metrics";
import { fmtDec, fmtInt, fmtMoney, fmtPct, fmtRate, fmtSigned, monthLabel, periodLabel } from "@/lib/format";
import DataStatus from "./components/DataStatus";
import FilterBar from "./components/FilterBar";
import SectionNav from "./components/SectionNav";
import { ChannelMix, TrendCharts } from "./components/Charts";
import MixDonut, { type MixSlice } from "./components/MixDonut";

export default function Page({ searchParams }: PageProps<"/">) {
  return (
    <Suspense fallback={<div className="p-8 text-ink-2">Loading campaign data…</div>}>
      <Dashboard searchParams={searchParams} />
    </Suspense>
  );
}

async function Dashboard({ searchParams }: { searchParams: PageProps<"/">["searchParams"] }) {
  const sp = await searchParams;
  let ds;
  try {
    ds = getDataset();
  } catch (e) {
    return (
      <main className="p-8">
        <h1 className="text-lg font-semibold">Could not load workbooks</h1>
        <p className="mt-2 text-sm text-ink-2">{(e as Error).message}</p>
        <p className="mt-2 text-sm text-ink-2">Set DATA_DIR to the folder holding the three .xlsx files.</p>
      </main>
    );
  }
  const filters = filtersFromParams(sp);
  const months = ds.dq.results.monthRange;
  const one = (k: string) => (typeof sp[k] === "string" ? (sp[k] as string) : undefined);
  const monthB = one("monthB") ?? (filters.months?.length === 1 ? filters.months[0] : months[months.length - 1]);
  const monthA = one("monthA") ?? months[Math.max(0, months.indexOf(monthB) - 1)];
  const d = buildDashboard(ds.rows, filters, { a: monthA, b: monthB });
  const period = periodLabel(filters.months, d.options.months);

  return (
    <>
      <header className="appbar">
        <div className="mx-auto flex max-w-[1560px] flex-wrap items-center justify-between gap-4 px-5 py-3">
          <div className="flex items-center gap-3">
            <div>
              <h1 className="text-xl font-semibold leading-tight">Direct-Mail Decision Dashboard</h1>
              <p className="text-xs opacity-70">Scale · pause · gather evidence — Net P/L per 1,000 mailed</p>
            </div>
          </div>
          <div className="flex items-center gap-2 text-xs">
            <DataStatus records={ds.dq.results.loadedRows} updatedAt={ds.updatedAt} fileUpdatedAt={ds.fileUpdatedAt} checkedAt={ds.checkedAt} />
            <a className="appbar-pill appbar-cta" href="/assistant">
              Ask the assistant →
            </a>
            <a className="appbar-pill hover:opacity-100" href={`/api/metrics?view=dashboard`} target="_blank">
              API ↗
            </a>
          </div>
        </div>
      </header>

      <div className="toolbar">
        <div className="mx-auto max-w-[1560px] space-y-2 px-5 pb-2.5">
          <SectionNav />
          <FilterBar
            options={d.options}
            monthStats={d.monthly.map((m) => ({ month: m.key.month, mailed: m.mailed, net_pl_per_1k: m.net_pl_per_1k }))}
          />
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            <span className="chip"><span className="text-ink-3">Period</span> {period}</span>
            <span className="chip"><span className="text-ink-3">Filters</span> {describeFilters({ ...filters, months: undefined })}</span>
            {d.excludedByCatalogFilter && d.excludedByCatalogFilter.records > 0 && (
              <span className="chip border-transparent bg-warn-wash text-warn-ink">
                Brand/category filter excludes {fmtInt(d.excludedByCatalogFilter.mailed)} mailed ({d.excludedByCatalogFilter.records} rows) with no catalog match
              </span>
            )}
          </div>
        </div>
      </div>

    <main className="mx-auto max-w-[1560px] space-y-4 p-5">
      <Kpis d={d} />

      <section className="grid grid-cols-12 gap-4">
        <div id="actions" className="card col-span-12 p-4 xl:col-span-5">
          <Actions d={d} />
        </div>
        <div id="trend" className="card col-span-12 p-4 xl:col-span-7">
          <SectionTitle title="Month by month" sub="Selected period highlighted · filters applied, all months shown" />
          <TrendCharts
            data={d.monthly.map((m) => ({
              month: m.key.month, mailed: m.mailed, net_pl: m.net_pl, net_pl_per_1k: m.net_pl_per_1k,
              orders_per_1k: m.orders_per_1k,
              selected: !filters.months?.length || filters.months.includes(m.key.month),
            }))}
          />
          <MonthTable rows={d.monthly} />
        </div>
      </section>

      <section className="grid grid-cols-12 gap-4">
        <div id="segments" className="card col-span-12 p-4 xl:col-span-7">
          <SectionTitle
            title={`Segment ranking · named segments ≥ ${fmtInt(SEGMENT_MIN_MAILED)} mailed`}
            sub={`${period} · threshold applied after filters · sorted by Net P/L per 1,000`}
          />
          <SegmentTable ranking={d.segments} maxH="max-h-[460px]" />
        </div>
        <div id="list-sources" className="card col-span-12 space-y-4 p-4 xl:col-span-5">
          <div>
            <SectionTitle title="List source performance" sub={`${period} · exact source labels`} />
            <PerfTable rows={d.listSources} />
          </div>
          <div>
            <SectionTitle
              title="Order channel mix by list source"
              sub="Share of channel-attributed orders · hover for counts"
            />
            <ChannelMix
              data={[{ ...d.totals, label: "All", key: {} } as GroupRow, ...d.listSources].map((g) => ({
                label: g.label, mailed: g.mailed, orders_per_1k: g.orders_per_1k, net_pl_per_1k: g.net_pl_per_1k,
                gross_orders: g.gross_orders, ...g.channels,
              }))}
            />
            <ChannelNotes d={d} />
          </div>
        </div>
      </section>

      {d.comparison && <Comparison c={d.comparison} />}

      <section className="grid grid-cols-12 items-start gap-4">
        <div id="mix" className="card col-span-12 p-4 xl:col-span-6">
          <SectionTitle title="Mix of the current view" sub={`${period} · share by list source or brand · click to filter`} />
          <MixDonut
            data={{
              listSources: toSlices(d.listSources, d.options.listSources),
              brands: toSlices(d.brands, d.options.brands),
            }}
          />
        </div>
        <div id="brands" className="card col-span-12 p-4 xl:col-span-6">
          <SectionTitle title="Catalog brand performance" sub={`${period} · via offer_code join`} />
          <PerfTable rows={d.brands} />
        </div>
        <div id="data-quality" className="card col-span-12 p-4">
          <DataQualityPanel dq={ds.dq} />
        </div>
      </section>
    </main>
    </>
  );
}

/* --------------------------------- pieces --------------------------------- */

const SLOTS = ["var(--s1)", "var(--s2)", "var(--s3)", "var(--s4)", "var(--s5)", "var(--s6)"];
const isUnknown = (label: string) => label.startsWith("(") || label === "No category" || label === "";

/** Colour follows the entity: slot = position in the full (unfiltered) option list, so filters never repaint. */
function toSlices(rows: GroupRow[], options: string[]): MixSlice[] {
  const named = options.filter((o) => !isUnknown(o));
  return rows.map((g) => {
    const slot = named.indexOf(g.label);
    const known = slot >= 0 && slot < SLOTS.length;
    return {
      label: g.label || "(blank)",
      mailed: g.mailed,
      gross_orders: g.gross_orders,
      net_sales: g.net_sales,
      net_pl_per_1k: g.net_pl_per_1k,
      color: known ? SLOTS[slot] : "var(--s-unknown)",
      order: known ? slot : 100,
      filterable: options.includes(g.label),
    };
  });
}

function SectionTitle({ title, sub }: { title: string; sub?: string }) {
  return (
    <div className="mb-3">
      <h2 className="text-sm font-semibold">{title}</h2>
      {sub && <p className="text-xs text-ink-3">{sub}</p>}
    </div>
  );
}

const tone = (n: number | null | undefined) => (n === null || n === undefined || n === 0 ? "" : n > 0 ? "text-pos" : "text-neg");

function Kpis({ d }: { d: DashboardData }) {
  const t = d.totals, u = d.unfilteredTotals;
  const filtered = t.records !== u.records;
  const tiles: { label: string; value: string; sub: string; cls?: string }[] = [
    { label: "Volume mailed", value: fmtInt(t.mailed), sub: filtered ? `${fmtPct(t.mailed / u.mailed)} of ${fmtInt(u.mailed)} total` : `${fmtInt(t.records)} mailing records` },
    { label: "Actual Net P/L", value: fmtSigned(t.net_pl), sub: filtered ? `total, all rows: ${fmtSigned(u.net_pl)}` : `${fmtPct(t.positive_records / Math.max(1, t.records), 0)} of records profitable`, cls: tone(t.net_pl) },
    { label: "Net P/L per 1,000 mailed", value: fmtRate(t.net_pl_per_1k), sub: filtered ? `total, all rows: ${fmtRate(u.net_pl_per_1k)}` : "net_pl ÷ mailed × 1,000", cls: tone(t.net_pl_per_1k) },
    { label: "Gross orders per 1,000", value: fmtDec(t.orders_per_1k, 1), sub: `${fmtInt(t.gross_orders)} gross orders · refund rate ${fmtPct(t.refund_rate)}` },
    { label: "Net sales per 1,000", value: fmtInt(t.net_sales_per_1k), sub: `net sales ${fmtMoney(t.net_sales)} · AOV ${fmtDec(t.avg_net_order_value, 0)}` },
    { label: "Catalog match", value: fmtPct(t.catalog_matched_mailed_share), sub: "share of mailed with a brand/category" },
  ];
  return (
    <section id="overview" className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
      {tiles.map((k) => (
        <div key={k.label} className="card p-3">
          <div className="smallcaps text-xs text-ink-2">{k.label}</div>
          <div className={`figure mt-1 text-[1.7rem] font-semibold leading-tight ${k.cls ?? ""}`}>{k.value}</div>
          <div className="mt-0.5 text-xs text-ink-3">{k.sub}</div>
        </div>
      ))}
    </section>
  );
}

function ActionCard({ a, accent }: { a: Action; accent: string }) {
  return (
    <div className="rounded-sm border border-line p-3" style={{ borderLeft: `4px solid ${accent}` }}>
      <div className="font-serif text-base font-semibold">{a.title}</div>
      <div className="mt-2 grid grid-cols-3 gap-2 num">
        <div>
          <div className="text-[11px] text-ink-3">Net P/L per 1k</div>
          <div className={`figure text-xl font-semibold ${tone(a.net_pl_per_1k)}`}>{fmtRate(a.net_pl_per_1k)}</div>
        </div>
        <div>
          <div className="text-[11px] text-ink-3">Mailed</div>
          <div className="figure text-xl font-semibold">{fmtInt(a.mailed)}</div>
        </div>
        <div>
          <div className="text-[11px] text-ink-3">Net P/L</div>
          <div className={`figure text-xl font-semibold ${tone(a.net_pl)}`}>{fmtSigned(a.net_pl)}</div>
        </div>
      </div>
      <p className="mt-2 text-xs text-ink-2">{a.rationale}</p>
      {a.monthly.length > 1 && (
        <div className="mt-2 flex flex-wrap gap-1 text-[11px] num">
          {a.monthly.map((m) => (
            <span
              key={m.month}
              className={`rounded px-1.5 py-0.5 ${m.mailed >= SEGMENT_MIN_MAILED ? "bg-surface-2" : "text-ink-3"}`}
              title={`${fmtInt(m.mailed)} mailed${m.mailed < SEGMENT_MIN_MAILED ? " (below threshold)" : ""}`}
            >
              {monthLabel(m.month).slice(0, 3)} <span className={tone(m.net_pl_per_1k)}>{fmtRate(m.net_pl_per_1k)}</span> · {fmtInt(m.mailed / 1000)}k
            </span>
          ))}
        </div>
      )}
      <p className="mt-2 text-[11px] text-ink-3">Check: {a.caveat}</p>
    </div>
  );
}

function Actions({ d }: { d: DashboardData }) {
  const a = d.actions;
  return (
    <div>
      <SectionTitle title="Recommended actions" sub={`Derived from the current view · ${a.basis}`} />
      <div className="space-y-3">
        {a.scale ? <ActionCard a={a.scale} accent="var(--pos)" /> : <Empty text="No segment ≥10k mailed is profitable in this view - nothing to scale." />}
        {a.pause ? <ActionCard a={a.pause} accent="var(--neg)" /> : <Empty text="No segment ≥10k mailed is loss-making in this view - nothing to pause." />}
        {a.evidence.length > 0 && (
          <div className="rounded-lg border border-dashed border-line p-3">
            <div className="text-xs font-semibold">Gather more evidence (promising but thin)</div>
            <ul className="mt-1 space-y-1 text-xs text-ink-2">
              {a.evidence.map((e) => (
                <li key={e.segment}>
                  <b className="text-ink">{e.segment}</b> - {e.rationale}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}

const Empty = ({ text }: { text: string }) => (
  <div className="rounded-lg border border-dashed border-line p-3 text-xs text-ink-2">{text}</div>
);

function RateBar({ v, max }: { v: number | null; max: number }) {
  if (v === null || !max) return null;
  const w = Math.min(50, (Math.abs(v) / max) * 50);
  return (
    <div className="relative h-2 w-24 rounded-sm bg-surface-2">
      <div className="absolute top-0 bottom-0 left-1/2 w-px bg-[var(--axis)]" />
      <div
        className="absolute top-0 bottom-0 rounded-sm"
        style={{ background: v >= 0 ? "var(--pos)" : "var(--neg)", width: `${w}%`, left: v >= 0 ? "50%" : `${50 - w}%` }}
      />
    </div>
  );
}

const th = "smallcaps px-2 py-1.5 text-left text-xs font-semibold text-ink-2";
const td = "px-2 py-1.5";

function SegmentTable({ ranking, maxH, compact }: { ranking: SegmentRanking; maxH?: string; compact?: boolean }) {
  const max = Math.max(...ranking.qualifying.map((g) => Math.abs(g.net_pl_per_1k ?? 0)), 1);
  return (
    <div>
      {ranking.qualifying.length === 0 ? (
        <Empty text={`No named segment reaches ${fmtInt(ranking.threshold)} mailed in this view - coverage is insufficient for a ranking.`} />
      ) : (
        <div className={`overflow-auto ${maxH ?? ""}`}>
          <table className="w-full text-sm num">
            <thead className="sticky top-0 bg-surface">
              <tr className="border-b border-line">
                <th className={th}>#</th>
                <th className={th}>Segment</th>
                <th className={`${th} text-right`}>Mailed</th>
                <th className={`${th} text-right`}>Net P/L</th>
                <th className={`${th} text-right`}>Per 1k</th>
                {!compact && <th className={th}></th>}
                {!compact && <th className={`${th} text-right`}>Orders/1k</th>}
              </tr>
            </thead>
            <tbody>
              {ranking.qualifying.map((g, i) => (
                <tr key={g.label} className="border-b border-line/60 hover:bg-surface-2">
                  <td className={`${td} text-ink-3`}>{i + 1}</td>
                  <td className={`${td} max-w-[280px] truncate`} title={g.label}>{g.label}</td>
                  <td className={`${td} text-right`}>{fmtInt(g.mailed)}</td>
                  <td className={`${td} text-right ${tone(g.net_pl)}`}>{fmtSigned(g.net_pl)}</td>
                  <td className={`${td} text-right font-medium ${tone(g.net_pl_per_1k)}`}>{fmtRate(g.net_pl_per_1k)}</td>
                  {!compact && <td className={td}><RateBar v={g.net_pl_per_1k} max={max} /></td>}
                  {!compact && <td className={`${td} text-right text-ink-2`}>{fmtDec(g.orders_per_1k, 1)}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="mt-2 text-[11px] text-ink-3">
        {ranking.qualifying.length} segments ranked = {fmtPct(ranking.qualifyingMailedShare)} of {fmtInt(ranking.totalMailed)} mailed.
        Not ranked: {ranking.belowThreshold.segments} named segments under threshold ({fmtInt(ranking.belowThreshold.mailed)} mailed, Net P/L {fmtSigned(ranking.belowThreshold.net_pl)})
        {ranking.blankSegment.records > 0 && <> and {ranking.blankSegment.records} blank-segment rows ({fmtInt(ranking.blankSegment.mailed)} mailed)</>}.
      </p>
    </div>
  );
}

function PerfTable({ rows }: { rows: GroupRow[] }) {
  return (
    <table className="w-full text-sm num">
      <thead>
        <tr className="border-b border-line">
          <th className={th}></th>
          <th className={`${th} text-right`}>Mailed</th>
          <th className={`${th} text-right`}>Net P/L</th>
          <th className={`${th} text-right`}>Per 1k</th>
          <th className={`${th} text-right`}>Orders/1k</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((g) => (
          <tr key={g.label} className="border-b border-line/60">
            <td className={`${td} ${g.label.startsWith("(") ? "italic text-ink-2" : ""}`}>{g.label}</td>
            <td className={`${td} text-right`}>{fmtInt(g.mailed)}</td>
            <td className={`${td} text-right ${tone(g.net_pl)}`}>{fmtSigned(g.net_pl)}</td>
            <td className={`${td} text-right font-medium ${tone(g.net_pl_per_1k)}`}>{fmtRate(g.net_pl_per_1k)}</td>
            <td className={`${td} text-right text-ink-2`}>{fmtDec(g.orders_per_1k, 1)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function MonthTable({ rows }: { rows: GroupRow[] }) {
  return (
    <table className="mt-3 w-full text-xs num">
      <thead>
        <tr className="border-b border-line">
          <th className={th}>Month</th>
          <th className={`${th} text-right`}>Mailed</th>
          <th className={`${th} text-right`}>Net P/L</th>
          <th className={`${th} text-right`}>Per 1k</th>
          <th className={`${th} text-right`}>Orders/1k</th>
          <th className={`${th} text-right`}>Refund rate</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((m) => (
          <tr key={m.label} className="border-b border-line/60">
            <td className={td}>{monthLabel(m.key.month)}</td>
            <td className={`${td} text-right`}>{fmtInt(m.mailed)}</td>
            <td className={`${td} text-right ${tone(m.net_pl)}`}>{fmtSigned(m.net_pl)}</td>
            <td className={`${td} text-right font-medium ${tone(m.net_pl_per_1k)}`}>{fmtRate(m.net_pl_per_1k)}</td>
            <td className={`${td} text-right text-ink-2`}>{fmtDec(m.orders_per_1k, 1)}</td>
            <td className={`${td} text-right text-ink-2`}>{fmtPct(m.refund_rate)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function ChannelNotes({ d }: { d: DashboardData }) {
  const best = [...d.listSources].filter((g) => g.mailed >= SEGMENT_MIN_MAILED).sort((a, b) => (b.orders_per_1k ?? 0) - (a.orders_per_1k ?? 0));
  if (best.length < 2) return null;
  const top = best[0], bottom = best[best.length - 1];
  const share = (g: Summary, k: "mail" | "phone") => (g.channels.total ? g.channels[k] / g.channels.total : null);
  return (
    <p className="mt-2 text-xs text-ink-2">
      <b className="text-ink">{top.label}</b>: {fmtDec(top.orders_per_1k, 1)} orders per 1k, AOV {fmtDec(top.avg_net_order_value, 0)},{" "}
      {fmtPct(share(top, "mail"), 0)} mail / {fmtPct(share(top, "phone"), 0)} phone ·{" "}
      <b className="text-ink">{bottom.label}</b>: {fmtDec(bottom.orders_per_1k, 1)} orders per 1k, AOV {fmtDec(bottom.avg_net_order_value, 0)},{" "}
      {fmtPct(share(bottom, "mail"), 0)} mail / {fmtPct(share(bottom, "phone"), 0)} phone (list sources ≥10k mailed).
      Channel counts don&apos;t always sum to gross orders - see data quality.
    </p>
  );
}

function Delta({ a, b, rate }: { a: number | null; b: number | null; rate?: boolean }) {
  if (a === null || b === null) return <span className="text-ink-3">–</span>;
  const diff = b - a;
  return <span className={tone(diff)}>{rate ? fmtRate(diff) : fmtSigned(diff)}</span>;
}

function Comparison({ c }: { c: MonthComparison }) {
  const A = monthLabel(c.monthA), B = monthLabel(c.monthB);
  const rows: { label: string; a: number | null; b: number | null; f: (n: number | null) => string; rate?: boolean }[] = [
    { label: "Volume mailed", a: c.a.mailed, b: c.b.mailed, f: fmtInt },
    { label: "Actual Net P/L", a: c.a.net_pl, b: c.b.net_pl, f: fmtSigned },
    { label: "Net P/L per 1,000", a: c.a.net_pl_per_1k, b: c.b.net_pl_per_1k, f: fmtRate, rate: true },
    { label: "Gross orders per 1,000", a: c.a.orders_per_1k, b: c.b.orders_per_1k, f: (n) => fmtDec(n, 1), rate: true },
    { label: "Segments ranked (≥10k)", a: c.segmentsA.qualifying.length, b: c.segmentsB.qualifying.length, f: fmtInt },
  ];
  const lsB = new Map(c.listSourceB.map((g) => [g.label, g]));
  return (
    <section id="compare" className="card p-4">
      <SectionTitle
        title={`Month comparison · ${A} vs ${B}`}
        sub="Brand/category/list-source filters applied · 10k threshold applied separately in each month"
      />
      <div className="grid grid-cols-12 gap-4">
        <div className="col-span-12 space-y-4 lg:col-span-4">
          <table className="w-full text-sm num">
            <thead>
              <tr className="border-b border-line">
                <th className={th}></th>
                <th className={`${th} text-right`}>{A}</th>
                <th className={`${th} text-right`}>{B}</th>
                <th className={`${th} text-right`}>Change</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.label} className="border-b border-line/60">
                  <td className={td}>{r.label}</td>
                  <td className={`${td} text-right`}>{r.f(r.a)}</td>
                  <td className={`${td} text-right`}>{r.f(r.b)}</td>
                  <td className={`${td} text-right`}><Delta a={r.a} b={r.b} rate={r.rate} /></td>
                </tr>
              ))}
            </tbody>
          </table>
          <table className="w-full text-sm num">
            <thead>
              <tr className="border-b border-line">
                <th className={th}>List source · per 1k</th>
                <th className={`${th} text-right`}>{A.slice(0, 3)}</th>
                <th className={`${th} text-right`}>{B.slice(0, 3)}</th>
                <th className={`${th} text-right`}>Mailed {B.slice(0, 3)}</th>
              </tr>
            </thead>
            <tbody>
              {c.listSourceA.map((g) => {
                const gb = lsB.get(g.label);
                return (
                  <tr key={g.label} className="border-b border-line/60">
                    <td className={td}>{g.label}</td>
                    <td className={`${td} text-right ${tone(g.net_pl_per_1k)}`}>{fmtRate(g.net_pl_per_1k)}</td>
                    <td className={`${td} text-right ${tone(gb?.net_pl_per_1k)}`}>{fmtRate(gb?.net_pl_per_1k ?? null)}</td>
                    <td className={`${td} text-right text-ink-2`}>{fmtInt(gb?.mailed ?? 0)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className="col-span-12 md:col-span-6 lg:col-span-4">
          <div className="mb-1 text-xs font-medium text-ink-2">{A} · segments ≥10k mailed</div>
          <SegmentTable ranking={c.segmentsA} maxH="max-h-80" compact />
        </div>
        <div className="col-span-12 md:col-span-6 lg:col-span-4">
          <div className="mb-1 text-xs font-medium text-ink-2">{B} · segments ≥10k mailed</div>
          <SegmentTable ranking={c.segmentsB} maxH="max-h-80" compact />
        </div>
      </div>
      {c.segmentDeltas.length > 0 && (
        <div className="mt-4">
          <div className="mb-1 text-xs font-medium text-ink-2">Segments ranked in both months - change in Net P/L per 1k</div>
          <table className="w-full text-sm num">
            <thead>
              <tr className="border-b border-line">
                <th className={th}>Segment</th>
                <th className={`${th} text-right`}>{A} mailed</th>
                <th className={`${th} text-right`}>{A} per 1k</th>
                <th className={`${th} text-right`}>{B} mailed</th>
                <th className={`${th} text-right`}>{B} per 1k</th>
                <th className={`${th} text-right`}>Change per 1k</th>
              </tr>
            </thead>
            <tbody>
              {c.segmentDeltas.map((s) => (
                <tr key={s.segment} className="border-b border-line/60">
                  <td className={td}>{s.segment}</td>
                  <td className={`${td} text-right`}>{fmtInt(s.a.mailed)}</td>
                  <td className={`${td} text-right ${tone(s.a.net_pl_per_1k)}`}>{fmtRate(s.a.net_pl_per_1k)}</td>
                  <td className={`${td} text-right`}>{fmtInt(s.b.mailed)}</td>
                  <td className={`${td} text-right ${tone(s.b.net_pl_per_1k)}`}>{fmtRate(s.b.net_pl_per_1k)}</td>
                  <td className={`${td} text-right font-medium ${tone(s.delta_per_1k)}`}>{fmtRate(s.delta_per_1k)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function DataQualityPanel({ dq }: { dq: DataQuality }) {
  const items: { ok: boolean; text: React.ReactNode }[] = [
    {
      ok: dq.results.exactDuplicateRowsDropped === 0 && dq.results.conflictingDuplicateIds.length === 0,
      text: <>record_id unique in results ({fmtInt(dq.results.loadedRows)} of {fmtInt(dq.results.sourceRows)} rows loaded; {dq.results.exactDuplicateRowsDropped} exact duplicates dropped; {dq.results.conflictingDuplicateIds.length} conflicting ids)</>,
    },
    { ok: dq.results.rowsDroppedInvalid.length === 0, text: <>{dq.results.rowsDroppedInvalid.length} rows with invalid date / mailed / net_pl</> },
    {
      ok: dq.catalog.duplicateKeysConflicting.length === 0,
      text: <>Catalog key offer_code: {fmtInt(dq.catalog.sourceRows)} rows, {dq.catalog.duplicateKeysIdentical.length} identical duplicates, {dq.catalog.duplicateKeysConflicting.length} conflicting duplicates (treated as ambiguous, never double-joined)</>,
    },
    {
      ok: dq.catalog.unmatchedOffers.length === 0,
      text: (
        <>
          Unmatched offer codes: {dq.catalog.unmatchedOffers.length === 0 ? "none" : dq.catalog.unmatchedOffers.map((u) => (
            <span key={u.offer_code}>
              <code>{u.offer_code}</code> ({u.rows} rows, {fmtInt(u.mailed)} mailed, Net P/L {fmtSigned(u.net_pl)}
              {u.closestCatalogCode && <> - closest catalog code <code>{u.closestCatalogCode}</code>, not auto-mapped</>}){" "}
            </span>
          ))}
          · kept in unfiltered totals; {fmtPct(dq.catalog.matchedMailedShare)} of mailed matched
        </>
      ),
    },
    {
      ok: dq.catalog.brandVariantsMerged.length === 0,
      text: <>Brand label variants merged (case-insensitive): {dq.catalog.brandVariantsMerged.map((b) => `${b.variants.join(" / ")} → ${b.canonical}`).join("; ") || "none"}</>,
    },
    {
      ok: dq.response.resultsWithoutResponse === 0 && dq.response.duplicateIds.length === 0,
      text: <>Response join on record_id: {dq.response.resultsWithoutResponse} results without response, {dq.response.responseWithoutResults} orphan response rows, {dq.response.duplicateIds.length} duplicate ids</>,
    },
    {
      ok: dq.response.channelSumNotEqualGross === 0,
      text: <>Channel orders (mail+phone+web+unknown) ≠ gross_orders in {dq.response.channelSumNotEqualGross} rows ({dq.response.channelSumAboveGross} above). Channel view uses shares of channel-attributed orders; rates use gross_orders.</>,
    },
    { ok: dq.response.netPlusRefundNotEqualGross === 0, text: <>net_orders + refund_orders ≠ gross_orders in {dq.response.netPlusRefundNotEqualGross} rows</> },
    { ok: true, text: <>{dq.results.blankSegmentRows} blank-segment rows ({fmtInt(dq.results.blankSegmentMailed)} mailed) - in totals, never ranked. predicted_pl blank in {dq.results.predictedPlBlank} rows - not used (estimate, not actual).</> },
  ];
  const flagged = items.filter((it) => !it.ok).length;
  return (
    <details className="collapsible group/dq">
      <summary className="flex cursor-pointer list-none items-center gap-3">
        <span className="font-serif text-[1.05rem] font-semibold">Data quality checks &amp; metric definitions</span>
        <span className="chip text-xs">
          {items.length - flagged} passed · <span className="text-warn-ink">{flagged} flagged</span>
        </span>
        <span className="ml-auto text-xs text-ink-3 group-open/dq:hidden">Show ▾</span>
        <span className="ml-auto hidden text-xs text-ink-3 group-open/dq:inline">Hide ▴</span>
      </summary>
      <p className="mt-2 border-t border-line pt-2 text-xs text-ink-3">Months in data: {dq.results.monthRange.map(monthLabel).join(", ")}</p>
      <ul className="mt-2 space-y-1.5 text-xs">
        {items.map((it, i) => (
          <li key={i} className="flex gap-2">
            <span className={`mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-[10px] font-bold ${it.ok ? "bg-accent-wash text-pos" : "bg-warn-wash text-warn-ink"}`}>
              {it.ok ? "✓" : "!"}
            </span>
            <span className="text-ink-2">{it.text}</span>
          </li>
        ))}
      </ul>
      <details className="mt-3 text-xs text-ink-2">
        <summary className="cursor-pointer font-medium text-ink">Metric definitions</summary>
        <ul className="mt-2 list-disc space-y-1 pl-4">
          <li><b>Volume mailed</b> = Σ mailed. <b>Actual Net P/L</b> = Σ net_pl (reported actual; predicted_pl never used).</li>
          <li><b>Net P/L per 1,000 mailed</b> = Σ net_pl ÷ Σ mailed × 1,000 (ratio of sums, not an average of row rates).</li>
          <li><b>Month</b> = calendar month of mail_date (Excel serial read as UTC date, no timezone shift).</li>
          <li><b>Segment</b> = supplied label with whitespace trimmed (case kept as supplied). Blank labels are &quot;unnamed&quot; and never ranked.</li>
          <li><b>Ranking threshold</b>: named segments with ≥ 10,000 mailed after all filters, evaluated separately in each comparison month.</li>
          <li><b>Unfiltered totals</b> include every result row, including rows with no catalog match. Brand/category filters can only include matched rows.</li>
          <li><b>List source</b> = exact supplied label (&quot;External&quot; means exactly External).</li>
          <li><b>Orders per 1,000</b> = Σ gross_orders ÷ Σ mailed × 1,000. <b>Refund rate</b> = refund_orders ÷ gross_orders.</li>
          <li><b>Scale</b>: ranked segment with the best positive per-1k that was profitable in every month it reached 10k. <b>Pause</b>: ranked segment with the worst negative per-1k that lost money in every month it reached 10k. <b>Evidence</b>: higher per-1k than the scale pick but too little volume per month to trust.</li>
        </ul>
      </details>
    </details>
  );
}
