// Chat endpoint for the analytics assistant (Groq, OpenAI-compatible tool calling).
// POST { history: ChatCompletionMessageParam[], input: string, knownVersion?: string }
// Streams NDJSON events: meta | text | tool_call | tool_result | iteration_reset | notice | done | error
// The model only sees data through the read-only tools in lib/assistant/tools.ts.
// API keys rotate: when a key hits a rate limit (or is rejected) the next key is used.
import Groq from "groq-sdk";
import { getDataset } from "@/lib/data";
import { recordSnapshot } from "@/lib/snapshots";
import { executeTool, isInputError, TOOLS } from "@/lib/assistant/tools";
import { SYSTEM_PROMPT } from "@/lib/assistant/prompt";
import { accountOf, acquire, bench, keyCount, limitOf, maskKey, paceWaitMs, poolStatus, recordSpend, retryAfterMs } from "@/lib/assistant/keys";
import { compactResult, estTokens, fitHistory, fitTurn, slimHistory } from "@/lib/assistant/compact";
import { CONTEXT_PREFIX, lastContext, planQuestion } from "@/lib/assistant/planner";
import { answerKey, callKey, getCachedAnswer, isReplayable, pickTools, putCachedAnswer, selectTools, toolTokens } from "@/lib/assistant/middleware";

type Msg = Groq.Chat.ChatCompletionMessageParam;
type Emit = (e: Record<string, unknown>) => void;

const MODEL = process.env.GROQ_MODEL ?? "openai/gpt-oss-120b";
const MAX_ITERATIONS = 10;
// Single-call mode (default): the server plans and runs the tools itself, then makes ONE Groq call to write the answer.
// Set ASSISTANT_SINGLE_CALL=0 to go back to the agent loop (the model picks tools; 2-3 calls per question).
const SINGLE_CALL = process.env.ASSISTANT_SINGLE_CALL !== "0";
const SINGLE_CALL_NOTE = `## Single-call mode (overrides "Powers you have")
The server already ran the read-only tools for this question. Their calls, parameters and results are in the [data] message. You have NO tools now - never output a tool call. Answer only from that data, using the same rules (numbers only from results, rate + volume, So what, Basis, followups block).
State the planner notes in [data] that matter (carried-forward filters, scenario assumptions, illustrative costs). If the data does not cover the question, say exactly what is missing and put the precise question to ask next in "provoke" - asking it will run the right tool.`;
const MAX_WAIT_MS = 65_000; // if every key is cooling down, wait at most this long (a per-minute limit always clears in 60s)
const FAILOVER_BUDGET_MS = 100_000; // total time spent rotating/waiting before giving up on one request
const TOOL_RESULT_TOKENS = 1500; // max tokens of one tool result sent to the model (UI gets the full result)

// Groq counts prompt tokens + max_completion_tokens against the tokens-per-minute (TPM) cap, so every request is
// sized to fit. The cap defaults to the free tier's 8k and is learned from Groq's own error message when it differs.
let tpmLimit = Number(process.env.GROQ_TPM_LIMIT) || 8000;
const learnLimit = (e: InstanceType<typeof Groq.APIError>) => {
  const m = String(e.message).match(/Limit\s+(\d+)/i);
  if (m && Number(m[1]) >= 1000) tpmLimit = Number(m[1]);
};

// Groq validates tool arguments against the schema on its side and fails the WHOLE request on any violation
// (e.g. limit: 1000 when maximum is 100). So hard numeric bounds are sent as description hints only, and the tool
// executor clamps the values instead - an out-of-range number becomes a capped answer, not a failed chat.
const BOUND_KEYS = ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "minItems", "maxItems", "pattern"] as const;
function loosen(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(loosen);
  if (!schema || typeof schema !== "object") return schema;
  const src = schema as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const hints: string[] = [];
  for (const [k, v] of Object.entries(src)) {
    if ((BOUND_KEYS as readonly string[]).includes(k)) {
      hints.push(k === "pattern" ? "format YYYY-MM" : `${k.replace("Items", " items")} ${v}`);
    } else if (k === "enum" && Array.isArray(v) && v.every((x) => typeof x === "number")) {
      hints.push(`one of ${v.join(", ")}`); // numeric enums are snapped to the nearest valid value server-side
    } else out[k] = loosen(v);
  }
  if (hints.length) out.description = [src.description, `(${hints.join(", ")})`].filter(Boolean).join(" ");
  return out;
}

