import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gzip as compress } from "node:zlib";
import { AppError } from "../errors.js";
import { stableStringify } from "./charts.js";
import { diagramReaderHtml } from "./diagram-reader.js";
import { reportHtml } from "./task-report-html.js";
import { DiagramId, type DiagramArtifact, type DiagramDraft, type DiagramKind } from "./diagram-types.js";

const runtime = fileURLToPath(new URL("../../vendor/archify/bin/archify.mjs", import.meta.url));
const figuresRuntime = fileURLToPath(new URL("../../vendor/diagram-figures.mjs", import.meta.url));
const maxHtmlBytes = 6 * 1024 * 1024;
const slots = 2;
const maxPending = 12;
const maxSessionArtifacts = 120;
const perSessionPending = 5;
const revision = "archify-3.3.2-d4t4gent-1";
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const gzip = promisify(compress);
const escape = (text: string) => text.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));

const documentPolicy = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; base-uri 'none'; form-action 'none'";
export const diagramResponsePolicy = `${documentPolicy}; sandbox allow-scripts allow-downloads; frame-ancestors 'none'`;
const mobileReader = `<style id="d4t4gent-diagram-mobile">
  @media(max-width:540px){
    .diagram-container .diagram-nav{left:.35rem;right:.35rem;bottom:.4rem;max-width:none;justify-content:flex-end;gap:0;overflow:visible}
    .diagram-nav #btn-route-probe,.diagram-nav #btn-overview-map,.diagram-nav #btn-semantic-lens{font-size:0;padding:0 .15rem;min-width:1.9rem}
    .diagram-nav [data-view="reset"],.diagram-nav [data-view="reset"][data-detail-visible]{min-width:2.5rem}
    .diagram-nav .diagram-nav-detail{display:none}
    .diagram-nav #btn-node-finder,.diagram-nav [data-view="out"]{margin-left:0}
    .diagram-nav #btn-node-finder::before{display:none}
  }
</style>`;

function serialized(value: object | string): string {
  return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}

function childEnvironment(cwd: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ARCHIFY_UPDATE_CHECK_DISABLED: "1", ARCHIFY_UPDATE_NOTICE_DISABLED: "1" };
  for (const key of ["PATH", "SystemRoot", "WINDIR"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return { ...env, HOME: cwd, USERPROFILE: cwd, LOCALAPPDATA: cwd, APPDATA: cwd, XDG_CONFIG_HOME: cwd,
    XDG_CACHE_HOME: cwd, TMPDIR: cwd, TMP: cwd, TEMP: cwd };
}

function run(executable: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; timeout: number }) {
  return new Promise<void>((resolve, reject) => {
    const windows = process.platform === "win32";
    const child = spawn(executable, args, { cwd: options.cwd, env: options.env, windowsHide: true, detached: !windows,
      stdio: ["ignore", "pipe", "ignore"] });
    const output: Buffer[] = [];
    let bytes = 0;
    let stopped = false;
    let timedOut = false;
    const stop = () => {
      if (stopped || !child.pid) return;
      stopped = true;
      if (!windows) {
        try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
      } else {
        const killer = spawn(join(process.env.SystemRoot || "C:/Windows", "System32", "taskkill.exe"),
          ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true, stdio: "ignore" });
        killer.on("error", () => child.kill("SIGKILL"));
        killer.on("exit", code => { if (code) child.kill("SIGKILL"); });
      }
    };
    const timer = setTimeout(() => { timedOut = true; stop(); }, options.timeout);
    timer.unref();
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes <= 1024 * 1024) output.push(chunk);
      else stop();
    });
    child.once("error", error => { clearTimeout(timer); reject(error); });
    child.once("close", code => {
      clearTimeout(timer);
      if (code === 0 && !stopped) resolve();
      else reject(Object.assign(new Error("Diagram child failed"), { killed: timedOut, stdout: Buffer.concat(output).toString("utf8") }));
    });
  });
}

export class DiagramRenderer {
  private readonly pending = new Map<string, Promise<DiagramArtifact>>();
  private readonly queue: Array<() => void> = [];
  private readonly reservations = new Map<string, number>();
  private active = 0;

  constructor(private readonly root: string) {}

  private directory(sessionId: string) {
    return join(this.root, hash(sessionId));
  }

