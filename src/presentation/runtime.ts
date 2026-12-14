import { createHash } from "node:crypto";
import type { CreateSurfaceMessage, UpdateDataModelMessage } from "@a2ui/web_core/v1_0";
import type { TaskRecord } from "../agent/runtime.js";
import { checkAnalysisAnswer, type AnalysisReview } from "../agent/analysis-workflow.js";
import { AppError } from "../errors.js";
import { A2UIAdapter } from "./adapter.js";
import type { Binding, DataBindingResolver } from "./bindings.js";
import { isoDay } from "./bindings.js";
import type { FilterValue, InteractionRequest, PresentationView } from "./interaction.js";
import { dashboardSpec, type Dashboard, CONTROLS, parseSpec, requireUI, type Bound, type Component, type PresentationSpec, type WhatIf } from "./spec.js";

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

  private async compile(owner: string, task: TaskRecord, input: unknown) {
    const { analysis_review: review, analysis_plan: plan } = task;
    if (!review || plan?.scope_status !== "ready") {
      throw new AppError("ANALYSIS_REVIEW_REQUIRED", "Review the saved data before composing a presentation");
    }
    const { spec, bound, ids } = parseSpec(input);
    const { tables, artifacts, sources } = await this.resolver.resolve(owner, task.session_id, review, ids, bound);
    const surface_id = "ui_" + task.id;
    const message = this.adapter.compile(surface_id, spec, { tables, artifacts });
    if (Buffer.byteLength(JSON.stringify(message)) > 600 * 1024) {
      throw new AppError("INVALID_INPUT", "Presentation response exceeds 600 KiB");
    }
    const digest = createHash("sha256").update(JSON.stringify([owner, task.session_id, plan, review, message])).digest("hex");
    return { surface_id, spec, digest, message, tables, sources };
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
    const { staged, tables } = await this.prepare(owner, { ...task, analysis_review: review }, dashboardSpec(input));
    const table = tables[0]!;
    const pairs = [...new Set(input.rows)].map((row, i) => {
      const category = String(table.rows[row]![table.fields.indexOf(input.dimension)]);
      // Only interpolate plain text. Custom labels, Markdown or control characters require manual prose.
      if (!/^[\p{L}\p{N} .,_，。·%（）()、/+—-]+$/u.test(category) || !category.trim()) return;
      const amount = table.rows[row]![table.fields.indexOf(input.measure)];
      return category + "（" + review.refs[2 * i] + "） " + amount + "（" + review.refs[2 * i + 1] + "）";
    });
    if (pairs.every(Boolean)) staged.summary = "**" + input.title + "**\n\n" + pairs.join("，") + "。";
    return { review, staged };
  }

  /** Stage one revision for a running task. The view stays uncommitted until the final answer passes review. */
  async stage(owner: string, task: TaskRecord, spec: unknown, previous?: SavedPresentation): Promise<StagedPresentation> {
    return (await this.prepare(owner, task, spec, previous)).staged;
  }

  private async prepare(owner: string, task: TaskRecord, spec: unknown, previous?: SavedPresentation) {
    if (task.status !== "running") throw new AppError("NO_ACTIVE_TASK", "A running task is required");
    const compiled = await this.compile(owner, task, spec);
    const before = new Set(previous?.spec.components.flatMap(c => "result_id" in c ? [c.result_id] : []) ?? []);
    const added = compiled.sources.filter(source => !before.has(source.id));
    const change: PresentationChange = added.some(source => source.computed) ? "analysis" : added.length ? "data" : "visual";
    const patch = previous ? this.adapter.patch(compiled.surface_id, previous.spec, compiled.spec) : undefined;
    const saved = { surface_id: compiled.surface_id, revision: (previous?.revision ?? 0) + 1, spec: compiled.spec, digest: compiled.digest };
    const staged: StagedPresentation = { saved, message: compiled.message, change, patch, base_revision: previous?.revision ?? 0 };
    return { staged, tables: compiled.tables };
  }

  /** The confirmed view of a finished task, recompiled and re-authorized at read time. */
  async read(owner: string, task: TaskRecord, saved?: SavedPresentation): Promise<PresentationSnapshot> {
    if (!saved || !Number.isInteger(saved.revision) || saved.revision < 1 || task.surface_id !== saved.surface_id
      || task.status !== "succeeded" || !task.answer
      || !checkAnalysisAnswer(task.analysis_plan, task.analysis_review, task.answer).ok) {
      throw new AppError("TASK_NOT_FOUND", "No published presentation for this task");
    }
    const current = await this.compile(owner, task, saved.spec);
    if (current.digest !== saved.digest || current.surface_id !== task.surface_id) {
      throw new AppError("RESULT_FAILED", "Presentation evidence changed");
    }
    return this.snapshot("published", saved, 0, [current.message], "visual", task.analysis_review!);
  }

  /** The staged view of a running task. It shows reviewed cells only and is never the final answer. */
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
    if (task.status !== "succeeded" || task.surface_id !== saved.surface_id || !Number.isInteger(saved.revision) || saved.revision < 1) {
      throw new AppError("TASK_NOT_FOUND", "No published presentation for this task");
    }
    const { spec, bound } = parseSpec(saved.spec);
    const view = normalizeView(saved.view, bound);
    let next = spec;
    if (request.action === "restyle") {
      const index = spec.components.findIndex(c => c.id === request.component_id);
      const node = spec.components[index];
      let switched: Component;
      if (node?.component === "ECharts" && (node.kind === "bar" || node.kind === "line")) switched = { ...node, kind: request.kind };
      else if (node?.component === "VegaLite" && (node.mark === "bar" || node.mark === "line")) switched = { ...node, mark: request.kind };
      else throw new AppError("INVALID_INPUT", "Only bar and line figures can be switched");
      requireUI(JSON.stringify(switched) !== JSON.stringify(node), "The figure already uses that type");
      next = { ...spec, components: spec.components.with(index, switched) };
    }
    const compiled = await this.compile(owner, task, next);
    if (request.action === "filter") {
      const control = bound.find((c): c is Extract<Bound, { component: "Select" | "Slider" | "DateRange" }> =>
        c.id === request.component_id && CONTROLS.includes(c.component));
      requireUI(control, "Only Select, Slider and DateRange controls hold a filter");
      validateFilter(control.component, compiled.tables.find(table => table.id === control.result_id)!, control.field, request.value);
      view.filters[control.id] = request.value;
    } else if (request.action === "clear") {
      if (request.component_id) {
        requireUI(view.filters[request.component_id] !== undefined, "That control has no saved filter");
        delete view.filters[request.component_id];
      } else view.filters = {};
    } else if (request.action === "simulate") {
      const scenario = bound.find((c): c is WhatIf => c.id === request.component_id && c.component === "WhatIf");
      requireUI(scenario, "Only a WhatIf control holds a scenario");
      requireUI(request.percent >= scenario.min && request.percent <= scenario.max, `Use a scenario between ${scenario.min}% and ${scenario.max}%`);
      view.scenarios[scenario.id] = request.percent;
    }
    const revision = saved.revision + 1;
    const restyle = request.action === "restyle";
    const patch = restyle ? this.adapter.patch(saved.surface_id, saved.spec, next) : undefined;
    const nextSaved: SavedPresentation = { surface_id: saved.surface_id, revision, spec: next, digest: compiled.digest, view };
    const messages = restyle ? patch ?? [compiled.message] : [];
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
  const column = table.rows.map(row => row[table.fields.indexOf(field)]);
  if (component === "Select") {
    requireUI(column.some(cell => cell === value), "The filter value is not in the saved data");
  } else if (component === "Slider") {
    requireUI(typeof value === "number" || (typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value)), "A slider filter needs a number");
    const numbers = column.map(Number);
    const bound = Number(value);
    requireUI(Number.isFinite(bound) && bound >= Math.min(...numbers) && bound <= Math.max(...numbers), "The slider value is outside the saved data");
  } else {
    requireUI(value !== null && typeof value === "object" && !Array.isArray(value), "A date filter needs a start and an end date");
    const { start, end } = value;
    requireUI(start !== undefined || end !== undefined, "Provide a start or an end date");
    requireUI((start ?? end!) <= (end ?? start!), "The start date is after the end date");
    const days = column.map(cell => isoDay(cell));
    const first = days.reduce((a, b) => a < b ? a : b), last = days.reduce((a, b) => a > b ? a : b);
    requireUI((!start || (start >= first && start <= last)) && (!end || (end >= first && end <= last)), "The date is outside the saved data");
  }
}
