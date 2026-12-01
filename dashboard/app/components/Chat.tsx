"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import ChatCapabilities from "./ChatCapabilities";

/* ----------------------------- Types ----------------------------- */

interface ToolItem {
  kind: "tool";
  id: string;
  name: string;
  input: unknown;
  status: "running" | "ok" | "error";
  ms?: number;
  query?: string | null;
  result?: unknown;
  error?: string;
  dataVersion?: string;
}
interface TextItem { kind: "text"; text: string }
interface NoticeItem { kind: "notice"; level: "warn" | "info"; text: string }
type Item = ToolItem | TextItem | NoticeItem;

interface UserTurn { role: "user"; text: string }
interface AssistantTurn {
  role: "assistant";
  items: Item[];
  done: boolean;
  error?: string;
  dataVersion?: string;
  model?: string;
  refreshed?: { from: string; to: string; loadedAt: string } | null;
  usage?: { prompt_tokens: number; completion_tokens: number };
  keysUsed?: string[];
  saved?: number; // ~tokens the token middleware avoided sending
  cached?: boolean;
  modelCalls?: number;
}
type Turn = UserTurn | AssistantTurn;

interface Saved { turns: Turn[]; history: unknown[]; knownVersion: string | null }

const STORE = "dm-assistant-chat-groq-v1";

const SUGGESTIONS = [
  "Which segments should we scale and which should we pause? Give the numbers.",
  "How did External lists do in July vs August?",
  "Now only Nutrinova - how many orders did that produce, and through which channels?",
  "What changed in the data, what deserves attention, and which action should we take first?",
];
// show the deeper powers (what-if, cost stress-test, test design) by doing them, not describing them
const DEEPER = [
  "If we pause Coops and move its volume to Internal, what happens to Net P/L?",
  "Add 30 per 1,000 mailed in postage - which list sources still make a profit?",
  "How big a test would prove External's response rate is real?",
];

/* ----------------------------- Helpers ----------------------------- */

interface Followups { provoke: string[]; power: { capability: string; would_do: string; needs?: string } | null }

const FENCE = /```\s*followups/i;

/** Prose without the trailing followups block (also hides a half-streamed block). */
function stripFollowups(text: string): string {
  const m = text.match(FENCE);
  return m ? text.slice(0, m.index).trimEnd() : text;
}

/** Parse the model's followups block; null if absent or malformed. */
function parseFollowups(text: string): Followups | null {
  const m = text.match(FENCE);
  if (!m) return null;
  const body = text.slice(m.index! + m[0].length).replace(/```[\s\S]*$/, "").trim();
  try {
    const j = JSON.parse(body.slice(body.indexOf("{"), body.lastIndexOf("}") + 1));
    const provoke = Array.isArray(j.provoke) ? j.provoke.filter((q: unknown) => typeof q === "string" && q.trim()).slice(0, 3) : [];
    const real = (v: unknown) => typeof v === "string" && !/^(null|none|n\/a|-)?$/i.test(v.trim());
    const pw = j.power && real(j.power.capability) && real(j.power.would_do) ? j.power : null;
    return provoke.length || pw ? { provoke, power: pw } : null;
  } catch {
    return null;
  }
}

function paramChips(name: string, input: unknown): string[] {
  const out: string[] = [];
  if (!input || typeof input !== "object") return out;
  const o = input as Record<string, unknown>;
  const f = (o.filters ?? {}) as Record<string, unknown>;
  for (const [k, v] of Object.entries(f)) if (Array.isArray(v) && v.length) out.push(`${k}: ${v.join(" | ")}`);
  for (const [k, v] of Object.entries(o)) {
    if (k === "filters" || v === undefined || v === null || v === "") continue;
    const fmt = (x: unknown): string =>
      x && typeof x === "object"
        ? "label" in x && "volume_change_pct" in x
          ? `${(x as { label: string }).label} ${Number((x as { volume_change_pct: number }).volume_change_pct) > 0 ? "+" : ""}${(x as { volume_change_pct: number }).volume_change_pct}%`
          : JSON.stringify(x)
        : String(x);
    out.push(`${k}: ${Array.isArray(v) ? v.map(fmt).join(", ") : fmt(v)}`);
  }
  if (!out.length && name !== "get_catalog" && name !== "get_data_quality" && name !== "compare_data_versions") out.push("no filters (all rows)");
  return out;
}

