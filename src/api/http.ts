import { createHash, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Request, RequestHandler, Response } from "express";
import express from "express";
import { ConnectionConfig, sameConnectionTarget, type SshHopConfig } from "../db/types.js";
import { CATALOG_TABLE_KINDS } from "../db/engines/base.js";
import { ENGINE_IDS, describeEngine, getProfile } from "../db/engines/profiles.js";
import { AppError, isAppError } from "../errors.js";
import { AnalysisService, callerKey } from "../agent/service.js";
import { SaveProfileRequest } from "../db/profiles-store.js";
import { ModelPatch } from "../agent/model-settings.js";
import { THINKING_LEVELS } from "../config.js";
import { ChannelSelection } from "../agent/channels.js";
import { TaskContextInput } from "../agent/task-context.js";
import { prepareAttachments } from "../agent/task-attachments.js";
import { toolCatalog } from "../agent/tools.js";
import { ClarificationAnswer } from "../agent/clarification.js";
import { visualizable } from "../agent/visual-plan.js";
import { z } from "zod";
import { ResultOperation } from "../analysis/operations.js";
import { resultTrendEligible, WorkspaceQuery } from "../analysis/workspace.js";
import { BusinessContextDraft, BusinessContextIds, BusinessContextImport } from "../business-context/types.js";
import { contextSummary } from "../business-context/store.js";
import { GlossaryDraft, GlossaryMatchRequest } from "../glossary/types.js";
import { GLOSSARY_LIMITS } from "../glossary/store.js";
import { RevisionRequest } from "../storage/revisions.js";
import { SqlDraft } from "../sql-library/types.js";
import { ProviderWrite, ProviderId } from "../agent/provider-store.js";
import { accountAuth } from "./account-auth.js";
import { adminAssetsRouter, userAssetsRouter } from "./shared-assets.js";
import { ContextRefs, contextWithSource } from "../business-context/shared.js";
import { BusinessContextId } from "../business-context/types.js";
import { auditLibrary } from "../audit.js";
import { DiagramRequest } from "../artifacts/diagram-types.js";
import { diagramResponsePolicy } from "../artifacts/diagram-renderer.js";

interface RequestIdentity {
  ownerKey: string;
}

