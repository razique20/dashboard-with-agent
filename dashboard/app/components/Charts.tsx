"use client";
import {
  Bar, BarChart, CartesianGrid, Cell, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis,
} from "recharts";
import { fmtCompact, fmtInt, fmtMoney, fmtPct, fmtRate, monthLabel, monthShort } from "@/lib/format";

const axis = { stroke: "var(--axis)", tick: { fill: "var(--ink-2)", fontSize: 11 }, tickLine: false };

interface MonthPoint {
  month: string;
  mailed: number;
  net_pl: number;
  net_pl_per_1k: number | null;
  orders_per_1k: number | null;
  selected: boolean;
}

function TipBox({ children }: { children: React.ReactNode }) {
  return (
    <div className="rounded-md border border-line bg-surface px-3 py-2 text-xs shadow-md num" style={{ color: "var(--ink)" }}>
      {children}
    </div>
  );
}

function MonthTip({ active, payload }: { active?: boolean; payload?: { payload: MonthPoint }[] }) {
  if (!active || !payload?.length) return null;
  const p = payload[0].payload;
  return (
    <TipBox>
      <div className="mb-1 font-semibold">{monthLabel(p.month)}</div>
      <div>Mailed: {fmtInt(p.mailed)}</div>
      <div>Net P/L: {fmtMoney(p.net_pl)}</div>
      <div>Net P/L per 1k: {fmtRate(p.net_pl_per_1k)}</div>
      <div>Orders per 1k: {p.orders_per_1k?.toFixed(1) ?? "–"}</div>
    </TipBox>
  );
}

/** Two small charts sharing an x-axis - never a dual y-axis. */
export function TrendCharts({ data }: { data: MonthPoint[] }) {
  const common = { data, margin: { top: 8, right: 8, left: 0, bottom: 0 }, barCategoryGap: "28%" };
  return (
    <div className="grid grid-cols-2 gap-4">
      <div>
        <div className="mb-1 text-xs font-medium text-ink-2">Volume mailed</div>
        <div className="h-44">
          <ResponsiveContainer>
            <BarChart {...common}>
              <CartesianGrid vertical={false} stroke="var(--line)" />
              <XAxis dataKey="month" tickFormatter={monthShort} {...axis} />
              <YAxis tickFormatter={fmtCompact} width={44} {...axis} axisLine={false} />
              <Tooltip content={<MonthTip />} cursor={{ fill: "var(--surface-2)" }} />
              <Bar dataKey="mailed" radius={[4, 4, 0, 0]} isAnimationActive={false}>
                {data.map((d) => (
                  <Cell key={d.month} fill="var(--s1)" fillOpacity={d.selected ? 1 : 0.3} />
                ))}
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </div>
      </div>
      <div>
        <div className="mb-1 text-xs font-medium text-ink-2">Net P/L per 1,000 mailed</div>
        <div className="h-44">
          <ResponsiveContainer>
            <BarChart {...common}>
              <CartesianGrid vertical={false} stroke="var(--line)" />
              <XAxis dataKey="month" tickFormatter={monthShort} {...axis} />
              <YAxis width={44} {...axis} axisLine={false} />
              <ReferenceLine y={0} stroke="var(--axis)" />
              <Tooltip content={<MonthTip />} cursor={{ fill: "var(--surface-2)" }} />
              <Bar dataKey="net_pl_per_1k" radius={[4, 4, 4, 4]} isAnimationActive={false}>
                {data.map((d) => (
                  <Cell
                    key={d.month}
                    fill={(d.net_pl_per_1k ?? 0) >= 0 ? "var(--pos)" : "var(--neg)"}
                    fillOpacity={d.selected ? 1 : 0.3}
                  />
                ))}
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </div>
      </div>
    </div>
  );
}

interface ChannelRow {
  label: string;
  mailed: number;
  orders_per_1k: number | null;
  net_pl_per_1k: number | null;
  gross_orders: number;
  mail: number;
  phone: number;
  web: number;
  unknown: number;
  total: number;
}

const CHANNELS = [
  { key: "mail", label: "Mail", color: "var(--s1)" },
  { key: "phone", label: "Phone", color: "var(--s2)" },
  { key: "web", label: "Web", color: "var(--s3)" },
  { key: "unknown", label: "Unknown", color: "var(--s-unknown)" },
] as const;

function ChannelTip({ active, payload }: { active?: boolean; payload?: { payload: ChannelRow }[] }) {
  if (!active || !payload?.length) return null;
  const p = payload[0].payload;
  return (
    <TipBox>
      <div className="mb-1 font-semibold">{p.label}</div>
      {CHANNELS.map((c) => (
        <div key={c.key} className="flex items-center gap-2">
          <span className="inline-block h-2 w-2 rounded-sm" style={{ background: c.color }} />
          {c.label}: {fmtInt(p[c.key])} ({fmtPct(p.total ? p[c.key] / p.total : null)})
        </div>
      ))}
      <div className="mt-1 text-ink-2">Gross orders {fmtInt(p.gross_orders)} · {p.orders_per_1k?.toFixed(1) ?? "–"} per 1k mailed</div>
    </TipBox>
  );
}

/** 100%-stacked channel mix per list source (share of channel-attributed orders). */
export function ChannelMix({ data }: { data: ChannelRow[] }) {
  return (
    <div>
      <div className="mb-2 flex flex-wrap gap-3 text-xs text-ink-2">
        {CHANNELS.map((c) => (
          <span key={c.key} className="flex items-center gap-1.5">
            <span className="inline-block h-2.5 w-2.5 rounded-sm" style={{ background: c.color }} />
            {c.label}
          </span>
        ))}
      </div>
      <div style={{ height: 28 + data.length * 30 }}>
        <ResponsiveContainer>
          <BarChart data={data} layout="vertical" stackOffset="expand" margin={{ top: 0, right: 8, left: 0, bottom: 0 }} barCategoryGap="22%">
            <XAxis type="number" tickFormatter={(v) => `${Math.round(v * 100)}%`} {...axis} />
            <YAxis type="category" dataKey="label" width={92} {...axis} axisLine={false} />
            <Tooltip content={<ChannelTip />} cursor={{ fill: "var(--surface-2)" }} />
            {CHANNELS.map((c, i) => (
              <Bar
                key={c.key}
                dataKey={c.key}
                stackId="a"
                fill={c.color}
                stroke="var(--surface)"
                strokeWidth={1}
                radius={i === 0 ? [4, 0, 0, 4] : i === CHANNELS.length - 1 ? [0, 4, 4, 0] : 0}
                isAnimationActive={false}
              />
            ))}
          </BarChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}