function coverageOf(result: unknown): string[] {
  if (result && typeof result === "object" && Array.isArray((result as { coverage?: unknown }).coverage))
    return (result as { coverage: string[] }).coverage;
  return [];
}

/* ----------------------------- Tool card ----------------------------- */

function ToolCard({ t }: { t: ToolItem }) {
  const chips = paramChips(t.name, t.input);
  const notes = coverageOf(t.result);
  return (
    <details className="toolcard group/tc rounded-md border border-line bg-surface-2/60 text-sm">
      <summary className="flex cursor-pointer list-none flex-wrap items-center gap-2 px-3 py-2">
        <span className={`inline-block h-2 w-2 rounded-full ${t.status === "running" ? "caret" : t.status === "ok" ? "bg-[#4cc38a]" : "bg-[#ec4647]"}`} />
        <span className="font-mono text-[0.8rem] font-semibold">{t.name}</span>
        {chips.map((c) => (
          <span key={c} className="chip bg-surface text-[0.72rem]">{c}</span>
        ))}
        <span className="ml-auto flex items-center gap-2 text-xs text-ink-3">
          {t.status === "running" ? "running…" : t.status === "error" ? "error" : `${t.ms} ms`}
          <span className="group-open/tc:hidden">Show data ▾</span>
          <span className="hidden group-open/tc:inline">Hide ▴</span>
        </span>
      </summary>
      <div className="space-y-2 border-t border-line px-3 py-2">
        {t.query && (
          <div className="text-xs">
            <span className="smallcaps mr-2 text-ink-3">Query</span>
            <a className="font-mono text-ink-2 underline underline-offset-2" href={t.query} target="_blank" rel="noreferrer">GET {t.query}</a>
          </div>
        )}
        <div>
          <div className="smallcaps mb-1 text-xs text-ink-3">Parameters</div>
          <pre className="json rounded border border-line bg-surface p-2">{JSON.stringify(t.input ?? {}, null, 2)}</pre>
        </div>
        <div>
          <div className="smallcaps mb-1 text-xs text-ink-3">Returned data {t.dataVersion && <span className="normal-case">· data version {t.dataVersion}</span>}</div>
          <pre className="json rounded border border-line bg-surface p-2">
            {t.error ?? (t.result === undefined ? "…" : JSON.stringify(t.result, null, 2))}
          </pre>
        </div>
      </div>
      {notes.length > 0 && (
        <ul className="space-y-0.5 border-t border-line bg-warn-wash px-3 py-1.5 text-xs text-warn-ink">
          {notes.map((n) => <li key={n}>⚠ {n}</li>)}
        </ul>
      )}
    </details>
  );
}

/* ----------------------------- Chat ----------------------------- */

