import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { ZipReader, Uint8ArrayReader, type FileEntry } from "@zip.js/zip.js/index-native.js";
import { SaxesParser } from "saxes";

type Cell = string | boolean | null;
export interface UploadSheet { name: string; columns: string[]; rows: Cell[][] }
interface UploadTable { sheets: UploadSheet[] }

const MiB = 1024 * 1024;
const MAX_COLUMNS = 100;
const MAX_SHEETS = 8;
const MAX_BYTES = 8 * MiB;
const MAX_ROWS = 50_000;
const MAX_CELLS = 200_000;
const MALFORMED = "表格格式无效，请重新导出 CSV 或 XLSX 文件。";
class InvalidTable extends Error {}

function check(condition: unknown, message = MALFORMED): asserts condition {
  if (!condition) throw new InvalidTable(message);
}

// The same worker handles CSV and OOXML. Only trusted parser code runs here; it receives bytes,
// no paths or connections. Bound the *expanded* rows too, including repeated shared strings.
class Tables {
  sheets: UploadSheet[] = [];
  rows = 0;
  cells = 0;
  bytes = 0;

  add(name: string) {
    const sheet: UploadSheet = { name, columns: [], rows: [] };
    return (row: Cell[]) => {
      if (!row.length || row.every(v => v === null)) return;
      check(row.length <= MAX_COLUMNS, "每张表最多 100 列。");
      if (!sheet.columns.length) {
        const names = Array.from(row, cell => typeof cell === "string" ? cell.trim() : "");
        check(names.every(n => n && Buffer.byteLength(n) <= 63 && !/[\p{C}]/u.test(n)),
          "请将第一行设为表头，列名不能为空、含控制字符或超过 63 个 UTF-8 字节。");
        check(new Set(names.map(n => n.toLowerCase())).size === names.length, "表头列名重复，请修改后重试。");
        sheet.columns = names;
        this.sheets.push(sheet);
        return;
      }
      check(row.length <= sheet.columns.length, "数据超出表头范围，请检查列数。");
      check(++this.rows <= MAX_ROWS && (this.cells += sheet.columns.length) <= MAX_CELLS,
        "单个文件最多 50,000 行、200,000 个单元格，请拆分后上传。");
      while (row.length < sheet.columns.length) row.push(null);
      for (const v of row) {
        if (typeof v === "string") check(v.length <= 32_767 && !v.includes("\0"), "单元格内容过长或含空字符。");
      }
      this.bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
      check(this.bytes <= MAX_BYTES, "展开后的表格超过 8 MiB，请拆分后上传。");
      sheet.rows.push(row);
    };
  }
}

function decode(bytes: Uint8Array, csv = false) {
  const encoding = bytes[0] === 255 && bytes[1] === 254 ? "utf-16le"
    : bytes[0] === 254 && bytes[1] === 255 ? "utf-16be" : "utf-8";
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    if (csv && encoding === "utf-8" && !(bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf))
      return new TextDecoder("gb18030", { fatal: true }).decode(bytes);
    throw new InvalidTable(MALFORMED);
  }
}

/** RFC-style quoted fields, with no expression interpretation or number coercion. */
function readCsv(bytes: Uint8Array, tables: Tables) {
  const text = decode(bytes, true);
  check(!/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text), "CSV 文件包含二进制内容。");
  const append = tables.add("CSV");
  let row: Cell[] = [], width = 0;
  for (let i = 0; i < text.length;) {
    const quoted = text[i] === '"';
    let value = "";
    if (quoted) {
      i++;
      for (;;) {
        const at = text.indexOf('"', i);
        check(at >= 0, "CSV 文件中的引号没有闭合。");
        value += text.slice(i, at);
        i = at + 1;
        if (text[i] !== '"') break;
        value += '"';
        i++;
      }
    } else {
      const start = i;
      while (i < text.length && !",\r\n".includes(text[i]!)) {
        check(text[i] !== '"', "CSV 引号格式错误。");
        i++;
      }
      value = text.slice(start, i);
    }
    row.push(quoted || value ? value : null);
    check(row.length <= MAX_COLUMNS, "每张表最多 100 列。");
    if (text[i] === ",") {
      if (++i < text.length) continue;
      row.push(null);
    }
    check(i === text.length || text[i] === "\r" || text[i] === "\n", "CSV 引号后的分隔符无效。");
    if (text[i] === "\r") i++;
    if (text[i] === "\n") i++;
    if (row.length !== 1 || row[0] !== null) {
      check(width || !row.every(v => v === null), "请在第一行提供完整表头。");
      width ||= row.length;
      check(width === row.length, "CSV 每一行的列数需要与表头一致。");
      append(row);
    }
    row = [];
  }
}

