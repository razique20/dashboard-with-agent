// Token economy for the Groq model. Groq's free tier caps tokens per minute (TPM), and it counts
// prompt tokens + max_completion_tokens of every request against that cap - so we shrink what we
// send instead of failing. The UI still receives the full, uncompacted tool results.
import "server-only";
import type Groq from "groq-sdk";

type Msg = Groq.Chat.ChatCompletionMessageParam;

/** Rough token estimate. JSON and numbers tokenize at ~3 chars/token, prose at ~4; 3.2 is a safe middle. */
export const estTokens = (x: unknown) => Math.ceil((typeof x === "string" ? x : JSON.stringify(x) ?? "").length / 3.2);

/** Keys the model never needs: duplicated elsewhere, internal ids, or derivable. */
const DROP = new Set(["key", "definitions", "dimensions", "data_loaded_at", "channel_share"]);

const round = (n: number) => (Number.isInteger(n) ? n : Math.abs(n) >= 100 ? Math.round(n * 10) / 10 : Math.round(n * 1000) / 1000);
const empty = (v: unknown) =>
  v === null || v === undefined || v === "" || (Array.isArray(v) && !v.length) ||
  (typeof v === "object" && !Array.isArray(v) && !Object.keys(v as object).length);

/**
 * Shrink a tool result for the model:
 *  - drop nulls/empties and keys in DROP, round floats;
 *  - arrays of uniform objects become a table {cols, rows} (no repeated key names);
 *  - long arrays keep the first `cap` items plus a note of how many were omitted.
 */
function shrink(v: unknown, cap: number): unknown {
  if (typeof v === "number") return round(v);
  if (Array.isArray(v)) {
    const items = v.slice(0, cap).map((x) => shrink(x, cap));
    const more = v.length - items.length;
    const objs = items.every((x) => x && typeof x === "object" && !Array.isArray(x));
    if (objs && items.length >= 3) {
      const cols = [...new Set(items.flatMap((x) => Object.keys(x as object)))];
      const rows = items.map((x) => cols.map((c) => (x as Record<string, unknown>)[c] ?? null));
      return more > 0 ? { cols, rows, more_rows_omitted: more } : { cols, rows };
    }
    return more > 0 ? [...items, `…${more} more omitted - narrow with filters/limit`] : items;
  }
  if (v && typeof v === "object") {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) {
      if (DROP.has(k)) continue;
      const s = shrink(x, cap);
      if (!empty(s)) o[k] = s;
    }
    return o;
  }
  return v;
}

/** Compact a tool result to fit `maxTokens`, cutting array lengths harder until it fits. */
export function compactResult(result: unknown, maxTokens: number): string {
  for (const cap of [40, 25, 15, 8, 4]) {
    const s = JSON.stringify(shrink(result, cap));
    if (estTokens(s) <= maxTokens) return s;
  }
  const s = JSON.stringify(shrink(result, 3));
  return s.slice(0, Math.floor(maxTokens * 3.2)) + '…"[truncated: result too large - ask a narrower question or add filters]"';
}

const FOLLOWUPS = /```\s*followups[\s\S]*$/i;

/**
 * Earlier turns are sent as plain text only: user questions and the assistant's final prose (which already
 * restates its numbers and the Basis line). Tool calls/results from earlier turns and the followups block are
 * dropped - the model re-queries if it needs fresh numbers.
 */
export function slimHistory(history: Msg[]): Msg[] {
  const out: Msg[] = [];
  for (const m of history) {
    if (m.role === "tool") continue;
    if (m.role === "assistant") {
      const text = typeof m.content === "string" ? m.content.replace(FOLLOWUPS, "").trim() : "";
      if (!text) continue;
      const prev = out[out.length - 1];
      if (prev?.role === "assistant") prev.content = `${prev.content}\n\n${text}`; // merge multi-round prose
      else out.push({ role: "assistant", content: text });
      continue;
    }
    out.push(m);
  }
  return out;
}

/** Drop the oldest earlier turns (keeping data-refresh notes) until the history fits `maxTokens`. */
export function fitHistory(history: Msg[], maxTokens: number): { msgs: Msg[]; dropped: number } {
  const msgs = [...history];
  let dropped = 0;
  while (msgs.length && estTokens(msgs) > maxTokens) {
    const i = msgs.findIndex((m) => !(m.role === "system" && String(m.content).startsWith("[data refresh]")));
    if (i < 0) break;
    msgs.splice(i, 1);
    // never leave an assistant reply without the question that prompted it
    while (msgs[i] && msgs[i].role === "assistant") msgs.splice(i, 1);
    dropped++;
  }
  return { msgs, dropped };
}

/** Shrink the tool results inside the current turn (newest kept largest) to fit `maxTokens`. */
export function fitTurn(turn: Msg[], maxTokens: number): Msg[] {
  let per = 1500;
  let out = turn;
  while (estTokens(out) > maxTokens && per > 150) {
    const p = per;
    out = turn.map((m) =>
      m.role === "tool" && typeof m.content === "string" && estTokens(m.content) > p
        ? { ...m, content: compactResult(safeParse(m.content), p) }
        : m,
    );
    per = Math.floor(per * 0.6);
  }
  return out;
}

const safeParse = (s: string): unknown => {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
};
