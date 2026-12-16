import express from "express";
import { z } from "zod";
import type { AnalysisService } from "../agent/service.js";
import { adminScope, ContextRefs, contextWithSource, personalScope } from "../business-context/shared.js";
import { businessContextScope, contextSummary } from "../business-context/store.js";
import { BusinessContextDraft, BusinessContextId, BusinessContextIds, BusinessContextImport } from "../business-context/types.js";
import { DbSession } from "../db/session.js";
import { AssetId, SharedAssetPatch } from "../db/shared-assets.js";
import type { AppConfig } from "../config.js";
import { AppError } from "../errors.js";
import type { accountAuth } from "./account-auth.js";

const Group = z.object({ name: z.string().trim().min(1).max(60), description: z.string().trim().max(500).optional() });
const PrincipalIds = z.array(AssetId).max(10_000);
const Grants = z.object({ accounts: PrincipalIds, groups: z.array(z.union([AssetId, z.literal("all")])).max(10_000) });
const Import = BusinessContextImport;

function imported(store: AnalysisService["businessContext"], scope: string, body: unknown) {
  const result = store.import(scope, Import.parse(body).documents);
  return { ...result, created: result.created.map(contextSummary), updated: result.updated.map(contextSummary) };
}

export function adminAssetsRouter(service: AnalysisService, auth: ReturnType<typeof accountAuth>) {
  const router = express.Router();
  const store = service.businessContext;
  const actor = (req: express.Request) => auth.requireAdmin(req).ownerKey;
  const id = (req: express.Request) => AssetId.parse(req.params.id);
  const contextScope = (req: express.Request) => {
    const asset = id(req);
    service.shared.adminView(asset);
    return adminScope(asset);
  };
  const contextAudit = (req: express.Request, action: string, summary: Record<string, unknown>) =>
    service.accounts!.auditAsset(actor(req), action, id(req), summary);

  router.get("/groups", (_req, res) => res.json({ groups: service.accounts!.groups() }));
  router.post("/groups", (req, res) => res.status(201).json({ group: service.accounts!.saveGroup(undefined, Group.parse(req.body)) }));
  router.patch("/groups/:id", (req, res) => res.json({ group: service.accounts!.saveGroup(req.params.id, Group.partial().parse(req.body)) }));
  router.delete("/groups/:id", (req, res) => {
    service.accounts!.deleteGroup(req.params.id, actor(req));
    res.sendStatus(204);
  });
  router.put("/groups/:id/members", (req, res) => {
    service.accounts!.setMembers(req.params.id, z.object({ accountIds: PrincipalIds }).parse(req.body).accountIds, actor(req));
    res.sendStatus(204);
  });

  router.get("/assets", (_req, res) => res.json({ assets: service.shared.adminList() }));
  router.post("/assets", async (req, res) => res.status(201).json({ asset: await service.shared.save(undefined, SharedAssetPatch.parse(req.body), actor(req)) }));
  router.post("/assets/promote", async (req, res) => {
    const owner = actor(req);
    const { profileId, name } = z.object({ profileId: AssetId, name: z.string().trim().min(1).max(60).optional() }).parse(req.body);
    const profile = service.profiles.getById(owner, profileId);
    const connection = service.profiles.connectionById(owner, profileId);
    if (!profile || !connection) throw new AppError("NOT_FOUND", "找不到可提升的个人连接");
    const originalScope = businessContextScope(owner, connection);
    const documents = store.list(originalScope).map(file => store.get(originalScope, file.id));
    const defaults = store.getDefaults(originalScope);
    const promoted = await service.shared.save(undefined, SharedAssetPatch.parse({
      name: name ?? profile.name, group: profile.group, connection,
    }), owner);
    try {
      const scope = adminScope(promoted.id);
      const copied = new Map(documents.map(file => [file.id, store.create(scope, { name: file.name, content: file.content }).id]));
      service.shared.contexts.setAdminDefaults(promoted.id, defaults.map(id => copied.get(id)!));
      service.accounts!.auditAsset(owner, "asset_promoted", promoted.id, { profileId, documents: copied.size });
      res.status(201).json({ asset: promoted });
    } catch (error) {
      service.shared.remove(promoted.id, owner);
      throw error;
    }
  });
  // The draft endpoints let an operator test and pin SSH before the first verified save.
  router.post(["/assets/scopes", "/assets/:id/scopes"], async (req, res) => {
    const connection = service.shared.prepare(req.params.id && id(req), SharedAssetPatch.parse(req.body ?? {}).connection);
    res.json(await service.discoverScopes(connection, true, req.body?.withoutDatabase === true, req.body?.databases === true));
  });
  router.post(["/assets/test-ssh", "/assets/:id/test-ssh"], async (req, res) => {
    const connection = service.shared.prepare(req.params.id && id(req), SharedAssetPatch.parse(req.body ?? {}).connection);
    res.json(await service.testTunnel(connection));
  });
  router.post(["/assets/test", "/assets/:id/test"], async (req, res) => {
    const connection = service.shared.prepare(req.params.id && id(req), SharedAssetPatch.parse(req.body ?? {}).connection);
    await service.shared.verify(connection);
    res.json(await service.testConnection(connection));
  });
  router.post(["/assets/host-key", "/assets/:id/host-key"], async (req, res) => {
    const assetId = req.params.id && id(req);
    const patch = SharedAssetPatch.parse(req.body ?? {});
    const fingerprint = z.string().min(1).optional().parse(req.body?.fingerprint);
    const index = z.number().int().min(0).max(3).optional().parse(req.body?.index);
    const connection = service.shared.prepare(assetId, patch.connection);
    if (!fingerprint) { res.json(await service.probeHostKey(connection, { observe: true, index })); return; }
    const confirmed = await service.pinHostKey(connection, actor(req), { fingerprint, index });
    if (confirmed.hop && assetId && patch.connection === undefined) {
      const current = service.shared.connection(assetId);
      const pinned = current.ssh?.hops[confirmed.hop.index];
      if (!pinned || pinned.host !== confirmed.hop.host || pinned.port !== confirmed.hop.port) {
        throw new AppError("ASSET_CHANGED", "SSH 配置已更改，请重新读取指纹");
      }
      pinned.hostFingerprint = confirmed.hop.fingerprint;
      await service.shared.save(assetId, { connection: current }, actor(req));
    }
    res.json(confirmed);
  });
  router.get("/assets/:id", (req, res) => res.json({ asset: service.shared.adminView(id(req)) }));
  router.patch("/assets/:id", async (req, res) => res.json({ asset: await service.shared.save(id(req), SharedAssetPatch.parse(req.body), actor(req)) }));
  router.delete("/assets/:id", (req, res) => {
    service.shared.remove(id(req), actor(req));
    res.sendStatus(204);
  });
  router.put("/assets/:id/grants", (req, res) => {
    service.shared.setGrants(id(req), Grants.parse(req.body), actor(req));
    res.sendStatus(204);
  });
  router.get("/assets/:id/effective-accounts", (req, res) => res.json(service.shared.effectiveAccounts(id(req))));
  router.get("/audit", (_req, res) => res.json({ events: service.accounts!.assetAudit() }));

  router.get("/assets/:id/contexts", (req, res) => {
    const scope = contextScope(req);
    res.json({ files: store.list(scope), default_ids: store.getDefaults(scope), limits: store.limits });
  });
  router.post("/assets/:id/contexts", (req, res) => {
    const file = store.create(contextScope(req), BusinessContextDraft.parse(req.body));
    contextAudit(req, "context_created", { id: file.id, name: file.name });
    res.status(201).json({ file });
  });
  router.post("/assets/:id/contexts/import", (req, res) => {
    const result = imported(store, contextScope(req), req.body);
    contextAudit(req, "context_imported", { created: result.created.map(f => f.id), updated: result.updated.map(f => f.id) });
    res.json(result);
  });
  router.put("/assets/:id/contexts/defaults", (req, res) => {
    contextScope(req);
    const default_ids = service.shared.contexts.setAdminDefaults(id(req), z.object({ ids: BusinessContextIds }).parse(req.body).ids);
    contextAudit(req, "context_defaults", { ids: default_ids });
    res.json({ default_ids });
  });
  router.get("/assets/:id/contexts/:ctxId", (req, res) => res.json({ file: store.get(contextScope(req), req.params.ctxId) }));
  router.put("/assets/:id/contexts/:ctxId", (req, res) => {
    const file = store.update(contextScope(req), req.params.ctxId, BusinessContextDraft.parse(req.body));
    contextAudit(req, "context_updated", { id: file.id, name: file.name });
    res.json({ file });
  });
  router.delete("/assets/:id/contexts/:ctxId", (req, res) => {
    store.delete(contextScope(req), req.params.ctxId);
    contextAudit(req, "context_deleted", { id: req.params.ctxId });
    res.sendStatus(204);
  });
  return router;
}

