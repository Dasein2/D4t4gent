import { createHash } from "node:crypto";
import { z } from "zod";
import { AppError, isAppError } from "../errors.js";
import { assertSelectionBudget, contextSummary, type BusinessContextStore } from "./store.js";
import type { BusinessContextFile } from "./types.js";

export const ContextRef = z.string().regex(/^(admin|personal):ctx_[a-f0-9]{20}$/);
export const ContextRefs = z.array(ContextRef).max(100).transform(ids => [...new Set(ids)]);

const hashScope = (parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
export const adminScope = (id: string) => hashScope(["shared-asset", id, "admin"]);
export const personalScope = (id: string, owner: string) => hashScope(["shared-asset", id, "personal", owner]);

export function contextWithSource<T extends { id: string }>(file: T, source: "admin" | "personal") {
  return { ...file, id: `${source}:${file.id}`, source, readonly: source === "admin" };
}

export class SharedContexts {
  constructor(private readonly store: BusinessContextStore) {}

  list(assetId: string, owner: string) {
    const list = (scope: string, source: "admin" | "personal") => this.store.list(scope)
      .map(file => contextSummary(contextWithSource(this.store.get(scope, file.id), source)));
    return {
      admin: list(adminScope(assetId), "admin"),
      personal: list(personalScope(assetId, owner), "personal"),
      defaults: this.defaults(assetId, owner),
    };
  }

  get(assetId: string, owner: string, rawRef: string) {
    const ref = ContextRef.parse(rawRef);
    const source = ref.startsWith("admin:") ? "admin" : "personal";
    const scope = source === "admin" ? adminScope(assetId) : personalScope(assetId, owner);
    return contextWithSource(this.store.get(scope, ref.split(":")[1]!), source);
  }

  defaults(assetId: string, owner: string): string[] {
    const own = this.store.readDefaultRefs(personalScope(assetId, owner));
    if (!own) return this.store.getDefaults(adminScope(assetId)).map(id => `admin:${id}`);
    return own.filter(ref => {
      try { this.get(assetId, owner, ref); return true; }
      catch (error) {
        if (isAppError(error) && error.code === "NOT_FOUND") return false;
        throw error;
      }
    });
  }

  select(assetId: string, owner: string, refs?: string[]): BusinessContextFile[] {
    const files = (refs ?? this.defaults(assetId, owner)).map(ref => this.get(assetId, owner, ref));
    try {
      assertSelectionBudget(files, this.store.limits.selectionTokens);
    } catch (error) {
      if (refs === undefined && files.some(file => file.source === "admin")) {
        throw new AppError("INVALID_INPUT", "管理员文档已更新，当前选择超出上限。请重新选择业务文档。");
      }
      throw error;
    }
    return files;
  }

  setDefaults(assetId: string, owner: string, refs: string[]) {
    const selected = this.select(assetId, owner, refs).map(file => file.id);
    this.store.writeDefaultRefs(personalScope(assetId, owner), selected);
    return selected;
  }

  setAdminDefaults(assetId: string, ids: string[]) {
    const scope = adminScope(assetId);
    assertSelectionBudget(ids.map(id => contextWithSource(this.store.get(scope, id), "admin")), this.store.limits.selectionTokens);
    return this.store.setDefaults(scope, ids);
  }

}
