import { usesTrend, type VisualPlan } from "../agent/visual-plan.js";
import type { ArtifactService } from "../artifacts/service.js";
import { parseSpec, PublishInput, requireUI } from "./spec.js";

/** Match the proposed figures before staging. Binding, lineage and evidence checks still run afterwards. */
export async function validatePlannedView(
  plan: VisualPlan, input: PublishInput, artifacts: ArtifactService, sessionId: string, resultId?: string,
): Promise<PublishInput> {
  const parsed = PublishInput.safeParse(input);
  requireUI(parsed.success, "Use the declared presentation fields.");
  const view = parsed.data;
  const d = view.dashboard;
  requireUI(!d || (!view.components && !view.version), "Supply dashboard alone or version:1 with components.");
  const custom = d ? undefined : parseSpec(view);
  if (resultId && !plan.allow_query) {
    const ids = d ? [d.result_id] : custom!.ids;
    requireUI(ids.every(id => id === resultId), "Bind every component to the original result selected by the user.");
  }

  const missing = new Set<string>(plan.charts);
  const include = (kind: string) => {
    requireUI(missing.delete(kind), "Remove the unselected or duplicate " + kind + " from the view.");
  };
  const trend = d?.trend ?? custom?.bound.find(c => c.component === "Trend");
  const compare = usesTrend(plan);
  if (trend) {
    requireUI(!d?.kind, "Use dashboard.trend without a separate kind.");
    requireUI(compare, "Trend requires an approved additive daily line with period comparison. Use a regular chart for other metrics.");
    include("line");
    requireUI(Boolean(trend.groups.length) === missing.has("contribution"),
      missing.has("contribution") ? "Include complete additive breakdowns in trend.groups." : "Use trend.groups=[] without contribution analysis.");
    if (trend.groups.length) include("contribution");
    // The user, not the provider, chooses whether the detail table accompanies the trend.
    trend.show_details = missing.delete("table");
  } else {
    requireUI(!compare && !missing.has("contribution"),
      "Use dashboard.trend or a single Trend component for the approved period comparison and contributions.");
    if (d) {
      const kinds = plan.charts.filter(k => k === "line" || k === "bar");
      requireUI(kinds.length === 1 && missing.has("table") && missing.has("kpi"),
        "A grouped dashboard includes a chart, a metric and a table. Use analysis_review and custom components for the selected figures only.");
      d.kind ??= kinds[0]!;
      include(d.kind);
      include("table");
      include("kpi");
    }
    for (const node of custom?.bound ?? []) {
      switch (node.component) {
        case "Metric": include("kpi"); break;
        case "DataTable": include("table"); break;
        case "ECharts":
          if (node.kind === "combo") { include("bar"); include("line"); }
          else include(node.kind);
          break;
        case "VegaLite": include(node.mark); break;
        case "Artifact": {
          const artifact = await artifacts.ownedBy(node.artifact_id, sessionId);
          requireUI(artifact.status === "ready" && artifact.source.result_id === node.result_id && artifact.spec.result_id === node.result_id,
            "Use a ready chart artifact from the bound result.");
          include(artifact.spec.type);
          break;
        }
        case "Select": case "Slider": case "DateRange": case "EvidenceLink": break;
        default: requireUI(false, "Remove the unselected " + node.component + " component.");
      }
    }
  }
  requireUI(!missing.size, "Include all selected figures. Missing " + [...missing].join(", ") + ".");
  return custom?.spec ?? view;
}
