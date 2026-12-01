"use client";
import { useState, useTransition } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { fmtCompact, fmtInt, fmtMoney, fmtPct, fmtRate } from "@/lib/format";

export interface MixSlice {
  label: string;
  mailed: number;
  gross_orders: number;
  net_sales: number;
  net_pl_per_1k: number | null;
  color: string; // css colour, fixed per entity (never by rank)
  order: number; // fixed ring position = colour slot, so neighbouring hues stay validated pairs
  filterable: boolean; // false for "(no catalog match)" etc. - not a filter value
}

const DIMS = [
  { id: "listSources", label: "List source" },
  { id: "brands", label: "Brand" },
] as const;
type DimId = (typeof DIMS)[number]["id"];

const MEASURES = [
  { id: "mailed", label: "Mailed", fmt: (v: number) => fmtInt(v), short: (v: number) => fmtCompact(v) },
  { id: "gross_orders", label: "Orders", fmt: (v: number) => fmtInt(v), short: (v: number) => fmtCompact(v) },
  { id: "net_sales", label: "Net sales", fmt: (v: number) => fmtMoney(v), short: (v: number) => fmtCompact(v) },
] as const;
type MeasureId = (typeof MEASURES)[number]["id"];

const SIZE = 196, R = 90, R_IN = 58, GROW = 5;

function arc(a0: number, a1: number, r0: number, r1: number) {
  const pt = (r: number, a: number) => `${(SIZE / 2 + r * Math.sin(a)).toFixed(2)} ${(SIZE / 2 - r * Math.cos(a)).toFixed(2)}`;
  if (a1 - a0 >= Math.PI * 2 - 1e-6) a1 = a0 + Math.PI * 2 - 1e-4; // full ring
  const large = a1 - a0 > Math.PI ? 1 : 0;
  return `M${pt(r1, a0)} A${r1} ${r1} 0 ${large} 1 ${pt(r1, a1)} L${pt(r0, a1)} A${r0} ${r0} 0 ${large} 0 ${pt(r0, a0)}Z`;
}