type Attributes = Record<string, string>;
function xml(source: string, root: string,
  open: (tag: string, attrs: Attributes, parent?: string) => void,
  close?: (tag: string, text: string, parent?: string) => void) {
  const parser = new SaxesParser({ xmlns: false });
  const stack: string[] = [];
  let text = "";
  const capture = (s: string) => { if (stack.at(-1) === "t" || stack.at(-1) === "v") text += s; };
  parser.on("doctype", () => { throw new InvalidTable("不支持带 DTD 的 Excel 文件。"); });
  parser.on("opentag", node => {
    const tag = node.name.split(":").at(-1)!;
    check(stack.length < 48 && (stack.length || tag === root));
    open(tag, node.attributes, stack.at(-1));
    stack.push(tag);
    text = "";
  });
  parser.on("text", capture);
  parser.on("cdata", capture);
  parser.on("closetag", () => {
    const tag = stack.pop()!;
    close?.(tag, text, stack.at(-1));
    text = "";
  });
  parser.write(source).close();
}

/** Extract only known workbook parts to bounded memory. Never create files or resolve external URLs. */
async function parts(bytes: Uint8Array) {
  const zip = new ZipReader(new Uint8ArrayReader(bytes), {
    useWebWorkers: false, strictness: "strict", checkCrc32: true, checkOverlappingEntry: true,
  });
  const files = new Map<string, FileEntry>();
  let total = 0, count = 0;
  try {
    for await (const entry of zip.getEntriesGenerator()) {
      check(++count <= 256 && (total += entry.uncompressedSize) <= 20 * MiB, "Excel 文件解压后超过 20 MiB 或包含太多条目。");
      check(!entry.encrypted && !entry.symlink && [0, 8].includes(entry.compressionMethod), "不支持加密或特殊压缩格式的 Excel。");
      if (entry.directory) continue;
      check(!/\.bin$|^xl\/(?:externalLinks|embeddings|macrosheets|activeX)\/|^xl\/connections\.xml$/i.test(entry.filename),
        "请移除工作簿中的宏、外部连接和嵌入对象。");
      files.set(entry.filename, entry);
    }
    const documents = new Map<string, string>();
    for (const [path, entry] of files) {
      if (!/^(?:\[Content_Types\]|xl\/(?:workbook|styles|sharedStrings|worksheets\/[^/]+))\.xml$|\.rels$/i.test(path)) continue;
      const output = new Uint8Array(entry.uncompressedSize);
      let offset = 0;
      await entry.getData(new WritableStream<Uint8Array>({ write(chunk) {
        check(offset + chunk.length <= output.length);
        output.set(chunk, offset);
        offset += chunk.length;
      } }));
      check(offset === output.length);
      documents.set(path, decode(output));
    }
    return documents;
  } finally {
    await zip.close();
  }
}

