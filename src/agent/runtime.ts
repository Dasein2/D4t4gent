import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  type AgentSession,
} from "@earendil-works/pi-coding-agent";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import type { AppConfig, ThinkingLevel } from "../config.js";
import type { ConnectionConfig } from "../db/types.js";
import { DbSession, type DbOperation } from "../db/session.js";
import type { SourceRequest } from "../db/source-operations.js";
import { AppError, isAppError } from "../errors.js";
import type { CalculationFile } from "../results/batches.js";
import type { ResultMeta, ResultStore } from "../results/store.js";
import type { AnalysisRuntime } from "../analysis/execution/runtime.js";
import { sha256 } from "../analysis/execution/protocol.js";
import type { PresentationRuntime, SavedPresentation, StagedPresentation } from "../presentation/runtime.js";
import type { WorkspaceQuery } from "../analysis/workspace.js";
import { TaskSkills, type SkillRegistry } from "../skills/registry.js";
import type { ArtifactService } from "../artifacts/service.js";
import type { DiagramArtifact, DiagramRequest } from "../artifacts/diagram-types.js";
import { buildSystemPrompt } from "./prompts.js";
import { visualGuidance, visualRequest } from "./visual-request.js";
import { authorizeVisualTool, confirmedScope, needsDailyQuery, planGuidance, recommendVisualPlan, usesTrend, VisualPlan, visualToolAllowed, type VisualSuggestion } from "./visual-plan.js";
import { validatePlannedView } from "../presentation/visual-plan.js";
import { localTools, missingDelivery, type Deliveries } from "./completion.js";
import { modelTool } from "./model-schema.js";
import { leanGuidance, selectModelTools, projectTools, toolFootprint, ToolLeases, type ToolFootprint, type ToolGroup } from "./tool-profile.js";
import { createDatabaseTools, selectTools, toolCatalog, SOURCE_TOOLS, type ToolInfo, type ToolRuntime } from "./tools.js";
import { EventBroker, type TaskEvent } from "./events.js";
import { supportsImageInput, type ModelHandle } from "./model.js";
import {
  attachmentContext, attachmentMarker, importAttachments, safeAttachmentError, type PreparedAttachments, type TaskAttachment,
} from "./task-attachments.js";
import type { HistoryStore } from "./history.js";
import { taskActivity, type ActivitySummary } from "./task-activity.js";
import { generateSessionTitle, type GeneratedSessionTitle } from "./session-title.js";
import type { GlossaryStore } from "../glossary/store.js";
import type { GlossaryHit } from "../glossary/types.js";
import { withGlossaryPrompt } from "../glossary/match.js";
import { businessContextPrompt, contextSummary } from "../business-context/store.js";
import type { BusinessContextFile } from "../business-context/types.js";
import { promptWithContext, viewSelection, type TaskContext, type TaskContextInput } from "./task-context.js";
import { ASK_USER, CLARIFICATION_WAIT_MS, MAX_CLARIFICATIONS, clarificationPrompt, isFreeTextOption, type ClarificationAnswer, type TaskClarification } from "./clarification.js";
import { answerRepairPrompt, checkAnalysisAnswer, citationRepairIssue, type AnalysisPlan, type AnalysisPlanInput, type AnalysisReview } from "./analysis-workflow.js";
import { describeTaskError, type TaskErrorInfo } from "./task-errors.js";
import { recoveryEvidence, recoveryPlan, reviewProblem, usesParentEvidence, VERIFY_TOOLS, type ReviewFailure, type RepairFailure } from "./review-recovery.js";

export type TaskStatus = "queued" | "running" | "waiting_for_user" | "succeeded" | "failed" | "cancelled" | "incomplete";

export interface TaskUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
}

export interface TaskRecord {
  attachments?: TaskAttachment[];
  context?: TaskContext;
  glossary_hits?: GlossaryHit[];
  id: string;
  session_id: string;
  goal: string;
  status: TaskStatus;
  created_at: string;
  started_at?: string;
  finished_at?: string;
  /** Classified when the task finishes: category, plain-language title and next step ride along with the raw code and message. */
  error?: TaskErrorInfo;
  usage?: TaskUsage;
  tool_footprint?: ToolFootprint[];
  turns: number;
  max_turns?: number;
  queries_used: number;
  execution_ms?: number;
  waiting_ms?: number;
  clarifications?: TaskClarification[];
  analysis_plan?: AnalysisPlan;
  visual_plan?: VisualPlan;
  analysis_review?: AnalysisReview;
  deliveries?: Deliveries;
  original_goal?: string;
  recovery_results?: string[];
  evidence_status?: "bound" | "reviewed" | "limited" | "unverified";
  surface_id?: string;
  results: string[];
  reused_results?: string[];
  business_results?: string[];
  /** Chart artifacts produced by this task, in creation order. */
  artifacts?: string[];
  calculation_files?: CalculationFile[];
  diagrams?: string[];
  /** Last non-empty assistant message; the report a polling client can read without SSE. */
  answer?: string;
  /** UI execution-process summary; optional for older saved tasks. */
  activity?: ActivitySummary;
  operations?: Partial<Record<DbOperation["kind"], { count: number; duration_ms: number }>>;
  source_requests?: Partial<Record<SourceRequest["kind"], { count: number; duration_ms: number }>>;
  source_recovery?: { code: "SESSION_UNAVAILABLE"; in_flight: string[]; in_flight_requests?: number[] };
}

interface QueueItem {
  record: TaskRecord;
  maxTurns: number;
  resumed?: boolean;
}

type QuestionInput = Pick<TaskClarification, "question" | "impact" | "options">;
type StagedQuestion = QuestionInput & Pick<TaskClarification, "visualization" | "result_id"> & { id: string; kind: "follow_up" };

interface FinalAssistantMessage {
  stopReason?: string;
  errorMessage?: string;
  text: string;
  hasTools: boolean;
}

const TASK_ID = () => `task_${randomUUID().replace(/-/g, "").slice(0, 20)}`;

/**
 * One analysis session = one pinned database connection + one pi agent session.
 * Database work is serialised by DbSession; tasks are serialised here.
 */
export class AnalysisSession {
  private constructor(
    readonly id: string,
    readonly ownerKey: string,
    readonly db: DbSession,
    private readonly agent: AgentSession,
    readonly tools: readonly ToolInfo[],
    private readonly broker: EventBroker,
    private readonly app: AppConfig,
    private readonly sessionRef: { current?: TaskRecord },
    private readonly artifacts: ArtifactService,
    readonly businessContextScope: string,
    private readonly contextRef: { files: BusinessContextFile[]; prompt: string },
    private readonly history?: HistoryStore,
    private readonly glossary?: GlossaryStore,
    readonly assetRef?: string,
    private readonly python?: AnalysisRuntime,
    private readonly skillsRevision?: string,
    private readonly resultStore?: ResultStore,
  ) {}

  readonly createdAt = new Date();
  private lastUsedAt = new Date();
  private closed = false;
  private draining = false;
  private changingModel = false;
  private runningSavedQuery = false;
  private modelSelection?: { provider: string; modelId: string; thinkingLevel?: ThinkingLevel };
  private current?: TaskRecord;
  /** Last valid staged view of the running task, bound to the evidence review that authorized it. */
  private staged?: { task: TaskRecord; review: AnalysisReview; staged: StagedPresentation };
  private clarificationTimer?: ReturnType<typeof setTimeout>;
  private stagedQuestion?: StagedQuestion;
  private readonly queue: QueueItem[] = [];
  private readonly tasks = new Map<string, TaskRecord>();
  private readonly uploads = new WeakMap<TaskRecord, PreparedAttachments>();
  private settledResolve?: (aborted: boolean) => void;
  private abortRequested = false;
  private timedOut = false;
  private taskDeadline = 0;
  private turns = 0;
  private maxTurns = 0;
  private turnBudgetExceeded = false;
  private settledAborted = false;
  private finalMessage?: FinalAssistantMessage;
  private answerBeforeCitationRepair?: string;
  private reviewFailure?: ReviewFailure;
  private readonly summaries = new WeakMap<AnalysisReview, string>();
  private readonly freshResults = new Set<string>();
  private readonly requestedGroups = new ToolLeases();
  private savedAvailable = false;
  private readonly sourceInFlight = new Set<string>();
  private readonly sourceRequestsInFlight = new Set<number>();
  private sharedAssetFailure?: { code: string; message: string };
  /** Display name of the session, persisted with the snapshot; null until generated or renamed. */
  private title?: string;

