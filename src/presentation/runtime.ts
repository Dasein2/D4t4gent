import { createHash } from "node:crypto";
import type { CreateSurfaceMessage, UpdateDataModelMessage } from "@a2ui/web_core/v1_0";
import type { TaskRecord } from "../agent/runtime.js";
import { checkAnalysisAnswer, type AnalysisReview } from "../agent/analysis-workflow.js";
import type { Artifact } from "../artifacts/types.js";
import { AppError } from "../errors.js";
import { A2UIAdapter } from "./adapter.js";
import type { Binding, DataBindingResolver } from "./bindings.js";
import { isoDay } from "./bindings.js";
import type { FilterValue, InteractionRequest, PresentationView } from "./interaction.js";
import { dashboardSpec, type Dashboard, CONTROLS, parseSpec, plainLabel, requireUI, type Bound, type Component, type Control, type PresentationSpec, type Trend, type WhatIf } from "./spec.js";
import { validateTrendSelection } from "./trend.js";
import { decimal } from "./trend-model.js";
import { seriesPlan } from "./decision.js";

export interface SavedPresentation {
  surface_id: string;
  /** Immutable spec version; 1 for every Phase 4 record. */
  revision: number;
  spec: PresentationSpec;
  digest: string;
  view?: PresentationView;
}
/** Whether a revision reuses the saved data (visual), binds new source rows (data) or computed results (analysis). */
export type PresentationChange = "visual" | "data" | "analysis";
export interface StagedPresentation {
  saved: SavedPresentation;
  /** Only available to the pending answer, never part of the saved presentation. */
  summary?: string;
  message: CreateSurfaceMessage;
  change: PresentationChange;
  /** A2UI updates from the previous revision, when the component envelope is unchanged. */
  patch?: UpdateDataModelMessage[];
  base_revision: number;
}
export interface PresentationSnapshot {
  status: "preview" | "published";
  revision: number;
  base_revision: number;
  /** `state` only moves the saved view state: the client already holds the right revision's messages. */
  mode: "replace" | "patch" | "state";
  messages: (CreateSurfaceMessage | UpdateDataModelMessage)[];
  review: AnalysisReview;
  view: PresentationView;
  change: PresentationChange;
}

const EMPTY_VIEW: PresentationView = { filters: {}, scenarios: {} };

export class PresentationRuntime {
  private adapter = new A2UIAdapter();
  constructor(private resolver: DataBindingResolver) {}

  private async compile(owner: string, task: TaskRecord, input: unknown, autoDimension?: string) {
    const { analysis_review: review, analysis_plan: plan } = task;
    if (!review || plan?.scope_status !== "ready") {
      throw new AppError("ANALYSIS_REVIEW_REQUIRED", "Review the saved data before composing a presentation");
    }
    const { spec, bound, ids } = parseSpec(input);
    const data = await this.resolver.resolve(owner, task.session_id, review, ids, bound);
    // Pick once, before hashing. Historical reads and user restyles always use their saved choice.
    if (autoDimension) {
      const table = data.tables[0]!;
      const index = table.fields.indexOf(autoDimension);
      const chart = bound.find(c => c.component === "ECharts");
      if (chart) chart.kind = seriesPlan(table.rows.map(row => row[index])).kind;
    }
    return { ...this.materialize(owner, task, spec, data), bound, ...data };
  }

  private materialize(owner: string, task: TaskRecord, spec: PresentationSpec, { tables, artifacts }: { tables: Binding[]; artifacts: Artifact[] }) {
    const surface_id = "ui_" + task.id;
    const message = this.adapter.compile(surface_id, spec, { tables, artifacts });
    const encoded = JSON.stringify(message);
    if (Buffer.byteLength(encoded) > 600 * 1024) {
      throw new AppError("INVALID_INPUT", "Presentation response exceeds 600 KiB");
    }
    // Preserve the stored digest of [owner, session, plan, review, message] without serializing rows twice.
    const prefix = JSON.stringify([owner, task.session_id, task.analysis_plan, task.analysis_review]).slice(0, -1);
    const digest = createHash("sha256").update(prefix).update(",").update(encoded).update("]").digest("hex");
    return { surface_id, spec, digest, message };
  }

