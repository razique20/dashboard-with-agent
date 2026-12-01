# Documentation: direct-mail decision dashboard and AI assistant

To run the app, see [README.md](README.md). This document explains what was built, how the metrics are defined and
checked, and how the assistant works.

## Contents

1. [Overview](#1-overview)
2. [Architecture](#2-architecture)
3. [Data: loading, joining, checks](#3-data-loading-joining-checks)
4. [Metric definitions](#4-metric-definitions)
5. [The dashboard](#5-the-dashboard)
6. [Query layer (API)](#6-query-layer-api)
7. [The AI assistant](#7-the-ai-assistant)
8. [Token use and rate limits](#8-token-use-and-rate-limits)
9. [Configuration](#9-configuration)
10. [Verification](#10-verification)
11. [Limitations and next steps](#11-limitations-and-next-steps)
12. [File map](#12-file-map)

---

## 1. Overview

The goal is to help a marketing lead decide **what to scale, what to pause and where to gather more evidence** for
the next wave of direct-mail campaigns.

- **Dashboard:** one screen showing volume mailed, actual Net P/L and Net P/L per 1,000 mailed. It covers month
  comparison, segment and list-source performance, catalog brand and category filters, an order-channel view,
  recommended actions with rate and volume, and data quality.
- **Assistant:** a chat at `/assistant` (also available as a CLI). It answers questions through **read-only tools
  that call the same metric functions as the dashboard**, shows every tool call with its parameters and returned
  data, carries filters into follow-up questions, and says when the data can't support an answer.

The core design principle: **the model never calculates a number.** All numbers come from deterministic, tested
functions in `lib/metrics.ts`. The model chooses what to ask for (or, in single-call mode, is given the results)
and explains them. As a result the dashboard and the assistant always agree, and every number in an answer can be
traced to a function and a URL.

## 2. Architecture

```
 Campaign Results.xlsx ─┐
 Offer Catalog.xlsx ────┼─▶ lib/data.ts ──▶ lib/metrics.ts ──┬─▶ Dashboard (app/page.tsx)
 Campaign Response.xlsx ┘   load · clean ·   single source of  ├─▶ /api/metrics (read-only JSON)
                            join · DQ ·      metric            └─▶ lib/assistant/tools.ts (read-only tools)
                            data versions    definitions                    │
                                                                            ▼
              Chat UI (/assistant) ◀── stream ── /api/chat ── planner ─▶ tools ─▶ 1 Groq call (writes the answer)
```

- **No database.** The workbooks are read directly and cached in memory. A data version (a hash of the workbook
  contents) identifies each load.
- **Server-only data.** `lib/data.ts`, `lib/metrics.ts` and the assistant modules are `server-only`. The browser
  receives only computed results.
- **Stack:** Next.js 16 (App Router, Turbopack), React 19, TypeScript, Tailwind v4, Recharts, `xlsx`, `groq-sdk`.

## 3. Data: loading, joining, checks

`lib/data.ts` loads the three workbooks from `DATA_DIR` (default: the folder above `dashboard/`).

| Step | Rule |
|---|---|
| Results | One row per `record_id`. Exact duplicates are dropped; conflicting duplicate ids are reported. |
| Month | Calendar month of `mail_date`. The Excel date number is read as a **UTC** date, so no timezone shifts a month. |
| Segment | The supplied label with whitespace trimmed. A blank label means "unnamed": kept in totals, never ranked. |
| Catalog join | `offer_code` matched to `Offer Catalog.xlsx` for brand, category and product family. Keys are checked for duplicates and conflicts before use. Brand spelling variants are merged ignoring case. |
| Response join | `record_id` matched one-to-one to `Campaign Response.xlsx` for orders by channel, gross and net orders, refunds and sales. `Unknown` is kept as a real channel bucket. |

**Findings on the supplied files** (run `npm run verify` to reproduce):

- 3,835 result rows loaded: 0 duplicates, 0 dropped. `record_id` matches one-to-one with the response file, with no
  rows missing on either side.
- Catalog: 717 rows and no duplicate keys. Brand `House Of Man / House of Man / House of man` merged.
- **`HAR-M-ML118` has no catalog match:** 32 rows, 42,204 mailed, Net P/L +16,839. The closest code is
  `HAR-M-MG118`, probably a typo, but it is **not auto-mapped**, because guessing a join key would change the brand
  and category totals. These rows stay in unfiltered totals and drop out under a brand or category filter, and both
  the dashboard and the assistant say so. 98.7% of mailed volume matches the catalog.
- In 188 rows the channel order counts don't add up to gross orders (172 are above). In 13 rows net + refunds ≠
  gross. Both are flagged, not corrected.
- 224 rows have a blank segment (1,076 mailed). `predicted_pl` is blank in 444 rows and is never used.

**Headline totals:** 3,328,348 mailed · Net P/L 605,678 · **181.98 per 1,000 mailed** · 9.43 orders per 1,000.

## 4. Metric definitions

Defined once, in `lib/metrics.ts`, and used by the dashboard, the API and the assistant.

| Metric | Definition |
|---|---|
| Volume mailed | Σ mailed |
| Actual Net P/L | Σ net_pl. `predicted_pl` is never used. |
| Net P/L per 1,000 mailed | Σ net_pl ÷ Σ mailed × 1,000. A ratio of sums, not an average of row rates, which would over-weight small mailings. |
| Orders per 1,000 | Σ gross_orders ÷ Σ mailed × 1,000 |
| Channel mix | Share of mail, phone, web and unknown orders. These don't always sum to gross orders; flagged. |
| List source | Exact label: `External` matches only `External`. |
| Segment ranking | Named segments with **at least 10,000 mailed after filters**. The threshold is applied **separately to each month** in month comparisons. |
| Unfiltered totals | Keep every result row, including rows without a catalog match. |
| Brand / category filters | Catalog fields, matched ignoring case. They **exclude** rows without a catalog match, and this is stated. |
| **Scale** action | Ranked segment with the best positive rate per 1,000, profitable in every month it reached 10,000 mailed. |
| **Pause** action | Worst negative rate per 1,000, loss-making in every month it reached 10,000 mailed. |
| **Gather evidence** | A better rate than the scale pick, but not enough volume per month to trust it. |

Every rate shown is paired with its volume, for example *+609.82 per 1,000 on 493,543 mailed*.

## 5. The dashboard

`app/page.tsx` renders on the server from URL filters, so any view can be shared as a link.

| Section | What it shows |
|---|---|
| Header | Record count, **Last updated** (when the workbook data last changed) and the **Refresh data** button |
| Filters | Period presets and months (shift-click for a range); baseline vs comparison month; brand, category and list source |
| Overview | Volume mailed, actual Net P/L, Net P/L per 1,000 and orders per 1,000 for the current view |
| Recommended actions | Scale, pause and gather-evidence picks, each with rate, volume, monthly consistency and caveats |
| Month by month | Trend across all months, with the selected period highlighted |
| Segments | Ranking of named segments with at least 10,000 mailed; volume below the threshold summarised separately |
| List sources and channels | Performance by list source and **order-channel mix** (the response view the brief asks for) |
| Month comparison | Latest (or the single selected) month vs the month before: segment shifts and threshold crossings, threshold applied per month |
| Mix | Share by list source or brand; click a slice to filter |
| Brands | Catalog brand performance, via the `offer_code` join |
| Data quality | Unmatched offers, channel mismatches, blank segments, catalog key checks |

**Current recommended actions (all data):**
- **Scale** "0-3 Month Multi": +609.82 per 1,000 on 493,543 mailed, profitable in 5 of 5 months.
- **Pause** "Prostalife Model Tier 1": −587.23 per 1,000 on 19,856 mailed.
- **Gather evidence** on "60-Day Select": +3,140.87 per 1,000 on 28,292 mailed, but no single month reaches 10,000
  mailed.

**Refresh:** **Refresh data** calls `POST /api/refresh`, which hashes the workbook contents and reloads only if they
changed. It saves a snapshot of each data version to `.data-snapshots/` (used to compare versions) and reports what
changed.

## 6. Query layer (API)

`GET /api/metrics` is a read-only JSON layer over `lib/metrics.ts`. The assistant's tool cards link to the matching URL
so any number can be reproduced.

```
/api/metrics?view=summary&listSources=External
/api/metrics?view=segments&months=2026-08&brands=Nutrinova
/api/metrics?view=group&groupBy=list_source&groupBy=month
/api/metrics?view=group&groupBy=segment&minMailed=10000&sort=net_pl_per_1k&limit=10
/api/metrics?view=compare&monthA=2026-07&monthB=2026-08&categories=PROSTATE
/api/metrics?view=dq
```

Filters (repeat a parameter for several values): `months, brands, categories, listSources, segments, campaignGroups,
mailingCodes, sourceCodes, offerCodes, productFamilies`.

## 7. The AI assistant

### 7.1 How a question is answered (single-call mode, the default)

1. **Plan** (`lib/assistant/planner.ts`, no model call). Rules read the question and:
   - recognise labels taken from the data itself: list sources, brands, categories, 574 segments and months
     ("August", "July vs August", "last month");
   - take filters from the previous question unless the question changes them, or clear them on words like
     "overall";
   - pick up to 3 tools by intent and fill in their parameters. For example, "pause Coops and move its volume to
     Internal" becomes Coops −100% and Internal +31.2%, the increase that absorbs exactly Coops' 554,822 pieces.
     "Add 30 per 1,000 in postage" becomes a cost input; "detect a 10% lift" becomes a test size.
2. **Run** the tools on the server. Each call and result streams to the chat as a tool card.
3. **One Groq call:** the system prompt, recent history, the question and the compacted results go to the model.
   **No tool definitions are sent.** The model only writes the answer.
4. **Remember context:** the filters used are saved as a `[context]` note in the chat history, so the next follow-up
   can carry them forward.

Set `ASSISTANT_SINGLE_CALL=0` to switch to **agent mode**, where the model picks tools itself. That takes 2–3 Groq
calls per question but can chain tools freely.

### 7.2 Tools (all read-only)

| Tool | Purpose |
|---|---|
| `get_catalog` | Valid labels (months, brands, categories, list sources, segments with volume) and data version |
| `query_summary` | Totals for a filtered view: mailed, Net P/L, per-1,000 rates, orders, sales, channels |
| `query_breakdown` | The same metrics grouped by up to 3 dimensions, with share of mailed volume |
| `rank_segments` | Segment ranking using the 10,000-mailed threshold, plus what falls below it |
| `compare_months` | Two months under the same filters; threshold applied per month |
| `get_recommended_actions` | The dashboard's scale, pause and evidence picks |
| `simulate_scenario` | What-if: pause, scale or move volume; add costs per 1,000, per order or as % of sales. Returns the Net P/L effect, groups that flip to a loss, and break-even costs. Rates are assumed to stay the same at any volume (linear). |
| `design_test` | Sample size per arm and months of current volume needed to detect a given lift |
| `get_data_quality` | The full data-quality report |
| `compare_data_versions` | What changed between two data versions: files, totals, biggest moves, threshold crossings |

### 7.3 What every answer contains

- **Tool cards:** each call's parameters, returned data, the equivalent `/api/metrics` URL and the data version.
- **Direct answer**, with every rate paired with its volume.
- **So what:** a short paragraph that flags tensions, concentration risk, thin or single-month evidence, or questions
  the framing of the question.
- **Basis:** period · filters · data version · records matched.
- **Coverage notes** when they matter: unmatched offers dropped by a brand filter, segments under 10,000 mailed, a
  label that matched 0 rows.
- **Questions worth asking next:** written by the model.
- **Next steps panel:** built in the browser from the numbers this answer returned. For example: biggest loss →
  "What if we pause it?"; best rate → "Is its margin safe?"; high rate on thin volume → "Is it real or luck?".
  Each has a **Run it →** button, and no model call is needed to build the panel.
- **Footer:** model, data version, tool calls, Groq calls, tokens in/out, tokens saved and the masked key used.

### 7.4 The data refresh in the same chat

Each request sends the data version the chat last saw. If the workbooks changed in between:
- the server adds a `[data refresh]` note;
- the planner runs `compare_data_versions` (old version → new) and `get_recommended_actions`;
- the answer explains what changed, what deserves attention, which action to take first (with rate and volume) and
  what still needs checking.

Earlier answers keep their old data version in the Basis line.

### 7.5 Guardrails

- The tools are read-only; nothing writes data.
- Numbers must come from tool results; the prompt forbids estimating or recalling them.
- Labels the data doesn't contain are reported as such, not guessed.
- Tool inputs are checked and clamped on the server, for example a `limit` of 1,000 runs as 100 with a note. Groq is
  given limits as hints only, so an out-of-range value never fails the request.
- API keys never reach the browser; they are only ever shown masked, as `key #N (…last4)`.

## 8. Token use and rate limits

The free Groq tier allows **8,000 tokens per minute per account** (prompt tokens plus allowed output). The system is
built around that limit.

| Mechanism | Where | Effect |
|---|---|---|
| Single-call mode | `planner.ts`, `api/chat/route.ts` | 1 Groq call per question instead of 2–3, and no tool definitions sent (~1,400 tokens saved) |
| Answer cache | `middleware.ts` | Same question, same point in the chat, same data version → replayed with 0 tokens (held in memory for 1 hour, up to 50 answers) |
| Tool routing (agent mode) | `middleware.ts` | Sends only the tool definitions a question needs |
| Repeated calls (agent mode) | `middleware.ts` | An identical repeat tool call gets a short reference instead of the full result again |
| Result compaction | `compact.ts` | Tables as columns and rows, rounded numbers, empty fields dropped, long lists capped |
| History compaction | `compact.ts` | Earlier turns are sent as text only; the oldest are dropped first if needed, with a note |
| Request sizing | `api/chat/route.ts` | Each request is sized to fit the per-minute limit; a "too large" error (413) compacts further and retries |
| Pacing | `keys.ts` | Tracks tokens used in the last 60 seconds and waits the few seconds needed instead of hitting a 429 error |
| Key pool | `keys.ts` | Stays on one key and fails over on 429 or 401 errors. Uses Groq's real reset time for the limit that was hit, and benches **every key on the same account** together, because limits are per account. |

The chat footer shows the result, e.g. `1 Groq call · 2,154 in / 890 out tokens · ~1,480 tokens saved`.

## 9. Configuration

Set in `dashboard/.env.local`; see [.env.example](.env.example). Restart `npm run dev` after changes.

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `GROQ_API_KEYS` | yes | none | Comma-separated Groq keys: `gsk_a,gsk_b,gsk_c`. `GROQ_API_KEY_1..9` or `GROQ_API_KEY` also work. |
| `GROQ_MODEL` | no | `openai/gpt-oss-120b` | Groq model id |
| `GROQ_TPM_LIMIT` | no | `8000` | Tokens-per-minute limit used for request sizing and pacing; also learned from Groq errors |
| `ASSISTANT_SINGLE_CALL` | no | `1` | `1`: one Groq call per question. `0`: agent mode, where the model picks tools. |
| `DATA_DIR` | no | folder above `dashboard/` | Folder containing the three workbooks |

## 10. Verification

| Check | How |
|---|---|
| Metric cross-checks and data-quality report | `npm run verify`: month totals sum to the overall total; the threshold logic; the actions |
| Keys load | `npm run check-keys`: prints masked keys and makes no API call |
| Types and lint | `npx tsc --noEmit` · `npm run lint` |
| Assistant from the terminal | `npm run ask -- "Net P/L by list source"`: prints the tool calls, results and answer |
| Same numbers everywhere | Open the `/api/metrics` URL from any tool card and compare it with the dashboard for the same filters |

[README.md](README.md#example-prompts-to-test-the-assistant) has example prompts grouped by capability.

## 11. Limitations and next steps

- **Simulations are linear:** rates stay the same as volume changes; list capacity, diminishing returns and fixed
  costs are not modelled. Each simulation result states this.
- **Rule-based planner:** unusual wording falls back to totals plus a breakdown by list source, and the answer
  suggests a more specific follow-up. Agent mode (`ASSISTANT_SINGLE_CALL=0`) handles open-ended questions at 2–3
  calls each.
- **In-memory state:** the answer cache and the pacing window reset when the server restarts. Chat history lives
  in the browser tab (`sessionStorage`). A shared deployment would need Redis or a database.
- **Free-tier limits:** about 2 questions a minute per Groq account. Keys from different accounts, or a paid tier,
  add capacity.
- **Possible next steps:**
  - pull real postage and print costs from invoices;
  - join CRM data for repeat purchases and lifetime value;
  - push pause and suppression lists to the mail house;
  - send an alert after each data refresh.

## 12. File map

| Path | Role |
|---|---|
| `lib/data.ts` | Load, clean and join the workbooks; data-quality report; data versions; refresh |
| `lib/metrics.ts` | Metric definitions, filters, grouping, ranking, month comparison, recommended actions |
| `lib/snapshots.ts` | Data-version snapshots and comparisons (`.data-snapshots/`) |
| `lib/format.ts` | Shared number formatting |
| `app/page.tsx` | Dashboard page |
| `app/components/` | Filter bar, charts, data status and refresh, chat, next-steps panel |
| `app/assistant/` | Assistant page |
| `app/api/metrics/route.ts` | Read-only query layer |
| `app/api/refresh/route.ts` | Data refresh endpoint |
| `app/api/chat/route.ts` | Assistant endpoint: planning, the single Groq call, streaming, retries |
| `lib/assistant/tools.ts` | Read-only tools over `lib/metrics.ts` |
| `lib/assistant/planner.ts` | Single-call planner: intent, labels, filter carry-forward, what-if parsing |
| `lib/assistant/middleware.ts` | Tool routing, answer cache, repeated-call handling |
| `lib/assistant/compact.ts` | Result and history compaction |
| `lib/assistant/keys.ts` | Key pool, failover, pacing, rate-limit parsing |
| `lib/assistant/prompt.ts` | System prompt |
| `scripts/verify-metrics.ts` | `npm run verify` |
| `scripts/ask.mts` | `npm run ask` (CLI) |
| `scripts/check-keys.mts` | `npm run check-keys` |