  private async metadata(path: string): Promise<DiagramArtifact | undefined> {
    try {
      return JSON.parse(await readFile(join(path, "artifact.json"), "utf8")) as DiagramArtifact;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  async list(sessionId: string) {
    const directory = this.directory(sessionId);
    const entries = await readdir(directory).catch(error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [] as string[];
      throw error;
    });
    const rows = await Promise.all(entries.filter(id => DiagramId.safeParse(id).success).map(id => this.metadata(join(directory, id))));
    return rows.filter((row): row is DiagramArtifact => row?.session_id === sessionId)
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
  }

  async get(sessionId: string, id: string): Promise<DiagramArtifact> {
    if (!DiagramId.safeParse(id).success) throw new AppError("NOT_FOUND", "未找到该分析图");
    const artifact = await this.metadata(join(this.directory(sessionId), id));
    if (!artifact || artifact.session_id !== sessionId) throw new AppError("NOT_FOUND", "未找到该分析图");
    return artifact;
  }

  async read(sessionId: string, id: string, file: "html" | "source") {
    const artifact = await this.get(sessionId, id);
    const name = file === "html" ? "diagram.html" : artifact.kind === "brief" ? "source.bundle.json" : "source.json";
    const body = await readFile(join(this.directory(sessionId), id, name), "utf8");
    return { artifact, name, body: file === "html" ? diagramReaderHtml(body) : body };
  }

  async readCompressed(sessionId: string, id: string) {
    const artifact = await this.get(sessionId, id);
    const directory = join(this.directory(sessionId), id);
    const stored = await readFile(join(directory, "diagram.reader.html.gz")).catch(error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    });
    // Older artifacts keep their original files and are cleaned when opened or downloaded.
    const body = stored ?? await gzip(diagramReaderHtml(await readFile(join(directory, "diagram.html"), "utf8")), { level: 4 });
    return { artifact, name: "diagram.html", body };
  }

  async create(sessionId: string, kind: DiagramKind, draft: DiagramDraft) {
    const id = `dia_${hash(stableStringify({ revision: draft.type === "report" ? "task-report-1" : revision, kind, draft })).slice(0, 32)}`;
    const destination = join(this.directory(sessionId), id);
    const previous = await this.metadata(destination);
    if (previous) return previous;
    const running = this.pending.get(destination);
    if (running) return running;
    const directory = this.directory(sessionId);
    if (this.queue.length >= maxPending || [...this.pending.keys()].filter(path => path.startsWith(join(directory, "dia_"))).length >= perSessionPending)
      throw new AppError("DIAGRAM_BUSY", "分析图生成队列繁忙，请稍后重试");

    const pending = new Promise<DiagramArtifact>((resolve, reject) => {
      this.queue.push(() => {
        this.active++;
        void this.render(sessionId, id, kind, draft, destination).then(resolve, reject).finally(() => {
          this.pending.delete(destination);
          this.active--;
          this.drain();
        });
      });
    });
    this.pending.set(destination, pending);
    this.drain();
    return pending;
  }

  private drain() {
    while (this.active < slots && this.queue.length) this.queue.shift()!();
  }