  private snapshot(status: "preview" | "published", saved: SavedPresentation, base: number,
    messages: (CreateSurfaceMessage | UpdateDataModelMessage)[], change: PresentationChange, review: AnalysisReview): PresentationSnapshot {
    return {
      status, revision: saved.revision, base_revision: base,
      mode: !messages.length ? "state" : "updateDataModel" in messages[0]! ? "patch" : "replace",
      messages, review, view: saved.view ?? EMPTY_VIEW, change,
    };
  }

  async stageDashboard(owner: string, task: TaskRecord, input: Dashboard) {
    const review = await this.resolver.dashboardReview(owner, task.session_id, input);
    const prior = task.analysis_review;
    if (prior && (prior.status !== "supported" || prior.limitations.length || prior.refs.some(ref => !review.refs.includes(ref)))) {
      throw new AppError("ANALYSIS_REVIEW_REQUIRED", "Use version:1 and components to preserve the current review and limitations.");
    }
    const { staged, tables } = await this.prepare(owner, { ...task, analysis_review: review }, dashboardSpec(input),
      undefined, input.kind || input.trend ? undefined : input.dimension);
    const table = tables[0]!;
    const dimension = table.fields.indexOf(input.dimension);
    // Only a new grouped dashboard projects away every other dimension. Keep saved views readable.
    if (!input.trend) {
      const labels = table.rows.map(row => String(row[dimension]).trim().replace(/\s+/g, " "));
      requireUI(new Set(labels).size === labels.length,
        "dashboard.dimension has repeated labels. Use one row per group or preserve the other dimensions with Select and DataTable after analysis_review.");
    }
    const highlights = [...new Set(input.rows)];
    const pairs = highlights.map((row, i) => {
      const category = String(table.rows[row]![dimension]);
      // Only interpolate plain text. Custom labels, Markdown or control characters require manual prose.
      if (!plainLabel.test(category) || !category.trim()) return;
      const amount = table.rows[row]![table.fields.indexOf(input.measure)];
      return category + "（" + review.refs[2 * i] + "） " + amount + "（" + review.refs[2 * i + 1] + "）";
    });
    if (input.trend && task.visual_plan && highlights.length <= 2) {
      // Only compare the two cited daily observations. Period totals belong to the live selection.
      const measure = table.fields.indexOf(input.measure);
      const points = highlights.map((row, i) => ({
        day: table.rows[row]![dimension] + "（" + review.refs[2 * i] + "）",
        value: table.rows[row]![measure] + "（" + review.refs[2 * i + 1] + "）",
        exact: decimal(table.rows[row]![measure]),
      }));
      const [first, second] = points;
      const metric = input.measure_label ?? (plainLabel.test(task.visual_plan.metric) && task.visual_plan.metric.length <= 80
        ? task.visual_plan.metric : "指标值");
      const unit = input.trend.unit && !metric.includes(input.trend.unit) ? " " + input.trend.unit : "";
      let sentence = first!.day + "的" + metric + "为 " + first!.value + unit;
      if (second) {
        const a = first!.exact, b = second.exact;
        const delta = a.digits * 10n ** BigInt(b.places) - b.digits * 10n ** BigInt(a.places);
        sentence += "，" + (delta > 0n ? "高于 " : delta < 0n ? "低于 " : "等于 ") + second.day + "的 " + second.value + unit;
      }
      staged.summary = sentence + "。";
    } else if (pairs.every(Boolean)) staged.summary = "**" + input.title + "**\n\n" + pairs.join("，") + "。";
    return { review, staged };
  }

  /** Stage one revision for a running task. The view stays uncommitted until the final answer passes review. */
  async stage(owner: string, task: TaskRecord, spec: unknown, previous?: SavedPresentation): Promise<StagedPresentation> {
    return (await this.prepare(owner, task, spec, previous)).staged;
  }