export default function Chat() {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [history, setHistory] = useState<unknown[]>([]);
  const [knownVersion, setKnownVersion] = useState<string | null>(null);
  const [current, setCurrent] = useState<{ id: string; loadedAt: string } | null>(null);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const [restored, setRestored] = useState(false); // don't save until the saved chat has been read back

  // restore / persist the conversation for this browser tab
  useEffect(() => {
    try {
      const s = JSON.parse(sessionStorage.getItem(STORE) ?? "null") as Saved | null;
      if (s) {
        // eslint-disable-next-line react-hooks/set-state-in-effect -- one-time restore from sessionStorage
        setTurns(s.turns.map((t) => (t.role === "assistant" && !t.done ? { ...t, done: true, error: t.error ?? "Interrupted" } : t)));
        setHistory(s.history);
        setKnownVersion(s.knownVersion);
      }
    } catch { /* ignore */ }
    setRestored(true);
  }, []);
  useEffect(() => {
    if (restored && !busy) sessionStorage.setItem(STORE, JSON.stringify({ turns, history, knownVersion } satisfies Saved));
  }, [turns, history, knownVersion, busy, restored]);

  // watch the data version so a workbook swap is visible before the next question
  useEffect(() => {
    let stop = false;
    const check = async () => {
      if (document.visibilityState !== "visible") return;
      try {
        const r = await fetch("/api/metrics?view=catalog", { cache: "no-store" });
        const j = await r.json();
        if (!stop && j.data_version) setCurrent({ id: j.data_version, loadedAt: j.data_loaded_at });
      } catch { /* ignore */ }
    };
    check();
    const h = setInterval(check, 8000);
    return () => { stop = true; clearInterval(h); };
  }, []);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [turns]);

  const patchLast = (fn: (t: AssistantTurn) => AssistantTurn) =>
    setTurns((ts) => {
      const last = ts[ts.length - 1];
      if (!last || last.role !== "assistant") return ts;
      return [...ts.slice(0, -1), fn(last)];
    });

  const send = useCallback(async (text: string) => {
    const q = text.trim();
    if (!q || busy) return;
    setInput("");
    setBusy(true);
    setTurns((ts) => [...ts, { role: "user", text: q }, { role: "assistant", items: [], done: false }]);
    const ac = new AbortController();
    abortRef.current = ac;
    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ history, input: q, knownVersion }),
        signal: ac.signal,
      });
      if (!res.ok || !res.body) {
        const j = await res.json().catch(() => ({}));
        throw new Error(j.error ?? `HTTP ${res.status}`);
      }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (!line.trim()) continue;
          const e = JSON.parse(line);
          switch (e.t) {
            case "meta":
              patchLast((t) => ({ ...t, dataVersion: e.dataVersion, model: e.model, refreshed: e.refreshed }));
              break;
            case "text":
              patchLast((t) => {
                const items = [...t.items];
                const last = items[items.length - 1];
                if (last?.kind === "text") items[items.length - 1] = { ...last, text: last.text + e.d };
                else items.push({ kind: "text", text: e.d });
                return { ...t, items };
              });
              break;
            case "iteration_reset":
              patchLast((t) => {
                const items = [...t.items];
                if (items[items.length - 1]?.kind === "text") items.pop();
                return { ...t, items };
              });
              break;
            case "tool_call":
              patchLast((t) => ({ ...t, items: [...t.items, { kind: "tool", id: e.id, name: e.name, input: e.input, status: "running" }] }));
              break;
            case "tool_result":
              patchLast((t) => ({
                ...t,
                items: t.items.map((it) =>
                  it.kind === "tool" && it.id === e.id
                    ? { ...it, status: e.ok ? "ok" : "error", ms: e.ms, query: e.query, result: e.result, error: e.error, dataVersion: e.dataVersion }
                    : it,
                ),
              }));
              break;
            case "notice":
              // Key-rotation / waiting notices replace the previous one instead of piling up.
              patchLast((t) => {
                const last = t.items[t.items.length - 1];
                const n: NoticeItem = { kind: "notice", level: e.level, text: e.text };
                return last?.kind === "notice" && last.level === "info" && e.level === "info"
                  ? { ...t, items: [...t.items.slice(0, -1), n] }
                  : { ...t, items: [...t.items, n] };
              });
              break;
            case "done":
              setHistory(e.history);
              setKnownVersion(e.dataVersion);
              patchLast((t) => ({ ...t, done: true, usage: e.usage, keysUsed: e.keysUsed, saved: e.saved, cached: e.cached, modelCalls: e.modelCalls }));
              break;
            case "error":
              patchLast((t) => ({ ...t, done: true, error: e.text }));
              break;
          }
        }
      }
    } catch (err) {
      const msg = (err as Error).name === "AbortError" ? "Stopped." : (err as Error).message;
      patchLast((t) => ({ ...t, done: true, error: msg }));
    } finally {
      patchLast((t) => (t.done ? t : { ...t, done: true }));
      setBusy(false);
      abortRef.current = null;
    }
  }, [busy, history, knownVersion]);

  const reset = () => {
    abortRef.current?.abort();
    setTurns([]);
    setHistory([]);
    setKnownVersion(null);
    sessionStorage.removeItem(STORE);
  };

  const stale = knownVersion && current && current.id !== knownVersion;

  return (
    <div className="mx-auto flex min-h-[calc(100vh-64px)] max-w-4xl flex-col px-5">
      {/* status strip */}
      <div className="sticky top-0 z-20 -mx-5 flex flex-wrap items-center gap-2 border-b border-line bg-page/90 px-5 py-2 text-xs backdrop-blur">
        <span className="chip">
          <span className="text-ink-3">Data version</span>
          <span className="font-mono">{current?.id ?? "…"}</span>
          {current && <span className="text-ink-3">loaded {new Date(current.loadedAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit" })}</span>}
        </span>
        {stale && (
          <button
            className="chip border-transparent bg-warn-wash text-warn-ink hover:underline"
            onClick={() => send(SUGGESTIONS[3])}
            disabled={busy}
          >
            Workbooks changed ({knownVersion} → {current!.id}) - ask what changed →
          </button>
        )}
        <span className="chip"><span className="text-ink-3">Tools</span> read-only query layer · same definitions as the dashboard</span>
        {turns.length > 0 && (
          <button className="ml-auto text-ink-2 underline underline-offset-2 hover:text-ink" onClick={reset}>New chat</button>
        )}
      </div>

      {/* transcript */}
      <div className="flex-1 space-y-5 py-5">
        {turns.length === 0 && (
          <div className="card space-y-3 p-5">
            <h2>Ask about campaign performance</h2>
            <p className="text-sm text-ink-2">
              Answers come only from the dashboard&apos;s metrics, retrieved through read-only tools. Each tool call shows its
              parameters, the equivalent API query and the data it returned. Filters carry forward to follow-up questions.
            </p>
            <div className="grid gap-2 sm:grid-cols-2">
              {SUGGESTIONS.map((s) => (
                <button key={s} onClick={() => send(s)} className="rounded-md border border-line bg-surface px-3 py-2 text-left text-sm hover:bg-surface-2">
                  {s}
                </button>
              ))}
            </div>
            <div className="power-kicker pt-1">Go deeper - simulations and test design</div>
            <div className="grid gap-2 sm:grid-cols-3">
              {DEEPER.map((s) => (
                <button key={s} onClick={() => send(s)} className="rounded-md border border-line bg-surface px-3 py-2 text-left text-sm hover:bg-surface-2">
                  {s}
                </button>
              ))}
            </div>
          </div>
        )}

        {turns.map((t, i) =>
          t.role === "user" ? (
            <div key={i} className="flex justify-end">
              <div className="max-w-[85%] rounded-lg bg-[#1f2a44] px-4 py-2 text-sm text-[#f4efe4]">{t.text}</div>
            </div>
          ) : (
            <div key={i} className="space-y-2">
              {t.refreshed && (
                <div className="rounded-md border border-[#b8925a] bg-warn-wash px-3 py-2 text-xs text-warn-ink">
                  Data refreshed since the previous answer: version <span className="font-mono">{t.refreshed.from}</span> →{" "}
                  <span className="font-mono">{t.refreshed.to}</span>. The assistant was told earlier figures are from the old version.
                </div>
              )}
              {t.items.map((it, j) =>
                it.kind === "tool" ? (
                  <ToolCard key={it.id} t={it} />
                ) : it.kind === "notice" ? (
                  <div key={j} className={`rounded-md px-3 py-1.5 text-xs ${it.level === "warn" ? "bg-warn-wash text-warn-ink" : "bg-surface-2 text-ink-2"}`}>
                    {it.level === "warn" ? "⚠ " : "↻ "}{it.text}
                  </div>
                ) : !stripFollowups(it.text).trim() ? null : (
                  <div key={j} className="md card px-4 py-3">
                    <ReactMarkdown remarkPlugins={[remarkGfm]}>{stripFollowups(it.text)}</ReactMarkdown>
                  </div>
                ),
              )}
              {!t.done && (
                <div className="flex items-center gap-2 px-1 text-xs text-ink-3"><span className="caret" /> working…</div>
              )}
              {t.error && <div className="rounded-md border border-[#ec4647] px-3 py-2 text-sm text-neg">{t.error}</div>}
              {t.done && !t.error && i === turns.length - 1 && (() => {
                const last = [...t.items].reverse().find((x): x is TextItem => x.kind === "text");
                const f = last ? parseFollowups(last.text) : null;
                return f ? <FollowupsPanel f={f} onAsk={send} busy={busy} /> : null;
              })()}
              {t.done && t.usage && (
                <div className="px-1 text-[0.7rem] text-ink-3">
                  {t.model} · data version {t.dataVersion} · {t.items.filter((x) => x.kind === "tool").length} tool call(s) ·{" "}
                  {t.cached ? "" : t.modelCalls ? `${t.modelCalls} Groq call · ` : ""}
                  {t.cached ? "from cache, 0 tokens" : `${t.usage.prompt_tokens} in / ${t.usage.completion_tokens} out tokens`}
                  {t.saved ? ` · ~${t.saved.toLocaleString("en-US")} tokens saved` : ""}
                  {t.keysUsed?.length ? ` · ${t.keysUsed.join(", ")}` : ""}
                </div>
              )}
            </div>
          ),
        )}
        {/* after the latest answer: what to do next in this chat (collapsed); hidden while an answer is streaming */}
        {turns.length > 0 && !busy && <ChatCapabilities turns={turns} onAsk={send} busy={busy} />}
        <div ref={endRef} />
      </div>

      {/* composer */}
      <form
        className="sticky bottom-0 -mx-5 border-t border-line bg-page/95 px-5 py-3 backdrop-blur"
        onSubmit={(e) => { e.preventDefault(); send(input); }}
      >
        <div className="flex items-end gap-2">
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(input); }
            }}
            rows={2}
            placeholder="Ask about volumes, Net P/L, segments, list sources, orders or channels…  (Enter to send, Shift+Enter for a new line)"
            className="min-h-[3rem] flex-1 resize-y rounded-md border border-line bg-surface px-3 py-2 text-sm outline-none focus:border-ink-3"
          />
          {busy ? (
            <button type="button" onClick={() => abortRef.current?.abort()} className="rounded-md border border-line bg-surface px-4 py-2 text-sm hover:bg-surface-2">
              Stop
            </button>
          ) : (
            <button type="submit" disabled={!input.trim()} className="rounded-md bg-[#1f2a44] px-4 py-2 text-sm text-[#f4efe4] disabled:opacity-40">
              Ask
            </button>
          )}
        </div>
      </form>
    </div>
  );
}

