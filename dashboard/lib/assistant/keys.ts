// Groq API key pool with failover.
// Keys come from GROQ_API_KEYS (comma/space/newline separated) or GROQ_API_KEY_1..9 or GROQ_API_KEY.
// We stay on one key until it hits a rate limit (or is rejected), then move to the next key
// that isn't cooling down. State is process-wide, so later requests keep using the working key.
import "server-only";

interface KeyState { key: string; cooldownUntil: number; reason: string | null; account: string | null }

let pool: KeyState[] | null = null;
let cursor = 0;

function load(): KeyState[] {
  if (pool) return pool;
  const raw = [
    process.env.GROQ_API_KEYS ?? "",
    ...Array.from({ length: 9 }, (_, i) => process.env[`GROQ_API_KEY_${i + 1}`] ?? ""),
    process.env.GROQ_API_KEY ?? "",
  ].join(",");
  const keys = [...new Set(raw.split(/[\s,;]+/).map((k) => k.trim()).filter(Boolean))];
  pool = keys.map((key) => ({ key, cooldownUntil: 0, reason: null, account: null }));
  return pool;
}

export const keyCount = () => load().length;
export const maskKey = (i: number) => `key #${i + 1} (…${load()[i]?.key.slice(-4) ?? "????"})`;

/** The current key if usable, else the next usable one; or how long until one frees up. */
export function acquire(): { index: number; key: string } | { waitMs: number } {
  const p = load();
  if (!p.length) return { waitMs: Infinity };
  const now = Date.now();
  for (let step = 0; step < p.length; step++) {
    const i = (cursor + step) % p.length;
    if (p[i].cooldownUntil <= now) {
      cursor = i;
      return { index: i, key: p[i].key };
    }
  }
  return { waitMs: Math.min(...p.map((k) => k.cooldownUntil)) - now };
}

/**
 * Bench a key (rate-limited or rejected) and advance to the next one. Groq limits are per ACCOUNT, not per key:
 * when the error names the account, every key known to belong to it is benched too, so we don't burn requests
 * trying keys that are guaranteed to fail.
 */
export function bench(index: number, ms: number, reason: string, account?: string | null) {
  const p = load();
  if (!p[index]) return;
  if (account) p[index].account = account;
  const acct = p[index].account;
  for (const k of p) {
    if (k !== p[index] && !(acct && k.account === acct)) continue;
    k.cooldownUntil = Math.max(k.cooldownUntil, Date.now() + ms);
    k.reason = reason;
  }
  if (cursor === index) cursor = (index + 1) % p.length;
}

/** The Groq account named in an error message ("... in organization `org_x` ..."), or null. */
export const accountOf = (message: string) => message.match(/organization\s*`?(org_[A-Za-z0-9]+)/)?.[1] ?? null;

/** Which limit a 429 hit, e.g. "tokens per minute (TPM): Limit 8000, Used 7402, Requested 1650". */
export function limitOf(message: string): { kind: string; daily: boolean } | null {
  const m = message.match(/(tokens|requests) per (minute|day) \((\w+)\)(?::\s*(Limit \d+, Used \d+, Requested \d+))?/i);
  return m ? { kind: `${m[1]} per ${m[2]} (${m[3]})${m[4] ? ` - ${m[4]}` : ""}`, daily: /day/i.test(m[2]) } : null;
}

/* ---------- pacing: stay under the per-minute token limit instead of hitting it ---------- */
// Groq counts prompt tokens + max_completion_tokens against TPM, shared by every key on the same account.
const spent: { at: number; tokens: number }[] = [];
const WINDOW_MS = 60_000;
const recent = (now: number) => {
  while (spent.length && now - spent[0].at > WINDOW_MS) spent.shift();
  return spent.reduce((a, x) => a + x.tokens, 0);
};

/** How long to wait before sending `tokens` so the last minute stays under `limit` (0 = send now). */
export function paceWaitMs(tokens: number, limit: number): number {
  const now = Date.now();
  let used = recent(now);
  if (used + tokens <= limit) return 0;
  for (const x of spent) { // the earliest moment enough old spend has left the window
    used -= x.tokens;
    if (used + tokens <= limit) return Math.max(0, x.at + WINDOW_MS - now) + 250;
  }
  return 0; // a single request bigger than the limit: send it and let the 413 path compact it
}

/** Record a request's token charge; returns a function to correct it once real usage is known. */
export function recordSpend(tokens: number): (actual: number) => void {
  const entry = { at: Date.now(), tokens };
  spent.push(entry);
  return (actual) => { if (actual > 0) entry.tokens = actual; };
}

export function poolStatus() {
  const now = Date.now();
  return load().map((k, i) => ({
    key: maskKey(i),
    active: i === cursor,
    available: k.cooldownUntil <= now,
    cooldownSeconds: Math.max(0, Math.ceil((k.cooldownUntil - now) / 1000)),
    lastIssue: k.reason,
  }));
}

/** Parse Groq's retry hints: retry-after (seconds) or x-ratelimit-reset-* ("7.66s", "2m59.56s"). */
export function retryAfterMs(headers: Headers | undefined, fallbackMs = 60_000): number {
  if (!headers) return fallbackMs;
  const ra = headers.get("retry-after");
  if (ra && !Number.isNaN(Number(ra))) return Math.max(1000, Number(ra) * 1000);
  const parse = (v: string | null) => {
    if (!v) return null;
    const m = v.match(/(?:(\d+)h)?(?:(\d+)m(?!s))?(?:([\d.]+)s)?(?:([\d.]+)ms)?/);
    if (!m) return null;
    const ms = (+(m[1] ?? 0)) * 3.6e6 + (+(m[2] ?? 0)) * 6e4 + (+(m[3] ?? 0)) * 1e3 + (+(m[4] ?? 0));
    return ms > 0 ? ms : null;
  };
  // Wait for the limit that is actually exhausted. The requests-per-DAY counter refills slowly, so its reset is
  // always minutes away even with hundreds of requests left - using it for a per-minute token hit over-waits.
  const remReq = Number(headers.get("x-ratelimit-remaining-requests") ?? NaN);
  const tok = parse(headers.get("x-ratelimit-reset-tokens")), req = parse(headers.get("x-ratelimit-reset-requests"));
  if (remReq === 0 && req) return Math.max(1000, req);
  if (tok) return Math.max(1000, tok);
  return req ? Math.max(1000, Math.min(req, 60_000)) : fallbackMs;
}
