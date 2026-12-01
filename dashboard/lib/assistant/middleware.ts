// Token middleware for the chat route. Runs between the chat endpoint and Groq, and cuts tokens in three places:
//  1. Tool routing   - send only the tool schemas this question needs (3 core tools + intent-matched ones),
//                      chosen once per question so every round of that answer sends the same tools.
//  2. Answer cache   - the same question, at the same point in the chat, on the same data version, is replayed
//                      from memory: 0 tokens.
//  3. Repeat calls   - if the model repeats an identical tool call within one answer, it gets a short reference
//                      instead of the same result again.
// Everything here is local and deterministic; it never calls the model.
import "server-only";
import { createHash } from "crypto";
import type Groq from "groq-sdk";

type Msg = Groq.Chat.ChatCompletionMessageParam;
type Tool = Groq.Chat.ChatCompletionTool;

/* ----------------------------- 1. Tool routing ----------------------------- */

// Always sent: enough to answer any lookup, and get_catalog to resolve labels.
const CORE = ["get_catalog", "query_summary", "query_breakdown"];

const INTENTS: { tools: string[]; match: RegExp }[] = [
  // plain lookups: the core tools are enough
  { tools: [], match: /\bby\b|total|how (many|much)|orders?|channel|mailed|volume|net p\/?l|per 1,?000|breakdown|split|brand|categor|list source|external|internal|coop|sales|refund|response/i },
  { tools: ["rank_segments"], match: /segment|rank|best|worst|top|bottom|winner|loser|scale|pause/i },
  { tools: ["compare_months"], match: /month|april|may|june|july|aug|\bvs\b|versus|compare|trend|over time|declin|grow|chang|2026-\d\d/i },
  { tools: ["get_recommended_actions"], match: /action|recommend|should|first|priorit|next|decid|scale|pause|attention/i },
  { tools: ["simulate_scenario"], match: /what if|what-if|pause|scale|stop|cut|double|half|increase|reduce|move|shift|realloc|instead|impact|cost|postage|print|fulfil|margin|break.?even|absorb|flip/i },
  { tools: ["design_test"], match: /test|real\b|luck|significan|confiden|holdout|a\/b|prove|sample|noise|trust the rate|enough data/i },
  { tools: ["get_data_quality"], match: /quality|missing|unmatched|coverage|duplicate|match|clean|reconcil|gap|reliab/i },
  { tools: ["compare_data_versions", "get_recommended_actions"], match: /changed|refresh|version|new data|update|differen|since/i },
];

export interface ToolChoice { names: Set<string>; all: boolean; reason: string }

/**
 * Pick the tools for this question. Follow-ups ("and in August?") inherit the previous question's intent and the
 * tools the previous answer used. If nothing matches, all tools are sent - routing must never block an answer.
 */
export function pickTools(input: string, history: Msg[], refreshed: boolean): ToolChoice {
  const prevUser = [...history].reverse().find((m) => m.role === "user");
  const text = `${input}\n${typeof prevUser?.content === "string" ? prevUser.content : ""}`;
  const names = new Set(CORE);
  let matched = 0;
  for (const it of INTENTS) if (it.match.test(text)) { it.tools.forEach((t) => names.add(t)); matched++; }
  // tools the previous answer used (the client sends them back in the history)
  for (let i = history.length - 1; i >= 0 && history[i].role !== "user"; i--) {
    const m = history[i];
    if (m.role === "assistant" && "tool_calls" in m) for (const c of m.tool_calls ?? []) names.add(c.function.name);
  }
  if (refreshed) { names.add("compare_data_versions"); names.add("get_recommended_actions"); matched++; }
  if (!matched) return { names, all: true, reason: "no clear intent - all tools sent" };
  return { names, all: false, reason: `${names.size} of the tools sent` };
}

export const selectTools = (all: Tool[], c: ToolChoice) => (c.all ? all : all.filter((t) => !!t.function && c.names.has(t.function.name)));

/** ~tokens of a tool list (schemas are mostly English prose + JSON: ~3.6 chars/token). */
export const toolTokens = (t: Tool[]) => Math.ceil(JSON.stringify(t).length / 3.6);

/* ----------------------------- 2. Answer cache ----------------------------- */

interface Cached { events: Record<string, unknown>[]; turn: Msg[]; tokens: number; at: number }
const CACHE = new Map<string, Cached>();
const CACHE_TTL_MS = 60 * 60_000;
const CACHE_MAX = 50;

/** Same model + data version + chat so far + question = same answer. */
export function answerKey(model: string, dataVersion: string, prior: Msg[], input: string): string {
  return createHash("sha256").update(JSON.stringify([model, dataVersion, prior, input.trim().toLowerCase().replace(/\s+/g, " ")])).digest("hex");
}

export function getCachedAnswer(key: string): Cached | null {
  const c = CACHE.get(key);
  if (!c) return null;
  if (Date.now() - c.at > CACHE_TTL_MS) { CACHE.delete(key); return null; }
  CACHE.delete(key); CACHE.set(key, c); // refresh LRU position
  return c;
}

export function putCachedAnswer(key: string, value: Omit<Cached, "at">) {
  CACHE.set(key, { ...value, at: Date.now() });
  while (CACHE.size > CACHE_MAX) CACHE.delete(CACHE.keys().next().value as string);
}

/** Events worth replaying from a cached answer (not per-request ones like rate-limit notices or meta). */
export const isReplayable = (e: Record<string, unknown>) => e.t !== "meta" && e.t !== "done" && e.t !== "notice" && e.t !== "error";

/* ----------------------------- 3. Repeat tool calls ----------------------------- */

/** Canonical key for a tool call: name + arguments with keys sorted, so {a,b} and {b,a} match. */
export function callKey(name: string, args: unknown): string {
  const canon = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(canon)
      : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon((v as Record<string, unknown>)[k])]))
      : v;
  return `${name}:${JSON.stringify(canon(args))}`;
}
