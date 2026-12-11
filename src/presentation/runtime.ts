import { createHash } from "node:crypto";
import type { TaskRecord } from "../agent/runtime.js";
import { checkAnalysisAnswer } from "../agent/analysis-workflow.js";
import { AppError } from "../errors.js";
import { A2UIAdapter } from "./adapter.js";
import type { DataBindingResolver } from "./bindings.js";
import { parseSpec, type PresentationSpec } from "./spec.js";

export interface SavedPresentation {
  surface_id: string;
  revision: 1;
  spec: PresentationSpec;
  digest: string;
}

export class PresentationRuntime {
  private adapter = new A2UIAdapter();
  constructor(private resolver: DataBindingResolver) {}

  private async compile(owner: string, task: TaskRecord, input: unknown) {
    const { analysis_review: review, analysis_plan: plan } = task;
    if (!review || plan?.scope_status !== "ready") {
      throw new AppError("ANALYSIS_REVIEW_REQUIRED", "Review the saved data before composing a presentation");
    }
    const { spec, bound, ids } = parseSpec(input);
    const data = await this.resolver.resolve(owner, task.session_id, review, ids, bound);
    const surface_id = "ui_" + task.id;
    const message = this.adapter.compile(surface_id, spec, data);
    if (Buffer.byteLength(JSON.stringify(message)) > 600 * 1024) {
      throw new AppError("INVALID_INPUT", "Presentation response exceeds 600 KiB");
    }
    const digest = createHash("sha256").update(JSON.stringify([owner, task.session_id, plan, review, message])).digest("hex");
    return { saved: { surface_id, revision: 1 as const, spec, digest }, message };
  }

  async stage(owner: string, task: TaskRecord, spec: unknown): Promise<SavedPresentation> {
    if (task.status !== "running") throw new AppError("NO_ACTIVE_TASK", "A running task is required");
    return (await this.compile(owner, task, spec)).saved;
  }

  async read(owner: string, task: TaskRecord, saved?: SavedPresentation) {
    if (!saved || saved.revision !== 1 || task.surface_id !== saved.surface_id || task.status !== "succeeded"
      || !task.answer || !checkAnalysisAnswer(task.analysis_plan, task.analysis_review, task.answer).ok) {
      throw new AppError("TASK_NOT_FOUND", "No published presentation for this task");
    }
    const current = await this.compile(owner, task, saved.spec);
    if (current.saved.digest !== saved.digest || current.saved.surface_id !== task.surface_id) {
      throw new AppError("RESULT_FAILED", "Presentation evidence changed");
    }
    return { revision: saved.revision, messages: [current.message], review: task.analysis_review };
  }
}