declare module "express-serve-static-core" {
  interface Request {
    identity?: RequestIdentity;
  }
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function bearer(req: Request): string {
  const header = req.header("authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim() ?? "";
}

function authMiddleware(token: string): RequestHandler {
  const expected = token ? digest(token) : undefined;
  return (req, _res, next) => {
    if (expected) {
      const provided = bearer(req);
      if (!provided || !timingSafeEqual(digest(provided), expected)) {
        next(new AppError("UNAUTHORIZED", "Missing or invalid bearer token"));
        return;
      }
    }
    req.identity = { ownerKey: callerKey(token, req.header("x-caller-id")) };
    next();
  };
}

function ownerOf(req: Request): string {
  const identity = req.identity;
  if (!identity) throw new AppError("UNAUTHORIZED", "No request identity");
  return identity.ownerKey;
}

/**
 * Titles and ids end up in filenames. `filename*` carries the UTF-8 form; the ASCII fallback keeps
 * older clients from writing a file with a mangled name.
 */
function contentDisposition(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

function intParam(value: unknown, fallback: number, min: number, max: number, name: string): number {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new AppError("INVALID_INPUT", `${name} must be an integer between ${min} and ${max}`);
  }
  return parsed;
}

function parseConnection(body: unknown): ConnectionConfig {
  const parsed = ConnectionConfig.safeParse(body);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join(".") || "connection"}: ${issue.message}`);
    throw new AppError("INVALID_INPUT", `Invalid connection configuration — ${issues.join("; ")}`);
  }
  return parsed.data;
}

function parseSseCursor(req: Request): number {
  const last = req.header("last-event-id");
  const raw = last?.includes(":") ? last.split(":").pop() : (req.query.after as string | undefined);
  const value = Number(raw ?? 0);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

export async function createHttpApp(service: AnalysisService): Promise<express.Express> {
  const app = express();
  const config = service.config;

  // Unset means Express uses the socket peer for `req.ip`; only an operator who knows every client
  // arrives through their own proxy may widen it.
  if (config.trustProxy !== undefined) app.set("trust proxy", config.trustProxy);

  app.disable("x-powered-by");
  app.use((req, res, next) => {
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "no-referrer");
    if (/^\/v1(?:\/|$)/i.test(req.path)) res.setHeader("cache-control", "no-store");
    next();
  });

  // Liveness: the process serves HTTP. It says nothing about whether a task can run, because in
  // account mode the model may still be configured from the console after startup.
  app.get("/healthz", (_req, res) => {
    res.json({
      ok: true,
      model: `${config.model.provider}/${config.model.modelId}`,
      model_ready: service.modelReady,
      api_token_required: !service.accounts && Boolean(config.apiToken),
      account_login_required: Boolean(service.accounts),
      env: config.env,
      // Which optional runtimes are switched on; the Python runner is reported separately so an
      // unhealthy runner never makes the service itself look unready.
      features: {
        workspace: Boolean(config.analysisWorkspace),
        skills: Boolean(config.analysisSkills),
        presentation: Boolean(config.presentation),
        ui_events: Boolean(config.uiEvents),
        ...(service.canvasesEnabled && { canvases: true }),
        python_sandbox: service.sandboxStatus,
      },
    });
  });

  // Readiness: a load balancer should stop sending work here while no model credential resolves,
  // because every analysis task would fail. Separate from /healthz so `docker` does not kill a
  // container the operator is about to configure through the console.
  app.get("/readyz", (_req, res) => {
    const ready = service.modelReady;
    res.status(ready ? 200 : 503).json({ ok: ready, model_ready: ready, env: config.env });
  });

  const auth = accountAuth(service.accounts, config.secureAuthCookie ?? config.env === "production");
  const accountManagement: RequestHandler = (req, res, next) => {
    if (req.path === "/accounts" || req.path.startsWith("/accounts/")) auth.router(req, res, next);
    else next();
  };
  const requireAdmin: RequestHandler = (req, _res, next) => {
    auth.assertSameOrigin(req);
    const account = auth.requireAdmin(req);
    const expected = req.header("x-data-agent-account");
    if (expected !== undefined && expected !== account.username) throw new AppError("UNAUTHORIZED", "Account has changed; reload the console");
    next();
  };
  app.get("/api/admin/analysis-runtime", requireAdmin, (_req, res) => {
    res.setHeader("cache-control", "private, no-store");
    res.json(service.sandboxMetrics);
  });
  app.use("/api/admin", requireAdmin, express.json({ limit: "2mb" }), accountManagement, adminAssetsRouter(service, auth));
  app.use("/api/account", requireAdmin, express.json({ limit: "4kb" }), accountManagement);
  app.use((req, _res, next) => {
    if (/^\/api\/(?:profiles|sessions|assets)(?:[/?]|$)/.test(req.url)) req.url = "/v1" + req.url.slice(4);
    next();
  });
  app.use("/v1/auth", express.json({ limit: "4kb" }), auth.router);
  const legacyAuth = authMiddleware(config.apiToken);
  app.use("/v1", (req, res, next) => {
    if (!service.accounts) return legacyAuth(req, res, next);
    const account = auth.account(req);
    const expected = req.header("x-data-agent-account");
    if (!account || (expected !== undefined && account.username !== expected)) {
      throw new AppError("UNAUTHORIZED", "Account login required");
    }
    if (!["GET", "HEAD", "OPTIONS"].includes(req.method)) auth.assertSameOrigin(req);
    req.identity = { ownerKey: account.ownerKey };
    next();
  });
  // Model administration is global: regular accounts may analyze data but cannot redirect
  // another account’s future queries to a different model provider.
  app.use("/v1/model", (req, _res, next) => {
    if (service.accounts && auth.account(req)?.role !== "admin") {
      throw new AppError("FORBIDDEN", "Model configuration requires an administrator");
    }
    next();
  });

  // Only authenticated, owned sessions can use the larger, uncompressed attachment envelope.
  const receiving = new Set<string>();
  const parseUpload = express.json({ limit: "12mb", inflate: false });
  app.post("/v1/sessions/:id/tasks/attachments", async (req, res) => {
    const session = service.getSession(req.params.id, ownerOf(req));
    session.db.assertAssetAccess?.();
    if (!req.is("application/json") || (req.headers["content-encoding"] ?? "identity") !== "identity")
      throw new AppError("INVALID_INPUT", "附件请求须为非压缩 JSON。");
    if (session.isBusy || receiving.has(session.id) || receiving.size >= 3)
      throw new AppError("SESSION_BUSY", "正在处理其他任务或附件，请稍后重试。");
    const assertTarget = session.captureUploadTarget();
    receiving.add(session.id);
    try {
      await new Promise<void>((resolve, reject) => parseUpload(req, res, error => error ? reject(error) : resolve()));
      await submitTask(req, res, () => {
        if (service.accounts && auth.account(req)?.ownerKey !== ownerOf(req))
          throw new AppError("UNAUTHORIZED", "登录已失效，请重新登录后再发送附件。");
        if (res.destroyed || service.getSession(session.id, ownerOf(req)) !== session)
          throw new AppError("SESSION_CLOSED", "会话已关闭。");
        assertTarget();
      });
    } finally {
      receiving.delete(session.id);
    }
  });
  app.use("/v1", express.json({ limit: "2mb" }));
  app.use("/v1/assets", userAssetsRouter(service, config));
  app.get("/v1/profiles", (req, res) => {
    const owner = ownerOf(req);
    res.json({ personal: service.profiles.list(owner).map(profile => ({ ...profile, ref: `profile:${profile.id}` })),
      shared: service.sharedAssets?.listFor(owner) ?? [], secret_storage_enabled: service.profiles.secretStorageEnabled });
  });

  const requestConnection = (req: Request): ConnectionConfig => {
    const assetRef = req.body?.assetRef;
    const profile = typeof assetRef === "string" && assetRef.startsWith("profile:")
      ? service.profiles.getById(ownerOf(req), assetRef.slice(8))?.name : req.body?.profile;
    if (assetRef !== undefined && (typeof assetRef !== "string" || !assetRef.startsWith("profile:") || !profile)) {
      throw new AppError("NOT_FOUND", "找不到个人连接");
    }
    if (typeof profile === "string") {
      const stored = service.profiles.reveal(ownerOf(req), profile);
      // Credentials + timeout policy may change; the saved database target stays fixed.
      // null explicitly restores auto mode, including when saving an existing manual profile.
      if (Object.hasOwn(req.body, "queryTimeoutMs")) {
        if (req.body.queryTimeoutMs === null) delete stored.queryTimeoutMs;
        else stored.queryTimeoutMs = ConnectionConfig.shape.queryTimeoutMs.parse(req.body.queryTimeoutMs);
      }
      const overrides = req.body?.credentials ?? {};
      if (typeof overrides.password === "string" && overrides.password) stored.password = overrides.password;
      const ssh = stored.ssh as { hops: Array<{ auth: Record<string, unknown> }> } | undefined;
      if (ssh && Array.isArray(overrides.ssh)) {
        for (let index = 0; index < ssh.hops.length; index++) {
          const auth = overrides.ssh[index];
          if (!auth || typeof auth !== "object") continue;
          for (const field of ["password", "privateKey", "passphrase"]) {
            if (typeof auth[field] === "string" && auth[field]) ssh.hops[index]!.auth[field] = auth[field];
          }
        }
      }
      if (req.body?.draft) {
        // The browser edits non-secret settings without having to retrieve saved credentials.
        const original = parseConnection(stored);
        const supplied = req.body.draft;
        // Merge only secrets. A different fingerprint, auth method or jump chain must be rejected.
        const ssh = Array.isArray(supplied.ssh?.hops) ? {
          hops: supplied.ssh.hops.map((hop: SshHopConfig, i: number) => ({
            ...hop, auth: { ...original.ssh?.hops[i]?.auth, method: hop?.auth?.method },
          })),
        } : supplied.ssh;
        const draft = parseConnection({
          label: original.label, businessContextIds: original.businessContextIds,
          ...supplied, password: original.password, ssh,
          ssl: req.body.draft.ssl && { ...req.body.draft.ssl, key: req.body.draft.ssl.key || original.ssl?.key },
        });
        if (!sameConnectionTarget(original, draft)) throw new AppError("INVALID_INPUT", "连接目标已变化，请重新填写凭据");
        return draft;
      }
      return parseConnection(stored);
    }
    return parseConnection(req.body?.connection ?? req.body);
  };

  const listProfiles: RequestHandler = (req, res) => {
    res.json({ profiles: service.profiles.list(ownerOf(req)), secret_storage_enabled: service.profiles.secretStorageEnabled });
  };
  app.get(["/v1/connections", "/v1/connections/profiles"], listProfiles);
  app.put("/v1/connections/profiles/:name", (req, res) => {
    const owner = ownerOf(req);
    const sessionId = z.string().regex(/^sess_[a-z0-9]+$/).optional().parse(req.body?.session_id);
    if (sessionId) service.history.getSession(sessionId, owner);
    const body = SaveProfileRequest.parse({ connection: requestConnection(req), rememberSecret: req.body?.rememberSecret, group: req.body?.group });
    const profile = service.profiles.save(owner, req.params.name, body.connection, body.rememberSecret, body.group);
    if (sessionId) service.bindProfile(sessionId, owner, body.connection, profile.id);
    res.json({ profile });
  });
  app.patch("/v1/connections/groups", (req, res) => {
    const { from, to } = z.object({ from: z.string().trim().max(60), to: z.string().trim().min(1).max(60) }).parse(req.body);
    res.json({ updated: service.profiles.renameGroup(ownerOf(req), from, to) });
  });
  // Dragging an asset between folders only moves the label; credentials stay encrypted as they are.
  app.patch("/v1/connections/profiles/:name", (req, res) => {
    const { group } = z.object({ group: z.string().trim().max(60).optional() }).parse(req.body ?? {});
    res.json({ profile: service.profiles.setGroup(ownerOf(req), req.params.name, group || undefined) });
  });
  app.delete("/v1/connections/profiles/:name", (req, res) => {
    service.profiles.remove(ownerOf(req), req.params.name);
    res.status(204).end();
  });

  // Let consoles and integrators pull the engine list instead of hard-coding a dropdown. The same
  // descriptors drive session capabilities, so the two can never disagree.
  app.get("/v1/engines", (_req, res) => {
    res.json({ engines: ENGINE_IDS.map((id) => describeEngine(getProfile(id))) });
  });

  const tools = toolCatalog();

  // The console is the only place an operator can see how the model is configured; the API key is
  // never echoed and runtime edits are refused in production unless explicitly enabled.
  app.get("/v1/model", (_req, res) => {
    res.json(service.modelView());
  });

  // The channels the operator can switch between: their own pi models.json entries plus the built-in
  // providers pi's enabledModels keeps on. Keys are never included, only whether one resolves.
  app.get("/v1/model/channels", (_req, res) => {
    res.json(service.channels());
  });

  // Administrative endpoints: guarded by bearer authentication and allowModelEdit, just like
  // the legacy model editor. These are global server settings, not caller-scoped session data.
  app.get("/v1/model/providers", (_req, res) => res.json(service.providerCatalog()));
  app.put("/v1/model/providers/:id", async (req, res) => {
    // Selecting the replacement default is part of the same save: two separate calls would each
    // refuse while the other had not happened yet.
    const raw = z.object({
      selectModel: z.string().trim().min(1).max(200).optional(),
      selectThinkingLevel: z.enum(THINKING_LEVELS).optional(),
    }).parse(req.body ?? {});
    // ProviderWrite is strict: the selection travels beside the channel body, not inside it.
    const { selectModel: _model, selectThinkingLevel: _thinking, ...channel } = req.body ?? {};
    res.json(await service.saveProvider(ProviderId.parse(req.params.id), ProviderWrite.parse(channel),
      { modelId: raw.selectModel, thinkingLevel: raw.selectThinkingLevel }));
  });
  app.delete("/v1/model/providers/:id", async (req, res) => {
    res.json(await service.deleteProvider(ProviderId.parse(req.params.id)));
  });
  app.post("/v1/model/providers/:id/test", async (req, res) => {
    const { modelId, config } = z.object({ modelId: z.string().min(1), config: ProviderWrite }).parse(req.body);
    res.json(await service.testProvider(ProviderId.parse(req.params.id), config, modelId));
  });
  app.post("/v1/model/providers/:id/discover", async (req, res) => {
    res.json(await service.discoverProvider(ProviderId.parse(req.params.id), ProviderWrite.parse(req.body)));
  });

  app.post("/v1/model/select", async (req, res) => {
    const body = ChannelSelection.safeParse(req.body ?? {});
    if (!body.success) {
      const issues = body.error.issues.map((issue) => `${issue.path.join(".") || "channel"}: ${issue.message}`);
      throw new AppError("INVALID_INPUT", `Invalid channel selection — ${issues.join("; ")}`);
    }
    res.json(await service.selectChannel(body.data.provider, body.data.modelId, body.data.thinkingLevel));
  });

  app.put("/v1/model", async (req, res) => {
    const patch = ModelPatch.safeParse(req.body ?? {});
    if (!patch.success) {
      const issues = patch.error.issues.map((issue) => `${issue.path.join(".") || "model"}: ${issue.message}`);
      throw new AppError("INVALID_INPUT", `Invalid model settings — ${issues.join("; ")}`);
    }
    res.json(await service.updateModel(patch.data));
  });

  app.delete("/v1/model", async (_req, res) => {
    res.json(await service.resetModel());
  });

  // Readiness only proves a credential exists; a wrong protocol or base URL surfaces as a request
  // error, so the console needs a way to make one real call before trusting the settings.
  app.post("/v1/model/test", async (_req, res) => {
    res.json(await service.testModel());
  });

  // Without a session this is the service catalogue; with one, report both capability and last model projection.
  app.get("/v1/tools", (req, res) => {
    const sessionId = z.string().regex(/^sess_[a-z0-9]+$/).optional().parse(req.query.session_id);
    const session = sessionId ? service.getSession(sessionId, ownerOf(req)) : undefined;
    const selected = session ? session.effectiveTools : tools;
    const lastRequest = session?.listTasks().findLast(task => task.tool_footprint?.length)?.tool_footprint?.at(-1);
    res.json({ tools: selected, runtime: {
      service_count: tools.length,
      session_count: session?.effectiveTools.length ?? null,
      model_last_request: lastRequest ? { count: lastRequest.count, schema_bytes: lastRequest.schema_bytes,
        declaration_bytes: lastRequest.declaration_bytes, names: lastRequest.names } : null,
      core: session ? session.tools.some(t => t.name === "data_discover") : Boolean(config.coreTools), compact: config.compactTools, lean: config.leanTools, skills: config.analysisSkills,
      python: Boolean(service.sandboxMetrics.available), session_connected: Boolean(session),
    } });
  });

  app.get("/v1/capabilities", (_req, res) => {
    res.json({
      engines: ENGINE_IDS,
      source_access: "read_only",
      workspace_access: ["none", "views_only", "tables_and_views"],
      tool_names: tools.map((tool) => tool.name),
      analysis: { ...config.analysis, masking: undefined, masking_rules: config.analysis?.masking?.length ?? 0 },
      budgets: {
        max_turns: config.budgets.maxTurns,
        max_queries: config.budgets.maxQueries,
        task_timeout_ms: config.budgets.taskTimeoutMs,
        query_timeout_ms: config.budgets.queryTimeoutMs,
        max_query_timeout_ms: config.budgets.maxQueryTimeoutMs ?? 600_000,
        preview_rows: config.budgets.previewRows,
        cell_chars: config.budgets.cellChars,
        max_datasets: config.budgets.maxDatasets,
        max_chart_rows: config.budgets.maxChartRows,
        max_chart_cells: config.budgets.maxChartCells,
        max_artifacts_per_task: config.budgets.maxArtifactsPerTask,
      },
      limits: {
        max_sessions: config.maxSessions,
        session_ttl_ms: config.sessionTtlMs,
        max_sse_backlog_events: 5_000,
      },
    });
  });

  // Reads a jump host's host key before anything is pinned. The browser shows it, the operator
  // confirms, and the fingerprint then travels with the connection like any other profile field.
  app.post("/v1/connections/host-key", async (req, res) => {
    const connection = requestConnection(req);
    const index = z.number().int().min(0).max(3).optional().parse(req.body?.index);
    const pin = typeof req.body?.pin === "string" ? req.body.pin : "";
    const profile = typeof req.body?.profile === "string" ? req.body.profile : undefined;
    res.json(pin
      ? await service.pinHostKey(connection, ownerOf(req), { profile, fingerprint: pin, index })
      : await service.probeHostKey(connection, { observe: req.body?.observe === true, index }));
  });

  app.post("/v1/connections/scopes", async (req, res) => {
    const connection = requestConnection(req);
    res.json(await service.discoverScopes(connection, false, req.body?.withoutDatabase === true, req.body?.databases === true));
  });
  app.post("/v1/connections/test-ssh", async (req, res) => {
    res.json(await service.testTunnel(requestConnection(req)));
  });
  app.post("/v1/connections/test", async (req, res) => {
    const connection = requestConnection(req);
    res.json(await service.testConnection(connection));
  });

  const requestProfileId = (req: Request) => typeof req.body?.assetRef === "string" && req.body.assetRef.startsWith("profile:")
    ? req.body.assetRef.slice(8) : typeof req.body?.profile === "string" ? service.profiles.get(ownerOf(req), req.body.profile)?.id : undefined;

  app.post("/v1/sessions", async (req, res) => {
    const ref = req.body?.assetRef;
    const session = typeof ref === "string" && ref.startsWith("shared:")
      ? await service.createSharedSession(ref, ownerOf(req), undefined, ContextRefs.optional().parse(req.body.contextRefs))
      : await service.createSession(requestConnection(req), ownerOf(req), undefined, requestProfileId(req));
    res.status(201).json({ session: session.snapshot() });
  });

  app.get("/v1/sessions", (req, res) => {
    res.json({ sessions: service.listSessions(ownerOf(req)) });
  });

  app.get("/v1/sessions/:id", (req, res) => {
    res.json({ session: service.sessionSnapshot(req.params.id, ownerOf(req)) });
  });

  app.post("/v1/sessions/:id/reconnect", async (req, res) => {
    const owner = ownerOf(req);
    const previous = service.history.getSession(req.params.id, owner);
    if (String(previous.snapshot.assetRef ?? "").startsWith("shared:")) {
      if (req.body && Object.keys(req.body).length && req.body.assetRef !== previous.snapshot.assetRef) {
        throw new AppError("INVALID_INPUT", "恢复共享资产会话时必须使用原资产");
      }
      const session = await service.createSharedSession(previous.snapshot.assetRef, owner, req.params.id);
      res.json({ session: session.snapshot() });
      return;
    }
    const resolved = req.body === undefined || (req.body && Object.keys(req.body).length === 0)
      ? service.connectionForResume(req.params.id, owner)
      : { connection: requestConnection(req), profileId: requestProfileId(req) };
    const session = await service.createSession(resolved.connection, owner, req.params.id, resolved.profileId);
    res.json({ session: session.snapshot() });
  });

  // Names the session from its own conversation. The title is persisted with the snapshot, so it
  // survives restarts and shows in the history list.
  app.post("/v1/sessions/:id/title", async (req, res) => {
    const { title, usage } = await service.generateTitle(req.params.id, ownerOf(req));
    res.json({ title, usage: usage ?? null });
  });

  app.patch("/v1/sessions/:id", (req, res) => {
    const { title } = z.object({ title: z.string().trim().min(1).max(80) }).parse(req.body);
    service.renameSession(req.params.id, ownerOf(req), title);
    res.json({ title });
  });

  // Authenticated session owners can choose configured models, not administer providers.
  // Do not expose operator paths, endpoint definitions or credential-source metadata.
  app.get("/v1/sessions/:id/models", (req, res) => {
    const session = service.sessionSnapshot(req.params.id, ownerOf(req));
    res.json({ channels: service.channels().channels.map(({ id, name, source, ready, models }) =>
      ({ id, name, source, ready, models })), active: session.agent });
  });

  // Session-scoped selection uses configured channels, never mutates operator defaults.
  app.post("/v1/sessions/:id/model", async (req, res) => {
    const selection = ChannelSelection.parse(req.body ?? {});
    res.json({ session: await service.setSessionModel(req.params.id, ownerOf(req), selection) });
  });

  // Thinking strength is per session too: the console default only seeds new sessions, so changing
  // an existing transcript's level happens here rather than through a global model edit.
  app.post("/v1/sessions/:id/thinking", async (req, res) => {
    const { level } = z.object({ level: z.enum(THINKING_LEVELS) }).parse(req.body ?? {});
    res.json({ session: await service.setSessionThinking(req.params.id, ownerOf(req), level) });
  });

  app.get("/v1/sessions/:id/tasks", (req, res) => {
    res.json({ tasks: service.listTasksWithActivity(req.params.id, ownerOf(req)) });
  });

  app.delete("/v1/sessions/:id", async (req, res) => {
    // ?purge=true deletes the saved history, results and artifacts too; the default only closes.
    if (req.query.purge === "true" || req.query.purge === "1") {
      await service.deleteSession(req.params.id, ownerOf(req));
    } else {
      await service.closeSession(req.params.id, ownerOf(req));
    }
    res.status(204).end();
  });

  app.get("/v1/sessions/:id/results", async (req, res) => {
    const results = await service.listResults(req.params.id, ownerOf(req));
    res.json({ results: config.presentation ? results.map(m => ({ ...m, visualizable: visualizable(m) })) : results });
  });
  app.get("/v1/sessions/:id/workspace/files/:file", async (req, res) => {
    const { file, body } = await service.calculationFile(req.params.id, req.params.file, ownerOf(req), req.ip);
    res.setHeader("content-disposition", contentDisposition(file.filename));
    res.setHeader("cache-control", "private, no-store");
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("content-security-policy", "default-src 'none'; sandbox");
    res.setHeader("content-type", (file.format === "csv" ? "text/csv" : "application/json") + "; charset=utf-8");
    res.end(body);
  });
  app.get("/v1/sessions/:id/workspace", async (req, res) => {
    const request = WorkspaceQuery.parse({
      section: req.query.section, result_id: req.query.result_id, cursor: req.query.cursor,
      limit: req.query.limit === undefined ? undefined : intParam(req.query.limit, 6, 1, 20, "limit"),
    });
    res.json(await service.listWorkspace(req.params.id, ownerOf(req), request));
  });

  const boards = "/v1/sessions/:id/canvases";
  app.get(boards, async (req, res) => {
    res.set("Cache-Control", "private, no-store").json({ items: await service.canvases.list(req.params.id, ownerOf(req)) });
  });
  app.post(boards, async (req, res) => {
    res.set("Cache-Control", "private, no-store").status(201).json(await service.canvases.add(req.params.id, ownerOf(req), req.body));
  });
  app.get("/v1/sessions/:id/canvases/:board", async (req, res) => {
    const version = req.query.version === undefined ? undefined : intParam(req.query.version, 1, 1, 1000000, "version");
    res.set("Cache-Control", "private, no-store").json(await service.canvases.read(req.params.id, ownerOf(req), req.params.board, version));
  });
  app.post("/v1/sessions/:id/canvases/:board", async (req, res) => {
    res.set("Cache-Control", "private, no-store").json(await service.canvases.change(req.params.id, ownerOf(req), req.params.board, req.body));
  });

  app.post("/v1/sessions/:id/tasks", (req, res) => submitTask(req, res));

  async function submitTask(req: Request<{ id: string }>, res: Response, assertUploadTarget?: () => void) {
    const session = service.getSession(req.params.id, ownerOf(req));
    session.db.assertAssetAccess?.();
    const goal = typeof req.body?.goal === "string" ? req.body.goal.trim() : "";
    if (!goal || goal.length > 20_000) {
      throw new AppError("INVALID_INPUT", "goal must be a non-empty string under 20000 characters");
    }
    const maxTurns = req.body?.max_turns === undefined
      ? undefined
      : intParam(req.body.max_turns, config.budgets.maxTurns, 1, config.budgets.maxTurns, "max_turns");
    const context = TaskContextInput.optional().parse(req.body?.context);
    const selectedResult = context?.visualization?.result_id;
    if (selectedResult) {
      const parent = context.reply_to && session.getTask(context.reply_to);
      const result = parent && parent.results.includes(selectedResult) && await service.results.get(selectedResult);
      session.db.assertAssetAccess?.();
      if (!result || result.sessionId !== session.id || result.id !== selectedResult || !visualizable(result))
        throw new AppError("INVALID_INPUT", "该结果不可用于可视化，请选择包含可比较数值的完整结果。");
    }
    if (!assertUploadTarget && req.body?.attachments !== undefined)
      throw new AppError("INVALID_INPUT", "请通过附件任务接口提交文件。");
    if (assertUploadTarget && context?.recovery)
      throw new AppError("INVALID_INPUT", "复核或重算时不能添加新附件。");
    if (context?.recovery && (context.target_scope || context.tables?.length))
      throw new AppError("INVALID_INPUT", "复核和重算沿用原问题的范围，不接受其他表或数据库。");
    if (context?.target_scope || context?.tables?.length) {
      const allowed = new Set(session.db.catalogScopeNames());
      if ((context.target_scope && !allowed.has(context.target_scope)) || context.tables?.some(t => !allowed.has(t.schema)))
        throw new AppError("SQL_SCOPE_VIOLATION", "所选数据库不在当前连接的可访问范围内");
      for (const table of context.tables ?? []) {
        const { object } = await session.db.describe(table.schema, table.name);
        if (object.schema !== table.schema || object.name !== table.name || !CATALOG_TABLE_KINDS.includes(object.kind as typeof CATALOG_TABLE_KINDS[number]))
          throw new AppError("INVALID_INPUT", "所选数据表已不可用，请重新选择");
      }
    }
    if (context?.view_revision !== undefined) {
      if (!context.reply_to || context.recovery) throw new AppError("INVALID_INPUT", "请从已发布的分析视图发起追问。");
      session.getTask(context.reply_to);
      // Recheck the original bindings under this account before carrying any filter into a prompt.
      await service.readPresentation(context.reply_to, ownerOf(req));
    }
    const uploads = assertUploadTarget
      ? await prepareAttachments(req.body?.attachments, session.imageInput, config, session.id) : undefined;
    assertUploadTarget?.();
    const task = session.submit(goal, { maxTurns, context, uploads });
    res.status(202).json({ task, events_url: `/v1/tasks/${task.id}/events` });
  }

  app.get("/v1/tasks/:id/presentation", async (req, res) => {
    res.set("Cache-Control", "private, no-store").json(await service.readPresentation(req.params.id, ownerOf(req)));
  });
  app.post("/v1/tasks/:id/interaction", async (req, res) => {
    res.set("Cache-Control", "private, no-store").json(await service.interactPresentation(req.params.id, ownerOf(req), req.body));
  });

  app.get("/v1/tasks/:id", (req, res) => {
    const { task } = service.findTask(req.params.id, ownerOf(req));
    res.json({ task, session_id: task.session_id });
  });

  app.post("/v1/tasks/:id/cancel", async (req, res) => {
    const { session, task } = service.findTask(req.params.id, ownerOf(req));
    if (!session) throw new AppError("NO_ACTIVE_TASK", "Historical tasks cannot be cancelled");
    const cancelled = await session.cancelTask(task.id);
    res.json({ cancelled, task: session.getTask(task.id) });
  });

  app.post("/v1/tasks/:id/steer", async (req, res) => {
    const { session } = service.findTask(req.params.id, ownerOf(req));
    if (!session) throw new AppError("NO_ACTIVE_TASK", "Historical tasks cannot be steered");
    const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
    if (!text) throw new AppError("INVALID_INPUT", "text is required");
    await session.steer(text, req.params.id);
    res.json({ ok: true });
  });

  app.post("/v1/tasks/:id/answer", (req, res) => {
    const { session, task } = service.findTask(req.params.id, ownerOf(req));
    if (!session) throw new AppError("CLARIFICATION_NOT_PENDING", "这条追问已结束，请重新发起分析。");
    const input = ClarificationAnswer.parse(req.body);
    res.status(202).json({ task: session.answerClarification(task.id, input) });
  });

  app.get("/v1/tasks/:id/activity", (req, res) => {
    res.json(service.taskActivity(req.params.id, ownerOf(req)));
  });

  app.get("/v1/tasks/:id/events", (req, res) => {
    const taskId = req.params.id;
    const owner = ownerOf(req);
    // Resolve before flushing headers so an unknown task returns a real 404.
    service.findTask(taskId, owner);
    const after = parseSseCursor(req);
    const unsubscribeRef: { fn?: () => void } = {};
    const close = () => {
      unsubscribeRef.fn?.();
      unsubscribeRef.fn = undefined;
    };

    res.status(200);
    res.setHeader("content-type", "text/event-stream; charset=utf-8");
    res.setHeader("connection", "keep-alive");
    res.setHeader("x-accel-buffering", "no");
    res.flushHeaders?.();
    res.write("retry: 3000\n\n");

    const write = (event: { seq: number; id: string; type: string; data: unknown; at: string; task_id: string }) => {
      if (service.accounts && !auth.account(req)) { res.end(); return; }
      if (!res.writableEnded) {
        res.write(`id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      }
    };

    try {
      unsubscribeRef.fn = service.watchTask(taskId, owner, write, after);
    } catch (error) {
      res.write(`event: error\ndata: ${JSON.stringify({ error: (error as AppError).code ?? "ERROR", message: (error as Error).message })}\n\n`);
      res.end();
      return;
    }

    const heartbeat = setInterval(() => {
      if (res.writableEnded) return;
      if (service.accounts && !auth.account(req)) res.end();
      else res.write(": ping\n\n");
    }, 15_000);
    heartbeat.unref?.();

    req.on("close", () => {
      clearInterval(heartbeat);
      close();
    });
    res.on("close", () => {
      clearInterval(heartbeat);
      close();
    });
  });

  app.get("/v1/sessions/:id/catalog", async (req, res) => {
    const session = service.getSession(req.params.id, ownerOf(req));
    const search = typeof req.query.search === "string" ? req.query.search.slice(0, 120) : undefined;
    res.json({ objects: await session.db.catalogSearch({ search, searchColumns: req.query.columns === "true", limit: 200, refresh: req.query.refresh === "true" }) });
  });
  app.get("/v1/sessions/:id/catalog/scopes", async (req, res) => {
    const session = service.getSession(req.params.id, ownerOf(req));
    res.json(await session.db.catalogScopes(req.query.refresh === "true", req.query.counts !== "false"));
  });
  app.get("/v1/sessions/:id/catalog/objects", async (req, res) => {
    const session = service.getSession(req.params.id, ownerOf(req));
    const q = z.object({
      schema: z.string().min(1).max(256).optional(),
      search: z.string().trim().max(120).optional(),
      type: z.enum(["table", "view"]).optional(),
      match: z.enum(["names", "objects", "all"]).default("all"),
    }).parse(req.query);
    const limit = intParam(req.query.limit, q.search ? 100 : 50, 1, 100, "limit");
    const offset = intParam(req.query.offset, 0, 0, 1_000_000, "offset");
    res.json(await session.db.catalogPage({
      schema: q.schema, search: q.search, searchColumns: Boolean(q.search && q.match === "all"),
      namesOnly: q.match === "names" && Boolean(q.search), limit, offset,
      kinds: q.type === "table" ? [...CATALOG_TABLE_KINDS] : q.type === "view" ? ["view", "materialized_view"] : undefined,
      refresh: req.query.refresh === "true",
    }));
  });
  app.get("/v1/sessions/:id/object", async (req, res) => {
    const session = service.getSession(req.params.id, ownerOf(req));
    const q = z.object({ name: z.string().min(1).max(256), schema: z.string().max(256).optional() }).parse(req.query);
    res.json(await session.db.describe(q.schema ?? null, q.name, req.query.refresh === "true"));
  });
  app.get("/v1/sessions/:id/datasets", async (req, res) => res.json({ datasets: await service.getSession(req.params.id, ownerOf(req)).db.listDatasets() }));
  app.get("/v1/sessions/:id/snapshots", async (req, res) => res.json({ snapshots: await service.snapshots(req.params.id, ownerOf(req)) }));
  app.post("/v1/sessions/:id/snapshots", async (req, res) => {
    const p = z.object({ result_id: z.string(), name: z.string().min(1).max(120) }).parse(req.body);
    res.status(201).json({ snapshot: await service.createSnapshot(req.params.id, ownerOf(req), p.result_id, p.name) });
  });
  app.delete("/v1/sessions/:id/snapshots/:snapshotId", async (req, res) => { await service.dropSnapshot(req.params.id, ownerOf(req), req.params.snapshotId); res.status(204).end(); });
  app.post("/v1/sessions/:id/snapshots/:snapshotId/query", async (req, res) => { const p = z.object({ sql: z.string().min(1).max(30_000) }).parse(req.body); res.json({ result: await service.querySnapshot(req.params.id, ownerOf(req), req.params.snapshotId, p.sql) }); });
  app.post("/v1/results/:id/transform", async (req, res) => {
    const p = z.object({ sql: z.string().min(1).max(30_000), allow_partial: z.boolean().optional() }).parse(req.body);
    res.json({ result: await service.transformResult(req.params.id, ownerOf(req), p.sql, p.allow_partial) });
  });
  app.post("/v1/results/:id/compute", async (req, res) => {
    res.json({ result: await service.computeResult(req.params.id, ownerOf(req), ResultOperation.parse(req.body)) });
  });
  app.get("/v1/results/:id/business-report", async (req, res) => res.json(await service.businessReport(req.params.id, ownerOf(req))));
  app.get("/v1/result-evidence", async (req, res) => {
    const ref = z.string().max(100).parse(req.query.ref);
    res.json(await service.resultEvidence(ref, ownerOf(req)));
  });
  app.get("/v1/results/:id/summary", async (req, res) => res.json(await service.resultSummary(req.params.id, ownerOf(req))));

  app.get("/v1/results/:id", async (req, res) => {
    const offset = intParam(req.query.offset, 0, 0, 10_000_000, "offset");
    const limit = intParam(req.query.limit, 50, 1, 1_000, "limit");
    const owner = ownerOf(req);
    const page = await service.readResult(req.params.id, owner, offset, limit);
    if (typeof req.query.columns === "string") {
      const names = req.query.columns.split(","); if (names.length > 100) throw new AppError("INVALID_INPUT", "At most 100 projected columns");
      const indexes = names.map(name => { const found = page.columns.map((c,i) => c.name === name ? i : -1).filter(i => i >= 0); if (found.length !== 1) throw new AppError("INVALID_INPUT", `Column ${name} is missing or ambiguous`); return found[0]!; });
      page.columns = indexes.map(i => page.columns[i]!); page.rows = page.rows.map(r => indexes.map(i => r[i]));
    }
    const meta = await service.results.get(req.params.id);
    const trend_eligible = !!meta && meta.id === req.params.id && page.id === meta.id && page.rowCount === meta.rowCount
      && page.createdAt === meta.createdAt && page.truncated === "none" && !page.synthetic
      && (page.offset !== 0 || page.nextOffset !== null || page.rows.length === page.rowCount)
      && await resultTrendEligible(service, owner, meta);
    res.json({ ...page, trend_eligible, sessionId: meta?.sessionId, label: meta?.label, durationMs: meta?.durationMs, bytes: meta?.bytes, timezone: meta?.timezone, warnings: meta?.warnings, lineage: meta?.lineage, lineage_v2: meta?.lineage_v2, privacy: meta?.privacy });
  });

  // Streaming keeps a large export to one pass over the file instead of paging from the start.
  app.get("/v1/results/:id/data.csv", async (req, res) => {
    const { filename, truncated, stream } = await service.resultCsv(req.params.id, ownerOf(req), req.ip);
    res.status(200);
    res.setHeader("content-type", "text/csv; charset=utf-8");
    res.setHeader("content-disposition", contentDisposition(filename));
    res.setHeader("x-result-truncated", truncated);
    res.setHeader("cache-control", "no-store");
    await pipeline(Readable.from(stream), res);
  });

  // ----------------------------------------------------------------- artifacts

  app.post("/v1/sessions/:id/diagrams", async (req, res) => {
    const artifact = await service.createDiagram(req.params.id, ownerOf(req), DiagramRequest.parse(req.body));
    res.status(201).json({ artifact });
  });
  app.get("/v1/sessions/:id/diagrams", async (req, res) => {
    const version = service.diagramAssetVersion(req.params.id, ownerOf(req));
    const diagrams = await service.diagrams.renderer.list(req.params.id);
    service.assertDiagramVersion(req.params.id, ownerOf(req), version);
    res.json({ diagrams: diagrams.filter(item => item.asset_version === version) });
  });
  app.get("/v1/sessions/:id/diagrams/:diagramId", async (req, res) => {
    service.sessionSnapshot(req.params.id, ownerOf(req));
    const artifact = await service.diagrams.renderer.get(req.params.id, req.params.diagramId);
    service.assertDiagramVersion(req.params.id, ownerOf(req), artifact.asset_version);
    res.json({ artifact });
  });
  app.get("/v1/sessions/:id/diagrams/:diagramId/:file", async (req, res) => {
    service.sessionSnapshot(req.params.id, ownerOf(req));
    const file = z.enum(["html", "source"]).parse(req.params.file);
    const renderer = service.diagrams.renderer;
    const compressed = file === "html" && req.acceptsEncodings("gzip", "identity") === "gzip"
      ? await renderer.readCompressed(req.params.id, req.params.diagramId) : undefined;
    const document = compressed ?? await renderer.read(req.params.id, req.params.diagramId, file);
    service.assertDiagramVersion(req.params.id, ownerOf(req), document.artifact.asset_version);
    if (file === "html") {
      res.vary("Accept-Encoding");
      res.setHeader("content-security-policy", diagramResponsePolicy);
      if (compressed) res.setHeader("content-encoding", "gzip");
    }
    res.setHeader("content-disposition", contentDisposition(`${document.artifact.kind}-${document.artifact.id.slice(4, 12)}.${document.name.split(".").slice(1).join(".")}`));
    res.type(file === "html" ? "html" : "application/json").send(document.body);
  });

  app.get("/v1/sessions/:id/artifacts", async (req, res) => {
    res.json({ artifacts: await service.listArtifacts(req.params.id, ownerOf(req)) });
  });

  app.post("/v1/artifacts/:id/archive", async (req, res) => {
    const p = z.object({ archived: z.boolean() }).parse(req.body);
    await service.archiveArtifact(req.params.id, ownerOf(req), p.archived); res.json({ ok: true });
  });
  app.post("/v1/artifacts/:id/export-action", async (req, res) => {
    const p = z.object({ format: z.enum(["png", "svg"]) }).parse(req.body);
    await service.auditFigure(req.params.id, ownerOf(req), p.format, req.ip); res.json({ ok: true });
  });
  app.get("/v1/artifacts/:id", async (req, res) => {
    res.json({ artifact: await service.getArtifact(req.params.id, ownerOf(req)) });
  });

  app.get("/v1/artifacts/:id/ref", async (req, res) => {
    const artifact = await service.getArtifact(req.params.id, ownerOf(req));
    if (typeof req.query.ref !== "string") throw new AppError("INVALID_INPUT", "ref is required");
    const resolved = service.artifacts.resolve(req.query.ref, artifact);
    if (!resolved) throw new AppError("INVALID_INPUT", "Invalid artifact reference");
    res.json({ ...resolved, columns: artifact.data?.columns, source: artifact.source });
  });

  app.get("/v1/artifacts/:id/data.csv", async (req, res) => {
    const { filename, body } = await service.artifactCsv(req.params.id, ownerOf(req), req.ip);
    res.setHeader("content-type", "text/csv; charset=utf-8");
    res.setHeader("content-disposition", contentDisposition(filename));
    res.setHeader("cache-control", "no-store");
    res.send(body);
  });

  // Resolve the library only through the authenticated caller's live session. Neither a raw
  // connection digest nor a path supplied by the client can select the storage directory.
  app.get("/v1/sessions/:id/glossary", (req, res) => {
    const session = service.getSession(req.params.id, ownerOf(req));
    const q = typeof req.query.q === "string" ? req.query.q.slice(0, 120) : "";
    res.json({ terms: service.glossary.list(session.businessContextScope, q), limits: GLOSSARY_LIMITS });
  });
  app.post("/v1/sessions/:id/glossary/match", (req, res) => {
    const session = service.getSession(req.params.id, ownerOf(req));
    const { text } = GlossaryMatchRequest.parse(req.body);
    res.json({ matches: service.glossary.match(session.businessContextScope, text) });
  });
  app.post("/v1/sessions/:id/glossary", async (req, res) => {
    const session = service.getSession(req.params.id, ownerOf(req));
    const term = service.glossary.create(session.businessContextScope, GlossaryDraft.parse(req.body));
    await auditLibrary(config.dataDir, { library: "glossary", action: "create", owner_key: session.ownerKey,
      session_id: session.id, item_id: term.id, revision: term.revision, outcome: "ok" });
    res.status(201).json({ term });
  });
  app.get("/v1/sessions/:id/glossary/:termId", (req, res) => {
    const session = service.getSession(req.params.id, ownerOf(req));
    res.json({ term: service.glossary.get(session.businessContextScope, req.params.termId) });
  });
  app.put("/v1/sessions/:id/glossary/:termId", async (req, res) => {
    const session = service.getSession(req.params.id, ownerOf(req));
    const { baseRevision, ...draft } = GlossaryDraft.extend({ baseRevision: RevisionRequest.shape.baseRevision }).parse(req.body);
    const term = service.glossary.update(session.businessContextScope, req.params.termId, draft, baseRevision);
    await auditLibrary(config.dataDir, { library: "glossary", action: "update", owner_key: session.ownerKey,
      session_id: session.id, item_id: term.id, revision: term.revision, outcome: "ok" });
    res.json({ term });
  });
  app.delete("/v1/sessions/:id/glossary/:termId", async (req, res) => {
    const session = service.getSession(req.params.id, ownerOf(req));
    const { baseRevision } = RevisionRequest.parse(req.body ?? req.query);
    const term = service.glossary.delete(session.businessContextScope, req.params.termId, baseRevision);
    await auditLibrary(config.dataDir, { library: "glossary", action: "delete", owner_key: session.ownerKey,
      session_id: session.id, item_id: term.id, revision: term.revision, outcome: "ok" });
    res.status(204).end();
  });

  app.get("/v1/sessions/:id/sql-library", (req, res) => {
    const session = service.getSession(req.params.id, ownerOf(req));
    const q = typeof req.query.q === "string" ? req.query.q.slice(0, 200) : "";
    const group = typeof req.query.group === "string" ? req.query.group.slice(0, 50) : undefined;
    res.json(service.sqlLibrary.list(session.businessContextScope, q, group));
  });
  app.post("/v1/sessions/:id/sql-library", async (req, res) => {
    const session = service.getSession(req.params.id, ownerOf(req));
    const draft = SqlDraft.parse(req.body);
    if (draft.source) await service.validateSqlSource(session, draft.source);
    const item = service.sqlLibrary.create(session.businessContextScope, draft, sql => session.db.validateSavedQuery(sql));
    await auditLibrary(config.dataDir, { library: "sql-library", action: "create", owner_key: session.ownerKey,
      session_id: session.id, item_id: item.id, revision: item.revision, outcome: "ok" });
    res.status(201).json({ item });
  });
  app.get("/v1/sessions/:id/sql-library/:itemId", (req, res) => {
    const session = service.getSession(req.params.id, ownerOf(req));
    res.json({ item: service.sqlLibrary.get(session.businessContextScope, req.params.itemId) });
  });
  app.put("/v1/sessions/:id/sql-library/:itemId", async (req, res) => {
    const session = service.getSession(req.params.id, ownerOf(req));
    const body = SqlDraft.extend({ baseRevision: RevisionRequest.shape.baseRevision }).parse(req.body);
    const { baseRevision, ...draft } = body;
    const item = service.sqlLibrary.update(session.businessContextScope, req.params.itemId, draft, baseRevision,
      sql => session.db.validateSavedQuery(sql));
    await auditLibrary(config.dataDir, { library: "sql-library", action: "update", owner_key: session.ownerKey,
      session_id: session.id, item_id: item.id, revision: item.revision, outcome: "ok" });
    res.json({ item });
  });
  app.delete("/v1/sessions/:id/sql-library/:itemId", async (req, res) => {
    const session = service.getSession(req.params.id, ownerOf(req));
    const { baseRevision } = RevisionRequest.parse(req.body ?? req.query);
    const item = service.sqlLibrary.delete(session.businessContextScope, req.params.itemId, baseRevision);
    await auditLibrary(config.dataDir, { library: "sql-library", action: "delete", owner_key: session.ownerKey,
      session_id: session.id, item_id: item.id, revision: item.revision, outcome: "ok" });
    res.status(204).end();
  });
  app.post("/v1/sessions/:id/sql-library/:itemId/run", async (req, res) => {
    const session = service.getSession(req.params.id, ownerOf(req));
    res.json(await service.runLibrarySql(session, req.params.itemId));
  });

  const sessionContexts = (req: Request<{ id: string }>) => {
    const session = service.getSession(req.params.id, ownerOf(req));
    session.db.assertAssetAccess?.();
    return { session, businessContextScope: session.businessContextScope, sharedId: session.db.shared?.ref.slice(7) };
  };
  const writableContextId = (id: string, sharedId?: string) => {
    if (!sharedId) return id;
    if (!id.startsWith("personal:")) throw new AppError("FORBIDDEN", "管理员文档为只读");
    return BusinessContextId.parse(id.slice(9));
  };
  app.get("/v1/sessions/:id/business-context", (req, res) => {
    const { session, sharedId } = sessionContexts(req);
    const scope = session.businessContextScope;
    const layers = sharedId ? service.shared.contexts.list(sharedId, session.ownerKey) : undefined;
    res.json({
      files: layers ? [...layers.admin, ...layers.personal] : service.businessContext.list(scope),
      active: session.businessContextSelection(),
      default_ids: layers?.defaults ?? service.businessContext.getDefaults(scope),
      shared: Boolean(layers),
      limits: {
        document_tokens: service.businessContext.limits.documentTokens,
        selection_tokens: service.businessContext.limits.selectionTokens,
        document_chars: service.businessContext.limits.documentChars,
      },
    });
  });
  app.post("/v1/sessions/:id/business-context", (req, res) => {
    const { businessContextScope, sharedId } = sessionContexts(req);
    const file = service.businessContext.create(businessContextScope, BusinessContextDraft.parse(req.body));
    res.status(201).json({ file: sharedId ? contextWithSource(file, "personal") : file });
  });
  // Uploaded .md files are read in the browser and posted as text, so no multipart handling or temp
  // files are needed. Same-named documents are replaced; one bad file never fails the batch.
  app.post("/v1/sessions/:id/business-context/import", (req, res) => {
    const { businessContextScope, sharedId } = sessionContexts(req);
    const { documents } = BusinessContextImport.parse(req.body);
    const result = service.businessContext.import(businessContextScope, documents);
    const summarize = (file: Parameters<typeof contextSummary>[0]) =>
      contextSummary(sharedId ? contextWithSource(file, "personal") : file);
    res.json({ ...result, created: result.created.map(summarize), updated: result.updated.map(summarize) });
  });
  const selectionBody = z.object({ ids: BusinessContextIds });
  app.put("/v1/sessions/:id/business-context/selection", (req, res) => {
    const { session, sharedId } = sessionContexts(req);
    session.setBusinessContext(sharedId
      ? service.shared.contexts.select(sharedId, session.ownerKey, ContextRefs.parse(req.body?.ids))
      : service.businessContext.select(session.businessContextScope, selectionBody.parse(req.body).ids));
    res.json({ active: session.businessContextSelection() });
  });
  app.put("/v1/sessions/:id/business-context/defaults", (req, res) => {
    const { session, businessContextScope, sharedId } = sessionContexts(req);
    res.json({ default_ids: sharedId
      ? service.shared.contexts.setDefaults(sharedId, session.ownerKey, ContextRefs.parse(req.body?.ids))
      : service.businessContext.setDefaults(businessContextScope, selectionBody.parse(req.body).ids) });
  });
  app.get("/v1/sessions/:id/business-context/:fileId", (req, res) => {
    const { session, businessContextScope, sharedId } = sessionContexts(req);
    res.json({ file: sharedId ? service.shared.contexts.get(sharedId, session.ownerKey, req.params.fileId)
      : service.businessContext.get(businessContextScope, req.params.fileId) });
  });
  app.put("/v1/sessions/:id/business-context/:fileId", (req, res) => {
    const { businessContextScope, sharedId } = sessionContexts(req);
    const file = service.businessContext.update(businessContextScope,
      writableContextId(req.params.fileId, sharedId), BusinessContextDraft.parse(req.body));
    res.json({ file: sharedId ? contextWithSource(file, "personal") : file });
  });
  app.delete("/v1/sessions/:id/business-context/:fileId", (req, res) => {
    const { businessContextScope, sharedId } = sessionContexts(req);
    service.businessContext.delete(businessContextScope, writableContextId(req.params.fileId, sharedId));
    res.status(204).end();
  });

  // Lightweight console (same API, no build step).
  const webRoot = new URL("../../web/", import.meta.url);
  app.get("/task-stream.js", (_req, res) => {
    void readFile(new URL("task-stream.js", webRoot), "utf8").then(
      (code) => res.type("application/javascript").send(code),
      () => res.status(404).end(),
    );
  });
  app.get("/model-manager.js", (_req, res) => {
    void readFile(new URL("model-manager.js", webRoot), "utf8").then(
      (code) => res.type("application/javascript").send(code),
      () => res.status(404).end(),
    );
  });
  for (const file of ["connection-ui.js", "connection-ui.css", "select-menu.js", "select-menu.css", "composer-context.js", "chat-composer.js", "visual-plan.js", "visual-plan.css", "chat-attachments.js", "chat-history.js", "review-recovery.js", "canvases.js", "canvases.css", "explore.js", "charts.js", "table-dialog.js", "table-dialog.css", "workbench.js", "rail-resize.js", "workbench.css", "business-context.js", "glossary.js", "sql-library.js", "library-ui.js", "catalog.js", "assets.js", "task-activity.js", "task-tools.js", "task-progress.js", "answer-evidence.js", "answer-views.js", "business-report.js", "diagrams.js", "diagrams.css", "admin-console.js", "admin-console.css"]) {
    app.get("/" + file, (_req, res) => { void readFile(new URL(file, webRoot), "utf8").then(code => res.type(file.endsWith("css") ? "text/css" : "application/javascript").send(code), () => res.status(404).end()); });
  }
  app.get("/presentation/:file", (req, res) => {
    if (!/^[a-zA-Z0-9_-]+\.js$/.test(req.params.file)) return void res.status(404).end();
    void readFile(new URL("presentation/dist/" + req.params.file, webRoot)).then(
      data => res.type("application/javascript").send(data), () => res.status(404).end());
  });
  // Brand assets are an explicit allowlist: a fixed filename can never escape `web/brand`.
  const brandTypes: Record<string, string> = { png: "image/png", svg: "image/svg+xml", ico: "image/x-icon" };
  for (const file of ["doris.svg", "starrocks.svg", "mysql.svg", "postgres.svg", "icon-32.png", "icon-180.png", "icon-512.png", "lockup.png", "lockup.svg", "lockup-dark.svg", "lockup-bar.svg", "lockup-bar-dark.svg", "mark.svg", "favicon.ico"]) {
    app.get("/brand/" + file, (_req, res) => {
      void readFile(new URL("brand/" + file, webRoot)).then(
        (data) => res.type(brandTypes[file.slice(file.lastIndexOf(".") + 1)]!).setHeader("cache-control", "public, max-age=3600, must-revalidate").send(data),
        () => res.status(404).end(),
      );
    });
  }
  // Browsers ask for /favicon.ico on their own; serve the same ICO the pages link to.
  app.get("/favicon.ico", (_req, res) => { void readFile(new URL("brand/favicon.ico", webRoot)).then((ico) => res.type("image/x-icon").setHeader("cache-control", "public, max-age=3600, must-revalidate").send(ico), () => res.status(404).end()); });
  // Vendored ECharts: served from this origin so the console needs no CDN and no build step.
  app.get("/vendor/echarts.min.js", (_req, res) => {
    void readFile(new URL("vendor/echarts.min.js", webRoot)).then(
      (code) => res.type("application/javascript").setHeader("cache-control", "public, max-age=604800").send(code),
      () => res.status(404).end(),
    );
  });
  app.get(["/admin", "/accounts"], (_req, res) => {
    void readFile(new URL("accounts.html", webRoot), "utf8").then(
      (html) => res.type("html").send(html),
      () => res.status(404).end(),
    );
  });
  app.get("/", (_req, res) => {
    void readFile(new URL("index.html", webRoot), "utf8").then(
      (html) => res.type("html").send(html),
      () => res.type("text").send("web console not found; use the HTTP API"),
    );
  });

  app.use((_req, res) => {
    res.status(404).json({ error: { code: "NOT_FOUND", message: "Unknown endpoint" } });
  });

  app.use((error: unknown, _req: Request, res: Response, _next: (error?: unknown) => void) => {
    if (res.headersSent) {
      res.end();
      return;
    }
    if (isAppError(error)) {
      res.status(error.status).json({ error: { code: error.code, message: error.message, details: error.details } });
      return;
    }
    if (error instanceof Error && error.name === "ZodError") {
      res.status(400).json({ error: { code: "INVALID_INPUT", message: error.message } });
      return;
    }
    if (error instanceof Error && "type" in error && error.type === "entity.too.large") {
      res.status(413).json({ error: { code: "INVALID_INPUT", message: "Request body too large" } });
      return;
    }
    if (error instanceof SyntaxError && "body" in error) {
      res.status(400).json({ error: { code: "INVALID_INPUT", message: "Malformed JSON body" } });
      return;
    }
    console.error("unhandled request error", error);
    res.status(500).json({ error: { code: "INTERNAL_ERROR", message: "Internal server error" } });
  });

  return app;
}
