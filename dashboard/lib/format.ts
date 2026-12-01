// Shared display formatting (client + server). Money is in source units - no currency symbol.
export const fmtInt = (n: number | null | undefined) =>
  n === null || n === undefined ? "–" : Math.round(n).toLocaleString("en-US");

export const fmtMoney = (n: number | null | undefined) =>
  n === null || n === undefined ? "–" : Math.round(n).toLocaleString("en-US");

export const fmtSigned = (n: number | null | undefined, dp = 0) =>
  n === null || n === undefined
    ? "–"
    : `${n > 0 ? "+" : n < 0 ? "−" : ""}${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: dp, maximumFractionDigits: dp })}`;

export const fmtRate = (n: number | null | undefined) => fmtSigned(n, 1);

export const fmtDec = (n: number | null | undefined, dp = 2) =>
  n === null || n === undefined ? "–" : n.toLocaleString("en-US", { minimumFractionDigits: dp, maximumFractionDigits: dp });

export const fmtPct = (n: number | null | undefined, dp = 1) =>
  n === null || n === undefined ? "–" : `${(n * 100).toFixed(dp)}%`;

export const fmtCompact = (n: number | null | undefined) =>
  n === null || n === undefined
    ? "–"
    : Math.abs(n) >= 1e6
      ? `${(n / 1e6).toFixed(2)}M`
      : Math.abs(n) >= 1e4
        ? `${(n / 1e3).toFixed(0)}k`
        : Math.abs(n) >= 1e3
          ? `${(n / 1e3).toFixed(1)}k`
          : Math.round(n).toString();

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const monthLabel = (ym: string) => {
  const [y, m] = ym.split("-");
  return `${MONTHS[Number(m) - 1] ?? m} ${y}`;
};
export const monthShort = (ym: string) => MONTHS[Number(ym.split("-")[1]) - 1] ?? ym;

/** Human period label: "Apr – Aug 2026", "Jun 2026", "Apr, Jun & Aug 2026". `all` = every month in the data. */
export const periodLabel = (selected: string[] | undefined, all: string[]) => {
  const sel = [...new Set(selected?.length ? selected : all)].sort();
  if (!sel.length) return "No months";
  const isAll = !selected?.length || (sel.length === all.length && sel.every((m, i) => m === [...all].sort()[i]));
  const yr = (ym: string) => ym.slice(0, 4);
  const sameYear = sel.every((m) => yr(m) === yr(sel[0]));
  const name = (ym: string, withYear: boolean) => (withYear ? monthLabel(ym) : monthShort(ym));
  const sorted = [...all].sort();
  const contiguous = sel.every((m, i) => i === 0 || sorted.indexOf(m) === sorted.indexOf(sel[i - 1]) + 1);
  let text: string;
  if (sel.length === 1) text = monthLabel(sel[0]);
  else if (contiguous)
    text = `${name(sel[0], !sameYear)} – ${monthLabel(sel[sel.length - 1])}`;
  else
    text = sameYear
      ? `${sel.slice(0, -1).map(monthShort).join(", ")} & ${monthLabel(sel[sel.length - 1])}`
      : sel.map(monthLabel).join(", ");
  return isAll ? `${text} · all ${sel.length} months` : sel.length > 1 ? `${text} · ${sel.length} months` : text;
};