  static async create(options: {
    config: ConnectionConfig;
    app: AppConfig;
    results: ResultStore;
    artifacts: ArtifactService;
    createDiagram?: (sessionId: string, request: DiagramRequest) => Promise<DiagramArtifact>;
    model: ModelHandle;
    broker: EventBroker;
    ownerKey: string;
    history?: HistoryStore;
    glossary?: GlossaryStore;
    sessionId?: string;
    shared?: import("../db/shared-assets.js").SharedConnectionAccess;
    assetRef?: string;
    title?: string;
    modelSelection?: { provider: string; modelId: string; thinkingLevel?: ThinkingLevel };
    businessContext: { scope: string; files: BusinessContextFile[] };
    presentation?: PresentationRuntime;
    python?: AnalysisRuntime;
    workspaceList?: (sessionId: string, input: WorkspaceQuery) => Promise<Record<string, unknown>>;
    skills?: SkillRegistry;
    skillsRevision?: string;
  }): Promise<AnalysisSession> {
    const { app, config, broker } = options;
    const db = await DbSession.open({ config, app, results: options.results, sessionId: options.sessionId, shared: options.shared });
    const cwd = join(app.dataDir, "workspaces", db.id);
    const files = options.businessContext.files;
    const contextRef = { files, prompt: businessContextPrompt(files) };
    const sessionRef: { current?: TaskRecord } = {};
    let session: AgentSession;
    let tools: ToolInfo[];
    let analysis: AnalysisSession;
    const python = options.python;
    const skills = options.skills;
    let taskSkills: TaskSkills | undefined;
    try {
      await mkdir(cwd, { recursive: true });
      const toolRuntime: ToolRuntime = {
        db,
        budgets: app.budgets,
        artifacts: options.artifacts,
        canvasesEnabled: Boolean(options.presentation && app.uiEvents && app.persistentCanvases),
        wantsPresentation: () => Boolean(options.presentation && sessionRef.current && !analysis.answerBeforeCitationRepair && visualRequest(sessionRef.current)),
        createDiagram: options.createDiagram ? request => options.createDiagram!(db.id, request) : undefined,
        currentTaskId: () => sessionRef.current?.id,
        targetScope: () => sessionRef.current?.context?.target_scope,
        taskStatus: () => (sessionRef.current ? { ...sessionRef.current, max_turns: sessionRef.current.max_turns ?? app.budgets.maxTurns } : { status: "idle" }),
        cancelActive: () => db.cancel(),
        askUser: (input) => analysis.stageClarification(input),
        analysisPlan: () => sessionRef.current?.analysis_plan,
        analysisWaiting: () => Boolean(analysis.stagedQuestion),
        setAnalysisPlan: (input, suggestion) => analysis.setAnalysisPlan(input, suggestion),
        setAnalysisReview: (review, summary) => analysis.setAnalysisReview(review, summary),
        invalidateAnalysisReview: () => {
          const task = sessionRef.current;
          if (task?.analysis_review) {
            analysis.withdrawPresentation("REVIEW_INVALIDATED");
            analysis.reviewFailure = "invalidated";
            delete task.analysis_review;
            analysis.saveTask(task);
          }
        },
        recoveryMode: () => sessionRef.current?.context?.recovery,
        authorizeTaskTool: (name, input) => {
          const task = sessionRef.current;
          if (task?.context?.visualization) {
            db.assertAssetAccess();
            authorizeVisualTool(task, name, input);
          }
          if (task?.context?.recovery === "continue") {
            db.assertAssetAccess?.();
            if (!CONTINUE_TOOLS.has(name)) throw new AppError("FORBIDDEN", "继续分析只允许使用已存结果。");
          }
          if (task?.context?.recovery !== "verify") return;
          db.assertAssetAccess?.();
          const parent = analysis.getTask(task.context.reply_to!);
          if (!VERIFY_TOOLS.has(name) || (name === "result_read" && !recoveryEvidence(parent).results.has((input as { result_id: string }).result_id)))
            throw new AppError("FORBIDDEN", "仅允许核对原回答的已保存依据。");
          if (name === "analysis_review" && !usesParentEvidence(parent, input as AnalysisReview))
            throw new AppError("ANALYSIS_REVIEW_REQUIRED", "仅能复核原回答的结果和图表。");
        },
        sourceBlocked: () => Boolean(sessionRef.current?.source_recovery) || db.snapshot().status === "unavailable",
        publishPresentation: options.presentation ? async (input, signal) => {
          const task = sessionRef.current;
          const plan = task?.analysis_plan;
          if (!task || task.status !== "running" || plan?.scope_status !== "ready" || analysis.stagedQuestion)
            throw new AppError("ANALYSIS_REVIEW_REQUIRED", "Set a ready plan before presenting results");
          const original = task.analysis_review;
          db.assertAssetAccess();
          if (task.context?.visualization) {
            if (!task.visual_plan) throw new AppError("ANALYSIS_SCOPE_REQUIRED", "请先确认可视化方案。");
            input = await validatePlannedView(task.visual_plan, input, options.artifacts, db.id, task.context.visualization.result_id);
          }
          let review = original;
          let staged: StagedPresentation;
          let dashboard = input.dashboard;
          if (dashboard) {
            if (analysis.staged?.task === task) throw new AppError("ANALYSIS_REVIEW_REQUIRED", "A view is already staged. Use components to revise it.");
            // rows selects prose citations, never data points. Preserve any existing review in full.
            if (dashboard.trend && !original)
              dashboard = { ...dashboard, rows: [...new Set(dashboard.rows)].slice(0, 2) };
            ({ review, staged } = await options.presentation!.stageDashboard(options.ownerKey, task, dashboard));
          } else {
            if (!review) throw new AppError("ANALYSIS_REVIEW_REQUIRED", "Review displayed cells first or supply dashboard alone");
            const previous = analysis.staged?.task === task && analysis.staged.review === review ? analysis.staged.staged.saved : undefined;
            staged = await options.presentation!.stage(options.ownerKey, task, input, previous);
          }
          if (signal?.aborted || analysis.closed || analysis.abortRequested || analysis.timedOut || analysis.stagedQuestion
            || task !== sessionRef.current || task.status !== "running" || task.analysis_plan !== plan || task.analysis_review !== original) {
            throw new AppError("TASK_CANCELLED", "Presentation no longer has an active reviewed task");
          }
          db.assertAssetAccess();
          if (review !== original) analysis.setAnalysisReview(review);
          analysis.stagePresentation(task, review, staged);
          if (dashboard) {
            const citations = [...new Set(dashboard.rows)].map((row, i) => ({
              row, dimension: review.refs[2 * i], measure: review.refs[2 * i + 1],
            }));
            return { surface_id: staged.saved.surface_id, revision: staged.saved.revision, citations,
              next: staged.summary
                ? "Final response must be the single line [[dashboard]] and stop. It renders the reviewed dashboard summary with inline citations. Do not append a scope note, explanation, other numbers, or tools."
                : "Answer now. Cite every dimension and measure beside its value in the same row. No further tools." };
          }
          return { surface_id: staged.saved.surface_id, revision: staged.saved.revision };
        } : undefined,
        workspaceList: options.workspaceList ? input => options.workspaceList!(db.id, input) : undefined,
        loadSkill: skills ? (callId, input) => {
          const task = sessionRef.current;
          if (!task || task.status !== "running" || analysis.closed || analysis.abortRequested || analysis.timedOut) {
            throw new AppError("NO_ACTIVE_TASK", "Skills can only be loaded for a running task");
          }
          if (taskSkills?.task.taskId !== task.id) {
            taskSkills = new TaskSkills(skills, { ownerKey: options.ownerKey, sessionId: db.id, taskId: task.id }, join(app.dataDir, "audit"));
          }
          return taskSkills.load(callId, input);
        } : undefined,
        science: python?.science,
        coreTools: Boolean(app.coreTools && options.workspaceList),
        revealGroup: app.leanTools && options.workspaceList ? group => {
          if (sessionRef.current?.status !== "running") throw new AppError("NO_ACTIVE_TASK", "Missing active task");
          analysis.requestedGroups.grant(group, analysis.turns);
        } : undefined,
        executeCode: python ? (toolCallId, input, signal) => {
          const task = sessionRef.current;
          if (!task || task.status !== "running") throw new AppError("NO_ACTIVE_TASK", "Python requires a running task");
          const version = db.shared?.version;
          if (db.shared && version === undefined) throw new AppError("ASSET_CHANGED", "The shared asset version is unavailable");
          return python.execute({
            ownerKey: options.ownerKey, sessionId: db.id, taskId: task.id, toolCallId, deadline: analysis.taskDeadline,
            asset: db.shared && version !== undefined ? { ref: db.shared.ref, version } : undefined,
            assertActive: () => {
              if (analysis.closed || analysis.abortRequested || sessionRef.current !== task || task.status !== "running") {
                throw new AppError("TASK_CANCELLED", "The Python execution no longer has an active task");
              }
              if (analysis.timedOut) throw new AppError("TASK_TIMEOUT", "The task execution budget has expired");
              db.assertAssetAccess();
            },
          }, input, signal);
        } : undefined,
      };
      const caps = db.capabilitiesView;
      const customTools = selectTools(createDatabaseTools(toolRuntime), caps);
      const modelTools = selectModelTools(customTools, Boolean(toolRuntime.coreTools));
      const modelNames = new Set(modelTools.map(tool => tool.name));
      tools = toolCatalog(modelTools);
      const settingsManager = SettingsManager.inMemory({ compaction: { enabled: true } });
      const resourceLoader = new DefaultResourceLoader({
        cwd,
        agentDir: join(app.dataDir, "pi", "agent"),
        settingsManager,
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        systemPrompt: buildSystemPrompt(caps, app.budgets, modelNames, toolRuntime.canvasesEnabled)
          + (skills ? "\n\n" + skills.prompt : "")
          + (toolRuntime.revealGroup ? "\n" + leanGuidance(modelNames) : app.compactTools ? "\nOnly tools currently declared are callable. A ready analysis_plan reveals enabled review, Python and presentation tools. Do not plan a simple lookup just to unlock tools." : ""),
        extensionFactories: [(pi) => {
          pi.on("before_provider_request", event => {
            const task = sessionRef.current;
            if (task?.status !== "running") return;
            const footprint = toolFootprint(event.payload);
            if (footprint) {
              if (app.measureTools) (task.tool_footprint ??= []).push(footprint);
              else task.tool_footprint = [footprint];
            }
          });
          // Pi snapshots executable tools for a prompt. Also filter the provider's
          // declarations on every turn; the tool wrapper blocks stale/in-flight calls.
          pi.on("context_with_system", ({ messages }) => {
            const sourceBlocked = sessionRef.current?.source_recovery || db.snapshot().status === "unavailable";
            const pythonBlocked = python && !python.available;
            const task = sessionRef.current;
            const activeSkills = task?.status === "running" && taskSkills?.task.taskId === task.id ? taskSkills : undefined;
            const lean = Boolean(toolRuntime.revealGroup && task);
            const verify = task?.context?.recovery === "verify";
            // Pi persists prompt() inputs. Project images only into this task's provider request.
            const images = task?.status === "running" ? analysis.uploads.get(task)?.images : undefined;
            const imageMessage = task && images?.length ? messages.findLast(message => message.role === "user" &&
              (typeof message.content === "string" ? message.content.endsWith(attachmentMarker(task.id))
                : message.content.some(part => part.type === "text" && part.text.endsWith(attachmentMarker(task.id))))) : undefined;
            return { messages: messages.map(message => {
              if (images && message === imageMessage && message.role === "user") {
                const parts = typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content;
                return { ...message, content: [...parts, ...images] };
              }
              if (message.role === "system" && message.toolsAdded) {
                const allowed = message.toolsAdded.filter(tool => !(sourceBlocked && SOURCE_TOOLS.has(tool.name))
                  && visualToolAllowed(task, tool.name)
                  && (task?.context?.recovery !== "continue" || CONTINUE_TOOLS.has(tool.name))
                  && !(pythonBlocked && tool.name === "execute_code") && (!verify || VERIFY_TOOLS.has(tool.name)));
                return { ...message, toolsAdded: projectTools(allowed, {
                  lean, compact: Boolean(app.compactTools), plan: task?.analysis_plan, reviewed: !!task?.analysis_review,
                  interactive: !!(task && options.presentation && visualRequest(task)),
                  proposing: !!task?.context?.visualization && !task.visual_plan,
                  saved: lean && analysis.savedAvailable, groups: lean ? analysis.requestedGroups.active(analysis.turns) : new Set<ToolGroup>(),
                  workerUnavailable: !!task?.deliveries?.worker_reason,
                }).map(tool => modelTool(tool, session?.model?.api ?? options.model.model.api)) };
              }
              if (activeSkills && message.role === "toolResult" && message.toolName === "skill_load"
                  && (message.details as { task_id?: string } | undefined)?.task_id === task?.id) {
                const body = activeSkills.body(message.toolCallId);
                if (body) return { ...message, content: [...message.content, { type: "text" as const, text: body }] };
              }
              return message;
            }) };
          });
          pi.on("message_end", ({ message }) => {
            if (message.role !== "assistant" || !message.errorMessage) return;
            const errorMessage = safeAttachmentError(message.errorMessage, sessionRef.current?.attachments);
            if (errorMessage !== message.errorMessage) return { message: { ...message, errorMessage } };
          });
          pi.on("before_agent_start", (event) => {
            // Provider-only projection. Do not retain reference bodies in Pi’s transcript.
            const task = sessionRef.current;
            const hits = task?.glossary_hits;
            const route = task && options.presentation && !analysis.answerBeforeCitationRepair
              ? task.context?.visualization ? planGuidance(task) : visualGuidance(visualRequest(task), !!toolRuntime.canvasesEnabled) : "";
            if (!contextRef.files.length && !hits?.length && !route) return;
            const base = contextRef.files.length ? event.systemPrompt + "\n\n## Business Context\n" + contextRef.prompt : event.systemPrompt;
            return { systemPrompt: withGlossaryPrompt(base, hits) + (route ? "\n\n" + route : "") };
          });
        }],
      });
      await resourceLoader.reload();
      const created = await createAgentSession({
        cwd,
        agentDir: join(app.dataDir, "pi", "agent"),
        model: options.model.model,
        modelRuntime: options.model.runtime,
        thinkingLevel: app.model.thinkingLevel,
        sessionManager: SessionManager.continueRecent(cwd, join(app.dataDir, "conversations", db.id)),
        settingsManager,
        resourceLoader,
        noTools: "builtin",
        tools: [...modelNames],
        excludeTools: ["mcp__*"],
        customTools: modelTools,
      });
      session = created.session;
    } catch (error) {
      await db.close().catch(() => undefined);
      throw error;
    }

    analysis = new AnalysisSession(
      db.id,
      options.ownerKey,
      db,
      session,
      tools,
      broker,
      app,
      sessionRef,
      options.artifacts,
      options.businessContext.scope,
      contextRef,
      options.history,
      options.glossary,
      options.assetRef,
      options.python,
      options.skillsRevision ?? skills?.revision,
      options.results,
    );
    if (options.sessionId) {
      for (const task of options.history?.listTasks(db.id, options.ownerKey) ?? []) analysis.tasks.set(task.id, task);
    }
    analysis.title = options.title;
    analysis.modelSelection = options.modelSelection;
    // Preserve Pi's existing hooks. The assistant message exposes the full batch, so
    // no sibling tool can start even if it precedes ask_user in the model's output.
    const beforeToolCall = session.agent.beforeToolCall;
    session.agent.beforeToolCall = async (context, signal) => {
      if (context.toolCall.name !== ASK_USER &&
          (analysis.stagedQuestion || context.assistantMessage.content.some(part => part.type === "toolCall" && part.name === ASK_USER))) {
        return { block: true, terminate: true, reason: "Other tools cannot run in the same turn as ask_user." };
      }
      return beforeToolCall?.(context, signal);
    };
    const finishTurn = session.agent.finishTurn;
    session.agent.finishTurn = async (turn, signal) => {
      const decision = await finishTurn?.(turn, signal);
      if (!analysis.stagedQuestion) return decision || undefined;
      // End this Pi run after the tool results have been recorded, without aborting it.
      // A stale queued steer is not an answer to the pending question.
      if (session.pendingMessageCount) {
        session.clearQueue();
        if (analysis.current) broker.publish(analysis.current.id, "notice", { code: "CLARIFICATION_PENDING", text: "未送达的插入指令未执行。请在追问卡片中重新补充。" });
      }
      return { action: "end" };
    };
    analysis.agent.subscribe((event) => {
      analysis.mapEvent(event);
    });
    return analysis;
  }