function dateStyles(styles?: string) {
  const custom = new Map<string, string>(), ids: number[] = [];
  if (styles) xml(styles, "styleSheet", (tag, a, parent) => {
    if (tag === "numFmt" && a.numFmtId && a.formatCode) custom.set(a.numFmtId, a.formatCode);
    if (tag === "xf" && parent === "cellXfs") ids.push(Number(a.numFmtId ?? 0));
  });
  return ids.map(id => {
    const code = custom.get(String(id))?.replace(/"[^"]*"|\\.|\[[^\]]*\]/g, "");
    return (id >= 14 && id <= 17) || id === 22 || (id >= 27 && id <= 36) || (id >= 50 && id <= 58)
      || Boolean(code && /[yd]/i.test(code));
  });
}

function dateText(value: string, epoch1904: boolean) {
  const serial = Number(value);
  check(serial >= 0 && serial < 2_958_466 && (epoch1904 || Math.floor(serial) !== 60),
    "Excel 日期超出有效范围，请先转为文本。");
  const base = epoch1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, serial < 60 ? 31 : 30);
  return new Date(base + Math.round(serial * 86_400_000)).toISOString().replace(/T00:00:00\.000Z$/, "").replace(/(?:\.000)?Z$/, "");
}

function readWorkbook(docs: Map<string, string>, tables: Tables) {
  const required = (path: string) => { const s = docs.get(path); check(s); return s; };
  const targets = new Map<string, string>();
  xml(required("[Content_Types].xml"), "Types", (_, a) => {
    check(!/macroEnabled|vbaProject/i.test(a.ContentType ?? ""), "不支持启用宏的工作簿。");
  });
  for (const [path, doc] of docs) {
    if (!/\.rels$/i.test(path)) continue;
    xml(doc, "Relationships", (tag, a) => {
      if (tag !== "Relationship") return;
      check(a.Target && !/^external$/i.test(a.TargetMode ?? "") && !/^(?:\w+:|\/\/)/.test(a.Target),
        "Excel 文件包含外部链接，请移除后重试。");
      if (path === "xl/_rels/workbook.xml.rels" && a.Type?.endsWith("/worksheet")) {
        check(a.Id && !targets.has(a.Id));
        const target = a.Target.startsWith("/") ? a.Target.slice(1) : "xl/" + a.Target;
        check(/^xl\/worksheets\/[^/\\]+\.xml$/.test(target));
        targets.set(a.Id, target);
      }
    });
  }
  const sheets = new Map<string, string>(), strings: string[] = [];
  const dates = dateStyles(docs.get("xl/styles.xml"));
  let epoch1904 = false;
  xml(required("xl/workbook.xml"), "workbook", (tag, a, parent) => {
    if (tag === "workbookPr") epoch1904 = a.date1904 === "1" || a.date1904 === "true";
    if (tag !== "sheet" || parent !== "sheets" || a.state === "hidden" || a.state === "veryHidden") return;
    const path = targets.get(a["r:id"] ?? "");
    check(path && !sheets.has(path) && a.name && a.name.length <= 64 && !/[\p{C}]/u.test(a.name));
    check(![...sheets.values()].includes(a.name), "工作表名称重复。");
    check(sheets.size < MAX_SHEETS, "每个 Excel 文件最多 8 张可见工作表。");
    sheets.set(path, a.name);
  });

  if (docs.has("xl/sharedStrings.xml")) {
    let value = "";
    xml(required("xl/sharedStrings.xml"), "sst", tag => {
      if (tag === "si") value = "";
    }, (tag, text, parent) => {
      if (tag === "t" && (parent === "si" || parent === "r")) value += text;
      if (tag === "si") {
        check(strings.length < MAX_CELLS && value.length <= 32_767, "Excel 文本过多或过长。");
        strings.push(value);
      }
    });
  }

  for (const [path, name] of sheets) {
    const append = tables.add(name);
    let row: Cell[] = [], attrs: Attributes = {}, raw = "", previous = 0, hasValue = false;
    xml(required(path), "worksheet", (tag, a, parent) => {
      check(tag !== "f", "表中包含公式，请复制并粘贴为值后再上传。");
      if (tag === "row") {
        check(parent === "sheetData");
        const n = Number(a.r ?? previous + 1);
        check(Number.isInteger(n) && n > previous && n <= 1_048_576);
        previous = n;
        row = [];
      }
      if (tag === "c") {
        check(parent === "row");
        attrs = a;
        raw = "";
        hasValue = false;
        if (a.r) {
          const ref = /^([A-Z]{1,3})([1-9]\d{0,6})$/.exec(a.r);
          check(ref && Number(ref[2]) === previous);
          let column = 0;
          for (const letter of ref[1]!) column = column * 26 + letter.charCodeAt(0) - 64;
          check(column > row.length && column <= MAX_COLUMNS, "单元格顺序异常或工作表超过 100 列。");
          while (row.length < column - 1) row.push(null);
        }
      }
      if (tag === "v" || tag === "is") {
        check(parent === "c" && !hasValue && (tag === "is") === (attrs.t === "inlineStr"));
        hasValue = true;
      }
    }, (tag, text, parent) => {
      if (tag === "v" || (tag === "t" && (parent === "is" || parent === "r"))) raw += text;
      if (tag === "c" && parent === "row") {
        check(row.length < MAX_COLUMNS, "每张表最多 100 列。");
        let value: Cell = raw || null;
        switch (attrs.t ?? "n") {
          case "s":
            check(/^\d+$/.test(raw) && strings[Number(raw)] !== undefined);
            value = strings[Number(raw)]!;
            break;
          case "b":
            check(raw === "0" || raw === "1");
            value = raw === "1";
            break;
          case "d": case "str": case "inlineStr": value = raw; break;
          case "n":
            if (raw) {
              check(/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(raw));
              if (dates[Number(attrs.s ?? 0)]) value = dateText(raw, epoch1904);
            }
            break;
          default: throw new InvalidTable("Excel 中有错误值或不支持的单元格类型。");
        }
        row.push(value);
      }
      if (tag === "row" && parent === "sheetData") append(row);
    });
  }
}

