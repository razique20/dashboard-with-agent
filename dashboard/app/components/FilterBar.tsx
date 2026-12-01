"use client";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useRef, useTransition } from "react";
import { fmtCompact, fmtInt, fmtRate, monthLabel, monthShort } from "@/lib/format";

export interface MonthStat { month: string; mailed: number; net_pl_per_1k: number | null }

interface Props {
  options: { months: string[]; brands: string[]; categories: string[]; listSources: string[] };
  monthStats: MonthStat[];
}

/** Month strip: click = that month only (click again = all), shift-click = range, ⌘/ctrl-click = add/remove. */
function PeriodPicker({
  months, stats, selected, onChange,
}: {
  months: string[]; stats: MonthStat[]; selected: string[]; onChange: (v: string[]) => void;
}) {
  const sel = new Set(selected);
  const all = selected.length === 0 || selected.length === months.length;
  const byMonth = new Map(stats.map((s) => [s.month, s]));
  const latest = months[months.length - 1];
  const last3 = months.slice(-3);
  const same = (a: string[]) => a.length === selected.length && a.every((m) => sel.has(m));

  const click = (m: string, e: React.MouseEvent) => {
    if (e.shiftKey && selected.length) {
      const anchor = months.indexOf([...selected].sort()[0]);
      const i = months.indexOf(m);
      const [lo, hi] = anchor <= i ? [anchor, i] : [i, months.indexOf([...selected].sort().at(-1)!)];
      onChange(months.slice(lo, hi + 1));
    } else if (e.metaKey || e.ctrlKey) {
      const base = all ? [] : selected;
      const next = base.includes(m) ? base.filter((x) => x !== m) : [...base, m];
      onChange(next.length === months.length ? [] : next.sort());
    } else {
      onChange(selected.length === 1 && sel.has(m) ? [] : [m]);
    }
  };

  const preset = (label: string, value: string[], on: boolean) => (
    <button type="button" className="period-preset" aria-pressed={on} onClick={() => onChange(value)}>
      {label}
    </button>
  );

  return (
    <div className="period min-w-0 flex-[1_1_30rem]">
      <span className="period-label">Period</span>
      <div className="period-presets" role="group" aria-label="Period presets">
        {preset("All", [], all)}
        {months.length > 3 && preset("Last 3", last3, same(last3))}
        {preset("Latest", [latest], same([latest]))}
      </div>
      <div className="period-strip flex-1" role="group" aria-label="Months - shift-click for a range, ⌘/ctrl-click to add">
        {months.map((m, i) => {
          const on = !all && sel.has(m);
          const prevOn = on && i > 0 && sel.has(months[i - 1]);
          const nextOn = on && i < months.length - 1 && sel.has(months[i + 1]);
          const st = byMonth.get(m);
          const newYear = i === 0 || m.slice(0, 4) !== months[i - 1].slice(0, 4);
          const r = st?.net_pl_per_1k ?? null;
          return (
            <button
              key={m}
              type="button"
              aria-pressed={on}
              data-join={on ? `${prevOn ? "l" : ""}${nextOn ? "r" : ""}` : undefined}
              className="period-month flex-1"
              onClick={(e) => click(m, e)}
              title={`${monthLabel(m)} · ${st ? `${fmtInt(st.mailed)} mailed · Net P/L per 1k ${fmtRate(r)}` : "no rows for current filters"}\nClick: only this month · Shift-click: range · ⌘/Ctrl-click: add/remove`}
            >
              {newYear && <span className="period-year">{m.slice(0, 4)}</span>}
              <span className="period-name">{monthShort(m)}</span>
              <span className="period-sub">
                <i className={r === null ? "dot-n" : r >= 0 ? "dot-p" : "dot-m"} />
                {st ? fmtCompact(st.mailed) : "–"}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function MultiSelect({
  label, param, values, selected, onChange,
}: {
  label: string; param: string; values: string[]; selected: string[];
  onChange: (param: string, values: string[]) => void;
}) {
  const summary = selected.length === 0 ? "All" : selected.length === 1 ? selected[0] : `${selected.length} selected`;
  const ref = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const close = (e: MouseEvent) => {
      if (ref.current?.open && !ref.current.contains(e.target as Node)) ref.current.open = false;
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, []);
  return (
    <details ref={ref} className="relative group min-w-0 flex-1">
      <summary className="list-none cursor-pointer select-none rounded-md border border-line bg-surface px-3 py-1.5 text-sm hover:bg-surface-2 flex w-full items-center gap-2 min-w-36">
        <span className="whitespace-nowrap text-ink-2">{label}</span>
        <span className={`truncate ${selected.length ? "font-medium" : ""}`}>{summary}</span>
        <span className="ml-auto text-ink-3 text-xs">▾</span>
      </summary>
      <div className="absolute z-20 mt-1 max-h-80 w-64 overflow-auto rounded-md border border-line bg-surface p-1 shadow-lg">
        <button
          className="w-full rounded px-2 py-1 text-left text-xs text-ink-2 hover:bg-surface-2"
          onClick={() => onChange(param, [])}
        >
          Clear ({label.toLowerCase()} = all)
        </button>
        {values.map((v) => {
          const on = selected.includes(v);
          return (
            <label key={v} className="flex cursor-pointer items-center gap-2 rounded px-2 py-1 text-sm hover:bg-surface-2">
              <input
                type="checkbox"
                checked={on}
                onChange={() => onChange(param, on ? selected.filter((x) => x !== v) : [...selected, v])}
              />
              <span>{v}</span>
            </label>
          );
        })}
      </div>
    </details>
  );
}

export default function FilterBar({ options, monthStats }: Props) {
  const router = useRouter();
  const pathname = usePathname();
  const sp = useSearchParams();
  const [pending, start] = useTransition();

  const push = (mut: (p: URLSearchParams) => void) => {
    const p = new URLSearchParams(sp.toString());
    mut(p);
    start(() => router.replace(`${pathname}?${p.toString()}`, { scroll: false }));
  };
  const setMulti = (param: string, values: string[]) =>
    push((p) => { p.delete(param); values.forEach((v) => p.append(param, v)); });

  const month = sp.getAll("months");

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <PeriodPicker months={options.months} stats={monthStats} selected={month} onChange={(v) => setMulti("months", v)} />
      <span className="hidden h-8 w-px bg-line xl:block" />
      <div className="flex min-w-[26rem] flex-[1_1_32rem] gap-2">
        <MultiSelect label="Brand" param="brands" values={options.brands} selected={sp.getAll("brands")} onChange={setMulti} />
        <MultiSelect label="Category" param="categories" values={options.categories} selected={sp.getAll("categories")} onChange={setMulti} />
        <MultiSelect label="List source" param="listSources" values={options.listSources} selected={sp.getAll("listSources")} onChange={setMulti} />
        {sp.toString() && (
          <button className="shrink-0 self-center text-sm text-ink-2 underline underline-offset-2 hover:text-ink" onClick={() => start(() => router.replace(pathname, { scroll: false }))}>
            Reset
          </button>
        )}
      </div>
      {pending && <span className="text-xs text-ink-3">Updating…</span>}
    </div>
  );
}