  // ---------------------------------------------------------------- lifecycle

  get effectiveTools() {
    const blocked = this.db.snapshot().status === "unavailable" || Boolean(this.current?.source_recovery);
    return this.tools.filter(t => (this.current?.context?.recovery !== "verify" || VERIFY_TOOLS.has(t.name))
      && visualToolAllowed(this.current, t.name)
      && (this.current?.context?.recovery !== "continue" || CONTINUE_TOOLS.has(t.name))
      && !(blocked && SOURCE_TOOLS.has(t.name)) && (t.name !== "execute_code" || this.python?.available));
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get imageInput(): boolean {
    return supportsImageInput(this.agent.model);
  }

  /** Reject an in-flight upload if the destination was switched while parsing. */
  captureUploadTarget() {
    const model = this.agent.model;
    return () => {
      if (this.agent.model !== model || this.isBusy)
        throw new AppError("SESSION_BUSY", "会话或模型已变化，请确认后重新发送附件。");
    };
  }

  get isBusy(): boolean {
    return this.runningSavedQuery || this.changingModel || this.draining || this.current?.status === "waiting_for_user" || !this.agent.isIdle;
  }

  async runSavedQuery(sql: string, label: string) {
    if (this.closed) throw new AppError("SESSION_CLOSED", "Session is closed");
    if (this.isBusy) throw new AppError("SESSION_BUSY", "当前会话正在执行，请稍后再试。");
    this.runningSavedQuery = true;
    try {
      this.db.validateSavedQuery(sql);
      return await this.db.query(sql, { label });
    } finally { this.runningSavedQuery = false; }
  }

  /** Reserve the session before any asynchronous credential/catalogue work. */
  async changeModel(resolve: () => Promise<ModelHandle>, thinkingLevel?: ThinkingLevel): Promise<void> {    if (this.closed) throw new AppError("SESSION_CLOSED", "Session is closed");
    if (this.isBusy) throw new AppError("SESSION_BUSY", "请等待当前任务结束后再切换模型。");
    this.changingModel = true;
    try {
      const handle = await resolve();
      if (this.closed) throw new AppError("SESSION_CLOSED", "Session is closed");
      if (!handle.hasAuth) throw new AppError("MODEL_NOT_CONFIGURED", "目标渠道未配置凭证，请先在模型管理中配置。");
      const runtime = this.agent.modelRuntime;
      const model = handle.model;
      // Register only the destination on this session's isolated runtime. New channels work
      // immediately; no refresh of another session's pinned catalogue or credentials occurs.
      const source = handle.runtime.getProvider(model.provider);
      if (!source) throw new AppError("INVALID_INPUT", "目标渠道不存在。");
      const previousProvider = runtime.getProvider(model.provider);
      const previousAuth = await runtime.getAuth(model.provider);
      const previousModel = this.agent.model;
      const previousThinking = this.agent.thinkingLevel;
      const previousSelection = this.modelSelection;
      const auth = await handle.runtime.getAuth(model);
      try {
        runtime.registerNativeProvider(source);
        if (auth?.auth.apiKey) await runtime.setRuntimeApiKey(model.provider, auth.auth.apiKey);
        await this.agent.setModel(model, { persist: false });
        if (thinkingLevel !== undefined) this.agent.setThinkingLevel(thinkingLevel, { persist: false });
        this.modelSelection = { provider: model.provider, modelId: model.id, thinkingLevel: this.agent.thinkingLevel as ThinkingLevel };
        this.history?.saveSession(this.ownerKey, this.snapshot());
      } catch (error) {
        // A rejected credential/model/persistence update must leave a usable old selection.
        if (previousProvider) runtime.registerNativeProvider(previousProvider);
        else runtime.unregisterProvider(model.provider);
        if (previousAuth?.auth.apiKey) await runtime.setRuntimeApiKey(model.provider, previousAuth.auth.apiKey);
        else await runtime.removeRuntimeApiKey(model.provider);
        if (previousModel && this.agent.model !== previousModel) await this.agent.setModel(previousModel, { persist: false });
        this.agent.setThinkingLevel(previousThinking, { persist: false });
        this.modelSelection = previousSelection;
        throw error;
      }
    } finally { this.changingModel = false; }
  }

  /**
   * Changes how hard this session's model thinks. pi clamps the request to the levels the model
   * declares, and the effective level is recorded on the snapshot so a reconnect keeps it instead of
   * falling back to the console default. Nothing here touches other sessions or the global default.
   */
  setThinkingLevel(level: ThinkingLevel): void {
    if (this.closed) throw new AppError("SESSION_CLOSED", "Session is closed");
    if (this.isBusy) throw new AppError("SESSION_BUSY", "请等待当前任务结束后再调整思考强度。");
    this.agent.setThinkingLevel(level, { persist: false });
    const model = this.agent.model as { id?: string; provider?: string } | undefined;
    if (model?.provider && model.id) {
      this.modelSelection = { provider: model.provider, modelId: model.id, thinkingLevel: this.agent.thinkingLevel as ThinkingLevel };
    }
    this.history?.saveSession(this.ownerKey, this.snapshot());
  }

  businessContextSelection() {
    return this.contextRef.files.map(contextSummary);
  }

  setBusinessContext(files: BusinessContextFile[]): void {
    if (this.closed) throw new AppError("SESSION_CLOSED", "Session is closed");
    if (this.isBusy) throw new AppError("SESSION_BUSY", "请等待当前任务结束后再应用业务上下文。");
    const before = this.contextRef.files;
    if (before.length === files.length && before.every((f, i) => f.revision === files[i]?.revision)) return;
    const active = files.map(contextSummary);
    this.history?.saveSession(this.ownerKey, { ...this.snapshot(), business_context: active }, undefined,
      { scope: this.businessContextScope, files });
    this.contextRef.files = files;
    this.contextRef.prompt = businessContextPrompt(files);
  }

  get expiresAt(): Date {
    return this.db.expiresAt;
  }

  touch(): void {
    this.lastUsedAt = new Date();
    this.db.touch();
  }

  snapshot() {
    return {
      ...this.db.snapshot(),
      image_input: this.imageInput,
      ...(this.assetRef ? { assetRef: this.assetRef } : {}),
      ...(this.skillsRevision ? { skills_revision: this.skillsRevision } : {}),
      title: this.title ?? null,
      tasks: [...this.tasks.values()].slice(-20).map((task) => ({
        id: task.id,
        status: task.status,
        goal: task.goal.slice(0, 200),
        created_at: task.created_at,
        finished_at: task.finished_at,
      })),
      current_task_id: this.current && ["queued", "running", "waiting_for_user"].includes(this.current.status) ? this.current.id : null,
      queued_tasks: this.queue.length,
      business_context: this.businessContextSelection(),
      agent: {
        model: String((this.agent.model as { id?: string } | undefined)?.id ?? "unknown"),
        provider: this.agent.model?.provider ?? null,
        thinking_level: this.agent.thinkingLevel,
        thinking_levels: this.agent.model ? getSupportedThinkingLevels(this.agent.model) : null,
        context_window: this.agent.model?.contextWindow ?? null,
        selection: this.modelSelection ?? null,
        turns: this.turns,
        context_usage: safeContextUsage(this.agent),
        context_compacting: this.agent.isCompacting,
      },
    };
  }

  /** Names the session from its live transcript with the session's own model and persists it. */
  async generateTitle(): Promise<GeneratedSessionTitle> {
    if (this.closed) throw new AppError("SESSION_CLOSED", "Session is closed");
    const result = await generateSessionTitle(this.agent.agent);
    this.setTitle(result.title);
    return result;
  }

  setTitle(title: string): void {
    this.title = title;
    this.history?.saveSession(this.ownerKey, this.snapshot());
  }

  getTask(taskId: string): TaskRecord {
    const task = this.tasks.get(taskId);
    if (!task) throw new AppError("NOT_FOUND", `Task ${taskId} not found`);
    return task;
  }

  listTasks(): TaskRecord[] {
    return [...this.tasks.values()];
  }

  // ------------------------------------------------------------------- tasks

  submit(goal: string, options: { maxTurns?: number; context?: TaskContextInput; uploads?: PreparedAttachments } = {}): TaskRecord {
    this.db.assertAssetAccess?.();
    if (this.closed) throw new AppError("SESSION_CLOSED", "Session is closed");
    if (this.changingModel) throw new AppError("SESSION_BUSY", "正在切换模型，请稍后发送。");
    if (options.uploads) {
      if (this.isBusy) throw new AppError("SESSION_BUSY", "请等当前任务结束后再发送附件。");
      if (options.context?.recovery) throw new AppError("INVALID_INPUT", "复核或重算时不能添加新附件。");
      if (options.uploads.images.length && !this.imageInput)
        throw new AppError("FEATURE_UNSUPPORTED", "请选择支持图片输入的模型。");
    }
    if (this.runningSavedQuery) throw new AppError("SESSION_BUSY", "正在运行已保存的 SQL，请稍后发送。");
    if (this.stagedQuestion || this.current?.status === "waiting_for_user")
      throw new AppError("SESSION_BUSY", "请先回答或取消当前分析的追问。");
    const snapshot = this.db.snapshot();
    if (snapshot.status === "unavailable") throw new AppError("SESSION_UNAVAILABLE", snapshot.unavailable_reason ?? "Open a new session");
    const maxTurns = Math.min(options.maxTurns ?? this.app.budgets.maxTurns, this.app.budgets.maxTurns);
    if (!Number.isInteger(maxTurns) || maxTurns < 1)
      throw new AppError("INVALID_INPUT", "max_turns must be a positive integer");
    if (this.queue.length >= 8) throw new AppError("TASK_QUEUE_FULL", "Too many queued tasks for this session");
    let context: TaskContext | undefined = options.context;
    const visual = context?.visualization;
    if (visual) {
      if (!this.tools.some(t => t.name === "presentation_publish"))
        throw new AppError("FEATURE_UNSUPPORTED", "当前会话未启用交互视图。");
      if (context?.recovery || (visual.result_id && (context?.view_revision || options.uploads)))
        throw new AppError("INVALID_INPUT", "请单独选择待可视化的结果。");
      if (visual.result_id) {
        const parent = context?.reply_to && this.getTask(context.reply_to);
        if (!parent || parent.status !== "succeeded" || !parent.results.includes(visual.result_id))
          throw new AppError("INVALID_INPUT", "请选择当前会话中已完成分析的结果。");
      }
    }
    if (context?.view_revision !== undefined) {
      if (!context.reply_to || context.recovery) throw new AppError("INVALID_INPUT", "请选择当前会话中已发布的视图。");
      const parent = this.getTask(context.reply_to);
      const saved = this.history?.presentation(parent.id, this.ownerKey);
      if (parent.status !== "succeeded" || !saved || parent.surface_id !== saved.surface_id || saved.revision !== context.view_revision)
        throw new AppError("INVALID_INPUT", "视图已变化，请重新选择「追问此视图」或取消引用。");
      context = { ...context, selected_view: viewSelection(saved, parent.goal) };
    }
    let inheritedPlan: AnalysisPlan | undefined;
    if (context?.recovery) {
      if (!context.reply_to || context.target_scope || context.tables?.length) throw new AppError("INVALID_INPUT", "请选择原会话中未通过核对的回答。");
      const parent = this.getTask(context.reply_to);
      if (context.recovery === "continue") {
        if (!["failed", "incomplete"].includes(parent.status) || !(parent.recovery_results ?? parent.results).length || parent.context?.recovery === "verify")
          throw new AppError("INVALID_INPUT", "仅可从未完成任务的已存结果继续。");
        if (parent.analysis_plan?.scope_status === "ready") inheritedPlan = { ...parent.analysis_plan, answered_at_lock: 0 };
      } else {
        inheritedPlan = recoveryPlan(parent);
        if (!inheritedPlan) throw new AppError("INVALID_INPUT", "只能对未通过数值核对的回答发起复核或重算。");
      }
      context = { ...context, target_scope: parent.context?.target_scope, tables: parent.context?.tables };
    }
    if (context?.reply_to) {
      const parent = this.getTask(context.reply_to);
      if ((!parent.answer?.trim() && context.recovery !== "continue") || ["queued", "running", "waiting_for_user"].includes(parent.status))
        throw new AppError("INVALID_INPUT", "请选择当前会话中已有最终回答的消息");
    }
    const hits = this.glossary?.match(this.businessContextScope, context?.recovery ? this.getTask(context.reply_to!).goal : goal);
    const record: TaskRecord = {
      ...(options.uploads && { attachments: options.uploads.metadata }),
      ...(hits?.length && { glossary_hits: hits }),
      ...(context && { context }),
      ...(context?.recovery === "continue" && { original_goal: this.getTask(context.reply_to!).original_goal ?? this.getTask(context.reply_to!).goal }),
      ...(inheritedPlan && { analysis_plan: inheritedPlan }),
      ...(visual?.result_id && { reused_results: [visual.result_id] }),
      id: TASK_ID(),
      session_id: this.id,
      goal,
      status: "queued",
      created_at: new Date().toISOString(),
      turns: 0,
      queries_used: 0,
      max_turns: maxTurns,
      results: [],
      artifacts: [],
    };
    if (options.uploads) this.uploads.set(record, options.uploads);
    this.tasks.set(record.id, record);
    this.queue.push({ record, maxTurns });
    this.saveTask(record);
    this.broker.publish(record.id, "task_queued", { goal });
    void this.drain();
    this.touch();
    return record;
  }

  private setAnalysisPlan(input: AnalysisPlanInput, suggestion?: VisualSuggestion): AnalysisPlan {
    const task = this.current;
    if (!task || task.status !== "running" || this.stagedQuestion || this.abortRequested || this.timedOut)
      throw new AppError("NO_ACTIVE_TASK", "No running analysis can set its scope");
    const answered = task.clarifications?.filter(question => question.answer).length ?? 0;
    const previous = task.analysis_plan;
    if (previous?.scope_status === "needs_clarification" && answered <= previous.answered_at_lock)
      throw new AppError("ANALYSIS_SCOPE_REQUIRED", "Call ask_user and wait for a scope decision before updating the locked plan.");
    const plan = { ...(task.visual_plan ? confirmedScope(input, task.visual_plan) : input), answered_at_lock: answered };
    task.analysis_plan = plan;
    if (task.analysis_review) this.reviewFailure = "invalidated";
    this.withdrawPresentation("REVIEW_INVALIDATED");
    delete task.analysis_review;
    delete task.answer;
    if (task.context?.visualization && !task.visual_plan && plan.scope_status === "ready") {
      const result_id = task.context.visualization.result_id;
      this.stageClarification({ question: "确认可视化方案", impact: "确认指标、统计范围和图表后生成交互视图。" });
      this.stagedQuestion = { ...this.stagedQuestion!, result_id, visualization: recommendVisualPlan(plan, !!result_id, suggestion) };
    }
    this.saveTask(task);
    return task.analysis_plan;
  }

  private setAnalysisReview(review: AnalysisReview, summary?: string): void {
    const task = this.current;
    if (!task || task.status !== "running" || this.stagedQuestion || this.abortRequested || this.timedOut)
      throw new AppError("NO_ACTIVE_TASK", "No running analysis can record evidence");
    if (task.analysis_plan?.scope_status !== "ready")
      throw new AppError("ANALYSIS_SCOPE_REQUIRED", "Record a ready plan before reviewing its evidence.");
    if (task.context?.recovery === "recalculate" && review.status === "supported"
      && !review.refs.some(ref => this.freshResults.has(ref.split("#")[0]!)))
      throw new AppError("ANALYSIS_REVIEW_REQUIRED", "重算需要引用本轮新计算的结果，不能只引用旧数字。", { review_reason: "not_recalculated" });
    // A new review supersedes the one that authorized any staged view.
    this.withdrawPresentation("REVIEW_INVALIDATED");
    this.reviewFailure = undefined;
    if (summary) this.summaries.set(review, summary);
    task.analysis_review = review;
    this.saveTask(task);
  }

  private stageClarification(input: QuestionInput) {
    const task = this.current;
    if (!task || task.status !== "running" || this.abortRequested || this.timedOut)
      throw new AppError("NO_ACTIVE_TASK", "No running analysis can ask for clarification");
    if (this.stagedQuestion) throw new AppError("SESSION_BUSY", "Only one question can be asked at a time");
    if ((task.clarifications?.length ?? 0) >= MAX_CLARIFICATIONS || this.maxTurns - this.turns < 2)
      throw new AppError("TASK_BUDGET_EXCEEDED", "The clarification limit was reached or fewer than two turns remain to explore and answer. State the unresolved limitation without guessing.");
    const id = randomUUID();
    const options = input.options?.filter(option => !isFreeTextOption(option));
    if (task.analysis_plan?.scope_status === "ready") {
      const answered = task.clarifications?.filter(question => question.answer).length ?? 0;
      task.analysis_plan = { ...task.analysis_plan, scope_status: "needs_clarification", answered_at_lock: answered };
    }
    this.withdrawPresentation("REVIEW_INVALIDATED");
    delete task.analysis_review;
    this.stagedQuestion = { ...input, options: options?.length ? options : undefined, id, kind: "follow_up" };
    return { id };
  }

  private pendingQuestion(task: TaskRecord) {
    const question = task.clarifications?.at(-1);
    return question && !question.answer ? question : undefined;
  }

  answerClarification(taskId: string, input: ClarificationAnswer): TaskRecord {
    const previous = this.tasks.get(taskId);
    if (previous?.error?.code === "CLARIFICATION_EXPIRED" && this.pendingQuestion(previous)?.id === input.question_id)
      throw new AppError("CLARIFICATION_EXPIRED", "追问已过期，请重新发起分析。");
    const task = this.current;
    const question = task && this.pendingQuestion(task);
    if (this.closed || task?.id !== taskId || task.status !== "waiting_for_user" || question?.id !== input.question_id)
      throw new AppError("CLARIFICATION_NOT_PENDING", "这条追问已处理或不是当前待答问题。");
    if (Date.now() >= Date.parse(question.expires_at)) {
      this.endClarification(task, "CLARIFICATION_EXPIRED");
      throw new AppError("CLARIFICATION_EXPIRED", "追问已过期，请重新发起分析。");
    }
    if (Boolean(question.visualization) !== ("visualization" in input))
      throw new AppError("INVALID_INPUT", "请按当前问题的格式提交回答。");
    if ("visualization" in input) {
      this.db.assertAssetAccess();
      const parsed = VisualPlan.safeParse(input.visualization);
      if (!task.analysis_plan || !task.context?.visualization || !parsed.success || (!question.result_id && !parsed.data.allow_query))
        throw new AppError("INVALID_INPUT", "请填写完整的指标、时间、粒度并检查所选图表。");
      if (question.needs_daily_query && !parsed.data.allow_query && usesTrend(parsed.data))
        throw new AppError("INVALID_INPUT", "圈选对比需要每日一行的连续数据。请允许补查或调整方案。");
      task.visual_plan = parsed.data;
      task.analysis_plan = { ...confirmedScope(task.analysis_plan, parsed.data), scope_status: "ready",
        answered_at_lock: (task.clarifications ?? []).filter(q => q.answer).length + 1 };
    }
    const option = "option_id" in input ? question.options?.find(entry => entry.id === input.option_id) : undefined;
    if ("option_id" in input && (!option || isFreeTextOption(option)))
      throw new AppError("INVALID_INPUT", "请选择具体口径，或输入补充内容后发送。");
    this.stopClarificationClock(task);
    question.answer = {
      text: "visualization" in input ? "已确认可视化方案" : "text" in input ? input.text : option!.label,
      option_id: option?.id,
      field_ref: option?.field_ref,
      answered_at: new Date().toISOString(),
    };
    task.status = "queued";
    this.queue.unshift({ record: task, maxTurns: task.max_turns ?? this.app.budgets.maxTurns, resumed: true });
    this.saveTask(task);
    this.broker.publish(task.id, "question_answered", { question_id: question.id, ...question.answer });
    this.touch();
    void this.drain();
    return task;
  }

  private stopClarificationClock(task: TaskRecord): void {
    clearTimeout(this.clarificationTimer);
    this.clarificationTimer = undefined;
    const question = this.pendingQuestion(task);
    if (question) task.waiting_ms = (task.waiting_ms ?? 0) + Math.max(0, Date.now() - Date.parse(question.asked_at));
  }

  private endClarification(task: TaskRecord, code: "TASK_CANCELLED" | "CLARIFICATION_EXPIRED"): void {
    if (task.status !== "waiting_for_user") return;
    this.stopClarificationClock(task);
    task.status = code === "TASK_CANCELLED" ? "cancelled" : "incomplete";
    task.error = { code, message: code === "TASK_CANCELLED" ? "已取消等待回答的分析。" : "追问等待超时，未执行后续分析。" };
    task.finished_at = new Date().toISOString();
    this.current = this.sessionRef.current = undefined;
    this.finishTask(task, task.execution_ms);
    void this.drain();
  }

  private async drain(): Promise<void> {
    if (this.draining || this.current?.status === "waiting_for_user") return;
    this.draining = true;
    try {
      while (this.queue.length > 0 && !this.closed) {
        const item = this.queue.shift();
        if (!item) break;
        if (item.record.status !== "queued") continue;
        try {
          await this.runTask(item.record, item.maxTurns, item.resumed ?? false);
        } catch (error) {
          this.stagedQuestion = undefined;
          item.record.status = "failed";
          item.record.error = isAppError(error)
            ? { code: error.code, message: error.message }
            : { code: "TASK_FAILED", message: (error as Error).message };
          item.record.finished_at = new Date().toISOString();
          this.finishTask(item.record);
        }
        if ((item.record.status as TaskStatus) === "waiting_for_user") return;
        this.current = this.sessionRef.current = undefined;
      }
    } finally {
      this.draining = false;
    }
  }

  private async runTask(task: TaskRecord, maxTurns: number, resumed: boolean): Promise<void> {
    this.db.assertAssetAccess?.();
    const snapshot = this.db.snapshot();
    if (!resumed && snapshot.status === "unavailable") throw new AppError("SESSION_UNAVAILABLE", snapshot.unavailable_reason ?? "Reconnect this session to continue");
    this.current = task;
    this.sessionRef.current = task;
    if (this.staged && this.staged.task !== task) this.staged = undefined;
    this.abortRequested = false;
    this.timedOut = false;
    this.turns = task.turns;
    this.stagedQuestion = undefined;
    this.maxTurns = maxTurns;
    this.turnBudgetExceeded = false;
    this.settledAborted = false;
    this.finalMessage = undefined;
    this.sourceInFlight.clear();
    this.sourceRequestsInFlight.clear();
    this.sharedAssetFailure = undefined;
    this.reviewFailure = undefined;
    if (!resumed) {
      this.freshResults.clear();
      this.requestedGroups.clear();
      this.savedAvailable = Boolean(task.context?.reply_to || task.attachments?.some(a => a.kind === "table"))
        || /已保存|已存结果|上一轮|本地计算|saved result/i.test(task.goal);
    }
    let repairFailure: RepairFailure | undefined;
    this.agent.setActiveToolsByName(this.effectiveTools.map(t => t.name));
    task.status = "running";
    task.started_at ??= new Date().toISOString();
    const queriesBefore = snapshot.queries.used;
    const startedAt = Date.now();
    const remainingMs = this.app.budgets.taskTimeoutMs - (task.execution_ms ?? 0);
    this.taskDeadline = startedAt + remainingMs;
    const usageBefore = this.agent.getSessionStats();
    this.saveTask(task);
    this.broker.publish(task.id, "task_started", { goal: task.goal, max_turns: maxTurns, resumed, phase: "analysis", execution_ms: task.execution_ms ?? 0, waiting_ms: task.waiting_ms ?? 0 });

    let settledResolve: ((aborted: boolean) => void) | undefined;
    const settled = new Promise<boolean>((resolve) => {
      settledResolve = resolve;
    });
    this.settledResolve = (aborted) => settledResolve?.(aborted);

    const timer = setTimeout(() => {
      this.timedOut = true;
      this.agent.abort();
    }, Math.max(1, remainingMs));
    timer.unref?.();

    let failure: unknown;
    let promptStarted = false;
    try {
      if (remainingMs <= 0) {
        this.timedOut = true;
        throw new AppError("TASK_TIMEOUT", "No execution time remains");
      }
      const uploads = this.uploads.get(task);
      let attachmentPrompt = "";
      if (uploads && !resumed) {
        const assertActive = () => {
          this.db.assertAssetAccess?.();
          if (this.timedOut) throw new AppError("TASK_TIMEOUT", "附件导入超时。");
          if (this.closed || this.abortRequested || this.current !== task) throw new AppError("TASK_CANCELLED", "附件导入已取消。");
        };
        const asset = this.db.shared;
        const tables = await importAttachments(uploads, this.resultStore!, this.app, this.id, task.id,
          asset?.version === undefined ? undefined : { ref: asset.ref, version: asset.version }, assertActive);
        assertActive();
        for (const meta of tables) {
          task.results.push(meta.id);
          if (this.app.uiEvents) this.broker.publish(task.id, "dataset_ready", {
            result_id: meta.id, tool: "attachment_import", rows: meta.rowCount, truncated: meta.truncated, cached: false,
          });
        }
        this.saveTask(task);
        attachmentPrompt = attachmentContext(task.id, uploads.metadata, tables);
      }
      const question = resumed ? clarificationPrompt(task.goal, task.clarifications ?? []) : task.goal;
      const parent = task.context?.reply_to ? this.getTask(task.context.reply_to) : undefined;
      const prompt = promptWithContext(question, task.context, parent) + attachmentPrompt
        + (task.visual_plan ? "\nConfirmed visualization plan: " + JSON.stringify(task.visual_plan) : "");
      const runPrompt = (text: string) => this.db.observeOperations((op) => {
        const operations = task.operations ??= {};
        const totals = operations[op.kind] ??= { count: 0, duration_ms: 0 };
        totals.count++;
        totals.duration_ms += op.duration_ms;
        this.broker.publish(task.id, "db_operation", op);
      }, () => this.agent.prompt(text), (request) => {
        if (this.current?.id !== task.id || task.finished_at) return;
        const requests = task.source_requests ??= {};
        const totals = requests[request.kind] ??= { count: 0, duration_ms: 0 };
        if (request.phase === "started") {
          if (request.kind !== "control") this.sourceRequestsInFlight.add(request.id);
          totals.count++;
        } else {
          this.sourceRequestsInFlight.delete(request.id);
          totals.duration_ms += request.duration_ms;
        }
        this.broker.publish(task.id, "source_request", request);
      });
      promptStarted = true;
      await runPrompt(prompt);
      // prompt() resolves when the run finishes; agent_settled covers queued continuations.
      await Promise.race([settled, delay(30_000)]);
      const repair = this.citationRepair(task);
      const first = this.finalMessage as FinalAssistantMessage | undefined;
      if (repair && first) {
        // One bounded repair turn: the model fixes its citations and does not redo the analysis.
        const firstReview = task.analysis_review;
        const originalAnswer = checkAnalysisAnswer(task.analysis_plan, firstReview, first.text).text;
        const activeTools = this.agent.getActiveToolNames();
        this.finalMessage = undefined;
        this.answerBeforeCitationRepair = originalAnswer;
        this.settledAborted = false;
        const repaired = new Promise<boolean>((resolve) => { this.settledResolve = resolve; });
        this.broker.publish(task.id, "notice", { code: "CITATION_REPAIR", text: "答案里的数值引用与已核对的数值不一致，已让模型补全引用后重新回答。" });
        try {
          this.agent.setActiveToolsByName(firstReview ? [] : activeTools.filter(name => name === "analysis_review"));
          await runPrompt(repair);
          await Promise.race([repaired, delay(30_000)]);
        } catch {
          await Promise.race([repaired, delay(5_000)]).catch(() => undefined);
        } finally {
          this.answerBeforeCitationRepair = undefined;
          this.agent.setActiveToolsByName(activeTools);
        }
        const again = this.finalMessage as FinalAssistantMessage | undefined;
        const repairIssue = !again?.text || again.hasTools || again.stopReason !== "stop"
          ? "no_final_answer"
          : citationRepairIssue(originalAnswer, checkAnalysisAnswer(task.analysis_plan, task.analysis_review, again.text), task.analysis_review);
        // A failed repair must not cost the first complete answer.
        if (repairIssue) {
          repairFailure = repairIssue;
          this.finalMessage = first;
          task.analysis_review = firstReview;
          this.settledAborted = false;
          this.turnBudgetExceeded = false;
          task.answer = originalAnswer;
          this.broker.publish(task.id, "notice", {
            code: "CITATION_REPAIR_REJECTED", reason: repairIssue,
            text: "引用修复未通过检查，已保留原答复。",
          });
        }
      }
    } catch (error) {
      failure = error;
      if (promptStarted && (!this.timedOut || remainingMs > 0)) await Promise.race([settled, delay(5_000)]).catch(() => undefined);
    } finally {
      clearTimeout(timer);
      this.settledResolve = undefined;
    }

    const usageAfter = this.agent.getSessionStats();
    const usage = diffUsage(usageBefore, usageAfter);
    for (const key of Object.keys(usage) as Array<keyof TaskUsage>) usage[key] += task.usage?.[key] ?? 0;
    task.usage = usage;
    task.turns = this.turns;
    task.queries_used += Math.max(0, this.db.snapshot().queries.used - queriesBefore);
    task.execution_ms = (task.execution_ms ?? 0) + Math.max(0, Date.now() - startedAt);
    // The hook stages the request before Pi settles; expose it only when the tools and
    // transcript have settled, and only if no cancellation/failure won the race.
    const response = this.finalMessage as FinalAssistantMessage | undefined;
    // A text-only reply cannot skip the opt-in form. Leave unknown fields for the user.
    if (task.context?.visualization && !task.visual_plan && !this.stagedQuestion && !failure && !this.timedOut
        && !this.abortRequested && !this.sharedAssetFailure && response?.stopReason === "stop" && !response.hasTools
        && maxTurns - this.turns >= 2 && (task.clarifications?.length ?? 0) < MAX_CLARIFICATIONS) {
      const parent = task.context.visualization.result_id && task.context.reply_to ? this.getTask(task.context.reply_to) : undefined;
      const scope = parent?.analysis_plan;
      task.analysis_plan = { kind: "descriptive", delivery: "report", metric: scope?.metric ?? "待确认",
        grain: scope?.grain, window: scope?.window, definition_basis: "待用户确认", scope_status: "ready", answered_at_lock: 0 };
      this.stageClarification({ question: "确认可视化方案", impact: "请补充指标、范围和图表。" });
      this.stagedQuestion = { ...this.stagedQuestion!, result_id: task.context.visualization.result_id,
        visualization: { ...recommendVisualPlan(task.analysis_plan, !!parent), metric: scope?.metric ?? "" } };
    }
    const staged = this.stagedQuestion as StagedQuestion | undefined;
    let results: ResultMeta[] = [];
    try {
      results = await this.db.listResults();
      task.results = [...new Set([...results.filter((result) => result.taskId === task.id).map((result) => result.id),
        ...(task.reused_results ?? [])])];
      const input = task.deliveries?.input;
      if (input && task.deliveries?.failed && results.some(m => m.id === input && !m.error) && !task.results.includes(input))
        task.results.unshift(input);
      if (task.deliveries) delete task.deliveries.input;
      if (task.context?.recovery === "continue" && !task.results.length) {
        const prior = new Set(this.getTask(task.context.reply_to!).results);
        task.results = results.filter(item => prior.has(item.id) && !item.error).map(item => item.id);
      }
      task.recovery_results = task.results.filter(id => results.some(m => m.id === id && !m.error));
      task.business_results = results.filter(result => result.taskId === task.id && result.business && !result.error).map(result => result.id);
      const entries = await this.artifacts.listBySession(this.id);
      task.artifacts = [...new Set([
        ...(task.artifacts ?? []),
        ...entries.filter((entry) => entry.task_id === task.id).map((entry) => entry.id),
      ])];
    } catch {
      task.results = [];
    }

    // Event callbacks update this field while prompt() is awaited.
    const finalMessage = this.finalMessage as FinalAssistantMessage | undefined;
    const answerCheck = checkAnalysisAnswer(task.analysis_plan, task.analysis_review, finalMessage?.text ?? "");
    const objective = task.original_goal ?? task.goal;
    const missing = missingDelivery(task, results, this.staged?.task === task && this.staged.review === task.analysis_review,
      answerCheck.text, objective, this.tools.some(tool => tool.name === "presentation_publish"));
    this.stagedQuestion = undefined;
    if (this.abortRequested) {
      task.status = "cancelled";
      task.error = { code: "TASK_CANCELLED", message: "Task was cancelled" };
    } else if (this.timedOut) {
      task.status = "failed";
      task.error = {
        code: "TASK_TIMEOUT",
        message: `Task exceeded the ${Math.round(this.app.budgets.taskTimeoutMs / 1000)}s execution limit`,
      };
    } else if (this.sharedAssetFailure) {
      task.status = "incomplete";
      task.error = this.sharedAssetFailure;
      if (finalMessage?.text && !task.answer) task.answer = finalMessage.text.trim();
    } else if (failure) {
      task.status = "failed";
      task.error = isAppError(failure)
        ? { code: failure.code, message: failure.message }
        : { code: "TASK_FAILED", message: safeAttachmentError((failure as Error).message ?? String(failure), task.attachments) };
    } else if (this.turnBudgetExceeded) {
      task.status = "incomplete";
      task.error = { code: "TASK_BUDGET_EXCEEDED", message: `Task exhausted its ${maxTurns} turn budget` };
    } else if (finalMessage?.stopReason === "error") {
      task.status = "failed";
      task.error = { code: "MODEL_ERROR", message: safeAttachmentError(finalMessage.errorMessage || "The model failed to complete the response", task.attachments) };
    } else if (finalMessage?.stopReason === "length") {
      task.status = "incomplete";
      task.error = { code: "MODEL_OUTPUT_TRUNCATED", message: "The model response reached its output token limit" };
    } else if (this.settledAborted || finalMessage?.stopReason === "aborted") {
      task.status = "incomplete";
      task.error = { code: "TASK_INTERRUPTED", message: "Agent execution was interrupted" };
    } else if (staged) {
      const now = Date.now();
      const waitMs = Math.min(CLARIFICATION_WAIT_MS, this.app.sessionTtlMs);
      const question: TaskClarification = { ...staged, asked_at: new Date(now).toISOString(), expires_at: new Date(now + waitMs).toISOString() };
      const source = question.result_id && results.find(m => m.id === question.result_id);
      if (source && question.visualization && needsDailyQuery(source)) {
        question.needs_daily_query = true;
        if (usesTrend(question.visualization)) {
          question.visualization = { ...question.visualization, compare: false, charts: ["table"] };
        }
      }
      (task.clarifications ??= []).push(question);
      task.status = "waiting_for_user";
      // Interim narration is not an answer to the analysis.
      delete task.answer;
      this.touch();
      this.saveTask(task);
      this.clarificationTimer = setTimeout(() => this.endClarification(task, "CLARIFICATION_EXPIRED"), waitMs);
      this.clarificationTimer.unref?.();
      this.broker.publish(task.id, "question_asked", { ...question, execution_ms: task.execution_ms, waiting_ms: task.waiting_ms ?? 0 });
      return;
    } else if (this.turns === 0 || !finalMessage?.text || finalMessage.hasTools || finalMessage.stopReason !== "stop") {
      task.status = "incomplete";
      task.error = { code: "TASK_INCOMPLETE", message: "The agent did not produce a complete final answer" };
    } else if (missing && answerCheck.kind !== "scope" && (answerCheck.ok || missing.code === "COMPUTATION_INCOMPLETE")) {
      task.status = "incomplete";
      task.error = missing;
      task.answer = answerCheck.text;
    } else if (!answerCheck.ok) {
      task.status = "incomplete";
      if (answerCheck.kind === "scope") {
        task.error = { code: "ANALYSIS_SCOPE_REQUIRED", message: answerCheck.message ?? "" };
        delete task.answer;
      } else {
        // Keep the finished answer; the console labels it as not verified instead of hiding it.
        const detail = [...answerCheck.missing.map(ref => `missing ${ref}`), ...answerCheck.extra.map(ref => `unchecked ${ref}`)].join("; ");
        if (!repairFailure && this.maxTurns - this.turns < (answerCheck.kind === "no_review" ? 2 : 1)) repairFailure = "turn_limit";
        task.error = { code: "ANALYSIS_REVIEW_REQUIRED", message: [answerCheck.message, detail].filter(Boolean).join(" "),
          review: reviewProblem(answerCheck, results, repairFailure, this.reviewFailure) };
        task.answer = answerCheck.text;
      }
    } else {
      task.status = "succeeded";
    }

    task.evidence_status = task.status !== "succeeded" || !task.analysis_review ? "unverified"
      : task.analysis_review.status === "limited" ? "limited"
      : this.summaries.get(task.analysis_review) === task.answer ? "bound" : "reviewed";

    // Stamped last: `finished_at` is what a polling client watches, so it must not be visible while
    // status is still "running".
    task.finished_at = new Date().toISOString();
    this.finishTask(task, task.execution_ms);
  }

  /** Prompt for one repair turn when a complete answer cites other values than analysis_review checked; otherwise undefined. */
  private citationRepair(task: TaskRecord): string | undefined {
    const final = this.finalMessage;
    if (!final?.text || final.hasTools || final.stopReason !== "stop") return undefined;
    if (this.abortRequested || this.timedOut || this.turnBudgetExceeded || this.stagedQuestion || this.sharedAssetFailure) return undefined;
    const check = checkAnalysisAnswer(task.analysis_plan, task.analysis_review, final.text);
    if (check.ok || !check.kind || check.kind === "scope") return undefined;
    // The model needs one turn to answer, and one more when it has to run analysis_review first.
    if (this.maxTurns - this.turns < (check.kind === "no_review" ? 2 : 1)) return undefined;
    return answerRepairPrompt(check);
  }

  /** The staged view of a running task, while the evidence review that authorized it is still current. */
  stagedPresentation(taskId: string): SavedPresentation | undefined {
    const staged = this.staged;
    return staged && staged.task.id === taskId && staged.task.status === "running" && staged.task.analysis_review === staged.review
      ? staged.staged.saved : undefined;
  }

  /**
   * Keep the last valid staged view of the running task and tell live clients which A2UI messages to
   * apply. Only the live frame carries the bound rows; the durable event keeps their size and digest.
   */
  private stagePresentation(task: TaskRecord, review: AnalysisReview, staged: StagedPresentation): void {
    this.staged = { task, review, staged };
    if (!this.app.uiEvents) return;
    const messages = staged.patch ?? [staged.message];
    this.broker.publish(task.id, "ui_message", {
      surface_id: staged.saved.surface_id, revision: staged.saved.revision, base_revision: staged.base_revision,
      status: "preview", change: staged.change, mode: staged.patch ? "patch" : "replace",
      review: { status: review.status, limitations: review.limitations }, digest: staged.saved.digest, messages,
    }, { persist: ({ messages: _messages, ...rest }) => ({ ...rest, bytes: Buffer.byteLength(JSON.stringify(messages)) }) });
  }

  /** Drop a staged view whose evidence is no longer the current review, and clear any client preview of it. */
  private withdrawPresentation(code: string): void {
    const staged = this.staged;
    if (!staged) return;
    this.staged = undefined;
    if (!this.app.uiEvents) return;
    this.broker.publish(staged.task.id, "ui_error", {
      surface_id: staged.staged.saved.surface_id, revision: staged.staged.saved.revision, code,
      message: "The staged view was withdrawn because its evidence review changed",
    });
  }

  private saveTask(task: TaskRecord): void {
    const staged = this.staged;
    const saved = staged && staged.task === task && task.status === "succeeded" && staged.review === task.analysis_review
      ? staged.staged.saved : undefined;
    if (saved) task.surface_id = saved.surface_id;
    this.history?.saveTask(this.ownerKey, task, saved);
    this.history?.saveSession(this.ownerKey, this.snapshot());
  }

  private finishTask(task: TaskRecord, durationMs?: number): void {
    this.uploads.delete(task);
    if (task.error) {
      task.error = describeTaskError(task.error);
      const reason = task.deliveries?.worker_reason;
      if (reason && task.error.code === "COMPUTATION_INCOMPLETE") {
        const causes: Record<string, string> = { out_of_memory: "内存不足", initialization: "进程初始化失败",
          signal: "进程被外部信号终止", exit: "进程意外退出", timeout: "计算超时", resource_pressure: "计算资源暂时不足" };
        task.error.title = "本地计算未完成 · " + (causes[reason] ?? "进程中断");
      }
      if (task.error.code === "MODEL_ERROR" && task.recovery_results?.length && !/400/.test(task.error.message))
        task.error.hint = "可以切换模型后继续分析，或先查看结果表。";
    }
    task.activity = taskActivity(task, this.history?.listEvents(task.id) ?? this.broker.list(task.id)).summary;
    const staged = this.staged?.task === task ? this.staged.staged : undefined;
    this.saveTask(task);
    if (this.staged?.task === task) this.staged = undefined;
    if (staged && this.app.uiEvents) {
      const data = { surface_id: staged.saved.surface_id, revision: staged.saved.revision };
      if (task.surface_id === staged.saved.surface_id) {
        this.broker.publish(task.id, "ui_ready", { ...data, status: "published" });
      } else {
        this.broker.publish(task.id, "ui_error", {
          ...data, code: task.error?.code ?? task.status,
          message: task.error?.message ?? "The task ended before the view was confirmed",
        });
      }
    }
    this.broker.publish(task.id, "task_finished", {
      ...(task.attachments && { attachments: task.attachments }),
      status: task.status,
      started_at: task.started_at,
      finished_at: task.finished_at,
      // Carried on the terminal event so a client that attached late (or missed deltas) can still
      // render the report without a second request.
      answer: task.answer ?? "",
      error: task.error ?? null,
      duration_ms: durationMs,
      execution_ms: task.execution_ms,
      waiting_ms: task.waiting_ms,
      clarifications: task.clarifications,
      glossary_hits: task.glossary_hits,
      analysis_plan: task.analysis_plan,
      analysis_review: task.analysis_review,
      evidence_status: task.evidence_status,
      deliveries: task.deliveries,
      activity: task.activity,
      turns: task.turns,
      usage: task.usage,
      context_usage: safeContextUsage(this.agent),
      results: task.results,
      recovery_results: task.recovery_results,
      business_results: task.business_results,
      operations: task.operations,
      source_requests: task.source_requests,
      source_recovery: task.source_recovery,
      ...(task.surface_id && { surface_id: task.surface_id }),
      artifacts: task.artifacts ?? [],
      calculation_files: task.calculation_files,
      diagrams: task.diagrams ?? [],
    });
  }

  async cancelTask(taskId?: string): Promise<boolean> {
    if (taskId && (this.current?.id !== taskId || this.current.status === "queued")) {
      const queued = this.queue.find((item) => item.record.id === taskId);
      if (queued) {
        queued.record.status = "cancelled";
        queued.record.finished_at = new Date().toISOString();
        queued.record.error = { code: "TASK_CANCELLED", message: "Task was cancelled before execution" };
        this.queue.splice(this.queue.indexOf(queued), 1);
        this.finishTask(queued.record);
        return true;
      }
      return false;
    }

    if (this.current?.status === "waiting_for_user") {
      this.endClarification(this.current, "TASK_CANCELLED");
      return true;
    }
    const running = this.current;
    if (!running || running.status !== "running") return false;

    if (this.abortRequested) return true;
    this.abortRequested = true;
    // Interrupt the pinned statement and the model together. A slow control connection must
    // not let the model advance to another tool after the user has stopped this task.
    const stoppingQuery = this.db.cancel().catch(() => false);
    void this.agent.abort().catch(() => undefined);
    await stoppingQuery;
    return true;
  }

  async steer(text: string, taskId?: string): Promise<void> {
    const task = this.current;
    if (task?.status === "waiting_for_user" || this.stagedQuestion)
      throw new AppError("SESSION_BUSY", "请在追问卡片中回答当前问题。");
    if (!task || task.status !== "running" || (taskId && task.id !== taskId))
      throw new AppError("NO_ACTIVE_TASK", "No matching task is running");
    await this.agent.steer(text);
    this.broker.publish(task.id, "notice", { code: "STEERED", text });
  }

  unsubscribeAll(taskId: string, afterSeq = 0): TaskEvent[] {
    return this.broker.list(taskId, afterSeq);
  }

  watch(taskId: string, fn: (event: TaskEvent) => void, afterSeq = 0): () => void {
    this.getTask(taskId);
    const backlog = this.broker.list(taskId, afterSeq);
    for (const event of backlog) fn(event);
    return this.broker.subscribe(taskId, fn);
  }

  async close(options: { persist?: boolean } = {}): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const item of this.queue.splice(0)) {
      item.record.status = "cancelled";
      item.record.finished_at = new Date().toISOString();
      item.record.error = { code: "SESSION_CLOSED", message: "Session was closed" };
      this.finishTask(item.record);
    }
    await this.cancelTask();
    while (this.draining || this.changingModel || this.runningSavedQuery) await new Promise((resolve) => setTimeout(resolve, 10));
    this.agent.dispose();
    await this.db.close().catch(() => undefined);
    if (options.persist !== false) this.history?.saveSession(this.ownerKey, this.snapshot());
  }

  // -------------------------------------------------------------- pi mapping

  private mapEvent(event: any): void {
    const task = this.current;
    if (!task) return;
    switch (event.type) {
      case "turn_start": {
        this.turns += 1;
        // The notice is published once per task; a pending turn after the budget is spent must not
        // repeat it (turn_end and this branch can both fire for the same overrun).
        if (this.turns > this.maxTurns && !this.turnBudgetExceeded && !this.abortRequested && !this.timedOut) {
          this.turnBudgetExceeded = true;
          this.broker.publish(task.id, "notice", { code: "TURN_BUDGET_EXCEEDED", max_turns: this.maxTurns });
          void this.agent.abort();
        }
        this.broker.publish(task.id, "turn_started", {
          turn: this.turns, model: this.agent.model?.id, thinking_level: this.agent.thinkingLevel,
          context_usage: safeContextUsage(this.agent),
        });
        break;
      }
      case "turn_end": {
        const needsMore = this.finalMessage?.hasTools || this.finalMessage?.stopReason === "toolUse";
        if (this.turns >= this.maxTurns && needsMore && !this.turnBudgetExceeded && !this.abortRequested && !this.timedOut) {
          this.turnBudgetExceeded = true;
          this.broker.publish(task.id, "notice", { code: "TURN_BUDGET_EXCEEDED", max_turns: this.maxTurns });
          void this.agent.abort();
        }
        // Pi publishes message_end before persisting the message. At turn_end the
        // assistant response and tool results are in the projection used for context usage.
        const stats = this.agent.getSessionStats();
        this.broker.publish(task.id, "usage", { ...stats.tokens, context_usage: stats.contextUsage ?? null });
        break;
      }
      case "message_update": {
        const update = event.assistantMessageEvent as { type?: string; delta?: string } | undefined;
        if (update?.type === "text_delta" && update.delta) {
          // A planned answer only enters the answer stream after its evidence check.
          if (!task.analysis_plan && !task.context?.visualization) this.broker.publish(task.id, "message_delta", { text: update.delta });
        } else if (update?.type === "thinking_delta" && update.delta) {
          this.broker.publish(task.id, "reasoning_delta", { text: update.delta });
        }
        break;
      }
      case "tool_execution_start": {
        this.requestedGroups.touch(event.toolName, this.turns);
        if (event.toolName === "result_transform" || event.toolName === "result_compute") {
          const id = event.args?.result_id ?? event.args?.source?.id;
          if (typeof id === "string" && /^res_[a-z0-9]{8,40}$/.test(id))
            (task.deliveries ??= { local: [] }).input = id;
        }
        if (SOURCE_TOOLS.has(event.toolName)) this.sourceInFlight.add(event.toolCallId);
        this.broker.publish(task.id, "tool_started", {
          call_id: event.toolCallId,
          tool: event.toolName,
          args: event.toolName === "presentation_publish" ? {} : event.toolName === "execute_code" ? pythonArgs(event.args) : sanitizeArgs(event.args),
        });
        break;
      }
      case "tool_execution_end": {
        const result = event.result as { content?: Array<{ type?: string; text?: string }>; details?: unknown } | undefined;
        const output = result?.content?.find((part) => part.type === "text")?.text;
        const details = result?.details as ToolDetails | undefined;
        if (!event.isError && !details?.code && (details?.result_id || event.toolName === "workspace_list" || event.toolName === "execute_code"))
          this.savedAvailable = true;
        if (event.toolName === "analysis_review" && details?.code) {
          this.reviewFailure = details.review_reason ?? "incomplete";
        }
        if (this.app.analysisWorkspace && !event.isError && details?.cached && details.result_id
            && (event.toolName === "query_execute" || event.toolName === "result_compute" || event.toolName === "result_transform")) {
          task.reused_results = [...new Set([...(task.reused_results ?? []), details.result_id])];
          this.saveTask(task);
        }
        const chartId = details?.chart_id;
        this.sourceInFlight.delete(event.toolCallId);
        if (!this.sharedAssetFailure && SOURCE_TOOLS.has(event.toolName) &&
            (details?.code === "ASSET_ACCESS_REVOKED" || details?.code === "ASSET_CHANGED")) {
          this.sharedAssetFailure = { code: details.code, message: details.code === "ASSET_CHANGED"
            ? "共享资产连接配置已更新，请重新连接" : "共享资产已停用或使用权限已撤销" };
          this.agent.setActiveToolsByName(this.agent.getActiveToolNames().filter(name => !SOURCE_TOOLS.has(name)));
          this.broker.publish(task.id, "notice", { code: details.code, text: this.sharedAssetFailure.message });
        }
        if (!task.source_recovery && SOURCE_TOOLS.has(event.toolName) &&
            (details?.code === "SESSION_UNAVAILABLE" || this.db.snapshot().status === "unavailable")) {
          task.source_recovery = { code: "SESSION_UNAVAILABLE", in_flight: [...this.sourceInFlight], in_flight_requests: [...this.sourceRequestsInFlight] };
          this.agent.setActiveToolsByName(this.agent.getActiveToolNames().filter(name => !SOURCE_TOOLS.has(name)));
          this.broker.publish(task.id, "notice", { ...task.source_recovery, text: "源连接已失效，已停止本任务的源工具。可继续查看已保存证据；如需查询，请重连。" });
        }
        if (["chart_create", "chart_revise"].includes(event.toolName) && !event.isError && typeof chartId === "string") {
          task.artifacts = [...new Set([...(task.artifacts ?? []), chartId])];
          this.saveTask(task);
        }
        if (["erd_create", "analysis_diagram"].includes(event.toolName) && !event.isError && typeof details?.diagram_id === "string") {
          task.diagrams = [...new Set([...(task.diagrams ?? []), details.diagram_id])];
          this.saveTask(task);
        }
        const python = event.toolName === "execute_code";
        const failed = Boolean(event.isError || details?.code);
        const pythonDetails = result?.details as { execution_id?: unknown; datasets?: unknown; artifacts?: CalculationFile[] } | undefined;
        const delivery = task.deliveries ??= { local: [] };
        if (localTools.has(event.toolName)) {
          const outputs = failed ? [] : datasetsOf(event.toolName, details, pythonDetails);
          if (!outputs.length) {
            delivery.failed = details?.code ?? "NO_SAVED_OUTPUT";
            if (details?.worker_reason) delivery.worker_reason = details.worker_reason;
          } else {
            delete delivery.worker_reason;
            delete delivery.failed;
            delivery.local.push(...outputs.map(item => item.result_id));
          }
        } else if (event.toolName === "query_execute") {
          if (failed && details?.code) delivery.queryFailed = details.code;
          else if (details?.result_id) delete delivery.queryFailed;
        } else if (["presentation_publish", "chart_create", "chart_revise"].includes(event.toolName)) {
          delivery.viewFailed = failed;
        }
        if (python && !event.isError && !details?.code && pythonDetails?.artifacts?.length) {
          const files = task.calculation_files ??= [];
          for (const file of pythonDetails.artifacts) {
            if (files.some(f => f.id === file.id)) continue;
            files.push(file);
            if (this.app.uiEvents) this.broker.publish(task.id, "artifact_ready", { artifact_id: file.id, kind: "calculation_file" });
          }
          this.saveTask(task);
        }
        this.broker.publish(task.id, "tool_finished", {
          call_id: event.toolCallId,
          tool: event.toolName,
          is_error: Boolean(event.isError || details?.code),
          error_code: details?.code,
          source_blocked: details?.source_blocked,
          duration_ms: event.durationMs ?? null,
          summary: !python && output ? output.slice(0, 400) : undefined,
          details: python ? { execution_id: pythonDetails?.execution_id, datasets: pythonDetails?.datasets, code: details?.code } : result?.details,
        });
        if (!event.isError && !details?.code && (this.app.uiEvents || task.context?.recovery === "recalculate")) {
          // Identifiers and counts only: the rows stay behind the authorized result endpoints.
          for (const dataset of datasetsOf(event.toolName, details, pythonDetails)) {
            if (task.context?.recovery === "recalculate" && !details?.cached) this.freshResults.add(dataset.result_id);
            if (this.app.uiEvents) this.broker.publish(task.id, "dataset_ready", dataset);
          }
          if (!this.app.uiEvents) break;
          const artifact = typeof chartId === "string" ? { artifact_id: chartId, kind: "chart" }
            : typeof details?.diagram_id === "string" ? { artifact_id: details.diagram_id, kind: "diagram" } : undefined;
          if (artifact) this.broker.publish(task.id, "artifact_ready", artifact);
        }
        break;
      }
      case "agent_settled": {
        this.settledAborted = Boolean(event.aborted);
        this.settledResolve?.(Boolean(event.aborted));
        this.settledResolve = undefined;
        break;
      }
      case "auto_retry_start": {
        this.broker.publish(task.id, "retry", { attempt: event.attempt, max_attempts: event.maxAttempts, error: safeAttachmentError(event.errorMessage, task.attachments) });
        break;
      }
      case "compaction_start": {
        this.broker.publish(task.id, "context_compacting", { reason: event.reason, context_usage: safeContextUsage(this.agent) });
        break;
      }
      case "compaction_end": {
        this.broker.publish(task.id, "context_compacted", {
          reason: event.reason, aborted: event.aborted, completed: Boolean(event.result),
          context_usage: safeContextUsage(this.agent),
        });
        break;
      }
      case "message_end": {
        const message = event.message as
          | { role?: string; stopReason?: string; errorMessage?: string; content?: Array<{ type?: string; text?: string }>;
              usage?: { input?: number; output?: number } }
          | undefined;
        if (message?.role === "assistant") {
          const rawText = (message.content ?? [])
            .filter((part) => part.type === "text" && typeof part.text === "string")
            .map((part) => part.text)
            .join("")
            .trim();
          const hasTools = (message.content ?? []).some(part => part.type === "toolCall");
          // A response boundary is distinct from turn_end (which includes tool execution).
          // Only the envelope is needed to account for model response time.
          this.broker.publish(task.id, "model_response", {
            turn: this.turns, has_tools: hasTools,
            stop_reason: ["stop", "toolUse", "error", "length", "aborted"].includes(message.stopReason ?? "") ? message.stopReason : undefined,
            input_tokens: Number.isSafeInteger(message.usage?.input) ? message.usage?.input : undefined,
            output_tokens: Number.isSafeInteger(message.usage?.output) ? message.usage?.output : undefined,
          });
          // A standalone acknowledgement opts into the server-rendered answer. Never
          // silently replace a model's own claims or scope notes with the template.
          const summary = this.staged?.task === task && this.staged.review === task.analysis_review
            ? this.staged.staged.summary : undefined;
          const findings = task.analysis_review && this.summaries.get(task.analysis_review);
          const replacement = rawText === "[[dashboard]]" ? summary : rawText === "[[findings]]" ? findings : undefined;
          const text = !hasTools && message.stopReason === "stop" ? replacement ?? rawText : rawText;
          const check = checkAnalysisAnswer(task.analysis_plan, task.analysis_review, text);
          const ready = text && !hasTools && message.stopReason === "stop" && !this.stagedQuestion && !this.abortRequested && !this.timedOut &&
            !this.turnBudgetExceeded && !citationRepairIssue(this.answerBeforeCitationRepair, check, task.analysis_review);
          if (text && (!task.analysis_plan || ready)) task.answer = check.text;
          const waitingForView = ready && visualRequest(task)?.interactive && this.tools.some(tool => tool.name === "presentation_publish")
            && !this.stagedPresentation(task.id);
          if (ready && !waitingForView && !task.deliveries?.failed && !task.deliveries?.viewFailed && !task.deliveries?.queryFailed) {
            // Completed model response, not an intermediate query preview. Final task status
            // still arrives after result/artifact bookkeeping and can supersede this view.
            this.broker.publish(task.id, "answer_ready", { answer: check.text });
          }
          this.finalMessage = {
            text, stopReason: message.stopReason, errorMessage: message.errorMessage,
            hasTools,
          };
          this.saveTask(task);
        }
        break;
      }
      default:
        break;
    }
  }
}

