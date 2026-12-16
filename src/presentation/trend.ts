import type { Binding } from "./bindings.js";
import type { FilterValue } from "./interaction.js";
import { requireUI, type Trend } from "./spec.js";
import { trendModel } from "./trend-model.js";

export function validateTrend(node: Trend, data: Binding) {
  requireUI(JSON.stringify(node.fields) === JSON.stringify(data.fields), "Trend binding mismatch");
  try {
    return trendModel({ ...data, groups: node.groups });
  } catch (error) {
    requireUI(false, error instanceof Error ? error.message : "Invalid trend");
  }
}

export function validateTrendSelection(node: Trend, data: Binding, value: FilterValue, model = validateTrend(node, data)) {
  requireUI(value && typeof value === "object" && "split" in value, "Date range, split and focus are required");
  try {
    model.selection(value);
  } catch {
    requireUI(false, "Choose dates and a breakdown in this saved trend");
  }
}