/* ----------------------------- Followups ----------------------------- */

function FollowupsPanel({ f, onAsk, busy }: { f: Followups; onAsk: (q: string) => void; busy: boolean }) {
  return (
    <div className="space-y-2">
      {f.provoke.length > 0 && (
        <div className="card px-4 py-3">
          <div className="power-kicker">Questions worth asking next</div>
          <div className="mt-2 flex flex-col gap-1.5">
            {f.provoke.map((q) => (
              <button key={q} className="provoke" onClick={() => onAsk(q)} disabled={busy}>
                <span aria-hidden className="text-pos">→</span> {q}
              </button>
            ))}
          </div>
        </div>
      )}
      {f.power && (
        <div className="power-box">
          <div className="flex items-center gap-2">
            <span className="power-kicker">If you gave me more power</span>
            <span className="rounded-full border border-line px-2 py-px text-[0.65rem] text-ink-3" title="Needs access to an outside system or data source">needs access</span>
          </div>
          <div className="mt-1 text-sm font-medium">{f.power.capability}</div>
          <p className="mt-0.5 text-sm text-ink-2">{f.power.would_do}</p>
          {f.power.needs && <p className="mt-1 text-xs text-ink-3">Would need: {f.power.needs}</p>}
        </div>
      )}
    </div>
  );
}