  async deleteSession(sessionId: string) {
    await rm(this.directory(sessionId), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }

  private async render(sessionId: string, id: string, kind: DiagramKind, draft: DiagramDraft, destination: string) {
    const directory = this.directory(sessionId);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const count = (await readdir(directory)).filter(id => DiagramId.safeParse(id).success).length;
    const reserved = this.reservations.get(directory) ?? 0;
    if (count + reserved >= maxSessionArtifacts) throw new AppError("ARTIFACT_LIMIT_REACHED", "此会话已达到分析图保存上限");
    this.reservations.set(directory, reserved + 1);
    let stage: string | undefined;
    try {
      stage = await mkdtemp(join(directory, ".render-"));
      const input = draft.type === "explainer" ? "source.md" : "source.json";
      await writeFile(join(stage, input), serialized(draft.source), { mode: 0o600 });
      for (const [name, contents] of Object.entries(draft.attachments ?? {})) {
        if (!/^[a-z0-9-]+\.json$/.test(name)) throw new Error("Invalid generated attachment name");
        await writeFile(join(stage, name), serialized(contents), { mode: 0o600 });
      }
      const child = { cwd: stage, env: childEnvironment(stage), timeout: 18_000 };
      const html = join(stage, "diagram.html");
      let body: string;
      if (draft.type === "report") {
        if (kind === "brief") await writeFile(join(stage, "source.bundle.json"),
          serialized({ report: draft.source, figures: draft.figures ?? [] }), { mode: 0o600 });
        body = reportHtml(draft.source, draft.title, draft.links);
      } else {
        if (draft.type === "explainer") await writeFile(join(stage, "source.bundle.json"),
          serialized({ markdown: draft.source, attachments: draft.attachments ?? {}, figures: draft.figures ?? [] }), { mode: 0o600 });
        await run(process.execPath, [runtime, "deliver", draft.type, input, "diagram.html", "--quality", "standard", "--json", "--no-update-notice"], child);
        if ((await stat(html)).size > maxHtmlBytes) throw new AppError("ARTIFACT_LIMIT_REACHED", "分析图超出体积上限，请缩小范围");
        body = diagramReaderHtml(await readFile(html, "utf8"));
      }
      if (draft.figures?.length) {
        await writeFile(join(stage, "figures.json"), JSON.stringify(draft.figures), { mode: 0o600 });
        let rendered: Array<{ title: string; svg: string }> = [];
        try {
          await run(process.execPath, [figuresRuntime], { ...child, timeout: 6_000 });
          rendered = JSON.parse(await readFile(join(stage, "figures.rendered.json"), "utf8"));
        } catch (error) {
          if (draft.type !== "report") throw error;
        }
        const gallery = rendered.map(figure => `<figure style="margin:0"><figcaption style="font-weight:600;margin-bottom:.6rem">${escape(figure.title)}</figcaption><img style="display:block;width:100%;border:1px solid #dae3ed;border-radius:12px;background:#fff" alt="${escape(figure.title)}" src="data:image/svg+xml;base64,${figure.svg}"></figure>`).join("");
        const section = `<section class="panel span12" aria-label="分析图表" style="grid-column:1/-1"><h2 style="margin-top:0">分析图表</h2><div style="display:grid;gap:1rem">${gallery}</div></section>`;
        const anchor = /<section\b[^>]*\bid="evidence-flow"[^>]*>/i;
        if (draft.type === "report") {
          const include = rendered.length && Buffer.byteLength(body) + Buffer.byteLength(section) <= maxHtmlBytes;
          body = body.replace('<div id="report-figures"></div>', () => include ? section :
            '<p class="hint">图表未能嵌入简报，可在原会话查看来源图表。</p>');
        } else body = anchor.test(body) ? body.replace(anchor, match => section + match) : body.replace(/<\/main>/i, () => section + "</main>");
        await Promise.all(["figures.json", "figures.rendered.json"].map(file => rm(join(stage!, file), { force: true })));
      }
      if (Buffer.byteLength(body) > maxHtmlBytes) throw new AppError("ARTIFACT_LIMIT_REACHED", "分析图超出体积上限，请缩小范围");
      const securedHead = body.replace(/<head(\s[^>]*)?>/i, head => head + `<meta http-equiv="Content-Security-Policy" content="${documentPolicy}">`);
      if (body === securedHead) throw new Error("Unexpected diagram document");
      const secured = draft.type === "report" ? securedHead : securedHead.replace(/<\/head>/i, mobileReader + "</head>");
      await Promise.all([
        writeFile(html, secured, { mode: 0o600 }),
        gzip(secured, { level: 4 }).then(compressed => writeFile(join(stage!, "diagram.reader.html.gz"), compressed, { mode: 0o600 })),
      ]);
      // Archify's receipt covers its original HTML. This copy uses the workbench reader and CSP.
      await rm(join(stage, "diagram.delivery.json"), { force: true });
      const artifact: DiagramArtifact = { id, kind, title: draft.title, session_id: sessionId,
        created_at: new Date().toISOString(), notes: draft.notes, links: draft.links, asset_version: draft.asset_version };
      await writeFile(join(stage, "artifact.json"), JSON.stringify(artifact), { mode: 0o600 });
      try {
        await rename(stage, destination);
      } catch (error) {
        const winner = await this.metadata(destination);
        if (winner) return winner;
        throw error;
      }
      stage = undefined;
      return artifact;
    } catch (error) {
      if (error instanceof AppError) throw error;
      // Child diagnostics may quote user data. Keep that data out of shared server logs.
      const failure = error as { killed?: boolean; stdout?: string };
      let diagnostics: string[] = [];
      try {
        const receipt = JSON.parse(failure.stdout ?? "");
        diagnostics = (receipt.diagnostics ?? []).map((item: { code?: string }) => item.code)
          .filter((code: unknown) => typeof code === "string" && /^[a-z0-9/_-]{1,80}$/.test(code)).slice(0, 8);
      } catch { /* A failed process may not produce a receipt. */ }
      throw new AppError("DIAGRAM_RENDER_FAILED", "未能生成分析图。请缩小选择范围后重试", {
        reason: failure.killed ? "timeout" : "render", diagnostics,
      });
    } finally {
      const remaining = (this.reservations.get(directory) ?? 1) - 1;
      if (remaining) this.reservations.set(directory, remaining);
      else this.reservations.delete(directory);
      if (stage) await rm(stage, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => undefined);
    }
  }
}
