// Read-only query layer over the same metric definitions the dashboard uses.
// GET /api/metrics?view=dashboard|group|summary|segments|compare|dq&<filters>
//   filters (repeatable): months, brands, categories, listSources, segments,
//                         campaignGroups, mailingCodes, sourceCodes, offerCodes, productFamilies
//   view=group:   groupBy=segment&groupBy=month  [minMailed=10000] [sort=net_pl_per_1k|mailed|net_pl] [limit=20]
//   view=compare: monthA=2026-07&monthB=2026-08
//   view=actions | catalog | versions[&from=<id>&to=<id>]  (same code path as the assistant's tools)
import type { NextRequest } from "next/server";
import { getDataset } from "@/lib/data";
import {
  applyFilters, buildDashboard, compareMonths, describeFilters, DIMENSIONS, filtersFromParams,
  groupBy, segmentRanking, summarize, type Dimension,
} from "@/lib/metrics";
import { executeTool, isInputError } from "@/lib/assistant/tools";

export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams;
  const view = sp.get("view") ?? "summary";
  let ds;
  try {
    ds = getDataset();
  } catch (e) {
    return Response.json({ error: `Could not load workbooks: ${(e as Error).message}` }, { status: 500 });
  }
  const filters = filtersFromParams(sp);
  const rows = applyFilters(ds.rows, filters);
  const meta = {
    dataVersion: ds.version,
    loadedAt: ds.loadedAt,
    filters,
    filterText: describeFilters(filters),
    period: filters.months?.length ? filters.months : ds.dq.results.monthRange,
    recordsMatched: rows.length,
  };

  switch (view) {
    case "dashboard": {
      const a = sp.get("monthA"), b = sp.get("monthB");
      return Response.json({ meta, data: buildDashboard(ds.rows, filters, a && b ? { a, b } : undefined) });
    }
    case "summary":
      return Response.json({ meta, data: summarize(rows) });
    case "segments":
      return Response.json({ meta, data: segmentRanking(rows) });
    case "group": {
      const dims = sp.getAll("groupBy").filter((d): d is Dimension => d in DIMENSIONS);
      if (!dims.length)
        return Response.json({ error: `groupBy required; one of ${Object.keys(DIMENSIONS).join(", ")}` }, { status: 400 });
      const minMailed = Number(sp.get("minMailed") ?? 0);
      const sort = (sp.get("sort") ?? "mailed") as "mailed" | "net_pl" | "net_pl_per_1k" | "orders_per_1k";
      const limit = Number(sp.get("limit") ?? 50);
      const groups = groupBy(rows, dims)
        .filter((g) => g.mailed >= minMailed)
        .sort((x, y) => ((y[sort] as number) ?? 0) - ((x[sort] as number) ?? 0))
        .slice(0, limit);
      return Response.json({ meta: { ...meta, groupBy: dims, minMailed, sort, limit }, data: groups });
    }
    case "compare": {
      const a = sp.get("monthA"), b = sp.get("monthB");
      if (!a || !b) return Response.json({ error: "monthA and monthB required" }, { status: 400 });
      return Response.json({ meta, data: compareMonths(ds.rows, filters, a, b) });
    }
    case "actions":
    case "catalog":
    case "versions": {
      const name = { actions: "get_recommended_actions", catalog: "get_catalog", versions: "compare_data_versions" }[view];
      const input = view === "versions"
        ? { from_version: sp.get("from") ?? undefined, to_version: sp.get("to") ?? undefined }
        : view === "actions" ? { filters } : {};
      try {
        return Response.json(executeTool(name, input).result);
      } catch (e) {
        return Response.json({ error: (e as Error).message }, { status: isInputError(e) ? 400 : 500 });
      }
    }
    case "dq":
      return Response.json({ meta, data: ds.dq });
    default:
      return Response.json({ error: `unknown view ${view}` }, { status: 400 });
  }
}
