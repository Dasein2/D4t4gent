import { validateScopeSelection } from "./scopes.js";
import { z } from "zod";
import type { AccountStore } from "../auth/accounts.js";
import { adminScope, personalScope, SharedContexts } from "../business-context/shared.js";
import type { BusinessContextStore } from "../business-context/store.js";
import type { AppConfig } from "../config.js";
import { AppError } from "../errors.js";
import { createEngine } from "./engines/index.js";
import { SHARED_OWNER, type ProfileStore } from "./profiles-store.js";
import { ConnectionConfig, sameConnectionTarget } from "./types.js";

export const AssetId = z.uuid();
export const SharedRef = z.string().startsWith("shared:").transform(ref => AssetId.parse(ref.slice(7)));
const ConnectionPatch = ConnectionConfig.pick({
  engine: true, host: true, port: true, database: true, user: true, password: true,
  environment: true, ssl: true, ssh: true, queryTimeoutMs: true, timezone: true,
}).partial().extend({
  ssl: ConnectionConfig.shape.ssl.nullable(),
  proxy: ConnectionConfig.shape.proxy.nullable(),
  connectTimeoutMs: ConnectionConfig.shape.connectTimeoutMs.nullable(),
  tcpKeepAlive: ConnectionConfig.shape.tcpKeepAlive,
  color: ConnectionConfig.shape.color.nullable(),
  analysisScopes: ConnectionConfig.shape.analysisScopes.nullable(),
  productionScopes: ConnectionConfig.shape.productionScopes.nullable(),
  ssh: z.object({ hops: z.array(z.object({
    host: z.string().min(1), port: z.number().int().min(1).max(65535).default(22), username: z.string().min(1),
    hostFingerprint: z.string().min(1).optional(),
    auth: z.discriminatedUnion("method", [
      z.object({ method: z.literal("password"), password: z.string().optional() }),
      z.object({ method: z.literal("privateKey"), privateKey: z.string().optional(), passphrase: z.string().optional() }),
    ]),
  })).min(1).max(4) }).nullish(),
  queryTimeoutMs: ConnectionConfig.shape.queryTimeoutMs.nullable(),
  timezone: ConnectionConfig.shape.timezone.nullable(),
});

export const SharedAssetPatch = z.object({
  name: z.string().trim().min(1).max(60).optional(),
  description: z.string().trim().max(1000).optional(),
  group: z.string().trim().max(60).optional(),
  enabled: z.boolean().optional(),
  connection: ConnectionPatch.optional(),
});
type SharedAssetPatch = z.infer<typeof SharedAssetPatch>;

export interface SharedConnectionAccess {
  ref: string;
  name: string;
  version?: number;
  assert: () => void;
  diagnose: (code: string, message: string) => void;
}

export class SharedAssets {
  readonly contexts: SharedContexts;

  constructor(
    private readonly app: AppConfig,
    private readonly profiles: ProfileStore,
    private readonly accounts: AccountStore,
    private readonly documents: BusinessContextStore,
  ) { this.contexts = new SharedContexts(documents); }

  private metadata(id: string) {
    const metadata = this.profiles.sharedMetadata(id);
    if (!metadata) throw new AppError("NOT_FOUND", "找不到共享资产");
    return metadata;
  }

  assertUse(owner: string, id: string, version?: number): void {
    const metadata = this.profiles.sharedMetadata(id);
    if (!metadata?.enabled || !this.accounts.canUseAsset(owner, id)) {
      throw new AppError("ASSET_ACCESS_REVOKED", "共享资产已停用或使用权限已撤销");
    }
    if (version !== undefined && version !== metadata.version) {
      throw new AppError("ASSET_CHANGED", "共享资产连接配置已更新，请重新连接");
    }
  }

  versionFor(owner: string, id: string): number {
    this.assertUse(owner, id);
    return this.metadata(id).version;
  }

  connection(id: string): ConnectionConfig {
    this.metadata(id);
    return this.profiles.connectionById(SHARED_OWNER, id)!;
  }

  resolve(owner: string, id: string) {
    this.assertUse(owner, id);
    const { version } = this.metadata(id);
    const name = this.profiles.sharedRecords().find(record => record.id === id)!.name;
    const access: SharedConnectionAccess = {
      ref: `shared:${id}`, name, version, assert: () => this.assertUse(owner, id, version),
      diagnose: (code, message) => this.accounts.auditAsset(owner, "connection_error", id, { code, message: message.slice(0, 2000) }),
    };
    return { connection: this.connection(id), access };
  }

  listFor(owner: string) {
    return this.profiles.sharedRecords().filter(asset => asset.enabled && this.accounts.canUseAsset(owner, asset.id)).map(asset => {
      const profile = this.profiles.getById(SHARED_OWNER, asset.id)!;
      const { engine, environment, database, color } = profile.config;
      return {
        ref: `shared:${asset.id}`, name: profile.name, group: profile.group, description: asset.description,
        engine, environment, database, color, partialProduction: Boolean(profile.config.productionScopes), enabled: asset.enabled,
        adminContextCount: this.documents.list(adminScope(asset.id)).length,
        personalContextCount: this.documents.list(personalScope(asset.id, owner)).length,
      };
    });
  }

  adminView(id: string) {
    const metadata = this.metadata(id);
    return { ...this.profiles.getById(SHARED_OWNER, id)!, ...metadata, grants: this.accounts.grants(id) };
  }

