# Direct-mail decision dashboard + AI assistant

A decision dashboard for planning direct-mail campaigns (what to scale, pause, or test), plus an AI assistant that
answers questions using the **same metric definitions** through read-only tools. Built with Next.js 16 and TypeScript,
it reads the three workbooks directly with no database. The assistant uses Groq.

Full documentation (architecture, metric definitions, data checks, how the assistant works):
**[DOCUMENTATION.md](DOCUMENTATION.md)**

## Quick start

**Requirements:** Node.js 20.9 or newer (tested on Node 24), and one or more Groq API keys
(free at https://console.groq.com/keys).

```bash
cd dashboard
npm install
cp .env.example .env.local     # then put your Groq keys in .env.local (see below)
npm run dev
```

| Page | URL |
|---|---|
| Dashboard | http://localhost:3000 |
| Assistant (chat) | http://localhost:3000/assistant |

The three workbooks (`Campaign Results.xlsx`, `Offer Catalog.xlsx`, `Campaign Response.xlsx`) are in
**`dashboard/data/`** and are read from there by default. To use another folder, set `DATA_DIR` in `.env.local` or on the command
line: `DATA_DIR="/path/to/xlsx" npm run dev`.

### API keys: `.env.local`

Put the keys on **one line, separated by commas**:

```bash
GROQ_API_KEYS=gsk_key_one,gsk_key_two,gsk_key_three
```

- No quotes or spaces are needed. Spaces, semicolons or new lines between keys also work.
- `GROQ_API_KEY_1` … `GROQ_API_KEY_9` or a single `GROQ_API_KEY` are also accepted.
- The app uses one key until it hits a rate limit, then switches to the next. In the chat, keys are only ever shown
  masked, as `key #2 (…ab12)`.
- **Restart `npm run dev` after editing `.env.local`.** Next.js reads it only at startup.
- Keys from the **same Groq account share one rate limit** (free tier: 8,000 tokens per minute), so only keys from
  different accounts add capacity.

To check the keys load (prints masked keys only and makes no API call):

```bash
npm run check-keys        # e.g. "3 Groq key(s) loaded: key #1 (…ab12), key #2 (…cd34), key #3 (…ef56)"
```

Optional settings are listed in [.env.example](.env.example): `GROQ_MODEL`, `GROQ_TPM_LIMIT`,
`ASSISTANT_SINGLE_CALL`, `DATA_DIR`.

### Other commands

```bash
npm run verify                       # data-quality report + metric cross-checks (no API calls)
npm run ask -- "Net P/L by list source"   # assistant from the terminal (reads .env.local)
npm run build && npm start           # production build on http://localhost:3000
```

## How to use the app

### 1. The dashboard: http://localhost:3000

![Dashboard overview](docs/screenshots/01-dashboard.png)

The dashboard shows the headline numbers (volume mailed, actual Net P/L, Net P/L per 1,000, orders, catalog match),
then the recommended actions and the month-by-month trend. The tabs under the header jump to each section.

### 2. Header buttons: refresh the data, open the AI assistant

![Header buttons](docs/screenshots/02-header.png)

1. **Refresh data** reloads the workbooks if they changed and updates "Last updated".
2. **Ask the assistant →** opens the AI assistant (`/assistant`).
3. **API ↗** opens the same metrics as JSON.

**To go to the AI assistant, click "Ask the assistant →"** at the top right. **"← Dashboard"** in the assistant
brings you back.

![Ask the assistant button](docs/screenshots/02b-assistant-button.png)

### 3. Filters

![Filters](docs/screenshots/03-filters.png)

Choose a period (**All**, **Last 3**, **Latest**, or click months; shift-click selects a range), then **Brand**,
**Category** or **List source**. Every number on the page updates, and the
filters go into the URL, so you can share the view as a link. The example above shows External lists in August 2026.
**Reset** clears the filters.

### 4. Recommended actions

<img src="docs/screenshots/04-actions.png" alt="Recommended actions" width="520">

**Scale**, **Pause** and **Gather more evidence** picks for the current view. Each shows the rate per 1,000 *and*
the mailed volume, plus its month-by-month record. Only segments with at least 10,000 mailed are ranked.

### 5. List sources and order channels

<img src="docs/screenshots/05-list-sources-channels.png" alt="List sources and channels" width="520">

Performance by list source, plus the **order-channel mix** (mail, phone, web, unknown) that helps explain it.

### 6. Month comparison

![Month comparison](docs/screenshots/06-month-comparison.png)

The latest month against the one before (or, when one month is selected, that month against its previous month):
totals, list sources, and segment rankings, with the 10,000-mailed threshold applied separately in each month, plus
how the segments ranked in both months changed. To compare any other pair, ask the assistant (for example
`Compare May vs August`).

### 7. Data quality

![Data quality](docs/screenshots/07-data-quality.png)

The checks run on the workbooks: duplicates, the catalog join (including the unmatched offer `HAR-M-ML118`),
response join coverage and channel reconciliation. **Metric definitions** opens the exact formulas.

### 8. The AI assistant: http://localhost:3000/assistant

![Assistant start screen](docs/screenshots/08-assistant-start.png)

1. Click a **starter question**. The bottom row ("Go deeper") runs simulations and test design.
2. Or **type your own question** and press Enter. Example prompts are listed
   [below](#example-prompts-to-test-the-assistant).

### 9. Reading an answer

![Assistant answer](docs/screenshots/09-assistant-answer.png)

1. **Tool call:** what was run and with which parameters. Click it to see the full data.
2. **Questions worth asking next:** click one to ask it.
3. **Next steps from this answer:** suggestions built from this answer's numbers. Click **Run it →**.
4. **Footer:** model, data version, **1 Groq call**, tokens used and tokens saved.

Each answer gives a direct answer with rate *and* volume, a **So what** paragraph, and a **Basis** line (period,
filters, data version, records).

Opening a tool call shows its parameters, the equivalent `/api/metrics` query and the returned data:

![Tool call details](docs/screenshots/10-tool-call.png)

## Refreshing the data (demo step)

1. Replace any workbook in `dashboard/data/`, keeping the same file name.
2. Click **Refresh data** in the header. It reloads only if the file contents changed, saves a new data version,
   and updates the "Last updated" time.
3. In the **same chat**, ask: `What changed in the data, and which action should we take first?`

## Example prompts to test the assistant

Each question costs **one Groq call**. Asking the exact same question again is free, because it's answered from a
cache. On the free tier, ask about two questions a minute; past that, the chat waits a few seconds and says so.

**Lookups and breakdowns**
- `Net P/L and Net P/L per 1,000 by list source`
- `Net P/L and orders by channel for External lists`
- `Which category is most profitable per 1,000?`

**Follow-ups that keep filters** (ask in order)
1. `Net P/L and orders by channel for External lists`
2. `now just August`: keeps External and adds August
3. `what about Nutrinova?`: keeps both and adds the brand
4. `overall, how are we doing?`: clears the filters

**Ranking and recommended actions**
- `Rank segments by Net P/L per 1,000`
- `What should we do first, and what's the rate and volume behind it?`

**Month comparison**
- `Compare July vs August - what moved and why?`

**What-if simulation**
- `If we pause Coops and move its volume to Internal, what happens to Net P/L?`
- `What if we double External's volume?`
- `Cut every loss-making segment by 50% - how much does profit improve?`
- `Coops looks bad - should we just cut it?`

**Cost stress tests**
- `Add 30 per 1,000 mailed in postage - which list sources still make a profit?`
- `If fulfilment costs 5% of sales, who flips to a loss?`

**Test design**
- `How big a test would prove External's response rate is real?`
- `How many months do we need to detect a 10% lift on Internal?`

**Data quality and coverage**
- `How much data is unmatched or missing, and does it change any conclusion?`
- `Net P/L for House Of Man by list source`: notes that the brand filter excludes the unmatched offer
- `Net P/L for list source Partners`: a label that isn't in the data, which it should report rather than guess about

**After a data refresh**
- `What changed in the data, and which action should we take first?`

What to look for in each answer:
- the tool calls, with their parameters, returned data and an equivalent `/api/metrics` URL;
- a **Basis** line (period, filters, data version, records);
- every rate given with its mailed volume;
- a **Next steps** panel built from the answer's numbers;
- a footer such as `1 Groq call · ~N tokens saved`.

## Project layout

| Path | Role |
|---|---|
| `lib/data.ts` | Loads, cleans and joins the workbooks; data-quality report; data versions |
| `lib/metrics.ts` | **Single source of metric definitions** (used by the dashboard and the assistant) |
| `app/page.tsx`, `app/components/` | Dashboard UI |
| `app/api/metrics` | Read-only JSON query layer |
| `app/api/refresh` | "Refresh data" endpoint |
| `app/api/chat` | Assistant endpoint (Groq, streaming) |
| `lib/assistant/` | Tools, planner, token middleware, prompt, key pool |
| `scripts/` | `verify-metrics.ts` (checks), `ask.mts` (CLI) |