  private async prepare(owner: string, task: TaskRecord, spec: unknown, previous?: SavedPresentation, autoDimension?: string) {
    if (task.status !== "running") throw new AppError("NO_ACTIVE_TASK", "A running task is required");
    const compiled = await this.compile(owner, task, spec, autoDimension);
    const before = new Set(previous?.spec.components.flatMap(c => "result_id" in c ? [c.result_id] : []) ?? []);
    const added = compiled.sources.filter(source => !before.has(source.id));
    const change: PresentationChange = added.some(source => source.computed) ? "analysis" : added.length ? "data" : "visual";
    // Matching result IDs do not prove that previously delivered cells or artifacts are unchanged.
    // A node-only patch is safe only if the current projection reproduces the exact base message.
    let patch = previous?.surface_id === compiled.surface_id
      ? this.adapter.patch(compiled.surface_id, previous.spec, compiled.spec) : undefined;
    if (patch && previous && this.materialize(owner, task, previous.spec, compiled).digest !== previous.digest) patch = undefined;
    const saved = { surface_id: compiled.surface_id, revision: (previous?.revision ?? 0) + 1, spec: compiled.spec, digest: compiled.digest,
      ...(compiled.trend && { view: { filters: { root: compiled.trend.initial }, scenarios: {} } }) };
    const staged: StagedPresentation = { saved, message: compiled.message, change, patch, base_revision: previous?.revision ?? 0 };
    return { staged, tables: compiled.tables };
  }

  /** Recheck authorization and the original evidence before either reading or changing a published view. */
  private async published(owner: string, task: TaskRecord, saved?: SavedPresentation) {
    if (!saved || !Number.isInteger(saved.revision) || saved.revision < 1 || task.surface_id !== saved.surface_id
      || task.status !== "succeeded" || !task.answer
      || !checkAnalysisAnswer(task.analysis_plan, task.analysis_review, task.answer).ok) {
      throw new AppError("TASK_NOT_FOUND", "No published presentation for this task");
    }
    const current = await this.compile(owner, task, saved.spec);
    if (current.digest !== saved.digest || current.surface_id !== task.surface_id) {
      throw new AppError("RESULT_FAILED", "Presentation evidence changed");
    }
    return { saved, current };
  }

  async read(owner: string, task: TaskRecord, saved?: SavedPresentation): Promise<PresentationSnapshot> {
    const published = await this.published(owner, task, saved);
    return this.snapshot("published", published.saved, 0, [published.current.message], "visual", task.analysis_review!);
  }

  /** A running task's proposed view includes authorized data anchored by reviewed cells. */
  async preview(owner: string, task: TaskRecord, saved: SavedPresentation): Promise<PresentationSnapshot> {
    if (task.status !== "running" || !Number.isInteger(saved.revision) || saved.revision < 1) {
      throw new AppError("TASK_NOT_FOUND", "No staged presentation for this task");
    }
    const current = await this.compile(owner, task, saved.spec);
    if (current.digest !== saved.digest || current.surface_id !== saved.surface_id) {
      throw new AppError("RESULT_FAILED", "Presentation evidence changed");
    }
    return this.snapshot("preview", saved, 0, [current.message], "visual", task.analysis_review!);
  }

