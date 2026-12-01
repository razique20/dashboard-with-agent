"use client";
// "What I can do next": next steps built from the numbers the LATEST answer actually returned (its tool results) -
// e.g. the biggest loss-maker it found becomes "simulate pausing it", a high rate on thin volume becomes "size a test".
// Computed in the browser from data already on the page - no model call.
import { fmtInt, fmtSigned } from "@/lib/format";

interface ToolLike { kind: string; name?: string; input?: unknown; result?: unknown; status?: string }
interface TurnLike { role: "user" | "assistant"; text?: string; items?: ToolLike[] }

interface Step { id: string; title: string; why: string; ask: string }

const THRESHOLD = 10_000; // same ranking threshold as the dashboard
const SIM_DIMS = ["segment", "list_source", "brand", "category", "month"];
const dimName = (d: string) => d.replace("_", " ");

interface Group { label: string; dim: string; mailed: number; net_pl: number; per1k: number | null }

type Rec = Record<string, unknown>;
const isObj = (v: unknown): v is Rec => !!v && typeof v === "object" && !Array.isArray(v);
const numOr = (v: unknown, d: number | null = null) => (typeof v === "number" && Number.isFinite(v) ? v : d);
const rate = (g: Group) => `${fmtSigned(g.per1k, 2)} per 1,000 on ${fmtInt(g.mailed)} mailed`;

function toGroup(r: unknown, dim: string, labelKey = "label"): Group | null {
  if (!isObj(r)) return null;
  const label = r[labelKey], mailed = numOr(r.mailed), net = numOr(r.net_pl);
  if (typeof label !== "string" || mailed === null || net === null) return null;
  return { label, dim, mailed, net_pl: net, per1k: numOr(r.net_pl_per_1k) };
}

/** Groups (with their dimension) that the latest answer's tool results returned. */
function groupsOf(tools: ToolLike[]): Group[] {
  const out: Group[] = [];
  for (const t of tools) {
    const r = t.result;
    if (!isObj(r)) continue;
    const meta = isObj(r.meta) ? r.meta : {};
    if (t.name === "query_breakdown" && Array.isArray(meta.group_by) && meta.group_by.length === 1 && SIM_DIMS.includes(String(meta.group_by[0])))
      for (const row of Array.isArray(r.rows) ? r.rows : []) { const g = toGroup(row, String(meta.group_by[0])); if (g) out.push(g); }
    if (t.name === "rank_segments")
      for (const row of Array.isArray(r.qualifying) ? r.qualifying : []) { const g = toGroup(row, "segment"); if (g) out.push(g); }
    if (t.name === "compare_months" && isObj(r.qualifying_segments)) {
      const months = Object.keys(r.qualifying_segments).sort();
      const last = (r.qualifying_segments as Rec)[months[months.length - 1]];
      for (const row of Array.isArray(last) ? last : []) { const g = toGroup(row, "segment", "segment"); if (g) out.push(g); }
    }
    // a simulation's per-group results, AFTER the scenario (e.g. with the extra postage applied)
    if (t.name === "simulate_scenario" && Array.isArray(r.groups)) {
      const dim = isObj(r.assumptions) && typeof r.assumptions.group_by === "string" ? r.assumptions.group_by : "segment";
      for (const x of r.groups) {
        if (!isObj(x) || typeof x.group !== "string") continue;
        const mailed = numOr(x.scenario_mailed) ?? numOr(x.baseline_mailed), net = numOr(x.scenario_net_pl);
        if (mailed !== null && net !== null) out.push({ label: x.group, dim, mailed, net_pl: net, per1k: numOr(x.scenario_per_1k) });
      }
    }
    if (t.name === "get_recommended_actions" && isObj(r.actions)) {
      const a = r.actions as Rec;
      for (const x of [a.scale, a.pause, ...(Array.isArray(a.evidence) ? a.evidence : [])]) { const g = toGroup(x, "segment", "segment"); if (g) out.push(g); }
    }
  }
  // one entry per label
  const seen = new Set<string>();
  return out.filter((g) => !seen.has(g.label) && seen.add(g.label));
}