const tools: Groq.Chat.ChatCompletionTool[] = TOOLS.map((t) => ({
  type: "function",
  function: { name: t.name, description: t.description, parameters: loosen(t.input_schema) as Record<string, unknown> },
}));

/** Groq's "tool call validation failed" / tool_use_failed: the model produced arguments Groq refused to forward. */
const isToolUseFailed = (e: unknown): e is InstanceType<typeof Groq.APIError> =>
  e instanceof Groq.APIError && e.status === 400 && /tool_use_failed|tool call validation|failed to call a function|parameters for tool/i.test(String(e.message));

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((res, rej) => {
    const h = setTimeout(res, ms);
    signal.addEventListener("abort", () => { clearTimeout(h); rej(new Error("aborted")); }, { once: true });
  });

class FatalError extends Error {}
class TooLargeError extends Error {}

/** Open a streaming completion, failing over across API keys on rate limits / rejected keys. */
async function openStream(messages: Msg[], maxOut: number, emit: Emit, signal: AbortSignal, sendTools: Groq.Chat.ChatCompletionTool[]) {
  const n = keyCount();
  if (!n) throw new FatalError("No Groq API keys configured. Add GROQ_API_KEYS=key1,key2,key3 to dashboard/.env.local and restart `npm run dev`.");
  const deadline = Date.now() + FAILOVER_BUDGET_MS;
  // pacing: if this request would push the last minute over the TPM limit, wait the few seconds needed instead of
  // sending it into a guaranteed 429
  const charge = estTokens(messages) + maxOut + (sendTools.length ? Math.ceil(JSON.stringify(sendTools).length / 3.6) : 0);
  const pace = paceWaitMs(charge, tpmLimit);
  if (pace > 0) {
    emit({ t: "notice", level: "info", text: `Pacing: waiting ${Math.ceil(pace / 1000)}s so this request stays under the ${tpmLimit.toLocaleString("en-US")} tokens/min limit…` });
    await sleep(pace, signal);
  }
  for (let attempt = 0; attempt < n * 12 && Date.now() < deadline; attempt++) {
    const k = acquire();
    if ("waitMs" in k) {
      if (k.waitMs > MAX_WAIT_MS)
        throw new FatalError(
          `All ${n} Groq key(s) are cooling down (${[...new Set(poolStatus().map((p) => p.lastIssue ?? "busy"))].join("; ")}). ` +
          `The first frees up in ~${Math.ceil(k.waitMs / 1000)}s - try again then. Keys from the same Groq account share one limit, ` +
          "so only a key from a different account adds capacity.",
        );
      emit({ t: "notice", level: "info", text: `All ${n} key(s) are rate-limited - waiting ${Math.ceil(k.waitMs / 1000)}s for one to reset…` });
      await sleep(k.waitMs + 250, signal);
      continue;
    }
    try {
      const client = new Groq({ apiKey: k.key, maxRetries: 0, timeout: 60_000 });
      const stream = await client.chat.completions.create(
        { model: MODEL, messages, ...(sendTools.length ? { tools: sendTools, tool_choice: "auto" as const } : {}), temperature: 0.2, max_completion_tokens: maxOut, stream: true },
        { signal },
      );
      return { stream, keyIndex: k.index, settle: recordSpend(charge) };
    } catch (e) {
      if (!(e instanceof Groq.APIError) || e.status === undefined) throw e;
      const s = e.status;
      if (s === 429 || s === 503) {
        const ms = retryAfterMs(e.headers, 60_000);
        learnLimit(e);
        const lim = limitOf(e.message);
        if (lim?.daily) bench(k.index, ms, `daily limit reached: ${lim.kind}`, accountOf(e.message));
        else bench(k.index, ms, `rate limited (${s})${lim ? `: ${lim.kind}` : ""}`, accountOf(e.message));
        emit({ t: "notice", level: "info", text: `${maskKey(k.index)} hit ${lim ? `the ${lim.kind.split(" - ")[0]} limit` : "its rate limit"} (resets in ~${Math.ceil(ms / 1000)}s)${accountOf(e.message) ? " - keys on the same Groq account share this limit" : ""}.` });
        continue;
      }
      if (s === 401 || s === 403) {
        bench(k.index, 60 * 60_000, `rejected (${s})`);
        emit({ t: "notice", level: "warn", text: `${maskKey(k.index)} was rejected (${s}: invalid or revoked) - switching to the next key.` });
        continue;
      }
      if (s === 413 || (s === 400 && /context|too large|reduce the length/i.test(e.message))) { learnLimit(e); throw new TooLargeError(e.message); }
      if (s === 404) throw new FatalError(`Groq model "${MODEL}" was not found. Set GROQ_MODEL in .env.local to a model your keys can use.`);
      throw e;
    }
  }
  throw new FatalError(`Could not get a usable Groq key within ${FAILOVER_BUDGET_MS / 1000}s - all ${n} key(s) keep hitting their per-minute limits. Wait a minute and ask again, or add another key.`);
}