  /**
   * Apply one deterministic user interaction to a published view. The data binding is recompiled
   * from the same saved results, so an interaction never queries the source or calls the model.
   */
  async interact(owner: string, task: TaskRecord, saved: SavedPresentation, request: InteractionRequest) {
    const { current } = await this.published(owner, task, saved);
    const { spec, bound } = current;
    const view = normalizeView(saved.view, bound);
    let next: Pick<typeof current, "spec" | "message" | "digest"> = current;
    if (request.action === "restyle") {
      requireUI(request.kind === "bar" || request.kind === "line", "Only bar and line figures can be switched");
      const index = spec.components.findIndex(c => c.id === request.component_id);
      const node = spec.components[index];
      let switched: Component;
      if (node?.component === "ECharts" && (node.kind === "bar" || node.kind === "line")) switched = { ...node, kind: request.kind };
      else if (node?.component === "VegaLite" && (node.mark === "bar" || node.mark === "line")) switched = { ...node, mark: request.kind };
      else throw new AppError("INVALID_INPUT", "Only bar and line figures can be switched");
      requireUI(JSON.stringify(switched) !== JSON.stringify(node), "The figure already uses that type");
      // Bar and line share their binding rules. Reuse only this request's verified projection.
      const updated = parseSpec({ ...spec, components: spec.components.with(index, switched) });
      next = this.materialize(owner, task, updated.spec, current);
    } else if (request.action === "filter") {
      const control = bound.find((c): c is Control | Trend => c.id === request.component_id && CONTROLS.includes(c.component));
      requireUI(control, "Only Select, Slider, DateRange and Trend controls hold a filter");
      const table = current.tables.find(table => table.id === control.result_id)!;
      if (control.component === "Trend") validateTrendSelection(control, table, request.value, current.trend);
      else validateFilter(control.component, table, control.field, request.value);
      view.filters[control.id] = request.value;
    } else if (request.action === "clear") {
      if (request.component_id) {
        requireUI(view.filters[request.component_id] !== undefined, "That control has no saved filter");
        delete view.filters[request.component_id];
      } else view.filters = {};
      // A trend always displays a period. Keep that period in the trusted follow-up after reset.
      if (current.trend) view.filters.root = current.trend.initial;
    } else if (request.action === "simulate") {
      const scenario = bound.find((c): c is WhatIf => c.id === request.component_id && c.component === "WhatIf");
      requireUI(scenario, "Only a WhatIf control holds a scenario");
      requireUI(request.percent >= scenario.min && request.percent <= scenario.max, `Use a scenario between ${scenario.min}% and ${scenario.max}%`);
      view.scenarios[scenario.id] = request.percent;
    }
    const revision = saved.revision + 1;
    const restyle = request.action === "restyle";
    const patch = restyle ? this.adapter.patch(saved.surface_id, spec, next.spec) : undefined;
    const nextSaved: SavedPresentation = { surface_id: saved.surface_id, revision, spec: next.spec, digest: next.digest, view };
    const messages = restyle ? patch ?? [next.message] : [];
    return { saved: nextSaved, snapshot: this.snapshot("published", nextSaved, saved.revision, messages, "visual", task.analysis_review!) };
  }
}

/** Keep only state that still belongs to a control of the stored spec, so a stale record cannot inject values. */
function normalizeView(view: PresentationView | undefined, bound: Bound[]): PresentationView {
  const controls = new Set(bound.filter(c => CONTROLS.includes(c.component)).map(c => c.id));
  const scenarios = new Set(bound.filter(c => c.component === "WhatIf").map(c => c.id));
  return {
    filters: Object.fromEntries(Object.entries(view?.filters ?? {}).filter(([id]) => controls.has(id)).slice(0, 16)),
    scenarios: Object.fromEntries(Object.entries(view?.scenarios ?? {}).filter(([id, percent]) => scenarios.has(id) && Number.isFinite(percent)).slice(0, 8)),
  };
}

function validateFilter(component: "Select" | "Slider" | "DateRange", table: Binding, field: string, value: FilterValue): void {
  const index = table.fields.indexOf(field);
  if (component === "Select") {
    requireUI(table.rows.some(row => row[index] === value), "The filter value is not in the saved data");
  } else if (component === "Slider") {
    requireUI(typeof value === "number" || (typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value)), "A slider filter needs a number");
    const numbers = table.rows.map(row => Number(row[index]));
    const bound = Number(value);
    requireUI(Number.isFinite(bound) && bound >= Math.min(...numbers) && bound <= Math.max(...numbers), "The slider value is outside the saved data");
  } else {
    requireUI(value !== null && typeof value === "object" && !Array.isArray(value) && !("split" in value), "A date filter needs a start and an end date");
    const { start, end } = value;
    requireUI(start !== undefined || end !== undefined, "Provide a start or an end date");
    requireUI((start ?? end!) <= (end ?? start!), "The start date is after the end date");
    const days = table.rows.map(row => isoDay(row[index]));
    const first = days.reduce((a, b) => a < b ? a : b), last = days.reduce((a, b) => a > b ? a : b);
    requireUI((!start || (start >= first && start <= last)) && (!end || (end >= first && end <= last)), "The date is outside the saved data");
  }
}