export function userAssetsRouter(service: AnalysisService, config: AppConfig) {
  const router = express.Router();
  const store = service.businessContext;
  const select = (req: express.Request) => {
    const id = AssetId.parse(req.params.id);
    const owner = req.identity!.ownerKey;
    service.shared.assertUse(owner, id);
    return { id, owner, scope: personalScope(id, owner) };
  };

  router.get("/shared/:id/contexts", (req, res) => {
    const { id, owner } = select(req);
    res.json({ ...service.shared.contexts.list(id, owner), limits: store.limits });
  });
  router.get("/shared/:id/contexts/:ref", (req, res) => {
    const { id, owner } = select(req);
    res.json({ file: service.shared.contexts.get(id, owner, req.params.ref) });
  });
  router.post("/shared/:id/contexts", (req, res) => {
    res.status(201).json({ file: contextWithSource(store.create(select(req).scope, BusinessContextDraft.parse(req.body)), "personal") });
  });
  router.post("/shared/:id/contexts/import", (req, res) => {
    const result = imported(store, select(req).scope, req.body);
    res.json({ ...result, created: result.created.map(f => contextWithSource(f, "personal")), updated: result.updated.map(f => contextWithSource(f, "personal")) });
  });
  router.put("/shared/:id/contexts/defaults", (req, res) => {
    const { id, owner } = select(req);
    res.json({ refs: service.shared.contexts.setDefaults(id, owner, z.object({ refs: ContextRefs }).parse(req.body).refs) });
  });
  router.put("/shared/:id/contexts/personal/:ctxId", (req, res) => {
    res.json({ file: contextWithSource(store.update(select(req).scope, BusinessContextId.parse(req.params.ctxId), BusinessContextDraft.parse(req.body)), "personal") });
  });
  router.delete("/shared/:id/contexts/personal/:ctxId", (req, res) => {
    store.delete(select(req).scope, BusinessContextId.parse(req.params.ctxId));
    res.sendStatus(204);
  });
  router.get("/shared/:id/catalog", async (req, res) => {
    const { id, owner } = select(req);
    const { connection, access } = service.shared.resolve(owner, id);
    const query = z.object({ search: z.string().max(250).optional(), schema: z.string().max(256).optional(), table: z.string().max(256).optional() }).parse(req.query);
    const db = await DbSession.open({ config: connection, app: config, results: service.results, shared: access });
    try {
      res.json(query.table ? await db.describe(query.schema ?? null, query.table) : {
        scopes: db.catalogScopeNames(),
        objects: await db.catalogSearch({ search: query.search, schema: query.schema, limit: 200 }),
      });
    } finally {
      await db.close();
    }
  });
  return router;
}
