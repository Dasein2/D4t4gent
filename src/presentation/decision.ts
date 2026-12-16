import { isoCalendar } from "./trend-model.js";

/** A stable default, not a semantic guess. Never infer additivity, missing days or implicit ordering. */
export function seriesPlan(axis: readonly unknown[], options: { sortedByValue?: boolean; explicitOrder?: boolean; multiSeries?: boolean } = {}) {
  const bars = (reason: string) => ({ kind: "bar" as const, reason });
  if (options.sortedByValue || options.explicitOrder) return bars("explicit-ranking");
  if (axis.length < 2) return bars("single-category");
  const days = axis.map(isoCalendar);
  if (days.some(day => !day)) return bars("discrete-categories");
  const timestamps = days.map(day => Date.parse(day!));
  const ordered = options.multiSeries ? [...new Set(timestamps)] : timestamps;
  if (ordered.length < 2) return bars("single-period");
  const step = ordered[1]! - ordered[0]!;
  if (step <= 0 || ordered.some((t, i) => i && t - ordered[i - 1]! !== step)) return bars("uneven-periods");
  return { kind: "line" as const, reason: "regular-calendar" };
}
