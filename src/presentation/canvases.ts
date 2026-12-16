import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { HistoryStore } from "../agent/history.js";
import { AppError } from "../errors.js";
import { InteractionRequest } from "./interaction.js";
import type { PresentationRuntime, PresentationSnapshot, SavedPresentation } from "./runtime.js";
import { requireUI } from "./spec.js";

const name = z.string().trim().min(1).max(64).regex(/^[^<>\p{C}]+$/u);
const taskId = z.string().regex(/^task_[a-z0-9]{20}$/);
const revision = z.int().min(1).max(1_000_000);
const theme = z.enum(["default", "ocean", "forest", "sunset"]);
const layout = z.enum(["auto", "stack", "pair"]);
const component = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,31}$/);
const style = z.strictObject({ theme, layout, zoom: z.boolean(), legend: z.boolean(), labels: z.boolean(), hidden: z.array(component).max(16) });
const initial: z.infer<typeof style> = { theme: "default", layout: "auto", zoom: false, legend: true, labels: false, hidden: [] };
const create = z.strictObject({ title: name, task_id: taskId });
const command = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("rename"), revision, title: name }),
  z.strictObject({ action: z.literal("favorite"), revision, favorite: z.boolean() }),
  z.strictObject({ action: z.literal("restore"), revision, version: revision }),
  z.strictObject({ action: z.literal("replace"), revision, task_id: taskId }),
  z.strictObject({ action: z.literal("style"), revision, style: style.partial() }),
  z.strictObject({ action: z.literal("interact"), revision, input: z.unknown() }),
  z.strictObject({ action: z.literal("scenario"), revision, title: name, ref: z.string().max(100), shifts: z.tuple([z.int().min(-100).max(300),z.int().min(-100).max(300)]) }),
  z.strictObject({ action: z.literal("delete"), revision }),
]);
interface Version {
  scenarios?: {title: string; ref: string; shifts: number[]}[];
  revision: number;
  task_id: string;
  saved: SavedPresentation;
  style: typeof initial;
  at: string;
  action: string;
}
interface Board { id: string; title: string; favorite: boolean; versions: Version[] }
interface Directory { owner: string; session: string; boards: Board[] }
const latest = (b: Board) => b.versions.at(-1)!;
const versions = (b: Board) => b.versions.map(({ revision, at, action }) => ({ revision, at, action }));
const describe = (b: Board) => ({ id: b.id, title: b.title, favorite: b.favorite, revision: latest(b).revision,
  updated_at: latest(b).at, task_id: latest(b).task_id });
const missing = () => new AppError("NOT_FOUND", "画布或版本不可用");

/** One atomic, bounded metadata file per session. No copied result rows or model-generated paths. */
export class CanvasStore {
  private readonly locks = new Map<string, Promise<unknown>>();
  constructor(private root: string, private history: HistoryStore, private runtime: PresentationRuntime,
    private transitioning: (id: string) => boolean) {}