/** The useful part of a Groq 400, e.g. "/limit: maximum: got 1,000, want 100". */
function shortGroqError(e: InstanceType<typeof Groq.APIError>): string {
  const m = String(e.message);
  return (m.match(/parameters for tool[\s\S]*/i)?.[0] ?? m).replace(/\s+/g, " ").slice(0, 300);
}
const toolFixHint = (e: InstanceType<typeof Groq.APIError>) =>
  `[tool call rejected] Your previous tool call was rejected by the API and not run: ${shortGroqError(e)}. ` +
  "Call the tool again with arguments inside the ranges given in its parameter descriptions (e.g. limit at most 100); " +
  "omit optional parameters you are unsure of.";

interface CallAcc { id: string; name: string; args: string }

/** Only our own refresh notes may come back from the client as system messages. */
function keepFromClient(m: Msg | undefined): boolean {
  if (!m || typeof m !== "object") return false;
  if (m.role !== "system") return true;
  return typeof m.content === "string" && (m.content.startsWith("[data refresh]") || m.content.startsWith(CONTEXT_PREFIX));
}

export async function POST(req: Request) {
  let body: { history?: Msg[]; input?: string; knownVersion?: string | null };
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "invalid JSON body" }, { status: 400 });
  }
  const input = (body.input ?? "").trim();
  if (!input) return Response.json({ error: "input is required" }, { status: 400 });
  const history: Msg[] = Array.isArray(body.history) ? body.history.filter(keepFromClient) : [];

  const enc = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const recorded: Record<string, unknown>[] = []; // this answer's events, kept for the answer cache
      const emit: Emit = (e) => {
        if (isReplayable(e)) recorded.push(e);
        controller.enqueue(enc.encode(JSON.stringify(e) + "\n"));
      };
      // Earlier turns go as plain prose only; this turn's messages are kept in full (tool results already compacted).
      const prior: Msg[] = slimHistory(history);
      const turn: Msg[] = [{ role: "user", content: input }];
      // token middleware: only the tools this question needs (widened to all if the model asks for another one)
      let toolChoice = pickTools(input, history, false);
      let sendTools = selectTools(tools, toolChoice);
      const allToolTokens = toolTokens(tools);
      let savedTokens = 0; // estimate, reported to the UI
      const fixedTokens = () => Math.ceil(SYSTEM_PROMPT.length / 3.6) + toolTokens(sendTools) + 50; // mostly English prose: ~3.6+ chars/token
      let squeeze = 1; // drops to 0.75, 0.5 ... after each 413 to pack requests tighter
      let trimmedNoted = false;

      /** Build the smallest faithful request that fits the TPM cap; returns messages + output allowance. */
      const build = () => {
        const maxOut = Math.max(700, Math.min(1300, Math.floor(tpmLimit * 0.18 * squeeze)));
        const room = Math.floor((tpmLimit - maxOut) * 0.92 * squeeze) - fixedTokens(); // 8% safety for estimate error
        const turnBudget = Math.max(600, Math.floor(room * 0.75));
        const t = fitTurn(turn, turnBudget);
        const h = fitHistory(prior, Math.max(0, room - estTokens(t)));
        if (h.dropped && !trimmedNoted) {
          trimmedNoted = true;
          emit({ t: "notice", level: "info", text: `Older parts of this chat were left out to fit the model's per-minute token limit (${h.dropped} message(s)). Filters stated in recent answers still carry forward.` });
        }
        // a one-off correction after Groq rejected malformed tool arguments; not kept in the chat history
        const fix: Msg[] = repairHint ? [{ role: "system", content: repairHint }] : [];
        return { messages: [{ role: "system", content: SYSTEM_PROMPT } as Msg, ...h.msgs, ...t, ...fix], maxOut };
      };
      let repairHint: string | null = null;
      const usage = { prompt_tokens: 0, completion_tokens: 0 };
      const keysUsed = new Set<number>();

      try {
        // Detect a workbook refresh since the client's last answer and tell the model.
        const ds = getDataset();
        const snap = recordSnapshot(ds);
        const refreshed = body.knownVersion && body.knownVersion !== snap.id
          ? { from: body.knownVersion, to: snap.id, loadedAt: ds.loadedAt }
          : null;
        if (refreshed) {
          turn.unshift({
            role: "system",
            content:
              `[data refresh] The workbooks were replaced since the previous answer. Data version ${refreshed.from} -> ${refreshed.to} ` +
              `(loaded ${refreshed.loadedAt}). Figures quoted earlier in this conversation are from ${refreshed.from}. ` +
              `Call compare_data_versions with from_version "${refreshed.from}" when explaining what changed.`,
          });
        }
        emit({ t: "meta", dataVersion: snap.id, loadedAt: ds.loadedAt, model: MODEL, refreshed, keys: keyCount() });

        // answer cache: same question at the same point in the chat on the same data version -> replay, 0 tokens
        const cacheKey = answerKey(MODEL, snap.id, prior, input);
        const hit = refreshed ? null : getCachedAnswer(cacheKey);
        if (hit) {
          emit({ t: "notice", level: "info", text: `Answered from cache - same question on the same data version (${snap.id}), 0 tokens used.` });
          for (const e of hit.events) emit(e);
          emit({ t: "done", history: [...prior, ...hit.turn], usage: { prompt_tokens: 0, completion_tokens: 0 }, dataVersion: snap.id, keysUsed: [], saved: hit.tokens, cached: true });
          return;
        }
        if (refreshed) { toolChoice = pickTools(input, history, true); sendTools = selectTools(tools, toolChoice); }
        const seenCalls = new Map<string, string>(); // repeat tool calls within this answer -> call id

        if (SINGLE_CALL) {
          // 1. plan + run the tools locally (no model call)
          const plan = planQuestion(input, lastContext(history), refreshed ? refreshed.from : null);
          emit({ t: "notice", level: "info", text: `Planned locally: ${plan.calls.length} tool call(s), then 1 model call.${plan.notes.length ? " " + plan.notes.join(" ") : ""}` });
          const ran: { name: string; input: unknown; result?: unknown; error?: string }[] = [];
          plan.calls.forEach((c, j) => {
            const id = `plan_${j}`;
            emit({ t: "tool_call", id, name: c.name, input: c.input });
            const t0 = performance.now();
            try {
              const r = executeTool(c.name, c.input);
              emit({ t: "tool_result", id, ok: true, ms: Math.round(performance.now() - t0), query: r.query, dataVersion: r.dataVersion, result: r.result });
              ran.push({ name: c.name, input: c.input, result: r.result });
            } catch (e) {
              const error = `${isInputError(e) ? "Invalid input" : "Tool failed"}: ${(e as Error).message}`;
              emit({ t: "tool_result", id, ok: false, ms: Math.round(performance.now() - t0), error });
              ran.push({ name: c.name, input: c.input, error });
            }
          });
          savedTokens += allToolTokens; // no tool schemas sent at all

          // 2. one model call: prompt + history + question + the results
          const once = async () => {
            const maxOut = Math.max(700, Math.min(1300, Math.floor(tpmLimit * 0.18 * squeeze)));
            const room = Math.floor((tpmLimit - maxOut) * 0.92 * squeeze) - Math.ceil((SYSTEM_PROMPT.length + SINGLE_CALL_NOTE.length) / 3.6) - 50;
            const per = Math.max(250, Math.floor((room * 0.65) / Math.max(1, ran.length)));
            const data = "[data] Tool results for this question - already run, read-only, dashboard metric definitions.\n" +
              (plan.notes.length ? `Planner notes: ${plan.notes.join(" ")}\n` : "") +
              ran.map((r, j) => `\n### ${j + 1}. ${r.name} ${JSON.stringify(r.input)}\n${r.error ? JSON.stringify({ error: r.error }) : compactResult(r.result, per)}`).join("\n");
            const h = fitHistory(prior, Math.max(0, room - estTokens(data) - estTokens(turn)));
            if (h.dropped && !trimmedNoted) {
              trimmedNoted = true;
              emit({ t: "notice", level: "info", text: `Older parts of this chat were left out to fit the model's per-minute token limit (${h.dropped} message(s)).` });
            }
            const messages: Msg[] = [
              { role: "system", content: SYSTEM_PROMPT }, { role: "system", content: SINGLE_CALL_NOTE },
              ...h.msgs, ...turn, { role: "system", content: data },
              ...(repairHint ? [{ role: "system" as const, content: repairHint }] : []),
            ];
            return openStream(messages, maxOut, emit, req.signal, []);
          };
          let content = "";
          for (let attempt = 0; ; attempt++) {
            let opened: Awaited<ReturnType<typeof openStream>>;
            try {
              opened = await once();
            } catch (e) {
              if (e instanceof TooLargeError && squeeze >= 0.3) { squeeze *= 0.6; emit({ t: "notice", level: "info", text: "Request was over the per-minute token limit - compacting the data and retrying…" }); continue; }
              if (isToolUseFailed(e) && attempt < 1) { repairHint = "[no tools] You tried to call a tool. Tools are not available in this mode - answer from the [data] message only."; continue; }
              throw e;
            }
            keysUsed.add(opened.keyIndex);
            try {
              let finish: string | null = null;
              for await (const chunk of opened.stream) {
                const u = chunk.x_groq?.usage;
                if (u) { usage.prompt_tokens += u.prompt_tokens ?? 0; usage.completion_tokens += u.completion_tokens ?? 0; opened.settle((u.prompt_tokens ?? 0) + (u.completion_tokens ?? 0)); }
                const ch = chunk.choices[0];
                if (!ch) continue;
                if (ch.delta.content) { content += ch.delta.content; emit({ t: "text", d: ch.delta.content }); }
                if (ch.finish_reason) finish = ch.finish_reason;
              }
              if (finish === "length") emit({ t: "notice", level: "warn", text: "The answer hit the output limit and was cut short." });
              break;
            } catch (e) {
              const retryable = e instanceof Groq.APIError && (e.status === 429 || isToolUseFailed(e));
              if (!retryable || attempt >= 2) throw e;
              if (e.status === 429) bench(opened.keyIndex, retryAfterMs(e.headers), "rate limited (429)", accountOf(e.message));
              else repairHint = "[no tools] You tried to call a tool. Tools are not available in this mode - answer from the [data] message only.";
              content = "";
              emit({ t: "iteration_reset" });
            }
          }
          turn.push({ role: "assistant", content });
          turn.push({ role: "system", content: CONTEXT_PREFIX + JSON.stringify({ filters: plan.filters }) }); // for the next follow-up
          const clean = !refreshed && ran.every((r) => !r.error);
          if (clean) putCachedAnswer(cacheKey, { events: recorded, turn, tokens: usage.prompt_tokens + usage.completion_tokens });
          emit({ t: "done", history: [...prior, ...turn], usage, dataVersion: snap.id, keysUsed: [...keysUsed].map(maskKey), saved: savedTokens, tools: plan.calls.map((c) => c.name), modelCalls: 1 });
          return;
        }

        let malformedRetries = 0;
        const widen = () => { if (!toolChoice.all) { toolChoice = { ...toolChoice, all: true }; sendTools = tools; } };
        for (let i = 0; i < MAX_ITERATIONS; i++) {
          let opened: Awaited<ReturnType<typeof openStream>>;
          try {
            const r = build();
            opened = await openStream(r.messages, r.maxOut, emit, req.signal, sendTools);
            savedTokens += allToolTokens - toolTokens(sendTools);
          } catch (e) {
            if (isToolUseFailed(e) && malformedRetries++ < 2) { repairHint = toolFixHint(e); widen(); emit({ t: "iteration_reset" }); i--; continue; }
            if (!(e instanceof TooLargeError)) throw e;
            if (squeeze < 0.3) throw new FatalError(
              `Even after compacting, this question needs more than the model's ${tpmLimit.toLocaleString("en-US")} tokens-per-minute limit. ` +
              "Ask for one view at a time (e.g. one month or one list source), or start a new chat.");
            squeeze *= 0.6;
            emit({ t: "notice", level: "info", text: `Request was over the model's ${tpmLimit.toLocaleString("en-US")} tokens/min limit - compacting the data sent and retrying…` });
            i--;
            continue;
          }
          const { stream: s, keyIndex } = opened;
          keysUsed.add(keyIndex);

          let content = "";
          const calls: CallAcc[] = [];
          let finish: string | null = null;
          try {
            for await (const chunk of s) {
              const u = chunk.x_groq?.usage;
              if (u) { usage.prompt_tokens += u.prompt_tokens ?? 0; usage.completion_tokens += u.completion_tokens ?? 0; opened.settle((u.prompt_tokens ?? 0) + (u.completion_tokens ?? 0)); }
              const ch = chunk.choices[0];
              if (!ch) continue;
              if (ch.delta.content) { content += ch.delta.content; emit({ t: "text", d: ch.delta.content }); }
              for (const tc of ch.delta.tool_calls ?? []) {
                const c = (calls[tc.index] ??= { id: "", name: "", args: "" });
                if (tc.id) c.id = tc.id;
                if (tc.function?.name) c.name += tc.function.name;
                if (tc.function?.arguments) c.args += tc.function.arguments;
              }
              if (ch.finish_reason) finish = ch.finish_reason;
            }
          } catch (e) {
            // A rate limit can land mid-stream; Groq also rejects malformed tool calls mid-stream (400 tool_use_failed).
            if (e instanceof Groq.APIError && e.status === 429) {
              bench(keyIndex, retryAfterMs(e.headers), "rate limited (429)", accountOf(e.message));
              emit({ t: "notice", level: "info", text: `${maskKey(keyIndex)} hit its rate limit mid-answer - retrying on the next key.` });
              emit({ t: "iteration_reset" });
              i--;
              continue;
            }
            if (e instanceof Groq.APIError && e.status === 400 && malformedRetries++ < 2) {
              // retry with the validation error spelled out, so the model fixes the arguments instead of repeating them
              repairHint = toolFixHint(e);
              widen(); // it may have wanted a tool the router left out
              emit({ t: "notice", level: "info", text: "The model sent invalid tool arguments - asking it to correct them and retrying…" });
              emit({ t: "iteration_reset" });
              i--;
              continue;
            }
            throw e;
          }
          repairHint = null;

          const toolCalls = calls.filter((c) => c && c.name).map((c, j) => ({ ...c, id: c.id || `call_${i}_${j}` }));
          turn.push({
            role: "assistant",
            content: content || null,
            ...(toolCalls.length
              ? { tool_calls: toolCalls.map((c) => ({ id: c.id, type: "function" as const, function: { name: c.name, arguments: c.args || "{}" } })) }
              : {}),
          });
          if (finish === "length") emit({ t: "notice", level: "warn", text: "The answer hit the output limit and was cut short." });
          if (!toolCalls.length) break;

          for (const c of toolCalls) {
            let parsed: unknown;
            try {
              parsed = c.args.trim() ? JSON.parse(c.args) : {};
            } catch {
              parsed = undefined;
            }
            emit({ t: "tool_call", id: c.id, name: c.name, input: parsed ?? c.args });
            const t0 = performance.now();
            let out: string;
            try {
              if (parsed === undefined) throw new Error(`arguments were not valid JSON: ${c.args.slice(0, 200)}`);
              const r = executeTool(c.name, parsed);
              emit({ t: "tool_result", id: c.id, ok: true, ms: Math.round(performance.now() - t0), query: r.query, dataVersion: r.dataVersion, result: r.result });
              out = compactResult(r.result, TOOL_RESULT_TOKENS);
              const k = callKey(c.name, parsed), prev = seenCalls.get(k);
              if (prev) { savedTokens += estTokens(out); out = JSON.stringify({ same_result_as_call: prev, note: "identical call - see that result above" }); }
              else seenCalls.set(k, c.id);
            } catch (e) {
              const message = isInputError(e) || parsed === undefined ? `Invalid input: ${(e as Error).message}` : `Tool failed: ${(e as Error).message}`;
              emit({ t: "tool_result", id: c.id, ok: false, ms: Math.round(performance.now() - t0), error: message });
              out = JSON.stringify({ error: message });
            }
            turn.push({ role: "tool", tool_call_id: c.id, content: out });
          }
          if (i === MAX_ITERATIONS - 1) emit({ t: "notice", level: "warn", text: "Stopped after too many tool rounds." });
        }

        // cache only clean answers (no refresh note in the turn, no tool errors)
        const clean = !refreshed && !recorded.some((e) => e.t === "tool_result" && e.ok === false);
        if (clean) putCachedAnswer(cacheKey, { events: recorded, turn, tokens: usage.prompt_tokens + usage.completion_tokens });
        emit({ t: "done", history: [...prior, ...turn], usage, dataVersion: snap.id, keysUsed: [...keysUsed].map(maskKey), saved: savedTokens, tools: toolChoice.all ? "all" : [...toolChoice.names] });
      } catch (err) {
        let text = (err as Error).message;
        if (isToolUseFailed(err))
          text = "The model kept sending tool arguments the API rejected, so this answer was stopped. " +
            "Try rephrasing the question more specifically (e.g. name the month or list source). " +
            `Details: ${shortGroqError(err)}`;
        else if (err instanceof Groq.APIError) text = `Groq API error ${err.status ?? ""}: ${text}`;
        if (!req.signal.aborted) emit({ t: "error", text });
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no" },
  });
}
