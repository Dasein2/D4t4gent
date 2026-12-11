import { createHash } from "node:crypto";
import { appendFile, lstat, mkdir, readFile, realpath } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { AppError, isAppError } from "../errors.js";

const MAX_RESOURCE_BYTES = 12 * 1024;
const MAX_TASK_BYTES = 24 * 1024;
const MAX_TASK_RESOURCES = 3;
const name = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/);
const resourceFile = z.string().regex(/^(?:SKILL\.md|(?:references|examples)\/[a-z][a-z0-9-]{0,47}\.md)$/);
const Resource = z.strictObject({
  id: name, file: resourceFile,
  description: z.string().min(1).max(160),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
const Skill = z.strictObject({
  id: name,
  version: z.string().regex(/^\d{1,3}\.\d{1,3}\.\d{1,3}$/),
  description: z.string().min(1).max(140),
  when: z.string().min(1).max(180),
  resources: z.array(Resource).min(1).max(8),
});
const Manifest = z.strictObject({ schema: z.literal(1), skills: z.array(Skill).min(1).max(16) });
export const SkillLoadRequest = z.strictObject({ id: name, resource: name.optional() });
export type SkillLoadRequest = z.infer<typeof SkillLoadRequest>;
type ResourceBody = { sha256: string; bytes: number; text: string; version: string };

function hash(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

async function readPackagedText(root: string, parts: string[], maxBytes: number): Promise<string> {
  const file = resolve(root, ...parts);
  const canonical = await realpath(file);
  if (relative(root, canonical) !== relative(root, file)) throw new Error("Skill resources must be real packaged files");
  const stat = await lstat(file);
  if (!stat.isFile() || stat.size > maxBytes * 2) throw new Error("Invalid skill resource size or format");
  const text = new TextDecoder("utf-8", { fatal: true }).decode(await readFile(file)).replace(/\r\n/g, "\n");
  if (Buffer.byteLength(text) > maxBytes) throw new Error("Skill resource is too large");
  return text;
}

export class SkillRegistry {
  readonly revision: string;
  readonly prompt: string;

  private constructor(manifest: z.infer<typeof Manifest>, private readonly bodies: ReadonlyMap<string, ResourceBody>) {
    this.revision = hash(JSON.stringify(manifest));
    this.prompt = [
      "## Installed analysis skills",
      "Use skill_load with a skill id for details when the method is needed. The main resource lists optional examples and references. Direct lookups need no skill.",
      ...manifest.skills.map(item => `- ${item.id} (v${item.version}) · ${item.description} Use for ${item.when}`),
    ].join("\n");
  }

  static async load(root = fileURLToPath(new URL("../../skills/", import.meta.url))): Promise<SkillRegistry> {
    const canonical = await realpath(root);
    const manifest = Manifest.parse(JSON.parse(await readPackagedText(canonical, ["manifest.json"], 48 * 1024)));
    const bodies = new Map<string, ResourceBody>();
    const skills = new Set<string>();
    for (const skill of manifest.skills) {
      if (skills.has(skill.id)) throw new Error("Duplicate registered skill");
      skills.add(skill.id);
      if (!skill.resources.some(resource => resource.id === "main" && resource.file === "SKILL.md")) {
        throw new Error("Every skill requires a main SKILL.md");
      }
      const files = new Set<string>();
      for (const resource of skill.resources) {
        const key = `${skill.id}/${resource.id}`;
        if (bodies.has(key) || files.has(resource.file)) throw new Error("Duplicate registered skill resource");
        files.add(resource.file);
        const body = await readPackagedText(canonical, [skill.id, ...resource.file.split("/")], MAX_RESOURCE_BYTES);
        if (hash(body) !== resource.sha256) throw new Error("A packaged skill resource does not match its manifest");
        const references = resource.id === "main" ? skill.resources.filter(item => item.id !== "main")
          .map(item => `- ${item.id} · ${item.description}`).join("\n") : "";
        const text = references ? body + "\nAvailable resources via skill_load\n" + references : body;
        const bytes = Buffer.byteLength(text);
        if (bytes > MAX_RESOURCE_BYTES) throw new Error("Skill resource text exceeds the projection limit");
        bodies.set(key, { sha256: resource.sha256, bytes, text, version: skill.version });
      }
    }
    return new SkillRegistry(manifest, bodies);
  }

  resource(id: string, key: string): ResourceBody {
    const body = this.bodies.get(`${id}/${key}`);
    if (!body) throw new AppError("SKILL_NOT_FOUND", "No installed skill resource matches those IDs");
    return body;
  }
}

interface SkillTaskIdentity { ownerKey: string; sessionId: string; taskId: string }

export class TaskSkills {
  private readonly seen = new Set<string>();
  private readonly projected = new Map<string, string>();
  private used = 0;

  constructor(private readonly registry: SkillRegistry, readonly task: SkillTaskIdentity, private readonly auditDir: string) {}

  body(callId: string) { return this.projected.get(callId); }

  async load(callId: string, input: SkillLoadRequest) {
    const resource = input.resource ?? "main";
    const key = `${input.id}/${resource}`;
    let reserved = 0;
    try {
      const body = this.registry.resource(input.id, resource);
      const reused = this.seen.has(key);
      if (!reused && (this.seen.size >= MAX_TASK_RESOURCES || this.used + body.bytes > MAX_TASK_BYTES)) {
        throw new AppError("SKILL_BUDGET_EXCEEDED", "This task reached its skill resource budget");
      }
      if (!reused) {
        this.seen.add(key);
        this.used += body.bytes;
        reserved = body.bytes;
      }
      await this.audit(input.id, resource, reused ? "reused" : "loaded", body.version, reserved, body.sha256);
      if (!reused) this.projected.set(callId, body.text);
      return {
        id: input.id, resource, version: body.version, sha256: body.sha256, reused, task_id: this.task.taskId,
        bytes: reserved, remaining_bytes: MAX_TASK_BYTES - this.used, remaining_resources: MAX_TASK_RESOURCES - this.seen.size,
      };
    } catch (error) {
      if (reserved) {
        this.seen.delete(key);
        this.used -= reserved;
      }
      if (isAppError(error)) {
        await this.audit(input.id, resource, error.code).catch(() => undefined);
        throw error;
      }
      throw new AppError("SKILL_UNAVAILABLE", "Could not audit the requested skill resource");
    }
  }

  private async audit(id: string, resource: string, outcome: string, version?: string, bytes?: number, sha256?: string) {
    await mkdir(this.auditDir, { recursive: true, mode: 0o700 });
    await appendFile(join(this.auditDir, "skill-loads.ndjson"), JSON.stringify({
      at: new Date().toISOString(), ...this.task, call: "skill_load", id, resource, version, bytes, sha256, outcome, registry: this.registry.revision,
    }) + "\n", { mode: 0o600 });
  }
}