async function parseFile(name: string, bytes: Uint8Array): Promise<UploadTable> {
  const tables = new Tables();
  if (/\.csv$/i.test(name)) readCsv(bytes, tables);
  else readWorkbook(await parts(bytes), tables);
  check(tables.sheets.length && tables.sheets.every(s => s.rows.length), "请提供包含表头和数据行的表格。");
  return { sheets: tables.sheets };
}

if (!isMainThread && workerData?.uploadTable && parentPort) {
  const port = parentPort;
  void parseFile(workerData.name, workerData.bytes).then(
    result => port.postMessage({ result }),
    error => port.postMessage({ error: error instanceof InvalidTable ? error.message : MALFORMED }),
  );
}

let active = 0;
export async function parseUploadTable(name: string, bytes: Buffer): Promise<UploadTable> {
  const { AppError } = await import("../errors.js");
  if (!/\.(csv|xlsx)$/i.test(name)) throw new AppError("INVALID_INPUT", "仅支持 CSV、XLSX，请将 XLS 另存为 XLSX。");
  if (!bytes.length || bytes.length > MAX_BYTES) throw new AppError("INVALID_INPUT", "表格文件不能为空或超过 8 MiB。");
  if (active >= 2) throw new AppError("INVALID_INPUT", "正在解析其他表格，请稍后重试。");
  active++;
  try {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { uploadTable: true, name, bytes }, execArgv: [], env: {},
      resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16 },
    });
    try {
      return await new Promise<UploadTable>((resolve, reject) => {
        const fail = (message: string) => reject(new AppError("INVALID_INPUT", message));
        const timer = setTimeout(() => fail("表格解析超时，请拆分后上传。"), 8_000);
        worker.once("error", () => fail(MALFORMED));
        worker.once("exit", () => { clearTimeout(timer); fail(MALFORMED); });
        worker.once("message", reply => reply.error ? fail(reply.error) : resolve(reply.result));
      });
    } finally {
      await worker.terminate();
    }
  } finally {
    active--;
  }
}