/** Interactive donut: share of the filtered view by list source or brand. Click a slice to filter. */
export default function MixDonut({ data }: { data: Record<DimId, MixSlice[]> }) {
  const [dim, setDim] = useState<DimId>("listSources");
  const [measure, setMeasure] = useState<MeasureId>("mailed");
  const [hover, setHover] = useState<string | null>(null);
  const router = useRouter();
  const pathname = usePathname();
  const sp = useSearchParams();
  const [pending, start] = useTransition();

  const m = MEASURES.find((x) => x.id === measure)!;
  const slices = data[dim].filter((s) => s[measure] > 0).sort((a, b) => b[measure] - a[measure]);
  const total = slices.reduce((s, x) => s + x[measure], 0);
  const active = sp.getAll(dim);
  const focus = slices.find((s) => s.label === hover) ?? null;

  const toggle = (s: MixSlice) => {
    if (!s.filterable) return;
    const p = new URLSearchParams(sp.toString());
    const next = active.includes(s.label) ? active.filter((v) => v !== s.label) : [...active, s.label];
    p.delete(dim);
    next.forEach((v) => p.append(dim, v));
    start(() => router.replace(`${pathname}?${p.toString()}`, { scroll: false }));
  };

  const ring = [...slices].sort((x, y) => x.order - y.order);
  const arcs = ring.reduce<{ s: MixSlice; a0: number; a1: number }[]>((acc, s) => {
    const a0 = acc.length ? acc[acc.length - 1].a1 : 0;
    acc.push({ s, a0, a1: a0 + (s[measure] / (total || 1)) * Math.PI * 2 });
    return acc;
  }, []);

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div className="seg" role="group" aria-label="Split by">
          {DIMS.map((d) => (
            <button key={d.id} aria-pressed={dim === d.id} onClick={() => { setDim(d.id); setHover(null); }}>
              {d.label}
            </button>
          ))}
        </div>
        <div className="seg" role="group" aria-label="Measure">
          {MEASURES.map((x) => (
            <button key={x.id} aria-pressed={measure === x.id} onClick={() => setMeasure(x.id)}>
              {x.label}
            </button>
          ))}
        </div>
        {pending && <span className="text-xs text-ink-3">Updating…</span>}
      </div>

      {!slices.length ? (
        <p className="py-10 text-center text-sm text-ink-3">Nothing to show for the current filters.</p>
      ) : (
        <div className="flex flex-col items-center gap-4 sm:flex-row sm:items-start">
          <svg
            viewBox={`0 0 ${SIZE} ${SIZE}`}
            width={SIZE}
            height={SIZE}
            className="shrink-0 overflow-visible"
            role="img"
            aria-label={`${m.label} by ${DIMS.find((d) => d.id === dim)!.label.toLowerCase()}`}
            onMouseLeave={() => setHover(null)}
          >
            {arcs.map(({ s, a0, a1 }) => {
              const on = hover === s.label;
              const dim_ = (hover && !on) || (active.length > 0 && !active.includes(s.label));
              return (
                <path
                  key={s.label}
                  d={arc(a0, a1, R_IN, on ? R + GROW : R)}
                  fill={s.color}
                  fillOpacity={dim_ ? 0.35 : 1}
                  stroke="var(--surface)"
                  strokeWidth={2}
                  strokeLinejoin="round"
                  className={`donut-slice ${s.filterable ? "cursor-pointer" : ""}`}
                  onMouseEnter={() => setHover(s.label)}
                  onClick={() => toggle(s)}
                >
                  <title>{`${s.label}: ${m.fmt(s[measure])} (${fmtPct(s[measure] / total)})${s.filterable ? " - click to filter" : ""}`}</title>
                </path>
              );
            })}
            <text x={SIZE / 2} y={SIZE / 2 - 14} textAnchor="middle" className="donut-cap">
              {focus ? truncate(focus.label, 16) : `Total ${m.label.toLowerCase()}`}
            </text>
            <text x={SIZE / 2} y={SIZE / 2 + 10} textAnchor="middle" className="donut-big">
              {focus ? fmtPct(focus[measure] / total) : m.short(total)}
            </text>
            <text x={SIZE / 2} y={SIZE / 2 + 28} textAnchor="middle" className="donut-cap">
              {focus ? m.fmt(focus[measure]) : `${slices.length} ${dim === "brands" ? "brands" : "sources"}`}
            </text>
          </svg>

          <ul className="w-full min-w-0 flex-1 space-y-0.5 text-xs" onMouseLeave={() => setHover(null)}>
            <li className="flex items-center gap-2 px-2 pb-1 text-ink-3">
              <span className="flex-1">{DIMS.find((d) => d.id === dim)!.label}</span>
              <span className="w-24 text-right">Share</span>
              <span className="w-14 text-right">{m.label}</span>
              <span className="w-16 text-right" title="Net P/L per 1,000 mailed">P/L / 1k</span>
            </li>
            {slices.map((s) => {
              const share = s[measure] / total;
              const sel = active.includes(s.label);
              return (
                <li key={s.label}>
                  <button
                    className={`donut-row ${hover === s.label ? "is-hover" : ""}`}
                    aria-pressed={sel}
                    disabled={!s.filterable}
                    title={s.filterable ? (sel ? "Click to remove this filter" : "Click to filter the dashboard") : "Not a filter value"}
                    onMouseEnter={() => setHover(s.label)}
                    onFocus={() => setHover(s.label)}
                    onBlur={() => setHover(null)}
                    onClick={() => toggle(s)}
                  >
                    <span className="h-2.5 w-2.5 shrink-0 rounded-sm" style={{ background: s.color }} />
                    <span className="min-w-[96px] flex-1 truncate text-left">{s.label}{sel && <span className="ml-1 text-ink-3">✓</span>}</span>
                    <span className="flex w-24 items-center gap-1.5">
                      <span className="donut-track"><span style={{ width: `${share * 100}%`, background: s.color }} /></span>
                      <span className="w-10 text-right num">{share > 0 && share < 0.001 ? "<0.1%" : fmtPct(share, share < 0.1 ? 1 : 0)}</span>
                    </span>
                    <span className="w-14 text-right num text-ink-2">{m.short(s[measure])}</span>
                    <span className={`w-16 text-right num ${s.net_pl_per_1k == null ? "" : s.net_pl_per_1k >= 0 ? "text-pos" : "text-neg"}`}>
                      {fmtRate(s.net_pl_per_1k)}
                    </span>
                  </button>
                </li>
              );
            })}
            <li className="px-2 pt-1.5 text-ink-3">
              Hover to inspect · click a slice or row to filter{active.length ? " · click again to clear" : ""}
            </li>
          </ul>
        </div>
      )}
    </div>
  );
}

const truncate = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