  private path(session: string) {
    if (!/^sess_[a-z0-9]{1,52}$/.test(session)) throw missing();
    return join(this.root, session + ".json");
  }
  private check(session: string, owner: string) {
    this.history.getSession(session, owner);
    if (this.transitioning(session)) throw new AppError("SESSION_BUSY", "会话正在切换，请稍后再试");
  }
  private load(session: string, owner: string): Directory {
    this.check(session, owner);
    const path = this.path(session);
    if (!existsSync(path)) return { session, owner, boards: [] };
    const data = JSON.parse(readFileSync(path, "utf8")) as Directory;
    if (data.owner !== owner || data.session !== session) throw missing();
    return data;
  }
  private commit(data: Directory) {
    this.check(data.session, data.owner);
    const json = JSON.stringify(data);
    requireUI(Buffer.byteLength(json) <= 8 * 1024 * 1024, "画布存储已满，请删除不再需要的画布");
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const path = this.path(data.session), tmp = path + ".pending";
    try {
      writeFileSync(tmp, json, { mode: 0o600, flush: true });
      renameSync(tmp, path);
    } finally { rmSync(tmp, { force: true }); }
  }
  private serial<T>(session: string, fn: () => Promise<T>): Promise<T> {
    const old = this.locks.get(session) ?? Promise.resolve();
    const job = old.then(fn, fn);
    this.locks.set(session, job);
    const clear = () => { if (this.locks.get(session) === job) this.locks.delete(session); };
    void job.then(clear, clear);
    return job;
  }
  async purge(session: string) {
    await this.serial(session, async () => { rmSync(this.path(session), { force: true }); });
  }
  private task(session: string, owner: string, id: string) {
    const task = this.history.getTask(id, owner);
    if (task.session_id !== session || task.status !== "succeeded" || !task.surface_id) throw missing();
    return task;
  }
  private async source(session: string, owner: string, id: string) {
    const task = this.task(session, owner, id);
    const saved = this.history.presentation(task.id, owner);
    if (!saved) throw missing();
    await this.runtime.read(owner, task, saved);
    this.check(session, owner);
    return saved;
  }
  async list(session: string, owner: string) {
    const data = this.load(session, owner);
    const items = [];
    for (const b of data.boards) {
      const v = latest(b);
      // Reauthorize each head against the current shared asset and its upstream lineage.
      await this.runtime.read(owner, this.task(session, owner, v.task_id), v.saved);
      items.push(describe(b));
    }
    this.check(session, owner);
    return items.sort((a, b) => Number(b.favorite) - Number(a.favorite) || b.updated_at.localeCompare(a.updated_at));
  }
  async read(session: string, owner: string, id: string, number?: number) {
    const board = this.load(session, owner).boards.find(b => b.id === id);
    if (!board) throw missing();
    const v = number === undefined ? latest(board) : board.versions.find(item => item.revision === number);
    if (!v) throw missing();
    const task = this.task(session, owner, v.task_id);
    const snapshot = await this.runtime.read(owner, task, v.saved);
    this.check(session, owner);
    // Only rename the transport envelope AFTER validating the original evidence digest.
    for (const message of snapshot.messages) if ("createSurface" in message) message.createSurface.surfaceId = id;
    return { ...describe(board), version: v.revision, scenarios: v.scenarios ?? [], source_task: v.task_id, style: style.parse(v.style),
      versions: versions(board),
      snapshot: { ...snapshot, revision: v.revision } };
  }
  async add(session: string, owner: string, raw: unknown) {
    const input = create.parse(raw);
    return this.serial(session, async () => {
      const data = this.load(session, owner);
      requireUI(data.boards.length < 20, "每个会话最多保存 20 份画布");
      const saved = await this.source(session, owner, input.task_id);
      const board: Board = { id: "board_" + randomUUID().replaceAll("-", ""), title: input.title, favorite: false,
        versions: [{ revision: 1, at: new Date().toISOString(), action: "create", saved, task_id: input.task_id, style: initial }] };
      data.boards.push(board);
      this.commit(data);
      return describe(board);
    });
  }
  async change(session: string, owner: string, id: string, raw: unknown) {
    const input = command.parse(raw);
    return this.serial(session, async () => {
      const data = this.load(session, owner);
      const board = data.boards.find(b => b.id === id);
      if (!board) throw missing();
      const head = latest(board);
      if (head.revision !== input.revision) throw new AppError("REVISION_CONFLICT", "画布已更新，请刷新后再操作", { revision: head.revision });
      if (input.action === "delete") {
        data.boards = data.boards.filter(b => b !== board);
        this.commit(data);
        return { deleted: true };
      }
      const base = input.action === "restore" ? board.versions.find(v => v.revision === input.version) : head;
      if (!base) throw missing();
      const task = this.task(session, owner, base.task_id);
      // interact() runs the same published-view, authorization and digest checks before saving.
      const checked = input.action === "interact" ? undefined : await this.runtime.read(owner, task, base.saved);
      let snapshot: PresentationSnapshot | undefined;
      const next: Version = { ...base, revision: head.revision + 1, at: new Date().toISOString(), action: input.action };
      if (input.action === "rename") board.title = input.title;
      if (input.action === "favorite") board.favorite = input.favorite;
      if (input.action === "style") {
        next.style = style.parse({ ...base.style, ...input.style });
        const nodes = base.saved.spec.components;
        for (const key of next.style.hidden) requireUI(key !== "root" && nodes.some(n => n.id === key && ["DataTable", "ECharts", "VegaLite", "Mermaid"].includes(n.component)), "只能隐藏已有图表或表格");
      }
      if (input.action === "replace") {
        next.saved = await this.source(session, owner, input.task_id);
        next.task_id = input.task_id;
        next.scenarios = [];
        next.style = { ...head.style, hidden: [] };
      }
      if (input.action === "scenario") {
        requireUI(checked?.review.refs.includes(input.ref) && input.ref.startsWith("res_"), "模拟基准必须是已复核单元格");
        const items = (base.scenarios ?? []).filter(x=>x.title !== input.title);
        requireUI(items.length < 8, "每份画布最多 8 个方案，可使用已有名称更新");
        next.scenarios = [...items, { title:input.title, ref:input.ref, shifts:input.shifts }];
      }
      if (input.action === "interact") {
        const body = z.object({ surface_id: z.literal(id), revision: z.literal(head.revision) }).passthrough().parse(input.input);
        const request = InteractionRequest.parse({ ...body, surface_id: base.saved.surface_id, revision: base.saved.revision });
        const result = await this.runtime.interact(owner, task, base.saved, request);
        next.saved = result.saved;
        if (result.snapshot.mode === "state" && next.saved.spec.components[0]?.component === "Trend") {
          // A canvas may have been renamed or restored. Its revisions are independent of the task's.
          snapshot = { ...result.snapshot, base_revision: head.revision, revision: next.revision };
        }
      }
      board.versions = [...board.versions.slice(-29), next];
      this.commit(data);
      return snapshot ? { ...describe(board), snapshot, versions: versions(board) } : describe(board);
    });
  }
}