  adminList() {
    return this.profiles.sharedRecords().map(asset => this.adminView(asset.id));
  }

  prepare(id: string | undefined, input?: SharedAssetPatch["connection"]): ConnectionConfig {
    const current = id ? this.connection(id) : undefined;
    const merged = { ...current, ...input, allowWeakReadOnly: false };
    // Never forward a saved credential to a different host or transport.
    const sameTarget = current && sameConnectionTarget(current, merged);
    merged.password = input?.password || (sameTarget ? current.password : "");
    if (input?.ssl?.cert && !input.ssl.key && sameTarget && input.ssl.cert === current.ssl?.cert)
      merged.ssl = { ...input.ssl, key: current.ssl.key };
    if (current && !sameTarget && !input?.ssl && merged.ssl?.key) throw new AppError("INVALID_INPUT", "目标已变化，请重新填写 TLS 客户端凭据");
    if (input?.ssh) {
      merged.ssh = { hops: input.ssh.hops.map((hop, index) => {
        const oldHop = current?.ssh?.hops[index];
        const previous = oldHop?.host === hop.host && oldHop.port === hop.port && oldHop.username === hop.username && oldHop.hostFingerprint === hop.hostFingerprint ? oldHop : undefined;
        if (hop.auth.method === "password") {
          const password = hop.auth.password || (previous?.auth.method === "password" ? previous.auth.password : undefined);
          return { ...hop, auth: { method: "password" as const, password: password ?? "" } };
        }
        const old = previous?.auth.method === "privateKey" ? previous.auth : undefined;
        return { ...hop, auth: { method: "privateKey" as const, privateKey: hop.auth.privateKey || old?.privateKey || "",
          passphrase: hop.auth.passphrase || old?.passphrase } };
      }) };
    }
    return ConnectionConfig.parse({ ...merged, ssl: merged.ssl ?? undefined, ssh: merged.ssh ?? undefined,
      proxy: merged.proxy ?? undefined, connectTimeoutMs: merged.connectTimeoutMs ?? undefined,
      color: merged.color ?? undefined, analysisScopes: merged.analysisScopes ?? undefined, productionScopes: merged.productionScopes ?? undefined,
      queryTimeoutMs: merged.queryTimeoutMs ?? undefined, timezone: merged.timezone ?? undefined });
  }

  async verify(connection: ConnectionConfig): Promise<void> {
    const engine = createEngine(connection, { allowPrivateNetwork: this.app.allowPrivateNetwork, applicationName: "data-agent/shared-asset-check" });
    try {
      await engine.connect();
      if (!engine.assertReadOnlyAccount) throw new AppError("READONLY_UNVERIFIED", "该引擎无法验证只读账号权限");
      await engine.assertReadOnlyAccount();
      if (connection.analysisScopes || connection.productionScopes)
        validateScopeSelection(connection, await engine.listScopes());
      await engine.beginReadOnly();
      await engine.endReadOnly();
    } finally {
      await engine.close().catch(() => undefined);
    }
  }

  async save(id: string | undefined, patch: SharedAssetPatch, actor: string) {
    const current = id ? this.adminView(id) : undefined;
    const name = patch.name ?? current?.name;
    if (!name) throw new AppError("INVALID_INPUT", "请输入共享资产名称");
    const connection = this.prepare(id, patch.connection);
    // A standalone disable must also work when credentials or the source are already unavailable.
    if (!(id && patch.enabled === false && Object.keys(patch).length === 1)) await this.verify(connection);
    const profile = this.profiles.saveShared(id, name, (patch.group ?? current?.group) || undefined, connection, {
      description: patch.description ?? current?.description ?? "",
      createdBy: current?.createdBy ?? actor,
      enabled: patch.enabled ?? current?.enabled ?? true,
    }, current?.version);
    this.accounts.auditAsset(actor, id ? "asset_updated" : "asset_created", profile.id, { fields: Object.keys(patch), name });
    return this.adminView(profile.id);
  }

  remove(id: string, actor: string): void {
    const current = this.adminView(id);
    if (current.enabled) {
      this.profiles.saveShared(id, current.name, current.group, this.connection(id), {
        description: current.description, createdBy: current.createdBy, enabled: false,
      }, current.version);
    }
    this.documents.deleteScope(adminScope(id));
    for (const account of this.accounts.listAccounts()) this.documents.deleteScope(personalScope(id, `account/${account.id}`));
    this.accounts.deleteGrants(id);
    this.profiles.removeShared(id);
    this.accounts.auditAsset(actor, "asset_deleted", id, { name: current.name });
  }

  setGrants(id: string, grants: ReturnType<AccountStore["grants"]>, actor: string) {
    this.metadata(id);
    this.accounts.setGrants(id, grants, actor);
  }

  effectiveAccounts(id: string) {
    const asset = this.metadata(id);
    if (!asset.enabled) return { all: false, count: 0, accounts: [] };
    const accounts = this.accounts.listAccounts();
    if (this.accounts.grants(id).groups.includes("all")) {
      return { all: true, count: accounts.length, label: `所有账号（${accounts.length} 个）` };
    }
    const effective = accounts.filter(account => this.accounts.canUseAsset(`account/${account.id}`, id))
      .map(({ id, username, role }) => ({ id, username, role }));
    return { all: false, count: effective.length, accounts: effective };
  }
}