interface ToolDetails {
  worker_reason?: string;
  review_reason?: ReviewFailure;
  code?: string;
  chart_id?: unknown;
  diagram_id?: unknown;
  source_blocked?: boolean;
  result_id?: string;
  cached?: boolean;
  row_count?: unknown;
  rows?: unknown;
  truncated?: unknown;
}

const CONTINUE_TOOLS = new Set(["session_info", "workspace_list", "analysis_plan", "analysis_review", "result_read",
  ...localTools, "ask_user", "chart_create", "presentation_publish", "skill_load"]);
const DATASET_TOOLS = new Set(["query_execute", "query_explain", "result_compute", "result_transform"]);

/** Committed datasets a finished tool call produced, as identifiers and counts. */
function datasetsOf(tool: string, details: ToolDetails | undefined, python: { datasets?: unknown } | undefined) {
  const rows = (value: unknown) => (Number.isFinite(Number(value)) ? Number(value) : null);
  if (tool === "execute_code") {
    return (Array.isArray(python?.datasets) ? python.datasets : []).flatMap((item: { result_id?: unknown; row_count?: unknown; completeness?: unknown }) =>
      typeof item?.result_id === "string"
        ? [{ result_id: item.result_id, tool, rows: rows(item.row_count), completeness: item.completeness === "partial" ? "partial" : "complete" }]
        : []);
  }
  if (!DATASET_TOOLS.has(tool) || typeof details?.result_id !== "string") return [];
  return [{
    result_id: details.result_id, tool, rows: rows(details.row_count ?? details.rows),
    truncated: details.truncated === "rows" || details.truncated === "bytes" ? details.truncated : "none",
    cached: Boolean(details.cached),
  }];
}

function sanitizeArgs(args: unknown): Record<string, unknown> | undefined {
  if (!args || typeof args !== "object") return undefined;
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args as Record<string, unknown>)) {
    if (typeof value === "string") output[key] = value.length > 4_000 ? `${value.slice(0, 4_000)}…` : value;
    else output[key] = value;
  }
  return output;
}

function pythonArgs(args: unknown): Record<string, unknown> {
  const code = (args as { code?: unknown } | undefined)?.code;
  return { language: "python", code_sha256: typeof code === "string" && code.length <= 65_536 ? sha256(code) : undefined };
}

function diffUsage(a: ReturnType<AgentSession["getSessionStats"]>, b: ReturnType<AgentSession["getSessionStats"]>): TaskUsage {
  return {
    input: b.tokens.input - a.tokens.input,
    output: b.tokens.output - a.tokens.output,
    cacheRead: b.tokens.cacheRead - a.tokens.cacheRead,
    cacheWrite: b.tokens.cacheWrite - a.tokens.cacheWrite,
    cost: b.cost - a.cost,
  };
}

function safeContextUsage(agent: AgentSession) {
  try {
    return agent.getContextUsage() ?? null;
  } catch {
    return null;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}