/** Next steps grounded in the latest answer's numbers. */
function stepsFrom(tools: ToolLike[]): Step[] {
  const steps: Step[] = [];
  const groups = groupsOf(tools);
  const solid = groups.filter((g) => g.mailed >= THRESHOLD && g.per1k !== null);

  const worst = [...solid].filter((g) => g.net_pl < 0).sort((a, b) => a.net_pl - b.net_pl)[0];
  const best = [...solid].filter((g) => g.net_pl > 0 && g.dim === (worst?.dim ?? g.dim)).sort((a, b) => (b.per1k ?? 0) - (a.per1k ?? 0))[0];
  if (worst)
    steps.push({
      id: "pause", title: `What if we pause ${worst.label}?`,
      why: `Biggest loss in this answer: Net P/L ${fmtSigned(worst.net_pl)} (${rate(worst)}).`,
      ask: best
        ? `If we pause ${dimName(worst.dim)} ${worst.label} and move its volume to ${best.label}, what happens to Net P/L?`
        : `If we pause ${dimName(worst.dim)} ${worst.label}, what happens to Net P/L?`,
    });
  // if this answer already stress-tested costs, the next question is how far that margin goes, not the same test again
  const costTested = tools.some((t) => t.name === "simulate_scenario" && isObj(t.input) && ["extra_cost_per_1k_mailed", "extra_cost_per_order", "extra_cost_pct_of_sales"].some((k) => k in (t.input as Rec)));
  if (best)
    steps.push(costTested
      ? {
          id: "scale", title: `Scale ${best.label} under these costs?`,
          why: `Still the best rate after the extra cost: ${rate(best)}.`,
          ask: `With the same extra cost, what happens to Net P/L if we scale ${dimName(best.dim)} ${best.label} by 20%, and what's its break-even extra cost per 1,000?`,
        }
      : {
          id: "stress", title: `Is ${best.label}'s margin safe?`,
          why: `Best rate here: ${rate(best)}. Check how much extra cost it can absorb before scaling.`,
          ask: `Add 30 per 1,000 mailed in postage - does ${dimName(best.dim)} ${best.label} stay profitable, and what's its break-even extra cost?`,
        });

  const thin = groups.filter((g) => g.mailed < THRESHOLD && (g.per1k ?? 0) > 0).sort((a, b) => (b.per1k ?? 0) - (a.per1k ?? 0))[0];
  if (thin)
    steps.push({
      id: "test", title: `Is ${thin.label} real or luck?`,
      why: `${rate(thin)} - below the ${fmtInt(THRESHOLD)} threshold, so the rate is only directional.`,
      ask: `${thin.label} shows ${fmtSigned(thin.per1k, 2)} per 1,000 on only ${fmtInt(thin.mailed)} mailed - how big a test would prove it, and how long would it take?`,
    });

  for (const t of tools) {
    const r = t.result;
    if (t.name !== "simulate_scenario" || !isObj(r)) continue;
    const flips = Array.isArray(r.flips_to_loss) ? (r.flips_to_loss as string[]) : [];
    const delta = isObj(r.delta) ? numOr(r.delta.net_pl) : null;
    if (flips.length)
      steps.push({
        id: "flips", title: `${flips.length} group(s) flip to a loss`,
        why: `${flips.slice(0, 3).join(", ")}${flips.length > 3 ? "…" : ""} go from profit to loss under this scenario.`,
        ask: `Under that scenario ${flips.slice(0, 3).join(", ")} flip to a loss - what's each one's break-even extra cost, and should we pause them?`,
      });
    if (delta !== null && delta > 0)
      steps.push({
        id: "prove", title: "Prove the gain before rolling out",
        why: `This scenario adds ${fmtSigned(delta)} Net P/L - but it assumes today's rates hold.`,
        ask: "How big a holdout test would confirm that scenario's gain before we roll it out?",
      });
  }

  const months = [...new Set(tools.flatMap((t) => {
    const f = isObj(t.input) && isObj((t.input as Rec).filters) ? ((t.input as Rec).filters as Rec).months : null;
    return Array.isArray(f) ? f.map(String) : [];
  }))];
  if (months.length === 1 && /^\d{4}-\d{2}$/.test(months[0])) {
    const [y, m] = months[0].split("-").map(Number);
    const prev = m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
    steps.push({
      id: "month", title: `How does ${months[0]} compare with ${prev}?`,
      why: "This answer looked at one month only.",
      ask: `Compare ${prev} vs ${months[0]} under the same filters - what moved and why?`,
    });
  }

  const coverage = tools.flatMap((t) => (isObj(t.result) && Array.isArray(t.result.coverage) ? (t.result.coverage as string[]) : []));
  const cov = coverage.find((c) => /unmatched|catalog|missing|below|directional|0 rows|not applied/i.test(c));
  if (cov)
    steps.push({
      id: "coverage", title: "Does the coverage gap change the answer?",
      why: cov.length > 140 ? cov.slice(0, 140) + "…" : cov,
      ask: "How much of this answer's data is unmatched or missing, and does it change the conclusion?",
    });

  return steps.slice(0, 4);
}

// Shown only when the latest answer returned nothing to build on (e.g. a definitions question).
const GENERAL: Step[] = [
  { id: "g-sim", title: "What-if simulation", why: "Pause, scale or move volume and see the Net P/L effect.", ask: "If we pause the worst list source by Net P/L and move its volume to the best one, what happens?" },
  { id: "g-rank", title: "Rank segments", why: "Best and worst with enough volume to trust.", ask: "Rank segments by Net P/L per 1,000 - which have enough volume to trust?" },
  { id: "g-test", title: "Test design", why: "Sample size and duration to prove a lift.", ask: "Which promising segment has too little volume to trust, and how big a test would prove it?" },
];

const Toggle = () => <span className="caps-toggle" aria-hidden>▾</span>;

export default function ChatCapabilities({ turns, onAsk, busy }: { turns: TurnLike[]; onAsk: (q: string) => void; busy: boolean }) {
  const last = [...turns].reverse().find((t) => t.role === "assistant");
  if (!last) return null;
  const tools = (last.items ?? []).filter((x) => x.kind === "tool" && x.status !== "error");
  const grounded = stepsFrom(tools);
  const steps = grounded.length ? grounded : GENERAL;

  return (
    <details className="caps card text-sm">
      <summary className="caps-summary">
        <span className="power-kicker">{grounded.length ? "Next steps from this answer" : "What I can do"}</span>
        <span className="flex min-w-0 flex-1 flex-wrap gap-1">
          {steps.slice(0, 2).map((s) => <span key={s.id} className="caps-chip">{s.title}</span>)}
          {steps.length > 2 && <span className="caps-chip opacity-70">+{steps.length - 2}</span>}
        </span>
        <Toggle />
      </summary>
      <ul className="space-y-2 border-t border-line px-4 py-3">
        {steps.map((s) => (
          <li key={s.id} className="caps-row">
            <div className="min-w-0 flex-1">
              <div className="font-medium">{s.title}</div>
              <p className="text-ink-2">{s.why}</p>
            </div>
            <button className="provoke shrink-0 self-center" disabled={busy} onClick={() => onAsk(s.ask)} title={s.ask}>
              Run it →
            </button>
          </li>
        ))}
      </ul>
    </details>
  );
}
