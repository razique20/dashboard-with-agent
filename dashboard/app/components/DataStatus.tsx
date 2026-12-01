"use client";
import { useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";

interface Props {
  records: number;
  updatedAt: string; // newest workbook modification time
  fileUpdatedAt: Record<string, string>;
  checkedAt: string;
}

interface Result {
  changed?: boolean;
  from?: string | null;
  to?: string;
  filesChanged?: string[];
  error?: string;
}

const fmtWhen = (iso: string) =>
  new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });

function ago(iso: string, now: number) {
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

/** Header pill: when the data last changed + a manual "check for new data" button. */
export default function DataStatus({ records, updatedAt, fileUpdatedAt, checkedAt }: Props) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [pending, start] = useTransition();
  const [msg, setMsg] = useState<{ tone: "ok" | "new" | "err"; text: string } | null>(null);
  const [now, setNow] = useState<number | null>(null);

  useEffect(() => {
    const tick = () => setNow(Date.now());
    tick();
    const h = setInterval(tick, 30_000);
    return () => clearInterval(h);
  }, []);
  useEffect(() => {
    if (!msg) return;
    const h = setTimeout(() => setMsg(null), msg.tone === "err" ? 8000 : 5000);
    return () => clearTimeout(h);
  }, [msg]);

  const check = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const r = await fetch("/api/refresh", { method: "POST" });
      const j: Result = await r.json();
      if (!r.ok || j.error) setMsg({ tone: "err", text: j.error ?? `Refresh failed (${r.status})` });
      else if (!j.changed) setMsg({ tone: "ok", text: "Already up to date - the workbooks haven't changed." });
      else {
        const files = j.filesChanged?.length ? ` · ${j.filesChanged.map((f) => f.replace(/\.xlsx$/, "")).join(", ")}` : "";
        setMsg({ tone: "new", text: `New data loaded (${j.from ?? "-"} → ${j.to})${files}` });
        start(() => router.refresh()); // re-render the dashboard on the new data, keeping filters
      }
    } catch (e) {
      setMsg({ tone: "err", text: `Refresh failed: ${(e as Error).message}` });
    } finally {
      setBusy(false);
    }
  };

  const working = busy || pending;
  const tip =
    "Workbooks last modified:\n" +
    Object.entries(fileUpdatedAt).map(([f, t]) => `• ${f}: ${fmtWhen(t)}`).join("\n") +
    `\n\nLast checked: ${fmtWhen(checkedAt)}\nThe dashboard also picks up replaced files automatically on the next page load.`;

  return (
    <div className="relative flex items-center gap-2">
      <span className="appbar-pill" title={tip}>
        <span className="live-dot" />
        {records.toLocaleString("en-US")} records
        <span className="opacity-50">·</span>
        <span suppressHydrationWarning>
          Last updated {fmtWhen(updatedAt)}
          {now !== null && <span className="opacity-60"> ({ago(updatedAt, now)})</span>}
        </span>
      </span>
      <button
        className="appbar-pill appbar-btn"
        onClick={check}
        disabled={working}
        aria-label="Check the workbooks for new data"
        title="Check the workbooks for new data"
      >
        <svg viewBox="0 0 16 16" width="12" height="12" className={working ? "animate-spin" : ""} aria-hidden>
          <path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9M13.5 2.5v2.8h-2.8" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        {working ? "Checking…" : "Refresh data"}
      </button>
      {msg && (
        <div role="status" className={`refresh-toast refresh-${msg.tone}`}>
          {msg.text}
        </div>
      )}
    </div>
  );
}
